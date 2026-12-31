// Shared labels for the export panel, runner and canvas overlay (review spec 3.4).
// Pure string helpers only: no DOM, no MapLibre.
import { fmtDurationCn, fmtScopeLabel } from '../../domain/format';

export interface ExportScopeLike {
  year: number;
  months: readonly string[];
}

/** Default export title generated from the selected range, e.g. "2026 年度骑行". */
export function buildExportTitle(scope: ExportScopeLike): string {
  const year = Number.isFinite(scope?.year) && scope.year > 0 ? scope.year : new Date().getFullYear();
  const months = Array.from(new Set(scope?.months || [])).slice().sort();
  if (!months.length) return `${year} 年度骑行`;
  const mm = months.map((m) => m.slice(5)).join('、');
  return `${year} 年 ${mm} 月骑行`;
}

/** Human readable range label, e.g. "2026 年" or "2026 年 03、04 月". */
export function scopeRangeLabel(scope: ExportScopeLike): string {
  const year = Number.isFinite(scope?.year) && scope.year > 0 ? scope.year : new Date().getFullYear();
  return fmtScopeLabel({ year, months: Array.from(new Set(scope?.months || [])).slice().sort() });
}

/** Privacy trim note drawn on the canvas and recorded in manifests. */
export function trimNoteText(meters: number): string {
  const m = Number.isFinite(meters) ? Math.max(0, Math.round(meters)) : 0;
  return `隐私裁剪：起终点各隐藏 ${m} 米（仅导出显示）`;
}

/** 1x baseline duration label for the export panel, e.g. "约 1 分 44 秒". */
export function approxDurationLabel(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '0 秒';
  return `约 ${fmtDurationCn(durationMs / 1000)}`;
}
