import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from './app.js';
import { createBrainClient } from './brains/index.js';
import { FleetDatabase } from './db.js';
import { RunEventBus } from './events.js';
import { Orchestrator } from './orchestrator.js';
import { WorkerRegistry } from './workers/index.js';

export interface StartServerOptions {
  host?: string;
  port?: number;
  fallbackRandomPort?: boolean;
  dbPath?: string;
  webDistDir?: string;
}

export interface StartedFleetServer {
  url: string;
  host: string;
  port: number;
  dbPath: string;
  close: () => Promise<void>;
}

function listenOnce(
  app: ReturnType<typeof createApp>,
  port: number,
  host: string,
): Promise<http.Server> {
  return new Promise<http.Server>((resolve, reject) => {
    const server = app.listen(port, host, () => {
      server.off('error', onError);
      resolve(server);
    });
    const onError = (err: Error) => {
      reject(err);
    };
    server.once('error', onError);
  });
}

export async function startFleetServer(
  options: StartServerOptions = {},
): Promise<StartedFleetServer> {
  const host = options.host || process.env.AGENT_FLEET_HOST || '127.0.0.1';
  const requestedPort =
    options.port ?? Number(process.env.AGENT_FLEET_PORT || process.env.PORT || 4318);
  const dbPath =
    options.dbPath ||
    process.env.AGENT_FLEET_DB ||
    path.join(os.homedir(), '.agent-fleet', 'fleet.db');

  const db = new FleetDatabase(dbPath);
  const events = new RunEventBus(db);
  const brainClient = createBrainClient();
  const workers = new WorkerRegistry();
  const orchestrator = new Orchestrator(db, events, brainClient, workers);

  const app = createApp({
    db,
    events,
    orchestrator,
    workers,
    webDistDir: options.webDistDir,
  });

  let server: http.Server;
  try {
    server = await listenOnce(app, requestedPort, host);
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code === 'EADDRINUSE' && options.fallbackRandomPort) {
      server = await listenOnce(app, 0, host);
    } else {
      db.close();
      throw err;
    }
  }

  const addr = server.address();
  const actualPort =
    typeof addr === 'object' && addr ? addr.port : requestedPort;
  const url = `http://${host}:${actualPort}`;

  return {
    url,
    host,
    port: actualPort,
    dbPath,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          try {
            db.close();
          } catch {
            // ignore
          }
          resolve();
        });
      }),
  };
}
