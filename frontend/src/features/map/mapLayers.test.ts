// Unit tests for the four semantic track layers (new review spec 3.3).
import { describe, expect, it } from 'vitest';
import type { ActivityItem, TrackPointData, TrackResponse } from '../../shared/types/api';
import {
  computeRenderState,
  prepareAnnualSnapshot,
} from '../../domain/renderState';
import {
  LAYER_IDS,
  SOURCE_IDS,
  TRACK_STYLE,
  addTrackLayersToMap,
  buildLayerFeatureCollections,
  createTrackLayerUpdateState,
  updateTrackLayersOnMap,
} from './mapLayers';

function point(ts: number, lon: number, lat: number): TrackPointData {
  return {
    timestampUtcMs: ts,
    latitudeWgs84: lat,
    longitudeWgs84: lon,
    speedMps: 5,
    altitudeM: 10,
    heartRateBpm: 120,
    cadenceRpm: 80,
    powerW: null,
    temperatureC: 18,
    distanceM: null,
    cumulativeAscentM: null,
    qualityFlags: [],
  };
}

const START = Date.UTC(2026, 2, 1, 1, 0, 0);

function buildSnapshot() {
  const activity: ActivityItem = {
    id: 'g1',
    fileName: 'g1.fit',
    startTimeUtcMs: START,
    endTimeUtcMs: START + 3600_000,
    localStartDate: '2026-03-01',
    classification: 'OUTDOOR_TRACK',
    distanceM: 1000,
    ascentM: 10,
    movingTimeS: 300,
    summarySource: 'session',
    availableMetrics: ['speed'],
    pointCount: 6,
    segmentCount: 2,
  };
  const track: TrackResponse = {
    formatVersion: 1,
    activityId: 'g1',
    coordinateReference: 'WGS84',
    segments: [
      {
        segmentIndex: 0,
        points: [
          point(START, 118.70, 32.0),
          point(START + 5000, 118.701, 32.001),
          point(START + 10000, 118.702, 32.002),
        ],
      },
      {
        segmentIndex: 1,
        points: [
          point(START + 60000, 118.80, 32.1),
          point(START + 65000, 118.801, 32.101),
          point(START + 70000, 118.802, 32.102),
        ],
      },
    ],
  };
  return prepareAnnualSnapshot({
    scope: { year: 2026, months: [] },
    activities: [activity],
    tracksById: { g1: track },
  });
}

const OPTS = { displayCrs: 'WGS84', convertedLookup: null, lineScale: 1 };

class FakeMap {
  sources = new Map<string, any>();
  layers = new Map<string, any>();
  getSource(id: string) {
    return this.sources.get(id);
  }
  getLayer(id: string) {
    return this.layers.get(id);
  }
  addSource(id: string, spec: any) {
    const entry = {
      data: spec.data,
      setDataCalls: 0,
      setData: (data: any) => {
        entry.data = data;
        entry.setDataCalls += 1;
      },
    };
    this.sources.set(id, entry);
    return this;
  }
  addLayer(layer: any) {
    this.layers.set(layer.id, layer);
    return this;
  }
}

describe('track layer semantics and styling', () => {
  it('defines history, current context, yellow progress and two point layers with spec colours', () => {
    const map = new FakeMap() as any;
    addTrackLayersToMap(map);
    expect([...map.layers.keys()]).toEqual([
      LAYER_IDS.history,
      LAYER_IDS.currentContext,
      LAYER_IDS.currentProgressHalo,
      LAYER_IDS.currentProgress,
      LAYER_IDS.currentPoint,
      LAYER_IDS.currentPointCore,
    ]);
    expect(map.layers.get(LAYER_IDS.history).paint['line-color']).toBe(TRACK_STYLE.history.color);
    expect(map.layers.get(LAYER_IDS.currentContext).paint['line-color']).toBe(
      TRACK_STYLE.currentContext.color,
    );
    expect(map.layers.get(LAYER_IDS.currentProgress).paint['line-color']).toBe(
      TRACK_STYLE.currentProgress.color,
    );
    expect(map.layers.get(LAYER_IDS.currentProgress).paint['line-width']).toBe(5);
    expect(map.layers.get(LAYER_IDS.currentProgressHalo).paint['line-opacity']).toBeLessThan(0.5);
    expect(map.layers.get(LAYER_IDS.currentPoint).type).toBe('circle');
    expect(map.layers.get(LAYER_IDS.currentPointCore).paint['circle-color']).toBe('#FFF4A6');
    expect(map.layers.get(LAYER_IDS.currentPointCore).paint['circle-stroke-color']).toBe('#FFD13B');
    // Every route source exists; the point source is separate so the dot never becomes a line.
    expect([...map.sources.keys()]).toEqual([
      SOURCE_IDS.history,
      SOURCE_IDS.currentContext,
      SOURCE_IDS.currentProgress,
      SOURCE_IDS.currentPoint,
    ]);
  });

  it('shows full context + point at start, yellow prefix while riding, and clears context at end', () => {
    const snapshot = buildSnapshot();
    const D = snapshot.timeline.durationMs;
    const mk = (cursor: number) =>
      computeRenderState(
        { cursorMs: cursor, speed: 1, isPlaying: false, selectedActivityId: null },
        snapshot,
      );
    const at0 = mk(0);
    const fc0 = buildLayerFeatureCollections(at0, OPTS);
    expect(fc0.historyFc.features).toHaveLength(0);
    expect(fc0.contextFc.features).toHaveLength(2);
    expect(fc0.progressFc.features).toHaveLength(0);
    expect(fc0.pointFc.features).toHaveLength(1);
    expect(at0.currentRideActive).toBe(false);
    expect(fc0.pointFc.features[0].geometry).toEqual({ type: 'Point', coordinates: [118.70, 32.0] });

    const mid = mk(Math.max(1, D - 1));
    const fcMid = buildLayerFeatureCollections(mid, OPTS);
    expect(fcMid.historyFc.features).toHaveLength(0);
    expect(fcMid.contextFc.features).toHaveLength(2);
    expect(fcMid.progressFc.features).toHaveLength(2);
    expect(fcMid.pointFc.features).toHaveLength(1);
    // Split segments stay split: each feature carries only coordinates from one cache segment
    // (the last point of the activity may still be one sample ahead at D-1).
    for (const f of [...fcMid.contextFc.features, ...fcMid.progressFc.features]) {
      const coords = f.geometry.coordinates;
      expect(coords.length).toBeGreaterThanOrEqual(2);
      expect(coords.length).toBeLessThanOrEqual(3);
      const allFirst = coords.every((c: number[]) => c[0] < 118.71);
      const allSecond = coords.every((c: number[]) => c[0] > 118.79);
      expect(allFirst || allSecond).toBe(true);
    }
    expect(mid.currentRideActive).toBe(true);

    const end = mk(D);
    const fcEnd = buildLayerFeatureCollections(end, OPTS);
    expect(fcEnd.historyFc.features).toHaveLength(2);
    expect(fcEnd.contextFc.features).toHaveLength(0);
    expect(fcEnd.progressFc.features).toHaveLength(0);
    expect(fcEnd.pointFc.features).toHaveLength(0);
    expect(end.currentRideActive).toBe(false);
    expect(end.currentProgressPoint).toBeNull();
  });

  it('updates only changed sources and never overwrites history on a point change', () => {
    const snapshot = buildSnapshot();
    const D = snapshot.timeline.durationMs;
    const mk = (cursor: number) =>
      computeRenderState(
        { cursorMs: cursor, speed: 1, isPlaying: false, selectedActivityId: null },
        snapshot,
      );
    const map = new FakeMap() as any;
    const state = createTrackLayerUpdateState();
    const rs0 = mk(0);
    const first = updateTrackLayersOnMap(map, rs0, OPTS, state);
    expect(first.historySetData).toBe(true);
    expect(first.contextSetData).toBe(true);
    expect(first.pointSetData).toBe(true);
    expect(first.progressSetData).toBe(true);

    const rs1 = mk(Math.max(1, D - 1));
    const second = updateTrackLayersOnMap(map, rs1, OPTS, state);
    expect(second.historySetData).toBe(false);
    expect(second.contextSetData).toBe(false);
    expect(second.progressSetData).toBe(true);
    expect(second.pointSetData).toBe(true);
    expect(map.sources.get(SOURCE_IDS.history).setDataCalls).toBe(1);
    expect(map.sources.get(SOURCE_IDS.currentContext).setDataCalls).toBe(1);
    expect(map.sources.get(SOURCE_IDS.currentProgress).setDataCalls).toBe(2);
    expect(map.sources.get(SOURCE_IDS.currentPoint).setDataCalls).toBe(2);
    expect(map.sources.get(SOURCE_IDS.currentPoint).data.features).toHaveLength(1);

    const rsEnd = mk(D);
    const third = updateTrackLayersOnMap(map, rsEnd, OPTS, state);
    expect(third.historySetData).toBe(true);
    expect(third.contextSetData).toBe(true);
    expect(third.progressSetData).toBe(true);
    expect(third.pointSetData).toBe(true);
    expect(map.sources.get(SOURCE_IDS.currentContext).data.features).toHaveLength(0);
    expect(map.sources.get(SOURCE_IDS.currentPoint).data.features).toHaveLength(0);
  });

  it('applies the GCJ02 lookup to every layer and the progress point', () => {
    const snapshot = buildSnapshot();
    const rs = computeRenderState(
      { cursorMs: 0, speed: 1, isPlaying: false, selectedActivityId: null },
      snapshot,
    );
    const lookup = new Map<string, number[]>([
      ['32.0000000,118.7000000', [118.705, 32.005]],
      ['32.0010000,118.7010000', [118.706, 32.006]],
      ['32.0020000,118.7020000', [118.707, 32.007]],
    ]);
    const fc = buildLayerFeatureCollections(rs, {
      displayCrs: 'GCJ02',
      convertedLookup: lookup,
      lineScale: 1,
    });
    expect(fc.contextFc.features[0].geometry.coordinates[0]).toEqual([118.705, 32.005]);
    expect(fc.pointFc.features[0].geometry.coordinates).toEqual([118.705, 32.005]);
  });
});
