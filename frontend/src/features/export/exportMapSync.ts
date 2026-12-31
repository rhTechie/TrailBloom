// Map readiness & per-frame source synchronisation for the browser export runner (spec 3.4 / P8).
//
// The export renders on an independent, hidden MapLibre instance. Before encoding, the basemap
// must have loaded real tiles for the actual export viewport; during video recording, each frame
// waits only for the changed track sources and/or camera, then for the following `render` event
// before the map canvas is copied. When neither sources nor camera change it reuses the previous
// map frame (no map wait).
import type { RenderState } from '../../domain/renderState';
import type { CameraState } from '../map/cameraPlanner';
import {
  LAYER_IDS,
  SOURCE_IDS,
  createTrackLayerUpdateState,
  updateTrackLayersOnMap,
  type TrackLayerUpdateResult,
  type TrackLayerUpdateState,
} from '../map/mapLayers';
import { MAP_BACKGROUND_COLOR } from '../map/mapStyle';
import {
  SceneReadinessAbortedError,
  SceneReadinessTimeoutError,
  createViewportBasemapWatcher,
  prepareSceneReadiness,
  type ReadinessReport,
  type SceneKey,
} from '../map/sceneReadiness';

export const STYLE_LOAD_TIMEOUT_MS = 60_000;
export const BASEMAP_TIMEOUT_MS = 60_000;
export const BASEMAP_IDLE_GRACE_MS = 1_200;
export const SOURCE_WAIT_SOFT_TIMEOUT_MS = 4_000;
export const SOURCE_FALLBACK_IDLE_TIMEOUT_MS = 15_000;
export const RENDER_TIMEOUT_MS = 10_000;
export const CAMERA_SYNC_TIMEOUT_MS = 30_000;

/** Thrown when the export was cancelled / aborted while waiting. */
export class MapSyncAbortedError extends Error {
  constructor(message = 'export aborted') {
    super(message);
    this.name = 'MapSyncAbortedError';
  }
}

/** Thrown when a map wait times out; `code` is the export error code to report. */
export class MapSyncTimeoutError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'MapSyncTimeoutError';
    this.code = code;
  }
}

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function isAborted(signal: AbortSignal | undefined | null): boolean {
  return !!signal && signal.aborted;
}

function toError(err: any): MapSyncTimeoutError | MapSyncAbortedError {
  if (err instanceof MapSyncTimeoutError || err instanceof MapSyncAbortedError) return err;
  return new MapSyncTimeoutError('MAP_SYNC_FAILED', err?.message ? String(err.message) : String(err));
}

// ---------------------------------------------------------------------------
// Generic event waits
// ---------------------------------------------------------------------------

export interface MapEventWaitOptions {
  eventName: string;
  timeoutMs: number;
  timeoutCode: string;
  timeoutMessage: string;
  signal: AbortSignal;
}

/** Wait for one map event, bounded by timeout and the export abort signal. */
export function waitForMapEvent(map: any, opts: MapEventWaitOptions): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (isAborted(opts.signal)) {
      reject(new MapSyncAbortedError());
      return;
    }
    let settled = false;
    let timer = 0;
    const cleanup = () => {
      try {
        map.off(opts.eventName, onEvent);
      } catch {
        /* map may already be removed */
      }
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const onEvent = () => finish();
    const onAbort = () => finish(new MapSyncAbortedError());
    timer = setTimeout(
      () => finish(new MapSyncTimeoutError(opts.timeoutCode, opts.timeoutMessage)),
      opts.timeoutMs,
    );
    map.on(opts.eventName, onEvent);
    opts.signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Wait for `style.load`. The map is constructed with an inline style object; MapLibre loads it on
 * the next animation frame, so attaching right after `new Map(...)` never misses the event. As a
 * fallback we also detect an already-parsed style via the internal `_loaded` flag.
 */
export function waitForStyleLoad(
  map: any,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (isAborted(signal)) {
      reject(new MapSyncAbortedError());
      return;
    }
    if (map?.style && (map.style as any)._loaded === true) {
      resolve();
      return;
    }
    let settled = false;
    let timer = 0;
    const cleanup = () => {
      try {
        map.off('style.load', onLoad);
      } catch {
        /* ignore */
      }
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const onLoad = () => finish();
    const onAbort = () => finish(new MapSyncAbortedError());
    timer = setTimeout(
      () => finish(new MapSyncTimeoutError('MAP_STYLE_TIMEOUT', `底图样式加载超时（${timeoutMs}ms）`)),
      timeoutMs,
    );
    map.on('style.load', onLoad);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (map?.style && (map.style as any)._loaded === true) finish();
    } catch {
      /* ignore */
    }
  });
}

// ---------------------------------------------------------------------------
// Basemap readiness (style sources at the real export viewport)
// ---------------------------------------------------------------------------

export interface BasemapStats {
  loadedTiles: number;
  errors: number;
  lastError: string | null;
  idleEvents: number;
  sourceLoadedEvents: number;
  tileEvents: number;
  errorEvents: number;
}

export interface BasemapReadyReport {
  loadedTiles: number;
  errors: number;
  lastError: string | null;
  sourceLoadedEvents: number;
  idleEvents: number;
  elapsedMs: number;
  hadErrors: boolean;
}

export interface BasemapWatchOptions {
  sourceIds: readonly string[];
  timeoutMs?: number;
  idleGraceMs?: number;
  signal: AbortSignal;
}

export interface BasemapWatch {
  promise: Promise<BasemapReadyReport>;
  /** Live counters, readable after the promise settles (e.g. for the manifest). */
  stats: BasemapStats;
  dispose: () => void;
}

/**
 * Watch the basemap sources that the built style actually declares. Tiles are counted from
 * `data` events with `dataType === 'source' && e.tile` for those source ids (i.e. tiles of the
 * real export viewport, never a fixed probe location). Errors on those sources are counted too.
 *
 * Ready = `idle` fired with at least one loaded tile and zero errors. `idle` with no tiles or with
 * errors enters a short grace period so a late tile can still arrive; when the grace ends (or the
 * hard timeout hits) the watch rejects with BASEMAP_UNAVAILABLE.
 */
export function watchBasemapReadiness(map: any, opts: BasemapWatchOptions): BasemapWatch {
  const timeoutMs = opts.timeoutMs ?? BASEMAP_TIMEOUT_MS;
  const idleGraceMs = opts.idleGraceMs ?? BASEMAP_IDLE_GRACE_MS;
  const sourceIds = new Set(opts.sourceIds || []);
  const stats: BasemapStats = {
    loadedTiles: 0,
    errors: 0,
    lastError: null,
    idleEvents: 0,
    sourceLoadedEvents: 0,
    tileEvents: 0,
    errorEvents: 0,
  };
  const startedAt = now();
  let settled = false;
  let hardTimer = 0;
  let graceTimer = 0;
  let resolveFn!: (report: BasemapReadyReport) => void;
  let rejectFn!: (err: Error) => void;

  const promise = new Promise<BasemapReadyReport>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  const cleanup = () => {
    try {
      map.off('data', onData);
      map.off('sourcedata', onSourceData);
      map.off('error', onError);
      map.off('idle', onIdle);
    } catch {
      /* map may already be removed */
    }
    clearTimeout(hardTimer);
    clearTimeout(graceTimer);
    opts.signal.removeEventListener('abort', onAbort);
  };

  const finish = (err?: Error, report?: BasemapReadyReport) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (err) rejectFn(err);
    else resolveFn(report as BasemapReadyReport);
  };

  const failureReason = () => {
    if (stats.errors > 0) {
      return stats.lastError
        ? `底图瓦片加载失败（${stats.errors} 个错误）：${stats.lastError}`
        : `底图瓦片加载失败（${stats.errors} 个错误）`;
    }
    if (stats.loadedTiles === 0) {
      return `导出视口未加载到任何底图瓦片（sourceIds: ${Array.from(sourceIds).join(', ') || '无'}）`;
    }
    return '底图在当前导出视口未就绪';
  };

  const report = (): BasemapReadyReport => ({
    loadedTiles: stats.loadedTiles,
    errors: stats.errors,
    lastError: stats.lastError,
    sourceLoadedEvents: stats.sourceLoadedEvents,
    idleEvents: stats.idleEvents,
    elapsedMs: Math.round(now() - startedAt),
    hadErrors: stats.errors > 0,
  });

  const isReady = () => stats.loadedTiles > 0 && stats.errors === 0;

  const onData = (e: any) => {
    if (!e || e.dataType !== 'source') return;
    if (!e.sourceId || !sourceIds.has(e.sourceId)) return;
    if (e.tile) {
      stats.loadedTiles += 1;
      stats.tileEvents += 1;
      return;
    }
    if (e.isSourceLoaded === true) stats.sourceLoadedEvents += 1;
  };

  const onSourceData = (e: any) => {
    if (!e || !e.sourceId || !sourceIds.has(e.sourceId)) return;
    if (e.isSourceLoaded === true && !e.tile) stats.sourceLoadedEvents += 1;
  };

  const onError = (e: any) => {
    const sid = e?.sourceId || e?.source?.id;
    if (!sid || !sourceIds.has(sid)) return;
    stats.errors += 1;
    stats.errorEvents += 1;
    stats.lastError = e?.error?.message ? String(e.error.message) : '底图瓦片加载失败';
  };

  const evaluateAfterIdle = () => {
    graceTimer = 0;
    if (settled) return;
    if (isReady()) finish(undefined, report());
    else finish(new MapSyncTimeoutError('BASEMAP_UNAVAILABLE', failureReason()));
  };

  const onIdle = () => {
    if (settled) return;
    stats.idleEvents += 1;
    if (isReady()) {
      finish(undefined, report());
      return;
    }
    // No tile yet or a tile error: allow a short grace period for late tiles / late idle.
    clearTimeout(graceTimer);
    graceTimer = setTimeout(evaluateAfterIdle, idleGraceMs);
  };

  const onAbort = () => finish(new MapSyncAbortedError());

  map.on('data', onData);
  map.on('sourcedata', onSourceData);
  map.on('error', onError);
  map.on('idle', onIdle);
  opts.signal.addEventListener('abort', onAbort, { once: true });
  if (isAborted(opts.signal)) {
    finish(new MapSyncAbortedError());
  } else {
    hardTimer = setTimeout(() => {
      if (settled) return;
      finish(
        new MapSyncTimeoutError(
          'BASEMAP_UNAVAILABLE',
          `底图在 ${Math.round(timeoutMs / 1000)} 秒内未就绪（已加载 ${stats.loadedTiles} 个瓦片，错误 ${stats.errors}）${stats.lastError ? `：${stats.lastError}` : ''}`,
        ),
      );
    }, timeoutMs);
  }

  return {
    promise,
    stats,
    dispose: () => {
      if (settled) return;
      finish(new MapSyncAbortedError('basemap watch disposed'));
    },
  };
}

// ---------------------------------------------------------------------------
// Track source completion wait
// ---------------------------------------------------------------------------

interface SourceCompletionWait {
  promise: Promise<'loaded' | 'timeout'>;
  dispose: () => void;
}

/**
 * Attach listeners BEFORE `updateTrackLayersOnMap` so the completion events cannot be missed.
 * Resolves `loaded` when every changed source reported a `sourcedata`/`data` event with
 * `isSourceLoaded === true`; resolves `timeout` after the soft timeout so the caller can fall
 * back conservatively (wait for `idle`) instead of failing immediately on a missed event.
 * Rejects with MapSyncAbortedError when the export is aborted.
 */
function createSourceCompletionWait(
  map: any,
  sourceIds: readonly string[],
  softTimeoutMs: number,
  signal: AbortSignal,
): SourceCompletionWait {
  const pending = new Set(sourceIds);
  let settled = false;
  let timer = 0;
  let resolveFn!: (outcome: 'loaded' | 'timeout') => void;
  let rejectFn!: (err: Error) => void;
  const promise = new Promise<'loaded' | 'timeout'>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  const cleanup = () => {
    try {
      map.off('sourcedata', onData);
      map.off('data', onData);
    } catch {
      /* ignore */
    }
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  };
  const finish = (outcome: 'loaded' | 'timeout') => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveFn(outcome);
  };
  const fail = (err: Error) => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectFn(err);
  };
  const onData = (e: any) => {
    if (!e || !e.sourceId || !pending.has(e.sourceId)) return;
    if (e.isSourceLoaded !== true) return;
    pending.delete(e.sourceId);
    if (!pending.size) finish('loaded');
  };
  const onAbort = () => fail(new MapSyncAbortedError());

  timer = setTimeout(() => finish('timeout'), softTimeoutMs);
  map.on('sourcedata', onData);
  map.on('data', onData);
  signal.addEventListener('abort', onAbort, { once: true });
  if (isAborted(signal)) onAbort();

  return {
    promise,
    dispose: () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveFn('timeout');
    },
  };
}

// ---------------------------------------------------------------------------
// Per-frame map sync controller
// ---------------------------------------------------------------------------

export interface MapSyncStats {
  syncCalls: number;
  sourceUpdates: number;
  sourceWaits: number;
  sourceEventFallbacks: number;
  renderWaits: number;
  frameReuse: number;
  cameraUpdates: number;
  cameraWaits: number;
  cameraSkips: number;
  historySetDataCount: number;
  contextSetDataCount: number;
  progressSetDataCount: number;
  pointSetDataCount: number;
  currentSetDataCount: number;
  historyFeatureCount: number;
  currentFeatureCount: number;
  contextFeatureCount: number;
  progressFeatureCount: number;
  pointFeatureCount: number;
  lastSyncMs: number;
  totalSyncMs: number;
  sceneChecks: number;
  labelChecks: number;
  cameraViewportWaits: number;
  glyphFailures: number;
  basemapErrors: number;
  filterApplyCount: number;
  finalFrameChecks: number;
}

export interface MapSyncOptions {
  map: any;
  width: number;
  height: number;
  displayCrs: string;
  convertedLookup: Map<string, number[]> | null;
  signal: AbortSignal;
  sourceWaitSoftTimeoutMs?: number;
  sourceFallbackTimeoutMs?: number;
  renderTimeoutMs?: number;
  cameraSyncTimeoutMs?: number;
  /** Basemap source ids for viewport readiness after camera changes (export runner passes this). */
  basemapSourceIds?: readonly string[];
  /** Timeout for lightweight viewport basemap sync. */
  viewportBasemapTimeoutMs?: number;
}

export interface MapSyncResult {
  /** True when the map was updated and rendered; false when the cached frame was reused. */
  updated: boolean;
  reused: boolean;
  historySetData: boolean;
  contextSetData: boolean;
  progressSetData: boolean;
  pointSetData: boolean;
  currentSetData: boolean;
  cameraUpdated: boolean;
}

export interface FullSceneSyncOptions {
  key: SceneKey;
  basemapSourceIds: readonly string[];
  hasLabelLayers: boolean;
  labelsRequired: boolean;
  routeDisplayPoints: ReadonlyArray<readonly [number, number]>;
  onReadiness?: (report: ReadinessReport) => void;
}

export interface MapSyncCallOptions {
  /** Called after source/camera application but before the frame's render is requested. */
  beforeRender?: () => boolean | void;
  /** Force a render even when sources and camera are unchanged (e.g. label filter update). */
  forceRender?: boolean;
  /**
   * Full scene barrier with basemap + rendered label verification (new scene, first frame,
   * segment change, large zoom / leaving viewport). Runs before new track data is committed.
   */
  fullScene?: FullSceneSyncOptions;
}

export interface MapSyncController {
  readonly state: TrackLayerUpdateState;
  readonly stats: MapSyncStats;
  /** Latest readiness report from a full scene barrier (or null). */
  readonly lastReadiness: ReadinessReport | null;
  /** Latest map frame (copied after every successful map sync) for compositing. */
  readonly frameCanvas: HTMLCanvasElement;
  /** Copy the current WebGL canvas into the cached frame canvas (after extra final renders). */
  copyFrame(): void;
  /**
   * Bring the map to the RenderState `rs`:
   *  - no changed source and no camera change -> reuse the cached map frame (no wait);
   *  - changed sources -> wait for their completion events (soft timeout -> conservative `idle`
   *    fallback), then `triggerRepaint()` and wait for the following `render` event;
   *  - changed camera -> `jumpTo` the shared planner target and wait for the camera to apply
   *    (30 s cap, CAMERA_SYNC_TIMEOUT);
   *  - finally copy the map canvas into the cached frame canvas.
   */
  sync(
    rs: RenderState,
    camera?: CameraState | null,
    opts?: MapSyncCallOptions,
  ): Promise<MapSyncResult>;
}

interface CameraSnapshot {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
}

function cameraChanged(prev: CameraSnapshot | null, next: CameraState): boolean {
  if (!prev) return true;
  return (
    Math.abs(prev.center[0] - next.center[0]) > 1e-7 ||
    Math.abs(prev.center[1] - next.center[1]) > 1e-7 ||
    Math.abs(prev.zoom - next.zoom) > 1e-5 ||
    Math.abs(prev.bearing - next.bearing) > 1e-5 ||
    Math.abs(prev.pitch - next.pitch) > 1e-5
  );
}

function cameraAtTarget(map: any, target: CameraState): boolean {
  try {
    const c = map.getCenter?.();
    const zoom = Number(map.getZoom?.());
    if (!c || !Number.isFinite(zoom)) return false;
    return (
      Math.abs(c.lng - target.center[0]) <= 1e-5 &&
      Math.abs(c.lat - target.center[1]) <= 1e-5 &&
      Math.abs(zoom - target.zoom) <= 1e-4
    );
  } catch {
    return false;
  }
}

/**
 * Wait until the camera jump is applied. `jumpTo` is specified to be synchronous, but we also
 * listen for `moveend` and poll the camera transform so a missing/synthetic event cannot leave
 * the export waiting for the full timeout. Bounded by CAMERA_SYNC_TIMEOUT_MS and the abort signal.
 */
function waitForCameraApplied(
  map: any,
  target: CameraState,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (isAborted(signal)) {
      reject(new MapSyncAbortedError());
      return;
    }
    let settled = false;
    let pollTimer = 0;
    let timeoutTimer = 0;
    const cleanup = () => {
      try {
        map.off?.('moveend', onMoveEnd);
      } catch {
        /* ignore */
      }
      clearTimeout(pollTimer);
      clearTimeout(timeoutTimer);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const onMoveEnd = () => {
      if (cameraAtTarget(map, target)) finish();
    };
    const onAbort = () => finish(new MapSyncAbortedError());
    const poll = () => {
      if (settled) return;
      if (cameraAtTarget(map, target)) {
        finish();
        return;
      }
      pollTimer = setTimeout(poll, 4);
    };
    map.on?.('moveend', onMoveEnd);
    signal.addEventListener('abort', onAbort, { once: true });
    timeoutTimer = setTimeout(
      () =>
        finish(
          new MapSyncTimeoutError(
            'CAMERA_SYNC_TIMEOUT',
            `相机同步超时（${Math.round(timeoutMs / 1000)} 秒内未应用到目标视角）`,
          ),
        ),
      timeoutMs,
    );
    pollTimer = setTimeout(poll, 0);
  });
}

export function createMapSyncController(opts: MapSyncOptions): MapSyncController {
  const { map, width, height, signal } = opts;
  const sourceWaitSoftTimeoutMs = opts.sourceWaitSoftTimeoutMs ?? SOURCE_WAIT_SOFT_TIMEOUT_MS;
  const sourceFallbackTimeoutMs = opts.sourceFallbackTimeoutMs ?? SOURCE_FALLBACK_IDLE_TIMEOUT_MS;
  const renderTimeoutMs = opts.renderTimeoutMs ?? RENDER_TIMEOUT_MS;
  const cameraSyncTimeoutMs = opts.cameraSyncTimeoutMs ?? CAMERA_SYNC_TIMEOUT_MS;
  const viewportBasemapTimeoutMs = opts.viewportBasemapTimeoutMs ?? 15_000;

  const state = createTrackLayerUpdateState();
  const stats: MapSyncStats = {
    syncCalls: 0,
    sourceUpdates: 0,
    sourceWaits: 0,
    sourceEventFallbacks: 0,
    renderWaits: 0,
    frameReuse: 0,
    cameraUpdates: 0,
    cameraWaits: 0,
    cameraSkips: 0,
    historySetDataCount: 0,
    contextSetDataCount: 0,
    progressSetDataCount: 0,
    pointSetDataCount: 0,
    currentSetDataCount: 0,
    historyFeatureCount: 0,
    currentFeatureCount: 0,
    contextFeatureCount: 0,
    progressFeatureCount: 0,
    pointFeatureCount: 0,
    lastSyncMs: 0,
    totalSyncMs: 0,
    sceneChecks: 0,
    labelChecks: 0,
    cameraViewportWaits: 0,
    glyphFailures: 0,
    basemapErrors: 0,
    filterApplyCount: 0,
    finalFrameChecks: 0,
  };
  let lastCamera: CameraSnapshot | null = null;
  let lastReadiness: ReadinessReport | null = null;

  const frameCanvas = document.createElement('canvas');
  frameCanvas.width = width;
  frameCanvas.height = height;
  const frameCtx = frameCanvas.getContext('2d', { alpha: false });
  if (!frameCtx) throw new Error('2D context unavailable for export map frame cache');

  const layerOpts = {
    displayCrs: opts.displayCrs,
    convertedLookup: opts.convertedLookup,
    lineScale: 1,
  };

  const copyMapCanvas = () => {
    const mapCanvas = map.getCanvas();
    frameCtx.save();
    // Opaque background first so the cached frame never carries stale pixels or transparency.
    frameCtx.fillStyle = MAP_BACKGROUND_COLOR;
    frameCtx.fillRect(0, 0, width, height);
    frameCtx.drawImage(mapCanvas, 0, 0, width, height);
    frameCtx.restore();
  };

  async function sync(
    rs: RenderState,
    camera?: CameraState | null,
    callOpts: MapSyncCallOptions = {},
  ): Promise<MapSyncResult> {
    stats.syncCalls += 1;
    const startedAt = now();
    if (isAborted(signal)) throw new MapSyncAbortedError();

    // Support legacy test/render-state objects that only carry currentVersion.
    const progressVersion =
      (rs as any).currentProgressVersion ?? rs.currentVersion;
    const contextVersion =
      (rs as any).currentContextVersion ?? `${progressVersion}|ctx`;
    const pointVersion =
      (rs as any).currentPointVersion ?? `${progressVersion}|pt`;
    const historyVersion = rs.historyVersion;

    // Decide which sources this frame will change BEFORE calling updateTrackLayersOnMap.
    const changedSources: string[] = [];
    if (state.historyVersion !== historyVersion) changedSources.push(SOURCE_IDS.history);
    if (state.contextVersion !== contextVersion) changedSources.push(SOURCE_IDS.currentContext);
    if (state.progressVersion !== progressVersion) changedSources.push(SOURCE_IDS.currentProgress);
    if (state.pointVersion !== pointVersion) changedSources.push(SOURCE_IDS.currentPoint);
    const nextCamera: CameraState | null = camera || null;
    const cameraUpdate = !!nextCamera && cameraChanged(lastCamera, nextCamera);

    const fullScene = callOpts.fullScene;
    if (!changedSources.length && !cameraUpdate && !callOpts.forceRender && !fullScene) {
      // No source changes: the previously cached map frame is still valid for this RenderState.
      stats.frameReuse += 1;
      if (nextCamera) stats.cameraSkips += 1;
      return {
        updated: false,
        reused: true,
        historySetData: false,
        contextSetData: false,
        progressSetData: false,
        pointSetData: false,
        currentSetData: false,
        cameraUpdated: false,
      };
    }

    let sceneCameraHandled = false;
    if (fullScene) {
      // Full barrier BEFORE committing new track data: prepare camera/basemap/labels on the
      // main export map. Old route sources stay untouched until this succeeds.
      stats.sceneChecks += 1;
      stats.labelChecks += 1;
      const sceneCamera =
        nextCamera ||
        ({
          center: [0, 0],
          zoom: 0,
          bearing: 0,
          pitch: 0,
          phase: 'local',
        } as unknown as CameraState);
      try {
        const report = await prepareSceneReadiness({
          map,
          key: fullScene.key,
          camera: sceneCamera,
          basemapSourceIds: fullScene.basemapSourceIds,
          hasLabelLayers: fullScene.hasLabelLayers,
          labelsRequired: fullScene.labelsRequired,
          routeDisplayPoints: fullScene.routeDisplayPoints,
          signal,
        });
        lastReadiness = report;
        stats.filterApplyCount += report.filterApplyCount;
        if (report.labels === 'failed') {
          if (report.errorStage === 'glyph' || report.glyphFailure) {
            stats.glyphFailures += 1;
            throw new MapSyncTimeoutError(
              'GLYPH_FAILURE',
              `地名中文字形加载失败（场景 ${fullScene.key.sceneId}）：${report.glyphFailure || 'glyph load failed'}`,
            );
          }
          throw new MapSyncTimeoutError(
            'LABELS_FAILED',
            `当前视口地名标签不可见（场景 ${fullScene.key.sceneId}）：候选 ${report.labelCandidates}，可见 0`,
          );
        }
        if (report.glyphFailure) {
          stats.glyphFailures += 1;
          throw new MapSyncTimeoutError(
            'GLYPH_FAILURE',
            `地名中文字形加载失败（场景 ${fullScene.key.sceneId}）：${report.glyphFailure}`,
          );
        }
        fullScene.onReadiness?.(report);
        sceneCameraHandled = true;
        if (nextCamera) {
          stats.cameraUpdates += 1;
          stats.cameraWaits += 1;
          lastCamera = {
            center: [nextCamera.center[0], nextCamera.center[1]],
            zoom: nextCamera.zoom,
            bearing: nextCamera.bearing,
            pitch: nextCamera.pitch,
          };
        }
      } catch (err) {
        if (err instanceof SceneReadinessAbortedError) throw new MapSyncAbortedError();
        if (err instanceof SceneReadinessTimeoutError) {
          if (err.stage === 'glyph') stats.glyphFailures += 1;
          throw new MapSyncTimeoutError(err.code, err.message);
        }
        if (err instanceof MapSyncTimeoutError || err instanceof MapSyncAbortedError) throw err;
        throw toError(err);
      }
    }

    let engineResult: TrackLayerUpdateResult | null = null;
    let completionWait: SourceCompletionWait | null = null;
    if (changedSources.length) {
      // Attach completion listeners first, then commit the new GeoJSON data.
      completionWait = createSourceCompletionWait(
        map,
        changedSources,
        sourceWaitSoftTimeoutMs,
        signal,
      );
      try {
        engineResult = updateTrackLayersOnMap(map, rs, layerOpts, state);
      } catch (err) {
        completionWait.dispose();
        throw toError(err);
      }
      stats.sourceWaits += 1;
      stats.sourceUpdates +=
        (engineResult.historySetData ? 1 : 0) +
        (engineResult.contextSetData ? 1 : 0) +
        (engineResult.progressSetData ? 1 : 0) +
        (engineResult.pointSetData ? 1 : 0);
      stats.historySetDataCount = engineResult.historySetDataCount;
      stats.contextSetDataCount = engineResult.contextSetDataCount;
      stats.progressSetDataCount = engineResult.progressSetDataCount;
      stats.pointSetDataCount = engineResult.pointSetDataCount;
      stats.currentSetDataCount = engineResult.currentSetDataCount;
      stats.historyFeatureCount = engineResult.historyFeatureCount;
      stats.contextFeatureCount = engineResult.contextFeatureCount;
      stats.progressFeatureCount = engineResult.progressFeatureCount;
      stats.pointFeatureCount = engineResult.pointFeatureCount;
      stats.currentFeatureCount = engineResult.currentFeatureCount;
    }

    // Camera jump: wait for the camera to apply (30 s cap) and, when a basemap source list is
    // provided, verify the new viewport's basemap tiles/glyphs before copying the frame.
    if (cameraUpdate && nextCamera && !sceneCameraHandled) {
      stats.cameraUpdates += 1;
      stats.cameraWaits += 1;
      const basemapIds = opts.basemapSourceIds || [];
      let viewportWatcher: ReturnType<typeof createViewportBasemapWatcher> | null = null;
      if (basemapIds.length) {
        viewportWatcher = createViewportBasemapWatcher(map, {
          sourceIds: basemapIds,
          signal,
          timeoutMs: viewportBasemapTimeoutMs,
        });
      }
      const cameraWait = waitForCameraApplied(map, nextCamera, cameraSyncTimeoutMs, signal);
      try {
        map.jumpTo({
          center: nextCamera.center,
          zoom: nextCamera.zoom,
          bearing: nextCamera.bearing,
          pitch: nextCamera.pitch,
        });
      } catch (err) {
        completionWait?.dispose();
        viewportWatcher?.dispose();
        await cameraWait.catch(() => undefined);
        throw toError(err);
      }
      try {
        await cameraWait;
      } catch (err) {
        completionWait?.dispose();
        viewportWatcher?.dispose();
        throw err;
      }
      if (viewportWatcher) {
        stats.cameraViewportWaits += 1;
        try {
          const report = await viewportWatcher.wait();
          if (report.glyphFailure) {
            stats.glyphFailures += 1;
            throw new MapSyncTimeoutError(
              'GLYPH_FAILURE',
              `地名中文字形加载失败：${report.glyphFailure}`,
            );
          }
        } catch (err) {
          if (err instanceof SceneReadinessAbortedError) throw new MapSyncAbortedError();
          if (err instanceof SceneReadinessTimeoutError) {
            if (err.code === 'BASEMAP_UNAVAILABLE') stats.basemapErrors += 1;
            throw new MapSyncTimeoutError(err.code, err.message);
          }
          throw err;
        }
      }
      lastCamera = {
        center: [nextCamera.center[0], nextCamera.center[1]],
        zoom: nextCamera.zoom,
        bearing: nextCamera.bearing,
        pitch: nextCamera.pitch,
      };
    }

    if (completionWait) {
      let outcome: 'loaded' | 'timeout';
      try {
        outcome = await completionWait.promise;
      } catch (err) {
        throw toError(err);
      }

      if (outcome === 'timeout') {
        // Conservative fallback when source events are unreliable: `idle` only fires once every
        // source cache is loaded and a frame has been painted, so it cannot leave the map stale.
        stats.sourceEventFallbacks += 1;
        await waitForMapEvent(map, {
          eventName: 'idle',
          timeoutMs: sourceFallbackTimeoutMs,
          timeoutCode: 'MAP_SYNC_TIMEOUT',
          timeoutMessage: `轨迹数据源同步超时（${sourceFallbackTimeoutMs}ms 内未收到完成事件）`,
          signal,
        });
      }
    }

    // Optional pre-render hook (real-vector landmark filter updates); it never adds a wait.
    if (callOpts.beforeRender) {
      try {
        callOpts.beforeRender();
      } catch {
        /* label selection is best-effort and must not abort an export frame */
      }
    }

    // Force (at least) one more paint and wait for the following `render` event so the copied
    // canvas is guaranteed to contain the freshly applied source data.
    try {
      await new Promise<void>((resolve, reject) => {
        if (isAborted(signal)) {
          reject(new MapSyncAbortedError());
          return;
        }
        let settled = false;
        let timer = 0;
        const cleanup = () => {
          try {
            map.off('render', onRender);
          } catch {
            /* ignore */
          }
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
        };
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) reject(err);
          else resolve();
        };
        const onRender = () => finish();
        const onAbort = () => finish(new MapSyncAbortedError());
        timer = setTimeout(
          () => finish(new MapSyncTimeoutError('MAP_RENDER_TIMEOUT', `地图渲染超时（${renderTimeoutMs}ms）`)),
          renderTimeoutMs,
        );
        map.on('render', onRender);
        signal.addEventListener('abort', onAbort, { once: true });
        stats.renderWaits += 1;
        try {
          map.triggerRepaint();
        } catch (err) {
          finish(toError(err));
        }
      });
    } catch (err) {
      throw toError(err);
    }

    copyMapCanvas();
    const elapsed = Math.round(now() - startedAt);
    stats.lastSyncMs = elapsed;
    stats.totalSyncMs += elapsed;
    return {
      updated: true,
      reused: false,
      historySetData: engineResult?.historySetData ?? false,
      contextSetData: engineResult?.contextSetData ?? false,
      progressSetData: engineResult?.progressSetData ?? false,
      pointSetData: engineResult?.pointSetData ?? false,
      currentSetData: engineResult?.currentSetData ?? false,
      cameraUpdated: cameraUpdate,
    };
  }

  return {
    state,
    stats,
    frameCanvas,
    copyFrame: copyMapCanvas,
    sync,
    get lastReadiness() {
      return lastReadiness;
    },
  };
}

// ---------------------------------------------------------------------------
// True final frame verification (public rendered-feature check, no private fields)
// ---------------------------------------------------------------------------

export interface FinalFrameCheckResult {
  ok: boolean;
  attempts: number;
  historyFeatures: number;
  currentContextFeatures: number;
  currentProgressFeatures: number;
  currentPointFeatures: number;
}

/**
 * Verify via queryRenderedFeatures that the final frame really shows only the completed history
 * (no current context / progress / point) before copying it for encoding. Waits for additional
 * `render` events instead of using a fixed sleep. Maps without queryRenderedFeatures (unit
 * fakes) pass immediately.
 */
export async function waitForTrueFinalFrame(
  map: any,
  rs: RenderState,
  signal: AbortSignal,
  timeoutMs = 2_500,
): Promise<FinalFrameCheckResult> {
  if (typeof map?.queryRenderedFeatures !== 'function') {
    return {
      ok: true,
      attempts: 0,
      historyFeatures: 0,
      currentContextFeatures: 0,
      currentProgressFeatures: 0,
      currentPointFeatures: 0,
    };
  }
  const expectHistory = rs.historySegments.length > 0;
  const expectNoCurrent =
    rs.currentProgressPoint == null &&
    rs.currentActivityFullSegments.length === 0 &&
    rs.currentProgressSegments.length === 0;
  const started = now();
  let attempts = 0;
  let last: FinalFrameCheckResult = {
    ok: false,
    attempts: 0,
    historyFeatures: 0,
    currentContextFeatures: 0,
    currentProgressFeatures: 0,
    currentPointFeatures: 0,
  };
  while (now() - started <= timeoutMs) {
    if (isAborted(signal)) throw new MapSyncAbortedError();
    attempts += 1;
    let renderSeen = false;
    const renderPromise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        try {
          map.off?.('render', onRender);
        } catch {
          /* ignore */
        }
        clearTimeout(timer);
        resolve();
      };
      const onRender = () => finish();
      const timer = setTimeout(finish, 120);
      try {
        map.on?.('render', onRender);
      } catch {
        finish();
        return;
      }
      signal.addEventListener('abort', () => finish(), { once: true });
    });
    try {
      map.triggerRepaint?.();
    } catch {
      /* ignore */
    }
    await renderPromise;
    renderSeen = true;
    void renderSeen;
    const count = (layers: string[]): number => {
      try {
        return (map.queryRenderedFeatures?.({ layers }) || []).length;
      } catch {
        return 0;
      }
    };
    const historyFeatures = count([LAYER_IDS.history]);
    const currentContextFeatures = count([LAYER_IDS.currentContext]);
    const currentProgressFeatures = count([LAYER_IDS.currentProgress]);
    const currentPointFeatures = count([LAYER_IDS.currentPoint, LAYER_IDS.currentPointCore]);
    const historyOk = !expectHistory || historyFeatures > 0;
    const currentOk =
      !expectNoCurrent || (currentContextFeatures === 0 && currentProgressFeatures === 0 && currentPointFeatures === 0);
    last = {
      ok: historyOk && currentOk,
      attempts,
      historyFeatures,
      currentContextFeatures,
      currentProgressFeatures,
      currentPointFeatures,
    };
    if (last.ok) return last;
    // Let MapLibre's worker commit the source removal before the next render check.
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
  if (isAborted(signal)) throw new MapSyncAbortedError();
  throw new MapSyncTimeoutError(
    'FINAL_FRAME_SYNC_TIMEOUT',
    `真实末帧同步超时：history=${last.historyFeatures}, context=${last.currentContextFeatures}, progress=${last.currentProgressFeatures}, point=${last.currentPointFeatures}`,
  );
}
