// Pure timeline compilation & cursor binary search — exact mirror of backend section 15.10
import type { ActivityItem, PlaybackMode } from '../shared/types/api';

export interface TimelineInterval {
  activityId: string;
  logicalStartMs: number;
  logicalEndMs: number;
  logicalDurationMs: number;
  realStartMs: number;
  realEndMs: number;
  orderIndex: number;
}

export interface CompiledTimeline {
  mode: PlaybackMode;
  filterMonths: string[];
  selectedActivityId: string | null;
  interActivityGapMs: number;
  gapCompressionThresholdMs: number;
  totalLogicalDurationMs: number;
  intervals: TimelineInterval[];
}

export interface CursorResolution {
  state: 'empty' | 'before_start' | 'in_activity' | 'in_gap' | 'after_all';
  intervalIndex: number;
  activityId: string | null;
  realCursorUtcMs: number | null;
  progress: number;
}

export function activityLogicalDurationMs(act: ActivityItem): number {
  if (act.elapsedTimeS != null && act.elapsedTimeS > 0) {
    return Math.max(1, Math.round(act.elapsedTimeS * 1000));
  }
  if (act.startTimeUtcMs != null && act.endTimeUtcMs != null && act.endTimeUtcMs > act.startTimeUtcMs) {
    return act.endTimeUtcMs - act.startTimeUtcMs;
  }
  return 1000;
}

export function compileTimeline(
  activities: ActivityItem[],
  mode: PlaybackMode = 'compressed',
  filterMonths: string[] = [],
  selectedActivityId: string | null = null,
  interActivityGapMs = 1000,
  gapCompressionThresholdMs = 300000,
): CompiledTimeline {
  const months = Array.from(new Set(filterMonths || [])).sort();
  let acts = activities
    .filter((a) => a.classification === 'OUTDOOR_TRACK' && a.startTimeUtcMs != null)
    .slice()
    .sort((a, b) => (a.startTimeUtcMs! - b.startTimeUtcMs!) || a.id.localeCompare(b.id));

  if (months.length > 0) {
    acts = acts.filter((a) => (a.localStartDate || '').slice(0, 7) && months.includes((a.localStartDate || '').slice(0, 7)));
  }
  if (mode === 'per_activity') {
    let chosen: ActivityItem | undefined;
    if (selectedActivityId) chosen = acts.find((a) => a.id === selectedActivityId);
    if (!chosen && acts.length > 0) chosen = acts[0];
    acts = chosen ? [chosen] : [];
  }

  const intervals: TimelineInterval[] = [];
  let prevLogicalEnd = 0;
  let prevRealEnd: number | null = null;

  for (let idx = 0; idx < acts.length; idx++) {
    const act = acts[idx];
    const realStart = act.startTimeUtcMs!;
    const realEnd = act.endTimeUtcMs != null ? Math.max(realStart, act.endTimeUtcMs) : realStart;
    let logicalStart: number;
    let logicalDur: number;

    if (mode === 'compressed') {
      logicalDur = activityLogicalDurationMs(act);
      logicalStart = idx === 0 ? 0 : prevLogicalEnd + interActivityGapMs;
    } else if (mode === 'per_activity') {
      logicalDur = activityLogicalDurationMs(act);
      logicalStart = 0;
    } else {
      const realDur = Math.max(0, realEnd - realStart);
      logicalDur = Math.max(1, realDur);
      if (idx === 0) {
        logicalStart = 0;
      } else {
        const calGap = Math.max(0, realStart - (prevRealEnd != null ? prevRealEnd : realStart));
        const logicalGap = calGap <= gapCompressionThresholdMs ? calGap : interActivityGapMs;
        logicalStart = prevLogicalEnd + logicalGap;
      }
    }

    const logicalEnd = logicalStart + logicalDur;
    intervals.push({
      activityId: act.id, logicalStartMs: logicalStart, logicalEndMs: logicalEnd,
      logicalDurationMs: logicalDur, realStartMs: realStart, realEndMs: realEnd, orderIndex: idx,
    });
    prevLogicalEnd = logicalEnd;
    prevRealEnd = realEnd;
  }

  return {
    mode, filterMonths: months, selectedActivityId,
    interActivityGapMs, gapCompressionThresholdMs,
    totalLogicalDurationMs: intervals.length ? intervals[intervals.length - 1].logicalEndMs : 0,
    intervals,
  };
}

export function resolveTimelineCursor(timeline: CompiledTimeline, cursorMs: number): CursorResolution {
  const ivs = timeline.intervals;
  if (!ivs.length) return { state: 'empty', intervalIndex: -1, activityId: null, realCursorUtcMs: null, progress: 0 };
  if (cursorMs <= 0) {
    const iv = ivs[0];
    return {
      state: cursorMs < 0 ? 'before_start' : 'in_activity', intervalIndex: 0,
      activityId: iv.activityId, realCursorUtcMs: iv.realStartMs, progress: 0,
    };
  }
  if (cursorMs >= timeline.totalLogicalDurationMs) {
    const last = ivs[ivs.length - 1];
    return {
      state: 'after_all', intervalIndex: ivs.length - 1, activityId: null,
      realCursorUtcMs: last.realEndMs, progress: 1,
    };
  }
  let lo = 0;
  let hi = ivs.length - 1;
  // Binary search: largest intervalIndex with logicalStartMs <= cursorMs
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ivs[mid].logicalStartMs <= cursorMs) lo = mid;
    else hi = mid - 1;
  }
  const iv = ivs[lo];
  const offset = cursorMs - iv.logicalStartMs;
  if (offset < iv.logicalDurationMs) {
    const frac = offset / Math.max(1, iv.logicalDurationMs);
    const realCursor = iv.realStartMs + frac * (iv.realEndMs - iv.realStartMs);
    return {
      state: 'in_activity', intervalIndex: lo, activityId: iv.activityId,
      realCursorUtcMs: Math.round(realCursor), progress: frac,
    };
  }
  return {
    state: 'in_gap', intervalIndex: lo, activityId: null,
    realCursorUtcMs: iv.realEndMs, progress: 1,
  };
}
