import assert from 'node:assert/strict';
import test from 'node:test';
import type { CustomWorkerConfig } from '@agent-fleet/shared';
import { runVerificationCommands } from '../src/verifier.js';
import { CustomCliWorkerAdapter } from '../src/workers/custom-worker.js';
import type { WorkerStreamEvent } from '../src/workers/types.js';

const cwd = process.cwd();

function createNodeAdapter(
  id: string,
  argsTemplate: string[],
  extra: Partial<Pick<CustomWorkerConfig, 'promptMode' | 'jsonMode' | 'resumeArgsTemplate'>> = {},
): CustomCliWorkerAdapter {
  const config: CustomWorkerConfig = {
    id,
    name: id,
    kind: 'custom',
    command: 'node',
    argsTemplate,
    promptMode: extra.promptMode ?? 'arg',
  };
  if (extra.jsonMode !== undefined) config.jsonMode = extra.jsonMode;
  if (extra.resumeArgsTemplate !== undefined) {
    config.resumeArgsTemplate = extra.resumeArgsTemplate;
  }
  return new CustomCliWorkerAdapter(config);
}

test('runVerificationCommands records real success/failure results and keeps going', async () => {
  const observed: number[] = [];

  const result = await runVerificationCommands(
    cwd,
    [
      'node -e "console.log(\'ok\')"',
      'node -e "process.exit(2)"',
      'node -e "console.log(\'after-failure\')"',
    ],
    {
      timeoutMs: 30_000,
      onCommandResult: (commandResult) => observed.push(commandResult.exitCode),
    },
  );

  assert.equal(result.allPassed, false);
  assert.equal(result.results.length, 3);
  assert.deepEqual(observed, [0, 2, 0]);

  const [ok, failed, after] = result.results;
  assert.equal(ok.passed, true);
  assert.equal(ok.exitCode, 0);
  assert.match(ok.stdout, /ok/);
  assert.equal(typeof ok.durationMs, 'number');

  assert.equal(failed.passed, false);
  assert.equal(failed.exitCode, 2);

  assert.equal(after.passed, true);
  assert.match(after.stdout, /after-failure/);
});

test('runVerificationCommands returns allPassed true when every command succeeds', async () => {
  const result = await runVerificationCommands(
    cwd,
    ['node -e "console.log(\'first\')"', 'node -e "console.log(\'second\')"'],
    { timeoutMs: 30_000 },
  );

  assert.equal(result.allPassed, true);
  assert.equal(result.results.length, 2);
  assert.ok(result.results.every((commandResult) => commandResult.passed));
});

test('CustomCliWorkerAdapter.checkAvailability finds node on PATH', async () => {
  const adapter = createNodeAdapter('node-availability', ['-e', 'console.log("ok")']);
  const info = await adapter.checkAvailability();

  assert.equal(info.id, 'node-availability');
  assert.equal(info.kind, 'custom');
  assert.equal(info.available, true);
  assert.ok(info.binaryPath);
  assert.equal(info.customConfig?.command, 'node');
});

test('CustomCliWorkerAdapter writes stdin prompts as UTF-8 and streams text', async () => {
  const adapter = createNodeAdapter(
    'node-stdin',
    ['-e', 'process.stdin.pipe(process.stdout)'],
    { promptMode: 'stdin' },
  );

  const events: WorkerStreamEvent[] = [];
  const prompt = 'stdin 模式：大肥鱼和猫猫 🐟';
  const result = await adapter.run({
    cwd,
    prompt,
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.success, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.error, undefined);
  assert.equal(result.finalText, prompt);
  assert.ok(events.some((event) => event.type === 'text' && event.message === prompt));
});

test('CustomCliWorkerAdapter substitutes {{prompt}} in arg mode and streams final text', async () => {
  const adapter = createNodeAdapter('node-arg', [
    '-e',
    'console.log(`arg:${process.argv[1]}`)',
    '{{prompt}}',
  ]);

  const events: WorkerStreamEvent[] = [];
  const prompt = 'hello arg mode 猫猫';
  const result = await adapter.run({
    cwd,
    prompt,
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.success, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.finalText, `arg:${prompt}`);
  assert.ok(events.some((event) => event.type === 'text' && event.message === `arg:${prompt}`));
});

test('CustomCliWorkerAdapter uses resumeArgsTemplate and all placeholders with a session', async () => {
  const adapter = createNodeAdapter(
    'node-resume',
    ['-e', 'console.log("fresh:" + process.argv[1])', '{{prompt}}'],
    {
      resumeArgsTemplate: [
        '-e',
        'console.log(process.argv[1])',
        '{{sessionId}}|{{cwd}}|{{prompt}}',
      ],
    },
  );

  const events: WorkerStreamEvent[] = [];
  const result = await adapter.run({
    cwd,
    prompt: 'continue 猫猫',
    sessionId: 'sess-42',
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.success, true);
  assert.equal(result.sessionId, 'sess-42');
  assert.equal(result.finalText, `sess-42|${cwd}|continue 猫猫`);
  assert.ok(
    events.some((event) => event.type === 'text' && event.message === result.finalText),
  );
});

test('CustomCliWorkerAdapter parses JSON mode session, text and usage', async () => {
  const script =
    'console.log(JSON.stringify({sessionId:"sess-json",text:"json:"+process.argv[1],usage:{inputTokens:3,outputTokens:4,totalTokens:7}}))';
  const adapter = createNodeAdapter('node-json', ['-e', script, '{{prompt}}'], {
    jsonMode: true,
  });

  const events: WorkerStreamEvent[] = [];
  const result = await adapter.run({
    cwd,
    prompt: 'hello-json',
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.success, true);
  assert.equal(result.sessionId, 'sess-json');
  assert.equal(result.finalText, 'json:hello-json');
  assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 4, totalTokens: 7 });
  assert.ok(
    events.some((event) => event.type === 'session' && event.sessionId === 'sess-json'),
  );
  assert.ok(events.some((event) => event.type === 'text' && event.message === 'json:hello-json'));
});
