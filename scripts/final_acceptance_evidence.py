"""Collect final visual / video / manifest evidence for the latest TrailBloom build.

Reads the completed E2E report and job manifests, captures the dark-map overview + local
focus, the MP4-disabled export panel, the collapsed failure/cancel history and true final
frames (play-to-ended) for the exported videos. Writes only under data/logs.
"""
from __future__ import annotations

import base64
import json
import sys
import time
from pathlib import Path
from typing import Any

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent))
import e2e_browser_verify as e  # noqa: E402


def fetch_json(c: httpx.Client, path: str) -> Any:
    r = c.get(path)
    r.raise_for_status()
    return r.json()


def main() -> int:
    root = e.TB_ROOT
    logs = e.MAIN_LOGS_DIR
    report_path = logs / "e2e_browser_report.json"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    measured = report.get("measured") or {}
    job_ids = {
        "png": (measured.get("pngFullYear") or {}).get("jobId"),
        "adaptive": (measured.get("adaptiveFullYear") or {}).get("jobId"),
        "fixed90": (measured.get("fixed90") or {}).get("jobId"),
        "fixed45": (measured.get("fixed45") or {}).get("jobId"),
        "march": (measured.get("marchAdaptive") or {}).get("jobId"),
    }
    job_ids = {k: v for k, v in job_ids.items() if v}
    exports: dict[str, Any] = {}
    with httpx.Client(base_url="http://127.0.0.1:8765", trust_env=False, timeout=60) as c:
        for kind, jid in job_ids.items():
            job = fetch_json(c, f"/api/v1/jobs/{jid}")
            man = fetch_json(c, f"/api/v1/export/jobs/{jid}/manifest")
            out = job.get("outputFile") or ""
            exports[kind] = {
                "jobId": jid,
                "status": job.get("status"),
                "stage": job.get("stage"),
                "outputFile": out,
                "localPath": f"data/exports/{Path(out).name}" if out else None,
                "request": man.get("request"),
                "manifest": man.get("manifest"),
            }

    b = e.Browser((1600, 1000))
    visual: dict[str, Any] = {"artifacts": {}, "checks": {}}
    try:
        b.goto("http://127.0.0.1:8765/")
        last, elapsed = e.wait_ready(b, timeout=150)
        time.sleep(1.0)
        try:
            b.wait_for(
                "(() => { const ms = window.__trailbloomMapStats; return !!ms && typeof ms.landmarkCount === 'number' && ms.landmarkCount > 0; })()",
                timeout=15,
                interval=0.2,
                desc="landmark cap",
            )
        except Exception:
            pass
        time.sleep(0.6)
        overview = {
            "load": last,
            "mapInfo": b.eval("window.__trailbloomMapInfo || null"),
            "camera": e.read_camera(b),
            "cameraDebug": b.eval("window.__trailbloomCamera || null"),
            "labels": b.eval(
                """(() => {
                  const m = window.__trailbloomMap; if (!m) return null;
                  const ids = ['tb-dark-place-label','tb-dark-place-local-label','tb-dark-water-label','tb-dark-waterway-label','tb-dark-road-label'];
                  const names = new Set(); let features = 0;
                  for (const id of ids) {
                    const fs = m.queryRenderedFeatures({layers: [id]});
                    features += fs.length;
                    for (const f of fs) {
                      const n = f.properties && (f.properties['name:zh-Hans'] || f.properties['name:zh'] || f.properties.name);
                      if (n) names.add(n);
                    }
                  }
                  return {features, uniqueNames: names.size, names: Array.from(names)};
                })()"""
            ),
        }
        visual["checks"]["overview"] = overview
        path = logs / "final_workbench_overview.png"
        b.screenshot(path)
        visual["artifacts"]["overview"] = "data/logs/final_workbench_overview.png"

        # Local focus at 50% with highlighted route, context, point and nearby labels.
        duration = (e.read_state(b) or {}).get("durationMs") or 103585
        e.pause_and_seek(b, float(duration) * 0.5)
        # Let local tiles load and the idle/moveend label refresh settle before the screenshot.
        time.sleep(2.8)
        local = {
            "cursorMs": (e.read_state(b) or {}).get("cursorMs"),
            "camera": e.read_camera(b),
            "cameraDebug": b.eval("window.__trailbloomCamera || null"),
            "mapStats": b.eval("window.__trailbloomMapStats || null"),
            "labels": b.eval(
                """(() => {
                  const m = window.__trailbloomMap; if (!m) return null;
                  const ids = ['tb-dark-place-label','tb-dark-place-local-label','tb-dark-water-label','tb-dark-waterway-label','tb-dark-road-label'];
                  const names = new Set(); let features = 0;
                  for (const id of ids) {
                    const fs = m.queryRenderedFeatures({layers: [id]});
                    features += fs.length;
                    for (const f of fs) {
                      const n = f.properties && (f.properties['name:zh-Hans'] || f.properties['name:zh'] || f.properties.name);
                      if (n) names.add(n);
                    }
                  }
                  return {features, uniqueNames: names.size, names: Array.from(names)};
                })()"""
            ),
        }
        visual["checks"]["local50"] = local
        path = logs / "final_workbench_local50.png"
        b.screenshot(path)
        visual["artifacts"]["local50"] = "data/logs/final_workbench_local50.png"

        # Export panel: MP4 disabled, neutral cancel / collapsed history, clear button.
        b.eval("(() => { const d = document.querySelector('[data-testid=export-collapse]'); if (d && !d.open) { const s = d.querySelector('summary'); if (s) s.click(); else d.open = true; } })()")
        time.sleep(0.6)
        b.eval("document.querySelector('[data-testid=export-panel]')?.scrollIntoView({block: 'start'})")
        time.sleep(0.7)
        mp4 = b.eval(
            """(() => {
              const panel = document.querySelector('[data-testid=export-panel]');
              const sel = document.querySelector('[data-testid=video-format-select]');
              const opt = sel ? Array.from(sel.options).find(o => o.value === 'mp4') : null;
              const note = document.querySelector('[data-testid=mp4-unavailable-note]');
              const hist = document.querySelector('[data-testid=job-history]');
              const clear = document.querySelector('[data-testid=clear-export-history-btn]');
              const rows = Array.from(document.querySelectorAll('[data-testid^=job-row-]')).map(r => ({status: r.getAttribute('data-status'), text: r.textContent.trim().slice(0, 120)}));
              return {
                panel: !!panel,
                selectedFormat: sel ? sel.value : null,
                mp4OptionDisabled: opt ? opt.disabled : null,
                mp4OptionText: opt ? opt.textContent.trim() : null,
                mp4Note: note ? note.textContent.trim() : null,
                historyExists: !!hist,
                historyOpen: hist ? hist.open : null,
                historySummary: hist ? (hist.querySelector('summary')?.textContent.trim() || '') : null,
                clearButton: clear ? clear.textContent.trim() : null,
                visibleRows: rows,
              };
            })()"""
        )
        visual["checks"]["exportPanel"] = mp4
        path = logs / "final_mp4_disabled.png"
        b.screenshot(path)
        visual["artifacts"]["mp4Disabled"] = "data/logs/final_mp4_disabled.png"
        has_history = b.eval("!!document.querySelector('[data-testid=job-history]')")
        if has_history:
            b.eval("document.querySelector('[data-testid=job-history]')?.scrollIntoView({block: 'center'})")
            time.sleep(0.4)
            path = logs / "final_job_history_collapsed.png"
            b.screenshot(path)
            visual["artifacts"]["jobHistory"] = "data/logs/final_job_history_collapsed.png"

        # Native-resolution true final frames (play through the last fraction -> ended).
        end_expr = r"""(async () => {
          const url = __URL__;
          const v = document.createElement('video'); v.muted = true; v.preload = 'auto'; v.src = url;
          v.style.cssText = 'position:fixed;left:-9999px;top:0;width:320px;height:180px;';
          document.body.appendChild(v);
          const wait = (evt, ms) => new Promise(res => { let done = false; const f = () => { if (!done) { done = true; res(); } }; v.addEventListener(evt, f, {once: true}); setTimeout(f, ms); });
          await wait('loadedmetadata', 30000);
          let d = v.duration;
          if (!isFinite(d) || d === Infinity || isNaN(d)) { v.currentTime = 1e9; await wait('seeked', 15000); d = v.duration; }
          if (!isFinite(d) || d === Infinity || isNaN(d)) { v.currentTime = 1e9; await wait('durationchange', 12000); d = v.duration; }
          const c = document.createElement('canvas');
          c.width = Math.min(1280, v.videoWidth || 1280); c.height = Math.round(c.width * (v.videoHeight || 1080) / (v.videoWidth || 1920));
          const ctx = c.getContext('2d');
          const grab = async (t) => { v.currentTime = t; await wait('seeked', 20000); await new Promise(r => setTimeout(r, 900)); ctx.drawImage(v, 0, 0, c.width, c.height); return c.toDataURL('image/png'); };
          const mid = await grab(Math.max(0, d * 0.5));
          // Seek near the end then play to 'ended' so the completed/end-overview frame is presented.
          v.currentTime = Math.max(0, d - 0.4); await wait('seeked', 20000); await new Promise(r => setTimeout(r, 300));
          await v.play(); await wait('ended', 20000); v.pause(); await new Promise(r => setTimeout(r, 500));
          ctx.drawImage(v, 0, 0, c.width, c.height);
          const end = c.toDataURL('image/png');
          const info = {durationS: d, endedAt: v.currentTime, ended: v.ended === true || v.currentTime >= d - 0.02, width: c.width, height: c.height, mid, end};
          v.remove(); return info;
        })()"""
        video_frames: dict[str, Any] = {}
        for key, jid in job_ids.items():
            if key == "png":
                continue
            info = exports.get(key) or {}
            out = info.get("outputFile") or ""
            if not out:
                continue
            try:
                res = b.eval(end_expr.replace("__URL__", json.dumps("http://127.0.0.1:8765" + out)), await_promise=True, timeout=240)
            except Exception as exc:
                video_frames[key] = {"error": f"{type(exc).__name__}: {exc}"}
                continue
            end_path = logs / f"final_{key}_true_end.png"
            mid_path = logs / f"final_{key}_mid.png"
            end_path.write_bytes(base64.b64decode(res["end"].split(",", 1)[1]))
            mid_path.write_bytes(base64.b64decode(res["mid"].split(",", 1)[1]))
            video_frames[key] = {
                "durationS": res.get("durationS"),
                "endedAt": res.get("endedAt"),
                "ended": res.get("ended"),
                "canvas": [res.get("width"), res.get("height")],
                "mid": f"data/logs/{mid_path.name}",
                "end": f"data/logs/{end_path.name}",
            }
            visual["artifacts"][f"{key}Mid"] = f"data/logs/{mid_path.name}"
            visual["artifacts"][f"{key}TrueEnd"] = f"data/logs/{end_path.name}"
        visual["checks"]["trueEndFrames"] = video_frames
    finally:
        b.close()

    manifest_summary = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "e2e": {
            "passed": report.get("passed"),
            "passedCount": report.get("passedCount"),
            "totalCount": report.get("totalCount"),
            "skippedCount": report.get("skippedCount"),
            "failed": report.get("failed"),
            "generatedAt": report.get("generatedAt"),
            "report": "data/logs/e2e_browser_report.json",
        },
        "exports": exports,
        "visual": visual,
        "notes": [
            "MP4 encoding is unverified because FFmpeg is not available; B8 verifies 409/no job instead.",
            "True final frames are captured after play-to-ended, not by seeking to duration-0.15.",
            "Manifest values are copied from the completed E2E jobs (GET /export/jobs/{id}/manifest).",
        ],
    }
    out = logs / "final_export_manifest.json"
    out.write_text(json.dumps(manifest_summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "report": f"{report.get('passedCount')}/{report.get('totalCount')} skipped={report.get('skippedCount')}",
        "manifest": str(out),
        "mp4": visual["checks"].get("exportPanel"),
        "labels": visual["checks"].get("overview", {}).get("labels"),
        "localCamera": visual["checks"].get("local50", {}).get("camera"),
        "trueEnds": video_frames,
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
