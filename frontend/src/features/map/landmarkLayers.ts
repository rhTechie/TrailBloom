// Real-vector landmark selection and collision-friendly capping.
//
// The basemap style keeps real place / water_name / transportation_name (plus optional park /
// mountain_peak) symbol layers. At runtime we query the loaded vector tiles, deduplicate by
// feature id / original name+category / close anchors, enforce category budgets per tier and
// restrict the real symbol layers to the chosen names. MapLibre still performs glyph layout and
// collision detection, so every displayed name comes from the real map source.
import {
  DISPLAY_NAME_FIELD,
  ALL_LABEL_LAYER_IDS,
  LOCAL_PLACE_MIN_ZOOM,
  PARK_LABEL_FILTER,
  MOUNTAIN_LABEL_FILTER,
  PLACE_LOCAL_FILTER,
  PLACE_MAIN_FILTER,
  ROAD_LABEL_FILTER,
  WATER_POINT_FILTER,
  WATERWAY_LINE_FILTER,
  LABEL_LAYER_IDS,
} from './mapStyle';

export const MAX_OVERVIEW_LANDMARKS = 8;
export const MAX_LOCAL_LANDMARKS = 6;
/** Backward-compatible alias for local zoom budget. */
export const MAX_NEARBY_LANDMARKS = MAX_LOCAL_LANDMARKS;
export const LANDMARK_ROUTE_SAMPLE_LIMIT = 2500;
export const LANDMARK_FILTER_UPDATE_THROTTLE_MS = 350;
/** Local zoom threshold: below this the overview budgets (max 8) apply. */
export const LANDMARK_LOCAL_VIEW_MIN_ZOOM = 10.5;
/** Anchors closer than ~90 m inside the same tier are treated as the same label cluster. */
export const LANDMARK_ANCHOR_DEDUPE_DEG = 0.0008;

type LandmarkCategory = 'place' | 'water' | 'road' | 'nature';
export type LandmarkTier = 'city' | 'local' | 'water' | 'nature' | 'road';

interface LayerRule {
  sourceLayer: string;
  category: LandmarkCategory;
  tier: LandmarkTier;
  baseFilter: any;
  minzoom: number;
}

export const LABEL_LAYER_RULES: Record<string, LayerRule> = {
  'tb-dark-place-label': {
    sourceLayer: 'place',
    category: 'place',
    tier: 'city',
    baseFilter: PLACE_MAIN_FILTER,
    minzoom: 8,
  },
  'tb-dark-place-local-label': {
    sourceLayer: 'place',
    category: 'place',
    tier: 'local',
    baseFilter: PLACE_LOCAL_FILTER,
    minzoom: LOCAL_PLACE_MIN_ZOOM,
  },
  'tb-dark-water-label': {
    sourceLayer: 'water_name',
    category: 'water',
    tier: 'water',
    baseFilter: WATER_POINT_FILTER,
    minzoom: 8,
  },
  'tb-dark-waterway-label': {
    sourceLayer: 'water_name',
    category: 'water',
    tier: 'water',
    baseFilter: WATERWAY_LINE_FILTER,
    minzoom: 9,
  },
  'tb-dark-road-label': {
    sourceLayer: 'transportation_name',
    category: 'road',
    tier: 'road',
    baseFilter: ROAD_LABEL_FILTER,
    minzoom: 11,
  },
  'tb-dark-park-label': {
    sourceLayer: 'park',
    category: 'nature',
    tier: 'nature',
    baseFilter: PARK_LABEL_FILTER,
    minzoom: 11,
  },
  'tb-dark-mountain-label': {
    sourceLayer: 'mountain_peak',
    category: 'nature',
    tier: 'nature',
    baseFilter: MOUNTAIN_LABEL_FILTER,
    minzoom: 9.5,
  },
};

export const ALL_LANDMARK_LAYER_IDS = ALL_LABEL_LAYER_IDS as readonly string[];

const MAIN_PLACE_CLASSES = new Set(['state', 'province', 'county', 'city']);
const LOCAL_PLACE_CLASSES = new Set([
  'town',
  'village',
  'hamlet',
  'suburb',
  'quarter',
  'neighbourhood',
  'locality',
  'island',
  'islet',
]);
const ROAD_CLASSES = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);
const PARK_CLASSES = new Set(['park', 'nature_reserve', 'garden', 'stadium', 'theme_park']);

export interface LandmarkCandidate {
  layerId: string;
  name: string;
  category: LandmarkCategory;
  tier?: LandmarkTier;
  anchor: [number, number];
  /** Squared distance in longitude-adjusted degrees; only used for ordering. */
  distance: number;
  rank: number;
  featureId?: string | number | null;
  /** True when the anchor is inside the strict current viewport (not just the margin). */
  viewInside?: boolean;
}

export interface NearbyLandmarkSelection {
  selected: LandmarkCandidate[];
  namesByLayer: Record<string, string[]>;
  candidates: number;
  applied: boolean;
  /** True when the candidate list was empty and base layer filters were restored. */
  baseFilterRestored: boolean;
  /** Stable signature of the final selected filter set. */
  filterSignature: string;
  /** Number of setFilter calls made by this invocation. */
  filterUpdates: number;
  /** Cumulative setFilter calls on this map (monotonic, per map). */
  filterApplyCount: number;
}

export interface NearbyLandmarkOptions {
  max?: number;
  zoom?: number;
  bounds?: [[number, number], [number, number]] | null;
  /** Restore base filters when no candidates exist (default true per current spec). */
  restoreOnEmpty?: boolean;
}

/** First non-empty trimmed string among name:zh-Hans / name:zh / name. */
export function featureName(props: any): string {
  if (!props) return '';
  for (const key of ['name:zh-Hans', 'name:zh', 'name']) {
    const v = props[key];
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

export function landmarkTier(c: Pick<LandmarkCandidate, 'layerId' | 'category' | 'tier'>): LandmarkTier {
  if (c.tier) return c.tier;
  if (c.category === 'water') return 'water';
  if (c.category === 'road') return 'road';
  if (c.category === 'nature') return 'nature';
  return c.layerId === 'tb-dark-place-local-label' ? 'local' : 'city';
}

export function tierForLayer(layerId: string): LandmarkTier {
  return LABEL_LAYER_RULES[layerId]?.tier || 'local';
}

export function categoryForLayer(layerId: string): LandmarkCategory {
  return LABEL_LAYER_RULES[layerId]?.category || 'place';
}

function wrapLonNear(lon: number, refLon: number): number {
  if (!Number.isFinite(lon) || !Number.isFinite(refLon)) return lon;
  return lon + 360 * Math.round((refLon - lon) / 360);
}

function routeReferenceLon(route: ReadonlyArray<readonly [number, number]>): number {
  for (const p of route) {
    if (Number.isFinite(p[0])) return p[0];
  }
  return 0;
}

/**
 * Anchor of a real source feature. For line water features the anchor is the point on the
 * geometry segment closest to the current route (not the middle vertex of the coordinate array),
 * wrapped into the camera's current world copy so antimeridian routes keep working.
 */
export function geometryAnchor(
  geometry: any,
  route: ReadonlyArray<readonly [number, number]> = [],
): [number, number] | null {
  if (!geometry || !Array.isArray(geometry.coordinates)) return null;
  const coords = geometry.coordinates;
  const refLon = routeReferenceLon(route);
  const valid = (c: any): c is [number, number] =>
    Array.isArray(c) && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1]));
  const adjust = (c: [number, number]): [number, number] => [wrapLonNear(c[0], refLon), c[1]];

  const closestToRoute = (lines: Array<Array<[number, number]>>): [number, number] | null => {
    if (!lines.length) return null;
    if (!route.length) return lines[0][0] ? adjust(lines[0][0]) : null;
    const routePts = route
      .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
      .map((p) => [wrapLonNear(p[0], refLon), p[1]] as [number, number]);
    if (!routePts.length) return lines[0][0] ? adjust(lines[0][0]) : null;
    const rLon = routePts[0][0];
    const cosLat = Math.max(0.1, Math.cos((routePts[0][1] * Math.PI) / 180));
    let bestD = Number.POSITIVE_INFINITY;
    let best: [number, number] | null = null;
    for (const line of lines) {
      for (let i = 0; i < line.length; i++) {
        const a = line[i];
        if (i === 0) {
          let dmin = Number.POSITIVE_INFINITY;
          for (const rp of routePts) {
            const dx = (a[0] - rp[0]) * cosLat;
            const dy = a[1] - rp[1];
            const d = dx * dx + dy * dy;
            if (d < dmin) dmin = d;
          }
          if (dmin < bestD) {
            bestD = dmin;
            best = a;
          }
          continue;
        }
        const b = line[i - 1];
        // Closest point on segment a-b to any route vertex.
        const vx = a[0] - b[0];
        const vy = a[1] - b[1];
        const vlen2 = vx * vx + vy * vy;
        for (const rp of routePts) {
          let t = 0;
          if (vlen2 > 0) {
            t = ((rp[0] - b[0]) * vx + (rp[1] - b[1]) * vy) / vlen2;
            t = Math.max(0, Math.min(1, t));
          }
          const qx = b[0] + vx * t;
          const qy = b[1] + vy * t;
          const dx = (qx - rp[0]) * cosLat;
          const dy = qy - rp[1];
          const d = dx * dx + dy * dy;
          if (d < bestD) {
            bestD = d;
            best = [qx, qy];
          }
        }
      }
    }
    void rLon;
    return best ? adjust(best) : lines[0][0] ? adjust(lines[0][0]) : null;
  };

  if (geometry.type === 'Point') {
    return valid(coords) ? adjust([Number(coords[0]), Number(coords[1])]) : null;
  }
  if (geometry.type === 'MultiPoint') {
    const lines = (coords as any[]).filter(valid).map((c) => [[Number(c[0]), Number(c[1])] as [number, number]]);
    return closestToRoute(lines);
  }
  if (geometry.type === 'LineString') {
    const line = (coords as any[]).filter(valid).map((c) => [Number(c[0]), Number(c[1])] as [number, number]);
    return closestToRoute(line.length ? [line] : []);
  }
  if (geometry.type === 'MultiLineString') {
    const lines = (coords as any[])
      .filter(Array.isArray)
      .map((line) => (line as any[]).filter(valid).map((c) => [Number(c[0]), Number(c[1])] as [number, number]))
      .filter((line) => line.length > 0);
    return closestToRoute(lines);
  }
  if (geometry.type === 'Polygon' || geometry.type === 'MultiPolygon') {
    const ring = geometry.type === 'Polygon' ? coords[0] : coords[0]?.[0];
    const first = Array.isArray(ring) ? ring[0] : null;
    return valid(first) ? adjust([Number(first[0]), Number(first[1])]) : null;
  }
  return null;
}

/** Classify a raw source feature into one of the real label layers, respecting minzoom. */
export function labelLayerForFeature(
  sourceLayer: string,
  geometryType: string,
  props: any,
  zoom: number,
): string | null {
  const cls = String(props?.class ?? '');
  if (sourceLayer === 'place') {
    if (zoom >= 8 && MAIN_PLACE_CLASSES.has(cls)) return 'tb-dark-place-label';
    if (zoom >= LOCAL_PLACE_MIN_ZOOM && LOCAL_PLACE_CLASSES.has(cls)) {
      return 'tb-dark-place-local-label';
    }
    return null;
  }
  if (sourceLayer === 'water_name') {
    if (geometryType === 'Point' || geometryType === 'MultiPoint') {
      return zoom >= 8 ? 'tb-dark-water-label' : null;
    }
    if (geometryType === 'LineString' || geometryType === 'MultiLineString') {
      return zoom >= 9 ? 'tb-dark-waterway-label' : null;
    }
    return null;
  }
  if (sourceLayer === 'transportation_name') {
    return zoom >= 11 && ROAD_CLASSES.has(cls) ? 'tb-dark-road-label' : null;
  }
  if (sourceLayer === 'park') {
    return zoom >= 11 && PARK_CLASSES.has(cls) ? 'tb-dark-park-label' : null;
  }
  if (sourceLayer === 'mountain_peak') {
    // OpenMapTiles mountain_peak is a point layer (class peak / volcano ...); no class gate.
    return zoom >= 9.5 && (geometryType === 'Point' || geometryType === 'MultiPoint')
      ? 'tb-dark-mountain-label'
      : null;
  }
  return null;
}

/** Downsample the active route for proximity checks; retains both endpoints. */
export function sampleRouteForLabels(route: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  if (!route.length) return [];
  if (route.length <= LANDMARK_ROUTE_SAMPLE_LIMIT) {
    return route.map((p) => [p[0], p[1]]);
  }
  const stride = Math.ceil(route.length / LANDMARK_ROUTE_SAMPLE_LIMIT);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < route.length; i += stride) out.push([route[i][0], route[i][1]]);
  const last = route[route.length - 1];
  if (last) out.push([last[0], last[1]]);
  return out;
}

/** Squared distance from anchor to the polyline (point-to-segment, lon-adjusted), not vertices. */
export function distanceToRoute(
  anchor: [number, number],
  route: ReadonlyArray<readonly [number, number]>,
): number {
  if (!route.length) return Number.POSITIVE_INFINITY;
  const ref = route[0][0];
  const ax = wrapLonNear(anchor[0], ref);
  const ay = anchor[1];
  const cosLat = Math.max(0.1, Math.cos((anchor[1] * Math.PI) / 180));
  let best = Number.POSITIVE_INFINITY;
  let prevX = wrapLonNear(route[0][0], ref);
  let prevY = route[0][1];
  {
    const dx = (ax - prevX) * cosLat;
    const dy = ay - prevY;
    const d = dx * dx + dy * dy;
    if (d < best) best = d;
  }
  for (let i = 1; i < route.length; i++) {
    const cx = wrapLonNear(route[i][0], ref);
    const cy = route[i][1];
    const vx = cx - prevX;
    const vy = cy - prevY;
    let t = 0;
    const vlen2 = vx * vx + vy * vy;
    if (vlen2 > 0) {
      t = ((ax - prevX) * vx + (ay - prevY) * vy) / vlen2;
      t = Math.max(0, Math.min(1, t));
    }
    const qx = prevX + vx * t;
    const qy = prevY + vy * t;
    const dx = (ax - qx) * cosLat;
    const dy = ay - qy;
    const d = dx * dx + dy * dy;
    if (d < best) best = d;
    prevX = cx;
    prevY = cy;
  }
  return best;
}

function cityBudgetKey(name: string): string {
  const trimmed = name.trim();
  return trimmed.replace(/市$/, '');
}

export function candidateDedupeKey(c: LandmarkCandidate): string {
  const tier = landmarkTier(c);
  const base = tier === 'city' ? cityBudgetKey(c.name) : c.name.trim();
  return `${tier}|${base}`;
}

/** Deduplicate by source feature id, original name+category/tier and close anchors. */
export function dedupeLandmarks(candidates: readonly LandmarkCandidate[]): LandmarkCandidate[] {
  const sorted = candidates
    .slice()
    .sort((a, b) => a.distance - b.distance || a.rank - b.rank || a.name.localeCompare(b.name));
  const seenFeature = new Set<string>();
  const seenName = new Set<string>();
  const kept: LandmarkCandidate[] = [];
  for (const c of sorted) {
    if (c.featureId != null && String(c.featureId) !== '') {
      const fid = `${c.layerId}|${String(c.featureId)}`;
      if (seenFeature.has(fid)) continue;
      seenFeature.add(fid);
    }
    const nameKey = `${c.category}|${candidateDedupeKey(c)}`;
    if (seenName.has(nameKey)) continue;
    let tooClose = false;
    for (const k of kept) {
      if (landmarkTier(k) !== landmarkTier(c)) continue;
      const dx = k.anchor[0] - c.anchor[0];
      const dy = k.anchor[1] - c.anchor[1];
      if (Math.abs(dx) <= LANDMARK_ANCHOR_DEDUPE_DEG && Math.abs(dy) <= LANDMARK_ANCHOR_DEDUPE_DEG) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;
    seenName.add(nameKey);
    kept.push(c);
  }
  return kept;
}

/**
 * Pick a visible label set with semantic dedupe and category budgets.
 * Overview: up to 8 (1 city, 2–4 local, 1 water, rest by availability, road max 1).
 * Local zoom: up to 6 (1–2 local, 1 water, then city / neighbour landmarks, road max 1).
 * A city never crowds out all local names when local candidates exist.
 */
export function selectNearbyLandmarks(
  candidates: readonly LandmarkCandidate[],
  opts: { max?: number; zoom?: number } = {},
): LandmarkCandidate[] {
  const zoom = opts.zoom ?? 10;
  const localView = zoom >= LANDMARK_LOCAL_VIEW_MIN_ZOOM;
  const cap = localView ? MAX_LOCAL_LANDMARKS : MAX_OVERVIEW_LANDMARKS;
  const max = Math.max(1, Math.min(opts.max ?? cap, cap));
  const deduped = dedupeLandmarks(candidates).sort(
    (a, b) => Number(a.viewInside === false) - Number(b.viewInside === false),
  );
  const selected: LandmarkCandidate[] = [];
  const used = new Set<LandmarkCandidate>();
  const tierOf = (c: LandmarkCandidate) => landmarkTier(c);
  const take = (pred: (c: LandmarkCandidate) => boolean, limit: number): number => {
    let n = 0;
    for (const c of deduped) {
      if (n >= limit || selected.length >= max) break;
      if (used.has(c)) continue;
      if (!pred(c)) continue;
      used.add(c);
      selected.push(c);
      n += 1;
    }
    return n;
  };
  const isLocal = (c: LandmarkCandidate) => tierOf(c) === 'local';
  const isCity = (c: LandmarkCandidate) => tierOf(c) === 'city';
  const isWater = (c: LandmarkCandidate) => tierOf(c) === 'water';
  const isNature = (c: LandmarkCandidate) => tierOf(c) === 'nature';
  const isRoad = (c: LandmarkCandidate) => tierOf(c) === 'road';

  const fillByTier = (pred: (c: LandmarkCandidate) => boolean) => {
    for (const c of deduped) {
      if (selected.length >= max) break;
      if (used.has(c) || !pred(c)) continue;
      used.add(c);
      selected.push(c);
    }
  };
  if (localView) {
    take(isLocal, 2);
    take(isWater, 1);
    take(isCity, 1);
    take(isNature, 1);
    // Fill remaining: more local names first, then nature/water, then extra cities; a single
    // road slot is respected at the end (never a second road).
    take(isLocal, Math.max(0, 4 - selected.filter(isLocal).length));
    fillByTier(isLocal);
    fillByTier(isNature);
    fillByTier(isWater);
    fillByTier(isCity);
    if (selected.length < max && selected.filter(isRoad).length === 0) take(isRoad, 1);
  } else {
    take(isCity, 1);
    take(isLocal, 4);
    take(isWater, 1);
    take(isNature, 1);
    // Fill remaining with real available candidates in tier priority; road gets at most 1 slot.
    take(isLocal, max);
    fillByTier(isLocal);
    fillByTier(isNature);
    fillByTier(isWater);
    fillByTier(isCity);
    if (selected.length < max && selected.filter(isRoad).length === 0) take(isRoad, 1);
  }
  return selected.slice(0, max);
}

export function baseFilterForLayer(layerId: string): any {
  return LABEL_LAYER_RULES[layerId]?.baseFilter ?? null;
}

export function buildLandmarkLayerFilter(layerId: string, names: readonly string[]): any {
  const rule = LABEL_LAYER_RULES[layerId];
  if (!rule) return null;
  const list = names.length ? names.slice().sort() : ['__tb_no_landmark__'];
  return ['all', rule.baseFilter, ['in', DISPLAY_NAME_FIELD, ['literal', list]]];
}

export function landmarkFilterSignature(layerId: string, names: readonly string[]): string {
  const sorted = names.slice().sort();
  return `${layerId}|${sorted.length ? sorted.join('\u0001') : '__hidden__'}`;
}

/** Signature for the restored base category filter (distinct from the hidden allow-list). */
export function landmarkBaseFilterSignature(layerId: string): string {
  return `${layerId}|__restored-base__`;
}

function presentLabelLayers(map: any): Set<string> {
  try {
    const style = map.getStyle?.();
    if (style && Array.isArray(style.layers)) {
      return new Set(style.layers.map((l: any) => String(l?.id || '')));
    }
  } catch {
    /* ignore */
  }
  return new Set(ALL_LANDMARK_LAYER_IDS);
}

/** Query real loaded vector tiles; returns candidates plus a small selection. */
export function collectNearbyLandmarks(
  map: any,
  route: ReadonlyArray<readonly [number, number]>,
  opts: NearbyLandmarkOptions = {},
): { candidates: LandmarkCandidate[]; selected: LandmarkCandidate[] } {
  const zoom = opts.zoom ?? Number(map.getZoom?.() ?? 10);
  const bounds = opts.bounds ?? null;
  const sampledRoute = sampleRouteForLabels(route);
  const candidates: LandmarkCandidate[] = [];
  const style = map.getStyle?.();
  if (!style) return { candidates, selected: [] };
  const styleLayerIds = new Set<string>(
    Array.isArray(style.layers) ? style.layers.map((l: any) => String(l?.id || '')) : [],
  );
  for (const layerId of ALL_LANDMARK_LAYER_IDS) {
    const rule = LABEL_LAYER_RULES[layerId];
    if (!rule || zoom < rule.minzoom) continue;
    if (styleLayerIds.size && !styleLayerIds.has(layerId)) continue;
    const layer = map.getLayer?.(layerId);
    const source = layer?.source;
    if (!source) continue;
    let features: any[] = [];
    try {
      features = map.querySourceFeatures?.(source, { sourceLayer: rule.sourceLayer }) || [];
    } catch {
      features = [];
    }
    for (const f of features) {
      const geometry = f?.geometry;
      const geometryType = String(geometry?.type || '');
      const layerFor = labelLayerForFeature(rule.sourceLayer, geometryType, f?.properties, zoom);
      if (layerFor !== layerId) continue;
      const name = featureName(f?.properties);
      if (!name) continue;
      const anchor = geometryAnchor(geometry, sampledRoute);
      if (!anchor || !Number.isFinite(anchor[0]) || !Number.isFinite(anchor[1])) continue;
      let viewInside = true;
      if (bounds) {
        const [[minLon, minLat], [maxLon, maxLat]] = bounds;
        const ref = sampledRoute[0]?.[0] ?? anchor[0];
        const wLon = wrapLonNear(anchor[0], ref);
        const marginLon = (maxLon - minLon) * 0.08;
        const marginLat = (maxLat - minLat) * 0.08;
        // Allow a small margin so nearby district names whose anchor sits just outside the
        // viewport edge (but whose label still renders inside) are eligible; mark them so
        // selection prefers strict-inside candidates and readiness can judge visibility.
        if (
          wLon < minLon - marginLon ||
          wLon > maxLon + marginLon ||
          anchor[1] < minLat - marginLat ||
          anchor[1] > maxLat + marginLat
        ) {
          continue;
        }
        viewInside = wLon >= minLon && wLon <= maxLon && anchor[1] >= minLat && anchor[1] <= maxLat;
      }
      const rankRaw = Number(f?.properties?.rank);
      candidates.push({
        layerId,
        name,
        category: rule.category,
        tier: rule.tier,
        anchor,
        distance: distanceToRoute(anchor, sampledRoute),
        rank: Number.isFinite(rankRaw) ? rankRaw : 99,
        featureId: (f as any)?.id ?? null,
        viewInside,
      });
    }
  }
  const sorted = candidates.slice().sort(
    (a, b) => a.distance - b.distance || a.rank - b.rank || a.name.localeCompare(b.name),
  );
  return { candidates: sorted, selected: selectNearbyLandmarks(sorted, { max: opts.max, zoom }) };
}

interface LandmarkMapRuntimeState {
  signatures: Map<string, string>;
  applyCount: number;
}

const runtimeByMap = new WeakMap<object, LandmarkMapRuntimeState>();

export function getLandmarkFilterState(map: any): { applyCount: number; signatures: Record<string, string> } {
  const state = map && typeof map === 'object' ? runtimeByMap.get(map) : undefined;
  return {
    applyCount: state?.applyCount ?? 0,
    signatures: state ? Object.fromEntries(state.signatures.entries()) : {},
  };
}

function runtimeStateFor(map: any): LandmarkMapRuntimeState {
  let state = runtimeByMap.get(map);
  if (!state) {
    state = { signatures: new Map(), applyCount: 0 };
    runtimeByMap.set(map, state);
  }
  return state;
}

/** Query the names MapLibre actually rendered inside the current viewport. */
export function inspectRenderedLandmarks(
  map: any,
  layerIds: readonly string[] = ALL_LANDMARK_LAYER_IDS,
): {
  visibleNames: string[];
  visibleByLayer: Record<string, string[]>;
  featuresRendered: number;
} {
  const visibleByLayer: Record<string, string[]> = {};
  const all = new Set<string>();
  let featuresRendered = 0;
  for (const layerId of layerIds) {
    const names: string[] = [];
    try {
      const feats = map.queryRenderedFeatures?.({ layers: [layerId] }) || [];
      for (const f of feats) {
        featuresRendered += 1;
        const name = featureName(f?.properties);
        if (!name) continue;
        if (!names.includes(name)) names.push(name);
        all.add(name);
      }
    } catch {
      /* layer may not exist */
    }
    visibleByLayer[layerId] = names;
  }
  return { visibleNames: Array.from(all), visibleByLayer, featuresRendered };
}

/**
 * Restrict the real symbol layers to the selected nearby names. The filter signature is cached
 * per map/layer so identical selections never issue repeated setFilter (no idle loops). With no
 * candidates the base category filters are restored instead of keeping the previous area's
 * allow-list forever.
 */
export function applyNearbyLandmarks(
  map: any,
  route: ReadonlyArray<readonly [number, number]>,
  opts: NearbyLandmarkOptions = {},
): NearbyLandmarkSelection {
  const runtime = runtimeStateFor(map);
  const beforeApplyCount = runtime.applyCount;
  let bounds: NearbyLandmarkOptions['bounds'] = opts.bounds ?? null;
  if (!bounds) {
    try {
      const b = map.getBounds?.();
      if (b) {
        bounds = [
          [b.getWest(), b.getSouth()],
          [b.getEast(), b.getNorth()],
        ];
      }
    } catch {
      bounds = null;
    }
  }
  const { candidates, selected } = collectNearbyLandmarks(map, route, { ...opts, bounds });
  const presentLayers = presentLabelLayers(map);
  const activeLayers = ALL_LANDMARK_LAYER_IDS.filter((id) => presentLayers.has(id));
  const namesByLayer: Record<string, string[]> = {};
  for (const layerId of ALL_LANDMARK_LAYER_IDS) namesByLayer[layerId] = [];
  const restoreOnEmpty = opts.restoreOnEmpty !== false;
  if (!candidates.length) {
    let updates = 0;
    if (restoreOnEmpty) {
      for (const layerId of activeLayers) {
        const signature = landmarkBaseFilterSignature(layerId);
        if (runtime.signatures.get(layerId) === signature) continue;
        try {
          const rule = LABEL_LAYER_RULES[layerId];
          if (rule) {
            map.setFilter?.(layerId, rule.baseFilter);
            runtime.signatures.set(layerId, signature);
            runtime.applyCount += 1;
            updates += 1;
          }
        } catch {
          /* layer may not exist yet */
        }
      }
    }
    return {
      selected: [],
      namesByLayer,
      candidates: 0,
      applied: false,
      baseFilterRestored: updates > 0 || restoreOnEmpty,
      filterSignature: 'empty-verified',
      filterUpdates: updates,
      filterApplyCount: runtime.applyCount - beforeApplyCount,
    };
  }
  for (const c of selected) {
    if (!namesByLayer[c.layerId]) namesByLayer[c.layerId] = [];
    if (!namesByLayer[c.layerId].includes(c.name)) namesByLayer[c.layerId].push(c.name);
  }
  let updates = 0;
  const signatureParts: string[] = [];
  for (const layerId of activeLayers) {
    const names = namesByLayer[layerId] || [];
    const signature = landmarkFilterSignature(layerId, names);
    signatureParts.push(signature);
    if (runtime.signatures.get(layerId) === signature) continue;
    const filter = buildLandmarkLayerFilter(layerId, names);
    const rule = LABEL_LAYER_RULES[layerId];
    if (!filter || !rule) continue;
    try {
      map.setFilter?.(layerId, filter);
      runtime.signatures.set(layerId, signature);
      runtime.applyCount += 1;
      updates += 1;
    } catch {
      /* a layer may not exist yet; next update retries */
    }
  }
  return {
    selected,
    namesByLayer,
    candidates: candidates.length,
    applied: true,
    baseFilterRestored: false,
    filterSignature: signatureParts.join('||'),
    filterUpdates: updates,
    filterApplyCount: runtime.applyCount - beforeApplyCount,
  };
}

/** Hide the lowest-priority road labels for a collision retry round. */
export function hideRoadLabelsForRetry(map: any): boolean {
  const runtime = runtimeStateFor(map);
  const layerId = 'tb-dark-road-label';
  const signature = `${layerId}|__hidden-retry__`;
  if (runtime.signatures.get(layerId) === signature) return false;
  try {
    const rule = LABEL_LAYER_RULES[layerId];
    if (!rule) return false;
    // Hide ALL road labels for the collision retry round (not restore the full base filter).
    map.setFilter?.(layerId, buildLandmarkLayerFilter(layerId, []));
    runtime.signatures.set(layerId, signature);
    runtime.applyCount += 1;
    return true;
  } catch {
    return false;
  }
}

/** Enable a limited variable-anchor layout on place layers for a collision retry round. */
export function enableVariableAnchorForRetry(map: any): boolean {
  let changed = false;
  for (const layerId of ['tb-dark-place-label', 'tb-dark-place-local-label']) {
    try {
      if (typeof map.setLayoutProperty !== 'function') continue;
      if (!map.getLayer?.(layerId)) continue;
      map.setLayoutProperty(layerId, 'text-variable-anchor', ['top', 'bottom', 'left', 'right']);
      changed = true;
    } catch {
      /* ignore */
    }
  }
  return changed;
}

export { LABEL_LAYER_IDS };
