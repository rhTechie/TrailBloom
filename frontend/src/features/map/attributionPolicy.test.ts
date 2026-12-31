// Attribution policy tests: compact required line only, OpenFreeMap optional name dropped.
import { describe, expect, it } from 'vitest';
import { buildAttributionDisplay, compactAttributionText } from './attributionPolicy';

describe('attributionPolicy', () => {
  const raw =
    '<a href="https://openfreemap.org">OpenFreeMap</a> <a href="https://www.openmaptiles.org/">&copy; OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

  it('produces the compact single-line default and links for vector sources', () => {
    const display = buildAttributionDisplay('vector', raw, '© OpenStreetMap contributors');
    expect(display.text).toBe('© OpenMapTiles · © OpenStreetMap contributors');
    expect(display.text).not.toContain('OpenFreeMap');
    expect(display.parts.map((p) => p.label)).toEqual(['© OpenMapTiles', '© OpenStreetMap contributors']);
    expect(display.parts[0].url).toContain('openmaptiles.org');
    expect(display.parts[1].url).toContain('openstreetmap.org/copyright');
    expect(compactAttributionText('vector', raw)).toBe(display.text);
  });

  it('keeps a custom raster attribution (no forced vector branding)', () => {
    const display = buildAttributionDisplay('raster', '© Example Tiles', '');
    expect(display.text).toBe('© Example Tiles');
    expect(display.parts).toEqual([{ label: '© Example Tiles', url: null }]);
    const osm = buildAttributionDisplay('raster', '© OpenStreetMap contributors', '');
    expect(osm.text).toBe('© OpenStreetMap contributors');
    expect(osm.parts[0].url).toContain('openstreetmap.org');
  });
});
