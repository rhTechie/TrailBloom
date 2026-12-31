"""FastAPI /api/v1 routes per frozen section 15.8 and 15.9."""
from __future__ import annotations

import json
import os
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Body, HTTPException, Query, Request
from fastapi.responses import FileResponse

from ..application.export_service import ExportService, FfmpegNotAvailableError, make_job_id
from ..application.scan_service import ScanService
from ..domain.enums import Classification
from ..domain.policies import get_tz, local_date_str
from ..infrastructure.map_provider import MapProvider
from ..settings import PARSER_VERSION, RULE_VERSION, SCHEMA_VERSION, TRAILBLOOM_ROOT, safe_child_dir
from .schemas import (
    ClassificationOverrideRequest,
    ClientJobReport,
    CoordinateConvertRequest,
    PngExportRequest,
    ScanRequest,
    TimezoneUpdateRequest,
    VideoExportRequest,
)


class ScanJobRegistry:
    """In-memory scan jobs mirrored to data/scan_jobs.json for restart visibility."""

    def __init__(self, data_dir: Path):
        self.data_dir = data_dir
        self._path = data_dir / "scan_jobs.json"
        self._lock = threading.RLock()
        self.jobs: dict[str, dict[str, Any]] = {}
        self.cancel_events: dict[str, threading.Event] = {}
        if self._path.is_file():
            try:
                loaded = json.loads(self._path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    self.jobs = loaded
            except Exception:
                pass
        for jid, j in self.jobs.items():
            if j.get("status") in ("queued", "running"):
                j.update({"status": "failed", "stage": "parse", "errorCode": "SCAN_INTERRUPTED_RESTART", "errorMessage": "Interrupted by service restart"})
        self._counter = 0
        today = datetime.now().strftime("%Y%m%d")
        for jid in self.jobs:
            if jid.startswith(f"scan-{today}-"):
                tail = jid.rsplit("-", 1)[-1]
                if tail.isdigit():
                    self._counter = max(self._counter, int(tail))
        self._persist()

    def _persist(self) -> None:
        tmp = self._path.with_name(f".tmp_scan_jobs_{os.getpid()}.json")
        tmp.write_text(json.dumps(self.jobs, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self._path)

    def create(self) -> tuple[dict[str, Any], threading.Event, bool]:
        with self._lock:
            for j in self.jobs.values():
                if j.get("status") in ("queued", "running"):
                    ev = self.cancel_events.get(j["jobId"])
                    if ev is not None:
                        return j, ev, False
            today = datetime.now().strftime("%Y%m%d")
            self._counter += 1
            job_id = f"scan-{today}-{self._counter:06d}"
            job = {
                "jobId": job_id, "kind": "scan", "status": "queued", "progress": 0.0,
                "stage": "parse", "processed": 0, "total": 0,
                "errorCode": None, "errorMessage": None, "outputFile": None,
            }
            ev = threading.Event()
            self.jobs[job_id] = job
            self.cancel_events[job_id] = ev
            self._persist()
            return job, ev, True

    def update(self, job_id: str, **fields: Any) -> Optional[dict[str, Any]]:
        with self._lock:
            j = self.jobs.get(job_id)
            if j is None:
                return None
            j.update(fields)
            if fields.get("status") in ("completed", "failed", "cancelled"):
                self._persist()
            return dict(j)

    def get(self, job_id: str) -> Optional[dict[str, Any]]:
        with self._lock:
            j = self.jobs.get(job_id)
            return dict(j) if j else None

    def cancel(self, job_id: str) -> Optional[dict[str, Any]]:
        with self._lock:
            j = self.jobs.get(job_id)
            if j is None:
                return None
            ev = self.cancel_events.get(job_id)
            if ev is not None:
                ev.set()
            if j["status"] in ("queued", "running"):
                j.update({"status": "cancelled", "errorCode": "CANCELLED", "errorMessage": "Cancelled by user"})
                self._persist()
            return dict(j)

    def list(self, limit: int = 20) -> list[dict[str, Any]]:
        with self._lock:
            items = sorted(self.jobs.values(), key=lambda x: x["jobId"], reverse=True)
            return [dict(x) for x in items[:limit]]


def create_api_router(
    settings,
    repo,
    track_store,
    scan_service_factory,
    export_service: ExportService,
    timeline_service,
    stats_service,
    map_provider: MapProvider,
) -> APIRouter:
    router = APIRouter(prefix="/api/v1")
    scan_registry = ScanJobRegistry(export_service.data_dir)

    def _public_activity(a: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in a.items() if k != "trackFile"}

    def _start_scan_job(input_dir_str: Optional[str], force: bool) -> str:
        job, ev, is_new = scan_registry.create()
        if not is_new:
            return job["jobId"]  # Already queued or running; do not spawn duplicate worker
        job_id = job["jobId"]

        def _run() -> None:
            scan_registry.update(job_id, status="running", stage="parse", progress=0.0)
            last_persist = [0.0]

            def _progress(stage: str, frac: float, processed: int, total: int) -> None:
                scan_registry.update(
                    job_id, stage=stage, progress=max(0.0, min(1.0, float(frac))),
                    processed=int(processed), total=int(total),
                )

            def _cancelled() -> bool:
                return ev.is_set()

            try:
                scanner: ScanService = scan_service_factory(input_dir_str)
                report = scanner.scan(
                    force=force, input_dir_override=input_dir_str,
                    progress_cb=_progress, cancel_check=_cancelled,
                )
                if report.get("cancelled"):
                    scan_registry.update(job_id, status="cancelled", errorCode="CANCELLED", errorMessage="Scan cancelled by user", progress=job.get("progress", 0.0))
                else:
                    scan_registry.update(job_id, status="completed", stage="store", progress=1.0, processed=report["totalFitFilesFound"], total=report["totalFitFilesFound"])
            except Exception as exc:
                scan_registry.update(job_id, status="failed", errorCode="SCAN_FAILED", errorMessage=str(exc)[:800], stage="parse")

        threading.Thread(target=_run, daemon=True, name=f"scanjob-{job_id}").start()
        return job_id

    # ---------------- Health & Config ----------------
    @router.get("/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "schemaVersion": SCHEMA_VERSION,
            "parserVersion": PARSER_VERSION,
            "ruleVersion": RULE_VERSION,
        }

    @router.get("/config")
    def get_config() -> dict[str, Any]:
        ff_ok = export_service.ffmpeg.is_available()
        return {
            "timezone": settings.timezone,
            "map": map_provider.public_config(),
            "mapTileUrl": settings.map_tile_url,
            "mapTileAttribution": settings.map_tile_attribution,
            "mapSourceCrs": settings.map_source_crs,
            "mapDisplayCrs": settings.map_display_crs,
            "playback": {
                "defaultMode": settings.default_playback_mode,
                "interActivityGapMs": settings.inter_activity_gap_ms,
                "gapCompressionThresholdMs": settings.gap_compression_threshold_ms,
                "speedOptions": settings.speed_options,
            },
            "track": {
                "minimumValidPoints": settings.minimum_valid_points,
                "gapSplitSeconds": settings.gap_split_seconds,
                "jumpSpeedKmh": settings.jump_speed_kmh,
            },
            "video": {
                "width": settings.video_width,
                "height": settings.video_height,
                "fps": settings.video_fps,
                "defaultDurationMode": settings.video_default_duration_mode,
                "durationOptions": settings.video_duration_options,
                "resolutionOptions": [[1920, 1080], [1280, 720]],
                "ffmpegAvailable": ff_ok,
                "ffmpegVersion": export_service.ffmpeg.version_string() if ff_ok else None,
                "mp4Available": ff_ok,
            },
            "availableMonths": repo.available_months(),
            "minimumValidPoints": settings.minimum_valid_points,
            "gapSplitSeconds": settings.gap_split_seconds,
            "jumpSpeedKmh": settings.jump_speed_kmh,
        }

    @router.post("/config/timezone")
    def update_timezone(body: TimezoneUpdateRequest) -> dict[str, Any]:
        try:
            get_tz(body.timezone)
            if body.timezone != "Asia/Shanghai":
                ZoneInfo(body.timezone)
        except ZoneInfoNotFoundError:
            raise HTTPException(status_code=400, detail=f"Invalid IANA timezone: {body.timezone}")
        settings.timezone = body.timezone
        tz = get_tz(body.timezone)
        with repo.db.transaction() as conn:
            rows = conn.execute("SELECT id, start_time_utc_ms FROM activities WHERE start_time_utc_ms IS NOT NULL").fetchall()
            for r in rows:
                local_d = local_date_str(r["start_time_utc_ms"], body.timezone)
                conn.execute("UPDATE activities SET local_start_date = ?, updated_at_utc_ms = ? WHERE id = ?", (local_d, int(time.time() * 1000), r["id"]))
        (export_service.data_dir / "runtime_config.json").write_text(
            json.dumps({"timezone": body.timezone}, ensure_ascii=False), encoding="utf-8",
        )
        return get_config()

    # ---------------- Activities & tracks ----------------
    @router.get("/activities")
    def list_activities(
        month: Optional[str] = Query(default=None),
        classification: Optional[str] = Query(default=None),
        quality: Optional[str] = Query(default=None),
        page: int = Query(default=1, ge=1),
        pageSize: int = Query(default=100, ge=1, le=1000),
    ) -> dict[str, Any]:
        res = repo.list_activities(month=month, classification=classification, quality=quality, page=page, page_size=pageSize)
        return {
            "items": [_public_activity(a) for a in res["items"]],
            "page": res["page"],
            "pageSize": res["pageSize"],
            "total": res["total"],
        }

    @router.get("/activities/{activity_id}")
    def get_activity(activity_id: str) -> dict[str, Any]:
        act = repo.get_activity(activity_id)
        if act is None:
            raise HTTPException(status_code=404, detail="Activity not found")
        out = _public_activity(act)
        out["coordinateReference"] = "WGS84"
        out["diagnostics"] = repo.list_diagnostics(activity_id=activity_id, limit=200)["items"]
        track_payload = track_store.read_raw(activity_id) if track_store.exists(activity_id) else None
        out["laps"] = track_payload.get("laps", []) if track_payload else []
        out["hasTrackCache"] = track_payload is not None
        return out

    @router.get("/activities/{activity_id}/track")
    def get_activity_track(
        activity_id: str,
        detail: str = Query(default="full"),
    ) -> dict[str, Any]:
        if detail not in ("full", "display"):
            raise HTTPException(status_code=400, detail="detail must be full or display")
        act = repo.get_activity(activity_id)
        if act is None:
            raise HTTPException(status_code=404, detail="Activity not found")
        payload = track_store.get_track_api(activity_id, detail=detail, tz_name=settings.timezone)
        if payload is None:
            return {
                "formatVersion": 1, "activityId": activity_id, "coordinateReference": "WGS84",
                "segments": [], "laps": [], "emptyReason": f"Activity classification {act['classification']} has no map track cache",
            }
        return payload

    # ---------------- Stats ----------------
    @router.get("/stats")
    def get_stats(
        month: Optional[str] = Query(default=None),
        cursorUtcMs: Optional[float] = Query(default=None),
        classification: str = Query(default="OUTDOOR_TRACK"),
        mode: str = Query(default="compressed"),
    ) -> dict[str, Any]:
        return stats_service.get_stats(
            month=month, classification=classification, cursor_utc_ms=cursorUtcMs, mode=mode,
        )

    @router.get("/playback/timeline")
    def get_timeline(
        mode: str = Query(default="compressed"),
        months: Optional[str] = Query(default=None),
        selectedActivityId: Optional[str] = Query(default=None),
    ) -> dict[str, Any]:
        month_list = [m.strip() for m in months.split(",") if m.strip()] if months else None
        acts = repo.list_activities(classification="OUTDOOR_TRACK", page=1, page_size=1000)["items"]
        try:
            return timeline_service.compile(acts, mode=mode, filter_months=month_list, selected_activity_id=selectedActivityId)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/diagnostics")
    def list_diagnostics(
        activityId: Optional[str] = None,
        sourceFileId: Optional[str] = None,
        code: Optional[str] = None,
        severity: Optional[str] = None,
        limit: int = Query(default=200, ge=1, le=2000),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        return repo.list_diagnostics(
            activity_id=activityId, source_file_id=sourceFileId, code=code, severity=severity, limit=limit, offset=offset,
        )

    @router.get("/scan/report")
    def get_scan_report() -> dict[str, Any]:
        p = export_service.data_dir / "logs" / "last_scan_report.json"
        if not p.is_file():
            return {"exists": False}
        return json.loads(p.read_text(encoding="utf-8"))

    # ---------------- Scan & jobs ----------------
    @router.post("/scan")
    def start_scan(req: Optional[ScanRequest] = Body(default=None)) -> dict[str, str]:
        body = req or ScanRequest()
        input_dir = body.inputDir or settings.input_dir
        p = Path(input_dir)
        resolved = (TRAILBLOOM_ROOT / p).resolve() if not p.is_absolute() else p.resolve()
        if not resolved.is_dir():
            raise HTTPException(status_code=400, detail=f"Input directory not found: {input_dir}")
        # Prevent scanning app data dir itself accidentally
        if resolved == export_service.data_dir.resolve():
            raise HTTPException(status_code=400, detail="Input directory cannot be the application data directory")
        job_id = _start_scan_job(str(resolved), body.force)
        return {"jobId": job_id}

    @router.get("/jobs")
    def list_jobs() -> dict[str, Any]:
        items = scan_registry.list(limit=20) + repo.list_export_jobs(limit=40)
        return {"items": items[:60]}

    @router.post("/jobs/clear")
    def clear_jobs(includeCompleted: bool = Query(default=False)) -> dict[str, Any]:
        """Clear terminal export jobs (failed/cancelled by default; completed on request)."""
        return export_service.clear_jobs(include_completed=includeCompleted)

    @router.get("/jobs/{job_id}")
    def get_job(job_id: str) -> dict[str, Any]:
        sj = scan_registry.get(job_id)
        if sj is not None:
            return sj
        ej = repo.get_export_job(job_id)
        if ej is not None:
            return ej
        raise HTTPException(status_code=404, detail="Job not found")

    @router.post("/jobs/{job_id}/cancel")
    def cancel_job(job_id: str) -> dict[str, Any]:
        sj = scan_registry.get(job_id)
        if sj is not None:
            return scan_registry.cancel(job_id) or sj
        ok = export_service.cancel_job(job_id)
        if not ok:
            raise HTTPException(status_code=404, detail="Job not found")
        return repo.get_export_job(job_id)  # type: ignore[return-value]

    @router.post("/jobs/{job_id}/retry")
    def retry_job(
        job_id: str, request: Request, autoStart: Optional[bool] = Query(default=None)
    ) -> dict[str, Any]:
        internal = repo.get_export_job_internal(job_id)
        if internal is not None:
            if internal["status"] in ("completed",):
                raise HTTPException(status_code=400, detail="Completed job does not need retry")
            base_url = str(request.base_url).rstrip("/")
            internal["request"]["baseUrl"] = base_url
            with repo.db.transaction() as conn:
                conn.execute(
                    "UPDATE export_jobs SET status='queued', progress=0, output_file=NULL, error_code=NULL, error_message=NULL, request_json=?, updated_at_utc_ms=? WHERE id=?",
                    (json.dumps(internal["request"], ensure_ascii=False), int(time.time() * 1000), job_id),
                )
            # Clear the previous run's manifest (targetDurationMs, frame/encoding details) and
            # cancellation flag so a failed/cancelled job can be exported again cleanly.
            repo.update_job_runtime(
                job_id, persist=True, cancelRequested=False, stage="export",
                processed=0, total=100, manifest={},
            )
            # Jobs created with autoStart=False are driven by an explicit artifact upload
            # (e.g. interactive browser runner); retry keeps that behaviour unless the
            # caller explicitly asks for a headless worker.
            original_auto_start = bool(internal.get("runtime", {}).get("autoStart", True))
            should_start = original_auto_start if autoStart is None else bool(autoStart)
            if should_start:
                export_service._start_headless_worker(job_id)
            return repo.get_export_job(job_id)  # type: ignore[return-value]
        sj = scan_registry.get(job_id)
        if sj is not None:
            scan_registry.cancel(job_id)
            with scan_registry._lock:
                scan_registry.jobs.pop(job_id, None)
            return {"jobId": _start_scan_job(None, bool(sj.get("force", False)))}
        raise HTTPException(status_code=404, detail="Job not found")

    # ---------------- Export jobs ----------------
    @router.post("/export/png")
    def create_png_export(
        req: PngExportRequest, request: Request, autoStart: bool = Query(default=True)
    ) -> dict[str, str]:
        base_url = str(request.base_url).rstrip("/")
        job_id = export_service.create_png_job(req.model_dump(), base_url=base_url, auto_start=autoStart)
        return {"jobId": job_id}

    @router.post("/export/video")
    def create_video_export(
        req: VideoExportRequest, request: Request, autoStart: bool = Query(default=True)
    ) -> dict[str, str]:
        try:
            base_url = str(request.base_url).rstrip("/")
            job_id = export_service.create_video_job(req.model_dump(), base_url=base_url, auto_start=autoStart)
        except FfmpegNotAvailableError as exc:
            # Capability gap, not a bad request: reject before any job/file is created.
            raise HTTPException(status_code=409, detail=exc.detail) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return {"jobId": job_id}

    @router.post("/export/jobs/{job_id}/report")
    def report_export_job(job_id: str, body: ClientJobReport) -> dict[str, Any]:
        try:
            # The schema default stays "export" for existing callers, but an omitted stage
            # must preserve the current runtime phase instead of resetting it.
            stage = body.stage if "stage" in body.model_fields_set else None
            return export_service.report_from_client(
                job_id, status=body.status, progress=body.progress,
                error_code=body.errorCode, error_message=body.errorMessage,
                stage=stage, manifest=body.manifest,
            )
        except KeyError:
            raise HTTPException(status_code=404, detail="Job not found")

    @router.post("/export/jobs/{job_id}/artifact")
    async def upload_export_artifact(job_id: str, request: Request) -> dict[str, Any]:
        data = await request.body()
        try:
            return export_service.save_artifact(job_id, data)
        except KeyError:
            raise HTTPException(status_code=404, detail="Job not found")
        except PermissionError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            # Invalid artifact must fail job cleanly without delivering partial file
            repo.update_export_job_if_status_in(
                job_id, ("queued", "running"), status="failed",
                errorCode="INVALID_ARTIFACT", errorMessage=str(exc),
            )
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @router.get("/export/jobs/{job_id}/manifest")
    def get_export_manifest(job_id: str) -> dict[str, Any]:
        internal = repo.get_export_job_internal(job_id)
        if internal is None:
            raise HTTPException(status_code=404, detail="Job not found")
        return {
            "jobId": job_id,
            "kind": internal["kind"],
            "request": {k: v for k, v in internal["request"].items()},
            "manifest": internal.get("runtime", {}).get("manifest", {}),
            "status": internal["status"],
            "outputFile": repo.get_export_job(job_id)["outputFile"],  # type: ignore[index]
        }

    @router.get("/exports/{filename}")
    def download_export(filename: str) -> FileResponse:
        try:
            p = safe_child_dir(export_service.exports_dir, filename)
        except ValueError:
            raise HTTPException(status_code=400, detail="Only bare filenames inside data/exports are allowed")
        if not p.is_file() or p.name.startswith(".tmp_"):
            raise HTTPException(status_code=404, detail="Export file not found")
        mt = {".png": "image/png", ".webm": "video/webm", ".mp4": "video/mp4"}.get(p.suffix.lower(), "application/octet-stream")
        return FileResponse(str(p), media_type=mt, filename=p.name, content_disposition_type="inline")

    # ---------------- Coordinates (section 15.9) ----------------
    @router.post("/coordinates/convert")
    def convert_coordinates(body: CoordinateConvertRequest) -> dict[str, Any]:
        target = body.targetCrs or "GCJ02"
        coords = body.coordinates
        # Accept single pair [lon, lat] or list of pairs
        if coords and isinstance(coords[0], (int, float)):
            coords = [coords]
        cleaned: list[list[float]] = []
        for item in coords:
            if isinstance(item, (list, tuple)) and len(item) >= 2:
                cleaned.append([float(item[0]), float(item[1])])
        return map_provider.convert_coordinates(cleaned, target_crs=target)

    # ---------------- Classification overrides (section 4.2) ----------------
    @router.post("/classification-overrides")
    def classification_override(body: ClassificationOverrideRequest) -> dict[str, Any]:
        cls_val = body.classification.strip().upper()
        target: Optional[Classification] = None
        if cls_val != "AUTO":
            try:
                target = Classification(cls_val)
            except ValueError:
                raise HTTPException(status_code=400, detail=f"Invalid classification value: {body.classification}")
            if target == Classification.PARSE_ERROR:
                raise HTTPException(status_code=400, detail="PARSE_ERROR cannot be set as a manual override")
        if repo.get_activity(body.activityId) is None:
            raise HTTPException(status_code=404, detail="Activity not found")
        repo.set_override_value(body.activityId, target.value if target else None)
        scanner: ScanService = scan_service_factory(None)
        act = scanner.reprocess_activity_override(body.activityId, target)
        return {"activity": _public_activity(act) if act else None, "overrides": repo.get_overrides()}

    @router.get("/classification-overrides")
    def get_classification_overrides() -> dict[str, Any]:
        return {"overrides": repo.get_overrides()}

    return router
