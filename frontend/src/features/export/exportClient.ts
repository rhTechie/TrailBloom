// Small export-job creation helpers for ExportPanel.
// The default path creates a job through the API client, which lets the backend start its
// headless browser worker. The "render in this window" fallback creates the job with
// `autoStart=false` so the local runner is the only driver (and its reports/artifact are accepted
// while the job stays queued/running).
import { apiClient } from '../../shared/api/client';
import type { JobInfo } from '../../shared/types/api';

type PngPayload = Parameters<typeof apiClient.exportPng>[0];
type VideoPayload = Parameters<typeof apiClient.exportVideo>[0];

async function postJson<T>(path: string, payload: unknown, timeoutMs = 30000): Promise<T> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`/api/v1${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`;
      try {
        const body = await res.json();
        const d = (body as any)?.detail;
        detail = typeof d === 'string' ? d : JSON.stringify(d ?? body);
      } catch {
        /* keep status text */
      }
      throw new Error(detail);
    }
    return (await res.json()) as T;
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error(`创建导出任务超时（${Math.round(timeoutMs / 1000)} 秒）`);
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export function createPngExportJob(
  payload: PngPayload,
  autoStart = true,
): Promise<{ jobId: string }> {
  if (autoStart) return apiClient.exportPng(payload);
  return postJson<{ jobId: string }>('/export/png?autoStart=false', payload);
}

export function createVideoExportJob(
  payload: VideoPayload,
  autoStart = true,
): Promise<{ jobId: string }> {
  if (autoStart) return apiClient.exportVideo(payload);
  return postJson<{ jobId: string }>('/export/video?autoStart=false', payload);
}

/**
 * Retry a failed/cancelled export job. `autoStart` selects whether the backend should start its
 * headless worker: explicit `true` re-runs a job whose original creation had autoStart=false
 * (e.g. a local-rendered job retried after a page reload).
 */
export function retryExportJob(jobId: string, autoStart?: boolean): Promise<JobInfo> {
  const query = autoStart === undefined ? '' : `?autoStart=${autoStart ? 'true' : 'false'}`;
  return postJson<JobInfo>(`/jobs/${encodeURIComponent(jobId)}/retry${query}`, {});
}
