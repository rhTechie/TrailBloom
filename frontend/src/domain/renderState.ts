// Unified RenderState for the annual overview (spec 3.1/3.2). Pure module: no DOM, no MapLibre.
// A snapshot (scope + tracks + activities) precomputes the annual timeline, per-activity geometry,
// stats prefixes and drawable segments. Each cursor resolution only updates the changed geometry.
import type { ActivityItem, StatsResponse, TrackPointData, TrackResponse } from '../shared/types/api';
import {
  ANNUAL_PROFILE,
  annualScopeCandidates,
  collectAnnualDiagnostics,
  compileAnnualTimeline,
  computeScopeBounds,
  flattenTrack,
  hasDrawableLine,
  locatePoint,
  resolveAnnualCursor,
  type AnnualCursorResolution,
  type AnnualDiagnostic,
  type AnnualInterval,
  type AnnualScope,
  type AnnualSpeed,
  type AnnualTimeline,
  type FlatTrack,
  type WgsBounds,
} from './annualPlayback';

export type { AnnualScope, AnnualSpeed, AnnualTimeline, AnnualInterval, AnnualDiagnostic, WgsBounds };

export type CurrentMetricKey = 'distanceM' | 'ascentM' | 'movingTimeS';

export interface PlaybackSlice {
  cursorMs: number;
  speed: AnnualSpeed;
  isPlaying: boolean;
  selectedActivityId: string | null;
}

export interface StatsBlock {
  activityCount: number;
  activeDayCount: number;
  distanceM: number | null;
  ascentM: number | null;
  movingTimeS: number | null;
  summarySource: 'session' | 'recomputed' | 'mixed' | string;
  /** True when an in-progress value was scaled from partial prefixes by the full summary. */
  estimated: boolean;
  /** Metrics of the currently active activity that have no usable partial info yet. */
  pendingMetrics: CurrentMetricKey[];
}

export interface CurrentPointInfo {
  timestampUtcMs: number;
  latitudeWgs84: number;
  longitudeWgs84: number;
  speedMps: number | null;
  altitudeM: number | null;
  heartRateBpm: number | null;
  cadenceRpm: number | null;
  powerW: number | null;
  temperatureC: number | null;
  distanceM: number | null;
  cumulativeAscentM: number | null;
  qualityFlags: string[];
}

export interface CurrentPartialStats {
  distanceM: number | null;
  ascentM: number | null;
  movingTimeS: number | null;
  distanceEstimated: boolean;
  ascentEstimated: boolean;
  movingTimeEstimated: boolean;
  pendingMetrics: CurrentMetricKey[];
}

/** A stable drawable polyline segment: id = `activityId:segmentIndex` (+ split suffix if wrapped). */
export interface DrawableSegment {
  id: string;
  activityId: string;
  segmentIndex: number;
  coordinates: number[][];
}

export interface ActivityGeometry {
  activityId: string;
  flat: FlatTrack;
  segmentStartIndices: Uint32Array;
  pointOffsetsMs: Float64Array;
  distancePrefixM: Float64Array;
  ascentPrefixM: Float64Array;
  movingPrefixS: Float64Array;
  bounds: WgsBounds | null;
  /** Prebuilt full drawable segments (stable ids) reused by history/current prefix rendering. */
  fullSegmentsByOrdinal: DrawableSegment[][];
}

export interface AnnualSnapshot {
  scope: AnnualScope;
  timeline: AnnualTimeline;
  includedActivities: ActivityItem[];
  activitiesById: Record<string, ActivityItem>;
  geometryById: Record<string, ActivityGeometry>;
  yearSummary: StatsBlock;
  scopeSummary: StatsBlock;
  diagnostics: AnnualDiagnostic[];
  failedTrackIds: string[];
  incomplete: boolean;
  yearIncomplete: boolean;
  bounds: WgsBounds | null;
  version: string;
  /** Completed-sum prefixes (length intervals.length + 1). */
  completedDistancePrefix: Float64Array;
  completedAscentPrefix: Float64Array;
  completedMovingPrefix: Float64Array;
  completedDayCountPrefix: Uint32Array;
  dayFirstIndex: Map<string, number>;
  /** Lazy caches so each completed boundary / point index is built at most once. */
  historyCache: Map<string, DrawableSegment[]>;
  /** Single-entry cache for the current drawn prefix (avoids retaining every prefix). */
  currentCache: { key: string; segments: DrawableSegment[] } | null;
  /** Single-entry cache for the active activity's full context route. */
  contextCache: { key: string; segments: DrawableSegment[] } | null;
}

export interface EndpointTrimSegment {
  segmentIndex: number;
  lo: number;
  hi: number;
}

export interface EndpointTrimActivity {
  activityId: string;
  segments: EndpointTrimSegment[];
  hasDrawable: boolean;
}

export interface EndpointTrimPlan {
  meters: number;
  byActivity: Record<string, EndpointTrimActivity>;
  bounds: WgsBounds | null;
  hasDrawable: boolean;
  omittedActivityIds: string[];
}

export interface RenderState {
  scope: AnnualScope;
  /** Content cursor used for trajectory/stats resolution. */
  cursorMs: number;
  /** Presentation cursor (camera/clock timeline; may lead the content during activity lead-in). */
  presentationCursorMs?: number;
  durationMs: number;
  isPlaying: boolean;
  speed: AnnualSpeed;
  selectedActivityId: string | null;
  timelineState: 'empty' | 'in_activity' | 'completed';
  completedCount: number;
  completedActivityIds: string[];
  currentActivity: ActivityItem | null;
  currentActivityId: string | null;
  currentPoint: CurrentPointInfo | null;
  currentSegmentIndex: number | null;
  currentPointIndexInSegment: number;
  currentProgress: number;
  currentPartial: CurrentPartialStats;
  recordTimestampUtcMs: number | null;
  /** True once the cursor is strictly inside the active activity's interval. */
  currentRideActive: boolean;
  /** Full route of the active activity (trim-aware) for low-alpha context. */
  currentActivityFullSegments: DrawableSegment[];
  /** Already drawn yellow prefix of the active activity (trim-aware). */
  currentProgressSegments: DrawableSegment[];
  /** Current progress point (trim-aware); null once the activity is complete. */
  currentProgressPoint: {
    longitudeWgs84: number;
    latitudeWgs84: number;
    timestampUtcMs: number;
  } | null;
  /** Current activity's drawn prefix segments (history layer + current layer combined final state). */
  currentDoneSegments: DrawableSegment[];
  /** Completed activities' segments in playback order. */
  historySegments: DrawableSegment[];
  historyVersion: string;
  currentVersion: string;
  currentContextVersion: string;
  currentProgressVersion: string;
  currentPointVersion: string;
  stats: {
    year: StatsBlock;
    scope: StatsBlock;
    cursor: StatsBlock;
  };
  incomplete: boolean;
  empty: boolean;
  diagnostics: AnnualDiagnostic[];
  trim?: EndpointTrimPlan;
}

// ---------------------------------------------------------------------------
// Small math helpers
// ---------------------------------------------------------------------------

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371008.8;
  const r1 = (lat1 * Math.PI) / 180;
  const r2 = (lat2 * Math.PI) / 180;
  const dLat = r2 - r1;
  const dLonDeg = (((lon2 - lon1 + 180) % 360) + 360) % 360 - 180;
  const dLon = (dLonDeg * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(r1) * Math.cos(r2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(Math.max(0, a))));
}

function summarySourceAggregate(sources: string[]): string {
  if (!sources.length) return 'session';
  if (sources.every((s) => s === 'session')) return 'session';
  if (sources.every((s) => s === 'recomputed')) return 'recomputed';
  return 'mixed';
}

function emptyStatsBlock(): StatsBlock {
  return {
    activityCount: 0,
    activeDayCount: 0,
    distanceM: 0,
    ascentM: 0,
    movingTimeS: 0,
    summarySource: 'session',
    estimated: false,
    pendingMetrics: [],
  };
}

function fullSummaryBlock(acts: ActivityItem[]): StatsBlock {
  const days = new Set<string>();
  let dist = 0;
  let asc = 0;
  let mov = 0;
  for (const a of acts) {
    if (a.distanceM != null) dist += a.distanceM;
    if (a.ascentM != null) asc += a.ascentM;
    if (a.movingTimeS != null) mov += a.movingTimeS;
    if (a.localStartDate) days.add(a.localStartDate);
  }
  return {
    activityCount: acts.length,
    activeDayCount: days.size,
    distanceM: Math.round(dist * 100) / 100,
    ascentM: Math.round(asc * 100) / 100,
    movingTimeS: Math.round(mov * 100) / 100,
    summarySource: summarySourceAggregate(acts.map((a) => a.summarySource || 'session')),
    estimated: false,
    pendingMetrics: [],
  };
}

/** Only completed or empty blocks carry plain numbers; in-progress values may be estimated/pending. */
export function summaryFromServerStats(s: StatsResponse | null | undefined): StatsBlock | null {
  if (!s) return null;
  return {
    activityCount: s.activityCount,
    activeDayCount: s.activeDayCount,
    distanceM: s.distanceM,
    ascentM: s.ascentM,
    movingTimeS: s.movingTimeS,
    summarySource: s.summarySource,
    estimated: false,
    pendingMetrics: [],
  };
}

// ---------------------------------------------------------------------------
// Snapshot construction
// ---------------------------------------------------------------------------

export interface AnnualSnapshotInput {
  scope: AnnualScope;
  /** All loaded OUTDOOR_TRACK activities (all years). */
  activities: readonly ActivityItem[];
  tracksById: Record<string, TrackResponse>;
  failedTrackIds?: readonly string[];
}

function buildStatsPrefixes(flat: FlatTrack, segmentStartIndices: Uint32Array) {
  const n = flat.points.length;
  const distancePrefixM = new Float64Array(n);
  const ascentPrefixM = new Float64Array(n);
  const movingPrefixS = new Float64Array(n);
  for (let si = 0; si < segmentStartIndices.length; si++) {
    const s = segmentStartIndices[si];
    const e = si + 1 < segmentStartIndices.length ? segmentStartIndices[si + 1] : n;
    if (s >= n) continue;
    let dist = s === 0 ? 0 : distancePrefixM[s - 1];
    let asc = s === 0 ? 0 : ascentPrefixM[s - 1];
    let mov = s === 0 ? 0 : movingPrefixS[s - 1];
    distancePrefixM[s] = dist;
    ascentPrefixM[s] = asc;
    movingPrefixS[s] = mov;
    for (let i = s + 1; i < e; i++) {
      const prev = flat.points[i - 1];
      const cur = flat.points[i];
      dist += haversineM(
        prev.latitudeWgs84,
        prev.longitudeWgs84,
        cur.latitudeWgs84,
        cur.longitudeWgs84,
      );
      if (prev.altitudeM != null && cur.altitudeM != null) {
        const da = cur.altitudeM - prev.altitudeM;
        if (da >= 3) asc += da;
      }
      const dtMs = cur.timestampUtcMs - prev.timestampUtcMs;
      if (dtMs > 0) {
        const v0 = prev.speedMps;
        const v1 = cur.speedMps;
        if (v0 != null || v1 != null) {
          const vmax = Math.max(v0 ?? Number.NEGATIVE_INFINITY, v1 ?? Number.NEGATIVE_INFINITY);
          if (vmax >= 0.5) mov += dtMs / 1000;
        } else if (dtMs <= 10000) {
          mov += dtMs / 1000;
        }
      }
      distancePrefixM[i] = dist;
      ascentPrefixM[i] = asc;
      movingPrefixS[i] = mov;
    }
  }
  return { distancePrefixM, ascentPrefixM, movingPrefixS };
}

function buildActivityGeometry(
  activityId: string,
  track: TrackResponse,
  interval: AnnualInterval,
): ActivityGeometry {
  const flat = flattenTrack(track);
  const segmentStartIndices = interval.segmentStartIndices;
  const prefixes = buildStatsPrefixes(flat, segmentStartIndices);
  const fullSegmentsByOrdinal: DrawableSegment[][] = flat.segments.map((seg) =>
    seg.points.length >= 2
      ? segmentDrawable(activityId, seg.segmentIndex, seg.points, 0, seg.points.length - 1, '')
      : [],
  );
  return {
    activityId,
    flat,
    segmentStartIndices,
    pointOffsetsMs: interval.pointOffsetsMs,
    ...prefixes,
    bounds: computeScopeBounds([{ flat }]),
    fullSegmentsByOrdinal,
  };
}

/**
 * Build a snapshot for a scope. Tracks are already fully loaded; failed ids are excluded
 * from summaries/timeline and flagged as incomplete for scopes that include them.
 */
export function prepareAnnualSnapshot(input: AnnualSnapshotInput): AnnualSnapshot {
  const scope = input.scope;
  const activities = input.activities;
  const tracksById = input.tracksById;
  const failedTrackIds = Array.from(new Set(input.failedTrackIds || []));
  const failed = new Set(failedTrackIds);
  const activitiesById: Record<string, ActivityItem> = {};
  for (const a of activities) activitiesById[a.id] = a;

  const diagnosticsResult = collectAnnualDiagnostics(scope, activities, tracksById, failedTrackIds);
  const yearCandidates = annualScopeCandidates({ year: scope.year, months: [] }, activities);
  const yearIncluded = yearCandidates.filter((a) => {
    if (failed.has(a.id)) return false;
    const t = tracksById[a.id];
    return !!t && hasDrawableLine(flattenTrack(t));
  });

  // Exclude failed ids from timeline compilation so a stale/partial cache can never enter playback.
  let tracksForCompile = tracksById;
  if (failed.size) {
    tracksForCompile = { ...tracksById };
    for (const id of failed) delete tracksForCompile[id];
  }
  const timeline = compileAnnualTimeline(scope, activities, tracksForCompile);
  const includedActivities = timeline.intervals
    .map((iv) => activitiesById[iv.activityId])
    .filter((a): a is ActivityItem => !!a);

  const geometryById: Record<string, ActivityGeometry> = {};
  for (const iv of timeline.intervals) {
    const track = tracksForCompile[iv.activityId];
    if (!track) continue;
    geometryById[iv.activityId] = buildActivityGeometry(iv.activityId, track, iv);
  }

  const bounds = computeScopeBounds(
    Object.values(geometryById).map((g) => ({ flat: g.flat })),
  );

  // Completed-sum prefixes indexed by interval count.
  const count = timeline.intervals.length;
  const completedDistancePrefix = new Float64Array(count + 1);
  const completedAscentPrefix = new Float64Array(count + 1);
  const completedMovingPrefix = new Float64Array(count + 1);
  const completedDayCountPrefix = new Uint32Array(count + 1);
  const dayFirstIndex = new Map<string, number>();
  const seenDays = new Set<string>();
  for (let i = 0; i < count; i++) {
    const act = activitiesById[timeline.intervals[i].activityId];
    completedDistancePrefix[i + 1] = completedDistancePrefix[i] + (act?.distanceM ?? 0);
    completedAscentPrefix[i + 1] = completedAscentPrefix[i] + (act?.ascentM ?? 0);
    completedMovingPrefix[i + 1] = completedMovingPrefix[i] + (act?.movingTimeS ?? 0);
    const date = act?.localStartDate || '';
    if (date) {
      if (!dayFirstIndex.has(date)) dayFirstIndex.set(date, i);
      if (!seenDays.has(date)) seenDays.add(date);
    }
    completedDayCountPrefix[i + 1] = seenDays.size;
  }

  const version = [
    scope.year,
    scope.months.join(','),
    timeline.intervals
      .map((iv) => {
        const a = activitiesById[iv.activityId];
        return `${iv.activityId}:${a?.pointCount ?? 0}:${a?.segmentCount ?? 0}`;
      })
      .join(','),
  ].join('|');

  return {
    scope,
    timeline,
    includedActivities,
    activitiesById,
    geometryById,
    yearSummary: yearIncluded.length ? fullSummaryBlock(yearIncluded) : emptyStatsBlock(),
    scopeSummary: includedActivities.length ? fullSummaryBlock(includedActivities) : emptyStatsBlock(),
    diagnostics: diagnosticsResult.diagnostics,
    failedTrackIds,
    incomplete: diagnosticsResult.incomplete,
    yearIncomplete: diagnosticsResult.yearIncomplete,
    bounds,
    version,
    completedDistancePrefix,
    completedAscentPrefix,
    completedMovingPrefix,
    completedDayCountPrefix,
    dayFirstIndex,
    historyCache: new Map(),
    currentCache: null,
    contextCache: null,
  };
}

/** Convenience: build the timeline only (e.g., export runner needs D before rendering). */
export function prepareAnnualTimeline(
  scope: AnnualScope,
  activities: readonly ActivityItem[],
  tracksById: Record<string, TrackResponse>,
): AnnualTimeline {
  return compileAnnualTimeline(scope, activities, tracksById);
}

// ---------------------------------------------------------------------------
// Drawable geometry builders (with optional endpoint trim)
// ---------------------------------------------------------------------------

/** Split a polyline when it crosses the antimeridian; returns stable id suffixes for each part. */
function splitAntimeridian(coords: number[][]): number[][][] {
  if (coords.length < 2) return [];
  const parts: number[][][] = [];
  let current: number[][] = [coords[0]];
  for (let i = 1; i < coords.length; i++) {
    const prev = coords[i - 1];
    const cur = coords[i];
    if (Math.abs(cur[0] - prev[0]) > 180) {
      if (current.length >= 2) parts.push(current);
      current = [cur];
    } else {
      current.push(cur);
    }
  }
  if (current.length >= 2) parts.push(current);
  return parts;
}

function toDrawableParts(
  activityId: string,
  segmentIndex: number,
  coords: number[][],
  suffix: string,
): DrawableSegment[] {
  const parts = splitAntimeridian(coords);
  const out: DrawableSegment[] = [];
  for (let i = 0; i < parts.length; i++) {
    const id = `${activityId}:${segmentIndex}${suffix}${i > 0 ? `#${i + 1}` : ''}`;
    out.push({ id, activityId, segmentIndex, coordinates: parts[i] });
  }
  return out;
}

function segmentDrawable(
  activityId: string,
  segmentIndex: number,
  points: TrackPointData[],
  lo: number,
  hi: number,
  suffix: string,
): DrawableSegment[] {
  if (lo < 0 || hi < lo || hi >= points.length) return [];
  const coords: number[][] = [];
  for (let i = lo; i <= hi; i++) coords.push([points[i].longitudeWgs84, points[i].latitudeWgs84]);
  if (coords.length < 2) return [];
  return toDrawableParts(activityId, segmentIndex, coords, suffix);
}

function trimSegmentRange(
  trim: EndpointTrimPlan | undefined,
  activityId: string,
  ordinal: number,
  segmentIndex: number,
  pointsLength: number,
): { lo: number; hi: number } {
  if (!trim) return { lo: 0, hi: pointsLength - 1 };
  const plan = trim.byActivity[activityId];
  if (!plan) return { lo: 0, hi: -1 };
  const seg = plan.segments[ordinal];
  if (!seg || seg.segmentIndex !== segmentIndex) return { lo: 0, hi: -1 };
  return { lo: seg.lo, hi: seg.hi };
}

/** Full history geometry for a completed activity (trimmed when an export trim plan is supplied). */
function pushCompletedActivitySegments(
  snapshot: AnnualSnapshot,
  activityId: string,
  out: DrawableSegment[],
  trim: EndpointTrimPlan | undefined,
): void {
  const geom = snapshot.geometryById[activityId];
  if (!geom) return;
  if (!trim) {
    for (const list of geom.fullSegmentsByOrdinal) {
      for (const d of list) out.push(d);
    }
    return;
  }
  for (let ordinal = 0; ordinal < geom.flat.segments.length; ordinal++) {
    const seg = geom.flat.segments[ordinal];
    if (seg.points.length < 2) continue;
    const { lo, hi } = trimSegmentRange(trim, activityId, ordinal, seg.segmentIndex, seg.points.length);
    if (hi - lo + 1 < 2) continue;
    for (const d of segmentDrawable(activityId, seg.segmentIndex, seg.points, lo, hi, '')) out.push(d);
  }
}

/** Full route (all drawable cache segments) of one activity, optionally endpoint-trimmed. */
function buildFullActivitySegments(
  snapshot: AnnualSnapshot,
  activityId: string,
  trim: EndpointTrimPlan | undefined,
): DrawableSegment[] {
  const geom = snapshot.geometryById[activityId];
  if (!geom) return [];
  const out: DrawableSegment[] = [];
  if (!trim) {
    for (const list of geom.fullSegmentsByOrdinal) {
      for (const d of list) out.push(d);
    }
    return out;
  }
  for (let ordinal = 0; ordinal < geom.flat.segments.length; ordinal++) {
    const seg = geom.flat.segments[ordinal];
    if (seg.points.length < 2) continue;
    const { lo, hi } = trimSegmentRange(
      trim,
      activityId,
      ordinal,
      seg.segmentIndex,
      seg.points.length,
    );
    if (hi - lo + 1 < 2) continue;
    for (const d of segmentDrawable(activityId, seg.segmentIndex, seg.points, lo, hi, '')) {
      out.push(d);
    }
  }
  return out;
}

/**
 * Current activity drawn prefix: complete previous segments + the already drawn slice of the
 * current segment. Single-point segments have no line. Shared boundaries keep each point in
 * its own segment; the current sample is the later one.
 */
function buildCurrentPrefixSegments(
  snapshot: AnnualSnapshot,
  activityId: string,
  pointIndex: number,
  currentOrdinal: number,
  localIndex: number,
  trim: EndpointTrimPlan | undefined,
): DrawableSegment[] {
  const geom = snapshot.geometryById[activityId];
  if (!geom) return [];
  const out: DrawableSegment[] = [];
  for (let ordinal = 0; ordinal < geom.flat.segments.length; ordinal++) {
    if (ordinal > currentOrdinal) break;
    const seg = geom.flat.segments[ordinal];
    if (seg.points.length < 2) continue;
    if (!trim) {
      if (ordinal < currentOrdinal) {
        for (const d of geom.fullSegmentsByOrdinal[ordinal]) out.push(d);
        continue;
      }
      // Current segment: reuse the prebuilt full geometry once the whole segment is drawn.
      if (localIndex >= seg.points.length - 1) {
        for (const d of geom.fullSegmentsByOrdinal[ordinal]) out.push(d);
        continue;
      }
      const coords: number[][] = [];
      for (let j = 0; j <= localIndex; j++) {
        coords.push([seg.points[j].longitudeWgs84, seg.points[j].latitudeWgs84]);
      }
      if (coords.length >= 2) {
        for (const d of splitAntimeridian(coords).map((part, i) => ({
          id: `${activityId}:${seg.segmentIndex}:current${i > 0 ? `#${i + 1}` : ''}`,
          activityId,
          segmentIndex: seg.segmentIndex,
          coordinates: part,
        }))) {
          out.push(d);
        }
      }
      continue;
    }
    const { lo, hi } = trimSegmentRange(trim, activityId, ordinal, seg.segmentIndex, seg.points.length);
    if (hi < lo) continue;
    let segHi = hi;
    if (ordinal === currentOrdinal) {
      const drawnHi = Math.min(hi, localIndex);
      if (drawnHi < lo) continue;
      segHi = drawnHi;
    }
    if (segHi - lo + 1 < 2) continue;
    for (const d of segmentDrawable(activityId, seg.segmentIndex, seg.points, lo, segHi, ':current')) out.push(d);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Endpoint trim plan (export only; source data and stats remain complete)
// ---------------------------------------------------------------------------

/**
 * Pre-determine endpoint trim ranges from the whole activity's same-segment cumulative
 * distance. Only endpoints within `meters` of the activity start/end are hidden; other
 * places on the route may still be visible.
 */
export function prepareEndpointTrimPlan(snapshot: AnnualSnapshot, meters: number): EndpointTrimPlan {
  const plan: EndpointTrimPlan = {
    meters,
    byActivity: {},
    bounds: null,
    hasDrawable: false,
    omittedActivityIds: [],
  };
  if (!meters || meters <= 0) {
    for (const act of snapshot.includedActivities) {
      plan.byActivity[act.id] = {
        activityId: act.id,
        segments: (snapshot.geometryById[act.id]?.flat.segments || []).map((s, i) => ({
          segmentIndex: s.segmentIndex,
          lo: 0,
          hi: s.points.length - 1,
        })),
        hasDrawable: !!snapshot.geometryById[act.id] && hasDrawableLine(snapshot.geometryById[act.id].flat),
      };
    }
    plan.bounds = snapshot.bounds;
    plan.hasDrawable = Object.values(plan.byActivity).some((a) => a.hasDrawable);
    return plan;
  }
  const visiblePoints: Array<{ lon: number; lat: number }> = [];
  for (const act of snapshot.includedActivities) {
    const geom = snapshot.geometryById[act.id];
    if (!geom) continue;
    const total = geom.distancePrefixM.length
      ? geom.distancePrefixM[geom.distancePrefixM.length - 1]
      : 0;
    const segments: EndpointTrimSegment[] = [];
    let hasDrawable = false;
    for (let ordinal = 0; ordinal < geom.flat.segments.length; ordinal++) {
      const seg = geom.flat.segments[ordinal];
      const startFlat = geom.segmentStartIndices[ordinal];
      let lo = -1;
      let hi = -1;
      for (let j = 0; j < seg.points.length; j++) {
        const flatIdx = startFlat + j;
        const dStart = geom.distancePrefixM[flatIdx] ?? 0;
        const dEnd = total - dStart;
        if (dStart >= meters && dEnd >= meters) {
          if (lo < 0) lo = j;
          hi = j;
        }
      }
      if (lo < 0) {
        segments.push({ segmentIndex: seg.segmentIndex, lo: 0, hi: -1 });
        continue;
      }
      segments.push({ segmentIndex: seg.segmentIndex, lo, hi });
      if (hi - lo + 1 >= 2) {
        hasDrawable = true;
        for (let j = lo; j <= hi; j++) {
          visiblePoints.push({ lon: seg.points[j].longitudeWgs84, lat: seg.points[j].latitudeWgs84 });
        }
      }
    }
    plan.byActivity[act.id] = { activityId: act.id, segments, hasDrawable };
    if (!hasDrawable) plan.omittedActivityIds.push(act.id);
  }
  plan.hasDrawable = Object.values(plan.byActivity).some((a) => a.hasDrawable);
  plan.bounds = visiblePoints.length ? boundsFromLonLat(visiblePoints) : null;
  return plan;
}

function boundsFromLonLat(points: ReadonlyArray<{ lon: number; lat: number }>): WgsBounds | null {
  if (!points.length) return null;
  // Reuse the projection helper's minimal-span logic via a tiny synthetic flat track.
  const lons: number[] = [];
  const lats: number[] = [];
  for (const p of points) {
    lons.push(p.lon);
    lats.push(p.lat);
  }
  const fakeFlat: FlatTrack = {
    segments: [
      {
        segmentIndex: 0,
        points: points.map(
          (p) =>
            ({
              longitudeWgs84: p.lon,
              latitudeWgs84: p.lat,
            }) as TrackPointData,
        ),
      },
    ],
    segmentStartIndices: Uint32Array.from([0]),
    points: [],
  };
  return computeScopeBounds([{ flat: fakeFlat }]);
}

// ---------------------------------------------------------------------------
// Cursor -> RenderState
// ---------------------------------------------------------------------------

function resolvePartialMetric(
  prefix: Float64Array,
  pointIndex: number,
  fullValue: number | null | undefined,
): { value: number | null; estimated: boolean; pending: boolean } {
  const n = prefix.length;
  if (n === 0 || pointIndex < 0) {
    if (fullValue != null && fullValue > 0) return { value: null, estimated: false, pending: true };
    return { value: null, estimated: false, pending: fullValue == null };
  }
  const pref = prefix[Math.min(pointIndex, n - 1)];
  const total = prefix[n - 1];
  if (total > 0) {
    if (fullValue != null) {
      return { value: (pref / total) * fullValue, estimated: true, pending: false };
    }
    return { value: pref, estimated: false, pending: false };
  }
  if (fullValue != null && fullValue > 0) {
    return { value: null, estimated: false, pending: true };
  }
  if (fullValue != null) {
    return { value: 0, estimated: false, pending: false };
  }
  return { value: null, estimated: false, pending: true };
}

function pointInfo(p: TrackPointData): CurrentPointInfo {
  return {
    timestampUtcMs: p.timestampUtcMs,
    latitudeWgs84: p.latitudeWgs84,
    longitudeWgs84: p.longitudeWgs84,
    speedMps: p.speedMps ?? null,
    altitudeM: p.altitudeM ?? null,
    heartRateBpm: p.heartRateBpm ?? null,
    cadenceRpm: p.cadenceRpm ?? null,
    powerW: p.powerW ?? null,
    temperatureC: p.temperatureC ?? null,
    distanceM: p.distanceM ?? null,
    cumulativeAscentM: p.cumulativeAscentM ?? null,
    qualityFlags: p.qualityFlags || [],
  };
}

export interface ComputeRenderStateOptions {
  /** Export-only endpoint trim plan. Source data and stats remain complete. */
  trim?: EndpointTrimPlan;
}

export function computeRenderState(
  playback: PlaybackSlice,
  snapshot: AnnualSnapshot,
  options: ComputeRenderStateOptions = {},
): RenderState {
  const timeline = snapshot.timeline;
  const durationMs = timeline.durationMs;
  const cursorMs = Math.max(0, Math.min(durationMs, playback.cursorMs));
  const res: AnnualCursorResolution = resolveAnnualCursor(timeline, cursorMs);
  const trim = options.trim;

  // --- History (completed activities) ---
  const completedIds = timeline.intervals.slice(0, res.completedCount).map((iv) => iv.activityId);
  const historyKey = `${res.completedCount}|${trim ? trim.meters : 0}`;
  let historySegments = snapshot.historyCache.get(historyKey);
  if (!historySegments) {
    historySegments = [];
    for (let i = 0; i < res.completedCount; i++) {
      pushCompletedActivitySegments(
        snapshot,
        timeline.intervals[i].activityId,
        historySegments,
        trim,
      );
    }
    snapshot.historyCache.set(historyKey, historySegments);
  }

  // --- Current activity prefix ---
  const currentActivityId = res.currentActivityId;
  const currentActivity = currentActivityId ? snapshot.activitiesById[currentActivityId] || null : null;
  let currentDoneSegments: DrawableSegment[] = [];
  let currentActivityFullSegments: DrawableSegment[] = [];
  let currentProgressPoint: RenderState['currentProgressPoint'] = null;
  let currentPoint: CurrentPointInfo | null = null;
  let currentSegmentIndex: number | null = null;
  let currentPointIndexInSegment = -1;
  let currentOrdinal = -1;
  let pointIndex = res.pointIndex;

  if (currentActivityId && pointIndex >= 0) {
    const geom = snapshot.geometryById[currentActivityId];
    if (geom) {
      const loc = locatePoint(geom.segmentStartIndices, pointIndex);
      currentOrdinal = loc.segmentOrdinal;
      currentPointIndexInSegment = loc.localIndex;
      if (currentOrdinal >= 0 && currentOrdinal < geom.flat.segments.length) {
        currentSegmentIndex = geom.flat.segments[currentOrdinal].segmentIndex;
      }
      const flatPoint = geom.flat.points[pointIndex];
      if (flatPoint) currentPoint = pointInfo(flatPoint);
      // Full context route: built only when the active activity or trim changes.
      const contextKey = `${currentActivityId}|${trim ? trim.meters : 0}`;
      if (snapshot.contextCache && snapshot.contextCache.key === contextKey) {
        currentActivityFullSegments = snapshot.contextCache.segments;
      } else {
        currentActivityFullSegments = buildFullActivitySegments(snapshot, currentActivityId, trim);
        snapshot.contextCache = { key: contextKey, segments: currentActivityFullSegments };
      }
      // Progress point respects endpoint trimming: never reveal a trimmed endpoint.
      let pointVisible = true;
      if (trim) {
        const tseg = trimSegmentRange(
          trim,
          currentActivityId,
          currentOrdinal,
          geom.flat.segments[currentOrdinal]?.segmentIndex ?? -1,
          geom.flat.segments[currentOrdinal]?.points.length ?? 0,
        );
        pointVisible =
          currentOrdinal >= 0 &&
          tseg.hi >= tseg.lo &&
          currentPointIndexInSegment >= tseg.lo &&
          currentPointIndexInSegment <= tseg.hi &&
          tseg.hi - tseg.lo + 1 >= 2;
      }
      if (flatPoint && pointVisible) {
        currentProgressPoint = {
          longitudeWgs84: flatPoint.longitudeWgs84,
          latitudeWgs84: flatPoint.latitudeWgs84,
          timestampUtcMs: flatPoint.timestampUtcMs,
        };
      }
      const currentKey = `${currentActivityId}|${pointIndex}|${trim ? trim.meters : 0}`;
      if (snapshot.currentCache && snapshot.currentCache.key === currentKey) {
        currentDoneSegments = snapshot.currentCache.segments;
      } else {
        currentDoneSegments = buildCurrentPrefixSegments(
          snapshot,
          currentActivityId,
          pointIndex,
          currentOrdinal,
          currentPointIndexInSegment,
          trim,
        );
        snapshot.currentCache = { key: currentKey, segments: currentDoneSegments };
      }
    }
  }

  // --- Current partial stats (monotonic prefixes, scaled by complete summary when available) ---
  const currentPartial: CurrentPartialStats = {
    distanceM: null,
    ascentM: null,
    movingTimeS: null,
    distanceEstimated: false,
    ascentEstimated: false,
    movingTimeEstimated: false,
    pendingMetrics: [],
  };
  const completedCount = res.completedCount;
  let cursorDist = snapshot.completedDistancePrefix[completedCount] ?? 0;
  let cursorAsc = snapshot.completedAscentPrefix[completedCount] ?? 0;
  let cursorMov = snapshot.completedMovingPrefix[completedCount] ?? 0;
  const pendingMetrics: CurrentMetricKey[] = [];
  let estimated = false;

  if (currentActivityId && currentActivity) {
    const geom = snapshot.geometryById[currentActivityId];
    if (geom && pointIndex >= 0) {
      const d = resolvePartialMetric(geom.distancePrefixM, pointIndex, currentActivity.distanceM);
      const a = resolvePartialMetric(geom.ascentPrefixM, pointIndex, currentActivity.ascentM);
      const m = resolvePartialMetric(geom.movingPrefixS, pointIndex, currentActivity.movingTimeS);
      currentPartial.distanceM = d.value;
      currentPartial.distanceEstimated = d.estimated;
      currentPartial.ascentM = a.value;
      currentPartial.ascentEstimated = a.estimated;
      currentPartial.movingTimeS = m.value;
      currentPartial.movingTimeEstimated = m.estimated;
      if (d.estimated || a.estimated || m.estimated) estimated = true;
      if (d.pending) pendingMetrics.push('distanceM');
      if (a.pending) pendingMetrics.push('ascentM');
      if (m.pending) pendingMetrics.push('movingTimeS');
      cursorDist += d.value ?? 0;
      cursorAsc += a.value ?? 0;
      cursorMov += m.value ?? 0;
    } else if (currentActivity) {
      // No geometry/prefix available: fall back to completed values and flag pending.
      if (currentActivity.distanceM != null && currentActivity.distanceM > 0) pendingMetrics.push('distanceM');
      if (currentActivity.ascentM != null && currentActivity.ascentM > 0) pendingMetrics.push('ascentM');
      if (currentActivity.movingTimeS != null && currentActivity.movingTimeS > 0) pendingMetrics.push('movingTimeS');
      currentPartial.pendingMetrics = pendingMetrics.slice();
    }
  }
  currentPartial.pendingMetrics = pendingMetrics.slice();

  // --- Started activity count & active days (strictly after startMs) ---
  const intervals = timeline.intervals;
  let startedCount: number;
  let startedDays: number;
  if (res.currentActivityId == null) {
    startedCount = intervals.length;
    startedDays = snapshot.completedDayCountPrefix[intervals.length] ?? 0;
  } else {
    const currentStart = intervals[completedCount]?.startMs ?? 0;
    const currentStarted = cursorMs > currentStart;
    startedCount = completedCount + (currentStarted ? 1 : 0);
    let days = snapshot.completedDayCountPrefix[completedCount] ?? 0;
    if (currentStarted && currentActivity?.localStartDate) {
      const first = snapshot.dayFirstIndex.get(currentActivity.localStartDate);
      if (first == null || first >= completedCount) days += 1;
    }
    startedDays = days;
  }

  const completedSources = timeline.intervals
    .slice(0, completedCount)
    .map((iv) => snapshot.activitiesById[iv.activityId]?.summarySource || 'session');
  if (currentActivity) completedSources.push(currentActivity.summarySource || 'session');

  const cursorBlock: StatsBlock = {
    activityCount: startedCount,
    activeDayCount: startedDays,
    distanceM: Math.round(cursorDist * 100) / 100,
    ascentM: Math.round(cursorAsc * 100) / 100,
    movingTimeS: Math.round(cursorMov * 100) / 100,
    summarySource: summarySourceAggregate(completedSources),
    estimated,
    pendingMetrics,
  };

  // --- Record timestamp (current raw point; at the end use the final record of the range) ---
  let recordTimestampUtcMs: number | null = null;
  if (currentPoint) {
    recordTimestampUtcMs = currentPoint.timestampUtcMs;
  } else if (completedIds.length) {
    const lastId = completedIds[completedIds.length - 1];
    const geom = snapshot.geometryById[lastId];
    if (geom && geom.flat.points.length) {
      recordTimestampUtcMs = geom.flat.points[geom.flat.points.length - 1].timestampUtcMs;
    }
  }

  const empty = durationMs <= 0 || intervals.length === 0;
  const currentIntervalStart = currentActivityId != null ? intervals[completedCount]?.startMs ?? 0 : 0;
  const currentRideActive =
    currentActivityId != null && !!currentPoint && cursorMs > currentIntervalStart;
  const trimKey = trim ? trim.meters : 0;
  const currentProgressVersion = `${snapshot.version}|c${currentActivityId ?? ''}|${pointIndex}|${trimKey}`;
  const currentContextVersion = `${snapshot.version}|ctx${currentActivityId ?? ''}|${trimKey}`;
  const currentPointVersion = `${snapshot.version}|pt${currentActivityId ?? ''}|${pointIndex}|${trimKey}`;

  return {
    scope: snapshot.scope,
    cursorMs,
    presentationCursorMs: cursorMs,
    durationMs,
    isPlaying: playback.isPlaying,
    speed: playback.speed,
    selectedActivityId: playback.selectedActivityId,
    timelineState: empty ? 'empty' : res.currentActivityId == null ? 'completed' : 'in_activity',
    completedCount,
    completedActivityIds: completedIds,
    currentActivity,
    currentActivityId,
    currentPoint,
    currentSegmentIndex,
    currentPointIndexInSegment,
    currentProgress: res.progress,
    currentPartial,
    recordTimestampUtcMs,
    currentRideActive,
    currentActivityFullSegments,
    currentProgressSegments: currentDoneSegments,
    currentProgressPoint,
    currentDoneSegments,
    historySegments,
    historyVersion: `${snapshot.version}|h${historyKey}`,
    currentVersion: currentProgressVersion,
    currentContextVersion,
    currentProgressVersion,
    currentPointVersion,
    stats: {
      year: snapshot.yearSummary,
      scope: snapshot.scopeSummary,
      cursor: cursorBlock,
    },
    incomplete: snapshot.incomplete,
    empty,
    diagnostics: snapshot.diagnostics,
    trim,
  };
}

export const ANNUAL_PROFILE_ID = ANNUAL_PROFILE;
