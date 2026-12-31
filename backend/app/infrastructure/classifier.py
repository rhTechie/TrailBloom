"""Outdoor activity classifier per section 15.5.1 (exact classification enums)."""
from __future__ import annotations

from typing import Any, Optional

from fitparse.profile import FIELD_TYPES

from ..domain.enums import Classification
from ..domain.models import RawFitData
from ..domain.policies import fit_datetime_to_utc_ms, is_valid_coordinate, semicircles_to_deg
from ..settings import OUTDOOR_EXCLUDED_SUBSPORTS, PARSER_VERSION


def _enum_values(field_name: str) -> set[str]:
    ft = FIELD_TYPES.get(field_name)
    vals = getattr(ft, "values", []) if ft is not None else []
    items = vals.items() if isinstance(vals, dict) else vals
    out: set[str] = set()
    for pair in items:
        try:
            out.add(str(pair[1]))
        except Exception:
            pass
    return out


KNOWN_SPORT_NAMES = _enum_values("sport") or {"cycling", "running", "swimming"}
KNOWN_SUBSPORT_NAMES = _enum_values("sub_sport") or {"road", "indoor_cycling", "virtual_activity", "spin"}

# Sub_sport values that are meaningful under sport=cycling (others are unknown or field conflicts)
CYCLING_COMPATIBLE_SUBSPORTS = {
    "generic", "road", "mountain", "downhill", "cyclocross", "commuting",
    "gravel", "gravel_cycling", "e_bike_fitness", "e_bike_mountain", "e_bike", "e_biking",
    "e_mountain_bike", "mixed_surface", "track_cycling", "track", "bmx", "recumbent",
    "touring", "street", "indoor_cycling", "virtual_activity", "spin", "indoor_training",
}


def count_valid_gps_points(records: list[dict[str, Any]]) -> int:
    """Count records with valid coordinates and valid timestamp (15.5.1 / 15.5.4)."""
    count = 0
    for r in records:
        ts = fit_datetime_to_utc_ms(r.get("timestamp"))
        if ts is None:
            continue
        lat = semicircles_to_deg(r.get("position_lat"))
        lon = semicircles_to_deg(r.get("position_long"))
        if is_valid_coordinate(lat, lon):
            count += 1
    return count


def classify_activity(
    sport: Any,
    sub_sport: Any,
    valid_gps_count: int,
    minimum_valid_points: int = 2,
    multi_session_conflict: bool = False,
    manual_override: Optional[Classification] = None,
) -> tuple[Classification, str, float]:
    """Exact classification policy returning one of the 6 frozen classifications.

    Returns (classification, reason, confidence).
    """
    if multi_session_conflict:
        cls, reason, conf = Classification.REVIEW_REQUIRED, "multi_session_field_conflict", 0.95
    elif sport is None:
        cls, reason, conf = Classification.REVIEW_REQUIRED, "sport_missing", 0.95
    elif sport != "cycling":
        if str(sport) in KNOWN_SPORT_NAMES:
            cls, reason, conf = Classification.NON_CYCLING, f"sport_not_cycling:{sport}", 1.0
        else:
            cls, reason, conf = Classification.REVIEW_REQUIRED, f"sport_unknown:{sport}", 0.9
    elif sub_sport is None:
        cls, reason, conf = Classification.REVIEW_REQUIRED, "sub_sport_missing", 0.95
    elif sub_sport in OUTDOOR_EXCLUDED_SUBSPORTS:
        # Frozen exclusion set from 15.5.1 takes precedence over parser enum dictionary membership
        # (e.g. 'indoor_training' may be absent from fitparse 1.2.0 profile table but must be INDOOR).
        suffix = f":gps_present={valid_gps_count}" if valid_gps_count > 0 else ""
        cls, reason, conf = Classification.INDOOR, f"sub_sport_excluded:{sub_sport}{suffix}", 1.0
    elif sub_sport not in KNOWN_SUBSPORT_NAMES or sub_sport not in CYCLING_COMPATIBLE_SUBSPORTS:
        cls, reason, conf = Classification.REVIEW_REQUIRED, f"sub_sport_unknown_or_conflict:{sub_sport}", 0.9
    else:
        if valid_gps_count >= minimum_valid_points:
            cls = Classification.OUTDOOR_TRACK
            reason = f"outdoor_candidate:{sub_sport}:valid_gps={valid_gps_count}"
            conf = 0.98
        else:
            cls = Classification.OUTDOOR_NO_TRACK
            reason = f"outdoor_candidate_insufficient_valid_gps:{sub_sport}:valid_gps={valid_gps_count}<{minimum_valid_points}"
            conf = 0.97

    if manual_override is not None:
        return (
            manual_override,
            f"manual_override:{manual_override.value} (auto: {reason})",
            1.0,
        )
    return cls, reason, conf


class Classifier:
    def __init__(self, minimum_valid_points: int = 2):
        self.minimum_valid_points = minimum_valid_points

    def classify(self, raw: RawFitData, manual_override: Optional[Classification] = None) -> tuple[Classification, str, float, dict[str, Any]]:
        sessions = raw.sessions
        sports = [s.get("sport") for s in sessions if s.get("sport") is not None]
        subs = [s.get("sub_sport") for s in sessions]
        non_null_subs = [s for s in subs if s is not None]

        conflict = (
            len({str(s) for s in sports}) > 1
            or len({str(s) for s in non_null_subs}) > 1
        )
        sport = sports[0] if sports else raw.fileId.get("sport")
        sub_sport = non_null_subs[0] if non_null_subs else None
        valid_gps = count_valid_gps_points(raw.records)
        cls, reason, conf = classify_activity(
            sport=sport,
            sub_sport=sub_sport,
            valid_gps_count=valid_gps,
            minimum_valid_points=self.minimum_valid_points,
            multi_session_conflict=conflict,
            manual_override=manual_override,
        )
        meta = {
            "sport": sport,
            "subSport": sub_sport,
            "sportRaw": sessions[0]["_raw"].get("sport") if sessions and "_raw" in sessions[0] else None,
            "subSportRaw": sessions[0]["_raw"].get("sub_sport") if sessions and "_raw" in sessions[0] else None,
            "validGpsCount": valid_gps,
            "rawRecordCount": len(raw.records),
            "sessionCount": len(sessions),
            "parserVersion": PARSER_VERSION,
        }
        return cls, reason, conf, meta
