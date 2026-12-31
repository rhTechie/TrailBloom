import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient } from '../shared/api/client';
import { selectRenderState, useAppStore } from '../shared/state/store';
import { MapView } from '../features/map/MapView';
import { PlaybackBar } from '../features/playback/PlaybackBar';
import { ensureInteractiveClockRunning } from '../features/playback/playbackClock';
import { StatsPanel } from '../features/statistics/StatsPanel';
import { MonthFilter } from '../features/filters/MonthFilter';
import { ExportPanel } from '../features/export/ExportPanel';
import { runExportJobInBrowser } from '../features/export/exporter';
import { fmtKm } from '../domain/format';

export function App() {
  const exportJobId = new URLSearchParams(window.location.search).get('exportJob');
  if (exportJobId) return <ExportJobRunnerPage jobId={exportJobId} />;
  return <Workbench />;
}

function ExportJobRunnerPage({ jobId }: { jobId: string }) {
  const [statusText, setStatusText] = useState('准备导出环境…');
  useEffect(() => {
    document.title = 'TrailBloom Export Runner';
    let alive = true;
    const t = window.setInterval(() => {
      const st = window.__exportJobStatus;
      if (alive && st) setStatusText(`progress=${(st.progress * 100).toFixed(1)}% done=${st.done} ok=${st.ok}`);
    }, 500);
    runExportJobInBrowser(jobId).catch(() => {});
    return () => { alive = false; window.clearInterval(t); };
  }, [jobId]);
  return (
    <div style={{ padding: 32, fontFamily: 'sans-serif', background: '#0f172a', color: '#fff', minHeight: '100vh' }}>
      <h2>TrailBloom 导出任务执行页</h2>
      <p>JobId: <code data-testid="runner-job-id">{jobId}</code></p>
      <p data-testid="runner-status">{statusText}</p>
    </div>
  );
}

function isInteractiveOrEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'SUMMARY', 'OPTION', 'VIDEO', 'AUDIO'].includes(tag)) return true;
  return !!target.closest('button, a, input, textarea, select, summary, video, audio, [contenteditable="true"], [role="button"]');
}

function Workbench() {
  const health = useAppStore((s) => s.health);
  const config = useAppStore((s) => s.config);
  const loadingInitial = useAppStore((s) => s.loadingInitial);
  const loadingTracks = useAppStore((s) => s.loadingTracks);
  const loadError = useAppStore((s) => s.loadError);
  const basemapStatus = useAppStore((s) => s.basemapStatus);
  const basemapMessage = useAppStore((s) => s.basemapMessage);
  const trackProgress = useAppStore((s) => s.trackProgress);
  const reloadToken = useAppStore((s) => s.reloadToken);
  const snapshot = useAppStore((s) => s.snapshot);
  const allActivities = useAppStore((s) => s.allActivities);
  const scope = useAppStore((s) => s.scope);
  const classificationCounts = useAppStore((s) => s.classificationCounts);
  const crsError = useAppStore((s) => s.crsError);
  const retryBasemap = useAppStore((s) => s.retryBasemap);
  const requestReload = useAppStore((s) => s.requestReload);

  const loadGenRef = useRef(0);
  const hasDataRef = useRef(false);

  useEffect(() => {
    ensureInteractiveClockRunning();
    // Read-only debug hooks for browser acceptance scripts (no UI behaviour depends on them).
    (window as any).__trailbloomDebug = {
      getRenderState: () => selectRenderState(useAppStore.getState()),
      getState: () => useAppStore.getState(),
    };
  }, []);

  const reloadData = useCallback(async () => {
    const gen = ++loadGenRef.current;
    const isInitial = !hasDataRef.current;
    useAppStore.getState().setLoadState({
      loadingInitial: isInitial,
      loadingTracks: true,
      loadError: null,
      trackProgress: { done: 0, total: 0 },
    });
    try {
      const [cfg, hl] = await Promise.all([apiClient.config(), apiClient.health()]);
      if (gen !== loadGenRef.current) return;
      const all = await apiClient.listAllActivities();
      if (gen !== loadGenRef.current) return;
      const counts: Record<string, number> = {};
      for (const it of all) counts[it.classification] = (counts[it.classification] || 0) + 1;
      const outdoor = all.filter((it) => it.classification === 'OUTDOOR_TRACK');
      useAppStore.getState().setLoadState({ trackProgress: { done: 0, total: outdoor.length } });
      const { tracksById, failedTrackIds } = await apiClient.loadTrackPool(
        outdoor.map((a) => a.id),
        'full',
        (done, total) => {
          if (gen === loadGenRef.current) {
            useAppStore.getState().setLoadState({ trackProgress: { done, total } });
          }
        },
      );
      if (gen !== loadGenRef.current) return;
      let report: any = null;
      try { report = await apiClient.getScanReport(); } catch {}
      if (gen !== loadGenRef.current) return;
      hasDataRef.current = true;
      useAppStore.getState().applyLoadedData({
        config: cfg,
        health: hl,
        allActivities: outdoor,
        classificationCounts: counts,
        tracksById,
        failedTrackIds,
        scanReport: report,
      });
    } catch (err: any) {
      if (gen !== loadGenRef.current) return;
      useAppStore.getState().setLoadState({
        loadingInitial: false,
        loadingTracks: false,
        loadError: `加载数据失败：${err?.message || String(err)}`,
      });
    }
  }, []);

  useEffect(() => {
    void reloadData();
  }, [reloadToken, reloadData]);

  // Keyboard space toggles play/pause through the same command as the button.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isInteractiveOrEditable(e.target)) return;
      e.preventDefault();
      useAppStore.getState().toggle();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const filteredMonths = scope.months;
  const scopeLabel = filteredMonths.length ? filteredMonths.slice(5).join('、') : '全年';

  return (
    <div className="workbench" data-testid="workbench">
      <header className="top-header">
        <div className="brand">
          <span className="brand-mark">TB</span>
          <div>
            <h1>TrailBloom · 年度骑行轨迹回放</h1>
            <div className="brand-sub muted">
              {scope.year || '—'} 年 · {scopeLabel} · 室外 {allActivities.length} 次 · {fmtKm(snapshot.scopeSummary.distanceM)} km
            </div>
          </div>
        </div>
        <div className="header-actions">
          <span className="health-chip" data-testid="health-chip" data-status={health?.status || ''}>
            {health ? `数据就绪 · ${config?.timezone || 'Asia/Shanghai'}` : '连接中…'}
          </span>
        </div>
      </header>

      {loadError && (
        <div className="global-error" data-testid="global-error">
          <span>{loadError}</span>
          <button type="button" className="btn btn-small btn-light" onClick={requestReload} data-testid="retry-load-top-btn">
            重试加载
          </button>
        </div>
      )}

      <main className="workbench-grid">
        <div className="map-column">
          <MonthFilter />
          <div className="map-card">
            {loadingInitial ? (
              <div className="map-loading" data-testid="map-loading">
                正在加载室外轨迹缓存（{trackProgress.done}/{trackProgress.total || '…'}）…
                <div className="progress-track map-loading-track">
                  <div
                    className="progress-fill"
                    style={{ width: `${trackProgress.total ? Math.round((trackProgress.done / trackProgress.total) * 100) : 5}%` }}
                  />
                </div>
              </div>
            ) : (
              <MapView />
            )}
            {loadingTracks && !loadingInitial && (
              <div className="map-reloading" data-testid="map-reloading">
                正在刷新轨迹缓存（{trackProgress.done}/{trackProgress.total || '…'}）…
              </div>
            )}
          </div>
          <div
            className={`basemap-notice status-${basemapStatus} ${basemapStatus === 'basemap_unavailable' ? '' : 'hidden'}`}
            data-testid="basemap-status"
            data-status={basemapStatus}
          >
            {basemapStatus === 'basemap_unavailable' && (
              <>
                <span>底图暂不可用：{basemapMessage || '无法加载底图瓦片'}</span>
                <button type="button" className="btn btn-small btn-light" onClick={retryBasemap} data-testid="basemap-retry-btn">
                  重试底图
                </button>
              </>
            )}
          </div>
          {crsError && (
            <div className="basemap-notice status-basemap_unavailable" data-testid="crs-error-notice" role="alert">
              {crsError}（已停止使用该视口的数据与地图导出）
            </div>
          )}
          <PlaybackBar />
        </div>

        <aside className="side-column">
          <StatsPanel />
          <details className="card export-collapse" data-testid="export-collapse">
            <summary className="collapse-summary">导出总图与回放视频（设置）</summary>
            <ExportPanel />
          </details>
          <ScanAndDiagnostics />
        </aside>
      </main>
    </div>
  );
}

function ScanAndDiagnostics() {
  const classificationCounts = useAppStore((s) => s.classificationCounts);
  const scanReport = useAppStore((s) => s.scanReport);
  const allActivities = useAppStore((s) => s.allActivities);
  const snapshotDiagnostics = useAppStore((s) => s.snapshot.diagnostics);
  const jobs = useAppStore((s) => s.jobs);
  const [open, setOpen] = useState(false);
  const [allItems, setAllItems] = useState<any[]>([]);
  const [diagnostics, setDiagnostics] = useState<any[]>([]);
  const [clsFilter, setClsFilter] = useState<string>('ALL');
  const [reloadToken, setReloadToken] = useState(0);
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(0);
  const [forceScan, setForceScan] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    apiClient
      .listActivities({
        page: 1,
        pageSize: 1000,
        classification: clsFilter === 'ALL' ? undefined : clsFilter,
      })
      .then((r) => setAllItems(r.items))
      .catch(() => setAllItems([]));
    apiClient
      .getDiagnostics({ limit: 120 })
      .then((r) => setDiagnostics(r.items || []))
      .catch(() => setDiagnostics([]));
  }, [open, clsFilter, reloadToken]);

  const runScan = async () => {
    if (scanning) return;
    setScanning(true);
    setScanError(null);
    let scanOk = false;
    try {
      const { jobId } = await apiClient.startScan(undefined, forceScan);
      useAppStore.getState().upsertJob(await apiClient.getJob(jobId));
      for (;;) {
        const j = await apiClient.getJob(jobId);
        useAppStore.getState().upsertJob(j);
        setScanProgress(Math.round((j.progress || 0) * 100));
        if (j.status !== 'queued' && j.status !== 'running') {
          if (j.status === 'failed') setScanError(`扫描失败：${j.errorCode || ''} ${j.errorMessage || ''}`);
          else if (j.status === 'completed') scanOk = true;
          break;
        }
        await new Promise((r) => window.setTimeout(r, 500));
      }
      // A successful scan atomically replaces the full snapshot. A failed/cancelled scan keeps the
      // last verified snapshot and only surfaces the failure reason (no destructive reload).
      if (scanOk) {
        useAppStore.getState().requestReload();
        setReloadToken((x) => x + 1);
      }
    } catch (err: any) {
      setScanError(`扫描失败：${err?.message || String(err)}`);
    } finally {
      setScanning(false);
    }
  };

  const activeScan = Object.values(jobs).find(
    (j) => j.kind === 'scan' && (j.status === 'running' || j.status === 'queued'),
  );
  const qualityActivities = allActivities.filter((a) => (a.qualityFlags || []).length > 0);

  return (
    <div className="card diagnostics-card" data-testid="diagnostics-card">
      <details onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
        <summary className="diag-summary">
          扫描、质量标记与诊断（{Object.values(classificationCounts).reduce((a, b) => a + b, 0) || allActivities.length} 文件汇总）
        </summary>
        <div className="diag-body">
          <div className="scan-controls">
            <label className="muted small force-check">
              <input type="checkbox" checked={forceScan} onChange={(e) => setForceScan(e.target.checked)} disabled={scanning} /> 强制重解析
            </label>
            <button type="button" className="btn btn-light btn-small" onClick={runScan} disabled={scanning} data-testid="scan-btn">
              {scanning ? `扫描中 ${scanProgress}%` : '增量扫描 FIT'}
            </button>
            {activeScan && (
              <span className="muted small">扫描任务运行中：{Math.round((activeScan.progress || 0) * 100)}%</span>
            )}
          </div>
          {scanError && <div className="error-text small">{scanError}</div>}
          <div className="muted small scan-summary" data-testid="dataset-footer">
            室外轨迹 {allActivities.length} 个 · 室内排除 {classificationCounts.INDOOR ?? 0} 个
            {scanReport && scanReport.totalFitFilesFound != null && (
              <span>
                {' '}· 最近扫描：共 {scanReport.totalFitFilesFound} 个文件，耗时 {scanReport.elapsedMs}ms，峰值内存 {scanReport.peakProcessMemoryMb}MB，
                只读校验 {scanReport.sourceIntegrity?.verifiedReadOnly ? '通过' : '未通过'}
              </span>
            )}
          </div>
          <div className="diag-counts">
            {Object.entries(classificationCounts).map(([k, v]) => (
              <div key={k} className="diag-count-row"><span>{k}</span><strong>{v}</strong></div>
            ))}
          </div>
          <div className="muted small quality-list" data-testid="quality-markers-list">
            原始质量标记（不在地图与导出中显示）：
            {qualityActivities.length === 0 ? (
              <span>无</span>
            ) : (
              qualityActivities.slice(0, 20).map((a) => (
                <div key={a.id} className="quality-row">
                  <strong>{a.localStartDate || '—'}</strong> {a.fileName}
                  <span className="badge">{a.qualityFlags?.join('/')}</span>
                </div>
              ))
            )}
          </div>
          <div className="field-row" style={{ marginTop: 8 }}>
            <select className="select" value={clsFilter} onChange={(e) => setClsFilter(e.target.value)} data-testid="diag-class-select">
              <option value="ALL">全部分类</option>
              {['OUTDOOR_TRACK', 'OUTDOOR_NO_TRACK', 'INDOOR', 'NON_CYCLING', 'REVIEW_REQUIRED', 'PARSE_ERROR'].map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <div className="diag-section-title">活动分类与人工覆盖</div>
          <div className="diag-list">
            {allItems.slice(0, 40).map((a) => (
              <div key={a.id} className="diag-item">
                <div className="small"><strong>{a.localStartDate || '—'}</strong> {a.fileName} <span className="badge">{a.classification}</span></div>
                <div className="muted tiny">{a.classificationReason}</div>
                <select
                  className="select select-tiny"
                  defaultValue="AUTO"
                  onChange={async (e) => {
                    await apiClient.setClassificationOverride(a.id, e.target.value);
                    setReloadToken((x) => x + 1);
                    window.location.reload();
                  }}
                >
                  <option value="AUTO">自动规则（保持/清除覆盖）</option>
                  {['OUTDOOR_TRACK', 'OUTDOOR_NO_TRACK', 'INDOOR', 'NON_CYCLING', 'REVIEW_REQUIRED'].map((c) => (
                    <option key={c} value={c}>人工设为 {c}</option>
                  ))}
                </select>
              </div>
            ))}
          </div>
          <div className="diag-section-title">
            诊断列表（年度回放快照 {snapshotDiagnostics.length} 条 · 后端最近 {diagnostics.length} 条）
          </div>
          <div className="diag-list" data-testid="diagnostics-list">
            {snapshotDiagnostics.map((d) => (
              <div key={`snap-${d.activityId}-${d.code}`} className="diag-item tiny" data-testid={`snapshot-diag-${d.code}`}>
                <span className="badge sev-warning">快照</span>{' '}
                <strong>{d.code}</strong> {d.message}
              </div>
            ))}
            {diagnostics.slice(0, 60).map((d, i) => (
              <div key={`${d.id ?? i}`} className="diag-item tiny">
                <span className={`badge sev-${d.severity || 'info'}`}>{d.severity || 'INFO'}</span>{' '}
                <strong>{d.code}</strong> {d.message}
              </div>
            ))}
            {diagnostics.length === 0 && snapshotDiagnostics.length === 0 && (
              <div className="muted small">暂无诊断记录。</div>
            )}
          </div>
        </div>
      </details>
    </div>
  );
}
