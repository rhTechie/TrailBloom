"""fitparse adapter (section 15.3: infrastructure/fit_reader.py).

Reads file_id, activity, session, lap, record and developer/unknown fields.
Does NOT classify indoor/outdoor. Preserves raw enum values, units and unknown fields.
"""
from __future__ import annotations

import math
from datetime import date, datetime
from pathlib import Path
from typing import Any

from fitparse import FitFile

from ..domain.models import RawField, RawFitData, RawMessage
from ..settings import PARSER_VERSION

KNOWN_RECORD_FIELDS = {
    "timestamp", "position_lat", "position_long", "distance", "enhanced_speed", "speed",
    "enhanced_altitude", "altitude", "heart_rate", "cadence", "power", "temperature",
    "gps_accuracy", "vertical_oscillation", "vertical_ratio", "stance_time",
}

KNOWN_SESSION_FIELDS = {
    "timestamp", "start_time", "start_position_lat", "start_position_long",
    "sport", "sub_sport", "total_elapsed_time", "total_timer_time", "total_distance",
    "total_ascent", "total_descent", "total_moving_time", "avg_speed", "max_speed",
    "enhanced_avg_speed", "enhanced_max_speed", "avg_altitude", "max_altitude",
    "enhanced_avg_altitude", "enhanced_max_altitude", "avg_heart_rate", "max_heart_rate",
    "avg_cadence", "max_cadence", "avg_power", "max_power", "normalized_power",
    "total_calories", "avg_temperature", "max_temperature", "min_temperature",
    "nec_lat", "nec_long", "swc_lat", "swc_long", "message_index", "num_laps",
    "first_lap_index", "event", "event_type",
}


class FitReadError(Exception):
    def __init__(self, stage: str, code: str, message: str):
        super().__init__(message)
        self.stage = stage
        self.code = code
        self.message = message


def to_jsonable(value: Any) -> Any:
    if value is None or isinstance(value, (bool, str, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, bytes):
        return value.hex()
    if isinstance(value, (list, tuple)):
        return [to_jsonable(v) for v in value if v is not None][:32]
    return str(value)


class FitReader:
    parser_version = PARSER_VERSION

    def read(self, path: Path) -> RawFitData:
        path = Path(path)
        if not path.is_file():
            raise FitReadError("parse", "FIT_FILE_NOT_FOUND", "FIT file does not exist")
        try:
            fit = FitFile(str(path))
        except Exception as exc:
            raise FitReadError("parse", "FIT_OPEN_FAILED", f"{type(exc).__name__}: {exc}") from exc

        data = RawFitData(fileName=path.name)
        try:
            for msg in fit.get_messages():
                mname = msg.name
                if mname not in ("file_id", "activity", "session", "lap", "record"):
                    continue
                fields: dict[str, RawField] = {}
                ext: dict[str, Any] = {}
                for fld in msg.fields:
                    name = fld.name or f"unknown_{getattr(fld, 'field_def_num', '?')}"
                    dev_idx = getattr(fld, "developer_data_index", None)
                    raw_field = RawField(
                        name=name,
                        value=fld.value,
                        rawValue=getattr(fld, "raw_value", None),
                        units=getattr(fld, "units", None),
                        developerDataIndex=dev_idx,
                        fieldDefNum=getattr(fld, "field_def_num", None),
                    )
                    fields[name] = raw_field
                    known = (
                        (mname == "record" and name in KNOWN_RECORD_FIELDS)
                        or (mname == "session" and name in KNOWN_SESSION_FIELDS)
                        or mname in ("file_id", "activity", "lap")
                    )
                    if (not known) or dev_idx is not None:
                        ext[name] = to_jsonable(fld.value)
                        cat = data.unknownFieldCatalog.setdefault(
                            name,
                            {
                                "message": mname,
                                "count": 0,
                                "units": raw_field.units,
                                "developerDataIndex": dev_idx,
                                "sampleValue": to_jsonable(fld.value),
                                "sampleRawValue": to_jsonable(getattr(fld, "raw_value", None)),
                            },
                        )
                        cat["count"] += 1

                vals = {k: f.value for k, f in fields.items()}
                if mname in ("file_id", "activity", "session"):
                    vals["_raw"] = {k: f.rawValue for k, f in fields.items()}
                    vals["_units"] = {k: f.units for k, f in fields.items() if f.units}
                    if ext:
                        vals["_extensions"] = ext
                    # Keep structured RawMessage only for low-volume header/session messages
                    data.messages.append(RawMessage(name=mname, fields=fields, extensions=ext))
                elif ext and mname == "record":
                    vals["_extensions"] = ext

                if mname == "file_id" and not data.fileId:
                    data.fileId = vals
                elif mname == "activity" and not data.activity:
                    data.activity = vals
                elif mname == "session":
                    data.sessions.append(vals)
                elif mname == "lap":
                    data.laps.append(vals)
                elif mname == "record":
                    data.records.append(vals)
        except FitReadError:
            raise
        except Exception as exc:
            raise FitReadError("parse", "FIT_STREAM_PARSE_FAILED", f"{type(exc).__name__}: {exc}") from exc

        if not data.sessions and not data.records:
            raise FitReadError("parse", "NO_SESSION_OR_RECORD", "FIT contains no session or record messages")
        return data
