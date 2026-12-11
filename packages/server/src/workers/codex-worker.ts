import { addTokenUsage, emptyTokenUsage, type WorkerInfo } from '@agent-fleet/shared';
import {
  createLineSplitter,
  findBinaryOnPath,
  killProcessTree,
  spawnCliProcess,
} from './process-utils.js';
import type { WorkerAdapter, WorkerRunRequest, WorkerRunResult } from './types.js';

export class CodexWorkerAdapter implements WorkerAdapter {
  readonly id = 'codex';
  readonly name = 'OpenAI Codex CLI';
  readonly kind = 'codex' as const;
  readonly description =
    '本机 Codex 非交互工人（codex exec --sandbox workspace-write --json），擅长深度重构与代码审查。';

  async checkAvailability(): Promise<WorkerInfo> {
    const binaryPath = await findBinaryOnPath('codex');
    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      description: this.description,
      available: Boolean(binaryPath),
      binaryPath,
    };
  }

  async run(request: WorkerRunRequest): Promise<WorkerRunResult> {
    const args = request.sessionId
      ? ['exec', 'resume', request.sessionId, '--json', '-']
      : ['exec', '-C', request.cwd, '--sandbox', 'workspace-write', '--json', '-'];

    return new Promise<WorkerRunResult>((resolve) => {
      const child = spawnCliProcess('codex', args, request.cwd);
      let sessionId = request.sessionId;
      const textChunks: string[] = [];
      let usage = emptyTokenUsage();
      const stderrLines: string[] = [];
      let aborted = false;

      const onAbort = () => {
        aborted = true;
        killProcessTree(child);
      };
      if (request.signal) {
        if (request.signal.aborted) {
          onAbort();
        } else {
          request.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const stdoutSplitter = createLineSplitter((line) => {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          const type = String(obj.type ?? '');

          // Capture session/thread id from codex JSONL events
          const candidateSession =
            (typeof obj.thread_id === 'string' && obj.thread_id) ||
            (typeof obj.session_id === 'string' && obj.session_id) ||
            undefined;
          if (candidateSession && !sessionId) {
            sessionId = candidateSession;
            request.onEvent?.({
              type: 'session',
              message: `Codex thread attached: ${sessionId}`,
              sessionId,
              raw: obj,
            });
          }

          if (type === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
            const u = obj.usage as Record<string, unknown>;
            const stepUsage = {
              inputTokens: Number(u.input_tokens ?? 0),
              outputTokens: Number(u.output_tokens ?? 0),
              totalTokens: Number(u.input_tokens ?? 0) + Number(u.output_tokens ?? 0),
            };
            usage = addTokenUsage(usage, stepUsage);
            request.onEvent?.({
              type: 'status',
              message: `Codex turn completed (${stepUsage.totalTokens} tokens)`,
              usage: stepUsage,
              raw: obj,
            });
            return;
          }

          const item = obj.item as Record<string, unknown> | undefined;
          if (item && typeof item === 'object') {
            const itemType = String(item.type ?? '');
            if ((itemType === 'agent_message' || itemType === 'message') && typeof item.text === 'string') {
              textChunks.push(item.text);
              request.onEvent?.({ type: 'text', message: item.text, raw: obj });
              return;
            }
            if (itemType === 'reasoning' && typeof item.text === 'string') {
              request.onEvent?.({ type: 'thinking', message: item.text, raw: obj });
              return;
            }
            if (itemType.includes('command') || itemType.includes('tool') || itemType === 'file_change') {
              const summary = String(item.command ?? item.name ?? itemType);
              request.onEvent?.({ type: 'tool', message: `[${itemType}] ${summary}`, raw: obj });
              return;
            }
          }

          if (typeof obj.message === 'string') {
            request.onEvent?.({ type: 'status', message: obj.message, raw: obj });
          }
        } catch {
          textChunks.push(line);
          request.onEvent?.({ type: 'text', message: line });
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

      child.on('error', (err) => {
        request.signal?.removeEventListener('abort', onAbort);
        resolve({
          success: false,
          exitCode: 1,
          finalText: textChunks.join('\n'),
          sessionId,
          usage,
          error: `Failed to spawn codex: ${err.message}`,
        });
      });

      child.on('close', (code) => {
        request.signal?.removeEventListener('abort', onAbort);
        stdoutSplitter.flush();
        stderrSplitter.flush();
        const exitCode = code ?? 1;
        resolve({
          success: !aborted && exitCode === 0,
          exitCode,
          finalText: textChunks.join('\n').trim(),
          sessionId,
          usage,
          error: aborted
            ? 'Cancelled by user'
            : exitCode !== 0
              ? stderrLines.join('\n') || `codex exited with code ${exitCode}`
              : undefined,
        });
      });

      if (child.stdin) {
        child.stdin.write(request.prompt, 'utf8');
        child.stdin.end();
      }
    });
  }
}
