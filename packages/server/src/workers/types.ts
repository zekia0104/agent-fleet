import type { TokenUsage, WorkerInfo, WorkerKind } from '@agent-fleet/shared';

export interface WorkerStreamEvent {
  type: 'session' | 'thinking' | 'text' | 'tool' | 'stderr' | 'status';
  message: string;
  sessionId?: string;
  usage?: Partial<TokenUsage>;
  raw?: unknown;
}

export interface WorkerRunRequest {
  cwd: string;
  prompt: string;
  sessionId?: string;
  signal?: AbortSignal;
  onEvent?: (event: WorkerStreamEvent) => void;
}

export interface WorkerRunResult {
  success: boolean;
  exitCode: number;
  finalText: string;
  sessionId?: string;
  usage: TokenUsage;
  error?: string;
}

export interface WorkerAdapter {
  readonly id: string;
  readonly name: string;
  readonly kind: WorkerKind;
  readonly description: string;
  checkAvailability(): Promise<WorkerInfo>;
  run(request: WorkerRunRequest): Promise<WorkerRunResult>;
}
