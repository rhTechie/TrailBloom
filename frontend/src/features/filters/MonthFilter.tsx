import { useAppStore } from '../../shared/state/store';
import { fmtMinSec, fmtScopeLabel } from '../../domain/format';

const MONTH_NUMBERS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];

export function MonthFilter() {
  const allActivities = useAppStore((s) => s.allActivities);
  const years = useAppStore((s) => s.years);
  const scope = useAppStore((s) => s.scope);
  const durationMs = useAppStore((s) => s.snapshot.timeline.durationMs);
  const setYear = useAppStore((s) => s.setYear);
  const toggleMonth = useAppStore((s) => s.toggleMonth);
  const clearMonths = useAppStore((s) => s.clearMonths);

  const yearStr = String(scope.year);
  const counts = new Map<string, number>();
  for (const a of allActivities) {
    if (a.classification !== 'OUTDOOR_TRACK' || !a.localStartDate) continue;
    if (a.localStartDate.slice(0, 4) !== yearStr) continue;
    const m = a.localStartDate.slice(0, 7);
    counts.set(m, (counts.get(m) || 0) + 1);
  }
  const yearTotal = Array.from(counts.values()).reduce((a, b) => a + b, 0);
  const yearOptions = years.length ? years : scope.year ? [scope.year] : [];
  const allMonthsSelected = scope.months.length === 0;

  return (
    <div className="month-filter card" data-testid="month-filter">
      <div className="range-row">
        <label className="year-row" title="年份">
          <span className="muted small">年份</span>
          <select
            className="select"
            data-testid="year-select"
            value={scope.year || ''}
            onChange={(e) => setYear(Number(e.target.value))}
            disabled={yearOptions.length <= 1}
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>{y} 年（{y === scope.year ? yearTotal : '—'} 次室外）</option>
            ))}
          </select>
        </label>
        <div className="month-chips" data-testid="month-chips">
          {MONTH_NUMBERS.map((mm) => {
            const month = `${yearStr}-${mm}`;
            const count = counts.get(month) || 0;
            const active = scope.months.includes(month);
            return (
              <button
                key={month}
                type="button"
                className={`month-chip ${active ? 'selected' : ''} ${count === 0 ? 'empty-month' : ''}`}
                onClick={() => toggleMonth(month)}
                data-testid={`month-chip-${month}`}
                aria-pressed={active}
                title={count === 0 ? '本月没有室外骑行，可查看空态' : `${count} 次室外骑行`}
              >
                {mm}月 <span className="chip-count">{count}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className={`btn btn-small ${allMonthsSelected ? 'btn-primary' : 'btn-ghost'}`}
          onClick={clearMonths}
          data-testid="month-all"
          title="清除所有月份限制，回放全年"
        >
          全年
        </button>
      </div>
      <div className="filter-meta muted" data-testid="range-meta">
        {allMonthsSelected
          ? `当前范围：${fmtScopeLabel({ year: scope.year, months: [] })}全年（${yearTotal} 次室外骑行） · 1× 基准 ${fmtMinSec(durationMs)}`
          : `已选 ${scope.months.length} 个月：${scope.months.join('、')} · 1× 基准 ${fmtMinSec(durationMs)}`}
        <span className="filter-hint"> · 零活动月份可查看空态，清除最后一个月份等同点「全年」</span>
      </div>
    </div>
  );
}
