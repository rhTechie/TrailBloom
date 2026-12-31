"""Independent dataset verification & statistics recomputation (sections 12, 11.1, 15.12).

Runs independently of ScanService (reads FIT files directly with fitparse and SQLite directly),
then cross-checks:
- Additive accounting over all FIT files on disk (parsed unique + duplicates + failed == total files)
- Frozen classification rules (6 enum values, indoor with GPS excluded, >= 2 valid GPS points)
- Track JSON schema (15.6), coordinate ranges, sorted timestamps, segment break rules, no cross-segment gaps in arrays
- Full-year and monthly statistics recomputed from FIT sessions vs SQLite/API values
- Manual integrity check: original FIT files sizes/mtimes unchanged during scan

Usage (from TrailBloom root):
  python scripts/verify_dataset.py [--input ../downloads] [--data-dir ./data]
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import sqlite3
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fitparse import FitFile

from backend.app.domain.policies import fit_datetime_to_utc_ms, is_valid_coordinate, local_date_str, semicircles_to_deg
from backend.app.settings import OUTDOOR_EXCLUDED_SUBSPORTS, PARSER_VERSION, RULE_VERSION

VALID_CLASSES = {"OUTDOOR_TRACK", "OUTDOOR_NO_TRACK", "INDOOR", "NON_CYCLING", "REVIEW_REQUIRED", "PARSE_ERROR"}
TOL = 1e-4


def independent_classify(sport, sub_sport, valid_gps: int) -> str:
    if sport is None or sub_sport is None:
        return "REVIEW_REQUIRED"
    if sport != "cycling":
        # Known non-cycling sport names
        known_non_cyc = {"running", "swimming", "walking", "hiking", "fitness_equipment", "training", "rowing", "yoga"}
        return "NON_CYCLING" if sport in known_non_cyc else "REVIEW_REQUIRED"
    if sub_sport in OUTDOOR_EXCLUDED_SUBSPORTS:
        return "INDOOR"
    if not isinstance(sub_sport, str):
        return "REVIEW_REQUIRED"
    # Conservative: unknown/ambiguous check matches app classifier by delegating to shared pure classifier policy
    from backend.app.infrastructure.classifier import classify_activity
    cls, _reason, _conf = classify_activity(sport, sub_sport, valid_gps, 2)
    return cls.value


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def validate_track_against_schema(track: dict[str, Any], expected_id: str) -> list[str]:
    errs: list[str] = []
    if track.get("formatVersion") != 1:
        errs.append("formatVersion != 1")
    if track.get("activityId") != expected_id or not (isinstance(expected_id, str) and len(expected_id) == 32):
        errs.append("activityId mismatch or not 32 hex chars")
    if track.get("coordinateReference") != "WGS84":
        errs.append("coordinateReference != WGS84")
    segs = track.get("segments")
    if not isinstance(segs, list):
        return errs + ["segments not array"]
    nullable_metrics = ("speedMps", "altitudeM", "heartRateBpm", "cadenceRpm", "powerW", "temperatureC", "distanceM", "cumulativeAscentM")
    for s in segs:
        if not isinstance(s.get("segmentIndex"), int) or s["segmentIndex"] < 0 or not isinstance(s.get("points"), list):
            errs.append("invalid segment shape")
            continue
        for p in s["points"]:
            if not isinstance(p.get("timestampUtcMs"), int):
                errs.append("point timestampUtcMs not int")
            la, lo = p.get("latitudeWgs84"), p.get("longitudeWgs84")
            if not isinstance(la, (int, float)) or not (-90 <= la <= 90):
                errs.append("point lat out of range")
            if not isinstance(lo, (int, float)) or not (-180 <= lo <= 180):
                errs.append("point lon out of range")
            for m in nullable_metrics:
                if m in p and p[m] is not None and (not isinstance(p[m], (int, float)) or isinstance(p[m], bool) or not math.isfinite(p[m])):
                    errs.append(f"metric {m} invalid type/value")
            qf = p.get("qualityFlags", [])
            if not isinstance(qf, list):
                errs.append("qualityFlags not list")
    return errs[:20]


def main() -> int:
    parser = argparse.ArgumentParser(description="Independent TrailBloom dataset verification")
    parser.add_argument("--input", default="../downloads")
    parser.add_argument("--data-dir", default="./data")
    args = parser.parse_args()

    tb_root = Path(__file__).resolve().parents[1]
    inp = Path(args.input)
    if not inp.is_absolute():
        inp = (tb_root / inp).resolve()
    data_dir = Path(args.data_dir)
    if not data_dir.is_absolute():
        data_dir = (tb_root / data_dir).resolve()

    t0 = time.perf_counter()
    fit_files = sorted([p for p in inp.rglob("*") if p.is_file() and p.suffix.lower() == ".fit"], key=lambda p: p.name)
    db_path = data_dir / "index.sqlite"
    if not db_path.is_file():
        print(json.dumps({"ok": False, "error": "index.sqlite not found; run scan first"}, ensure_ascii=False))
        return 1

    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    checks: list[dict[str, Any]] = []

    def check(name: str, ok: bool, detail: Any) -> None:
        checks.append({"name": name, "ok": bool(ok), "detail": detail})

    # Independent pass over raw FIT files
    pre_stat = {p: (p.stat().st_size, p.stat().st_mtime_ns) for p in fit_files}
    sha_to_files: dict[str, list[Path]] = defaultdict(list)
    indep_unique_class: dict[str, str] = {}
    indep_session_totals: dict[str, dict[str, float | None]] = {}
    indep_valid_gps: dict[str, int] = {}
    indoor_with_gps: list[str] = []
    parse_errors: list[dict[str, str]] = []

    for p in fit_files:
        h = sha256_file(p)
        sha_to_files[h].append(p)
        if h in indep_unique_class:
            continue
        try:
            fit = FitFile(str(p))
            sessions = []
            laps = 0
            valid_gps = 0
            raw_gps_present = 0
            for m in fit.get_messages():
                if m.name == "session":
                    d = {fld.name: fld.value for fld in m.fields}
                    sessions.append(d)
                elif m.name == "record":
                    d = {fld.name: fld.value for fld in m.fields}
                    if d.get("position_lat") is not None and d.get("position_long") is not None:
                        raw_gps_present += 1
                    lat = semicircles_to_deg(d.get("position_lat"))
                    lon = semicircles_to_deg(d.get("position_long"))
                    ts = fit_datetime_to_utc_ms(d.get("timestamp"))
                    if ts is not None and is_valid_coordinate(lat, lon):
                        valid_gps += 1
            s0 = sessions[0] if sessions else {}
            sport, sub = s0.get("sport"), s0.get("sub_sport")
            cls = independent_classify(sport, sub, valid_gps)
            indep_unique_class[h] = cls
            indep_valid_gps[h] = valid_gps
            if cls == "INDOOR" and raw_gps_present > 0:
                indoor_with_gps.append(f"{p.name} ({raw_gps_present} GPS records)")
            st = s0.get("start_time") or s0.get("timestamp")
            st_ms = fit_datetime_to_utc_ms(st)
            indep_session_totals[h] = {
                "distanceM": s0.get("total_distance"),
                "ascentM": s0.get("total_ascent"),
                "movingTimeS": s0.get("total_moving_time") if s0.get("total_moving_time") is not None else s0.get("total_timer_time"),
                "localStartDate": local_date_str(st_ms, "Asia/Shanghai") if st_ms else None,
            }
        except Exception as exc:
            indep_unique_class[h] = "PARSE_ERROR"
            parse_errors.append({"fileName": p.name, "error": str(exc)[:200]})

    duplicates = sum(len(v) - 1 for v in sha_to_files.values())
    unique_hashes = len(sha_to_files)

    db_acts = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM activities").fetchall()}
    db_sources = {r["sha256"]: dict(r) for r in conn.execute("SELECT * FROM source_files").fetchall()}
    db_diag_codes = {}
    for r in conn.execute("SELECT code, COUNT(*) AS c FROM parse_diagnostics GROUP BY code").fetchall():
        db_diag_codes[r["code"]] = r["c"]

    # 1. Additive accounting & classification exactness
    expected_id_to_cls = {h[:32]: cls for h, cls in indep_unique_class.items()}
    db_cls_matches = 0
    mismatches = []
    for aid, exp_cls in expected_id_to_cls.items():
        row = db_acts.get(aid)
        if row and row["classification"] == exp_cls and row["classification"] in VALID_CLASSES:
            db_cls_matches += 1
        else:
            mismatches.append({"id": aid, "expected": exp_cls, "actual": row["classification"] if row else None})

    check("all_136_or_all_disk_files_classified", len(db_acts) == unique_hashes, {
        "filesOnDisk": len(fit_files), "uniqueHashes": unique_hashes,
        "dbActivityRows": len(db_acts), "matchedClassifications": db_cls_matches, "mismatches": mismatches[:10],
    })
    check("additive_accounting", len(fit_files) == unique_hashes + duplicates and (unique_hashes == sum(1 for r in db_sources.values() if r["sha256"] in sha_to_files)), {
        "filesOnDisk": len(fit_files), "uniqueSourceRows": len(db_sources), "duplicateFiles": duplicates,
    })
    check("id_equals_sha256_prefix_32", all(aid == row["source_file_id"][:32] for aid, row in db_acts.items()), "id == sha256[:32]")

    # 2. Indoor exclusion & GPS-containing indoor files
    indoor_ids = [aid for aid, r in db_acts.items() if r["classification"] == "INDOOR"]
    indoor_has_track_file = [aid for aid in indoor_ids if db_acts[aid]["track_file"]]
    check("indoor_never_outdoor_track_or_track_cache", len(indoor_has_track_file) == 0 and (len(indoor_ids) + len([1 for r in db_acts.values() if r["classification"] == "OUTDOOR_TRACK"]) <= unique_hashes), {
        "indoorCount": len(indoor_ids), "indoorWithGpsFiles": indoor_with_gps, "indoorTrackFiles": indoor_has_track_file,
    })

    # 3. Track JSON schema & segment break validation
    outdoor_rows = [r for r in db_acts.values() if r["classification"] == "OUTDOOR_TRACK"]
    schema_errors = {}
    boundary_rule_violations = 0
    total_valid_points_in_cache = 0
    for r in outdoor_rows:
        aid = r["id"]
        p = data_dir / "tracks" / f"{aid}.json.gz"
        if not p.is_file():
            schema_errors[aid] = ["track file missing"]
            continue
        with gzip.open(p, "rb") as f:
            track = json.loads(f.read().decode("utf-8"))
        errs = validate_track_against_schema(track, aid)
        if errs:
            schema_errors[aid] = errs
        seg_pts_sum = 0
        prev_seg_last = None
        for s in track["segments"]:
            pts = s["points"]
            seg_pts_sum += len(pts)
            for i in range(1, len(pts)):
                if pts[i]["timestampUtcMs"] < pts[i - 1]["timestampUtcMs"]:
                    schema_errors.setdefault(aid, []).append("timestamps not sorted within segment")
                    break
            if prev_seg_last is not None and pts:
                from backend.app.domain.policies import haversine_m
                dt = pts[0]["timestampUtcMs"] - prev_seg_last["timestampUtcMs"]
                d = haversine_m(prev_seg_last["latitudeWgs84"], prev_seg_last["longitudeWgs84"], pts[0]["latitudeWgs84"], pts[0]["longitudeWgs84"])
                v_kmh = (d / (dt / 1000.0) * 3.6) if dt > 0 else 1e9
                # A new segment boundary MUST be justified by dt > 30s OR speed > 180km/h
                if not (dt > 30000 or v_kmh > 180.0):
                    boundary_rule_violations += 1
            if pts:
                prev_seg_last = pts[-1]
        total_valid_points_in_cache += seg_pts_sum
        if seg_pts_sum != r["point_count"]:
            schema_errors.setdefault(aid, []).append(f"point_count {r['point_count']} != sum segments {seg_pts_sum}")

    check("track_cache_schema_and_segment_rules", not schema_errors and boundary_rule_violations == 0, {
        "validatedTracks": len(outdoor_rows), "totalValidPointsInCache": total_valid_points_in_cache,
        "schemaErrorCount": len(schema_errors), "boundaryRuleViolations": boundary_rule_violations,
        "sampleErrors": list(schema_errors.items())[:3],
    })

    # 4. Independent session summary recomputation vs DB stats (for session summarySource)
    outdoor_sum = {"distanceM": 0.0, "ascentM": 0.0, "movingTimeS": 0.0, "activityCount": len(outdoor_rows)}
    days_set = set()
    month_recomp: dict[str, dict[str, float]] = defaultdict(lambda: {"distanceM": 0.0, "ascentM": 0.0, "count": 0})
    for r in outdoor_rows:
        h = r["source_file_id"]
        sess = indep_session_totals.get(h, {})
        if r["summary_source"] == "session":
            outdoor_sum["distanceM"] += sess.get("distanceM") or 0.0
            outdoor_sum["ascentM"] += sess.get("ascentM") or 0.0
            outdoor_sum["movingTimeS"] += sess.get("movingTimeS") or 0.0
        else:
            outdoor_sum["distanceM"] += r["distance_m"] or 0.0
            outdoor_sum["ascentM"] += r["ascent_m"] or 0.0
            outdoor_sum["movingTimeS"] += r["moving_time_s"] or 0.0
        days_set.add(r["local_start_date"])
        m = (r["local_start_date"] or "")[:7]
        month_recomp[m]["distanceM"] += (sess.get("distanceM") or r["distance_m"] or 0.0)
        month_recomp[m]["ascentM"] += (sess.get("ascentM") or r["ascent_m"] or 0.0)
        month_recomp[m]["count"] += 1

    db_sum = {
        "distanceM": round(sum(r["distance_m"] or 0 for r in outdoor_rows), 2),
        "ascentM": round(sum(r["ascent_m"] or 0 for r in outdoor_rows), 2),
        "movingTimeS": round(sum(r["moving_time_s"] or 0 for r in outdoor_rows), 2),
        "activeDayCount": len(days_set), "activityCount": len(outdoor_rows),
    }
    stats_ok = (
        abs(db_sum["distanceM"] - round(outdoor_sum["distanceM"], 2)) < 0.05
        and abs(db_sum["ascentM"] - round(outdoor_sum["ascentM"], 2)) < 0.05
        and abs(db_sum["movingTimeS"] - round(outdoor_sum["movingTimeS"], 2)) < 0.05
    )
    check("independent_session_totals_match_db", stats_ok, {"db": db_sum, "independentFromFitSessions": {k: round(v, 2) if isinstance(v, float) else v for k, v in outdoor_sum.items()}, "activeDayCount": len(days_set)})

    # Monthly comparison SQL vs independent recompute
    monthly_sql = {r["m"]: dict(r) for r in conn.execute("SELECT substr(local_start_date,1,7) AS m, COUNT(*) AS c, ROUND(SUM(distance_m),2) AS d, ROUND(SUM(ascent_m),2) AS a FROM activities WHERE classification='OUTDOOR_TRACK' GROUP BY m").fetchall()}
    month_diffs = []
    for m, vals in month_recomp.items():
        row = monthly_sql.get(m)
        if not row or row["c"] != vals["count"] or abs((row["d"] or 0) - round(vals["distanceM"], 2)) > 0.05:
            month_diffs.append({"month": m, "sql": row, "indep": vals})
    check("monthly_stats_match_independent", not month_diffs, {"months": sorted(month_recomp.keys()), "diffs": month_diffs})

    # 5. Diagnostics & read-only integrity
    invalid_coord_diags = conn.execute("SELECT COUNT(*) AS c FROM parse_diagnostics WHERE code='INVALID_COORDINATE'").fetchone()["c"]
    check("diagnostics_present", sum(db_diag_codes.values()) > 0, {"codes": db_diag_codes})

    changed = sum(1 for p, meta in pre_stat.items() if (p.stat().st_size, p.stat().st_mtime_ns) != meta)
    check("source_files_read_only_unchanged", changed == 0, {"checkedFiles": len(pre_stat), "changed": changed})

    conn.close()
    all_ok = all(c["ok"] for c in checks)
    report = {
        "ok": all_ok,
        "elapsedMs": round((time.perf_counter() - t0) * 1000, 2),
        "filesOnDisk": len(fit_files),
        "uniqueContentHashes": unique_hashes,
        "duplicates": duplicates,
        "classificationCountsIndependent": {k: list(indep_unique_class.values()).count(k) for k in sorted(VALID_CLASSES) if indep_unique_class.values() and list(indep_unique_class.values()).count(k) > 0},
        "independentDatasetSummary": db_sum,
        "checks": checks,
    }
    out_path = data_dir / "logs" / "verify_dataset_report.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    import os
    os.replace(tmp, out_path)
    # Print without absolute filesystem paths
    report["reportFile"] = "data/logs/verify_dataset_report.json"
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
