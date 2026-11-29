import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hasMidGitState } from './git-state.js';
import { run } from './shell.js';

export interface GitBaseline {
  readable: boolean;
  reason: string | null;
  branch: string | null;
  head: string | null;
  midGitState: boolean;
  entries: Record<string, string>;
}

export interface GitBaselineComparison {
  unchanged: boolean;
  branchChanged: boolean;
  headChanged: boolean;
  added: string[];
  removed: string[];
  changed: string[];
}

function hash(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export interface StatusEntry {
  status: string;
  file: string;
  sourceFile?: string;
}

// Parses `git status --porcelain=v1 -z` output. Paths are verbatim (-z disables
// quoting), and rename/copy entries carry their source path in an extra field.
export function statusEntries(output: string): StatusEntry[] {
  const fields = output.split('\0');
  const entries: StatusEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) {
      continue;
    }
    const status = field.slice(0, 2);
    const file = field.slice(3);
    const renamedOrCopied = status.includes('R') || status.includes('C');
    const sourceFile = renamedOrCopied ? fields[index + 1] : undefined;
    if (renamedOrCopied) {
      index += 1;
    }
    entries.push({ status, file, ...(sourceFile ? { sourceFile } : {}) });
  }
  return entries;
}

async function entryHash(repoPath: string, entry: StatusEntry): Promise<string> {
  const { status, file, sourceFile } = entry;
  if (status === '??') {
    try {
      const stat = await fs.lstat(path.join(repoPath, file));
      if (stat.isSymbolicLink()) {
        return hash(`symlink\0${await fs.readlink(path.join(repoPath, file))}`);
      }
      return hash(await fs.readFile(path.join(repoPath, file)));
    } catch {
      return hash('<unreadable-untracked>');
    }
  }
  const paths = sourceFile ? [sourceFile, file] : [file];
  const staged = run('git', ['diff', '--cached', '--binary', '--no-ext-diff', '--', ...paths], { cwd: repoPath, allowFailure: true });
  const unstaged = run('git', ['diff', '--binary', '--no-ext-diff', '--', ...paths], { cwd: repoPath, allowFailure: true });
  return hash(`${status}\0${sourceFile || ''}\0${staged.status}\0${staged.stdout}\0${unstaged.status}\0${unstaged.stdout}`);
}

export async function captureGitBaseline(repoPath: string): Promise<GitBaseline> {
  const status = run('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: repoPath, allowFailure: true });
  const branch = run('git', ['branch', '--show-current'], { cwd: repoPath, allowFailure: true });
  const head = run('git', ['rev-parse', 'HEAD'], { cwd: repoPath, allowFailure: true });
  if (status.status !== 0 || branch.status !== 0 || head.status !== 0) {
    return {
      readable: false,
      reason: 'git-baseline-unreadable',
      branch: branch.status === 0 ? branch.stdout.trim() || null : null,
      head: head.status === 0 ? head.stdout.trim() || null : null,
      midGitState: hasMidGitState(repoPath),
      entries: {}
    };
  }
  const entries: Record<string, string> = {};
  for (const entry of statusEntries(status.stdout)) {
    entries[entry.file] = await entryHash(repoPath, entry);
  }
  return {
    readable: true,
    reason: null,
    branch: branch.stdout.trim() || null,
    head: head.stdout.trim() || null,
    midGitState: hasMidGitState(repoPath),
    entries
  };
}

export function compareGitBaselines(before: GitBaseline, after: GitBaseline): GitBaselineComparison {
  const beforePaths = new Set(Object.keys(before.entries));
  const afterPaths = new Set(Object.keys(after.entries));
  const added = [...afterPaths].filter((file) => !beforePaths.has(file)).sort();
  const removed = [...beforePaths].filter((file) => !afterPaths.has(file)).sort();
  const changed = [...beforePaths].filter((file) => afterPaths.has(file) && before.entries[file] !== after.entries[file]).sort();
  const branchChanged = before.branch !== after.branch;
  const headChanged = before.head !== after.head;
  return {
    unchanged:
      before.readable &&
      after.readable &&
      before.midGitState === after.midGitState &&
      !branchChanged &&
      !headChanged &&
      added.length === 0 &&
      removed.length === 0 &&
      changed.length === 0,
    branchChanged,
    headChanged,
    added,
    removed,
    changed
  };
}

export function gitBaselineSummary(baseline: GitBaseline): Record<string, unknown> {
  const fingerprint = hash(
    JSON.stringify({
      readable: baseline.readable,
      branch: baseline.branch,
      head: baseline.head,
      midGitState: baseline.midGitState,
      entries: Object.fromEntries(Object.entries(baseline.entries).sort(([left], [right]) => left.localeCompare(right)))
    })
  );
  return {
    readable: baseline.readable,
    reason: baseline.reason,
    branch: baseline.branch,
    head: baseline.head,
    midGitState: baseline.midGitState,
    fingerprint,
    dirty: Object.keys(baseline.entries).sort()
  };
}
