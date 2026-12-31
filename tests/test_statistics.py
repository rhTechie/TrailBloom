"""Unit tests for frozen playback algorithm and statistics rules (sections 15.8, 15.10)."""
from __future__ import annotations

from typing import Any

import pytest

from backend.app.application.playback_service import PlaybackTimelineService, compile_timeline, resolve_timeline_cursor
from backend.app.application.statistics_service import StatisticsService, compute_partial_at_real_cursor
from backend.app.domain.models import TrackPointModel, TrackSegmentModel, TrackCacheModel


def _act(aid: str, start_ms: int, end_ms: int, elapsed_s: float, dist: float, asc: float, mov: float, date: str = "2026-03-10"):
    return {
        "id": aid, "startTimeUtcMs": start_ms, "endTimeUtcMs": end_ms,
        "elapsedTimeS": elapsed_s, "distanceM": dist, "ascentM": asc, "movingTimeS": mov,
        "classification": "OUTDOOR_TRACK", "localStartDate": date, "summarySource": "session",
    }


def _track(aid: str, points_per_seg: list[list[TrackPointModel]]) -> dict[str, Any]:
    t = TrackCacheModel(
        formatVersion=1, activityId=aid,
        segments=[
            TrackSegmentModel(
                segmentIndex=i, points=pts, startTimeUtcMs=pts[0].timestampUtcMs, endTimeUtcMs=pts[-1].timestampUtcMs,
                pointCount=len(pts), gapBeforeMs=(pts[0].timestampUtcMs - 0) if i == 0 else 0,
            )
            for i, pts in enumerate(points_per_seg)
        ],
        cumulativeDistanceBySegment=[
            [0.0] + [float(k * 10) for k in range(1, len(pts))] for pts in points_per_seg
        ],
    )
    # Recompute true cumulative prefix for synthetic points spaced 10m approx (use provided dist via list below)
    return t.model_dump()


class _FakeRepo:
    def __init__(self, acts):
        self._acts = acts

    def list_activities(self, month=None, classification="OUTDOOR_TRACK", page=1, page_size=1000, **kw):
        items = [a for a in self._acts if a["classification"] == classification]
        if month:
            items = [a for a in items if (a.get("localStartDate") or "").startswith(month)]
        return {"items": items}


class _FakeTrackStore:
    def __init__(self, tracks):
        self._tracks = tracks

    def read_raw(self, aid):
        return self._tracks.get(aid)


def _p(ts_ms: int, lon: float, alt: float = 100.0, dist: float | None = None, ca: float | None = 0.0) -> TrackPointModel:
    return TrackPointModel(
        timestampUtcMs=ts_ms, latitudeWgs84=31.23, longitudeWgs84=lon,
        speedMps=5.0, altitudeM=alt, distanceM=dist, cumulativeAscentM=ca,
    )


def test_compressed_timeline_uses_elapsed_time_and_1000ms_gap():
    s0 = 1_770_000_000_000
    a1 = _act("a" * 32, s0, s0 + 3_600_000, elapsed_s=3600, dist=20000, asc=100, mov=3500)  # real span 3600s, elapsed 3600s
    a2 = _act("b" * 32, s0 + 86_400_000, s0 + 86_400_000 + 1_800_000, elapsed_s=1200, dist=10000, asc=50, mov=1100, date="2026-03-11")
    tl = compile_timeline([a2, a1], mode="compressed")  # unsorted input -> sorted by startTimeUtcMs
    ivs = tl["intervals"]
    assert len(ivs) == 2
    assert ivs[0]["activityId"] == "a" * 32
    assert ivs[0]["logicalDurationMs"] == 3_600_000  # elapsedTimeS * 1000
    assert ivs[1]["logicalDurationMs"] == 1_200_000
    # Fixed inter-activity gap = next logicalStart - prev logicalEnd == 1000 ms
    assert ivs[1]["logicalStartMs"] - ivs[0]["logicalEndMs"] == 1000

    # Resolve cursor inside first activity
    r_mid = resolve_timeline_cursor(tl, 1_800_000)
    assert r_mid["state"] == "in_activity" and r_mid["activityId"] == "a" * 32
    # Cursor in inter-activity gap (after first active logical end)
    r_gap = resolve_timeline_cursor(tl, 3_600_500)
    assert r_gap["state"] == "in_gap" and r_gap["activityId"] is None


def test_calendar_and_per_activity_modes():
    s0 = 1_770_000_000_000
    a1 = _act("a" * 32, s0, s0 + 60_000, elapsed_s=60, dist=1000, asc=10, mov=50)
    # Gap of 10 minutes (600000ms > 300000ms) -> compressed to 1000ms in calendar
    a2 = _act("b" * 32, s0 + 600_000, s0 + 660_000, elapsed_s=60, dist=2000, asc=20, mov=55)
    tl = compile_timeline([a1, a2], mode="calendar")
    ivs = tl["intervals"]
    assert ivs[1]["logicalStartMs"] - ivs[0]["logicalEndMs"] == 1000

    # per_activity only plays selected activity (or first if none selected)
    tl_sel = compile_timeline([a1, a2], mode="per_activity", selected_activity_id="b" * 32)
    assert len(tl_sel["intervals"]) == 1 and tl_sel["intervals"][0]["activityId"] == "b" * 32
    tl_default = compile_timeline([a1, a2], mode="per_activity")
    assert len(tl_default["intervals"]) == 1


def test_current_point_is_last_point_le_realcursor_and_no_gap_interpolation():
    s0 = 1_770_000_000_000
    # Segment 0: points at 0s, 10s, 20s. Segment 1 after 120s gap: points at 140s, 150s
    p1 = [_p(s0, 121.4700, alt=100, dist=0, ca=0), _p(s0 + 10_000, 121.4701, alt=110, dist=100, ca=10), _p(s0 + 20_000, 121.4702, alt=112, dist=200, ca=12)]
    p2 = [_p(s0 + 140_000, 121.4800, alt=150, dist=5000, ca=999), _p(s0 + 150_000, 121.4801, alt=152, dist=5100, ca=1000)]
    track = _track("c" * 32, [p1, p2])
    act = _act("c" * 32, s0, s0 + 150_000, elapsed_s=150, dist=5200, asc=100, mov=140)

    # Real cursor at 15s (between point at 10s and 20s): current point must be point at 10s, lon 121.4701 (no linear interpolation!)
    pv = compute_partial_at_real_cursor(track, act, s0 + 15_000)
    assert pv["point"]["longitudeWgs84"] == pytest.approx(121.4701)
    assert pv["point"]["distanceM"] == 100
    assert pv["distanceM"] == pytest.approx(100.0)
    assert pv["ascentM"] == 10

    # Real cursor inside 120s time gap (at 80s): must hold at last point of segment 0 (20s), never interpolate to next segment
    pv_gap = compute_partial_at_real_cursor(track, act, s0 + 80_000)
    assert pv_gap["point"]["longitudeWgs84"] == pytest.approx(121.4702)
    assert pv_gap["point"]["longitudeWgs84"] < 121.475  # not pulled toward 121.48

    # Fallback when point distanceM None and cumulativeAscentM None -> integrate haversine & >=3m deltas only
    q1 = [
        TrackPointModel(timestampUtcMs=s0, latitudeWgs84=31.23, longitudeWgs84=121.47, altitudeM=100, distanceM=None, cumulativeAscentM=None),
        TrackPointModel(timestampUtcMs=s0 + 10_000, latitudeWgs84=31.2302, longitudeWgs84=121.47, altitudeM=101.5, distanceM=None, cumulativeAscentM=None),  # +1.5m < 3 ignored
        TrackPointModel(timestampUtcMs=s0 + 20_000, latitudeWgs84=31.2304, longitudeWgs84=121.47, altitudeM=105.0, distanceM=None, cumulativeAscentM=None), # +3.5m >= 3 kept
    ]
    track2 = _track("d" * 32, [q1])
    track2["cumulativeDistanceBySegment"] = []  # Force pure haversine fallback integration path
    pv2 = compute_partial_at_real_cursor(track2, _act("d" * 32, s0, s0 + 20_000, 20, 500, 10, 20), s0 + 20_000)
    assert pv2["distanceM"] > 40.0  # spherical integration over ~44m two edges
    assert pv2["ascentM"] == pytest.approx(3.5)


def test_statistics_service_year_month_cursor_and_summary_source():
    s0 = 1_770_000_000_000  # pick fixed local date via local_date_str
    from backend.app.domain.policies import local_date_str
    d1 = local_date_str(s0, "Asia/Shanghai")
    acts = [
        _act("a" * 32, s0, s0 + 100_000, 100, 1000.0, 20.0, 90.0, date=d1),
        _act("b" * 32, s0 + 200_000, s0 + 300_000, 100, 2000.0, 30.0, 180.0, date=d1),
    ]
    acts[0]["summarySource"] = "session"
    acts[1]["summarySource"] = "mixed"
    tb0 = acts[1]["startTimeUtcMs"]
    track_b = _track("b" * 32, [[
        _p(tb0 + off, 121.47 + idx * 0.0001, 100, float(d), float(a))
        for idx, (off, d, a) in enumerate([(0, 0, 0), (20_000, 400, 6), (40_000, 800, 12), (60_000, 1200, 18), (80_000, 1600, 24), (100_000, 2000, 30)])
    ]])
    store = _FakeTrackStore({"b" * 32: track_b})
    tls = PlaybackTimelineService()
    ss = StatisticsService(_FakeRepo(acts), store, tls)

    year = ss.get_stats()
    assert set(year.keys()) == {"scope", "distanceM", "ascentM", "activityCount", "activeDayCount", "movingTimeS", "partialActivityId", "summarySource"}
    assert year["scope"] == "year" and year["activityCount"] == 2 and year["activeDayCount"] == 1
    assert year["partialActivityId"] is None and year["summarySource"] == "mixed"
    assert year["distanceM"] == pytest.approx(3000.0)

    # Logical cursor inside second activity (midpoint): first completed (1000m, 20m ascent, 90s moving), second partial (~half)
    tl = tls.compile(acts, mode="compressed")
    iv0 = tl["intervals"][0]
    second_start = iv0["logicalEndMs"] + 1000  # 1000ms inter gap
    cursor_ms = second_start + 50_000  # half of second activity's 100s logical duration
    cur = ss.get_stats(cursor_utc_ms=cursor_ms, mode="compressed")
    assert cur["partialActivityId"] == "b" * 32
    # Step-point lookup at realCursor = t0 + 50s picks point at t0 + 40s (distanceM=800, ascent=12)
    assert cur["distanceM"] == pytest.approx(1000.0 + 800.0)
    assert cur["ascentM"] == pytest.approx(20.0 + 12.0)
    assert cur["movingTimeS"] == pytest.approx(90.0 + 90.0, rel=0.05)
