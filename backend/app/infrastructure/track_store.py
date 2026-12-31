"""TrackStore: .json.gz track cache per section 15.6 JSON Schema.

Layout inside gzip:
{
  "formatVersion": 1,
  "activityId": "<32 lowercase hex>",
  "coordinateReference": "WGS84",
  "segments": [{"segmentIndex": 0, "points": [ {...point...}, ... ]}, ...],
  ... (optional laps and cumulativeDistanceBySegment metadata)
}
"""
from __future__ import annotations

import gzip
import json
import math
import os
from pathlib import Path
from typing import Any, Optional

from ..domain.models import TrackCacheModel, TrackPointModel
from ..domain.policies import timestamp_local_iso
from ..settings import TRACK_FORMAT_VERSION

ALLOWED_POINT_KEYS = {
    "timestampUtcMs", "latitudeWgs84", "longitudeWgs84", "speedMps", "altitudeM",
    "heartRateBpm", "cadenceRpm", "powerW", "temperatureC", "distanceM",
    "cumulativeAscentM", "qualityFlags", "timestampLocal",
}


def validate_track_payload(payload: dict[str, Any]) -> None:
    """Validate section 15.6 schema constraints without external packages."""
    if payload.get("formatVersion") != TRACK_FORMAT_VERSION:
        raise ValueError("formatVersion must be 1")
    aid = payload.get("activityId")
    if not isinstance(aid, str) or len(aid) != 32 or any(c not in "0123456789abcdef" for c in aid):
        raise ValueError("activityId must match ^[a-f0-9]{32}$")
    if payload.get("coordinateReference") != "WGS84":
        raise ValueError("coordinateReference must be WGS84")
    segs = payload.get("segments")
    if not isinstance(segs, list):
        raise ValueError("segments must be an array")
    for s in segs:
        if not isinstance(s, dict) or not isinstance(s.get("segmentIndex"), int) or s["segmentIndex"] < 0:
            raise ValueError("segmentIndex must be integer >= 0")
        pts = s.get("points")
        if not isinstance(pts, list):
            raise ValueError("segment points must be array")
        for p in pts:
            if not isinstance(p, dict):
                raise ValueError("point must be object")
            for req in ("timestampUtcMs", "latitudeWgs84", "longitudeWgs84"):
                if req not in p or p[req] is None:
                    raise ValueError(f"point missing required {req}")
            if not isinstance(p["timestampUtcMs"], int):
                raise ValueError("timestampUtcMs must be integer")
            if not isinstance(p["latitudeWgs84"], (int, float)) or not (-90.0 <= p["latitudeWgs84"] <= 90.0):
                raise ValueError("latitudeWgs84 out of range")
            if not isinstance(p["longitudeWgs84"], (int, float)) or not (-180.0 <= p["longitudeWgs84"] <= 180.0):
                raise ValueError("longitudeWgs84 out of range")


class TrackStore:
    def __init__(self, tracks_dir: Path | str):
        self.tracks_dir = Path(tracks_dir).resolve()
        self.tracks_dir.mkdir(parents=True, exist_ok=True)

    def path_for(self, activity_id: str) -> Path:
        if not activity_id or any(ch in activity_id for ch in ("/", "\\", "..", "\x00")):
            raise ValueError("invalid activity id")
        p = (self.tracks_dir / f"{activity_id}.json.gz").resolve()
        if p.parent != self.tracks_dir:
            raise ValueError("track path escapes tracks directory")
        return p

    def exists(self, activity_id: str) -> bool:
        return self.path_for(activity_id).is_file()

    def cleanup_temp_files(self) -> int:
        removed = 0
        for f in self.tracks_dir.glob("*.tmp"):
            try:
                f.unlink()
                removed += 1
            except OSError:
                pass
        return removed

    def write_atomic(self, track: TrackCacheModel) -> str:
        payload = track.model_dump(exclude_none=False)
        # Cache does not persist timestampLocal (computed on API response)
        for s in payload["segments"]:
            for p in s["points"]:
                p.pop("timestampLocal", None)
        validate_track_payload(payload)
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        final = self.path_for(track.activityId)
        tmp = self.tracks_dir / f"{track.activityId}_{os.getpid()}.tmp"
        with gzip.open(tmp, "wb", compresslevel=6) as f:
            f.write(raw)
        with gzip.open(tmp, "rb") as f:
            verified = json.loads(f.read().decode("utf-8"))
        validate_track_payload(verified)
        os.replace(tmp, final)
        return f"{track.activityId}.json.gz"

    def read_raw(self, activity_id: str) -> Optional[dict[str, Any]]:
        p = self.path_for(activity_id)
        if not p.is_file():
            return None
        with gzip.open(p, "rb") as f:
            payload = json.loads(f.read().decode("utf-8"))
        validate_track_payload(payload)
        return payload

    def get_track_api(
        self,
        activity_id: str,
        detail: str = "full",
        tz_name: str = "Asia/Shanghai",
    ) -> Optional[dict[str, Any]]:
        payload = self.read_raw(activity_id)
        if payload is None:
            return None
        out = {
            "formatVersion": payload["formatVersion"],
            "activityId": payload["activityId"],
            "coordinateReference": payload["coordinateReference"],
            "laps": payload.get("laps", []),
            "segments": [],
        }
        display = detail == "display"
        for seg in payload["segments"]:
            src_pts = seg["points"]
            if display:
                # Section 15.8: display uses at most 1 point kept per 5 points (reversible stride)
                selected = [src_pts[i] for i in range(0, len(src_pts), 5)]
            else:
                selected = src_pts
            pts = []
            for p in selected:
                row = {k: v for k, v in p.items() if k in ALLOWED_POINT_KEYS and k != "timestampLocal"}
                # Ensure all standard nullable metric keys exist explicitly as null when missing
                for k in ("speedMps", "altitudeM", "heartRateBpm", "cadenceRpm", "powerW", "temperatureC", "distanceM", "cumulativeAscentM"):
                    row.setdefault(k, None)
                row["qualityFlags"] = list(row.get("qualityFlags", []))
                row["timestampLocal"] = timestamp_local_iso(row["timestampUtcMs"], tz_name)
                pts.append(row)
            seg_out: dict[str, Any] = {
                "segmentIndex": seg["segmentIndex"],
                "points": pts,
            }
            for opt in ("startTimeUtcMs", "endTimeUtcMs", "pointCount", "gapBeforeMs", "qualityFlags"):
                if opt in seg:
                    seg_out[opt] = seg[opt]
            out["segments"].append(seg_out)
        return out

    def delete(self, activity_id: str) -> None:
        p = self.path_for(activity_id)
        if p.exists():
            p.unlink()
