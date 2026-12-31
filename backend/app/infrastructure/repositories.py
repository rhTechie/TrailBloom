"""Activity, diagnostic and export-job repositories on the fixed 15.7 SQLite DDL."""
from __future__ import annotations

import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from .sqlite import Database


def now_utc_ms() -> int:
    return int(time.time() * 1000)


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class ActivityRepository:
    def __init__(self, db_path: Path | str, data_dir: Path | str):
        self.db = Database(db_path)
        self.data_dir = Path(data_dir).resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self._overrides_path = self.data_dir / "classification_overrides.json"
        self._job_runtime_path = self.data_dir / "job_runtime.json"
        self._job_runtime: dict[str, dict[str, Any]] = self._load_json_file(self._job_runtime_path, {})

    def close(self) -> None:
        self.db.close()

    @staticmethod
    def _load_json_file(path: Path, default: Any) -> Any:
        if not path.is_file():
            return default
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return default

    @staticmethod
    def _atomic_write_json(path: Path, data: Any) -> None:
        tmp = path.with_name(f".tmp_{path.name}_{os.getpid()}")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, path)

    def recover_interrupted_jobs(self) -> None:
        """Called explicitly once by a serving app on startup (never on mere import)."""
        with self.db.transaction() as conn:
            rows = conn.execute("SELECT id FROM export_jobs WHERE status IN ('queued', 'running')").fetchall()
            ts = now_utc_ms()
            conn.execute(
                "UPDATE export_jobs SET status='failed', error_code='JOB_INTERRUPTED_RESTART', "
                "error_message='Service restarted before job completion; retry is supported', updated_at_utc_ms=? "
                "WHERE status IN ('queued', 'running')",
                (ts,),
            )
        for j in self._job_runtime.values():
            if j.get("status") in ("queued", "running"):
                j["status"] = "failed"

    # ---------------- source_files ----------------
    def get_source_by_sha256(self, sha256: str) -> Optional[dict[str, Any]]:
        with self.db.reader() as conn:
            row = conn.execute("SELECT * FROM source_files WHERE sha256 = ?", (sha256,)).fetchone()
        return dict(row) if row else None

    def get_source_by_path(self, path: str) -> Optional[dict[str, Any]]:
        with self.db.reader() as conn:
            row = conn.execute("SELECT * FROM source_files WHERE path = ?", (path,)).fetchone()
        return dict(row) if row else None

    def list_source_files(self) -> list[dict[str, Any]]:
        with self.db.reader() as conn:
            rows = conn.execute("SELECT * FROM source_files ORDER BY file_name ASC").fetchall()
        return [dict(r) for r in rows]

    def count_source_files(self) -> int:
        with self.db.reader() as conn:
            return int(conn.execute("SELECT COUNT(*) AS c FROM source_files").fetchone()["c"])

    # ---------------- overrides sidecar ----------------
    def get_overrides(self) -> dict[str, str]:
        raw = self._load_json_file(self._overrides_path, {})
        return {k: v for k, v in raw.items() if isinstance(v, str)} if isinstance(raw, dict) else {}

    def save_overrides(self, overrides: dict[str, str]) -> None:
        self._atomic_write_json(self._overrides_path, overrides)

    def set_override_value(self, activity_id: str, classification: Optional[str]) -> None:
        overrides = self.get_overrides()
        if classification is None or classification.upper() == "AUTO":
            overrides.pop(activity_id, None)
        else:
            overrides[activity_id] = classification
        self.save_overrides(overrides)

    def apply_manual_override(self, activity_id: str, classification: Optional[str]) -> Optional[dict[str, Any]]:
        from ..domain.enums import Classification

        overrides = self.get_overrides()
        if classification is None or classification.upper() == "AUTO":
            overrides.pop(activity_id, None)
        else:
            Classification(classification)  # validates enum value
            overrides[activity_id] = classification
        self.save_overrides(overrides)
        ts = now_utc_ms()
        with self.db.transaction() as conn:
            row = conn.execute("SELECT * FROM activities WHERE id = ?", (activity_id,)).fetchone()
            if row is None:
                return None
            if classification is None or classification.upper() == "AUTO":
                # Restore reason derived from auto classification on next reparse; mark cleared
                new_cls = row["classification"]
                reason = f"{row['classification_reason'].split(' (auto: ', 1)[1][:-1] if ' (auto: ' in row['classification_reason'] else row['classification_reason']} (manual_override_cleared)"
                new_cls = self._auto_cls_from_reason(row["classification_reason"], row["sport"], row["sub_sport"])
                if new_cls is None:
                    new_cls = row["classification"]
            else:
                new_cls = classification
                base_reason = row["classification_reason"].split(" (auto: ", 1)[1][:-1] if " (auto: " in row["classification_reason"] else row["classification_reason"]
                reason = f"manual_override:{classification} (auto: {base_reason})"
            track_file = row["track_file"] if new_cls == "OUTDOOR_TRACK" else None
            point_count = row["point_count"] if new_cls == "OUTDOOR_TRACK" else (row["point_count"] if track_file else 0)
            conn.execute(
                "UPDATE activities SET classification=?, classification_reason=?, track_file=?, point_count=?, updated_at_utc_ms=? WHERE id=?",
                (new_cls, reason, track_file, point_count if new_cls == "OUTDOOR_TRACK" else 0, ts, activity_id),
            )
        return self.get_activity(activity_id)

    @staticmethod
    def _auto_cls_from_reason(reason: str, sport: Optional[str], sub_sport: Optional[str]) -> Optional[str]:
        if reason.startswith("outdoor_candidate:sub_sport") or reason.startswith("outdoor_candidate:"):
            return "OUTDOOR_TRACK"
        if reason.startswith("outdoor_candidate_insufficient_valid_gps"):
            return "OUTDOOR_NO_TRACK"
        if reason.startswith("sub_sport_excluded:"):
            return "INDOOR"
        if reason.startswith("sport_not_cycling:"):
            return "NON_CYCLING"
        if reason.startswith("sport_missing") or reason.startswith("sub_sport_") or reason.startswith("multi_session"):
            return "REVIEW_REQUIRED"
        return None

    # ---------------- activity upsert ----------------
    def upsert_activity_tx(
        self,
        conn,
        act: dict[str, Any],
        source_file_id: str,
        file_name_for_cache: str,
    ) -> None:
        now = now_utc_ms()
        bounds = act.get("boundsWgs84")
        conn.execute(
            """INSERT INTO activities(
                id, source_file_id, start_time_utc_ms, end_time_utc_ms, local_start_date,
                sport, sub_sport, classification, classification_reason, confidence,
                distance_m, ascent_m, descent_m, moving_time_s, elapsed_time_s, summary_source,
                available_metrics_json, bounds_wgs84_json, point_count, segment_count, track_file,
                quality_flags_json, created_at_utc_ms, updated_at_utc_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                source_file_id=excluded.source_file_id,
                start_time_utc_ms=excluded.start_time_utc_ms,
                end_time_utc_ms=excluded.end_time_utc_ms,
                local_start_date=excluded.local_start_date,
                sport=excluded.sport, sub_sport=excluded.sub_sport,
                classification=excluded.classification,
                classification_reason=excluded.classification_reason,
                confidence=excluded.confidence,
                distance_m=excluded.distance_m, ascent_m=excluded.ascent_m, descent_m=excluded.descent_m,
                moving_time_s=excluded.moving_time_s, elapsed_time_s=excluded.elapsed_time_s,
                summary_source=excluded.summary_source,
                available_metrics_json=excluded.available_metrics_json,
                bounds_wgs84_json=excluded.bounds_wgs84_json,
                point_count=excluded.point_count, segment_count=excluded.segment_count,
                track_file=excluded.track_file, quality_flags_json=excluded.quality_flags_json,
                updated_at_utc_ms=excluded.updated_at_utc_ms""",
            (
                act["id"], source_file_id, act.get("startTimeUtcMs"), act.get("endTimeUtcMs"), act.get("localStartDate"),
                act.get("sport"), act.get("subSport"), act["classification"], act["classificationReason"],
                float(act.get("confidence", 1.0)),
                act.get("distanceM"), act.get("ascentM"), act.get("descentM"), act.get("movingTimeS"), act.get("elapsedTimeS"),
                act.get("summarySource", "session"),
                json.dumps(act.get("availableMetrics", []), ensure_ascii=False),
                json.dumps(bounds, ensure_ascii=False) if bounds is not None else None,
                int(act.get("pointCount", 0)), int(act.get("segmentCount", 0)),
                act.get("trackFile"), json.dumps(act.get("qualityFlags", []), ensure_ascii=False),
                now, now,
            ),
        )

    @staticmethod
    def insert_source_file_tx(conn, sf: dict[str, Any]) -> None:
        now = now_utc_ms()
        conn.execute(
            """INSERT INTO source_files(
                id, path, file_name, sha256, size_bytes, modified_at_utc_ms, status,
                parser_version, rule_version, created_at_utc_ms, updated_at_utc_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                path=excluded.path, file_name=excluded.file_name, sha256=excluded.sha256,
                size_bytes=excluded.size_bytes, modified_at_utc_ms=excluded.modified_at_utc_ms,
                status=excluded.status, parser_version=excluded.parser_version, rule_version=excluded.rule_version,
                updated_at_utc_ms=excluded.updated_at_utc_ms""",
            (
                sf["id"], sf["path"], sf["file_name"], sf["sha256"], sf["size_bytes"], sf["modified_at_utc_ms"],
                sf["status"], sf["parser_version"], sf["rule_version"], now, now,
            ),
        )

    def insert_diagnostics_tx(self, conn, diags: list[dict[str, Any]]) -> None:
        ts = now_utc_ms()
        for d in diags:
            conn.execute(
                """INSERT INTO parse_diagnostics(
                    source_file_id, activity_id, stage, severity, code, message, details_json, created_at_utc_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    d["sourceFileId"], d.get("activityId"), d["stage"], d["severity"],
                    d["code"], d["message"],
                    json.dumps(d.get("details", {}), ensure_ascii=False), ts,
                ),
            )

    def commit_source_activity_and_diagnostics(
        self,
        source_file_row: dict[str, Any],
        activity_row: Optional[dict[str, Any]],
        diagnostics: list[dict[str, Any]],
        cleanup_old_activity_id: Optional[str] = None,
    ) -> None:
        with self.db.transaction() as conn:
            # If same file path previously had a different content hash (file modified in place),
            # remove stale source_files/activities/diagnostics rows to preserve uniqueness and FK integrity.
            prev_same_path = conn.execute(
                "SELECT id FROM source_files WHERE path = ? AND id != ?",
                (source_file_row["path"], source_file_row["id"]),
            ).fetchall()
            for pr in prev_same_path:
                old_id = pr["id"]
                old_act_ids = [r["id"] for r in conn.execute("SELECT id FROM activities WHERE source_file_id = ?", (old_id,)).fetchall()]
                for aid in old_act_ids:
                    conn.execute("DELETE FROM parse_diagnostics WHERE activity_id = ?", (aid,))
                    conn.execute("DELETE FROM activities WHERE id = ?", (aid,))
                conn.execute("DELETE FROM parse_diagnostics WHERE source_file_id = ?", (old_id,))
                conn.execute("DELETE FROM source_files WHERE id = ?", (old_id,))

            self.insert_source_file_tx(conn, source_file_row)
            if cleanup_old_activity_id and (activity_row is None or cleanup_old_activity_id != activity_row["id"]):
                conn.execute("DELETE FROM parse_diagnostics WHERE activity_id = ?", (cleanup_old_activity_id,))
                conn.execute("DELETE FROM activities WHERE id = ?", (cleanup_old_activity_id,))
            if activity_row is not None:
                self.upsert_activity_tx(conn, activity_row, source_file_row["id"], source_file_row["file_name"])
            # Remove diagnostics tied to this source file and insert fresh set
            conn.execute("DELETE FROM parse_diagnostics WHERE source_file_id = ?", (source_file_row["id"],))
            self.insert_diagnostics_tx(conn, diagnostics)

    # ---------------- activity queries ----------------
    @staticmethod
    def _row_to_activity(row) -> dict[str, Any]:
        st = row["start_time_utc_ms"]
        et = row["end_time_utc_ms"]
        cross_day = False
        cross_month = False
        if st is not None and et is not None and row["local_start_date"]:
            from ..domain.policies import local_date_str
            end_local = local_date_str(et, "Asia/Shanghai")
            cross_day = end_local != row["local_start_date"]
            cross_month = end_local[:7] != row["local_start_date"][:7]
        return {
            "id": row["id"],
            "fileName": row["file_name"],
            "startTimeUtcMs": st,
            "endTimeUtcMs": et,
            "localStartDate": row["local_start_date"],
            "sport": row["sport"],
            "subSport": row["sub_sport"],
            "classification": row["classification"],
            "classificationReason": row["classification_reason"],
            "confidence": row["confidence"],
            "distanceM": row["distance_m"],
            "ascentM": row["ascent_m"],
            "descentM": row["descent_m"],
            "movingTimeS": row["moving_time_s"],
            "elapsedTimeS": row["elapsed_time_s"],
            "summarySource": row["summary_source"],
            "availableMetrics": json.loads(row["available_metrics_json"]),
            "boundsWgs84": json.loads(row["bounds_wgs84_json"]) if row["bounds_wgs84_json"] else None,
            "pointCount": row["point_count"],
            "segmentCount": row["segment_count"],
            "trackFile": row["track_file"],
            "qualityFlags": json.loads(row["quality_flags_json"]),
            "crossDay": cross_day,
            "crossMonth": cross_month,
        }

    def get_activity(self, activity_id: str) -> Optional[dict[str, Any]]:
        with self.db.reader() as conn:
            row = conn.execute(
                "SELECT a.*, s.file_name FROM activities a JOIN source_files s ON s.id = a.source_file_id WHERE a.id = ?",
                (activity_id,),
            ).fetchone()
        return self._row_to_activity(row) if row else None

    def list_activities(
        self,
        month: Optional[str] = None,
        classification: Optional[str] = None,
        quality: Optional[str] = None,
        page: int = 1,
        page_size: int = 100,
        sort_order: str = "asc",
    ) -> dict[str, Any]:
        where: list[str] = []
        params: list[Any] = []
        if month:
            where.append("substr(a.local_start_date, 1, 7) = ?")
            params.append(month)
        if classification and classification != "ALL":
            classes = [c.strip() for c in classification.split(",") if c.strip()]
            if len(classes) == 1:
                where.append("a.classification = ?")
                params.append(classes[0])
            elif classes:
                where.append(f"a.classification IN ({','.join('?' for _ in classes)})")
                params.extend(classes)
        if quality:
            if quality == "clean":
                where.append("a.quality_flags_json = '[]'")
            elif quality == "flagged":
                where.append("a.quality_flags_json != '[]'")
        wsql = (" WHERE " + " AND ".join(where)) if where else ""
        page = max(1, int(page))
        page_size = min(1000, max(1, int(page_size)))
        direction = "DESC" if sort_order.lower() == "desc" else "ASC"
        with self.db.reader() as conn:
            total = conn.execute(f"SELECT COUNT(*) AS c FROM activities a{wsql}", params).fetchone()["c"]
            rows = conn.execute(
                f"SELECT a.*, s.file_name FROM activities a JOIN source_files s ON s.id = a.source_file_id"
                f"{wsql} ORDER BY a.start_time_utc_ms {direction}, a.id ASC LIMIT ? OFFSET ?",
                params + [page_size, (page - 1) * page_size],
            ).fetchall()
        return {
            "items": [self._row_to_activity(r) for r in rows],
            "page": page,
            "pageSize": page_size,
            "total": int(total),
        }

    def list_activities_by_ids_or_filter(
        self,
        classification: str = "OUTDOOR_TRACK",
        months: Optional[list[str]] = None,
        ids: Optional[list[str]] = None,
    ) -> list[dict[str, Any]]:
        where: list[str] = []
        params: list[Any] = []
        if ids:
            where.append(f"a.id IN ({','.join('?' for _ in ids)})")
            params.extend(ids)
        else:
            if classification:
                where.append("a.classification = ?")
                params.append(classification)
            if months:
                where.append(f"substr(a.local_start_date, 1, 7) IN ({','.join('?' for _ in months)})")
                params.extend(months)
        wsql = (" WHERE " + " AND ".join(where)) if where else ""
        with self.db.reader() as conn:
            rows = conn.execute(
                f"SELECT a.*, s.file_name FROM activities a JOIN source_files s ON s.id = a.source_file_id"
                f"{wsql} ORDER BY a.start_time_utc_ms ASC, a.id ASC",
                params,
            ).fetchall()
        return [self._row_to_activity(r) for r in rows]

    def available_months(self) -> list[dict[str, Any]]:
        with self.db.reader() as conn:
            rows = conn.execute(
                """SELECT substr(local_start_date, 1, 7) AS month, COUNT(*) AS c
                   FROM activities WHERE classification = 'OUTDOOR_TRACK' AND local_start_date IS NOT NULL
                   GROUP BY month ORDER BY month ASC"""
            ).fetchall()
        return [{"month": r["month"], "activityCount": r["c"]} for r in rows]

    def classification_counts(self) -> dict[str, int]:
        with self.db.reader() as conn:
            rows = conn.execute("SELECT classification, COUNT(*) AS c FROM activities GROUP BY classification").fetchall()
        return {r["classification"]: r["c"] for r in rows}

    def list_diagnostics(
        self,
        activity_id: Optional[str] = None,
        source_file_id: Optional[str] = None,
        code: Optional[str] = None,
        severity: Optional[str] = None,
        limit: int = 200,
        offset: int = 0,
    ) -> dict[str, Any]:
        where: list[str] = []
        params: list[Any] = []
        if severity:
            where.append("severity = ?")
            params.append(severity)
        if activity_id:
            where.append("activity_id = ?")
            params.append(activity_id)
        if source_file_id:
            where.append("source_file_id = ?")
            params.append(source_file_id)
        if code:
            where.append("code = ?")
            params.append(code)
        wsql = (" WHERE " + " AND ".join(where)) if where else ""
        with self.db.reader() as conn:
            total = conn.execute(f"SELECT COUNT(*) AS c FROM parse_diagnostics{wsql}", params).fetchone()["c"]
            rows = conn.execute(
                f"SELECT d.*, s.file_name FROM parse_diagnostics d LEFT JOIN source_files s ON s.id = d.source_file_id"
                f"{wsql} ORDER BY d.id DESC LIMIT ? OFFSET ?",
                params + [min(2000, max(1, limit)), max(0, offset)],
            ).fetchall()
        items = [
            {
                "id": r["id"],
                "sourceFileId": r["source_file_id"],
                "activityId": r["activity_id"],
                "fileName": r["file_name"],
                "stage": r["stage"],
                "severity": r["severity"],
                "code": r["code"],
                "message": r["message"],
                "details": json.loads(r["details_json"]) if r["details_json"] else {},
                "createdAtUtcMs": r["created_at_utc_ms"],
            }
            for r in rows
        ]
        return {"items": items, "total": int(total)}

    # ---------------- export jobs (exact DDL columns) ----------------
    def create_export_job(self, job_id: str, kind: str, request: dict[str, Any], stage: str = "export") -> None:
        ts = now_utc_ms()
        with self.db.transaction() as conn:
            conn.execute(
                """INSERT INTO export_jobs(
                    id, kind, status, request_json, progress, output_file, error_code, error_message,
                    created_at_utc_ms, updated_at_utc_ms
                ) VALUES (?, ?, 'queued', ?, 0, NULL, NULL, NULL, ?, ?)""",
                (job_id, kind, json.dumps(request, ensure_ascii=False), ts, ts),
            )
        self._job_runtime[job_id] = {
            "stage": stage, "processed": 0, "total": 100, "cancelRequested": False,
            "createdAt": iso_now(), "manifest": {},
        }
        self._atomic_write_json(self._job_runtime_path, self._job_runtime)

    _EXPORT_JOB_COLUMNS = {
        "status": "status", "progress": "progress", "outputFile": "output_file",
        "output_file": "output_file", "errorCode": "error_code", "error_code": "error_code",
        "errorMessage": "error_message", "error_message": "error_message",
    }

    @classmethod
    def _export_job_set_clause(cls, fields: dict[str, Any]) -> tuple[str, list[Any]]:
        sets: list[str] = ["updated_at_utc_ms = ?"]
        vals: list[Any] = [now_utc_ms()]
        for k, v in fields.items():
            if k in cls._EXPORT_JOB_COLUMNS:
                sets.append(f"{cls._EXPORT_JOB_COLUMNS[k]} = ?")
                vals.append(v)
        return ", ".join(sets), vals

    def update_export_job(self, job_id: str, **fields: Any) -> None:
        sets, vals = self._export_job_set_clause(fields)
        with self.db.transaction() as conn:
            conn.execute(f"UPDATE export_jobs SET {sets} WHERE id = ?", vals + [job_id])

    def complete_export_job(self, job_id: str, **fields: Any) -> bool:
        """Finalize a job only when it has not already failed or been cancelled.

        Late artifact uploads (e.g. a browser finishing after the server-side timeout)
        must never resurrect a failed/cancelled job into ``completed``. Returns True
        when the row was updated.
        """
        sets, vals = self._export_job_set_clause(fields)
        with self.db.transaction() as conn:
            cur = conn.execute(
                f"UPDATE export_jobs SET {sets} WHERE id = ? AND status NOT IN ('failed', 'cancelled')",
                vals + [job_id],
            )
            return cur.rowcount > 0

    def update_export_job_if_status_in(
        self, job_id: str, statuses: tuple[str, ...], **fields: Any
    ) -> bool:
        """Conditionally update a job only while it is in one of ``statuses``.

        Used by the headless worker so a late timeout/error/cancel cannot overwrite a
        job that already completed or reached another terminal state. Returns True
        when the row was updated.
        """
        sets, vals = self._export_job_set_clause(fields)
        placeholders = ", ".join("?" for _ in statuses)
        with self.db.transaction() as conn:
            cur = conn.execute(
                f"UPDATE export_jobs SET {sets} WHERE id = ? AND status IN ({placeholders})",
                vals + [job_id, *statuses],
            )
            return cur.rowcount > 0

    def update_job_runtime(self, job_id: str, persist: bool = False, **rt: Any) -> None:
        entry = self._job_runtime.setdefault(job_id, {})
        entry.update(rt)
        if persist:
            self._atomic_write_json(self._job_runtime_path, self._job_runtime)

    def get_export_job(self, job_id: str) -> Optional[dict[str, Any]]:
        with self.db.reader() as conn:
            r = conn.execute("SELECT * FROM export_jobs WHERE id = ?", (job_id,)).fetchone()
        if r is None:
            return None
        rt = self._job_runtime.get(job_id, {})
        status = r["status"]
        progress = r["progress"]
        if status == "completed":
            progress = 1.0
        return {
            "jobId": r["id"],
            "kind": r["kind"],
            "status": status,
            "progress": round(float(progress if progress is not None else 0.0), 4),
            "stage": rt.get("stage", "export"),
            "processed": int(rt.get("processed", 0)),
            "total": int(rt.get("total", 100)),
            "errorCode": r["error_code"],
            "errorMessage": r["error_message"],
            "outputFile": f"/api/v1/exports/{r['output_file']}" if r["output_file"] else None,
        }

    def get_export_job_internal(self, job_id: str) -> Optional[dict[str, Any]]:
        with self.db.reader() as conn:
            r = conn.execute("SELECT * FROM export_jobs WHERE id = ?", (job_id,)).fetchone()
        if r is None:
            return None
        d = dict(r)
        d["request"] = json.loads(d["request_json"])
        d["runtime"] = self._job_runtime.get(job_id, {})
        return d

    def list_export_jobs(self, limit: int = 50) -> list[dict[str, Any]]:
        with self.db.reader() as conn:
            rows = conn.execute("SELECT id FROM export_jobs ORDER BY created_at_utc_ms DESC LIMIT ?", (limit,)).fetchall()
        out = []
        for r in rows:
            j = self.get_export_job(r["id"])
            if j:
                out.append(j)
        return out

    def find_recent_active_export_jobs(self, kind: str, max_age_ms: int) -> list[dict[str, Any]]:
        """Queued/running export jobs of ``kind`` created within ``max_age_ms`` of now.

        Used by ExportService to collapse duplicate submissions onto the existing active
        job. Terminal and older jobs are excluded so a finished/expired job never blocks a
        new export.
        """
        cutoff = now_utc_ms() - max(0, int(max_age_ms))
        with self.db.reader() as conn:
            rows = conn.execute(
                "SELECT id, request_json, created_at_utc_ms FROM export_jobs "
                "WHERE kind = ? AND status IN ('queued', 'running') AND created_at_utc_ms >= ? "
                "ORDER BY created_at_utc_ms ASC, id ASC",
                (kind, cutoff),
            ).fetchall()
        out: list[dict[str, Any]] = []
        for r in rows:
            try:
                request = json.loads(r["request_json"])
            except (TypeError, ValueError):
                request = {}
            out.append({
                "id": r["id"],
                "request": request if isinstance(request, dict) else {},
                "createdAtUtcMs": r["created_at_utc_ms"],
            })
        return out

    def clear_export_jobs(self, include_completed: bool = False) -> list[dict[str, Any]]:
        """Delete terminal export jobs and their runtime records in one transaction.

        Always clears ``failed`` and ``cancelled`` jobs; also clears ``completed`` jobs when
        ``include_completed`` is true. Active (queued/running) jobs are left untouched.
        Returns one entry per removed job (``id``, ``outputFile``, ``runtime`` snapshot taken
        before deletion) so the caller can remove the associated export files.
        """
        statuses = ["failed", "cancelled"]
        if include_completed:
            statuses.append("completed")
        placeholders = ", ".join("?" for _ in statuses)
        with self.db.transaction() as conn:
            rows = conn.execute(
                f"SELECT id, output_file FROM export_jobs WHERE status IN ({placeholders}) "
                "ORDER BY created_at_utc_ms ASC, id ASC",
                statuses,
            ).fetchall()
            ids = [r["id"] for r in rows]
            if ids:
                id_placeholders = ", ".join("?" for _ in ids)
                conn.execute(f"DELETE FROM export_jobs WHERE id IN ({id_placeholders})", ids)
        cleared: list[dict[str, Any]] = []
        for r in rows:
            runtime = self._job_runtime.pop(r["id"], {})
            cleared.append({
                "id": r["id"],
                "outputFile": r["output_file"],
                "runtime": dict(runtime) if isinstance(runtime, dict) else {},
            })
        if ids:
            self._atomic_write_json(self._job_runtime_path, self._job_runtime)
        return cleared

    def request_job_cancel(self, job_id: str) -> bool:
        entry = self._job_runtime.get(job_id)
        if entry is not None:
            entry["cancelRequested"] = True
            self._atomic_write_json(self._job_runtime_path, self._job_runtime)
        return True

    def is_job_cancel_requested(self, job_id: str) -> bool:
        return bool(self._job_runtime.get(job_id, {}).get("cancelRequested", False))
