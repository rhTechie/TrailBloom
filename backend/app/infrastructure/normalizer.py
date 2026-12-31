"""Normalizer: time, unit priority and semicircle coordinate conversion (sections 15.5.2 - 15.5.4)."""
from __future__ import annotations

import math
from typing import Any, Optional

from ..domain.models import NormalizedPoint, RawFitData
from ..domain.policies import fit_datetime_to_utc_ms, local_date_str, semicircles_to_deg, timestamp_local_iso


def _finite_number(value: Any, min_val: Optional[float] = None) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(v):
        return None
    if min_val is not None and v < min_val:
        return None
    return v


class Normalizer:
    def normalize_record(self, rec: dict[str, Any]) -> NormalizedPoint:
        speed = _finite_number(rec.get("enhanced_speed"), min_val=0.0)
        if speed is None:
            speed = _finite_number(rec.get("speed"), min_val=0.0)
        alt = _finite_number(rec.get("enhanced_altitude"))
        if alt is None:
            alt = _finite_number(rec.get("altitude"))
        speed_val = round(speed, 4) if speed is not None else None
        alt_val = round(alt, 2) if alt is not None else None
        dist_val = _finite_number(rec.get("distance"), min_val=0.0)
        return NormalizedPoint(
            timestampUtcMs=fit_datetime_to_utc_ms(rec.get("timestamp")),
            latitudeWgs84=semicircles_to_deg(rec.get("position_lat")),
            longitudeWgs84=semicircles_to_deg(rec.get("position_long")),
            speedMps=speed_val,
            altitudeM=alt_val,
            heartRateBpm=_finite_number(rec.get("heart_rate"), min_val=0.0),
            cadenceRpm=_finite_number(rec.get("cadence"), min_val=0.0),
            powerW=_finite_number(rec.get("power"), min_val=0.0),
            temperatureC=_finite_number(rec.get("temperature")),
            distanceM=round(dist_val, 3) if dist_val is not None else None,
        )

    def normalize_records(self, raw: RawFitData) -> list[NormalizedPoint]:
        return [self.normalize_record(r) for r in raw.records]

    def normalize_session_summary(
        self,
        raw: RawFitData,
        norm_points: Optional[list[NormalizedPoint]] = None,
        tz_name: str = "Asia/Shanghai",
    ) -> dict[str, Any]:
        sessions = raw.sessions
        starts = [t for s in sessions if (t := fit_datetime_to_utc_ms(s.get("start_time") or s.get("timestamp"))) is not None]
        ends = [t for s in sessions if (t := fit_datetime_to_utc_ms(s.get("timestamp"))) is not None]
        # Only fall back to scanning record timestamps if session times are missing
        ts_list: list[int] = []
        if (not starts or not ends) and norm_points is not None:
            ts_list = [p.timestampUtcMs for p in norm_points if p.timestampUtcMs is not None]
        elif not starts or not ends:
            for r in raw.records:
                t = fit_datetime_to_utc_ms(r.get("timestamp"))
                if t is not None:
                    ts_list.append(t)

        def _sum(key: str) -> Optional[float]:
            vals = [_finite_number(s.get(key), min_val=0.0) for s in sessions]
            present = [v for v in vals if v is not None]
            return sum(present) if present else None

        start_ms = min(starts) if starts else (min(ts_list) if ts_list else None)
        end_ms = max(ends) if ends else (max(ts_list) if ts_list else start_ms)
        if start_ms is not None and end_ms is not None and end_ms < start_ms:
            end_ms = max(ts_list) if ts_list else start_ms

        moving = _sum("total_moving_time")
        if moving is None:
            moving = _sum("total_timer_time")

        return {
            "distanceM": _sum("total_distance"),
            "ascentM": _sum("total_ascent"),
            "descentM": _sum("total_descent"),
            "movingTimeS": moving,
            "elapsedTimeS": _sum("total_elapsed_time"),
            "startTimeUtcMs": start_ms,
            "endTimeUtcMs": end_ms,
            "localStartDate": local_date_str(start_ms, tz_name) if start_ms is not None else None,
            "sessionCount": len(sessions),
        }

    @staticmethod
    def available_metrics_from_records(records: list[dict[str, Any]]) -> list[str]:
        checks = {
            "speed": any(r.get("enhanced_speed") is not None or r.get("speed") is not None for r in records),
            "altitude": any(r.get("enhanced_altitude") is not None or r.get("altitude") is not None for r in records),
            "heartRate": any(r.get("heart_rate") is not None for r in records),
            "cadence": any(r.get("cadence") is not None for r in records),
            "power": any(r.get("power") is not None for r in records),
            "temperature": any(r.get("temperature") is not None for r in records),
        }
        return [k for k, ok in checks.items() if ok]

    @staticmethod
    def available_metrics(points: list[NormalizedPoint] | list[Any]) -> list[str]:
        checks = {
            "speed": any(getattr(p, "speedMps", None) is not None for p in points),
            "altitude": any(getattr(p, "altitudeM", None) is not None for p in points),
            "heartRate": any(getattr(p, "heartRateBpm", None) is not None for p in points),
            "cadence": any(getattr(p, "cadenceRpm", None) is not None for p in points),
            "power": any(getattr(p, "powerW", None) is not None for p in points),
            "temperature": any(getattr(p, "temperatureC", None) is not None for p in points),
        }
        return [k for k, ok in checks.items() if ok]

    @staticmethod
    def local_timestamp(utc_ms: int, tz_name: str = "Asia/Shanghai") -> str:
        return timestamp_local_iso(utc_ms, tz_name)
