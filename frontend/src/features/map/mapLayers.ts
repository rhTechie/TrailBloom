// Track layers for the dark map (new review spec 3.3). Four semantic layers:
//  - history: completed activities, cyan #33BBD4, ~2.6 px
//  - current context: the active activity's full route, weak cyan #69D7E8, 2 px
//  - current progress: the already drawn prefix, yellow #FFD13B, 5 px + low-alpha halo
//  - current point: two circle layers (halo #FFD13B + core #FFF4A6 with ring)
// Segments stay split; no line is ever drawn between two cache segments.
import type { RenderState } from '../../domain/renderState';

export const SOURCE_IDS = {
  history: 'tb-src-history',
  currentContext: 'tb-src-current-context',
  currentProgress: 'tb-src-current-progress',
  currentPoint: 'tb-src-current-point',
  /** Backward-compatible alias for the yellow progress source. */
  current: 'tb-src-current-progress',
} as const;

export const LAYER_IDS = {
  history: 'tb-history',
  currentContext: 'tb-current-context',
  currentProgressHalo: 'tb-current-progress-halo',
  currentProgress: 'tb-current-progress',
  currentPoint: 'tb-current-point',
  currentPointCore: 'tb-current-point-core',
  /** Backward-compatible alias for the yellow progress layer. */
  current: 'tb-current-progress',
} as const;

export const TRACK_STYLE = {
  history: { color: '#33BBD4', width: 2.6, opacity: 0.95 },
  currentContext: { color: '#69D7E8', width: 2, opacity: 0.42 },
  currentProgress: { color: '#FFD13B', width: 5, opacity: 1 },
  currentProgressHalo: { color: '#FFD13B', width: 11, opacity: 0.22 },
  point: {
    core: '#FFF4A6',
    ring: '#FFD13B',
    halo: '#FFD13B',
    haloRadius: 18,
    haloOpacity: 0.3,
    coreRadius: 7,
    ringWidth: 3,
  },
} as const;

export function coordKey(lon: number, lat: number): string {
  return `${lat.toFixed(7)},${lon.toFixed(7)}`;
}

function mapCoord(coord: number[], lookup?: Map<string, number[]> | null): number[] {
  if (!lookup) return [coord[0], coord[1]];
  const hit = lookup.get(coordKey(coord[0], coord[1]));
  return hit ? [hit[0], hit[1]] : [coord[0], coord[1]];
}

function lineFeatures(
  segments: Array<{ id: string; activityId: string; segmentIndex: number; coordinates: number[][] }>,
  kind: 'history' | 'currentContext' | 'currentProgress',
  lookup: Map<string, number[]> | null,
): any[] {
  const feats: any[] = [];
  for (const seg of segments) {
    if (!seg.coordinates || seg.coordinates.length < 2) continue;
    feats.push({
      type: 'Feature',
      id: `${kind}:${seg.id}`,
      properties: {
        id: seg.id,
        activityId: seg.activityId,
        segmentIndex: seg.segmentIndex,
        kind,
      },
      geometry: {
        type: 'LineString',
        coordinates: seg.coordinates.map((c) => mapCoord(c, lookup)),
      },
    });
  }
  return feats;
}

export interface BuildLayerOptions {
  displayCrs: string;
  convertedLookup?: Map<string, number[]> | null;
  lineScale?: number;
}

export function buildLayerFeatureCollections(rs: RenderState, opts: BuildLayerOptions) {
  const lookup = opts.displayCrs.toUpperCase() === 'GCJ02' ? opts.convertedLookup || null : null;
  const historyFc = {
    type: 'FeatureCollection',
    features: lineFeatures(rs.historySegments, 'history', lookup),
  };
  const contextFc = {
    type: 'FeatureCollection',
    features: lineFeatures(rs.currentActivityFullSegments, 'currentContext', lookup),
  };
  const progressFc = {
    type: 'FeatureCollection',
    features: lineFeatures(rs.currentProgressSegments, 'currentProgress', lookup),
  };
  const pointFeatures: any[] = [];
  const progressPoint = rs.currentProgressPoint;
  if (
    progressPoint &&
    Number.isFinite(progressPoint.longitudeWgs84) &&
    Number.isFinite(progressPoint.latitudeWgs84)
  ) {
    const display = mapCoord(
      [progressPoint.longitudeWgs84, progressPoint.latitudeWgs84],
      lookup,
    );
    pointFeatures.push({
      type: 'Feature',
      id: `currentPoint:${rs.currentActivityId || 'none'}`,
      properties: {
        kind: 'currentPoint',
        activityId: rs.currentActivityId,
        timestampUtcMs: progressPoint.timestampUtcMs,
      },
      geometry: { type: 'Point', coordinates: display },
    });
  }
  const pointFc = { type: 'FeatureCollection', features: pointFeatures };
  return { historyFc, contextFc, progressFc, pointFc, currentFc: progressFc };
}

/** Install the four GeoJSON sources and their layers (idempotent). */
export function addTrackLayersToMap(map: any, opts?: { lineScale?: number }) {
  const lineScale = opts?.lineScale && opts.lineScale > 0 ? opts.lineScale : 1;
  const fcEmpty = { type: 'FeatureCollection', features: [] };
  const ensureSource = (id: string) => {
    if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: fcEmpty });
  };
  ensureSource(SOURCE_IDS.history);
  ensureSource(SOURCE_IDS.currentContext);
  ensureSource(SOURCE_IDS.currentProgress);
  ensureSource(SOURCE_IDS.currentPoint);

  if (!map.getLayer(LAYER_IDS.history)) {
    map.addLayer({
      id: LAYER_IDS.history,
      type: 'line',
      source: SOURCE_IDS.history,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': TRACK_STYLE.history.color,
        'line-width': TRACK_STYLE.history.width * lineScale,
        'line-opacity': TRACK_STYLE.history.opacity,
      },
    });
  }
  if (!map.getLayer(LAYER_IDS.currentContext)) {
    map.addLayer({
      id: LAYER_IDS.currentContext,
      type: 'line',
      source: SOURCE_IDS.currentContext,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': TRACK_STYLE.currentContext.color,
        'line-width': TRACK_STYLE.currentContext.width * lineScale,
        'line-opacity': TRACK_STYLE.currentContext.opacity,
      },
    });
  }
  if (!map.getLayer(LAYER_IDS.currentProgressHalo)) {
    map.addLayer({
      id: LAYER_IDS.currentProgressHalo,
      type: 'line',
      source: SOURCE_IDS.currentProgress,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': TRACK_STYLE.currentProgressHalo.color,
        'line-width': TRACK_STYLE.currentProgressHalo.width * lineScale,
        'line-opacity': TRACK_STYLE.currentProgressHalo.opacity,
        'line-blur': 3 * lineScale,
      },
    });
  }
  if (!map.getLayer(LAYER_IDS.currentProgress)) {
    map.addLayer({
      id: LAYER_IDS.currentProgress,
      type: 'line',
      source: SOURCE_IDS.currentProgress,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': TRACK_STYLE.currentProgress.color,
        'line-width': TRACK_STYLE.currentProgress.width * lineScale,
        'line-opacity': TRACK_STYLE.currentProgress.opacity,
      },
    });
  }
  if (!map.getLayer(LAYER_IDS.currentPoint)) {
    map.addLayer({
      id: LAYER_IDS.currentPoint,
      type: 'circle',
      source: SOURCE_IDS.currentPoint,
      paint: {
        'circle-color': TRACK_STYLE.point.halo,
        'circle-radius': TRACK_STYLE.point.haloRadius * lineScale,
        'circle-opacity': TRACK_STYLE.point.haloOpacity,
        'circle-blur': 0.35,
      },
    });
  }
  if (!map.getLayer(LAYER_IDS.currentPointCore)) {
    map.addLayer({
      id: LAYER_IDS.currentPointCore,
      type: 'circle',
      source: SOURCE_IDS.currentPoint,
      paint: {
        'circle-color': TRACK_STYLE.point.core,
        'circle-radius': TRACK_STYLE.point.coreRadius * lineScale,
        'circle-stroke-color': TRACK_STYLE.point.ring,
        'circle-stroke-width': TRACK_STYLE.point.ringWidth * lineScale,
        'circle-opacity': 1,
      },
    });
  }
}

export interface TrackLayerUpdateState {
  map: any | null;
  historyVersion: string | null;
  contextVersion: string | null;
  progressVersion: string | null;
  pointVersion: string | null;
  /** Backward-compatible alias for progressVersion. */
  currentVersion: string | null;
  historySetDataCount: number;
  contextSetDataCount: number;
  progressSetDataCount: number;
  pointSetDataCount: number;
  /** Backward-compatible alias for progressSetDataCount. */
  currentSetDataCount: number;
  historyFeatureCount: number;
  contextFeatureCount: number;
  progressFeatureCount: number;
  /** Backward-compatible alias for progressFeatureCount. */
  currentFeatureCount: number;
  pointFeatureCount: number;
}

export function createTrackLayerUpdateState(): TrackLayerUpdateState {
  return {
    map: null,
    historyVersion: null,
    contextVersion: null,
    progressVersion: null,
    pointVersion: null,
    currentVersion: null,
    historySetDataCount: 0,
    contextSetDataCount: 0,
    progressSetDataCount: 0,
    pointSetDataCount: 0,
    currentSetDataCount: 0,
    historyFeatureCount: 0,
    contextFeatureCount: 0,
    progressFeatureCount: 0,
    currentFeatureCount: 0,
    pointFeatureCount: 0,
  };
}

export interface TrackLayerUpdateResult {
  historySetData: boolean;
  contextSetData: boolean;
  progressSetData: boolean;
  pointSetData: boolean;
  /** Backward-compatible alias for progressSetData. */
  currentSetData: boolean;
  historyFeatureCount: number;
  contextFeatureCount: number;
  progressFeatureCount: number;
  /** Backward-compatible alias for progressFeatureCount. */
  currentFeatureCount: number;
  pointFeatureCount: number;
  historySetDataCount: number;
  contextSetDataCount: number;
  progressSetDataCount: number;
  pointSetDataCount: number;
  /** Backward-compatible alias for progressSetDataCount. */
  currentSetDataCount: number;
}

function sameVersion(a: string | null, b: string): boolean {
  return a === b;
}

/**
 * Commit only changed sources:
 *  - history when completedCount / snapshot / trim changes
 *  - current context when the active activity or trim changes
 *  - current progress when the active point or trim changes
 *  - current point when the active point or activity changes
 */
export function updateTrackLayersOnMap(
  map: any,
  rs: RenderState,
  opts: BuildLayerOptions,
  state: TrackLayerUpdateState,
): TrackLayerUpdateResult {
  if (state.map !== map) {
    state.map = map;
    state.historyVersion = null;
    state.contextVersion = null;
    state.progressVersion = null;
    state.pointVersion = null;
    state.currentVersion = null;
  }
  const fresh =
    !map.getSource(SOURCE_IDS.history) ||
    !map.getLayer(LAYER_IDS.history) ||
    !map.getSource(SOURCE_IDS.currentPoint) ||
    !map.getLayer(LAYER_IDS.currentPointCore);
  addTrackLayersToMap(map, { lineScale: opts.lineScale });
  if (fresh) {
    state.historyVersion = null;
    state.contextVersion = null;
    state.progressVersion = null;
    state.pointVersion = null;
    state.currentVersion = null;
  }
  let historySetData = false;
  let contextSetData = false;
  let progressSetData = false;
  let pointSetData = false;
  let collections: ReturnType<typeof buildLayerFeatureCollections> | null = null;
  const getCollections = () => {
    if (!collections) collections = buildLayerFeatureCollections(rs, opts);
    return collections;
  };

  if (!sameVersion(state.historyVersion, rs.historyVersion)) {
    const fc = getCollections().historyFc;
    map.getSource(SOURCE_IDS.history)?.setData(fc);
    state.historyVersion = rs.historyVersion;
    state.historySetDataCount += 1;
    state.historyFeatureCount = fc.features.length;
    historySetData = true;
  }
  if (!sameVersion(state.contextVersion, rs.currentContextVersion)) {
    const fc = getCollections().contextFc;
    map.getSource(SOURCE_IDS.currentContext)?.setData(fc);
    state.contextVersion = rs.currentContextVersion;
    state.contextSetDataCount += 1;
    state.contextFeatureCount = fc.features.length;
    contextSetData = true;
  }
  if (!sameVersion(state.progressVersion, rs.currentProgressVersion)) {
    const fc = getCollections().progressFc;
    map.getSource(SOURCE_IDS.currentProgress)?.setData(fc);
    state.progressVersion = rs.currentProgressVersion;
    state.currentVersion = rs.currentProgressVersion;
    state.progressSetDataCount += 1;
    state.currentSetDataCount = state.progressSetDataCount;
    state.progressFeatureCount = fc.features.length;
    state.currentFeatureCount = state.progressFeatureCount;
    progressSetData = true;
  }
  if (!sameVersion(state.pointVersion, rs.currentPointVersion)) {
    const fc = getCollections().pointFc;
    map.getSource(SOURCE_IDS.currentPoint)?.setData(fc);
    state.pointVersion = rs.currentPointVersion;
    state.pointSetDataCount += 1;
    state.pointFeatureCount = fc.features.length;
    pointSetData = true;
  }
  return {
    historySetData,
    contextSetData,
    progressSetData,
    pointSetData,
    currentSetData: progressSetData,
    historyFeatureCount: state.historyFeatureCount,
    contextFeatureCount: state.contextFeatureCount,
    progressFeatureCount: state.progressFeatureCount,
    currentFeatureCount: state.currentFeatureCount,
    pointFeatureCount: state.pointFeatureCount,
    historySetDataCount: state.historySetDataCount,
    contextSetDataCount: state.contextSetDataCount,
    progressSetDataCount: state.progressSetDataCount,
    pointSetDataCount: state.pointSetDataCount,
    currentSetDataCount: state.currentSetDataCount,
  };
}

export function computePolylinesBounds(polylines: number[][][]): [[number, number], [number, number]] | null {
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  let found = false;
  for (const p of polylines) {
    for (const [lon, lat] of p) {
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      found = true;
      if (lon < minLon) minLon = lon;
      if (lat < minLat) minLat = lat;
      if (lon > maxLon) maxLon = lon;
      if (lat > maxLat) maxLat = lat;
    }
  }
  if (!found) return null;
  return [[minLon, minLat], [maxLon, maxLat]];
}
