import React, { useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import type { BrainConfig, CustomWorkerConfig, PlatformSettings } from '@agent-fleet/shared';

interface SettingsModalProps {
  settings: PlatformSettings;
  onSave: (next: PlatformSettings) => Promise<void>;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({ settings, onSave, onClose }) => {
  const [draft, setDraft] = useState<PlatformSettings>(() => JSON.parse(JSON.stringify(settings)));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedBrain =
    draft.brains.find((b) => b.id === draft.activeBrainId) ?? draft.brains[0];

  function updateBrain(id: string, patch: Partial<BrainConfig>) {
    setDraft((prev) => ({
      ...prev,
      brains: prev.brains.map((b) => (b.id === id ? { ...b, ...patch } : b)),
    }));
  }

  function addCustomWorker() {
    const idx = draft.customWorkers.length + 1;
    const next: CustomWorkerConfig = {
      id: `custom-${idx}`,
      name: `自定义 CLI Worker #${idx}`,
      kind: 'custom',
      command: 'kimi',
      argsTemplate: ['-p', '{{prompt}}'],
      promptMode: 'arg',
      jsonMode: false,
      description: '通过模板自定义接入本机任意 Agent CLI',
    };
    setDraft((prev) => ({ ...prev, customWorkers: [...prev.customWorkers, next] }));
  }

  function updateCustomWorker(index: number, patch: Partial<CustomWorkerConfig>) {
    setDraft((prev) => ({
      ...prev,
      customWorkers: prev.customWorkers.map((w, i) => (i === index ? { ...w, ...patch } : w)),
    }));
  }

  function removeCustomWorker(index: number) {
    setDraft((prev) => ({
      ...prev,
      customWorkers: prev.customWorkers.filter((_, i) => i !== index),
    }));
  }

  async function handleSave() {
    setSaving(true);
    setError(null);
    try {
      await onSave(draft);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <strong>大脑模型与工人池配置</strong>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {error && <div className="banner rose">{error}</div>}

          <div className="banner">
            <div className="section-header" style={{ marginBottom: 4 }}>
              <span>顶层大脑（Planner & Reviewer）</span>
            </div>
            <div className="field">
              <label>当前启用大脑</label>
              <select
                className="select"
                value={draft.activeBrainId}
                onChange={(e) => setDraft({ ...draft, activeBrainId: e.target.value })}
              >
                {draft.brains.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} [{b.provider}]
                  </option>
                ))}
              </select>
            </div>

            {selectedBrain && (
              <div className="grid-2">
                <div className="field">
                  <label>模型名称 (Model)</label>
                  <input
                    className="input"
                    value={selectedBrain.model}
                    onChange={(e) => updateBrain(selectedBrain.id, { model: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>Provider 类型</label>
                  <input className="input" value={selectedBrain.provider} disabled />
                </div>

                {!selectedBrain.provider.startsWith('cli-') && (
                  <>
                    <div className="field">
                      <label>API Base URL</label>
                      <input
                        className="input"
                        value={selectedBrain.baseUrl ?? ''}
                        onChange={(e) => updateBrain(selectedBrain.id, { baseUrl: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>API Key（保存在本机 SQLite）</label>
                      <input
                        className="input"
                        type="password"
                        placeholder="sk-..."
                        value={selectedBrain.apiKey ?? ''}
                        onChange={(e) => updateBrain(selectedBrain.id, { apiKey: e.target.value })}
                      />
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="banner">
            <div className="section-header" style={{ marginBottom: 4 }}>
              <span>全局调度参数</span>
            </div>
            <div className="grid-2">
              <div className="field">
                <label>默认执行工人</label>
                <select
                  className="select"
                  value={draft.defaultWorkerId}
                  onChange={(e) => setDraft({ ...draft, defaultWorkerId: e.target.value })}
                >
                  <option value="dsh">dsh (DeepSeek Harness)</option>
                  <option value="codex">codex (OpenAI Codex CLI)</option>
                  {draft.customWorkers.map((cw) => (
                    <option key={cw.id} value={cw.id}>
                      {cw.id} ({cw.name})
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid-2">
                <div className="field">
                  <label>最大并发 Worktree 数</label>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={8}
                    value={draft.maxParallelTasks}
                    onChange={(e) =>
                      setDraft({ ...draft, maxParallelTasks: Math.max(1, Number(e.target.value) || 1) })
                    }
                  />
                </div>
                <div className="field">
                  <label>自动返工最大重试次数</label>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    max={6}
                    value={draft.defaultMaxRetries}
                    onChange={(e) =>
                      setDraft({ ...draft, defaultMaxRetries: Math.max(0, Number(e.target.value) || 0) })
                    }
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="banner">
            <div className="section-header" style={{ marginBottom: 4 }}>
              <span>自定义 CLI Worker 扩展</span>
              <button className="btn btn-sm" onClick={addCustomWorker}>
                <Plus size={12} /> 新增 CLI 工人
              </button>
            </div>
            {draft.customWorkers.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-2)' }}>
                内置已含 <code>dsh</code> 与 <code>codex</code>。如需接入 <code>kimi</code>、<code>grok</code>、<code>hermes</code> 或自定义脚本，点击右上角新增。
              </div>
            ) : (
              draft.customWorkers.map((cw, idx) => (
                <div key={idx} className="event-row" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="grid-2">
                    <div className="field">
                      <label>Worker ID</label>
                      <input
                        className="input"
                        value={cw.id}
                        onChange={(e) => updateCustomWorker(idx, { id: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>显示名称</label>
                      <input
                        className="input"
                        value={cw.name}
                        onChange={(e) => updateCustomWorker(idx, { name: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>命令 (Command)</label>
                      <input
                        className="input"
                        value={cw.command}
                        onChange={(e) => updateCustomWorker(idx, { command: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>参数模板（逗号分隔，支持 {'{{prompt}}'} / {'{{cwd}}'}）</label>
                      <input
                        className="input"
                        value={cw.argsTemplate.join(', ')}
                        onChange={(e) =>
                          updateCustomWorker(idx, {
                            argsTemplate: e.target.value
                              .split(',')
                              .map((s) => s.trim())
                              .filter(Boolean),
                          })
                        }
                      />
                    </div>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span>输入模式:</span>
                      <select
                        className="select"
                        style={{ width: 'auto', padding: '3px 6px' }}
                        value={cw.promptMode}
                        onChange={(e) =>
                          updateCustomWorker(idx, {
                            promptMode: e.target.value as 'stdin' | 'arg',
                          })
                        }
                      >
                        <option value="stdin">stdin</option>
                        <option value="arg">arg</option>
                      </select>
                    </label>
                    <button className="btn btn-sm btn-danger" onClick={() => removeCustomWorker(idx)}>
                      <Trash2 size={12} /> 删除
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
            {saving ? '保存中...' : '保存配置'}
          </button>
        </div>
      </div>
    </div>
  );
};
