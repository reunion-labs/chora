import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitError } from './errors.js';
import { writeJson } from './fsutil.js';
import { hookStore, saveRun, type HookRun } from './hooks-store.js';
import { initRoot } from './init.js';
import { readManifest, writeManifest } from './manifest.js';
import { removeReposFromTask, restoreReposToTask } from './repo-removal.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { addReposToTask, startTask } from './task.js';

// Failure injection goes through the shell module: every Git call in the code under
// test passes through `git`, so a test can fail or react to one chosen command.
const inject = vi.hoisted(() => {
  // The setup file imports the testing entry, which loads the module graph (shell.js included) before this file's mock
  // is registered. A module that is already loaded keeps its real imports, so the cache is cleared first.
  vi.resetModules();
  return {
    fail: null as null | ((args: string[], cwd?: string) => boolean | Error),
    before: null as null | ((args: string[], cwd?: string) => void),
    failRun: null as null | ((command: string, args: string[]) => boolean)
  };
});

vi.mock('./shell.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shell.js')>();
  return {
    ...actual,
    git: (args: string[], cwd?: string, allowFailure = false) => {
      inject.before?.(args, cwd);
      const failure = inject.fail?.(args, cwd);
      if (failure instanceof Error) {
        throw failure;
      }
      if (failure) {
        if (allowFailure) {
          return { stdout: '', stderr: 'injected failure', status: 1 };
        }
        throw gitError(`git ${args.join(' ')} failed`, 'injected failure', { args, cwd });
      }
      return actual.git(args, cwd, allowFailure);
    },
    run: (command: string, args: string[], options?: Parameters<typeof actual.run>[2]) => {
      if (inject.failRun?.(command, args)) {
        throw gitError(`${command} ${args.join(' ')} failed`, 'injected failure', { command, args });
      }
      return actual.run(command, args, options);
    }
  };
});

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

let base = '';
let root = '';
let sources = '';

async function makeSource(name: string): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-q', '-b', 'main'], repo);
  git(['add', '-A'], repo);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], repo);
  return repo;
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remove-recovery-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  const gitconfig = path.join(base, 'user.gitconfig');
  await fs.writeFile(gitconfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  for (const name of ['repo-a', 'repo-b', 'repo-c']) {
    await makeSource(name);
  }
  await scanRepos(root, sources, true);
});

afterEach(async () => {
  inject.fail = null;
  inject.before = null;
  inject.failRun = null;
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

async function fixtureFor(taskRoot: string, repo: string): Promise<Fixture> {
  const manifest = await readManifest(taskRoot);
  return { taskRoot, repoPath: path.join(taskRoot, manifest.repos[repo].path), taskBranch: manifest.repos[repo].task_branch, mirror: manifest.repos[repo].cache };
}

async function startTaskWith(slug: string, repos: string[] = ['repo-a']): Promise<Fixture> {
  const started = await startTask(root, slug, repos, { goal: 'Recover' }, { deps: 'off', refreshLocal: false });
  return fixtureFor(started.taskRoot as string, repos[0]);
}

function commitFile(repoPath: string, file: string, subject: string): string {
  writeFileSync(path.join(repoPath, file), `${subject}\n`);
  git(['add', file], repoPath);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', subject], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
}

const porcelainOf = (repoPath: string) => git(['status', '--porcelain=v1', '--untracked-files=normal'], repoPath).stdout;
function rawPointOf(point: Record<string, any>): Record<string, any> {
  const { dir: _dir, ...raw } = point;
  return raw;
}
const head = (repoPath: string) => git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
const branchOf = (repoPath: string) => git(['branch', '--show-current'], repoPath).stdout.trim();
const porcelain = (repoPath: string) => git(['status', '--porcelain=v1', '--untracked-files=normal'], repoPath).stdout;

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

async function pointOf(taskRoot: string, repo: string, which: 'latest' | 'first' = 'latest'): Promise<Record<string, any>> {
  const dir = path.join(taskRoot, 'context', 'restore-points', repo);
  const ids = (await fs.readdir(dir)).filter((name) => !name.startsWith('.staging-')).sort();
  const id = which === 'latest' ? ids[ids.length - 1] : ids[0];
  return { ...JSON.parse(await fs.readFile(path.join(dir, id, 'restore-point.json'), 'utf8')), dir: path.join(dir, id) };
}

async function editPoint(taskRoot: string, repo: string, change: (point: Record<string, any>) => void): Promise<void> {
  const { dir, ...point } = await pointOf(taskRoot, repo);
  change(point);
  await fs.writeFile(path.join(dir as string, 'restore-point.json'), JSON.stringify(point, null, 2));
}

async function pointIds(taskRoot: string, repo: string): Promise<string[]> {
  return (await fs.readdir(path.join(taskRoot, 'context', 'restore-points', repo))).sort();
}

// Ignore a pattern for this checkout only (the shared info/exclude file of the mirror).
async function ignore(repoPath: string, pattern: string): Promise<void> {
  const exclude = path.resolve(repoPath, git(['rev-parse', '--git-path', 'info/exclude'], repoPath).stdout.trim());
  await fs.mkdir(path.dirname(exclude), { recursive: true });
  await fs.appendFile(exclude, `${pattern}\n`);
}

// The checkout of one repo cannot be renamed into the trash (the step every removal takes).
function failsRename(repoName: string): void {
  const original = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(from).endsWith(`repos/${repoName}`)) {
      throw Object.assign(new Error('injected rename failure'), { code: 'EXDEV' });
    }
    return original(from, to);
  });
}

describe('remove-repo failure handling', () => {
  it('leaves no restore point, staging directory or removal behind when the restore point cannot be built', async () => {
    const fixture = await startTaskWith('rp-build-fails');
    commitFile(fixture.repoPath, 'work.txt', 'unpushed');
    inject.fail = (args) => args[0] === 'bundle' && args[1] === 'create';

    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
    expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { removedRepos: [], failedRepo: 'repo-a', pendingRepos: [] } });
    expect(error.hint).toContain('re-run the same command');
    expect(existsSync(fixture.repoPath)).toBe(true);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual(['repo-a']);
    expect(await pointIds(fixture.taskRoot, 'repo-a')).toEqual([]);

    // The same command succeeds once the cause is gone.
    inject.fail = null;
    expect((await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true })).removedRepos).toEqual(['repo-a']);
  });

  it('adds no hint to a failure that carried none, and still reports where the batch stopped', async () => {
    const fixture = await startTaskWith('plain-error');
    inject.fail = (args) => (args[0] === 'status' && args.includes('-z') && !args.includes('--ignored=matching') ? new Error('disk on fire') : false);
    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
    expect(error).toMatchObject({ code: 'UNEXPECTED_ERROR', message: 'disk on fire', hint: 'Fix the cause, then re-run the same command to continue.' });
    expect(error.details).toMatchObject({ removedRepos: [], failedRepo: 'repo-a', pendingRepos: [] });
    expect(existsSync(fixture.repoPath)).toBe(true);
  });

  it('discards the new point and removes nothing when the checkout changed while the point was built', async () => {
    const fixture = await startTaskWith('rp-racy');
    let raced = false;
    inject.before = (args) => {
      // observeCheckout is the only status call without --ignored.
      if (!raced && args[0] === 'status' && args.includes('-z') && !args.includes('--ignored=matching')) {
        raced = true;
        writeFileSync(path.join(fixture.repoPath, 'late.txt'), 'late\n');
      }
    };
    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { failedRepo: 'repo-a', repo: 'repo-a' } });
    expect(error.message).toContain('changed while its restore point was being created');
    expect(error.details.observed.status).toEqual(['?? late.txt']);
    expect(existsSync(path.join(fixture.repoPath, 'late.txt'))).toBe(true);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual(['repo-a']);
    expect(await pointOf(fixture.taskRoot, 'repo-a')).toMatchObject({ state: 'discarded', discardedAt: expect.any(String) });

    // Re-running sees the file as untracked work and asks for --force, then removes with a new point.
    inject.before = null;
    expect(await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']))).toMatchObject({ code: 'BLOCKING_STATE' });
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    expect(await pointIds(fixture.taskRoot, 'repo-a')).toHaveLength(2);
  });

  it('keeps finished repos and stops at the failed one, then a re-run starts the failed repo over and removes the rest', async () => {
    const fixture = await startTaskWith('batch-partial', ['repo-a', 'repo-b', 'repo-c']);
    failsRename('repo-b');

    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-b', 'repo-c']));
    expect(error).toMatchObject({
      code: 'UNEXPECTED_ERROR',
      details: {
        removedRepos: ['repo-a'],
        failedRepo: 'repo-b',
        pendingRepos: ['repo-c'],
        restorePoints: { 'repo-a': { state: 'removed', recovered: false } }
      }
    });
    expect(error.hint).toContain('re-run the same command');
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos).sort()).toEqual(['repo-b', 'repo-c']);
    expect(existsSync(path.join(fixture.taskRoot, 'repos', 'repo-b', 'README.md'))).toBe(true);
    expect(await pointOf(fixture.taskRoot, 'repo-b')).toMatchObject({ state: 'removing', trashPath: expect.stringContaining('.removing-repo-b-') });
    expect(existsSync(path.join(fixture.taskRoot, 'repos', 'repo-c'))).toBe(true);

    vi.restoreAllMocks();
    // The checkout is still in place, so nothing was deleted: the re-run inspects it again from scratch.
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-b', 'repo-c'], { dryRun: true });
    expect(dry).toMatchObject({ removedRepos: ['repo-b', 'repo-c'], alreadyRemovedRepos: ['repo-a'], hasBlock: false });
    expect((dry.restorePoints as any)['repo-b']).toMatchObject({ state: 'removing', recovered: false });
    expect((dry.plan as any)['repo-b']).toMatchObject({ resume: 'removing', blockers: [], checkout: { present: true } });
    expectSchemaValid('remove-repo-result.schema.json', 'resume dry run', { ok: true, command: 'remove-repo', data: dry });

    const done = await removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-b', 'repo-c']);
    expectSchemaValid('remove-repo-result.schema.json', 'resumed run', { ok: true, command: 'remove-repo', data: done });
    expect(done).toMatchObject({ removedRepos: ['repo-b', 'repo-c'], alreadyRemovedRepos: ['repo-a'], repos: [] });
    expect((done.restorePoints as any)['repo-b']).toMatchObject({ state: 'removed', recovered: false });
    expect((done.restorePoints as any)['repo-c']).toMatchObject({ state: 'removed', recovered: false });
    expect(existsSync(path.join(fixture.taskRoot, 'repos'))).toBe(false);
    // The earlier `removing` point is kept as a restorable `removed` one; the new one is the latest.
    expect(await pointIds(fixture.taskRoot, 'repo-b')).toHaveLength(2);
    expect(await pointOf(fixture.taskRoot, 'repo-b', 'first')).toMatchObject({ state: 'removed', removedAt: expect.any(String) });
  });

  it.each(['prepared', 'removing'])(
    'inspects a checkout that is still in place again after an earlier %s point, so a change since then is blocked without --force',
    async (state) => {
      const fixture = await startTaskWith(`${state}-changed`);
      failsRename('repo-a');
      await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
      vi.restoreAllMocks();
      await editPoint(fixture.taskRoot, 'repo-a', (point) => {
        point.state = state;
      });

      // Work done in between: a new untracked file, then a new commit.
      await write(path.join(fixture.repoPath, 'after.txt'), 'after\n');
      const blocked = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
      expect(blocked).toMatchObject({ code: 'BLOCKING_STATE', details: { requiresForce: true } });
      expect(blocked.details.plan['repo-a'].blockers).toEqual([{ reason: 'untracked-files', forceable: true, count: 1 }]);
      expect(blocked.details.plan['repo-a'].resume).toBe(state);
      expect(existsSync(path.join(fixture.repoPath, 'after.txt'))).toBe(true);
      expect(await pointOf(fixture.taskRoot, 'repo-a')).toMatchObject({ state });
      expect(JSON.stringify(blocked.details)).not.toContain('restore-point-mismatch');

      await fs.rm(path.join(fixture.repoPath, 'after.txt'));
      commitFile(fixture.repoPath, 'later.txt', 'later');
      const unpushed = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
      expect(unpushed.details.plan['repo-a'].blockers).toEqual([{ reason: 'unpushed-commits', forceable: true, count: 1 }]);

      // --force removes it with a fresh point that holds the new work; the old point is discarded.
      await write(path.join(fixture.repoPath, 'after.txt'), 'after\n');
      const forced = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
      expect((forced.restorePoints as any)['repo-a']).toMatchObject({ state: 'removed', recovered: false });
      const earlier = await pointOf(fixture.taskRoot, 'repo-a', 'first');
      const latest = await pointOf(fixture.taskRoot, 'repo-a');
      expect(latest.snapshot.files).toEqual(['after.txt']);
      expect(latest.bundle.commits).toBe(1);
      expect((forced.plan as any)['repo-a'].bundleCommits).toBe(1);
      expect(latest.id).not.toBe(earlier.id);
      if (state === 'prepared') {
        // A prepared point may be half written: it is discarded and cannot be restored.
        expect(earlier).toMatchObject({ state: 'discarded', discardedAt: expect.any(String) });
        const refused = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { restorePointId: earlier.id }));
        expect(refused).toMatchObject({ code: 'BLOCKING_STATE' });
        expect(refused.message).toContain('is discarded, not removed');
      } else {
        // A removing point is complete: it stays restorable, with the time it was superseded.
        expect(earlier).toMatchObject({ state: 'removed', removedAt: expect.any(String), discardedAt: null });
        const initialHead = earlier.head.sha;
        // The later commit moved the task branch in the mirror; restoring the older point needs it back (otherwise BLOCKED).
        const moved = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { restorePointId: earlier.id }));
        expect(moved).toMatchObject({ code: 'BLOCKING_STATE' });
        expect(moved.message).toContain('moved after the repository was removed');
        git(['--git-dir', fixture.mirror, 'branch', '-f', fixture.taskBranch, initialHead]);
        const restored = await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { restorePointId: earlier.id });
        expect((restored.restorePoints as any)['repo-a']).toMatchObject({ id: earlier.id, state: 'restored' });
        expect(head(fixture.repoPath)).toBe(initialHead);
        expect(existsSync(path.join(fixture.repoPath, 'later.txt'))).toBe(false);
        expect(existsSync(path.join(fixture.repoPath, 'after.txt'))).toBe(false);
        // The newer point was not touched.
        expect((await pointOf(fixture.taskRoot, 'repo-a')).state).toBe('removed');
      }
    }
  );

  it('finishes an interrupted removal whose checkout is already gone and reclaims the trash it left', async () => {
    const fixture = await startTaskWith('removing-late', ['repo-a', 'repo-b']);
    failsRename('repo-a');
    await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
    vi.restoreAllMocks();
    const point = await pointOf(fixture.taskRoot, 'repo-a');

    // The checkout was taken out (renamed into the trash) but the process died before the bookkeeping.
    const trash = path.join(fixture.taskRoot, point.trashPath);
    await fs.mkdir(path.dirname(trash), { recursive: true });
    await fs.rename(fixture.repoPath, trash);
    expect(existsSync(trash)).toBe(true);

    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expect((dry.restorePoints as any)['repo-a']).toMatchObject({ state: 'removing', recovered: true });
    expect((dry.plan as any)['repo-a']).toMatchObject({ resume: 'removing', checkout: { present: false }, blockers: [] });

    const done = await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect(done).toMatchObject({ removedRepos: ['repo-a'], repos: ['repo-b'] });
    expect((done.restorePoints as any)['repo-a']).toMatchObject({ state: 'removed', recovered: true });
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual(['repo-b']);
    expect(await pointIds(fixture.taskRoot, 'repo-a')).toHaveLength(1);
    // The background reclaim removes the trash.
    await vi.waitFor(() => expect(existsSync(trash)).toBe(false), { timeout: 15000 });
    expect(git(['--git-dir', fixture.mirror, 'worktree', 'list', '--porcelain']).stdout).not.toContain('repos/repo-a');
  });

  it('reports the bundle size of the earlier point when a removal is only finished, and 0 when it had no bundle', async () => {
    const fixture = await startTaskWith('finish-bundle', ['repo-a', 'repo-b']);
    const second = await fixtureFor(fixture.taskRoot, 'repo-b');
    commitFile(fixture.repoPath, 'work.txt', 'unpushed work');
    commitFile(fixture.repoPath, 'more.txt', 'more unpushed work');
    failsRename('repo-a');
    failsRename('repo-b');
    await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-b'], { force: true }));
    vi.restoreAllMocks();
    // repo-a failed first, so repo-b was never started: start it too, then move both checkouts out.
    failsRename('repo-b');
    await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-b'], { force: true }));
    vi.restoreAllMocks();
    for (const [repo, repoPath] of [['repo-a', fixture.repoPath], ['repo-b', second.repoPath]] as const) {
      const point = await pointOf(fixture.taskRoot, repo);
      const trash = path.join(fixture.taskRoot, point.trashPath);
      await fs.mkdir(path.dirname(trash), { recursive: true });
      await fs.rename(repoPath, trash);
    }
    expect((await pointOf(fixture.taskRoot, 'repo-a')).bundle.commits).toBe(2);
    expect((await pointOf(fixture.taskRoot, 'repo-b')).bundle).toBeNull();

    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-b'], { dryRun: true });
    expect((dry.plan as any)['repo-a']).toMatchObject({ bundle: true, bundleCommits: 2, checkout: { present: false } });
    expect((dry.plan as any)['repo-b']).toMatchObject({ bundle: false, bundleCommits: 0, checkout: { present: false } });
    const done = await removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-b']);
    expect((done.plan as any)['repo-a']).toMatchObject({ bundle: true, bundleCommits: 2 });
    expect((done.plan as any)['repo-b']).toMatchObject({ bundle: false, bundleCommits: 0 });
    expectSchemaValid('remove-repo-result.schema.json', 'finished removal', { ok: true, command: 'remove-repo', data: done });
  });

  it('finishes a removal whose manifest entry is already deleted and whose checkout is gone', async () => {
    const fixture = await startTaskWith('removing-no-entry');
    failsRename('repo-a');
    await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
    vi.restoreAllMocks();
    git(['--git-dir', fixture.mirror, 'worktree', 'remove', '--force', '--force', fixture.repoPath]);
    const manifest = await readManifest(fixture.taskRoot);
    delete manifest.repos['repo-a'];
    await writeManifest(fixture.taskRoot, manifest);

    const done = await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect(done).toMatchObject({ removedRepos: ['repo-a'], repos: [] });
    expect((done.restorePoints as any)['repo-a']).toMatchObject({ state: 'removed', recovered: true });
  });

  it('restarts a removal whose manifest entry is gone but whose checkout is still there, without touching the manifest', async () => {
    const fixture = await startTaskWith('removing-entry-gone', ['repo-a', 'repo-b']);
    failsRename('repo-a');
    await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
    vi.restoreAllMocks();
    const manifest = await readManifest(fixture.taskRoot);
    delete manifest.repos['repo-a'];
    await writeManifest(fixture.taskRoot, manifest);

    const done = await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect((done.restorePoints as any)['repo-a']).toMatchObject({ state: 'removed', recovered: false });
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual(['repo-b']);
  });

  it('discards an earlier prepared point and makes a new one', async () => {
    const fixture = await startTaskWith('prepared-redo');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    const removed = await pointOf(fixture.taskRoot, 'repo-a');
    // Rewind: the checkout is back, as if the first run died right after creating the point.
    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    await editPoint(fixture.taskRoot, 'repo-a', (point) => {
      point.state = 'prepared';
      point.restoredAt = null;
    });
    expect(removed.state).toBe('removed');

    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expect((dry.plan as any)['repo-a'].resume).toBe('prepared');
    const result = await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect(result.removedRepos).toEqual(['repo-a']);
    const ids = await pointIds(fixture.taskRoot, 'repo-a');
    expect(ids).toHaveLength(2);
    const first = await pointOf(fixture.taskRoot, 'repo-a', 'first');
    expect(first).toMatchObject({ state: 'discarded', discardedAt: expect.any(String) });
    expect(await pointOf(fixture.taskRoot, 'repo-a')).toMatchObject({ state: 'removed' });
  });

  it('refuses to remove a repo whose earlier restore was interrupted', async () => {
    const fixture = await startTaskWith('remove-during-restore');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    await editPoint(fixture.taskRoot, 'repo-a', (point) => {
      point.state = 'restoring';
    });
    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { repo: 'repo-a', restorePoint: { state: 'restoring' } } });
    expect(error.hint).toContain('restore-repo --repo repo-a');
    expect(existsSync(fixture.repoPath)).toBe(true);
  });

  it('removes parents that become empty and stops at the first one that is not', async () => {
    const fixture = await startTaskWith('parents', ['repo-a', 'repo-b']);
    // The repos directory itself missing (nothing to clean) is fine for a repo whose checkout is gone.
    await fs.rm(path.join(fixture.taskRoot, 'repos', 'repo-b'), { recursive: true });
    await removeReposFromTask(root, fixture.taskRoot, ['repo-b']);
    expect(existsSync(path.join(fixture.taskRoot, 'repos', 'repo-a'))).toBe(true);
    await fs.rm(path.join(fixture.taskRoot, 'repos'), { recursive: true });
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect(existsSync(path.join(fixture.taskRoot, 'repos'))).toBe(false);
  });

  it('fails after the removal when the task is no longer healthy, naming the doctor result', async () => {
    const fixture = await startTaskWith('doctor-gate', ['repo-a', 'repo-b']);
    // Another repo's checkout is broken; the removal itself is fine, the final doctor is not.
    await fs.rm(path.join(fixture.taskRoot, 'repos', 'repo-b', '.git'));
    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Task doctor failed after remove-repo.', details: { taskRoot: fixture.taskRoot } });
    expect(error.details.doctor.operational).toBe(false);
    // The removal stands, and a re-run reports it as already removed before failing the same gate.
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(await pointOf(fixture.taskRoot, 'repo-a')).toMatchObject({ state: 'removed' });
    expect(await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a']))).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Task doctor failed after restore-repo.'
    });
    expect(existsSync(path.join(fixture.repoPath, 'README.md'))).toBe(true);
  });

  it('blocks on a checkout whose status cannot be read or whose commit log fails, without allowing --force to override', async () => {
    const fixture = await startTaskWith('git-failures');
    inject.fail = (args) => args[0] === 'status' && args.includes('--ignored=matching');
    const statusFailure = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
    expect(statusFailure).toMatchObject({ code: 'BLOCKING_STATE', details: { requiresForce: false } });
    expect(statusFailure.details.plan['repo-a'].blockers).toEqual([
      { reason: 'git-status-failed', forceable: false, detail: { command: expect.stringContaining('git status --porcelain=v1'), status: 1, stderr: 'injected failure' } }
    ]);

    inject.fail = (args) => args[0] === 'log';
    const logFailure = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
    expect(logFailure.details.plan['repo-a'].blockers).toEqual([
      { reason: 'git-log-failed', forceable: false, detail: expect.objectContaining({ status: 1 }) }
    ]);
    expect(existsSync(fixture.repoPath)).toBe(true);
    expect(existsSync(path.join(fixture.taskRoot, 'context', 'restore-points'))).toBe(false);
  });

  it('does not list an ignored directory again when an untracked directory that contains it is already kept', async () => {
    const fixture = await startTaskWith('nested-ignored');
    await ignore(fixture.repoPath, 'private/');
    await write(path.join(fixture.repoPath, 'scratch', 'new.txt'), 'untracked\n');
    await write(path.join(fixture.repoPath, 'scratch', 'private', '.env'), 'PRIVATE=1\n');
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true, force: true });
    const plan = (dry.plan as any)['repo-a'];
    expect(plan.dirty.untracked).toEqual(['scratch/']);
    expect(plan.dirty.protectedIgnored).toEqual([]);
    expect(plan.discarded).toEqual(['scratch/private/']);
  });

  it.skipIf(process.getuid?.() === 0)('blocks without --force override when an ignored directory cannot be read', async () => {
    const fixture = await startTaskWith('unreadable-ignored');
    await ignore(fixture.repoPath, 'private/');
    await write(path.join(fixture.repoPath, 'private', 'inner', '.env'), 'PRIVATE=1\n');
    await fs.chmod(path.join(fixture.repoPath, 'private', 'inner'), 0o000);
    try {
      const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE' });
      expect(error.details.plan['repo-a'].blockers).toEqual([
        { reason: 'ignored-directory-unreadable', forceable: false, detail: { path: 'private/', error: expect.stringContaining('EACCES') } }
      ]);
    } finally {
      await fs.chmod(path.join(fixture.repoPath, 'private', 'inner'), 0o755);
    }
  });
});

describe('restore-repo failure handling and recovery', () => {
  it('rolls back a restore that fails half way: no checkout, no manifest entry, the point is removed again', async () => {
    const fixture = await startTaskWith('restore-fails');
    await write(path.join(fixture.repoPath, 'todo.txt'), 'todo\n');
    await write(path.join(fixture.repoPath, 'README.md'), '# edited\n');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    inject.fail = (args) => args[0] === 'apply';

    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a']));
    expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { restoredRepos: [], failedRepo: 'repo-a', pendingRepos: [] } });
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(existsSync(path.join(fixture.taskRoot, 'repos'))).toBe(false);
    expect(git(['--git-dir', fixture.mirror, 'worktree', 'list', '--porcelain']).stdout).not.toContain('repos/repo-a');
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual([]);
    expect(await pointOf(fixture.taskRoot, 'repo-a')).toMatchObject({ state: 'removed' });

    inject.fail = null;
    expect((await restoreReposToTask(root, fixture.taskRoot, ['repo-a'])).restoredRepos).toEqual(['repo-a']);
    expect(await fs.readFile(path.join(fixture.repoPath, 'todo.txt'), 'utf8')).toBe('todo\n');
  });

  it('rolls back and reports a checkout that does not match its restore point after restoring', async () => {
    const fixture = await startTaskWith('restore-mismatch');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    await editPoint(fixture.taskRoot, 'repo-a', (point) => {
      point.status = ['?? ghost.txt'];
    });
    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a']));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { repo: 'repo-a', expected: { status: ['?? ghost.txt'] }, observed: { status: [] } } });
    expect(error.message).toContain('does not match its restore point');
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(await pointOf(fixture.taskRoot, 'repo-a')).toMatchObject({ state: 'removed' });
  });

  it('rolls back the manifest entry it added when provisioning a repo that had no checkout fails', async () => {
    const fixture = await startTaskWith('restore-provision-fails');
    await fs.rm(fixture.repoPath, { recursive: true });
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    inject.fail = (args) => args.includes('worktree') && args.includes('add');
    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a']));
    expect(error).toMatchObject({ code: expect.any(String), details: { failedRepo: 'repo-a' } });
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual([]);
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(await pointOf(fixture.taskRoot, 'repo-a')).toMatchObject({ state: 'removed' });
    inject.fail = null;
    expect((await restoreReposToTask(root, fixture.taskRoot, ['repo-a'])).restoredRepos).toEqual(['repo-a']);
  });

  it('redoes an interrupted restore whose checkout is not there', async () => {
    const fixture = await startTaskWith('restoring-redo');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    await editPoint(fixture.taskRoot, 'repo-a', (point) => {
      point.state = 'restoring';
    });
    const dry = await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expect((dry.plan as any)['repo-a']).toMatchObject({ state: 'restoring', resume: true });
    expect((dry.plan as any)['repo-a'].steps[0]).toContain('Resume the interrupted restore');
    expect((dry.restorePoints as any)['repo-a']).toMatchObject({ recovered: true });

    const done = await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expect(done).toMatchObject({ restoredRepos: ['repo-a'] });
    expect((done.restorePoints as any)['repo-a']).toMatchObject({ state: 'restored', recovered: true });
    expect(existsSync(path.join(fixture.repoPath, 'README.md'))).toBe(true);
  });

  it('completes an interrupted restore whose checkout matches the point but is not in the manifest yet', async () => {
    const fixture = await startTaskWith('restoring-adopt');
    await write(path.join(fixture.repoPath, 'todo.txt'), 'todo\n');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    // Crash between the verification and the manifest write.
    const manifest = await readManifest(fixture.taskRoot);
    const entry = manifest.repos['repo-a'];
    delete manifest.repos['repo-a'];
    await writeManifest(fixture.taskRoot, manifest);
    await editPoint(fixture.taskRoot, 'repo-a', (point) => {
      point.state = 'restoring';
    });

    const done = await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expect(done).toMatchObject({ restoredRepos: ['repo-a'], repos: ['repo-a'] });
    expect((done.restorePoints as any)['repo-a']).toMatchObject({ state: 'restored', recovered: true });
    expect((await readManifest(fixture.taskRoot)).repos['repo-a']).toEqual(entry);
    expect(porcelain(fixture.repoPath)).toBe('?? todo.txt\n');
  });

  it('blocks an interrupted restore whose checkout differs from the point and says how to remove it', async () => {
    const fixture = await startTaskWith('restoring-differs');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    const manifest = await readManifest(fixture.taskRoot);
    delete manifest.repos['repo-a'];
    await writeManifest(fixture.taskRoot, manifest);
    await editPoint(fixture.taskRoot, 'repo-a', (point) => {
      point.state = 'restoring';
    });
    await write(path.join(fixture.repoPath, 'manual.txt'), 'manual\n');

    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a']));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { repo: 'repo-a', observed: { status: ['?? manual.txt'] } } });
    expect(error.hint).toContain(`git --git-dir ${fixture.mirror} worktree remove --force --force ${fixture.repoPath}`);
    expect(existsSync(path.join(fixture.repoPath, 'manual.txt'))).toBe(true);
    // The failed attempt is not rolled back into `removed`: nothing here was created by it.
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual([]);
  });

  it('marks an interrupted restore restored when the repo is already in the manifest, and recreates a missing checkout', async () => {
    const fixture = await startTaskWith('restoring-in-manifest', ['repo-a', 'repo-b']);
    const second = await fixtureFor(fixture.taskRoot, 'repo-b');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-b']);
    await restoreReposToTask(root, fixture.taskRoot, ['repo-a', 'repo-b']);
    const headA = head(fixture.repoPath);
    for (const repo of ['repo-a', 'repo-b']) {
      await editPoint(fixture.taskRoot, repo, (point) => {
        point.state = 'restoring';
      });
    }
    // repo-a was already verified and worked in; repo-b's checkout vanished after the manifest write.
    commitFile(fixture.repoPath, 'worked.txt', 'worked in');
    git(['--git-dir', second.mirror, 'worktree', 'remove', '--force', '--force', second.repoPath]);

    const done = await restoreReposToTask(root, fixture.taskRoot, ['repo-a', 'repo-b']);
    expect(done.restoredRepos).toEqual(['repo-a', 'repo-b']);
    expect((done.verification as any)['repo-a'].head).not.toBe(headA);
    expect(existsSync(path.join(fixture.repoPath, 'worked.txt'))).toBe(true);
    expect(existsSync(path.join(second.repoPath, 'README.md'))).toBe(true);
    expect(await pointOf(fixture.taskRoot, 'repo-a')).toMatchObject({ state: 'restored' });
    expect(await pointOf(fixture.taskRoot, 'repo-b')).toMatchObject({ state: 'restored' });
  });

  it('clears a stale worktree registration of the path before adding the checkout back', async () => {
    const fixture = await startTaskWith('stale-registration');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    // A killed earlier restore left a registration whose directory is gone.
    git(['--git-dir', fixture.mirror, 'worktree', 'add', '--force', fixture.repoPath, fixture.taskBranch]);
    await fs.rm(fixture.repoPath, { recursive: true });
    expect(git(['--git-dir', fixture.mirror, 'worktree', 'list', '--porcelain']).stdout).toContain('repos/repo-a');
    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
  });
});

describe('restore-repo --restore-point', () => {
  async function twoGenerations(slug: string): Promise<{ fixture: Fixture; first: string; second: string; firstHead: string }> {
    const fixture = await startTaskWith(slug, ['repo-a', 'repo-b']);
    const firstHead = commitFile(fixture.repoPath, 'first.txt', 'first generation');
    await write(path.join(fixture.repoPath, 'first-untracked.txt'), 'one\n');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    const first = (await pointOf(fixture.taskRoot, 'repo-a')).id as string;
    // A new checkout of the same repo, with different content, removed again.
    await addReposToTask(root, fixture.taskRoot, ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    await write(path.join(fixture.repoPath, 'second-untracked.txt'), 'two\n');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    const second = (await pointOf(fixture.taskRoot, 'repo-a')).id as string;
    expect(second).not.toBe(first);
    return { fixture, first, second, firstHead };
  }

  it('restores the named older point instead of the latest one', async () => {
    const { fixture, first, firstHead } = await twoGenerations('named-point');
    const dry = await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true, restorePointId: first });
    expect((dry.plan as any)['repo-a'].restorePointId).toBe(first);
    expect((dry.restorePoints as any)['repo-a'].id).toBe(first);
    expect(existsSync(fixture.repoPath)).toBe(false);

    const done = await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { restorePointId: first });
    expectSchemaValid('restore-repo-result.schema.json', 'named point', { ok: true, command: 'restore-repo', data: done });
    expect((done.restorePoints as any)['repo-a']).toMatchObject({ id: first, state: 'restored' });
    expect(head(fixture.repoPath)).toBe(firstHead);
    expect(porcelain(fixture.repoPath)).toBe('?? first-untracked.txt\n');
    expect(existsSync(path.join(fixture.repoPath, 'second-untracked.txt'))).toBe(false);
    // The newer point was not touched.
    expect((await pointOf(fixture.taskRoot, 'repo-a')).state).toBe('removed');
  });

  it('reports an interrupted restore of the named point and finishes it', async () => {
    const { fixture, first } = await twoGenerations('named-resume');
    await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { restorePointId: first });
    const manifest = await readManifest(fixture.taskRoot);
    delete manifest.repos['repo-a'];
    await writeManifest(fixture.taskRoot, manifest);
    const dir = path.join(fixture.taskRoot, 'context', 'restore-points', 'repo-a', first);
    const point = JSON.parse(await fs.readFile(path.join(dir, 'restore-point.json'), 'utf8'));
    point.state = 'restoring';
    await fs.writeFile(path.join(dir, 'restore-point.json'), JSON.stringify(point));

    const dry = await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true, restorePointId: first });
    expect((dry.plan as any)['repo-a']).toMatchObject({ state: 'restoring', resume: true });
    const done = await restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { restorePointId: first });
    expect((done.restorePoints as any)['repo-a']).toMatchObject({ id: first, state: 'restored', recovered: true });
  });

  it('rejects a point id without exactly one --repo, and an invalid or unknown id', async () => {
    const { fixture, first } = await twoGenerations('named-errors');
    await expect(restoreReposToTask(root, fixture.taskRoot, ['repo-a', 'repo-b'], { restorePointId: first })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await expect(restoreReposToTask(root, fixture.taskRoot, [], { restorePointId: first })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    for (const bad of ['nope', '../x', '20200101T000000000Z-00000000']) {
      const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['repo-a'], { restorePointId: bad }));
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', details: { repo: 'repo-a', restorePointId: bad } });
    }
    expect(existsSync(fixture.repoPath)).toBe(false);
  });
});

describe('review round 1 behaviours', () => {
  const userConfig = () => path.join(base, 'user.gitconfig');
  const setUserConfig = (key: string, value: string) => git(['config', '--file', userConfig(), key, value]);

  async function conflictViaStash(repoPath: string): Promise<void> {
    git(['config', 'user.email', 'a@example.local'], repoPath);
    git(['config', 'user.name', 'A'], repoPath);
    await write(path.join(repoPath, 'README.md'), '# from the stash\n');
    git(['stash', 'push', '-m', 'wip'], repoPath);
    commitFile(repoPath, 'README.md', 'committed meanwhile');
    git(['stash', 'pop'], repoPath, true);
    expect(porcelainOf(repoPath)).toContain('UU README.md');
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

  it.each([
    ['the root behind a symbolic link', 'root', 'real'],
    ['the task path behind a symbolic link', 'real', 'task'],
    ['both behind symbolic links', 'root', 'task']
  ])('recognizes an active task with %s, for remove-repo and restore-repo', async (_label, rootVia, taskVia) => {
    const fixture = await startTaskWith('link-paths', ['repo-a', 'repo-b']);
    const linkRoot = path.join(base, 'root-link');
    await fs.symlink(root, linkRoot);
    const linkTasks = path.join(base, 'tasks-link');
    await fs.symlink(path.join(root, 'tasks'), linkTasks);
    const useRoot = rootVia === 'root' ? linkRoot : root;
    const useTask = taskVia === 'task' ? path.join(linkTasks, path.basename(fixture.taskRoot)) : fixture.taskRoot;

    expect((await removeReposFromTask(useRoot, useTask, ['repo-a'], { dryRun: true })).removedRepos).toEqual(['repo-a']);
    expect((await removeReposFromTask(useRoot, useTask, ['repo-a'])).removedRepos).toEqual(['repo-a']);
    expect((await restoreReposToTask(useRoot, useTask, ['repo-a'], { dryRun: true })).restoredRepos).toEqual(['repo-a']);
    expect((await restoreReposToTask(useRoot, useTask, ['repo-a'])).restoredRepos).toEqual(['repo-a']);
    expect(existsSync(path.join(fixture.taskRoot, 'repos', 'repo-a', 'README.md'))).toBe(true);
  });

  it('still refuses a copy of the task that lives outside tasks/ when links are involved', async () => {
    const fixture = await startTaskWith('link-foreign');
    const outside = path.join(base, 'elsewhere');
    await fs.mkdir(outside);
    const copy = path.join(outside, path.basename(fixture.taskRoot));
    await fs.cp(fixture.taskRoot, copy, { recursive: true });
    const linkedParent = path.join(base, 'elsewhere-link');
    await fs.symlink(outside, linkedParent);
    for (const target of [copy, path.join(linkedParent, path.basename(fixture.taskRoot))]) {
      expect(await caught(removeReposFromTask(root, target, ['repo-a']))).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
  });

  it('takes a locked worktree out by unlock, rename and prune, never with worktree move, and reclaims the trash in the background', async () => {
    const fixture = await startTaskWith('delete-steps');
    git(['--git-dir', fixture.mirror, 'worktree', 'lock', '--reason', 'left by a killed claim', fixture.repoPath]);
    const steps: string[] = [];
    inject.before = (args) => {
      if (args.includes('worktree')) {
        steps.push(`git ${args.slice(args.indexOf('worktree')).filter((arg) => !arg.startsWith('/')).join(' ')}`);
      }
    };
    const original = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).includes('.removing-repo-a-')) {
        steps.push('rename');
      }
      return original(from, to);
    });

    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect(steps.indexOf('git worktree unlock')).toBeGreaterThanOrEqual(0);
    expect(steps.indexOf('git worktree unlock')).toBeLessThan(steps.indexOf('rename'));
    expect(steps.indexOf('rename')).toBeLessThan(steps.lastIndexOf('git worktree prune'));
    expect(steps.some((step) => step.startsWith('git worktree move') || step.startsWith('git worktree remove'))).toBe(false);
    expect(git(['--git-dir', fixture.mirror, 'worktree', 'list', '--porcelain']).stdout).not.toContain('repos/repo-a');
    const point = await pointOf(fixture.taskRoot, 'repo-a');
    await vi.waitFor(() => expect(existsSync(path.join(fixture.taskRoot, point.trashPath))).toBe(false), { timeout: 15000 });
  });

  it('blocks a worktree with an initialized submodule even with --force, and removes it once the submodule is deinitialized', async () => {
    setUserConfig('protocol.file.allow', 'always');
    const sub = await makeSource('sub');
    const source = path.join(sources, 'repo-a');
    git(['submodule', 'add', '--quiet', sub, 'libs/sub'], source);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'add submodule'], source);
    const fixture = await startTaskWith('submodule');
    git(['submodule', 'update', '--init', '--quiet'], fixture.repoPath);

    for (const force of [false, true]) {
      const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force }));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { requiresForce: false } });
      expect(error.details.plan['repo-a'].blockers).toEqual([
        {
          reason: 'submodules-initialized',
          forceable: false,
          count: 1,
          detail: [expect.stringContaining('libs/sub')],
          hint: expect.stringContaining('git submodule deinit --all')
        }
      ]);
      expect(error.hint).toContain('--force does not override');
      expect(error.hint).toContain('git submodule deinit --all');
    }
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expect(dry).toMatchObject({ hasBlock: true });
    expect(existsSync(path.join(fixture.taskRoot, 'context', 'restore-points'))).toBe(false);

    // Combined with an unmerged path, both hints appear in the error.
    await conflictViaStash(fixture.repoPath);
    const both = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
    expect(both.hint).toContain('Resolve or discard the unmerged paths first.');
    expect(both.hint).toContain('git submodule deinit --all');
    git(['checkout', '--', '.'], fixture.repoPath, true);
    git(['reset', '-q', '--hard'], fixture.repoPath);

    git(['submodule', 'deinit', '--all', '--force', '--quiet'], fixture.repoPath);
    // The commit made while building the conflict is unpushed work, which --force keeps.
    const done = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    expect(done.removedRepos).toEqual(['repo-a']);
  });

  it('blocks unmerged entries even with --force, and names each hint once', async () => {
    const fixture = await startTaskWith('unmerged', ['repo-a', 'repo-b']);
    const second = await fixtureFor(fixture.taskRoot, 'repo-b');
    await conflictViaStash(fixture.repoPath);
    await conflictViaStash(second.repoPath);
    for (const force of [false, true]) {
      const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a', 'repo-b'], { force }));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { requiresForce: true } });
      expect(error.details.plan['repo-a'].blockers).toContainEqual({
        reason: 'unmerged-entries',
        forceable: false,
        count: 1,
        detail: ['README.md'],
        hint: 'Resolve or discard the unmerged paths first.'
      });
      expect(error.hint.split('Resolve or discard the unmerged paths first.')).toHaveLength(2);
    }
    expect(existsSync(fixture.repoPath)).toBe(true);
  });

  it('restores a forced removal when the user Git configuration changes how diffs print and apply', async () => {
    const fixture = await startTaskWith('git-config');
    commitFile(fixture.repoPath, 'notes.txt', 'base line');
    // Trailing whitespace in a staged and in an unstaged change; textconv would rewrite the diff text.
    await write(path.join(fixture.repoPath, 'notes.txt'), 'staged line  \n');
    git(['add', 'notes.txt'], fixture.repoPath);
    await write(path.join(fixture.repoPath, 'notes.txt'), 'staged line  \nunstaged line \t\n');
    await write(path.join(fixture.repoPath, 'README.md'), '# edited  \n');
    await fs.writeFile(path.join(base, 'attributes'), '*.txt diff=upper\n');
    setUserConfig('core.attributesFile', path.join(base, 'attributes'));
    setUserConfig('diff.upper.textconv', 'tr a-z A-Z <');
    setUserConfig('diff.noprefix', 'true');
    setUserConfig('color.diff', 'always');
    setUserConfig('color.ui', 'always');
    setUserConfig('apply.whitespace', 'error');
    setUserConfig('diff.relative', 'true');
    setUserConfig('diff.mnemonicPrefix', 'true');
    const statusBefore = porcelainOf(fixture.repoPath);
    const stagedBefore = git(['show', ':notes.txt'], fixture.repoPath).stdout;

    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    const point = await pointOf(fixture.taskRoot, 'repo-a');
    const patch = await fs.readFile(path.join(point.dir, point.snapshot.indexPatch), 'utf8');
    expect(patch).toContain('--- a/notes.txt');
    expect(patch).toContain('+++ b/notes.txt');
    expect(patch).not.toContain('\u001b[');
    expect(patch).not.toContain('STAGED LINE');

    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expect(porcelainOf(fixture.repoPath)).toBe(statusBefore);
    expect(git(['show', ':notes.txt'], fixture.repoPath).stdout).toBe(stagedBefore);
    expect(await fs.readFile(path.join(fixture.repoPath, 'notes.txt'), 'utf8')).toBe('staged line  \nunstaged line \t\n');
    expect(await fs.readFile(path.join(fixture.repoPath, 'README.md'), 'utf8')).toBe('# edited  \n');
  });

  it('fails before anything is removed when the snapshot cannot be applied again', async () => {
    const fixture = await startTaskWith('apply-check');
    await write(path.join(fixture.repoPath, 'README.md'), '# edited\n');
    const statusBefore = porcelainOf(fixture.repoPath);
    inject.failRun = (command, args) => command === 'git' && args[0] === 'apply';

    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
    expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { failedRepo: 'repo-a', removedRepos: [], pendingRepos: [] } });
    expect(existsSync(fixture.repoPath)).toBe(true);
    expect(porcelainOf(fixture.repoPath)).toBe(statusBefore);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual(['repo-a']);
    expect(await pointIds(fixture.taskRoot, 'repo-a')).toEqual([]);

    // Only an unstaged change: the staged-patch step is skipped, the unstaged one still fails the check.
    inject.failRun = null;
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    expect((await pointOf(fixture.taskRoot, 'repo-a')).state).toBe('removed');
  });

  it('applies the staged and the unstaged patch check each on their own', async () => {
    const fixture = await startTaskWith('apply-check-parts');
    await write(path.join(fixture.repoPath, 'README.md'), '# staged only\n');
    git(['add', 'README.md'], fixture.repoPath);
    const seen: string[][] = [];
    inject.failRun = (command, args) => {
      if (command === 'git' && args[0] === 'apply') {
        seen.push(args);
      }
      return false;
    };
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('--cached');
  });

  it('recovers the workspace lock of a dead owner, but not while a Hook run is unfinished', async () => {
    const fixture = await startTaskWith('dead-lock', ['repo-a', 'repo-b']);
    const manifest = await readManifest(fixture.taskRoot);
    const dead = spawnSync(process.execPath, ['-e', '']).pid as number;
    const lockFile = path.join(hookStore(root), 'workspace-locks', `${crypto.createHash('sha256').update(JSON.stringify([manifest.task.id, null])).digest('hex')}.json`);
    const plant = async (): Promise<void> => {
      await writeJson(lockFile, { id: crypto.randomUUID(), taskId: manifest.task.id, runId: null, pid: dead, createdAt: new Date().toISOString() });
    };

    await liveHook('repo-b', manifest.task.id);
    await plant();
    const blocked = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a']));
    expect(blocked).toMatchObject({ code: 'BLOCKING_STATE', message: 'Workspace Hook execution or teardown is locked.' });
    expect(existsSync(fixture.repoPath)).toBe(true);
    for (const file of await fs.readdir(path.join(hookStore(root), 'runs'))) {
      await fs.rm(path.join(hookStore(root), 'runs', file));
    }

    // No unfinished run any more: the next call takes over the dead owner's lock and carries on.
    expect((await removeReposFromTask(root, fixture.taskRoot, ['repo-a'])).removedRepos).toEqual(['repo-a']);
    await plant();
    expect((await restoreReposToTask(root, fixture.taskRoot, ['repo-a'])).restoredRepos).toEqual(['repo-a']);
    expect(existsSync(lockFile)).toBe(false);
  });

  it('refuses to remove a repo whose restore was interrupted, whether or not it is in the manifest', async () => {
    const fixture = await startTaskWith('restoring-blocks-remove');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    await editPoint(fixture.taskRoot, 'repo-a', (point) => {
      point.state = 'restoring';
    });
    for (const dryRun of [true, false]) {
      const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun }));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { repo: 'repo-a', restorePoint: { state: 'restoring' } } });
      expect(error.hint).toContain('restore-repo --repo repo-a');
    }
    expect(await pointOf(fixture.taskRoot, 'repo-a')).toMatchObject({ state: 'restoring' });
  });

  it('keeps worktree restore points free of standalone-clone fields', async () => {
    const fixture = await startTaskWith('worktree-fields');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    const point = await pointOf(fixture.taskRoot, 'repo-a');
    expect(point).toMatchObject({ backend: 'worktree', stashes: [], sparseCheckout: null });
    expectSchemaValid('restore-point.schema.json', 'worktree point', rawPointOf(point));
  });
});
