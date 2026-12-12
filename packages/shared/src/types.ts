export type BrainProviderType =
  | 'openai-compatible'
  | 'gemini'
  | 'anthropic'
  | 'cli-dsh'
  | 'cli-codex';

export interface BrainConfig {
  id: string;
  name: string;
  provider: BrainProviderType;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  cliCommand?: string;
  cliArgs?: string[];
  temperature?: number;
  maxTokens?: number;
}

export type WorkerKind = 'dsh' | 'codex' | 'custom';

export interface CustomWorkerConfig {
  id: string;
  name: string;
  kind: 'custom';
  command: string;
  /** Arguments template. Supported placeholders: {{prompt}}, {{cwd}}, {{sessionId}} */
  argsTemplate: string[];
  resumeArgsTemplate?: string[];
  promptMode: 'stdin' | 'arg';
  jsonMode?: boolean;
  description?: string;
}

export interface WorkerInfo {
  id: string;
  name: string;
  kind: WorkerKind;
  description: string;
  available: boolean;
  binaryPath?: string;
  customConfig?: CustomWorkerConfig;
}

export interface PlatformSettings {
  activeBrainId: string;
  brains: BrainConfig[];
  defaultWorkerId: string;
  customWorkers: CustomWorkerConfig[];
  maxParallelTasks: number;
  defaultMaxRetries: number;
}

export interface ProjectRecord {
  id: string;
  name: string;
  rootPath: string;
  isGitRepo: boolean;
  defaultBranch?: string;
  defaultVerifyCommands: string[];
  preferredWorkerId: string;
  createdAt: string;
  updatedAt: string;
}

export type RunStatus =
  | 'planning'
  | 'awaiting_approval'
  | 'running'
  | 'paused'
  | 'awaiting_merge'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TaskStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'verifying'
  | 'reviewing'
  | 'needs_human'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface VerificationCommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  passed: boolean;
}

export interface ReviewIssue {
  severity: 'critical' | 'warning' | 'info';
  file?: string;
  message: string;
}

export interface ReviewResult {
  approved: boolean;
  summary: string;
  feedback: string;
  issues: ReviewIssue[];
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface TaskRecord {
  id: string;
  runId: string;
  /** Unique short key within the run, e.g. "T1", "api-routes" */
  key: string;
  title: string;
  description: string;
  workerId: string;
  /** Keys of tasks within the same run that must finish before this task runs */
  dependsOn: string[];
  verifyCommands: string[];
  status: TaskStatus;
  attemptCount: number;
  maxRetries: number;
  workerSessionId?: string;
  worktreePath?: string;
  branchName?: string;
  baseCommit?: string;
  lastOutput?: string;
  lastVerifyResults: VerificationCommandResult[];
  lastReview?: ReviewResult;
  merged: boolean;
  tokenUsage: TokenUsage;
  createdAt: string;
  updatedAt: string;
}

export interface RunRecord {
  id: string;
  projectId: string;
  goal: string;
  planSummary?: string;
  status: RunStatus;
  autoApprove: boolean;
  brainId?: string;
  allowedWorkerIds?: string[];
  totalTokenUsage: TokenUsage;
  error?: string;
  createdAt: string;
  updatedAt: string;
  tasks: TaskRecord[];
}

export type RunEventType =
  | 'run_status'
  | 'plan_ready'
  | 'task_status'
  | 'worker_session'
  | 'worker_thinking'
  | 'worker_text'
  | 'worker_tool'
  | 'worker_stderr'
  | 'verify_result'
  | 'review_result'
  | 'human_message'
  | 'merge_result'
  | 'error';

export interface RunEvent {
  id: number;
  runId: string;
  taskId?: string;
  type: RunEventType;
  message: string;
  payload?: Record<string, unknown>;
  createdAt: string;
}

export interface PlannedSubtask {
  key: string;
  title: string;
  description: string;
  workerId?: string;
  dependsOn: string[];
  verifyCommands: string[];
}

export interface PlanOutput {
  summary: string;
  subtasks: PlannedSubtask[];
}

export interface CreateProjectInput {
  name?: string;
  rootPath: string;
  defaultVerifyCommands?: string[];
  preferredWorkerId?: string;
}

export interface CreateRunInput {
  projectId: string;
  goal: string;
  autoApprove?: boolean;
  brainId?: string;
  preferredWorkerId?: string;
  allowedWorkerIds?: string[];
}

export interface ApprovePlanInput {
  planSummary?: string;
  subtasks?: PlannedSubtask[];
}

export interface HumanMessageInput {
  message: string;
  resumeTask?: boolean;
}

export interface TaskDiffResponse {
  taskId: string;
  branchName?: string;
  worktreePath?: string;
  isGitRepo: boolean;
  stat: string;
  diff: string;
  changedFiles: string[];
}

export function emptyTokenUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

export function addTokenUsage(a: TokenUsage, b: Partial<TokenUsage>): TokenUsage {
  const inputTokens = a.inputTokens + (b.inputTokens ?? 0);
  const outputTokens = a.outputTokens + (b.outputTokens ?? 0);
  const totalTokens =
    b.totalTokens !== undefined
      ? a.totalTokens + b.totalTokens
      : inputTokens + outputTokens;
  return { inputTokens, outputTokens, totalTokens };
}
