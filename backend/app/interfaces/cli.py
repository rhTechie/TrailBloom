r"""TrailBloom CLI: scan, serve, export (sections 15.3, 15.12).

Examples from TrailBloom root:
  python -m backend.app.interfaces.cli scan --input ..\downloads --data-dir .\data
  python -m backend.app.interfaces.cli serve --host 127.0.0.1 --port 8765
  python -m backend.app.interfaces.cli export --type png --months 2026-03,2026-04
"""
from __future__ import annotations

import argparse
import json
import socket
import sys
import threading
import time
from pathlib import Path
from typing import Any, Optional

import httpx
import uvicorn

from ..settings import Settings, TRAILBLOOM_ROOT, load_settings, resolve_data_dir, resolve_input_dir


def _print_json(obj: Any) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def cmd_scan(args: argparse.Namespace) -> int:
    overrides: dict[str, Any] = {}
    if args.input is not None:
        overrides["input_dir"] = args.input
    if args.data_dir is not None:
        overrides["data_dir"] = args.data_dir
    s = load_settings(overrides)
    input_dir = resolve_input_dir(s)
    data_dir = resolve_data_dir(s)

    # Use ScanService directly (no HTTP server needed for scan command)
    from ..application.scan_service import ScanService
    from ..infrastructure.repositories import ActivityRepository
    from ..infrastructure.track_store import TrackStore

    data_dir.mkdir(parents=True, exist_ok=True)
    for sub in ("tracks", "exports", "logs"):
        (data_dir / sub).mkdir(parents=True, exist_ok=True)
    repo = ActivityRepository(data_dir / "index.sqlite", data_dir)
    track_store = TrackStore(data_dir / "tracks")
    scanner = ScanService(settings=s, input_dir=input_dir, data_dir=data_dir, repo=repo, track_store=track_store)
    try:
        report = scanner.scan(force=args.force)
    finally:
        repo.close()

    summary = {
        "totalFitFilesFound": report["totalFitFilesFound"],
        "outcomeCounts": report["outcomeCounts"],
        "outcomeSum": report["outcomeSum"],
        "additiveCheck": report["additiveCheck"],
        "classificationCounts": report["classificationCounts"],
        "duplicatesCount": report["duplicatesCount"],
        "failureCount": len(report["failures"]),
        "elapsedMs": report["elapsedMs"],
        "peakProcessMemoryMb": report.get("peakProcessMemoryMb"),
        "sourceIntegrity": report["sourceIntegrity"],
        "reportFile": str(data_dir / "logs" / "last_scan_report.json"),
        "databaseFile": str(data_dir / "index.sqlite"),
        "tracksDir": str(data_dir / "tracks"),
    }
    _print_json(summary)
    if args.strict and report["outcomeCounts"].get("failed", 0) > 0:
        return 2
    return 0


def cmd_serve(args: argparse.Namespace) -> int:
    from ..main import create_app

    overrides: dict[str, Any] = {}
    if args.input is not None:
        overrides["input_dir"] = args.input
    if args.data_dir is not None:
        overrides["data_dir"] = args.data_dir
    if args.host is not None:
        overrides["host"] = args.host
    if args.port is not None:
        overrides["port"] = args.port
    s = load_settings(overrides)
    host = s.host or "127.0.0.1"
    port = int(s.port or 8765)
    if host not in ("127.0.0.1", "localhost", "::1"):
        print(f"WARNING: binding non-loopback host {host}; default per frozen spec is 127.0.0.1", file=sys.stderr)

    app = create_app(
        settings_obj=s,
        input_dir=resolve_input_dir(s),
        data_dir=resolve_data_dir(s),
        static_dir=args.static,
        run_startup_scan=args.scan,
    )
    print(f"TrailBloom listening at http://{host}:{port}/", flush=True)
    uvicorn.run(app, host=host, port=port, log_level="info", access_log=False)
    return 0


def _health_ok(base_url: str) -> bool:
    try:
        with httpx.Client(trust_env=False, timeout=2.0) as client:
            r = client.get(base_url.rstrip("/") + "/api/v1/health")
            return r.status_code == 200 and r.json().get("status") == "ok"
    except Exception:
        return False


def cmd_export(args: argparse.Namespace) -> int:
    overrides: dict[str, Any] = {}
    if args.input:
        overrides["input_dir"] = args.input
    if args.data_dir:
        overrides["data_dir"] = args.data_dir
    s = load_settings(overrides)
    input_dir = resolve_input_dir(s)
    data_dir = resolve_data_dir(s)

    base_url = (args.server or "").rstrip("/")
    local_uvicorn: Optional[uvicorn.Server] = None
    server_thread: Optional[threading.Thread] = None

    if not base_url or not _health_ok(base_url):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        base_url = f"http://127.0.0.1:{port}"
        from ..main import create_app
        app = create_app(settings_obj=s, input_dir=input_dir, data_dir=data_dir)
        uvi_cfg = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", access_log=False)
        local_uvicorn = uvicorn.Server(uvi_cfg)
        server_thread = threading.Thread(target=local_uvicorn.run, daemon=True)
        server_thread.start()
        deadline = time.time() + 15
        while time.time() < deadline and not _health_ok(base_url):
            time.sleep(0.15)
        if not _health_ok(base_url):
            print("Failed to start local server for export", file=sys.stderr)
            return 1

    try:
        with httpx.Client(base_url=base_url, timeout=30.0, trust_env=False) as client:
            acts = client.get("/api/v1/activities", params={"pageSize": 1}).json()
            if acts.get("total", 0) == 0:
                print("Database empty; running initial scan before export...", flush=True)
                r = client.post("/api/v1/scan", json={}, timeout=30.0)
                job_id = r.json()["jobId"]
                while True:
                    st = client.get(f"/api/v1/jobs/{job_id}").json()
                    if st["status"] in ("completed", "failed", "cancelled"):
                        break
                    time.sleep(0.5)

            months = [m.strip() for m in args.months.split(",") if m.strip()] if args.months else []
            if args.type == "png":
                resp = client.post("/api/v1/export/png", json={
                    "months": months, "width": args.width, "height": args.height,
                    "title": args.title or "2026 年度骑行轨迹",
                }).json()
            else:
                resp = client.post("/api/v1/export/video", json={
                    "months": months, "mode": args.mode, "durationSeconds": args.duration,
                    "width": args.width, "height": args.height, "fps": args.fps, "format": args.format,
                }).json()
            job_id = resp["jobId"]
            print(f"Created export job {job_id}", flush=True)
            deadline = time.time() + args.timeout_seconds
            last_status = None
            while time.time() < deadline:
                job = client.get(f"/api/v1/jobs/{job_id}").json()
                key = (job["status"], round(job["progress"], 2), job["stage"])
                if key != last_status:
                    print(f"job {job_id}: status={job['status']} stage={job['stage']} progress={job['progress']:.2f}", flush=True)
                    last_status = key
                if job["status"] in ("completed", "failed", "cancelled"):
                    break
                time.sleep(1.0)
            _print_json(job)
            return 0 if job["status"] == "completed" else 2
    finally:
        if local_uvicorn is not None:
            local_uvicorn.should_exit = True
        if server_thread is not None:
            server_thread.join(timeout=5)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="trailbloom", description="TrailBloom local cycling track replay CLI")
    sub = p.add_subparsers(dest="command", required=True)

    ps = sub.add_parser("scan", help="Scan FIT directory and build SQLite + .json.gz track cache")
    ps.add_argument("--input", default=None, help="Input FIT directory (default ../downloads, read-only)")
    ps.add_argument("--data-dir", default=None, help="Application data directory (default ./data)")
    ps.add_argument("--force", action="store_true", help="Re-parse even if content hash is cached")
    ps.add_argument("--strict", action="store_true", help="Exit code 2 if any FIT file failed parsing")
    ps.set_defaults(func=cmd_scan)

    pv = sub.add_parser("serve", help="Start FastAPI server on 127.0.0.1:8765 by default")
    pv.add_argument("--host", default=None, help="Bind host (default 127.0.0.1)")
    pv.add_argument("--port", type=int, default=None, help="Bind port (default 8765)")
    pv.add_argument("--input", default=None, help="Input FIT directory")
    pv.add_argument("--data-dir", default=None, help="Application data directory")
    pv.add_argument("--static", default=None, help="Frontend dist directory")
    pv.add_argument("--scan", action="store_true", help="Run incremental scan in background at startup")
    pv.set_defaults(func=cmd_serve)

    pe = sub.add_parser("export", help="Create PNG or video export job and wait for artifact")
    pe.add_argument("--type", choices=["png", "video"], required=True)
    pe.add_argument("--months", default="", help="Comma-separated YYYY-MM months")
    pe.add_argument("--mode", default="compressed", choices=["compressed", "calendar", "per_activity"])
    pe.add_argument("--width", type=int, default=1920)
    pe.add_argument("--height", type=int, default=1080)
    pe.add_argument("--duration", type=int, default=30, choices=[30, 60, 90])
    pe.add_argument("--fps", type=int, default=30, choices=[30, 60])
    pe.add_argument("--format", default="webm", choices=["webm", "mp4"])
    pe.add_argument("--title", default=None)
    pe.add_argument("--server", default="", help="Running server base URL (starts temporary loopback server when omitted)")
    pe.add_argument("--input", default=None)
    pe.add_argument("--data-dir", default=None)
    pe.add_argument("--timeout-seconds", type=int, default=360)
    pe.set_defaults(func=cmd_export)
    return p


def main(argv: Optional[list[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
