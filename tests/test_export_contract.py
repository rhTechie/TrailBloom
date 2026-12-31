"""Export contract tests for review spec 3.3/3.4: vector map config, duration modes,
manifest kind, terminal-state protection and retry cleanup.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from backend.app.application.export_service import (
    ExportService,
    PREPARE_TIMEOUT_PNG_S,
    PREPARE_TIMEOUT_VIDEO_S,
    deadline_after_target,
    fixed_target_duration_ms,
    recording_timeout_seconds,
)
import backend.app.infrastructure.map_provider as map_provider_module
from backend.app.infrastructure.map_provider import MapProvider, RASTER_BACKDROP_COLOR
from backend.app.main import create_app
from backend.app.settings import Settings, load_settings

OPENFREEMAP_POSITRON = "https://tiles.openfreemap.org/styles/positron"


@pytest.fixture(scope="module")
def export_env(tmp_path_factory):
    base = tmp_path_factory.mktemp("trailbloom_export_contract")
    in_dir = base / "input_fit"
    in_dir.mkdir()
    data_dir = base / "data"
    data_dir.mkdir()
    s = load_settings({
        "input_dir": str(in_dir),
        "data_dir": str(data_dir),
        "map_display_crs": "WGS84",
        "map_source_type": "vector",
        "map_style_url": OPENFREEMAP_POSITRON,
        "video_default_duration_mode": "adaptive",
        "video_duration_options": [90],
    })
    app = create_app(settings_obj=s, input_dir=in_dir, data_dir=data_dir)
    with TestClient(app) as client:
        yield {"client": client, "app": app, "data_dir": data_dir}


def _post_video(client: TestClient, payload: dict):
    return client.post("/api/v1/export/video", params={"autoStart": False}, json=payload)


def _post_png(client: TestClient, payload: dict):
    return client.post("/api/v1/export/png", params={"autoStart": False}, json=payload)


def _manifest(client: TestClient, job_id: str) -> dict:
    r = client.get(f"/api/v1/export/jobs/{job_id}/manifest")
    assert r.status_code == 200, r.text
    return r.json()


# ---------------- config & map provider ----------------
def test_new_settings_defaults_and_env_casting(monkeypatch):
    defaults = Settings()
    assert defaults.map_source_type == "vector"
    assert defaults.map_style_url == OPENFREEMAP_POSITRON
    assert defaults.video_default_duration_mode == "adaptive"
    assert defaults.video_duration_options == [90]
    assert (defaults.video_width, defaults.video_height, defaults.video_fps) == (1920, 1080, 30)
    # Existing raster config stays readable.
    assert defaults.map_tile_url == "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
    assert defaults.map_tile_attribution == "© OpenStreetMap contributors"

    monkeypatch.setenv("MAP_SOURCE_TYPE", "raster")
    monkeypatch.setenv("MAP_STYLE_URL", "")
    monkeypatch.setenv("VIDEO_DEFAULT_DURATION_MODE", "fixed")
    monkeypatch.setenv("VIDEO_DURATION_OPTIONS", "[90, 45]")
    loaded = load_settings()
    assert loaded.map_source_type == "raster"
    assert loaded.map_style_url is None
    assert loaded.video_default_duration_mode == "fixed"
    assert loaded.video_duration_options == [90, 45]

    monkeypatch.setenv("VIDEO_DURATION_OPTIONS", "90,120")
    assert load_settings().video_duration_options == [90, 120]


def test_config_exposes_vector_map_and_adaptive_video_defaults(export_env):
    cfg = export_env["client"].get("/api/v1/config").json()

    video = cfg["video"]
    assert video["defaultDurationMode"] == "adaptive"
    assert video["durationOptions"] == [90]
    assert video["width"] == 1920 and video["height"] == 1080 and video["fps"] == 30
    assert video["resolutionOptions"] == [[1920, 1080], [1280, 720]]
    assert "ffmpegAvailable" in video and "mp4Available" in video

    map_cfg = cfg["map"]
    assert map_cfg["sourceType"] == "vector"
    assert map_cfg["styleUrl"] == OPENFREEMAP_POSITRON
    # Vector mode must not expose the raw raster style; frontend mapStyle.ts rebuilds it.
    assert map_cfg["style"] is None
    # Raster configuration remains readable and exposed for explicit raster adapters.
    assert map_cfg["tileUrl"] == "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
    assert map_cfg["attribution"] == "© OpenStreetMap contributors"
    assert map_cfg["maxZoom"] == 19 and map_cfg["tileSize"] == 256
    assert map_cfg["sourceCrs"] == "WGS84" and map_cfg["displayCrs"] == "WGS84"
    assert map_cfg["crsConversionEndpoint"] is None


def test_map_provider_raster_weakening_and_vector_style_contract():
    # Explicit raster adapter: dark #071923 backdrop + weakened dark raster paint.
    assert RASTER_BACKDROP_COLOR == "#071923"
    raster_doc = " ".join([
        map_provider_module.__doc__ or "",
        MapProvider.__doc__ or "",
        MapProvider._raster_style.__doc__ or "",
    ]).lower()
    assert "dark" in raster_doc and "#071923" in raster_doc
    raster_settings = Settings(
        map_source_type="raster",
        map_tile_url="https://tile.example.test/{z}/{x}/{y}.png",
        map_tile_attribution="© Example Tiles",
    )
    raster_cfg = MapProvider(raster_settings).public_config()
    assert raster_cfg["sourceType"] == "raster"
    assert raster_cfg["styleUrl"] is None
    assert raster_cfg["tileUrl"] == "https://tile.example.test/{z}/{x}/{y}.png"
    assert raster_cfg["attribution"] == "© Example Tiles"

    style = raster_cfg["style"]
    assert style["version"] == 8
    assert style["backgroundColor"] == "#071923"
    assert style["sources"]["basemap"]["type"] == "raster"
    assert style["sources"]["basemap"]["tiles"] == ["https://tile.example.test/{z}/{x}/{y}.png"]
    assert style["sources"]["basemap"]["attribution"] == "© Example Tiles"

    layers = style["layers"]
    backdrop = next(layer for layer in layers if layer["type"] == "background")
    raster_layer = next(layer for layer in layers if layer["type"] == "raster")
    assert backdrop["paint"]["background-color"] == "#071923"
    assert layers.index(backdrop) < layers.index(raster_layer)
    assert raster_layer["source"] == "basemap"
    assert raster_layer["paint"] == {
        "raster-opacity": 0.62,
        "raster-saturation": -0.75,
        "raster-contrast": 0.05,
        "raster-brightness-min": 0.0,
        "raster-brightness-max": 0.6,
    }

    # Vector mode: styleUrl only, no inherited layers; style is None.
    vector_cfg = MapProvider(Settings(map_source_type="vector", map_style_url=OPENFREEMAP_POSITRON)).public_config()
    assert vector_cfg["sourceType"] == "vector"
    assert vector_cfg["styleUrl"] == OPENFREEMAP_POSITRON
    assert vector_cfg["style"] is None

    # Config value normalization is case-insensitive.
    assert MapProvider(Settings(map_source_type="Raster")).public_config()["sourceType"] == "raster"
    assert MapProvider(Settings(map_source_type="VECTOR")).public_config()["sourceType"] == "vector"


# ---------------- adaptive video contract ----------------
def test_adaptive_video_export_contract(export_env):
    client = export_env["client"]
    payload = {
        "months": ["2026-03", "2026-07"],
        "mode": "compressed",
        "durationMode": "adaptive",
        "playbackProfile": "annual_v1",
        "year": 2026,
        "width": 1280,
        "height": 720,
        "fps": 60,
        "format": "webm",
        "trimEndpoints": {"enabled": True, "meters": 500},
    }
    r = _post_video(client, payload)
    assert r.status_code == 200, r.text
    job_id = r.json()["jobId"]

    m = _manifest(client, job_id)
    assert m["kind"] == "video"
    req = m["request"]
    assert req["durationMode"] == "adaptive"
    assert "durationSeconds" not in req
    assert req["playbackProfile"] == "annual_v1"
    assert req["year"] == 2026
    assert req["months"] == ["2026-03", "2026-07"]
    assert req["mode"] == "compressed"
    assert req["width"] == 1280 and req["height"] == 720
    assert req["fps"] == 60 and req["format"] == "webm"
    assert req["trimEndpoints"]["enabled"] is True and req["trimEndpoints"]["meters"] == 500

    job = client.get(f"/api/v1/jobs/{job_id}").json()
    assert job["status"] in ("queued", "running") and job["outputFile"] is None


@pytest.mark.parametrize(
    "payload",
    [
        # adaptive requires playbackProfile="annual_v1" and must not carry durationSeconds
        {"durationMode": "adaptive", "year": 2026},
        {"durationMode": "adaptive", "playbackProfile": "other"},
        {"durationMode": "adaptive", "playbackProfile": "annual_v1", "durationSeconds": 90},
        {"durationMode": "adaptive", "playbackProfile": "annual_v1", "durationSeconds": 0},
        # fixed requires a positive integer durationSeconds
        {"durationMode": "fixed"},
        {"durationMode": "fixed", "durationSeconds": 0},
        {"durationMode": "fixed", "durationSeconds": -5},
        {"durationMode": "fixed", "durationSeconds": 45.5},
        {"durationMode": "fixed", "durationSeconds": True},
        # legacy (no durationMode) keeps 30/60/90 only
        {"durationSeconds": 45},
        {"durationSeconds": 0},
        {"durationSeconds": -30},
        {"durationSeconds": 45.5},
        {"playbackProfile": "annual_v1", "durationSeconds": 45},
        # enum / option validation
        {"durationMode": "other"},
        {"fps": 25},
        {"fps": 144},
        {"format": "avi"},
        {"mode": "bogus"},
        # frame count overflow beyond JavaScript safe integer range
        {"durationMode": "fixed", "durationSeconds": 10**16, "fps": 60},
    ],
)
def test_invalid_video_requests_return_422(export_env, payload):
    r = _post_video(export_env["client"], payload)
    assert r.status_code == 422, f"{payload} -> {r.status_code}: {r.text}"


# ---------------- fixed & legacy video contract ----------------
@pytest.mark.parametrize(
    "payload, expected_duration",
    [
        ({}, 60),
        # Distinct scopes keep each legacy payload a distinct export request under the
        # duplicate-submission guard (the 60 s default case is the same request as {}).
        ({"durationSeconds": 30, "months": ["2026-01"]}, 30),
        ({"durationSeconds": 60, "months": ["2026-06"]}, 60),
        ({"durationSeconds": 90, "months": ["2026-09"]}, 90),
    ],
)
def test_legacy_video_requests_normalize_to_fixed(export_env, payload, expected_duration):
    client = export_env["client"]
    r = _post_video(client, payload)
    assert r.status_code == 200, r.text
    m = _manifest(client, r.json()["jobId"])
    assert m["kind"] == "video"
    req = m["request"]
    assert req["durationMode"] == "fixed"
    assert req["durationSeconds"] == expected_duration
    assert req["playbackProfile"] is None
    assert req["year"] is None


@pytest.mark.parametrize("duration_seconds", [45, 120])
def test_explicit_fixed_accepts_any_positive_integer_duration(export_env, duration_seconds):
    client = export_env["client"]
    payload = {
        "months": ["2026-07"],
        "mode": "compressed",
        "durationMode": "fixed",
        "durationSeconds": duration_seconds,
        "playbackProfile": "annual_v1",
        "year": 2026,
        "fps": 30,
        "format": "webm",
    }
    r = _post_video(client, payload)
    assert r.status_code == 200, r.text
    m = _manifest(client, r.json()["jobId"])
    assert m["kind"] == "video"
    req = m["request"]
    assert req["durationMode"] == "fixed"
    assert req["durationSeconds"] == duration_seconds
    # Fixed mode may still carry the annual profile descriptor and selected year.
    assert req["playbackProfile"] == "annual_v1"
    assert req["year"] == 2026


def test_service_duration_normalization_matches_schema_contract():
    normalize = ExportService._normalize_video_duration
    # Legacy caller without durationMode keeps 60 s default / arbitrary legacy value at service level.
    assert normalize({}, 30) == ("fixed", 60)
    assert normalize({"durationSeconds": 30}, 30) == ("fixed", 30)
    # Explicit fixed requires durationSeconds, but accepts any positive integer (schema restricts legacy).
    assert normalize({"durationMode": "fixed", "durationSeconds": 45}, 30) == ("fixed", 45)
    assert normalize({"durationMode": "fixed", "durationSeconds": 120}, 30) == ("fixed", 120)
    assert normalize({"durationMode": "adaptive", "playbackProfile": "annual_v1"}, 30) == ("adaptive", None)
    with pytest.raises(ValueError):
        normalize({"durationMode": "fixed"}, 30)
    with pytest.raises(ValueError):
        normalize({"durationMode": "fixed", "durationSeconds": 0}, 30)
    with pytest.raises(ValueError):
        normalize({"durationMode": "fixed", "durationSeconds": 45.5}, 30)
    with pytest.raises(ValueError):
        normalize({"durationMode": "adaptive"}, 30)
    with pytest.raises(ValueError):
        normalize({"durationMode": "adaptive", "playbackProfile": "annual_v1", "durationSeconds": 30}, 30)
    with pytest.raises(ValueError):
        normalize({"durationMode": "fixed", "durationSeconds": 10**16}, 60)


# ---------------- PNG year contract ----------------
def test_png_export_request_carries_year(export_env):
    client = export_env["client"]
    r = _post_png(
        client,
        {"months": ["2026-07"], "year": 2026, "width": 800, "height": 600, "title": "2026 年度骑行轨迹"},
    )
    assert r.status_code == 200, r.text
    job_id = r.json()["jobId"]
    m = _manifest(client, job_id)
    assert m["kind"] == "png"
    req = m["request"]
    assert req["year"] == 2026
    assert req["months"] == ["2026-07"]
    assert req["width"] == 800 and req["height"] == 600
    assert req["title"] == "2026 年度骑行轨迹"
    assert req["baseUrl"]

    # Omitting year stays valid and is stored explicitly as null.
    r2 = _post_png(client, {"months": []})
    assert r2.status_code == 200
    assert _manifest(client, r2.json()["jobId"])["request"]["year"] is None


# ---------------- terminal states & retry ----------------
def test_failed_job_rejects_late_artifact_and_retry_clears_manifest(export_env, sample_png_bytes, monkeypatch):
    client = export_env["client"]
    service = export_env["app"].state.export_service
    data_dir = export_env["data_dir"]
    # retry must not launch a real headless browser in unit tests
    started_workers: list[str] = []
    monkeypatch.setattr(service, "_start_headless_worker", lambda job_id: started_workers.append(job_id))

    r = _post_png(client, {"months": [], "width": 64, "height": 48, "title": "retry"})
    assert r.status_code == 200
    job_id = r.json()["jobId"]

    # Runner reports progress plus the compiled target duration / encoding details.
    rep = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={
            "status": "running",
            "progress": 0.6,
            "manifest": {"targetDurationMs": 103600, "frameCount": 3108, "frameCountRendered": 100},
        },
    )
    assert rep.status_code == 200 and rep.json()["status"] == "running"
    internal = service.repo.get_export_job_internal(job_id)
    assert internal["runtime"]["manifest"]["targetDurationMs"] == 103600

    # Server-side timeout marks the job failed.
    fail = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "failed", "errorCode": "EXPORT_TIMEOUT", "errorMessage": "Export timed out"},
    )
    assert fail.status_code == 200 and fail.json()["status"] == "failed"

    # Late non-terminal and different-terminal reports are ignored (no resurrection).
    late_running = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "running", "progress": 0.95, "manifest": {"targetDurationMs": 999}},
    )
    assert late_running.status_code == 200 and late_running.json()["status"] == "failed"
    assert late_running.json()["progress"] == 0.6
    late_completed = client.post(
        f"/api/v1/export/jobs/{job_id}/report", json={"status": "completed", "progress": 1.0}
    )
    assert late_completed.status_code == 200 and late_completed.json()["status"] == "failed"
    late_cancelled = client.post(f"/api/v1/export/jobs/{job_id}/report", json={"status": "cancelled"})
    assert late_cancelled.status_code == 200 and late_cancelled.json()["status"] == "failed"
    # Runtime manifest was not mutated by the ignored report.
    assert service.repo.get_export_job_internal(job_id)["runtime"]["manifest"]["targetDurationMs"] == 103600

    # Repeating the same terminal report is allowed and remains failed.
    same = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "failed", "errorCode": "EXPORT_TIMEOUT", "errorMessage": "timed out again"},
    )
    assert same.status_code == 200 and same.json()["status"] == "failed"

    # A late, otherwise valid artifact for a failed job is rejected with 409 and writes nothing.
    late_up = client.post(f"/api/v1/export/jobs/{job_id}/artifact", content=sample_png_bytes)
    assert late_up.status_code == 409
    failed_job = client.get(f"/api/v1/jobs/{job_id}").json()
    assert failed_job["status"] == "failed" and failed_job["outputFile"] is None
    assert not (data_dir / "exports" / f"{job_id}.png").exists()

    # Retry resets state, clears the runtime manifest/cancel flag and allows export again.
    retry = client.post(f"/api/v1/jobs/{job_id}/retry")
    assert retry.status_code == 200, retry.text
    reset = retry.json()
    assert reset["status"] == "queued"
    assert reset["progress"] == 0.0
    assert reset["outputFile"] is None and reset["errorCode"] is None and reset["errorMessage"] is None
    internal = service.repo.get_export_job_internal(job_id)
    assert internal["status"] == "queued"
    assert internal["runtime"]["manifest"] == {}
    assert internal["runtime"]["cancelRequested"] is False
    assert internal["runtime"]["autoStart"] is False
    assert internal["runtime"]["processed"] == 0
    assert _manifest(client, job_id)["manifest"] == {}
    # autoStart=False jobs are driven by explicit uploads; retry must not start a headless worker.
    assert started_workers == []

    up = client.post(f"/api/v1/export/jobs/{job_id}/artifact", content=sample_png_bytes)
    assert up.status_code == 200, up.text
    done = client.get(f"/api/v1/jobs/{job_id}").json()
    assert done["status"] == "completed" and done["progress"] == 1.0
    assert done["outputFile"] == f"/api/v1/exports/{job_id}.png"
    out_path = data_dir / "exports" / f"{job_id}.png"
    assert out_path.is_file() and out_path.read_bytes() == sample_png_bytes
    # The retried run does not inherit targetDurationMs/frame details from the failed run.
    manifest = _manifest(client, job_id)["manifest"]
    assert "targetDurationMs" not in manifest and "frameCount" not in manifest
    assert manifest["format"] == "PNG" and manifest["sizeBytes"] == len(sample_png_bytes)


def test_cancelled_job_rejects_late_artifact_and_can_retry(export_env, sample_png_bytes, monkeypatch):
    client = export_env["client"]
    service = export_env["app"].state.export_service
    data_dir = export_env["data_dir"]
    started_workers: list[str] = []
    monkeypatch.setattr(service, "_start_headless_worker", lambda job_id: started_workers.append(job_id))

    r = _post_png(client, {"months": [], "width": 64, "height": 48, "title": "cancel"})
    job_id = r.json()["jobId"]
    client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "running", "progress": 0.3, "manifest": {"frameCountRendered": 5}},
    )

    cancelled = client.post(f"/api/v1/jobs/{job_id}/cancel")
    assert cancelled.status_code == 200 and cancelled.json()["status"] == "cancelled"

    # Non-terminal / different-terminal reports cannot revive a cancelled job.
    rep = client.post(
        f"/api/v1/export/jobs/{job_id}/report",
        json={"status": "running", "progress": 0.8, "manifest": {"frameCountRendered": 99}},
    )
    assert rep.status_code == 200 and rep.json()["status"] == "cancelled"
    rep_failed = client.post(f"/api/v1/export/jobs/{job_id}/report", json={"status": "failed"})
    assert rep_failed.status_code == 200 and rep_failed.json()["status"] == "cancelled"
    rep_same = client.post(f"/api/v1/export/jobs/{job_id}/report", json={"status": "cancelled"})
    assert rep_same.status_code == 200 and rep_same.json()["status"] == "cancelled"

    # Late upload is rejected and leaves no output file.
    late_up = client.post(f"/api/v1/export/jobs/{job_id}/artifact", content=sample_png_bytes)
    assert late_up.status_code == 409
    job = client.get(f"/api/v1/jobs/{job_id}").json()
    assert job["status"] == "cancelled" and job["outputFile"] is None
    assert not (data_dir / "exports" / f"{job_id}.png").exists()

    # Retry clears the cancellation flag, resets progress and manifest, then accepts an artifact.
    retry = client.post(f"/api/v1/jobs/{job_id}/retry")
    assert retry.status_code == 200, retry.text
    assert retry.json()["status"] == "queued" and retry.json()["progress"] == 0.0
    internal = service.repo.get_export_job_internal(job_id)
    assert internal["runtime"]["manifest"] == {}
    assert internal["runtime"]["cancelRequested"] is False
    assert started_workers == []

    up = client.post(f"/api/v1/export/jobs/{job_id}/artifact", content=sample_png_bytes)
    assert up.status_code == 200, up.text
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "completed"
    assert (data_dir / "exports" / f"{job_id}.png").is_file()


def test_retry_starts_worker_for_auto_start_jobs(export_env, monkeypatch):
    client = export_env["client"]
    service = export_env["app"].state.export_service
    started_workers: list[str] = []
    monkeypatch.setattr(service, "_start_headless_worker", lambda job_id: started_workers.append(job_id))

    r = client.post("/api/v1/export/png", json={"months": [], "title": "自动开始重试"})
    assert r.status_code == 200
    job_id = r.json()["jobId"]
    assert started_workers == [job_id]
    internal = service.repo.get_export_job_internal(job_id)
    assert internal["runtime"]["autoStart"] is True

    client.post(f"/api/v1/export/jobs/{job_id}/report", json={"status": "failed", "errorCode": "EXPORT_TIMEOUT"})
    retry = client.post(f"/api/v1/jobs/{job_id}/retry")
    assert retry.status_code == 200 and retry.json()["status"] == "queued"
    assert started_workers == [job_id, job_id]


# ---------------- timeout contract helpers ----------------
def test_prepare_and_recording_timeout_formula():
    assert PREPARE_TIMEOUT_PNG_S == 240.0
    assert PREPARE_TIMEOUT_VIDEO_S == 300.0

    # Recording budget floor is 420 s regardless of a tiny target.
    assert recording_timeout_seconds(1000) == 420.0
    # 90 s fixed target: 90 * 5 + 180 = 630 s.
    assert recording_timeout_seconds(90_000) == 630.0
    # Adaptive target D ~= 103.6 s: 103.6 * 5 + 180 = 698 s.
    assert recording_timeout_seconds(103_600) == pytest.approx(698.0)

    # A target received at t=100 s extends a 300 s prepare deadline to 100 + 698 s.
    assert deadline_after_target(300.0, 100.0, 103_600) == pytest.approx(798.0)
    # A target that arrives early with a small budget never shortens the prepare deadline.
    assert deadline_after_target(1000.0, 0.0, 1000) == 1000.0

    # Fixed requests derive T = durationSeconds * 1000 even if an older runner never
    # reports targetDurationMs; adaptive requests have no target until the manifest arrives.
    assert fixed_target_duration_ms({"durationMode": "fixed", "durationSeconds": 90}) == 90_000.0
    assert fixed_target_duration_ms({"durationMode": "fixed", "durationSeconds": 120}) == 120_000.0
    assert fixed_target_duration_ms({"durationSeconds": 30}) == 30_000.0  # legacy stored job
    assert fixed_target_duration_ms({"durationMode": "adaptive"}) is None
    assert fixed_target_duration_ms({}) is None
    assert fixed_target_duration_ms({"durationMode": "fixed", "durationSeconds": 0}) is None
    assert fixed_target_duration_ms({"durationMode": "fixed", "durationSeconds": True}) is None
