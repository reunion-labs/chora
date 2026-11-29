import fs from 'node:fs/promises';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { configError, gitError } from './errors.js';
import { rewrittenRemoteUrl } from './remote-url.js';
import { git, run } from './shell.js';

async function realpathOrSelf(value: string): Promise<string> {
  try {
    return await fs.realpath(value);
  } catch {
    return value;
  }
}

function resolvedGitPath(repoPath: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(repoPath, value);
}

export async function repoCommonDir(repoPath: string): Promise<string | null> {
  const result = git(['rev-parse', '--git-common-dir'], repoPath, true);
  if (result.status !== 0 || !result.stdout.trim()) {
    return null;
  }
  return realpathOrSelf(resolvedGitPath(repoPath, result.stdout.trim()));
}

export async function worktreeCommonDirMatches(repoPath: string, expectedMirror: string): Promise<boolean> {
  return (await repoCommonDir(repoPath)) === (await realpathOrSelf(expectedMirror));
}

function gitCommonDirPath(repoPath: string): string {
  const result = git(['rev-parse', '--git-common-dir'], repoPath, true);
  return result.status === 0 && result.stdout.trim()
    ? resolvedGitPath(repoPath, result.stdout.trim())
    : path.join(repoPath, '.git');
}

export function worktreeHooksPath(repoPath: string): string {
  return path.join(gitCommonDirPath(repoPath), 'hooks');
}

export async function worktreeHooksPathMatches(repoPath: string): Promise<boolean> {
  const hooksPath = git(['config', '--worktree', '--get', 'core.hooksPath'], repoPath, true);
  if (hooksPath.status !== 0) {
    return false;
  }
  return (await realpathOrSelf(hooksPath.stdout.trim())) === (await realpathOrSelf(worktreeHooksPath(repoPath)));
}

export function worktreeIsNotBare(repoPath: string): boolean {
  const bare = git(['rev-parse', '--is-bare-repository'], repoPath, true);
  return bare.status === 0 && bare.stdout.trim() === 'false';
}

// The config is only written while it is not set yet: a pool fill running in the
// background and a foreground start share the mirror's config file, and two
// writers collide on its lock file even when they write the same value.
export function prepareWorktreeMirror(mirror: string): void {
  const enabled = git(['--git-dir', mirror, 'config', '--get', 'extensions.worktreeConfig'], undefined, true);
  if (enabled.status !== 0 || enabled.stdout.trim() !== 'true') {
    git(['--git-dir', mirror, 'config', 'extensions.worktreeConfig', 'true']);
  }
  git(['--git-dir', mirror, 'worktree', 'prune']);
}

export function configureWorktreeRepo(repoName: string, repoPath: string, origin: string): void {
  git(['config', '--worktree', 'core.bare', 'false'], repoPath);
  git(['config', '--worktree', 'remote.origin.url', origin], repoPath);
  git(['config', '--worktree', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], repoPath);
  git(['config', '--worktree', 'remote.origin.mirror', 'false'], repoPath);
  // The mirror points Git LFS at its own remote for the checkout (cache.ts); once the worktree has an `origin`, later
  // LFS commands in it (`git lfs pull`, the smudge of a branch switch) go to that origin, as they did before.
  git(['config', '--worktree', 'remote.lfsdefault', 'origin'], repoPath);
  const hooksPath = worktreeHooksPath(repoPath);
  // The mirror's default hooks directory is created by Git's init template, but a
  // host configured with an empty `init.templateDir` produces a mirror without a
  // `hooks/` directory. Ensure it exists before pointing `core.hooksPath` at it so
  // the configured path always resolves to a real directory.
  mkdirSync(hooksPath, { recursive: true });
  git(['config', '--worktree', 'core.hooksPath', hooksPath], repoPath);
  const actualOrigin = git(['remote', 'get-url', 'origin'], repoPath).stdout.trim();
  if (actualOrigin !== rewrittenRemoteUrl(origin, repoPath)) {
    throw configError(`Origin mismatch after worktree checkout for ${repoName}`, undefined, {
      expected: origin,
      actual: actualOrigin
    });
  }
}

// Every worktree chora creates, a task's and a pool entry, is added with
// these arguments (addWorktreeAtCommit and addPoolWorktree below), so this is the
// one place that turns on Git parallel checkout. `worktree add` populates the
// tree with a `reset --hard` child process that inherits `-c` values;
// checkoutWorkers is always passed, 1 included, so a user-level
// `checkout.workers` in Git config never overrides the root config.
function worktreeAddArgs(mirror: string, checkoutWorkers: number): string[] {
  return ['-c', `checkout.workers=${checkoutWorkers}`, '--git-dir', mirror, 'worktree', 'add'];
}

export function addWorktreeAtCommit(options: {
  mirror: string;
  repoName: string;
  repoPath: string;
  taskBranch: string;
  sha: string;
  origin: string;
  resetBranch: boolean;
  checkoutWorkers: number;
}): void {
  prepareWorktreeMirror(options.mirror);
  const worktreeAdd = worktreeAddArgs(options.mirror, options.checkoutWorkers);
  if (options.resetBranch) {
    // `worktree add -B` creates the branch before it checks out the tree, and a
    // checkout that fails then (a smudge or LFS filter, a full disk) leaves the
    // branch without a worktree. A branch created here holds only the start
    // commit, so it is deleted again: the mirror keeps no trace of the checkout,
    // and end plans the repo as never created instead of blocking on it.
    const newBranch = git(['--git-dir', options.mirror, 'rev-parse', '--verify', '--quiet', `refs/heads/${options.taskBranch}`], undefined, true).status !== 0;
    try {
      git([...worktreeAdd, '-B', options.taskBranch, options.repoPath, options.sha]);
    } catch (error) {
      if (newBranch) {
        git(['--git-dir', options.mirror, 'branch', '-D', options.taskBranch], undefined, true);
      }
      throw error;
    }
  } else {
    git([...worktreeAdd, options.repoPath, options.taskBranch]);
  }
  configureWorktreeRepo(options.repoName, options.repoPath, options.origin);
}

// A pre-warmed pool entry: the same fully checked out and configured worktree as
// a task gets, but detached, because it has no task branch yet.
export function addPoolWorktree(options: {
  mirror: string;
  repoName: string;
  worktreePath: string;
  sha: string;
  origin: string;
  checkoutWorkers: number;
}): void {
  prepareWorktreeMirror(options.mirror);
  git([...worktreeAddArgs(options.mirror, options.checkoutWorkers), '--detach', options.worktreePath, options.sha]);
  configureWorktreeRepo(options.repoName, options.worktreePath, options.origin);
}

// Rewrites the index with fresh stat data. Right after a checkout most entries
// are racily clean, and the first `git status` would otherwise re-hash them.
export function refreshWorktreeIndex(worktreePath: string): void {
  git(['-c', 'core.fsmonitor=false', 'update-index', '-q', '--refresh'], worktreePath);
}

// Updates an existing worktree to another commit by rewriting only the files
// that differ; the head stays detached.
export function switchWorktreeDetached(worktreePath: string, sha: string, checkoutWorkers: number): void {
  git(['-c', `checkout.workers=${checkoutWorkers}`, '-c', 'core.fsmonitor=false', 'checkout', '-q', '--detach', sha], worktreePath);
}

export function switchWorktreeToBranch(worktreePath: string, branch: string, sha: string): void {
  git(['checkout', '-q', '-B', branch, sha], worktreePath);
}

// `git worktree move` renames the directory and then rewrites the worktree's
// gitdir file in the mirror. A `git worktree prune` that runs in between sees a
// worktree whose directory is gone and removes its administrative directory:
// with six prune loops running, 5 of 600 moved worktrees were lost that way.
// Prune skips locked worktrees, so the move runs under a lock, which also keeps
// a killed move repairable (`git worktree repair`). The lock reason says whose
// lock it is: a process killed before the unlock leaves the lock behind, and
// whoever finds it later can tell from the reason that the owner is gone.
export function moveWorktree(mirror: string, from: string, to: string, lockReason: string): void {
  // Like mv, `git worktree move` moves into a directory that exists, which would be the wrong place.
  if (existsSync(to)) {
    throw gitError(`Cannot move a worktree onto a path that exists: ${to}`, undefined, { from, to });
  }
  git(['--git-dir', mirror, 'worktree', 'lock', '--reason', lockReason, from]);
  let at = from;
  try {
    git(['--git-dir', mirror, 'worktree', 'move', '-f', '-f', from, to]);
    at = to;
  } finally {
    unlockWorktree(mirror, at);
  }
}

export interface LockedWorktree {
  path: string;
  reason: string;
}

// The worktrees of a mirror that carry a lock, with the reason each was locked
// for, read from the mirror's administrative directories (`worktrees/<name>/locked`
// holds the reason, `worktrees/<name>/gitdir` the path of the worktree's `.git`
// file; the path is where Git has the worktree registered, which need not
// exist). Git prints lock reasons in `worktree list --porcelain` only from 2.31.
export function lockedWorktrees(mirror: string): LockedWorktree[] {
  const administrative = path.join(mirror, 'worktrees');
  const locked: LockedWorktree[] = [];
  for (const name of safeReaddir(administrative)) {
    const reason = safeRead(path.join(administrative, name, 'locked'));
    const gitdir = safeRead(path.join(administrative, name, 'gitdir'));
    if (reason !== null && gitdir !== null) {
      locked.push({ path: path.dirname(gitdir.trim()), reason: reason.trim() });
    }
  }
  return locked;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function safeRead(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// A failure to unlock (the worktree is gone, or was not locked) changes nothing for the caller.
export function unlockWorktree(mirror: string, worktreePath: string): void {
  git(['--git-dir', mirror, 'worktree', 'unlock', worktreePath], undefined, true);
}

export interface WorktreeHead {
  commit: string | null;
  branch: string | null;
}

export function worktreeHead(worktreePath: string): WorktreeHead {
  const commit = git(['rev-parse', '--verify', '-q', 'HEAD'], worktreePath, true);
  const branch = git(['branch', '--show-current'], worktreePath, true);
  return {
    commit: commit.status === 0 ? commit.stdout.trim() : null,
    branch: branch.status === 0 && branch.stdout.trim() ? branch.stdout.trim() : null
  };
}

// Same listing as the end plan: tracked changes, untracked files and ignored
// files all count, because a task worktree must start without any.
export function worktreeCleanliness(worktreePath: string): 'clean' | 'dirty' | 'status-failed' {
  // No file system monitor: one started for a pool tree would watch a path that is about to move.
  const status = git(['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'], worktreePath, true);
  if (status.status !== 0) {
    return 'status-failed';
  }
  return status.stdout.length === 0 ? 'clean' : 'dirty';
}

export interface TreeStats {
  files: number;
  bytes: number;
}

// Entries and apparent size (summed blob sizes) of a commit's tree, read from
// the object database alone, so it needs no checkout.
export function commitTreeStats(mirror: string, commit: string): TreeStats {
  // The listing of a repo with a million files is far beyond the default output limit.
  const listing = run('git', ['--git-dir', mirror, 'ls-tree', '-r', '-l', '-z', commit], { maxBufferBytes: 1024 * 1024 * 1024 }).stdout;
  let files = 0;
  let bytes = 0;
  for (const record of listing.split('\0')) {
    const size = /^\d+ \w+ [0-9a-f]+ +(\d+|-)\t/.exec(record);
    if (size) {
      files += 1;
      bytes += size[1] === '-' ? 0 : Number(size[1]);
    }
  }
  return { files, bytes };
}

// Number of paths that differ between two commits, which is what an in-place
// switch pays for. Stops reading at `limit` paths: Infinity means more than
// that, or a commit that the mirror does not have.
export function changedPathCount(mirror: string, from: string, to: string, limit: number): number {
  const diff = run('git', ['--git-dir', mirror, 'diff-tree', '-r', '--name-only', '--no-renames', '-z', from, to], {
    allowFailure: true,
    maxBufferBytes: Math.max(4096, (limit + 1) * 1024)
  });
  if (diff.status !== 0 || diff.outputLimitExceeded) {
    return Number.POSITIVE_INFINITY;
  }
  const count = diff.stdout.split('\0').length - 1;
  return count > limit ? Number.POSITIVE_INFINITY : count;
}
