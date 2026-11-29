import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { acquireHookWorkspaceLock, listHookLocks } from './hooks-lock.js';
import { beginHookOperation } from './hooks-operation.js';
import { assertHookOperationAvailable, publishHookOperation, readHookOperation, type HookOperation } from './hooks-operation-store.js';
import { hookStore, newHookId, recordPath, saveRun, type HookRun } from './hooks-store.js';
import { prepareHookEvent } from './hooks.js';
import type { Manifest } from './types.js';

let base: string, root: string, taskRoot: string, manifest: Manifest;
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-hook-recovery-'));
  root = path.join(base, 'root'); taskRoot = path.join(root, 'tasks/fixture');
  await fs.mkdir(taskRoot, { recursive: true });
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  manifest = { schema_version: 3, task: { id: 'recovery-task', slug: 'fixture', workspace_name: null, created_at: new Date().toISOString() },
    defaults: { freshness_window_seconds: 300 }, repos: {} };
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(base, { recursive: true, force: true }); });

async function deadLock(taskId = 'operation:fixture', runId: string | null = null) {
  await acquireHookWorkspaceLock(root, taskId, taskRoot, runId);
  const directory = path.join(hookStore(root), 'workspace-locks');
  for (const file of await fs.readdir(directory)) {
    const target = path.join(directory, file), owner = JSON.parse(await fs.readFile(target, 'utf8'));
    if (owner.taskId !== taskId || owner.runId !== runId) continue;
    owner.pid = 2147483647; await fs.writeFile(target, JSON.stringify(owner)); return { target, owner };
  }
  throw new Error('Fixture lock not found');
}
async function interrupted(events: HookOperation['events'] = {}, status: HookOperation['status'] = 'running', pid = 2147483647) {
  const now = new Date().toISOString();
  const operation: HookOperation = { schemaVersion: 1, id: newHookId(), kind: 'create', taskRoot, manifest, input: {},
    status, phase: 'mutation', events, result: null, failure: null, pid, createdAt: now, updatedAt: now };
  await publishHookOperation(root, operation); return operation;
}

it('automatically takes only a dead operation lock and records the old owner before removal', async () => {
  const { owner } = await deadLock();
  const release = await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot);
  const locks = await listHookLocks(root); expect(locks).toHaveLength(1);
  expect(locks[0]).toMatchObject({ taskId: owner.taskId, pid: process.pid }); expect(locks[0].id).not.toBe(owner.id);
  const evidence = JSON.parse(await fs.readFile(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'), 'utf8'));
  expect(evidence.owner).toMatchObject(owner); expect(JSON.stringify(evidence)).toMatch(/auto/i);
  await release(); expect(await listHookLocks(root)).toEqual([]);
});

it.each([['recovery-task', null], ['recovery-task', 'run-id'], ['operation:fixture', 'run-id']] as const)('keeps ordinary dead workspace/run lock %s %s under manual recovery', async (taskId, runId) => {
  const { owner } = await deadLock(taskId, runId);
  await expect(acquireHookWorkspaceLock(root, taskId, taskRoot, runId)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect((await listHookLocks(root))[0].id).toBe(owner.id);
  await expect(fs.stat(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('never takes over an operation lock whose owner PID is alive', async () => {
  const release = await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot);
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  await release();
});

it('allows one concurrent dead-operation-lock recovery and keeps its new owner lock intact', async () => {
  const { owner } = await deadLock();
  const results = await Promise.allSettled([acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot), acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)]);
  expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1);
  const locks = await listHookLocks(root); expect(locks).toHaveLength(1); expect(locks[0].id).not.toBe(owner.id);
  for (const result of results) if (result.status === 'fulfilled') await result.value();
});

it.each([false, true])('abandons a dead operation without prepared runs when empty events exist: %s', async (withEvent) => {
  const event = withEvent ? await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' }) : null;
  const old = await interrupted(event ? { 'workspace.create.before': event.id } : {});
  await expect(assertHookOperationAvailable(root, 'fixture')).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect((await readHookOperation(root, old.id)).status).toBe('unknown');
  await deadLock(); let executed = 0;
  expect(await beginHookOperation(root, taskRoot, manifest, 'create', {}, async () => { executed++; return { recovered: true }; })).toEqual({ recovered: true });
  expect(executed).toBe(1);
  const resolved = await readHookOperation(root, old.id); expect(resolved.status).toBe('abandoned'); expect(resolved.resolution).toMatch(/auto/i);
  expect(await listHookLocks(root)).toEqual([]);
});

it.each(['running', 'unknown'] as const)('never abandons a %s operation owned by a live PID', async (status) => {
  const old = await interrupted({}, status, process.pid); const work = vi.fn(async () => ({}));
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, work)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect(work).not.toHaveBeenCalled(); expect((await readHookOperation(root, old.id)).status).toBe(status);
});

it.each(['prepared', 'disabled', 'succeeded'] as const)('requires explicit abandon when any event contains a %s Hook run', async (status) => {
  const event = await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' });
  const old = await interrupted({ 'workspace.create.before': event.id });
  const id = newHookId(); await fs.writeFile(recordPath(root, event.id, 'events'), JSON.stringify({ ...event, runIds: [id] }));
  await saveRun(root, { id, status, operationId: old.id } as HookRun);
  const work = vi.fn(async () => ({}));
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, work)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect(work).not.toHaveBeenCalled(); expect((await readHookOperation(root, old.id)).status).toBe('unknown');
});

it('does not recover an operation whose run was saved before its event was published', async () => {
  const old = await interrupted();
  await saveRun(root, { id: newHookId(), status: 'prepared', operationId: old.id } as HookRun);
  const work = vi.fn(async () => ({}));
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, work)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect(work).not.toHaveBeenCalled(); expect((await readHookOperation(root, old.id)).status).toBe('unknown');
});

it('fails closed when an interrupted operation event is missing or malformed', async () => {
  const id = newHookId(), old = await interrupted({ 'workspace.create.before': id });
  const work = vi.fn(async () => ({}));
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, work)).rejects.toThrow();
  await fs.mkdir(path.dirname(recordPath(root, id, 'events')), { recursive: true });
  await fs.writeFile(recordPath(root, id, 'events'), '{broken');
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, work)).rejects.toThrow();
  expect(work).not.toHaveBeenCalled(); expect((await readHookOperation(root, old.id)).status).toBe('unknown');
});

it.each([null, { pid: 0 }, { pid: 1.5 }, { taskId: 'other' }, { runId: 'run' }])('does not reclaim a dead operation lock with unverifiable owner %j', async (changed) => {
  const { target, owner } = await deadLock();
  await fs.writeFile(target, JSON.stringify(changed === null ? null : { ...owner, ...changed }));
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(changed === null ? null : { ...owner, ...changed });
});

it('retains a stale owner when writing automatic recovery evidence fails', async () => {
  const { target, owner } = await deadLock(), rename = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
    if (String(args[1]).includes('/lock-resolutions/')) throw new Error('evidence denied');
    return rename(...args);
  });
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toThrow('evidence denied');
  expect(JSON.parse(await fs.readFile(target, 'utf8')).id).toBe(owner.id);
});

it.each(['missing', 'replaced', 'alive'])('rechecks the stale owner after claiming recovery when the owner becomes %s', async (change) => {
  const { target, owner } = await deadLock(), link = fs.link.bind(fs);
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    await link(...args);
    if (String(args[1]).includes('.reap-')) {
      if (change === 'missing') await fs.unlink(target);
      else await fs.writeFile(target, JSON.stringify({ ...owner, ...(change === 'replaced' ? { id: newHookId() } : { pid: process.pid }) }));
    }
  });
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  await expect(fs.stat(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('propagates a denied recovery claim without removing the dead owner', async () => {
  const { target, owner } = await deadLock(), link = fs.link.bind(fs);
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (String(args[1]).includes('.reap-')) throw Object.assign(new Error('claim denied'), { code: 'EACCES' });
    return link(...args);
  });
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toThrow('claim denied');
  expect(JSON.parse(await fs.readFile(target, 'utf8')).id).toBe(owner.id);
});

it.each(['EEXIST', 'EACCES'])('does not claim ownership after recovered lock publication fails with %s', async (code) => {
  const { target } = await deadLock(), link = fs.link.bind(fs); let attempts = 0;
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (String(args[1]) === target && ++attempts === 2) {
      if (code === 'EEXIST') await fs.writeFile(target, JSON.stringify({ id: 'another-owner', taskId: 'operation:fixture', runId: null, pid: process.pid }));
      throw Object.assign(new Error('publication denied'), { code });
    }
    return link(...args);
  });
  if (code === 'EEXIST') {
    await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
    expect(JSON.parse(await fs.readFile(target, 'utf8')).id).toBe('another-owner');
  } else await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toThrow('publication denied');
});

it('does not automatically abandon unknown operations whose PID is alive or unrelated saved runs', async () => {
  const alive = await interrupted({}, 'unknown', process.pid);
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, async () => ({}))).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect((await readHookOperation(root, alive.id)).status).toBe('unknown');
  const old = await interrupted();
  await saveRun(root, { id: newHookId(), status: 'prepared', operationId: newHookId() } as HookRun);
  expect(await beginHookOperation(root, taskRoot, manifest, 'create', {}, async () => ({ ok: true }))).toEqual({ ok: true });
  expect((await readHookOperation(root, old.id)).status).toBe('abandoned');
});

async function taskRun(status: string, taskId = manifest.task.id, cwd = 'snapshot') {
  const id = newHookId(), now = new Date().toISOString();
  const run = { id, taskId, status, createdAt: now, heartbeatAt: now, pid: process.pid, hook: { timeout_ms: 1000, cwd },
    context: { execution: { cwd: cwd === 'repo' ? taskRoot : path.join(hookStore(root), 'artifacts', id) } } } as HookRun;
  await saveRun(root, run); return run;
}

it.each(['empty', 'succeeded', 'failed', 'timed-out', 'disabled', 'abandoned', 'handed-off'])('recovers an explicitly requested teardown lock with %s task runs', async (status) => {
  if (status !== 'empty') await taskRun(status);
  const { owner } = await deadLock(manifest.task.id);
  const release = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
  const locks = await listHookLocks(root); expect(locks).toHaveLength(1);
  expect(locks[0]).toMatchObject({ taskId: manifest.task.id, pid: process.pid }); expect(locks[0].id).not.toBe(owner.id);
  const evidence = JSON.parse(await fs.readFile(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'), 'utf8'));
  expect(evidence.owner).toEqual(owner); expect(evidence.note).toMatch(/teardown.*no unfinished Hook runs/i);
  await release(); expect(await listHookLocks(root)).toEqual([]);
});

it.each(['prepared', 'queued', 'running', 'unknown', 'future-state'])('does not recover teardown with a %s snapshot run', async (status) => {
  await taskRun('succeeded'); await taskRun(status);
  const { target, owner } = await deadLock(manifest.task.id);
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true })).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
  await expect(fs.stat(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('ignores unfinished runs belonging to another task during explicit teardown recovery', async () => {
  await taskRun('running', 'another-task', 'repo'); await taskRun('prepared', 'another-task');
  await deadLock(manifest.task.id);
  const release = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
  await release();
});

it('keeps run-specific and live-owner locks protected even with explicit teardown recovery', async () => {
  await deadLock(manifest.task.id, 'run-id');
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, 'run-id', { recoverTeardown: true })).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  const release = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot);
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true })).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  await release();
});

it('rechecks task runs after claiming a dead teardown owner and blocks a newly prepared snapshot run', async () => {
  const { target, owner } = await deadLock(manifest.task.id), link = fs.link.bind(fs);
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    await link(...args);
    if (String(args[1]).includes('.reap-')) await taskRun('prepared');
  });
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true })).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
  await expect(fs.stat(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('retains the dead teardown lock if recovery evidence cannot be persisted', async () => {
  const { target, owner } = await deadLock(manifest.task.id), rename = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
    if (String(args[1]).includes('/lock-resolutions/')) throw new Error('teardown evidence denied');
    return rename(...args);
  });
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true })).rejects.toThrow('teardown evidence denied');
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
});

it('allows only one concurrent teardown recovery to replace a dead owner', async () => {
  const { owner } = await deadLock(manifest.task.id);
  const results = await Promise.allSettled([1, 2].map(() => acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true })));
  expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1);
  const locks = await listHookLocks(root); expect(locks).toHaveLength(1); expect(locks[0].id).not.toBe(owner.id);
  for (const result of results) if (result.status === 'fulfilled') await result.value();
});
