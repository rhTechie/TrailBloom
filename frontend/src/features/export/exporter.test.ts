// Unit tests for export runner helpers shared by PNG / WebM / MP4 (new review spec 3.4/3.6).
// Full camera/overlay/encode integration is exercised by the real-browser E2E script; the pure
// scope and stats predicates are pinned here so a range mismatch cannot silently corrupt exports.
import { describe, expect, it } from 'vitest';
import type { ActivityItem } from '../../shared/types/api';
import { resolveExportScope, statsMatch } from './exporter';
import type { StatsBlock } from '../../domain/renderState';

function activity(
  id: string,
  date: string,
  classification: ActivityItem['classification'] = 'OUTDOOR_TRACK',
): ActivityItem {
  return {
    id,
    fileName: `${id}.fit`,
    startTimeUtcMs: Date.parse(`${date}T01:00:00Z`),
    endTimeUtcMs: Date.parse(`${date}T02:00:00Z`),
    localStartDate: date,
    classification,
    distanceM: 1000,
    ascentM: 10,
    movingTimeS: 300,
    availableMetrics: ['speed'],
    pointCount: 10,
    segmentCount: 1,
  };
}

const ACTIVITIES: ActivityItem[] = [
  activity('oct25', '2025-10-01'),
  activity('mar26', '2026-03-01'),
  activity('apr26', '2026-04-01'),
  activity('jun26', '2026-06-01'),
  activity('indoor-mar', '2026-03-02', 'INDOOR'),
];

describe('resolveExportScope', () => {
  it('sorts/deduplicates months and uses outdoor activities only', () => {
    const res = resolveExportScope(
      { months: ['2026-06', '2026-03', '2026-03'], year: 2026 },
      ACTIVITIES,
    );
    expect(res.year).toBe(2026);
    expect(res.months).toEqual(['2026-03', '2026-06']);
    expect(res.scopeActivities.map((a) => a.id)).toEqual(['mar26', 'jun26']);
  });

  it('infers the year from months when year is omitted and filters by year + months', () => {
    const res = resolveExportScope({ months: ['2025-10'] }, ACTIVITIES);
    expect(res.year).toBe(2025);
    expect(res.months).toEqual(['2025-10']);
    expect(res.scopeActivities.map((a) => a.id)).toEqual(['oct25']);
  });

  it('uses all outdoor activities of the selected year when months are empty', () => {
    const res = resolveExportScope({ year: 2026, months: [] }, ACTIVITIES);
    expect(res.months).toEqual([]);
    expect(res.scopeActivities.map((a) => a.id)).toEqual(['mar26', 'apr26', 'jun26']);
  });

  it('uses the latest outdoor year when no year or months are provided', () => {
    const res = resolveExportScope({}, ACTIVITIES);
    expect(res.year).toBe(2026);
    expect(res.scopeActivities.map((a) => a.id)).toEqual(['mar26', 'apr26', 'jun26']);
  });

  it('returns an empty scope for a year without outdoor tracks', () => {
    const res = resolveExportScope({ year: 2024, months: [] }, ACTIVITIES);
    expect(res.year).toBe(2024);
    expect(res.scopeActivities).toEqual([]);
  });
});

describe('statsMatch', () => {
  const block: StatsBlock = {
    activityCount: 3,
    activeDayCount: 2,
    distanceM: 12345.67,
    ascentM: 420,
    movingTimeS: 3600,
    summarySource: 'session',
    estimated: false,
    pendingMetrics: [],
  };

  it('compares counts exactly and float metrics with a 0.01 tolerance', () => {
    expect(statsMatch(block, { ...block, distanceM: 12345.679 })).toBe(true);
    expect(statsMatch(block, { ...block, distanceM: 12345.7 })).toBe(false);
    expect(statsMatch(block, { ...block, activityCount: 4 })).toBe(false);
    expect(statsMatch(block, { ...block, activeDayCount: 1 })).toBe(false);
    expect(statsMatch(block, { ...block, ascentM: 421 })).toBe(false);
    expect(statsMatch(block, { ...block, movingTimeS: 3601 })).toBe(false);
  });
});
