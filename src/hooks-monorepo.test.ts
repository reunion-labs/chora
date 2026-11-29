import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetDistribution } from './distribution.js';
import { fakeCheckoutProvider, fakePlugin, useDistribution } from './testing/index.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { readHookConfig, readRepoHookConfigs, planHooks, type HookEvent } from './hooks-config.js';
import { dispatchHookEvent, prepareHookEvent, retryHook, successfulHookResult } from './hooks.js';
import { readRun, saveRun, waitForHook, type HookRun } from './hooks-store.js';
import { runCli } from './index.js';
import { selectedHookDirectories } from './hooks-selection.js';
import { writeRegistry } from './registry.js';
import type { Manifest } from './types.js';

let base: string, root: string, taskRoot: string, repoRoot: string, configHome: string, log: string, manifest: Manifest;
let projects: Array<{ packageName: string; projectFolder: string }>;
beforeEach(async () => {
  useDistribution({ plugins: [fakePlugin('fake', { checkoutProviders: [fakeCheckoutProvider()] })] });
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-monorepo-hooks-'));
  root = path.join(base, 'root'); taskRoot = path.join(root, 'tasks/fixture'); repoRoot = path.join(taskRoot, 'repos/one');
  configHome = path.join(base, 'config'); log = path.join(base, 'executions.jsonl');
  await fs.mkdir(repoRoot, { recursive: true }); await fs.mkdir(configHome);
  projects = [];
  vi.stubEnv('CHORA_CONFIG_HOME', configHome);
  manifest = { schema_version: 3, task: { id: 'mono-task', slug: 'fixture', workspace_name: null, created_at: new Date().toISOString() },
    defaults: { freshness_window_seconds: 300 }, repos: { one: {
      source: { canonical: 'local:monorepo', value: repoRoot, type: 'local_path', preference: 'local-first', git_url: null, local_path: repoRoot },
      cache: path.join(base, 'mirror'), path: 'repos/one', base_ref: 'main', base_ref_resolved_sha: null,
      task_branch: 'task/mono', read_only: false, runtime: { checkout: { type: 'full' }, materialization: { type: 'worktree' } },
      fetch: { last_at: null, last_status: 'unfetched' }
    } } };
});
afterEach(async () => { resetDistribution(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(base, { recursive: true, force: true }); });
const recorder = "import fs from 'node:fs';\nconst context = JSON.parse(fs.readFileSync(process.env.CHORA_HOOK_CONTEXT, 'utf8'));\nfs.appendFileSync(process.argv[2], JSON.stringify({context,cwd:process.cwd(),label:process.argv[3]})+'\\n');\n";
const hook = (id = 'same', extra: Record<string, unknown> = {}) => ({ id, events: ['workspace.create.after'], enabled: true,
  script: 'hook.mjs', interpreter: process.execPath, args: [log, id], ...extra });
async function config(subdirectory: string, hooks?: Record<string, unknown>[], extra: Record<string, unknown> = {}, script = recorder) {
  const dir = path.join(repoRoot, subdirectory); await fs.mkdir(path.join(dir, '.chora'), { recursive: true });
  await fs.writeFile(path.join(dir, 'hook.mjs'), script); await fs.writeFile(path.join(dir, 'prompt.md'), 'Inspect only this package.');
  await fs.writeFile(path.join(dir, '.chora/hooks.json'), JSON.stringify({ schema_version: 1, ...(hooks ? { hooks } : {}), ...extra }));
  if (subdirectory && !subdirectory.split('/').some((part) => ['.git', '.chora', 'node_modules'].includes(part)) && !projects.some((project) => project.projectFolder === subdirectory)) {
    projects.push({ packageName: '@fixture/' + subdirectory.replaceAll('/', '-'), projectFolder: subdirectory });
    // The fake checkout provider selects exactly the directories it was given.
    manifest.repos.one.runtime = { checkout: { type: 'fake' }, materialization: { type: 'fake' }, fake: { selectors: projects.map((project) => project.projectFolder) } };
  }
}
async function prepare(event: HookEvent = 'workspace.create.after') {
  return prepareHookEvent(root, taskRoot, manifest, event, { operation: event.includes('destroy') ? 'destroy' : 'create' });
}
async function records(): Promise<Array<{context: HookRun['context']; cwd: string; label: string}>> {
  try { return (await fs.readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
async function cli(...args: string[]) {
  const out: string[] = [], err: string[] = []; let code = 0;
  await runCli(['node', 'chora', '--root', root, '--json', '--no-auto-update', ...args], {
    stdout: (value) => out.push(value), stderr: (value) => err.push(value), setExitCode: (value) => { code = value; }
  });
  return { code, output: out.length ? JSON.parse(out.join('\n')) : null, error: err.length ? JSON.parse(err.join('\n')) : null };
}
async function valid(name: string, value: unknown) {
  const ajv = new Ajv2020({ strict: true });
  for (const name of await fs.readdir('docs/json-schemas')) if (name.endsWith('.schema.json')) ajv.addSchema(JSON.parse(await fs.readFile(path.join('docs/json-schemas', name), 'utf8')), name);
  const check = ajv.getSchema(name + '.schema.json')!; expect(check(value), JSON.stringify(check.errors)).toBe(true);
}

it('discovers actual nested configurations without a root config in deterministic parent-first order', async () => {
  await config('packages/z', [hook()]); await config('packages/a/deep', [hook()]); await config('packages/a', [hook()]);
  await config('empty'); await fs.mkdir(path.join(repoRoot, 'no-config'));
  const found = await readRepoHookConfigs(repoRoot);
  expect(found.map((item) => item.subdirectory)).toEqual(['empty', 'packages/a', 'packages/a/deep', 'packages/z']);
  const inspected = await cli('hooks', 'inspect', repoRoot);
  expect(inspected.code).toBe(0); expect(inspected.output.data.configPath).toBeNull(); expect(inspected.output.data.hooks).toEqual([]);
  expect(inspected.output.data.configs.map((item: {subdirectory?: string}) => item.subdirectory)).toEqual(['empty', 'packages/a', 'packages/a/deep', 'packages/z']);
  await config('');
  expect((await readRepoHookConfigs(repoRoot)).map((item) => item.subdirectory ?? null)).toEqual([null, 'empty', 'packages/a', 'packages/a/deep', 'packages/z']);
  expect((await planHooks(root, taskRoot, manifest, 'workspace.create.after', { repos: [] }))).toEqual([]);
});

it('excludes metadata, dependency trees and symlink directories while scanning only a sparse checkout actual tree', async () => {
  await config('checked-out/package', [hook('present')]);
  for (const subdirectory of ['.git/hidden', 'node_modules/hidden', '.chora/hidden', 'nested/node_modules/hidden', 'nested/.git/hidden']) {
    await config(subdirectory, [hook('excluded')]);
    await fs.writeFile(path.join(repoRoot, subdirectory, '.chora/hooks.json'), '{malformed excluded data');
  }
  await fs.symlink(path.join(repoRoot, 'checked-out'), path.join(repoRoot, 'alias'));
  await fs.symlink(path.join(base, 'missing'), path.join(repoRoot, 'broken-link'));
  // A package manifest may mention missing sparse paths; discovery never interprets it.
  await fs.writeFile(path.join(repoRoot, 'package.json'), '{invalid package-manager metadata');
  expect((await readRepoHookConfigs(repoRoot)).map((item) => item.subdirectory)).toEqual(['checked-out/package']);
  expect((await dispatchHookEvent(root, await prepare(), successfulHookResult)).runs[0].status).toBe('succeeded');
  expect((await records()).map((row) => row.label)).toEqual(['present']);
});

it('limits an explicit checkout directory list to exact projects without recursively adding dependencies or descendants', async () => {
  await config('', [hook('root')]); await config('packages/selected', [hook('selected')]);
  await config('packages/selected/nested', [hook('nested')]); await config('packages/dependency', [hook('dependency')]);
  await config('packages/unselected', [hook('unselected')]);
  // Unselected stale/malformed content must not participate in discovery.
  await fs.writeFile(path.join(repoRoot, 'packages/unselected/.chora/hooks.json'), '{malformed');
  const found = await readRepoHookConfigs(repoRoot, ['packages/selected', 'not-checked-out']);
  expect(found.map((item) => item.subdirectory ?? null)).toEqual(['packages/selected']);
  expect((await readRepoHookConfigs(repoRoot, [])).map((item) => item.subdirectory ?? null)).toEqual([]);
  await fs.symlink(path.join(repoRoot, 'packages/selected'), path.join(repoRoot, 'alias'));
  expect((await readRepoHookConfigs(repoRoot, ['alias', 'node_modules/hidden'])).map((item) => item.subdirectory ?? null)).toEqual([]);
  for (const directory of ['../escape', '/absolute', 'packages/../selected', 'packages\\selected']) {
    await expect(readRepoHookConfigs(repoRoot, [directory])).rejects.toThrow();
  }
});

it('rejects obsolete subdirectory declarations in every scope and missing resources of discovered configs', async () => {
  await config('', undefined, { subdirectories: [] });
  await expect(readRepoHookConfigs(repoRoot)).rejects.toThrow();
  await config(''); await config('a', [], { subdirectories: ['b'] });
  await expect(readRepoHookConfigs(repoRoot)).rejects.toThrow();
  await fs.writeFile(path.join(configHome, 'hooks.json'), JSON.stringify({ schema_version: 1, subdirectories: [] }));
  await expect(readHookConfig(configHome, 'global')).rejects.toThrow();
  await fs.rm(path.join(configHome, 'hooks.json')); await config('a', [hook()]); await fs.unlink(path.join(repoRoot, 'a/hook.mjs'));
  await expect(readRepoHookConfigs(repoRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  await config('a', [hook()]); await fs.unlink(path.join(repoRoot, 'a/hook.mjs'));
  await fs.symlink(path.join(base, 'missing-script'), path.join(repoRoot, 'a/hook.mjs'));
  await expect(readRepoHookConfigs(repoRoot)).rejects.toThrow(/symlink/i);
});

it('binds each child digest to its directory without changing the root digest, and one repo switch turns off every config', async () => {
  await config('', [hook('root')]); await config('a', [hook()]); await config('b', [hook()]);
  const [rootConfig, a, b] = await readRepoHookConfigs(repoRoot);
  expect(a.digest).not.toBe(b.digest);
  const plan = await planHooks(root, taskRoot, manifest, 'workspace.create.after');
  expect(plan.map((item) => [item.hook.id, item.repo?.subdirectory, item.digest])).toEqual([['same', 'a', a.digest], ['same', 'b', b.digest]]);
  await fs.appendFile(path.join(repoRoot, 'a/hook.mjs'), '\n// changed');
  const changed = await readRepoHookConfigs(repoRoot);
  expect(changed[0].digest).toBe(rootConfig.digest); expect(changed[2].digest).toBe(b.digest); expect(changed[1].digest).not.toBe(a.digest);
  await writeRegistry(root, { repos: { one: { local_path: repoRoot, source_preference: 'local-first', read_only: false, hooks: false } } });
  expect(await planHooks(root, taskRoot, manifest, 'workspace.create.after')).toEqual([]);
});

it('runs only selected same-ID children with root repo identity and child cwd and snapshot layouts', async () => {
  await config('', [hook('root')]); await config('packages/a', [hook()]); await config('packages/b', [hook('same', { cwd: 'repo' })]);
  const event = await prepare(); const summary = await dispatchHookEvent(root, event, successfulHookResult);
  expect(summary.runs.map((item) => item.status)).toEqual(['succeeded', 'succeeded']);
  const rows = await records(); expect(rows.map((row) => row.context.repo?.subdirectory ?? null)).toEqual(['packages/a', 'packages/b']);
  expect(rows.every((row) => row.context.repo?.path === repoRoot)).toBe(true); expect(rows[1].cwd).toBe(path.join(repoRoot, 'packages/b'));
  const child = await readRun(root, event.runIds[0]); expect(rows[0].cwd).toBe(child.snapshotRoot);
  expect((await readHookConfig(child.snapshotRoot, 'repo', 'packages/a'))?.digest).toBe(child.digest);
  await fs.access(path.join(child.snapshotRoot, '.chora/hooks.json'));
  await valid('hook-run', child); await valid('hook-context', child.context);
});

it('retains child resources after removal and retries the exact child snapshot', async () => {
  await config('packages/a', [hook('after', { events: ['workspace.destroy.after'], resources: ['asset.txt'] })], {}, recorder + '\nif(context.execution.attempt===1)process.exit(7);');
  await fs.writeFile(path.join(repoRoot, 'packages/a/asset.txt'), 'closure');
  const event = await prepare('workspace.destroy.after'); const original = await readRun(root, event.runIds[0]);
  await fs.rm(taskRoot, { recursive: true });
  expect((await dispatchHookEvent(root, event, successfulHookResult)).runs[0].status).toBe('failed');
  const retry = await retryHook(root, original.id, 'retry-child', false);
  expect(retry.status).toBe('succeeded'); expect(retry.repo?.subdirectory).toBe('packages/a');
  expect(retry.context.execution.cwd).toBe(retry.snapshotRoot);
  expect(await fs.readFile(path.join(retry.snapshotRoot, 'asset.txt'), 'utf8')).toBe('closure');
  expect((await records()).map((row) => row.context.execution.attempt)).toEqual([1, 2]);
  await fs.appendFile(path.join(retry.snapshotRoot, 'asset.txt'), 'tampered'); await saveRun(root, { ...retry, status: 'failed' });
  await expect(retryHook(root, retry.id, 'corrupt-child', false)).rejects.toThrow(/integrity/);
});

it('runs a later child Hook first and hands off an earlier child caller follow-up with its directory and frozen prompt', async () => {
  const caller = { id: 'caller', type: 'prompt', prompt_file: 'prompt.md', executor: 'caller', enabled: true, events: ['workspace.create.after'], cwd: 'repo' };
  await config('', [hook('root')]); await config('a', [caller]); await config('b', [hook('last')]);
  const event = await prepare();
  const planned = await Promise.all(event.runIds.map((id) => readRun(root, id)));
  expect(planned.map((run) => [run.hookId, run.repo?.subdirectory])).toEqual([['last', 'b'], ['caller', 'a']]);
  const summary = await dispatchHookEvent(root, event, successfulHookResult);
  expect(summary.runs.map((item) => [item.hookId, item.status])).toEqual([['last', 'succeeded'], ['caller', 'handed-off']]);
  expect((await records()).map((row) => row.label)).toEqual(['last']); await valid('hook-summary', summary);
  const run = await readRun(root, event.runIds[1]); const request = run.request!;
  expect(run).toMatchObject({ status: 'handed-off', error: null, pid: null }); expect(run.startedAt).toBe(run.endedAt);
  expect(request.context.repo?.subdirectory).toBe('a'); expect(request.prompt).toBe('Inspect only this package.');
  expect(request.context.execution.cwd).toBe(path.join(repoRoot, 'a')); await valid('agent-hook-request', request); await valid('hook-run', run);
  expect(JSON.parse(await fs.readFile(path.join(path.dirname(run.stdoutPath), 'agent-request.json'), 'utf8'))).toEqual(request);
  const corrupt = await prepare(); const changed = await readRun(root, corrupt.runIds[1]);
  await fs.writeFile(path.join(changed.snapshotRoot, 'prompt.md'), 'changed frozen child prompt');
  expect((await dispatchHookEvent(root, corrupt, successfulHookResult)).runs[1]).toMatchObject({ hookId: 'caller', status: 'failed', error: 'Hook snapshot integrity check failed.' });
  expect((await readRun(root, changed.id)).request).toBeUndefined();
});

it('does not execute or read an unselected root while a selected child runs', async () => {
  await config('', [hook('root', { mode: 'async' })], {}, 'setInterval(()=>{},1000);');
  await config('a', [hook('child')]);
  const event = await prepare('workspace.create.after');
  const summary = await dispatchHookEvent(root, event, successfulHookResult);
  expect(summary.runs.map((run) => run.status)).toEqual(['succeeded']);
  expect((await records()).map((row) => row.label)).toEqual(['child']);
});

it('does not wait for an async sibling before dispatching the next sibling', async () => {
  const gate = path.join(base, 'sibling-gate');
  await config('a', [hook('first', { mode: 'async', timeout_ms: 5000 })], {},
    "import fs from 'node:fs';\nwhile(!fs.existsSync(" + JSON.stringify(gate) + ")) await new Promise(r=>setTimeout(r,10));\n" + recorder.replace("import fs from 'node:fs';", ''));
  await config('b', [hook('second')]); const event = await prepare();
  try {
    const summary = await dispatchHookEvent(root, event, successfulHookResult);
    expect(summary.runs[1].status).toBe('succeeded'); expect((await records()).map((row) => row.label)).toEqual(['second']);
  } finally { await fs.writeFile(gate, 'finish'); await waitForHook(root, event.runIds[0], 5); }
  expect((await records()).map((row) => row.label)).toEqual(['second', 'first']);
});

it('reports discovery filesystem errors and skips exact non-directory selections', async () => {
  expect(await readRepoHookConfigs(path.join(base, 'missing'))).toEqual([]);
  await fs.writeFile(path.join(base, 'file'), 'not a directory');
  await expect(readRepoHookConfigs(path.join(base, 'file'))).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  await fs.symlink(repoRoot, path.join(base, 'linked-root'));
  await expect(readRepoHookConfigs(path.join(base, 'linked-root'))).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  await fs.writeFile(path.join(repoRoot, 'file'), 'not a project');
  expect(await readRepoHookConfigs(repoRoot, ['file'])).toEqual([]);
  const lstat = fs.lstat.bind(fs);
  vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
    if (String(args[0]) === repoRoot || String(args[0]) === path.join(repoRoot, 'denied')) {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return lstat(...args);
  });
  await expect(readRepoHookConfigs(repoRoot)).rejects.toMatchObject({ code: 'EACCES' });
  vi.mocked(fs.lstat).mockImplementation(async (...args) => {
    if (String(args[0]) === path.join(repoRoot, 'denied')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return lstat(...args);
  });
  await expect(readRepoHookConfigs(repoRoot, ['denied'])).rejects.toMatchObject({ code: 'EACCES' });
});

it('dispatches selected descendants without waiting for an async parent project', async () => {
  const gate = path.join(base, 'parent-gate');
  await config('', [hook('root', { mode: 'async' })], {}, 'setInterval(()=>{},1000);');
  await config('a', [hook('parent', { mode: 'async', timeout_ms: 5000 })], {},
    "import fs from 'node:fs';\nwhile(!fs.existsSync(" + JSON.stringify(gate) + ")) await new Promise(r=>setTimeout(r,10));\n" + recorder.replace("import fs from 'node:fs';", ''));
  await config('a/deep', [hook('child')]); const event = await prepare();
  try {
    const summary = await dispatchHookEvent(root, event, successfulHookResult);
    expect(summary.runs[1].status).toBe('succeeded');
    expect((await records()).map((row) => row.label)).toEqual(['child']);
    for (const id of event.runIds) expect(await readRun(root, id)).not.toHaveProperty('ancestorRunIds');
  } finally { await fs.writeFile(gate, 'release'); await waitForHook(root, event.runIds[0], 5); }
  expect((await records()).map((row) => row.label)).toEqual(['child', 'parent']);
});

it.each(['unknown', 'abandoned'] as const)('does not make a child depend on selected parent status %s', async (status) => {
  await config('a', [hook('parent', { mode: 'async' })]); await config('a/deep', [hook('child')]);
  const event = await prepare(); const parent = await readRun(root, event.runIds[0]);
  await saveRun(root, { ...parent, status, error: 'completion not established' });
  const summary = await dispatchHookEvent(root, event, successfulHookResult);
  expect(summary.runs[1].status).toBe('succeeded');
  expect((await records()).map((row) => row.label)).toEqual(['child']);
});

it.each(['file', 'symlink'])('surfaces invalid selected config directory of type %s', async (kind) => {
  await config('a', [hook()]); await fs.rm(path.join(repoRoot, 'a/.chora'), { recursive: true });
  if (kind === 'file') await fs.writeFile(path.join(repoRoot, 'a/.chora'), 'not directory');
  else { await fs.writeFile(path.join(base, 'hooks.json'), '{}'); await fs.symlink(base, path.join(repoRoot, 'a/.chora')); }
  expect(await selectedHookDirectories(repoRoot, manifest.repos.one)).toEqual(['a']);
  await expect(planHooks(root, taskRoot, manifest, 'workspace.create.after')).rejects.toThrow();
});
