import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { createBrainClient } from './brains/index.js';
import { FleetDatabase } from './db.js';
import { RunEventBus } from './events.js';
import { Orchestrator } from './orchestrator.js';
import { WorkerRegistry } from './workers/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.AGENT_FLEET_PORT || process.env.PORT || 4318);
const host = process.env.AGENT_FLEET_HOST || '127.0.0.1';
const dbPath =
  process.env.AGENT_FLEET_DB || path.join(os.homedir(), '.agent-fleet', 'fleet.db');
const webDistDir = path.resolve(__dirname, '../../web/dist');

const db = new FleetDatabase(dbPath);
const events = new RunEventBus(db);
const brainClient = createBrainClient();
const workers = new WorkerRegistry();
const orchestrator = new Orchestrator(db, events, brainClient, workers);

const app = createApp({ db, events, orchestrator, workers, webDistDir });

app.listen(port, host, () => {
  console.log(`[agent-fleet] server listening at http://${host}:${port}`);
  console.log(`[agent-fleet] database: ${dbPath}`);
});
