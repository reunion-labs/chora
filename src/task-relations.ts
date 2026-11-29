import fs from 'node:fs/promises';
import path from 'node:path';
import { exists } from './fsutil.js';
import { readManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { TERMINATING_INFIX } from './reclaim.js';
import type { Manifest } from './types.js';

export interface ActiveTask {
  name: string;
  root: string;
  manifest: Manifest;
}

export interface TaskRef {
  id: string;
  slug: string;
  name: string;
  root: string;
}

export function taskRef(task: ActiveTask): TaskRef {
  return { id: task.manifest.task.id, slug: task.manifest.task.slug, name: task.name, root: task.root };
}

// Parent/child relations are derived from the active manifests only; the parent
// keeps no child list. A manifest that cannot be read proves no relation, so it
// is skipped instead of failing every command that looks for relatives.
export async function activeTasks(root: string): Promise<ActiveTask[]> {
  const tasksDir = rootPaths(root).tasks;
  if (!(await exists(tasksDir))) {
    return [];
  }
  const tasks: ActiveTask[] = [];
  const entries = (await fs.readdir(tasksDir, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.includes(TERMINATING_INFIX)) {
      continue;
    }
    const taskRoot = path.join(tasksDir, entry.name);
    try {
      tasks.push({ name: entry.name, root: taskRoot, manifest: await readManifest(taskRoot) });
    } catch {
      // Missing or malformed manifest: not a task whose identity can be trusted.
    }
  }
  return tasks;
}

// Task ids are random, so more than one match only happens when a task directory
// was copied by hand; such a parent is treated as not active.
export async function findActiveTaskById(root: string, id: string): Promise<ActiveTask | null> {
  const matches = (await activeTasks(root)).filter((task) => task.manifest.task.id === id);
  return matches.length === 1 ? matches[0] : null;
}

export async function activeChildTasks(root: string, parentId: string): Promise<ActiveTask[]> {
  return (await activeTasks(root)).filter((task) => task.manifest.task.parent_id === parentId);
}
