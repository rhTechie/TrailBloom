// Shared metric presentation tests (web + canvas parity, missing values omitted, zeros kept).
import { describe, expect, it } from 'vitest';
import type { ActivityItem, TrackPointData, TrackResponse } from '../../shared/types/api';
import { computeRenderState, prepareAnnualSnapshot } from '../../domain/renderState';
import {
  buildCurrentRidePresentation,
  buildTotalPresentation,
  metricValueText,
  totalHeadingFor,
} from './metricPresentation';

const START = Date.UTC(2026, 2, 13, 11, 45, 0);

function point(i: number, patch: Partial<TrackPointData> = {}): TrackPointData {
  return {
    timestampUtcMs: START + i * 5000,
    latitudeWgs84: 32.0 + i * 0.001,
    longitudeWgs84: 118.70 + i * 0.001,
    speedMps: 6,
    altitudeM: 42,
    heartRateBpm: 128,
    cadenceRpm: 0,
    powerW: null,
    temperatureC: 18,
    distanceM: null,
    cumulativeAscentM: null,
    qualityFlags: [],
    ...patch,
  };
}

function snapshotWith(points: TrackPointData[], activityPatch: Partial<ActivityItem> = {}, months: string[] = []) {
  const activity: ActivityItem = {
    id: 'a1',
    fileName: 'a1.fit',
    startTimeUtcMs: START,
    endTimeUtcMs: START + 3600_000,
    localStartDate: '2026-03-13',
    classification: 'OUTDOOR_TRACK',
    distanceM: 5000,
    ascentM: 50,
    movingTimeS: 1200,
    summarySource: 'session',
    availableMetrics: ['speed', 'altitude', 'heartRate', 'cadence', 'power', 'temperature'],
    pointCount: points.length,
    segmentCount: 1,
    ...activityPatch,
  };
  const track: TrackResponse = {
    formatVersion: 1,
    activityId: 'a1',
    coordinateReference: 'WGS84',
    segments: [{ segmentIndex: 0, points }],
  };
  let snap = prepareAnnualSnapshot({
    scope: { year: 2026, months },
    activities: [activity],
    tracksById: { a1: track },
  });
  return {
    snap,
    at(cursorMs: number) {
      return computeRenderState({ cursorMs, speed: 1, isPlaying: false, selectedActivityId: null }, snap);
    },
  };
}

describe('metricPresentation', () => {
  it('omits missing values with label+unit but keeps real zeros', () => {
    const points: TrackPointData[] = [];
    for (let i = 0; i < 4; i++) {
      points.push(
        point(i, {
          heartRateBpm: i === 1 ? null : 128,
          powerW: null,
          cadenceRpm: 0,
          altitudeM: i === 1 ? null : 42,
          temperatureC: 0,
        }),
      );
    }
    const { snap, at } = snapshotWith(points, { availableMetrics: ['speed', 'altitude', 'heartRate', 'cadence', 'power', 'temperature'] });
    const iv = snap.timeline.intervals[0];
    // Publish includes ascent null? current partial pending -> omitted.
    const rs = at(iv.startMs + iv.pointOffsetsMs[1] + 0.001);
    const pres = buildCurrentRidePresentation(rs, { timezone: 'Asia/Shanghai' });
    expect(pres.visible).toBe(true);
    expect(pres.dateText).toBe('2026-03-13 19:45');
    const keys = pres.items.map((it) => it.key);
    expect(keys).toContain('distanceM');
    expect(keys).toContain('movingTimeS');
    // Missing heart rate and altitude in this point frame are omitted entirely.
    expect(keys).not.toContain('heartRate');
    expect(keys).not.toContain('altitude');
    expect(keys).not.toContain('power');
    // Real zero values stay.
    expect(pres.items.find((i) => i.key === 'cadence')).toMatchObject({ label: '踏频', value: '0', unit: 'rpm' });
    expect(pres.items.find((i) => i.key === 'temperature')).toMatchObject({ value: '0', unit: '°C' });
    // Labels of missing items are gone too.
    expect(pres.items.some((i) => i.label === '心率' || i.label === '海拔' || i.label === '功率')).toBe(false);
    const combined = pres.items.map(metricValueText).join(' | ');
    expect(combined).not.toMatch(/—|--|估算|暂缺/);
    // Internal metadata is still present on the RenderState.
    expect(rs.currentPartial.pendingMetrics.length).toBeGreaterThan(0);
  });

  it('returns no current card in completed state and plain headings without estimate wording', () => {
    const { snap, at } = snapshotWith([point(0), point(1), point(2)]);
    const end = at(snap.timeline.durationMs);
    const pres = buildCurrentRidePresentation(end);
    expect(pres.visible).toBe(false);
    expect(pres.items).toEqual([]);
    expect(pres.dateText).toBe('');
    expect(totalHeadingFor(end)).toBe('全年总计');
    const filtered = snapshotWith([point(0), point(1), point(2)], {}, ['2026-03']);
    const filteredEnd = filtered.at(filtered.snap.timeline.durationMs);
    expect(totalHeadingFor(filteredEnd)).toBe('所选范围总计');
    const mid = filtered.at(filtered.snap.timeline.intervals[0].startMs + 100);
    expect(totalHeadingFor(mid)).toBe('累计总计');
    const block = mid.stats.cursor;
    const total = buildTotalPresentation({ ...block, estimated: true, pendingMetrics: ['ascentM'] }, '累计总计');
    expect(total.heading).toBe('累计总计');
    expect(JSON.stringify(total)).not.toMatch(/估算|暂缺/);
  });

  it('buildTotalPresentation omits null values instead of rendering dashes', () => {
    const total = buildTotalPresentation(
      {
        activityCount: 2,
        activeDayCount: 1,
        distanceM: null,
        ascentM: 0,
        movingTimeS: null,
        summarySource: 'session',
        estimated: false,
        pendingMetrics: [],
      },
      '全年总计',
    );
    expect(total.distance).toBeNull();
    expect(total.ascent).toMatchObject({ value: '0', unit: 'm' });
    expect(total.moving).toBeNull();
    const labels = total.items.map((i) => i.label);
    expect(labels).not.toContain('里程');
    expect(labels).not.toContain('移动时间');
    expect(labels).toContain('爬升');
    expect(JSON.stringify(total)).not.toContain('—');
  });
});
