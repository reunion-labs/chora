import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { configError } from './errors.js';
import { ensureDir, removeTree, writeJson } from './fsutil.js';
import { manifestRepoSchema } from './manifest.js';
import type { ManifestRepo } from './types.js';

// A restore point is the record `remove-repo` leaves for a removed repository
// checkout: everything `restore-repo` needs to bring it back. Points live under
// <taskRoot>/context/restore-points/<repo>/<pointId>/, so `end` archives them
// together with the rest of context/.

export const RESTORE_POINT_FILE = 'restore-point.json';
export const RESTORE_POINT_STAGING_PREFIX = '.staging-';

const RESTORE_POINT_ID = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;

export function isRestorePointId(value: string): boolean {
  return RESTORE_POINT_ID.test(value);
}

export const RESTORE_POINT_STATES = ['prepared', 'removing', 'removed', 'restoring', 'restored', 'discarded'] as const;
export type RestorePointState = (typeof RESTORE_POINT_STATES)[number];

// Files named inside a point are read back by restore-repo, so they must stay
// inside the point's own directory.
const pointRelativePath = z
  .string()
  .min(1)
  .refine((value) => !path.isAbsolute(value) && !value.split('/').includes('..'), 'Path must be relative to the restore point.');

const timestamp = z.string().min(1).nullable();

const restorePointSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(RESTORE_POINT_ID),
    taskId: z.string().min(1),
    repo: z.string().regex(/^[A-Za-z0-9._-]+$/),
    state: z.enum(RESTORE_POINT_STATES),
    createdAt: z.string().min(1),
    removedAt: timestamp,
    restoredAt: timestamp,
    discardedAt: timestamp,
    force: z.boolean(),
    // `worktree`, or the type of the checkout provider that owned the repository.
    backend: z.string().min(1),
    manifestEntry: manifestRepoSchema,
    checkout: z.object({ path: z.string().min(1), present: z.boolean() }).strict(),
    head: z.object({ branch: z.string().nullable(), sha: z.string().nullable() }).strict(),
    branches: z.array(z.object({ name: z.string().min(1), sha: z.string().min(1) }).strict()),
    bundle: z
      .object({ file: pointRelativePath, refs: z.array(z.string()), commits: z.number().int().nonnegative() })
      .strict()
      .nullable(),
    snapshot: z
      .object({
        indexPatch: pointRelativePath.nullable(),
        worktreePatch: pointRelativePath.nullable(),
        files: z.array(z.string().min(1)),
        intentToAdd: z.array(z.string().min(1))
      })
      .strict()
      .nullable(),
    // Standalone clones only (a worktree's stashes live in the shared mirror): `git stash list` order, newest first.
    stashes: z.array(z.object({ sha: z.string().min(1), message: z.string() }).strict()),
    // Standalone clones only: contents of info/sparse-checkout, null when absent or for a worktree.
    sparseCheckout: z.string().nullable(),
    status: z.array(z.string()),
    discarded: z.array(z.string()),
    trashPath: z.string().min(1).nullable()
  })
  .strict();

export type RestorePoint = Omit<z.infer<typeof restorePointSchema>, 'manifestEntry'> & { manifestEntry: ManifestRepo };

export function restorePointsRoot(taskRoot: string): string {
  return path.join(taskRoot, 'context', 'restore-points');
}

function repoDirectory(taskRoot: string, repo: string): string {
  return path.join(restorePointsRoot(taskRoot), repo);
}

export function restorePointDirectory(taskRoot: string, repo: string, id: string): string {
  return path.join(repoDirectory(taskRoot, repo), id);
}

// Task-relative form, as reported in results and hints.
export function restorePointRelativePath(repo: string, id: string): string {
  return `context/restore-points/${repo}/${id}`;
}

// Ids sort in time order: UTC timestamp to the millisecond, then a random suffix.
export function newRestorePointId(now: Date = new Date()): string {
  return `${now.toISOString().replace(/[-:.]/g, '')}-${crypto.randomBytes(4).toString('hex')}`;
}

function parsePoint(value: unknown, file: string): RestorePoint {
  const parsed = restorePointSchema.safeParse(value);
  if (!parsed.success) {
    throw configError('Restore point validation failed.', 'Inspect the restore point file; it must not be edited by hand.', {
      file,
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
    });
  }
  return parsed.data as RestorePoint;
}

async function repoEntries(taskRoot: string, repo: string): Promise<string[]> {
  try {
    return await fs.readdir(repoDirectory(taskRoot, repo));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

async function pointIds(taskRoot: string, repo: string): Promise<string[]> {
  return (await repoEntries(taskRoot, repo)).filter((name) => !name.startsWith(RESTORE_POINT_STAGING_PREFIX)).sort();
}

export async function readRestorePoint(taskRoot: string, repo: string, id: string): Promise<RestorePoint> {
  const file = path.join(restorePointDirectory(taskRoot, repo, id), RESTORE_POINT_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    throw configError('Restore point cannot be read.', 'Inspect the restore point directory.', {
      file,
      error: (error as Error).message
    });
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw configError('Restore point is not valid JSON.', 'Inspect the restore point file.', { file, error: (error as Error).message });
  }
  const point = parsePoint(value, file);
  if (point.id !== id || point.repo !== repo) {
    throw configError('Restore point does not match its directory.', 'Inspect the restore point file.', { file, id: point.id, repo: point.repo });
  }
  return point;
}

// The newest point of a repository, or null when it never had one.
export async function latestRestorePoint(taskRoot: string, repo: string): Promise<RestorePoint | null> {
  const ids = await pointIds(taskRoot, repo);
  return ids.length === 0 ? null : readRestorePoint(taskRoot, repo, ids[ids.length - 1]);
}

// The point appears under its final name only when complete: it is built in a
// sibling .staging-<id> directory and renamed, so readers never see a partial one.
export async function createRestorePoint(
  taskRoot: string,
  point: RestorePoint,
  populate: (directory: string) => Promise<void>
): Promise<void> {
  const final = restorePointDirectory(taskRoot, point.repo, point.id);
  const staging = path.join(repoDirectory(taskRoot, point.repo), `${RESTORE_POINT_STAGING_PREFIX}${point.id}`);
  await removeTree(staging);
  await ensureDir(staging);
  try {
    await populate(staging);
    await writeJson(path.join(staging, RESTORE_POINT_FILE), parsePoint(point, staging));
    await fs.rename(staging, final);
  } catch (error) {
    await removeTree(staging);
    throw error;
  }
}

// Leftovers of an interrupted creation; call while holding the workspace lock.
export async function removeStagingDirectories(taskRoot: string, repo: string): Promise<void> {
  for (const name of (await repoEntries(taskRoot, repo)).filter((item) => item.startsWith(RESTORE_POINT_STAGING_PREFIX))) {
    await removeTree(path.join(repoDirectory(taskRoot, repo), name));
  }
}

// Atomic rewrite of an existing point's record.
export async function saveRestorePoint(taskRoot: string, point: RestorePoint): Promise<void> {
  const file = path.join(restorePointDirectory(taskRoot, point.repo, point.id), RESTORE_POINT_FILE);
  await writeJson(file, parsePoint(point, file));
}

export async function transitionRestorePoint(taskRoot: string, point: RestorePoint, state: RestorePointState): Promise<void> {
  const now = new Date().toISOString();
  point.state = state;
  if (state === 'removed') {
    point.removedAt = now;
  } else if (state === 'restored') {
    point.restoredAt = now;
  } else if (state === 'discarded') {
    point.discardedAt = now;
  }
  await saveRestorePoint(taskRoot, point);
}

export interface RestorePointHint {
  repo: string;
  restorePointId: string;
  removedAt: string | null;
  path: string;
  hint: string;
}

// For add-repo: a repository that was removed from this workspace comes back as
// a new checkout, not as the removed one.
export async function restorePointHints(taskRoot: string, repos: string[]): Promise<RestorePointHint[]> {
  const hints: RestorePointHint[] = [];
  for (const repo of repos) {
    // A hint is advice; an unreadable restore point must never make add-repo fail.
    const point = await latestRestorePoint(taskRoot, repo).catch(() => null);
    if (point?.state === 'removed') {
      hints.push({
        repo,
        restorePointId: point.id,
        removedAt: point.removedAt,
        path: restorePointRelativePath(repo, point.id),
        hint: `add-repo created a new checkout of ${repo}; it did not restore the removed one. To get the removed one back, run remove-repo --repo ${repo} for the new checkout, then restore-repo --repo ${repo} --restore-point ${point.id}; or skip add-repo and run restore-repo --repo ${repo} directly.`
      });
    }
  }
  return hints;
}
