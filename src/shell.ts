import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { gitError } from './errors.js';

// Node's spawnSync default maxBuffer is 1 MiB. A command that walks a large
// repository (e.g. `git status` over a big ignored tree) can exceed that, in
// which case spawnSync kills the child and reports a null status that callers
// would misread as a command failure. Raise the ceiling well above any realistic
// git query output as defense-in-depth against that ENOBUFS misclassification.
const MAX_OUTPUT_BUFFER_BYTES = 64 * 1024 * 1024;

export interface RunResult {
  stdout: string;
  stderr: string;
  status: number;
  // Absent for normal results to preserve existing runner result shapes.
  outputLimitExceeded?: true;
}

export interface RunOptions {
  cwd?: string;
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
  maxBufferBytes?: number;
}

export function run(command: string, args: string[], options: RunOptions = {}): RunResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
    input: options.input,
    timeout: options.timeoutMs,
    maxBuffer: options.maxBufferBytes ?? MAX_OUTPUT_BUFFER_BYTES
  });
  const stdout = result.stdout || '';
  const outputLimitExceeded = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS';
  const timedOut = !outputLimitExceeded && (result as { signal?: string | null }).signal === 'SIGTERM' && Boolean(options.timeoutMs);
  const stderrParts = [result.stderr || '', result.error?.message || ''];
  if (timedOut) {
    stderrParts.push(`timeout after ${options.timeoutMs}ms`);
  }
  const stderr = stderrParts.filter(Boolean).join('\n').trim() || result.stderr || '';
  const status = result.status ?? (timedOut ? 124 : 1);
  if (!options.allowFailure && status !== 0) {
    throw gitError(`${command} ${args.join(' ')} failed`, stderr.trim() || stdout.trim(), {
      command,
      args,
      cwd: options.cwd,
      status,
      stdout,
      stderr,
      timedOut,
      ...(outputLimitExceeded ? { outputLimitExceeded: true } : {})
    });
  }
  return { stdout, stderr, status, ...(outputLimitExceeded ? { outputLimitExceeded: true as const } : {}) };
}

export interface RunLoggedOptions extends RunOptions {
  stdoutFile: string;
  stderrFile: string;
}

export async function runLogged(command: string, args: string[], options: RunLoggedOptions): Promise<RunResult> {
  await fsp.mkdir(path.dirname(options.stdoutFile), { recursive: true });
  await fsp.mkdir(path.dirname(options.stderrFile), { recursive: true });
  const stdoutStream = fs.createWriteStream(options.stdoutFile, { flags: 'a' });
  const stderrStream = fs.createWriteStream(options.stderrFile, { flags: 'a' });
  let stdout = '';
  let stderr = '';
  let settled = false;
  let timedOut = false;
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let timeoutHandle: NodeJS.Timeout | null = null;
  if (options.timeoutMs && options.timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      const note = `timeout after ${options.timeoutMs}ms\n`;
      stderr += note;
      stderrStream.write(note);
      child.kill('SIGTERM');
    }, options.timeoutMs);
  }

  child.stdout.on('data', (chunk: Buffer) => {
    const value = chunk.toString();
    stdout += value;
    stdoutStream.write(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    const value = chunk.toString();
    stderr += value;
    stderrStream.write(chunk);
  });

  const status = await new Promise<number>((resolve) => {
    child.on('error', (error) => {
      /* c8 ignore next 3 -- Defensive guard for rare duplicate child events. */
      if (settled) {
        return;
      }
      settled = true;
      stderr += error.message;
      stderrStream.write(error.message);
      resolve(127);
    });
    child.on('close', (code) => {
      /* c8 ignore next 3 -- Defensive guard for rare duplicate child events. */
      if (settled) {
        return;
      }
      settled = true;
      if (timedOut) {
        resolve(124);
        return;
      }
      /* c8 ignore next -- Node may report null for signal-only exits; normal test processes return a numeric code. */
      resolve(code ?? 1);
    });
  });

  if (timeoutHandle) {
    clearTimeout(timeoutHandle);
  }
  await new Promise<void>((resolve) => stdoutStream.end(resolve));
  await new Promise<void>((resolve) => stderrStream.end(resolve));

  if (!options.allowFailure && status !== 0) {
    throw gitError(`${command} ${args.join(' ')} failed`, stderr.trim() || stdout.trim(), {
      command,
      args,
      cwd: options.cwd,
      status,
      stdout,
      stderr,
      timedOut
    });
  }
  return { stdout, stderr, status };
}

export function git(args: string[], cwd?: string, allowFailure = false): RunResult {
  return run('git', args, { cwd, allowFailure });
}

// Detached updater children must survive their caller and have a bounded process
// group lifetime, including npm descendants. No shell interpolation is used.
export function spawnDetached(command: string, args: string[], options: RunOptions = {}): void {
  const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, detached: true, stdio: 'ignore' });
  child.on('error', () => { /* The next invocation/status can retry a spawn failure. */ });
  child.unref();
}
export async function runBounded(command: string, args: string[], options: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', timedOut = false;
    const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = options.timeoutMs && options.timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
    }, options.timeoutMs) : undefined;
    child.stdout.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-MAX_OUTPUT_BUFFER_BYTES); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-MAX_OUTPUT_BUFFER_BYTES); });
    child.on('error', (error) => { clearTimeout(timer); resolve({ stdout, stderr: error.message, status: 127 }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr: timedOut ? 'Update subprocess timeout.' : stderr, status: timedOut ? 124 : (code ?? 1) }); });
  });
}
