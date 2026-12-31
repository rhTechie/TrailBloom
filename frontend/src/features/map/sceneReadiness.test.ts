// Scene readiness tests: delayed tiles/glyphs, 403 + retry, hot cache, empty_verified,
// rendered-label verification / collision retries and cancellation cleanup.
import { describe, expect, it } from 'vitest';
import { LABEL_LAYER_IDS } from './mapStyle';
import {
  SceneReadinessAbortedError,
  SceneReadinessTimeoutError,
  detectGlyphFailure,
  prepareSceneReadiness,
  type SceneKey,
} from './sceneReadiness';

const KEY: SceneKey = {
  snapshotVersion: 'v1',
  sceneId: 'activity-1',
  viewportVersion: 1,
  styleVersion: 'style-1',
  displayCrs: 'WGS84',
};

const CAMERA = {
  center: [118.78, 32.04] as [number, number],
  zoom: 12,
  bearing: 0,
  pitch: 0,
  phase: 'local' as const,
};

class ReadinessFakeMap {
  listeners = new Map<string, Set<(e: any) => void>>();
  view = { lng: 0, lat: 0, zoom: 0 };
  sourcesLoaded = new Set<string>(['basemap']);
  tilesLoaded = true;
  renderAuto = true;
  featuresByLayer: Record<string, any[]> = {
    place: [
      {
        id: 1,
        geometry: { type: 'Point', coordinates: [118.78, 32.04] },
        properties: { class: 'city', name: '南京市', 'name:zh-Hans': '南京市' },
      },
      {
        id: 2,
        geometry: { type: 'Point', coordinates: [118.77, 32.06] },
        properties: { class: 'suburb', name: '鼓楼区', 'name:zh-Hans': '鼓楼区' },
      },
    ],
    water_name: [
      {
        id: 3,
        geometry: { type: 'Point', coordinates: [118.79, 32.03] },
        properties: { class: 'lake', name: '玄武湖', 'name:zh-Hans': '玄武湖' },
      },
    ],
  };
  renderedByLayer: Record<string, string[]> = {
    'tb-dark-place-label': ['南京市'],
    'tb-dark-place-local-label': ['鼓楼区'],
    'tb-dark-water-label': ['玄武湖'],
  };
  filters = new Map<string, any>();
  layouts = new Map<string, any>();
  filterCalls = 0;
  repaints = 0;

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
    for (const fn of Array.from(this.listeners.get(ev) || [])) fn(p);
  }
  getCenter() {
    return { lng: this.view.lng, lat: this.view.lat };
  }
  getZoom() {
    return this.view.zoom;
  }
  jumpTo(cam: any) {
    this.view = { lng: cam.center[0], lat: cam.center[1], zoom: cam.zoom };
  }
  isSourceLoaded(id: string) {
    return this.sourcesLoaded.has(id);
  }
  areTilesLoaded() {
    return this.tilesLoaded;
  }
  triggerRepaint() {
    this.repaints += 1;
    if (this.renderAuto) setTimeout(() => this.fire('render'), 1);
  }
  getStyle() {
    return {
      layers: [...LABEL_LAYER_IDS].map((id) => ({ id })),
    };
  }
  getLayer(id: string) {
    return LABEL_LAYER_IDS.includes(id as any) ? { id, source: 'openmaptiles' } : undefined;
  }
  getBounds() {
    return { getWest: () => 118.6, getSouth: () => 31.9, getEast: () => 118.95, getNorth: () => 32.2 };
  }
  querySourceFeatures(_source: string, opts: any) {
    return this.featuresByLayer[opts.sourceLayer] || [];
  }
  queryRenderedFeatures(opts: any) {
    const layers: string[] = opts?.layers || [];
    const out: any[] = [];
    for (const layer of layers) {
      for (const name of this.renderedByLayer[layer] || []) {
        out.push({ properties: { 'name:zh-Hans': name } });
      }
    }
    return out;
  }
  setFilter(layerId: string, filter: any) {
    this.filterCalls += 1;
    this.filters.set(layerId, filter);
  }
  setLayoutProperty(layerId: string, prop: string, value: any) {
    this.layouts.set(`${layerId}.${prop}`, value);
  }
}

const ROUTE: Array<[number, number]> = [
  [118.78, 32.04],
  [118.79, 32.03],
];

describe('detectGlyphFailure', () => {
  it('recognises glyph/font errors and ignores unrelated tile errors', () => {
    expect(detectGlyphFailure({ error: new Error('Failed to load glyphs for Noto Sans') })).toBeTruthy();
    expect(
      detectGlyphFailure({ error: { message: 'AJAXError: Not Found https://x/fonts/Noto%20Sans/0-255.pbf' } }),
    ).toBeTruthy();
    expect(detectGlyphFailure({ sourceId: 'basemap', error: new Error('HTTP 403') })).toBeNull();
  });
});

describe('prepareSceneReadiness', () => {
  it('waits for delayed basemap tiles (simulated latency) before reporting ready', async () => {
    const map = new ReadinessFakeMap();
    map.tilesLoaded = false;
    const ac = new AbortController();
    const started = performance.now();
    const promise = prepareSceneReadiness({
      map: map as any,
      key: KEY,
      camera: CAMERA,
      basemapSourceIds: ['basemap'],
      hasLabelLayers: true,
      routeDisplayPoints: ROUTE,
      signal: ac.signal,
      labelGraceMs: 10,
    });
    setTimeout(() => {
      map.tilesLoaded = true;
      map.fire('data', { dataType: 'source', sourceId: 'basemap', tile: { id: 't1' }, isSourceLoaded: true });
      map.fire('idle');
    }, 120);
    const report = await promise;
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(report.basemapReady).toBe(true);
    expect(report.cameraApplied).toBe(true);
    expect(report.labels).toBe('ready');
    expect(report.renderedLabels).toContain('南京市');
    expect(report.visibleLabelNames).toContain('鼓楼区');
    expect(map.listenerCount('error')).toBe(0);
    expect(map.listenerCount('idle')).toBe(0);
  });

  it('passes on a hot cache without requiring a new network tile event', async () => {
    const map = new ReadinessFakeMap();
    map.sourcesLoaded = new Set(['basemap']);
    map.tilesLoaded = true;
    const ac = new AbortController();
    const report = await prepareSceneReadiness({
      map: map as any,
      key: KEY,
      camera: CAMERA,
      basemapSourceIds: ['basemap'],
      hasLabelLayers: true,
      routeDisplayPoints: ROUTE,
      signal: ac.signal,
      labelGraceMs: 5,
    });
    expect(report.basemapReady).toBe(true);
    expect(report.tileEvents).toBe(0);
    expect(report.labels).toBe('ready');
  });

  it('detects a glyph error, retries once and recovers when the second attempt succeeds', async () => {
    const map = new ReadinessFakeMap();
    let glyphAttempts = 0;
    const originalTrigger = map.triggerRepaint.bind(map);
    map.triggerRepaint = () => {
      glyphAttempts += 1;
      originalTrigger();
      if (glyphAttempts === 1) {
        setTimeout(
          () => map.fire('error', { error: new Error('Failed to load glyphs: /fonts/Noto/0-255.pbf 503') }),
          3,
        );
      }
    };
    const ac = new AbortController();
    const report = await prepareSceneReadiness({
      map: map as any,
      key: KEY,
      camera: CAMERA,
      basemapSourceIds: ['basemap'],
      hasLabelLayers: true,
      routeDisplayPoints: ROUTE,
      signal: ac.signal,
      labelGraceMs: 5,
    });
    expect(report.basemapReady).toBe(true);
    expect(report.glyphFailure).toBeNull();
    expect(report.labels).toBe('ready');
    expect(report.basemapRetries + report.labelRetries).toBeGreaterThanOrEqual(1);
  });

  it('reports labels failed with errorStage glyph on persistent glyph failure (not empty_verified)', async () => {
    const map = new ReadinessFakeMap();
    const originalTrigger = map.triggerRepaint.bind(map);
    map.triggerRepaint = () => {
      originalTrigger();
      setTimeout(
        () => map.fire('error', { error: new Error('Failed to load glyphs /fonts/Noto/0-255.pbf') }),
        2,
      );
    };
    const ac = new AbortController();
    const report = await prepareSceneReadiness({
      map: map as any,
      key: KEY,
      camera: CAMERA,
      basemapSourceIds: ['basemap'],
      hasLabelLayers: true,
      routeDisplayPoints: ROUTE,
      signal: ac.signal,
      labelGraceMs: 5,
    });
    expect(report.labels).toBe('failed');
    expect(report.errorStage).toBe('glyph');
    expect(report.glyphFailure).toContain('glyph');
  });

  it('throws BASEMAP_UNAVAILABLE after one retry on persistent 403 tile errors', async () => {
    const map = new ReadinessFakeMap();
    map.tilesLoaded = false;
    const originalTrigger = map.triggerRepaint.bind(map);
    map.triggerRepaint = () => {
      originalTrigger();
      setTimeout(() => map.fire('error', { sourceId: 'basemap', error: new Error('HTTP 403') }), 4);
    };
    const ac = new AbortController();
    await expect(
      prepareSceneReadiness({
        map: map as any,
        key: KEY,
        camera: CAMERA,
        basemapSourceIds: ['basemap'],
        hasLabelLayers: false,
        labelsRequired: false,
        routeDisplayPoints: [],
        signal: ac.signal,
        timeoutMs: 1500,
      }),
    ).rejects.toMatchObject({ name: 'SceneReadinessTimeoutError', code: 'BASEMAP_UNAVAILABLE', stage: 'basemap' });
    expect(map.listenerCount('error')).toBe(0);
  });

  it('marks empty candidates as empty_verified only after resources loaded and restores base filters', async () => {
    const map = new ReadinessFakeMap();
    map.featuresByLayer = {};
    map.renderedByLayer = {};
    const ac = new AbortController();
    const report = await prepareSceneReadiness({
      map: map as any,
      key: KEY,
      camera: CAMERA,
      basemapSourceIds: ['basemap'],
      hasLabelLayers: true,
      routeDisplayPoints: ROUTE,
      signal: ac.signal,
      labelGraceMs: 5,
    });
    expect(report.basemapReady).toBe(true);
    expect(report.labels).toBe('empty_verified');
    expect(report.renderedLabels).toEqual([]);
    expect(report.labelCandidates).toBe(0);
    // Base category filters restored on label layers.
    expect(map.filterCalls).toBeGreaterThanOrEqual(LABEL_LAYER_IDS.length);
  });

  it('fails labels when candidates exist but collision/filtering leaves nothing visible, after retries', async () => {
    const map = new ReadinessFakeMap();
    map.renderedByLayer = {};
    const ac = new AbortController();
    const report = await prepareSceneReadiness({
      map: map as any,
      key: KEY,
      camera: CAMERA,
      basemapSourceIds: ['basemap'],
      hasLabelLayers: true,
      routeDisplayPoints: ROUTE,
      signal: ac.signal,
      labelGraceMs: 5,
    });
    expect(report.labelCandidates).toBeGreaterThan(0);
    expect(report.labels).toBe('failed');
    expect(report.errorStage).toBe('labels_collision');
    expect(report.labelRetries).toBeGreaterThanOrEqual(1);
    // Retry actions applied: road hidden and variable-anchor configured.
    expect(map.layouts.get('tb-dark-place-label.text-variable-anchor')).toEqual([
      'top',
      'bottom',
      'left',
      'right',
    ]);
  });

  it('rejects with SceneReadinessAbortedError when cancelled and detaches listeners', async () => {
    const map = new ReadinessFakeMap();
    map.tilesLoaded = false;
    const ac = new AbortController();
    const p = prepareSceneReadiness({
      map: map as any,
      key: KEY,
      camera: CAMERA,
      basemapSourceIds: ['basemap'],
      hasLabelLayers: true,
      routeDisplayPoints: ROUTE,
      signal: ac.signal,
      timeoutMs: 5000,
    });
    setTimeout(() => ac.abort(), 10);
    await expect(p).rejects.toBeInstanceOf(SceneReadinessAbortedError);
    expect(map.listenerCount('error')).toBe(0);
    expect(map.listenerCount('render')).toBe(0);
  });
});
