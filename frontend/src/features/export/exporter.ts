// Browser-side export runner (review spec 3.4 / P7 / P8).
//
// The runner is opened by the backend headless worker at `/?exportJob=<jobId>` (or driven from
// the workbench "render in this window" fallback). It never reads the interactive store: it loads
// the requested year/month scope from the API, freezes the activities + full tracks, compiles the
// SAME annual_v1 timeline and shared cameraPlanner as the workbench, and renders either
//   - PNG:     cursor = D (full range), overview camera + two-card overlay -> image/png
//   - video:   frame k at cursor D * k / (N - 1), N = max(2, round(T * fps / 1000)),
//              per-frame cameraForCursor + source sync + two-card overlay via
//              captureStream(0) + requestFrame() + MediaRecorder (WebM), MP4 via backend FFmpeg
// Before encoding starts the runner reports `targetDurationMs` + `requestedFrameCount` so the
// backend can extend its recording timeout. Every frame waits only for changed track sources
// and/or a changed camera, then for the following `render` event (or reuses the previous map
// frame when neither changed), so tracks, camera and statistics describe the same cursor. All
// waits are bounded by a timeout and the cancellation signal; a single `finally` releases every
// resource.
import maplibregl from 'maplibre-gl';
import { apiClient } from '../../shared/api/client';
import type { ActivityItem, AppConfig, JobInfo, TrackResponse } from '../../shared/types/api';
import {
  computeRenderState,
  prepareAnnualSnapshot,
  prepareEndpointTrimPlan,
  type EndpointTrimPlan,
  type RenderState,
  type StatsBlock,
} from '../../domain/renderState';
import {
  EXPORT_LEGACY_DEFAULT_DURATION_SECONDS,
  computeMappedShortActivities,
  computeVideoTiming,
  frameCursorMs,
  type ExportDurationMode,
  type ExportTiming,
} from '../../domain/exportTiming';
import { attributionText, buildMapStyle, MAP_BACKGROUND_COLOR, type BuiltMapStyle } from '../map/mapStyle';
import { compactAttributionText } from '../map/attributionPolicy';
import { applyNearbyLandmarks } from '../map/landmarkLayers';
import { SOURCE_IDS, computePolylinesBounds, coordKey } from '../map/mapLayers';
import {
  chooseOverlayLayout,
  chooseOverlayLayoutAcrossSamples,
  summariseOverlayLayout,
  type OverlayLayoutChoice,
} from './overlayLayout';
import {
  drawExportCanvasOverlay,
  computeOverlaySizes,
  overlaySafeInsets,
  OVERLAY_VERSION,
} from './canvasOverlay';
import { buildExportTitle, scopeRangeLabel, trimNoteText } from './exportLabels';
import { CAMERA_PLANNER_VERSION, type CameraPlannerOptions, type CameraState } from '../map/cameraPlanner';
import {
  frameNeedsSceneBarrier,
  planScenes,
  type ScenePlan,
} from '../map/sceneCoordinator';
import {
  SceneReadinessAbortedError,
  prepareSceneReadiness,
  type ReadinessReport,
} from '../map/sceneReadiness';
import {
  BASEMAP_IDLE_GRACE_MS,
  BASEMAP_TIMEOUT_MS,
  MapSyncAbortedError,
  MapSyncTimeoutError,
  STYLE_LOAD_TIMEOUT_MS,
  createMapSyncController,
  waitForStyleLoad,
  waitForTrueFinalFrame,
  watchBasemapReadiness,
  type BasemapWatch,
  type MapSyncCallOptions,
  type MapSyncController,
} from './exportMapSync';

export interface ExportJobStatus {
  done: boolean;
  ok: boolean;
  progress: number;
  stage?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  outputFile?: string | null;
  frameCount?: number;
  frameCountRendered?: number;
  monotonicCursor?: boolean;
  targetDurationMs?: number;
  actualRecordedWallMs?: number;
  encodedDurationMs?: number | null;
  camera?: { center: [number, number]; zoom: number; phase: string };
}

declare global {
  interface Window {
    __exportJobStatus?: ExportJobStatus;
    __exportDebug?: Record<string, any>;
  }
}

const runningJobIds = new Set<string>();
const HOLDER_Z_INDEX = 9998;
const POLL_INTERVAL_MS = 700;
const RECORDER_STOP_TIMEOUT_MS = 15_000;
// `MediaRecorder.start()` without a timeslice plus an immediate stop() produced an empty WebM
// (EBML header only) in local Chrome 159 headless testing; a 500 ms timeslice + a short drain
// before stop() reliably flushes the last requested frames. The same failure mode was avoided by
// start(500) or by waiting before stop, so both are applied here.
const RECORDER_TIMESLICE_MS = 500;
const RECORDER_DRAIN_MS = 400;
const FINAL_JOB_POLL_INTERVAL_MS = 1000;
const MP4_TRANSCODE_TIMEOUT_MS = 600_000;
const PNG_MIN_BYTES = 64;
const WEBM_MIN_BYTES = 2048;
const VIDEO_BITRATE_WIDE = 8_000_000;
const VIDEO_BITRATE_NARROW = 5_000_000;
const MIME_CANDIDATES = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];

function mercatorXClient(lon: number): number {
  return (lon + 180) / 360;
}

function mercatorYClient(lat: number): number {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2;
}

/** Project lon/lat into export pixels for a given pure camera state (no map transform needed). */
function projectForCamera(
  lon: number,
  lat: number,
  camera: CameraState,
  width: number,
  height: number,
): [number, number] {
  const scale = 512 * 2 ** camera.zoom;
  let targetX = mercatorXClient(lon);
  const centerX = mercatorXClient(camera.center[0]);
  if (targetX - centerX > 0.5) targetX -= 1;
  else if (centerX - targetX > 0.5) targetX += 1;
  return [
    width / 2 + (targetX - centerX) * scale,
    height / 2 + (mercatorYClient(lat) - mercatorYClient(camera.center[1])) * scale,
  ];
}

/** Probe the real encoded duration of a recorded WebM blob via an offscreen video element. */
function probeEncodedDurationMs(blob: Blob, signal: AbortSignal): Promise<number | null> {
  return new Promise<number | null>((resolve) => {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      resolve(null);
      return;
    }
    const video = document.createElement('video');
    let url = '';
    let settled = false;
    let poll = 0;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      window.clearInterval(poll);
      window.clearTimeout(hardTimer);
      signal.removeEventListener('abort', onAbort);
      try {
        video.removeAttribute('src');
        video.load();
      } catch {
        /* ignore */
      }
      if (url) URL.revokeObjectURL(url);
      resolve(value);
    };
    const onAbort = () => finish(null);
    const read = (): number | null => {
      const d = Number(video.duration);
      return Number.isFinite(d) && d > 0 ? Math.round(d * 1000) : null;
    };
    const hardTimer = window.setTimeout(() => finish(read()), 3500);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      url = URL.createObjectURL(blob);
      video.preload = 'metadata';
      video.muted = true;
      video.src = url;
      video.addEventListener('loadedmetadata', () => {
        const d = read();
        if (d != null) {
          finish(d);
          return;
        }
        // MediaRecorder WebM often lacks a duration header; seeking far forward forces Chrome to
        // compute the real duration.
        try {
          video.currentTime = 1e101;
        } catch {
          finish(null);
        }
        poll = window.setInterval(() => {
          const value = read();
          if (value != null) finish(value);
        }, 80);
      });
      video.addEventListener('error', () => finish(null));
      video.addEventListener('durationchange', () => {
        const d = read();
        if (d != null) finish(d);
      });
    } catch {
      finish(null);
    }
  });
}

export class ExportFailure extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ExportFailure';
    this.code = code;
  }
}

class ExportCancelled extends Error {
  constructor(message = 'export cancelled') {
    super(message);
    this.name = 'ExportCancelled';
  }
}

type AbortReason =
  | { kind: 'cancel' }
  | { kind: 'server-failed'; code: string; message: string }
  | { kind: 'failure'; error: ExportFailure };

type HttpCall = <T>(
  promise: Promise<T>,
  label: string,
  timeoutMs?: number,
  code?: string,
) => Promise<T>;

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function positiveInt(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.round(n));
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, Math.max(0, ms));
  });
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new ExportCancelled());
      return;
    }
    let timer = 0;
    const onAbort = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new ExportCancelled());
    };
    timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Race a promise against a timeout and the export abort signal. */
function raceTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutFailure: ExportFailure,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer = 0;
    const onAbort = () => finish(new ExportCancelled());
    const cleanup = () => {
      window.clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (err: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value as T);
    };
    if (signal) {
      if (signal.aborted) {
        finish(new ExportCancelled());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = window.setTimeout(() => finish(timeoutFailure), timeoutMs);
    promise.then(
      (value) => finish(null, value),
      (err) => finish(err instanceof Error ? err : new Error(String(err))),
    );
  });
}

/** Compare the cursor cumulative block with the scope summary (used for end-state assertions). */
export function statsMatch(a: StatsBlock, b: StatsBlock): boolean {
  return (
    a.activityCount === b.activityCount &&
    a.activeDayCount === b.activeDayCount &&
    Math.abs((a.distanceM ?? 0) - (b.distanceM ?? 0)) < 0.01 &&
    Math.abs((a.ascentM ?? 0) - (b.ascentM ?? 0)) < 0.01 &&
    Math.abs((a.movingTimeS ?? 0) - (b.movingTimeS ?? 0)) < 0.01
  );
}

// ---------------------------------------------------------------------------
// Scope resolution
// ---------------------------------------------------------------------------

interface ResolvedScope {
  year: number;
  months: string[];
  scopeActivities: ActivityItem[];
}

export function resolveExportScope(req: Record<string, any>, allOutdoor: readonly ActivityItem[]): ResolvedScope {
  const rawMonths: any[] = Array.isArray(req.months) ? req.months : [];
  const months = Array.from(new Set(rawMonths.map((m) => String(m)).filter((m) => m.length > 0))).sort();

  let year = 0;
  const rawYear = req.year;
  if (rawYear != null && Number.isFinite(Number(rawYear)) && Number(rawYear) > 0) {
    year = Math.trunc(Number(rawYear));
  }
  if (!year && months.length) {
    const y = Number(String(months[0]).slice(0, 4));
    if (Number.isFinite(y) && y > 0) year = Math.trunc(y);
  }
  if (!year) {
    for (const a of allOutdoor) {
      if (a.classification !== 'OUTDOOR_TRACK' || !a.localStartDate) continue;
      const y = Number(a.localStartDate.slice(0, 4));
      if (Number.isFinite(y) && y > year) year = Math.trunc(y);
    }
  }

  const yearStr = String(year);
  const scopeActivities = allOutdoor.filter(
    (a) =>
      a.classification === 'OUTDOOR_TRACK' &&
      !!a.localStartDate &&
      a.localStartDate.slice(0, 4) === yearStr &&
      (!months.length || months.includes(a.localStartDate.slice(0, 7))),
  );
  return { year, months, scopeActivities };
}

// ---------------------------------------------------------------------------
// GCJ02 (one-shot conversion via the backend, same display coords for layers and bounds)
// ---------------------------------------------------------------------------

async function buildConvertedLookup(
  tracksById: Record<string, TrackResponse>,
  httpCall: HttpCall,
  signal: AbortSignal,
): Promise<Map<string, number[]>> {
  // Convert each unique coordinate of the export scope exactly once.
  const unique = new Map<string, number[]>();
  for (const track of Object.values(tracksById)) {
    for (const seg of track.segments || []) {
      for (const p of seg.points || []) {
        const key = coordKey(p.longitudeWgs84, p.latitudeWgs84);
        if (!unique.has(key)) unique.set(key, [p.longitudeWgs84, p.latitudeWgs84]);
      }
    }
  }
  const coords = Array.from(unique.values());
  const lookup = new Map<string, number[]>();
  const batchSize = 10000;
  for (let i = 0; i < coords.length; i += batchSize) {
    if (signal.aborted) throw new ExportCancelled();
    const batch = coords.slice(i, i + batchSize);
    let res: { coordinateReference: string; coordinates: number[][] };
    try {
      res = await httpCall(
        apiClient.convertCoordinates(batch, 'GCJ02'),
        `坐标转换（第 ${i / batchSize + 1} 批，共 ${batch.length} 个点）`,
        60000,
        'CRS_CONVERSION_FAILED',
      );
    } catch (err) {
      if (err instanceof ExportCancelled || err instanceof ExportFailure) throw err;
      throw new ExportFailure('CRS_CONVERSION_FAILED', `坐标转换失败：${errorMessage(err)}`);
    }
    if (String(res?.coordinateReference || '').toUpperCase() !== 'GCJ02') {
      throw new ExportFailure(
        'CRS_CONVERSION_FAILED',
        `坐标转换返回的坐标系不是 GCJ02（收到 ${String(res?.coordinateReference)}），已停止导出以避免混用坐标系`,
      );
    }
    if (!Array.isArray(res.coordinates) || res.coordinates.length !== batch.length) {
      throw new ExportFailure(
        'CRS_CONVERSION_FAILED',
        `坐标转换返回数量不匹配（请求 ${batch.length} 个，返回 ${Array.isArray(res?.coordinates) ? res.coordinates.length : '无效'} 个）`,
      );
    }
    for (let j = 0; j < batch.length; j++) {
      const c = res.coordinates[j];
      if (!Array.isArray(c) || !Number.isFinite(Number(c[0])) || !Number.isFinite(Number(c[1]))) {
        throw new ExportFailure('CRS_CONVERSION_FAILED', `坐标转换返回了无效坐标（批次内索引 ${j}）`);
      }
      lookup.set(coordKey(batch[j][0], batch[j][1]), [Number(c[0]), Number(c[1])]);
    }
  }
  return lookup;
}

/**
 * Export camera bounds for GCJ02 from the converted coordinates of the VISIBLE (trim-aware)
 * geometry. Returns null when a visible point has no converted coordinate (which must abort the
 * export rather than mixing WGS84 and GCJ02 coordinates in one viewport).
 */
function computeConvertedVisibleBounds(
  snapshot: { timeline: { intervals: ReadonlyArray<{ activityId: string }> }; geometryById: Record<string, any> },
  trim: EndpointTrimPlan | undefined,
  lookup: Map<string, number[]>,
): [[number, number], [number, number]] | null {
  const polylines: number[][][] = [];
  for (const iv of snapshot.timeline.intervals) {
    const geom = snapshot.geometryById[iv.activityId];
    if (!geom) continue;
    const plan = trim?.byActivity[iv.activityId];
    for (let ordinal = 0; ordinal < geom.flat.segments.length; ordinal++) {
      const seg = geom.flat.segments[ordinal];
      if (seg.points.length < 2) continue;
      let lo = 0;
      let hi = seg.points.length - 1;
      if (trim) {
        const tseg = plan?.segments[ordinal];
        if (!tseg || tseg.segmentIndex !== seg.segmentIndex || tseg.hi < tseg.lo) continue;
        lo = tseg.lo;
        hi = tseg.hi;
      }
      if (hi - lo + 1 < 2) continue;
      const line: number[][] = [];
      for (let j = lo; j <= hi; j++) {
        const p = seg.points[j];
        const hit = lookup.get(coordKey(p.longitudeWgs84, p.latitudeWgs84));
        if (!hit) return null;
        line.push([hit[0], hit[1]]);
      }
      if (line.length >= 2) polylines.push(line);
    }
  }
  return computePolylinesBounds(polylines);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export async function runExportJobInBrowser(jobId: string): Promise<boolean> {
  if (runningJobIds.has(jobId)) return false;
  runningJobIds.add(jobId);

  const runStartedAt = nowMs();
  const debug: Record<string, any> = { jobId, startedAt: new Date().toISOString() };
  window.__exportDebug = debug;
  type ExportStage =
    | 'preparing'
    | 'map_ready'
    | 'recording'
    | 'uploading'
    | 'transcoding'
    | 'completed';
  let currentStage: ExportStage = 'preparing';

  // Resources released by the single `finally` below.
  let map: any = null;
  let holder: HTMLDivElement | null = null;
  let basemapWatch: BasemapWatch | null = null;
  let syncController: MapSyncController | null = null;
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;

  // Cancellation / server state shared by the poll loop, waits and the frame loop.
  let abortReason: AbortReason | null = null;
  const abortController = new AbortController();
  const abortSignal = abortController.signal;
  let cancelRequested = false;
  let pollTimer = 0;
  let pollStopped = false;
  let currentProgress = 0.01;
  let latestFrameCount = 0;
  let lastPolledProgress = -1;
  let lastPolledFrameCount = -1;

  const updateStatus = (patch: Partial<ExportJobStatus>): void => {
    const prev: ExportJobStatus = window.__exportJobStatus || {
      done: false,
      ok: false,
      progress: currentProgress,
    };
    window.__exportJobStatus = { ...prev, ...patch };
  };

  /** Report the current export stage; progress reports are best-effort, terminal state is strict. */
  const setStage = async (stage: ExportStage, report = true): Promise<void> => {
    currentStage = stage;
    debug.stage = stage;
    updateStatus({ stage });
    if (!report) return;
    try {
      await sendReport({ status: 'running', progress: currentProgress, stage });
    } catch (err) {
      if (err instanceof ExportCancelled) throw err;
      debug.lastStageReportError = errorMessage(err);
    }
  };

  const setProgress = (p: number): void => {
    // Never resurrect a finished status (e.g. late track-load progress callbacks after cancel).
    if (abortReason || window.__exportJobStatus?.done === true) return;
    currentProgress = Math.max(currentProgress, Math.min(0.999, p));
    updateStatus({ progress: currentProgress, done: false, ok: false });
  };

  const abortWith = (reason: AbortReason): void => {
    if (abortReason) return;
    abortReason = reason;
    try {
      abortController.abort();
    } catch {
      /* ignore */
    }
  };

  // Reads from the outer function body go through this accessor: TypeScript would otherwise
  // narrow the captured `abortReason` to its initial `null` because the mutation happens inside
  // abortWith().
  const abort = (): AbortReason | null => abortReason;

  const throwIfAborted = (): void => {
    if (!abortReason) return;
    if (abortReason.kind === 'failure') throw abortReason.error;
    throw new ExportCancelled();
  };

  // ---- reporting helpers ----
  const sendReport = async (payload: Record<string, any>, timeoutMs = 15000): Promise<JobInfo> => {
    if (abortSignal.aborted) throw new ExportCancelled();
    return raceTimeout(
      apiClient.reportExportJob(jobId, payload),
      timeoutMs,
      new ExportFailure('REPORT_FAILED', `上报导出任务状态超时（${Math.round(timeoutMs / 1000)} 秒）`),
      abortSignal,
    );
  };

  const sendProgress = async (p: number, extra?: { manifest?: Record<string, any> }): Promise<void> => {
    setProgress(p);
    try {
      await sendReport({
        status: 'running',
        progress: currentProgress,
        ...(extra?.manifest ? { manifest: extra.manifest } : {}),
      });
    } catch (err) {
      if (err instanceof ExportCancelled) throw err;
      // A failed progress report is not fatal; the target-duration manifest report is strict.
      debug.lastReportError = errorMessage(err);
    }
  };

  const reportTargetManifest = async (manifest: Record<string, any>): Promise<void> => {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await sendReport({ status: 'running', progress: currentProgress, manifest });
        debug.targetManifestReportedAt = new Date().toISOString();
        return;
      } catch (err) {
        if (err instanceof ExportCancelled) throw err;
        lastErr = err;
        try {
          await sleepAbortable(400 * (attempt + 1), abortSignal);
        } catch (sleepErr) {
          if (sleepErr instanceof ExportCancelled) throw sleepErr;
        }
      }
    }
    throw new ExportFailure(
      'MANIFEST_REPORT_FAILED',
      `上报导出清单（含 targetDurationMs）失败，已重试 3 次：${errorMessage(lastErr)}`,
    );
  };

  const uploadArtifactSafely = async (blob: Blob, contentType: string): Promise<JobInfo> => {
    try {
      return await raceTimeout(
        apiClient.uploadArtifact(jobId, blob, contentType),
        180000,
        new ExportFailure('UPLOAD_FAILED', '上传导出产物超时（180 秒）'),
        abortSignal,
      );
    } catch (err) {
      if (err instanceof ExportCancelled || err instanceof ExportFailure) throw err;
      // A 409 means the job was cancelled/failed while uploading. Inspect the job to classify.
      let job: JobInfo | null = null;
      try {
        job = await apiClient.getJob(jobId);
      } catch {
        job = null;
      }
      if (job && job.status === 'cancelled') throw new ExportCancelled();
      if (job && job.status === 'failed') {
        throw new ExportFailure(
          job.errorCode || 'UPLOAD_FAILED',
          job.errorMessage || `上传导出产物失败：${errorMessage(err)}`,
        );
      }
      throw new ExportFailure('UPLOAD_FAILED', `上传导出产物失败：${errorMessage(err)}`);
    }
  };

  const failJob = async (failure: ExportFailure): Promise<boolean> => {
    debug.end = 'failed';
    debug.errorCode = failure.code;
    debug.errorMessage = failure.message;
    debug.failedAt = new Date().toISOString();
    debug.errorStage = currentStage;
    try {
      await apiClient.reportExportJob(jobId, {
        status: 'failed',
        progress: 1,
        errorCode: failure.code,
        errorMessage: failure.message,
        stage: currentStage === 'completed' ? 'uploading' : currentStage,
        manifest: { errorStage: currentStage },
      });
    } catch (err) {
      debug.failReportError = errorMessage(err);
    }
    window.__exportJobStatus = {
      done: true,
      ok: false,
      progress: 1,
      errorCode: failure.code,
      errorMessage: failure.message,
    };
    return false;
  };

  const finishCancelled = (): boolean => {
    debug.end = 'cancelled';
    debug.cancelledAt = new Date().toISOString();
    window.__exportJobStatus = {
      done: true,
      ok: false,
      progress: currentProgress,
      errorCode: 'CANCELLED',
      errorMessage: '导出已取消',
    };
    return false;
  };

  // ---- cancellation + throttled progress poll loop (never blocks the frame loop) ----
  const stopPoller = (): void => {
    pollStopped = true;
    if (pollTimer) {
      window.clearTimeout(pollTimer);
      pollTimer = 0;
    }
  };

  const pollTick = async (): Promise<void> => {
    pollTimer = 0;
    if (pollStopped) return;
    let reschedule = true;
    try {
      const job = await apiClient.getJob(jobId);
      debug.lastPolledStatus = job.status;
      if (job.status === 'cancelled') {
        cancelRequested = true;
        debug.cancelledBy = 'job-status';
        abortWith({ kind: 'cancel' });
        reschedule = false;
      } else if (job.status === 'failed') {
        debug.failedBy = 'job-status';
        abortWith({
          kind: 'server-failed',
          code: job.errorCode || 'JOB_FAILED',
          message: job.errorMessage || '导出任务在服务端失败',
        });
        reschedule = false;
      } else if (job.status === 'completed') {
        debug.completedBy = 'job-status';
        reschedule = false;
      } else if (!abortReason) {
        const progressChanged = Math.abs(currentProgress - lastPolledProgress) >= 0.004;
        const framesChanged = latestFrameCount !== lastPolledFrameCount;
        if (progressChanged || framesChanged) {
          lastPolledProgress = currentProgress;
          lastPolledFrameCount = latestFrameCount;
          const payload: Record<string, any> = { status: 'running', progress: currentProgress };
          if (latestFrameCount > 0) payload.manifest = { frameCountRendered: latestFrameCount };
          try {
            await apiClient.reportExportJob(jobId, payload);
          } catch (err) {
            debug.lastPollError = errorMessage(err);
          }
        }
      }
    } catch (err) {
      debug.lastPollError = errorMessage(err);
    }
    if (reschedule && !pollStopped && !abortReason) {
      pollTimer = window.setTimeout(() => {
        void pollTick();
      }, POLL_INTERVAL_MS);
    }
  };

  const startPoller = (): void => {
    if (pollStopped || pollTimer) return;
    pollTimer = window.setTimeout(() => {
      void pollTick();
    }, POLL_INTERVAL_MS);
  };

  // ---- HTTP + map wait wrappers ----
  const httpCall: HttpCall = async (promise, label, timeoutMs = 30000, code = 'EXPORT_EXCEPTION') => {
    try {
      return await raceTimeout(
        promise,
        timeoutMs,
        new ExportFailure(code, `${label}超时（${Math.round(timeoutMs / 1000)} 秒）`),
        abortSignal,
      );
    } catch (err) {
      if (err instanceof ExportCancelled || err instanceof ExportFailure) throw err;
      throw new ExportFailure(code, `${label}失败：${errorMessage(err)}`);
    }
  };

  const handleMapWait = async <T,>(promise: Promise<T>, codeOverride?: string): Promise<T> => {
    try {
      return await promise;
    } catch (err) {
      if (err instanceof MapSyncAbortedError) {
        throwIfAborted();
        throw new ExportCancelled();
      }
      if (err instanceof MapSyncTimeoutError) throw new ExportFailure(codeOverride || err.code, err.message);
      throw err;
    }
  };

  const assertMapCanvasSize = (): void => {
    const mapCanvas = map?.getCanvas?.();
    if (!mapCanvas || mapCanvas.width !== debug.width || mapCanvas.height !== debug.height) {
      throw new ExportFailure(
        'CANVAS_SIZE_MISMATCH',
        `地图画布尺寸与导出尺寸不一致（期望 ${debug.width}×${debug.height}，实际 ${
          mapCanvas ? `${mapCanvas.width}×${mapCanvas.height}` : '无画布'
        }）`,
      );
    }
  };

  try {
    window.__exportJobStatus = { done: false, ok: false, progress: 0.01 };

    // -----------------------------------------------------------------------
    // (a) Manifest, request and config
    // -----------------------------------------------------------------------
    const meta = await httpCall(apiClient.getExportManifest(jobId), '获取导出任务清单', 30000, 'EXPORT_EXCEPTION');
    const req: Record<string, any> = meta.request || {};
    debug.request = req;
    debug.manifestAtStart = meta.manifest || {};

    const kindRaw = String(meta.kind || '').toLowerCase();
    let kind: 'png' | 'video';
    if (kindRaw === 'png' || kindRaw === 'video') kind = kindRaw;
    else if (
      req.durationMode != null ||
      req.playbackProfile != null ||
      req.durationSeconds !== undefined ||
      req.fps != null ||
      req.format != null
    ) {
      kind = 'video';
    } else {
      kind = 'png';
    }
    debug.kind = kind;

    await sendProgress(0.05);
    startPoller();

    const config: AppConfig = await httpCall(apiClient.config(), '读取服务配置', 30000, 'CONFIG_LOAD_FAILED');
    const width = positiveInt(req.width, positiveInt(config.video?.width, 1920));
    const height = positiveInt(req.height, positiveInt(config.video?.height, 1080));
    debug.width = width;
    debug.height = height;

    // -----------------------------------------------------------------------
    // (b) Load the requested scope (all outdoor activities + full tracks, concurrency 8)
    // -----------------------------------------------------------------------
    const allOutdoorRaw = await httpCall(
      apiClient.listAllActivities('OUTDOOR_TRACK'),
      '读取室外活动列表',
      60000,
      'ACTIVITY_LIST_FAILED',
    );
    const allOutdoor = (allOutdoorRaw || []).filter((a) => a.classification === 'OUTDOOR_TRACK');
    const resolved = resolveExportScope(req, allOutdoor);
    const scope = { year: resolved.year, months: resolved.months };
    const scopeActivities = resolved.scopeActivities;
    debug.scope = { year: scope.year, months: scope.months };
    debug.scopeActivityCount = scopeActivities.length;

    if (!scopeActivities.length) {
      throw new ExportFailure(
        'NO_OUTDOOR_TRACKS',
        `当前范围（${scopeRangeLabel(scope)}）没有室外骑行活动，无法生成导出`,
      );
    }

    await sendProgress(0.1);
    const trackIds = scopeActivities.map((a) => a.id);
    let tracksById: Record<string, TrackResponse> = {};
    let failedTrackIds: string[] = [];
    try {
      const pool = await httpCall(
        apiClient.loadTrackPool(trackIds, 'full', (done, total) => {
          setProgress(0.1 + 0.15 * (total > 0 ? done / total : 0));
        }),
        `加载 ${trackIds.length} 条轨迹缓存`,
        180000,
        'TRACK_LOAD_FAILED',
      );
      tracksById = pool.tracksById || {};
      failedTrackIds = pool.failedTrackIds || [];
    } catch (err) {
      if (err instanceof ExportCancelled || err instanceof ExportFailure) throw err;
      throw new ExportFailure('TRACK_LOAD_FAILED', `加载轨迹缓存失败：${errorMessage(err)}`);
    }
    if (failedTrackIds.length) {
      const shown = failedTrackIds.slice(0, 30).join(', ');
      const suffix = failedTrackIds.length > 30 ? ` 等共 ${failedTrackIds.length} 个` : '';
      throw new ExportFailure(
        'TRACK_LOAD_FAILED',
        `轨迹缓存加载失败（${failedTrackIds.length} 个活动）：${shown}${suffix}；已停止导出，不生成残缺结果`,
      );
    }
    await sendProgress(0.26);

    // Freeze the scope snapshot: same compile path as the workbench.
    const snapshot = prepareAnnualSnapshot({ scope, activities: allOutdoor, tracksById, failedTrackIds: [] });
    const timeline = snapshot.timeline;
    const baselineDurationMs = timeline.durationMs;
    debug.baselineDurationMs = baselineDurationMs;
    debug.timelineIntervalCount = timeline.intervals.length;
    debug.includedActivityCount = snapshot.includedActivities.length;
    if (!(baselineDurationMs > 0) || !timeline.intervals.length || !snapshot.includedActivities.length) {
      throw new ExportFailure(
        'EMPTY_TIMELINE',
        `当前范围（${scopeRangeLabel(scope)}）没有可回放的轨迹（活动 ${scopeActivities.length} 次），无法生成导出`,
      );
    }

    // -----------------------------------------------------------------------
    // (c) Duration option / video timing (PNG always renders cursor = D)
    // -----------------------------------------------------------------------
    const playbackProfileRaw = req.playbackProfile;
    const playbackProfile = typeof playbackProfileRaw === 'string' && playbackProfileRaw ? playbackProfileRaw : null;
    const durationMode: ExportDurationMode = req.durationMode === 'adaptive' ? 'adaptive' : 'fixed';
    // Legacy callers (old clients) omit durationMode/playbackProfile: they keep the fixed target
    // duration semantics but still render the new annual timeline (no old timeline code).
    const legacyCompat = kind === 'video' && playbackProfile !== 'annual_v1' && durationMode !== 'adaptive';
    let timing: ExportTiming | null = null;
    let fps = 30;
    let format: 'webm' | 'mp4' = 'webm';
    let durationSeconds: number | null = null;
    let shortActivities: string[] = [];
    if (kind === 'video') {
      fps = positiveInt(req.fps, positiveInt(config.video?.fps, 30));
      format = String(req.format || 'webm').toLowerCase() === 'mp4' ? 'mp4' : 'webm';
      durationSeconds =
        durationMode === 'fixed'
          ? req.durationSeconds == null
            ? EXPORT_LEGACY_DEFAULT_DURATION_SECONDS
            : Number(req.durationSeconds)
          : null;
      const timingResult = computeVideoTiming({
        baselineDurationMs,
        durationMode,
        durationSeconds: durationMode === 'fixed' ? durationSeconds : null,
        fps,
      });
      if (!timingResult.ok) throw new ExportFailure(timingResult.errorCode, timingResult.message);
      timing = timingResult.timing;
      shortActivities = computeMappedShortActivities(timeline, timing.targetDurationMs, fps);
      debug.targetDurationMs = timing.targetDurationMs;
      debug.requestedFrameCount = timing.frameCount;
      debug.fps = fps;
      debug.format = format;
      debug.durationMode = durationMode;
      debug.durationSeconds = durationSeconds;
      debug.playbackProfile = playbackProfile;
      debug.legacyCompat = legacyCompat;
      debug.fasterThanBaseline = timing.fasterThanBaseline;
      debug.shortActivities = shortActivities;
    } else {
      debug.durationMode = null;
    }

    // -----------------------------------------------------------------------
    // (d) Endpoint trim + export bounds
    // -----------------------------------------------------------------------
    const trimCfgRaw =
      req.trimEndpoints && typeof req.trimEndpoints === 'object' ? req.trimEndpoints : {};
    const trimEnabled = !!trimCfgRaw.enabled;
    const trimMetersNum = Number(trimCfgRaw.meters);
    const trimMeters = Number.isFinite(trimMetersNum) && trimMetersNum >= 0 ? trimMetersNum : 300;
    let trimPlan: EndpointTrimPlan | undefined;
    let trimOmittedActivities: string[] = [];
    if (trimEnabled) {
      trimPlan = prepareEndpointTrimPlan(snapshot, trimMeters);
      trimOmittedActivities = trimPlan.omittedActivityIds.slice();
      if (!trimPlan.hasDrawable) {
        throw new ExportFailure(
          'TRIM_REMOVED_ALL_TRACKS',
          `启用起终点裁剪（${trimMeters} 米）后范围已无可绘制轨迹，请减小裁剪距离或关闭裁剪`,
        );
      }
    }
    const wgsBounds = trimPlan ? trimPlan.bounds : snapshot.bounds;
    if (!wgsBounds) {
      throw new ExportFailure('NO_EXPORT_BOUNDS', '所选范围没有可用于导出视野的可绘制轨迹');
    }
    const trimManifest = {
      enabled: trimEnabled,
      meters: trimMeters,
      hasDrawable: trimPlan ? trimPlan.hasDrawable : true,
      omittedActivityIds: trimOmittedActivities.slice(),
      omittedCount: trimOmittedActivities.length,
      bounds: trimPlan?.bounds ?? snapshot.bounds,
    };
    debug.trim = trimManifest;
    await sendProgress(0.32);

    // -----------------------------------------------------------------------
    // (e) Display CRS: GCJ02 converts every scope coordinate once via the backend;
    //     camera bounds then come from the converted visible geometry.
    // -----------------------------------------------------------------------
    const displayCrs =
      String(config.mapDisplayCrs || 'WGS84').toUpperCase() === 'GCJ02' ? 'GCJ02' : 'WGS84';
    let convertedLookup: Map<string, number[]> | null = null;
    let cameraBounds: [[number, number], [number, number]];
    if (displayCrs === 'GCJ02') {
      await sendProgress(0.34);
      convertedLookup = await buildConvertedLookup(tracksById, httpCall, abortSignal);
      const convertedBounds = computeConvertedVisibleBounds(snapshot, trimPlan, convertedLookup);
      if (!convertedBounds) {
        throw new ExportFailure(
          'CRS_CONVERSION_FAILED',
          'GCJ02 转换后的可见轨迹坐标不完整，已停止导出以避免混用转换前后坐标',
        );
      }
      cameraBounds = convertedBounds;
      debug.convertedCoordinateCount = convertedLookup.size;
    } else {
      cameraBounds = [
        [wgsBounds.minLon, wgsBounds.minLat],
        [wgsBounds.maxLon, wgsBounds.maxLat],
      ];
    }
    debug.coordinateReference = displayCrs;
    debug.cameraBounds = cameraBounds;

    // Camera planner options are shared with the workbench: display-coordinate full bounds,
    // optional GCJ02 projection and the endpoint-trim-aware visible geometry.
    const displayProject = convertedLookup
      ? (lon: number, lat: number): [number, number] => {
          const hit = convertedLookup!.get(coordKey(lon, lat));
          return hit ? [hit[0], hit[1]] : [lon, lat];
        }
      : undefined;
    // Card safe insets are computed from the maximum card/header sizes and fed into the camera
    // fit so the current point / lookahead stay clear of cards and title.
    const overlaySizes = computeOverlaySizes(width, height);
    const safeInsets = overlaySafeInsets(width, height);
    const cameraPlannerOptions: CameraPlannerOptions = {
      fullBounds: cameraBounds,
      project: displayProject,
      trim: trimPlan,
      safeInsets,
    };
    const exportPlan: ScenePlan = planScenes(
      snapshot,
      { width, height },
      {
        camera: cameraPlannerOptions,
        viewportVersion: 1,
        styleVersion: 'export-v2',
        displayCrs: displayCrs === 'GCJ02' ? 'GCJ02' : 'WGS84',
      },
    );
    const cameraAt = (presentationCursorMs: number): CameraState =>
      exportPlan.sceneAt(presentationCursorMs).camera;
    const initialCamera = cameraAt(0);
    debug.cameraProfile = CAMERA_PLANNER_VERSION;
    debug.initialCamera = initialCamera;
    debug.cameraPlanDiagnostics = exportPlan.cameraPlan.diagnostics;
    debug.overlaySafeInsets = safeInsets;

    // -----------------------------------------------------------------------
    // (f) Shared dark basemap style, shared cameraPlanner overview, basemap readiness
    // -----------------------------------------------------------------------
    setProgress(0.4);
    await setStage('preparing', false);
    let built: BuiltMapStyle;
    try {
      built = await raceTimeout(
        buildMapStyle(config, { signal: abortSignal }),
        45000,
        new ExportFailure('BASEMAP_UNAVAILABLE', '底图样式加载超时（45 秒）'),
        abortSignal,
      );
    } catch (err) {
      if (err instanceof ExportCancelled || err instanceof ExportFailure) throw err;
      const stage = (err as any)?.stage || 'style';
      const code = (err as any)?.code || 'MAP_STYLE_ERROR';
      debug.basemapError = { stage, code, message: errorMessage(err) };
      throw new ExportFailure(
        'BASEMAP_UNAVAILABLE',
        `底图样式加载失败（阶段：${stage}，${code}）：${errorMessage(err)}`,
      );
    }
    const attribution = attributionText(built, config.map.attribution || '© OpenStreetMap contributors');
    debug.basemapStyle = {
      sourceType: built.sourceType,
      sourceIds: built.sourceIds.slice(),
      sourceLayers: built.sourceLayers.slice(),
      summary: built.summary,
      attributionText: attribution,
    };

    if (built.sourceType === 'vector' && built.labelStatus === 'LABEL_GLYPHS_UNAVAILABLE') {
      throw new ExportFailure(
        'LABEL_GLYPHS_UNAVAILABLE',
        '底图样式缺少中文字形（glyphs），带地域标注的地图导出无法完成',
      );
    }

    holder = document.createElement('div');
    holder.setAttribute('data-export-holder', 'true');
    holder.style.cssText =
      `position:fixed;left:0;top:0;width:${width}px;height:${height}px;` +
      `z-index:${HOLDER_Z_INDEX};opacity:0.01;pointer-events:none;overflow:hidden;`;
    document.body.appendChild(holder);

    try {
      map = new (maplibregl as any).Map({
        container: holder,
        style: built.style,
        pixelRatio: 1,
        preserveDrawingBuffer: true,
        attributionControl: false,
        fadeDuration: 0,
        interactive: false,
        maxPitch: 0,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        // Initial overview from the shared planner; subsequent frames jumpTo the same planner.
        center: initialCamera.center,
        zoom: initialCamera.zoom,
        bearing: initialCamera.bearing,
        pitch: initialCamera.pitch,
      });
    } catch (err) {
      throw new ExportFailure('MAP_INIT_FAILED', `地图初始化失败：${errorMessage(err)}`);
    }

    try {
      basemapWatch = watchBasemapReadiness(map, {
        sourceIds: built.sourceIds,
        timeoutMs: BASEMAP_TIMEOUT_MS,
        idleGraceMs: BASEMAP_IDLE_GRACE_MS,
        signal: abortSignal,
      });
      await handleMapWait(waitForStyleLoad(map, STYLE_LOAD_TIMEOUT_MS, abortSignal), 'BASEMAP_UNAVAILABLE');
      await sendProgress(0.45);
      const basemapReport = await handleMapWait(basemapWatch.promise, 'BASEMAP_UNAVAILABLE');
      debug.basemapReadiness = basemapReport;
    } catch (err) {
      basemapWatch?.dispose();
      throw err;
    }
    assertMapCanvasSize();
    await sendProgress(0.5);
    await setStage('map_ready');

    const basemapManifest = (): Record<string, any> => {
      const st = basemapWatch?.stats || {
        loadedTiles: 0,
        errors: 0,
        lastError: null,
        idleEvents: 0,
        sourceLoadedEvents: 0,
        tileEvents: 0,
        errorEvents: 0,
      };
      return {
        sourceType: built.sourceType,
        sourceIds: built.sourceIds.slice(),
        sourceLayers: built.sourceLayers.slice(),
        labelLayers: built.labelLayers.slice(),
        labelStatus: built.labelStatus,
        glyphsUrl: built.glyphsUrl,
        attribution: built.attribution,
        attributionText: attribution,
        summary: built.summary,
        loadedTiles: st.loadedTiles,
        errors: st.errors,
        lastError: st.lastError,
        idleEvents: st.idleEvents,
        viewport: {
          width,
          height,
          overviewPadding: 48,
          localPadding: 96,
          sourceType: built.sourceType,
        },
      };
    };

    // Track sources + per-frame map sync (source completion events + render; cached frame reuse).
    syncController = createMapSyncController({
      map,
      width,
      height,
      displayCrs,
      convertedLookup,
      signal: abortSignal,
    });
    debug.mapSync = syncController.stats;
    const syncStatsSnapshot = (): Record<string, any> => ({ ...syncController!.stats });
    const syncOrFail = async (
      rs: RenderState,
      camera?: CameraState | null,
      syncOpts?: MapSyncCallOptions,
    ): Promise<void> => {
      try {
        await syncController!.sync(rs, camera ?? null, syncOpts);
      } catch (err) {
        if (err instanceof MapSyncAbortedError) {
          throwIfAborted();
          throw new ExportCancelled();
        }
        if (err instanceof MapSyncTimeoutError) throw new ExportFailure(err.code, err.message);
        throw new ExportFailure('MAP_SYNC_FAILED', `轨迹图层同步失败：${errorMessage(err)}`);
      }
    };

    const title = String(req.title || '').trim() || buildExportTitle(scope);
    const rangeLabel = scopeRangeLabel(scope);
    const timezone = config.timezone || 'Asia/Shanghai';
    const trimNote = trimEnabled
      ? `${trimNoteText(trimMeters)}${
          trimOmittedActivities.length
            ? `；${trimOmittedActivities.length} 个过短活动未显示`
            : ''
        }`
      : null;
    debug.title = title;
    debug.rangeLabel = rangeLabel;
    const displayPoint = (lon: number, lat: number): [number, number] =>
      displayProject ? displayProject(lon, lat) : [lon, lat];

    /** RenderState at a PRESENTATION cursor: trajectory/stats use the mapped content cursor. */
    const makeRs = (presentationCursorMs: number): RenderState => {
      const contentCursorMs = exportPlan.contentCursor(presentationCursorMs);
      const rsState = computeRenderState(
        { cursorMs: contentCursorMs, speed: 1, isPlaying: false, selectedActivityId: null },
        snapshot,
        { trim: trimPlan },
      );
      return { ...rsState, presentationCursorMs };
    };

    const projectToScreen = (lon: number, lat: number, camera: CameraState): [number, number] | null => {
      const display = displayPoint(lon, lat);
      const p = projectForCamera(display[0], display[1], camera, width, height);
      return Number.isFinite(p[0]) && Number.isFinite(p[1]) ? p : null;
    };

    /** Route points in display coordinates for landmark proximity on a scene/scope. */
    const routePointsForScene = (activityId: string | null, limit = 3000): Array<[number, number]> => {
      const geoms: any[] = [];
      if (activityId && snapshot.geometryById[activityId]) {
        geoms.push(snapshot.geometryById[activityId]);
      } else {
        for (const iv of snapshot.timeline.intervals) {
          const g = snapshot.geometryById[iv.activityId];
          if (g) geoms.push(g);
        }
      }
      let total = 0;
      for (const g of geoms) for (const seg of g.flat.segments) total += seg.points.length;
      if (!total) return [];
      const stride = Math.max(1, Math.ceil(total / limit));
      const out: Array<[number, number]> = [];
      for (const g of geoms) {
        for (const seg of g.flat.segments) {
          for (let i = 0; i < seg.points.length; i += stride) {
            const p = seg.points[i];
            out.push(displayPoint(p.longitudeWgs84, p.latitudeWgs84));
          }
        }
      }
      return out;
    };

    /** Screen points for card placement under a specific camera (for multi-pose layout). */
    const collectRouteScreenPointsForCamera = (
      rs: RenderState,
      camera: CameraState,
      limit = 1500,
    ): Array<[number, number]> => {
      const segments = [
        ...rs.historySegments,
        ...rs.currentActivityFullSegments,
        ...rs.currentProgressSegments,
      ];
      let total = 0;
      for (const seg of segments) total += seg.coordinates.length;
      if (!total) return [];
      const stride = Math.max(1, Math.ceil(total / limit));
      const points: Array<[number, number]> = [];
      for (const seg of segments) {
        for (let i = 0; i < seg.coordinates.length; i += stride) {
          const c = seg.coordinates[i];
          const p = projectToScreen(c[0], c[1], camera);
          if (p) points.push(p);
        }
        const last = seg.coordinates[seg.coordinates.length - 1];
        if (last) {
          const p = projectToScreen(last[0], last[1], camera);
          if (p) points.push(p);
        }
      }
      return points;
    };

    const progressScreenPointForCamera = (
      rs: RenderState,
      camera: CameraState,
    ): [number, number] | null => {
      const pp = rs.currentProgressPoint;
      if (!pp) return null;
      return projectToScreen(pp.longitudeWgs84, pp.latitudeWgs84, camera);
    };

    const titleFontSizes = overlaySizes;
    const headerForLayout = (() => {
      const titleH = Math.ceil(titleFontSizes.titleFont * 1.2);
      const subtitleH = Math.ceil(titleFontSizes.subtitleFont * 1.3);
      const maxHeaderW = Math.min(Math.round(width * 0.58), width - titleFontSizes.margin * 2);
      const headerW = Math.min(maxHeaderW, Math.round(560 * titleFontSizes.scale));
      return {
        x: titleFontSizes.margin,
        y: titleFontSizes.margin,
        w: headerW,
        h: titleFontSizes.pad * 2 + titleH + Math.round(5 * titleFontSizes.scale) + subtitleH,
      };
    })();

    /**
     * Choose one frozen overlay layout from the whole shot plan: scene keyframes, mid poses,
     * ending samples and terminal frame. Cards never move per frame and avoid the current
     * point / yellow prefix across poses.
     */
    const computeFrozenOverlayLayout = (): OverlayLayoutChoice => {
      const times = new Set<number>();
      const D = baselineDurationMs;
      for (const scene of exportPlan.scenes) {
        times.add(scene.leadEndMs);
        times.add((scene.leadEndMs + scene.endMs) / 2);
        times.add(Math.max(scene.leadEndMs, scene.endMs - 1e-3));
      }
      times.add(0);
      times.add(D * 0.88);
      times.add(D * 0.94);
      times.add(D * 0.98);
      times.add(D);
      const ordered = Array.from(times)
        .filter((t) => Number.isFinite(t) && t >= 0 && t <= D)
        .sort((a, b) => a - b);
      const samples = ordered.map((t) => {
        const rsState = makeRs(t);
        const cam = cameraAt(t);
        return {
          routeScreenPoints: collectRouteScreenPointsForCamera(rsState, cam, 900),
          progressScreenPoint: progressScreenPointForCamera(rsState, cam),
        };
      });
      return chooseOverlayLayoutAcrossSamples(
        {
          width,
          height,
          margin: overlaySizes.margin,
          header: headerForLayout,
          current: overlaySizes.currentCard,
          total: overlaySizes.totalCard,
        },
        samples,
      );
    };
    const frozenLayout = computeFrozenOverlayLayout();
    debug.overlayLayout = summariseOverlayLayout(frozenLayout);

    // Real-vector landmark/readiness info accumulated per scene barrier.
    let lastLandmarkInfo: Record<string, any> | null = null;
    const sceneReadinessLog: Array<Record<string, any>> = [];
    const visibleLabelNamesAll = new Set<string>();
    const recordReadiness = (sceneId: string, report: ReadinessReport): void => {
      lastLandmarkInfo = {
        sceneId,
        names: report.renderedLabels.slice(),
        visibleLabelNames: report.visibleLabelNames.slice(),
        candidates: report.labelCandidates,
        selected: report.labelSelected,
        suppressed: report.labelSuppressed,
        labels: report.labels,
        glyphFailure: report.glyphFailure,
        filterApplyCount: report.filterApplyCount,
      };
      for (const n of report.visibleLabelNames) visibleLabelNamesAll.add(n);
      sceneReadinessLog.push({
        sceneId,
        labels: report.labels,
        basemapReady: report.basemapReady,
        cameraApplied: report.cameraApplied,
        prepareElapsedMs: report.prepareElapsedMs,
        labelCandidates: report.labelCandidates,
        labelSelected: report.labelSelected,
        labelSuppressed: report.labelSuppressed,
        renderedLabels: report.renderedLabels,
        glyphFailure: report.glyphFailure,
        filterApplyCount: report.filterApplyCount,
        labelRetries: report.labelRetries,
        basemapRetries: report.basemapRetries,
        tileEvents: report.tileEvents,
        idleEvents: report.idleEvents,
      });
      debug.landmarks = lastLandmarkInfo;
      debug.sceneReadiness = sceneReadinessLog.slice();
    };

    const syncSceneOrFail = async (
      presentationCursorMs: number,
      rsState: RenderState,
      camera: CameraState,
      syncOpts: MapSyncCallOptions = {},
    ): Promise<void> => {
      const planned = exportPlan.sceneAt(presentationCursorMs);
      const sceneActivityId =
        planned.scene && presentationCursorMs > 0 && presentationCursorMs < baselineDurationMs
          ? planned.scene.activityId
          : null;
      const routeDisplayPoints = routePointsForScene(sceneActivityId);
      const key = exportPlan.keyForScene(planned.sceneId);
      await syncOrFail(rsState, camera, {
        ...syncOpts,
        fullScene: {
          key,
          basemapSourceIds: built.sourceIds,
          hasLabelLayers: built.labelLayers.length > 0,
          labelsRequired: built.labelStatus === 'ready',
          routeDisplayPoints,
          onReadiness: (report) => recordReadiness(planned.sceneId, report),
        },
      });
    };

    const attributionDisplayText = compactAttributionText(
      built.sourceType,
      built.attribution,
      config.map.attribution || '',
    );
    const overlayOptions = (rs: RenderState, isPoster: boolean, extra: Record<string, any> = {}) => ({
      width,
      height,
      title,
      isPoster,
      rangeLabel,
      attribution,
      sourceType: built.sourceType,
      timezone,
      trimNote,
      ...extra,
    });

    // -----------------------------------------------------------------------
    // (g) PNG poster: full range (cursor = D), shared overview camera, two-card overlay, upload
    // -----------------------------------------------------------------------
    if (kind === 'png') {
      setProgress(0.55);
      const rs = makeRs(baselineDurationMs);
      const camera = cameraAt(baselineDurationMs);
      await syncSceneOrFail(baselineDurationMs, rs, camera, { forceRender: true });
      let pngFinalCheck: any = null;
      try {
        pngFinalCheck = await waitForTrueFinalFrame(map, rs, abortSignal);
      } catch (err) {
        if (err instanceof MapSyncAbortedError) {
          throwIfAborted();
          throw new ExportCancelled();
        }
        if (err instanceof MapSyncTimeoutError) throw new ExportFailure(err.code, err.message);
        throw new ExportFailure('FINAL_FRAME_SYNC_FAILED', `PNG 终态地图同步失败：${errorMessage(err)}`);
      }
      syncController.stats.finalFrameChecks += 1;
      syncController.copyFrame();
      assertMapCanvasSize();
      setProgress(0.68);

      const outCanvas = document.createElement('canvas');
      outCanvas.width = width;
      outCanvas.height = height;
      const ctx = outCanvas.getContext('2d', { alpha: false });
      if (!ctx) throw new ExportFailure('CANVAS_CONTEXT_FAILED', '无法获取 2D 画布上下文，无法合成 PNG');
      ctx.fillStyle = MAP_BACKGROUND_COLOR;
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(map.getCanvas(), 0, 0, width, height);
      const overlayResult = drawExportCanvasOverlay(
        ctx,
        rs,
        overlayOptions(rs, true, {
          layout: frozenLayout,
        }),
      );
      const overlayLayout = overlayResult.layout;

      if (abortSignal.aborted) throw new ExportCancelled();
      const blob: Blob | null = await new Promise<Blob | null>((resolve) => {
        outCanvas.toBlob((b) => resolve(b), 'image/png');
      });
      if (!blob || blob.size < PNG_MIN_BYTES) {
        throw new ExportFailure(
          'PNG_ENCODE_FAILED',
          `PNG 编码失败或产物为空（${blob ? blob.size : 0} 字节）`,
        );
      }

      const statsCursorEqualsScope = statsMatch(rs.stats.cursor, snapshot.scopeSummary);
      const manifest: Record<string, any> = {
        kind: 'png',
        format: 'PNG',
        width,
        height,
        months: scope.months,
        year: scope.year,
        scope: { year: scope.year, months: scope.months },
        title,
        durationMode: null,
        playbackProfile: null,
        legacyCompat: false,
        fps: null,
        frameCount: 1,
        requestedFrameCount: 1,
        cursorMs: baselineDurationMs,
        baselineDurationMs,
        coordinateReference: displayCrs,
        cameraProfile: CAMERA_PLANNER_VERSION,
        cameraTransitionCount: syncController.stats.cameraUpdates,
        mapStyleProfile:
          built.labelStatus === 'ready'
            ? 'dark_vector_labels_v2'
            : `dark_${built.sourceType}_${String(built.labelStatus).toLowerCase()}_v1`,
        overlayVersion: OVERLAY_VERSION,
        currentStatsIncluded: overlayResult.currentStatsIncluded,
        totalStatsIncluded: overlayResult.totalStatsIncluded,
        frameCountRendered: 1,
        errorStage: null,
        overlayLayout: summariseOverlayLayout(overlayLayout),
        landmarks: lastLandmarkInfo,
        finalRenderedCheck: pngFinalCheck,
        sceneReadiness: sceneReadinessLog.slice(),
        visibleLabelNames: Array.from(visibleLabelNamesAll),
        attribution: built.attribution,
        attributionText: attribution,
        attributionDisplay: attributionDisplayText,
        statsScope: snapshot.scopeSummary,
        statsCursor: rs.stats.cursor,
        statsCursorEqualsScope,
        statsAtEnd: rs.stats.cursor,
        trim: trimManifest,
        trimOmittedActivities,
        basemap: basemapManifest(),
        mapSync: syncStatsSnapshot(),
        overlay: {
          title: true,
          date: 'none',
          stats: 'total-only',
          currentStats: false,
          totalStats: true,
          currentRide: false,
          attribution: true,
          attributionCompact: true,
          trimNote: trimEnabled,
          legend: false,
          progress: false,
        },
        legacyDefaultDurationSeconds: null,
        renderedAt: new Date().toISOString(),
        elapsedMs: Math.round(nowMs() - runStartedAt),
      };
      debug.png = manifest;
      setProgress(0.9);
      await sendProgress(0.9, { manifest });

      if (abortSignal.aborted) throw new ExportCancelled();
      await setStage('uploading');
      const saved = await uploadArtifactSafely(blob, 'image/png');
      if (saved.status === 'failed') {
        throw new ExportFailure(saved.errorCode || 'UPLOAD_FAILED', saved.errorMessage || '导出任务在服务端失败');
      }
      if (saved.status !== 'completed') {
        throw new ExportFailure('EXPORT_NOT_COMPLETED', `导出任务未完成（状态：${saved.status}）`);
      }
      stopPoller();
      window.__exportJobStatus = {
        done: true,
        ok: true,
        progress: 1,
        stage: 'completed',
        outputFile: saved.outputFile ?? null,
        frameCount: 1,
      };
      await setStage('completed', false);
      debug.end = 'completed';
      debug.completedAt = new Date().toISOString();
      return true;
    }

    // -----------------------------------------------------------------------
    // (h) Video: serial prewarm -> first frame barrier -> MediaRecorder frame loop
    // -----------------------------------------------------------------------
    const timingFinal = timing as ExportTiming;
    const T = timingFinal.targetDurationMs;
    const frameCount = timingFinal.frameCount;
    const fpsValue = timingFinal.fps;
    const targetDurationS = T / 1000;
    const frameIntervalMs = 1000 / fpsValue;
    const videoBitrate = width >= 1600 ? VIDEO_BITRATE_WIDE : VIDEO_BITRATE_NARROW;

    let prewarmWallMs = 0;
    let prewarmPoseCount = 0;
    const prewarmScenesLog: Array<Record<string, any>> = [];
    let mediaPauseCount = 0;
    let bufferWallMs = 0;
    let activeRecordingMs = 0;
    let slowOrdinaryFramePauses = 0;
    let lastSyncDurationMs = 0;
    let pauseClockCompensationMs = 0;
    let encodedDurationMs: number | null = null;
    let encodedDurationProbed = false;

    const baseVideoManifest = (extra: Record<string, any> = {}): Record<string, any> => ({
      kind: 'video',
      format,
      width,
      height,
      fps: fpsValue,
      targetDurationMs: T,
      targetDurationS,
      requestedFrameCount: frameCount,
      baselineDurationMs,
      durationMode,
      playbackProfile,
      legacyCompat,
      legacyDefaultDurationSeconds: legacyCompat ? EXPORT_LEGACY_DEFAULT_DURATION_SECONDS : null,
      durationSeconds: durationMode === 'fixed' ? durationSeconds : null,
      fasterThanBaseline: timingFinal.fasterThanBaseline,
      frameIntervalMs: timingFinal.frameIntervalMs,
      months: scope.months,
      year: scope.year,
      scope: { year: scope.year, months: scope.months },
      title,
      trim: trimManifest,
      trimOmittedActivities,
      shortActivities,
      coordinateReference: displayCrs,
      cameraProfile: CAMERA_PLANNER_VERSION,
      mapStyleProfile:
        built.labelStatus === 'ready'
          ? 'dark_vector_labels_v2'
          : `dark_${built.sourceType}_${String(built.labelStatus).toLowerCase()}_v1`,
      overlayVersion: OVERLAY_VERSION,
      currentStatsIncluded: true,
      totalStatsIncluded: true,
      errorStage: null,
      attribution: built.attribution,
      attributionText: attribution,
      attributionDisplay: attributionDisplayText,
      statsScope: snapshot.scopeSummary,
      basemap: basemapManifest(),
      mapSync: syncStatsSnapshot(),
      landmarks: lastLandmarkInfo,
      sceneReadiness: sceneReadinessLog.slice(),
      prewarmPoseCount,
      prewarmWallMs,
      prewarmScenes: prewarmScenesLog.slice(),
      overlayLayout: summariseOverlayLayout(frozenLayout),
      overlay: {
        title: true,
        date: 'current-ride',
        stats: 'current+total',
        currentStats: true,
        totalStats: true,
        currentRide: 'hidden-at-true-end',
        layout: frozenLayout.id,
        layoutLocked: true,
        attribution: true,
        attributionCompact: true,
        trimNote: trimEnabled,
        legend: false,
        progress: false,
      },
      ...extra,
    });

    // (h.1) Serial prewarm on the SAME export map: traverse actual representative camera poses
    // (overview + per-scene keyframes/mid/end) and load basemap/glyphs for them. No second map
    // instance is created during export (keeps WebGL contexts controlled).
    setProgress(0.5);
    await setStage('preparing', false);
    const prewarmStarted = performance.now();
    {
      const posedSeen = new Set<string>();
      const warmPoses: Array<{ sceneId: string; activityId: string | null; camera: CameraState }> = [];
      const pushPose = (sceneId: string, activityId: string | null, cam: CameraState) => {
        const key = `${cam.center[0].toFixed(3)},${cam.center[1].toFixed(3)},${cam.zoom.toFixed(2)}`;
        if (posedSeen.has(key)) return;
        posedSeen.add(key);
        warmPoses.push({ sceneId, activityId, camera: cam });
      };
      pushPose('scope-overview', null, exportPlan.cameraPlan.overview);
      for (const scene of exportPlan.scenes) {
        const kfs = exportPlan.cameraPlan.keyframesByActivity[scene.index] || [];
        pushPose(scene.sceneId, scene.activityId, exportPlan.cameraPlan.evaluate(scene.leadEndMs));
        pushPose(
          scene.sceneId,
          scene.activityId,
          exportPlan.cameraPlan.evaluate((scene.leadEndMs + scene.endMs) / 2),
        );
        const maxKf = Math.min(8, kfs.length);
        for (let j = 0; j < maxKf; j++) {
          const idx = maxKf <= 1 ? 0 : Math.round((j * (kfs.length - 1)) / (maxKf - 1));
          pushPose(scene.sceneId, scene.activityId, kfs[idx].camera);
        }
        pushPose(
          scene.sceneId,
          scene.activityId,
          exportPlan.cameraPlan.evaluate(Math.max(scene.leadEndMs, scene.endMs - 1e-3)),
        );
      }
      const sceneWarmCounts = new Map<string, { count: number; started: number; appliedLabels: boolean; route: Array<[number, number]> }>();
      let warmed = 0;
      for (const pose of warmPoses) {
        if (abortSignal.aborted) throw new ExportCancelled();
        const info = sceneWarmCounts.get(pose.sceneId) || {
          count: 0,
          started: performance.now(),
          appliedLabels: false,
          route: routePointsForScene(pose.activityId),
        };
        const key = exportPlan.keyForScene(pose.sceneId);
        try {
          const report = await prepareSceneReadiness({
            map,
            key,
            camera: pose.camera,
            basemapSourceIds: built.sourceIds,
            hasLabelLayers: built.labelLayers.length > 0,
            labelsRequired: false,
            routeDisplayPoints: info.route,
            signal: abortSignal,
          });
          if (report.labels === 'failed' && report.errorStage === 'glyph') {
            throw new ExportFailure(
              'GLYPH_FAILURE',
              `预热场景 ${pose.sceneId} 时中文字形加载失败：${report.glyphFailure || 'glyph load failed'}`,
            );
          }
          if (report.glyphFailure) {
            throw new ExportFailure(
              'GLYPH_FAILURE',
              `预热场景 ${pose.sceneId} 时中文字形加载失败：${report.glyphFailure}`,
            );
          }
          if (!info.appliedLabels && info.route.length) {
            info.appliedLabels = true;
            try {
              applyNearbyLandmarks(map, info.route, { zoom: pose.camera.zoom });
              map.triggerRepaint?.();
            } catch {
              /* best effort label prewarm */
            }
          }
          info.count += 1;
          prewarmPoseCount += 1;
          warmed += 1;
          setProgress(0.5 + 0.06 * (warmed / Math.max(1, warmPoses.length)));
        } catch (err) {
          if (err instanceof ExportFailure) throw err;
          if (err instanceof SceneReadinessAbortedError || abortSignal.aborted) throw new ExportCancelled();
          if (err instanceof Error && (err as any).name === 'SceneReadinessTimeoutError') {
            const code = (err as any).code || 'PREWARM_FAILED';
            throw new ExportFailure(code, `地图预热失败（场景 ${pose.sceneId}）：${err.message}`);
          }
          throw new ExportFailure('PREWARM_FAILED', `地图预热失败（场景 ${pose.sceneId}）：${errorMessage(err)}`);
        }
        sceneWarmCounts.set(pose.sceneId, info);
      }
      for (const [sceneId, info] of sceneWarmCounts.entries()) {
        prewarmScenesLog.push({
          sceneId,
          poses: info.count,
          wallMs: Math.round(performance.now() - info.started),
          labelsApplied: info.appliedLabels,
        });
      }
      prewarmWallMs = Math.round(performance.now() - prewarmStarted);
      debug.prewarmWallMs = prewarmWallMs;
      debug.prewarmPoseCount = prewarmPoseCount;
    }

    // Restore and re-confirm the first frame on the main viewport (final barrier, sources + labels).
    setProgress(0.56);
    const firstCursor = frameCursorMs(baselineDurationMs, 0, frameCount);
    const firstRs = makeRs(firstCursor);
    const firstCamera = cameraAt(firstCursor);
    await syncSceneOrFail(firstCursor, firstRs, firstCamera, { forceRender: true });
    assertMapCanvasSize();
    await setStage('map_ready');

    const outCanvas = document.createElement('canvas');
    outCanvas.width = width;
    outCanvas.height = height;
    const ctx = outCanvas.getContext('2d', { alpha: false });
    if (!ctx) throw new ExportFailure('CANVAS_CONTEXT_FAILED', '无法获取 2D 画布上下文，无法合成视频帧');
    const overlayLayout: OverlayLayoutChoice = frozenLayout;
    debug.overlayLayout = summariseOverlayLayout(overlayLayout);

    // Report targetDurationMs + requestedFrameCount BEFORE recording.
    setProgress(0.58);
    const targetManifest = baseVideoManifest({
      frameCountRendered: 0,
      cameraTransitionCount: syncController.stats.cameraUpdates,
    });
    await reportTargetManifest(targetManifest);
    await sendProgress(0.6);

    // ---- MediaRecorder pipeline ----
    const MediaRecorderCtor: any = (window as any).MediaRecorder;
    if (!MediaRecorderCtor) {
      throw new ExportFailure('MEDIA_RECORDER_UNSUPPORTED', '当前浏览器不支持 MediaRecorder，无法录制 WebM');
    }
    let mimeType = '';
    for (const candidate of MIME_CANDIDATES) {
      try {
        if (typeof MediaRecorderCtor.isTypeSupported === 'function' && MediaRecorderCtor.isTypeSupported(candidate)) {
          mimeType = candidate;
          break;
        }
      } catch {
        /* try next candidate */
      }
    }
    if (!mimeType) {
      throw new ExportFailure('MEDIA_RECORDER_UNSUPPORTED', '当前浏览器不支持 WebM 录制（MediaRecorder）');
    }
    debug.mimeType = mimeType;
    debug.videoBitsPerSecond = videoBitrate;

    try {
      stream = outCanvas.captureStream(0);
    } catch (err) {
      throw new ExportFailure('CAPTURE_STREAM_FAILED', `无法创建画布视频流：${errorMessage(err)}`);
    }
    const videoTrack: any = stream?.getVideoTracks?.()[0];
    if (!stream || !videoTrack || typeof videoTrack.requestFrame !== 'function') {
      throw new ExportFailure('CAPTURE_STREAM_FAILED', '画布视频流不支持逐帧请求（requestFrame）');
    }

    const chunks: BlobPart[] = [];
    recorder = new MediaRecorderCtor(stream, {
      mimeType,
      videoBitsPerSecond: videoBitrate,
    }) as MediaRecorder;
    recorder.ondataavailable = (ev: any) => {
      if (ev?.data && ev.data.size > 0) chunks.push(ev.data);
    };
    recorder.onerror = (ev: any) => {
      const msg = ev?.error?.message ? String(ev.error.message) : 'MediaRecorder 编码错误';
      debug.recorderError = msg;
      abortWith({
        kind: 'failure',
        error: new ExportFailure('MEDIA_RECORDER_ERROR', `视频编码失败：${msg}`),
      });
    };
    const activeRecorder: MediaRecorder = recorder;

    // Active (non-paused) media clock: preparation gaps during paused periods are excluded.
    let activeAccumulatedMs = 0;
    let activeSegmentStart = 0;
    let recorderPaused = false;
    let pausedWallStart = 0;
    const mediaClockNow = (): number => {
      if (recorderPaused || !recorder || recorder.state !== 'recording' || activeSegmentStart <= 0) {
        return activeAccumulatedMs;
      }
      return activeAccumulatedMs + (performance.now() - activeSegmentStart);
    };

    const waitRecorderState = (
      targetState: 'recording' | 'paused',
      eventName: string,
      timeoutMs: number,
      timeoutCode: string,
    ): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const rec: any = recorder;
        if (!rec) {
          reject(new ExportFailure('MEDIA_RECORDER_UNAVAILABLE', 'MediaRecorder 不可用'));
          return;
        }
        let settled = false;
        let timer = 0;
        let poll = 0;
        const cleanup = () => {
          try {
            rec.removeEventListener?.(eventName, onEvent);
          } catch {
            /* ignore */
          }
          clearTimeout(timer);
          clearInterval(poll);
          abortSignal.removeEventListener('abort', onAbort);
        };
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) reject(err);
          else resolve();
        };
        const check = () => {
          if (rec.state === targetState) finish();
        };
        const onEvent = () => check();
        const onAbort = () => finish(new ExportCancelled());
        const targetLabel = targetState === 'paused' ? 'pause' : 'start/resume';
        timer = window.setTimeout(
          () => finish(new ExportFailure(timeoutCode, `等待 MediaRecorder ${targetLabel} 状态超时`)),
          timeoutMs,
        );
        rec.addEventListener?.(eventName, onEvent, { once: true });
        abortSignal.addEventListener('abort', onAbort, { once: true });
        if (abortSignal.aborted) finish(new ExportCancelled());
        // MediaRecorder state changes synchronously in Chromium; poll as a robust fallback when
        // the corresponding event is delayed or omitted.
        check();
        if (!settled) poll = window.setInterval(check, 16);
      });

    const waitRecorderLifecycleEvent = (eventName: string, timeoutMs: number, code: string): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const rec: any = recorder;
        if (!rec) {
          reject(new ExportFailure('MEDIA_RECORDER_UNAVAILABLE', 'MediaRecorder 不可用'));
          return;
        }
        let settled = false;
        let timer = 0;
        const cleanup = () => {
          try {
            rec.removeEventListener?.(eventName, onEvent);
          } catch {
            /* ignore */
          }
          clearTimeout(timer);
          abortSignal.removeEventListener('abort', onAbort);
        };
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) reject(err);
          else resolve();
        };
        const onEvent = () => finish();
        const onAbort = () => finish(new ExportCancelled());
        timer = window.setTimeout(
          () => finish(new ExportFailure(code, `等待 MediaRecorder ${eventName} 事件超时`)),
          timeoutMs,
        );
        rec.addEventListener?.(eventName, onEvent, { once: true });
        abortSignal.addEventListener('abort', onAbort, { once: true });
      });

    const startRecorder = async (): Promise<void> => {
      const rec: any = recorder;
      if (!rec) throw new ExportFailure('MEDIA_RECORDER_UNAVAILABLE', 'MediaRecorder 不可用');
      const startWait = waitRecorderState('recording', 'start', 2500, 'MEDIA_RECORDER_START_TIMEOUT');
      try {
        rec.start(RECORDER_TIMESLICE_MS);
      } catch (err) {
        throw new ExportFailure('MEDIA_RECORDER_START_FAILED', `启动视频录制失败：${errorMessage(err)}`);
      }
      await startWait;
    };
    const pauseRecorderForPreparation = async (): Promise<boolean> => {
      const rec: any = recorder;
      if (!rec || rec.state !== 'recording' || recorderPaused) return false;
      const pauseWait = waitRecorderLifecycleEvent('pause', 3000, 'RECORDER_PAUSE_FAILED');
      try {
        rec.pause();
      } catch (err) {
        throw new ExportFailure('RECORDER_PAUSE_FAILED', `暂停录制失败：${errorMessage(err)}`);
      }
      await pauseWait;
      // Timestamp at the actual pause event so any encoder latency before the pause is included
      // in active recording time (matches MediaRecorder's own media timeline).
      const pausedAt = performance.now();
      if (activeSegmentStart > 0) activeAccumulatedMs += Math.max(0, pausedAt - activeSegmentStart);
      activeSegmentStart = 0;
      recorderPaused = true;
      pausedWallStart = pausedAt;
      mediaPauseCount += 1;
      return true;
    };
    const resumeRecorder = async (): Promise<void> => {
      const rec: any = recorder;
      if (!rec || rec.state !== 'paused') {
        recorderPaused = false;
        return;
      }
      const resumeWait = waitRecorderLifecycleEvent('resume', 3000, 'RECORDER_RESUME_FAILED');
      try {
        rec.resume();
      } catch (err) {
        throw new ExportFailure('RECORDER_RESUME_FAILED', `恢复录制失败：${errorMessage(err)}`);
      }
      await resumeWait;
      // Timestamp at the actual resume event so the paused gap is excluded from active time.
      const resumedAt = performance.now();
      if (pausedWallStart > 0) {
        bufferWallMs += Math.round(Math.max(0, resumedAt - pausedWallStart));
        pausedWallStart = 0;
      }
      activeSegmentStart = resumedAt;
      recorderPaused = false;
    };

    let lastComposeInfo: Record<string, any> | null = null;
    const composeFrame = (rsState: RenderState): void => {
      ctx.fillStyle = MAP_BACKGROUND_COLOR;
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(syncController!.frameCanvas, 0, 0, width, height);
      const overlayResult = drawExportCanvasOverlay(
        ctx,
        rsState,
        overlayOptions(rsState, false, {
          layout: overlayLayout,
        }),
      );
      lastComposeInfo = {
        cursorMs: rsState.cursorMs,
        timelineState: rsState.timelineState,
        currentVisible: overlayResult.model.current.visible,
        totalHeading: overlayResult.model.total.heading,
        currentCardItems: overlayResult.model.current.items.length,
        frameCountRendered: renderedFrames,
      };
    };

    const waitUntilMediaTarget = async (targetMs: number): Promise<void> => {
      const remaining = targetMs - mediaClockNow();
      if (remaining > 0) {
        try {
          await sleepAbortable(remaining, abortSignal);
        } catch (err) {
          throw err;
        }
      }
    };

    let monotonicCursor = true;
    let prevCursor = -1;
    let renderedFrames = 0;
    let lastRs: RenderState = firstRs;
    let finalFrameDebug: Record<string, any> | null = null;
    let prevPresentedCursor: number | null = 0;
    let prevBarrierCamera: CameraState | null = firstCamera;
    const recordingStartedAt = performance.now();
    const stageReportStart = performance.now();
    await setStage('recording');
    const stageReportMs = performance.now() - stageReportStart;
    const recorderStartBegin = performance.now();
    await startRecorder();
    const recorderStartWaitMs = performance.now() - recorderStartBegin;
    activeSegmentStart = performance.now();
    activeAccumulatedMs = 0;
    const loopStartedAt = performance.now();

    try {
      for (let k = 0; k < frameCount; k++) {
        if (abort()) break;
        const presentationCursor = frameCursorMs(baselineDurationMs, k, frameCount);
        if (presentationCursor < prevCursor - 1e-9) monotonicCursor = false;
        prevCursor = presentationCursor;
        const rs = k === 0 ? firstRs : makeRs(presentationCursor);
        const camera = k === 0 ? firstCamera : cameraAt(presentationCursor);
        const needsFullScene =
          k === 0
            ? false
            : frameNeedsSceneBarrier(
                exportPlan,
                prevPresentedCursor,
                presentationCursor,
                prevBarrierCamera,
                camera,
                { width, height },
              );
        // If the previous frame's map sync exceeded the frame budget, pause recorder around
        // preparation for subsequent frames too (keeps encoded duration aligned with target).
        const slowRecovery = !needsFullScene && lastSyncDurationMs > frameIntervalMs * 2.0;
        const pauseForFrame = needsFullScene || slowRecovery;
        let pausedForThisFrame = false;
        if (pauseForFrame && k > 0) {
          if (recorder.state === 'recording' && !recorderPaused) {
            pausedForThisFrame = await pauseRecorderForPreparation();
            if (needsFullScene && !slowRecovery) {
              debug.lastScenePauseAtFrame = k;
            } else if (slowRecovery) {
              slowOrdinaryFramePauses += 1;
            }
          }
        }
        if (abort()) break;

        let syncResult: any = null;
        try {
          const syncStarted = performance.now();
          if (k === 0) {
            // The first frame was fully prepared on the main viewport before recording started;
            // its map frame is already cached in syncController.frameCanvas.
            syncResult = { updated: false, reused: true };
          } else if (needsFullScene) {
            syncResult = await syncController!.sync(rs, camera, {
              forceRender: true,
              fullScene: {
                key: exportPlan.keyForScene(exportPlan.sceneAt(presentationCursor).sceneId),
                basemapSourceIds: built.sourceIds,
                hasLabelLayers: built.labelLayers.length > 0,
                labelsRequired: built.labelStatus === 'ready',
                routeDisplayPoints: routePointsForScene(
                  (() => {
                    const planned = exportPlan.sceneAt(presentationCursor);
                    return planned.scene && presentationCursor > 0 && presentationCursor < baselineDurationMs
                      ? planned.scene.activityId
                      : null;
                  })(),
                ),
                onReadiness: (report) => {
                  const planned = exportPlan.sceneAt(presentationCursor);
                  recordReadiness(planned.sceneId, report);
                },
              },
            });
          } else {
            syncResult = await syncController!.sync(rs, camera);
          }
          lastSyncDurationMs = k === 0 ? 0 : performance.now() - syncStarted;
        } catch (err) {
          if (err instanceof MapSyncAbortedError) {
            const reason = abort();
            if (reason?.kind === 'failure') throw reason.error;
            break;
          }
          if (err instanceof MapSyncTimeoutError) throw new ExportFailure(err.code, err.message);
          throw new ExportFailure('MAP_SYNC_FAILED', `轨迹图层同步失败：${errorMessage(err)}`);
        }
        if (abort()) break;

        if (k === frameCount - 1) {
          // Verify the true final frame via public queryRenderedFeatures (no fixed sleep).
          let finalCheck: any = null;
          try {
            finalCheck = await waitForTrueFinalFrame(map, rs, abortSignal);
          } catch (err) {
            if (err instanceof MapSyncAbortedError) {
              const reason = abort();
              if (reason?.kind === 'failure') throw reason.error;
              break;
            }
            if (err instanceof MapSyncTimeoutError) throw new ExportFailure(err.code, err.message);
            throw new ExportFailure('FINAL_FRAME_SYNC_FAILED', `真实末帧同步失败：${errorMessage(err)}`);
          }
          syncController.stats.finalFrameChecks += 1;
          // The extra renders in waitForTrueFinalFrame may have been the ones that actually
          // cleared the previous activity's yellow prefix from the canvas; refresh the cached
          // map frame AFTER that verification so the encoded final frame never mixes a stale
          // yellow map with the completed overlay/cards.
          syncController.copyFrame();
          finalFrameDebug = {
            k,
            cursorMs: presentationCursor,
            contentCursorMs: exportPlan.contentCursor(presentationCursor),
            currentActivityId: rs.currentActivityId,
            completedCount: rs.completedCount,
            historySegments: rs.historySegments.length,
            contextSegments: rs.currentActivityFullSegments.length,
            progressSegments: rs.currentProgressSegments.length,
            hasPoint: !!rs.currentProgressPoint,
            syncResult,
            finalRenderedCheck: finalCheck,
            stateVersions: {
              history: syncController!.state.historyVersion,
              context: syncController!.state.contextVersion,
              progress: syncController!.state.progressVersion,
              point: syncController!.state.pointVersion,
            },
            overlayCurrentVisible: false,
          };
        }

        // Composite the prepared map frame + two-card overlay while paused/ready.
        composeFrame(rs);
        if (k === frameCount - 1 && finalFrameDebug) {
          finalFrameDebug.overlayAfterCompose = lastComposeInfo;
        }
        if (abort()) break;

        if (recorderPaused) {
          if (abort()) break;
          await resumeRecorder();
          if (abort()) break;
        }
        const targetMediaMs = (k * 1000) / fpsValue;
        try {
          await waitUntilMediaTarget(targetMediaMs);
        } catch (err) {
          if (err instanceof ExportCancelled) break;
          throw err;
        }
        if (abort()) break;
        const mediaAtRequest = mediaClockNow();
        const a = performance.now();
        try {
          videoTrack.requestFrame();
        } catch (err) {
          throw new ExportFailure('FRAME_REQUEST_FAILED', `请求视频帧失败：${errorMessage(err)}`);
        }
        void mediaAtRequest;
        void a;

        renderedFrames = k + 1;
        latestFrameCount = renderedFrames;
        lastRs = rs;
        prevPresentedCursor = presentationCursor;
        prevBarrierCamera = camera;
        setProgress(0.6 + 0.35 * ((k + 1) / frameCount));
        window.__exportJobStatus = {
          done: false,
          ok: false,
          progress: currentProgress,
          frameCount: renderedFrames,
          monotonicCursor,
          targetDurationMs: T,
          camera: { center: camera.center, zoom: camera.zoom, phase: camera.phase },
          frameCountRendered: renderedFrames,
        };
      }
    } finally {
      activeRecordingMs = Math.round(mediaClockNow());
    }
    const loopWallMs = Math.round(performance.now() - loopStartedAt);
    debug.recordingTimings = { stageReportMs: Math.round(stageReportMs), recorderStartWaitMs: Math.round(recorderStartWaitMs), loopWallMs };

    // Reinforce the final frame: a single requestFrame immediately before stop can be dropped
    // at 1080p or after pause/resume cycles. Re-request the same final canvas after a short
    // beat so the encoder definitely receives the completed end state.
    if (
      !abort() &&
      !abortSignal.aborted &&
      renderedFrames > 0 &&
      recorder &&
      recorder.state === 'recording' &&
      !recorderPaused
    ) {
      try {
        await sleepAbortable(350, abortSignal);
        if (!abort() && !abortSignal.aborted && recorder.state === 'recording' && !recorderPaused) {
          videoTrack.requestFrame();
        }
      } catch (err) {
        if (!(err instanceof ExportCancelled)) throw err;
      }
    }

    if (recorderPaused && pausedWallStart > 0) {
      bufferWallMs += Math.round(Math.max(0, performance.now() - pausedWallStart));
      pausedWallStart = 0;
    }
    if (abort()) {
      const reason = abort();
      if (reason?.kind === 'failure') throw reason.error;
      if (reason?.kind === 'cancel' || reason?.kind === 'server-failed') throw new ExportCancelled();
    }
    if (abortSignal.aborted) throw new ExportCancelled();
    void recordingStartedAt;

    const actualWallMs = Math.round(performance.now() - recordingStartedAt);
    debug.renderedFrames = renderedFrames;
    debug.actualRecordedWallMs = actualWallMs;
    debug.bufferWallMs = bufferWallMs;
    debug.mediaPauseCount = mediaPauseCount;

    // Short drain so the last requested frame enters the encoder before stop() (cancellable).
    let drainMs = 0;
    if (!abort() && !abortSignal.aborted) {
      const drainStart = performance.now();
      try {
        await sleepAbortable(RECORDER_DRAIN_MS, abortSignal);
      } catch (err) {
        if (!(err instanceof ExportCancelled)) throw err;
      }
      drainMs = Math.round(performance.now() - drainStart);
    }
    debug.drainMs = drainMs;

    {
      const reason = abort();
      if (reason?.kind === 'failure') throw reason.error;
      if (reason?.kind === 'cancel' || reason?.kind === 'server-failed') throw new ExportCancelled();
    }
    if (abortSignal.aborted) throw new ExportCancelled();

    // Stop the recorder (bounded); the single finally still stops it if anything below throws.
    const stopRecorderStrict = (): Promise<void> => {
      return new Promise<void>((resolve, reject) => {
        if (!recorder || recorder.state === 'inactive') {
          resolve();
          return;
        }
        let settled = false;
        let timer = 0;
        const rec = recorder;
        const cleanup = () => {
          window.clearTimeout(timer);
          try {
            if (rec) rec.onstop = null;
          } catch {
            /* ignore */
          }
        };
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) reject(err);
          else resolve();
        };
        timer = window.setTimeout(
          () =>
            finish(
              new ExportFailure(
                'RECORDER_STOP_TIMEOUT',
                `停止录制超时（${Math.round(RECORDER_STOP_TIMEOUT_MS / 1000)} 秒）`,
              ),
            ),
          RECORDER_STOP_TIMEOUT_MS,
        );
        rec.onstop = () => finish();
        try {
          rec.stop();
        } catch (err) {
          finish(new ExportFailure('RECORDER_STOP_FAILED', `停止录制失败：${errorMessage(err)}`));
        }
      });
    };
    await stopRecorderStrict();

    {
      const reason = abort();
      if (reason?.kind === 'failure') throw reason.error;
      if (reason?.kind === 'cancel' || reason?.kind === 'server-failed') throw new ExportCancelled();
    }
    if (abortSignal.aborted) throw new ExportCancelled();

    const blob = new Blob(chunks, { type: 'video/webm' });
    if (blob.size < WEBM_MIN_BYTES) {
      throw new ExportFailure(
        'WEBM_EMPTY',
        `录制的 WebM 数据过小（${blob.size} 字节），未生成有效视频`,
      );
    }
    debug.webmBytes = blob.size;

    // Probe the actual encoded duration from the produced blob (null when unavailable).
    try {
      const probed = await probeEncodedDurationMs(blob, abortSignal);
      if (probed != null) {
        encodedDurationMs = probed;
        encodedDurationProbed = true;
      }
    } catch {
      encodedDurationMs = null;
      encodedDurationProbed = false;
    }
    debug.encodedDurationMs = encodedDurationMs;
    debug.encodedDurationProbed = encodedDurationProbed;

    // No upload once cancelled: check the job one last time before reporting/uploading.
    try {
      const preUpload = await apiClient.getJob(jobId);
      if (preUpload.status === 'cancelled') {
        cancelRequested = true;
        throw new ExportCancelled();
      }
      if (preUpload.status === 'failed') {
        throw new ExportFailure(
          preUpload.errorCode || 'JOB_FAILED',
          preUpload.errorMessage || '导出任务在服务端失败',
        );
      }
    } catch (err) {
      if (err instanceof ExportCancelled || err instanceof ExportFailure) throw err;
      debug.preUploadJobError = errorMessage(err);
    }

    stopPoller();

    const endRs = lastRs;
    const statsAtEnd = endRs.stats.cursor;
    const statsAtEndMatchesScope = statsMatch(statsAtEnd, snapshot.scopeSummary);
    const finalManifest: Record<string, any> = {
      ...baseVideoManifest({
        frameCountRendered: renderedFrames,
        cameraTransitionCount: syncController.stats.cameraUpdates,
      }),
      encoder: 'MediaRecorder',
      mimeType,
      videoBitsPerSecond: videoBitrate,
      recorderTimesliceMs: RECORDER_TIMESLICE_MS,
      frameCountRendered: renderedFrames,
      actualRecordedWallMs: actualWallMs,
      drainMs,
      actualRecordedWallMsTotalMs: actualWallMs + drainMs,
      actualRecordedWallMsDeltaMs: actualWallMs - T,
      bufferWallMs,
      activeRecordingMs,
      pauseClockCompensationMs: Math.round(pauseClockCompensationMs),
      loopWallMs,
      recordingTimings: debug.recordingTimings,
      mediaPauseCount,
      slowOrdinaryFramePauses,
      encodedDurationMs,
      encodedDurationProbed,
      frameCount: frameCount,
      targetDurationMs: T,
      targetDurationS,
      requestedFrameCount: frameCount,
      baselineDurationMs,
      durationMode,
      playbackProfile,
      legacyCompat,
      monotonicCursor,
      statsAtEnd,
      statsCursorAtEnd: statsAtEnd,
      statsScope: snapshot.scopeSummary,
      statsAtEndMatchesScope,
      cursorAtEndMs: endRs.cursorMs,
      trim: trimManifest,
      trimOmittedActivities,
      shortActivities,
      basemap: basemapManifest(),
      title,
      coordinateReference: displayCrs,
      cameraProfile: CAMERA_PLANNER_VERSION,
      overlayVersion: OVERLAY_VERSION,
      overlayLayout: summariseOverlayLayout(overlayLayout),
      landmarks: lastLandmarkInfo,
      sceneReadiness: sceneReadinessLog.slice(),
      visibleLabelNames: Array.from(visibleLabelNamesAll),
      attribution: built.attribution,
      attributionText: attribution,
      attributionDisplay: attributionDisplayText,
      finalFrameDebug,
      mapSync: syncStatsSnapshot(),
      overlay: {
        title: true,
        date: 'current-ride',
        stats: 'current+total',
        currentStats: true,
        totalStats: true,
        currentRide: 'hidden-at-true-end',
        layout: overlayLayout.id,
        layoutLocked: true,
        attribution: true,
        attributionCompact: true,
        trimNote: trimEnabled,
        legend: false,
        progress: false,
      },
      renderedAt: new Date().toISOString(),
      elapsedMs: Math.round(nowMs() - runStartedAt),
    };
    debug.video = finalManifest;
    setProgress(0.96);
    try {
      await sendReport({ status: 'running', progress: currentProgress, manifest: finalManifest });
    } catch (err) {
      if (err instanceof ExportCancelled) throw err;
      debug.finalManifestReportError = errorMessage(err);
    }

    setProgress(0.97);
    await setStage('uploading');
    const saved = await uploadArtifactSafely(blob, 'video/webm');

    // MP4: backend transcodes asynchronously; poll until completed/failed (bounded).
    let finalJob: JobInfo = saved;
    if (format === 'mp4') {
      await setStage('transcoding');
      const mp4Deadline = nowMs() + MP4_TRANSCODE_TIMEOUT_MS;
      while (finalJob.status === 'queued' || finalJob.status === 'running') {
        if (abort()) break;
        if (nowMs() > mp4Deadline) {
          throw new ExportFailure(
            'MP4_TRANSCODE_TIMEOUT',
            `等待 MP4 转码超时（${Math.round(MP4_TRANSCODE_TIMEOUT_MS / 1000)} 秒），任务状态：${finalJob.status}`,
          );
        }
        try {
          await sleepAbortable(1000, abortSignal);
        } catch (err) {
          if (err instanceof ExportCancelled) break;
          throw err;
        }
        try {
          finalJob = await apiClient.getJob(jobId);
        } catch (err) {
          debug.mp4PollError = errorMessage(err);
          continue;
        }
        if (finalJob.status === 'running' || finalJob.status === 'queued') {
          updateStatus({
            done: false,
            ok: false,
            progress: Math.max(0.95, Math.min(0.99, Number(finalJob.progress) || 0.95)),
          });
        }
      }
      const reasonAfterMp4 = abort();
      if (reasonAfterMp4?.kind === 'cancel') throw new ExportCancelled();
      if (reasonAfterMp4?.kind === 'server-failed') {
        throw new ExportFailure(reasonAfterMp4.code, reasonAfterMp4.message);
      }
    }

    if (finalJob.status === 'cancelled') throw new ExportCancelled();
    if (finalJob.status === 'failed') {
      throw new ExportFailure(
        finalJob.errorCode || 'VIDEO_JOB_FAILED',
        finalJob.errorMessage || '导出任务在服务端失败',
      );
    }
    if (finalJob.status !== 'completed') {
      throw new ExportFailure('VIDEO_JOB_FAILED', `导出任务未完成（状态：${finalJob.status}）`);
    }

    window.__exportJobStatus = {
      done: true,
      ok: true,
      progress: 1,
      stage: 'completed',
      outputFile: finalJob.outputFile ?? null,
      frameCount: renderedFrames,
      monotonicCursor,
      targetDurationMs: T,
      actualRecordedWallMs: actualWallMs,
      encodedDurationMs,
    };
    await setStage('completed', false);
    debug.end = 'completed';
    debug.completedAt = new Date().toISOString();
    debug.finalJob = {
      status: finalJob.status,
      outputFile: finalJob.outputFile,
      progress: finalJob.progress,
    };
    return true;
  } catch (err: any) {
    stopPoller();
    debug.errorAt = new Date().toISOString();
    const reason = abort();
    // 1) A concrete failure triggered an abort (e.g. MediaRecorder onerror) -> report failed.
    if (reason?.kind === 'failure') {
      return await failJob(reason.error);
    }
    // 2) The backend already marked the job failed/cancelled (timeout, external cancel, ...).
    if (reason?.kind === 'server-failed') {
      debug.end = 'server-failed';
      window.__exportJobStatus = {
        done: true,
        ok: false,
        progress: currentProgress,
        errorCode: reason.code,
        errorMessage: reason.message,
      };
      return false;
    }
    // 3) User cancellation: no upload, no failed report; the job is already cancelled by the API.
    if (reason?.kind === 'cancel' || cancelRequested || err instanceof ExportCancelled) {
      return finishCancelled();
    }
    if (err instanceof MapSyncAbortedError) return finishCancelled();
    // 4) Ordinary failure (HTTP error, source/render timeout, encoding error, ...).
    const failure =
      err instanceof ExportFailure
        ? err
        : err instanceof MapSyncTimeoutError
          ? new ExportFailure(err.code, err.message)
          : new ExportFailure('EXPORT_EXCEPTION', errorMessage(err));
    return await failJob(failure);
  } finally {
    stopPoller();
    if (!abortSignal.aborted) {
      try {
        abortController.abort();
      } catch {
        /* ignore */
      }
    }
    try {
      basemapWatch?.dispose();
    } catch {
      /* ignore */
    }
    basemapWatch = null;
    syncController = null;

    // Stop the recorder if it is still active (bounded wait) and detach its handlers.
    if (recorder) {
      const rec: any = recorder;
      try {
        if (rec.state !== 'inactive') {
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              window.clearTimeout(t);
              resolve();
            };
            const t = window.setTimeout(finish, 3000);
            try {
              rec.onstop = () => finish();
            } catch {
              /* ignore */
            }
            try {
              rec.stop();
            } catch {
              finish();
            }
          });
        }
      } catch {
        /* ignore */
      }
      try {
        rec.ondataavailable = null;
        rec.onerror = null;
        rec.onstop = null;
      } catch {
        /* ignore */
      }
      recorder = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      }
      stream = null;
    }
    if (map) {
      try {
        map.remove();
      } catch {
        /* ignore */
      }
      map = null;
    }
    if (holder && holder.parentNode) {
      try {
        holder.parentNode.removeChild(holder);
      } catch {
        /* ignore */
      }
    }
    holder = null;
    runningJobIds.delete(jobId);
    debug.finishedAt = new Date().toISOString();
  }
}
