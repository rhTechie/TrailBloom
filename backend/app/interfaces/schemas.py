"""API request/response schemas for /api/v1 (section 15.8 exact field names)."""
from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

# Review spec 3.4: frame counts and target durations are computed in the browser, so the
# requested fixed-duration frame count must stay within JavaScript's safe integer range.
JS_MAX_SAFE_INTEGER = 2**53 - 1
LEGACY_DURATION_OPTIONS = (30, 60, 90)
LEGACY_DEFAULT_DURATION_SECONDS = 60
VIDEO_MODES = ("compressed", "calendar", "per_activity")
VIDEO_FORMATS = ("webm", "mp4")
VIDEO_FPS_OPTIONS = (30, 60)


def fixed_frame_count(duration_seconds: int, fps: int) -> int:
    """``max(2, round(durationSeconds * 1000 * fps / 1000))``.

    durationSeconds is an integer here, so the exact value is durationSeconds * fps
    (the ``/1000`` cancels the ``*1000`` millisecond conversion).
    """
    return max(2, int(duration_seconds) * int(fps))


class ScanRequest(BaseModel):
    inputDir: Optional[str] = None
    force: bool = False


class TrimEndpoints(BaseModel):
    enabled: bool = False
    meters: float = Field(default=300.0, ge=0.0, le=5000.0)


class PngExportRequest(BaseModel):
    months: list[str] = Field(default_factory=list)
    year: Optional[int] = None
    width: int = 1920
    height: int = 1080
    title: str = "2026 年度骑行轨迹"
    trimEndpoints: TrimEndpoints = Field(default_factory=TrimEndpoints)


class VideoExportRequest(BaseModel):
    months: list[str] = Field(default_factory=list)
    mode: str = "compressed"
    durationMode: Optional[Literal["adaptive", "fixed"]] = None
    durationSeconds: Optional[int] = None
    playbackProfile: Optional[Literal["annual_v1"]] = None
    year: Optional[int] = None
    width: int = 1920
    height: int = 1080
    fps: int = 30
    format: str = "webm"
    trimEndpoints: TrimEndpoints = Field(default_factory=TrimEndpoints)

    @field_validator("durationSeconds", mode="before")
    @classmethod
    def _reject_bool_duration(cls, value: Any) -> Any:
        if isinstance(value, bool):
            raise ValueError("durationSeconds must be a positive integer")
        return value

    @field_validator("fps")
    @classmethod
    def _validate_fps(cls, value: int) -> int:
        if value not in VIDEO_FPS_OPTIONS:
            raise ValueError("fps must be 30 or 60")
        return value

    @field_validator("format")
    @classmethod
    def _validate_format(cls, value: str) -> str:
        fmt = value.lower()
        if fmt not in VIDEO_FORMATS:
            raise ValueError("format must be webm or mp4")
        return fmt

    @field_validator("mode")
    @classmethod
    def _validate_mode(cls, value: str) -> str:
        if value not in VIDEO_MODES:
            raise ValueError("mode must be compressed, calendar or per_activity")
        return value

    @model_validator(mode="after")
    def _validate_duration_contract(self) -> "VideoExportRequest":
        duration_mode = self.durationMode
        duration_s = self.durationSeconds

        if duration_mode is None:
            # Legacy clients omit durationMode: keep the old fixed-duration behaviour
            # (default 60 s, only 30/60/90 accepted) and normalize the stored request.
            if duration_s is None:
                duration_s = LEGACY_DEFAULT_DURATION_SECONDS
            if duration_s not in LEGACY_DURATION_OPTIONS:
                raise ValueError(
                    "durationSeconds must be 30, 60 or 90 when durationMode is omitted"
                )
            self.durationMode = "fixed"
            self.durationSeconds = duration_s
        elif duration_mode == "adaptive":
            if self.playbackProfile != "annual_v1":
                raise ValueError("durationMode 'adaptive' requires playbackProfile 'annual_v1'")
            if duration_s is not None:
                raise ValueError("durationSeconds must not be provided when durationMode is 'adaptive'")
        else:  # duration_mode == "fixed"
            if duration_s is None:
                raise ValueError("durationSeconds is required when durationMode is 'fixed'")
            if duration_s <= 0:
                raise ValueError("durationSeconds must be a positive integer")

        if self.durationMode == "fixed":
            assert duration_s is not None
            frames = fixed_frame_count(duration_s, self.fps)
            if frames > JS_MAX_SAFE_INTEGER:
                raise ValueError("requested frame count exceeds JavaScript safe integer range")
        return self


class CoordinateConvertRequest(BaseModel):
    coordinates: list[Any]
    targetCrs: Optional[str] = None


class ClassificationOverrideRequest(BaseModel):
    activityId: str
    classification: str


class TimezoneUpdateRequest(BaseModel):
    timezone: str


class ClientJobReport(BaseModel):
    """Runner -> server job report.

    ``stage`` accepts the interactive export phases (preparing, map_ready, recording,
    uploading, transcoding, completed) as well as the legacy pipeline stages
    (parse, classify, normalize, store, export). The schema default stays ``export`` for
    compatibility, but when ``stage`` is omitted from the request body the API preserves
    the current runtime stage (a status-only progress report cannot reset a granular
    phase); unknown explicit values fall back to ``export`` in ExportService.
    """

    status: Optional[str] = None
    progress: Optional[float] = None
    errorCode: Optional[str] = None
    errorMessage: Optional[str] = None
    stage: str = "export"
    manifest: Optional[dict[str, Any]] = None
