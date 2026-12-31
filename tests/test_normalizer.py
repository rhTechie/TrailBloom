"""Unit tests for Normalizer and coordinate/time rules (sections 15.5.2 - 15.5.4)."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest

from backend.app.domain.models import RawFitData
from backend.app.domain.policies import fit_datetime_to_utc_ms, local_date_str, semicircles_to_deg
from backend.app.infrastructure.normalizer import Normalizer
from backend.app.infrastructure.track_quality import TrackQualityService

SEM = 180.0 / (2 ** 31)


def test_semicircle_exact_formula():
    n = Normalizer()
    lat_int = 382075942
    lon_int = 1417022213
    rec = {"timestamp": datetime(2026, 3, 13, 11, 45, 46), "position_lat": lat_int, "position_long": lon_int}
    p = n.normalize_record(rec)
    assert p.latitudeWgs84 == pytest.approx(lat_int * SEM, rel=1e-12)
    assert p.longitudeWgs84 == pytest.approx(lon_int * SEM, rel=1e-12)
    assert p.latitudeWgs84 == pytest.approx(32.025, rel=1e-3)


def test_field_priority_enhanced_speed_and_altitude():
    n = Normalizer()
    rec = {
        "timestamp": datetime(2026, 3, 13, 0, 0, 0),
        "position_lat": 200000000, "position_long": 200000000,
        "speed": 3.0, "enhanced_speed": 7.5,
        "altitude": 10.0, "enhanced_altitude": 22.5,
    }
    p = n.normalize_record(rec)
    assert p.speedMps == 7.5
    assert p.altitudeM == 22.5

    # Fallback when enhanced_* missing
    rec2 = dict(rec, enhanced_speed=None, enhanced_altitude=None)
    p2 = n.normalize_record(rec2)
    assert p2.speedMps == 3.0
    assert p2.altitudeM == 10.0


def test_missing_metrics_are_null_never_zero_and_real_zero_kept():
    n = Normalizer()
    p = n.normalize_record({"timestamp": datetime(2026, 1, 1), "position_lat": 0, "position_long": 0})
    assert p.speedMps is None and p.altitudeM is None
    assert p.heartRateBpm is None and p.cadenceRpm is None and p.powerW is None and p.temperatureC is None and p.distanceM is None
    # Latitude/longitude zero at equator+prime meridian is a real coordinate, while metric zeros only when FIT gives 0
    assert p.latitudeWgs84 == 0.0 and p.longitudeWgs84 == 0.0

    p_zero = n.normalize_record({
        "timestamp": datetime(2026, 1, 1), "position_lat": 1000, "position_long": 1000,
        "speed": 0.0, "heart_rate": 0, "power": 0, "temperature": 0, "distance": 0.0,
    })
    assert p_zero.speedMps == 0.0 and p_zero.heartRateBpm == 0.0 and p_zero.powerW == 0.0 and p_zero.temperatureC == 0.0 and p_zero.distanceM == 0.0


def test_fit_epoch_and_shanghai_local_date_month_boundary():
    # 2026-01-31T16:30:00Z is 2026-02-01 00:30 in Asia/Shanghai (+8)
    dt_utc = datetime(2026, 1, 31, 16, 30, 0, tzinfo=timezone.utc)
    expected_ms = int(dt_utc.timestamp() * 1000)
    assert fit_datetime_to_utc_ms(datetime(2026, 1, 31, 16, 30, 0)) == expected_ms
    assert local_date_str(expected_ms, "Asia/Shanghai") == "2026-02-01"


def test_invalid_coordinates_dropped_with_invalid_coordinate_diagnostic():
    base = fit_datetime_to_utc_ms(datetime(2026, 5, 1, 0, 0, 0))
    n = Normalizer()
    pts = [
        n.normalize_record({"timestamp": datetime.fromtimestamp(base / 1000, tz=timezone.utc).replace(tzinfo=None), "position_lat": 180000000, "position_long": 400000000}),  # lon > 180 after semicircle (~33.5? check below)
    ]
    # Construct explicit normalized points out of range directly
    from backend.app.domain.models import NormalizedPoint
    raw_pts = [
        NormalizedPoint(timestampUtcMs=base, latitudeWgs84=32.0, longitudeWgs84=118.8),
        NormalizedPoint(timestampUtcMs=base + 5000, latitudeWgs84=95.0, longitudeWgs84=118.8),   # invalid lat
        NormalizedPoint(timestampUtcMs=base + 10000, latitudeWgs84=32.0, longitudeWgs84=-190.0), # invalid lon
        NormalizedPoint(timestampUtcMs=None, latitudeWgs84=32.0, longitudeWgs84=118.8),         # invalid timestamp
        NormalizedPoint(timestampUtcMs=base + 15000, latitudeWgs84=32.001, longitudeWgs84=118.801),
    ]
    qr = TrackQualityService().process("a" * 32, "b" * 64, raw_pts)
    assert qr.validPointCount == 2
    assert qr.removedInvalidCoord == 2
    assert qr.removedInvalidTime == 1
    codes = [d.code for d in qr.diagnostics]
    assert "INVALID_COORDINATE" in codes
    assert "INVALID_TIMESTAMP" in codes
