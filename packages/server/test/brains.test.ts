import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TaskRecord, VerificationCommandResult } from '@agent-fleet/shared';
import {
  normalizeGeminiModelId,
  normalizeProxyUrl,
  resolveProxyForUrl,
} from '../src/brains/http-brain.js';
import {
  buildPlanPrompt,
  buildReviewPrompt,
  extractJsonObject,
  MAX_REVIEW_DIFF_CHARS,
  parsePlanOutput,
  parseReviewResult,
} from '../src/brains/prompts.js';
import type { PlanGoalRequest, ReviewTaskRequest } from '../src/brains/types.js';

function makePlanRequest(overrides: Partial<PlanGoalRequest> = {}): PlanGoalRequest {
  return {
    brain: {
      id: 'test-brain',
      name: 'Test Brain',
      provider: 'cli-dsh',
      model: 'dsh-headless',
    },
    goal: '实现用户登录与注册',
    projectName: 'Agent Fleet Demo',
    rootPath: 'C:/repo/agent-fleet-demo',
    repoOverview: 'TypeScript + Node 22 + pnpm workspace',
    defaultVerifyCommands: ['pnpm typecheck', 'pnpm test'],
    availableWorkers: [
      {
        id: 'dsh',
        name: 'DeepSeek Harness',
        kind: 'dsh',
        description: '默认本机工人',
        available: true,
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        kind: 'codex',
        description: '深度重构工人',
        available: false,
      },
    ],
    defaultWorkerId: 'dsh',
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-1',
    runId: 'run-1',
    key: 'login-api',
    title: '实现登录接口',
    description: '新增 POST /api/login 并补充测试',
    workerId: 'dsh',
    dependsOn: [],
    verifyCommands: ['pnpm typecheck'],
    status: 'reviewing',
    attemptCount: 1,
    maxRetries: 2,
    lastVerifyResults: [],
    merged: false,
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeVerifyResult(
  overrides: Partial<VerificationCommandResult> = {},
): VerificationCommandResult {
  return {
    command: 'pnpm typecheck',
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
    durationMs: 1200,
    passed: true,
    ...overrides,
  };
}

function makeReviewRequest(overrides: Partial<ReviewTaskRequest> = {}): ReviewTaskRequest {
  return {
    brain: {
      id: 'test-brain',
      name: 'Test Brain',
      provider: 'cli-dsh',
      model: 'dsh-headless',
    },
    goal: '实现用户登录与注册',
    task: makeTask(),
    cwd: 'C:/repo/agent-fleet-demo',
    workerOutput: '已新增 login 路由与测试。',
    gitStat: '1 file changed, 20 insertions(+)',
    gitDiff: 'diff --git a/src/login.ts b/src/login.ts\n+export const login = true;',
    verifyResults: [makeVerifyResult()],
    ...overrides,
  };
}

describe('extractJsonObject', () => {
  it('parses a plain JSON object', () => {
    const parsed = extractJsonObject<{ ok: boolean; nested: { count: number } }>(
      '{"ok":true,"nested":{"count":3}}',
    );
    assert.deepEqual(parsed, { ok: true, nested: { count: 3 } });
  });

  it('parses a fenced ```json block surrounded by prose', () => {
    const raw = [
      '好的，下面是计划：',
      '```json',
      '{"summary":"plan","subtasks":[{"key":"api"}]}',
      '```',
      '请查收。',
    ].join('\n');

    const parsed = extractJsonObject<{ summary: string; subtasks: Array<{ key: string }> }>(
      raw,
    );
    assert.equal(parsed.summary, 'plan');
    assert.equal(parsed.subtasks[0]?.key, 'api');
  });

  it('parses an object embedded in explanatory text', () => {
    const raw = '模型回答如下：{"approved":true,"note":"字符串里有 } 和 { 也不影响"} 以上。';
    const parsed = extractJsonObject<{ approved: boolean; note: string }>(raw);
    assert.equal(parsed.approved, true);
    assert.match(parsed.note, /字符串里有/);
  });

  it('skips invalid brace fragments and finds the first valid object', () => {
    const raw = '先看这个 {not: valid json}，真正结果是 {"answer":42}。';
    const parsed = extractJsonObject<{ answer: number }>(raw);
    assert.equal(parsed.answer, 42);
  });

  it('throws a clear error for empty, non-JSON, or non-object input', () => {
    assert.throws(() => extractJsonObject(''), /无法从模型输出中提取/);
    assert.throws(() => extractJsonObject('这不是 JSON，也没有花括号。'), /无法从模型输出中提取/);
    assert.throws(() => extractJsonObject('{"broken": }'), /无法从模型输出中提取/);
    assert.throws(() => extractJsonObject('[{"a":1}]'), /顶层内容不是对象/);
  });
});

describe('parsePlanOutput', () => {
  it('normalizes a valid plan and applies the fallback worker', () => {
    const raw = JSON.stringify({
      summary: '  拆分登录与 UI  ',
      subtasks: [
        {
          key: 'login-api',
          title: '登录接口',
          description: '实现 POST /api/login',
          workerId: 'codex',
          dependsOn: [],
          verifyCommands: ['pnpm typecheck'],
        },
        {
          key: 'login-ui',
          title: '登录页面',
          description: '实现登录表单',
          workerId: '',
          dependsOn: ['login-api'],
          verifyCommands: [],
        },
      ],
    });

    const plan = parsePlanOutput(raw, 'dsh');

    assert.equal(plan.summary, '拆分登录与 UI');
    assert.equal(plan.subtasks.length, 2);
    assert.equal(plan.subtasks[0]?.workerId, 'codex');
    assert.equal(plan.subtasks[1]?.workerId, 'dsh');
    assert.deepEqual(plan.subtasks[1]?.dependsOn, ['login-api']);
  });

  it('fills missing key/title/description and trims dependency arrays', () => {
    const raw = JSON.stringify({
      summary: 'fallback',
      subtasks: [
        {
          dependsOn: ['api', ' api ', 3, null],
          verifyCommands: ['pnpm test', 'pnpm test'],
        },
      ],
    });

    const plan = parsePlanOutput(raw, 'dsh');

    assert.equal(plan.subtasks[0]?.key, 'T1');
    assert.equal(plan.subtasks[0]?.title, 'Subtask 1');
    assert.equal(plan.subtasks[0]?.description, '');
    assert.deepEqual(plan.subtasks[0]?.dependsOn, ['api', '3']);
    assert.deepEqual(plan.subtasks[0]?.verifyCommands, ['pnpm test']);
  });

  it('throws when subtasks is missing, empty, or not an object array', () => {
    assert.throws(() => parsePlanOutput('{"summary":"x"}', 'dsh'), /subtasks/);
    assert.throws(() => parsePlanOutput('{"summary":"x","subtasks":[]}', 'dsh'), /subtasks/);
    assert.throws(
      () => parsePlanOutput('{"summary":"x","subtasks":[null]}', 'dsh'),
      /第 1 个子任务/,
    );
  });
});

describe('parseReviewResult', () => {
  it('normalizes review fields and issues', () => {
    const raw = JSON.stringify({
      approved: true,
      summary: ' 可以合并 ',
      feedback: ' 补充一个边界测试 ',
      issues: [
        { severity: 'critical', file: ' src/login.ts ', message: ' 缺少空密码校验 ' },
        { severity: 'unexpected', message: ' 建议补充日志 ' },
        { severity: 'info' },
      ],
    });

    const review = parseReviewResult(raw);

    assert.equal(review.approved, true);
    assert.equal(review.summary, '可以合并');
    assert.equal(review.feedback, '补充一个边界测试');
    assert.equal(review.issues.length, 2);
    assert.deepEqual(review.issues[0], {
      severity: 'critical',
      file: 'src/login.ts',
      message: '缺少空密码校验',
    });
    assert.deepEqual(review.issues[1], { severity: 'info', message: '建议补充日志' });
  });

  it('defaults missing fields safely', () => {
    const review = parseReviewResult('{"summary":"无问题","feedback":"ok"}');
    assert.equal(review.approved, false);
    assert.deepEqual(review.issues, []);

    const accepted = parseReviewResult('{"approved":"true","summary":"ok"}');
    assert.equal(accepted.approved, true);
  });

  it('throws for invalid JSON', () => {
    assert.throws(() => parseReviewResult('not json at all'), /无法从模型输出中提取/);
  });
});

describe('buildPlanPrompt', () => {
  it('includes the goal, workers, verify commands, and strict JSON rules', () => {
    const { system, user } = buildPlanPrompt(makePlanRequest());

    assert.match(system, /只输出一个严格合法的 JSON 对象/);
    assert.match(system, /DAG/);
    assert.match(system, /禁止自依赖、重复 key 和任何循环依赖/);
    assert.match(system, /dependsOn/);
    assert.match(system, /available=true/);

    assert.match(user, /实现用户登录与注册/);
    assert.match(user, /Agent Fleet Demo/);
    assert.match(user, /dsh/);
    assert.match(user, /codex/);
    assert.match(user, /pnpm typecheck/);
    assert.match(user, /默认工人 ID：dsh/);
  });

  it('handles a project without workers or verify commands', () => {
    const { user } = buildPlanPrompt(
      makePlanRequest({ availableWorkers: [], defaultVerifyCommands: [] }),
    );
    assert.match(user, /没有已注册的工人/);
    assert.match(user, /未配置默认验证命令/);
  });
});

describe('buildReviewPrompt', () => {
  it('includes verification output, git data, and the failure rule', () => {
    const { system, user } = buildReviewPrompt(
      makeReviewRequest({
        verifyResults: [
          makeVerifyResult({ passed: false, exitCode: 1, stderr: 'Type error' }),
        ],
      }),
    );

    assert.match(system, /approved 必须为 false/);
    assert.match(system, /critical/);
    assert.match(user, /实现用户登录与注册/);
    assert.match(user, /已新增 login 路由与测试/);
    assert.match(user, /1 file changed, 20 insertions/);
    assert.match(user, /\[FAIL\]/);
    assert.match(user, /Type error/);
    assert.match(user, /存在失败的验证命令，approved 必须为 false/);
  });

  it('truncates an overlong git diff to the 24000 character budget', () => {
    const diff =
      'DIFF_START\n' +
      'x'.repeat(MAX_REVIEW_DIFF_CHARS + 5000) +
      '\nDIFF_TAIL_SENTINEL';

    const { user } = buildReviewPrompt(makeReviewRequest({ gitDiff: diff }));

    assert.match(user, /DIFF_START/);
    assert.doesNotMatch(user, /DIFF_TAIL_SENTINEL/);
    assert.match(user, /git diff 已截断/);
  });

  it('reports that all verifications passed when none failed', () => {
    const { user } = buildReviewPrompt(
      makeReviewRequest({ verifyResults: [makeVerifyResult()] }),
    );
    assert.match(user, /\[PASS\]/);
    assert.match(user, /所有已执行的验证命令均已通过/);
  });
});

describe('http-brain proxy and Gemini model helpers', () => {
  it('normalizeProxyUrl prepends http:// when scheme is omitted and rejects invalid values', () => {
    assert.equal(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890/');
    assert.equal(normalizeProxyUrl('https://proxy.local:8443'), 'https://proxy.local:8443/');
    assert.equal(normalizeProxyUrl('   '), undefined);
    assert.equal(normalizeProxyUrl('socks5://127.0.0.1:7890'), undefined);
  });

  it('resolveProxyForUrl respects HTTPS_PROXY/HTTP_PROXY and bypasses localhost/NO_PROXY', () => {
    const env = {
      HTTP_PROXY: '127.0.0.1:7890',
      HTTPS_PROXY: '127.0.0.1:7890',
      NO_PROXY: 'internal.local,*.corp.test',
    };
    assert.equal(
      resolveProxyForUrl('https://generativelanguage.googleapis.com/v1beta/models', env),
      'http://127.0.0.1:7890/',
    );
    assert.equal(resolveProxyForUrl('http://127.0.0.1:4318/api/health', env), undefined);
    assert.equal(resolveProxyForUrl('https://api.corp.test/v1', env), undefined);
  });

  it('normalizeGeminiModelId normalizes display names and strips models/ prefix', () => {
    assert.equal(normalizeGeminiModelId('gemini 4 Neon'), 'gemini-4-neon');
    assert.equal(normalizeGeminiModelId('models/Gemini 2.5 Pro'), 'gemini-2.5-pro');
    assert.equal(normalizeGeminiModelId('  gemini-3.5-flash  '), 'gemini-3.5-flash');
  });
});
