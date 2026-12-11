import { spawn } from 'node:child_process';
import {
  addTokenUsage,
  emptyTokenUsage,
  type BrainConfig,
  type TokenUsage,
} from '@agent-fleet/shared';

export interface CliBrainResult {
  text: string;
  usage: TokenUsage;
}

type JsonRecord = Record<string, unknown>;

interface CliProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const MAX_CAPTURE_CHARS = 8_000_000;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergePrompt(system: string, user: string): string {
  const sections = [system.trim(), user.trim()].filter((section) => section.length > 0);
  return `${sections.join('\n\n')}\n`;
}

function appendCapped(current: string, chunk: string): string {
  if (current.length >= MAX_CAPTURE_CHARS) return current;
  return current + chunk.slice(0, MAX_CAPTURE_CHARS - current.length);
}

function readCount(record: JsonRecord, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (value === undefined || value === null || value === '') continue;
    const numberValue = Number(value);
    if (Number.isFinite(numberValue)) {
      return Math.max(0, Math.trunc(numberValue));
    }
  }
  return undefined;
}

function normalizeUsage(raw: unknown): TokenUsage {
  if (!isRecord(raw)) return emptyTokenUsage();
  const inputTokens =
    readCount(raw, ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens']) ?? 0;
  const outputTokens =
    readCount(raw, [
      'outputTokens',
      'output_tokens',
      'completionTokens',
      'completion_tokens',
      'candidatesTokenCount',
    ]) ?? 0;
  const totalTokens =
    readCount(raw, ['totalTokens', 'total_tokens', 'totalTokenCount', 'total']) ??
    inputTokens + outputTokens;
  return { inputTokens, outputTokens, totalTokens };
}

function stderrSummary(stderr: string): string {
  const trimmed = stderr.trim();
  if (!trimmed) return '';
  return `\nstderr:\n${trimmed.slice(-4000)}`;
}

/**
 * Spawn a CLI process, write the prompt to stdin as UTF-8, and collect stdout.
 * On Windows a shell is used so `.cmd` shims such as `dsh.cmd` resolve.
 */
function runCliProcess(
  command: string,
  args: string[],
  cwd: string,
  prompt: string,
  label: string,
): Promise<CliProcessResult> {
  return new Promise<CliProcessResult>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result: CliProcessResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd,
        shell: process.platform === 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          FORCE_COLOR: '0',
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(new Error(`启动 ${label} 命令「${command}」失败：${message}`));
      return;
    }

    child.once('error', (error) => {
      fail(new Error(`启动 ${label} 命令「${command}」失败：${error.message}`));
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout = appendCapped(stdout, chunk);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = appendCapped(stderr, chunk);
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      const exitCode = code ?? 1;
      if (exitCode !== 0) {
        const reason = signal ? `（signal: ${signal}）` : '';
        fail(
          new Error(
            `${label} 执行失败，退出码 ${exitCode}${reason}。${stderrSummary(stderr)}`,
          ),
        );
        return;
      }
      finish({ stdout, stderr, exitCode });
    });

    if (child.stdin) {
      // Ignore EPIPE: the child may exit before consuming the whole prompt.
      child.stdin.on('error', () => undefined);
      try {
        child.stdin.write(prompt, 'utf8');
        child.stdin.end();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        fail(new Error(`向 ${label} 写入 prompt 失败：${message}`));
      }
    } else {
      fail(new Error(`无法向 ${label} 的 stdin 写入 prompt。`));
    }
  });
}

interface DshParseResult {
  text: string;
  usage: TokenUsage;
}

function parseDshNdjson(stdout: string): DshParseResult {
  let finalText = '';
  const textChunks: string[] = [];
  let usage = emptyTokenUsage();

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let event: unknown;
    try {
      event = JSON.parse(trimmed) as unknown;
    } catch {
      // stdout may contain non-JSON diagnostics; ignore them.
      continue;
    }
    if (!isRecord(event)) continue;

    const type = typeof event.type === 'string' ? event.type : '';

    if (type === 'final' && typeof event.text === 'string') {
      finalText = event.text;
      continue;
    }
    if (type === 'text' && typeof event.text === 'string') {
      textChunks.push(event.text);
      continue;
    }
    if (type === 'status' && isRecord(event.usage)) {
      usage = addTokenUsage(usage, normalizeUsage(event.usage));
    } else if (typeof event.final === 'string') {
      finalText = event.final;
    }
  }

  return {
    text: (finalText || textChunks.join('\n')).trim(),
    usage,
  };
}

async function runDsh(
  brain: BrainConfig,
  cwd: string,
  prompt: string,
): Promise<CliBrainResult> {
  const command = brain.cliCommand?.trim() || 'dsh';
  const args = ['--profile', 'headless', '--json'];
  if (brain.cliArgs && brain.cliArgs.length > 0) args.push(...brain.cliArgs);
  args.push('-');

  const result = await runCliProcess(command, args, cwd, prompt, 'dsh');
  const parsed = parseDshNdjson(result.stdout);

  if (!parsed.text) {
    throw new Error(
      `dsh 未返回任何文本内容（NDJSON 中没有 final/text 事件）。${stderrSummary(result.stderr)}`,
    );
  }

  return { text: parsed.text, usage: parsed.usage };
}

async function runCodex(
  brain: BrainConfig,
  cwd: string,
  prompt: string,
): Promise<CliBrainResult> {
  const command = brain.cliCommand?.trim() || 'codex';
  const args = ['exec', '-C', cwd, '--sandbox', 'read-only', '--ephemeral'];
  if (brain.cliArgs && brain.cliArgs.length > 0) args.push(...brain.cliArgs);
  args.push('-');

  const result = await runCliProcess(command, args, cwd, prompt, 'codex');
  const text = result.stdout.trim();

  if (!text) {
    throw new Error(`codex 未返回任何文本内容（stdout 为空）。${stderrSummary(result.stderr)}`);
  }

  // `codex exec` (without --json) only provides the final text, so there is no
  // reliable token usage to report here.
  return { text, usage: emptyTokenUsage() };
}

/**
 * Call a local CLI brain. The merged system + user prompt is written to stdin
 * as UTF-8; stdout is parsed according to the selected provider.
 */
export async function callCliBrain(
  brain: BrainConfig,
  cwd: string,
  system: string,
  user: string,
): Promise<CliBrainResult> {
  const prompt = mergePrompt(system, user);

  switch (brain.provider) {
    case 'cli-dsh':
      return runDsh(brain, cwd, prompt);
    case 'cli-codex':
      return runCodex(brain, cwd, prompt);
    default:
      throw new Error(
        `callCliBrain 不支持的大脑 Provider：「${brain.provider}」。HTTP Provider 请使用 callHttpBrain。`,
      );
  }
}
