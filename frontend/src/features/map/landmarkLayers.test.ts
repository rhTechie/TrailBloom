// Unit tests for real-vector landmark selection, dedupe, category budgets, empty filters and
// signature-based filter updates.
import { describe, expect, it } from 'vitest';
import {
  DISPLAY_NAME_FIELD,
  LABEL_LAYER_IDS,
  PLACE_LOCAL_FILTER,
  PLACE_MAIN_FILTER,
} from './mapStyle';
import {
  MAX_LOCAL_LANDMARKS,
  MAX_OVERVIEW_LANDMARKS,
  applyNearbyLandmarks,
  buildLandmarkLayerFilter,
  dedupeLandmarks,
  distanceToRoute,
  featureName,
  geometryAnchor,
  inspectRenderedLandmarks,
  labelLayerForFeature,
  sampleRouteForLabels,
  selectNearbyLandmarks,
  type LandmarkCandidate,
} from './landmarkLayers';

function cand(
  id: string,
  layerId: string,
  category: 'place' | 'water' | 'road' | 'nature',
  distance: number,
  name = `name-${id}`,
  anchor: [number, number] = [118.7, 32.0],
): LandmarkCandidate {
  return {
    layerId,
    name,
    category,
    anchor,
    distance,
    rank: 10,
  };
}

describe('name fallback and feature classification (real source layers)', () => {
  it('picks the first non-empty trimmed string among zh-Hans / zh / name', () => {
    expect(featureName({ 'name:zh-Hans': ' 南京市 ', 'name:zh': '南京', name: 'Nanjing' })).toBe('南京市');
    expect(featureName({ 'name:zh-Hans': '   ', 'name:zh': '南京', name: 'Nanjing' })).toBe('南京');
    expect(featureName({ 'name:zh-Hans': '', 'name:zh': '', name: 'Nanjing' })).toBe('Nanjing');
    expect(featureName(null)).toBe('');
  });

  it('maps place classes to main/local layers with zoom gates incl. local 9.5', () => {
    expect(labelLayerForFeature('place', 'Point', { class: 'city' }, 8)).toBe('tb-dark-place-label');
    expect(labelLayerForFeature('place', 'Point', { class: 'city' }, 7)).toBeNull();
    expect(labelLayerForFeature('place', 'Point', { class: 'town' }, 9.4)).toBeNull();
    expect(labelLayerForFeature('place', 'Point', { class: 'town' }, 9.5)).toBe(
      'tb-dark-place-local-label',
    );
    expect(labelLayerForFeature('place', 'Point', { class: 'suburb' }, 10)).toBe(
      'tb-dark-place-local-label',
    );
    expect(labelLayerForFeature('place', 'Point', { class: 'island' }, 12)).toBe(
      'tb-dark-place-local-label',
    );
    expect(labelLayerForFeature('place', 'Point', { class: 'hamlet' }, 12)).toBe(
      'tb-dark-place-local-label',
    );
    expect(labelLayerForFeature('place', 'Point', { class: 'country' }, 12)).toBeNull();
  });

  it('maps water/road/park/mountain layers with zoom gates', () => {
    expect(labelLayerForFeature('water_name', 'Point', { class: 'lake' }, 8)).toBe(
      'tb-dark-water-label',
    );
    expect(labelLayerForFeature('water_name', 'MultiPoint', { class: 'lake' }, 8)).toBe(
      'tb-dark-water-label',
    );
    expect(labelLayerForFeature('water_name', 'LineString', { class: 'lake' }, 8)).toBeNull();
    expect(labelLayerForFeature('water_name', 'MultiLineString', { class: 'lake' }, 9)).toBe(
      'tb-dark-waterway-label',
    );
    expect(labelLayerForFeature('transportation_name', 'LineString', { class: 'primary' }, 10)).toBeNull();
    expect(labelLayerForFeature('transportation_name', 'LineString', { class: 'primary' }, 11)).toBe(
      'tb-dark-road-label',
    );
    expect(labelLayerForFeature('transportation_name', 'LineString', { class: 'footway' }, 12)).toBeNull();
    expect(labelLayerForFeature('park', 'Polygon', { class: 'park' }, 11)).toBe('tb-dark-park-label');
    expect(labelLayerForFeature('park', 'Polygon', { class: 'park' }, 10)).toBeNull();
    expect(labelLayerForFeature('mountain_peak', 'Point', { class: 'peak' }, 9.5)).toBe(
      'tb-dark-mountain-label',
    );
    expect(labelLayerForFeature('mountain_peak', 'Point', { class: 'peak' }, 9)).toBeNull();
  });

  it('samples long routes while keeping both endpoints', () => {
    const route: Array<[number, number]> = Array.from({ length: 10000 }, (_, i) => [118 + i * 1e-5, 32]);
    const sampled = sampleRouteForLabels(route);
    expect(sampled.length).toBeLessThanOrEqual(2501);
    expect(sampled[0]).toEqual(route[0]);
    expect(sampled[sampled.length - 1]).toEqual(route[route.length - 1]);
    expect(sampleRouteForLabels([])).toEqual([]);
  });
});

describe('geometry anchors and distance (line features use closest point on route)', () => {
  it('anchors a long water LineString at the segment position closest to the route', () => {
    // A long river line whose middle vertex is far from the route, with a point near 118.79.
    const coordinates = [
      [118.0, 32.4],
      [118.2, 32.3],
      [118.4, 32.2],
      [118.79, 32.001],
      [118.95, 32.35],
      [119.2, 32.5],
    ];
    const anchor = geometryAnchor(
      { type: 'LineString', coordinates },
      [
        [118.79, 32.0],
        [118.81, 32.0],
      ],
    )!;
    expect(anchor[0]).toBeGreaterThan(118.77);
    expect(anchor[0]).toBeLessThan(118.81);
    expect(anchor[1]).toBeLessThan(32.05);
  });

  it('wraps anchors across the antimeridian into the route world copy', () => {
    const anchor = geometryAnchor(
      { type: 'Point', coordinates: [-179.99, 10] },
      [
        [179.99, 10],
        [179.995, 10],
      ],
    )!;
    expect(anchor[0]).toBeCloseTo(180.01, 5);
  });

  it('measures point-to-segment distance, not vertex-only distance', () => {
    const d = distanceToRoute(
      [118.5, 32.0005],
      [
        [118.0, 32.0],
        [119.0, 32.0],
      ],
    );
    // Vertex-only would be ~0.5 deg; segment distance is ~0.0005 deg.
    expect(d).toBeLessThan(1e-5);
  });
});

describe('selectNearbyLandmarks (dedupe, tiers, budgets max 8/6)', () => {
  it('dedupes city suffix variants, duplicate water fragments and close anchors', () => {
    const candidates: LandmarkCandidate[] = [
      cand('c1', 'tb-dark-place-label', 'place', 2, '南京', [118.78, 32.04]),
      cand('c2', 'tb-dark-place-label', 'place', 1, '南京市', [118.781, 32.041]),
      cand('w1', 'tb-dark-waterway-label', 'water', 1, '长江', [118.8, 32.0]),
      cand('w2', 'tb-dark-waterway-label', 'water', 2, '长江', [118.9, 32.1]),
      cand('w3', 'tb-dark-waterway-label', 'water', 3, '长江', [118.7, 31.9]),
      cand('l1', 'tb-dark-place-local-label', 'place', 1, '鼓楼区', [118.77, 32.06]),
      cand('l2', 'tb-dark-place-local-label', 'place', 2, '鼓楼区', [118.7701, 32.0601]),
    ];
    const deduped = dedupeLandmarks(candidates);
    expect(deduped.filter((c) => c.name === '南京' || c.name === '南京市')).toHaveLength(1);
    expect(deduped.filter((c) => c.name === '长江')).toHaveLength(1);
    expect(deduped.filter((c) => c.name === '鼓楼区')).toHaveLength(1);
    // Original name is never rewritten.
    expect(['南京', '南京市']).toContain(
      deduped.find((c) => c.name.startsWith('南京'))!.name,
    );
  });

  it('keeps at most 8 at overview and 6 at local zoom with city/local/water/road budgets', () => {
    const candidates: LandmarkCandidate[] = [
      ...Array.from({ length: 4 }, (_, i) =>
        cand(`city${i}`, 'tb-dark-place-label', 'place', 1 + i, `城市${i}`, [118.7 + i * 0.02, 32.0]),
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        cand(`local${i}`, 'tb-dark-place-local-label', 'place', 2 + i, `城区${i}`, [118.7 + i * 0.03, 32.02]),
      ),
      cand('water0', 'tb-dark-waterway-label', 'water', 1, '长江', [118.8, 32.0]),
      cand('water1', 'tb-dark-water-label', 'water', 2, '玄武湖', [118.79, 32.05]),
      ...Array.from({ length: 4 }, (_, i) =>
        cand(`road${i}`, 'tb-dark-road-label', 'road', 1, `道路${i}`, [118.75 + i * 0.01, 32.0]),
      ),
    ];
    const overview = selectNearbyLandmarks(candidates, { zoom: 9 });
    expect(overview.length).toBeLessThanOrEqual(MAX_OVERVIEW_LANDMARKS);
    expect(overview.filter((s) => s.layerId === 'tb-dark-place-label')).toHaveLength(1);
    expect(overview.filter((s) => s.layerId === 'tb-dark-place-local-label').length).toBeGreaterThanOrEqual(2);
    expect(overview.filter((s) => s.category === 'water')).toHaveLength(1);

    const local = selectNearbyLandmarks(candidates, { zoom: 12 });
    expect(local.length).toBeLessThanOrEqual(MAX_LOCAL_LANDMARKS);
    expect(local.filter((s) => s.layerId === 'tb-dark-place-local-label').length).toBeGreaterThanOrEqual(1);
    expect(local.filter((s) => s.category === 'water')).toHaveLength(1);
    expect(local.filter((s) => s.category === 'road').length).toBeLessThanOrEqual(1);
    expect(local.filter((s) => s.layerId === 'tb-dark-place-label').length).toBeLessThanOrEqual(1);
  });

  it('never lets cities crowd out all local names when local candidates exist', () => {
    const candidates: LandmarkCandidate[] = [
      ...Array.from({ length: 10 }, (_, i) =>
        cand(`city${i}`, 'tb-dark-place-label', 'place', i, `城市${i}`, [118.7 + i * 0.02, 32.0]),
      ),
      cand('l1', 'tb-dark-place-local-label', 'place', 100, '鼓楼区', [118.7701, 32.0601]),
      cand('l2', 'tb-dark-place-local-label', 'place', 101, '建邺区', [118.75, 32.02]),
    ];
    const local = selectNearbyLandmarks(candidates, { zoom: 12 });
    expect(local.filter((s) => s.layerId === 'tb-dark-place-local-label').length).toBe(2);
    expect(local.length).toBeLessThanOrEqual(6);
  });

  it('fills unused quotas with available candidates and still caps at max', () => {
    const candidates = Array.from({ length: 10 }, (_, i) =>
      cand(`p${i}`, 'tb-dark-place-label', 'place', i, `城市${i}`, [118.7 + i * 0.02, 32.0]),
    );
    expect(selectNearbyLandmarks(candidates, { zoom: 12 })).toHaveLength(6);
    expect(selectNearbyLandmarks(candidates, { zoom: 9 })).toHaveLength(8);
  });

  it('caps roads to one slot', () => {
    const candidates: LandmarkCandidate[] = [
      ...Array.from({ length: 5 }, (_, i) =>
        cand(`road${i}`, 'tb-dark-road-label', 'road', i, `道路${i}`, [118.7 + i * 0.01, 32.0]),
      ),
    ];
    const selected = selectNearbyLandmarks(candidates, { zoom: 9 });
    expect(selected.filter((s) => s.category === 'road')).toHaveLength(1);
  });
});

describe('landmark filters, empty list restore and signature dedupe', () => {
  it('builds filters from the real base filter plus selected names (or a hide sentinel)', () => {
    const f = buildLandmarkLayerFilter('tb-dark-place-label', ['南京市', '句容市']);
    expect(f[0]).toBe('all');
    expect(f[1]).toEqual(PLACE_MAIN_FILTER);
    expect(f[2]).toEqual(['in', DISPLAY_NAME_FIELD, ['literal', ['南京市', '句容市']]]);
    const empty = buildLandmarkLayerFilter('tb-dark-place-label', []);
    expect(empty[2]).toEqual(['in', DISPLAY_NAME_FIELD, ['literal', ['__tb_no_landmark__']]]);
    expect(buildLandmarkLayerFilter('unknown-layer', ['x'])).toBeNull();
  });

  function makeMap(featuresRef: { current: Record<string, any[]> }, renderedNames: string[] = []) {
    const filters = new Map<string, any>();
    let setFilterCalls = 0;
    const map: any = {
      filters,
      getZoom: () => 12,
      getBounds: () => ({
        getWest: () => 118.6,
        getSouth: () => 31.9,
        getEast: () => 119.0,
        getNorth: () => 32.2,
      }),
      getStyle: () => ({ layers: LABEL_LAYER_IDS.map((id) => ({ id })) }),
      getLayer: (id: string) => ({ id, source: 'openmaptiles' }),
      querySourceFeatures: (_source: string, opts: any) => featuresRef.current[opts.sourceLayer] || [],
      setFilter: (id: string, f: any) => {
        setFilterCalls += 1;
        filters.set(id, f);
      },
      setLayoutProperty: () => {},
      queryRenderedFeatures: (opts: any) => {
        const layers: string[] = opts?.layers || [];
        return renderedNames
          .filter(() => layers.length > 0)
          .map((n) => ({ properties: { 'name:zh-Hans': n } }));
      },
      getSetFilterCalls: () => setFilterCalls,
    };
    return map;
  }

  const features: Record<string, any[]> = {
    place: [
      {
        id: 11,
        geometry: { type: 'Point', coordinates: [118.78, 32.04] },
        properties: { class: 'city', name: '南京市', 'name:zh-Hans': '南京市', rank: 3 },
      },
      {
        id: 12,
        geometry: { type: 'Point', coordinates: [118.77, 32.06] },
        properties: { class: 'suburb', name: '鼓楼区', 'name:zh-Hans': '鼓楼区', rank: 9 },
      },
      {
        id: 13,
        geometry: { type: 'Point', coordinates: [118.16, 31.95] },
        properties: { class: 'city', name: '句容市', 'name:zh-Hans': '句容市', rank: 13 },
      },
    ],
    water_name: [
      {
        id: 21,
        geometry: { type: 'Point', coordinates: [118.8, 32.0] },
        properties: { class: 'lake', name: '玄武湖', 'name:zh-Hans': '玄武湖' },
      },
      {
        id: 22,
        geometry: {
          type: 'LineString',
          coordinates: [
            [118.6, 31.9],
            [118.8, 31.99],
            [119.0, 32.2],
          ],
        },
        properties: { class: 'river', name: '长江', 'name:zh-Hans': '长江' },
      },
    ],
    transportation_name: [
      {
        id: 31,
        geometry: { type: 'LineString', coordinates: [[118.8, 32.0], [118.81, 32.01]] },
        properties: { class: 'primary', name: '中山路', 'name:zh-Hans': '中山路' },
      },
    ],
  };

  it('queries real features, caps <=6 at local zoom and never repeats setFilter on identical selection', () => {
    const ref = { current: features };
    const map = makeMap(ref, ['南京市', '鼓楼区', '长江']);
    const selection = applyNearbyLandmarks(map, [[118.78, 32.04], [118.8, 32.0]]);
    expect(selection.applied).toBe(true);
    expect(selection.selected.length).toBeLessThanOrEqual(MAX_LOCAL_LANDMARKS);
    expect(selection.namesByLayer['tb-dark-place-label']).toContain('南京市');
    expect(selection.candidates).toBeGreaterThan(0);
    expect(map.filters.size).toBe(LABEL_LAYER_IDS.length);
    const placeFilter = map.filters.get('tb-dark-place-label');
    expect(placeFilter[0]).toBe('all');
    expect(placeFilter[1]).toEqual(PLACE_MAIN_FILTER);
    const callsAfterFirst = map.getSetFilterCalls();
    expect(selection.filterUpdates).toBeGreaterThan(0);

    // Same terrain/candidates again: stable signature -> zero setFilter calls (no idle loop).
    const again = applyNearbyLandmarks(map, [[118.78, 32.04], [118.8, 32.0]]);
    expect(again.filterUpdates).toBe(0);
    expect(map.getSetFilterCalls()).toBe(callsAfterFirst);
  });

  it('restores base category filters when the new viewport has zero candidates (no stale allow-list)', () => {
    const ref = { current: features };
    const map = makeMap(ref);
    applyNearbyLandmarks(map, [[118.78, 32.04], [118.8, 32.0]]);
    expect(map.filters.get('tb-dark-place-label')[0]).toBe('all');
    // Move to a region with no loaded features: old allow-list must be cleared, not kept.
    ref.current = {};
    const callsBefore = map.getSetFilterCalls();
    const selection = applyNearbyLandmarks(map, [[120.0, 31.0]]);
    expect(selection.applied).toBe(false);
    expect(selection.candidates).toBe(0);
    expect(selection.baseFilterRestored).toBe(true);
    expect(selection.filterUpdates).toBe(LABEL_LAYER_IDS.length);
    expect(map.getSetFilterCalls()).toBe(callsBefore + LABEL_LAYER_IDS.length);
    // Base filters are category filters again, not allow-lists.
    expect(map.filters.get('tb-dark-place-label')).toEqual(PLACE_MAIN_FILTER);
    expect(map.filters.get('tb-dark-place-local-label')).toEqual(PLACE_LOCAL_FILTER);
    // Repeated empty result does not re-apply filters.
    const second = applyNearbyLandmarks(map, [[120.0, 31.0]]);
    expect(second.filterUpdates).toBe(0);
  });

  it('inspects actually rendered label names via queryRenderedFeatures', () => {
    const map = makeMap({ current: {} }, ['南京市', '长江']);
    map.queryRenderedFeatures = (opts: any) =>
      (opts?.layers || []).includes('tb-dark-place-label')
        ? ['南京市', '长江'].map((n) => ({ properties: { 'name:zh-Hans': n } }))
        : [];
    const report = inspectRenderedLandmarks(map);
    expect(report.visibleNames).toEqual(['南京市', '长江']);
    expect(report.featuresRendered).toBe(2);
  });
});
