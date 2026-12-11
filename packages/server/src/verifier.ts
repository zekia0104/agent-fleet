import { spawn, type ChildProcess } from 'node:child_process';
import type { VerificationCommandResult } from '@agent-fleet/shared';
import { killProcessTree } from './workers/process-utils.js';

/** Maximum number of bytes captured from each of stdout/stderr per command. */
const MAX_CAPTURED_BYTES = 32 * 1024;
const TRUNCATION_MARKER = '\n...[output truncated]';
const DEFAULT_TIMEOUT_MS = 120_000;
/** After killing a timed-out/aborted process, wait this long for close before settling. */
const TERMINATION_GRACE_MS = 2_000;

export interface RunVerificationOptions {
  /** Per-command timeout. Defaults to 120_000ms. */
  timeoutMs?: number;
  /** Cancels the currently running command and skips the remaining ones. */
  signal?: AbortSignal;
  /** Invoked as soon as each command finishes (or is cancelled/timed out). */
  onCommandResult?: (res: VerificationCommandResult) => void;
}

export interface RunVerificationResult {
  allPassed: boolean;
  results: VerificationCommandResult[];
}

interface OutputCollector {
  push(chunk: Buffer): void;
  text(): string;
}

function createOutputCollector(limitBytes: number): OutputCollector {
  const chunks: Buffer[] = [];
  const contentLimit = Math.max(0, limitBytes - Buffer.byteLength(TRUNCATION_MARKER));
  let capturedBytes = 0;
  let truncated = false;

  return {
    push(chunk: Buffer): void {
      if (chunk.length === 0) return;
      const remaining = contentLimit - capturedBytes;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      // Copy the slice so a single huge chunk does not keep its whole buffer alive.
      const accepted = chunk.length > remaining ? Buffer.from(chunk.subarray(0, remaining)) : chunk;
      chunks.push(accepted);
      capturedBytes += accepted.length;
      if (accepted.length < chunk.length) truncated = true;
    },
    text(): string {
      const value = Buffer.concat(chunks).toString('utf8');
      return truncated ? `${value}${TRUNCATION_MARKER}` : value;
    },
  };
}

function executeCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<VerificationCommandResult> {
  return new Promise<VerificationCommandResult>((resolve) => {
    const startedAt = Date.now();
    const stdout = createOutputCollector(MAX_CAPTURED_BYTES);
    const stderr = createOutputCollector(MAX_CAPTURED_BYTES);

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killGraceTimer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killGraceTimer) {
        clearTimeout(killGraceTimer);
        killGraceTimer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const settle = (exitCode: number, errorNote?: string): void => {
      if (settled) return;
      settled = true;
      cleanup();

      const capturedStderr = stderr.text();
      const finalStderr = errorNote
        ? [capturedStderr.trim(), errorNote].filter(Boolean).join('\n')
        : capturedStderr;

      resolve({
        command,
        exitCode,
        stdout: stdout.text(),
        stderr: finalStderr,
        durationMs: Date.now() - startedAt,
        passed: exitCode === 0 && errorNote === undefined,
      });
    };

    let child: ChildProcess;
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, FORCE_COLOR: '0' },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      resolve({
        command,
        exitCode: 1,
        stdout: '',
        stderr: `Failed to start command: ${message}`,
        durationMs: Date.now() - startedAt,
        passed: false,
      });
      return;
    }

    const terminate = (reason: 'timeout' | 'abort'): void => {
      if (settled || timedOut || aborted) return;
      if (reason === 'timeout') {
        timedOut = true;
      } else {
        aborted = true;
      }

      killProcessTree(child);

      // taskkill/SIGTERM normally triggers `close` promptly, but never hang forever.
      if (!killGraceTimer) {
        killGraceTimer = setTimeout(() => {
          settle(
            reason === 'timeout' ? 124 : 130,
            reason === 'timeout'
              ? `Command timed out after ${timeoutMs}ms`
              : 'Command aborted',
          );
        }, TERMINATION_GRACE_MS);
      }
    };

    const onAbort = (): void => terminate('abort');

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

    child.on('error', (error: Error) => {
      settle(1, `Failed to start command: ${error.message}`);
    });

    child.on('close', (code) => {
      if (aborted) {
        settle(130, 'Command aborted');
        return;
      }
      if (timedOut) {
        settle(124, `Command timed out after ${timeoutMs}ms`);
        return;
      }
      settle(code ?? 1);
    });

    timeoutTimer = setTimeout(() => terminate('timeout'), timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}

/**
 * Runs shell verification commands sequentially in `cwd`.
 *
 * Every configured command is executed even when an earlier one fails, so a
 * single verification pass surfaces all failures at once. The only exception is
 * an AbortSignal: the current command is killed and the remaining ones are skipped.
 */
export async function runVerificationCommands(
  cwd: string,
  commands: string[],
  options: RunVerificationOptions = {},
): Promise<RunVerificationResult> {
  const requestedTimeout = options.timeoutMs;
  const timeoutMs =
    requestedTimeout !== undefined && Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(requestedTimeout, 2_147_483_647)
      : DEFAULT_TIMEOUT_MS;

  const results: VerificationCommandResult[] = [];
  let allPassed = !(options.signal?.aborted ?? false);

  for (const command of commands) {
    if (options.signal?.aborted) {
      allPassed = false;
      break;
    }

    const result = await executeCommand(cwd, command, timeoutMs, options.signal);
    results.push(result);
    options.onCommandResult?.(result);

    if (!result.passed) {
      allPassed = false;
    }
    if (options.signal?.aborted) {
      allPassed = false;
      break;
    }
  }

  return { allPassed, results };
}
