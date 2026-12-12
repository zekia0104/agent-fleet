import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Cpu,
  GitMerge,
  Pause,
  Play,
  Rocket,
  Square,
} from 'lucide-react';
import type {
  PlatformSettings,
  ProjectRecord,
  RunEvent,
  RunRecord,
  WorkerInfo,
} from '@agent-fleet/shared';
import { api } from './api';
import { AddProjectModal } from './components/AddProjectModal';
import { SettingsModal } from './components/SettingsModal';
import { Sidebar } from './components/Sidebar';
import { TaskGraph } from './components/TaskGraph';
import { TaskInspector } from './components/TaskInspector';

type WorkerMode = 'dsh-only' | 'dsh+codex' | 'codex-only' | 'all';

const WORKER_MODE_OPTIONS: Array<{
  id: WorkerMode;
  label: string;
  allowedWorkerIds?: string[];
}> = [
  { id: 'dsh-only', label: '仅 DeepSeek', allowedWorkerIds: ['dsh'] },
  { id: 'dsh+codex', label: 'DeepSeek + Codex', allowedWorkerIds: ['dsh', 'codex'] },
  { id: 'codex-only', label: '仅 Codex', allowedWorkerIds: ['codex'] },
  { id: 'all', label: '全部在线' },
];

const RUN_STATUS_TEXT: Record<RunRecord['status'], string> = {
  planning: '大脑规划中',
  awaiting_approval: '待确认方案',
  running: '执行中',
  paused: '已暂停',
  awaiting_merge: '待合并交付',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
};

export const App: React.FC = () => {
  const [settings, setSettings] = useState<PlatformSettings | null>(null);
  const [workers, setWorkers] = useState<WorkerInfo[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>();
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | undefined>();
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>();
  const [events, setEvents] = useState<RunEvent[]>([]);

  const [goal, setGoal] = useState('');
  const [autoApprove, setAutoApprove] = useState(false);
  const [workerMode, setWorkerMode] = useState<WorkerMode>('dsh-only');
  const [workerOverrides, setWorkerOverrides] = useState<Record<string, string>>({});
  const [creatingRun, setCreatingRun] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const [showAddProject, setShowAddProject] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  const loadBootstrap = useCallback(async () => {
    const [s, w, p] = await Promise.all([
      api.getSettings(),
      api.listWorkers(),
      api.listProjects(),
    ]);
    setSettings(s);
    setWorkers(w);
    setProjects(p);
    setSelectedProjectId((curr) => curr ?? p[0]?.id);
  }, []);

  const loadProjectRuns = useCallback(async (projectId?: string) => {
    if (!projectId) {
      setRuns([]);
      setSelectedRunId(undefined);
      return;
    }
    const list = await api.listRuns(projectId);
    setRuns(list);
    setSelectedRunId((curr) => (curr && list.some((r) => r.id === curr) ? curr : list[0]?.id));
  }, []);

  const refreshSelectedRun = useCallback(async (runId?: string) => {
    if (!runId) return;
    const fresh = await api.getRun(runId);
    setRuns((prev) => prev.map((r) => (r.id === fresh.id ? fresh : r)));
  }, []);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    void loadProjectRuns(selectedProjectId);
  }, [selectedProjectId, loadProjectRuns]);

  // Subscribe to SSE live event stream for active run
  useEffect(() => {
    setEvents([]);
    setSelectedTaskId(undefined);
    setWorkerOverrides({});
    if (!selectedRunId) return;
    const unsub = api.subscribeRunEvents(selectedRunId, (ev) => {
      setEvents((prev) => (prev.some((x) => x.id === ev.id) ? prev : [...prev, ev]));
      if (
        ev.type === 'run_status' ||
        ev.type === 'plan_ready' ||
        ev.type === 'task_status' ||
        ev.type === 'verify_result' ||
        ev.type === 'review_result' ||
        ev.type === 'merge_result' ||
        ev.type === 'error'
      ) {
        void refreshSelectedRun(selectedRunId);
      }
    });
    return unsub;
  }, [selectedRunId, refreshSelectedRun]);

  const selectedProject = projects.find((p) => p.id === selectedProjectId);
  const selectedRun = runs.find((r) => r.id === selectedRunId);
  const selectedTask = selectedRun?.tasks.find((t) => t.id === selectedTaskId);
  const activeBrain = settings?.brains.find((b) => b.id === settings.activeBrainId);

  async function handleStartRun() {
    if (!selectedProject || !goal.trim()) return;
    setCreatingRun(true);
    setToast(null);
    try {
      const selectedMode = WORKER_MODE_OPTIONS.find((m) => m.id === workerMode);
      const run = await api.createRun({
        projectId: selectedProject.id,
        goal: goal.trim(),
        autoApprove,
        brainId: settings?.activeBrainId,
        allowedWorkerIds: selectedMode?.allowedWorkerIds,
      });
      setGoal('');
      setRuns((prev) => [run, ...prev]);
      setSelectedRunId(run.id);
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingRun(false);
    }
  }

  async function runAction(fn: () => Promise<unknown>, successMsg?: string) {
    setActionBusy(true);
    setToast(null);
    try {
      await fn();
      if (successMsg) setToast(successMsg);
      await refreshSelectedRun(selectedRunId);
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <div className="app-shell">
      <Sidebar
        projects={projects}
        selectedProjectId={selectedProjectId}
        workers={workers}
        onSelectProject={setSelectedProjectId}
        onAddProject={() => setShowAddProject(true)}
        onDeleteProject={async (id) => {
          await api.deleteProject(id);
          const remaining = projects.filter((p) => p.id !== id);
          setProjects(remaining);
          if (selectedProjectId === id) {
            setSelectedProjectId(remaining[0]?.id);
          }
        }}
        onOpenSettings={() => setShowSettings(true)}
      />

      <main className="main-area">
        <header className="topbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <strong>{selectedProject ? selectedProject.name : '请选择或添加项目'}</strong>
            {selectedProject && (
              <span className="tag">
                {selectedProject.isGitRepo ? 'Git Worktree 隔离' : '非Git 串行模式'}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--text-2)' }}>
              <Cpu size={14} color="var(--accent)" />
              大脑: <strong style={{ color: 'var(--text-0)' }}>{activeBrain?.name ?? '未配置'}</strong>
            </span>
            {selectedRun && (
              <span className="tag">总消耗: {selectedRun.totalTokenUsage.totalTokens} tok</span>
            )}
          </div>
        </header>

        {selectedProject ? (
          <>
            <section className="goal-composer">
              <div className="goal-row">
                <textarea
                  className="goal-input"
                  rows={2}
                  placeholder={`给大脑下达工程目标（例如：为 ${selectedProject.name} 添加新功能并补齐单元测试）...`}
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                      e.preventDefault();
                      void handleStartRun();
                    }
                  }}
                />
                <button
                  className="btn btn-primary"
                  style={{ minWidth: 126 }}
                  onClick={handleStartRun}
                  disabled={creatingRun || !goal.trim()}
                >
                  <Rocket size={15} /> {creatingRun ? '派单中...' : '让大脑拆单'}
                </button>
              </div>
              <div className="goal-options">
                <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
                  <div className="worker-mode-group">
                    <span>干活工人:</span>
                    {WORKER_MODE_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`mode-chip ${workerMode === opt.id ? 'active' : ''}`}
                        onClick={() => setWorkerMode(opt.id)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={autoApprove}
                      onChange={(e) => setAutoApprove(e.target.checked)}
                    />
                    拆完方案后跳过确认，直接自动派工执行
                  </label>
                </div>
                <span>Ctrl + Enter 快速下发</span>
              </div>
            </section>

            {runs.length > 0 && (
              <div className="run-strip">
                {runs.map((r) => (
                  <button
                    key={r.id}
                    className={`run-pill-btn ${r.id === selectedRunId ? 'active' : ''}`}
                    onClick={() => setSelectedRunId(r.id)}
                  >
                    <span className={`pill pill-${r.status}`}>{RUN_STATUS_TEXT[r.status]}</span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', fontSize: 12 }}>
                      {r.goal}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {toast && (
              <div
                style={{
                  padding: '8px 18px',
                  background: 'var(--amber-dim)',
                  color: 'var(--amber)',
                  fontSize: 12.5,
                  borderBottom: '1px solid var(--border)',
                }}
              >
                {toast}
              </div>
            )}

            {selectedRun ? (
              <div className="workspace-split">
                <section className="pane pane-left">
                  <div className="pane-scroll">
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'flex-start',
                        gap: 10,
                        marginBottom: 12,
                      }}
                    >
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                          <span className={`pill pill-${selectedRun.status}`}>
                            {RUN_STATUS_TEXT[selectedRun.status]}
                          </span>
                          <span className="tag">{selectedRun.id}</span>
                        </div>
                        <div style={{ fontWeight: 600, fontSize: 15 }}>{selectedRun.goal}</div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        {selectedRun.status === 'running' && (
                          <button
                            className="btn btn-sm"
                            disabled={actionBusy}
                            onClick={() => runAction(() => api.pauseRun(selectedRun.id))}
                          >
                            <Pause size={12} /> 暂停
                          </button>
                        )}
                        {selectedRun.status === 'paused' && (
                          <button
                            className="btn btn-sm btn-primary"
                            disabled={actionBusy}
                            onClick={() => runAction(() => api.resumeRun(selectedRun.id))}
                          >
                            <Play size={12} /> 继续
                          </button>
                        )}
                        {(selectedRun.status === 'running' ||
                          selectedRun.status === 'planning' ||
                          selectedRun.status === 'awaiting_approval') && (
                          <button
                            className="btn btn-sm btn-danger"
                            disabled={actionBusy}
                            onClick={() => runAction(() => api.cancelRun(selectedRun.id))}
                          >
                            <Square size={12} /> 取消
                          </button>
                        )}
                      </div>
                    </div>

                    {selectedRun.error && (
                      <div className="banner rose">
                        <strong>运行报错</strong>
                        <div style={{ fontSize: 12.5 }}>{selectedRun.error}</div>
                      </div>
                    )}

                    {selectedRun.planSummary && (
                      <div
                        className={`banner ${
                          selectedRun.status === 'awaiting_approval'
                            ? 'amber'
                            : selectedRun.status === 'awaiting_merge' || selectedRun.status === 'completed'
                              ? 'green'
                              : ''
                        }`}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                          <strong>大脑实施方案</strong>
                          {selectedRun.status === 'awaiting_approval' && (
                            <button
                              className="btn btn-sm btn-primary"
                              disabled={actionBusy}
                              onClick={() =>
                                runAction(async () => {
                                  const hasOverrides = Object.keys(workerOverrides).length > 0;
                                  const payload = hasOverrides
                                    ? {
                                        subtasks: selectedRun.tasks.map((t) => ({
                                          key: t.key,
                                          title: t.title,
                                          description: t.description,
                                          workerId: workerOverrides[t.key] ?? t.workerId,
                                          dependsOn: t.dependsOn,
                                          verifyCommands: t.verifyCommands,
                                        })),
                                      }
                                    : undefined;
                                  await api.approveRun(selectedRun.id, payload);
                                  setWorkerOverrides({});
                                })
                              }
                            >
                              <Check size={13} /> 批准方案并开始派工
                            </button>
                          )}
                          {selectedRun.status === 'awaiting_merge' && (
                            <button
                              className="btn btn-sm btn-success"
                              disabled={actionBusy}
                              onClick={() =>
                                runAction(async () => {
                                  const res = await api.mergeRunAll(selectedRun.id);
                                  const failed = res.results.find((r) => !r.merged);
                                  if (failed) {
                                    throw new Error(failed.message);
                                  }
                                }, '所有子任务分支已合并完成！')
                              }
                            >
                              <GitMerge size={13} /> 一键合并全部分支
                            </button>
                          )}
                        </div>
                        <div style={{ fontSize: 13, color: 'var(--text-1)', whiteSpace: 'pre-wrap' }}>
                          {selectedRun.planSummary}
                        </div>
                      </div>
                    )}

                    <TaskGraph
                      tasks={selectedRun.tasks}
                      selectedTaskId={selectedTaskId}
                      onSelectTask={setSelectedTaskId}
                      editable={selectedRun.status === 'awaiting_approval'}
                      workers={workers}
                      workerOverrides={workerOverrides}
                      onChangeTaskWorker={(taskKey, workerId) =>
                        setWorkerOverrides((prev) => ({ ...prev, [taskKey]: workerId }))
                      }
                    />
                  </div>
                </section>

                <TaskInspector
                  task={selectedTask}
                  events={events}
                  onTaskChanged={() => void refreshSelectedRun(selectedRunId)}
                />
              </div>
            ) : (
              <div className="empty-state">
                <Rocket size={32} color="var(--accent)" />
                <strong>准备好派活了吗？</strong>
                <div>在上方输入你的目标，顶层大脑会分析仓库、拆出并行 DAG，再交给大肥鱼 / Codex 干活。</div>
              </div>
            )}
          </>
        ) : (
          <div className="empty-state">
            <Rocket size={36} color="var(--accent)" />
            <strong>欢迎来到 Agent Fleet 指挥中心</strong>
            <div>点击左侧「添加」绑定一个本地代码仓库或项目目录即可开工。</div>
            <button className="btn btn-primary" onClick={() => setShowAddProject(true)}>
              添加第一个项目
            </button>
          </div>
        )}
      </main>

      {showAddProject && settings && (
        <AddProjectModal
          workers={workers}
          defaultWorkerId={settings.defaultWorkerId}
          onCreate={async (input) => {
            const proj = await api.createProject(input);
            setProjects((prev) => [proj, ...prev]);
            setSelectedProjectId(proj.id);
          }}
          onClose={() => setShowAddProject(false)}
        />
      )}

      {showSettings && settings && (
        <SettingsModal
          settings={settings}
          onSave={async (next) => {
            const saved = await api.saveSettings(next);
            setSettings(saved);
            setWorkers(await api.listWorkers());
          }}
          onClose={() => setShowSettings(false)}
        />
      )}
    </div>
  );
};
