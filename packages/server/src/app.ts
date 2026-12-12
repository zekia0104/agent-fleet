import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express, { type Express, type Request, type Response } from 'express';
import type {
  ApprovePlanInput,
  CreateProjectInput,
  CreateRunInput,
  HumanMessageInput,
  PlatformSettings,
} from '@agent-fleet/shared';
import type { FleetDatabase } from './db.js';
import type { RunEventBus } from './events.js';
import type { Orchestrator } from './orchestrator.js';
import type { WorkerRegistry } from './workers/index.js';
import { inspectRepo } from './worktree.js';

function asyncHandler(
  fn: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response) => void {
  return (req, res) => {
    fn(req, res).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    });
  };
}

export function createApp(deps: {
  db: FleetDatabase;
  events: RunEventBus;
  orchestrator: Orchestrator;
  workers: WorkerRegistry;
  webDistDir?: string;
}): Express {
  const { db, events, orchestrator, workers, webDistDir } = deps;
  const app = express();

  app.use(cors());
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'agent-fleet', time: new Date().toISOString() });
  });

  // ---- Settings & Workers ----

  app.get('/api/settings', (_req, res) => {
    res.json(db.getSettings());
  });

  app.put('/api/settings', (req, res) => {
    const body = req.body as PlatformSettings;
    const saved = db.saveSettings(body);
    res.json(saved);
  });

  app.get(
    '/api/workers',
    asyncHandler(async (_req, res) => {
      const settings = db.getSettings();
      const list = await workers.listWorkers(settings.customWorkers);
      res.json({ workers: list });
    }),
  );

  // ---- Projects ----

  app.get('/api/projects', (_req, res) => {
    res.json({ projects: db.listProjects() });
  });

  app.post(
    '/api/projects',
    asyncHandler(async (req, res) => {
      const body = req.body as CreateProjectInput;
      const rootPath = path.resolve((body.rootPath || '').trim());
      if (!rootPath || !fs.existsSync(rootPath)) {
        res.status(400).json({ error: `Directory does not exist: ${body.rootPath}` });
        return;
      }
      const stat = fs.statSync(rootPath);
      if (!stat.isDirectory()) {
        res.status(400).json({ error: `Path is not a directory: ${rootPath}` });
        return;
      }
      const inspection = await inspectRepo(rootPath);
      const settings = db.getSettings();
      const project = db.createProject({
        name: body.name?.trim() || path.basename(rootPath),
        rootPath,
        isGitRepo: inspection.isGitRepo,
        defaultBranch: inspection.defaultBranch,
        defaultVerifyCommands: body.defaultVerifyCommands ?? [],
        preferredWorkerId: body.preferredWorkerId || settings.defaultWorkerId,
      });
      res.status(201).json(project);
    }),
  );

  app.patch('/api/projects/:id', (req, res) => {
    const updated = db.updateProject(req.params.id, req.body);
    if (!updated) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    res.json(updated);
  });

  app.delete('/api/projects/:id', (req, res) => {
    const deleted = db.deleteProject(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    res.json({ deleted: true });
  });

  // ---- Runs ----

  app.get('/api/runs', (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    res.json({ runs: db.listRuns(projectId) });
  });

  app.post(
    '/api/runs',
    asyncHandler(async (req, res) => {
      const body = req.body as CreateRunInput;
      if (!body.projectId || !body.goal?.trim()) {
        res.status(400).json({ error: 'projectId and goal are required' });
        return;
      }
      const run = await orchestrator.startRun(body);
      res.status(201).json(run);
    }),
  );

  app.post(
    '/api/runs/cleanup-abnormal',
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as { projectId?: string };
      const result = await orchestrator.deleteAbnormalRuns(
        typeof body.projectId === 'string' && body.projectId.trim()
          ? body.projectId.trim()
          : undefined,
      );
      res.json(result);
    }),
  );

  app.get('/api/runs/:id', (req, res) => {
    const run = db.getRun(req.params.id);
    if (!run) {
      res.status(404).json({ error: 'Run not found' });
      return;
    }
    res.json(run);
  });

  app.delete(
    '/api/runs/:id',
    asyncHandler(async (req, res) => {
      const result = await orchestrator.deleteRun(req.params.id);
      res.json(result);
    }),
  );

  app.post(
    '/api/runs/:id/approve',
    asyncHandler(async (req, res) => {
      const updated = await orchestrator.approvePlan(req.params.id, req.body as ApprovePlanInput);
      res.json(updated);
    }),
  );

  app.post('/api/runs/:id/pause', (req, res) => {
    try {
      res.json(orchestrator.pauseRun(req.params.id));
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/runs/:id/resume', (req, res) => {
    try {
      res.json(orchestrator.resumeRun(req.params.id));
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/runs/:id/cancel', (req, res) => {
    try {
      res.json(orchestrator.cancelRun(req.params.id));
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post(
    '/api/runs/:id/merge-all',
    asyncHandler(async (req, res) => {
      const outcome = await orchestrator.mergeRunAll(req.params.id);
      res.json(outcome);
    }),
  );

  app.get('/api/runs/:id/events', (req, res) => {
    const afterId = Number(req.query.afterId ?? 0);
    res.json({ events: db.listEvents(req.params.id, Number.isFinite(afterId) ? afterId : 0) });
  });

  // SSE live stream for a run
  app.get('/api/runs/:id/stream', (req, res) => {
    const runId = req.params.id;
    const afterId = Number(req.query.afterId ?? 0);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const backlog = db.listEvents(runId, Number.isFinite(afterId) ? afterId : 0, 1000);
    for (const ev of backlog) {
      res.write(`id: ${ev.id}\ndata: ${JSON.stringify(ev)}\n\n`);
    }

    const unsubscribe = events.subscribe(runId, (ev) => {
      res.write(`id: ${ev.id}\ndata: ${JSON.stringify(ev)}\n\n`);
    });

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    });
  });

  // ---- Tasks ----

  app.get(
    '/api/tasks/:id/diff',
    asyncHandler(async (req, res) => {
      const diff = await orchestrator.getTaskDiff(req.params.id);
      res.json(diff);
    }),
  );

  app.post(
    '/api/tasks/:id/message',
    asyncHandler(async (req, res) => {
      const body = req.body as HumanMessageInput;
      if (!body.message?.trim()) {
        res.status(400).json({ error: 'message is required' });
        return;
      }
      const task = await orchestrator.sendHumanMessage(req.params.id, body);
      res.json(task);
    }),
  );

  app.post(
    '/api/tasks/:id/retry',
    asyncHandler(async (req, res) => {
      const task = await orchestrator.retryTask(req.params.id);
      res.json(task);
    }),
  );

  app.post(
    '/api/tasks/:id/merge',
    asyncHandler(async (req, res) => {
      const result = await orchestrator.mergeTask(req.params.id);
      res.json(result);
    }),
  );

  app.post(
    '/api/tasks/:id/discard',
    asyncHandler(async (req, res) => {
      await orchestrator.discardTaskWorktree(req.params.id);
      res.json({ discarded: true });
    }),
  );

  app.delete(
    '/api/tasks/:id',
    asyncHandler(async (req, res) => {
      const result = await orchestrator.deleteTask(req.params.id);
      res.json(result);
    }),
  );

  // Serve built web frontend if present
  if (webDistDir && fs.existsSync(webDistDir)) {
    app.use(express.static(webDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(path.join(webDistDir, 'index.html'));
    });
  }

  return app;
}
