import path from 'node:path';
import { ensureMirror } from './cache.js';
import { isCliError, validationError } from './errors.js';
import { exists } from './fsutil.js';
import { readRegistry, resolveRepoSource } from './registry.js';
import { git } from './shell.js';
import type { RepoRegistryEntry } from './types.js';
import { cliName } from './distribution.js';

export type LocalPullStatus = 'pulled' | 'skipped' | 'failed';

export type LocalPullReason =
  | 'no-local-path'
  | 'not-git-worktree'
  | 'detached'
  | 'no-upstream'
  | 'dirty'
  | 'fetch-failed'
  | 'non-ff';

export interface LocalPullResult {
  status: LocalPullStatus;
  reason: LocalPullReason | null;
  localPath: string | null;
  branch: string | null;
  upstream: string | null;
  before: string | null;
  after: string | null;
  stderr: string | null;
}

export type MirrorFetchStatus = 'fetched' | 'fresh' | 'stale-fetch-failed' | 'initialized' | 'failed';

export interface MirrorFetchError {
  code: string;
  message: string;
}

export interface MirrorFetchResult {
  status: MirrorFetchStatus;
  mirror: string | null;
  lastFetchAt: string | null;
  error: MirrorFetchError | null;
}

export interface RepoPullEntry {
  repo: string;
  localPull: LocalPullResult;
  mirrorFetch: MirrorFetchResult;
}

export interface RepoPullSummary {
  total: number;
  localPulled: number;
  localSkipped: number;
  localFailed: number;
  mirrorFetched: number;
  mirrorFailed: number;
}

export interface RepoPullResult {
  repos: RepoPullEntry[];
  summary: RepoPullSummary;
}

function captureFailureStderr(result: { stderr: string }): string | null {
  /* c8 ignore next - git fetch/merge failures always populate stderr; the empty-stderr branch is a defensive guard for launchers that swallow it. */
  return result.stderr.trim() || null;
}

function skippedLocal(reason: LocalPullReason, localPath: string | null): LocalPullResult {
  return {
    status: 'skipped',
    reason,
    localPath,
    branch: null,
    upstream: null,
    before: null,
    after: null,
    stderr: null
  };
}

export async function pullLocalWorktree(entry: RepoRegistryEntry): Promise<LocalPullResult> {
  const localPath = entry.local_path ?? null;
  if (!localPath) {
    return skippedLocal('no-local-path', null);
  }
  if (!(await exists(path.join(localPath, '.git')))) {
    return skippedLocal('not-git-worktree', localPath);
  }

  const branchResult = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], localPath, true);
  if (branchResult.status !== 0) {
    return skippedLocal('detached', localPath);
  }
  const branch = branchResult.stdout.trim();

  const upstreamResult = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], localPath, true);
  if (upstreamResult.status !== 0) {
    return { ...skippedLocal('no-upstream', localPath), branch };
  }
  const upstream = upstreamResult.stdout.trim();
  const slash = upstream.indexOf('/');
  // `@{u}` always resolves as `<remote>/<branch>` for a configured upstream; a
  // value without a slash would mean the local config is corrupt, not a path we
  // can recover from in a batch operation. Treat as no-upstream defensively.
  /* c8 ignore next 3 - defensive guard for malformed upstream config that cannot be produced through documented git workflows. */
  if (slash <= 0) {
    return { ...skippedLocal('no-upstream', localPath), branch };
  }
  const remote = upstream.slice(0, slash);
  const upstreamBranch = upstream.slice(slash + 1);

  const dirtyResult = git(['status', '--porcelain'], localPath, true);
  /* c8 ignore next 3 - git status against a healthy worktree only fails under exotic fs errors that no test can stage deterministically. */
  if (dirtyResult.status !== 0) {
    return { ...skippedLocal('dirty', localPath), branch, upstream, stderr: dirtyResult.stderr.trim() || null };
  }
  if (dirtyResult.stdout.trim().length > 0) {
    return { ...skippedLocal('dirty', localPath), branch, upstream };
  }

  const beforeResult = git(['rev-parse', 'HEAD'], localPath, true);
  /* c8 ignore start - rev-parse HEAD on a healthy worktree with a current branch always succeeds; this guards against fs-level races only. */
  if (beforeResult.status !== 0) {
    return {
      status: 'failed',
      reason: 'fetch-failed',
      localPath,
      branch,
      upstream,
      before: null,
      after: null,
      stderr: beforeResult.stderr.trim() || null
    };
  }
  /* c8 ignore stop */
  const before = beforeResult.stdout.trim();

  const fetchResult = git(['fetch', remote, upstreamBranch], localPath, true);
  if (fetchResult.status !== 0) {
    return {
      status: 'failed',
      reason: 'fetch-failed',
      localPath,
      branch,
      upstream,
      before,
      after: before,
      stderr: captureFailureStderr(fetchResult)
    };
  }

  const mergeResult = git(['merge', '--ff-only', upstream], localPath, true);
  if (mergeResult.status !== 0) {
    return {
      status: 'failed',
      reason: 'non-ff',
      localPath,
      branch,
      upstream,
      before,
      after: before,
      stderr: captureFailureStderr(mergeResult)
    };
  }

  const afterResult = git(['rev-parse', 'HEAD'], localPath, true);
  /* c8 ignore next - HEAD is readable immediately after a successful merge in every supported git version. */
  const after = afterResult.status === 0 ? afterResult.stdout.trim() : before;

  return {
    status: 'pulled',
    reason: null,
    localPath,
    branch,
    upstream,
    before,
    after,
    stderr: null
  };
}

async function fetchMirrorForRepo(
  root: string,
  name: string,
  entry: RepoRegistryEntry
): Promise<MirrorFetchResult> {
  try {
    const source = await resolveRepoSource(name, entry);
    const fetched = await ensureMirror(root, name, source, 0);
    return {
      status: fetched.status as MirrorFetchStatus,
      mirror: fetched.mirror,
      lastFetchAt: fetched.lastFetchAt,
      error: null
    };
  } catch (error: unknown) {
    if (isCliError(error)) {
      return {
        status: 'failed',
        mirror: null,
        lastFetchAt: null,
        error: { code: error.code, message: error.message }
      };
    }
    return {
      status: 'failed',
      mirror: null,
      lastFetchAt: null,
      error: {
        code: 'UNEXPECTED_ERROR',
        /* c8 ignore next - non-Error throws are not produced by readJson / git / ensureMirror today; this fallback mirrors the defensive guard used in src/index.ts. */
        message: error instanceof Error ? error.message : String(error)
      }
    };
  }
}

function summarize(entries: RepoPullEntry[]): RepoPullSummary {
  const summary: RepoPullSummary = {
    total: entries.length,
    localPulled: 0,
    localSkipped: 0,
    localFailed: 0,
    mirrorFetched: 0,
    mirrorFailed: 0
  };
  for (const entry of entries) {
    if (entry.localPull.status === 'pulled') summary.localPulled += 1;
    else if (entry.localPull.status === 'skipped') summary.localSkipped += 1;
    else if (entry.localPull.status === 'failed') summary.localFailed += 1;
    if (entry.mirrorFetch.status === 'failed') summary.mirrorFailed += 1;
    else summary.mirrorFetched += 1;
  }
  return summary;
}

export async function pullRegisteredRepos(root: string, names: string[] = []): Promise<RepoPullResult> {
  const registry = await readRegistry(root);
  const availableRepos = Object.keys(registry.repos).sort();
  const requested = names.length > 0 ? [...names] : availableRepos;
  if (names.length > 0) {
    const missing = requested.filter((name) => !registry.repos[name]);
    if (missing.length > 0) {
      throw validationError(
        'Requested repos are not registered.',
        `Run ${cliName()} repo scan <dir> --write, or omit names to pull every registered repo.`,
        { missingRepos: missing.sort(), availableRepos }
      );
    }
  }
  const targets = [...new Set(requested)].sort();
  const entries: RepoPullEntry[] = [];
  for (const name of targets) {
    const entry = registry.repos[name];
    const localPull = await pullLocalWorktree(entry);
    const mirrorFetch = await fetchMirrorForRepo(root, name, entry);
    entries.push({ repo: name, localPull, mirrorFetch });
  }
  return { repos: entries, summary: summarize(entries) };
}
