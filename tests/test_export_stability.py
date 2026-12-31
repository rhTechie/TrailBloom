"""Backend export stability tests (review spec 3.6).

Covers:
- MP4 capability gate: HTTP 409 FFMPEG_NOT_AVAILABLE before any job/file exists, while the
  FFmpeg-available path keeps creating jobs and transcoding as before.
- Duplicate submission guard: identical queued/running requests within 2 seconds reuse the
  existing jobId (thread-safe); terminal/expired jobs allow a new job.
- POST /api/v1/jobs/clear: failed/cancelled exports + runtime + associated files are removed,
  completed outputs survive unless includeCompleted=true, scan jobs are untouched.
- New client export stages (preparing/map_ready/recording/uploading/transcoding/completed)
  are persisted and exposed by GET /jobs without breaking terminal protection or completed
  idempotency; legacy stages remain accepted.
"""
from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import backend.app.infrastructure.repositories as repo_module
from backend.app.application.export_service import (
    DUPLICATE_EXPORT_WINDOW_MS,
)
from backend.app.main import create_app
from backend.app.settings import load_settings

VALID_WEBM = b"\x1a\x45\xdf\xa3" + b"\x00" * 4096
FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42" + b"\x01" * 1024


@pytest.fixture
def stability_env(tmp_path):
    in_dir = tmp_path / "input_fit"
    in_dir.mkdir()
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    s = load_settings({"input_dir": str(in_dir), "data_dir": str(data_dir), "map_display_crs": "WGS84"})
    app = create_app(settings_obj=s, input_dir=in_dir, data_dir=data_dir)
    with TestClient(app) as client:
        yield {
            "client": client,
            "app": app,
            "service": app.state.export_service,
            "repo": app.state.repo,
            "data_dir": data_dir,
            "input_dir": in_dir,
            "exports_dir": data_dir / "exports",
        }


def _post_png(client: TestClient, payload: dict, auto_start: bool = False):
    return client.post("/api/v1/export/png", params={"autoStart": auto_start}, json=payload)


def _post_video(client: TestClient, payload: dict, auto_start: bool = False):
    return client.post("/api/v1/export/video", params={"autoStart": auto_start}, json=payload)


def _export_rows(repo) -> list[dict]:
    with repo.db.reader() as conn:
        rows = conn.execute(
            "SELECT id, kind, status, output_file, created_at_utc_ms FROM export_jobs "
            "ORDER BY created_at_utc_ms ASC, id ASC"
        ).fetchall()
    return [dict(r) for r in rows]


def _runtime_sidecar(data_dir: Path) -> dict:
    path = data_dir / "job_runtime.json"
    if not path.is_file():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def _wait_terminal(client: TestClient, job_id: str, timeout: float = 10.0) -> dict:
    deadline = time.time() + timeout
    job: dict = {}
    while time.time() < deadline:
        job = client.get(f"/api/v1/jobs/{job_id}").json()
        if job.get("status") in ("completed", "failed", "cancelled"):
            return job
        time.sleep(0.05)
    return job


def _wait_manifest(client: TestClient, job_id: str, predicate, timeout: float = 10.0) -> dict:
    """Wait for the async MP4 conversion to finish persisting its manifest."""
    deadline = time.time() + timeout
    payload: dict = {}
    while time.time() < deadline:
        payload = client.get(f"/api/v1/export/jobs/{job_id}/manifest").json()
        if predicate(payload):
            return payload
        time.sleep(0.05)
    return payload


# ---------------- 1. MP4 capability gate ----------------
@pytest.mark.parametrize("auto_start", [True, False])
def test_mp4_without_ffmpeg_is_rejected_without_creating_job(stability_env, monkeypatch, auto_start):
    env = stability_env
    client, service, repo, data_dir = env["client"], env["service"], env["repo"], env["data_dir"]
    monkeypatch.setattr(service.ffmpeg, "is_available", lambda: False)
    started_workers: list[str] = []
    monkeypatch.setattr(service, "_start_headless_worker", lambda job_id: started_workers.append(job_id))

    jobs_before = _export_rows(repo)
    files_before = sorted(p.name for p in env["exports_dir"].iterdir())
    payload = {
        "months": ["2026-03"],
        "mode": "compressed",
        "durationMode": "fixed",
        "durationSeconds": 30,
        "playbackProfile": "annual_v1",
        "year": 2026,
        "width": 1280,
        "height": 720,
        "fps": 30,
        "format": "mp4",
    }

    r = _post_video(client, payload, auto_start=auto_start)
    assert r.status_code == 409, r.text
    assert r.headers["content-type"].startswith("application/json")
    body = r.json()
    assert set(body.keys()) == {"detail"}
    detail = body["detail"]
    assert isinstance(detail, str)
    assert detail.startswith("FFMPEG_NOT_AVAILABLE")
    lowered = detail.lower()
    # The message must tell the user how to fix the capability gap.
    assert "ffmpeg" in lowered and "webm" in lowered
    assert "configure" in lowered and "ffmpeg_path" in lowered
    assert "FFmpeg" in detail and "WebM" in detail

    # autoStart=true must not launch a worker, and no job/file may be created.
    assert started_workers == []
    assert _export_rows(repo) == jobs_before
    assert sorted(p.name for p in env["exports_dir"].iterdir()) == files_before
    assert client.get("/api/v1/jobs").json()["items"] == []

    # A retry of the same request is still rejected and still creates nothing.
    again = _post_video(client, payload, auto_start=auto_start)
    assert again.status_code == 409
    assert again.json()["detail"].startswith("FFMPEG_NOT_AVAILABLE")
    assert _export_rows(repo) == jobs_before
    assert started_workers == []


def test_mp4_with_ffmpeg_keeps_existing_job_and_transcode_flow(stability_env, monkeypatch):
    env = stability_env
    client, service, repo = env["client"], env["service"], env["repo"]
    monkeypatch.setattr(service.ffmpeg, "is_available", lambda: True)
    transcode_calls: list[tuple[str, str]] = []

    def fake_transcode(webm_path: Path, mp4_path: Path, timeout_s: int = 600) -> dict:
        transcode_calls.append((webm_path.name, mp4_path.name))
        assert webm_path.is_file(), "uploaded webm must exist before transcoding"
        mp4_path.write_bytes(FAKE_MP4)
        return {"encoder": "libx264", "sizeBytes": len(FAKE_MP4), "ffmpegVersion": "fake-ffmpeg"}

    monkeypatch.setattr(service.ffmpeg, "transcode_webm_to_mp4", fake_transcode)
    payload = {
        "months": [],
        "mode": "compressed",
        "durationMode": "fixed",
        "durationSeconds": 30,
        "playbackProfile": "annual_v1",
        "year": 2026,
        "width": 1280,
        "height": 720,
        "fps": 30,
        "format": "mp4",
    }
    r = _post_video(client, payload, auto_start=False)
    assert r.status_code == 200, r.text
    job_id = r.json()["jobId"]
    manifest = client.get(f"/api/v1/export/jobs/{job_id}/manifest").json()
    assert manifest["request"]["format"] == "mp4"
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] in ("queued", "running")

    up = client.post(f"/api/v1/export/jobs/{job_id}/artifact", content=VALID_WEBM)
    assert up.status_code == 200, up.text
    # MP4 conversion is asynchronous: wait until the converter persists its manifest.
    manifest_payload = _wait_manifest(
        client, job_id, lambda p: p.get("manifest", {}).get("format") == "MP4",
    )
    assert manifest_payload["manifest"]["format"] == "MP4", manifest_payload
    job = _wait_terminal(client, job_id)
    assert job["status"] == "completed", job
    assert job["errorCode"] is None
    assert job["outputFile"] == f"/api/v1/exports/{job_id}.mp4"
    assert job["stage"] == "completed"
    assert transcode_calls == [(f"{job_id}.webm", f"{job_id}.mp4")]

    # Existing behavior: the intermediate WebM stays on disk, and the MP4 is delivered.
    assert (env["exports_dir"] / f"{job_id}.webm").is_file()
    assert (env["exports_dir"] / f"{job_id}.mp4").read_bytes() == FAKE_MP4
    dl = client.get(job["outputFile"])
    assert dl.status_code == 200 and dl.content == FAKE_MP4
    final_manifest = manifest_payload["manifest"]
    assert final_manifest["format"] == "MP4"
    assert final_manifest["mp4"]["encoder"] == "libx264"
    assert len(_export_rows(repo)) == 1


# ---------------- 2. duplicate submission guard ----------------
def test_duplicate_png_submission_reuses_job_and_new_keys_create_new_jobs(stability_env, monkeypatch):
    env = stability_env
    client, service, repo = env["client"], env["service"], env["repo"]
    started_workers: list[str] = []
    monkeypatch.setattr(service, "_start_headless_worker", lambda job_id: started_workers.append(job_id))

    base = {
        "months": ["2026-03", "2026-07"],
        "year": 2026,
        "width": 1280,
        "height": 720,
        "title": "年度骑行",
    }
    r1 = _post_png(client, base, auto_start=True)
    assert r1.status_code == 200, r1.text
    first_id = r1.json()["jobId"]

    # Same payload (autoStart=true again) reuses the job and starts no second worker.
    r2 = _post_png(client, base, auto_start=True)
    assert r2.status_code == 200
    assert r2.json()["jobId"] == first_id
    assert started_workers == [first_id]
    assert len(_export_rows(repo)) == 1

    # Same selected range in a different order is still the same request.
    r_reordered = _post_png(client, {**base, "months": ["2026-07", "2026-03"]}, auto_start=False)
    assert r_reordered.status_code == 200
    assert r_reordered.json()["jobId"] == first_id
    assert len(_export_rows(repo)) == 1

    # Every key dimension (scope/year/title/size/trim) must separate different requests.
    variants = [
        {"months": ["2026-04"]},
        {"year": 2025},
        {"title": "另一张年度图"},
        {"width": 800},
        {"height": 600},
        {"trimEndpoints": {"enabled": True, "meters": 500}},
        {"trimEndpoints": {"enabled": False, "meters": 500}},
    ]
    created = {first_id}
    for change in variants:
        rv = _post_png(client, {**base, **change}, auto_start=False)
        assert rv.status_code == 200, rv.text
        job_id = rv.json()["jobId"]
        assert job_id not in created, f"variant {change} unexpectedly reused {job_id}"
        created.add(job_id)
    assert len(created) == 1 + len(variants)
    assert len(_export_rows(repo)) == 1 + len(variants)


def test_duplicate_video_submission_reuses_job_and_new_keys_create_new_jobs(stability_env, monkeypatch):
    env = stability_env
    client, service, repo = env["client"], env["service"], env["repo"]
    # Allow the format=mp4 variant to be accepted; autoStart=false so nothing is transcoded.
    monkeypatch.setattr(service.ffmpeg, "is_available", lambda: True)

    base = {
        "months": ["2026-03"],
        "mode": "compressed",
        "durationMode": "fixed",
        "durationSeconds": 90,
        "playbackProfile": "annual_v1",
        "year": 2026,
        "width": 1280,
        "height": 720,
        "fps": 30,
        "format": "webm",
        "trimEndpoints": {"enabled": True, "meters": 500},
    }
    r1 = _post_video(client, base, auto_start=False)
    assert r1.status_code == 200, r1.text
    first_id = r1.json()["jobId"]
    r2 = _post_video(client, base, auto_start=False)
    assert r2.status_code == 200
    assert r2.json()["jobId"] == first_id
    assert len(_export_rows(repo)) == 1

    variants = [
        {"months": ["2026-04"]},
        {"year": 2025},
        # The video mode changes the produced timeline, so it must not reuse a job.
        {"mode": "calendar"},
        {"format": "mp4"},
        {"durationSeconds": 120},
        {"width": 1920},
        {"height": 1080},
        {"fps": 60},
        {"trimEndpoints": {"enabled": False, "meters": 500}},
        {"trimEndpoints": {"enabled": True, "meters": 300}},
        # adaptive has no durationSeconds and must not collapse onto the fixed request.
        {"durationMode": "adaptive", "playbackProfile": "annual_v1"},
    ]
    created = {first_id}
    for change in variants:
        payload = {**base, **change}
        if change.get("durationMode") == "adaptive":
            payload.pop("durationSeconds", None)
        rv = _post_video(client, payload, auto_start=False)
        assert rv.status_code == 200, rv.text
        job_id = rv.json()["jobId"]
        assert job_id not in created, f"variant {change} unexpectedly reused {job_id}"
        created.add(job_id)
    assert len(created) == 1 + len(variants)
    assert len(_export_rows(repo)) == 1 + len(variants)


def test_duplicate_window_expires_after_two_seconds(stability_env):
    env = stability_env
    client, repo = env["client"], env["repo"]
    payload = {"months": ["2026-05"], "title": "窗口过期测试"}
    first_id = _post_png(client, payload).json()["jobId"]
    assert _post_png(client, payload).json()["jobId"] == first_id

    # Backdate the active job beyond the 2 s window instead of sleeping in the test.
    aged_ms = repo_module.now_utc_ms() - DUPLICATE_EXPORT_WINDOW_MS - 1
    with repo.db.transaction() as conn:
        conn.execute("UPDATE export_jobs SET created_at_utc_ms = ? WHERE id = ?", (aged_ms, first_id))

    second = _post_png(client, payload)
    assert second.status_code == 200
    assert second.json()["jobId"] != first_id
    assert len(_export_rows(repo)) == 2


@pytest.mark.parametrize("outcome", ["failed", "cancelled", "completed"])
def test_terminal_jobs_do_not_block_new_submission(stability_env, sample_png_bytes, outcome):
    env = stability_env
    client, repo = env["client"], env["repo"]
    payload = {"months": [], "title": f"终态-{outcome}"}
    first_id = _post_png(client, payload).json()["jobId"]

    if outcome == "failed":
        bad = client.post(f"/api/v1/export/jobs/{first_id}/artifact", content=b"not a png")
        assert bad.status_code == 422
        assert client.get(f"/api/v1/jobs/{first_id}").json()["status"] == "failed"
    elif outcome == "cancelled":
        cancelled = client.post(f"/api/v1/jobs/{first_id}/cancel")
        assert cancelled.status_code == 200 and cancelled.json()["status"] == "cancelled"
    else:
        up = client.post(f"/api/v1/export/jobs/{first_id}/artifact", content=sample_png_bytes)
        assert up.status_code == 200, up.text
        assert client.get(f"/api/v1/jobs/{first_id}").json()["status"] == "completed"

    # Terminal jobs are never treated as active duplicates.
    second = _post_png(client, payload)
    assert second.status_code == 200
    assert second.json()["jobId"] != first_id
    assert len(_export_rows(repo)) == 2


def test_retried_job_within_window_is_the_active_duplicate(stability_env):
    env = stability_env
    client, repo = env["client"], env["repo"]
    payload = {"months": [], "title": "重试去重"}
    job_id = _post_png(client, payload).json()["jobId"]
    failed = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "failed", "errorCode": "EXPORT_TIMEOUT", "errorMessage": "timed out"},
    )
    assert failed.status_code == 200 and failed.json()["status"] == "failed"

    retry = client.post(f"/api/v1/jobs/{job_id}/retry")
    assert retry.status_code == 200 and retry.json()["status"] == "queued"
    # The retried job is queued again and still inside the 2 s window: a duplicate submission
    # must attach to it instead of creating a second job.
    again = _post_png(client, payload)
    assert again.status_code == 200
    assert again.json()["jobId"] == job_id
    assert len(_export_rows(repo)) == 1


def test_duplicate_submission_is_thread_safe(stability_env):
    env = stability_env
    service, repo = env["service"], env["repo"]
    payload = {"months": ["2026-08"], "year": 2026, "width": 1280, "height": 720, "title": "并发去重"}
    worker_count = 8
    barrier = threading.Barrier(worker_count)
    results: list[str] = []
    results_lock = threading.Lock()

    def submit() -> None:
        barrier.wait(timeout=10)
        job_id = service.create_png_job(
            dict(payload), base_url="http://127.0.0.1:8765", auto_start=False,
        )
        with results_lock:
            results.append(job_id)

    with ThreadPoolExecutor(max_workers=worker_count) as pool:
        futures = [pool.submit(submit) for _ in range(worker_count)]
        for future in futures:
            future.result(timeout=20)

    assert len(results) == worker_count
    assert len(set(results)) == 1, f"concurrent submissions created multiple jobs: {results}"
    rows = _export_rows(repo)
    assert len(rows) == 1 and rows[0]["id"] == results[0]


def test_duplicate_submission_is_thread_safe_through_api(stability_env):
    env = stability_env
    client, repo = env["client"], env["repo"]
    payload = {"months": ["2026-09"], "year": 2026, "width": 800, "height": 600, "title": "接口并发去重"}
    worker_count = 6
    barrier = threading.Barrier(worker_count)

    def submit(_index: int) -> tuple[int, str]:
        barrier.wait(timeout=10)
        response = _post_png(client, payload, auto_start=False)
        return response.status_code, response.json().get("jobId", "")

    with ThreadPoolExecutor(max_workers=worker_count) as pool:
        outcomes = list(pool.map(submit, range(worker_count)))

    assert all(status == 200 for status, _ in outcomes), outcomes
    job_ids = {job_id for _, job_id in outcomes}
    assert len(job_ids) == 1, f"concurrent API submissions created multiple jobs: {outcomes}"
    rows = _export_rows(repo)
    assert len(rows) == 1 and rows[0]["id"] in job_ids


# ---------------- 3. clear terminal jobs ----------------
def test_clear_jobs_defaults_to_failed_and_cancelled_exports_only(stability_env, sample_png_bytes):
    env = stability_env
    client, repo, data_dir, exports_dir = env["client"], env["repo"], env["data_dir"], env["exports_dir"]

    # Two failed exports (one with stray associated files), one cancelled export.
    failed_id = _post_png(client, {"months": [], "title": "clear-failed-1"}).json()["jobId"]
    stale_webm = exports_dir / f"{failed_id}.webm"
    stale_tmp = exports_dir / f".tmp_{failed_id}.webm_12345"
    stale_webm.write_bytes(b"stale-webm")
    stale_tmp.write_bytes(b"stale-tmp")
    assert client.post(f"/api/v1/export/jobs/{failed_id}/artifact", content=b"bad").status_code == 422

    failed2_id = _post_png(client, {"months": [], "title": "clear-failed-2"}).json()["jobId"]
    assert client.post(f"/api/v1/export/jobs/{failed2_id}/artifact", content=b"bad").status_code == 422

    cancelled_id = _post_png(client, {"months": [], "title": "clear-cancelled"}).json()["jobId"]
    assert client.post(f"/api/v1/jobs/{cancelled_id}/cancel").json()["status"] == "cancelled"

    # A delivered completed export and an active queued export must survive.
    completed_id = _post_png(client, {"months": [], "title": "clear-completed"}).json()["jobId"]
    up = client.post(f"/api/v1/export/jobs/{completed_id}/artifact", content=sample_png_bytes)
    assert up.status_code == 200, up.text
    completed_file = exports_dir / f"{completed_id}.png"
    assert completed_file.is_file()
    active_id = _post_png(client, {"months": [], "title": "clear-active"}).json()["jobId"]

    # Scan jobs live outside export_jobs and must be untouched.
    scan = client.post("/api/v1/scan", json={"inputDir": str(env["input_dir"]), "force": False})
    assert scan.status_code == 200, scan.text
    scan_id = scan.json()["jobId"]
    scan_before = client.get(f"/api/v1/jobs/{scan_id}")
    assert scan_before.status_code == 200 and scan_before.json()["kind"] == "scan"
    assert scan_id in {j["jobId"] for j in client.get("/api/v1/jobs").json()["items"]}

    r = client.post("/api/v1/jobs/clear")
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body.keys()) == {"cleared", "jobIds"}
    assert body["cleared"] == 3
    assert isinstance(body["jobIds"], list)
    assert set(body["jobIds"]) == {failed_id, failed2_id, cancelled_id}

    # Cleared rows and runtime records are gone; completed/active/scan rows remain.
    remaining_ids = {row["id"] for row in _export_rows(repo)}
    assert remaining_ids == {completed_id, active_id}
    for jid in (failed_id, failed2_id, cancelled_id):
        assert client.get(f"/api/v1/jobs/{jid}").status_code == 404
        assert jid not in repo._job_runtime
    runtime_file = _runtime_sidecar(data_dir)
    for jid in (failed_id, failed2_id, cancelled_id):
        assert jid not in runtime_file
    assert completed_id in runtime_file and active_id in runtime_file

    # Every associated artifact/temp file of the cleared jobs was deleted.
    assert not stale_webm.exists()
    assert not stale_tmp.exists()
    # Completed output and active job survive a default clear.
    assert completed_file.is_file()
    assert client.get(f"/api/v1/jobs/{completed_id}").json()["status"] == "completed"
    assert client.get(f"/api/v1/jobs/{active_id}").json()["status"] in ("queued", "running")
    # Scan jobs are not affected by export-job clearing.
    scan_after = client.get(f"/api/v1/jobs/{scan_id}")
    assert scan_after.status_code == 200 and scan_after.json()["kind"] == "scan"
    assert scan_id in {j["jobId"] for j in client.get("/api/v1/jobs").json()["items"]}


def test_clear_jobs_include_completed_true_removes_delivered_outputs(stability_env, sample_png_bytes):
    env = stability_env
    client, repo, data_dir, exports_dir = env["client"], env["repo"], env["data_dir"], env["exports_dir"]

    failed_id = _post_png(client, {"months": [], "title": "clear-inc-failed"}).json()["jobId"]
    assert client.post(f"/api/v1/export/jobs/{failed_id}/artifact", content=b"bad").status_code == 422
    completed_id = _post_png(client, {"months": [], "title": "clear-inc-completed"}).json()["jobId"]
    assert client.post(f"/api/v1/export/jobs/{completed_id}/artifact", content=sample_png_bytes).status_code == 200
    completed_file = exports_dir / f"{completed_id}.png"
    assert completed_file.is_file()
    active_id = _post_png(client, {"months": [], "title": "clear-inc-active"}).json()["jobId"]

    # Explicit includeCompleted=false behaves like the default: completed outputs survive.
    r_false = client.post("/api/v1/jobs/clear", params={"includeCompleted": "false"})
    assert r_false.status_code == 200, r_false.text
    assert r_false.json()["cleared"] == 1
    assert r_false.json()["jobIds"] == [failed_id]
    assert completed_file.is_file()
    assert client.get(f"/api/v1/jobs/{completed_id}").json()["status"] == "completed"

    # includeCompleted=true removes the completed job, its runtime record and its output file.
    r_true = client.post("/api/v1/jobs/clear", params={"includeCompleted": "true"})
    assert r_true.status_code == 200, r_true.text
    body = r_true.json()
    assert body["cleared"] == 1
    assert body["jobIds"] == [completed_id]
    assert client.get(f"/api/v1/jobs/{completed_id}").status_code == 404
    assert not completed_file.exists()
    assert client.get(f"/api/v1/exports/{completed_id}.png").status_code == 404
    assert completed_id not in repo._job_runtime
    assert completed_id not in _runtime_sidecar(data_dir)
    assert {row["id"] for row in _export_rows(repo)} == {active_id}
    assert client.get(f"/api/v1/jobs/{active_id}").json()["status"] in ("queued", "running")


# ---------------- 4. client export stages ----------------
def test_report_accepts_new_export_stages_and_get_jobs_exposes_them(stability_env):
    env = stability_env
    client, data_dir = env["client"], env["data_dir"]
    job_id = _post_png(client, {"months": [], "title": "stage-new"}).json()["jobId"]

    for idx, stage in enumerate(["preparing", "map_ready", "recording", "uploading", "transcoding"]):
        r = client.post(
            f"/api/v1/export/jobs/{job_id}/report",
            json={"status": "running", "progress": 0.1 * (idx + 1), "stage": stage},
        )
        assert r.status_code == 200, r.text
        assert r.json()["status"] == "running" and r.json()["stage"] == stage
        job = client.get(f"/api/v1/jobs/{job_id}").json()
        assert job["stage"] == stage
        listed = next(j for j in client.get("/api/v1/jobs").json()["items"] if j["jobId"] == job_id)
        assert listed["stage"] == stage
        assert _runtime_sidecar(data_dir)[job_id]["stage"] == stage

    r_done = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "completed", "progress": 1.0, "stage": "completed"},
    )
    assert r_done.status_code == 200, r_done.text
    done = client.get(f"/api/v1/jobs/{job_id}").json()
    assert done["status"] == "completed" and done["stage"] == "completed" and done["progress"] == 1.0
    listed_done = next(j for j in client.get("/api/v1/jobs").json()["items"] if j["jobId"] == job_id)
    assert listed_done["stage"] == "completed"
    assert _runtime_sidecar(data_dir)[job_id]["stage"] == "completed"


@pytest.mark.parametrize("stage", ["parse", "classify", "normalize", "store", "export"])
def test_report_keeps_legacy_pipeline_stages(stability_env, stage):
    env = stability_env
    client = env["client"]
    job_id = _post_png(client, {"months": [], "title": f"stage-legacy-{stage}"}).json()["jobId"]
    r = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "running", "progress": 0.2, "stage": stage},
    )
    assert r.status_code == 200, r.text
    assert r.json()["stage"] == stage
    assert client.get(f"/api/v1/jobs/{job_id}").json()["stage"] == stage


def test_report_unknown_stage_falls_back_to_export(stability_env):
    env = stability_env
    client = env["client"]
    job_id = _post_png(client, {"months": [], "title": "stage-unknown"}).json()["jobId"]
    r = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "running", "progress": 0.2, "stage": "not-a-stage"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["stage"] == "export"
    assert client.get(f"/api/v1/jobs/{job_id}").json()["stage"] == "export"


def test_status_only_reports_preserve_current_stage(stability_env):
    env = stability_env
    client = env["client"]
    job_id = _post_png(client, {"months": [], "title": "stage-status-only"}).json()["jobId"]
    assert client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "running", "progress": 0.4, "stage": "recording"},
    ).json()["stage"] == "recording"

    # Progress-only / manifest-only reports (no stage field) must not reset the phrase to
    # the generic "export" stage; the legacy default only applies to a fresh job.
    for payload in (
        {"status": "running", "progress": 0.5},
        {"status": "running", "progress": 0.6, "manifest": {"frameCountRendered": 12}},
    ):
        rep = client.post(f"/api/v1/export/jobs/{job_id}/report", json=payload)
        assert rep.status_code == 200, rep.text
        assert rep.json()["stage"] == "recording"
    job = client.get(f"/api/v1/jobs/{job_id}").json()
    assert job["stage"] == "recording" and job["status"] == "running"


def test_failed_job_ignores_late_stage_reports(stability_env):
    env = stability_env
    client, repo = env["client"], env["repo"]
    job_id = _post_png(client, {"months": [], "title": "stage-failed"}).json()["jobId"]
    assert client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "running", "progress": 0.4, "stage": "recording"},
    ).json()["stage"] == "recording"

    failed = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={
            "status": "failed", "progress": 0.4, "stage": "uploading",
            "errorCode": "EXPORT_TIMEOUT", "errorMessage": "export timed out",
        },
    )
    assert failed.status_code == 200
    baseline = client.get(f"/api/v1/jobs/{job_id}").json()
    assert baseline["status"] == "failed"
    assert baseline["stage"] == "uploading"
    assert baseline["errorCode"] == "EXPORT_TIMEOUT"
    assert baseline["progress"] == 0.4

    # A late non-terminal report must not resurrect the failed job or change its stage.
    late_running = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "running", "progress": 0.9, "stage": "preparing", "manifest": {"frameCountRendered": 42}},
    )
    assert late_running.status_code == 200 and late_running.json()["status"] == "failed"
    # Different terminal states are ignored too.
    for payload in (
        {"status": "cancelled", "stage": "map_ready"},
        {"status": "completed", "progress": 1.0, "stage": "completed"},
    ):
        rep = client.post(f"/api/v1/export/jobs/{job_id}/report", json=payload)
        assert rep.status_code == 200 and rep.json()["status"] == "failed"

    after = client.get(f"/api/v1/jobs/{job_id}").json()
    assert after["status"] == "failed"
    assert after["stage"] == "uploading"
    assert after["progress"] == baseline["progress"]
    assert after["errorCode"] == "EXPORT_TIMEOUT"
    assert repo.get_export_job_internal(job_id)["runtime"].get("manifest", {}) == {}

    # Repeating the same terminal state stays failed; the stage still reflects the report.
    same = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "failed", "stage": "uploading", "errorCode": "EXPORT_TIMEOUT", "errorMessage": "timed out again"},
    )
    assert same.status_code == 200 and same.json()["status"] == "failed"
    assert client.get(f"/api/v1/jobs/{job_id}").json()["stage"] == "uploading"


def test_cancelled_job_ignores_late_stage_reports(stability_env):
    env = stability_env
    client, repo = env["client"], env["repo"]
    job_id = _post_png(client, {"months": [], "title": "stage-cancelled"}).json()["jobId"]
    assert client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "running", "progress": 0.3, "stage": "recording"},
    ).json()["stage"] == "recording"

    cancelled = client.post(f"/api/v1/jobs/{job_id}/cancel")
    assert cancelled.status_code == 200 and cancelled.json()["status"] == "cancelled"
    baseline = client.get(f"/api/v1/jobs/{job_id}").json()
    assert baseline["status"] == "cancelled"
    assert baseline["stage"] == "recording"

    late = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "running", "progress": 0.8, "stage": "preparing", "manifest": {"frameCountRendered": 99}},
    )
    assert late.status_code == 200 and late.json()["status"] == "cancelled"
    late_failed = client.post(
        f"/api/v1/export/jobs/{job_id}/report", json={"status": "failed", "stage": "uploading", "errorCode": "X"},
    )
    assert late_failed.status_code == 200 and late_failed.json()["status"] == "cancelled"

    after = client.get(f"/api/v1/jobs/{job_id}").json()
    assert after["status"] == "cancelled"
    assert after["stage"] == "recording"
    assert after["progress"] == baseline["progress"]
    assert after["errorCode"] == "CANCELLED"
    assert repo.get_export_job_internal(job_id)["runtime"].get("manifest", {}) == {}


def test_completed_job_is_idempotent_against_stage_reports(stability_env, sample_png_bytes):
    env = stability_env
    client, exports_dir = env["client"], env["exports_dir"]
    job_id = _post_png(client, {"months": [], "title": "stage-completed"}).json()["jobId"]
    up = client.post(f"/api/v1/export/jobs/{job_id}/artifact", content=sample_png_bytes)
    assert up.status_code == 200, up.text
    done = client.get(f"/api/v1/jobs/{job_id}").json()
    assert done["status"] == "completed" and done["stage"] == "completed" and done["progress"] == 1.0
    output_file = f"/api/v1/exports/{job_id}.png"
    assert done["outputFile"] == output_file
    assert (exports_dir / f"{job_id}.png").is_file()

    # Repeating the completed report is idempotent.
    for _ in range(2):
        rep = client.post(
            f"/api/v1/export/jobs/{job_id}/report",
            json={"status": "completed", "progress": 1.0, "stage": "completed"},
        )
        assert rep.status_code == 200, rep.text
        assert rep.json()["status"] == "completed"
        assert rep.json()["stage"] == "completed"
        assert rep.json()["progress"] == 1.0
    # A completed report without an explicit stage keeps the completed stage too.
    rep_no_stage = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "completed", "progress": 1.0},
    )
    assert rep_no_stage.status_code == 200
    assert rep_no_stage.json()["status"] == "completed"
    assert rep_no_stage.json()["stage"] == "completed"

    # Late non-completed reports must not regress the completed job.
    for payload in (
        {"status": "running", "progress": 0.5, "stage": "recording"},
        {"status": "failed", "stage": "uploading", "errorCode": "LATE_FAILURE"},
        {"status": "cancelled", "stage": "map_ready"},
    ):
        rep = client.post(f"/api/v1/export/jobs/{job_id}/report", json=payload)
        assert rep.status_code == 200, rep.text
        assert rep.json()["status"] == "completed"

    final = client.get(f"/api/v1/jobs/{job_id}").json()
    assert final["status"] == "completed"
    assert final["stage"] == "completed"
    assert final["progress"] == 1.0
    assert final["outputFile"] == output_file
    assert final["errorCode"] is None
    assert (exports_dir / f"{job_id}.png").is_file()

    # A late invalid artifact for an already completed job is rejected and cannot fail or
    # overwrite the delivered output.
    late_up = client.post(
        f"/api/v1/export/jobs/{job_id}/artifact",
        content=b"not a png at all",
    )
    assert late_up.status_code == 422, late_up.text
    assert (exports_dir / f"{job_id}.png").read_bytes() == sample_png_bytes
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "completed"
