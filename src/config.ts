import os from 'node:os';
import { z } from 'zod';
import { configError, validationError } from './errors.js';
import { ensureDir, readYaml, writeYaml } from './fsutil.js';
import { rootPaths } from './paths.js';
import type { RootConfig, RepoBackend } from './types.js';
import { cliName } from './distribution.js';

export const DEFAULT_REPO_BACKEND: RepoBackend = 'worktree';
// Every task worktree is checked out with Git parallel checkout
// (`checkout.workers`). Unless `workspace.checkout_workers` says otherwise the
// worker count is min(8, CPU cores). One measurement on a single machine, a
// 259k-file repository: 79-105 s serial, 49.5 s with 8 workers, 43-51 s with 18.
const DEFAULT_CHECKOUT_WORKERS_CAP = 8;
export const MAX_CHECKOUT_WORKERS = 64;
export function sourceBackendDeprecation(): string {
  return `The dangerously-cursor-source repo backend is deprecated and may be removed in a future major release; tasks that already use it keep working. Use the default worktree backend for new task repos: ${cliName()} config set repo-backend worktree.`;
}

export function repoBackendWarning(backend: RepoBackend): { warning?: string } {
  return backend === 'dangerously-cursor-source' ? { warning: sourceBackendDeprecation() } : {};
}

const repoBackendSchema = z.enum(['worktree', 'dangerously-cursor-source']);
const checkoutWorkersSchema = z.number().int().min(1).max(MAX_CHECKOUT_WORKERS);

const configSchema = z
  .object({
    schema_version: z.literal(2),
    workspace: z
      .object({
        repo_backend: repoBackendSchema,
        checkout_workers: checkoutWorkersSchema.optional()
      })
      .strict()
  })
  .strict();

export function defaultConfig(): RootConfig {
  return {
    schema_version: 2,
    workspace: {
      repo_backend: DEFAULT_REPO_BACKEND
    }
  };
}

function formatIssues(error: z.ZodError): Array<Record<string, string>> {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message
  }));
}

function validateConfig(value: unknown, filePath: string): RootConfig {
  const parsed = configSchema.safeParse(value);
  if (!parsed.success) {
    throw configError('Agent task config schema validation failed.', undefined, {
      filePath,
      issues: formatIssues(parsed.error)
    });
  }
  return parsed.data;
}

export function parseRepoBackend(value: unknown): RepoBackend {
  if (value === 'worktree' || value === 'dangerously-cursor-source') {
    return value;
  }
  throw validationError('Invalid repo backend value.', 'Use worktree, or the deprecated dangerously-cursor-source.', {
    repo_backend: value
  });
}

// `config set checkout-workers`: a whole number from 1 to MAX_CHECKOUT_WORKERS,
// or `auto`, which returns null and removes the setting so the default applies.
export function parseCheckoutWorkers(value: unknown): number | null {
  if (value === 'auto') {
    return null;
  }
  const workers = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : Number.NaN;
  if (!checkoutWorkersSchema.safeParse(workers).success) {
    throw validationError(
      'Invalid checkout workers value.',
      `Use a whole number from 1 to ${MAX_CHECKOUT_WORKERS} (1 turns parallel checkout off), or auto for min(${DEFAULT_CHECKOUT_WORKERS_CAP}, CPU cores).`,
      { checkout_workers: value }
    );
  }
  return workers;
}

export function defaultCheckoutWorkers(): number {
  return Math.max(1, Math.min(DEFAULT_CHECKOUT_WORKERS_CAP, os.availableParallelism()));
}

export function effectiveCheckoutWorkers(config: RootConfig): number {
  return config.workspace.checkout_workers ?? defaultCheckoutWorkers();
}

export async function readConfig(root: string): Promise<RootConfig> {
  const filePath = rootPaths(root).config;
  return validateConfig(await readYaml<unknown>(filePath, defaultConfig()), filePath);
}

// The Git parallel checkout worker count for task worktrees under this root.
export async function readCheckoutWorkers(root: string): Promise<number> {
  return effectiveCheckoutWorkers(await readConfig(root));
}

export async function writeConfig(root: string, config: RootConfig): Promise<void> {
  const paths = rootPaths(root);
  await ensureDir(paths.configDir);
  await writeYaml(paths.config, validateConfig(config, paths.config));
}

// An explicit backend replaces an unreadable config but keeps the other
// settings, such as checkout_workers, of a valid one.
async function configWithBackend(root: string, backend: RepoBackend): Promise<RootConfig> {
  const repoBackend = parseRepoBackend(backend);
  const current = await readConfig(root).catch(() => defaultConfig());
  return { ...current, workspace: { ...current.workspace, repo_backend: repoBackend } };
}

export async function ensureConfig(root: string, backend?: RepoBackend): Promise<RootConfig> {
  const config = backend ? await configWithBackend(root, backend) : await readConfig(root);
  await writeConfig(root, config);
  return config;
}

export interface ConfigResult {
  configPath: string;
  config: RootConfig;
  warning?: string;
}

function configResult(root: string, config: RootConfig): ConfigResult {
  return { configPath: rootPaths(root).config, config, ...repoBackendWarning(config.workspace.repo_backend) };
}

export async function setRepoBackend(root: string, backend: RepoBackend): Promise<ConfigResult> {
  const config = await readConfig(root);
  config.workspace.repo_backend = parseRepoBackend(backend);
  await writeConfig(root, config);
  return configResult(root, config);
}

// A null count removes the setting; it is never written as a null value.
export async function setCheckoutWorkers(root: string, workers: number | null): Promise<ConfigResult> {
  const config = await readConfig(root);
  if (workers === null) {
    delete config.workspace.checkout_workers;
  } else {
    config.workspace.checkout_workers = workers;
  }
  await writeConfig(root, config);
  return configResult(root, config);
}

export async function showConfig(root: string): Promise<ConfigResult> {
  return configResult(root, await readConfig(root));
}
