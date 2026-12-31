#!/usr/bin/env python3
"""Independent recomputation of TrailBloom annual adaptive playback durations.

Implements section 3.1 of ``全年骑行轨迹展示评审与优化规格.md`` with a pure
standard-library implementation (SQLite + gzip JSON caches, no web service):

1. Select ``OUTDOOR_TRACK`` activities whose ``start_time_utc_ms`` is present and
   whose ``local_start_date`` starts with the selected year.  Activities belong to
   the month of ``local_start_date[:7]`` (cross-month rides stay in their start
   month) and are ordered by ``start_time_utc_ms`` then ``id``.
2. A track is drawable iff at least one segment has >= 2 valid WGS84 points.
   Within a segment, only adjacent points with different coordinates form an
   edge; edges between identical adjacent coordinates are ignored for the grid.
3. Build one 1280x720 reference viewport for all drawable segments of the scope
   (48 px padding, maximum auto scale 14).  Longitudes are normalized to
   [0, 360), unwrapped from the point after the largest circular gap (ties pick
   the smaller start), projected as normalized Web Mercator and centered.
4. Overlay an 8x8 px grid.  Each edge of screen length L is sampled with
   ``steps = ceil(L / 4)`` equidistant intervals including both endpoints.  Per
   activity, ``C`` is the number of distinct cells it covers and ``U`` the
   number of those cells not covered by any earlier activity of the same scope.
   The covered set restarts empty for every scope.
5. Budget per activity (ms):
   ``1500 + min(1500, 15*C) + min(3000, 40*U)``; intervals are contiguous and
   the scope duration is their sum.  Empty scopes have duration 0 ms.

Only ``data/index.sqlite`` (opened read-only) and gzip track caches are read.
The script never writes to the project or to ``../downloads``.  When the SQLite
WAL is empty (the normal state of this cache) the database is opened with
``immutable=1`` so that SQLite does not even touch the ``-shm`` sidecar; with a
pending WAL a plain read-only connection is used so the latest data is seen.

Usage (paths are resolved relative to the TrailBloom root, like
``scripts/verify_dataset.py``)::

    python scripts/verify_annual_duration.py
    python scripts/verify_annual_duration.py --year 2026
    python scripts/verify_annual_duration.py --data-dir ./data --json
    python scripts/verify_annual_duration.py --input ../downloads

``--input`` is optional and only counts ``*.fit`` files on disk (read-only) for
context; it does not participate in the duration computation.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import sqlite3
import sys
import time
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import Any, Iterable

# ---------------------------------------------------------------------------
# Frozen constants from the specification (section 3.1)
# ---------------------------------------------------------------------------
VIEW_WIDTH = 1280
VIEW_HEIGHT = 720
PADDING_PX = 48
MAX_AUTO_ZOOM = 14
TILE_SIZE_PX = 512
# 512 * 2^14: the largest pixels-per-normalized-world-unit allowed by zoom 14.
MAX_PIXEL_SCALE = TILE_SIZE_PX * (2 ** MAX_AUTO_ZOOM)
GRID_PX = 8.0
MAX_MERCATOR_LAT = 85.05112878

BASE_BUDGET_MS = 1500
C_BUDGET_PER_CELL_MS = 15
C_BUDGET_CAP_MS = 1500
U_BUDGET_PER_CELL_MS = 40
U_BUDGET_CAP_MS = 3000

GRID_COLS = int(VIEW_WIDTH / GRID_PX)  # 160
GRID_ROWS = int(VIEW_HEIGHT / GRID_PX)  # 90
GRID_CELL_COUNT = GRID_COLS * GRID_ROWS  # 14400

# Reference values claimed in the spec / task for the current cache (2026).
REFERENCE = {
    "annualSeconds": 103.6,
    "singleMinSeconds": 1.52,
    "singleMaxSeconds": 6.00,
    "marchSeconds": 4.86,
    "points": 66750,
    "segments": 495,
}
# "约" in the spec: differences up to 50 ms are considered a match.
REFERENCE_TOLERANCE_S = 0.05

DEFAULT_YEAR = 2026
# The reference numbers in the spec describe the current 2026 cache; they are
# only applicable when evaluating that year.
REFERENCE_YEAR = 2026
DEFAULT_DATA_DIR = "./data"
DEFAULT_INPUT_DIR = "../downloads"


# ---------------------------------------------------------------------------
# Geometry helpers
# ---------------------------------------------------------------------------
def is_valid_coordinate(lat: Any, lon: Any) -> bool:
    """Same validity rule as backend.app.domain.policies.is_valid_coordinate."""
    if lat is None or lon is None or isinstance(lat, bool) or isinstance(lon, bool):
        return False
    try:
        la, lo = float(lat), float(lon)
    except (TypeError, ValueError):
        return False
    return (
        math.isfinite(la)
        and math.isfinite(lo)
        and -90.0 <= la <= 90.0
        and -180.0 <= lo <= 180.0
    )


def normalize_longitude(lon: float) -> float:
    """Normalize a WGS84 longitude into [0, 360)."""
    value = (lon + 180.0) % 360.0
    return (value + 360.0) % 360.0


def unwrap_longitude_range(lons: Iterable[float]) -> tuple[float, float]:
    """Return ``(start, spanDeg)`` for the minimum-span longitude unwrap.

    Normalize to [0, 360), sort distinct values, find the largest circular gap
    (including the wrap-around gap).  The point after that gap is the unwrap
    start; values below it get +360.  Ties pick the smaller start.  If all
    longitudes are identical the span is 0.
    """
    values = sorted({normalize_longitude(lon) for lon in lons})
    n = len(values)
    if n == 0:
        return 0.0, 0.0
    if n == 1:
        return values[0], 0.0

    best_gap = -1.0
    best_start = values[0]
    for i in range(n):
        a = values[i]
        b = values[i + 1] if i + 1 < n else values[0] + 360.0
        gap = b - a
        start = values[(i + 1) % n]
        if gap > best_gap or (gap == best_gap and start < best_start):
            best_gap = gap
            best_start = start
    return best_start, 360.0 - best_gap


def unwrap_longitude(lon: float, start: float) -> float:
    value = normalize_longitude(lon)
    return value + 360.0 if value < start else value


def mercator_y(lat: float) -> float:
    """Normalized Web Mercator y in [0, 1], north at 0; latitude clamped."""
    clamped = max(-MAX_MERCATOR_LAT, min(MAX_MERCATOR_LAT, lat))
    return (1.0 - math.asinh(math.tan(math.radians(clamped))) / math.pi) / 2.0


def longitude_to_x(unwrapped_lon: float) -> float:
    """Normalized Web Mercator x using the *unwrapped* longitude."""
    return (unwrapped_lon + 180.0) / 360.0


# ---------------------------------------------------------------------------
# Data loading (read-only)
# ---------------------------------------------------------------------------
def load_db_snapshot(db_path: Path, year: int) -> dict[str, Any]:
    """Read the selected year's activities and read-only totals from SQLite."""
    wal_path = db_path.with_name(db_path.name + "-wal")
    try:
        wal_pending = wal_path.is_file() and wal_path.stat().st_size > 0
    except OSError:
        wal_pending = False
    query = "mode=ro" if wal_pending else "mode=ro&immutable=1"
    uri = db_path.resolve().as_uri() + "?" + query
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row
    try:
        rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT id, start_time_utc_ms, local_start_date, track_file,
                       point_count, segment_count
                FROM activities
                WHERE classification = 'OUTDOOR_TRACK'
                  AND start_time_utc_ms IS NOT NULL
                  AND local_start_date IS NOT NULL
                  AND local_start_date LIKE ?
                ORDER BY start_time_utc_ms ASC, id ASC
                """,
                (f"{year}%",),
            ).fetchall()
        ]
        source_file_rows = conn.execute("SELECT COUNT(*) FROM source_files").fetchone()[0]
        all_outdoor_rows = conn.execute(
            "SELECT COUNT(*) FROM activities WHERE classification = 'OUTDOOR_TRACK'"
        ).fetchone()[0]
    finally:
        conn.close()
    return {
        "rows": rows,
        "sourceFileRows": int(source_file_rows),
        "allOutdoorTrackRows": int(all_outdoor_rows),
    }


def resolve_track_path(data_dir: Path, activity_id: str, track_file: Any) -> Path | None:
    """Resolve a cache path inside ``data_dir``; never escape the data root."""
    root = data_dir.resolve()
    candidates: list[Path] = []
    if isinstance(track_file, str) and track_file:
        candidates.append(root / track_file)
    candidates.append(root / "tracks" / f"{activity_id}.json.gz")
    for candidate in candidates:
        try:
            resolved = candidate.resolve()
        except OSError:
            continue
        if resolved.is_file() and resolved.is_relative_to(root):
            return resolved
    return None


def load_activities(
    rows: list[dict[str, Any]], data_dir: Path
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Load track caches and precompute per-activity topology/counters.

    Each activity stores only the valid points of its drawable segments
    (segments with >= 2 valid points) in cache order for the viewport/grid pass.
    """
    activities: list[dict[str, Any]] = []
    diagnostics: list[dict[str, Any]] = []

    for row in rows:
        activity_id = row["id"]
        base: dict[str, Any] = {
            "id": activity_id,
            "localStartDate": row["local_start_date"],
            "startTimeUtcMs": row["start_time_utc_ms"],
            "dbPointCount": row["point_count"],
            "dbSegmentCount": row["segment_count"],
            "trackFile": row["track_file"],
        }
        track_path = resolve_track_path(data_dir, activity_id, row["track_file"])
        if track_path is None:
            diagnostics.append(
                {"activityId": activity_id, "reason": "track_file_missing"}
            )
            activities.append(
                {
                    **base,
                    "drawable": False,
                    "rawPointCount": 0,
                    "rawSegmentCount": 0,
                    "validPointCount": 0,
                    "invalidPointCount": 0,
                    "drawablePointCount": 0,
                    "drawableSegmentCount": 0,
                    "singlePointSegmentCount": 0,
                    "emptySegmentCount": 0,
                    "edgeCount": 0,
                    "sameCoordinateEdgeCount": 0,
                    "segments": [],
                }
            )
            continue

        try:
            with gzip.open(track_path, "rb") as fh:
                track = json.loads(fh.read().decode("utf-8"))
        except Exception as exc:  # corrupt / unreadable cache
            diagnostics.append(
                {
                    "activityId": activity_id,
                    "reason": "track_file_unreadable",
                    "detail": f"{type(exc).__name__}: {exc}"[:200],
                }
            )
            activities.append(
                {
                    **base,
                    "drawable": False,
                    "rawPointCount": 0,
                    "rawSegmentCount": 0,
                    "validPointCount": 0,
                    "invalidPointCount": 0,
                    "drawablePointCount": 0,
                    "drawableSegmentCount": 0,
                    "singlePointSegmentCount": 0,
                    "emptySegmentCount": 0,
                    "edgeCount": 0,
                    "sameCoordinateEdgeCount": 0,
                    "segments": [],
                }
            )
            continue

        raw_segments = track.get("segments")
        if not isinstance(raw_segments, list):
            raw_segments = []

        raw_point_count = 0
        valid_point_count = 0
        invalid_point_count = 0
        drawable_point_count = 0
        drawable_segment_count = 0
        single_point_segment_count = 0
        empty_segment_count = 0
        edge_count = 0
        same_coordinate_edge_count = 0
        drawable_segments: list[list[tuple[float, float]]] = []

        for segment in raw_segments:
            points = segment.get("points") if isinstance(segment, dict) else None
            if not isinstance(points, list):
                points = []
            raw_point_count += len(points)

            valid_points: list[tuple[float, float]] = []
            for point in points:
                if not isinstance(point, dict):
                    invalid_point_count += 1
                    continue
                lat = point.get("latitudeWgs84")
                lon = point.get("longitudeWgs84")
                if is_valid_coordinate(lat, lon):
                    valid_points.append((float(lat), float(lon)))
                else:
                    invalid_point_count += 1

            valid_point_count += len(valid_points)
            if len(valid_points) < 2:
                if len(valid_points) == 0:
                    empty_segment_count += 1
                else:
                    single_point_segment_count += 1
                continue

            drawable_segment_count += 1
            drawable_point_count += len(valid_points)
            drawable_segments.append(valid_points)
            for a, b in zip(valid_points, valid_points[1:]):
                if a == b:
                    same_coordinate_edge_count += 1
                else:
                    edge_count += 1

        if drawable_segment_count == 0:
            diagnostics.append(
                {"activityId": activity_id, "reason": "no_drawable_line"}
            )

        activities.append(
            {
                **base,
                "drawable": drawable_segment_count > 0,
                "rawPointCount": raw_point_count,
                "rawSegmentCount": len(raw_segments),
                "validPointCount": valid_point_count,
                "invalidPointCount": invalid_point_count,
                "drawablePointCount": drawable_point_count,
                "drawableSegmentCount": drawable_segment_count,
                "singlePointSegmentCount": single_point_segment_count,
                "emptySegmentCount": empty_segment_count,
                "edgeCount": edge_count,
                "sameCoordinateEdgeCount": same_coordinate_edge_count,
                "segments": drawable_segments,
            }
        )

    return activities, diagnostics


# ---------------------------------------------------------------------------
# Reference viewport and grid sampling
# ---------------------------------------------------------------------------
def fit_view(activities: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Fit the 1280x720 reference viewport to all drawable line points."""
    lons: list[float] = []
    ys: list[float] = []
    for activity in activities:
        for segment in activity["segments"]:
            for lat, lon in segment:
                lons.append(lon)
                ys.append(mercator_y(lat))
    if not lons:
        return None

    unwrap_start, lon_span_deg = unwrap_longitude_range(lons)
    xs = [longitude_to_x(unwrap_longitude(lon, unwrap_start)) for lon in lons]

    x_min, x_max = min(xs), max(xs)
    y_min, y_max = min(ys), max(ys)
    x_span = x_max - x_min
    y_span = y_max - y_min

    # Zero spans mean "no constraint" (infinite scale); the zoom-14 cap always
    # keeps the result finite and is also the final min() term.
    candidates = [MAX_PIXEL_SCALE]
    if x_span > 0.0:
        candidates.append((VIEW_WIDTH - 2.0 * PADDING_PX) / x_span)
    if y_span > 0.0:
        candidates.append((VIEW_HEIGHT - 2.0 * PADDING_PX) / y_span)
    pixel_scale = min(candidates)

    x_center = (x_min + x_max) / 2.0
    y_center = (y_min + y_max) / 2.0

    return {
        "unwrapStartLon": unwrap_start,
        "lonSpanDeg": lon_span_deg,
        "xMin": x_min,
        "xMax": x_max,
        "xSpan": x_span,
        "yMin": y_min,
        "yMax": y_max,
        "ySpan": y_span,
        "pxScale": pixel_scale,
        "xCenter": x_center,
        "yCenter": y_center,
    }


def project_screen(
    lat: float, lon: float, view: dict[str, Any]
) -> tuple[float, float]:
    x = longitude_to_x(unwrap_longitude(lon, view["unwrapStartLon"]))
    y = mercator_y(lat)
    screen_x = VIEW_WIDTH / 2.0 + (x - view["xCenter"]) * view["pxScale"]
    screen_y = VIEW_HEIGHT / 2.0 + (y - view["yCenter"]) * view["pxScale"]
    return screen_x, screen_y


def activity_cells(activity: dict[str, Any], view: dict[str, Any]) -> set[tuple[int, int]]:
    """Distinct 8x8 px grid cells touched by this activity's drawable edges."""
    cells: set[tuple[int, int]] = set()
    floor = math.floor
    ceil = math.ceil
    for segment in activity["segments"]:
        screen_points = [project_screen(lat, lon, view) for lat, lon in segment]
        for i in range(len(segment) - 1):
            # Edges between identical adjacent coordinates do not participate.
            if segment[i] == segment[i + 1]:
                continue
            x0, y0 = screen_points[i]
            x1, y1 = screen_points[i + 1]
            dx = x1 - x0
            dy = y1 - y0
            length = math.hypot(dx, dy)
            steps = ceil(length / 4.0)
            if steps <= 0:
                # Degenerate screen edge (two distinct coordinates that project
                # to the same pixel): both endpoints are the same cell.
                steps = 1
            for step in range(steps + 1):
                t = step / steps
                sx = x0 + dx * t
                sy = y0 + dy * t
                cells.add((floor(sx / GRID_PX), floor(sy / GRID_PX)))
    return cells


def activity_budget_ms(cell_count: int, new_cell_count: int) -> int:
    return (
        BASE_BUDGET_MS
        + min(C_BUDGET_CAP_MS, C_BUDGET_PER_CELL_MS * cell_count)
        + min(U_BUDGET_CAP_MS, U_BUDGET_PER_CELL_MS * new_cell_count)
    )


# ---------------------------------------------------------------------------
# Scope evaluation
# ---------------------------------------------------------------------------
def _summary_stats(values: list[int]) -> dict[str, Any]:
    if not values:
        return {"min": None, "max": None, "mean": None, "median": None}
    ordered = sorted(values)
    n = len(ordered)
    median = (
        ordered[n // 2]
        if n % 2
        else (ordered[n // 2 - 1] + ordered[n // 2]) / 2.0
    )
    return {
        "min": ordered[0],
        "max": ordered[-1],
        "mean": round(sum(ordered) / n, 3),
        "median": median,
    }


def _format_clock(total_ms: int) -> str:
    total_seconds = int(round(total_ms / 1000.0))
    minutes, seconds = divmod(total_seconds, 60)
    return f"{minutes:02d}:{seconds:02d}"


def seconds_text(total_ms: int, places: int = 2) -> str:
    """Format ms as seconds with conventional half-up rounding (not float ties)."""
    value = (Decimal(total_ms) / Decimal(1000)).quantize(
        Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP
    )
    return f"{value:.{places}f}"


def view_summary(view: dict[str, Any] | None) -> dict[str, Any] | None:
    if view is None:
        return None
    return {
        "viewport": [VIEW_WIDTH, VIEW_HEIGHT],
        "paddingPx": PADDING_PX,
        "gridPx": int(GRID_PX),
        "maxAutoZoom": MAX_AUTO_ZOOM,
        "maxPixelScale": MAX_PIXEL_SCALE,
        "unwrapStartLon": round(view["unwrapStartLon"], 10),
        "lonSpanDeg": round(view["lonSpanDeg"], 10),
        "xSpan": round(view["xSpan"], 12),
        "ySpan": round(view["ySpan"], 12),
        "pxScale": round(view["pxScale"], 6),
        "xCenter": round(view["xCenter"], 12),
        "yCenter": round(view["yCenter"], 12),
    }


def evaluate_range(
    activities: list[dict[str, Any]],
    year: int,
    months: list[str],
    label: str,
) -> dict[str, Any]:
    """Compute intervals, budgets and C/U for one selected scope."""
    drawable = [a for a in activities if a["drawable"]]
    skipped = [a["id"] for a in activities if not a["drawable"]]
    view = fit_view(drawable)
    covered: set[tuple[int, int]] = set()
    elapsed_ms = 0
    items: list[dict[str, Any]] = []
    out_of_grid = 0
    u_gt_c = 0

    for index, activity in enumerate(drawable, start=1):
        cells = activity_cells(activity, view) if view is not None else set()
        for cx, cy in cells:
            if not (0 <= cx < GRID_COLS and 0 <= cy < GRID_ROWS):
                out_of_grid += 1
        c_count = len(cells)
        new_cells = cells - covered
        u_count = len(new_cells)
        if u_count > c_count:
            u_gt_c += 1
        budget_ms = activity_budget_ms(c_count, u_count)
        covered.update(cells)

        items.append(
            {
                "index": index,
                "id": activity["id"],
                "localStartDate": activity["localStartDate"],
                "startTimeUtcMs": activity["startTimeUtcMs"],
                "points": activity["rawPointCount"],
                "segments": activity["rawSegmentCount"],
                "drawableSegments": activity["drawableSegmentCount"],
                "edges": activity["edgeCount"],
                "C": c_count,
                "U": u_count,
                "budgetMs": budget_ms,
                "budgetSeconds": round(budget_ms / 1000.0, 3),
                "startMs": elapsed_ms,
                "endMs": elapsed_ms + budget_ms,
                "cContributionMs": min(
                    C_BUDGET_CAP_MS, C_BUDGET_PER_CELL_MS * c_count
                ),
                "uContributionMs": min(
                    U_BUDGET_CAP_MS, U_BUDGET_PER_CELL_MS * u_count
                ),
            }
        )
        elapsed_ms += budget_ms

    budgets = [item["budgetMs"] for item in items]
    c_values = [item["C"] for item in items]
    u_values = [item["U"] for item in items]
    total_points = sum(a["rawPointCount"] for a in activities)
    total_segments = sum(a["rawSegmentCount"] for a in activities)

    return {
        "label": label,
        "year": year,
        "months": months,
        "activityCount": len(drawable),
        "skippedNonDrawableActivityIds": skipped,
        "durationMs": elapsed_ms,
        "durationSeconds": round(elapsed_ms / 1000.0, 3),
        "durationClock": _format_clock(elapsed_ms),
        "minBudgetMs": min(budgets) if budgets else None,
        "maxBudgetMs": max(budgets) if budgets else None,
        "minBudgetSeconds": round(min(budgets) / 1000.0, 3) if budgets else None,
        "maxBudgetSeconds": round(max(budgets) / 1000.0, 3) if budgets else None,
        "points": total_points,
        "segments": total_segments,
        "coveredCells": len(covered),
        "gridCells": GRID_CELL_COUNT,
        "sumC": sum(c_values),
        "sumU": sum(u_values),
        "cStats": {
            **_summary_stats(c_values),
            "cContributionCappedCount": sum(
                1 for item in items if item["cContributionMs"] >= C_BUDGET_CAP_MS
            ),
        },
        "uStats": {
            **_summary_stats(u_values),
            "uContributionCappedCount": sum(
                1 for item in items if item["uContributionMs"] >= U_BUDGET_CAP_MS
            ),
        },
        "maxBudgetCount": sum(1 for b in budgets if b >= 6000),
        "view": view_summary(view),
        "activities": items,
        "sanity": {
            "uNeverExceedsC": u_gt_c == 0,
            "allCellsInsideGrid": out_of_grid == 0,
            "budgetSumEqualsDuration": sum(budgets) == elapsed_ms,
            "durationNonNegative": elapsed_ms >= 0,
            "sumUEqualsCoveredCells": sum(u_values) == len(covered),
        },
    }


def count_fit_files(input_dir: Path) -> int | None:
    if not input_dir.is_dir():
        return None
    return sum(
        1 for p in input_dir.rglob("*") if p.is_file() and p.suffix.lower() == ".fit"
    )


# ---------------------------------------------------------------------------
# Reporting
# ---------------------------------------------------------------------------
def build_report(data_dir: Path, input_dir: Path, year: int) -> dict[str, Any]:
    db_path = data_dir / "index.sqlite"
    if not db_path.is_file():
        raise FileNotFoundError(f"index.sqlite not found in {data_dir}")
    if not (data_dir / "tracks").is_dir():
        raise FileNotFoundError(f"tracks directory not found in {data_dir}")

    snapshot = load_db_snapshot(db_path, year)
    rows = snapshot["rows"]
    activities, diagnostics = load_activities(rows, data_dir)
    reference_applicable = year == REFERENCE_YEAR

    month_labels = [f"{i:02d}" for i in range(1, 13)]
    activity_months = sorted(
        {a["localStartDate"][5:7] for a in activities if a["localStartDate"]}
    )
    all_months = [
        a for a in activities if a["localStartDate"][5:7] in set(activity_months)
    ]

    annual = evaluate_range(activities, year, month_labels, f"{year} 全年")
    all_activity_months = evaluate_range(
        all_months,
        year,
        activity_months,
        f"{year} 全部有活动月份",
    )
    empty_scope = evaluate_range([], year, [], f"{year} 空范围")

    monthly_scopes: list[dict[str, Any]] = []
    for month in month_labels:
        subset = [a for a in activities if a["localStartDate"][5:7] == month]
        if subset:
            scope = evaluate_range(subset, year, [month], f"{year}-{month}")
            scope["month"] = month
            scope["activityCountInYear"] = len(subset)
        else:
            scope = evaluate_range([], year, [month], f"{year}-{month} 空范围")
            scope["month"] = month
            scope["activityCountInYear"] = 0
        monthly_scopes.append(scope)

    single_month_sum_ms = sum(
        scope["durationMs"] for scope in monthly_scopes if scope["activityCount"] > 0
    )

    # Baseline and consistency checks against the cache and the spec's reference.
    cache_points = sum(a["rawPointCount"] for a in activities)
    cache_segments = sum(a["rawSegmentCount"] for a in activities)
    db_points = sum(int(a["dbPointCount"] or 0) for a in activities)
    db_segments = sum(int(a["dbSegmentCount"] or 0) for a in activities)
    drawable_segments = sum(a["drawableSegmentCount"] for a in activities)
    single_point_segments = sum(a["singlePointSegmentCount"] for a in activities)
    empty_segments = sum(a["emptySegmentCount"] for a in activities)
    edge_count = sum(a["edgeCount"] for a in activities)
    same_coordinate_edges = sum(a["sameCoordinateEdgeCount"] for a in activities)
    invalid_points = sum(a["invalidPointCount"] for a in activities)

    baseline = {
        "referenceApplicable": reference_applicable,
        "referencePoints": REFERENCE["points"],
        "referenceSegments": REFERENCE["segments"],
        "cachePoints": cache_points,
        "cacheSegments": cache_segments,
        "dbPoints": db_points,
        "dbSegments": db_segments,
        "pointsMatchReference": cache_points == REFERENCE["points"],
        "segmentsMatchReference": cache_segments == REFERENCE["segments"],
        "dbPointsMatchCache": db_points == cache_points,
        "dbSegmentsMatchCache": db_segments == cache_segments,
        "matchesReference": (
            cache_points == REFERENCE["points"]
            and cache_segments == REFERENCE["segments"]
        ),
    }

    march_scope = next((s for s in monthly_scopes if s["month"] == "03"), None)
    march_has_activity = march_scope is not None and march_scope["activityCount"] > 0
    march_activity_budgets = (
        [
            {
                "id": item["id"],
                "C": item["C"],
                "U": item["U"],
                "budgetMs": item["budgetMs"],
                "budgetSeconds": item["budgetSeconds"],
            }
            for item in march_scope["activities"]
        ]
        if march_has_activity
        else []
    )

    reference = {
        "applicable": reference_applicable,
        "annualSeconds": REFERENCE["annualSeconds"],
        "singleMinSeconds": REFERENCE["singleMinSeconds"],
        "singleMaxSeconds": REFERENCE["singleMaxSeconds"],
        "marchSeconds": REFERENCE["marchSeconds"],
        "toleranceSeconds": REFERENCE_TOLERANCE_S,
        "annualActualSeconds": round(annual["durationMs"] / 1000.0, 3),
        "annualDeltaMs": annual["durationMs"]
        - int(round(REFERENCE["annualSeconds"] * 1000)),
        "annualMatches": abs(
            annual["durationMs"] / 1000.0 - REFERENCE["annualSeconds"]
        )
        <= REFERENCE_TOLERANCE_S,
        "singleMinActualSeconds": annual["minBudgetSeconds"],
        "singleMinMatches": (
            annual["minBudgetSeconds"] is not None
            and abs(annual["minBudgetSeconds"] - REFERENCE["singleMinSeconds"])
            <= REFERENCE_TOLERANCE_S
        ),
        "singleMaxActualSeconds": annual["maxBudgetSeconds"],
        "singleMaxMatches": (
            annual["maxBudgetSeconds"] is not None
            and abs(annual["maxBudgetSeconds"] - REFERENCE["singleMaxSeconds"])
            <= REFERENCE_TOLERANCE_S
        ),
        "marchActualSeconds": (
            march_scope["durationSeconds"] if march_has_activity else None
        ),
        "marchMatches": (
            march_has_activity
            and abs(march_scope["durationSeconds"] - REFERENCE["marchSeconds"])
            <= REFERENCE_TOLERANCE_S
        ),
        "marchActivityBudgets": march_activity_budgets,
    }

    checks = [
        {
            "name": "drawable_activity_count_equals_selected",
            "ok": annual["activityCount"] == len(activities),
            "detail": {
                "selected": len(activities),
                "drawable": annual["activityCount"],
                "skippedNonDrawable": annual["skippedNonDrawableActivityIds"],
            },
        },
        {
            "name": "cache_points_and_segments_match_baseline",
            "ok": baseline["matchesReference"] if reference_applicable else True,
            "detail": baseline,
        },
        {
            "name": "db_point_and_segment_counts_match_cache",
            "ok": baseline["dbPointsMatchCache"] and baseline["dbSegmentsMatchCache"],
            "detail": {
                "cachePoints": cache_points,
                "cacheSegments": cache_segments,
                "dbPoints": db_points,
                "dbSegments": db_segments,
            },
        },
        {
            "name": "all_activity_months_scope_equals_annual",
            "ok": all_activity_months["durationMs"] == annual["durationMs"]
            and all_activity_months["activityCount"] == annual["activityCount"],
            "detail": {
                "annualMs": annual["durationMs"],
                "allActivityMonthsMs": all_activity_months["durationMs"],
            },
        },
        {
            "name": "empty_scope_is_zero",
            "ok": empty_scope["durationMs"] == 0,
            "detail": {"durationMs": empty_scope["durationMs"]},
        },
        {
            "name": "annual_grid_sanity",
            "ok": all(annual["sanity"].values()),
            "detail": annual["sanity"],
        },
        {
            "name": "all_scopes_grid_sanity",
            "ok": all(
                all(scope["sanity"].values()) for scope in monthly_scopes
            )
            and all(all_activity_months["sanity"].values()),
            "detail": {
                "scopes": len(monthly_scopes) + 1,
                "uNeverExceedsC": all(
                    scope["sanity"]["uNeverExceedsC"] for scope in monthly_scopes
                ),
                "allCellsInsideGrid": all(
                    scope["sanity"]["allCellsInsideGrid"]
                    for scope in monthly_scopes
                ),
            },
        },
        {
            "name": "reference_claims_reproduced_within_tolerance",
            "ok": (
                all(
                    [
                        reference["annualMatches"],
                        reference["singleMinMatches"],
                        reference["singleMaxMatches"],
                        reference["marchMatches"],
                    ]
                )
                if reference_applicable
                else True
            ),
            "detail": reference,
        },
    ]

    return {
        "ok": all(check["ok"] for check in checks),
        "spec": "全年骑行轨迹展示评审与优化规格.md §3.1",
        "year": year,
        "dataDir": str(data_dir),
        "dbPath": str(db_path),
        "selectedActivityCount": len(activities),
        "activityMonths": activity_months,
        "monthlyOverview": [
            {
                "month": scope["month"],
                "activityCount": scope["activityCountInYear"],
                "durationMs": scope["durationMs"],
                "durationSeconds": scope["durationSeconds"],
            }
            for scope in monthly_scopes
        ],
        "baseline": baseline,
        "totals": {
            "points": cache_points,
            "segments": cache_segments,
            "drawableSegments": drawable_segments,
            "singlePointSegments": single_point_segments,
            "emptySegments": empty_segments,
            "drawableEdges": edge_count,
            "sameCoordinateEdgesIgnored": same_coordinate_edges,
            "invalidPoints": invalid_points,
            "sourceFileRows": snapshot["sourceFileRows"],
            "allOutdoorTrackRows": snapshot["allOutdoorTrackRows"],
            "inputFitFilesOnDisk": count_fit_files(input_dir),
        },
        "annual": annual,
        "allActivityMonths": {
            "months": activity_months,
            "durationMs": all_activity_months["durationMs"],
            "durationSeconds": all_activity_months["durationSeconds"],
            "activityCount": all_activity_months["activityCount"],
            "equalsAnnual": all_activity_months["durationMs"]
            == annual["durationMs"],
            "equalsAnnualActivityCount": all_activity_months["activityCount"]
            == annual["activityCount"],
            "view": all_activity_months["view"],
            "activities": all_activity_months["activities"],
            "sanity": all_activity_months["sanity"],
        },
        "emptyScope": {
            "durationMs": empty_scope["durationMs"],
            "durationSeconds": empty_scope["durationSeconds"],
            "activityCount": empty_scope["activityCount"],
        },
        "monthlyScopes": [
            {
                "month": scope["month"],
                "months": scope["months"],
                "activityCount": scope["activityCount"],
                "activityCountInYear": scope["activityCountInYear"],
                "durationMs": scope["durationMs"],
                "durationSeconds": scope["durationSeconds"],
                "durationClock": scope["durationClock"],
                "minBudgetMs": scope["minBudgetMs"],
                "maxBudgetMs": scope["maxBudgetMs"],
                "coveredCells": scope["coveredCells"],
                "view": scope["view"],
                "activities": scope["activities"],
                "sanity": scope["sanity"],
            }
            for scope in monthly_scopes
        ],
        "singleMonthScopesSumMs": single_month_sum_ms,
        "reference": reference,
        "diagnostics": diagnostics,
        "checks": checks,
    }


def print_human_report(report: dict[str, Any], elapsed_ms: float) -> None:
    annual = report["annual"]
    baseline = report["baseline"]
    reference = report["reference"]
    print("TrailBloom 年度总览自适应时长独立复算（规格 §3.1）")
    print(f"数据目录: {report['dataDir']}")
    print(f"年份: {report['year']}；有活动月份: {', '.join(report['activityMonths'])}")
    print(
        f"活动: 选中 {report['selectedActivityCount']}，可绘制 {annual['activityCount']}，"
        f"跳过 {len(annual['skippedNonDrawableActivityIds'])}"
    )
    print(
        f"点数/段数: 缓存 {report['totals']['points']} 点 / {report['totals']['segments']} 段"
        f"（DB {baseline['dbPoints']} / {baseline['dbSegments']}"
        + (
            f"；文档基线 {baseline['referencePoints']} / {baseline['referenceSegments']}："
            f"点 {'一致' if baseline['pointsMatchReference'] else '不一致'}、"
            f"段 {'一致' if baseline['segmentsMatchReference'] else '不一致'}）"
            if baseline["referenceApplicable"]
            else f"；文档基线 {baseline['referencePoints']} / {baseline['referenceSegments']} "
            f"仅适用于 {REFERENCE_YEAR} 年，未比较）"
        )
    )
    print(
        f"可绘制段 {report['totals']['drawableSegments']}，单点段 "
        f"{report['totals']['singlePointSegments']}，有效边 {report['totals']['drawableEdges']}，"
        f"同坐标忽略边 {report['totals']['sameCoordinateEdgesIgnored']}"
    )

    print("\n[全年]")
    if annual["activityCount"] == 0:
        print("  无活动/无可用轨迹，1× 总时长: 0 ms")
    else:
        view = annual["view"]
        print(
            f"  参考视口: pxScale={view['pxScale']:.6f}，经度跨度={view['lonSpanDeg']:.8f}°，"
            f"xSpan={view['xSpan']:.10f}，ySpan={view['ySpan']:.10f}，"
            f"unwrapStart={view['unwrapStartLon']:.8f}°"
        )
        comparison = (
            f"文档 {reference['annualSeconds']} s，差 {reference['annualDeltaMs']:+d} ms"
            if reference["applicable"]
            else f"参考值仅适用于 {REFERENCE_YEAR} 年，未比较"
        )
        print(
            f"  1× 总时长: {annual['durationMs']} ms = {seconds_text(annual['durationMs'])} s"
            f"（{annual['durationClock']}）；{comparison}"
        )
        comparison = (
            f"文档 {reference['singleMinSeconds']:.2f}–{reference['singleMaxSeconds']:.2f} s"
            if reference["applicable"]
            else f"参考值仅适用于 {REFERENCE_YEAR} 年，未比较"
        )
        print(
            f"  单次预算: {annual['minBudgetMs']}–{annual['maxBudgetMs']} ms"
            f"（{seconds_text(annual['minBudgetMs'])}–{seconds_text(annual['maxBudgetMs'])} s）；"
            f"{comparison}"
        )
        print(
            f"  C: min={annual['cStats']['min']} max={annual['cStats']['max']} "
            f"mean={annual['cStats']['mean']}（C 项封顶 {annual['cStats']['cContributionCappedCount']} 次）；"
            f"U: min={annual['uStats']['min']} max={annual['uStats']['max']} "
            f"mean={annual['uStats']['mean']}（U 项封顶 {annual['uStats']['uContributionCappedCount']} 次）"
        )
        print(
            f"  覆盖网格: {annual['coveredCells']} / {annual['gridCells']} 格；"
            f"6.00 s（预算封顶）活动数: {annual['maxBudgetCount']}"
        )
        print("  活动明细（播放顺序）:")
        print(
            "    #  id                              开始日期    点    段  C    U  预算ms  预算s  区间ms"
        )
        for item in annual["activities"]:
            print(
                f"    {item['index']:>2} {item['id']}  {item['localStartDate']}  "
                f"{item['points']:>5}  {item['segments']:>3}  {item['C']:>3}  {item['U']:>3}  "
                f"{item['budgetMs']:>5}  {item['budgetSeconds']:>6.3f}  "
                f"{item['startMs']:>6}–{item['endMs']:>6}"
            )

    print("\n[3 月单月筛选 / 各单月筛选]")
    print("  月份  活动数  时长ms    时长s    说明")
    for scope in report["monthlyScopes"]:
        if scope["activityCountInYear"] == 0:
            continue
        note = ""
        if scope["month"] == "03":
            note = "；活动预算: " + ", ".join(
                f"{a['id'][:8]}… C={a['C']} U={a['U']} {a['budgetMs']}ms"
                for a in scope["activities"]
            )
        print(
            f"  {scope['month']}    {scope['activityCount']:>2}    "
            f"{scope['durationMs']:>6}  {seconds_text(scope['durationMs']):>7}{note}"
        )
    zero_months = [
        scope["month"]
        for scope in report["monthlyScopes"]
        if scope["activityCountInYear"] == 0
    ]
    if zero_months:
        print(f"  无活动月份: {', '.join(zero_months)}（时长均为 0 ms）")

    all_scope = report["allActivityMonths"]
    print("\n[选中全部有活动月份]")
    print(
        f"  月份: {', '.join(all_scope['months'])}；活动 {all_scope['activityCount']}；"
        f"时长 {all_scope['durationMs']} ms = {seconds_text(all_scope['durationMs'])} s；"
        f"等于全年: {all_scope['equalsAnnual']}"
    )
    print(
        f"  单月分别计算之和（因视口/已覆盖集合各自重置，仅供参考）: "
        f"{report['singleMonthScopesSumMs']} ms"
    )
    if report["totals"]["inputFitFilesOnDisk"] is not None:
        print(
            f"  原始 FIT 文件（只读计数）: {report['totals']['inputFitFilesOnDisk']}，"
            f"DB source_files 行数: {report['totals']['sourceFileRows']}"
        )
    print(
        f"  空范围时长: {report['emptyScope']['durationMs']} ms；"
        f"不可绘制/缺失诊断: {len(report['diagnostics'])} 条"
    )

    print("\n[校验]")
    for check in report["checks"]:
        print(f"  {'PASS' if check['ok'] else 'FAIL'}  {check['name']}")
    print(f"\n总体: {'PASS' if report['ok'] else 'FAIL'}（计算耗时 {elapsed_ms} ms）")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Independently recompute TrailBloom annual adaptive playback durations "
            "(spec §3.1) from data/index.sqlite and data/tracks/*.json.gz."
        ),
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument(
        "--data-dir",
        default=DEFAULT_DATA_DIR,
        help="Cache root containing index.sqlite and tracks/ (relative to TrailBloom root)",
    )
    parser.add_argument(
        "--input",
        default=DEFAULT_INPUT_DIR,
        help=(
            "Optional original FIT input root, counted read-only for context "
            "(relative to TrailBloom root); not used for duration math"
        ),
    )
    parser.add_argument("--year", type=int, default=DEFAULT_YEAR, help="Year to evaluate")
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print the full machine-readable JSON report instead of the human summary",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    tb_root = Path(__file__).resolve().parents[1]

    data_dir = Path(args.data_dir)
    if not data_dir.is_absolute():
        data_dir = (tb_root / data_dir).resolve()
    input_dir = Path(args.input)
    if not input_dir.is_absolute():
        input_dir = (tb_root / input_dir).resolve()

    try:
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        started = time.perf_counter()
        report = build_report(data_dir, input_dir, args.year)
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    except Exception as exc:
        message = f"{type(exc).__name__}: {exc}"
        if args.json:
            print(json.dumps({"ok": False, "error": message}, ensure_ascii=False, indent=2))
        else:
            print(f"复算失败: {message}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))
    else:
        print_human_report(report, elapsed_ms)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
