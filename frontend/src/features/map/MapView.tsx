import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import { selectRenderState, useAppStore, useRenderState } from '../../shared/state/store';
import { apiClient } from '../../shared/api/client';
import {
  MAP_BACKGROUND_COLOR,
  buildMapStyle,
  clearMapStyleCache,
  type BuiltMapStyle,
} from './mapStyle';
import {
  computePolylinesBounds,
  coordKey,
  createTrackLayerUpdateState,
  updateTrackLayersOnMap,
  type TrackLayerUpdateState,
  type TrackLayerUpdateResult,
} from './mapLayers';
import {
  overviewCameraForBounds,
  type CameraPlannerOptions,
  type CameraState,
  type LonLatBounds,
} from './cameraPlanner';
import { applyNearbyLandmarks, getLandmarkFilterState } from './landmarkLayers';
import {
  SceneReadinessAbortedError,
  prepareSceneReadiness,
  type ReadinessReport,
} from './sceneReadiness';
import {
  SceneCoordinator,
  planScenes,
  type PlannedCursor,
  type SceneKey,
  type ScenePlan,
} from './sceneCoordinator';
import { buildAttributionDisplay, type AttributionDisplay } from './attributionPolicy';
import { computeRenderState } from '../../domain/renderState';

declare global {
  interface Window {
    __trailbloomMap?: any;
    __trailbloomMapInfo?: any;
    __trailbloomMapStats?: any;
    __trailbloomCamera?: any;
    __mapLayerError?: string;
    __trailbloomScene?: any;
    __trailbloomBarrierLog?: any[];
    __trailbloomPrewarmError?: string;
  }
}

const FIT_OPTIONS = { padding: 48, maxZoom: 14, bearing: 0, pitch: 0, animate: false } as const;
const LANDMARK_REFRESH_THROTTLE_MS = 700;

interface LastCameraPlan {
  phase: string;
  activityId: string | null;
  center: [number, number];
  zoom: number;
  point: { longitudeWgs84: number; latitudeWgs84: number } | null;
}

type FollowReason = 'manual' | 'overview' | null;

interface CommittedScene {
  key: SceneKey;
  sceneId: string;
  camera: CameraState;
  cursorMs: number;
  contentCursorMs: number;
  snapshotVersion: string;
  viewportVersion: number;
  styleVersion: string;
  displayCrs: string;
}

function displayCoord(
  lon: number,
  lat: number,
  lookup: Map<string, number[]> | null,
): [number, number] {
  if (!lookup) return [lon, lat];
  const hit = lookup.get(coordKey(lon, lat));
  return hit ? [hit[0], hit[1]] : [lon, lat];
}

function publishMapStats(rs: any, res: TrackLayerUpdateResult): void {
  const previous = (window as any).__trailbloomMapStats || {};
  (window as any).__trailbloomMapStats = {
    ...previous,
    historySetData: res.historySetDataCount,
    currentSetData: res.currentSetDataCount,
    currentContextSetData: res.contextSetDataCount,
    currentProgressSetData: res.progressSetDataCount,
    currentPointSetData: res.pointSetDataCount,
    historyFeatures: res.historyFeatureCount,
    currentFeatures: res.currentFeatureCount,
    contextFeatures: res.contextFeatureCount,
    progressFeatures: res.progressFeatureCount,
    pointFeatures: res.pointFeatureCount,
    historyVersion: rs.historyVersion,
    currentVersion: rs.currentVersion,
    contextVersion: rs.currentContextVersion,
    progressVersion: rs.currentProgressVersion,
    pointVersion: rs.currentPointVersion,
    completedCount: rs.completedCount,
    completedActivities: rs.completedActivityIds.length,
    currentActivityId: rs.currentActivityId,
    currentPointIndex: rs.currentPointIndexInSegment,
    cursorMs: rs.cursorMs,
    presentationCursorMs: rs.presentationCursorMs,
    mapPitch: previous.mapPitch ?? 0,
  };
}

function displayBoundsFromSnapshot(
  snapshot: any,
  displayCrs: string,
  convertedLookup: Map<string, number[]> | null,
): [[number, number], [number, number]] | null {
  if (!snapshot || !snapshot.bounds) return null;
  if (displayCrs.toUpperCase() !== 'GCJ02') {
    return [
      [snapshot.bounds.minLon, snapshot.bounds.minLat],
      [snapshot.bounds.maxLon, snapshot.bounds.maxLat],
    ];
  }
  if (!convertedLookup) return null;
  const polylines: number[][][] = [];
  if (snapshot.timeline && snapshot.timeline.intervals) {
    for (const iv of snapshot.timeline.intervals) {
      const geom = snapshot.geometryById?.[iv.activityId];
      if (!geom) continue;
      for (const seg of geom.flat.segments) {
        if (seg.points.length < 2) continue;
        const line: number[][] = [];
        for (const p of seg.points) {
          const hit = convertedLookup.get(coordKey(p.longitudeWgs84, p.latitudeWgs84));
          line.push(hit ? [hit[0], hit[1]] : [p.longitudeWgs84, p.latitudeWgs84]);
        }
        polylines.push(line);
      }
    }
  }
  return computePolylinesBounds(polylines);
}

function routePointsFromRenderState(
  rs: any,
  lookup: Map<string, number[]> | null,
  limit = 3000,
): Array<[number, number]> {
  const segs = rs.currentActivityFullSegments.length
    ? [...rs.currentActivityFullSegments, ...rs.currentProgressSegments]
    : rs.historySegments;
  let total = 0;
  for (const seg of segs) total += seg.coordinates.length;
  if (!total) return [];
  const stride = Math.max(1, Math.ceil(total / limit));
  const out: Array<[number, number]> = [];
  for (const seg of segs) {
    for (let i = 0; i < seg.coordinates.length; i += stride) {
      const c = seg.coordinates[i];
      out.push(displayCoord(c[0], c[1], lookup));
    }
  }
  return out;
}

function routePointsForScene(
  snapshot: any,
  activityId: string | null,
  lookup: Map<string, number[]> | null,
  limit = 3000,
): Array<[number, number]> {
  const geoms: any[] = [];
  if (activityId && snapshot.geometryById?.[activityId]) {
    geoms.push(snapshot.geometryById[activityId]);
  } else if (snapshot.timeline?.intervals) {
    for (const iv of snapshot.timeline.intervals) {
      const g = snapshot.geometryById?.[iv.activityId];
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
        out.push(displayCoord(p.longitudeWgs84, p.latitudeWgs84, lookup));
      }
    }
  }
  return out;
}

function waitForStyleLoadOnce(map: any, timeoutMs: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new SceneReadinessAbortedError());
      return;
    }
    let settled = false;
    let timer = 0;
    const cleanup = () => {
      try {
        map.off?.('style.load', onLoad);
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
    const onAbort = () => finish(new SceneReadinessAbortedError());
    timer = setTimeout(() => finish(new Error('prewarm style load timeout')), timeoutMs);
    map.on('style.load', onLoad);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function MapView() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fallbackCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mapRef = useRef<any>(null);
  const builtRef = useRef<BuiltMapStyle | null>(null);
  const layerStateRef = useRef<TrackLayerUpdateState>(createTrackLayerUpdateState());
  const styleLoadedRef = useRef(false);
  const basemapSourcesRef = useRef<Set<string>>(new Set());
  const convertedLookupRef = useRef<Map<string, number[]> | null>(null);
  const conversionStateRef = useRef<'none' | 'pending' | 'ready' | 'error'>('none');
  const followRef = useRef(true);
  const followReasonRef = useRef<FollowReason>(null);
  const lastPlanRef = useRef<LastCameraPlan | null>(null);
  const committedRef = useRef<CommittedScene | null>(null);
  const lastPresentedCursorRef = useRef<number | null>(null);
  const lastPresentedCameraRef = useRef<CameraState | null>(null);
  const preparingRef = useRef(false);
  const pendingPresentationRef = useRef<number | null>(null);
  const coordinatorRef = useRef<SceneCoordinator | null>(null);
  if (!coordinatorRef.current) coordinatorRef.current = new SceneCoordinator();
  const seekSeqRef = useRef<number>(useAppStore.getState().seekSeq);
  const overviewTokenRef = useRef(0);
  const snapshotVersionRef = useRef('');
  const forcePrepareTickRef = useRef(0);
  const prewarmAttemptedRef = useRef<Set<string>>(new Set());
  const lastLandmarkAtRef = useRef(0);
  const fallbackVisibleRef = useRef(false);
  const prevScrubbingRef = useRef(false);
  const prevIsPlayingRef = useRef(false);
  const effectStateRef = useRef<{ lastForceTick: number }>({ lastForceTick: 0 });
  const [conversionTick, setConversionTick] = useState(0);
  const [followPaused, setFollowPaused] = useState(false);
  const [followReason, setFollowReason] = useState<FollowReason>(null);
  const [styleReadyTick, setStyleReadyTick] = useState(0);
  const [styleVersion, setStyleVersion] = useState('');
  const [viewportVersion, setViewportVersion] = useState(0);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [fallbackVisible, setFallbackVisible] = useState(false);
  const [forcePrepareTick, setForcePrepareTick] = useState(0);
  const [labelFailure, setLabelFailure] = useState<string | null>(null);
  const [labelRetryToken, setLabelRetryToken] = useState(0);
  const [attributionDisplay, setAttributionDisplay] = useState<AttributionDisplay | null>(null);

  const config = useAppStore((s) => s.config);
  const tracksById = useAppStore((s) => s.tracksById);
  const snapshot = useAppStore((s) => s.snapshot);
  const overviewToken = useAppStore((s) => s.overviewToken);
  const basemapRetryToken = useAppStore((s) => s.basemapRetryToken);
  const crsError = useAppStore((s) => s.crsError);
  const loadingInitial = useAppStore((s) => s.loadingInitial);
  const isPlaying = useAppStore((s) => s.isPlaying);
  const scrubbing = useAppStore((s) => s.scrubbing);
  const seekSeq = useAppStore((s) => s.seekSeq);
  const setBasemapStatus = useAppStore((s) => s.setBasemapStatus);
  const setCrsError = useAppStore((s) => s.setCrsError);
  const rs = useRenderState();

  const displayCrs = (config?.mapDisplayCrs || 'WGS84').toUpperCase() as 'WGS84' | 'GCJ02';

  const setFallback = useCallback((visible: boolean) => {
    fallbackVisibleRef.current = visible;
    setFallbackVisible(visible);
  }, []);

  // ---- GCJ02 conversion: once via backend, same display coords for layers and bounds ----
  useEffect(() => {
    if (!config) return;
    const crs = (config.mapDisplayCrs || 'WGS84').toUpperCase();
    if (crs !== 'GCJ02') {
      convertedLookupRef.current = null;
      conversionStateRef.current = 'none';
      return;
    }
    let cancelled = false;
    conversionStateRef.current = 'pending';
    setCrsError(null);
    setConversionTick((n) => n + 1);
    (async () => {
      try {
        const allCoords: number[][] = [];
        for (const t of Object.values(tracksById)) {
          for (const seg of t.segments || []) {
            for (const p of seg.points || []) allCoords.push([p.longitudeWgs84, p.latitudeWgs84]);
          }
        }
        const lookup = new Map<string, number[]>();
        const batchSize = 10000;
        for (let i = 0; i < allCoords.length; i += batchSize) {
          const slice = allCoords.slice(i, i + batchSize);
          const res = await apiClient.convertCoordinates(slice, 'GCJ02');
          if (res.coordinateReference !== 'GCJ02') throw new Error('后端未返回 GCJ02 坐标');
          for (let j = 0; j < slice.length; j++) {
            lookup.set(coordKey(slice[j][0], slice[j][1]), res.coordinates[j]);
          }
        }
        if (cancelled) return;
        convertedLookupRef.current = lookup;
        conversionStateRef.current = 'ready';
        setConversionTick((n) => n + 1);
      } catch (err: any) {
        if (cancelled) return;
        conversionStateRef.current = 'error';
        setCrsError(`坐标转换失败：${err?.message || String(err)}`);
        setConversionTick((n) => n + 1);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [config, tracksById, setCrsError]);

  const computeDisplayBounds = useCallback((): LonLatBounds | null => {
    const st = useAppStore.getState();
    const crs = (st.config?.mapDisplayCrs || 'WGS84').toUpperCase();
    if (crs === 'GCJ02' && conversionStateRef.current !== 'ready') return null;
    return displayBoundsFromSnapshot(st.snapshot, crs, convertedLookupRef.current);
  }, []);

  const cameraOptionsFor = useCallback((): CameraPlannerOptions => {
    const st = useAppStore.getState();
    const crs = (st.config?.mapDisplayCrs || 'WGS84').toUpperCase();
    const lookup = crs === 'GCJ02' ? convertedLookupRef.current : null;
    return {
      fullBounds: computeDisplayBounds(),
      project: lookup
        ? (lon: number, lat: number): [number, number] => {
            const hit = lookup.get(coordKey(lon, lat));
            return hit ? [hit[0], hit[1]] : [lon, lat];
          }
        : undefined,
    };
  }, [computeDisplayBounds]);

  const publishCameraDebug = useCallback((plan?: ScenePlan | null, planned?: PlannedCursor | null) => {
    const map = mapRef.current;
    const st = useAppStore.getState();
    let camera: any = null;
    if (map) {
      try {
        const c = map.getCenter();
        camera = {
          lng: c.lng,
          lat: c.lat,
          zoom: map.getZoom(),
          bearing: map.getBearing?.() ?? 0,
          pitch: map.getPitch?.() ?? 0,
        };
      } catch {
        camera = null;
      }
    }
    const lc = lastPlanRef.current;
    const coord = coordinatorRef.current?.getStats();
    window.__trailbloomCamera = {
      follow: followRef.current,
      followPaused: !followRef.current,
      followReason: followReasonRef.current,
      phase: lc?.phase ?? null,
      target: lc ? { center: lc.center, zoom: lc.zoom } : null,
      activityId: lc?.activityId ?? null,
      cursorMs: st.cursorMs,
      contentCursorMs: committedRef.current?.contentCursorMs ?? null,
      updates: camera?.zoom != null ? 1 : 0,
      camera,
      coordinator: coord,
    };
    if (plan && planned) {
      window.__trailbloomScene = {
        sceneId: planned.sceneId,
        sceneIndex: planned.sceneIndex,
        inLead: planned.inLead,
        contentCursorMs: planned.contentCursorMs,
        camera: planned.camera,
        committedKey: committedRef.current?.key ?? null,
        phase: coordinatorRef.current?.getPhase() ?? null,
      };
    }
  }, []);

  const setFollowPausedState = useCallback(
    (paused: boolean, reason: FollowReason) => {
      followRef.current = !paused;
      followReasonRef.current = paused ? reason : null;
      setFollowPaused(paused);
      setFollowReason(paused ? reason : null);
      publishCameraDebug();
    },
    [publishCameraDebug],
  );

  // ---- Build the shared scene plan (camera + presentation/content mapping) ----
  const plan = useMemo<ScenePlan | null>(() => {
    if (!config || !snapshot || viewportSize.width <= 0 || viewportSize.height <= 0) return null;
    const crs = (config.mapDisplayCrs || 'WGS84').toUpperCase();
    if (crs === 'GCJ02' && conversionStateRef.current !== 'ready') return null;
    const opts = cameraOptionsFor();
    try {
      return planScenes(
        snapshot,
        { width: viewportSize.width, height: viewportSize.height },
        {
          camera: opts,
          viewportVersion,
          styleVersion,
          displayCrs: crs === 'GCJ02' ? 'GCJ02' : 'WGS84',
        },
      );
    } catch {
      return null;
    }
    // conversionTick/config/snapshot/viewport/styleVersion drive the plan inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot, config, conversionTick, viewportSize, viewportVersion, styleVersion, cameraOptionsFor]);
  const planRef = useRef<ScenePlan | null>(null);
  planRef.current = plan;

  // ---- Create / recreate the MapLibre map ----
  useEffect(() => {
    if (!config || !containerRef.current) return;
    const crs = (config.mapDisplayCrs || 'WGS84').toUpperCase();
    if (crs === 'GCJ02' && conversionStateRef.current === 'pending') return;
    let disposed = false;
    let map: any = null;
    let resizeObserver: ResizeObserver | null = null;
    let resizeTimer = 0;

    followRef.current = true;
    followReasonRef.current = null;
    setFollowPaused(false);
    setFollowReason(null);
    lastPlanRef.current = null;
    committedRef.current = null;
    lastPresentedCursorRef.current = null;
    lastPresentedCameraRef.current = null;
    preparingRef.current = false;
    pendingPresentationRef.current = null;
    coordinatorRef.current?.dispose();
    setFallback(false);
    setLabelFailure(null);
    setStyleVersion('');
    styleLoadedRef.current = false;

    const measureViewport = () => {
      const canvas = map?.getCanvas?.();
      const w = Math.round(canvas?.clientWidth || containerRef.current?.clientWidth || 0);
      const h = Math.round(canvas?.clientHeight || containerRef.current?.clientHeight || 0);
      if (!(w > 0) || !(h > 0)) return;
      setViewportSize((prev) => {
        if (prev.width === w && prev.height === h) return prev;
        setViewportVersion((v) => v + 1);
        return { width: w, height: h };
      });
    };

    const create = async () => {
      setBasemapStatus('loading', null);
      let built: BuiltMapStyle;
      let styleFailure: string | null = null;
      try {
        built = await buildMapStyle(config);
      } catch (err: any) {
        if (disposed) return;
        styleFailure = `底图样式加载失败：${err?.message || String(err)}`;
        setBasemapStatus('basemap_unavailable', styleFailure);
        built = {
          style: {
            version: 8,
            name: 'TrailBloom dark background-only fallback',
            sources: {},
            layers: [
              {
                id: 'tb-dark-background',
                type: 'background',
                paint: { 'background-color': MAP_BACKGROUND_COLOR },
              },
            ],
          },
          attribution: config.map.attribution || '',
          sourceType: (config.map.sourceType || 'vector') === 'raster' ? 'raster' : 'vector',
          sourceIds: [],
          sourceLayers: [],
          labelLayers: [],
          labelStatus: 'BASEMAP_UNAVAILABLE',
          glyphsUrl: null,
          summary: 'basemap style unavailable; tracks drawn on dark blank background',
        };
      }
      if (disposed || !containerRef.current) return;
      builtRef.current = built;
      basemapSourcesRef.current = new Set(built.sourceIds);
      const display = buildAttributionDisplay(
        built.sourceType,
        built.attribution,
        config.map.attribution || '',
      );
      setAttributionDisplay(display);
      (window as any).__trailbloomMapInfo = {
        sourceType: built.sourceType,
        sourceIds: built.sourceIds,
        sourceLayers: built.sourceLayers,
        labelLayers: built.labelLayers,
        labelStatus: built.labelStatus,
        glyphsUrl: built.glyphsUrl,
        attribution: built.attribution,
        attributionText: display.text,
        summary: built.summary,
      };

      const bounds = computeDisplayBounds();
      const options: any = {
        container: containerRef.current,
        style: built.style,
        preserveDrawingBuffer: true,
        attributionControl: false,
        maxPitch: 0,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        fadeDuration: 0,
      };
      if (bounds) {
        options.bounds = bounds;
        options.fitBoundsOptions = { padding: 48, maxZoom: 14, bearing: 0, pitch: 0 };
      } else {
        options.center = [118.78, 32.04];
        options.zoom = 10;
      }
      try {
        map = new (maplibregl as any).Map(options);
      } catch (err: any) {
        setBasemapStatus('basemap_unavailable', `地图初始化失败：${err?.message || String(err)}`);
        return;
      }
      mapRef.current = map;
      (window as any).__trailbloomMap = map;
      layerStateRef.current = createTrackLayerUpdateState();
      styleLoadedRef.current = false;

      try {
        map.keyboard?.disableRotation?.();
        map.touchZoomRotate?.disableRotation?.();
      } catch {
        /* ignore */
      }

      // Manual pan / wheel / double-click / touch zoom pauses automatic follow and aborts
      // any in-flight preparation; programmatic jumpTo/easeTo carry no originalEvent.
      const onUserInteraction = () => {
        if (disposed) return;
        if (!followRef.current && followReasonRef.current === 'manual') return;
        followRef.current = false;
        followReasonRef.current = 'manual';
        setFollowPaused(true);
        setFollowReason('manual');
        coordinatorRef.current?.cancelActive();
        coordinatorRef.current?.disposePrewarm();
        if (preparingRef.current) {
          preparingRef.current = false;
          pendingPresentationRef.current = null;
          useAppStore.getState().setBuffering(false);
        }
        publishCameraDebug();
      };
      map.on('dragstart', () => onUserInteraction());
      map.on('wheel', () => onUserInteraction());
      map.on('dblclick', () => onUserInteraction());
      map.on('zoomstart', (e: any) => {
        if (e?.originalEvent) onUserInteraction();
      });
      map.on('moveend', () => {
        if (disposed) return;
        // Manual browsing: refresh real labels once the user settles, throttled + signature
        // dedupe inside applyNearbyLandmarks so idle/moveend can never spin setFilter loops.
        const now = performance.now();
        if (now - lastLandmarkAtRef.current < 120) return;
        lastLandmarkAtRef.current = now;
        const st = useAppStore.getState();
        const rsNow = selectRenderState(st);
        const lookup = (st.config?.mapDisplayCrs || 'WGS84').toUpperCase() === 'GCJ02'
          ? convertedLookupRef.current
          : null;
        const route = routePointsFromRenderState(rsNow, lookup);
        if (!route.length) return;
        try {
          const selection = applyNearbyLandmarks(map, route, { zoom: map.getZoom() });
          if (selection.candidates > 0) {
            (window as any).__trailbloomMapStats = {
              ...((window as any).__trailbloomMapStats || {}),
              landmarkCandidates: selection.candidates,
              landmarkCount: selection.selected.length,
              landmarkNames: selection.selected.map((s) => s.name),
              landmarkFiltersApplied: selection.filterUpdates > 0,
              filterApplyCount: getLandmarkFilterState(map).applyCount,
            };
          }
        } catch {
          /* best effort */
        }
      });
      map.on('style.load', () => {
        if (disposed) return;
        styleLoadedRef.current = true;
        try {
          map.resize();
        } catch {
          /* ignore */
        }
        measureViewport();
        const version = `${built.summary}|${built.sourceIds.join(',')}|${built.labelStatus}`;
        setStyleVersion(version);
        if (styleFailure) {
          useAppStore.getState().setBasemapStatus('basemap_unavailable', styleFailure);
        }
        setStyleReadyTick((n) => n + 1);
      });

      resizeObserver = new ResizeObserver(() => {
        if (disposed) return;
        if (resizeTimer) window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
          if (disposed || !map) return;
          try {
            map.resize();
          } catch {
            /* ignore */
          }
          measureViewport();
        }, 60);
      });
      resizeObserver.observe(containerRef.current);
      measureViewport();
    };

    void create();

    return () => {
      disposed = true;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeObserver?.disconnect();
      styleLoadedRef.current = false;
      coordinatorRef.current?.dispose();
      mapRef.current = null;
      builtRef.current = null;
      lastPlanRef.current = null;
      committedRef.current = null;
      lastPresentedCursorRef.current = null;
      lastPresentedCameraRef.current = null;
      preparingRef.current = false;
      pendingPresentationRef.current = null;
      try {
        map?.remove();
      } catch {
        /* ignore */
      }
      try {
        delete (window as any).__trailbloomMap;
      } catch {
        /* ignore */
      }
      layerStateRef.current = createTrackLayerUpdateState();
    };
  }, [
    config,
    basemapRetryToken,
    conversionTick,
    computeDisplayBounds,
    setBasemapStatus,
    publishCameraDebug,
    setFallback,
  ]);

  // Capture the last complete map frame into the fallback canvas (shown while a new scene
  // viewport is loading so transparent/empty tiles never replace the last full picture).
  const captureFallbackFrame = useCallback(() => {
    const map = mapRef.current;
    const fallback = fallbackCanvasRef.current;
    if (!map || !fallback) return;
    try {
      const src = map.getCanvas();
      const w = src.clientWidth || src.width;
      const h = src.clientHeight || src.height;
      if (!(w > 0) || !(h > 0)) return;
      if (fallback.width !== src.width || fallback.height !== src.height) {
        fallback.width = src.width;
        fallback.height = src.height;
      }
      const ctx = fallback.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, fallback.width, fallback.height);
      ctx.drawImage(src, 0, 0, fallback.width, fallback.height);
      setFallback(true);
    } catch {
      /* ignore */
    }
  }, [setFallback]);

  // ---- Explicit overview button: one smooth easeTo, pause follow ----
  useEffect(() => {
    const prevToken = overviewTokenRef.current;
    overviewTokenRef.current = overviewToken;
    if (prevToken === overviewToken) return;
    const map = mapRef.current;
    const planNow = planRef.current;
    if (!map || !planNow || !styleLoadedRef.current) return;
    // Scope changes also bump overviewToken; only treat as explicit overview when the snapshot
    // version did not change.
    if (snapshotVersionRef.current !== snapshot.version) return;
    if (prevToken === 0 && overviewToken > 0) {
      // initial mount token; not an explicit click
      return;
    }
    const overview = planNow.cameraPlan.overview;
    coordinatorRef.current?.cancelActive();
    coordinatorRef.current?.disposePrewarm();
    preparingRef.current = false;
    useAppStore.getState().setBuffering(false);
    followRef.current = false;
    followReasonRef.current = 'overview';
    setFollowPaused(true);
    setFollowReason('overview');
    lastPlanRef.current = {
      phase: 'overview',
      activityId: selectRenderState(useAppStore.getState()).currentActivityId,
      center: overview.center,
      zoom: overview.zoom,
      point: null,
    };
    try {
      map.easeTo({
        center: overview.center,
        zoom: overview.zoom,
        bearing: 0,
        pitch: 0,
        duration: 750,
        essential: true,
      });
    } catch {
      /* ignore */
    }
    publishCameraDebug(planNow, planNow.sceneAt(useAppStore.getState().cursorMs));
  }, [overviewToken, snapshot.version, publishCameraDebug]);

  const resumeFollow = useCallback(() => {
    const map = mapRef.current;
    if (!map || !styleLoadedRef.current) return;
    followRef.current = true;
    followReasonRef.current = null;
    setFollowPaused(false);
    setFollowReason(null);
    forcePrepareTickRef.current += 1;
    setForcePrepareTick(forcePrepareTickRef.current);
  }, []);

  // Resume follow when playing after an explicit "总览" pause (manual pan still needs the button).
  useEffect(() => {
    const was = prevIsPlayingRef.current;
    prevIsPlayingRef.current = isPlaying;
    if (isPlaying && !was && followPaused && followReasonRef.current === 'overview') {
      resumeFollow();
    }
    if (!isPlaying && was) {
      // Pausing during preparation clears auto-resume; abort the in-flight request so it can
      // neither commit a new scene nor resume playback.
      if (preparingRef.current) {
        coordinatorRef.current?.cancelActive();
        preparingRef.current = false;
        pendingPresentationRef.current = null;
      }
    }
  }, [isPlaying, followPaused, resumeFollow]);

  // Scrub start/release: release forces a viewport preparation before playback resumes.
  useEffect(() => {
    const was = prevScrubbingRef.current;
    prevScrubbingRef.current = scrubbing;
    if (was && !scrubbing) {
      forcePrepareTickRef.current += 1;
      setForcePrepareTick(forcePrepareTickRef.current);
    }
    if (scrubbing && preparingRef.current) {
      coordinatorRef.current?.cancelActive();
      preparingRef.current = false;
      pendingPresentationRef.current = null;
      useAppStore.getState().setBuffering(false);
      if (fallbackVisibleRef.current) setFallback(false);
    }
  }, [scrubbing, setFallback]);

  // Label retry button: request a fresh preparation for the current scene.
  useEffect(() => {
    if (labelRetryToken <= 0) return;
    setLabelFailure(null);
    forcePrepareTickRef.current += 1;
    setForcePrepareTick(forcePrepareTickRef.current);
  }, [labelRetryToken]);

  // ---- Prewarm the next scene on a single retained off-screen MapLibre instance ----
  const startPrewarm = useCallback(
    (nextSceneId: string, planNow: ScenePlan) => {
      const built = builtRef.current;
      const scene = planNow.scenes.find((s) => s.sceneId === nextSceneId);
      if (!built || !scene || !containerRef.current) return;
      const width = planNow.viewport.width;
      const height = planNow.viewport.height;
      if (!(width > 0) || !(height > 0)) return;
      let container: HTMLDivElement | null = document.createElement('div');
      container.setAttribute('data-prewarm', 'true');
      container.style.cssText =
        `position:fixed;left:0;top:0;width:${width}px;height:${height}px;` +
        'z-index:-1;opacity:0.01;pointer-events:none;overflow:hidden;';
      document.body.appendChild(container);
      const leadCamera = planNow.cameraPlan.evaluate(scene.leadEndMs);
      let prewarmMap: any = null;
      try {
        prewarmMap = new (maplibregl as any).Map({
          container,
          style: built.style,
          pixelRatio: 1,
          preserveDrawingBuffer: false,
          attributionControl: false,
          fadeDuration: 0,
          interactive: false,
          maxPitch: 0,
          dragRotate: false,
          pitchWithRotate: false,
          touchPitch: false,
          center: leadCamera.center,
          zoom: leadCamera.zoom,
          bearing: 0,
          pitch: 0,
        });
      } catch (err: any) {
        window.__trailbloomPrewarmError = String(err?.message || err);
        try {
          container.remove();
        } catch {
          /* ignore */
        }
        return;
      }
      const controller = new AbortController();
      let disposed = false;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        controller.abort();
        try {
          prewarmMap?.remove();
        } catch {
          /* ignore */
        }
        try {
          container?.remove();
        } catch {
          /* ignore */
        }
        prewarmMap = null;
        container = null;
      };
      const lookup =
        ((config?.mapDisplayCrs || 'WGS84').toUpperCase() === 'GCJ02' && convertedLookupRef.current) ||
        null;
      const route = routePointsForScene(snapshot, scene.activityId, lookup);
      const key = planNow.keyForScene(nextSceneId, planNow.viewportVersion);
      const promise = (async (): Promise<ReadinessReport> => {
        try {
          await waitForStyleLoadOnce(prewarmMap, 20_000, controller.signal);
        } catch (err) {
          if (err instanceof SceneReadinessAbortedError) throw err;
          throw new SceneReadinessAbortedError('prewarm style timeout');
        }
        const firstReport = await prepareSceneReadiness({
          map: prewarmMap,
          key,
          camera: leadCamera,
          basemapSourceIds: built.sourceIds,
          hasLabelLayers: built.labelLayers.length > 0,
          labelsRequired: built.labelStatus === 'ready',
          routeDisplayPoints: route,
          signal: controller.signal,
        });
        if (disposed) throw new SceneReadinessAbortedError();
        // Warm a second pose (mid scene) so tiles along this next local path are cached too.
        const midCamera = planNow.cameraPlan.evaluate((scene.leadEndMs + scene.endMs) / 2);
        if (
          Math.abs(midCamera.center[0] - leadCamera.center[0]) > 1e-5 ||
          Math.abs(midCamera.center[1] - leadCamera.center[1]) > 1e-5 ||
          Math.abs(midCamera.zoom - leadCamera.zoom) > 0.05
        ) {
          try {
            await prepareSceneReadiness({
              map: prewarmMap,
              key,
              camera: midCamera,
              basemapSourceIds: built.sourceIds,
              hasLabelLayers: built.labelLayers.length > 0,
              labelsRequired: false,
              routeDisplayPoints: route,
              signal: controller.signal,
            });
          } catch (err) {
            if (err instanceof SceneReadinessAbortedError) throw err;
            // First pose was verified; a secondary warm-pose failure is non-fatal for prewarm.
            return firstReport;
          }
        }
        return firstReport;
      })();
      coordinatorRef.current?.beginPrewarm(
        { sceneId: nextSceneId, promise, dispose },
        (err) => {
          window.__trailbloomPrewarmError = String((err as any)?.message || err);
        },
      );
    },
    [config, snapshot],
  );

  const maybeSchedulePrewarm = useCallback(
    (planNow: ScenePlan, presentationCursorMs: number, playing: boolean, speed: number) => {
      if (!playing || !followRef.current) return;
      if (preparingRef.current) return;
      const sceneId = planNow.sceneIdAt(presentationCursorMs);
      const scene = planNow.scenes.find((s) => s.sceneId === sceneId);
      if (!scene) return;
      const nextId = planNow.nextSceneIdAfter(sceneId);
      if (!nextId) return;
      const coord = coordinatorRef.current!;
      if (coord.hasPrewarm()) return;
      if (prewarmAttemptedRef.current.has(nextId)) return;
      const safeSpeed = Math.max(0.25, speed || 1);
      const remainingWallMs = (scene.endMs - presentationCursorMs) / safeSpeed;
      if (remainingWallMs > 1000) return;
      prewarmAttemptedRef.current.add(nextId);
      startPrewarm(nextId, planNow);
    },
    [startPrewarm],
  );

  // ---- Main presentation driver ----
  useEffect(() => {
    const map = mapRef.current;
    const planNow = planRef.current;
    const built = builtRef.current;
    if (!map || !planNow || !built || !styleLoadedRef.current) return;
    if (styleReadyTick <= 0) return;
    if (displayCrs === 'GCJ02' && conversionStateRef.current !== 'ready') return;
    if (preparingRef.current) {
      // A newer explicit seek / force request / scene key change must cancel the in-flight
      // preparation immediately; its late completion is ignored via the request generation.
      const stCheck = useAppStore.getState();
      const seekNow = stCheck.seekSeq !== seekSeqRef.current;
      const forceNow = forcePrepareTickRef.current !== effectStateRef.current.lastForceTick;
      const activeKey = coordinatorRef.current?.getActiveKey();
      const keyChanged =
        !activeKey ||
        activeKey.snapshotVersion !== planNow.snapshotVersion ||
        activeKey.viewportVersion !== planNow.viewportVersion ||
        activeKey.styleVersion !== planNow.styleVersion ||
        activeKey.displayCrs !== planNow.displayCrs;
      if (!seekNow && !forceNow && !keyChanged) return;
      coordinatorRef.current?.noteStaleRequest();
      coordinatorRef.current?.cancelActive();
      preparingRef.current = false;
      pendingPresentationRef.current = null;
    }

    const st = useAppStore.getState();
    let p = st.cursorMs;
    let planned = planNow.sceneAt(p);
    const seekPre = st.seekSeq !== seekSeqRef.current;
    // Paused/explicit seek into a lead-in targets the scene's drawing start so the verified
    // destination viewport and the new activity's first route point are committed together.
    if (seekPre && planned.inLead && planned.scene) {
      const targetP = planned.scene.leadEndMs;
      const targetPlanned = planNow.sceneAt(targetP);
      if (!targetPlanned.inLead) {
        p = targetP;
        planned = targetPlanned;
      }
    }
    const key = planNow.keyForScene(planned.sceneId);
    const lookup = displayCrs === 'GCJ02' ? convertedLookupRef.current : null;
    const rsHere = computeRenderState(
      {
        cursorMs: planned.contentCursorMs,
        speed: st.speed,
        isPlaying: st.isPlaying,
        selectedActivityId: st.selectedActivityId,
      },
      snapshot,
    );
    (rsHere as any).presentationCursorMs = p;

    const seekChanged = st.seekSeq !== seekSeqRef.current;
    if (seekChanged) seekSeqRef.current = st.seekSeq;
    if (snapshotVersionRef.current !== snapshot.version) {
      snapshotVersionRef.current = snapshot.version;
      // Scope/data change resets follow mode and forces a fresh overview preparation.
      followRef.current = true;
      followReasonRef.current = null;
      setFollowPaused(false);
      setFollowReason(null);
    }
    const forceTick = forcePrepareTickRef.current;
    const forceRequested = forceTick !== (effectStateRef.current.lastForceTick || 0);
    const prev = committedRef.current;
    const prevPresentation = lastPresentedCursorRef.current;
    const scopeChanged =
      !prev ||
      prev.snapshotVersion !== planNow.snapshotVersion ||
      prev.viewportVersion !== planNow.viewportVersion ||
      prev.styleVersion !== planNow.styleVersion ||
      prev.displayCrs !== planNow.displayCrs;
    const sceneChanged =
      !prev || (prev.sceneId !== planned.sceneId && !planned.inLead);
    const barrierBetween =
      prevPresentation != null && planNow.hasBarrierBetween(prevPresentation, p);

    let zoomJump = false;
    let leftViewport = false;
    const prevCam = lastPresentedCameraRef.current;
    if (prevCam) {
      if (Math.abs(planned.camera.zoom - prevCam.zoom) >= 0.75) zoomJump = true;
      else {
        const scale = 512 * 2 ** prevCam.zoom;
        let dLon = planned.camera.center[0] - prevCam.center[0];
        dLon = ((((dLon + 180) % 360) + 360) % 360) - 180;
        const mercY = (lat: number) => {
          const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
          const rad = (clamped * Math.PI) / 180;
          return (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2;
        };
        const dx = (dLon / 360) * scale;
        const dy = (mercY(planned.camera.center[1]) - mercY(prevCam.center[1])) * scale;
        if (
          Math.abs(dx) > planNow.viewport.width * 0.35 ||
          Math.abs(dy) > planNow.viewport.height * 0.35
        ) {
          leftViewport = true;
        }
      }
    }

    const manual = !followRef.current;
    const needsBarrier =
      !manual &&
      !scrubbing &&
      (!prev ||
        scopeChanged ||
        sceneChanged ||
        seekChanged ||
        forceRequested ||
        barrierBetween ||
        prevPresentation == null);

    // Helper to update track layers + publish stats.
    const commitLayers = (targetRs: any) => {
      const res = updateTrackLayersOnMap(
        map,
        targetRs,
        { displayCrs, convertedLookup: lookup, lineScale: 1 },
        layerStateRef.current,
      );
      publishMapStats(targetRs, res);
      return res;
    };

    if (needsBarrier) {
      const barrierLog = (window.__trailbloomBarrierLog =
        window.__trailbloomBarrierLog || []);
      barrierLog.push({
        at: Math.round(performance.now()),
        p: Math.round(p * 10) / 10,
        prevPresentation:
          prevPresentation == null ? null : Math.round(prevPresentation * 10) / 10,
        sceneId: planned.sceneId,
        prevSceneId: prev?.sceneId ?? null,
        noPrev: !prev,
        scopeChanged,
        sceneChanged,
        seekChanged,
        forceRequested,
        barrierBetween,
        zoomJump,
        leftViewport,
        prevPresentationMissing: prevPresentation == null,
      });
      if (barrierLog.length > 200) barrierLog.splice(0, barrierLog.length - 200);
      effectStateRef.current.lastForceTick = forceTick;
      preparingRef.current = true;
      pendingPresentationRef.current = p;
      const requestStartedAt = performance.now();
      const { seq, signal } = coordinatorRef.current!.beginRequest(key, 'preparing');
      // Freeze the effective cursor on the last committed frame while preparing any new scene
      // viewport (playback boundary, seek, drag release or scope change). The card/point stay
      // consistent with the last complete frame; the requested target is committed atomically
      // once the main viewport and labels are verified.
      if (prevPresentation != null) {
        st.holdCursor(prevPresentation);
      }
      useAppStore.getState().setBuffering(true, 'preparing-map');
      if (prev && !fallbackVisibleRef.current) {
        captureFallbackFrame();
      }
      // Prewarm is only a cache optimization; the main viewport is always verified below.
      const warmHit = coordinatorRef.current!.consumePrewarm(planned.sceneId);
      if (warmHit) {
        (window as any).__trailbloomMapStats = {
          ...((window as any).__trailbloomMapStats || {}),
          warmHitCount: coordinatorRef.current!.getStats().warmHitCount,
        };
      }
      const sceneActivityId =
        planned.scene && p > 0 && p < planNow.durationMs ? planned.scene.activityId : null;
      const routeDisplayPoints = routePointsForScene(snapshot, sceneActivityId, lookup);
      // Keep lastPlanRef pointing at the last committed scene while preparing; camera/target
      // debug stays consistent with the frozen frame/card shown during buffering.
      publishCameraDebug(planNow, planned);

      (async () => {
        try {
          const report = await prepareSceneReadiness({
            map,
            key,
            camera: planned.camera,
            basemapSourceIds: built.sourceIds,
            hasLabelLayers: built.labelLayers.length > 0,
            labelsRequired: built.labelStatus === 'ready',
            routeDisplayPoints,
            signal,
          });
          const coordinator = coordinatorRef.current!;
          if (!coordinator.isCurrent(seq, key)) {
            coordinator.noteStaleRequest();
            return;
          }
          const targetP = pendingPresentationRef.current ?? p;
          const targetContent = planNow.sceneAt(targetP).contentCursorMs;
          const commitRs = computeRenderState(
            {
              cursorMs: targetContent,
              speed: useAppStore.getState().speed,
              isPlaying: useAppStore.getState().isPlaying,
              selectedActivityId: useAppStore.getState().selectedActivityId,
            },
            snapshot,
          );
          (commitRs as any).presentationCursorMs = targetP;
          const res = updateTrackLayersOnMap(
            map,
            commitRs,
            { displayCrs, convertedLookup: lookup, lineScale: 1 },
            layerStateRef.current,
          );
          publishMapStats(commitRs, res);
          const statsPatch: Record<string, any> = {
            landmarkCandidates: report.labelCandidates,
            landmarkSelected: report.labelSelected,
            landmarkSuppressed: report.labelSuppressed,
            landmarkCount: report.renderedLabels.length,
            landmarkNames: report.renderedLabels,
            landmarkVisible: report.visibleLabelNames,
            filterApplyCount: report.filterApplyCount,
            filterUpdates: report.filterUpdates,
            waitSceneCount: coordinator.getStats().waitSceneCount + 1,
            mainSceneRecheckCount: coordinator.getStats().mainSceneRecheckCount + 1,
            warmHitCount: coordinator.getStats().warmHitCount,
            staleRequestIgnoredCount: coordinator.getStats().staleRequestIgnoredCount,
            bufferWallMs: coordinator.getStats().bufferWallMs,
            visibleLabelNames: report.visibleLabelNames,
            labelStatus: report.labels,
            glyphFailure: report.glyphFailure,
          };
          (window as any).__trailbloomMapStats = {
            ...((window as any).__trailbloomMapStats || {}),
            ...statsPatch,
          };
          const waitMs = performance.now() - requestStartedAt;
          coordinator.addBufferWallMs(waitMs);
          coordinator.commitPresented(seq, key, report, waitMs);
          committedRef.current = {
            key,
            sceneId: planned.sceneId,
            camera: planned.camera,
            cursorMs: targetP,
            contentCursorMs: targetContent,
            snapshotVersion: planNow.snapshotVersion,
            viewportVersion: planNow.viewportVersion,
            styleVersion: planNow.styleVersion,
            displayCrs: planNow.displayCrs,
          };
          lastPresentedCursorRef.current = targetP;
          lastPresentedCameraRef.current = planned.camera;
          if (Math.abs(useAppStore.getState().cursorMs - targetP) > 1e-6) {
            useAppStore.getState().holdCursor(targetP);
          }
          setBasemapStatus('ready', null);
          if (report.labels === 'failed') {
            setLabelFailure(
              report.errorStage === 'glyph'
                ? '中文字形加载失败'
                : '当前视口地名参照不足',
            );
            coordinator.markFailed();
          } else {
            setLabelFailure(null);
          }
          setFallback(false);
          preparingRef.current = false;
          pendingPresentationRef.current = null;
          useAppStore.getState().setBuffering(false);
          const prewarmScene = coordinator.prewarmSceneId();
          if (prewarmScene === planned.sceneId) coordinator.disposePrewarm();
          if (targetP >= planNow.durationMs - 1e-6) coordinator.markCompleted();
          else if (useAppStore.getState().isPlaying) coordinator.markDrawing();
          else coordinator.setPhase('paused');
          publishCameraDebug(planNow, planNow.sceneAt(targetP));
        } catch (err: any) {
          if (err instanceof SceneReadinessAbortedError || signal.aborted) {
            return;
          }
          const coordinator = coordinatorRef.current!;
          if (!coordinator.isCurrent(seq, key)) {
            coordinator.noteStaleRequest();
            return;
          }
          preparingRef.current = false;
          pendingPresentationRef.current = null;
          coordinator.markFailed();
          useAppStore.getState().setBuffering(false);
          const stNow = useAppStore.getState();
          if (stNow.isPlaying) stNow.pause();
          const msg = err?.message ? String(err.message) : String(err);
          useAppStore.getState().setBasemapStatus(
            'basemap_unavailable',
            `${msg}（已保留最后完整画面，可点击重试）`,
          );
          // Keep the fallback frame visible on failure.
          publishCameraDebug();
        }
      })();
      return;
    }

    // Lightweight frame update (no full barrier).
    if (scrubbing) {
      effectStateRef.current.lastForceTick = forceTick;
      try {
        commitLayers(rsHere);
        const cam = planned.camera;
        if (followRef.current) {
          map.jumpTo({ center: cam.center, zoom: cam.zoom, bearing: 0, pitch: 0 });
        }
      } catch (err: any) {
        window.__mapLayerError = String(err?.message || err);
      }
      lastPresentedCursorRef.current = p;
      lastPresentedCameraRef.current = planned.camera;
      lastPlanRef.current = {
        phase: planned.camera.phase,
        activityId: planned.scene?.activityId ?? null,
        center: planned.camera.center,
        zoom: planned.camera.zoom,
        point: null,
      };
      publishCameraDebug(planNow, planned);
      return;
    }

    // Ordinary frame (same prepared scene, small camera move) or manual browsing.
    if (forceRequested) {
      // A force request could not run a barrier (manual browsing): consume it so switching back
      // still triggers a fresh barrier on resume.
    }
    try {
      commitLayers(rsHere);
      if (followRef.current) {
        const cam = planned.camera;
        map.jumpTo({ center: cam.center, zoom: cam.zoom, bearing: 0, pitch: 0 });
      }
      lastPresentedCursorRef.current = p;
      if (followRef.current) lastPresentedCameraRef.current = planned.camera;
      lastPlanRef.current = {
        phase: planned.camera.phase,
        activityId: planned.scene?.activityId ?? null,
        center: planned.camera.center,
        zoom: planned.camera.zoom,
        point: rsHere.currentProgressPoint
          ? {
              longitudeWgs84: rsHere.currentProgressPoint.longitudeWgs84,
              latitudeWgs84: rsHere.currentProgressPoint.latitudeWgs84,
            }
          : null,
      };
      // Throttled landmark refresh within the already prepared scene (signature dedupe skips
      // unchanged selections; never called on idle loops).
      const now = performance.now();
      if (followRef.current && now - lastLandmarkAtRef.current > LANDMARK_REFRESH_THROTTLE_MS) {
        lastLandmarkAtRef.current = now;
        try {
          const route = routePointsFromRenderState(rsHere, lookup);
          if (route.length) {
            const selection = applyNearbyLandmarks(map, route, { zoom: planned.camera.zoom });
            if (selection.candidates > 0) {
              (window as any).__trailbloomMapStats = {
                ...((window as any).__trailbloomMapStats || {}),
                landmarkCandidates: selection.candidates,
                landmarkSelected: selection.selected.length,
                landmarkFiltersApplied: selection.filterUpdates > 0,
              };
            }
          }
        } catch {
          /* best effort */
        }
      }
      if (followRef.current) {
        const coord = coordinatorRef.current!;
        if (p >= planNow.durationMs - 1e-6) coord.markCompleted();
        else if (st.isPlaying) coord.markDrawing();
        else coord.setPhase('paused');
        maybeSchedulePrewarm(planNow, p, st.isPlaying, st.speed);
      }
      publishCameraDebug(planNow, planned);
    } catch (err: any) {
      window.__mapLayerError = String(err?.message || err);
    }
  }, [
    rs,
    snapshot,
    plan,
    config,
    scrubbing,
    isPlaying,
    seekSeq,
    styleReadyTick,
    forcePrepareTick,
    labelRetryToken,
    viewportSize,
    viewportVersion,
    displayCrs,
    captureFallbackFrame,
    maybeSchedulePrewarm,
    publishCameraDebug,
    setBasemapStatus,
    setFallback,
  ]);

  // Retry button clears a failed style cache so a retry can refetch.
  useEffect(() => {
    if (basemapRetryToken > 0) clearMapStyleCache();
  }, [basemapRetryToken]);

  return (
    <div className="map-wrap" data-testid="map-wrap">
      <div ref={containerRef} className="map-container" data-testid="map-container" />
      <canvas
        ref={fallbackCanvasRef}
        className="map-fallback-frame"
        data-testid="map-fallback-frame"
        style={{
          display: fallbackVisible ? 'block' : 'none',
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          zIndex: 5,
          pointerEvents: 'none',
        }}
      />
      {attributionDisplay && attributionDisplay.parts.length > 0 && (
        <div className="map-attribution" data-testid="map-attribution">
          {attributionDisplay.parts.map((part, i) => (
            <span key={`${part.label}-${i}`}>
              {i > 0 ? ' · ' : ''}
              {part.url ? (
                <a href={part.url} target="_blank" rel="noreferrer noopener">
                  {part.label}
                </a>
              ) : (
                part.label
              )}
            </span>
          ))}
        </div>
      )}
      {followPaused && (
        <div className="map-follow-chip" data-testid="camera-follow-chip" data-reason={followReason || ''}>
          <span>
            {followReason === 'overview'
              ? '已切换到总览，镜头跟随已暂停'
              : '手动浏览中，镜头跟随已暂停'}
          </span>
          <button
            type="button"
            className="map-follow-btn"
            onClick={resumeFollow}
            data-testid="camera-follow-btn"
          >
            恢复跟随
          </button>
        </div>
      )}
      {labelFailure && (
        <div className="map-follow-chip map-label-failure" data-testid="label-failure-chip">
          <span>{labelFailure}</span>
          <button
            type="button"
            className="map-follow-btn"
            data-testid="label-retry-btn"
            onClick={() => setLabelRetryToken((n) => n + 1)}
          >
            重试地名
          </button>
        </div>
      )}
      {rs.empty && !rs.incomplete && !loadingInitial && (
        <div className="map-empty-overlay" data-testid="map-empty-overlay">
          该范围没有室外骑行
        </div>
      )}
      {crsError && (
        <div className="map-crs-overlay" data-testid="crs-error-overlay">
          {crsError}（地图导出已停止）
        </div>
      )}
    </div>
  );
}
