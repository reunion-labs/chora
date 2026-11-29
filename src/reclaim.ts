import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { exists, removeTree } from './fsutil.js';
import { rootPaths } from './paths.js';

// Infix stamped into a directory name to mark it as a torn-down sentinel.
// `end --execute` renames the task root and archive staging to `*.terminating-*`
// as the atomic commit point of teardown; once renamed, the entry is logically
// gone and every command (ls, resolveTask, findTaskRootsBySlug,
// activeMirrorReferences) ignores it. The slow recursive unlink that frees the
// disk is decoupled from that rename.
export const TERMINATING_INFIX = '.terminating-';

export type ReclaimMode = 'background' | 'sync';

export function isTerminatingName(name: string): boolean {
  return name.includes(TERMINATING_INFIX);
}

// Reclaim a sentinel directory's disk in a detached background process so the
// foreground command returns as soon as the task is logically gone. The child is
// detached and unref'd so it outlives this process; its stdio is discarded. An
// interrupted reclaim (machine sleep, kill, missing `rm`) leaves the sentinel
// behind for `reapTerminating` to clean up on the next `gc`.
export function spawnBackgroundReclaim(target: string): number | null {
  const child = spawn('rm', ['-rf', target], { detached: true, stdio: 'ignore' });
  /* c8 ignore next 3 -- 'error' fires only when `rm` is missing from PATH; the gc reaper and --reclaim-sync fallback both recover the lingering sentinel, so this path is not reproducible in userland tests. */
  child.on('error', () => undefined);
  child.unref();
  /* c8 ignore next -- Node assigns a pid for a successfully spawned detached child; the null fallback guards a spawn that failed synchronously. */
  return child.pid ?? null;
}

// Synchronously remove every leftover `*.terminating-*` sentinel under tasks/ and
// archive/. This is the safety net that reclaims sentinels left by interrupted
// background reclaims or crashes mid-teardown, and the worker behind `chora
// gc`. It is idempotent: a second run over an already-clean root reaps nothing.
export async function reapTerminating(root: string): Promise<{ reaped: string[] }> {
  const { tasks, archive } = rootPaths(root);
  const reaped: string[] = [];
  for (const dir of [tasks, archive]) {
    if (!(await exists(dir))) {
      continue;
    }
    for (const entry of await fs.readdir(dir)) {
      if (!isTerminatingName(entry)) {
        continue;
      }
      const target = path.join(dir, entry);
      await removeTree(target);
      reaped.push(target);
    }
  }
  return { reaped };
}
