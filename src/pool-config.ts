import { z } from 'zod';
import { configError, validationError } from './errors.js';
import { readYaml, writeYaml } from './fsutil.js';
import { rootPaths } from './paths.js';
import type { RepoRegistryEntry } from './types.js';

export const MAX_POOL_DEPTH = 8;
export const DEFAULT_POOL_MAX_DRIFT_PERCENT = 10;
const REPO_NAME = /^[A-Za-z0-9._-]+$/;

// Repo names become directory names under cache/pool/.
function isPoolRepoName(name: string): boolean {
  return REPO_NAME.test(name) && name !== '.' && name !== '..';
}

// One entry per repo in <agent-root>/.chora/pool.yaml. A separate file
// rather than a registry key, so that an older chora, which rejects unknown
// registry keys, still reads the registry after the pool is configured.
const poolRepoSchema = z
  .object({
    depth: z.number().int().min(0).max(MAX_POOL_DEPTH),
    base_ref: z.string().min(1).optional(),
    max_bytes: z.number().int().positive().optional(),
    max_drift_percent: z.number().int().min(1).max(100).optional()
  })
  .strict()
  .refine((entry) => entry.depth === 0 || entry.max_bytes !== undefined, {
    message: 'max_bytes is required when depth is above 0',
    path: ['max_bytes']
  });

const poolConfigSchema = z
  .object({
    schema_version: z.literal(1),
    repos: z.record(z.string().refine(isPoolRepoName, 'Invalid repo name'), poolRepoSchema)
  })
  .strict();

export type PoolRepoConfig = z.infer<typeof poolRepoSchema>;
export type PoolConfig = z.infer<typeof poolConfigSchema>;

export interface ResolvedPoolRepo {
  repo: string;
  depth: number;
  baseRef: string;
  maxBytes: number | null;
  maxDriftPercent: number;
}

export function assertPoolRepoName(name: string): void {
  if (!isPoolRepoName(name)) {
    throw validationError('Invalid repo name for a pool.', 'Use the registered repo name: letters, digits, dot, underscore and dash.', { repo: name });
  }
}

export async function readPoolConfig(root: string): Promise<PoolConfig> {
  const filePath = rootPaths(root).poolConfig;
  const parsed = poolConfigSchema.safeParse(await readYaml<unknown>(filePath, { schema_version: 1, repos: {} }));
  if (!parsed.success) {
    throw configError('Pool config schema validation failed.', `Fix or delete <agent-root>/${rootPaths(root).storage.configDirName}/pool.yaml.`, {
      filePath,
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
    });
  }
  return parsed.data;
}

async function writePoolConfig(root: string, config: PoolConfig): Promise<void> {
  await writeYaml(rootPaths(root).poolConfig, poolConfigSchema.parse(config));
}

// The followed base defaults to the registry's base ref, and that to `main`.
export function resolvePoolRepo(repo: string, config: PoolRepoConfig, entry: RepoRegistryEntry | undefined): ResolvedPoolRepo {
  return {
    repo,
    depth: config.depth,
    baseRef: config.base_ref ?? entry?.base_ref ?? 'main',
    maxBytes: config.max_bytes ?? null,
    maxDriftPercent: config.max_drift_percent ?? DEFAULT_POOL_MAX_DRIFT_PERCENT
  };
}

// A pool entry is only worth switching to a task's base while that touches at
// most this many paths; beyond it a normal checkout is about as fast.
export function poolDriftLimit(trackedFiles: number, maxDriftPercent: number | undefined): number {
  return Math.max(1, Math.floor((trackedFiles * (maxDriftPercent ?? DEFAULT_POOL_MAX_DRIFT_PERCENT)) / 100));
}

const SIZE_UNITS: Record<string, number> = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };

// `80g`, `80GiB`, `1.5t`, `1048576`: binary multiples, an optional trailing b/ib.
export function parsePoolSize(value: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([kmgt]?)(?:i?b)?$/i.exec(value.trim());
  const bytes = match ? Math.floor(Number(match[1]) * SIZE_UNITS[match[2].toLowerCase()]) : 0;
  if (!Number.isSafeInteger(bytes) || bytes < 1) {
    throw validationError('Invalid pool size.', 'Use a number with an optional k, m, g or t suffix, for example 80g.', { value });
  }
  return bytes;
}

function parseWholeNumber(value: string, label: string, min: number, max: number): number {
  const parsed = /^[0-9]+$/.test(value) ? Number(value) : Number.NaN;
  if (!(parsed >= min && parsed <= max)) {
    throw validationError(`Invalid pool ${label}.`, `Use a whole number from ${min} to ${max}.`, { value });
  }
  return parsed;
}

export interface PoolSetInput {
  depth?: string;
  baseRef?: string;
  maxSize?: string;
  maxDrift?: string;
}

// `pool set` values are validated here, merged into the repo's current entry and
// written back; `default` resets the base ref or the drift limit.
export async function setPoolRepo(root: string, repo: string, input: PoolSetInput): Promise<{ configPath: string; config: PoolRepoConfig }> {
  assertPoolRepoName(repo);
  if (input.depth === undefined && input.baseRef === undefined && input.maxSize === undefined && input.maxDrift === undefined) {
    throw validationError('pool set needs at least one of --depth, --base-ref, --max-size or --max-drift.');
  }
  const config = await readPoolConfig(root);
  const next: PoolRepoConfig = { ...(config.repos[repo] ?? { depth: 0 }) };
  if (input.depth !== undefined) {
    next.depth = parseWholeNumber(input.depth, 'depth', 0, MAX_POOL_DEPTH);
  }
  if (input.baseRef !== undefined) {
    if (input.baseRef === 'default') {
      delete next.base_ref;
    } else {
      next.base_ref = input.baseRef;
    }
  }
  if (input.maxSize !== undefined) {
    next.max_bytes = parsePoolSize(input.maxSize);
  }
  if (input.maxDrift !== undefined) {
    if (input.maxDrift === 'default') {
      delete next.max_drift_percent;
    } else {
      next.max_drift_percent = parseWholeNumber(input.maxDrift, 'drift limit', 1, 100);
    }
  }
  if (next.depth > 0 && next.max_bytes === undefined) {
    throw validationError('A pool with a depth above 0 needs a disk cap.', 'Pass --max-size <n>[k|m|g|t], for example --max-size 80g.', { repo, depth: next.depth });
  }
  config.repos[repo] = next;
  await writePoolConfig(root, config);
  return { configPath: rootPaths(root).poolConfig, config: next };
}
