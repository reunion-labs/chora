import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { blockingError, validationError, type ExitCode } from './errors.js';
import { readJson, writeJson } from './fsutil.js';
import { hookStore, recordPath, listHookRuns, type HookEventRecord } from './hooks-store.js';
import { processAlive } from './hooks-process.js';
import type { HookEvent } from './hooks-config.js';
import type { Manifest } from './types.js';

export interface HookOperation {
  schemaVersion: 1; id: string; kind: 'create' | 'add-repo' | 'destroy';
  taskRoot: string; manifest: Manifest; input: Record<string, unknown>;
  status: 'running' | 'succeeded' | 'failed' | 'abandoned' | 'unknown';
  phase: 'before' | 'mutation' | 'after' | 'failure';
  events: Partial<Record<HookEvent, string>>;
  result: Record<string, unknown> | null;
  failure: { code: string; message: string; exitCode: ExitCode; hint?: string; details?: Record<string, unknown> } | null;
  pid: number; createdAt: string; updatedAt: string;
  resolution?: string;
}

function operationPath(root: string, id: string): string {
  recordPath(root, id);
  return path.join(hookStore(root), 'operations', `${id}.json`);
}
function activePath(root: string, slug: string): string {
  return path.join(hookStore(root), 'active-operations', `${crypto.createHash('sha256').update(slug).digest('hex')}.json`);
}
export async function saveHookOperation(root: string, operation: HookOperation): Promise<void> {
  operation.updatedAt = new Date().toISOString();
  await writeJson(operationPath(root, operation.id), operation);
}
export async function readHookOperation(root: string, id: string): Promise<HookOperation> {
  const operation = await readJson<HookOperation | null>(operationPath(root, id), null);
  if (!operation) throw validationError('Hook operation does not exist.', undefined, { operationId: id });
  if (operation.status === 'running' && !processAlive(operation.pid)) return { ...operation, status: 'unknown' };
  return operation;
}
export async function publishHookOperation(root: string, operation: HookOperation): Promise<void> {
  await saveHookOperation(root, operation);
  await writeJson(activePath(root, operation.manifest.task.slug), { id: operation.id });
}
export async function assertHookOperationAvailable(root: string, slug: string, allowedId?: string): Promise<void> {
  const active = await readJson<{ id: string } | null>(activePath(root, slug), null);
  if (!active || active.id === allowedId) return;
  const operation = await readHookOperation(root, active.id);
  if (['succeeded', 'failed', 'abandoned'].includes(operation.status)) return;
  throw blockingError('A lifecycle operation still owns this workspace.',
    'Inspect hooks operation; wait for a live operation, or explicitly abandon an interrupted one after checking its effects.',
    { operationId: operation.id, status: operation.status, phase: operation.phase, taskRoot: operation.taskRoot });
}

// Called only while holding operation:<slug>, before the referenced operation
// record is removed: a published pointer must never name a missing operation.
export async function releaseHookOperationPointer(root: string, slug: string, ids: ReadonlySet<string>): Promise<void> {
  const target = activePath(root, slug);
  const active = await readJson<{ id: string } | null>(target, null);
  if (active && ids.has(active.id)) await fs.unlink(target);
}

// Called only while holding operation:<slug>. Observation/Hook run checks remain
// read-only, and any prepared run (even an orphan before event publication)
// prevents automatic recovery of an interrupted operation.
export async function recoverEmptyHookOperation(root: string, slug: string): Promise<void> {
  const active = await readJson<{ id: string } | null>(activePath(root, slug), null);
  if (!active) return;
  const operation = await readHookOperation(root, active.id);
  if (operation.status !== 'unknown' || processAlive(operation.pid)) return;
  for (const eventId of Object.values(operation.events)) {
    const event = await readJson<HookEventRecord | null>(recordPath(root, eventId!, 'events'), null);
    if (!event || !Array.isArray(event.runIds) || event.runIds.length) return;
  }
  if ((await listHookRuns(root)).some((run) => run.operationId === operation.id)) return;
  operation.status = 'abandoned';
  operation.resolution = 'Automatically abandoned interrupted operation with no prepared Hook runs; rerun the original lifecycle command.';
  await saveHookOperation(root, operation);
}
