import { addTokenUsage, emptyTokenUsage, type WorkerInfo } from '@agent-fleet/shared';
import {
  createLineSplitter,
  findBinaryOnPath,
  killProcessTree,
  spawnCliProcess,
} from './process-utils.js';
import type { WorkerAdapter, WorkerRunRequest, WorkerRunResult } from './types.js';

export class DshWorkerAdapter implements WorkerAdapter {
  readonly id = 'dsh';
  readonly name = 'DeepSeek Harness (大肥鱼)';
  readonly kind = 'dsh' as const;
  readonly description =
    '本机 DeepSeek Harness Headless 工人，支持 NDJSON 实时流、Session 续聊与 dsh-guardrail 护栏。';

  async checkAvailability(): Promise<WorkerInfo> {
    const binaryPath = await findBinaryOnPath('dsh');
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
    const args = ['--profile', 'headless', '--json'];
    if (request.sessionId) {
      args.push('--session-id', request.sessionId);
    }
    args.push('-');

    return new Promise<WorkerRunResult>((resolve) => {
      const child = spawnCliProcess('dsh', args, request.cwd);
      let sessionId = request.sessionId;
      let finalText = '';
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
          if (type === 'session' && typeof obj.sessionId === 'string') {
            sessionId = obj.sessionId;
            request.onEvent?.({
              type: 'session',
              message: `Session attached: ${sessionId}`,
              sessionId,
              raw: obj,
            });
            return;
          }
          if (type === 'thinking' && typeof obj.text === 'string' && obj.text.trim()) {
            request.onEvent?.({
              type: 'thinking',
              message: obj.text,
              raw: obj,
            });
            return;
          }
          if (type === 'text' && typeof obj.text === 'string') {
            textChunks.push(obj.text);
            request.onEvent?.({
              type: 'text',
              message: obj.text,
              raw: obj,
            });
            return;
          }
          if (type === 'final' && typeof obj.text === 'string') {
            finalText = obj.text;
            return;
          }
          if (type === 'status') {
            const u = obj.usage as Record<string, unknown> | undefined;
            if (u) {
              const stepUsage = {
                inputTokens: Number(u.inputTokens ?? 0),
                outputTokens: Number(u.outputTokens ?? 0),
                totalTokens: Number(u.totalTokens ?? 0),
              };
              usage = addTokenUsage(usage, stepUsage);
              request.onEvent?.({
                type: 'status',
                message: `step ${String(obj.step ?? '')} (${stepUsage.totalTokens} tokens)`,
                usage: stepUsage,
                raw: obj,
              });
            }
            return;
          }
          if (type.includes('tool')) {
            const label = String(obj.name ?? obj.tool ?? type);
            request.onEvent?.({
              type: 'tool',
              message: `[${type}] ${label}`,
              raw: obj,
            });
            return;
          }
          request.onEvent?.({
            type: 'status',
            message: line.slice(0, 400),
            raw: obj,
          });
        } catch {
          // Non-JSON line on stdout
          if (!line.startsWith('dsh:')) {
            textChunks.push(line);
            request.onEvent?.({ type: 'text', message: line });
          }
        }
      });

      const stderrSplitter = createLineSplitter((line) => {
        if (line.includes('http_proxy is not a valid URL') || line.includes('https_proxy is not a valid URL')) {
          return;
        }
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
          finalText: finalText || textChunks.join('\n'),
          sessionId,
          usage,
          error: `Failed to spawn dsh: ${err.message}`,
        });
      });

      child.on('close', (code) => {
        request.signal?.removeEventListener('abort', onAbort);
        stdoutSplitter.flush();
        stderrSplitter.flush();
        const exitCode = code ?? 1;
        const output = finalText || textChunks.join('\n').trim();
        resolve({
          success: !aborted && exitCode === 0,
          exitCode,
          finalText: output,
          sessionId,
          usage,
          error: aborted
            ? 'Cancelled by user'
            : exitCode !== 0
              ? stderrLines.join('\n') || `dsh exited with code ${exitCode}`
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
