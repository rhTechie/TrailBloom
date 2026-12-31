// Unit tests for the two-card dark export overlay (updated for missing-value hiding, terminal
// current-card removal and compact single-line attribution).
import { describe, expect, it } from 'vitest';
import type { ActivityItem, TrackPointData, TrackResponse } from '../../shared/types/api';
import { computeRenderState, prepareAnnualSnapshot } from '../../domain/renderState';
import {
  OVERLAY_CARD_BG,
  OVERLAY_VERSION,
  buildOverlayModel,
  computeOverlaySizes,
  drawExportCanvasOverlay,
  type OverlayOptions,
} from './canvasOverlay';

const START = Date.UTC(2026, 2, 13, 11, 45, 0);

function point(i: number, opts: { hr?: number | null; power?: number | null } = {}): TrackPointData {
  return {
    timestampUtcMs: START + i * 5000,
    latitudeWgs84: 32.0 + i * 0.001,
    longitudeWgs84: 118.70 + i * 0.001,
    speedMps: 6,
    altitudeM: 42,
    heartRateBpm: opts.hr === undefined ? 128 : opts.hr,
    cadenceRpm: i === 0 ? 0 : 82,
    powerW: opts.power === undefined ? null : opts.power,
    temperatureC: 18,
    distanceM: null,
    cumulativeAscentM: null,
    qualityFlags: [],
  };
}

function makeSnapshot(opts: { power?: boolean; months?: string[]; ascent?: number | null } = {}) {
  const points: TrackPointData[] = [];
  for (let i = 0; i < 6; i++) {
    points.push(
      point(i, {
        hr: i === 1 ? null : 128,
        power: i === 1 ? 196 : null,
      }),
    );
  }
  const activity: ActivityItem = {
    id: 'o1',
    fileName: 'o1.fit',
    startTimeUtcMs: START,
    endTimeUtcMs: START + 3600_000,
    localStartDate: '2026-03-13',
    classification: 'OUTDOOR_TRACK',
    distanceM: 5000,
    ascentM: opts.ascent === undefined ? 50 : opts.ascent,
    movingTimeS: 1200,
    summarySource: 'session',
    availableMetrics: opts.power
      ? ['speed', 'altitude', 'heartRate', 'cadence', 'power', 'temperature']
      : ['speed', 'altitude', 'heartRate', 'cadence', 'temperature'],
    pointCount: 6,
    segmentCount: 1,
  };
  const track: TrackResponse = {
    formatVersion: 1,
    activityId: 'o1',
    coordinateReference: 'WGS84',
    segments: [{ segmentIndex: 0, points }],
  };
  return prepareAnnualSnapshot({
    scope: { year: 2026, months: opts.months ?? [] },
    activities: [activity],
    tracksById: { o1: track },
  });
}

function atCursor(snapshot: ReturnType<typeof makeSnapshot>, cursorMs: number) {
  return computeRenderState(
    { cursorMs, speed: 1, isPlaying: false, selectedActivityId: null },
    snapshot,
  );
}

function cursorForPoint(snapshot: ReturnType<typeof makeSnapshot>, index: number): number {
  const iv = snapshot.timeline.intervals[0];
  return iv.startMs + (iv.pointOffsetsMs[index] ?? 0) + 0.001;
}

const BASE_OPTS: OverlayOptions = {
  width: 1920,
  height: 1080,
  title: '2026 年度骑行',
  rangeLabel: '2026 年 03 月',
  attribution: '<a href="https://openfreemap.org">OpenFreeMap</a> © OpenMapTiles © OpenStreetMap',
  timezone: 'Asia/Shanghai',
};

class FakeCtx {
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 0;
  font = '';
  textAlign = '';
  textBaseline = '';
  shadowColor = '';
  shadowBlur = 0;
  shadowOffsetY = 0;
  texts: Array<{ text: string; font: string; fillStyle: string }> = [];
  fills: string[] = [];
  strokes = 0;
  measureText(text: string) {
    const m = /(\d+(?:\.\d+)?)px/.exec(this.font);
    const size = m ? Number(m[1]) : 16;
    return { width: text.length * size * 0.62 } as TextMetrics;
  }
  fillText(text: string, _x: number, _y: number) {
    this.texts.push({ text: String(text), font: this.font, fillStyle: this.fillStyle });
  }
  beginPath() {}
  closePath() {}
  moveTo() {}
  arc() {}
  arcTo() {}
  fill() {
    this.fills.push(this.fillStyle);
  }
  stroke() {
    this.strokes += 1;
  }
  save() {}
  restore() {}
  fillRect() {}
  drawImage() {}
}

function item(model: any, key: string) {
  return model.current.items.find((i: any) => i.key === key);
}

describe('overlay content model (shared RenderState + metricPresentation)', () => {
  it('shows only real finite current items, keeps zeros and omits missing label+unit', () => {
    const snapshot = makeSnapshot();
    const rs = atCursor(snapshot, cursorForPoint(snapshot, 0));
    const model = buildOverlayModel(rs, BASE_OPTS);
    expect(model.version).toBe(OVERLAY_VERSION);
    expect(model.current.visible).toBe(true);
    expect(model.current.heading).toBe('当前骑行');
    expect(model.current.dateText).toBe('2026-03-13 19:45');
    expect(item(model, 'distanceM')).toMatchObject({ value: '0.00', unit: 'km' });
    expect(item(model, 'movingTimeS')?.value).toBe('00:00:00');
    expect(item(model, 'speed')).toMatchObject({ value: '21.6', unit: 'km/h' });
    expect(item(model, 'altitude')).toMatchObject({ value: '42.0', unit: 'm' });
    expect(item(model, 'heartRate')).toMatchObject({ value: '128', unit: 'bpm' });
    // Real zero cadence is retained.
    expect(item(model, 'cadence')).toMatchObject({ value: '0', unit: 'rpm' });
    expect(item(model, 'temperature')).toMatchObject({ value: '18', unit: '°C' });
    // Missing ascent (pending / not finite) omits label, value and unit entirely.
    expect(item(model, 'ascentM')).toBeUndefined();
    expect(model.current.items.some((i) => i.label === '当前爬升')).toBe(false);
    // Activity without power is not shown as 0 W.
    expect(item(model, 'power')).toBeUndefined();
    const allValues = model.current.items.map((i) => `${i.value}${i.unit || ''}`).join('|');
    expect(allValues).not.toContain('—');
    expect(allValues).not.toContain('--');
    expect(JSON.stringify(model)).not.toMatch(/估算|数据暂缺|含估算/);
  });

  it('omits a null instantaneous metric without dash and keeps a real power value', () => {
    const snapshot = makeSnapshot({ power: true });
    const rs = atCursor(snapshot, cursorForPoint(snapshot, 1));
    const model = buildOverlayModel(rs, BASE_OPTS);
    expect(item(model, 'heartRate')).toBeUndefined();
    expect(item(model, 'heartRate')).toBeUndefined();
    expect(item(model, 'power')).toMatchObject({ value: '196', unit: 'W' });
    expect(item(model, 'cadence')).toMatchObject({ value: '82', unit: 'rpm' });
    expect(model.current.items.some((i) => i.value.includes('—'))).toBe(false);
  });

  it('hides the current ride card at the true end and on the poster, without process copy', () => {
    const snapshot = makeSnapshot();
    const at0 = buildOverlayModel(atCursor(snapshot, 0), BASE_OPTS);
    expect(at0.current.visible).toBe(true);
    expect(at0.current.dateText).not.toBe('');
    expect(at0.current.items.length).toBeGreaterThan(0);
    const end = buildOverlayModel(atCursor(snapshot, snapshot.timeline.durationMs), BASE_OPTS);
    expect(end.current.visible).toBe(false);
    expect(end.current.items).toEqual([]);
    expect(end.current.dateText).toBe('');
    expect(JSON.stringify(end.current)).not.toMatch(/已到范围末尾|当前无进行中的骑行|暂无进行中的活动|当前活动尚未开始/);
    const poster = buildOverlayModel(atCursor(snapshot, cursorForPoint(snapshot, 2)), {
      ...BASE_OPTS,
      isPoster: true,
    });
    expect(poster.current.visible).toBe(false);
  });

  it('uses 全年总计 / 所选范围总计 at the true end and drops estimate wording', () => {
    const fullYear = makeSnapshot({ months: [] });
    const endFull = buildOverlayModel(atCursor(fullYear, fullYear.timeline.durationMs), BASE_OPTS);
    expect(endFull.total.heading).toBe('全年总计');
    expect(endFull.total.distance).toBe('5.00 km');
    expect(endFull.total.ascent).toBe('50 m');
    expect(endFull.total.count).toBe('1 次骑行');
    expect(endFull.total.days).toBe('1 个活跃日');
    expect(endFull.total.moving).toBe('移动时间 00:20:00');
    expect(endFull.total.heading).not.toContain('含估算');

    const filtered = makeSnapshot({ months: ['2026-03'] });
    const endFiltered = buildOverlayModel(atCursor(filtered, filtered.timeline.durationMs), BASE_OPTS);
    expect(endFiltered.total.heading).toBe('所选范围总计');

    const mid = buildOverlayModel(atCursor(fullYear, cursorForPoint(fullYear, 2)), BASE_OPTS);
    expect(mid.total.heading).toBe('累计总计');
    // The internal estimated flag remains available but is never rendered as wording.
    expect(JSON.stringify(mid)).not.toContain('含估算');
  });

  it('enforces minimum body font sizes and compact attribution sizes (14/11 px)', () => {
    const sizes1920 = computeOverlaySizes(1920, 1080);
    expect(sizes1920.minFont).toBe(18);
    expect(sizes1920.attributionFont).toBe(14);
    for (const key of [
      'titleFont',
      'subtitleFont',
      'headingFont',
      'dateFont',
      'primaryFont',
      'labelFont',
      'movingFont',
      'metricFont',
      'totalBigFont',
      'totalRowFont',
      'footerFont',
    ] as const) {
      expect(sizes1920[key]).toBeGreaterThanOrEqual(18);
    }
    const sizes1280 = computeOverlaySizes(1280, 720);
    expect(sizes1280.minFont).toBe(14);
    expect(sizes1280.attributionFont).toBe(11);
    for (const key of [
      'titleFont',
      'subtitleFont',
      'headingFont',
      'dateFont',
      'primaryFont',
      'labelFont',
      'movingFont',
      'metricFont',
      'totalBigFont',
      'totalRowFont',
      'footerFont',
    ] as const) {
      expect(sizes1280[key]).toBeGreaterThanOrEqual(14);
    }
  });
});

describe('two-card canvas rendering, terminal hidden card and compact attribution', () => {
  it('draws two cards mid-ride and one small attribution line without the source pill', () => {
    const snapshot = makeSnapshot({ power: true });
    const midRs = atCursor(snapshot, cursorForPoint(snapshot, 1));
    const ctx = new FakeCtx() as unknown as CanvasRenderingContext2D;
    const first = drawExportCanvasOverlay(ctx, midRs, BASE_OPTS);
    expect(first.layoutLocked).toBe(false);
    expect(first.layout.currentCorner).toBe('bottom-left');
    expect(first.layout.totalCorner).toBe('bottom-right');
    expect(first.currentStatsIncluded).toBe(true);
    expect(first.totalStatsIncluded).toBe(true);
    expect(OVERLAY_CARD_BG).toBe('rgba(3, 18, 30, 0.82)');
    const fake = ctx as unknown as FakeCtx;
    expect(fake.fills).toContain(OVERLAY_CARD_BG);
    const texts = fake.texts.map((t) => t.text);
    expect(texts).toContain('2026 年度骑行');
    expect(texts).toContain('2026 年 03 月');
    expect(texts).toContain('当前骑行');
    expect(texts).toContain('累计总计');
    expect(texts).toContain('当前里程');
    expect(texts).toContain('速度');
    expect(texts).toContain('196 W');
    // Compact attribution: single small line, no 底图来源 pill, no OpenFreeMap brand.
    const attributionTexts = texts.filter((t) => t.includes('OpenMapTiles'));
    expect(attributionTexts).toHaveLength(1);
    expect(attributionTexts[0]).toBe('© OpenMapTiles · © OpenStreetMap contributors');
    expect(texts.some((t) => t.includes('底图来源'))).toBe(false);
    expect(texts.some((t) => t.includes('OpenFreeMap'))).toBe(false);
    expect(texts.some((t) => t.includes('—') || t.includes('--'))).toBe(false);
    expect(texts.some((t) => /估算|数据暂缺/.test(t))).toBe(false);
    // No large attribution pill background: dark card fills equal header + 2 cards = 3.
    expect(fake.fills.filter((f) => f === OVERLAY_CARD_BG)).toHaveLength(3);
  });

  it('does not draw the current card background/text at the true end, keeps total and layout', () => {
    const snapshot = makeSnapshot({ power: true, months: [] });
    const midRs = atCursor(snapshot, cursorForPoint(snapshot, 1));
    const endRs = atCursor(snapshot, snapshot.timeline.durationMs);
    const ctx1 = new FakeCtx() as unknown as CanvasRenderingContext2D;
    const first = drawExportCanvasOverlay(ctx1, midRs, BASE_OPTS);
    expect((ctx1 as unknown as FakeCtx).fills.filter((f) => f === OVERLAY_CARD_BG)).toHaveLength(3);

    const ctx2 = new FakeCtx() as unknown as CanvasRenderingContext2D;
    const second = drawExportCanvasOverlay(ctx2, endRs, {
      ...BASE_OPTS,
      layout: first.layout,
    });
    expect(second.layoutLocked).toBe(true);
    expect(second.layout.currentRect).toEqual(first.layout.currentRect);
    expect(second.layout.totalRect).toEqual(first.layout.totalRect);
    expect(second.currentStatsIncluded).toBe(false);
    expect(second.totalStatsIncluded).toBe(true);
    const fake2 = ctx2 as unknown as FakeCtx;
    // Header + total card only; no empty current card frame/background is drawn.
    expect(fake2.fills.filter((f) => f === OVERLAY_CARD_BG)).toHaveLength(2);
    const texts2 = fake2.texts.map((t) => t.text);
    expect(texts2).toContain('全年总计');
    expect(texts2).not.toContain('当前骑行');
    expect(texts2).not.toContain('当前里程');
    expect(texts2.some((t) => t.includes('已到范围末尾') || t.includes('数据暂缺') || t.includes('估算'))).toBe(false);
    expect(texts2).toContain('5.00 km');
    expect(texts2).not.toContain('2026-03-13 19:45');
    expect(texts2).not.toContain('196 W');
  });

  it('poster terminal has no current card and keeps one compact attribution', () => {
    const snapshot = makeSnapshot();
    const ctx = new FakeCtx() as unknown as CanvasRenderingContext2D;
    const result = drawExportCanvasOverlay(ctx, atCursor(snapshot, snapshot.timeline.durationMs), {
      ...BASE_OPTS,
      isPoster: true,
    });
    expect(result.currentStatsIncluded).toBe(false);
    expect(result.layout.id).toBe('current-bl__total-br');
    expect(result.layout.currentRect.x).toBe(28);
    expect(result.layout.totalRect.x + result.layout.totalRect.w).toBe(1920 - 28);
    const texts = (ctx as unknown as FakeCtx).texts.map((t) => t.text);
    expect(texts).not.toContain('当前骑行');
    expect(texts.some((t) => t.includes('已到范围末尾'))).toBe(false);
    expect(texts.filter((t) => t.includes('OpenStreetMap'))).toHaveLength(1);
  });
});
