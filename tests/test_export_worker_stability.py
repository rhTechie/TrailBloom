"""Headless export worker stability tests (review spec 3.4):
- preparation-phase timeout is only applied after the loop (not on the first poll)
- an adaptive job switches to the recording timeout only after targetDurationMs is reported
- cancellation stops the worker and never delivers an artifact
"""
from __future__ import annotations

import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import backend.app.application.export_service as es_mod
from backend.app.main import create_app
from backend.app.settings import load_settings


class FakeProc:
    returncode = None
    stderr = None

    def poll(self):
        return None

    def terminate(self):
        return None

    def wait(self, timeout=None):
        return 0

    def kill(self):
        return None


class FakeResponse:
    def __init__(self, data):
        self._data = data

    def json(self):
        return self._data


class FakeClient:
    def __init__(self, *args, **kwargs):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def get(self, url, *args, **kwargs):
        return FakeResponse([{"type": "page", "webSocketDebuggerUrl": "ws://fake-cdp"}])


class FakeSession:
    def __init__(self, ws_url):
        self.ws_url = ws_url
        self.evaluated = 0
        self.closed = False

    def call(self, method, params=None, timeout=60.0):
        return {}

    def evaluate(self, expression, await_promise=False, timeout=60.0):
        self.evaluated += 1
        return {"progress": 0.05, "done": False, "ok": False}

    def close(self):
        self.closed = True


@pytest.fixture
def worker_env(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    in_dir = tmp_path / "in"
    in_dir.mkdir()
    s = load_settings({"input_dir": str(in_dir), "data_dir": str(data_dir)})
    app = create_app(settings_obj=s, input_dir=in_dir, data_dir=data_dir)
    monkeypatch.setattr(es_mod, "find_browser_executable", lambda: Path("fake-browser.exe"))
    monkeypatch.setattr(es_mod.subprocess, "Popen", lambda *a, **k: FakeProc())
    monkeypatch.setattr(es_mod, "_free_port", lambda: 19999)
    monkeypatch.setattr(es_mod, "HeadlessCdpSession", FakeSession)
    monkeypatch.setattr(es_mod.httpx, "Client", FakeClient)
    with TestClient(app) as client:
        yield client, app.state.export_service, data_dir


def _create_adaptive_video(svc) -> str:
    return svc.create_video_job(
        {
            "months": [],
            "playbackProfile": "annual_v1",
            "durationMode": "adaptive",
            "width": 1280,
            "height": 720,
            "fps": 30,
            "format": "webm",
        },
        base_url="http://127.0.0.1:19999",
        auto_start=False,
    )


def _wait_terminal(client, job_id, timeout=12.0):
    deadline = time.time() + timeout
    job = None
    while time.time() < deadline:
        job = client.get(f"/api/v1/jobs/{job_id}").json()
        if job["status"] in ("completed", "failed", "cancelled"):
            return job
        time.sleep(0.1)
    return job


def test_worker_keeps_prepare_phase_open_until_timeout(worker_env, monkeypatch):
    client, svc, data_dir = worker_env
    monkeypatch.setattr(es_mod, "PREPARE_TIMEOUT_VIDEO_S", 2.0)
    monkeypatch.setattr(es_mod, "MIN_RECORD_TIMEOUT_S", 0.2)
    job_id = _create_adaptive_video(svc)
    svc._start_headless_worker(job_id)
    # Regression: a timeout block accidentally nested inside the poll loop failed the job
    # right after the first 0.5 s sleep, long before the 2 s preparation budget.
    time.sleep(0.8)
    mid = client.get(f"/api/v1/jobs/{job_id}").json()
    assert mid["status"] in ("queued", "running"), mid
    job = _wait_terminal(client, job_id)
    assert job["status"] == "failed" and job["errorCode"] == "EXPORT_TIMEOUT", job
    assert job["outputFile"] is None
    assert not list((data_dir / "exports").glob(f"{job_id}*"))


def test_worker_switches_to_recording_timeout_after_target_report(worker_env, monkeypatch):
    client, svc, data_dir = worker_env
    monkeypatch.setattr(es_mod, "PREPARE_TIMEOUT_VIDEO_S", 0.9)
    # Keep the recording budget short so the test does not wait the real 420+ s minimum.
    monkeypatch.setattr(es_mod, "recording_timeout_seconds", lambda target_ms: 2.0)
    job_id = _create_adaptive_video(svc)
    svc._start_headless_worker(job_id)
    time.sleep(0.25)
    # The runner reports the compiled adaptive duration before encoding.
    r = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={
            "status": "running",
            "progress": 0.3,
            "manifest": {"targetDurationMs": 103585, "requestedFrameCount": 3108},
        },
    )
    assert r.status_code == 200
    # The 0.9 s preparation budget alone has expired by now; the job must stay running.
    time.sleep(0.7)
    mid = client.get(f"/api/v1/jobs/{job_id}").json()
    assert mid["status"] in ("queued", "running"), mid
    # The recording budget (2 s from the target report) is now the only deadline in play.
    job = _wait_terminal(client, job_id, timeout=6.0)
    assert job["status"] == "failed" and job["errorCode"] == "EXPORT_TIMEOUT", job
    assert job["outputFile"] is None
    manifest = client.get(f"/api/v1/export/jobs/{job_id}/manifest").json()["manifest"]
    assert manifest["targetDurationMs"] == 103585
    assert not list((data_dir / "exports").glob(f"{job_id}*"))


def test_worker_cancel_stops_and_delivers_nothing(worker_env, monkeypatch):
    client, svc, data_dir = worker_env
    monkeypatch.setattr(es_mod, "PREPARE_TIMEOUT_VIDEO_S", 30.0)
    job_id = _create_adaptive_video(svc)
    svc._start_headless_worker(job_id)
    time.sleep(0.7)
    mid = client.get(f"/api/v1/jobs/{job_id}").json()
    assert mid["status"] in ("queued", "running"), mid
    assert svc.cancel_job(job_id) is True
    job = _wait_terminal(client, job_id, timeout=6.0)
    assert job["status"] == "cancelled" and job["errorCode"] == "CANCELLED", job
    assert job["outputFile"] is None
    assert not list((data_dir / "exports").glob(f"{job_id}*"))
    # A late artifact upload must be rejected and never written.
    fake_webm = b"\x1a\x45\xdf\xa3" + b"\x00" * 4096
    up = client.post(f"/api/v1/export/jobs/{job_id}/artifact", content=fake_webm)
    assert up.status_code == 409
    assert not list((data_dir / "exports").glob(f"{job_id}*"))
