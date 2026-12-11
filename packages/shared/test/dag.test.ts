import assert from 'node:assert/strict';
import test from 'node:test';
import { getReadyTasks, validateAndLayerDag } from '../src/dag.js';
import { emptyTokenUsage, type TaskRecord } from '../src/types.js';

function makeTask(key: string, dependsOn: string[], status: TaskRecord['status']): TaskRecord {
  const now = new Date().toISOString();
  return {
    id: key,
    runId: 'run-1',
    key,
    title: key,
    description: '',
    workerId: 'dsh',
    dependsOn,
    verifyCommands: [],
    status,
    attemptCount: 0,
    maxRetries: 2,
    lastVerifyResults: [],
    merged: false,
    tokenUsage: emptyTokenUsage(),
    createdAt: now,
    updatedAt: now,
  };
}

test('validateAndLayerDag computes topological layers for valid diamond DAG', () => {
  const res = validateAndLayerDag([
    { key: 'T1', dependsOn: [] },
    { key: 'T2', dependsOn: ['T1'] },
    { key: 'T3', dependsOn: ['T1'] },
    { key: 'T4', dependsOn: ['T2', 'T3'] },
  ]);
  assert.equal(res.valid, true);
  assert.deepEqual(res.layers, [['T1'], ['T2', 'T3'], ['T4']]);
});

test('validateAndLayerDag rejects cycles and unknown dependencies', () => {
  const cycle = validateAndLayerDag([
    { key: 'A', dependsOn: ['B'] },
    { key: 'B', dependsOn: ['A'] },
  ]);
  assert.equal(cycle.valid, false);
  assert.match(cycle.errors[0], /Cycle detected/);

  const missing = validateAndLayerDag([{ key: 'A', dependsOn: ['NOPE'] }]);
  assert.equal(missing.valid, false);
  assert.match(missing.errors[0], /unknown task/);
});

test('getReadyTasks returns only pending tasks with completed deps', () => {
  const tasks = [
    makeTask('T1', [], 'completed'),
    makeTask('T2', ['T1'], 'pending'),
    makeTask('T3', ['T1'], 'running'),
    makeTask('T4', ['T2', 'T3'], 'pending'),
  ];
  const ready = getReadyTasks(tasks);
  assert.deepEqual(ready.map((t) => t.key), ['T2']);
});
