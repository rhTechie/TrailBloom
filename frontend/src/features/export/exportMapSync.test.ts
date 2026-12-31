// Unit tests for the export map readiness / per-frame source sync logic (spec 3.4 / P8).
// A tiny fake MapLibre-like event emitter verifies the event ordering that prevents
// "new statistics + stale map frame" exports.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RenderState } from '../../domain/renderState';
import { SOURCE_IDS } from '../map/mapLayers';
import {
  MapSyncAbortedError,
  MapSyncTimeoutError,
  createMapSyncController,
  waitForStyleLoad,
  watchBasemapReadiness,
} from './exportMapSync';

interface FakeSource {
  data: any;
  setDataCalls: number;
  setData: (data: any) => void;
}

class FakeMap {
  listeners = new Map<string, Set<(e: any) => void>>();
  sources = new Map<string, FakeSource>();
  layers = new Set<string>();
  repaints = 0;
  events: string[] = [];
  autoRender = true;
  autoSourceEvents = true;
  canvas = { width: 320, height: 180 };
  style: any = undefined;
  view = { lng: 0, lat: 0, zoom: 0 };

  constructor() {
    // Track source listener counts for cleanup assertions via `listeners`.
  }

  on(ev: string, fn: (e: any) => void) {
    let set = this.listeners.get(ev);
    if (!set) {
      set = new Set();
      this.listeners.set(ev, set);
    }
    set.add(fn);
    return this;
  }

  off(ev: string, fn: (e: any) => void) {
    this.listeners.get(ev)?.delete(fn);
    return this;
  }

  listenerCount(ev: string): number {
    return this.listeners.get(ev)?.size || 0;
  }

  fire(ev: string, payload?: any) {
    const p = payload ?? { type: ev };
    this.events.push(
      ev === 'data' || ev === 'sourcedata'
        ? `${ev}:${p.sourceId || ''}:${String(p.isSourceLoaded)}`
        : ev,
    );
    for (const fn of Array.from(this.listeners.get(ev) || [])) fn(p);
  }

  getCanvas() {
    return this.canvas;
  }

  getSource(id: string) {
    return this.sources.get(id);
  }

  getLayer(id: string) {
    return this.layers.has(id) ? { id } : undefined;
  }

  getCenter() {
    return { lng: this.view.lng, lat: this.view.lat };
  }

  getZoom() {
    return this.view.zoom;
  }

  jumpTo(camera: any) {
    this.view = {
      lng: camera.center[0],
      lat: camera.center[1],
      zoom: camera.zoom,
    };
    this.events.push(`jumpTo:${camera.zoom}`);
  }

  addSource(id: string, spec: any) {
    const entry: FakeSource = {
      data: spec.data,
      setDataCalls: 0,
      setData: (data: any) => {
        entry.data = data;
        entry.setDataCalls += 1;
        this.events.push(`setData:${id}`);
        if (this.autoSourceEvents) {
          const features = Array.isArray(data?.features) ? data.features.length : 0;
          // Mimic MapLibre's GeoJSON source update: first a not-loaded data event, then a tile
          // completion event carrying `isSourceLoaded: true` (which the runner waits for).
          setTimeout(() => {
            this.fire('data', {
              type: 'data',
              dataType: 'source',
              sourceId: id,
              isSourceLoaded: false,
            });
            this.fire('sourcedata', {
              type: 'sourcedata',
              dataType: 'source',
              sourceId: id,
              isSourceLoaded: false,
            });
          }, 1);
          setTimeout(() => {
            this.fire('data', {
              type: 'data',
              dataType: 'source',
              sourceId: id,
              tile: { id: `${id}-tile`, features },
              isSourceLoaded: true,
            });
            this.fire('sourcedata', {
              type: 'sourcedata',
              dataType: 'source',
              sourceId: id,
              tile: { id: `${id}-tile`, features },
              isSourceLoaded: true,
            });
          }, 4);
        }
      },
    };
    this.sources.set(id, entry);
    return this;
  }

  addLayer(layer: any) {
    this.layers.add(layer.id);
    return this;
  }

  triggerRepaint() {
    this.repaints += 1;
    this.events.push('triggerRepaint');
    if (this.autoRender) {
      setTimeout(() => this.fire('render'), 2);
    }
  }
}

function fakeRs(opts: {
  history?: string;
  current?: string;
  context?: string;
  point?: string;
  historyCount?: number;
  currentCount?: number;
  contextCount?: number;
  pointCount?: number;
}): RenderState {
  const seg = (id: string) => ({ id, activityId: 'a', segmentIndex: 0, coordinates: [[0, 0], [1, 1]] });
  const currentSeg = Array.from({ length: opts.currentCount ?? 0 }, (_, i) => seg(`c${i}`));
  const contextSeg = Array.from({ length: opts.contextCount ?? opts.currentCount ?? 0 }, (_, i) =>
    seg(`ctx${i}`),
  );
  const pointVersion = opts.point ?? 'pt0';
  return {
    historyVersion: opts.history ?? 'h0',
    currentVersion: opts.current ?? 'c0',
    currentProgressVersion: opts.current ?? 'c0',
    currentContextVersion: opts.context ?? 'ctx0',
    currentPointVersion: pointVersion,
    historySegments: Array.from({ length: opts.historyCount ?? 0 }, (_, i) => seg(`h${i}`)),
    currentDoneSegments: currentSeg,
    currentProgressSegments: currentSeg,
    currentActivityFullSegments: contextSeg,
    currentProgressPoint:
      (opts.pointCount ?? 0) > 0
        ? { longitudeWgs84: 0, latitudeWgs84: 0, timestampUtcMs: 1 }
        : null,
    currentActivityId: currentSeg.length || contextSeg.length ? 'a' : null,
  } as unknown as RenderState;
}

const frameDrawCalls = { fillRect: 0, drawImage: 0 };
const fakeFrameCanvas = {
  width: 0,
  height: 0,
  getContext: () => ({
    fillStyle: '',
    save() {
      /* noop */
    },
    restore() {
      /* noop */
    },
    fillRect() {
      frameDrawCalls.fillRect += 1;
    },
    drawImage() {
      frameDrawCalls.drawImage += 1;
    },
  }),
};

let originalDocument: any;

beforeEach(() => {
  originalDocument = (globalThis as any).document;
  (globalThis as any).document = {
    createElement: () => fakeFrameCanvas,
  };
  frameDrawCalls.fillRect = 0;
  frameDrawCalls.drawImage = 0;
});

afterEach(() => {
  if (originalDocument === undefined) delete (globalThis as any).document;
  else (globalThis as any).document = originalDocument;
});

function makeController(map: FakeMap, signal: AbortSignal, overrides: Record<string, number> = {}) {
  return createMapSyncController({
    map: map as any,
    width: 320,
    height: 180,
    displayCrs: 'WGS84',
    convertedLookup: null,
    signal,
    sourceWaitSoftTimeoutMs: overrides.sourceWaitSoftTimeoutMs ?? 80,
    sourceFallbackTimeoutMs: overrides.sourceFallbackTimeoutMs ?? 120,
    renderTimeoutMs: overrides.renderTimeoutMs ?? 80,
  });
}

describe('waitForStyleLoad', () => {
  it('resolves when style.load fires', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const p = waitForStyleLoad(map as any, 500, ctrl.signal);
    map.fire('style.load');
    await expect(p).resolves.toBeUndefined();
  });

  it('resolves immediately when the style is already loaded', async () => {
    const map = new FakeMap();
    map.style = { _loaded: true };
    const ctrl = new AbortController();
    await expect(waitForStyleLoad(map as any, 500, ctrl.signal)).resolves.toBeUndefined();
  });

  it('times out with MAP_STYLE_TIMEOUT', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    await expect(waitForStyleLoad(map as any, 25, ctrl.signal)).rejects.toMatchObject({
      name: 'MapSyncTimeoutError',
      code: 'MAP_STYLE_TIMEOUT',
    });
    expect(map.listenerCount('style.load')).toBe(0);
  });

  it('rejects with MapSyncAbortedError when aborted', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const p = waitForStyleLoad(map as any, 500, ctrl.signal);
    ctrl.abort();
    await expect(p).rejects.toBeInstanceOf(MapSyncAbortedError);
    expect(map.listenerCount('style.load')).toBe(0);
  });
});

describe('watchBasemapReadiness (real export viewport tiles)', () => {
  it('resolves after a viewport tile loads and idle fires with zero errors', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const watch = watchBasemapReadiness(map as any, {
      sourceIds: ['basemap'],
      timeoutMs: 500,
      idleGraceMs: 30,
      signal: ctrl.signal,
    });
    map.fire('data', { type: 'data', dataType: 'source', sourceId: 'basemap', tile: { id: 't1' } });
    map.fire('idle');
    const report = await watch.promise;
    expect(report.loadedTiles).toBe(1);
    expect(report.errors).toBe(0);
    expect(watch.stats.loadedTiles).toBe(1);
    expect(map.listenerCount('idle')).toBe(0);
  });

  it('ignores tiles/errors of sources that are not basemap sources', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const watch = watchBasemapReadiness(map as any, {
      sourceIds: ['basemap'],
      timeoutMs: 500,
      idleGraceMs: 30,
      signal: ctrl.signal,
    });
    map.fire('data', { type: 'data', dataType: 'source', sourceId: 'other', tile: { id: 'x' } });
    map.fire('error', { sourceId: 'other', error: new Error('unrelated') });
    expect(watch.stats.loadedTiles).toBe(0);
    expect(watch.stats.errors).toBe(0);
    map.fire('data', { type: 'data', dataType: 'source', sourceId: 'basemap', tile: { id: 't1' } });
    map.fire('idle');
    const report = await watch.promise;
    expect(report.loadedTiles).toBe(1);
    expect(report.errors).toBe(0);
  });

  it('rejects BASEMAP_UNAVAILABLE when a basemap tile errored', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const watch = watchBasemapReadiness(map as any, {
      sourceIds: ['basemap'],
      timeoutMs: 500,
      idleGraceMs: 15,
      signal: ctrl.signal,
    });
    map.fire('error', { sourceId: 'basemap', error: new Error('HTTP 502') });
    map.fire('idle');
    await expect(watch.promise).rejects.toMatchObject({
      name: 'MapSyncTimeoutError',
      code: 'BASEMAP_UNAVAILABLE',
    });
    expect(watch.stats.errors).toBe(1);
    expect(watch.stats.lastError).toBe('HTTP 502');
  });

  it('rejects BASEMAP_UNAVAILABLE when idle fires without any tile', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const watch = watchBasemapReadiness(map as any, {
      sourceIds: ['basemap'],
      timeoutMs: 1000,
      idleGraceMs: 20,
      signal: ctrl.signal,
    });
    map.fire('idle');
    await expect(watch.promise).rejects.toMatchObject({ code: 'BASEMAP_UNAVAILABLE' });
    expect(watch.stats.loadedTiles).toBe(0);
  });

  it('lets a late tile + idle within the grace period turn readiness green', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const watch = watchBasemapReadiness(map as any, {
      sourceIds: ['basemap'],
      timeoutMs: 500,
      idleGraceMs: 40,
      signal: ctrl.signal,
    });
    // An early idle before tiles are requested must not fail immediately.
    map.fire('idle');
    setTimeout(() => {
      map.fire('data', { type: 'data', dataType: 'source', sourceId: 'basemap', tile: { id: 't1' } });
      map.fire('idle');
    }, 10);
    const report = await watch.promise;
    expect(report.loadedTiles).toBe(1);
  });

  it('rejects BASEMAP_UNAVAILABLE on the hard timeout', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const watch = watchBasemapReadiness(map as any, {
      sourceIds: ['basemap'],
      timeoutMs: 25,
      idleGraceMs: 100,
      signal: ctrl.signal,
    });
    await expect(watch.promise).rejects.toMatchObject({ code: 'BASEMAP_UNAVAILABLE' });
  });

  it('rejects with MapSyncAbortedError when aborted before readiness', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const watch = watchBasemapReadiness(map as any, {
      sourceIds: ['basemap'],
      timeoutMs: 500,
      idleGraceMs: 30,
      signal: ctrl.signal,
    });
    ctrl.abort();
    await expect(watch.promise).rejects.toBeInstanceOf(MapSyncAbortedError);
  });
});

describe('createMapSyncController (source completion events -> render -> cached map frame)', () => {
  it('waits for all changed sources (history/context/progress/point) before waiting for render', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const controller = makeController(map, ctrl.signal);
    const rs = fakeRs({ historyCount: 2, currentCount: 1 });

    const result = await controller.sync(rs);
    expect(result).toMatchObject({ updated: true, reused: false, historySetData: true, currentSetData: true });
    expect(map.sources.get(SOURCE_IDS.history)!.setDataCalls).toBe(1);
    expect(map.sources.get(SOURCE_IDS.current)!.setDataCalls).toBe(1);
    expect(controller.stats.sourceUpdates).toBe(4);
    expect(controller.stats.sourceWaits).toBe(1);
    expect(controller.stats.sourceEventFallbacks).toBe(0);
    expect(controller.stats.renderWaits).toBe(1);
    expect(controller.stats.frameReuse).toBe(0);
    expect(controller.frameCanvas.width).toBe(320);
    expect(controller.frameCanvas.height).toBe(180);
    expect(frameDrawCalls.drawImage).toBeGreaterThanOrEqual(1);

    // The render wait must come strictly after both source completions (never a stale map frame).
    const lastSourceComplete = Math.max(
      map.events.lastIndexOf(`data:${SOURCE_IDS.history}:true`),
      map.events.lastIndexOf(`data:${SOURCE_IDS.current}:true`),
    );
    const renderIndex = map.events.indexOf('render');
    expect(lastSourceComplete).toBeGreaterThanOrEqual(0);
    expect(renderIndex).toBeGreaterThan(lastSourceComplete);
    // Repaint is triggered after source completion as well.
    expect(map.events.indexOf('triggerRepaint')).toBeGreaterThan(lastSourceComplete);
  });

  it('jumps to the shared camera target, waits for it and counts camera sync separately', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const controller = makeController(map, ctrl.signal);
    const rs = fakeRs({ historyCount: 1, currentCount: 1 });
    const camera = {
      center: [118.7, 32.0] as [number, number],
      zoom: 11.5,
      bearing: 0,
      pitch: 0,
      phase: 'local' as const,
    };
    const result = await controller.sync(rs, camera);
    expect(result.cameraUpdated).toBe(true);
    expect(controller.stats.cameraUpdates).toBe(1);
    expect(controller.stats.cameraWaits).toBe(1);
    expect(map.view.lng).toBeCloseTo(118.7, 6);
    expect(map.view.lat).toBeCloseTo(32.0, 6);
    expect(map.view.zoom).toBe(11.5);
    expect(map.events.some((e) => e.startsWith('jumpTo:'))).toBe(true);
  });

  it('reuses the cached map frame when camera and sources are unchanged', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const controller = makeController(map, ctrl.signal);
    const rs = fakeRs({ historyCount: 1, currentCount: 1 });
    const camera = {
      center: [118.7, 32.0] as [number, number],
      zoom: 11.5,
      bearing: 0,
      pitch: 0,
      phase: 'local' as const,
    };
    await controller.sync(rs, camera);
    const repaints = map.repaints;
    const reuse = await controller.sync(rs, camera);
    expect(reuse).toMatchObject({ updated: false, reused: true, cameraUpdated: false });
    expect(controller.stats.cameraSkips).toBe(1);
    expect(map.repaints).toBe(repaints);
  });

  it('applies a camera-only change without source updates and re-renders the frame', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const controller = makeController(map, ctrl.signal);
    const rs = fakeRs({ historyCount: 1, currentCount: 1 });
    await controller.sync(rs, {
      center: [118.7, 32.0],
      zoom: 11,
      bearing: 0,
      pitch: 0,
      phase: 'local',
    });
    const result = await controller.sync(rs, {
      center: [118.8, 32.1],
      zoom: 12,
      bearing: 0,
      pitch: 0,
      phase: 'ending',
    });
    expect(result).toMatchObject({
      updated: true,
      reused: false,
      historySetData: false,
      currentSetData: false,
      cameraUpdated: true,
    });
    expect(controller.stats.cameraUpdates).toBe(2);
    expect(map.view.zoom).toBe(12);
  });

  it('reports CAMERA_SYNC_TIMEOUT when the camera never applies', async () => {
    const map = new FakeMap();
    (map as any).jumpTo = () => {
      /* ignore the jump */
    };
    const ctrl = new AbortController();
    const controller = createMapSyncController({
      map: map as any,
      width: 320,
      height: 180,
      displayCrs: 'WGS84',
      convertedLookup: null,
      signal: ctrl.signal,
      sourceWaitSoftTimeoutMs: 50,
      sourceFallbackTimeoutMs: 50,
      renderTimeoutMs: 50,
      cameraSyncTimeoutMs: 25,
    });
    await expect(
      controller.sync(fakeRs({ historyCount: 1, currentCount: 1 }), {
        center: [118.7, 32.0],
        zoom: 11,
        bearing: 0,
        pitch: 0,
        phase: 'local',
      }),
    ).rejects.toMatchObject({ code: 'CAMERA_SYNC_TIMEOUT' });
  });

  it('reuses the cached map frame when neither source version changed (no map wait)', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const controller = makeController(map, ctrl.signal);
    const rs0 = fakeRs({ historyCount: 1, currentCount: 1 });
    await controller.sync(rs0);
    const repaintsAfterFirst = map.repaints;
    const drawsAfterFirst = frameDrawCalls.drawImage;

    const reuse = await controller.sync(fakeRs({ historyCount: 1, currentCount: 1 }));
    expect(reuse).toMatchObject({ updated: false, reused: true, historySetData: false, currentSetData: false });
    expect(controller.stats.frameReuse).toBe(1);
    expect(controller.stats.renderWaits).toBe(1);
    expect(map.repaints).toBe(repaintsAfterFirst);
    expect(map.sources.get(SOURCE_IDS.history)!.setDataCalls).toBe(1);
    expect(frameDrawCalls.drawImage).toBe(drawsAfterFirst);
  });

  it('commits only the source whose version changed', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    const controller = makeController(map, ctrl.signal);
    await controller.sync(fakeRs({ history: 'h0', current: 'c0' }));
    const result = await controller.sync(fakeRs({ history: 'h0', current: 'c1', currentCount: 2 }));
    expect(result).toMatchObject({ updated: true, reused: false, historySetData: false, currentSetData: true });
    expect(map.sources.get(SOURCE_IDS.history)!.setDataCalls).toBe(1);
    expect(map.sources.get(SOURCE_IDS.current)!.setDataCalls).toBe(2);
    expect(controller.stats.renderWaits).toBe(2);

    const historyOnly = await controller.sync(fakeRs({ history: 'h1', current: 'c1', historyCount: 1 }));
    expect(historyOnly).toMatchObject({ updated: true, historySetData: true, currentSetData: false });
    expect(map.sources.get(SOURCE_IDS.history)!.setDataCalls).toBe(2);
    expect(map.sources.get(SOURCE_IDS.current)!.setDataCalls).toBe(2);
  });

  it('falls back to idle when source completion events never arrive, then waits for render', async () => {
    const map = new FakeMap();
    map.autoSourceEvents = false;
    const ctrl = new AbortController();
    const controller = makeController(map, ctrl.signal, {
      sourceWaitSoftTimeoutMs: 15,
      sourceFallbackTimeoutMs: 120,
      renderTimeoutMs: 80,
    });
    setTimeout(() => map.fire('idle'), 25);
    const result = await controller.sync(fakeRs({ currentCount: 1 }));
    expect(result.updated).toBe(true);
    expect(controller.stats.sourceEventFallbacks).toBe(1);
    expect(controller.stats.sourceWaits).toBe(1);
    expect(controller.stats.renderWaits).toBe(1);
    expect(map.events.indexOf('idle')).toBeGreaterThanOrEqual(0);
    expect(map.events.indexOf('render')).toBeGreaterThan(map.events.indexOf('idle'));
  });

  it('rejects with MAP_SYNC_TIMEOUT when neither source events nor idle arrive', async () => {
    const map = new FakeMap();
    map.autoSourceEvents = false;
    const ctrl = new AbortController();
    const controller = makeController(map, ctrl.signal, {
      sourceWaitSoftTimeoutMs: 10,
      sourceFallbackTimeoutMs: 25,
      renderTimeoutMs: 80,
    });
    await expect(controller.sync(fakeRs({ currentCount: 1 }))).rejects.toMatchObject({
      name: 'MapSyncTimeoutError',
      code: 'MAP_SYNC_TIMEOUT',
    });
  });

  it('rejects with MAP_RENDER_TIMEOUT when the map never emits render', async () => {
    const map = new FakeMap();
    map.autoRender = false;
    const ctrl = new AbortController();
    const controller = makeController(map, ctrl.signal, {
      sourceWaitSoftTimeoutMs: 80,
      sourceFallbackTimeoutMs: 80,
      renderTimeoutMs: 25,
    });
    await expect(controller.sync(fakeRs({ currentCount: 1 }))).rejects.toMatchObject({
      name: 'MapSyncTimeoutError',
      code: 'MAP_RENDER_TIMEOUT',
    });
    // Source completion was still the normal path (no fallback needed).
    expect(controller.stats.sourceEventFallbacks).toBe(0);
  });

  it('aborts in-flight waits and detaches listeners when cancelled', async () => {
    const map = new FakeMap();
    map.autoSourceEvents = false;
    const ctrl = new AbortController();
    const controller = makeController(map, ctrl.signal, {
      sourceWaitSoftTimeoutMs: 500,
      sourceFallbackTimeoutMs: 500,
      renderTimeoutMs: 500,
    });
    const pending = controller.sync(fakeRs({ currentCount: 1 }));
    setTimeout(() => ctrl.abort(), 5);
    await expect(pending).rejects.toBeInstanceOf(MapSyncAbortedError);
    // All source listeners are cleaned up after the abort.
    expect(map.listenerCount('sourcedata')).toBe(0);
    expect(map.listenerCount('data')).toBe(0);
    expect(map.listenerCount('render')).toBe(0);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const map = new FakeMap();
    const ctrl = new AbortController();
    ctrl.abort();
    const controller = makeController(map, ctrl.signal);
    await expect(controller.sync(fakeRs({ currentCount: 1 }))).rejects.toBeInstanceOf(MapSyncAbortedError);
    expect(map.sources.size).toBe(0);
  });
});

describe('MapSyncTimeoutError shape', () => {
  it('carries the export error code and a readable message', () => {
    const err = new MapSyncTimeoutError('MAP_RENDER_TIMEOUT', '地图渲染超时');
    expect(err.name).toBe('MapSyncTimeoutError');
    expect(err.code).toBe('MAP_RENDER_TIMEOUT');
    expect(err.message).toBe('地图渲染超时');
  });
});
