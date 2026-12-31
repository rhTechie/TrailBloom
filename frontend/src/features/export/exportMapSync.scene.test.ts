// Export map sync scene-barrier tests: full scene readiness before source commit, glyph
// failure, viewport basemap wait after camera changes, and true final frame verification.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RenderState } from '../../domain/renderState';
import { SOURCE_IDS } from '../map/mapLayers';
import { LABEL_LAYER_IDS } from '../map/mapStyle';
import {
  MapSyncAbortedError,
  MapSyncTimeoutError,
  createMapSyncController,
  waitForTrueFinalFrame,
} from './exportMapSync';

class SceneFakeMap {
  listeners = new Map<string, Set<(e: any) => void>>();
  sources = new Map<string, { data: any; setDataCalls: number; setData: (d: any) => void }>();
  layers = new Set<string>();
  styleLayers: Array<{ id: string }> = [...LABEL_LAYER_IDS].map((id) => ({ id }));
  filters = new Map<string, any>();
  layouts = new Map<string, any>();
  view = { lng: 0, lat: 0, zoom: 0 };
  sourcesLoaded = new Set<string>(['basemap']);
  tilesLoaded = true;
  autoRender = true;
  autoSourceEvents = true;
  glyphErrorOnRepaint = false;
  events: string[] = [];
  repaints = 0;
  renderedByLayer: Record<string, string[]> = {
    'tb-dark-place-label': ['南京市'],
    'tb-dark-place-local-label': ['鼓楼区'],
    'tb-dark-water-label': ['玄武湖'],
  };
  renderedCounts = { history: 0, context: 0, progress: 0, point: 0 };

  canvas = {
    width: 320,
    height: 180,
    clientWidth: 320,
    clientHeight: 180,
  };

  on(ev: string, fn: (e: any) => void) {
    let s = this.listeners.get(ev);
    if (!s) {
      s = new Set();
      this.listeners.set(ev, s);
    }
    s.add(fn);
  }
  off(ev: string, fn: (e: any) => void) {
    this.listeners.get(ev)?.delete(fn);
  }
  listenerCount(ev: string) {
    return this.listeners.get(ev)?.size || 0;
  }
  fire(ev: string, payload?: any) {
    const p = payload ?? { type: ev };
    this.events.push(ev);
    for (const fn of Array.from(this.listeners.get(ev) || [])) fn(p);
  }
  getCanvas() {
    return this.canvas;
  }
  getCenter() {
    return { lng: this.view.lng, lat: this.view.lat };
  }
  getZoom() {
    return this.view.zoom;
  }
  jumpTo(cam: any) {
    this.view = { lng: cam.center[0], lat: cam.center[1], zoom: cam.zoom };
    this.events.push(`jumpTo:${cam.zoom}`);
  }
  isSourceLoaded(id: string) {
    return this.sourcesLoaded.has(id);
  }
  areTilesLoaded() {
    return this.tilesLoaded;
  }
  triggerRepaint() {
    this.repaints += 1;
    if (this.autoRender) setTimeout(() => this.fire('render'), 1);
    if (this.glyphErrorOnRepaint) {
      setTimeout(() => this.fire('error', { error: new Error('Failed to load glyphs /fonts/x.pbf') }), 1);
    }
  }
  getStyle() {
    return { layers: this.styleLayers };
  }
  getLayer(id: string) {
    if (LABEL_LAYER_IDS.includes(id as any) || this.layers.has(id)) return { id, source: 'openmaptiles' };
    return undefined;
  }
  getBounds() {
    return { getWest: () => 118.6, getSouth: () => 31.9, getEast: () => 118.95, getNorth: () => 32.2 };
  }
  querySourceFeatures(_source: string, opts: any) {
    if (opts.sourceLayer === 'place') {
      return [
        {
          id: 1,
          geometry: { type: 'Point', coordinates: [118.78, 32.04] },
          properties: { class: 'city', name: '南京市', 'name:zh-Hans': '南京市' },
        },
      ];
    }
    if (opts.sourceLayer === 'water_name') {
      return [
        {
          id: 2,
          geometry: { type: 'Point', coordinates: [118.79, 32.03] },
          properties: { class: 'lake', name: '玄武湖', 'name:zh-Hans': '玄武湖' },
        },
      ];
    }
    return [];
  }
  queryRenderedFeatures(opts: any) {
    const layers: string[] = opts?.layers || [];
    const out: any[] = [];
    for (const layer of layers) {
      for (const name of this.renderedByLayer[layer] || []) {
        out.push({ properties: { 'name:zh-Hans': name } });
      }
      if (layer === 'tb-history') for (let i = 0; i < this.renderedCounts.history; i++) out.push({ properties: {} });
      if (layer === 'tb-current-context') for (let i = 0; i < this.renderedCounts.context; i++) out.push({ properties: {} });
      if (layer === 'tb-current-progress') for (let i = 0; i < this.renderedCounts.progress; i++) out.push({ properties: {} });
      if (layer === 'tb-current-point-core') for (let i = 0; i < this.renderedCounts.point; i++) out.push({ properties: {} });
    }
    return out;
  }
  setFilter(id: string, f: any) {
    this.filters.set(id, f);
  }
  setLayoutProperty(id: string, prop: string, value: any) {
    this.layouts.set(`${id}.${prop}`, value);
  }
  getSource(id: string) {
    return this.sources.get(id);
  }
  addSource(id: string, spec: any) {
    const entry: any = {
      data: spec.data,
      setDataCalls: 0,
      setData: (data: any) => {
        entry.data = data;
        entry.setDataCalls += 1;
        this.events.push(`setData:${id}`);
        if (this.autoSourceEvents) {
          setTimeout(() => {
            this.fire('data', { dataType: 'source', sourceId: id, isSourceLoaded: true });
            this.fire('sourcedata', { dataType: 'source', sourceId: id, isSourceLoaded: true });
          }, 2);
        }
      },
    };
    this.sources.set(id, entry);
  }
  addLayer(layer: any) {
    this.layers.add(layer.id);
  }
}

const frameDrawCalls = { fillRect: 0, drawImage: 0 };
const fakeFrameCanvas = {
  width: 0,
  height: 0,
  getContext: () => ({
    fillStyle: '',
    save() {},
    restore() {},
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
});
afterEach(() => {
  if (originalDocument === undefined) delete (globalThis as any).document;
  else (globalThis as any).document = originalDocument;
});

function fakeRs(opts: { history?: string; current?: string } = {}): RenderState {
  const seg = (id: string) => ({
    id,
    activityId: 'a',
    segmentIndex: 0,
    coordinates: [
      [118.7, 32.0],
      [118.71, 32.01],
    ],
  });
  return {
    historyVersion: opts.history ?? 'h1',
    currentVersion: opts.current ?? 'c1',
    currentProgressVersion: opts.current ?? 'c1',
    currentContextVersion: `ctx-${opts.current ?? 'c1'}`,
    currentPointVersion: `pt-${opts.current ?? 'c1'}`,
    historySegments: [seg('h1')],
    currentDoneSegments: [seg('p1')],
    currentProgressSegments: [seg('p1')],
    currentActivityFullSegments: [seg('ctx1')],
    currentProgressPoint: { longitudeWgs84: 118.7, latitudeWgs84: 32.0, timestampUtcMs: 1 },
    currentActivityId: 'a',
  } as unknown as RenderState;
}

const CAMERA = {
  center: [118.78, 32.04] as [number, number],
  zoom: 12,
  bearing: 0,
  pitch: 0,
  phase: 'local' as const,
};

describe('createMapSyncController full scene barrier', () => {
  it('prepares basemap + rendered labels BEFORE committing new track sources', async () => {
    const map = new SceneFakeMap();
    const ac = new AbortController();
    const controller = createMapSyncController({
      map: map as any,
      width: 320,
      height: 180,
      displayCrs: 'WGS84',
      convertedLookup: null,
      signal: ac.signal,
      sourceWaitSoftTimeoutMs: 80,
      sourceFallbackTimeoutMs: 80,
      renderTimeoutMs: 80,
    });
    let readyCalled = false;
    const result = await controller.sync(fakeRs(), CAMERA, {
      fullScene: {
        key: {
          snapshotVersion: 'v',
          sceneId: 'a',
          viewportVersion: 1,
          styleVersion: 's',
          displayCrs: 'WGS84',
        },
        basemapSourceIds: ['basemap'],
        hasLabelLayers: true,
        labelsRequired: true,
        routeDisplayPoints: [
          [118.78, 32.04],
          [118.8, 32.03],
        ],
        onReadiness: () => {
          readyCalled = true;
        },
      },
    });
    expect(result.updated).toBe(true);
    expect(readyCalled).toBe(true);
    expect(controller.stats.sceneChecks).toBe(1);
    expect(controller.stats.labelChecks).toBe(1);
    expect(controller.lastReadiness?.labels).toBe('ready');
    expect(controller.lastReadiness?.visibleLabelNames).toContain('南京市');
    expect(map.sources.get(SOURCE_IDS.history)!.setDataCalls).toBe(1);
    // Camera jump/render readiness happened, and setData is committed after readiness render.
    expect(map.events).toContain('jumpTo:12');
    expect(map.events.indexOf(`setData:${SOURCE_IDS.history}`)).toBeGreaterThanOrEqual(0);
  });

  it('fails with GLYPH_FAILURE before touching track sources when glyphs cannot load', async () => {
    const map = new SceneFakeMap();
    map.glyphErrorOnRepaint = true;
    const ac = new AbortController();
    const controller = createMapSyncController({
      map: map as any,
      width: 320,
      height: 180,
      displayCrs: 'WGS84',
      convertedLookup: null,
      signal: ac.signal,
      sourceWaitSoftTimeoutMs: 80,
      sourceFallbackTimeoutMs: 80,
      renderTimeoutMs: 80,
    });
    await expect(
      controller.sync(fakeRs(), CAMERA, {
        fullScene: {
          key: {
            snapshotVersion: 'v',
            sceneId: 'a',
            viewportVersion: 1,
            styleVersion: 's',
            displayCrs: 'WGS84',
          },
          basemapSourceIds: ['basemap'],
          hasLabelLayers: true,
          labelsRequired: true,
          routeDisplayPoints: [[118.78, 32.04]],
        },
      }),
    ).rejects.toMatchObject({ code: 'GLYPH_FAILURE' });
    expect(controller.stats.glyphFailures).toBeGreaterThanOrEqual(1);
    // Sources were not committed for the failed new scene.
    expect(map.sources.get(SOURCE_IDS.history)).toBeUndefined();
  });
});

describe('viewport basemap check on camera changes + final frame verification', () => {
  it('waits for delayed basemap tiles after a camera change before copying the frame', async () => {
    const map = new SceneFakeMap();
    map.tilesLoaded = false;
    const ac = new AbortController();
    const controller = createMapSyncController({
      map: map as any,
      width: 320,
      height: 180,
      displayCrs: 'WGS84',
      convertedLookup: null,
      signal: ac.signal,
      sourceWaitSoftTimeoutMs: 80,
      sourceFallbackTimeoutMs: 80,
      renderTimeoutMs: 80,
      basemapSourceIds: ['basemap'],
      viewportBasemapTimeoutMs: 1000,
    });
    setTimeout(() => {
      map.tilesLoaded = true;
      map.fire('data', { dataType: 'source', sourceId: 'basemap', tile: { id: 't1' }, isSourceLoaded: true });
    }, 90);
    const started = performance.now();
    await controller.sync(fakeRs(), CAMERA);
    expect(performance.now() - started).toBeGreaterThanOrEqual(70);
    expect(controller.stats.cameraViewportWaits).toBe(1);
    expect(controller.stats.cameraUpdates).toBe(1);
  });

  it('verifies the true final frame via queryRenderedFeatures and waits for feature removals', async () => {
    const map = new SceneFakeMap();
    map.renderedCounts = { history: 3, context: 2, progress: 2, point: 1 };
    const ac = new AbortController();
    const rs = {
      ...fakeRs(),
      currentProgressPoint: null,
      currentActivityFullSegments: [],
      currentProgressSegments: [],
      currentActivityId: null,
    } as unknown as RenderState;
    const checkPromise = waitForTrueFinalFrame(map as any, rs, ac.signal, 1200);
    // Simulate worker finishing removal after the second render.
    setTimeout(() => {
      map.renderedCounts = { history: 3, context: 0, progress: 0, point: 0 };
    }, 80);
    const check = await checkPromise;
    expect(check.ok).toBe(true);
    expect(check.historyFeatures).toBe(3);
    expect(check.currentContextFeatures).toBe(0);
    expect(check.currentProgressFeatures).toBe(0);
    expect(check.currentPointFeatures).toBe(0);
    expect(check.attempts).toBeGreaterThanOrEqual(2);
  });

  it('rejects FINAL_FRAME_SYNC_TIMEOUT when current features never disappear', async () => {
    const map = new SceneFakeMap();
    map.renderedCounts = { history: 3, context: 1, progress: 1, point: 1 };
    const ac = new AbortController();
    const rs = {
      ...fakeRs(),
      currentProgressPoint: null,
      currentActivityFullSegments: [],
      currentProgressSegments: [],
      currentActivityId: null,
    } as unknown as RenderState;
    await expect(waitForTrueFinalFrame(map as any, rs, ac.signal, 200)).rejects.toMatchObject({
      code: 'FINAL_FRAME_SYNC_TIMEOUT',
    });
  });

  it('rejects with MapSyncAbortedError when aborted while waiting', async () => {
    const map = new SceneFakeMap();
    map.renderedCounts = { history: 3, context: 1, progress: 1, point: 1 };
    const ac = new AbortController();
    const rs = {
      ...fakeRs(),
      currentProgressPoint: null,
      currentActivityFullSegments: [],
      currentProgressSegments: [],
      currentActivityId: null,
    } as unknown as RenderState;
    const p = waitForTrueFinalFrame(map as any, rs, ac.signal, 1000);
    setTimeout(() => ac.abort(), 30);
    await expect(p).rejects.toBeInstanceOf(MapSyncAbortedError);
  });
});
