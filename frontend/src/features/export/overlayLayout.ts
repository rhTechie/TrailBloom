// Pure overlay placement for the two data cards (new review spec 3.5).
// Four corner pairings are scored against route occupancy on a 16 px grid; the current point
// carries a strong 120 px exclusion zone. The chosen layout is frozen for the whole video so
// the cards never jump between frames.

export type OverlayCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export interface OverlayRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OverlayCardSize {
  w: number;
  h: number;
}

export interface OverlayLayoutInput {
  width: number;
  height: number;
  margin: number;
  header: OverlayRect;
  current: OverlayCardSize;
  total: OverlayCardSize;
  /** Route points already projected to export pixels. */
  routeScreenPoints?: ReadonlyArray<readonly [number, number]>;
  /** Current progress point in export pixels (for the 120 px strong zone). */
  progressScreenPoint?: readonly [number, number] | null;
  grid?: number;
  strongRadius?: number;
  /** Keeps the gap between the header and top cards. */
  headerGap?: number;
}

export interface OverlayLayoutChoice {
  /** Candidate id, stable for tests and manifests. */
  id: string;
  currentCorner: OverlayCorner;
  totalCorner: OverlayCorner;
  currentRect: OverlayRect;
  totalRect: OverlayRect;
  headerRect: OverlayRect;
  score: number;
  coveredCells: number;
  routeCells: number;
  strongCells: number;
  layoutLocked: true;
}

export const OVERLAY_GRID_PX = 16;
export const OVERLAY_STRONG_RADIUS_PX = 120;
export const OVERLAY_PAIR_COUNT = 4;

interface Candidate {
  id: string;
  currentCorner: OverlayCorner;
  totalCorner: OverlayCorner;
}

export const OVERLAY_CANDIDATES: readonly Candidate[] = [
  { id: 'current-bl__total-br', currentCorner: 'bottom-left', totalCorner: 'bottom-right' },
  { id: 'current-br__total-bl', currentCorner: 'bottom-right', totalCorner: 'bottom-left' },
  { id: 'current-tl__total-tr', currentCorner: 'top-left', totalCorner: 'top-right' },
  { id: 'current-tr__total-tl', currentCorner: 'top-right', totalCorner: 'top-left' },
];

function cornerRect(
  corner: OverlayCorner,
  size: OverlayCardSize,
  input: OverlayLayoutInput,
): OverlayRect {
  const margin = input.margin;
  const left = corner.endsWith('left');
  const top = corner.startsWith('top');
  const x = left ? margin : input.width - margin - size.w;
  const y = top ? margin : input.height - margin - size.h;
  return { x, y, w: size.w, h: size.h };
}

function avoidHeader(rect: OverlayRect, input: OverlayLayoutInput): OverlayRect {
  const bottom = input.header.y + input.header.h + (input.headerGap ?? input.margin);
  if (rect.x < input.header.x + input.header.w && rect.y < bottom) {
    return { ...rect, y: bottom };
  }
  return rect;
}

export function rectsOverlap(a: OverlayRect, b: OverlayRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

interface Occupancy {
  weights: Map<string, number>;
  routeCells: number;
  strongCells: number;
}

function cellKey(cx: number, cy: number): string {
  return `${cx},${cy}`;
}

function buildOccupancy(input: OverlayLayoutInput): Occupancy {
  const grid = input.grid ?? OVERLAY_GRID_PX;
  const strongRadius = input.strongRadius ?? OVERLAY_STRONG_RADIUS_PX;
  const weights = new Map<string, number>();
  let routeCells = 0;
  const routePoints = input.routeScreenPoints || [];
  for (const p of routePoints) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    if (p[0] < 0 || p[1] < 0 || p[0] > input.width || p[1] > input.height) continue;
    const key = cellKey(Math.floor(p[0] / grid), Math.floor(p[1] / grid));
    if (!weights.has(key)) {
      weights.set(key, 1);
      routeCells += 1;
    }
  }
  let strongCells = 0;
  const pp = input.progressScreenPoint;
  if (pp && Number.isFinite(pp[0]) && Number.isFinite(pp[1])) {
    const cx0 = Math.floor((pp[0] - strongRadius) / grid);
    const cx1 = Math.floor((pp[0] + strongRadius) / grid);
    const cy0 = Math.floor((pp[1] - strongRadius) / grid);
    const cy1 = Math.floor((pp[1] + strongRadius) / grid);
    const r2 = strongRadius * strongRadius;
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        if (cx < 0 || cy < 0 || cx * grid > input.width || cy * grid > input.height) continue;
        const px = cx * grid + grid / 2;
        const py = cy * grid + grid / 2;
        const d2 = (px - pp[0]) ** 2 + (py - pp[1]) ** 2;
        if (d2 > r2) continue;
        const key = cellKey(cx, cy);
        const prev = weights.get(key) ?? 0;
        if (prev < 6) {
          weights.set(key, 6);
          if (prev === 0) strongCells += 1;
        }
      }
    }
  }
  return { weights, routeCells, strongCells };
}

function scoreRect(rect: OverlayRect, occupancy: Occupancy, input: OverlayLayoutInput): number {
  const grid = input.grid ?? OVERLAY_GRID_PX;
  const x0 = Math.floor(rect.x / grid);
  const x1 = Math.floor((rect.x + rect.w - 1e-6) / grid);
  const y0 = Math.floor(rect.y / grid);
  const y1 = Math.floor((rect.y + rect.h - 1e-6) / grid);
  let score = 0;
  for (let cy = y0; cy <= y1; cy++) {
    for (let cx = x0; cx <= x1; cx++) {
      score += occupancy.weights.get(cellKey(cx, cy)) ?? 0;
    }
  }
  return score;
}

/**
 * Choose the corner pairing with the least route/progress occupancy. Ties keep the declared
 * order, so the default (current bottom-left, total bottom-right) wins when nothing is covered.
 * The returned rects are final and can be reused for every frame.
 */
export function chooseOverlayLayout(input: OverlayLayoutInput): OverlayLayoutChoice {
  const occupancy = buildOccupancy(input);
  let best: OverlayLayoutChoice | null = null;
  for (const candidate of OVERLAY_CANDIDATES) {
    const currentRect = avoidHeader(
      cornerRect(candidate.currentCorner, input.current, input),
      input,
    );
    const totalRect = avoidHeader(cornerRect(candidate.totalCorner, input.total, input), input);
    const overlaps =
      rectsOverlap(currentRect, totalRect) ||
      rectsOverlap(currentRect, input.header) ||
      rectsOverlap(totalRect, input.header);
    const score =
      scoreRect(currentRect, occupancy, input) +
      scoreRect(totalRect, occupancy, input) +
      (overlaps ? 1_000_000 : 0);
    if (!best || score < best.score - 1e-9) {
      best = {
        id: candidate.id,
        currentCorner: candidate.currentCorner,
        totalCorner: candidate.totalCorner,
        currentRect,
        totalRect,
        headerRect: { ...input.header },
        score,
        coveredCells: 0,
        routeCells: occupancy.routeCells,
        strongCells: occupancy.strongCells,
        layoutLocked: true,
      };
    }
  }
  return best as OverlayLayoutChoice;
}

/** Small diagnostic helper for tests/manifests. */
export function summariseOverlayLayout(choice: OverlayLayoutChoice): Record<string, any> {
  return {
    id: choice.id,
    currentCorner: choice.currentCorner,
    totalCorner: choice.totalCorner,
    currentRect: choice.currentRect,
    totalRect: choice.totalRect,
    score: choice.score,
    routeCells: choice.routeCells,
    strongCells: choice.strongCells,
    layoutLocked: choice.layoutLocked,
  };
}


export interface OverlayLayoutFrameSample {
  routeScreenPoints?: ReadonlyArray<readonly [number, number]>;
  progressScreenPoint?: readonly [number, number] | null;
}

/**
 * Choose one frozen layout for a whole shot plan by scoring every corner pairing across all
 * sampled poses (keyframes + intermediate 50% poses). This replaces deciding only from the
 * first frame so cards never cover the current point or yellow prefix later in the video.
 */
export function chooseOverlayLayoutAcrossSamples(
  base: Omit<OverlayLayoutInput, 'routeScreenPoints' | 'progressScreenPoint'>,
  samples: readonly OverlayLayoutFrameSample[],
): OverlayLayoutChoice {
  const frames = samples.length
    ? samples
    : [{ routeScreenPoints: [], progressScreenPoint: null }];
  let best: OverlayLayoutChoice | null = null;
  for (const candidate of OVERLAY_CANDIDATES) {
    let totalScore = 0;
    let totalRouteCells = 0;
    let totalStrongCells = 0;
    let referenceRects: {
      currentRect: OverlayRect;
      totalRect: OverlayRect;
    } | null = null;
    for (const frame of frames) {
      const input: OverlayLayoutInput = {
        ...base,
        routeScreenPoints: frame.routeScreenPoints || [],
        progressScreenPoint: frame.progressScreenPoint || null,
      };
      const occupancy = buildOccupancy(input);
      const currentRect = avoidHeader(cornerRect(candidate.currentCorner, base.current, input), input);
      const totalRect = avoidHeader(cornerRect(candidate.totalCorner, base.total, input), input);
      const overlaps =
        rectsOverlap(currentRect, totalRect) ||
        rectsOverlap(currentRect, base.header) ||
        rectsOverlap(totalRect, base.header);
      totalScore +=
        scoreRect(currentRect, occupancy, input) +
        scoreRect(totalRect, occupancy, input) +
        (overlaps ? 1_000_000 : 0);
      totalRouteCells += occupancy.routeCells;
      totalStrongCells += occupancy.strongCells;
      if (!referenceRects) referenceRects = { currentRect, totalRect };
    }
    if (
      !best ||
      totalScore < best.score - 1e-9 ||
      (Math.abs(totalScore - best.score) <= 1e-9 && candidate.id < best.id)
    ) {
      const rects = referenceRects as { currentRect: OverlayRect; totalRect: OverlayRect };
      best = {
        id: candidate.id,
        currentCorner: candidate.currentCorner,
        totalCorner: candidate.totalCorner,
        currentRect: rects.currentRect,
        totalRect: rects.totalRect,
        headerRect: { ...base.header },
        score: totalScore,
        coveredCells: 0,
        routeCells: totalRouteCells,
        strongCells: totalStrongCells,
        layoutLocked: true,
      };
    }
  }
  return best as OverlayLayoutChoice;
}
