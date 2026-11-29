import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readCheckoutWorkers } from './config.js';
import { dependencyMigration } from './deps.js';
import { doctorTask } from './doctor.js';
import { CliError, asCliError, blockingError, validationError } from './errors.js';
import { ensureDir, exists, removeTree, writeJson } from './fsutil.js';
import { statusEntries } from './git-baseline.js';
import { hasMidGitState } from './git-state.js';
import { assertHooksAllowOperation, pendingHookResult, type HookOptions } from './hooks.js';
import { planHooks, publicHookPlan, type HookExecutor } from './hooks-config.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { beginHookOperation, currentHookOperation, failHookOperation, finishHookMain, lifecycleHooks, markHookMutation } from './hooks-operation.js';
import type { HookOperation } from './hooks-operation-store.js';
import { assertCallerConfirmation, hookOrder } from './hooks-order.js';
import { expectedOrigin, materializationType } from './materialization.js';
import { ensureRepoParentDirectories, readManifest, repoWorkingPath, taskBranch, writeManifest } from './manifest.js';
import { rootPaths, rootStorage, slugify } from './paths.js';
import { readPersonalPrompt } from './personal-prompt.js';
import { git } from './shell.js';
import { doctorAllowsLifecycle, findTaskRootsBySlug, globalHookEvents, taskId } from './task.js';
import { findActiveTaskById, taskRef } from './task-relations.js';
import { resolveTask } from './task-resolver.js';
import { recordStartFailure, renderTaskFiles, workspaceFileName } from './templates.js';
import { addWorktreeAtCommit, worktreeCommonDirMatches } from './worktree.js';
import type { ContextSeed, Manifest, ManifestRepo } from './types.js';
import { cliName } from './distribution.js';

export const INHERITED_DIR = 'context/inherited';
const RECEIPT_NAME = 'files.json';
export const RECEIPT_PATH = `${INHERITED_DIR}/${RECEIPT_NAME}`;
const RESULTS_DIR = 'context/child-results';
function childRecoveryLine(): string {
  return `- Repos, inherited materials or local files may be missing. A child task cannot be resumed: check \`${cliName()} end <task> --dry-run --json\`, end this task, then run \`${cliName()} child create\` again.`;
}

interface Problem {
  kind: 'input' | 'repo-local-file' | 'repo' | 'path';
  path?: string;
  repo?: string;
  reason: string;
}

interface PlannedRepo {
  repo: string;
  parentRepo: ManifestRepo;
  parentPath: string;
  parentBranch: string | null;
  baseSha: string;
}

interface PlannedInput {
  from: string;
  to: string;
}

interface PlannedRepoLocalFile {
  repo: string;
  path: string;
}

interface ChildPlan {
  parentRoot: string;
  parent: Manifest;
  repos: PlannedRepo[];
  inputs: PlannedInput[];
  repoLocalFiles: PlannedRepoLocalFile[];
}

export interface ChildCreateOptions {
  repos: string[];
  inputs?: string[];
  repoLocalFiles?: string[];
  seed?: ContextSeed;
  hookExecutor?: HookExecutor;
  confirm?: string;
  dryRun?: boolean;
}

// Relative POSIX paths only, so a selection can never leave the directory it is
// relative to: no absolute, drive, backslash or NUL forms and no empty, "." or
// ".." segment. A trailing slash may mark a directory.
function pathSegments(value: string): string[] | null {
  const trimmed = value.replace(/\/+$/, '');
  if (!trimmed || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed) || /[\\\0]/.test(trimmed)) {
    return null;
  }
  const segments = trimmed.split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..') ? segments : null;
}

function overlaps(left: string, right: string): boolean {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

// Inputs are task materials inside the parent's context/: code comes from Git,
// local repo files have their own option, and the child builds its own identity
// and run records.
function inputProblem(segments: string[]): string | null {
  const [first, second] = segments;
  if (first !== 'context' || second === undefined) {
    return 'Inputs must be files or directories inside the parent task context/, for example context/notes/design.md.';
  }
  if (segments.includes('.git')) {
    return 'Git metadata is never inherited.';
  }
  if (second === 'manifest.yaml' || second === 'runs') {
    return 'Task identity and run records are never inherited.';
  }
  if (segments.length === 2 && second === RECEIPT_NAME) {
    return `It would overwrite the copy receipt ${RECEIPT_PATH}.`;
  }
  return null;
}

async function lstatOrNull(target: string) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

// Every path segment must be a real directory, and the last one may also be a
// file: a symbolic link would make the copy read from, or write into, somewhere
// other than the named path, and a file in between makes the path unusable.
async function symlinkFreeTarget(base: string, segments: string[]): Promise<{ found: boolean; reason: string | null }> {
  let current = base;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const stat = await lstatOrNull(current);
    if (!stat) {
      return { found: false, reason: null };
    }
    if (stat.isSymbolicLink()) {
      return { found: true, reason: `${segments.slice(0, index + 1).join('/')} is a symbolic link.` };
    }
    if (index < segments.length - 1 && !stat.isDirectory()) {
      return { found: false, reason: `${segments.slice(0, index + 1).join('/')} is not a directory.` };
    }
  }
  return { found: true, reason: null };
}

// A copy must never read from, or point back to, anywhere else, so a selected
// directory may only hold regular files and directories.
async function plainTreeProblem(target: string, label: string): Promise<string | null> {
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink()) {
    return `${label} is a symbolic link.`;
  }
  if (stat.isFile()) {
    return null;
  }
  if (!stat.isDirectory()) {
    return `${label} is not a regular file or directory.`;
  }
  for (const entry of (await fs.readdir(target)).sort()) {
    const reason = await plainTreeProblem(path.join(target, entry), `${label}/${entry}`);
    if (reason) {
      return reason;
    }
  }
  return null;
}

// Exclusive copies of regular files and directories only; the source is checked
// again while copying because it may change after the plan was made.
async function copyTree(source: string, destination: string): Promise<void> {
  const stat = await fs.lstat(source);
  if (stat.isFile()) {
    await ensureDir(path.dirname(destination));
    await fs.copyFile(source, destination, fsConstants.COPYFILE_EXCL);
    return;
  }
  if (!stat.isDirectory()) {
    throw validationError('A selected path changed into a symbolic link or special file while it was being copied.', 'Restore it and retry.', { source });
  }
  await fs.mkdir(destination, { recursive: true });
  for (const entry of (await fs.readdir(source)).sort()) {
    await copyTree(path.join(source, entry), path.join(destination, entry));
  }
}

async function inspectParentRepo(
  parentRoot: string,
  repoName: string,
  repo: ManifestRepo
): Promise<{ planned?: PlannedRepo; problem?: Problem; dirty?: Record<string, unknown> }> {
  if (materializationType(repo) !== 'worktree') {
    return { problem: { kind: 'repo', repo: repoName, reason: `Only worktree checkouts can be forked; this repo uses ${materializationType(repo)}.` } };
  }
  const parentPath = repoWorkingPath(parentRoot, repo);
  const head = git(['rev-parse', '--verify', 'HEAD^{commit}'], parentPath, true);
  if (head.status !== 0 || !(await worktreeCommonDirMatches(parentPath, repo.cache))) {
    return {
      problem: {
        kind: 'repo',
        repo: repoName,
        path: repo.path,
        reason: `The parent checkout is missing, has no commit, or does not use the task mirror recorded in its manifest; run ${cliName()} doctor on the parent task.`
      }
    };
  }
  if (hasMidGitState(parentPath)) {
    return { dirty: { repo: repoName, path: parentPath, reason: 'mid-git-state' } };
  }
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], parentPath);
  const dirty = statusEntries(status.stdout).map((entry) => entry.file);
  if (dirty.length > 0) {
    return { dirty: { repo: repoName, path: parentPath, reason: 'uncommitted-changes', files: dirty } };
  }
  const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], parentPath, true);
  return {
    planned: {
      repo: repoName,
      parentRepo: repo,
      parentPath,
      parentBranch: branch.status === 0 ? branch.stdout.trim() : null,
      baseSha: head.stdout.trim()
    }
  };
}

async function planRepos(parentRoot: string, parent: Manifest, repoNames: string[]): Promise<{ repos: PlannedRepo[]; problems: Problem[]; dirty: Array<Record<string, unknown>> }> {
  const repos: PlannedRepo[] = [];
  const problems: Problem[] = [];
  const dirty: Array<Record<string, unknown>> = [];
  for (const repoName of repoNames) {
    const inspected = await inspectParentRepo(parentRoot, repoName, parent.repos[repoName]!);
    if (inspected.planned) repos.push(inspected.planned);
    if (inspected.problem) problems.push(inspected.problem);
    if (inspected.dirty) dirty.push(inspected.dirty);
  }
  return { repos, problems, dirty };
}

// context/<path> in the parent becomes context/inherited/<path> in the child.
async function planInputs(parentRoot: string, requested: string[], problems: Problem[]): Promise<PlannedInput[]> {
  const planned: PlannedInput[] = [];
  for (const raw of requested) {
    const segments = pathSegments(raw);
    if (!segments) {
      problems.push({ kind: 'input', path: raw, reason: 'Use a path relative to the parent task root without ".", ".." or empty segments.' });
      continue;
    }
    const from = segments.join('/');
    const clash = planned.find((entry) => overlaps(entry.from, from));
    if (clash?.from === from) {
      continue;
    }
    const reason = inputProblem(segments) ?? (clash ? `The path overlaps ${clash.from}.` : null);
    if (reason) {
      problems.push({ kind: 'input', path: raw, reason });
      continue;
    }
    const target = await symlinkFreeTarget(parentRoot, segments);
    const treeReason = target.reason ?? (target.found ? await plainTreeProblem(path.join(parentRoot, ...segments), from) : 'The path does not exist in the parent task.');
    if (treeReason) {
      problems.push({ kind: 'input', path: raw, reason: treeReason });
      continue;
    }
    planned.push({ from, to: `${INHERITED_DIR}/${segments.slice(1).join('/')}` });
  }
  return planned;
}

function parseRepoLocalFile(value: string): { repo: string; path: string } | null {
  const separator = value.indexOf('=');
  if (separator <= 0 || separator === value.length - 1) {
    return null;
  }
  return { repo: value.slice(0, separator), path: value.slice(separator + 1) };
}

// Tracked files already come with the commit, and an untracked file that Git
// does not ignore would have made the parent checkout dirty: check-ignore
// reports neither as ignored.
async function repoLocalFileProblem(repoPath: string, segments: string[]): Promise<string | null> {
  const target = await symlinkFreeTarget(repoPath, segments);
  if (target.reason) {
    return target.reason;
  }
  const stat = target.found ? await fs.lstat(path.join(repoPath, ...segments)) : null;
  if (!stat) {
    return 'The file does not exist in the parent checkout.';
  }
  if (!stat.isFile()) {
    return 'Only regular files can be copied as local repo files.';
  }
  // check-ignore rejects literal pathspec magic; "./" keeps a leading ":" literal.
  const ignored = git(['check-ignore', '-q', '--', `./${segments.join('/')}`], repoPath, true);
  return ignored.status === 0 ? null : 'Only files that Git ignores can be copied as local repo files; tracked files already come with the commit.';
}

async function planRepoLocalFiles(repos: PlannedRepo[], repoNames: string[], requested: string[], problems: Problem[]): Promise<PlannedRepoLocalFile[]> {
  const planned: PlannedRepoLocalFile[] = [];
  for (const value of requested) {
    const parsed = parseRepoLocalFile(value);
    if (!parsed) {
      problems.push({ kind: 'repo-local-file', path: value, reason: 'Use --repo-local-file <repo=path>.' });
      continue;
    }
    if (!repoNames.includes(parsed.repo)) {
      problems.push({ kind: 'repo-local-file', repo: parsed.repo, path: parsed.path, reason: 'The repo is not selected with --repo.' });
      continue;
    }
    const segments = pathSegments(parsed.path);
    if (!segments || segments.includes('.git')) {
      problems.push({ kind: 'repo-local-file', repo: parsed.repo, path: parsed.path, reason: 'Use a path relative to the repository root without ".", "..", empty or .git segments.' });
      continue;
    }
    const filePath = segments.join('/');
    const repo = repos.find((item) => item.repo === parsed.repo);
    // A repo that failed its own checks is already reported.
    if (!repo || planned.some((item) => item.repo === parsed.repo && item.path === filePath)) {
      continue;
    }
    const reason = await repoLocalFileProblem(repo.parentPath, segments);
    if (reason) {
      problems.push({ kind: 'repo-local-file', repo: parsed.repo, path: parsed.path, reason });
      continue;
    }
    planned.push({ repo: parsed.repo, path: filePath });
  }
  return planned;
}

async function planChild(root: string, parentRoot: string, slug: string, options: ChildCreateOptions): Promise<ChildPlan> {
  const parent = await readManifest(parentRoot);
  if (parent.task.parent_id) {
    throw validationError('Child tasks cannot have child tasks.', 'Create the child task from the top-level parent instead; only one level is supported.', {
      parentRoot,
      parentId: parent.task.parent_id
    });
  }
  // A parent elsewhere would share another root's mirror, and neither its end
  // nor this root's child return could find the relation. The plan then uses the
  // entry under tasks/, so results name a directory that works as a selector
  // even when the parent was passed through a symbolic link.
  const listed = await findActiveTaskById(root, parent.task.id);
  if (!listed || (await fs.realpath(listed.root)) !== (await fs.realpath(parentRoot))) {
    throw validationError('The parent must be an active task of this agent root.', 'Pass a task under this agent root by its directory name, id or slug; a task that is ending cannot get child tasks.', {
      parentRoot,
      tasksDir: rootPaths(root).tasks
    });
  }
  const repoNames = [...new Set(options.repos)];
  if (repoNames.length === 0) {
    throw validationError('At least one --repo is required for child create.', 'Select the parent repos the child task needs, for example --repo web --repo api.', {
      parentRepos: Object.keys(parent.repos)
    });
  }
  const unknownRepos = repoNames.filter((name) => !parent.repos[name]);
  if (unknownRepos.length > 0) {
    throw validationError('Selected repos are not in the parent task.', 'Use the repo names listed under Active Repositories in the parent task.', {
      unknownRepos,
      parentRepos: Object.keys(parent.repos)
    });
  }
  const existing = await findTaskRootsBySlug(root, slug);
  if (existing.length > 0) {
    throw validationError('A task with this slug already exists.', 'Use a new slug; child create never resumes an existing task.', { slug, taskRoots: existing });
  }
  const { repos, problems, dirty } = await planRepos(listed.root, parent, repoNames);
  const inputs = await planInputs(listed.root, options.inputs ?? [], problems);
  const repoLocalFiles = await planRepoLocalFiles(repos, repoNames, options.repoLocalFiles ?? [], problems);
  if (problems.length > 0) {
    throw validationError('The child task selection is not valid.', 'Fix every entry in details.problems; nothing was created.', { problems });
  }
  if (dirty.length > 0) {
    throw blockingError(
      'Parent repositories have uncommitted changes or an unfinished Git operation.',
      'Commit (or finish) the work in the parent checkouts first, so the child starts from an exact commit; nothing was created.',
      { repos: dirty }
    );
  }
  return { parentRoot: listed.root, parent, repos, inputs, repoLocalFiles };
}

function childManifest(plan: ChildPlan, slug: string, id: string, seed: ContextSeed, personalPrompt: string): Manifest {
  const repos: Manifest['repos'] = {};
  for (const repo of plan.repos) {
    repos[repo.repo] = {
      ...structuredClone(repo.parentRepo),
      base_ref: repo.parentBranch ?? repo.baseSha,
      base_ref_resolved_sha: repo.baseSha,
      task_branch: taskBranch(slug, repo.repo, id),
      fetch: { last_at: null, last_status: 'parent-head' }
    };
  }
  return {
    schema_version: 3,
    task: {
      id,
      slug,
      workspace_name: seed.workspaceName || null,
      created_at: new Date().toISOString(),
      personal_prompt: personalPrompt || null,
      parent_id: plan.parent.task.id
    },
    defaults: { ...plan.parent.defaults },
    repos
  };
}

function publicPlan(plan: ChildPlan, manifest: Manifest) {
  return {
    parent: { id: plan.parent.task.id, slug: plan.parent.task.slug, name: path.basename(plan.parentRoot), root: plan.parentRoot },
    repos: plan.repos.map((repo) => ({
      repo: repo.repo,
      path: repo.parentRepo.path,
      parentBranch: repo.parentBranch,
      baseSha: repo.baseSha,
      taskBranch: manifest.repos[repo.repo]!.task_branch
    })),
    inputs: plan.inputs,
    repoLocalFiles: plan.repoLocalFiles,
    receipt: RECEIPT_PATH
  };
}

interface ChildContinuationInput extends Record<string, unknown> {
  plan: ChildPlan;
  seed: ContextSeed;
  hookOptions: HookOptions;
  checkoutWorkers: number;
}

export async function createChildTask(root: string, parentInput: string, rawSlug: string, options: ChildCreateOptions): Promise<Record<string, unknown>> {
  // The root config sets how the child's worktrees are checked out. Read it
  // before anything else, a dry run included, as start and add-repo do: a root
  // config that cannot be used fails here with CONFIG_ERROR, before any lookup,
  // Hook, lifecycle operation or file.
  const checkoutWorkers = await readCheckoutWorkers(root);
  const parentRoot = await resolveTask(root, parentInput);
  const slug = slugify(rawSlug);
  const seed = options.seed ?? {};
  const plan = await planChild(root, parentRoot, slug, options);
  const id = taskId();
  const taskRoot = path.join(rootPaths(root).tasks, `task-${slug}-${id}`);
  const manifest = childManifest(plan, slug, id, seed, (await readPersonalPrompt(root)).prompt);
  const before = await planHooks(root, taskRoot, manifest, 'workspace.create.before', { executor: options.hookExecutor });
  const order = async () =>
    hookOrder([
      { event: 'workspace.create.before' as const, plan: before },
      ...(await globalHookEvents(root, taskRoot, manifest, ['workspace.create.after', 'workspace.operation.failed'], options.hookExecutor))
    ]);
  if (options.dryRun) {
    return {
      dryRun: true,
      taskRoot,
      task: manifest.task,
      ...publicPlan(plan, manifest),
      hooks: publicHookPlan(before),
      hookOrder: await order(),
      repoHooks: 'unavailable-until-materialization',
      dependencies: dependencyMigration()
    };
  }
  await assertCallerConfirmation('workspace.create.before', 'create', manifest, taskRoot, before, options.confirm, order);
  const hookOptions: HookOptions = { operation: 'create', executor: options.hookExecutor, confirm: options.confirm };
  const input: ChildContinuationInput = { plan, seed, hookOptions, checkoutWorkers };
  return beginHookOperation(root, taskRoot, manifest, 'create', input, () => executeChildCreate(root, currentHookOperation()!));
}

// The parent's end checks for children under the parent's operation lock, so
// holding that lock while the manifest is written means end either sees this
// child or has already ended the parent, which the check below refuses.
async function recordChild(root: string, plan: ChildPlan, taskRoot: string, manifest: Manifest): Promise<void> {
  const release = await acquireHookWorkspaceLock(root, `operation:${plan.parent.task.slug}`, plan.parentRoot);
  try {
    if (!(await findActiveTaskById(root, plan.parent.task.id))) {
      throw blockingError('The parent task ended before child create recorded the child.', 'The child directory was removed, but workspace.create.before Hooks had already run; create the child from an active parent task.', {
        parentRoot: plan.parentRoot
      });
    }
    await writeManifest(taskRoot, manifest);
  } finally {
    await release();
  }
}

// Each child repo starts at the commit planned above, whatever the parent does
// afterwards, because the worktree is created from the shared mirror.
async function executeChildCreate(root: string, operation: HookOperation): Promise<Record<string, unknown>> {
  const { taskRoot, manifest } = operation;
  const { plan, seed, hookOptions, checkoutWorkers } = operation.input as ChildContinuationInput;
  if ((await findTaskRootsBySlug(root, manifest.task.slug)).length > 0 || (await exists(taskRoot))) {
    throw blockingError('Task selection changed before child create acquired its operation lock.', 'Use a new slug and retry.', { slug: manifest.task.slug });
  }
  const hooks: unknown[] = [];
  let taskFilesRendered = false;
  try {
    const before = await lifecycleHooks(root, taskRoot, manifest, 'workspace.create.before', hookOptions, pendingHookResult);
    hooks.push(before);
    assertHooksAllowOperation(before);
    await markHookMutation(root);
    await ensureDir(path.join(taskRoot, 'archive'));
    await ensureDir(path.join(taskRoot, 'quarantine'));
    await recordChild(root, plan, taskRoot, manifest);
    await renderTaskFiles(taskRoot, manifest, seed);
    taskFilesRendered = true;
    for (const repo of plan.repos) {
      const childRepo = manifest.repos[repo.repo]!;
      addWorktreeAtCommit({
        mirror: childRepo.cache,
        repoName: repo.repo,
        repoPath: await ensureRepoParentDirectories(taskRoot, childRepo.path),
        taskBranch: childRepo.task_branch,
        sha: repo.baseSha,
        origin: expectedOrigin(childRepo.source),
        resetBranch: true,
        checkoutWorkers
      });
    }
    for (const input of plan.inputs) {
      await copyTree(path.join(plan.parentRoot, input.from), path.join(taskRoot, input.to));
    }
    for (const file of plan.repoLocalFiles) {
      const parentRepo = plan.repos.find((repo) => repo.repo === file.repo)!;
      await copyTree(path.join(parentRepo.parentPath, file.path), path.join(repoWorkingPath(taskRoot, manifest.repos[file.repo]!), file.path));
    }
    await writeJson(path.join(taskRoot, RECEIPT_PATH), {
      version: 1,
      copied_at: new Date().toISOString(),
      inputs: plan.inputs,
      repo_local_files: plan.repoLocalFiles
    });
    const doctor = await doctorTask(taskRoot);
    if (!doctorAllowsLifecycle(doctor)) {
      throw validationError('Task doctor failed after child create.', `Run ${cliName()} doctor for details before using this workspace.`, { taskRoot, doctor });
    }
    const workspaceFile = workspaceFileName(manifest);
    return await finishHookMain(
      root,
      manifest,
      {
        taskRoot,
        workspaceFile,
        workspacePath: path.join(taskRoot, workspaceFile),
        task: manifest.task,
        ...publicPlan(plan, manifest),
        doctor,
        mainOperation: 'succeeded',
        hooks,
        dependencies: dependencyMigration()
      },
      'workspace.create.after'
    );
  } catch (error) {
    if (!taskFilesRendered) {
      // Nothing usable exists yet; the reserved path was absent under the lock.
      await removeTree(taskRoot).catch(() => undefined);
      return failHookOperation(root, taskRoot, manifest, hookOptions, error);
    }
    // The child directory stays so end can check and archive what was created;
    // the parent is never touched or rolled back.
    const failure = asCliError(error);
    await recordStartFailure(taskRoot, failure, childRecoveryLine(), rootStorage(root));
    return failHookOperation(
      root,
      taskRoot,
      manifest,
      hookOptions,
      new CliError(failure.code, failure.message, failure.exitCode, failure.hint, { ...failure.details, taskRoot })
    );
  }
}

export interface ChildReturnOptions {
  replace?: boolean;
  dryRun?: boolean;
}

export async function returnChildResults(root: string, childInput: string, paths: string[], options: ChildReturnOptions = {}): Promise<Record<string, unknown>> {
  const given = await resolveTask(root, childInput);
  const child = await readManifest(given);
  const parentId = child.task.parent_id;
  if (!parentId) {
    throw validationError('child return only works for child tasks.', `Pass a task created with ${cliName()} child create.`, { childRoot: given });
  }
  // The child's end runs under this lock, so while it is held the sources stay
  // in place, even after --replace has removed an earlier copy.
  const release = options.dryRun ? null : await acquireHookWorkspaceLock(root, `operation:${child.task.slug}`, given);
  try {
    return await handBack(root, given, child, parentId, paths, options);
  } finally {
    await release?.();
  }
}

async function handBack(root: string, given: string, child: Manifest, parentId: string, paths: string[], options: ChildReturnOptions): Promise<Record<string, unknown>> {
  // As for the parent in child create, the entry under tasks/ names the child,
  // and a task directory elsewhere or one being ended is refused.
  const listed = await findActiveTaskById(root, child.task.id);
  if (!listed || (await fs.realpath(listed.root)) !== (await fs.realpath(given))) {
    throw validationError('The child must be an active task of this agent root.', 'Pass a child task under this agent root by its directory name, id or slug; a task that is ending cannot hand back results.', {
      childRoot: given,
      tasksDir: rootPaths(root).tasks
    });
  }
  const childRoot = listed.root;
  const parent = await findActiveTaskById(root, parentId);
  if (!parent) {
    throw validationError('The parent task is not active.', 'Results can only be handed back to an active parent task.', { childRoot, parentId });
  }
  if (paths.length === 0) {
    throw validationError('Select at least one --path to hand back.', 'Paths are relative to the child task context/ directory, for example --path result.md --path artifacts.');
  }
  const destinationDir = `${RESULTS_DIR}/${listed.name}`;
  const problems: Problem[] = [];
  const entries: Array<{ path: string; destination: string; replaced: boolean }> = [];
  for (const raw of paths) {
    const segments = pathSegments(raw);
    if (!segments) {
      problems.push({ kind: 'path', path: raw, reason: 'Use a path relative to the child task context/ directory without ".", ".." or empty segments.' });
      continue;
    }
    if (segments[0] === 'manifest.yaml' || segments[0] === 'runs' || segments.includes('.git')) {
      problems.push({ kind: 'path', path: raw, reason: 'Task identity, run records and Git metadata are never handed back.' });
      continue;
    }
    const relative = segments.join('/');
    const clash = entries.find((entry) => overlaps(entry.path, relative));
    if (clash?.path === relative) {
      continue;
    }
    if (clash) {
      problems.push({ kind: 'path', path: raw, reason: `The path overlaps ${clash.path}.` });
      continue;
    }
    const source = await symlinkFreeTarget(path.join(childRoot, 'context'), segments);
    const reason = source.reason
      ?? (source.found ? await plainTreeProblem(path.join(childRoot, 'context', ...segments), relative) : 'The path does not exist in the child task context/.');
    if (reason) {
      problems.push({ kind: 'path', path: raw, reason });
      continue;
    }
    const destination = `${destinationDir}/${relative}`;
    const existing = await symlinkFreeTarget(parent.root, destination.split('/'));
    if (existing.reason) {
      problems.push({ kind: 'path', path: raw, reason: `The parent destination cannot be used: ${existing.reason}` });
      continue;
    }
    if (existing.found && !options.replace) {
      problems.push({ kind: 'path', path: raw, reason: `${destination} already exists in the parent; pass --replace to replace it.` });
      continue;
    }
    entries.push({ path: relative, destination, replaced: existing.found });
  }
  if (problems.length > 0) {
    throw validationError('The hand-back selection is not valid.', 'Fix every entry in details.problems; nothing was copied.', { problems });
  }
  const result = {
    dryRun: Boolean(options.dryRun),
    child: taskRef(listed),
    parent: taskRef(parent),
    destination: destinationDir,
    files: entries
  };
  if (options.dryRun) {
    return result;
  }
  for (const entry of entries) {
    const destination = path.join(parent.root, entry.destination);
    if (entry.replaced) {
      await removeTree(destination);
    }
    await copyTree(path.join(childRoot, 'context', entry.path), destination);
  }
  return result;
}
