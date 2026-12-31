// Annual overview adaptive playback (spec 3.1). Pure TypeScript: no DOM, no timers, no MapLibre.
// Frozen contract:
//   compileAnnualTimeline(scope, activities, tracksById): AnnualTimeline
//   resolveAnnualCursor(timeline, cursorMs)
import type { ActivityItem, TrackPointData, TrackResponse } from '../shared/types/api';

export type AnnualSpeed = 0.5 | 1 | 2 | 4;

export type AnnualScope = Readonly<{
  year: number;
  months: readonly string[];
}>;

export type AnnualInterval = Readonly<{
  activityId: string;
  startMs: number;
  endMs: number;
  pointOffsetsMs: Float64Array;
  segmentStartIndices: Uint32Array;
}>;

export type AnnualTimeline = Readonly<{
  profile: 'annual_v1';
  scope: AnnualScope;
  durationMs: number;
  intervals: readonly AnnualInterval[];
}>;

export interface AnnualCursorResolution {
  completedCount: number;
  currentActivityId: string | null;
  pointIndex: number;
  progress: number;
}

export const ANNUAL_PROFILE = 'annual_v1' as const;
export const ANNUAL_SPEED_OPTIONS: readonly AnnualSpeed[] = [0.5, 1, 2, 4];

/** Native 1x playback budget constants (milliseconds). */
export const ANNUAL_BASE_BUDGET_MS = 1500;
export const ANNUAL_COVERAGE_RATE_MS = 15;
export const ANNUAL_COVERAGE_CAP_MS = 1500;
export const ANNUAL_NEW_AREA_RATE_MS = 40;
export const ANNUAL_NEW_AREA_CAP_MS = 3000;

/** Fixed reference viewport used ONLY for timing (never for the live camera). */
export const ANNUAL_REFERENCE_VIEWPORT = {
  width: 1280,
  height: 720,
  padding: 48,
  maxZoom: 14,
  tileWorldSize: 512,
} as const;

export const ANNUAL_GRID_SIZE_PX = 8;
export const ANNUAL_EDGE_SAMPLE_STEP_PX = 4;
export const ANNUAL_MIN_EDGE_WEIGHT_MS = 250;
export const ANNUAL_MAX_EDGE_WEIGHT_MS = 5000;
export const ANNUAL_SAME_COORD_EDGE_FACTOR = 0.25;

const MAX_LATITUDE = 85.05112878;

/** A drawable segment / flat point view of one cached track. */
export interface FlatTrack {
  /** Cache segments in cache order; segments without points are skipped. */
  segments: Array<{ segmentIndex: number; points: TrackPointData[] }>;
  /** Flattened index where each kept segment starts. */
  segmentStartIndices: Uint32Array;
  /** All points of kept segments in cache order (single-point segments included as record samples). */
  points: TrackPointData[];
}

/** Normalized Web Mercator reference projection used for adaptive timing. */
export interface ReferenceProjection {
  width: number;
  height: number;
  padding: number;
  maxZoom: number;
  pxScale: number;
  centerX: number;
  centerY: number;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  lonStart: number;
  lonSpanDeg: number;
  project(lon: number, lat: number): { x: number; y: number };
  projectScreen(lon: number, lat: number): { sx: number; sy: number };
}

export interface WgsBounds {
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
  /** True when the minimal longitude span unwraps past the antimeridian. */
  crossesAntimeridian: boolean;
}

export type AnnualDiagnosticCode =
  | 'MISSING_START_TIME'
  | 'MISSING_LOCAL_DATE'
  | 'TRACK_LOAD_FAILED'
  | 'NO_DRAWABLE_TRACK';

export interface AnnualDiagnostic {
  activityId: string;
  fileName: string | null;
  code: AnnualDiagnosticCode;
  message: string;
}

// ---------------------------------------------------------------------------
// Longitude normalization / minimal span
// ---------------------------------------------------------------------------

export function normalizeLongitude(lon: number): number {
  if (!Number.isFinite(lon)) return 0;
  return ((lon + 180) % 360 + 360) % 360;
}

/**
 * Minimal longitude span on a circle. Longitudes are normalized to [0, 360), the largest
 * gap is removed and the span starts right after it. Ties pick the smaller start value.
 */
export function minimalLongitudeSpan(normalizedLons: readonly number[]): { start: number; span: number } {
  const sorted = normalizedLons.filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b);
  if (sorted.length === 0) return { start: 0, span: 0 };
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (sorted.length === 1 || first === last) return { start: first, span: 0 };
  let bestGap = -1;
  let bestStart = first;
  for (let i = 0; i < sorted.length - 1; i++) {
    const gap = sorted[i + 1] - sorted[i];
    const start = sorted[i + 1];
    if (gap > bestGap || (gap === bestGap && start < bestStart)) {
      bestGap = gap;
      bestStart = start;
    }
  }
  // wrap-around gap from last back to first + 360
  const wrapGap = first + 360 - last;
  if (wrapGap > bestGap || (wrapGap === bestGap && first < bestStart)) {
    bestGap = wrapGap;
    bestStart = first;
  }
  return { start: bestStart, span: Math.max(0, 360 - bestGap) };
}

function unwrapNormalizedLon(normLon: number, start: number): number {
  return normLon < start ? normLon + 360 : normLon;
}

function mercatorY(lat: number): number {
  const clamped = Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, lat));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2;
}

function safeRatio(numerator: number, denominator: number): number {
  return denominator > 0 ? numerator / denominator : Number.POSITIVE_INFINITY;
}

/** Build the fixed 1280x720 timing viewport projection from all drawable points of the scope. */
export function buildReferenceProjection(
  points: ReadonlyArray<{ lon: number; lat: number }>,
): ReferenceProjection | null {
  if (!points.length) return null;
  const normalized: number[] = [];
  for (const p of points) normalized.push(normalizeLongitude(p.lon));
  const { start, span } = minimalLongitudeSpan(normalized);
  let xMin = Number.POSITIVE_INFINITY;
  let xMax = Number.NEGATIVE_INFINITY;
  let yMin = Number.POSITIVE_INFINITY;
  let yMax = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    const unwrapped = unwrapNormalizedLon(normalizeLongitude(p.lon), start);
    const x = (unwrapped + 180) / 360;
    const y = mercatorY(p.lat);
    if (x < xMin) xMin = x;
    if (x > xMax) xMax = x;
    if (y < yMin) yMin = y;
    if (y > yMax) yMax = y;
  }
  if (!Number.isFinite(xMin) || !Number.isFinite(yMin)) return null;
  const usableViewportW = ANNUAL_REFERENCE_VIEWPORT.width - 2 * ANNUAL_REFERENCE_VIEWPORT.padding;
  const usableViewportH = ANNUAL_REFERENCE_VIEWPORT.height - 2 * ANNUAL_REFERENCE_VIEWPORT.padding;
  const pxScale = Math.min(
    safeRatio(usableViewportW, xMax - xMin),
    safeRatio(usableViewportH, yMax - yMin),
    ANNUAL_REFERENCE_VIEWPORT.tileWorldSize * 2 ** ANNUAL_REFERENCE_VIEWPORT.maxZoom,
  );
  const centerX = (xMin + xMax) / 2;
  const centerY = (yMin + yMax) / 2;
  const project = (lon: number, lat: number) => {
    const unwrapped = unwrapNormalizedLon(normalizeLongitude(lon), start);
    return {
      x: (unwrapped + 180) / 360,
      y: mercatorY(lat),
    };
  };
  const projectScreen = (lon: number, lat: number) => {
    const { x, y } = project(lon, lat);
    return {
      sx: ANNUAL_REFERENCE_VIEWPORT.width / 2 + (x - centerX) * pxScale,
      sy: ANNUAL_REFERENCE_VIEWPORT.height / 2 + (y - centerY) * pxScale,
    };
  };
  return {
    width: ANNUAL_REFERENCE_VIEWPORT.width,
    height: ANNUAL_REFERENCE_VIEWPORT.height,
    padding: ANNUAL_REFERENCE_VIEWPORT.padding,
    maxZoom: ANNUAL_REFERENCE_VIEWPORT.maxZoom,
    pxScale,
    centerX,
    centerY,
    xMin,
    xMax,
    yMin,
    yMax,
    lonStart: start,
    lonSpanDeg: span,
    project,
    projectScreen,
  };
}

// ---------------------------------------------------------------------------
// Track flattening & coverage grid
// ---------------------------------------------------------------------------

/** Flatten a cached track preserving cache segment order. Segments with no points are skipped. */
export function flattenTrack(track: TrackResponse | null | undefined): FlatTrack {
  const segments: FlatTrack['segments'] = [];
  const starts: number[] = [];
  const points: TrackPointData[] = [];
  if (!track || !Array.isArray(track.segments)) {
    return { segments, segmentStartIndices: Uint32Array.from(starts), points };
  }
  for (const seg of track.segments) {
    const segPoints = Array.isArray(seg.points) ? seg.points : [];
    if (segPoints.length === 0) continue;
    starts.push(points.length);
    segments.push({ segmentIndex: seg.segmentIndex, points: segPoints });
    for (const p of segPoints) points.push(p);
  }
  return { segments, segmentStartIndices: Uint32Array.from(starts), points };
}

/** True when the track contains at least one segment with two or more points. */
export function hasDrawableLine(flat: FlatTrack): boolean {
  return flat.segments.some((s) => s.points.length >= 2);
}

function cellKey(gx: number, gy: number): string {
  return `${gx},${gy}`;
}

/**
 * Unique 8x8 px cells covered by this activity's drawable edges (same-segment, distinct coords).
 * Sampling: steps = ceil(L/4), equally spaced including both endpoints.
 */
export function computeActivityCoveredCells(
  flat: FlatTrack,
  projection: ReferenceProjection,
): Set<string> {
  const cells = new Set<string>();
  for (const seg of flat.segments) {
    const pts = seg.points;
    if (pts.length < 2) continue;
    let prevScreen = projection.projectScreen(pts[0].longitudeWgs84, pts[0].latitudeWgs84);
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i];
      const curScreen = projection.projectScreen(p.longitudeWgs84, p.latitudeWgs84);
      const prev = pts[i - 1];
      const sameCoords =
        p.latitudeWgs84 === prev.latitudeWgs84 && p.longitudeWgs84 === prev.longitudeWgs84;
      if (!sameCoords) {
        const dx = curScreen.sx - prevScreen.sx;
        const dy = curScreen.sy - prevScreen.sy;
        const length = Math.hypot(dx, dy);
        const steps = Math.max(1, Math.ceil(length / ANNUAL_EDGE_SAMPLE_STEP_PX));
        for (let s = 0; s <= steps; s++) {
          const t = s / steps;
          const sx = prevScreen.sx + dx * t;
          const sy = prevScreen.sy + dy * t;
          cells.add(
            cellKey(
              Math.floor(sx / ANNUAL_GRID_SIZE_PX),
              Math.floor(sy / ANNUAL_GRID_SIZE_PX),
            ),
          );
        }
      }
      prevScreen = curScreen;
    }
  }
  return cells;
}

/** 1x budget for one activity: 1500 + min(1500, 15*C) + min(3000, 40*U). */
export function annualActivityBudgetMs(coveredCells: number, newCells: number): number {
  const c = Math.max(0, Math.floor(coveredCells));
  const u = Math.max(0, Math.floor(newCells));
  return (
    ANNUAL_BASE_BUDGET_MS +
    Math.min(ANNUAL_COVERAGE_CAP_MS, ANNUAL_COVERAGE_RATE_MS * c) +
    Math.min(ANNUAL_NEW_AREA_CAP_MS, ANNUAL_NEW_AREA_RATE_MS * u)
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Distribute an activity's budget proportionally to within-segment edge weights.
 * Edge weight = clamp(deltaTimestamp, 250, 5000); identical coordinates multiply by 0.25.
 * Cross-segment edges carry no weight: the next segment start shares the previous boundary.
 */
export function buildActivityPointOffsets(
  flat: FlatTrack,
  budgetMs: number,
): { pointOffsetsMs: Float64Array; segmentStartIndices: Uint32Array } {
  const n = flat.points.length;
  const offsets = new Float64Array(n);
  const starts = flat.segmentStartIndices;
  if (n === 0) return { pointOffsetsMs: offsets, segmentStartIndices: starts };
  const prefix = new Float64Array(n);
  for (let si = 0; si < starts.length; si++) {
    const s = starts[si];
    const e = si + 1 < starts.length ? starts[si + 1] : n;
    let acc = s === 0 ? 0 : prefix[s - 1];
    prefix[s] = acc;
    for (let i = s + 1; i < e; i++) {
      const prev = flat.points[i - 1];
      const cur = flat.points[i];
      const dt = cur.timestampUtcMs - prev.timestampUtcMs;
      let w = clamp(dt, ANNUAL_MIN_EDGE_WEIGHT_MS, ANNUAL_MAX_EDGE_WEIGHT_MS);
      if (
        cur.latitudeWgs84 === prev.latitudeWgs84 &&
        cur.longitudeWgs84 === prev.longitudeWgs84
      ) {
        w *= ANNUAL_SAME_COORD_EDGE_FACTOR;
      }
      acc += w;
      prefix[i] = acc;
    }
  }
  const total = prefix[n - 1];
  if (total > 0 && budgetMs > 0) {
    for (let i = 0; i < n; i++) offsets[i] = (prefix[i] / total) * budgetMs;
  }
  return { pointOffsetsMs: offsets, segmentStartIndices: starts };
}

// ---------------------------------------------------------------------------
// Scope filtering & diagnostics
// ---------------------------------------------------------------------------

export function normalizeAnnualScope(scope: AnnualScope): AnnualScope {
  const months = Array.from(new Set((scope.months || []).map((m) => String(m)))).sort();
  return { year: scope.year, months };
}

export function scopeMonthKey(activity: ActivityItem): string {
  return (activity.localStartDate || '').slice(0, 7);
}

/** OUTDOOR_TRACK activities belonging to the scope's year/months, sorted by start time then id. */
export function annualScopeCandidates(scope: AnnualScope, activities: readonly ActivityItem[]): ActivityItem[] {
  const s = normalizeAnnualScope(scope);
  const yearStr = String(s.year);
  return activities
    .filter((a) => a.classification === 'OUTDOOR_TRACK')
    .filter((a) => a.startTimeUtcMs != null && !!a.localStartDate)
    .filter((a) => (a.localStartDate as string).slice(0, 4) === yearStr)
    .filter((a) => !s.months.length || s.months.includes((a.localStartDate as string).slice(0, 7)))
    .slice()
    .sort(
      (a, b) =>
        (a.startTimeUtcMs as number) - (b.startTimeUtcMs as number) || a.id.localeCompare(b.id),
    );
}

/** Diagnostics for missing start time / local date / drawable line / failed track loads. */
export function collectAnnualDiagnostics(
  scope: AnnualScope,
  activities: readonly ActivityItem[],
  tracksById: Record<string, TrackResponse>,
  failedTrackIds: readonly string[],
): { diagnostics: AnnualDiagnostic[]; incomplete: boolean; yearIncomplete: boolean } {
  const s = normalizeAnnualScope(scope);
  const yearStr = String(s.year);
  const failed = new Set(failedTrackIds || []);
  const diagnostics: AnnualDiagnostic[] = [];
  let yearIncomplete = false;
  let incomplete = false;

  for (const a of activities) {
    if (a.classification !== 'OUTDOOR_TRACK') continue;
    const date = a.localStartDate || '';
    const inYear = date.slice(0, 4) === yearStr;
    const inScope = inYear && (!s.months.length || s.months.includes(date.slice(0, 7)));
    if (a.startTimeUtcMs == null && date) {
      if (inYear) {
        diagnostics.push({
          activityId: a.id,
          fileName: a.fileName ?? null,
          code: 'MISSING_START_TIME',
          message: `活动 ${a.fileName || a.id} 缺少开始时间，已从年度回放中排除`,
        });
      }
      continue;
    }
    if (!date && a.startTimeUtcMs != null) {
      const utcYear = new Date(a.startTimeUtcMs).getUTCFullYear();
      if (utcYear === s.year) {
        diagnostics.push({
          activityId: a.id,
          fileName: a.fileName ?? null,
          code: 'MISSING_LOCAL_DATE',
          message: `活动 ${a.fileName || a.id} 缺少本地开始日期，已从年度回放中排除`,
        });
      }
      continue;
    }
    if (failed.has(a.id)) {
      if (inYear) yearIncomplete = true;
      if (inScope) {
        incomplete = true;
        diagnostics.push({
          activityId: a.id,
          fileName: a.fileName ?? null,
          code: 'TRACK_LOAD_FAILED',
          message: `活动 ${a.fileName || a.id} 的轨迹缓存加载失败，当前范围回放与导出已禁用`,
        });
      }
      continue;
    }
    if (!inScope) continue;
    const track = tracksById[a.id];
    if (!track || !hasDrawableLine(flattenTrack(track))) {
      diagnostics.push({
        activityId: a.id,
        fileName: a.fileName ?? null,
        code: 'NO_DRAWABLE_TRACK',
        message: `活动 ${a.fileName || a.id} 没有可绘制轨迹，已从年度回放中排除`,
      });
    }
  }
  return { diagnostics, incomplete, yearIncomplete };
}

// ---------------------------------------------------------------------------
// Frozen compile / resolve contract
// ---------------------------------------------------------------------------

/**
 * Compile the annual adaptive timeline for a scope from loaded full tracks.
 * Activities without a start time / local date / drawable line are excluded (see diagnostics).
 */
export function compileAnnualTimeline(
  scope: AnnualScope,
  activities: readonly ActivityItem[],
  tracksById: Record<string, TrackResponse>,
): AnnualTimeline {
  const scopeNorm = normalizeAnnualScope(scope);
  const candidates = annualScopeCandidates(scopeNorm, activities);
  const included: Array<{ activityId: string; flat: FlatTrack }> = [];
  for (const act of candidates) {
    const track = tracksById[act.id];
    if (!track) continue;
    const flat = flattenTrack(track);
    if (!hasDrawableLine(flat)) continue;
    included.push({ activityId: act.id, flat });
  }
  if (!included.length) {
    return { profile: ANNUAL_PROFILE, scope: scopeNorm, durationMs: 0, intervals: [] };
  }
  const drawablePoints: Array<{ lon: number; lat: number }> = [];
  for (const it of included) {
    for (const seg of it.flat.segments) {
      if (seg.points.length < 2) continue;
      for (const p of seg.points) drawablePoints.push({ lon: p.longitudeWgs84, lat: p.latitudeWgs84 });
    }
  }
  const projection = buildReferenceProjection(drawablePoints);
  if (!projection) {
    return { profile: ANNUAL_PROFILE, scope: scopeNorm, durationMs: 0, intervals: [] };
  }
  const covered = new Set<string>();
  const intervals: AnnualInterval[] = [];
  let cursor = 0;
  for (const it of included) {
    const cells = computeActivityCoveredCells(it.flat, projection);
    let newCells = 0;
    for (const cell of cells) {
      if (!covered.has(cell)) newCells++;
    }
    for (const cell of cells) covered.add(cell);
    const budget = annualActivityBudgetMs(cells.size, newCells);
    const { pointOffsetsMs, segmentStartIndices } = buildActivityPointOffsets(it.flat, budget);
    intervals.push({
      activityId: it.activityId,
      startMs: cursor,
      endMs: cursor + budget,
      pointOffsetsMs,
      segmentStartIndices,
    });
    cursor += budget;
  }
  return { profile: ANNUAL_PROFILE, scope: scopeNorm, durationMs: cursor, intervals };
}

/**
 * Resolve the base playback cursor (milliseconds) into the unified annual state.
 * Intervals are half-open [start, end): reaching end merges the activity into history;
 * reaching durationMs resolves to the completed/end state.
 */
export function resolveAnnualCursor(
  timeline: AnnualTimeline,
  cursorMs: number,
): AnnualCursorResolution {
  const intervals = timeline.intervals;
  const duration = timeline.durationMs;
  if (!intervals.length || duration <= 0) {
    return { completedCount: 0, currentActivityId: null, pointIndex: -1, progress: 0 };
  }
  const c = Math.max(0, Math.min(duration, cursorMs));
  if (c >= duration) {
    return { completedCount: intervals.length, currentActivityId: null, pointIndex: -1, progress: 1 };
  }
  // smallest i such that c < intervals[i].endMs (completed activities are those with end <= c)
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (c < intervals[mid].endMs) hi = mid;
    else lo = mid + 1;
  }
  const index = lo;
  const iv = intervals[index];
  const offset = Math.max(0, c - iv.startMs);
  const offsets = iv.pointOffsetsMs;
  let pointIndex = -1;
  if (offsets.length > 0) {
    // rightmost point whose offset <= offset (shared boundaries resolve to the later sample)
    let a = 0;
    let b = offsets.length - 1;
    while (a < b) {
      const m = (a + b + 1) >> 1;
      if (offsets[m] <= offset) a = m;
      else b = m - 1;
    }
    pointIndex = a;
  }
  const progress = iv.endMs > iv.startMs ? Math.min(1, offset / (iv.endMs - iv.startMs)) : 0;
  return {
    completedCount: index,
    currentActivityId: iv.activityId,
    pointIndex,
    progress,
  };
}

/** Map a flat point index into the interval's segment index + local index (for shared boundaries). */
export function locatePoint(
  segmentStartIndices: Uint32Array,
  pointIndex: number,
): { segmentOrdinal: number; segmentIndex: number | null; localIndex: number } {
  if (pointIndex < 0 || segmentStartIndices.length === 0) {
    return { segmentOrdinal: -1, segmentIndex: null, localIndex: -1 };
  }
  let lo = 0;
  let hi = segmentStartIndices.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segmentStartIndices[mid] <= pointIndex) lo = mid;
    else hi = mid - 1;
  }
  return {
    segmentOrdinal: lo,
    segmentIndex: lo,
    localIndex: pointIndex - segmentStartIndices[lo],
  };
}

/** Bounds of drawable lines using the minimal longitude span (supports antimeridian fit). */
export function computeScopeBounds(activitiesWithTracks: ReadonlyArray<{ flat: FlatTrack }>): WgsBounds | null {
  const lons: number[] = [];
  const lats: number[] = [];
  for (const item of activitiesWithTracks) {
    for (const seg of item.flat.segments) {
      if (seg.points.length < 2) continue;
      for (const p of seg.points) {
        lons.push(p.longitudeWgs84);
        lats.push(p.latitudeWgs84);
      }
    }
  }
  if (!lons.length || !lats.length) return null;
  const normalized = lons.map(normalizeLongitude);
  const { start, span } = minimalLongitudeSpan(normalized);
  const minLon = start - 180;
  const maxLon = start + span - 180;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  for (const lat of lats) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  if (!Number.isFinite(minLat) || !Number.isFinite(maxLat)) return null;
  return {
    minLon,
    maxLon,
    minLat: Math.max(-MAX_LATITUDE, minLat),
    maxLat: Math.min(MAX_LATITUDE, maxLat),
    crossesAntimeridian: start + span > 360,
  };
}

// ---------------------------------------------------------------------------
// Presentation -> content cursor mapping (activity lead-in)
// ---------------------------------------------------------------------------

export const ACTIVITY_LEAD_MAX_MS = 250;
export const ACTIVITY_LEAD_BUDGET_FRACTION = 0.15;

/** Lead-in duration at the start of an activity: tau = min(250 ms, budget × 15%). */
export function activityLeadMsForBudget(budgetMs: number): number {
  return Math.min(ACTIVITY_LEAD_MAX_MS, Math.max(0, budgetMs) * ACTIVITY_LEAD_BUDGET_FRACTION);
}

export interface AnnualCursorMapping {
  contentCursorMs: number;
  inLead: boolean;
  sceneIndex: number;
  leadEndMs: number;
}

/**
 * Map the presentation cursor (camera/clock timeline) to the content cursor (trajectory/stats).
 * Inside the first tau of an activity the content stays at the activity start boundary; after
 * the lead the drawing phase spans the remaining budget linearly so the activity end is reached
 * exactly at its original end time (no extra wall-clock stay is added).
 */
export function mapPresentationCursor(
  timeline: AnnualTimeline,
  cursorMs: number,
): AnnualCursorMapping {
  const intervals = timeline.intervals;
  const duration = timeline.durationMs;
  if (!intervals.length || !(duration > 0)) {
    return { contentCursorMs: 0, inLead: false, sceneIndex: -1, leadEndMs: 0 };
  }
  const p = Math.max(0, Math.min(duration, Number.isFinite(cursorMs) ? cursorMs : 0));
  if (p >= duration) {
    return {
      contentCursorMs: duration,
      inLead: false,
      sceneIndex: intervals.length,
      leadEndMs: duration,
    };
  }
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (p < intervals[mid].endMs) hi = mid;
    else lo = mid + 1;
  }
  const idx = lo;
  const iv = intervals[idx];
  const start = iv.startMs;
  const end = iv.endMs;
  const budget = Math.max(0, end - start);
  const tau = activityLeadMsForBudget(budget);
  const leadEnd = start + tau;
  if (p < leadEnd) {
    const content = idx === 0 ? 0 : Math.max(0, start - 1e-6);
    return { contentCursorMs: content, inLead: true, sceneIndex: idx, leadEndMs: leadEnd };
  }
  const drawSpan = Math.max(1e-9, end - leadEnd);
  const content = start + ((p - leadEnd) / drawSpan) * budget;
  return {
    contentCursorMs: Math.max(start, Math.min(end, content)),
    inLead: false,
    sceneIndex: idx,
    leadEndMs: leadEnd,
  };
}
