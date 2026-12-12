import React, { useState } from 'react';
import { FolderOpen, X } from 'lucide-react';
import type { CreateProjectInput, WorkerInfo } from '@agent-fleet/shared';

interface AddProjectModalProps {
  workers: WorkerInfo[];
  defaultWorkerId: string;
  onCreate: (input: CreateProjectInput) => Promise<void>;
  onClose: () => void;
}

export const AddProjectModal: React.FC<AddProjectModalProps> = ({
  workers,
  defaultWorkerId,
  onCreate,
  onClose,
}) => {
  const [rootPath, setRootPath] = useState('');
  const [name, setName] = useState('');
  const [verifyText, setVerifyText] = useState('');
  const [preferredWorkerId, setPreferredWorkerId] = useState(defaultWorkerId);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!rootPath.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await onCreate({
        rootPath: rootPath.trim(),
        name: name.trim() || undefined,
        preferredWorkerId,
        defaultVerifyCommands: verifyText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ width: 520 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <strong>添加本地项目目录</strong>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <form onSubmit={handleSubmit}>
          <div className="modal-body">
            {error && <div className="banner rose">{error}</div>}
            <div className="field">
              <label>本地绝对路径 *</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input"
                  placeholder="例如：C:\Users\you\projects\my-repo 或 /home/you/my-repo"
                  value={rootPath}
                  onChange={(e) => setRootPath(e.target.value)}
                  required
                />
                {window.agentFleetDesktop?.isDesktop && (
                  <button
                    type="button"
                    className="btn"
                    style={{ flexShrink: 0 }}
                    onClick={async () => {
                      const picked = await window.agentFleetDesktop?.pickDirectory();
                      if (picked) {
                        setRootPath(picked);
                        if (!name.trim()) {
                          const base = picked.split(/[\\/]+/).filter(Boolean).pop();
                          if (base) setName(base);
                        }
                      }
                    }}
                  >
                    <FolderOpen size={14} /> 浏览...
                  </button>
                )}
              </div>
            </div>
            <div className="grid-2">
              <div className="field">
                <label>项目别名（可选，默认取目录名）</label>
                <input
                  className="input"
                  placeholder="留空自动识别"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="field">
                <label>默认执行工人</label>
                <select
                  className="select"
                  value={preferredWorkerId}
                  onChange={(e) => setPreferredWorkerId(e.target.value)}
                >
                  {workers.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} ({w.available ? '在线' : '未检测到'})
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="field">
              <label>默认验收命令（每行一条，例如 pnpm test 或 pytest）</label>
              <textarea
                className="textarea"
                rows={3}
                placeholder={'pnpm typecheck\npnpm test'}
                value={verifyText}
                onChange={(e) => setVerifyText(e.target.value)}
              />
            </div>
          </div>
          <div className="modal-footer">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? '检测目录中...' : '添加项目'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
