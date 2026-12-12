import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  emptyTokenUsage,
  type BrainConfig,
  type PlatformSettings,
  type ProjectRecord,
  type ReviewResult,
  type RunEvent,
  type RunEventType,
  type RunRecord,
  type RunStatus,
  type TaskRecord,
  type TaskStatus,
  type TokenUsage,
  type VerificationCommandResult,
} from '@agent-fleet/shared';

export function defaultPlatformSettings(): PlatformSettings {
  const defaultBrains: BrainConfig[] = [
    {
      id: 'cli-dsh',
      name: 'DeepSeek Harness CLI (本机免 Key)',
      provider: 'cli-dsh',
      model: 'dsh-headless',
      cliCommand: 'dsh',
    },
    {
      id: 'cli-codex',
      name: 'Codex CLI (本机免 Key)',
      provider: 'cli-codex',
      model: 'codex-exec',
      cliCommand: 'codex',
    },
    {
      id: 'openai-compat',
      name: 'OpenAI 兼容 API (DeepSeek / OpenAI / 中转)',
      provider: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
      model: 'deepseek-reasoner',
      temperature: 0.2,
    },
    {
      id: 'gemini-api',
      name: 'Google Gemini API',
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: '',
      model: 'gemini-3.5-flash',
      temperature: 0.2,
    },
    {
      id: 'anthropic-api',
      name: 'Anthropic Claude API',
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: '',
      model: 'claude-sonnet-4-20250514',
      temperature: 0.2,
    },
  ];

  return {
    activeBrainId: 'cli-dsh',
    brains: defaultBrains,
    defaultWorkerId: 'dsh',
    customWorkers: [],
    maxParallelTasks: 3,
    defaultMaxRetries: 2,
  };
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class FleetDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        is_git_repo INTEGER NOT NULL DEFAULT 0,
        default_branch TEXT,
        default_verify_commands_json TEXT NOT NULL DEFAULT '[]',
        preferred_worker_id TEXT NOT NULL DEFAULT 'dsh',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        goal TEXT NOT NULL,
        plan_summary TEXT,
        status TEXT NOT NULL,
        auto_approve INTEGER NOT NULL DEFAULT 0,
        brain_id TEXT,
        allowed_worker_ids_json TEXT,
        total_token_usage_json TEXT NOT NULL DEFAULT '{"inputTokens":0,"outputTokens":0,"totalTokens":0}',
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        task_key TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        verify_commands_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 2,
        worker_session_id TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        base_commit TEXT,
        last_output TEXT,
        last_verify_results_json TEXT NOT NULL DEFAULT '[]',
        last_review_json TEXT,
        merged INTEGER NOT NULL DEFAULT 0,
        token_usage_json TEXT NOT NULL DEFAULT '{"inputTokens":0,"outputTokens":0,"totalTokens":0}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(run_id, task_key)
      );

      CREATE TABLE IF NOT EXISTS run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        task_id TEXT,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        payload_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_run_id ON tasks(run_id);
      CREATE INDEX IF NOT EXISTS idx_run_events_run_id ON run_events(run_id, id);
    `);

    const runColumns = this.db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
    if (!runColumns.some((col) => col.name === 'allowed_worker_ids_json')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN allowed_worker_ids_json TEXT;');
    }

    const existing = this.db
      .prepare('SELECT value_json FROM kv_settings WHERE key = ?')
      .get('platform_settings') as { value_json: string } | undefined;
    if (!existing) {
      this.saveSettings(defaultPlatformSettings());
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- Settings ----

  getSettings(): PlatformSettings {
    const row = this.db
      .prepare('SELECT value_json FROM kv_settings WHERE key = ?')
      .get('platform_settings') as { value_json: string } | undefined;
    const defaults = defaultPlatformSettings();
    const parsed = safeJsonParse<Partial<PlatformSettings>>(row?.value_json, {});
    return {
      ...defaults,
      ...parsed,
      brains: parsed.brains && parsed.brains.length > 0 ? parsed.brains : defaults.brains,
      customWorkers: Array.isArray(parsed.customWorkers) ? parsed.customWorkers : [],
    };
  }

  saveSettings(settings: PlatformSettings): PlatformSettings {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO kv_settings (key, value_json, updated_at)
         VALUES ('platform_settings', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(settings), now);
    return this.getSettings();
  }

  // ---- Projects ----

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY updated_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapProject(r));
  }

  getProject(id: string): ProjectRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : undefined;
  }

  createProject(input: {
    name: string;
    rootPath: string;
    isGitRepo: boolean;
    defaultBranch?: string;
    defaultVerifyCommands: string[];
    preferredWorkerId: string;
  }): ProjectRecord {
    const now = new Date().toISOString();
    const id = `proj-${crypto.randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO projects (
          id, name, root_path, is_git_repo, default_branch,
          default_verify_commands_json, preferred_worker_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.rootPath,
        input.isGitRepo ? 1 : 0,
        input.defaultBranch ?? null,
        JSON.stringify(input.defaultVerifyCommands),
        input.preferredWorkerId,
        now,
        now,
      );
    return this.getProject(id)!;
  }

  updateProject(
    id: string,
    patch: Partial<{
      name: string;
      isGitRepo: boolean;
      defaultBranch: string | undefined;
      defaultVerifyCommands: string[];
      preferredWorkerId: string;
    }>,
  ): ProjectRecord | undefined {
    const existing = this.getProject(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE projects SET
          name = ?,
          is_git_repo = ?,
          default_branch = ?,
          default_verify_commands_json = ?,
          preferred_worker_id = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        (patch.isGitRepo ?? existing.isGitRepo) ? 1 : 0,
        patch.defaultBranch !== undefined ? patch.defaultBranch ?? null : existing.defaultBranch ?? null,
        JSON.stringify(patch.defaultVerifyCommands ?? existing.defaultVerifyCommands),
        patch.preferredWorkerId ?? existing.preferredWorkerId,
        now,
        id,
      );
    return this.getProject(id);
  }

  deleteProject(id: string): boolean {
    const res = this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  private mapProject(row: Record<string, unknown>): ProjectRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      rootPath: String(row.root_path),
      isGitRepo: Boolean(row.is_git_repo),
      defaultBranch: row.default_branch ? String(row.default_branch) : undefined,
      defaultVerifyCommands: safeJsonParse<string[]>(row.default_verify_commands_json as string, []),
      preferredWorkerId: String(row.preferred_worker_id || 'dsh'),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  // ---- Runs ----

  listRuns(projectId?: string): RunRecord[] {
    const rows = (
      projectId
        ? this.db
            .prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY created_at DESC')
            .all(projectId)
        : this.db.prepare('SELECT * FROM runs ORDER BY created_at DESC').all()
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapRun(r, this.listTasksByRun(String(r.id))));
  }

  getRun(id: string): RunRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM runs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.mapRun(row, this.listTasksByRun(id));
  }

  createRun(input: {
    projectId: string;
    goal: string;
    autoApprove: boolean;
    brainId?: string;
    allowedWorkerIds?: string[];
  }): RunRecord {
    const now = new Date().toISOString();
    const id = `run-${crypto.randomUUID().slice(0, 8)}`;
    const allowedWorkerIds =
      input.allowedWorkerIds && input.allowedWorkerIds.length > 0
        ? input.allowedWorkerIds
        : undefined;
    this.db
      .prepare(
        `INSERT INTO runs (
          id, project_id, goal, status, auto_approve, brain_id, allowed_worker_ids_json,
          total_token_usage_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'planning', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.goal,
        input.autoApprove ? 1 : 0,
        input.brainId ?? null,
        allowedWorkerIds ? JSON.stringify(allowedWorkerIds) : null,
        JSON.stringify(emptyTokenUsage()),
        now,
        now,
      );
    return this.getRun(id)!;
  }

  updateRun(
    id: string,
    patch: Partial<{
      planSummary: string | undefined;
      status: RunStatus;
      autoApprove: boolean;
      brainId: string | undefined;
      totalTokenUsage: TokenUsage;
      error: string | undefined;
    }>,
  ): RunRecord | undefined {
    const existing = this.getRun(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE runs SET
          plan_summary = ?,
          status = ?,
          auto_approve = ?,
          brain_id = ?,
          total_token_usage_json = ?,
          error = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.planSummary !== undefined ? patch.planSummary ?? null : existing.planSummary ?? null,
        patch.status ?? existing.status,
        (patch.autoApprove ?? existing.autoApprove) ? 1 : 0,
        patch.brainId !== undefined ? patch.brainId ?? null : existing.brainId ?? null,
        JSON.stringify(patch.totalTokenUsage ?? existing.totalTokenUsage),
        patch.error !== undefined ? patch.error ?? null : existing.error ?? null,
        now,
        id,
      );
    return this.getRun(id);
  }

  deleteRun(id: string): boolean {
    const res = this.db.prepare('DELETE FROM runs WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  private mapRun(row: Record<string, unknown>, tasks: TaskRecord[]): RunRecord {
    const parsedAllowed = safeJsonParse<string[] | undefined>(
      row.allowed_worker_ids_json as string | null | undefined,
      undefined,
    );
    const allowedWorkerIds =
      Array.isArray(parsedAllowed) && parsedAllowed.length > 0 ? parsedAllowed : undefined;
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      goal: String(row.goal),
      planSummary: row.plan_summary ? String(row.plan_summary) : undefined,
      status: String(row.status) as RunStatus,
      autoApprove: Boolean(row.auto_approve),
      brainId: row.brain_id ? String(row.brain_id) : undefined,
      allowedWorkerIds,
      totalTokenUsage: safeJsonParse<TokenUsage>(
        row.total_token_usage_json as string,
        emptyTokenUsage(),
      ),
      error: row.error ? String(row.error) : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      tasks,
    };
  }

  // ---- Tasks ----

  listTasksByRun(runId: string): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  getTask(id: string): TaskRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  deleteTask(id: string): boolean {
    const res = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  replaceRunTasks(
    runId: string,
    tasks: Array<{
      key: string;
      title: string;
      description: string;
      workerId: string;
      dependsOn: string[];
      verifyCommands: string[];
      maxRetries: number;
    }>,
  ): TaskRecord[] {
    this.db.prepare('DELETE FROM tasks WHERE run_id = ?').run(runId);
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO tasks (
        id, run_id, task_key, title, description, worker_id,
        depends_on_json, verify_commands_json, status, attempt_count, max_retries,
        last_verify_results_json, merged, token_usage_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, '[]', 0, ?, ?, ?)`,
    );
    for (const t of tasks) {
      const id = `task-${crypto.randomUUID().slice(0, 8)}`;
      stmt.run(
        id,
        runId,
        t.key,
        t.title,
        t.description,
        t.workerId,
        JSON.stringify(t.dependsOn),
        JSON.stringify(t.verifyCommands),
        t.maxRetries,
        JSON.stringify(emptyTokenUsage()),
        now,
        now,
      );
    }
    return this.listTasksByRun(runId);
  }

  updateTask(
    id: string,
    patch: Partial<{
      title: string;
      description: string;
      workerId: string;
      dependsOn: string[];
      verifyCommands: string[];
      status: TaskStatus;
      attemptCount: number;
      maxRetries: number;
      workerSessionId: string | undefined;
      worktreePath: string | undefined;
      branchName: string | undefined;
      baseCommit: string | undefined;
      lastOutput: string | undefined;
      lastVerifyResults: VerificationCommandResult[];
      lastReview: ReviewResult | undefined;
      merged: boolean;
      tokenUsage: TokenUsage;
    }>,
  ): TaskRecord | undefined {
    const existing = this.getTask(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE tasks SET
          title = ?,
          description = ?,
          worker_id = ?,
          depends_on_json = ?,
          verify_commands_json = ?,
          status = ?,
          attempt_count = ?,
          max_retries = ?,
          worker_session_id = ?,
          worktree_path = ?,
          branch_name = ?,
          base_commit = ?,
          last_output = ?,
          last_verify_results_json = ?,
          last_review_json = ?,
          merged = ?,
          token_usage_json = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.title ?? existing.title,
        patch.description ?? existing.description,
        patch.workerId ?? existing.workerId,
        JSON.stringify(patch.dependsOn ?? existing.dependsOn),
        JSON.stringify(patch.verifyCommands ?? existing.verifyCommands),
        patch.status ?? existing.status,
        patch.attemptCount ?? existing.attemptCount,
        patch.maxRetries ?? existing.maxRetries,
        patch.workerSessionId !== undefined
          ? patch.workerSessionId ?? null
          : existing.workerSessionId ?? null,
        patch.worktreePath !== undefined
          ? patch.worktreePath ?? null
          : existing.worktreePath ?? null,
        patch.branchName !== undefined ? patch.branchName ?? null : existing.branchName ?? null,
        patch.baseCommit !== undefined ? patch.baseCommit ?? null : existing.baseCommit ?? null,
        patch.lastOutput !== undefined ? patch.lastOutput ?? null : existing.lastOutput ?? null,
        JSON.stringify(patch.lastVerifyResults ?? existing.lastVerifyResults),
        patch.lastReview !== undefined
          ? patch.lastReview
            ? JSON.stringify(patch.lastReview)
            : null
          : existing.lastReview
            ? JSON.stringify(existing.lastReview)
            : null,
        (patch.merged ?? existing.merged) ? 1 : 0,
        JSON.stringify(patch.tokenUsage ?? existing.tokenUsage),
        now,
        id,
      );
    return this.getTask(id);
  }

  private mapTask(row: Record<string, unknown>): TaskRecord {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      key: String(row.task_key),
      title: String(row.title),
      description: String(row.description),
      workerId: String(row.worker_id),
      dependsOn: safeJsonParse<string[]>(row.depends_on_json as string, []),
      verifyCommands: safeJsonParse<string[]>(row.verify_commands_json as string, []),
      status: String(row.status) as TaskStatus,
      attemptCount: Number(row.attempt_count ?? 0),
      maxRetries: Number(row.max_retries ?? 2),
      workerSessionId: row.worker_session_id ? String(row.worker_session_id) : undefined,
      worktreePath: row.worktree_path ? String(row.worktree_path) : undefined,
      branchName: row.branch_name ? String(row.branch_name) : undefined,
      baseCommit: row.base_commit ? String(row.base_commit) : undefined,
      lastOutput: row.last_output ? String(row.last_output) : undefined,
      lastVerifyResults: safeJsonParse<VerificationCommandResult[]>(
        row.last_verify_results_json as string,
        [],
      ),
      lastReview: row.last_review_json
        ? safeJsonParse<ReviewResult | undefined>(row.last_review_json as string, undefined)
        : undefined,
      merged: Boolean(row.merged),
      tokenUsage: safeJsonParse<TokenUsage>(row.token_usage_json as string, emptyTokenUsage()),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  // ---- Events ----

  appendEvent(input: {
    runId: string;
    taskId?: string;
    type: RunEventType;
    message: string;
    payload?: Record<string, unknown>;
  }): RunEvent {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO run_events (run_id, task_id, type, message, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.taskId ?? null,
        input.type,
        input.message,
        input.payload ? JSON.stringify(input.payload) : null,
        now,
      );
    return {
      id: Number(res.lastInsertRowid),
      runId: input.runId,
      taskId: input.taskId,
      type: input.type,
      message: input.message,
      payload: input.payload,
      createdAt: now,
    };
  }

  listEvents(runId: string, afterId = 0, limit = 500): RunEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM run_events
         WHERE run_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(runId, afterId, limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: Number(row.id),
      runId: String(row.run_id),
      taskId: row.task_id ? String(row.task_id) : undefined,
      type: String(row.type) as RunEventType,
      message: String(row.message),
      payload: row.payload_json
        ? safeJsonParse<Record<string, unknown> | undefined>(row.payload_json as string, undefined)
        : undefined,
      createdAt: String(row.created_at),
    }));
  }
}
