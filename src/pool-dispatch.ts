import { accessSync, constants as fsConstants } from 'node:fs';
import os from 'node:os';
import { ensureDir } from './fsutil.js';
import { fillPool, poolFillRunning, type PoolRepoFill } from './pool-fill.js';
import { poolPaths } from './pool-store.js';
import { spawnDetached } from './shell.js';
import { readProductEnv } from './distribution.js';
import { workerCommand } from './worker-command.js';

const TASKPOLICY = '/usr/sbin/taskpolicy';

function executable(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// The command that runs the pool worker, through the distribution's worker entry
// (see worker-command.ts). On macOS it runs under `taskpolicy -b`, the background
// class: low CPU priority and throttled disk I/O, inherited by every git the
// worker starts, so a refill does not compete with the tasks on the same disk.
// Where taskpolicy is missing, or on another platform, the worker runs as it is
// and only lowers its own CPU priority (see runPoolFillWorker).
export function poolWorkerCommand(options: { moduleUrl?: string; packageRoot?: string; platform?: NodeJS.Platform; taskpolicy?: string } = {}): {
  command: string;
  args: string[];
} {
  const node = workerCommand('pool', options);
  const taskpolicy = options.taskpolicy ?? TASKPOLICY;
  if ((options.platform ?? process.platform) === 'darwin' && executable(taskpolicy)) {
    return { command: taskpolicy, args: ['-b', node.command, ...node.args] };
  }
  return node;
}

// Starts one detached worker for each repo that has no live one. Never waits for
// the worker and never fails the caller. A worker that just decided to exit while
// the pool was full can miss an entry claimed in that instant; the next start
// dispatches again.
export async function dispatchPoolWorkers(root: string, repos: string[]): Promise<Array<{ repo: string; status: 'spawned' | 'running' }>> {
  const { command, args } = poolWorkerCommand();
  const dispatched: Array<{ repo: string; status: 'spawned' | 'running' }> = [];
  for (const repo of repos) {
    if (await poolFillRunning(root, repo)) {
      dispatched.push({ repo, status: 'running' });
      continue;
    }
    const { dir } = poolPaths(root, repo);
    await ensureDir(dir);
    spawnDetached(command, [...args, root, repo], { cwd: dir, env: { GIT_TERMINAL_PROMPT: '0' } });
    dispatched.push({ repo, status: 'spawned' });
  }
  return dispatched;
}

// The automatic dispatch after a start, add-repo or pool set. <PREFIX>_POOL_AUTOFILL=0
// turns it off; the explicit `pool fill` is not affected. It never fails its caller.
export async function kickPoolFill(root: string, repos: string[]): Promise<Array<{ repo: string; status: 'spawned' | 'running' }>> {
  if (readProductEnv('POOL_AUTOFILL') === '0') {
    return [];
  }
  try {
    return await dispatchPoolWorkers(root, repos);
  } catch {
    // A refill that cannot be started costs the next claim, never the task being created.
    return [];
  }
}

// The `pool` worker (worker.ts): fills one repo's pool at a low
// CPU priority and records the outcome in the pool's state, which `pool status`
// shows. Nothing is left to report to: the process that started it is gone.
export async function runPoolFillWorker(root: string, repo: string): Promise<PoolRepoFill[]> {
  try {
    os.setPriority(10);
  } catch {
    // Best effort: a worker at normal priority still works.
  }
  return (await fillPool(root, [repo]).catch(() => ({ repos: [] }))).repos;
}
