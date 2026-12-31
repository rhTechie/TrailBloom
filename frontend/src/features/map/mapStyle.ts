// Shared basemap style builder for MapView and the export runner (new review spec 3.2).
// Default vector mode: fetch the configured style entry (OpenFreeMap Positron), keep its real
// vector sources but regenerate a dark, high-contrast layer set:
//   background, urban landuse, water, waterway, road hierarchy, boundary, real labels.
// Labels use the real OpenMapTiles source-layers place / water_name / transportation_name and
// the style's glyph endpoint. Without glyphs the route remains visible on a label-free map and
// LABEL_GLYPHS_UNAVAILABLE is recorded. Raster is explicit opt-in and receives a dark treatment.
import type { AppConfig } from '../../shared/types/api';

export const MAP_BACKGROUND_COLOR = '#071923';
export const URBAN_COLOR = '#0B2634';
export const WATER_COLOR = '#064B61';
export const WATERWAY_COLOR = '#147A91';
export const ROAD_MAJOR_COLOR = '#2E5C6B';
export const ROAD_MINOR_COLOR = '#1C3E4B';
export const ROAD_OPACITY = 0.9;
export const ROAD_MIN_ZOOM = 8;
export const LABEL_TEXT_COLOR = '#B9D8DE';
export const LABEL_HALO_COLOR = '#071923';
export const LABEL_HALO_WIDTH = 1.5;
export const BOUNDARY_COLOR = '#2A4E5A';
export const LABEL_GLYPHS_UNAVAILABLE = 'LABEL_GLYPHS_UNAVAILABLE';
export const LABEL_LAYERS_UNAVAILABLE = 'LABEL_LAYERS_UNAVAILABLE';
export const ROAD_CLASSES_MAJOR = ['motorway', 'trunk', 'primary'] as const;
export const ROAD_CLASSES_MINOR = ['secondary', 'tertiary', 'minor', 'service'] as const;
export const ALLOWED_VECTOR_SOURCE_LAYERS = [
  'water',
  'waterway',
  'landuse',
  'transportation',
  'boundary',
  'place',
  'water_name',
  'transportation_name',
  'park',
  'mountain_peak',
] as const;
export const LABEL_SOURCE_LAYERS = [
  'place',
  'water_name',
  'transportation_name',
  'park',
  'mountain_peak',
] as const;
export const LABEL_LAYER_IDS = [
  'tb-dark-place-label',
  'tb-dark-place-local-label',
  'tb-dark-water-label',
  'tb-dark-waterway-label',
  'tb-dark-road-label',
] as const;
export const OPTIONAL_LABEL_LAYER_IDS = ['tb-dark-park-label', 'tb-dark-mountain-label'] as const;
export const ALL_LABEL_LAYER_IDS = [...LABEL_LAYER_IDS, ...OPTIONAL_LABEL_LAYER_IDS] as const;

export const ROAD_WIDTH_EXPRESSION: any = [
  'interpolate',
  ['linear'],
  ['zoom'],
  8,
  ['match', ['get', 'class'], 'motorway', 0.7, 'trunk', 0.65, 'primary', 0.6, 0.35],
  11,
  ['match', ['get', 'class'], 'motorway', 1.5, 'trunk', 1.4, 'primary', 1.3, 0.75],
  14,
  ['match', ['get', 'class'], 'motorway', 3.0, 'trunk', 2.7, 'primary', 2.5, 1.35],
];
export const WATERWAY_WIDTH_EXPRESSION: any = [
  'interpolate',
  ['linear'],
  ['zoom'],
  8, 0.6,
  14, 1.7,
];
export const ROAD_COLOR_EXPRESSION: any = [
  'match',
  ['get', 'class'],
  'motorway', ROAD_MAJOR_COLOR,
  'trunk', ROAD_MAJOR_COLOR,
  'primary', ROAD_MAJOR_COLOR,
  ROAD_MINOR_COLOR,
];
export const ROAD_FILTER: any = [
  'match',
  ['get', 'class'],
  'motorway', true,
  'trunk', true,
  'primary', true,
  'secondary', true,
  'tertiary', true,
  'minor', true,
  'service', true,
  false,
];
export const URBAN_FILTER: any = [
  'match',
  ['get', 'class'],
  'residential', true,
  'commercial', true,
  'industrial', true,
  'retail', true,
  'hospital', true,
  'school', true,
  'university', true,
  'college', true,
  'kindergarten', true,
  false,
];
// First non-empty string among name:zh-Hans / name:zh / name. `coalesce` alone would stop at
// an empty string, so each candidate is guarded with an explicit emptiness test.
export const DISPLAY_NAME_FIELD: any = [
  'case',
  ['!=', ['to-string', ['coalesce', ['get', 'name:zh-Hans'], '']], ''],
  ['get', 'name:zh-Hans'],
  [
    'case',
    ['!=', ['to-string', ['coalesce', ['get', 'name:zh'], '']], ''],
    ['get', 'name:zh'],
    ['get', 'name'],
  ],
];
export const PLACE_MAIN_FILTER: any = [
  'match',
  ['get', 'class'],
  'state', true,
  'county', true,
  'city', true,
  false,
];
export const PLACE_LOCAL_FILTER: any = [
  'match',
  ['get', 'class'],
  'town', true,
  'village', true,
  'hamlet', true,
  'suburb', true,
  'quarter', true,
  'neighbourhood', true,
  'locality', true,
  'island', true,
  'islet', true,
  false,
];
export const PARK_LABEL_FILTER: any = [
  'match',
  ['get', 'class'],
  'park', true,
  'nature_reserve', true,
  'garden', true,
  'stadium', true,
  'theme_park', true,
  false,
];
export const MOUNTAIN_LABEL_FILTER: any = [
  'match',
  ['geometry-type'],
  'Point', true,
  'MultiPoint', true,
  false,
];
export const LOCAL_PLACE_MIN_ZOOM = 9.5;
export const WATER_POINT_FILTER: any = [
  'match',
  ['geometry-type'],
  'Point', true,
  'MultiPoint', true,
  false,
];
export const WATERWAY_LINE_FILTER: any = [
  'match',
  ['geometry-type'],
  'LineString', true,
  'MultiLineString', true,
  false,
];
export const ROAD_LABEL_FILTER: any = [
  'match',
  ['get', 'class'],
  'motorway', true,
  'trunk', true,
  'primary', true,
  'secondary', true,
  'tertiary', true,
  false,
];
const LABEL_PAINT = {
  'text-color': LABEL_TEXT_COLOR,
  'text-halo-color': LABEL_HALO_COLOR,
  'text-halo-width': LABEL_HALO_WIDTH,
  'text-halo-blur': 0.2,
};

export class MapStyleError extends Error {
  code: string;
  stage: string;
  constructor(code: string, stage: string, message: string) {
    super(message);
    this.name = 'MapStyleError';
    this.code = code;
    this.stage = stage;
  }
}

export interface BuiltMapStyle {
  style: Record<string, any>;
  attribution: string;
  sourceType: 'vector' | 'raster';
  sourceIds: string[];
  /** Vector source-layers actually present and drawn. */
  sourceLayers: string[];
  /** Real vector label layers that were added (empty when glyphs/layers are unavailable). */
  labelLayers: string[];
  /** 'ready' or LABEL_GLYPHS_UNAVAILABLE / LABEL_LAYERS_UNAVAILABLE. */
  labelStatus: string;
  glyphsUrl: string | null;
  /** Human readable summary recorded in export manifests. */
  summary: string;
}

const STYLE_FETCH_TIMEOUT_MS = 20000;
const TILEJSON_FETCH_TIMEOUT_MS = 15000;

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&copy;/gi, '©')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, code) => String.fromCodePoint(parseInt(code, 16)))
    .trim();
}

function mergeAttribution(parts: string[]): string {
  const out: string[] = [];
  for (const p of parts) {
    const clean = (p || '').trim();
    if (!clean) continue;
    if (out.includes(clean)) continue;
    out.push(clean);
  }
  return out.join(' | ');
}

async function fetchJson(
  url: string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onExternalAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      mode: 'cors',
      signal: ctrl.signal,
      credentials: 'omit',
    });
    if (!res.ok) {
      throw new MapStyleError(
        'MAP_SOURCE_HTTP_ERROR',
        'fetch',
        `底图资源返回 HTTP ${res.status}：${url}`,
      );
    }
    return await res.json();
  } catch (err: any) {
    if (err instanceof MapStyleError) throw err;
    const aborted = ctrl.signal.aborted;
    throw new MapStyleError(
      aborted ? 'MAP_SOURCE_TIMEOUT' : 'MAP_SOURCE_FETCH_FAILED',
      'fetch',
      `底图资源请求失败（${url}）：${err?.message || String(err)}`,
    );
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Fetch with one automatic retry for transient network/timeout/5xx failures. Cold OpenFreeMap
 * fetches occasionally abort; a user-visible fallback should not depend on a single attempt.
 * 4xx responses are deterministic and are not retried.
 */
async function fetchJsonWithRetry(
  url: string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  attempts = 2,
): Promise<any> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fetchJson(url, timeoutMs, externalSignal);
    } catch (err) {
      lastErr = err;
      if (externalSignal?.aborted) throw err;
      const isHttp4xx =
        err instanceof MapStyleError && /^底图资源返回 HTTP 4\d\d/.test(err.message);
      if (isHttp4xx || attempt === attempts - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 450));
    }
  }
  throw lastErr;
}

/** Extract vector sources that actually carry a URL/tiles array. */
export function vectorSourcesFromStyle(styleJson: any): Array<{ id: string; source: any }> {
  const out: Array<{ id: string; source: any }> = [];
  const sources = styleJson && typeof styleJson === 'object' ? styleJson.sources : null;
  if (!sources || typeof sources !== 'object') return out;
  for (const [id, source] of Object.entries<any>(sources)) {
    if (!source || source.type !== 'vector') continue;
    const hasUrl = typeof source.url === 'string' && source.url.length > 0;
    const hasTiles = Array.isArray(source.tiles) && source.tiles.length > 0;
    if (hasUrl || hasTiles) out.push({ id, source });
  }
  return out;
}

function buildLabelLayers(layerSource: Record<string, string>, glyphsUrl: string): any[] {
  const layers: any[] = [];
  if (layerSource.place) {
    layers.push({
      id: 'tb-dark-place-label',
      type: 'symbol',
      source: layerSource.place,
      'source-layer': 'place',
      minzoom: 8,
      filter: PLACE_MAIN_FILTER,
      layout: {
        'text-field': DISPLAY_NAME_FIELD,
        'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 8, 11, 11, 13, 14, 16],
        'text-max-width': 7,
        'text-padding': 5,
        'text-allow-overlap': false,
        'text-ignore-placement': false,
        'symbol-sort-key': ['coalesce', ['get', 'rank'], 99],
      },
      paint: LABEL_PAINT,
    });
    layers.push({
      id: 'tb-dark-place-local-label',
      type: 'symbol',
      source: layerSource.place,
      'source-layer': 'place',
      minzoom: LOCAL_PLACE_MIN_ZOOM,
      filter: PLACE_LOCAL_FILTER,
      layout: {
        'text-field': DISPLAY_NAME_FIELD,
        'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 10, 10.5, 14, 13],
        'text-max-width': 6,
        'text-padding': 4,
        'text-allow-overlap': false,
        'text-ignore-placement': false,
        'symbol-sort-key': ['coalesce', ['get', 'rank'], 99],
      },
      paint: LABEL_PAINT,
    });
  }
  if (layerSource.water_name) {
    layers.push({
      id: 'tb-dark-water-label',
      type: 'symbol',
      source: layerSource.water_name,
      'source-layer': 'water_name',
      minzoom: 8,
      filter: WATER_POINT_FILTER,
      layout: {
        'text-field': DISPLAY_NAME_FIELD,
        'text-font': ['Noto Sans Italic'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 8, 11, 13, 14],
        'text-max-width': 8,
        'text-padding': 5,
        'text-allow-overlap': false,
        'text-ignore-placement': false,
      },
      paint: LABEL_PAINT,
    });
    layers.push({
      id: 'tb-dark-waterway-label',
      type: 'symbol',
      source: layerSource.water_name,
      'source-layer': 'water_name',
      minzoom: 9,
      filter: WATERWAY_LINE_FILTER,
      layout: {
        'symbol-placement': 'line',
        'text-field': DISPLAY_NAME_FIELD,
        'text-font': ['Noto Sans Italic'],
        'text-size': 11,
        'text-max-width': 8,
        'text-padding': 4,
        'text-allow-overlap': false,
        'text-ignore-placement': false,
        'symbol-spacing': 420,
      },
      paint: LABEL_PAINT,
    });
  }
  if (layerSource.park) {
    layers.push({
      id: 'tb-dark-park-label',
      type: 'symbol',
      source: layerSource.park,
      'source-layer': 'park',
      minzoom: 11,
      filter: PARK_LABEL_FILTER,
      layout: {
        'text-field': DISPLAY_NAME_FIELD,
        'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 11, 10.5, 14, 12.5],
        'text-max-width': 6,
        'text-padding': 4,
        'text-allow-overlap': false,
        'text-ignore-placement': false,
        'symbol-sort-key': ['coalesce', ['get', 'rank'], 99],
      },
      paint: LABEL_PAINT,
    });
  }
  if (layerSource.mountain_peak) {
    layers.push({
      id: 'tb-dark-mountain-label',
      type: 'symbol',
      source: layerSource.mountain_peak,
      'source-layer': 'mountain_peak',
      minzoom: 9.5,
      filter: MOUNTAIN_LABEL_FILTER,
      layout: {
        'text-field': DISPLAY_NAME_FIELD,
        'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 10, 10.5, 14, 12.5],
        'text-max-width': 6,
        'text-padding': 4,
        'text-allow-overlap': false,
        'text-ignore-placement': false,
        'symbol-sort-key': ['coalesce', ['get', 'rank'], 99],
      },
      paint: LABEL_PAINT,
    });
  }
  if (layerSource.transportation_name) {
    layers.push({
      id: 'tb-dark-road-label',
      type: 'symbol',
      source: layerSource.transportation_name,
      'source-layer': 'transportation_name',
      minzoom: 11,
      filter: ROAD_LABEL_FILTER,
      layout: {
        'symbol-placement': 'line',
        'text-field': DISPLAY_NAME_FIELD,
        'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 11, 10.5, 14, 13],
        'text-max-width': 8,
        'text-padding': 4,
        'text-allow-overlap': false,
        'text-ignore-placement': false,
        'symbol-spacing': 360,
      },
      paint: LABEL_PAINT,
    });
  }
  // Attach glyphs only when at least one label layer exists.
  if (!layers.length) return [];
  // The caller adds `glyphs` to the style; keeping this helper free of unused state makes it
  // easy to unit test. `glyphsUrl` is intentionally validated by the caller.
  void glyphsUrl;
  return layers;
}

/**
 * Pure helper: build the dark style from an already-fetched style JSON and per-source TileJSON
 * (or null when unavailable). Keeps real vector sources only; never inherits layers.
 * Returns null when no allowed source-layer can be drawn.
 */
export function createLiteVectorStyle(
  styleJson: any,
  tileJsonBySource: Record<string, any | null>,
  fallbackAttribution = '',
): BuiltMapStyle | null {
  const vectorSources = vectorSourcesFromStyle(styleJson);
  if (!vectorSources.length) return null;
  const keptSources: Record<string, any> = {};
  const layerSource: Record<string, string> = {};
  const sourceLayersFound: string[] = [];
  const attributionParts: string[] = [];

  for (const { id, source } of vectorSources) {
    const tileJson = tileJsonBySource[id] || null;
    const layers: string[] = Array.isArray(tileJson?.vector_layers)
      ? tileJson.vector_layers.map((l: any) => String(l?.id || '')).filter(Boolean)
      : [];
    const hasUsableLayer = layers.some((l) => (ALLOWED_VECTOR_SOURCE_LAYERS as readonly string[]).includes(l));
    // Sources without TileJSON are treated as unknown; only keep them if no better source exists
    // (their layer list is assumed to be the standard OpenMapTiles set).
    const assumed = !tileJson && !!source.url;
    const usable = hasUsableLayer || assumed;
    if (!usable) continue;
    const kept: any = { type: 'vector' };
    if (source.url) kept.url = source.url;
    if (source.tiles) kept.tiles = source.tiles;
    if (typeof source.minzoom === 'number') kept.minzoom = source.minzoom;
    if (typeof source.maxzoom === 'number') kept.maxzoom = source.maxzoom;
    if (typeof source.bounds === 'number' || Array.isArray(source.bounds)) kept.bounds = source.bounds;
    const srcAttr = source.attribution || tileJson?.attribution || '';
    if (srcAttr) kept.attribution = srcAttr;
    if (tileJson?.attribution) attributionParts.push(String(tileJson.attribution));
    else if (source.attribution) attributionParts.push(String(source.attribution));
    keptSources[id] = kept;
    for (const l of ALLOWED_VECTOR_SOURCE_LAYERS) {
      if (assumed || layers.includes(l)) {
        if (!(l in layerSource)) layerSource[l] = id;
      }
    }
  }
  if (!Object.keys(keptSources).length) return null;

  const layers: any[] = [
    {
      id: 'tb-dark-background',
      type: 'background',
      paint: { 'background-color': MAP_BACKGROUND_COLOR },
    },
  ];
  if (layerSource.landuse) {
    layers.push({
      id: 'tb-dark-urban',
      type: 'fill',
      source: layerSource.landuse,
      'source-layer': 'landuse',
      filter: URBAN_FILTER,
      paint: { 'fill-color': URBAN_COLOR, 'fill-opacity': 0.85 },
    });
  }
  if (layerSource.water) {
    layers.push({
      id: 'tb-dark-water',
      type: 'fill',
      source: layerSource.water,
      'source-layer': 'water',
      paint: { 'fill-color': WATER_COLOR, 'fill-opacity': 1 },
    });
  }
  if (layerSource.waterway) {
    layers.push({
      id: 'tb-dark-waterway',
      type: 'line',
      source: layerSource.waterway,
      'source-layer': 'waterway',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': WATERWAY_COLOR,
        'line-width': WATERWAY_WIDTH_EXPRESSION,
        'line-opacity': 0.95,
      },
    });
  }
  if (layerSource.transportation) {
    layers.push({
      id: 'tb-dark-roads',
      type: 'line',
      source: layerSource.transportation,
      'source-layer': 'transportation',
      minzoom: ROAD_MIN_ZOOM,
      filter: ROAD_FILTER,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ROAD_COLOR_EXPRESSION,
        'line-width': ROAD_WIDTH_EXPRESSION,
        'line-opacity': ROAD_OPACITY,
      },
    });
  }
  if (layerSource.boundary) {
    layers.push({
      id: 'tb-dark-boundary',
      type: 'line',
      source: layerSource.boundary,
      'source-layer': 'boundary',
      filter: [
        'all',
        ['<=', ['get', 'admin_level'], 4],
        ['!=', ['get', 'maritime'], 1],
      ],
      layout: { 'line-join': 'round' },
      paint: {
        'line-color': BOUNDARY_COLOR,
        'line-width': ['interpolate', ['linear'], ['zoom'], 4, 0.4, 10, 1.1],
        'line-opacity': 0.55,
        'line-dasharray': [3, 2],
      },
    });
  }

  const glyphsUrl =
    typeof styleJson?.glyphs === 'string' && styleJson.glyphs.trim() ? styleJson.glyphs.trim() : null;
  let labelLayers: string[] = [];
  let labelStatus = 'ready';
  if (!glyphsUrl) {
    labelStatus = LABEL_GLYPHS_UNAVAILABLE;
  } else {
    const labelSpecs = buildLabelLayers(layerSource, glyphsUrl);
    if (!labelSpecs.length) {
      labelStatus = LABEL_LAYERS_UNAVAILABLE;
    } else {
      layers.push(...labelSpecs);
      labelLayers = labelSpecs.map((l) => String(l.id));
    }
  }

  for (const l of ALLOWED_VECTOR_SOURCE_LAYERS) {
    if (!layerSource[l]) continue;
    const isLabelLayer = (LABEL_SOURCE_LAYERS as readonly string[]).includes(l);
    if (isLabelLayer && !labelLayers.length) continue;
    sourceLayersFound.push(l);
  }
  if (!sourceLayersFound.length) return null;

  const style: Record<string, any> = {
    version: 8,
    name: 'TrailBloom Dark',
    sources: keptSources,
    layers,
  };
  if (glyphsUrl && labelLayers.length) style.glyphs = glyphsUrl;

  const attribution = mergeAttribution(
    attributionParts.length ? attributionParts : [fallbackAttribution],
  );
  const labelNote =
    labelStatus === 'ready'
      ? `labels=${labelLayers.join(',')}`
      : `labelStatus=${labelStatus}`;
  return {
    style,
    attribution,
    sourceType: 'vector',
    sourceIds: Object.keys(keptSources),
    sourceLayers: sourceLayersFound,
    labelLayers,
    labelStatus,
    glyphsUrl: glyphsUrl && labelLayers.length ? glyphsUrl : null,
    summary: `vector dark style regenerated: sourceLayers=${sourceLayersFound.join(',')} ${labelNote}`,
  };
}

/** Explicitly enabled raster fallback with the required dark treatment. */
export function buildRasterMapStyle(config: AppConfig): BuiltMapStyle {
  const attribution = config.map.attribution || '© OpenStreetMap contributors';
  const tileUrl = config.map.tileUrl;
  const style = {
    version: 8,
    name: 'TrailBloom Raster Dark',
    sources: {
      basemap: {
        type: 'raster',
        tiles: [tileUrl],
        tileSize: config.map.tileSize || 256,
        attribution,
        maxzoom: 19,
      },
    },
    layers: [
      {
        id: 'tb-dark-background',
        type: 'background',
        paint: { 'background-color': MAP_BACKGROUND_COLOR },
      },
      {
        id: 'basemap-layer',
        type: 'raster',
        source: 'basemap',
        paint: {
          'raster-opacity': 0.62,
          'raster-saturation': -0.75,
          'raster-contrast': 0.05,
          'raster-brightness-min': 0.0,
          'raster-brightness-max': 0.6,
        },
      },
    ],
  };
  return {
    style,
    attribution,
    sourceType: 'raster',
    sourceIds: ['basemap'],
    sourceLayers: [],
    labelLayers: [],
    labelStatus: 'RASTER_NO_VECTOR_LABELS',
    glyphsUrl: null,
    summary: 'raster fallback dark (opacity 0.62, saturation -0.75, contrast 0.05, brightness 0..0.6)',
  };
}

const styleCache = new Map<string, Promise<BuiltMapStyle>>();

async function loadVectorMapStyle(
  config: AppConfig,
  externalSignal?: AbortSignal,
): Promise<BuiltMapStyle> {
  const styleUrl = config.map.styleUrl;
  if (!styleUrl) {
    throw new MapStyleError('MAP_STYLE_URL_MISSING', 'config', '矢量底图未配置 styleUrl');
  }
  const styleJson = await fetchJsonWithRetry(styleUrl, STYLE_FETCH_TIMEOUT_MS, externalSignal, 2);
  const vectorSources = vectorSourcesFromStyle(styleJson);
  if (!vectorSources.length) {
    throw new MapStyleError('NO_VECTOR_SOURCE', 'style', '样式入口中没有可用的矢量数据源');
  }
  const tileJsonBySource: Record<string, any | null> = {};
  let successfulTileJson = 0;
  for (const { id, source } of vectorSources) {
    if (typeof source.url === 'string' && source.url) {
      try {
        tileJsonBySource[id] = await fetchJsonWithRetry(
          source.url,
          TILEJSON_FETCH_TIMEOUT_MS,
          externalSignal,
          2,
        );
        successfulTileJson += 1;
      } catch (err) {
        tileJsonBySource[id] = null;
      }
    } else {
      tileJsonBySource[id] = null;
    }
  }
  const built = createLiteVectorStyle(styleJson, tileJsonBySource, config.map.attribution || '');
  if (!built) {
    throw new MapStyleError(
      'NO_ALLOWED_VECTOR_LAYERS',
      'style',
      successfulTileJson
        ? '矢量数据源中缺少 water/waterway/transportation 等可用图层'
        : '无法读取矢量数据源的 TileJSON，缺少可用的 water/waterway/transportation 等图层',
    );
  }
  return built;
}

/** Build (and cache) the shared basemap style for the current config. */
export async function buildMapStyle(
  config: AppConfig,
  options: { signal?: AbortSignal } = {},
): Promise<BuiltMapStyle> {
  const sourceType = (config.map.sourceType || 'vector').toLowerCase();
  if (sourceType === 'raster') {
    return buildRasterMapStyle(config);
  }
  const key = `${sourceType}|${config.map.styleUrl || ''}|${config.map.attribution || ''}|${config.map.tileUrl || ''}`;
  let pending = styleCache.get(key);
  if (!pending) {
    pending = loadVectorMapStyle(config, options.signal);
    styleCache.set(key, pending);
    pending.catch(() => {
      if (styleCache.get(key) === pending) styleCache.delete(key);
    });
  }
  return pending;
}

/** Test/debug helper: clear cached styles (e.g. after retry). */
export function clearMapStyleCache() {
  styleCache.clear();
}

/** Attribution text safe for the canvas overlay (HTML stripped). */
export function attributionText(built: Pick<BuiltMapStyle, 'attribution'>, fallback = ''): string {
  return stripHtml(built.attribution || fallback || '');
}
