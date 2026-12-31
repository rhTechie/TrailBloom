// Unit tests for occupancy-based overlay card placement (new review spec 3.5).
import { describe, expect, it } from 'vitest';
import {
  OVERLAY_CANDIDATES,
  OVERLAY_GRID_PX,
  OVERLAY_PAIR_COUNT,
  OVERLAY_STRONG_RADIUS_PX,
  chooseOverlayLayout,
  chooseOverlayLayoutAcrossSamples,
  rectsOverlap,
  summariseOverlayLayout,
  type OverlayLayoutInput,
} from './overlayLayout';

const base: OverlayLayoutInput = {
  width: 1920,
  height: 1080,
  margin: 28,
  header: { x: 28, y: 28, w: 420, h: 100 },
  current: { w: 520, h: 240 },
  total: { w: 440, h: 180 },
  routeScreenPoints: [],
  progressScreenPoint: null,
};

function routeInRect(x0: number, y0: number, x1: number, y1: number): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let x = x0; x <= x1; x += 4) {
    for (let y = y0; y <= y1; y += 4) pts.push([x, y]);
  }
  return pts;
}

describe('overlayLayout (16 px occupancy grid, 120 px progress strong zone)', () => {
  it('offers four corner pairings and defaults to current BL + total BR when nothing is covered', () => {
    expect(OVERLAY_CANDIDATES).toHaveLength(OVERLAY_PAIR_COUNT);
    expect(OVERLAY_CANDIDATES.map((c) => c.id)).toEqual([
      'current-bl__total-br',
      'current-br__total-bl',
      'current-tl__total-tr',
      'current-tr__total-tl',
    ]);
    const choice = chooseOverlayLayout(base);
    expect(choice.id).toBe('current-bl__total-br');
    expect(choice.currentCorner).toBe('bottom-left');
    expect(choice.totalCorner).toBe('bottom-right');
    expect(choice.score).toBe(0);
    expect(choice.layoutLocked).toBe(true);
    expect(choice.currentRect).toEqual({ x: 28, y: 812, w: 520, h: 240 });
    expect(choice.totalRect).toEqual({ x: 1452, y: 872, w: 440, h: 180 });
  });

  it('chooses the pair with the least route occupancy and is deterministic', () => {
    // Route only in the bottom-left; current BL would cover it while current BR/total BL avoids
    // most of it (total card is shorter and starts lower).
    const input: OverlayLayoutInput = {
      ...base,
      routeScreenPoints: routeInRect(80, 820, 500, 860),
    };
    const a = chooseOverlayLayout(input);
    const b = chooseOverlayLayout(input);
    expect(a.id).toBe('current-br__total-bl');
    expect(a.score).toBeLessThan(
      chooseOverlayLayout({ ...base, routeScreenPoints: input.routeScreenPoints }).score + 1,
    );
    expect(b).toEqual(a);
  });

  it('treats the 120 px zone around the progress point as strong occupancy', () => {
    // Progress point in the bottom-left: both bottom pairings cover it; top pairings do not.
    const input: OverlayLayoutInput = {
      ...base,
      routeScreenPoints: [],
      progressScreenPoint: [200, 900],
    };
    const choice = chooseOverlayLayout(input);
    expect(choice.id).toBe('current-tl__total-tr');
    expect(choice.strongCells).toBeGreaterThan(0);
    // The chosen top pair avoids the strong zone entirely; the zone still influenced selection.
    expect(choice.score).toBe(0);
  });

  it('keeps top-left cards below the title/header and never overlaps cards', () => {
    const input: OverlayLayoutInput = {
      ...base,
      routeScreenPoints: routeInRect(40, 900, 480, 1040),
      progressScreenPoint: [260, 960],
    };
    const choice = chooseOverlayLayout(input);
    expect(['current-tl__total-tr', 'current-tr__total-tl']).toContain(choice.id);
    if (choice.currentCorner === 'top-left') {
      expect(choice.currentRect.y).toBeGreaterThanOrEqual(base.header.y + base.header.h + base.margin);
    }
    if (choice.totalCorner === 'top-left') {
      expect(choice.totalRect.y).toBeGreaterThanOrEqual(base.header.y + base.header.h + base.margin);
    }
    expect(rectsOverlap(choice.currentRect, choice.totalRect)).toBe(false);
    expect(rectsOverlap(choice.currentRect, base.header)).toBe(false);
    expect(rectsOverlap(choice.totalRect, base.header)).toBe(false);
    expect(choice.currentRect.x + choice.currentRect.w).toBeLessThanOrEqual(base.width);
    expect(choice.totalRect.x + choice.totalRect.w).toBeLessThanOrEqual(base.width);
  });

  it('uses the documented grid/strong constants and exports a compact summary', () => {
    expect(OVERLAY_GRID_PX).toBe(16);
    expect(OVERLAY_STRONG_RADIUS_PX).toBe(120);
    const choice = chooseOverlayLayout(base);
    const summary = summariseOverlayLayout(choice);
    expect(summary).toMatchObject({
      id: 'current-bl__total-br',
      currentCorner: 'bottom-left',
      totalCorner: 'bottom-right',
      layoutLocked: true,
    });
    expect(summary.currentRect).toEqual(choice.currentRect);
  });
});

describe('multi-pose overlay layout selection across the shot plan', () => {
  it('evaluates all sampled poses instead of only the first frame', () => {
    const base = {
      width: baseInput().width,
      height: baseInput().height,
      margin: baseInput().margin,
      header: baseInput().header,
      current: baseInput().current,
      total: baseInput().total,
    };
    // First frame alone would default to current BL / total BR (no route, no point).
    const firstOnly = chooseOverlayLayout({
      ...base,
      routeScreenPoints: [],
      progressScreenPoint: null,
    });
    expect(firstOnly.id).toBe('current-bl__total-br');
    // Later pose has the progress point in the bottom-left strong zone, covering bottom cards.
    const chosen = chooseOverlayLayoutAcrossSamples(base, [
      { routeScreenPoints: [], progressScreenPoint: null },
      { routeScreenPoints: routeInRect(60, 820, 520, 1040), progressScreenPoint: [200, 900] },
    ]);
    expect(['current-tl__total-tr', 'current-tr__total-tl']).toContain(chosen.id);
    expect(chosen.id).not.toBe('current-bl__total-br');
    // Deterministic.
    expect(
      chooseOverlayLayoutAcrossSamples(base, [
        { routeScreenPoints: [], progressScreenPoint: null },
        { routeScreenPoints: routeInRect(60, 820, 520, 1040), progressScreenPoint: [200, 900] },
      ]),
    ).toEqual(chosen);
  });
});

function baseInput(): OverlayLayoutInput {
  return {
    width: 1920,
    height: 1080,
    margin: 28,
    header: { x: 28, y: 28, w: 420, h: 100 },
    current: { w: 520, h: 240 },
    total: { w: 440, h: 180 },
  };
}
