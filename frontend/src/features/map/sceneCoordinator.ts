// Shared scene plan + scene coordinator.
// ScenePlan wraps the pure camera planner with the presentation -> content cursor mapping and
// per-scene metadata (scene keys, lead-in, segment boundaries). SceneCoordinator owns request
// generations, cancellation, the single offscreen prewarm instance lifecycle and counters.
import type { AnnualSnapshot, RenderState } from '../../domain/renderState';
import {
  buildCameraPlan,
  type CameraPlan,
  type CameraPlannerOptions,
  type CameraState,
  type CameraViewport,
} from './cameraPlanner';
import {
  SceneReadinessAbortedError,
  type ReadinessReport,
  type SceneKey,
  type ScenePhase,
} from './sceneReadiness';

export type { SceneKey, ScenePhase, ReadinessReport };

export interface PlannedScene {
  sceneId: string;
  activityId: string;
  index: number;
  startMs: number;
  endMs: number;
  leadEndMs: number;
  leadMs: number;
  /** Presentation times of intra-activity segment changes (barrier points). */
  segmentBoundaryMs: number[];
  /** Mandatory full-barrier presentation times inside this scene (scene start + segments). */
  barrierTimesMs: number[];
}

export interface PlannedCursor {
  presentationCursorMs: number;
  contentCursorMs: number;
  inLead: boolean;
  sceneId: string;
  sceneIndex: number;
  scene: PlannedScene | null;
  camera: CameraState;
}

export interface ScenePlanOptions {
  camera?: CameraPlannerOptions;
  viewportVersion?: number;
  styleVersion?: string;
  displayCrs?: 'WGS84' | 'GCJ02';
}

export interface ScenePlan {
  snapshotVersion: string;
  viewportVersion: number;
  styleVersion: string;
  displayCrs: 'WGS84' | 'GCJ02';
  durationMs: number;
  viewport: CameraViewport;
  cameraPlan: CameraPlan;
  scenes: PlannedScene[];
  /** Sorted mandatory barrier presentation times (scene starts + segment changes). */
  barrierTimesMs: number[];
  sceneAt(cursorMs: number): PlannedCursor;
  contentCursor(cursorMs: number): number;
  sceneIdAt(cursorMs: number): string;
  sceneIndexAt(cursorMs: number): number;
  keyForScene(sceneId: string, viewportVersion?: number): SceneKey;
  hasBarrierBetween(prevCursorMs: number | null, nextCursorMs: number): boolean;
  nextSceneIdAfter(sceneId: string): string | null;
  representativePosesForScene(sceneId: string | null): CameraState[];
}

export function makeSceneKey(
  plan: Pick<ScenePlan, 'snapshotVersion' | 'viewportVersion' | 'styleVersion' | 'displayCrs'>,
  sceneId: string,
  viewportVersion?: number,
): SceneKey {
  return {
    snapshotVersion: plan.snapshotVersion,
    sceneId,
    viewportVersion: viewportVersion ?? plan.viewportVersion,
    styleVersion: plan.styleVersion,
    displayCrs: plan.displayCrs,
  };
}

export function planScenes(
  snapshot: AnnualSnapshot,
  viewport: CameraViewport,
  opts: ScenePlanOptions = {},
): ScenePlan {
  const cameraPlan = buildCameraPlan(snapshot, viewport, opts.camera || {});
  const intervals = snapshot.timeline.intervals;
  const scenes: PlannedScene[] = intervals.map((iv, index) => {
    const leadEnd = cameraPlan.leadEndMsByActivity[index] ?? iv.startMs;
    const leadMs = Math.max(0, leadEnd - iv.startMs);
    const boundaryOffsets: number[] = [];
    const geom = snapshot.geometryById[iv.activityId];
    const budget = Math.max(0, iv.endMs - iv.startMs);
    const drawSpan = Math.max(0, iv.endMs - leadEnd);
    if (geom && drawSpan > 0) {
      for (let ordinal = 1; ordinal < geom.segmentStartIndices.length; ordinal++) {
        const flatIdx = geom.segmentStartIndices[ordinal];
        const offset = iv.pointOffsetsMs[flatIdx];
        if (!Number.isFinite(offset) || offset <= 0 || offset >= budget) continue;
        boundaryOffsets.push(leadEnd + (offset / budget) * drawSpan);
      }
    }
    boundaryOffsets.sort((a, b) => a - b);
    const uniqueBoundaries = Array.from(
      new Set(boundaryOffsets.map((t) => Math.round(t * 1e6) / 1e6)),
    );
    return {
      sceneId: iv.activityId,
      activityId: iv.activityId,
      index,
      startMs: iv.startMs,
      endMs: iv.endMs,
      leadEndMs: leadEnd,
      leadMs,
      segmentBoundaryMs: uniqueBoundaries,
      // Full barriers are triggered when drawing starts (after the lead-in) and on segment
      // boundaries; the lead-in itself migrates the camera smoothly without a barrier.
      barrierTimesMs: [leadEnd, ...uniqueBoundaries],
    };
  });
  const barrierTimesMs: number[] = [];
  for (const s of scenes) {
    for (const t of s.barrierTimesMs) {
      if (t >= 0 && t <= snapshot.timeline.durationMs) barrierTimesMs.push(t);
    }
  }
  if (scenes.length && snapshot.timeline.durationMs > 0) {
    barrierTimesMs.push(snapshot.timeline.durationMs);
  }
  barrierTimesMs.sort((a, b) => a - b);

  const sceneIndexAt = (cursorMs: number): number => {
    const duration = snapshot.timeline.durationMs;
    if (!(duration > 0) || !intervals.length) return -1;
    const p = Math.max(0, Math.min(duration, cursorMs));
    if (p >= duration) return intervals.length;
    let lo = 0;
    let hi = intervals.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (p < intervals[mid].endMs) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };

  const sceneIdAt = (cursorMs: number): string => {
    const duration = snapshot.timeline.durationMs;
    if (!(duration > 0) || !intervals.length) return 'scope';
    const idx = sceneIndexAt(cursorMs);
    if (idx < 0) return 'scope';
    if (idx >= intervals.length) return 'completed';
    return intervals[idx].activityId;
  };

  const sceneAt = (cursorMs: number): PlannedCursor => {
    const duration = snapshot.timeline.durationMs;
    const p = Math.max(0, Math.min(duration, Number.isFinite(cursorMs) ? cursorMs : 0));
    const mapping = cameraPlan.mapPresentationCursor(p);
    const camera = cameraPlan.evaluate(p);
    const idx = sceneIndexAt(p);
    const scene = idx >= 0 && idx < scenes.length ? scenes[idx] : null;
    const sceneId =
      scene?.sceneId ?? (idx >= intervals.length && intervals.length ? 'completed' : 'scope');
    return {
      presentationCursorMs: p,
      contentCursorMs: mapping.contentCursorMs,
      inLead: mapping.inLead,
      sceneId,
      sceneIndex: idx,
      scene,
      camera,
    };
  };

  const plan: ScenePlan = {
    snapshotVersion: snapshot.version,
    viewportVersion: opts.viewportVersion ?? 0,
    styleVersion: opts.styleVersion ?? '',
    displayCrs: opts.displayCrs ?? 'WGS84',
    durationMs: snapshot.timeline.durationMs,
    viewport: { width: viewport.width, height: viewport.height },
    cameraPlan,
    scenes,
    barrierTimesMs,
    sceneAt,
    contentCursor: (cursorMs: number) => cameraPlan.mapPresentationCursor(cursorMs).contentCursorMs,
    sceneIdAt,
    sceneIndexAt,
    keyForScene: (sceneId: string, viewportVersion?: number) =>
      makeSceneKey(plan, sceneId, viewportVersion),
    hasBarrierBetween: (prevCursorMs: number | null, nextCursorMs: number): boolean => {
      if (prevCursorMs == null) return true;
      if (nextCursorMs < prevCursorMs - 1e-6) return true;
      for (const t of barrierTimesMs) {
        if (t > prevCursorMs + 1e-6 && t <= nextCursorMs + 1e-6) {
          // Exact leadEnd / duration barrier points always trigger; for intra-activity segment
          // boundaries only when the camera viewport really changes (large pan or zoom).
          const onSegmentBoundary = scenes.some(
            (scene) =>
              !scene.barrierTimesMs.slice(0, 1).includes(t) && scene.segmentBoundaryMs.includes(t),
          );
          if (!onSegmentBoundary) return true;
          const a = cameraPlan.evaluate(prevCursorMs);
          const b = cameraPlan.evaluate(nextCursorMs);
          if (Math.abs(b.zoom - a.zoom) >= 0.4) return true;
          const disp = centerDisplacementPx(a, b);
          if (
            Math.abs(disp.dx) > Math.max(1, viewport.width) * 0.15 ||
            Math.abs(disp.dy) > Math.max(1, viewport.height) * 0.15
          ) {
            return true;
          }
        }
      }
      return false;
    },
    nextSceneIdAfter: (sceneId: string): string | null => {
      const idx = scenes.findIndex((s) => s.sceneId === sceneId);
      if (idx < 0) return scenes.length ? scenes[0].sceneId : null;
      return idx + 1 < scenes.length ? scenes[idx + 1].sceneId : null;
    },
    representativePosesForScene: (sceneId: string | null): CameraState[] => {
      if (!sceneId) return cameraPlan.representativePoses();
      const idx = scenes.findIndex((s) => s.sceneId === sceneId);
      if (idx < 0) return [cameraPlan.overview];
      const poses: CameraState[] = [];
      const seen = new Set<string>();
      const push = (c: CameraState) => {
        const key = `${c.center[0].toFixed(4)},${c.center[1].toFixed(4)},${c.zoom.toFixed(2)}`;
        if (seen.has(key)) return;
        seen.add(key);
        poses.push(c);
      };
      const scene = scenes[idx];
      push(cameraPlan.evaluate(scene.leadEndMs));
      push(cameraPlan.evaluate((scene.leadEndMs + scene.endMs) / 2));
      push(cameraPlan.evaluate(Math.max(scene.leadEndMs, scene.endMs - 1e-3)));
      return poses;
    },
  };
  return plan;
}

// ---------------------------------------------------------------------------
// Coordinator (request generations, prewarm lifecycle, counters)
// ---------------------------------------------------------------------------

export interface PrewarmTask {
  sceneId: string;
  promise: Promise<ReadinessReport>;
  dispose: () => void;
}

export interface CoordinatorStats {
  waitSceneCount: number;
  warmHitCount: number;
  mainSceneRecheckCount: number;
  staleRequestIgnoredCount: number;
  filterApplyCount: number;
  visibleLabelNames: string[];
  bufferWallMs: number;
  sceneWaitWallMs: number;
  prewarmStartCount: number;
  prewarmDisposeCount: number;
}

export interface CoordinatorOptions {
  onPhase?: (phase: ScenePhase) => void;
}

export class SceneCoordinator {
  private seq = 0;
  private controller: AbortController | null = null;
  private activeKey: SceneKey | null = null;
  private committedKey: SceneKey | null = null;
  private phase: ScenePhase = 'paused';
  private prewarm: (PrewarmTask & { ready: boolean; failed: boolean }) | null = null;
  private stats: CoordinatorStats = {
    waitSceneCount: 0,
    warmHitCount: 0,
    mainSceneRecheckCount: 0,
    staleRequestIgnoredCount: 0,
    filterApplyCount: 0,
    visibleLabelNames: [],
    bufferWallMs: 0,
    sceneWaitWallMs: 0,
    prewarmStartCount: 0,
    prewarmDisposeCount: 0,
  };

  constructor(private readonly opts: CoordinatorOptions = {}) {}

  getPhase(): ScenePhase {
    return this.phase;
  }

  setPhase(phase: ScenePhase): void {
    if (this.phase === phase) return;
    this.phase = phase;
    this.opts.onPhase?.(phase);
  }

  getCurrentSeq(): number {
    return this.seq;
  }

  getActiveKey(): SceneKey | null {
    return this.activeKey;
  }

  getCommittedKey(): SceneKey | null {
    return this.committedKey;
  }

  /** Start a new request generation; aborts any previous wait and invalidates its callbacks. */
  beginRequest(key: SceneKey, phase: ScenePhase = 'preparing'): { seq: number; signal: AbortSignal } {
    this.controller?.abort();
    this.controller = new AbortController();
    this.seq += 1;
    this.activeKey = key;
    this.setPhase(phase);
    return { seq: this.seq, signal: this.controller.signal };
  }

  isCurrent(seq: number, key?: SceneKey): boolean {
    if (seq !== this.seq) return false;
    if (!this.controller || this.controller.signal.aborted) return false;
    if (key && this.activeKey) {
      return (
        key.sceneId === this.activeKey.sceneId &&
        key.snapshotVersion === this.activeKey.snapshotVersion &&
        key.styleVersion === this.activeKey.styleVersion &&
        key.displayCrs === this.activeKey.displayCrs
      );
    }
    return true;
  }

  noteStaleRequest(): void {
    this.stats.staleRequestIgnoredCount += 1;
  }

  /** Commit a presented scene only if the request generation is still the latest one. */
  commitPresented(seq: number, key: SceneKey, report: ReadinessReport | null, waitMs: number): boolean {
    if (!this.isCurrent(seq, key)) {
      this.stats.staleRequestIgnoredCount += 1;
      return false;
    }
    if (report) {
      this.stats.waitSceneCount += 1;
      this.stats.mainSceneRecheckCount += 1;
      this.stats.sceneWaitWallMs += Math.max(0, Math.round(waitMs));
      this.stats.filterApplyCount += report.filterApplyCount;
      if (report.visibleLabelNames.length) {
        this.stats.visibleLabelNames = report.visibleLabelNames.slice();
      }
    }
    this.committedKey = key;
    return true;
  }

  markBufferingStarted(): void {
    this.setPhase('buffering');
  }

  markPreparing(): void {
    this.setPhase('preparing');
  }

  markDrawing(): void {
    this.setPhase('drawing');
  }

  markCompleted(): void {
    this.setPhase('completed');
  }

  markFailed(): void {
    this.setPhase('failed');
  }

  addBufferWallMs(ms: number): void {
    this.stats.bufferWallMs += Math.max(0, Math.round(ms));
  }

  beginPrewarm(task: PrewarmTask, onError?: (err: unknown) => void): boolean {
    // At most one prewarmed next scene; same scene is not restarted.
    if (this.prewarm && !this.prewarm.failed && this.prewarm.sceneId === task.sceneId) return false;
    this.disposePrewarm();
    const entry = { ...task, ready: false, failed: false };
    this.prewarm = entry;
    this.stats.prewarmStartCount += 1;
    task.promise.then(
      () => {
        if (this.prewarm === entry) entry.ready = true;
        else {
          // Request was cancelled/replaced while warming: release late instance.
          try {
            task.dispose();
          } catch {
            /* ignore */
          }
          this.stats.prewarmDisposeCount += 1;
        }
      },
      (err) => {
        if (this.prewarm !== entry) {
          try {
            task.dispose();
          } catch {
            /* ignore */
          }
          this.stats.prewarmDisposeCount += 1;
          return;
        }
        if (err instanceof SceneReadinessAbortedError) {
          entry.failed = true;
          return;
        }
        entry.failed = true;
        onError?.(err);
      },
    );
    return true;
  }

  /** Returns true when a matching prewarm completed. Main viewport still requires its own check. */
  consumePrewarm(sceneId: string): boolean {
    if (!this.prewarm || this.prewarm.sceneId !== sceneId) return false;
    const hit = this.prewarm.ready && !this.prewarm.failed;
    if (hit) this.stats.warmHitCount += 1;
    return hit;
  }

  hasPrewarm(): boolean {
    return !!this.prewarm;
  }

  prewarmSceneId(): string | null {
    return this.prewarm?.sceneId ?? null;
  }

  prewarmReady(sceneId: string): boolean {
    return !!this.prewarm && this.prewarm.sceneId === sceneId && this.prewarm.ready && !this.prewarm.failed;
  }

  disposePrewarm(): void {
    if (!this.prewarm) return;
    const task = this.prewarm;
    this.prewarm = null;
    try {
      task.dispose();
    } catch {
      /* ignore */
    }
    this.stats.prewarmDisposeCount += 1;
  }

  getStats(): CoordinatorStats {
    return {
      ...this.stats,
      visibleLabelNames: this.stats.visibleLabelNames.slice(),
    };
  }

  cancelActive(): void {
    this.controller?.abort();
    this.controller = null;
    this.activeKey = null;
  }

  dispose(): void {
    this.cancelActive();
    this.disposePrewarm();
    this.phase = 'paused';
  }
}

/** Convenience: does this frame need a full scene barrier given a previous presented cursor? */
function mercatorYN(lat: number): number {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2;
}

export function centerDisplacementPx(
  prev: CameraState,
  next: CameraState,
): { dx: number; dy: number } {
  const scale = 512 * 2 ** prev.zoom;
  let dLon = next.center[0] - prev.center[0];
  dLon = ((((dLon + 180) % 360) + 360) % 360) - 180;
  return {
    dx: (dLon / 360) * scale,
    dy: (mercatorYN(next.center[1]) - mercatorYN(prev.center[1])) * scale,
  };
}

export function frameNeedsSceneBarrier(
  plan: ScenePlan,
  prevPresentedCursorMs: number | null,
  nextPresentationCursorMs: number,
  prevCamera: CameraState | null,
  nextCamera: CameraState,
  viewport: CameraViewport,
): boolean {
  if (prevPresentedCursorMs == null) return true;
  if (plan.hasBarrierBetween(prevPresentedCursorMs, nextPresentationCursorMs)) return true;
  // Smooth lead-in migration frames never require a full barrier; the barrier runs at leadEnd.
  if (plan.sceneAt(nextPresentationCursorMs).inLead) return false;
  if (!prevCamera) return true;
  if (Math.abs(nextCamera.zoom - prevCamera.zoom) >= 0.75) return true;
  const { dx, dy } = centerDisplacementPx(prevCamera, nextCamera);
  return Math.abs(dx) > viewport.width * 0.35 || Math.abs(dy) > viewport.height * 0.35;
}

export type { RenderState };
