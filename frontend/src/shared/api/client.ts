// Typed API client for /api/v1. Frontend never reads FIT or backend cache files directly.
import type {
  ActivityItem,
  ActivityListResponse,
  AppConfig,
  HealthResponse,
  JobInfo,
  StatsResponse,
  TrackResponse,
} from '../types/api';

const BASE = '/api/v1';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: init?.body && !(init.body instanceof Blob) && !(init.body instanceof Uint8Array)
      ? { 'Content-Type': 'application/json', ...(init.headers || {}) }
      : init?.headers,
  });
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      detail = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
    } catch {
      // keep status text
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

export interface TrackPoolResult {
  tracksById: Record<string, TrackResponse>;
  failedTrackIds: string[];
}

export const apiClient = {
  health: () => request<HealthResponse>('/health'),
  config: () => request<AppConfig>('/config'),

  listActivities: (params: { month?: string; classification?: string; page?: number; pageSize?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.month) q.set('month', params.month);
    if (params.classification) q.set('classification', params.classification);
    q.set('page', String(params.page ?? 1));
    q.set('pageSize', String(params.pageSize ?? 100));
    return request<ActivityListResponse>(`/activities?${q.toString()}`);
  },

  /** Page through the complete activity list (spec 3.1: paging must be exhausted). */
  listAllActivities: async (classification?: string, pageSize = 1000): Promise<ActivityItem[]> => {
    const items: ActivityItem[] = [];
    for (let page = 1; page <= 100; page++) {
      const res = await apiClient.listActivities({ classification, page, pageSize });
      items.push(...res.items);
      if (res.items.length === 0 || items.length >= res.total) break;
    }
    return items;
  },

  getActivity: (id: string) => request<ActivityItem & Record<string, unknown>>(`/activities/${encodeURIComponent(id)}`),

  getTrack: (id: string, detail: 'full' | 'display' = 'full') =>
    request<TrackResponse>(`/activities/${encodeURIComponent(id)}/track?detail=${detail}`),

  /**
   * Load full tracks with concurrency cap 8, returning succeeded items and failed ids
   * instead of silently swallowing failures (spec 3.2).
   */
  loadTrackPool: async (
    ids: readonly string[],
    detail: 'full' | 'display' = 'full',
    onProgress?: (done: number, total: number) => void,
    concurrency = 8,
  ): Promise<TrackPoolResult> => {
    const tracksById: Record<string, TrackResponse> = {};
    const failedTrackIds: string[] = [];
    let cursor = 0;
    let done = 0;
    const total = ids.length;
    async function worker() {
      for (;;) {
        const i = cursor++;
        if (i >= total) return;
        const id = ids[i];
        try {
          tracksById[id] = await apiClient.getTrack(id, detail);
        } catch {
          failedTrackIds.push(id);
        }
        done += 1;
        onProgress?.(done, total);
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(1, total)) }, () => worker()),
    );
    return { tracksById, failedTrackIds };
  },

  getStats: (params: { month?: string; cursorUtcMs?: number; classification?: string; mode?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.month) q.set('month', params.month);
    if (params.cursorUtcMs !== undefined) q.set('cursorUtcMs', String(params.cursorUtcMs));
    if (params.classification) q.set('classification', params.classification);
    if (params.mode) q.set('mode', params.mode);
    return request<StatsResponse>(`/stats?${q.toString()}`);
  },

  startScan: (inputDir?: string, force = false) =>
    request<{ jobId: string }>('/scan', {
      method: 'POST',
      body: JSON.stringify(inputDir ? { inputDir, force } : { force }),
    }),

  getExportManifest: (jobId: string) =>
    request<{
      jobId: string;
      kind?: string;
      request: Record<string, any>;
      manifest: Record<string, any>;
      status: string;
      outputFile: string | null;
    }>(`/export/jobs/${encodeURIComponent(jobId)}/manifest`),

  getJob: (jobId: string) => request<JobInfo>(`/jobs/${encodeURIComponent(jobId)}`),
  cancelJob: (jobId: string) => request<JobInfo>(`/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: '{}' }),
  retryJob: (jobId: string) => request<JobInfo>(`/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST', body: '{}' }),
  listJobs: () => request<{ items: JobInfo[] }>('/jobs'),
  clearExportJobs: (includeCompleted = false) =>
    request<{ cleared: number; jobIds: string[] }>(
      `/jobs/clear?includeCompleted=${includeCompleted ? 'true' : 'false'}`,
      { method: 'POST', body: '{}' },
    ),

  exportPng: (payload: {
    months: string[];
    year?: number | null;
    width: number;
    height: number;
    title: string;
    trimEndpoints?: { enabled: boolean; meters: number };
  }) => request<{ jobId: string }>('/export/png', { method: 'POST', body: JSON.stringify(payload) }),

  exportVideo: (payload: {
    months: string[];
    year?: number | null;
    playbackProfile?: 'annual_v1';
    durationMode: 'adaptive' | 'fixed';
    durationSeconds?: number;
    width: number;
    height: number;
    fps: number;
    format: 'webm' | 'mp4';
    trimEndpoints?: { enabled: boolean; meters: number };
  }) => request<{ jobId: string }>('/export/video', { method: 'POST', body: JSON.stringify(payload) }),

  reportExportJob: (jobId: string, payload: Record<string, unknown>) =>
    request<JobInfo>(`/export/jobs/${encodeURIComponent(jobId)}/report`, { method: 'POST', body: JSON.stringify(payload) }),

  uploadArtifact: (jobId: string, bytes: Blob, contentType: string) =>
    fetch(`${BASE}/export/jobs/${encodeURIComponent(jobId)}/artifact`, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body: bytes,
    }).then(async (r) => {
      let j: any = null;
      try {
        j = await r.json();
      } catch {
        j = null;
      }
      if (!r.ok) {
        throw new Error(j && typeof j.detail === 'string' ? j.detail : `artifact upload failed: ${r.status} ${r.statusText}`);
      }
      return j as JobInfo;
    }),

  convertCoordinates: (coordinates: number[][], targetCrs?: string) =>
    request<{ coordinateReference: string; coordinates: number[][] }>('/coordinates/convert', {
      method: 'POST',
      body: JSON.stringify(targetCrs ? { coordinates, targetCrs } : { coordinates }),
    }),

  setClassificationOverride: (activityId: string, classification: string) =>
    request<{ activity: ActivityItem; overrides: Record<string, string> }>('/classification-overrides', {
      method: 'POST',
      body: JSON.stringify({ activityId, classification }),
    }),

  getScanReport: () => request<Record<string, any>>('/scan/report'),

  getDiagnostics: (params: { activityId?: string; code?: string; severity?: string; limit?: number; offset?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.activityId) q.set('activityId', params.activityId);
    if (params.code) q.set('code', params.code);
    if (params.severity) q.set('severity', params.severity);
    q.set('limit', String(params.limit ?? 200));
    q.set('offset', String(params.offset ?? 0));
    return request<{ items: any[]; total?: number }>(`/diagnostics?${q.toString()}`);
  },
};
