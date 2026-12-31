import { useAppStore, useStatsRenderState } from '../../shared/state/store';
import type { StatsBlock } from '../../domain/renderState';
import {
  buildCurrentRidePresentation,
  buildTotalPresentation,
  metricValueText,
  type MetricDisplayItem,
} from './metricPresentation';

const PRIMARY_TEST_IDS: Record<string, string> = {
  distanceM: 'metric-current-distance',
  ascentM: 'metric-current-ascent',
  movingTimeS: 'metric-current-moving',
};

function MetricValue({ item, testId }: { item: MetricDisplayItem; testId: string }) {
  return (
    <div className="metric-value" data-testid={testId}>
      {item.value}
      {item.unit ? <small> {item.unit}</small> : null}
    </div>
  );
}

function StatBlockView({
  title,
  sub,
  block,
  testPrefix,
}: {
  title: string;
  sub: string;
  block: StatsBlock;
  testPrefix: string;
}) {
  const display = buildTotalPresentation(block, title);
  const byKey = new Map(display.items.map((it) => [it.key, it]));
  return (
    <div className="stat-group" data-testid={testPrefix} data-summary-source={block.summarySource}>
      <div className="stat-group-sub muted">{sub}</div>
      <div className="stat-grid">
        {byKey.has('distanceM') && (
          <div className="stat-cell">
            <span className="stat-value" data-testid={`${testPrefix}-distance`}>
              {byKey.get('distanceM')!.value}
            </span>
            <span className="stat-unit">km 里程</span>
          </div>
        )}
        {byKey.has('ascentM') && (
          <div className="stat-cell">
            <span className="stat-value" data-testid={`${testPrefix}-ascent`}>
              {byKey.get('ascentM')!.value}
            </span>
            <span className="stat-unit">m 爬升</span>
          </div>
        )}
        <div className="stat-cell">
          <span className="stat-value" data-testid={`${testPrefix}-count`}>{block.activityCount}</span>
          <span className="stat-unit">次活动</span>
        </div>
        <div className="stat-cell">
          <span className="stat-value" data-testid={`${testPrefix}-days`}>{block.activeDayCount}</span>
          <span className="stat-unit">天活跃</span>
        </div>
      </div>
      {byKey.has('movingTimeS') && (
        <div className="stat-foot muted">
          移动时间 <span data-testid={`${testPrefix}-moving`}>{byKey.get('movingTimeS')!.value}</span>
        </div>
      )}
    </div>
  );
}

export function StatsPanel() {
  const rs = useStatsRenderState();
  const scope = useAppStore((s) => s.scope);
  const config = useAppStore((s) => s.config);
  const totalActivities = useAppStore((s) => s.snapshot.timeline.intervals.length);
  const currentAct = rs.currentActivity;
  const filtered = scope.months.length > 0;
  const timezone = config?.timezone || 'Asia/Shanghai';
  const currentPres = buildCurrentRidePresentation(rs, { timezone });
  // Completed / empty states hide the current-ride card entirely (no placeholder wording).
  const showCurrentCard = !rs.empty && currentPres.visible && !!currentAct;

  return (
    <div className="stats-panel" data-testid="stats-panel">
      <div className="card cursor-card">
        <div className="card-header">
          <h3>截至当前回放</h3>
          <span className="badge badge-accent" data-testid="cursor-completed-badge">
            已完成 {rs.completedCount}/{totalActivities} 次
          </span>
        </div>
        <StatBlockView
          title="截至当前回放"
          sub={filtered ? `${scope.months.join('、')} 累计` : `${scope.year} 年累计`}
          block={rs.stats.cursor}
          testPrefix="stats-cursor"
        />
      </div>

      {showCurrentCard && (
        <div className="card current-ride-card" data-testid="stats-current">
          <div className="card-header">
            <h3>本次骑行</h3>
            {currentAct.subSport ? <span className="badge badge-accent">{currentAct.subSport}</span> : null}
          </div>
          <div className="ride-subtitle" data-testid="current-ride-subtitle">
            {currentAct.localStartDate} · {currentAct.fileName}
            {currentAct.crossMonth ? <span className="tag-cross-month">跨月（归开始月）</span> : null}
          </div>
          <div className="metric-cards">
            {currentPres.primaryItems.map((item) => (
              <div
                key={item.key}
                className="metric-card highlight"
                data-testid={`card-${item.key}`}
              >
                <MetricValue item={item} testId={PRIMARY_TEST_IDS[item.key] || `metric-current-${item.key}`} />
                <div className="metric-label">{item.label}</div>
              </div>
            ))}
            {currentPres.instantItems.map((item) => (
              <div className="metric-card" data-testid={`card-${item.key}`} key={item.key}>
                <MetricValue item={item} testId={`metric-current-${item.key}`} />
                <div className="metric-label">{item.label}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="card range-total-card">
        <div className="card-header">
          <h3>{filtered ? '所选范围合计' : '全年合计'}</h3>
          <span className="muted small" data-testid="range-total-scope">
            {filtered ? scope.months.join('、') : `${scope.year} 年全年`}
          </span>
        </div>
        {filtered ? (
          <>
            <StatBlockView
              title="所选范围合计"
              sub={`月份 ${scope.months.join('、')} 完整汇总`}
              block={rs.stats.scope}
              testPrefix="stats-scope"
            />
            <details className="annual-total-details" data-testid="annual-total-details">
              <summary className="small">全年合计（{scope.year} 年）</summary>
              <StatBlockView
                title="全年合计"
                sub={`${scope.year} 年全部室外骑行`}
                block={rs.stats.year}
                testPrefix="stats-annual"
              />
            </details>
          </>
        ) : (
          <StatBlockView
            title="全年合计"
            sub={`${scope.year} 年全部室外骑行完整汇总`}
            block={rs.stats.year}
            testPrefix="stats-annual"
          />
        )}
        <div className="muted tiny range-total-note">范围合计与完整年度汇总来自同一份年度明细；不随回放游标变化。</div>
      </div>
    </div>
  );
}
