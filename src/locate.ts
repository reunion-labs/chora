import fs from 'node:fs/promises';
import path from 'node:path';
import { configError } from './errors.js';
import { exists } from './fsutil.js';
import { readManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { isTerminatingName } from './reclaim.js';

// Resolve one active task under this root's tasks/ directory by an exact
// selector: an exact task directory name, or an exact manifest task.id / task.slug.
// Unlike the shared resolveTask, this deliberately rejects arbitrary absolute
// manifest directories, loose directory substrings, terminating sentinels, and
// symlinked entries, so `open` can only ever target a single active workspace
// physically contained in this root.
async function findActiveTaskRoot(root: string, selector: string): Promise<string> {
  const trimmed = selector.trim();
  if (!trimmed) {
    throw configError('Task argument is required.', 'Pass a task id, slug, or exact task directory name.', { selector });
  }
  const tasksDir = rootPaths(root).tasks;
  if (!(await exists(tasksDir))) {
    throw configError(`Task not found: ${trimmed}`, 'No active tasks exist under this root yet.', { selector: trimmed });
  }
  // Anchor containment on the real root, not on tasks/ itself: if <root>/tasks is a
  // symlink that escapes the root, its own realpath would otherwise become a
  // trusted anchor and admit external tasks. Requiring realpath(tasks) to be
  // exactly realpath(root)/tasks rejects that.
  const rootReal = await fs.realpath(root);
  const tasksReal = await fs.realpath(tasksDir);
  if (tasksReal !== path.join(rootReal, 'tasks')) {
    throw configError('Task directory is not contained in this agent root.', 'The root tasks/ directory must be a real directory inside the agent root, not a symlink to elsewhere.', {
      selector: trimmed,
      root: rootReal,
      tasksReal
    });
  }
  // Collect matches keyed by canonical task root so id and slug hits for the same
  // physical task collapse to one, while distinct tasks stay distinct.
  const matchesByCanonical = new Map<string, string>();
  let exactDir: string | null = null;
  for (const entry of await fs.readdir(tasksDir, { withFileTypes: true })) {
    if (isTerminatingName(entry.name)) {
      continue;
    }
    // A normal task root is a real directory. Reject symlinked entries outright so
    // a normal-named symlink cannot alias a terminating sentinel or another active
    // task under a different name.
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    const taskRoot = path.join(tasksDir, entry.name);
    if (!(await exists(path.join(taskRoot, 'context', 'manifest.yaml')))) {
      continue;
    }
    if (entry.name === trimmed) {
      exactDir = taskRoot;
    }
    let manifest;
    try {
      manifest = await readManifest(taskRoot);
    } catch {
      // A malformed manifest cannot establish identity; only an exact directory
      // name can still target it, which is handled above.
      continue;
    }
    // Merge id and slug into one namespace: a selector that matches task A's id and
    // a different task B's slug must be ambiguous, not silently resolved to A.
    if (manifest.task.id === trimmed || manifest.task.slug === trimmed) {
      matchesByCanonical.set(taskRoot, taskRoot);
    }
  }
  // An exact directory name is the most specific, filesystem-unique selector.
  if (exactDir) {
    return exactDir;
  }
  const merged = [...matchesByCanonical.values()];
  if (merged.length === 1) {
    return merged[0];
  }
  if (merged.length > 1) {
    throw configError(`Ambiguous task: ${trimmed}`, 'Pass the exact task directory name.', { selector: trimmed, matches: merged });
  }
  throw configError(`Task not found: ${trimmed}`, 'Pass an exact active task id, slug, or task directory name.', { selector: trimmed });
}



export interface ActiveTaskPaths {
  logicalTaskRoot: string;
  agentRoot: string;
  tasksRoot: string;
  taskRoot: string;
}

// Recheck the selected filesystem entry after discovery; do not turn a path
// string from a listing into a physical-containment assertion.
export async function resolveActiveTask(root: string, selector: string): Promise<ActiveTaskPaths> {
  const logicalTaskRoot = await findActiveTaskRoot(root, selector);
  const tasksDir = rootPaths(root).tasks;
  const [agentRoot, tasksRoot, taskRoot, tasksStat, taskStat] = await Promise.all([
    fs.realpath(root), fs.realpath(tasksDir), fs.realpath(logicalTaskRoot),
    fs.lstat(tasksDir), fs.lstat(logicalTaskRoot)
  ]);
  if (!tasksStat.isDirectory() || !taskStat.isDirectory() ||
      tasksRoot !== path.join(agentRoot, 'tasks') ||
      taskRoot !== path.join(tasksRoot, path.basename(logicalTaskRoot))) {
    throw configError('Task directory changed or is not contained in this agent root.',
      'Use a real active task directory; tasks/ and task entries must not be symlinks.', { selector });
  }
  return { logicalTaskRoot, agentRoot, tasksRoot, taskRoot };
}

export interface LocateResult {
  schemaVersion: 1;
  selector: string;
  platform: NodeJS.Platform;
  agentRoot: string;
  tasksRoot: string;
  taskRoot: string;
  taskName: string;
  task: { id: string; slug: string; workspaceName: string | null };
}

export async function locateTask(root: string, selector: string): Promise<LocateResult> {
  const resolved = await resolveActiveTask(root, selector);
  const manifest = await readManifest(resolved.logicalTaskRoot);
  return {
    schemaVersion: 1,
    selector: selector.trim(),
    platform: process.platform,
    agentRoot: resolved.agentRoot,
    tasksRoot: resolved.tasksRoot,
    taskRoot: resolved.taskRoot,
    taskName: path.basename(resolved.taskRoot),
    task: { id: manifest.task.id, slug: manifest.task.slug, workspaceName: manifest.task.workspace_name }
  };
}
