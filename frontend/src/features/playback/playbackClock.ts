// Interactive annual playback clock (spec 3.1/3.2).
// Only ONE rAF loop drives the unified store and it only runs while playing.
// First rAF establishes the baseline; hidden tabs pause and never consume background time.
import { useAppStore } from '../../shared/state/store';

// ---- Legacy deterministic clock kept for compatibility with older export callers ----
export class PlaybackClock {
  cursorMs = 0;
  speed = 1;
  isPlaying = false;
  mode = 'compressed';
  private totalLogicalMs: number;

  constructor(opts?: { cursorMs?: number; speed?: number; isPlaying?: boolean; mode?: string; totalLogicalMs?: number }) {
    this.cursorMs = opts?.cursorMs ?? 0;
    this.speed = opts?.speed ?? 1;
    this.isPlaying = opts?.isPlaying ?? false;
    this.mode = opts?.mode ?? 'compressed';
    this.totalLogicalMs = opts?.totalLogicalMs ?? Number.POSITIVE_INFINITY;
  }

  setBounds(totalLogicalMs: number) {
    this.totalLogicalMs = totalLogicalMs;
    if (this.cursorMs > totalLogicalMs) this.cursorMs = totalLogicalMs;
  }

  advance(wallDeltaMs: number): number {
    if (!this.isPlaying) return this.cursorMs;
    this.cursorMs += wallDeltaMs * this.speed;
    if (this.cursorMs >= this.totalLogicalMs) {
      this.cursorMs = this.totalLogicalMs;
      this.isPlaying = false;
    }
    if (this.cursorMs < 0) this.cursorMs = 0;
    return this.cursorMs;
  }

  seekLogical(cursorMs: number): number {
    this.cursorMs = Math.max(0, Math.min(this.totalLogicalMs, cursorMs));
    return this.cursorMs;
  }
}

// ---- Interactive clock ----
let rafHandle: number | null = null;
let lastTs = 0;
let lastStatsTs = 0;
let baselinePending = true;
let initialized = false;

declare global {
  interface Window {
    __trailbloomClockStats?: { activeMs: number; bufferedMs: number; pausedMs: number };
  }
}

function clockStats(): { activeMs: number; bufferedMs: number; pausedMs: number } {
  if (typeof window === 'undefined') return { activeMs: 0, bufferedMs: 0, pausedMs: 0 };
  if (!window.__trailbloomClockStats) {
    window.__trailbloomClockStats = { activeMs: 0, bufferedMs: 0, pausedMs: 0 };
  }
  return window.__trailbloomClockStats;
}

function stopLoop() {
  if (rafHandle != null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafHandle);
  }
  rafHandle = null;
  baselinePending = true;
}

function scheduleLoop() {
  if (rafHandle != null || typeof requestAnimationFrame !== 'function') return;
  baselinePending = true;
  rafHandle = requestAnimationFrame(loopStep);
}

function loopStep(ts: number) {
  rafHandle = null;
  const s = useAppStore.getState();
  const rawDt = lastStatsTs > 0 && ts > lastStatsTs ? Math.min(2000, ts - lastStatsTs) : 0;
  lastStatsTs = ts;
  const stats = clockStats();
  if (!s.isPlaying || s.scrubbing) {
    baselinePending = true;
    return;
  }
  if (typeof document !== 'undefined' && document.hidden) {
    s.pause();
    baselinePending = true;
    return;
  }
  if (s.buffering) {
    // Freeze the effective cursor while a scene/viewport is being prepared. Keep the rAF
    // loop alive but discard all elapsed wall time; the resume frame re-establishes baseline.
    stats.bufferedMs += rawDt;
    baselinePending = true;
    lastTs = 0;
    if (useAppStore.getState().isPlaying) {
      rafHandle = requestAnimationFrame(loopStep);
    }
    return;
  }
  if (baselinePending || lastTs <= 0) {
    // First rAF only establishes the baseline; no cursor jump is accumulated.
    lastTs = ts;
    baselinePending = false;
  } else {
    let dt = ts - lastTs;
    lastTs = ts;
    if (!(dt > 0) || dt > 2000) dt = 0;
    stats.activeMs += dt;
    s.advanceCursor(dt, ts);
  }
  if (useAppStore.getState().isPlaying) {
    rafHandle = requestAnimationFrame(loopStep);
  } else {
    baselinePending = true;
  }
}

function handleVisibilityChange() {
  if (typeof document !== 'undefined' && document.hidden) {
    const s = useAppStore.getState();
    if (s.isPlaying) s.pause();
    stopLoop();
  }
}

/**
 * Install the single interactive clock + visibility handling (idempotent across mounts).
 * rAF is scheduled exclusively by the play state, never while paused.
 */
export function ensureInteractiveClockRunning() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  lastTs = 0;
  lastStatsTs = 0;
  baselinePending = true;
  clockStats();
  useAppStore.subscribe((state, prev) => {
    if (state.isPlaying && !prev.isPlaying) {
      scheduleLoop();
    } else if (!state.isPlaying && prev.isPlaying) {
      stopLoop();
    }
  });
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pagehide', () => {
    const s = useAppStore.getState();
    if (s.isPlaying) s.pause();
    stopLoop();
  });
  if (useAppStore.getState().isPlaying) scheduleLoop();
}

/** Test helper: reset clock module state (not used in production). */
export function __resetInteractiveClockForTests() {
  stopLoop();
  initialized = false;
  lastTs = 0;
  baselinePending = true;
}
