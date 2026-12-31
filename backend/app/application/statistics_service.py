"""StatisticsService per sections 7.2 and 15.8, 15.10.

Frozen rules:
- Completed activities contribute their summary values (session preferred, recomputed fallback).
- Current activity partial distance prefers current point distanceM (baseline-subtracted),
  else spherical distance integrated between adjacent valid points within segments only.
- Current activity partial ascent prefers current point cumulativeAscentM, else positive
  altitude differences >= 3 m within segments (single positive delta < 3 m ignored).
- Current point is the last point in current segment with timestampUtcMs <= realCursor.
"""
from __future__ import annotations

import bisect
import math
from typing import Any, Optional

from ..domain.policies import bearing_deg, haversine_m
from .playback_service import PlaybackTimelineService, resolve_timeline_cursor


def _aggregate_summary_source(sources: list[str]) -> str:
    non_empty = [s for s in sources if s in ("session", "recomputed", "mixed")]
    if not non_empty:
        return "session"
    if all(s == "session" for s in non_empty):
        return "session"
    if all(s == "recomputed" for s in non_empty):
        return "recomputed"
    return "mixed"


def compute_partial_at_real_cursor(
    track_payload: Optional[dict[str, Any]],
    activity: dict[str, Any],
    real_cursor_utc_ms: Optional[int],
) -> dict[str, Any]:
    """Compute partial distance, ascent, moving time and current point for one activity."""
    if not track_payload or real_cursor_utc_ms is None:
        return {
            "distanceM": 0.0, "ascentM": 0.0, "movingTimeS": 0.0,
            "point": None, "segmentIndex": None, "pointIndexInSegment": -1, "progress": 0.0,
        }

    segments = track_payload.get("segments", [])
    all_ts: list[int] = []
    index_map: list[tuple[int, int]] = []  # (segIdx, localIdx)
    seg_integrated_base: list[float] = []
    running_int = 0.0
    for seg in segments:
        pts = seg.get("points", [])
        seg_integrated_base.append(running_int)
        # Segment length via haversine for integrated fallback prefix
        # Prefer precomputed cumulativeDistanceBySegment if present for O(1) exact prefix lookup
        for li in range(len(pts)):
            all_ts.append(int(pts[li]["timestampUtcMs"]))
            index_map.append((seg["segmentIndex"], li))
        seg_int = track_payload.get("cumulativeDistanceBySegment", [])
        seg_idx_pos = len(seg_integrated_base) - 1
        if seg_idx_pos < len(seg_int) and seg_int[seg_idx_pos]:
            running_int += float(seg_int[seg_idx_pos][-1])
        else:
            for k in range(1, len(pts)):
                running_int += haversine_m(
                    pts[k - 1]["latitudeWgs84"], pts[k - 1]["longitudeWgs84"],
                    pts[k]["latitudeWgs84"], pts[k]["longitudeWgs84"],
                )

    if not all_ts or real_cursor_utc_ms < all_ts[0]:
        return {
            "distanceM": 0.0, "ascentM": 0.0, "movingTimeS": 0.0,
            "point": None, "segmentIndex": None, "pointIndexInSegment": -1, "progress": 0.0,
        }

    g = bisect.bisect_right(all_ts, real_cursor_utc_ms) - 1
    g = max(0, min(len(all_ts) - 1, g))
    si, li = index_map[g]
    # Find the segment object with segmentIndex == si
    seg = next((s for s in segments if s["segmentIndex"] == si), None)
    if seg is None or not seg["points"]:
        return {
            "distanceM": 0.0, "ascentM": 0.0, "movingTimeS": 0.0,
            "point": None, "segmentIndex": None, "pointIndexInSegment": -1, "progress": 0.0,
        }
    pts = seg["points"]
    p = pts[li]

    # Partial distance: prefer point distanceM (baseline subtracted); else segment-internal integration
    partial_dist: Optional[float] = None
    if p.get("distanceM") is not None:
        d0: Optional[float] = None
        for s in segments:
            for q in s["points"]:
                if q["timestampUtcMs"] > p["timestampUtcMs"]:
                    break
                if q.get("distanceM") is not None:
                    d0 = q["distanceM"]
                    break
            if d0 is not None:
                break
        partial_dist = max(0.0, float(p["distanceM"]) - float(d0 if d0 is not None else 0.0))
    else:
        seg_cum_list = track_payload.get("cumulativeDistanceBySegment", [])
        if si < len(seg_cum_list) and li < len(seg_cum_list[si]):
            partial_dist = float(seg_integrated_base[si] + seg_cum_list[si][li])
        else:
            integ = float(seg_integrated_base[si])
            for k in range(1, li + 1):
                integ += haversine_m(
                    pts[k - 1]["latitudeWgs84"], pts[k - 1]["longitudeWgs84"],
                    pts[k]["latitudeWgs84"], pts[k]["longitudeWgs84"],
                )
            partial_dist = integ

    # Partial ascent: prefer cumulativeAscentM; fallback sum of positive deltas >= 3m
    if p.get("cumulativeAscentM") is not None:
        partial_asc = max(0.0, float(p["cumulativeAscentM"]))
    else:
        asc = 0.0
        for k in range(1, li + 1):
            a0, a1 = pts[k - 1].get("altitudeM"), pts[k].get("altitudeM")
            if a0 is not None and a1 is not None:
                da = a1 - a0
                if da >= 3.0:
                    asc += da
        partial_asc = asc

    # Progress fraction inside real activity span for movingTime proportion
    st = activity.get("startTimeUtcMs") or all_ts[0]
    et = activity.get("endTimeUtcMs") or all_ts[-1]
    progress = max(0.0, min(1.0, (real_cursor_utc_ms - st) / max(1, et - st)))
    mov_full = activity.get("movingTimeS")
    partial_mov = float(mov_full) * progress if mov_full is not None else 0.0

    # Bearing from preceding point inside same segment (or segment start pair)
    bearing = 0.0
    if li >= 1:
        bearing = bearing_deg(
            pts[li - 1]["latitudeWgs84"], pts[li - 1]["longitudeWgs84"],
            pts[li]["latitudeWgs84"], pts[li]["longitudeWgs84"],
        )

    cur_point = {
        "timestampUtcMs": p["timestampUtcMs"],
        "latitudeWgs84": p["latitudeWgs84"],
        "longitudeWgs84": p["longitudeWgs84"],
        "speedMps": p.get("speedMps"),
        "altitudeM": p.get("altitudeM"),
        "heartRateBpm": p.get("heartRateBpm"),
        "cadenceRpm": p.get("cadenceRpm"),
        "powerW": p.get("powerW"),
        "temperatureC": p.get("temperatureC"),
        "distanceM": p.get("distanceM"),
        "cumulativeAscentM": p.get("cumulativeAscentM"),
        "qualityFlags": p.get("qualityFlags", []),
        "bearingDeg": round(bearing, 1),
    }
    return {
        "distanceM": partial_dist,
        "ascentM": partial_asc,
        "movingTimeS": partial_mov,
        "point": cur_point,
        "segmentIndex": si,
        "pointIndexInSegment": li,
        "progress": progress,
    }


class StatisticsService:
    def __init__(self, repo, track_store, timeline_service: PlaybackTimelineService, timezone_name: str = "Asia/Shanghai"):
        self.repo = repo
        self.track_store = track_store
        self.timeline_service = timeline_service
        self.timezone_name = timezone_name

    def get_stats(
        self,
        month: Optional[str] = None,
        classification: str = "OUTDOOR_TRACK",
        cursor_utc_ms: Optional[float] = None,
        mode: str = "compressed",
    ) -> dict[str, Any]:
        month_filter = month
        months = [month] if month else None
        # Use DB list query (exclude pagination cap by page_size=1000)
        acts = self.repo.list_activities(
            month=month_filter, classification=classification, page=1, page_size=1000,
        )["items"]

        scope = "month" if month else "year"

        if cursor_utc_ms is None:
            dist = sum(a["distanceM"] for a in acts if a["distanceM"] is not None)
            asc = sum(a["ascentM"] for a in acts if a["ascentM"] is not None)
            mov = sum(a["movingTimeS"] for a in acts if a["movingTimeS"] is not None)
            days = len({a["localStartDate"] for a in acts if a["localStartDate"]})
            return {
                "scope": scope,
                "distanceM": round(float(dist), 2),
                "ascentM": round(float(asc), 2),
                "activityCount": len(acts),
                "activeDayCount": days,
                "movingTimeS": round(float(mov), 2),
                "partialActivityId": None,
                "summarySource": _aggregate_summary_source([a["summarySource"] for a in acts]),
            }

        # Cursor statistics (15.10: completed summary + current partial)
        # Interpret large values (>= 1e12) as real UTC timestamps; smaller values as logical cursor ms.
        if cursor_utc_ms >= 1_000_000_000_000:
            real_cursor = float(cursor_utc_ms)
            completed: list[dict[str, Any]] = []
            partial_act: Optional[dict[str, Any]] = None
            for a in acts:
                st, et = a.get("startTimeUtcMs"), a.get("endTimeUtcMs")
                if st is None or et is None:
                    continue
                if et <= real_cursor:
                    completed.append(a)
                elif st < real_cursor < et:
                    partial_act = a
                    break
            partial_real_ms: Optional[float] = real_cursor if partial_act is not None else None
            progress_for_move: Optional[float] = None
        else:
            # Build timeline from all OUTDOOR_TRACK (or filtered classification) matching months
            tl_acts = self.repo.list_activities(
                classification="OUTDOOR_TRACK", page=1, page_size=1000,
            )["items"]
            if classification and classification != "OUTDOOR_TRACK":
                allowed_ids = {a["id"] for a in acts}
                tl_acts = [a for a in tl_acts if a["id"] in allowed_ids]
            timeline = self.timeline_service.compile(tl_acts, mode=mode, filter_months=months)
            res = resolve_timeline_cursor(timeline, cursor_utc_ms)
            if res["state"] == "after_all":
                completed = list(tl_acts)
            else:
                # Completed = activities whose active logical interval ended <= cursorMs
                completed = [
                    a for a in tl_acts
                    if any(
                        iv["activityId"] == a["id"] and iv["logicalEndMs"] <= cursor_utc_ms
                        for iv in timeline["intervals"]
                    )
                ]
            partial_id = res["activityId"]
            partial_act = next((a for a in tl_acts if a["id"] == partial_id), None)
            partial_real_ms = res["realCursorUtcMs"] if partial_act is not None else None
            progress_for_move = res["progress"]

        dist = sum(a["distanceM"] for a in completed if a["distanceM"] is not None)
        asc = sum(a["ascentM"] for a in completed if a["ascentM"] is not None)
        mov = sum(a["movingTimeS"] for a in completed if a["movingTimeS"] is not None)
        days = {a["localStartDate"] for a in completed if a["localStartDate"]}
        sources = [a["summarySource"] for a in completed]

        if partial_act is not None:
            payload = self.track_store.read_raw(partial_act["id"])
            pv = compute_partial_at_real_cursor(payload, partial_act, partial_real_ms)  # type: ignore[arg-type]
            dist += pv["distanceM"]
            asc += pv["ascentM"]
            if pv["movingTimeS"]:
                mov += pv["movingTimeS"]
            elif partial_act.get("movingTimeS") is not None and progress_for_move is not None:
                mov += partial_act["movingTimeS"] * progress_for_move
            if partial_act.get("localStartDate"):
                days.add(partial_act["localStartDate"])
            sources.append(partial_act["summarySource"])

        activity_count = len(completed) + (1 if partial_act is not None else 0)
        return {
            "scope": scope,
            "distanceM": round(float(dist), 2),
            "ascentM": round(float(asc), 2),
            "activityCount": activity_count,
            "activeDayCount": len(days),
            "movingTimeS": round(float(mov), 2),
            "partialActivityId": partial_act["id"] if partial_act is not None else None,
            "summarySource": _aggregate_summary_source(sources),
        }
