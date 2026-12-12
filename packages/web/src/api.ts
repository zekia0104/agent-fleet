import type {
  ApprovePlanInput,
  CreateProjectInput,
  CreateRunInput,
  HumanMessageInput,
  PlatformSettings,
  ProjectRecord,
  RunEvent,
  RunRecord,
  TaskDiffResponse,
  TaskRecord,
  WorkerInfo,
} from '@agent-fleet/shared';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  getSettings: () => request<PlatformSettings>('/api/settings'),
  saveSettings: (settings: PlatformSettings) =>
    request<PlatformSettings>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  listWorkers: async () => (await request<{ workers: WorkerInfo[] }>('/api/workers')).workers,

  listProjects: async () =>
    (await request<{ projects: ProjectRecord[] }>('/api/projects')).projects,
  createProject: (input: CreateProjectInput) =>
    request<ProjectRecord>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deleteProject: (id: string) =>
    request<{ deleted: boolean }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  listRuns: async (projectId?: string) => {
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    return (await request<{ runs: RunRecord[] }>(`/api/runs${qs}`)).runs;
  },
  getRun: (id: string) => request<RunRecord>(`/api/runs/${encodeURIComponent(id)}`),
  createRun: (input: CreateRunInput) =>
    request<RunRecord>('/api/runs', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  approveRun: (id: string, input?: ApprovePlanInput) =>
    request<RunRecord>(`/api/runs/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    }),
  pauseRun: (id: string) =>
    request<RunRecord>(`/api/runs/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
  resumeRun: (id: string) =>
    request<RunRecord>(`/api/runs/${encodeURIComponent(id)}/resume`, { method: 'POST' }),
  cancelRun: (id: string) =>
    request<RunRecord>(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  deleteRun: (id: string) =>
    request<{ deleted: boolean }>(`/api/runs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  cleanupAbnormalRuns: (projectId?: string) =>
    request<{ deletedCount: number; deletedIds: string[] }>('/api/runs/cleanup-abnormal', {
      method: 'POST',
      body: JSON.stringify(projectId ? { projectId } : {}),
    }),
  mergeRunAll: (id: string) =>
    request<{
      results: Array<{
        taskId: string;
        key: string;
        merged: boolean;
        message: string;
        conflictFiles?: string[];
      }>;
    }>(`/api/runs/${encodeURIComponent(id)}/merge-all`, { method: 'POST' }),

  getTaskDiff: (taskId: string) =>
    request<TaskDiffResponse>(`/api/tasks/${encodeURIComponent(taskId)}/diff`),
  sendHumanMessage: (taskId: string, input: HumanMessageInput) =>
    request<TaskRecord>(`/api/tasks/${encodeURIComponent(taskId)}/message`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  retryTask: (taskId: string) =>
    request<TaskRecord>(`/api/tasks/${encodeURIComponent(taskId)}/retry`, { method: 'POST' }),
  mergeTask: (taskId: string) =>
    request<{ merged: boolean; message: string; conflictFiles?: string[] }>(
      `/api/tasks/${encodeURIComponent(taskId)}/merge`,
      { method: 'POST' },
    ),
  discardTask: (taskId: string) =>
    request<{ discarded: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/discard`, {
      method: 'POST',
    }),
  deleteTask: (taskId: string) =>
    request<{ deleted: boolean; runId: string }>(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'DELETE',
    }),

  subscribeRunEvents(runId: string, onEvent: (ev: RunEvent) => void): () => void {
    const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`);
    es.onmessage = (msg) => {
      try {
        onEvent(JSON.parse(msg.data) as RunEvent);
      } catch {
        // ignore malformed heartbeat
      }
    };
    return () => es.close();
  },
};
