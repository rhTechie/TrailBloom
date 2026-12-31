"""Integration tests for frozen /api/v1 contract, SQLite DDL and export jobs (15.7, 15.8, 15.9)."""
from __future__ import annotations

import json
import shutil
import sqlite3
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.app.main import create_app
from backend.app.settings import Settings, load_settings

REAL_DOWNLOADS = Path(__file__).resolve().parents[2] / "downloads"
REAL_FIT_FILES = sorted(REAL_DOWNLOADS.glob("*.fit")) if REAL_DOWNLOADS.is_dir() else []


@pytest.fixture(scope="module")
def api_env(tmp_path_factory):
    base = tmp_path_factory.mktemp("trailbloom_api")
    in_dir = base / "input_fit"
    in_dir.mkdir()
    data_dir = base / "data"
    data_dir.mkdir()

    # Copy 2 small outdoor + 1 small indoor real FIT files for realistic full-pipeline coverage
    chosen: list[Path] = []
    if REAL_FIT_FILES:
        # Pick smallest 2 files for fast real parse
        small = sorted(REAL_FIT_FILES, key=lambda p: p.stat().st_size)
        picked = small[:2]
        for idx, src in enumerate(picked):
            dst = in_dir / f"ride_{idx}.fit"
            shutil.copyfile(src, dst)
            chosen.append(dst)
        # Exact duplicate of first file (different filename, identical bytes -> content hash dedup)
        if chosen:
            shutil.copyfile(chosen[0], in_dir / "duplicate_copy.fit")

    s = load_settings({"input_dir": str(in_dir), "data_dir": str(data_dir), "map_display_crs": "WGS84"})
    app = create_app(settings_obj=s, input_dir=in_dir, data_dir=data_dir)
    with TestClient(app) as client:
        # Run real scan synchronously through service for deterministic setup
        scanner = app.state.scan_service_factory(None)
        report = scanner.scan(force=False)
        yield {"client": client, "app": app, "in_dir": in_dir, "data_dir": data_dir, "scan_report": report, "chosen": chosen}


def test_health_exact_contract(api_env):
    r = api_env["client"].get("/api/v1/health")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("application/json")
    assert r.json() == {"status": "ok", "schemaVersion": 1, "parserVersion": "fitparse-1.2.0", "ruleVersion": "1"}


def test_sqlite_ddl_tables_and_columns_exact(api_env):
    db_path = api_env["data_dir"] / "index.sqlite"
    con = sqlite3.connect(str(db_path))
    tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    assert {"source_files", "activities", "parse_diagnostics", "export_jobs"}.issubset(tables)

    expected_cols = {
        "source_files": {"id", "path", "file_name", "sha256", "size_bytes", "modified_at_utc_ms", "status", "parser_version", "rule_version", "created_at_utc_ms", "updated_at_utc_ms"},
        "activities": {"id", "source_file_id", "start_time_utc_ms", "end_time_utc_ms", "local_start_date", "sport", "sub_sport", "classification", "classification_reason", "confidence", "distance_m", "ascent_m", "descent_m", "moving_time_s", "elapsed_time_s", "summary_source", "available_metrics_json", "bounds_wgs84_json", "point_count", "segment_count", "track_file", "quality_flags_json", "created_at_utc_ms", "updated_at_utc_ms"},
        "parse_diagnostics": {"id", "source_file_id", "activity_id", "stage", "severity", "code", "message", "details_json", "created_at_utc_ms"},
        "export_jobs": {"id", "kind", "status", "request_json", "progress", "output_file", "error_code", "error_message", "created_at_utc_ms", "updated_at_utc_ms"},
    }
    for tbl, cols in expected_cols.items():
        actual = {r[1] for r in con.execute(f"PRAGMA table_info({tbl})").fetchall()}
        assert actual == cols, f"{tbl} columns mismatch: {actual ^ cols}"
    con.close()


@pytest.mark.skipif(len(REAL_FIT_FILES) == 0, reason="Real downloads FIT dataset not present")
def test_real_scan_async_job_and_duplicate_and_corrupt_files(tmp_path):
    in_dir = tmp_path / "in"
    in_dir.mkdir()
    # Pick one outdoor road FIT and one indoor FIT by reading filenames known from dataset: use real scanner on small sample
    # We locate an indoor and an outdoor file via ScanService on two smallest files: to guarantee INDOOR included, scan 4 files in isolated dir
    small = sorted(REAL_FIT_FILES, key=lambda p: p.stat().st_size)[:3]
    for i, src in enumerate(small):
        shutil.copyfile(src, in_dir / f"sample_{i}.fit")
    # Exact duplicate file content
    shutil.copyfile(in_dir / "sample_0.fit", in_dir / "copy_of_0.fit")
    # Corrupted FIT file
    (in_dir / "broken.fit").write_bytes(b"GARBAGE_NOT_FIT_BINARY_CONTENT_123456789")

    s = load_settings({"input_dir": str(in_dir), "data_dir": str(tmp_path / "data")})
    app = create_app(settings_obj=s, input_dir=in_dir, data_dir=tmp_path / "data")
    with TestClient(app) as client:
        r = client.post("/api/v1/scan", json={"inputDir": str(in_dir), "force": False})
        assert r.status_code == 200
        assert set(r.json().keys()) == {"jobId"}
        job_id = r.json()["jobId"]
        assert job_id.startswith("scan-")

        deadline = time.time() + 60
        job = None
        while time.time() < deadline:
            jr = client.get(f"/api/v1/jobs/{job_id}")
            assert jr.status_code == 200
            job = jr.json()
            expected_job_keys = {"jobId", "kind", "status", "progress", "stage", "processed", "total", "errorCode", "errorMessage", "outputFile"}
            assert set(job.keys()) == expected_job_keys
            assert job["kind"] == "scan"
            assert job["status"] in ("queued", "running", "completed", "failed", "cancelled")
            assert 0.0 <= job["progress"] <= 1.0
            if job["status"] in ("completed", "failed", "cancelled"):
                break
            time.sleep(0.2)
        assert job["status"] == "completed"

        report = client.get("/api/v1/scan/report").json()
        assert report["totalFitFilesFound"] == 5
        # 4 unique files -> 3 valid unique FITs (sample_0/1/2) + 1 PARSE_ERROR = 4 activities? sample files count = 3 unique valid + duplicate + broken = 5 files
        assert report["outcomeCounts"]["duplicate"] == 1
        assert report["outcomeCounts"]["failed"] == 1
        assert report["outcomeSum"] == 5
        assert report["additiveCheck"] is True

        # Duplicate diagnostic in DB
        diags = client.get("/api/v1/diagnostics", params={"code": "DUPLICATE_SOURCE_FILE"}).json()
        assert diags["total"] >= 1

        # PARSE_ERROR activity present with null metrics (never 0) and parse diagnostic
        err_acts = client.get("/api/v1/activities", params={"classification": "PARSE_ERROR", "pageSize": 10}).json()
        assert err_acts["total"] == 1
        pe = err_acts["items"][0]
        assert pe["distanceM"] is None and pe["ascentM"] is None
        pe_detail = client.get(f"/api/v1/activities/{pe['id']}").json()
        assert pe_detail["qualityFlags"] and "PARSE_ERROR" in pe_detail["qualityFlags"]
        assert any(d["code"] != "" for d in pe_detail["diagnostics"])


@pytest.mark.skipif(len(REAL_FIT_FILES) == 0, reason="Real downloads FIT dataset not present")
def test_activities_track_and_stats_api_contract(api_env):
    client = api_env["client"]
    r = client.get("/api/v1/activities", params={"page": 1, "pageSize": 100})
    assert r.status_code == 200
    body = r.json()
    assert set(["items", "page", "pageSize", "total"]).issubset(body.keys())
    assert body["page"] == 1 and body["pageSize"] == 100

    outdoor = client.get("/api/v1/activities", params={"classification": "OUTDOOR_TRACK", "pageSize": 100}).json()
    for it in outdoor["items"]:
        assert len(it["id"]) == 32 and all(c in "0123456789abcdef" for c in it["id"])
        for k in ("fileName", "startTimeUtcMs", "endTimeUtcMs", "localStartDate", "classification", "availableMetrics", "pointCount", "segmentCount"):
            assert k in it
        assert "/" not in it["fileName"] and "\\" not in it["fileName"]

    if outdoor["items"]:
        act_id = outdoor["items"][0]["id"]
        detail = client.get(f"/api/v1/activities/{act_id}").json()
        assert detail["classification"] == "OUTDOOR_TRACK" and detail["fileName"]
        assert "classificationReason" in detail and "qualityFlags" in detail

        tr_full = client.get(f"/api/v1/activities/{act_id}/track", params={"detail": "full"})
        assert tr_full.status_code == 200
        tf = tr_full.json()
        assert tf["formatVersion"] == 1 and tf["coordinateReference"] == "WGS84" and tf["activityId"] == act_id
        pts = [p for s in tf["segments"] for p in s["points"]]
        assert len(pts) > 0
        assert all("timestampLocal" in p for p in pts)
        assert all(p["powerW"] is None for p in pts)  # this dataset has no power in outdoor rides -> null not 0

        tr_disp = client.get(f"/api/v1/activities/{act_id}/track", params={"detail": "display"}).json()
        disp_pts = [p for s in tr_disp["segments"] for p in s["points"]]
        expected_disp_count = sum(len(range(0, len(s["points"]), 5)) for s in tf["segments"])
        assert len(disp_pts) == expected_disp_count

    # Stats year and month frozen 8 keys
    expected_stats_keys = {"scope", "distanceM", "ascentM", "activityCount", "activeDayCount", "movingTimeS", "partialActivityId", "summarySource"}
    st_year = client.get("/api/v1/stats").json()
    assert set(st_year.keys()) == expected_stats_keys and st_year["scope"] == "year"
    assert st_year["summarySource"] in ("session", "recomputed", "mixed")
    months = sorted({it["localStartDate"][:7] for it in outdoor["items"] if it.get("localStartDate")})
    if months:
        st_m = client.get("/api/v1/stats", params={"month": months[0]}).json()
        assert st_m["scope"] == "month" and st_m["activityCount"] <= st_year["activityCount"]


def test_export_jobs_png_validation_atomic_save_and_path_confinement(api_env, sample_png_bytes):
    client = api_env["client"]
    # PNG job per frozen request body
    r = client.post("/api/v1/export/png", params={"autoStart": False}, json={"months": [], "width": 1920, "height": 1080, "title": "测试总图"})
    assert r.status_code == 200 and set(r.json().keys()) == {"jobId"}
    job_id = r.json()["jobId"]
    j0 = client.get(f"/api/v1/jobs/{job_id}").json()
    assert j0["status"] in ("queued", "running") and j0["outputFile"] is None and 0.0 <= j0["progress"] <= 1.0

    # Upload invalid PNG -> 422 and job failed (never fake success)
    bad = client.post(f"/api/v1/export/jobs/{job_id}/artifact", content=b"not a png at all")
    assert bad.status_code == 422
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "failed"

    # Valid PNG on a fresh job -> completed, server-generated filename, relative URL download
    r2 = client.post("/api/v1/export/png", params={"autoStart": False}, json={"months": ["2026-03"], "width": 800, "height": 600, "title": "测试总图"})
    jid2 = r2.json()["jobId"]
    up = client.post(f"/api/v1/export/jobs/{jid2}/artifact", content=sample_png_bytes)
    assert up.status_code == 200
    done = client.get(f"/api/v1/jobs/{jid2}").json()
    assert done["status"] == "completed" and done["progress"] == 1.0
    assert done["outputFile"] == f"/api/v1/exports/{jid2}.png"
    assert not Path(done["outputFile"]).is_absolute() and ":" not in done["outputFile"]

    dl = client.get(done["outputFile"])
    assert dl.status_code == 200 and dl.headers["content-type"] == "image/png" and dl.content == sample_png_bytes
    assert (api_env["data_dir"] / "exports" / f"{jid2}.png").is_file()

    # Video job request shape + MP4 with missing FFmpeg rejected before creating a job
    rv = client.post("/api/v1/export/video", params={"autoStart": False}, json={
        "months": [], "mode": "compressed", "durationSeconds": 30, "width": 1920, "height": 1080, "fps": 30, "format": "webm",
    })
    assert rv.status_code == 200
    vid_jid = rv.json()["jobId"]
    assert client.get(f"/api/v1/jobs/{vid_jid}").json()["status"] in ("queued", "running")

    if not api_env["app"].state.export_service.ffmpeg.is_available():
        jobs_before = {j["jobId"] for j in client.get("/api/v1/jobs").json()["items"]}
        rmp4 = client.post("/api/v1/export/video", params={"autoStart": False}, json={"months": [], "format": "mp4"})
        assert rmp4.status_code == 409
        assert set(rmp4.json().keys()) == {"detail"}
        detail_mp4 = rmp4.json()["detail"]
        assert isinstance(detail_mp4, str) and detail_mp4.startswith("FFMPEG_NOT_AVAILABLE")
        assert "ffmpeg" in detail_mp4.lower() and "webm" in detail_mp4.lower()
        # No job was created and no MP4 artifact was written.
        jobs_after = {j["jobId"] for j in client.get("/api/v1/jobs").json()["items"]}
        assert jobs_after == jobs_before
        assert not list((api_env["data_dir"] / "exports").glob("*.mp4"))

    # Path traversal attempts rejected (never reads outside data/exports)
    assert client.get("/api/v1/exports/..%2Findex.sqlite").status_code in (400, 404)
    assert client.get(f"/api/v1/exports/..%5C..%5Cindex.sqlite").status_code in (400, 404)
    assert client.get("/api/v1/exports/.tmp_nonexistent.png").status_code == 404

    # Unknown job returns 404 JSON
    r404 = client.get("/api/v1/jobs/nonexistent-job")
    assert r404.status_code == 404 and r404.headers["content-type"].startswith("application/json")


def test_coordinates_convert_gcj02_and_outside_china(api_env):
    client = api_env["client"]
    r = client.post("/api/v1/coordinates/convert", json={"coordinates": [[118.78, 32.04], [-74.006, 40.7128]]})
    assert r.status_code == 200 and r.headers["content-type"].startswith("application/json")
    body = r.json()
    assert body["coordinateReference"] == "GCJ02"
    assert body["coordinates"][0] != [118.78, 32.04]  # inside China shifted
    assert abs(body["coordinates"][0][0] - 118.78) < 0.01  # small realistic GCJ-02 offset (~hundreds of meters)
    assert body["coordinates"][1] == [-74.006, 40.7128]  # outside China unchanged


def test_classification_override_and_timezone_projection(api_env):
    client = api_env["client"]
    acts = client.get("/api/v1/activities", params={"pageSize": 1}).json()["items"]
    assert acts
    aid = acts[0]["id"]
    orig_cls = acts[0]["classification"]

    r = client.post("/api/v1/classification-overrides", json={"activityId": aid, "classification": "OUTDOOR_TRACK"})
    assert r.status_code == 200
    overridden = r.json()["activity"]
    assert overridden["classification"] == "OUTDOOR_TRACK"
    assert "manual_override" in overridden["classificationReason"]
    if overridden["pointCount"] >= 2:
        assert (api_env["data_dir"] / "tracks" / f"{aid}.json.gz").is_file()

    # Clear override back to AUTO (reprocesses original auto classification)
    r_clear = client.post("/api/v1/classification-overrides", json={"activityId": aid, "classification": "AUTO"})
    assert r_clear.status_code == 200
    assert r_clear.json()["activity"]["classification"] == orig_cls

    # Timezone update recomputes local_start_date without modifying UTC timestamps
    before = client.get(f"/api/v1/activities/{aid}").json()
    r_tz = client.post("/api/v1/config/timezone", json={"timezone": "UTC"})
    assert r_tz.status_code == 200
    after = client.get(f"/api/v1/activities/{aid}").json()
    assert after["startTimeUtcMs"] == before["startTimeUtcMs"]
    # Restore Asia/Shanghai
    client.post("/api/v1/config/timezone", json={"timezone": "Asia/Shanghai"})
