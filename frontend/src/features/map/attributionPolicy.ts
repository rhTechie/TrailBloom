// Minimal on-screen attribution for the current basemap source.
// OpenFreeMap brand name is optional and never drawn; the required OpenMapTiles and
// OpenStreetMap parts are kept in one compact line. Source configuration and export manifests
// continue to carry the full original attribution text.
export interface AttributionPart {
  label: string;
  url: string | null;
}

export interface AttributionDisplay {
  /** Single-line compact text, e.g. "© OpenMapTiles · © OpenStreetMap contributors". */
  text: string;
  parts: AttributionPart[];
}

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

const OPENMAPTILES_URL = 'https://openmaptiles.org/';
const OSM_COPYRIGHT_URL = 'https://www.openstreetmap.org/copyright';

export function buildAttributionDisplay(
  sourceType: 'vector' | 'raster' | string,
  rawAttribution: string,
  fallbackAttribution = '',
): AttributionDisplay {
  const raw = stripHtml(rawAttribution || '');
  const fallback = stripHtml(fallbackAttribution || '');
  const haystack = `${raw} ${fallback}`;
  const isVector = String(sourceType || '').toLowerCase() !== 'raster';
  const parts: AttributionPart[] = [];
  if (isVector || /OpenMapTiles/i.test(haystack)) {
    parts.push({ label: '© OpenMapTiles', url: OPENMAPTILES_URL });
  }
  if (isVector || /OpenStreetMap/i.test(haystack)) {
    parts.push({ label: '© OpenStreetMap contributors', url: OSM_COPYRIGHT_URL });
  }
  if (!parts.length) {
    const text = raw || fallback;
    if (text) parts.push({ label: text, url: null });
  }
  return { text: parts.map((p) => p.label).join(' · '), parts };
}

export function compactAttributionText(
  sourceType: string,
  rawAttribution: string,
  fallbackAttribution = '',
): string {
  return buildAttributionDisplay(sourceType, rawAttribution, fallbackAttribution).text;
}
