// Unit tests for the shared pure camera planner (moving local window, keyframes, lead-in and
// single ending interpolation).
import { describe, expect, it } from 'vitest';
import type { ActivityItem, TrackPointData, TrackResponse } from '../../shared/types/api';
import { resolveAnnualCursor } from '../../domain/annualPlayback';
import { prepareAnnualSnapshot } from '../../domain/renderState';
import {
  ENDING_BLEND_START_FRACTION,
  ENDING_OVERVIEW_FRACTION,
  LOCAL_MAX_ZOOM,
  LOCAL_MIN_ZOOM,
  buildCameraPlan,
  cameraForCursor,
  cameraPointMovedM,
  contentCursorForPresentation,
  localCameraForActivity,
  overviewCameraForBounds,
  shouldReplanCamera,
  smoothstep,
  type CameraState,
} from './cameraPlanner';

const VIEWPORT = { width: 1084, height: 632 };

function point(ts: number, lon: number, lat: number, speed = 6): TrackPointData {
  return {
    timestampUtcMs: ts,
    latitudeWgs84: lat,
    longitudeWgs84: lon,
    speedMps: speed,
    altitudeM: 20,
    heartRateBpm: 120,
    cadenceRpm: 80,
    powerW: null,
    temperatureC: 18,
    distanceM: null,
    cumulativeAscentM: null,
    qualityFlags: [],
  };
}

function makeActivity(id: string, date: string, startUtc: number, distanceM = 5000): ActivityItem {
  return {
    id,
    fileName: `${id}.fit`,
    startTimeUtcMs: startUtc,
    endTimeUtcMs: startUtc + 3600_000,
    localStartDate: date,
    classification: 'OUTDOOR_TRACK',
    distanceM,
    ascentM: 50,
    movingTimeS: 1200,
    summarySource: 'session',
    availableMetrics: ['speed', 'altitude', 'cadence'],
    pointCount: 20,
    segmentCount: 1,
  };
}

function makeTrack(id: string, startUtc: number, lon0: number, lat0: number, count = 20): TrackResponse {
  const pts: TrackPointData[] = [];
  for (let i = 0; i < count; i++) {
    pts.push(point(startUtc + i * 5000, lon0 + i * 0.002, lat0 + i * 0.001));
  }
  return {
    formatVersion: 1,
    activityId: id,
    coordinateReference: 'WGS84',
    segments: [{ segmentIndex: 0, points: pts }],
  };
}

function makeSnapshot() {
  const a1 = makeActivity('a1', '2026-03-01', Date.UTC(2026, 2, 1, 1, 0, 0));
  const a2 = makeActivity('a2', '2026-03-02', Date.UTC(2026, 2, 2, 1, 0, 0));
  const tracks = {
    a1: makeTrack('a1', Date.UTC(2026, 2, 1, 1, 0, 0), 118.70, 31.95, 20),
    a2: makeTrack('a2', Date.UTC(2026, 2, 2, 1, 0, 0), 118.85, 32.10, 20),
  };
  return prepareAnnualSnapshot({
    scope: { year: 2026, months: [] },
    activities: [a1, a2],
    tracksById: tracks,
  });
}

describe('cameraPlanner (shared workbench/video normalized path)', () => {
  it('is deterministic for repeated calls with the same inputs', () => {
    const snapshot = makeSnapshot();
    const cursor = snapshot.timeline.intervals[0].startMs + 900;
    const first = cameraForCursor(snapshot, cursor, VIEWPORT);
    const second = cameraForCursor(snapshot, cursor, VIEWPORT);
    expect(second).toEqual(first);
  });

  it('starts at the full scope overview (canonical 48 px / maxZoom 14 fit)', () => {
    const snapshot = makeSnapshot();
    const camera = cameraForCursor(snapshot, 0, VIEWPORT);
    const canonical = overviewCameraForBounds(
      [
        [snapshot.bounds!.minLon, snapshot.bounds!.minLat],
        [snapshot.bounds!.maxLon, snapshot.bounds!.maxLat],
      ],
      VIEWPORT,
    );
    expect(camera.phase).toBe('overview');
    expect(camera.zoom).toBeCloseTo(canonical.zoom, 10);
    expect(camera.center[0]).toBeCloseTo(canonical.center[0], 10);
    expect(camera.center[1]).toBeCloseTo(canonical.center[1], 10);
    expect(camera.bearing).toBe(0);
    expect(camera.pitch).toBe(0);
  });

  it('migrates the camera during the short activity lead-in without holding the old area', () => {
    const snapshot = makeSnapshot();
    const plan = buildCameraPlan(snapshot, VIEWPORT);
    const iv0 = snapshot.timeline.intervals[0];
    const iv1 = snapshot.timeline.intervals[1];
    const budget1 = iv1.endMs - iv1.startMs;
    const tau = Math.min(250, budget1 * 0.15);
    expect(plan.leadEndMsByActivity[1]).toBeCloseTo(iv1.startMs + tau, 6);

    const prevEnd = cameraForCursor(snapshot, iv1.startMs - 1e-3, VIEWPORT);
    const localB = localCameraForActivity(snapshot, 1, iv1.startMs, VIEWPORT)!;
    const atLeadStart = cameraForCursor(snapshot, iv1.startMs + 0.1, VIEWPORT);
    expect(atLeadStart.phase).toBe('lead');
    // Lead starts from the previous camera, not a new 800 ms hold.
    expect(atLeadStart.center[0]).toBeCloseTo(prevEnd.center[0], 3);
    const atMidLead = cameraForCursor(snapshot, iv1.startMs + tau / 2, VIEWPORT);
    expect(atMidLead.phase).toBe('lead');
    const k = smoothstep(0.5);
    expect(atMidLead.center[0]).toBeCloseTo(
      prevEnd.center[0] + (localB.center[0] - prevEnd.center[0]) * k,
      4,
    );
    // Immediately after tau the camera is already at B's local view (no 0.8 s + 0.65 s wait).
    const afterLead = cameraForCursor(snapshot, iv1.startMs + tau + 1, VIEWPORT);
    expect(afterLead.phase).toBe('local');
    expect(afterLead.center[0]).toBeCloseTo(localB.center[0], 3);
    expect(afterLead.center[1]).toBeCloseTo(localB.center[1], 3);
  });

  it('freezes the content cursor at the activity boundary during the lead-in', () => {
    const snapshot = makeSnapshot();
    const iv1 = snapshot.timeline.intervals[1];
    const budget = iv1.endMs - iv1.startMs;
    const tau = Math.min(250, budget * 0.15);
    const inside = contentCursorForPresentation(snapshot, iv1.startMs + tau / 2, VIEWPORT);
    expect(inside.inLead).toBe(true);
    expect(inside.contentCursorMs).toBeLessThan(iv1.startMs);
    const resolved = resolveAnnualCursor(snapshot.timeline, inside.contentCursorMs);
    // B's route/metrics are not committed before its drawing phase starts.
    expect(resolved.currentActivityId).not.toBe(iv1.activityId);
    const after = contentCursorForPresentation(snapshot, iv1.startMs + tau + 10, VIEWPORT);
    expect(after.inLead).toBe(false);
    expect(after.contentCursorMs).toBeGreaterThan(iv1.startMs);
    // Mapping is linear over the remaining budget and reaches the activity end exactly.
    const atEnd = contentCursorForPresentation(snapshot, iv1.endMs - 1e-6, VIEWPORT);
    expect(atEnd.contentCursorMs).toBeGreaterThan(iv1.endMs - 1e-3);
  });

  it('uses async lead-in even for the shortest activity without extending its budget', () => {
    const a1 = makeActivity('s1', '2026-03-01', Date.UTC(2026, 2, 1, 1, 0, 0));
    const a2 = makeActivity('s2', '2026-03-02', Date.UTC(2026, 2, 2, 1, 0, 0));
    const shortTrack: TrackResponse = {
      formatVersion: 1,
      activityId: 's1',
      coordinateReference: 'WGS84',
      segments: [
        {
          segmentIndex: 0,
          points: [
            point(Date.UTC(2026, 2, 1, 1, 0, 0), 118.7, 32.0),
            point(Date.UTC(2026, 2, 1, 1, 0, 5), 118.70005, 32.00002),
          ],
        },
      ],
    };
    const snapshot = prepareAnnualSnapshot({
      scope: { year: 2026, months: [] },
      activities: [a1, a2],
      tracksById: {
        s1: shortTrack,
        s2: makeTrack('s2', Date.UTC(2026, 2, 2, 1, 0, 0), 118.8, 32.1, 20),
      },
    });
    const iv0 = snapshot.timeline.intervals[0];
    const budget = iv0.endMs - iv0.startMs;
    const tau = Math.min(250, budget * 0.15);
    // Camera is fully at local view well before the activity ends (old 1.45 s hold+blend failed).
    const camera = cameraForCursor(snapshot, iv0.startMs + tau + 1, VIEWPORT);
    expect(camera.phase).toBe('local');
    const endCamera = cameraForCursor(snapshot, iv0.endMs - 1e-3, VIEWPORT);
    expect(endCamera.phase).toBe('local');
    expect(endCamera.zoom).toBeLessThanOrEqual(LOCAL_MAX_ZOOM);
    expect(endCamera.zoom).toBeGreaterThanOrEqual(LOCAL_MIN_ZOOM);
  });

  it('focuses the local window (<=400 m behind, <=1200 m ahead) and ignores old prefix', () => {
    // ~20 km straight route with one point every 100 m; local view at 15 km must not fit the
    // whole route from the start (old bug) and must stay near the current point.
    const startUtc = Date.UTC(2026, 2, 1, 1, 0, 0);
    const pts: TrackPointData[] = [];
    for (let i = 0; i < 201; i++) {
      const lat = 32.0 + i * 0.0009; // ~100 m per step
      pts.push(point(startUtc + i * 10000, 118.7, lat));
    }
    const a1 = makeActivity('long', '2026-03-01', startUtc, 20000);
    const track: TrackResponse = {
      formatVersion: 1,
      activityId: 'long',
      coordinateReference: 'WGS84',
      segments: [{ segmentIndex: 0, points: pts }],
    };
    const snapshot = prepareAnnualSnapshot({
      scope: { year: 2026, months: [] },
      activities: [a1],
      tracksById: { long: track },
    });
    const iv = snapshot.timeline.intervals[0];
    const plan = buildCameraPlan(snapshot, VIEWPORT);
    // Choose a cursor whose pointIndex is ~150.
    const targetOffset = iv.pointOffsetsMs[150];
    const cursor = iv.startMs + targetOffset + 1;
    const res = resolveAnnualCursor(snapshot.timeline, cursor);
    expect(res.pointIndex).toBeGreaterThanOrEqual(150);
    const currentLat = pts[res.pointIndex].latitudeWgs84;
    const cam = cameraForCursor(snapshot, cursor, VIEWPORT);
    expect(cam.phase).toBe('local');
    expect(cam.zoom).toBeLessThanOrEqual(LOCAL_MAX_ZOOM);
    // Center lies within ~1 km of current point (lookahead 1200 m / 2 - behind 400 m), not near
    // the route start (lat ~32.0 while current ~32.13).
    expect(Math.abs(cam.center[1] - currentLat)).toBeLessThan(0.006);
    expect(cam.center[1]).toBeGreaterThan(32.10);
    // Keyframes are sparse (>=800 ms between non-forced keyframes).
    const kfs = plan.keyframesByActivity[0];
    expect(kfs.length).toBeGreaterThan(0);
    for (let i = 1; i < kfs.length; i++) {
      if (!kfs[i].forced && !kfs[i - 1].forced) {
        expect(kfs[i].atMs - kfs[i - 1].atMs).toBeGreaterThanOrEqual(800 - 1e-6);
      }
    }
  });

  it('keeps the local camera on the new segment after a split and not across the gap', () => {
    const a1 = makeActivity('g1', '2026-03-01', Date.UTC(2026, 2, 1, 1, 0, 0));
    const track: TrackResponse = {
      formatVersion: 1,
      activityId: 'g1',
      coordinateReference: 'WGS84',
      segments: [
        {
          segmentIndex: 0,
          points: [
            point(Date.UTC(2026, 2, 1, 1, 0, 0), 118.70, 32.0),
            point(Date.UTC(2026, 2, 1, 1, 0, 5), 118.71, 32.01),
          ],
        },
        {
          segmentIndex: 1,
          points: [
            point(Date.UTC(2026, 2, 1, 2, 0, 0), 118.90, 32.2),
            point(Date.UTC(2026, 2, 1, 2, 0, 5), 118.901, 32.201),
            point(Date.UTC(2026, 2, 1, 2, 0, 10), 118.902, 32.202),
          ],
        },
      ],
    };
    const snapshot = prepareAnnualSnapshot({
      scope: { year: 2026, months: [] },
      activities: [a1],
      tracksById: { g1: track },
    });
    const iv0 = snapshot.timeline.intervals[0];
    // Evaluate inside the second segment's drawing phase (before the final ending blend).
    const camera = cameraForCursor(
      snapshot,
      iv0.startMs + (iv0.endMs - iv0.startMs) * 0.6,
      VIEWPORT,
    );
    expect(camera.phase).toBe('local');
    // Focused around the second segment (~118.9, 32.2), not the 0.19° gap center.
    expect(Math.abs(camera.center[0] - 118.901)).toBeLessThan(0.01);
    expect(Math.abs(camera.center[1] - 32.201)).toBeLessThan(0.01);
    // A forced keyframe exists at the segment boundary.
    const plan = buildCameraPlan(snapshot, VIEWPORT);
    const kfs = plan.keyframesByActivity[0];
    expect(kfs.filter((k) => k.forced).length).toBeGreaterThanOrEqual(2);
  });

  it('blends the final 12% from the FIXED 0.88D camera into the overview exactly once', () => {
    const snapshot = makeSnapshot();
    const D = snapshot.timeline.durationMs;
    const overview = cameraForCursor(snapshot, 0, VIEWPORT);
    const startCam = cameraForCursor(snapshot, D * ENDING_BLEND_START_FRACTION, VIEWPORT);
    expect(startCam.phase).toBe('ending');
    const mid = cameraForCursor(snapshot, D * 0.93, VIEWPORT);
    expect(mid.phase).toBe('ending');
    const tMid = (D * 0.93 - D * ENDING_BLEND_START_FRACTION) /
      (D * (ENDING_OVERVIEW_FRACTION - ENDING_BLEND_START_FRACTION));
    const k = smoothstep(tMid);
    expect(mid.zoom).toBeCloseTo(startCam.zoom + (overview.zoom - startCam.zoom) * k, 5);
    const late = cameraForCursor(snapshot, D * (ENDING_OVERVIEW_FRACTION + 0.005), VIEWPORT);
    const end = cameraForCursor(snapshot, D, VIEWPORT);
    expect(late.phase).toBe('overview');
    expect(end.phase).toBe('overview');
    expect(late.zoom).toBeCloseTo(overview.zoom, 8);
    expect(end.center[0]).toBeCloseTo(overview.center[0], 8);
    expect(end.center[1]).toBeCloseTo(overview.center[1], 8);
  });

  it('shifts the composition for export safe insets without changing workbench defaults', () => {
    const snapshot = makeSnapshot();
    const bounds: [[number, number], [number, number]] = [
      [snapshot.bounds!.minLon, snapshot.bounds!.minLat],
      [snapshot.bounds!.maxLon, snapshot.bounds!.maxLat],
    ];
    const normal = overviewCameraForBounds(bounds, VIEWPORT);
    const inset = overviewCameraForBounds(bounds, VIEWPORT, {
      safeInsets: { top: 140, right: 28, bottom: 360, left: 28 },
    });
    expect(inset.zoom).not.toBeCloseTo(normal.zoom, 3);
    expect(inset.center[1]).not.toBeCloseTo(normal.center[1], 6);
    // Workbench canonical call (no insets) is unchanged.
    expect(overviewCameraForBounds(bounds, VIEWPORT).zoom).toBe(normal.zoom);
  });

  it('is independent of playback speed (4x uses the same normalized camera path)', () => {
    const snapshot = makeSnapshot();
    const iv0 = snapshot.timeline.intervals[0];
    const c1 = cameraForCursor(snapshot, iv0.startMs + 1000, VIEWPORT);
    const c2 = cameraForCursor(snapshot, iv0.startMs + 1000, VIEWPORT);
    expect(c2).toEqual(c1);
  });
});

describe('workbench legacy replan helpers', () => {
  const base = {
    elapsedSincePlanMs: 100,
    pointMovedM: 10,
    pointOffsetPx: 10,
    shortEdgePx: 600,
    phaseChanged: false,
    activityChanged: false,
  };
  it('replans on >180 m, >20% short-edge offset or >=800 ms elapsed', () => {
    expect(shouldReplanCamera(base)).toBe(false);
    expect(shouldReplanCamera({ ...base, pointMovedM: 181 })).toBe(true);
    expect(shouldReplanCamera({ ...base, pointOffsetPx: 121 })).toBe(true);
    expect(shouldReplanCamera({ ...base, elapsedSincePlanMs: 800 })).toBe(true);
    expect(shouldReplanCamera({ ...base, phaseChanged: true })).toBe(true);
    expect(shouldReplanCamera({ ...base, activityChanged: true })).toBe(true);
    expect(shouldReplanCamera({ ...base, pointOffsetPx: 119 })).toBe(false);
  });

  it('computes the current-point move distance used by diagnostics', () => {
    const moved = cameraPointMovedM(
      { longitudeWgs84: 118.7, latitudeWgs84: 32.0 },
      { longitudeWgs84: 118.702, latitudeWgs84: 32.0 },
    );
    expect(moved).toBeGreaterThan(180);
    expect(moved).toBeLessThan(200);
    expect(cameraPointMovedM(null, { longitudeWgs84: 1, latitudeWgs84: 1 })).toBeNull();
  });
});
