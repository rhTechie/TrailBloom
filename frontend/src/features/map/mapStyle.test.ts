// Unit tests for the regenerated dark vector basemap style (new review spec 3.2).
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_VECTOR_SOURCE_LAYERS,
  attributionText,
  buildRasterMapStyle,
  createLiteVectorStyle,
  LABEL_GLYPHS_UNAVAILABLE,
  LABEL_HALO_COLOR,
  LABEL_HALO_WIDTH,
  LABEL_LAYER_IDS,
  LABEL_TEXT_COLOR,
  MAP_BACKGROUND_COLOR,
  ROAD_FILTER,
  ROAD_MAJOR_COLOR,
  ROAD_MINOR_COLOR,
  URBAN_COLOR,
  WATER_COLOR,
  WATERWAY_COLOR,
  vectorSourcesFromStyle,
} from './mapStyle';

function fakePositronStyle(withGlyphs = true) {
  return {
    version: 8,
    name: 'Positron',
    ...(withGlyphs ? { glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf' } : {}),
    sources: {
      openmaptiles: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
      ne2_shaded: {
        type: 'raster',
        tileSize: 256,
        maxzoom: 6,
        tiles: ['https://tiles.openfreemap.org/natural_earth/ne2sr/{z}/{x}/{y}.png'],
      },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#f8f9fa' } },
      { id: 'water', type: 'fill', source: 'openmaptiles', 'source-layer': 'water' },
      { id: 'waterway', type: 'line', source: 'openmaptiles', 'source-layer': 'waterway' },
      { id: 'urban', type: 'fill', source: 'openmaptiles', 'source-layer': 'landuse' },
      { id: 'road-primary', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation' },
      { id: 'boundary', type: 'line', source: 'openmaptiles', 'source-layer': 'boundary' },
      { id: 'place-label', type: 'symbol', source: 'openmaptiles', 'source-layer': 'place' },
    ],
  };
}

function fakeTileJson() {
  return {
    tilejson: '3.0.0',
    tiles: ['https://tiles.openfreemap.org/planet/20261227_080001_pt/{z}/{x}/{y}.pbf'],
    minzoom: 0,
    maxzoom: 14,
    attribution: '<a href="https://openfreemap.org">OpenFreeMap</a> © OpenMapTiles © OpenStreetMap contributors',
    vector_layers: [
      { id: 'water' },
      { id: 'waterway' },
      { id: 'landuse' },
      { id: 'transportation' },
      { id: 'boundary' },
      { id: 'place' },
      { id: 'water_name' },
      { id: 'transportation_name' },
      { id: 'building' },
    ],
  };
}

describe('dark vector basemap style regeneration (spec 3.2)', () => {
  it('keeps only real vector sources and adds dark base + real label layers', () => {
    const built = createLiteVectorStyle(fakePositronStyle(), { openmaptiles: fakeTileJson() }, '© fallback')!;
    expect(built).not.toBeNull();
    expect(built.sourceType).toBe('vector');
    expect(built.sourceIds).toEqual(['openmaptiles']);
    expect(built.sourceLayers).toEqual([
      'water',
      'waterway',
      'landuse',
      'transportation',
      'boundary',
      'place',
      'water_name',
      'transportation_name',
    ]);
    // Raster source and every original layer are not inherited.
    expect(Object.keys(built.style.sources)).toEqual(['openmaptiles']);
    expect(built.style.sources.openmaptiles.attribution).toContain('OpenMapTiles');
    expect(built.style.sources.openmaptiles.tiles).toBeUndefined();
    expect(built.style.sources.openmaptiles.url).toBe('https://tiles.openfreemap.org/planet');
    const ids = built.style.layers.map((l: any) => l.id);
    expect(ids).toEqual([
      'tb-dark-background',
      'tb-dark-urban',
      'tb-dark-water',
      'tb-dark-waterway',
      'tb-dark-roads',
      'tb-dark-boundary',
      ...LABEL_LAYER_IDS,
    ]);
    expect(built.labelStatus).toBe('ready');
    expect(built.labelLayers).toEqual([...LABEL_LAYER_IDS]);
    expect(built.style.glyphs).toBe('https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf');
    expect(built.glyphsUrl).toBe(built.style.glyphs);
    expect(built.style.layers.some((l: any) => l.type === 'raster')).toBe(false);
    expect(built.attribution).toContain('OpenMapTiles');
    expect(built.attribution).toContain('OpenStreetMap');
    expect(built.attribution).toContain('OpenFreeMap');
    expect(attributionText(built)).toContain('OpenMapTiles');
    expect(attributionText(built)).not.toContain('<');
    expect(attributionText(built)).toContain('©');
    expect(attributionText(built)).not.toContain('&copy;');
  });

  it('uses the specified dark palette, urban texture, road hierarchy and border', () => {
    const built = createLiteVectorStyle(fakePositronStyle(), { openmaptiles: fakeTileJson() })!;
    const byId = (id: string) => built.style.layers.find((l: any) => l.id === id);
    expect(byId('tb-dark-background').paint['background-color']).toBe(MAP_BACKGROUND_COLOR);
    expect(byId('tb-dark-urban').paint['fill-color']).toBe(URBAN_COLOR);
    expect(byId('tb-dark-water').paint['fill-color']).toBe(WATER_COLOR);
    expect(byId('tb-dark-waterway').paint['line-color']).toBe(WATERWAY_COLOR);
    const roads = byId('tb-dark-roads');
    expect(roads.paint['line-color']).toEqual([
      'match',
      ['get', 'class'],
      'motorway', ROAD_MAJOR_COLOR,
      'trunk', ROAD_MAJOR_COLOR,
      'primary', ROAD_MAJOR_COLOR,
      ROAD_MINOR_COLOR,
    ]);
    expect(roads.paint['line-opacity']).toBe(0.9);
    expect(roads.minzoom).toBe(8);
    expect(roads.filter).toEqual(ROAD_FILTER);
    expect(roads.paint['line-width'][0]).toBe('interpolate');
    expect(byId('tb-dark-boundary').paint['line-color']).toBeTruthy();
    expect(ROAD_MINOR_COLOR).toBeTruthy();
  });

  it('uses real vector label fields, collision and requested typography', () => {
    const built = createLiteVectorStyle(fakePositronStyle(), { openmaptiles: fakeTileJson() })!;
    const byId = (id: string) => built.style.layers.find((l: any) => l.id === id);
    for (const id of LABEL_LAYER_IDS) {
      const layer = byId(id);
      expect(layer.type).toBe('symbol');
      expect(['place', 'water_name', 'transportation_name']).toContain(layer['source-layer']);
      // First non-empty fallback: guarded case expressions, not a plain coalesce (which stops
      // at empty strings).
      const expr = layer.layout['text-field'];
      expect(expr[0]).toBe('case');
      expect(JSON.stringify(expr)).toContain('name:zh-Hans');
      expect(JSON.stringify(expr)).toContain('name:zh');
      expect(JSON.stringify(expr)).toContain('\"name\"');
      expect(layer.layout['text-allow-overlap']).toBe(false);
      expect(layer.layout['text-ignore-placement']).toBe(false);
      expect(layer.paint['text-color']).toBe(LABEL_TEXT_COLOR);
      expect(layer.paint['text-halo-color']).toBe(LABEL_HALO_COLOR);
      expect(layer.paint['text-halo-width']).toBe(LABEL_HALO_WIDTH);
    }
    expect(byId('tb-dark-place-label').minzoom).toBe(8);
    expect(byId('tb-dark-place-local-label').minzoom).toBe(9.5);
    expect(byId('tb-dark-road-label').minzoom).toBe(11);
    // Zoom 8–10: cities/regions; 11–14 adds local places and road names.
    expect(byId('tb-dark-place-label').filter[0]).toBe('match');
    expect(byId('tb-dark-place-local-label').filter[0]).toBe('match');
  });

  it('keeps a label-free route map and records LABEL_GLYPHS_UNAVAILABLE when no glyphs exist', () => {
    const built = createLiteVectorStyle(fakePositronStyle(false), { openmaptiles: fakeTileJson() })!;
    expect(built).not.toBeNull();
    expect(built.labelStatus).toBe(LABEL_GLYPHS_UNAVAILABLE);
    expect(built.labelLayers).toEqual([]);
    expect(built.style.layers.some((l: any) => l.type === 'symbol')).toBe(false);
    expect(built.style.glyphs).toBeUndefined();
    // All non-label base layers remain drawn, including water/roads.
    expect(built.style.layers.some((l: any) => l.id === 'tb-dark-water')).toBe(true);
    expect(built.style.layers.some((l: any) => l.id === 'tb-dark-roads')).toBe(true);
    expect(built.sourceLayers).toEqual(['water', 'waterway', 'landuse', 'transportation', 'boundary']);
    expect(built.summary).toContain(LABEL_GLYPHS_UNAVAILABLE);
  });

  it('returns null when no allowed vector source-layer exists', () => {
    const style = fakePositronStyle();
    const tile = fakeTileJson();
    tile.vector_layers = [{ id: 'building' }];
    expect(createLiteVectorStyle(style, { openmaptiles: tile })).toBeNull();
    // No vector sources at all
    expect(createLiteVectorStyle({ version: 8, sources: { r: { type: 'raster', tiles: ['x'] } }, layers: [] }, {})).toBeNull();
    expect(vectorSourcesFromStyle({ sources: { r: { type: 'raster', tiles: ['x'] } } })).toEqual([]);
  });

  it('assumes the standard OpenMapTiles layers when TileJSON is unavailable but the source has a URL', () => {
    const built = createLiteVectorStyle(fakePositronStyle(), {}, '© fallback')!;
    expect(built).not.toBeNull();
    expect(built.sourceLayers).toEqual([...ALLOWED_VECTOR_SOURCE_LAYERS]);
    expect(built.attribution).toContain('© fallback');
  });
});

describe('explicit raster fallback (spec 3.2)', () => {
  it('applies a dark raster treatment and the dark background', () => {
    const config: any = {
      map: {
        sourceType: 'raster',
        styleUrl: null,
        tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        attribution: '© OpenStreetMap contributors',
        tileSize: 256,
      },
    };
    const built = buildRasterMapStyle(config);
    expect(built.sourceType).toBe('raster');
    expect(built.sourceIds).toEqual(['basemap']);
    expect(built.style.sources.basemap.tiles).toEqual(['https://tile.openstreetmap.org/{z}/{x}/{y}.png']);
    const raster = built.style.layers.find((l: any) => l.type === 'raster');
    expect(raster.paint).toEqual({
      'raster-opacity': 0.62,
      'raster-saturation': -0.75,
      'raster-contrast': 0.05,
      'raster-brightness-min': 0,
      'raster-brightness-max': 0.6,
    });
    const bg = built.style.layers.find((l: any) => l.type === 'background');
    expect(bg.paint['background-color']).toBe(MAP_BACKGROUND_COLOR);
    expect(built.attribution).toBe('© OpenStreetMap contributors');
  });
});
