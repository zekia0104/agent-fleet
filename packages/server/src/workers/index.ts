import type { CustomWorkerConfig, WorkerInfo } from '@agent-fleet/shared';
import { CodexWorkerAdapter } from './codex-worker.js';
import { CustomCliWorkerAdapter } from './custom-worker.js';
import { DshWorkerAdapter } from './dsh-worker.js';
import type { WorkerAdapter } from './types.js';

export * from './types.js';
export { DshWorkerAdapter } from './dsh-worker.js';
export { CodexWorkerAdapter } from './codex-worker.js';
export { CustomCliWorkerAdapter } from './custom-worker.js';

export class WorkerRegistry {
  private readonly builtins: WorkerAdapter[];

  constructor() {
    this.builtins = [new DshWorkerAdapter(), new CodexWorkerAdapter()];
  }

  getAllAdapters(customWorkers: CustomWorkerConfig[] = []): WorkerAdapter[] {
    const custom = customWorkers.map((cfg) => new CustomCliWorkerAdapter(cfg));
    return [...this.builtins, ...custom];
  }

  getAdapter(id: string, customWorkers: CustomWorkerConfig[] = []): WorkerAdapter | undefined {
    return this.getAllAdapters(customWorkers).find((w) => w.id === id);
  }

  async listWorkers(customWorkers: CustomWorkerConfig[] = []): Promise<WorkerInfo[]> {
    const adapters = this.getAllAdapters(customWorkers);
    return Promise.all(adapters.map((a) => a.checkAvailability()));
  }
}
