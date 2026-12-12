import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  GitMerge,
  MessageSquare,
  PanelRightClose,
  RefreshCw,
  Send,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { RunEvent, TaskDiffResponse, TaskRecord } from '@agent-fleet/shared';
import { api } from '../api';
import type { ToastKind } from './ToastStack';

interface TaskInspectorProps {
  task?: TaskRecord;
  events: RunEvent[];
  onTaskChanged: () => void;
  onNotify?: (kind: ToastKind, title: string, detail?: string) => void;
  onRequestConfirm?: (opts: {
    title: string;
    message: string;
    confirmLabel: string;
    variant?: 'danger' | 'primary';
    onConfirm: () => Promise<void>;
  }) => void;
  onCollapse?: () => void;
}

export const TaskInspector: React.FC<TaskInspectorProps> = ({
  task,
  events,
  onTaskChanged,
  onNotify,
  onRequestConfirm,
  onCollapse,
}) => {
  const [tab, setTab] = useState<'stream' | 'verify' | 'diff'>('stream');
  const [diff, setDiff] = useState<TaskDiffResponse | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [humanInput, setHumanInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const taskEvents = task ? events.filter((e) => e.taskId === task.id) : events;

  useEffect(() => {
    setNotice(null);
    if (!task || tab !== 'diff') return;
    let cancelled = false;
    setLoadingDiff(true);
    api
      .getTaskDiff(task.id)
      .then((res) => {
        if (!cancelled) setDiff(res);
      })
      .catch((err) => {
        if (!cancelled) setNotice(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [task?.id, task?.updatedAt, tab]);

  if (!task) {
    return (
      <div className="pane">
        <div className="tabs">
          <div className="tabs-left">
            <button className="tab-btn active">全局事件流 ({events.length})</button>
          </div>
          {onCollapse && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onCollapse}
              title="收起右侧面板"
            >
              <PanelRightClose size={14} /> 收起
            </button>
          )}
        </div>
        <div className="pane-scroll">
          {events.length === 0 ? (
            <div className="empty-state">
              <Terminal size={28} />
              <div>点击左侧任意子任务查看实时流式输出、Diff 审查与人工插话。</div>
            </div>
          ) : (
            events.map((ev) => (
              <div key={ev.id} className={`event-row ${ev.type}`}>
                <div className="event-meta">
                  <span>{ev.type}</span>
                  <span>{new Date(ev.createdAt).toLocaleTimeString()}</span>
                </div>
                <div className="event-body">{ev.message}</div>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  async function handleSendHuman() {
    if (!task || !humanInput.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.sendHumanMessage(task.id, { message: humanInput.trim(), resumeTask: true });
      setHumanInput('');
      onNotify?.('info', `已向 [${task.key}] 发送指导消息`, '工人将继续执行并重新验收');
      onTaskChanged();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setNotice(msg);
      onNotify?.('error', '发送指导失败', msg);
    } finally {
      setBusy(false);
    }
  }

  async function handleRetry() {
    if (!task) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.retryTask(task.id);
      onNotify?.('info', `子任务 [${task.key}] 已重新入队`);
      onTaskChanged();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setNotice(msg);
      onNotify?.('error', '重跑失败', msg);
    } finally {
      setBusy(false);
    }
  }

  async function handleMerge() {
    if (!task) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.mergeTask(task.id);
      setNotice(res.message);
      onNotify?.(res.merged ? 'success' : 'error', res.merged ? `已合并 [${task.key}]` : '合并冲突', res.message);
      onTaskChanged();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setNotice(msg);
      onNotify?.('error', '合并失败', msg);
    } finally {
      setBusy(false);
    }
  }

  async function executeDiscard() {
    if (!task) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.discardTask(task.id);
      setNotice('已丢弃该子任务 worktree 分支。');
      onNotify?.('warning', `已丢弃 [${task.key}] 的临时分支`);
      setDiff(null);
      onTaskChanged();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setNotice(msg);
      onNotify?.('error', '丢弃失败', msg);
    } finally {
      setBusy(false);
    }
  }

  function handleDiscard() {
    if (!task) return;
    if (onRequestConfirm) {
      onRequestConfirm({
        title: `丢弃子任务 [${task.key}] 分支`,
        message: `确定丢弃子任务 [${task.key}] (${task.title}) 的独立 Worktree 与改动吗？此操作无法撤销。`,
        confirmLabel: '确认丢弃',
        variant: 'danger',
        onConfirm: executeDiscard,
      });
      return;
    }
    void executeDiscard();
  }

  async function executeDeleteTask() {
    if (!task) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.deleteTask(task.id);
      onNotify?.('success', `已删除异常子任务 [${task.key}]`);
      setDiff(null);
      onTaskChanged();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setNotice(msg);
      onNotify?.('error', '删除子任务失败', msg);
    } finally {
      setBusy(false);
    }
  }

  function handleDeleteTask() {
    if (!task) return;
    if (onRequestConfirm) {
      onRequestConfirm({
        title: `删除异常子任务 [${task.key}]`,
        message: `确定删除子任务「${task.title}」(${task.key}) 吗？\n若后续子任务依赖它，依赖关系会自动解除，临时 Worktree 分支也会一并清理。`,
        confirmLabel: '确认删除',
        variant: 'danger',
        onConfirm: executeDeleteTask,
      });
      return;
    }
    void executeDeleteTask();
  }

  function renderColoredDiff(raw: string) {
    if (!raw.trim()) {
      return <div style={{ color: 'var(--text-2)', fontSize: 12 }}>当前暂无文件差异。</div>;
    }
    return (
      <div className="code-block">
        {raw.split('\n').map((line, i) => {
          let cls = '';
          if (line.startsWith('+') && !line.startsWith('+++')) cls = 'diff-add';
          else if (line.startsWith('-') && !line.startsWith('---')) cls = 'diff-del';
          else if (line.startsWith('@@') || line.startsWith('diff --git')) cls = 'diff-hunk';
          return (
            <span key={i} className={cls}>
              {line}
              {'\n'}
            </span>
          );
        })}
      </div>
    );
  }

  return (
    <div className="pane">
      <div
        style={{
          padding: '12px 16px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--bg-1)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span className="task-key">{task.key}</span>
            <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {task.title}
            </strong>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button className="btn btn-sm" onClick={handleRetry} disabled={busy}>
              <RefreshCw size={12} /> 重跑
            </button>
            {task.worktreePath && !task.merged && task.status === 'completed' && (
              <button className="btn btn-sm btn-success" onClick={handleMerge} disabled={busy}>
                <GitMerge size={12} /> 合并分支
              </button>
            )}
            {task.worktreePath && !task.merged && (
              <button className="btn btn-sm btn-danger" onClick={handleDiscard} disabled={busy}>
                <Trash2 size={12} /> 丢弃
              </button>
            )}
            {(task.status === 'failed' ||
              task.status === 'cancelled' ||
              task.status === 'needs_human') && (
              <button className="btn btn-sm btn-danger" onClick={handleDeleteTask} disabled={busy}>
                <Trash2 size={12} /> 删除子任务
              </button>
            )}
          </div>
        </div>

        <div style={{ fontSize: 12, color: 'var(--text-1)', whiteSpace: 'pre-wrap' }}>
          {task.description}
        </div>

        <div className="task-meta">
          <span className="tag">worker: {task.workerId}</span>
          {task.workerSessionId && <span className="tag">session: {task.workerSessionId.slice(0, 18)}…</span>}
          {task.branchName && <span className="tag">branch: {task.branchName}</span>}
          <span className="tag">tokens: {task.tokenUsage.totalTokens}</span>
        </div>

        {notice && (
          <div style={{ fontSize: 12, color: 'var(--amber)', background: 'var(--amber-dim)', padding: '6px 8px', borderRadius: 6 }}>
            {notice}
          </div>
        )}
      </div>

      <div className="tabs">
        <div className="tabs-left">
          <button className={`tab-btn ${tab === 'stream' ? 'active' : ''}`} onClick={() => setTab('stream')}>
            实时执行流 ({taskEvents.length})
          </button>
          <button className={`tab-btn ${tab === 'verify' ? 'active' : ''}`} onClick={() => setTab('verify')}>
            验收与大脑 Review
          </button>
          <button className={`tab-btn ${tab === 'diff' ? 'active' : ''}`} onClick={() => setTab('diff')}>
            Git Diff
          </button>
        </div>
        {onCollapse && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onCollapse}
            title="收起右侧面板"
          >
            <PanelRightClose size={14} /> 收起
          </button>
        )}
      </div>

      <div className="pane-scroll">
        {tab === 'stream' && (
          <>
            {taskEvents.length === 0 ? (
              <div style={{ color: 'var(--text-2)', fontSize: 12 }}>暂无事件日志。</div>
            ) : (
              taskEvents.map((ev) => (
                <div key={ev.id} className={`event-row ${ev.type}`}>
                  <div className="event-meta">
                    <span>{ev.type}</span>
                    <span>{new Date(ev.createdAt).toLocaleTimeString()}</span>
                  </div>
                  <div className="event-body">{ev.message}</div>
                </div>
              ))
            )}
          </>
        )}

        {tab === 'verify' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <div className="section-header">
                <span>测试 / 构建命令验证</span>
              </div>
              {task.lastVerifyResults.length === 0 ? (
                <div style={{ color: 'var(--text-2)', fontSize: 12 }}>尚未运行验证命令（或未配置命令）。</div>
              ) : (
                task.lastVerifyResults.map((r, i) => (
                  <div key={i} className="event-row">
                    <div className="event-meta">
                      <span style={{ display: 'flex', alignItems: 'center', gap: 6, color: r.passed ? 'var(--green)' : 'var(--rose)' }}>
                        {r.passed ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                        <code>{r.command}</code>
                      </span>
                      <span>
                        exit {r.exitCode} · {r.durationMs}ms
                      </span>
                    </div>
                    {(r.stdout || r.stderr) && (
                      <div className="code-block">{[r.stdout, r.stderr].filter(Boolean).join('\n')}</div>
                    )}
                  </div>
                ))
              )}
            </div>

            <div>
              <div className="section-header">
                <span>顶层大脑 Code Review</span>
              </div>
              {!task.lastReview ? (
                <div style={{ color: 'var(--text-2)', fontSize: 12 }}>尚未进行大脑审查。</div>
              ) : (
                <div className={`banner ${task.lastReview.approved ? 'green' : 'amber'}`}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong>{task.lastReview.approved ? '审查通过' : '要求返工'}</strong>
                    <span className={`pill ${task.lastReview.approved ? 'pill-completed' : 'pill-needs_human'}`}>
                      {task.lastReview.approved ? 'APPROVED' : 'REWORK'}
                    </span>
                  </div>
                  <div style={{ fontSize: 13 }}>{task.lastReview.summary}</div>
                  {task.lastReview.feedback && (
                    <div style={{ fontSize: 12, color: 'var(--text-1)', whiteSpace: 'pre-wrap' }}>
                      {task.lastReview.feedback}
                    </div>
                  )}
                  {task.lastReview.issues.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {task.lastReview.issues.map((issue, idx) => (
                        <div key={idx} className="event-row" style={{ marginBottom: 0 }}>
                          <span className="tag" style={{ marginRight: 6 }}>{issue.severity}</span>
                          {issue.file && <span className="tag" style={{ marginRight: 6 }}>{issue.file}</span>}
                          <span>{issue.message}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === 'diff' && (
          <div>
            {loadingDiff ? (
              <div style={{ color: 'var(--text-2)', fontSize: 12 }}>加载 Diff 中...</div>
            ) : !diff ? (
              <div style={{ color: 'var(--text-2)', fontSize: 12 }}>无 Diff 数据。</div>
            ) : (
              <>
                {diff.stat && <div className="code-block">{diff.stat}</div>}
                {renderColoredDiff(diff.diff)}
              </>
            )}
          </div>
        )}
      </div>

      <div className="human-bar">
        <MessageSquare size={16} color="var(--accent)" style={{ alignSelf: 'center', flexShrink: 0 }} />
        <input
          className="input"
          placeholder="随时插话指导该 Worker（将沿用当前 Session 续聊并重新验收）..."
          value={humanInput}
          onChange={(e) => setHumanInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSendHuman();
            }
          }}
        />
        <button className="btn btn-primary" onClick={handleSendHuman} disabled={busy || !humanInput.trim()}>
          <Send size={13} /> 发送
        </button>
      </div>
    </div>
  );
};
