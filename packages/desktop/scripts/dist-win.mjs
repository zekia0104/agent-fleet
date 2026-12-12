import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const releaseDir = path.join(desktopDir, 'dist-release');
const stagingRoot = 'C:\\Users\\Public\\agent-fleet-build-tmp';
const asciiOutDir = path.join(stagingRoot, 'out');
const asciiTmpDir = path.join(stagingRoot, 'tmp');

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

function runElectronBuilder(extraArgs) {
  const bin = path.join(desktopDir, 'node_modules', '.bin', 'electron-builder.cmd');
  const args = [
    ...extraArgs,
    '--config',
    'electron-builder.yml',
    `--config.directories.output=${asciiOutDir}`,
  ];
  const env = {
    ...process.env,
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    http_proxy: '',
    https_proxy: '',
    ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
    ELECTRON_BUILDER_BINARIES_MIRROR:
      process.env.ELECTRON_BUILDER_BINARIES_MIRROR ||
      'https://npmmirror.com/mirrors/electron-builder-binaries/',
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    TEMP: asciiTmpDir,
    TMP: asciiTmpDir,
  };
  const res = spawnSync(bin, args, {
    cwd: desktopDir,
    env,
    shell: true,
    stdio: 'inherit',
  });
  return res.status === 0;
}

fs.rmSync(stagingRoot, { recursive: true, force: true });
fs.mkdirSync(asciiOutDir, { recursive: true });
fs.mkdirSync(asciiTmpDir, { recursive: true });

try {
  let ok = runElectronBuilder(['--win']);
  if (!ok) {
    console.warn('[dist-win] NSIS + portable build failed; falling back to portable + zip targets...');
    fs.rmSync(asciiOutDir, { recursive: true, force: true });
    fs.mkdirSync(asciiOutDir, { recursive: true });
    ok = runElectronBuilder(['--win', 'portable', 'zip']);
    if (!ok) {
      throw new Error('Both NSIS/portable and portable/zip electron-builder builds failed.');
    }
  }

  fs.rmSync(releaseDir, { recursive: true, force: true });
  copyDirSync(asciiOutDir, releaseDir);
  console.log(`[dist-win] artifacts ready in ${releaseDir}`);
} finally {
  fs.rmSync(stagingRoot, { recursive: true, force: true });
}
