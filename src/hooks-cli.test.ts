import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { scanRepos } from './registry.js';
import { git, run as runCommand } from './shell.js';
import { listHookRuns, readRun, recordPath, saveRun } from './hooks-store.js';
import { executeHookRun, prepareHookEvent } from './hooks.js';
import { runWorker } from './worker.js';
import { pathToFileURL } from 'node:url';

let base: string;
let root: string;
let source: string;
let gate: string;
const repositoryRoot = process.cwd();
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-hook-cli-'));
  root = path.join(base, 'root'); source = path.join(base, 'sources', 'one'); gate = path.join(base, 'gate');
  const config = path.join(base, 'config'); await fs.mkdir(config);
  vi.stubEnv('CHORA_CONFIG_HOME', config);
  await initRoot(root);
  await fs.mkdir(path.join(source, '.chora'), { recursive: true });
  await fs.writeFile(path.join(source, '.chora/hooks.json'), JSON.stringify({ schema_version: 1, hooks: [{ id: 'cli', enabled: true, events: ['workspace.create.after'], script: 'hook.mjs', interpreter: process.execPath, args: [gate] }] }));
  await fs.writeFile(path.join(source, 'hook.mjs'), "import fs from 'node:fs';\nprocess.stdout.write(fs.readFileSync(process.env.CHORA_HOOK_CONTEXT));\nprocess.exit(fs.existsSync(process.argv[2]) ? 0 : 8);\n");
  git(['init', '-b', 'main'], source); git(['config', 'user.email', 'fixture@example.local'], source); git(['config', 'user.name', 'Fixture'], source);
  git(['add', '.'], source); git(['commit', '-m', 'fixture'], source); await scanRepos(root, path.dirname(source), true);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(base, { recursive: true, force: true }); });
async function cli(...args: string[]) {
  const out: string[] = []; const err: string[] = []; let code = 0;
  await runCli(['node', 'chora', '--root', root, '--json', ...args], { stdout: (value) => out.push(value), stderr: (value) => err.push(value), setExitCode: (value) => { code = value; } });
  return { code, output: out.length ? JSON.parse(out.join('\n')) : null, error: err.length ? JSON.parse(err.join('\n')) : null };
}
async function valid(schemaName: string, value: unknown) {
  const schema = JSON.parse(await fs.readFile(path.join(repositoryRoot, 'docs', 'json-schemas', schemaName), 'utf8'));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

it('reports malformed Repo and global Hook JSON as configuration errors with the exact path', async () => {
  const configPath = path.join(source, '.chora/hooks.json');
  await fs.writeFile(configPath, '{"schema_version":');
  const repo = await cli('hooks', 'inspect', source);
  expect(repo.code).toBe(3);
  expect(repo.error).toMatchObject({ ok: false, error: { code: 'CONFIG_ERROR', details: { configPath, error: expect.any(String) } } });
  await valid('command-result.schema.json', repo.error);
  await fs.unlink(configPath);
  const globalPath = path.join(base, 'config/hooks.json');
  await fs.writeFile(globalPath, '{');
  const global = await cli('start', 'bad-config', '--repo', 'one', '--no-refresh-local');
  expect(global.code).toBe(3);
  expect(global.error.error).toMatchObject({ code: 'CONFIG_ERROR', details: { configPath: globalPath, error: expect.any(String) } });
  expect(await fs.readdir(path.join(root, 'tasks'))).toEqual([]);
});

it('exposes inspect/plan/status/wait/retry/resolve and validates real JSON records', async () => {
  const inspected = await cli('hooks', 'inspect', source);
  expect(inspected.code).toBe(0); expect(inspected.output.data.resources).toHaveLength(2);
  const parentInspection = (await cli('hooks', 'inspect', base)).output.data;
  expect(parentInspection).toMatchObject({ configPath: null, hooks: [], configs: [{ subdirectory: 'sources/one' }] });
  expect(parentInspection.configs).toHaveLength(1);
  await valid('hook-inspect.schema.json', parentInspection);
  await valid('hook-config.schema.json', JSON.parse(await fs.readFile(path.join(source, '.chora/hooks.json'), 'utf8')));
  const started = await cli('start', 'cli', '--repo', 'one', '--no-refresh-local');
  await valid('start-result.schema.json', started.output);
  const taskRoot = started.output.data.taskRoot;
  const plan = await cli('hooks', 'plan', taskRoot, '--event', 'workspace.create.after');
  expect(plan.output.data).toMatchObject({ dryRun: true, plan: [{ reason: null }] });
  await valid('hook-plan.schema.json', plan.output.data.plan);
  expect((await cli('hooks', 'plan', taskRoot, '--event', 'wrong')).error.error.code).toBe('VALIDATION_ERROR');
  const list = await cli('hooks', 'status');
  expect(list.output.data.readiness).toBe('unverified');
  const run = list.output.data.runs[0];
  expect(run.status).toBe('failed');
  expect((await cli('hooks', 'status', '--task-id', run.taskId)).output.data.runs).toHaveLength(1);
  expect((await cli('hooks', 'status', run.id, '--task-id', run.taskId)).error.error.code).toBe('VALIDATION_ERROR');
  await valid('hook-run.schema.json', (await cli('hooks', 'status', run.id)).output.data);
  await valid('hook-event.schema.json', JSON.parse(await fs.readFile(recordPath(root, run.eventId, 'events'), 'utf8')));
  const failed = await cli('hooks', 'retry', run.id, '--key', 'initial');
  expect(failed.output.data.status).toBe('failed');
  await valid('hook-run.schema.json', failed.output.data);
  await fs.writeFile(gate, 'ready');
  const retried = await cli('hooks', 'retry', failed.output.data.id, '--key', 'fixed');
  expect(retried.output.data.status).toBe('succeeded');
  expect((await cli('hooks', 'wait', retried.output.data.id, '--timeout', '1')).output.data.status).toBe('succeeded');
  await valid('hook-context.schema.json', JSON.parse(await fs.readFile(retried.output.data.stdoutPath, 'utf8')));
  const actual = await readRun(root, retried.output.data.id);
  await saveRun(root, { ...actual, status: 'unknown' });
  expect((await cli('hooks', 'resolve', actual.id, '--note', 'fixture stopped')).output.data.dryRun).toBe(true);
  const resolved = await cli('hooks', 'resolve', actual.id, '--note', 'fixture stopped', '--execute');
  expect(resolved.output.data.run.status).toBe('abandoned');
  await valid('hook-run.schema.json', resolved.output.data.run);
  const ended = await cli('end', taskRoot, '--execute', '--reclaim-sync');
  await valid('end-result.schema.json', ended.output);
  expect((await cli('hooks', 'status', actual.id)).output.data.status).toBe('abandoned');
});

it('keeps CLI dry-runs read-only and exposes the new increment shape', async () => {
  const dry = await cli('start', 'dry-cli', '--repo', 'one', '--dry-run', '--deps', 'off');
  await valid('start-result.schema.json', dry.output);
  await expect(fs.stat(dry.output.data.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  const started = await cli('start', 'dry-cli', '--repo', 'one', '--no-refresh-local');
  await valid('start-result.schema.json', started.output);
  expect((await listHookRuns(root))[0].status).toBe('failed');
  const taskRoot = started.output.data.taskRoot;
  const before = await fs.readdir(path.join(taskRoot, 'context', 'runs'));
  const addedDry = await cli('add-repo', taskRoot, '--repo', 'one', '--dry-run');
  await valid('add-repo-result.schema.json', addedDry.output);
  const endDry = await cli('end', taskRoot, '--dry-run');
  await valid('end-result.schema.json', endDry.output);
  expect(await fs.readdir(path.join(taskRoot, 'context', 'runs'))).toEqual(before);
  const added = await cli('add-repo', taskRoot, '--repo', 'one', '--deps', 'off');
  await valid('add-repo-result.schema.json', added.output);
  expect(added.output.data.hooks).toEqual([]);
  expect(added.output.data.dependencies.warning).toContain('deprecated');
  expect((await readManifest(taskRoot)).task.id).toBe(started.output.data.task.id);
});

it('fails all old dependency entrypoints explicitly without loading an old job or requiring a task', async () => {
  for (const subcommand of ['status', 'wait', 'retry', 'run']) {
    const result = await cli('deps', subcommand, '/missing/old-task');
    expect(result.code).toBe(1); expect(result.error.error.code).toBe('DEPS_REMOVED');
    await valid('deps-status.schema.json', result.error);
    await valid('command-result.schema.json', result.error);
    await valid('deps-job-result.schema.json', result.error);
  }
  expect((await cli('hooks', 'locks')).output.data).toEqual({ locks: [] });
  expect((await cli('hooks', 'unlock', '--task-id', 'missing', '--lock-id', 'missing', '--note', 'inspected')).error.error.code).toBe('BLOCKING_STATE');
  expect((await cli('hooks', 'wait', 'missing', '--timeout', 'bad')).error.error.code).toBe('VALIDATION_ERROR');
  for (const mode of ['auto', 'force', 'invalid']) {
    const result = await cli('start', 'legacy', '--repo', 'one', '--deps', mode);
    expect(result.code).toBe(1); expect(result.error.error.code).toBe('DEPS_REMOVED');
  }
  expect(await fs.readdir(path.join(root, 'tasks'))).toEqual([]);
});

it('previews and prunes an ended task through hooks prune with schema-valid results', async () => {
  const started = await cli('start', 'prune-cli', '--repo', 'one', '--no-refresh-local');
  const { taskRoot, task } = started.output.data;
  expect((await cli('end', taskRoot, '--execute', '--reclaim-sync')).code).toBe(0);
  const store = path.join(root, 'hook-runs'), runs = await listHookRuns(root);
  const events = (await fs.readdir(path.join(store, 'events'))).length, operations = (await fs.readdir(path.join(store, 'operations'))).length;
  expect(runs.map((run) => run.status)).toEqual(['failed']); expect(operations).toBe(2);
  const preview = await cli('hooks', 'prune');
  expect(preview).toMatchObject({ code: 0, output: { ok: true, command: 'hooks prune', data: { dryRun: true, olderThanDays: 30, pruned: [],
    skipped: [{ taskId: task.id, taskRoot, reason: 'retained' }] } } });
  await valid('hooks-prune-result.schema.json', preview.output.data);
  await valid('command-result.schema.json', preview.output);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const executed = await cli('hooks', 'prune', '--older-than', '0', '--execute');
  expect(executed).toMatchObject({ code: 0, output: { data: { dryRun: false, olderThanDays: 0, skipped: [],
    pruned: [{ taskId: task.id, taskRoot, runs: 1, events, operations }], totals: { tasks: 1, runs: 1, events, operations } } } });
  expect(executed.output.data.totals.bytes).toBeGreaterThan(0);
  await valid('hooks-prune-result.schema.json', executed.output.data);
  expect((await cli('hooks', 'status')).output.data.runs).toEqual([]);
  for (const kind of ['runs', 'events', 'event-claims', 'operations', 'active-operations', 'artifacts']) expect(await fs.readdir(path.join(store, kind))).toEqual([]);
  for (const value of ['-1', '3.5', 'abc', '36501', '']) {
    const invalid = await cli('hooks', 'prune', `--older-than=${value}`, '--execute');
    expect(invalid).toMatchObject({ code: 1, output: null, error: { ok: false, command: 'hooks prune', error: { code: 'VALIDATION_ERROR', details: { olderThan: value } } } });
    await valid('command-result.schema.json', invalid.error);
  }
});

it('counts a real hard-linked retry reservation once in hooks prune bytes', async () => {
  const { taskRoot, task } = (await cli('start', 'prune-retry', '--repo', 'one', '--no-refresh-local')).output.data;
  const [parent] = await listHookRuns(root);
  const child = (await cli('hooks', 'retry', parent.id, '--key', 'counted')).output.data;
  expect(child).toMatchObject({ status: 'failed', retryOf: parent.id });
  expect((await cli('end', taskRoot, '--execute', '--reclaim-sync')).code).toBe(0);
  const store = path.join(root, 'hook-runs'), kinds = ['runs', 'events', 'operations', 'artifacts', 'claims', 'retries', 'event-claims'];
  const records: Array<{ name: string; size: number; nlink: number; ino: number }> = [];
  const walk = async (name: string): Promise<void> => {
    const stat = await fs.lstat(path.join(store, name));
    if (!stat.isDirectory()) { records.push({ name, size: stat.size, nlink: stat.nlink, ino: stat.ino }); return; }
    for (const entry of await fs.readdir(path.join(store, name))) await walk(`${name}/${entry}`);
  };
  for (const kind of kinds) await walk(kind);
  const linked = records.filter((record) => record.nlink > 1);
  expect(linked.map((record) => record.name).sort()).toEqual([`artifacts/${child.id}/reservation.json`, `retries/${parent.id}.json`]);
  expect(linked[0].ino).toBe(linked[1].ino);
  const expected = records.reduce((sum, record) => sum + record.size, 0) - linked[0].size;
  await new Promise((resolve) => setTimeout(resolve, 5));
  const preview = await cli('hooks', 'prune', '--older-than', '0');
  expect(preview.output.data).toMatchObject({ dryRun: true, pruned: [{ taskId: task.id, runs: 2, bytes: expected }], totals: { tasks: 1, runs: 2, bytes: expected } });
  const executed = await cli('hooks', 'prune', '--older-than', '0', '--execute');
  expect(executed.output.data).toMatchObject({ dryRun: false, skipped: [], pruned: [{ taskId: task.id, taskRoot, runs: 2, bytes: expected }], totals: { tasks: 1, runs: 2, bytes: expected } });
  await valid('hooks-prune-result.schema.json', executed.output.data);
  for (const kind of kinds) expect(await fs.readdir(path.join(store, kind))).toEqual([]);
});

it('runs the hooks worker without requiring an active workspace CLI context', async () => {
  const { taskRoot } = (await cli('start', 'worker', '--repo', 'one', '--no-refresh-local')).output.data;
  const event = await prepareHookEvent(root, taskRoot, await readManifest(taskRoot), 'workspace.create.after', { operation: 'create' });
  const run = await readRun(root, event.runIds[0]);
  await saveRun(root, { ...run, status: 'queued', pid: null });
  await runWorker(['hooks', root, run.id]);
  expect((await readRun(root, run.id)).status).toBe('failed');
  expect((await executeHookRun(root, run.id)).status).toBe('failed');
});

it('recovers a killed retry publisher only through inspected resolution and an acknowledged new attempt', async () => {
  await cli('start', 'crash-retry', '--repo', 'one', '--no-refresh-local');
  const original = (await listHookRuns(root))[0];
  // Kill a real separate CLI process immediately after the atomic reservation
  // is durable, before startRun can publish queued or execute the script.
  const crashed = runCommand(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), '--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    const [root, id, moduleUrl] = process.argv.slice(1);
    const { runCli } = await import(moduleUrl);
    const link = fs.link.bind(fs);
    fs.link = async (...args) => {
      await link(...args);
      if (String(args[1]).endsWith('/retries/' + id + '.json')) process.kill(process.pid, 'SIGKILL');
    };
    await runCli(['node', 'chora', '--root', root, '--json', 'hooks', 'retry', id, '--key', 'crashed']);
  `, '--', root, original.id, pathToFileURL(path.join(repositoryRoot, 'src/index.ts')).href], { cwd: repositoryRoot, allowFailure: true, timeoutMs: 10000 });
  expect(crashed.status).toBe(1); expect(crashed.stderr).toBe('');
  const firstRead = await cli('hooks', 'retry', original.id, '--key', 'crashed');
  const child = firstRead.output.data;
  expect(firstRead.code).toBe(0);
  expect(child).toMatchObject({ status: 'prepared', retryOf: original.id, attempt: 2, pid: null, startedAt: null, eventId: original.eventId, snapshotRoot: original.snapshotRoot, digest: original.digest });
  await valid('hook-run.schema.json', child);
  expect((await cli('hooks', 'retry', original.id, '--key', 'crashed')).output.data.id).toBe(child.id);
  expect((await cli('hooks', 'retry', original.id, '--key', 'other')).error.error.code).toBe('BLOCKING_STATE');
  expect((await cli('hooks', 'retry', child.id, '--key', 'premature', '--ack-unknown')).error.error.details.status).toBe('prepared');
  await expect(fs.stat(child.stdoutPath)).rejects.toMatchObject({ code: 'ENOENT' });
  const resolveArgs = ['hooks', 'resolve', child.id, '--note', 'Fixture publisher was killed before queue publication; no Hook process or effects exist'];
  expect((await cli(...resolveArgs)).output.data.dryRun).toBe(true);
  expect((await readRun(root, child.id)).status).toBe('prepared');
  expect((await cli(...resolveArgs, '--execute')).output.data.run.status).toBe('abandoned');
  expect((await cli('hooks', 'retry', child.id, '--key', 'recovered')).error.error.code).toBe('BLOCKING_STATE');
  await fs.writeFile(gate, 'ready');
  const recovered = (await cli('hooks', 'retry', child.id, '--key', 'recovered', '--ack-unknown')).output.data;
  expect(recovered).toMatchObject({ status: 'succeeded', retryOf: child.id, attempt: 3, eventId: original.eventId, snapshotRoot: original.snapshotRoot, snapshotDigest: original.snapshotDigest, digest: original.digest });
  expect(recovered.context.execution).toMatchObject({ attempt: 3, retryOf: child.id });
  await valid('hook-run.schema.json', recovered);
  const executedContext = JSON.parse(await fs.readFile(recovered.stdoutPath, 'utf8'));
  expect(executedContext).toEqual(recovered.context);
  expect((await cli('hooks', 'retry', child.id, '--key', 'recovered')).output.data.id).toBe(recovered.id);
  expect((await listHookRuns(root))).toHaveLength(3);
  expect((await readRun(root, child.id)).status).toBe('abandoned');
  expect((await cli('hooks', 'retry', original.id, '--key', 'crashed')).output.data).toMatchObject({ id: child.id, status: 'abandoned' });
  await expect(fs.stat(child.stdoutPath)).rejects.toMatchObject({ code: 'ENOENT' });
});
