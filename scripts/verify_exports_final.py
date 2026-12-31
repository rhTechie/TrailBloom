r"""Submit/verify final PNG + fixed-90s + fixed-45s exports (and summarize the adaptive job),
probe encoded durations in a real browser, capture mid/true-end frames, and write
data/logs/final_export_manifest_v2.json.

Usage:
  .\.venv\Scripts\python.exe scripts\verify_exports_final.py --adaptive-job <jobId>
    [--skip-submit]  (re-verify already completed fixed jobs if saved in prior report)
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent))
import e2e_browser_verify as e  # noqa: E402

BASE = "http://127.0.0.1:8765"
LOGS = e.MAIN_LOGS_DIR


def submit_and_poll(client: httpx.Client, path: str, payload: dict[str, Any], timeout_s: float) -> tuple[str, dict[str, Any], float]:
    r = client.post(path, json=payload)
    r.raise_for_status()
    jid = r.json()["jobId"]
    t0 = time.time()
    last_status = ""
    print(f"[SUBMIT] {path} -> {jid}", flush=True)
    while time.time() - t0 < timeout_s:
        j = client.get(f"/api/v1/jobs/{jid}").json()
        st = f"{j.get('status')}/{j.get('stage')}/{j.get('progress')}"
        if st != last_status:
            print(f"  {round(time.time()-t0,1)}s {st}", flush=True)
            last_status = st
        if j.get("status") in ("completed", "failed", "cancelled"):
            return jid, j, round(time.time() - t0, 1)
        time.sleep(1.5)
    return jid, client.get(f"/api/v1/jobs/{jid}").json(), round(time.time() - t0, 1)


def summarize_manifest(manifest: dict[str, Any], job: dict[str, Any], elapsed_s: float) -> dict[str, Any]:
    keys = [
        "kind", "format", "width", "height", "fps", "durationMode", "durationSeconds",
        "targetDurationMs", "baselineDurationMs", "requestedFrameCount", "frameCountRendered",
        "actualRecordedWallMs", "bufferWallMs", "activeRecordingMs", "pauseClockCompensationMs",
        "loopWallMs", "mediaPauseCount", "slowOrdinaryFramePauses", "encodedDurationMs",
        "encodedDurationProbed", "prewarmWallMs", "prewarmPoseCount", "monotonicCursor",
        "statsAtEndMatchesScope", "currentStatsIncluded", "totalStatsIncluded", "errorStage",
        "overlayVersion", "cameraProfile", "mapStyleProfile", "overlayLayout",
        "attribution", "attributionText", "attributionDisplay", "finalFrameDebug",
        "visibleLabelNames", "statsScope",
    ]
    out = {k: manifest.get(k) for k in keys}
    out["jobId"] = job.get("jobId")
    out["status"] = job.get("status")
    out["errorCode"] = job.get("errorCode")
    out["errorMessage"] = job.get("errorMessage")
    out["outputFile"] = job.get("outputFile")
    out["submitToTerminalS"] = elapsed_s
    sr = manifest.get("sceneReadiness") or []
    out["sceneReadinessCount"] = len(sr)
    out["sceneReadinessSummary"] = [
        {
            "sceneId": s.get("sceneId"),
            "labels": s.get("labels"),
            "prepareElapsedMs": s.get("prepareElapsedMs"),
            "labelCandidates": s.get("labelCandidates"),
            "labelSelected": s.get("labelSelected"),
            "labelSuppressed": s.get("labelSuppressed"),
            "renderedLabels": s.get("renderedLabels"),
            "glyphFailure": s.get("glyphFailure"),
            "labelRetries": s.get("labelRetries"),
            "basemapRetries": s.get("basemapRetries"),
        }
        for s in sr[:80]
    ]
    out["mapSync"] = manifest.get("mapSync")
    out["finalRenderedCheck"] = (manifest.get("finalFrameDebug") or {}).get("finalRenderedCheck") or manifest.get("finalRenderedCheck")
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--adaptive-job", required=True)
    parser.add_argument("--png-job")
    parser.add_argument("--fixed90-job")
    parser.add_argument("--fixed45-job")
    parser.add_argument("--skip-submit", action="store_true")
    args = parser.parse_args()
    report_path = LOGS / "final_export_manifest_v2.json"
    previous: dict[str, Any] = {}
    if args.skip_submit and report_path.is_file():
        previous = json.loads(report_path.read_text(encoding="utf-8"))

    client = httpx.Client(base_url=BASE, trust_env=False, timeout=90)
    exports: dict[str, Any] = {}
    problems: list[str] = []
    try:
        # Adaptive job already completed (submitted by caller)
        man = e.get_manifest(BASE, args.adaptive_job)
        exports["adaptive"] = summarize_manifest(man.get("manifest") or {}, {"jobId": args.adaptive_job, **{k: man.get(k) for k in ("status", "errorCode", "errorMessage", "outputFile")}}, 0.0)
        if man.get("status") != "completed":
            problems.append(f"adaptive job not completed: {man.get('status')}")

        if args.png_job and args.fixed90_job and args.fixed45_job:
            for key, jid in (("png", args.png_job), ("fixed90", args.fixed90_job), ("fixed45", args.fixed45_job)):
                j = client.get(f"/api/v1/jobs/{jid}").json()
                man = e.get_manifest(BASE, jid)
                exports[key] = summarize_manifest(man.get("manifest") or {}, {"jobId": jid, **{k: j.get(k) for k in ("status", "errorCode", "errorMessage", "outputFile")}}, 0.0)
        elif not args.skip_submit:
            png_job, png_state, png_s = submit_and_poll(
                client,
                "/api/v1/export/png",
                {"months": [], "year": 2026, "width": 1920, "height": 1080, "title": "2026 年度骑行"},
                180.0,
            )
            man = e.get_manifest(BASE, png_job)
            exports["png"] = summarize_manifest(man.get("manifest") or {}, {"jobId": png_job, **{k: png_state.get(k) for k in ("status", "errorCode", "errorMessage", "outputFile")}}, png_s)

            vid90_job, vid90_state, vid90_s = submit_and_poll(
                client,
                "/api/v1/export/video",
                {"months": [], "year": 2026, "playbackProfile": "annual_v1", "durationMode": "fixed", "durationSeconds": 90, "width": 1920, "height": 1080, "fps": 30, "format": "webm"},
                360.0,
            )
            man = e.get_manifest(BASE, vid90_job)
            exports["fixed90"] = summarize_manifest(man.get("manifest") or {}, {"jobId": vid90_job, **{k: vid90_state.get(k) for k in ("status", "errorCode", "errorMessage", "outputFile")}}, vid90_s)

            vid45_job, vid45_state, vid45_s = submit_and_poll(
                client,
                "/api/v1/export/video",
                {"months": [], "year": 2026, "playbackProfile": "annual_v1", "durationMode": "fixed", "durationSeconds": 45, "width": 1920, "height": 1080, "fps": 30, "format": "webm"},
                300.0,
            )
            man = e.get_manifest(BASE, vid45_job)
            exports["fixed45"] = summarize_manifest(man.get("manifest") or {}, {"jobId": vid45_job, **{k: vid45_state.get(k) for k in ("status", "errorCode", "errorMessage", "outputFile")}}, vid45_s)
        else:
            for k in ("png", "fixed90", "fixed45"):
                if previous.get("exports", {}).get(k):
                    exports[k] = previous["exports"][k]
    finally:
        client.close()

    # Validate core contracts
    for key, exp in (("png", None), ("adaptive", None), ("fixed90", 90000), ("fixed45", 45000)):
        ex = exports.get(key) or {}
        if ex.get("status") != "completed":
            problems.append(f"{key}: status={ex.get('status')} error={ex.get('errorMessage')}")
            continue
        if key == "png":
            if ex.get("width") != 1920 or ex.get("height") != 1080:
                problems.append(f"png size {ex.get('width')}x{ex.get('height')}")
            if ex.get("currentStatsIncluded") is not False or ex.get("totalStatsIncluded") is not True:
                problems.append(f"png card flags {ex.get('currentStatsIncluded')}/{ex.get('totalStatsIncluded')}")
            if ex.get("attributionDisplay") != "© OpenMapTiles · © OpenStreetMap contributors":
                problems.append(f"png attributionDisplay {ex.get('attributionDisplay')!r}")
            continue
        if ex.get("frameCountRendered") != ex.get("requestedFrameCount"):
            problems.append(f"{key}: frames {ex.get('frameCountRendered')}/{ex.get('requestedFrameCount')}")
        if ex.get("statsAtEndMatchesScope") is not True:
            problems.append(f"{key}: statsAtEndMatchesScope != true")
        if ex.get("errorStage") is not None:
            problems.append(f"{key}: errorStage {ex.get('errorStage')}")
        if ex.get("attributionDisplay") != "© OpenMapTiles · © OpenStreetMap contributors":
            problems.append(f"{key}: attributionDisplay {ex.get('attributionDisplay')!r}")
        frc = ex.get("finalRenderedCheck") or {}
        if frc.get("ok") is not True or frc.get("currentProgressFeatures", 1) != 0 or frc.get("currentPointFeatures", 1) != 0:
            problems.append(f"{key}: finalRenderedCheck {frc}")
        target = 103585 if key == "adaptive" else exp
        probe_ms = ex.get("encodedDurationMs")
        tol = max(500, target * 0.02)
        if probe_ms is None:
            problems.append(f"{key}: encodedDurationMs null (probe failed)")
        elif abs(probe_ms - target) > tol:
            problems.append(f"{key}: encodedDurationMs {probe_ms} vs target {target} tol {tol:.0f}")

    # Real browser probe of the videos + frame screenshots
    browser = e.Browser((1920, 1080))
    try:
        browser.goto(BASE + "/")
        time.sleep(0.4)
        for key in ("adaptive", "fixed90", "fixed45"):
            ex = exports.get(key) or {}
            out_file = ex.get("outputFile") or ""
            if not out_file:
                continue
            url = BASE + out_file if out_file.startswith("/") else out_file
            probe = e.probe_video(browser, url, timeout=240.0)
            mid_url = probe.pop("midDataUrl", None)
            end_url = probe.pop("endDataUrl", None)
            ex["browserVideoProbe"] = probe
            if mid_url:
                p = LOGS / f"final_v2_{key}_mid.png"
                if e.save_data_url(p, mid_url):
                    ex["midFramePng"] = f"data/logs/{p.name}"
            if end_url:
                p = LOGS / f"final_v2_{key}_true_end.png"
                if e.save_data_url(p, end_url):
                    ex["endFramePng"] = f"data/logs/{p.name}"
            target = 103585 if key == "adaptive" else (90000 if key == "fixed90" else 45000)
            dur = probe.get("durationS")
            tol_s = max(0.5, target / 1000 * 0.02)
            if dur is None or abs(dur - target / 1000.0) > tol_s:
                problems.append(f"{key}: browser probe duration {dur} vs target {target/1000.0} tol {tol_s:.3f}")
            if probe.get("endReached") is not True:
                problems.append(f"{key}: video did not reach true end (ended={probe.get('endReached')})")
            if not (probe.get("midAvg", 0) > 2 and probe.get("endAvg", 0) > 2):
                problems.append(f"{key}: frames look blank mid={probe.get('midAvg')} end={probe.get('endAvg')}")
            if probe.get("width") != 1920 or probe.get("height") != 1080:
                problems.append(f"{key}: video size {probe.get('width')}x{probe.get('height')}")
    finally:
        browser.close()

    report = {
        "ok": not problems,
        "problems": problems,
        "exports": exports,
        "generatedAt": e.iso_now(),
    }
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    summary = {
        "ok": report["ok"],
        "problems": problems,
        "items": {
            k: {
                "jobId": v.get("jobId"),
                "status": v.get("status"),
                "outputFile": v.get("outputFile"),
                "targetDurationMs": v.get("targetDurationMs"),
                "encodedDurationMs": v.get("encodedDurationMs"),
                "browserDurationS": (v.get("browserVideoProbe") or {}).get("durationS"),
                "frames": v.get("frameCountRendered"),
                "mediaPauseCount": v.get("mediaPauseCount"),
                "bufferWallMs": v.get("bufferWallMs"),
                "prewarmWallMs": v.get("prewarmWallMs"),
                "visibleLabelNames": (v.get("visibleLabelNames") or [])[:10],
                "attributionDisplay": v.get("attributionDisplay"),
                "finalCheck": v.get("finalRenderedCheck"),
                "midFramePng": v.get("midFramePng"),
                "endFramePng": v.get("endFramePng"),
                "sceneReadinessCount": v.get("sceneReadinessCount"),
            }
            for k, v in exports.items()
        },
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    print("report:", report_path)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
