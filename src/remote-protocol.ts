import { z } from 'zod';
import { validationError } from './errors.js';
import { isBoundedDriverOptions, remoteIdSchema, remotePathSchema, remoteSshHostSchema, remoteTextSchema } from './remote-config.js';

export const driverRequestSchema = z.object({
  protocolVersion: z.literal(1), requestId: remoteIdSchema,
  operation: z.literal('open-workspace'), dryRun: z.boolean(),
  app: z.object({
    id: remoteIdSchema,
    driverOptions: z.custom<Record<string, unknown>>(isBoundedDriverOptions)
  }).strict(),
  target: z.object({ id: remoteIdSchema, sshHost: remoteSshHostSchema }).strict(),
  task: z.object({
    id: remoteIdSchema, slug: remoteTextSchema, displayName: remoteTextSchema,
    remoteTaskRoot: remotePathSchema
  }).strict(),
  requiredBinding: z.object({ host: z.literal('same'), cwd: z.literal('task-root'), nativeNewTerminal: z.literal(true) }).strict()
}).strict();
export type RemoteDriverRequest = z.infer<typeof driverRequestSchema>;

export function validateDriverRequest(value: unknown): RemoteDriverRequest {
  const parsed = driverRequestSchema.safeParse(value);
  if (!parsed.success) throw validationError('Remote App request is invalid.', 'All request identity, binding and driver option fields must be valid before opening an App.');
  return parsed.data;
}

export const remoteStatusSchema = z.enum(['planned', 'accepted-unverified', 'verified', 'needs-user-action', 'unsupported']);
const capabilitySchema = z.enum(['unverified', 'verified', 'unsupported']);
export const driverResponseSchema = z.object({
  protocolVersion: z.literal(1), requestId: remoteIdSchema,
  status: remoteStatusSchema,
  binding: z.object({
    workspaceHandle: remoteTextSchema.nullable(), targetId: remoteIdSchema,
    sshHost: remoteSshHostSchema, taskId: remoteIdSchema, remoteTaskRoot: remotePathSchema
  }),
  matchedWorkspaceCount: z.number().int().nonnegative(),
  capabilities: z.object({ nativeNewTerminal: capabilitySchema, reconnect: capabilitySchema }),
  steps: z.array(z.object({
    id: remoteTextSchema, kind: z.enum(['read', 'launch']), ran: z.boolean(), status: z.number().int().nullable()
  })).max(128),
  evidence: z.array(z.object({
    capability: z.enum(['firstOpen', 'nativeNewTerminal', 'reconnect']),
    source: z.enum(['app-readback', 'native-terminal-probe']),
    sshHost: remoteTextSchema, remoteTaskRoot: remotePathSchema
  })).max(32),
  reason: remoteTextSchema.nullable(),
  warnings: z.array(remoteTextSchema).max(32)
});
export type RemoteDriverResponse = z.infer<typeof driverResponseSchema>;

export function validateDriverResponse(stdout: string, request: RemoteDriverRequest): RemoteDriverResponse {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch {
    throw validationError('Remote App driver returned invalid JSON.', 'stdout must contain exactly one protocol-v1 JSON object.');
  }
  const parsed = driverResponseSchema.safeParse(value);
  if (!parsed.success) throw validationError('Remote App driver response is incompatible.', 'Use exec-json-v1 and include all required response fields.');
  const result = parsed.data;
  const binding = result.binding;
  if (result.requestId !== request.requestId || binding.targetId !== request.target.id ||
      binding.sshHost !== request.target.sshHost || binding.taskId !== request.task.id ||
      binding.remoteTaskRoot !== request.task.remoteTaskRoot || result.matchedWorkspaceCount > 1) {
    throw validationError('Remote App driver binding mismatch or ambiguous workspace.', 'Match target, host, task and canonical root exactly before opening.');
  }
  if (result.steps.some((step) => (!step.ran && step.status !== null) || (step.ran && step.status !== 0))) {
    throw validationError('Remote App driver reported an unsuccessful or inconsistent step.');
  }
  if (request.dryRun && (result.steps.some((step) => step.ran && step.kind === 'launch') ||
      result.status === 'accepted-unverified' || result.status === 'verified')) {
    throw validationError('Remote App driver violated dry-run.', 'A trusted driver must not launch, focus, create or write during dry-run.');
  }
  if (!request.dryRun && result.status === 'planned') throw validationError('Remote App driver returned only a plan for a real open.');
  // The consistency check above already requires status 0 for every ran step.
  if (result.status === 'accepted-unverified' && !result.steps.some((step) => step.kind === 'launch' && step.ran)) {
    throw validationError('Accepted remote open requires a successful performed launch step.', 'For an already-open workspace, return verified with an exact App readback instead.');
  }
  if (result.evidence.some((item) => item.sshHost !== binding.sshHost || item.remoteTaskRoot !== binding.remoteTaskRoot)) {
    throw validationError('Remote App driver evidence does not match the requested binding.');
  }
  const hasEvidence = (capability: 'firstOpen' | 'nativeNewTerminal' | 'reconnect', source: 'app-readback' | 'native-terminal-probe') =>
    result.evidence.some((item) => item.capability === capability && item.source === source);
  if (result.status === 'verified' && (!binding.workspaceHandle || result.matchedWorkspaceCount !== 1 || !hasEvidence('firstOpen', 'app-readback'))) {
    throw validationError('Verified open requires an exact App workspace readback.');
  }
  if (result.capabilities.nativeNewTerminal === 'verified' && !hasEvidence('nativeNewTerminal', 'native-terminal-probe')) {
    throw validationError('Verified native new Terminal requires an independent native-terminal probe.');
  }
  if (result.capabilities.reconnect === 'verified' && !hasEvidence('reconnect', 'app-readback')) {
    throw validationError('Verified reconnect requires an App readback.');
  }
  if ((result.status === 'needs-user-action' || result.status === 'unsupported') && !result.reason) {
    throw validationError('An unsupported or needs-user-action response must explain its reason.');
  }
  return result;
}
