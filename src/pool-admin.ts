import fs from 'node:fs/promises';
import { mirrorPath } from './cache.js';
import { exists } from './fsutil.js';
import { processAlive } from './hooks-process.js';
import { rootPaths } from './paths.js';
import {
  assertPoolRepoName,
  poolDriftLimit,
  readPoolConfig,
  resolvePoolRepo,
  setPoolRepo,
  type PoolSetInput,
  type ResolvedPoolRepo
} from './pool-config.js';
import { dispatchPoolWorkers, kickPoolFill } from './pool-dispatch.js';
import { emptyRepoFill, poolTargets, type PoolRepoFill } from './pool-fill.js';
import {
  applyPoolCleanup,
  claimReady,
  discardClaim,
  listPool,
  planPoolCleanup,
  poolClaimLocks,
  poolLockLive,
  poolPaths,
  readPoolLockOwner,
  readPoolState,
  type PoolCleanup,
  type PoolState
} from './pool-store.js';
import { readRegistry, requireRepo } from './registry.js';
import { changedPathCount } from './worktree.js';

export interface PoolEntryStatus {
  id: string;
  commit: string;
  baseRef: string;
  builtAt: string;
  advancedAt: string | null;
  bytes: number;
  trackedFiles: number;
  path: string;
  // Paths between the entry and the followed base; null when that is unknown or
  // beyond the drift limit.
  behindPaths: number | null;
  claimable: boolean;
  problems: string[];
}

export interface PoolRepoStatus {
  repo: string;
  registered: boolean;
  enabled: boolean;
  config: ResolvedPoolRepo | null;
  followed: PoolState['followed'];
  entries: {
    ready: PoolEntryStatus[];
    claimed: Array<{ id: string; pid: number; claimedAt: string; alive: boolean }>;
    building: { id: string; pid: number; startedAt: string } | null;
  };
  bytes: { used: number; cap: number | null };
  fill: { running: boolean; pid: number | null; startedAt: string | null; last: PoolState['lastFill'] };
  degraded: 'disk-cap' | null;
  // What `pool prune --execute` would remove as leftovers.
  cleanup: Array<{ kind: string; id: string; path: string; reason: string }>;
}

// The repos a status or prune looks at: the named ones, or every repo that has a
// pool configured or on disk.
async function inspectedRepos(root: string, repoNames: string[]): Promise<string[]> {
  for (const repo of repoNames) {
    assertPoolRepoName(repo);
  }
  if (repoNames.length > 0) {
    return [...new Set(repoNames)];
  }
  const stored = await fs.readdir(rootPaths(root).pool, { withFileTypes: true }).then(
    (entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    () => [] as string[]
  );
  return [...new Set([...Object.keys((await readPoolConfig(root)).repos), ...stored])].sort();
}

async function loadRepo(root: string, repo: string): Promise<{ registered: boolean; settings: ResolvedPoolRepo | null }> {
  const configured = (await readPoolConfig(root)).repos[repo];
  const entry = (await readRegistry(root)).repos[repo];
  return { registered: entry !== undefined, settings: configured ? resolvePoolRepo(repo, configured, entry) : null };
}

async function repoStatus(root: string, repo: string): Promise<PoolRepoStatus> {
  const { registered, settings } = await loadRepo(root, repo);
  const paths = poolPaths(root, repo);
  const state = await readPoolState(paths);
  const listing = await listPool(paths);
  const mirror = mirrorPath(root, repo);
  const followed = state.followed && (await exists(mirror)) ? state.followed : null;
  const ready: PoolEntryStatus[] = [];
  for (const entry of listing.ready) {
    const limit = poolDriftLimit(entry.meta.trackedFiles, settings?.maxDriftPercent);
    const behind = followed ? changedPathCount(mirror, entry.meta.commit, followed.sha, limit) : Number.POSITIVE_INFINITY;
    const problems = (await exists(entry.worktree)) ? [] : ['worktree-missing'];
    ready.push({
      id: entry.id,
      commit: entry.meta.commit,
      baseRef: entry.meta.baseRef,
      builtAt: entry.meta.builtAt,
      advancedAt: entry.meta.advancedAt,
      bytes: entry.meta.bytes,
      trackedFiles: entry.meta.trackedFiles,
      path: entry.worktree,
      behindPaths: Number.isFinite(behind) ? behind : null,
      claimable: problems.length === 0 && behind <= limit,
      problems
    });
  }
  const owner = await readPoolLockOwner(paths);
  const live = poolLockLive(owner) ? owner : null;
  const used = ready.reduce((sum, entry) => sum + entry.bytes, 0);
  const cap = settings?.maxBytes ?? null;
  return {
    repo,
    registered,
    enabled: settings !== null && settings.depth > 0,
    config: settings,
    followed,
    entries: {
      ready,
      claimed: listing.claimed.map((claim) => ({ id: claim.id, pid: claim.pid, claimedAt: new Date(claim.claimedAt).toISOString(), alive: processAlive(claim.pid) })),
      building: state.building && processAlive(state.building.pid) ? state.building : null
    },
    bytes: { used, cap },
    fill: { running: live !== null, pid: live?.pid ?? null, startedAt: live?.startedAt ?? null, last: state.lastFill },
    degraded: state.lastFill?.degraded ?? (cap !== null && used > cap ? 'disk-cap' : null),
    cleanup: planPoolCleanup(paths, listing, state, poolClaimLocks(mirror)).map(({ kind, id, path, reason }) => ({ kind, id, path, reason }))
  };
}

// Reads the pool state of each repo; nothing is written and no network is used.
export async function poolStatus(root: string, repoNames: string[]): Promise<{ repos: PoolRepoStatus[] }> {
  const repos = [];
  for (const repo of await inspectedRepos(root, repoNames)) {
    repos.push(await repoStatus(root, repo));
  }
  return { repos };
}

export interface PoolPruneItem {
  kind: string;
  id: string;
  path: string;
  bytes: number;
  reason: string;
}

export interface PoolRepoPrune {
  repo: string;
  removed: PoolPruneItem[];
  kept: string[];
}

// Removes what no process uses: leftovers of crashed fills and claims, the trash,
// and every ready entry of a repo whose pool is off or not configured. With
// `all`, the healthy ready entries of the other repos too. Without `execute` it
// only lists.
export async function prunePool(
  root: string,
  repoNames: string[],
  options: { all?: boolean; execute?: boolean; reclaimSync?: boolean }
): Promise<{ dryRun: boolean; all: boolean; repos: PoolRepoPrune[]; totals: { removed: number; bytes: number } }> {
  const all = Boolean(options.all);
  const mode = options.reclaimSync ? 'sync' : 'background';
  const repos: PoolRepoPrune[] = [];
  for (const repo of await inspectedRepos(root, repoNames)) {
    const { settings } = await loadRepo(root, repo);
    const paths = poolPaths(root, repo);
    const mirror = mirrorPath(root, repo);
    const listing = await listPool(paths);
    const cleanup: PoolCleanup[] = planPoolCleanup(paths, listing, await readPoolState(paths), poolClaimLocks(mirror));
    const disabled = !(settings && settings.depth > 0);
    // An entry without its worktree is already a leftover above; taking it as well would list and count it twice.
    const cleanedIds = new Set(cleanup.filter((item) => item.kind === 'orphan-entry').map((item) => item.id));
    const taken = (all || disabled ? listing.ready : []).filter((entry) => !cleanedIds.has(entry.id));
    const removed: PoolPruneItem[] = cleanup.map(({ kind, id, path, bytes, reason }) => ({ kind, id, path, bytes, reason }));
    for (const entry of taken) {
      removed.push({ kind: 'entry', id: entry.id, path: entry.worktree, bytes: entry.meta.bytes, reason: all ? 'all' : 'pool-disabled' });
    }
    if (options.execute) {
      await applyPoolCleanup(paths, mirror, cleanup, mode);
      for (const entry of taken) {
        // An entry that a start claimed meanwhile is that start's now.
        const claim = await claimReady(paths, entry.id);
        if (claim) {
          await discardClaim(paths, mirror, claim, mode);
        }
      }
    }
    const goneIds = new Set([...cleanedIds, ...taken.map((entry) => entry.id)]);
    repos.push({ repo, removed, kept: listing.ready.filter((entry) => !goneIds.has(entry.id)).map((entry) => entry.id) });
  }
  const items = repos.flatMap((entry) => entry.removed);
  return { dryRun: !options.execute, all, repos, totals: { removed: items.length, bytes: items.reduce((sum, item) => sum + item.bytes, 0) } };
}

// `pool set`: writes the repo's pool configuration, and starts a worker for it
// unless told not to.
export async function setPool(
  root: string,
  repo: string,
  input: PoolSetInput,
  options: { fill: boolean }
): Promise<{ repo: string; configPath: string; pool: ResolvedPoolRepo; fillDispatched: boolean }> {
  requireRepo(await readRegistry(root), repo);
  const { configPath, config } = await setPoolRepo(root, repo, input);
  const dispatched = options.fill && config.depth > 0 ? await kickPoolFill(root, [repo]) : [];
  const { settings } = await loadRepo(root, repo);
  return { repo, configPath, pool: settings as ResolvedPoolRepo, fillDispatched: dispatched.some((item) => item.status === 'spawned') };
}

// `pool fill --background`: the same worker that the automatic dispatch starts.
export async function backgroundFill(root: string, repoNames: string[]): Promise<{ repos: PoolRepoFill[] }> {
  const targets = await poolTargets(root, repoNames);
  const config = (await readPoolConfig(root)).repos;
  const enabled = targets.filter((repo) => (config[repo]?.depth ?? 0) > 0);
  const started = new Map((await dispatchPoolWorkers(root, enabled)).map((item) => [item.repo, item.status]));
  return {
    repos: targets.map((repo) => {
      const status = started.get(repo);
      return status ? emptyRepoFill(repo, status) : emptyRepoFill(repo, 'disabled', config[repo] ? 'depth-0' : 'not-configured');
    })
  };
}
