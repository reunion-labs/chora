import crypto from 'node:crypto';
import type { AgentRunner } from './agent-runners.js';
import type { AgentHookRequest, AgentHookReceipt } from './hooks-prompt.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { blockingError, validationError } from './errors.js';
import { ensureDir, readJson, writeJson } from './fsutil.js';
import { rootStorage } from './paths.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { processAlive } from './hooks-process.js';
import type { HookDefinition, HookEvent, HookPlanEntry } from './hooks-config.js';
import type { Manifest } from './types.js';

// handed-off: a caller prompt given to the calling Agent, which performs it;
// Chora neither executes nor tracks its outcome.
export type HookStatus = 'handed-off' | 'prepared' | 'queued' | 'running' | 'succeeded' | 'failed' | 'timed-out' | 'unknown' | 'disabled' | 'abandoned';
export interface HookContext {
  schemaVersion: 1;
  eventId: string;
  runId: string;
  event: HookEvent;
  phase: 'before' | 'after' | 'failure';
  operation: 'create' | 'add-repo' | 'destroy';
  task: Manifest['task'];
  workspace: { taskRoot: string; repos: string[]; addedRepos: string[] };
  repo: HookPlanEntry['repo'];
  result: { status: 'pending' | 'succeeded' | 'failed'; error: string | null; archiveRoot: string | null; diskReclaimed: boolean | null };
  execution: { cwd: string; snapshotRoot: string; attempt: number; retryOf: string | null };
}
export interface HookRun {
  schemaVersion: 1;
  id: string;
  eventId: string;
  taskId: string;
  hookId: string;
  scope: 'global' | 'repo';
  repo: HookPlanEntry['repo'];
  digest: string;
  configPath: string;
  hook: HookDefinition;
  interpreterPath: string | null;
  runner?: AgentRunner;
  operationId?: string;
  request?: AgentHookRequest;
  receipt?: AgentHookReceipt;
  snapshotRoot: string;
  snapshotDigest: string;
  context: HookContext;
  status: HookStatus;
  pid: number | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  heartbeatAt: string | null;
  exitCode: number | null;
  error: string | null;
  retryOf: string | null;
  retryKey: string | null;
  attempt: number;
  stdoutPath: string;
  stderrPath: string;
}
export interface HookEventRecord {
  schemaVersion: 1; id: string; taskId: string; event: HookEvent;
  context: Omit<HookContext, 'runId' | 'repo' | 'execution'>;
  runIds: string[];
  status: 'prepared' | 'dispatching' | 'dispatched';
  operationId?: string;
  createdAt: string;
}

export function newHookId(): string { return crypto.randomUUID(); }
// Every Hook record path starts here, so a root of another product is refused before any record or lock is read or written.
export function hookStore(root: string): string { rootStorage(root); return path.join(root, 'hook-runs'); }
export async function canonicalHookPath(target: string): Promise<string> {
  try { return await fs.realpath(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return path.join(await canonicalHookPath(path.dirname(target)), path.basename(target));
  }
}
export async function assertDurableHookStore(root: string, taskRoot: string): Promise<void> {
  const store = hookStore(root);
  try {
    if ((await fs.lstat(store)).isSymbolicLink()) throw validationError('Hook state directory must not be a symlink.', undefined, { store });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const relative = path.relative(await canonicalHookPath(path.resolve(taskRoot)), await canonicalHookPath(path.resolve(store)));
  if (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)) {
    throw validationError('Hook state must be outside the target workspace.', undefined, { store, taskRoot });
  }
}
export function recordPath(root: string, id: string, kind: 'runs' | 'events' = 'runs'): string {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw validationError('Invalid Hook record ID.', undefined, { id });
  return path.join(hookStore(root), kind, `${id}.json`);
}
export async function saveRun(root: string, run: HookRun): Promise<void> { await writeJson(recordPath(root, run.id), run); }

export async function readRun(root: string, id: string): Promise<HookRun> {
  const run = await readJson<HookRun | null>(recordPath(root, id), null);
  if (!run) throw validationError('Hook run does not exist.', undefined, { runId: id });
  const active = run.status === 'queued' || run.status === 'running';
  // A stale queued record or a disappeared supervisor has an unknown outcome.
  // Observation never restarts a process or asserts whether its effects happened.
  if (active && ((run.pid !== null && !processAlive(run.pid)) ||
    Date.now() - Date.parse(run.heartbeatAt ?? run.createdAt) > Math.max(run.hook.timeout_ms + 30_000, 60_000))) {
    return { ...run, status: 'unknown', error: 'Supervisor disappeared or its lease expired; effects may have happened. Explicit retry with --ack-unknown is required.' };
  }
  return run;
}

export async function listHookRuns(root: string, taskId?: string): Promise<HookRun[]> {
  let files: string[];
  try { files = await fs.readdir(path.join(hookStore(root), 'runs')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const runs: HookRun[] = [];
  for (const file of files.filter((name) => name.endsWith('.json')).sort()) {
    const run = await readRun(root, file.slice(0, -5));
    if (!taskId || run.taskId === taskId) runs.push(run);
  }
  return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

// `repos` narrows the check to Hook runs of those repositories (remove-repo only
// needs its own targets to be idle).
export async function assertNoLiveRepoHooks(root: string, taskId: string, repos?: string[]): Promise<void> {
  const unsafe = (await listHookRuns(root, taskId)).filter((run) => run.hook.cwd === 'repo' &&
    (!repos || repos.includes(run.repo?.name as string)) &&
    ['prepared', 'queued', 'running', 'unknown'].includes(run.status));
  if (unsafe.length) throw blockingError('Repo-cwd Hooks may still be using this workspace.',
    'Wait for active Hooks; inspect unknown outcomes before reclaiming the workspace.', { runIds: unsafe.map((run) => run.id) });
}

export async function claimRun(root: string, id: string): Promise<boolean> {
  const claim = path.join(hookStore(root), 'claims', id);
  // Validate ID before constructing an exclusive filesystem claim.
  recordPath(root, id);
  await ensureDir(path.dirname(claim));
  try { await fs.mkdir(claim); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
}

export async function waitForHook(root: string, id: string, timeoutSeconds: number): Promise<HookRun> {
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) throw validationError('Hook wait timeout must be nonnegative.');
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const run = await readRun(root, id);
    if (!['queued', 'running'].includes(run.status)) return run;
    if (Date.now() >= deadline) throw blockingError('Timed out waiting for Hook; it has not been cancelled.', undefined, { runId: id, status: run.status });
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, deadline - Date.now())));
  }
}

export async function resolveHookRun(root: string, id: string, note: string, execute: boolean): Promise<HookRun> {
  if (!note.trim()) throw validationError('Explain how you verified this run no longer uses the workspace.');
  let run = await readRun(root, id);
  const release = execute ? await acquireHookWorkspaceLock(root, run.taskId, run.context.workspace.taskRoot, run.id) : null;
  try {
  run = await readRun(root, id);
  if (!['unknown', 'prepared', 'abandoned'].includes(run.status)) {
    throw blockingError('Only unknown or undispatched prepared attempts can be resolved.', undefined, { status: run.status });
  }
  const resolved: HookRun = { ...run, status: 'abandoned', endedAt: new Date().toISOString(), error: `Manually resolved without replay: ${note}` };
  if (execute) await saveRun(root, resolved);
  return execute ? resolved : run;
  } finally { if (release) await release(); }
}
