import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRegisteredCache, mirrorPath } from './cache.js';
import { initRoot } from './init.js';
import { claimPoolEntry, type PoolClaimReport } from './pool-claim.js';
import { setPoolRepo } from './pool-config.js';
import { fillPool } from './pool-fill.js';
import { acquirePoolLock, listPool, poolLockReason, poolPaths, readPoolState } from './pool-store.js';
import { prunePool } from './pool-admin.js';
import { readRegistry, requireRepo, scanRepos } from './registry.js';
import { git, run } from './shell.js';
import { addReposToTask, endTask, startTask } from './task.js';
import { lockedWorktrees } from './worktree.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsx = createRequire(import.meta.url).resolve('tsx');
const IDENTITY = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
const REAL_GIT = run('sh', ['-c', 'command -v git']).stdout.trim();

let base = '';
let root = '';
let sources = '';
let source = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pool-race-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  await fs.writeFile(path.join(base, 'user.gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(base, 'user.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  source = path.join(sources, 'alpha');
  await fs.mkdir(source, { recursive: true });
  for (let index = 0; index < 30; index += 1) {
    await fs.writeFile(path.join(source, `file-${index}.txt`), `alpha ${index}\n`);
  }
  git(['init', '-q', '-b', 'main'], source);
  git(['add', '-A'], source);
  git([...IDENTITY, 'commit', '-q', '-m', 'init'], source);
  await scanRepos(root, sources, true);
  await fetchRegisteredCache(root, 'alpha', requireRepo(await readRegistry(root), 'alpha'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

async function pool(depth: number): Promise<string> {
  await setPoolRepo(root, 'alpha', { depth: String(depth), maxSize: '1g', maxDrift: '50' });
  await fillPool(root, ['alpha'], { settleMs: 0 });
  return git(['rev-parse', 'HEAD'], source).stdout.trim();
}

function claimOptions(sha: string, index: number) {
  return {
    root,
    repoName: 'alpha',
    mirror: mirrorPath(root, 'alpha'),
    repoPath: path.join(base, 'tasks', `task-${index}`, 'repos', 'alpha'),
    taskBranch: `task/race/alpha/${index}`,
    sha,
    origin: source,
    resetBranch: true,
    checkoutWorkers: 2
  };
}

async function claimInProcess(sha: string, index: number): Promise<PoolClaimReport | null> {
  await fs.mkdir(path.dirname(claimOptions(sha, index).repoPath), { recursive: true });
  return claimPoolEntry(claimOptions(sha, index));
}

async function expectHealthyCheckout(repoPath: string, sha: string): Promise<void> {
  expect(git(['rev-parse', 'HEAD'], repoPath).stdout.trim()).toBe(sha);
  expect(git(['status', '--porcelain', '--ignored'], repoPath).stdout).toBe('');
  expect(git(['rev-parse', '--git-common-dir'], repoPath).stdout.trim()).toContain('alpha.git');
}

// Runs a module script in its own process under tsx; resolves with its exit.
function node(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv = {}
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', tsx, '--input-type=module', '-e', script, '--', ...args], { cwd: repoRoot, env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  return new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })));
}

const src = (file: string) => pathToFileURL(path.join(repoRoot, 'src', file)).href;

describe('two processes never get the same entry', () => {
  it('in one process: six claims race for three entries and each entry has one owner', async () => {
    const sha = await pool(3);
    const reports = await Promise.all([1, 2, 3, 4, 5, 6].map((index) => claimInProcess(sha, index)));

    const claimed = reports.filter((report) => report?.outcome === 'claimed') as Array<Extract<PoolClaimReport, { outcome: 'claimed' }>>;
    expect(claimed).toHaveLength(3);
    expect(new Set(claimed.map((report) => report.entry)).size).toBe(3);
    for (const report of reports.filter((candidate) => candidate?.outcome === 'fallback')) {
      expect(['lost-race', 'no-ready-entry']).toContain((report as { reason: string }).reason);
    }
    for (const [index, report] of reports.entries()) {
      if (report?.outcome === 'claimed') {
        await expectHealthyCheckout(claimOptions(sha, index + 1).repoPath, sha);
      }
    }
    const listing = await listPool(poolPaths(root, 'alpha'));
    expect(listing).toMatchObject({ ready: [], claimed: [], worktrees: [] });
    const registered = git(['--git-dir', mirrorPath(root, 'alpha'), 'worktree', 'list', '--porcelain']).stdout;
    expect(registered.split('\n').filter((line) => line.startsWith('worktree ') && line.includes('/tasks/'))).toHaveLength(3);
    expect(registered).not.toContain('prunable');
  }, 60_000);

  it('across processes: four start together for two entries and two of them win', async () => {
    const sha = await pool(2);
    const script = `
      import fs from 'node:fs';
      const [moduleUrl, root, mirror, repoPath, sha, origin, readyFile, goFile] = process.argv.slice(1);
      const { claimPoolEntry } = await import(moduleUrl);
      fs.mkdirSync(repoPath.replace(/\\/repos\\/alpha$/, ''), { recursive: true });
      fs.writeFileSync(readyFile, '');
      while (!fs.existsSync(goFile)) await new Promise((resolve) => setTimeout(resolve, 2));
      const report = await claimPoolEntry({ root, repoName: 'alpha', mirror, repoPath, taskBranch: 'task/proc/alpha/' + process.pid, sha, origin, resetBranch: true, checkoutWorkers: 2 });
      process.stdout.write(JSON.stringify(report));
    `;
    const goFile = path.join(base, 'go');
    for (const index of [1, 2, 3, 4]) {
      await fs.mkdir(path.dirname(claimOptions(sha, index).repoPath), { recursive: true });
    }
    const runs = [1, 2, 3, 4].map((index) =>
      node(script, [src('pool-claim.ts'), root, mirrorPath(root, 'alpha'), claimOptions(sha, index).repoPath, sha, source, path.join(base, `ready-${index}`), goFile])
    );
    await vi.waitFor(async () => expect((await fs.readdir(base)).filter((name) => name.startsWith('ready-'))).toHaveLength(4), { timeout: 60_000, interval: 20 });
    await fs.writeFile(goFile, '');
    const results = await Promise.all(runs);

    for (const result of results) {
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
    }
    const reports = results.map((result) => JSON.parse(result.stdout) as PoolClaimReport);
    const claimed = reports.filter((report): report is Extract<PoolClaimReport, { outcome: 'claimed' }> => report.outcome === 'claimed');
    expect(claimed).toHaveLength(2);
    expect(new Set(claimed.map((report) => report.entry)).size).toBe(2);
    const winners = results.map((result, index) => [JSON.parse(result.stdout) as PoolClaimReport, index + 1] as const).filter(([report]) => report.outcome === 'claimed');
    for (const [, index] of winners) {
      await expectHealthyCheckout(claimOptions(sha, index).repoPath, sha);
    }
    expect(await listPool(poolPaths(root, 'alpha'))).toMatchObject({ ready: [], claimed: [], worktrees: [] });
  }, 120_000);

  it('claims racing a prune of the whole pool: every entry ends up with one owner, a task or the trash', async () => {
    const sha = await pool(2);
    const [pruned, ...claims] = await Promise.all([
      prunePool(root, ['alpha'], { all: true, execute: true, reclaimSync: true }),
      claimInProcess(sha, 1),
      claimInProcess(sha, 2)
    ]);
    expect(pruned.dryRun).toBe(false);
    const claimed = (claims as PoolClaimReport[]).filter((report) => report.outcome === 'claimed');
    for (const [index, report] of (claims as PoolClaimReport[]).entries()) {
      if (report.outcome === 'claimed') {
        await expectHealthyCheckout(claimOptions(sha, index + 1).repoPath, sha);
      }
    }
    expect(claimed.length).toBeLessThanOrEqual(2);
    expect(await listPool(poolPaths(root, 'alpha'))).toMatchObject({ ready: [], claimed: [], worktrees: [] });
    // Each worktree that the mirror still lists belongs to a task.
    const listed = git(['--git-dir', mirrorPath(root, 'alpha'), 'worktree', 'list', '--porcelain']).stdout;
    expect(listed.split('\n').filter((line) => line.startsWith('worktree ') && line.includes('/pool/'))).toEqual([]);
    expect(listed.split('\n').filter((line) => line.startsWith('worktree ') && line.includes('/tasks/'))).toHaveLength(claimed.length);
  }, 60_000);

  it('two fills of one repo: one runs, the other reports busy', async () => {
    await setPoolRepo(root, 'alpha', { depth: '1', maxSize: '1g' });
    const results = await Promise.all([fillPool(root, ['alpha'], { settleMs: 0 }), fillPool(root, ['alpha'], { settleMs: 0 })]);
    expect(results.map((result) => result.repos[0].status).sort()).toEqual(['busy', 'ok']);
    expect((await listPool(poolPaths(root, 'alpha'))).ready).toHaveLength(1);
  });
});

describe('a process that dies in the middle', () => {
  it('after claiming: the entry is not lost, the next fill discards it and builds a new one', async () => {
    const sha = await pool(1);
    const [entry] = (await listPool(poolPaths(root, 'alpha'))).ready;
    const script = `
      const [moduleUrl, root, id] = process.argv.slice(1);
      const store = await import(moduleUrl);
      await store.claimReady(store.poolPaths(root, 'alpha'), id);
      process.kill(process.pid, 'SIGKILL');
    `;
    const killed = await node(script, [src('pool-store.ts'), root, entry.id]);
    expect(killed.signal).toBe('SIGKILL');

    // Nothing can claim it, and a start does not wait for it.
    const listing = await listPool(poolPaths(root, 'alpha'));
    expect(listing.ready).toEqual([]);
    expect(listing.claimed).toEqual([expect.objectContaining({ id: entry.id, pid: expect.any(Number) })]);
    await fs.mkdir(path.join(base, 'tasks'), { recursive: true });
    expect(await claimInProcess(sha, 1)).toMatchObject({ outcome: 'fallback', reason: 'no-ready-entry', detail: { claimed: 1 } });

    const result = (await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0];
    expect(result.cleaned).toEqual([{ kind: 'stale-claim', id: entry.id }]);
    expect(result.built).toHaveLength(1);
    const after = await listPool(poolPaths(root, 'alpha'));
    expect(after.claimed).toEqual([]);
    expect(after.ready.map((candidate) => candidate.id)).toEqual([result.built[0].id]);
    expect(after.worktrees).toEqual([result.built[0].id]);
  }, 60_000);

  it('while filling: the lock, the unfinished build and its tree are taken over', async () => {
    await setPoolRepo(root, 'alpha', { depth: '1', maxSize: '1g' });
    const script = `
      const [storeUrl, worktreeUrl, root, mirror, origin, sha] = process.argv.slice(1);
      const store = await import(storeUrl);
      const worktree = await import(worktreeUrl);
      const paths = store.poolPaths(root, 'alpha');
      const lock = await store.acquirePoolLock(paths);
      if (!lock) throw new Error('lock busy');
      const id = store.newEntryId();
      await store.writePoolState(paths, { ...store.emptyPoolState(), building: { id, pid: process.pid, startedAt: new Date().toISOString() } });
      worktree.addPoolWorktree({ mirror, repoName: 'alpha', worktreePath: paths.worktrees + '/' + id, sha, origin, checkoutWorkers: 2 });
      process.kill(process.pid, 'SIGKILL');
    `;
    const head = git(['rev-parse', 'HEAD'], source).stdout.trim();
    const paths = poolPaths(root, 'alpha');
    await fs.mkdir(paths.worktrees, { recursive: true });
    const killed = await node(script, [src('pool-store.ts'), src('worktree.ts'), root, mirrorPath(root, 'alpha'), source, head]);
    expect(killed.signal).toBe('SIGKILL');
    expect(await fs.readdir(paths.worktrees)).toHaveLength(1);
    expect((await readPoolState(paths)).building).not.toBeNull();
    await fs.access(paths.lock);

    const result = (await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0];
    expect(result.status).toBe('ok');
    expect(result.cleaned.map((item) => item.kind)).toEqual(['orphan-worktree']);
    expect(result.built).toHaveLength(1);
    expect((await listPool(paths)).worktrees).toEqual([result.built[0].id]);
    expect((await readPoolState(paths)).building).toBeNull();
    // The dead process's worktree is unregistered as well as deleted.
    expect(git(['--git-dir', mirrorPath(root, 'alpha'), 'worktree', 'list']).stdout.split('\n').filter((line) => line.includes('/pool/'))).toHaveLength(1);
  }, 60_000);

  it('a start does not wait for a fill that is running, and the pool is repaired afterwards', async () => {
    await setPoolRepo(root, 'alpha', { depth: '1', maxSize: '1g' });
    await fillPool(root, ['alpha'], { settleMs: 0 });
    // This process holds the fill lock and never lets go while the start runs.
    const lock = await acquirePoolLock(poolPaths(root, 'alpha'));
    const started = await startTask(root, 'survivor', ['alpha'], {}, { refreshLocal: false });
    expect(started.worktreePool).toEqual([expect.objectContaining({ outcome: 'claimed' })]);
    expect((await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0]).toMatchObject({ status: 'busy' });
    await lock!.release();

    const result = (await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0];
    expect(result.built).toHaveLength(1);
    expect(git(['--git-dir', mirrorPath(root, 'alpha'), 'worktree', 'list']).stdout.split('\n').filter((line) => /\/(tasks|pool)\//.test(line))).toHaveLength(2);
  }, 60_000);
});

// A `git` that kills the process which ran it (its parent) when its arguments
// contain the step: the kill lands exactly there, as a SIGKILL would. Returns the
// PATH to run that process with.
async function pathKillingAt(step: string): Promise<string> {
  const bin = path.join(base, `kill-at-${step.replace(/\W+/g, '-')}`);
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" ${step} "*) kill -9 $PPID; exit 1;; esac\nexec '${REAL_GIT}' "$@"\n`);
  await fs.chmod(path.join(bin, 'git'), 0o755);
  return `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, () => false);
}

describe('a claim killed while it moves the entry', () => {
  // A start in its own process that is killed when git is asked to unlock the moved
  // worktree: the entry is a task's checkout by then, still locked.
  async function startKilledAfterTheMove() {
    const sha = await pool(1);
    const script = `
      const [moduleUrl, root] = process.argv.slice(1);
      const { startTask } = await import(moduleUrl);
      await startTask(root, 'killed', ['alpha'], {}, { refreshLocal: false });
    `;
    const killed = await node(script, [src('task.ts'), root], { PATH: await pathKillingAt('worktree unlock') });
    expect(killed.signal).toBe('SIGKILL');
    const [name] = await fs.readdir(path.join(root, 'tasks'));
    const taskRoot = path.join(root, 'tasks', name);
    return { sha, taskRoot, checkout: path.join(taskRoot, 'repos', 'alpha'), mirror: mirrorPath(root, 'alpha') };
  }

  it('before the move: the entry is locked in the pool, and the next fill unlocks, discards and replaces it', async () => {
    const sha = await pool(1);
    const options = claimOptions(sha, 1);
    await fs.mkdir(path.dirname(options.repoPath), { recursive: true });
    const script = `
      const [moduleUrl, root, mirror, repoPath, sha, origin] = process.argv.slice(1);
      const { claimPoolEntry } = await import(moduleUrl);
      await claimPoolEntry({ root, repoName: 'alpha', mirror, repoPath, taskBranch: 'task/killed/alpha/1', sha, origin, resetBranch: true, checkoutWorkers: 2 });
    `;
    const killed = await node(script, [src('pool-claim.ts'), root, options.mirror, options.repoPath, sha, source], { PATH: await pathKillingAt('worktree move') });
    expect(killed.signal).toBe('SIGKILL');

    const paths = poolPaths(root, 'alpha');
    const [claim] = (await listPool(paths)).claimed;
    expect(claim).toBeDefined();
    // The lock names the dead claimer, and the tree is still in the pool.
    expect(lockedWorktrees(options.mirror)).toEqual([{ path: await fs.realpath(claim.worktree), reason: poolLockReason('alpha', claim) }]);
    expect(await exists(options.repoPath)).toBe(false);

    // A preview changes nothing; the fill removes the lock before it discards the tree, which would otherwise stay registered.
    const preview = (await prunePool(root, ['alpha'], {})).repos[0];
    expect(preview.removed.map((item) => `${item.kind} ${item.id}`)).toEqual([`stale-lock ${claim.id}`, `stale-claim ${claim.id}`]);
    expect(lockedWorktrees(options.mirror)).toHaveLength(1);
    const filled = (await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0];
    expect(filled.cleaned).toEqual([{ kind: 'stale-lock', id: claim.id }, { kind: 'stale-claim', id: claim.id }]);
    expect(filled.built).toHaveLength(1);
    expect(lockedWorktrees(options.mirror)).toEqual([]);
    expect(await fs.readdir(path.join(options.mirror, 'worktrees'))).toEqual([filled.built[0].id]);
    expect((await listPool(paths)).ready.map((entry) => entry.id)).toEqual([filled.built[0].id]);
  }, 60_000);

  it('after the move: the checkout belongs to the task, and the sweep only unlocks it', async () => {
    const { sha, checkout, mirror } = await startKilledAfterTheMove();
    const paths = poolPaths(root, 'alpha');
    const [claim] = (await listPool(paths)).claimed;
    expect(lockedWorktrees(mirror)).toEqual([{ path: await fs.realpath(checkout), reason: poolLockReason('alpha', claim) }]);
    // The claimer never got to the task branch.
    expect(git(['branch', '--show-current'], checkout).stdout.trim()).toBe('');

    const filled = (await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0];
    expect(filled.cleaned).toEqual([{ kind: 'stale-lock', id: claim.id }, { kind: 'stale-claim', id: claim.id }]);
    expect(lockedWorktrees(mirror)).toEqual([]);
    await expectHealthyCheckout(checkout, sha);
    expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout).toContain(`worktree ${await fs.realpath(checkout)}`);
    expect((await listPool(paths)).claimed).toEqual([]);
  }, 60_000);

  it('after the move: starting the task again unlocks the checkout, quarantines it and creates a good one', async () => {
    const { taskRoot, checkout, mirror } = await startKilledAfterTheMove();

    const resumed = await startTask(root, 'killed', ['alpha'], {}, { refreshLocal: false });
    expect(resumed).toMatchObject({ resumed: true, mainOperation: 'succeeded' });
    // The killed claim took the only entry, so this checkout is a normal one.
    expect(resumed.worktreePool).toEqual([expect.objectContaining({ outcome: 'fallback', reason: 'no-ready-entry' })]);
    expect(git(['branch', '--show-current'], checkout).stdout.trim()).toMatch(/^task\/killed\/alpha\//);
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toHaveLength(1);
    expect(lockedWorktrees(mirror)).toEqual([]);
    // Both the quarantined and the new checkout are registered; nothing else is.
    expect(await fs.readdir(path.join(mirror, 'worktrees'))).toHaveLength(2);
  }, 60_000);

  it('after the move: add-repo, killed the same way, finishes the repo when it is run again', async () => {
    await pool(1);
    const created = await startTask(root, 'grow', [], { goal: 'Start without repos' }, { noRepos: true });
    const taskRoot = created.taskRoot as string;
    const checkout = path.join(taskRoot, 'repos', 'alpha');
    const mirror = mirrorPath(root, 'alpha');
    const script = `
      const [moduleUrl, root, taskRoot] = process.argv.slice(1);
      const { addReposToTask } = await import(moduleUrl);
      await addReposToTask(root, taskRoot, ['alpha'], {}, { refreshLocal: false });
    `;
    const killed = await node(script, [src('task.ts'), root, taskRoot], { PATH: await pathKillingAt('worktree unlock') });
    expect(killed.signal).toBe('SIGKILL');
    const [claim] = (await listPool(poolPaths(root, 'alpha'))).claimed;
    expect(lockedWorktrees(mirror)).toEqual([{ path: await fs.realpath(checkout), reason: poolLockReason('alpha', claim) }]);

    // The manifest already names the repo and has no base for it, so adding it again resumes it.
    const resumed = await addReposToTask(root, taskRoot, ['alpha'], {}, { refreshLocal: false });
    expect(resumed).toMatchObject({ addedRepos: ['alpha'], alreadyPresentRepos: [], mainOperation: 'succeeded' });
    expect(resumed.worktreePool).toEqual([expect.objectContaining({ outcome: 'fallback', reason: 'no-ready-entry' })]);
    expect(git(['branch', '--show-current'], checkout).stdout.trim()).toMatch(/^task\/grow\/alpha\//);
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toHaveLength(1);
    expect(lockedWorktrees(mirror)).toEqual([]);
  }, 60_000);

  it('after the move: ending the task leaves no locked registration of its checkout in the mirror', async () => {
    const { taskRoot, mirror } = await startKilledAfterTheMove();
    expect(await fs.readdir(path.join(mirror, 'worktrees'))).toHaveLength(1);

    // No base was recorded for the checkout yet, so its commit counts as unpushed.
    await endTask(root, taskRoot, true, { reclaim: 'sync', archiveUnpushed: true });
    expect(await exists(taskRoot)).toBe(false);
    expect(lockedWorktrees(mirror)).toEqual([]);
    // Git removes the directory with its last registration.
    expect(await fs.readdir(path.join(mirror, 'worktrees')).catch(() => [])).toEqual([]);
  }, 60_000);
});
