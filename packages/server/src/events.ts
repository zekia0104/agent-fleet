import { EventEmitter } from 'node:events';
import type { RunEvent, RunEventType } from '@agent-fleet/shared';
import type { FleetDatabase } from './db.js';

export class RunEventBus {
  private readonly emitter = new EventEmitter();

  constructor(private readonly db: FleetDatabase) {
    this.emitter.setMaxListeners(100);
  }

  emit(input: {
    runId: string;
    taskId?: string;
    type: RunEventType;
    message: string;
    payload?: Record<string, unknown>;
  }): RunEvent {
    const event = this.db.appendEvent(input);
    this.emitter.emit(`run:${input.runId}`, event);
    this.emitter.emit('all', event);
    return event;
  }

  subscribe(runId: string, listener: (event: RunEvent) => void): () => void {
    const channel = `run:${runId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  subscribeAll(listener: (event: RunEvent) => void): () => void {
    this.emitter.on('all', listener);
    return () => {
      this.emitter.off('all', listener);
    };
  }
}
