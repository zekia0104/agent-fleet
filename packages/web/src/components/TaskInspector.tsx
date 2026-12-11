import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  GitMerge,
  MessageSquare,
  RefreshCw,
  Send,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { RunEvent, TaskDiffResponse, TaskRecord } from '@agent-fleet/shared';
import { api } from '../api';

interface TaskInspectorProps {
  task?: TaskRecord;
  events: RunEvent[];
  onTaskChanged: () => void;
}

export const TaskInspector: React.FC<TaskInspectorProps> = ({
  task,
  events,
  onTaskChanged,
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
          <button className="tab-btn active">全局事件流 ({events.length})</button>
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
      onTaskChanged();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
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
      onTaskChanged();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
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
      onTaskChanged();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDiscard() {
    if (!task) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.discardTask(task.id);
      setNotice('已丢弃该子任务 worktree 分支。');
      setDiff(null);
      onTaskChanged();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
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
