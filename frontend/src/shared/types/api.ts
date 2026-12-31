// Versioned API types matching section 15.8 (frontend consumes API only, never FIT or internal files directly)

export type ClassificationValue =
  | 'OUTDOOR_TRACK'
  | 'OUTDOOR_NO_TRACK'
  | 'INDOOR'
  | 'NON_CYCLING'
  | 'REVIEW_REQUIRED'
  | 'PARSE_ERROR';

export type PlaybackMode = 'compressed' | 'calendar' | 'per_activity';

export interface ActivityItem {
  id: string;
  fileName: string;
  startTimeUtcMs: number | null;
  endTimeUtcMs: number | null;
  localStartDate: string | null;
  classification: ClassificationValue | string;
  classificationReason?: string;
  sport?: string | null;
  subSport?: string | null;
  confidence?: number;
  distanceM: number | null;
  ascentM: number | null;
  descentM?: number | null;
  movingTimeS: number | null;
  elapsedTimeS?: number | null;
  summarySource?: 'session' | 'recomputed' | 'mixed';
  availableMetrics: string[];
  pointCount: number;
  segmentCount: number;
  qualityFlags?: string[];
  boundsWgs84?: { minLat: number; minLon: number; maxLat: number; maxLon: number } | null;
  crossMonth?: boolean;
}

export interface ActivityListResponse {
  items: ActivityItem[];
  page: number;
  pageSize: number;
  total: number;
}

export interface TrackPointData {
  timestampUtcMs: number;
  latitudeWgs84: number;
  longitudeWgs84: number;
  speedMps: number | null;
  altitudeM: number | null;
  heartRateBpm: number | null;
  cadenceRpm: number | null;
  powerW: number | null;
  temperatureC: number | null;
  distanceM: number | null;
  cumulativeAscentM: number | null;
  qualityFlags: string[];
  timestampLocal?: string;
}

export interface TrackSegmentData {
  segmentIndex: number;
  points: TrackPointData[];
  startTimeUtcMs?: number;
  endTimeUtcMs?: number;
  pointCount?: number;
  gapBeforeMs?: number;
  qualityFlags?: string[];
}

export interface TrackResponse {
  formatVersion: number;
  activityId: string;
  coordinateReference: string;
  segments: TrackSegmentData[];
  laps?: Array<Record<string, unknown>>;
}

/** Frozen /api/v1/stats response shape (section 15.8). */
export interface StatsResponse {
  scope: 'year' | 'month';
  distanceM: number;
  ascentM: number;
  activityCount: number;
  activeDayCount: number;
  movingTimeS: number;
  partialActivityId: string | null;
  summarySource: 'session' | 'recomputed' | 'mixed';
}

export interface JobInfo {
  jobId: string;
  kind: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  progress: number;
  stage: string;
  processed: number;
  total: number;
  errorCode: string | null;
  errorMessage: string | null;
  outputFile: string | null;
}

export interface AppConfig {
  timezone: string;
  mapTileUrl: string;
  mapTileAttribution: string;
  mapSourceCrs: string;
  mapDisplayCrs: string;
  map: {
    sourceType: 'vector' | 'raster' | string;
    styleUrl: string | null;
    tileUrl: string;
    attribution: string;
    sourceCrs: string;
    displayCrs: string;
    crsConversionEndpoint: string | null;
    maxZoom: number;
    tileSize: number;
    style: Record<string, any> | null;
  };
  playback: {
    defaultMode: PlaybackMode;
    interActivityGapMs: number;
    gapCompressionThresholdMs: number;
    speedOptions: Array<1 | 4 | 16 | 64 | 256>;
    annualSpeedOptions?: Array<0.5 | 1 | 2 | 4>;
  };
  track: {
    minimumValidPoints: number;
    gapSplitSeconds: number;
    jumpSpeedKmh: number;
  };
  video: {
    width: number;
    height: number;
    fps: number;
    defaultDurationMode: 'adaptive' | 'fixed' | string;
    durationOptions: number[];
    resolutionOptions: number[][];
    ffmpegAvailable: boolean;
    ffmpegVersion: string | null;
    mp4Available: boolean;
  };
  availableMonths: Array<{ month: string; activityCount: number }>;
}

export interface HealthResponse {
  status: string;
  schemaVersion: number;
  parserVersion: string;
  ruleVersion: string;
}
