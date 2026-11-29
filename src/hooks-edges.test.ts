import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CliError } from './errors.js';
import { planHooks } from './hooks-config.js';
import { dispatchHookEvent, executeHookRun, fireHooks, pendingHookResult, prepareHookEvent, retryHook, successfulHookResult } from './hooks.js';
import * as executable from './hooks-executable.js';
import * as processes from './hooks-process.js';
import { assertDurableHookStore, claimRun, listHookRuns, newHookId, readRun, resolveHookRun, saveRun, type HookRun } from './hooks-store.js';
import { acquireHookWorkspaceLock, listHookLocks, unlockHookWorkspace } from './hooks-lock.js';
import { runCli } from './index.js';
import { initRoot } from './init.js';
import { scanRepos, writeRegistry } from './registry.js';
import { git } from './shell.js';
import type { Manifest } from './types.js';

let base: string;
let root: string;
let taskRoot: string;
let repoRoot: string;
let configHome: string;
let manifest: Manifest;
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-hook-edges-'));
  root = path.join(base, 'root'); taskRoot = path.join(root, 'tasks', 'fixture'); repoRoot = path.join(taskRoot, 'repos', 'one'); configHome = path.join(base, 'config');
  await fs.mkdir(path.join(repoRoot, '.chora'), { recursive: true }); await fs.mkdir(configHome);
  vi.stubEnv('CHORA_CONFIG_HOME', configHome);
  manifest = { schema_version: 3, task: { id: 'edge-task', slug: 'fixture', workspace_name: null, created_at: new Date().toISOString() }, defaults: { freshness_window_seconds: 300 },
    repos: { one: { source: { canonical: 'local:edge', value: repoRoot, type: 'local_path', preference: 'local-first', git_url: null, local_path: repoRoot }, cache: path.join(base, 'mirror'), path: 'repos/one', base_ref: 'main', base_ref_resolved_sha: null,
      task_branch: 'task/edge', read_only: false, runtime: { checkout: { type: 'full' }, materialization: { type: 'worktree' } }, fetch: { last_at: null, last_status: 'unfetched' } } } };
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(base, { recursive: true, force: true }); });
async function configure(extra: Record<string, unknown> = {}, script: string | Buffer = 'process.exit(0);') {
  await fs.writeFile(path.join(repoRoot, 'script.mjs'), script); await fs.chmod(path.join(repoRoot, 'script.mjs'), 0o755);
  await fs.writeFile(path.join(repoRoot, '.chora/hooks.json'), JSON.stringify({ schema_version: 1, hooks: [{ id: 'edge', events: ['workspace.create.after'], enabled: true, script: 'script.mjs', interpreter: process.execPath, ...extra }] }));
}
async function prepared(extra: Record<string, unknown> = {}, script: string | Buffer = 'process.exit(0);') {
  await configure(extra, script);
  const event = await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.after', { operation: 'create' });
  return { event, run: await readRun(root, event.runIds[0]) };
}
const notNative = process.platform === 'darwin' ? 'not a Mach-O executable' : 'not an ELF executable';
async function tool(name: string, contents: string | Buffer): Promise<string> {
  await fs.mkdir(path.join(base, 'tools'), { recursive: true });
  const file = path.join(base, 'tools', name);
  await fs.writeFile(file, contents); await fs.chmod(file, 0o755);
  return file;
}
// A valid ELF header for this CPU whose program header entries are 0 bytes, so
// the kernel refuses it with ENOEXEC, followed by shell text.
function lookalike(trailer: string): Buffer {
  const machine = { arm: 40, arm64: 183, ia32: 3, ppc64: 21, riscv64: 243, s390x: 22, x64: 62 }[process.arch as 'x64'];
  const wide = process.arch !== 'arm' && process.arch !== 'ia32', le = os.endianness() === 'LE', header = Buffer.alloc(wide ? 64 : 52);
  header.set([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, le ? 1 : 2, 1]);
  for (const [at, value] of [[16, 2], [18, machine]]) if (le) header.writeUInt16LE(value, at); else header.writeUInt16BE(value, at);
  if (process.arch === 'arm') header.writeUInt32LE(0x05000000, 36);
  return Buffer.concat([header, Buffer.from(trailer)]);
}
const malformedTable = process.platform === 'darwin' ? notNative : 'an ELF program with a malformed program header table';
async function rejection(promise: Promise<unknown>): Promise<CliError> {
  return promise.then(() => { throw new Error('Expected a rejection'); }, (error: CliError) => error);
}
async function absent(file: string) { await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' }); }
async function queued(run: HookRun, changes: Partial<HookRun> = {}) { await saveRun(root, { ...run, status: 'queued', ...changes }); return executeHookRun(root, run.id); }

it('fails closed for a corrupt/missing execution snapshot and a corrupt disabled record', async () => {
  const missing = await prepared(); await fs.unlink(path.join(missing.run.snapshotRoot, '.chora/hooks.json'));
  expect(await queued(missing.run)).toMatchObject({ status: 'failed', error: 'Hook snapshot integrity check failed.' });
  const changed = await prepared(); await fs.appendFile(path.join(changed.run.snapshotRoot, 'script.mjs'), '// changed');
  expect(await queued(changed.run)).toMatchObject({ status: 'failed', error: 'Hook snapshot integrity check failed.' });
  const disabled = await prepared();
  expect(await queued(disabled.run, { hook: { ...disabled.run.hook, enabled: false } })).toMatchObject({ status: 'failed', error: 'Disabled Hooks never run.' });
  const noInterpreter = await prepared();
  expect(await queued(noInterpreter.run, { interpreterPath: null })).toMatchObject({ status: 'failed', error: 'Hook interpreter is unavailable.' });
  await expect(retryHook(root, missing.run.id, 'missing', false)).rejects.toThrow('integrity');
});

it('executes a direct local executable and persists supervisor heartbeats while a sync Hook runs', async () => {
  const direct = await prepared({ interpreter: undefined }, '#!/bin/sh\nprintf direct-output\n');
  const summary = await dispatchHookEvent(root, direct.event, successfulHookResult);
  expect(summary.runs[0].status).toBe('succeeded');
  expect(await fs.readFile(direct.run.stdoutPath, 'utf8')).toBe('direct-output');
  const slow = await prepared({}, 'await new Promise(resolve => setTimeout(resolve, 1150));');
  await dispatchHookEvent(root, slow.event, successfulHookResult);
  const observed = await readRun(root, slow.run.id);
  expect(observed.status).toBe('succeeded');
  expect(Date.parse(observed.heartbeatAt!)).toBeGreaterThan(Date.parse(observed.startedAt!));
});

it('records async worker spawn failure without veto and does not dispatch later sync Hooks after veto', async () => {
  await fs.writeFile(path.join(configHome, 'script.mjs'), 'process.exit(12);');
  const configFile = path.join(configHome, 'hooks.json');
  const first = { id: 'first', enabled: true, events: ['workspace.create.before'], script: 'script.mjs', interpreter: process.execPath, mode: 'async' };
  await fs.writeFile(configFile, JSON.stringify({ schema_version: 1, hooks: [first] }));
  const event = await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' });
  const spawn = vi.spyOn(processes, 'spawnHookWorker').mockRejectedValueOnce(new Error('spawn denied'));
  expect(await dispatchHookEvent(root, event, pendingHookResult)).toMatchObject({ veto: false, runs: [{ status: 'failed', error: 'spawn denied' }] }); spawn.mockRestore();
  await fs.writeFile(configFile, JSON.stringify({ schema_version: 1, hooks: [{ ...first, mode: 'sync' }, { ...first, id: 'second', mode: 'sync' }] }));
  const syncEvent = await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' });
  expect(await dispatchHookEvent(root, syncEvent, pendingHookResult)).toMatchObject({ veto: true, runs: [{ status: 'failed' }, { status: 'prepared' }] });
  expect((await resolveHookRun(root, syncEvent.runIds[1], 'not dispatched after veto', true)).status).toBe('abandoned');
});

it('does not hide filesystem errors while resolving durable state, claiming or listing', async () => {
  const realpath = vi.spyOn(fs, 'realpath').mockRejectedValueOnce(Object.assign(new Error('realpath denied'), { code: 'EACCES' }));
  await expect(assertDurableHookStore(root, taskRoot)).rejects.toThrow('realpath denied'); realpath.mockRestore();
  const { event, run } = await prepared();
  const readdir = vi.spyOn(fs, 'readdir').mockRejectedValueOnce(Object.assign(new Error('readdir denied'), { code: 'EACCES' }));
  await expect(listHookRuns(root)).rejects.toThrow('readdir denied'); readdir.mockRestore();
  const mkdir = fs.mkdir.bind(fs);
  const claimFailure = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
    if (String(args[0]).endsWith(`/claims/${run.id}`) || String(args[0]).endsWith(`/event-claims/${event.id}`)) throw Object.assign(new Error('claim denied'), { code: 'EACCES' });
    return mkdir(...args);
  });
  await expect(claimRun(root, run.id)).rejects.toThrow('claim denied');
  await expect(dispatchHookEvent(root, event, successfulHookResult)).rejects.toThrow('claim denied'); claimFailure.mockRestore();
  expect(await processes.spawnHookWorker('/chora-fixture-missing', [], base).catch((error: Error) => error.message)).toContain('ENOENT');
});

it('rejects retry tool disappearance and a changed interpreter link into the task', async () => {
  const tool = path.join(base, 'tool'); await fs.symlink(process.execPath, tool);
  const first = await prepared({ interpreter: tool }, 'process.exit(2);');
  await dispatchHookEvent(root, first.event, successfulHookResult);
  await fs.unlink(tool);
  await expect(retryHook(root, first.run.id, 'tool-gone', false)).rejects.toThrow('interpreter is unavailable');
  const inside = path.join(taskRoot, 'tool'); await fs.writeFile(inside, '#!/bin/sh\nexit 0'); await fs.chmod(inside, 0o755); await fs.symlink(inside, tool);
  await expect(retryHook(root, first.run.id, 'inside', false)).rejects.toThrow('interpreter must live outside');
});

it('makes reservation failures explicit and never dispatches the losing concurrent retry key', async () => {
  const first = await prepared({}, 'process.exit(2);'); await dispatchHookEvent(root, first.event, successfulHookResult);
  const link = vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error('reservation denied'), { code: 'EACCES' }));
  await expect(retryHook(root, first.run.id, 'denied', false)).rejects.toThrow('reservation denied'); link.mockRestore();
  expect((await listHookRuns(root)).some((run) => run.status === 'prepared')).toBe(false);
  const orphan = (await listHookRuns(root)).find((run) => run.retryOf === first.run.id)!;
  expect(orphan.status).toBe('abandoned');
  await expect(retryHook(root, orphan.id, 'orphan-fork', true)).rejects.toMatchObject({ message: expect.stringContaining('does not own'), details: { runId: first.run.id } });
  const competing = await prepared({}, 'process.exit(2);'); await dispatchHookEvent(root, competing.event, successfulHookResult);
  // Delay both read phases at the atomic reservation boundary so different keys
  // truly compete, rather than one seeing an already completed reservation.
  const realLink = fs.link.bind(fs); let arrived = 0; let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const competingLink = vi.spyOn(fs, 'link').mockImplementation(async (...args) => { arrived++; if (arrived === 2) release(); await barrier; return realLink(...args); });
  const results = await Promise.allSettled([retryHook(root, competing.run.id, 'one', false), retryHook(root, competing.run.id, 'two', false)]);
  competingLink.mockRestore();
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
  expect(rejected.reason.message).toContain('concurrent retry');
  expect((await listHookRuns(root)).some((run) => run.status === 'prepared')).toBe(false);
  const loser = (await listHookRuns(root)).find((run) => run.retryOf === competing.run.id && run.status === 'abandoned')!;
  const winner = (results.find((result) => result.status === 'fulfilled') as PromiseFulfilledResult<HookRun>).value;
  await expect(retryHook(root, loser.id, 'loser-fork', true)).rejects.toMatchObject({ message: expect.stringContaining('does not own'), details: { runId: winner.id, parentRunId: competing.run.id } });
});

it('exposes a real interrupted async supervisor as unknown without replaying its process', async () => {
  const childPidFile = path.join(base, 'child.pid');
  const { event, run } = await prepared({ mode: 'async', cwd: 'repo', args: [childPidFile], timeout_ms: 5000 },
    "import fs from 'node:fs';\nfs.writeFileSync(process.argv[2],String(process.pid));\nsetInterval(()=>{},1000);");
  await dispatchHookEvent(root, event, successfulHookResult);
  let childPid: number | null = null;
  let supervisor: number | null = null;
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = await readRun(root, run.id); supervisor = state.pid;
      const contents = await fs.readFile(childPidFile, 'utf8').catch(() => '');
      if (contents) { childPid = Number(contents); break; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(childPid).not.toBeNull(); expect(supervisor).not.toBeNull();
    process.kill(supervisor!, 'SIGKILL');
    for (let attempt = 0; attempt < 100 && processes.processAlive(supervisor!); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await readRun(root, run.id)).status).toBe('unknown');
    expect(await listHookRuns(root)).toHaveLength(1);
  } finally {
    if (childPid) { try { process.kill(-childPid, 'SIGKILL'); } catch { /* fixture exited before cleanup */ } }
  }
  await resolveHookRun(root, run.id, 'terminated the isolated fixture child group and inspected its effects', true);
  expect((await readRun(root, run.id)).status).toBe('abandoned');
});

it('classifies process signals, missing executables, permission-only liveness and platform timeout strategies', async () => {
  const options = { cwd: base, contextPath: path.join(base, 'context.json'), stdoutPath: path.join(base, 'stdout'), stderrPath: path.join(base, 'stderr'), timeoutMs: 500 };
  await expect(processes.runHookProcess('/fixture-not-installed', [], options)).rejects.toMatchObject({ code: 'VALIDATION_ERROR',
    details: { executable: '/fixture-not-installed', problem: '/fixture-not-installed cannot be read (ENOENT)' } });
  const unlaunchable = await tool('unlaunchable', await fs.readFile('/bin/true')); await fs.chmod(unlaunchable, 0o644);
  expect(await processes.runHookProcess(unlaunchable, [], options)).toMatchObject({ exitCode: 127, timedOut: false, error: expect.stringContaining('EACCES') });
  expect(await processes.runHookProcess(process.execPath, ['-e', "process.kill(process.pid,'SIGTERM')"], options)).toMatchObject({ exitCode: 1, timedOut: false, error: 'SIGTERM' });
  const kill = process.kill.bind(process);
  const eperm = vi.spyOn(process, 'kill').mockImplementationOnce(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
  expect(processes.processAlive(1)).toBe(true); eperm.mockRestore();
  const race = vi.spyOn(process, 'kill').mockImplementationOnce((pid, signal) => { kill(pid, signal); throw Object.assign(new Error('exited'), { code: 'ESRCH' }); });
  expect(await processes.runHookProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { ...options, timeoutMs: 100 })).toMatchObject({ exitCode: 124, timedOut: true }); race.mockRestore();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    expect(await processes.runHookProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { ...options, timeoutMs: 100 })).toMatchObject({ exitCode: 124, timedOut: true });
  } finally { Object.defineProperty(process, 'platform', platform); }
  expect(processes.processAlive(2_147_483_647)).toBe(false);
  expect(newHookId()).toMatch(/^[a-f0-9-]{36}$/);
});

it('closes the stdout descriptor when stderr log creation fails before spawning', async () => {
  const stdoutPath = path.join(base, 'stdout-fd'), stderrPath = path.join(base, 'stderr-fd');
  const file = await fs.open(stdoutPath, 'a'), realOpen = fs.open.bind(fs);
  const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (args[0] === stdoutPath) return file;
    if (args[0] === stderrPath) throw new Error('stderr denied');
    return realOpen(...args);
  });
  await expect(processes.runHookProcess(process.execPath, ['-e', 'process.exit(0)'], {
    cwd: base, contextPath: path.join(base, 'context.json'), stdoutPath, stderrPath, timeoutMs: 100
  })).rejects.toThrow('stderr denied'); open.mockRestore();
  await expect(file.stat()).rejects.toMatchObject({ code: 'EBADF' });
});


it('serializes repo queue publication with teardown and requires explicit stale lock recovery', async () => {
  const first = await prepared({ cwd: 'repo' }, 'process.exit(2);');
  await dispatchHookEvent(root, first.event, successfulHookResult);
  const release = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot);
  const rejected = await retryHook(root, first.run.id, 'during-end', false);
  expect(rejected).toMatchObject({ status: 'failed', error: 'Workspace Hook execution or teardown is locked.' });
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot)).rejects.toThrow('locked');
  const files = await fs.readdir(path.join(root, 'hook-runs/workspace-locks'));
  const lockFile = path.join(root, 'hook-runs/workspace-locks', files[0]);
  const owner = JSON.parse(await fs.readFile(lockFile, 'utf8'));
  await expect(unlockHookWorkspace(root, manifest.task.id, owner.id, '', false)).rejects.toThrow('Explain');
  await expect(unlockHookWorkspace(root, manifest.task.id, 'wrong', 'inspected', false)).rejects.toThrow('does not match');
  await expect(unlockHookWorkspace(root, manifest.task.id, owner.id, 'inspected', true)).rejects.toThrow('still alive');
  await release();
  await expect(unlockHookWorkspace(root, manifest.task.id, owner.id, 'inspected', true)).rejects.toThrow('does not match');
  await fs.writeFile(lockFile, JSON.stringify({ ...owner, pid: 2147483647 }));
  expect(await unlockHookWorkspace(root, manifest.task.id, owner.id, 'owner stopped and effects inspected', false)).toMatchObject({ dryRun: true, removed: false });
  expect(await unlockHookWorkspace(root, manifest.task.id, owner.id, 'owner stopped and effects inspected', true)).toMatchObject({ removed: true });
  expect((await retryHook(root, rejected.id, 'after-end-veto', false)).status).toBe('failed');
  await fs.rm(repoRoot, { recursive: true });
  const afterRemoval = await retryHook(root, (await retryHook(root, rejected.id, 'after-end-veto', false)).id, 'missing-cwd', false);
  expect(afterRemoval.error).toContain('ENOENT');
  const link = vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error('lock denied'), { code: 'EACCES' }));
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot)).rejects.toThrow('lock denied'); link.mockRestore();
});


it('executes a native binary directly and rejects while planning an enabled script the kernel cannot start, never running it through /bin/sh', async () => {
  const direct = await prepared({ interpreter: undefined }, await fs.readFile('/bin/true'));
  expect((await dispatchHookEvent(root, direct.event, successfulHookResult)).runs[0].status).toBe('succeeded');
  await expect(prepared({ interpreter: undefined }, '#!\nprintf implicit-empty-shebang')).rejects.toThrow('nonempty absolute shebang');
  const marker = path.join(base, 'marker'), script = path.join(repoRoot, 'script.mjs'), configPath = path.join(repoRoot, '.chora/hooks.json');
  const machine = process.arch === 'x64' ? 183 : 62, elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, os.endianness() === 'LE' ? 1 : 2, 1]);
  if (os.endianness() === 'LE') { elf.writeUInt16LE(2, 16); elf.writeUInt16LE(machine, 18); } else { elf.writeUInt16BE(2, 16); elf.writeUInt16BE(machine, 18); }
  const foreign = process.platform === 'darwin' ? notNative : `an ELF executable for another CPU (machine ${machine}; this Node is ${process.arch})`;
  // All pass the configuration header check; the kernel rejects each with ENOEXEC.
  for (const [contents, problem] of [[`MZ\ntouch ${marker}\n`, `${script} is ${notNative}`],
    [Buffer.concat([elf, Buffer.from(`\ntouch ${marker}\n`)]), `${script} is ${foreign}`],
    [lookalike(`\ntouch ${marker}\n`), `${script} is ${malformedTable}`]] as const) {
    await configure({ interpreter: undefined }, contents);
    const error = await rejection(fireHooks(root, taskRoot, manifest, 'workspace.create.after', { operation: 'create' }));
    expect(error).toMatchObject({ code: 'CONFIG_ERROR', message: `Hook executable cannot run directly: ${problem}.`, hint: executable.HOOK_EXECUTABLE_HINT });
    expect(error.details).toEqual({ configPath, hookId: 'edge', problem });
  }
  await absent(marker);
  expect((await listHookRuns(root)).map((run) => run.id)).toEqual([direct.run.id]);
});

it('neither checks nor runs the program of a disabled Hook or of a repo whose Hooks are turned off', async () => {
  const marker = path.join(base, 'marker'), contents = `MZ\ntouch ${marker}\n`;
  const check = vi.spyOn(executable, 'hookExecutableProblem');
  await configure({ interpreter: undefined, enabled: false }, contents);
  const disabled = await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.after', { operation: 'create' });
  expect((await dispatchHookEvent(root, disabled, successfulHookResult)).runs).toMatchObject([{ hookId: 'edge', status: 'disabled' }]);
  await configure({ interpreter: undefined }, contents);
  await writeRegistry(root, { repos: { one: { local_path: repoRoot, source_preference: 'local-first', read_only: false, hooks: false } } });
  const off = await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.after', { operation: 'create' });
  expect((await dispatchHookEvent(root, off, successfulHookResult)).runs).toEqual([]);
  expect(check).not.toHaveBeenCalled();
  await absent(marker);
});

it('accepts a native interpreter or a #! wrapper of one, and rejects any other interpreter while planning', async () => {
  const marker = path.join(base, 'marker'), configPath = path.join(repoRoot, '.chora/hooks.json');
  const byName = await prepared({ interpreter: path.basename(process.execPath) });
  expect(byName.run.interpreterPath).toBe(await fs.realpath(process.execPath));
  expect((await dispatchHookEvent(root, byName.event, successfulHookResult)).runs[0].status).toBe('succeeded');
  const wrapper = await tool('wrapper', `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  const wrapped = await prepared({ interpreter: wrapper }, 'process.stdout.write("wrapped");');
  expect(wrapped.run.interpreterPath).toBe(await fs.realpath(wrapper));
  expect((await dispatchHookEvent(root, wrapped.event, successfulHookResult)).runs[0].status).toBe('succeeded');
  expect(await fs.readFile(wrapped.run.stdoutPath, 'utf8')).toBe('wrapped');
  const plain = await tool('plain', `touch ${marker}\n`), nested = await tool('nested', `#!${wrapper}\ntouch ${marker}\n`);
  for (const [interpreter, problem] of [[plain, `${await fs.realpath(plain)} is ${notNative}`],
    [nested, `${await fs.realpath(nested)} uses #!${wrapper}: ${wrapper} is ${notNative}`]]) {
    await configure({ interpreter });
    const error = await rejection(fireHooks(root, taskRoot, manifest, 'workspace.create.after', { operation: 'create' }));
    expect(error).toMatchObject({ code: 'CONFIG_ERROR', message: `Hook executable cannot run directly: ${problem}.`, hint: executable.HOOK_EXECUTABLE_HINT });
    expect(error.details).toEqual({ configPath, hookId: 'edge', problem });
  }
  await absent(marker);
});

it('checks the runner a prompt Hook starts, but not a caller prompt Hook, which starts no process', async () => {
  const marker = path.join(base, 'marker'), configPath = path.join(configHome, 'hooks.json');
  const prompt = { id: 'prompt', type: 'prompt', prompt_file: 'prompt.md', enabled: true, events: ['workspace.create.before'], runner: 'fixture' };
  const hooks = (executor: string) => fs.writeFile(configPath, JSON.stringify({ schema_version: 1, hooks: [{ ...prompt, executor }] }));
  const runner = (file: string) => fs.writeFile(path.join(configHome, 'agent-runners.json'), JSON.stringify({ schema_version: 1, runners: { fixture: { executable: file } } }));
  await fs.writeFile(path.join(configHome, 'prompt.md'), 'Inspect the fixture.');
  await hooks('runner');
  const envScript = await tool('env-runner', '#!/usr/bin/env node\nprocess.exit(0);\n');
  await runner(envScript);
  expect(await planHooks(root, taskRoot, manifest, 'workspace.create.before')).toMatchObject([{ runner: { executable: await fs.realpath(envScript) }, reason: null }]);
  const plain = await tool('plain-runner', `touch ${marker}\n`);
  await runner(plain);
  const problem = `${await fs.realpath(plain)} is ${notNative}`;
  const error = await rejection(fireHooks(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' }));
  expect(error).toMatchObject({ code: 'CONFIG_ERROR', message: `Hook executable cannot run directly: ${problem}.`, hint: executable.HOOK_EXECUTABLE_HINT });
  expect(error.details).toEqual({ configPath, hookId: 'prompt', problem });
  const check = vi.spyOn(executable, 'hookExecutableProblem');
  const overridden = await planHooks(root, taskRoot, manifest, 'workspace.create.before', { executor: 'caller' });
  await hooks('caller');
  for (const plan of [overridden, await planHooks(root, taskRoot, manifest, 'workspace.create.before')]) {
    expect(plan).toMatchObject([{ hook: { id: 'prompt', executor: 'caller' }, reason: null, interpreterPath: null }]);
    expect(plan[0].runner).toBeUndefined();
  }
  expect(check).not.toHaveBeenCalled();
  await absent(marker);
});

it('judges a script Hook by the snapshot bytes it read and digested, which are also the bytes that run', async () => {
  const marker = path.join(base, 'marker'), script = path.join(configHome, 'native'), configPath = path.join(configHome, 'hooks.json');
  await fs.writeFile(configPath, JSON.stringify({ schema_version: 1, hooks: [{ id: 'snapshot', events: ['workspace.create.before'], enabled: true, script: 'native' }] }));
  const native = await fs.readFile('/bin/true'), readFile = fs.readFile.bind(fs);
  // The live file changes right after planning has read it.
  const replaceAfterRead = (replacement: string | Buffer) => vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
    const contents = await readFile(...args);
    if (args[0] === script) await fs.writeFile(script, replacement);
    return contents;
  });
  await fs.writeFile(script, native); await fs.chmod(script, 0o755);
  let replace = replaceAfterRead(`touch ${marker}\n`);
  const event = await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' });
  replace.mockRestore();
  expect(await fs.readFile(script, 'utf8')).toBe(`touch ${marker}\n`);
  expect((await dispatchHookEvent(root, event, pendingHookResult)).runs).toMatchObject([{ hookId: 'snapshot', status: 'succeeded' }]);
  await fs.writeFile(script, `MZ\ntouch ${marker}\n`);
  replace = replaceAfterRead(native);
  const error = await rejection(prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' }));
  replace.mockRestore();
  expect(await fs.readFile(script)).toEqual(native);
  const problem = `${script} is ${notNative}`;
  expect(error).toMatchObject({ code: 'CONFIG_ERROR', message: `Hook executable cannot run directly: ${problem}.` });
  expect(error.details).toEqual({ configPath, hookId: 'snapshot', problem });
  if (process.platform === 'linux') {
    await fs.writeFile(script, native.subarray(0, 300));
    replace = replaceAfterRead(native);
    const truncated = await rejection(prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' }));
    replace.mockRestore();
    expect(await fs.readFile(script)).toEqual(native);
    expect(truncated).toMatchObject({ code: 'CONFIG_ERROR', message: `Hook executable cannot run directly: ${script} is a truncated ELF file.` });
    expect(truncated.details).toEqual({ configPath, hookId: 'snapshot', problem: `${script} is a truncated ELF file` });
  }
  await absent(marker);
});

it('rechecks the program immediately before spawning and fails a run whose program changed after planning, never through /bin/sh', async () => {
  const marker = path.join(base, 'marker');
  const interpreter = await tool('interpreter', await fs.readFile('/bin/true')), real = await fs.realpath(interpreter);
  const { event, run } = await prepared({ interpreter }, 'unused');
  expect(run.interpreterPath).toBe(real);
  await fs.writeFile(interpreter, `touch ${marker}\n`);
  const problem = `${real} is ${notNative}`;
  expect((await dispatchHookEvent(root, event, successfulHookResult)).runs).toMatchObject([{ status: 'failed', error: `Hook executable cannot run directly: ${problem}.` }]);
  await absent(run.stdoutPath);
  const options = { cwd: base, contextPath: path.join(base, 'context.json'), stdoutPath: path.join(base, 'recheck-out'), stderrPath: path.join(base, 'recheck-err'), timeoutMs: 1000 };
  const wrapper = await tool('wrapper', `#!${real}\ntouch ${marker}\n`);
  for (const [command, detail] of [[real, problem], [wrapper, `${wrapper} uses #!${real}: ${problem}`]]) {
    const error = await rejection(processes.runHookProcess(command, [], options));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: `Hook executable cannot run directly: ${detail}.`, hint: executable.HOOK_EXECUTABLE_HINT });
    expect(error.details).toEqual({ executable: command, problem: detail });
  }
  await absent(options.stdoutPath); await absent(options.stderrPath); await absent(marker);
});

it('refuses ELF lookalikes and truncated binaries the kernel rejects with ENOEXEC, and runners naming them, before spawning, never through /bin/sh', async () => {
  const marker = path.join(base, 'marker'), native = await fs.readFile('/bin/true');
  const interpreter = await tool('interpreter', native), real = await fs.realpath(interpreter);
  const { event, run } = await prepared({ interpreter }, 'unused');
  await fs.writeFile(interpreter, lookalike(`\ntouch ${marker}\n`));
  expect((await dispatchHookEvent(root, event, successfulHookResult)).runs).toMatchObject([{ status: 'failed', error: `Hook executable cannot run directly: ${real} is ${malformedTable}.` }]);
  await absent(run.stdoutPath);
  const fakeRunner = await tool('fake-runner', `#!${real}\ntouch ${marker}\n`);
  const commands: Array<[string, string]> = [[real, `${real} is ${malformedTable}`], [fakeRunner, `${fakeRunner} uses #!${real}: ${real} is ${malformedTable}`]];
  if (process.platform === 'linux') {
    const truncated = await tool('truncated', native.subarray(0, 300)), runner = await tool('runner', `#!${truncated}\ntouch ${marker}\n`);
    commands.push([truncated, `${truncated} is a truncated ELF file`], [runner, `${runner} uses #!${truncated}: ${truncated} is a truncated ELF file`]);
  }
  const options = { cwd: base, contextPath: path.join(base, 'context.json'), stdoutPath: path.join(base, 'enoexec-out'), stderrPath: path.join(base, 'enoexec-err'), timeoutMs: 1000 };
  for (const [command, problem] of commands) {
    expect(await executable.hookExecutableProblem(command)).toBe(problem);
    const error = await rejection(processes.runHookProcess(command, [], options));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: `Hook executable cannot run directly: ${problem}.`, hint: executable.HOOK_EXECUTABLE_HINT });
    expect(error.details).toEqual({ executable: command, problem });
  }
  await absent(options.stdoutPath); await absent(options.stderrPath); await absent(marker);
});

it('refuses a FIFO, a directory or a device at once, as a #! interpreter while planning and as the program before spawning, without opening it', async () => {
  const pipe = path.join(base, 'pipe'), configPath = path.join(repoRoot, '.chora/hooks.json'), targets = [pipe, base, '/dev/null'];
  execFileSync('mkfifo', ['-m', '0755', pipe]);
  const open = vi.spyOn(fs, 'open');
  const options = { cwd: base, contextPath: path.join(base, 'context.json'), stdoutPath: path.join(base, 'irregular-out'), stderrPath: path.join(base, 'irregular-err'), timeoutMs: 1000 };
  for (const [index, target] of targets.entries()) {
    const wrapper = await tool(`wrapper-${index}`, `#!${target}\n`), irregular = `${target} cannot be read (not a regular file)`;
    const problem = `${await fs.realpath(wrapper)} uses #!${target}: ${irregular}`;
    await configure({ interpreter: wrapper });
    const planning = await rejection(fireHooks(root, taskRoot, manifest, 'workspace.create.after', { operation: 'create' }));
    expect(planning).toMatchObject({ code: 'CONFIG_ERROR', message: `Hook executable cannot run directly: ${problem}.`, hint: executable.HOOK_EXECUTABLE_HINT });
    expect(planning.details).toEqual({ configPath, hookId: 'edge', problem });
    const spawn = await rejection(processes.runHookProcess(target, [], options));
    expect(spawn).toMatchObject({ code: 'VALIDATION_ERROR', message: `Hook executable cannot run directly: ${irregular}.`, hint: executable.HOOK_EXECUTABLE_HINT });
    expect(spawn.details).toEqual({ executable: target, problem: irregular });
  }
  expect(open.mock.calls.map(([file]) => file.toString()).filter((file) => targets.includes(file))).toEqual([]);
  await absent(options.stdoutPath); await absent(options.stderrPath);
});

it('starts a #! runner whose interpreter name ends within the first 127 bytes, and refuses one ending later while planning and before spawning', async () => {
  const marker = path.join(base, 'marker'), configPath = path.join(repoRoot, '.chora/hooks.json');
  const within = await tool('within', `#!${'/bin/sh'.padStart(125, '/')}\nprintf within\n`);
  const past = await tool('past', `#!${'/bin/sh'.padStart(126, '/')}\ntouch ${marker}\n`), real = await fs.realpath(past);
  const options = (name: string) => ({ cwd: base, contextPath: path.join(base, 'context.json'), stdoutPath: path.join(base, `${name}-out`), stderrPath: path.join(base, `${name}-err`), timeoutMs: 5000 });
  expect(await processes.runHookProcess(within, [], options('within'))).toMatchObject({ exitCode: 0, timedOut: false });
  expect(await fs.readFile(options('within').stdoutPath, 'utf8')).toBe('within');
  const accepted = await prepared({ interpreter: within }, 'unused');
  expect((await dispatchHookEvent(root, accepted.event, successfulHookResult)).runs[0].status).toBe('succeeded');
  expect(await fs.readFile(accepted.run.stdoutPath, 'utf8')).toBe('within');
  const problem = (file: string) => `${file} has a #! interpreter path that does not end within the first 127 bytes`;
  await configure({ interpreter: past });
  const planning = await rejection(fireHooks(root, taskRoot, manifest, 'workspace.create.after', { operation: 'create' }));
  expect(planning).toMatchObject({ code: 'CONFIG_ERROR', message: `Hook executable cannot run directly: ${problem(real)}.`, hint: executable.HOOK_EXECUTABLE_HINT });
  expect(planning.details).toEqual({ configPath, hookId: 'edge', problem: problem(real) });
  const spawn = await rejection(processes.runHookProcess(past, [], options('past')));
  expect(spawn).toMatchObject({ code: 'VALIDATION_ERROR', message: `Hook executable cannot run directly: ${problem(past)}.`, hint: executable.HOOK_EXECUTABLE_HINT });
  expect(spawn.details).toEqual({ executable: past, problem: problem(past) });
  await absent(options('past').stdoutPath); await absent(options('past').stderrPath); await absent(marker);
});

it('checks the program again when an explicit retry starts it, and fails that run', async () => {
  const marker = path.join(base, 'marker');
  const interpreter = await tool('interpreter', `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  const { event, run } = await prepared({ interpreter }, 'process.exit(3);');
  expect((await dispatchHookEvent(root, event, successfulHookResult)).runs).toMatchObject([{ status: 'failed' }]);
  await fs.writeFile(interpreter, `touch ${marker}\n`);
  const problem = `${await fs.realpath(interpreter)} is ${notNative}`;
  expect(await retryHook(root, run.id, 'changed', false)).toMatchObject({ status: 'failed', retryOf: run.id, error: `Hook executable cannot run directly: ${problem}.` });
  await absent(marker);
});

it('blocks start before creating a workspace, and end before teardown, while a global Hook program cannot run directly', async () => {
  const cliRoot = path.join(base, 'cli-root'), source = path.join(base, 'sources', 'one'), marker = path.join(base, 'marker'), configPath = path.join(configHome, 'hooks.json');
  await fs.mkdir(source, { recursive: true }); await fs.writeFile(path.join(source, 'README.md'), 'fixture');
  git(['init', '-b', 'main'], source); git(['config', 'user.name', 'Fixture'], source); git(['config', 'user.email', 'fixture@example.local'], source);
  git(['add', '.'], source); git(['commit', '-m', 'fixture'], source);
  await initRoot(cliRoot); await scanRepos(cliRoot, path.dirname(source), true);
  const plain = await tool('plain', `touch ${marker}\n`), problem = `${await fs.realpath(plain)} is ${notNative}`;
  await fs.writeFile(path.join(configHome, 'script.mjs'), 'process.exit(0);');
  const hooks = (events: string[], enabled = true) => fs.writeFile(configPath, JSON.stringify({ schema_version: 1, hooks: [{ id: 'program', events, enabled, script: 'script.mjs', interpreter: plain }] }));
  async function cli(...args: string[]) {
    const out: string[] = [], err: string[] = []; let code = 0;
    await runCli(['node', 'chora', '--root', cliRoot, '--json', ...args], { stdout: (value) => out.push(value), stderr: (value) => err.push(value), setExitCode: (value) => { code = value; } });
    return { code, output: out.length ? JSON.parse(out.join('\n')) : null, error: err.length ? JSON.parse(err.join('\n')) : null };
  }
  const rejected = { code: 'CONFIG_ERROR', message: `Hook executable cannot run directly: ${problem}.`, hint: executable.HOOK_EXECUTABLE_HINT, details: { configPath, hookId: 'program', problem } };
  await hooks(['workspace.create.before']);
  expect(await cli('start', 'rejected', '--repo', 'one', '--no-refresh-local')).toMatchObject({ code: 3, output: null, error: { ok: false, command: 'start', error: rejected } });
  expect(await fs.readdir(path.join(cliRoot, 'tasks'))).toEqual([]);
  await hooks(['workspace.destroy.before'], false);
  const started = await cli('start', 'kept', '--repo', 'one', '--no-refresh-local');
  expect(started.code).toBe(0);
  await hooks(['workspace.destroy.before']);
  expect(await cli('end', started.output.data.taskRoot, '--execute', '--reclaim-sync')).toMatchObject({ code: 3, output: null, error: { ok: false, command: 'end', error: rejected } });
  await fs.access(path.join(started.output.data.taskRoot, 'repos', 'one', 'README.md'));
  await absent(marker);
});

it('skips both native executable checks on Windows, which starts processes without a shell fallback', async () => {
  await configure({ interpreter: undefined }, 'MZ\r\nWindows program');
  const options = { cwd: base, contextPath: path.join(base, 'context.json'), stdoutPath: path.join(base, 'windows-out'), stderrPath: path.join(base, 'windows-err'), timeoutMs: 5000 };
  const check = vi.spyOn(executable, 'hookExecutableProblem');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    expect(await planHooks(root, taskRoot, manifest, 'workspace.create.after')).toMatchObject([{ hook: { id: 'edge' }, reason: null, interpreterPath: null }]);
    expect(await processes.runHookProcess('/fixture-not-installed', [], options)).toMatchObject({ exitCode: 127, timedOut: false, error: expect.stringContaining('ENOENT') });
    expect(await processes.runHookProcess(process.execPath, ['-e', 'process.exit(0)'], options)).toMatchObject({ exitCode: 0, timedOut: false });
  } finally { Object.defineProperty(process, 'platform', platform); }
  expect(check).not.toHaveBeenCalled();
  await expect(planHooks(root, taskRoot, manifest, 'workspace.create.after')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  await expect(processes.runHookProcess('/fixture-not-installed', [], options)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(check).toHaveBeenCalledTimes(2);
});

it('keeps queue publication from reviving a resolved prepared attempt and lists recovery locks', async () => {
  expect(await listHookLocks(root)).toEqual([]);
  const first = await prepared({ cwd: 'repo' });
  const release = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, first.run.id);
  expect(await listHookLocks(root)).toMatchObject([{ taskId: manifest.task.id, runId: first.run.id }]);
  await expect(resolveHookRun(root, first.run.id, 'inspected', true)).rejects.toThrow('locked');
  await release();
  // Force resolution between the dispatch read and its queue-publication lock.
  const link = fs.link.bind(fs); let intercepted = false;
  const resolveBeforeQueue = vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (!intercepted && String(args[1]).includes('workspace-locks')) {
      intercepted = true;
      await resolveHookRun(root, first.run.id, 'not dispatched; no process exists', true);
    }
    return link(...args);
  });
  expect((await dispatchHookEvent(root, first.event, successfulHookResult)).runs[0].status).toBe('abandoned');
  resolveBeforeQueue.mockRestore();
  expect((await readRun(root, first.run.id)).startedAt).toBeNull();
  await expect(fs.stat(first.run.stdoutPath)).rejects.toMatchObject({ code: 'ENOENT' });
  const readdir = vi.spyOn(fs, 'readdir').mockRejectedValueOnce(Object.assign(new Error('locks denied'), { code: 'EACCES' }));
  await expect(listHookLocks(root)).rejects.toThrow('locks denied'); readdir.mockRestore();
  const readFile = vi.spyOn(fs, 'access').mockRejectedValueOnce(Object.assign(new Error('removed during list'), { code: 'ENOENT' }));
  const held = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot);
  expect(await listHookLocks(root)).toEqual([]); readFile.mockRestore();
  await held();
});
