import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Cpu,
  GitMerge,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  Rocket,
  Square,
  Trash2,
  X,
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
import { ConfirmDialog } from './components/ConfirmDialog';
import { SettingsModal } from './components/SettingsModal';
import { Sidebar } from './components/Sidebar';
import { TaskGraph } from './components/TaskGraph';
import { TaskInspector } from './components/TaskInspector';
import { ToastStack, type ToastItem, type ToastKind } from './components/ToastStack';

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

interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  variant?: 'danger' | 'primary';
  onConfirm: () => Promise<void>;
}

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
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [confirmState, setConfirmState] = useState<ConfirmRequest | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const sseConnectedAtRef = useRef<number>(Date.now());
  const toastCounterRef = useRef<number>(0);

  const [showAddProject, setShowAddProject] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  const pushToast = useCallback((kind: ToastKind, title: string, detail?: string) => {
    toastCounterRef.current += 1;
    const id = `toast-${Date.now()}-${toastCounterRef.current}`;
    setToasts((prev) => [...prev.slice(-4), { id, kind, title, detail }]);
    const durationMs = kind === 'error' ? 7000 : 4500;
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, durationMs);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const requestConfirm = useCallback((req: ConfirmRequest) => {
    setConfirmState(req);
  }, []);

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
    sseConnectedAtRef.current = Date.now();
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

      const eventTime = Date.parse(ev.createdAt);
      const isLiveEvent = Number.isFinite(eventTime)
        ? eventTime >= sseConnectedAtRef.current - 1500
        : true;
      if (!isLiveEvent) return;

      if (ev.type === 'plan_ready') {
        pushToast('info', '方案已拆解完成', ev.message);
        if (document.hidden) {
          void window.agentFleetDesktop?.notify('Agent Fleet · 方案已拆解完成', ev.message);
        }
      } else if (ev.type === 'error') {
        pushToast('error', '执行出现异常', ev.message);
        if (document.hidden) {
          void window.agentFleetDesktop?.notify('Agent Fleet · 执行出现异常', ev.message);
        }
      } else if (ev.type === 'run_status') {
        const status = ev.payload?.status;
        if (status === 'awaiting_merge') {
          pushToast('success', '全部子任务已通过验收', '可以点击「一键合并全部分支」完成交付');
          if (document.hidden) {
            void window.agentFleetDesktop?.notify(
              'Agent Fleet · 全部子任务已通过验收',
              '可以回到主界面点击「一键合并全部分支」完成交付',
            );
          }
        } else if (status === 'completed') {
          pushToast('success', '任务运行已全部完成', ev.message);
          if (document.hidden) {
            void window.agentFleetDesktop?.notify('Agent Fleet · 任务运行已全部完成', ev.message);
          }
        } else if (status === 'failed') {
          pushToast('error', '任务运行失败', ev.message);
          if (document.hidden) {
            void window.agentFleetDesktop?.notify('Agent Fleet · 任务运行失败', ev.message);
          }
        } else if (status === 'cancelled') {
          pushToast('warning', '任务已取消', ev.message);
        } else if (status === 'paused') {
          pushToast('warning', '任务已暂停', ev.message);
        }
      }
    });
    return unsub;
  }, [selectedRunId, refreshSelectedRun, pushToast]);

  const selectedProject = projects.find((p) => p.id === selectedProjectId);
  const selectedRun = runs.find((r) => r.id === selectedRunId);
  const selectedTask = selectedRun?.tasks.find((t) => t.id === selectedTaskId);
  const activeBrain = settings?.brains.find((b) => b.id === settings.activeBrainId);
  const abnormalRuns = runs.filter((r) => r.status === 'failed' || r.status === 'cancelled');

  async function handleStartRun() {
    if (!selectedProject || !goal.trim()) return;
    setCreatingRun(true);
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
      pushToast('info', '已下发给顶层大脑', `正在为 ${selectedProject.name} 拆解方案...`);
    } catch (err) {
      pushToast('error', '下发任务失败', err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingRun(false);
    }
  }

  async function runAction(fn: () => Promise<unknown>, successTitle?: string, successDetail?: string) {
    setActionBusy(true);
    try {
      await fn();
      if (successTitle) pushToast('success', successTitle, successDetail);
      await refreshSelectedRun(selectedRunId);
    } catch (err) {
      pushToast('error', '操作失败', err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  function handleDeleteRun(run: RunRecord) {
    requestConfirm({
      title: '删除任务记录',
      message: `确定要删除任务「${run.goal}」(${run.id}) 吗？\n这会移除该任务的历史记录、事件流和未合并的临时 Worktree 分支（不会删除项目主目录代码）。`,
      confirmLabel: '确认删除',
      variant: 'danger',
      onConfirm: async () => {
        await api.deleteRun(run.id);
        setRuns((prev) => {
          const next = prev.filter((r) => r.id !== run.id);
          if (selectedRunId === run.id) {
            setSelectedRunId(next[0]?.id);
          }
          return next;
        });
        pushToast('success', '已删除任务记录', `${run.id}`);
      },
    });
  }

  function handleCleanupAbnormalRuns() {
    if (!selectedProject || abnormalRuns.length === 0) return;
    requestConfirm({
      title: '批量清理异常任务',
      message: `确定要清理项目「${selectedProject.name}」下的 ${abnormalRuns.length} 条异常/已取消任务记录吗？\n对应的临时 Worktree 分支和日志会一并清理，正常完成和待审批的任务会保留。`,
      confirmLabel: `清理 ${abnormalRuns.length} 条异常记录`,
      variant: 'danger',
      onConfirm: async () => {
        const res = await api.cleanupAbnormalRuns(selectedProject.id);
        const deletedSet = new Set(res.deletedIds);
        setRuns((prev) => {
          const next = prev.filter((r) => !deletedSet.has(r.id));
          if (selectedRunId && deletedSet.has(selectedRunId)) {
            setSelectedRunId(next[0]?.id);
          }
          return next;
        });
        pushToast('success', `已清理 ${res.deletedCount} 条异常任务`);
      },
    });
  }

  return (
    <div className="app-shell">
      <Sidebar
        projects={projects}
        selectedProjectId={selectedProjectId}
        workers={workers}
        onSelectProject={setSelectedProjectId}
        onAddProject={() => setShowAddProject(true)}
        onDeleteProject={(id) => {
          const target = projects.find((p) => p.id === id);
          requestConfirm({
            title: '移除项目',
            message: `确定从 Agent Fleet 移除项目「${target?.name ?? id}」吗？\n只会移除平台里的项目与历史记录，不会删除你电脑上的本地文件夹。`,
            confirmLabel: '确认移除',
            variant: 'danger',
            onConfirm: async () => {
              await api.deleteProject(id);
              const remaining = projects.filter((p) => p.id !== id);
              setProjects(remaining);
              if (selectedProjectId === id) {
                setSelectedProjectId(remaining[0]?.id);
              }
              pushToast('success', '已移除项目', target?.name);
            },
          });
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
              <>
                <span className="tag">总消耗: {selectedRun.totalTokenUsage.totalTokens} tok</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setInspectorOpen((prev) => !prev)}
                  title={inspectorOpen ? '收起右侧事件流与详情面板' : '展开右侧事件流与详情面板'}
                >
                  {inspectorOpen ? (
                    <>
                      <PanelRightClose size={13} /> 收起事件流
                    </>
                  ) : (
                    <>
                      <PanelRightOpen size={13} /> 展开事件流 ({events.length})
                    </>
                  )}
                </button>
              </>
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
                {runs.map((r) => {
                  const canDelete = r.status !== 'running' && r.status !== 'planning';
                  return (
                    <div
                      key={r.id}
                      className={`run-strip-item ${r.id === selectedRunId ? 'active' : ''}`}
                    >
                      <button
                        type="button"
                        className="run-pill-main"
                        onClick={() => setSelectedRunId(r.id)}
                      >
                        <span className={`pill pill-${r.status}`}>{RUN_STATUS_TEXT[r.status]}</span>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', fontSize: 12 }}>
                          {r.goal}
                        </span>
                      </button>
                      {canDelete && (
                        <button
                          type="button"
                          className="run-del-btn"
                          title="删除此任务记录"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteRun(r);
                          }}
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  );
                })}
                {abnormalRuns.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    style={{ marginLeft: 'auto', flexShrink: 0 }}
                    onClick={handleCleanupAbnormalRuns}
                  >
                    <Trash2 size={12} /> 清理异常 ({abnormalRuns.length})
                  </button>
                )}
              </div>
            )}

            {selectedRun ? (
              <div className={`workspace-split ${inspectorOpen ? '' : 'inspector-collapsed'}`}>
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
                            onClick={() => runAction(() => api.pauseRun(selectedRun.id), '已暂停任务调度')}
                          >
                            <Pause size={12} /> 暂停
                          </button>
                        )}
                        {selectedRun.status === 'paused' && (
                          <button
                            className="btn btn-sm btn-primary"
                            disabled={actionBusy}
                            onClick={() => runAction(() => api.resumeRun(selectedRun.id), '已恢复任务调度')}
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
                            onClick={() =>
                              requestConfirm({
                                title: '取消当前任务',
                                message: `确定要取消任务「${selectedRun.goal}」吗？正在运行中的工人进程会被立即终止。`,
                                confirmLabel: '确认取消',
                                variant: 'danger',
                                onConfirm: () =>
                                  runAction(() => api.cancelRun(selectedRun.id), '已取消当前任务'),
                              })
                            }
                          >
                            <Square size={12} /> 取消
                          </button>
                        )}
                        {selectedRun.status !== 'running' && selectedRun.status !== 'planning' && (
                          <button
                            className="btn btn-sm btn-danger"
                            disabled={actionBusy}
                            onClick={() => handleDeleteRun(selectedRun)}
                          >
                            <Trash2 size={12} /> 删除记录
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
                                }, '已批准方案', '正在按 DAG 派发工人并行执行')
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
                      onSelectTask={(taskId) => {
                        setSelectedTaskId(taskId);
                        setInspectorOpen(true);
                      }}
                      editable={selectedRun.status === 'awaiting_approval'}
                      workers={workers}
                      workerOverrides={workerOverrides}
                      onChangeTaskWorker={(taskKey, workerId) =>
                        setWorkerOverrides((prev) => ({ ...prev, [taskKey]: workerId }))
                      }
                    />
                  </div>
                </section>

                {inspectorOpen && (
                  <TaskInspector
                    task={selectedTask}
                    events={events}
                    onTaskChanged={() => void refreshSelectedRun(selectedRunId)}
                    onNotify={pushToast}
                    onRequestConfirm={requestConfirm}
                    onCollapse={() => setInspectorOpen(false)}
                  />
                )}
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
            pushToast('success', '项目已添加', `${proj.name} (${proj.isGitRepo ? 'Git 模式' : '普通目录'})`);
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
            pushToast('success', '设置已保存', '大脑与工人池配置已更新');
          }}
          onClose={() => setShowSettings(false)}
        />
      )}

      {confirmState && (
        <ConfirmDialog
          title={confirmState.title}
          message={confirmState.message}
          confirmLabel={confirmState.confirmLabel}
          variant={confirmState.variant}
          busy={confirmBusy}
          onCancel={() => setConfirmState(null)}
          onConfirm={async () => {
            setConfirmBusy(true);
            try {
              await confirmState.onConfirm();
              setConfirmState(null);
            } catch (err) {
              pushToast('error', '操作失败', err instanceof Error ? err.message : String(err));
            } finally {
              setConfirmBusy(false);
            }
          }}
        />
      )}

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
