// Canvas 2D overlay for the PNG poster and video frames.
//
// Two explicit dark cards are composed while a ride is active:
//   - 当前骑行: only metrics with real finite values (zeros kept), no placeholder dashes,
//     no 估算/数据暂缺 copy. Hidden entirely once the range is completed / on the PNG poster.
//   - 累计总计: cumulative values for the current cursor; heading becomes 全年总计 or
//     所选范围总计 at the true end (PNG and final video frame).
// Missing values are omitted together with their label and unit. The compact required map
// attribution stays as a single small line at the bottom edge (no pill/background).
import type { RenderState } from '../../domain/renderState';
import { attributionText } from '../map/mapStyle';
import { compactAttributionText, buildAttributionDisplay } from '../map/attributionPolicy';
import {
  buildCurrentRidePresentation,
  buildTotalPresentation,
  metricValueText,
  totalHeadingFor,
  type MetricDisplayItem,
} from '../statistics/metricPresentation';
import {
  chooseOverlayLayout,
  type OverlayLayoutChoice,
  type OverlayRect,
} from './overlayLayout';

export const OVERLAY_VERSION = 'two-card-v2';
export const OVERLAY_CARD_BG = 'rgba(3, 18, 30, 0.82)';
export const OVERLAY_CARD_BORDER = 'rgba(105, 215, 232, 0.38)';
export const OVERLAY_TEXT_PRIMARY = '#F2FBFF';
export const OVERLAY_TEXT_SECONDARY = '#B9D8DE';
export const OVERLAY_TEXT_MUTED = '#8FB6C2';
export const OVERLAY_ACCENT_CURRENT = '#FFD13B';
export const OVERLAY_ACCENT_TOTAL = '#69D7E8';
export const OVERLAY_TRIM_COLOR = '#FFE0A3';

const FONT_FAMILY =
  '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Segoe UI", "Helvetica Neue", Arial, sans-serif';

export interface OverlayOptions {
  width: number;
  height: number;
  /** Title generated from the range (or the user supplied PNG title). */
  title: string;
  /** Kept for callers; the two-card overlay is identical for posters and video frames. */
  isPoster?: boolean;
  /** Range label, e.g. "2026 年 03、04 月". Defaults to the RenderState scope label. */
  rangeLabel?: string | null;
  /** Raw basemap attribution; HTML is stripped and reduced by the attribution policy. */
  attribution: string;
  /** Basemap source type used by the compact attribution policy ('vector' | 'raster'). */
  sourceType?: string;
  /** Configured timezone for the current ride date. */
  timezone?: string;
  /** Privacy trim explanation; shown only when endpoint trimming is enabled. */
  trimNote?: string | null;
  /** Route points projected to export pixels for card placement. */
  routeScreenPoints?: ReadonlyArray<readonly [number, number]>;
  /** Current progress point projected to export pixels (strong 120 px exclusion). */
  progressScreenPoint?: readonly [number, number] | null;
  /** Locked layout from the first frame. When omitted, a layout is chosen and returned. */
  layout?: OverlayLayoutChoice | null;
}

export interface CurrentRideOverlayModel {
  /** False when there is no current ride card to draw (completed end state / poster). */
  visible: boolean;
  active: boolean;
  heading: string;
  dateText: string;
  primaryItems: MetricDisplayItem[];
  instantItems: MetricDisplayItem[];
  items: MetricDisplayItem[];
  /** Internal metadata kept for diagnostics/tests, never rendered as wording. */
  estimated: boolean;
  pending: boolean;
}

export interface TotalOverlayModel {
  heading: string;
  items: MetricDisplayItem[];
  distance: string | null;
  ascent: string | null;
  count: string;
  days: string;
  moving: string | null;
  /** Internal metadata, never rendered as wording. */
  estimated: boolean;
}

export interface OverlayModel {
  title: string;
  subtitle: string;
  current: CurrentRideOverlayModel;
  total: TotalOverlayModel;
  /** Compact on-screen attribution line (single line, no pill). */
  attribution: string;
  attributionParts: Array<{ label: string; url: string | null }>;
  trimNote: string;
  version: string;
}

export interface OverlayRenderResult {
  layout: OverlayLayoutChoice;
  layoutLocked: boolean;
  model: OverlayModel;
  currentStatsIncluded: boolean;
  totalStatsIncluded: boolean;
}

export interface OverlaySizes {
  scale: number;
  minFont: number;
  margin: number;
  pad: number;
  radius: number;
  titleFont: number;
  subtitleFont: number;
  headingFont: number;
  dateFont: number;
  primaryFont: number;
  labelFont: number;
  movingFont: number;
  metricFont: number;
  totalBigFont: number;
  totalRowFont: number;
  footerFont: number;
  /** Small single-line attribution font: 14 px at 1920x1080, 11 px at 1280x720. */
  attributionFont: number;
  currentCard: { w: number; h: number };
  totalCard: { w: number; h: number };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Text minimums follow the spec: 18 px at 1920x1080, 14 px at 1280x720. */
export function computeOverlaySizes(width: number, height: number): OverlaySizes {
  const scale = width >= 1280 ? clamp(width / 1920, 0.8, 1.3) : 0.72;
  const minFont = width >= 1600 ? 18 : width >= 1200 ? 14 : 12;
  const fs = (base: number) => Math.max(minFont, Math.round(base * scale));
  const margin = Math.round(28 * scale);
  const pad = Math.round(18 * scale);
  const radius = Math.round(14 * scale);
  const titleFont = fs(38);
  const subtitleFont = fs(20);
  const headingFont = fs(24);
  const dateFont = fs(18);
  const primaryFont = fs(26);
  const labelFont = fs(18);
  const movingFont = fs(20);
  const metricFont = fs(22);
  const totalBigFont = fs(30);
  const totalRowFont = fs(22);
  const footerFont = fs(16);
  // Required attribution is deliberately smaller than body text; 14/11 px at 1080p/720p.
  const attributionFont = width >= 1600 ? 14 : width >= 1200 ? 11 : 10;
  const gap = Math.round(7 * scale);
  const smallGap = Math.round(3 * scale);
  const headingH = Math.ceil(headingFont * 1.25);
  const dateH = Math.ceil(dateFont * 1.3);
  const primaryH = Math.ceil(primaryFont * 1.2);
  const movingH = Math.ceil(movingFont * 1.3);
  const metricH = Math.ceil(metricFont * 1.2);
  const totalBigH = Math.ceil(totalBigFont * 1.2);
  const totalRowH = Math.ceil(totalRowFont * 1.25);
  const metricRows = 3;
  // Current card keeps its maximum height for the whole video even when some values are
  // missing, so the outer frame does not jitter while rows compact upward.
  const currentH =
    pad * 2 +
    headingH +
    smallGap +
    dateH +
    gap +
    primaryH +
    gap +
    movingH +
    gap +
    metricRows * metricH +
    (metricRows - 1) * smallGap;
  const totalH =
    pad * 2 +
    headingH +
    gap +
    totalBigH +
    gap +
    totalRowH +
    gap +
    movingH;
  return {
    scale,
    minFont,
    margin,
    pad,
    radius,
    titleFont,
    subtitleFont,
    headingFont,
    dateFont,
    primaryFont,
    labelFont,
    movingFont,
    metricFont,
    totalBigFont,
    totalRowFont,
    footerFont,
    attributionFont,
    currentCard: { w: Math.round(520 * scale), h: currentH },
    totalCard: { w: Math.round(440 * scale), h: totalH },
  };
}

/** Safe-area insets for camera composition: header top band + card bottom band + margins. */
export function overlaySafeInsets(width: number, height: number): {
  top: number;
  right: number;
  bottom: number;
  left: number;
} {
  const sizes = computeOverlaySizes(width, height);
  const titleH = Math.ceil(sizes.titleFont * 1.2);
  const subtitleH = Math.ceil(sizes.subtitleFont * 1.3);
  const headerH = sizes.pad * 2 + titleH + Math.round(5 * sizes.scale) + subtitleH;
  return {
    top: sizes.margin + headerH + Math.round(10 * sizes.scale),
    right: sizes.margin,
    bottom: sizes.margin + Math.max(sizes.currentCard.h, sizes.totalCard.h) + sizes.attributionFont + 12,
    left: sizes.margin,
  };
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/** Truncate text with an ellipsis so it fits `maxWidth` (caller must set ctx.font first). */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (!(maxWidth > 0)) return '';
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = '…';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid) + ellipsis).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${text.slice(0, lo)}${ellipsis}` : ellipsis;
}

function drawCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 4;
  roundRectPath(ctx, x, y, w, h, radius);
  ctx.fillStyle = OVERLAY_CARD_BG;
  ctx.fill();
  ctx.restore();
  roundRectPath(ctx, x, y, w, h, radius);
  ctx.strokeStyle = OVERLAY_CARD_BORDER;
  ctx.lineWidth = 1;
  ctx.stroke();
}

function font(weight: number | string, size: number): string {
  return `${weight} ${size}px ${FONT_FAMILY}`;
}

/**
 * Pure overlay content builder shared by tests, PNG and video. Uses the same RenderState and
 * metricPresentation rules as the workbench. Missing values omit label+unit; real zeros remain.
 * The current ride card is hidden at the true end (completed) and on the PNG poster.
 */
export function buildOverlayModel(rs: RenderState, opts: OverlayOptions): OverlayModel {
  const timezone = opts.timezone || 'Asia/Shanghai';
  const rangeLabel = opts.rangeLabel || '';
  const currentPres = buildCurrentRidePresentation(rs, { timezone });
  const terminal = rs.timelineState === 'completed' || rs.cursorMs >= rs.durationMs;
  // The PNG poster / terminal frame never shows a current-ride card.
  const showCurrent = !terminal && !opts.isPoster && currentPres.visible;
  const currentModel: CurrentRideOverlayModel = {
    visible: showCurrent,
    active: currentPres.active,
    heading: '当前骑行',
    dateText: showCurrent ? currentPres.dateText : '',
    primaryItems: showCurrent ? currentPres.primaryItems : [],
    instantItems: showCurrent ? currentPres.instantItems : [],
    items: showCurrent ? currentPres.items : [],
    estimated: !!(
      rs.currentPartial.distanceEstimated ||
      rs.currentPartial.ascentEstimated ||
      rs.currentPartial.movingTimeEstimated
    ),
    pending: rs.currentPartial.pendingMetrics.length > 0,
  };

  const totalPres = buildTotalPresentation(rs.stats.cursor, totalHeadingFor(rs));
  const totalModel: TotalOverlayModel = {
    heading: totalPres.heading,
    items: totalPres.items,
    distance: totalPres.distance ? metricValueText(totalPres.distance) : null,
    ascent: totalPres.ascent ? metricValueText(totalPres.ascent) : null,
    count: metricValueText(totalPres.count),
    days: metricValueText(totalPres.days),
    moving: totalPres.moving ? `${totalPres.moving.label} ${totalPres.moving.value}` : null,
    estimated: rs.stats.cursor.estimated,
  };

  const sourceType = opts.sourceType || 'vector';
  const rawAttribution = opts.attribution || '';
  const compact = compactAttributionText(sourceType, rawAttribution, '');
  const display = buildAttributionDisplay(sourceType, rawAttribution, '');
  const headerFallback = `${rs.scope.year} 年度骑行`;
  return {
    title: opts.title || headerFallback,
    subtitle: rangeLabel || `${rs.scope.year} 年`,
    current: currentModel,
    total: totalModel,
    attribution: compact || attributionText({ attribution: rawAttribution }, ''),
    attributionParts: display.parts,
    trimNote: opts.trimNote || '',
    version: OVERLAY_VERSION,
  };
}

function drawCurrentCard(
  ctx: CanvasRenderingContext2D,
  rect: OverlayRect,
  model: OverlayModel,
  sizes: OverlaySizes,
): void {
  if (!model.current.visible) return;
  const { pad, radius, headingFont, dateFont, primaryFont, labelFont, movingFont, metricFont } = sizes;
  const gap = Math.round(7 * sizes.scale);
  const smallGap = Math.round(3 * sizes.scale);
  const headingH = Math.ceil(headingFont * 1.25);
  const dateH = Math.ceil(dateFont * 1.3);
  const primaryH = Math.ceil(primaryFont * 1.2);
  const movingH = Math.ceil(movingFont * 1.3);
  const metricH = Math.ceil(metricFont * 1.2);
  const x = rect.x + pad;
  const innerW = rect.w - pad * 2;
  const colGap = Math.round(14 * sizes.scale);
  const colW = (innerW - colGap) / 2;
  let y = rect.y + pad;

  drawCard(ctx, rect.x, rect.y, rect.w, rect.h, radius);

  // Heading + accent dot: plain "当前骑行" without estimate/missing suffixes.
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = OVERLAY_ACCENT_CURRENT;
  ctx.beginPath();
  ctx.arc(x + 5 * sizes.scale, y + headingH / 2, 4 * sizes.scale, 0, Math.PI * 2);
  ctx.fill();
  ctx.font = font(700, headingFont);
  ctx.fillStyle = OVERLAY_ACCENT_CURRENT;
  ctx.fillText(fitText(ctx, model.current.heading, innerW - 18 * sizes.scale), x + 18 * sizes.scale, y);
  y += headingH + smallGap;

  // Date line.
  if (model.current.dateText) {
    ctx.font = font(500, dateFont);
    ctx.fillStyle = OVERLAY_TEXT_MUTED;
    ctx.fillText(fitText(ctx, model.current.dateText, innerW), x, y);
    y += dateH + gap;
  } else {
    y += smallGap;
  }

  const drawInlineCell = (
    label: string,
    value: string,
    cellX: number,
    cellY: number,
    width: number,
    valueFont: number,
    valueColor: string,
  ) => {
    ctx.font = font(500, labelFont);
    const labelW = Math.min(ctx.measureText(label).width, width * 0.55);
    ctx.fillStyle = OVERLAY_TEXT_MUTED;
    ctx.fillText(fitText(ctx, label, width * 0.55), cellX, cellY + Math.max(0, (valueFont - labelFont) * 0.2));
    ctx.font = font(700, valueFont);
    ctx.fillStyle = valueColor;
    const maxValueW = Math.max(10, width - labelW - Math.round(8 * sizes.scale));
    ctx.fillText(fitText(ctx, value, maxValueW), cellX + labelW + Math.round(8 * sizes.scale), cellY);
  };

  // Primary items flow upward when earlier items are missing (no blank rows or dashes).
  const primary = model.current.primaryItems;
  if (primary.length) {
    const firstRow = primary.filter((i) => i.key === 'distanceM' || i.key === 'ascentM');
    const moving = primary.find((i) => i.key === 'movingTimeS');
    if (firstRow.length === 1) {
      drawInlineCell(
        firstRow[0].label,
        metricValueText(firstRow[0]),
        x,
        y,
        innerW,
        primaryFont,
        OVERLAY_TEXT_PRIMARY,
      );
      y += primaryH + gap;
    } else if (firstRow.length >= 2) {
      drawInlineCell(firstRow[0].label, metricValueText(firstRow[0]), x, y, colW, primaryFont, OVERLAY_TEXT_PRIMARY);
      drawInlineCell(
        firstRow[1].label,
        metricValueText(firstRow[1]),
        x + colW + colGap,
        y,
        colW,
        primaryFont,
        OVERLAY_TEXT_PRIMARY,
      );
      y += primaryH + gap;
    }
    if (moving) {
      drawInlineCell('移动时间', moving.value, x, y, innerW, movingFont, OVERLAY_TEXT_PRIMARY);
      y += movingH + gap;
    }
  }

  // Available instantaneous metrics: compacted into a two-column grid by availability order.
  ctx.textAlign = 'left';
  for (let i = 0; i < model.current.instantItems.length; i++) {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const cellX = x + col * (colW + colGap);
    const cellY = y + row * (metricH + smallGap);
    const m = model.current.instantItems[i];
    drawInlineCell(m.label, metricValueText(m), cellX, cellY, colW, metricFont, OVERLAY_TEXT_PRIMARY);
  }
}

function drawTotalCard(
  ctx: CanvasRenderingContext2D,
  rect: OverlayRect,
  model: OverlayModel,
  sizes: OverlaySizes,
): void {
  const { pad, radius, headingFont, totalBigFont, totalRowFont, movingFont } = sizes;
  const gap = Math.round(7 * sizes.scale);
  const smallGap = Math.round(3 * sizes.scale);
  const headingH = Math.ceil(headingFont * 1.25);
  const totalBigH = Math.ceil(totalBigFont * 1.2);
  const totalRowH = Math.ceil(totalRowFont * 1.25);
  const movingH = Math.ceil(movingFont * 1.3);
  const x = rect.x + pad;
  const innerW = rect.w - pad * 2;
  const colGap = Math.round(14 * sizes.scale);
  const colW = (innerW - colGap) / 2;
  let y = rect.y + pad;

  drawCard(ctx, rect.x, rect.y, rect.w, rect.h, radius);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.beginPath();
  ctx.arc(x + 5 * sizes.scale, y + headingH / 2, 4 * sizes.scale, 0, Math.PI * 2);
  ctx.fillStyle = OVERLAY_ACCENT_TOTAL;
  ctx.fill();
  ctx.font = font(700, headingFont);
  ctx.fillStyle = OVERLAY_ACCENT_TOTAL;
  ctx.fillText(fitText(ctx, model.total.heading, innerW - 18 * sizes.scale), x + 18 * sizes.scale, y);
  y += headingH + gap;

  // Big distance / ascent values when present; a missing value keeps no empty unit/dash.
  ctx.font = font(700, totalBigFont);
  ctx.fillStyle = OVERLAY_TEXT_PRIMARY;
  if (model.total.distance && model.total.ascent) {
    ctx.fillText(fitText(ctx, model.total.distance, colW), x, y);
    ctx.fillText(fitText(ctx, model.total.ascent, colW), x + colW + colGap, y);
  } else if (model.total.distance) {
    ctx.fillText(fitText(ctx, model.total.distance, innerW), x, y);
  } else if (model.total.ascent) {
    ctx.fillText(fitText(ctx, model.total.ascent, innerW), x, y);
  }
  y += totalBigH + smallGap;

  // Count / active days.
  ctx.font = font(500, totalRowFont);
  ctx.fillStyle = OVERLAY_TEXT_SECONDARY;
  ctx.fillText(fitText(ctx, model.total.count, colW), x, y);
  ctx.fillText(fitText(ctx, model.total.days, colW), x + colW + colGap, y);
  y += totalRowH + gap;

  // Moving time.
  if (model.total.moving) {
    ctx.font = font(500, movingFont);
    ctx.fillStyle = OVERLAY_TEXT_PRIMARY;
    ctx.fillText(fitText(ctx, model.total.moving, innerW), x, y);
  }
  void movingH;
}

function drawFooter(
  ctx: CanvasRenderingContext2D,
  model: OverlayModel,
  opts: OverlayOptions,
  sizes: OverlaySizes,
): void {
  const { width, height } = opts;
  const { margin, attributionFont, scale } = sizes;
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.font = font(500, attributionFont);
  const bottomY = height - Math.max(6, Math.round(margin * 0.35));
  if (model.attribution) {
    ctx.fillStyle = 'rgba(185, 216, 222, 0.88)';
    const fitted = fitText(ctx, model.attribution, width - margin * 2);
    ctx.fillText(fitted, width / 2, bottomY);
  }
  if (model.trimNote) {
    const trimFont = Math.max(attributionFont, Math.round(12 * scale));
    ctx.font = font(600, trimFont);
    ctx.fillStyle = OVERLAY_TRIM_COLOR;
    const fitted = fitText(ctx, model.trimNote, width - margin * 2);
    ctx.fillText(fitted, width / 2, bottomY - attributionFont - Math.round(4 * scale));
  }
  ctx.restore();
}

/**
 * Draw the full poster / video frame overlay and return the frozen layout. The caller composites
 * the map first and passes the same RenderState used for the map so cards and tracks agree.
 */
export function drawExportCanvasOverlay(
  ctx: CanvasRenderingContext2D,
  rs: RenderState,
  opts: OverlayOptions,
): OverlayRenderResult {
  const W = opts.width;
  const H = opts.height;
  if (!(W > 0) || !(H > 0)) {
    throw new Error('overlay canvas size must be positive');
  }
  const sizes = computeOverlaySizes(W, H);
  const model = buildOverlayModel(rs, opts);
  const { margin, pad, titleFont, subtitleFont, scale } = sizes;
  const titleH = Math.ceil(titleFont * 1.2);
  const subtitleH = Math.ceil(subtitleFont * 1.3);
  const maxHeaderW = Math.min(Math.round(W * 0.58), W - margin * 2);
  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = font(700, titleFont);
  const titleW = ctx.measureText(model.title).width;
  ctx.font = font(500, subtitleFont);
  const subtitleW = ctx.measureText(model.subtitle).width;
  const headerW = Math.min(maxHeaderW, Math.max(titleW, subtitleW) + pad * 2);
  const headerH = pad * 2 + titleH + Math.round(5 * scale) + subtitleH;
  const headerRect: OverlayRect = { x: margin, y: margin, w: headerW, h: headerH };
  const layout =
    opts.layout && opts.layout.layoutLocked
      ? opts.layout
      : chooseOverlayLayout({
          width: W,
          height: H,
          margin,
          header: headerRect,
          current: sizes.currentCard,
          total: sizes.totalCard,
          routeScreenPoints: opts.routeScreenPoints || [],
          progressScreenPoint: opts.progressScreenPoint || null,
        });
  const layoutLocked = !!opts.layout && opts.layout.layoutLocked;

  // Header card: title + range line.
  drawCard(ctx, headerRect.x, headerRect.y, headerRect.w, headerRect.h, sizes.radius);
  const headerTextMaxW = Math.max(40, headerRect.w - pad * 2);
  ctx.fillStyle = OVERLAY_TEXT_PRIMARY;
  ctx.font = font(700, titleFont);
  ctx.fillText(fitText(ctx, model.title, headerTextMaxW), headerRect.x + pad, headerRect.y + pad);
  ctx.fillStyle = OVERLAY_ACCENT_TOTAL;
  ctx.font = font(500, subtitleFont);
  ctx.fillText(
    fitText(ctx, model.subtitle, headerTextMaxW),
    headerRect.x + pad,
    headerRect.y + pad + titleH + Math.round(5 * scale),
  );

  // Cards use the frozen rects; the current card is not drawn at the true end / on the poster.
  const rects = layout as OverlayLayoutChoice;
  drawCurrentCard(ctx, rects.currentRect, model, sizes);
  drawTotalCard(ctx, rects.totalRect, model, sizes);
  drawFooter(ctx, model, opts, sizes);
  ctx.restore();

  return {
    layout: rects,
    layoutLocked,
    model,
    currentStatsIncluded: model.current.visible,
    totalStatsIncluded: true,
  };
}

/** Exposed for tests and the exporter manifest. */
export function overlayLayoutId(layout: OverlayLayoutChoice): string {
  return layout.id;
}
