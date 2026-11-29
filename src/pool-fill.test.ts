import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRegisteredCache, mirrorPath } from './cache.js';
import { initRoot } from './init.js';
import { dispatchPoolWorkers, kickPoolFill, poolWorkerCommand, runPoolFillWorker } from './pool-dispatch.js';
import { fillPool, poolFillRunning, poolTargets, type PoolRepoFill } from './pool-fill.js';
import { setPoolRepo } from './pool-config.js';
import * as store from './pool-store.js';
import { acquirePoolLock, listPool, poolPaths, readPoolState } from './pool-store.js';
import { readRegistry, requireRepo, scanRepos } from './registry.js';
import * as shell from './shell.js';
import { git } from './shell.js';
import { commitTreeStats } from './worktree.js';
import { runWorker } from './worker.js';

let base = '';
let root = '';
let sources = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pool-fill-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  await fs.writeFile(path.join(base, 'user.gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(base, 'user.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

const IDENTITY = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];

async function sourceRepo(name: string, branch = 'main', files = 30): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(repo, { recursive: true });
  for (let index = 0; index < files; index += 1) {
    await fs.writeFile(path.join(repo, `file-${index}.txt`), `${name} ${index}\n`);
  }
  git(['init', '-q', '-b', branch], repo);
  git(['add', '-A'], repo);
  git([...IDENTITY, 'commit', '-q', '-m', 'init'], repo);
  return repo;
}

// Changes `count` tracked files in a new commit and returns it.
async function advance(repo: string, count: number, message = 'advance'): Promise<string> {
  for (let index = 0; index < count; index += 1) {
    await fs.appendFile(path.join(repo, `file-${index}.txt`), `${message}\n`);
  }
  git(['add', '-A'], repo);
  git([...IDENTITY, 'commit', '-q', '-m', message], repo);
  return git(['rev-parse', 'HEAD'], repo).stdout.trim();
}

// A registered repo with its mirror and a pool of 30 files; the default drift
// limit is half the files (15 paths), so an entry is advanced from 2 changed
// paths on.
async function pooledRepo(name: string, options: { depth?: number; maxSize?: string; maxDrift?: string; branch?: string } = {}): Promise<string> {
  const repo = await sourceRepo(name, options.branch);
  await scanRepos(root, sources, true);
  await fetchRegisteredCache(root, name, requireRepo(await readRegistry(root), name));
  await setPoolRepo(root, name, { depth: String(options.depth ?? 1), maxSize: options.maxSize ?? '1g', maxDrift: options.maxDrift ?? '50' });
  return repo;
}

async function fill(name: string): Promise<PoolRepoFill> {
  return (await fillPool(root, [name], { settleMs: 0 })).repos[0];
}

async function ready(name: string) {
  return (await listPool(poolPaths(root, name))).ready;
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, () => false);
}

describe('building a pool', () => {
  it('builds entries up to the depth: clean, detached worktrees of the mirror at the followed base', async () => {
    const repo = await pooledRepo('alpha', { depth: 2 });
    const head = git(['rev-parse', 'HEAD'], repo).stdout.trim();
    const result = await fill('alpha');

    expect(result).toMatchObject({ repo: 'alpha', status: 'ok', reason: null, degraded: null, error: null, advanced: [], discarded: [], cleaned: [] });
    expect(result.followed).toMatchObject({ baseRef: 'main', sha: head });
    expect(result.built).toHaveLength(2);
    const entries = await ready('alpha');
    expect(entries.map((entry) => entry.id).sort()).toEqual(result.built.map((built) => built.id).sort());
    for (const entry of entries) {
      expect(entry.meta).toMatchObject({ commit: head, baseRef: 'main', advancedAt: null, trackedFiles: 30 });
      expect(entry.meta.bytes).toBeGreaterThan(0);
      expect(git(['rev-parse', 'HEAD'], entry.worktree).stdout.trim()).toBe(head);
      expect(git(['branch', '--show-current'], entry.worktree).stdout.trim()).toBe('');
      expect(git(['status', '--porcelain', '--ignored'], entry.worktree).stdout).toBe('');
      expect(await fs.realpath(git(['config', '--worktree', '--get', 'core.hooksPath'], entry.worktree).stdout.trim())).toBe(
        await fs.realpath(path.join(mirrorPath(root, 'alpha'), 'hooks'))
      );
      expect(git(['remote', 'get-url', 'origin'], entry.worktree).stdout.trim()).toBe(repo);
      expect(await fs.readFile(path.join(entry.worktree, 'file-7.txt'), 'utf8')).toBe('alpha 7\n');
    }
    const paths = poolPaths(root, 'alpha');
    expect(await readPoolState(paths)).toMatchObject({
      followed: { sha: head },
      building: null,
      lastFill: { status: 'ok', built: 2, advanced: 0, discarded: 0, degraded: null, error: null }
    });
    expect(await exists(paths.lock)).toBe(false);
    expect(git(['--git-dir', mirrorPath(root, 'alpha'), 'worktree', 'list']).stdout.split('\n').filter((line) => line.includes('/pool/alpha/worktrees/'))).toHaveLength(2);
  });

  it('does nothing more once the pool is full and current', async () => {
    await pooledRepo('alpha');
    await fill('alpha');
    const before = await ready('alpha');
    const again = await fill('alpha');
    expect(again).toMatchObject({ status: 'ok', built: [], advanced: [], discarded: [] });
    expect((await ready('alpha')).map((entry) => entry.meta)).toEqual(before.map((entry) => entry.meta));
  });

  it('follows master when the base ref main does not exist', async () => {
    await pooledRepo('alpha', { branch: 'master' });
    const result = await fill('alpha');
    expect(result.followed?.baseRef).toBe('master');
    expect((await ready('alpha'))[0].meta.baseRef).toBe('master');
  });

  it('pauses before refreshing the index by default so that stat data is not racily clean', async () => {
    await pooledRepo('alpha');
    const started = Date.now();
    const result = (await fillPool(root, ['alpha'])).repos[0];
    expect(result.status).toBe('ok');
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
  });
});

describe('keeping entries current', () => {
  it('advances an entry in place to a moved base: only the changed files are rewritten', async () => {
    const repo = await pooledRepo('alpha');
    await fill('alpha');
    const [entry] = await ready('alpha');
    const untouched = path.join(entry.worktree, 'file-29.txt');
    const inode = (await fs.stat(untouched)).ino;
    const moved = await advance(repo, 3);

    const result = await fill('alpha');
    expect(result).toMatchObject({ status: 'ok', built: [], discarded: [] });
    expect(result.advanced).toEqual([{ id: entry.id, from: entry.meta.commit, to: moved, changedPaths: 3 }]);
    const [after] = await ready('alpha');
    expect(after.id).toBe(entry.id);
    expect(after.meta).toMatchObject({ commit: moved, trackedFiles: 30 });
    expect(after.meta.advancedAt).not.toBeNull();
    expect(await fs.readFile(path.join(entry.worktree, 'file-0.txt'), 'utf8')).toBe('alpha 0\nadvance\n');
    expect((await fs.stat(untouched)).ino).toBe(inode);
    expect(git(['status', '--porcelain', '--ignored'], entry.worktree).stdout).toBe('');
    expect(await readPoolState(poolPaths(root, 'alpha'))).toMatchObject({ followed: { sha: moved }, lastFill: { advanced: 1 } });
  });

  it('advances an entry even when a single path differs', async () => {
    const repo = await pooledRepo('alpha');
    await fill('alpha');
    const [entry] = await ready('alpha');
    const moved = await advance(repo, 1);
    const result = await fill('alpha');
    expect(result.advanced).toEqual([{ id: entry.id, from: entry.meta.commit, to: moved, changedPaths: 1 }]);
    expect(result).toMatchObject({ built: [], discarded: [] });
    expect((await ready('alpha'))[0]).toMatchObject({ id: entry.id, meta: { commit: moved } });
  });

  it('replaces an entry that is too far from the base', async () => {
    const repo = await pooledRepo('alpha', { maxDrift: '10' });
    await fill('alpha');
    const [entry] = await ready('alpha');
    const moved = await advance(repo, 5);
    const result = await fill('alpha');

    expect(result.discarded).toEqual([{ id: entry.id, reason: 'too-far' }]);
    expect(result.advanced).toEqual([]);
    expect(result.built).toHaveLength(1);
    const [replacement] = await ready('alpha');
    expect(replacement.id).not.toBe(entry.id);
    expect(replacement.meta.commit).toBe(moved);
    expect(await exists(entry.worktree)).toBe(false);
    expect((await listPool(poolPaths(root, 'alpha'))).trash).toEqual([]);
  });

  it('replaces an entry that cannot be advanced', async () => {
    const repo = await pooledRepo('alpha');
    await fill('alpha');
    const [entry] = await ready('alpha');
    // A local edit to a file that the new base changes makes the switch fail.
    await fs.writeFile(path.join(entry.worktree, 'file-0.txt'), 'edited locally\n');
    await advance(repo, 3);
    const result = await fill('alpha');
    expect(result.discarded).toEqual([{ id: entry.id, reason: 'advance-failed' }]);
    expect(result.built).toHaveLength(1);
    expect((await ready('alpha'))[0].id).not.toBe(entry.id);
  });

  it('trims entries above the depth, oldest first', async () => {
    await pooledRepo('alpha', { depth: 3 });
    const built = (await fill('alpha')).built.map((entry) => entry.id);
    await setPoolRepo(root, 'alpha', { depth: '1' });
    const result = await fill('alpha');
    expect(result.discarded).toEqual([
      { id: built[0], reason: 'excess' },
      { id: built[1], reason: 'excess' }
    ]);
    expect((await ready('alpha')).map((entry) => entry.id)).toEqual([built[2]]);
  });

  it('leaves an entry that a start took first to that start', async () => {
    const repo = await pooledRepo('alpha');
    await fill('alpha');
    const [entry] = await ready('alpha');
    await advance(repo, 3);
    vi.spyOn(store, 'claimReady').mockResolvedValueOnce(null);
    const result = await fill('alpha');
    expect(result.advanced).toEqual([]);
    expect(result.discarded).toEqual([]);
    expect((await ready('alpha'))[0].id).toBe(entry.id);
  });
});

describe('what a fill leaves alone, and what it reports', () => {
  it('reports a repo without a pool, or with depth 0, as disabled', async () => {
    await pooledRepo('alpha');
    await sourceRepo('beta');
    await sourceRepo('gamma');
    await scanRepos(root, sources, true);
    await setPoolRepo(root, 'gamma', { depth: '0' });
    expect((await fillPool(root, ['beta'])).repos).toEqual([expect.objectContaining({ repo: 'beta', status: 'disabled', reason: 'not-configured' })]);
    expect((await fillPool(root, ['gamma'])).repos).toEqual([expect.objectContaining({ repo: 'gamma', status: 'disabled', reason: 'depth-0' })]);
  });

  it('skips a repo whose mirror does not exist: filling never clones', async () => {
    await sourceRepo('alpha');
    await scanRepos(root, sources, true);
    await setPoolRepo(root, 'alpha', { depth: '1', maxSize: '1g' });
    expect((await fill('alpha'))).toMatchObject({ status: 'skipped', reason: 'mirror-missing', built: [] });
    expect(await exists(mirrorPath(root, 'alpha'))).toBe(false);
  });

  it('reports busy while another process fills, and works again afterwards', async () => {
    await pooledRepo('alpha');
    const lock = await acquirePoolLock(poolPaths(root, 'alpha'));
    expect(await poolFillRunning(root, 'alpha')).toBe(true);
    expect(await fill('alpha')).toMatchObject({ status: 'busy', reason: 'fill-running', built: [] });
    expect(await ready('alpha')).toEqual([]);
    await lock!.release();
    expect(await poolFillRunning(root, 'alpha')).toBe(false);
    expect((await fill('alpha')).built).toHaveLength(1);
  });

  it('stops at the disk cap without removing what is ready', async () => {
    await pooledRepo('alpha', { depth: 2, maxSize: '1g' });
    const tree = commitTreeStats(mirrorPath(root, 'alpha'), 'main');
    await setPoolRepo(root, 'alpha', { maxSize: String(tree.bytes + 10) });
    const capped = await fill('alpha');
    expect(capped).toMatchObject({ status: 'ok', degraded: 'disk-cap' });
    expect(capped.built).toHaveLength(1);
    expect(await readPoolState(poolPaths(root, 'alpha'))).toMatchObject({ lastFill: { degraded: 'disk-cap', status: 'ok' } });

    // A cap below what is already used builds nothing and removes nothing.
    await setPoolRepo(root, 'alpha', { maxSize: '1' });
    const over = await fill('alpha');
    expect(over).toMatchObject({ degraded: 'disk-cap', built: [], discarded: [] });
    expect(await ready('alpha')).toHaveLength(1);
  });

  it('reports a failure as the result and keeps the entries and the lock in order', async () => {
    const repo = await pooledRepo('alpha');
    await fill('alpha');
    git(['branch', '-m', 'main', 'renamed'], repo);
    const failed = await fill('alpha');
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('fetch');
    expect(await readPoolState(poolPaths(root, 'alpha'))).toMatchObject({ lastFill: { status: 'failed', error: failed.error } });
    expect(await ready('alpha')).toHaveLength(1);
    expect(await exists(poolPaths(root, 'alpha').lock)).toBe(false);
  });

  it('refuses to build where an entry could never be moved into a task: the pool is on another filesystem', async () => {
    await pooledRepo('alpha');
    const stat = vi.spyOn(fs, 'stat');
    stat.mockResolvedValueOnce({ dev: 1 } as never).mockResolvedValueOnce({ dev: 2 } as never);
    const result = await fill('alpha');
    expect(result).toMatchObject({ status: 'failed', built: [], error: expect.stringContaining('different filesystems') });
    expect(await readPoolState(poolPaths(root, 'alpha'))).toMatchObject({ lastFill: { status: 'failed', error: result.error } });
    expect(await ready('alpha')).toEqual([]);
  });

  it('lets go of the lock even when it cannot record its outcome', async () => {
    await pooledRepo('alpha');
    const paths = poolPaths(root, 'alpha');
    await fs.mkdir(paths.state, { recursive: true });
    await expect(fill('alpha')).rejects.toMatchObject({ code: expect.stringMatching(/EISDIR|EEXIST|ENOTEMPTY|EPERM/) });
    expect(await exists(paths.lock)).toBe(false);
  });

  it('refuses to publish an entry that is not clean right after its checkout', async () => {
    await pooledRepo('alpha');
    // A clean filter that disagrees with what was checked out, as some Git
    // filters and line-ending rules do, makes every fresh checkout look modified.
    const repo = path.join(sources, 'alpha');
    await fs.writeFile(path.join(repo, '.gitattributes'), '*.txt filter=drift\n');
    git(['add', '-A'], repo);
    git([...IDENTITY, 'commit', '-q', '-m', 'attributes'], repo);
    git(['--git-dir', mirrorPath(root, 'alpha'), 'config', 'filter.drift.clean', 'tr a-z A-Z']);
    git(['--git-dir', mirrorPath(root, 'alpha'), 'config', 'filter.drift.smudge', 'cat']);

    const result = await fill('alpha');
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/not clean/);
    expect(await ready('alpha')).toEqual([]);
    const listing = await listPool(poolPaths(root, 'alpha'));
    expect(listing.worktrees).toEqual([]);
    expect(listing.trash).toEqual([]);
    expect((await readPoolState(poolPaths(root, 'alpha'))).building).toBeNull();
    expect(git(['--git-dir', mirrorPath(root, 'alpha'), 'worktree', 'list']).stdout).not.toContain('worktrees');
  });

  it('cleans up what crashed processes left behind before it builds', async () => {
    await pooledRepo('alpha');
    const paths = poolPaths(root, 'alpha');
    await fs.mkdir(path.join(paths.worktrees, 'dead0001'), { recursive: true });
    await fs.mkdir(path.join(paths.trash, 'old.terminating-1-2'), { recursive: true });
    await store.writePoolState(paths, { ...store.emptyPoolState(), building: { id: 'dead0001', pid: 2 ** 22 - 1, startedAt: new Date().toISOString() } });
    const result = await fill('alpha');
    expect(result.cleaned.map((item) => `${item.kind} ${item.id}`).sort()).toEqual(['orphan-worktree dead0001', 'trash old.terminating-1-2']);
    expect(result.built).toHaveLength(1);
    expect((await listPool(paths)).worktrees).toEqual([result.built[0].id]);
  });
});

describe('which repos a fill covers', () => {
  it('fills every repo with a depth above 0 when none is named', async () => {
    await pooledRepo('alpha');
    await sourceRepo('beta');
    await sourceRepo('gamma');
    await scanRepos(root, sources, true);
    await fetchRegisteredCache(root, 'beta', requireRepo(await readRegistry(root), 'beta'));
    await setPoolRepo(root, 'beta', { depth: '1', maxSize: '1g' });
    await setPoolRepo(root, 'gamma', { depth: '0' });
    expect(await poolTargets(root, [])).toEqual(['alpha', 'beta']);
    const result = await fillPool(root, [], { settleMs: 0 });
    expect(result.repos.map((item) => [item.repo, item.status, item.built.length])).toEqual([
      ['alpha', 'ok', 1],
      ['beta', 'ok', 1]
    ]);
  });

  it('requires named repos to be registered and names each once', async () => {
    await pooledRepo('alpha');
    await expect(fillPool(root, ['nope'])).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(await poolTargets(root, ['alpha', 'alpha'])).toEqual(['alpha']);
  });
});

describe('the detached worker', () => {
  it('runs on macOS under the background class and elsewhere as it is', () => {
    const typescript = 'file:///repo/src/pool-dispatch.ts';
    const compiled = 'file:///pkg/dist/pool-dispatch.js';
    const packageRoot = '/pkg';
    const tsx = createRequire(import.meta.url).resolve('tsx');
    expect(poolWorkerCommand({ moduleUrl: compiled, packageRoot, platform: 'darwin', taskpolicy: process.execPath })).toEqual({
      command: process.execPath,
      args: ['-b', process.execPath, '/pkg/dist/worker.js', 'pool']
    });
    expect(poolWorkerCommand({ moduleUrl: typescript, platform: 'darwin', taskpolicy: process.execPath })).toEqual({
      command: process.execPath,
      args: ['-b', process.execPath, '--import', tsx, '/repo/src/worker.ts', 'pool']
    });
    // taskpolicy missing, or another platform: the worker is run directly.
    expect(poolWorkerCommand({ moduleUrl: compiled, packageRoot, platform: 'darwin', taskpolicy: path.join(base, 'no-taskpolicy') })).toEqual({
      command: process.execPath,
      args: ['/pkg/dist/worker.js', 'pool']
    });
    expect(poolWorkerCommand({ moduleUrl: typescript, platform: 'linux', taskpolicy: process.execPath })).toEqual({
      command: process.execPath,
      args: ['--import', tsx, '/repo/src/worker.ts', 'pool']
    });
    // Defaults: this very module, on this very machine.
    const real = process.platform === 'darwin' && existsSync('/usr/sbin/taskpolicy');
    expect(poolWorkerCommand().command).toBe(real ? '/usr/sbin/taskpolicy' : process.execPath);
  });

  it('is started once per repo, with the root and the repo, and not while one runs', async () => {
    await pooledRepo('alpha');
    await sourceRepo('beta');
    const spawn = vi.spyOn(shell, 'spawnDetached').mockImplementation(() => undefined);
    const lock = await acquirePoolLock(poolPaths(root, 'beta'));
    expect(await dispatchPoolWorkers(root, ['alpha', 'beta'])).toEqual([
      { repo: 'alpha', status: 'spawned' },
      { repo: 'beta', status: 'running' }
    ]);
    const { command, args } = poolWorkerCommand();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(command, [...args, root, 'alpha'], {
      cwd: poolPaths(root, 'alpha').dir,
      env: { GIT_TERMINAL_PROMPT: '0' }
    });
    await lock!.release();
  });

  it('is started automatically unless CHORA_POOL_AUTOFILL is 0', async () => {
    await pooledRepo('alpha');
    const spawn = vi.spyOn(shell, 'spawnDetached').mockImplementation(() => undefined);
    expect(await kickPoolFill(root, ['alpha'])).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
    vi.stubEnv('CHORA_POOL_AUTOFILL', '1');
    expect(await kickPoolFill(root, ['alpha'])).toEqual([{ repo: 'alpha', status: 'spawned' }]);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('never fails the command that dispatches it', async () => {
    await pooledRepo('alpha');
    vi.stubEnv('CHORA_POOL_AUTOFILL', '1');
    vi.spyOn(shell, 'spawnDetached').mockImplementation(() => {
      throw new Error('cannot start a process');
    });
    expect(await kickPoolFill(root, ['alpha'])).toEqual([]);
    // The explicit dispatch reports the same failure.
    await expect(dispatchPoolWorkers(root, ['alpha'])).rejects.toThrow('cannot start a process');
  });

  it('fills a pool for real from a detached process and leaves its outcome in the state file', async () => {
    await pooledRepo('alpha');
    const paths = poolPaths(root, 'alpha');
    expect(await dispatchPoolWorkers(root, ['alpha'])).toEqual([{ repo: 'alpha', status: 'spawned' }]);
    await vi.waitFor(async () => expect((await readPoolState(paths)).lastFill).not.toBeNull(), { timeout: 60_000, interval: 250 });
    await vi.waitFor(async () => expect(await exists(paths.lock)).toBe(false), { timeout: 10_000, interval: 100 });
    expect(await readPoolState(paths)).toMatchObject({ lastFill: { status: 'ok', built: 1, error: null } });
    expect(await ready('alpha')).toHaveLength(1);
  }, 90_000);

  it('lowers its CPU priority when it can, and works when it cannot', async () => {
    await pooledRepo('alpha');
    const priority = vi.spyOn(os, 'setPriority').mockImplementation(() => undefined);
    expect((await runPoolFillWorker(root, 'alpha'))[0]).toMatchObject({ status: 'ok' });
    expect(priority).toHaveBeenCalledWith(10);

    await setPoolRepo(root, 'alpha', { depth: '2' });
    priority.mockImplementation(() => {
      throw new Error('not permitted');
    });
    expect((await runPoolFillWorker(root, 'alpha'))[0].built).toHaveLength(1);
  }, 30_000);

  it('reports nothing for a repo it cannot fill, instead of failing', async () => {
    expect(await runPoolFillWorker(root, 'unregistered')).toEqual([]);
  });

  it('has a worker entry that fills the repo named on its command line', async () => {
    await pooledRepo('alpha');
    vi.spyOn(os, 'setPriority').mockImplementation(() => undefined);
    await runWorker(['pool', root, 'alpha']);
    expect(await ready('alpha')).toHaveLength(1);
  }, 30_000);
});
