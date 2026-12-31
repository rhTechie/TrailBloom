// Unit tests for the annual overview adaptive playback contract (spec 3.1).
import { describe, expect, it } from 'vitest';
import {
  annualActivityBudgetMs,
  buildReferenceProjection,
  compileAnnualTimeline,
  computeActivityCoveredCells,
  flattenTrack,
  hasDrawableLine,
  locatePoint,
  minimalLongitudeSpan,
  normalizeLongitude,
  resolveAnnualCursor,
} from './annualPlayback';
import type { ActivityItem, TrackPointData, TrackResponse } from '../shared/types/api';

const T0 = Date.UTC(2026, 2, 13, 0, 32, 0); // 2026-03-13 08:32 Asia/Shanghai

interface PtSpec {
  ts: number;
  lon: number;
  lat: number;
  speed?: number | null;
  alt?: number | null;
  dist?: number | null;
}

let seq = 0;
function point(spec: PtSpec): TrackPointData {
  return {
    timestampUtcMs: spec.ts,
    latitudeWgs84: spec.lat,
    longitudeWgs84: spec.lon,
    speedMps: spec.speed ?? 5,
    altitudeM: spec.alt ?? 10,
    heartRateBpm: 120,
    cadenceRpm: 80,
    powerW: null,
    temperatureC: 20,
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
    segments: segments.map((pts, idx) => ({
      segmentIndex: idx,
      points: pts.map(point),
    })),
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

function twoPointTrack(aid: string, lon1: number, lat1: number, lon2: number, lat2: number, t = T0): TrackResponse {
  return mkTrack(aid, [
    [
      { ts: t, lon: lon1, lat: lat1 },
      { ts: t + 60000, lon: lon2, lat: lat2 },
    ],
  ]);
}

function coverageBudgets(
  acts: ActivityItem[],
  tracks: Record<string, TrackResponse>,
  scope: { year: number; months: string[] },
) {
  const tl = compileAnnualTimeline(scope, acts, tracks);
  const drawablePoints: Array<{ lon: number; lat: number }> = [];
  for (const iv of tl.intervals) {
    const flat = flattenTrack(tracks[iv.activityId]);
    for (const seg of flat.segments) {
      if (seg.points.length < 2) continue;
      for (const p of seg.points) drawablePoints.push({ lon: p.longitudeWgs84, lat: p.latitudeWgs84 });
    }
  }
  const projection = buildReferenceProjection(drawablePoints)!;
  const covered = new Set<string>();
  const out: Array<{ activityId: string; C: number; U: number; budget: number }> = [];
  for (const iv of tl.intervals) {
    const flat = flattenTrack(tracks[iv.activityId]);
    const cells = computeActivityCoveredCells(flat, projection);
    let U = 0;
    for (const c of cells) if (!covered.has(c)) U++;
    for (const c of cells) covered.add(c);
    out.push({ activityId: iv.activityId, C: cells.size, U, budget: annualActivityBudgetMs(cells.size, U) });
  }
  return { tl, out };
}

describe('reference viewport and coverage grid (spec 3.1)', () => {
  it('normalizes longitude to [0,360) and picks the minimal circular span', () => {
    expect(normalizeLongitude(-180)).toBe(0);
    expect(normalizeLongitude(180)).toBe(0);
    expect(normalizeLongitude(179)).toBe(359);
    expect(normalizeLongitude(0)).toBe(180);
    // 298..299 -> internal gap 1, wrap gap 359 -> start 298, span 1
    const s1 = minimalLongitudeSpan([298, 298.5, 299]);
    expect(s1.start).toBe(298);
    expect(s1.span).toBeCloseTo(1, 10);
    // 0 and 180 -> both gaps 180, tie picks smaller start (0)
    const s2 = minimalLongitudeSpan([0, 180]);
    expect(s2.start).toBe(0);
    expect(s2.span).toBeCloseTo(180, 10);
    // all equal -> zero span
    expect(minimalLongitudeSpan([42, 42])).toEqual({ start: 42, span: 0 });
    // antimeridian-adjacent: 358, 359, 1 -> max gap 358..1, start 358, span 3
    const s3 = minimalLongitudeSpan([358, 359, 1]);
    expect(s3.start).toBe(358);
    expect(s3.span).toBeCloseTo(3, 10);
  });

  it('uses a fixed 1280x720 viewport, 48 px padding and a max zoom-14 pixel scale', () => {
    const p = buildReferenceProjection([
      { lon: 118.0, lat: 32.0 },
      { lon: 118.01, lat: 32.01 },
    ])!;
    expect(p.width).toBe(1280);
    expect(p.height).toBe(720);
    expect(p.padding).toBe(48);
    expect(p.maxZoom).toBe(14);
    expect(p.pxScale).toBe(512 * 2 ** 14);
    // The two points fit within the padded viewport (48..1232 / 48..672)
    for (const [lon, lat] of [
      [118.0, 32.0],
      [118.01, 32.01],
    ]) {
      const s = p.projectScreen(lon, lat);
      expect(s.sx).toBeGreaterThanOrEqual(48 - 1e-6);
      expect(s.sx).toBeLessThanOrEqual(1232 + 1e-6);
      expect(s.sy).toBeGreaterThanOrEqual(48 - 1e-6);
      expect(s.sy).toBeLessThanOrEqual(672 + 1e-6);
    }
    // A wide route is limited by the horizontal usable width, not maxZoom.
    const wide = buildReferenceProjection([
      { lon: 100, lat: 30 },
      { lon: 120, lat: 30 },
    ])!;
    expect(wide.pxScale).toBeCloseTo(1184 / (20 / 360), 6);
    // Zero spans use the maxZoom cap.
    const tiny = buildReferenceProjection([{ lon: 118, lat: 32 }])!;
    expect(tiny.pxScale).toBe(512 * 2 ** 14);
  });

  it('allocates 1500 + min(1500, 15*C) + min(3000, 40*U) ms per activity', () => {
    expect(annualActivityBudgetMs(0, 0)).toBe(1500);
    expect(annualActivityBudgetMs(1, 0)).toBe(1515);
    expect(annualActivityBudgetMs(1, 1)).toBe(1555);
    expect(annualActivityBudgetMs(100, 0)).toBe(3000);
    expect(annualActivityBudgetMs(100, 75)).toBe(6000);
    expect(annualActivityBudgetMs(300, 300)).toBe(6000);
  });

  it('a later activity on the same path gets no new-cell budget; a new area gets more', () => {
    const scope = { year: 2026, months: [] as string[] };
    const sameA = twoPointTrack(id(1), 118.0, 32.0, 118.01, 32.0);
    const sameB = twoPointTrack(id(2), 118.0, 32.0, 118.01, 32.0);
    const actsSame = [
      mkAct(id(1), T0, '2026-03-13'),
      mkAct(id(2), T0 + 3600000, '2026-03-13'),
    ];
    const { out: sameOut } = coverageBudgets(actsSame, { [id(1)]: sameA, [id(2)]: sameB }, scope);
    expect(sameOut[0].U).toBe(sameOut[0].C);
    expect(sameOut[1].U).toBe(0);
    expect(sameOut[0].budget).toBeGreaterThan(sameOut[1].budget);
    expect(sameOut[1].budget).toBe(annualActivityBudgetMs(sameOut[1].C, 0));

    const farB = twoPointTrack(id(2), 118.5, 32.5, 118.51, 32.51);
    const { out: farOut } = coverageBudgets(actsSame, { [id(1)]: sameA, [id(2)]: farB }, scope);
    expect(farOut[1].U).toBe(farOut[1].C);
    expect(farOut[1].U).toBeGreaterThan(0);
    expect(farOut[1].budget).toBe(annualActivityBudgetMs(farOut[1].C, farOut[1].C));
  });

  it('densifying the same route keeps the budget approximately identical', () => {
    const scope = { year: 2026, months: [] as string[] };
    const coarse = twoPointTrack(id(1), 118.0, 32.0, 118.02, 32.0);
    const denseSegs: PtSpec[] = [];
    for (let i = 0; i <= 20; i++) {
      denseSegs.push({ ts: T0 + i * 3000, lon: 118.0 + (0.02 * i) / 20, lat: 32.0 });
    }
    const dense = mkTrack(id(1), [denseSegs]);
    const a = [mkAct(id(1), T0, '2026-03-13')];
    const { out: coarseOut } = coverageBudgets(a, { [id(1)]: coarse }, scope);
    const { out: denseOut } = coverageBudgets(a, { [id(1)]: dense }, scope);
    expect(denseOut[0].C).toBeGreaterThan(0);
    // Densifying replaces one long edge with many short ones: cell coverage stays close.
    expect(Math.abs(denseOut[0].C - coarseOut[0].C)).toBeLessThanOrEqual(Math.max(4, coarseOut[0].C * 0.25));
    expect(Math.abs(denseOut[0].budget - coarseOut[0].budget)).toBeLessThanOrEqual(300);
  });
});

describe('activity-internal point replay (spec 3.1)', () => {
  it('clamps edge weights to [250, 5000] ms and quarters identical-coordinate edges', () => {
    const aid = id(1);
    const scope = { year: 2026, months: [] as string[] };
    const seg = [
      { ts: T0, lon: 118.0, lat: 32.0 },
      { ts: T0 + 10000, lon: 118.001, lat: 32.0 },
      { ts: T0 + 10000, lon: 118.001, lat: 32.0 }, // same coords, dt=0 -> clamp 250 * 0.25 = 62.5
    ];
    const track = mkTrack(aid, [seg]);
    const tl = compileAnnualTimeline(scope, [mkAct(aid, T0, '2026-03-13')], { [aid]: track });
    const iv = tl.intervals[0];
    const B = iv.endMs - iv.startMs;
    const total = 5000 + 62.5;
    expect(iv.pointOffsetsMs[0]).toBe(0);
    expect(iv.pointOffsetsMs[1]).toBeCloseTo((5000 / total) * B, 6);
    expect(iv.pointOffsetsMs[2]).toBeCloseTo(B, 6);
    // dt under 250 ms is clamped up to 250
    const quick = mkTrack(aid, [
      [
        { ts: T0, lon: 118.0, lat: 32.0 },
        { ts: T0 + 50, lon: 118.001, lat: 32.0 },
        { ts: T0 + 100, lon: 118.002, lat: 32.0 },
      ],
    ]);
    const q = compileAnnualTimeline(scope, [mkAct(aid, T0, '2026-03-13')], { [aid]: quick }).intervals[0];
    expect(q.pointOffsetsMs[1]).toBeCloseTo(0.5 * (q.endMs - q.startMs), 6);
  });

  it('shares the boundary across a segment break with no cross-segment weight or geometry', () => {
    const aid = id(1);
    const scope = { year: 2026, months: [] as string[] };
    const track = mkTrack(aid, [
      [
        { ts: T0, lon: 118.0, lat: 32.0 },
        { ts: T0 + 10000, lon: 118.001, lat: 32.0 },
        { ts: T0 + 20000, lon: 118.002, lat: 32.0 },
      ],
      [
        { ts: T0 + 120000, lon: 118.02, lat: 32.0 },
        { ts: T0 + 130000, lon: 118.021, lat: 32.0 },
      ],
    ]);
    const tl = compileAnnualTimeline(scope, [mkAct(aid, T0, '2026-03-13')], { [aid]: track });
    const iv = tl.intervals[0];
    expect(Array.from(iv.segmentStartIndices)).toEqual([0, 3]);
    expect(iv.pointOffsetsMs.length).toBe(5);
    const B = iv.endMs - iv.startMs;
    // seg0: 5000 + 5000, cross-segment edge carries no weight, seg1: 5000
    expect(iv.pointOffsetsMs[1]).toBeCloseTo((5000 / 15000) * B, 6);
    expect(iv.pointOffsetsMs[2]).toBeCloseTo((10000 / 15000) * B, 6);
    expect(iv.pointOffsetsMs[3]).toBeCloseTo(iv.pointOffsetsMs[2], 10);
    expect(iv.pointOffsetsMs[4]).toBeCloseTo(B, 6);
    // right-side binary search: shared boundary resolves to the later sample (segment 2, local 0)
    const boundary = iv.startMs + iv.pointOffsetsMs[2];
    const res = resolveAnnualCursor(tl, boundary);
    expect(res.currentActivityId).toBe(aid);
    expect(res.pointIndex).toBe(3);
    const loc = locatePoint(iv.segmentStartIndices, res.pointIndex);
    expect(loc.segmentOrdinal).toBe(1);
    expect(loc.localIndex).toBe(0);
  });

  it('keeps single-point segments as record samples but not drawable lines', () => {
    const aid = id(1);
    const track = mkTrack(aid, [
      [{ ts: T0, lon: 118.0, lat: 32.0 }],
      [
        { ts: T0 + 1000, lon: 118.01, lat: 32.0 },
        { ts: T0 + 2000, lon: 118.02, lat: 32.0 },
      ],
    ]);
    const flat = flattenTrack(track);
    expect(flat.points.length).toBe(3);
    expect(Array.from(flat.segmentStartIndices)).toEqual([0, 1]);
    expect(hasDrawableLine(flat)).toBe(true);
    const tl = compileAnnualTimeline({ year: 2026, months: [] }, [mkAct(aid, T0, '2026-03-13')], { [aid]: track });
    const iv = tl.intervals[0];
    expect(iv.pointOffsetsMs.length).toBe(3);
    // seg0 single point shares the boundary with seg1 start
    expect(iv.pointOffsetsMs[0]).toBeCloseTo(iv.pointOffsetsMs[1], 10);
    expect(iv.pointOffsetsMs[2]).toBeCloseTo(iv.endMs - iv.startMs, 6);
  });

  it('orders by start time then id and serializes overlapping real intervals without gaps', () => {
    const actA = mkAct(id(2), T0, '2026-03-13'); // id(2) > id(1)
    const actB = mkAct(id(1), T0, '2026-03-13'); // same start, smaller id -> first
    const actC = mkAct(id(3), T0 + 500000, '2026-03-13'); // overlaps A/B real time
    const tracks = {
      [id(1)]: twoPointTrack(id(1), 118.0, 32.0, 118.01, 32.0),
      [id(2)]: twoPointTrack(id(2), 118.02, 32.0, 118.03, 32.0),
      [id(3)]: twoPointTrack(id(3), 118.04, 32.0, 118.05, 32.0, T0 + 500000),
    };
    const tl = compileAnnualTimeline({ year: 2026, months: [] }, [actA, actB, actC], tracks);
    expect(tl.intervals.map((iv) => iv.activityId)).toEqual([id(1), id(2), id(3)]);
    for (let i = 1; i < tl.intervals.length; i++) {
      expect(tl.intervals[i].startMs).toBe(tl.intervals[i - 1].endMs);
    }
    expect(tl.durationMs).toBe(tl.intervals[tl.intervals.length - 1].endMs);
    // Overlap does not change serial order; cursor at third interval start has two completed.
    const res = resolveAnnualCursor(tl, tl.intervals[2].startMs);
    expect(res.completedCount).toBe(2);
    expect(res.currentActivityId).toBe(id(3));
    expect(res.pointIndex).toBe(0);
  });

  it('filters by configured-timezone localStartDate (month/year), including cross-day/month starts', () => {
    const aid = id(1);
    const track = twoPointTrack(aid, 118.0, 32.0, 118.01, 32.0);
    // UTC 2026-03-31 18:00 == Asia/Shanghai 2026-04-01 02:00 -> belongs to April
    const cross = mkAct(aid, Date.UTC(2026, 2, 31, 18, 0, 0), '2026-04-01');
    const april = compileAnnualTimeline({ year: 2026, months: ['2026-04'] }, [cross], { [aid]: track });
    expect(april.intervals).toHaveLength(1);
    const march = compileAnnualTimeline({ year: 2026, months: ['2026-03'] }, [cross], { [aid]: track });
    expect(march.intervals).toHaveLength(0);
    expect(march.durationMs).toBe(0);
    const year2025 = compileAnnualTimeline({ year: 2025, months: [] }, [cross], { [aid]: track });
    expect(year2025.intervals).toHaveLength(0);
  });

  it('empty scope has zero duration and resolves to no current activity', () => {
    const tl = compileAnnualTimeline({ year: 2026, months: ['2026-01'] }, [], {});
    expect(tl.durationMs).toBe(0);
    expect(tl.intervals).toHaveLength(0);
    expect(resolveAnnualCursor(tl, 0)).toEqual({ completedCount: 0, currentActivityId: null, pointIndex: -1, progress: 0 });
    expect(resolveAnnualCursor(tl, 5000)).toEqual({ completedCount: 0, currentActivityId: null, pointIndex: -1, progress: 0 });
  });

  it('half-open intervals: reaching end merges into history; reaching D completes the range', () => {
    const a1 = id(1);
    const a2 = id(2);
    const tracks = {
      [a1]: twoPointTrack(a1, 118.0, 32.0, 118.01, 32.0),
      [a2]: twoPointTrack(a2, 118.02, 32.0, 118.03, 32.0, T0 + 3600000),
    };
    const tl = compileAnnualTimeline(
      { year: 2026, months: [] },
      [mkAct(a1, T0, '2026-03-13'), mkAct(a2, T0 + 3600000, '2026-03-13')],
      tracks,
    );
    const iv0 = tl.intervals[0];
    const iv1 = tl.intervals[1];
    expect(resolveAnnualCursor(tl, 0)).toMatchObject({
      completedCount: 0,
      currentActivityId: a1,
      pointIndex: 0,
      progress: 0,
    });
    // exactly at the shared boundary: first is completed, second is current
    const atBoundary = resolveAnnualCursor(tl, iv1.startMs);
    expect(atBoundary.completedCount).toBe(1);
    expect(atBoundary.currentActivityId).toBe(a2);
    expect(atBoundary.pointIndex).toBe(0);
    expect(atBoundary.progress).toBe(0);
    // just before the boundary: still in the first interval
    const before = resolveAnnualCursor(tl, iv0.endMs - 0.001);
    expect(before.completedCount).toBe(0);
    expect(before.currentActivityId).toBe(a1);
    // end of range
    expect(resolveAnnualCursor(tl, tl.durationMs)).toEqual({
      completedCount: 2,
      currentActivityId: null,
      pointIndex: -1,
      progress: 1,
    });
    expect(resolveAnnualCursor(tl, tl.durationMs + 9999)).toEqual({
      completedCount: 2,
      currentActivityId: null,
      pointIndex: -1,
      progress: 1,
    });
  });

  it('60 activities each keep at least the 1.5 s base budget and sum to durationMs', () => {
    const acts: ActivityItem[] = [];
    const tracks: Record<string, TrackResponse> = {};
    for (let i = 0; i < 60; i++) {
      const aid = id(i + 1);
      const start = T0 + i * 86400000;
      acts.push(mkAct(aid, start, '2026-03-13'));
      tracks[aid] = twoPointTrack(aid, 118 + i * 0.001, 32 + (i % 7) * 0.001, 118.0005 + i * 0.001, 32 + (i % 7) * 0.001, start);
    }
    const tl = compileAnnualTimeline({ year: 2026, months: [] }, acts, tracks);
    expect(tl.intervals).toHaveLength(60);
    let total = 0;
    for (const iv of tl.intervals) {
      const budget = iv.endMs - iv.startMs;
      expect(budget).toBeGreaterThanOrEqual(1500);
      expect(budget).toBeLessThanOrEqual(6000);
      total += budget;
    }
    expect(tl.durationMs).toBe(total);
    expect(total).toBeGreaterThanOrEqual(60 * 1500);
  });
});

describe('annual cursor resolution (frozen contract)', () => {
  it('returns the required fields for in-activity, end and empty states', () => {
    const aid = id(1);
    const track = twoPointTrack(aid, 118.0, 32.0, 118.01, 32.0);
    const tl = compileAnnualTimeline({ year: 2026, months: [] }, [mkAct(aid, T0, '2026-03-13')], { [aid]: track });
    const mid = resolveAnnualCursor(tl, tl.durationMs / 2);
    expect(Object.keys(mid).sort()).toEqual(['completedCount', 'currentActivityId', 'pointIndex', 'progress']);
    expect(mid.currentActivityId).toBe(aid);
    expect(mid.completedCount).toBe(0);
    expect(mid.progress).toBeCloseTo(0.5, 6);
    const end = resolveAnnualCursor(tl, tl.durationMs);
    expect(end).toEqual({ completedCount: 1, currentActivityId: null, pointIndex: -1, progress: 1 });
    const empty = resolveAnnualCursor(
      compileAnnualTimeline({ year: 2026, months: [] }, [], {}),
      0,
    );
    expect(empty).toEqual({ completedCount: 0, currentActivityId: null, pointIndex: -1, progress: 0 });
  });

  it('uses right-side binary search when multiple points share an offset', () => {
    const aid = id(1);
    const track = mkTrack(aid, [
      [
        { ts: T0, lon: 118.0, lat: 32.0 },
        { ts: T0 + 1000, lon: 118.01, lat: 32.0 },
      ],
      [
        { ts: T0 + 2000, lon: 118.02, lat: 32.0 },
        { ts: T0 + 3000, lon: 118.03, lat: 32.0 },
      ],
    ]);
    const tl = compileAnnualTimeline({ year: 2026, months: [] }, [mkAct(aid, T0, '2026-03-13')], { [aid]: track });
    const iv = tl.intervals[0];
    // seg1 first point shares offset with seg0 last point
    expect(iv.pointOffsetsMs[2]).toBeCloseTo(iv.pointOffsetsMs[1], 10);
    const atBoundary = resolveAnnualCursor(tl, iv.startMs + iv.pointOffsetsMs[1]);
    expect(atBoundary.pointIndex).toBe(2);
  });

  it('never advances past the duration and handles negative cursors', () => {
    const aid = id(1);
    const track = twoPointTrack(aid, 118.0, 32.0, 118.01, 32.0);
    const tl = compileAnnualTimeline({ year: 2026, months: [] }, [mkAct(aid, T0, '2026-03-13')], { [aid]: track });
    expect(resolveAnnualCursor(tl, -100).completedCount).toBe(0);
    expect(resolveAnnualCursor(tl, -100).pointIndex).toBe(0);
    expect(resolveAnnualCursor(tl, tl.durationMs * 10).completedCount).toBe(1);
  });
});
