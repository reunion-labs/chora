import { AsyncLocalStorage } from 'node:async_hooks';
import { CliError, blockingError, isCliError, validationError } from './errors.js';
import fs from 'node:fs/promises';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { assertHookOperationAvailable, recoverEmptyHookOperation, publishHookOperation, readHookOperation, saveHookOperation, type HookOperation } from './hooks-operation-store.js';
import type { AgentHookRequest } from './hooks-prompt.js';
import { dispatchHookEvent, pendingHookResult, prepareHookEvent, type HookOptions, type HookSummary } from './hooks.js';
import { newHookId, readRun, recordPath, type HookContext, type HookEventRecord } from './hooks-store.js';
import type { HookEvent } from './hooks-config.js';
import type { Manifest } from './types.js';

const active = new AsyncLocalStorage<{ root: string; operation: HookOperation }>();
export function currentHookOperation(): HookOperation | undefined { return active.getStore()?.operation; }

export interface CallerFollowUp { runId: string; event: HookEvent; hookId: string; scope: 'global' | 'repo'; repo: string | null; request: AgentHookRequest }

function storedFailure(error: unknown): NonNullable<HookOperation['failure']> {
  return isCliError(error)
    ? { code: error.code, message: error.message, exitCode: error.exitCode, hint: error.hint, details: error.details }
    : { code: 'UNEXPECTED_ERROR', message: (error as Error).message, exitCode: 5 };
}
function restoreFailure(failure: NonNullable<HookOperation['failure']>): CliError {
  return new CliError(failure.code, failure.message, failure.exitCode, failure.hint, failure.details);
}

export async function prepareLifecycleHookEvent(root: string, taskRoot: string, manifest: Manifest, event: HookEvent, options: HookOptions): Promise<HookEventRecord> {
  const operation = currentHookOperation();
  const existing = operation?.events[event];
  if (existing) return JSON.parse(await fs.readFile(recordPath(root, existing, 'events'), 'utf8')) as HookEventRecord;
  const record = await prepareHookEvent(root, taskRoot, manifest, event, { ...options, ...(operation ? { operationId: operation.id } : {}) });
  if (operation) {
    operation.events[event] = record.id;
    await saveHookOperation(root, operation);
  }
  return record;
}

export async function dispatchLifecycleHookEvent(root: string, record: HookEventRecord, result: HookContext['result']): Promise<HookSummary> {
  return dispatchHookEvent(root, record, result);
}

export async function lifecycleHooks(root: string, taskRoot: string, manifest: Manifest, event: HookEvent, options: HookOptions, result: HookContext['result']): Promise<HookSummary> {
  return dispatchLifecycleHookEvent(root, await prepareLifecycleHookEvent(root, taskRoot, manifest, event, options), result);
}

// The caller prompts of an after or failure event, in order, for the calling
// Agent to perform once the command returns.
async function callerFollowUps(root: string, summary: HookSummary): Promise<CallerFollowUp[]> {
  const followUps: CallerFollowUp[] = [];
  for (const entry of summary.runs.filter((run) => run.status === 'handed-off')) {
    const run = await readRun(root, entry.id);
    followUps.push({ runId: run.id, event: summary.event, hookId: run.hookId, scope: run.scope, repo: run.repo?.name ?? null, request: run.request! });
  }
  return followUps;
}

export async function markHookMutation(root: string): Promise<void> {
  const operation = currentHookOperation()!;
  operation.phase = 'mutation';
  await saveHookOperation(root, operation);
}

export function mergeMaintenanceErrors(...messages: Array<string | undefined>): string | undefined {
  return messages.reduce<string | undefined>((combined, message) => {
    if (!message || combined?.includes(message)) return combined;
    if (!combined || message.includes(combined)) return message;
    return `${combined} ${message}`;
  }, undefined);
}

function operationResult(operation: HookOperation): Record<string, unknown> {
  const maintenanceError = mergeMaintenanceErrors(operation.result?.maintenanceError as string | undefined,
    operation.input.maintenanceError as string | undefined);
  return { ...operation.result, ...(maintenanceError ? { maintenanceError } : {}) };
}

export async function finishHookMain(root: string, manifest: Manifest, mainResult: Record<string, unknown>, event?: HookEvent): Promise<Record<string, unknown>> {
  const operation = currentHookOperation()!;
  operation.phase = 'after'; operation.result = mainResult;
  operation.manifest = structuredClone(manifest);
  await saveHookOperation(root, operation);
  const result = operationResult(operation);
  if (!event) return result;
  let summary: HookSummary | { event: string; error: string };
  let followUps: CallerFollowUp[] = [];
  try {
    summary = await lifecycleHooks(root, operation.taskRoot, operation.manifest, event, operation.input.hookOptions as HookOptions, {
      status: 'succeeded', error: null,
      archiveRoot: typeof result.archiveRoot === 'string' ? result.archiveRoot : null,
      diskReclaimed: (result.reclaim as { reclaimed?: boolean } | undefined)?.reclaimed ?? (operation.kind === 'destroy' ? false : null)
    });
    followUps = await callerFollowUps(root, summary);
  } catch (error) {
    summary = { event, error: (error as Error).message };
  }
  return { ...result, hooks: [...result.hooks as unknown[], summary], ...(followUps.length ? { callerFollowUps: followUps } : {}) };
}

export async function failHookOperation(root: string, taskRoot: string, manifest: Manifest, options: HookOptions, error: unknown): Promise<never> {
  // A stale confirmation is rejected before any Hook is recorded; nothing ran,
  // so there is no failure to notify.
  if (isCliError(error) && error.code === 'HOOK_CONFIRMATION_REQUIRED') throw error;
  const operation = currentHookOperation()!;
  operation.failure = storedFailure(error); operation.phase = 'failure';
  operation.manifest = structuredClone(manifest);
  await saveHookOperation(root, operation);
  let notification: HookSummary | { notificationError: string };
  let followUps: CallerFollowUp[] = [];
  try {
    notification = await lifecycleHooks(root, operation.taskRoot, operation.manifest, 'workspace.operation.failed', options,
      { ...pendingHookResult, status: 'failed', error: operation.failure.message });
    followUps = await callerFollowUps(root, notification);
  } catch (notificationError) {
    notification = { notificationError: (notificationError as Error).message };
  }
  throw restoreFailure({ ...operation.failure, details: { ...operation.failure.details, failureHooks: notification, ...(followUps.length ? { callerFollowUps: followUps } : {}) } });
}

async function executeOperation(root: string, operation: HookOperation, work: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  operation.status = 'running'; operation.pid = process.pid;
  await saveHookOperation(root, operation);
  return active.run({ root, operation }, async () => {
    try {
      const result = await work();
      operation.result = result; operation.status = 'succeeded';
      await saveHookOperation(root, operation);
      return result;
    } catch (error) {
      operation.status = 'failed';
      const failure = storedFailure(error);
      operation.failure = { ...failure, details: { ...failure.details, operationId: operation.id,
        ...(operation.result ? { mainOperation: 'succeeded', result: operation.result } : {}) } };
      await saveHookOperation(root, operation);
      throw restoreFailure(operation.failure);
    }
  });
}

async function releaseOperationLock(root: string, operation: HookOperation | undefined, release: () => Promise<void>, result: Record<string, unknown> | undefined): Promise<void> {
  try { await release(); }
  catch (error) {
    if (!result) throw new CliError('UNEXPECTED_ERROR', (error as Error).message, 5, undefined,
      operation ? { operationId: operation.id, ...(operation.result ? { mainOperation: 'succeeded', result: operation.result } : {}) } : undefined);
    result.maintenanceError = mergeMaintenanceErrors(result.maintenanceError as string | undefined, `Operation lock release failed: ${(error as Error).message}`);
    operation!.input.maintenanceError = result.maintenanceError;
    if (operation!.result) operation!.result.maintenanceError = result.maintenanceError;
    try { await saveHookOperation(root, operation!); }
    catch (persistError) { result.maintenanceError += ` Warning persistence failed: ${(persistError as Error).message}`; }
  }
}

export async function beginHookOperation(root: string, taskRoot: string, manifest: Manifest, kind: HookOperation['kind'], input: Record<string, unknown>, work: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const release = await acquireHookWorkspaceLock(root, `operation:${manifest.task.slug}`, taskRoot);
  let result: Record<string, unknown> | undefined;
  let operation: HookOperation | undefined;
  try {
    await recoverEmptyHookOperation(root, manifest.task.slug);
    await assertHookOperationAvailable(root, manifest.task.slug);
    const now = new Date().toISOString();
    operation = { schemaVersion: 1, id: newHookId(), kind, taskRoot, manifest: structuredClone(manifest), input,
      status: 'running', phase: 'before', events: {}, result: null, failure: null,
      pid: process.pid, createdAt: now, updatedAt: now };
    await publishHookOperation(root, operation);
    return result = await executeOperation(root, operation, work);
  } finally { await releaseOperationLock(root, operation, release, result); }
}

export async function resolveHookOperation(root: string, id: string, note: string, execute: boolean): Promise<HookOperation> {
  if (!note.trim()) throw validationError('Explain how the interrupted operation and its effects were inspected.');
  let operation = await readHookOperation(root, id);
  const release = execute ? await acquireHookWorkspaceLock(root, `operation:${operation.manifest.task.slug}`, operation.taskRoot) : null;
  try {
    operation = await readHookOperation(root, id);
    if (!['unknown', 'abandoned'].includes(operation.status)) throw blockingError('Only interrupted operations can be abandoned.', undefined, { status: operation.status });
    if (execute) {
      operation.status = 'abandoned'; operation.resolution = note;
      await saveHookOperation(root, operation);
    }
    return operation;
  } finally { if (release) await release(); }
}
