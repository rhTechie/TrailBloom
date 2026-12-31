// Bounded scene readiness checks on the real MapLibre 4.7.1 public API.
//
// No private sourceCaches / _tiles / _loaded / serialize().data is used. Readiness requires:
//  - camera applied to the exact target transform;
//  - basemap sources loaded, tiles settled, zero basemap errors in the new viewport;
//  - glyph errors detected separately (never disguised as "no labels in this area");
//  - after resources are ready, landmark candidates are selected, filters applied once per
//    stable signature, layout/render settles, and queryRenderedFeatures confirms what is
//    actually visible. Empty candidates are only `empty_verified` after resources loaded.
import type { CameraState } from './cameraPlanner';
import {
  applyNearbyLandmarks,
  enableVariableAnchorForRetry,
  hideRoadLabelsForRetry,
  inspectRenderedLandmarks,
  landmarkTier,
} from './landmarkLayers';

export type ScenePhase =
  | 'paused'
  | 'preparing'
  | 'transition'
  | 'drawing'
  | 'buffering'
  | 'completed'
  | 'failed';

export interface SceneKey {
  snapshotVersion: string;
  sceneId: string;
  viewportVersion: number;
  styleVersion: string;
  displayCrs: 'WGS84' | 'GCJ02';
}

export interface ReadinessReport {
  key: SceneKey;
  cameraApplied: boolean;
  basemapReady: boolean;
  labels: 'ready' | 'empty_verified' | 'failed';
  sourceVersions: Record<string, string>;
  renderedLabels: string[];
  prepareElapsedMs: number;
  errorStage?: string;
  /** Additional diagnostics for manifests / weak-network logs. */
  visibleLabelNames: string[];
  labelCandidates: number;
  labelSelected: number;
  labelSuppressed: number;
  glyphFailure: string | null;
  filterApplyCount: number;
  filterUpdates: number;
  labelRetries: number;
  basemapRetries: number;
  tileEvents: number;
  idleEvents: number;
}

export const PREPARE_TIMEOUT_MS = 15_000;
export const CAMERA_APPLY_TIMEOUT_MS = 4_000;
export const LABEL_SETTLE_TIMEOUT_MS = 2_500;
export const LABEL_SETTLE_GRACE_MS = 90;
export const BASEMAP_ERROR_RETRY_DELAY_MS = 160;
export const GLYPH_RETRY_DELAY_MS = 160;

export class SceneReadinessAbortedError extends Error {
  constructor(message = 'scene preparation aborted') {
    super(message);
    this.name = 'SceneReadinessAbortedError';
  }
}

export class SceneReadinessTimeoutError extends Error {
  code: string;
  stage: string;
  constructor(code: string, stage: string, message: string) {
    super(message);
    this.name = 'SceneReadinessTimeoutError';
    this.code = code;
    this.stage = stage;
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

function abortError(): SceneReadinessAbortedError {
  return new SceneReadinessAbortedError();
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (isAborted(signal)) {
      reject(abortError());
      return;
    }
    let timer = 0;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Detect a glyph/font request failure from a MapLibre error event. */
export function detectGlyphFailure(e: any): string | null {
  if (!e) return null;
  const msg = String(
    e?.error?.message ?? e?.message ?? e?.error ?? '',
  );
  const url = String(e?.error?.url ?? e?.url ?? '');
  if (/glyph/i.test(msg) || /font/i.test(msg) || /glyph/i.test(url)) return msg || url || 'glyph load failed';
  if (/\/fonts?\//i.test(msg) || /\/fonts?\//i.test(url)) return msg || url || 'glyph load failed';
  // MapLibre style glyph errors often carry a url containing /fonts/<stack>/ and .pbf
  if (/\.pbf/i.test(msg) && /\/(fonts?|fontstack)\//i.test(msg)) return msg;
  return null;
}

function centerZoomMatches(map: any, target: CameraState): boolean {
  try {
    const c = map.getCenter?.();
    const zoom = Number(map.getZoom?.());
    if (!c || !Number.isFinite(zoom)) return false;
    const lonDiff = Math.abs((((c.lng - target.center[0] + 540) % 360) + 360) % 360 - 180);
    return (
      lonDiff <= 1e-4 &&
      Math.abs(c.lat - target.center[1]) <= 1e-4 &&
      Math.abs(zoom - target.zoom) <= 1e-3
    );
  } catch {
    return false;
  }
}

export interface SceneReadinessOptions {
  map: any;
  key: SceneKey;
  camera: CameraState;
  /** Basemap vector/raster source ids whose tiles must be ready for this viewport. */
  basemapSourceIds: readonly string[];
  /** Whether the style actually declares vector symbol label layers. */
  hasLabelLayers: boolean;
  /** Whether labels are required for readiness (vector style with glyphs). */
  labelsRequired?: boolean;
  /** Active route in display coordinates for landmark proximity. */
  routeDisplayPoints: ReadonlyArray<readonly [number, number]>;
  signal: AbortSignal;
  /** Max single preparation duration; defaults to 15 s. */
  timeoutMs?: number;
  /** Label render settle grace after a render event. */
  labelGraceMs?: number;
  /** Optional override of glyph/label error text from earlier initialization. */
  initialGlyphFailure?: string | null;
}

interface EventCounters {
  basemapErrors: number;
  lastBasemapError: string | null;
  glyphFailure: string | null;
  idleEvents: number;
  renderEvents: number;
  tileEvents: number;
  sourceLoaded: Set<string>;
}

function sourceIsLoaded(map: any, sourceId: string, counters: EventCounters): boolean {
  try {
    if (typeof map.isSourceLoaded === 'function') return !!map.isSourceLoaded(sourceId);
  } catch {
    /* fall through to event-derived state */
  }
  return counters.sourceLoaded.has(sourceId);
}

function tilesLoadedNow(map: any, counters: EventCounters): boolean {
  try {
    if (typeof map.areTilesLoaded === 'function') return !!map.areTilesLoaded();
  } catch {
    /* fall through */
  }
  return counters.tileEvents > 0 || counters.idleEvents > 0;
}

async function waitForCameraApplied(
  map: any,
  camera: CameraState,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  const started = now();
  for (;;) {
    if (isAborted(signal)) throw abortError();
    if (centerZoomMatches(map, camera)) return;
    if (now() - started > timeoutMs) {
      throw new SceneReadinessTimeoutError(
        'CAMERA_APPLY_TIMEOUT',
        'camera',
        `相机在 ${timeoutMs}ms 内未应用到目标视角`,
      );
    }
    await sleepAbortable(16, signal);
  }
}

/**
 * Prepare and verify the active scene on the display/recording map instance.
 * Installs listeners before camera application, checks current state first for warm caches,
 * retries one transient basemap/glyph failure, then verifies real rendered labels.
 */
export async function prepareSceneReadiness(opts: SceneReadinessOptions): Promise<ReadinessReport> {
  const map = opts.map;
  const signal = opts.signal;
  const timeoutMs = opts.timeoutMs ?? PREPARE_TIMEOUT_MS;
  const labelGraceMs = opts.labelGraceMs ?? LABEL_SETTLE_GRACE_MS;
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  const basemapIds = Array.from(new Set(opts.basemapSourceIds || []));
  const labelsRequired = opts.labelsRequired ?? opts.hasLabelLayers;
  let basemapRetries = 0;
  let labelRetries = 0;
  let filterApplyCount = 0;
  let filterUpdates = 0;
  let labelCandidates = 0;
  let labelSelected = 0;
  let renderedLabels: string[] = [];
  let labels: string = 'failed';
  let glyphFailure: string | null = opts.initialGlyphFailure || null;
  let errorStage: string | undefined;
  let basemapReady = false;
  let cameraApplied = false;
  let counters: EventCounters = {
    basemapErrors: 0,
    lastBasemapError: null,
    glyphFailure: null,
    idleEvents: 0,
    renderEvents: 0,
    tileEvents: 0,
    sourceLoaded: new Set(),
  };
  const basemapSet = new Set(basemapIds);

  const onData = (e: any) => {
    if (!e) return;
    const sid = e.sourceId;
    if (!sid || !basemapSet.has(sid)) return;
    if (e.tile) counters.tileEvents += 1;
    if (e.isSourceLoaded === true) counters.sourceLoaded.add(sid);
  };
  const onSourceData = (e: any) => {
    if (!e || !e.sourceId || !basemapSet.has(e.sourceId)) return;
    if (e.isSourceLoaded === true) counters.sourceLoaded.add(e.sourceId);
  };
  const onRender = () => {
    counters.renderEvents += 1;
  };
  const onIdle = () => {
    counters.idleEvents += 1;
  };
  const onError = (e: any) => {
    const sid = e?.sourceId || e?.source?.id;
    const glyph = detectGlyphFailure(e);
    if (glyph) {
      counters.glyphFailure = glyph;
      return;
    }
    if (sid && basemapSet.has(sid)) {
      counters.basemapErrors += 1;
      counters.lastBasemapError = e?.error?.message ? String(e.error.message) : '底图瓦片加载失败';
    }
  };

  const attach = () => {
    map.on?.('data', onData);
    map.on?.('sourcedata', onSourceData);
    map.on?.('render', onRender);
    map.on?.('idle', onIdle);
    map.on?.('error', onError);
  };
  const detach = () => {
    try {
      map.off?.('data', onData);
      map.off?.('sourcedata', onSourceData);
      map.off?.('render', onRender);
      map.off?.('idle', onIdle);
      map.off?.('error', onError);
    } catch {
      /* ignore */
    }
  };

  try {
    if (isAborted(signal)) throw abortError();
    // 1) Install listeners BEFORE changing the viewport, then jump to the target camera.
    attach();
    try {
      if (typeof map.jumpTo === 'function') {
        map.jumpTo({
          center: opts.camera.center,
          zoom: opts.camera.zoom,
          bearing: opts.camera.bearing,
          pitch: opts.camera.pitch,
        });
      }
      if (typeof map.triggerRepaint === 'function') map.triggerRepaint();
    } catch (err: any) {
      throw new SceneReadinessTimeoutError(
        'CAMERA_APPLY_FAILED',
        'camera',
        `应用相机失败：${err?.message || String(err)}`,
      );
    }
    await waitForCameraApplied(map, opts.camera, signal, Math.min(CAMERA_APPLY_TIMEOUT_MS, Math.max(200, deadline - now())));
    cameraApplied = true;

    const checkBasemapState = (): { ready: boolean; reason: string } => {
      if (counters.basemapErrors > 0) {
        return { ready: false, reason: counters.lastBasemapError || '底图瓦片加载失败' };
      }
      if (counters.glyphFailure) {
        return { ready: false, reason: 'glyph' };
      }
      for (const sid of basemapIds) {
        if (!sourceIsLoaded(map, sid, counters)) {
          return { ready: false, reason: `source ${sid} not loaded` };
        }
      }
      if (!tilesLoadedNow(map, counters)) {
        return { ready: false, reason: 'tiles not loaded' };
      }
      if (counters.renderEvents < 1) {
        return { ready: false, reason: 'no render yet' };
      }
      return { ready: true, reason: '' };
    };

    // 2) Wait for basemap resources (events + polling, hot-cache friendly). One transient retry.
    for (;;) {
      if (isAborted(signal)) throw abortError();
      const state = checkBasemapState();
      if (state.ready) {
        basemapReady = true;
        break;
      }
      if (state.reason === 'glyph' && counters.glyphFailure) {
        glyphFailure = counters.glyphFailure;
        // Glyph errors are handled with the one allowed retry below.
        break;
      }
      if (counters.basemapErrors > 0) {
        if (basemapRetries >= 1) {
          throw new SceneReadinessTimeoutError(
            'BASEMAP_UNAVAILABLE',
            'basemap',
            `底图瓦片加载失败（已重试一次）：${counters.lastBasemapError || state.reason}`,
          );
        }
        basemapRetries += 1;
        await sleepAbortable(BASEMAP_ERROR_RETRY_DELAY_MS, signal);
        counters.basemapErrors = 0;
        counters.lastBasemapError = null;
        counters.sourceLoaded.clear();
        counters.tileEvents = 0;
        counters.renderEvents = 0;
        counters.idleEvents = 0;
        try {
          map.triggerRepaint?.();
        } catch {
          /* ignore */
        }
        continue;
      }
      if (now() > deadline) {
        throw new SceneReadinessTimeoutError(
          'PREPARE_TIMEOUT',
          'basemap',
          `地图准备超时（${timeoutMs}ms）：${state.reason}`,
        );
      }
      await sleepAbortable(24, signal);
    }

    // 3) Glyph retry: at most one transient retry for label glyph failures.
    if (!basemapReady && glyphFailure) {
      if (labelRetries < 1) {
        labelRetries += 1;
        await sleepAbortable(GLYPH_RETRY_DELAY_MS, signal);
        counters.glyphFailure = null;
        counters.basemapErrors = 0;
        counters.renderEvents = 0;
        counters.idleEvents = 0;
        try {
          map.triggerRepaint?.();
        } catch {
          /* ignore */
        }
        const retryStart = now();
        for (;;) {
          if (isAborted(signal)) throw abortError();
          if (counters.glyphFailure) {
            glyphFailure = counters.glyphFailure;
            break;
          }
          const state = checkBasemapState();
          // Ignore glyph reason in basemap state during the retry loop.
          if (state.ready || (state.reason !== 'glyph' && counters.basemapErrors === 0 && state.ready)) {
            basemapReady = true;
            glyphFailure = null;
            break;
          }
          if (state.reason === 'glyph') {
            // wait for events/render
          } else if (now() - retryStart > 600) {
            if (
              basemapIds.every((sid) => sourceIsLoaded(map, sid, counters)) &&
              tilesLoadedNow(map, counters) &&
              counters.renderEvents >= 1
            ) {
              basemapReady = true;
              glyphFailure = null;
            }
            break;
          }
          if (now() > deadline) break;
          await sleepAbortable(24, signal);
        }
      }
      if (!basemapReady) {
        labels = 'failed';
        errorStage = 'glyph';
        return finalize();
      }
    }

    if (!basemapReady) {
      throw new SceneReadinessTimeoutError(
        'BASEMAP_UNAVAILABLE',
        'glyph',
        `底图/字形资源未就绪：${glyphFailure || 'unknown'}`,
      );
    }

    // 4) Labels: verify real rendered features after layout settles; at most two collision retries.
    if (!opts.hasLabelLayers || !labelsRequired) {
      if (opts.hasLabelLayers) {
        labels = 'empty_verified';
      } else {
        labels = 'ready';
      }
      renderedLabels = [];
      return finalize();
    }

    const settleLabels = async (): Promise<void> => {
      // Trigger a repaint and wait for the next render AND idle (idle fires only after tile
      // loading, glyph placement and layout settle), with a bounded fallback for fake maps that
      // never emit idle. Never require a new network tile event (hot cache passes on idle).
      counters.renderEvents = 0;
      counters.idleEvents = 0;
      try {
        map.triggerRepaint?.();
      } catch {
        /* ignore */
      }
      const waitStart = now();
      const fallbackMs = Math.max(500, labelGraceMs * 4);
      for (;;) {
        if (isAborted(signal)) throw abortError();
        if (counters.renderEvents >= 1 && counters.idleEvents >= 1) break;
        if (counters.renderEvents >= 1 && now() - waitStart >= fallbackMs) {
          // If any label is already visibly rendered after a render, accept with the grace.
          let visibleNow = 0;
          try {
            visibleNow = inspectRenderedLandmarks(map).visibleNames.length;
          } catch {
            visibleNow = 0;
          }
          if (visibleNow > 0 && now() - waitStart >= labelGraceMs) break;
          if (now() - waitStart >= fallbackMs && now() - waitStart >= labelGraceMs) break;
        }
        if (now() > deadline) break;
        await sleepAbortable(16, signal);
      }
      // Small post-settle grace so queryRenderedFeatures sees the committed symbol placement.
      await sleepAbortable(Math.min(Math.max(labelGraceMs, 30), 120), signal);
    };

    let lastSelected: Array<{ name: string; tier?: string; category?: string; layerId?: string; viewInside?: boolean }> = [];
    const selectOnce = async () => {
      if (isAborted(signal)) throw abortError();
      if (counters.glyphFailure) {
        glyphFailure = counters.glyphFailure;
        return;
      }
      const selection = applyNearbyLandmarks(map, opts.routeDisplayPoints, {
        zoom: Number(map.getZoom?.() ?? opts.camera.zoom),
      });
      labelCandidates = selection.candidates;
      labelSelected = selection.selected.length;
      lastSelected = selection.selected.map((c) => ({
        name: c.name,
        tier: landmarkTier(c),
        category: c.category,
        layerId: c.layerId,
        viewInside: c.viewInside,
      }));
      filterUpdates += selection.filterUpdates;
      filterApplyCount += selection.filterApplyCount;
      if (!selection.candidates) {
        renderedLabels = [];
        labels = 'empty_verified';
        return;
      }
      await settleLabels();
      if (counters.glyphFailure) {
        glyphFailure = counters.glyphFailure;
        return;
      }
      const inspected = inspectRenderedLandmarks(map);
      renderedLabels = inspected.visibleNames;
      const visibleSet = new Set(inspected.visibleNames);
      const visibleByLayerNonRoad = Object.entries(inspected.visibleByLayer)
        .filter(([layerId]) => layerId !== 'tb-dark-road-label')
        .flatMap(([, names]) => names);
      const insideSelected = selection.selected.filter((c) => c.viewInside !== false);
      const nonRoadSelected = insideSelected.filter((c) => landmarkTier(c) !== 'road').length;
      const nonRoadVisibleCount = new Set(visibleByLayerNonRoad).size;
      const insideVisibleCount = insideSelected.filter((c) => visibleSet.has(c.name)).length;
      const sufficient =
        insideSelected.length > 0
          ? nonRoadSelected > 0
            ? nonRoadVisibleCount >= 1
            : insideVisibleCount >= 1
          : visibleSet.size >= 1;
      const ideallyVisible = Math.min(2, nonRoadSelected);
      if (sufficient && (nonRoadSelected === 0 || nonRoadVisibleCount >= ideallyVisible || insideSelected.length === 0)) {
        labels = 'ready';
      } else if (sufficient) {
        labels = 'partial';
      } else if (insideSelected.length === 0) {
        // Only margin candidates existed and none rendered: nothing is in the actual viewport.
        labels = 'empty_verified';
      } else {
        labels = 'failed';
      }
      lastSelectionInfo = {
        nonRoadSelected,
        nonRoadVisibleCount,
        selectedNames: selection.selected.map((c) => c.name),
      };
    };

    let lastSelectionInfo: { nonRoadSelected: number; nonRoadVisibleCount: number; selectedNames: string[] } = {
      nonRoadSelected: 0,
      nonRoadVisibleCount: 0,
      selectedNames: [],
    };
    await selectOnce();
    if (counters.glyphFailure && labelRetries < 1) {
      labelRetries += 1;
      await sleepAbortable(GLYPH_RETRY_DELAY_MS, signal);
      counters.glyphFailure = null;
      glyphFailure = null;
      await selectOnce();
    }
    if (glyphFailure) {
      labels = 'failed';
      errorStage = 'glyph';
      return finalize();
    }
    // Retry rounds: 1) hide low-priority road labels, 2) limited variable-anchor on places.
    let round = 0;
    while (labels !== 'ready' && labels !== 'empty_verified' && round < 2) {
      if (isAborted(signal)) throw abortError();
      round += 1;
      labelRetries += 1;
      if (round === 1) hideRoadLabelsForRetry(map);
      else enableVariableAnchorForRetry(map);
      await settleLabels();
      if (counters.glyphFailure) {
        glyphFailure = counters.glyphFailure;
        labels = 'failed';
        errorStage = 'glyph';
        return finalize();
      }
      // Do not re-apply landmark filters here: round 1 intentionally hides road labels and
      // round 2 only changes place layout; re-applying would undo the road hide.
      const inspected = inspectRenderedLandmarks(map);
      renderedLabels = inspected.visibleNames;
      const visibleSet = new Set(inspected.visibleNames);
      const visibleNonRoad = Object.entries(inspected.visibleByLayer)
        .filter(([layerId]) => layerId !== 'tb-dark-road-label')
        .flatMap(([, names]) => names);
      const insideSelected = lastSelected.filter((c) => (c as any).viewInside !== false);
      const nonRoadSelected = insideSelected.filter((c) => c.tier !== 'road').length;
      const nonRoadVisibleCount = new Set(visibleNonRoad).size;
      const insideVisibleCount = insideSelected.filter((c) => visibleSet.has(c.name)).length;
      const sufficient =
        insideSelected.length > 0
          ? nonRoadSelected > 0
            ? nonRoadVisibleCount >= 1
            : insideVisibleCount >= 1
          : visibleSet.size >= 1;
      if (sufficient) {
        labels = 'ready';
        break;
      }
      labels = 'failed';
      lastSelectionInfo = { nonRoadSelected, nonRoadVisibleCount, selectedNames: lastSelected.map((c) => c.name) };
    }
    if (labels === 'partial') {
      // Some reference is visible; treat as ready after the allowed rounds.
      labels = 'ready';
    }
    if (labels === 'failed') {
      errorStage = 'labels_collision';
    }
    void lastSelectionInfo;

    return finalize();
  } catch (err) {
    if (err instanceof SceneReadinessAbortedError || err instanceof SceneReadinessTimeoutError) throw err;
    throw new SceneReadinessTimeoutError(
      'PREPARE_FAILED',
      errorStage || 'basemap',
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    detach();
  }

  function finalize(): ReadinessReport {
    const elapsed = Math.round(now() - startedAt);
    const selectedNamesSet = new Set(renderedLabels);
    void selectedNamesSet;
    return {
      key: opts.key,
      cameraApplied,
      basemapReady,
      labels: (labels === 'partial' ? 'ready' : labels) as ReadinessReport['labels'],
      sourceVersions: {
        basemap: `${opts.key.styleVersion}|${opts.camera.zoom.toFixed(3)}|${opts.camera.center[0].toFixed(5)},${opts.camera.center[1].toFixed(5)}`,
        labels: `${filterApplyCount}|${labelRetries}`,
      },
      renderedLabels: renderedLabels.slice(),
      prepareElapsedMs: elapsed,
      ...(errorStage ? { errorStage } : {}),
      visibleLabelNames: renderedLabels.slice(),
      labelCandidates,
      labelSelected,
      labelSuppressed: Math.max(0, labelSelected - renderedLabels.length),
      glyphFailure,
      filterApplyCount,
      filterUpdates,
      labelRetries,
      basemapRetries,
      tileEvents: counters.tileEvents,
      idleEvents: counters.idleEvents,
    };
  }
}

// ---------------------------------------------------------------------------
// Lightweight per-frame viewport basemap watcher (export ordinary camera frames)
// ---------------------------------------------------------------------------

export interface ViewportBasemapReport {
  basemapReady: boolean;
  basemapRetries: number;
  tileEvents: number;
  idleEvents: number;
  glyphFailure: string | null;
  errorMessage: string | null;
}

export interface ViewportBasemapWatcher {
  wait(): Promise<ViewportBasemapReport>;
  dispose(): void;
}

/**
 * Install listeners BEFORE jumping the camera; `wait()` resolves once the basemap sources in the
 * new viewport are loaded, tiles settled (areTilesLoaded + error check), and at least one render
 * after the camera change occurred. One transient basemap failure is retried. Glyph failures are
 * reported separately and never treated as "no labels".
 */
export function createViewportBasemapWatcher(
  map: any,
  opts: { sourceIds: readonly string[]; signal: AbortSignal; timeoutMs?: number },
): ViewportBasemapWatcher {
  const sourceIds = Array.from(new Set(opts.sourceIds || []));
  const basemapSet = new Set(sourceIds);
  const signal = opts.signal;
  const timeoutMs = opts.timeoutMs ?? PREPARE_TIMEOUT_MS;
  const counters: EventCounters = {
    basemapErrors: 0,
    lastBasemapError: null,
    glyphFailure: null,
    idleEvents: 0,
    renderEvents: 0,
    tileEvents: 0,
    sourceLoaded: new Set(),
  };
  let retries = 0;
  let disposed = false;
  const onData = (e: any) => {
    if (!e) return;
    const sid = e.sourceId;
    if (!sid || !basemapSet.has(sid)) return;
    if (e.tile) counters.tileEvents += 1;
    if (e.isSourceLoaded === true) counters.sourceLoaded.add(sid);
  };
  const onSourceData = (e: any) => {
    if (!e || !e.sourceId || !basemapSet.has(e.sourceId)) return;
    if (e.isSourceLoaded === true) counters.sourceLoaded.add(e.sourceId);
  };
  const onRender = () => {
    counters.renderEvents += 1;
  };
  const onIdle = () => {
    counters.idleEvents += 1;
  };
  const onError = (e: any) => {
    const glyph = detectGlyphFailure(e);
    if (glyph) {
      counters.glyphFailure = glyph;
      return;
    }
    const sid = e?.sourceId || e?.source?.id;
    if (sid && basemapSet.has(sid)) {
      counters.basemapErrors += 1;
      counters.lastBasemapError = e?.error?.message ? String(e.error.message) : '底图瓦片加载失败';
    }
  };
  map.on?.('data', onData);
  map.on?.('sourcedata', onSourceData);
  map.on?.('render', onRender);
  map.on?.('idle', onIdle);
  map.on?.('error', onError);
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    try {
      map.off?.('data', onData);
      map.off?.('sourcedata', onSourceData);
      map.off?.('render', onRender);
      map.off?.('idle', onIdle);
      map.off?.('error', onError);
    } catch {
      /* ignore */
    }
  };

  const evaluate = (): { ready: boolean; reason: string } => {
    if (counters.glyphFailure) return { ready: false, reason: 'glyph' };
    if (counters.basemapErrors > 0) {
      return { ready: false, reason: counters.lastBasemapError || 'basemap error' };
    }
    for (const sid of sourceIds) {
      if (!sourceIsLoaded(map, sid, counters)) return { ready: false, reason: `source ${sid}` };
    }
    if (!tilesLoadedNow(map, counters)) return { ready: false, reason: 'tiles' };
    if (counters.renderEvents < 1) return { ready: false, reason: 'render' };
    return { ready: true, reason: '' };
  };

  async function wait(): Promise<ViewportBasemapReport> {
    const started = now();
    const deadline = started + timeoutMs;
    try {
      for (;;) {
        if (isAborted(signal)) throw abortError();
        if (disposed) throw new SceneReadinessAbortedError();
        const state = evaluate();
        if (state.ready) {
          const report: ViewportBasemapReport = {
            basemapReady: true,
            basemapRetries: retries,
            tileEvents: counters.tileEvents,
            idleEvents: counters.idleEvents,
            glyphFailure: null,
            errorMessage: null,
          };
          cleanup();
          return report;
        }
        if (state.reason === 'glyph' && counters.glyphFailure) {
          const report: ViewportBasemapReport = {
            basemapReady: false,
            basemapRetries: retries,
            tileEvents: counters.tileEvents,
            idleEvents: counters.idleEvents,
            glyphFailure: counters.glyphFailure,
            errorMessage: null,
          };
          cleanup();
          return report;
        }
        if (counters.basemapErrors > 0) {
          if (retries >= 1) {
            cleanup();
            throw new SceneReadinessTimeoutError(
              'BASEMAP_UNAVAILABLE',
              'basemap',
              `底图瓦片加载失败（已重试一次）：${counters.lastBasemapError || state.reason}`,
            );
          }
          retries += 1;
          await sleepAbortable(BASEMAP_ERROR_RETRY_DELAY_MS, signal);
          counters.basemapErrors = 0;
          counters.lastBasemapError = null;
          counters.sourceLoaded.clear();
          counters.tileEvents = 0;
          counters.renderEvents = 0;
          counters.idleEvents = 0;
          try {
            map.triggerRepaint?.();
          } catch {
            /* ignore */
          }
          continue;
        }
        if (now() > deadline) {
          cleanup();
          throw new SceneReadinessTimeoutError(
            'PREPARE_TIMEOUT',
            'basemap',
            `底图视口同步超时（${timeoutMs}ms）：${state.reason}`,
          );
        }
        // Ensure a render is requested at least once after the camera change.
        if (counters.renderEvents < 1) {
          try {
            map.triggerRepaint?.();
          } catch {
            /* ignore */
          }
        }
        await sleepAbortable(16, signal);
      }
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  return {
    wait,
    dispose: cleanup,
  };
}
