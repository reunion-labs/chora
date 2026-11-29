// Hook-specific subprocess helpers. Like shell.ts, this is a command runner
// boundary: callers supply argv and never construct shell command strings.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { productEnv } from './distribution.js';
import { validationError } from './errors.js';
import { HOOK_EXECUTABLE_HINT, hookExecutableProblem } from './hooks-executable.js';
import type { FileHandle } from 'node:fs/promises';

export async function spawnHookWorker(command: string, args: string[], cwd: string): Promise<number> {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', cwd });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(child.pid!); });
  });
}

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function runHookProcess(command: string, args: string[], options: {
  cwd: string; contextPath: string; stdoutPath: string; stderrPath: string; timeoutMs: number; agentRequestPath?: string; agentResultPath?: string;
}): Promise<{ exitCode: number; timedOut: boolean; error: string | null }> {
  // Checked immediately before spawn: planning checked the same program, but it
  // may have changed since.
  const problem = process.platform === 'win32' ? null : await hookExecutableProblem(command);
  if (problem) throw validationError(`Hook executable cannot run directly: ${problem}.`, HOOK_EXECUTABLE_HINT, { executable: command, problem });
  // Direct file descriptors avoid unbounded output buffers and pipes kept alive
  // by grandchildren. Timeout kills the POSIX process group, even if SIGTERM is
  // ignored. Windows kills the direct process; no process-tree guarantee there.
  const stdout = await fs.open(options.stdoutPath, 'a');
  let stderr: FileHandle | undefined;
  try {
    stderr = await fs.open(options.stderrPath, 'a');
    const child = spawn(command, args, { cwd: options.cwd, detached: process.platform !== 'win32',
      // The contract variables are set under the primary prefix and every legacy one.
      env: { ...process.env, ...productEnv('HOOK_CONTEXT', options.contextPath),
        ...(options.agentRequestPath ? { ...productEnv('AGENT_REQUEST', options.agentRequestPath), ...productEnv('AGENT_RESULT', options.agentResultPath as string) } : {}) },
      stdio: ['ignore', stdout.fd, stderr.fd] });
    let timedOut = false;
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) {
          try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); }
          catch { /* The process may have exited immediately before the timer. */ }
        }
      }, options.timeoutMs);
      child.once('error', (error) => { clearTimeout(timer); resolve({ exitCode: 127, timedOut: false, error: error.message }); });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ exitCode: timedOut ? 124 : code ?? 1, timedOut, error: signal });
      });
    });
  } finally {
    await stdout.close();
    if (stderr) await stderr.close();
  }
}
