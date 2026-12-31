// Unit tests for the export duration / frame timing contract (review spec 3.4).
import { describe, expect, it } from 'vitest';
import type { AnnualInterval, AnnualTimeline } from './annualPlayback';
import {
  EXPORT_LEGACY_DEFAULT_DURATION_SECONDS,
  JS_MAX_SAFE_INTEGER,
  computeMappedShortActivities,
  computeVideoTiming,
  frameCursorMs,
  mappedActivityDurationMs,
  validateDurationSeconds,
} from './exportTiming';

// Real cached data baseline (2026 whole year, 1x adaptive annual_v1).
const REAL_ANNUAL_D = 103_585;
// Real cached data baseline for a single March activity.
const REAL_MARCH_D = 4_855;

function mkInterval(activityId: string, startMs: number, endMs: number): AnnualInterval {
  return {
    activityId,
    startMs,
    endMs,
    pointOffsetsMs: new Float64Array(0),
    segmentStartIndices: new Uint32Array(0),
  };
}

function mkTimeline(
  durationMs: number,
  intervals: Array<[string, number, number]> = [],
): AnnualTimeline {
  return {
    profile: 'annual_v1',
    scope: { year: 2026, months: [] },
    durationMs,
    intervals: intervals.map(([id, start, end]) => mkInterval(id, start, end)),
  };
}

function expectOk(result: ReturnType<typeof computeVideoTiming>) {
  if (!result.ok) throw new Error(`expected ok timing, got ${result.errorCode}: ${result.message}`);
  return result.timing;
}

describe('computeVideoTiming (adaptive)', () => {
  it('uses the compiled 1x baseline as target: 103585 ms @ 30 fps', () => {
    const t = expectOk(
      computeVideoTiming({ baselineDurationMs: REAL_ANNUAL_D, durationMode: 'adaptive', fps: 30 }),
    );
    expect(t.durationMode).toBe('adaptive');
    expect(t.targetDurationMs).toBe(103_585);
    // round(103585 * 30 / 1000) = round(3107.55) = 3108
    expect(t.frameCount).toBe(3108);
    expect(t.fps).toBe(30);
    expect(t.frameIntervalMs).toBeCloseTo(1000 / 30, 12);
    expect(t.fasterThanBaseline).toBe(false);
  });

  it('uses the compiled 1x baseline as target: 103585 ms @ 60 fps', () => {
    const t = expectOk(
      computeVideoTiming({ baselineDurationMs: REAL_ANNUAL_D, durationMode: 'adaptive', fps: 60 }),
    );
    expect(t.targetDurationMs).toBe(103_585);
    // round(103585 * 60 / 1000) = round(6215.1) = 6215
    expect(t.frameCount).toBe(6215);
    expect(t.frameIntervalMs).toBeCloseTo(1000 / 60, 12);
    expect(t.fasterThanBaseline).toBe(false);
  });

  it('is never faster than baseline and ignores a stray durationSeconds', () => {
    const t = expectOk(
      computeVideoTiming({
        baselineDurationMs: REAL_MARCH_D,
        durationMode: 'adaptive',
        durationSeconds: 45,
        fps: 30,
      }),
    );
    expect(t.targetDurationMs).toBe(4_855);
    expect(t.frameCount).toBe(Math.max(2, Math.round((4_855 * 30) / 1000))); // 146
    expect(t.fasterThanBaseline).toBe(false);
  });

  it('has a 2-frame floor for very short baselines', () => {
    const t30 = expectOk(
      computeVideoTiming({ baselineDurationMs: 10, durationMode: 'adaptive', fps: 30 }),
    );
    expect(t30.frameCount).toBe(2);
    expect(t30.targetDurationMs).toBe(10);
    const t60 = expectOk(
      computeVideoTiming({ baselineDurationMs: 20, durationMode: 'adaptive', fps: 60 }),
    );
    expect(t60.frameCount).toBe(2);
    const tSmall = expectOk(
      computeVideoTiming({ baselineDurationMs: 5, durationMode: 'adaptive', fps: 30 }),
    );
    expect(tSmall.frameCount).toBe(2);
  });

  it('rejects a non-positive or non-finite baseline with EMPTY_TIMELINE', () => {
    for (const baselineDurationMs of [0, -1, -103585, NaN, Number.POSITIVE_INFINITY]) {
      const r = computeVideoTiming({ baselineDurationMs, durationMode: 'adaptive', fps: 30 });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('EMPTY_TIMELINE');
    }
  });
});

describe('computeVideoTiming (fixed)', () => {
  it('90 s fixed target -> 90000 ms / 2700 frames and flags faster-than-baseline', () => {
    const t = expectOk(
      computeVideoTiming({
        baselineDurationMs: REAL_ANNUAL_D,
        durationMode: 'fixed',
        durationSeconds: 90,
        fps: 30,
      }),
    );
    expect(t.durationMode).toBe('fixed');
    expect(t.targetDurationMs).toBe(90_000);
    expect(t.frameCount).toBe(2700);
    expect(t.fasterThanBaseline).toBe(true);
  });

  it('45 s fixed target -> 45000 ms / 1350 frames (faster than baseline)', () => {
    const t = expectOk(
      computeVideoTiming({
        baselineDurationMs: REAL_ANNUAL_D,
        durationMode: 'fixed',
        durationSeconds: 45,
        fps: 30,
      }),
    );
    expect(t.targetDurationMs).toBe(45_000);
    expect(t.frameCount).toBe(1350);
    expect(t.fasterThanBaseline).toBe(true);
  });

  it('120 s fixed target -> 120000 ms / 3600 frames (slower than baseline)', () => {
    const t = expectOk(
      computeVideoTiming({
        baselineDurationMs: REAL_ANNUAL_D,
        durationMode: 'fixed',
        durationSeconds: 120,
        fps: 30,
      }),
    );
    expect(t.targetDurationMs).toBe(120_000);
    expect(t.frameCount).toBe(3600);
    expect(t.fasterThanBaseline).toBe(false);
  });

  it('60 fps fixed target uses 1000/60 frame interval', () => {
    const t = expectOk(
      computeVideoTiming({
        baselineDurationMs: REAL_ANNUAL_D,
        durationMode: 'fixed',
        durationSeconds: 90,
        fps: 60,
      }),
    );
    expect(t.targetDurationMs).toBe(90_000);
    expect(t.frameCount).toBe(5400);
    expect(t.frameIntervalMs).toBeCloseTo(1000 / 60, 12);
    expect(t.fasterThanBaseline).toBe(true);
  });

  it('equals baseline -> not faster', () => {
    const t = expectOk(
      computeVideoTiming({
        baselineDurationMs: 90_000,
        durationMode: 'fixed',
        durationSeconds: 90,
        fps: 30,
      }),
    );
    expect(t.fasterThanBaseline).toBe(false);
  });

  it('exports the legacy default of 60 s', () => {
    expect(EXPORT_LEGACY_DEFAULT_DURATION_SECONDS).toBe(60);
    const t = expectOk(
      computeVideoTiming({
        baselineDurationMs: REAL_ANNUAL_D,
        durationMode: 'fixed',
        durationSeconds: EXPORT_LEGACY_DEFAULT_DURATION_SECONDS,
        fps: 30,
      }),
    );
    expect(t.targetDurationMs).toBe(60_000);
    expect(t.frameCount).toBe(1800);
  });

  it('rejects invalid durationSeconds (blank, non-integer, zero, negative, non-finite)', () => {
    const bad = [undefined, null, 0, -1, -45, 90.5, 0.5, NaN, Number.POSITIVE_INFINITY, '90' as any];
    for (const durationSeconds of bad) {
      const r = computeVideoTiming({
        baselineDurationMs: REAL_ANNUAL_D,
        durationMode: 'fixed',
        durationSeconds,
        fps: 30,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('INVALID_DURATION');
    }
  });

  it('rejects unsupported fps values', () => {
    for (const fps of [25, 29.97, 50, 0, -30, NaN]) {
      const r = computeVideoTiming({ baselineDurationMs: REAL_ANNUAL_D, durationMode: 'adaptive', fps });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('INVALID_FPS');
    }
  });

  it('rejects unknown duration modes', () => {
    const r = computeVideoTiming({
      baselineDurationMs: REAL_ANNUAL_D,
      durationMode: 'per_activity' as any,
      fps: 30,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe('INVALID_DURATION');
  });
});

describe('computeVideoTiming overflow guards', () => {
  it('reports FRAME_COUNT_OVERFLOW when the frame count is beyond the safe integer range', () => {
    // adaptive baseline 1e18 -> raw frames 3e16 (not a safe integer)
    const adaptive = computeVideoTiming({
      baselineDurationMs: 1e18,
      durationMode: 'adaptive',
      fps: 30,
    });
    expect(adaptive.ok).toBe(false);
    if (!adaptive.ok) expect(adaptive.errorCode).toBe('FRAME_COUNT_OVERFLOW');

    // fixed 1e18 s -> 1e21 ms -> raw frames 3e19
    const fixed = computeVideoTiming({
      baselineDurationMs: REAL_ANNUAL_D,
      durationMode: 'fixed',
      durationSeconds: 1e18,
      fps: 30,
    });
    expect(fixed.ok).toBe(false);
    if (!fixed.ok) expect(fixed.errorCode).toBe('FRAME_COUNT_OVERFLOW');
  });

  it('reports INVALID_DURATION when targetDurationMs itself exceeds the safe integer range', () => {
    // 1e13 s -> 1e16 ms > 9007199254740991, but 3e14 frames is still a safe integer.
    const fixed = computeVideoTiming({
      baselineDurationMs: REAL_ANNUAL_D,
      durationMode: 'fixed',
      durationSeconds: 1e13,
      fps: 30,
    });
    expect(fixed.ok).toBe(false);
    if (!fixed.ok) expect(fixed.errorCode).toBe('INVALID_DURATION');

    // Just above the safe integer boundary.
    const boundary = computeVideoTiming({
      baselineDurationMs: JS_MAX_SAFE_INTEGER + 1,
      durationMode: 'adaptive',
      fps: 30,
    });
    expect(boundary.ok).toBe(false);
    if (!boundary.ok) expect(boundary.errorCode).toBe('INVALID_DURATION');
  });

  it('accepts a target at the safe integer boundary when the frame count is also safe', () => {
    const t = expectOk(
      computeVideoTiming({
        baselineDurationMs: JS_MAX_SAFE_INTEGER,
        durationMode: 'adaptive',
        fps: 30,
      }),
    );
    expect(t.targetDurationMs).toBe(JS_MAX_SAFE_INTEGER);
    expect(Number.isSafeInteger(t.frameCount)).toBe(true);
    expect(t.frameCount).toBe(Math.max(2, Math.round((JS_MAX_SAFE_INTEGER * 30) / 1000)));
  });
});

describe('frameCursorMs', () => {
  it('maps first frame to 0 and final frame exactly to the baseline', () => {
    const N = 3108;
    expect(frameCursorMs(REAL_ANNUAL_D, 0, N)).toBe(0);
    expect(frameCursorMs(REAL_ANNUAL_D, N - 1, N)).toBe(REAL_ANNUAL_D);
    expect(frameCursorMs(REAL_ANNUAL_D, 1, N)).toBeCloseTo(REAL_ANNUAL_D / (N - 1), 9);
    expect(frameCursorMs(REAL_ANNUAL_D, 1553, N)).toBeCloseTo((REAL_ANNUAL_D * 1553) / (N - 1), 9);
  });

  it('N = 2 gives frames at 0 and baseline', () => {
    expect(frameCursorMs(10, 0, 2)).toBe(0);
    expect(frameCursorMs(10, 1, 2)).toBe(10);
    expect(frameCursorMs(REAL_ANNUAL_D, 0, 2)).toBe(0);
    expect(frameCursorMs(REAL_ANNUAL_D, 1, 2)).toBe(REAL_ANNUAL_D);
  });

  it('handles degenerate frame counts and clamps out-of-range indices', () => {
    expect(frameCursorMs(REAL_ANNUAL_D, 0, 1)).toBe(0);
    expect(frameCursorMs(REAL_ANNUAL_D, 0, 0)).toBe(0);
    expect(frameCursorMs(0, 1, 2)).toBe(0);
    expect(frameCursorMs(REAL_ANNUAL_D, -5, 100)).toBe(0);
    expect(frameCursorMs(REAL_ANNUAL_D, 500, 100)).toBe(REAL_ANNUAL_D);
  });

  it('is monotonically non-decreasing and covers the full range', () => {
    const N = 2700; // 90 s @ 30 fps
    let prev = -1;
    for (let k = 0; k < N; k++) {
      const c = frameCursorMs(REAL_ANNUAL_D, k, N);
      expect(c).toBeGreaterThanOrEqual(prev);
      expect(c).toBeLessThanOrEqual(REAL_ANNUAL_D);
      prev = c;
    }
    expect(prev).toBe(REAL_ANNUAL_D);
  });
});

describe('computeMappedShortActivities', () => {
  it('reports activities mapped shorter than one frame (30 fps)', () => {
    // D = 1000, T = 1000, 30 fps -> one frame = 33.33 ms.
    const tl = mkTimeline(1000, [
      ['a', 0, 20], // mapped 20 ms -> short
      ['b', 20, 520], // mapped 500 ms
      ['c', 520, 1000], // mapped 480 ms
    ]);
    expect(computeMappedShortActivities(tl, 1000, 30)).toEqual(['a']);
  });

  it('uses 1000/fps for the one-frame threshold (60 fps -> 16.67 ms)', () => {
    const tl = mkTimeline(1000, [
      ['short', 0, 10], // 10 ms < 16.67 ms
      ['ok', 10, 30], // 20 ms > 16.67 ms
      ['rest', 30, 1000],
    ]);
    expect(computeMappedShortActivities(tl, 1000, 60)).toEqual(['short']);
  });

  it('treats exactly one mapped frame as not short', () => {
    // D = 3000, T = 1000: 100 ms interval maps to 100/3 ms = 33.333... ms = exactly one 30 fps frame.
    const tl = mkTimeline(3000, [
      ['one-frame', 0, 100],
      ['rest', 100, 3000],
    ]);
    expect(computeMappedShortActivities(tl, 1000, 30)).toEqual([]);
    // A hair shorter than one frame is reported.
    const tlShort = mkTimeline(3000, [
      ['tiny', 0, 99],
      ['rest', 99, 3000],
    ]);
    expect(computeMappedShortActivities(tlShort, 1000, 30)).toEqual(['tiny']);
  });

  it('shortening the target can create short activities that are fine at 1x', () => {
    // Real annual baseline: one tiny 50 ms activity among normal ones.
    const tl = mkTimeline(REAL_ANNUAL_D, [
      ['a', 0, 1500],
      ['tiny', 1500, 1550],
      ['c', 1550, REAL_ANNUAL_D],
    ]);
    // Adaptive: mapped length equals 50 ms (well above a 33.33 ms frame).
    expect(computeMappedShortActivities(tl, REAL_ANNUAL_D, 30)).toEqual([]);
    // 90 s fixed: 50 ms maps to ~43.4 ms -> still above one 30 fps frame.
    expect(computeMappedShortActivities(tl, 90_000, 30)).toEqual([]);
    // 45 s fixed: 50 ms maps to ~21.7 ms -> shorter than one 30 fps frame.
    expect(computeMappedShortActivities(tl, 45_000, 30)).toEqual(['tiny']);
    // Real 1x budgets (>= 1500 ms) never map below one frame for 30/60 fps.
    const real = mkTimeline(REAL_ANNUAL_D, [
      ['a', 0, 1500],
      ['b', 1500, 3000],
      ['c', 3000, REAL_ANNUAL_D],
    ]);
    expect(computeMappedShortActivities(real, 45_000, 30)).toEqual([]);
    expect(computeMappedShortActivities(real, 30 * 1000, 60)).toEqual([]);
  });

  it('returns an empty list for empty/invalid timelines and targets', () => {
    expect(computeMappedShortActivities(mkTimeline(0, []), 1000, 30)).toEqual([]);
    expect(
      computeMappedShortActivities(mkTimeline(1000, [['a', 0, 1000]]), 0, 30),
    ).toEqual([]);
    expect(
      computeMappedShortActivities(mkTimeline(1000, [['a', 0, 1000]]), NaN, 30),
    ).toEqual([]);
  });
});

describe('mappedActivityDurationMs', () => {
  it('scales intervals proportionally to the target duration', () => {
    expect(mappedActivityDurationMs({ startMs: 0, endMs: 1500 }, REAL_ANNUAL_D, REAL_ANNUAL_D)).toBe(1500);
    expect(
      mappedActivityDurationMs({ startMs: 0, endMs: 1500 }, REAL_ANNUAL_D, 90_000),
    ).toBeCloseTo((1500 / REAL_ANNUAL_D) * 90_000, 9);
    expect(mappedActivityDurationMs({ startMs: 100, endMs: 100 }, 1000, 1000)).toBe(0);
    expect(mappedActivityDurationMs({ startMs: 0, endMs: 1000 }, 0, 1000)).toBe(0);
  });
});

describe('validateDurationSeconds (custom duration input)', () => {
  it('accepts positive integer strings/numbers', () => {
    expect(validateDurationSeconds('90')).toEqual({ ok: true, value: 90 });
    expect(validateDurationSeconds(' 45 ')).toEqual({ ok: true, value: 45 });
    expect(validateDurationSeconds(120)).toEqual({ ok: true, value: 120 });
    expect(validateDurationSeconds('1')).toEqual({ ok: true, value: 1 });
    expect(validateDurationSeconds('3600')).toEqual({ ok: true, value: 3600 });
  });

  it('rejects blank, non-integer, zero and negative values', () => {
    for (const raw of ['', '   ', 'abc', '90.5', '90s', '0', '-5', '-0.5', 0, -5, 90.5, NaN, null, undefined]) {
      const r = validateDurationSeconds(raw as any);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('INVALID_DURATION');
    }
  });

  it('gives a specific message for empty / non-integer / non-positive input', () => {
    const blank = validateDurationSeconds('');
    expect(blank.ok).toBe(false);
    if (!blank.ok) expect(blank.message).toContain('正整数');
    const frac = validateDurationSeconds('90.5');
    expect(frac.ok).toBe(false);
    if (!frac.ok) expect(frac.message).toContain('整数');
    const zero = validateDurationSeconds('0');
    expect(zero.ok).toBe(false);
    if (!zero.ok) expect(zero.message).toContain('大于 0');
  });

  it('rejects durations whose millisecond target exceeds the safe integer range', () => {
    const tooBig = validateDurationSeconds(String(Math.floor(JS_MAX_SAFE_INTEGER / 1000) + 1));
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.message).toContain('过大');
  });
});
