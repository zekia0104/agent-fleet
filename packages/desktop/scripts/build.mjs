import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const distDir = path.join(desktopDir, 'dist');
const serverEntry = path.resolve(desktopDir, '../server/src/start.ts');
const webDistSrc = path.resolve(desktopDir, '../web/dist');

if (!fs.existsSync(webDistSrc)) {
  throw new Error(`Web dist directory not found: ${webDistSrc}. Run "pnpm build" first.`);
}

// 1. Generate desktop icons
execFileSync(process.execPath, [path.join(__dirname, 'generate-icon.mjs')], {
  cwd: desktopDir,
  stdio: 'inherit',
});

// 2. Clean and recreate dist/
fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

// 3. Bundle Express/SQLite server + @agent-fleet/shared into single CJS file
await esbuild.build({
  entryPoints: [serverEntry],
  outfile: path.join(distDir, 'server.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['node:*'],
  sourcemap: false,
  logLevel: 'info',
});

// 4. Copy Electron main and preload scripts
fs.copyFileSync(path.join(desktopDir, 'src/main.cjs'), path.join(distDir, 'main.cjs'));
fs.copyFileSync(path.join(desktopDir, 'src/preload.cjs'), path.join(distDir, 'preload.cjs'));

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// 5. Copy built web frontend
copyDirSync(webDistSrc, path.join(distDir, 'web'));

console.log('[desktop] build complete -> packages/desktop/dist');
