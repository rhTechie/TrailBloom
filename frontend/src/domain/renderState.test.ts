// Unit tests for the annual snapshot, progressive geometry, cumulative stats and export trim.
import { describe, expect, it } from 'vitest';
import {
  computeRenderState,
  prepareAnnualSnapshot,
  prepareEndpointTrimPlan,
  type AnnualSnapshot,
} from './renderState';
import { compileAnnualTimeline } from './annualPlayback';
import type { ActivityItem, TrackPointData, TrackResponse } from '../shared/types/api';

const T0 = Date.UTC(2026, 2, 13, 0, 32, 0); // 2026-03-13 08:32 Asia/Shanghai

interface PtSpec {
  ts: number;
  lon: number;
  lat: number;
  speed?: number | null;
  alt?: number | null;
  hr?: number | null;
  cad?: number | null;
  power?: number | null;
  temp?: number | null;
  dist?: number | null;
}

function point(spec: PtSpec): TrackPointData {
  return {
    timestampUtcMs: spec.ts,
    latitudeWgs84: spec.lat,
    longitudeWgs84: spec.lon,
    speedMps: spec.speed === undefined ? 5 : spec.speed,
    altitudeM: spec.alt === undefined ? 100 : spec.alt,
    heartRateBpm: spec.hr === undefined ? 120 : spec.hr,
    cadenceRpm: spec.cad === undefined ? 80 : spec.cad,
    powerW: spec.power === undefined ? null : spec.power,
    temperatureC: spec.temp === undefined ? 20 : spec.temp,
    distanceM: spec.dist ?? null,
    cumulativeAscentM: null,
    qualityFlags: [],
  };
}

function mkTrack(id: string, segments: PtSpec[][]): TrackResponse {
  return {
    formatVersion: 1,
    activityId: id,
    coordinateReference: 'WGS84',
    laps: [],
    segments: segments.map((pts, idx) => ({ segmentIndex: idx, points: pts.map(point) })),
  };
}

function mkAct(
  id: string,
  startTimeUtcMs: number,
  localStartDate: string,
  extra: Partial<ActivityItem> = {},
): ActivityItem {
  return {
    id,
    fileName: `${localStartDate}-${id.slice(0, 4)}.fit`,
    startTimeUtcMs,
    endTimeUtcMs: startTimeUtcMs + 600000,
    localStartDate,
    classification: 'OUTDOOR_TRACK',
    distanceM: 1000,
    ascentM: 10,
    movingTimeS: 300,
    elapsedTimeS: 600,
    summarySource: 'session',
    availableMetrics: ['speed', 'heartRate'],
    pointCount: 2,
    segmentCount: 1,
    qualityFlags: [],
    ...extra,
  };
}

const id = (n: number) => n.toString(16).padStart(32, '0');
const SCOPE = { year: 2026, months: [] as string[] };

function cursorAtPoint(snapshot: AnnualSnapshot, activityId: string, pointIndex: number): number {
  const iv = snapshot.timeline.intervals.find((i) => i.activityId === activityId)!;
  return iv.startMs + iv.pointOffsetsMs[pointIndex];
}

function renderAt(snapshot: AnnualSnapshot, cursorMs: number, trim?: any) {
  return computeRenderState(
    { cursorMs, speed: 1, isPlaying: false, selectedActivityId: null },
    snapshot,
    trim ? { trim } : {},
  );
}

describe('annual snapshot and progressive geometry', () => {
  it('renders only completed history and the current drawn prefix', () => {
    const a1 = id(1);
    const a2 = id(2);
    const tracks = {
      [a1]: mkTrack(a1, [
        [
          { ts: T0, lon: 118.0, lat: 32.0 },
          { ts: T0 + 1000, lon: 118.001, lat: 32.0 },
          { ts: T0 + 2000, lon: 118.002, lat: 32.0 },
        ],
      ]),
      [a2]: mkTrack(a2, [
        [
          { ts: T0 + 3600000, lon: 118.02, lat: 32.0 },
          { ts: T0 + 3601000, lon: 118.021, lat: 32.0 },
          { ts: T0 + 3602000, lon: 118.022, lat: 32.0 },
        ],
      ]),
    };
    const snapshot = prepareAnnualSnapshot({
      scope: SCOPE,
      activities: [mkAct(a1, T0, '2026-03-13'), mkAct(a2, T0 + 3600000, '2026-03-14')],
      tracksById: tracks,
    });
    expect(snapshot.timeline.intervals).toHaveLength(2);
    expect(snapshot.geometryById[a1].flat.points.length).toBe(3);

    // At cursor 0 nothing is drawn: no history, current prefix is only the first point.
    const at0 = renderAt(snapshot, 0);
    expect(at0.historySegments).toHaveLength(0);
    expect(at0.currentDoneSegments).toHaveLength(0);
    expect(at0.currentActivityId).toBe(a1);
    expect(at0.currentPointIndexInSegment).toBe(0);
    expect(at0.recordTimestampUtcMs).toBe(T0);

    // At the first activity's second point: current prefix has 2 points = 1 line, history empty.
    const at1 = renderAt(snapshot, cursorAtPoint(snapshot, a1, 1));
    expect(at1.completedActivityIds).toEqual([]);
    expect(at1.historySegments).toHaveLength(0);
    expect(at1.currentDoneSegments).toHaveLength(1);
    expect(at1.currentDoneSegments[0].coordinates).toHaveLength(2);
    expect(at1.currentDoneSegments[0].id).toBe(`${a1}:0:current`);

    // At the second activity's second point: first activity is history; second is prefix.
    const at2 = renderAt(snapshot, cursorAtPoint(snapshot, a2, 1));
    expect(at2.completedActivityIds).toEqual([a1]);
    expect(at2.historySegments).toHaveLength(1);
    expect(at2.historySegments[0].activityId).toBe(a1);
    expect(at2.historySegments[0].id).toBe(`${a1}:0`);
    expect(at2.currentDoneSegments).toHaveLength(1);
    expect(at2.currentDoneSegments[0].activityId).toBe(a2);

    // End of range: history has all drawable segments, current layer is empty.
    const atEnd = renderAt(snapshot, snapshot.timeline.durationMs);
    expect(atEnd.completedActivityIds).toEqual([a1, a2]);
    expect(atEnd.completedCount).toBe(2);
    expect(atEnd.currentActivity).toBeNull();
    expect(atEnd.currentPoint).toBeNull();
    expect(atEnd.currentDoneSegments).toHaveLength(0);
    expect(atEnd.historySegments).toHaveLength(2);
    expect(atEnd.recordTimestampUtcMs).toBe(T0 + 3602000);
    expect(atEnd.currentVersion).not.toBe(at2.currentVersion);
  });

  it('does not connect segments across a signal break and handles shared boundaries', () => {
    const aid = id(1);
    const track = mkTrack(aid, [
      [
        { ts: T0, lon: 118.0, lat: 32.0 },
        { ts: T0 + 1000, lon: 118.001, lat: 32.0 },
        { ts: T0 + 2000, lon: 118.002, lat: 32.0 },
      ],
      [
        { ts: T0 + 60000, lon: 118.02, lat: 32.0 },
        { ts: T0 + 61000, lon: 118.021, lat: 32.0 },
        { ts: T0 + 62000, lon: 118.022, lat: 32.0 },
      ],
    ]);
    const snapshot = prepareAnnualSnapshot({
      scope: SCOPE,
      activities: [mkAct(aid, T0, '2026-03-13')],
      tracksById: { [aid]: track },
    });
    const iv = snapshot.timeline.intervals[0];
    // At the shared boundary the later sample (segment 2, local 0) is current; only seg1 is drawn.
    const atBoundary = renderAt(snapshot, iv.startMs + iv.pointOffsetsMs[2]);
    expect(atBoundary.currentPointIndexInSegment).toBe(0);
    expect(atBoundary.currentSegmentIndex).toBe(1);
    expect(atBoundary.historySegments).toHaveLength(0);
    expect(atBoundary.currentDoneSegments).toHaveLength(1);
    expect(atBoundary.currentDoneSegments[0].segmentIndex).toBe(0);
    expect(atBoundary.currentDoneSegments[0].coordinates).toHaveLength(3);
    // No feature ever spans both segments (no line jumps from 118.002 to 118.02).
    for (const seg of [...atBoundary.currentDoneSegments, ...atBoundary.historySegments]) {
      for (let i = 1; i < seg.coordinates.length; i++) {
        expect(Math.abs(seg.coordinates[i][0] - seg.coordinates[i - 1][0])).toBeLessThan(0.01);
      }
    }
    // In the second segment the prefix grows to a second line.
    const atSecond = renderAt(snapshot, cursorAtPoint(snapshot, aid, 4));
    expect(atSecond.currentDoneSegments).toHaveLength(2);
    expect(atSecond.currentDoneSegments[1].id).toBe(`${aid}:1:current`);
    expect(atSecond.currentDoneSegments[1].coordinates).toHaveLength(2);
    // End: both segments are history, separately.
    const atEnd = renderAt(snapshot, snapshot.timeline.durationMs);
    expect(atEnd.historySegments).toHaveLength(2);
    expect(atEnd.historySegments.map((s) => s.segmentIndex)).toEqual([0, 1]);
    expect(atEnd.historySegments[1].coordinates[0][0]).toBeCloseTo(118.02, 6);
  });

  it('seeks backward correctly and re-renders the same prefix at the same cursor', () => {
    const a1 = id(1);
    const a2 = id(2);
    const tracks = {
      [a1]: mkTrack(a1, [
        [
          { ts: T0, lon: 118.0, lat: 32.0 },
          { ts: T0 + 1000, lon: 118.001, lat: 32.0 },
          { ts: T0 + 2000, lon: 118.002, lat: 32.0 },
        ],
      ]),
      [a2]: mkTrack(a2, [
        [
          { ts: T0 + 3600000, lon: 118.02, lat: 32.0 },
          { ts: T0 + 3601000, lon: 118.021, lat: 32.0 },
          { ts: T0 + 3602000, lon: 118.022, lat: 32.0 },
        ],
      ]),
    };
    const snapshot = prepareAnnualSnapshot({
      scope: SCOPE,
      activities: [mkAct(a1, T0, '2026-03-13'), mkAct(a2, T0 + 3600000, '2026-03-14')],
      tracksById: tracks,
    });
    const end = renderAt(snapshot, snapshot.timeline.durationMs);
    const mid = renderAt(snapshot, cursorAtPoint(snapshot, a2, 1));
    const back = renderAt(snapshot, cursorAtPoint(snapshot, a1, 1));
    expect(end.historySegments).toHaveLength(2);
    expect(mid.historySegments).toHaveLength(1);
    expect(back.historySegments).toHaveLength(0);
    expect(back.currentActivityId).toBe(a1);
    // Reproducible at the same cursor.
    const backAgain = renderAt(snapshot, cursorAtPoint(snapshot, a1, 1));
    expect(backAgain.historyVersion).toBe(back.historyVersion);
    expect(backAgain.currentVersion).toBe(back.currentVersion);
    expect(backAgain.currentDoneSegments).toEqual(back.currentDoneSegments);
    expect(backAgain.stats.cursor).toEqual(back.stats.cursor);
  });

  it('surfaces cached magnitude for current point metrics and keeps real zero values', () => {
    const aid = id(1);
    const track = mkTrack(aid, [
      [
        { ts: T0, lon: 118.0, lat: 32.0, hr: 120, cad: 0, speed: 0, power: null },
        { ts: T0 + 1000, lon: 118.001, lat: 32.0, hr: null, cad: 0, speed: 0, power: null },
        { ts: T0 + 2000, lon: 118.002, lat: 32.0, hr: 110, cad: 0, speed: 0, power: null },
      ],
    ]);
    const snapshot = prepareAnnualSnapshot({
      scope: SCOPE,
      activities: [mkAct(aid, T0, '2026-03-13', { availableMetrics: ['speed', 'cadence'] })],
      tracksById: { [aid]: track },
    });
    const at0 = renderAt(snapshot, 0);
    expect(at0.currentPoint!.cadenceRpm).toBe(0);
    expect(at0.currentPoint!.speedMps).toBe(0);
    expect(at0.currentPoint!.powerW).toBeNull();
    const at1 = renderAt(snapshot, cursorAtPoint(snapshot, aid, 1));
    expect(at1.currentPoint!.heartRateBpm).toBeNull();
    expect(at1.currentPoint!.cadenceRpm).toBe(0);
  });
});

describe('cumulative statistics (spec 3.2)', () => {
  it('counts activities only after their start and completed activities once', () => {
    const a1 = id(1);
    const a2 = id(2);
    const tracks = {
      [a1]: mkTrack(a1, [
        [
          { ts: T0, lon: 118.0, lat: 32.0 },
          { ts: T0 + 1000, lon: 118.001, lat: 32.0 },
        ],
      ]),
      [a2]: mkTrack(a2, [
        [
          { ts: T0 + 3600000, lon: 118.02, lat: 32.0 },
          { ts: T0 + 3601000, lon: 118.021, lat: 32.0 },
        ],
      ]),
    };
    const snapshot = prepareAnnualSnapshot({
      scope: SCOPE,
      activities: [mkAct(a1, T0, '2026-03-13'), mkAct(a2, T0 + 3600000, '2026-03-14')],
      tracksById: tracks,
    });
    const maybeFirst = snapshot.timeline.intervals[0].startMs;
    expect(renderAt(snapshot, 0).stats.cursor.activityCount).toBe(0);
    expect(renderAt(snapshot, 0).stats.cursor.activeDayCount).toBe(0);
    // At the exact start boundary of the second activity, only the first is counted.
    const boundary = snapshot.timeline.intervals[1].startMs;
    const atBoundary = renderAt(snapshot, boundary);
    expect(atBoundary.stats.cursor.activityCount).toBe(1);
    expect(atBoundary.stats.cursor.activeDayCount).toBe(1);
    // Strictly after the start: second activity counted, new day added.
    const after = renderAt(snapshot, boundary + 1);
    expect(after.stats.cursor.activityCount).toBe(2);
    expect(after.stats.cursor.activeDayCount).toBe(2);
    expect(maybeFirst).toBe(0);
    // End: both counted once, final values equal the full range summary.
    const end = renderAt(snapshot, snapshot.timeline.durationMs);
    expect(end.stats.cursor.activityCount).toBe(2);
    expect(end.stats.cursor.activeDayCount).toBe(2);
    expect(end.stats.cursor.distanceM).toBeCloseTo(end.stats.scope.distanceM!, 6);
    expect(end.stats.cursor.ascentM).toBeCloseTo(end.stats.scope.ascentM!, 6);
    expect(end.stats.cursor.movingTimeS).toBeCloseTo(end.stats.scope.movingTimeS!, 6);
  });

  it('scales in-progress prefixes by the complete summary and marks the cumulative value as estimated', () => {
    const aid = id(1);
    const track = mkTrack(aid, [
      [
        { ts: T0, lon: 118.0, lat: 32.0, alt: 100, speed: 5, hr: 120, cad: 80 },
        { ts: T0 + 5000, lon: 118.001, lat: 32.0, alt: 104, speed: 5, hr: 120, cad: 80 },
        { ts: T0 + 10000, lon: 118.002, lat: 32.0, alt: 108, speed: 0, hr: 120, cad: 80 },
        { ts: T0 + 15000, lon: 118.003, lat: 32.0, alt: 112, speed: 0, hr: 120, cad: 80 },
      ],
    ]);
    const act = mkAct(aid, T0, '2026-03-13', {
      distanceM: 3000, ascentM: 40, movingTimeS: 30, elapsedTimeS: 15,
      availableMetrics: ['speed', 'heartRate', 'cadence', 'altitude', 'temperature'],
    });
    const snapshot = prepareAnnualSnapshot({ scope: SCOPE, activities: [act], tracksById: { [aid]: track } });
    const geom = snapshot.geometryById[aid];
    const prefD = geom.distancePrefixM[1];
    const totalD = geom.distancePrefixM[3];
    expect(totalD).toBeGreaterThan(0);
    const cursor = cursorAtPoint(snapshot, aid, 1);
    const rs = renderAt(snapshot, cursor);
    expect(rs.currentPointIndexInSegment).toBe(1);
    // Distance: prefix ratio * full summary
    expect(rs.currentPartial.distanceM).toBeCloseTo((prefD / totalD) * 3000, 6);
    // Ascent: prefix 4 / total 12 * 40
    expect(geom.ascentPrefixM[1]).toBeCloseTo(4, 6);
    expect(geom.ascentPrefixM[3]).toBeCloseTo(12, 6);
    expect(rs.currentPartial.ascentM).toBeCloseTo((4 / 12) * 40, 6);
    // Moving time: first two edges add 5 s each (speed >= 0.5), last edge (both 0) adds nothing.
    expect(geom.movingPrefixS[1]).toBeCloseTo(5, 6);
    expect(geom.movingPrefixS[2]).toBeCloseTo(10, 6);
    expect(geom.movingPrefixS[3]).toBeCloseTo(10, 6);
    expect(rs.currentPartial.movingTimeS).toBeCloseTo((5 / 10) * 30, 6);
    expect(rs.currentPartial.distanceEstimated).toBe(true);
    expect(rs.currentPartial.ascentEstimated).toBe(true);
    expect(rs.currentPartial.movingTimeEstimated).toBe(true);
    expect(rs.stats.cursor.estimated).toBe(true);
    expect(rs.stats.cursor.pendingMetrics).toEqual([]);
    expect(rs.stats.cursor.distanceM).toBeCloseTo((prefD / totalD) * 3000, 4);
    // At the end, full summaries replace the estimates.
    const end = renderAt(snapshot, snapshot.timeline.durationMs);
    expect(end.stats.cursor.estimated).toBe(false);
    expect(end.stats.cursor.distanceM).toBeCloseTo(3000, 6);
    expect(end.stats.cursor.ascentM).toBeCloseTo(40, 6);
    expect(end.stats.cursor.movingTimeS).toBeCloseTo(30, 6);
  });

  it('falls back to the prefix when no complete summary exists', () => {
    const aid = id(1);
    const track = mkTrack(aid, [
      [
        { ts: T0, lon: 118.0, lat: 32.0, alt: 100 },
        { ts: T0 + 5000, lon: 118.001, lat: 32.0, alt: 104 },
        { ts: T0 + 10000, lon: 118.002, lat: 32.0, alt: 108 },
      ],
    ]);
    const act = mkAct(aid, T0, '2026-03-13', {
      distanceM: null, ascentM: null, movingTimeS: null, elapsedTimeS: null,
    });
    const snapshot = prepareAnnualSnapshot({ scope: SCOPE, activities: [act], tracksById: { [aid]: track } });
    const geom = snapshot.geometryById[aid];
    const rs = renderAt(snapshot, cursorAtPoint(snapshot, aid, 1));
    expect(rs.currentPartial.distanceM).toBeCloseTo(geom.distancePrefixM[1], 6);
    expect(rs.currentPartial.ascentM).toBeCloseTo(geom.ascentPrefixM[1], 6);
    expect(rs.currentPartial.movingTimeS).toBeCloseTo(geom.movingPrefixS[1], 6);
    expect(rs.stats.cursor.estimated).toBe(false);
    expect(rs.stats.cursor.pendingMetrics).toEqual([]);
  });

  it('keeps completed values and flags the current activity as pending when only the summary is available', () => {
    const a1 = id(1);
    const a2 = id(2);
    const tracks = {
      [a1]: mkTrack(a1, [
        [
          { ts: T0, lon: 118.0, lat: 32.0 },
          { ts: T0 + 1000, lon: 118.001, lat: 32.0 },
        ],
      ]),
      // Same coordinates -> zero distance prefix while full summary is 1000 m.
      [a2]: mkTrack(a2, [
        [
          { ts: T0 + 3600000, lon: 118.05, lat: 32.0 },
          { ts: T0 + 3601000, lon: 118.05, lat: 32.0 },
          { ts: T0 + 3602000, lon: 118.05, lat: 32.0 },
        ],
      ]),
    };
    const snapshot = prepareAnnualSnapshot({
      scope: SCOPE,
      activities: [
        mkAct(a1, T0, '2026-03-13', { distanceM: 2000, ascentM: 20, movingTimeS: 100 }),
        mkAct(a2, T0 + 3600000, '2026-03-14', { distanceM: 1000, ascentM: 0, movingTimeS: 0 }),
      ],
      tracksById: tracks,
    });
    const cursor = cursorAtPoint(snapshot, a2, 1);
    const rs = renderAt(snapshot, cursor);
    expect(rs.currentPartial.distanceM).toBeNull();
    expect(rs.currentPartial.pendingMetrics).toContain('distanceM');
    // Cumulative uses completed values and marks the current activity's metric as missing.
    expect(rs.stats.cursor.distanceM).toBeCloseTo(2000, 6);
    expect(rs.stats.cursor.pendingMetrics).toContain('distanceM');
    // Once the activity completes, its full summary is included.
    const end = renderAt(snapshot, snapshot.timeline.durationMs);
    expect(end.stats.cursor.distanceM).toBeCloseTo(3000, 6);
    expect(end.stats.cursor.pendingMetrics).toEqual([]);
  });

  it('builds year summary and filtered scope summary from the same annual detail', () => {
    const aMar = id(1);
    const aApr = id(2);
    const tracks = {
      [aMar]: mkTrack(aMar, [
        [
          { ts: T0, lon: 118.0, lat: 32.0 },
          { ts: T0 + 1000, lon: 118.001, lat: 32.0 },
        ],
      ]),
      [aApr]: mkTrack(aApr, [
        [
          { ts: T0 + 86400000, lon: 118.02, lat: 32.0 },
          { ts: T0 + 86401000, lon: 118.021, lat: 32.0 },
        ],
      ]),
    };
    const acts = [
      mkAct(aMar, T0, '2026-03-13', { distanceM: 2000, ascentM: 20, movingTimeS: 100 }),
      mkAct(aApr, T0 + 86400000, '2026-04-14', { distanceM: 3000, ascentM: 30, movingTimeS: 200 }),
    ];
    const fullYear = prepareAnnualSnapshot({ scope: SCOPE, activities: acts, tracksById: tracks });
    expect(fullYear.yearSummary.distanceM).toBeCloseTo(5000, 6);
    expect(fullYear.scopeSummary.distanceM).toBeCloseTo(5000, 6);
    expect(fullYear.scopeSummary.activityCount).toBe(2);
    const march = prepareAnnualSnapshot({ scope: { year: 2026, months: ['2026-03'] }, activities: acts, tracksById: tracks });
    expect(march.scopeSummary.distanceM).toBeCloseTo(2000, 6);
    expect(march.scopeSummary.activityCount).toBe(1);
    // The full-year total is still available for the collapsed item.
    expect(march.yearSummary.distanceM).toBeCloseTo(5000, 6);
    expect(march.yearSummary.activityCount).toBe(2);
    // Selecting every active month equals the full year.
    const allMonths = prepareAnnualSnapshot({
      scope: { year: 2026, months: ['2026-03', '2026-04'] },
      activities: acts,
      tracksById: tracks,
    });
    expect(allMonths.timeline.durationMs).toBe(fullYear.timeline.durationMs);
    expect(allMonths.timeline.intervals.map((i) => i.activityId)).toEqual(
      fullYear.timeline.intervals.map((i) => i.activityId),
    );
  });

  it('excludes failed or non-drawable activities and reports diagnostics/incomplete scopes', () => {
    const aGood = id(1);
    const aFailed = id(2);
    const aNoLine = id(3);
    const tracks = {
      [aGood]: mkTrack(aGood, [
        [
          { ts: T0, lon: 118.0, lat: 32.0 },
          { ts: T0 + 1000, lon: 118.001, lat: 32.0 },
        ],
      ]),
      [aNoLine]: mkTrack(aNoLine, [[{ ts: T0, lon: 118.0, lat: 32.0 }]]),
      // aFailed has no loaded track (simulates a failed cache request)
    };
    const acts = [
      mkAct(aGood, T0, '2026-03-13', { distanceM: 1000 }),
      mkAct(aFailed, T0 + 3600000, '2026-04-14', { distanceM: 5000 }),
      mkAct(aNoLine, T0 + 7200000, '2026-03-15', { distanceM: 700 }),
    ];
    const full = prepareAnnualSnapshot({
      scope: { year: 2026, months: [] },
      activities: acts,
      tracksById: tracks,
      failedTrackIds: [aFailed],
    });
    expect(full.incomplete).toBe(true);
    expect(full.yearIncomplete).toBe(true);
    expect(full.includedActivities.map((a) => a.id)).toEqual([aGood]);
    expect(full.yearSummary.distanceM).toBeCloseTo(1000, 6);
    expect(full.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(['TRACK_LOAD_FAILED', 'NO_DRAWABLE_TRACK']),
    );
    // A month that does not include the failed activity remains playable.
    const marchOnly = prepareAnnualSnapshot({
      scope: { year: 2026, months: ['2026-03'] },
      activities: acts,
      tracksById: tracks,
      failedTrackIds: [aFailed],
    });
    expect(marchOnly.incomplete).toBe(false);
    expect(marchOnly.includedActivities.map((a) => a.id)).toEqual([aGood]);
    // Full-year diagnostic for missing local date / start time
    const missing = prepareAnnualSnapshot({
      scope: SCOPE,
      activities: [
        mkAct(id(7), T0, '2026-03-13', { localStartDate: null }),
        mkAct(id(8), T0, '2026-03-13', { startTimeUtcMs: null }),
      ],
      tracksById: {},
    });
    expect(missing.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(['MISSING_LOCAL_DATE', 'MISSING_START_TIME']),
    );
  });
});

describe('export endpoint trim plan (source data and stats stay complete)', () => {
  function lineTrack(aid: string): TrackResponse {
    const pts: PtSpec[] = [];
    for (let i = 0; i < 10; i++) {
      pts.push({ ts: T0 + i * 10000, lon: 118.0 + i * 0.001, lat: 32.0 });
    }
    return mkTrack(aid, [pts]);
  }

  it('pre-determines visible ranges from same-segment cumulative distance', () => {
    const aid = id(1);
    const track = lineTrack(aid);
    const act = mkAct(aid, T0, '2026-03-13', { distanceM: 5000, ascentM: 50, movingTimeS: 90 });
    const snapshot = prepareAnnualSnapshot({ scope: SCOPE, activities: [act], tracksById: { [aid]: track } });
    const plan = prepareEndpointTrimPlan(snapshot, 200);
    expect(plan.hasDrawable).toBe(true);
    expect(plan.omittedActivityIds).toEqual([]);
    const seg = plan.byActivity[aid].segments[0];
    // ~94.5 m spacing: keep indices whose distance from both ends is >= 200 m.
    expect(seg.lo).toBe(3);
    expect(seg.hi).toBe(6);
    // Trimmed coordinates determine the export camera bounds.
    expect(plan.bounds).not.toBeNull();
    expect(plan.bounds!.minLon).toBeCloseTo(118.003, 6);
    expect(plan.bounds!.maxLon).toBeCloseTo(118.006, 6);
    // Source data and stats remain complete when rendering a trimmed frame.
    const end = renderAt(snapshot, snapshot.timeline.durationMs, plan);
    expect(end.historySegments).toHaveLength(1);
    expect(end.historySegments[0].coordinates).toHaveLength(4);
    expect(end.historySegments[0].coordinates[0][0]).toBeCloseTo(118.003, 6);
    expect(end.stats.cursor.distanceM).toBeCloseTo(5000, 6);
    expect(end.stats.scope.distanceM).toBeCloseTo(5000, 6);
    // Mid-activity: the current prefix is clipped to the visible range, never showing the endpoint.
    const mid = renderAt(snapshot, cursorAtPoint(snapshot, aid, 4), plan);
    expect(mid.currentDoneSegments).toHaveLength(1);
    expect(mid.currentDoneSegments[0].coordinates[0][0]).toBeCloseTo(118.003, 6);
    expect(mid.currentDoneSegments[0].coordinates.length).toBe(2);
    // Before the visible range starts there is nothing to draw for the prefix.
    const early = renderAt(snapshot, cursorAtPoint(snapshot, aid, 2), plan);
    expect(early.currentDoneSegments).toHaveLength(0);
  });

  it('omits an activity that is too short and reports when nothing is drawable', () => {
    const aid = id(1);
    const track = lineTrack(aid);
    const act = mkAct(aid, T0, '2026-03-13', { distanceM: 5000 });
    const snapshot = prepareAnnualSnapshot({ scope: SCOPE, activities: [act], tracksById: { [aid]: track } });
    const plan = prepareEndpointTrimPlan(snapshot, 5000);
    expect(plan.hasDrawable).toBe(false);
    expect(plan.omittedActivityIds).toEqual([aid]);
    expect(plan.bounds).toBeNull();
  });
});
