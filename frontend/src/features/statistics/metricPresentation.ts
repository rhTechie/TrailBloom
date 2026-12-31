// Shared metric presentation rules for the workbench (StatsPanel) and export Canvas overlay.
// Keeps every internal numeric value / estimate / pending metadata untouched and only decides
// which items are displayable: a value is shown only when it is a real finite number (zero is
// valid). Missing items are omitted together with their label and unit.
import type { CurrentPointInfo, CurrentPartialStats, RenderState, StatsBlock } from '../../domain/renderState';
import {
  fmtDuration,
  fmtLocalDateTimeMinuteCn,
  fmtScopeLabel,
} from '../../domain/format';

export interface MetricDisplayItem {
  key: string;
  label: string;
  value: string;
  unit?: string;
}

export function isFiniteMetric(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function metricValueText(item: MetricDisplayItem): string {
  return item.unit ? `${item.value} ${item.unit}` : item.value;
}

function kmItem(key: string, label: string, meters: number): MetricDisplayItem {
  return { key, label, value: (meters / 1000).toFixed(2), unit: 'km' };
}

function intItem(key: string, label: string, value: number, unit: string): MetricDisplayItem {
  return { key, label, value: String(Math.round(value)), unit };
}

function durationItem(key: string, label: string, seconds: number): MetricDisplayItem {
  return { key, label, value: fmtDuration(seconds) };
}

export interface CurrentRidePresentation {
  /** True when the current ride card has at least one displayable item/date. */
  visible: boolean;
  active: boolean;
  /** Current activity date line (minute precision, configured timezone). */
  dateText: string;
  /** Distance / ascent / moving time items that are displayable. */
  primaryItems: MetricDisplayItem[];
  /** Instantaneous metric items that are displayable for the current point. */
  instantItems: MetricDisplayItem[];
  /** All displayable items in drawing order. */
  items: MetricDisplayItem[];
}

/**
 * Build the displayable "当前骑行" items. A completed/empty timeline has no current card at all
 * (no placeholder text such as "已到范围末尾"). Missing values are omitted entirely; real zeros
 * are kept.
 */
export function buildCurrentRidePresentation(
  rs: RenderState,
  opts: { timezone?: string } = {},
): CurrentRidePresentation {
  const timezone = opts.timezone || 'Asia/Shanghai';
  const empty: CurrentRidePresentation = {
    visible: false,
    active: false,
    dateText: '',
    primaryItems: [],
    instantItems: [],
    items: [],
  };
  if (rs.empty || rs.timelineState !== 'in_activity') return empty;
  const current = rs.currentActivity;
  if (!current) return empty;

  const partial: CurrentPartialStats = rs.currentPartial;
  const point: CurrentPointInfo | null = rs.currentPoint;
  const active = !!point;
  const primaryItems: MetricDisplayItem[] = [];
  if (isFiniteMetric(partial.distanceM)) {
    primaryItems.push(kmItem('distanceM', '当前里程', partial.distanceM));
  }
  if (isFiniteMetric(partial.ascentM)) {
    primaryItems.push(intItem('ascentM', '当前爬升', partial.ascentM, 'm'));
  }
  if (isFiniteMetric(partial.movingTimeS)) {
    primaryItems.push(durationItem('movingTimeS', '移动时间', partial.movingTimeS));
  }

  const instantItems: MetricDisplayItem[] = [];
  if (active && point) {
    if (isFiniteMetric(point.speedMps)) {
      instantItems.push({
        key: 'speed',
        label: '速度',
        value: (point.speedMps * 3.6).toFixed(1),
        unit: 'km/h',
      });
    }
    if (isFiniteMetric(point.altitudeM)) {
      instantItems.push({ key: 'altitude', label: '海拔', value: point.altitudeM.toFixed(1), unit: 'm' });
    }
    if (isFiniteMetric(point.heartRateBpm)) {
      instantItems.push(intItem('heartRate', '心率', point.heartRateBpm, 'bpm'));
    }
    if (isFiniteMetric(point.cadenceRpm)) {
      instantItems.push(intItem('cadence', '踏频', point.cadenceRpm, 'rpm'));
    }
    if (isFiniteMetric(point.powerW)) {
      instantItems.push(intItem('power', '功率', point.powerW, 'W'));
    }
    if (isFiniteMetric(point.temperatureC)) {
      instantItems.push(intItem('temperature', '温度', point.temperatureC, '°C'));
    }
  }

  const timestamp = point?.timestampUtcMs ?? current.startTimeUtcMs ?? null;
  const dateText = isFiniteMetric(timestamp) ? fmtLocalDateTimeMinuteCn(timestamp, timezone) : '';
  const items = [...primaryItems, ...instantItems];
  const visible = !!dateText || items.length > 0;
  return { visible, active, dateText, primaryItems, instantItems, items };
}

export interface TotalPresentation {
  heading: string;
  items: MetricDisplayItem[];
  distance: MetricDisplayItem | null;
  ascent: MetricDisplayItem | null;
  count: MetricDisplayItem;
  days: MetricDisplayItem;
  moving: MetricDisplayItem | null;
}

export function totalHeadingFor(
  rs: Pick<RenderState, 'scope' | 'timelineState'>,
): string {
  if (rs.timelineState === 'completed') {
    return rs.scope.months.length > 0 ? '所选范围总计' : '全年总计';
  }
  return '累计总计';
}

/** Shared cumulative block builder (workbench year/scope totals and export "累计总计"). */
export function buildTotalPresentation(block: StatsBlock, heading: string): TotalPresentation {
  const distance = isFiniteMetric(block.distanceM)
    ? kmItem('distanceM', '里程', block.distanceM)
    : null;
  const ascent = isFiniteMetric(block.ascentM)
    ? intItem('ascentM', '爬升', block.ascentM, 'm')
    : null;
  const count = intItem('activityCount', '骑行次数', block.activityCount, '次骑行');
  const days = intItem('activeDayCount', '活跃日', block.activeDayCount, '个活跃日');
  const moving = isFiniteMetric(block.movingTimeS)
    ? durationItem('movingTimeS', '移动时间', block.movingTimeS)
    : null;
  const items: MetricDisplayItem[] = [];
  if (distance) items.push(distance);
  if (ascent) items.push(ascent);
  items.push(count, days);
  if (moving) items.push(moving);
  return { heading, items, distance, ascent, count, days, moving };
}

/** Header subtitle consistent with the selected scope. */
export function scopeSubtitle(rs: Pick<RenderState, 'scope'>): string {
  return fmtScopeLabel(rs.scope);
}
