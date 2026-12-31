"""Pure rules, FIT epoch conversion and geometry helpers (sections 15.5, 15.10)."""
from __future__ import annotations

import math
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ..settings import DEGREES_PER_SEMICIRCLE

FIT_EPOCH_UNIX_OFFSET_S = 631065600  # 1989-12-31T00:00:00Z - 1970-01-01T00:00:00Z
EARTH_RADIUS_M = 6371008.8


def get_tz(tz_name: str = "Asia/Shanghai"):
    try:
        return ZoneInfo(tz_name)
    except ZoneInfoNotFoundError:
        # tzdata package is not in frozen requirements (15.2); China standard time is UTC+8 without DST since 1991
        if tz_name in ("Asia/Shanghai", "Asia/Chongqing", "PRC"):
            return timezone(timedelta(hours=8), name="Asia/Shanghai")
        return timezone.utc


def semicircles_to_deg(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(v):
        return None
    return v * DEGREES_PER_SEMICIRCLE


def fit_datetime_to_utc_ms(value: Any) -> Optional[int]:
    """FIT epoch is 1989-12-31T00:00:00Z; internal storage is Unix UTC milliseconds integer."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        ms = int(round(dt.timestamp() * 1000))
    elif isinstance(value, (int, float)):
        v = float(value)
        if not math.isfinite(v) or v <= 0:
            return None
        sec = v + FIT_EPOCH_UNIX_OFFSET_S if v < 1_000_000_000 else v
        ms = int(round(sec * 1000))
    else:
        return None
    if ms < 315532800000 or ms > 4102444800000:  # 1980-01-01 .. 2100-01-01 UTC
        return None
    return ms


def local_date_str(utc_ms: int, tz_name: str = "Asia/Shanghai") -> str:
    dt = datetime.fromtimestamp(utc_ms / 1000, tz=timezone.utc).astimezone(get_tz(tz_name))
    return dt.date().isoformat()


def timestamp_local_iso(utc_ms: int, tz_name: str = "Asia/Shanghai") -> str:
    dt = datetime.fromtimestamp(utc_ms / 1000, tz=timezone.utc).astimezone(get_tz(tz_name))
    return dt.isoformat()


def is_valid_coordinate(lat: Any, lon: Any) -> bool:
    if lat is None or lon is None or isinstance(lat, bool) or isinstance(lon, bool):
        return False
    try:
        la, lo = float(lat), float(lon)
    except (TypeError, ValueError):
        return False
    return math.isfinite(la) and math.isfinite(lo) and -90.0 <= la <= 90.0 and -180.0 <= lo <= 180.0


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    rlat1, rlat2 = math.radians(lat1), math.radians(lat2)
    dlat = rlat2 - rlat1
    dlon_deg = (lon2 - lon1 + 180.0) % 360.0 - 180.0
    dlon = math.radians(dlon_deg)
    a = math.sin(dlat / 2.0) ** 2 + math.cos(rlat1) * math.cos(rlat2) * math.sin(dlon / 2.0) ** 2
    return 2.0 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(max(0.0, a))))


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    rlat1, rlat2 = math.radians(lat1), math.radians(lat2)
    dlon = math.radians(lon2 - lon1)
    x = math.sin(dlon) * math.cos(rlat2)
    y = math.cos(rlat1) * math.sin(rlat2) - math.sin(rlat1) * math.cos(rlat2) * math.cos(dlon)
    return (math.degrees(math.atan2(x, y)) + 360.0) % 360.0


def compute_bounds(points: list[tuple[float, float]]) -> Optional[dict[str, float]]:
    if not points:
        return None
    lats = [p[0] for p in points]
    lons = [p[1] for p in points]
    return {
        "minLat": round(min(lats), 7),
        "minLon": round(min(lons), 7),
        "maxLat": round(max(lats), 7),
        "maxLon": round(max(lons), 7),
    }
