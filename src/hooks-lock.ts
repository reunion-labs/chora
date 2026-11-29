import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { blockingError, validationError } from './errors.js';
import { ensureDir, readJson, writeJson } from './fsutil.js';
import { assertDurableHookStore, hookStore, listHookRuns, newHookId } from './hooks-store.js';
import { processAlive } from './hooks-process.js';

interface HookLockOwner { id: string; taskId: string; runId: string | null; pid: number; createdAt: string }
function lockPath(root: string, taskId: string, runId: string | null): string {
  return path.join(hookStore(root), 'workspace-locks', `${crypto.createHash('sha256').update(JSON.stringify([taskId, runId])).digest('hex')}.json`);
}

async function noUnfinishedRuns(root: string, taskId: string): Promise<boolean> {
  return (await listHookRuns(root, taskId)).every((run) =>
    ['succeeded', 'failed', 'timed-out', 'disabled', 'abandoned', 'handed-off'].includes(run.status));
}

// Operation ownership can be recovered after a dead owner. End additionally
// opts into workspace recovery, but only with no unfinished runs of any cwd.
async function reapHookLock(root: string, target: string, taskId: string, staged: string, teardown: boolean): Promise<boolean> {
  const previous = await readJson<HookLockOwner | null>(target, null);
  if (!previous || previous.taskId !== taskId || previous.runId !== null ||
      !Number.isInteger(previous.pid) || previous.pid <= 0 || processAlive(previous.pid)) return false;
  if (teardown && !await noUnfinishedRuns(root, taskId)) return false;
  // Serialize recovery for this exact owner. A crashed reaper leaves this claim
  // for explicit maintenance; it must never let a delayed reaper remove a new lock.
  const recovery = target + '.reap-' + crypto.createHash('sha256').update(previous.id).digest('hex');
  try { await fs.link(staged, recovery); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
  try {
    const current = await readJson<HookLockOwner | null>(target, null);
    if (!current || current.id !== previous.id || processAlive(current.pid)) return false;
    if (teardown && !await noUnfinishedRuns(root, taskId)) return false;
    await writeJson(path.join(hookStore(root), 'lock-resolutions', previous.id + '.json'), {
      dryRun: false, taskId, lockId: previous.id, owner: previous,
      note: teardown
        ? 'Automatically recovered teardown workspace lock after its owner process exited and no unfinished Hook runs remained.'
        : 'Automatically recovered operation ownership lock after its owner process exited.', removed: true
    });
    await fs.unlink(target);
    return true;
  } finally { await fs.unlink(recovery); }
}

// Queue publication and the entire teardown share this exclusive lock. Once a
// repo-cwd run is queued, its durable record protects the workspace until its
// outcome is terminal. Ordinary workspace and run acquisitions stay manual;
// only end opts into dead-owner recovery after checking every task run.
export async function acquireHookWorkspaceLock(root: string, taskId: string, taskRoot: string, runId: string | null = null, options: { recoverTeardown?: boolean } = {}): Promise<() => Promise<void>> {
  await assertDurableHookStore(root, taskRoot);
  const target = lockPath(root, taskId, runId);
  const owner: HookLockOwner = { id: newHookId(), taskId, runId, pid: process.pid, createdAt: new Date().toISOString() };
  const staged = path.join(hookStore(root), 'lock-claims', `${owner.id}.json`);
  await writeJson(staged, owner);
  await ensureDir(path.dirname(target));
  try {
    try { await fs.link(staged, target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const operationLock = taskId.startsWith('operation:');
      const recovered = runId === null && (operationLock || options.recoverTeardown === true) &&
        await reapHookLock(root, target, taskId, staged, !operationLock);
      if (recovered) {
        try { await fs.link(staged, target); }
        catch (claimError) { if ((claimError as NodeJS.ErrnoException).code !== 'EEXIST') throw claimError;
          throw blockingError('Another process acquired the recovered Hook lock.', undefined, { taskId }); }
      } else {
        throw blockingError('Workspace Hook execution or teardown is locked.',
          'Wait for the owner. After a crash, inspect the workspace and use hooks unlock with this exact lock ID.',
          { owner: await readJson<HookLockOwner>(target, owner), taskId });
      }
    }
  } finally { await fs.unlink(staged); }
  return async () => { await fs.unlink(target); };
}

export async function unlockHookWorkspace(root: string, taskId: string, lockId: string, note: string, execute: boolean) {
  if (!note.trim()) throw validationError('Explain how you verified the interrupted operation and its processes.');
  const owner = (await listHookLocks(root)).find((item) => item.taskId === taskId && item.id === lockId);
  const target = owner ? lockPath(root, taskId, owner.runId) : '';
  if (!owner || owner.id !== lockId) throw blockingError('Workspace Hook lock does not match the inspected lock ID.', undefined, { owner, taskId });
  if (processAlive(owner.pid)) throw blockingError('Workspace Hook lock owner is still alive.', undefined, { owner });
  const result = { dryRun: !execute, taskId, lockId, owner, note, removed: execute };
  if (execute) {
    // Recovery is explicit maintenance: callers must serialize unlock commands.
    // Save its evidence before removing the lock; never kill or replay a process.
    await writeJson(path.join(hookStore(root), 'lock-resolutions', `${lockId}.json`), result);
    await fs.unlink(target);
  }
  return result;
}

export async function listHookLocks(root: string): Promise<HookLockOwner[]> {
  let files: string[];
  const directory = path.join(hookStore(root), 'workspace-locks');
  try { files = await fs.readdir(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const owners: HookLockOwner[] = [];
  for (const file of files.filter((item) => item.endsWith('.json')).sort()) {
    const owner = await readJson<HookLockOwner | null>(path.join(directory, file), null);
    if (owner) owners.push(owner);
  }
  return owners;
}
