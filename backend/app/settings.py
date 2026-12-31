"""Fixed settings and defaults per execution plan section 15.4.

Environment variables with the same UPPERCASE field names override each default.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Optional

from pydantic import BaseModel, Field

TRAILBLOOM_ROOT = Path(__file__).resolve().parents[2]
APP_VERSION = "1.0.0"
PARSER_VERSION = "fitparse-1.2.0"
RULE_VERSION = "1"
SCHEMA_VERSION = 1
TRACK_FORMAT_VERSION = 1
DEGREES_PER_SEMICIRCLE = 180.0 / (2 ** 31)
OUTDOOR_EXCLUDED_SUBSPORTS = {
    "indoor_cycling",
    "virtual_activity",
    "spin",
    "indoor_training",
}


class Settings(BaseModel):
    input_dir: str = "../downloads"
    data_dir: str = "./data"
    host: str = "127.0.0.1"
    port: int = 8765
    timezone: str = "Asia/Shanghai"
    map_tile_url: str = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
    map_tile_attribution: str = "© OpenStreetMap contributors"
    map_source_type: str = "vector"
    map_style_url: Optional[str] = "https://tiles.openfreemap.org/styles/positron"
    map_source_crs: str = "WGS84"
    map_display_crs: str = "WGS84"
    minimum_valid_points: int = 2
    gap_split_seconds: float = 30.0
    jump_speed_kmh: float = 180.0
    inter_activity_gap_ms: int = 1000
    gap_compression_threshold_ms: int = 300000
    default_playback_mode: str = "compressed"
    speed_options: list[int] = Field(default_factory=lambda: [1, 4, 16, 64, 256])
    video_width: int = 1920
    video_height: int = 1080
    video_fps: int = 30
    video_default_duration_mode: str = "adaptive"
    video_duration_options: list[int] = Field(default_factory=lambda: [90])
    ffmpeg_path: Optional[str] = None


def _cast_env(value: str, field_type: Any) -> Any:
    if field_type is int:
        return int(value)
    if field_type is float:
        return float(value)
    if field_type == Optional[str] or str(field_type).endswith("[NoneType]"):
        return value if value.strip() else None
    origin = getattr(field_type, "__origin__", None)
    if origin in (list, tuple):
        stripped = value.strip()
        if stripped.startswith("["):
            return json.loads(stripped)
        return [int(x.strip()) for x in stripped.split(",") if x.strip()]
    return value


def load_settings(overrides: Optional[dict[str, Any]] = None) -> Settings:
    """Build Settings applying UPPERCASE env vars, then optional explicit overrides."""
    base = Settings()
    values: dict[str, Any] = {}
    for name in base.model_fields:
        env_val = os.environ.get(name.upper())
        if env_val is not None:
            annotation = Settings.model_fields[name].annotation
            values[name] = _cast_env(env_val, annotation)
    if overrides:
        for k, v in overrides.items():
            if v is not None and k in base.model_fields:
                values[k] = v
    merged = {**base.model_dump(), **values}
    return Settings.model_validate(merged)


def resolve_input_dir(s: Settings, override: Optional[str | Path] = None) -> Path:
    raw = str(override) if override else s.input_dir
    p = Path(raw)
    if not p.is_absolute():
        # Default "../downloads" and explicit relative paths resolve from TrailBloom root
        p = (TRAILBLOOM_ROOT / p).resolve()
    return p.resolve()


def resolve_data_dir(s: Settings, override: Optional[str | Path] = None) -> Path:
    raw = str(override) if override else s.data_dir
    p = Path(raw)
    if not p.is_absolute():
        p = (TRAILBLOOM_ROOT / p).resolve()
    return p.resolve()


def safe_child_dir(root: Path, name: str) -> Path:
    """Confine filename strictly inside root directory (no traversal, absolute paths or subdirs)."""
    if not name or "\x00" in name:
        raise ValueError("invalid file name")
    p = Path(name)
    if p.is_absolute() or p.name != name or ".." in p.parts or "/" in name or "\\" in name:
        raise ValueError("path outside allowed directory")
    candidate = (root / name).resolve()
    if candidate.parent != root.resolve():
        raise ValueError("path escapes allowed directory")
    return candidate


# Module-level default settings instance (env applied at import; callers may call load_settings())
settings = load_settings()
