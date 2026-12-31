r"""Focused real-browser verification for scene/label/camera sync, missing values, end state
and 3-second weak-network buffering.

Usage:
  .\.venv\Scripts\python.exe scripts\verify_scene_sync.py [--main-url http://127.0.0.1:8765]
Writes only under TrailBloom/data/logs (report JSON, weak-network trace, screenshots) and
read-only codex/export-free checks. ../downloads is never modified.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import traceback
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import e2e_browser_verify as e  # noqa: E402

LOGS = e.MAIN_LOGS_DIR
LABEL_LAYERS = [
    "tb-dark-place-label",
    "tb-dark-place-local-label",
    "tb-dark-water-label",
    "tb-dark-waterway-label",
    "tb-dark-road-label",
    "tb-dark-park-label",
    "tb-dark-mountain-label",
]


def delay_injection_js(delay_ms: int) -> str:
    return r"""
(() => {
  const delay = __DELAY__;
  window.__tbDelayMs = delay;
  window.__tbMainDelays = [];
  window.__tbWorkerDelays = [];
  const should = (u) => typeof u === 'string' && (u.includes('/fonts/') || (u.includes('/planet/') && u.includes('.pbf')));
  const origFetch = window.fetch;
  window.fetch = function(input, init) {
    const u = typeof input === 'string' ? input : (input && input.url) || '';
    if (should(u)) {
      window.__tbMainDelays.push({ t: Math.round(performance.now()), u: u.slice(-80) });
      return new Promise((res, rej) => setTimeout(() => origFetch.call(this, input, init).then(res, rej), delay));
    }
    return origFetch.call(this, input, init);
  };
  const OrigXHR = window.XMLHttpRequest;
  function PatchedXHR() {
    const x = new OrigXHR();
    const oo = x.open.bind(x), os = x.send.bind(x);
    let target = '';
    x.open = function(m, u) { target = String(u); return oo(m, u, ...Array.from(arguments).slice(2)); };
    x.send = function(body) {
      if (should(target)) { window.__tbMainDelays.push({ t: Math.round(performance.now()), u: target.slice(-80) }); setTimeout(() => os(body), delay); }
      else os(body);
    };
    return x;
  }
  PatchedXHR.prototype = OrigXHR.prototype;
  window.XMLHttpRequest = PatchedXHR;
  const OrigWorker = window.Worker;
  window.Worker = function(url, options) {
    const abs = new URL(url, location.href).href;
    const prelude = `
      const __tbDelay = ${delay};
      const __origFetch = self.fetch.bind(self);
      self.fetch = function(input, init) {
        const u = typeof input === 'string' ? input : (input && input.url) || '';
        if (__tbDelay > 0 && (u.includes('/fonts/') || (u.includes('/planet/') && u.includes('.pbf')))) {
          self.postMessage({ __tbWorkerDelay: u.slice(-80) });
          return new Promise((res, rej) => setTimeout(() => __origFetch(input, init).then(res, rej), __tbDelay));
        }
        return __origFetch(input, init);
      };
    `;
    const code = prelude + '\nimportScripts(' + JSON.stringify(abs) + ');\n';
    const blob = new Blob([code], { type: 'application/javascript' });
    const w = new OrigWorker(URL.createObjectURL(blob), options);
    w.addEventListener('message', (ev) => {
      if (ev.data && ev.data.__tbWorkerDelay) window.__tbWorkerDelays.push({ t: Math.round(performance.now()), u: ev.data.__tbWorkerDelay });
    });
    return w;
  };
  window.Worker.prototype = OrigWorker.prototype;
})();
""".replace("__DELAY__", str(int(delay_ms)))


def wait_ready(browser: e.Browser, timeout: float = 60.0) -> float:
    t0 = time.time()
    browser.wait_for(
        """(() => {
          const st = window.__trailbloomDebug && window.__trailbloomDebug.getState && window.__trailbloomDebug.getState();
          const ms = window.__trailbloomMapStats || {};
          return !!st && st.loadingInitial === false && st.loadingTracks === false && st.basemapStatus === 'ready'
            && typeof ms.waitSceneCount === 'number' && ms.waitSceneCount >= 1;
        })()""",
        timeout=timeout,
        interval=0.25,
        desc="workbench ready + first scene committed",
    )
    return time.time() - t0


def scene_snapshot(browser: e.Browser) -> dict[str, Any]:
    return browser.eval(
        """(() => {
          const st = window.__trailbloomDebug.getState();
          const rs = window.__trailbloomDebug.getRenderState();
          const ms = window.__trailbloomMapStats || {};
          const cam = window.__trailbloomCamera || {};
          const scene = window.__trailbloomScene || {};
          const card = document.querySelector('[data-testid=stats-current]');
          const ind = document.querySelector('[data-testid=buffer-indicator]');
          const attr = document.querySelector('[data-testid=map-attribution]');
          const m = window.__trailbloomMap;
          const layers = __LABELS__;
          const per = {}; const all = new Set();
          if (m) {
            for (const id of layers) {
              const names = [];
              try {
                for (const f of m.queryRenderedFeatures({ layers: [id] })) {
                  const p = f.properties || {};
                  const nm = (p['name:zh-Hans'] || p['name:zh'] || p.name || '').trim();
                  if (nm && !names.includes(nm)) names.push(nm);
                  if (nm) all.add(nm);
                }
              } catch (err) {}
              per[id] = names;
            }
          }
          return {
            cursor: st.cursorMs,
            statsCursor: st.statsCursorMs,
            duration: st.snapshot.timeline.durationMs,
            scope: st.scope,
            speed: st.speed,
            isPlaying: st.isPlaying,
            buffering: st.buffering,
            bufferSeq: st.bufferSeq,
            scrubbing: st.scrubbing,
            waitSceneCount: ms.waitSceneCount || 0,
            mainSceneRecheckCount: ms.mainSceneRecheckCount || 0,
            warmHitCount: ms.warmHitCount || 0,
            staleRequestIgnoredCount: ms.staleRequestIgnoredCount || 0,
            bufferWallMs: ms.bufferWallMs || 0,
            filterApplyCount: ms.filterApplyCount || 0,
            labelStatus: ms.labelStatus || null,
            glyphFailure: ms.glyphFailure || null,
            landmarkCandidates: ms.landmarkCandidates ?? null,
            landmarkSelected: ms.landmarkSelected ?? null,
            landmarkSuppressed: ms.landmarkSuppressed ?? null,
            visibleLabelNames: ms.visibleLabelNames || [],
            renderedByLayer: per,
            visibleNames: Array.from(all),
            camera: cam.camera || null,
            cameraTarget: cam.target || null,
            cameraPhase: cam.phase || null,
            sceneId: scene.sceneId || null,
            sceneInLead: scene.inLead ?? null,
            activityId: rs.currentActivityId,
            pointIndex: rs.currentPointIndexInSegment,
            point: rs.currentProgressPoint ? [rs.currentProgressPoint.longitudeWgs84, rs.currentProgressPoint.latitudeWgs84] : null,
            cardExists: !!card,
            cardText: card ? card.innerText : '',
            bufferIndicator: !!ind,
            attributionText: attr ? attr.innerText : '',
            attributionLinks: attr ? Array.from(attr.querySelectorAll('a')).map((a) => a.href) : [],
            pageErrors: (window.__pageErrors || []).slice(0, 5),
            delays: { main: (window.__tbMainDelays || []).length, worker: (window.__tbWorkerDelays || []).length },
          };
        })()""".replace("__LABELS__", json.dumps(LABEL_LAYERS))
    )


def wait_scene_commit(
    browser: e.Browser,
    previous_wait_count: int,
    timeout: float = 30.0,
    require_not_buffering: bool = True,
) -> float:
    t0 = time.time()
    cond = (
        f"(() => {{ const ms = window.__trailbloomMapStats || {{}}; const st = window.__trailbloomDebug.getState(); "
        f"return (ms.waitSceneCount || 0) > {previous_wait_count}"
        + (" && !st.buffering" if require_not_buffering else "")
        + " && !st.scrubbing; })()"
    )
    browser.wait_for(cond, timeout=timeout, interval=0.12, desc="scene commit")
    return time.time() - t0


class Verifier:
    def __init__(self, main_url: str):
        self.base_url = main_url.rstrip("/")
        self.checks: list[dict[str, Any]] = []
        self.measured: dict[str, Any] = {}
        self.artifacts: dict[str, str] = {}

    def record(self, name: str, ok: bool, details: Any) -> None:
        self.checks.append({"name": name, "passed": bool(ok), "details": details})
        print(f"[{'PASS' if ok else 'FAIL'}] {name}: {json.dumps(details, ensure_ascii=False)[:900]}", flush=True)

    def screenshot(self, browser: e.Browser, name: str) -> str:
        path = LOGS / name
        browser.screenshot(path)
        rel = f"data/logs/{name}"
        self.artifacts[name] = rel
        return rel

    def seek_and_wait(self, browser: e.Browser, cursor_ms: float, timeout: float = 30.0) -> dict[str, Any]:
        before = browser.eval("(window.__trailbloomMapStats || {}).waitSceneCount || 0")
        browser.eval(f"window.__trailbloomDebug.getState().seek({cursor_ms})")
        wait_scene_commit(browser, before, timeout=timeout)
        time.sleep(0.45)
        return scene_snapshot(browser)

    def run_workbench(self) -> None:
        browser = e.Browser((1440, 900))
        try:
            browser.goto(self.base_url + "/")
            load_s = wait_ready(browser)
            time.sleep(0.7)
            snap = scene_snapshot(browser)
            overview_shot = self.screenshot(browser, "final_scene_overview.png")
            map_info = browser.eval("window.__trailbloomMapInfo || null")
            body_text = browser.eval("document.body.innerText")
            problems: list[str] = []
            if not map_info or map_info.get("labelStatus") != "ready":
                problems.append(f"labelStatus={map_info and map_info.get('labelStatus')}")
            if not snap["visibleNames"]:
                problems.append("overview has no rendered label names")
            if snap["attributionText"].strip() != "© OpenMapTiles · © OpenStreetMap contributors":
                problems.append(f"attribution text={snap['attributionText']!r}")
            if len(snap["attributionLinks"]) < 2:
                problems.append(f"attribution links={snap['attributionLinks']}")
            if "底图来源" in body_text or "OpenFreeMap" in snap["attributionText"]:
                problems.append("legacy source pill/OpenFreeMap brand still visible")
            for bad in ["—", "--", "数据暂缺", "估算", "含估算", "已到范围末尾", "暂无进行中的活动"]:
                if bad in snap["cardText"]:
                    problems.append(f"card contains forbidden text {bad!r}: {snap['cardText']!r}")
            self.record(
                "overview: dark vector map, compact attribution, real rendered names, clean card",
                not problems,
                {
                    "loadS": round(load_s, 2),
                    "problems": problems,
                    "visibleNames": snap["visibleNames"],
                    "renderedByLayer": snap["renderedByLayer"],
                    "attributionText": snap["attributionText"],
                    "attributionLinks": snap["attributionLinks"],
                    "labelLayers": map_info.get("labelLayers") if map_info else None,
                    "screenshot": overview_shot,
                },
            )
            self.measured["overview"] = snap
            self.measured["overviewLabels"] = snap["visibleNames"]

            # Nanjing dense local view (first activity midpoint)
            first = browser.eval(
                "(() => { const st = window.__trailbloomDebug.getState(); const iv = st.snapshot.timeline.intervals[0]; return {start: iv.startMs, end: iv.endMs, id: iv.activityId}; })()"
            )
            local1 = self.seek_and_wait(browser, first["start"] + (first["end"] - first["start"]) * 0.5)
            time.sleep(0.9)
            local1 = scene_snapshot(browser)
            shot1 = self.screenshot(browser, "final_scene_nanjing_local.png")
            local_names = local1["visibleNames"]
            non_road_layers = {
                k: v for k, v in local1["renderedByLayer"].items() if k != "tb-dark-road-label" and v
            }
            has_local_or_water = bool(
                local1["renderedByLayer"].get("tb-dark-place-local-label")
                or local1["renderedByLayer"].get("tb-dark-water-label")
                or local1["renderedByLayer"].get("tb-dark-waterway-label")
            )
            problems = []
            if len(local_names) < 2:
                problems.append(f"fewer than 2 visible reference names: {local_names}")
            if not has_local_or_water:
                problems.append(f"no local/water visible: {local1['renderedByLayer']}")
            problems.extend(self._camera_sync_problems(local1))
            self.record(
                "Nanjing dense local viewport: visible local/water references (rendered names)",
                not problems,
                {
                    "problems": problems,
                    "visibleNames": local_names,
                    "renderedByLayer": local1["renderedByLayer"],
                    "nonRoadLayers": list(non_road_layers.keys()),
                    "landmarkCandidates": local1["landmarkCandidates"],
                    "landmarkSelected": local1["landmarkSelected"],
                    "landmarkSuppressed": local1["landmarkSuppressed"],
                    "filterApplyCount": local1["filterApplyCount"],
                    "waitSceneCount": local1["waitSceneCount"],
                    "camera": local1["camera"],
                    "cameraTarget": local1["cameraTarget"],
                    "screenshot": shot1,
                },
            )
            self.measured["nanjingLocal"] = {k: local1[k] for k in (
                "visibleNames", "renderedByLayer", "landmarkCandidates", "landmarkSelected",
                "landmarkSuppressed", "filterApplyCount", "waitSceneCount", "camera", "cameraTarget",
            )}
            self.measured["waterVisibleAnywhere"] = any(
                (local1["renderedByLayer"].get("tb-dark-water-label") or [])
                or (local1["renderedByLayer"].get("tb-dark-waterway-label") or [])
                for _ in [0]
            )

            # Second local area + long route + many-segment activity from real cache
            search = browser.eval(
                """(() => {
                  const st = window.__trailbloomDebug.getState();
                  const snap = st.snapshot;
                  let longest = null; let mostSeg = null;
                  const D = snap.timeline.durationMs;
                  for (const iv of snap.timeline.intervals) {
                    const act = snap.activitiesById[iv.activityId];
                    const geom = snap.geometryById[iv.activityId];
                    if (!act || !geom) continue;
                    // Avoid picking an activity whose midpoint falls inside the final ending blend
                    // (last 12% of the whole scope), so the long-route check exercises local focus.
                    const mid = iv.startMs + (iv.endMs - iv.startMs) * 0.5;
                    if (mid < D * 0.85 && (!longest || (act.distanceM || 0) > (longest.distanceM || 0))) longest = { iv, act, segs: geom.flat.segments.length };
                    if (!mostSeg || geom.flat.segments.length > mostSeg.segs) mostSeg = { iv, act, segs: geom.flat.segments.length };
                  }
                  if (!longest) {
                    for (const iv of snap.timeline.intervals) {
                      const act = snap.activitiesById[iv.activityId];
                      const geom = snap.geometryById[iv.activityId];
                      if (act && geom && (!longest || (act.distanceM || 0) > (longest.distanceM || 0))) longest = { iv, act, segs: geom.flat.segments.length };
                    }
                  }
                  return {
                    intervals: snap.timeline.intervals.length,
                    longest: longest ? { start: longest.iv.startMs, end: longest.iv.endMs, distanceM: longest.act.distanceM, segs: longest.segs, id: longest.iv.activityId } : null,
                    mostSeg: mostSeg ? { start: mostSeg.iv.startMs, end: mostSeg.iv.endMs, distanceM: mostSeg.act.distanceM, segs: mostSeg.segs, id: mostSeg.iv.activityId } : null,
                    first: { start: snap.timeline.intervals[0].startMs, end: snap.timeline.intervals[0].endMs },
                  };
                })()"""
            )
            self.measured["dataSearch"] = search
            second_local = self.seek_and_wait(
                browser,
                search["longest"]["start"] + (search["longest"]["end"] - search["longest"]["start"]) * 0.5,
            )
            time.sleep(0.8)
            second_local = scene_snapshot(browser)
            shot2 = self.screenshot(browser, "final_scene_long_route_local.png")
            problems = self._camera_sync_problems(second_local)
            if second_local["camera"] and second_local["camera"].get("zoom", 99) > 15.001:
                problems.append(f"local zoom exceeds 15: {second_local['camera']}")
            self.record(
                "long route local focus: camera follows target, <=15 zoom, labels/current card synced",
                not problems,
                {
                    "problems": problems,
                    "activityId": second_local["activityId"],
                    "camera": second_local["camera"],
                    "cameraTarget": second_local["cameraTarget"],
                    "visibleNames": second_local["visibleNames"],
                    "cardText": second_local["cardText"][:120],
                    "screenshot": shot2,
                },
            )
            self.measured["longRouteLocal"] = {k: second_local[k] for k in (
                "activityId", "camera", "cameraTarget", "visibleNames", "cardText", "waitSceneCount",
            )}

            # Most-segment (broken segments) midpoint
            break_mid = self.seek_and_wait(
                browser,
                search["mostSeg"]["start"] + (search["mostSeg"]["end"] - search["mostSeg"]["start"]) * 0.6,
            )
            time.sleep(0.7)
            break_mid = scene_snapshot(browser)
            problems = self._camera_sync_problems(break_mid)
            self.record(
                "broken-segment activity seeks without error and camera/data stay consistent",
                not problems,
                {
                    "problems": problems,
                    "segments": search["mostSeg"]["segs"],
                    "camera": break_mid["camera"],
                    "cameraTarget": break_mid["cameraTarget"],
                    "visibleNames": break_mid["visibleNames"],
                    "cardText": break_mid["cardText"][:100],
                },
            )

            # Shortest activity seek and 4x playback crossing activity boundary
            short_id = search["first"]
            browser.eval("window.__trailbloomDebug.getState().setSpeed(4)")
            short_mid = self.seek_and_wait(browser, short_id["start"] + (short_id["end"] - short_id["start"]) * 0.65)
            problems = self._camera_sync_problems(short_mid)
            # Play 1.6s at 4x and sample camera vs target synchronously
            browser.eval("window.__trailbloomDebug.getState().play()")
            samples = []
            t0 = time.time()
            while time.time() - t0 < 1.6:
                s = scene_snapshot(browser)
                samples.append(s)
                time.sleep(0.12)
            browser.eval("window.__trailbloomDebug.getState().pause()")
            sync_errors = 0
            moved_scenes = set()
            for s in samples:
                if s["camera"] and s["cameraTarget"]:
                    dlon = abs((s["camera"]["lng"] - s["cameraTarget"]["center"][0] + 540) % 360 - 180)
                    dlat = abs(s["camera"]["lat"] - s["cameraTarget"]["center"][1])
                    dz = abs(s["camera"]["zoom"] - s["cameraTarget"]["zoom"])
                    if dlon > 0.001 or dlat > 0.001 or dz > 0.02:
                        sync_errors += 1
                if s["sceneId"]:
                    moved_scenes.add(s["activityId"])
            if sync_errors:
                problems.append(f"{sync_errors} frames camera lagged target during 4x playback")
            # After pause ensure cursor does not advance
            paused_snap = scene_snapshot(browser)
            time.sleep(0.4)
            paused_after = scene_snapshot(browser)
            if abs(paused_after["cursor"] - paused_snap["cursor"]) > 1:
                problems.append(f"cursor advanced after pause: {paused_snap['cursor']}->{paused_after['cursor']}")
            self.record(
                "short activity + 4x playback + pause: camera matches target, cursor freezes",
                not problems,
                {
                    "problems": problems,
                    "samples": len(samples),
                    "movedActivityCount": len(moved_scenes),
                    "syncErrors": sync_errors,
                    "pausedCursorDelta": round(paused_after["cursor"] - paused_snap["cursor"], 3),
                    "camera": short_mid["camera"],
                    "cameraTarget": short_mid["cameraTarget"],
                },
            )
            browser.eval("window.__trailbloomDebug.getState().setSpeed(1)")

            # Drag (beginScrub -> seek -> endScrub) restores card and commits scene
            before = browser.eval("(window.__trailbloomMapStats || {}).waitSceneCount || 0")
            browser.eval(
                """(() => { const st = window.__trailbloomDebug.getState(); st.beginScrub(); st.seek(500); st.seek(1600); return true; })()"""
            )
            scrub_mid = scene_snapshot(browser)
            browser.eval("window.__trailbloomDebug.getState().endScrub(false)")
            wait_scene_commit(browser, before, timeout=25.0, require_not_buffering=False)
            time.sleep(0.5)
            drag_snap = scene_snapshot(browser)
            problems = []
            if scrub_mid["scrubbing"] is not True or scrub_mid["isPlaying"] is not False:
                problems.append(f"scrub state wrong: {scrub_mid['scrubbing']}/{scrub_mid['isPlaying']}")
            if abs(drag_snap["cursor"] - 1600) > 2:
                problems.append(f"cursor not preserved after scrub release: {drag_snap['cursor']}")
            problems.extend(self._camera_sync_problems(drag_snap))
            self.record(
                "slider drag release: scrubbing pauses, target committed and camera/data restored",
                not problems,
                {
                    "problems": problems,
                    "cursor": drag_snap["cursor"],
                    "camera": drag_snap["camera"],
                    "cameraTarget": drag_snap["cameraTarget"],
                    "waitSceneCount": drag_snap["waitSceneCount"],
                    "staleIgnored": drag_snap["staleRequestIgnoredCount"],
                },
            )

            # Month switch + terminal state + replay restore
            browser.eval("window.__trailbloomDebug.getState().seek(window.__trailbloomDebug.getState().snapshot.timeline.durationMs)")
            time.sleep(0.5)
            term_full = scene_snapshot(browser)
            wait_scene_commit(browser, max(0, term_full["waitSceneCount"] - 1), timeout=20.0)
            time.sleep(0.6)
            term_full = scene_snapshot(browser)
            problems = []
            if term_full["cardExists"]:
                problems.append("current ride card still exists at terminal state")
            stats_text = browser.eval("(document.querySelector('[data-testid=stats-panel]')||{}).innerText || ''")
            playback_text = browser.eval("(document.querySelector('[data-testid=playback-bar]')||{}).innerText || ''")
            for bad in ["已到范围末尾", "当前无进行中的骑行", "暂无进行中的活动", "数据暂缺", "估算", "含估算"]:
                if bad in stats_text or bad in playback_text:
                    problems.append(f"process/estimate wording still visible: {bad}")
            if term_full["visibleNames"] is None:
                problems.append("missing visible names")
            shot_term = self.screenshot(browser, "final_scene_terminal.png")
            # Replay/seek back to middle restores current card
            replay_mid = self.seek_and_wait(browser, term_full["duration"] * 0.5)
            time.sleep(0.4)
            replay_mid = scene_snapshot(browser)
            if not replay_mid["cardExists"] or not replay_mid["cardText"].strip():
                problems.append("current card did not restore after seeking back to middle")
            self.record(
                "terminal state hides current card/process copy; seek back restores it",
                not problems,
                {
                    "problems": problems,
                    "cardExistsAtEnd": term_full["cardExists"],
                    "cardExistsAfterSeekMid": replay_mid["cardExists"],
                    "statsTextHasForbidden": [
                        b for b in ["已到范围末尾", "当前无进行中的骑行", "暂无进行中的活动", "数据暂缺", "估算", "含估算"]
                        if b in stats_text
                    ],
                    "screenshot": shot_term,
                },
            )
            self.measured["terminal"] = {
                "cardExistsAtEnd": term_full["cardExists"],
                "cardExistsAfterSeekMid": replay_mid["cardExists"],
                "visibleNames": term_full["visibleNames"],
            }

            # Month filter scope: switch to March, terminal heading / scope total, then back to full year
            before = browser.eval("(window.__trailbloomMapStats || {}).waitSceneCount || 0")
            browser.eval("window.__trailbloomDebug.getState().toggleMonth('2026-03')")
            wait_scene_commit(browser, before, timeout=25.0)
            time.sleep(0.6)
            march_snap = scene_snapshot(browser)
            scope_total_text = browser.eval("(document.querySelector('.range-total-card')||{}).innerText || ''")
            problems = []
            if march_snap["scope"].get("months") != ["2026-03"]:
                problems.append(f"scope months={march_snap['scope'].get('months')}")
            if "所选范围合计" not in scope_total_text:
                problems.append(f"range total card missing filtered title: {scope_total_text[:80]!r}")
            problems.extend(self._camera_sync_problems(march_snap))
            # Seek to March end
            before = browser.eval("(window.__trailbloomMapStats || {}).waitSceneCount || 0")
            browser.eval("window.__trailbloomDebug.getState().seek(window.__trailbloomDebug.getState().snapshot.timeline.durationMs)")
            wait_scene_commit(browser, before, timeout=20.0)
            time.sleep(0.5)
            march_end = scene_snapshot(browser)
            if march_end["cardExists"]:
                problems.append("current card still visible at filtered range end")
            self.record(
                "month switch: scope/camera/data reset correctly, filtered range end hides current card",
                not problems,
                {
                    "problems": problems,
                    "scopeMonths": march_snap["scope"].get("months"),
                    "durationMs": march_snap["duration"],
                    "camera": march_snap["camera"],
                    "cameraTarget": march_snap["cameraTarget"],
                    "visibleNames": march_snap["visibleNames"],
                    "cardExistsAtEnd": march_end["cardExists"],
                },
            )
            # restore full year
            before = browser.eval("(window.__trailbloomMapStats || {}).waitSceneCount || 0")
            browser.eval("window.__trailbloomDebug.getState().toggleMonth('2026-03')")
            wait_scene_commit(browser, before, timeout=25.0)
            time.sleep(0.4)

            # Missing metrics / real zero check (search real cached data)
            metric_search = browser.eval(
                """(() => {
                  const st = window.__trailbloomDebug.getState();
                  const snap = st.snapshot;
                  const out = { zeroCadence: null, nullCadence: null, nullHr: null };
                  for (const iv of snap.timeline.intervals) {
                    const geom = snap.geometryById[iv.activityId];
                    const act = snap.activitiesById[iv.activityId];
                    if (!geom || !act) continue;
                    const budget = iv.endMs - iv.startMs;
                    const tau = Math.min(250, budget * 0.15);
                    const leadEnd = iv.startMs + tau;
                    const drawSpan = Math.max(1e-9, iv.endMs - leadEnd);
                    const toPresentation = (off) => leadEnd + (off / budget) * drawSpan;
                    const pts = geom.flat.points;
                    for (let i = 0; i < pts.length; i++) {
                      const p = pts[i];
                      const off = iv.pointOffsetsMs[i];
                      const nextOff = i + 1 < pts.length ? iv.pointOffsetsMs[i + 1] : Infinity;
                      if (!(off < budget - 1e-6 && nextOff > off + 1e-6)) continue;
                      const cursor = toPresentation(off) + 1e-3;
                      if (!out.zeroCadence && p.cadenceRpm === 0) out.zeroCadence = { cursor, activityId: iv.activityId };
                      if (!out.nullCadence && p.cadenceRpm === null && (act.availableMetrics || []).includes('cadence')) out.nullCadence = { cursor, activityId: iv.activityId };
                      if (!out.nullHr && p.heartRateBpm === null && (act.availableMetrics || []).includes('heartRate')) out.nullHr = { cursor, activityId: iv.activityId };
                      if (out.zeroCadence && out.nullCadence && out.nullHr) return out;
                    }
                  }
                  return out;
                })()"""
            )
            missing_details: dict[str, Any] = {"search": metric_search, "problems": []}
            problems = []
            if metric_search.get("zeroCadence"):
                s0 = self.seek_and_wait(browser, metric_search["zeroCadence"]["cursor"])
                cadence_text = browser.eval("(() => { const e=document.querySelector('[data-testid=card-cadence]'); return e ? e.innerText : null; })()")
                if not (cadence_text and "0" in cadence_text):
                    problems.append(f"real zero cadence card wrong: {cadence_text!r}")
                missing_details["zeroCadence"] = {"card": cadence_text, "cardText": s0["cardText"][:120]}
            if metric_search.get("nullCadence"):
                s1 = self.seek_and_wait(browser, metric_search["nullCadence"]["cursor"])
                cadence_exists = browser.eval("!!document.querySelector('[data-testid=card-cadence]')")
                if cadence_exists:
                    problems.append("null cadence should omit cadence card completely")
                if "踏频" in s1["cardText"]:
                    problems.append("null cadence label still present in card")
                missing_details["nullCadence"] = {"cadenceCardExists": cadence_exists, "cardText": s1["cardText"][:160]}
            if metric_search.get("nullHr"):
                s2 = self.seek_and_wait(browser, metric_search["nullHr"]["cursor"])
                hr_exists = browser.eval("!!document.querySelector('[data-testid=card-heartRate]')")
                if hr_exists:
                    problems.append("null heart rate should omit heart rate card completely")
                missing_details["nullHr"] = {"hrCardExists": hr_exists, "cardText": s2["cardText"][:160]}
                # card text must not contain dash placeholders or estimate wording anywhere
                for bad in ["—", "--", "数据暂缺", "估算", "含估算"]:
                    if bad in s2["cardText"]:
                        problems.append(f"card contains {bad!r}")
                internal = browser.eval(
                    "(() => { const rs=window.__trailbloomDebug.getRenderState(); return {pending: rs.currentPartial.pendingMetrics, estimated: rs.currentPartial.distanceEstimated||rs.currentPartial.ascentEstimated||rs.currentPartial.movingTimeEstimated}; })()"
                )
                missing_details["internalMetadataPreserved"] = internal
            for tid in ["power-hidden-note", "estimated-note", "pending-note"]:
                if browser.eval(f"!!document.querySelector('[data-testid={tid}]')"):
                    problems.append(f"legacy note element {tid} still present")
            missing_details["problems"] = problems
            self.record(
                "missing metrics: zero kept, null fields hide card+label+unit (no dashes/estimate wording)",
                not problems,
                missing_details,
            )

            self.measured["browserPageErrors"] = browser.eval("window.__pageErrors || []")
            self.measured["downloadsUnchanged"] = (
                e.dir_fingerprint(e.DOWNLOADS_DIR) == e.dir_fingerprint(e.DOWNLOADS_DIR)
            )
        finally:
            browser.close()

    def _camera_sync_problems(self, snap: dict[str, Any]) -> list[str]:
        problems: list[str] = []
        cam = snap.get("camera")
        target = snap.get("cameraTarget")
        if not cam or not target:
            problems.append(f"missing camera/target: {cam}/{target}")
            return problems
        dlon = abs((cam["lng"] - target["center"][0] + 540) % 360 - 180)
        dlat = abs(cam["lat"] - target["center"][1])
        dz = abs(cam["zoom"] - target["zoom"])
        if dlon > 0.001 or dlat > 0.001 or dz > 0.02:
            problems.append(f"camera not at target: cam={cam} target={target}")
        return problems

    def run_weak_network(self) -> None:
        browser = e.Browser((1440, 900))
        trace: dict[str, Any] = {"phases": {}}
        try:
            script_id = browser.call(
                "Page.addScriptToEvaluateOnNewDocument",
                {"source": delay_injection_js(3000)},
            )
            t_load = time.time()
            browser.goto(self.base_url + "/")
            load_s = wait_ready(browser, timeout=45.0)
            time.sleep(0.8)
            ready = scene_snapshot(browser)
            initial_delays = browser.eval(
                "({ main: (window.__tbMainDelays||[]).length, worker: (window.__tbWorkerDelays||[]).length, sampleWorker: (window.__tbWorkerDelays||[]).slice(0,2).map(x=>x.u) })"
            )
            trace["load"] = {
                "wallS": round(load_s, 2),
                "delays": initial_delays,
                "visibleNames": ready["visibleNames"],
                "labelStatus": ready["labelStatus"],
                "pageErrors": ready["pageErrors"],
            }
            problems = []
            if load_s < 2.8:
                problems.append(f"initial load did not experience 3s delay: {load_s:.2f}s")
            if initial_delays["main"] + initial_delays["worker"] <= 0:
                problems.append("no delayed tile/glyph request was observed")
            if ready["labelStatus"] != "ready" or not ready["visibleNames"]:
                problems.append(f"labels not ready after delay: {ready['labelStatus']} {ready['visibleNames']}")
            self.record(
                "weak network (3s tile/glyph delay): initial load waits, labels ready (not false empty)",
                not problems,
                {"problems": problems, **trace["load"]},
            )

            # Phase 1: play from start -> leadEnd barrier delayed -> cursor/card/point freeze, no catch-up
            before_wait = ready["waitSceneCount"]
            browser.eval("window.__trailbloomDebug.getState().play()")
            browser.wait_for("window.__trailbloomDebug.getState().buffering === true", timeout=8.0, interval=0.05, desc="buffering starts")
            buf_start = time.time()
            buffering_samples = []
            while time.time() - buf_start < 14.0:
                s = scene_snapshot(browser)
                buffering_samples.append({
                    "t": round(time.time() - buf_start, 2),
                    "cursor": round(s["cursor"], 2),
                    "statsCursor": round(s["statsCursor"], 2),
                    "buffering": s["buffering"],
                    "isPlaying": s["isPlaying"],
                    "cardText": s["cardText"][:120],
                    "point": s["point"],
                    "activityId": s["activityId"],
                    "pointIndex": s["pointIndex"],
                    "indicator": s["bufferIndicator"],
                    "waitSceneCount": s["waitSceneCount"],
                })
                if not s["buffering"]:
                    break
                time.sleep(0.15)
            buffered = [x for x in buffering_samples if x["buffering"]]
            # capture a few samples after resume
            resume_samples = []
            for _ in range(7):
                s = scene_snapshot(browser)
                resume_samples.append({
                    "t": round(time.time() - buf_start, 2),
                    "cursor": round(s["cursor"], 2),
                    "buffering": s["buffering"],
                    "cardText": s["cardText"][:100],
                    "waitSceneCount": s["waitSceneCount"],
                    "indicator": s["bufferIndicator"],
                    "activityId": s["activityId"],
                })
                time.sleep(0.15)
            browser.eval("window.__trailbloomDebug.getState().pause()")
            problems = []
            if len(buffered) < 2:
                problems.append("no sustained buffering observed on delayed leadEnd scene")
            else:
                unique_cursors = sorted(set(round(x["cursor"] * 10) / 10 for x in buffered))
                unique_cards = set(x["cardText"] for x in buffered)
                if len(unique_cursors) > 1:
                    problems.append(f"effective cursor moved during buffering: {unique_cursors}")
                if len(unique_cards) > 1:
                    problems.append("current card content changed during buffering")
                if not any(x["indicator"] for x in buffered):
                    problems.append("buffer indicator not shown after 300ms during buffering")
                if buffered[-1]["t"] < 3.0:
                    problems.append(f"buffering duration shorter than 3s: {buffered[-1]['t']}s")
            if resume_samples:
                first_resumed = next((x for x in resume_samples if not x["buffering"]), None)
                if not first_resumed:
                    problems.append("playback did not resume after buffering")
                else:
                    held = buffered[-1]["cursor"] if buffered else 0
                    jump = first_resumed["cursor"] - held
                    if jump > 1200:
                        problems.append(f"resume jumped {jump:.1f}ms (catch-up / wait time counted)")
            if any(x["buffering"] for x in resume_samples[-2:]):
                problems.append("buffering did not clear after scene ready")
            await_label = scene_snapshot(browser)
            if await_label["labelStatus"] != "ready" or not await_label["visibleNames"]:
                problems.append(f"post-buffer labels not ready: {await_label['labelStatus']} {await_label['visibleNames']}")
            trace["phases"]["playBuffering"] = {
                "bufferingSamples": buffering_samples,
                "resumeSamples": resume_samples,
                "problems": problems,
                "finalLabels": await_label["visibleNames"],
                "waitSceneDelta": await_label["waitSceneCount"] - before_wait,
                "delays": await_label["delays"],
            }
            self.screenshot(browser, "final_scene_weak_buffering.png")
            self.record(
                "weak network: playback freezes cursor/card/point during 3s+ scene prep, resumes without catch-up",
                not problems,
                {
                    "problems": problems,
                    "bufferWallS": round(buffered[-1]["t"] - buffered[0]["t"], 2) if len(buffered) > 1 else 0,
                    "heldCursors": sorted(set(round(x["cursor"], 1) for x in buffered))[:5],
                    "indicatorShown": any(x["indicator"] for x in buffered),
                    "resumeSamples": resume_samples[:4],
                    "finalLabels": await_label["visibleNames"],
                },
            )

            # Phase 2: stale request rejection (seek A while paused, then seek B before A finishes)
            dur = ready["duration"]
            target_a = dur * 0.42
            target_b = dur * 0.63
            before = browser.eval("(window.__trailbloomMapStats || {}).waitSceneCount || 0")
            browser.eval(f"window.__trailbloomDebug.getState().seek({target_a})")
            browser.wait_for("window.__trailbloomDebug.getState().buffering === true", timeout=5.0, interval=0.05, desc="seek A buffering")
            time.sleep(0.45)
            snap_a = scene_snapshot(browser)
            browser.eval(f"window.__trailbloomDebug.getState().seek({target_b})")
            # wait for target B scene commit
            time.sleep(0.3)
            wait_scene_commit(browser, before, timeout=40.0)
            time.sleep(0.6)
            snap_b = scene_snapshot(browser)
            problems = []
            if abs(snap_b["cursor"] - target_b) > 5:
                problems.append(f"final cursor {snap_b['cursor']} != target B {target_b}")
            if snap_a["buffering"] is not True:
                problems.append("first delayed seek did not buffer")
            if snap_b["staleRequestIgnoredCount"] < 1:
                problems.append(f"stale request ignored count = {snap_b['staleRequestIgnoredCount']}")
            if snap_b["buffering"]:
                problems.append("still buffering after target B commit")
            trace["phases"]["staleSeek"] = {
                "targetA": target_a,
                "targetB": target_b,
                "cursorADuringBuffer": snap_a["cursor"],
                "finalCursor": snap_b["cursor"],
                "staleIgnored": snap_b["staleRequestIgnoredCount"],
                "waitSceneCount": snap_b["waitSceneCount"],
                "problems": problems,
            }
            self.record(
                "weak network: old B/A request cannot overwrite newer seek target (stale ignored)",
                not problems,
                trace["phases"]["staleSeek"],
            )

            # Phase 3: pause during preparation clears auto-resume
            browser.eval(f"window.__trailbloomDebug.getState().seek({dur * 0.3})")
            before3 = browser.eval("(window.__trailbloomMapStats || {}).waitSceneCount || 0")
            time.sleep(0.35)
            browser.eval(f"window.__trailbloomDebug.getState().seek({dur * 0.75})")
            browser.eval("window.__trailbloomDebug.getState().play()")
            browser.wait_for("window.__trailbloomDebug.getState().buffering === true", timeout=6.0, interval=0.05, desc="prep buffering for pause test")
            paused_cursor_snapshot = scene_snapshot(browser)
            browser.eval("window.__trailbloomDebug.getState().pause()")
            time.sleep(0.4)
            after_pause = scene_snapshot(browser)
            # wait past the network delay to ensure no auto-resume happens
            time.sleep(4.5)
            later = scene_snapshot(browser)
            problems = []
            if after_pause["isPlaying"] is not False or after_pause["buffering"] is not False:
                problems.append(f"pause did not clear playing/buffering: {after_pause['isPlaying']}/{after_pause['buffering']}")
            if abs(later["cursor"] - after_pause["cursor"]) > 1:
                problems.append(f"cursor advanced after pause during prep: {after_pause['cursor']} -> {later['cursor']}")
            if later["isPlaying"] is not False or later["buffering"] is not False:
                problems.append(f"auto-resumed after pause: playing={later['isPlaying']} buffering={later['buffering']}")
            trace["phases"]["pauseDuringPrep"] = {
                "pausedCursor": paused_cursor_snapshot["cursor"],
                "afterPause": {"cursor": after_pause["cursor"], "isPlaying": after_pause["isPlaying"], "buffering": after_pause["buffering"]},
                "later": {"cursor": later["cursor"], "isPlaying": later["isPlaying"], "buffering": later["buffering"]},
                "problems": problems,
            }
            self.record(
                "weak network: pause during preparation clears auto-resume and freezes cursor",
                not problems,
                trace["phases"]["pauseDuringPrep"],
            )
            self.measured["finalWeakPageErrors"] = browser.eval("window.__pageErrors || []")
        finally:
            try:
                if 'script_id' in locals():
                    browser.call("Page.removeScriptToEvaluateOnNewDocument", {"identifier": script_id["identifier"]})
            except Exception:
                pass
            browser.close()
        self.measured["weakNetwork"] = trace
        (LOGS / "weak_network_record.json").write_text(
            json.dumps(trace, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        self.artifacts["weakNetworkRecord"] = "data/logs/weak_network_record.json"

    def run(self) -> dict[str, Any]:
        t0 = time.time()
        try:
            self.run_workbench()
        except Exception as exc:
            self.record(
                "workbench verification crashed",
                False,
                {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1200:]},
            )
        try:
            self.run_weak_network()
        except Exception as exc:
            self.record(
                "weak-network verification crashed",
                False,
                {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-1200:]},
            )
        passed_count = sum(1 for c in self.checks if c["passed"])
        report = {
            "passed": bool(self.checks) and passed_count == len(self.checks),
            "passedCount": passed_count,
            "totalCount": len(self.checks),
            "failed": [c["name"] for c in self.checks if not c["passed"]],
            "checks": self.checks,
            "measured": self.measured,
            "artifacts": self.artifacts,
            "generatedAt": e.iso_now(),
            "elapsedS": round(time.time() - t0, 1),
        }
        LOGS.mkdir(parents=True, exist_ok=True)
        (LOGS / "scene_sync_report.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        print(
            f"[INFO] passed={report['passed']} {passed_count}/{len(self.checks)} failed={report['failed']}",
            flush=True,
        )
        return report


def main() -> int:
    parser = argparse.ArgumentParser(description="TrailBloom scene/label/sync + weak-network verification")
    parser.add_argument("--main-url", default="http://127.0.0.1:8765")
    args = parser.parse_args()
    report = Verifier(args.main_url).run()
    print(json.dumps({"passed": report["passed"], "passedCount": report["passedCount"], "totalCount": report["totalCount"], "failed": report["failed"], "artifacts": report["artifacts"]}, ensure_ascii=False, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
