"""ScanService: batch FIT scanning, content-hash dedup, classification, normalization, cache commit.

Implements sections 4.1, 15.5, 15.7 and 15.8. Raw FIT files are opened strictly read-only.
"""
from __future__ import annotations

import hashlib
import json
import os
import time
import tracemalloc
from pathlib import Path
from typing import Any, Callable, Optional

from ..domain.enums import Classification, Severity
from ..domain.models import ActivityModel, RawFitData, TrackCacheModel
from ..domain.policies import local_date_str
from ..infrastructure.classifier import Classifier, count_valid_gps_points
from ..infrastructure.fit_reader import FitReadError, FitReader
from ..infrastructure.normalizer import Normalizer
from ..infrastructure.repositories import ActivityRepository, now_utc_ms
from ..infrastructure.track_quality import TrackQualityResult, TrackQualityService, select_activity_summary
from ..infrastructure.track_store import TrackStore
from ..settings import PARSER_VERSION, RULE_VERSION, Settings


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _read_process_peak_rss_mb() -> float:
    """Cross-platform peak working set / max RSS without tracemalloc overhead."""
    try:
        if os.name == "nt":
            import ctypes
            from ctypes import wintypes

            class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD),
                    ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            k32 = ctypes.windll.kernel32
            psapi = ctypes.windll.psapi
            k32.GetCurrentProcess.restype = wintypes.HANDLE
            psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESS_MEMORY_COUNTERS), wintypes.DWORD]
            psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
            counters = PROCESS_MEMORY_COUNTERS()
            counters.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
            handle = k32.GetCurrentProcess()
            if psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb):
                return round(counters.PeakWorkingSetSize / (1024 * 1024), 2)
        else:
            import resource
            return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 2)
    except Exception:
        pass
    return 0.0


class ScanService:
    def __init__(
        self,
        settings: Settings,
        input_dir: Path | str,
        data_dir: Path | str,
        repo: ActivityRepository,
        track_store: TrackStore,
        reader: Optional[FitReader] = None,
    ):
        self.settings = settings
        self.input_dir = Path(input_dir).resolve()
        self.data_dir = Path(data_dir).resolve()
        self.repo = repo
        self.track_store = track_store
        self.reader = reader or FitReader()
        self.normalizer = Normalizer()
        self.classifier = Classifier(settings.minimum_valid_points)
        self.quality = TrackQualityService(settings.gap_split_seconds, settings.jump_speed_kmh)

    def _make_track_writer(self, activity_id: str, qr: TrackQualityResult) -> Optional[str]:
        if not qr.points:
            self.track_store.delete(activity_id)
            return None
        track = TrackCacheModel(
            formatVersion=1,
            activityId=activity_id,
            coordinateReference="WGS84",
            segments=qr.segments,
            laps=qr.laps,
            cumulativeDistanceBySegment=qr.cumulativeDistanceBySegment,
        )
        filename = self.track_store.write_atomic(track)
        return f"tracks/{filename}"

    def _process_single_file(
        self,
        path: Path,
        sha256: str,
        force: bool = False,
        override_cls: Optional[Classification] = None,
    ) -> dict[str, Any]:
        """Parse + classify + normalize + store a single unique-content file. Returns outcome dict."""
        activity_id = sha256[:32]
        st = path.stat()
        size_bytes, modified_ms = int(st.st_size), int(st.st_mtime_ns // 1_000_000)
        overrides = self.repo.get_overrides()
        manual_override = override_cls or (
            Classification(overrides[activity_id]) if activity_id in overrides and overrides[activity_id] in {c.value for c in Classification} else None
        )

        src_row = {
            "id": sha256, "path": str(path), "file_name": path.name, "sha256": sha256,
            "size_bytes": size_bytes, "modified_at_utc_ms": modified_ms,
            "parser_version": self.reader.parser_version, "rule_version": RULE_VERSION,
        }

        try:
            raw = self.reader.read(path)
        except FitReadError as err:
            safe_msg = err.message.replace(str(path), path.name).replace(str(path.parent), ".")
            dg = {
                "sourceFileId": sha256, "activityId": activity_id, "stage": "parse",
                "severity": Severity.ERROR.value, "code": err.code, "message": safe_msg,
                "details": {"fileName": path.name, "readerStage": err.stage},
            }
            act = {
                "id": activity_id, "startTimeUtcMs": None, "endTimeUtcMs": None, "localStartDate": None,
                "sport": None, "subSport": None, "classification": Classification.PARSE_ERROR.value,
                "classificationReason": safe_msg, "confidence": 0.0,
                "distanceM": None, "ascentM": None, "descentM": None, "movingTimeS": None, "elapsedTimeS": None,
                "summarySource": "session", "availableMetrics": [], "boundsWgs84": None,
                "pointCount": 0, "segmentCount": 0, "trackFile": None, "qualityFlags": ["PARSE_ERROR"],
            }
            src_row["status"] = "parse_error"
            self.track_store.delete(activity_id)
            self.repo.commit_source_activity_and_diagnostics(src_row, act, [dg])
            return {"outcome": "failed", "fileName": path.name, "stage": "parse", "code": err.code, "message": err.message}
        except Exception as exc:
            msg = f"{type(exc).__name__}: {exc}"
            dg = {
                "sourceFileId": sha256, "activityId": activity_id, "stage": "parse",
                "severity": Severity.ERROR.value, "code": "FIT_UNEXPECTED_READ_ERROR", "message": msg,
                "details": {"fileName": path.name},
            }
            act = {
                "id": activity_id, "startTimeUtcMs": None, "endTimeUtcMs": None, "localStartDate": None,
                "sport": None, "subSport": None, "classification": Classification.PARSE_ERROR.value,
                "classificationReason": msg, "confidence": 0.0,
                "distanceM": None, "ascentM": None, "descentM": None, "movingTimeS": None, "elapsedTimeS": None,
                "summarySource": "session", "availableMetrics": [], "boundsWgs84": None,
                "pointCount": 0, "segmentCount": 0, "trackFile": None, "qualityFlags": ["PARSE_ERROR"],
            }
            src_row["status"] = "parse_error"
            self.track_store.delete(activity_id)
            self.repo.commit_source_activity_and_diagnostics(src_row, act, [dg])
            return {"outcome": "failed", "fileName": path.name, "stage": "parse", "code": "FIT_UNEXPECTED_READ_ERROR", "message": msg}

        try:
            cls, reason, conf, cls_meta = self.classifier.classify(raw, manual_override=manual_override)
            session = self.normalizer.normalize_session_summary(raw, None, self.settings.timezone)
            # Section 4.1 step 5: classify first; only normalize+quality-process outdoor candidates
            outdoor_or_override = cls in (Classification.OUTDOOR_TRACK, Classification.OUTDOOR_NO_TRACK)
            norm_points = self.normalizer.normalize_records(raw) if outdoor_or_override else []
            start_ms = session["startTimeUtcMs"]
            end_ms = session["endTimeUtcMs"]

            qr: Optional[TrackQualityResult] = None
            diagnostics: list[Any] = []
            point_count = count_valid_gps_points(raw.records)
            segment_count = 0
            track_file: Optional[str] = None
            bounds = None
            quality_flags: list[str] = []
            summary_source = "session"

            outdoor_or_override = cls in (Classification.OUTDOOR_TRACK, Classification.OUTDOOR_NO_TRACK)
            if outdoor_or_override:
                qr = self.quality.process(
                    activity_id=activity_id,
                    source_file_id=sha256,
                    normalized=norm_points,
                    laps=raw.laps,
                    tz_name=self.settings.timezone,
                )
                diagnostics.extend([d.model_dump() for d in qr.diagnostics])
                point_count = qr.validPointCount
                quality_flags = list(qr.qualityFlags)
                if (
                    cls == Classification.OUTDOOR_TRACK
                    and manual_override is None
                    and qr.validPointCount < self.settings.minimum_valid_points
                ):
                    cls = Classification.OUTDOOR_NO_TRACK
                    reason = f"insufficient_unique_valid_points_after_dedup:{qr.validPointCount}<{self.settings.minimum_valid_points}"
                    diagnostics.append({
                        "sourceFileId": sha256, "activityId": activity_id, "stage": "normalize",
                        "severity": Severity.WARNING.value, "code": "OUTDOOR_NO_TRACK_AFTER_DEDUP",
                        "message": reason, "details": {"validPointCount": qr.validPointCount},
                    })
                if cls == Classification.OUTDOOR_TRACK:
                    track_file = self._make_track_writer(activity_id, qr)
                    segment_count = len(qr.segments)
                    bounds = qr.boundsWgs84
                else:
                    self.track_store.delete(activity_id)
                    segment_count = 0
            else:
                # Indoor / non-cycling / review: keep summary from session, do not build map track cache
                self.track_store.delete(activity_id)
                if cls == Classification.REVIEW_REQUIRED:
                    diagnostics.append({
                        "sourceFileId": sha256, "activityId": activity_id, "stage": "classify",
                        "severity": Severity.WARNING.value, "code": "REVIEW_REQUIRED",
                        "message": reason,
                        "details": {"sport": cls_meta["sport"], "subSport": cls_meta["subSport"], "validGpsCount": cls_meta["validGpsCount"]},
                    })
                diagnostics.append({
                    "sourceFileId": sha256, "activityId": activity_id, "stage": "classify",
                    "severity": Severity.INFO.value, "code": "ACTIVITY_EXCLUDED_FROM_MAP",
                    "message": reason,
                    "details": {"classification": cls.value, "gpsPointsPresent": cls_meta["validGpsCount"]},
                })

            if raw.unknownFieldCatalog:
                # Preserve unknown/extension field metadata traceably in diagnostics details
                sample_catalog = {
                    k: {"count": v["count"], "units": v.get("units"), "message": v.get("message")}
                    for k, v in list(raw.unknownFieldCatalog.items())[:40]
                }
                diagnostics.append({
                    "sourceFileId": sha256, "activityId": activity_id, "stage": "parse",
                    "severity": Severity.INFO.value, "code": "EXTENSION_FIELDS_PRESENT",
                    "message": f"{len(raw.unknownFieldCatalog)} non-standard/developer field names preserved in catalog",
                    "details": {"fieldCount": len(raw.unknownFieldCatalog), "fields": sample_catalog},
                })

            summary = select_activity_summary(session, qr if outdoor_or_override else None)
            summary_source = summary["summarySource"]

            available_metrics = (
                Normalizer.available_metrics(qr.points) if (qr and outdoor_or_override)
                else Normalizer.available_metrics_from_records(raw.records)
            )

            act = {
                "id": activity_id,
                "startTimeUtcMs": start_ms,
                "endTimeUtcMs": end_ms,
                "localStartDate": local_date_str(start_ms, self.settings.timezone) if start_ms is not None else None,
                "sport": str(cls_meta["sport"]) if cls_meta["sport"] is not None else None,
                "subSport": str(cls_meta["subSport"]) if cls_meta["subSport"] is not None else None,
                "classification": cls.value,
                "classificationReason": reason,
                "confidence": float(conf),
                "distanceM": summary["distanceM"],
                "ascentM": summary["ascentM"],
                "descentM": summary["descentM"],
                "movingTimeS": summary["movingTimeS"],
                "elapsedTimeS": summary["elapsedTimeS"],
                "summarySource": summary_source,
                "availableMetrics": available_metrics,
                "boundsWgs84": bounds if cls == Classification.OUTDOOR_TRACK else None,
                "pointCount": point_count if cls == Classification.OUTDOOR_TRACK else (point_count if cls == Classification.OUTDOOR_NO_TRACK else 0),
                "segmentCount": segment_count if cls == Classification.OUTDOOR_TRACK else 0,
                "trackFile": track_file if cls == Classification.OUTDOOR_TRACK else None,
                "qualityFlags": quality_flags,
            }
            src_row["status"] = "parsed"
            # Keep existing manual override row reason consistent in overrides map
            self.repo.commit_source_activity_and_diagnostics(src_row, act, diagnostics)
            return {"outcome": "parsed", "activityId": activity_id, "classification": cls.value}
        except Exception as exc:
            msg = f"{type(exc).__name__}: {exc}"
            dg = {
                "sourceFileId": sha256, "activityId": activity_id, "stage": "store",
                "severity": Severity.ERROR.value, "code": "PIPELINE_STORE_FAILED", "message": msg,
                "details": {"fileName": path.name},
            }
            src_row["status"] = "failed_pipeline"
            self.repo.commit_source_activity_and_diagnostics(src_row, None, [dg])
            return {"outcome": "failed", "fileName": path.name, "stage": "store", "code": "PIPELINE_STORE_FAILED", "message": msg}

    def scan(
        self,
        force: bool = False,
        input_dir_override: Optional[str | Path] = None,
        progress_cb: Optional[Callable[[str, float, int, int], None]] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        root_dir = Path(input_dir_override).resolve() if input_dir_override else self.input_dir
        if not root_dir.is_dir():
            raise FileNotFoundError(f"Input directory not found: {root_dir}")

        temp_cleaned = self.track_store.cleanup_temp_files()

        fit_paths: list[Path] = []
        for dirpath, _dirs, filenames in os.walk(root_dir):
            for name in sorted(filenames):
                if name.lower().endswith(".fit"):
                    p = (Path(dirpath) / name).resolve()
                    if root_dir in p.parents:
                        fit_paths.append(p)
        fit_paths.sort(key=lambda p: p.name.lower() if p.parent == root_dir else p.as_posix().lower())
        # Primary sort deterministic by file name then full path
        fit_paths.sort(key=lambda p: (p.name.lower(), p.as_posix().lower()))

        total = len(fit_paths)
        pre_meta = {str(p): (p.stat().st_size, p.stat().st_mtime_ns) for p in fit_paths}

        # Use OS process peak RSS memory counter (zero slowdown compared to tracemalloc)
        mem_start_mb = _read_process_peak_rss_mb()

        outcomes = {"parsed": 0, "cached": 0, "duplicate": 0, "failed": 0}
        failures: list[dict[str, Any]] = []
        duplicates: list[dict[str, Any]] = []
        seen_hashes: dict[str, tuple[str, str]] = {}  # sha256 -> (first file_name, first path str)
        cancelled = False

        stage_order = ["parse", "classify", "normalize", "store"]

        def _report(done_count: int) -> None:
            if progress_cb:
                frac = done_count / max(1, total)
                st_idx = min(3, int(frac * 4))
                progress_cb(stage_order[st_idx], round(frac, 4), done_count, total)

        _report(0)
        for idx, path in enumerate(fit_paths):
            if cancel_check is not None and cancel_check():
                cancelled = True
                break

            sha256 = sha256_file(path)
            file_name = path.name

            if sha256 in seen_hashes:
                first_name, first_path = seen_hashes[sha256]
                outcomes["duplicate"] += 1
                duplicates.append({
                    "fileName": file_name,
                    "duplicateOfFileName": first_name,
                    "sha256": sha256,
                    "sha256Prefix": sha256[:12],
                })
                _report(idx + 1)
                continue

            seen_hashes[sha256] = (file_name, str(path))

            cached = None if force else self.repo.get_source_by_sha256(sha256)
            if cached and cached.get("parser_version") == PARSER_VERSION and cached.get("rule_version") == RULE_VERSION:
                cached_path = Path(cached["path"])
                if cached_path.is_file() and os.path.normcase(str(cached_path.resolve())) != os.path.normcase(str(path)):
                    # Another on-disk file with identical hash is the primary -> this is a duplicate copy
                    outcomes["duplicate"] += 1
                    duplicates.append({
                        "fileName": file_name,
                        "duplicateOfFileName": cached["file_name"],
                        "sha256": sha256,
                        "sha256Prefix": sha256[:12],
                    })
                else:
                    # Same physical file (or only surviving copy of this content) and cache fresh
                    if os.path.normcase(cached["path"]) != os.path.normcase(str(path)):
                        # Update surviving primary path without re-parsing
                        with self.repo.db.transaction() as conn:
                            conn.execute(
                                "UPDATE source_files SET path=?, file_name=?, size_bytes=?, modified_at_utc_ms=?, updated_at_utc_ms=? WHERE id=?",
                                (str(path), file_name, pre_meta[str(path)][0], pre_meta[str(path)][1] // 1_000_000, now_utc_ms(), cached["id"]),
                            )
                    outcomes["cached"] += 1
                _report(idx + 1)
                continue

            result = self._process_single_file(path, sha256, force=force)
            if result["outcome"] == "failed":
                outcomes["failed"] += 1
                failures.append(result)
            else:
                outcomes["parsed"] += 1
            _report(idx + 1)

        peak_mem_end_mb = max(mem_start_mb, _read_process_peak_rss_mb())

        # Regenerate DUPLICATE_SOURCE_FILE diagnostics once for the current input set (FK-safe in one tx)
        with self.repo.db.transaction() as conn:
            conn.execute("DELETE FROM parse_diagnostics WHERE code = 'DUPLICATE_SOURCE_FILE'")
            ts = now_utc_ms()
            for dup in duplicates:
                primary_src = conn.execute("SELECT * FROM source_files WHERE sha256 = ?", (dup["sha256"],)).fetchone()
                if primary_src is None:
                    continue
                act_row = conn.execute("SELECT id FROM activities WHERE source_file_id = ?", (primary_src["id"],)).fetchone()
                details = {
                    "duplicateFileName": dup["fileName"],
                    "duplicateOfFileName": primary_src["file_name"],
                    "sha256Prefix": dup["sha256Prefix"],
                }
                conn.execute(
                    """INSERT INTO parse_diagnostics(
                        source_file_id, activity_id, stage, severity, code, message, details_json, created_at_utc_ms
                    ) VALUES (?, ?, 'parse', 'info', 'DUPLICATE_SOURCE_FILE', ?, ?, ?)""",
                    (
                        primary_src["id"], act_row["id"] if act_row else None,
                        f"Duplicate FIT content: {dup['fileName']} duplicates {primary_src['file_name']} (same SHA-256)",
                        json.dumps(details, ensure_ascii=False), ts,
                    ),
                )

        # Remove orphan track files (not belonging to current OUTDOOR_TRACK activities)
        with self.repo.db.reader() as conn:
            valid_track_ids = {r["id"] for r in conn.execute("SELECT id FROM activities WHERE classification = 'OUTDOOR_TRACK'").fetchall()}
        for f in self.track_store.tracks_dir.glob("*.json.gz"):
            if f.name[:-len(".json.gz")] not in valid_track_ids:
                try:
                    f.unlink()
                except OSError:
                    pass

        # Read-only source integrity verification
        modified_or_deleted = 0
        for p in fit_paths:
            p_str = str(p)
            if not p.is_file():
                modified_or_deleted += 1
                continue
            st = p.stat()
            if (st.st_size, st.st_mtime_ns) != pre_meta[p_str]:
                modified_or_deleted += 1

        classification_counts = self.repo.classification_counts()
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
        processed_total = sum(outcomes.values())
        if cancelled:
            # Unscanned remainder counted explicitly so accounting stays transparent
            unscanned = total - processed_total
        else:
            unscanned = 0

        report = {
            "appVersion": "1.0.0",
            "inputDirName": root_dir.name,
            "force": force,
            "cancelled": cancelled,
            "totalFitFilesFound": total,
            "outcomeCounts": outcomes,
            "outcomeSum": processed_total,
            "unscannedDueToCancel": unscanned,
            "additiveCheck": (processed_total + unscanned) == total,
            "dbSourceFileRows": self.repo.count_source_files(),
            "classificationCounts": classification_counts,
            "failures": failures,
            "duplicates": duplicates,
            "duplicatesCount": len(duplicates),
            "tempFilesCleaned": temp_cleaned,
            "elapsedMs": elapsed_ms,
            "peakProcessMemoryMb": round(peak_mem_end_mb, 2),
            "sourceIntegrity": {
                "verifiedReadOnly": modified_or_deleted == 0,
                "checkedFiles": len(fit_paths) if not cancelled else total,
                "modifiedOrDeletedFiles": modified_or_deleted,
            },
            "versions": {
                "parserVersion": PARSER_VERSION, "ruleVersion": RULE_VERSION, "schemaVersion": 1,
                "timezone": self.settings.timezone,
            },
        }

        logs_dir = self.data_dir / "logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        tmp_report = logs_dir / ".tmp_last_scan_report.json"
        tmp_report.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp_report, logs_dir / "last_scan_report.json")
        return report

    def reprocess_activity_override(self, activity_id: str, target_cls: Optional[Classification]) -> Optional[dict[str, Any]]:
        """Re-process the single source file after a manual classification override change."""
        with self.repo.db.reader() as conn:
            row = conn.execute(
                "SELECT a.id, a.source_file_id, a.track_file, s.path, s.file_name "
                "FROM activities a JOIN source_files s ON s.id = a.source_file_id WHERE a.id = ?",
                (activity_id,),
            ).fetchone()
        if row is None:
            return None
        path = Path(row["path"]).resolve()
        sha256 = row["source_file_id"]
        old_track = row["track_file"]
        if target_cls is not None and target_cls != Classification.OUTDOOR_TRACK:
            self.track_store.delete(activity_id)
        if path.is_file():
            self._process_single_file(path, sha256, force=True, override_cls=target_cls)
        if target_cls is None or target_cls != Classification.OUTDOOR_TRACK:
            self.track_store.delete(activity_id)
        # Re-assert override metadata (reason/confidence=1.0) without losing track fields
        act = self.repo.get_activity(activity_id)
        return act
