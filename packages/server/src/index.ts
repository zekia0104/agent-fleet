import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFleetServer } from './start.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDistDir = path.resolve(__dirname, '../../web/dist');

const started = await startFleetServer({ webDistDir });
console.log(`[agent-fleet] server listening at ${started.url}`);
console.log(`[agent-fleet] database: ${started.dbPath}`);
