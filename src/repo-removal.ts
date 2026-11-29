import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureMirror } from './cache.js';
import { checkoutProviders, checkoutType, requireCheckoutProvider } from './checkout-providers.js';
import { readCheckoutWorkers } from './config.js';
import { cliName } from './distribution.js';
import { doctorTask } from './doctor.js';
import {
  CliError,
  asCliError,
  blockingError,
  configError,
  gitError,
  validationError
} from './errors.js';
import { ensureDir, exists, removeTree } from './fsutil.js';
import { statusEntries } from './git-baseline.js';
import { hasMidGitState } from './git-state.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { assertHookOperationAvailable, recoverEmptyHookOperation } from './hooks-operation-store.js';
import { assertNoLiveRepoHooks } from './hooks-store.js';
import {
  ensureRepoParentDirectories,
  readManifest,
  repoWorkingPath,
  resolveRepoPath,
  writeManifest
} from './manifest.js';
import { expectedOrigin, materializationType } from './materialization.js';
import { rootPaths, rootStorage } from './paths.js';
import type { CheckoutProvider, CheckoutRestore } from './plugin-api.js';
import { unlockAbandonedClaims } from './pool-store.js';
import { TERMINATING_INFIX, spawnBackgroundReclaim } from './reclaim.js';
import {
  classifyReclaim,
  cloneBundleRevisions,
  coveredByArchivedDirectory,
  isReclaimDeleteArtifact,
  listUnpushedCommits,
  protectedPathsInIgnoredDirectory,
  unpushedRevisions,
  type UnpushedCommit
} from './repo-reclaim.js';
import {
  createRestorePoint,
  isRestorePointId,
  latestRestorePoint,
  newRestorePointId,
  readRestorePoint,
  removeStagingDirectories,
  restorePointDirectory,
  restorePointRelativePath,
  saveRestorePoint,
  transitionRestorePoint,
  type RestorePoint
} from './restore-points.js';
import { git, run } from './shell.js';
import { doctorAllowsLifecycle, manifestRepoSource, preflightCheckouts, provisionRepos, repoPathsOverlap } from './task.js';
import { renderTaskFiles, workspaceFileName } from './templates.js';
import type { Manifest, ManifestRepo } from './types.js';
import { addWorktreeAtCommit, unlockWorktree, worktreeHead } from './worktree.js';

// remove-repo and restore-repo. Neither runs lifecycle Hooks, but both take the
// same locks as start, add-repo and end, so they never overlap them.

// `worktree` for a repository of the built-in `full` checkout; otherwise the type of the checkout provider
// that owns it, whose repositories are standalone clones (see CheckoutRestore in the plugin API).
type Backend = string;
const WORKTREE: Backend = 'worktree';

function isClone(backend: Backend): boolean {
  return backend !== WORKTREE;
}

export interface RemoveReposOptions {
  force?: boolean;
  dryRun?: boolean;
}

export interface RestoreReposOptions {
  dryRun?: boolean;
  restorePointId?: string;
}

interface Blocker {
  reason: string;
  forceable: boolean;
  count?: number;
  detail?: unknown;
  hint?: string;
}

interface RemovalPlanEntry {
  backend: Backend;
  path: string;
  checkout: { present: boolean };
  head: { branch: string | null; sha: string | null };
  taskBranch: { name: string; sha: string | null };
  dirty: { tracked: string[]; untracked: string[]; protectedIgnored: string[] };
  discarded: string[];
  unpushed: UnpushedCommit[];
  midGitState: boolean;
  blockers: Blocker[];
  snapshot: boolean;
  bundle: boolean;
  // Commits that go into the bundle (0 when there is none). A clone may be partial, so building the bundle can fetch missing objects.
  bundleCommits: number;
  resume: 'prepared' | 'removing' | null;
}

interface Inspection {
  plan: RemovalPlanEntry;
  status: string[];
  snapshotFiles: string[];
  intentToAdd: string[];
  branches: Array<{ name: string; sha: string }>;
  stashes: Array<{ sha: string; message: string }>;
  sparseCheckout: string | null;
  bundleCount: number;
}

interface RemoveTarget {
  name: string;
  repo: ManifestRepo;
  backend: Backend;
  point: RestorePoint | null;
  inManifest: boolean;
  // State of an earlier unfinished point of this repo; null when there is none.
  resume: 'prepared' | 'removing' | null;
  // An earlier removal already took the checkout out: only the bookkeeping is left.
  finish: boolean;
}

interface RestorePointSummary {
  id: string;
  path: string;
  state: string;
  recovered: boolean;
}

const REPO_NAME = /^[A-Za-z0-9._-]+$/;

function normalizeRepoNames(names: string[], command: 'remove-repo' | 'restore-repo'): string[] {
  const unique = [...new Set(names)];
  if (unique.length === 0) {
    throw configError(`At least one --repo is required for ${command}.`);
  }
  const invalid = unique.filter((name) => !REPO_NAME.test(name) || name === '.' || name === '..');
  if (invalid.length > 0) {
    throw validationError(`Invalid repo name for ${command}.`, 'Repo names use letters, digits, ".", "_" and "-".', { repos: invalid });
  }
  return unique;
}

// resolveTask accepts any path with a manifest, so the archived copy of an ended
// task and a task that end has already renamed to its terminating sentinel must be
// refused here.
async function loadActiveTask(root: string, taskRoot: string, command: string): Promise<Manifest> {
  const resolved = path.resolve(taskRoot);
  // Symbolic links (a /home alias, a task passed by its real path) must not make an active task look foreign.
  if (
    (await fs.realpath(path.dirname(resolved))) !== (await fs.realpath(rootPaths(root).tasks)) ||
    path.basename(resolved).includes(TERMINATING_INFIX)
  ) {
    throw validationError(`${command} only works on an active task.`, `Pass the task from ${cliName()} ls; archived and terminating copies are read-only.`, {
      taskRoot
    });
  }
  const manifest = await readManifest(taskRoot);
  if (manifest.task.parent_id) {
    throw validationError(
      `${command} does not support child tasks.`,
      'A child task keeps the repositories chosen at child create. Create another child task from the parent with the repositories you need.',
      { taskRoot, parentId: manifest.task.parent_id }
    );
  }
  return manifest;
}

// A provider that can recreate its clones.
type RestorableProvider = CheckoutProvider & { restore: CheckoutRestore };

// The checkouts these commands can handle, for the hint of a refusal: the worktree and every loaded provider that
// can recreate its clones, each by the label it gives itself (default: its type).
function supportedCheckouts(): string {
  const kinds = ['worktree', ...checkoutProviders().flatMap((provider) => (provider.restore ? [provider.restore.label ?? provider.type] : []))];
  const last = kinds[kinds.length - 1];
  return kinds.length === 1 ? last : `${kinds.slice(0, -1).join(', ')} and ${last}`;
}

interface Checkout {
  backend: Backend;
  // The provider that owns a standalone clone; null for a worktree.
  provider: RestorableProvider | null;
}

// A repository can be removed and restored when it is a worktree of the shared mirror or when its checkout
// provider declares how to recreate its clone. Anything else is refused before anything is changed.
function checkoutOf(name: string, repo: ManifestRepo): Checkout {
  if (materializationType(repo) === 'dangerously-cursor-source') {
    throw validationError(
      `Repository ${name} uses the deprecated dangerously-cursor-source backend, which remove-repo and restore-repo do not support.`,
      `Only ${supportedCheckouts()} checkouts can be removed and restored.`,
      { repo: name }
    );
  }
  const type = checkoutType(repo);
  return type === 'full' ? { backend: WORKTREE, provider: null } : providerOf(name, type);
}

function providerOf(name: string, type: string): Checkout {
  const provider = requireCheckoutProvider(type);
  if (!provider.restore) {
    throw validationError(
      `Repository ${name} uses the ${type} checkout type, which remove-repo and restore-repo do not support.`,
      `Only ${supportedCheckouts()} checkouts can be removed and restored.`,
      { repo: name, checkoutType: type }
    );
  }
  return { backend: type, provider: provider as RestorableProvider };
}

// The same order as add-repo/start/end/child create: the per-slug operation lock,
// then the workspace lock the Hook runs use.
async function withWorkspaceLocks<T>(root: string, taskRoot: string, manifest: Manifest, work: () => Promise<T>): Promise<T> {
  const releaseOperation = await acquireHookWorkspaceLock(root, `operation:${manifest.task.slug}`, taskRoot);
  try {
    await recoverEmptyHookOperation(root, manifest.task.slug);
    await assertHookOperationAvailable(root, manifest.task.slug);
    // Like end: a killed owner's lock is recovered when no Hook run is unfinished, so the same command can simply be re-run.
    const releaseWorkspace = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
    try {
      return await work();
    } finally {
      await releaseWorkspace();
    }
  } finally {
    await releaseOperation();
  }
}

// A batch that fails part-way keeps what it finished; the error says where it
// stopped so the same command can be run again.
function withProgress(error: unknown, progress: Record<string, unknown>): CliError {
  const failure = asCliError(error);
  return new CliError(
    failure.code,
    failure.message,
    failure.exitCode,
    `${failure.hint ? `${failure.hint} ` : ''}Fix the cause, then re-run the same command to continue.`,
    { ...failure.details, ...progress }
  );
}

function pointSummary(point: RestorePoint, recovered: boolean): RestorePointSummary {
  return { id: point.id, path: restorePointRelativePath(point.repo, point.id), state: point.state, recovered };
}

function trashDirectory(taskRoot: string, point: RestorePoint): string {
  return path.join(taskRoot, 'archive', `.removing-${point.repo}-${point.id}`);
}

function statusLines(entries: ReturnType<typeof statusEntries>): string[] {
  return entries.filter((entry) => entry.status !== '!!').map((entry) => `${entry.status} ${entry.file}`);
}

function sameList(left: string[], right: string[]): boolean {
  const sortedRight = [...right].sort();
  return left.length === right.length && [...left].sort().every((value, index) => value === sortedRight[index]);
}

// HEAD, current branch and porcelain status as they are right now.
function observeCheckout(repoPath: string): { head: string | null; branch: string | null; status: string[] } {
  const { commit, branch } = worktreeHead(repoPath);
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], repoPath).stdout;
  return { head: commit, branch, status: statusLines(statusEntries(status)) };
}

async function copyEntry(source: string, destination: string): Promise<void> {
  await ensureDir(path.dirname(destination));
  await fs.cp(source, destination, { recursive: true, force: true, errorOnExist: false, verbatimSymlinks: true });
}

// ---------------------------------------------------------------- remove-repo

async function classifyRemoval(
  taskRoot: string,
  manifest: Manifest,
  names: string[]
): Promise<{ targets: RemoveTarget[]; alreadyRemoved: RestorePoint[] }> {
  const targets: RemoveTarget[] = [];
  const alreadyRemoved: RestorePoint[] = [];
  for (const name of names) {
    const point = await latestRestorePoint(taskRoot, name);
    const inManifest = manifest.repos[name] !== undefined;
    if (point?.state === 'restoring') {
      throw blockingError(
        `An earlier restore-repo of ${name} was interrupted.`,
        `Run ${cliName()} restore-repo --repo ${name} again to finish it before removing the repository.`,
        { repo: name, restorePoint: pointSummary(point, false) }
      );
    }
    if (!inManifest && point?.state === 'removed') {
      alreadyRemoved.push(point);
      continue;
    }
    if (!inManifest && point?.state !== 'removing') {
      throw validationError(`Repository ${name} is not part of this workspace.`, `Check the repo name; ${cliName()} status lists the workspace repositories.`, {
        repo: name,
        repos: Object.keys(manifest.repos)
      });
    }
    const repo = manifest.repos[name] ?? (point as RestorePoint).manifestEntry;
    const resume = point?.state === 'prepared' || point?.state === 'removing' ? point.state : null;
    targets.push({
      name,
      repo,
      backend: checkoutOf(name, repo).backend,
      point,
      inManifest,
      resume,
      // With the checkout still in place nothing was deleted yet, so the removal starts over.
      finish: resume === 'removing' && !(await exists(repoWorkingPath(taskRoot, repo)))
    });
  }
  return { targets, alreadyRemoved };
}

async function newInspection(taskRoot: string, target: RemoveTarget): Promise<Inspection> {
  const { repo, backend } = target;
  const present = await exists(repoWorkingPath(taskRoot, repo));
  const plan: RemovalPlanEntry = {
    backend,
    path: repo.path,
    checkout: { present },
    head: { branch: null, sha: null },
    taskBranch: { name: repo.task_branch, sha: null },
    dirty: { tracked: [], untracked: [], protectedIgnored: [] },
    discarded: [],
    unpushed: [],
    midGitState: false,
    blockers: [],
    snapshot: false,
    bundle: false,
    bundleCommits: 0,
    resume: target.resume
  };
  return { plan, status: [], snapshotFiles: [], intentToAdd: [], branches: [], stashes: [], sparseCheckout: null, bundleCount: 0 };
}

async function inspectCheckout(taskRoot: string, target: RemoveTarget, force: boolean): Promise<Inspection> {
  const { repo, backend } = target;
  const repoPath = repoWorkingPath(taskRoot, repo);
  const inspection = await newInspection(taskRoot, target);
  const { plan } = inspection;
  if (!plan.checkout.present) {
    return inspection;
  }
  // A directory that is not itself a checkout would make Git report the repository around it.
  const top = git(['rev-parse', '--show-toplevel'], repoPath, true);
  if (top.status !== 0 || (await fs.realpath(top.stdout.trim())) !== (await fs.realpath(repoPath))) {
    plan.blockers.push({ reason: 'not-a-git-checkout', forceable: false });
    return inspection;
  }
  // -z keeps special paths verbatim, so planned paths can be copied as listed.
  const statusArgs = ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'];
  const statusResult = git(statusArgs, repoPath, true);
  if (statusResult.status !== 0) {
    plan.blockers.push({
      reason: 'git-status-failed',
      forceable: false,
      detail: { command: `git ${statusArgs.join(' ')}`, status: statusResult.status, stderr: statusResult.stderr }
    });
    return inspection;
  }
  const { commit, branch } = worktreeHead(repoPath);
  plan.head = { branch, sha: commit };
  const taskTip = git(['rev-parse', '--verify', '--quiet', `refs/heads/${repo.task_branch}^{commit}`], repoPath, true);
  plan.taskBranch.sha = taskTip.status === 0 ? taskTip.stdout.trim() : null;
  plan.midGitState = hasMidGitState(repoPath);
  const entries = statusEntries(statusResult.stdout);
  inspection.status = statusLines(entries);
  inspection.intentToAdd = entries.filter((entry) => entry.status === ' A').map((entry) => entry.file);

  // `git diff` prints combined diffs for these, which cannot be applied again.
  const unmerged = entries.filter((entry) => ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(entry.status)).map((entry) => entry.file);
  if (unmerged.length > 0) {
    plan.blockers.push({ reason: 'unmerged-entries', forceable: false, count: unmerged.length, detail: unmerged, hint: 'Resolve or discard the unmerged paths first.' });
  }
  // Removing a worktree drops its submodule repositories with it, and a standalone clone keeps them inside.
  const submodules = git(['submodule', 'status', '--recursive'], repoPath, true)
    .stdout.split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('-'));
  if (submodules.length > 0) {
    plan.blockers.push({
      reason: 'submodules-initialized',
      forceable: false,
      count: submodules.length,
      detail: submodules,
      hint: 'Push the submodules\' work, then run `git submodule deinit --all` in the checkout.'
    });
  }
  const archive: Array<{ file: string; kind: 'untracked' | 'protectedIgnored' }> = [];
  const ignoredDirectories: string[] = [];
  for (const { status, file } of entries) {
    if (status !== '??' && status !== '!!') {
      plan.dirty.tracked.push(file);
      continue;
    }
    if (classifyReclaim(status, file) === 'archive') {
      archive.push({ file, kind: status === '??' ? 'untracked' : 'protectedIgnored' });
      continue;
    }
    plan.discarded.push(file);
    if (status === '!!' && file.endsWith('/') && !isReclaimDeleteArtifact(file)) {
      ignoredDirectories.push(file);
    }
  }
  for (const directory of ignoredDirectories) {
    if (coveredByArchivedDirectory(directory, archive.map((item) => item.file))) {
      continue;
    }
    try {
      for (const file of await protectedPathsInIgnoredDirectory(repoPath, directory)) {
        archive.push({ file, kind: 'protectedIgnored' });
      }
    } catch (error) {
      plan.blockers.push({ reason: 'ignored-directory-unreadable', forceable: false, detail: { path: directory, error: asCliError(error).message } });
    }
  }
  const archived = archive.filter((item) => !coveredByArchivedDirectory(item.file, archive.map((other) => other.file)));
  plan.dirty.untracked = archived.filter((item) => item.kind === 'untracked').map((item) => item.file);
  plan.dirty.protectedIgnored = archived.filter((item) => item.kind === 'protectedIgnored').map((item) => item.file);
  inspection.snapshotFiles = archived.map((item) => item.file);

  const unpushed = listUnpushedCommits(repoPath, repo, { includeLocalBranches: isClone(backend) });
  if (unpushed.error) {
    plan.blockers.push({ reason: 'git-log-failed', forceable: false, detail: unpushed.error });
  }
  plan.unpushed = unpushed.commits;
  if (isClone(backend)) {
    // The clone is deleted whole, so the point keeps every commit the base does not have, pushed or not,
    // and the stashes and sparse scope that only live in the clone.
    inspection.stashes = git(['stash', 'list', '--format=%H%x09%gs'], repoPath)
      .stdout.split('\n')
      .filter(Boolean)
      .map((line) => ({ sha: line.slice(0, line.indexOf('\t')), message: line.slice(line.indexOf('\t') + 1) }));
    const sparseFile = path.resolve(repoPath, git(['rev-parse', '--git-path', 'info/sparse-checkout'], repoPath).stdout.trim());
    inspection.sparseCheckout = (await exists(sparseFile)) ? await fs.readFile(sparseFile, 'utf8') : null;
    const { tips, exclusions } = cloneBundleRevisions(repoPath, repo, force ? inspection.stashes.map((stash) => stash.sha) : []);
    inspection.bundleCount =
      tips.length === 0 ? 0 : Number(git(['rev-list', '--count', ...tips, '--not', ...exclusions], repoPath).stdout.trim());
    plan.bundle = inspection.bundleCount > 0;
    plan.bundleCommits = inspection.bundleCount;
  } else {
    plan.bundle = unpushed.commits.length > 0;
    plan.bundleCommits = unpushed.commits.length;
  }

  // A standalone clone is deleted whole, so every local branch has to be recorded;
  // a worktree only owns its task branch, which stays in the shared mirror.
  const branchArgs = ['for-each-ref', '--format=%(refname)%09%(objectname)', isClone(backend) ? 'refs/heads' : `refs/heads/${repo.task_branch}`];
  inspection.branches = git(branchArgs, repoPath)
    .stdout.split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref, sha] = line.split('\t');
      return { name: ref.slice('refs/heads/'.length), sha };
    });

  if (plan.midGitState) {
    plan.blockers.push({ reason: 'git-mid-state', forceable: false });
  }
  const forceable: Array<[string, number]> = [
    ['tracked-changes', plan.dirty.tracked.length],
    ['untracked-files', plan.dirty.untracked.length],
    ['protected-ignored-files', plan.dirty.protectedIgnored.length],
    ['unpushed-commits', plan.unpushed.length],
    ['stash-entries', inspection.stashes.length]
  ];
  for (const [reason, count] of forceable) {
    if (count > 0) {
      plan.blockers.push({ reason, forceable: true, count });
    }
  }
  return inspection;
}

interface RemovalPreflight {
  manifest: Manifest;
  targets: RemoveTarget[];
  alreadyRemoved: RestorePoint[];
  inspections: Map<string, Inspection>;
  hasBlock: boolean;
  requiresForce: boolean;
}

async function prepareRemoval(root: string, taskRoot: string, names: string[], force: boolean): Promise<RemovalPreflight> {
  const manifest = await loadActiveTask(root, taskRoot, 'remove-repo');
  const { targets, alreadyRemoved } = await classifyRemoval(taskRoot, manifest, names);
  await assertNoLiveRepoHooks(root, manifest.task.id, targets.map((target) => target.name));
  const inspections = new Map<string, Inspection>();
  let hasBlock = false;
  let requiresForce = false;
  for (const target of targets) {
    const inspection = target.finish ? await newInspection(taskRoot, target) : await inspectCheckout(taskRoot, target, force);
    if (target.finish) {
      const point = target.point as RestorePoint;
      inspection.plan.head = point.head;
      inspection.plan.snapshot = point.snapshot !== null;
      inspection.plan.bundle = point.bundle !== null;
      inspection.plan.bundleCommits = point.bundle?.commits ?? 0;
    } else {
      inspection.plan.snapshot = force && inspection.plan.dirty.tracked.length + inspection.snapshotFiles.length > 0;
    }
    inspections.set(target.name, inspection);
    const { blockers } = inspection.plan;
    requiresForce ||= blockers.some((blocker) => blocker.forceable);
    hasBlock ||= blockers.some((blocker) => !blocker.forceable || !force);
  }
  return { manifest, targets, alreadyRemoved, inspections, hasBlock, requiresForce };
}

function removalPlans(preflight: RemovalPreflight): Record<string, RemovalPlanEntry> {
  return Object.fromEntries([...preflight.inspections].map(([name, inspection]) => [name, inspection.plan]));
}

function assertRemovable(preflight: RemovalPreflight, force: boolean): void {
  if (!preflight.hasBlock) {
    return;
  }
  const hard = [...preflight.inspections.values()].flatMap((inspection) => inspection.plan.blockers.filter((blocker) => !blocker.forceable));
  throw blockingError(
    'Repository state blocks removal.',
    hard.length > 0
      ? `Resolve the non-forceable blockers in details.plan; --force does not override them. ${[...new Set(hard.map((blocker) => blocker.hint).filter(Boolean))].join(' ')}`.trim()
      : 'Commit, push or discard the changes listed in details.plan, or re-run with --force to keep them in a restore point.',
    { force, hasBlock: true, requiresForce: preflight.requiresForce, plan: removalPlans(preflight) }
  );
}

// Empty directories between the checkout and the task's repos/ directory, repos/
// included, so that a workspace without repositories looks like one that never had any.
async function removeEmptyParents(taskRoot: string, repoLogicalPath: string): Promise<void> {
  const segments = repoLogicalPath.split('/');
  for (let length = segments.length - 1; length >= 1; length -= 1) {
    const directory = path.join(taskRoot, ...segments.slice(0, length));
    const entries = await fs.readdir(directory).catch(() => null);
    if (entries && entries.length > 0) {
      return;
    }
    if (entries) {
      await fs.rmdir(directory);
    }
  }
}

async function snapshotCheckout(directory: string, repoPath: string, inspection: Inspection): Promise<NonNullable<RestorePoint['snapshot']>> {
  const snapshotDirectory = path.join(directory, 'snapshot');
  await ensureDir(snapshotDirectory);
  // --output keeps the patch bytes exactly; a patch read back through a string would lose non-UTF-8 content.
  const writePatch = async (name: string, args: string[]): Promise<string | null> => {
    const file = path.join(snapshotDirectory, name);
    // Nothing from the user's Git configuration (colors, prefixes, textconv, relative paths) may change what `git apply` reads back.
    git(['diff', ...args, '--binary', '--no-color', '--no-textconv', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--no-relative', `--output=${file}`], repoPath);
    if ((await fs.stat(file)).size > 0) {
      return `snapshot/${name}`;
    }
    await fs.rm(file);
    return null;
  };
  const indexPatch = await writePatch('index.patch', ['--cached']);
  const worktreePatch = await writePatch('worktree.patch', []);
  for (const file of inspection.snapshotFiles) {
    await copyEntry(path.join(repoPath, file), path.join(snapshotDirectory, 'files', file));
  }
  return { indexPatch, worktreePatch, files: inspection.snapshotFiles, intentToAdd: inspection.intentToAdd };
}

// The patches must apply to what HEAD and the index will be after a restore, and the checkout is
// deleted right after: a patch that cannot be applied again has to fail while everything is still there.
function verifySnapshotApplies(directory: string, repoPath: string, snapshot: NonNullable<RestorePoint['snapshot']>): void {
  if (!snapshot.indexPatch && !snapshot.worktreePatch) {
    return;
  }
  const env = { GIT_INDEX_FILE: path.join(directory, 'verify.index') };
  run('git', ['read-tree', 'HEAD'], { cwd: repoPath, env });
  if (snapshot.indexPatch) {
    run('git', ['apply', '--cached', '--whitespace=nowarn', path.join(directory, snapshot.indexPatch)], { cwd: repoPath, env });
  }
  if (snapshot.worktreePatch) {
    run('git', ['apply', '--cached', '--check', '--whitespace=nowarn', path.join(directory, snapshot.worktreePatch)], { cwd: repoPath, env });
  }
}

async function createPoint(root: string, taskRoot: string, manifest: Manifest, target: RemoveTarget, inspection: Inspection, force: boolean): Promise<RestorePoint> {
  const { plan } = inspection;
  const point: RestorePoint = {
    schemaVersion: 1,
    id: newRestorePointId(),
    taskId: manifest.task.id,
    repo: target.name,
    state: 'prepared',
    createdAt: new Date().toISOString(),
    removedAt: null,
    restoredAt: null,
    discardedAt: null,
    force,
    backend: target.backend,
    manifestEntry: structuredClone(target.repo),
    checkout: { path: target.repo.path, present: plan.checkout.present },
    head: plan.head,
    branches: inspection.branches,
    bundle: null,
    snapshot: null,
    status: inspection.status,
    discarded: plan.discarded,
    stashes: force ? inspection.stashes : [],
    sparseCheckout: inspection.sparseCheckout,
    trashPath: null
  };
  await removeStagingDirectories(taskRoot, target.name);
  await createRestorePoint(taskRoot, point, async (directory) => {
    const repoPath = repoWorkingPath(taskRoot, target.repo);
    if (plan.bundle) {
      const bundleFile = path.join(directory, 'repo.bundle');
      const stashRefs = point.stashes.map((_, index) => `${rootStorage(root).refNamespace}stash/${index}`);
      let count = plan.unpushed.length;
      let revisions = unpushedRevisions(repoPath, target.repo);
      if (isClone(target.backend)) {
        // Stashes are not reachable from any branch; temporary refs let the bundle carry them.
        point.stashes.forEach((stash, index) => git(['update-ref', stashRefs[index], stash.sha], repoPath));
        revisions = cloneBundleRevisions(repoPath, target.repo, stashRefs);
        count = inspection.bundleCount;
      }
      try {
        git(['bundle', 'create', bundleFile, ...revisions.tips, '--not', ...revisions.exclusions], repoPath);
      } finally {
        stashRefs.forEach((ref) => git(['update-ref', '-d', ref], repoPath, true));
      }
      const heads = git(['bundle', 'list-heads', bundleFile], repoPath).stdout;
      point.bundle = {
        file: 'repo.bundle',
        refs: heads.split('\n').filter(Boolean).map((line) => line.slice(line.indexOf(' ') + 1)),
        commits: count
      };
    }
    if (plan.snapshot) {
      point.snapshot = await snapshotCheckout(directory, repoPath, inspection);
      verifySnapshotApplies(directory, repoPath, point.snapshot);
      await fs.rm(path.join(directory, 'verify.index'), { force: true });
    }
  });
  return point;
}

// Like the pool's discardTree: one rename takes the checkout out, the mirror forgets it with a prune,
// and the slow deletion of the tree happens in the background. Every step can be repeated.
async function deleteCheckout(taskRoot: string, target: RemoveTarget, point: RestorePoint): Promise<void> {
  const repoPath = repoWorkingPath(taskRoot, target.repo);
  const trash = trashDirectory(taskRoot, point);
  const { cache } = target.repo;
  if (await exists(repoPath)) {
    await ensureDir(path.dirname(trash));
    if (!isClone(target.backend)) {
      // A locked worktree is skipped by prune; the lock of a start killed during a pool claim must go first.
      unlockAbandonedClaims(cache);
      unlockWorktree(cache, repoPath);
    }
    await fs.rename(repoPath, trash);
  }
  if (!isClone(target.backend)) {
    git(['--git-dir', cache, 'worktree', 'prune'], undefined, true);
  }
  if (await exists(trash)) {
    spawnBackgroundReclaim(trash);
  }
  await removeEmptyParents(taskRoot, target.repo.path);
}

async function removeOne(
  root: string,
  taskRoot: string,
  manifest: Manifest,
  target: RemoveTarget,
  inspection: Inspection,
  force: boolean
): Promise<RestorePointSummary> {
  let point = target.point;
  const recovered = target.finish;
  if (!recovered) {
    if (point && target.resume) {
      // The checkout is still in place, so the earlier attempt deleted nothing and this request decides what to capture.
      // A `removing` point is complete and may hold the only copy of its snapshot and bundle, so it stays restorable
      // (restore-repo --restore-point); a `prepared` one may be half written.
      await transitionRestorePoint(taskRoot, point, target.resume === 'removing' ? 'removed' : 'discarded');
    }
    point = await createPoint(root, taskRoot, manifest, target, inspection, force);
    // The checkout has to be what the point captured, or the removal would delete work the point does not hold.
    const observed = inspection.plan.checkout.present ? observeCheckout(repoWorkingPath(taskRoot, target.repo)) : null;
    if (observed && (observed.head !== point.head.sha || observed.branch !== point.head.branch || !sameList(observed.status, point.status))) {
      await transitionRestorePoint(taskRoot, point, 'discarded');
      throw blockingError('The repository changed while its restore point was being created.', 'Nothing was removed. Re-run the command against the current state.', {
        repo: target.name,
        restorePoint: pointSummary(point, false),
        observed
      });
    }
  }
  const active = point as RestorePoint;
  active.state = 'removing';
  active.trashPath = path.relative(taskRoot, trashDirectory(taskRoot, active));
  await saveRestorePoint(taskRoot, active);
  await deleteCheckout(taskRoot, target, active);
  if (target.inManifest) {
    delete manifest.repos[target.name];
    await writeManifest(taskRoot, manifest);
  }
  await renderTaskFiles(taskRoot, manifest, {});
  await transitionRestorePoint(taskRoot, active, 'removed');
  return pointSummary(active, recovered);
}

async function assertDoctorAllows(taskRoot: string, command: string): Promise<Record<string, unknown>> {
  const doctor = await doctorTask(taskRoot);
  if (!doctorAllowsLifecycle(doctor)) {
    throw validationError(`Task doctor failed after ${command}.`, `Run ${cliName()} doctor for details before using this workspace.`, {
      taskRoot,
      doctor
    });
  }
  return doctor;
}

export async function removeReposFromTask(
  root: string,
  taskRoot: string,
  repoNames: string[],
  options: RemoveReposOptions = {}
): Promise<Record<string, unknown>> {
  const names = normalizeRepoNames(repoNames, 'remove-repo');
  const force = Boolean(options.force);
  const workspaceFields = (manifest: Manifest) => ({
    workspaceFile: workspaceFileName(manifest),
    workspacePath: path.join(taskRoot, workspaceFileName(manifest))
  });
  if (options.dryRun) {
    const preflight = await prepareRemoval(root, taskRoot, names, force);
    const { manifest } = preflight;
    const removed = new Set(preflight.targets.map((target) => target.name));
    const restorePoints: Record<string, RestorePointSummary> = {};
    for (const point of preflight.alreadyRemoved) {
      restorePoints[point.repo] = pointSummary(point, false);
    }
    for (const target of preflight.targets) {
      if (target.point) {
        restorePoints[target.name] = pointSummary(target.point, target.finish);
      }
    }
    return {
      dryRun: true,
      taskRoot,
      task: manifest.task,
      force,
      hasBlock: preflight.hasBlock,
      requiresForce: preflight.requiresForce,
      removedRepos: preflight.targets.map((target) => target.name),
      alreadyRemovedRepos: preflight.alreadyRemoved.map((point) => point.repo),
      repos: Object.keys(manifest.repos).filter((name) => !removed.has(name)),
      plan: removalPlans(preflight),
      restorePoints,
      ...workspaceFields(manifest)
    };
  }
  const initial = await loadActiveTask(root, taskRoot, 'remove-repo');
  return withWorkspaceLocks(root, taskRoot, initial, async () => {
    // Anything seen before the locks were held may be out of date.
    const preflight = await prepareRemoval(root, taskRoot, names, force);
    assertRemovable(preflight, force);
    const { manifest } = preflight;
    const restorePoints: Record<string, RestorePointSummary> = {};
    for (const point of preflight.alreadyRemoved) {
      restorePoints[point.repo] = pointSummary(point, false);
    }
    const removedRepos: string[] = [];
    for (const [index, target] of preflight.targets.entries()) {
      try {
        restorePoints[target.name] = await removeOne(root, taskRoot, manifest, target, preflight.inspections.get(target.name) as Inspection, force);
        removedRepos.push(target.name);
      } catch (error) {
        throw withProgress(error, {
          removedRepos,
          failedRepo: target.name,
          pendingRepos: preflight.targets.slice(index + 1).map((pending) => pending.name),
          restorePoints
        });
      }
    }
    const doctor = await assertDoctorAllows(taskRoot, 'remove-repo');
    return {
      dryRun: false,
      taskRoot,
      task: manifest.task,
      force,
      removedRepos,
      alreadyRemovedRepos: preflight.alreadyRemoved.map((point) => point.repo),
      repos: Object.keys(manifest.repos),
      plan: removalPlans(preflight),
      restorePoints,
      ...workspaceFields(manifest),
      doctor
    };
  });
}

// --------------------------------------------------------------- restore-repo

interface RestoreTarget {
  name: string;
  point: RestorePoint;
  inManifest: boolean;
  resume: boolean;
  provider: RestorableProvider | null;
}

interface RestorePreflight {
  manifest: Manifest;
  targets: RestoreTarget[];
  alreadyRestored: RestorePoint[];
}

// --restore-point picks an earlier point than the latest one, for a repository that was
// removed, added again and removed once more.
async function namedRestorePoint(taskRoot: string, name: string, id: string): Promise<RestorePoint> {
  if (!isRestorePointId(id) || !(await exists(restorePointDirectory(taskRoot, name, id)))) {
    throw validationError(`Repository ${name} has no restore point ${id}.`, 'Restore point ids are listed under context/restore-points/<repo>/.', { repo: name, restorePointId: id });
  }
  return readRestorePoint(taskRoot, name, id);
}

async function prepareRestore(root: string, taskRoot: string, names: string[], restorePointId?: string): Promise<RestorePreflight> {
  const manifest = await loadActiveTask(root, taskRoot, 'restore-repo');
  const targets: RestoreTarget[] = [];
  const alreadyRestored: RestorePoint[] = [];
  for (const name of names) {
    const point = restorePointId === undefined ? await latestRestorePoint(taskRoot, name) : await namedRestorePoint(taskRoot, name, restorePointId);
    if (!point) {
      throw validationError(`Repository ${name} has no restore point.`, 'Only a repository removed with remove-repo can be restored.', { repo: name });
    }
    if (point.taskId !== manifest.task.id) {
      throw validationError(`The restore point of ${name} belongs to another task.`, 'Restore points are only valid in the task that created them.', {
        repo: name,
        restorePoint: pointSummary(point, false),
        taskId: point.taskId
      });
    }
    const inManifest = manifest.repos[name] !== undefined;
    if (inManifest && point.state === 'restored') {
      alreadyRestored.push(point);
      continue;
    }
    const resume = point.state === 'restoring';
    if (!resume && (inManifest || point.state !== 'removed')) {
      throw blockingError(
        inManifest
          ? `Repository ${name} is in this workspace, and its restore point is ${point.state}.`
          : `The latest restore point of ${name} is ${point.state}, not removed.`,
        inManifest && point.state === 'removed'
          ? `The checkout in the workspace was added after the removal. Run remove-repo --repo ${name} for it (that creates a newer restore point), then restore-repo --repo ${name} --restore-point ${point.id} to get the removed one back; older restore points stay on disk.`
          : `Run ${cliName()} remove-repo --repo ${name} again to finish an interrupted removal; a restore point that is restored or discarded has nothing left to restore.`,
        { repo: name, restorePoint: pointSummary(point, false), inManifest }
      );
    }
    const entry = point.manifestEntry;
    const entryPath = resolveRepoPath(taskRoot, entry.path);
    const overlapping = Object.entries(manifest.repos).filter(([other, repo]) => other !== name && repoPathsOverlap(repo.path, entry.path));
    if (overlapping.length > 0) {
      throw blockingError(`The checkout path of ${name} overlaps another repository.`, 'Remove the overlapping repository first.', {
        repo: name,
        path: entry.path,
        overlapping: overlapping.map(([other]) => other)
      });
    }
    if (!resume && (await exists(entryPath))) {
      throw blockingError(`The checkout path of ${name} already exists.`, 'Move or remove what is at that path, then re-run restore-repo.', {
        repo: name,
        path: entry.path
      });
    }
    // A clone is recreated by its provider; one that cannot is refused here, before anything changes.
    const provider = isClone(point.backend) ? providerOf(name, point.backend).provider : null;
    targets.push({ name, point, inManifest, resume, provider });
  }
  return { manifest, targets, alreadyRestored };
}

function restoreSteps(point: RestorePoint, resume: boolean, provider: RestorableProvider | null): string[] {
  const entry = point.manifestEntry;
  const steps = resume ? ['Resume the interrupted restore: keep the existing checkout if it matches the restore point, otherwise recreate it.'] : [];
  if (!point.checkout.present) {
    return [...steps, 'Add the repository back to context/manifest.yaml.', 'Provision a fresh checkout, as add-repo does (the repository had none when it was removed).'];
  }
  if (provider === null) {
    steps.push(
      'Ensure the shared mirror.',
      `Recover task branch ${entry.task_branch}${point.bundle ? ' (from the restore point bundle if it is missing)' : ''}.`,
      `Add the worktree at ${entry.path}.`,
      'Restore HEAD.'
    );
  } else {
    steps.push(
      provider.restore.cloneStep(entry),
      ...(point.bundle ? ['Import the unpushed commits from the restore point bundle.'] : []),
      'Restore HEAD and the recorded local branches.'
    );
  }
  if (point.snapshot) {
    steps.push('Re-apply the staged and unstaged changes and copy back the untracked and protected ignored files.');
  }
  return [...steps, 'Verify HEAD, branch and git status against the restore point.', 'Add the repository back to context/manifest.yaml.'];
}

function expectedStatus(point: RestorePoint): string[] {
  return point.status.filter((line) => !point.discarded.includes(line.slice(3)));
}

function assertMatchesPoint(point: RestorePoint, observed: ReturnType<typeof observeCheckout>, hint: string): void {
  if (observed.head !== point.head.sha || observed.branch !== point.head.branch || !sameList(observed.status, expectedStatus(point))) {
    throw blockingError('The checkout does not match its restore point.', hint, {
      repo: point.repo,
      restorePoint: point.id,
      expected: { head: point.head, status: expectedStatus(point) },
      observed
    });
  }
}

function bundleFile(taskRoot: string, point: RestorePoint): string {
  return path.join(restorePointDirectory(taskRoot, point.repo, point.id), (point.bundle as NonNullable<RestorePoint['bundle']>).file);
}

// The task branch is the one thing a worktree restore must find in the mirror:
// the checkout is added on it, so it has to be at the recorded commit. The bundle
// is only unpacked when the branch is missing or HEAD's commit is gone from the mirror.
function ensureTaskBranch(taskRoot: string, mirror: string, point: RestorePoint, sha: string): void {
  const branch = point.manifestEntry.task_branch;
  const exists = (rev: string) => git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`], undefined, true);
  const current = exists(`refs/heads/${branch}`);
  if (current.status === 0 && current.stdout.trim() !== sha) {
    throw blockingError(`Task branch ${branch} moved after the repository was removed.`, `The restore point recorded ${sha}. Inspect the branch in ${mirror}; move it back to the recorded commit or restore from the restore point bundle by hand.`, {
      repo: point.repo,
      branch,
      expected: sha,
      actual: current.stdout.trim()
    });
  }
  if (point.bundle && (current.status !== 0 || exists(point.head.sha as string).status !== 0)) {
    git(['--git-dir', mirror, 'bundle', 'unbundle', bundleFile(taskRoot, point)]);
  }
  if (current.status !== 0) {
    git(['--git-dir', mirror, 'branch', branch, sha]);
  }
}

async function materializeWorktree(root: string, taskRoot: string, manifest: Manifest, point: RestorePoint, repoPath: string): Promise<void> {
  const entry = point.manifestEntry;
  const { mirror } = await ensureMirror(root, point.repo, manifestRepoSource(entry), manifest.defaults.freshness_window_seconds);
  await ensureRepoParentDirectories(taskRoot, entry.path);
  const recorded = point.branches.find((branch) => branch.name === entry.task_branch);
  // A task branch the user deleted while another branch was checked out is recreated at HEAD's commit.
  const sha = recorded?.sha ?? (point.head.sha as string);
  ensureTaskBranch(taskRoot, mirror, point, sha);
  // A killed earlier restore can leave a registration for this path whose directory is gone.
  git(['--git-dir', mirror, 'worktree', 'prune']);
  addWorktreeAtCommit({
    mirror,
    repoName: point.repo,
    repoPath,
    taskBranch: entry.task_branch,
    sha,
    origin: expectedOrigin(entry.source),
    resetBranch: false,
    checkoutWorkers: await readCheckoutWorkers(root)
  });
  if (point.head.branch === null) {
    git(['checkout', '-q', '--detach', point.head.sha as string], repoPath);
  } else if (point.head.branch !== entry.task_branch) {
    git(['checkout', '-q', point.head.branch], repoPath);
  }
}

// The provider creates the clone; everything after that is Git.
async function materializeClone(taskRoot: string, point: RestorePoint, provider: RestorableProvider, repoPath: string): Promise<void> {
  const context = { repoName: point.repo, repo: point.manifestEntry, repoPath };
  await provider.restore.clone(context);
  // Recorded commits may be pushed but not on the base branch; a fresh clone has them only if
  // it happens to fetch them. One fetch of every remote branch is the single fallback.
  const wanted = [...new Set([point.head.sha as string, ...point.branches.map((branch) => branch.sha)])];
  const file = point.bundle ? bundleFile(taskRoot, point) : null;
  const missing = () => wanted.filter((sha) => git(['cat-file', '-e', `${sha}^{commit}`], repoPath, true).status !== 0);
  let bundleApplied = file === null;
  const applyBundle = (): void => {
    if (!bundleApplied && git(['bundle', 'verify', file as string], repoPath, true).status === 0) {
      git(['bundle', 'unbundle', file as string], repoPath);
      bundleApplied = true;
    }
  };
  applyBundle();
  if (!bundleApplied || missing().length > 0) {
    git(['fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*'], repoPath);
    applyBundle();
  }
  const stillMissing = missing();
  if (!bundleApplied || stillMissing.length > 0) {
    throw gitError(
      'The recorded commits cannot be recovered in a fresh clone.',
      file ? `Recover them by hand from ${file} (git bundle unbundle); missing commits are listed in details.missing.` : 'The remote no longer has the recorded commits; details.missing lists them.',
      { repo: point.repo, bundle: file, missing: stillMissing }
    );
  }
  // The head branch is moved by checking it out, the others are moved while nothing has them checked out.
  if (point.head.branch === null) {
    git(['checkout', '-q', '--detach', point.head.sha as string], repoPath);
  } else {
    await provider.restore.checkoutBranch(context, point.head.branch, point.head.sha as string);
  }
  for (const branch of point.branches.filter((item) => item.name !== point.head.branch)) {
    git(['branch', '-f', branch.name, branch.sha], repoPath);
  }
  // `git stash list` is newest first; storing oldest first rebuilds the same list.
  for (const stash of [...point.stashes].reverse()) {
    git(['stash', 'store', '-m', stash.message, stash.sha], repoPath);
  }
  // The provider's selection alone may be narrower than the sparse scope the user had grown by hand.
  const sparseFile = path.resolve(repoPath, git(['rev-parse', '--git-path', 'info/sparse-checkout'], repoPath).stdout.trim());
  const current = (await exists(sparseFile)) ? await fs.readFile(sparseFile, 'utf8') : null;
  if (point.sparseCheckout !== null && point.sparseCheckout !== current) {
    await fs.writeFile(sparseFile, point.sparseCheckout);
    git(['sparse-checkout', 'reapply'], repoPath);
  }
}

async function applySnapshot(taskRoot: string, point: RestorePoint, repoPath: string): Promise<void> {
  const snapshot = point.snapshot;
  if (!snapshot) {
    return;
  }
  const directory = restorePointDirectory(taskRoot, point.repo, point.id);
  if (snapshot.indexPatch) {
    git(['apply', '--index', '--binary', '--whitespace=nowarn', path.join(directory, snapshot.indexPatch)], repoPath);
  }
  if (snapshot.worktreePatch) {
    git(['apply', '--binary', '--whitespace=nowarn', path.join(directory, snapshot.worktreePatch)], repoPath);
  }
  for (const file of snapshot.files) {
    await copyEntry(path.join(directory, 'snapshot', 'files', file), path.join(repoPath, file));
  }
  // The worktree patch created these files as untracked; intent-to-add entries are not in the index patch.
  if (snapshot.intentToAdd.length > 0) {
    git(['add', '-N', '--', ...snapshot.intentToAdd], repoPath);
  }
}

async function discardCreatedCheckout(target: RestoreTarget, repoPath: string): Promise<void> {
  const { manifestEntry: entry, backend } = target.point;
  if (!isClone(backend)) {
    git(['--git-dir', entry.cache, 'worktree', 'remove', '--force', '--force', repoPath], undefined, true);
  }
  await removeTree(repoPath);
  if (!isClone(backend)) {
    git(['--git-dir', entry.cache, 'worktree', 'prune'], undefined, true);
  }
}

async function restoreOne(
  root: string,
  taskRoot: string,
  manifest: Manifest,
  target: RestoreTarget
): Promise<{ summary: RestorePointSummary; verification: Record<string, unknown> }> {
  const { point } = target;
  const entry = point.manifestEntry;
  const repoPath = resolveRepoPath(taskRoot, entry.path);
  const keepExisting = target.resume && point.checkout.present && (await exists(repoPath));
  if (keepExisting && target.inManifest) {
    // The manifest is written only after verification, so this checkout was verified and may have been worked in since.
    await renderTaskFiles(taskRoot, manifest, {});
    await transitionRestorePoint(taskRoot, point, 'restored');
    return { summary: pointSummary(point, true), verification: observeCheckout(repoPath) };
  }
  if (keepExisting) {
    // An interrupted restore left a checkout behind. It is only kept when it is exactly the restored one; it is never deleted here.
    const removal = isClone(point.backend)
      ? `rm -rf ${repoPath}`
      : `git --git-dir ${entry.cache} worktree remove --force --force ${repoPath}`;
    assertMatchesPoint(point, observeCheckout(repoPath), `A checkout from an interrupted restore is in the way. If you do not need it, remove it with \`${removal}\` (the restore point is intact), then re-run restore-repo.`);
  } else if (!target.resume) {
    await transitionRestorePoint(taskRoot, point, 'restoring');
  }
  let createdCheckout = false;
  let addedToManifest = false;
  try {
    if (!point.checkout.present) {
      if (!target.inManifest) {
        manifest.repos[target.name] = structuredClone(entry);
        addedToManifest = true;
      }
      createdCheckout = !(await exists(repoPath));
      await provisionRepos(root, taskRoot, manifest, [target.name]);
    } else if (!keepExisting) {
      createdCheckout = true;
      if (target.provider === null) {
        await materializeWorktree(root, taskRoot, manifest, point, repoPath);
      } else {
        await ensureRepoParentDirectories(taskRoot, entry.path);
        await materializeClone(taskRoot, point, target.provider, repoPath);
      }
      await applySnapshot(taskRoot, point, repoPath);
    }
    const observed = observeCheckout(repoPath);
    if (point.checkout.present && !keepExisting) {
      assertMatchesPoint(point, observed, 'The checkout was removed again; the restore point is intact. Inspect the differences in details, then re-run restore-repo.');
    }
    if (!target.inManifest && !addedToManifest) {
      manifest.repos[target.name] = structuredClone(entry);
      addedToManifest = true;
      await writeManifest(taskRoot, manifest);
    }
    await renderTaskFiles(taskRoot, manifest, {});
    await transitionRestorePoint(taskRoot, point, 'restored');
    return { summary: pointSummary(point, target.resume), verification: observed };
  } catch (error) {
    // Only what this run created is removed; the restore point stays complete for another try.
    if (createdCheckout) {
      await discardCreatedCheckout(target, repoPath);
      await removeEmptyParents(taskRoot, entry.path);
    }
    if (addedToManifest) {
      delete manifest.repos[target.name];
      await writeManifest(taskRoot, manifest);
      await renderTaskFiles(taskRoot, manifest, {});
    }
    point.state = 'removed';
    await saveRestorePoint(taskRoot, point);
    throw error;
  }
}

export async function restoreReposToTask(
  root: string,
  taskRoot: string,
  repoNames: string[],
  options: RestoreReposOptions = {}
): Promise<Record<string, unknown>> {
  const names = normalizeRepoNames(repoNames, 'restore-repo');
  if (options.restorePointId !== undefined && names.length !== 1) {
    throw configError('--restore-point needs exactly one --repo.', 'Pass the repository the restore point belongs to.', { repos: names });
  }
  const workspaceFields = (manifest: Manifest) => ({
    workspaceFile: workspaceFileName(manifest),
    workspacePath: path.join(taskRoot, workspaceFileName(manifest))
  });
  if (options.dryRun) {
    const { manifest, targets, alreadyRestored } = await prepareRestore(root, taskRoot, names, options.restorePointId);
    const restorePoints: Record<string, RestorePointSummary> = {};
    const plan: Record<string, unknown> = {};
    for (const target of targets) {
      restorePoints[target.name] = pointSummary(target.point, target.resume);
      plan[target.name] = {
        backend: target.point.backend,
        path: target.point.manifestEntry.path,
        restorePointId: target.point.id,
        state: target.point.state,
        resume: target.resume,
        checkout: { present: target.point.checkout.present },
        bundle: target.point.bundle !== null,
        snapshot: target.point.snapshot !== null,
        steps: restoreSteps(target.point, target.resume, target.provider)
      };
    }
    for (const point of alreadyRestored) {
      restorePoints[point.repo] = pointSummary(point, false);
    }
    const restored = new Set(targets.map((target) => target.name));
    return {
      dryRun: true,
      taskRoot,
      task: manifest.task,
      restoredRepos: targets.map((target) => target.name),
      alreadyRestoredRepos: alreadyRestored.map((point) => point.repo),
      repos: [...new Set([...Object.keys(manifest.repos), ...restored])],
      plan,
      restorePoints,
      ...workspaceFields(manifest)
    };
  }
  const initial = await loadActiveTask(root, taskRoot, 'restore-repo');
  return withWorkspaceLocks(root, taskRoot, initial, async () => {
    const { manifest, targets, alreadyRestored } = await prepareRestore(root, taskRoot, names, options.restorePointId);
    preflightCheckouts('restore-repo', Object.fromEntries(targets.filter((target) => target.provider !== null).map((target) => [target.name, target.point.manifestEntry])));
    await assertNoLiveRepoHooks(root, manifest.task.id, targets.map((target) => target.name));
    const restorePoints: Record<string, RestorePointSummary> = {};
    const verification: Record<string, unknown> = {};
    for (const point of alreadyRestored) {
      restorePoints[point.repo] = pointSummary(point, false);
    }
    const restoredRepos: string[] = [];
    for (const [index, target] of targets.entries()) {
      try {
        const outcome = await restoreOne(root, taskRoot, manifest, target);
        restorePoints[target.name] = outcome.summary;
        verification[target.name] = outcome.verification;
        restoredRepos.push(target.name);
      } catch (error) {
        throw withProgress(error, {
          restoredRepos,
          failedRepo: target.name,
          pendingRepos: targets.slice(index + 1).map((pending) => pending.name),
          restorePoints
        });
      }
    }
    const doctor = await assertDoctorAllows(taskRoot, 'restore-repo');
    return {
      dryRun: false,
      taskRoot,
      task: manifest.task,
      restoredRepos,
      alreadyRestoredRepos: alreadyRestored.map((point) => point.repo),
      repos: Object.keys(manifest.repos),
      restorePoints,
      verification,
      ...workspaceFields(manifest),
      doctor
    };
  });
}
