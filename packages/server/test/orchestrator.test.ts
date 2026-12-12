import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyTokenUsage, type WorkerInfo } from '@agent-fleet/shared';
import type { BrainClient, PlanGoalRequest, ReviewTaskRequest } from '../src/brains/types.js';
import { FleetDatabase } from '../src/db.js';
import { RunEventBus } from '../src/events.js';
import { Orchestrator } from '../src/orchestrator.js';
import { WorkerRegistry, type WorkerAdapter, type WorkerRunRequest, type WorkerRunResult } from '../src/workers/index.js';

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fleet-test-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Sample Repo\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
  return dir;
}

class MockWorker implements WorkerAdapter {
  readonly id = 'dsh';
  readonly name = 'Mock DSH';
  readonly kind = 'dsh' as const;
  readonly description = 'mock';
  calls = 0;

  async checkAvailability(): Promise<WorkerInfo> {
    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      description: this.description,
      available: true,
    };
  }

  async run(req: WorkerRunRequest): Promise<WorkerRunResult> {
    this.calls += 1;
    req.onEvent?.({ type: 'session', message: 'attached', sessionId: 'sess-mock-1' });
    // First attempt writes a buggy file so verification fails; second attempt fixes it!
    const target = path.join(req.cwd, 'hello.js');
    if (this.calls === 1) {
      fs.writeFileSync(target, 'process.exit(1);\n', 'utf8');
    } else {
      fs.writeFileSync(target, 'console.log("hello-ok");\n', 'utf8');
    }
    req.onEvent?.({ type: 'text', message: `Attempt ${this.calls} wrote hello.js` });
    return {
      success: true,
      exitCode: 0,
      finalText: `Done attempt ${this.calls}`,
      sessionId: 'sess-mock-1',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    };
  }
}

class MockRegistry extends WorkerRegistry {
  constructor(private readonly mock: WorkerAdapter) {
    super();
  }
  override getAdapter(): WorkerAdapter {
    return this.mock;
  }
  override async listWorkers(): Promise<WorkerInfo[]> {
    return [await this.mock.checkAvailability()];
  }
}

class MockBrain implements BrainClient {
  async planGoal(_req: PlanGoalRequest) {
    return {
      plan: {
        summary: 'Create hello.js and verify it executes cleanly.',
        subtasks: [
          {
            key: 'T1',
            title: 'Create hello.js',
            description: 'Write hello.js that prints hello-ok.',
            workerId: 'dsh',
            dependsOn: [],
            verifyCommands: ['node hello.js'],
          },
        ],
      },
      usage: emptyTokenUsage(),
      rawText: '{}',
    };
  }

  async reviewTask(req: ReviewTaskRequest) {
    const allPassed = req.verifyResults.every((r) => r.passed);
    return {
      review: {
        approved: allPassed,
        summary: allPassed ? 'Looks good!' : 'Verification failed, please fix hello.js',
        feedback: allPassed ? '' : 'node hello.js exited non-zero',
        issues: allPassed
          ? []
          : [{ severity: 'critical' as const, file: 'hello.js', message: 'Exits with 1' }],
      },
      usage: emptyTokenUsage(),
      rawText: '{}',
    };
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for condition');
}

test('Orchestrator full lifecycle: plan -> approve -> fail verify -> auto rework -> pass -> merge', async () => {
  const repoDir = createTempGitRepo();
  const db = new FleetDatabase(':memory:');
  const events = new RunEventBus(db);
  const worker = new MockWorker();
  const orchestrator = new Orchestrator(db, events, new MockBrain(), new MockRegistry(worker));

  try {
    const project = db.createProject({
      name: 'sample',
      rootPath: repoDir,
      isGitRepo: true,
      defaultBranch: 'main',
      defaultVerifyCommands: [],
      preferredWorkerId: 'dsh',
    });

    const run = await orchestrator.startRun({
      projectId: project.id,
      goal: 'Add hello.js',
      autoApprove: false,
    });

    await waitFor(() => db.getRun(run.id)?.status === 'awaiting_approval');
    assert.equal(db.getRun(run.id)?.tasks.length, 1);

    await orchestrator.approvePlan(run.id);

    await waitFor(() => db.getRun(run.id)?.status === 'awaiting_merge');
    const readyRun = db.getRun(run.id)!;
    assert.equal(worker.calls, 2, 'Should fail once and succeed on rework');
    assert.equal(readyRun.tasks[0].attemptCount, 2);
    assert.equal(readyRun.tasks[0].workerSessionId, 'sess-mock-1');
    assert.equal(readyRun.tasks[0].lastReview?.approved, true);

    const diff = await orchestrator.getTaskDiff(readyRun.tasks[0].id);
    assert.equal(diff.changedFiles.includes('hello.js'), true);

    const mergeRes = await orchestrator.mergeRunAll(run.id);
    assert.equal(mergeRes.results[0].merged, true);
    assert.equal(db.getRun(run.id)?.status, 'completed');
    assert.equal(fs.existsSync(path.join(repoDir, 'hello.js')), true);
  } finally {
    db.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Orchestrator clamps subtask workerId to allowedWorkerIds', async () => {
  const repoDir = createTempGitRepo();
  const db = new FleetDatabase(':memory:');
  const events = new RunEventBus(db);
  const worker = new MockWorker();

  class CodexSuggestingBrain extends MockBrain {
    override async planGoal(req: PlanGoalRequest) {
      assert.deepEqual(
        req.availableWorkers.map((w) => w.id),
        ['dsh'],
      );
      return {
        plan: {
          summary: 'Mock plan that tries to pick codex.',
          subtasks: [
            {
              key: 'T1',
              title: 'Task 1',
              description: 'Do work',
              workerId: 'codex',
              dependsOn: [],
              verifyCommands: [],
            },
          ],
        },
        usage: emptyTokenUsage(),
        rawText: '{}',
      };
    }
  }

  const orchestrator = new Orchestrator(
    db,
    events,
    new CodexSuggestingBrain(),
    new MockRegistry(worker),
  );

  try {
    const project = db.createProject({
      name: 'clamp-sample',
      rootPath: repoDir,
      isGitRepo: true,
      defaultBranch: 'main',
      defaultVerifyCommands: [],
      preferredWorkerId: 'codex',
    });

    const run = await orchestrator.startRun({
      projectId: project.id,
      goal: 'Test clamping',
      autoApprove: false,
      allowedWorkerIds: ['dsh'],
    });

    await waitFor(() => db.getRun(run.id)?.status === 'awaiting_approval');
    const saved = db.getRun(run.id)!;
    assert.deepEqual(saved.allowedWorkerIds, ['dsh']);
    assert.equal(saved.tasks[0].workerId, 'dsh');
  } finally {
    db.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Orchestrator deleteRun, deleteAbnormalRuns, and deleteTask clean up cleanly', async () => {
  const repoDir = createTempGitRepo();
  const db = new FleetDatabase(':memory:');
  const events = new RunEventBus(db);
  const worker = new MockWorker();
  const orchestrator = new Orchestrator(db, events, new MockBrain(), new MockRegistry(worker));

  try {
    const project = db.createProject({
      name: 'cleanup-sample',
      rootPath: repoDir,
      isGitRepo: true,
      defaultBranch: 'main',
      defaultVerifyCommands: [],
      preferredWorkerId: 'dsh',
    });

    const failedRun = db.createRun({
      projectId: project.id,
      goal: 'Failed run',
      autoApprove: false,
    });
    db.updateRun(failedRun.id, { status: 'failed', error: 'Boom' });
    db.replaceRunTasks(failedRun.id, [
      {
        key: 'T1',
        title: 'Failed step',
        description: 'broken',
        workerId: 'dsh',
        dependsOn: [],
        verifyCommands: [],
        maxRetries: 2,
      },
      {
        key: 'T2',
        title: 'Downstream step',
        description: 'waits on T1',
        workerId: 'dsh',
        dependsOn: ['T1'],
        verifyCommands: [],
        maxRetries: 2,
      },
    ]);

    const t1 = db.listTasksByRun(failedRun.id).find((t) => t.key === 'T1')!;
    db.updateTask(t1.id, { status: 'failed' });

    // Deleting failed subtask T1 strips T1 from T2.dependsOn
    const delTaskRes = await orchestrator.deleteTask(t1.id);
    assert.equal(delTaskRes.deleted, true);
    const remainingTasks = db.listTasksByRun(failedRun.id);
    assert.equal(remainingTasks.length, 1);
    assert.deepEqual(remainingTasks[0].dependsOn, []);

    const cancelledRun = db.createRun({
      projectId: project.id,
      goal: 'Cancelled run',
      autoApprove: false,
    });
    db.updateRun(cancelledRun.id, { status: 'cancelled' });

    const completedRun = db.createRun({
      projectId: project.id,
      goal: 'Completed run',
      autoApprove: false,
    });
    db.updateRun(completedRun.id, { status: 'completed' });

    const runningRun = db.createRun({
      projectId: project.id,
      goal: 'Active run',
      autoApprove: false,
    });
    db.updateRun(runningRun.id, { status: 'running' });

    // Refuses active running run
    await assert.rejects(() => orchestrator.deleteRun(runningRun.id), /无法删除正在执行中的任务/);

    // Cleanup removes failed + cancelled while preserving completed + running
    const cleanup = await orchestrator.deleteAbnormalRuns(project.id);
    assert.equal(cleanup.deletedCount, 2);
    assert.equal(db.getRun(failedRun.id), undefined);
    assert.equal(db.getRun(cancelledRun.id), undefined);
    assert.ok(db.getRun(completedRun.id));
    assert.ok(db.getRun(runningRun.id));

    // Delete completed run individually
    const delCompleted = await orchestrator.deleteRun(completedRun.id);
    assert.equal(delCompleted.deleted, true);
    assert.equal(db.getRun(completedRun.id), undefined);
  } finally {
    db.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
