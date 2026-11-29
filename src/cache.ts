import fs from 'node:fs/promises';
import path from 'node:path';
import { configError, gitError, validationError } from './errors.js';
import { dirSize, ensureDir, exists, readJson, removePath, writeJson } from './fsutil.js';
import { rootPaths } from './paths.js';
import { poolPaths, purgePool } from './pool-store.js';
import { resolveRepoSource } from './registry.js';
import { repoUsesMirror } from './materialization.js';
import { rewrittenRemoteUrl } from './remote-url.js';
import { git } from './shell.js';
import type { RepoRegistryEntry, ResolvedRepoSource } from './types.js';
import { cliName } from './distribution.js';

interface LastFetchEntry {
  last_fetch_at: string;
  last_fetch_status: string;
  canonical: string;
  source: string;
  source_type: string;
}

type LastFetch = Record<string, LastFetchEntry>;

interface LockOwner {
  pid: number;
  at: string;
}

const LOCK_TIMEOUT_MS = 60_000;
const LOCK_STALE_TTL_MS = 5 * 60 * 1000;

// The mirror's own fetch remote has a private name (`<slug>-source`, fixed per
// agent root by its storage slug). `origin` is deliberately left unused inside the
// mirror so worktrees can own it cleanly (see normalizeMirrorRemote).

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* c8 ignore next - EPERM means the process exists but we lack permission to signal it; treat as alive. */
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readLockOwner(lockDir: string): Promise<LockOwner | null> {
  try {
    const raw = await fs.readFile(path.join(lockDir, 'owner'), 'utf8');
    const [pidLine, atLine] = raw.split('\n');
    const pid = Number.parseInt(pidLine, 10);
    if (!Number.isFinite(pid)) {
      return null;
    }
    return { pid, at: atLine ?? '' };
  } catch {
    return null;
  }
}

async function tryReapStaleLock(lockDir: string): Promise<boolean> {
  const owner = await readLockOwner(lockDir);
  if (!owner) {
    await fs.rm(lockDir, { recursive: true, force: true });
    return true;
  }
  const parsed = Date.parse(owner.at);
  const ageMs = Number.isFinite(parsed) ? Date.now() - parsed : Number.POSITIVE_INFINITY;
  if (ageMs < LOCK_STALE_TTL_MS && isProcessAlive(owner.pid)) {
    return false;
  }
  await fs.rm(lockDir, { recursive: true, force: true });
  return true;
}

async function acquireLock(lockDir: string, timeoutMs = LOCK_TIMEOUT_MS): Promise<() => Promise<void>> {
  await ensureDir(path.dirname(lockDir));
  const deadline = Date.now() + timeoutMs;
  let reapAttempted = false;
  while (true) {
    try {
      await fs.mkdir(lockDir);
      const ownerPath = path.join(lockDir, 'owner');
      const ownerStage = path.join(lockDir, `owner.tmp-${process.pid}`);
      try {
        await fs.writeFile(ownerStage, `${process.pid}\n${new Date().toISOString()}\n`);
        await fs.rename(ownerStage, ownerPath);
        /* c8 ignore next 4 - lockDir is freshly created and writable; an owner-stage write/rename failure inside it can only happen under unusual fs errors that are not reproducible from userland. */
      } catch (ownerError) {
        await fs.rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
        throw ownerError;
      }
      return async () => {
        await fs.rm(lockDir, { recursive: true, force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      if (!reapAttempted) {
        reapAttempted = true;
        if (await tryReapStaleLock(lockDir)) {
          continue;
        }
      }
      if (Date.now() > deadline) {
        const owner = await readLockOwner(lockDir);
        throw gitError(
          `Timed out waiting for lock: ${lockDir}`,
          `Run ${cliName()} cache unlock <repo> after confirming the owner process is gone (see docs/operations.md > Recovery > Stale cache lock).`,
          { lockDir, owner }
        );
      }
      await sleep(250);
    }
  }
}

export function mirrorPath(root: string, repoName: string): string {
  return path.join(rootPaths(root).mirrors, `${repoName}.git`);
}

// The bare mirror is created by `git clone --mirror`, which leaves a remote
// named `origin` carrying remote.origin.mirror=true and the destructive
// remote.origin.fetch=+refs/*:refs/*. The worktree backend adds task worktrees
// off this bare repo, and every worktree inherits the mirror's shared remote
// config. git cannot remove a lower-scope multivar (remote.origin.url,
// remote.origin.fetch) from a higher scope, so a per-worktree override merges
// with -- rather than replaces -- the inherited value. Left as-is, a worktree's
// `origin` gets two URLs (the shared local source plus the per-worktree git_url):
// `git push` fans out to BOTH, silently pushing task work back into the user's
// local source, and `git remote get-url origin` reports the wrong one. The
// inherited +refs/*:refs/* refspec additionally makes `git fetch --prune` fight
// the checked-out task branch.
//
// Renaming the mirror's own remote to a private name frees `origin` so each
// worktree owns a single-URL `origin` (pointing at git_url) at worktree scope,
// exactly like an ordinary checkout. The private remote keeps safe, non-mirror
// semantics so the maintenance `git fetch --prune` only prunes
// refs/remotes/<private>/* -- never the product's own refs/heads/task/* task
// branches or refs/<slug>/* base refs. The mirror stays a valid object cache
// for task worktrees. The migration is idempotent:
// mirrors created before this change are renamed on the next ensureMirror call,
// and the function converges from every remote-name state (only origin, only
// <slug>-source, both, or neither).
function normalizeMirrorRemote(mirror: string, mirrorRemote: string): void {
  const hasOrigin = git(['-C', mirror, 'config', '--get', 'remote.origin.url'], undefined, true).status === 0;
  const hasMirrorRemote = git(['-C', mirror, 'config', '--get', `remote.${mirrorRemote}.url`], undefined, true).status === 0;
  if (hasOrigin) {
    if (hasMirrorRemote) {
      // Unreachable from normal flows, but a mirror could carry BOTH remotes
      // (e.g. an interrupted migration or manual edit). <slug>-source is the
      // canonical one, so drop the stray origin instead of renaming onto it --
      // `git remote rename origin <slug>-source` would fail ("remote already
      // exists"). This keeps the function idempotent from the both-remotes state.
      git(['-C', mirror, 'remote', 'remove', 'origin']);
    } else {
      // Reset the mirror clone's destructive `+refs/*:refs/*` refspec to the
      // standard remote-tracking form before renaming so `git remote rename`
      // rewrites it in place instead of emitting the harmless but noisy
      // "warning: Not updating non-default fetch refspec +refs/*:refs/*". The
      // resulting config is unchanged: rename yields
      // `+refs/heads/*:refs/remotes/<slug>-source/*`, which the --replace-all
      // below reasserts anyway.
      git(['-C', mirror, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
      git(['-C', mirror, 'remote', 'rename', 'origin', mirrorRemote]);
    }
  }
  // Only (re)assert safe semantics on a mirror that actually carries our remote.
  // A url-less bare dir is a corrupt state that the source-check surfaces; do not
  // fabricate a partial remote for it here.
  if (git(['-C', mirror, 'config', '--get', `remote.${mirrorRemote}.url`], undefined, true).status === 0) {
    git(['-C', mirror, 'config', `remote.${mirrorRemote}.mirror`, 'false']);
    git(['-C', mirror, 'config', '--replace-all', `remote.${mirrorRemote}.fetch`, `+refs/heads/*:refs/remotes/${mirrorRemote}/*`]);
    // Git LFS derives its endpoint from `origin` unless told otherwise, and the mirror has no `origin` any more: a task
    // worktree is checked out (and its LFS files smudged) before it gets an `origin` of its own, so without this the
    // checkout of an LFS repository fails with `batch request: missing protocol: "origin.git/info/lfs"`.
    git(['-C', mirror, 'config', '--replace-all', 'remote.lfsdefault', mirrorRemote]);
  }
}

export async function readLastFetch(root: string): Promise<LastFetch> {
  return readJson<LastFetch>(rootPaths(root).lastFetch, {});
}

async function writeLastFetch(root: string, metadata: LastFetch): Promise<void> {
  await writeJson(rootPaths(root).lastFetch, metadata);
}

export async function ensureMirror(
  root: string,
  repoName: string,
  source: ResolvedRepoSource,
  freshnessWindowSeconds = 300
): Promise<{ mirror: string; lastFetchAt: string | null; status: string }> {
  const paths = rootPaths(root);
  const mirrorRemote = paths.storage.mirrorRemote;
  await ensureDir(paths.mirrors);
  await ensureDir(paths.locks);
  await ensureDir(paths.metadata);
  const mirror = mirrorPath(root, repoName);
  const lock = await acquireLock(path.join(paths.locks, `${repoName}.lock`));
  try {
    const metadata = await readLastFetch(root);
    const last = metadata[repoName];
    const isFresh =
      last?.last_fetch_status === 'ok' &&
      last.source === source.value &&
      Date.now() - Date.parse(last.last_fetch_at) < freshnessWindowSeconds * 1000;

    if (await exists(mirror)) {
      const bare = git(['-C', mirror, 'rev-parse', '--is-bare-repository'], undefined, true);
      if (bare.status !== 0 || bare.stdout.trim() !== 'true') {
        throw gitError(`Mirror exists but is not a bare repository: ${mirror}`);
      }
      normalizeMirrorRemote(mirror, mirrorRemote);
      const remote = git(['-C', mirror, 'remote', 'get-url', mirrorRemote], undefined, true);
      if (remote.status !== 0 || remote.stdout.trim() !== rewrittenRemoteUrl(source.value, mirror)) {
        throw gitError(
          'Mirror source does not match registry entry.',
          `See docs/operations.md > Recovery > Mirror source mismatch. End active tasks and run ${cliName()} cache rebuild <repo> --execute, or update the mirror remote URL with \`git -C <mirror> remote set-url ${mirrorRemote} <new-source>\` and rerun the command.`,
          {
            repo: repoName,
            mirror,
            expected: source.value,
            actual: remote.stdout.trim() || null
          }
        );
      }
      if (isFresh) {
        return { mirror, lastFetchAt: last.last_fetch_at, status: 'fresh' };
      }
      const fetch = git(['-C', mirror, 'fetch', '--quiet', '--prune', mirrorRemote], undefined, true);
      const now = new Date().toISOString();
      metadata[repoName] = {
        last_fetch_at: now,
        last_fetch_status: fetch.status === 0 ? 'ok' : 'failed',
        canonical: source.canonical,
        source: source.value,
        source_type: source.type
      };
      await writeLastFetch(root, metadata);
      if (fetch.status !== 0) {
        return { mirror, lastFetchAt: now, status: 'stale-fetch-failed' };
      }
      return { mirror, lastFetchAt: now, status: 'fetched' };
    }

    git(['clone', '--mirror', source.value, mirror]);
    git(['-C', mirror, 'config', 'gc.auto', '0']);
    git(['-C', mirror, 'config', 'maintenance.auto', 'false']);
    git(['-C', mirror, 'config', 'gc.pruneExpire', 'never']);
    normalizeMirrorRemote(mirror, mirrorRemote);
    const now = new Date().toISOString();
    metadata[repoName] = {
      last_fetch_at: now,
      last_fetch_status: 'ok',
      canonical: source.canonical,
      source: source.value,
      source_type: source.type
    };
    await writeLastFetch(root, metadata);
    return { mirror, lastFetchAt: now, status: 'initialized' };
  } finally {
    await lock();
  }
}

export async function inspectCache(root: string): Promise<Array<Record<string, unknown>>> {
  const paths = rootPaths(root);
  const lastFetch = await readLastFetch(root);
  const active = await activeMirrorReferences(root);
  if (!(await exists(paths.mirrors))) {
    return [];
  }
  const result: Array<Record<string, unknown>> = [];
  for (const entry of await fs.readdir(paths.mirrors, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.git')) {
      continue;
    }
    const repo = entry.name.replace(/\.git$/, '');
    const mirror = path.join(paths.mirrors, entry.name);
    result.push({
      repo,
      mirror,
      bytes: await dirSize(mirror),
      lastFetch: lastFetch[repo] || null,
      activeTasks: active[mirror] || []
    });
  }
  return result;
}

export async function activeMirrorReferences(root: string): Promise<Record<string, string[]>> {
  const { readManifest } = await import('./manifest.js');
  const paths = rootPaths(root);
  const refs: Record<string, string[]> = {};
  if (!(await exists(paths.tasks))) {
    return refs;
  }
  for (const entry of await fs.readdir(paths.tasks, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.includes('.terminating-')) {
      continue;
    }
    const taskRoot = path.join(paths.tasks, entry.name);
    if (!(await exists(path.join(taskRoot, 'context', 'manifest.yaml')))) {
      continue;
    }
    let manifest;
    try {
      manifest = await readManifest(taskRoot);
    } catch {
      // A single corrupted manifest must not block cache inspect / cache rebuild for the rest of the workspace.
      // Skip this task; doctor and status are the right tools to repair the broken task.
      continue;
    }
    for (const repo of Object.values(manifest.repos)) {
      if (!repoUsesMirror(repo)) {
        continue;
      }
      refs[repo.cache] = [...(refs[repo.cache] || []), taskRoot];
    }
  }
  return refs;
}

export async function unlockCache(
  root: string,
  repoName: string,
  options: { force?: boolean } = {}
): Promise<Record<string, unknown>> {
  const paths = rootPaths(root);
  const lockDir = path.join(paths.locks, `${repoName}.lock`);
  if (!(await exists(lockDir))) {
    return { repo: repoName, lockDir, removed: false, reason: 'no-lock' };
  }
  const owner = await readLockOwner(lockDir);
  const alive = owner ? isProcessAlive(owner.pid) : false;
  if (alive && !options.force) {
    throw validationError(
      `Cache lock owner is still alive: ${repoName}`,
      'Pass --force after confirming the owner process is gone, or wait for the owner to release the lock.',
      { repo: repoName, lockDir, owner }
    );
  }
  await fs.rm(lockDir, { recursive: true, force: true });
  return { repo: repoName, lockDir, removed: true, owner, forced: Boolean(options.force) };
}

export async function rebuildCache(
  root: string,
  repoName: string,
  entry: RepoRegistryEntry,
  execute: boolean
): Promise<Record<string, unknown>> {
  const mirror = mirrorPath(root, repoName);
  const source = await resolveRepoSource(repoName, entry);
  const active = await activeMirrorReferences(root);
  if ((active[mirror] || []).length > 0) {
    throw validationError(`Mirror is still referenced by active tasks: ${repoName}`, undefined, {
      activeTasks: active[mirror]
    });
  }
  if (!execute) {
    return { repo: repoName, mirror, source, dryRun: true };
  }
  // Pool entries are worktrees of this mirror and cannot outlive it.
  await purgePool(poolPaths(root, repoName), mirror);
  await removePath(mirror);
  const fetched = await ensureMirror(root, repoName, source, 0);
  return { repo: repoName, mirror, dryRun: false, fetched };
}

export async function cacheGc(root: string): Promise<Record<string, unknown>> {
  const mirrors = await inspectCache(root);
  return {
    destructivePrune: false,
    mirrors,
    message: 'Phase 1 cache gc is conservative and does not prune Git objects.'
  };
}

export async function fetchRegisteredCache(
  root: string,
  repoName: string,
  entry: RepoRegistryEntry
): Promise<Record<string, unknown>> {
  if (!entry) {
    throw configError(`Repo not registered: ${repoName}`);
  }
  return ensureMirror(root, repoName, await resolveRepoSource(repoName, entry), 0);
}
