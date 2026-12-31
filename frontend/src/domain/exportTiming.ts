// Export duration / frame timing contract (review spec 3.4). Pure TypeScript: no DOM, no timers.
//
// The export runner compiles the same annual_v1 timeline as the workbench and gets the 1x baseline
// duration `D` (= timeline.durationMs). A duration option then fixes the target duration `T`
// (adaptive: T = D; fixed: T = durationSeconds * 1000) and the frame count is
// `max(2, round(T * fps / 1000))`. Frame k is rendered at cursor `D * k / (N - 1)` so the first
// frame is empty and the final frame shows the complete range regardless of T.
import type { AnnualInterval, AnnualTimeline } from './annualPlayback';

export type ExportDurationMode = 'adaptive' | 'fixed';

export const EXPORT_FPS_OPTIONS: readonly number[] = [30, 60];
export const JS_MAX_SAFE_INTEGER = 9007199254740991;
/** Legacy callers that omit durationMode/durationSeconds keep the old 60 s fixed default. */
export const EXPORT_LEGACY_DEFAULT_DURATION_SECONDS = 60;

export interface ExportTiming {
  durationMode: ExportDurationMode;
  /** Target duration in milliseconds (safe integer). */
  targetDurationMs: number;
  /** Total frames, always >= 2 and a safe integer. */
  frameCount: number;
  /** Requested frame interval in milliseconds: 1000 / fps. */
  frameIntervalMs: number;
  fps: number;
  /** True only for a fixed target shorter than the compiled 1x baseline. */
  fasterThanBaseline: boolean;
}

export type ExportTimingErrorCode =
  | 'EMPTY_TIMELINE'
  | 'INVALID_FPS'
  | 'INVALID_DURATION'
  | 'FRAME_COUNT_OVERFLOW';

export interface ExportTimingError {
  ok: false;
  errorCode: ExportTimingErrorCode;
  message: string;
}

export type ComputeVideoTimingResult =
  | { ok: true; timing: ExportTiming }
  | ExportTimingError;

export interface ComputeVideoTimingInput {
  /** 1x annual timeline duration in milliseconds (D). Must be positive. */
  baselineDurationMs: number;
  durationMode: ExportDurationMode;
  /** Required for fixed mode; ignored for adaptive. Must be a positive integer. */
  durationSeconds?: number | null;
  /** Only 30 or 60 are supported. */
  fps: number;
}

function timingError(errorCode: ExportTimingErrorCode, message: string): ExportTimingError {
  return { ok: false, errorCode, message };
}

function isSafeInteger(value: number): boolean {
  return Number.isFinite(value) && Number.isSafeInteger(value) && value <= JS_MAX_SAFE_INTEGER;
}

/**
 * Resolve the video target duration and frame count.
 *  - adaptive: T = baselineDurationMs
 *  - fixed:    durationSeconds must be a positive integer; T = durationSeconds * 1000
 *  - N = max(2, round(T * fps / 1000)); both T and N must be JavaScript safe integers.
 */
export function computeVideoTiming(input: ComputeVideoTimingInput): ComputeVideoTimingResult {
  const { baselineDurationMs, durationMode, fps } = input;

  if (!EXPORT_FPS_OPTIONS.includes(fps)) {
    return timingError('INVALID_FPS', `帧率仅支持 30 或 60 fps（收到 ${String(fps)}）`);
  }
  if (!Number.isFinite(baselineDurationMs) || baselineDurationMs <= 0) {
    return timingError('EMPTY_TIMELINE', '当前范围没有可回放的轨迹，1× 基准时长为 0');
  }

  let target: number;
  if (durationMode === 'adaptive') {
    target = baselineDurationMs;
  } else if (durationMode === 'fixed') {
    const seconds = input.durationSeconds;
    if (
      seconds == null ||
      typeof seconds !== 'number' ||
      !Number.isFinite(seconds) ||
      !Number.isInteger(seconds) ||
      seconds <= 0
    ) {
      return timingError('INVALID_DURATION', '固定时长必须为正整数秒');
    }
    target = seconds * 1000;
  } else {
    return timingError('INVALID_DURATION', `未知的时长模式：${String(durationMode)}`);
  }

  // Target duration must be a safe integer. A wildly large value also overflows the frame count;
  // report the more specific overflow code when the frame count itself is not a safe integer.
  if (!isSafeInteger(target)) {
    const rawFrameCount = (target * fps) / 1000;
    if (!isSafeInteger(Math.max(2, Math.round(rawFrameCount)))) {
      return timingError(
        'FRAME_COUNT_OVERFLOW',
        `目标时长 ${String(target)} ms 在 ${fps} fps 下产生 ${String(rawFrameCount)} 帧，超出 JavaScript 安全整数范围`,
      );
    }
    return timingError(
      'INVALID_DURATION',
      `目标时长 ${String(target)} ms 超出 JavaScript 安全整数范围（最大 ${JS_MAX_SAFE_INTEGER}）`,
    );
  }
  // Compiled timelines are integer milliseconds; round a fractional baseline defensively.
  if (!Number.isInteger(target)) {
    target = Math.max(1, Math.round(target));
  }

  const rawFrames = (target * fps) / 1000;
  const frameCount = Math.max(2, Math.round(rawFrames));
  if (!isSafeInteger(frameCount)) {
    return timingError(
      'FRAME_COUNT_OVERFLOW',
      `目标时长 ${target} ms 在 ${fps} fps 下产生 ${String(rawFrames)} 帧，超出 JavaScript 安全整数范围`,
    );
  }

  const timing: ExportTiming = {
    durationMode,
    targetDurationMs: target,
    frameCount,
    frameIntervalMs: 1000 / fps,
    fps,
    fasterThanBaseline: durationMode === 'fixed' && target < baselineDurationMs,
  };
  return { ok: true, timing };
}

/**
 * Cursor (baseline milliseconds) for frame k of N: D * k / (N - 1).
 * The first frame is exactly 0 and the final frame is exactly D (no floating point drift at
 * the endpoints). frameCount <= 1 maps to 0.
 */
export function frameCursorMs(
  baselineDurationMs: number,
  frameIndex: number,
  frameCount: number,
): number {
  if (!Number.isFinite(baselineDurationMs) || baselineDurationMs <= 0) return 0;
  if (!Number.isFinite(frameCount) || frameCount <= 1) return 0;
  if (!Number.isFinite(frameIndex)) return 0;
  const k = Math.max(0, Math.min(frameCount - 1, Math.floor(frameIndex)));
  if (k <= 0) return 0;
  if (k >= frameCount - 1) return baselineDurationMs;
  return (baselineDurationMs * k) / (frameCount - 1);
}

/** Mapped length (in target-duration milliseconds) of one activity interval. */
export function mappedActivityDurationMs(
  interval: Pick<AnnualInterval, 'startMs' | 'endMs'>,
  baselineDurationMs: number,
  targetDurationMs: number,
): number {
  if (!(baselineDurationMs > 0) || !(targetDurationMs > 0)) return 0;
  if (!Number.isFinite(baselineDurationMs) || !Number.isFinite(targetDurationMs)) return 0;
  const length = Math.max(0, interval.endMs - interval.startMs);
  return (length / baselineDurationMs) * targetDurationMs;
}

/**
 * Activity ids whose mapped duration under `targetDurationMs` is shorter than one frame
 * (1000 / fps). Used by the export panel to warn 「部分活动可能在相邻帧之间完成」.
 */
export function computeMappedShortActivities(
  timeline: AnnualTimeline,
  targetDurationMs: number,
  fps: number,
): string[] {
  const baseline = timeline?.durationMs ?? 0;
  if (!(baseline > 0) || !(targetDurationMs > 0) || !Number.isFinite(targetDurationMs)) return [];
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const frameMs = 1000 / safeFps;
  const short: string[] = [];
  for (const interval of timeline.intervals) {
    const mapped = mappedActivityDurationMs(interval, baseline, targetDurationMs);
    // "shorter than one frame"; guard the floating point boundary (exactly one frame is not short).
    if (mapped < frameMs - 1e-9) short.push(interval.activityId);
  }
  return short;
}

export type DurationSecondsValidation =
  | { ok: true; value: number }
  | { ok: false; errorCode: 'INVALID_DURATION'; message: string };

/** Panel validation for the custom duration input: blank / non-integer / <= 0 are invalid. */
export function validateDurationSeconds(
  raw: string | number | null | undefined,
): DurationSecondsValidation {
  if (raw == null) {
    return { ok: false, errorCode: 'INVALID_DURATION', message: '请输入自定义时长（正整数秒）' };
  }
  let value: number;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) {
      return { ok: false, errorCode: 'INVALID_DURATION', message: '请输入自定义时长（正整数秒）' };
    }
    value = Number(text);
  } else {
    value = raw;
  }
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    return { ok: false, errorCode: 'INVALID_DURATION', message: '自定义时长必须是整数秒' };
  }
  if (value <= 0) {
    return { ok: false, errorCode: 'INVALID_DURATION', message: '自定义时长必须大于 0 秒' };
  }
  if (value * 1000 > JS_MAX_SAFE_INTEGER) {
    return { ok: false, errorCode: 'INVALID_DURATION', message: '自定义时长过大，超出安全范围' };
  }
  return { ok: true, value };
}
