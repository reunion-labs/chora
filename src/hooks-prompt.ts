import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { validationError } from './errors.js';
import type { HookContext, HookRun } from './hooks-store.js';

export interface AgentHookRequest {
  schemaVersion: 1; runId: string; eventId: string; taskId: string;
  operationId: string | null; prompt: string; context: HookContext;
  runnerDigest: string | null; requestDigest: string;
}
export const agentHookReceiptSchema = z.object({
  schemaVersion: z.literal(1), runId: z.string(), eventId: z.string(), taskId: z.string(),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(['succeeded', 'failed']), summary: z.string().min(1)
}).strict();
export type AgentHookReceipt = z.infer<typeof agentHookReceiptSchema>;

export async function createAgentHookRequest(run: HookRun): Promise<AgentHookRequest> {
  if (run.hook.type !== 'prompt') throw validationError('This Hook does not contain a prompt.');
  const value = {
    schemaVersion: 1 as const, runId: run.id, eventId: run.eventId, taskId: run.taskId,
    operationId: run.operationId ?? null,
    prompt: await fs.readFile(path.join(run.snapshotRoot, run.hook.prompt_file), 'utf8'),
    context: run.context, runnerDigest: run.runner?.digest ?? null
  };
  return { ...value, requestDigest: crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex') };
}

export function validateAgentHookReceipt(run: HookRun, input: unknown): AgentHookReceipt {
  const parsed = agentHookReceiptSchema.safeParse(input);
  if (!parsed.success) throw validationError('Invalid Agent Hook completion receipt.', undefined, { issues: parsed.error.issues });
  const receipt = parsed.data;
  if (!run.request || receipt.runId !== run.id || receipt.eventId !== run.eventId || receipt.taskId !== run.taskId || receipt.requestDigest !== run.request.requestDigest) {
    throw validationError('Completion receipt does not match this frozen Hook request.');
  }
  return receipt;
}
