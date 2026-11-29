import path from 'node:path';
import { lstatSync } from 'node:fs';
import fs from 'node:fs/promises';
import { z } from 'zod';
import { checkoutProviders } from './checkout-providers.js';
import { configError } from './errors.js';
import { exists, readYaml, writeYaml } from './fsutil.js';
import { materializationType, sourceMaterializationPath } from './materialization.js';
import { isSafeRepoPathSegment } from './repo-layout.js';
import type { Manifest, ManifestRepo } from './types.js';

export const manifestRelativePath = path.join('context', 'manifest.yaml');

const fullCheckoutRuntimeSchema = z.object({ type: z.literal('full') }).passthrough();

const sourceBranchStatusSchema = z
  .object({
    status: z.enum(['switched', 'skipped']),
    reason: z.string().nullable(),
    message: z.string().min(1),
    current_branch: z.string().nullable(),
    task_branch: z.string().min(1),
    base_ref: z.string().min(1),
    base_ref_resolved_sha: z.string().nullable(),
    dirty: z.array(z.string())
  })
  .strict();

const materializationRuntimeSchema = {
  worktree: z.object({ type: z.literal('worktree') }).passthrough(),
  source: z
    .object({
      type: z.literal('dangerously-cursor-source'),
      cursor_only: z.literal(true),
      source_path: z.string().min(1),
      branch_status: sourceBranchStatusSchema.optional()
    })
    .passthrough()
};

const businessesRuntimeSchema = z.array(z.string().min(1)).optional();

// Built on each parse: the arms depend on the checkout providers loaded now. A type
// no loaded plugin provides still parses (generic arm), so status, ls and end work
// on tasks whose provider is missing; commands that need the provider refuse it.
function manifestRuntimeSchema(): z.ZodTypeAny {
  const providers = checkoutProviders();
  const types = new Set(['full', ...providers.map((provider) => provider.type)]);
  return z.union([
    z
      .object({
        checkout: fullCheckoutRuntimeSchema,
        materialization: materializationRuntimeSchema.worktree,
        businesses: businessesRuntimeSchema
      })
      .passthrough(),
    z
      .object({
        checkout: fullCheckoutRuntimeSchema,
        materialization: materializationRuntimeSchema.source,
        businesses: businessesRuntimeSchema
      })
      .passthrough(),
    ...providers.map((provider) =>
      z
        .object({
          checkout: z.object({ type: z.literal(provider.type) }).passthrough(),
          materialization: z.object({ type: z.literal(provider.type) }).passthrough(),
          [provider.runtimeKey]: provider.runtimeSchema,
          businesses: businessesRuntimeSchema
        })
        .passthrough()
    ),
    z
      .object({
        checkout: z.object({ type: z.string().min(1).refine((type) => !types.has(type)) }).passthrough(),
        materialization: z.object({ type: z.string().min(1) }).passthrough(),
        businesses: businessesRuntimeSchema
      })
      .passthrough()
  ]);
}

export const manifestRepoSchema = z.object({
  source: z
    .object({
      canonical: z.string().min(1),
      value: z.string().min(1),
      type: z.enum(['local_path', 'git_url']),
      preference: z.enum(['local-first', 'git-url-first']),
      git_url: z.string().nullable(),
      local_path: z.string().nullable()
    })
    .strict(),
  cache: z.string().min(1),
  path: z.string().min(1),
  base_ref: z.string().min(1),
  base_ref_resolved_sha: z.string().nullable(),
  task_branch: z.string().min(1),
  read_only: z.boolean(),
  runtime: z.lazy(manifestRuntimeSchema) as z.ZodType<Record<string, unknown>>,
  fetch: z
    .object({
      last_at: z.string().nullable(),
      last_status: z.string()
    })
    .strict(),
}).strict();

export const manifestSchema = z.object({
  schema_version: z.literal(3),
  task: z
    .object({
      id: z.string().min(1),
      slug: z.string().min(1),
      workspace_name: z.string().min(1).nullable(),
      created_at: z.string().min(1),
      // Absent on pre-feature manifests; treated as "no snapshot" by readers.
      personal_prompt: z.string().nullable().optional(),
      parent_id: z.string().min(1).optional()
    })
    .strict(),
  defaults: z
    .object({
      freshness_window_seconds: z.number().int().nonnegative()
    })
    .strict(),
  repos: z.record(manifestRepoSchema)
}).strict();

function assertSafeRepoPath(repoName: string, repoPath: string, filePath: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(repoName) || repoName === '.' || repoName === '..') {
    throw configError('Manifest repo name contains unsafe path characters.', undefined, {
      filePath,
      repo: repoName
    });
  }
  const segments = repoPath.split('/');
  const unsafe =
    path.isAbsolute(repoPath) ||
    /^[A-Za-z]:[\\/]/.test(repoPath) ||
    repoPath.includes('\\') ||
    segments.length < 2 ||
    segments[0] !== 'repos' ||
    segments.slice(1).some((segment) => !isSafeRepoPathSegment(segment));
  if (unsafe) {
    throw configError('Manifest repo path is outside the allowed task repo root.', undefined, {
      filePath,
      repo: repoName,
      path: repoPath,
      expected: 'repos/<safe-git-path-segments>'
    });
  }
}

function assertNonOverlappingRepoPaths(repos: Manifest['repos'], filePath: string): void {
  const paths = Object.entries(repos).map(([repo, value]) => ({ repo, path: value.path }));
  for (let index = 0; index < paths.length; index += 1) {
    for (let otherIndex = index + 1; otherIndex < paths.length; otherIndex += 1) {
      const left = paths[index];
      const right = paths[otherIndex];
      if (
        left.path === right.path ||
        left.path.startsWith(`${right.path}/`) ||
        right.path.startsWith(`${left.path}/`)
      ) {
        throw configError('Manifest repo paths overlap.', undefined, {
          filePath,
          repos: [left.repo, right.repo],
          paths: [left.path, right.path]
        });
      }
    }
  }
}

function validateManifest(value: unknown, filePath: string): Manifest {
  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success) {
    throw configError('Manifest schema validation failed.', undefined, {
      filePath,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message
      }))
    });
  }
  for (const [repoName, repo] of Object.entries(parsed.data.repos)) {
    assertSafeRepoPath(repoName, repo.path, filePath);
  }
  assertNonOverlappingRepoPaths(parsed.data.repos, filePath);
  return parsed.data;
}

export async function readManifest(taskRoot: string): Promise<Manifest> {
  const filePath = path.join(taskRoot, manifestRelativePath);
  if (!(await exists(filePath))) {
    throw configError(`Manifest not found: ${filePath}`);
  }
  return validateManifest(await readYaml<unknown>(filePath, null), filePath);
}

export async function writeManifest(taskRoot: string, manifest: Manifest): Promise<void> {
  const filePath = path.join(taskRoot, manifestRelativePath);
  await writeYaml(filePath, validateManifest(manifest, filePath));
}

function assertValidRefComponent(value: string, label: string): void {
  const invalid =
    value.length === 0 ||
    !/^[A-Za-z0-9._\-]+$/.test(value) ||
    value === '.' ||
    value === '..' ||
    value.startsWith('-') ||
    value.startsWith('.') ||
    value.endsWith('.') ||
    value.endsWith('.lock');
  if (invalid) {
    throw configError(`Cannot construct a valid git branch from ${label}.`, 'Use slugs, repo names, and task ids made of [A-Za-z0-9._-] without leading "-" / "." or trailing "." / ".lock".', {
      [label]: value
    });
  }
}

export function taskBranch(slug: string, repo: string, id: string): string {
  assertValidRefComponent(slug, 'task-slug');
  assertValidRefComponent(repo, 'repo-name');
  assertValidRefComponent(id, 'task-id');
  return `task/${slug}/${repo}/${id}`;
}

export function resolveRepoPath(taskRoot: string, repoPath: string): string {
  const segments = repoPath.split('/');
  if (
    path.isAbsolute(repoPath) ||
    /^[A-Za-z]:[\\/]/.test(repoPath) ||
    repoPath.includes('\\') ||
    segments.length < 2 ||
    segments[0] !== 'repos' ||
    segments.slice(1).some((segment) => !isSafeRepoPathSegment(segment))
  ) {
    throw configError('Resolved repo path is outside the task repos directory.', undefined, {
      taskRoot,
      repoPath
    });
  }
  const resolved = path.resolve(taskRoot, repoPath);
  for (let index = 1; index <= segments.length; index += 1) {
    const candidate = path.join(taskRoot, ...segments.slice(0, index));
    if (lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw configError('Resolved repo path contains a symbolic-link segment.', undefined, {
        taskRoot,
        repoPath,
        segmentPath: candidate
      });
    }
  }
  return resolved;
}

function repoPathsOverlapCaseInsensitively(leftPath: string, rightPath: string): boolean {
  const left = leftPath.toLowerCase();
  const right = rightPath.toLowerCase();
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function assertRepoPathsUsable(taskRoot: string, repoPaths: string[]): void {
  for (let index = 0; index < repoPaths.length; index += 1) {
    const repoPath = repoPaths[index];
    resolveRepoPath(taskRoot, repoPath);
    const conflict = repoPaths
      .slice(index + 1)
      .find((candidate) => repoPathsOverlapCaseInsensitively(repoPath, candidate));
    if (conflict) {
      throw configError('Manifest repo paths collide when compared case-insensitively.', undefined, {
        taskRoot,
        paths: [repoPath, conflict]
      });
    }
  }
}

function assertRepoDirectorySegment(
  stat: ReturnType<typeof lstatSync> | undefined,
  taskRoot: string,
  repoPath: string,
  segmentPath: string
): void {
  if (stat?.isSymbolicLink()) {
    throw configError('Resolved repo path contains a symbolic-link segment.', undefined, {
      taskRoot,
      repoPath,
      segmentPath
    });
  }
  if (!stat?.isDirectory()) {
    throw configError('Resolved repo path contains a non-directory segment.', undefined, {
      taskRoot,
      repoPath,
      segmentPath
    });
  }
}

export async function ensureRepoParentDirectories(taskRoot: string, repoPath: string): Promise<string> {
  resolveRepoPath(taskRoot, repoPath);
  const segments = repoPath.split('/');
  for (let length = 1; length < segments.length; length += 1) {
    resolveRepoPath(taskRoot, repoPath);
    const segmentPath = path.join(taskRoot, ...segments.slice(0, length));
    let stat = lstatSync(segmentPath, { throwIfNoEntry: false });
    if (!stat) {
      await fs.mkdir(segmentPath);
      stat = lstatSync(segmentPath, { throwIfNoEntry: false });
    }
    assertRepoDirectorySegment(stat, taskRoot, repoPath, segmentPath);
  }
  return resolveRepoPath(taskRoot, repoPath);
}

function runtimeRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function repoWorkingPath(taskRoot: string, repo: ManifestRepo): string {
  const materialization = runtimeRecord(repo.runtime.materialization);
  if (materializationType(repo) === 'dangerously-cursor-source') {
    if (materialization.type !== 'dangerously-cursor-source' || typeof materialization.source_path !== 'string') {
      throw configError('Dangerously cursor source repo is missing its source path.', undefined, {
        taskRoot,
        repoPath: repo.path,
        materializationType: materialization.type,
        materialization
      });
    }
    return sourceMaterializationPath(repo) as string;
  }
  return resolveRepoPath(taskRoot, repo.path);
}
