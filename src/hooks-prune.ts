import fs from 'node:fs/promises';
import path from 'node:path';
import { validationError, type CliError } from './errors.js';
import { dirSize, removePath } from './fsutil.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { readHookOperation, releaseHookOperationPointer, type HookOperation } from './hooks-operation-store.js';
import { assertDurableHookStore, hookStore, listHookRuns, recordPath, type HookEventRecord, type HookRun } from './hooks-store.js';

// A prepared run never started a process (queued is saved before any spawn), so
// a stale one left after a veto does not keep an ended task. Unknown outcomes
// still need explicit resolution.
const PRUNABLE_RUNS = ['prepared', 'succeeded', 'failed', 'timed-out', 'disabled', 'abandoned', 'handed-off'];
const FINISHED_OPERATIONS = ['succeeded', 'failed', 'abandoned'];
const DAY_MS = 86_400_000;

type PruneSkipReason = 'task-exists' | 'unfinished-runs' | 'unfinished-operations' | 'retained' | 'operation-locked';
interface TaskRecords {
  taskId: string; taskRoots: Set<string>; slugs: Set<string>;
  runs: HookRun[]; events: HookEventRecord[]; operations: HookOperation[]; lastActivity: number;
}

export function parseRetentionDays(value: string): number {
  const days = /^\d{1,5}$/.test(value) ? Number(value) : NaN;
  if (!(days <= 36500)) throw validationError('Retention must be a whole number of days from 0 to 36500.', undefined, { olderThan: value });
  return days;
}

async function recordIds(root: string, kind: 'events' | 'operations'): Promise<string[]> {
  try { return (await fs.readdir(path.join(hookStore(root), kind))).filter((name) => name.endsWith('.json')).sort().map((name) => name.slice(0, -5)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

// Records are grouped by task ID; a task is retained or pruned as a whole so an
// operation never outlives the runs and events it references (or vice versa).
async function collectTasks(root: string): Promise<TaskRecords[]> {
  const tasks = new Map<string, TaskRecords>();
  const task = (taskId: string, taskRoot: string, times: Array<string | null>) => {
    let entry = tasks.get(taskId);
    if (!entry) tasks.set(taskId, entry = { taskId, taskRoots: new Set(), slugs: new Set(), runs: [], events: [], operations: [], lastActivity: 0 });
    entry.taskRoots.add(taskRoot);
    for (const time of times) entry.lastActivity = Math.max(entry.lastActivity, Date.parse(time ?? '') || 0);
    return entry;
  };
  for (const run of await listHookRuns(root)) {
    task(run.taskId, run.context.workspace.taskRoot, [run.createdAt, run.startedAt, run.endedAt, run.heartbeatAt]).runs.push(run);
  }
  for (const id of await recordIds(root, 'events')) {
    const event = JSON.parse(await fs.readFile(recordPath(root, id, 'events'), 'utf8')) as HookEventRecord;
    task(event.taskId, event.context.workspace.taskRoot, [event.createdAt]).events.push(event);
  }
  for (const id of await recordIds(root, 'operations')) {
    const operation = await readHookOperation(root, id);
    const entry = task(operation.manifest.task.id, operation.taskRoot, [operation.createdAt, operation.updatedAt]);
    entry.operations.push(operation);
    entry.slugs.add(operation.manifest.task.slug);
  }
  return [...tasks.values()].sort((a, b) => a.taskId.localeCompare(b.taskId));
}

// Anything but a confirmed absence keeps the task's records.
async function present(target: string): Promise<boolean> {
  try { await fs.lstat(target); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

async function retentionReason(task: TaskRecords, cutoff: number): Promise<PruneSkipReason | null> {
  for (const taskRoot of task.taskRoots) if (await present(taskRoot)) return 'task-exists';
  if (task.runs.some((run) => !PRUNABLE_RUNS.includes(run.status))) return 'unfinished-runs';
  if (task.operations.some((operation) => !FINISHED_OPERATIONS.includes(operation.status))) return 'unfinished-operations';
  return task.lastActivity >= cutoff ? 'retained' : null;
}

// Dependent files come before the record that names them, so an interrupted
// prune leaves records that a later prune still finds.
function taskPaths(root: string, task: TaskRecords): string[] {
  const store = hookStore(root);
  return [
    ...task.runs.flatMap((run) => [path.join(store, 'artifacts', run.id), path.join(store, 'claims', run.id),
      path.join(store, 'retries', `${run.id}.json`), recordPath(root, run.id)]),
    ...task.events.flatMap((event) => [path.join(store, 'event-claims', event.id), recordPath(root, event.id, 'events')]),
    ...task.operations.map((operation) => path.join(store, 'operations', `${operation.id}.json`))
  ];
}

async function removeTaskRecords(root: string, task: TaskRecords, taskRoot: string): Promise<boolean> {
  // A task without operations takes no lock below, which would otherwise check this.
  await assertDurableHookStore(root, taskRoot);
  const ids = new Set(task.operations.map((operation) => operation.id));
  for (const slug of [...task.slugs].sort()) {
    let release: () => Promise<void>;
    try { release = await acquireHookWorkspaceLock(root, `operation:${slug}`, taskRoot); }
    catch (error) { if ((error as CliError).code === 'BLOCKING_STATE') return false; throw error; }
    try { await releaseHookOperationPointer(root, slug, ids); } finally { await release(); }
  }
  for (const target of taskPaths(root, task)) await removePath(target);
  return true;
}

export async function pruneHookRecords(root: string, olderThanDays: number, execute: boolean) {
  const cutoff = Date.now() - olderThanDays * DAY_MS;
  const pruned: Array<{ taskId: string; taskRoot: string; lastActivityAt: string; runs: number; events: number; operations: number; bytes: number }> = [];
  const skipped: Array<{ taskId: string; taskRoot: string; reason: PruneSkipReason }> = [];
  for (const task of await collectTasks(root)) {
    const taskRoot = [...task.taskRoots].sort()[0];
    const reason = await retentionReason(task, cutoff);
    if (reason) { skipped.push({ taskId: task.taskId, taskRoot, reason }); continue; }
    // A retry reservation is one file hard-linked into artifacts and retries.
    const seen = new Set<string>();
    let bytes = 0;
    for (const target of taskPaths(root, task)) bytes += await dirSize(target, seen);
    if (execute && !await removeTaskRecords(root, task, taskRoot)) { skipped.push({ taskId: task.taskId, taskRoot, reason: 'operation-locked' }); continue; }
    pruned.push({ taskId: task.taskId, taskRoot, lastActivityAt: new Date(task.lastActivity).toISOString(),
      runs: task.runs.length, events: task.events.length, operations: task.operations.length, bytes });
  }
  const total = (key: 'runs' | 'events' | 'operations' | 'bytes') => pruned.reduce((sum, item) => sum + item[key], 0);
  return {
    dryRun: !execute, olderThanDays, cutoff: new Date(cutoff).toISOString(), pruned, skipped,
    totals: { tasks: pruned.length, runs: total('runs'), events: total('events'), operations: total('operations'), bytes: total('bytes') }
  };
}
