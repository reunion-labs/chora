import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeManifest } from './manifest.js';
import { activeChildTasks, activeTasks, findActiveTaskById, taskRef } from './task-relations.js';
import type { Manifest } from './types.js';

let base: string;
let root: string;
let tasks: string;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-relations-'));
  root = path.join(base, 'root');
  tasks = path.join(root, 'tasks');
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

function manifest(id: string, parentId?: string): Manifest {
  return {
    schema_version: 3,
    task: { id, slug: `slug-${id}`, workspace_name: null, created_at: '2026-10-15T00:00:00.000Z', ...(parentId ? { parent_id: parentId } : {}) },
    defaults: { freshness_window_seconds: 300 },
    repos: {}
  };
}

async function task(name: string, value: Manifest): Promise<string> {
  const taskRoot = path.join(tasks, name);
  await writeManifest(taskRoot, value);
  return taskRoot;
}

async function rawManifest(name: string, text: string): Promise<void> {
  await fs.mkdir(path.join(tasks, name, 'context'), { recursive: true });
  await fs.writeFile(path.join(tasks, name, 'context', 'manifest.yaml'), text);
}

describe('task relations', () => {
  it('finds nothing when the root has no tasks directory', async () => {
    await expect(activeTasks(root)).resolves.toEqual([]);
    await expect(findActiveTaskById(root, 'p1')).resolves.toBeNull();
    await expect(activeChildTasks(root, 'p1')).resolves.toEqual([]);
  });

  it('lists readable task directories by name and skips entries whose identity cannot be trusted', async () => {
    const childRoot = await task('task-a-child', manifest('c1', 'p1'));
    const parentRoot = await task('task-b-parent', manifest('p1'));
    const otherRoot = await task('task-c-other', manifest('o1', 'x1'));
    await task('task-d-gone.terminating-1760486400000', manifest('t1', 'p1'));
    await fs.mkdir(path.join(tasks, 'task-e-empty'));
    await rawManifest('task-f-invalid', 'schema_version: 3\ntask: {}\n');
    await rawManifest('task-g-yaml', 'task: [unclosed\n');
    await fs.writeFile(path.join(tasks, 'task-h-file'), 'not a task');
    await fs.symlink(childRoot, path.join(tasks, 'task-i-link'));

    expect((await activeTasks(root)).map((entry) => [entry.name, entry.root, entry.manifest.task.id])).toEqual([
      ['task-a-child', childRoot, 'c1'],
      ['task-b-parent', parentRoot, 'p1'],
      ['task-c-other', otherRoot, 'o1']
    ]);
    expect((await activeChildTasks(root, 'p1')).map(taskRef)).toEqual([{ id: 'c1', slug: 'slug-c1', name: 'task-a-child', root: childRoot }]);
    await expect(activeChildTasks(root, 'c1')).resolves.toEqual([]);
    const parent = await findActiveTaskById(root, 'p1');
    expect(parent && taskRef(parent)).toEqual({ id: 'p1', slug: 'slug-p1', name: 'task-b-parent', root: parentRoot });
    await expect(findActiveTaskById(root, 't1')).resolves.toBeNull();
    await expect(findActiveTaskById(root, 'missing')).resolves.toBeNull();
  });

  it('treats an id that more than one task directory carries as not active, while its children stay visible', async () => {
    await task('task-p-one', manifest('p1'));
    await task('task-p-copy', manifest('p1'));
    await task('task-c-one', manifest('c1', 'p1'));
    await expect(findActiveTaskById(root, 'p1')).resolves.toBeNull();
    expect((await activeChildTasks(root, 'p1')).map((entry) => entry.name)).toEqual(['task-c-one']);
  });
});
