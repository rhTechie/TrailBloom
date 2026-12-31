"""ExportService: PNG / WebM / MP4 export jobs (sections 8, 15.7, 15.8; review spec 3.6).

- POST /api/v1/export/png and /api/v1/export/video create queued jobs and return jobId.
- Jobs are rendered in a real headless Chromium browser via CDP (websockets from uvicorn[standard])
  OR driven by an interactive browser tab, uploading binary artifacts to the server.
- Files are validated (PNG signature+IHDR CRC+IEND, WebM EBML header) and written atomically into
  data/exports with server-generated filenames. Incomplete or fake exports are never delivered.
- MP4 requires FFmpeg: when FFmpeg is unavailable, POST /api/v1/export/video with format='mp4'
  is rejected up front (HTTP 409, FFMPEG_NOT_AVAILABLE) and no job or file is created. A job
  that somehow still runs while FFmpeg is missing fails honestly with FFMPEG_NOT_AVAILABLE.
- Duplicate submissions: an identical request (scope, video mode/format, duration, size, fps,
  trim, title) submitted while an identical queued/running job is less than 2 seconds old
  returns the existing jobId instead of creating a second job (thread-safe).
- POST /api/v1/jobs/clear removes failed/cancelled export jobs, their runtime records and any
  associated exports files; completed jobs/outputs are only removed with includeCompleted=true.
- Client reports persist the interactive export stages (preparing, map_ready, recording,
  uploading, transcoding, completed) alongside the legacy pipeline stages.
"""
from __future__ import annotations

import itertools
import json
import math
import os
import shutil
import socket
import struct
import subprocess
import threading
import time
import zlib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import httpx
from websockets.sync.client import connect as ws_connect

from ..infrastructure.ffmpeg import FfmpegAdapter, FfmpegError
from ..infrastructure.repositories import ActivityRepository, now_utc_ms
from ..settings import safe_child_dir

_job_seq = itertools.count(1)

# Export request contract (review spec 3.4).
JS_MAX_SAFE_INTEGER = 2**53 - 1
VIDEO_MODES = ("compressed", "calendar", "per_activity")
VIDEO_FORMATS = ("webm", "mp4")
VIDEO_FPS_OPTIONS = (30, 60)
LEGACY_DEFAULT_DURATION_SECONDS = 60

# Duplicate-submission window for identical active export requests (review spec 3.6).
DUPLICATE_EXPORT_WINDOW_MS = 2000

# Stages accepted from browser runners. The first five are the legacy pipeline stages;
# the rest are the interactive export phases (review spec 3.6). Unknown values fall back
# to the generic "export" stage so older/newer runners never break job reporting.
CLIENT_EXPORT_STAGES = (
    "parse", "classify", "normalize", "store", "export",
    "preparing", "map_ready", "recording", "uploading", "transcoding", "completed",
)
DEFAULT_CLIENT_STAGE = "export"

FFMPEG_NOT_AVAILABLE_DETAIL = (
    "FFMPEG_NOT_AVAILABLE: MP4 export requires FFmpeg; configure FFMPEG_PATH (or install ffmpeg) "
    "and retry, or switch to WebM with format='webm'."
)


class FfmpegNotAvailableError(RuntimeError):
    """MP4 was requested while FFmpeg is unavailable; the API maps this to HTTP 409."""

    def __init__(self, detail: str = FFMPEG_NOT_AVAILABLE_DETAIL):
        super().__init__(detail)
        self.detail = detail


# Headless export timeouts (review spec 3.4, item 5).
PREPARE_TIMEOUT_PNG_S = 240.0
PREPARE_TIMEOUT_VIDEO_S = 300.0
MIN_RECORD_TIMEOUT_S = 420.0


def recording_timeout_seconds(target_duration_ms: float) -> float:
    """Recording phase budget once the runner reports a valid target duration."""
    return max(MIN_RECORD_TIMEOUT_S, float(target_duration_ms) / 1000.0 * 5.0 + 180.0)


def deadline_after_target(
    prepare_deadline: float, received_at: float, target_duration_ms: float
) -> float:
    """Extend the prepare deadline to the recording deadline, never shortening it."""
    return max(prepare_deadline, received_at + recording_timeout_seconds(target_duration_ms))


def _valid_target_duration_ms(value: Any) -> Optional[float]:
    """Return a positive finite targetDurationMs from a runtime manifest, else None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        return None
    return number


def fixed_target_duration_ms(request: dict[str, Any]) -> Optional[float]:
    """Target duration for fixed requests: durationSeconds * 1000.

    Missing durationMode is treated as legacy fixed (older stored jobs may predate the
    durationMode field); adaptive requests have no upfront target.
    """
    mode_raw = request.get("durationMode")
    if mode_raw is not None and str(mode_raw).strip().lower() != "fixed":
        return None
    duration_s = request.get("durationSeconds")
    if isinstance(duration_s, bool) or not isinstance(duration_s, int) or duration_s <= 0:
        return None
    return float(duration_s) * 1000.0


def make_job_id(prefix: str) -> str:
    day = datetime.now(timezone.utc).strftime("%Y%m%d")
    seq = next(_job_seq)
    rand = os.urandom(2).hex()[:2]
    # Format aligned with example scan-20261230-000001 while remaining collision-safe
    return f"{prefix}-{day}-{seq:06d}{rand}"


def find_browser_executable() -> Optional[Path]:
    for env_key in ("BROWSER_PATH", "CHROME_PATH", "EDGE_PATH"):
        v = os.environ.get(env_key)
        if v and Path(v).is_file():
            return Path(v).resolve()
    candidates = [
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        shutil.which("google-chrome") or "",
        shutil.which("chromium") or "",
        shutil.which("msedge") or "",
    ]
    for c in candidates:
        if c and Path(c).is_file():
            return Path(c).resolve()
    return None


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class HeadlessCdpSession:
    """Minimal synchronous Chrome DevTools Protocol client over websockets (stdlib+deps only)."""

    def __init__(self, ws_url: str):
        self.ws = ws_connect(ws_url, max_size=256 * 1024 * 1024, open_timeout=20)
        self._msg_id = 0
        self._lock = threading.Lock()

    def call(self, method: str, params: Optional[dict[str, Any]] = None, timeout: float = 60.0) -> dict[str, Any]:
        with self._lock:
            self._msg_id += 1
            mid = self._msg_id
            self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                raw = self.ws.recv(timeout=max(0.1, deadline - time.monotonic()))
                msg = json.loads(raw)
                if msg.get("id") == mid:
                    if "error" in msg:
                        raise RuntimeError(f"CDP {method} error: {msg['error']}")
                    return msg.get("result", {})
            raise TimeoutError(f"CDP call timed out: {method}")

    def evaluate(self, expression: str, await_promise: bool = False, timeout: float = 60.0) -> Any:
        res = self.call(
            "Runtime.evaluate",
            {"expression": expression, "awaitPromise": await_promise, "returnByValue": True},
            timeout=timeout,
        )
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS evaluation exception: {json.dumps(res['exceptionDetails'])[:500]}")
        return res.get("result", {}).get("value")

    def close(self) -> None:
        try:
            self.ws.close()
        except Exception:
            pass


class ExportService:
    def __init__(self, repo: ActivityRepository, data_dir: Path | str, ffmpeg: FfmpegAdapter, settings):
        self.repo = repo
        self.data_dir = Path(data_dir).resolve()
        self.exports_dir = (self.data_dir / "exports").resolve()
        self.exports_dir.mkdir(parents=True, exist_ok=True)
        self.ffmpeg = ffmpeg
        self.settings = settings
        self._active_procs: dict[str, subprocess.Popen] = {}
        self._procs_lock = threading.Lock()
        # Serializes duplicate detection with job creation/clearing so two concurrent
        # submissions of the same request cannot both create a job.
        self._create_lock = threading.RLock()

    # ---------------- job creation ----------------
    @staticmethod
    def _trim_signature(trim: Any) -> tuple[bool, float]:
        """Normalize trimEndpoints (dict or model) into a comparable (enabled, meters) pair."""
        if isinstance(trim, dict):
            enabled, meters = trim.get("enabled", False), trim.get("meters", 0.0)
        else:
            enabled = getattr(trim, "enabled", False)
            meters = getattr(trim, "meters", 0.0)
        try:
            meters_value = round(float(meters), 6)
        except (TypeError, ValueError):
            meters_value = 0.0
        return bool(enabled), meters_value

    @classmethod
    def _duplicate_key(cls, kind: str, request: dict[str, Any]) -> tuple[Any, ...]:
        """Comparable identity of an export request for duplicate-submission detection.

        Per review spec 3.6 the scope (months/year), format, duration mode and seconds,
        dimensions, fps, endpoint trimming and the PNG title define "the same request".
        The video ``mode`` is also part of the identity because it changes the produced
        timeline. Server-only fields such as ``baseUrl`` are ignored, and months are
        compared as a set so a different ordering of the same selected range still
        deduplicates.
        """
        months = tuple(sorted({str(m) for m in (request.get("months") or [])}))
        year = request.get("year")
        common = (
            kind,
            months,
            year,
            int(request.get("width") or 0),
            int(request.get("height") or 0),
            cls._trim_signature(request.get("trimEndpoints")),
        )
        if kind == "png":
            return common + (str(request.get("title") or ""),)
        duration_seconds = request.get("durationSeconds")
        if isinstance(duration_seconds, int) and not isinstance(duration_seconds, bool):
            duration_seconds_key: Any = int(duration_seconds)
        else:
            duration_seconds_key = duration_seconds
        return common + (
            str(request.get("mode") or ""),
            str(request.get("format") or "").lower(),
            str(request.get("durationMode") or "").lower(),
            duration_seconds_key,
            int(request.get("fps") or 0),
        )

    def _find_active_duplicate(self, kind: str, key: tuple[Any, ...]) -> Optional[str]:
        """Return the id of an identical queued/running job created within the dedupe window."""
        candidates = self.repo.find_recent_active_export_jobs(kind, DUPLICATE_EXPORT_WINDOW_MS)
        for candidate in candidates:
            if self._duplicate_key(kind, candidate["request"]) == key:
                return str(candidate["id"])
        return None

    def _create_or_reuse_job(
        self, kind: str, clean_request: dict[str, Any], auto_start: bool
    ) -> str:
        """Create a job unless an identical active job exists within the dedupe window.

        The lookup and insert happen under ``_create_lock`` so concurrent requests for the
        same payload collapse onto a single job instead of racing past each other.
        """
        key = self._duplicate_key(kind, clean_request)
        prefix = "png" if kind == "png" else "vid"
        with self._create_lock:
            existing = self._find_active_duplicate(kind, key)
            if existing is not None:
                return existing
            job_id = make_job_id(prefix)
            self.repo.create_export_job(job_id, kind=kind, request=clean_request, stage="export")
            self.repo.update_job_runtime(job_id, persist=True, autoStart=bool(auto_start))
            if auto_start:
                self._start_headless_worker(job_id)
            return job_id

    def create_png_job(self, request: dict[str, Any], base_url: str, auto_start: bool = True) -> str:
        year_raw = request.get("year")
        year = int(year_raw) if year_raw is not None else None
        clean_req = {
            "months": list(request.get("months") or []),
            "year": year,
            "width": int(request.get("width") or 1920),
            "height": int(request.get("height") or 1080),
            "title": request.get("title") or "2026 年度骑行轨迹",
            "trimEndpoints": request.get("trimEndpoints") or {"enabled": False, "meters": 300},
            "baseUrl": base_url,
        }
        return self._create_or_reuse_job("png", clean_req, auto_start)

    @staticmethod
    def _normalize_video_duration(request: dict[str, Any], fps: int) -> tuple[str, Optional[int]]:
        """Validate and normalize durationMode/durationSeconds (review spec 3.4).

        Legacy callers (no durationMode) keep the fixed-duration semantics; the API
        schema restricts them to 30/60/90 and defaults to 60. Explicit fixed requests
        accept any positive integer duration; adaptive requests require
        playbackProfile="annual_v1" and must not carry durationSeconds.
        """
        raw_mode = request.get("durationMode")
        legacy_client = raw_mode is None
        duration_mode = "fixed" if legacy_client else str(raw_mode).strip().lower()
        if duration_mode not in ("adaptive", "fixed"):
            raise ValueError("durationMode must be adaptive or fixed")

        raw_duration = request.get("durationSeconds")
        if duration_mode == "adaptive":
            if request.get("playbackProfile") != "annual_v1":
                raise ValueError("durationMode 'adaptive' requires playbackProfile 'annual_v1'")
            if raw_duration is not None:
                raise ValueError("durationSeconds must not be provided when durationMode is 'adaptive'")
            return "adaptive", None

        if raw_duration is None and legacy_client:
            duration_s = LEGACY_DEFAULT_DURATION_SECONDS
        elif raw_duration is None:
            raise ValueError("durationSeconds is required when durationMode is 'fixed'")
        else:
            if isinstance(raw_duration, bool) or not isinstance(raw_duration, int) or raw_duration <= 0:
                raise ValueError("durationSeconds must be a positive integer")
            duration_s = raw_duration
        frames = max(2, duration_s * fps)
        if frames > JS_MAX_SAFE_INTEGER:
            raise ValueError("requested frame count exceeds JavaScript safe integer range")
        return "fixed", duration_s

    def create_video_job(self, request: dict[str, Any], base_url: str, auto_start: bool = True) -> str:
        fmt = str(request.get("format") or "webm").lower()
        if fmt not in VIDEO_FORMATS:
            raise ValueError("format must be webm or mp4")
        fps_raw = request.get("fps")
        fps = int(fps_raw) if fps_raw is not None else int(self.settings.video_fps)
        if fps not in VIDEO_FPS_OPTIONS:
            raise ValueError("fps must be 30 or 60")
        mode_raw = request.get("mode")
        mode = "compressed" if mode_raw is None else str(mode_raw)
        if mode not in VIDEO_MODES:
            raise ValueError("mode must be compressed, calendar or per_activity")

        duration_mode, duration_s = self._normalize_video_duration(request, fps)
        playback_profile = request.get("playbackProfile")
        if playback_profile is not None and playback_profile != "annual_v1":
            raise ValueError("playbackProfile must be 'annual_v1'")
        year_raw = request.get("year")
        year = int(year_raw) if year_raw is not None else None

        clean_req = {
            "months": list(request.get("months") or []),
            "mode": mode,
            "durationMode": duration_mode,
        }
        if duration_mode == "fixed":
            clean_req["durationSeconds"] = duration_s
        clean_req.update({
            "playbackProfile": playback_profile,
            "year": year,
            "width": int(request.get("width") or self.settings.video_width),
            "height": int(request.get("height") or self.settings.video_height),
            "fps": fps,
            "format": fmt,
            "trimEndpoints": request.get("trimEndpoints") or {"enabled": False, "meters": 300},
            "baseUrl": base_url,
        })
        # Capability gate (review spec 3.6): never create a job that is guaranteed to fail
        # because MP4 encoding needs FFmpeg. Checked for autoStart=true/false alike and
        # before duplicate detection so a stale active job cannot mask the missing capability.
        if fmt == "mp4" and not self.ffmpeg.is_available():
            raise FfmpegNotAvailableError(FFMPEG_NOT_AVAILABLE_DETAIL)
        return self._create_or_reuse_job("video", clean_req, auto_start)

    # ---------------- headless browser worker ----------------
    def _start_headless_worker(self, job_id: str) -> None:
        t = threading.Thread(target=self._run_headless_worker, args=(job_id,), daemon=True, name=f"export-{job_id}")
        t.start()

    def _run_headless_worker(self, job_id: str) -> None:
        internal = self.repo.get_export_job_internal(job_id)
        if internal is None:
            return
        req = internal["request"]
        base_url = str(req.get("baseUrl") or f"http://127.0.0.1:{self.settings.port}").rstrip("/")
        proc: Optional[subprocess.Popen] = None
        session: Optional[HeadlessCdpSession] = None
        profile_dir = self.data_dir / "logs" / f".browser_profile_{job_id}"
        # Prepare-phase timeout is measured from task start (including browser launch).
        start_wait = time.monotonic()

        try:
            browser = find_browser_executable()
            if browser is None:
                self.repo.update_export_job_if_status_in(
                    job_id, ("queued", "running"),
                    status="failed", errorCode="BROWSER_NOT_FOUND",
                    errorMessage="No local Chrome or Edge executable found for headless rendering",
                )
                return

            # Fail early if MP4 explicitly requested and FFmpeg unavailable
            if internal["kind"] == "video" and req.get("format") == "mp4" and not self.ffmpeg.is_available():
                self.repo.update_export_job_if_status_in(
                    job_id, ("queued", "running"),
                    status="failed", errorCode="FFMPEG_NOT_AVAILABLE",
                    errorMessage="MP4 export requested but FFmpeg is not available (configure FFMPEG_PATH); use format='webm'",
                )
                return

            if not self.repo.update_export_job_if_status_in(
                job_id, ("queued", "running"),
                status="running", progress=0.01, errorCode=None, errorMessage=None,
            ):
                return
            self.repo.update_job_runtime(job_id, stage="export", processed=1, total=100)
            profile_dir.mkdir(parents=True, exist_ok=True)
            cdp_port = _free_port()

            args = [
                str(browser),
                "--headless=new",
                "--no-sandbox",
                "--disable-dev-shm-usage",
                "--enable-webgl",
                "--ignore-gpu-blocklist",
                "--enable-unsafe-swiftshader",
                f"--remote-debugging-port={cdp_port}",
                f"--user-data-dir={profile_dir}",
                f"--window-size={int(req.get('width', 1920))},{int(req.get('height', 1080))}",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
                "--disable-backgrounding-occluded-windows",
                "--disable-background-networking",
                "--disable-sync",
                "--disable-translate",
                "--disable-default-apps",
                "--disable-extensions",
                "--disable-component-update",
                "--no-service-autorun",
                "--disable-features=Translate,OptimizationHints,MediaRouter",
            ]
            proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or os.environ.get("https_proxy") or os.environ.get("http_proxy")
            if proxy:
                args.append(f"--proxy-server={proxy}")
                args.append("--proxy-bypass-list=127.0.0.1;localhost;<local>")
            args.append("about:blank")

            proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            with self._procs_lock:
                self._active_procs[job_id] = proc

            # Discover CDP page target
            ws_url = None
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    err = ""
                    try:
                        err = proc.stderr.read().decode("utf-8", errors="replace")[-800:] if proc.stderr else ""
                    except Exception:
                        pass
                    raise RuntimeError(f"Browser exited early with code {proc.returncode}: {err}")
                try:
                    with httpx.Client(trust_env=False, timeout=2.0) as client:
                        targets = client.get(f"http://127.0.0.1:{cdp_port}/json/list").json()
                    pages = [t for t in targets if t.get("type") == "page"]
                    if pages:
                        ws_url = pages[0]["webSocketDebuggerUrl"]
                        break
                except Exception:
                    pass
                time.sleep(0.3)

            if not ws_url:
                raise RuntimeError("Timed out discovering browser CDP page target")

            session = HeadlessCdpSession(ws_url)
            session.call("Page.enable")
            session.call("Runtime.enable")
            nav_url = f"{base_url}/?exportJob={job_id}"
            session.call("Page.navigate", {"url": nav_url})

            prepare_timeout_s = (
                PREPARE_TIMEOUT_PNG_S if internal["kind"] == "png" else PREPARE_TIMEOUT_VIDEO_S
            )
            prepare_deadline = start_wait + prepare_timeout_s
            target_deadline: Optional[float] = None
            manifest_target_seen = False
            # Fixed targets are known from the request (durationSeconds * 1000), so older
            # runners that never report targetDurationMs still get the duration-based timeout.
            # Adaptive targets are only known after the runner compiles the annual timeline.
            fixed_target_ms = fixed_target_duration_ms(req)
            if internal["kind"] == "video" and fixed_target_ms is not None:
                target_deadline = max(
                    prepare_deadline,
                    start_wait + recording_timeout_seconds(fixed_target_ms),
                )
            last_progress = 0.02

            def _active_deadline() -> float:
                return target_deadline if target_deadline is not None else prepare_deadline

            while time.monotonic() < _active_deadline():
                now = time.monotonic()
                # Check user cancellation
                if self.repo.is_job_cancel_requested(job_id):
                    self.repo.update_export_job_if_status_in(
                        job_id, ("queued", "running"),
                        status="cancelled", errorCode="CANCELLED", errorMessage="Cancelled by user",
                    )
                    # Keep the last stage reported by the runner: it records where the run
                    # stopped and must not be reset to the generic "export" stage here.
                    return

                # Check job state updated by artifact upload endpoint
                job_state = self.repo.get_export_job(job_id)
                if job_state and job_state["status"] in ("completed", "failed", "cancelled"):
                    return

                # The runner reports targetDurationMs after compiling the annual timeline and
                # before encoding (adaptive: compiled D; fixed: durationSeconds*1000). Once it
                # is in the runtime manifest, switch from prepare timeout to recording timeout.
                if internal["kind"] == "video" and not manifest_target_seen:
                    rt_internal = self.repo.get_export_job_internal(job_id)
                    rt_manifest = ((rt_internal or {}).get("runtime") or {}).get("manifest") or {}
                    target_ms = _valid_target_duration_ms(rt_manifest.get("targetDurationMs"))
                    if target_ms is not None:
                        manifest_target_seen = True
                        reported_deadline = deadline_after_target(prepare_deadline, now, target_ms)
                        target_deadline = (
                            max(target_deadline, reported_deadline)
                            if target_deadline is not None
                            else reported_deadline
                        )

                try:
                    st = session.evaluate(
                        "window.__exportJobStatus ? window.__exportJobStatus : null",
                        await_promise=False, timeout=15,
                    )
                    if isinstance(st, dict):
                        if isinstance(st.get("progress"), (int, float)):
                            # Page /report endpoint drives job progress monotonically; only mirror runtime stats here
                            # (and never overwrite the granular stage the runner reported).
                            last_progress = max(last_progress, min(0.99, float(st["progress"])))
                            self.repo.update_job_runtime(
                                job_id, processed=int(last_progress * 100), total=100,
                            )
                        if st.get("done") is True and not st.get("ok", False):
                            # Page reported failure and should have reported to server; mark failed if still running
                            self.repo.update_export_job_if_status_in(
                                job_id, ("queued", "running"),
                                status="failed",
                                errorCode=st.get("errorCode") or "BROWSER_EXPORT_FAILED",
                                errorMessage=st.get("errorMessage") or "Browser export reported failure",
                            )
                            return
                except Exception as eval_exc:
                    # Navigation may briefly interrupt evaluation context; retry until page loaded or browser dead
                    if proc.poll() is not None:
                        raise RuntimeError(f"Browser process exited during export: {eval_exc}") from eval_exc

                time.sleep(0.5)

            # Timeout reached without completed artifact
            elapsed_budget_s = max(0.0, _active_deadline() - start_wait)
            self.repo.update_export_job_if_status_in(
                job_id, ("queued", "running"),
                status="failed", errorCode="EXPORT_TIMEOUT",
                errorMessage=(
                    f"Export did not complete within {int(round(elapsed_budget_s))}s "
                    f"(prepare budget {int(prepare_timeout_s)}s); incomplete output discarded"
                ),
            )
        except Exception as exc:
            try:
                self.repo.update_export_job_if_status_in(
                    job_id, ("queued", "running"),
                    status="failed", errorCode="HEADLESS_EXPORT_ERROR", errorMessage=str(exc)[:800],
                )
            except Exception:
                # The repository may already be closed while the app is shutting down; a
                # best-effort failure mark must never raise out of this worker thread.
                pass
        finally:
            if session is not None:
                session.close()
            if proc is not None:
                try:
                    proc.terminate()
                    try:
                        proc.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                except Exception:
                    pass
            with self._procs_lock:
                self._active_procs.pop(job_id, None)
            # Chrome child processes can briefly keep profile files locked on Windows; retry a
            # few times so finished/cancelled jobs do not leave browser profiles behind.
            for _attempt in range(4):
                shutil.rmtree(profile_dir, ignore_errors=True)
                if not profile_dir.exists():
                    break
                time.sleep(0.4)

    # ---------------- artifact validation & atomic save ----------------
    def cancel_job(self, job_id: str) -> bool:
        job = self.repo.get_export_job(job_id)
        if job is None:
            return False
        self.repo.request_job_cancel(job_id)
        self.repo.update_export_job_if_status_in(
            job_id, ("queued", "running"),
            status="cancelled", errorCode="CANCELLED", errorMessage="Cancelled by user",
        )
        return True

    # ---------------- terminal job clearing (review spec 3.6) ----------------
    def clear_jobs(self, include_completed: bool = False) -> dict[str, Any]:
        """Clear terminal export jobs, their runtime records and associated export files.

        ``failed`` and ``cancelled`` jobs are always removed. ``completed`` jobs (and their
        delivered/leftover artifacts) are only removed when ``include_completed`` is true.
        Queued/running jobs are never touched, and scan jobs do not live in ``export_jobs``
        so they are unaffected by this operation.
        """
        with self._create_lock:
            cleared = self.repo.clear_export_jobs(include_completed=bool(include_completed))
        job_ids = [str(entry["id"]) for entry in cleared]
        if job_ids:
            self._remove_associated_export_files(cleared)
        return {"cleared": len(job_ids), "jobIds": job_ids}

    @staticmethod
    def _manifest_export_filenames(runtime: Any) -> set[str]:
        """Bare filenames recorded in a job runtime manifest (e.g. webmFilename)."""
        if not isinstance(runtime, dict):
            return set()
        manifest = runtime.get("manifest")
        if not isinstance(manifest, dict):
            return set()
        names: set[str] = set()
        for key in ("outputFile", "outputFilename", "filename", "webmFilename", "mp4Filename"):
            value = manifest.get(key)
            # Only bare filenames inside data/exports are ever considered.
            if isinstance(value, str) and value and Path(value).name == value:
                names.add(value)
        return names

    def _remove_associated_export_files(self, cleared: list[dict[str, Any]]) -> None:
        """Delete every file in data/exports that belongs to one of the cleared jobs."""
        job_ids = {str(entry.get("id") or "") for entry in cleared}
        job_ids.discard("")
        if not job_ids or not self.exports_dir.is_dir():
            return
        exact: set[str] = set()
        for entry in cleared:
            output_file = entry.get("outputFile")
            if isinstance(output_file, str) and output_file and Path(output_file).name == output_file:
                exact.add(output_file)
            exact |= self._manifest_export_filenames(entry.get("runtime"))

        for path in list(self.exports_dir.iterdir()):
            if not path.is_file():
                continue
            name = path.name
            if name in exact:
                self._remove_quietly(path)
                continue
            # Atomic-write / FFmpeg temp files: .tmp_<jobId>.png_<pid>, .tmp_<jobId>_<pid>.mp4.
            if name.startswith(".tmp_"):
                inner = name[len(".tmp_"):]
                if any(inner.startswith(job_id) for job_id in job_ids):
                    self._remove_quietly(path)
                continue
            # Server-generated outputs are named <jobId>.<ext>; accept a few separator
            # variants defensively so stale artifacts of any kind are still cleaned.
            if any(
                name == job_id
                or name.startswith(f"{job_id}.")
                or name.startswith(f"{job_id}_")
                or name.startswith(f"{job_id}-")
                for job_id in job_ids
            ):
                self._remove_quietly(path)

    def report_from_client(
        self,
        job_id: str,
        status: Optional[str] = None,
        progress: Optional[float] = None,
        error_code: Optional[str] = None,
        error_message: Optional[str] = None,
        stage: Optional[str] = None,
        manifest: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        job = self.repo.get_export_job(job_id)
        if job is None:
            raise KeyError(job_id)
        # A failed/cancelled job is terminal for client reports: ignore non-terminal updates
        # and reports of a different terminal state so late browser callbacks cannot
        # resurrect the job. Repeating the same terminal state is idempotent.
        if job["status"] in ("failed", "cancelled") and status != job["status"]:
            return job
        fields: dict[str, Any] = {}
        target_status: Optional[str] = (
            status if status in ("queued", "running", "completed", "failed", "cancelled") else None
        )
        if target_status is not None:
            fields["status"] = target_status
        if progress is not None:
            p_val = max(0.0, min(1.0, float(progress)))
            # Monotonic progress during running state (never jump backwards from competing updates)
            if job["status"] == "running" and status in (None, "running"):
                p_val = max(p_val, float(job.get("progress") or 0.0))
            fields["progress"] = round(p_val, 4)
        if error_code is not None:
            fields["errorCode"] = error_code
        if error_message is not None:
            fields["errorMessage"] = error_message
        if job["status"] in ("failed", "cancelled"):
            # Repeating the same terminal state is idempotent; everything else was ignored above.
            allowed_statuses: tuple[str, ...] = (job["status"],)
        elif target_status == "completed":
            allowed_statuses = ("queued", "running", "completed")
        elif target_status in ("queued", "running", "failed", "cancelled"):
            # Never let a late report move a terminal job back to a non-terminal state.
            allowed_statuses = ("queued", "running")
        else:
            allowed_statuses = ("queued", "running", "completed")
        if not self.repo.update_export_job_if_status_in(job_id, allowed_statuses, **fields):
            current = self.repo.get_export_job(job_id)
            return current if current is not None else job
        # Accept the interactive export phases as well as legacy pipeline stages; unknown
        # explicit values keep the historical fallback to the generic "export" stage.
        # An omitted stage preserves the current runtime stage so status-only progress
        # reports cannot reset a granular phase (e.g. recording -> export).
        rt_updates: dict[str, Any] = {}
        if stage is None:
            if target_status == "completed":
                rt_updates["stage"] = "completed"
        elif stage in CLIENT_EXPORT_STAGES:
            rt_updates["stage"] = stage
        else:
            rt_updates["stage"] = DEFAULT_CLIENT_STAGE
        if progress is not None:
            rt_updates["processed"] = int(round(max(0.0, min(1.0, progress)) * 100))
            rt_updates["total"] = 100
        if manifest:
            existing_manifest = (self.repo.get_export_job_internal(job_id) or {}).get("runtime", {}).get("manifest", {})
            rt_updates["manifest"] = {**existing_manifest, **manifest}
        # Persist the stage/progress too: the interactive runner's stages are observable via
        # GET /jobs and should survive the in-memory runtime being reloaded.
        self.repo.update_job_runtime(job_id, persist=True, **rt_updates)
        return self.repo.get_export_job(job_id)  # type: ignore[return-value]

    def _ensure_artifact_allowed(self, job_id: str) -> dict[str, Any]:
        internal = self.repo.get_export_job_internal(job_id)
        if internal is None:
            raise KeyError(job_id)
        if internal["status"] in ("cancelled", "failed"):
            raise PermissionError(f"job is {internal['status']}")
        if self.repo.is_job_cancel_requested(job_id):
            raise PermissionError("job is cancelled")
        return internal

    @staticmethod
    def _remove_quietly(path: Path) -> None:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass

    def _persist_artifact_manifest(self, job_id: str, updates: dict[str, Any]) -> None:
        internal = self.repo.get_export_job_internal(job_id) or {}
        manifest = dict((internal.get("runtime") or {}).get("manifest") or {})
        manifest.update(updates)
        self.repo.update_job_runtime(
            job_id, persist=True, stage="completed", processed=100, total=100, manifest=manifest,
        )

    def save_artifact(self, job_id: str, data: bytes) -> dict[str, Any]:
        internal = self._ensure_artifact_allowed(job_id)
        kind = internal["kind"]
        req = internal["request"]

        if kind == "png":
            self._validate_png(data)
            # Re-check after validation: a job that failed/cancelled during the upload must
            # not be resurrected by a late artifact.
            self._ensure_artifact_allowed(job_id)
            filename = f"{job_id}.png"
            self._atomic_write_bytes(self.exports_dir, filename, data)
            completed = self.repo.complete_export_job(
                job_id, status="completed", progress=1.0, outputFile=filename, errorCode=None, errorMessage=None,
            )
            if not completed:
                self._remove_quietly(self.exports_dir / filename)
                raise PermissionError("job is failed or cancelled")
            self._persist_artifact_manifest(job_id, {"format": "PNG", "sizeBytes": len(data)})
            return self.repo.get_export_job(job_id)  # type: ignore[return-value]

        # Video: validate WebM EBML stream first
        self._validate_webm(data)
        self._ensure_artifact_allowed(job_id)
        webm_name = f"{job_id}.webm"

        fmt = str(req.get("format", "webm")).lower()
        if fmt == "mp4" and not self.ffmpeg.is_available():
            # Fail before writing an intermediate file that cannot become the requested MP4.
            self.repo.update_export_job_if_status_in(
                job_id, ("queued", "running"),
                status="failed", errorCode="FFMPEG_NOT_AVAILABLE",
                errorMessage="FFmpeg is not available (configure FFMPEG_PATH). WebM recording succeeded but MP4 was not produced.",
            )
            return self.repo.get_export_job(job_id)  # type: ignore[return-value]

        self._atomic_write_bytes(self.exports_dir, webm_name, data)
        manifest_updates = {"webmBytes": len(data), "webmFilename": webm_name}
        if fmt == "webm":
            completed = self.repo.complete_export_job(
                job_id, status="completed", progress=1.0, outputFile=webm_name, errorCode=None, errorMessage=None,
            )
            if not completed:
                self._remove_quietly(self.exports_dir / webm_name)
                raise PermissionError("job is failed or cancelled")
            self._persist_artifact_manifest(job_id, manifest_updates)
            return self.repo.get_export_job(job_id)  # type: ignore[return-value]

        # format == mp4 with FFmpeg available
        mp4_name = f"{job_id}.mp4"

        # Convert in background thread so browser upload returns quickly and job remains queryable
        def _convert() -> None:
            self.repo.update_job_runtime(job_id, stage="transcoding", processed=95, total=100)
            try:
                info = self.ffmpeg.transcode_webm_to_mp4(self.exports_dir / webm_name, self.exports_dir / mp4_name)
                completed = self.repo.complete_export_job(
                    job_id, status="completed", progress=1.0, outputFile=mp4_name, errorCode=None, errorMessage=None,
                )
                if not completed:
                    self._remove_quietly(self.exports_dir / mp4_name)
                    self._remove_quietly(self.exports_dir / webm_name)
                    return
                self._persist_artifact_manifest(job_id, {**manifest_updates, "mp4": info, "format": "MP4"})
            except FfmpegError as err:
                self.repo.update_export_job_if_status_in(
                    job_id, ("queued", "running"),
                    status="failed", errorCode=err.code, errorMessage=err.message,
                )
            except Exception as exc:
                self.repo.update_export_job_if_status_in(
                    job_id, ("queued", "running"),
                    status="failed", errorCode="FFMPEG_ERROR", errorMessage=str(exc),
                )

        threading.Thread(target=_convert, daemon=True, name=f"mp4-{job_id}").start()
        self.repo.update_export_job_if_status_in(
            job_id, ("queued", "running"), status="running", progress=0.9,
        )
        return self.repo.get_export_job(job_id)  # type: ignore[return-value]

    def _atomic_write_bytes(self, directory: Path, filename: str, data: bytes) -> Path:
        final = safe_child_dir(directory, filename)
        tmp = directory / f".tmp_{filename}_{os.getpid()}"
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, final)
        return final

    @staticmethod
    def _validate_png(data: bytes) -> None:
        if len(data) < 64 or data[:8] != b"\x89PNG\r\n\x1a\n":
            raise ValueError("Invalid PNG signature")
        ihdr_len = struct.unpack(">I", data[8:12])[0]
        if ihdr_len != 13 or data[12:16] != b"IHDR":
            raise ValueError("Invalid PNG IHDR chunk")
        expected_crc = struct.unpack(">I", data[29:33])[0]
        actual_crc = zlib.crc32(data[12:29]) & 0xFFFFFFFF
        if expected_crc != actual_crc:
            raise ValueError("PNG IHDR CRC mismatch")
        width, height = struct.unpack(">II", data[16:24])
        if width <= 0 or height <= 0:
            raise ValueError("PNG dimensions invalid")
        if b"IEND" not in data[-16:]:
            raise ValueError("PNG missing IEND terminator")

    @staticmethod
    def _validate_webm(data: bytes) -> None:
        if len(data) < 2048 or data[:4] != b"\x1a\x45\xdf\xa3":
            raise ValueError("Invalid or empty WebM stream (EBML header missing)")
