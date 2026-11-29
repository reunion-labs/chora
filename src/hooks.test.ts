import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { initRoot } from './init.js';
import { addRepo, readRegistry, scanRepos } from './registry.js';
import { git } from './shell.js';
import { readManifest } from './manifest.js';
import { addReposToTask, endTask, startTask } from './task.js';
import { HOOK_EVENTS, planHooks, publicHookPlan, readHookConfig, type HookEvent } from './hooks-config.js';
import { dispatchHookEvent, executeHookRun, failureHooks, fireHooks, prepareHookEvent, retryHook, successfulHookResult } from './hooks.js';
import { assertDurableHookStore, assertNoLiveRepoHooks, claimRun, listHookRuns, newHookId, readRun, recordPath, resolveHookRun, saveRun, waitForHook, type HookRun } from './hooks-store.js';
import { depsRemoved, dependencyMigration, parseDepsMode } from './deps.js';

let base: string;
let root: string;
let configHome: string;
let sources: string;
let eventLog: string;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-hooks-'));
  root = path.join(base, 'root'); configHome = path.join(base, 'config'); sources = path.join(base, 'sources');
  eventLog = path.join(base, 'events.jsonl');
  await fs.mkdir(configHome); await fs.mkdir(sources);
  vi.stubEnv('CHORA_CONFIG_HOME', configHome);
  await initRoot(root);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(base, { recursive: true, force: true }); });

const recorder = `import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.CHORA_HOOK_CONTEXT, 'utf8'));
fs.appendFileSync(process.argv[2], JSON.stringify({context, cwd: process.cwd(), args: process.argv.slice(3),
  repoExists: context.repo ? fs.existsSync(context.repo.path) : null,
  workspaceExists: fs.existsSync(context.workspace.taskRoot)}) + '\\n');
`;
async function writeConfig(owner: string, scope: 'repo' | 'global', hooks: Array<Record<string, unknown>>, script = recorder) {
  await fs.mkdir(path.join(owner, '.chora'), { recursive: true });
  await fs.writeFile(path.join(owner, 'hook.mjs'), script);
  const config = path.join(owner, scope === 'repo' ? '.chora/hooks.json' : 'hooks.json');
  await fs.writeFile(config, JSON.stringify({ schema_version: 1, hooks }));
  return (await readHookConfig(owner, scope))!;
}
function definition(id: string, events: readonly HookEvent[], extra: Record<string, unknown> = {}) {
  return { id, events, enabled: true, script: 'hook.mjs', interpreter: process.execPath, args: [eventLog], ...extra };
}
async function repo(name: string, hooks: Array<Record<string, unknown>> = [], script = recorder) {
  const source = path.join(sources, name);
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'README.md'), name);
  if (hooks.length) await writeConfig(source, 'repo', hooks, script);
  git(['init', '-b', 'main'], source); git(['config', 'user.email', 'hooks@example.local'], source); git(['config', 'user.name', 'Hook test'], source);
  git(['add', '.'], source); git(['commit', '-m', 'fixture'], source);
  await scanRepos(root, sources, true);
  return { source };
}
async function entries(): Promise<Array<{context: HookRun['context']; cwd: string; args: string[]; repoExists: boolean | null; workspaceExists: boolean}>> {
  try { return (await fs.readFile(eventLog, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
async function single(hook: Record<string, unknown> = definition('one', ['workspace.create.after']), script = recorder) {
  const source = await repo('a', [hook], script);
  const started = await startTask(root, 'single', ['a'], {}, { refreshLocal: false });
  return { started, taskRoot: started.taskRoot as string, source };
}

describe('workspace lifecycle Hook integration', () => {
  it('orders global then actual repos once, emits a new-repo delta, and preserves closure after destroy', async () => {
    await writeConfig(configHome, 'global', [definition('global', HOOK_EVENTS)]);
    const events: HookEvent[] = ['workspace.create.after', 'workspace.repos.added', 'workspace.destroy.before', 'workspace.destroy.after'];
    await repo('a', [definition('a', events)]);
    await repo('b', [definition('b', events)]);
    await repo('c', [definition('c', events)]);
    const started = await startTask(root, 'many', ['a', 'b'], {}, { refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    expect((await entries()).map((entry) => [entry.context.event, entry.context.repo?.name ?? 'global'])).toEqual([
      ['workspace.create.before', 'global'], ['workspace.create.after', 'global'], ['workspace.create.after', 'a'], ['workspace.create.after', 'b']
    ]);
    expect((await entries())[0].workspaceExists).toBe(false);
    expect((await entries()).slice(1).every((entry) => entry.workspaceExists)).toBe(true);
    expect((await startTask(root, 'many', ['a', 'b'], {}, { refreshLocal: false })).hooks).toEqual([]);
    const added = await addReposToTask(root, taskRoot, ['a', 'c'], {}, { refreshLocal: false });
    expect(added).toMatchObject({ addedRepos: ['c'], alreadyPresentRepos: ['a'], mainOperation: 'succeeded' });
    const delta = (await entries()).slice(4);
    expect(delta.map((entry) => entry.context.repo?.name ?? 'global')).toEqual(['global', 'c']);
    expect(delta.every((entry) => entry.context.event === 'workspace.repos.added' && entry.context.workspace.addedRepos.join() === 'c')).toBe(true);
    expect((await addReposToTask(root, taskRoot, ['c'], {}, { refreshLocal: false })).hooks).toEqual([]);
    const manifest = await readManifest(taskRoot);
    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: false });
    expect(await entries()).toHaveLength(6);
    const ended = await endTask(root, taskRoot, true, { reclaim: 'sync' });
    expect(ended).toMatchObject({ mainOperation: 'succeeded', reclaim: { reclaimed: true } });
    const after = (await entries()).filter((entry) => entry.context.event === 'workspace.destroy.after');
    expect(after.map((entry) => entry.context.repo?.name ?? 'global')).toEqual(['global', 'a', 'b', 'c']);
    expect(after.every((entry) => !entry.workspaceExists && entry.context.result.archiveRoot === ended.archiveRoot && entry.context.result.diskReclaimed === true)).toBe(true);
    expect(after.filter((entry) => entry.context.repo).every((entry) => !entry.repoExists && entry.cwd.includes('/hook-runs/artifacts/'))).toBe(true);
    const runs = await listHookRuns(root, manifest.task.id);
    expect(runs.filter((run) => run.context.event === 'workspace.destroy.after').every((run) => run.status === 'succeeded')).toBe(true);
    expect(await listHookRuns(root, 'other')).toEqual([]);
  });

  it('blocks a concurrent repo-cwd retry throughout the destroy-before Hook and reclamation', async () => {
    const started = await single(definition('install', ['workspace.create.after'], { cwd: 'repo' }), 'process.exit(4);');
    const original = (await listHookRuns(root))[0];
    const entered = path.join(base, 'entered'); const release = path.join(base, 'release');
    await writeConfig(configHome, 'global', [definition('barrier', ['workspace.destroy.before'], { args: [entered, release] })],
      "import fs from 'node:fs';fs.writeFileSync(process.argv[2],'entered');while(!fs.existsSync(process.argv[3])) await new Promise(r=>setTimeout(r,10));");
    const ending = endTask(root, started.taskRoot, true, { reclaim: 'sync' });
    try {
      for (let i = 0; i < 200; i++) {
        if (await fs.access(entered).then(() => true, () => false)) break;
        await new Promise(r => setTimeout(r, 10));
      }
      expect(await fs.readFile(entered, 'utf8')).toBe('entered');
      const rejected = await retryHook(root, original.id, 'during-teardown', false);
      expect(rejected).toMatchObject({ status: 'failed', error: 'Workspace Hook execution or teardown is locked.', startedAt: null });
    } finally { await fs.writeFile(release, 'continue'); }
    expect(await ending).toMatchObject({ mainOperation: 'succeeded' });
    await expect(fs.stat(started.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never guesses/install dependencies without a Hook and errors on retired installers', async () => {
    const a = await repo('a');
    for (const file of ['package.json', 'rush.json', 'pnpm-lock.yaml', 'package-lock.json', 'go.mod']) {
      await fs.writeFile(path.join(a.source, file), file.endsWith('.json') ? JSON.stringify({ scripts: { bootstrap: 'exit 99' } }) : 'fixture');
    }
    git(['add', '.'], a.source); git(['commit', '-m', 'manager markers'], a.source);
    const started = await startTask(root, 'no-installer', ['a'], {}, { refreshLocal: false });
    expect(started).toMatchObject({ dependencies: { autoInstall: false, status: 'removed', readiness: 'unverified', warning: null } });
    expect(await listHookRuns(root)).toEqual([]);
    expect(parseDepsMode('off')).toBe('off');
    expect(dependencyMigration(true).warning).toContain('does not disable');
    expect(dependencyMigration().readiness).toBe('unverified');
    for (const value of ['auto', 'force', 'bad', undefined]) expect(() => parseDepsMode(value)).toThrow('removed');
    expect(depsRemoved).toThrow('removed');
    await expect(startTask(root, 'bad-deps', ['a'], {}, { deps: 'auto' as 'off' })).rejects.toMatchObject({ code: 'DEPS_REMOVED' });
    await expect(addReposToTask(root, started.taskRoot as string, ['a'], {}, { deps: 'force' as 'off' })).rejects.toMatchObject({ code: 'DEPS_REMOVED' });
  });

  it('runs committed repo Hooks by default and skips every config of a repo turned off in the registry', async () => {
    const marker = path.join(base, 'ready');
    const a = await repo('a', [definition('install', ['workspace.create.after'], { args: [eventLog, marker] })],
      recorder + 'if (!fs.existsSync(process.argv[3])) process.exit(4);');
    const started = await startTask(root, 'switch', ['a'], {}, { refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const manifest = await readManifest(taskRoot);
    const run = (await listHookRuns(root))[0];
    expect(run).toMatchObject({ status: 'failed', exitCode: 4 }); expect(await entries()).toHaveLength(1);
    expect(publicHookPlan(await planHooks(root, taskRoot, manifest, 'workspace.create.after'))[0]).toMatchObject({ reason: null, resources: expect.any(Array) });
    await addRepo(root, 'a', { localPath: a.source, hooks: false });
    expect((await scanRepos(root, sources, true)).registry!.repos.a.hooks).toBe(false);
    await initRoot(root, { repoDir: sources, repoNames: ['a'] });
    expect((await readRegistry(root)).repos.a.hooks).toBe(false);
    await fs.writeFile(path.join(taskRoot, manifest.repos.a.path, '.chora/hooks.json'), '{invalid');
    expect(await planHooks(root, taskRoot, manifest, 'workspace.create.after')).toEqual([]);
    expect(await endTask(root, taskRoot, false)).toMatchObject({ hooks: { before: [], after: [], failure: [] } });
    await expect(retryHook(root, run.id, 'approval', false)).rejects.toMatchObject({ code: 'BLOCKING_STATE', details: { repo: 'a' } });
    await addRepo(root, 'a', { localPath: a.source });
    expect((await readRegistry(root)).repos.a.hooks).toBeUndefined();
    await expect(planHooks(root, taskRoot, manifest, 'workspace.create.after')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await fs.writeFile(marker, 'ready');
    const retried = await retryHook(root, run.id, 'approval', false);
    expect(retried).toMatchObject({ status: 'succeeded', retryOf: run.id, attempt: 2 });
    expect((await retryHook(root, run.id, 'approval', false)).id).toBe(retried.id);
    await expect(retryHook(root, run.id, 'another', false)).rejects.toThrow('already has a retry');
    await expect(retryHook(root, retried.id, 'success', false)).rejects.toThrow('Only failed');
    expect(await entries()).toHaveLength(2);
    expect((await entries())[1].context.execution.retryOf).toBe(run.id);
    await expect(retryHook(root, run.id, '../escape', false)).rejects.toThrow('idempotency');
    await addRepo(root, 'a', { localPath: a.source, hooks: false });
    const off = await startTask(root, 'switch-off', ['a'], {}, { refreshLocal: false });
    expect(await listHookRuns(root, (await readManifest(off.taskRoot as string)).task.id)).toEqual([]);
  });

  it('vetoes sync pre failures, permits warn, and separates post failures from creation success', async () => {
    await repo('a');
    await writeConfig(configHome, 'global', [definition('pre', ['workspace.create.before']), definition('failure', ['workspace.operation.failed'])], recorder + 'process.exit(7);');
    await expect(startTask(root, 'veto', ['a'], {}, { refreshLocal: false })).rejects.toMatchObject({ code: 'BLOCKING_STATE', details: { failureHooks: { event: 'workspace.operation.failed' } } });
    expect((await fs.readdir(path.join(root, 'tasks'))).filter((name) => name.includes('veto'))).toEqual([]);
    expect((await entries()).map((entry) => entry.context.event)).toEqual(['workspace.create.before', 'workspace.operation.failed']);
    await writeConfig(configHome, 'global', [definition('pre', ['workspace.create.before'], { on_failure: 'warn' }), definition('post', ['workspace.create.after'])], recorder + 'process.exit(9);');
    const started = await startTask(root, 'warn', ['a'], {}, { refreshLocal: false });
    expect(started).toMatchObject({ mainOperation: 'succeeded', hooks: [{ veto: false, runs: [{ status: 'failed' }] }, { veto: false, runs: [{ status: 'failed' }] }] });
    await expect(fs.stat(started.taskRoot as string)).resolves.toBeDefined();
  });

  it('returns main success for invalid post configuration and makes dry-runs mutation-free', async () => {
    const a = await repo('a');
    const dry = await startTask(root, 'dry', ['a'], {}, { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, repoHooks: 'unavailable-until-materialization' });
    await expect(fs.stat(dry.taskRoot as string)).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.mkdir(path.join(a.source, '.chora'));
    await fs.writeFile(path.join(a.source, '.chora/hooks.json'), '{invalid');
    git(['add', '.'], a.source); git(['commit', '-m', 'invalid config'], a.source);
    const started = await startTask(root, 'post-invalid', ['a'], {}, { refreshLocal: false });
    expect(started).toMatchObject({ mainOperation: 'succeeded', hooks: [expect.anything(), { event: 'workspace.create.after', error: expect.any(String) }] });
    const noOp = await startTask(root, 'post-invalid', ['a'], {}, { dryRun: true });
    expect(noOp).toMatchObject({ resumed: true, hooks: [] });
    await repo('b');
    const added = await addReposToTask(root, started.taskRoot as string, ['b'], {}, { dryRun: true });
    expect(added).toMatchObject({ dryRun: true, addedRepos: ['b'] });
    expect(Object.keys((await readManifest(started.taskRoot as string)).repos)).toEqual(['a']);
  });

  it('preserves literal argv and structured JSON context without executable interpolation', async () => {
    const args = ['spaces and 中文', '$(touch injected)', '`false`', 'line\nbreak', '"quoted"'];
    await single(definition('literal', ['workspace.create.after'], { args: [eventLog, ...args] }));
    const [entry] = await entries();
    expect(entry.args).toEqual(args);
    expect(entry.context).toMatchObject({ schemaVersion: 1, event: 'workspace.create.after', phase: 'after', operation: 'create', result: { status: 'succeeded', archiveRoot: null } });
    expect(entry.context.runId).toMatch(/^[a-f0-9-]{36}$/);
    expect(entry.context.eventId).not.toBe(entry.context.runId);
  });

  it('persists an asynchronous run across CLI return and prevents live repo cwd reclamation', async () => {
    const gate = path.join(base, 'gate');
    const script = `import fs from 'node:fs';\nwhile (!fs.existsSync(process.argv[3])) await new Promise(r=>setTimeout(r,20));\n` + recorder.replace("import fs from 'node:fs';", '');
    const { taskRoot } = await single(definition('async', ['workspace.create.after'], { mode: 'async', cwd: 'repo', args: [eventLog, gate] }), script);
    const run = (await listHookRuns(root))[0];
    expect(['queued', 'running']).toContain(run.status);
    expect(await entries()).toEqual([]);
    await expect(waitForHook(root, run.id, 0)).rejects.toThrow('not been cancelled');
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toThrow('may still be using');
    await fs.writeFile(gate, 'release');
    expect((await waitForHook(root, run.id, 10)).status).toBe('succeeded');
    expect((await entries())[0].cwd).toContain('/repos/a');
    await endTask(root, taskRoot, true, { reclaim: 'sync' });
    expect((await readRun(root, run.id)).status).toBe('succeeded');
  });

  it('runs asynchronous destroy scripts and declared resources after the original repo is gone', async () => {
    const gate = path.join(base, 'destroy-gate');
    const script = `import fs from 'node:fs';\nwhile (!fs.existsSync(process.argv[3])) await new Promise(r=>setTimeout(r,20));\nif (fs.readFileSync('payload.txt','utf8') !== 'closure') process.exit(81);\n` + recorder.replace("import fs from 'node:fs';", '');
    const a = await repo('a');
    await fs.writeFile(path.join(a.source, 'payload.txt'), 'closure');
    await writeConfig(a.source, 'repo', [definition('after', ['workspace.destroy.after'], { mode: 'async', resources: ['payload.txt'], args: [eventLog, gate] })], script);
    git(['add', '.'], a.source); git(['commit', '-m', 'closure'], a.source);
    const started = await startTask(root, 'closure', ['a'], {}, { refreshLocal: false });
    const ended = await endTask(root, started.taskRoot as string, true, { reclaim: 'sync' });
    expect(await entries()).toEqual([]);
    await expect(fs.stat(started.taskRoot as string)).rejects.toMatchObject({ code: 'ENOENT' });
    const run = (await listHookRuns(root)).find((item) => item.hookId === 'after')!;
    await fs.writeFile(gate, 'release');
    expect((await waitForHook(root, run.id, 10)).status).toBe('succeeded');
    expect((await entries())[0]).toMatchObject({ workspaceExists: false, repoExists: false, context: { result: { archiveRoot: ended.archiveRoot } } });
    expect(await fs.readFile(run.stdoutPath, 'utf8')).toBe('');
  });

  it('bounds a script ignoring SIGTERM and a grandchild holding inherited output', async () => {
    const script = `import {spawn} from 'node:child_process';\nprocess.on('SIGTERM',()=>{});\nspawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});\nsetInterval(()=>{},1000);`;
    const { started } = await single(definition('timeout', ['workspace.create.after'], { timeout_ms: 150 }), script);
    expect(started).toMatchObject({ mainOperation: 'succeeded' });
    const run = (await listHookRuns(root))[0];
    expect(run).toMatchObject({ status: 'timed-out', exitCode: 124 });
    expect((await waitForHook(root, run.id, 0)).status).toBe('timed-out');
    await expect(waitForHook(root, run.id, -1)).rejects.toThrow('nonnegative');
  });

  it('refuses unavailable destroy closures before touching workspace and protects original dirty checks', async () => {
    const { taskRoot } = await single(definition('close', ['workspace.destroy.after']));
    const manifest = await readManifest(taskRoot);
    await fs.unlink(path.join(taskRoot, manifest.repos.a.path, 'hook.mjs'));
    await expect(endTask(root, taskRoot, true)).rejects.toThrow('blocking repository state');
    git(['checkout', '--', 'hook.mjs'], path.join(taskRoot, manifest.repos.a.path));
    const config = path.join(taskRoot, manifest.repos.a.path, '.chora/hooks.json');
    const value = JSON.parse(await fs.readFile(config, 'utf8')); value.hooks[0].resources = ['missing.txt'];
    await fs.writeFile(config, JSON.stringify(value));
    git(['add', '.'], path.join(taskRoot, manifest.repos.a.path)); git(['-c', 'user.email=hooks@example.local', '-c', 'user.name=Hook test', 'commit', '-m', 'missing closure'], path.join(taskRoot, manifest.repos.a.path));
    await expect(endTask(root, taskRoot, true, { archiveUnpushed: true })).rejects.toThrow('ENOENT');
    await expect(fs.stat(taskRoot)).resolves.toBeDefined();
    expect(await fs.readdir(path.join(root, 'archive'))).toEqual([]);
  });

  it('vetoes before timeouts and rechecks tracked changes made by a destruction Hook', async () => {
    await repo('a');
    await writeConfig(configHome, 'global', [definition('timeout', ['workspace.create.before'], { timeout_ms: 80 })], 'setInterval(()=>{},1000);');
    await expect(startTask(root, 'timed-pre', ['a'], {}, { refreshLocal: false })).rejects.toMatchObject({ code: 'BLOCKING_STATE', details: { hooks: { veto: true, runs: [{ status: 'timed-out' }] } } });
    await fs.unlink(path.join(configHome, 'hooks.json'));
    const source = path.join(sources, 'a');
    await writeConfig(source, 'repo', [definition('change', ['workspace.destroy.before', 'workspace.operation.failed'])],
      recorder + "if (context.event === 'workspace.destroy.before') fs.appendFileSync(context.repo.path + '/README.md','changed-by-hook');");
    git(['add', '.'], source); git(['commit', '-m', 'destruction hook'], source);
    const started = await startTask(root, 'recheck', ['a'], {}, { refreshLocal: false });
    await expect(endTask(root, started.taskRoot as string, true, { reclaim: 'sync' })).rejects.toMatchObject({
      code: 'BLOCKING_STATE', message: 'Task state changed during teardown.', details: { failureHooks: { event: 'workspace.operation.failed' } }
    });
    await expect(fs.stat(started.taskRoot as string)).resolves.toBeDefined();
    const failures = (await entries()).filter((entry) => entry.context.event === 'workspace.operation.failed');
    expect(failures).toHaveLength(1); expect(failures[0].context.result.status).toBe('failed');
    expect(await fs.readdir(path.join(root, 'archive'))).toEqual([]);
  });

  it('preserves committed success when lock release fails and reports precommit release failure', async () => {
    await repo('a');
    const schema = JSON.parse(await fs.readFile(path.join(process.cwd(), 'docs/json-schemas/end-result.schema.json'), 'utf8'));
    const validate = new Ajv2020({ strict: true }).compile(schema);
    for (const maintenance of [false, true]) {
      const started = await startTask(root, `unlock-${maintenance}`, ['a'], {}, { refreshLocal: false });
      const rm = fs.rm.bind(fs); const unlink = fs.unlink.bind(fs);
      const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
        if (maintenance && String(args[0]).startsWith(`${started.taskRoot}.terminating-`)) throw new Error('disk busy');
        return rm(...args);
      });
      const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation(async (...args) => {
        if (String(args[0]).includes('/workspace-locks/')) throw new Error('unlock denied');
        return unlink(...args);
      });
      const ended = await endTask(root, started.taskRoot as string, true, { reclaim: 'sync' });
      rmSpy.mockRestore(); unlinkSpy.mockRestore();
      expect(ended).toMatchObject({ mainOperation: 'succeeded', archiveRoot: expect.any(String), maintenanceError: expect.stringContaining('Hook lock release failed: unlock denied') });
      expect(validate({ ok: true, command: 'end', data: ended }), JSON.stringify(validate.errors)).toBe(true);
      if (maintenance) expect(ended.maintenanceError).toContain('disk busy');
      await expect(fs.stat(started.taskRoot as string)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    const started = await startTask(root, 'pre-unlock', ['a'], {}, { refreshLocal: false });
    await writeConfig(configHome, 'global', [definition('block', ['workspace.destroy.before'])], 'process.exit(1);');
    const unlink = fs.unlink.bind(fs);
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation(async (...args) => {
      if (String(args[0]).includes('/workspace-locks/')) throw new Error('precommit unlock denied');
      return unlink(...args);
    });
    await expect(endTask(root, started.taskRoot as string, true)).rejects.toThrow('precommit unlock denied');
    unlinkSpy.mockRestore();
    await expect(fs.stat(started.taskRoot as string)).resolves.toBeDefined();
  });

  it('preserves logical destroy success for post errors, maintenance errors, and both together', async () => {
    await repo('a');
    await writeConfig(configHome, 'global', [definition('after', ['workspace.destroy.after'])]);
    const schema = JSON.parse(await fs.readFile(path.join(process.cwd(), 'docs/json-schemas/end-result.schema.json'), 'utf8'));
    const validate = new Ajv2020({ strict: true }).compile(schema);
    for (const [name, maintenanceError, postError] of [
      ['post', false, true], ['maintenance', true, false], ['double', true, true]
    ] as const) {
      const started = await startTask(root, name, ['a'], {}, { refreshLocal: false });
      const taskRoot = started.taskRoot as string;
      const rm = fs.rm.bind(fs); const rename = fs.rename.bind(fs); const mkdir = fs.mkdir.bind(fs);
      let committed = false;
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
        await rename(...args); if (args[0] === taskRoot) committed = true;
      });
      const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
        if (maintenanceError && committed && String(args[0]).startsWith(`${taskRoot}.terminating-`)) throw new Error('fixture disk busy');
        return rm(...args);
      });
      const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
        if (postError && committed && String(args[0]).includes('/hook-runs/event-claims/')) throw new Error('fixture post dispatch denied');
        return mkdir(...args);
      });
      const ended = await endTask(root, taskRoot, true, { reclaim: 'sync' });
      renameSpy.mockRestore(); rmSpy.mockRestore(); mkdirSpy.mockRestore();
      expect(ended).toMatchObject({ mainOperation: 'succeeded', removedTaskRoot: taskRoot, archiveRoot: expect.any(String) });
      expect(validate({ ok: true, command: 'end', data: ended }), JSON.stringify(validate.errors)).toBe(true);
      await expect(fs.stat(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.join(ended.archiveRoot as string, 'context/manifest.yaml'))).resolves.toBeDefined();
      if (maintenanceError) expect(ended.maintenanceError).toBe('fixture disk busy');
      if (postError) expect((ended.hooks as unknown[])[1]).toEqual({ event: 'workspace.destroy.after', error: 'fixture post dispatch denied' });
    }
    expect((await entries())[0].context.result).toMatchObject({ status: 'succeeded', diskReclaimed: false, archiveRoot: expect.any(String) });
  });
});

describe('Hook persistence and explicit recovery', () => {
  it('never replays a repeated event or claimed run, and exposes interrupted outcomes', async () => {
    const { taskRoot } = await single();
    const manifest = await readManifest(taskRoot);
    const event = await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.after', { operation: 'create' });
    await dispatchHookEvent(root, event, successfulHookResult);
    await dispatchHookEvent(root, event, successfulHookResult);
    expect(await entries()).toHaveLength(2);
    expect((await executeHookRun(root, event.runIds[0])).status).toBe('succeeded');
    expect(await claimRun(root, event.runIds[0])).toBe(false);
    const run = await readRun(root, event.runIds[0]);
    await saveRun(root, { ...run, status: 'running', pid: 2_147_483_647 });
    expect((await readRun(root, run.id)).status).toBe('unknown');
    await expect(retryHook(root, run.id, 'unknown', false)).rejects.toThrow('Unknown or abandoned Hook outcome');
    const retried = await retryHook(root, run.id, 'unknown', true);
    expect(retried).toMatchObject({ status: 'succeeded', retryOf: run.id });
    expect((await resolveHookRun(root, run.id, 'verified child is stopped', false)).status).toBe('unknown');
    expect((await resolveHookRun(root, run.id, 'verified child is stopped', true)).status).toBe('abandoned');
    await expect(resolveHookRun(root, retried.id, 'done', true)).rejects.toThrow('Only unknown');
    await expect(resolveHookRun(root, run.id, '', true)).rejects.toThrow('Explain');
    await saveRun(root, { ...run, status: 'queued', pid: null, heartbeatAt: '2000-01-01T00:00:00Z' });
    expect((await readRun(root, run.id)).status).toBe('unknown');
    expect(await entries()).toHaveLength(3);
  });

  it('allows one concurrent retry and resolves never-dispatched/unknown repo-cwd attempts explicitly', async () => {
    const { taskRoot } = await single(definition('retry', ['workspace.create.after'], { cwd: 'repo' }), recorder + 'process.exit(5)');
    const original = (await listHookRuns(root))[0];
    const [a, b] = await Promise.all([retryHook(root, original.id, 'same', false), retryHook(root, original.id, 'same', false)]);
    expect(a.id).toBe(b.id);
    expect(await entries()).toHaveLength(2);
    const runs = await listHookRuns(root);
    expect(runs.filter((run) => run.status === 'prepared')).toEqual([]);
    await saveRun(root, { ...original, status: 'unknown' });
    await expect(assertNoLiveRepoHooks(root, original.taskId)).rejects.toThrow('may still');
    await resolveHookRun(root, original.id, 'verified no remaining fixture process', true);
    await assertNoLiveRepoHooks(root, original.taskId);
    await endTask(root, taskRoot, true, { reclaim: 'sync' });
  });

  it('checks snapshot integrity before retry, and invalid IDs', async () => {
    await single(definition('fail', ['workspace.create.after']), 'process.exit(3);');
    const run = (await listHookRuns(root))[0];
    await fs.appendFile(path.join(run.snapshotRoot, 'hook.mjs'), '\n// tampered');
    await expect(retryHook(root, run.id, 'tampered', false)).rejects.toThrow('integrity');
    expect(() => recordPath(root, '../escape')).toThrow('Invalid');
    await expect(readRun(root, newHookId())).rejects.toThrow('does not exist');
  });

  it('rejects state symlinks and interpreter symlinks into the workspace before preparation', async () => {
    const { taskRoot } = await single();
    const manifest = await readManifest(taskRoot);
    const relocated = path.join(base, 'old-state');
    await fs.rename(path.join(root, 'hook-runs'), relocated);
    await fs.symlink(taskRoot, path.join(root, 'hook-runs'));
    await expect(prepareHookEvent(root, taskRoot, manifest, 'workspace.destroy.after', { operation: 'destroy' })).rejects.toThrow('symlink');
    await fs.unlink(path.join(root, 'hook-runs')); await fs.rename(relocated, path.join(root, 'hook-runs'));
    await expect(assertDurableHookStore(taskRoot, taskRoot)).rejects.toThrow('outside');
    const interpreter = path.join(taskRoot, manifest.repos.a.path, 'interpreter');
    await fs.writeFile(interpreter, '#!/bin/sh\nexit 0'); await fs.chmod(interpreter, 0o755);
    const link = path.join(base, 'interpreter'); await fs.symlink(interpreter, link);
    const cfg = await writeConfig(configHome, 'global', [definition('bad', ['workspace.destroy.after'], { interpreter: link })]);
    expect(cfg).toBeTruthy();
    await expect(prepareHookEvent(root, taskRoot, manifest, 'workspace.destroy.after', { operation: 'destroy' })).rejects.toThrow('interpreter must live outside');
  });

  it('retains the original failure when failure notification configuration itself is invalid', async () => {
    const { taskRoot } = await single();
    await fs.writeFile(path.join(configHome, 'hooks.json'), '{broken');
    expect(await failureHooks(root, taskRoot, await readManifest(taskRoot), { operation: 'destroy' }, new Error('original'))).toMatchObject({ notificationError: expect.any(String) });
  });
});
