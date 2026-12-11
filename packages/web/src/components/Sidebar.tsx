import React from 'react';
import { Bot, FolderGit2, FolderOpen, Plus, Settings, Trash2 } from 'lucide-react';
import type { ProjectRecord, WorkerInfo } from '@agent-fleet/shared';

interface SidebarProps {
  projects: ProjectRecord[];
  selectedProjectId?: string;
  workers: WorkerInfo[];
  onSelectProject: (id: string) => void;
  onAddProject: () => void;
  onDeleteProject: (id: string) => void;
  onOpenSettings: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  projects,
  selectedProjectId,
  workers,
  onSelectProject,
  onAddProject,
  onDeleteProject,
  onOpenSettings,
}) => {
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-title">
          <Bot size={20} color="#38bdf8" />
          <span>Agent Fleet</span>
        </div>
        <span className="brand-badge">V1</span>
      </div>

      <div className="sidebar-section grow">
        <div className="section-header">
          <span>项目管理 ({projects.length})</span>
          <button className="btn btn-sm" onClick={onAddProject} title="添加本地项目">
            <Plus size={13} /> 添加
          </button>
        </div>

        {projects.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-2)', padding: '8px 2px' }}>
            还没有项目，点击右上角「添加」挂载一个本地代码目录。
          </div>
        ) : (
          projects.map((p) => (
            <div
              key={p.id}
              className={`project-item ${p.id === selectedProjectId ? 'active' : ''}`}
              onClick={() => onSelectProject(p.id)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onSelectProject(p.id);
              }}
            >
              <div className="project-item-row">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  {p.isGitRepo ? (
                    <FolderGit2 size={14} color="#34d399" style={{ flexShrink: 0 }} />
                  ) : (
                    <FolderOpen size={14} color="#fbbf24" style={{ flexShrink: 0 }} />
                  )}
                  <span className="project-name">{p.name}</span>
                </div>
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ padding: '2px 4px' }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteProject(p.id);
                  }}
                  title="移除项目"
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className="project-path" title={p.rootPath}>
                {p.rootPath}
              </div>
              <div className="task-meta">
                <span className="tag">{p.isGitRepo ? `git:${p.defaultBranch ?? 'main'}` : '非Git串行'}</span>
                <span className="tag">worker:{p.preferredWorkerId}</span>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="sidebar-section">
        <div className="section-header">
          <span>工人池状态</span>
          <span style={{ fontSize: 11 }}>{workers.filter((w) => w.available).length}/{workers.length} 在线</span>
        </div>
        {workers.map((w) => (
          <div className="worker-chip" key={w.id} title={w.binaryPath || w.description}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
              <span className={`dot ${w.available ? 'ok' : 'off'}`} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {w.name}
              </span>
            </div>
            <span className="tag">{w.id}</span>
          </div>
        ))}
        <button className="btn" style={{ width: '100%', marginTop: 6 }} onClick={onOpenSettings}>
          <Settings size={14} /> 大脑与工人配置
        </button>
      </div>
    </aside>
  );
};
