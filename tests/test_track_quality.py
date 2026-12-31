"""Unit tests for track cleaning, segmentation, JSON Schema and display thinning (15.5.5, 15.6, 15.8)."""
from __future__ import annotations

import json
import re

import pytest

from backend.app.domain.models import TrackCacheModel, TrackPointModel, TrackSegmentModel
from backend.app.infrastructure.track_quality import TrackQualityService
from backend.app.infrastructure.track_store import TrackStore
from tests.conftest import BASE_UTC_MS, make_norm_point


def test_stable_sort_by_timestamp():
    pts = [
        make_norm_point(BASE_UTC_MS + 10000),
        make_norm_point(BASE_UTC_MS),
        make_norm_point(BASE_UTC_MS + 5000),
    ]
    qr = TrackQualityService().process("a" * 32, "b" * 64, pts)
    ts = [p.timestampUtcMs for p in qr.points]
    assert ts == sorted(ts) == [BASE_UTC_MS, BASE_UTC_MS + 5000, BASE_UTC_MS + 10000]
    assert "TIME_OUT_OF_ORDER" in qr.qualityFlags


def test_duplicate_same_time_and_coord_merged_last_non_null():
    pts = [
        make_norm_point(BASE_UTC_MS, lat=31.23, lon=121.47, speed=None, alt=10.0, hr=120, dist=0.0),
        make_norm_point(BASE_UTC_MS, lat=31.23, lon=121.47, speed=6.5, alt=None, hr=None, dist=1.0),
        make_norm_point(BASE_UTC_MS + 5000, lat=31.2301, lon=121.4701, speed=5.0),
    ]
    qr = TrackQualityService().process("a" * 32, "b" * 64, pts)
    assert qr.validPointCount == 2
    assert qr.mergedDuplicateCount == 1
    first = qr.points[0]
    assert first.speedMps == 6.5
    assert first.altitudeM == 10.0     # last non-null preserved from earlier duplicate
    assert first.heartRateBpm == 120.0


def test_gap_over_30s_creates_new_segment_no_cross_distance():
    # Point separation of 10m along latitude (~0.00009 deg)
    d_lat = 0.00009
    pts = [
        make_norm_point(BASE_UTC_MS, lat=31.23, lon=121.47, speed=3.0, alt=10.0),
        make_norm_point(BASE_UTC_MS + 10000, lat=31.23 + d_lat, lon=121.47, speed=3.0, alt=15.0),   # 10s -> same segment
        make_norm_point(BASE_UTC_MS + 41000, lat=31.23 + 2 * d_lat, lon=121.47, speed=3.0, alt=20.0), # dt=31s > 30s -> new segment
        make_norm_point(BASE_UTC_MS + 51000, lat=31.23 + 3 * d_lat, lon=121.47, speed=3.0, alt=25.0),
    ]
    qr = TrackQualityService(gap_split_seconds=30, jump_speed_kmh=180).process("a" * 32, "b" * 64, pts)
    assert len(qr.segments) == 2
    assert qr.gapCount == 1
    assert qr.segments[0].pointCount == 2 and qr.segments[1].pointCount == 2
    assert qr.segments[1].gapBeforeMs == 31000
    # Each segment's integrated distance resets to 0 at segment start (no cross-segment distance)
    assert qr.cumulativeDistanceBySegment[1][0] == 0.0
    # Two unbroken segment-internal edges of ~10m each; the 31s gap edge is NEVER integrated
    assert qr.trackDistanceM == pytest.approx(20.0, rel=0.05)


def test_exact_30s_boundary_not_split_strictly_greater():
    pts = [
        make_norm_point(BASE_UTC_MS, lat=31.23),
        make_norm_point(BASE_UTC_MS + 30000, lat=31.2303),  # dt = exactly 30s
    ]
    qr = TrackQualityService(gap_split_seconds=30, jump_speed_kmh=180).process("a" * 32, "b" * 64, pts)
    assert len(qr.segments) == 1


def test_jump_over_180kmh_flags_later_point_gps_jump_and_breaks_segment():
    # 0.0015 deg lat ~ 167 m. In 1 second -> ~167 m/s -> ~601 km/h > 180 km/h -> JUMP
    pts = [
        make_norm_point(BASE_UTC_MS, lat=31.23, lon=121.47),
        make_norm_point(BASE_UTC_MS + 1000, lat=31.2301, lon=121.47),  # ~11m in 1s = 40km/h normal
        make_norm_point(BASE_UTC_MS + 2000, lat=31.2317, lon=121.47),  # ~178m in 1s = 640km/h jump!
    ]
    qr = TrackQualityService(gap_split_seconds=30, jump_speed_kmh=180).process("a" * 32, "b" * 64, pts)
    assert len(qr.segments) == 2
    assert qr.jumpCount == 1
    jump_points = [p for p in qr.points if "GPS_JUMP" in p.qualityFlags]
    assert len(jump_points) == 1
    assert jump_points[0].timestampUtcMs == BASE_UTC_MS + 2000  # 后一节点标记 GPS_JUMP
    assert qr.segments[1].points[0].qualityFlags == jump_points[0].qualityFlags or "GPS_JUMP" in qr.segments[1].points[0].qualityFlags


def _minimal_schema_validator(instance, schema):
    """Tiny recursive validator covering the keywords used in section 15.6 JSON Schema."""
    if "const" in schema:
        assert instance == schema["const"], f"const mismatch {instance} != {schema['const']}"
        return
    if "type" in schema:
        t = schema["type"]
        types = t if isinstance(t, list) else [t]
        ok = False
        for tt in types:
            if tt == "object" and isinstance(instance, dict): ok = True
            elif tt == "array" and isinstance(instance, list): ok = True
            elif tt == "string" and isinstance(instance, str): ok = True
            elif tt == "integer" and isinstance(instance, int) and not isinstance(instance, bool): ok = True
            elif tt == "number" and isinstance(instance, (int, float)) and not isinstance(instance, bool): ok = True
            elif tt == "null" and instance is None: ok = True
        assert ok, f"type mismatch: {type(instance)} not in {types}"
    if isinstance(instance, (int, float)) and not isinstance(instance, bool):
        if "minimum" in schema: assert instance >= schema["minimum"]
        if "maximum" in schema: assert instance <= schema["maximum"]
    if isinstance(instance, str) and "pattern" in schema:
        assert re.search(schema["pattern"], instance), f"pattern mismatch {instance}"
    if isinstance(instance, dict):
        for req in schema.get("required", []):
            assert req in instance, f"missing required key {req}"
        for k, sub in schema.get("properties", {}).items():
            if k in instance:
                _minimal_schema_validator(instance[k], sub)
    if isinstance(instance, list) and "items" in schema:
        for item in instance:
            _minimal_schema_validator(item, schema["items"])


def test_track_store_writes_section_15_6_json_schema(tmp_path):
    pts = [TrackPointModel(timestampUtcMs=BASE_UTC_MS + i * 1000, latitudeWgs84=31.23 + i * 1e-5, longitudeWgs84=121.47) for i in range(7)]
    seg = TrackSegmentModel(segmentIndex=0, points=pts, startTimeUtcMs=pts[0].timestampUtcMs, endTimeUtcMs=pts[-1].timestampUtcMs, pointCount=len(pts))
    track = TrackCacheModel(formatVersion=1, activityId="0123456789abcdef0123456789abcdef", segments=[seg], cumulativeDistanceBySegment=[[0.0] * 7])
    store = TrackStore(tmp_path)
    store.write_atomic(track)
    loaded = store.read_raw(track.activityId)
    assert loaded is not None

    schema = {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "TrailBloomTrack",
        "type": "object",
        "required": ["formatVersion", "activityId", "coordinateReference", "segments"],
        "properties": {
            "formatVersion": {"const": 1},
            "activityId": {"type": "string", "pattern": "^[a-f0-9]{32}$"},
            "coordinateReference": {"const": "WGS84"},
            "segments": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["segmentIndex", "points"],
                    "properties": {
                        "segmentIndex": {"type": "integer", "minimum": 0},
                        "points": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "required": ["timestampUtcMs", "latitudeWgs84", "longitudeWgs84"],
                                "properties": {
                                    "timestampUtcMs": {"type": "integer"},
                                    "latitudeWgs84": {"type": "number", "minimum": -90, "maximum": 90},
                                    "longitudeWgs84": {"type": "number", "minimum": -180, "maximum": 180},
                                    "speedMps": {"type": ["number", "null"]},
                                    "altitudeM": {"type": ["number", "null"]},
                                    "heartRateBpm": {"type": ["number", "null"]},
                                    "cadenceRpm": {"type": ["number", "null"]},
                                    "powerW": {"type": ["number", "null"]},
                                    "temperatureC": {"type": ["number", "null"]},
                                    "distanceM": {"type": ["number", "null"]},
                                    "cumulativeAscentM": {"type": ["number", "null"]},
                                    "qualityFlags": {"type": "array", "items": {"type": "string"}},
                                },
                            },
                        },
                    },
                },
            },
        },
    }
    _minimal_schema_validator(loaded, schema)

    # /track display thinning: at most 1 kept per 5 points, and full has timestampLocal
    full_api = store.get_track_api(track.activityId, detail="full")
    disp_api = store.get_track_api(track.activityId, detail="display")
    assert len(full_api["segments"][0]["points"]) == 7
    assert all("timestampLocal" in p for p in full_api["segments"][0]["points"])
    disp_pts = disp_api["segments"][0]["points"]
    assert len(disp_pts) == len(range(0, 7, 5))  # indices 0, 5 -> 2 points
    assert disp_pts[0]["timestampUtcMs"] == pts[0].timestampUtcMs and disp_pts[1]["timestampUtcMs"] == pts[5].timestampUtcMs
