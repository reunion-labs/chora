import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRegisteredCache, mirrorPath } from './cache.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { prunePool } from './pool-admin.js';
import { claimPoolEntry } from './pool-claim.js';
import { setPoolRepo } from './pool-config.js';
import { fillPool } from './pool-fill.js';
import { listPool, poolPaths } from './pool-store.js';
import { readRegistry, requireRepo, scanRepos } from './registry.js';
import { git, run } from './shell.js';
import { doctorTask, endTask, startTask } from './task.js';
import { lockedWorktrees } from './worktree.js';

// The steps of a claim and of a fill that pool-concurrency.test.ts does not kill:
// after the move has been unlocked, and a fill that advances an entry in place.
// Also the layout real repos have, a remote path of several segments.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsx = createRequire(import.meta.url).resolve('tsx');
const IDENTITY = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
const REAL_GIT = run('sh', ['-c', 'command -v git']).stdout.trim();

let base = '';
let root = '';
let sources = '';
let source = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pool-steps-'));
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
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

// Registers the source, builds its mirror and a pool of `depth` entries.
async function pool(depth: number): Promise<string> {
  await scanRepos(root, sources, true);
  await fetchRegisteredCache(root, 'alpha', requireRepo(await readRegistry(root), 'alpha'));
  await setPoolRepo(root, 'alpha', { depth: String(depth), maxSize: '1g', maxDrift: '50' });
  await fillPool(root, ['alpha'], { settleMs: 0 });
  return git(['rev-parse', 'HEAD'], source).stdout.trim();
}

// Runs a module script in its own process under tsx; resolves with its exit.
function node(script: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', tsx, '--input-type=module', '-e', script, '--', ...args], { cwd: repoRoot, env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  return new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })));
}

const src = (file: string) => pathToFileURL(path.join(repoRoot, 'src', file)).href;

// A `git` that kills the process which ran it (its parent) when its arguments
// contain the step, as a SIGKILL would. Returns the PATH to run that process with.
async function pathKillingAt(step: string): Promise<string> {
  const bin = path.join(base, `kill-at-${step.replace(/\W+/g, '-')}`);
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" ${step} "*) kill -9 $PPID; exit 1;; esac\nexec '${REAL_GIT}' "$@"\n`);
  await fs.chmod(path.join(bin, 'git'), 0o755);
  return `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
}

const START_SCRIPT = `
  const [moduleUrl, root] = process.argv.slice(1);
  const { startTask } = await import(moduleUrl);
  await startTask(root, 'killed', ['alpha'], {}, { refreshLocal: false });
`;

async function taskOf(): Promise<{ taskRoot: string; checkout: string }> {
  const [name] = await fs.readdir(path.join(root, 'tasks'));
  const taskRoot = path.join(root, 'tasks', name);
  return { taskRoot, checkout: path.join(taskRoot, 'repos', 'alpha') };
}

describe('a start killed after its claim unlocked the moved entry', () => {
  it('before the task branch: a resume quarantines the detached checkout and the next fill sweeps the claim', async () => {
    const sha = await pool(2);
    const mirror = mirrorPath(root, 'alpha');
    const killed = await node(START_SCRIPT, [src('task.ts'), root], { PATH: await pathKillingAt('checkout -q -B') });
    expect(killed.signal).toBe('SIGKILL');
    const { taskRoot, checkout } = await taskOf();

    // The entry is a task checkout now, unlocked and at the base but detached; its claim file is all that is left in the pool.
    expect(lockedWorktrees(mirror)).toEqual([]);
    expect(git(['rev-parse', 'HEAD'], checkout).stdout.trim()).toBe(sha);
    expect(git(['branch', '--show-current'], checkout).stdout.trim()).toBe('');
    const paths = poolPaths(root, 'alpha');
    const before = await listPool(paths);
    expect(before.ready).toHaveLength(1);
    expect(before.claimed).toHaveLength(1);
    const claimed = before.claimed[0];
    expect((await prunePool(root, ['alpha'], {})).repos[0].removed.map((item) => `${item.kind} ${item.id}`)).toEqual([`stale-claim ${claimed.id}`]);

    // The resume replaces the unfinished checkout, from the entry that is left.
    const resumed = await startTask(root, 'killed', ['alpha'], {}, { refreshLocal: false });
    expect(resumed).toMatchObject({ resumed: true, mainOperation: 'succeeded' });
    expect(resumed.worktreePool).toEqual([expect.objectContaining({ repo: 'alpha', outcome: 'claimed' })]);
    expect(git(['branch', '--show-current'], checkout).stdout.trim()).toMatch(/^task\/killed\/alpha\//);
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toHaveLength(1);
    expect((await doctorTask(taskRoot)).ok).toBe(true);

    // The sweep of the next fill drops the claim file; there is no tree and no lock left to remove.
    const filled = (await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0];
    expect(filled.cleaned).toEqual([{ kind: 'stale-claim', id: claimed.id }]);
    expect(filled.built).toHaveLength(2);
    expect((await listPool(paths)).claimed).toEqual([]);
    expect(lockedWorktrees(mirror)).toEqual([]);
    expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout).not.toContain('prunable');
  }, 90_000);

  it('after the task branch: the checkout is complete and a resume adopts it without claiming or quarantining', async () => {
    const sha = await pool(1);
    const mirror = mirrorPath(root, 'alpha');
    const killed = await node(START_SCRIPT, [src('task.ts'), root], { PATH: await pathKillingAt('config --worktree core.bare false') });
    expect(killed.signal).toBe('SIGKILL');
    const { taskRoot, checkout } = await taskOf();
    const branch = (await readManifest(taskRoot)).repos.alpha.task_branch;

    // Branch and configuration are in place (the pool set the configuration up), but the manifest never got the base.
    expect(git(['branch', '--show-current'], checkout).stdout.trim()).toBe(branch);
    expect((await readManifest(taskRoot)).repos.alpha.base_ref_resolved_sha).toBeNull();
    expect((await listPool(poolPaths(root, 'alpha'))).claimed).toHaveLength(1);

    const resumed = await startTask(root, 'killed', ['alpha'], {}, { refreshLocal: false });
    expect(resumed).toMatchObject({ resumed: true, mainOperation: 'succeeded' });
    expect(resumed.worktreePool).toBeUndefined();
    expect((await readManifest(taskRoot)).repos.alpha.base_ref_resolved_sha).toBe(sha);
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toEqual([]);
    expect((await doctorTask(taskRoot)).ok).toBe(true);
    expect(git(['status', '--porcelain', '--ignored'], checkout).stdout).toBe('');

    // Nothing of the claim is left to unlock, and the task ends like any other.
    expect(lockedWorktrees(mirror)).toEqual([]);
    await endTask(root, taskRoot, true, { reclaim: 'sync' });
    expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout.split('\n').filter((line) => line.startsWith('worktree '))).toHaveLength(1);
    expect(await fs.readdir(path.join(mirror, 'worktrees')).catch(() => [])).toEqual([]);
  }, 90_000);
});

describe('a fill killed while it advances an entry in place', () => {
  it('leaves a claim of a dead process; a start does not wait for it and the next fill replaces the entry', async () => {
    await pool(1);
    // The base moves, so the next fill has to switch the entry.
    for (let index = 0; index < 3; index += 1) {
      await fs.appendFile(path.join(source, `file-${index}.txt`), 'moved\n');
    }
    git(['add', '-A'], source);
    git([...IDENTITY, 'commit', '-q', '-m', 'moved'], source);
    const moved = git(['rev-parse', 'HEAD'], source).stdout.trim();
    const [entry] = (await listPool(poolPaths(root, 'alpha'))).ready;
    const script = `
      const [moduleUrl, root] = process.argv.slice(1);
      const { fillPool } = await import(moduleUrl);
      await fillPool(root, ['alpha'], { settleMs: 0 });
    `;
    const killed = await node(script, [src('pool-fill.ts'), root], { PATH: await pathKillingAt('checkout -q --detach') });
    expect(killed.signal).toBe('SIGKILL');

    const paths = poolPaths(root, 'alpha');
    const after = await listPool(paths);
    expect(after.ready).toEqual([]);
    expect(after.claimed).toEqual([expect.objectContaining({ id: entry.id })]);
    expect(after.worktrees).toEqual([entry.id]);
    // The pool that is being worked on is not waited for: the task gets a normal checkout.
    const started = await startTask(root, 'meanwhile', ['alpha'], {}, { refreshLocal: false });
    expect(started.worktreePool).toEqual([{ repo: 'alpha', outcome: 'fallback', reason: 'no-ready-entry', detail: { claimed: 1, building: false } }]);
    expect((await doctorTask(started.taskRoot as string)).ok).toBe(true);

    const filled = (await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0];
    expect(filled.cleaned).toEqual([{ kind: 'stale-claim', id: entry.id }]);
    expect(filled.built).toHaveLength(1);
    expect(filled.followed?.sha).toBe(moved);
    const mirror = mirrorPath(root, 'alpha');
    const registered = git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout.split('\n').filter((line) => line.startsWith('worktree '));
    // The mirror, the new pool entry and the task: the half switched tree is gone, unregistered.
    expect(registered).toHaveLength(3);
    expect(lockedWorktrees(mirror)).toEqual([]);
    expect(await fs.readdir(path.join(mirror, 'worktrees'))).toHaveLength(2);
  }, 90_000);
});

describe('a task path of several segments', () => {
  // The layout of repos from a Git host with groups: repos/<group>/<repo>. A task cannot be started from a local fixture
  // with such a layout (the checkout's origin would be an unreachable ssh url), so the claim is made directly,
  // into a directory whose parent exists, as provisionRepos leaves it.
  it('takes the entry into repos/<group>/<repo> like a worktree add there', async () => {
    const sha = await pool(1);
    const mirror = mirrorPath(root, 'alpha');
    const repoPath = path.join(base, 'tasks', 'task-nested', 'repos', 'group', 'sub', 'alpha');
    await fs.mkdir(path.dirname(repoPath), { recursive: true });
    const report = await claimPoolEntry({
      root,
      repoName: 'alpha',
      mirror,
      repoPath,
      taskBranch: 'task/nested/alpha/1',
      sha,
      origin: source,
      resetBranch: true,
      checkoutWorkers: 2
    });
    expect(report).toMatchObject({ repo: 'alpha', outcome: 'claimed', baseSha: sha });
    expect(git(['branch', '--show-current'], repoPath).stdout.trim()).toBe('task/nested/alpha/1');
    expect(git(['status', '--porcelain', '--ignored'], repoPath).stdout).toBe('');
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(source);
    expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout).toContain(`worktree ${await fs.realpath(repoPath)}\n`);
    expect(lockedWorktrees(mirror)).toEqual([]);
    expect((await listPool(poolPaths(root, 'alpha'))).claimed).toEqual([]);
  }, 90_000);
});
