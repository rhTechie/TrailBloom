"""Pydantic domain models per section 15.3 and track JSON Schema per section 15.6.

Pure domain module: imports only stdlib and pydantic (no FastAPI, SQLite, SDK or map imports).
"""
from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, Field


class TrackPointModel(BaseModel):
    timestampUtcMs: int
    latitudeWgs84: float = Field(ge=-90.0, le=90.0)
    longitudeWgs84: float = Field(ge=-180.0, le=180.0)
    speedMps: Optional[float] = None
    altitudeM: Optional[float] = None
    heartRateBpm: Optional[float] = None
    cadenceRpm: Optional[float] = None
    powerW: Optional[float] = None
    temperatureC: Optional[float] = None
    distanceM: Optional[float] = None
    cumulativeAscentM: Optional[float] = None
    qualityFlags: list[str] = Field(default_factory=list)
    timestampLocal: Optional[str] = None


class TrackSegmentModel(BaseModel):
    segmentIndex: int = Field(ge=0)
    points: list[TrackPointModel] = Field(default_factory=list)
    # Optional descriptive metadata (allowed by section 15.6 JSON Schema)
    startTimeUtcMs: Optional[int] = None
    endTimeUtcMs: Optional[int] = None
    pointCount: int = 0
    gapBeforeMs: int = 0
    qualityFlags: list[str] = Field(default_factory=list)


class TrackCacheModel(BaseModel):
    formatVersion: Literal[1] = 1
    activityId: str = Field(pattern=r"^[a-f0-9]{32}$")
    coordinateReference: Literal["WGS84"] = "WGS84"
    segments: list[TrackSegmentModel] = Field(default_factory=list)
    laps: list[dict[str, Any]] = Field(default_factory=list)
    cumulativeDistanceBySegment: list[list[float]] = Field(default_factory=list)


class ActivityModel(BaseModel):
    id: str = Field(pattern=r"^[a-f0-9]{32}$")
    sourceFileId: str
    fileName: str = ""
    startTimeUtcMs: Optional[int] = None
    endTimeUtcMs: Optional[int] = None
    localStartDate: Optional[str] = None
    sport: Optional[str] = None
    subSport: Optional[str] = None
    classification: str
    classificationReason: str
    confidence: float = 1.0
    distanceM: Optional[float] = None
    ascentM: Optional[float] = None
    descentM: Optional[float] = None
    movingTimeS: Optional[float] = None
    elapsedTimeS: Optional[float] = None
    summarySource: Literal["session", "recomputed", "mixed"] = "session"
    availableMetrics: list[str] = Field(default_factory=list)
    boundsWgs84: Optional[dict[str, float]] = None
    pointCount: int = 0
    segmentCount: int = 0
    trackFile: Optional[str] = None
    qualityFlags: list[str] = Field(default_factory=list)
    crossMonth: bool = False
    crossDay: bool = False


class ParseDiagnosticModel(BaseModel):
    sourceFileId: str
    activityId: Optional[str] = None
    stage: str
    severity: str
    code: str
    message: str
    details: dict[str, Any] = Field(default_factory=dict)


class RawField(BaseModel):
    name: str
    value: Any = None
    rawValue: Any = None
    units: Optional[str] = None
    developerDataIndex: Optional[int] = None
    fieldDefNum: Optional[int] = None


class RawMessage(BaseModel):
    name: str
    fields: dict[str, RawField] = Field(default_factory=dict)
    extensions: dict[str, Any] = Field(default_factory=dict)


class RawFitData(BaseModel):
    model_config = {"arbitrary_types_allowed": True}

    fileName: str
    messages: list[RawMessage] = Field(default_factory=list)
    fileId: dict[str, Any] = Field(default_factory=dict)
    activity: dict[str, Any] = Field(default_factory=dict)
    sessions: list[dict[str, Any]] = Field(default_factory=list)
    laps: list[dict[str, Any]] = Field(default_factory=list)
    records: list[dict[str, Any]] = Field(default_factory=list)
    developerFields: list[dict[str, Any]] = Field(default_factory=list)
    unknownFieldCatalog: dict[str, Any] = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list)


class NormalizedPoint(BaseModel):
    """Intermediate normalized point before coordinate/time validation and cleaning."""
    timestampUtcMs: Optional[int] = None
    latitudeWgs84: Optional[float] = None
    longitudeWgs84: Optional[float] = None
    speedMps: Optional[float] = None
    altitudeM: Optional[float] = None
    heartRateBpm: Optional[float] = None
    cadenceRpm: Optional[float] = None
    powerW: Optional[float] = None
    temperatureC: Optional[float] = None
    distanceM: Optional[float] = None
    qualityFlags: list[str] = Field(default_factory=list)
