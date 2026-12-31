import { useEffect, useState } from 'react';
import { selectCanPlay, useAppStore, useRenderState } from '../../shared/state/store';
import { ANNUAL_SPEED_OPTIONS, type AnnualSpeed } from '../../domain/annualPlayback';
import { fmtMinSec, fmtRecordDateCn, fmtScopeLabel } from '../../domain/format';

const SCRUB_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown',
]);

export function PlaybackBar() {
  const rs = useRenderState();
  const canPlay = useAppStore(selectCanPlay);
  const isPlaying = useAppStore((s) => s.isPlaying);
  const speed = useAppStore((s) => s.speed);
  const scrubbing = useAppStore((s) => s.scrubbing);
  const loadingInitial = useAppStore((s) => s.loadingInitial);
  const loadingTracks = useAppStore((s) => s.loadingTracks);
  const incomplete = useAppStore((s) => s.snapshot.incomplete);
  const scope = useAppStore((s) => s.scope);
  const config = useAppStore((s) => s.config);
  const trackProgress = useAppStore((s) => s.trackProgress);
  const snapshot = useAppStore((s) => s.snapshot);
  const toggle = useAppStore((s) => s.toggle);
  const restart = useAppStore((s) => s.restart);
  const seek = useAppStore((s) => s.seek);
  const setSpeed = useAppStore((s) => s.setSpeed);
  const beginScrub = useAppStore((s) => s.beginScrub);
  const endScrub = useAppStore((s) => s.endScrub);
  const jumpToActivity = useAppStore((s) => s.jumpToActivity);
  const requestOverview = useAppStore((s) => s.requestOverview);
  const requestReload = useAppStore((s) => s.requestReload);

  const buffering = useAppStore((s) => s.buffering);
  const duration = rs.durationMs;
  const maxMs = Math.max(1, duration);
  const presentationCursor = rs.presentationCursorMs ?? rs.cursorMs;
  const sliderValue = Math.min(Math.max(0, presentationCursor), maxMs);
  const tz = config?.timezone || 'Asia/Shanghai';
  const loading = loadingInitial || loadingTracks;
  const [bufferVisible, setBufferVisible] = useState(false);

  // Map preparation shorter than 300 ms stays invisible; longer waits show a small status next
  // to the playback bar (never drawn into the exported video canvas).
  useEffect(() => {
    if (!buffering) {
      setBufferVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setBufferVisible(true), 300);
    return () => window.clearTimeout(timer);
  }, [buffering]);

  // Drag lifecycle: window-level listeners so releasing outside the slider still commits/resumes.
  useEffect(() => {
    if (!scrubbing) return;
    const onPointerUp = () => endScrub(false);
    const onPointerCancel = () => endScrub(true);
    const onKeyUp = (e: KeyboardEvent) => {
      if (SCRUB_KEYS.has(e.key)) endScrub(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') endScrub(true);
    };
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [scrubbing, endScrub]);

  const canOverview = !!rs.scope && duration > 0 && !rs.empty;
  const currentId = rs.currentActivity?.id || '';
  const jumpActivities = snapshot.includedActivities;
  const failedTrackCount = snapshot.diagnostics.filter((d) => d.code === 'TRACK_LOAD_FAILED').length;
  const missingDiagnostics = snapshot.diagnostics.filter((d) => d.code !== 'TRACK_LOAD_FAILED');

  return (
    <div className="playback-bar" data-testid="playback-bar">
      {incomplete && (
        <div className="playback-banner banner-error" data-testid="incomplete-banner" role="alert">
          <span>
            轨迹加载不完整：所选范围有 {failedTrackCount} 条轨迹未成功加载，
            年度回放与导出已暂停。
          </span>
          <button type="button" className="btn btn-small btn-light" onClick={requestReload} data-testid="retry-load-btn">
            重试加载
          </button>
        </div>
      )}
      {!incomplete && !loading && rs.empty && (
        <div className="playback-banner banner-info" data-testid="empty-range-banner">
          该范围没有室外骑行（{fmtScopeLabel(scope)}）。
        </div>
      )}
      {loading && (
        <div className="playback-banner banner-info" data-testid="loading-banner">
          正在加载室外轨迹缓存（{trackProgress.done}/{trackProgress.total || '…'}）…
        </div>
      )}
      {!incomplete && !loading && missingDiagnostics.length > 0 && (
        <div className="playback-banner banner-info" data-testid="diagnostics-banner" role="status">
          有 {missingDiagnostics.length} 条室外活动未纳入回放（缺少开始时间、本地日期或可绘制轨迹）；
          详见右侧「扫描、质量标记与诊断」。年度合计与范围合计同样只统计已纳入的活动。
        </div>
      )}

      <div className="pb-top-row">
        <div className="pb-buttons">
          <button
            type="button"
            className="btn btn-primary btn-play"
            onClick={toggle}
            disabled={!canPlay}
            data-testid="play-toggle"
            title="播放 / 暂停（空格）"
          >
            {isPlaying ? '⏸ 暂停' : '▶ 播放'}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={restart}
            disabled={!canPlay}
            data-testid="restart-btn"
            title="回到开头并立即播放"
          >
            ⏮ 重播
          </button>
          <button
            type="button"
            className="btn btn-light"
            onClick={requestOverview}
            disabled={!canOverview}
            data-testid="fit-overview-btn"
            title="恢复当前范围总览视角"
          >
            ⤢ 总览
          </button>
          <span className="pb-profile-chip" data-testid="playback-profile">年度总览自适应时长</span>
          {bufferVisible && (
            <span className="pb-buffer-chip" data-testid="buffer-indicator" role="status">
              正在准备地图
            </span>
          )}
        </div>

        <div className="pb-speeds" role="group" aria-label="倍速" data-testid="speed-group">
          {ANNUAL_SPEED_OPTIONS.map((sp) => (
            <button
              key={sp}
              type="button"
              className={`speed-btn ${speed === sp ? 'active' : ''}`}
              onClick={() => setSpeed(sp as AnnualSpeed)}
              data-testid={`speed-${sp}`}
              aria-pressed={speed === sp}
            >
              {sp}×
            </button>
          ))}
        </div>

        <div className="pb-clock-readout">
          <div className="pb-logical-time" data-testid="logical-time">
            <span className="pb-time-prefix">回放</span> {fmtMinSec(sliderValue)}
            <span className="muted"> / {fmtMinSec(duration)}</span>
          </div>
          <div className="pb-real-time" data-testid="real-time">
            骑行记录 {fmtRecordDateCn(rs.recordTimestampUtcMs, tz)}
          </div>
        </div>
      </div>

      <input
        className="pb-slider"
        type="range"
        min={0}
        max={maxMs}
        step={10}
        value={sliderValue}
        disabled={duration <= 0}
        aria-label="年度回放进度"
        data-testid="cursor-slider"
        onPointerDown={() => beginScrub()}
        onKeyDown={(e: any) => {
          if (SCRUB_KEYS.has(e.key)) beginScrub();
        }}
        onBlur={() => {
          if (useAppStore.getState().scrubbing) endScrub(false);
        }}
        onChange={(e) => seek(Number(e.target.value))}
      />

      <div className="pb-bottom-row">
        <div className="pb-range-label muted" data-testid="playback-range-label">
          {fmtScopeLabel(scope)} · 1× 基准 {fmtMinSec(duration)}
          {rs.empty ? '' : ` · 已完成 ${rs.completedCount}/${jumpActivities.length} 次活动`}
        </div>
        <div className="pb-current-activity">
          {rs.currentActivity ? (
            <span data-testid="current-activity-label">
              当前活动：<strong>{rs.currentActivity.localStartDate}</strong> · {rs.currentActivity.fileName}
              {rs.currentActivity.crossMonth ? <em className="tag-cross-month">跨月</em> : null}
              （进度 {(rs.currentProgress * 100).toFixed(1)}%）
            </span>
          ) : (
            <span className="muted" data-testid="current-activity-label">
              {rs.timelineState === 'completed'
                ? '已播放至末尾（全部所选活动完成）'
                : loading
                  ? '正在加载轨迹…'
                  : '当前范围没有可播放的室外活动'}
            </span>
          )}
        </div>
        <label className="pb-jump">
          定位活动：
          <select
            className="select"
            data-testid="activity-jump-select"
            value={currentId}
            disabled={jumpActivities.length === 0}
            onChange={(e) => jumpToActivity(e.target.value || null)}
          >
            <option value="">选择活动跳转...</option>
            {jumpActivities.map((a) => (
              <option key={a.id} value={a.id}>
                {a.localStartDate} · {(a.distanceM != null ? (a.distanceM / 1000).toFixed(1) : '—')} km
              </option>
            ))}
          </select>
        </label>
      </div>
    </div>
  );
}
