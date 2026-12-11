import { spawn, type ChildProcess } from 'node:child_process';
import {
  addTokenUsage,
  emptyTokenUsage,
  type CustomWorkerConfig,
  type TokenUsage,
  type WorkerInfo,
} from '@agent-fleet/shared';
import {
  createLineSplitter,
  findBinaryOnPath,
  killProcessTree,
} from './process-utils.js';
import type {
  WorkerAdapter,
  WorkerRunRequest,
  WorkerRunResult,
} from './types.js';

/** After killing a cancelled process, wait this long for close before settling. */
const TERMINATION_GRACE_MS = 2_000;

const PLACEHOLDER_PATTERN = /\{\{(prompt|cwd|sessionId)\}\}/g;

type JsonObject = Record<string, unknown>;

function asJsonObject(value: unknown): JsonObject | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as JsonObject;
}

function extractSessionId(value: unknown): string | undefined {
  const obj = asJsonObject(value);
  if (!obj) return undefined;

  for (const key of ['sessionId', 'session_id']) {
    const candidate = obj[key];
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }

  const session = asJsonObject(obj.session);
  const nestedId = session?.id;
  if (typeof nestedId === 'string' && nestedId.length > 0) return nestedId;

  return undefined;
}

function toTokenCount(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

function extractUsage(value: unknown): TokenUsage | undefined {
  const obj = asJsonObject(value);
  if (!obj) return undefined;

  const rawUsage = asJsonObject(obj.usage);
  if (!rawUsage) return undefined;

  const rawInput = rawUsage.inputTokens ?? rawUsage.input_tokens ?? rawUsage.prompt_tokens;
  const rawOutput = rawUsage.outputTokens ?? rawUsage.output_tokens ?? rawUsage.completion_tokens;
  const rawTotal = rawUsage.totalTokens ?? rawUsage.total_tokens;

  if (rawInput === undefined && rawOutput === undefined && rawTotal === undefined) {
    return undefined;
  }

  const inputTokens = toTokenCount(rawInput);
  const outputTokens = toTokenCount(rawOutput);
  const totalTokens = toTokenCount(rawTotal) || inputTokens + outputTokens;

  return { inputTokens, outputTokens, totalTokens };
}

function extractText(value: unknown): string | undefined {
  const obj = asJsonObject(value);
  if (!obj) return undefined;
  return typeof obj.text === 'string' ? obj.text : undefined;
}

export class CustomCliWorkerAdapter implements WorkerAdapter {
  readonly kind = 'custom' as const;
  readonly config: CustomWorkerConfig;

  constructor(config: CustomWorkerConfig) {
    this.config = { ...config };
  }

  get id(): string {
    return this.config.id;
  }

  get name(): string {
    return this.config.name;
  }

  get description(): string {
    return (
      this.config.description ??
      `自定义 CLI 工人（${this.config.command}），参数模板可配置 stdin/arg 提示词与 Session 续聊。`
    );
  }

  async checkAvailability(): Promise<WorkerInfo> {
    const binaryPath = await findBinaryOnPath(this.config.command);
    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      description: this.description,
      available: Boolean(binaryPath),
      binaryPath,
      customConfig: this.config,
    };
  }

  async run(request: WorkerRunRequest): Promise<WorkerRunResult> {
    if (request.signal?.aborted) {
      return {
        success: false,
        exitCode: 130,
        finalText: '',
        sessionId: request.sessionId,
        usage: emptyTokenUsage(),
        error: 'Cancelled by user',
      };
    }

    const command = this.config.command;
    const args = this.buildArgs(request);

    return new Promise<WorkerRunResult>((resolve) => {
      let sessionId = request.sessionId;
      let usage = emptyTokenUsage();
      const textChunks: string[] = [];
      const stderrLines: string[] = [];
      let aborted = false;
      let settled = false;
      let killGraceTimer: NodeJS.Timeout | undefined;

      let child: ChildProcess;
      try {
        child = spawn(command, args, {
          cwd: request.cwd,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, FORCE_COLOR: '0' },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        resolve({
          success: false,
          exitCode: 1,
          finalText: '',
          sessionId: request.sessionId,
          usage: emptyTokenUsage(),
          error: `Failed to spawn ${command}: ${message}`,
        });
        return;
      }

      const cleanup = (): void => {
        if (killGraceTimer) {
          clearTimeout(killGraceTimer);
          killGraceTimer = undefined;
        }
        request.signal?.removeEventListener('abort', onAbort);
      };

      const buildResult = (exitCode: number, explicitError?: string): WorkerRunResult => ({
        success: !aborted && exitCode === 0,
        exitCode,
        finalText: textChunks.join('\n').trim(),
        sessionId,
        usage,
        error: aborted
          ? 'Cancelled by user'
          : explicitError ??
            (exitCode !== 0
              ? stderrLines.join('\n') || `Command exited with code ${exitCode}`
              : undefined),
      });

      const finish = (result: WorkerRunResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onAbort = (): void => {
        if (aborted || settled) return;
        aborted = true;
        killProcessTree(child);
        killGraceTimer = setTimeout(() => {
          finish(buildResult(130));
        }, TERMINATION_GRACE_MS);
      };

      const stdoutSplitter = createLineSplitter((line) => {
        if (!this.config.jsonMode) {
          textChunks.push(line);
          request.onEvent?.({ type: 'text', message: line });
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          textChunks.push(line);
          request.onEvent?.({ type: 'text', message: line });
          return;
        }

        const obj = asJsonObject(parsed);
        if (!obj) {
          textChunks.push(line);
          request.onEvent?.({ type: 'text', message: line });
          return;
        }

        let recognized = false;

        const nextSessionId = extractSessionId(obj);
        if (nextSessionId) {
          const isNewSession = nextSessionId !== sessionId;
          sessionId = nextSessionId;
          recognized = true;
          if (isNewSession) {
            request.onEvent?.({
              type: 'session',
              message: `Session attached: ${nextSessionId}`,
              sessionId: nextSessionId,
              raw: obj,
            });
          }
        }

        const stepUsage = extractUsage(obj);
        if (stepUsage) {
          usage = addTokenUsage(usage, stepUsage);
          recognized = true;
          request.onEvent?.({
            type: 'status',
            message: `usage +${stepUsage.totalTokens} tokens`,
            usage: stepUsage,
            raw: obj,
          });
        }

        const text = extractText(obj);
        if (text !== undefined) {
          textChunks.push(text);
          recognized = true;
          request.onEvent?.({ type: 'text', message: text, raw: obj });
        }

        if (!recognized) {
          request.onEvent?.({ type: 'status', message: line, raw: obj });
        }
      });

      const stderrSplitter = createLineSplitter((line) => {
        stderrLines.push(line);
        request.onEvent?.({ type: 'stderr', message: line });
      });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => stdoutSplitter.push(chunk));
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => stderrSplitter.push(chunk));

      child.on('error', (error: Error) => {
        finish(buildResult(1, `Failed to spawn ${this.config.command}: ${error.message}`));
      });

      child.on('close', (code) => {
        stdoutSplitter.flush();
        stderrSplitter.flush();
        const exitCode = aborted ? 130 : (code ?? 1);
        finish(buildResult(exitCode));
      });

      if (request.signal) {
        request.signal.addEventListener('abort', onAbort, { once: true });
      }

      const stdin = child.stdin;
      if (stdin) {
        // A CLI that exits before reading stdin must not crash the adapter with EPIPE.
        stdin.on('error', () => undefined);
        try {
          if (this.config.promptMode === 'stdin') {
            stdin.end(request.prompt, 'utf8');
          } else {
            stdin.end();
          }
        } catch {
          // Spawn failures are reported through the child 'error'/'close' events.
        }
      }
    });
  }

  private buildArgs(request: WorkerRunRequest): string[] {
    const template =
      request.sessionId && this.config.resumeArgsTemplate
        ? this.config.resumeArgsTemplate
        : this.config.argsTemplate;

    const sessionId = request.sessionId ?? '';
    const hadPromptPlaceholder = template.some((arg) => arg.includes('{{prompt}}'));

    const args = template.map((arg) =>
      arg.replace(PLACEHOLDER_PATTERN, (match) => {
        switch (match) {
          case '{{prompt}}':
            return request.prompt;
          case '{{cwd}}':
            return request.cwd;
          case '{{sessionId}}':
            return sessionId;
          default:
            return match;
        }
      }),
    );

    if (this.config.promptMode === 'arg' && !hadPromptPlaceholder) {
      args.push(request.prompt);
    }

    return args;
  }
}
