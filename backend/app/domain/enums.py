"""Domain enumerations per execution plan section 15.5 and 15.8 (exact string values)."""
from __future__ import annotations

from enum import Enum


class Classification(str, Enum):
    OUTDOOR_TRACK = "OUTDOOR_TRACK"
    OUTDOOR_NO_TRACK = "OUTDOOR_NO_TRACK"
    INDOOR = "INDOOR"
    NON_CYCLING = "NON_CYCLING"
    REVIEW_REQUIRED = "REVIEW_REQUIRED"
    PARSE_ERROR = "PARSE_ERROR"


class PlaybackMode(str, Enum):
    COMPRESSED = "compressed"
    CALENDAR = "calendar"
    PER_ACTIVITY = "per_activity"


class JobStatus(str, Enum):
    QUEUED = "queued"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class Severity(str, Enum):
    INFO = "info"
    WARNING = "warning"
    ERROR = "error"
