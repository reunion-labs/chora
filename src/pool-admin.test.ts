import { Ajv2020 } from 'ajv/dist/2020.js';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRegisteredCache, mirrorPath } from './cache.js';
import { runCli } from './index.js';
import { initRoot } from './init.js';
import { rootPaths } from './paths.js';
import { backgroundFill, poolStatus, prunePool, setPool } from './pool-admin.js';
import { setPoolRepo } from './pool-config.js';
import { fillPool } from './pool-fill.js';
import * as store from './pool-store.js';
import { acquirePoolLock, claimReady, listPool, poolPaths, readPoolState, writePoolState } from './pool-store.js';
import { readRegistry, requireRepo, scanRepos } from './registry.js';
import * as shell from './shell.js';
import { git } from './shell.js';
import { lockedWorktrees } from './worktree.js';

const schemaDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'docs', 'json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const file of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, file), 'utf8')), file);
}

function expectValid(schema: string, value: unknown): void {
  const validate = ajv.getSchema(schema);
  if (!validate || !validate(value)) {
    throw new Error(`${schema} rejected ${JSON.stringify(value, null, 1)}: ${JSON.stringify(validate?.errors, null, 1)}`);
  }
}

const IDENTITY = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];

let base = '';
let root = '';
let sources = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pool-admin-'));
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

async function sourceRepo(name: string, files = 30): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(repo, { recursive: true });
  for (let index = 0; index < files; index += 1) {
    await fs.writeFile(path.join(repo, `file-${index}.txt`), `${name} ${index}\n`);
  }
  git(['init', '-q', '-b', 'main'], repo);
  git(['add', '-A'], repo);
  git([...IDENTITY, 'commit', '-q', '-m', 'init'], repo);
  return repo;
}

async function advance(repo: string, count: number): Promise<string> {
  for (let index = 0; index < count; index += 1) {
    await fs.appendFile(path.join(repo, `file-${index}.txt`), 'advance\n');
  }
  git(['add', '-A'], repo);
  git([...IDENTITY, 'commit', '-q', '-m', 'advance'], repo);
  return git(['rev-parse', 'HEAD'], repo).stdout.trim();
}

async function pooledRepo(name: string, depth = 1, build = true): Promise<string> {
  const repo = await sourceRepo(name);
  await scanRepos(root, sources, true);
  await fetchRegisteredCache(root, name, requireRepo(await readRegistry(root), name));
  await setPoolRepo(root, name, { depth: String(depth), maxSize: '1g', maxDrift: '50' });
  if (build) {
    await fillPool(root, [name], { settleMs: 0 });
  }
  return repo;
}

function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '0']).pid;
}

async function ready(name: string) {
  return (await listPool(poolPaths(root, name))).ready;
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, () => false);
}

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  let code = 0;
  await runCli(['node', 'chora', '--root', root, '--json', ...args], {
    stdout: (value) => out.push(value),
    stderr: (value) => err.push(value),
    setExitCode: (value) => {
      code = value;
    }
  });
  return { code, data: out.length ? JSON.parse(out.join('\n')).data : null, error: err.length ? JSON.parse(err.join('\n')).error : null };
}

describe('pool status', () => {
  it('has nothing to say before any pool exists', async () => {
    expect(await poolStatus(root, [])).toEqual({ repos: [] });
    const result = await cli('pool', 'status');
    expect(result).toMatchObject({ code: 0, data: { repos: [] } });
    expectValid('pool-status-result.schema.json', result.data);
  });

  it('describes a filled pool: configuration, followed base, entries and use of the disk cap', async () => {
    const repo = await pooledRepo('alpha', 2);
    const head = git(['rev-parse', 'HEAD'], repo).stdout.trim();
    const { repos } = await poolStatus(root, []);
    expect(repos).toHaveLength(1);
    const status = repos[0];
    expect(status).toMatchObject({
      repo: 'alpha',
      registered: true,
      enabled: true,
      config: { repo: 'alpha', depth: 2, baseRef: 'main', maxBytes: 1024 ** 3, maxDriftPercent: 50 },
      followed: { baseRef: 'main', sha: head },
      bytes: { cap: 1024 ** 3 },
      fill: { running: false, pid: null, startedAt: null, last: { status: 'ok', built: 2, error: null } },
      degraded: null,
      cleanup: []
    });
    expect(status.entries.ready).toHaveLength(2);
    expect(status.entries.ready[0]).toMatchObject({ commit: head, baseRef: 'main', advancedAt: null, trackedFiles: 30, behindPaths: 0, claimable: true, problems: [] });
    expect(status.bytes.used).toBe(status.entries.ready[0].bytes * 2);
    expect(status.entries.claimed).toEqual([]);
    expect(status.entries.building).toBeNull();
    expectValid('pool-status-result.schema.json', await poolStatus(root, ['alpha']));
  });

  it('shows how far each entry is from the followed base, and whether it can still be claimed', async () => {
    const repo = await pooledRepo('alpha');
    const paths = poolPaths(root, 'alpha');
    const mirror = mirrorPath(root, 'alpha');
    const state = await readPoolState(paths);
    const near = await advance(repo, 4);
    git(['--git-dir', mirror, 'fetch', '-q', repo, '+main:refs/chora/test']);
    await writePoolState(paths, { ...state, followed: { baseRef: 'main', sha: near, resolvedAt: new Date().toISOString() } });
    expect((await poolStatus(root, ['alpha'])).repos[0].entries.ready[0]).toMatchObject({ behindPaths: 4, claimable: true });

    const far = await advance(repo, 20);
    git(['--git-dir', mirror, 'fetch', '-q', repo, '+main:refs/chora/test']);
    await writePoolState(paths, { ...state, followed: { baseRef: 'main', sha: far, resolvedAt: new Date().toISOString() } });
    expect((await poolStatus(root, ['alpha'])).repos[0].entries.ready[0]).toMatchObject({ behindPaths: null, claimable: false });
  });

  it('flags an entry without its worktree, claims, builds and the fill lock, each by whether its process lives', async () => {
    await pooledRepo('alpha', 2);
    const paths = poolPaths(root, 'alpha');
    const [first, second] = await ready('alpha');
    await fs.rm(first.worktree, { recursive: true });
    const claim = await claimReady(paths, second.id);
    await fs.writeFile(path.join(paths.claimed, `bbbbbbbb.${deadPid()}.${Date.now()}.json`), '{}');
    await writePoolState(paths, { ...(await readPoolState(paths)), building: { id: 'cccccccc', pid: process.pid, startedAt: '2026-10-31T00:00:00.000Z' } });
    const lock = await acquirePoolLock(paths);

    const status = (await poolStatus(root, ['alpha'])).repos[0];
    expect(status.entries.ready).toEqual([expect.objectContaining({ id: first.id, problems: ['worktree-missing'], claimable: false })]);
    const claimed = Object.fromEntries(status.entries.claimed.map((item) => [item.id, item]));
    expect(Object.keys(claimed).sort()).toEqual([second.id, 'bbbbbbbb'].sort());
    expect(claimed[second.id]).toEqual({ id: second.id, pid: process.pid, alive: true, claimedAt: new Date(claim!.claimedAt).toISOString() });
    expect(claimed.bbbbbbbb).toMatchObject({ alive: false });
    expect(status.entries.building).toEqual({ id: 'cccccccc', pid: process.pid, startedAt: '2026-10-31T00:00:00.000Z' });
    expect(status.fill).toMatchObject({ running: true, pid: process.pid, startedAt: expect.any(String) });
    expect(status.cleanup.map((item) => `${item.kind} ${item.id}`)).toEqual(['stale-claim bbbbbbbb', 'orphan-entry ' + first.id]);
    expectValid('pool-status-result.schema.json', { repos: [status] });

    await lock!.release();
    await writePoolState(paths, { ...(await readPoolState(paths)), building: { id: 'cccccccc', pid: deadPid(), startedAt: '2026-10-31T00:00:00.000Z' } });
    const after = (await poolStatus(root, ['alpha'])).repos[0];
    expect(after.entries.building).toBeNull();
    expect(after.fill).toMatchObject({ running: false, pid: null, startedAt: null });
  });

  it('reports a pool over its cap as degraded, and shows nothing for a repo that has none', async () => {
    await pooledRepo('alpha');
    await setPoolRepo(root, 'alpha', { maxSize: '1' });
    await writePoolState(poolPaths(root, 'alpha'), { ...(await readPoolState(poolPaths(root, 'alpha'))), lastFill: null });
    expect((await poolStatus(root, ['alpha'])).repos[0]).toMatchObject({ degraded: 'disk-cap', bytes: { cap: 1 } });

    await sourceRepo('beta');
    await scanRepos(root, sources, true);
    expect((await poolStatus(root, ['beta'])).repos).toEqual([
      expect.objectContaining({ repo: 'beta', registered: true, enabled: false, config: null, followed: null, bytes: { used: 0, cap: null }, degraded: null })
    ]);
  });

  it('lists the pools on disk of repos that are no longer configured or registered, and has no followed base without a mirror', async () => {
    await pooledRepo('alpha');
    await fs.rm(rootPaths(root).poolConfig);
    await fs.rm(rootPaths(root).registry);
    await fs.rm(mirrorPath(root, 'alpha'), { recursive: true });
    const { repos } = await poolStatus(root, []);
    expect(repos.map((item) => [item.repo, item.registered, item.enabled, item.config, item.followed])).toEqual([['alpha', false, false, null, null]]);
    expect(repos[0].entries.ready[0]).toMatchObject({ behindPaths: null, claimable: false });
  });

  it('rejects a repo name that is not a plain name', async () => {
    await expect(poolStatus(root, ['../etc'])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('pool prune', () => {
  it('lists leftovers and unusable entries without touching them, and removes them with --execute', async () => {
    await pooledRepo('alpha', 2);
    const paths = poolPaths(root, 'alpha');
    const [kept, doomed] = await ready('alpha');
    await fs.rm(doomed.worktree, { recursive: true });
    await fs.mkdir(path.join(paths.worktrees, 'dddddddd'), { recursive: true });
    await fs.mkdir(path.join(paths.trash, 'old.terminating-1-2'), { recursive: true });

    const preview = await prunePool(root, [], {});
    expect(preview).toMatchObject({ dryRun: true, all: false, totals: { removed: 3, bytes: doomed.meta.bytes } });
    expect(preview.repos[0].removed.map((item) => `${item.kind} ${item.id}`).sort()).toEqual(
      [`orphan-entry ${doomed.id}`, 'orphan-worktree dddddddd', 'trash old.terminating-1-2'].sort()
    );
    expect(preview.repos[0].kept).toEqual([kept.id]);
    expect(await exists(path.join(paths.worktrees, 'dddddddd'))).toBe(true);
    expectValid('pool-prune-result.schema.json', preview);

    const executed = await prunePool(root, ['alpha'], { execute: true, reclaimSync: true });
    expect(executed.dryRun).toBe(false);
    expect(await listPool(paths)).toMatchObject({ trash: [], worktrees: [kept.id], ready: [expect.objectContaining({ id: kept.id })] });
    expectValid('pool-prune-result.schema.json', executed);
  });

  it('lists the lock a dead claimer left on a task checkout, and unlocks it with --execute while the checkout stays', async () => {
    await pooledRepo('alpha');
    const paths = poolPaths(root, 'alpha');
    const mirror = mirrorPath(root, 'alpha');
    const [entry] = await ready('alpha');
    // A claim of a process that is gone: it moved the entry into a task directory and was killed before the unlock.
    const claim = (await claimReady(paths, entry.id))!;
    const dead = { id: entry.id, pid: deadPid(), claimedAt: claim.claimedAt };
    await fs.rename(claim.claimPath, path.join(paths.claimed, `${dead.id}.${dead.pid}.${dead.claimedAt}.json`));
    const checkout = path.join(base, 'tasks', 'task-one', 'repos', 'alpha');
    await fs.mkdir(path.dirname(checkout), { recursive: true });
    git(['--git-dir', mirror, 'worktree', 'lock', '--reason', store.poolLockReason('alpha', dead), claim.worktree]);
    git(['--git-dir', mirror, 'worktree', 'move', '-f', '-f', claim.worktree, checkout]);

    const status = (await poolStatus(root, ['alpha'])).repos[0];
    expect(status.cleanup.map((item) => `${item.kind} ${item.id}`)).toEqual([`stale-lock ${entry.id}`, `stale-claim ${entry.id}`]);
    expect(status.cleanup[0]).toEqual({ kind: 'stale-lock', id: entry.id, path: await fs.realpath(checkout), reason: 'claimer-gone' });
    expectValid('pool-status-result.schema.json', { repos: [status] });

    const preview = await prunePool(root, ['alpha'], {});
    expect(preview.repos[0].removed.map((item) => `${item.kind} ${item.id}`)).toEqual([`stale-lock ${entry.id}`, `stale-claim ${entry.id}`]);
    expect(preview.totals).toEqual({ removed: 2, bytes: 0 });
    expectValid('pool-prune-result.schema.json', preview);
    expect(lockedWorktrees(mirror)).toHaveLength(1);

    const executed = await prunePool(root, ['alpha'], { execute: true, reclaimSync: true });
    expectValid('pool-prune-result.schema.json', executed);
    expect(lockedWorktrees(mirror)).toEqual([]);
    expect(await exists(checkout)).toBe(true);
    expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout).toContain(`worktree ${await fs.realpath(checkout)}`);
    expect((await listPool(paths)).claimed).toEqual([]);
  });

  it('removes the ready entries of a pool that is off, and of a healthy one only with --all', async () => {
    await pooledRepo('alpha', 2);
    const [first, second] = await ready('alpha');
    const kept = await prunePool(root, [], { execute: true, reclaimSync: true });
    expect(kept.repos[0].removed).toEqual([]);
    expect((await ready('alpha')).length).toBe(2);

    const preview = await prunePool(root, [], { all: true });
    expect(preview.repos[0].removed.map((item) => [item.kind, item.id, item.reason]).sort()).toEqual(
      [['entry', first.id, 'all'], ['entry', second.id, 'all']].sort()
    );
    expect(preview.repos[0].kept).toEqual([]);
    expect(preview.totals.bytes).toBe(first.meta.bytes + second.meta.bytes);
    expect((await ready('alpha')).length).toBe(2);

    await setPoolRepo(root, 'alpha', { depth: '0' });
    const off = await prunePool(root, [], { execute: true, reclaimSync: true });
    expect(off.repos[0].removed.map((item) => item.reason)).toEqual(['pool-disabled', 'pool-disabled']);
    expect(await ready('alpha')).toEqual([]);
    expect((await listPool(poolPaths(root, 'alpha'))).worktrees).toEqual([]);
    expect(git(['--git-dir', mirrorPath(root, 'alpha'), 'worktree', 'list']).stdout.split('\n').filter((line) => line.includes('/pool/'))).toEqual([]);
  });

  it('leaves an entry to the start that claimed it meanwhile, and can leave the deleting to the background', async () => {
    await pooledRepo('alpha');
    const [entry] = await ready('alpha');
    vi.spyOn(store, 'claimReady').mockResolvedValueOnce(null);
    const skipped = await prunePool(root, [], { all: true, execute: true });
    expect(skipped.repos[0].removed).toEqual([expect.objectContaining({ kind: 'entry', id: entry.id })]);
    expect(await ready('alpha')).toHaveLength(1);

    await prunePool(root, [], { all: true, execute: true });
    expect(await ready('alpha')).toEqual([]);
    await vi.waitFor(async () => expect((await listPool(poolPaths(root, 'alpha'))).trash).toEqual([]), { timeout: 10_000 });
  });
});

describe('pool set', () => {
  it('configures a registered repo and starts a worker only when there is something to fill', async () => {
    await sourceRepo('alpha');
    await scanRepos(root, sources, true);
    const spawn = vi.spyOn(shell, 'spawnDetached').mockImplementation(() => undefined);
    vi.stubEnv('CHORA_POOL_AUTOFILL', '1');

    const first = await setPool(root, 'alpha', { depth: '2', maxSize: '10g' }, { fill: true });
    expect(first).toEqual({
      repo: 'alpha',
      configPath: rootPaths(root).poolConfig,
      pool: { repo: 'alpha', depth: 2, baseRef: 'main', maxBytes: 10 * 1024 ** 3, maxDriftPercent: 10 },
      fillDispatched: true
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect((await setPool(root, 'alpha', { depth: '1' }, { fill: false })).fillDispatched).toBe(false);
    expect((await setPool(root, 'alpha', { depth: '0' }, { fill: true })).fillDispatched).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);

    // Automatic dispatch off: nothing starts.
    vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
    expect((await setPool(root, 'alpha', { depth: '1' }, { fill: true })).fillDispatched).toBe(false);
    // A worker that already runs is not started twice.
    vi.stubEnv('CHORA_POOL_AUTOFILL', '1');
    const lock = await acquirePoolLock(poolPaths(root, 'alpha'));
    expect((await setPool(root, 'alpha', { depth: '1' }, { fill: true })).fillDispatched).toBe(false);
    await lock!.release();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('refuses an unregistered repo and invalid values', async () => {
    await expect(setPool(root, 'nope', { depth: '0' }, { fill: false })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await sourceRepo('alpha');
    await scanRepos(root, sources, true);
    await expect(setPool(root, 'alpha', { depth: '1' }, { fill: false })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('pool fill --background', () => {
  it('starts a worker for each repo with a pool, and says why it did not for the others', async () => {
    await pooledRepo('alpha');
    await pooledRepo('beta');
    await sourceRepo('gamma');
    await sourceRepo('delta');
    await scanRepos(root, sources, true);
    await setPoolRepo(root, 'gamma', { depth: '0' });
    const spawn = vi.spyOn(shell, 'spawnDetached').mockImplementation(() => undefined);
    const lock = await acquirePoolLock(poolPaths(root, 'beta'));

    const result = await backgroundFill(root, ['alpha', 'beta', 'gamma', 'delta']);
    expect(result.repos.map((item) => [item.repo, item.status, item.reason])).toEqual([
      ['alpha', 'spawned', null],
      ['beta', 'running', null],
      ['gamma', 'disabled', 'depth-0'],
      ['delta', 'disabled', 'not-configured']
    ]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expectValid('pool-fill-result.schema.json', result);
    await lock!.release();
    // Without names: every repo with a pool.
    expect((await backgroundFill(root, [])).repos.map((item) => item.repo)).toEqual(['alpha', 'beta']);
  });
});

describe('the pool commands', () => {
  it('configure, fill, show and prune a pool with JSON that matches the schemas', async () => {
    await sourceRepo('alpha');
    await scanRepos(root, sources, true);
    await fetchRegisteredCache(root, 'alpha', requireRepo(await readRegistry(root), 'alpha'));

    const set = await cli('pool', 'set', 'alpha', '--depth', '1', '--max-size', '1g', '--max-drift', '50', '--base-ref', 'main', '--no-fill');
    expect(set).toMatchObject({ code: 0, data: { repo: 'alpha', pool: { depth: 1, maxBytes: 1024 ** 3, maxDriftPercent: 50, baseRef: 'main' }, fillDispatched: false } });
    expectValid('pool-set-result.schema.json', set.data);

    const filled = await cli('pool', 'fill', 'alpha');
    expect(filled).toMatchObject({ code: 0, data: { repos: [{ repo: 'alpha', status: 'ok', built: [expect.anything()] }] } });
    expectValid('pool-fill-result.schema.json', filled.data);

    // A real worker would outlive the test: its root is deleted a moment after it starts, which leaves a `node --import tsx` process waiting for ever.
    const spawn = vi.spyOn(shell, 'spawnDetached').mockImplementation(() => undefined);
    const background = await cli('pool', 'fill', '--background');
    expect(background.code).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    expectValid('pool-fill-result.schema.json', background.data);

    const status = await cli('pool', 'status', 'alpha');
    expect(status.data.repos[0]).toMatchObject({ repo: 'alpha', enabled: true });
    expectValid('pool-status-result.schema.json', status.data);

    const preview = await cli('pool', 'prune', '--all');
    expect(preview.data).toMatchObject({ dryRun: true, all: true, totals: { removed: 1 } });
    const executed = await cli('pool', 'prune', 'alpha', '--all', '--execute', '--reclaim-sync');
    expect(executed.data).toMatchObject({ dryRun: false, totals: { removed: 1 } });
    expectValid('pool-prune-result.schema.json', executed.data);
    expect(await ready('alpha')).toEqual([]);
  }, 60_000);

  it('report mistakes as errors with the usual codes and exit codes', async () => {
    expect(await cli('pool', 'set', 'nope', '--depth', '0')).toMatchObject({ code: 3, error: { code: 'CONFIG_ERROR' } });
    await sourceRepo('alpha');
    await scanRepos(root, sources, true);
    expect(await cli('pool', 'set', 'alpha', '--depth', '1')).toMatchObject({ code: 1, error: { code: 'VALIDATION_ERROR' } });
    expect(await cli('pool', 'set', 'alpha')).toMatchObject({ code: 1, error: { code: 'VALIDATION_ERROR' } });
    expect(await cli('pool', 'status', '../x')).toMatchObject({ code: 1, error: { code: 'VALIDATION_ERROR' } });
    expect(await cli('pool', 'fill', 'nope')).toMatchObject({ code: 3, error: { code: 'CONFIG_ERROR' } });
    await fs.writeFile(rootPaths(root).poolConfig, 'schema_version: 2\n');
    expect(await cli('pool', 'status')).toMatchObject({ code: 3, error: { code: 'CONFIG_ERROR' } });
  });
});
