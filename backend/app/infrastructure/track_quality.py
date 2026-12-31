"""Track quality and segmentation per section 15.5.5 and 15.10.

Rules:
- Stable sort by timestampUtcMs
- Merge points with identical timestampUtcMs AND identical coordinates, keeping last non-null metric
- Adjacent dt > gap_split_seconds (30s default) -> new segment
- Adjacent speed > jump_speed_kmh (180 km/h default) -> later point flagged GPS_JUMP and new segment
- No interpolation between segments, no map matching, no cross-segment distance integration
- Out-of-range coordinates dropped with INVALID_COORDINATE diagnostic; invalid timestamps with INVALID_TIMESTAMP
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Optional

from ..domain.models import NormalizedPoint, ParseDiagnosticModel, TrackPointModel, TrackSegmentModel
from ..domain.policies import compute_bounds, fit_datetime_to_utc_ms, haversine_m, is_valid_coordinate
from ..domain.enums import Severity


@dataclass
class TrackQualityResult:
    points: list[TrackPointModel]
    segments: list[TrackSegmentModel]
    cumulativeDistanceBySegment: list[list[float]]
    rawPointCount: int
    validPointCount: int
    removedInvalidCoord: int
    removedInvalidTime: int
    mergedDuplicateCount: int
    outOfOrderCount: int
    gapCount: int
    jumpCount: int
    trackDistanceM: Optional[float]
    trackAscentM: Optional[float]
    trackDescentM: Optional[float]
    trackMovingTimeS: Optional[float]
    trackElapsedTimeS: Optional[float]
    boundsWgs84: Optional[dict[str, float]]
    qualityFlags: list[str]
    laps: list[dict[str, Any]] = field(default_factory=list)
    diagnostics: list[ParseDiagnosticModel] = field(default_factory=list)


class TrackQualityService:
    def __init__(self, gap_split_seconds: float = 30.0, jump_speed_kmh: float = 180.0):
        self.gap_split_ms = float(gap_split_seconds) * 1000.0
        self.jump_speed_mps = float(jump_speed_kmh) / 3.6

    def process(
        self,
        activity_id: str,
        source_file_id: str,
        normalized: list[NormalizedPoint],
        laps: list[dict[str, Any]] | None = None,
        tz_name: str = "Asia/Shanghai",
    ) -> TrackQualityResult:
        diagnostics: list[ParseDiagnosticModel] = []

        def _diag(sev: Severity, code: str, msg: str, details: dict[str, Any], stage: str = "normalize") -> None:
            diagnostics.append(ParseDiagnosticModel(
                sourceFileId=source_file_id, activityId=activity_id, stage=stage,
                severity=sev.value, code=code, message=msg, details=details,
            ))

        # 1. Filter invalid timestamps and coordinates (15.5.4)
        time_ok: list[NormalizedPoint] = []
        bad_time = 0
        bad_coord = 0
        for p in normalized:
            if p.timestampUtcMs is None:
                bad_time += 1
                continue
            time_ok.append(p)

        coord_ok: list[NormalizedPoint] = []
        for p in time_ok:
            if not is_valid_coordinate(p.latitudeWgs84, p.longitudeWgs84):
                bad_coord += 1
                continue
            coord_ok.append(p)

        if bad_coord:
            _diag(Severity.WARNING, "INVALID_COORDINATE",
                  f"Discarded {bad_coord} points with latitude/longitude outside [-90,90]/[-180,180] or missing",
                  {"removedCount": bad_coord})
        if bad_time:
            _diag(Severity.WARNING, "INVALID_TIMESTAMP",
                  f"Discarded {bad_time} points with missing or invalid timestamps",
                  {"removedCount": bad_time})

        # 2. Stable sort by timestampUtcMs
        out_of_order = sum(1 for i in range(1, len(coord_ok)) if coord_ok[i].timestampUtcMs < coord_ok[i - 1].timestampUtcMs)  # type: ignore[operator]
        ordered = sorted(coord_ok, key=lambda p: p.timestampUtcMs)  # type: ignore[arg-type]  # stable
        if out_of_order > 0:
            _diag(Severity.WARNING, "TIME_OUT_OF_ORDER",
                  f"{out_of_order} out-of-order timestamps were stably sorted",
                  {"outOfOrderCount": out_of_order}, stage="normalize")

        # 3. Merge identical timestamp AND identical coordinate, keep last non-null metric
        metric_fields = ("speedMps", "altitudeM", "heartRateBpm", "cadenceRpm", "powerW", "temperatureC", "distanceM")
        merged: list[NormalizedPoint] = []
        merged_dup = 0
        for p in ordered:
            if (
                merged and merged[-1].timestampUtcMs == p.timestampUtcMs
                and merged[-1].latitudeWgs84 == p.latitudeWgs84
                and merged[-1].longitudeWgs84 == p.longitudeWgs84
            ):
                prev = merged[-1]
                for f in metric_fields:
                    v = getattr(p, f)
                    if v is not None:
                        setattr(prev, f, v)
                merged_dup += 1
            else:
                merged.append(p)
        if merged_dup > 0:
            _diag(Severity.INFO, "DUPLICATE_POINT_MERGED",
                  f"Merged {merged_dup} duplicate timestamp+coordinate points",
                  {"mergedCount": merged_dup})

        # 4. Segment on dt > gap_split_seconds or speed > jump_speed_kmh
        raw_segments: list[list[TrackPointModel]] = []
        seg_gaps: list[int] = []
        seg_cum_dists: list[list[float]] = []
        seg_flags: list[list[str]] = []

        current_seg: list[TrackPointModel] = []
        current_cum_dist: list[float] = []
        current_gap_ms = 0
        current_seg_flags: list[str] = []

        # Running cumulative ascent across track (monotonic; positive diff >= 3m added, < 3m ignored)
        cum_ascent = 0.0
        track_ascent_total = 0.0
        track_descent_total = 0.0
        track_dist_total = 0.0
        track_moving_total = 0.0
        track_elapsed_total = 0.0
        has_altitude = False
        has_speed_for_moving = False
        first_point_speed_missing_only = True

        def _close_current() -> None:
            nonlocal current_seg, current_cum_dist, current_gap_ms, current_seg_flags
            if current_seg:
                raw_segments.append(current_seg)
                seg_gaps.append(current_gap_ms)
                seg_cum_dists.append(current_cum_dist)
                seg_flags.append(current_seg_flags)
            current_seg = []
            current_cum_dist = []
            current_gap_ms = 0
            current_seg_flags = []

        for i, np in enumerate(merged):
            tp = TrackPointModel(
                timestampUtcMs=int(np.timestampUtcMs),  # validated non-None above
                latitudeWgs84=float(np.latitudeWgs84),  # type: ignore[arg-type]
                longitudeWgs84=float(np.longitudeWgs84),  # type: ignore[arg-type]
                speedMps=np.speedMps,
                altitudeM=np.altitudeM,
                heartRateBpm=np.heartRateBpm,
                cadenceRpm=np.cadenceRpm,
                powerW=np.powerW,
                temperatureC=np.temperatureC,
                distanceM=np.distanceM,
                cumulativeAscentM=round(cum_ascent, 3),
                qualityFlags=list(np.qualityFlags),
            )
            if tp.altitudeM is not None:
                has_altitude = True

            if i == 0:
                current_seg.append(tp)
                current_cum_dist.append(0.0)
                continue

            prev_np = merged[i - 1]
            dt_ms = tp.timestampUtcMs - prev_np.timestampUtcMs
            d = haversine_m(prev_np.latitudeWgs84, prev_np.longitudeWgs84, tp.latitudeWgs84, tp.longitudeWgs84)  # type: ignore[arg-type]

            is_gap = dt_ms > self.gap_split_ms
            is_jump = False
            if not is_gap:
                if dt_ms <= 0:
                    # Same timestamp but different coordinate (kept separately): treat as instantaneous jump
                    if d > 0.0:
                        is_jump = True
                else:
                    speed_mps = d / (dt_ms / 1000.0)
                    if speed_mps > self.jump_speed_mps:
                        is_jump = True

            if is_gap or is_jump:
                _close_current()
                current_gap_ms = int(dt_ms) if is_gap else 0
                if is_gap:
                    current_seg_flags.append("TIME_GAP")
                if is_jump:
                    current_seg_flags.append("GPS_JUMP")
                    tp.qualityFlags.append("GPS_JUMP")

            # Within new/current segment (never add cross-segment edge)
            seg_running_dist = 0.0 if not current_seg else current_cum_dist[-1]
            if not is_gap and not is_jump and current_seg:
                seg_running_dist += d
                track_dist_total += d
                dt_s = dt_ms / 1000.0
                track_elapsed_total += dt_s
                v1, v0 = tp.speedMps, prev_np.speedMps
                if v1 is not None or v0 is not None:
                    vmax = max(v for v in (v0, v1) if v is not None)
                    if vmax >= 0.5:
                        track_moving_total += dt_s
                elif dt_s <= 10.0:
                    track_moving_total += dt_s

                if tp.altitudeM is not None and prev_np.altitudeM is not None:
                    d_alt = tp.altitudeM - prev_np.altitudeM
                    # Single positive change < 3 m ignored (15.10)
                    if d_alt >= 3.0:
                        cum_ascent += d_alt
                        track_ascent_total += d_alt
                    if d_alt < 0.0:
                        # Descent with same noise threshold for recomputed fallback
                        if abs(d_alt) >= 3.0:
                            track_descent_total += -d_alt
                tp.cumulativeAscentM = round(cum_ascent, 3)

            current_seg.append(tp)
            current_cum_dist.append(round(seg_running_dist, 4))

        _close_current()

        segments: list[TrackSegmentModel] = []
        all_points: list[TrackPointModel] = []
        for idx, seg_pts in enumerate(raw_segments):
            qflags = sorted(set(seg_flags[idx]))
            segments.append(TrackSegmentModel(
                segmentIndex=idx,
                points=seg_pts,
                startTimeUtcMs=seg_pts[0].timestampUtcMs,
                endTimeUtcMs=seg_pts[-1].timestampUtcMs,
                pointCount=len(seg_pts),
                gapBeforeMs=seg_gaps[idx],
                qualityFlags=qflags,
            ))
            all_points.extend(seg_pts)

        gap_count = sum(1 for g in seg_gaps[1:] if g > 0)
        jump_count = sum(1 for p in all_points if "GPS_JUMP" in p.qualityFlags)

        if jump_count > 0:
            _diag(Severity.WARNING, "GPS_JUMP",
                  f"{jump_count} points exceeded jump speed threshold; segments disconnected (no cross-gap lines)",
                  {"jumpCount": jump_count, "thresholdKmh": self.jump_speed_mps * 3.6}, stage="normalize")
        if gap_count > 0:
            _diag(Severity.INFO, "TIME_GAP",
                  f"{gap_count} time gaps exceeded threshold; new segments created",
                  {"gapCount": gap_count, "gapSplitSeconds": self.gap_split_ms / 1000.0}, stage="normalize")

        quality_flags: list[str] = []
        if gap_count > 0:
            quality_flags.append("TIME_GAP")
        if jump_count > 0:
            quality_flags.append("GPS_JUMP")
        if out_of_order > 0:
            quality_flags.append("TIME_OUT_OF_ORDER")

        # Lap boundaries preserved as metadata (section 9)
        lap_list: list[dict[str, Any]] = []
        for idx, lap in enumerate(laps or []):
            st = fit_datetime_to_utc_ms(lap.get("start_time"))
            et = fit_datetime_to_utc_ms(lap.get("timestamp"))
            lap_list.append({
                "lapIndex": idx,
                "startTimeUtcMs": st,
                "endTimeUtcMs": et,
                "distanceM": lap.get("total_distance"),
                "ascentM": lap.get("total_ascent"),
            })

        b = compute_bounds([(p.latitudeWgs84, p.longitudeWgs84) for p in all_points]) if all_points else None
        seg_span_sum = sum((s.endTimeUtcMs - s.startTimeUtcMs) / 1000.0 for s in segments) if segments else None  # type: ignore[operator]

        return TrackQualityResult(
            points=all_points,
            segments=segments,
            cumulativeDistanceBySegment=seg_cum_dists,
            rawPointCount=len(normalized),
            validPointCount=len(all_points),
            removedInvalidCoord=bad_coord,
            removedInvalidTime=bad_time,
            mergedDuplicateCount=merged_dup,
            outOfOrderCount=out_of_order,
            gapCount=gap_count,
            jumpCount=jump_count,
            trackDistanceM=round(track_dist_total, 2) if all_points else None,
            trackAscentM=round(track_ascent_total, 2) if has_altitude else None,
            trackDescentM=round(track_descent_total, 2) if has_altitude else None,
            trackMovingTimeS=round(track_moving_total, 2) if all_points else None,
            trackElapsedTimeS=round(float(seg_span_sum), 2) if seg_span_sum and seg_span_sum > 0 else ((all_points[-1].timestampUtcMs - all_points[0].timestampUtcMs) / 1000.0 if len(all_points) >= 2 else None),
            boundsWgs84=b,
            qualityFlags=quality_flags,
            laps=lap_list,
            diagnostics=diagnostics,
        )


def select_activity_summary(session: dict[str, Any], qr: Optional[TrackQualityResult]) -> dict[str, Any]:
    """Session summary preferred; track recomputed fallback; summary_source session|recomputed|mixed (15.8)."""
    max_dist_m = 2_000_000.0
    max_ascent_m = 50_000.0
    track_dist = qr.trackDistanceM if qr else None

    def _ok(v: Any, mx: float) -> bool:
        return v is not None and isinstance(v, (int, float)) and math.isfinite(v) and 0.0 <= v <= mx

    s_dist_ok = _ok(session.get("distanceM"), max_dist_m)
    if s_dist_ok and track_dist is not None and track_dist > 1000 and float(session["distanceM"]) > track_dist * 5 + 5000:
        s_dist_ok = False

    src_flags: list[str] = []
    if s_dist_ok:
        dist, src_flags = session["distanceM"], src_flags + ["session"]
    elif qr is not None and qr.trackDistanceM is not None:
        dist, src_flags = qr.trackDistanceM, src_flags + ["recomputed"]
    else:
        dist, src_flags = None, src_flags + ["missing"]

    if _ok(session.get("ascentM"), max_ascent_m):
        asc, src_flags = session["ascentM"], src_flags + ["session"]
    elif qr is not None and qr.trackAscentM is not None:
        asc, src_flags = qr.trackAscentM, src_flags + ["recomputed"]
    else:
        asc, src_flags = None, src_flags + ["missing"]

    if _ok(session.get("descentM"), max_ascent_m):
        desc, src_flags = session["descentM"], src_flags + ["session"]
    elif qr is not None and qr.trackDescentM is not None:
        desc, src_flags = qr.trackDescentM, src_flags + ["recomputed"]
    else:
        desc, src_flags = None, src_flags + ["missing"]

    s_ela = session.get("elapsedTimeS")
    ela_ok = s_ela is not None and isinstance(s_ela, (int, float)) and math.isfinite(s_ela) and s_ela > 0
    if ela_ok:
        ela, src_flags = float(s_ela), src_flags + ["session"]
    elif qr is not None and qr.trackElapsedTimeS is not None:
        ela, src_flags = qr.trackElapsedTimeS, src_flags + ["recomputed"]
    else:
        ela, src_flags = None, src_flags + ["missing"]

    s_mov = session.get("movingTimeS")
    mov_ok = s_mov is not None and isinstance(s_mov, (int, float)) and math.isfinite(s_mov) and s_mov >= 0 and (not ela_ok or s_mov <= s_ela * 1.5 + 120)
    if mov_ok:
        mov, src_flags = float(s_mov), src_flags + ["session"]
    elif qr is not None and qr.trackMovingTimeS is not None:
        mov = qr.trackMovingTimeS
        if ela is not None:
            mov = min(mov, ela)
        src_flags = src_flags + ["recomputed"]
    else:
        mov, src_flags = None, src_flags + ["missing"]

    non_missing = [f for f in src_flags if f != "missing"]
    if non_missing and all(f == "session" for f in non_missing):
        summary_source = "session"
    elif non_missing and all(f == "recomputed" for f in non_missing):
        summary_source = "recomputed"
    else:
        summary_source = "mixed"

    return {
        "distanceM": round(float(dist), 2) if dist is not None else None,
        "ascentM": round(float(asc), 2) if asc is not None else None,
        "descentM": round(float(desc), 2) if desc is not None else None,
        "movingTimeS": round(float(mov), 2) if mov is not None else None,
        "elapsedTimeS": round(float(ela), 2) if ela is not None else None,
        "summarySource": summary_source,
    }
