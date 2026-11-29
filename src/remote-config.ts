import path from 'node:path';
import { z } from 'zod';
import { cliName, currentIdentity } from './distribution.js';

export function isSafeText(value: string): boolean {
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  try { encodeURIComponent(value); return true; } catch { return false; }
}

export const remoteTextSchema = z.string().min(1).max(4096).refine(isSafeText, 'Control characters and invalid Unicode are not allowed.');
export const remoteIdSchema = remoteTextSchema.refine((value) => value.trim().length > 0, 'Remote IDs must not be blank.');
export const remoteSshHostSchema = remoteTextSchema.refine(
  (value) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value),
  'ssh_host must be an existing SSH Host alias such as "dev-main", not user@host, a URL, or -o options. Define the alias in ~/.ssh/config (for example a block: Host dev-main, HostName 10.0.0.1, User developer, optionally Port and ProxyJump), set up key login and trust the host key, then put only the alias in ssh_host.'
);
export const remotePathSchema = remoteTextSchema.refine(
  (value) => path.posix.isAbsolute(value) && path.posix.normalize(value) === value && !value.includes('\\'),
  'Use a normalized absolute Linux path.'
);

// JSON literals only. Depth and node limits make recursive YAML aliases and
// very wide objects fail before serialization. Nothing is interpolated here.
export function isBoundedDriverOptions(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  let nodes = 0;
  function valid(item: unknown, depth: number): boolean {
    if (++nodes > 4096 || depth > 8) return false;
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return true;
    if (typeof item === 'number') return Number.isFinite(item);
    if (Array.isArray(item)) return item.every((child) => valid(child, depth + 1));
    if (typeof item !== 'object' || Object.getPrototypeOf(item) !== Object.prototype) return false;
    return Object.values(item).every((child) => valid(child, depth + 1));
  }
  return valid(value, 0) && Buffer.byteLength(JSON.stringify(value), 'utf8') <= 16_384;
}

/** The normalized shape of a `remote_targets.<id>` entry, whichever spelling of the keys the file used. */
export interface RemoteTargetConfig {
  ssh_host: string;
  task_root: string;
  executable: string;
  connect_timeout_seconds: number;
}

/**
 * The primary `remote_targets` keys of the running distribution: `task_root` / `executable`, or, for an identity with a
 * `remoteKeyPrefix`, `<prefix>_root` / `<prefix>_executable` (the neutral keys then stay accepted as aliases).
 */
export function remoteKeys(): { root: string; executable: string; named: boolean } {
  const prefix = currentIdentity().remoteKeyPrefix;
  return prefix ? { root: `${prefix}_root`, executable: `${prefix}_executable`, named: true } : { root: 'task_root', executable: 'executable', named: false };
}

// `task_root` / `executable` are the neutral keys. A distribution whose identity names a `remoteKeyPrefix` also accepts
// the prefixed keys; at most one of each pair may then be set. A root is required. Every spelling normalizes to the
// neutral keys, so every reader sees one shape. The default executable is the running CLI's name. The schema is built
// when it is used, because the keys depend on the identity.
function buildRemoteTargetSchema(): z.ZodType<RemoteTargetConfig, z.ZodTypeDef, unknown> {
  const { root, executable, named } = remoteKeys();
  const shape: z.ZodRawShape = {
    ssh_host: remoteSshHostSchema,
    task_root: remotePathSchema.optional(),
    ...(named ? { [root]: remotePathSchema.optional() } : {}),
    executable: remoteTextSchema.optional(),
    ...(named ? { [executable]: remoteTextSchema.optional() } : {}),
    connect_timeout_seconds: z.number().int().min(1).max(60).default(10)
  };
  return z.object(shape).strict().superRefine((value, ctx) => {
    if (named && value.task_root !== undefined && value[root] !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['task_root'], message: `Set only one of task_root and ${root}.` });
    }
    if (value.task_root === undefined && value[root] === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [root], message: 'Required' });
    }
    if (named && value.executable !== undefined && value[executable] !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['executable'], message: `Set only one of executable and ${executable}.` });
    }
  }).transform((value) => ({
    ssh_host: value.ssh_host as string,
    task_root: (value.task_root ?? value[root]) as string,
    executable: (value.executable ?? value[executable] ?? cliName()) as string,
    connect_timeout_seconds: value.connect_timeout_seconds as number
  }));
}

export const remoteTargetSchema: z.ZodType<RemoteTargetConfig, z.ZodTypeDef, unknown> = z.lazy(buildRemoteTargetSchema);

const appFields = {
  executable: remoteTextSchema,
  platforms: z.array(z.enum(['darwin', 'linux', 'win32'])).nonempty(),
};
export const remoteAppSchema = z.discriminatedUnion('kind', [
  z.object({ ...appFields, kind: z.literal('argv-v1'), open_args: z.array(z.string().max(16_384).refine(isSafeText)).max(128) }).strict(),
  z.object({
    ...appFields, kind: z.literal('exec-json-v1'),
    args: z.array(z.string().max(4096).refine((value) => isSafeText(value) && !value.includes('{{') && !value.includes('}}'))).max(32).optional(),
    driver_options: z.custom<Record<string, unknown>>(isBoundedDriverOptions, 'driver_options must be JSON literals within depth 8 and 16384 bytes.').optional()
  }).strict()
]);

export type RemoteAppConfig = z.infer<typeof remoteAppSchema>;
