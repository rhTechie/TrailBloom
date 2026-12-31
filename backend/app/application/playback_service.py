"""PlaybackTimelineService and cursor resolution per frozen section 15.10.

Frozen algorithm:
- Activities sorted by startTimeUtcMs ascending (OUTDOOR_TRACK only for map playback)
- compressed (default): logical duration inside activity = elapsedTimeS * 1000; fixed 1000 ms logical
  interval between adjacent activities.
- calendar: real activity times; gaps > 300000 ms compressed to 1000 ms.
- per_activity: only plays the selected/current activity.
- Current point: last point in current segment with timestampUtcMs <= realCursor (no cross-segment interpolation).
- Speed multiplier only changes logical cursor advance speed.
"""
from __future__ import annotations

import bisect
from typing import Any, Optional

from ..domain.enums import PlaybackMode

DEFAULT_MODES = {"compressed", "calendar", "per_activity"}


def activity_logical_duration_ms(act: dict[str, Any]) -> int:
    ela = act.get("elapsedTimeS")
    if ela is not None and isinstance(ela, (int, float)) and ela > 0:
        return max(1, int(round(float(ela) * 1000)))
    st, et = act.get("startTimeUtcMs"), act.get("endTimeUtcMs")
    if st is not None and et is not None and et > st:
        return int(et - st)
    return 1000


def compile_timeline(
    activities: list[dict[str, Any]],
    mode: str = "compressed",
    filter_months: Optional[list[str]] = None,
    selected_activity_id: Optional[str] = None,
    inter_activity_gap_ms: int = 1000,
    gap_compression_threshold_ms: int = 300000,
) -> dict[str, Any]:
    if mode not in DEFAULT_MODES:
        raise ValueError(f"invalid playback mode: {mode}")

    months = sorted(set(filter_months or []))
    # Only OUTDOOR_TRACK with timestamps participates in map playback (section 7.2)
    acts = [
        a for a in activities
        if a.get("classification") == "OUTDOOR_TRACK" and a.get("startTimeUtcMs") is not None
    ]
    acts.sort(key=lambda a: (a["startTimeUtcMs"], a["id"]))
    if months:
        acts = [a for a in acts if (a.get("localStartDate") or "")[:7] in months]

    if mode == "per_activity":
        chosen = None
        if selected_activity_id:
            chosen = next((a for a in acts if a["id"] == selected_activity_id), None)
        if chosen is None and acts:
            chosen = acts[0]
        acts = [chosen] if chosen else []

    intervals: list[dict[str, Any]] = []
    prev_logical_end = 0
    prev_real_end: Optional[int] = None

    for idx, act in enumerate(acts):
        real_start = int(act["startTimeUtcMs"])
        end_raw = act.get("endTimeUtcMs")
        real_end = max(real_start, int(end_raw)) if end_raw is not None else real_start

        if mode == "compressed":
            logical_dur = activity_logical_duration_ms(act)
            logical_start = 0 if idx == 0 else prev_logical_end + inter_activity_gap_ms
        elif mode == "per_activity":
            logical_dur = activity_logical_duration_ms(act)
            logical_start = 0
        else:  # calendar
            real_dur = max(0, real_end - real_start)
            logical_dur = max(1, real_dur)
            if idx == 0:
                logical_start = 0
            else:
                cal_gap = max(0, real_start - (prev_real_end if prev_real_end is not None else real_start))
                logical_gap = cal_gap if cal_gap <= gap_compression_threshold_ms else inter_activity_gap_ms
                logical_start = prev_logical_end + logical_gap

        logical_end = logical_start + logical_dur
        intervals.append({
            "activityId": act["id"],
            "logicalStartMs": int(logical_start),
            "logicalEndMs": int(logical_end),
            "logicalDurationMs": int(logical_dur),
            "realStartMs": real_start,
            "realEndMs": real_end,
            "orderIndex": idx,
        })
        prev_logical_end = logical_end
        prev_real_end = real_end

    total_logical = intervals[-1]["logicalEndMs"] if intervals else 0
    return {
        "mode": mode,
        "filterMonths": months,
        "selectedActivityId": selected_activity_id,
        "interActivityGapMs": inter_activity_gap_ms,
        "gapCompressionThresholdMs": gap_compression_threshold_ms,
        "totalLogicalDurationMs": total_logical,
        "intervalCount": len(intervals),
        "intervals": intervals,
    }


class PlaybackTimelineService:
    def __init__(
        self,
        default_mode: str = "compressed",
        inter_activity_gap_ms: int = 1000,
        gap_compression_threshold_ms: int = 300000,
    ):
        self.default_mode = default_mode
        self.inter_activity_gap_ms = inter_activity_gap_ms
        self.gap_compression_threshold_ms = gap_compression_threshold_ms

    def compile(
        self,
        activities: list[dict[str, Any]],
        mode: Optional[str] = None,
        filter_months: Optional[list[str]] = None,
        selected_activity_id: Optional[str] = None,
    ) -> dict[str, Any]:
        return compile_timeline(
            activities=activities,
            mode=mode or self.default_mode,
            filter_months=filter_months,
            selected_activity_id=selected_activity_id,
            inter_activity_gap_ms=self.inter_activity_gap_ms,
            gap_compression_threshold_ms=self.gap_compression_threshold_ms,
        )


def resolve_timeline_cursor(timeline: dict[str, Any], cursor_ms: float) -> dict[str, Any]:
    """Binary search logical cursor -> realCursor and active activityId (None in inter-activity gaps)."""
    intervals: list[dict[str, Any]] = timeline["intervals"]
    if not intervals:
        return {
            "state": "empty", "intervalIndex": -1, "activityId": None,
            "realCursorUtcMs": None, "progress": 0.0,
        }
    total = timeline["totalLogicalDurationMs"]
    starts = [iv["logicalStartMs"] for iv in intervals]
    if cursor_ms <= 0:
        iv = intervals[0]
        return {
            "state": "before_start" if cursor_ms < 0 else "in_activity",
            "intervalIndex": 0, "activityId": iv["activityId"],
            "realCursorUtcMs": iv["realStartMs"], "progress": 0.0,
        }
    if cursor_ms >= total:
        last = intervals[-1]
        return {
            "state": "after_all", "intervalIndex": len(intervals) - 1, "activityId": None,
            "realCursorUtcMs": last["realEndMs"], "progress": 1.0,
        }
    idx = max(0, bisect.bisect_right(starts, cursor_ms) - 1)
    iv = intervals[idx]
    offset = cursor_ms - iv["logicalStartMs"]
    if offset < iv["logicalDurationMs"]:
        frac = offset / max(1, iv["logicalDurationMs"])
        real_cursor = iv["realStartMs"] + frac * (iv["realEndMs"] - iv["realStartMs"])
        return {
            "state": "in_activity", "intervalIndex": idx, "activityId": iv["activityId"],
            "realCursorUtcMs": int(round(real_cursor)), "progress": frac,
        }
    # Inside fixed inter-activity gap
    return {
        "state": "in_gap", "intervalIndex": idx, "activityId": None,
        "realCursorUtcMs": iv["realEndMs"], "progress": 1.0,
    }


class PlaybackClockState:
    """Pure helper matching PlaybackState shape (section 15.11)."""

    def __init__(
        self,
        mode: PlaybackMode | str = PlaybackMode.COMPRESSED,
        is_playing: bool = False,
        cursor_ms: float = 0.0,
        speed: int = 1,
        filter_months: Optional[list[str]] = None,
        selected_activity_id: Optional[str] = None,
    ):
        self.mode = mode.value if isinstance(mode, PlaybackMode) else mode
        self.isPlaying = is_playing
        self.cursorMs = cursor_ms
        self.speed = speed
        self.filterMonths = filter_months or []
        self.selectedActivityId = selected_activity_id

    def advance(self, wall_delta_ms: float) -> float:
        if self.isPlaying:
            self.cursorMs += wall_delta_ms * self.speed
        return self.cursorMs

    def to_dict(self) -> dict[str, Any]:
        return {
            "mode": self.mode, "isPlaying": self.isPlaying, "cursorMs": self.cursorMs,
            "speed": self.speed, "filterMonths": self.filterMonths,
            "selectedActivityId": self.selectedActivityId,
        }
