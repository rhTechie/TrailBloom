"""MapProvider metadata and GCJ-02 coordinate conversion (section 15.3, 15.9).

Cache and API track coordinates are WGS84. Frontend uses WGS84 GeoJSON directly when
mapDisplayCrs == 'WGS84'. Only when mapDisplayCrs == 'GCJ02' does frontend call the backend
coordinate conversion endpoint and never convert a second time.

Map source summary (review spec 2.1/3.2/3.6): vector is the default and rebuilt by the
frontend with a dark style. The explicit raster fallback is also dark: a ``#071923``
backdrop behind a weakened raster paint (opacity 0.62, saturation -0.75, contrast 0.05,
brightness 0.0-0.6) keeps the accumulated track readable over dense basemap labels while
preserving the configured tiles and attribution.
"""
from __future__ import annotations

import math
from typing import Any

from ..settings import Settings

A = 6378245.0
EE = 0.00669342162296594323

# Map source contract (review spec 3.3): vector is the default; the explicit raster fallback
# uses a dark navy backdrop and a desaturated/darkened raster paint so the accumulated track
# stays readable over dense basemap labels (tiles and attribution are preserved).
MAP_SOURCE_TYPES = ("vector", "raster")
RASTER_BACKDROP_COLOR = "#071923"


def out_of_china(lon: float, lat: float) -> bool:
    return lon < 72.004 or lon > 137.8347 or lat < 0.8293 or lat > 55.8271


def _transform_lat(x: float, y: float) -> float:
    ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0 / 3.0
    ret += (20.0 * math.sin(y * math.pi) + 40.0 * math.sin(y / 3.0 * math.pi)) * 2.0 / 3.0
    ret += (160.0 * math.sin(y / 12.0 * math.pi) + 320.0 * math.sin(y * math.pi / 30.0)) * 2.0 / 3.0
    return ret


def _transform_lng(x: float, y: float) -> float:
    ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.2 * x * y + 0.1 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0 / 3.0
    ret += (20.0 * math.sin(x * math.pi) + 40.0 * math.sin(x / 3.0 * math.pi)) * 2.0 / 3.0
    ret += (150.0 * math.sin(x / 12.0 * math.pi) + 300.0 * math.sin(x / 30.0 * math.pi)) * 2.0 / 3.0
    return ret


def wgs84_to_gcj02(lon: float, lat: float) -> list[float]:
    if out_of_china(lon, lat):
        return [lon, lat]
    dlat = _transform_lat(lon - 105.0, lat - 35.0)
    dlng = _transform_lng(lon - 105.0, lat - 35.0)
    radlat = lat / 180.0 * math.pi
    magic = math.sin(radlat)
    magic = 1 - EE * magic * magic
    sqrtmagic = math.sqrt(magic)
    dlat = (dlat * 180.0) / ((A * (1 - EE)) / (magic * sqrtmagic) * math.pi)
    dlng = (dlng * 180.0) / (A / sqrtmagic * math.cos(radlat) * math.pi)
    mglat = lat + dlat
    mglng = lon + dlng
    return [mglng, mglat]


class MapProvider:
    def __init__(self, settings: Settings):
        self.settings = settings

    @staticmethod
    def _source_type(settings: Settings) -> str:
        raw = str(settings.map_source_type or "").strip().lower()
        return raw if raw in MAP_SOURCE_TYPES else "vector"

    @staticmethod
    def _raster_style(settings: Settings) -> dict[str, Any]:
        """Dark raster fallback style: #071923 backdrop plus the fixed weakening paint.

        The configured tiles and attribution are kept so this remains a real, attributed
        basemap; only its visual weight is reduced under the dark track palette.
        """
        return {
            "version": 8,
            "backgroundColor": RASTER_BACKDROP_COLOR,
            "sources": {
                "basemap": {
                    "type": "raster",
                    "tiles": [settings.map_tile_url],
                    "tileSize": 256,
                    "attribution": settings.map_tile_attribution,
                }
            },
            "layers": [
                {
                    "id": "background",
                    "type": "background",
                    "paint": {"background-color": RASTER_BACKDROP_COLOR},
                },
                {
                    "id": "basemap-layer",
                    "type": "raster",
                    "source": "basemap",
                    "paint": {
                        "raster-opacity": 0.62,
                        "raster-saturation": -0.75,
                        "raster-contrast": 0.05,
                        "raster-brightness-min": 0.0,
                        "raster-brightness-max": 0.6,
                    },
                },
            ],
        }

    def public_config(self) -> dict[str, Any]:
        s = self.settings
        display_crs = s.map_display_crs.upper()
        source_type = self._source_type(s)
        return {
            "sourceType": source_type,
            "styleUrl": s.map_style_url if source_type == "vector" else None,
            "tileUrl": s.map_tile_url,
            "attribution": s.map_tile_attribution,
            "sourceCrs": s.map_source_crs,
            "displayCrs": display_crs,
            "crsConversionEndpoint": "/api/v1/coordinates/convert" if display_crs == "GCJ02" else None,
            "maxZoom": 19,
            "tileSize": 256,
            # Vector style is rebuilt by frontend mapStyle.ts from styleUrl; do not inherit raw layers.
            "style": self._raster_style(s) if source_type == "raster" else None,
        }

    def convert_coordinates(self, coordinates: list[list[float]], target_crs: str = "GCJ02") -> dict[str, Any]:
        target = target_crs.upper()
        out: list[list[float]] = []
        for pair in coordinates:
            if not isinstance(pair, (list, tuple)) or len(pair) < 2:
                continue
            lon, lat = float(pair[0]), float(pair[1])
            if target == "GCJ02":
                conv = wgs84_to_gcj02(lon, lat)
                out.append([round(conv[0], 7), round(conv[1], 7)])
            else:
                out.append([lon, lat])
        return {
            "coordinateReference": "GCJ02" if target == "GCJ02" else "WGS84",
            "coordinates": out,
        }
