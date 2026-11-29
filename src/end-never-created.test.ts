import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { scanRepos, writeRegistry } from './registry.js';
import { git } from './shell.js';
import { endTask, startTask } from './task.js';
import type { ManifestRepo } from './types.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaDir = path.join(repoRoot, 'docs', 'json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const schemaFile of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, schemaFile), 'utf8')), schemaFile);
}

function expectSchemaValid(schemaName: string, label: string, value: unknown): void {
  const validate = ajv.getSchema(schemaName);
  if (!validate) {
    throw new Error(`${schemaName} is not registered`);
  }
  if (!validate(value)) {
    throw new Error(`${schemaName} rejected ${label}: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

const neverCreated = { block: [], archive: [], delete: [], unpushed: [], errors: [], neverCreated: true };
const cleanCheckout = { block: [], archive: [], delete: [], unpushed: [], errors: [] };
const worktreeStatus = 'git status --porcelain=v1 -z --ignored=matching --untracked-files=normal';

function statusFailed(stderr: string, status = 1, command = worktreeStatus) {
  return {
    block: ['<git-status-failed>'],
    archive: [],
    delete: [],
    unpushed: [],
    errors: [{ command, status, stderr: expect.stringContaining(stderr), stdout: '' }]
  };
}

const blocked = { code: 'BLOCKING_STATE', exitCode: 2, message: 'Task has blocking repository state.' };
const startOptions = { deps: 'off', refreshLocal: false } as const;

let base: string;
let root: string;
let sources: string;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-never-created-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  await initRoot(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock('./shell.js');
  rmSync(base, { recursive: true, force: true });
});

async function makeSourceRepo(name: string): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Never Created Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

async function registerRepos(names: string[]): Promise<void> {
  for (const name of names) {
    await makeSourceRepo(name);
  }
  await scanRepos(root, sources, true);
}

// Sparo clones gateway_app from its git_url; a fake binary on PATH stands in for Sparo.
async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (error: unknown) => error
  );
}

// The source has no such branch, so provisioning that repo fails after start has
// recorded every repo in the manifest.
async function failedStart(slug: string, repos: string[], failing: string, businessRepoPairs: string[] = []): Promise<string> {
  const error = await caught(startTask(root, slug, repos, { baseRefs: { [failing]: 'missing-base' } }, { ...startOptions, businessRepoPairs }));
  expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { taskRoot: expect.any(String) } });
  return error.details.taskRoot as string;
}

async function taskRepo(taskRoot: string, name = 'repo-a'): Promise<{ repo: ManifestRepo; repoPath: string }> {
  const repo = (await readManifest(taskRoot)).repos[name];
  return { repo, repoPath: path.join(taskRoot, repo.path) };
}

async function startedTask(slug: string): Promise<{ taskRoot: string; repo: ManifestRepo; repoPath: string }> {
  const taskRoot = (await startTask(root, slug, ['repo-a'], {}, startOptions)).taskRoot as string;
  return { taskRoot, ...(await taskRepo(taskRoot)) };
}

function registeredWorktrees(mirror: string): string[] {
  return git(['--git-dir', mirror, 'worktree', 'list', '--porcelain'])
    .stdout.split('\n')
    .filter((line) => line.startsWith('worktree '));
}

function commitFile(repoPath: string, file: string, subject: string): string {
  writeFileSync(path.join(repoPath, file), `${subject}\n`);
  git(['add', file], repoPath);
  git(['-c', 'user.email=test@example.local', '-c', 'user.name=Chora Never Created Test', 'commit', '--quiet', '-m', subject], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
}

async function archiveEntries(): Promise<string[]> {
  return fs.readdir(rootPaths(root).archive).catch(() => []);
}

function unplannedAreaReads(readdir: { mock: { calls: unknown[][] } }, taskRoot: string): string[] {
  const areas = ['repos', 'archive', '.cursor'].map((area) => path.join(taskRoot, area));
  return readdir.mock.calls
    .map(([target]) => path.resolve(String(target)))
    .filter((target) => areas.includes(target))
    .map((target) => path.relative(taskRoot, target))
    .sort();
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCliEntrypoint(['node', 'chora', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => {
      exitCode = value;
    }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}

describe('end planning for repos whose checkout was never created', () => {
  it('marks a worktree repo that a failed start never created as neverCreated and ends the task', async () => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-worktree', ['repo-a'], 'repo-a');
    const manifest = await readManifest(taskRoot);
    const { repo, repoPath } = await taskRepo(taskRoot);
    await expect(fs.lstat(repoPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(['--git-dir', repo.cache, 'for-each-ref', `refs/heads/${repo.task_branch}`]).stdout).toBe('');
    expect(registeredWorktrees(repo.cache)).toHaveLength(1);

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: false, requiresArchiveUntracked: false, requiresArchiveUnpushed: false });
    expect(dry.plan).toEqual({ 'repo-a': neverCreated });
    expectSchemaValid('end-result.schema.json', 'end dry-run with a never-created worktree repo', { ok: true, command: 'end', data: dry });
    const flaggedFalse = { ...dry, plan: { 'repo-a': { ...neverCreated, neverCreated: false } } };
    expect(ajv.getSchema('end-result.schema.json')?.({ ok: true, command: 'end', data: flaggedFalse })).toBe(false);

    const cli = await runCli(['--root', root, '--json', 'end', path.basename(taskRoot), '--dry-run']);
    expect(cli.exitCode).toBe(0);
    const envelope = JSON.parse(cli.stdout);
    expectSchemaValid('end-result.schema.json', 'end --dry-run --json envelope with a never-created repo', envelope);
    expect(envelope.data).toMatchObject({ hasBlock: false, requiresArchiveUntracked: false, requiresArchiveUnpushed: false });
    expect(envelope.data.plan).toEqual({ 'repo-a': neverCreated });

    const ended = await endTask(root, taskRoot, true, { reclaim: 'sync' });
    const archiveRoot = path.join(rootPaths(root).archive, manifest.task.id);
    expect(ended).toMatchObject({
      dryRun: false,
      archiveRoot,
      removedTaskRoot: taskRoot,
      reclaim: { mode: 'sync', reclaimed: true },
      worktreePrune: [{ mirror: repo.cache, status: 0, stderr: null }],
      unpushedBundles: [],
      plan: { 'repo-a': neverCreated }
    });
    expectSchemaValid('end-result.schema.json', 'end --execute with a never-created worktree repo', { ok: true, command: 'end', data: ended });
    await expect(fs.readFile(path.join(archiveRoot, 'context', 'manifest.yaml'), 'utf8')).resolves.toContain(repo.task_branch);
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(registeredWorktrees(repo.cache)).toHaveLength(1);
  });

  it('marks a worktree repo whose mirror was never created either as neverCreated and ends the task', async () => {
    await registerRepos(['repo-a', 'repo-b']);
    const taskRoot = await failedStart('never-created-no-mirror', ['repo-a', 'repo-b'], 'repo-a');
    const manifest = await readManifest(taskRoot);
    const { repo, repoPath } = await taskRepo(taskRoot, 'repo-b');
    await expect(fs.lstat(repoPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(repo.cache)).rejects.toMatchObject({ code: 'ENOENT' });

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: false, requiresArchiveUntracked: false, requiresArchiveUnpushed: false });
    expect(dry.plan).toEqual({ 'repo-a': neverCreated, 'repo-b': neverCreated });
    expectSchemaValid('end-result.schema.json', 'end dry-run with a never-created repo that has no mirror', { ok: true, command: 'end', data: dry });

    const cli = await runCli(['--root', root, '--json', 'end', path.basename(taskRoot), '--dry-run']);
    expect(cli.exitCode).toBe(0);
    const envelope = JSON.parse(cli.stdout);
    expectSchemaValid('end-result.schema.json', 'end --dry-run --json envelope with a never-created repo that has no mirror', envelope);
    expect(envelope.data).toMatchObject({ hasBlock: false });
    expect(envelope.data.plan).toEqual({ 'repo-a': neverCreated, 'repo-b': neverCreated });

    const ended = await endTask(root, taskRoot, true, { reclaim: 'sync' });
    const archiveRoot = path.join(rootPaths(root).archive, manifest.task.id);
    expect(ended).toMatchObject({
      dryRun: false,
      archiveRoot,
      removedTaskRoot: taskRoot,
      reclaim: { mode: 'sync', reclaimed: true },
      unpushedBundles: [],
      plan: { 'repo-a': neverCreated, 'repo-b': neverCreated }
    });
    expect(ended).not.toHaveProperty('maintenanceError');
    expect(ended.worktreePrune).toEqual([
      { mirror: manifest.repos['repo-a'].cache, status: 0, stderr: null },
      { mirror: repo.cache, status: expect.any(Number), stderr: expect.any(String) }
    ]);
    expect((ended.worktreePrune as Array<{ status: number }>)[1].status).toBeGreaterThan(0);
    expectSchemaValid('end-result.schema.json', 'end --execute with a never-created repo that has no mirror', { ok: true, command: 'end', data: ended });
    await expect(fs.access(path.join(archiveRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(repo.cache)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('ignores worktrees registered at other paths and porcelain lines that are not worktree paths', async () => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-other-worktree', ['repo-a'], 'repo-a');
    const { repo, repoPath } = await taskRepo(taskRoot);
    const other = path.join(base, 'elsewhere', 'repo-a');
    git(['--git-dir', repo.cache, 'worktree', 'add', '--detach', other, 'main']);
    git(['--git-dir', repo.cache, 'worktree', 'lock', '--reason', repoPath, other]);
    const registered = registeredWorktrees(repo.cache);
    expect(registered).toHaveLength(2);
    expect(registered).toContain(`worktree ${await fs.realpath(other)}`);

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: false });
    expect(dry.plan).toEqual({ 'repo-a': neverCreated });

    const ended = await endTask(root, taskRoot, true, { reclaim: 'sync' });
    expect(ended).toMatchObject({ dryRun: false, removedTaskRoot: taskRoot, worktreePrune: [{ mirror: repo.cache, status: 0, stderr: null }] });
    expect(registeredWorktrees(repo.cache)).toEqual(registered);
    await expect(fs.readFile(path.join(other, 'README.md'), 'utf8')).resolves.toBe('# repo-a\n');
  });
});

describe('end planning for a missing checkout that cannot be proven never created', () => {
  it('blocks a missing worktree checkout whose mirror path exists but is not a Git repository', async () => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-mirror-not-repo', ['repo-a'], 'repo-a');
    const { repo } = await taskRepo(taskRoot);
    rmSync(repo.cache, { recursive: true, force: true });
    await fs.mkdir(repo.cache);

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT') });
    expectSchemaValid('end-result.schema.json', 'end dry-run with a mirror path that is not a Git repository', { ok: true, command: 'end', data: dry });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject(blocked);
    await expect(fs.access(path.join(taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    expect(await archiveEntries()).toEqual([]);
  });

  it('blocks a missing worktree checkout when checking its mirror path fails with an error other than ENOENT', async () => {
    await registerRepos(['repo-a', 'repo-b']);
    const taskRoot = await failedStart('never-created-mirror-lstat-fails', ['repo-a', 'repo-b'], 'repo-a');
    const { repo } = await taskRepo(taskRoot, 'repo-b');
    const realLstat = fs.lstat as unknown as (target: unknown, options?: unknown) => Promise<unknown>;
    const lstat = vi.spyOn(fs, 'lstat').mockImplementation((async (target: unknown, options?: unknown) => {
      if (path.resolve(String(target)) === repo.cache) {
        throw Object.assign(new Error(`EACCES: injected, lstat '${repo.cache}'`), { code: 'EACCES' });
      }
      return realLstat(target, options);
    }) as unknown as typeof fs.lstat);

    const dry = await endTask(root, taskRoot, false);
    expect(lstat).toHaveBeenCalledWith(repo.cache);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': neverCreated, 'repo-b': statusFailed('ENOENT') });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject(blocked);

    lstat.mockRestore();
    expect((await endTask(root, taskRoot, false)).plan).toEqual({ 'repo-a': neverCreated, 'repo-b': neverCreated });
  });

  it('blocks a missing worktree checkout while the mirror still has its task branch', async () => {
    await registerRepos(['repo-a']);
    const { taskRoot, repo, repoPath } = await startedTask('never-created-branch-kept');
    const sha = commitFile(repoPath, 'work.txt', 'work only the task branch holds');
    rmSync(repoPath, { recursive: true, force: true });
    git(['--git-dir', repo.cache, 'worktree', 'prune']);
    expect(registeredWorktrees(repo.cache)).toHaveLength(1);

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT') });
    expectSchemaValid('end-result.schema.json', 'end dry-run with a missing checkout whose task branch remains', { ok: true, command: 'end', data: dry });
    await expect(endTask(root, taskRoot, true, { archiveUntracked: true, archiveUnpushed: true, reclaim: 'sync' })).rejects.toMatchObject(blocked);
    expect(git(['--git-dir', repo.cache, 'rev-parse', `refs/heads/${repo.task_branch}`]).stdout.trim()).toBe(sha);
    expect(await archiveEntries()).toEqual([]);
  });

  it('blocks a missing worktree checkout while the mirror still registers a worktree at its path, also through a symlinked root', async () => {
    await fs.mkdir(path.join(base, 'real'));
    await fs.symlink(path.join(base, 'real'), path.join(base, 'link'));
    root = path.join(base, 'link', 'root');
    await initRoot(root);
    await registerRepos(['repo-a']);
    const { taskRoot, repo, repoPath } = await startedTask('never-created-registered');
    rmSync(repoPath, { recursive: true, force: true });
    // Git records the worktree under its real path, not the path through the link.
    const realRepoPath = path.join(await fs.realpath(path.dirname(repoPath)), path.basename(repoPath));
    expect(realRepoPath).not.toBe(repoPath);
    expect(registeredWorktrees(repo.cache)).toContain(`worktree ${realRepoPath}`);
    expect(registeredWorktrees(repo.cache)).not.toContain(`worktree ${repoPath}`);
    expect((await endTask(root, taskRoot, false)).plan).toEqual({ 'repo-a': statusFailed('ENOENT') });

    git(['--git-dir', repo.cache, 'update-ref', '-d', `refs/heads/${repo.task_branch}`]);
    expect(git(['--git-dir', repo.cache, 'for-each-ref', `refs/heads/${repo.task_branch}`]).stdout).toBe('');
    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT') });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject(blocked);

    git(['--git-dir', repo.cache, 'worktree', 'prune']);
    expect(await endTask(root, taskRoot, false)).toMatchObject({ hasBlock: false, plan: { 'repo-a': neverCreated } });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).resolves.toMatchObject({ dryRun: false, removedTaskRoot: taskRoot });
  });

  it.each([
    ['reading the task branch', ['for-each-ref'], (repo: ManifestRepo) => ['--git-dir', repo.cache, 'for-each-ref', '--format=%(refname)', `refs/heads/${repo.task_branch}`]],
    ['listing the worktrees', ['worktree', 'list'], (repo: ManifestRepo) => ['--git-dir', repo.cache, 'worktree', 'list', '--porcelain']]
  ])('blocks when %s of the mirror fails', async (_label, command, expectedArgs) => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-mirror-git-fails', ['repo-a'], 'repo-a');
    const failed: string[][] = [];
    vi.resetModules();
    vi.doMock('./shell.js', async () => {
      const actual = await vi.importActual<typeof import('./shell.js')>('./shell.js');
      return {
        ...actual,
        git: vi.fn((args: string[], cwd?: string, allowFailure?: boolean) => {
          if (command.every((part, index) => args[2 + index] === part)) {
            failed.push(args);
            return { stdout: '', stderr: `fatal: injected ${command.join(' ')} failure`, status: 128 };
          }
          return actual.git(args, cwd, allowFailure);
        })
      };
    });
    const { endTask: endWithFailingGit } = await import('./task.js');

    const dry = await endWithFailingGit(root, taskRoot, false);
    const { repo } = await taskRepo(taskRoot);
    expect(failed).toEqual([expectedArgs(repo)]);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT') });
    expect((await endTask(root, taskRoot, false)).plan).toEqual({ 'repo-a': neverCreated });
  });

  it('blocks when checking the checkout path fails with an error other than ENOENT', async () => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-lstat-fails', ['repo-a'], 'repo-a');
    const { repoPath } = await taskRepo(taskRoot);
    const realLstat = fs.lstat as unknown as (target: unknown, options?: unknown) => Promise<unknown>;
    for (const code of ['ENOTDIR', 'EACCES']) {
      // Only the plan's own check fails; Hook planning later reads the same path.
      let injected = false;
      const lstat = vi.spyOn(fs, 'lstat').mockImplementation((async (target: unknown, options?: unknown) => {
        if (!injected && path.resolve(String(target)) === repoPath) {
          injected = true;
          throw Object.assign(new Error(`${code}: injected, lstat '${repoPath}'`), { code });
        }
        return realLstat(target, options);
      }) as unknown as typeof fs.lstat);
      const dry = await endTask(root, taskRoot, false);
      expect(injected).toBe(true);
      expect(lstat).toHaveBeenCalledWith(repoPath);
      expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
      expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT') });
      lstat.mockRestore();
    }
    expect((await endTask(root, taskRoot, false)).plan).toEqual({ 'repo-a': neverCreated });
  });

  it('refuses before planning when a parent segment of the checkout path is a regular file', async () => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-repos-file', ['repo-a'], 'repo-a');
    const repos = path.join(taskRoot, 'repos');
    rmSync(repos, { recursive: true, force: true });
    await fs.writeFile(repos, 'not a directory\n');

    await expect(endTask(root, taskRoot, false)).rejects.toMatchObject({ code: 'ENOTDIR' });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject({ code: 'ENOTDIR' });
    await expect(fs.readFile(repos, 'utf8')).resolves.toBe('not a directory\n');
    await expect(fs.access(path.join(taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    expect(await archiveEntries()).toEqual([]);
  });

  it.each([
    ['an empty directory', (repoPath: string) => fs.mkdir(repoPath), statusFailed('not a git repository', 128)],
    ['a regular file', (repoPath: string) => fs.writeFile(repoPath, 'not a checkout\n'), statusFailed('ENOTDIR')]
  ])('blocks a checkout path that is %s rather than a Git checkout', async (_label, create, expected) => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-not-checkout', ['repo-a'], 'repo-a');
    const { repoPath } = await taskRepo(taskRoot);
    await create(repoPath);

    // A dry run also plans repo Hooks, which refuse a regular file as their base.
    const refused = await caught(endTask(root, taskRoot, true, { reclaim: 'sync' }));
    expect(refused).toMatchObject(blocked);
    expect(refused.details.plan).toEqual({ 'repo-a': expected });
    await expect(fs.lstat(repoPath)).resolves.toBeTruthy();
    expect(await archiveEntries()).toEqual([]);
  });

  it('still blocks a source-backed repo whose source checkout is missing', async () => {
    await registerRepos(['repo-a']);
    const taskRoot = (await startTask(root, 'never-created-source', ['repo-a'], {}, { ...startOptions, repoBackend: 'dangerously-cursor-source' }))
      .taskRoot as string;
    const { repo } = await taskRepo(taskRoot);
    // Without a checkout or a mirror, a worktree repo would count as never created.
    rmSync(repo.cache, { recursive: true, force: true });
    const source = path.join(sources, 'repo-a');
    await fs.rename(source, `${source}-moved`);

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT', 1, 'git status --porcelain=v1 -z --untracked-files=normal') });
    expectSchemaValid('end-result.schema.json', 'end dry-run with a missing source-backed checkout', { ok: true, command: 'end', data: dry });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject(blocked);
  });

  it('still blocks a never-created repo registered under a reserved plan key', async () => {
    await registerRepos(['__task-files__']);
    const taskRoot = await failedStart('never-created-reserved-key', ['__task-files__'], '__task-files__');

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true, requiresArchiveUntracked: false, requiresArchiveUnpushed: false });
    expect(dry.plan).toEqual({
      '__repo:__task-files__': {
        block: ['<reserved-plan-key>'],
        archive: [],
        delete: [],
        unpushed: [],
        errors: [
          {
            reason: 'reserved-plan-key',
            key: '__task-files__',
            hint: 'Rename the registered repository; "__task-files__" is reserved for task-level end planning.'
          }
        ],
        neverCreated: true
      }
    });
    expectSchemaValid('end-result.schema.json', 'end dry-run with a never-created reserved-key repo', { ok: true, command: 'end', data: dry });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject(blocked);
    await expect(fs.access(path.join(taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
  });

  it('blocks a missing worktree checkout when a worktree registered elsewhere in its mirror has a path that cannot be resolved', async () => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-unresolvable-worktree', ['repo-a'], 'repo-a');
    const { repo } = await taskRepo(taskRoot);
    const stale = path.join(base, 'stale', 'repo-a');
    git(['--git-dir', repo.cache, 'worktree', 'add', '--detach', stale, 'main']);
    rmSync(path.dirname(stale), { recursive: true, force: true });
    await fs.writeFile(path.dirname(stale), 'a file where the worktree parent was\n');
    expect(registeredWorktrees(repo.cache)).toContain(`worktree ${path.join(await fs.realpath(base), 'stale', 'repo-a')}`);

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT') });
  });
});

describe('end planning for a missing checkout beside other entries in repos/, archive/ and .cursor/', () => {
  it('blocks a worktree checkout moved inside repos/ after its task branch was renamed and keeps its uncommitted file', async () => {
    await registerRepos(['repo-a']);
    const { taskRoot, repo, repoPath } = await startedTask('moved-worktree');
    writeFileSync(path.join(repoPath, 'notes.txt'), 'uncommitted notes\n');
    const moved = `${repoPath}-moved`;
    git(['--git-dir', repo.cache, 'worktree', 'move', repoPath, moved]);
    git(['--git-dir', repo.cache, 'branch', '-m', repo.task_branch, `${repo.task_branch}-renamed`]);
    await expect(fs.lstat(repoPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(['--git-dir', repo.cache, 'for-each-ref', `refs/heads/${repo.task_branch}`]).stdout).toBe('');
    expect(registeredWorktrees(repo.cache)).toContain(`worktree ${await fs.realpath(moved)}`);

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT') });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject(blocked);
    expect(await archiveEntries()).toEqual([]);
    expect(git(['status', '--porcelain'], moved).stdout).toContain('?? notes.txt');
    await expect(fs.readFile(path.join(moved, 'notes.txt'), 'utf8')).resolves.toBe('uncommitted notes\n');
  });

  it.each(['repos', 'archive', '.cursor'])('blocks a never-created checkout while %s/ holds an empty directory chora did not create', async (area) => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-unknown-directory', ['repo-a'], 'repo-a');
    await fs.mkdir(path.join(taskRoot, area, 'scratch'));

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT') });
  });

  it.each([
    ['repos/ does not exist', (taskRoot: string) => fs.rmdir(path.join(taskRoot, 'repos'))],
    ['repos/ holds a regular file', (taskRoot: string) => fs.writeFile(path.join(taskRoot, 'repos', '.DS_Store'), '')],
    ['archive/ holds a regular file', (taskRoot: string) => fs.writeFile(path.join(taskRoot, 'archive', '.DS_Store'), '')],
    ['.cursor/ holds another file beside the rendered task rule', (taskRoot: string) => fs.writeFile(path.join(taskRoot, '.cursor', 'mcp.json'), '{}\n')],
    [
      'archive is a regular file',
      async (taskRoot: string) => {
        await fs.rmdir(path.join(taskRoot, 'archive'));
        await fs.writeFile(path.join(taskRoot, 'archive'), '');
      }
    ],
    ['repos/ holds a symbolic link to a directory outside the task root', (taskRoot: string, outside: string) => fs.symlink(outside, path.join(taskRoot, 'repos', 'shortcut'))],
    [
      '.cursor is a symbolic link to a directory outside the task root',
      async (taskRoot: string, outside: string) => {
        rmSync(path.join(taskRoot, '.cursor'), { recursive: true, force: true });
        await fs.symlink(outside, path.join(taskRoot, '.cursor'));
      }
    ]
  ])('still marks a never-created repo as neverCreated and ends the task when %s', async (_label, arrange) => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-ignored-entry', ['repo-a'], 'repo-a');
    await expect(fs.readFile(path.join(taskRoot, '.cursor', 'rules', 'task-context.mdc'), 'utf8')).resolves.toBeTruthy();
    const outside = path.join(base, 'outside');
    await fs.mkdir(path.join(outside, 'gateway_app-old'), { recursive: true });
    await fs.writeFile(path.join(outside, 'gateway_app-old', 'kept.txt'), 'kept\n');
    await arrange(taskRoot, outside);

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: false });
    expect(dry.plan).toEqual({ 'repo-a': neverCreated });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).resolves.toMatchObject({ dryRun: false, removedTaskRoot: taskRoot });
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(path.join(outside, 'gateway_app-old', 'kept.txt'), 'utf8')).resolves.toBe('kept\n');
  });

  it('accepts a parent directory of a nested never-created checkout path that holds only files but blocks once it holds another directory', async () => {
    const source = await makeSourceRepo('repo-b');
    git(['remote', 'add', 'origin', 'ssh://git@example.test/group/repo-b.git'], source);
    await writeRegistry(root, { repos: { 'repo-b': { local_path: source, source_preference: 'local-first', base_ref: 'main', read_only: false } } });
    const taskRoot = await failedStart('never-created-nested', ['repo-b'], 'repo-b');
    const { repo } = await taskRepo(taskRoot, 'repo-b');
    expect(repo.path).toBe('repos/group/repo-b');
    const group = path.join(taskRoot, 'repos', 'group');
    await fs.mkdir(group, { recursive: true });
    await fs.writeFile(path.join(group, '.DS_Store'), '');
    expect(await fs.readdir(path.join(taskRoot, 'repos'))).toEqual(['group']);
    expect(await endTask(root, taskRoot, false)).toMatchObject({ hasBlock: false, plan: { 'repo-b': neverCreated } });

    await fs.mkdir(path.join(group, 'repo-b-backup'));
    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-b': statusFailed('ENOENT') });
  });

  it('does not read repos/, archive/ or .cursor/ for a plan without a missing checkout', async () => {
    await registerRepos(['repo-a']);
    const { taskRoot } = await startedTask('no-missing-checkout');
    const readdir = vi.spyOn(fs, 'readdir');

    expect((await endTask(root, taskRoot, false)).plan).toEqual({ 'repo-a': cleanCheckout });
    expect(unplannedAreaReads(readdir, taskRoot)).toEqual([]);
  });

  it('reads repos/, archive/ and .cursor/ once for a plan with two never-created checkouts', async () => {
    await registerRepos(['repo-a', 'repo-b']);
    const taskRoot = await failedStart('two-never-created', ['repo-a', 'repo-b'], 'repo-a');
    const readdir = vi.spyOn(fs, 'readdir');

    expect((await endTask(root, taskRoot, false)).plan).toEqual({ 'repo-a': neverCreated, 'repo-b': neverCreated });
    expect(unplannedAreaReads(readdir, taskRoot)).toEqual(['.cursor', 'archive', 'repos']);
  });
});

describe('end --execute when task surface files are missing', () => {
  it('ends a task with never-created repos and none of the task surface files, archiving only context/', async () => {
    await registerRepos(['repo-a', 'repo-b']);
    const taskRoot = await failedStart('never-rendered', ['repo-a', 'repo-b'], 'repo-a');
    const manifest = await readManifest(taskRoot);
    for (const entry of await fs.readdir(taskRoot)) {
      if (!['archive', 'context', 'quarantine', 'repos'].includes(entry)) {
        rmSync(path.join(taskRoot, entry), { recursive: true, force: true });
      }
    }
    expect((await fs.readdir(taskRoot)).sort()).toEqual(['archive', 'context', 'quarantine', 'repos']);

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: false, requiresArchiveUntracked: false, requiresArchiveUnpushed: false });
    expect(dry.plan).toEqual({ 'repo-a': neverCreated, 'repo-b': neverCreated });
    const archiveRoot = path.join(rootPaths(root).archive, manifest.task.id);
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).resolves.toMatchObject({ dryRun: false, archiveRoot, removedTaskRoot: taskRoot });
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(archiveRoot)).toEqual(['context']);
    await expect(fs.readFile(path.join(archiveRoot, 'context', 'manifest.yaml'), 'utf8')).resolves.toContain(manifest.task.id);
    expect((await archiveEntries()).sort()).toEqual([manifest.task.id, 'index.jsonl'].sort());
  });

  it('archives the remaining task surface files byte-identical when only some are missing', async () => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('partly-rendered', ['repo-a'], 'repo-a');
    const manifest = await readManifest(taskRoot);
    const workspace = (await fs.readdir(taskRoot)).find((entry) => entry.endsWith('.code-workspace')) as string;
    await fs.appendFile(path.join(taskRoot, 'AGENTS.md'), '\nNotes the user added.\n');
    rmSync(path.join(taskRoot, 'CLAUDE.md'));
    rmSync(path.join(taskRoot, '.cursor', 'rules', 'task-context.mdc'));
    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'));
    const workspaceFile = await fs.readFile(path.join(taskRoot, workspace));

    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).resolves.toMatchObject({ dryRun: false, removedTaskRoot: taskRoot });
    const archiveRoot = path.join(rootPaths(root).archive, manifest.task.id);
    expect((await fs.readdir(archiveRoot)).sort()).toEqual(['AGENTS.md', 'context', workspace].sort());
    expect(await fs.readFile(path.join(archiveRoot, 'AGENTS.md'))).toEqual(agents);
    expect(await fs.readFile(path.join(archiveRoot, workspace))).toEqual(workspaceFile);
  });

  it('still fails end --execute and keeps the task live when checking a task surface file fails with an error other than ENOENT', async () => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('surface-unreadable', ['repo-a'], 'repo-a');
    const cursor = path.join(taskRoot, '.cursor');
    rmSync(cursor, { recursive: true, force: true });
    await fs.writeFile(cursor, 'not a directory\n');
    await expect(fs.lstat(path.join(cursor, 'rules', 'task-context.mdc'))).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(await endTask(root, taskRoot, false)).toMatchObject({ hasBlock: false, plan: { 'repo-a': neverCreated } });

    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject({ code: 'UNEXPECTED_ERROR', message: expect.stringContaining('ENOTDIR') });
    await expect(fs.access(path.join(taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    await expect(fs.readFile(cursor, 'utf8')).resolves.toBe('not a directory\n');
  });

  it.each(['repos', 'archive'])('blocks a never-created checkout when %s/ cannot be read', async (area) => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-area-unreadable', ['repo-a'], 'repo-a');
    const unreadable = path.join(taskRoot, area);
    // Permission bits would not stop a root runner, so the read failure is injected.
    const realReaddir = fs.readdir as unknown as (target: unknown, options?: unknown) => Promise<unknown>;
    const readdir = vi.spyOn(fs, 'readdir').mockImplementation((async (target: unknown, options?: unknown) => {
      if (path.resolve(String(target)) === unreadable) {
        throw Object.assign(new Error(`EACCES: injected, scandir '${unreadable}'`), { code: 'EACCES' });
      }
      return realReaddir(target, options);
    }) as unknown as typeof fs.readdir);

    const dry = await endTask(root, taskRoot, false);
    expect(readdir).toHaveBeenCalledWith(unreadable, { withFileTypes: true });
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT') });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject(blocked);

    readdir.mockRestore();
    expect((await endTask(root, taskRoot, false)).plan).toEqual({ 'repo-a': neverCreated });
  });

  it('blocks a never-created checkout when the task root itself cannot be listed', async () => {
    await registerRepos(['repo-a']);
    const taskRoot = await failedStart('never-created-root-unreadable', ['repo-a'], 'repo-a');
    // Permission bits would not stop a root runner, so the read failure is injected.
    const realReaddir = fs.readdir as unknown as (target: unknown, options?: unknown) => Promise<unknown>;
    // The first listing (the task-root files) works; the one the never-created check makes fails.
    let listings = 0;
    const readdir = vi.spyOn(fs, 'readdir').mockImplementation((async (target: unknown, options?: unknown) => {
      if (path.resolve(String(target)) === taskRoot && (listings += 1) > 1) {
        throw Object.assign(new Error(`EACCES: injected, scandir '${taskRoot}'`), { code: 'EACCES' });
      }
      return realReaddir(target, options);
    }) as unknown as typeof fs.readdir);

    const dry = await endTask(root, taskRoot, false);
    expect(listings).toBeGreaterThan(1);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect(dry.plan).toEqual({ 'repo-a': statusFailed('ENOENT') });
    readdir.mockRestore();
    expect((await endTask(root, taskRoot, false)).plan).toEqual({ 'repo-a': neverCreated });
  });
});
