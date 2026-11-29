import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { configError, validationError } from './errors.js';
import { ensureDir, exists, readYaml, writeYaml } from './fsutil.js';
import { rootPaths } from './paths.js';
import { git } from './shell.js';
import type { RepoRegistry, RepoRegistryEntry, RepoSourcePreference, ResolvedRepoSource } from './types.js';
import { cliName } from './distribution.js';

const repoRegistryEntrySchema = z
  .object({
    git_url: z.string().min(1).optional(),
    local_path: z.string().min(1).optional(),
    source_preference: z.enum(['local-first', 'git-url-first']),
    base_ref: z.string().min(1).optional(),
    read_only: z.boolean(),
    hooks: z.boolean().optional()
  })
  .strict()
  .refine((entry) => Boolean(entry.local_path || entry.git_url), {
    message: 'Repo registry entry must define local_path, git_url, or both.'
  });

const repoRegistrySchema = z
  .object({
    repos: z.record(repoRegistryEntrySchema)
  })
  .strict();

function formatIssues(error: z.ZodError): Array<Record<string, string>> {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message
  }));
}

function validateRegistry(value: unknown, filePath: string): RepoRegistry {
  const parsed = repoRegistrySchema.safeParse(value);
  if (!parsed.success) {
    throw configError('Repo registry schema validation failed.', undefined, {
      filePath,
      issues: formatIssues(parsed.error)
    });
  }
  return parsed.data;
}

export async function readRegistry(root: string): Promise<RepoRegistry> {
  const filePath = rootPaths(root).registry;
  return validateRegistry(await readYaml<unknown>(filePath, { repos: {} }), filePath);
}

export async function writeRegistry(root: string, registry: RepoRegistry): Promise<void> {
  await ensureDir(rootPaths(root).configDir);
  const filePath = rootPaths(root).registry;
  await writeYaml(filePath, validateRegistry(registry, filePath));
}

export function requireRepo(registry: RepoRegistry, name: string): RepoRegistryEntry {
  const entry = registry.repos[name];
  if (!entry) {
    throw configError(`Repo "${name}" is not registered`, `Run ${cliName()} repo scan <dir> --write.`, {
      repo: name
    });
  }
  return validateRepoEntry(name, entry);
}

function detectBaseRef(repoPath: string): string {
  const originHead = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repoPath, true);
  if (originHead.status === 0 && originHead.stdout.trim().startsWith('origin/')) {
    return originHead.stdout.trim().replace(/^origin\//, '');
  }
  const branch = git(['branch', '--show-current'], repoPath, true);
  if (branch.status === 0 && branch.stdout.trim()) {
    return branch.stdout.trim();
  }
  return 'main';
}

function detectGitUrl(repoPath: string): string | undefined {
  const remote = git(['remote', 'get-url', 'origin'], repoPath, true);
  return remote.status === 0 && remote.stdout.trim() ? remote.stdout.trim() : undefined;
}

function validateRepoEntry(name: string, entry: RepoRegistryEntry): RepoRegistryEntry {
  const parsed = repoRegistryEntrySchema.safeParse(entry);
  if (!parsed.success) {
    throw configError('Repo registry entry schema validation failed.', undefined, {
      repo: name,
      issues: formatIssues(parsed.error)
    });
  }
  return parsed.data;
}

async function isGitWorktree(repoPath: string | undefined): Promise<boolean> {
  return Boolean(repoPath) && (await exists(path.join(repoPath as string, '.git')));
}

export async function resolveRepoSource(name: string, entry: RepoRegistryEntry): Promise<ResolvedRepoSource> {
  const validated = validateRepoEntry(name, entry);
  const preference = validated.source_preference;
  const gitUrl = validated.git_url || null;
  const localPath = validated.local_path ? path.resolve(validated.local_path) : null;
  const canonical = (gitUrl || localPath) as string;

  const useLocal = async (): Promise<ResolvedRepoSource | null> => {
    if (!localPath) {
      return null;
    }
    if (await isGitWorktree(localPath)) {
      return {
        canonical,
        value: localPath,
        type: 'local_path',
        preference,
        git_url: gitUrl,
        local_path: localPath
      };
    }
    return null;
  };

  const useGitUrl = (): ResolvedRepoSource | null =>
    gitUrl
      ? {
          canonical,
          value: gitUrl,
          type: 'git_url',
          preference,
          git_url: gitUrl,
          local_path: localPath
        }
      : null;

  const first = preference === 'git-url-first' ? useGitUrl() : await useLocal();
  if (first) {
    return first;
  }
  const fallback = preference === 'git-url-first' ? await useLocal() : useGitUrl();
  if (fallback) {
    return fallback;
  }
  throw configError('Repo local_path is not an available Git worktree and no git_url fallback is configured.', undefined, {
    repo: name,
    local_path: localPath,
    git_url: gitUrl,
    source_preference: preference
  });
}

export async function addRepo(
  root: string,
  name: string,
  options: {
    gitUrl?: string;
    localPath?: string;
    sourcePreference?: RepoSourcePreference;
    baseRef?: string;
    readOnly?: boolean;
    hooks?: boolean;
  }
): Promise<{ repo: string; entry: RepoRegistryEntry }> {
  if (!options.localPath && !options.gitUrl) {
    throw validationError('Repo add requires --local-path, --git-url, or both.');
  }
  if (options.sourcePreference && !['local-first', 'git-url-first'].includes(options.sourcePreference)) {
    throw validationError('Invalid --source-preference value.', 'Use local-first or git-url-first.', {
      source_preference: options.sourcePreference
    });
  }
  const localPath = options.localPath ? path.resolve(options.localPath) : undefined;
  const localIsWorktree = await isGitWorktree(localPath);
  if (localPath && !localIsWorktree && !options.gitUrl) {
    throw validationError('Repo local_path is not an available Git worktree.', 'Provide a valid local path or pass --git-url.', {
      repo: name,
      local_path: localPath
    });
  }
  const entry: RepoRegistryEntry = {
    ...(options.gitUrl ? { git_url: options.gitUrl } : {}),
    ...(localPath ? { local_path: localPath } : {}),
    source_preference: options.sourcePreference ?? 'local-first',
    ...(options.baseRef ? { base_ref: options.baseRef } : {}),
    read_only: options.readOnly ?? false,
    ...(options.hooks === false ? { hooks: false } : {})
  };
  if (localIsWorktree) {
    entry.base_ref = entry.base_ref || detectBaseRef(localPath as string);
    entry.git_url = entry.git_url || detectGitUrl(localPath as string);
  }
  const validated = validateRepoEntry(name, entry);
  const registry = await readRegistry(root);
  registry.repos[name] = validated;
  await writeRegistry(root, registry);
  return { repo: name, entry: validated };
}

export async function scanRepos(
  root: string,
  dir: string,
  write: boolean
): Promise<{ scanned: Record<string, RepoRegistryEntry>; registry?: RepoRegistry }> {
  const absolute = path.resolve(dir);
  if (!(await exists(absolute))) {
    throw validationError(`Scan directory does not exist: ${absolute}`);
  }
  const scanned: Record<string, RepoRegistryEntry> = {};
  for (const entry of await fs.readdir(absolute, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const repoPath = path.join(absolute, entry.name);
    if (!(await exists(path.join(repoPath, '.git')))) {
      continue;
    }
    const scannedEntry: RepoRegistryEntry = {
      local_path: repoPath,
      base_ref: detectBaseRef(repoPath),
      source_preference: 'local-first',
      read_only: false
    };
    const gitUrl = detectGitUrl(repoPath);
    if (gitUrl) {
      scannedEntry.git_url = gitUrl;
    }
    scanned[entry.name] = scannedEntry;
  }
  if (!write) {
    return { scanned };
  }
  const registry = mergeScannedRepos(await readRegistry(root), scanned);
  await writeRegistry(root, registry);
  return { scanned, registry };
}

// Scanning cannot detect a user's choice to turn off a repo's Hooks.
export function mergeScannedRepos(registry: RepoRegistry, scanned: Record<string, RepoRegistryEntry>): RepoRegistry {
  const repos = { ...registry.repos };
  for (const [name, entry] of Object.entries(scanned)) {
    repos[name] = registry.repos[name]?.hooks === false ? { ...entry, hooks: false } : entry;
  }
  return { ...registry, repos };
}
