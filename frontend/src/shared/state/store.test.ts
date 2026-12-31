// Unit tests for unified playback commands (spec 3.1/3.2).
import { beforeEach, describe, expect, it } from 'vitest';
import { computeYears, selectCanPlay, selectRenderState, useAppStore } from './store';
import { prepareAnnualSnapshot } from '../../domain/renderState';
import type { ActivityItem, TrackPointData, TrackResponse } from '../types/api';

const T0 = Date.UTC(2026, 2, 13, 0, 32, 0);

const id = (n: number) => n.toString(16).padStart(32, '0');

function point(ts: number, lon: number): TrackPointData {
  return {
    timestampUtcMs: ts,
    latitudeWgs84: 32,
    longitudeWgs84: lon,
    speedMps: 5,
    altitudeM: 10,
    heartRateBpm: 120,
    cadenceRpm: 80,
    powerW: null,
    temperatureC: 20,
    distanceM: null,
    cumulativeAscentM: null,
    qualityFlags: [],
  };
}

function mkAct(aid: string, start: number, date: string): ActivityItem {
  return {
    id: aid,
    fileName: `${date}-${aid.slice(0, 4)}.fit`,
    startTimeUtcMs: start,
    endTimeUtcMs: start + 3600000,
    localStartDate: date,
    classification: 'OUTDOOR_TRACK',
    distanceM: 1000,
    ascentM: 10,
    movingTimeS: 300,
    elapsedTimeS: 600,
    summarySource: 'session',
    availableMetrics: ['speed', 'heartRate'],
    pointCount: 3,
    segmentCount: 1,
    qualityFlags: [],
  };
}

function mkTrack(aid: string, start: number, lon: number): TrackResponse {
  return {
    formatVersion: 1,
    activityId: aid,
    coordinateReference: 'WGS84',
    laps: [],
    segments: [
      {
        segmentIndex: 0,
        points: [
          point(start, lon),
          point(start + 1000, lon + 0.001),
          point(start + 2000, lon + 0.002),
        ],
      },
    ],
  };
}

const A1 = id(1);
const A2 = id(2);

function fakeConfig(): any {
  return {
    timezone: 'Asia/Shanghai',
    mapTileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    mapTileAttribution: '© OpenStreetMap contributors',
    mapSourceCrs: 'WGS84',
    mapDisplayCrs: 'WGS84',
    map: {
      sourceType: 'vector',
      styleUrl: 'https://tiles.openfreemap.org/styles/positron',
      tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      attribution: '© OpenStreetMap contributors',
      sourceCrs: 'WGS84',
      displayCrs: 'WGS84',
      crsConversionEndpoint: null,
      maxZoom: 19,
      tileSize: 256,
      style: null,
    },
    playback: {
      defaultMode: 'compressed',
      interActivityGapMs: 1000,
      gapCompressionThresholdMs: 300000,
      speedOptions: [1, 4, 16, 64, 256],
    },
    track: { minimumValidPoints: 2, gapSplitSeconds: 30, jumpSpeedKmh: 180 },
    video: {
      width: 1920,
      height: 1080,
      fps: 30,
      defaultDurationMode: 'adaptive',
      durationOptions: [90],
      resolutionOptions: [[1920, 1080], [1280, 720]],
      ffmpegAvailable: false,
      ffmpegVersion: null,
      mp4Available: false,
    },
    availableMonths: [],
  };
}

function bundle(opts: { failedTrackIds?: string[] } = {}) {
  const tracks = { [A1]: mkTrack(A1, T0, 118), [A2]: mkTrack(A2, T0 + 3600000, 118.02) };
  const acts = [mkAct(A1, T0, '2026-03-13'), mkAct(A2, T0 + 3600000, '2026-04-14')];
  return {
    config: fakeConfig(),
    health: null,
    allActivities: acts,
    classificationCounts: { OUTDOOR_TRACK: 2, INDOOR: 3 },
    tracksById: tracks,
    failedTrackIds: opts.failedTrackIds || [],
    scanReport: null,
  };
}

function resetStore() {
  useAppStore.setState({
    config: null,
    health: null,
    allActivities: [],
    classificationCounts: {},
    tracksById: {},
    failedTrackIds: [],
    years: [],
    scanReport: null,
    loadingInitial: true,
    loadingTracks: false,
    trackProgress: { done: 0, total: 0 },
    loadError: null,
    isPlaying: false,
    cursorMs: 0,
    statsCursorMs: 0,
    speed: 1,
    scope: { year: 0, months: [] },
    selectedActivityId: null,
    scrubbing: false,
    wasPlayingBeforeScrub: false,
    snapshot: prepareAnnualSnapshot({ scope: { year: 0, months: [] }, activities: [], tracksById: {}, failedTrackIds: [] }),
    basemapStatus: 'loading',
    basemapMessage: null,
    crsError: null,
    overviewToken: 0,
  });
}

beforeEach(() => {
  resetStore();
  useAppStore.getState().applyLoadedData(bundle());
});

const st = () => useAppStore.getState();

describe('data loading and playability gates', () => {
  it('defaults to the maximum valid outdoor year and full-year scope', () => {
    expect(st().years).toEqual([2026]);
    expect(st().scope).toEqual({ year: 2026, months: [] });
    expect(st().loadingInitial).toBe(false);
    expect(st().snapshot.timeline.durationMs).toBeGreaterThan(0);
    expect(selectCanPlay(st())).toBe(true);
    expect(computeYears([mkAct(A1, T0, '2025-12-31'), mkAct(A2, T0, '2026-01-01'), mkAct(id(3), T0, '2026-02-01')])).toEqual([2025, 2026]);
  });

  it('disables playback while loading, when incomplete, or for empty scopes', () => {
    expect(selectCanPlay({ loadingInitial: true, loadingTracks: false, snapshot: st().snapshot })).toBe(false);
    expect(selectCanPlay({ loadingInitial: false, loadingTracks: true, snapshot: st().snapshot })).toBe(false);
    st().setScope({ year: 2026, months: ['2026-01'] });
    expect(st().snapshot.timeline.durationMs).toBe(0);
    expect(selectCanPlay(st())).toBe(false);
    st().play();
    expect(st().isPlaying).toBe(false);
    resetStore();
    useAppStore.getState().applyLoadedData(bundle({ failedTrackIds: [A2] }));
    expect(st().snapshot.incomplete).toBe(true);
    expect(selectCanPlay(st())).toBe(false);
    // A month without the failed activity is playable again.
    st().setScope({ year: 2026, months: ['2026-03'] });
    expect(st().snapshot.incomplete).toBe(false);
    expect(selectCanPlay(st())).toBe(true);
  });
});

describe('playback commands', () => {
  it('play advances by wall time * speed and pause stops it', () => {
    const base = performance.now();
    st().play();
    expect(st().isPlaying).toBe(true);
    st().advanceCursor(1000, base + 150);
    expect(st().cursorMs).toBeCloseTo(1000, 6);
    st().setSpeed(2);
    st().advanceCursor(500, base + 400);
    expect(st().cursorMs).toBeCloseTo(2000, 6);
    st().pause();
    expect(st().isPlaying).toBe(false);
    const frozen = st().cursorMs;
    st().advanceCursor(5000, base + 5000);
    expect(st().cursorMs).toBe(frozen);
    expect(st().statsCursorMs).toBeCloseTo(frozen, 6);
  });

  it('restart at the end plays from 0 and restart command starts immediately', () => {
    const duration = st().snapshot.timeline.durationMs;
    st().seek(duration);
    expect(st().cursorMs).toBe(duration);
    st().play();
    expect(st().cursorMs).toBe(0);
    expect(st().isPlaying).toBe(true);
    st().pause();
    st().seek(duration / 2);
    st().restart();
    expect(st().cursorMs).toBe(0);
    expect(st().isPlaying).toBe(true);
  });

  it('seek clamps to the range and pauses when seeking to the end', () => {
    const duration = st().snapshot.timeline.durationMs;
    st().play();
    st().seek(-100);
    expect(st().cursorMs).toBe(0);
    expect(st().isPlaying).toBe(true);
    st().seek(duration + 5000);
    expect(st().cursorMs).toBe(duration);
    expect(st().isPlaying).toBe(false);
    st().seek(duration / 2);
    expect(st().cursorMs).toBe(duration / 2);
    expect(st().statsCursorMs).toBe(duration / 2);
  });

  it('throttles stats cursor updates to 10 Hz while playing but syncs immediately on pause/seek', () => {
    const base = performance.now();
    st().play();
    // Crossing the first activity's start boundary syncs stats immediately (cursor 0 -> 500).
    st().advanceCursor(500, base + 50);
    expect(st().cursorMs).toBeCloseTo(500, 6);
    expect(st().statsCursorMs).toBeCloseTo(500, 6);
    // Within the same activity, stats are throttled to at most 10 Hz.
    st().advanceCursor(200, base + 70);
    expect(st().cursorMs).toBeCloseTo(700, 6);
    expect(st().statsCursorMs).toBeCloseTo(500, 6);
    st().advanceCursor(300, base + 160);
    expect(st().statsCursorMs).toBeCloseTo(1000, 6);
    st().advanceCursor(200, base + 180);
    expect(st().statsCursorMs).toBeCloseTo(1000, 6);
    st().pause();
    expect(st().statsCursorMs).toBeCloseTo(st().cursorMs, 6);
    st().seek(1234);
    expect(st().statsCursorMs).toBe(1234);
  });

  it('syncs stats immediately when playback crosses an activity end boundary', () => {
    const base = performance.now();
    const iv0 = st().snapshot.timeline.intervals[0];
    st().seek(iv0.endMs - 10);
    st().play();
    // The throttled stats cursor is at the seek position; first advance crosses the boundary.
    st().advanceCursor(50, base + 50);
    expect(st().cursorMs).toBeGreaterThanOrEqual(iv0.endMs);
    expect(st().statsCursorMs).toBeCloseTo(st().cursorMs, 6);
    expect(st().statsCursorMs).toBeGreaterThanOrEqual(iv0.endMs);
  });
});

describe('scope and drag commands', () => {
  it('month/year changes pause, reset the cursor and clear the activity localization', () => {
    st().play();
    st().seek(500);
    st().jumpToActivity(A2);
    expect(st().selectedActivityId).toBe(A2);
    expect(st().isPlaying).toBe(false);
    st().play();
    st().toggleMonth('2026-03');
    expect(st().scope).toEqual({ year: 2026, months: ['2026-03'] });
    expect(st().cursorMs).toBe(0);
    expect(st().isPlaying).toBe(false);
    expect(st().selectedActivityId).toBeNull();
    // Multiple non-contiguous months are allowed.
    st().toggleMonth('2026-04');
    expect(st().scope.months).toEqual(['2026-03', '2026-04']);
    // Clearing the last selected month is equivalent to clicking "全年".
    st().toggleMonth('2026-03');
    expect(st().scope.months).toEqual(['2026-04']);
    st().toggleMonth('2026-04');
    expect(st().scope.months).toEqual([]);
    // Year switch clears months.
    st().toggleMonth('2026-03');
    st().setYear(2025);
    expect(st().scope).toEqual({ year: 2025, months: [] });
    expect(st().snapshot.timeline.durationMs).toBe(0);
    st().setYear(2026);
    expect(st().scope).toEqual({ year: 2026, months: [] });
    expect(st().snapshot.timeline.durationMs).toBeGreaterThan(0);
  });

  it('jumpToActivity seeks to the activity start and pauses', () => {
    const iv2 = st().snapshot.timeline.intervals.find((i) => i.activityId === A2)!;
    st().play();
    st().seek(100);
    st().jumpToActivity(A2);
    expect(st().cursorMs).toBe(iv2.startMs);
    expect(st().isPlaying).toBe(false);
    expect(st().selectedActivityId).toBe(A2);
    st().jumpToActivity(A1);
    expect(st().cursorMs).toBe(0);
    expect(st().selectedActivityId).toBe(A1);
  });

  it('drag pauses and restores prior play state; cancelling a drag keeps it paused', () => {
    const duration = st().snapshot.timeline.durationMs;
    st().play();
    st().beginScrub();
    expect(st().scrubbing).toBe(true);
    expect(st().isPlaying).toBe(false);
    st().seek(600);
    expect(st().cursorMs).toBe(600);
    st().endScrub(false);
    expect(st().scrubbing).toBe(false);
    expect(st().isPlaying).toBe(true);
    expect(st().cursorMs).toBe(600);
    // Cancel: stays paused.
    st().beginScrub();
    st().seek(900);
    st().endScrub(true);
    expect(st().isPlaying).toBe(false);
    expect(st().cursorMs).toBe(900);
    // Dragging while paused stays paused after release.
    st().beginScrub();
    st().seek(300);
    st().endScrub(false);
    expect(st().isPlaying).toBe(false);
    // Dragging to the end while previously playing restarts from 0 on release.
    st().play();
    st().beginScrub();
    st().seek(duration);
    st().endScrub(false);
    expect(st().isPlaying).toBe(true);
    expect(st().cursorMs).toBe(0);
  });
});

describe('scene buffering and presentation/content mapping', () => {
  it('freezes effective cursor advance while buffering and does not catch up elapsed wall time', () => {
    const base = performance.now();
    st().play();
    st().advanceCursor(200, base + 50);
    const held = st().cursorMs;
    expect(held).toBeCloseTo(200, 6);
    st().setBuffering(true, 'preparing-map');
    expect(st().buffering).toBe(true);
    expect(st().bufferReason).toBe('preparing-map');
    // 3 seconds of wall time pass during preparation; cursor must not move.
    st().advanceCursor(3000, base + 3050);
    expect(st().cursorMs).toBeCloseTo(held, 6);
    expect(st().statsCursorMs).toBeCloseTo(held, 6);
    // Resume: only subsequent deltas count (no catch-up jump).
    st().setBuffering(false);
    expect(st().buffering).toBe(false);
    st().advanceCursor(100, base + 6500);
    expect(st().cursorMs).toBeCloseTo(held + 100, 6);
  });

  it('pausing during preparation clears buffering and the auto-resume intent', () => {
    st().play();
    st().setBuffering(true, 'preparing-map');
    st().pause();
    expect(st().isPlaying).toBe(false);
    expect(st().buffering).toBe(false);
    expect(st().bufferReason).toBeNull();
    const frozen = st().cursorMs;
    st().advanceCursor(500, performance.now() + 500);
    expect(st().cursorMs).toBe(frozen);
  });

  it('seek clears buffering and bumps seek sequence', () => {
    st().setBuffering(true, 'preparing-map');
    const seq = st().seekSeq;
    st().seek(500);
    expect(st().buffering).toBe(false);
    expect(st().seekSeq).toBe(seq + 1);
    expect(st().cursorMs).toBe(500);
  });

  it('selectRenderState maps presentation cursor to content cursor during activity lead-in', () => {
    const snap = st().snapshot;
    const iv1 = snap.timeline.intervals[1];
    const budget = iv1.endMs - iv1.startMs;
    const tau = Math.min(250, budget * 0.15);
    const presentation = iv1.startMs + tau / 2;
    const rs = selectRenderState(st(), presentation);
    expect(rs.presentationCursorMs).toBe(presentation);
    // Content has not entered B during the lead-in (no B visuals/metrics yet).
    expect(rs.cursorMs).toBeLessThanOrEqual(iv1.startMs);
    expect(rs.currentActivityId).not.toBe(iv1.activityId);
    const after = selectRenderState(st(), iv1.startMs + tau + 10);
    expect(after.presentationCursorMs).toBe(iv1.startMs + tau + 10);
    expect(after.cursorMs).toBeGreaterThan(iv1.startMs);
    // End of range maps to completed.
    const end = selectRenderState(st(), snap.timeline.durationMs);
    expect(end.timelineState).toBe('completed');
  });
});
