import React from 'react';
import { validateAndLayerDag, type TaskRecord, type WorkerInfo } from '@agent-fleet/shared';

interface TaskGraphProps {
  tasks: TaskRecord[];
  selectedTaskId?: string;
  onSelectTask: (taskId: string) => void;
  editable?: boolean;
  workers?: WorkerInfo[];
  workerOverrides?: Record<string, string>;
  onChangeTaskWorker?: (taskKey: string, workerId: string) => void;
}

const STATUS_LABELS: Record<TaskRecord['status'], string> = {
  pending: '待调度',
  queued: '排队中',
  running: '执行中',
  verifying: '跑验收',
  reviewing: '大脑审Diff',
  needs_human: '需人工介入',
  completed: '已通过',
  failed: '失败',
  cancelled: '已取消',
};

export const TaskGraph: React.FC<TaskGraphProps> = ({
  tasks,
  selectedTaskId,
  onSelectTask,
  editable = false,
  workers = [],
  workerOverrides = {},
  onChangeTaskWorker,
}) => {
  if (tasks.length === 0) {
    return (
      <div style={{ color: 'var(--text-2)', fontSize: 13, padding: '16px 4px' }}>
        大脑正在分析仓库并拆解任务 DAG...
      </div>
    );
  }

  const dag = validateAndLayerDag(tasks);
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const layers = dag.valid ? dag.layers : [tasks.map((t) => t.key)];

  return (
    <div>
      {layers.map((wave, waveIndex) => (
        <div className="dag-wave" key={waveIndex}>
          <div className="dag-wave-label">
            Wave {waveIndex + 1} · {wave.length > 1 ? `可并行 (${wave.length})` : '单步'}
          </div>
          <div className="dag-grid">
            {wave.map((key) => {
              const task = byKey.get(key);
              if (!task) return null;
              return (
                <div
                  key={task.id}
                  className={`task-card ${task.id === selectedTaskId ? 'selected' : ''}`}
                  onClick={() => onSelectTask(task.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') onSelectTask(task.id);
                  }}
                >
                  <div className="task-card-head">
                    <span className="task-key">{task.key}</span>
                    <span className={`pill pill-${task.status}`}>
                      {STATUS_LABELS[task.status]}
                    </span>
                  </div>
                  <div className="task-title">{task.title}</div>
                  <div className="task-meta">
                    {editable && workers.length > 0 && onChangeTaskWorker ? (
                      <select
                        className="task-worker-select"
                        value={workerOverrides[task.key] ?? task.workerId}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => onChangeTaskWorker(task.key, e.target.value)}
                      >
                        {workers.map((w) => (
                          <option key={w.id} value={w.id}>
                            {w.id}{w.available ? '' : ' (未检测到)'}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="tag">{task.workerId}</span>
                    )}
                    {task.attemptCount > 0 && (
                      <span className="tag">
                        尝试 {task.attemptCount}/{task.maxRetries + 1}
                      </span>
                    )}
                    {task.dependsOn.length > 0 && (
                      <span className="tag">依赖: {task.dependsOn.join(',')}</span>
                    )}
                    {task.merged && <span className="tag" style={{ color: 'var(--green)' }}>已合并</span>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
};
