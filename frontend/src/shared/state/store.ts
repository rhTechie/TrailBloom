// Unified Zustand store for the annual overview (spec 3.1/3.2).
// Holds the validated snapshot, compiled annual timeline, base cursor, play state and speed.
// Map, playback bar, stats panel and exporters all derive from the same RenderState.
import { useMemo } from 'react';
import { create } from 'zustand';
import type {
  ActivityItem,
  AppConfig,
  HealthResponse,
  JobInfo,
  TrackResponse,
} from '../types/api';
import {
  ANNUAL_PROFILE,
  ANNUAL_SPEED_OPTIONS,
  mapPresentationCursor,
  normalizeAnnualScope,
  resolveAnnualCursor,
  type AnnualScope,
  type AnnualSpeed,
} from '../../domain/annualPlayback';
import {
  computeRenderState,
  prepareAnnualSnapshot,
  type AnnualSnapshot,
  type RenderState,
} from '../../domain/renderState';

export type BasemapStatus = 'loading' | 'ready' | 'basemap_unavailable';

export interface LoadedDataBundle {
  config: AppConfig;
  health: HealthResponse | null;
  /** All loaded OUTDOOR_TRACK activities (all years). */
  allActivities: ActivityItem[];
  classificationCounts: Record<string, number>;
  tracksById: Record<string, TrackResponse>;
  failedTrackIds: string[];
  scanReport: Record<string, any> | null;
}

export interface AppStore {
  // ---- Service / data state ----
  config: AppConfig | null;
  health: HealthResponse | null;
  allActivities: ActivityItem[];
  classificationCounts: Record<string, number>;
  tracksById: Record<string, TrackResponse>;
  failedTrackIds: string[];
  years: number[];
  scanReport: Record<string, any> | null;
  jobs: Record<string, JobInfo>;
  loadingInitial: boolean;
  loadingTracks: boolean;
  trackProgress: { done: number; total: number };
  loadError: string | null;
  reloadToken: number;

  // ---- Playback state ----
  profile: typeof ANNUAL_PROFILE;
  isPlaying: boolean;
  cursorMs: number;
  /** True while the next scene/viewport is being prepared; freezes effective cursor advance. */
  buffering: boolean;
  /** Reason shown next to the playback bar when buffering exceeds 300 ms. */
  bufferReason: string | null;
  /** Monotonic buffer-start generation so stale preparation completions cannot resume playback. */
  bufferSeq: number;
  /** Monotonic counter bumped by explicit seeks/jumps (distinguishes pause+seek from pure pause). */
  seekSeq: number;
  /** Cursor used by the stats panel: at most 10 Hz while playing, immediate otherwise. */
  statsCursorMs: number;
  speed: AnnualSpeed;
  scope: AnnualScope;
  selectedActivityId: string | null;
  scrubbing: boolean;
  wasPlayingBeforeScrub: boolean;
  snapshot: AnnualSnapshot;
  /** Last user requested "总览"; bumped to refit the camera. */
  overviewToken: number;

  // ---- Map state ----
  basemapStatus: BasemapStatus;
  basemapMessage: string | null;
  basemapRetryToken: number;
  crsError: string | null;

  // ---- Commands (pure state transitions; map/clock react) ----
  applyLoadedData: (bundle: LoadedDataBundle) => void;
  setLoadState: (patch: Partial<Pick<AppStore, 'loadingInitial' | 'loadingTracks' | 'trackProgress' | 'loadError'>>) => void;
  requestReload: () => void;
  play: () => void;
  pause: () => void;
  toggle: () => void;
  restart: () => void;
  seek: (cursorMs: number) => void;
  setSpeed: (speed: AnnualSpeed) => void;
  setScope: (scope: AnnualScope) => void;
  setYear: (year: number) => void;
  toggleMonth: (month: string) => void;
  clearMonths: () => void;
  jumpToActivity: (activityId: string | null) => void;
  beginScrub: () => void;
  endScrub: (cancelled?: boolean) => void;
  advanceCursor: (deltaMs: number, nowMs?: number) => void;
  /** Internal: hold the presentation cursor without counting as an explicit user seek. */
  holdCursor: (cursorMs: number) => void;
  setBuffering: (buffering: boolean, reason?: string | null) => void;
  requestOverview: () => void;
  setBasemapStatus: (status: BasemapStatus, message?: string | null) => void;
  retryBasemap: () => void;
  setCrsError: (message: string | null) => void;

  upsertJob: (job: JobInfo) => void;
  refreshJobs: (items: JobInfo[]) => void;
  removeJobs: (jobIds: readonly string[]) => void;
  setDataBundle: (partial: Partial<AppStore>) => void;
}

const EMPTY_SNAPSHOT: AnnualSnapshot = prepareAnnualSnapshot({
  scope: { year: 0, months: [] },
  activities: [],
  tracksById: {},
  failedTrackIds: [],
});

let lastStatsSyncMs = 0;
const STATS_SYNC_INTERVAL_MS = 100;

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function validYearOf(a: ActivityItem): number | null {
  if (a.classification !== 'OUTDOOR_TRACK') return null;
  if (a.startTimeUtcMs == null || !a.localStartDate) return null;
  const y = Number(a.localStartDate.slice(0, 4));
  return Number.isFinite(y) && y > 0 ? y : null;
}

/**
 * True when advancing from `from` to `to` crosses an activity start/end boundary, so the
 * stats panel must update immediately instead of waiting for the next 10 Hz throttle tick.
 */
function crossesActivityBoundary(
  timeline: AnnualSnapshot['timeline'],
  from: number,
  to: number,
): boolean {
  if (!timeline.intervals.length) return false;
  const a = resolveAnnualCursor(timeline, from);
  const b = resolveAnnualCursor(timeline, to);
  if (a.completedCount !== b.completedCount) return true;
  if (a.currentActivityId !== b.currentActivityId) return true;
  const startMs = timeline.intervals[b.completedCount]?.startMs ?? 0;
  const aStarted = a.currentActivityId != null && from > startMs;
  const bStarted = b.currentActivityId != null && to > startMs;
  return aStarted !== bStarted;
}

export function computeYears(activities: readonly ActivityItem[]): number[] {
  const set = new Set<number>();
  for (const a of activities) {
    const y = validYearOf(a);
    if (y != null) set.add(y);
  }
  return Array.from(set).sort((a, b) => a - b);
}

function buildSnapshot(
  scope: AnnualScope,
  allActivities: readonly ActivityItem[],
  tracksById: Record<string, TrackResponse>,
  failedTrackIds: readonly string[],
): AnnualSnapshot {
  return prepareAnnualSnapshot({ scope, activities: allActivities, tracksById, failedTrackIds });
}

/** Empty scope / loading / incomplete track loads all disable annual playback and export. */
export function selectCanPlay(s: Pick<AppStore, 'loadingInitial' | 'loadingTracks' | 'snapshot'>): boolean {
  return (
    !s.loadingInitial &&
    !s.loadingTracks &&
    !s.snapshot.incomplete &&
    s.snapshot.timeline.durationMs > 0 &&
    s.snapshot.includedActivities.length > 0
  );
}

export const useAppStore = create<AppStore>()((set, get) => ({
  config: null,
  health: null,
  allActivities: [],
  classificationCounts: {},
  tracksById: {},
  failedTrackIds: [],
  years: [],
  scanReport: null,
  jobs: {},
  loadingInitial: true,
  loadingTracks: false,
  trackProgress: { done: 0, total: 0 },
  loadError: null,
  reloadToken: 0,

  profile: ANNUAL_PROFILE,
  isPlaying: false,
  cursorMs: 0,
  buffering: false,
  bufferReason: null,
  bufferSeq: 0,
  seekSeq: 0,
  statsCursorMs: 0,
  speed: 1,
  scope: { year: 0, months: [] },
  selectedActivityId: null,
  scrubbing: false,
  wasPlayingBeforeScrub: false,
  snapshot: EMPTY_SNAPSHOT,
  overviewToken: 0,

  basemapStatus: 'loading',
  basemapMessage: null,
  basemapRetryToken: 0,
  crsError: null,

  applyLoadedData: (bundle) => {
    const state = get();
    const years = computeYears(bundle.allActivities);
    let scope: AnnualScope = { year: state.scope.year, months: state.scope.months.slice() };
    if (!years.includes(scope.year)) {
      scope = { year: years.length ? years[years.length - 1] : 0, months: [] };
    }
    const snapshot = buildSnapshot(scope, bundle.allActivities, bundle.tracksById, bundle.failedTrackIds);
    const duration = snapshot.timeline.durationMs;
    const cursorMs = Math.max(0, Math.min(duration, state.cursorMs));
    lastStatsSyncMs = nowMs();
    set({
      config: bundle.config,
      health: bundle.health,
      allActivities: bundle.allActivities,
      classificationCounts: bundle.classificationCounts,
      tracksById: bundle.tracksById,
      failedTrackIds: bundle.failedTrackIds,
      scanReport: bundle.scanReport,
      years,
      scope,
      snapshot,
      cursorMs,
      statsCursorMs: cursorMs,
      isPlaying: false,
      buffering: false,
      bufferReason: null,
      bufferSeq: state.bufferSeq + 1,
      scrubbing: false,
      wasPlayingBeforeScrub: false,
      selectedActivityId: null,
      loadingInitial: false,
      loadingTracks: false,
      loadError: null,
      overviewToken: state.overviewToken + 1,
      seekSeq: state.seekSeq + 1,
    });
  },

  setLoadState: (patch) => set(patch),
  requestReload: () => set((s) => ({ reloadToken: s.reloadToken + 1 })),

  play: () => {
    const s = get();
    if (!selectCanPlay(s)) return;
    const duration = s.snapshot.timeline.durationMs;
    const cursorMs = s.cursorMs >= duration - 1e-6 ? 0 : s.cursorMs;
    lastStatsSyncMs = nowMs();
    set({
      cursorMs,
      statsCursorMs: cursorMs,
      isPlaying: true,
      buffering: false,
      bufferReason: null,
      scrubbing: false,
      wasPlayingBeforeScrub: false,
    });
  },
  pause: () => {
    const s = get();
    if (!s.isPlaying && !s.buffering) return;
    lastStatsSyncMs = nowMs();
    // Pausing during preparation clears the auto-resume intent and unfreezes the UI state.
    set({
      isPlaying: false,
      statsCursorMs: s.cursorMs,
      buffering: false,
      bufferReason: null,
      bufferSeq: s.bufferSeq + 1,
    });
  },
  toggle: () => {
    const s = get();
    if (s.isPlaying) s.pause();
    else s.play();
  },
  restart: () => {
    const s = get();
    if (!selectCanPlay(s)) return;
    lastStatsSyncMs = nowMs();
    set({
      cursorMs: 0,
      statsCursorMs: 0,
      isPlaying: true,
      buffering: false,
      bufferReason: null,
      bufferSeq: s.bufferSeq + 1,
      selectedActivityId: null,
      scrubbing: false,
      wasPlayingBeforeScrub: false,
      seekSeq: s.seekSeq + 1,
    });
  },
  seek: (cursorMs) => {
    const s = get();
    const duration = s.snapshot.timeline.durationMs;
    const clamped = Math.max(0, Math.min(duration, cursorMs));
    lastStatsSyncMs = nowMs();
    if (clamped >= duration && s.isPlaying) {
      set({
        cursorMs: clamped,
        statsCursorMs: clamped,
        isPlaying: false,
        seekSeq: s.seekSeq + 1,
        buffering: false,
        bufferReason: null,
        bufferSeq: s.bufferSeq + 1,
      });
    } else {
      set({
        cursorMs: clamped,
        statsCursorMs: clamped,
        seekSeq: s.seekSeq + 1,
        buffering: false,
        bufferReason: null,
        bufferSeq: s.bufferSeq + 1,
      });
    }
  },
  setSpeed: (speed) => {
    if (!(ANNUAL_SPEED_OPTIONS as readonly number[]).includes(speed)) return;
    set({ speed });
  },
  setScope: (scope) => {
    const state = get();
    const normalized = normalizeAnnualScope(scope);
    const sameYear = normalized.year === state.scope.year;
    const nextMonths = sameYear ? normalized.months : [];
    const nextScope: AnnualScope = { year: normalized.year, months: nextMonths };
    const snapshot = buildSnapshot(
      nextScope,
      state.allActivities,
      state.tracksById,
      state.failedTrackIds,
    );
    lastStatsSyncMs = nowMs();
    set({
      scope: nextScope,
      snapshot,
      isPlaying: false,
      cursorMs: 0,
      statsCursorMs: 0,
      buffering: false,
      bufferReason: null,
      bufferSeq: state.bufferSeq + 1,
      selectedActivityId: null,
      scrubbing: false,
      wasPlayingBeforeScrub: false,
      overviewToken: state.overviewToken + 1,
      seekSeq: state.seekSeq + 1,
    });
  },
  setYear: (year) => {
    get().setScope({ year, months: [] });
  },
  toggleMonth: (month) => {
    const s = get();
    const current = s.scope.months;
    let next: string[];
    if (current.includes(month)) next = current.filter((m) => m !== month);
    else if (current.length === 0) next = [month];
    else next = [...current, month];
    if (next.length === 0) next = [];
    s.setScope({ year: s.scope.year, months: next });
  },
  clearMonths: () => {
    const s = get();
    s.setScope({ year: s.scope.year, months: [] });
  },
  jumpToActivity: (activityId) => {
    const s = get();
    if (!activityId) {
      set({ selectedActivityId: null });
      return;
    }
    const iv = s.snapshot.timeline.intervals.find((i) => i.activityId === activityId);
    if (!iv) return;
    lastStatsSyncMs = nowMs();
    set({
      selectedActivityId: activityId,
      cursorMs: iv.startMs,
      statsCursorMs: iv.startMs,
      isPlaying: false,
      buffering: false,
      bufferReason: null,
      bufferSeq: s.bufferSeq + 1,
      seekSeq: s.seekSeq + 1,
      scrubbing: false,
      wasPlayingBeforeScrub: false,
    });
  },
  beginScrub: () => {
    const s = get();
    if (s.scrubbing) return;
    lastStatsSyncMs = nowMs();
    set({
      scrubbing: true,
      wasPlayingBeforeScrub: s.isPlaying,
      isPlaying: false,
      buffering: false,
      bufferReason: null,
      bufferSeq: s.bufferSeq + 1,
      statsCursorMs: s.cursorMs,
    });
  },
  endScrub: (cancelled = false) => {
    const s = get();
    if (!s.scrubbing) return;
    const canResume = !cancelled && s.wasPlayingBeforeScrub && selectCanPlay(s);
    const duration = s.snapshot.timeline.durationMs;
    let cursorMs = s.cursorMs;
    if (canResume && cursorMs >= duration - 1e-6) cursorMs = 0;
    lastStatsSyncMs = nowMs();
    set({
      scrubbing: false,
      wasPlayingBeforeScrub: false,
      isPlaying: canResume,
      buffering: false,
      bufferReason: null,
      bufferSeq: s.bufferSeq + 1,
      cursorMs,
      statsCursorMs: cursorMs,
    });
  },
  advanceCursor: (deltaMs, atMs) => {
    const s = get();
    if (!s.isPlaying || s.scrubbing || s.buffering) return;
    const duration = s.snapshot.timeline.durationMs;
    const next = s.cursorMs + deltaMs * s.speed;
    const t = atMs ?? nowMs();
    if (next >= duration) {
      lastStatsSyncMs = t;
      set({ cursorMs: duration, statsCursorMs: duration, isPlaying: false });
      return;
    }
    const patch: Partial<AppStore> = { cursorMs: next };
    if (
      t - lastStatsSyncMs >= STATS_SYNC_INTERVAL_MS ||
      crossesActivityBoundary(s.snapshot.timeline, s.cursorMs, next)
    ) {
      lastStatsSyncMs = t;
      patch.statsCursorMs = next;
    }
    set(patch);
  },
  setBuffering: (buffering, reason = null) =>
    set((s) => {
      if (s.buffering === buffering && (reason ?? null) === s.bufferReason) return {};
      return {
        buffering,
        bufferReason: buffering ? reason ?? null : null,
        bufferSeq: s.bufferSeq + 1,
      };
    }),
  holdCursor: (cursorMs) => {
    const s = get();
    const duration = s.snapshot.timeline.durationMs;
    const clamped = Math.max(0, Math.min(duration, cursorMs));
    if (Math.abs(clamped - s.cursorMs) < 1e-9 && Math.abs(clamped - s.statsCursorMs) < 1e-9) return;
    set({ cursorMs: clamped, statsCursorMs: clamped });
  },
  requestOverview: () => set((s) => ({ overviewToken: s.overviewToken + 1 })),
  setBasemapStatus: (status, message = null) => set({ basemapStatus: status, basemapMessage: message }),
  retryBasemap: () =>
    set((s) => ({
      basemapStatus: 'loading',
      basemapMessage: null,
      basemapRetryToken: s.basemapRetryToken + 1,
    })),
  setCrsError: (message) => set({ crsError: message }),

  upsertJob: (job) => set((s) => ({ jobs: { ...s.jobs, [job.jobId]: job } })),
  refreshJobs: (items) =>
    set((s) => {
      const next = { ...s.jobs };
      for (const j of items) next[j.jobId] = j;
      return { jobs: next };
    }),
  removeJobs: (jobIds) =>
    set((s) => {
      if (!jobIds.length) return {};
      const drop = new Set(jobIds);
      const next: Record<string, JobInfo> = {};
      for (const [id, job] of Object.entries(s.jobs)) {
        if (!drop.has(id)) next[id] = job;
      }
      return { jobs: next };
    }),
  setDataBundle: (partial) => set(partial),
}));

/** Content cursor for a presentation cursor (same mapping as the scene/camera plan). */
export function contentCursorFor(snapshot: AnnualSnapshot, presentationCursorMs: number): number {
  return mapPresentationCursor(snapshot.timeline, presentationCursorMs).contentCursorMs;
}

/** Single pure selector: RenderState for a given presentation cursor from the current snapshot. */
export function selectRenderState(s: AppStore, cursorMs?: number): RenderState {
  const presentationCursorMs = cursorMs ?? s.cursorMs;
  const contentCursorMs = contentCursorFor(s.snapshot, presentationCursorMs);
  const rs = computeRenderState(
    {
      cursorMs: contentCursorMs,
      speed: s.speed,
      isPlaying: s.isPlaying,
      selectedActivityId: s.selectedActivityId,
    },
    s.snapshot,
  );
  return { ...rs, presentationCursorMs };
}

/** Memoized hook shared by map, playback bar and exporter previews. */
export function useRenderState(): RenderState {
  const snapshot = useAppStore((s) => s.snapshot);
  const cursorMs = useAppStore((s) => s.cursorMs);
  const isPlaying = useAppStore((s) => s.isPlaying);
  const speed = useAppStore((s) => s.speed);
  const selectedActivityId = useAppStore((s) => s.selectedActivityId);
  return useMemo(() => {
    const contentCursorMs = contentCursorFor(snapshot, cursorMs);
    const rs = computeRenderState(
      { cursorMs: contentCursorMs, isPlaying, speed, selectedActivityId },
      snapshot,
    );
    return { ...rs, presentationCursorMs: cursorMs };
  }, [snapshot, cursorMs, isPlaying, speed, selectedActivityId]);
}

/** Same RenderState but throttled cursor for the stats panel (<=10 Hz while playing). */
export function useStatsRenderState(): RenderState {
  const snapshot = useAppStore((s) => s.snapshot);
  const cursorMs = useAppStore((s) => s.statsCursorMs);
  const isPlaying = useAppStore((s) => s.isPlaying);
  const speed = useAppStore((s) => s.speed);
  const selectedActivityId = useAppStore((s) => s.selectedActivityId);
  return useMemo(() => {
    const contentCursorMs = contentCursorFor(snapshot, cursorMs);
    const rs = computeRenderState(
      { cursorMs: contentCursorMs, isPlaying, speed, selectedActivityId },
      snapshot,
    );
    return { ...rs, presentationCursorMs: cursorMs };
  }, [snapshot, cursorMs, isPlaying, speed, selectedActivityId]);
}

/** Snapshot cost estimate for the export panel: 1x adaptive duration in milliseconds. */
export function selectScopeDurationMs(s: AppStore): number {
  return s.snapshot.timeline.durationMs;
}
