CREATE TABLE source_files (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  file_name TEXT NOT NULL,
  sha256 TEXT NOT NULL UNIQUE,
  size_bytes INTEGER NOT NULL,
  modified_at_utc_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  created_at_utc_ms INTEGER NOT NULL,
  updated_at_utc_ms INTEGER NOT NULL
);

CREATE TABLE activities (
  id TEXT PRIMARY KEY,
  source_file_id TEXT NOT NULL REFERENCES source_files(id),
  start_time_utc_ms INTEGER,
  end_time_utc_ms INTEGER,
  local_start_date TEXT,
  sport TEXT,
  sub_sport TEXT,
  classification TEXT NOT NULL,
  classification_reason TEXT NOT NULL,
  confidence REAL NOT NULL,
  distance_m REAL,
  ascent_m REAL,
  descent_m REAL,
  moving_time_s REAL,
  elapsed_time_s REAL,
  summary_source TEXT NOT NULL,
  available_metrics_json TEXT NOT NULL,
  bounds_wgs84_json TEXT,
  point_count INTEGER NOT NULL DEFAULT 0,
  segment_count INTEGER NOT NULL DEFAULT 0,
  track_file TEXT,
  quality_flags_json TEXT NOT NULL,
  created_at_utc_ms INTEGER NOT NULL,
  updated_at_utc_ms INTEGER NOT NULL
);

CREATE TABLE parse_diagnostics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_file_id TEXT NOT NULL REFERENCES source_files(id),
  activity_id TEXT REFERENCES activities(id),
  stage TEXT NOT NULL,
  severity TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  details_json TEXT,
  created_at_utc_ms INTEGER NOT NULL
);

CREATE TABLE export_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  request_json TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  output_file TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at_utc_ms INTEGER NOT NULL,
  updated_at_utc_ms INTEGER NOT NULL
);

CREATE INDEX idx_activities_local_start_date ON activities(local_start_date);
CREATE INDEX idx_activities_classification ON activities(classification);
CREATE INDEX idx_diagnostics_source_file ON parse_diagnostics(source_file_id);
