import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initRoot } from './init.js';
import { scanRepos } from './registry.js';
import { readManifest, writeManifest } from './manifest.js';
import { addReposToTask, endTask, startTask } from './task.js';
import { git } from './shell.js';
import { newHookId, saveRun, type HookRun } from './hooks-store.js';
import { listHookLocks } from './hooks-lock.js';
import { processAlive } from './hooks-process.js';

let base: string, root: string, taskRoot: string;
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-add-recovery-')); root = path.join(base, 'root');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  for (const name of ['one', 'two', 'three']) {
    const dir = path.join(base, 'sources', name); await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, 'README.md'), name);
    git(['init', '-b', 'main'], dir); git(['config', 'user.name', 'Fixture'], dir); git(['config', 'user.email', 'fixture@example.local'], dir); git(['add', '.'], dir); git(['commit', '-m', 'fixture'], dir);
  }
  await initRoot(root); await scanRepos(root, path.join(base, 'sources'), true);
  taskRoot = (await startTask(root, 'recovery', ['one', 'two', 'three'], {}, { refreshLocal: false })).taskRoot as string;
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(base, { recursive: true, force: true }); });

it.each(['missing', 'missing-baseline'])('recovers an explicitly requested already-recorded repository with %s and leaves healthy selections unchanged', async (kind) => {
  const manifest = await readManifest(taskRoot), repo = manifest.repos.two;
  if (kind === 'missing') await fs.rm(path.join(taskRoot, repo.path), { recursive: true });
  else {
    const directory = path.join(taskRoot, repo.path);
    git(['config', 'user.name', 'Fixture'], directory); git(['config', 'user.email', 'fixture@example.local'], directory);
    await fs.writeFile(path.join(directory, 'user-change.txt'), 'keep this committed work');
    git(['add', '.'], directory); git(['commit', '-m', 'user work'], directory);
    await fs.writeFile(path.join(directory, 'dirty-user.txt'), 'preserve uncommitted work too');
    repo.base_ref_resolved_sha = null; await writeManifest(taskRoot, manifest);
  }
  const head = kind === 'missing-baseline' ? git(['rev-parse', 'HEAD'], path.join(taskRoot, repo.path)).stdout.trim() : null;
  const result = await addReposToTask(root, taskRoot, ['one', 'two'], {}, { refreshLocal: false });
  expect(result.addedRepos).toEqual(['two']); expect(result.alreadyPresentRepos).toEqual(['one']);
  expect(git(['status', '--porcelain'], path.join(taskRoot, repo.path)).stdout).toBe(kind === 'missing' ? '' : '?? dirty-user.txt\n');
  expect((await readManifest(taskRoot)).repos.two.base_ref_resolved_sha).toMatch(/^[a-f0-9]{40}$/);
  if (head) expect(git(['rev-parse', 'HEAD'], path.join(taskRoot, repo.path)).stdout.trim()).toBe(head);
  const repeated = await addReposToTask(root, taskRoot, ['one', 'two'], {}, { refreshLocal: false });
  expect(repeated.addedRepos).toEqual([]); expect(repeated.alreadyPresentRepos).toEqual(['one', 'two']);
  expect(repeated.hooks).toEqual([]);
  if (head) expect(await fs.readFile(path.join(taskRoot, repo.path, 'dirty-user.txt'), 'utf8')).toBe('preserve uncommitted work too');
});

it('does not materialize missing repositories outside the explicit retry selection', async () => {
  const manifest = await readManifest(taskRoot); await fs.rm(path.join(taskRoot, manifest.repos.three.path), { recursive: true });
  await expect(addReposToTask(root, taskRoot, ['one'], {}, { refreshLocal: false })).rejects.toThrow('doctor');
  await expect(fs.stat(path.join(taskRoot, manifest.repos.three.path))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps add-repo dry-run read-only when a recorded requested repository is missing', async () => {
  const manifest = await readManifest(taskRoot), directory = path.join(taskRoot, manifest.repos.two.path);
  await fs.rm(directory, { recursive: true });
  const result = await addReposToTask(root, taskRoot, ['two'], {}, { refreshLocal: false, dryRun: true });
  expect(result.dryRun).toBe(true); expect(result.addedRepos).toEqual(['two']); expect(result.alreadyPresentRepos).toEqual([]);
  await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readManifest(taskRoot)).toEqual(manifest);
});

it('keeps a dirty source backend with a legitimate null baseline out of add recovery', async () => {
  const source = path.join(base, 'sources/one'); await fs.writeFile(path.join(source, 'dirty.txt'), 'uncommitted user work');
  const started = await startTask(root, 'dirty-source', ['one'], {}, { refreshLocal: false, repoBackend: 'dangerously-cursor-source' });
  const dir = started.taskRoot as string, before = await readManifest(dir);
  expect(before.repos.one.base_ref_resolved_sha).toBeNull();
  const result = await addReposToTask(root, dir, ['one'], {}, { refreshLocal: false });
  expect(result.addedRepos).toEqual([]); expect(result.alreadyPresentRepos).toEqual(['one']);
  expect(result.hooks).toEqual([]); expect((await readManifest(dir)).repos.one.base_ref_resolved_sha).toBeNull();
  expect(await fs.readFile(path.join(source, 'dirty.txt'), 'utf8')).toBe('uncommitted user work');
});

async function deadTeardownLock(taskId: string) {
  const owner = { id: newHookId(), taskId, runId: null, pid: spawnSync(process.execPath, ['-e', '']).pid, createdAt: new Date().toISOString() };
  const target = path.join(root, 'hook-runs', 'workspace-locks', `${createHash('sha256').update(JSON.stringify([taskId, null])).digest('hex')}.json`);
  await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, JSON.stringify(owner));
  expect(processAlive(owner.pid)).toBe(false);
  return { owner, target, evidence: path.join(root, 'hook-runs', 'lock-resolutions', `${owner.id}.json`) };
}

it('recovers a dead-owner teardown lock through end --execute and records the evidence', async () => {
  const { task } = await readManifest(taskRoot), { owner, target, evidence } = await deadTeardownLock(task.id);
  const ended = await endTask(root, taskRoot, true, { reclaim: 'sync' });
  expect(ended).toMatchObject({ dryRun: false, mainOperation: 'succeeded', removedTaskRoot: taskRoot });
  const resolution = JSON.parse(await fs.readFile(evidence, 'utf8'));
  expect(resolution).toMatchObject({ dryRun: false, taskId: task.id, lockId: owner.id, owner, removed: true });
  expect(resolution.note).toMatch(/teardown workspace lock.*no unfinished Hook runs/i);
  await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await listHookLocks(root)).toEqual([]);
  await expect(fs.stat(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps the dead teardown lock and fails end --execute while a task Hook run is still prepared', async () => {
  const { task } = await readManifest(taskRoot), { owner, target, evidence } = await deadTeardownLock(task.id);
  const id = newHookId(), now = new Date().toISOString();
  await saveRun(root, { id, taskId: task.id, status: 'prepared', pid: null, createdAt: now, heartbeatAt: null, hook: { timeout_ms: 1000, cwd: 'snapshot' },
    context: { workspace: { taskRoot }, execution: { cwd: path.join(root, 'hook-runs', 'artifacts', id) } } } as HookRun);
  await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject({
    code: 'BLOCKING_STATE', message: 'Workspace Hook execution or teardown is locked.', details: { owner, taskId: task.id }
  });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
  await expect(fs.stat(evidence)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await readManifest(taskRoot)).task.id).toBe(task.id);
});

async function commitFile(directory: string, file: string, content: string): Promise<string> {
  git(['config', 'user.name', 'Fixture'], directory); git(['config', 'user.email', 'fixture@example.local'], directory);
  await fs.writeFile(path.join(directory, file), content); git(['add', file], directory); git(['commit', '-m', file], directory);
  return git(['rev-parse', 'HEAD'], directory).stdout.trim();
}
const checkedOut = (directory: string) => [git(['rev-parse', 'HEAD'], directory).stdout.trim(), git(['branch', '--show-current'], directory).stdout.trim()];

it.each(['recorded', 'null'])('re-attaches a deleted worktree checkout to a task branch with commits outside the fetched base (%s baseline)', async (baseline) => {
  const manifest = await readManifest(taskRoot), repo = manifest.repos.two, directory = path.join(taskRoot, repo.path), original = repo.base_ref_resolved_sha;
  const work = await commitFile(directory, 'user-work.txt', 'exists only on the task branch');
  const advanced = await commitFile(path.join(base, 'sources/two'), 'upstream.txt', 'advanced base');
  if (baseline === 'null') { repo.base_ref_resolved_sha = null; await writeManifest(taskRoot, manifest); }
  await fs.rm(directory, { recursive: true });
  const result = await addReposToTask(root, taskRoot, ['two'], {}, { refreshLocal: false });
  expect(result).toMatchObject({ addedRepos: ['two'], alreadyPresentRepos: [], doctor: { ok: true } });
  expect(checkedOut(directory)).toEqual([work, repo.task_branch]);
  expect(await fs.readFile(path.join(directory, 'user-work.txt'), 'utf8')).toBe('exists only on the task branch');
  expect(git(['merge-base', '--is-ancestor', advanced, 'HEAD'], directory, true).status).toBe(1);
  expect(original).toMatch(/^[a-f0-9]{40}$/);
  expect((await readManifest(taskRoot)).repos.two.base_ref_resolved_sha).toBe(original);
});

it('resets a deleted worktree checkout whose task branch is already contained in the fetched base', async () => {
  const manifest = await readManifest(taskRoot), repo = manifest.repos.two, directory = path.join(taskRoot, repo.path);
  const advanced = await commitFile(path.join(base, 'sources/two'), 'upstream.txt', 'advanced base');
  expect(advanced).not.toBe(repo.base_ref_resolved_sha);
  await fs.rm(directory, { recursive: true });
  const result = await addReposToTask(root, taskRoot, ['two'], {}, { refreshLocal: false });
  expect(result).toMatchObject({ addedRepos: ['two'], alreadyPresentRepos: [], doctor: { ok: true } });
  expect(checkedOut(directory)).toEqual([advanced, repo.task_branch]);
  expect((await readManifest(taskRoot)).repos.two.base_ref_resolved_sha).toBe(advanced);
});

it('records the fetched base when a preserved task branch shares no history with it', async () => {
  const manifest = await readManifest(taskRoot), repo = manifest.repos.two, directory = path.join(taskRoot, repo.path);
  const advanced = await commitFile(path.join(base, 'sources/two'), 'upstream.txt', 'advanced base');
  await fs.rm(directory, { recursive: true });
  const orphan = git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', '--git-dir', repo.cache,
    'commit-tree', `${repo.base_ref_resolved_sha}^{tree}`, '-m', 'unrelated task history']).stdout.trim();
  git(['--git-dir', repo.cache, 'update-ref', `refs/heads/${repo.task_branch}`, orphan]);
  repo.base_ref_resolved_sha = null; await writeManifest(taskRoot, manifest);
  const result = await addReposToTask(root, taskRoot, ['two'], {}, { refreshLocal: false });
  expect(checkedOut(directory)).toEqual([orphan, repo.task_branch]);
  expect((await readManifest(taskRoot)).repos.two.base_ref_resolved_sha).toBe(advanced);
  expect(result).toMatchObject({ addedRepos: ['two'], doctor: { operational: true, ok: false, health: 'degraded', summary: { drift: 1, repairable: 0, error: 0 } } });
  expect((result.doctor as { checks: unknown[] }).checks).toContainEqual(expect.objectContaining({ repo: 'two', check: 'base-ancestor', expected: advanced, ok: false, state: 'drift' }));
});
