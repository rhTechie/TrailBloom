// Scene plan + coordinator tests: presentation/content mapping, barrier detection, stale
// request rejection, single prewarm lifecycle and counters.
import { describe, expect, it } from 'vitest';
import type { ActivityItem, TrackPointData, TrackResponse } from '../../shared/types/api';
import { prepareAnnualSnapshot } from '../../domain/renderState';
import {
  SceneCoordinator,
  frameNeedsSceneBarrier,
  planScenes,
  type PrewarmTask,
} from './sceneCoordinator';
import type { ReadinessReport } from './sceneReadiness';

const VIEWPORT = { width: 1084, height: 632 };

function point(ts: number, lon: number, lat: number): TrackPointData {
  return {
    timestampUtcMs: ts,
    latitudeWgs84: lat,
    longitudeWgs84: lon,
    speedMps: 6,
    altitudeM: 20,
    heartRateBpm: 120,
    cadenceRpm: 80,
    powerW: null,
    temperatureC: 18,
    distanceM: null,
    cumulativeAscentM: null,
    qualityFlags: [],
  };
}

function act(id: string, date: string, start: number): ActivityItem {
  return {
    id,
    fileName: `${id}.fit`,
    startTimeUtcMs: start,
    endTimeUtcMs: start + 3600_000,
    localStartDate: date,
    classification: 'OUTDOOR_TRACK',
    distanceM: 4000,
    ascentM: 40,
    movingTimeS: 900,
    summarySource: 'session',
    availableMetrics: ['speed'],
    pointCount: 10,
    segmentCount: 1,
  };
}

function makePlan() {
  const start = Date.UTC(2026, 2, 1, 1, 0, 0);
  const a1 = act('a1', '2026-03-01', start);
  const a2 = act('a2', '2026-03-02', start + 86400_000);
  const t1: TrackResponse = {
    formatVersion: 1,
    activityId: 'a1',
    coordinateReference: 'WGS84',
    segments: [
      {
        segmentIndex: 0,
        points: Array.from({ length: 8 }, (_, i) => point(start + i * 5000, 118.7 + i * 0.002, 32.0 + i * 0.001)),
      },
      {
        segmentIndex: 1,
        points: [
          point(start + 60_000, 118.92, 32.25),
          point(start + 65_000, 118.921, 32.251),
          point(start + 70_000, 118.922, 32.252),
        ],
      },
    ],
  };
  const t2: TrackResponse = {
    formatVersion: 1,
    activityId: 'a2',
    coordinateReference: 'WGS84',
    segments: [
      {
        segmentIndex: 0,
        points: Array.from({ length: 6 }, (_, i) => point(start + 86400_000 + i * 5000, 118.85 + i * 0.002, 32.1 + i * 0.001)),
      },
    ],
  };
  const snapshot = prepareAnnualSnapshot({
    scope: { year: 2026, months: [] },
    activities: [a1, a2],
    tracksById: { a1: t1, a2: t2 },
  });
  const plan = planScenes(snapshot, VIEWPORT, {
    viewportVersion: 2,
    styleVersion: 'style-v1',
    displayCrs: 'WGS84',
  });
  return { snapshot, plan };
}

function readyReport(key: any, labels: ReadinessReport['labels'] = 'ready'): ReadinessReport {
  return {
    key,
    cameraApplied: true,
    basemapReady: true,
    labels,
    sourceVersions: {},
    renderedLabels: ['南京市', '鼓楼区'],
    prepareElapsedMs: 120,
    visibleLabelNames: ['南京市', '鼓楼区'],
    labelCandidates: 5,
    labelSelected: 4,
    labelSuppressed: 2,
    glyphFailure: null,
    filterApplyCount: 3,
    filterUpdates: 3,
    labelRetries: 0,
    basemapRetries: 0,
    tileEvents: 2,
    idleEvents: 1,
  };
}

describe('planScenes', () => {
  it('maps presentation cursors to content cursors and exposes scene keys', () => {
    const { snapshot, plan } = makePlan();
    expect(plan.scenes).toHaveLength(2);
    const s0 = plan.scenes[0];
    expect(s0.leadMs).toBeGreaterThan(0);
    expect(s0.leadMs).toBeLessThanOrEqual(250);
    const midLead = plan.sceneAt(s0.startMs + s0.leadMs / 2);
    expect(midLead.inLead).toBe(true);
    expect(midLead.sceneId).toBe('a1');
    expect(midLead.contentCursorMs).toBeLessThanOrEqual(s0.startMs);
    const drawing = plan.sceneAt(s0.leadEndMs + 10);
    expect(drawing.inLead).toBe(false);
    expect(drawing.contentCursorMs).toBeGreaterThan(s0.startMs);
    const end = plan.sceneAt(plan.durationMs);
    expect(end.sceneId).toBe('completed');
    expect(end.contentCursorMs).toBe(plan.durationMs);
    const key = plan.keyForScene(s0.sceneId, 3);
    expect(key).toEqual({
      snapshotVersion: snapshot.version,
      sceneId: s0.sceneId,
      viewportVersion: 3,
      styleVersion: 'style-v1',
      displayCrs: 'WGS84',
    });
    expect(plan.nextSceneIdAfter(s0.sceneId)).toBe(s0.sceneId === 'a1' ? 'a2' : null);
  });

  it('requires barriers for new activities and large segment migrations, not nearby frames', () => {
    const { plan } = makePlan();
    const s0 = plan.scenes[0];
    expect(plan.scenes[0].segmentBoundaryMs.length).toBeGreaterThan(0);
    // Nearby ordinary frame inside the first segment: no barrier.
    expect(plan.hasBarrierBetween(s0.startMs + 400, s0.startMs + 450)).toBe(false);
    // Entering the next activity's lead-in migrates smoothly (no barrier yet); the full
    // barrier fires at leadEnd when the destination viewport and first route point are ready.
    const s1 = plan.scenes[1];
    expect(plan.hasBarrierBetween(s1.startMs - 1, s1.startMs + 1)).toBe(false);
    expect(plan.hasBarrierBetween(s1.leadEndMs - 2, s1.leadEndMs + 2)).toBe(true);
    // Segment boundaries are recorded as barrier candidates in plan metadata.
    const boundary = s0.segmentBoundaryMs[0];
    expect(boundary).toBeGreaterThan(s0.leadEndMs);
    expect(plan.barrierTimesMs).toContain(boundary);
    // Lead-in frames never trigger the per-frame zoom/pan barrier.
    const leadMid = s1.startMs + s1.leadMs / 2;
    const leadPrevCam = plan.cameraPlan.evaluate(s1.startMs);
    const leadMidCam = plan.cameraPlan.evaluate(leadMid);
    expect(frameNeedsSceneBarrier(plan, s1.startMs, leadMid, leadPrevCam, leadMidCam, VIEWPORT)).toBe(false);
    // A large zoom change on an ordinary (non-lead) frame still triggers it.
    const drawA = s0.leadEndMs + 100;
    const zoomed = { ...plan.cameraPlan.evaluate(drawA), zoom: plan.cameraPlan.evaluate(drawA).zoom + 1 };
    expect(
      frameNeedsSceneBarrier(plan, drawA, drawA + 10, plan.cameraPlan.evaluate(drawA), zoomed, VIEWPORT),
    ).toBe(true);
  });

  it('frameNeedsSceneBarrier handles first frame, large zoom and leaving viewport', () => {
    const { plan } = makePlan();
    const cam = plan.cameraPlan.evaluate(plan.scenes[0].leadEndMs);
    expect(frameNeedsSceneBarrier(plan, null, 0, null, cam, VIEWPORT)).toBe(true);
    const far = { ...cam, center: [cam.center[0] + 1, cam.center[1]] as [number, number] };
    expect(frameNeedsSceneBarrier(plan, 500, 510, cam, far, VIEWPORT)).toBe(true);
    const zoomed = { ...cam, zoom: cam.zoom + 1 };
    expect(frameNeedsSceneBarrier(plan, 500, 510, cam, zoomed, VIEWPORT)).toBe(true);
    const tiny = { ...cam, center: [cam.center[0] + 0.00005, cam.center[1]] as [number, number] };
    expect(frameNeedsSceneBarrier(plan, 400, 420, cam, tiny, VIEWPORT)).toBe(false);
  });
});

describe('SceneCoordinator', () => {
  it('aborts previous requests and ignores stale completions (no state overwrite)', () => {
    const coord = new SceneCoordinator();
    const keyA = makePlan().plan.keyForScene('a1');
    const keyB = { ...keyA, sceneId: 'a2' };
    const first = coord.beginRequest(keyA, 'preparing');
    expect(coord.isCurrent(first.seq, keyA)).toBe(true);
    const second = coord.beginRequest(keyB, 'preparing');
    expect(first.signal.aborted).toBe(true);
    expect(coord.isCurrent(first.seq, keyA)).toBe(false);
    // Stale completion for A is ignored and counted.
    expect(coord.commitPresented(first.seq, keyA, readyReport(keyA), 500)).toBe(false);
    expect(coord.getStats().staleRequestIgnoredCount).toBe(1);
    expect(coord.getCommittedKey()).toBeNull();
    // Current completion for B commits metrics/report.
    expect(coord.commitPresented(second.seq, keyB, readyReport(keyB), 120)).toBe(true);
    const stats = coord.getStats();
    expect(stats.waitSceneCount).toBe(1);
    expect(stats.mainSceneRecheckCount).toBe(1);
    expect(stats.filterApplyCount).toBe(3);
    expect(stats.visibleLabelNames).toEqual(['南京市', '鼓楼区']);
    expect(coord.getCommittedKey()?.sceneId).toBe('a2');
    coord.dispose();
    expect(second.signal.aborted).toBe(true);
  });

  it('keeps at most one prewarm, counts warm hits only on matching ready task, and disposes on cancel', async () => {
    const coord = new SceneCoordinator();
    let disposed1 = 0;
    let disposed2 = 0;
    let resolve1!: (r: ReadinessReport) => void;
    let resolve2!: (r: ReadinessReport) => void;
    const key1 = makePlan().plan.keyForScene('a1');
    const key2 = makePlan().plan.keyForScene('a2');
    const task1: PrewarmTask = {
      sceneId: 'a1',
      promise: new Promise((res) => {
        resolve1 = res;
      }),
      dispose: () => {
        disposed1 += 1;
      },
    };
    expect(coord.beginPrewarm(task1)).toBe(true);
    // Same scene does not restart while pending.
    expect(coord.beginPrewarm(task1)).toBe(false);
    // Starting a different scene disposes the previous prewarm instance.
    const task2: PrewarmTask = {
      sceneId: 'a2',
      promise: new Promise((res) => {
        resolve2 = res;
      }),
      dispose: () => {
        disposed2 += 1;
      },
    };
    expect(coord.beginPrewarm(task2)).toBe(true);
    expect(disposed1).toBe(1);
    // Late resolution of replaced prewarm disposes it and never marks ready.
    resolve1(readyReport(key1));
    await Promise.resolve();
    expect(coord.prewarmReady('a1')).toBe(false);
    expect(disposed1).toBe(2);
    expect(coord.consumePrewarm('a1')).toBe(false);
    resolve2(readyReport(key2));
    await Promise.resolve();
    expect(coord.prewarmReady('a2')).toBe(true);
    // Warm hit is only a cache hint; main viewport still needs its own check (done by caller).
    expect(coord.consumePrewarm('a2')).toBe(true);
    expect(coord.getStats().warmHitCount).toBe(1);
    expect(coord.consumePrewarm('a2')).toBe(true);
    coord.disposePrewarm();
    expect(disposed2).toBe(1);
    expect(coord.getStats().warmHitCount).toBe(2);
    coord.dispose();
  });

  it('tracks buffer wall time', () => {
    const coord = new SceneCoordinator();
    coord.addBufferWallMs(1234);
    coord.addBufferWallMs(16);
    expect(coord.getStats().bufferWallMs).toBe(1250);
  });
});
