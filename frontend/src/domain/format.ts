// Shared formatting helpers used by both React panels and export Canvas overlays
export function fmtKm(meters: number | null | undefined, digits = 2): string {
  if (meters == null || !Number.isFinite(meters)) return '—';
  return (meters / 1000).toFixed(digits);
}

export function fmtNum(value: number | null | undefined, digits = 0, suffix = ''): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${digits > 0 ? value.toFixed(digits) : Math.round(value)}${suffix}`;
}

export function fmtDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/** Chinese duration label, e.g. "1 分 44 秒"; used by the export duration options. */
export function fmtDurationCn(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h} 小时 ${m} 分 ${sec} 秒`;
  if (m > 0) return `${m} 分 ${sec} 秒`;
  return `${sec} 秒`;
}

export function fmtClockMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  return fmtDuration(ms / 1000);
}

/** mm:ss (or hh:mm:ss when the range is at least an hour) for the playback bar. */
export function fmtMinSec(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function dateParts(utcMs: number, timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(new Date(utcMs));
    const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
    return {
      year: get('year'),
      month: get('month'),
      day: get('day'),
      hour: get('hour'),
      minute: get('minute'),
      second: get('second'),
    };
  } catch {
    const d = new Date(utcMs);
    return {
      year: String(d.getUTCFullYear()),
      month: String(d.getUTCMonth() + 1).padStart(2, '0'),
      day: String(d.getUTCDate()).padStart(2, '0'),
      hour: String(d.getUTCHours()).padStart(2, '0'),
      minute: String(d.getUTCMinutes()).padStart(2, '0'),
      second: String(d.getUTCSeconds()).padStart(2, '0'),
    };
  }
}

export function fmtLocalDateTimeCn(utcMs: number | null | undefined, timeZone = 'Asia/Shanghai'): string {
  if (utcMs == null) return '—';
  const p = dateParts(utcMs, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** Minute precision for the export "当前骑行" card, e.g. "2026-03-13 19:45". */
export function fmtLocalDateTimeMinuteCn(utcMs: number | null | undefined, timeZone = 'Asia/Shanghai'): string {
  if (utcMs == null) return '—';
  const p = dateParts(utcMs, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** Playback bar record label, e.g. "06 月 14 日 08:32" (configured timezone). */
export function fmtRecordDateCn(utcMs: number | null | undefined, timeZone = 'Asia/Shanghai'): string {
  if (utcMs == null) return '—';
  const p = dateParts(utcMs, timeZone);
  return `${p.month} 月 ${p.day} 日 ${p.hour}:${p.minute}`;
}

/** Range label for titles, e.g. "2026 年" or "2026 年 03、04 月". */
export function fmtScopeLabel(scope: { year: number; months: readonly string[] }): string {
  if (!scope.months.length) return `${scope.year} 年`;
  const mm = scope.months.map((m) => m.slice(5)).join('、');
  return `${scope.year} 年 ${mm} 月`;
}
