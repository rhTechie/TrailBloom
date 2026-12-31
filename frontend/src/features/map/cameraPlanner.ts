// Shared camera planner for the workbench and the export runner.
// Pure TypeScript: no React, MapLibre, DOM or timers. Both callers compile the same plan from a
// snapshot + viewport and evaluate the same normalized camera path at the presentation cursor.
//
// Key rules (地域标注与镜头预加载同步优化规格 §3.3):
//  - no "hold previous camera 800 ms then 650 ms blend" at activity starts;
//  - local window follows only the current segment: up to 400 m behind and
//    min(1200 m, total activity distance × 15%) ahead;
//  - keyframes are sampled every 250 ms using the mapped content cursor; new keyframes only when
//    the current point leaves the inner 60% safe area or zoom differs by >= 0.4, at least 800 ms
//    apart (activity boundaries and segment changes are exempt);
//  - each activity reserves tau = min(250 ms, budget × 15%) as a lead-in where the camera moves
//    from the previous camera while the content cursor stays at the activity start boundary;
//  - interpolation is smoothstep in Mercator center + zoom only once; callers apply the result
//    with jumpTo (no second easeTo chase);
//  - final 12% blends from the FIXED camera at 0.88D to the overview; last 2% holds overview.
import {
  activityLeadMsForBudget,
  locatePoint,
  mapPresentationCursor,
  resolveAnnualCursor,
  type AnnualInterval,
} from '../../domain/annualPlayback';
import type {
  AnnualSnapshot,
  EndpointTrimPlan,
  RenderState,
} from '../../domain/renderState';

export type CameraPhase = 'overview' | 'lead' | 'local' | 'ending';

export interface CameraState {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
  phase: CameraPhase;
}

export interface CameraViewport {
  width: number;
  height: number;
}

export type LonLatBounds = [[number, number], [number, number]];

export interface CameraSafeInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface CameraPlannerOptions {
  /** Display-coordinate full bounds (GCJ02 conversion / endpoint trim aware). */
  fullBounds?: LonLatBounds | null;
  /** Convert WGS84 snapshot coordinates to display coordinates (GCJ02). */
  project?: (lon: number, lat: number) => [number, number];
  /** Export endpoint trim plan; local bounds never reveal trimmed endpoints. */
  trim?: EndpointTrimPlan;
  /** Local fit padding; spec default 96 px. */
  localPadding?: number;
  /** Full overview fit padding; keeps the existing canonical overview (48 px). */
  overviewPadding?: number;
  /** Optional asymmetric safe insets (export cards/header) for camera composition. */
  safeInsets?: CameraSafeInsets | null;
}

export const CAMERA_PLANNER_VERSION = 'annual-follow-v2';
export const LOCAL_PADDING_PX = 96;
export const OVERVIEW_PADDING_PX = 48;
export const OVERVIEW_MAX_ZOOM = 14;
export const LOCAL_MIN_ZOOM = 10;
export const LOCAL_MAX_ZOOM = 15;
export const LOCAL_MIN_WIDTH_M = 600;
export const LOCAL_MIN_HEIGHT_M = 400;
export const LOCAL_BEHIND_M = 400;
export const LOCAL_LOOKAHEAD_MAX_M = 1200;
export const LOCAL_LOOKAHEAD_FRACTION = 0.15;
export const CAMERA_SAMPLE_STEP_MS = 250;
export const CAMERA_KEYFRAME_MIN_INTERVAL_MS = 800;
export const CAMERA_KEYFRAME_ZOOM_DELTA = 0.4;
export const CAMERA_SAFE_FRACTION = 0.6;
export const ACTIVITY_LEAD_MAX_MS = 250;
export const ACTIVITY_LEAD_BUDGET_FRACTION = 0.15;
export const ENDING_BLEND_START_FRACTION = 0.88;
export const ENDING_OVERVIEW_FRACTION = 0.98;

// Backward-compatible exports used by diagnostics/manual buttons (not used for follow easing).
export const CAMERA_PLAN_MAX_INTERVAL_MS = 800;
export const CAMERA_REPLAN_MOVE_M = 180;
export const CAMERA_REPLAN_OFFSET_FRACTION = 0.2;
export const CAMERA_EASE_MIN_MS = 650;
export const CAMERA_EASE_MAX_MS = 1000;
export const CAMERA_EASE_THROTTLE_MS = 0;

const TILE_WORLD_SIZE = 512;
const MAX_LATITUDE = 85.05112878;
const FALLBACK_CENTER: [number, number] = [118.75574772711843, 31.77316594095184];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function smoothstep(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

function mercatorX(lon: number): number {
  return (lon + 180) / 360;
}

function mercatorY(lat: number): number {
  const clamped = clamp(lat, -MAX_LATITUDE, MAX_LATITUDE);
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2;
}

function unproject(x: number, y: number): [number, number] {
  const rawLon = x * 360 - 180;
  const lon = ((((rawLon + 180) % 360) + 360) % 360) - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
  return [lon, lat];
}

function wrapLonNear(lon: number, refLon: number): number {
  if (!Number.isFinite(lon) || !Number.isFinite(refLon)) return lon;
  return lon + 360 * Math.round((refLon - lon) / 360);
}

function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371008.8;
  const r1 = (lat1 * Math.PI) / 180;
  const r2 = (lat2 * Math.PI) / 180;
  const dLat = r2 - r1;
  const dLonDeg = (((lon2 - lon1 + 180) % 360) + 360) % 360 - 180;
  const dLon = (dLonDeg * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(r1) * Math.cos(r2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(Math.max(0, a))));
}

interface RawBounds {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

function fullBoundsFromSnapshot(
  snapshot: AnnualSnapshot,
  opts: CameraPlannerOptions,
): LonLatBounds | null {
  if (opts.fullBounds) return opts.fullBounds;
  const b = snapshot.bounds;
  if (!b) return null;
  return [
    [b.minLon, b.minLat],
    [b.maxLon, b.maxLat],
  ];
}

function fitRawBounds(
  raw: RawBounds,
  viewport: CameraViewport,
  padding: number,
  maxZoom: number,
  minZoom: number,
  insets?: CameraSafeInsets | null,
): { center: [number, number]; zoom: number; relaxedMinZoom: boolean } {
  const left = insets ? insets.left : padding;
  const right = insets ? insets.right : padding;
  const top = insets ? insets.top : padding;
  const bottom = insets ? insets.bottom : padding;
  const usableW = Math.max(1, viewport.width - left - right);
  const usableH = Math.max(1, viewport.height - top - bottom);
  const xMin = mercatorX(raw.minLon);
  const xMax = mercatorX(raw.maxLon);
  const yMin = mercatorY(raw.maxLat);
  const yMax = mercatorY(raw.minLat);
  const dx = Math.max(0, xMax - xMin);
  const dy = Math.max(0, yMax - yMin);
  const centerX = (xMin + xMax) / 2;
  const centerY = (yMin + yMax) / 2;
  let zoom = OVERVIEW_MAX_ZOOM;
  if (dx > 0 || dy > 0) {
    const sx = dx > 0 ? usableW / dx : Number.POSITIVE_INFINITY;
    const sy = dy > 0 ? usableH / dy : Number.POSITIVE_INFINITY;
    const scale = Math.min(sx, sy);
    zoom = Math.log2(scale / TILE_WORLD_SIZE);
  }
  let relaxedMinZoom = false;
  let finalZoom: number;
  if (zoom < minZoom) {
    if (minZoom > 0) {
      // Prefer a farther view over cropping the current point / lookahead.
      finalZoom = zoom;
      relaxedMinZoom = true;
    } else {
      finalZoom = minZoom;
    }
  } else {
    finalZoom = Math.min(maxZoom, zoom);
  }
  finalZoom = clamp(finalZoom, 0, 24);
  // Pixel offset of the usable rect center relative to the viewport center: shift the camera
  // center so the fitted content lands inside the safe area.
  const offsetX = left + usableW / 2 - viewport.width / 2;
  const offsetY = top + usableH / 2 - viewport.height / 2;
  const scale = TILE_WORLD_SIZE * 2 ** finalZoom;
  const camX = centerX - offsetX / scale;
  const camY = centerY - offsetY / scale;
  const center = unproject(camX, camY);
  return { center, zoom: finalZoom, relaxedMinZoom };
}

/** Overview camera: full scope bounds, 48 px padding, max zoom 14 (canonical workbench view). */
export function overviewCameraForBounds(
  bounds: LonLatBounds | null,
  viewport: CameraViewport,
  opts: Pick<CameraPlannerOptions, 'overviewPadding' | 'safeInsets'> = {},
): CameraState {
  if (!bounds || !(viewport.width > 0) || !(viewport.height > 0)) {
    return { center: FALLBACK_CENTER.slice() as [number, number], zoom: 8, bearing: 0, pitch: 0, phase: 'overview' };
  }
  const padding = opts.overviewPadding ?? OVERVIEW_PADDING_PX;
  const raw: RawBounds = {
    minLon: Math.min(bounds[0][0], bounds[1][0]),
    maxLon: Math.max(bounds[0][0], bounds[1][0]),
    minLat: Math.min(bounds[0][1], bounds[1][1]),
    maxLat: Math.max(bounds[0][1], bounds[1][1]),
  };
  const fit = fitRawBounds(raw, viewport, padding, OVERVIEW_MAX_ZOOM, 0, opts.safeInsets);
  return { center: fit.center, zoom: fit.zoom, bearing: 0, pitch: 0, phase: 'overview' };
}

function trimRangeFor(
  trim: EndpointTrimPlan | undefined,
  activityId: string,
  ordinal: number,
  pointsLength: number,
): { lo: number; hi: number } {
  if (!trim) return { lo: 0, hi: pointsLength - 1 };
  const plan = trim.byActivity[activityId];
  const seg = plan?.segments[ordinal];
  if (!seg) return { lo: 0, hi: -1 };
  return { lo: Math.max(0, seg.lo), hi: Math.min(pointsLength - 1, seg.hi) };
}

/**
 * Local bounds for one activity at a cursor: current segment only, up to 400 m behind the
 * current point and up to min(1200 m, activity total distance × 15%) ahead. Previous segments
 * never enter the local fit (the old route stays drawn but does not pull the camera out).
 */
function localBoundsForActivity(
  snapshot: AnnualSnapshot,
  intervalIndex: number,
  cursorMs: number,
  opts: CameraPlannerOptions,
): RawBounds | null {
  const timeline = snapshot.timeline;
  const interval = timeline.intervals[intervalIndex];
  if (!interval) return null;
  const geom = snapshot.geometryById[interval.activityId];
  if (!geom) return null;
  const clampedCursor = clamp(cursorMs, interval.startMs, Math.max(interval.startMs, interval.endMs - 1e-6));
  const res = resolveAnnualCursor(timeline, clampedCursor);
  if (res.currentActivityId !== interval.activityId || res.pointIndex < 0) return null;
  const pointIndex = res.pointIndex;
  const loc = locatePoint(geom.segmentStartIndices, pointIndex);
  const ordinal = loc.segmentOrdinal;
  if (ordinal < 0 || ordinal >= geom.flat.segments.length) return null;
  const seg = geom.flat.segments[ordinal];
  const points = seg.points;
  const localIndex = loc.localIndex;
  if (localIndex < 0 || localIndex >= points.length) return null;
  const { lo, hi } = trimRangeFor(opts.trim, interval.activityId, ordinal, points.length);
  if (hi < lo) return null;
  const segStartFlat = geom.segmentStartIndices[ordinal];
  const distAt = (j: number) => geom.distancePrefixM[segStartFlat + j] ?? 0;
  const currentDist = distAt(localIndex);
  const totalDist = geom.distancePrefixM.length
    ? geom.distancePrefixM[geom.distancePrefixM.length - 1]
    : 0;
  const lookaheadBudget = Math.min(
    LOCAL_LOOKAHEAD_MAX_M,
    Math.max(0, totalDist) * LOCAL_LOOKAHEAD_FRACTION,
  );
  const project = opts.project;
  const getDisplay = (j: number): [number, number] | null => {
    const p = points[j];
    if (!p) return null;
    const lon = p.longitudeWgs84;
    const lat = p.latitudeWgs84;
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
    const d = project ? project(lon, lat) : [lon, lat];
    if (!Number.isFinite(d[0]) || !Number.isFinite(d[1])) return null;
    return [d[0], d[1]];
  };
  let refLon = getDisplay(localIndex)?.[0] ?? 0;
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  let found = false;
  const addIdx = (j: number) => {
    const d = getDisplay(j);
    if (!d) return;
    const lon = wrapLonNear(d[0], refLon);
    found = true;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (d[1] < minLat) minLat = d[1];
    if (d[1] > maxLat) maxLat = d[1];
  };
  // Anchor wrapper to the current point's world copy.
  const dCur = getDisplay(localIndex);
  if (dCur) refLon = dCur[0];
  const behindLo = Math.max(lo, 0);
  const aheadHi = Math.min(hi, points.length - 1);
  // Current point always included.
  addIdx(localIndex);
  // Behind: walk backwards within 400 m along the same segment.
  for (let j = localIndex - 1; j >= behindLo; j--) {
    if (currentDist - distAt(j) > LOCAL_BEHIND_M + 1e-6) break;
    addIdx(j);
  }
  // Ahead: walk forwards within the lookahead distance budget along the same segment.
  if (lookaheadBudget > 0) {
    for (let j = localIndex + 1; j <= aheadHi; j++) {
      if (distAt(j) - currentDist > lookaheadBudget + 1e-6) break;
      addIdx(j);
    }
  }
  if (!found) return null;
  return { minLon, minLat, maxLon, maxLat };
}

function expandMinimumBounds(raw: RawBounds): RawBounds {
  const latCenter = (raw.minLat + raw.maxLat) / 2;
  const lonCenter = (raw.minLon + raw.maxLon) / 2;
  let minLat = raw.minLat;
  let maxLat = raw.maxLat;
  let minLon = raw.minLon;
  let maxLon = raw.maxLon;
  const minLatSpan = LOCAL_MIN_HEIGHT_M / 111320;
  if (maxLat - minLat < minLatSpan) {
    minLat = latCenter - minLatSpan / 2;
    maxLat = latCenter + minLatSpan / 2;
  }
  const cosLat = Math.max(0.1, Math.cos((latCenter * Math.PI) / 180));
  const minLonSpan = LOCAL_MIN_WIDTH_M / (111320 * cosLat);
  if (maxLon - minLon < minLonSpan) {
    minLon = lonCenter - minLonSpan / 2;
    maxLon = lonCenter + minLonSpan / 2;
  }
  return { minLon, minLat, maxLon, maxLat };
}

/** Local camera for one activity/cursor; exported for diagnostics and tests. */
export function localCameraForActivity(
  snapshot: AnnualSnapshot,
  intervalIndex: number,
  cursorMs: number,
  viewport: CameraViewport,
  opts: CameraPlannerOptions = {},
): CameraState | null {
  if (!(viewport.width > 0) || !(viewport.height > 0)) return null;
  const raw = localBoundsForActivity(snapshot, intervalIndex, cursorMs, opts);
  if (!raw) return null;
  const padding = opts.localPadding ?? LOCAL_PADDING_PX;
  const fit = fitRawBounds(
    expandMinimumBounds(raw),
    viewport,
    padding,
    LOCAL_MAX_ZOOM,
    LOCAL_MIN_ZOOM,
    opts.safeInsets,
  );
  return { center: fit.center, zoom: fit.zoom, bearing: 0, pitch: 0, phase: 'local' };
}

function interpolateCamera(a: CameraState, b: CameraState, t: number, phase: CameraPhase): CameraState {
  const k = smoothstep(t);
  const ax = mercatorX(a.center[0]);
  const ay = mercatorY(a.center[1]);
  let bx = mercatorX(b.center[0]);
  const by = mercatorY(b.center[1]);
  // Shortest path across the antimeridian in normalized Mercator x.
  if (bx - ax > 0.5) bx -= 1;
  else if (ax - bx > 0.5) bx += 1;
  const x = ax + (bx - ax) * k;
  const y = ay + (by - ay) * k;
  const center = unproject(x, y);
  return {
    center,
    zoom: a.zoom + (b.zoom - a.zoom) * k,
    bearing: 0,
    pitch: 0,
    phase,
  };
}

export interface CameraKeyframe {
  atMs: number;
  camera: CameraState;
  segmentOrdinal: number;
  pointIndex: number;
  forced: boolean;
}

export interface ContentCursorMapping {
  contentCursorMs: number;
  inLead: boolean;
  sceneIndex: number;
  leadEndMs: number;
}

export interface CameraPlanDiagnostics {
  relaxedMinZoomActivities: number[];
}

export interface CameraPlan {
  version: string;
  durationMs: number;
  viewport: CameraViewport;
  overview: CameraState;
  keyframesByActivity: CameraKeyframe[][];
  leadEndMsByActivity: number[];
  diagnostics: CameraPlanDiagnostics;
  evaluate(cursorMs: number): CameraState;
  mapPresentationCursor(cursorMs: number): ContentCursorMapping;
  sceneIndexAt(cursorMs: number): number;
  /** Representative camera poses (deduplicated) for serial prewarming. */
  representativePoses(): CameraState[];
}

function pointScreenUnderCamera(
  lon: number,
  lat: number,
  camera: CameraState,
  viewport: CameraViewport,
): { x: number; y: number } {
  const cx = mercatorX(camera.center[0]);
  const cy = mercatorY(camera.center[1]);
  const px = mercatorX(wrapLonNear(lon, camera.center[0]));
  const py = mercatorY(lat);
  const scale = TILE_WORLD_SIZE * 2 ** camera.zoom;
  return {
    x: viewport.width / 2 + (px - cx) * scale,
    y: viewport.height / 2 + (py - cy) * scale,
  };
}

function pointInInnerSafeArea(
  lon: number,
  lat: number,
  camera: CameraState,
  viewport: CameraViewport,
): boolean {
  const p = pointScreenUnderCamera(lon, lat, camera, viewport);
  const marginX = (viewport.width * (1 - CAMERA_SAFE_FRACTION)) / 2;
  const marginY = (viewport.height * (1 - CAMERA_SAFE_FRACTION)) / 2;
  return (
    p.x >= marginX &&
    p.x <= viewport.width - marginX &&
    p.y >= marginY &&
    p.y <= viewport.height - marginY
  );
}

function leadDurationFor(budgetMs: number): number {
  return activityLeadMsForBudget(budgetMs);
}

function mapPresentationCursorWithIntervals(
  intervals: readonly AnnualInterval[],
  durationMs: number,
  cursorMs: number,
): ContentCursorMapping {
  const mapping = mapPresentationCursor(
    { profile: 'annual_v1', scope: { year: 0, months: [] }, durationMs, intervals },
    cursorMs,
  );
  return mapping;
}

function compileActivityKeyframes(
  snapshot: AnnualSnapshot,
  intervalIndex: number,
  viewport: CameraViewport,
  opts: CameraPlannerOptions,
  relaxed: Set<number>,
): CameraKeyframe[] {
  const timeline = snapshot.timeline;
  const iv = timeline.intervals[intervalIndex];
  if (!iv) return [];
  const start = iv.startMs;
  const end = iv.endMs;
  const budget = Math.max(0, end - start);
  const tau = leadDurationFor(budget);
  const leadEnd = start + tau;
  const geom = snapshot.geometryById[iv.activityId];
  const frame = (contentMs: number): { camera: CameraState; ordinal: number; pointIndex: number } | null => {
    const camera = localCameraForActivity(snapshot, intervalIndex, contentMs, viewport, opts);
    if (!camera) return null;
    const res = resolveAnnualCursor(timeline, clamp(contentMs, start, Math.max(start, end - 1e-6)));
    const g = snapshot.geometryById[iv.activityId];
    const loc =
      g && res.pointIndex >= 0
        ? locatePoint(g.segmentStartIndices, res.pointIndex)
        : { segmentOrdinal: -1, localIndex: -1 };
    // Record whether min zoom was relaxed by re-fitting (diagnostic only).
    const rawBounds = geom ? camera : null;
    void rawBounds;
    return { camera, ordinal: loc.segmentOrdinal, pointIndex: res.pointIndex };
  };
  // Add diagnostic if local fit required relaxing min zoom (compute raw fit once).
  const checkRelaxed = (contentMs: number) => {
    if (!geom || !(viewport.width > 0) || !(viewport.height > 0)) return;
    const raw = localBoundsForActivity(snapshot, intervalIndex, contentMs, opts);
    if (!raw) return;
    const expanded = expandMinimumBounds(raw);
    const padding = opts.localPadding ?? LOCAL_PADDING_PX;
    const fit = fitRawBounds(expanded, viewport, padding, LOCAL_MAX_ZOOM, LOCAL_MIN_ZOOM, opts.safeInsets);
    if (fit.relaxedMinZoom) relaxed.add(intervalIndex);
  };

  const sampleTimes: number[] = [];
  const forcedTimes: number[] = [];
  const addTime = (t: number, forced = false) => {
    if (!(t >= leadEnd - 1e-9 && t <= end + 1e-9)) return;
    const clamped = clamp(t, leadEnd, Math.max(leadEnd, end - 1e-6));
    sampleTimes.push(clamped);
    if (forced) forcedTimes.push(clamped);
  };
  addTime(leadEnd, true);
  const endTime = Math.max(leadEnd, end - 1e-6);
  addTime(endTime, true);
  for (let t = leadEnd + CAMERA_SAMPLE_STEP_MS; t < end - 1e-6; t += CAMERA_SAMPLE_STEP_MS) {
    addTime(t, false);
  }
  // Exact segment boundary presentation times (exempt from the 800 ms spacing rule).
  if (geom) {
    const drawSpan = Math.max(0, end - leadEnd);
    for (let ordinal = 1; ordinal < geom.segmentStartIndices.length; ordinal++) {
      const flatIdx = geom.segmentStartIndices[ordinal];
      const offset = iv.pointOffsetsMs[flatIdx];
      if (!Number.isFinite(offset) || offset <= 0 || offset >= budget) continue;
      const t = leadEnd + (offset / budget) * drawSpan;
      if (t > leadEnd + 1e-6 && t < end - 1e-6) addTime(t, true);
    }
  }
  const sorted = Array.from(new Set(sampleTimes.map((t) => Math.round(t * 1e6) / 1e6))).sort((a, b) => a - b);
  const forcedSet = new Set(forcedTimes.map((t) => Math.round(t * 1e6) / 1e6));
  const keyframes: CameraKeyframe[] = [];
  for (const atMs of sorted) {
    const mapping = mapPresentationCursorWithIntervals(timeline.intervals, timeline.durationMs, atMs);
    const contentMs = mapping.contentCursorMs;
    const target = frame(contentMs);
    if (!target) continue;
    if (atMs === sorted[sorted.length - 1] || atMs === sorted[0]) checkRelaxed(contentMs);
    const forced = forcedSet.has(atMs) || atMs === sorted[sorted.length - 1] || atMs === sorted[0];
    if (!keyframes.length) {
      keyframes.push({
        atMs,
        camera: target.camera,
        segmentOrdinal: target.ordinal,
        pointIndex: target.pointIndex,
        forced: true,
      });
      continue;
    }
    const last = keyframes[keyframes.length - 1];
    const segmentChanged = target.ordinal !== last.segmentOrdinal;
    if (forced || segmentChanged) {
      keyframes.push({
        atMs,
        camera: target.camera,
        segmentOrdinal: target.ordinal,
        pointIndex: target.pointIndex,
        forced: true,
      });
      continue;
    }
    if (atMs - last.atMs < CAMERA_KEYFRAME_MIN_INTERVAL_MS - 1e-6) continue;
    const res = resolveAnnualCursor(timeline, contentMs);
    const point = geom?.flat.points[res.pointIndex];
    let needs = Math.abs(target.camera.zoom - last.camera.zoom) >= CAMERA_KEYFRAME_ZOOM_DELTA - 1e-9;
    if (!needs && point) {
      const inSafe = pointInInnerSafeArea(
        point.longitudeWgs84,
        point.latitudeWgs84,
        last.camera,
        viewport,
      );
      needs = !inSafe;
    }
    if (needs) {
      keyframes.push({
        atMs,
        camera: target.camera,
        segmentOrdinal: target.ordinal,
        pointIndex: target.pointIndex,
        forced: false,
      });
    }
  }
  return keyframes;
}

function evaluateActivitySegment(
  keyframes: readonly CameraKeyframe[],
  atMs: number,
): CameraState | null {
  if (!keyframes.length) return null;
  if (atMs <= keyframes[0].atMs) return { ...keyframes[0].camera, phase: 'local' };
  const last = keyframes[keyframes.length - 1];
  if (atMs >= last.atMs) return { ...last.camera, phase: 'local' };
  // Binary search for surrounding keyframes.
  let lo = 0;
  let hi = keyframes.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (keyframes[mid].atMs <= atMs) lo = mid;
    else hi = mid;
  }
  const a = keyframes[lo];
  const b = keyframes[hi];
  const span = b.atMs - a.atMs;
  const t = span > 0 ? (atMs - a.atMs) / span : 1;
  return interpolateCamera(a.camera, b.camera, t, 'local');
}

const planCache = new WeakMap<object, Map<string, CameraPlan>>();
const projectFunctionIds = new WeakMap<Function, number>();
let nextProjectId = 1;

function projectKey(fn: CameraPlannerOptions['project']): string {
  if (!fn) return 'none';
  let id = projectFunctionIds.get(fn);
  if (!id) {
    id = nextProjectId++;
    projectFunctionIds.set(fn, id);
  }
  return `p${id}`;
}

function planCacheKey(snapshot: AnnualSnapshot, viewport: CameraViewport, opts: CameraPlannerOptions): string {
  const ins = opts.safeInsets
    ? `${opts.safeInsets.top},${opts.safeInsets.right},${opts.safeInsets.bottom},${opts.safeInsets.left}`
    : '0';
  const fb = opts.fullBounds
    ? opts.fullBounds.flat().map((n) => n.toFixed(7)).join(',')
    : 'snap';
  return [
    snapshot.version,
    Math.round(viewport.width),
    Math.round(viewport.height),
    fb,
    opts.trim ? `t${opts.trim.meters}` : 't0',
    opts.localPadding ?? LOCAL_PADDING_PX,
    opts.overviewPadding ?? OVERVIEW_PADDING_PX,
    ins,
    projectKey(opts.project),
  ].join('|');
}

export function buildCameraPlan(
  snapshot: AnnualSnapshot,
  viewport: CameraViewport,
  opts: CameraPlannerOptions = {},
): CameraPlan {
  const timeline = snapshot.timeline;
  const durationMs = timeline.durationMs;
  const overview = overviewCameraForBounds(fullBoundsFromSnapshot(snapshot, opts), viewport, opts);
  const leadEndMsByActivity: number[] = [];
  const keyframesByActivity: CameraKeyframe[][] = [];
  const relaxed = new Set<number>();
  if (durationMs > 0 && timeline.intervals.length) {
    for (let i = 0; i < timeline.intervals.length; i++) {
      const iv = timeline.intervals[i];
      const tau = leadDurationFor(iv.endMs - iv.startMs);
      leadEndMsByActivity.push(iv.startMs + tau);
      keyframesByActivity.push(compileActivityKeyframes(snapshot, i, viewport, opts, relaxed));
    }
  }
  const diagnostics: CameraPlanDiagnostics = {
    relaxedMinZoomActivities: Array.from(relaxed).sort((a, b) => a - b),
  };

  const mapPresentationCursor = (cursorMs: number): ContentCursorMapping =>
    mapPresentationCursorWithIntervals(timeline.intervals, durationMs, cursorMs);

  const sceneIndexAt = (cursorMs: number): number => {
    if (!(durationMs > 0) || !timeline.intervals.length) return -1;
    const p = clamp(cursorMs, 0, durationMs);
    if (p >= durationMs) return timeline.intervals.length;
    let lo = 0;
    let hi = timeline.intervals.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (p < timeline.intervals[mid].endMs) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };

  const previousEndCamera = (activityIndex: number): CameraState => {
    if (activityIndex <= 0) return overview;
    const prevKfs = keyframesByActivity[activityIndex - 1] || [];
    const last = prevKfs[prevKfs.length - 1];
    return last ? { ...last.camera, phase: 'local' } : overview;
  };

  const evaluateCore = (cursorMs: number): CameraState => {
    const p = clamp(Number.isFinite(cursorMs) ? cursorMs : 0, 0, durationMs);
    if (!(durationMs > 0) || !timeline.intervals.length) return { ...overview, phase: 'overview' };
    if (p <= 0) return { ...overview, phase: 'overview' };
    if (p >= durationMs) return { ...overview, phase: 'overview' };
    const idx = sceneIndexAt(p);
    const iv = timeline.intervals[idx];
    if (!iv) return { ...overview, phase: 'overview' };
    const start = iv.startMs;
    const end = iv.endMs;
    const budget = Math.max(0, end - start);
    const tau = leadDurationFor(budget);
    const leadEnd = start + tau;
    const kfs = keyframesByActivity[idx] || [];
    const firstLocal = kfs[0]?.camera ?? null;
    if (p < leadEnd) {
      const prev = previousEndCamera(idx);
      if (!firstLocal || tau <= 0) return { ...prev, phase: 'lead' };
      return interpolateCamera(prev, firstLocal, (p - start) / tau, 'lead');
    }
    const segmentCamera = evaluateActivitySegment(kfs, p);
    if (segmentCamera) return segmentCamera;
    return { ...previousEndCamera(idx), phase: 'local' };
  };

  const endingStartCamera = { ...evaluateCore(durationMs * ENDING_BLEND_START_FRACTION), phase: 'local' as CameraPhase };

  const evaluate = (cursorMs: number): CameraState => {
    if (!(durationMs > 0) || !timeline.intervals.length) {
      return { ...overview, phase: 'overview' };
    }
    const p = clamp(Number.isFinite(cursorMs) ? cursorMs : 0, 0, durationMs);
    if (p <= 0) return { ...overview, phase: 'overview' };
    const blendStart = durationMs * ENDING_BLEND_START_FRACTION;
    if (p >= blendStart) {
      const span = durationMs * (ENDING_OVERVIEW_FRACTION - ENDING_BLEND_START_FRACTION);
      const t = span > 0 ? (p - blendStart) / span : 1;
      if (t >= 1) return { ...overview, phase: 'overview' };
      return interpolateCamera(endingStartCamera, overview, t, 'ending');
    }
    if (p >= durationMs * ENDING_OVERVIEW_FRACTION) {
      return { ...overview, phase: 'overview' };
    }
    return evaluateCore(p);
  };

  const representativePoses = (): CameraState[] => {
    const poses: CameraState[] = [];
    const seen = new Set<string>();
    const push = (cam: CameraState) => {
      const key = `${cam.center[0].toFixed(4)},${cam.center[1].toFixed(4)},${cam.zoom.toFixed(2)}`;
      if (seen.has(key)) return;
      seen.add(key);
      poses.push(cam);
    };
    push(overview);
    for (const kfs of keyframesByActivity) {
      if (!kfs.length) continue;
      push(kfs[0].camera);
      if (kfs.length > 1) push(kfs[kfs.length - 1].camera);
      // Mid pose for a reasonable spread in long local paths.
      if (kfs.length > 2) push(kfs[Math.floor(kfs.length / 2)].camera);
    }
    return poses;
  };

  return {
    version: CAMERA_PLANNER_VERSION,
    durationMs,
    viewport: { width: viewport.width, height: viewport.height },
    overview,
    keyframesByActivity,
    leadEndMsByActivity,
    diagnostics,
    evaluate,
    mapPresentationCursor,
    sceneIndexAt,
    representativePoses,
  };
}

export function getCameraPlan(
  snapshot: AnnualSnapshot,
  viewport: CameraViewport,
  opts: CameraPlannerOptions = {},
): CameraPlan {
  const key = planCacheKey(snapshot, viewport, opts);
  let byKey = planCache.get(snapshot);
  if (!byKey) {
    byKey = new Map();
    planCache.set(snapshot, byKey);
  }
  let plan = byKey.get(key);
  if (!plan) {
    plan = buildCameraPlan(snapshot, viewport, opts);
    // Keep the cache bounded for long-lived sessions.
    if (byKey.size > 24) byKey.clear();
    byKey.set(key, plan);
  }
  return plan;
}

/** Deterministic camera target for a presentation cursor (shared workbench/video). */
export function cameraForCursor(
  snapshot: AnnualSnapshot,
  cursorMs: number,
  viewport: CameraViewport,
  opts: CameraPlannerOptions = {},
): CameraState {
  return getCameraPlan(snapshot, viewport, opts).evaluate(cursorMs);
}

/** Map a presentation cursor to the content cursor used for RenderState/stats. */
export function contentCursorForPresentation(
  snapshot: AnnualSnapshot,
  cursorMs: number,
  viewport: CameraViewport,
  opts: CameraPlannerOptions = {},
): ContentCursorMapping {
  return getCameraPlan(snapshot, viewport, opts).mapPresentationCursor(cursorMs);
}

// ---------------------------------------------------------------------------
// Legacy helpers retained for tests/diagnostics (not used for follow easing anymore).
// ---------------------------------------------------------------------------

export interface ReplanInput {
  elapsedSincePlanMs: number;
  pointMovedM: number | null;
  pointOffsetPx: number | null;
  shortEdgePx: number;
  phaseChanged: boolean;
  activityChanged: boolean;
}

export function shouldReplanCamera(input: ReplanInput): boolean {
  if (input.phaseChanged || input.activityChanged) return true;
  if (input.pointMovedM != null && input.pointMovedM > CAMERA_REPLAN_MOVE_M) return true;
  if (
    input.pointOffsetPx != null &&
    input.shortEdgePx > 0 &&
    input.pointOffsetPx > input.shortEdgePx * CAMERA_REPLAN_OFFSET_FRACTION
  ) {
    return true;
  }
  return input.elapsedSincePlanMs >= CAMERA_PLAN_MAX_INTERVAL_MS;
}

export function easeDurationForCamera(phase: CameraPhase, distanceM: number | null): number {
  const base = phase === 'ending' ? 900 : phase === 'lead' ? 650 : 750;
  const extra = distanceM != null && distanceM > 5000 ? 100 : 0;
  return clamp(base + extra, CAMERA_EASE_MIN_MS, CAMERA_EASE_MAX_MS);
}

export function cameraPointMovedM(
  prev: { longitudeWgs84: number; latitudeWgs84: number } | null | undefined,
  cur: { longitudeWgs84: number; latitudeWgs84: number } | null | undefined,
): number | null {
  if (!prev || !cur) return null;
  return haversineM(prev.latitudeWgs84, prev.longitudeWgs84, cur.latitudeWgs84, cur.longitudeWgs84);
}

export function cameraIntervalIndexAt(snapshot: AnnualSnapshot, cursorMs: number): number {
  const res = resolveAnnualCursor(snapshot.timeline, cursorMs);
  return res.currentActivityId == null ? -1 : res.completedCount;
}

export type { RenderState, AnnualInterval };
