import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchBaseRef } from './base-ref.js';
import { mirrorPath } from './cache.js';
import { readCheckoutWorkers } from './config.js';
import { errorSummary, gitError, validationError } from './errors.js';
import { ensureDir, exists } from './fsutil.js';
import { expectedOrigin } from './materialization.js';
import { rootPaths } from './paths.js';
import { poolDriftLimit, readPoolConfig, resolvePoolRepo, type PoolRepoConfig, type ResolvedPoolRepo } from './pool-config.js';
import {
  acquirePoolLock,
  applyPoolCleanup,
  claimReady,
  discardClaim,
  discardTree,
  listPool,
  newEntryId,
  planPoolCleanup,
  poolClaimLocks,
  poolLockLive,
  poolPaths,
  publishEntry,
  readPoolLockOwner,
  readPoolState,
  releaseClaim,
  writePoolState,
  type PoolPaths,
  type PoolState
} from './pool-store.js';
import { readRegistry, requireRepo, resolveRepoSource } from './registry.js';
import type { RepoRegistryEntry } from './types.js';
import {
  addPoolWorktree,
  changedPathCount,
  commitTreeStats,
  refreshWorktreeIndex,
  switchWorktreeDetached,
  worktreeCleanliness,
  type TreeStats
} from './worktree.js';

export interface PoolFillOptions {
  // Pause between the checkout and the index refresh, so that the files are no
  // longer racily clean when their stat data is recorded.
  settleMs?: number;
}

export interface PoolRepoFill {
  repo: string;
  status: 'ok' | 'failed' | 'busy' | 'disabled' | 'skipped' | 'spawned' | 'running';
  reason: string | null;
  followed: PoolState['followed'];
  built: Array<{ id: string; commit: string; bytes: number; ms: number }>;
  advanced: Array<{ id: string; from: string; to: string; changedPaths: number }>;
  discarded: Array<{ id: string; reason: string }>;
  cleaned: Array<{ kind: string; id: string }>;
  degraded: 'disk-cap' | null;
  error: string | null;
}

export function emptyRepoFill(repo: string, status: PoolRepoFill['status'], reason: string | null = null): PoolRepoFill {
  return { repo, status, reason, followed: null, built: [], advanced: [], discarded: [], cleaned: [], degraded: null, error: null };
}

interface FillContext {
  repo: string;
  settings: ResolvedPoolRepo;
  paths: PoolPaths;
  mirror: string;
  origin: string;
  workers: number;
  settleMs: number;
  state: PoolState;
  followed: NonNullable<PoolState['followed']>;
  result: PoolRepoFill;
}

async function pause(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// Brings one repo's pool to its configured shape: removes leftovers, advances
// entries to the followed base (or replaces them when that fails or the base is
// too far away), then builds what is missing, up to the disk cap. Only one
// process does this per repo at a time; a second one reports `busy`.
async function fillRepo(root: string, repo: string, options: PoolFillOptions): Promise<PoolRepoFill> {
  const configured = (await readPoolConfig(root)).repos[repo];
  if (!configured || configured.depth === 0) {
    return emptyRepoFill(repo, 'disabled', configured ? 'depth-0' : 'not-configured');
  }
  const entry = requireRepo(await readRegistry(root), repo);
  const mirror = mirrorPath(root, repo);
  if (!(await exists(mirror))) {
    return emptyRepoFill(repo, 'skipped', 'mirror-missing');
  }
  const paths = poolPaths(root, repo);
  const lock = await acquirePoolLock(paths);
  if (!lock) {
    return emptyRepoFill(repo, 'busy', 'fill-running');
  }
  try {
    return await fillLocked(root, repo, configured, entry, paths, options);
  } finally {
    await lock.release();
  }
}

async function fillLocked(
  root: string,
  repo: string,
  configured: PoolRepoConfig,
  entry: RepoRegistryEntry,
  paths: PoolPaths,
  options: PoolFillOptions
): Promise<PoolRepoFill> {
  const mirror = mirrorPath(root, repo);
  const result = emptyRepoFill(repo, 'ok');
  const state = await readPoolState(paths);
  // Whoever held the lock before has ended, so a build it left unfinished is dead.
  state.building = null;
  try {
    // A rename moves a tree only within one filesystem: entries built elsewhere could never become task checkouts.
    if ((await fs.stat(paths.dir)).dev !== (await fs.stat(rootPaths(root).tasks)).dev) {
      throw validationError(
        'The pool and the tasks directory are on different filesystems.',
        'A pool entry is moved into a task by a rename, which cannot cross filesystems. Keep cache/ and tasks/ of the agent root on one filesystem.',
        { pool: paths.dir, tasks: rootPaths(root).tasks }
      );
    }
    const settings = resolvePoolRepo(repo, configured, entry);
    const origin = expectedOrigin(await resolveRepoSource(repo, entry));
    const cleanup = planPoolCleanup(paths, await listPool(paths), state, poolClaimLocks(mirror));
    await applyPoolCleanup(paths, mirror, cleanup, 'sync');
    result.cleaned = cleanup.map(({ kind, id }) => ({ kind, id }));
    const storage = rootPaths(root).storage;
    const base = fetchBaseRef(mirror, origin, settings.baseRef, `${storage.refNamespace}pool/${repo}`, storage.mirrorRemote);
    state.followed = { baseRef: base.baseRef, sha: base.sha, resolvedAt: new Date().toISOString() };
    const context: FillContext = {
      repo,
      settings,
      paths,
      mirror,
      origin,
      workers: await readCheckoutWorkers(root),
      settleMs: options.settleMs ?? 1100,
      state,
      followed: state.followed,
      result
    };
    await maintainEntries(context);
    await buildMissing(context);
  } catch (error) {
    result.status = 'failed';
    result.error = errorSummary(error);
  }
  state.building = null;
  state.lastFill = {
    at: new Date().toISOString(),
    status: result.status === 'failed' ? 'failed' : 'ok',
    built: result.built.length,
    advanced: result.advanced.length,
    discarded: result.discarded.length,
    degraded: result.degraded,
    error: result.error
  };
  result.followed = state.followed;
  await writePoolState(paths, state);
  return result;
}

// Entries above the depth go first (oldest first). Every other entry that is not
// at the followed base is advanced to it in place, which rewrites only the paths
// that differ; one that is too far away, or that fails to advance, is replaced.
async function maintainEntries(context: FillContext): Promise<void> {
  const { paths, mirror, settings, followed, result } = context;
  const entries = (await listPool(paths)).ready.sort((a, b) => a.meta.builtAt.localeCompare(b.meta.builtAt));
  const excess = Math.max(0, entries.length - settings.depth);
  for (const [index, entry] of entries.entries()) {
    let reason: string | null = null;
    let changed = 0;
    if (index < excess) {
      reason = 'excess';
    } else if (entry.meta.commit === followed.sha) {
      continue;
    } else {
      const limit = poolDriftLimit(entry.meta.trackedFiles, settings.maxDriftPercent);
      changed = changedPathCount(mirror, entry.meta.commit, followed.sha, limit);
      reason = changed > limit ? 'too-far' : null;
    }
    // A start that took the entry first has it now.
    const claim = await claimReady(paths, entry.id);
    if (!claim) {
      continue;
    }
    if (reason === null) {
      try {
        switchWorktreeDetached(claim.worktree, followed.sha, context.workers);
        await settle(context, claim.worktree, followed.sha);
        const stats = commitTreeStats(mirror, followed.sha);
        await releaseClaim(paths, claim, {
          ...entry.meta,
          commit: followed.sha,
          baseRef: followed.baseRef,
          advancedAt: new Date().toISOString(),
          trackedFiles: stats.files,
          bytes: stats.bytes
        });
        result.advanced.push({ id: entry.id, from: entry.meta.commit, to: followed.sha, changedPaths: changed });
        continue;
      } catch {
        reason = 'advance-failed';
      }
    }
    await discardClaim(paths, mirror, claim, 'sync');
    result.discarded.push({ id: entry.id, reason });
  }
}

// The state of a pool tree after a checkout: index stat data recorded, and a
// check that the tree is exactly the commit. A repo whose fresh checkout is not
// clean (a Git filter, line-ending rules) could never hand out clean entries.
async function settle(context: FillContext, worktree: string, commit: string): Promise<void> {
  await pause(context.settleMs);
  refreshWorktreeIndex(worktree);
  if (worktreeCleanliness(worktree) !== 'clean') {
    throw gitError(
      `A fresh checkout of ${context.repo} at ${commit} is not clean.`,
      'A Git filter, line-ending or .gitattributes setting makes the checkout differ from the commit; the pool cannot serve this repo until that is fixed.',
      { repo: context.repo, commit, worktree }
    );
  }
}

async function buildMissing(context: FillContext): Promise<void> {
  const { paths, mirror, settings, followed, result } = context;
  const maxBytes = settings.maxBytes as number;
  for (;;) {
    const ready = (await listPool(paths)).ready;
    if (ready.length >= settings.depth) {
      return;
    }
    const stats = commitTreeStats(mirror, followed.sha);
    if (ready.reduce((sum, entry) => sum + entry.meta.bytes, 0) + stats.bytes > maxBytes) {
      result.degraded = 'disk-cap';
      return;
    }
    await buildEntry(context, stats);
  }
}

async function buildEntry(context: FillContext, stats: TreeStats): Promise<void> {
  const { paths, mirror, repo, followed, state, result } = context;
  const id = newEntryId();
  const worktree = path.join(paths.worktrees, id);
  const started = Date.now();
  state.building = { id, pid: process.pid, startedAt: new Date(started).toISOString() };
  await writePoolState(paths, state);
  try {
    await ensureDir(paths.worktrees);
    addPoolWorktree({ mirror, repoName: repo, worktreePath: worktree, sha: followed.sha, origin: context.origin, checkoutWorkers: context.workers });
    await settle(context, worktree, followed.sha);
    await publishEntry(paths, {
      schemaVersion: 1,
      id,
      commit: followed.sha,
      baseRef: followed.baseRef,
      builtAt: new Date().toISOString(),
      advancedAt: null,
      trackedFiles: stats.files,
      bytes: stats.bytes
    });
  } catch (error) {
    await discardTree(paths, mirror, worktree, 'sync');
    throw error;
  }
  state.building = null;
  await writePoolState(paths, state);
  result.built.push({ id, commit: followed.sha, bytes: stats.bytes, ms: Date.now() - started });
}

// Fills the pools of the named repos, or of every repo that has one configured.
export async function fillPool(root: string, repoNames: string[], options: PoolFillOptions = {}): Promise<{ repos: PoolRepoFill[] }> {
  const repos = [];
  for (const repo of await poolTargets(root, repoNames)) {
    repos.push(await fillRepo(root, repo, options));
  }
  return { repos };
}

// Named repos must be registered; without names, every repo with depth above 0.
export async function poolTargets(root: string, repoNames: string[]): Promise<string[]> {
  if (repoNames.length === 0) {
    return Object.entries((await readPoolConfig(root)).repos).filter(([, config]) => config.depth > 0).map(([repo]) => repo);
  }
  const registry = await readRegistry(root);
  for (const repo of repoNames) {
    requireRepo(registry, repo);
  }
  return [...new Set(repoNames)];
}

// Whether a worker is filling this repo right now.
export async function poolFillRunning(root: string, repo: string): Promise<boolean> {
  return poolLockLive(await readPoolLockOwner(poolPaths(root, repo)));
}
