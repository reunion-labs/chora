import crypto from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mirrorPath } from './cache.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { saveRun, type HookRun } from './hooks-store.js';
import { initRoot } from './init.js';
import { readManifest, writeManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { removeReposFromTask, restoreReposToTask } from './repo-removal.js';
import { readRegistry, scanRepos } from './registry.js';
import { git } from './shell.js';
import { addReposToTask, doctorTask, endTask, startTask, statusTask } from './task.js';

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

const removeEnvelope = (data: unknown) => ({ ok: true, command: 'remove-repo', data });
const restoreEnvelope = (data: unknown) => ({ ok: true, command: 'restore-repo', data });

let base = '';
let root = '';
let sources = '';

const GITIGNORE = '.env.local\ndist/\nnode_modules/\nprivate/\n';

async function makeSource(name: string): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  await fs.writeFile(path.join(repo, 'src', 'app.txt'), 'app\n');
  await fs.writeFile(path.join(repo, '.gitignore'), GITIGNORE);
  git(['init', '-q', '-b', 'main'], repo);
  git(['add', '-A'], repo);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], repo);
  return repo;
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remove-repo-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  const gitconfig = path.join(base, 'user.gitconfig');
  await fs.writeFile(gitconfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  await makeSource('repo-a');
  await makeSource('repo-b');
  await scanRepos(root, sources, true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (error: unknown) => error
  );
}

interface Fixture {
  taskRoot: string;
  repoPath: string;
  taskBranch: string;
  mirror: string;
}

async function startTaskWith(slug: string, repos: string[] = ['repo-a']): Promise<Fixture> {
  const started = await startTask(root, slug, repos, { goal: 'Remove repos' }, { deps: 'off', refreshLocal: false });
  const taskRoot = started.taskRoot as string;
  return fixtureFor(taskRoot, repos[0]);
}

async function fixtureFor(taskRoot: string, repo: string): Promise<Fixture> {
  const manifest = await readManifest(taskRoot);
  return {
    taskRoot,
    repoPath: path.join(taskRoot, manifest.repos[repo].path),
    taskBranch: manifest.repos[repo].task_branch,
    mirror: manifest.repos[repo].cache
  };
}

function commitFile(repoPath: string, file: string, subject: string): string {
  writeFileSync(path.join(repoPath, file), `${subject}\n`);
  git(['add', file], repoPath);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', subject], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
}

function head(repoPath: string): string {
  return git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
}

function branchOf(repoPath: string): string {
  return git(['branch', '--show-current'], repoPath).stdout.trim();
}

// Top-level entries ("- <name>") of the AGENTS.md Active Repositories section. A substring
// check would also match the task root path, whose random mkdtemp suffix can spell a repo name
// (chora-remove-repo-a…).
async function activeRepoEntries(taskRoot: string): Promise<string[]> {
  const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');
  const start = agents.indexOf('## Active Repositories\n\n');
  expect(start).toBeGreaterThanOrEqual(0);
  return agents.slice(start).split(/\n\n## /)[0]!.match(/^- \S+$/gm) ?? [];
}

function porcelain(repoPath: string): string {
  return git(['status', '--porcelain=v1', '--untracked-files=normal'], repoPath).stdout;
}

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

// Every path under a directory, relative, directories with a trailing slash.
async function tree(dir: string, skip: string[] = []): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const relative = path.relative(dir, full);
      if (skip.includes(relative)) {
        continue;
      }
      out.push(entry.isDirectory() ? `${relative}/` : relative);
      if (entry.isDirectory()) {
        await walk(full);
      }
    }
  };
  await walk(dir);
  return out.sort();
}

async function pointOf(taskRoot: string, repo: string): Promise<Record<string, any>> {
  const dir = path.join(taskRoot, 'context', 'restore-points', repo);
  const ids = (await fs.readdir(dir)).filter((name) => !name.startsWith('.staging-')).sort();
  const id = ids[ids.length - 1];
  return { ...JSON.parse(await fs.readFile(path.join(dir, id, 'restore-point.json'), 'utf8')), dir: path.join(dir, id) };
}

function rawPoint(point: Record<string, any>): Record<string, any> {
  const { dir: _dir, ...raw } = point;
  return raw;
}

async function editPoint(taskRoot: string, repo: string, change: (point: Record<string, any>) => void): Promise<void> {
  const point = await pointOf(taskRoot, repo);
  const dir = point.dir as string;
  delete point.dir;
  change(point);
  await fs.writeFile(path.join(dir, 'restore-point.json'), JSON.stringify(point, null, 2));
}

async function liveHook(repo: string, taskId: string): Promise<void> {
  const now = new Date().toISOString();
  await saveRun(root, {
    id: crypto.randomUUID(),
    taskId,
    scope: 'repo',
    repo: { name: repo },
    hook: { cwd: 'repo', timeout_ms: 1000 },
    status: 'prepared',
    pid: null,
    createdAt: now,
    heartbeatAt: now
  } as unknown as HookRun);
}

async function dirtyEverything(repoPath: string): Promise<void> {
  await write(path.join(repoPath, 'README.md'), '# staged edit\n');
  git(['add', 'README.md'], repoPath);
  await write(path.join(repoPath, 'src', 'app.txt'), 'unstaged edit\n');
  await write(path.join(repoPath, 'scratch', 'new.txt'), 'untracked\n');
  await write(path.join(repoPath, '.env.local'), 'SECRET=1\n');
  await write(path.join(repoPath, 'private', '.env'), 'PRIVATE=1\n');
  await write(path.join(repoPath, 'dist', 'bundle.js'), 'artifact\n');
}

describe('remove-repo on a worktree checkout', () => {
  it('removes a clean repo, keeps the task branch, mirror, registry and source, and records a restore point', async () => {
    const fixture = await startTaskWith('plain-remove', ['repo-a', 'repo-b']);
    const manifestBefore = await readManifest(fixture.taskRoot);
    const sourceHead = head(path.join(sources, 'repo-a'));
    expect(await activeRepoEntries(fixture.taskRoot)).toEqual(['- repo-a', '- repo-b']);
    const registryBefore = await fs.readFile(rootPaths(root).registry, 'utf8');

    const result = await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expectSchemaValid('remove-repo-result.schema.json', 'plain remove', removeEnvelope(result));
    expect((result.plan as any)['repo-a']).toMatchObject({ bundle: false, bundleCommits: 0 });
    expect(result).toMatchObject({
      dryRun: false,
      force: false,
      removedRepos: ['repo-a'],
      alreadyRemovedRepos: [],
      repos: ['repo-b'],
      doctor: { ok: true }
    });
    const summary = (result.restorePoints as Record<string, any>)['repo-a'];
    expect(summary).toMatchObject({ state: 'removed', recovered: false });
    expect(summary.path).toBe(`context/restore-points/repo-a/${summary.id}`);

    // The checkout is gone, the other repo is untouched.
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(existsSync(path.join(fixture.taskRoot, 'repos', 'repo-b', 'README.md'))).toBe(true);
    const manifest = await readManifest(fixture.taskRoot);
    expect(Object.keys(manifest.repos)).toEqual(['repo-b']);
    expect(await activeRepoEntries(fixture.taskRoot)).toEqual(['- repo-b']);

    // The task branch survives in the shared mirror; mirror, registry and the local source are untouched.
    expect(git(['--git-dir', fixture.mirror, 'rev-parse', '--verify', `refs/heads/${fixture.taskBranch}`]).stdout.trim()).toBeTruthy();
    expect(existsSync(mirrorPath(root, 'repo-a'))).toBe(true);
    expect(git(['--git-dir', fixture.mirror, 'worktree', 'list']).stdout).not.toContain(fixture.repoPath);
    expect(head(path.join(sources, 'repo-a'))).toBe(sourceHead);
    expect(await fs.readFile(rootPaths(root).registry, 'utf8')).toBe(registryBefore);
    expect(Object.keys((await readRegistry(root)).repos)).toContain('repo-a');

    // The restore point is complete and schema-valid.
    const point = await pointOf(fixture.taskRoot, 'repo-a');
    expectSchemaValid('restore-point.schema.json', 'removed point', rawPoint(point));
    expect(point).toMatchObject({
      state: 'removed',
      backend: 'worktree',
      force: false,
      taskId: manifestBefore.task.id,
      checkout: { path: manifestBefore.repos['repo-a'].path, present: true },
      head: { branch: fixture.taskBranch },
      bundle: null,
      snapshot: null
    });
    expect(point.manifestEntry).toEqual(JSON.parse(JSON.stringify(manifestBefore.repos['repo-a'])));
    expect(point.removedAt).toBeTruthy();
    // No trash left in the task, and no staging directory.
    // The trash is deleted by a background process.
    await vi.waitFor(async () => expect(await fs.readdir(path.join(fixture.taskRoot, 'archive')).catch(() => [])).toEqual([]), { timeout: 15000 });
    expect((await fs.readdir(path.join(fixture.taskRoot, 'context', 'restore-points', 'repo-a'))).filter((name) => name.startsWith('.staging-'))).toEqual([]);
  });

  it('does not change a single file in a dry run, with or without blockers', async () => {
    const fixture = await startTaskWith('dry-remove');
    await write(path.join(fixture.repoPath, 'scratch', 'new.txt'), 'untracked\n');
    const before = await tree(fixture.taskRoot);
    const manifestBefore = await fs.readFile(path.join(fixture.taskRoot, 'context', 'manifest.yaml'), 'utf8');

    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expectSchemaValid('remove-repo-result.schema.json', 'dry run', removeEnvelope(dry));
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true, requiresForce: true, removedRepos: ['repo-a'], repos: [], restorePoints: {} });
    expect(dry).not.toHaveProperty('doctor');
    const plan = (dry.plan as Record<string, any>)['repo-a'];
    expect(plan).toMatchObject({
      backend: 'worktree',
      checkout: { present: true },
      dirty: { tracked: [], untracked: ['scratch/'], protectedIgnored: [] },
      blockers: [{ reason: 'untracked-files', forceable: true, count: 1 }],
      midGitState: false,
      snapshot: false,
      bundle: false,
      bundleCommits: 0
    });
    expect(await tree(fixture.taskRoot)).toEqual(before);
    expect(await fs.readFile(path.join(fixture.taskRoot, 'context', 'manifest.yaml'), 'utf8')).toBe(manifestBefore);

    // With --force the same plan says a snapshot would be taken, still without writing anything.
    const forced = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true, force: true });
    expect(forced).toMatchObject({ hasBlock: false, requiresForce: true, force: true });
    expect((forced.plan as Record<string, any>)['repo-a'].snapshot).toBe(true);
    expect(await tree(fixture.taskRoot)).toEqual(before);
  });

  describe.each([
    [
      'tracked changes',
      async (repoPath: string) => write(path.join(repoPath, 'README.md'), '# changed\n'),
      { reason: 'tracked-changes', count: 1 },
      { tracked: ['README.md'], untracked: [], protectedIgnored: [] }
    ],
    [
      'staged changes',
      async (repoPath: string) => {
        await write(path.join(repoPath, 'staged.txt'), 'staged\n');
        git(['add', 'staged.txt'], repoPath);
      },
      { reason: 'tracked-changes', count: 1 },
      { tracked: ['staged.txt'], untracked: [], protectedIgnored: [] }
    ],
    [
      'untracked files',
      async (repoPath: string) => write(path.join(repoPath, 'todo.txt'), 'todo\n'),
      { reason: 'untracked-files', count: 1 },
      { tracked: [], untracked: ['todo.txt'], protectedIgnored: [] }
    ],
    [
      'protected ignored files',
      async (repoPath: string) => write(path.join(repoPath, '.env.local'), 'SECRET=1\n'),
      { reason: 'protected-ignored-files', count: 1 },
      { tracked: [], untracked: [], protectedIgnored: ['.env.local'] }
    ],
    [
      'protected files inside an ignored directory',
      async (repoPath: string) => write(path.join(repoPath, 'private', '.env'), 'PRIVATE=1\n'),
      { reason: 'protected-ignored-files', count: 1 },
      { tracked: [], untracked: [], protectedIgnored: ['private/.env'] }
    ],
    [
      'unpushed commits',
      async (repoPath: string) => {
        commitFile(repoPath, 'work.txt', 'unpushed work');
      },
      { reason: 'unpushed-commits', count: 1 },
      { tracked: [], untracked: [], protectedIgnored: [] }
    ]
  ])('with %s', (_label, dirty, blocker, expectedDirty) => {
    it('refuses by default, names the blocker and leaves the repo alone, then --force removes it', async () => {
      const fixture = await startTaskWith('blocked-remove');
      await dirty(fixture.repoPath);
      const status = porcelain(fixture.repoPath);

      const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, details: { hasBlock: true, requiresForce: true } });
      expect(error.details.plan['repo-a'].blockers).toEqual([{ ...blocker, forceable: true }]);
      expect(error.details.plan['repo-a'].dirty).toEqual(expectedDirty);
      expect(porcelain(fixture.repoPath)).toBe(status);
      expect(existsSync(path.join(fixture.taskRoot, 'context', 'restore-points'))).toBe(false);
      expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual(['repo-a']);

      const forced = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
      expect(forced).toMatchObject({ removedRepos: ['repo-a'], force: true });
      expect(existsSync(fixture.repoPath)).toBe(false);
      expect((await pointOf(fixture.taskRoot, 'repo-a')).force).toBe(true);
    });
  });

  it('keeps tracked, staged, untracked, protected ignored and unpushed work in the restore point under --force', async () => {
    const fixture = await startTaskWith('force-remove');
    const unpushed = commitFile(fixture.repoPath, 'work.txt', 'unpushed work');
    await dirtyEverything(fixture.repoPath);
    await write(path.join(fixture.repoPath, 'ita.txt'), 'intent\n');
    git(['add', '-N', 'ita.txt'], fixture.repoPath);
    await fs.symlink('README.md', path.join(fixture.repoPath, 'link-to-readme'));

    const result = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    expectSchemaValid('remove-repo-result.schema.json', 'forced remove', removeEnvelope(result));
    const plan = (result.plan as Record<string, any>)['repo-a'];
    expect(plan.snapshot).toBe(true);
    expect(plan.bundle).toBe(true);
    expect(plan.bundleCommits).toBe(1);
    // An ignored directory is discarded as a whole; its protected files are snapshotted separately.
    expect(plan.discarded.sort()).toEqual(['dist/', 'private/']);
    expect(plan.unpushed).toEqual([{ sha: unpushed, subject: 'unpushed work' }]);
    expect(plan.dirty.untracked.sort()).toEqual(['link-to-readme', 'scratch/']);
    expect(plan.dirty.protectedIgnored.sort()).toEqual(['.env.local', 'private/.env']);
    expect(plan.dirty.tracked.sort()).toEqual(['README.md', 'ita.txt', 'src/app.txt']);

    const point = await pointOf(fixture.taskRoot, 'repo-a');
    expectSchemaValid('restore-point.schema.json', 'forced point', rawPoint(point));
    expect(point.discarded.sort()).toEqual(['dist/', 'private/']);
    expect(point.head).toEqual({ branch: fixture.taskBranch, sha: unpushed });
    expect(point.branches).toEqual([{ name: fixture.taskBranch, sha: unpushed }]);
    expect(point.snapshot.intentToAdd).toEqual(['ita.txt']);
    expect(point.snapshot.files.sort()).toEqual(['.env.local', 'link-to-readme', 'private/.env', 'scratch/']);
    const snapshot = path.join(point.dir, 'snapshot');
    expect(await fs.readFile(path.join(point.dir, point.snapshot.indexPatch), 'utf8')).toContain('+# staged edit');
    const worktreePatch = await fs.readFile(path.join(point.dir, point.snapshot.worktreePatch), 'utf8');
    expect(worktreePatch).toContain('+unstaged edit');
    expect(worktreePatch).toContain('ita.txt');
    expect(await fs.readFile(path.join(snapshot, 'files', 'scratch', 'new.txt'), 'utf8')).toBe('untracked\n');
    expect(await fs.readFile(path.join(snapshot, 'files', '.env.local'), 'utf8')).toBe('SECRET=1\n');
    expect(await fs.readFile(path.join(snapshot, 'files', 'private', '.env'), 'utf8')).toBe('PRIVATE=1\n');
    expect(await fs.readlink(path.join(snapshot, 'files', 'link-to-readme'))).toBe('README.md');
    expect(existsSync(path.join(snapshot, 'files', 'dist'))).toBe(false);

    // The bundle holds the unpushed commit and verifies on its own.
    expect(point.bundle).toMatchObject({ file: 'repo.bundle', commits: 1 });
    expect(point.bundle.refs).toEqual(expect.arrayContaining(['HEAD', `refs/heads/${fixture.taskBranch}`]));
    const verify = git(['--git-dir', fixture.mirror, 'bundle', 'verify', path.join(point.dir, 'repo.bundle')], undefined, true);
    expect(verify.status).toBe(0);
    expect(existsSync(fixture.repoPath)).toBe(false);
  });

  it('omits patch fields that would be empty and snapshots only what exists', async () => {
    const fixture = await startTaskWith('partial-snapshot');
    await write(path.join(fixture.repoPath, 'only-untracked.txt'), 'x\n');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    const point = await pointOf(fixture.taskRoot, 'repo-a');
    expect(point.snapshot).toEqual({ indexPatch: null, worktreePatch: null, files: ['only-untracked.txt'], intentToAdd: [] });
    expect(existsSync(path.join(point.dir, 'snapshot', 'index.patch'))).toBe(false);
    expect(point.bundle).toBeNull();
  });

  it.each([
    ['a merge', 'MERGE_HEAD', 'file'],
    ['a cherry-pick', 'CHERRY_PICK_HEAD', 'file'],
    ['a rebase', 'rebase-merge', 'directory']
  ])('refuses in the middle of %s, even with --force', async (_label, marker, kind) => {
    const fixture = await startTaskWith('mid-state');
    const markerPath = path.resolve(fixture.repoPath, git(['rev-parse', '--git-path', marker], fixture.repoPath).stdout.trim());
    if (kind === 'file') {
      await fs.writeFile(markerPath, `${head(fixture.repoPath)}\n`);
    } else {
      await fs.mkdir(markerPath, { recursive: true });
    }
    for (const force of [false, true]) {
      const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force }));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { hasBlock: true, requiresForce: false } });
      expect(error.details.plan['repo-a'].blockers).toEqual([{ reason: 'git-mid-state', forceable: false }]);
      expect(error.details.plan['repo-a'].midGitState).toBe(true);
      expect(error.hint).toContain('--force does not override');
    }
    expect(existsSync(fixture.repoPath)).toBe(true);
    expect(existsSync(path.join(fixture.taskRoot, 'context', 'restore-points'))).toBe(false);
  });

  it('discards build artifacts without blocking and records them', async () => {
    const fixture = await startTaskWith('artifacts');
    await write(path.join(fixture.repoPath, 'node_modules', 'pkg', 'index.js'), 'x\n');
    await write(path.join(fixture.repoPath, 'dist', 'out.js'), 'x\n');
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expect(dry).toMatchObject({ hasBlock: false, requiresForce: false });
    expect((dry.plan as any)['repo-a'].discarded.sort()).toEqual(['dist/', 'node_modules/']);
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect((await pointOf(fixture.taskRoot, 'repo-a')).discarded.sort()).toEqual(['dist/', 'node_modules/']);
    expect(existsSync(fixture.repoPath)).toBe(false);
  });

  it('reports a repo that never belonged to the workspace, and treats a repeat as a no-op', async () => {
    const fixture = await startTaskWith('idempotent', ['repo-a', 'repo-b']);
    const unknown = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-z']));
    expect(unknown).toMatchObject({ code: 'VALIDATION_ERROR', details: { repo: 'repo-z', repos: ['repo-a', 'repo-b'] } });
    const mixed = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-z']));
    expect(mixed).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(existsSync(fixture.repoPath)).toBe(true);

    const first = await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    const second = await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expectSchemaValid('remove-repo-result.schema.json', 'no-op remove', removeEnvelope(second));
    expect(second).toMatchObject({ removedRepos: [], alreadyRemovedRepos: ['repo-a'], repos: ['repo-b'], plan: {} });
    expect((second.restorePoints as any)['repo-a']).toEqual((first.restorePoints as any)['repo-a']);
    expect((await fs.readdir(path.join(fixture.taskRoot, 'context', 'restore-points', 'repo-a'))).length).toBe(1);
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expect(dry).toMatchObject({ removedRepos: [], alreadyRemovedRepos: ['repo-a'], hasBlock: false });
    expect((dry.restorePoints as any)['repo-a'].state).toBe('removed');
  });

  it('removes several repos in one call, deduplicating names, and validates the whole batch before touching any', async () => {
    const fixture = await startTaskWith('batch', ['repo-a', 'repo-b']);
    await write(path.join(fixture.taskRoot, 'repos', 'repo-b', 'todo.txt'), 'todo\n');
    const blocked = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-b']));
    expect(blocked).toMatchObject({ code: 'BLOCKING_STATE' });
    expect(Object.keys(blocked.details.plan)).toEqual(['repo-a', 'repo-b']);
    expect(blocked.details.plan['repo-a'].blockers).toEqual([]);
    expect(existsSync(fixture.repoPath)).toBe(true);
    expect(existsSync(path.join(fixture.taskRoot, 'context', 'restore-points'))).toBe(false);

    await fs.rm(path.join(fixture.taskRoot, 'repos', 'repo-b', 'todo.txt'));
    const done = await removeReposFromTask(root, fixture.taskRoot, ['repo-b', 'repo-a', 'repo-b']);
    expect(done).toMatchObject({ removedRepos: ['repo-b', 'repo-a'], repos: [] });
    expect(Object.keys(done.restorePoints as object).sort()).toEqual(['repo-a', 'repo-b']);
  });

  it('validates repo names and requires at least one --repo', async () => {
    const fixture = await startTaskWith('names');
    expect(await caught(removeReposFromTask(root, fixture.taskRoot, []))).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3 });
    for (const bad of ['../escape', 'a/b', '..', '.', 'sp ace']) {
      expect(await caught(removeReposFromTask(root, fixture.taskRoot, [bad]))).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { repos: [bad] }
      });
    }
  });

  // Task ids are random hex; YAML quotes one that reads as a number (all digits, or like 1e234567), so the
  // comparison must not depend on the raw text of the manifest. Both shapes are pinned here.
  it.each(['12345678', '1e234567', 'abcdef12'])('turns the workspace into the same repository-free workspace that start without repos creates (task id %s)', async (fixedId) => {
    const realRandomBytes = crypto.randomBytes.bind(crypto);
    vi.spyOn(crypto, 'randomBytes').mockImplementation(((size: number) => (size === 4 ? Buffer.from(fixedId, 'hex') : realRandomBytes(size))) as typeof crypto.randomBytes);
    const rootNoRepos = path.join(base, 'root-norepos');
    await initRoot(rootNoRepos);
    const plain = await startTask(rootNoRepos, 'same-shape', [], { goal: 'Remove repos' }, {});
    const fixture = await startTaskWith('same-shape');
    const stateBefore = await readManifest(fixture.taskRoot);
    expect(stateBefore.repos['repo-a']).toBeTruthy();
    // The with-repo current-task.md still carries the default repo line before removal.
    expect(await fs.readFile(path.join(fixture.taskRoot, 'context', 'current-task.md'), 'utf8')).toContain(
      'business repositories are listed in `AGENTS.md`.'
    );

    const removed = await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect(removed.repos).toEqual([]);
    await vi.waitFor(async () => expect(await fs.readdir(path.join(fixture.taskRoot, 'archive'))).toEqual([]), { timeout: 15000 });

    const normalize = (text: string, taskRoot: string, manifestId: string, slugDir: string): string =>
      text
        .split(encodeURIComponent(taskRoot))
        .join('<TASK_ROOT_ENCODED>')
        .split(taskRoot)
        .join('<TASK_ROOT>')
        .split(manifestId)
        .join('<ID>')
        .split(slugDir)
        .join('<DIR>')
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<TS>')
        .replace(/\d{8}T\d{9}Z/g, '<TS>')
        .replace(/\b\d{8}\b/g, '<DATE>');
    const surfaces = async (taskRoot: string) => {
      const manifest = await readManifest(taskRoot);
      const files = ['AGENTS.md', 'CLAUDE.md', path.join('.cursor', 'rules', 'task-context.mdc'), 'same-shape.code-workspace', path.join('context', 'current-task.md')];
      const out: Record<string, string> = {};
      for (const file of files) {
        out[file] = normalize(await fs.readFile(path.join(taskRoot, file), 'utf8'), taskRoot, manifest.task.id, path.basename(taskRoot));
      }
      // The manifest is compared as parsed data, with ids and timestamps normalized.
      out['context/manifest.yaml'] = normalize(JSON.stringify(manifest, null, 2), taskRoot, manifest.task.id, path.basename(taskRoot));
      return out;
    };
    const left = await surfaces(fixture.taskRoot);
    const right = await surfaces(plain.taskRoot as string);
    for (const file of Object.keys(left)) {
      expect(left[file], file).toBe(right[file]);
    }

    // Same directory shape: no repos/; only the restore points and run logs are extra.
    const shape = (entries: string[]) =>
      entries.filter((entry) => !entry.startsWith('context/restore-points') && !entry.startsWith('context/runs/'));
    const leftTree = shape(await tree(fixture.taskRoot));
    const rightTree = shape(await tree(plain.taskRoot as string));
    expect(leftTree).toEqual(rightTree);
    expect(leftTree).not.toContain('repos/');

    const strip = (value: unknown, taskRoot: string) =>
      JSON.parse(normalize(JSON.stringify(value), taskRoot, (JSON.parse(JSON.stringify(value)) as { id?: string }).id ?? 'no-id', path.basename(taskRoot)));
    const doctorLeft = await doctorTask(fixture.taskRoot);
    const doctorRight = await doctorTask(plain.taskRoot as string);
    expect(doctorLeft.summary).toEqual(doctorRight.summary);
    expect(doctorLeft.health).toBe(doctorRight.health);
    expect(strip((await statusTask(fixture.taskRoot)).repos, fixture.taskRoot)).toEqual(strip((await statusTask(plain.taskRoot as string)).repos, plain.taskRoot as string));
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual([]);
  });

  it('rejects the deprecated dangerously-cursor-source backend', async () => {
    const fixture = await startTaskWith('cursor-source');
    await addReposToTask(root, fixture.taskRoot, ['repo-b'], {}, { deps: 'off', refreshLocal: false, repoBackend: 'dangerously-cursor-source' });
    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-b']));
    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Repository repo-b uses the deprecated dangerously-cursor-source backend, which remove-repo and restore-repo do not support.',
      hint: 'Only worktree checkouts can be removed and restored.',
      details: { repo: 'repo-b' }
    });
    expect(existsSync(path.join(sources, 'repo-b', 'README.md'))).toBe(true);
  });

  it('refuses child tasks, archived copies and terminating tasks', async () => {
    const fixture = await startTaskWith('not-active');
    const manifest = await readManifest(fixture.taskRoot);

    // Child task.
    manifest.task.parent_id = 'deadbeef';
    await writeManifest(fixture.taskRoot, manifest);
    expect(await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']))).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { parentId: 'deadbeef' }
    });
    expect(await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true }))).toMatchObject({ code: 'VALIDATION_ERROR' });
    delete manifest.task.parent_id;
    await writeManifest(fixture.taskRoot, manifest);

    // A terminating directory name and a copy outside tasks/ are not active tasks.
    const terminating = path.join(path.dirname(fixture.taskRoot), `${path.basename(fixture.taskRoot)}.terminating-1`);
    await fs.cp(fixture.taskRoot, terminating, { recursive: true });
    const archived = path.join(rootPaths(root).archive, path.basename(fixture.taskRoot));
    await fs.mkdir(path.dirname(archived), { recursive: true });
    await fs.cp(fixture.taskRoot, archived, { recursive: true });
    for (const target of [terminating, archived]) {
      for (const dryRun of [true, false]) {
        const error = await caught(removeReposFromTask(root, target, ['repo-a'], { dryRun }));
        expect(error).toMatchObject({ code: 'VALIDATION_ERROR', details: { taskRoot: target } });
        expect(error.message).toContain('only works on an active task');
      }
      expect(await caught(restoreReposToTask(root, target, ['repo-a']))).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    expect(existsSync(fixture.repoPath)).toBe(true);
  });

  it('is blocked by a live repo-cwd Hook of the target only', async () => {
    const fixture = await startTaskWith('hooks', ['repo-a', 'repo-b']);
    const manifest = await readManifest(fixture.taskRoot);
    await liveHook('repo-a', manifest.task.id);

    for (const dryRun of [true, false]) {
      const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun }));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { runIds: [expect.any(String)] } });
    }
    expect(existsSync(fixture.repoPath)).toBe(true);
    // Another repo's idle workspace is not affected by repo-a's Hook.
    const other = await removeReposFromTask(root, fixture.taskRoot, ['repo-b']);
    expect(other.removedRepos).toEqual(['repo-b']);
  });

  it('is blocked while another command holds the operation lock', async () => {
    const fixture = await startTaskWith('locked');
    const manifest = await readManifest(fixture.taskRoot);
    const release = await acquireHookWorkspaceLock(root, `operation:${manifest.task.slug}`, fixture.taskRoot);
    try {
      expect(await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']))).toMatchObject({ code: 'BLOCKING_STATE' });
      expect(await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a']))).toMatchObject({ code: 'BLOCKING_STATE' });
    } finally {
      await release();
    }
    expect(existsSync(fixture.repoPath)).toBe(true);
    expect((await removeReposFromTask(root, fixture.taskRoot, ['repo-a'])).removedRepos).toEqual(['repo-a']);
  });

  it('removes a repo whose checkout directory is already gone and restores it by provisioning a fresh checkout', async () => {
    const fixture = await startTaskWith('no-checkout');
    await fs.rm(fixture.repoPath, { recursive: true, force: true });
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expect((dry.plan as any)['repo-a']).toMatchObject({ checkout: { present: false }, blockers: [], snapshot: false, bundle: false });

    const removed = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    expect(removed.removedRepos).toEqual(['repo-a']);
    const point = await pointOf(fixture.taskRoot, 'repo-a');
    expect(point).toMatchObject({ checkout: { present: false }, head: { branch: null, sha: null }, bundle: null, snapshot: null });

    const steps = await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expect((steps.plan as any)['repo-a'].steps).toEqual([
      'Add the repository back to context/manifest.yaml.',
      'Provision a fresh checkout, as add-repo does (the repository had none when it was removed).'
    ]);
    const restored = await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expect(restored).toMatchObject({ restoredRepos: ['repo-a'], repos: ['repo-a'] });
    expect(existsSync(path.join(fixture.repoPath, 'README.md'))).toBe(true);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
    expect((await pointOf(fixture.taskRoot, 'repo-a')).state).toBe('restored');
  });

  it('removes a checkout whose directory is not a git checkout only when it is gone, and blocks otherwise', async () => {
    const fixture = await startTaskWith('not-a-checkout');
    await fs.rm(path.join(fixture.repoPath, '.git'));
    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { requiresForce: false } });
    expect(error.details.plan['repo-a'].blockers).toEqual([{ reason: 'not-a-git-checkout', forceable: false }]);
    expect(error.hint).toContain('--force does not override');
    expect(existsSync(fixture.repoPath)).toBe(true);
  });

  it('removes a repo whose HEAD is detached or on a branch other than the task branch and restores that HEAD', async () => {
    const fixture = await startTaskWith('head-variants', ['repo-a', 'repo-b']);
    const second = await fixtureFor(fixture.taskRoot, 'repo-b');
    // repo-a: detached at the base commit; repo-b: on a user branch with a commit of its own.
    git(['checkout', '-q', '--detach', 'HEAD'], fixture.repoPath);
    const detachedSha = head(fixture.repoPath);
    git(['checkout', '-q', '-b', 'user/feature'], second.repoPath);
    const featureSha = commitFile(second.repoPath, 'feature.txt', 'feature work');

    const result = await removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-b'], { force: true });
    expect(result.removedRepos).toEqual(['repo-a', 'repo-b']);
    expect((await pointOf(fixture.taskRoot, 'repo-a')).head).toEqual({ branch: null, sha: detachedSha });
    expect((await pointOf(fixture.taskRoot, 'repo-b')).head).toEqual({ branch: 'user/feature', sha: featureSha });

    const restored = await restoreReposToTask(root, fixture.taskRoot, ['repo-a', 'repo-b']);
    expectSchemaValid('restore-repo-result.schema.json', 'head variants', restoreEnvelope(restored));
    expect(branchOf(fixture.repoPath)).toBe('');
    expect(head(fixture.repoPath)).toBe(detachedSha);
    expect(branchOf(second.repoPath)).toBe('user/feature');
    expect(head(second.repoPath)).toBe(featureSha);
    // The user branch is in the mirror's worktree set again and the task branch exists.
    expect(git(['rev-parse', '--verify', `refs/heads/${second.taskBranch}`], second.repoPath).stdout.trim()).toBeTruthy();
  });

  it('leaves a task that ends normally after a repo was removed, with the restore points archived', async () => {
    const fixture = await startTaskWith('end-after-remove', ['repo-a', 'repo-b']);
    const manifest = await readManifest(fixture.taskRoot);
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    const point = await pointOf(fixture.taskRoot, 'repo-a');

    const dry = await endTask(root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: false });
    expect(Object.keys(dry.plan as object)).toEqual(['repo-b']);
    const ended = await endTask(root, fixture.taskRoot, true, { reclaim: 'sync' });
    expect(existsSync(fixture.taskRoot)).toBe(false);
    const archiveRoot = ended.archiveRoot as string;
    const archivedPoint = path.join(archiveRoot, 'context', 'restore-points', 'repo-a', path.basename(point.dir), 'restore-point.json');
    expect(JSON.parse(await fs.readFile(archivedPoint, 'utf8'))).toMatchObject({ state: 'removed', taskId: manifest.task.id });
    // The removed repo's task branch is not deleted by end: remove-repo promised to keep it.
    expect(git(['--git-dir', fixture.mirror, 'rev-parse', '--verify', `refs/heads/${fixture.taskBranch}`]).stdout.trim()).toBeTruthy();
  }, 60_000);
});

describe('restore-repo on a worktree checkout', () => {
  it('brings back HEAD, branch, status and the work kept by --force, and status and doctor match the state before removal', async () => {
    const fixture = await startTaskWith('restore-all', ['repo-a', 'repo-b']);
    commitFile(fixture.repoPath, 'work.txt', 'unpushed work');
    await dirtyEverything(fixture.repoPath);
    await write(path.join(fixture.repoPath, 'ita.txt'), 'intent\n');
    git(['add', '-N', 'ita.txt'], fixture.repoPath);
    const headBefore = head(fixture.repoPath);
    const branchBefore = branchOf(fixture.repoPath);
    const statusBefore = porcelain(fixture.repoPath);
    const filesBefore = {
      readme: await fs.readFile(path.join(fixture.repoPath, 'README.md'), 'utf8'),
      app: await fs.readFile(path.join(fixture.repoPath, 'src', 'app.txt'), 'utf8')
    };
    const stagedBefore = git(['diff', '--cached', '--stat'], fixture.repoPath).stdout;
    const taskStatusBefore = await statusTask(fixture.taskRoot);
    const doctorBefore = await doctorTask(fixture.taskRoot);
    const manifestBeforeParsed = await readManifest(fixture.taskRoot);

    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    const restored = await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expectSchemaValid('restore-repo-result.schema.json', 'restore all', restoreEnvelope(restored));
    expect(restored).toMatchObject({ restoredRepos: ['repo-a'], alreadyRestoredRepos: [], repos: ['repo-b', 'repo-a'], doctor: { operational: true } });
    expect((restored.verification as any)['repo-a']).toMatchObject({ head: headBefore, branch: branchBefore });
    expect(head(fixture.repoPath)).toBe(headBefore);
    expect(branchOf(fixture.repoPath)).toBe(branchBefore);
    expect(porcelain(fixture.repoPath)).toBe(statusBefore);
    expect(git(['diff', '--cached', '--stat'], fixture.repoPath).stdout).toBe(stagedBefore);
    expect(await fs.readFile(path.join(fixture.repoPath, 'README.md'), 'utf8')).toBe(filesBefore.readme);
    expect(await fs.readFile(path.join(fixture.repoPath, 'src', 'app.txt'), 'utf8')).toBe(filesBefore.app);
    expect(await fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).toBe('SECRET=1\n');
    expect(await fs.readFile(path.join(fixture.repoPath, 'private', '.env'), 'utf8')).toBe('PRIVATE=1\n');
    // Build artifacts are not brought back.
    expect(existsSync(path.join(fixture.repoPath, 'dist'))).toBe(false);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos).sort()).toEqual(['repo-a', 'repo-b']);
    expect((await readManifest(fixture.taskRoot)).repos['repo-a']).toEqual(JSON.parse(JSON.stringify(manifestBeforeParsed.repos['repo-a'])));
    expect(await statusTask(fixture.taskRoot)).toEqual(taskStatusBefore);
    const doctorAfter = await doctorTask(fixture.taskRoot);
    expect(doctorAfter.summary).toEqual(doctorBefore.summary);
    expect(doctorAfter.health).toBe(doctorBefore.health);
    expect((await pointOf(fixture.taskRoot, 'repo-a')).state).toBe('restored');
  });
});

describe('restore-repo refusals and no-ops', () => {
  it('rejects a repo without a restore point and a restore point that belongs to another task', async () => {
    const fixture = await startTaskWith('restore-validation', ['repo-a', 'repo-b']);
    for (const name of ['repo-a', 'repo-zzz']) {
      for (const dryRun of [true, false]) {
        expect(await caught(restoreReposToTask(root, fixture.taskRoot, [name], { dryRun }))).toMatchObject({
          code: 'VALIDATION_ERROR',
          details: { repo: name }
        });
      }
    }
    expect(await caught(restoreReposToTask(root, fixture.taskRoot, []))).toMatchObject({ code: 'CONFIG_ERROR' });
    expect(await caught(restoreReposToTask(root, fixture.taskRoot, ['../x']))).toMatchObject({ code: 'VALIDATION_ERROR' });

    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    await editPoint(fixture.taskRoot, 'repo-a', (point) => {
      point.taskId = 'someone-else';
    });
    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a']));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', details: { repo: 'repo-a', taskId: 'someone-else' } });
    expect(existsSync(fixture.repoPath)).toBe(false);
  });

  it('treats a restored repo as a no-op, in a dry run and when executing', async () => {
    const fixture = await startTaskWith('restore-noop', ['repo-a', 'repo-b']);
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    const headAfter = head(fixture.repoPath);
    for (const dryRun of [true, false]) {
      const again = await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { dryRun });
      expectSchemaValid('restore-repo-result.schema.json', `no-op restore dryRun=${dryRun}`, restoreEnvelope(again));
      expect(again).toMatchObject({ restoredRepos: [], alreadyRestoredRepos: ['repo-a'] });
      expect((again.restorePoints as any)['repo-a'].state).toBe('restored');
    }
    expect(head(fixture.repoPath)).toBe(headAfter);
    // Once restored, the same repo can be removed again with a new restore point.
    const second = await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect(second.removedRepos).toEqual(['repo-a']);
    expect((await fs.readdir(path.join(fixture.taskRoot, 'context', 'restore-points', 'repo-a'))).length).toBe(2);
  });

  it('blocks when add-repo already created a new checkout, and add-repo points at the restore point instead of restoring', async () => {
    const fixture = await startTaskWith('restore-after-add', ['repo-a', 'repo-b']);
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    const point = await pointOf(fixture.taskRoot, 'repo-a');

    const dryAdd = await addReposToTask(root, fixture.taskRoot, ['repo-a'], {}, { deps: 'off', refreshLocal: false, dryRun: true });
    expectSchemaValid('add-repo-result.schema.json', 'add-repo dry run with hint', { ok: true, command: 'add-repo', data: dryAdd });
    expect(dryAdd.restorePointHints).toEqual([
      {
        repo: 'repo-a',
        restorePointId: point.id,
        removedAt: point.removedAt,
        path: `context/restore-points/repo-a/${point.id}`,
        hint: expect.stringContaining(`remove-repo --repo repo-a for the new checkout, then restore-repo --repo repo-a --restore-point ${point.id}`)
      }
    ]);
    expect(existsSync(fixture.repoPath)).toBe(false);

    const added = await addReposToTask(root, fixture.taskRoot, ['repo-a', 'repo-b'], {}, { deps: 'off', refreshLocal: false });
    expectSchemaValid('add-repo-result.schema.json', 'add-repo with hint', { ok: true, command: 'add-repo', data: added });
    expect(added.addedRepos).toEqual(['repo-a']);
    expect((added.restorePointHints as any[]).map((hint) => hint.repo)).toEqual(['repo-a']);
    // The removed repo was not restored by add-repo; its point is still `removed`.
    expect((await pointOf(fixture.taskRoot, 'repo-a')).state).toBe('removed');

    for (const dryRun of [true, false]) {
      const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { dryRun }));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { repo: 'repo-a', inManifest: true } });
      expect(error.hint).toContain(`Run remove-repo --repo repo-a for it`);
      expect(error.hint).toContain(`restore-repo --repo repo-a --restore-point ${point.id}`);
    }

    // Remove the new checkout (new point), then restore the original one by id.
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    const restored = await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { restorePointId: point.id });
    expect(restored.restoredRepos).toEqual(['repo-a']);
    expect((restored.restorePoints as any)['repo-a'].id).toBe(point.id);
  });

  it('keeps add-repo working when a restore point is unreadable, and adds no hint when there is none or it is not removed', async () => {
    const fixture = await startTaskWith('hint-corrupt', ['repo-a', 'repo-b']);
    const noHint = await addReposToTask(root, fixture.taskRoot, ['repo-a'], {}, { deps: 'off', refreshLocal: false, dryRun: true });
    expect(noHint).not.toHaveProperty('restorePointHints');

    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    const point = await pointOf(fixture.taskRoot, 'repo-a');
    await fs.writeFile(path.join(point.dir, 'restore-point.json'), '{ not json');
    for (const dryRun of [true, false]) {
      const added = await addReposToTask(root, fixture.taskRoot, ['repo-a'], {}, { deps: 'off', refreshLocal: false, dryRun });
      expect(added.addedRepos).toEqual(['repo-a']);
      expect(added).not.toHaveProperty('restorePointHints');
    }
    expect(existsSync(fixture.repoPath)).toBe(true);
  });

  it('blocks when the path already exists or overlaps another repo, and while a removal is unfinished', async () => {
    const fixture = await startTaskWith('restore-conflicts', ['repo-a', 'repo-b']);
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);

    await write(path.join(fixture.repoPath, 'squatter.txt'), 'x\n');
    for (const dryRun of [true, false]) {
      const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { dryRun }));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { repo: 'repo-a', path: 'repos/repo-a' } });
      expect(error.message).toContain('already exists');
    }
    await fs.rm(fixture.repoPath, { recursive: true });

    const original = (await pointOf(fixture.taskRoot, 'repo-a')).manifestEntry.path;
    await editPoint(fixture.taskRoot, 'repo-a', (point) => {
      point.manifestEntry.path = 'repos/repo-b/nested';
    });
    const overlap = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a']));
    expect(overlap).toMatchObject({ code: 'BLOCKING_STATE', details: { overlapping: ['repo-b'], path: 'repos/repo-b/nested' } });
    await editPoint(fixture.taskRoot, 'repo-a', (point) => {
      point.manifestEntry.path = original;
    });

    for (const state of ['prepared', 'removing', 'discarded']) {
      await editPoint(fixture.taskRoot, 'repo-a', (point) => {
        point.state = state;
      });
      const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a']));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { repo: 'repo-a', inManifest: false } });
      expect(error.message).toContain(`is ${state}, not removed`);
    }
  });

  it('blocks a restore whose task branch moved in the mirror while the repo was removed', async () => {
    const fixture = await startTaskWith('branch-moved');
    const first = commitFile(fixture.repoPath, 'one.txt', 'one');
    commitFile(fixture.repoPath, 'two.txt', 'two');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    git(['--git-dir', fixture.mirror, 'branch', '-f', fixture.taskBranch, first]);

    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a']));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { repo: 'repo-a', branch: fixture.taskBranch, actual: first } });
    expect(error.message).toContain('moved after the repository was removed');
    // The failed restore rolled everything back: no checkout, no manifest entry, point back to removed.
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual([]);
    expect(await pointOf(fixture.taskRoot, 'repo-a')).toMatchObject({ state: 'removed' });
    expect(error.details).toMatchObject({ restoredRepos: [], failedRepo: 'repo-a', pendingRepos: [] });
    expect(error.hint).toContain('re-run the same command');
  });

  it('restores from the bundle when the task branch was deleted from the mirror and its commits were pruned', async () => {
    const fixture = await startTaskWith('bundle-restore');
    const work = commitFile(fixture.repoPath, 'work.txt', 'bundled work');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    git(['--git-dir', fixture.mirror, 'branch', '-D', fixture.taskBranch]);
    git(['--git-dir', fixture.mirror, 'reflog', 'expire', '--expire=now', '--all']);
    git(['--git-dir', fixture.mirror, 'gc', '--prune=now', '-q']);
    expect(git(['--git-dir', fixture.mirror, 'cat-file', '-e', `${work}^{commit}`], undefined, true).status).not.toBe(0);

    const restored = await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expect(restored.restoredRepos).toEqual(['repo-a']);
    expect(head(fixture.repoPath)).toBe(work);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
    expect(await fs.readFile(path.join(fixture.repoPath, 'work.txt'), 'utf8')).toBe('bundled work\n');
  });

  it('restores a detached unpushed HEAD from the bundle while the task branch itself is intact', async () => {
    const fixture = await startTaskWith('bundle-detached');
    git(['checkout', '-q', '--detach', 'HEAD'], fixture.repoPath);
    const work = commitFile(fixture.repoPath, 'detached.txt', 'detached work');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    git(['--git-dir', fixture.mirror, 'reflog', 'expire', '--expire=now', '--all']);
    git(['--git-dir', fixture.mirror, 'gc', '--prune=now', '-q']);
    expect(git(['--git-dir', fixture.mirror, 'cat-file', '-e', `${work}^{commit}`], undefined, true).status).not.toBe(0);

    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expect(head(fixture.repoPath)).toBe(work);
    expect(branchOf(fixture.repoPath)).toBe('');
  });

  it('recreates a task branch that was deleted while another branch was checked out, from the recorded commit', async () => {
    const fixture = await startTaskWith('branch-recreate');
    git(['checkout', '-q', '-b', 'user/other'], fixture.repoPath);
    const otherSha = head(fixture.repoPath);
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    // No bundle, branch deleted: it is recreated at the recorded commit.
    git(['--git-dir', fixture.mirror, 'branch', '-D', fixture.taskBranch]);
    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expect(branchOf(fixture.repoPath)).toBe('user/other');
    expect(head(fixture.repoPath)).toBe(otherSha);
    expect(git(['rev-parse', `refs/heads/${fixture.taskBranch}`], fixture.repoPath).stdout.trim()).toBe(otherSha);
  });

  it('restores a repo whose task branch was already gone when it was removed, recreating it at the recorded HEAD', async () => {
    const fixture = await startTaskWith('branch-gone-first');
    git(['checkout', '-q', '-b', 'user/only'], fixture.repoPath);
    const sha = head(fixture.repoPath);
    git(['branch', '-D', fixture.taskBranch], fixture.repoPath);
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expect((dry.plan as any)['repo-a'].taskBranch).toEqual({ name: fixture.taskBranch, sha: null });
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect((await pointOf(fixture.taskRoot, 'repo-a')).branches).toEqual([]);

    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expect(branchOf(fixture.repoPath)).toBe('user/only');
    expect(git(['rev-parse', `refs/heads/${fixture.taskBranch}`], fixture.repoPath).stdout.trim()).toBe(sha);
  });

  it('describes the restore in a dry run without touching anything', async () => {
    const fixture = await startTaskWith('restore-dry');
    commitFile(fixture.repoPath, 'work.txt', 'work');
    await write(path.join(fixture.repoPath, 'todo.txt'), 'todo\n');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    const before = await tree(fixture.taskRoot);
    const dry = await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expectSchemaValid('restore-repo-result.schema.json', 'restore dry run', restoreEnvelope(dry));
    expect(dry).toMatchObject({ dryRun: true, restoredRepos: ['repo-a'], alreadyRestoredRepos: [], repos: ['repo-a'] });
    expect(dry).not.toHaveProperty('doctor');
    const plan = (dry.plan as any)['repo-a'];
    expect(plan).toMatchObject({ backend: 'worktree', state: 'removed', resume: false, bundle: true, snapshot: true, checkout: { present: true } });
    expect(plan.steps).toEqual([
      'Ensure the shared mirror.',
      `Recover task branch ${fixture.taskBranch} (from the restore point bundle if it is missing).`,
      'Add the worktree at repos/repo-a.',
      'Restore HEAD.',
      'Re-apply the staged and unstaged changes and copy back the untracked and protected ignored files.',
      'Verify HEAD, branch and git status against the restore point.',
      'Add the repository back to context/manifest.yaml.'
    ]);
    expect(await tree(fixture.taskRoot)).toEqual(before);
    expect(existsSync(fixture.repoPath)).toBe(false);
  });
});
