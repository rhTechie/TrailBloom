"""Unit tests for exact classification rules and enum values (section 15.5.1)."""
from __future__ import annotations

from datetime import datetime

import pytest

from backend.app.domain.enums import Classification
from backend.app.domain.models import RawFitData
from backend.app.infrastructure.classifier import Classifier, classify_activity
from tests.conftest import BASE_UTC_MS, make_norm_point  # noqa: F401


def test_frozen_classification_enum_members():
    values = {c.value for c in Classification}
    assert values == {
        "OUTDOOR_TRACK", "OUTDOOR_NO_TRACK", "INDOOR", "NON_CYCLING", "REVIEW_REQUIRED", "PARSE_ERROR",
    }


@pytest.mark.parametrize("sub_sport,gps,expected", [
    ("road", 10, "OUTDOOR_TRACK"),
    ("gravel_cycling", 5, "OUTDOOR_TRACK"),
    ("commuting", 2, "OUTDOOR_TRACK"),
    ("road", 1, "OUTDOOR_NO_TRACK"),
    ("road", 0, "OUTDOOR_NO_TRACK"),
    ("indoor_cycling", 500, "INDOOR"),
    ("virtual_activity", 99, "INDOOR"),
    ("spin", 20, "INDOOR"),
    ("indoor_training", 10, "INDOOR"),
    (None, 50, "REVIEW_REQUIRED"),
    ("some_unknown_sub", 50, "REVIEW_REQUIRED"),
])
def test_outdoor_classification_rules(sub_sport, gps, expected):
    cls, reason, conf = classify_activity("cycling", sub_sport, gps, minimum_valid_points=2)
    assert cls.value == expected
    assert isinstance(reason, str) and len(reason) > 0
    assert 0.0 <= conf <= 1.0


def test_sport_must_be_cycling_and_unknown_sports_review():
    assert classify_activity("running", "road", 100)[0] == Classification.NON_CYCLING
    assert classify_activity(None, "road", 100)[0] == Classification.REVIEW_REQUIRED
    assert classify_activity("totally_unknown_sport", "road", 100)[0] == Classification.REVIEW_REQUIRED


def test_indoor_with_gps_reason_mentions_gps():
    cls, reason, _ = classify_activity("cycling", "indoor_cycling", 361, 2)
    assert cls == Classification.INDOOR
    assert "361" in reason  # explicitly records GPS presence in reason


def test_classifier_from_rawfitdata_multi_session_conflict_and_override():
    c = Classifier(2)
    from backend.app.infrastructure.classifier import count_valid_gps_points
    # Two sessions with conflicting sub_sports -> REVIEW_REQUIRED
    sem_lat = int(31.23 / (180.0 / 2**31))
    sem_lon = int(121.47 / (180.0 / 2**31))
    ts = datetime.fromtimestamp(BASE_UTC_MS / 1000, tz=None)
    records = [
        {"timestamp": ts, "position_lat": sem_lat, "position_long": sem_lon},
        {"timestamp": datetime.fromtimestamp((BASE_UTC_MS + 5000) / 1000, tz=None), "position_lat": sem_lat + 500, "position_long": sem_lon + 500},
    ]
    raw = RawFitData(
        fileName="synthetic.fit",
        sessions=[
            {"sport": "cycling", "sub_sport": "road", "timestamp": ts, "_raw": {}},
            {"sport": "cycling", "sub_sport": "indoor_cycling", "timestamp": ts, "_raw": {}},
        ],
        records=records,
    )
    cls, reason, _, _ = c.classify(raw)
    assert cls == Classification.REVIEW_REQUIRED
    assert "conflict" in reason

    # Manual override wins
    raw2 = RawFitData(
        fileName="synthetic2.fit",
        sessions=[{"sport": "cycling", "sub_sport": "road", "timestamp": ts, "_raw": {}}],
        records=records,
    )
    cls2, reason2, conf2, _ = c.classify(raw2, manual_override=Classification.REVIEW_REQUIRED)
    assert cls2 == Classification.REVIEW_REQUIRED
    assert "manual_override" in reason2 and conf2 == 1.0
