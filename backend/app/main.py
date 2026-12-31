"""FastAPI application factory, static resource mounting and exception handlers (section 15.3)."""
from __future__ import annotations

import json
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi import APIRouter
from starlette.concurrency import run_in_threadpool
import orjson

from .application.export_service import ExportService
from .application.playback_service import PlaybackTimelineService
from .application.scan_service import ScanService
from .application.statistics_service import StatisticsService
from .infrastructure.ffmpeg import FfmpegAdapter
from .infrastructure.map_provider import MapProvider
from .infrastructure.repositories import ActivityRepository
from .infrastructure.track_store import TrackStore
from .interfaces.api import create_api_router
from .settings import (
    APP_VERSION,
    Settings,
    TRAILBLOOM_ROOT,
    load_settings,
    resolve_data_dir,
    resolve_input_dir,
)

logger = logging.getLogger("trailbloom")


class ORJSONSafeResponse(JSONResponse):
    media_type = "application/json"

    def render(self, content: Any) -> bytes:
        return orjson.dumps(content, option=orjson.OPT_NON_STR_KEYS | orjson.OPT_SERIALIZE_NUMPY)


def create_app(
    settings_obj: Optional[Settings] = None,
    input_dir: Optional[str | Path] = None,
    data_dir: Optional[str | Path] = None,
    static_dir: Optional[str | Path] = None,
    run_startup_scan: bool = False,
) -> FastAPI:
    s = settings_obj.model_copy(deep=True) if settings_obj is not None else load_settings()
    resolved_data_dir = Path(data_dir).resolve() if data_dir is not None else resolve_data_dir(s)
    resolved_input_dir = Path(input_dir).resolve() if input_dir is not None else resolve_input_dir(s)

    for sub in ("tracks", "exports", "logs"):
        (resolved_data_dir / sub).mkdir(parents=True, exist_ok=True)

    # Persisted runtime timezone override (unless explicitly overridden via TIMEZONE env var)
    rt_cfg_path = resolved_data_dir / "runtime_config.json"
    if rt_cfg_path.is_file() and not os.environ.get("TIMEZONE"):
        try:
            tz_val = json.loads(rt_cfg_path.read_text(encoding="utf-8")).get("timezone")
            if tz_val:
                s.timezone = tz_val
        except Exception:
            pass

    repo = ActivityRepository(resolved_data_dir / "index.sqlite", resolved_data_dir)
    repo.recover_interrupted_jobs()
    track_store = TrackStore(resolved_data_dir / "tracks")
    track_store.cleanup_temp_files()
    map_provider = MapProvider(s)
    ffmpeg = FfmpegAdapter(s.ffmpeg_path or os.environ.get("FFMPEG_PATH"))
    export_service = ExportService(repo, resolved_data_dir, ffmpeg, s)
    timeline_service = PlaybackTimelineService(
        default_mode=s.default_playback_mode,
        inter_activity_gap_ms=s.inter_activity_gap_ms,
        gap_compression_threshold_ms=s.gap_compression_threshold_ms,
    )
    stats_service = StatisticsService(repo, track_store, timeline_service, s.timezone)

    def scan_service_factory(override_input_dir: Optional[str] = None) -> ScanService:
        return ScanService(
            settings=s,
            input_dir=override_input_dir or resolved_input_dir,
            data_dir=resolved_data_dir,
            repo=repo,
            track_store=track_store,
        )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if run_startup_scan:
            # Run initial incremental scan in background on startup
            import threading
            scanner = scan_service_factory(None)
            threading.Thread(target=lambda: scanner.scan(force=False), daemon=True).start()
        yield
        repo.close()

    app = FastAPI(
        title="TrailBloom API",
        version=APP_VERSION,
        lifespan=lifespan,
        default_response_class=ORJSONSafeResponse,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "http://127.0.0.1:8765", "http://localhost:8765",
            "http://127.0.0.1:5173", "http://localhost:5173",
        ],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.exception_handler(HTTPException)
    async def http_exception_handler(request: Request, exc: HTTPException) -> JSONResponse:
        detail = exc.detail if isinstance(exc.detail, (str, dict, list)) else str(exc.detail)
        content = {"detail": detail} if not isinstance(detail, dict) else detail
        return JSONResponse(status_code=exc.status_code, content=content, media_type="application/json")

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
        # Sanitize error messages to avoid echoing non-serializable objects
        return JSONResponse(
            status_code=422,
            content={"detail": "Request validation failed", "errors": json.loads(json.dumps(exc.errors(), default=str))},
            media_type="application/json",
        )

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
        logger.exception("Unhandled API error on %s", request.url.path)
        return JSONResponse(status_code=500, content={"detail": f"Internal server error: {type(exc).__name__}"}, media_type="application/json")

    router = create_api_router(
        settings=s,
        repo=repo,
        track_store=track_store,
        scan_service_factory=scan_service_factory,
        export_service=export_service,
        timeline_service=timeline_service,
        stats_service=stats_service,
        map_provider=map_provider,
    )
    app.include_router(router)

    app.state.settings = s
    app.state.repo = repo
    app.state.data_dir = resolved_data_dir
    app.state.input_dir = resolved_input_dir
    app.state.scan_service_factory = scan_service_factory
    app.state.export_service = export_service

    # Static frontend dist (section 15.1: FastAPI serves frontend/dist and API together)
    dist = Path(static_dir).resolve() if static_dir is not None else (TRAILBLOOM_ROOT / "frontend" / "dist")
    if dist.is_dir():
        assets = dist / "assets"
        if assets.is_dir():
            app.mount("/assets", StaticFiles(directory=str(assets)), name="assets")

        @app.get("/{full_path:path}")
        async def serve_frontend(full_path: str):
            if full_path == "api" or full_path.startswith("api/"):
                return JSONResponse(status_code=404, content={"detail": "Not Found"}, media_type="application/json")
            if full_path:
                try:
                    candidate = (dist / full_path).resolve()
                    if dist in candidate.parents and candidate.is_file():
                        return FileResponse(str(candidate))
                except OSError:
                    pass
            index_html = dist / "index.html"
            if index_html.is_file():
                return FileResponse(str(index_html), media_type="text/html")
            return JSONResponse(status_code=404, content={"detail": "Frontend build not found (run npm run build)"}, media_type="application/json")

    return app


# Lazy default ASGI app for `uvicorn backend.app.main:app` (PEP 562 module __getattr__).
# Crucial: `from backend.app.main import create_app` (tests, CLI, scripts) must NOT instantiate a second
# application on the default data directory or mark running export jobs as interrupted.
def __getattr__(name: str):
    if name == "app":
        instance = create_app()
        globals()["app"] = instance
        return instance
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
