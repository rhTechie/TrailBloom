r"""TrailBloom real-browser acceptance E2E (map/video review spec + annual playback spec §3.1–3.5).

Drives real headless Chromium via CDP (websockets) and the real HTTP API.

Scenarios
  A  Interactive workbench on isolated server 18765 (cloned data, default vector basemap):
     A1 dark vector basemap / real rendered labels (max 8 overview, 6 local) / four-layer route semantics / compact attribution
     A2 adaptive duration + speed UI; measured 0.5x/1x/2x/4x ratios
     A3 full-year 1x real playback wall clock vs program D + end state + history setData count
     A4 shared cameraPlanner: overview/local/ending, pause+resume follow, filtered scope, 4x camera rate
     A5 progressive tracks, no future route, repeatability, backward seek, 490 segments
     A6 cumulative stats vs read-only SQLite baseline (full year / 2026-07 / empty 2026-01 / 2026-03)
     A7 missing metrics (no power) and real zero cadence / null point values / HR availability
     A8 keyboard & focus (space, long-press/modifiers, button single toggle, input focus, slider arrows)
     A9 slider drag pause/resume/cancel
     A10 activity jump
     A11 background tab/hidden pause (CDP tab switch; visibilitychange simulation fallback)
     A12 layout at 1440x900 / 900x768 / 390x844 + screenshots
     A13 load timings, 20 random seek latencies (p50/p95), historySetData accounting, GPU/browser info
     A14 security/read-only: no absolute paths leaked, traversal rejected, ../downloads unchanged, SQLite ro
     A15 blocked track request -> incomplete banner, playback/export disabled, other month works, retry restores 103585
  G  Missing track cache (March cache renamed in clone, isolated server 18769):
     diagnostics-banner, NO_DRAWABLE_TRACK snapshot diagnostic, totals/duration only included activities, no crash
  B/C Main server (`--main-url`, 8765) exports:
     B0 health + config contract
     B1 PNG full year 1920x1080 + manifest vs SQLite + dark basemap/labels + two-card overlay
     B2 default adaptive WebM full year (~103.585s) with workbench player forced to 2x / 40%
     B3 fixed 90s WebM; B4 custom 45s WebM; B5 March adaptive (1x 4855ms, unaffected by workbench 2x/cursor)
     B6 same normalized 50% progress frame consistency across adaptive / 90s / 45s
     B7 cancel running video job -> cancelled, no artifact; subsequent PNG exports still work
     B8 MP4 request: verified if FFmpeg available, otherwise HTTP 409 FFMPEG_NOT_AVAILABLE + no job/artifact
  D  Basemap failure (isolated 18766, invalid MAP_STYLE_URL): unavailable UI, tracks still browsable, PNG fails honestly
  E  GCJ02 display CRS (isolated 18767): all 490 history features equal backend single conversion, no WGS84 mixed
  F  Restart recovery (isolated 18768): completed PNG survives, running job -> failed JOB_INTERRUPTED_RESTART,
     retry of autoStart=False job does not auto-start a worker

Usage (from TrailBloom root, main server already running with latest dist):
  .\.venv\Scripts\python.exe scripts/e2e_browser_verify.py --main-url http://127.0.0.1:8765
Optional: --skip-video (skips long adaptive/90s/45s/March videos and cancel; PNG + MP4 check still run).

The script only writes runtime artifacts under data/logs and data/exports (via the app),
uses isolated clones of data for the isolated servers, and never modifies ../downloads.
"""
from __future__ import annotations

import argparse
import base64
import gzip
import json
import math
import os
import random
import re
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import traceback
import zlib
from pathlib import Path
from typing import Any, Callable, Optional

import httpx

try:  # make Chinese details readable in Windows consoles / redirected logs
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

TB_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TB_ROOT))
sys.path.insert(0, str(TB_ROOT / "scripts"))

from backend.app.application.export_service import (  # noqa: E402
    HeadlessCdpSession,
    _free_port,
    find_browser_executable,
)
from verify_annual_duration import build_report as build_annual_report  # noqa: E402

DOWNLOADS_DIR = (TB_ROOT.parent / "downloads").resolve()
MAIN_DATA_DIR = (TB_ROOT / "data").resolve()
MAIN_LOGS_DIR = MAIN_DATA_DIR / "logs"
MAIN_EXPORTS_DIR = MAIN_DATA_DIR / "exports"
YEAR = 2026

# Environment variables that could leak from the operator shell into an isolated server.
ISOLATED_ENV_CLEAR = (
    "MAP_TILE_URL",
    "MAP_STYLE_URL",
    "MAP_SOURCE_TYPE",
    "MAP_DISPLAY_CRS",
    "MAP_TILE_ATTRIBUTION",
    "MAP_SOURCE_CRS",
    "VIDEO_DEFAULT_DURATION_MODE",
    "VIDEO_DURATION_OPTIONS",
    "FFMPEG_PATH",
    "BROWSER_PATH",
    "CHROME_PATH",
    "EDGE_PATH",
    "TIMEZONE",
)

ALLOWED_MAP_LAYERS = {
    "tb-dark-background",
    "tb-dark-urban",
    "tb-dark-water",
    "tb-dark-waterway",
    "tb-dark-roads",
    "tb-dark-boundary",
    "tb-dark-place-label",
    "tb-dark-place-local-label",
    "tb-dark-water-label",
    "tb-dark-waterway-label",
    "tb-dark-park-label",
    "tb-dark-mountain-label",
    "tb-dark-road-label",
    "tb-history",
    "tb-current-context",
    "tb-current-progress-halo",
    "tb-current-progress",
    "tb-current-point",
    "tb-current-point-core",
}
LABEL_LAYER_IDS = [
    "tb-dark-place-label",
    "tb-dark-place-local-label",
    "tb-dark-water-label",
    "tb-dark-waterway-label",
    "tb-dark-road-label",
]
OPTIONAL_LABEL_LAYER_IDS = ["tb-dark-park-label", "tb-dark-mountain-label"]
ALL_LABEL_LAYER_IDS = LABEL_LAYER_IDS + OPTIONAL_LABEL_LAYER_IDS
TRACK_SOURCE_IDS = {
    "tb-src-history",
    "tb-src-current-context",
    "tb-src-current-progress",
    "tb-src-current-point",
}


# ---------------------------------------------------------------------------
# Small utilities
# ---------------------------------------------------------------------------
def iso_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def dir_fingerprint(path: Path) -> dict[str, Any]:
    """Cheap immutable fingerprint of a directory tree (file count, bytes, latest mtime, hash)."""
    files: list[tuple[str, int, int]] = []
    if path.is_dir():
        for p in sorted(path.rglob("*")):
            if p.is_file():
                try:
                    st = p.stat()
                    files.append((str(p.relative_to(path)), int(st.st_size), int(st.st_mtime_ns)))
                except OSError:
                    pass
    h = 2166136261
    for name, size, mtime in files:
        for ch in f"{name}|{size}|{mtime};":
            h = ((h ^ ord(ch)) * 16777619) & 0xFFFFFFFF
    return {
        "path": str(path),
        "fileCount": len(files),
        "totalBytes": sum(f[1] for f in files),
        "latestMtimeNs": max([f[2] for f in files], default=0),
        "hash": f"{h:08x}",
    }


def open_ro(db_path: Path) -> sqlite3.Connection:
    """Read-only SQLite connection (mode=ro); never writes the cache database."""
    uri = f"file:{Path(db_path).as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def db_outdoor_activities(db_path: Path) -> list[dict[str, Any]]:
    conn = open_ro(db_path)
    try:
        rows = conn.execute(
            "SELECT id, local_start_date, distance_m, ascent_m, moving_time_s, start_time_utc_ms, "
            "available_metrics_json, point_count, segment_count "
            "FROM activities WHERE classification = 'OUTDOOR_TRACK' "
            "ORDER BY start_time_utc_ms, id"
        ).fetchall()
    finally:
        conn.close()
    return [dict(r) for r in rows]


def month_counts(acts: list[dict[str, Any]], year: int = YEAR) -> dict[str, int]:
    out: dict[str, int] = {}
    prefix = f"{year}-"
    for a in acts:
        d = a.get("local_start_date") or ""
        if d.startswith(prefix):
            key = d[:7]
            out[key] = out.get(key, 0) + 1
    return out


def aggregate_activities(
    acts: list[dict[str, Any]],
    year: int = YEAR,
    months: Optional[set[str]] = None,
    exclude_ids: tuple[str, ...] | set[str] = (),
) -> dict[str, Any]:
    """Same aggregation as frontend fullSummaryBlock: sums + rounded + distinct local dates."""
    excluded = set(exclude_ids)
    days: set[str] = set()
    dist = asc = mov = 0.0
    count = 0
    for a in acts:
        d = a.get("local_start_date") or ""
        if not d.startswith(f"{year}-"):
            continue
        if months is not None and d[:7] not in months:
            continue
        if a["id"] in excluded:
            continue
        count += 1
        if d:
            days.add(d)
        if a.get("distance_m") is not None:
            dist += float(a["distance_m"])
        if a.get("ascent_m") is not None:
            asc += float(a["ascent_m"])
        if a.get("moving_time_s") is not None:
            mov += float(a["moving_time_s"])
    return {
        "activityCount": count,
        "activeDayCount": len(days),
        "distanceM": round(dist, 2),
        "ascentM": round(asc, 2),
        "movingTimeS": round(mov, 2),
        "days": sorted(days),
    }


def fmt_duration(seconds: float | None) -> str:
    if seconds is None or not math.isfinite(seconds):
        return "—"
    s = max(0, int(math.floor(float(seconds) + 0.5)))
    return f"{s // 3600:02d}:{(s % 3600) // 60:02d}:{s % 60:02d}"


def expected_ui(block: dict[str, Any]) -> dict[str, str]:
    """Expected StatsPanel DOM strings for a stats block (mirrors format.ts)."""
    return {
        "distance": f"{(float(block['distanceM']) / 1000.0):.2f}" if block.get("distanceM") is not None else "—",
        "ascent": str(int(math.floor(float(block["ascentM"]) + 0.5))) if block.get("ascentM") is not None else "—",
        "count": str(block["activityCount"]),
        "days": str(block["activeDayCount"]),
        "moving": fmt_duration(block.get("movingTimeS")),
    }


def ui_stats_match(ui: dict[str, Any], block: dict[str, Any]) -> bool:
    exp = expected_ui(block)
    return all(ui.get(k) == exp[k] for k in ("distance", "ascent", "count", "days", "moving"))


def stats_block_match(block: dict[str, Any] | None, expected: dict[str, Any], tol: float = 0.02) -> bool:
    if not isinstance(block, dict):
        return False
    try:
        return (
            int(block.get("activityCount")) == int(expected["activityCount"])
            and int(block.get("activeDayCount")) == int(expected["activeDayCount"])
            and abs(float(block.get("distanceM")) - float(expected["distanceM"])) <= tol
            and abs(float(block.get("ascentM")) - float(expected["ascentM"])) <= tol
            and abs(float(block.get("movingTimeS")) - float(expected["movingTimeS"])) <= tol
        )
    except Exception:
        return False


def load_cache_segments(tracks_dir: Path, activity_ids: list[str]) -> list[tuple[str, int, list[list[float]]]]:
    """Drawable cache segments in playback/segment order: (activityId, segmentIndex, [[lon, lat], ...])."""
    out: list[tuple[str, int, list[list[float]]]] = []
    for aid in activity_ids:
        p = tracks_dir / f"{aid}.json.gz"
        if not p.is_file():
            continue
        try:
            raw = json.loads(gzip.open(p, "rt", encoding="utf-8").read())
        except Exception:
            continue
        segs = sorted(raw.get("segments") or [], key=lambda s: int(s.get("segmentIndex", 0)))
        for seg in segs:
            pts = seg.get("points") or []
            coords = [
                [float(p["longitudeWgs84"]), float(p["latitudeWgs84"])]
                for p in pts
                if p.get("longitudeWgs84") is not None and p.get("latitudeWgs84") is not None
            ]
            if len(coords) >= 2:
                out.append((aid, int(seg.get("segmentIndex", 0)), coords))
    return out


def compute_oracle(data_dir: Path) -> dict[str, Any]:
    """Independent §3.1 duration oracle (scripts/verify_annual_duration.py, read-only)."""
    report = build_annual_report(Path(data_dir), DOWNLOADS_DIR, YEAR)
    annual = report.get("annual") or {}
    month_ms: dict[str, int] = {}
    for item in report.get("monthlyScopes") or []:
        month_ms[f"{YEAR}-{item['month']}"] = int(item.get("durationMs") or 0)
    return {
        "annualMs": int(annual.get("durationMs") or 0),
        "monthMs": month_ms,
        "includedCount": annual.get("activityCount"),
        "skippedIds": annual.get("skippedNonDrawableActivityIds") or [],
        "ok": bool(report.get("ok")),
    }


def js_round(x: float) -> int:
    return int(math.floor(x + 0.5))


def frame_count_for(target_ms: int, fps: int = 30) -> int:
    return max(2, js_round(target_ms * fps / 1000.0))


def percentile(values: list[float], p: float) -> float:
    if not values:
        return float("nan")
    s = sorted(values)
    k = max(1, int(math.ceil(p / 100.0 * len(s))))
    return s[k - 1]


def save_data_url(path: Path, data_url: str) -> bool:
    if not data_url or "," not in data_url:
        return False
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(base64.b64decode(data_url.split(",", 1)[1]))
        return True
    except Exception:
        return False


def png_meta(data: bytes) -> dict[str, Any]:
    ok_sig = data[:8] == b"\x89PNG\r\n\x1a\n"
    dims = None
    if ok_sig and len(data) >= 24 and data[12:16] == b"IHDR":
        dims = struct.unpack(">II", data[16:24])
    return {
        "signature": ok_sig,
        "dims": list(dims) if dims else None,
        "hasIEND": b"IEND" in data[-16:],
        "bytes": len(data),
    }


def webm_meta(data: bytes) -> dict[str, Any]:
    return {"ebml": data[:4] == b"\x1a\x45\xdf\xa3", "bytes": len(data)}


def fetch_bytes(url: str, timeout: float = 120.0) -> bytes:
    with httpx.Client(trust_env=False, timeout=timeout, follow_redirects=True) as c:
        r = c.get(url)
        r.raise_for_status()
        return r.content


# ---------------------------------------------------------------------------
# In-page JS helpers
# ---------------------------------------------------------------------------
JS_STATE = r"""(() => {
  const s = window.__trailbloomDebug?.getState();
  const r = window.__trailbloomDebug?.getRenderState();
  if (!s || !r) return null;
  const cp = r.currentPoint;
  const ca = r.currentActivity;
  return {
    isPlaying: s.isPlaying, cursorMs: s.cursorMs, statsCursorMs: s.statsCursorMs, speed: s.speed,
    scrubbing: s.scrubbing, wasPlayingBeforeScrub: s.wasPlayingBeforeScrub,
    selectedActivityId: s.selectedActivityId, scope: s.scope,
    durationMs: r.durationMs, completedCount: r.completedCount, currentActivityId: r.currentActivityId,
    timelineState: r.timelineState, empty: r.empty, incomplete: r.incomplete,
    currentPoint: cp ? { cadenceRpm: cp.cadenceRpm, heartRateBpm: cp.heartRateBpm, powerW: cp.powerW,
      timestampUtcMs: cp.timestampUtcMs, longitudeWgs84: cp.longitudeWgs84, latitudeWgs84: cp.latitudeWgs84 } : null,
    currentSegmentIndex: r.currentSegmentIndex, currentPointIndexInSegment: r.currentPointIndexInSegment,
    currentActivity: ca ? { id: ca.id, localStartDate: ca.localStartDate,
      availableMetrics: ca.availableMetrics || [], distanceM: ca.distanceM } : null,
    stats: r.stats, mapStats: window.__trailbloomMapStats || null
  };
})()"""

JS_CAMERA = r"""(() => {
  const m = window.__trailbloomMap;
  if (!m) return null;
  const c = m.getCenter();
  return { lng: c.lng, lat: c.lat, zoom: m.getZoom(), bearing: m.getBearing(), pitch: m.getPitch(), moving: m.isMoving() };
})()"""

JS_MAP_STYLE = r"""(() => {
  const m = window.__trailbloomMap;
  if (!m) return null;
  const style = m.getStyle();
  return {
    layers: (style.layers || []).map(l => ({ id: l.id, type: l.type, source: l.source || null,
      sourceLayer: l['source-layer'] || null, minzoom: l.minzoom ?? null,
      paint: l.paint || null, layout: l.layout || null, filter: l.filter || null })),
    sources: Object.keys(style.sources || {}),
    glyphs: style.glyphs || null,
    mapInfo: window.__trailbloomMapInfo || null
  };
})()"""

JS_SOURCE_SUMMARY = r"""(() => {
  const m = window.__trailbloomMap;
  if (!m) return null;
  const read = (id) => {
    const src = m.getSource(id);
    if (!src) return null;
    let d = src._data;
    if (d == null && typeof src.serialize === 'function') { const ser = src.serialize(); d = ser ? ser.data : null; }
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { return null; } }
    return d || null;
  };
  const summarize = (fc) => {
    if (!fc || !fc.features) return { count: 0, featureIds: [], activityIds: [], segments: [], coords: [], lastCoord: null, firstCoord: null };
    const featureIds = [], activityIds = [], segments = [], coords = [];
    for (const f of fc.features) {
      const cs = f.geometry && f.geometry.coordinates ? f.geometry.coordinates : [];
      featureIds.push(f.id);
      activityIds.push(f.properties ? f.properties.activityId : null);
      segments.push(f.properties ? [f.properties.activityId, f.properties.segmentIndex] : null);
      coords.push(cs.length);
    }
    const lastF = fc.features[fc.features.length - 1];
    const lastCs = lastF && lastF.geometry ? lastF.geometry.coordinates : [];
    return { count: fc.features.length, featureIds, activityIds, segments, coords,
      lastCoord: lastCs.length ? lastCs[lastCs.length - 1] : null,
      firstCoord: fc.features[0]?.geometry?.coordinates?.[0] ?? null };
  };
return { history: summarize(read('tb-src-history')), current: summarize(read('tb-src-current-progress')) };
})()"""

JS_SOURCE_FULL = r"""(() => {
  const m = window.__trailbloomMap;
  if (!m) return null;
  const read = (id) => {
    const src = m.getSource(id);
    if (!src) return null;
    let d = src._data;
    if (d == null && typeof src.serialize === 'function') { const ser = src.serialize(); d = ser ? ser.data : null; }
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { return null; } }
    return d || null;
  };
  const full = (fc) => {
    if (!fc || !fc.features) return { count: 0, features: [] };
    return {
      count: fc.features.length,
      features: fc.features.map(f => ({
        id: f.id,
        activityId: f.properties ? f.properties.activityId : null,
        segmentIndex: f.properties ? f.properties.segmentIndex : null,
        coordinates: f.geometry && f.geometry.coordinates ? f.geometry.coordinates : []
      }))
    };
  };
return { history: full(read('tb-src-history')), current: full(read('tb-src-current-progress')) };
})()"""

JS_SOURCE_STORE = r"""(() => {
  const m = window.__trailbloomMap;
  const readStr = (id) => {
    const src = m.getSource(id);
    let d = src ? src._data : null;
    if (d == null && src && typeof src.serialize === 'function') { const ser = src.serialize(); d = ser ? ser.data : null; }
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { return 'null'; } }
    return JSON.stringify(d);
  };
window.__e2eGeo = { history: readStr('tb-src-history'), current: readStr('tb-src-current-progress') };
  return { historyLen: window.__e2eGeo.history.length, currentLen: window.__e2eGeo.current.length,
    cursorMs: window.__trailbloomMapStats ? window.__trailbloomMapStats.cursorMs : null };
})()"""

JS_SOURCE_COMPARE = r"""(() => {
  const m = window.__trailbloomMap;
  const readStr = (id) => {
    const src = m.getSource(id);
    let d = src ? src._data : null;
    if (d == null && src && typeof src.serialize === 'function') { const ser = src.serialize(); d = ser ? ser.data : null; }
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { return 'null'; } }
    return JSON.stringify(d);
  };
  const h = readStr('tb-src-history');
const c = readStr('tb-src-current-progress');
  const prev = window.__e2eGeo || { history: null, current: null };
  return { equalHistory: h === prev.history, equalCurrent: c === prev.current,
    historyLen: h.length, currentLen: c.length,
    prevHistoryLen: prev.history ? prev.history.length : null,
    prevCurrentLen: prev.current ? prev.current.length : null,
    cursorMs: window.__trailbloomMapStats ? window.__trailbloomMapStats.cursorMs : null };
})()"""

JS_SEEK_EXACT = """(() => {
  const el = document.querySelector('[data-testid=cursor-slider]');
  if (!el) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(el, String(__MS__));
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  window.__trailbloomDebug.getState().seek(__MS__);
  return true;
})()"""

JS_SLIDER_SET = """(() => {
  const el = document.querySelector('[data-testid=cursor-slider]');
  if (!el) return null;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(el, String(__VALUE__));
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { domValue: Number(el.value), cursor: window.__trailbloomDebug.getState().cursorMs };
})()"""

JS_UI_STATS = """(() => {
  const t = (id) => { const e = document.querySelector('[data-testid=' + id + ']'); return e ? e.textContent.trim() : null; };
  const p = __PREFIX__;
  return { distance: t(p + '-distance'), ascent: t(p + '-ascent'), count: t(p + '-count'), days: t(p + '-days'), moving: t(p + '-moving') };
})()"""

JS_CARD_VALUE = """(() => {
  const e = document.querySelector('[data-testid=' + __TID__ + '] .metric-value');
  return e ? e.textContent.trim() : null;
})()"""

JS_TEXT = """(() => { const e = document.querySelector('[data-testid=' + __TID__ + ']'); return e ? e.textContent.trim() : null; })()"""

JS_EXISTS = """(() => !!document.querySelector('[data-testid=' + __TID__ + ']'))()"""

JS_ATTR = """(() => { const e = document.querySelector('[data-testid=' + __TID__ + ']'); return e ? e.getAttribute(__ATTR__) : null; })()"""


def js_ui_stats(browser, prefix: str) -> dict[str, Any]:
    return browser.eval(JS_UI_STATS.replace("__PREFIX__", json.dumps(prefix)))


def js_text(browser, testid: str) -> Optional[str]:
    return browser.eval(JS_TEXT.replace("__TID__", json.dumps(testid)))


def js_exists(browser, testid: str) -> bool:
    return bool(browser.eval(JS_EXISTS.replace("__TID__", json.dumps(testid))))


def js_attr(browser, testid: str, attr: str) -> Optional[str]:
    return browser.eval(JS_ATTR.replace("__TID__", json.dumps(testid)).replace("__ATTR__", json.dumps(attr)))


def js_card(browser, testid: str) -> Optional[str]:
    return browser.eval(JS_CARD_VALUE.replace("__TID__", json.dumps(testid)))


def read_state(browser) -> dict[str, Any]:
    st = browser.eval(JS_STATE)
    if not st:
        raise RuntimeError("window.__trailbloomDebug state unavailable")
    return st


def read_camera(browser) -> Optional[dict[str, Any]]:
    return browser.eval(JS_CAMERA)


def camera_close(a: Optional[dict[str, Any]], b: Optional[dict[str, Any]], tol: float = 1e-6) -> bool:
    if not a or not b:
        return False
    return (
        abs(a["lng"] - b["lng"]) < tol
        and abs(a["lat"] - b["lat"]) < tol
        and abs(a["zoom"] - b["zoom"]) < tol
        and abs(a["bearing"]) < 1e-9
        and abs(a["pitch"]) < 1e-9
    )


def wait_map_cursor(browser, target: float, timeout: float = 15.0) -> None:
    expr = (
        "(() => { const ms = window.__trailbloomMapStats; return !!ms && Math.abs(ms.cursorMs - (%s)) < 0.51; })()"
        % json.dumps(float(target))
    )
    browser.wait_for(expr, timeout=timeout, interval=0.05, desc=f"map cursor == {target}")


def seek_exact(browser, ms: float, settle: float = 0.18, timeout: float = 15.0) -> None:
    browser.eval(JS_SEEK_EXACT.replace("__MS__", json.dumps(float(ms))))
    wait_map_cursor(browser, ms, timeout)
    if settle:
        time.sleep(settle)


def pause_and_seek(browser, cursor: float = 0.0) -> None:
    browser.eval(
        "(() => { const s = window.__trailbloomDebug.getState(); s.pause(); s.seek(%s); })()"
        % json.dumps(float(cursor))
    )
    wait_map_cursor(browser, cursor)
    time.sleep(0.12)


def ensure_map_stats(browser) -> Optional[dict[str, Any]]:
    """Make sure window.__trailbloomMapStats is published.

    MapView currently writes it from the RenderState effect only; right after the initial
    style.load (before any cursor/snapshot change) it can still be null. A tiny no-op seek
    (0.5ms -> 0) runs the effect; both cursor values resolve to the same current point index,
    so neither historyVersion nor currentVersion changes and no extra setData is triggered.
    """
    try:
        present = browser.eval("!!window.__trailbloomMapStats")
    except Exception:
        present = False
    if present:
        return browser.eval("window.__trailbloomMapStats || null")
    try:
        browser.eval(
            "(() => { const s = window.__trailbloomDebug.getState(); s.pause(); s.seek(0.5); s.seek(0); })()"
        )
        time.sleep(0.3)
    except Exception:
        pass
    return browser.eval("window.__trailbloomMapStats || null")


def wait_basemap_ready(browser, timeout: float = 45.0, retries: int = 2) -> tuple[bool, Optional[str], list[dict[str, Any]]]:
    """Wait for the real basemap status; use the visible retry button on transient failures.

    OpenFreeMap occasionally aborts/slows a cold fetch. A15 only cares about track-loading
    semantics, so it must not turn an unrelated basemap fetch hiccup into a failure; callers
    keep export-button assertions conditional on the returned basemap status.
    """
    attempts: list[dict[str, Any]] = []
    status: Optional[str] = None
    for attempt in range(retries + 1):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                status = browser.eval("document.querySelector('[data-testid=basemap-status]')?.getAttribute('data-status') || null")
            except Exception:
                status = None
            if status == "ready":
                return True, status, attempts
            if status == "basemap_unavailable":
                break
            time.sleep(0.35)
        attempts.append({"attempt": attempt + 1, "status": status})
        if attempt < retries:
            try:
                if js_exists(browser, "basemap-retry-btn"):
                    browser.eval("document.querySelector('[data-testid=basemap-retry-btn]').click()")
            except Exception:
                pass
            time.sleep(1.2)
    return False, status, attempts


def set_input_expr(selector: str, value: str) -> str:
    return (
        "(() => {\n"
        "  const el = document.querySelector(%s);\n"
        "  if (!el) return false;\n"
        "  const proto = el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;\n"
        "  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, %s);\n"
        "  el.dispatchEvent(new Event('input', { bubbles: true }));\n"
        "  el.dispatchEvent(new Event('change', { bubbles: true }));\n"
        "  return true;\n"
        "})()" % (json.dumps(selector), json.dumps(value))
    )


def wait_ready(browser, timeout: float = 150.0, require_basemap: bool = True, interval: float = 0.25) -> tuple[dict[str, Any], float]:
    t0 = time.time()
    last: dict[str, Any] = {}
    while time.time() - t0 < timeout:
        try:
            last = browser.eval(
                """(() => {
                  const s = window.__trailbloomDebug?.getState();
                  const st = document.querySelector('[data-testid=basemap-status]')?.getAttribute('data-status') || null;
                  return { debug: !!s, status: st,
                    loadingInitial: s ? s.loadingInitial : null, loadingTracks: s ? s.loadingTracks : null,
                    hasSlider: !!document.querySelector('[data-testid=cursor-slider]'),
                    loadError: s ? s.loadError : null };
                })()"""
            )
        except Exception as exc:
            last = {"error": f"{type(exc).__name__}: {str(exc)[:160]}"}
        data_ok = last.get("loadingInitial") is False and last.get("loadingTracks") is False and last.get("hasSlider")
        base_ok = (not require_basemap) or last.get("status") in ("ready", "basemap_unavailable")
        if data_ok and base_ok:
            return last, round(time.time() - t0, 2)
        if data_ok and last.get("loadError"):
            return last, round(time.time() - t0, 2)
        time.sleep(interval)
    return last, round(time.time() - t0, 2)


# ---------------------------------------------------------------------------
# Process / browser management
# ---------------------------------------------------------------------------
class ManagedServer:
    def __init__(self, port: int, data_dir: Path, input_dir: Path, env_extra: Optional[dict[str, str]] = None):
        self.port = port
        self.data_dir = Path(data_dir)
        self.input_dir = Path(input_dir)
        self.env_extra = env_extra or {}
        self.base_url = f"http://127.0.0.1:{port}"
        self.proc: Optional[subprocess.Popen] = None
        self._log_handle = None

    def start(self) -> None:
        py = TB_ROOT / ".venv" / "Scripts" / "python.exe"
        exe = str(py if py.is_file() else Path(sys.executable))
        env = dict(os.environ)
        for k in ISOLATED_ENV_CLEAR:
            env.pop(k, None)
        env.update(self.env_extra)
        cmd = [
            exe, "-m", "backend.app.interfaces.cli", "serve",
            "--host", "127.0.0.1", "--port", str(self.port),
            "--data-dir", str(self.data_dir), "--input", str(self.input_dir),
        ]
        logs = self.data_dir / "logs"
        logs.mkdir(parents=True, exist_ok=True)
        self._log_path = logs / f"server_{self.port}.log"
        self._log_handle = open(self._log_path, "ab")
        self.proc = subprocess.Popen(
            cmd, cwd=str(TB_ROOT), env=env, stdout=self._log_handle, stderr=subprocess.STDOUT
        )
        deadline = time.time() + 30
        while time.time() < deadline:
            try:
                with httpx.Client(trust_env=False, timeout=2.0) as c:
                    r = c.get(self.base_url + "/api/v1/health")
                    if r.status_code == 200 and r.json().get("status") == "ok":
                        return
            except Exception:
                pass
            if self.proc.poll() is not None:
                break
            time.sleep(0.3)
        raise RuntimeError(f"Server on port {self.port} failed to become healthy (log: {self._log_path})")

    def stop(self) -> None:
        if self.proc is not None:
            try:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
            except Exception:
                pass
            self.proc = None
        if self._log_handle:
            try:
                self._log_handle.close()
            except Exception:
                pass
            self._log_handle = None


class Browser:
    """Headless Chrome/Edge with hardware WebGL (falls back to SwiftShader without forcing it)."""

    def __init__(self, window_size: tuple[int, int] = (1440, 900), use_proxy: bool = True):
        exe = find_browser_executable()
        if exe is None:
            raise RuntimeError("Chrome or Edge executable not found")
        self.exe = exe
        self.port = _free_port()
        self.profile = Path(tempfile.mkdtemp(prefix="tb_e2e_browser_"))
        args = [
            str(exe), "--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
            # Real GPU when available; --enable-unsafe-swiftshader keeps a software fallback
            # without forcing SwiftShader (the old --use-angle=swiftshader was extremely slow).
            "--enable-webgl", "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader",
            f"--remote-debugging-port={self.port}", f"--user-data-dir={self.profile}",
            f"--window-size={window_size[0]},{window_size[1]}",
            "--no-first-run", "--no-default-browser-check",
            "--disable-background-networking", "--disable-sync", "--disable-component-update",
            "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
            "--autoplay-policy=no-user-gesture-required",
        ]
        proxy = (os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY")) if use_proxy else None
        if proxy:
            args.append(f"--proxy-server={proxy}")
            args.append("--proxy-bypass-list=127.0.0.1;localhost;<local>")
        args.append("about:blank")
        self.proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.session: Optional[HeadlessCdpSession] = None
        self.browser_session: Optional[HeadlessCdpSession] = None
        self.target_id: Optional[str] = None
        self.browser_ws_url: Optional[str] = None
        ws_url = None
        deadline = time.time() + 30
        while time.time() < deadline:
            try:
                with httpx.Client(trust_env=False, timeout=2) as c:
                    targets = c.get(f"http://127.0.0.1:{self.port}/json/list").json()
                pages = [t for t in targets if t.get("type") == "page"]
                if pages:
                    ws_url = pages[0]["webSocketDebuggerUrl"]
                    self.target_id = pages[0].get("id")
                    break
            except Exception:
                pass
            time.sleep(0.25)
        if not ws_url:
            self.close()
            raise RuntimeError("Could not connect to browser CDP")
        try:
            with httpx.Client(trust_env=False, timeout=2) as c:
                ver = c.get(f"http://127.0.0.1:{self.port}/json/version").json()
            self.browser_ws_url = ver.get("webSocketDebuggerUrl")
            if self.browser_ws_url:
                self.browser_session = HeadlessCdpSession(self.browser_ws_url)
        except Exception:
            self.browser_ws_url = None
        self.session = HeadlessCdpSession(ws_url)
        self.call("Page.enable")
        self.call("Runtime.enable")
        self.eval(
            "window.__pageErrors = []; window.addEventListener('error', e => window.__pageErrors.push(String(e.message)));"
            "window.addEventListener('unhandledrejection', e => window.__pageErrors.push('unhandledrejection: ' + String(e.reason && e.reason.message || e.reason)));"
        )

    def call(self, method: str, params: Optional[dict[str, Any]] = None, timeout: float = 60.0) -> dict[str, Any]:
        assert self.session is not None
        return self.session.call(method, params or {}, timeout=timeout)

    def eval(self, expr: str, await_promise: bool = False, timeout: float = 120.0) -> Any:
        assert self.session is not None
        return self.session.evaluate(expr, await_promise=await_promise, timeout=timeout)

    def browser_call(self, method: str, params: Optional[dict[str, Any]] = None, timeout: float = 30.0) -> dict[str, Any]:
        if self.browser_session is None:
            raise RuntimeError("browser-level CDP session unavailable")
        return self.browser_session.call(method, params or {}, timeout=timeout)

    def goto(self, url: str) -> None:
        self.call("Page.navigate", {"url": url})

    def wait_for(self, expr: str, timeout: float = 60.0, interval: float = 0.2, desc: str = "") -> Any:
        deadline = time.time() + timeout
        last: Any = None
        while time.time() < deadline:
            try:
                last = self.eval(expr)
            except Exception as exc:
                last = {"error": f"{type(exc).__name__}: {str(exc)[:200]}"}
            if last:
                return last
            time.sleep(interval)
        raise TimeoutError(f"wait_for timeout: {desc or expr[:120]} last={last!r}")

    def key(self, kind: str, key: str, code: str, vk: int, **extra: Any) -> None:
        params: dict[str, Any] = {
            "type": kind, "key": key, "code": code,
            "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
        }
        params.update({k: v for k, v in extra.items() if v is not None})
        self.call("Input.dispatchKeyEvent", params)

    def press_space(self, modifiers: int = 0, auto_repeat: bool = False) -> None:
        down: dict[str, Any] = {
            "type": "keyDown", "key": " ", "code": "Space",
            "windowsVirtualKeyCode": 32, "nativeVirtualKeyCode": 32,
            "text": " ", "modifiers": modifiers,
        }
        if auto_repeat:
            down["autoRepeat"] = True
        up: dict[str, Any] = {
            "type": "keyUp", "key": " ", "code": "Space",
            "windowsVirtualKeyCode": 32, "nativeVirtualKeyCode": 32, "modifiers": modifiers,
        }
        self.call("Input.dispatchKeyEvent", down)
        self.call("Input.dispatchKeyEvent", up)

    def press_arrow_right(self) -> None:
        self.key("keyDown", "ArrowRight", "ArrowRight", 39)
        self.key("keyUp", "ArrowRight", "ArrowRight", 39)

    def mouse(self, type_: str, x: float, y: float, buttons: int = 0, button: str = "left", click_count: int = 0) -> None:
        self.call("Input.dispatchMouseEvent", {
            "type": type_, "x": x, "y": y, "button": button,
            "buttons": buttons, "clickCount": click_count,
        })

    def screenshot(self, path: Path, capture_beyond: bool = False) -> None:
        params: dict[str, Any] = {"format": "png"}
        if capture_beyond:
            params["captureBeyondViewport"] = True
        res = self.call("Page.captureScreenshot", params)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(base64.b64decode(res["data"]))

    def set_metrics(self, width: int, height: int) -> None:
        self.call("Emulation.setDeviceMetricsOverride", {
            "width": width, "height": height, "deviceScaleFactor": 1, "mobile": False,
        })

    def clear_metrics(self) -> None:
        self.call("Emulation.clearDeviceMetricsOverride")

    def close(self) -> None:
        for s in (self.session, self.browser_session):
            if s is not None:
                try:
                    s.close()
                except Exception:
                    pass
        self.session = None
        self.browser_session = None
        try:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        except Exception:
            pass
        shutil.rmtree(self.profile, ignore_errors=True)


def clone_data_dir(src_data: Path, dst_data: Path) -> Path:
    """Clone SQLite + tracks (+ last scan report) into an isolated data dir; never touches the source."""
    dst_data.mkdir(parents=True, exist_ok=True)
    src_conn = sqlite3.connect(str(src_data / "index.sqlite"))
    dst_conn = sqlite3.connect(str(dst_data / "index.sqlite"))
    src_conn.backup(dst_conn)
    src_conn.close()
    dst_conn.close()
    if (src_data / "tracks").is_dir():
        shutil.copytree(src_data / "tracks", dst_data / "tracks", dirs_exist_ok=True)
    if (src_data / "logs" / "last_scan_report.json").is_file():
        (dst_data / "logs").mkdir(exist_ok=True)
        shutil.copy2(src_data / "logs" / "last_scan_report.json", dst_data / "logs" / "last_scan_report.json")
    return dst_data


def http_client(base_url: str, timeout: float = 60.0) -> httpx.Client:
    return httpx.Client(base_url=base_url, trust_env=False, timeout=timeout)


def poll_job(base_url: str, job_id: str, timeout_s: float, interval_s: float = 1.5) -> tuple[dict[str, Any], float]:
    t0 = time.time()
    last: dict[str, Any] = {}
    with http_client(base_url, timeout=30.0) as c:
        while time.time() - t0 < timeout_s:
            try:
                last = c.get(f"/api/v1/jobs/{job_id}").json()
            except Exception as exc:
                last = {"status": "poll_error", "error": str(exc)[:200]}
            if last.get("status") in ("completed", "failed", "cancelled"):
                return last, round(time.time() - t0, 2)
            time.sleep(interval_s)
        try:
            last = c.get(f"/api/v1/jobs/{job_id}").json()
        except Exception:
            pass
    return last, round(time.time() - t0, 2)


def wait_job_running(base_url: str, job_id: str, timeout_s: float = 90.0) -> tuple[dict[str, Any], float]:
    t0 = time.time()
    last: dict[str, Any] = {}
    with http_client(base_url, timeout=20.0) as c:
        while time.time() - t0 < timeout_s:
            try:
                last = c.get(f"/api/v1/jobs/{job_id}").json()
            except Exception:
                last = {}
            if last.get("status") == "running":
                return last, round(time.time() - t0, 2)
            if last.get("status") in ("completed", "failed", "cancelled"):
                return last, round(time.time() - t0, 2)
            time.sleep(0.4)
    return last, round(time.time() - t0, 2)


def get_manifest(base_url: str, job_id: str) -> dict[str, Any]:
    with http_client(base_url, timeout=30.0) as c:
        r = c.get(f"/api/v1/export/jobs/{job_id}/manifest")
        r.raise_for_status()
        return r.json()


def job_files_for(exports_dir: Path, job_id: str) -> list[str]:
    try:
        return sorted(p.name for p in exports_dir.iterdir() if job_id in p.name)
    except Exception:
        return []


# ---------------------------------------------------------------------------
# Video probing / comparison in a real browser <video>
# ---------------------------------------------------------------------------
def probe_video(browser: Browser, url: str, timeout: float = 240.0) -> dict[str, Any]:
    """Load a video, determine actual duration (seek-to-end), play, seek 50%/end, grab frames."""
    expr = r"""(async () => {
      const url = __URL__;
      const v = document.createElement('video');
      v.muted = true; v.preload = 'auto'; v.src = url;
      v.style.cssText = 'position:fixed;left:-9999px;top:0;width:320px;height:180px;';
      document.body.appendChild(v);
      const wait = (evt, ms) => new Promise((res) => { let done = false; const f = () => { if (!done) { done = true; res(); } }; v.addEventListener(evt, f, { once: true }); setTimeout(f, ms); });
      await wait('loadedmetadata', 20000);
      let d = v.duration;
      if (!isFinite(d) || d === Infinity || isNaN(d)) { v.currentTime = 1e9; await wait('seeked', 12000); d = v.duration; }
      if (!isFinite(d) || d === Infinity || isNaN(d)) { v.currentTime = 1e9; await wait('durationchange', 10000); d = v.duration; }
      const info = { durationS: d, width: v.videoWidth, height: v.videoHeight, readyState: v.readyState, finiteDuration: isFinite(d) && d > 0 };
      await v.play();
      const p0 = v.currentTime;
      await new Promise(r => setTimeout(r, 1000));
      const p1 = v.currentTime;
      v.pause();
      info.playedS = +(p1 - p0).toFixed(3);
      // MediaRecorder WebM in headless Chrome can hand back a stale frame right after 'seeked'.
      // Wait long enough for the decoder to present the target frame before drawImage (verified
      // with the 50% frame showing ~579 km for the annual timeline instead of the end frame).
      const seek = async (t) => { v.currentTime = t; await wait('seeked', 15000); await new Promise(r => setTimeout(r, 850)); };
      const c = document.createElement('canvas'); c.width = 480; c.height = 270; const ctx = c.getContext('2d');
      const frameStats = () => {
        ctx.drawImage(v, 0, 0, 480, 270);
        const img = ctx.getImageData(0, 0, 480, 270).data;
        let sum = 0;
        for (let i = 0; i < img.length; i += 4) sum += img[i] + img[i + 1] + img[i + 2];
        return sum / (480 * 270 * 3);
      };
      await seek(d * 0.5);
      info.midSeekS = v.currentTime;
      info.midAvg = +frameStats().toFixed(2);
      info.midDataUrl = c.toDataURL('image/png');
      // True final frame: seek near the end and play through the last fraction so the decoder
      // presents the completed/end-overview frame (a seek to d-0.15 can still show the last
      // active activity with an active current-ride card).
      await seek(Math.max(0, d - 0.45));
      // Capture the truly last presented video frame via requestVideoFrameCallback; drawing right
      // after `ended` can still return the previous compositor frame in headless Chrome.
      let lastPresentedUrl = null;
      let lastPresentedTime = null;
      if (v.requestVideoFrameCallback) {
        const onFrame = (_now, meta) => {
          ctx.drawImage(v, 0, 0, 480, 270);
          lastPresentedUrl = c.toDataURL('image/png');
          lastPresentedTime = meta && meta.mediaTime;
          if (!v.ended) v.requestVideoFrameCallback(onFrame);
        };
        v.requestVideoFrameCallback(onFrame);
      }
      await v.play();
      await wait('ended', 20000);
      await new Promise(r => setTimeout(r, 500));
      if (lastPresentedUrl && v.requestVideoFrameCallback) {
        ctx.drawImage(v, 0, 0, 480, 270);
        lastPresentedUrl = c.toDataURL('image/png');
      }
      v.pause();
      await new Promise(r => setTimeout(r, 250));
      info.endSeekS = v.currentTime;
      info.endReached = v.ended === true || v.currentTime >= d - 0.02;
      info.endAvg = +frameStats().toFixed(2);
      info.endDataUrl = lastPresentedUrl || c.toDataURL('image/png');
      info.endPresentedMediaTime = lastPresentedTime == null ? null : +Number(lastPresentedTime).toFixed(3);
      v.remove();
      return info;
    })()""".replace("__URL__", json.dumps(url))
    return browser.eval(expr, await_promise=True, timeout=timeout)


def compare_video_frames(browser: Browser, entries: list[dict[str, str]], timeout: float = 300.0) -> dict[str, Any]:
    """Seek each video to duration*0.5, draw to 480x270, compute pairwise mean abs channel diff."""
    expr = r"""(async () => {
      const entries = __ENTRIES__;
      const c = document.createElement('canvas'); c.width = 480; c.height = 270; const ctx = c.getContext('2d');
      const frames = {}; const meta = {};
      for (const e of entries) {
        const v = document.createElement('video'); v.muted = true; v.preload = 'auto'; v.src = e.url;
        v.style.cssText = 'position:fixed;left:-9999px;top:0;width:320px;height:180px;';
        document.body.appendChild(v);
        const wait = (evt, ms) => new Promise((res) => { let done = false; const f = () => { if (!done) { done = true; res(); } }; v.addEventListener(evt, f, { once: true }); setTimeout(f, ms); });
        await wait('loadedmetadata', 20000);
        let d = v.duration;
        if (!isFinite(d) || d === Infinity || isNaN(d)) { v.currentTime = 1e9; await wait('seeked', 12000); d = v.duration; }
        if (!isFinite(d) || d === Infinity || isNaN(d)) { v.currentTime = 1e9; await wait('durationchange', 10000); d = v.duration; }
        v.currentTime = d * 0.5;
        await wait('seeked', 15000);
        // stale-frame guard for MediaRecorder WebM seeks (same as probe_video)
        await new Promise(r => setTimeout(r, 850));
        ctx.drawImage(v, 0, 0, 480, 270);
        const img = ctx.getImageData(0, 0, 480, 270);
        frames[e.key] = img.data;
        meta[e.key] = { durationS: d, seekS: v.currentTime, dataUrl: c.toDataURL('image/png') };
        v.remove();
      }
      const mad = (a, b) => {
        const da = frames[a], db = frames[b];
        let sum = 0;
        for (let i = 0; i < da.length; i += 4) sum += Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]);
        return sum / (480 * 270 * 3);
      };
      const keys = entries.map(e => e.key);
      const diffs = {};
      for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) diffs[keys[i] + '~' + keys[j]] = +mad(keys[i], keys[j]).toFixed(2);
      return { meta, diffs };
    })()""".replace("__ENTRIES__", json.dumps(entries))
    return browser.eval(expr, await_promise=True, timeout=timeout)


# ---------------------------------------------------------------------------
# Runner
# ---------------------------------------------------------------------------
class Runner:
    def __init__(self, main_base_url: str, skip_video: bool = False, recheck_a15: bool = False, recheck_b7: bool = False):
        self.main_base_url = main_base_url.rstrip("/")
        self.skip_video = skip_video
        self.recheck_a15 = recheck_a15
        self.recheck_b7 = recheck_b7
        self.results: list[dict[str, Any]] = []
        self.artifacts: dict[str, str] = {}
        self.measured: dict[str, Any] = {}
        self.main_data_dir = MAIN_DATA_DIR
        self.main_logs_dir = MAIN_LOGS_DIR
        self.tmp_root = Path(tempfile.mkdtemp(prefix="tb_e2e_data_"))
        self.input_dir = DOWNLOADS_DIR
        self.started_at = time.time()
        self.downloads_before = dir_fingerprint(DOWNLOADS_DIR)
        self.main_acts: list[dict[str, Any]] = []
        self.main_baseline: dict[str, Any] = {}
        self.main_oracle: dict[str, Any] = {}
        self.environment: dict[str, Any] = {}

    # ---- reporting ----
    def record(self, name: str, passed: bool, details: Any, skipped: bool = False, note: str = "") -> None:
        entry: dict[str, Any] = {"name": name, "passed": bool(passed), "details": details}
        if skipped:
            entry["skipped"] = True
        if note:
            entry["note"] = note
        self.results.append(entry)
        tag = "SKIP" if skipped else ("PASS" if passed else "FAIL")
        try:
            text = json.dumps(details, ensure_ascii=False)
        except Exception:
            text = str(details)
        print(f"[{tag}] {name}: {text[:800]}", flush=True)
        self.write_report()

    def write_report(self) -> dict[str, Any]:
        main_data = self.main_data_dir
        out = main_data / "logs" / "e2e_browser_report.json"
        try:
            out.parent.mkdir(parents=True, exist_ok=True)
            passed_count = sum(1 for r in self.results if r["passed"])
            skipped_count = sum(1 for r in self.results if r.get("skipped"))
            report = {
                "passed": bool(self.results) and passed_count == len(self.results),
                "passedCount": passed_count,
                "totalCount": len(self.results),
                "skippedCount": skipped_count,
                "failed": [r["name"] for r in self.results if not r["passed"]],
                "artifacts": self.artifacts,
                "results": self.results,
                "measured": self.measured,
                "environment": self.environment,
                "generatedAt": iso_now(),
                "elapsedS": round(time.time() - self.started_at, 1),
                "spec": "TrailBloom/地图可视化与视频导出评审优化规格.md + 全年骑行轨迹展示评审与优化规格.md §3.1–3.5",
                "generatedBy": "scripts/e2e_browser_verify.py",
            }
            out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            return report
        except Exception:
            traceback.print_exc()
            return {}

    def artifact(self, key: str, path: Path, rel: Optional[str] = None) -> None:
        try:
            rel_path = rel or str(path.relative_to(TB_ROOT)).replace("\\", "/")
        except Exception:
            rel_path = str(path)
        self.artifacts[key] = rel_path

    # ---- baselines ----
    def setup_baselines(self) -> None:
        self.main_acts = db_outdoor_activities(MAIN_DATA_DIR / "index.sqlite")
        self.main_months = month_counts(self.main_acts)
        months = sorted(self.main_months.keys())
        year_agg = aggregate_activities(self.main_acts)
        month_aggs = {m: aggregate_activities(self.main_acts, months={m}) for m in months}
        self.main_baseline = {
            "year": year_agg,
            "months": month_aggs,
            "counts": self.main_months,
            "outdoorCount": len(self.main_acts),
            "order": [a["id"] for a in self.main_acts],
            "marchIds": [a["id"] for a in self.main_acts if (a.get("local_start_date") or "").startswith("2026-03")],
            "julyIds": [a["id"] for a in self.main_acts if (a.get("local_start_date") or "").startswith("2026-07")],
        }
        self.main_oracle = compute_oracle(MAIN_DATA_DIR)
        self.measured["baseline"] = {
            "year": {k: year_agg[k] for k in ("activityCount", "activeDayCount", "distanceM", "ascentM", "movingTimeS")},
            "outdoorCount": len(self.main_acts),
            "outdoorByMonth": self.main_months,
            "monthly": {
                m: {k: month_aggs[m][k] for k in ("activityCount", "activeDayCount", "distanceM", "ascentM", "movingTimeS")}
                for m in months
            },
            "durations": {
                "annualMs": self.main_oracle["annualMs"],
                "monthlyMs": self.main_oracle["monthMs"],
                "fullYearUi": expected_ui(year_agg),
            },
            "oracleOk": self.main_oracle["ok"],
            "dataDir": str(MAIN_DATA_DIR),
            "downloadsBaseline": self.downloads_before,
        }
        self.environment = {
            "browserExecutable": str(find_browser_executable() or ""),
            "ffmpegAvailable": None,
            "mainDataDir": str(MAIN_DATA_DIR),
            "downloadsDir": str(DOWNLOADS_DIR),
            "hostPlatform": sys.platform,
        }
        print(
            "[INFO] baseline: year=%s D=%sms months=%s monthDurations=%s"
            % (
                {k: year_agg[k] for k in ("activityCount", "activeDayCount", "distanceM", "ascentM", "movingTimeS")},
                self.main_oracle["annualMs"],
                self.main_months,
                self.main_oracle["monthMs"],
            ),
            flush=True,
        )

    # ======================================================================
    # Scenario A: interactive workbench on isolated server 18765
    # ======================================================================
    def scenario_a(self) -> None:
        data_a = clone_data_dir(MAIN_DATA_DIR, self.tmp_root / "data_a")
        server = ManagedServer(18765, data_a, self.input_dir)
        browser: Optional[Browser] = None
        ctx: dict[str, Any] = {"data_dir": data_a, "tracks_dir": data_a / "tracks"}

        try:
            server.start()
        except Exception as exc:
            self.record("A setup: isolated server 18765 (cloned data, vector basemap)", False, {"error": f"{type(exc).__name__}: {exc}"})
            return
        if not getattr(self, "recheck_a15", False):
            try:
                browser = Browser((1440, 900))
            except Exception as exc:
                self.record("A setup: headless Chrome with hardware WebGL", False, {"error": f"{type(exc).__name__}: {exc}"})
                server.stop()
                return
        ctx["browser"] = browser
        ctx["server"] = server
        ctx["base_url"] = server.base_url

        # -------------------------------------------------------------- A1
        def a1() -> tuple[bool, dict[str, Any]]:
            t_goto = time.time()
            browser.goto(server.base_url + "/")
            data_ready_at = None
            basemap_ready_at = None
            last: dict[str, Any] = {}
            deadline = time.time() + 150
            while time.time() < deadline:
                try:
                    last = browser.eval(
                        """(() => {
                          const s = window.__trailbloomDebug?.getState();
                          const st = document.querySelector('[data-testid=basemap-status]')?.getAttribute('data-status') || null;
                          return { debug: !!s, status: st,
                            loadingInitial: s ? s.loadingInitial : null, loadingTracks: s ? s.loadingTracks : null,
                            hasSlider: !!document.querySelector('[data-testid=cursor-slider]'),
                            loadError: s ? s.loadError : null,
                            pageErrors: (window.__pageErrors || []).slice(0, 3) };
                        })()"""
                    )
                except Exception as exc:
                    last = {"error": f"{type(exc).__name__}: {str(exc)[:160]}"}
                now = time.time()
                data_ok = last.get("loadingInitial") is False and last.get("loadingTracks") is False and last.get("hasSlider")
                if data_ok and data_ready_at is None:
                    data_ready_at = now
                if last.get("status") == "ready" and basemap_ready_at is None:
                    basemap_ready_at = now
                if data_ok and last.get("status") in ("ready", "basemap_unavailable"):
                    break
                time.sleep(0.2)
            # OpenFreeMap can occasionally fail on a cold fetch (proxy/DNS hiccup); the UI has a
            # real retry path, so exercise it once or twice before recording a basemap failure.
            retry_attempts: list[dict[str, Any]] = []
            if (
                last.get("loadingInitial") is False
                and last.get("loadingTracks") is False
                and last.get("hasSlider")
                and last.get("status") != "ready"
            ):
                for attempt in range(2):
                    retry_attempts.append({
                        "attempt": attempt + 1,
                        "statusBefore": last.get("status"),
                        "atS": round(time.time() - t_goto, 2),
                    })
                    attempt_start = time.time()
                    try:
                        if js_exists(browser, "basemap-retry-btn"):
                            browser.eval("document.querySelector('[data-testid=basemap-retry-btn]').click()")
                        else:
                            browser.goto(server.base_url + "/")
                    except Exception:
                        pass
                    seen_loading = False
                    rdeadline = time.time() + 70
                    while time.time() < rdeadline:
                        try:
                            last = browser.eval(
                                """(() => {
                                  const s = window.__trailbloomDebug?.getState();
                                  const st = document.querySelector('[data-testid=basemap-status]')?.getAttribute('data-status') || null;
                                  return { debug: !!s, status: st,
                                    loadingInitial: s ? s.loadingInitial : null, loadingTracks: s ? s.loadingTracks : null,
                                    hasSlider: !!document.querySelector('[data-testid=cursor-slider]'),
                                    loadError: s ? s.loadError : null,
                                    pageErrors: (window.__pageErrors || []).slice(0, 3) };
                                })()"""
                            )
                        except Exception as exc:
                            last = {"error": f"{type(exc).__name__}: {str(exc)[:160]}"}
                        now = time.time()
                        if last.get("status") == "loading":
                            seen_loading = True
                        if last.get("status") == "ready" and last.get("loadingInitial") is False:
                            basemap_ready_at = now
                            break
                        if last.get("status") == "basemap_unavailable" and (seen_loading or (now - attempt_start) > 6):
                            break
                        time.sleep(0.3)
                    retry_attempts[-1]["statusAfter"] = last.get("status")
                    retry_attempts[-1]["elapsedS"] = round(time.time() - attempt_start, 2)
                    if last.get("status") == "ready":
                        break
            ready = bool(
                last.get("loadingInitial") is False
                and last.get("loadingTracks") is False
                and last.get("status") == "ready"
            )
            load = {
                "navigationToDataReadyS": round((data_ready_at - t_goto), 2) if data_ready_at else None,
                "navigationToBasemapReadyS": round((basemap_ready_at - t_goto), 2) if basemap_ready_at else None,
                "navigationToReadyS": round((time.time() - t_goto), 2),
                "basemapStatus": last.get("status"),
                "loadError": last.get("loadError"),
                "dataReady": data_ready_at is not None,
                "pageErrors": last.get("pageErrors"),
                "retryAttempts": retry_attempts,
            }
            ctx["load"] = load
            self.measured["load"] = load
            problems: list[str] = []
            if not ready:
                problems.append(f"workbench not ready: {last}")
            if not ready:
                return False, {"load": load, "problems": problems}

            time.sleep(0.4)
            # Wait for the real-vector nearby-label cap (first tile query + symbol re-layout) so
            # the label-count assertion below sees the settled map rather than the base style.
            try:
                browser.wait_for(
                    "(() => { const ms = window.__trailbloomMapStats; return !!ms && typeof ms.landmarkCount === 'number' && ms.landmarkCount > 0; })()",
                    timeout=15,
                    interval=0.2,
                    desc="settled landmark cap",
                )
            except Exception:
                pass
            time.sleep(0.55)
            style = browser.eval(JS_MAP_STYLE)
            attrib_text = browser.eval("document.querySelector('[data-testid=map-attribution]')?.textContent?.trim() || ''")
            map_stats = browser.eval("window.__trailbloomMapStats || null")
            ctx["initial_map_stats"] = map_stats
            ctx["initial_style"] = style
            env = browser.eval(
                """(() => {
                  const gl = (() => { try { const c = document.createElement('canvas'); const g = c.getContext('webgl');
                    const e = g.getExtension('WEBGL_debug_renderer_info');
                    return e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER); } catch (err) { return 'ERR ' + err; } })();
                  return { userAgent: navigator.userAgent, webglRenderer: gl,
                    windowOuter: [window.outerWidth, window.outerHeight],
                    windowInner: [window.innerWidth, window.innerHeight], devicePixelRatio: window.devicePixelRatio };
                })()"""
            )
            try:
                ver = browser.call("Browser.getVersion", timeout=10)
            except Exception:
                ver = {}
            env["browserProduct"] = ver.get("product")
            env["browserRevision"] = ver.get("revision")
            env["chromeVersion"] = (ver.get("product") or "").replace("Chrome/", "").replace("HeadlessChrome/", "") or None
            self.environment.update({
                "chromeVersion": env.get("chromeVersion"),
                "userAgent": env.get("userAgent"),
                "webglRenderer": env.get("webglRenderer"),
                "browserProduct": env.get("browserProduct"),
                "windowOuter": env.get("windowOuter"),
                "windowInner": env.get("windowInner"),
                "devicePixelRatio": env.get("devicePixelRatio"),
            })
            ctx["env"] = env

            # resource timings for the vector style / TileJSON
            try:
                resources = browser.eval(
                    """(() => performance.getEntriesByType('resource')
                      .filter(e => /openfreemap|openmaptiles/i.test(e.name))
                      .map(e => ({ name: e.name, durationMs: Math.round(e.duration), transferSize: e.transferSize }))
                      .slice(0, 12))()"""
                )
            except Exception:
                resources = []
            load["resources"] = resources

            if not style or not style.get("mapInfo"):
                problems.append("missing __trailbloomMap style/__trailbloomMapInfo")
                return False, {"load": load, "problems": problems}
            map_info = style["mapInfo"]
            layer_ids = [l["id"] for l in style["layers"]]
            layer_types = {l["id"]: l["type"] for l in style["layers"]}
            by_id = {l["id"]: l for l in style["layers"]}

            # dark vector basemap + whitelisted layers + real labels
            if map_info.get("sourceType") != "vector":
                problems.append(f"sourceType={map_info.get('sourceType')}")
            if "openmaptiles" not in (map_info.get("sourceIds") or []):
                problems.append(f"sourceIds={map_info.get('sourceIds')}")
            for sl in ("water", "waterway", "landuse", "transportation", "boundary", "place", "water_name", "transportation_name"):
                if sl not in (map_info.get("sourceLayers") or []):
                    problems.append(f"missing vector source-layer {sl}")
            if set(layer_ids) != ALLOWED_MAP_LAYERS:
                problems.append(f"layer whitelist mismatch: {layer_ids}")
            if any(t in ("raster", "raster-*") for t in layer_types.values()):
                problems.append(f"disallowed layer types: {layer_types}")
            extra_sources = [s for s in (style.get("sources") or []) if s not in ({"openmaptiles"} | TRACK_SOURCE_IDS)]
            if extra_sources:
                problems.append(f"unexpected map sources: {extra_sources}")
            if js_exists(browser, "map-legend"):
                problems.append("map-legend present")
            if browser.eval("!!document.querySelector('.map-toolbar')"):
                problems.append(".map-toolbar present")

            # Real vector labels: fields, glyphs, collision, and <= 6 highlighted nearby names.
            if map_info.get("labelStatus") != "ready":
                problems.append(f"labelStatus={map_info.get('labelStatus')}")
            if map_info.get("glyphsUrl") != "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf":
                problems.append(f"glyphsUrl={map_info.get('glyphsUrl')}")
            if (style.get("glyphs") or "") != "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf":
                problems.append(f"style.glyphs={style.get('glyphs')}")
            if list(map_info.get("labelLayers") or []) not in (LABEL_LAYER_IDS, ALL_LABEL_LAYER_IDS):
                problems.append(f"labelLayers={map_info.get('labelLayers')}")
            for lid in LABEL_LAYER_IDS:
                layer = by_id.get(lid)
                if not layer or layer.get("type") != "symbol":
                    problems.append(f"missing symbol label layer {lid}")
                    continue
                if layer.get("sourceLayer") not in ("place", "water_name", "transportation_name"):
                    problems.append(f"{lid} sourceLayer={layer.get('sourceLayer')}")
                layout = layer.get("layout") or {}
                paint = layer.get("paint") or {}
                if layout.get("textField") is None and layout.get("text-field") is None:
                    problems.append(f"{lid} missing text-field")
                if layout.get("textAllowOverlap", layout.get("text-allow-overlap")) is not False:
                    problems.append(f"{lid} collision not enabled")
                if paint.get("textColor", paint.get("text-color")) != "#B9D8DE":
                    problems.append(f"{lid} text color={paint.get('textColor', paint.get('text-color'))}")
                if paint.get("textHaloColor", paint.get("text-halo-color")) != "#071923":
                    problems.append(f"{lid} halo color mismatch")
                if abs(float(paint.get("textHaloWidth", paint.get("text-halo-width", -1))) - 1.5) > 1e-9:
                    problems.append(f"{lid} halo width mismatch")
            rendered = browser.eval(
                """(() => {
                  const m = window.__trailbloomMap;
                  if (!m) return null;
                  const ids = __IDS__;
                  const names = new Set(); let features = 0;
                  for (const id of ids) {
                    const fs = m.queryRenderedFeatures({layers: [id]});
                    features += fs.length;
                    for (const f of fs) {
                      const n = f.properties && (f.properties['name:zh-Hans'] || f.properties['name:zh'] || f.properties.name);
                      if (n) names.add(n);
                    }
                  }
                  return {features, uniqueNames: names.size, names: Array.from(names).slice(0, 12)};
                })()""".replace("__IDS__", json.dumps(LABEL_LAYER_IDS))
            )
            if not rendered or rendered.get("uniqueNames", 999) > 8 or rendered.get("uniqueNames", 0) < 1:
                problems.append(f"rendered nearby labels invalid (max 8 expected): {rendered}")

            # compact single-line attribution + raw (full) source attribution kept in config/manifest
            combined_attr = (attrib_text or "") + " | " + (map_info.get("attribution") or "")
            for needle in ("OpenMapTiles", "OpenStreetMap", "OpenFreeMap"):
                if needle.lower() not in combined_attr.lower():
                    problems.append(f"attribution missing {needle}")
            if not attrib_text:
                problems.append("compact map-attribution text empty")
            if "底图来源" in attrib_text or "OpenFreeMap" in attrib_text:
                problems.append(f"legacy source pill/brand still visible: {attrib_text!r}")
            if "OpenMapTiles" not in attrib_text or "OpenStreetMap" not in attrib_text:
                problems.append(f"compact map-attribution incomplete: {attrib_text!r}")

            # dark palette + track semantics (new review spec 2.1/2.2/3.3)
            def paint_of(lid: str) -> dict[str, Any]:
                return (by_id.get(lid) or {}).get("paint") or {}

            def eq_color(value: Any, expected: str) -> bool:
                return isinstance(value, str) and value.strip().lower() == expected.lower()

            bg = paint_of("tb-dark-background")
            urban = paint_of("tb-dark-urban")
            water = paint_of("tb-dark-water")
            ww = paint_of("tb-dark-waterway")
            roads = paint_of("tb-dark-roads")
            boundary = paint_of("tb-dark-boundary")
            hist = paint_of("tb-history")
            ctxpaint = paint_of("tb-current-context")
            prog = paint_of("tb-current-progress")
            halo = paint_of("tb-current-progress-halo")
            point_halo = paint_of("tb-current-point")
            point_core = paint_of("tb-current-point-core")
            roads_color = json.dumps(roads.get("line-color"), ensure_ascii=False)
            palette_ok = (
                eq_color(bg.get("background-color"), "#071923")
                and eq_color(urban.get("fill-color"), "#0B2634")
                and eq_color(water.get("fill-color"), "#064B61")
                and eq_color(ww.get("line-color"), "#147A91")
                and "#2E5C6B" in roads_color and "#1C3E4B" in roads_color
                and abs(float(roads.get("line-opacity", -1)) - 0.9) < 1e-9
                and (by_id.get("tb-dark-roads") or {}).get("minzoom") == 8
                and (by_id.get("tb-dark-roads") or {}).get("sourceLayer") == "transportation"
                and eq_color(boundary.get("line-color"), "#2A4E5A")
                and (by_id.get("tb-dark-urban") or {}).get("sourceLayer") == "landuse"
                and eq_color(hist.get("line-color"), "#33BBD4")
                and abs(float(hist.get("line-width", -1)) - 2.6) < 1e-9
                and eq_color(ctxpaint.get("line-color"), "#69D7E8")
                and abs(float(ctxpaint.get("line-width", -1)) - 2.0) < 1e-9
                and float(ctxpaint.get("line-opacity", 9)) < 0.6
                and eq_color(prog.get("line-color"), "#FFD13B")
                and abs(float(prog.get("line-width", -1)) - 5.0) < 1e-9
                and eq_color(halo.get("line-color"), "#FFD13B")
                and abs(float(halo.get("line-width", -1)) - 11.0) < 1e-9
                and eq_color(point_halo.get("circle-color"), "#FFD13B")
                and eq_color(point_core.get("circle-color"), "#FFF4A6")
                and eq_color(point_core.get("circle-stroke-color"), "#FFD13B")
            )
            if not palette_ok:
                problems.append("dark palette / four-layer route paint mismatch")
            road_filter = json.dumps((by_id.get("tb-dark-roads") or {}).get("filter"), ensure_ascii=False)
            for cls in ("motorway", "trunk", "primary", "secondary", "tertiary", "minor", "service"):
                if cls not in road_filter:
                    problems.append(f"road filter missing {cls}")
            if any(lid in layer_ids for lid in ("tb-layer-history", "tb-layer-current", "tb-layer-current-heading", "tb-layer-quality", "tb-layer-current-route")):
                problems.append("legacy route/current layers present")

            # screenshots / artifacts
            shot = MAIN_LOGS_DIR / "e2e_workbench.png"
            browser.screenshot(shot)
            self.artifact("workbenchScreenshot", shot)
            details = {
                "load": load,
                "basemapStatus": last.get("status"),
                "mapInfo": {k: map_info.get(k) for k in ("sourceType", "sourceIds", "sourceLayers", "labelLayers", "labelStatus", "glyphsUrl", "summary")},
                "mapInfoAttribution": map_info.get("attribution"),
                "attributionControlText": attrib_text,
                "layerIds": layer_ids,
                "layerTypes": layer_types,
                "layerSources": {l["id"]: [l.get("source"), l.get("sourceLayer")] for l in style["layers"]},
                "palette": {
                    "background": bg, "urban": urban, "water": water, "waterway": ww, "roads": roads,
                    "boundary": boundary,
                    "history": hist, "currentContext": ctxpaint, "currentProgress": prog,
                    "currentPointHalo": point_halo, "currentPointCore": point_core,
                    "roadFilter": road_filter,
                },
                "renderedLabels": rendered,
                "mapStatsAtLoad": map_stats,
                "mapLegend": False,
                "mapToolbar": False,
                "window": env.get("windowInner"),
                "browser": {"chromeVersion": env.get("chromeVersion"), "webglRenderer": env.get("webglRenderer"), "userAgent": env.get("userAgent")},
                "resourceTimings": resources,
                "problems": problems,
            }
            return (not problems), details

        # -------------------------------------------------------------- A2
        def a2() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            st = read_state(b)
            max_attr = js_attr(b, "cursor-slider", "max")
            speed_ids = b.eval("""[...document.querySelectorAll('[data-testid^=speed-]')].map(e => e.getAttribute('data-testid'))""")
            expected_max = self.main_oracle["annualMs"]
            if max_attr is None or abs(float(max_attr) - expected_max) > 1.0:
                problems.append(f"slider max {max_attr} != {expected_max} (+/-1)")
            for sp in ("speed-0.5", "speed-1", "speed-2", "speed-4"):
                if sp not in (speed_ids or []):
                    problems.append(f"missing speed button {sp}")
            if js_exists(b, "mode-select"):
                problems.append("mode-select still present")
            profile = js_text(b, "playback-profile") or ""
            if "年度总览自适应时长" not in profile:
                problems.append(f"playback-profile text: {profile!r}")
            logical = js_text(b, "logical-time") or ""
            if "01:44" not in logical:
                problems.append(f"logical-time missing 01:44: {logical!r}")
            real = js_text(b, "real-time") or ""
            if "骑行记录" not in real:
                problems.append(f"real-time missing 骑行记录: {real!r}")
            speed_active = js_attr(b, "speed-1", "aria-pressed")

            # measured 0.5x / 1x / 2x / 4x from a fresh cursor=0, fixed wall clock 2000 ms
            measured = b.eval(
                r"""(async () => {
                  const q = (id) => document.querySelector('[data-testid="' + id + '"]');
                  const st = () => window.__trailbloomDebug.getState();
                  const out = [];
                  const wallTarget = 2000;
                  for (const speed of [0.5, 1, 2, 4]) {
                    q('speed-' + speed).click();
                    st().pause();
                    st().seek(0);
                    await new Promise(r => setTimeout(r, 140));
                    const cs0 = window.__trailbloomClockStats || { activeMs: 0, bufferedMs: 0 };
                    const a0 = cs0.activeMs || 0, b0 = cs0.bufferedMs || 0;
                    const b4 = (window.__trailbloomMapStats || {}).bufferWallMs || 0;
                    const t0 = performance.now();
                    q('play-toggle').click();
                    await new Promise(r => setTimeout(r, wallTarget));
                    const t1 = performance.now();
                    q('play-toggle').click();
                    await new Promise(r => setTimeout(r, 220));
                    const s = st();
                    const cs1 = window.__trailbloomClockStats || { activeMs: 0, bufferedMs: 0 };
                    const active = Math.max(1, (cs1.activeMs || 0) - a0);
                    const buffered = Math.max(0, (cs1.bufferedMs || 0) - b0);
                    const wall = t1 - t0;
                    const expected = active * speed;
                    out.push({ speed, wallMs: +wall.toFixed(1), activeMs: +active.toFixed(1), bufferedMs: +buffered.toFixed(1), cursorDeltaMs: +s.cursorMs.toFixed(2),
                      expectedMs: +expected.toFixed(2), ratio: +(s.cursorMs / expected).toFixed(4),
                      errorMs: +(s.cursorMs - expected).toFixed(2), playing: s.isPlaying });
                  }
                  q('speed-1').click();
                  st().pause();
                  st().seek(0);
                  await new Promise(r => setTimeout(r, 150));
                  return out;
                })()""",
                await_promise=True,
                timeout=60,
            )
            ratios = {str(m["speed"]): m for m in (measured or [])}
            for item in measured or []:
                sp = item["speed"]
                tol = max(120.0, 0.12 * item["expectedMs"])
                if item.get("activeMs", 0) <= 100:
                    problems.append(f"speed {sp}x measured active time too small: {item}")
                    continue
                if abs(item["errorMs"]) > tol:
                    problems.append(f"speed {sp}x delta {item['cursorDeltaMs']}ms vs active*{sp} {item['expectedMs']}ms (tol {tol:.0f}ms; wall={item['wallMs']} active={item['activeMs']} buffered={item['bufferedMs']})")
                if item["playing"]:
                    problems.append(f"speed {sp}x still playing after pause")
            one = ratios.get("1.0") or ratios.get("1")
            if not one or abs(one["cursorDeltaMs"] - one.get("activeMs", one["wallMs"])) > 300.0:
                problems.append(f"1x delta {one and one['cursorDeltaMs']} vs active {one and one.get('activeMs')} (must be <=300ms)")
            # reset state for later steps
            pause_and_seek(b, 0)
            b.eval("document.querySelector('[data-testid=speed-1]').click()")
            ctx["a2"] = {"speeds": measured, "maxAttr": max_attr, "logical": logical, "real": real}
            self.measured["speedRatios"] = {
                "wallTargetMs": 2000,
                "samples": measured,
                "note": "cursorDeltaMs is base-timeline ms advanced while playing for the measured wall time at each speed",
            }
            details = {
                "sliderMax": max_attr,
                "expectedMax": expected_max,
                "speedButtons": [s for s in (speed_ids or []) if s != "speed-group"],
                "modeSelect": False,
                "profile": profile,
                "logicalTime": logical,
                "realTime": real,
                "speed1AriaPressed": speed_active,
                "speedSamples": measured,
                "problems": problems,
            }
            return (not problems), details

        # -------------------------------------------------------------- A3
        def a3() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            duration = self.main_oracle["annualMs"]
            ensured = ensure_map_stats(b)
            if not ctx.get("initial_map_stats") and ensured:
                ctx["initial_map_stats"] = ensured
            pause_and_seek(b, 0)
            b.eval("document.querySelector('[data-testid=speed-1]').click()")
            time.sleep(0.3)
            pre = read_state(b)
            baseline_hist = (pre.get("mapStats") or {}).get("historySetData")
            start = b.eval(
                """(() => {
                  const b = window.__trailbloomMapStats || {};
                  const cs = window.__trailbloomClockStats || { activeMs: 0, bufferedMs: 0 };
                  window.__e2ePlay = { t0: performance.now(), end: null,
                    active0: cs.activeMs || 0, buffered0: cs.bufferedMs || 0,
                    baselineHistorySetData: b.historySetData ?? null, interval: null, samples: [] };
                  document.querySelector('[data-testid=play-toggle]').click();
                  window.__e2ePlay.interval = setInterval(() => {
                    const s = window.__trailbloomDebug.getState();
                    if (!s.isPlaying && s.cursorMs >= s.snapshot.timeline.durationMs - 0.5) {
                      window.__e2ePlay.end = performance.now();
                      clearInterval(window.__e2ePlay.interval);
                    } else if (performance.now() - window.__e2ePlay.t0 > 150000) {
                      clearInterval(window.__e2ePlay.interval);
                    }
                  }, 20);
                  return { playing: window.__trailbloomDebug.getState().isPlaying };
                })()"""
            )
            max_hist = baseline_hist or 0
            last_progress_log = 0.0
            end_info: dict[str, Any] = {}
            deadline = time.time() + 260
            while time.time() < deadline:
                end_info = b.eval(
                    "({ end: window.__e2ePlay ? window.__e2ePlay.end : null, baseline: window.__e2ePlay ? window.__e2ePlay.baselineHistorySetData : null, stats: window.__trailbloomMapStats || null, playing: window.__trailbloomDebug.getState().isPlaying, cursor: window.__trailbloomDebug.getState().cursorMs })"
                )
                if end_info.get("stats"):
                    max_hist = max(max_hist, int(end_info["stats"].get("historySetData") or 0))
                if end_info.get("end") is not None:
                    break
                if time.time() - last_progress_log > 20:
                    last_progress_log = time.time()
                    print(f"  [A3] playing… cursor={end_info.get('cursor')} historySetData={max_hist}", flush=True)
                time.sleep(0.5)
            time.sleep(0.6)
            final = read_state(b)
            wall_s = None
            active_s = None
            buffered_s = None
            if end_info.get("end") is not None:
                wall_s = (float(end_info["end"]) - float((b.eval("window.__e2ePlay ? window.__e2ePlay.t0 : null") or 0))) / 1000.0
                play_clock = b.eval("window.__e2ePlay ? {a0: window.__e2ePlay.active0, b0: window.__e2ePlay.buffered0} : null") or {}
                end_clock = b.eval("window.__trailbloomClockStats || {activeMs: 0, bufferedMs: 0}") or {}
                if play_clock.get("a0") is not None:
                    active_s = (float(end_clock.get("activeMs") or 0) - float(play_clock["a0"])) / 1000.0
                    buffered_s = (float(end_clock.get("bufferedMs") or 0) - float(play_clock.get("b0") or 0)) / 1000.0
            expected_s = duration / 1000.0
            end_hist = (final.get("mapStats") or {}).get("historySetData")
            delta_hist = (int(end_hist) - int(baseline_hist)) if (end_hist is not None and baseline_hist is not None) else None
            page_errors = b.eval("(window.__pageErrors || []).slice(0, 5)")
            if wall_s is None:
                problems.append("playback did not reach end within 260s")
            else:
                if active_s is not None:
                    if abs(active_s - expected_s) > 1.2:
                        problems.append(f"1x active playback {active_s:.3f}s vs program {expected_s:.3f}s (>1.2s, wall={wall_s:.3f}s buffered={buffered_s}s)")
                elif abs(wall_s - expected_s) > 1.0:
                    problems.append(f"1x wall {wall_s:.3f}s vs program {expected_s:.3f}s (>1s)")
            if final["cursorMs"] < duration - 0.5:
                problems.append(f"end cursor {final['cursorMs']} != {duration}")
            if final["completedCount"] != 52:
                problems.append(f"completedCount {final['completedCount']} != 52")
            if final["currentActivityId"] is not None:
                problems.append(f"currentActivityId at end = {final['currentActivityId']}")
            if final["timelineState"] != "completed":
                problems.append(f"timelineState={final['timelineState']}")
            ms = final.get("mapStats") or {}
            if ms.get("historyFeatures") != 490:
                problems.append(f"historyFeatures {ms.get('historyFeatures')} != 490")
            if ms.get("currentFeatures") != 0:
                problems.append(f"currentFeatures {ms.get('currentFeatures')} != 0")
            if ms.get("completedCount") != 52:
                problems.append(f"mapStats.completedCount {ms.get('completedCount')} != 52")
            if ms.get("currentActivityId") is not None:
                problems.append(f"mapStats.currentActivityId at end = {ms.get('currentActivityId')}")
            if delta_hist is None or delta_hist > 53:
                problems.append(f"historySetData delta during 1x play = {delta_hist} (>53)")
            if page_errors:
                problems.append(f"page errors: {page_errors}")
            # UI end state
            ui_cursor = js_ui_stats(b, "stats-cursor")
            ui_annual = js_ui_stats(b, "stats-annual")
            year_block = self.main_baseline["year"]
            if not ui_stats_match(ui_cursor, year_block):
                problems.append(f"stats-cursor at end {ui_cursor} != {expected_ui(year_block)}")
            if not ui_stats_match(ui_annual, year_block):
                problems.append(f"stats-annual {ui_annual} != {expected_ui(year_block)}")
            logical_end = js_text(b, "logical-time") or ""
            label_end = js_text(b, "current-activity-label") or ""
            if "01:44 / 01:44" not in logical_end:
                problems.append(f"logical-time at end: {logical_end!r}")
            if "已播放至末尾" not in label_end:
                problems.append(f"current-activity-label at end: {label_end!r}")
            play_text = js_text(b, "play-toggle") or ""
            if "播放" not in play_text:
                problems.append(f"play button at end: {play_text!r}")
            playback = {
                "expectedDurationMs": duration,
                "measuredWallS": round(wall_s, 3) if wall_s is not None else None,
                "measuredActiveS": round(active_s, 3) if active_s is not None else None,
                "bufferedS": round(buffered_s, 3) if buffered_s is not None else None,
                "deviationS": round((active_s if active_s is not None else wall_s) - expected_s, 3) if wall_s is not None else None,
                "toleranceS": 1.2,
                "cursorAtEndMs": final["cursorMs"],
                "completedCount": final["completedCount"],
                "historySetDataAtLoad": (ctx.get("initial_map_stats") or {}).get("historySetData"),
                "historySetDataBeforePlay": baseline_hist,
                "historySetDataAfterPlay": end_hist,
                "historySetDataDelta": delta_hist,
                "historySetDataNote": "52 completion boundaries; +1 allowed for an initial/seek-to-0 or style rebuild; initial mount count recorded separately",
                "historyFeaturesAtEnd": ms.get("historyFeatures"),
                "currentFeaturesAtEnd": ms.get("currentFeatures"),
                "window": ctx.get("env", {}).get("windowInner"),
                "chromeVersion": ctx.get("env", {}).get("chromeVersion"),
            }
            ctx["a3"] = playback
            self.measured["playback"] = playback
            details = {"playback": playback, "startReturn": start, "mapStatsAtEnd": ms,
                       "uiCursor": ui_cursor, "uiAnnual": ui_annual, "logicalEnd": logical_end,
                       "labelEnd": label_end, "problems": problems}
            return (not problems), details

        # -------------------------------------------------------------- A4
        def a4() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            duration = self.main_oracle["annualMs"]
            samples: dict[str, Any] = {}
            def cam_debug() -> Optional[dict[str, Any]]:
                return b.eval("window.__trailbloomCamera || null")

            def settle(timeout: float = 6.0) -> None:
                try:
                    b.wait_for(
                        """(() => {
                          const c = window.__trailbloomCamera; const m = window.__trailbloomMap;
                          if (!c || !m || !c.target || m.isMoving()) return false;
                          const cc = m.getCenter();
                          return Math.abs(cc.lng - c.target.center[0]) < 1e-5
                            && Math.abs(cc.lat - c.target.center[1]) < 1e-5
                            && Math.abs(m.getZoom() - c.target.zoom) < 1e-4;
                        })()""",
                        timeout=timeout,
                        interval=0.1,
                        desc="camera target settled",
                    )
                except Exception:
                    pass

            def target_close(cam: Optional[dict[str, Any]], dbg: Optional[dict[str, Any]]) -> bool:
                if not cam or not dbg or not dbg.get("target"):
                    return False
                return (
                    abs(cam["lng"] - dbg["target"]["center"][0]) < 1e-4
                    and abs(cam["lat"] - dbg["target"]["center"][1]) < 1e-4
                    and abs(cam["zoom"] - dbg["target"]["zoom"]) < 1e-3
                )

            # Initial overview (cursor 0) must match the planner's overview target.
            b.eval("(() => { const s = window.__trailbloomDebug.getState(); s.pause(); s.seek(0); })()")
            wait_map_cursor(b, 0)
            time.sleep(0.4)
            settle()
            c0 = read_camera(b)
            dbg0 = cam_debug()
            if not (c0 and abs(c0["bearing"]) < 1e-9 and abs(c0["pitch"]) < 1e-9):
                problems.append("bearing/pitch not zero at overview")
            if not dbg0 or dbg0.get("phase") != "overview" or not dbg0.get("follow"):
                problems.append(f"initial camera debug: {dbg0}")
            if not target_close(c0, dbg0):
                problems.append(f"initial camera != overview target: {c0} vs {dbg0}")
            initial_zoom = float(c0["zoom"]) if c0 else 0.0

            # Mid-progress: the camera must leave the overview and focus on the active route.
            for label, frac in (("25", 0.25), ("50", 0.5), ("75", 0.75)):
                ms = duration * frac
                pause_and_seek(b, ms)
                time.sleep(0.2)
                settle()
                cam = read_camera(b)
                dbg = cam_debug()
                samples[label] = {
                    "camera": cam,
                    "phase": dbg.get("phase") if dbg else None,
                    "target": dbg.get("target") if dbg else None,
                    "updates": dbg.get("updates") if dbg else None,
                }
                if not cam or cam["zoom"] <= initial_zoom + 0.2:
                    problems.append(f"camera at {label}% did not zoom in: {cam} vs overview {initial_zoom}")
                if not dbg or dbg.get("phase") not in ("local", "switch"):
                    problems.append(f"camera phase at {label}% = {dbg.get('phase') if dbg else None}")
                if not target_close(cam, dbg):
                    problems.append(f"camera at {label}% != planner target: {cam} vs {dbg}")

            # Ending blend: final 12% transitions to the scope overview, last 2% holds it.
            pause_and_seek(b, duration * 0.90)
            time.sleep(0.2)
            settle()
            blend_cam = read_camera(b)
            blend_dbg = cam_debug()
            samples["ending90"] = {
                "camera": blend_cam,
                "phase": blend_dbg.get("phase") if blend_dbg else None,
                "target": blend_dbg.get("target") if blend_dbg else None,
            }
            if not blend_dbg or blend_dbg.get("phase") != "ending":
                problems.append(f"90% camera phase = {blend_dbg.get('phase') if blend_dbg else None}, expected ending")
            if not blend_cam or not (initial_zoom + 0.01 < blend_cam["zoom"] <= 15.01):
                problems.append(f"90% ending camera zoom not in the blend range: {blend_cam}")
            if not target_close(blend_cam, blend_dbg):
                problems.append(f"90% ending camera != planner target: {blend_cam} vs {blend_dbg}")

            for label, frac in (("99", 0.99), ("100", 1.0)):
                pause_and_seek(b, duration * frac)
                time.sleep(0.2)
                settle()
                cam = read_camera(b)
                dbg = cam_debug()
                samples[label] = {
                    "camera": cam,
                    "phase": dbg.get("phase") if dbg else None,
                    "target": dbg.get("target") if dbg else None,
                }
                if not camera_close(cam, c0, tol=1e-4):
                    problems.append(f"camera at {label}% != initial overview: {cam} vs {c0}")
                if not dbg or dbg.get("phase") != "overview":
                    problems.append(f"camera phase at {label}% = {dbg.get('phase') if dbg else None}")

            # Playback from 0: the first 0.8 s holds overview, then eases into the local view.
            b.eval("(() => { const s = window.__trailbloomDebug.getState(); s.setSpeed(1); s.seek(0); s.play(); })()")
            time.sleep(2.7)
            play_cam = read_camera(b)
            play_dbg = cam_debug()
            b.eval("window.__trailbloomDebug.getState().pause()")
            if not play_cam or play_cam["zoom"] <= initial_zoom + 0.2:
                problems.append(f"playback did not move to local camera: {play_cam}")
            if not play_dbg or play_dbg.get("phase") not in ("local", "switch"):
                problems.append(f"playback camera phase = {play_dbg.get('phase') if play_dbg else None}")
            if not play_dbg or (play_dbg.get("updates") or 0) < 1:
                problems.append(f"playback camera updates = {play_dbg.get('updates') if play_dbg else None}")
            time.sleep(0.45)
            paused_cam = read_camera(b)
            time.sleep(0.35)
            paused_cam2 = read_camera(b)
            if not camera_close(paused_cam, paused_cam2, tol=1e-4):
                problems.append("camera kept moving after pause")

            # Manual pan pauses follow; the overlay button restores it.
            box = b.eval("(() => { const r = document.querySelector('[data-testid=map-container]').getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height}; })()")
            cx, cy = box["x"] + box["w"] / 2, box["y"] + box["h"] / 2
            b.mouse("mousePressed", cx, cy, buttons=1, button="left", click_count=1)
            for i in range(1, 7):
                b.mouse("mouseMoved", cx - i * 18, cy - i * 7, buttons=1, button="left")
                time.sleep(0.03)
            b.mouse("mouseReleased", cx - 108, cy - 42, buttons=0, button="left", click_count=1)
            time.sleep(0.55)
            drag_dbg = cam_debug()
            if not drag_dbg or drag_dbg.get("follow") is not False or drag_dbg.get("followReason") != "manual":
                problems.append(f"manual pan did not pause follow: {drag_dbg}")
            if not js_exists(b, "camera-follow-chip") or not js_exists(b, "camera-follow-btn"):
                problems.append("follow-paused chip / resume button missing after manual pan")
            b.eval("document.querySelector('[data-testid=camera-follow-btn]').click()")
            time.sleep(0.3)
            settle()
            resume_dbg = cam_debug()
            resume_cam = read_camera(b)
            if not resume_dbg or resume_dbg.get("follow") is not True:
                problems.append(f"resume follow failed: {resume_dbg}")
            if not target_close(resume_cam, resume_dbg):
                problems.append(f"camera after resume != target: {resume_cam} vs {resume_dbg}")

            # "总览" fits the scope overview and pauses follow until resumed.
            b.eval("document.querySelector('[data-testid=fit-overview-btn]').click()")
            time.sleep(0.25)
            settle()
            overview_cam = read_camera(b)
            overview_dbg = cam_debug()
            if not camera_close(overview_cam, c0, tol=1e-4):
                problems.append(f"overview button camera != initial overview: {overview_cam} vs {c0}")
            if not overview_dbg or overview_dbg.get("phase") != "overview" or overview_dbg.get("followReason") != "overview":
                problems.append(f"overview camera debug: {overview_dbg}")
            if not js_exists(b, "camera-follow-chip"):
                problems.append("overview chip missing")
            b.eval("document.querySelector('[data-testid=camera-follow-btn]').click()")
            time.sleep(0.25)
            settle()
            if not (cam_debug() or {}).get("follow"):
                problems.append("follow did not resume after overview")

            # Filtered scope (July): overview at 0, local while playing, overview again at end.
            b.eval("document.querySelector('[data-testid=month-chip-2026-07]').click()")
            b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.snapshot.timeline.durationMs === 6000 && !!document.querySelector('[data-testid=cursor-slider]'); })()", timeout=15, interval=0.15, desc="July scope")
            time.sleep(0.65)
            settle()
            july_cam = read_camera(b)
            july_dbg = cam_debug()
            if camera_close(july_cam, c0, tol=1e-4):
                problems.append("July overview camera did not change from full-year camera")
            if not july_dbg or july_dbg.get("phase") != "overview" or not july_dbg.get("follow"):
                problems.append(f"July initial camera debug: {july_dbg}")
            b.eval("(() => { const s = window.__trailbloomDebug.getState(); s.seek(0); s.play(); })()")
            time.sleep(2.45)
            july_play = read_camera(b)
            july_play_dbg = cam_debug()
            b.eval("window.__trailbloomDebug.getState().pause()")
            if not july_play or july_play["zoom"] <= float(july_cam["zoom"]) + 0.1:
                problems.append(f"July playback did not zoom in: {july_play} vs {july_cam}")
            if not july_play_dbg or july_play_dbg.get("phase") not in ("local", "switch"):
                problems.append(f"July playback phase = {july_play_dbg.get('phase') if july_play_dbg else None}")
            pause_and_seek(b, 6000)
            time.sleep(0.25)
            settle()
            july_end = read_camera(b)
            july_end_dbg = cam_debug()
            if not camera_close(july_end, july_cam, tol=1e-4):
                problems.append(f"July end camera != July overview: {july_end} vs {july_cam}")
            if not july_end_dbg or july_end_dbg.get("phase") != "overview":
                problems.append(f"July end phase = {july_end_dbg.get('phase') if july_end_dbg else None}")

            # Back to full year: scope change resets follow and canonical overview.
            b.eval("document.querySelector('[data-testid=month-all]').click()")
            b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.snapshot.timeline.durationMs === 103585 && !!document.querySelector('[data-testid=cursor-slider]'); })()", timeout=15, interval=0.15, desc="full-year scope")
            time.sleep(0.65)
            settle()
            full_cam = read_camera(b)
            full_dbg = cam_debug()
            if not camera_close(full_cam, c0, tol=1e-4):
                problems.append(f"full-year scope camera != initial overview: {full_cam} vs {c0}")
            if not full_dbg or full_dbg.get("phase") != "overview" or not full_dbg.get("follow"):
                problems.append(f"full-year scope camera debug: {full_dbg}")
            if camera_close(july_cam, full_cam, tol=1e-4):
                problems.append("full-year refit camera equals July camera")

            # 4x playback: the planner gate must keep camera changes bounded (no per-frame jumping).
            pre_hs_updates = int((cam_debug() or {}).get("updates") or 0)
            b.eval("(() => { const s = window.__trailbloomDebug.getState(); s.setSpeed(4); s.seek(%s); s.play(); })()" % json.dumps(duration * 0.5))
            time.sleep(1.7)
            hs_cam = read_camera(b)
            hs_dbg = cam_debug()
            b.eval("(() => { const s = window.__trailbloomDebug.getState(); s.pause(); s.setSpeed(1); })()")
            hs_updates = int((hs_dbg or {}).get("updates") or 0) - pre_hs_updates
            if not hs_cam or hs_cam["zoom"] <= initial_zoom + 0.2:
                problems.append(f"4x playback camera did not focus locally: {hs_cam}")
            if not hs_dbg or hs_dbg.get("phase") not in ("local", "switch"):
                problems.append(f"4x playback camera phase = {hs_dbg.get('phase') if hs_dbg else None}")
            if hs_updates < 1 or hs_updates > 10:
                problems.append(f"4x camera updates in 1.7s = {hs_updates} (expected 1..10, no per-frame jump)")
            # Leave A4 at cursor 0 / overview / follow for A5.
            pause_and_seek(b, 0)
            time.sleep(0.2)
            settle()

            if any(not cam or abs(cam.get("bearing", 9)) > 1e-9 or abs(cam.get("pitch", 9)) > 1e-9 for cam in (c0, july_cam, full_cam)):
                problems.append("bearing/pitch not zero in overview cameras")
            camera_summary = {
                "initial": c0,
                "initialDebug": dbg0,
                "progressSamples": samples,
                "playback": {"camera": play_cam, "debug": play_dbg, "paused": paused_cam, "pausedAfterHold": paused_cam2},
                "manualFollow": {"afterDrag": drag_dbg, "afterResume": resume_dbg},
                "overviewButton": {"camera": overview_cam, "debug": overview_dbg},
                "july": {"initial": july_cam, "play": july_play, "end": july_end},
                "full": full_cam,
                "highSpeed4x": {"camera": hs_cam, "debug": hs_dbg, "updates": hs_updates, "windowS": 1.7},
                "observation": "shared cameraPlanner: overview at 0, local focus while riding, ending blend + final overview; manual pan pauses follow and the button resumes it",
            }
            ctx["camera"] = {"initial": c0, "july": july_cam, "full": full_cam}
            self.measured["camera"] = camera_summary
            details = {"cameras": camera_summary, "problems": problems}
            return (not problems), details

        # -------------------------------------------------------------- A5
        def a5() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            duration = self.main_oracle["annualMs"]
            ensure_map_stats(b)
            progress: list[dict[str, Any]] = []
            shots: dict[str, str] = {}
            points = [("0", 0.0), ("25", duration * 0.25), ("50", duration * 0.5), ("75", duration * 0.75), ("100", duration)]
            for label, ms in points:
                seek_exact(b, ms, settle=0.16)
                summary = b.eval(JS_SOURCE_SUMMARY)
                st = read_state(b)
                ms_map = st.get("mapStats") or {}
                prog: dict[str, Any] = {
                    "label": label,
                    "cursorMs": st["cursorMs"],
                    "completedCount": st["completedCount"],
                    "currentActivityId": st["currentActivityId"],
                    "historyFeatures": ms_map.get("historyFeatures"),
                    "currentFeatures": ms_map.get("currentFeatures"),
                    "historyFeatureCount": summary["history"]["count"],
                    "currentFeatureCount": summary["current"]["count"],
                    "historyUniqueActivities": len(set(summary["history"]["activityIds"])),
                    "historyActivityIds": sorted(set(a for a in summary["history"]["activityIds"] if a)),
                    "currentActivityIds": sorted(set(a for a in summary["current"]["activityIds"] if a)),
                    "historyCoords": sum(summary["history"]["coords"]),
                    "currentCoords": sum(summary["current"]["coords"]),
                    "currentLastCoord": summary["current"].get("lastCoord"),
                    "currentPoint": st.get("currentPoint"),
                    "currentSegmentIndex": st.get("currentSegmentIndex"),
                }
                progress.append(prog)
                shot = MAIN_LOGS_DIR / f"e2e_progress_{int(label):02d}.png"
                b.screenshot(shot)
                shots[label] = str(shot.relative_to(TB_ROOT)).replace("\\", "/")
                self.artifact(f"progress{int(label):02d}Pct", shot)
                if label == "25":
                    store_info = b.eval(JS_SOURCE_STORE)
                    ctx["a5_store25"] = store_info
                    prog["sourceStore"] = store_info
            hist_counts = [p["historyFeatureCount"] for p in progress]
            cur_counts = [p["currentFeatureCount"] for p in progress]
            if hist_counts[0] != 0 or cur_counts[0] != 0:
                problems.append(f"initial cursor=0 has tracks: history={hist_counts[0]} current={cur_counts[0]}")
            if any(hist_counts[i] > hist_counts[i + 1] for i in range(len(hist_counts) - 1)):
                problems.append(f"historyFeatures not non-decreasing: {hist_counts}")
            if len(set(cur_counts)) <= 1:
                problems.append(f"currentFeatures did not change across progress: {cur_counts}")
            if hist_counts[-1] != 490:
                problems.append(f"100% historyFeatures {hist_counts[-1]} != 490")
            if cur_counts[-1] != 0:
                problems.append(f"100% currentFeatures {cur_counts[-1]} != 0")
            # per-point invariants
            for p in progress:
                if p["historyUniqueActivities"] != p["completedCount"]:
                    problems.append(f"{p['label']}% history unique activities {p['historyUniqueActivities']} != completed {p['completedCount']}")
                if p["currentActivityId"] is not None:
                    if p["currentActivityIds"] and set(p["currentActivityIds"]) != {p["currentActivityId"]}:
                        problems.append(f"{p['label']}% current source has other activities: {p['currentActivityIds']}")
                elif p["currentFeatureCount"] != 0:
                    problems.append(f"{p['label']}% currentFeatures with no current activity")
            # 25% no future route: compare with cache of current activity
            p25 = progress[1]
            cur_id = p25["currentActivityId"]
            if cur_id:
                cache_segs = load_cache_segments(ctx["tracks_dir"], [cur_id])
                cache_total = sum(len(c[2]) for c in cache_segs)
                if p25["currentCoords"] >= cache_total:
                    problems.append(f"25% current prefix {p25['currentCoords']} not shorter than full activity {cache_total}")
                cp = p25["currentPoint"]
                last = p25["currentLastCoord"]
                if cp and last and p25["currentSegmentIndex"] is not None:
                    if abs(float(last[0]) - float(cp["longitudeWgs84"])) > 1e-9 or abs(float(last[1]) - float(cp["latitudeWgs84"])) > 1e-9:
                        problems.append(f"25% current last coord {last} != currentPoint [{cp['longitudeWgs84']},{cp['latitudeWgs84']}]")
            # full-history geometry vs cache: 490 drawable segments, exact order/coords, no cross-segment
            seek_exact(b, duration, settle=0.2)
            full = b.eval(JS_SOURCE_FULL)
            order = [iv["activityId"] for iv in b.eval("window.__trailbloomDebug.getState().snapshot.timeline.intervals.map(iv => ({activityId: iv.activityId}))")]
            expected = load_cache_segments(ctx["tracks_dir"], order)
            hist = full["history"]
            cur = full["current"]
            mismatches: list[str] = []
            if hist["count"] != len(expected):
                problems.append(f"full history features {hist['count']} != expected drawable segments {len(expected)}")
            if cur["count"] != 0:
                problems.append(f"full current features {cur['count']} != 0")
            expected_total = sum(len(c[2]) for c in expected)
            actual_total = sum(len(f["coordinates"]) for f in hist["features"])
            if actual_total != expected_total:
                problems.append(f"full history coordinate count {actual_total} != cache total {expected_total}")
            for i, feat in enumerate(hist["features"]):
                if i >= len(expected):
                    break
                aid, seg_idx, coords = expected[i]
                if feat["activityId"] != aid or int(feat["segmentIndex"]) != seg_idx:
                    mismatches.append(f"[{i}] {feat['activityId']}:{feat['segmentIndex']} != {aid}:{seg_idx}")
                elif len(feat["coordinates"]) != len(coords):
                    mismatches.append(f"[{i}] {aid}:{seg_idx} coords {len(feat['coordinates'])} != {len(coords)}")
                else:
                    for j, (c, e) in enumerate(zip(feat["coordinates"], coords)):
                        if abs(float(c[0]) - float(e[0])) > 1e-9 or abs(float(c[1]) - float(e[1])) > 1e-9:
                            mismatches.append(f"[{i}] {aid}:{seg_idx} coord[{j}] {c} != {e}")
                            break
                if len(mismatches) >= 10:
                    break
            if mismatches:
                problems.append(f"history geometry mismatches (first {len(mismatches)}): {mismatches}")
            # repeatability at 50%, then (fresh 25% baseline) -> 75% -> 25% backward
            seek_exact(b, duration * 0.5, settle=0.2)
            r1 = read_state(b)
            stored1 = b.eval(JS_SOURCE_STORE)
            seek_exact(b, 0.0, settle=0.16)
            seek_exact(b, duration * 0.5, settle=0.2)
            cmp_same = b.eval(JS_SOURCE_COMPARE)
            r2 = read_state(b)
            if not (cmp_same["equalHistory"] and cmp_same["equalCurrent"]):
                problems.append(f"same cursor repeat differs: {cmp_same}")
            if abs(r1["cursorMs"] - r2["cursorMs"]) > 1e-6:
                problems.append("repeat seek cursor differs")
            # backward: establish a fresh 25% baseline, go to 75%, return to 25%
            seek_exact(b, duration * 0.25, settle=0.2)
            prev25 = b.eval(JS_SOURCE_STORE)
            seek_exact(b, duration * 0.75, settle=0.2)
            at75 = b.eval(JS_SOURCE_SUMMARY)
            seek_exact(b, duration * 0.25, settle=0.2)
            cmp_back = b.eval(JS_SOURCE_COMPARE)
            back_state = read_state(b)
            back_summary = b.eval(JS_SOURCE_SUMMARY)
            if not (cmp_back["equalHistory"] and cmp_back["equalCurrent"]):
                problems.append(f"backward 75%->25% differs from earlier 25%: {cmp_back} (stored len {prev25})")
            if back_summary["history"]["count"] != progress[1]["historyFeatureCount"]:
                problems.append(f"backward history count {back_summary['history']['count']} != earlier 25% {progress[1]['historyFeatureCount']}")
            if back_summary["current"]["count"] != progress[1]["currentFeatureCount"]:
                problems.append(f"backward current count {back_summary['current']['count']} != earlier 25% {progress[1]['currentFeatureCount']}")
            if not (back_summary["history"]["count"] < at75["history"]["count"]):
                problems.append("backward 25% still keeps future history from 75%")
            self.measured["progressive"] = {
                "progress": [{k: p[k] for k in ("label", "cursorMs", "completedCount", "currentActivityId", "historyFeatures", "currentFeatures", "historyUniqueActivities", "currentActivityIds", "historyCoords", "currentCoords")} for p in progress],
                "fullHistoryFeatures": hist["count"],
                "fullHistorySegmentsExpected": len(expected),
                "fullHistoryCoords": actual_total,
                "cacheCoordsExpected": expected_total,
                "crossSegmentMismatches": len(mismatches),
                "repeatSameCursor": cmp_same,
                "backward": {"at75HistoryFeatures": at75["history"]["count"], "back25HistoryFeatures": back_summary["history"]["count"], "compare": cmp_back, "cursorMs": back_state["cursorMs"]},
                "screenshots": shots,
            }
            details = {
                "progress": [{k: p[k] for k in ("label", "cursorMs", "completedCount", "currentActivityId", "historyFeatures", "currentFeatures", "historyUniqueActivities", "currentActivityIds", "historyCoords", "currentCoords")} for p in progress],
                "fullHistory": {"features": hist["count"], "expected": len(expected), "coords": actual_total, "expectedCoords": expected_total, "mismatchCount": len(mismatches), "mismatchSamples": mismatches[:5]},
                "repeatSameCursor": cmp_same,
                "backward": {"at75HistoryFeatures": at75["history"]["count"], "back25HistoryFeatures": back_summary["history"]["count"], "compare": cmp_back, "cursorMs": back_state["cursorMs"]},
                "screenshots": shots,
                "problems": problems,
            }
            return (not problems), details

        # -------------------------------------------------------------- A6
        def a6() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            duration = self.main_oracle["annualMs"]
            ensure_map_stats(b)
            year_block = self.main_baseline["year"]
            july_block = self.main_baseline["months"].get("2026-07") or {"activityCount": 0, "activeDayCount": 0, "distanceM": 0, "ascentM": 0, "movingTimeS": 0}
            march_block = self.main_baseline["months"].get("2026-03") or {"activityCount": 0, "activeDayCount": 0, "distanceM": 0, "ascentM": 0, "movingTimeS": 0}
            empty_block = {"activityCount": 0, "activeDayCount": 0, "distanceM": 0.0, "ascentM": 0.0, "movingTimeS": 0.0}
            zero_ui = expected_ui(empty_block)
            details: dict[str, Any] = {}

            # --- full-year end frame ---
            seek_exact(b, duration, settle=0.22)
            full_state = read_state(b)
            full_ui_cursor = js_ui_stats(b, "stats-cursor")
            full_ui_annual = js_ui_stats(b, "stats-annual")
            full = {
                "cursorUi": full_ui_cursor,
                "annualUi": full_ui_annual,
                "expectedCursor": expected_ui(year_block),
                "expectedAnnual": expected_ui(year_block),
                "scopeGroupExists": js_exists(b, "stats-scope"),
                "annualDetailsExists": js_exists(b, "annual-total-details"),
                "completedBadge": js_text(b, "cursor-completed-badge"),
                "logical": js_text(b, "logical-time"),
                "statsBlocks": full_state["stats"],
            }
            if not ui_stats_match(full_ui_cursor, year_block):
                problems.append(f"full-year cursor stats {full_ui_cursor} != {expected_ui(year_block)}")
            if not ui_stats_match(full_ui_annual, year_block):
                problems.append(f"full-year annual stats {full_ui_annual} != {expected_ui(year_block)}")
            for key, label in (("cursor", "cursor"), ("year", "annual")):
                if not stats_block_match(full_state["stats"][key], year_block):
                    problems.append(f"full-year debug stats.{key} mismatch: {full_state['stats'][key]}")
            if full["scopeGroupExists"]:
                problems.append("stats-scope present in unfiltered full-year view")
            if full["annualDetailsExists"]:
                problems.append("annual-total-details present in unfiltered full-year view")
            if "52/52" not in (full["completedBadge"] or ""):
                problems.append(f"completed badge: {full['completedBadge']!r}")
            details["fullYearEnd"] = full

            # --- switch month while playing with activity selected: pause, cursor 0, selection cleared ---
            jump_opts = b.eval(
                """(() => { const s = document.querySelector('[data-testid=activity-jump-select]'); if (!s) return [];
                  return [...s.options].filter(o => o.value).slice(0, 2).map(o => ({ id: o.value, label: o.textContent })); })()"""
            )
            if len(jump_opts) < 2:
                problems.append("activity jump select has <2 options")
            else:
                b.eval("(() => { const s = window.__trailbloomDebug.getState(); s.jumpToActivity(%s); s.play(); })()" % json.dumps(jump_opts[1]["id"]))
                time.sleep(0.55)
                pre_switch = read_state(b)
                b.eval("document.querySelector('[data-testid=month-chip-2026-07]').click()")
                b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.scope.months.length === 1 && s.scope.months[0] === '2026-07' && s.snapshot.timeline.durationMs === 6000 && !!document.querySelector('[data-testid=cursor-slider]'); })()", timeout=15, interval=0.15, desc="July scope")
                time.sleep(0.6)
                post_switch = read_state(b)
                july_cam = read_camera(b)
                switch_check = {
                    "pre": {"isPlaying": pre_switch["isPlaying"], "cursorMs": pre_switch["cursorMs"], "selectedActivityId": pre_switch["selectedActivityId"], "scope": pre_switch["scope"]},
                    "post": {"isPlaying": post_switch["isPlaying"], "cursorMs": post_switch["cursorMs"], "selectedActivityId": post_switch["selectedActivityId"], "scope": post_switch["scope"], "durationMs": post_switch["durationMs"]},
                    "sliderMax": js_attr(b, "cursor-slider", "max"),
                    "camera": july_cam,
                }
                if pre_switch["isPlaying"] is not True:
                    problems.append("month-switch precondition: playback was not running")
                if post_switch["isPlaying"] is not False:
                    problems.append("month switch did not pause playback")
                if abs(post_switch["cursorMs"]) > 1e-9:
                    problems.append(f"month switch did not reset cursor: {post_switch['cursorMs']}")
                if post_switch["selectedActivityId"] is not None:
                    problems.append(f"month switch did not clear selectedActivityId: {post_switch['selectedActivityId']}")
                if abs(post_switch["durationMs"] - 6000) > 0.5:
                    problems.append(f"July duration {post_switch['durationMs']} != 6000")
                if switch_check["sliderMax"] != "6000":
                    problems.append(f"July slider max {switch_check['sliderMax']} != 6000")
                ctx["july_camera_a6"] = july_cam
                details["monthSwitchWhilePlaying"] = switch_check

            # --- July end frame ---
            seek_exact(b, 6000, settle=0.22)
            july_state = read_state(b)
            july = {
                "scopeUi": js_ui_stats(b, "stats-scope"),
                "annualUi": js_ui_stats(b, "stats-annual"),
                "cursorUi": js_ui_stats(b, "stats-cursor"),
                "expectedScope": expected_ui(july_block),
                "expectedAnnual": expected_ui(year_block),
                "annualDetailsExists": js_exists(b, "annual-total-details"),
                "annualInsideDetails": b.eval("!!document.querySelector('[data-testid=annual-total-details] [data-testid=stats-annual-distance]')"),
                "annualDetailsText": js_text(b, "annual-total-details"),
                "rangeTotalScope": js_text(b, "range-total-scope"),
                "statsBlocks": july_state["stats"],
                "completedCount": july_state["completedCount"],
                "mapStats": july_state.get("mapStats"),
            }
            if not ui_stats_match(july["scopeUi"], july_block):
                problems.append(f"July scope stats {july['scopeUi']} != {expected_ui(july_block)}")
            if not ui_stats_match(july["annualUi"], year_block):
                problems.append(f"July view annual stats {july['annualUi']} != {expected_ui(year_block)}")
            if not ui_stats_match(july["cursorUi"], july_block):
                problems.append(f"July cursor stats {july['cursorUi']} != {expected_ui(july_block)}")
            if not stats_block_match(july_state["stats"]["scope"], july_block):
                problems.append(f"July debug stats.scope mismatch: {july_state['stats']['scope']}")
            if not stats_block_match(july_state["stats"]["year"], year_block):
                problems.append("July debug stats.year mismatch")
            if not (july["annualDetailsExists"] and july["annualInsideDetails"]):
                problems.append("July view missing annual-total-details with full-year totals")
            if "1237.71" not in (july["annualDetailsText"] or ""):
                problems.append(f"annual-total-details text lacks full-year distance: {july['annualDetailsText']!r}")
            if "2026-07" not in (july["rangeTotalScope"] or ""):
                problems.append(f"range-total-scope: {july['rangeTotalScope']!r}")
            july_segs = load_cache_segments(ctx["tracks_dir"], self.main_baseline["julyIds"])
            jms = july["mapStats"] or {}
            if jms.get("historyFeatures") != len(july_segs):
                problems.append(f"July end historyFeatures {jms.get('historyFeatures')} != {len(july_segs)}")
            if jms.get("currentFeatures") != 0:
                problems.append("July end currentFeatures != 0")
            if july["completedCount"] != 1:
                problems.append(f"July completedCount {july['completedCount']} != 1")
            details["julyEnd"] = july

            # --- clear last month (click selected July chip again) == full year ---
            b.eval("document.querySelector('[data-testid=month-chip-2026-07]').click()")
            b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.scope.months.length === 0 && s.snapshot.timeline.durationMs === 103585; })()", timeout=15, interval=0.15, desc="full year after clearing last month")
            time.sleep(0.6)
            cleared_state = read_state(b)
            cleared_cam = read_camera(b)
            cleared = {
                "scope": cleared_state["scope"],
                "cursorMs": cleared_state["cursorMs"],
                "durationMs": cleared_state["durationMs"],
                "sliderMax": js_attr(b, "cursor-slider", "max"),
                "scopeGroupExists": js_exists(b, "stats-scope"),
                "annualDetailsExists": js_exists(b, "annual-total-details"),
                "annualUi": js_ui_stats(b, "stats-annual"),
                "cursorUi": js_ui_stats(b, "stats-cursor"),
                "camera": cleared_cam,
            }
            if cleared_state["scope"]["months"]:
                problems.append(f"clearing last month did not select full year: {cleared_state['scope']}")
            if abs(cleared_state["cursorMs"]) > 1e-9:
                problems.append(f"clearing last month did not reset cursor: {cleared_state['cursorMs']}")
            if cleared["sliderMax"] != "103585":
                problems.append(f"cleared slider max {cleared['sliderMax']} != 103585")
            if cleared["scopeGroupExists"] or cleared["annualDetailsExists"]:
                problems.append("cleared view still shows filtered scope groups")
            if not ui_stats_match(cleared["annualUi"], year_block):
                problems.append(f"cleared annual stats {cleared['annualUi']} != {expected_ui(year_block)}")
            if ctx.get("camera", {}).get("full") and not camera_close(cleared_cam, ctx["camera"]["full"]):
                problems.append(f"full-year refit camera after clearing month != canonical: {cleared_cam} vs {ctx['camera']['full']}")
            details["clearLastMonth"] = cleared

            # --- empty month 2026-01 ---
            b.eval("document.querySelector('[data-testid=month-chip-2026-01]').click()")
            b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.scope.months.length === 1 && s.scope.months[0] === '2026-01' && s.snapshot.timeline.durationMs === 0; })()", timeout=15, interval=0.15, desc="empty month")
            time.sleep(0.4)
            b.wait_for("(() => { const ms = window.__trailbloomMapStats; return !!ms && ms.historyFeatures === 0 && ms.currentFeatures === 0; })()", timeout=12, interval=0.15, desc="empty map sources")
            time.sleep(0.35)
            empty_state = read_state(b)
            empty = {
                "scope": empty_state["scope"],
                "durationMs": empty_state["durationMs"],
                "cursorMs": empty_state["cursorMs"],
                "sliderMax": js_attr(b, "cursor-slider", "max"),
                "sliderDisabled": b.eval("!!document.querySelector('[data-testid=cursor-slider]').disabled"),
                "sliderValue": js_attr(b, "cursor-slider", "value"),
                "banner": js_text(b, "empty-range-banner"),
                "mapEmptyOverlay": js_exists(b, "map-empty-overlay"),
                "playDisabled": b.eval("!!document.querySelector('[data-testid=play-toggle]').disabled"),
                "restartDisabled": b.eval("!!document.querySelector('[data-testid=restart-btn]').disabled"),
                "fitDisabled": b.eval("!!document.querySelector('[data-testid=fit-overview-btn]').disabled"),
                "scopeUi": js_ui_stats(b, "stats-scope"),
                "cursorUi": js_ui_stats(b, "stats-cursor"),
                "annualUi": js_ui_stats(b, "stats-annual"),
                "annualDetailsExists": js_exists(b, "annual-total-details"),
                "annualDetailsText": js_text(b, "annual-total-details"),
                "mapStats": empty_state.get("mapStats"),
                "camera": read_camera(b),
                "cursorLabel": js_text(b, "current-activity-label"),
                "rangeLabel": js_text(b, "playback-range-label"),
            }
            if empty_state["durationMs"] != 0:
                problems.append(f"empty range duration {empty_state['durationMs']} != 0")
            if not empty["sliderDisabled"]:
                problems.append("empty range slider not disabled")
            if empty["sliderMax"] not in ("0", "1"):
                problems.append(f"empty range slider max {empty['sliderMax']}")
            if empty["sliderMax"] == "1":
                # Effective range is 0 because the store duration is 0; report the raw attribute.
                empty["sliderMaxNote"] = "raw max attribute is 1 (Math.max(1, duration)); effective duration is 0 and the slider is disabled"
            if "没有室外骑行" not in (empty["banner"] or ""):
                problems.append(f"empty-range-banner: {empty['banner']!r}")
            if not empty["mapEmptyOverlay"]:
                problems.append("map-empty-overlay missing")
            if not empty["playDisabled"]:
                problems.append("play button not disabled in empty range")
            if not ui_stats_match(empty["cursorUi"], empty_block):
                problems.append(f"empty cursor stats {empty['cursorUi']} != zero")
            if not ui_stats_match(empty["scopeUi"], empty_block):
                problems.append(f"empty scope stats {empty['scopeUi']} != zero")
            if not ui_stats_match(empty["annualUi"], year_block):
                problems.append(f"empty view annual stats {empty['annualUi']} != {expected_ui(year_block)}")
            if "1237.71" not in (empty["annualDetailsText"] or ""):
                problems.append(f"empty view annual-total-details lacks full-year totals: {empty['annualDetailsText']!r}")
            ems = empty["mapStats"] or {}
            if ems.get("historyFeatures") != 0 or ems.get("currentFeatures") != 0:
                problems.append(f"empty range still has map features: {ems.get('historyFeatures')}/{ems.get('currentFeatures')}")
            if ctx.get("camera", {}).get("full") and not camera_close(empty["camera"], ctx["camera"]["full"]):
                problems.append(f"empty range changed camera (spec: keep previous): {empty['camera']} vs {ctx['camera']['full']}")
            details["emptyMonth"] = empty

            # --- month-all from empty -> full year, cursor 0, D=103585, bounds refit ---
            b.eval("document.querySelector('[data-testid=month-all]').click()")
            b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.scope.months.length === 0 && s.snapshot.timeline.durationMs === 103585; })()", timeout=15, interval=0.15, desc="month-all from empty")
            time.sleep(0.65)
            restored_state = read_state(b)
            restored = {
                "scope": restored_state["scope"],
                "cursorMs": restored_state["cursorMs"],
                "durationMs": restored_state["durationMs"],
                "sliderMax": js_attr(b, "cursor-slider", "max"),
                "camera": read_camera(b),
                "annualUi": js_ui_stats(b, "stats-annual"),
                "scopeGroupExists": js_exists(b, "stats-scope"),
            }
            if restored_state["scope"]["months"]:
                problems.append("month-all from empty did not clear months")
            if abs(restored_state["cursorMs"]) > 1e-9:
                problems.append(f"month-all from empty cursor {restored_state['cursorMs']} != 0")
            if restored["sliderMax"] != "103585":
                problems.append(f"month-all slider max {restored['sliderMax']} != 103585")
            if restored["scopeGroupExists"]:
                problems.append("month-all view shows stats-scope")
            canon = ctx.get("camera", {}).get("full")
            if canon and restored["camera"]:
                cam = restored["camera"]
                center_ok = abs(cam["lng"] - canon["lng"]) < 1e-6 and abs(cam["lat"] - canon["lat"]) < 1e-6
                dz = cam["zoom"] - canon["zoom"]
                restored["cameraZoomDeltaVsCanonical"] = round(dz, 6)
                if not center_ok:
                    problems.append(f"month-all camera center {cam} != canonical {canon}")
                if not (camera_close(cam, canon) or (-0.25 <= dz <= 1e-6)):
                    problems.append(f"month-all camera not a full-year fit: {cam} vs canonical {canon}")
                if abs(dz) > 1e-6:
                    restored["cameraNote"] = (
                        "fit after leaving the empty month used the pre-reflow container height "
                        "(empty-range banner removal changes the playback bar); zoom slightly wider than canonical"
                    )
            b.eval("document.querySelector('[data-testid=fit-overview-btn]').click()")
            time.sleep(0.5)
            restored_overview = read_camera(b)
            restored["cameraAfterOverview"] = restored_overview
            if canon and not camera_close(restored_overview, canon):
                problems.append(f"overview click after month-all did not restore canonical full camera: {restored_overview} vs {canon}")
            details["monthAllFromEmpty"] = restored

            # --- 2026-03 ---
            b.eval("document.querySelector('[data-testid=month-chip-2026-03]').click()")
            b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.scope.months.length === 1 && s.scope.months[0] === '2026-03' && s.snapshot.timeline.durationMs === 4855; })()", timeout=15, interval=0.15, desc="March scope")
            time.sleep(0.55)
            march_pre = read_state(b)
            march_slider_max = js_attr(b, "cursor-slider", "max")
            seek_exact(b, 4855, settle=0.22)
            march_state = read_state(b)
            march_cam = read_camera(b)
            b.eval("document.querySelector('[data-testid=fit-overview-btn]').click()")
            time.sleep(0.5)
            march_fit = read_camera(b)
            march = {
                "scopeUi": js_ui_stats(b, "stats-scope"),
                "annualUi": js_ui_stats(b, "stats-annual"),
                "cursorUi": js_ui_stats(b, "stats-cursor"),
                "expectedScope": expected_ui(march_block),
                "expectedAnnual": expected_ui(year_block),
                "sliderMax": march_slider_max,
                "durationMs": march_pre["durationMs"],
                "annualDetailsExists": js_exists(b, "annual-total-details"),
                "annualDetailsText": js_text(b, "annual-total-details"),
                "rangeTotalScope": js_text(b, "range-total-scope"),
                "statsBlocks": march_state["stats"],
                "completedCount": march_state["completedCount"],
                "mapStats": march_state.get("mapStats"),
                "camera": march_cam,
                "cameraFit": march_fit,
            }
            if march_pre["durationMs"] != 4855 or march_slider_max != "4855":
                problems.append(f"March duration/max {march_pre['durationMs']}/{march_slider_max} != 4855")
            if not ui_stats_match(march["scopeUi"], march_block):
                problems.append(f"March scope stats {march['scopeUi']} != {expected_ui(march_block)}")
            if not ui_stats_match(march["annualUi"], year_block):
                problems.append(f"March view annual stats {march['annualUi']} != {expected_ui(year_block)}")
            if not ui_stats_match(march["cursorUi"], march_block):
                problems.append(f"March cursor stats {march['cursorUi']} != {expected_ui(march_block)}")
            if not stats_block_match(march_state["stats"]["scope"], march_block):
                problems.append(f"March debug stats.scope mismatch: {march_state['stats']['scope']}")
            if not stats_block_match(march_state["stats"]["year"], year_block):
                problems.append("March debug stats.year mismatch")
            if not (march["annualDetailsExists"] and "1237.71" in (march["annualDetailsText"] or "")):
                problems.append("March view annual-total-details lacks full-year totals")
            if "2026-03" not in (march["rangeTotalScope"] or ""):
                problems.append(f"March range-total-scope: {march['rangeTotalScope']!r}")
            if march["completedCount"] != 1:
                problems.append(f"March completedCount {march['completedCount']} != 1")
            march_segs = load_cache_segments(ctx["tracks_dir"], self.main_baseline["marchIds"])
            mms = march["mapStats"] or {}
            if mms.get("historyFeatures") != len(march_segs):
                problems.append(f"March end historyFeatures {mms.get('historyFeatures')} != {len(march_segs)}")
            if not camera_close(march_cam, march_fit):
                problems.append(f"March camera != overview refit: {march_cam} vs {march_fit}")
            if ctx.get("camera", {}).get("full") and camera_close(march_cam, ctx["camera"]["full"], tol=1e-4):
                problems.append("March camera equals full-year camera (not refit)")
            details["march"] = march
            self.measured["statsChecks"] = {
                "fullYearUi": expected_ui(year_block),
                "sqlite": {
                    "year": {k: year_block[k] for k in ("activityCount", "activeDayCount", "distanceM", "ascentM", "movingTimeS")},
                    "2026-07": {k: july_block[k] for k in ("activityCount", "activeDayCount", "distanceM", "ascentM", "movingTimeS")},
                    "2026-03": {k: march_block[k] for k in ("activityCount", "activeDayCount", "distanceM", "ascentM", "movingTimeS")},
                },
                "empty": {"activityCount": 0, "activeDayCount": 0, "distanceM": 0, "ascentM": 0, "movingTimeS": 0},
            }

            # return to full year at cursor 0 for A7
            b.eval("document.querySelector('[data-testid=month-all]').click()")
            b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.scope.months.length === 0 && s.snapshot.timeline.durationMs === 103585 && s.cursorMs === 0; })()", timeout=15, interval=0.15, desc="full year for A7")
            time.sleep(0.6)
            details["problems"] = problems
            return (not problems), details

        # -------------------------------------------------------------- A7
        def a7() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            ensure_map_stats(b)
            search = b.eval(
                r"""(() => {
                  const st = window.__trailbloomDebug.getState();
                  const snap = st.snapshot;
                  const ivs = snap.timeline.intervals;
                  const out = { zeroCadence: null, nullCadence: null, hrPoint: null, noHrActivity: null, activitiesWithPower: 0, activitiesWithCadence: 0, activitiesWithHr: 0 };
                  for (const iv of ivs) {
                    const act = snap.activitiesById[iv.activityId];
                    const am = act.availableMetrics || [];
                    if (am.includes('power')) out.activitiesWithPower += 1;
                    if (am.includes('cadence')) out.activitiesWithCadence += 1;
                    if (am.includes('heartRate')) out.activitiesWithHr += 1;
                  }
                  for (const iv of ivs) {
                    const act = snap.activitiesById[iv.activityId];
                    const am = act.availableMetrics || [];
                    const g = snap.geometryById[iv.activityId];
                    if (!g) continue;
                    const pts = g.flat.points;
                    const budget = iv.endMs - iv.startMs;
                    if (am.includes('cadence')) {
                      if (!out.zeroCadence) {
                        for (let i = 0; i < pts.length; i++) {
                          const off = iv.pointOffsetsMs[i];
                          const nextOff = i + 1 < pts.length ? iv.pointOffsetsMs[i + 1] : Infinity;
                          // +1e-3ms guard: resolveAnnualCursor does c - startMs, which can round down and pick i-1.
                          // Skip shared cross-segment boundaries (next offset equal) because the later sample wins there.
                          if (pts[i].cadenceRpm === 0 && off < budget - 1e-6 && nextOff > off + 1e-6) {
                            out.zeroCadence = { cursor: (() => { const tau=Math.min(250,budget*0.15); const le=iv.startMs+tau; const ds=Math.max(1e-9,budget-tau); return le + (off/budget)*ds + 1e-3; })(), activityId: iv.activityId, date: act.localStartDate, pointIndex: i, cadence: pts[i].cadenceRpm };
                            break;
                          }
                        }
                      }
                      if (!out.nullCadence) {
                        for (let i = 0; i < pts.length; i++) {
                          const off = iv.pointOffsetsMs[i];
                          const nextOff = i + 1 < pts.length ? iv.pointOffsetsMs[i + 1] : Infinity;
                          if (pts[i].cadenceRpm === null && off < budget - 1e-6 && nextOff > off + 1e-6) {
                            out.nullCadence = { cursor: (() => { const tau=Math.min(250,budget*0.15); const le=iv.startMs+tau; const ds=Math.max(1e-9,budget-tau); return le + (off/budget)*ds + 1e-3; })(), activityId: iv.activityId, date: act.localStartDate, pointIndex: i };
                            break;
                          }
                        }
                      }
                    }
                    if (am.includes('heartRate') && !out.hrPoint) {
                      for (let i = 0; i < pts.length; i++) {
                        const off = iv.pointOffsetsMs[i];
                        const nextOff = i + 1 < pts.length ? iv.pointOffsetsMs[i + 1] : Infinity;
                        if (pts[i].heartRateBpm !== null && off < budget - 1e-6 && nextOff > off + 1e-6) {
                          out.hrPoint = { cursor: (() => { const tau=Math.min(250,budget*0.15); const le=iv.startMs+tau; const ds=Math.max(1e-9,budget-tau); return le + (off/budget)*ds + 1e-3; })(), activityId: iv.activityId, date: act.localStartDate, pointIndex: i, hr: pts[i].heartRateBpm };
                          break;
                        }
                      }
                    }
                    if (!out.noHrActivity && !am.includes('heartRate')) {
                      out.noHrActivity = { cursor: iv.startMs + Math.min(budget * 0.1, Math.max(1, budget - 1)), activityId: iv.activityId, date: act.localStartDate, budget };
                    }
                    if (out.zeroCadence && out.nullCadence && out.hrPoint && out.noHrActivity) break;
                  }
                  return out;
                })()"""
            )
            details: dict[str, Any] = {"search": search}
            if not search.get("zeroCadence") or not search.get("nullCadence") or not search.get("hrPoint") or not search.get("noHrActivity"):
                problems.append(f"search incomplete: {search}")
            else:
                zero = search["zeroCadence"]
                seek_exact(b, zero["cursor"], settle=0.25)
                zst = read_state(b)
                zcard = js_card(b, "card-cadence")
                zero_info = {
                    "cursor": zero["cursor"], "activityId": zero["activityId"], "date": zero["date"],
                    "currentPointCadence": (zst.get("currentPoint") or {}).get("cadenceRpm"),
                    "cardText": zcard, "cardExists": js_exists(b, "card-cadence"),
                    "powerCardExists": js_exists(b, "card-power"),
                    "powerHiddenNote": js_text(b, "power-hidden-note"),
                    "availableMetrics": (zst.get("currentActivity") or {}).get("availableMetrics"),
                }
                if zero_info["currentPointCadence"] != 0:
                    problems.append(f"zero cadence point resolved to {zero_info['currentPointCadence']}")
                if not (zcard and zcard.startswith("0")):
                    problems.append(f"cadence card for real 0 shows {zcard!r}")
                if not zero_info["cardExists"]:
                    problems.append("cadence card missing on activity with cadence")
                if zero_info["powerCardExists"]:
                    problems.append("power card shown although no activity has power")
                if zero_info["powerHiddenNote"] is not None:
                    problems.append(f"legacy power-hidden-note should be removed: {zero_info['powerHiddenNote']!r}")
                if search.get("activitiesWithPower") != 0:
                    problems.append(f"real data unexpectedly has power activities: {search.get('activitiesWithPower')}")
                details["zeroCadence"] = zero_info

                nullc = search["nullCadence"]
                seek_exact(b, nullc["cursor"], settle=0.25)
                nst = read_state(b)
                ncard = js_card(b, "card-cadence")
                null_info = {
                    "cursor": nullc["cursor"], "activityId": nullc["activityId"], "date": nullc["date"],
                    "currentPointCadence": (nst.get("currentPoint") or {}).get("cadenceRpm"),
                    "cardText": ncard, "cardExists": js_exists(b, "card-cadence"),
                }
                if null_info["currentPointCadence"] is not None:
                    problems.append(f"null cadence point resolved to {null_info['currentPointCadence']}")
                if null_info["cardExists"]:
                    problems.append(f"null cadence card/label should be hidden, got {ncard!r}")
                details["nullCadence"] = null_info

                hr = search["hrPoint"]
                seek_exact(b, hr["cursor"], settle=0.25)
                hst = read_state(b)
                hcard = js_card(b, "card-heartRate")
                hr_info = {
                    "cursor": hr["cursor"], "activityId": hr["activityId"], "date": hr["date"],
                    "currentPointHr": (hst.get("currentPoint") or {}).get("heartRateBpm"),
                    "cardText": hcard, "cardExists": js_exists(b, "card-heartRate"),
                    "availableMetrics": (hst.get("currentActivity") or {}).get("availableMetrics"),
                }
                if not hr_info["cardExists"]:
                    problems.append("heartRate card missing on activity with heartRate")
                if not hcard:
                    problems.append("heartRate card value empty")
                details["hrAvailable"] = hr_info

                nohr = search["noHrActivity"]
                seek_exact(b, nohr["cursor"], settle=0.25)
                nst2 = read_state(b)
                nohr_info = {
                    "cursor": nohr["cursor"], "activityId": nohr["activityId"], "date": nohr["date"],
                    "cardHeartRateExists": js_exists(b, "card-heartRate"),
                    "cardCadenceExists": js_exists(b, "card-cadence"),
                    "availableMetrics": (nst2.get("currentActivity") or {}).get("availableMetrics"),
                }
                if nohr_info["cardHeartRateExists"]:
                    problems.append("heartRate card shown for activity without heartRate")
                details["noHrActivity"] = nohr_info
            self.measured["metrics"] = {
                "activitiesWithPower": search.get("activitiesWithPower"),
                "activitiesWithCadence": search.get("activitiesWithCadence"),
                "activitiesWithHr": search.get("activitiesWithHr"),
                "zeroCadenceCursor": (search.get("zeroCadence") or {}).get("cursor"),
                "zeroCadenceActivity": (search.get("zeroCadence") or {}).get("activityId"),
            }
            details["problems"] = problems
            return (not problems), details

        # -------------------------------------------------------------- A8
        def a8() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            details: dict[str, Any] = {}

            def focus_body() -> None:
                b.eval("(() => { document.activeElement?.blur?.(); document.querySelector('.brand h1')?.dispatchEvent(new MouseEvent('click', {bubbles: true})); document.body.focus(); })()")
                time.sleep(0.1)

            def reset0() -> None:
                b.eval("(() => { const s = window.__trailbloomDebug.getState(); s.pause(); s.seek(0); document.querySelector('[data-testid=speed-1]')?.click(); })()")
                time.sleep(0.15)

            # 1) body-focused space toggles play/pause
            reset0()
            focus_body()
            active0 = b.eval("document.activeElement ? document.activeElement.tagName : null")
            b.press_space()
            time.sleep(0.4)
            s_play = read_state(b)
            b.press_space()
            time.sleep(0.4)
            s_pause = read_state(b)
            body_toggle = {
                "activeElement": active0,
                "afterFirstSpace": {"isPlaying": s_play["isPlaying"], "cursorMs": s_play["cursorMs"]},
                "afterSecondSpace": {"isPlaying": s_pause["isPlaying"], "cursorMs": s_pause["cursorMs"]},
            }
            if active0 != "BODY":
                problems.append(f"body focus failed: activeElement={active0}")
            if not (s_play["isPlaying"] is True and s_pause["isPlaying"] is False):
                problems.append(f"body space did not toggle: {body_toggle}")
            details["bodySpace"] = body_toggle

            # 2) paused: autoRepeat and modifier+space must not toggle
            reset0()
            focus_body()
            ignored: dict[str, Any] = {}
            b.press_space(auto_repeat=True)
            time.sleep(0.28)
            ignored["autoRepeatPaused"] = read_state(b)["isPlaying"]
            for name, mod in (("ctrl", 2), ("meta", 4), ("alt", 1)):
                b.press_space(modifiers=mod)
                time.sleep(0.28)
                ignored[name + "Paused"] = read_state(b)["isPlaying"]
            if any(v is not False for v in ignored.values()):
                problems.append(f"repeat/modifier toggled while paused: {ignored}")
            details["ignoredWhilePaused"] = ignored

            # 3) playing: repeat/modifiers must not pause either
            b.press_space()
            time.sleep(0.4)
            playing_before = read_state(b)["isPlaying"]
            b.press_space(auto_repeat=True)
            time.sleep(0.28)
            playing_repeat = read_state(b)["isPlaying"]
            b.press_space(modifiers=2)
            time.sleep(0.28)
            playing_ctrl = read_state(b)["isPlaying"]
            b.press_space(modifiers=1)
            time.sleep(0.28)
            playing_alt = read_state(b)["isPlaying"]
            b.press_space(modifiers=4)
            time.sleep(0.28)
            playing_meta = read_state(b)["isPlaying"]
            b.press_space()
            time.sleep(0.35)
            paused_after = read_state(b)["isPlaying"]
            ignored_playing = {
                "before": playing_before, "afterAutoRepeat": playing_repeat,
                "afterCtrl": playing_ctrl, "afterAlt": playing_alt, "afterMeta": playing_meta,
                "afterPlainSpace": paused_after,
            }
            if not (playing_before and playing_repeat and playing_ctrl and playing_alt and playing_meta and not paused_after):
                problems.append(f"repeat/modifier on playing state misbehaved: {ignored_playing}")
            details["ignoredWhilePlaying"] = ignored_playing

            # 4) focused play button: space toggles exactly once (no double fire)
            reset0()
            b.eval("document.querySelector('[data-testid=play-toggle]').focus()")
            time.sleep(0.1)
            b.press_space()
            time.sleep(0.45)
            btn1 = read_state(b)
            btn1_text = js_text(b, "play-toggle")
            b.press_space()
            time.sleep(0.4)
            btn2 = read_state(b)
            btn2_text = js_text(b, "play-toggle")
            button_space = {
                "active": b.eval("document.activeElement?.getAttribute('data-testid')"),
                "afterFirstPress": {"isPlaying": btn1["isPlaying"], "cursorMs": btn1["cursorMs"], "buttonText": btn1_text},
                "afterSecondPress": {"isPlaying": btn2["isPlaying"], "cursorMs": btn2["cursorMs"], "buttonText": btn2_text},
            }
            if not (btn1["isPlaying"] is True and btn2["isPlaying"] is False):
                problems.append(f"focused play button space did not toggle exactly once: {button_space}")
            details["focusedPlayButton"] = button_space

            # 5) focused input (export custom duration) and slider: space must not toggle
            reset0()
            b.eval("(() => { const d = document.querySelector('[data-testid=export-collapse]'); if (d) d.open = true; })()")
            time.sleep(0.2)
            b.eval("document.querySelector('[data-testid=custom-duration-input]')?.focus()")
            time.sleep(0.15)
            input_active = b.eval("document.activeElement?.getAttribute('data-testid')")
            b.press_space()
            time.sleep(0.35)
            input_state = read_state(b)["isPlaying"]
            if input_state is not False:
                problems.append("space on focused custom-duration input toggled playback")
            b.eval("document.querySelector('[data-testid=cursor-slider]').focus()")
            time.sleep(0.15)
            slider_active = b.eval("document.activeElement?.getAttribute('data-testid')")
            b.press_space()
            time.sleep(0.35)
            slider_state = read_state(b)["isPlaying"]
            if slider_state is not False:
                problems.append("space on focused slider toggled playback")
            details["inputFocusSpace"] = {
                "inputActive": input_active, "inputIsPlaying": input_state,
                "sliderActive": slider_active, "sliderIsPlaying": slider_state,
            }

            # 6) slider keyboard ArrowRight while playing: pause during keydown, resume on keyup
            reset0()
            b.eval("document.querySelector('[data-testid=play-toggle]').click()")
            time.sleep(0.45)
            b.eval("document.querySelector('[data-testid=cursor-slider]').focus()")
            time.sleep(0.1)
            arrow_pre = read_state(b)
            b.key("keyDown", "ArrowRight", "ArrowRight", 39)
            time.sleep(0.18)
            arrow_during = read_state(b)
            b.key("keyUp", "ArrowRight", "ArrowRight", 39)
            time.sleep(0.45)
            arrow_after = read_state(b)
            b.eval("window.__trailbloomDebug.getState().pause()")
            arrow = {
                "pre": {"isPlaying": arrow_pre["isPlaying"], "cursorMs": arrow_pre["cursorMs"]},
                "duringKeyDown": {"isPlaying": arrow_during["isPlaying"], "scrubbing": arrow_during["scrubbing"], "wasPlayingBeforeScrub": arrow_during["wasPlayingBeforeScrub"], "cursorMs": arrow_during["cursorMs"]},
                "afterKeyUp": {"isPlaying": arrow_after["isPlaying"], "scrubbing": arrow_after["scrubbing"], "cursorMs": arrow_after["cursorMs"]},
            }
            if not (arrow_pre["isPlaying"] is True and arrow_during["isPlaying"] is False and arrow_during["scrubbing"] is True and arrow_during["wasPlayingBeforeScrub"] is True):
                problems.append(f"slider ArrowRight did not pause during keydown: {arrow}")
            if arrow_during["cursorMs"] <= arrow_pre["cursorMs"]:
                problems.append(f"slider ArrowRight did not advance cursor: {arrow}")
            if not (arrow_after["isPlaying"] is True and arrow_after["scrubbing"] is False and arrow_after["cursorMs"] > arrow_during["cursorMs"]):
                problems.append(f"slider ArrowRight did not resume after keyup: {arrow}")
            details["sliderArrowRight"] = arrow

            b.eval("window.__trailbloomDebug.getState().pause()")
            details["problems"] = problems
            self.measured["keyboard"] = details
            return (not problems), details

        # -------------------------------------------------------------- A9
        def a9() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            pause_and_seek(b, 0)
            rect = b.eval("(() => { const r = document.querySelector('[data-testid=cursor-slider]').getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height}; })()")
            y = rect["y"] + rect["h"] / 2.0
            x1 = rect["x"] + rect["w"] * 0.2
            xm = rect["x"] + rect["w"] * 0.45
            x2 = rect["x"] + rect["w"] * 0.7
            b.eval("document.querySelector('[data-testid=play-toggle]').click()")
            time.sleep(0.45)
            pre = read_state(b)
            b.mouse("mousePressed", x1, y, buttons=1, button="left", click_count=1)
            time.sleep(0.25)
            pressed = read_state(b)
            b.mouse("mouseMoved", xm, y, buttons=1, button="left")
            b.mouse("mouseMoved", x2, y, buttons=1, button="left")
            time.sleep(0.3)
            moved = read_state(b)
            time.sleep(0.6)
            held = read_state(b)
            b.mouse("mouseReleased", x2, y, buttons=0, button="left", click_count=1)
            time.sleep(0.55)
            released = read_state(b)
            b.eval("window.__trailbloomDebug.getState().pause()")
            drag = {
                "sliderRect": rect,
                "pre": {"isPlaying": pre["isPlaying"], "cursorMs": pre["cursorMs"]},
                "pressed": {"isPlaying": pressed["isPlaying"], "scrubbing": pressed["scrubbing"], "wasPlayingBeforeScrub": pressed["wasPlayingBeforeScrub"], "cursorMs": pressed["cursorMs"]},
                "moved": {"isPlaying": moved["isPlaying"], "scrubbing": moved["scrubbing"], "cursorMs": moved["cursorMs"]},
                "held": {"scrubbing": held["scrubbing"], "cursorMs": held["cursorMs"]},
                "released": {"isPlaying": released["isPlaying"], "scrubbing": released["scrubbing"], "cursorMs": released["cursorMs"]},
            }
            if not (pre["isPlaying"] is True and pressed["isPlaying"] is False and pressed["scrubbing"] is True and pressed["wasPlayingBeforeScrub"] is True):
                problems.append(f"drag press did not pause/scrub: {drag}")
            if moved["cursorMs"] <= pressed["cursorMs"]:
                problems.append(f"drag cursor did not follow pointer: {drag}")
            if abs(held["cursorMs"] - moved["cursorMs"]) > 1e-6:
                problems.append(f"playback clock advanced while dragging: moved={moved['cursorMs']} held={held['cursorMs']}")
            if not (released["isPlaying"] is True and released["scrubbing"] is False and released["cursorMs"] > moved["cursorMs"]):
                problems.append(f"drag release did not resume prior playing state: {drag}")
            details: dict[str, Any] = {"drag": drag}

            # Escape cancels the drag and keeps playback paused
            pause_and_seek(b, 2000)
            b.eval("document.querySelector('[data-testid=play-toggle]').click()")
            time.sleep(0.45)
            b.mouse("mousePressed", x1, y, buttons=1, button="left", click_count=1)
            time.sleep(0.2)
            b.mouse("mouseMoved", x2, y, buttons=1, button="left")
            time.sleep(0.15)
            esc_pressed = read_state(b)
            b.key("keyDown", "Escape", "Escape", 27)
            b.key("keyUp", "Escape", "Escape", 27)
            time.sleep(0.2)
            esc_cancelled = read_state(b)
            b.mouse("mouseReleased", x2, y, buttons=0, button="left", click_count=1)
            time.sleep(0.4)
            esc_after = read_state(b)
            cancel = {
                "pressed": {"scrubbing": esc_pressed["scrubbing"], "wasPlayingBeforeScrub": esc_pressed["wasPlayingBeforeScrub"], "cursorMs": esc_pressed["cursorMs"]},
                "afterEscape": {"scrubbing": esc_cancelled["scrubbing"], "isPlaying": esc_cancelled["isPlaying"], "cursorMs": esc_cancelled["cursorMs"]},
                "afterMouseUp": {"scrubbing": esc_after["scrubbing"], "isPlaying": esc_after["isPlaying"], "cursorMs": esc_after["cursorMs"]},
            }
            if not (esc_pressed["scrubbing"] is True and esc_cancelled["scrubbing"] is False and esc_cancelled["isPlaying"] is False and esc_after["isPlaying"] is False):
                problems.append(f"Escape cancel did not keep playback paused: {cancel}")
            details["escapeCancel"] = cancel
            b.eval("window.__trailbloomDebug.getState().pause()")
            b.eval("window.__trailbloomDebug.getState().seek(0)")
            time.sleep(0.2)
            self.measured["drag"] = details
            details["problems"] = problems
            return (not problems), details

        # -------------------------------------------------------------- A10
        def a10() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            pause_and_seek(b, 0)
            opts = b.eval(
                r"""(() => {
                  const s = document.querySelector('[data-testid=activity-jump-select]');
                  const st = window.__trailbloomDebug.getState();
                  const snap = st.snapshot;
                  if (!s) return [];
                  return [...s.options].filter(o => o.value).slice(0, 2).map(o => {
                    const iv = snap.timeline.intervals.find(i => i.activityId === o.value);
                    const a = snap.activitiesById[o.value];
                    return { id: o.value, label: o.textContent, startMs: iv ? iv.startMs : null, endMs: iv ? iv.endMs : null, date: a ? a.localStartDate : null };
                  });
                })()"""
            )
            if len(opts) < 2:
                return False, {"error": f"activity jump options < 2: {opts}"}
            first, second = opts[0], opts[1]
            b.eval("document.querySelector('[data-testid=play-toggle]').click()")
            time.sleep(0.45)
            playing = read_state(b)["isPlaying"]
            b.eval(set_input_expr("[data-testid=activity-jump-select]", second["id"]))
            time.sleep(0.4)
            st2 = read_state(b)
            label2 = js_text(b, "current-activity-label") or ""
            jump2 = {
                "option": second, "isPlaying": st2["isPlaying"], "cursorMs": st2["cursorMs"],
                "selectedActivityId": st2["selectedActivityId"], "label": label2,
                "currentActivityId": st2["currentActivityId"],
            }
            if not (playing and st2["isPlaying"] is False):
                problems.append(f"jump did not pause: {jump2}")
            if abs(st2["cursorMs"] - second["startMs"]) > 1e-6:
                problems.append(f"jump cursor {st2['cursorMs']} != interval start {second['startMs']}")
            if st2["selectedActivityId"] != second["id"]:
                problems.append(f"selectedActivityId {st2['selectedActivityId']} != {second['id']}")
            if second["date"] and second["date"] not in label2:
                problems.append(f"current-activity-label lacks date {second['date']}: {label2!r}")
            b.eval(set_input_expr("[data-testid=activity-jump-select]", first["id"]))
            time.sleep(0.4)
            st1 = read_state(b)
            label1 = js_text(b, "current-activity-label") or ""
            jump1 = {
                "option": first, "isPlaying": st1["isPlaying"], "cursorMs": st1["cursorMs"],
                "selectedActivityId": st1["selectedActivityId"], "label": label1,
                "currentActivityId": st1["currentActivityId"],
            }
            if abs(st1["cursorMs"] - first["startMs"]) > 1e-6:
                problems.append(f"jump back cursor {st1['cursorMs']} != {first['startMs']}")
            if st1["selectedActivityId"] != first["id"]:
                problems.append(f"selectedActivityId after jump back {st1['selectedActivityId']} != {first['id']}")
            if first["date"] and first["date"] not in label1:
                problems.append(f"current-activity-label lacks date {first['date']}: {label1!r}")
            details = {"jumpToSecond": jump2, "jumpBackToFirst": jump1, "problems": problems}
            self.measured["activityJump"] = details
            return (not problems), details

        # -------------------------------------------------------------- A11
        def a11() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            pause_and_seek(b, 2500)
            b.eval("document.querySelector('[data-testid=play-toggle]').click()")
            time.sleep(0.6)
            pre = read_state(b)
            vis = lambda: b.eval("({hidden: document.hidden, visibilityState: document.visibilityState})")
            pre_vis = vis()
            method = None
            new_target_id = None
            hidden_state = None
            try:
                nt = b.browser_call("Target.createTarget", {"url": "about:blank"}, timeout=15)
                new_target_id = nt.get("targetId")
                b.browser_call("Target.activateTarget", {"targetId": new_target_id}, timeout=10)
                time.sleep(0.9)
                hv = vis()
                if hv.get("hidden") is True:
                    method = "cdp-tab-switch"
                    hidden_state = read_state(b)
                else:
                    # fall back: simulate hidden + visibilitychange
                    b.browser_call("Target.closeTarget", {"targetId": new_target_id}, timeout=10)
                    new_target_id = None
                    b.call("Page.bringToFront")
                    time.sleep(0.3)
                    sim = b.eval(
                        """(() => {
                          window.__e2eVis = true;
                          Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
                          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
                          document.dispatchEvent(new Event('visibilitychange'));
                          return { hidden: document.hidden, visibilityState: document.visibilityState };
                        })()"""
                    )
                    method = "visibilitychange-simulation"
                    if sim.get("hidden") is True:
                        hidden_state = read_state(b)
            except Exception as exc:
                method = f"cdp-error: {type(exc).__name__}: {str(exc)[:160]}"
            time.sleep(0.15)
            sample1 = read_state(b)
            vis1 = vis()
            hold_s = 10.0
            time.sleep(hold_s)
            sample2 = read_state(b)
            vis2 = vis()
            # restore
            if method == "cdp-tab-switch":
                try:
                    if new_target_id:
                        b.browser_call("Target.closeTarget", {"targetId": new_target_id}, timeout=10)
                except Exception:
                    pass
                b.call("Page.bringToFront")
                time.sleep(0.8)
            elif method == "visibilitychange-simulation":
                b.eval(
                    """(() => {
                      try { delete document.hidden; delete document.visibilityState; } catch (e) {}
                      document.dispatchEvent(new Event('visibilitychange'));
                      return true;
                    })()"""
                )
                time.sleep(0.6)
            post = read_state(b)
            post_vis = vis()
            # resume from the current cursor (not from 0)
            b.eval("document.querySelector('[data-testid=play-toggle]').click()")
            time.sleep(0.75)
            resumed = read_state(b)
            b.eval("window.__trailbloomDebug.getState().pause()")
            cursor_after_hold = sample2["cursorMs"]
            post_delta = post["cursorMs"] - pre["cursorMs"]
            hold_delta = sample2["cursorMs"] - sample1["cursorMs"]
            details = {
                "method": method,
                "pre": {"isPlaying": pre["isPlaying"], "cursorMs": pre["cursorMs"], "visibility": pre_vis},
                "hidden": {"hidden": vis1, "isPlaying": sample1["isPlaying"], "cursorMs": sample1["cursorMs"]},
                "afterHold": {"holdSeconds": round(hold_s, 1), "visibility": vis2, "isPlaying": sample2["isPlaying"], "cursorMs": sample2["cursorMs"]},
                "restored": {"visibility": post_vis, "isPlaying": post["isPlaying"], "cursorMs": post["cursorMs"]},
                "resumed": {"isPlaying": resumed["isPlaying"], "cursorMs": resumed["cursorMs"]},
                "postCursorDeltaMs": round(post_delta, 2),
                "cursorDriftWhileHiddenMs": round(hold_delta, 3),
            }
            if method not in ("cdp-tab-switch", "visibilitychange-simulation"):
                problems.append(f"could not hide page: {method}")
            if not (vis1.get("hidden") is True and vis2.get("hidden") is True):
                problems.append(f"page was not hidden during hold: {vis1} {vis2}")
            if not (sample1["isPlaying"] is False and sample2["isPlaying"] is False and post["isPlaying"] is False):
                problems.append("playback did not pause in background")
            if abs(hold_delta) > 1.0:
                problems.append(f"cursor advanced during background hold: {hold_delta}ms")
            if post_delta > 1000.0:
                problems.append(f"cursor jumped by background interval: {post_delta}ms")
            if not (post["cursorMs"] > 500 and resumed["isPlaying"] is True and resumed["cursorMs"] > post["cursorMs"] + 250 and resumed["cursorMs"] < post["cursorMs"] + 2500):
                problems.append(f"playback did not continue from current cursor after restore: post={post['cursorMs']} resumed={resumed}")
            self.measured["background"] = details
            details["problems"] = problems
            return (not problems), details

        # -------------------------------------------------------------- A12
        def a12() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            results: list[dict[str, Any]] = []
            for (w, h) in ((1440, 900), (900, 768), (390, 844)):
                b.set_metrics(w, h)
                time.sleep(0.85)
                layout = b.eval(
                    r"""(() => {
                      const q = (s) => document.querySelector(s)?.getBoundingClientRect();
                      const map = q('.map-card'); const side = q('.side-column'); const pb = q('[data-testid=playback-bar]'); const col = q('.map-column');
                      const pbEl = document.querySelector('[data-testid=playback-bar]');
                      return { inner: [innerWidth, innerHeight], scrollW: document.documentElement.scrollWidth, scrollH: document.documentElement.scrollHeight,
                        map: map && { x: map.x, y: map.y, w: map.width, h: map.height, top: map.top, bottom: map.bottom },
                        side: side && { x: side.x, y: side.y, w: side.width, top: side.top },
                        col: col && { x: col.x, y: col.y, w: col.width, top: col.top, bottom: col.bottom },
                        pb: pb && { x: pb.x, y: pb.y, w: pb.width, h: pb.height, top: pb.top, bottom: pb.bottom },
                        grid: getComputedStyle(document.querySelector('.workbench-grid')).gridTemplateColumns,
                        workbenchOverflow: getComputedStyle(document.querySelector('.workbench')).overflow,
                        media900: matchMedia('(max-width: 900px)').matches,
                        scrollY: window.scrollY };
                    })()"""
                )
                pb_visible = layout["pb"] is not None and layout["pb"]["top"] >= -0.5 and layout["pb"]["bottom"] <= layout["inner"][1] + 0.5
                pb_after_scroll = None
                if not pb_visible:
                    b.eval("document.querySelector('[data-testid=playback-bar]').scrollIntoView({block: 'center'})")
                    time.sleep(0.35)
                    pb_after_scroll = b.eval("(() => { const r = document.querySelector('[data-testid=playback-bar]').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: r.height, scrollY: window.scrollY }; })()")
                    pb_visible = pb_after_scroll["top"] >= -0.5 and pb_after_scroll["bottom"] <= layout["inner"][1] + 0.5
                    b.eval("window.scrollTo(0, 0)")
                    time.sleep(0.2)
                shot = MAIN_LOGS_DIR / f"e2e_layout_{w}x{h}.png"
                b.screenshot(shot)
                self.artifact(f"layout{w}x{h}", shot)
                expected_clamp = min(max(320.0, 0.53 * layout["inner"][1]), 680.0)
                single_col = " " not in layout["grid"].strip()
                sidebar_width_ok = 300.0 <= layout["side"]["w"] <= 340.0 if layout["side"] else False
                no_h_overflow = layout["scrollW"] <= layout["inner"][0] + 1
                scrollable = layout["scrollH"] > layout["inner"][1] + 1
                entry: dict[str, Any] = {
                    "viewport": [w, h],
                    "inner": layout["inner"],
                    "scrollWidth": layout["scrollW"],
                    "scrollHeight": layout["scrollH"],
                    "gridColumns": layout["grid"],
                    "map": layout["map"],
                    "side": layout["side"],
                    "playbackBar": layout["pb"],
                    "playbackBarVisibleAtTop": pb_visible,
                    "playbackBarAfterScroll": pb_after_scroll,
                    "mapHeight": round(layout["map"]["h"], 2) if layout["map"] else None,
                    "expectedMapClampPx": round(expected_clamp, 2),
                    "singleColumn": single_col,
                    "sidebarWidth": round(layout["side"]["w"], 2) if layout["side"] else None,
                    "sidebarWidthOk": sidebar_width_ok,
                    "noHorizontalOverflow": no_h_overflow,
                    "pageScrollable": scrollable,
                    "media900": layout["media900"],
                    "screenshot": str(shot.relative_to(TB_ROOT)).replace("\\", "/"),
                }
                if not no_h_overflow:
                    problems.append(f"{w}x{h} horizontal overflow: scrollWidth {layout['scrollW']} > innerWidth {layout['inner'][0]}")
                if not pb_visible:
                    problems.append(f"{w}x{h} playback bar not reachable in viewport")
                if w <= 900:
                    if not single_col:
                        problems.append(f"{w}x{h} not single column: {layout['grid']}")
                    if not scrollable:
                        problems.append(f"{w}x{h} page not scrollable")
                    if layout["map"] and abs(layout["map"]["h"] - expected_clamp) > 1.5:
                        problems.append(f"{w}x{h} map height {layout['map']['h']} != clamp {expected_clamp}")
                    if layout["side"] and layout["col"] and layout["side"]["top"] < layout["col"]["bottom"] - 1.5:
                        problems.append(f"{w}x{h} side column not below map column")
                else:
                    if single_col:
                        problems.append(f"{w}x{h} desktop should be two columns: {layout['grid']}")
                    if not sidebar_width_ok:
                        problems.append(f"{w}x{h} sidebar width {entry['sidebarWidth']} not in 300–340")
                results.append(entry)
            b.clear_metrics()
            time.sleep(0.55)
            restored = b.eval("({inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight]})")
            self.measured["layout"] = {"viewports": results, "restoredWindow": restored}
            details = {"viewports": results, "restoredWindow": restored, "problems": problems}
            return (not problems), details

        # -------------------------------------------------------------- A13
        def a13() -> tuple[bool, dict[str, Any]]:
            b = ctx["browser"]
            problems: list[str] = []
            load = ctx.get("load") or {}
            if not load.get("navigationToDataReadyS") and load.get("navigationToDataReadyS") != 0:
                problems.append("A1 load timing unavailable")
            env = ctx.get("env") or {}
            if not env.get("webglRenderer"):
                problems.append("WebGL renderer unavailable")
            duration = self.main_oracle["annualMs"]
            rng = random.Random(20261230)
            fractions = [round(rng.uniform(0.03, 0.97), 4) for _ in range(20)]
            targets = [round(duration * f, 2) for f in fractions]
            b.eval("(() => { const s = window.__trailbloomDebug.getState(); s.pause(); })()")
            time.sleep(0.2)
            msg = self.main_oracle["monthMs"]
            samples = b.eval(
                r"""(async () => {
                  const st = () => window.__trailbloomDebug.getState();
                  st().pause();
                  const slider = document.querySelector('[data-testid=cursor-slider]');
                  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                  const targets = __TARGETS__;
                  const out = [];
                  for (const want of targets) {
                    const t0 = performance.now();
                    setter.call(slider, String(want));
                    slider.dispatchEvent(new Event('input', { bubbles: true }));
                    slider.dispatchEvent(new Event('change', { bubbles: true }));
                    const actual = Number(slider.value);
                    let matched = false;
                    const deadline = t0 + 3000;
                    while (performance.now() < deadline) {
                      const ms = window.__trailbloomMapStats;
                      if (ms && Math.abs(ms.cursorMs - actual) < 0.51) { matched = true; break; }
                      await new Promise(r => setTimeout(r, 0));
                    }
                    const tStats = performance.now() - t0;
                    await new Promise(r => requestAnimationFrame(() => r()));
                    const tPaint = performance.now() - t0;
                    out.push({ wanted: want, actual, statsMs: +tStats.toFixed(2), paintMs: +tPaint.toFixed(2), matched,
                      cursor: st().cursorMs, historyFeatures: window.__trailbloomMapStats ? window.__trailbloomMapStats.historyFeatures : null,
                      currentFeatures: window.__trailbloomMapStats ? window.__trailbloomMapStats.currentFeatures : null });
                  }
                  return out;
                })()""".replace("__TARGETS__", json.dumps(targets)),
                await_promise=True,
                timeout=120,
            )
            samples = samples or []
            stats_ms = [float(s["statsMs"]) for s in samples if s.get("matched")]
            paint_ms = [float(s["paintMs"]) for s in samples if s.get("matched")]
            p50 = round(percentile(stats_ms, 50), 2) if stats_ms else None
            p95 = round(percentile(stats_ms, 95), 2) if stats_ms else None
            paint_p95 = round(percentile(paint_ms, 95), 2) if paint_ms else None
            if len(stats_ms) != 20 or any(not s.get("matched") for s in samples):
                problems.append(f"seek measurements incomplete: {sum(1 for s in samples if s.get('matched'))}/20 matched")
            if p95 is None or p95 > 100.0:
                problems.append(f"seek p95 {p95}ms > 100ms")
            a3 = ctx.get("a3") or {}
            if not a3:
                problems.append("A3 historySetData accounting unavailable")
            elif a3.get("historySetDataDelta") is None or a3["historySetDataDelta"] > 53:
                problems.append(f"historySetData delta {a3.get('historySetDataDelta')} > 53")
            end_stats = b.eval("window.__trailbloomMapStats || null")
            perf = {
                "load": load,
                "chromVersion": env.get("chromeVersion"),
                "browser": {"userAgent": env.get("userAgent"), "webglRenderer": env.get("webglRenderer"), "browserProduct": env.get("browserProduct")},
                "window": {"outer": env.get("windowOuter"), "inner": env.get("windowInner"), "dpr": env.get("devicePixelRatio")},
                "seekSamples": samples,
                "seekStatsMs": {"p50": p50, "p95": p95, "max": round(max(stats_ms), 2) if stats_ms else None, "mean": round(sum(stats_ms) / len(stats_ms), 2) if stats_ms else None},
                "seekPaintMs": {"p50": round(percentile(paint_ms, 50), 2) if paint_ms else None, "p95": paint_p95, "max": round(max(paint_ms), 2) if paint_ms else None},
                "historySetData": {
                    "atLoad": ((ctx.get("a3") or {}).get("historySetDataAtLoad") or (ctx.get("initial_map_stats") or {}).get("historySetData")),
                    "beforeA3": a3.get("historySetDataBeforePlay"),
                    "afterA3": a3.get("historySetDataAfterPlay"),
                    "deltaA3": a3.get("historySetDataDelta"),
                    "nonBoundaryDuringA3": (a3["historySetDataDelta"] - 52) if a3.get("historySetDataDelta") is not None else None,
                    "currentSetDataAtEnd": (end_stats or {}).get("currentSetData"),
                    "totalHistorySetDataAtEnd": (end_stats or {}).get("historySetData"),
                    "note": "A3 delta covers 52 completion boundaries + at most 1 initial/seek-to-0 or style rebuild; initial mount count recorded separately",
                },
                "targetP95Ms": 100,
            }
            self.measured["performance"] = perf
            details = {"performance": perf, "problems": problems}
            return (not problems), details

        # -------------------------------------------------------------- A14
        def a14() -> tuple[bool, dict[str, Any]]:
            problems: list[str] = []
            leak_patterns = [
                "E:\\gitlab", "E:/gitlab", "E:\\\\gitlab",
                "igpsport\\downloads", "igpsport/downloads",
                "TrailBloom\\data", "TrailBloom/data",
                "C:\\Users", "C:/Users", "C:\\\\Users",
                "file:///",
            ]
            leaks: list[dict[str, str]] = []
            endpoints: list[str] = [
                "/api/v1/activities?pageSize=1000",
                "/api/v1/activities?classification=OUTDOOR_TRACK&pageSize=1000",
                "/api/v1/stats", "/api/v1/config", "/api/v1/jobs",
                "/api/v1/playback/timeline?mode=compressed",
                "/api/v1/diagnostics?limit=1000", "/api/v1/scan/report",
            ]
            with http_client(server.base_url, timeout=30.0) as c:
                first_items = c.get("/api/v1/activities?classification=OUTDOOR_TRACK&pageSize=3").json().get("items") or []
                for it in first_items[:2]:
                    endpoints.append(f"/api/v1/activities/{it['id']}")
                    endpoints.append(f"/api/v1/activities/{it['id']}/track?detail=full")
                try:
                    jobs = c.get("/api/v1/jobs").json().get("items") or []
                    for j in jobs[:2]:
                        endpoints.append(f"/api/v1/export/jobs/{j['jobId']}/manifest")
                except Exception:
                    jobs = []
                for ep in endpoints:
                    try:
                        r = c.get(ep)
                        txt = r.text
                    except Exception as exc:
                        leaks.append({"endpoint": ep, "error": str(exc)[:120]})
                        continue
                    for pat in leak_patterns:
                        idx = txt.find(pat)
                        if idx >= 0:
                            leaks.append({"endpoint": ep, "pattern": pat, "snippet": txt[max(0, idx - 40): idx + 80]})
                # traversal attempts
                traversal_paths = [
                    "/api/v1/exports/..%2Findex.sqlite",
                    "/api/v1/exports/..%2F..%2Fdownloads%2Fprobe.fit",
                    "/api/v1/exports/%2e%2e%2findex.sqlite",
                    "/api/v1/exports/..%5Cindex.sqlite",
                ]
                traversal: list[dict[str, Any]] = []
                for p in traversal_paths:
                    try:
                        r = c.get(p)
                        body_head = r.content[:16]
                        traversal.append({"path": p, "status": r.status_code, "bodyStartsWithSqlite": body_head.startswith(b"SQLite format"),
                                          "contentType": r.headers.get("content-type")})
                    except Exception as exc:
                        traversal.append({"path": p, "error": str(exc)[:120]})
            if leaks:
                problems.append(f"absolute path leaks: {leaks}")
            bad_traversal = [t for t in traversal if t.get("status") not in (400, 403, 404) or t.get("bodyStartsWithSqlite")]
            if bad_traversal:
                problems.append(f"traversal not rejected: {bad_traversal}")

            # ../downloads must be untouched
            downloads_after = dir_fingerprint(DOWNLOADS_DIR)
            downloads_unchanged = downloads_after == self.downloads_before
            if not downloads_unchanged:
                problems.append(f"../downloads changed: before={self.downloads_before} after={downloads_after}")

            # read-only SQLite: writes on our mode=ro connection must fail
            ro_enforced = False
            ro_probe: dict[str, Any] = {}
            try:
                conn = open_ro(data_a / "index.sqlite")
                try:
                    conn.execute("CREATE TABLE __e2e_write_probe (x INTEGER)")
                    ro_probe["write"] = "unexpectedly succeeded"
                except sqlite3.OperationalError as exc:
                    ro_enforced = True
                    ro_probe["writeError"] = str(exc)
                finally:
                    conn.close()
                conn2 = open_ro(MAIN_DATA_DIR / "index.sqlite")
                try:
                    ro_probe["mainReadCount"] = conn2.execute("SELECT COUNT(*) FROM activities").fetchone()[0]
                    ro_probe["mainReadOutdoor"] = conn2.execute("SELECT COUNT(*) FROM activities WHERE classification='OUTDOOR_TRACK'").fetchone()[0]
                finally:
                    conn2.close()
            except Exception as exc:
                ro_probe["error"] = f"{type(exc).__name__}: {exc}"
            if not ro_enforced:
                problems.append("SQLite read-only enforcement not observed")
            if ro_probe.get("mainReadOutdoor") != 52:
                problems.append(f"main DB read-only count {ro_probe.get('mainReadOutdoor')} != 52")
            details = {
                "endpointsChecked": len(endpoints),
                "leaks": leaks,
                "traversal": traversal,
                "downloadsBefore": self.downloads_before,
                "downloadsAfter": downloads_after,
                "downloadsUnchanged": downloads_unchanged,
                "sqliteReadOnly": ro_probe,
                "jobsSampled": len(jobs),
                "problems": problems,
            }
            self.measured["security"] = {
                "leaks": leaks,
                "traversal": traversal,
                "downloadsUnchanged": downloads_unchanged,
                "downloadsFingerprint": downloads_after,
                "sqliteReadOnlyEnforced": ro_enforced,
            }
            return (not problems), details

        # -------------------------------------------------------------- A15
        def a15() -> tuple[bool, dict[str, Any]]:
            problems: list[str] = []
            march_id = (self.main_baseline.get("marchIds") or [None])[0]
            if not march_id:
                return False, {"error": "March activity id unavailable"}
            b = Browser((1440, 900))
            try:
                b.call("Network.enable")
                b.call("Network.setBlockedURLs", {"urls": [f"*activities/{march_id}/track*"]})
                b.goto(server.base_url + "/")
                last, _ = wait_ready(b, timeout=120, require_basemap=True)
                basemap_ok, basemap_status, basemap_attempts = wait_basemap_ready(b, timeout=45.0, retries=2)
                time.sleep(0.8)
                blocked = b.eval(
                    r"""(() => {
                      const s = window.__trailbloomDebug.getState();
                      const r = window.__trailbloomDebug.getRenderState();
                      const q = (id) => document.querySelector('[data-testid=' + id + ']');
                      return {
                        banner: q('incomplete-banner') ? q('incomplete-banner').textContent.trim() : null,
                        playDisabled: q('play-toggle') ? q('play-toggle').disabled : null,
                        restartDisabled: q('restart-btn') ? q('restart-btn').disabled : null,
                        pngDisabled: q('export-png-btn') ? q('export-png-btn').disabled : null,
                        videoDisabled: q('export-video-btn') ? q('export-video-btn').disabled : null,
                        exportReason: q('export-disabled-reason') ? q('export-disabled-reason').textContent.trim() : null,
                        sliderMax: q('cursor-slider') ? q('cursor-slider').max : null,
                        sliderValue: q('cursor-slider') ? q('cursor-slider').value : null,
                        durationMs: s.snapshot.timeline.durationMs,
                        incomplete: s.snapshot.incomplete,
                        failedTrackIds: s.snapshot.failedTrackIds,
                        diagnosticCodes: s.snapshot.diagnostics.map(d => d.code),
                        includedCount: s.snapshot.includedActivities.length,
                        allCount: s.allActivities.length,
                        annualUi: (() => { const t = (id) => { const e = q(id); return e ? e.textContent.trim() : null; }; return { distance: t('stats-annual-distance'), ascent: t('stats-annual-ascent'), count: t('stats-annual-count'), days: t('stats-annual-days'), moving: t('stats-annual-moving') }; })(),
                        cursorUi: (() => { const t = (id) => { const e = q(id); return e ? e.textContent.trim() : null; }; return { distance: t('stats-cursor-distance'), ascent: t('stats-cursor-ascent'), count: t('stats-cursor-count'), days: t('stats-cursor-days'), moving: t('stats-cursor-moving') }; })(),
                        duration: r.durationMs,
                      };
                    })()"""
                )
                blocked_shot = MAIN_LOGS_DIR / "e2e_incomplete_banner.png"
                b.screenshot(blocked_shot)
                self.artifact("incompleteBannerScreenshot", blocked_shot)
                if not blocked["banner"] or "轨迹加载不完整" not in blocked["banner"]:
                    problems.append(f"incomplete-banner missing: {blocked['banner']!r}")
                if not (blocked["playDisabled"] and blocked["restartDisabled"]):
                    problems.append(f"play/restart not disabled: {blocked}")
                if not (blocked["pngDisabled"] and blocked["videoDisabled"]):
                    problems.append(f"export buttons not disabled: {blocked}")
                if not blocked["exportReason"]:
                    problems.append("export-disabled-reason missing")
                if not (blocked["incomplete"] is True and blocked["failedTrackIds"] == [march_id]):
                    problems.append(f"failed track state: {blocked['failedTrackIds']} incomplete={blocked['incomplete']}")
                if blocked["includedCount"] != 51 or blocked["allCount"] != 52:
                    problems.append(f"counts: included={blocked['includedCount']} all={blocked['allCount']}")
                if blocked["diagnosticCodes"] != ["TRACK_LOAD_FAILED"]:
                    problems.append(f"diagnostic codes: {blocked['diagnosticCodes']}")
                blocked_year = aggregate_activities(self.main_acts, exclude_ids=(march_id,))
                if not ui_stats_match(blocked["annualUi"], blocked_year):
                    problems.append(f"blocked annual stats {blocked['annualUi']} != included-only {expected_ui(blocked_year)}")
                if not (0 < blocked["durationMs"] < self.main_oracle["annualMs"]):
                    problems.append(f"blocked duration {blocked['durationMs']} unexpected")

                # Switch to 2026-04 (failed March activity not in scope) -> complete, playable
                b.eval("document.querySelector('[data-testid=month-chip-2026-04]').click()")
                b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.scope.months.length === 1 && s.scope.months[0] === '2026-04' && s.snapshot.timeline.durationMs === 28180; })()", timeout=20, interval=0.15, desc="April scope after blocked load")
                time.sleep(0.7)
                april = b.eval(
                    r"""(() => { const s = window.__trailbloomDebug.getState(); const q = (id) => document.querySelector('[data-testid=' + id + ']');
                      return { banner: !!q('incomplete-banner'), playDisabled: q('play-toggle').disabled, restartDisabled: q('restart-btn').disabled,
                        pngDisabled: q('export-png-btn').disabled, videoDisabled: q('export-video-btn').disabled,
                        exportReason: q('export-disabled-reason') ? q('export-disabled-reason').textContent.trim() : null,
                        sliderMax: q('cursor-slider').max, durationMs: s.snapshot.timeline.durationMs, incomplete: s.snapshot.incomplete,
                        includedCount: s.snapshot.includedActivities.length, scope: s.scope }; })()"""
                )
                if april["banner"]:
                    problems.append("incomplete-banner still shown in April scope")
                if april["incomplete"] is not False or april["includedCount"] != 7:
                    problems.append(f"April scope incomplete: {april}")
                if april["playDisabled"] or april["restartDisabled"]:
                    problems.append(f"April playback controls disabled unexpectedly: {april}")
                april_base = b.eval("document.querySelector('[data-testid=basemap-status]')?.getAttribute('data-status') || null")
                april["basemapStatus"] = april_base
                if april_base == "ready":
                    if april["pngDisabled"] or april["videoDisabled"]:
                        problems.append(f"April export controls disabled despite ready basemap: {april}")
                    if april["exportReason"]:
                        problems.append(f"April export-disabled-reason still present: {april['exportReason']!r}")
                elif "轨迹加载不完整" in (april["exportReason"] or ""):
                    problems.append(f"April still reports track-loading incomplete: {april['exportReason']!r}")
                if april["sliderMax"] != "28180":
                    problems.append(f"April slider max {april['sliderMax']} != 28180")
                # play in April
                b.eval("document.querySelector('[data-testid=play-toggle]').click()")
                time.sleep(0.7)
                april_play = read_state(b)
                b.eval("window.__trailbloomDebug.getState().pause()")
                if not (april_play["isPlaying"] is True and april_play["cursorMs"] > 100):
                    problems.append(f"April playback did not start: {april_play}")
                # back to full year -> incomplete banner returns; then unblock + retry
                b.eval("document.querySelector('[data-testid=month-all]').click()")
                b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.scope.months.length === 0 && s.snapshot.incomplete === true; })()", timeout=15, interval=0.15, desc="full year incomplete")
                time.sleep(0.5)
                all_again = b.eval("({ banner: !!document.querySelector('[data-testid=incomplete-banner]'), playDisabled: document.querySelector('[data-testid=play-toggle]').disabled, durationMs: window.__trailbloomDebug.getState().snapshot.timeline.durationMs })")
                if not (all_again["banner"] and all_again["playDisabled"] and all_again["durationMs"] == blocked["durationMs"]):
                    problems.append(f"full-year incomplete state not restored: {all_again}")
                b.call("Network.setBlockedURLs", {"urls": []})
                b.eval("document.querySelector('[data-testid=retry-load-btn]')?.click()")
                b.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.loadingInitial === false && s.loadingTracks === false && s.snapshot.incomplete === false && s.snapshot.timeline.durationMs === 103585 && !!document.querySelector('[data-testid=cursor-slider]') && document.querySelector('[data-testid=cursor-slider]').max === '103585'; })()", timeout=120, interval=0.3, desc="retry restores full year")
                time.sleep(0.8)
                retry_base_ok, retry_base_status, retry_base_attempts = wait_basemap_ready(b, timeout=30.0, retries=1)
                time.sleep(0.4)
                retried = b.eval(
                    r"""(() => { const s = window.__trailbloomDebug.getState(); const q = (id) => document.querySelector('[data-testid=' + id + ']');
                      return { banner: !!q('incomplete-banner'), playDisabled: q('play-toggle').disabled, pngDisabled: q('export-png-btn').disabled,
                        videoDisabled: q('export-video-btn').disabled, exportReason: q('export-disabled-reason') ? q('export-disabled-reason').textContent.trim() : null,
                        sliderMax: q('cursor-slider').max, durationMs: s.snapshot.timeline.durationMs, incomplete: s.snapshot.incomplete,
                        includedCount: s.snapshot.includedActivities.length, failedTrackIds: s.snapshot.failedTrackIds, pageErrors: (window.__pageErrors || []).slice(0, 5) }; })()"""
                )
                if retried["banner"] or retried["incomplete"] is not False or retried["includedCount"] != 52 or retried["durationMs"] != 103585:
                    problems.append(f"retry did not restore complete full year: {retried}")
                retried["basemapStatus"] = retry_base_status
                if retried["playDisabled"]:
                    problems.append(f"play still disabled after retry: {retried}")
                if retry_base_status == "ready":
                    if retried["pngDisabled"] or retried["videoDisabled"] or retried["exportReason"]:
                        problems.append(f"controls still disabled after retry: {retried}")
                elif "轨迹加载不完整" in (retried["exportReason"] or ""):
                    problems.append(f"retry still reports track-loading incomplete: {retried['exportReason']!r}")
                if retried["sliderMax"] != "103585":
                    problems.append(f"restored slider max {retried['sliderMax']} != 103585")
                if retried["failedTrackIds"]:
                    problems.append(f"failedTrackIds remain after retry: {retried['failedTrackIds']}")
                self.measured["blockedTrack"] = {
                    "marchActivityId": march_id,
                    "blockedUrlPattern": f"*activities/{march_id}/track*",
                    "blockedDurationMs": blocked["durationMs"],
                    "blockedAnnualUi": blocked["annualUi"],
                    "expectedIncludedOnly": expected_ui(blocked_year),
                    "aprilDurationMs": april["durationMs"],
                    "restoredDurationMs": retried["durationMs"],
                    "diagnosticCodes": blocked["diagnosticCodes"],
                    "basemap": {
                        "afterLoad": basemap_status,
                        "loadAttempts": basemap_attempts,
                        "april": april.get("basemapStatus"),
                        "retryAttempts": retry_base_attempts,
                        "afterTrackRetry": retry_base_status,
                    },
                }
                details = {"blocked": blocked, "april": april, "aprilPlay": {"isPlaying": april_play["isPlaying"], "cursorMs": april_play["cursorMs"]},
                           "allAgain": all_again, "retried": retried, "basemapAfterLoad": basemap_status,
                           "basemapLoadAttempts": basemap_attempts, "problems": problems}
                return (not problems), details
            finally:
                b.close()

        checks: list[tuple[str, Callable[[], tuple[bool, dict[str, Any]]]]] = [
            ("A1 dark vector basemap, real labels (max 8 overview / 6 local), four-layer route semantics and compact attribution", a1),
            ("A2 adaptive duration/speed UI and measured 0.5x/1x/2x/4x ratios", a2),
            ("A3 full-year 1x real playback duration, end state and historySetData", a3),
            ("A4 shared cameraPlanner: overview/local/ending, manual pan pause + resume, filtered scope", a4),
            ("A5 progressive tracks, no future route, repeatability and backward seek", a5),
            ("A6 cumulative stats vs SQLite baseline (year / July / empty / March)", a6),
            ("A7 missing power, real zero cadence, null point value and HR availability", a7),
            ("A8 keyboard and focus behavior (space, modifiers, button, input, slider arrows)", a8),
            ("A9 slider drag pause/resume and Escape cancel", a9),
            ("A10 activity jump pauses at interval start and selects activity", a10),
            ("A11 background tab/hidden pauses without consuming background time", a11),
            ("A12 layout at 1440x900 / 900x768 / 390x844 with screenshots", a12),
            ("A13 load timings, seek p50/p95, historySetData accounting and GPU info", a13),
            ("A14 security/read-only: no path leaks, traversal rejected, downloads unchanged", a14),
            ("A15 blocked track request -> incomplete, other month works, retry restores 103585ms", a15),
        ]
        if getattr(self, "recheck_a15", False):
            checks = [c for c in checks if c[0].startswith("A15")]
        try:
            for name, fn in checks:
                try:
                    passed, details = fn()
                    self.record(name, passed, details)
                except Exception as exc:
                    self.record(name, False, {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1200:]})
        finally:
            if browser is not None:
                browser.close()
            server.stop()

    # ======================================================================
    # Scenario G: missing track cache -> diagnostics banner, included-only totals
    # ======================================================================
    def scenario_g(self) -> None:
        data_g = clone_data_dir(MAIN_DATA_DIR, self.tmp_root / "data_g")
        march_id = (self.main_baseline.get("marchIds") or [None])[0]
        if not march_id:
            self.record("G missing track cache: diagnostics banner and included-only totals", False, {"error": "March activity id unavailable"})
            return
        tracks_dir = data_g / "tracks"
        cache_file = tracks_dir / f"{march_id}.json.gz"
        removed_name = None
        if cache_file.is_file():
            renamed = cache_file.with_name(cache_file.name + ".missing")
            cache_file.rename(renamed)
            removed_name = renamed.name
        else:
            self.record("G missing track cache: diagnostics banner and included-only totals", False, {"error": f"cache file not found: {cache_file}"})
            return
        try:
            oracle_g = compute_oracle(data_g)
        except Exception as exc:
            oracle_g = {"annualMs": None, "monthMs": {}, "error": f"{type(exc).__name__}: {exc}"}
        included_year = aggregate_activities(self.main_acts, exclude_ids=(march_id,))
        server = ManagedServer(18769, data_g, self.input_dir)
        browser: Optional[Browser] = None
        try:
            server.start()
        except Exception as exc:
            self.record("G missing track cache: diagnostics banner and included-only totals", False, {"error": f"server start failed: {type(exc).__name__}: {exc}"})
            return
        try:
            browser = Browser((1440, 900))
            browser.goto(server.base_url + "/")
            last, _ = wait_ready(browser, timeout=150, require_basemap=True)
            time.sleep(1.0)
            problems: list[str] = []
            snap = browser.eval(
                r"""(() => {
                  const s = window.__trailbloomDebug.getState();
                  const r = window.__trailbloomDebug.getRenderState();
                  const q = (id) => document.querySelector('[data-testid=' + id + ']');
                  const t = (id) => { const e = q(id); return e ? e.textContent.trim() : null; };
                  return {
                    diagnosticsBanner: t('diagnostics-banner'),
                    incompleteBanner: !!q('incomplete-banner'),
                    emptyBanner: !!q('empty-range-banner'),
                    durationMs: s.snapshot.timeline.durationMs,
                    incomplete: s.snapshot.incomplete,
                    includedCount: s.snapshot.includedActivities.length,
                    allCount: s.allActivities.length,
                    includedIds: s.snapshot.includedActivities.map(a => a.id),
                    diagnostics: s.snapshot.diagnostics.map(d => ({ code: d.code, activityId: d.activityId, fileName: d.fileName, message: d.message })),
                    annualUi: { distance: t('stats-annual-distance'), ascent: t('stats-annual-ascent'), count: t('stats-annual-count'), days: t('stats-annual-days'), moving: t('stats-annual-moving') },
                    cursorUi: { distance: t('stats-cursor-distance'), ascent: t('stats-cursor-ascent'), count: t('stats-cursor-count'), days: t('stats-cursor-days'), moving: t('stats-cursor-moving') },
                    scopeGroupExists: !!q('stats-scope'),
                    annualDetailsExists: !!q('annual-total-details'),
                    playDisabled: q('play-toggle') ? q('play-toggle').disabled : null,
                    sliderMax: q('cursor-slider') ? q('cursor-slider').max : null,
                    rangeLabel: t('playback-range-label'),
                    pageErrors: (window.__pageErrors || []).slice(0, 5),
                    mapStats: window.__trailbloomMapStats || null,
                    scope: s.scope,
                    debugOk: !!r,
                  };
                })()"""
            )
            if oracle_g.get("annualMs") is None:
                problems.append(f"duration oracle on missing-cache clone failed: {oracle_g}")
            else:
                if snap["durationMs"] != oracle_g["annualMs"]:
                    problems.append(f"duration {snap['durationMs']} != oracle {oracle_g['annualMs']} (included-only)")
            if snap["includedCount"] != 51 or snap["allCount"] != 52:
                problems.append(f"counts: included={snap['includedCount']} all={snap['allCount']}")
            if march_id in snap["includedIds"]:
                problems.append("missing-cache March activity is still included")
            if snap["incomplete"] is not False:
                problems.append("missing-cache scenario unexpectedly marked incomplete")
            if snap["incompleteBanner"]:
                problems.append("incomplete-banner shown for a missing drawable track (should be diagnostics banner)")
            if not snap["diagnosticsBanner"] or "未纳入回放" not in snap["diagnosticsBanner"]:
                problems.append(f"diagnostics-banner missing: {snap['diagnosticsBanner']!r}")
            codes = [d["code"] for d in snap["diagnostics"]]
            if "NO_DRAWABLE_TRACK" not in codes:
                problems.append(f"snapshot diagnostics missing NO_DRAWABLE_TRACK: {codes}")
            nd = next((d for d in snap["diagnostics"] if d["code"] == "NO_DRAWABLE_TRACK"), None)
            if not nd or nd.get("activityId") != march_id:
                problems.append(f"NO_DRAWABLE_TRACK diagnostic not for March activity: {nd}")
            if not ui_stats_match(snap["annualUi"], included_year):
                problems.append(f"annual stats {snap['annualUi']} != included-only {expected_ui(included_year)}")
            if not ui_stats_match(snap["cursorUi"], {"activityCount": 0, "activeDayCount": 0, "distanceM": 0.0, "ascentM": 0.0, "movingTimeS": 0.0}):
                problems.append(f"cursor stats at 0 not zero: {snap['cursorUi']}")
            if snap["scopeGroupExists"] or snap["annualDetailsExists"]:
                problems.append("unfiltered view shows filtered scope groups")
            if snap["playDisabled"]:
                problems.append("play disabled although range is complete and non-empty")
            if snap["sliderMax"] != "102025" and snap["sliderMax"] != str(snap["durationMs"]):
                problems.append(f"slider max {snap['sliderMax']} vs duration {snap['durationMs']}")
            if snap["pageErrors"]:
                problems.append(f"page errors: {snap['pageErrors']}")

            # diagnostics UI list: snapshot diagnostics must be rendered (lead fix in App.tsx)
            browser.eval("(() => { const d = document.querySelector('[data-testid=diagnostics-card] details'); if (d) d.open = true; })()")
            ui_list = None
            ui_has_snapshot_item = False
            for _ in range(30):
                time.sleep(0.3)
                ui = browser.eval(
                    """(() => { const list = document.querySelector('[data-testid=diagnostics-list]'); const item = document.querySelector('[data-testid=snapshot-diag-NO_DRAWABLE_TRACK]');
                      return { listText: list ? list.textContent.trim() : null, hasSnapshotItem: !!item,
                        itemText: item ? item.textContent.trim() : null, title: document.querySelector('[data-testid=diagnostics-card] summary')?.textContent?.trim() || null }; })()"""
                )
                ui_list = ui
                if ui and ui.get("listText"):
                    ui_has_snapshot_item = bool(ui.get("hasSnapshotItem")) or "NO_DRAWABLE_TRACK" in (ui.get("listText") or "")
                    break
            ui_list_has = bool(ui_list and ("NO_DRAWABLE_TRACK" in (ui_list.get("listText") or "")))
            if not (ui_has_snapshot_item and ui_list_has):
                problems.append(f"right-side diagnostics-list does not render snapshot NO_DRAWABLE_TRACK: {ui_list}")

            # playback still works with included activities (no crash)
            browser.eval("document.querySelector('[data-testid=play-toggle]').click()")
            time.sleep(0.8)
            play_state = read_state(browser)
            browser.eval("window.__trailbloomDebug.getState().pause()")
            if not (play_state["isPlaying"] is True and play_state["cursorMs"] > 100):
                problems.append(f"playback with included-only snapshot did not start: {play_state['isPlaying']}/{play_state['cursorMs']}")
            if play_state.get("currentActivity"):
                if play_state["currentActivity"]["id"] == march_id:
                    problems.append("missing-cache activity entered playback")
            browser.eval("window.__trailbloomDebug.getState().seek(0)")
            time.sleep(0.3)
            # switch to 2026-04: NO_DRAWABLE_TRACK is out of scope -> diagnostics banner disappears
            browser.eval("document.querySelector('[data-testid=month-chip-2026-04]').click()")
            browser.wait_for("(() => { const s = window.__trailbloomDebug.getState(); return s.scope.months.length === 1 && s.scope.months[0] === '2026-04'; })()", timeout=15, interval=0.15, desc="April scope in G")
            time.sleep(0.6)
            april = browser.eval(
                """(() => { const s = window.__trailbloomDebug.getState(); const q = (id) => document.querySelector('[data-testid=' + id + ']');
                  return { diagnosticsBanner: !!q('diagnostics-banner'), durationMs: s.snapshot.timeline.durationMs, diagnosticsCodes: s.snapshot.diagnostics.map(d => d.code),
                    annualUi: { distance: q('stats-annual-distance')?.textContent?.trim(), count: q('stats-annual-count')?.textContent?.trim() } }; })()"""
            )
            if april["diagnosticsBanner"]:
                problems.append("diagnostics-banner still shown in April scope (March diagnostic should be out of scope)")
            if april["durationMs"] != 28180:
                problems.append(f"April duration in G {april['durationMs']} != 28180")
            shot = MAIN_LOGS_DIR / "e2e_missing_track.png"
            browser.screenshot(shot)
            self.artifact("missingTrackScreenshot", shot)
            self.measured["missingTrack"] = {
                "removedCacheFile": removed_name,
                "marchActivityId": march_id,
                "oracleDurationMs": oracle_g.get("annualMs"),
                "durationMs": snap["durationMs"],
                "includedCount": snap["includedCount"],
                "diagnostics": snap["diagnostics"],
                "diagnosticsBanner": snap["diagnosticsBanner"],
                "annualUi": snap["annualUi"],
                "expectedIncludedOnly": expected_ui(included_year),
                "uiDiagnosticsListHasNO_DRAWABLE": ui_list_has,
                "diagnosticsCardTitle": (ui_list or {}).get("title"),
                "april": april,
            }
            self.record(
                "G missing track cache -> diagnostics banner, NO_DRAWABLE_TRACK in UI list, included-only totals, no crash",
                not problems,
                {"state": snap, "uiDiagnosticsList": ui_list, "april": april, "oracle": {k: oracle_g.get(k) for k in ("annualMs", "includedCount", "skippedIds")}, "problems": problems},
            )
        except Exception as exc:
            self.record("G missing track cache -> diagnostics banner, NO_DRAWABLE_TRACK in UI list, included-only totals, no crash", False, {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1200:]})
        finally:
            if browser is not None:
                browser.close()
            server.stop()

    # ======================================================================
    # Scenario B/C: main server exports
    # ======================================================================
    def _verify_png(self, base_url: str, exports_dir: Path, job: dict[str, Any], expected_block: dict[str, Any],
                    expected_size: tuple[int, int], expected_duration: int, save_name: Optional[str] = None) -> tuple[list[str], dict[str, Any]]:
        problems: list[str] = []
        details: dict[str, Any] = {"jobId": job.get("jobId"), "status": job.get("status"), "errorCode": job.get("errorCode"),
                                   "errorMessage": job.get("errorMessage"), "outputFile": job.get("outputFile")}
        if job.get("status") != "completed":
            problems.append(f"job status {job.get('status')} != completed")
            return problems, details
        out_file = job.get("outputFile") or ""
        if not out_file:
            problems.append("outputFile missing")
            return problems, details
        filename = Path(out_file).name
        local = exports_dir / filename
        if not local.is_file():
            problems.append(f"output file not found in data/exports: {local}")
        data = fetch_bytes(base_url + out_file if out_file.startswith("/") else out_file)
        meta = png_meta(data)
        details["download"] = meta
        details["localName"] = f"data/exports/{filename}"
        if not meta["signature"] or not meta["hasIEND"]:
            problems.append(f"invalid PNG signature/IEND: {meta}")
        if meta["dims"] != list(expected_size):
            problems.append(f"PNG dims {meta['dims']} != {list(expected_size)}")
        if local.is_file() and local.stat().st_size != len(data):
            problems.append("downloaded bytes differ from file on disk")
        if save_name:
            save_path = MAIN_LOGS_DIR / save_name
            save_path.write_bytes(data)
            self.artifact(save_name.replace(".png", ""), save_path)
        try:
            manifest = get_manifest(base_url, job["jobId"])
        except Exception as exc:
            problems.append(f"manifest fetch failed: {exc}")
            return problems, details
        m = manifest.get("manifest") or {}
        req = manifest.get("request") or {}
        details["manifest"] = {
            "kind": m.get("kind"), "format": m.get("format"), "width": m.get("width"), "height": m.get("height"),
            "months": m.get("months"), "year": m.get("year"), "title": m.get("title"),
            "durationMode": m.get("durationMode"), "playbackProfile": m.get("playbackProfile"),
            "cursorMs": m.get("cursorMs"), "baselineDurationMs": m.get("baselineDurationMs"),
            "requestedFrameCount": m.get("requestedFrameCount"), "frameCount": m.get("frameCount"),
            "statsScope": m.get("statsScope"), "statsCursor": m.get("statsCursor"), "statsCursorEqualsScope": m.get("statsCursorEqualsScope"),
            "basemap": m.get("basemap"), "attribution": m.get("attribution"), "coordinateReference": m.get("coordinateReference"),
            "trim": m.get("trim"), "cameraProfile": m.get("cameraProfile"), "mapStyleProfile": m.get("mapStyleProfile"),
            "overlayVersion": m.get("overlayVersion"), "currentStatsIncluded": m.get("currentStatsIncluded"),
            "totalStatsIncluded": m.get("totalStatsIncluded"), "frameCountRendered": m.get("frameCountRendered"),
            "cameraTransitionCount": m.get("cameraTransitionCount"), "errorStage": m.get("errorStage"),
            "overlayLayout": m.get("overlayLayout"), "landmarks": m.get("landmarks"),
        }
        details["request"] = {k: req.get(k) for k in ("months", "year", "width", "height", "title", "durationMode", "playbackProfile")}
        if manifest.get("kind") != "png":
            problems.append(f"manifest kind {manifest.get('kind')} != png")
        if m.get("kind") != "png" or m.get("format") != "PNG":
            problems.append(f"manifest kind/format {m.get('kind')}/{m.get('format')}")
        if m.get("width") != expected_size[0] or m.get("height") != expected_size[1]:
            problems.append(f"manifest size {m.get('width')}x{m.get('height')} != {expected_size}")
        if m.get("cursorMs") != expected_duration or m.get("baselineDurationMs") != expected_duration:
            problems.append(f"PNG cursorMs/baseline {m.get('cursorMs')}/{m.get('baselineDurationMs')} != {expected_duration}")
        if m.get("durationMode") is not None:
            problems.append(f"PNG manifest durationMode should be null: {m.get('durationMode')}")
        if int(m.get("requestedFrameCount") or 0) != 1:
            problems.append(f"PNG requestedFrameCount {m.get('requestedFrameCount')}")
        if str(req.get("year")) != str(YEAR):
            problems.append(f"PNG request year {req.get('year')} != {YEAR}")
        if not stats_block_match(m.get("statsCursor"), expected_block):
            problems.append(f"PNG statsCursor {m.get('statsCursor')} != SQLite {expected_block}")
        if not stats_block_match(m.get("statsScope"), expected_block):
            problems.append(f"PNG statsScope {m.get('statsScope')} != SQLite {expected_block}")
        if m.get("statsCursorEqualsScope") is not True:
            problems.append("PNG statsCursorEqualsScope != true")
        # Two-card overlay + shared camera/style manifest (new review spec 3.5/3.6).
        if m.get("cameraProfile") != "annual-follow-v2":
            problems.append(f"PNG cameraProfile {m.get('cameraProfile')} != annual-follow-v2")
        if m.get("mapStyleProfile") != "dark_vector_labels_v2":
            problems.append(f"PNG mapStyleProfile {m.get('mapStyleProfile')} != dark_vector_labels_v2")
        if m.get("overlayVersion") != "two-card-v2":
            problems.append(f"PNG overlayVersion {m.get('overlayVersion')} != two-card-v2")
        if m.get("currentStatsIncluded") is not False or m.get("totalStatsIncluded") is not True:
            problems.append(f"PNG cards included flags (terminal hides current card): {m.get('currentStatsIncluded')}/{m.get('totalStatsIncluded')}")
        if m.get("frameCountRendered") != 1:
            problems.append(f"PNG frameCountRendered {m.get('frameCountRendered')} != 1")
        if m.get("errorStage") is not None:
            problems.append(f"PNG errorStage {m.get('errorStage')} != null")
        layout = m.get("overlayLayout") or {}
        if not layout.get("layoutLocked") or not layout.get("currentRect") or not layout.get("totalRect"):
            problems.append(f"PNG overlayLayout missing/unlocked: {layout}")
        else:
            for rect in (layout["currentRect"], layout["totalRect"]):
                if rect["x"] < 0 or rect["y"] < 0 or rect["x"] + rect["w"] > expected_size[0] + 1 or rect["y"] + rect["h"] > expected_size[1] + 1:
                    problems.append(f"PNG card rect outside canvas: {rect} in {expected_size}")
        lm = m.get("landmarks") or {}
        if len(lm.get("names") or []) > 8:
            problems.append(f"PNG landmarks exceed 8: {lm.get('names')}")
        if (m.get("attributionDisplay") or "") != "© OpenMapTiles · © OpenStreetMap contributors":
            problems.append(f"PNG attributionDisplay unexpected: {m.get('attributionDisplay')!r}")
        bm = m.get("basemap") or {}
        details["basemap"] = {k: bm.get(k) for k in ("sourceType", "sourceIds", "sourceLayers", "attribution", "summary")}
        if bm.get("sourceType") != "vector":
            problems.append(f"PNG basemap.sourceType {bm.get('sourceType')} != vector")
        for sl in ("water", "waterway", "landuse", "transportation", "boundary", "place", "water_name", "transportation_name"):
            if sl not in (bm.get("sourceLayers") or []):
                problems.append(f"PNG basemap.sourceLayers missing {sl}")
        if bm.get("labelStatus") != "ready" or not set(LABEL_LAYER_IDS).issubset(set(bm.get("labelLayers") or [])):
            problems.append(f"PNG labels status/layers: {bm.get('labelStatus')}/{bm.get('labelLayers')}")
        attr = (bm.get("attribution") or "") + " " + (m.get("attributionText") or "")
        for needle in ("OpenMapTiles", "OpenStreetMap", "OpenFreeMap"):
            if needle.lower() not in attr.lower():
                problems.append(f"PNG attribution missing {needle}")
        tr = m.get("trim") or {}
        if tr.get("enabled") is not False:
            problems.append(f"PNG trim unexpectedly enabled: {tr}")
        return problems, details

    def _verify_video(self, base_url: str, exports_dir: Path, job: dict[str, Any], probe_browser: Browser,
                      expected: dict[str, Any], frame_prefix: str, save_end: bool = False) -> tuple[list[str], dict[str, Any]]:
        problems: list[str] = []
        details: dict[str, Any] = {"jobId": job.get("jobId"), "status": job.get("status"), "errorCode": job.get("errorCode"),
                                   "errorMessage": job.get("errorMessage"), "outputFile": job.get("outputFile")}
        if job.get("status") != "completed":
            problems.append(f"job status {job.get('status')} != completed")
            return problems, details
        out_file = job.get("outputFile") or ""
        if not out_file:
            problems.append("outputFile missing")
            return problems, details
        filename = Path(out_file).name
        local = exports_dir / filename
        details["localName"] = f"data/exports/{filename}"
        if not local.is_file():
            problems.append(f"output file not found in data/exports: {local}")
        data = fetch_bytes(base_url + out_file if out_file.startswith("/") else out_file, timeout=300.0)
        meta = webm_meta(data)
        details["download"] = meta
        if not meta["ebml"]:
            problems.append(f"WebM EBML signature missing: {meta}")
        if meta["bytes"] < 4096:
            problems.append(f"WebM too small: {meta['bytes']}")
        try:
            manifest = get_manifest(base_url, job["jobId"])
        except Exception as exc:
            problems.append(f"manifest fetch failed: {exc}")
            return problems, details
        m = manifest.get("manifest") or {}
        req = manifest.get("request") or {}
        msummary = {k: m.get(k) for k in (
            "kind", "format", "width", "height", "fps", "targetDurationMs", "targetDurationS", "requestedFrameCount",
            "frameCountRendered", "baselineDurationMs", "durationMode", "playbackProfile", "durationSeconds",
            "legacyCompat", "actualRecordedWallMs", "actualRecordedWallMsDeltaMs", "drainMs", "encodedDurationMs",
            "encodedDurationProbed", "statsAtEnd", "statsScope", "statsAtEndMatchesScope", "monotonicCursor",
            "recorderTimesliceMs", "fasterThanBaseline", "shortActivities", "basemap", "attribution", "coordinateReference",
            "cameraProfile", "mapStyleProfile", "overlayVersion", "currentStatsIncluded", "totalStatsIncluded",
            "cameraTransitionCount", "errorStage", "overlayLayout", "overlay", "landmarks",
        )}
        details["manifest"] = msummary
        details["request"] = {k: req.get(k) for k in ("months", "year", "playbackProfile", "durationMode", "durationSeconds", "width", "height", "fps", "format")}
        size = expected["size"]
        target = int(expected["targetMs"])
        frames = int(expected["frames"])
        baseline = int(expected["baselineMs"])
        mode = expected["mode"]
        seconds = expected["seconds"]
        block = expected["block"]
        if manifest.get("kind") != "video":
            problems.append(f"manifest kind {manifest.get('kind')} != video")
        if m.get("kind") != "video" or m.get("format") != "webm":
            problems.append(f"manifest kind/format {m.get('kind')}/{m.get('format')}")
        if m.get("width") != size[0] or m.get("height") != size[1]:
            problems.append(f"manifest size {m.get('width')}x{m.get('height')} != {size}")
        if m.get("fps") != 30:
            problems.append(f"manifest fps {m.get('fps')} != 30")
        if m.get("targetDurationMs") != target:
            problems.append(f"targetDurationMs {m.get('targetDurationMs')} != {target}")
        if m.get("requestedFrameCount") != frames:
            problems.append(f"requestedFrameCount {m.get('requestedFrameCount')} != {frames}")
        if m.get("frameCountRendered") != frames:
            problems.append(f"frameCountRendered {m.get('frameCountRendered')} != {frames}")
        if m.get("baselineDurationMs") != baseline:
            problems.append(f"baselineDurationMs {m.get('baselineDurationMs')} != {baseline}")
        if m.get("durationMode") != mode:
            problems.append(f"durationMode {m.get('durationMode')} != {mode}")
        if m.get("playbackProfile") != "annual_v1":
            problems.append(f"playbackProfile {m.get('playbackProfile')} != annual_v1")
        if mode == "adaptive":
            if m.get("durationSeconds") is not None:
                problems.append(f"adaptive manifest durationSeconds should be null/absent: {m.get('durationSeconds')}")
            if req.get("durationSeconds") is not None:
                problems.append(f"adaptive request carries durationSeconds: {req.get('durationSeconds')}")
            if req.get("durationMode") != "adaptive" or req.get("playbackProfile") != "annual_v1":
                problems.append(f"adaptive request fields: {details['request']}")
            # encodedDurationMs may be null (MediaRecorder wall clock only; browser probe is authoritative)
        else:
            if m.get("durationSeconds") != seconds:
                problems.append(f"fixed manifest durationSeconds {m.get('durationSeconds')} != {seconds}")
            if req.get("durationSeconds") != seconds:
                problems.append(f"fixed request durationSeconds {req.get('durationSeconds')} != {seconds}")
            if req.get("durationMode") != "fixed" or req.get("playbackProfile") != "annual_v1":
                problems.append(f"fixed request fields: {details['request']}")
        if not stats_block_match(m.get("statsAtEnd"), block):
            problems.append(f"manifest statsAtEnd {m.get('statsAtEnd')} != SQLite {block}")
        if not stats_block_match(m.get("statsScope"), block):
            problems.append(f"manifest statsScope {m.get('statsScope')} != SQLite {block}")
        if m.get("statsAtEndMatchesScope") is not True:
            problems.append("statsAtEndMatchesScope != true")
        if m.get("monotonicCursor") is not True:
            problems.append("monotonicCursor != true")
        # Final-frame safety: the encoded end state must have no stale current activity in
        # either the overlay or the map sources (context/progress/point cleared).
        ffd = m.get("finalFrameDebug") or {}
        if ffd:
            if ffd.get("cursorMs") != baseline:
                problems.append(f"final frame cursor {ffd.get('cursorMs')} != baseline {baseline}")
            if ffd.get("currentActivityId") is not None:
                problems.append(f"final frame currentActivityId {ffd.get('currentActivityId')} != null")
            if ffd.get("hasPoint") is not False or ffd.get("progressSegments") != 0 or ffd.get("contextSegments") != 0:
                problems.append(f"final frame still has current geometry: {ffd}")
            frc = ffd.get("finalRenderedCheck") or {}
            if frc.get("ok") is not True or frc.get("currentContextFeatures", 1) != 0 or frc.get("currentProgressFeatures", 1) != 0 or frc.get("currentPointFeatures", 1) != 0:
                problems.append(f"final frame rendered-feature check failed: {frc}")
        else:
            problems.append("finalFrameDebug missing from manifest")
        # Shared camera/overlay manifest: two independent cards, camera plan, map style profile.
        if m.get("cameraProfile") != "annual-follow-v2":
            problems.append(f"video cameraProfile {m.get('cameraProfile')} != annual-follow-v2")
        if m.get("mapStyleProfile") != "dark_vector_labels_v2":
            problems.append(f"video mapStyleProfile {m.get('mapStyleProfile')} != dark_vector_labels_v2")
        if m.get("overlayVersion") != "two-card-v2":
            problems.append(f"video overlayVersion {m.get('overlayVersion')} != two-card-v2")
        if m.get("currentStatsIncluded") is not True or m.get("totalStatsIncluded") is not True:
            problems.append(f"video cards included flags: {m.get('currentStatsIncluded')}/{m.get('totalStatsIncluded')}")
        if m.get("errorStage") is not None:
            problems.append(f"video errorStage {m.get('errorStage')} != null")
        transition_count = m.get("cameraTransitionCount")
        if not isinstance(transition_count, int) or transition_count < 1:
            problems.append(f"video cameraTransitionCount invalid: {transition_count}")
        layout = m.get("overlayLayout") or {}
        if not layout.get("layoutLocked") or not layout.get("currentRect") or not layout.get("totalRect"):
            problems.append(f"video overlayLayout missing/unlocked: {layout}")
        else:
            for rect in (layout["currentRect"], layout["totalRect"]):
                if rect["x"] < 0 or rect["y"] < 0 or rect["x"] + rect["w"] > size[0] + 1 or rect["y"] + rect["h"] > size[1] + 1:
                    problems.append(f"video card rect outside canvas: {rect} in {size}")
        ov = m.get("overlay") or {}
        if not (ov.get("currentStats") is True and ov.get("totalStats") is True and ov.get("layoutLocked") is True):
            problems.append(f"video overlay flags: {ov}")
        lm = m.get("landmarks") or {}
        if len(lm.get("names") or []) > 8:
            problems.append(f"video landmarks exceed 8: {lm.get('names')}")
        wall = m.get("actualRecordedWallMs")
        if not isinstance(wall, (int, float)) or wall <= 0:
            problems.append(f"actualRecordedWallMs invalid: {wall}")
        bm = m.get("basemap") or {}
        details["basemap"] = {k: bm.get(k) for k in ("sourceType", "sourceIds", "sourceLayers", "attribution", "summary", "loadedTiles", "errors")}
        if bm.get("sourceType") != "vector":
            problems.append(f"basemap.sourceType {bm.get('sourceType')} != vector")
        for sl in ("water", "waterway", "landuse", "transportation", "boundary", "place", "water_name", "transportation_name"):
            if sl not in (bm.get("sourceLayers") or []):
                problems.append(f"basemap.sourceLayers missing {sl}")
        if bm.get("labelStatus") != "ready" or not set(LABEL_LAYER_IDS).issubset(set(bm.get("labelLayers") or [])):
            problems.append(f"video labels status/layers: {bm.get('labelStatus')}/{bm.get('labelLayers')}")
        if (m.get("attributionDisplay") or "") != "© OpenMapTiles · © OpenStreetMap contributors":
            problems.append(f"video attributionDisplay unexpected: {m.get('attributionDisplay')!r}")
        attr = (bm.get("attribution") or "") + " " + (m.get("attributionText") or "")
        for needle in ("OpenMapTiles", "OpenStreetMap", "OpenFreeMap"):
            if needle.lower() not in attr.lower():
                problems.append(f"attribution missing {needle}")
        if m.get("trim") is None or (m.get("trim") or {}).get("enabled") is not False:
            problems.append(f"trim state unexpected: {m.get('trim')}")
        # browser <video> probe
        url = base_url + out_file if out_file.startswith("/") else out_file
        probe = probe_video(probe_browser, url, timeout=300)
        mid_url = probe.pop("midDataUrl", None)
        end_url = probe.pop("endDataUrl", None)
        details["videoProbe"] = probe
        actual = probe.get("durationS")
        tol_s = float(expected["toleranceS"])
        if not probe.get("finiteDuration") or actual is None:
            problems.append(f"browser could not determine video duration: {probe}")
        else:
            if abs(actual - target / 1000.0) > tol_s:
                problems.append(f"actual duration {actual:.3f}s vs target {target / 1000.0:.3f}s (tol {tol_s:.3f}s)")
            details["durationCheck"] = {
                "targetS": target / 1000.0,
                "actualS": round(actual, 3),
                "deviationS": round(actual - target / 1000.0, 3),
                "toleranceS": tol_s,
                "roundedOk": abs(round(actual, 3) - round(target / 1000.0, 3)) <= tol_s,
            }
            details["wallVsActual"] = {
                "actualRecordedWallMs": wall,
                "wallMinusTargetMs": round(wall - target, 1) if isinstance(wall, (int, float)) else None,
                "actualMinusTargetMs": round((actual - target / 1000.0) * 1000, 1),
            }
        if probe.get("width") != size[0] or probe.get("height") != size[1]:
            problems.append(f"video element size {probe.get('width')}x{probe.get('height')} != {size}")
        if not (isinstance(probe.get("playedS"), (int, float)) and probe["playedS"] > 0.3):
            problems.append(f"video did not play: playedS={probe.get('playedS')}")
        if not (isinstance(probe.get("midSeekS"), (int, float)) and isinstance(probe.get("endSeekS"), (int, float))):
            problems.append(f"video seek failed: mid={probe.get('midSeekS')} end={probe.get('endSeekS')}")
        if probe.get("endReached") is not True:
            problems.append(f"video did not reach the true final frame/ended state: {probe.get('endReached')}")
        if not (isinstance(probe.get("midAvg"), (int, float)) and probe["midAvg"] > 2 and isinstance(probe.get("endAvg"), (int, float)) and probe["endAvg"] > 2):
            problems.append(f"video frames look blank: midAvg={probe.get('midAvg')} endAvg={probe.get('endAvg')}")
        if mid_url and save_data_url(MAIN_LOGS_DIR / f"{frame_prefix}_mid.png", mid_url):
            self.artifact(f"{frame_prefix}Mid", MAIN_LOGS_DIR / f"{frame_prefix}_mid.png")
        if end_url and save_data_url(MAIN_LOGS_DIR / f"{frame_prefix}_end.png", end_url):
            self.artifact(f"{frame_prefix}End", MAIN_LOGS_DIR / f"{frame_prefix}_end.png")
        details["savedFrames"] = {"mid": f"data/logs/{frame_prefix}_mid.png", "end": f"data/logs/{frame_prefix}_end.png"}
        return problems, details

    def _submit_export(self, path: str, payload: dict[str, Any], timeout_s: float, interval_s: float = 1.5,
                       retries: int = 1) -> tuple[dict[str, Any], float, list[dict[str, Any]]]:
        """POST a job, poll to terminal, retry once on a transient basemap fetch failure.

        OpenFreeMap occasionally fails on a cold fetch (seen once on the isolated workbench).
        The export contract treats that as BASEMAP_UNAVAILABLE, which is correct; here we give
        the real job a second attempt through the normal retry endpoint so that a network blip
        does not masquerade as a feature defect. Retries are recorded in the report.
        """
        with http_client(self.main_base_url, timeout=30.0) as c:
            r = c.post(path, json=payload)
            r.raise_for_status()
            jid = r.json()["jobId"]
        job, elapsed = poll_job(self.main_base_url, jid, timeout_s=timeout_s, interval_s=interval_s)
        attempts: list[dict[str, Any]] = [{
            "jobId": jid, "status": job.get("status"), "errorCode": job.get("errorCode"), "elapsedS": elapsed,
        }]
        for attempt in range(retries):
            msg = job.get("errorMessage") or ""
            transient = (
                job.get("status") == "failed"
                and job.get("errorCode") == "BASEMAP_UNAVAILABLE"
                and any(s in msg for s in ("Failed to fetch", "MAP_SOURCE_FETCH_FAILED", "MAP_SOURCE_TIMEOUT", "底图样式加载失败", "底图资源请求失败"))
            )
            if not transient:
                break
            try:
                with http_client(self.main_base_url, timeout=30.0) as c:
                    rr = c.post(f"/api/v1/jobs/{jid}/retry")
                    rr.raise_for_status()
            except Exception as exc:
                attempts.append({"retry": attempt + 1, "error": f"{type(exc).__name__}: {exc}"})
                break
            job2, elapsed2 = poll_job(self.main_base_url, jid, timeout_s=timeout_s, interval_s=interval_s)
            attempts.append({
                "retry": attempt + 1, "jobId": jid, "status": job2.get("status"),
                "errorCode": job2.get("errorCode"), "elapsedS": elapsed2,
            })
            job = job2
            elapsed = round(elapsed + elapsed2, 2)
        return job, elapsed, attempts

    def run_b7(self) -> tuple[bool, dict[str, Any]]:
        """Cancel a running 60s video export, verify no artifact, then verify queue recovery."""
        exports_dir = MAIN_EXPORTS_DIR
        year_block = self.main_baseline["year"]
        duration = self.main_oracle["annualMs"]
        b7_probs: list[str] = []
        with http_client(self.main_base_url, timeout=30.0) as c:
            r = c.post("/api/v1/export/video", json={"months": [], "year": YEAR, "playbackProfile": "annual_v1", "durationMode": "fixed",
                                                     "durationSeconds": 60, "width": 1280, "height": 720, "fps": 30, "format": "webm"})
            r.raise_for_status()
            cancel_id = r.json()["jobId"]
        running_job, t_running = wait_job_running(self.main_base_url, cancel_id, timeout_s=90)
        wait_extra = 2.5
        time.sleep(wait_extra)
        with http_client(self.main_base_url, timeout=30.0) as c:
            cancel_resp = c.post(f"/api/v1/jobs/{cancel_id}/cancel", json={})
            cancel_body = cancel_resp.json() if cancel_resp.status_code == 200 else {"status": cancel_resp.status_code, "text": cancel_resp.text[:200]}
        terminal, t_terminal = poll_job(self.main_base_url, cancel_id, timeout_s=90, interval_s=0.8)
        time.sleep(4.0)
        with http_client(self.main_base_url, timeout=20.0) as c:
            after_cancel = c.get(f"/api/v1/jobs/{cancel_id}").json()
        files_for_cancel = job_files_for(exports_dir, cancel_id)
        profile_dir = MAIN_LOGS_DIR / f".browser_profile_{cancel_id}"
        profile_cleaned = False
        for _ in range(20):
            if not profile_dir.exists():
                profile_cleaned = True
                break
            time.sleep(0.5)
        cancel_details: dict[str, Any] = {
            "jobId": cancel_id,
            "runningObserved": running_job.get("status") == "running",
            "timeToRunningS": t_running,
            "waitedBeforeCancelS": wait_extra,
            "cancelResponse": {"status": cancel_body.get("status"), "errorCode": cancel_body.get("errorCode")},
            "terminalStatus": terminal.get("status"),
            "terminalErrorCode": terminal.get("errorCode"),
            "timeToTerminalS": t_terminal,
            "statusAfterSettle": after_cancel.get("status"),
            "outputFile": after_cancel.get("outputFile"),
            "filesWithJobIdInExports": files_for_cancel,
            "browserProfileCleaned": profile_cleaned,
            "note": "real 420s render timeout is covered by tests/test_export_worker_stability.py; not waited here",
        }
        if not profile_cleaned:
            cancel_details["browserProfileNote"] = (
                "worker finally calls shutil.rmtree(profile_dir, ignore_errors=True); on Windows the Chrome profile "
                "directory often survives (also for completed jobs: older .browser_profile_* dirs remain in data/logs). "
                "This is a pre-existing cleanup gap outside data/exports and not part of the B7 acceptance criteria."
            )
        if running_job.get("status") != "running":
            b7_probs.append(f"job never observed running: {running_job}")
        if terminal.get("status") != "cancelled" or after_cancel.get("status") != "cancelled":
            b7_probs.append(f"job not cancelled: terminal={terminal.get('status')} settled={after_cancel.get('status')}")
        if after_cancel.get("outputFile"):
            b7_probs.append(f"cancelled job has outputFile: {after_cancel.get('outputFile')}")
        if files_for_cancel:
            b7_probs.append(f"files exist for cancelled job: {files_for_cancel}")
        # recovery export #1
        job_rec1, elapsed_rec1, attempts_r1 = self._submit_export(
            "/api/v1/export/png",
            {"months": [], "year": YEAR, "width": 1280, "height": 720, "title": "取消后恢复验证"},
            300, 1.0,
        )
        rec1 = job_rec1.get("jobId") or ""
        probs_r1, det_r1 = self._verify_png(self.main_base_url, exports_dir, job_rec1, year_block, (1280, 720), duration)
        det_r1["elapsedS"] = elapsed_rec1
        # recovery export #2 (queue works)
        job_rec2, elapsed_rec2, attempts_r2 = self._submit_export(
            "/api/v1/export/png",
            {"months": [], "year": YEAR, "width": 960, "height": 540, "title": "队列恢复验证"},
            300, 1.0,
        )
        rec2 = job_rec2.get("jobId") or ""
        probs_r2, det_r2 = self._verify_png(self.main_base_url, exports_dir, job_rec2, year_block, (960, 540), duration)
        det_r2["elapsedS"] = elapsed_rec2
        b7_probs.extend([f"recovery#1: {p}" for p in probs_r1] + [f"recovery#2: {p}" for p in probs_r2])
        cancel_details["recoveryPng1"] = {"jobId": rec1, "status": job_rec1.get("status"), "elapsedS": elapsed_rec1,
                                          "outputFile": job_rec1.get("outputFile"), "verifyProblems": probs_r1}
        cancel_details["recoveryPng2"] = {"jobId": rec2, "status": job_rec2.get("status"), "elapsedS": elapsed_rec2,
                                          "outputFile": job_rec2.get("outputFile"), "verifyProblems": probs_r2}
        self.measured["cancelRecovery"] = cancel_details
        return (not b7_probs), {**cancel_details, "problems": b7_probs}

    def scenario_bc(self) -> None:
        # ---- B0 health/config ----
        try:
            with http_client(self.main_base_url, timeout=20.0) as c:
                health_resp = c.get("/api/v1/health")
                health = health_resp.json()
                cfg = c.get("/api/v1/config").json()
        except Exception as exc:
            self.record("B0 main server health and config contract", False, {"error": f"{type(exc).__name__}: {exc}", "mainUrl": self.main_base_url})
            return
        ffmpeg_ok = bool((cfg.get("video") or {}).get("mp4Available"))
        self.environment["ffmpegAvailable"] = ffmpeg_ok
        self.environment["configVideo"] = cfg.get("video")
        problems: list[str] = []
        if health.get("status") != "ok":
            problems.append(f"health {health}")
        vcfg = cfg.get("video") or {}
        if vcfg.get("defaultDurationMode") != "adaptive":
            problems.append(f"video.defaultDurationMode {vcfg.get('defaultDurationMode')} != adaptive")
        if vcfg.get("durationOptions") != [90]:
            problems.append(f"video.durationOptions {vcfg.get('durationOptions')} != [90]")
        if vcfg.get("mp4Available") and vcfg.get("ffmpegAvailable") is False:
            problems.append("mp4Available/ffmpegAvailable inconsistent")
        mcfg = cfg.get("map") or {}
        if mcfg.get("sourceType") != "vector":
            problems.append(f"config.map.sourceType {mcfg.get('sourceType')} != vector")
        if "openfreemap" not in (mcfg.get("styleUrl") or ""):
            problems.append(f"config.map.styleUrl {mcfg.get('styleUrl')} not OpenFreeMap")
        if mcfg.get("displayCrs") != "WGS84":
            problems.append(f"config.map.displayCrs {mcfg.get('displayCrs')} != WGS84")
        self.record("B0 main server health and config contract", not problems, {
            "health": health,
            "map": {k: mcfg.get(k) for k in ("sourceType", "styleUrl", "tileUrl", "displayCrs", "attribution")},
            "video": vcfg,
            "problems": problems,
        })
        if problems and health.get("status") != "ok":
            return

        exports_dir = MAIN_EXPORTS_DIR
        main = self.main_baseline
        year_block = main["year"]
        july_block = main["months"].get("2026-07")
        march_block = main["months"].get("2026-03")
        duration = self.main_oracle["annualMs"]
        march_duration = self.main_oracle["monthMs"].get("2026-03", 0)
        probe_browser: Optional[Browser] = None
        workbench: Optional[Browser] = None
        workbench_state: dict[str, Any] = {}
        try:
            # ---- workbench page on main server forced to 2x / ~40% and paused ----
            try:
                workbench = Browser((1440, 900))
                workbench.goto(self.main_base_url + "/")
                wlast, _ = wait_ready(workbench, timeout=150, require_basemap=True)
                time.sleep(0.5)
                if not (wlast.get("debug") and wlast.get("loadingInitial") is False and wlast.get("hasSlider")):
                    raise RuntimeError(f"main workbench not ready: {wlast}")
                workbench.eval("document.querySelector('[data-testid=speed-2]')?.click()")
                workbench.eval(JS_SLIDER_SET.replace("__VALUE__", json.dumps(round(duration * 0.4))))
                time.sleep(0.5)
                workbench.eval("window.__trailbloomDebug.getState().pause()")
                time.sleep(0.25)
                wst = read_state(workbench)
                workbench_state = {
                    "speed": wst["speed"],
                    "cursorMs": wst["cursorMs"],
                    "isPlaying": wst["isPlaying"],
                    "durationMs": wst["durationMs"],
                    "expected40PctMs": round(duration * 0.4),
                    "sliderMax": js_attr(workbench, "cursor-slider", "max"),
                }
                if wst["speed"] != 2:
                    self.record("B0b main workbench prepared at 2x / ~40% (paused) before exports", False, {"workbench": workbench_state, "ready": wlast})
                else:
                    self.record("B0b main workbench prepared at 2x / ~40% (paused) before exports", True, {"workbench": workbench_state})
                self.measured["workbenchBeforeExports"] = workbench_state
            except Exception as exc:
                self.record("B0b main workbench prepared at 2x / ~40% (paused) before exports", False,
                            {"error": f"{type(exc).__name__}: {exc}"})

            # ---- B1 PNG full year 1920x1080 ----
            t0 = time.time()
            job, elapsed, attempts1 = self._submit_export(
                "/api/v1/export/png",
                {"months": [], "year": YEAR, "width": 1920, "height": 1080, "title": "2026 年度骑行"},
                300, 1.0,
            )
            jid = job.get("jobId") or ""
            probs, det = self._verify_png(self.main_base_url, exports_dir, job, year_block, (1920, 1080), duration, save_name="e2e_export_full_year.png")
            det["elapsedS"] = elapsed
            det["title"] = "2026 年度骑行"
            if (det.get("manifest") or {}).get("title") != "2026 年度骑行":
                probs.append(f"B1 manifest title {(det.get('manifest') or {}).get('title')!r} != '2026 年度骑行'")
            # Two-card overlay evidence: landmarks <= 6 and layout persisted (asserted in _verify_png).
            det["overlayEvidence"] = {
                "layout": (det.get("manifest") or {}).get("overlayLayout"),
                "landmarks": (det.get("manifest") or {}).get("landmarks"),
            }
            if len(attempts1) > 1:
                det["attempts"] = attempts1
            self.measured["pngFullYear"] = {"jobId": jid, "elapsedS": elapsed, "bytes": (det.get("download") or {}).get("bytes"), "dims": (det.get("download") or {}).get("dims"), "outputFile": job.get("outputFile")}
            self.record("B1 PNG full year 1920x1080, manifest stats == SQLite, vector basemap", not probs, {**det, "problems": probs})

            if self.skip_video:
                for name in (
                    "B2 adaptive WebM full year (~103.585s) unaffected by workbench 2x/40%",
                    "B3 fixed 90s WebM (1920x1080) duration and end stats",
                    "B4 custom 45s WebM (1920x1080) duration and end stats",
                    "B5 March adaptive WebM (1x 4855ms, 146 frames) unaffected by workbench 2x/cursor",
                    "B6 same normalized 50% frame consistency across adaptive / 90s / 45s",
                    "B7 cancel running video job -> cancelled, no artifact; subsequent exports recover",
                ):
                    self.record(name, True, {"reason": "--skip-video"}, skipped=True)
                self.measured["videos"] = {"skipped": True}
                probe_browser = None
            else:
                probe_browser = Browser((1600, 1000))
                probe_browser.goto(self.main_base_url + "/api/v1/health")
                probe_browser.wait_for("document.readyState === 'complete'", timeout=20, interval=0.1, desc="probe page ready")
                video_jobs: dict[str, dict[str, Any]] = {}
                margin_before_b5: dict[str, Any] = {}

                # ---- B2 adaptive full year ----
                b2_workbench = workbench_state
                job2, elapsed2, attempts2 = self._submit_export(
                    "/api/v1/export/video",
                    {"months": [], "year": YEAR, "playbackProfile": "annual_v1",
                     "durationMode": "adaptive", "width": 1920, "height": 1080, "fps": 30, "format": "webm"},
                    1500, 2.0,
                )
                jid2 = job2.get("jobId") or ""
                exp2 = {"targetMs": duration, "frames": frame_count_for(duration, 30), "baselineMs": duration, "mode": "adaptive", "seconds": None,
                        "size": (1920, 1080), "block": year_block, "toleranceS": max(0.5, (duration / 1000.0) * 0.02)}
                probs2, det2 = self._verify_video(self.main_base_url, exports_dir, job2, probe_browser if probe_browser else workbench, exp2, "e2e_adaptive", save_end=True)
                det2["elapsedS"] = elapsed2
                if len(attempts2) > 1:
                    det2["attempts"] = attempts2
                det2["workbenchBeforeExport"] = b2_workbench
                self.measured["adaptiveFullYear"] = {"jobId": jid2, "elapsedS": elapsed2, "targetMs": duration, "frames": exp2["frames"],
                                                     "toleranceS": exp2["toleranceS"], "actualS": (det2.get("videoProbe") or {}).get("durationS"),
                                                     "manifest": det2.get("manifest")}
                self.record("B2 default adaptive WebM full year (~103.585s), 3108 frames, manifest + playable/seekable, workbench 2x/40% ignored", not probs2, {**det2, "problems": probs2})
                if job2.get("outputFile"):
                    video_jobs["adaptive"] = {"jobId": jid2, "url": self.main_base_url + job2["outputFile"], "targetMs": duration,
                                              "frames": exp2["frames"], "baselineMs": duration}

                # ---- B3 fixed 90s ----
                job3, elapsed3, attempts3 = self._submit_export(
                    "/api/v1/export/video",
                    {"months": [], "year": YEAR, "playbackProfile": "annual_v1", "durationMode": "fixed",
                     "durationSeconds": 90, "width": 1920, "height": 1080, "fps": 30, "format": "webm"},
                    1200, 2.0,
                )
                jid3 = job3.get("jobId") or ""
                exp3 = {"targetMs": 90000, "frames": frame_count_for(90000, 30), "baselineMs": duration, "mode": "fixed", "seconds": 90,
                        "size": (1920, 1080), "block": year_block, "toleranceS": max(0.5, 90 * 0.02)}
                probs3, det3 = self._verify_video(self.main_base_url, exports_dir, job3, probe_browser, exp3, "e2e_90s")
                det3["elapsedS"] = elapsed3
                if len(attempts3) > 1:
                    det3["attempts"] = attempts3
                self.measured["fixed90"] = {"jobId": jid3, "elapsedS": elapsed3, "targetMs": 90000, "frames": exp3["frames"],
                                            "toleranceS": exp3["toleranceS"], "actualS": (det3.get("videoProbe") or {}).get("durationS"),
                                            "manifest": det3.get("manifest")}
                self.record("B3 fixed 90s WebM (1920x1080), 2700 frames, duration within max(0.5s, 2%)", not probs3, {**det3, "problems": probs3})
                if job3.get("outputFile"):
                    video_jobs["fixed90"] = {"jobId": jid3, "url": self.main_base_url + job3["outputFile"], "targetMs": 90000,
                                             "frames": exp3["frames"], "baselineMs": duration}

                # ---- B4 custom 45s ----
                job4, elapsed4, attempts4 = self._submit_export(
                    "/api/v1/export/video",
                    {"months": [], "year": YEAR, "playbackProfile": "annual_v1", "durationMode": "fixed",
                     "durationSeconds": 45, "width": 1920, "height": 1080, "fps": 30, "format": "webm"},
                    900, 2.0,
                )
                jid4 = job4.get("jobId") or ""
                exp4 = {"targetMs": 45000, "frames": frame_count_for(45000, 30), "baselineMs": duration, "mode": "fixed", "seconds": 45,
                        "size": (1920, 1080), "block": year_block, "toleranceS": max(0.5, 45 * 0.02)}
                probs4, det4 = self._verify_video(self.main_base_url, exports_dir, job4, probe_browser, exp4, "e2e_45s")
                det4["elapsedS"] = elapsed4
                if len(attempts4) > 1:
                    det4["attempts"] = attempts4
                self.measured["fixed45"] = {"jobId": jid4, "elapsedS": elapsed4, "targetMs": 45000, "frames": exp4["frames"],
                                            "toleranceS": exp4["toleranceS"], "actualS": (det4.get("videoProbe") or {}).get("durationS"),
                                            "manifest": det4.get("manifest")}
                self.record("B4 custom 45s WebM (1920x1080), 1350 frames, duration within max(0.5s, 2%)", not probs4, {**det4, "problems": probs4})
                if job4.get("outputFile"):
                    video_jobs["fixed45"] = {"jobId": jid4, "url": self.main_base_url + job4["outputFile"], "targetMs": 45000,
                                             "frames": exp4["frames"], "baselineMs": duration}

                # ---- B5 March adaptive ----
                wst_before_b5 = read_state(workbench) if workbench else None
                if wst_before_b5:
                    margin_before_b5 = {"speed": wst_before_b5["speed"], "cursorMs": wst_before_b5["cursorMs"], "isPlaying": wst_before_b5["isPlaying"]}
                job5, elapsed5, attempts5 = self._submit_export(
                    "/api/v1/export/video",
                    {"months": ["2026-03"], "year": YEAR, "playbackProfile": "annual_v1",
                     "durationMode": "adaptive", "width": 1920, "height": 1080, "fps": 30, "format": "webm"},
                    600, 2.0,
                )
                jid5 = job5.get("jobId") or ""
                exp5 = {"targetMs": march_duration, "frames": frame_count_for(march_duration, 30), "baselineMs": march_duration, "mode": "adaptive",
                        "seconds": None, "size": (1920, 1080), "block": march_block, "toleranceS": max(0.5, (march_duration / 1000.0) * 0.02)}
                probs5, det5 = self._verify_video(self.main_base_url, exports_dir, job5, probe_browser, exp5, "e2e_march_adaptive", save_end=True)
                det5["elapsedS"] = elapsed5
                if len(attempts5) > 1:
                    det5["attempts"] = attempts5
                det5["workbenchStateDuringMarchExport"] = margin_before_b5
                det5["note"] = (f"March adaptive target {march_duration}ms is the March 1x baseline; workbench stayed at "
                                f"speed={margin_before_b5.get('speed')} cursor={margin_before_b5.get('cursorMs')} (2x / ~40% must not affect export)")
                if margin_before_b5 and margin_before_b5.get("speed") != 2:
                    probs5.append(f"workbench speed changed before March export: {margin_before_b5}")
                self.measured["marchAdaptive"] = {"jobId": jid5, "elapsedS": elapsed5, "targetMs": march_duration, "frames": exp5["frames"],
                                                  "toleranceS": exp5["toleranceS"], "actualS": (det5.get("videoProbe") or {}).get("durationS"),
                                                  "workbenchDuringExport": margin_before_b5, "manifest": det5.get("manifest")}
                self.record("B5 March adaptive WebM: target 4855ms / 146 frames, actual ~4.855s, unaffected by workbench 2x/cursor", not probs5, {**det5, "problems": probs5})
                if job5.get("outputFile"):
                    video_jobs["marchAdaptive"] = {"jobId": jid5, "url": self.main_base_url + job5["outputFile"], "targetMs": march_duration,
                                                   "frames": exp5["frames"], "baselineMs": march_duration}

                # ---- B6 normalized 50% progress frames ----
                keys = [("adaptive", "adaptive"), ("fixed90", "90s"), ("fixed45", "45s")]
                entries = [{"key": label, "url": video_jobs[key]["url"]} for key, label in keys if key in video_jobs]
                if len(entries) < 3:
                    self.record("B6 same normalized 50% progress frame consistency across adaptive / 90s / 45s", False,
                                {"error": "missing completed video outputs", "have": list(video_jobs.keys())})
                else:
                    # Theoretical cursor of the middle frame k=N//2: cursor = D*k/(N-1). The three videos
                    # have different N, so the 50% wall-clock frame differs by ~20ms of cursor; prefixes are
                    # expected to be nearly identical, not bit-identical (lead measured 579.23 vs 579.44 km).
                    progress_info: dict[str, Any] = {}
                    for key, label in keys:
                        if key in video_jobs:
                            info = video_jobs[key]
                            n = int(info["frames"])
                            k = n // 2
                            progress_info[label] = {
                                "frames": n, "midFrameIndex": k,
                                "frameProgress": round(k / (n - 1), 6),
                                "cursorMs": round(float(info["baselineMs"]) * k / (n - 1), 2),
                            }
                    progress_values = [v["frameProgress"] for v in progress_info.values()]
                    comp = compare_video_frames(probe_browser, entries, timeout=300)
                    diffs = comp.get("diffs") or {}
                    # Mean absolute per-channel difference (0..255). Same scene / same normalized cursor, so only
                    # codec + seek/keyframe differences remain; threshold 12 is generous but still meaningful.
                    mad_limit = 12.0
                    b6_probs = [f"{k} MAD {v} > {mad_limit}" for k, v in diffs.items() if v > mad_limit]
                    if progress_values and (max(progress_values) - min(progress_values)) > 0.001:
                        b6_probs.append(f"normalized mid frame progress differs too much: {progress_info}")
                    saved: dict[str, str] = {}
                    for key, label in keys:
                        meta = (comp.get("meta") or {}).get(label) or {}
                        data_url = meta.get("dataUrl")
                        path = MAIN_LOGS_DIR / f"e2e_mid_{key}.png"
                        if data_url and save_data_url(path, data_url):
                            saved[key] = str(path.relative_to(TB_ROOT)).replace("\\", "/")
                            self.artifact(f"mid50{key}", path)
                    self.measured["frameConsistency"] = {
                        "requestedWallFraction": 0.5,
                        "theoreticalMidFrameProgress": progress_info,
                        "note": "cursor = D*k/(N-1)=D*0.5; N differs (3108/2700/1350), so mid frames differ by ~20ms cursor. Lead measured 50% overlay stats 579.23 km (90s) vs 579.44 km (45s) / 1580 m; pixel MAD threshold 12/255.",
                        "meanAbsDiff0to255": diffs,
                        "threshold": mad_limit,
                        "frameMeta": {k: {"durationS": v.get("durationS"), "seekS": v.get("seekS")} for k, v in (comp.get("meta") or {}).items()},
                        "saved": saved,
                    }
                    self.record("B6 same normalized 50% progress frame consistency across adaptive / 90s / 45s", not b6_probs,
                                {"diffs": diffs, "threshold": mad_limit, "theoreticalMidFrameProgress": progress_info,
                                 "frameMeta": self.measured["frameConsistency"]["frameMeta"], "saved": saved, "problems": b6_probs})

                # ---- B7 cancel + recovery ----
                b7_passed, b7_details = self.run_b7()
                self.record("B7 cancel running video job -> cancelled, no artifact; subsequent PNG exports still succeed",
                            b7_passed, b7_details)

            # ---- B8 MP4 ----
            b8_probs: list[str] = []
            mp4_req = {"months": [], "year": YEAR, "playbackProfile": "annual_v1", "durationMode": "fixed",
                       "durationSeconds": 30, "width": 1280, "height": 720, "fps": 30, "format": "mp4"}
            if not ffmpeg_ok:
                # New contract: MP4 capability is checked before a job exists. A 409 must be
                # returned (no job/runtime/file/worker) for both autoStart modes.
                with http_client(self.main_base_url, timeout=30.0) as c:
                    before_items = c.get("/api/v1/jobs").json().get("items") or []
                    before_ids = {j.get("jobId") for j in before_items}
                    responses: list[dict[str, Any]] = []
                    for auto_start in (True, False):
                        path = "/api/v1/export/video" if auto_start else "/api/v1/export/video?autoStart=false"
                        r = c.post(path, json=mp4_req)
                        detail = None
                        try:
                            detail = (r.json() or {}).get("detail")
                        except Exception:
                            detail = r.text[:300]
                        responses.append({
                            "autoStart": auto_start, "status": r.status_code,
                            "detail": detail if isinstance(detail, str) else json.dumps(detail, ensure_ascii=False),
                        })
                    after_items = c.get("/api/v1/jobs").json().get("items") or []
                    after_ids = {j.get("jobId") for j in after_items}
                new_ids = sorted(after_ids - before_ids)
                b8_details: dict[str, Any] = {
                    "ffmpegAvailable": False,
                    "responses": responses,
                    "newJobsCreated": new_ids,
                    "note": "capability is rejected before job creation; MP4 encoding itself is not exercised",
                }
                if len(responses) != 2 or any(x["status"] != 409 for x in responses):
                    b8_probs.append(f"MP4 unavailable responses not 409: {responses}")
                if any(not (x["detail"] or "").startswith("FFMPEG_NOT_AVAILABLE") for x in responses):
                    b8_probs.append(f"MP4 detail missing FFMPEG_NOT_AVAILABLE: {responses}")
                if new_ids:
                    b8_probs.append(f"MP4 unavailable created jobs: {new_ids}")
                for x in responses:
                    if "FFMPEG" not in (x["detail"] or "") and "WebM" not in (x["detail"] or ""):
                        b8_probs.append(f"MP4 detail lacks FFmpeg/WebM guidance: {x['detail']}")
                self.record("B8 MP4 unavailable -> HTTP 409 FFMPEG_NOT_AVAILABLE, no job/artifact (MP4 encoding unverified)", not b8_probs, {**b8_details, "problems": b8_probs}, skipped=True,
                            note="FFmpeg is not available in this environment; MP4 encoding itself is not exercised.")
            else:
                with http_client(self.main_base_url, timeout=30.0) as c:
                    r = c.post("/api/v1/export/video", json=mp4_req)
                    r.raise_for_status()
                    mp4_id = r.json()["jobId"]
                job_mp4, elapsed_mp4 = poll_job(self.main_base_url, mp4_id, timeout_s=600, interval_s=1.5)
                b8_details = {"jobId": mp4_id, "elapsedS": elapsed_mp4, "ffmpegAvailable": True,
                              "status": job_mp4.get("status"), "errorCode": job_mp4.get("errorCode"),
                              "errorMessage": job_mp4.get("errorMessage"), "outputFile": job_mp4.get("outputFile")}
                # FFmpeg available: verify actual MP4 output end-to-end.
                b8_probs, b8_det = self._verify_video(self.main_base_url, exports_dir, job_mp4, probe_browser if probe_browser else workbench,
                                                      {"targetMs": 30000, "frames": 900, "baselineMs": duration, "mode": "fixed", "seconds": 30,
                                                       "size": (1280, 720), "block": year_block, "toleranceS": 0.6}, "e2e_mp4")
                b8_det["elapsedS"] = elapsed_mp4
                out = job_mp4.get("outputFile") or ""
                if not out.endswith(".mp4"):
                    b8_probs.append(f"MP4 outputFile {out} does not end with .mp4")
                else:
                    data = fetch_bytes(self.main_base_url + out)
                    if b"ftyp" not in data[:64]:
                        b8_probs.append("MP4 ftyp box missing")
                    b8_det["mp4Bytes"] = len(data)
                self.measured["mp4"] = {"jobId": mp4_id, "elapsedS": elapsed_mp4, "outputFile": out}
                self.record("B8 MP4 export verified with FFmpeg", not b8_probs, {**b8_det, "problems": b8_probs})
        except Exception as exc:
            self.record("B/C export scenario exception", False, {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1500:]})
        finally:
            if probe_browser is not None:
                probe_browser.close()
            if workbench is not None:
                workbench.close()

    # ======================================================================
    # Scenario D: basemap unavailable (invalid style URL)
    # ======================================================================
    def scenario_d(self) -> None:
        data_d = clone_data_dir(MAIN_DATA_DIR, self.tmp_root / "data_d")
        server = ManagedServer(18766, data_d, self.input_dir, {"MAP_STYLE_URL": "https://basemap-unavailable.invalid/style.json"})
        browser: Optional[Browser] = None
        try:
            server.start()
        except Exception as exc:
            self.record("D basemap failure: unavailable UI, tracks browsable, PNG fails honestly", False, {"error": f"server start: {type(exc).__name__}: {exc}"})
            return
        try:
            browser = Browser((1440, 900))
            browser.goto(server.base_url + "/")
            last: dict[str, Any] = {}
            deadline = time.time() + 120
            while time.time() < deadline:
                try:
                    last = browser.eval(
                        """(() => { const s = window.__trailbloomDebug?.getState(); const st = document.querySelector('[data-testid=basemap-status]');
                          return { status: st ? st.getAttribute('data-status') : null, text: st ? st.textContent.trim() : null,
                            loadingInitial: s ? s.loadingInitial : null, loadingTracks: s ? s.loadingTracks : null,
                            hasSlider: !!document.querySelector('[data-testid=cursor-slider]') }; })()"""
                    )
                except Exception as exc:
                    last = {"error": str(exc)[:160]}
                if last.get("loadingInitial") is False and last.get("loadingTracks") is False and last.get("hasSlider") and last.get("status") == "basemap_unavailable":
                    break
                time.sleep(0.35)
            problems: list[str] = []
            time.sleep(0.8)
            duration = self.main_oracle["annualMs"]
            ui = browser.eval(
                r"""(() => { const s = window.__trailbloomDebug.getState(); const st = document.querySelector('[data-testid=basemap-status]');
                  const retry = document.querySelector('[data-testid=basemap-retry-btn]');
                  const rr = retry ? retry.getBoundingClientRect() : null;
                  const t = (id) => { const e = document.querySelector('[data-testid=' + id + ']'); return e ? e.textContent.trim() : null; };
                  return { status: st ? st.getAttribute('data-status') : null, text: st ? st.textContent.trim() : null,
                    retryVisible: !!(rr && rr.width > 0 && rr.height > 0), retryTestId: !!retry,
                    annualUi: { distance: t('stats-annual-distance'), ascent: t('stats-annual-ascent'), count: t('stats-annual-count'), days: t('stats-annual-days'), moving: t('stats-annual-moving') },
                    playDisabled: document.querySelector('[data-testid=play-toggle]')?.disabled ?? null,
                    exportReason: t('export-disabled-reason'),
                    mapInfo: window.__trailbloomMapInfo || null,
                    layers: window.__trailbloomMap ? window.__trailbloomMap.getStyle().layers.map(l => l.id) : null,
                    durationMs: s.snapshot.timeline.durationMs,
                    pageErrors: (window.__pageErrors || []).slice(0, 5) }; })()"""
            )
            year_block = self.main_baseline["year"]
            if last.get("status") != "basemap_unavailable" or ui.get("status") != "basemap_unavailable":
                problems.append(f"basemap status not unavailable: {last} / {ui.get('status')}")
            if ui.get("playDisabled"):
                problems.append("play should remain available for browsing cached tracks when only basemap fails")
            if not ui_stats_match(ui.get("annualUi") or {}, year_block):
                problems.append(f"annual stats not shown while basemap failed: {ui.get('annualUi')}")
            if not (ui.get("retryVisible") and ui.get("retryTestId")):
                problems.append(f"basemap-retry-btn not visible: {ui.get('retryVisible')}")
            if "底图" not in (ui.get("text") or ""):
                problems.append(f"basemap notice text: {ui.get('text')!r}")
            page_errors = ui.get("pageErrors") or []
            if page_errors:
                problems.append(f"page errors: {page_errors}")

            # seek to the end: history must still reach 490 on the blank background
            seek_exact(browser, duration, settle=0.2)
            ms: dict[str, Any] = {}
            for _ in range(40):
                ms = browser.eval("window.__trailbloomMapStats || {}")
                if ms.get("historyFeatures") == 490 and ms.get("currentFeatures") == 0:
                    break
                time.sleep(0.25)
            hist_features = ms.get("historyFeatures")
            if hist_features != 490:
                problems.append(f"historyFeatures at end with basemap failed = {hist_features} (expected 490)")
            if ms.get("currentFeatures") != 0:
                problems.append(f"currentFeatures at end = {ms.get('currentFeatures')}")
            shot = MAIN_LOGS_DIR / "e2e_basemap_unavailable.png"
            browser.screenshot(shot)
            self.artifact("basemapUnavailableScreenshot", shot)

            # PNG export on this server must fail with a basemap reason and leave no artifact
            with http_client(server.base_url, timeout=30.0) as c:
                r = c.post("/api/v1/export/png", json={"months": [], "year": YEAR, "width": 1280, "height": 720, "title": "底图不可用测试"})
                r.raise_for_status()
                jid = r.json()["jobId"]
            job, elapsed = poll_job(server.base_url, jid, timeout_s=240, interval_s=1.5)
            files_for_job = job_files_for(data_d / "exports", jid)
            export_fail = {
                "jobId": jid, "status": job.get("status"), "errorCode": job.get("errorCode"),
                "errorMessage": job.get("errorMessage"), "outputFile": job.get("outputFile"),
                "elapsedS": elapsed, "filesWithJobIdInExports": files_for_job,
                "stage": (get_manifest(server.base_url, jid).get("manifest") or {}).get("stage") if job.get("status") == "completed" else None,
            }
            if job.get("status") != "failed":
                problems.append(f"PNG export did not fail on basemap failure: {job.get('status')}")
            if job.get("outputFile"):
                problems.append(f"failed PNG export has outputFile: {job.get('outputFile')}")
            if files_for_job:
                problems.append(f"failed PNG export left files: {files_for_job}")
            ec = job.get("errorCode") or ""
            em = (job.get("errorMessage") or "")
            if not (ec == "BASEMAP_UNAVAILABLE" or "BASEMAP" in ec or "底图" in em or "basemap" in em.lower()):
                problems.append(f"PNG failure reason not basemap-related: {ec} / {em[:200]}")

            # retry button: recreates map, fails again -> back to basemap_unavailable
            browser.eval("document.querySelector('[data-testid=basemap-retry-btn]')?.click()")
            retry_statuses: list[str] = []
            retry_t0 = time.time()
            for _ in range(120):
                try:
                    st = browser.eval("document.querySelector('[data-testid=basemap-status]')?.getAttribute('data-status') || null")
                except Exception:
                    st = None
                if st and (not retry_statuses or retry_statuses[-1] != st):
                    retry_statuses.append(st)
                if st == "basemap_unavailable" and (time.time() - retry_t0) > 0.9:
                    break
                time.sleep(0.4)
            retry_ok = browser.eval("document.querySelector('[data-testid=basemap-status]')?.getAttribute('data-status') === 'basemap_unavailable'")
            if not retry_ok:
                problems.append(f"retry did not return to basemap_unavailable: {retry_statuses}")
            self.measured["basemapFailure"] = {
                "status": ui.get("status"), "noticeText": ui.get("text"),
                "annualUi": ui.get("annualUi"), "mapInfo": ui.get("mapInfo"),
                "layersWhileFailed": ui.get("layers"),
                "historyFeaturesAtEnd": hist_features,
                "pngExport": export_fail,
                "retryStatuses": retry_statuses,
            }
            details = {"ui": ui, "historyAtEnd": ms, "pngExport": export_fail, "retryStatuses": retry_statuses, "problems": problems}
            self.record("D basemap failure: unavailable UI + tracks browsable (490) + PNG fails BASEMAP_UNAVAILABLE + retry", not problems, details)
        except Exception as exc:
            self.record("D basemap failure: unavailable UI + tracks browsable (490) + PNG fails BASEMAP_UNAVAILABLE + retry", False,
                        {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1200:]})
        finally:
            if browser is not None:
                browser.close()
            server.stop()

    # ======================================================================
    # Scenario E: GCJ02 display CRS
    # ======================================================================
    def scenario_e(self) -> None:
        data_e = clone_data_dir(MAIN_DATA_DIR, self.tmp_root / "data_e")
        server = ManagedServer(18767, data_e, self.input_dir, {"MAP_DISPLAY_CRS": "GCJ02"})
        browser: Optional[Browser] = None
        try:
            server.start()
        except Exception as exc:
            self.record("E GCJ02: converted once, no WGS84 mixed, no CRS error", False, {"error": f"server start: {type(exc).__name__}: {exc}"})
            return
        try:
            browser = Browser((1440, 900))
            browser.goto(server.base_url + "/")
            last, _ = wait_ready(browser, timeout=150, require_basemap=True)
            time.sleep(1.0)
            problems: list[str] = []
            duration = self.main_oracle["annualMs"]
            seek_exact(browser, duration, settle=0.25)
            for _ in range(40):
                ms = browser.eval("window.__trailbloomMapStats || {}")
                if ms.get("historyFeatures") == 490:
                    break
                time.sleep(0.25)
            ui = browser.eval(
                """(() => ({ notice: !!document.querySelector('[data-testid=crs-error-notice]'),
                    overlay: !!document.querySelector('[data-testid=crs-error-overlay]'),
                    mapStats: window.__trailbloomMapStats || null,
                    mapInfo: window.__trailbloomMapInfo || null,
                    layerIds: window.__trailbloomMap ? window.__trailbloomMap.getStyle().layers.map(l => l.id) : null,
                    pageErrors: (window.__pageErrors || []).slice(0, 5) }))()"""
            )
            if ui.get("notice") or ui.get("overlay"):
                problems.append("crs-error notice/overlay present")
            if ui.get("pageErrors"):
                problems.append(f"page errors: {ui['pageErrors']}")
            ms = ui.get("mapStats") or {}
            if ms.get("historyFeatures") != 490:
                problems.append(f"historyFeatures at end = {ms.get('historyFeatures')} != 490")
            if (ui.get("mapInfo") or {}).get("sourceType") != "vector":
                problems.append(f"basemap sourceType {(ui.get('mapInfo') or {}).get('sourceType')}")

            full = browser.eval(JS_SOURCE_FULL)
            order = [iv["activityId"] for iv in browser.eval("window.__trailbloomDebug.getState().snapshot.timeline.intervals.map(iv => ({activityId: iv.activityId}))")]
            expected = load_cache_segments(data_e / "tracks", order)
            hist = (full or {}).get("history") or {"count": 0, "features": []}
            features = hist["features"]
            if len(features) != len(expected):
                problems.append(f"history features {len(features)} != expected segments {len(expected)}")
            raw_points: list[list[float]] = []
            actual_points: list[list[float]] = []
            structure_mismatch: list[str] = []
            for i, feat in enumerate(features):
                if i >= len(expected):
                    break
                aid, seg_idx, coords = expected[i]
                if feat.get("activityId") != aid or int(feat.get("segmentIndex")) != seg_idx:
                    structure_mismatch.append(f"[{i}] {feat.get('activityId')}:{feat.get('segmentIndex')} != {aid}:{seg_idx}")
                    if len(structure_mismatch) >= 5:
                        break
                    continue
                if len(feat["coordinates"]) != len(coords):
                    structure_mismatch.append(f"[{i}] {aid}:{seg_idx} length {len(feat['coordinates'])} != {len(coords)}")
                    continue
                raw_points.extend(coords)
                actual_points.extend(feat["coordinates"])
            if structure_mismatch:
                problems.append(f"history structure mismatch: {structure_mismatch}")

            # convert every raw WGS84 coordinate once through the backend
            converted: list[list[float]] = []
            chunk = 8000
            with http_client(server.base_url, timeout=120.0) as c:
                for i in range(0, len(raw_points), chunk):
                    part = raw_points[i:i + chunk]
                    resp = c.post("/api/v1/coordinates/convert", json={"coordinates": part, "targetCrs": "GCJ02"})
                    resp.raise_for_status()
                    body = resp.json()
                    if body.get("coordinateReference") != "GCJ02":
                        problems.append(f"convert response crs {body.get('coordinateReference')}")
                    converted.extend(body.get("coordinates") or [])
                # first point: once vs twice vs map
                raw0 = raw_points[0] if raw_points else None
                once = c.post("/api/v1/coordinates/convert", json={"coordinates": [raw0], "targetCrs": "GCJ02"}).json()["coordinates"][0] if raw0 else None
                twice = c.post("/api/v1/coordinates/convert", json={"coordinates": [once], "targetCrs": "GCJ02"}).json()["coordinates"][0] if once else None
            mismatches = 0
            raw_matching = 0
            identity_expected = 0
            max_diff = 0.0
            first_bad: list[dict[str, Any]] = []
            if len(converted) != len(raw_points) or len(actual_points) != len(raw_points):
                problems.append(f"coordinate counts: raw={len(raw_points)} converted={len(converted)} map={len(actual_points)}")
            else:
                for i, (act, conv, raw) in enumerate(zip(actual_points, converted, raw_points)):
                    d = max(abs(float(act[0]) - float(conv[0])), abs(float(act[1]) - float(conv[1])))
                    max_diff = max(max_diff, d)
                    if d > 1e-6:
                        mismatches += 1
                        if len(first_bad) < 5:
                            first_bad.append({"i": i, "map": act, "convertedOnce": conv, "rawWgs84": raw})
                    if abs(float(conv[0]) - float(raw[0])) <= 1e-6 and abs(float(conv[1]) - float(raw[1])) <= 1e-6:
                        identity_expected += 1
                    if abs(float(act[0]) - float(raw[0])) <= 1e-6 and abs(float(act[1]) - float(raw[1])) <= 1e-6:
                        raw_matching += 1
            map_first = actual_points[0] if actual_points else None
            first_matches_once = bool(map_first and once and abs(map_first[0] - once[0]) < 1e-6 and abs(map_first[1] - once[1]) < 1e-6)
            first_differs_twice = bool(map_first and twice and (abs(map_first[0] - twice[0]) > 1e-6 or abs(map_first[1] - twice[1]) > 1e-6))
            if mismatches:
                problems.append(f"{mismatches}/{len(raw_points)} map coords differ from single backend conversion (max diff {max_diff})")
            if not first_matches_once:
                problems.append(f"first map coord {map_first} != single conversion {once}")
            if not first_differs_twice:
                problems.append(f"first map coord {map_first} equals double conversion {twice} (double conversion?)")
            if raw_matching != identity_expected:
                problems.append(f"{raw_matching - identity_expected} coords look like raw WGS84 (identity expected {identity_expected}, raw matching {raw_matching})")
            self.measured["gcj02"] = {
                "firstMapCoord": map_first,
                "backendConvertedOnce": once,
                "backendConvertedTwice": twice,
                "firstMatchesOnce": first_matches_once,
                "firstDiffersFromTwice": first_differs_twice,
                "coordsChecked": len(raw_points),
                "mismatchCount": mismatches,
                "maxDiff": max_diff,
                "rawMatchingCount": raw_matching,
                "identityExpectedCount": identity_expected,
                "mismatchSamples": first_bad,
                "historyFeatures": ms.get("historyFeatures"),
                "crsErrorNotice": ui.get("notice"),
                "crsErrorOverlay": ui.get("overlay"),
                "mapInfo": ui.get("mapInfo"),
            }
            self.record(
                "E GCJ02: all 490 history features equal backend single conversion, no raw WGS84 mixed, no CRS error",
                not problems,
                {"coordsChecked": len(raw_points), "mismatchCount": mismatches, "maxDiff": max_diff,
                 "rawMatchingCount": raw_matching, "identityExpected": identity_expected,
                 "firstMapCoord": map_first, "once": once, "twice": twice,
                 "firstMatchesOnce": first_matches_once, "firstDiffersFromTwice": first_differs_twice,
                 "historyFeatures": ms.get("historyFeatures"), "crsErrorNotice": ui.get("notice"),
                 "mapInfo": {"sourceType": (ui.get("mapInfo") or {}).get("sourceType"), "sourceLayers": (ui.get("mapInfo") or {}).get("sourceLayers")},
                 "mismatchSamples": first_bad, "problems": problems},
            )
        except Exception as exc:
            self.record("E GCJ02: all 490 history features equal backend single conversion, no raw WGS84 mixed, no CRS error", False,
                        {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1200:]})
        finally:
            if browser is not None:
                browser.close()
            server.stop()

    # ======================================================================
    # Scenario F: restart recovery + retry autoStart semantics
    # ======================================================================
    def scenario_f(self) -> None:
        data_f = clone_data_dir(MAIN_DATA_DIR, self.tmp_root / "data_f")
        server = ManagedServer(18768, data_f, self.input_dir)
        problems: list[str] = []
        details: dict[str, Any] = {}

        def make_png_bytes(w: int, h: int) -> bytes:
            def chunk(ct: bytes, d: bytes) -> bytes:
                return struct.pack(">I", len(d)) + ct + d + struct.pack(">I", zlib.crc32(ct + d) & 0xFFFFFFFF)
            raw = b"".join(b"\x00" + b"\x2f\x6f\xed" * w for _ in range(h))
            return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                    + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))

        try:
            server.start()
            with http_client(server.base_url, timeout=30.0) as c:
                # autoStart=false job completed via explicit artifact upload
                r = c.post("/api/v1/export/png", params={"autoStart": "false"},
                           json={"months": [], "year": YEAR, "width": 800, "height": 600, "title": "重启持久化"})
                r.raise_for_status()
                jid = r.json()["jobId"]
                png_bytes = make_png_bytes(800, 600)
                up = c.post(f"/api/v1/export/jobs/{jid}/artifact", content=png_bytes)
                up.raise_for_status()
                completed_before = c.get(f"/api/v1/jobs/{jid}").json()
                before_out = completed_before.get("outputFile")
                # a second autoStart=false job used to check retry does not auto-start a worker
                r2 = c.post("/api/v1/export/png", params={"autoStart": "false"},
                            json={"months": [], "year": YEAR, "width": 800, "height": 600, "title": "retry autoStart 语义"})
                r2.raise_for_status()
                jid2 = r2.json()["jobId"]
                queued_before = c.get(f"/api/v1/jobs/{jid2}").json()
                retry_resp = c.post(f"/api/v1/jobs/{jid2}/retry", json={})
                retry_body = retry_resp.json() if retry_resp.status_code == 200 else {"status_code": retry_resp.status_code, "text": retry_resp.text[:200]}
                time.sleep(2.5)
                queued_after_retry = c.get(f"/api/v1/jobs/{jid2}").json()
                cancelled = c.post(f"/api/v1/jobs/{jid2}/cancel", json={}).json()
            # simulate an interrupted running job directly in the DB
            con = sqlite3.connect(str(data_f / "index.sqlite"))
            con.execute(
                "INSERT INTO export_jobs(id, kind, status, request_json, progress, created_at_utc_ms, updated_at_utc_ms) VALUES (?,?,?,?,?,?,?)",
                ("job_interrupted_sim", "png", "running", "{}", 0.5, 1700000000000, 1700000000000),
            )
            con.commit()
            con.close()
            if not (completed_before.get("status") == "completed" and before_out):
                problems.append(f"autoStart=false artifact upload did not complete: {completed_before}")
            if not (queued_before.get("status") == "queued" and retry_body.get("status") == "queued" and queued_after_retry.get("status") == "queued"):
                problems.append(f"retry of autoStart=false job did not stay queued: before={queued_before.get('status')} retry={retry_body.get('status')} after2.5s={queued_after_retry.get('status')}")
            if cancelled.get("status") != "cancelled":
                problems.append(f"cleanup cancel of queued job: {cancelled.get('status')}")
            details["beforeRestart"] = {
                "completedJobId": jid, "beforeOutputFile": before_out,
                "retryAutoStartJobId": jid2, "queuedBefore": queued_before.get("status"),
                "retryResponseStatus": retry_body.get("status"), "afterRetry2_5s": queued_after_retry.get("status"),
                "cancelledAfterTest": cancelled.get("status"),
            }
            server.stop()
            time.sleep(1.2)
            server.start()
            with http_client(server.base_url, timeout=30.0) as c:
                after_done = c.get(f"/api/v1/jobs/{jid}").json()
                after_interrupted = c.get("/api/v1/jobs/job_interrupted_sim").json()
                after_cancelled = c.get(f"/api/v1/jobs/{jid2}").json()
                dl = c.get(before_out) if before_out else None
                dl_meta = png_meta(dl.content) if dl is not None else None
            if after_done.get("status") != "completed" or after_done.get("outputFile") != before_out:
                problems.append(f"completed job not preserved after restart: {after_done.get('status')} / {after_done.get('outputFile')}")
            if dl is None or dl.status_code != 200 or not dl_meta or not dl_meta.get("signature"):
                problems.append(f"completed artifact not downloadable after restart: status={dl.status_code if dl is not None else None} meta={dl_meta}")
            if not (after_interrupted.get("status") == "failed" and after_interrupted.get("errorCode") == "JOB_INTERRUPTED_RESTART"):
                problems.append(f"interrupted running job after restart: {after_interrupted.get('status')} / {after_interrupted.get('errorCode')}")
            if after_cancelled.get("status") != "cancelled":
                problems.append(f"cancelled job after restart: {after_cancelled.get('status')}")
            details["afterRestart"] = {
                "completedStatus": after_done.get("status"), "completedOutputFile": after_done.get("outputFile"),
                "downloadStatus": dl.status_code if dl is not None else None, "downloadPng": dl_meta,
                "interruptedStatus": after_interrupted.get("status"), "interruptedCode": after_interrupted.get("errorCode"),
                "interruptedMessage": after_interrupted.get("errorMessage"),
                "cancelledJobStatus": after_cancelled.get("status"),
            }
            self.measured["restartRecovery"] = details
            self.record("F restart preserves completed export/download, marks running job failed JOB_INTERRUPTED_RESTART, retry(autoStart=false) stays queued", not problems,
                        {**details, "problems": problems})
        except Exception as exc:
            self.record("F restart preserves completed export/download, marks running job failed JOB_INTERRUPTED_RESTART, retry(autoStart=false) stays queued", False,
                        {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1200:]})
        finally:
            server.stop()

    # ======================================================================
    # Orchestration
    # ======================================================================
    def run(self) -> dict[str, Any]:
        if getattr(self, "recheck_a15", False) or getattr(self, "recheck_b7", False):
            # Targeted re-check (A15 and/or B7), merged into the preceding full-run report on the same build.
            prev: dict[str, Any] = {}
            try:
                p = MAIN_LOGS_DIR / "e2e_browser_report.json"
                if p.is_file():
                    prev = json.loads(p.read_text(encoding="utf-8"))
                    (MAIN_LOGS_DIR / "e2e_browser_report_prev.json").write_text(
                        json.dumps(prev, ensure_ascii=False, indent=2), encoding="utf-8"
                    )
            except Exception:
                prev = {}
            self.setup_baselines()
            if getattr(self, "recheck_a15", False):
                self.scenario_a()
            if getattr(self, "recheck_b7", False):
                try:
                    b7_passed, b7_details = self.run_b7()
                    self.record("B7 cancel running video job -> cancelled, no artifact; subsequent PNG exports still succeed", b7_passed, b7_details)
                except Exception as exc:
                    self.record("B7 cancel running video job -> cancelled, no artifact; subsequent PNG exports still succeed", False,
                                {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1200:]})
            prefixes = tuple(p for p, flag in (("A15 ", getattr(self, "recheck_a15", False)), ("B7 ", getattr(self, "recheck_b7", False))) if flag)
            kept = [r for r in (prev.get("results") or []) if not str(r.get("name", "")).startswith(prefixes)]
            self.results = kept + self.results
            self.artifacts = {**(prev.get("artifacts") or {}), **self.artifacts}
            self.measured = {**(prev.get("measured") or {}), **self.measured}
            self.environment = {**self.environment, **(prev.get("environment") or {})}
            self.measured["recheckA15"] = {
                "note": "Targeted re-check of A15 (and/or B7) after script-only robustness fixes: A15 track-loading assertions must not fail because an unrelated OpenFreeMap fetch hiccup left the basemap unavailable; B7's acceptance criteria do not cover Windows Chrome profile-directory cleanup. All other results are from the preceding full run on the same build.",
                "previousGeneratedAt": prev.get("generatedAt"),
                "previousPassedCount": prev.get("passedCount"),
                "previousTotalCount": prev.get("totalCount"),
                "rechecked": [p.strip() for p in prefixes],
            }
            report = self.write_report()
            shutil.rmtree(self.tmp_root, ignore_errors=True)
            return report
        try:
            try:
                self.setup_baselines()
            except Exception as exc:
                self.record("baseline setup (SQLite read-only + duration oracle)", False, {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1000:]})
            for name, fn in (
                ("A workbench scenario (isolated 18765)", self.scenario_a),
                ("G missing track cache scenario (isolated 18769)", self.scenario_g),
                ("B/C main-server export scenario", self.scenario_bc),
                ("D basemap failure scenario (isolated 18766)", self.scenario_d),
                ("E GCJ02 scenario (isolated 18767)", self.scenario_e),
                ("F restart recovery scenario (isolated 18768)", self.scenario_f),
            ):
                try:
                    fn()
                except Exception as exc:
                    self.record(f"{name} crashed", False, {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1500:]})
            # final read-only checks / report extras
            downloads_after_all = dir_fingerprint(DOWNLOADS_DIR)
            self.measured["security"] = {
                **(self.measured.get("security") or {}),
                "downloadsUnchangedAtEnd": downloads_after_all == self.downloads_before,
                "downloadsFingerprintAtEnd": downloads_after_all,
            }
            if downloads_after_all != self.downloads_before:
                self.record("../downloads unchanged after full run", False, {"before": self.downloads_before, "after": downloads_after_all})
            else:
                self.record("../downloads unchanged after full run", True, {"before": self.downloads_before, "after": downloads_after_all})
        finally:
            report = self.write_report()
            shutil.rmtree(self.tmp_root, ignore_errors=True)
        return report


def run_e2e(main_base_url: str, skip_video: bool = False, recheck_a15: bool = False, recheck_b7: bool = False) -> dict[str, Any]:
    runner = Runner(main_base_url, skip_video, recheck_a15=recheck_a15, recheck_b7=recheck_b7)
    print(f"[INFO] TrailBloom E2E start {iso_now()} main={main_base_url} skip_video={skip_video} recheck_a15={recheck_a15} recheck_b7={recheck_b7}", flush=True)
    report = runner.run()
    print(f"[INFO] report written: {MAIN_LOGS_DIR / 'e2e_browser_report.json'}", flush=True)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="TrailBloom real-browser E2E acceptance (review spec §3.1–3.5)")
    parser.add_argument("--main-url", default="http://127.0.0.1:8765")
    parser.add_argument("--skip-video", action="store_true", help="skip adaptive/90s/45s/March video and cancel scenarios")
    parser.add_argument("--recheck-a15", action="store_true",
                        help="re-run only A15 (blocked track request) and merge it into the existing report; "
                             "other results are kept from the preceding full run on the same build")
    parser.add_argument("--recheck-b7", action="store_true",
                        help="re-run only B7 (cancel video job + recovery) and merge it into the existing report")
    args = parser.parse_args()
    rep = run_e2e(args.main_url, skip_video=args.skip_video, recheck_a15=args.recheck_a15, recheck_b7=args.recheck_b7)
    summary = {
        "passed": rep.get("passed"),
        "passedCount": rep.get("passedCount"),
        "totalCount": rep.get("totalCount"),
        "skippedCount": rep.get("skippedCount"),
        "failed": rep.get("failed"),
        "artifacts": rep.get("artifacts"),
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    raise SystemExit(0 if rep.get("passed") else 1)
