// Export settings panel (review spec 3.4).
// Three video duration options (adaptive default / 90 s compact / custom integer seconds),
// a PNG poster with a range-synchronised title, endpoint privacy trim, task list
// (cancel / retry / download / preview) and an optional "render in this window" fallback.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from '../../shared/api/client';
import type { JobInfo } from '../../shared/types/api';
import { selectCanPlay, useAppStore } from '../../shared/state/store';
import { fmtDurationCn } from '../../domain/format';
import {
  computeMappedShortActivities,
  computeVideoTiming,
  validateDurationSeconds,
  type ExportDurationMode,
} from '../../domain/exportTiming';
import { approxDurationLabel, buildExportTitle, scopeRangeLabel } from './exportLabels';
import { createPngExportJob, createVideoExportJob, retryExportJob } from './exportClient';
import { runExportJobInBrowser } from './exporter';

type DurationChoice = 'adaptive' | 'fixed90' | 'custom';

const STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '进行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};
const STAGE_LABELS: Record<string, string> = {
  preparing: '准备环境',
  map_ready: '地图就绪',
  recording: '录制中',
  uploading: '上传中',
  transcoding: '转码中',
  completed: '已完成',
  export: '导出中',
};

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

/** Job ids are `<kind>-<yyyymmdd>-<seq><rand>`; sort by the server sequence, not by kind. */
function jobRecency(jobId: string): number {
  const m = /-(\d{8})-(\d{6})/.exec(jobId || '');
  return m ? Number(`${m[1]}${m[2]}`) : 0;
}

export function ExportPanel() {
  const config = useAppStore((s) => s.config);
  const scope = useAppStore((s) => s.scope);
  const snapshot = useAppStore((s) => s.snapshot);
  const allActivities = useAppStore((s) => s.allActivities);
  const loadingInitial = useAppStore((s) => s.loadingInitial);
  const loadingTracks = useAppStore((s) => s.loadingTracks);
  const loadError = useAppStore((s) => s.loadError);
  const basemapStatus = useAppStore((s) => s.basemapStatus);
  const basemapMessage = useAppStore((s) => s.basemapMessage);
  const crsError = useAppStore((s) => s.crsError);
  const jobs = useAppStore((s) => s.jobs);
  const trackProgress = useAppStore((s) => s.trackProgress);
  const upsertJob = useAppStore((s) => s.upsertJob);
  const refreshJobs = useAppStore((s) => s.refreshJobs);
  const removeJobs = useAppStore((s) => s.removeJobs);
  const retryBasemap = useAppStore((s) => s.retryBasemap);
  const requestReload = useAppStore((s) => s.requestReload);
  const canPlay = useAppStore(selectCanPlay);

  // ---- form state ----
  const [durationChoice, setDurationChoice] = useState<DurationChoice | null>(null);
  const [customDurationRaw, setCustomDurationRaw] = useState('90');
  const [pngTitle, setPngTitle] = useState('');
  const [titleEdited, setTitleEdited] = useState(false);
  const [resolutionIdx, setResolutionIdx] = useState(0);
  const [fps, setFps] = useState(30);
  const [videoFormat, setVideoFormat] = useState<'webm' | 'mp4'>('webm');
  const [trimEnabled, setTrimEnabled] = useState(false);
  const [trimMeters, setTrimMeters] = useState(300);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busyLocal, setBusyLocal] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);

  // ---- refs for polling / timers / local runner ----
  const timersRef = useRef<Set<number>>(new Set());
  const mountedRef = useRef(true);
  const pollingRef = useRef<Set<string>>(new Set());
  const localJobIdsRef = useRef<Set<string>>(new Set());
  const busyLocalRef = useRef<string | null>(null);
  const lastSubmitRef = useRef<{ key: string; at: number } | null>(null);

  const configVideo = config?.video;
  const resolutions =
    configVideo?.resolutionOptions && configVideo.resolutionOptions.length
      ? configVideo.resolutionOptions
      : [
          [1920, 1080],
          [1280, 720],
        ];
  const safeResolutionIdx = Math.min(Math.max(0, resolutionIdx), resolutions.length - 1);
  const [w, h] = resolutions[safeResolutionIdx] || [1920, 1080];
  const mp4Available = !!configVideo?.mp4Available;
  const fixed90Seconds = Math.max(1, Math.round(Number(configVideo?.durationOptions?.[0]) || 90));
  const effectiveFormat: 'webm' | 'mp4' = videoFormat === 'mp4' && mp4Available ? 'mp4' : 'webm';
  const effectiveFps = fps === 60 ? 60 : 30;

  // ---- derived scope / duration state ----
  const scopeKey = `${scope.year}|${scope.months.join(',')}`;
  const defaultTitle = buildExportTitle(scope);
  const effectiveTitle = titleEdited ? pngTitle : defaultTitle;
  const rangeLabel = scopeRangeLabel(scope);
  const baselineMs = snapshot.timeline.durationMs;
  const yearScopeCount = useMemo(
    () =>
      allActivities.filter(
        (a) =>
          a.classification === 'OUTDOOR_TRACK' &&
          a.localStartDate &&
          a.localStartDate.slice(0, 4) === String(scope.year),
      ).length,
    [allActivities, scope.year],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const t of timersRef.current) window.clearTimeout(t);
      timersRef.current.clear();
      pollingRef.current.clear();
    };
  }, []);

  // Range changes resync the default PNG title (user edits are kept only within the same range).
  useEffect(() => {
    setPngTitle(buildExportTitle(scope));
    setTitleEdited(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  useEffect(() => {
    if (!mp4Available && videoFormat === 'mp4') setVideoFormat('webm');
  }, [mp4Available, videoFormat]);

  // Load existing export jobs once so the task list survives a page refresh.
  useEffect(() => {
    let alive = true;
    apiClient
      .listJobs()
      .then((res) => {
        if (!alive) return;
        const items = (res.items || []).filter((j) => j.kind === 'png' || j.kind === 'video');
        if (items.length) refreshJobs(items);
      })
      .catch(() => {
        /* task list is best-effort */
      });
    return () => {
      alive = false;
    };
  }, [refreshJobs]);

  const schedule = useCallback((fn: () => void, ms: number) => {
    const t = window.setTimeout(() => {
      timersRef.current.delete(t);
      fn();
    }, ms);
    timersRef.current.add(t);
  }, []);

  const pollUntilDone = useCallback(
    (jobId: string) => {
      if (pollingRef.current.has(jobId)) return;
      pollingRef.current.add(jobId);
      const tick = async () => {
        if (!mountedRef.current) {
          pollingRef.current.delete(jobId);
          return;
        }
        try {
          const j = await apiClient.getJob(jobId);
          upsertJob(j);
          if (j.status === 'queued' || j.status === 'running') {
            schedule(() => {
              void tick();
            }, 900);
            return;
          }
        } catch {
          schedule(() => {
            void tick();
          }, 1800);
          return;
        }
        pollingRef.current.delete(jobId);
      };
      void tick();
    },
    [upsertJob, schedule],
  );

  const runLocal = async (jobId: string): Promise<void> => {
    if (busyLocalRef.current) {
      setPanelError(`正在本窗口渲染任务 ${busyLocalRef.current}，请等待完成后再试`);
      return;
    }
    busyLocalRef.current = jobId;
    setBusyLocal(jobId);
    try {
      await runExportJobInBrowser(jobId);
    } catch (err) {
      setPanelError(`本窗口渲染异常：${messageOf(err)}`);
    } finally {
      busyLocalRef.current = null;
      setBusyLocal(null);
      try {
        upsertJob(await apiClient.getJob(jobId));
      } catch {
        /* the runner already reported the terminal state */
      }
    }
  };

  // ---- duration option ----
  const defaultChoice: DurationChoice = configVideo?.defaultDurationMode === 'fixed' ? 'fixed90' : 'adaptive';
  const choice: DurationChoice = durationChoice ?? defaultChoice;
  const customValidation = validateDurationSeconds(customDurationRaw);
  const durationMode: ExportDurationMode = choice === 'adaptive' ? 'adaptive' : 'fixed';
  const fixedDurationSeconds =
    choice === 'fixed90'
      ? fixed90Seconds
      : choice === 'custom' && customValidation.ok
        ? customValidation.value
        : null;

  let targetMs: number | null = null;
  let timingError: string | null = null;
  if (choice === 'adaptive') {
    targetMs = baselineMs > 0 ? baselineMs : null;
  } else if (fixedDurationSeconds != null) {
    const timing = computeVideoTiming({
      baselineDurationMs: baselineMs,
      durationMode: 'fixed',
      durationSeconds: fixedDurationSeconds,
      fps: effectiveFps,
    });
    if (timing.ok) targetMs = timing.timing.targetDurationMs;
    else timingError = timing.message;
  }

  const shortActivities = useMemo(
    () =>
      targetMs != null && baselineMs > 0
        ? computeMappedShortActivities(snapshot.timeline, targetMs, effectiveFps)
        : [],
    [snapshot.timeline, targetMs, baselineMs, effectiveFps],
  );
  const fasterThanBaseline =
    choice !== 'adaptive' && targetMs != null && baselineMs > 0 && targetMs < baselineMs;

  // ---- task list / active job guard ----
  const allJobs = useMemo(
    () =>
      Object.values(jobs)
        .filter((j) => j.kind === 'png' || j.kind === 'video')
        .sort((a, b) => jobRecency(b.jobId) - jobRecency(a.jobId) || b.jobId.localeCompare(a.jobId)),
    [jobs],
  );
  const activeJobs = useMemo(
    () => allJobs.filter((j) => j.status === 'queued' || j.status === 'running'),
    [allJobs],
  );
  const historyJobs = useMemo(
    () => allJobs.filter((j) => j.status === 'failed' || j.status === 'cancelled'),
    [allJobs],
  );
  const hasActiveJob = activeJobs.length > 0;
  const activeJobHint = hasActiveJob
    ? `导出任务 ${activeJobs[0].jobId} 正在进行中，完成或取消后才能发起新导出。`
    : null;
  const jobList = useMemo(
    () =>
      [...activeJobs, ...allJobs.filter((j) => j.status === 'completed')]
        .sort((a, b) => jobRecency(b.jobId) - jobRecency(a.jobId) || b.jobId.localeCompare(a.jobId))
        .slice(0, 5),
    [activeJobs, allJobs],
  );

  // ---- export eligibility ----
  let disabledReason: string | null = null;
  if (!config) disabledReason = '正在读取服务配置…';
  else if (loadingInitial || loadingTracks)
    disabledReason = `正在加载轨迹缓存（${trackProgress.done}/${trackProgress.total || '…'}）…`;
  else if (snapshot.incomplete)
    disabledReason = '轨迹加载不完整：当前范围有轨迹缓存加载失败，已禁用导出以避免交付残缺结果';
  else if (loadError) disabledReason = `数据加载失败：${loadError}`;
  else if (!snapshot.includedActivities.length || baselineMs <= 0)
    disabledReason = '当前范围没有室外骑行轨迹，无法导出';
  else if (crsError) disabledReason = `坐标转换失败：${crsError}（地图导出已停止）`;
  else if (basemapStatus === 'loading') disabledReason = '底图加载中，底图就绪后才能导出…';
  else if (basemapStatus !== 'ready')
    disabledReason = `底图暂不可用：${basemapMessage || '当前视口未加载到可用瓦片'}（底图不可用时不会生成不含地图的导出）`;
  else if (!canPlay) disabledReason = '当前范围暂不可导出（加载中、轨迹不完整或范围为空）';

  const customInvalid = choice === 'custom' && !customValidation.ok;
  const pngDisabled = !!disabledReason || creating || hasActiveJob;
  const videoDisabled = !!disabledReason || creating || hasActiveJob || customInvalid;

  const showLoadRetry = !loadingInitial && !loadingTracks && (snapshot.incomplete || !!loadError || !!crsError);
  const showBasemapRetry = basemapStatus === 'basemap_unavailable';

  // ---- actions ----
  const buildTrimEndpoints = () => ({
    enabled: trimEnabled,
    meters: Number.isFinite(trimMeters) && trimMeters >= 0 ? Math.round(trimMeters) : 300,
  });

  const startExport = async (type: 'png' | 'video', forceLocal = false): Promise<void> => {
    if (disabledReason) {
      setPanelError(disabledReason);
      return;
    }
    if (hasActiveJob) {
      setPanelError(activeJobHint || '有导出任务正在进行中，请等待完成或取消后再试');
      return;
    }
    if (type === 'video' && customInvalid) {
      setPanelError(!customValidation.ok ? customValidation.message : '自定义时长不合法');
      return;
    }
    if (forceLocal && busyLocalRef.current) {
      setPanelError(`正在本窗口渲染任务 ${busyLocalRef.current}，请等待完成后再试`);
      return;
    }
    const trimEndpoints = buildTrimEndpoints();
    const submitKey = JSON.stringify({
      type,
      forceLocal,
      scopeKey,
      title: type === 'png' ? effectiveTitle.trim() || defaultTitle : null,
      width: w,
      height: h,
      format: type === 'video' ? effectiveFormat : null,
      fps: type === 'video' ? effectiveFps : null,
      durationMode: type === 'video' ? durationMode : null,
      durationSeconds: type === 'video' && durationMode === 'fixed' ? fixedDurationSeconds : null,
      trimEndpoints,
    });
    const now = Date.now();
    const lastSubmit = lastSubmitRef.current;
    if (lastSubmit && lastSubmit.key === submitKey && now - lastSubmit.at < 2000) {
      setPanelError('相同范围的导出请求正在处理中（2 秒内只允许一个活动任务），请稍候。');
      return;
    }
    lastSubmitRef.current = { key: submitKey, at: now };
    setPanelError(null);
    setCreating(true);
    try {
      let created: { jobId: string };
      if (type === 'png') {
        created = await createPngExportJob(
          {
            months: scope.months.slice(),
            year: scope.year,
            width: w,
            height: h,
            title: effectiveTitle.trim() || defaultTitle,
            trimEndpoints,
          },
          !forceLocal,
        );
      } else {
        const payload: Parameters<typeof apiClient.exportVideo>[0] = {
          months: scope.months.slice(),
          year: scope.year,
          playbackProfile: 'annual_v1',
          durationMode,
          width: w,
          height: h,
          fps: effectiveFps,
          format: effectiveFormat,
          trimEndpoints,
        };
        // Adaptive requests must NOT carry durationSeconds; fixed requests carry a positive integer.
        if (durationMode === 'fixed' && fixedDurationSeconds != null) {
          payload.durationSeconds = fixedDurationSeconds;
        }
        created = await createVideoExportJob(payload, !forceLocal);
      }
      try {
        upsertJob(await apiClient.getJob(created.jobId));
      } catch {
        /* the poller / runner below will fetch the job state */
      }
      if (forceLocal) {
        localJobIdsRef.current.add(created.jobId);
        pollUntilDone(created.jobId);
        void runLocal(created.jobId);
      } else {
        pollUntilDone(created.jobId);
      }
    } catch (err) {
      lastSubmitRef.current = null;
      setPanelError(`创建导出任务失败：${messageOf(err)}`);
    } finally {
      setCreating(false);
    }
  };

  const handleCancel = async (jobId: string): Promise<void> => {
    try {
      setPanelError(null);
      upsertJob(await apiClient.cancelJob(jobId));
    } catch (err) {
      setPanelError(`取消任务失败：${messageOf(err)}`);
    }
  };

  const handleRetry = async (jobId: string): Promise<void> => {
    if (hasActiveJob) {
      setPanelError(activeJobHint || '有导出任务正在进行中，请等待完成或取消后再试');
      return;
    }
    try {
      setPanelError(null);
      const isLocal = localJobIdsRef.current.has(jobId);
      if (isLocal && busyLocalRef.current) {
        setPanelError(`正在本窗口渲染任务 ${busyLocalRef.current}，请等待完成后再试`);
        return;
      }
      const retried = await retryExportJob(jobId, isLocal ? undefined : true);
      upsertJob(retried);
      if (isLocal) {
        pollUntilDone(jobId);
        void runLocal(jobId);
      } else if (retried.status === 'queued' || retried.status === 'running') {
        pollUntilDone(jobId);
      }
    } catch (err) {
      setPanelError(`重试任务失败：${messageOf(err)}`);
    }
  };

  const handleClearHistory = async (): Promise<void> => {
    if (clearing) return;
    setClearing(true);
    try {
      setPanelError(null);
      const res = await apiClient.clearExportJobs(false);
      removeJobs(res.jobIds || []);
      // Refresh once so a concurrent completion/cancel is reflected without guessing.
      try {
        const jobsRes = await apiClient.listJobs();
        const items = (jobsRes.items || []).filter((j) => j.kind === 'png' || j.kind === 'video');
        refreshJobs(items);
      } catch {
        /* local removal already happened */
      }
    } catch (err) {
      setPanelError(`清理历史任务失败：${messageOf(err)}`);
    } finally {
      setClearing(false);
    }
  };

  const renderJob = (j: JobInfo) => {
    const isVideo = j.kind === 'video';
    const output = j.outputFile || '';
    const statusLabel = STATUS_LABELS[j.status] || j.status;
    const stageLabel = STAGE_LABELS[j.stage] || j.stage || '导出中';
    return (
      <div
        key={j.jobId}
        className="job-item"
        data-testid={`job-row-${j.jobId}`}
        data-status={j.status}
        data-kind={j.kind}
      >
        <div className="job-row-top">
          <strong>{isVideo ? '视频' : 'PNG'}</strong> <code>{j.jobId.slice(-14)}</code>
          <span
            className={`status-pill status-${j.status}`}
            data-testid={`job-status-${j.jobId}`}
            data-status={j.status}
          >
            {statusLabel}
          </span>
        </div>
        {j.status !== 'failed' && j.status !== 'cancelled' && (
          <div className="progress-track">
            <div
              className="progress-fill"
              style={{ width: `${Math.round((j.progress || 0) * 100)}%` }}
            />
          </div>
        )}
        <div className="muted small">
          {j.status === 'cancelled'
            ? '已取消'
            : j.status === 'failed'
              ? `失败于「${stageLabel}」阶段`
              : `${stageLabel} · ${Math.round((j.progress || 0) * 100)}%${
                  j.total ? ` · ${j.processed}/${j.total}` : ''
                }`}
        </div>
        {j.status === 'failed' && j.errorMessage && (
          <div className="error-text small">
            {j.errorCode}: {j.errorMessage}
          </div>
        )}
        {j.status === 'cancelled' && (
          <div className="muted small job-cancelled-note" data-testid={`job-cancelled-note-${j.jobId}`}>
            已取消，未生成产物（取消不计为失败）
          </div>
        )}
        {j.status === 'completed' && j.outputFile && (
          <div className="job-actions">
            <a
              className="btn btn-small btn-primary"
              href={j.outputFile}
              download
              data-testid={`download-${j.jobId}`}
            >
              下载产物
            </a>
            {/\.(webm|mp4)$/i.test(output) && (
              <video
                src={j.outputFile}
                controls
                preload="metadata"
                className="job-preview-video"
                data-testid={`job-preview-${j.jobId}`}
              />
            )}
            {/\.png$/i.test(output) && (
              <img
                src={j.outputFile}
                alt="导出预览"
                className="job-preview-img"
                data-testid={`job-preview-${j.jobId}`}
              />
            )}
          </div>
        )}
        <div className="job-actions" style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
          {(j.status === 'queued' || j.status === 'running') && (
            <button
              type="button"
              className="btn btn-small btn-ghost"
              onClick={() => void handleCancel(j.jobId)}
              data-testid={`job-cancel-${j.jobId}`}
            >
              取消
            </button>
          )}
          {(j.status === 'failed' || j.status === 'cancelled') && (
            <button
              type="button"
              className="btn btn-small"
              onClick={() => void handleRetry(j.jobId)}
              disabled={hasActiveJob}
              data-testid={`job-retry-${j.jobId}`}
            >
              重试
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="export-panel card" data-testid="export-panel">
      <div className="card-header">
        <h3>导出总图与回放视频</h3>
        <span className="muted small">输出目录 data/exports</span>
      </div>

      {/* ---- Current range ---- */}
      <div className="export-section" data-testid="export-scope-section">
        <div className="field-row">
          <span>当前导出范围</span>
          <strong data-testid="export-range-label">{rangeLabel}</strong>
        </div>
        <div className="muted small" data-testid="export-scope-detail">
          室外活动：全年 {yearScopeCount} 次 · 可回放 {snapshot.includedActivities.length} 次 · 1× 基准时长{' '}
          {fmtDurationCn(baselineMs / 1000)}
        </div>
        <div className="muted small">
          导出范围跟随上方「范围：年份与月份」；PNG 默认标题随范围同步更新（可手动修改）。
        </div>
      </div>

      {disabledReason && (
        <div className="export-warning" data-testid="export-disabled-reason" role="status">
          <div>{disabledReason}</div>
          {(showLoadRetry || showBasemapRetry) && (
            <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
              {showLoadRetry && (
                <button
                  type="button"
                  className="btn btn-small btn-light"
                  onClick={requestReload}
                  data-testid="export-load-retry-btn"
                >
                  重试加载
                </button>
              )}
              {showBasemapRetry && (
                <button
                  type="button"
                  className="btn btn-small btn-light"
                  onClick={retryBasemap}
                  data-testid="export-basemap-retry-btn"
                >
                  重试底图
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {activeJobHint && (
        <div className="export-warning" data-testid="export-active-hint" role="status">
          {activeJobHint}
        </div>
      )}
      {panelError && (
        <div
          className="export-warning"
          data-testid="export-error"
          role="alert"
          style={{ background: '#fee2e2', color: '#991b1b', border: '1px solid #fca5a5' }}
        >
          {panelError}
        </div>
      )}

      {/* ---- PNG poster ---- */}
      <div className="export-section">
        <h4>PNG 年度轨迹总图</h4>
        <label className="field-row">
          标题
          <input
            className="input"
            style={{ flex: 1, minWidth: 150 }}
            value={effectiveTitle}
            onChange={(e) => {
              setPngTitle(e.target.value);
              setTitleEdited(true);
            }}
            data-testid="png-title-input"
          />
        </label>
        <div className="muted small">
          PNG 始终渲染当前范围全程（cursor = 范围终点），不受视频时长选项影响。
        </div>
        <button
          type="button"
          className="btn btn-primary full-width"
          onClick={() => void startExport('png')}
          disabled={pngDisabled}
          data-testid="export-png-btn"
        >
          {creating ? '正在创建…' : `导出 PNG 总图（${w}×${h}）`}
        </button>
      </div>

      {/* ---- Video ---- */}
      <div className="export-section">
        <h4>回放视频</h4>

        <div
          data-testid="duration-options"
          style={{ display: 'flex', flexDirection: 'column', gap: 5, marginBottom: 6 }}
        >
          <label className="checkbox-row" style={{ alignItems: 'flex-start', cursor: 'pointer' }}>
            <input
              type="radio"
              name="export-duration-mode"
              checked={choice === 'adaptive'}
              onChange={() => setDurationChoice('adaptive')}
              data-testid="duration-option-adaptive"
            />
            <span>
              <strong>年度总览自适应时长（默认）</strong>
              <span className="muted small">
                {' '}
                · 当前范围 1× {approxDurationLabel(baselineMs)}
              </span>
            </span>
          </label>

          <label className="checkbox-row" style={{ alignItems: 'flex-start', cursor: 'pointer' }}>
            <input
              type="radio"
              name="export-duration-mode"
              checked={choice === 'fixed90'}
              onChange={() => setDurationChoice('fixed90')}
              data-testid="duration-option-fixed90"
            />
            <span>
              <strong>{fixed90Seconds} 秒 · 紧凑短片</strong>
            </span>
          </label>

          <div className="checkbox-row" style={{ alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="radio"
                name="export-duration-mode"
                checked={choice === 'custom'}
                onChange={() => setDurationChoice('custom')}
                data-testid="duration-option-custom"
              />
              <strong>自定义时长</strong>
            </label>
            <input
              className="input"
              type="number"
              min={1}
              step={1}
              inputMode="numeric"
              value={customDurationRaw}
              onChange={(e) => {
                setCustomDurationRaw(e.target.value);
                setDurationChoice('custom');
              }}
              style={{ width: 84 }}
              aria-label="自定义时长（秒）"
              data-testid="custom-duration-input"
            />
            <span className="muted small">秒</span>
          </div>
          {customInvalid && (
            <div className="error-text small" data-testid="custom-duration-error" role="alert">
              {customValidation.ok ? '' : customValidation.message}
            </div>
          )}
        </div>

        <div className="muted small" data-testid="duration-hint" style={{ lineHeight: 1.55, margin: '4px 0 6px 0' }}>
          <div data-testid="duration-baseline">
            当前范围 1× 基准时长：{fmtDurationCn(baselineMs / 1000)}（{baselineMs} ms）
          </div>
          {choice === 'adaptive' && baselineMs > 0 && (
            <div data-testid="duration-target">目标时长：{approxDurationLabel(baselineMs)}（自适应 = 1× 基准）</div>
          )}
          {choice !== 'adaptive' && fixedDurationSeconds != null && !timingError && (
            <div data-testid="duration-target">目标时长：{fixedDurationSeconds} 秒</div>
          )}
          {timingError && (
            <div className="error-text small" data-testid="duration-timing-error">
              {timingError}
            </div>
          )}
          {fasterThanBaseline && <div data-testid="duration-faster-hint">短片将加快轨迹展示</div>}
          {shortActivities.length > 0 && (
            <div data-testid="duration-short-hint">
              部分活动可能在相邻帧之间完成（{shortActivities.length} 个活动）
            </div>
          )}
        </div>

        <div className="field-row">
          <label>
            格式{' '}
            <select
              className="select"
              value={effectiveFormat}
              onChange={(e) => setVideoFormat(e.target.value as 'webm' | 'mp4')}
              data-testid="video-format-select"
            >
              <option value="webm">WebM（默认可用）</option>
              <option value="mp4" disabled={!mp4Available}>
                MP4{mp4Available ? '' : '（需配置 FFmpeg）'}
              </option>
            </select>
          </label>
          <label>
            帧率{' '}
            <select
              className="select"
              value={effectiveFps}
              onChange={(e) => setFps(Number(e.target.value) === 60 ? 60 : 30)}
              data-testid="export-fps-select"
            >
              <option value={30}>30 fps</option>
              <option value={60}>60 fps</option>
            </select>
          </label>
        </div>
        <label className="field-row">
          分辨率
          <select
            className="select"
            value={safeResolutionIdx}
            onChange={(e) => setResolutionIdx(Number(e.target.value))}
            data-testid="export-resolution-select"
          >
            {resolutions.map((r, i) => (
              <option key={`${r[0]}x${r[1]}`} value={i}>
                {r[0]} × {r[1]}
              </option>
            ))}
          </select>
        </label>
        {!mp4Available && (
          <div className="muted small" data-testid="mp4-unavailable-note">
            未检测到 FFmpeg：WebM 可直接导出，MP4 暂不可用。
          </div>
        )}

        <button
          type="button"
          className="btn btn-primary full-width"
          onClick={() => void startExport('video')}
          disabled={videoDisabled}
          data-testid="export-video-btn"
        >
          {creating
            ? '正在创建…'
            : `导出 ${effectiveFormat.toUpperCase()} 回放视频（${
                choice === 'adaptive' ? '自适应时长' : `${fixedDurationSeconds ?? '?'} 秒`
              }）`}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-small full-width"
          onClick={() => void startExport('video', true)}
          disabled={videoDisabled || !!busyLocal}
          data-testid="export-local-render-btn"
          title="服务端无头浏览器不可用时，在当前窗口内渲染并上传"
        >
          {busyLocal ? `正在本窗口渲染任务 ${busyLocal.slice(-10)}…` : '在当前窗口渲染并上传（备用）'}
        </button>
        {busyLocal && (
          <div className="muted small" data-testid="export-local-busy">
            正在本窗口渲染任务 {busyLocal}…
          </div>
        )}
      </div>

      {/* ---- Privacy trim ---- */}
      <div className="export-section privacy-section">
        <h4>隐私与起终点裁剪</h4>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={trimEnabled}
            onChange={(e) => setTrimEnabled(e.target.checked)}
            data-testid="trim-toggle"
          />
          隐藏轨迹起终点周边（默认关闭）
        </label>
        {trimEnabled && (
          <label className="field-row">
            裁剪距离（米）
            <input
              className="input"
              type="number"
              min={50}
              max={2000}
              step={50}
              value={trimMeters}
              onChange={(e) => setTrimMeters(Number(e.target.value))}
              data-testid="trim-meters-input"
            />
          </label>
        )}
        <div className="muted small">
          仅作用于导出几何显示与导出视野，不修改原始轨迹缓存与统计数值；裁剪后无任何可画线时导出会明确失败，过短的活动会从画面省略并在导出图上提示。
        </div>
      </div>

      {/* ---- Jobs ---- */}
      {(jobList.length > 0 || historyJobs.length > 0) && (
        <div className="job-list" data-testid="export-job-list">
          <div className="job-list-head">
            <h4>导出任务状态</h4>
            {historyJobs.length > 0 && (
              <button
                type="button"
                className="btn btn-small btn-ghost"
                onClick={() => void handleClearHistory()}
                disabled={clearing}
                title="清理失败与已取消记录，不删除已完成产物"
                data-testid="clear-export-history-btn"
              >
                {clearing ? '清理中…' : `清理失败/取消记录（${historyJobs.length}）`}
              </button>
            )}
          </div>
          <div className="muted small job-list-note">
            默认展示最近 5 条进行中/已完成任务；失败与取消记录折叠在下方，不计为失败统计。
          </div>
          {jobList.map(renderJob)}
          {historyJobs.length > 0 && (
            <details className="job-history" data-testid="job-history">
              <summary>
                失败与已取消记录（{historyJobs.length}）— 已折叠
              </summary>
              <div className="job-history-items">{historyJobs.map(renderJob)}</div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
