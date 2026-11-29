import fs from 'node:fs/promises';
import path from 'node:path';
import { errorSummary } from './errors.js';
import { rootStorage } from './paths.js';
import { exists } from './fsutil.js';
import { processAlive } from './hooks-process.js';
import { poolDriftLimit, readPoolConfig, type PoolRepoConfig } from './pool-config.js';
import {
  claimReady,
  discardClaim,
  listPool,
  poolLockReason,
  poolPaths,
  readPoolState,
  type ClaimedEntry,
  type PoolEntryMeta,
  type PoolPaths
} from './pool-store.js';
import {
  changedPathCount,
  configureWorktreeRepo,
  moveWorktree,
  switchWorktreeDetached,
  switchWorktreeToBranch,
  worktreeCleanliness,
  worktreeCommonDirMatches,
  worktreeHead
} from './worktree.js';

export type PoolFallbackReason =
  | 'no-ready-entry'
  | 'base-too-far'
  | 'entry-corrupt'
  | 'lost-race'
  | 'task-branch-preserved'
  | 'pool-different-volume'
  | 'pool-config-invalid'
  | 'claim-failed';

export interface PoolClaimed {
  repo: string;
  outcome: 'claimed';
  entry: string;
  poolCommit: string;
  baseSha: string;
  changedPaths: number;
  ms: { match: number; verify: number; switch: number; move: number; finish: number; total: number };
}

export interface PoolFallback {
  repo: string;
  outcome: 'fallback';
  reason: PoolFallbackReason;
  detail?: Record<string, unknown>;
}

export type PoolClaimReport = PoolClaimed | PoolFallback;

export interface PoolClaimOptions {
  root: string;
  repoName: string;
  mirror: string;
  repoPath: string;
  taskBranch: string;
  sha: string;
  origin: string;
  resetBranch: boolean;
  checkoutWorkers: number;
}

type EntryProblem = 'worktree-missing' | 'not-registered' | 'head-mismatch' | 'dirty' | 'status-failed';

// What a start can trust before it moves the tree: the files, the registration
// in the mirror, the commit and a clean status, as the entry was published.
async function entryProblem(mirror: string, worktree: string, meta: PoolEntryMeta): Promise<EntryProblem | null> {
  if (!(await exists(worktree))) {
    return 'worktree-missing';
  }
  if (!(await worktreeCommonDirMatches(worktree, mirror))) {
    return 'not-registered';
  }
  const head = worktreeHead(worktree);
  if (head.commit !== meta.commit || head.branch !== null) {
    return 'head-mismatch';
  }
  const cleanliness = worktreeCleanliness(worktree);
  return cleanliness === 'clean' ? null : cleanliness;
}

interface Candidate {
  entry: { id: string; meta: PoolEntryMeta };
  limit: number;
  changed: number;
}

interface MovedEntry {
  outcome: 'moved';
  claim: ClaimedEntry;
  candidate: Candidate;
  marks: { started: number; matched: number; verified: number; switched: number; moved: number };
}

function fallback(repo: string, reason: PoolFallbackReason, detail?: Record<string, unknown>): PoolFallback {
  return { repo, outcome: 'fallback', reason, ...(detail ? { detail } : {}) };
}

// Takes a pre-warmed worktree for the task checkout that `provisionWorktreeRepo`
// is about to create. Null: this repo has no pool, and nothing is reported. Any
// other result is reported in the command's output. The entry is switched to the
// task's base while it still sits in the pool, and moved into the task directory
// last; that move is the commit point. Everything before it, an unexpected error
// included, falls back to a normal checkout, and nothing here ever waits for
// another process.
export async function claimPoolEntry(options: PoolClaimOptions): Promise<PoolClaimReport | null> {
  const { repoName } = options;
  let settings: PoolRepoConfig | undefined;
  try {
    settings = (await readPoolConfig(options.root)).repos[repoName];
  } catch (error) {
    return fallback(repoName, 'pool-config-invalid', { error: errorSummary(error) });
  }
  if (!settings || settings.depth === 0) {
    return null;
  }
  let moved: MovedEntry | PoolFallback;
  try {
    moved = await claimAndMove(options, settings);
  } catch (error) {
    moved = fallback(repoName, 'claim-failed', { step: 'claim', error: errorSummary(error) });
  }
  return moved.outcome === 'moved' ? finishClaim(options, moved) : moved;
}

async function claimAndMove(options: PoolClaimOptions, settings: PoolRepoConfig): Promise<MovedEntry | PoolFallback> {
  const { repoName, mirror, repoPath, sha } = options;
  const started = Date.now();
  if (!options.resetBranch) {
    return fallback(repoName, 'task-branch-preserved');
  }
  const paths = poolPaths(options.root, repoName);
  const listing = await listPool(paths);
  if (listing.ready.length === 0) {
    const building = (await readPoolState(paths)).building;
    return fallback(repoName, 'no-ready-entry', { claimed: listing.claimed.length, building: building !== null && processAlive(building.pid) });
  }
  const candidates: Candidate[] = listing.ready.map((entry) => {
    const limit = poolDriftLimit(entry.meta.trackedFiles, settings.max_drift_percent);
    return { entry, limit, changed: changedPathCount(mirror, entry.meta.commit, sha, limit) };
  });
  const eligible = candidates
    .filter((candidate) => candidate.changed <= candidate.limit)
    .sort((a, b) => a.changed - b.changed || b.entry.meta.builtAt.localeCompare(a.entry.meta.builtAt));
  if (eligible.length === 0) {
    // changedPathCount stops counting at the limit, so how far over is not known.
    return fallback(repoName, 'base-too-far', { entries: candidates.map(({ entry, limit }) => ({ id: entry.id, limit })) });
  }
  // A rename moves the tree only within one filesystem.
  if ((await fs.stat(paths.ready)).dev !== (await fs.stat(path.dirname(repoPath))).dev) {
    return fallback(repoName, 'pool-different-volume');
  }
  let firstFailure: PoolFallback | null = null;
  for (const candidate of eligible) {
    const claim = await claimReady(paths, candidate.entry.id);
    if (!claim) {
      continue;
    }
    const attempt = await moveClaimed(options, paths, claim, candidate, started);
    if (attempt.outcome === 'moved') {
      return attempt;
    }
    firstFailure ??= attempt;
  }
  return firstFailure ?? fallback(repoName, 'lost-race');
}

// Checks the claimed entry, switches it to the task's base and moves it into the
// task directory. An entry that fails any of it goes to the trash: it may be
// half switched, and the pool fills up again later.
async function moveClaimed(
  options: PoolClaimOptions,
  paths: PoolPaths,
  claim: ClaimedEntry,
  candidate: Candidate,
  started: number
): Promise<MovedEntry | PoolFallback> {
  const { repoName, mirror, repoPath, sha } = options;
  const { meta } = candidate.entry;
  const failure = async (reason: 'entry-corrupt' | 'claim-failed', detail: Record<string, unknown>): Promise<PoolFallback> => {
    await discardClaim(paths, mirror, claim, 'background');
    return fallback(repoName, reason, { entry: claim.id, ...detail });
  };
  const matched = Date.now();
  const problem = await entryProblem(mirror, claim.worktree, meta);
  if (problem) {
    return failure('entry-corrupt', { problem });
  }
  const verified = Date.now();
  try {
    if (meta.commit !== sha) {
      switchWorktreeDetached(claim.worktree, sha, options.checkoutWorkers);
    }
  } catch (error) {
    return failure('claim-failed', { step: 'switch', error: errorSummary(error) });
  }
  const switched = Date.now();
  try {
    moveWorktree(mirror, claim.worktree, repoPath, poolLockReason(repoName, claim, rootStorage(options.root).lockReasonPrefix));
  } catch (error) {
    return failure('claim-failed', { step: 'move', error: errorSummary(error) });
  }
  return { outcome: 'moved', claim, candidate, marks: { started, matched, verified, switched, moved: Date.now() } };
}

// The tree now belongs to the task. From here on a failure is the same failure a
// `worktree add` would have had, and a resume of the task recovers from it.
async function finishClaim(options: PoolClaimOptions, entry: MovedEntry): Promise<PoolClaimed> {
  const { repoName, repoPath, sha } = options;
  const { claim, candidate, marks } = entry;
  switchWorktreeToBranch(repoPath, options.taskBranch, sha);
  configureWorktreeRepo(repoName, repoPath, options.origin);
  await fs.rm(claim.claimPath, { force: true });
  const finished = Date.now();
  return {
    repo: repoName,
    outcome: 'claimed',
    entry: claim.id,
    poolCommit: candidate.entry.meta.commit,
    baseSha: sha,
    changedPaths: candidate.changed,
    ms: {
      match: marks.matched - marks.started,
      verify: marks.verified - marks.matched,
      switch: marks.switched - marks.verified,
      move: marks.moved - marks.switched,
      finish: finished - marks.moved,
      total: finished - marks.started
    }
  };
}
