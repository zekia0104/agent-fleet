import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface GitCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runGit(cwd: string, args: string[]): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return { code: 0, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: (e.stdout ?? '').trimEnd(),
      stderr: (e.stderr ?? e.message ?? '').trimEnd(),
    };
  }
}

export interface RepoInspection {
  isGitRepo: boolean;
  hasCommits: boolean;
  defaultBranch?: string;
  headCommit?: string;
}

export async function inspectRepo(rootPath: string): Promise<RepoInspection> {
  if (!fs.existsSync(rootPath)) {
    throw new Error(`Directory does not exist: ${rootPath}`);
  }
  const inside = await runGit(rootPath, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    return { isGitRepo: false, hasCommits: false };
  }
  const head = await runGit(rootPath, ['rev-parse', 'HEAD']);
  const branch = await runGit(rootPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return {
    isGitRepo: true,
    hasCommits: head.code === 0 && Boolean(head.stdout.trim()),
    defaultBranch: branch.code === 0 ? branch.stdout.trim() : undefined,
    headCommit: head.code === 0 ? head.stdout.trim() : undefined,
  };
}

export interface WorktreeHandle {
  worktreePath: string;
  branchName: string;
  baseCommit: string;
}

function sanitizeSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 40) || 'task';
}

export async function createTaskWorktree(
  rootPath: string,
  runId: string,
  taskKey: string,
): Promise<WorktreeHandle> {
  const inspection = await inspectRepo(rootPath);
  if (!inspection.isGitRepo || !inspection.hasCommits || !inspection.headCommit) {
    throw new Error(
      'Git worktree requires an initialized Git repository with at least one commit.',
    );
  }

  const baseDir = path.join(rootPath, '.agent-fleet', 'worktrees', sanitizeSegment(runId));
  fs.mkdirSync(baseDir, { recursive: true });

  const safeKey = sanitizeSegment(taskKey);
  const worktreePath = path.join(baseDir, safeKey);
  const branchName = `fleet/${sanitizeSegment(runId)}/${safeKey}`;

  // Clean up any leftover worktree/branch with the same path if re-created
  if (fs.existsSync(worktreePath)) {
    await runGit(rootPath, ['worktree', 'remove', '--force', worktreePath]);
  }
  await runGit(rootPath, ['branch', '-D', branchName]);

  const res = await runGit(rootPath, [
    'worktree',
    'add',
    '-b',
    branchName,
    worktreePath,
    inspection.headCommit,
  ]);
  if (res.code !== 0) {
    throw new Error(`Failed to create git worktree: ${res.stderr || res.stdout}`);
  }

  return {
    worktreePath,
    branchName,
    baseCommit: inspection.headCommit,
  };
}

export interface WorktreeDiff {
  stat: string;
  diff: string;
  changedFiles: string[];
}

export async function getWorktreeDiff(
  worktreePath: string,
  baseCommit?: string,
): Promise<WorktreeDiff> {
  const ref = baseCommit || 'HEAD';
  const statRes = await runGit(worktreePath, ['diff', '--stat', ref]);
  const diffRes = await runGit(worktreePath, ['diff', ref]);
  const nameRes = await runGit(worktreePath, ['diff', '--name-only', ref]);
  const untrackedRes = await runGit(worktreePath, ['ls-files', '--others', '--exclude-standard']);

  const trackedChanged = nameRes.stdout
    ? nameRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  const untracked = untrackedRes.stdout
    ? untrackedRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];

  let combinedDiff = diffRes.stdout || '';
  if (untracked.length > 0) {
    const sections: string[] = [];
    for (const rel of untracked.slice(0, 20)) {
      const full = path.join(worktreePath, rel);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile() && stat.size <= 64 * 1024) {
          const content = fs.readFileSync(full, 'utf8');
          const lines = content
            .split(/\r?\n/)
            .map((l) => `+${l}`)
            .join('\n');
          sections.push(`diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n${lines}`);
        } else {
          sections.push(`diff --git a/${rel} b/${rel}\nnew file (${stat.size} bytes, omitted)`);
        }
      } catch {
        sections.push(`diff --git a/${rel} b/${rel}\nnew file (unreadable)`);
      }
    }
    combinedDiff = [combinedDiff, ...sections].filter(Boolean).join('\n\n');
  }

  const changedFiles = Array.from(new Set([...trackedChanged, ...untracked]));
  const statSummary = [
    statRes.stdout,
    untracked.length > 0 ? `Untracked new files (${untracked.length}): ${untracked.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    stat: statSummary,
    diff: combinedDiff,
    changedFiles,
  };
}

export interface MergeOutcome {
  merged: boolean;
  message: string;
  conflictFiles?: string[];
}

export async function commitWorktreeChanges(
  worktreePath: string,
  commitMessage: string,
): Promise<boolean> {
  const status = await runGit(worktreePath, ['status', '--porcelain']);
  if (!status.stdout.trim()) return false;

  const add = await runGit(worktreePath, ['add', '-A']);
  if (add.code !== 0) {
    throw new Error(`git add failed in worktree: ${add.stderr}`);
  }
  const commit = await runGit(worktreePath, [
    '-c',
    'user.name=Agent Fleet',
    '-c',
    'user.email=agent-fleet@local',
    'commit',
    '-m',
    commitMessage,
  ]);
  if (commit.code !== 0) {
    throw new Error(`git commit failed in worktree: ${commit.stderr || commit.stdout}`);
  }
  return true;
}

export async function mergeTaskWorktree(
  rootPath: string,
  worktreePath: string,
  branchName: string,
  commitMessage: string,
): Promise<MergeOutcome> {
  await commitWorktreeChanges(worktreePath, commitMessage);

  const mergeRes = await runGit(rootPath, [
    '-c',
    'user.name=Agent Fleet',
    '-c',
    'user.email=agent-fleet@local',
    'merge',
    '--no-ff',
    '-m',
    `Merge ${branchName}: ${commitMessage}`,
    branchName,
  ]);

  if (mergeRes.code === 0) {
    return {
      merged: true,
      message: mergeRes.stdout || `Merged branch ${branchName} successfully.`,
    };
  }

  const conflictsRes = await runGit(rootPath, ['diff', '--name-only', '--diff-filter=U']);
  const conflictFiles = conflictsRes.stdout
    ? conflictsRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];

  // Always abort failed merge so the user's working tree stays clean
  await runGit(rootPath, ['merge', '--abort']);

  return {
    merged: false,
    message: `Merge conflict on ${branchName}: ${mergeRes.stderr || mergeRes.stdout}`,
    conflictFiles,
  };
}

export async function removeTaskWorktree(
  rootPath: string,
  worktreePath?: string,
  branchName?: string,
  deleteBranch = true,
): Promise<void> {
  if (worktreePath && fs.existsSync(worktreePath)) {
    await runGit(rootPath, ['worktree', 'remove', '--force', worktreePath]);
  }
  await runGit(rootPath, ['worktree', 'prune']);
  if (deleteBranch && branchName) {
    await runGit(rootPath, ['branch', '-D', branchName]);
  }
}

export async function getRepoOverview(rootPath: string, maxFiles = 120): Promise<string> {
  const inspection = await inspectRepo(rootPath);
  if (inspection.isGitRepo) {
    const ls = await runGit(rootPath, ['ls-files']);
    if (ls.code === 0 && ls.stdout.trim()) {
      const files = ls.stdout.split(/\r?\n/).slice(0, maxFiles);
      return `Git repo (branch: ${inspection.defaultBranch ?? 'unknown'})\nTracked files (${files.length}):\n${files.join('\n')}`;
    }
  }
  const entries: string[] = [];
  function walk(dir: string, relBase: string, depth: number): void {
    if (depth > 3 || entries.length >= maxFiles) return;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (entries.length >= maxFiles) break;
      if (item.name === 'node_modules' || item.name === '.git' || item.name === '.agent-fleet' || item.name === 'dist') {
        continue;
      }
      const rel = relBase ? `${relBase}/${item.name}` : item.name;
      entries.push(item.isDirectory() ? `${rel}/` : rel);
      if (item.isDirectory()) {
        walk(path.join(dir, item.name), rel, depth + 1);
      }
    }
  }
  walk(rootPath, '', 0);
  return `Workspace directory (${inspection.isGitRepo ? 'git repo (no commits yet)' : 'non-git directory'}):\n${entries.join('\n')}`;
}
