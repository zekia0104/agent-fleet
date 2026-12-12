import type {
  PlanOutput,
  PlannedSubtask,
  ReviewIssue,
  ReviewResult,
  VerificationCommandResult,
  WorkerInfo,
} from '@agent-fleet/shared';
import type { PlanGoalRequest, ReviewTaskRequest } from './types.js';

/** Diffs longer than this are truncated before being put into the review prompt. */
export const MAX_REVIEW_DIFF_CHARS = 24000;

const PLAN_OUTPUT_SHAPE = `{
  "summary": "一句话概述整体方案",
  "subtasks": [
    {
      "key": "短且唯一的任务键，例如 api-routes",
      "title": "任务标题",
      "description": "任务详细说明（要实现什么、涉及哪些文件、验收标准）",
      "workerId": "执行该任务的工人 ID",
      "dependsOn": ["前置任务的 key"],
      "verifyCommands": ["验证命令"]
    }
  ]
}`;

const REVIEW_OUTPUT_SHAPE = `{
  "approved": true,
  "summary": "审查结论摘要",
  "feedback": "给工人/人类的详细反馈与修改建议",
  "issues": [
    {
      "severity": "critical",
      "file": "可选，相关文件路径",
      "message": "问题描述"
    }
  ]
}`;

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatWorker(worker: WorkerInfo): string {
  const description = worker.description ? ` | 描述: ${worker.description}` : '';
  return `- id: ${worker.id} | 名称: ${worker.name} | 类型: ${worker.kind} | 可用: ${
    worker.available ? '是' : '否'
  }${description}`;
}

function formatCommandList(commands: string[]): string {
  if (commands.length === 0) {
    return '- （项目未配置默认验证命令，请按项目技术栈给出可直接执行的验证命令）';
  }
  return commands.map((command) => `- ${command}`).join('\n');
}

function truncate(value: string, maxChars: number, label: string): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n... [${label} 已截断：仅保留前 ${maxChars} 字符，原始长度 ${value.length} 字符]`;
}

function formatVerifyResults(results: VerificationCommandResult[]): string {
  if (results.length === 0) {
    return '（未执行验证命令，或项目没有配置验证命令）';
  }
  return results
    .map((result, index) => {
      const status = result.passed && result.exitCode === 0 ? 'PASS' : 'FAIL';
      const stdout = truncate(result.stdout || '', 8000, `stdout #${index + 1}`);
      const stderr = truncate(result.stderr || '', 8000, `stderr #${index + 1}`);
      return [
        `[${status}] 验证命令 #${index + 1}: ${result.command}`,
        `exitCode: ${result.exitCode} | durationMs: ${result.durationMs}`,
        `stdout:\n${stdout || '(空)'}`,
        `stderr:\n${stderr || '(空)'}`,
      ].join('\n');
    })
    .join('\n\n');
}

/**
 * Build the planner prompt. The model is instructed to answer with a single
 * strict JSON object matching {@link PlanOutput}.
 */
export function buildPlanPrompt(req: PlanGoalRequest): { system: string; user: string } {
  const workers = req.availableWorkers ?? [];
  const availableWorkers = workers.length
    ? workers.map(formatWorker).join('\n')
    : '- （当前没有已注册的工人，请使用默认工人 ID）';

  const system = `你是 agent-fleet 的规划大脑（Planner），负责把用户的开发目标拆解成可由多个本机 CLI 工人并行执行的 DAG 任务计划。

你必须只输出一个严格合法的 JSON 对象，不要输出 Markdown 代码块、解释、前后缀文字、注释或任何多余内容。JSON 必须完全符合以下结构：
${PLAN_OUTPUT_SHAPE}

规划规则（必须全部遵守）：
1. 把目标拆分为若干可独立执行、文件边界清晰的子任务；每个子任务应明确列出预期新增/修改的文件或模块，尽量避免两个可并行的子任务修改同一文件。
2. subtasks 必须组成有向无环图（DAG），禁止自依赖、重复 key 和任何循环依赖。
3. dependsOn 只能引用本计划 subtasks 中真实存在的 key；没有前置依赖时使用空数组 []。
4. 优先把没有依赖关系的任务放在同一层并行执行，减少串行链路；同时保证每个子任务的验收标准可被独立验证。
5. workerId 必须从下方 availableWorkers 列表中选择，并优先选用 available=true 的工人；如果都不合适，使用默认工人 ID。
6. key 使用简短、唯一、稳定的英文/数字/连字符（例如 api-routes、ui-shell）；不要使用中文或空格。
7. verifyCommands 必须是可直接在项目根目录执行的具体命令，优先复用项目的默认验证命令，并覆盖该子任务的验收点；没有合适命令时使用空数组 []。
8. summary 用一句话概括整体实现方案。
9. 至少输出 1 个子任务；所有字符串字段都不能为 null，数组字段必须是数组。`;

  const workerScopeNote =
    workers.length === 1
      ? `\n注意：用户已指定所有子任务只能由 "${workers[0].id}" 执行，每个 subtask 的 workerId 必须为 "${workers[0].id}"。`
      : workers.length > 1
        ? `\n注意：用户允许在以下可用工人中按专长分工分配子任务：${workers.map((w) => w.id).join(', ')}。`
        : '';

  const user = `## 项目信息
项目名称：${req.projectName || '未命名项目'}
项目根目录：${req.rootPath}

## 仓库概览
${req.repoOverview?.trim() || '（无仓库概览）'}

## 开发目标
${req.goal}

## 默认验证命令
${formatCommandList(req.defaultVerifyCommands ?? [])}

## 可用工人（请优先选用 available=true 的 workerId）
${availableWorkers}${workerScopeNote}

默认工人 ID：${req.defaultWorkerId}

请基于以上信息输出严格 JSON（不要使用 Markdown 代码块，不要输出 JSON 之外的任何文字）。`;

  return { system, user };
}

/**
 * Build the reviewer prompt. The model is instructed to answer with a single
 * strict JSON object matching {@link ReviewResult}. Long diffs are truncated.
 */
export function buildReviewPrompt(req: ReviewTaskRequest): { system: string; user: string } {
  const verifyResults = req.verifyResults ?? [];
  const hasFailedVerification = verifyResults.some(
    (result) => !result.passed || result.exitCode !== 0,
  );
  const diff = truncate(req.gitDiff ?? '', MAX_REVIEW_DIFF_CHARS, 'git diff');

  const system = `你是 agent-fleet 的代码审查大脑（Reviewer），负责审查一个子任务的实现是否满足原始目标、是否通过验证，并给出可执行的反馈。

你必须只输出一个严格合法的 JSON 对象，不要输出 Markdown 代码块、解释、前后缀文字、注释或任何多余内容。JSON 必须完全符合以下结构：
${REVIEW_OUTPUT_SHAPE}

审查规则（必须全部遵守）：
1. 只有实现确实满足任务目标、代码变更合理、且没有阻塞性问题时，approved 才能为 true。
2. 如果 verifyResults 中存在任何一条验证命令失败（passed=false 或 exitCode 非 0），approved 必须为 false，不得因为其它理由通过。
3. issues 只列出真实存在的问题；severity 只能是 "critical"、"warning" 或 "info"。
4. file 是可选字段，仅在能确定相关文件时填写；message 必须具体、可操作。
5. feedback 要说明需要工人修改什么；如果没有问题，也要简要说明审查依据。
6. 不要臆造未在 diff、workerOutput 或 verifyResults 中出现的事实。`;

  const user = `## 原始目标
${req.goal}

## 当前任务
- key: ${req.task.key}
- 标题：${req.task.title}
- 描述：${req.task.description}
- 工作目录：${req.cwd}
- 已尝试次数：${req.task.attemptCount}

## 工人输出
${req.workerOutput?.trim() || '（无工人输出）'}

## 验证命令结果
${formatVerifyResults(verifyResults)}

验证结论：${
    hasFailedVerification
      ? '存在失败的验证命令，approved 必须为 false。'
      : '所有已执行的验证命令均已通过；仍请结合 diff 严格审查。'
  }

## Git 变更统计
${req.gitStat?.trim() || '（无 git 变更统计）'}

## Git Diff（最多 ${MAX_REVIEW_DIFF_CHARS} 字符）
${diff.trim() || '（无 diff）'}

请输出严格 JSON（不要使用 Markdown 代码块，不要输出 JSON 之外的任何文字）。`;

  return { system, user };
}

function parseWholeJson(text: string): { valid: true; value: unknown } | { valid: false } {
  const trimmed = text.trim();
  if (!trimmed) return { valid: false };
  try {
    return { valid: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { valid: false };
  }
}

function jsonTypeName(value: unknown): string {
  if (Array.isArray(value)) return '数组';
  if (value === null) return 'null';
  return typeof value;
}

function tryParseJsonObject<T>(text: string): T | undefined {
  const whole = parseWholeJson(text);
  if (!whole.valid || !isRecord(whole.value)) return undefined;
  return whole.value as unknown as T;
}

/**
 * Given a string that starts with "{", return the substring through the
 * matching closing brace. String literals and escapes are respected so braces
 * inside JSON strings do not confuse the scan.
 */
function findBalancedObject(text: string, startIndex: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = startIndex; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIndex, index + 1);
      }
    }
  }

  return undefined;
}

function scanForJsonObject<T>(text: string): T | undefined {
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '{') continue;
    const candidate = findBalancedObject(text, index);
    if (!candidate) continue;
    const parsed = tryParseJsonObject<T>(candidate);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

/**
 * Extract a JSON object from model output. Supports plain JSON, fenced
 * ```json blocks, and objects surrounded by explanatory prose.
 *
 * @throws Error when no valid JSON object can be found.
 */
export function extractJsonObject<T>(raw: string): T {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('无法从模型输出中提取 JSON：内容为空。请确保模型返回一个 JSON 对象。');
  }

  const text = raw.replace(/^\uFEFF/, '');

  const whole = parseWholeJson(text);
  if (whole.valid) {
    if (isRecord(whole.value)) return whole.value as unknown as T;
    throw new Error(
      `无法从模型输出中提取 JSON 对象：顶层内容不是对象（实际为 ${jsonTypeName(whole.value)}）。`,
    );
  }

  // Markdown fenced code blocks, with or without the "json" language tag.
  const fencePattern = /```[ \t]*(?:json)?[ \t]*\r?\n?([\s\S]*?)```/gi;
  for (const match of text.matchAll(fencePattern)) {
    const content = match[1] ?? '';
    const fenced = tryParseJsonObject<T>(content);
    if (fenced !== undefined) return fenced;
    const scannedFence = scanForJsonObject<T>(content);
    if (scannedFence !== undefined) return scannedFence;
  }

  const scanned = scanForJsonObject<T>(text);
  if (scanned !== undefined) return scanned;

  const preview = text.trim().slice(0, 300).replace(/\s+/g, ' ');
  throw new Error(
    `无法从模型输出中提取合法的 JSON 对象。请确保模型只输出 JSON。原始内容片段：${preview}`,
  );
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    const normalized = String(item).trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

/**
 * Parse and normalize planner output into a {@link PlanOutput}.
 *
 * Missing optional fields receive safe defaults; structurally invalid output
 * (no subtasks / non-object subtask) throws instead of producing a broken plan.
 */
export function parsePlanOutput(raw: string, fallbackWorkerId: string): PlanOutput {
  const root = extractJsonObject<Record<string, unknown>>(raw);

  if (!Array.isArray(root.subtasks) || root.subtasks.length === 0) {
    throw new Error('计划输出无效：subtasks 必须是非空数组。');
  }

  const subtasks: PlannedSubtask[] = root.subtasks.map((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`计划输出无效：第 ${index + 1} 个子任务不是 JSON 对象。`);
    }

    const key = asTrimmedString(item.key) || `T${index + 1}`;
    const title = asTrimmedString(item.title) || `Subtask ${index + 1}`;
    const description = asTrimmedString(item.description);
    const workerId = asTrimmedString(item.workerId) || fallbackWorkerId;

    return {
      key,
      title,
      description,
      workerId,
      dependsOn: toStringArray(item.dependsOn),
      verifyCommands: toStringArray(item.verifyCommands),
    };
  });

  return {
    summary: asTrimmedString(root.summary),
    subtasks,
  };
}

function normalizeSeverity(value: unknown): ReviewIssue['severity'] {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (normalized === 'critical' || normalized === 'warning' || normalized === 'info') {
    return normalized;
  }
  return 'info';
}

function toBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === 'yes' || normalized === '1';
  }
  return false;
}

/**
 * Parse and normalize review output into a {@link ReviewResult}.
 */
export function parseReviewResult(raw: string): ReviewResult {
  const root = extractJsonObject<Record<string, unknown>>(raw);

  const issues: ReviewIssue[] = [];
  if (Array.isArray(root.issues)) {
    for (const rawIssue of root.issues) {
      if (!isRecord(rawIssue)) continue;
      const message = asTrimmedString(rawIssue.message);
      if (!message) continue;
      const issue: ReviewIssue = {
        severity: normalizeSeverity(rawIssue.severity),
        message,
      };
      const file = asTrimmedString(rawIssue.file);
      if (file) issue.file = file;
      issues.push(issue);
    }
  }

  return {
    approved: toBoolean(root.approved),
    summary: asTrimmedString(root.summary),
    feedback: asTrimmedString(root.feedback),
    issues,
  };
}
