"""Transcode exported WebM videos into small MP4 (H.264) previews for mobile viewing.

The WebM files produced by MediaRecorder have no duration/cues header, so chat/mobile
players cannot load them without downloading the whole file (and time out). Chrome on
this machine can *record* H.264 MP4 (`video/mp4;codecs=avc1.42E01E`), so this script
plays each WebM in headless Chrome, draws it onto a 1280x720 canvas and records a
fragmented MP4 with duration metadata at a lower bitrate. Real-time (1x) transcode.
"""
from __future__ import annotations

import argparse
import base64
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import e2e_browser_verify as e  # noqa: E402

MAIN_URL = "http://127.0.0.1:8765"
OUT_DIR = ROOT / "data" / "exports"

TRANSCODE_JS = r"""
(async (job) => {
  const { url, width, height, bitrate } = job;
  const waitEvt = (target, evt, ms) => new Promise((res) => {
    let done = false;
    const finish = () => { if (!done) { done = true; target.removeEventListener(evt, finish); res(true); } };
    target.addEventListener(evt, finish, { once: true });
    setTimeout(() => { if (!done) { done = true; target.removeEventListener(evt, finish); res(false); } }, ms);
  });
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.preload = 'auto';
  v.style.cssText = 'position:fixed;left:-9999px;top:0;width:640px;height:360px;';
  v.src = url;
  document.body.appendChild(v);
  if (!(await waitEvt(v, 'loadedmetadata', 15000))) throw new Error('loadedmetadata timeout');
  if (!isFinite(v.duration) || v.duration <= 0) {
    v.currentTime = 1e101;
    await waitEvt(v, 'seeked', 25000);
  }
  let duration = v.duration;
  if (!isFinite(duration) || duration <= 0) throw new Error('cannot determine duration');
  v.currentTime = 0;
  await waitEvt(v, 'seeked', 6000);
  if (v.readyState < 2) await waitEvt(v, 'loadeddata', 8000);

  const c = document.createElement('canvas');
  c.width = width; c.height = height;
  const ctx = c.getContext('2d', { alpha: false });
  ctx.drawImage(v, 0, 0, width, height);

  const stream = c.captureStream(30);
  const mime = 'video/mp4;codecs=avc1.42E01E';
  if (!MediaRecorder.isTypeSupported(mime)) throw new Error('mp4 avc not supported');
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.onerror = (e) => console.error('recorder error', e);
  rec.start(500);
  await new Promise((r) => { if (rec.state === 'recording') r(); else rec.onstart = r; });
  await new Promise((r) => setTimeout(r, 150));

  let drawCount = 0;
  const draw = () => { try { ctx.drawImage(v, 0, 0, width, height); drawCount++; } catch (_) {} };
  v.addEventListener('ended', draw);
  let running = true;
  if (typeof v.requestVideoFrameCallback === 'function') {
    const onFrame = () => { draw(); if (running) v.requestVideoFrameCallback(onFrame); };
    v.requestVideoFrameCallback(onFrame);
  }
  const raf = () => { if (!running) return; draw(); requestAnimationFrame(raf); };
  requestAnimationFrame(raf);

  const playOk = await v.play().then(() => true).catch((err) => String(err));
  if (playOk !== true) throw new Error('play failed: ' + playOk);
  const endedOk = await waitEvt(v, 'ended', Math.ceil(duration * 1000) + 20000);
  running = false;
  draw();
  await new Promise((r) => setTimeout(r, 550));
  const stopped = new Promise((r) => { rec.onstop = r; });
  rec.stop();
  await Promise.race([stopped, new Promise((r) => setTimeout(r, 6000))]);
  try { v.pause(); } catch (_) {}
  v.remove();
  const blob = new Blob(chunks, { type: 'video/mp4' });
  const b64 = await new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(',')[1] || '');
    fr.onerror = () => rej(new Error('FileReader failed'));
    fr.readAsDataURL(blob);
  });
  window.__txB64 = b64;
  return {
    endedOk,
    sourceDurationS: duration,
    size: blob.size,
    drawCount,
    b64Length: b64.length,
    mime: blob.type,
  };
})
"""


def fetch_slice(browser, offset: int, length: int) -> str:
    expr = f"window.__txB64 ? window.__txB64.slice({offset}, {offset + length}) : ''"
    return browser.eval(expr, timeout=60)


def transcode_one(browser, item: dict, width: int, height: int, bitrate: int, base: str) -> dict:
    name = item["name"]
    src = item["src"]
    out_name = item["out"]
    url = f"{base}/api/v1/exports/{src}"
    print(f"[{name}] start transcoding {src} -> {out_name} ({width}x{height} @ {bitrate})", flush=True)
    browser.eval("window.__txB64 = ''")
    t0 = time.time()
    job = {"url": url, "width": width, "height": height, "bitrate": bitrate}
    res = browser.eval(f"({TRANSCODE_JS})({json.dumps(job)})", await_promise=True, timeout=600)
    elapsed = time.time() - t0
    size = int(res["size"])
    b64_len = int(res["b64Length"])
    print(
        f"[{name}] recorded {size} bytes in {elapsed:.1f}s "
        f"(source {res['sourceDurationS']:.2f}s, ended={res['endedOk']}, draws={res['drawCount']})",
        flush=True,
    )
    # Pull the base64 payload in chunks to avoid huge single websocket frames.
    chunk = 2_000_000
    parts = []
    for off in range(0, b64_len, chunk):
        parts.append(fetch_slice(browser, off, chunk))
    b64 = "".join(parts)
    raw = base64.b64decode(b64)
    out_path = OUT_DIR / out_name
    out_path.write_bytes(raw)
    print(f"[{name}] saved {out_path} ({len(raw)} bytes)", flush=True)
    return {
        "name": name,
        "source": src,
        "output": out_name,
        "path": str(out_path),
        "bytes": len(raw),
        "sourceDurationS": res["sourceDurationS"],
        "elapsedS": round(elapsed, 1),
        "ended": res["endedOk"],
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--width", type=int, default=1280)
    parser.add_argument("--height", type=int, default=720)
    parser.add_argument("--bitrate", type=int, default=2_000_000)
    parser.add_argument("--only", default="", help="comma-separated names: fixed45,fixed90,adaptive")
    parser.add_argument("--main-url", default=MAIN_URL)
    args = parser.parse_args()
    base = args.main_url.rstrip("/")

    items = [
        {"name": "fixed45", "src": "vid-20261231-00003383.webm", "out": "preview_fixed45.mp4"},
        {"name": "fixed90", "src": "vid-20261231-00003280.webm", "out": "preview_fixed90.mp4"},
        {"name": "adaptive", "src": "vid-20261231-000031ee.webm", "out": "preview_adaptive.mp4"},
    ]
    only = {x.strip() for x in args.only.split(",") if x.strip()}
    if only:
        items = [it for it in items if it["name"] in only]

    browser = e.Browser((640, 360))
    results = []
    try:
        browser.goto(base + "/")
        time.sleep(0.4)
        for item in items:
            results.append(transcode_one(browser, item, args.width, args.height, args.bitrate, base))
    finally:
        browser.close()
    out = ROOT / "data" / "logs" / "preview_transcode_report.json"
    out.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(results, ensure_ascii=False, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
