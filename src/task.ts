import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { fetchBaseRef } from './base-ref.js';
import { ensureMirror, mirrorPath } from './cache.js';
import type { ManifestRuntimeKey, StatusRepoKey } from './reserved-names.js';
import { checkoutPlan as checkoutRuntime, checkoutProviders, checkoutType, findCheckoutProvider, requireCheckoutProvider } from './checkout-providers.js';
import { parseRepoBackend, readCheckoutWorkers, readConfig, sourceBackendDeprecation } from './config.js';
import { dependencyMigration, parseDepsMode, type DepsMode } from './deps.js';
import { assertHooksAllowOperation, pendingHookResult, type HookOptions, type HookSummary } from './hooks.js';
import { beginHookOperation, currentHookOperation, dispatchLifecycleHookEvent, failHookOperation, finishHookMain, lifecycleHooks, markHookMutation, prepareLifecycleHookEvent } from './hooks-operation.js';
import type { HookOperation } from './hooks-operation-store.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { planHooks, publicHookPlan, type HookEvent, type HookExecutor } from './hooks-config.js';
import { assertCallerConfirmation, hookOrder, type PlannedHookEvent } from './hooks-order.js';
import { assertNoLiveRepoHooks, canonicalHookPath, type HookEventRecord } from './hooks-store.js';
import { doctorTask } from './doctor.js';
import { claimPoolEntry, type PoolClaimReport } from './pool-claim.js';
import { kickPoolFill } from './pool-dispatch.js';
import { unlockAbandonedClaims } from './pool-store.js';
import { CliError, asCliError, blockingError, configError, gitError, validationError } from './errors.js';
import { copyInto, ensureDir, exists, removePath, removeTree } from './fsutil.js';
import { statusEntries } from './git-baseline.js';
import { hasMidGitState } from './git-state.js';
import { readPersonalPrompt } from './personal-prompt.js';
import { expandBusinessSelection } from './business.js';
import { expectedOrigin, materializationType, sourceMaterializationPath } from './materialization.js';
import { pullLocalWorktree, type LocalPullResult } from './repo-pull.js';
import { rewrittenRemoteUrl } from './remote-url.js';
import {
  classifyReclaim,
  coveredByArchivedDirectory,
  isReclaimDeleteArtifact,
  listUnpushedCommits,
  protectedPathsInIgnoredDirectory,
  unpushedRevisions,
  type UnpushedCommit
} from './repo-reclaim.js';
import { restorePointHints } from './restore-points.js';
import { deriveRepoTaskPath } from './repo-layout.js';
import { assertRepoPathsUsable, ensureRepoParentDirectories, readManifest, repoWorkingPath, resolveRepoPath, taskBranch, writeManifest } from './manifest.js';
import { rootPaths, rootStorage, slugify } from './paths.js';
import { TERMINATING_INFIX, spawnBackgroundReclaim, type ReclaimMode } from './reclaim.js';
import { readRegistry, requireRepo, resolveRepoSource } from './registry.js';
import { git } from './shell.js';
import { activeChildTasks, taskRef, type TaskRef } from './task-relations.js';
import { clearStartFailure, recordStartFailure, renderTaskFiles, workspaceFileName } from './templates.js';
import {
  addWorktreeAtCommit,
  worktreeCommonDirMatches,
  worktreeHooksPathMatches,
  worktreeIsNotBare
} from './worktree.js';
import type {
  ContextSeed,
  Manifest,
  ManifestRepo,
  RepoBackend,
  RepoCheckoutPlan,
  RepoCheckoutSelection,
  RepoRegistry,
  RepoRegistryEntry,
  ResolvedRepoSource
} from './types.js';
import { cliName, nonCodeArtifacts } from './distribution.js';

export { expectedOrigin } from './materialization.js';
export { doctorTask };

export function taskId(): string {
  return crypto.randomBytes(4).toString('hex');
}

function isTransientTaskDir(name: string): boolean {
  return name.includes(TERMINATING_INFIX);
}

function expectedRepoOrigin(repo: ManifestRepo): string | null {
  return materializationType(repo) === 'dangerously-cursor-source' ? repo.source.git_url : expectedOrigin(repo.source);
}

export function doctorAllowsLifecycle(result: Record<string, unknown>): boolean {
  const summary = result.summary as Record<string, unknown> | undefined;
  return result.operational === true && Number(summary?.repairable || 0) === 0;
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

function runtimeRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function hasSourceBackend(repos: Manifest['repos']): boolean {
  return Object.values(repos).some((repo) => {
    return materializationType(repo) === 'dangerously-cursor-source';
  });
}

function sourceBackendWarning(repos: Manifest['repos']): { warning?: string } {
  return hasSourceBackend(repos) ? { warning: sourceBackendDeprecation() } : {};
}

type SourceBranchStatus = 'switched' | 'skipped';

interface SourceBranchRuntimeState {
  status: SourceBranchStatus;
  reason: string | null;
  message: string;
  current_branch: string | null;
  task_branch: string;
  base_ref: string;
  base_ref_resolved_sha: string | null;
  dirty: string[];
}

const SOURCE_BRANCH_SWITCHED_MESSAGE = 'Source repo checked out to the task branch.';
const SOURCE_BRANCH_SKIPPED_DIRTY_MESSAGE =
  'Branch switch did not succeed: source repo is dirty, so the repo was added to the Cursor workspace at its current branch.';

function sourceBranchRuntime(repo: ManifestRepo): SourceBranchRuntimeState | null {
  const materialization = runtimeRecord(repo.runtime.materialization);
  const branchStatus = runtimeRecord(materialization.branch_status);
  const status = branchStatus.status;
  if (status !== 'switched' && status !== 'skipped') {
    return null;
  }
  const defaultMessage = status === 'skipped' ? SOURCE_BRANCH_SKIPPED_DIRTY_MESSAGE : SOURCE_BRANCH_SWITCHED_MESSAGE;
  return {
    status,
    reason: typeof branchStatus.reason === 'string' ? branchStatus.reason : null,
    message: typeof branchStatus.message === 'string' ? branchStatus.message : defaultMessage,
    current_branch: typeof branchStatus.current_branch === 'string' ? branchStatus.current_branch : null,
    task_branch: typeof branchStatus.task_branch === 'string' ? branchStatus.task_branch : repo.task_branch,
    base_ref: typeof branchStatus.base_ref === 'string' ? branchStatus.base_ref : repo.base_ref,
    base_ref_resolved_sha: typeof branchStatus.base_ref_resolved_sha === 'string' ? branchStatus.base_ref_resolved_sha : null,
    dirty: stringArrayFromRuntime(branchStatus.dirty)
  };
}

function writeSourceBranchRuntime(repo: ManifestRepo, state: SourceBranchRuntimeState): void {
  const materialization = runtimeRecord(repo.runtime.materialization);
  repo.runtime.materialization = {
    ...materialization,
    branch_status: state
  };
}

function sourceBranchPublicStatus(
  repoName: string,
  repo: ManifestRepo,
  observed?: { currentBranch?: string | null; dirty?: string[] }
): Record<string, unknown> | null {
  if (materializationType(repo) !== 'dangerously-cursor-source') {
    return null;
  }
  const runtimeState = sourceBranchRuntime(repo);
  const inferredSwitched =
    !runtimeState && (observed?.currentBranch === repo.task_branch || (!observed && repo.base_ref_resolved_sha !== null));
  const status = runtimeState?.status ?? (inferredSwitched ? 'switched' : 'pending');
  const reason = runtimeState?.reason ?? null;
  const currentBranch = observed?.currentBranch ?? runtimeState?.current_branch ?? (inferredSwitched ? repo.task_branch : null);
  const dirty = observed?.dirty ?? runtimeState?.dirty ?? [];
  const message =
    runtimeState?.message ??
    (status === 'switched'
      ? SOURCE_BRANCH_SWITCHED_MESSAGE
      : 'Source repo branch has not been switched to the task branch yet.');
  return {
    repo: repoName,
    status,
    reason,
    message,
    localPath: sourceMaterializationPath(repo),
    currentBranch,
    taskBranch: repo.task_branch,
    baseRef: repo.base_ref,
    baseRefResolvedSha: repo.base_ref_resolved_sha,
    dirty
  };
}

function sourceBranchStatuses(manifest: Manifest, selectedRepos?: string[]): Array<Record<string, unknown>> {
  const selected = selectedRepos ? new Set(selectedRepos) : null;
  return Object.entries(manifest.repos).flatMap(([repoName, repo]) => {
    if (selected && !selected.has(repoName)) {
      return [];
    }
    const status = sourceBranchPublicStatus(repoName, repo);
    return status ? [status] : [];
  });
}

function stringArrayFromRuntime(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function businessRuntime(repo: ManifestRepo): string[] {
  return stringArrayFromRuntime(repo.runtime.businesses);
}

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameCheckout(left: RepoCheckoutPlan, right: RepoCheckoutPlan): boolean {
  if (left.type !== right.type) {
    return false;
  }
  return left.type === 'full' || requireCheckoutProvider(left.type).equals(left, right);
}

// A task whose repos need a checkout provider no loaded plugin supplies cannot be
// started, resumed or extended; status, ls and end do not need it.
function assertCheckoutProviders(repos: Manifest['repos']): void {
  for (const repo of Object.values(repos)) {
    const type = checkoutType(repo);
    if (type !== 'full') {
      requireCheckoutProvider(type);
    }
  }
}

function sourceContext(root: string, repoName: string, entry: RepoRegistryEntry): { repoName: string; entry: RepoRegistryEntry; configDirName: string } {
  return { repoName, entry, configDirName: rootStorage(root).configDirName };
}

function assertResumeMaterializationCompatible(manifest: Manifest, repoBackend?: RepoBackend): void {
  if (!repoBackend) {
    return;
  }
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    if (checkoutRuntime(repo).type !== 'full') {
      continue;
    }
    const existingBackend = materializationType(repo);
    if (existingBackend !== repoBackend) {
      throw validationError('Existing task uses different repo backend settings.', 'Use a new slug to create a task with a different repo backend.', {
        repo: repoName,
        existingRepoBackend: existingBackend,
        requestedRepoBackend: repoBackend
      });
    }
  }
}

export async function findTaskRootsBySlug(root: string, slug: string): Promise<string[]> {
  const tasksDir = rootPaths(root).tasks;
  if (!(await exists(tasksDir))) {
    return [];
  }
  const roots: string[] = [];
  for (const entry of await fs.readdir(tasksDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(`task-${slug}-`) || isTransientTaskDir(entry.name)) {
      continue;
    }
    const taskRoot = path.join(tasksDir, entry.name);
    if (!(await exists(path.join(taskRoot, 'context', 'manifest.yaml')))) {
      continue;
    }
    const manifest = await readManifest(taskRoot);
    if (manifest.task.slug === slug) {
      roots.push(taskRoot);
    }
  }
  return roots;
}

function assertResumeCompatible(manifest: Manifest, repoNames: string[]): void {
  const existingRepoNames = Object.keys(manifest.repos);
  if (!sameStringSet(existingRepoNames, repoNames)) {
      throw validationError('Existing task uses a different repo set.', 'Use a new slug or pass the original repo selection flags.', {
      existingRepos: existingRepoNames,
      requestedRepos: repoNames
    });
  }
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    const expectedBranch = taskBranch(manifest.task.slug, repoName, manifest.task.id);
    if (repo.task_branch !== expectedBranch) {
      throw validationError('Existing task branch does not match the expected naming.', 'Inspect context/manifest.yaml; a new slug is required if the branch must change.', {
        repo: repoName,
        expectedBranch,
        actualBranch: repo.task_branch
      });
    }
  }
}

function assertResumeCheckoutCompatible(manifest: Manifest, selections: RepoCheckoutSelection[]): void {
  for (const selection of selections) {
    const repo = manifest.repos[selection.repo]!;
    const existingCheckout = checkoutRuntime(repo);
    if (!sameCheckout(existingCheckout, selection.checkout)) {
      throw validationError('Existing task uses different checkout settings.', 'Use a new slug to create a task with different checkout settings.', {
        repo: selection.repo,
        existingCheckout,
        requestedCheckout: selection.checkout
      });
    }
    const existingBusinesses = businessRuntime(repo);
    if (!sameStringArray(existingBusinesses, selection.businesses)) {
      throw validationError('Existing task uses different business membership.', 'Use a new slug to create a task with different business inputs.', {
        repo: selection.repo,
        existingBusinesses,
        requestedBusinesses: selection.businesses
      });
    }
  }
}

async function assertRepoSourceCompatible(root: string, repoName: string, repo: ManifestRepo, registry: RepoRegistry): Promise<void> {
  const entry = requireRepo(registry, repoName);
  if (materializationType(repo) === 'dangerously-cursor-source') {
    const localPath = entry.local_path ? path.resolve(entry.local_path) : null;
    const sourcePath = sourceMaterializationPath(repo);
    const currentIdentity = [localPath, sourcePath, repo.source.local_path, repo.source.git_url ?? null].join('\0');
    const expectedIdentity = [localPath, localPath, localPath, entry.git_url ?? null].join('\0');
    if (currentIdentity !== expectedIdentity) {
      throw validationError('Repository source has changed since this source backend task was created.', 'Start a new slug for changed source backend paths.', {
        repo: repoName,
        existing: repo.source,
        current: {
          canonical: entry.git_url ?? localPath,
          value: localPath,
          type: 'local_path',
          git_url: entry.git_url ?? null,
          local_path: localPath
        }
      });
    }
    return;
  }
  const provider = findCheckoutProvider(checkoutType(repo));
  if (provider) {
    provider.checkSource({ ...sourceContext(root, repoName, entry), repo });
    return;
  }
  const current = await resolveRepoSource(repoName, entry);
  if (
    current.canonical !== repo.source.canonical ||
    current.value !== repo.source.value ||
    current.type !== repo.source.type
  ) {
    throw validationError('Repository source has changed since this task was created.', 'End active tasks before rebuilding the mirror, or start a new slug.', {
      repo: repoName,
      existing: repo.source,
      current
    });
  }
}

async function assertResumeSourceCompatible(root: string, manifest: Manifest, registry: RepoRegistry): Promise<void> {
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    await assertRepoSourceCompatible(root, repoName, repo, registry);
  }
}

async function assertExistingRepoSelectionCompatible(
  root: string,
  manifest: Manifest,
  selection: RepoCheckoutSelection,
  registry: RepoRegistry,
  baseRefs: Record<string, string> | undefined,
  requestedBackend?: RepoBackend
): Promise<void> {
  const repo = manifest.repos[selection.repo];
  if (!repo) {
    return;
  }
  const existingCheckout = checkoutRuntime(repo);
  if (existingCheckout.type === 'full' && requestedBackend && materializationType(repo) !== requestedBackend) {
    throw validationError('Task already has repo with different repo backend settings.', 'Use the existing repo entry or create a new task for different backend settings.', {
      repo: selection.repo,
      existingRepoBackend: materializationType(repo),
      requestedRepoBackend: requestedBackend
    });
  }
  if (!sameCheckout(existingCheckout, selection.checkout)) {
    throw validationError('Task already has repo with different checkout settings.', 'Use a new task slug for different checkout settings.', {
      repo: selection.repo,
      existingCheckout,
      requestedCheckout: selection.checkout
    });
  }
  const existingBusinesses = businessRuntime(repo);
  if (!sameStringArray(existingBusinesses, selection.businesses)) {
    throw validationError('Task already has repo with different business membership.', 'Use the existing repo entry or create a new task for different business inputs.', {
      repo: selection.repo,
      existingBusinesses,
      requestedBusinesses: selection.businesses
    });
  }
  const requestedBaseRef = baseRefs?.[selection.repo];
  if (requestedBaseRef && requestedBaseRef !== repo.base_ref) {
    throw validationError('Task already has repo with different base ref.', 'Use the existing repo entry or create a new task from a different base ref.', {
      repo: selection.repo,
      existingBaseRef: repo.base_ref,
      requestedBaseRef
    });
  }
  await assertRepoSourceCompatible(root, selection.repo, repo, registry);
}

// A start without any repository selection (or with the --no-repos alias) creates a
// repository-free workspace. Flags that only make sense for repositories are
// rejected alongside it, so a mistyped or partial selection never silently turns
// into a workspace without repositories.
function assertNoReposExclusivity(
  options: TaskRepoMutationOptions,
  seed: Pick<ContextSeed, 'baseRefs'>,
  repoNames: string[]
): void {
  const conflicts: string[] = [];
  if (repoNames.length > 0) {
    conflicts.push('--repo');
  }
  if (options.businessRepoPairs && options.businessRepoPairs.length > 0) {
    conflicts.push('--business-repo');
  }
  if (options.businessAllNames && options.businessAllNames.length > 0) {
    conflicts.push('--business-all');
  }
  if (seed.baseRefs && Object.keys(seed.baseRefs).length > 0) {
    conflicts.push('--base-ref');
  }
  if (options.repoBackend) {
    conflicts.push('--repo-backend');
  }
  if (options.depsExplicit) {
    conflicts.push('--deps');
  }
  if (options.refreshLocal === false) {
    conflicts.push('--no-refresh-local');
  }
  if (conflicts.length === 0) {
    return;
  }
  if (options.noRepos) {
    throw validationError(
      '--no-repos cannot be combined with repository flags.',
      'Drop --no-repos to select repositories, or drop the conflicting flags for a repository-free workspace.',
      { conflicts }
    );
  }
  throw validationError(
    'These flags need repositories, but no repository was selected.',
    'Without a repository selection start creates a repository-free workspace. Select repositories with --repo, --business-repo or --business-all, or drop the listed flags.',
    { conflicts }
  );
}

function assertBaseRefOverrides(repoNames: string[], baseRefs?: Record<string, string>): void {
  if (!baseRefs) {
    return;
  }
  const unknownRepos = Object.keys(baseRefs).filter((repoName) => !repoNames.includes(repoName));
  if (unknownRepos.length > 0) {
    throw validationError('Base ref override references repos that are not in this task.', 'Use --repo, --business-repo, or --business-all for each override target.', {
      unknownRepos,
      requestedRepos: repoNames
    });
  }
}

function assertResumeBaseRefsCompatible(manifest: Manifest, baseRefs?: Record<string, string>): void {
  if (!baseRefs) {
    return;
  }
  const conflicts = Object.entries(baseRefs).filter(([repoName, baseRef]) => manifest.repos[repoName]?.base_ref !== baseRef);
  if (conflicts.length > 0) {
    throw validationError('Existing task uses different base refs.', 'Use a new slug to create a task from different base refs.', {
      existingBaseRefs: Object.fromEntries(Object.entries(manifest.repos).map(([name, repo]) => [name, repo.base_ref])),
      requestedBaseRefs: baseRefs
    });
  }
}

export function manifestRepoSource(repo: ManifestRepo): ResolvedRepoSource {
  return {
    canonical: repo.source.canonical,
    value: repo.source.value,
    type: repo.source.type,
    preference: repo.source.preference,
    git_url: repo.source.git_url,
    local_path: repo.source.local_path
  };
}

async function buildManifest(
  root: string,
  slug: string,
  id: string,
  selections: RepoCheckoutSelection[],
  registry: RepoRegistry,
  seed: ContextSeed,
  repoBackend: RepoBackend,
  personalPrompt: string
): Promise<Manifest> {
  const manifest: Manifest = {
    schema_version: 3,
    task: {
      id,
      slug,
      workspace_name: seed.workspaceName || null,
      created_at: new Date().toISOString(),
      personal_prompt: personalPrompt || null
    },
    defaults: {
      freshness_window_seconds: 300
    },
    repos: {}
  };
  const repoPaths = planRepoTaskPaths(selections, registry, manifest.repos);

  for (const selection of selections) {
    manifest.repos[selection.repo] = await buildManifestRepo(
      root,
      slug,
      id,
      selection,
      registry,
      seed.baseRefs,
      repoBackend,
      repoPaths[selection.repo]
    );
  }

  return manifest;
}

async function buildManifestRepo(
  root: string,
  slug: string,
  id: string,
  selection: RepoCheckoutSelection,
  registry: RepoRegistry,
  baseRefs: Record<string, string> | undefined,
  repoBackend: RepoBackend,
  repoPath: string
): Promise<ManifestRepo> {
  const repoName = selection.repo;
  const entry = requireRepo(registry, repoName);
  const provider = selection.checkout.type === 'full' ? undefined : requireCheckoutProvider(selection.checkout.type);
  const source = provider
    ? provider.resolveSource(sourceContext(root, repoName, entry))
    : repoBackend === 'dangerously-cursor-source'
      ? (() => {
          if (!entry.local_path) {
            throw validationError('Dangerously cursor source backend requires registry local_path.', 'Register a local_path for this repo or use the worktree backend.', {
              repo: repoName,
              repoBackend,
              registryEntry: entry
            });
          }
          const localPath = path.resolve(entry.local_path);
          return {
            canonical: entry.git_url ?? localPath,
            value: localPath,
            type: 'local_path' as const,
            preference: entry.source_preference,
            git_url: entry.git_url ?? null,
            local_path: localPath
          };
        })()
      : await resolveRepoSource(repoName, entry);
  const baseRef = baseRefs?.[repoName] || entry.base_ref || 'main';
  const branch = taskBranch(slug, repoName, id);
  const materialization =
    provider
      ? { materialization: { type: provider.type } }
      : repoBackend === 'dangerously-cursor-source'
        ? {
            materialization: {
              type: 'dangerously-cursor-source',
              cursor_only: true,
              source_path: source.local_path
            }
          }
        : { materialization: { type: repoBackend } };
  return {
    source,
    cache: mirrorPath(root, repoName),
    path: repoPath,
    base_ref: baseRef,
    base_ref_resolved_sha: null,
    task_branch: branch,
    read_only: entry.read_only,
    runtime: {
      ...({
        ...(selection.businesses.length > 0 ? { businesses: [...selection.businesses] } : {}),
        checkout: { type: selection.checkout.type },
        ...materialization
      } satisfies Partial<Record<ManifestRuntimeKey, unknown>>),
      ...(provider ? { [provider.runtimeKey]: provider.buildRuntime(selection.checkout) } : {})
    },
    fetch: {
      last_at: null,
      last_status: 'unknown'
    }
  };
}

export function repoPathsOverlap(leftPath: string, rightPath: string): boolean {
  const left = leftPath.toLowerCase();
  const right = rightPath.toLowerCase();
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function planRepoTaskPaths(
  selections: RepoCheckoutSelection[],
  registry: RepoRegistry,
  existingRepos: Manifest['repos']
): Record<string, string> {
  const candidates = Object.fromEntries(
    selections.map((selection) => [selection.repo, deriveRepoTaskPath(selection.repo, requireRepo(registry, selection.repo))])
  );
  const existingPaths = Object.values(existingRepos).map((repo) => repo.path);
  const candidateEntries = Object.entries(candidates);
  const conflict = candidateEntries.find(([repoName, repoPath], index) =>
    existingPaths.some((existingPath) => repoPathsOverlap(repoPath, existingPath)) ||
    candidateEntries.slice(index + 1).some(([, otherPath]) => repoPathsOverlap(repoPath, otherPath))
  );
  if (conflict) {
    throw validationError(
      'Repository checkout paths conflict after applying the Git remote layout.',
      'Use distinct repo registrations or Git remote paths so every checkout has a non-overlapping path.',
      {
        repo: conflict[0],
        candidates,
        existingPaths: Object.fromEntries(Object.entries(existingRepos).map(([name, repo]) => [name, repo.path]))
      }
    );
  }
  return candidates;
}

async function prepareRepoPathParents(taskRoot: string, repoPaths: string[]): Promise<void> {
  for (const repoPath of repoPaths) {
    await ensureRepoParentDirectories(taskRoot, repoPath);
  }
}

async function repoCheckoutHealthy(taskRoot: string, repoName: string, repo: ManifestRepo): Promise<boolean> {
  const repoPath = repoWorkingPath(taskRoot, repo);
  const gitDir = git(['rev-parse', '--git-dir'], repoPath, true);
  if (gitDir.status !== 0) {
    return false;
  }
  const expected = expectedRepoOrigin(repo);
  const origin = git(['remote', 'get-url', 'origin'], repoPath, true);
  if (expected && (origin.status !== 0 || origin.stdout.trim() !== rewrittenRemoteUrl(expected, repoPath))) {
    return false;
  }
  const branch = git(['branch', '--show-current'], repoPath, true);
  const sourceBranch = sourceBranchRuntime(repo);
  const expectedBranch = sourceBranch?.status === 'skipped' ? sourceBranch.current_branch ?? '' : repo.task_branch;
  if (branch.status !== 0 || branch.stdout.trim() !== expectedBranch) {
    return false;
  }
  if (hasMidGitState(repoPath)) {
    return false;
  }
  const materialization = materializationType(repo);
  if (materialization === 'dangerously-cursor-source') {
    const sourcePath = sourceMaterializationPath(repo);
    /* c8 ignore next 3 -- repoWorkingPath resolves source backend repos from source_path, so mismatch is an invariant guard. */
    if (!sourcePath || path.resolve(repoPath) !== sourcePath) {
      return false;
    }
  } else if (materialization === 'worktree') {
    if (!worktreeIsNotBare(repoPath) || !(await worktreeCommonDirMatches(repoPath, repo.cache)) || !(await worktreeHooksPathMatches(repoPath))) {
      return false;
    }
  } else if (!requireCheckoutProvider(materialization).isHealthy({ repoName, repo, repoPath })) {
    return false;
  }
  if (repo.base_ref_resolved_sha) {
    const ancestor = git(['merge-base', '--is-ancestor', repo.base_ref_resolved_sha, 'HEAD'], repoPath, true);
    if (ancestor.status !== 0) {
      return false;
    }
  }
  return true;
}

// Task-scoped destination ref for the base fetch. task_branch is unique per
// task/repo, so two concurrent `start` runs sharing this bare mirror
// never collide (see fetchBaseRef).
function worktreeBaseFetchRef(root: string, taskBranch: string): string {
  return `${rootStorage(root).refNamespace}base/${taskBranch}`;
}

// A deleted checkout leaves its task branch in the shared mirror, possibly with
// commits that exist nowhere else. Only a tip already contained in the fetched
// base may be reset.
function unmergedTaskBranchTip(mirror: string, taskBranch: string, sha: string): string | null {
  const tip = git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `refs/heads/${taskBranch}^{commit}`], undefined, true);
  if (tip.status !== 0) {
    return null;
  }
  const commit = tip.stdout.trim();
  return git(['--git-dir', mirror, 'merge-base', '--is-ancestor', commit, sha], undefined, true).status === 0 ? null : commit;
}

function forkPoint(mirror: string, tip: string, sha: string): string {
  const base = git(['--git-dir', mirror, 'merge-base', tip, sha], undefined, true);
  return base.status === 0 ? base.stdout.trim() : sha;
}

// Returns what the repo's pre-warmed pool did for this checkout (null: the repo
// has no pool). A claimed pool entry replaces `worktree add`; any other outcome
// falls back to it.
async function provisionWorktreeRepo(
  root: string,
  taskRoot: string,
  repoName: string,
  repo: ManifestRepo,
  mirror: string,
  checkoutWorkers: number
): Promise<PoolClaimReport | null> {
  const repoPath = resolveRepoPath(taskRoot, repo.path);
  const origin = expectedOrigin(repo.source);
  const { sha, baseRef } = fetchBaseRef(mirror, origin, repo.base_ref, worktreeBaseFetchRef(root, repo.task_branch), rootStorage(root).mirrorRemote);
  repo.base_ref = baseRef;
  const preserved = unmergedTaskBranchTip(mirror, repo.task_branch, sha);
  const pool = await claimPoolEntry({
    root,
    repoName,
    mirror,
    repoPath,
    taskBranch: repo.task_branch,
    sha,
    origin,
    resetBranch: preserved === null,
    checkoutWorkers
  });
  if (pool?.outcome !== 'claimed') {
    addWorktreeAtCommit({
      mirror,
      repoName,
      repoPath,
      taskBranch: repo.task_branch,
      sha,
      origin,
      resetBranch: preserved === null,
      checkoutWorkers
    });
  }
  repo.base_ref_resolved_sha = preserved === null ? sha : (repo.base_ref_resolved_sha ?? forkPoint(mirror, preserved, sha));
  return pool;
}

// Call before caller confirmation, Hook dispatch, and any persistence, so a
// missing or unusable checkout tool leaves no task directory, manifest change, or
// Hook run behind. Each provider checks the repos it owns.
export function preflightCheckouts(command: 'start' | 'add-repo' | 'restore-repo', repos: Manifest['repos']): void {
  for (const provider of checkoutProviders()) {
    const owned = Object.entries(repos).filter(([, repo]) => checkoutType(repo) === provider.type).map(([name]) => name);
    if (owned.length > 0) {
      provider.preflight({ command, repos: owned });
    }
  }
}

interface SourceRepoPlan {
  localPath: string;
  baseSha: string | null;
  branchStatus: SourceBranchStatus;
  currentBranch: string | null;
  dirty: string[];
}

interface SourceCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

const NO_SOURCE_COMMAND_RESULT: SourceCommandResult = { status: null, stdout: '', stderr: '' };

function sourceRepoFailureDetails(
  repoName: string,
  repo: ManifestRepo,
  localPath: string | null,
  reason: string,
  result: SourceCommandResult
): Record<string, unknown> {
  return {
    repo: repoName,
    localPath,
    taskBranch: repo.task_branch,
    baseRef: repo.base_ref,
    reason,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr
  };
}

function sourceRepoValidationError(
  repoName: string,
  repo: ManifestRepo,
  localPath: string | null,
  reason: string,
  result: SourceCommandResult = NO_SOURCE_COMMAND_RESULT
): never {
  throw validationError(
    `Failed to prepare source backend repo ${repoName}.`,
    'Fix the source repo state or use the worktree backend.',
    sourceRepoFailureDetails(repoName, repo, localPath, reason, result)
  );
}

function requireSourcePath(repoName: string, repo: ManifestRepo): string {
  const sourcePath = sourceMaterializationPath(repo);
  /* c8 ignore next 3 -- buildManifestRepo writes source_path for source backend repos; this keeps malformed future manifests recoverable. */
  if (!sourcePath) {
    sourceRepoValidationError(repoName, repo, repo.source.local_path, 'missing-source-path');
  }
  return sourcePath;
}

function precheckSourceRepo(repoName: string, repo: ManifestRepo): SourceRepoPlan {
  const localPath = requireSourcePath(repoName, repo);
  const gitRepo = git(['rev-parse', '--is-inside-work-tree'], localPath, true);
  if (gitRepo.status !== 0 || gitRepo.stdout.trim() !== 'true') {
    sourceRepoValidationError(repoName, repo, localPath, 'not-a-git-repo', gitRepo);
  }

  const dirty = git(['status', '--porcelain'], localPath, true);
  if (dirty.status !== 0) {
    sourceRepoValidationError(repoName, repo, localPath, 'git-status-failed', dirty);
  }
  if (dirty.stdout.trim()) {
    const branch = git(['branch', '--show-current'], localPath, true);
    return {
      localPath,
      baseSha: null,
      branchStatus: 'skipped',
      currentBranch: branch.status === 0 && branch.stdout.trim() ? branch.stdout.trim() : null,
      dirty: dirty.stdout.trim().split('\n')
    };
  }

  if (repo.source.git_url) {
    const fetch = git(['fetch', repo.source.git_url, repo.base_ref], localPath, true);
    if (fetch.status !== 0) {
      sourceRepoValidationError(repoName, repo, localPath, 'fetch-base-ref-failed', fetch);
    }
    const sha = git(['rev-parse', 'FETCH_HEAD'], localPath, true);
    /* c8 ignore next 3 -- a successful git fetch writes FETCH_HEAD; this guard preserves structured errors for unusual Git failures. */
    if (sha.status !== 0 || !sha.stdout.trim()) {
      sourceRepoValidationError(repoName, repo, localPath, 'resolve-fetch-head-failed', sha);
    }
    return { localPath, baseSha: sha.stdout.trim(), branchStatus: 'switched', currentBranch: repo.task_branch, dirty: [] };
  }

  const sha = git(['rev-parse', repo.base_ref], localPath, true);
  if (sha.status !== 0 || !sha.stdout.trim()) {
    sourceRepoValidationError(repoName, repo, localPath, 'resolve-base-ref-failed', sha);
  }
  return { localPath, baseSha: sha.stdout.trim(), branchStatus: 'switched', currentBranch: repo.task_branch, dirty: [] };
}

function precheckSourceRepos(manifest: Manifest, selectedRepos: Set<string>): Map<string, SourceRepoPlan> {
  const plans = new Map<string, SourceRepoPlan>();
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    if (!selectedRepos.has(repoName)) {
      continue;
    }
    /* c8 ignore next 3 -- source precheck is driven by sourceReposNeedingProvision; this guard keeps future mixed-backend callers safe. */
    if (materializationType(repo) !== 'dangerously-cursor-source') {
      continue;
    }
    plans.set(repoName, precheckSourceRepo(repoName, repo));
  }
  return plans;
}

function checkoutSourceRepo(repoName: string, repo: ManifestRepo, plan: SourceRepoPlan): void {
  if (plan.branchStatus === 'skipped') {
    repo.fetch.last_at = new Date().toISOString();
    repo.fetch.last_status = 'source-branch-skipped-dirty';
    repo.base_ref_resolved_sha = null;
    writeSourceBranchRuntime(repo, {
      status: 'skipped',
      reason: 'dirty-source-repo',
      message: SOURCE_BRANCH_SKIPPED_DIRTY_MESSAGE,
      current_branch: plan.currentBranch,
      task_branch: repo.task_branch,
      base_ref: repo.base_ref,
      base_ref_resolved_sha: null,
      dirty: plan.dirty
    });
    return;
  }
  /* c8 ignore next 3 -- switched source plans are constructed only after resolving a base SHA. */
  if (!plan.baseSha) {
    sourceRepoValidationError(repoName, repo, plan.localPath, 'missing-source-base-sha');
  }
  const checkout = git(['checkout', '-B', repo.task_branch, plan.baseSha], plan.localPath, true);
  if (checkout.status !== 0) {
    sourceRepoValidationError(repoName, repo, plan.localPath, 'checkout-task-branch-failed', checkout);
  }
  repo.fetch.last_at = new Date().toISOString();
  repo.fetch.last_status = repo.source.git_url ? 'fetched' : 'local-source';
  repo.base_ref_resolved_sha = plan.baseSha;
  writeSourceBranchRuntime(repo, {
    status: 'switched',
    reason: null,
    message: SOURCE_BRANCH_SWITCHED_MESSAGE,
    current_branch: repo.task_branch,
    task_branch: repo.task_branch,
    base_ref: repo.base_ref,
    base_ref_resolved_sha: plan.baseSha,
    dirty: []
  });
}

async function sourceReposNeedingProvision(
  taskRoot: string,
  manifest: Manifest,
  selectedRepos: Set<string> | null
): Promise<Set<string>> {
  const needsProvision = new Set<string>();
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    if (selectedRepos && !selectedRepos.has(repoName)) {
      continue;
    }
    if (materializationType(repo) !== 'dangerously-cursor-source') {
      continue;
    }
    if (await repoCheckoutHealthy(taskRoot, repoName, repo)) {
      continue;
    }
    needsProvision.add(repoName);
  }
  return needsProvision;
}

async function shouldQuarantineWithGitWorktree(repo: ManifestRepo, repoPath: string): Promise<boolean> {
  if (checkoutRuntime(repo).type !== 'full' || materializationType(repo) !== 'worktree') {
    return false;
  }
  return worktreeCommonDirMatches(repoPath, repo.cache);
}

function quarantineBranch(task: Manifest['task'], repoName: string): string {
  return `quarantine/${task.slug}/${repoName}/${Date.now()}-${taskId()}`;
}

async function quarantineRepo(taskRoot: string, manifest: Manifest, repoName: string, repo: ManifestRepo, repoPath: string): Promise<void> {
  const quarantinePath = path.join(taskRoot, 'quarantine', `${repoName}-${Date.now()}-${taskId()}`);
  await ensureDir(path.dirname(quarantinePath));
  if (!(await shouldQuarantineWithGitWorktree(repo, repoPath))) {
    await fs.rename(repoPath, quarantinePath);
    return;
  }
  // A start killed while its pool claim moved the entry into place left this checkout locked, and a locked worktree cannot be moved.
  unlockAbandonedClaims(repo.cache);
  git(['--git-dir', repo.cache, 'worktree', 'move', repoPath, quarantinePath]);
  const branch = git(['branch', '--show-current'], quarantinePath, true).stdout.trim();
  if (branch === repo.task_branch) {
    git(['branch', '-m', quarantineBranch(manifest.task, repoName)], quarantinePath);
  }
}

// Returns what the pre-warmed pool did for each repo that has one.
export async function provisionRepos(root: string, taskRoot: string, manifest: Manifest, onlyRepos?: string[]): Promise<PoolClaimReport[]> {
  const checkoutWorkers = await readCheckoutWorkers(root);
  const poolReports: PoolClaimReport[] = [];
  const selectedRepos = onlyRepos ? new Set(onlyRepos) : null;
  const selectedRepoPaths = Object.entries(manifest.repos)
    .filter(([repoName]) => !selectedRepos || selectedRepos.has(repoName))
    .map(([, repo]) => repo.path);
  assertRepoPathsUsable(taskRoot, selectedRepoPaths);
  await prepareRepoPathParents(taskRoot, selectedRepoPaths);
  const sourceReposToProvision = await sourceReposNeedingProvision(taskRoot, manifest, selectedRepos);
  const sourcePlans = precheckSourceRepos(manifest, sourceReposToProvision);
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    if (selectedRepos && !selectedRepos.has(repoName)) {
      continue;
    }
    const checkout = checkoutRuntime(repo);
    if (materializationType(repo) === 'dangerously-cursor-source') {
      if (!sourceReposToProvision.has(repoName)) {
        await writeManifest(taskRoot, manifest);
        continue;
      }
      const sourcePlan = sourcePlans.get(repoName);
      /* c8 ignore next 3 -- sourcePlans is built from sourceReposToProvision in this function; this is an invariant guard. */
      if (!sourcePlan) {
        sourceRepoValidationError(repoName, repo, sourceMaterializationPath(repo), 'missing-source-precheck');
      }
      checkoutSourceRepo(repoName, repo, sourcePlan);
      await writeManifest(taskRoot, manifest);
      continue;
    }
    let repoPath = await ensureRepoParentDirectories(taskRoot, repo.path);
    let mirrorForWorktree: string | null = null;
    if (checkout.type === 'full') {
      const fetch = await ensureMirror(root, repoName, manifestRepoSource(repo), manifest.defaults.freshness_window_seconds);
      repo.fetch.last_at = fetch.lastFetchAt;
      repo.fetch.last_status = fetch.status;
      mirrorForWorktree = fetch.mirror;
    }
    repoPath = resolveRepoPath(taskRoot, repo.path);
    if (await exists(repoPath)) {
      if ((await exists(path.join(repoPath, '.git'))) && (await repoCheckoutHealthy(taskRoot, repoName, repo))) {
        // Materialization can finish before its manifest checkpoint. Recover an
        // observed baseline without resetting the branch or touching user files.
        if (repo.base_ref_resolved_sha === null) {
          repo.base_ref_resolved_sha = git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
        }
        await writeManifest(taskRoot, manifest);
        continue;
      }
      await quarantineRepo(taskRoot, manifest, repoName, repo, repoPath);
    }
    repoPath = await ensureRepoParentDirectories(taskRoot, repo.path);
    repoPath = resolveRepoPath(taskRoot, repo.path);
    if (checkout.type !== 'full') {
      const provisioned = requireCheckoutProvider(checkout.type).provision({ repoName, repo, repoPath });
      repo.base_ref_resolved_sha = provisioned.baseSha;
      repo.fetch.last_at = new Date().toISOString();
      repo.fetch.last_status = provisioned.fetchStatus;
    } else {
      const poolReport = await provisionWorktreeRepo(root, taskRoot, repoName, repo, mirrorForWorktree as string, checkoutWorkers);
      if (poolReport) {
        poolReports.push(poolReport);
      }
    }
    await writeManifest(taskRoot, manifest);
  }
  // A claim took an entry out of the pool, or there was none to take: let a
  // detached worker refill it. A broken pool.yaml says nothing about which repos
  // have a pool.
  await kickPoolFill(
    root,
    poolReports.filter((report) => report.outcome === 'claimed' || report.reason !== 'pool-config-invalid').map((report) => report.repo)
  );
  return poolReports;
}

export interface StartTaskLocalRefreshEntry extends LocalPullResult {
  repo: string;
}

export interface StartTaskLocalRefresh {
  enabled: boolean;
  repos: StartTaskLocalRefreshEntry[];
}

interface TaskRepoMutationOptions {
  deps?: DepsMode;
  depsExplicit?: boolean;
  hookExecutor?: HookExecutor;
  confirm?: string;
  dryRun?: boolean;
  repoBackend?: RepoBackend;
  refreshLocal?: boolean;
  businessRepoPairs?: string[];
  businessAllNames?: string[];
  noRepos?: boolean;
}

interface StartContinuationInput extends Record<string, unknown> {
  seed: ContextSeed; options: TaskRepoMutationOptions; registry: RepoRegistry;
  expanded: Awaited<ReturnType<typeof expandBusinessSelection>>;
  taskRepoPaths: string[]; refreshLocalEnabled: boolean; resumed: boolean; hookOptions: HookOptions;
}

// Repo Hooks of checkouts that do not exist yet are planned after
// materialization, so these steps list global Hooks and say so.
export async function globalHookEvents(root: string, taskRoot: string, manifest: Manifest, events: HookEvent[], executor?: HookExecutor): Promise<PlannedHookEvent[]> {
  const planned: PlannedHookEvent[] = [];
  for (const event of events) planned.push({ event, plan: await planHooks(root, taskRoot, manifest, event, { repos: [], executor }), repoHooksLater: true });
  return planned;
}

export async function startTask(
  root: string,
  rawSlug: string,
  repoNames: string[],
  seed: ContextSeed,
  options: TaskRepoMutationOptions = {}
): Promise<Record<string, unknown>> {
  if (options.deps !== undefined) parseDepsMode(options.deps);
  const slug = slugify(rawSlug);
  const id = taskId();
  // Mutex validation depends only on the raw invocation flags, so it runs before
  // registry/business expansion: --no-repos combined with an unregistered --repo
  // must report the flag conflict, not send the agent off to register anything.
  const repositoryFree =
    Boolean(options.noRepos) ||
    (repoNames.length === 0 && !options.businessRepoPairs?.length && !options.businessAllNames?.length);
  if (repositoryFree) {
    assertNoReposExclusivity(options, seed, repoNames);
  }
  const expanded = await expandBusinessSelection(root, options.businessRepoPairs || [], options.businessAllNames || [], repoNames);
  const selectedRepoNames = expanded.selections.map((selection) => selection.repo);
  if (!repositoryFree && selectedRepoNames.length === 0) {
    throw configError(
      'The repository selection expanded to no repositories.',
      'Check that every --business-all business has registered repositories, or select repositories with --repo.'
    );
  }
  const registry = await readRegistry(root);
  const config = await readConfig(root);
  const repoBackend = options.repoBackend ? parseRepoBackend(options.repoBackend) : config.workspace.repo_backend;
  assertBaseRefOverrides(selectedRepoNames, seed.baseRefs);
  const existingTaskRoots = await findTaskRootsBySlug(root, slug);
  if (existingTaskRoots.length > 1) {
    throw validationError('Multiple active tasks match this slug.', 'Use a unique slug for a new task.', {
      slug,
      taskRoots: existingTaskRoots
    });
  }
  const taskRoot = existingTaskRoots[0] || path.join(rootPaths(root).tasks, `task-${slug}-${id}`);
  const resumed = Boolean(existingTaskRoots[0]);
  // The personal prompt is snapshotted once at creation. Resumed tasks keep
  // their existing snapshot, so workspace-level prompt edits never rewrite
  // old workspaces and rendering stays deterministic for repair/add-repo.
  const personalPrompt = resumed ? '' : (await readPersonalPrompt(root)).prompt;
  const manifest = resumed
    ? await readManifest(taskRoot)
    : await buildManifest(root, slug, id, expanded.selections, registry, seed, repoBackend, personalPrompt);
  if (resumed) {
    if (manifest.task.parent_id) {
      throw validationError(
        'The slug belongs to a child task, which start cannot resume.',
        `Use a different slug for a new task. If creating the child task failed, end it with ${cliName()} end <task> --execute --json and run ${cliName()} child create again.`,
        { childRoot: taskRoot, parentId: manifest.task.parent_id }
      );
    }
    assertCheckoutProviders(manifest.repos);
    assertResumeCompatible(manifest, selectedRepoNames);
    assertResumeCheckoutCompatible(manifest, expanded.selections);
    assertResumeMaterializationCompatible(manifest, options.repoBackend);
    await assertResumeSourceCompatible(root, manifest, registry);
    assertResumeBaseRefsCompatible(manifest, seed.baseRefs);
  }
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const taskRepoPaths = Object.values(manifest.repos).map((repo) => repo.path);
  const selectedFullRepos = expanded.selections
    .filter((selection) => selection.checkout.type === 'full')
    .map((selection) => manifest.repos[selection.repo]!);
  const onlySourceRepos =
    selectedFullRepos.length > 0 && selectedFullRepos.every((repo) => materializationType(repo) === 'dangerously-cursor-source');
  const refreshLocalEnabled = options.refreshLocal !== false && !onlySourceRepos;
  // Refresh local source worktrees before manifest/mirror provisioning so the
  // subsequent ensureMirror() and worktree provisioning see the user's latest commits.
  // Skipping is non-destructive (dirty / detached / no-upstream / missing
  // local_path), so the refresh never blocks task creation.
  const hookOptions: HookOptions = { operation: 'create', executor: options.hookExecutor, confirm: options.confirm };
  const before = resumed ? [] : await planHooks(root, taskRoot, manifest, 'workspace.create.before', { executor: options.hookExecutor });
  const order = async () => hookOrder([...(resumed ? [] : [{ event: 'workspace.create.before' as const, plan: before }]),
    ...await globalHookEvents(root, taskRoot, manifest, resumed ? ['workspace.operation.failed'] : ['workspace.create.after', 'workspace.operation.failed'], options.hookExecutor)]);
  if (options.dryRun) {
    return { dryRun: true, taskRoot, task: manifest.task, resumed, repos: Object.keys(manifest.repos),
      hooks: publicHookPlan(before), hookOrder: await order(),
      repoHooks: 'unavailable-until-materialization', dependencies: dependencyMigration(options.deps !== undefined),
      ...sourceBackendWarning(manifest.repos) };
  }
  preflightCheckouts('start', manifest.repos);
  await assertCallerConfirmation('workspace.create.before', 'create', manifest, taskRoot, before, options.confirm, order);
  const input: StartContinuationInput = { seed, options, registry, expanded, taskRepoPaths, refreshLocalEnabled, resumed, hookOptions };
  return beginHookOperation(root, taskRoot, manifest, 'create', input,
    () => executePreparedStart(root, currentHookOperation()!));
}

async function executePreparedStart(root: string, operation: HookOperation): Promise<Record<string, unknown>> {
  const { taskRoot, manifest } = operation;
  const { seed, options, registry, expanded, taskRepoPaths, refreshLocalEnabled, resumed, hookOptions } = operation.input as StartContinuationInput;
  const roots = await findTaskRootsBySlug(root, manifest.task.slug);
  if ((!resumed && roots.length) || (resumed && (roots.length !== 1 || roots[0] !== taskRoot))) {
    throw blockingError('Task selection changed before creation acquired its operation lock.', 'Inspect the current tasks and retry the command.');
  }
  if (resumed && JSON.stringify(await readManifest(taskRoot)) !== JSON.stringify(manifest)) {
    throw blockingError('Task manifest changed before resume acquired its operation lock.', 'Retry against the current manifest.');
  }
  if (!resumed && await exists(taskRoot)) throw blockingError('The reserved creation path already exists.', 'Inspect the interrupted operation before creating or reusing this workspace.', { taskRoot });
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const hooks: unknown[] = [];
  const localRefresh: StartTaskLocalRefresh = { enabled: refreshLocalEnabled, repos: [] };
  let taskFilesRendered = false;
  try {
    if (!resumed) {
      const before = await lifecycleHooks(root, taskRoot, manifest, 'workspace.create.before', hookOptions, pendingHookResult);
      hooks.push(before);
      assertHooksAllowOperation(before);
    }
    await markHookMutation(root);
    await ensureDir(taskRoot);
    await prepareRepoPathParents(taskRoot, taskRepoPaths);
    if (!resumed) {
      precheckSourceRepos(manifest, new Set(Object.keys(manifest.repos)));
    }
    if (refreshLocalEnabled) {
      for (const selection of expanded.selections) {
        if (selection.checkout.type !== 'full') {
          continue;
        }
        const repoName = selection.repo;
        if (materializationType(manifest.repos[repoName]) === 'dangerously-cursor-source') {
          continue;
        }
        const entry = requireRepo(registry, repoName);
        const result = await pullLocalWorktree(entry);
        localRefresh.repos.push({ repo: repoName, ...result });
      }
    }
    await ensureDir(path.join(taskRoot, 'archive'));
    await ensureDir(path.join(taskRoot, 'quarantine'));
    await writeManifest(taskRoot, manifest);
    // Render task surfaces and the seeded current-task.md before provisioning, so a
    // start that fails on a repo still leaves a readable workspace and its seed.
    await renderTaskFiles(taskRoot, manifest, seed);
    taskFilesRendered = true;
    const worktreePool = await provisionRepos(root, taskRoot, manifest);

    await writeManifest(taskRoot, manifest);
    await renderTaskFiles(taskRoot, manifest, seed);
    const workspaceFile = workspaceFileName(manifest);
    const doctor = await doctorTask(taskRoot);
    if (!doctorAllowsLifecycle(doctor)) {
      throw validationError('Task doctor failed after start.', `Run ${cliName()} doctor for details before using this workspace.`, {
        taskRoot,
        doctor
      });
    }
    await clearStartFailure(taskRoot);
    return await finishHookMain(root, manifest, {
      taskRoot,
      workspaceFile,
      workspacePath: path.join(taskRoot, workspaceFile),
      resumed,
      task: manifest.task,
      repos: Object.keys(manifest.repos),
      businesses: expanded.businesses,
      businessRepoSelections: expanded.businessRepoSelections,
      repoSelections: expanded.selections,
      localRefresh,
      ...(worktreePool.length > 0 ? { worktreePool } : {}),
      sourceBranchStatus: sourceBranchStatuses(manifest),
      doctor,
      mainOperation: 'succeeded',
      hooks,
      dependencies: dependencyMigration(options.deps !== undefined),
      ...sourceBackendWarning(manifest.repos)
    }, resumed ? undefined : 'workspace.create.after');
  } catch (error) {
    if (!resumed && hasSourceBackend(manifest.repos)) {
      await removePath(taskRoot).catch(() => undefined);
      return failHookOperation(root, taskRoot, manifest, hookOptions, error);
    }
    if (!resumed && !taskFilesRendered) {
      return failHookOperation(root, taskRoot, manifest, hookOptions, error);
    }
    // The task directory stays for resume. Carrying taskRoot in the error lets the
    // CLI log this failure into the task's own context/runs.
    const failure = asCliError(error);
    if (!resumed) {
      await recordStartFailure(taskRoot, failure, undefined, rootStorage(root));
    }
    return failHookOperation(root, taskRoot, manifest, hookOptions, typeof failure.details?.taskRoot === 'string'
      ? failure
      : new CliError(failure.code, failure.message, failure.exitCode, failure.hint, { ...failure.details, taskRoot }));
  }
}

export async function addReposToTask(
  root: string,
  taskRoot: string,
  repoNames: string[],
  seed: Pick<ContextSeed, 'baseRefs'> = {},
  options: TaskRepoMutationOptions = {}
): Promise<Record<string, unknown>> {
  if (options.deps !== undefined) parseDepsMode(options.deps);
  const manifest = await readManifest(taskRoot);
  // A child task's baselines are parent commits; add-repo resolves base refs from origin.
  if (manifest.task.parent_id) {
    throw validationError(
      'add-repo does not support child tasks.',
      'A child task keeps the repositories chosen at child create. Create another child task from the parent with the repositories you need.',
      { taskRoot, parentId: manifest.task.parent_id }
    );
  }
  assertCheckoutProviders(manifest.repos);
  const expanded = await expandBusinessSelection(root, options.businessRepoPairs || [], options.businessAllNames || [], repoNames);
  const selectedRepoNames = expanded.selections.map((selection) => selection.repo);
  if (selectedRepoNames.length === 0) {
    throw configError('At least one --repo, --business-repo, or --business-all is required for add-repo.');
  }
  const registry = await readRegistry(root);
  const config = await readConfig(root);
  const repoBackend = options.repoBackend ? parseRepoBackend(options.repoBackend) : config.workspace.repo_backend;
  assertBaseRefOverrides(selectedRepoNames, seed.baseRefs);
  for (const selection of expanded.selections) {
    await assertExistingRepoSelectionCompatible(root, manifest, selection, registry, seed.baseRefs, options.repoBackend);
  }

  const addedRepos: string[] = [];
  const alreadyPresentRepos: string[] = [];
  const newSelections: RepoCheckoutSelection[] = [];
  for (const selection of expanded.selections) {
    if (manifest.repos[selection.repo]) {
      alreadyPresentRepos.push(selection.repo);
      continue;
    }
    addedRepos.push(selection.repo);
    newSelections.push(selection);
  }
  const repoPaths = planRepoTaskPaths(newSelections, registry, manifest.repos);
  const newRepos: Manifest['repos'] = {};
  for (const selection of newSelections) {
    newRepos[selection.repo] = await buildManifestRepo(
      root,
      manifest.task.slug,
      manifest.task.id,
      selection,
      registry,
      seed.baseRefs,
      repoBackend,
      repoPaths[selection.repo]
    );
  }
  const allRepoPaths = [...Object.values(manifest.repos).map((repo) => repo.path), ...Object.values(newRepos).map((repo) => repo.path)];
  assertRepoPathsUsable(taskRoot, allRepoPaths);
  const includeIncompleteRepos = async (): Promise<void> => {
    // Source-backend dirty checkouts legitimately retain a null baseline.
    for (const name of [...alreadyPresentRepos]) {
      const repo = manifest.repos[name];
      if ((materializationType(repo) !== 'dangerously-cursor-source' && repo.base_ref_resolved_sha === null) ||
          !await exists(repoWorkingPath(taskRoot, repo))) {
        addedRepos.push(name);
        alreadyPresentRepos.splice(alreadyPresentRepos.indexOf(name), 1);
      }
    }
  };
  // A repository removed with remove-repo comes back as a new checkout here, not as the removed one.
  const restorePointHintFields = async (): Promise<{ restorePointHints?: Awaited<ReturnType<typeof restorePointHints>> }> => {
    const hints = await restorePointHints(taskRoot, addedRepos);
    return hints.length > 0 ? { restorePointHints: hints } : {};
  };
  if (options.dryRun) {
    await includeIncompleteRepos();
    return { dryRun: true, taskRoot, task: manifest.task, addedRepos, alreadyPresentRepos, ...await restorePointHintFields(),
      hooks: [], hookOrder: hookOrder(await globalHookEvents(root, taskRoot, manifest,
        addedRepos.length ? ['workspace.repos.added', 'workspace.operation.failed'] : ['workspace.operation.failed'], options.hookExecutor)),
      repoHooks: 'unavailable-until-materialization', dependencies: dependencyMigration(options.deps !== undefined),
      ...sourceBackendWarning({ ...manifest.repos, ...newRepos }) };
  }
  preflightCheckouts('add-repo', { ...manifest.repos, ...newRepos });
  const hookOptions: HookOptions = { operation: 'add-repo', repos: addedRepos, executor: options.hookExecutor };
  return beginHookOperation(root, taskRoot, manifest, 'add-repo', { hookOptions }, async () => {
  try {
  if (JSON.stringify(await readManifest(taskRoot)) !== JSON.stringify(manifest)) {
    throw blockingError('Task manifest changed before add-repo acquired its operation lock.', 'Retry against the current manifest.');
  }
  // A prior add may have persisted its manifest before materialization. Resume
  // only explicitly requested missing repos; existing healthy repos stay no-op.
  await includeIncompleteRepos();
  await markHookMutation(root);
  await prepareRepoPathParents(taskRoot, allRepoPaths);

  const refreshLocalEnabled = options.refreshLocal !== false && repoBackend !== 'dangerously-cursor-source';
  const localRefresh: StartTaskLocalRefresh = { enabled: refreshLocalEnabled, repos: [] };
  if (refreshLocalEnabled) {
    for (const selection of newSelections) {
      if (selection.checkout.type !== 'full') {
        continue;
      }
      const entry = requireRepo(registry, selection.repo);
      const result = await pullLocalWorktree(entry);
      localRefresh.repos.push({ repo: selection.repo, ...result });
    }
  }

  Object.assign(manifest.repos, newRepos);
  await writeManifest(taskRoot, manifest);
  const worktreePool = await provisionRepos(root, taskRoot, manifest, addedRepos);
  await writeManifest(taskRoot, manifest);
  await renderTaskFiles(taskRoot, manifest, {});
  const workspaceFile = workspaceFileName(manifest);
  const doctor = await doctorTask(taskRoot);
  if (!doctorAllowsLifecycle(doctor)) {
    throw validationError('Task doctor failed after add-repo.', `Run ${cliName()} doctor for details before using this workspace.`, {
      taskRoot,
      doctor
    });
  }
  return await finishHookMain(root, manifest, {
    taskRoot,
    workspaceFile,
    workspacePath: path.join(taskRoot, workspaceFile),
    task: manifest.task,
    repos: Object.keys(manifest.repos),
    addedRepos,
    alreadyPresentRepos,
    ...await restorePointHintFields(),
    businesses: expanded.businesses,
    businessRepoSelections: expanded.businessRepoSelections,
    repoSelections: expanded.selections,
    localRefresh,
    ...(worktreePool.length > 0 ? { worktreePool } : {}),
    sourceBranchStatus: sourceBranchStatuses(manifest, selectedRepoNames),
    doctor,
    mainOperation: 'succeeded',
    hooks: [],
    dependencies: dependencyMigration(options.deps !== undefined),
    ...sourceBackendWarning(manifest.repos)
  }, addedRepos.length ? 'workspace.repos.added' : undefined);
  } catch (error) {
    return failHookOperation(root, taskRoot, manifest, hookOptions, error);
  }
  });
}

export async function listTasks(root: string): Promise<Array<Record<string, unknown>>> {
  const tasksDir = rootPaths(root).tasks;
  if (!(await exists(tasksDir))) {
    return [];
  }
  const result: Array<Record<string, unknown>> = [];
  for (const entry of await fs.readdir(tasksDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || isTransientTaskDir(entry.name)) {
      continue;
    }
    const taskRoot = path.join(tasksDir, entry.name);
    if (!(await exists(path.join(taskRoot, 'context', 'manifest.yaml')))) {
      continue;
    }
    const manifest = await readManifest(taskRoot);
    const workspaceFile = workspaceFileName(manifest);
    result.push({
      name: entry.name,
      id: manifest.task.id,
      slug: manifest.task.slug,
      workspaceName: manifest.task.workspace_name,
      workspaceFile,
      workspacePath: path.join(taskRoot, workspaceFile),
      root: taskRoot,
      createdAt: manifest.task.created_at,
      repoCount: Object.keys(manifest.repos).length,
      ...(manifest.task.parent_id ? { parentId: manifest.task.parent_id } : {})
    });
  }
  return result;
}

export async function statusTask(taskRoot: string): Promise<Record<string, unknown>> {
  const manifest = await readManifest(taskRoot);
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const repos: Record<string, unknown> = {};
  for (const [name, repo] of Object.entries(manifest.repos)) {
    const repoPath = repoWorkingPath(taskRoot, repo);
    const branch = git(['branch', '--show-current'], repoPath, true).stdout.trim();
    const head = git(['rev-parse', '--short', 'HEAD'], repoPath, true).stdout.trim();
    const dirty = git(['status', '--porcelain'], repoPath, true).stdout.trim();
    const dirtyLines = dirty ? dirty.split('\n') : [];
    const originResult = git(['remote', 'get-url', 'origin'], repoPath, true);
    const plan = checkoutRuntime(repo);
    const core: Record<StatusRepoKey, unknown> = {
      path: repoPath,
      logicalPath: repo.path,
      branch,
      head,
      dirty: dirtyLines,
      origin: originResult.status === 0 ? originResult.stdout.trim() : null,
      source: repo.source,
      materialization: materializationType(repo),
      sourceBranch: sourceBranchPublicStatus(name, repo, { currentBranch: branch || null, dirty: dirtyLines }),
      checkout: plan,
      businesses: businessRuntime(repo),
      runtime: repo.runtime,
      lastFetch: repo.fetch
    };
    // A provider's block goes between `businesses` and `runtime`, after the keys the core owns (the loader rejects a runtimeKey that is one of them).
    const { runtime, lastFetch, ...leading } = core;
    repos[name] = {
      ...leading,
      ...Object.fromEntries(checkoutProviders().map((provider) => [provider.runtimeKey, plan.type === provider.type ? plan : null])),
      runtime,
      lastFetch
    };
  }
  return { task: manifest.task, repos };
}

interface EndTaskOptions {
  hookExecutor?: HookExecutor;
  confirm?: string;
  archiveUntracked?: boolean;
  archiveUnpushed?: boolean;
  reclaim?: ReclaimMode;
}

interface RepoEndPlan {
  block: string[];
  archive: string[];
  delete: string[];
  unpushed: UnpushedCommit[];
  errors: Array<Record<string, unknown>>;
  neverCreated?: true;
}

function hasAnyPlannedPath(plan: Record<string, RepoEndPlan>, bucket: 'block' | 'archive' | 'delete' | 'unpushed'): boolean {
  return Object.values(plan).some((repoPlan) => repoPlan[bucket].length > 0);
}

function unpushedShas(repoPlan: RepoEndPlan): string {
  return repoPlan.unpushed.map((commit) => commit.sha).join('\n');
}

function taskSurfaceFiles(manifest: Manifest): string[] {
  return ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/task-context.mdc', workspaceFileName(manifest)];
}

// Top-level entries that chora owns in a task root. Anything else is user
// work product (non-code drafts and research files for repository-free tasks) and
// must be protected from teardown.
function managedRootEntries(manifest: Manifest): Set<string> {
  return new Set(['context', 'repos', 'archive', 'quarantine', 'AGENTS.md', 'CLAUDE.md', '.cursor', workspaceFileName(manifest)]);
}

const TASK_FILES_PLAN_KEY = '__task-files__';
const QUARANTINE_PLAN_KEY = '__quarantine__';
const RESERVED_PLAN_KEYS = new Set([TASK_FILES_PLAN_KEY, QUARANTINE_PLAN_KEY]);

// Registered repo names match [A-Za-z0-9._-]+, so a ':' can never occur; the
// escaped form keeps a repo whose name equals a reserved plan key visible
// without overwriting the task-root or quarantine pseudo plans.
function repoPlanEntryKey(name: string): string {
  return RESERVED_PLAN_KEYS.has(name) ? `__repo:${name}` : name;
}

interface EndPlanParts {
  repoPlans: Record<string, RepoEndPlan>;
  quarantinePlan: RepoEndPlan | null;
  taskFiles: RepoEndPlan | null;
  hasBlock: boolean;
}

function toEndPlan(parts: EndPlanParts): Record<string, RepoEndPlan> {
  const plan: Record<string, RepoEndPlan> = {};
  for (const [name, repoPlan] of Object.entries(parts.repoPlans)) {
    plan[repoPlanEntryKey(name)] = repoPlan;
  }
  if (parts.quarantinePlan) {
    plan[QUARANTINE_PLAN_KEY] = parts.quarantinePlan;
  }
  if (parts.taskFiles) {
    plan[TASK_FILES_PLAN_KEY] = parts.taskFiles;
  }
  return plan;
}

function partsHavePlannedPath(parts: EndPlanParts, bucket: 'block' | 'archive' | 'delete' | 'unpushed'): boolean {
  return (
    hasAnyPlannedPath(parts.repoPlans, bucket) ||
    (parts.quarantinePlan?.[bucket].length ?? 0) > 0 ||
    (parts.taskFiles?.[bucket].length ?? 0) > 0
  );
}

// Scan the task root itself for user work product. Repository teardown only ever
// looked inside repos/, so drafts at the root of a repository-free
// task would otherwise be reclaimed with the terminating sentinel. Build/cache
// segments ride the sentinel as delete entries; everything else is archived.
async function planTaskRootFiles(taskRoot: string, manifest: Manifest): Promise<RepoEndPlan | null> {
  const managed = managedRootEntries(manifest);
  const taskFilePlan: RepoEndPlan = { block: [], archive: [], delete: [], unpushed: [], errors: [] };
  for (const entry of await fs.readdir(taskRoot, { withFileTypes: true })) {
    // Do not skip names containing the terminating infix: end's own sentinels live
    // outside the live task root, while a user file such as
    // "prompt.terminating-notes.md" is work product that must be archived.
    if (managed.has(entry.name)) {
      continue;
    }
    if (entry.name === '.claude' && entry.isDirectory()) {
      await planClaudeDirectory(taskRoot, taskFilePlan);
      continue;
    }
    taskFilePlan[classifyReclaim('??', entry.name)].push(entry.name);
  }
  return taskFilePlan.archive.length > 0 || taskFilePlan.delete.length > 0 ? taskFilePlan : null;
}

// Claude Code started at the task root keeps .claude/scheduled_tasks.lock there while
// it runs. The lock is runtime state, so it rides the sentinel instead of requiring
// --archive-untracked; every other .claude/ entry (settings, skills, notes) is still
// archived on its own, and an empty .claude/ holds nothing to protect. A directory
// that cannot be listed is archived whole, as before, so execute surfaces the error.
async function planClaudeDirectory(taskRoot: string, taskFilePlan: RepoEndPlan): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(path.join(taskRoot, '.claude'), { withFileTypes: true });
  } catch {
    taskFilePlan.archive.push('.claude');
    return;
  }
  if (entries.length === 0) {
    taskFilePlan.delete.push('.claude');
    return;
  }
  for (const entry of entries) {
    const relative = `.claude/${entry.name}`;
    taskFilePlan[entry.name === 'scheduled_tasks.lock' && entry.isFile() ? 'delete' : classifyReclaim('??', relative)].push(relative);
  }
}

// A start or add-repo that failed part-way can leave manifest repos whose checkout
// was never created. Only provable absence counts, and only while nothing teardown
// reclaims unplanned could be that checkout moved: then a provider checkout keeps its
// whole clone inside its directory, but a worktree's task branch and registration
// live in the shared mirror, where teardown deletes that branch. A mirror that does
// not exist holds neither, which is the case for a repo the failed run never reached.
async function checkoutNeverCreated(repoPath: string, repo: ManifestRepo): Promise<boolean> {
  if (!(await provablyAbsent(repoPath))) {
    return false;
  }
  if (checkoutProviderOwns(repo) || (await provablyAbsent(repo.cache))) {
    return true;
  }
  const branch = git(['--git-dir', repo.cache, 'for-each-ref', '--format=%(refname)', `refs/heads/${repo.task_branch}`], undefined, true);
  const worktrees = git(['--git-dir', repo.cache, 'worktree', 'list', '--porcelain'], undefined, true);
  if (branch.status !== 0 || branch.stdout.trim() !== '' || worktrees.status !== 0) {
    return false;
  }
  try {
    const target = await canonicalHookPath(repoPath);
    for (const line of worktrees.stdout.split('\n')) {
      if (line.startsWith('worktree ') && (await canonicalHookPath(line.slice('worktree '.length))) === target) {
        return false;
      }
    }
  } catch {
    // The mirror is shared across tasks; a registration that cannot be resolved might be this checkout.
    return false;
  }
  return true;
}

// A provider's checkout (any materialization the core does not own) lives entirely inside its own directory.
function checkoutProviderOwns(repo: ManifestRepo): boolean {
  return !['worktree', 'dangerously-cursor-source'].includes(materializationType(repo));
}

async function provablyAbsent(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

// Teardown copies context/ and the task surface files into the archive and blocks on a
// non-empty quarantine/; of repos/, archive/ and .cursor/ it plans only the worktree and
// provider checkouts (a source-backed repo is planned in its source path) and reclaims the
// rest with the task root. A directory there that chora did not create could be a
// missing checkout moved, so it keeps every missing checkout from counting as never
// created. Files and symlinks cannot hold a clone.
const UNPLANNED_TASK_DIRECTORIES = new Set(['repos', 'archive', '.cursor']);

async function unplannedAreasMayHoldCheckout(taskRoot: string, manifest: Manifest): Promise<boolean> {
  const repos = Object.values(manifest.repos);
  const checkouts = new Set(repos.filter((repo) => materializationType(repo) !== 'dangerously-cursor-source').map((repo) => repo.path));
  const created = new Set(['.cursor/rules']);
  // Provisioning creates the parent directories of every repo path, a source-backed one's included.
  for (const { path: repoPath } of repos) {
    const segments = repoPath.split('/');
    for (let index = 2; index < segments.length; index += 1) {
      created.add(segments.slice(0, index).join('/'));
    }
  }
  const holdsUnknownDirectory = async (dir: string): Promise<boolean> => {
    for (const entry of await fs.readdir(path.join(taskRoot, dir), { withFileTypes: true })) {
      const child = `${dir}/${entry.name}`;
      if (entry.isDirectory() && !checkouts.has(child) && (!created.has(child) || (await holdsUnknownDirectory(child)))) {
        return true;
      }
    }
    return false;
  };
  try {
    for (const entry of await fs.readdir(taskRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && UNPLANNED_TASK_DIRECTORIES.has(entry.name) && (await holdsUnknownDirectory(entry.name))) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

async function buildEndPlan(taskRoot: string, manifest: Manifest): Promise<EndPlanParts> {
  const repoPlans: Record<string, RepoEndPlan> = {};
  let hasBlock = false;
  const quarantineDir = path.join(taskRoot, 'quarantine');
  let quarantinePlan: RepoEndPlan | null = null;
  if (await exists(quarantineDir)) {
    const quarantineEntries = await fs.readdir(quarantineDir).catch(() => []);
    if (quarantineEntries.length > 0) {
      hasBlock = true;
      quarantinePlan = {
        block: quarantineEntries,
        archive: [],
        delete: [],
        unpushed: [],
        errors: [
          {
            reason: 'quarantine-not-empty',
            hint: 'Inspect, export, or remove quarantined repos before teardown.'
          }
        ]
      };
    }
  }
  const taskFiles = await planTaskRootFiles(taskRoot, manifest);
  let mayHoldMovedCheckout: boolean | undefined;
  for (const [name, repo] of Object.entries(manifest.repos)) {
    const repoPath = repoWorkingPath(taskRoot, repo);
    const sourceBackend = materializationType(repo) === 'dangerously-cursor-source';
    // -z keeps non-ASCII and other special paths verbatim instead of quoted and
    // octal-escaped, so planned paths can be opened and moved as listed.
    const statusArgs = sourceBackend
      ? ['status', '--porcelain=v1', '-z', '--untracked-files=normal']
      : ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'];
    repoPlans[name] = { block: [], archive: [], delete: [], unpushed: [], errors: [] };
    // A reserved pseudo key would alias this repo in the public plan and confuse
    // execution's task-root/repo split. Refuse all moves while both exist; the
    // repo plan is emitted under its escaped __repo:<name> key.
    if (RESERVED_PLAN_KEYS.has(name)) {
      hasBlock = true;
      repoPlans[name].block.push('<reserved-plan-key>');
      repoPlans[name].errors.push({
        reason: 'reserved-plan-key',
        key: name,
        hint: `Rename the registered repository; "${name}" is reserved for task-level end planning.`
      });
    }
    if (
      !sourceBackend &&
      (await checkoutNeverCreated(repoPath, repo)) &&
      !(mayHoldMovedCheckout ??= await unplannedAreasMayHoldCheckout(taskRoot, manifest))
    ) {
      repoPlans[name].neverCreated = true;
      continue;
    }
    const statusResult = git(statusArgs, repoPath, true);
    if (statusResult.status !== 0) {
      hasBlock = true;
      repoPlans[name].block.push('<git-status-failed>');
      repoPlans[name].errors.push({
        command: `git ${statusArgs.join(' ')}`,
        status: statusResult.status,
        stderr: statusResult.stderr,
        stdout: statusResult.stdout
      });
      continue;
    }
    const entries = statusEntries(statusResult.stdout);
    if (sourceBackend) {
      if (entries.length > 0) {
        hasBlock = true;
        repoPlans[name].block.push(...entries.map((entry) => entry.file));
      }
      continue;
    }
    const ignoredDirectories: string[] = [];
    for (const { status, file: filePath } of entries) {
      if (status !== '??' && status !== '!!') {
        hasBlock = true;
        repoPlans[name].block.push(filePath);
        continue;
      }
      const bucket = classifyReclaim(status, filePath);
      repoPlans[name][bucket].push(filePath);
      if (bucket === 'delete' && status === '!!' && filePath.endsWith('/') && !isReclaimDeleteArtifact(filePath)) {
        ignoredDirectories.push(filePath);
      }
    }
    for (const directory of ignoredDirectories) {
      if (coveredByArchivedDirectory(directory, repoPlans[name].archive)) {
        continue;
      }
      try {
        repoPlans[name].archive.push(...(await protectedPathsInIgnoredDirectory(repoPath, directory)));
      } catch (error) {
        hasBlock = true;
        repoPlans[name].block.push(directory);
        repoPlans[name].errors.push({
          reason: 'ignored-directory-unreadable',
          path: directory,
          error: asCliError(error).message,
          hint: 'end could not check this ignored directory for protected files. Make it readable, or remove it yourself if nothing in it is needed, then retry.'
        });
      }
    }
    repoPlans[name].archive = repoPlans[name].archive.filter((filePath) => !coveredByArchivedDirectory(filePath, repoPlans[name].archive));
    const unpushed = listUnpushedCommits(repoPath, repo);
    if (unpushed.error) {
      hasBlock = true;
      repoPlans[name].block.push('<git-log-failed>');
      repoPlans[name].errors.push(unpushed.error);
      continue;
    }
    repoPlans[name].unpushed = unpushed.commits;
  }
  return { repoPlans, quarantinePlan, taskFiles, hasBlock };
}

async function bundleUnpushedCommits(
  taskRoot: string,
  manifest: Manifest,
  repoPlans: Record<string, RepoEndPlan>,
  archiveStaging: string,
  archiveFinal: string
): Promise<Array<Record<string, unknown>>> {
  const bundles: Array<Record<string, unknown>> = [];
  for (const [name, repoPlan] of Object.entries(repoPlans)) {
    if (repoPlan.unpushed.length === 0) {
      continue;
    }
    const repo = manifest.repos[name];
    const repoPath = repoWorkingPath(taskRoot, repo);
    const relativeBundle = path.join('unpushed', `${name}.bundle`);
    const bundleFile = path.join(archiveStaging, relativeBundle);
    await ensureDir(path.join(archiveStaging, 'unpushed'));
    const { tips, exclusions } = unpushedRevisions(repoPath, repo);
    const args = ['bundle', 'create', bundleFile, ...tips, '--not', ...exclusions];
    const result = git(args, repoPath, true);
    if (result.status !== 0) {
      throw gitError('Could not bundle unpushed commits before teardown.', 'Push the commits or fix the repository, then retry end --execute.', {
        repo: name,
        command: `git ${args.join(' ')}`,
        status: result.status,
        stderr: result.stderr
      });
    }
    // git bundle create drops a requested tip whose commit is excluded, so report
    // the refs the bundle actually stores.
    const heads = git(['bundle', 'list-heads', bundleFile], repoPath).stdout;
    bundles.push({
      repo: name,
      bundle: path.join(archiveFinal, relativeBundle),
      refs: heads.split('\n').filter(Boolean).map((line) => line.slice(line.indexOf(' ') + 1)),
      commits: repoPlan.unpushed.map((commit) => commit.sha)
    });
  }
  return bundles;
}

async function stagingWithProtectedFiles(archiveDir: string, id: string): Promise<string[]> {
  if (!(await exists(archiveDir))) {
    return [];
  }
  const prefix = `${id}${TERMINATING_INFIX}`;
  const stranded: string[] = [];
  for (const entry of (await fs.readdir(archiveDir)).filter((name) => name.startsWith(prefix)).sort()) {
    const staging = path.join(archiveDir, entry);
    // Either directory may hold the only remaining copy: protected-untracked/<repo>/
    // for files moved out of the repos, task-files/ for drafts moved from the task
    // root. Presence alone strands the run (we do not require non-emptiness): the
    // directory only exists because a run died before the archive rename.
    const hasProtectedUntracked = await exists(path.join(staging, 'protected-untracked'));
    const hasTaskFiles = await exists(path.join(staging, 'task-files'));
    if (hasProtectedUntracked || hasTaskFiles) {
      stranded.push(staging);
    }
  }
  return stranded;
}

// An aborted teardown must not lose the protected files it already moved out of the
// repos. A path that exists again (recreated in the meantime, or only partly removed)
// keeps its current content; the archived copy is put beside it. The new archive is
// then discarded.
async function putBackProtectedUntracked(
  taskRoot: string,
  manifest: Manifest,
  moved: Record<string, string[]>,
  archiveDir: string,
  movedTaskFiles: string[],
  restoredInfix: string
): Promise<string[]> {
  const restoredAside: string[] = [];
  const suffix = `${restoredInfix}${Date.now()}`;
  const putBack = async (baseDir: string, archiveRelative: string, label: string, filePaths: string[]): Promise<void> => {
    for (const filePath of filePaths) {
      const archived = path.join(archiveDir, archiveRelative, filePath);
      if (await exists(path.join(baseDir, filePath))) {
        const aside = `${filePath.replace(/\/+$/, '')}${suffix}`;
        await copyInto(archived, path.join(baseDir, aside));
        restoredAside.push(`${label}/${aside}`);
        continue;
      }
      await copyInto(archived, path.join(baseDir, filePath));
    }
  };
  for (const [name, filePaths] of Object.entries(moved)) {
    await putBack(repoWorkingPath(taskRoot, manifest.repos[name]), path.join('protected-untracked', name), name, filePaths);
  }
  await putBack(taskRoot, 'task-files', TASK_FILES_PLAN_KEY, movedTaskFiles);
  await removeTree(archiveDir);
  return restoredAside;
}

function pruneWorktreeMirrors(manifest: Manifest): Array<Record<string, unknown>> {
  const worktreeRepos = Object.values(manifest.repos).filter((repo) => materializationType(repo) === 'worktree');
  const mirrors = [...new Set(worktreeRepos.map((repo) => repo.cache))];
  const pruned = mirrors.map((mirror) => {
    // Prune skips locked worktrees: free the checkout of a start that was killed while its pool claim moved the entry in.
    unlockAbandonedClaims(mirror);
    const result = git(['--git-dir', mirror, 'worktree', 'prune'], undefined, true);
    return {
      mirror,
      status: result.status,
      stderr: result.stderr.trim() || null
    };
  });
  // The task root was renamed to the terminating sentinel above, so the prune just
  // unregistered every task worktree. Now drop each torn-down task's own
  // refs/heads/task/* branch from the shared mirror. A worktree task branch otherwise
  // lingers in the shared bare mirror forever, keeping dead task objects
  // reachable and growing packed-refs for every task ever run. task_branch is unique per
  // task id and is no longer checked out after the prune, so the delete is safe; it uses
  // allowFailure so a rare crash-orphaned branch never blocks teardown.
  for (const repo of worktreeRepos) {
    git(['--git-dir', repo.cache, 'branch', '-D', repo.task_branch], undefined, true);
  }
  return pruned;
}

// Children end first, so a child never outlives the parent that its base
// commits, inherited materials and handed-back results belong to.
async function activeChildRefs(root: string, manifest: Manifest): Promise<TaskRef[]> {
  return (await activeChildTasks(root, manifest.task.id)).map(taskRef);
}

function activeChildrenError(children: TaskRef[], plan: unknown): CliError {
  return blockingError('Task has active child tasks.', 'End each child task before its parent; details.children lists them.', { children, plan });
}

export async function endTask(
  root: string,
  taskRoot: string,
  execute: boolean,
  options: EndTaskOptions = {}
): Promise<Record<string, unknown>> {
  const manifest = await readManifest(taskRoot);
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const planParts = await buildEndPlan(taskRoot, manifest);
  const children = await activeChildRefs(root, manifest);
  const plan = toEndPlan(planParts);
  const hasArchive = partsHavePlannedPath(planParts, 'archive');
  const hasUnpushed = partsHavePlannedPath(planParts, 'unpushed');
  const planEvent = (event: HookEvent) => planHooks(root, taskRoot, manifest, event, { executor: options.hookExecutor });
  const planAll = async (): Promise<PlannedHookEvent[]> => [
    { event: 'workspace.destroy.before', plan: await planEvent('workspace.destroy.before') },
    { event: 'workspace.destroy.after', plan: await planEvent('workspace.destroy.after') },
    { event: 'workspace.operation.failed', plan: await planEvent('workspace.operation.failed') }
  ];
  if (!execute) {
    const [before, after, failure] = await planAll();
    return {
      dryRun: true,
      task: manifest.task,
      hasBlock: planParts.hasBlock || children.length > 0,
      ...(children.length > 0 ? { children } : {}),
      requiresArchiveUntracked: hasArchive,
      requiresArchiveUnpushed: hasUnpushed,
      plan,
      hooks: { before: publicHookPlan(before!.plan), after: publicHookPlan(after!.plan), failure: publicHookPlan(failure!.plan) },
      hookOrder: hookOrder([before!, after!, failure!])
    };
  }
  if (children.length > 0) {
    throw activeChildrenError(children, plan);
  }
  if (planParts.hasBlock) {
    throw blockingError('Task has blocking repository state.', 'Commit, discard, export patches, or repair unreadable repos before end --execute.', {
      plan
    });
  }
  if (hasArchive && !options.archiveUntracked) {
    throw blockingError('Task has protected untracked files.', 'Re-run with --archive-untracked to archive them before teardown.', {
      plan
    });
  }
  if (hasUnpushed && !options.archiveUnpushed) {
    throw blockingError(
      'Task has commits that no remote-tracking branch contains.',
      'Push them (run git fetch origin first if they are already pushed), or re-run with --archive-unpushed to save them as Git bundles in the archive before teardown.',
      { plan }
    );
  }
  const archiveFinal = path.join(rootPaths(root).archive, manifest.task.id);
  // Only an interrupted or failed end --execute leaves either of these behind, and
  // they may hold the only copy of the protected files that run moved out of the
  // repos; gc would delete a leftover staging directory.
  if (await exists(archiveFinal)) {
    throw blockingError(
      'An archive for this task already exists.',
      'An earlier end --execute was interrupted or failed after archiving. Copy anything you still need from it back into the repos, move it out of archive/, then retry.',
      { archiveRoot: archiveFinal }
    );
  }
  const strandedStaging = await stagingWithProtectedFiles(rootPaths(root).archive, manifest.task.id);
  if (strandedStaging.length > 0) {
    throw blockingError(
      'An earlier end --execute left protected files in a staging directory.',
      `It was interrupted or failed after moving them out of the task. Copy anything under protected-untracked/<repo>/ that is missing from the repos back to its path, and anything under task-files/ that is missing from the task root back beside it, remove that directory yourself (${cliName()} gc would also delete the leftover staging of every other task), then retry.`,
      { staging: strandedStaging }
    );
  }
  await assertCallerConfirmation('workspace.destroy.before', 'destroy', manifest, taskRoot, await planEvent('workspace.destroy.before'), options.confirm,
    async () => hookOrder(await planAll()));
  const hookOptions: HookOptions = { operation: 'destroy', executor: options.hookExecutor, confirm: options.confirm };
  return beginHookOperation(root, taskRoot, manifest, 'destroy', { options, hookOptions },
    () => executePreparedEnd(root, currentHookOperation()!));
}

async function executePreparedEnd(root: string, operation: HookOperation): Promise<Record<string, unknown>> {
  const { taskRoot } = operation;
  const options = operation.input.options as EndTaskOptions;
  const manifest = await readManifest(taskRoot);
  if (JSON.stringify(manifest) !== JSON.stringify(operation.manifest)) throw blockingError('Task manifest changed before end acquired its operation lock.', 'Retry against the current manifest.');
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const planParts = await buildEndPlan(taskRoot, manifest);
  const plan = toEndPlan(planParts);
  // child create records a child while holding this lock, so this check also
  // sees a child created after the one in endTask.
  const children = await activeChildRefs(root, manifest);
  if (children.length > 0) {
    throw activeChildrenError(children, plan);
  }
  if (planParts.hasBlock || (partsHavePlannedPath(planParts, 'archive') && !options.archiveUntracked)
    || (partsHavePlannedPath(planParts, 'unpushed') && !options.archiveUnpushed)) {
    throw blockingError('Task state changed before end acquired its operation lock.', 'Inspect the current repository state before retrying.', { plan });
  }
  const releaseHookLock = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
  let endResult: Record<string, unknown> | undefined;
  let operationError: unknown;
  try {
  const hookOptions = operation.input.hookOptions as HookOptions;
  let failureEvent: HookEventRecord | undefined;
  let afterEvent: HookEventRecord;
  let before: HookSummary;
  try {
    await assertNoLiveRepoHooks(root, manifest.task.id);
    // Freeze every deferred execution closure before any archive/removal action.
    const beforeEvent = await prepareLifecycleHookEvent(root, taskRoot, manifest, 'workspace.destroy.before', hookOptions);
    afterEvent = await prepareLifecycleHookEvent(root, taskRoot, manifest, 'workspace.destroy.after', hookOptions);
    failureEvent = await prepareLifecycleHookEvent(root, taskRoot, manifest, 'workspace.operation.failed', hookOptions);
    before = await dispatchLifecycleHookEvent(root, beforeEvent, pendingHookResult);
    assertHooksAllowOperation(before);
  } catch (error) {
    return await failHookOperation(root, taskRoot, manifest, hookOptions, error);
  }
  await markHookMutation(root);
  const archiveFinal = path.join(rootPaths(root).archive, manifest.task.id);
  let committed = false;
  let unpushedBundles: Array<Record<string, unknown>> = [];
  let archiveIndex: string | null = null;
  try {
  const archiveStaging = path.join(rootPaths(root).archive, `${manifest.task.id}${TERMINATING_INFIX}${Date.now()}-${taskId()}`);
  await ensureDir(archiveStaging);
  await copyInto(path.join(taskRoot, 'context'), path.join(archiveStaging, 'context'));
  // A start that failed before rendering the task leaves none of them.
  for (const filePath of taskSurfaceFiles(manifest)) {
    if (!(await provablyAbsent(path.join(taskRoot, filePath)))) {
      await copyInto(path.join(taskRoot, filePath), path.join(archiveStaging, filePath));
    }
  }
  // Bundling only reads the repos, so it runs before protected files are moved
  // out of them: a failed bundle can discard the staging copy without losing work.
  try {
    unpushedBundles = await bundleUnpushedCommits(taskRoot, manifest, planParts.repoPlans, archiveStaging, archiveFinal);
  } catch (error) {
    await removeTree(archiveStaging);
    throw error;
  }
  // Each entry is recorded once its staged copy is complete and before it is removed
  // from the repo, so a failure part-way can put back everything already taken out.
  const moved: Record<string, string[]> = {};
  const movedTaskFiles: string[] = [];
  try {
    if (planParts.taskFiles) {
      for (const filePath of planParts.taskFiles.archive) {
        await copyInto(path.join(taskRoot, filePath), path.join(archiveStaging, 'task-files', filePath));
        movedTaskFiles.push(filePath);
        await removeTree(path.join(taskRoot, filePath));
      }
    }
    for (const [name, repoPlan] of Object.entries(planParts.repoPlans)) {
      const repoPath = repoWorkingPath(taskRoot, manifest.repos[name]!);
      moved[name] = [];
      // Rescue protected/untracked work into the archive. Build/cache artifacts in
      // the delete bucket are intentionally NOT unlinked here: the whole task root is
      // renamed to a sentinel below and reclaimed wholesale, so deleting a large
      // node_modules file-by-file in the foreground would just reintroduce the stall.
      for (const filePath of repoPlan.archive) {
        await copyInto(path.join(repoPath, filePath), path.join(archiveStaging, 'protected-untracked', name, filePath));
        moved[name].push(filePath);
        await removeTree(path.join(repoPath, filePath));
      }
    }
  } catch (error) {
    const restoredAside = await putBackProtectedUntracked(taskRoot, manifest, moved, archiveStaging, movedTaskFiles, rootStorage(root).restoredInfix);
    throw blockingError(
      'Could not move protected untracked files into the archive.',
      'Any protected files already moved were put back into the task. Fix the failure in details.error (for example file permissions), then retry end --execute.',
      { error: asCliError(error).message, restoredAside }
    );
  }
  // Re-plan to catch state that changed during archival. Delete-bucket entries are
  // expected to remain (they ride along with the sentinel and are reclaimed with
  // it); a new block, a still-unarchived protected/untracked entry, or a different
  // set of unpushed commits than the bundles captured aborts.
  const finalParts = await buildEndPlan(taskRoot, manifest);
  const unpushedChanged = Object.keys(manifest.repos).some(
    (name) => unpushedShas(finalParts.repoPlans[name]!) !== unpushedShas(planParts.repoPlans[name]!)
  );
  if (finalParts.hasBlock || partsHavePlannedPath(finalParts, 'archive') || unpushedChanged) {
    const restoredAside = await putBackProtectedUntracked(taskRoot, manifest, moved, archiveStaging, movedTaskFiles, rootStorage(root).restoredInfix);
    throw blockingError(
      'Task state changed during teardown.',
      'Any protected files already moved were put back into the task. Inspect the final plan before retrying end --execute.',
      { plan: toEndPlan(finalParts), restoredAside }
    );
  }
  // Until the task root is renamed the task is still live, so a failure of either
  // rename puts the moved files back and discards the new archive wherever it is.
  const terminatingTaskRoot = `${taskRoot}${TERMINATING_INFIX}${Date.now()}-${taskId()}`;
  let archiveDir = archiveStaging;
  try {
    await fs.rename(archiveStaging, archiveFinal);
    archiveDir = archiveFinal;
    // The rename below is the atomic commit point of teardown: once the task root
    // carries the `.terminating-` infix it is logically gone (ls, resolveTask, and
    // mirror scans all skip it). Freeing the disk underneath it is a separate,
    // potentially slow recursive unlink that does not need to block the caller.
    await fs.rename(taskRoot, terminatingTaskRoot);
  } catch (error) {
    const restoredAside = await putBackProtectedUntracked(taskRoot, manifest, moved, archiveDir, movedTaskFiles, rootStorage(root).restoredInfix);
    throw blockingError(
      'Could not finish teardown.',
      'Any protected files already moved were put back into the task and the new archive was removed. Fix the failure in details.error (for example directory permissions), then retry end --execute.',
      { error: asCliError(error).message, restoredAside }
    );
  }
  committed = true;
  archiveIndex = await appendArchiveIndex(root, manifest, archiveFinal);
  const worktreePrune = pruneWorktreeMirrors(manifest);
  const reclaimMode: ReclaimMode = options.reclaim ?? 'background';
  let reclaim: Record<string, unknown>;
  if (reclaimMode === 'sync') {
    await removeTree(terminatingTaskRoot);
    reclaim = { mode: 'sync', sentinel: terminatingTaskRoot, reclaimed: true };
  } else {
    const pid = spawnBackgroundReclaim(terminatingTaskRoot);
    reclaim = { mode: 'background', sentinel: terminatingTaskRoot, pid };
  }
  return endResult = await finishHookMain(root, manifest, { dryRun: false, mainOperation: 'succeeded', archiveRoot: archiveFinal, archiveIndex,
    removedTaskRoot: taskRoot, reclaim, worktreePrune, unpushedBundles, plan, hooks: [before] }, 'workspace.destroy.after');
  } catch (error) {
    if (committed) {
      return endResult = await finishHookMain(root, manifest, { dryRun: false, mainOperation: 'succeeded', archiveRoot: archiveFinal, archiveIndex,
        removedTaskRoot: taskRoot, maintenanceError: (error as Error).message, unpushedBundles, hooks: [before], plan }, 'workspace.destroy.after');
    }
    return await failHookOperation(root, taskRoot, manifest, hookOptions, error);
  }
  } catch (error) {
    operationError = error;
  } finally {
    try { await releaseHookLock(); }
    catch (error) {
      if (!endResult) throw error;
      endResult.maintenanceError = `${endResult.maintenanceError ?? ''} Hook lock release failed: ${(error as Error).message}`.trim();
    }
  }
  throw operationError;
}

// Archive directories are named by task id only; the index lets people and agents
// find an ended task by slug or display name. It is best-effort: teardown has
// already committed when it runs, so a failed append is reported as null.
async function appendArchiveIndex(root: string, manifest: Manifest, archiveRoot: string): Promise<string | null> {
  const indexPath = path.join(rootPaths(root).archive, 'index.jsonl');
  const entry = {
    endedAt: new Date().toISOString(),
    id: manifest.task.id,
    slug: manifest.task.slug,
    workspaceName: manifest.task.workspace_name,
    createdAt: manifest.task.created_at,
    archiveRoot,
    repos: Object.keys(manifest.repos)
  };
  try {
    await fs.appendFile(indexPath, `${JSON.stringify(entry)}\n`);
    return indexPath;
  } catch {
    return null;
  }
}
