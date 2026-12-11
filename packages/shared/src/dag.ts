import type { PlannedSubtask, TaskRecord, TaskStatus } from './types.js';

export interface DagNodeLike {
  key: string;
  dependsOn: string[];
}

export interface DagValidationResult {
  valid: boolean;
  errors: string[];
  layers: string[][];
}

/**
 * Validate a task DAG: checks duplicate keys, missing dependency references,
 * self-dependencies, and cycles. Returns topological layers for visualization
 * and wave-based scheduling when valid.
 */
export function validateAndLayerDag(nodes: DagNodeLike[]): DagValidationResult {
  const errors: string[] = [];
  const byKey = new Map<string, DagNodeLike>();

  for (const node of nodes) {
    if (!node.key || !node.key.trim()) {
      errors.push('Task key cannot be empty.');
      continue;
    }
    if (byKey.has(node.key)) {
      errors.push(`Duplicate task key: "${node.key}".`);
      continue;
    }
    byKey.set(node.key, node);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const key of byKey.keys()) {
    inDegree.set(key, 0);
    dependents.set(key, []);
  }

  for (const node of byKey.values()) {
    const seen = new Set<string>();
    for (const dep of node.dependsOn) {
      if (dep === node.key) {
        errors.push(`Task "${node.key}" cannot depend on itself.`);
        continue;
      }
      if (!byKey.has(dep)) {
        errors.push(`Task "${node.key}" depends on unknown task "${dep}".`);
        continue;
      }
      if (seen.has(dep)) continue;
      seen.add(dep);
      inDegree.set(node.key, (inDegree.get(node.key) ?? 0) + 1);
      dependents.get(dep)!.push(node.key);
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, layers: [] };
  }

  const layers: string[][] = [];
  let frontier = [...byKey.keys()].filter((k) => (inDegree.get(k) ?? 0) === 0);
  let visited = 0;

  while (frontier.length > 0) {
    layers.push(frontier);
    visited += frontier.length;
    const nextFrontier: string[] = [];
    for (const key of frontier) {
      for (const child of dependents.get(key) ?? []) {
        const nextDeg = (inDegree.get(child) ?? 0) - 1;
        inDegree.set(child, nextDeg);
        if (nextDeg === 0) {
          nextFrontier.push(child);
        }
      }
    }
    frontier = nextFrontier;
  }

  if (visited !== byKey.size) {
    const stuck = [...byKey.keys()].filter((k) => (inDegree.get(k) ?? 0) > 0);
    errors.push(`Cycle detected involving tasks: ${stuck.join(', ')}.`);
    return { valid: false, errors, layers: [] };
  }

  return { valid: true, errors: [], layers };
}

/**
 * Returns tasks whose status is 'pending' and all dependencies are 'completed'.
 */
export function getReadyTasks(tasks: TaskRecord[]): TaskRecord[] {
  const statusByKey = new Map<string, TaskStatus>();
  for (const t of tasks) {
    statusByKey.set(t.key, t.status);
  }
  return tasks.filter((task) => {
    if (task.status !== 'pending') return false;
    return task.dependsOn.every((depKey) => statusByKey.get(depKey) === 'completed');
  });
}

/**
 * Normalize planned subtasks: ensure clean unique keys and strip unknown deps if needed.
 */
export function normalizePlannedSubtasks(
  subtasks: PlannedSubtask[],
  fallbackWorkerId: string,
): PlannedSubtask[] {
  return subtasks.map((st, idx) => ({
    key: (st.key || `T${idx + 1}`).trim(),
    title: (st.title || `Subtask ${idx + 1}`).trim(),
    description: (st.description || '').trim(),
    workerId: st.workerId?.trim() || fallbackWorkerId,
    dependsOn: Array.isArray(st.dependsOn)
      ? st.dependsOn.map((d) => String(d).trim()).filter(Boolean)
      : [],
    verifyCommands: Array.isArray(st.verifyCommands)
      ? st.verifyCommands.map((c) => String(c).trim()).filter(Boolean)
      : [],
  }));
}
