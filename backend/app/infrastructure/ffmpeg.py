"""FFmpeg subprocess adapter (section 15.3: infrastructure/ffmpeg.py).

FFmpeg is not a Python package dependency; path configured via FFMPEG_PATH env or settings.ffmpeg_path.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any, Optional


class FfmpegError(Exception):
    def __init__(self, stage: str, code: str, message: str):
        super().__init__(message)
        self.stage = stage
        self.code = code
        self.message = message


class FfmpegAdapter:
    def __init__(self, ffmpeg_path: Optional[str] = None):
        self.configured_path = ffmpeg_path or os.environ.get("FFMPEG_PATH") or None

    def find_binary(self) -> Optional[Path]:
        candidates: list[str] = []
        if self.configured_path:
            candidates.append(self.configured_path)
        if os.environ.get("FFMPEG_PATH"):
            candidates.append(os.environ["FFMPEG_PATH"])
        which = shutil.which("ffmpeg")
        if which:
            candidates.append(which)
        candidates.extend([r"C:\ffmpeg\bin\ffmpeg.exe", r"D:\ffmpeg\bin\ffmpeg.exe", "/usr/bin/ffmpeg"])
        for c in candidates:
            try:
                p = Path(c)
                if p.is_file():
                    return p.resolve()
            except OSError:
                continue
        return None

    def is_available(self) -> bool:
        return self.find_binary() is not None

    def version_string(self) -> Optional[str]:
        b = self.find_binary()
        if not b:
            return None
        try:
            proc = subprocess.run([str(b), "-version"], capture_output=True, text=True, timeout=8)
            lines = (proc.stdout or "").splitlines()
            return lines[0].strip() if lines else None
        except Exception:
            return None

    def _h264_encoder(self, binary: Path) -> str:
        try:
            proc = subprocess.run([str(binary), "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=15)
            if "libx264" in (proc.stdout or ""):
                return "libx264"
        except Exception:
            pass
        return "mpeg4"

    def transcode_webm_to_mp4(self, webm_path: Path, mp4_path: Path, timeout_s: int = 600) -> dict[str, Any]:
        binary = self.find_binary()
        if not binary:
            raise FfmpegError("ffmpeg", "FFMPEG_NOT_AVAILABLE", "FFmpeg not found; configure FFMPEG_PATH or settings.ffmpeg_path")
        webm_path = Path(webm_path).resolve()
        mp4_path = Path(mp4_path).resolve()
        if webm_path.parent != mp4_path.parent:
            raise FfmpegError("ffmpeg", "PATH_CONFINEMENT", "Input and output must be in the same exports directory")
        if not webm_path.is_file():
            raise FfmpegError("ffmpeg", "WEBM_MISSING", "Source WebM not found")

        encoder = self._h264_encoder(binary)
        tmp_mp4 = mp4_path.with_name(f".tmp_{mp4_path.stem}_{os.getpid()}.mp4")
        if tmp_mp4.exists():
            tmp_mp4.unlink()

        cmd = [str(binary), "-y", "-hide_banner", "-loglevel", "error", "-i", str(webm_path)]
        if encoder == "libx264":
            cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p"]
        else:
            cmd += ["-c:v", "mpeg4", "-q:v", "3", "-pix_fmt", "yuv420p"]
        cmd += ["-movflags", "+faststart", "-an", str(tmp_mp4)]

        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s)
            if proc.returncode != 0 or not tmp_mp4.is_file() or tmp_mp4.stat().st_size < 1024:
                raise FfmpegError("ffmpeg", "FFMPEG_TRANSCODE_FAILED", f"FFmpeg exit={proc.returncode}: {(proc.stderr or '')[-500:]}")
            with open(tmp_mp4, "rb") as f:
                head = f.read(16)
            if len(head) < 12 or head[4:8] != b"ftyp":
                raise FfmpegError("ffmpeg", "MP4_INVALID_SIGNATURE", "MP4 output missing ftyp box")
            os.replace(tmp_mp4, mp4_path)
        except subprocess.TimeoutExpired as exc:
            if tmp_mp4.exists():
                tmp_mp4.unlink()
            raise FfmpegError("ffmpeg", "FFMPEG_TIMEOUT", f"FFmpeg timed out after {timeout_s}s") from exc
        except FfmpegError:
            if tmp_mp4.exists():
                tmp_mp4.unlink()
            raise
        except Exception as exc:
            if tmp_mp4.exists():
                tmp_mp4.unlink()
            raise FfmpegError("ffmpeg", "FFMPEG_SUBPROCESS_ERROR", f"{type(exc).__name__}: {exc}") from exc

        info: dict[str, Any] = {
            "encoder": encoder, "sizeBytes": mp4_path.stat().st_size, "ffmpegVersion": self.version_string(),
        }
        ffprobe = binary.parent / ("ffprobe.exe" if os.name == "nt" else "ffprobe")
        if ffprobe.is_file():
            try:
                out = subprocess.run(
                    [str(ffprobe), "-v", "error", "-select_streams", "v:0",
                     "-show_entries", "stream=codec_name,width,height,r_frame_rate:format=duration",
                     "-of", "json", str(mp4_path)],
                    capture_output=True, text=True, timeout=20,
                )
                if out.returncode == 0 and out.stdout:
                    j = json.loads(out.stdout)
                    st = (j.get("streams") or [{}])[0]
                    fmt = j.get("format") or {}
                    info.update({
                        "codec": st.get("codec_name"), "width": st.get("width"), "height": st.get("height"),
                        "fps": st.get("r_frame_rate"),
                        "durationS": float(fmt["duration"]) if fmt.get("duration") else None,
                    })
            except Exception:
                pass
        return info
