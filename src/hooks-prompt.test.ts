import fs from 'node:fs/promises';
import os from 'node:os';
import { Ajv2020 } from 'ajv/dist/2020.js';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initRoot } from './init.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { readManifest, writeManifest } from './manifest.js';
import { addReposToTask, endTask, startTask } from './task.js';
import { createProgram, runCli } from './index.js';
import { planHooks } from './hooks-config.js';
import { listHookRuns, newHookId, readRun, saveRun, waitForHook } from './hooks-store.js';
import { publishHookOperation, readHookOperation, saveHookOperation, type HookOperation } from './hooks-operation-store.js';
import { beginHookOperation, finishHookMain, mergeMaintenanceErrors, prepareLifecycleHookEvent, resolveHookOperation, type CallerFollowUp } from './hooks-operation.js';
import { callerConfirmation } from './hooks-order.js';
import { resolveAgentRunner } from './agent-runners.js';
import { createAgentHookRequest } from './hooks-prompt.js';
import { dispatchHookEvent, executeHookRun, failureHooks, fireHooks, pendingHookResult, prepareHookEvent, retryHook } from './hooks.js';
import type { Manifest } from './types.js';

let base: string, root: string, config: string, source: string, log: string, orderLog: string;
const runnerScript = `import fs from 'node:fs';
const request = JSON.parse(fs.readFileSync(process.env.CHORA_AGENT_REQUEST, 'utf8'));
const mode = process.argv[2]; const log = process.argv[3];
if (mode === 'gate') while (!fs.existsSync(process.argv[4])) await new Promise(r => setTimeout(r, 10));
fs.appendFileSync(log, JSON.stringify({request, cwd:process.cwd(), argv:process.argv.slice(4)})+'\\n');
if (mode === 'missing') process.exit(0);
if (mode === 'invalid') fs.writeFileSync(process.env.CHORA_AGENT_RESULT, '{}');
else fs.writeFileSync(process.env.CHORA_AGENT_RESULT, JSON.stringify({schemaVersion:1, runId:request.runId,
 eventId:request.eventId, taskId:mode==='mismatch'?'another-task':request.taskId, requestDigest:request.requestDigest,
 status:mode==='failed'?'failed':'succeeded', summary:'fixture result'}));
if (mode === 'exit') process.exit(7);
`;
const recorderScript = `import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.CHORA_HOOK_CONTEXT, 'utf8'));
fs.appendFileSync(process.argv[2], JSON.stringify({label:process.argv[3], event:context.event, result:context.result.status})+'\\n');
if (process.argv[4]) fs.writeFileSync(process.argv[4], process.argv[5]);
if (process.argv[3].startsWith('fail-')) process.exit(9);
`;
const PROMPT = 'Inspect the task and record the result.';
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-prompt-hook-'));
  root = path.join(base, 'root'); config = path.join(base, 'config'); source = path.join(base, 'sources/one');
  log = path.join(base, 'executions.jsonl'); orderLog = path.join(base, 'order.jsonl');
  await fs.mkdir(config); await fs.mkdir(source, { recursive: true });
  vi.stubEnv('CHORA_CONFIG_HOME', config);
  await fs.writeFile(path.join(source, 'README.md'), 'fixture');
  git(['init', '-b', 'main'], source); git(['config', 'user.name', 'Fixture'], source); git(['config', 'user.email', 'fixture@example.local'], source);
  git(['add', '.'], source); git(['commit', '-m', 'fixture'], source);
  await initRoot(root); await scanRepos(root, path.dirname(source), true);
  await fs.writeFile(path.join(config, 'runner.mjs'), runnerScript);
  await runner();
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(base, { recursive: true, force: true }); });
async function runner(mode = 'success', extra: string[] = []) {
  await fs.writeFile(path.join(config, 'agent-runners.json'), JSON.stringify({ schema_version: 1,
    runners: { fixture: { executable: process.execPath, args: [path.join(config, 'runner.mjs'), mode, log, ...extra] } } }));
}
function prompt(id: string, events: string[], extra: Record<string, unknown> = {}) {
  return { id, type: 'prompt', prompt_file: 'prompt.md', enabled: true, events, executor: 'caller', timeout_ms: 30_000, ...extra };
}
function script(id: string, events: string[], extra: Record<string, unknown> = {}) {
  return { id, enabled: true, events, script: 'record.mjs', interpreter: process.execPath, args: [orderLog, id], ...extra };
}
async function global(hooks: Record<string, unknown>[], files: Record<string, string> = {}) {
  await fs.writeFile(path.join(config, 'prompt.md'), PROMPT);
  await fs.writeFile(path.join(config, 'record.mjs'), recorderScript);
  for (const [name, contents] of Object.entries(files)) await fs.writeFile(path.join(config, name), contents);
  await fs.writeFile(path.join(config, 'hooks.json'), JSON.stringify({ schema_version: 1, hooks }));
}
async function repoHooks(hooks: Record<string, unknown>[], text = 'Repo caller prompt') {
  await fs.mkdir(path.join(source, '.chora'), { recursive: true });
  await fs.writeFile(path.join(source, 'prompt.md'), text); await fs.writeFile(path.join(source, 'record.mjs'), recorderScript);
  await fs.writeFile(path.join(source, '.chora/hooks.json'), JSON.stringify({ schema_version: 1, hooks }));
  git(['add', '.'], source); git(['commit', '-m', 'repo hooks'], source);
}
async function records() { return (await fs.readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { request: { context: { result: { archiveRoot: string | null } } }; cwd: string; argv: string[] }); }
async function executed() {
  try { return (await fs.readFile(orderLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { label: string; event: string; result: string }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
async function entries(directory: string) {
  try { return (await fs.readdir(directory)).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
async function operations(): Promise<HookOperation[]> {
  const found = await Promise.all((await entries(path.join(root, 'hook-runs/operations'))).map((file) => readHookOperation(root, file.slice(0, -'.json'.length))));
  return found.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
let ajv: Ajv2020 | undefined;
async function valid(schemaName: string, value: unknown) {
  if (!ajv) {
    ajv = new Ajv2020({ strict: true });
    const dir = path.join(process.cwd(), 'docs/json-schemas');
    for (const file of await fs.readdir(dir)) if (file.endsWith('.schema.json')) ajv.addSchema(JSON.parse(await fs.readFile(path.join(dir, file), 'utf8')), file);
  }
  const validate = ajv.getSchema(`${schemaName}.schema.json`)!;
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}
async function cli(...args: string[]) {
  const out: string[] = [], err: string[] = []; let code = 0;
  await runCli(['node', 'chora', '--root', root, '--json', ...args], { stdout: (value) => out.push(value), stderr: (value) => err.push(value), setExitCode: (value) => { code = value; } });
  return { code, output: out.length ? JSON.parse(out.join('\n')) : null, error: err.length ? JSON.parse(err.join('\n')) : null };
}
function onOperationLock(slug: string, change: () => Promise<unknown>) {
  const link = fs.link.bind(fs); let changed = false;
  const spy = vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (!changed && String(args[1]).includes('/workspace-locks/') && JSON.parse(await fs.readFile(args[0], 'utf8')).taskId === `operation:${slug}`) {
      changed = true; await change();
    }
    return link(...args);
  });
  return () => spy.mockRestore();
}
const step = (hookId: string, type = 'script', scope = 'global', repo: string | null = null) => ({ hookId, scope, repo, type, mode: 'sync' });
const later = { repoHooks: 'planned-after-materialization' };
const main = { stage: 'main', event: null, when: 'always', hooks: [] };
type Summary = { event: string; runIds: string[]; runs: Array<{ id: string; hookId: string; status: string; error: string | null }> };
const statuses = (summaries: Summary[]) => summaries.map((summary) => [summary.event, summary.runs.map((run) => [run.hookId, run.status])]);
const outcome = (run: Summary['runs'][number]) => [run.hookId, run.status, run.error];
function failCallerHandoff(kind: 'request' | 'save', hookId: string) {
  const rename = fs.rename.bind(fs); let denied = false;
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    const target = String(to);
    if (kind === 'request' && path.basename(target) === 'agent-request.json' && (await readRun(root, path.basename(path.dirname(target)))).hookId === hookId) {
      throw new Error('fixture request write denied');
    }
    if (kind === 'save' && !denied && path.dirname(target) === path.join(root, 'hook-runs/runs')) {
      const saved = JSON.parse(await fs.readFile(from, 'utf8')) as { hookId: string; status: string };
      if (saved.hookId === hookId && saved.status === 'handed-off') { denied = true; throw new Error('fixture run save denied'); }
    }
    return rename(from, to);
  });
  return () => spy.mockRestore();
}

it('gates create-before caller prompts before anything exists, then runs the confirmed operation in the printed order', async () => {
  await global([prompt('first', ['workspace.create.before']), prompt('second', ['workspace.create.before'], { prompt_file: 'second.md' }),
    script('check', ['workspace.create.before']), script('failed', ['workspace.operation.failed']), prompt('oops', ['workspace.operation.failed'])],
  { 'second.md': 'Confirm the second step.' });
  const args = ['start', 'gated', '--repo', 'one', '--no-refresh-local'];
  const gated = await cli(...args);
  expect(gated.code).toBe(6); expect(gated.output).toBeNull();
  await valid('hook-confirmation-error', gated.error); await valid('command-result', gated.error);
  const details = gated.error.error.details;
  expect(gated.error).toMatchObject({ ok: false, command: 'start', error: { code: 'HOOK_CONFIRMATION_REQUIRED',
    message: 'Caller prompt Hooks must be performed and confirmed before this operation starts.',
    hint: `Nothing has run. Perform details.prompts in order, then rerun the same command with --confirm ${details.token}.` } });
  expect(details.token).toMatch(/^[a-f0-9]{32}$/);
  expect(details).not.toHaveProperty('staleConfirmation'); expect(details).not.toHaveProperty('operationId');
  expect(details.context).toEqual({ event: 'workspace.create.before', phase: 'before', operation: 'create', task: { slug: 'gated' }, workspace: { repos: ['one'] } });
  const configPath = path.join(config, 'hooks.json');
  expect(details.prompts).toEqual([
    { hookId: 'first', scope: 'global', repo: null, configPath, digest: expect.stringMatching(/^[a-f0-9]{64}$/), prompt: PROMPT },
    { hookId: 'second', scope: 'global', repo: null, configPath, digest: details.prompts[0].digest, prompt: 'Confirm the second step.' }
  ]);
  expect(details.order).toEqual([
    { stage: 'confirm', event: 'workspace.create.before', when: 'always', hooks: [step('first', 'prompt'), step('second', 'prompt')] },
    { stage: 'run', event: 'workspace.create.before', when: 'always', hooks: [step('check')] },
    main,
    { stage: 'run', event: 'workspace.create.after', when: 'always', hooks: [], ...later },
    { stage: 'run', event: 'workspace.operation.failed', when: 'on-failure', hooks: [step('failed')], ...later },
    { stage: 'follow-up', event: 'workspace.operation.failed', when: 'on-failure', hooks: [step('oops', 'prompt')], ...later }
  ]);
  const nothingCreated = async () => {
    expect(await entries(path.join(root, 'tasks'))).toEqual([]);
    await expect(fs.stat(path.join(root, 'hook-runs'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await executed()).toEqual([]);
  };
  await nothingCreated();

  const wrong = await cli(...args, '--confirm', 'f'.repeat(32));
  expect(wrong.code).toBe(6); await valid('hook-confirmation-error', wrong.error);
  expect(wrong.error.error.details).toEqual({ ...details, staleConfirmation: 'f'.repeat(32) });
  const dry = await cli(...args, '--dry-run');
  expect(dry.code).toBe(0); await valid('start-result', dry.output);
  expect(dry.output.data.hookOrder).toEqual(details.order);
  expect(dry.output.data.hooks.map((entry: { hook: { id: string }; stage: string }) => [entry.hook.id, entry.stage])).toEqual([['first', 'confirm'], ['second', 'confirm'], ['check', 'run']]);
  await fs.writeFile(path.join(config, 'second.md'), 'Confirm the changed second step.');
  const changed = await cli(...args, '--confirm', details.token);
  expect(changed.code).toBe(6); await valid('hook-confirmation-error', changed.error);
  const current = changed.error.error.details;
  expect(current).toMatchObject({ staleConfirmation: details.token, prompts: [{ prompt: PROMPT }, { prompt: 'Confirm the changed second step.' }] });
  expect(current.token).not.toBe(details.token);
  await nothingCreated();

  const created = await cli(...args, '--confirm', current.token);
  expect(created.code).toBe(0); await valid('start-result', created.output);
  const data = created.output.data;
  expect(statuses(data.hooks)).toEqual([
    ['workspace.create.before', [['first', 'handed-off'], ['second', 'handed-off'], ['check', 'succeeded']]], ['workspace.create.after', []]]);
  for (const summary of data.hooks) await valid('hook-summary', summary);
  expect(data).not.toHaveProperty('callerFollowUps');
  expect(await executed()).toEqual([{ label: 'check', event: 'workspace.create.before', result: 'pending' }]);
  const [first, second] = await Promise.all(data.hooks[0].runIds.slice(0, 2).map((id: string) => readRun(root, id)));
  for (const [run, text] of [[first, PROMPT], [second, 'Confirm the changed second step.']] as const) {
    expect(run.status).toBe('handed-off'); expect(run.startedAt).toBe(run.endedAt);
    expect(run.request).toMatchObject({ runId: run.id, taskId: data.task.id, operationId: run.operationId, prompt: text,
      context: { event: 'workspace.create.before', phase: 'before', task: data.task, workspace: { taskRoot: data.taskRoot }, result: { status: 'pending' } } });
    expect(JSON.parse(await fs.readFile(path.join(path.dirname(run.stdoutPath), 'agent-request.json'), 'utf8'))).toEqual(run.request);
    await valid('hook-run', run); await valid('agent-hook-request', run.request);
  }
  const operation = await readHookOperation(root, first.operationId!);
  expect(operation).toMatchObject({ kind: 'create', status: 'succeeded', failure: null }); await valid('hook-operation', operation);

  const resumedDry = await cli('start', 'gated', '--repo', 'one', '--dry-run');
  await valid('start-result', resumedDry.output);
  expect(resumedDry.output.data).toMatchObject({ resumed: true, hooks: [], hookOrder: [main,
    { stage: 'run', event: 'workspace.operation.failed', when: 'on-failure', hooks: [step('failed')], ...later },
    { stage: 'follow-up', event: 'workspace.operation.failed', when: 'on-failure', hooks: [step('oops', 'prompt')], ...later }] });
  const resumed = await cli(...args);
  expect(resumed.code).toBe(0); expect(resumed.output.data).toMatchObject({ resumed: true, taskRoot: data.taskRoot, hooks: [] });
  expect((await listHookRuns(root)).map((run) => run.hookId).sort()).toEqual(['check', 'first', 'second']);
});

it('gates destroy-before caller prompts without touching the task, then tears it down and returns destroy-after follow-ups', async () => {
  await global([prompt('closeout', ['workspace.destroy.before']), script('check', ['workspace.destroy.before']),
    script('gone', ['workspace.destroy.after']), prompt('report', ['workspace.destroy.after']), script('failed', ['workspace.operation.failed'])]);
  const created = await startTask(root, 'ending', ['one'], {}, { refreshLocal: false });
  const taskRoot = created.taskRoot as string, manifest = await readManifest(taskRoot);
  const [operationsBefore, runsBefore] = [await operations(), await listHookRuns(root)];
  const gated = await cli('end', taskRoot, '--execute', '--reclaim-sync');
  expect(gated.code).toBe(6); await valid('hook-confirmation-error', gated.error); await valid('command-result', gated.error);
  const details = gated.error.error.details;
  expect(details.context).toEqual({ event: 'workspace.destroy.before', phase: 'before', operation: 'destroy', task: manifest.task, workspace: { taskRoot, repos: ['one'] } });
  expect(details.prompts).toEqual([{ hookId: 'closeout', scope: 'global', repo: null, configPath: path.join(config, 'hooks.json'), digest: expect.any(String), prompt: PROMPT }]);
  expect(details.order).toEqual([
    { stage: 'confirm', event: 'workspace.destroy.before', when: 'always', hooks: [step('closeout', 'prompt')] },
    { stage: 'run', event: 'workspace.destroy.before', when: 'always', hooks: [step('check')] },
    main,
    { stage: 'run', event: 'workspace.destroy.after', when: 'always', hooks: [step('gone')] },
    { stage: 'follow-up', event: 'workspace.destroy.after', when: 'always', hooks: [step('report', 'prompt')] },
    { stage: 'run', event: 'workspace.operation.failed', when: 'on-failure', hooks: [step('failed')] }
  ]);
  expect(await readManifest(taskRoot)).toEqual(manifest);
  expect(git(['status', '--porcelain'], path.join(taskRoot, 'repos/one')).stdout).toBe('');
  expect(await operations()).toEqual(operationsBefore); expect(await listHookRuns(root)).toEqual(runsBefore);
  expect(await executed()).toEqual([]); expect(await entries(path.join(root, 'archive'))).toEqual([]);

  const dry = await cli('end', taskRoot, '--dry-run');
  expect(dry.code).toBe(0); await valid('end-result', dry.output);
  const stages = (plan: Array<{ hook: { id: string }; stage: string }>) => plan.map((entry) => [entry.hook.id, entry.stage]);
  expect(dry.output.data.hookOrder).toEqual(details.order);
  expect(stages(dry.output.data.hooks.before)).toEqual([['closeout', 'confirm'], ['check', 'run']]);
  expect(stages(dry.output.data.hooks.after)).toEqual([['gone', 'run'], ['report', 'follow-up']]);
  expect(stages(dry.output.data.hooks.failure)).toEqual([['failed', 'run']]);
  const stale = await cli('end', taskRoot, '--execute', '--reclaim-sync', '--confirm', '0'.repeat(32));
  expect(stale.error.error.details).toMatchObject({ token: details.token, staleConfirmation: '0'.repeat(32), order: details.order });

  const ended = await cli('end', taskRoot, '--execute', '--reclaim-sync', '--confirm', details.token);
  expect(ended.code).toBe(0); await valid('end-result', ended.output);
  const data = ended.output.data;
  expect(statuses(data.hooks)).toEqual([
    ['workspace.destroy.before', [['closeout', 'handed-off'], ['check', 'succeeded']]],
    ['workspace.destroy.after', [['gone', 'succeeded'], ['report', 'handed-off']]]]);
  expect(await executed()).toEqual([{ label: 'check', event: 'workspace.destroy.before', result: 'pending' }, { label: 'gone', event: 'workspace.destroy.after', result: 'succeeded' }]);
  expect(data.callerFollowUps).toEqual([{ runId: data.hooks[1].runs[1].id, event: 'workspace.destroy.after', hookId: 'report', scope: 'global', repo: null,
    request: expect.objectContaining({ prompt: PROMPT, context: expect.objectContaining({ event: 'workspace.destroy.after',
      result: { status: 'succeeded', error: null, archiveRoot: data.archiveRoot, diskReclaimed: true } }) }) }]);
  await valid('agent-hook-request', data.callerFollowUps[0].request);
  expect(await readRun(root, data.callerFollowUps[0].runId)).toMatchObject({ status: 'handed-off', request: data.callerFollowUps[0].request });
  await expect(fs.stat(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' }); await fs.access(data.archiveRoot);
});

it('rejects a caller prompt changed after confirmation inside the operation without running any Hook, then accepts the new token', async () => {
  await global([prompt('ask', ['workspace.create.before', 'workspace.destroy.before']), script('failed', ['workspace.operation.failed'])]);
  const args = ['start', 'raced', '--repo', 'one', '--no-refresh-local'];
  const token = (await cli(...args)).error.error.details.token as string;
  let restore = onOperationLock('raced', () => fs.writeFile(path.join(config, 'prompt.md'), 'Changed while the lock was acquired.'));
  const raced = await cli(...args, '--confirm', token); restore();
  expect(raced.code).toBe(6); await valid('hook-confirmation-error', raced.error); await valid('command-result', raced.error);
  const details = raced.error.error.details;
  expect(details).toMatchObject({ event: 'workspace.create.before', staleConfirmation: token, operationId: expect.any(String),
    prompts: [{ hookId: 'ask', prompt: 'Changed while the lock was acquired.' }] });
  expect(details.token).not.toBe(token); expect(details).not.toHaveProperty('order');
  const failed = await readHookOperation(root, details.operationId);
  expect(failed).toMatchObject({ kind: 'create', status: 'failed', phase: 'before', events: {}, result: null,
    failure: { code: 'HOOK_CONFIRMATION_REQUIRED', exitCode: 6, details: { operationId: details.operationId, staleConfirmation: token } } });
  expect(failed.failure!.details).not.toHaveProperty('failureHooks');
  await valid('hook-operation', failed);
  expect(await listHookRuns(root)).toEqual([]); expect(await entries(path.join(root, 'hook-runs/events'))).toEqual([]);
  expect(await entries(path.join(root, 'tasks'))).toEqual([]); expect(await executed()).toEqual([]);
  const created = await cli(...args, '--confirm', details.token);
  expect(created.code).toBe(0);
  const taskRoot = created.output.data.taskRoot as string, taskId = created.output.data.task.id as string;

  const endToken = (await cli('end', taskRoot, '--execute')).error.error.details.token as string;
  restore = onOperationLock('raced', () => fs.writeFile(path.join(config, 'prompt.md'), 'Changed again before teardown.'));
  const endRaced = await cli('end', taskRoot, '--execute', '--confirm', endToken); restore();
  expect(endRaced.code).toBe(6); await valid('hook-confirmation-error', endRaced.error);
  const endDetails = endRaced.error.error.details;
  expect(endDetails).toMatchObject({ event: 'workspace.destroy.before', staleConfirmation: endToken, operationId: expect.any(String) });
  const endFailed = await readHookOperation(root, endDetails.operationId);
  expect(endFailed).toMatchObject({ kind: 'destroy', status: 'failed', events: {}, failure: { code: 'HOOK_CONFIRMATION_REQUIRED', exitCode: 6 } });
  await valid('hook-operation', endFailed);
  await fs.access(taskRoot); expect(await entries(path.join(root, 'archive'))).toEqual([]);
  expect((await listHookRuns(root, taskId)).map((run) => run.context.event)).toEqual(['workspace.create.before']);
  expect(await executed()).toEqual([]);
  const ended = await cli('end', taskRoot, '--execute', '--confirm', endDetails.token);
  expect(ended.code).toBe(0); await expect(fs.stat(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('returns create-after and repos-added caller prompts as ordered follow-ups and never gates add-repo', async () => {
  const later2 = (event: string) => [script('record', [event]), prompt('post', [event]), prompt('post-2', [event], { prompt_file: 'second.md' })];
  await global(later2('workspace.create.after'), { 'second.md': 'Second follow-up.' });
  const created = await cli('start', 'after', '--repo', 'one', '--no-refresh-local');
  expect(created.code).toBe(0); await valid('start-result', created.output);
  const data = created.output.data;
  expect(statuses(data.hooks)).toEqual([['workspace.create.before', []], ['workspace.create.after', [['record', 'succeeded'], ['post', 'handed-off'], ['post-2', 'handed-off']]]]);
  expect(data.callerFollowUps.map((item: CallerFollowUp) => [item.runId, item.event, item.hookId, item.scope, item.repo, item.request.prompt])).toEqual([
    [data.hooks[1].runs[1].id, 'workspace.create.after', 'post', 'global', null, PROMPT],
    [data.hooks[1].runs[2].id, 'workspace.create.after', 'post-2', 'global', null, 'Second follow-up.']]);
  expect(data.callerFollowUps[0].request.context).toMatchObject({ phase: 'after', operation: 'create', result: { status: 'succeeded' }, workspace: { taskRoot: data.taskRoot } });
  expect(await executed()).toEqual([{ label: 'record', event: 'workspace.create.after', result: 'succeeded' }]);

  await global([prompt('ask', ['workspace.create.before', 'workspace.destroy.before']), ...later2('workspace.repos.added')], { 'second.md': 'Second follow-up.' });
  const two = path.join(path.dirname(source), 'two'); await fs.cp(source, two, { recursive: true }); await scanRepos(root, path.dirname(source), true);
  const dry = await cli('add-repo', data.taskRoot, '--repo', 'one', '--repo', 'two', '--dry-run');
  expect(dry.code).toBe(0); await valid('add-repo-result', dry.output);
  expect(dry.output.data.hookOrder).toEqual([main,
    { stage: 'run', event: 'workspace.repos.added', when: 'always', hooks: [step('record')], ...later },
    { stage: 'follow-up', event: 'workspace.repos.added', when: 'always', hooks: [step('post', 'prompt'), step('post-2', 'prompt')], ...later },
    { stage: 'run', event: 'workspace.operation.failed', when: 'on-failure', hooks: [], ...later }]);
  const noop = await cli('add-repo', data.taskRoot, '--repo', 'one', '--dry-run');
  await valid('add-repo-result', noop.output);
  expect(noop.output.data.hookOrder).toEqual([main, { stage: 'run', event: 'workspace.operation.failed', when: 'on-failure', hooks: [], ...later }]);
  const added = await cli('add-repo', data.taskRoot, '--repo', 'one', '--repo', 'two', '--no-refresh-local');
  expect(added.code).toBe(0); await valid('add-repo-result', added.output);
  expect(added.output.data).toMatchObject({ addedRepos: ['two'], alreadyPresentRepos: ['one'] });
  expect(added.output.data.callerFollowUps.map((item: CallerFollowUp) => [item.event, item.hookId, item.request.context.workspace.addedRepos])).toEqual([
    ['workspace.repos.added', 'post', ['two']], ['workspace.repos.added', 'post-2', ['two']]]);
  expect((await executed()).map((row) => [row.label, row.event])).toEqual([['record', 'workspace.create.after'], ['record', 'workspace.repos.added']]);
});

it('reports workspace.operation.failed caller prompts as follow-ups beside the failure Hooks of a failed operation', async () => {
  await global([script('fail-before', ['workspace.create.before']), script('failed', ['workspace.operation.failed']), prompt('oops', ['workspace.operation.failed'])]);
  const failed = await cli('start', 'broken', '--repo', 'one', '--no-refresh-local');
  expect(failed.code).toBe(2); await valid('command-result', failed.error);
  const message = 'Synchronous before Hook blocked the workspace operation.';
  expect(failed.error.error).toMatchObject({ code: 'BLOCKING_STATE', message });
  const details = failed.error.error.details;
  expect(details.failureHooks.runs.map((run: { hookId: string; status: string }) => [run.hookId, run.status])).toEqual([['failed', 'succeeded'], ['oops', 'handed-off']]);
  expect(details.callerFollowUps).toEqual([{ runId: details.failureHooks.runs[1].id, event: 'workspace.operation.failed', hookId: 'oops', scope: 'global', repo: null,
    request: expect.objectContaining({ prompt: PROMPT, context: expect.objectContaining({ phase: 'failure', result: { status: 'failed', error: message, archiveRoot: null, diskReclaimed: null } }) }) }]);
  await valid('agent-hook-request', details.callerFollowUps[0].request);
  expect(await executed()).toEqual([{ label: 'fail-before', event: 'workspace.create.before', result: 'pending' }, { label: 'failed', event: 'workspace.operation.failed', result: 'failed' }]);
  const operation = await readHookOperation(root, details.operationId);
  expect(operation).toMatchObject({ status: 'failed', phase: 'failure', failure: { code: 'BLOCKING_STATE', exitCode: 2, details: { callerFollowUps: details.callerFollowUps } } });
  await valid('hook-operation', operation);
  expect(await entries(path.join(root, 'tasks'))).toEqual([]);

  await global([script('fail-break', ['workspace.create.before'], { args: [orderLog, 'fail-break', path.join(config, 'hooks.json'), '{'] }), prompt('oops', ['workspace.operation.failed'])]);
  const unplanned = await cli('start', 'unplanned', '--repo', 'one', '--no-refresh-local');
  expect(unplanned.code).toBe(2); await valid('command-result', unplanned.error);
  const notified = unplanned.error.error.details;
  expect(unplanned.error.error).toMatchObject({ code: 'BLOCKING_STATE', message, details: { failureHooks: { notificationError: expect.any(String) } } });
  expect(notified).not.toHaveProperty('callerFollowUps');
  expect((await executed()).slice(2)).toEqual([{ label: 'fail-break', event: 'workspace.create.before', result: 'pending' }]);
  const unnotified = await readHookOperation(root, notified.operationId);
  expect(unnotified.failure!.details).toMatchObject({ failureHooks: notified.failureHooks }); await valid('hook-operation', unnotified);
  expect((await listHookRuns(root)).filter((run) => run.context.task.slug === 'unplanned').map((run) => run.hookId)).toEqual(['fail-break']);
});

it('rejects configs listing caller prompts out of execution order, including after an executor override', async () => {
  const rejected = async (args: string[], event: string, hookId: string, listedAfter: string) => {
    const result = await cli(...args);
    expect(result.code).toBe(3);
    expect(result.error.error).toMatchObject({ code: 'CONFIG_ERROR', details: { configPath: path.join(config, 'hooks.json'), event, hookId, listedAfter } });
  };
  const start = ['start', 'ordered', '--repo', 'one', '--no-refresh-local'];
  await global([prompt('delegate', ['workspace.create.before'], { executor: 'runner', runner: 'fixture' }), prompt('ask', ['workspace.create.before'])]);
  await rejected(start, 'workspace.create.before', 'ask', 'delegate');
  await global([prompt('tell', ['workspace.destroy.after']), script('record', ['workspace.destroy.after'])]);
  await rejected([...start, '--dry-run'], 'workspace.destroy.after', 'record', 'tell');
  await global([script('check', ['workspace.create.before']), prompt('delegate', ['workspace.create.before'], { executor: 'runner', runner: 'fixture' })]);
  expect((await cli(...start, '--dry-run')).output.data.hooks.map((entry: { hook: { id: string }; stage: string }) => [entry.hook.id, entry.stage])).toEqual([['check', 'run'], ['delegate', 'run']]);
  await rejected([...start, '--hook-executor', 'caller'], 'workspace.create.before', 'delegate', 'check');
  await global([prompt('delegate', ['workspace.create.before'], { executor: 'runner', runner: 'fixture' }), script('check', ['workspace.create.before'])]);
  const overridden = await cli(...start, '--hook-executor', 'caller');
  expect(overridden.code).toBe(6);
  expect(overridden.error.error.details.prompts.map((item: { hookId: string }) => item.hookId)).toEqual(['delegate']);
  expect(await entries(path.join(root, 'tasks'))).toEqual([]); expect(await executed()).toEqual([]);
});

it('plans Hooks of every config in stage order and needs a new confirmation after a repo switch changes the plan', async () => {
  await global([prompt('closeout', ['workspace.destroy.before']), script('check', ['workspace.destroy.before']),
    script('gone', ['workspace.destroy.after']), prompt('report', ['workspace.destroy.after'])]);
  await repoHooks([prompt('repo-ask', ['workspace.destroy.before']), { id: 'repo-record', enabled: true, events: ['workspace.destroy.after'], script: 'record.mjs', interpreter: process.execPath, args: [orderLog, 'repo-record'] }]);
  const created = await startTask(root, 'planned', ['one'], {}, { refreshLocal: false });
  const taskRoot = created.taskRoot as string;
  const plan = async (event: string) => {
    const result = await cli('hooks', 'plan', taskRoot, '--event', event);
    expect(result.code).toBe(0); await valid('hook-plan', result.output.data.plan);
    return result.output.data.plan.map((entry: { hook: { id: string }; scope: string; stage: string; reason: string | null }) => [entry.hook.id, entry.scope, entry.stage, entry.reason]);
  };
  expect(await plan('workspace.destroy.before')).toEqual([['closeout', 'global', 'confirm', null], ['repo-ask', 'repo', 'confirm', null], ['check', 'global', 'run', null]]);
  expect(await plan('workspace.destroy.after')).toEqual([['gone', 'global', 'run', null], ['repo-record', 'repo', 'run', null], ['report', 'global', 'follow-up', null]]);
  const on = (await cli('end', taskRoot, '--execute')).error.error.details;
  expect(on.prompts.map((item: { hookId: string; scope: string; repo: string | null; prompt: string }) => [item.hookId, item.scope, item.repo, item.prompt])).toEqual([
    ['closeout', 'global', null, PROMPT], ['repo-ask', 'repo', 'one', 'Repo caller prompt']]);
  expect(on.order.slice(0, 2)).toEqual([
    { stage: 'confirm', event: 'workspace.destroy.before', when: 'always', hooks: [step('closeout', 'prompt'), step('repo-ask', 'prompt', 'repo', 'one')] },
    { stage: 'run', event: 'workspace.destroy.before', when: 'always', hooks: [step('check')] }]);
  expect((await cli('repo', 'add', 'one', '--local-path', source, '--no-hooks')).code).toBe(0);
  expect(await plan('workspace.destroy.before')).toEqual([['closeout', 'global', 'confirm', null], ['check', 'global', 'run', null]]);
  const off = (await cli('end', taskRoot, '--execute')).error.error.details;
  expect(off.prompts.map((item: { hookId: string }) => item.hookId)).toEqual(['closeout']);
  expect(off.order[0].hooks).toEqual([step('closeout', 'prompt')]);
  expect(off.token).not.toBe(on.token);
  const stale = await cli('end', taskRoot, '--execute', '--confirm', on.token);
  expect(stale.error.error.details).toMatchObject({ token: off.token, staleConfirmation: on.token });
  await fs.access(taskRoot); expect(await executed()).toEqual([]);
});

it('no longer offers caller completion, operation continuation, or Hook trust commands', async () => {
  const commands = createProgram({ stdout: () => undefined, stderr: () => undefined, setExitCode: () => undefined }).commands;
  for (const name of ['start', 'add-repo', 'end']) {
    expect(commands.find((command) => command.name() === name)!.options.map((option) => option.long)).not.toContain('--trust-hook');
  }
  for (const name of ['complete', 'continue', 'trust']) {
    const errors: string[] = [];
    const program = createProgram({ stdout: () => undefined, stderr: () => undefined, setExitCode: () => undefined });
    const hooks = program.commands.find((command) => command.name() === 'hooks')!;
    expect(hooks.commands.map((command) => command.name())).not.toContain(name);
    hooks.exitOverride().configureOutput({ writeErr: (text) => { errors.push(text); }, writeOut: () => undefined });
    await expect(program.parseAsync(['node', 'chora', '--root', root, '--json', 'hooks', name, 'unused'], { from: 'node' }))
      .rejects.toMatchObject({ code: 'commander.unknownCommand', exitCode: 1 });
    expect(errors.join('')).toContain(`unknown command '${name}'`);
  }
});

it('hands off a standalone caller retry without reviving its completed operation and never retries a handed-off run', async () => {
  await repoHooks([prompt('repo', ['workspace.create.after'])]);
  const created = await startTask(root, 'caller-retry', ['one'], {}, { refreshLocal: false });
  const handedOff = (await listHookRuns(root))[0];
  expect(created.callerFollowUps).toMatchObject([{ runId: handedOff.id }]);
  expect((await readHookOperation(root, handedOff.operationId!)).status).toBe('succeeded');
  const original = { ...handedOff, status: 'failed' as const, error: 'Fixture handoff failure.' };
  await saveRun(root, original);
  const retried = await retryHook(root, original.id, 'caller', false);
  expect(retried).toMatchObject({ status: 'handed-off', retryOf: original.id, attempt: 2, error: null });
  expect(retried.operationId).toBeUndefined();
  expect(retried.request).toMatchObject({ runId: retried.id, operationId: null, prompt: 'Repo caller prompt', context: { execution: { attempt: 2, retryOf: original.id } } });
  await valid('hook-run', retried);
  expect((await readHookOperation(root, original.operationId!)).result).toEqual(created);
  await expect(retryHook(root, retried.id, 'again', false)).rejects.toMatchObject({ code: 'BLOCKING_STATE',
    message: 'Only failed, timed-out, unknown, or abandoned Hook attempts can be retried.', details: { status: 'handed-off' } });
  expect(await waitForHook(root, retried.id, 0)).toMatchObject({ status: 'handed-off' });
});

it('abandons only interrupted operations with an inspection note and rechecks the status under the operation lock', async () => {
  await expect(readHookOperation(root, '12345678-abcd-4321-abcd-123456789abc')).rejects.toThrow('does not exist');
  await expect(resolveHookOperation(root, 'missing', ' ', false)).rejects.toThrow('Explain how the interrupted operation and its effects were inspected.');
  await startTask(root, 'abandon', ['one'], {}, { refreshLocal: false });
  const [finished] = await operations();
  const refused = await cli('hooks', 'abandon', finished.id, '--note', 'Inspected', '--execute');
  expect(refused.code).toBe(2);
  expect(refused.error.error).toMatchObject({ code: 'BLOCKING_STATE', message: 'Only interrupted operations can be abandoned.', details: { status: 'succeeded' } });
  await saveHookOperation(root, { ...finished, status: 'running', pid: 2147483647 });
  const preview = await cli('hooks', 'abandon', finished.id, '--note', 'Inspected; no process remains');
  expect(preview.output.data).toMatchObject({ dryRun: true, operation: { status: 'unknown' } });
  expect((await readHookOperation(root, finished.id)).status).toBe('unknown');
  const abandoned = await cli('hooks', 'abandon', finished.id, '--note', 'Inspected; no process remains', '--execute');
  expect(abandoned.output.data.operation).toMatchObject({ status: 'abandoned', resolution: 'Inspected; no process remains' });
  await valid('hook-operation', abandoned.output.data.operation);
  expect((await cli('hooks', 'abandon', finished.id, '--note', 'Inspected again', '--execute')).code).toBe(0);
  await saveHookOperation(root, { ...(await readHookOperation(root, finished.id)), status: 'running', pid: 2147483647 });
  const restore = onOperationLock('abandon', async () => saveHookOperation(root, { ...(await readHookOperation(root, finished.id)), status: 'succeeded' }));
  await expect(resolveHookOperation(root, finished.id, 'Inspected during a racing completion', true)).rejects.toMatchObject({
    code: 'BLOCKING_STATE', message: 'Only interrupted operations can be abandoned.', details: { status: 'succeeded' } });
  restore();
  expect((await readHookOperation(root, finished.id)).status).toBe('succeeded');
});

it('rejects end when the manifest or repository state changes while it acquires the operation lock', async () => {
  const changes: Array<[string, (taskRoot: string) => Promise<void>, string]> = [
    ['end-dirty', (taskRoot) => fs.appendFile(path.join(taskRoot, 'repos/one/README.md'), 'changed'), 'Task state changed before end acquired its operation lock.'],
    ['end-manifest', async (taskRoot) => { const manifest = await readManifest(taskRoot); manifest.task.workspace_name = 'Concurrent edit'; await writeManifest(taskRoot, manifest); },
      'Task manifest changed before end acquired its operation lock.']
  ];
  for (const [slug, change, message] of changes) {
    const created = await startTask(root, slug, ['one'], {}, { refreshLocal: false }); const taskRoot = created.taskRoot as string;
    const restore = onOperationLock(slug, () => change(taskRoot));
    const result = await cli('end', taskRoot, '--execute'); restore();
    expect(result.code).toBe(2);
    expect(result.error.error).toMatchObject({ code: 'BLOCKING_STATE', message, details: { operationId: expect.any(String) } });
    expect(await readHookOperation(root, result.error.error.details.operationId)).toMatchObject({ kind: 'destroy', status: 'failed', failure: { message } });
    await fs.access(taskRoot);
  }
});

it('rejects a creation path that appears after reservation and a resume manifest that changes while locking', async () => {
  const writeFile = fs.writeFile.bind(fs); let reserved = '';
  const spy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    if (!reserved && String(args[0]).includes('/operations/')) { reserved = JSON.parse(String(args[1])).taskRoot; await fs.mkdir(reserved, { recursive: true }); }
    return writeFile(...args);
  });
  const occupied = await cli('start', 'occupied', '--repo', 'one', '--no-refresh-local'); spy.mockRestore();
  expect(occupied.code).toBe(2);
  expect(occupied.error.error).toMatchObject({ message: 'The reserved creation path already exists.', details: { taskRoot: reserved, operationId: expect.any(String) } });
  expect(await entries(reserved)).toEqual([]);
  const created = await startTask(root, 'resume-drift', ['one'], {}, { refreshLocal: false });
  const taskRoot = created.taskRoot as string;
  const restore = onOperationLock('resume-drift', async () => { const manifest = await readManifest(taskRoot); manifest.task.workspace_name = 'Concurrent edit'; await writeManifest(taskRoot, manifest); });
  await expect(startTask(root, 'resume-drift', ['one'], {}, { refreshLocal: false })).rejects.toThrow('Task manifest changed before resume acquired its operation lock.'); restore();
});

it.each([
  { kind: 'request' as const, label: 'its request cannot be written', message: 'fixture request write denied' },
  { kind: 'save' as const, label: 'its handed-off record cannot be saved', message: 'fixture run save denied' }
])('fails a caller prompt when $label, with the real error, and never returns it as handed off', async ({ kind, message }) => {
  const failedHandoff = async (runId: string) => {
    const run = await readRun(root, runId);
    expect(run).toMatchObject({ status: 'failed', error: message, endedAt: expect.any(String) });
    expect(run.error).not.toContain('lock release'); await valid('hook-run', run);
    const request = path.join(path.dirname(run.stdoutPath), 'agent-request.json');
    if (kind === 'request') {
      expect(run.startedAt).toBeNull(); await expect(fs.access(request)).rejects.toMatchObject({ code: 'ENOENT' });
    } else expect(JSON.parse(await fs.readFile(request, 'utf8'))).toEqual(run.request);
  };
  await global([prompt('post', ['workspace.create.after']), prompt('post-2', ['workspace.create.after'], { prompt_file: 'second.md' })], { 'second.md': 'Second follow-up.' });
  let restore = failCallerHandoff(kind, 'post');
  const created = await cli('start', 'after-handoff', '--repo', 'one', '--no-refresh-local'); restore();
  expect(created.code).toBe(0); await valid('start-result', created.output);
  const data = created.output.data;
  expect(data.hooks[1]).toMatchObject({ event: 'workspace.create.after', veto: false,
    runs: [{ hookId: 'post', status: 'failed', error: message }, { hookId: 'post-2', status: 'handed-off', error: null }] });
  expect(data.callerFollowUps.map((followUp: CallerFollowUp) => [followUp.hookId, followUp.request.prompt])).toEqual([['post-2', 'Second follow-up.']]);
  await failedHandoff(data.hooks[1].runs[0].id);

  await global([prompt('ask', ['workspace.create.before']), script('check', ['workspace.create.before']), script('failed', ['workspace.operation.failed'])]);
  const args = ['start', 'before-handoff', '--repo', 'one', '--no-refresh-local'];
  const token = (await cli(...args)).error.error.details.token as string;
  restore = failCallerHandoff(kind, 'ask');
  const blocked = await cli(...args, '--confirm', token); restore();
  expect(blocked.code).toBe(2); await valid('command-result', blocked.error);
  expect(blocked.error.error).toMatchObject({ code: 'BLOCKING_STATE', message: 'Synchronous before Hook blocked the workspace operation.', details: { mainOperation: 'not-completed' } });
  const details = blocked.error.error.details;
  expect(details.hooks).toMatchObject({ event: 'workspace.create.before', veto: true,
    runs: [{ hookId: 'ask', status: 'failed', error: message }, { hookId: 'check', status: 'prepared', error: null }] });
  expect(details.failureHooks.runs.map(outcome)).toEqual([['failed', 'succeeded', null]]);
  expect(details).not.toHaveProperty('callerFollowUps');
  expect(await executed()).toEqual([{ label: 'failed', event: 'workspace.operation.failed', result: 'failed' }]);
  expect(await entries(path.join(root, 'tasks'))).toEqual([path.basename(data.taskRoot)]);
  await failedHandoff(details.hooks.runs[0].id);
});

it('keeps a confirmed before-event caller prompt handed off when only its run lock release fails, and runs the operation', async () => {
  await global([prompt('ask', ['workspace.create.before']), script('check', ['workspace.create.before'])]);
  const args = ['start', 'released', '--repo', 'one', '--no-refresh-local'];
  const token = (await cli(...args)).error.error.details.token as string;
  const unlink = fs.unlink.bind(fs), locks: string[] = [];
  const spy = vi.spyOn(fs, 'unlink').mockImplementation(async (...params) => {
    if (String(params[0]).includes('/workspace-locks/')) {
      const owner = JSON.parse(await fs.readFile(params[0], 'utf8'));
      if (owner.runId && (await readRun(root, owner.runId)).hookId === 'ask') { locks.push(String(params[0])); throw new Error('fixture run unlock denied'); }
    }
    return unlink(...params);
  });
  const created = await cli(...args, '--confirm', token); spy.mockRestore();
  expect(created.code).toBe(0); await valid('start-result', created.output);
  const error = 'Hook run lock release failed: fixture run unlock denied';
  expect(created.output.data.hooks[0].runs.map(outcome)).toEqual([['ask', 'handed-off', error], ['check', 'succeeded', null]]);
  expect(created.output.data).not.toHaveProperty('callerFollowUps');
  const run = await readRun(root, created.output.data.hooks[0].runs[0].id);
  expect(run).toMatchObject({ status: 'handed-off', error, request: { prompt: PROMPT } }); await valid('hook-run', run);
  expect(JSON.parse(await fs.readFile(path.join(path.dirname(run.stdoutPath), 'agent-request.json'), 'utf8'))).toEqual(run.request);
  expect(await executed()).toEqual([{ label: 'check', event: 'workspace.create.before', result: 'pending' }]);
  expect(locks).toHaveLength(1); for (const file of locks) await unlink(file);
});

it('records both lock release failures on a handed-off repo-cwd caller follow-up and lets end proceed past it', async () => {
  await repoHooks([prompt('repo-caller', ['workspace.create.after'], { cwd: 'repo' })], 'Inspect repository after creation');
  const unlink = fs.unlink.bind(fs), locks: string[] = [];
  const spy = vi.spyOn(fs, 'unlink').mockImplementation(async (...args) => {
    if (String(args[0]).includes('/workspace-locks/')) {
      const owner = JSON.parse(await fs.readFile(args[0], 'utf8'));
      if (!owner.taskId.startsWith('operation:')) { locks.push(String(args[0])); throw new Error('fixture repo unlock denied'); }
    }
    return unlink(...args);
  });
  const created = await startTask(root, 'repo-lock', ['one'], {}, { refreshLocal: false }); spy.mockRestore();
  const [followUp] = created.callerFollowUps as CallerFollowUp[];
  const run = await readRun(root, followUp.runId);
  expect(run).toMatchObject({ status: 'handed-off', hookId: 'repo-caller', hook: { cwd: 'repo' },
    error: 'Hook workspace lock release failed: fixture repo unlock denied Hook run lock release failed: fixture repo unlock denied' });
  expect(followUp.request).toEqual(run.request);
  expect(followUp.request.context.execution.cwd).toBe(run.repo!.path); expect(followUp.request.prompt).toBe('Inspect repository after creation');
  expect((created.hooks as Summary[])[1].runs[0]).toMatchObject({ status: 'handed-off', error: run.error });
  await valid('start-result', { ok: true, command: 'start', data: created });
  for (const file of locks) await unlink(file);
  expect(await waitForHook(root, run.id, 0)).toMatchObject({ status: 'handed-off' });
  expect(await endTask(root, created.taskRoot as string, true, { reclaim: 'sync' })).toMatchObject({ mainOperation: 'succeeded' });
});

it('keeps reclaim, Hook lock and operation lock warnings beside a handed-off destroy-after follow-up', async () => {
  await global([prompt('post', ['workspace.destroy.after'])]);
  const created = await startTask(root, 'compound-warnings', ['one'], {}, { refreshLocal: false });
  const taskRoot = created.taskRoot as string;
  const rm = fs.rm.bind(fs), unlink = fs.unlink.bind(fs);
  const reclaim = vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
    if (String(args[0]).startsWith(`${taskRoot}.terminating-`)) throw new Error('fixture reclaim denied');
    return rm(...args);
  });
  const unlock = vi.spyOn(fs, 'unlink').mockImplementation(async (...args) => {
    if (String(args[0]).includes('/workspace-locks/')) throw new Error('fixture unlock denied');
    return unlink(...args);
  });
  const result = await endTask(root, taskRoot, true, { reclaim: 'sync' });
  reclaim.mockRestore(); unlock.mockRestore();
  expect(result).toMatchObject({ mainOperation: 'succeeded',
    maintenanceError: 'fixture reclaim denied Hook lock release failed: fixture unlock denied Operation lock release failed: fixture unlock denied' });
  await valid('end-result', { ok: true, command: 'end', data: result });
  const [followUp] = result.callerFollowUps as CallerFollowUp[];
  expect(followUp).toMatchObject({ event: 'workspace.destroy.after', hookId: 'post' });
  expect(followUp.request.context.result).toEqual({ status: 'succeeded', error: null, archiveRoot: result.archiveRoot, diskReclaimed: false });
  expect(await readRun(root, followUp.runId)).toMatchObject({ status: 'handed-off', error: 'Hook run lock release failed: fixture unlock denied' });
  const destroy = (await operations()).find((operation) => operation.kind === 'destroy')!;
  expect(destroy.result!.maintenanceError).toBe(result.maintenanceError); await valid('hook-operation', destroy);
  await expect(fs.stat(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(mergeMaintenanceErrors(undefined, '', 'first', 'first', 'first second', 'third')).toBe('first second third');
});

it('runs a destroy-after runner prompt with the runner frozen before destroy-before Hooks changed the catalog', async () => {
  await runner('success', ['frozen']);
  const catalog = path.join(config, 'agent-runners.json');
  const replaced = JSON.stringify({ schema_version: 1, runners: { fixture: { executable: process.execPath, args: [path.join(config, 'runner.mjs'), 'failed', log, 'replaced'] } } });
  await global([script('rewrite', ['workspace.destroy.before'], { args: [orderLog, 'rewrite', catalog, replaced] }),
    prompt('post', ['workspace.destroy.after'], { executor: 'runner', runner: 'fixture' })]);
  const created = await startTask(root, 'freeze', ['one'], {}, { refreshLocal: false });
  const ended = await endTask(root, created.taskRoot as string, true, { reclaim: 'sync' });
  expect(await fs.readFile(catalog, 'utf8')).toBe(replaced);
  expect(ended).not.toHaveProperty('callerFollowUps');
  const runs = await listHookRuns(root);
  expect(runs.find((entry) => entry.hookId === 'post')!.status).toBe('succeeded');
  expect((await records()).map((item) => item.argv)).toEqual([['frozen']]);
  await expect(createAgentHookRequest(runs.find((entry) => entry.hookId === 'rewrite')!)).rejects.toThrow('This Hook does not contain a prompt.');
});

it('runs generic noninteractive adapters and treats matching structured receipts as distinct from process exit', async () => {
  for (const mode of ['success', 'failed', 'missing', 'invalid', 'mismatch', 'exit']) {
    await runner(mode, ['literal $(touch never)']);
    await global([prompt('run', ['workspace.create.after'], { executor: 'runner', runner: 'fixture' })]);
    const created = await startTask(root, `runner-${mode}`, ['one'], {}, { refreshLocal: false });
    expect(created.mainOperation).toBe('succeeded');
    expect(created).not.toHaveProperty('callerFollowUps');
    const run = (await listHookRuns(root, (created.task as {id:string}).id))[0];
    expect(run.status).toBe(mode === 'success' ? 'succeeded' : 'failed');
    expect(run.request?.prompt).toBe(PROMPT);
    if (mode === 'success') expect(run.receipt?.summary).toBe('fixture result');
    if (mode === 'mismatch') expect(run.error).toBe('Completion receipt does not match this frozen Hook request.');
  }
  expect((await records()).every((item) => item.argv[0] === 'literal $(touch never)')).toBe(true);
});

it('keeps asynchronous runner execution alive after destroy and never overrides it to caller', async () => {
  const gate = path.join(base, 'gate'); await runner('gate', [gate]);
  await global([prompt('async', ['workspace.destroy.after'], { mode: 'async', executor: 'runner', runner: 'fixture' })]);
  const created = await startTask(root, 'async', ['one'], {}, { refreshLocal: false }); const taskRoot = created.taskRoot as string;
  const destroyed = await endTask(root, taskRoot, true, { reclaim: 'sync', hookExecutor: 'caller' });
  expect(destroyed.mainOperation).toBe('succeeded');
  const run = (await listHookRuns(root)).find((entry) => entry.context.event === 'workspace.destroy.after')!;
  expect(run.hook).toMatchObject({ executor: 'runner', mode: 'async' });
  await expect(fs.stat(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  await fs.writeFile(gate, 'go'); expect((await waitForHook(root, run.id, 5)).status).toBe('succeeded');
  expect((await records())[0].request.context.result.archiveRoot).toBe(destroyed.archiveRoot);
});

it('retries a failed Repo runner prompt with the runner frozen when it was planned', async () => {
  await runner('failed', ['first']);
  await repoHooks([prompt('repo', ['workspace.create.after'], { executor: 'runner', runner: 'fixture' })], 'Repo prompt');
  await startTask(root, 'runner-retry', ['one'], {}, { refreshLocal: false });
  const original = (await listHookRuns(root))[0];
  expect(original).toMatchObject({ status: 'failed', runner: { name: 'fixture' } });
  await runner('success', ['replaced']);
  const retried = await retryHook(root, original.id, 'again', false);
  expect(retried).toMatchObject({ status: 'failed', attempt: 2, runner: original.runner });
  expect((await records()).map((item) => item.argv)).toEqual([['first'], ['first']]);
});

it('rejects stale concurrent create and add decisions after the competing operation commits', async () => {
  const link = fs.link.bind(fs);
  let release!: () => void, reached!: () => void;
  let paused = new Promise<void>((resolve) => { reached = resolve; });
  let gate = new Promise<void>((resolve) => { release = resolve; });
  let intercepted = false;
  const spy = vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (String(args[1]).includes('/workspace-locks/')) {
      const owner = JSON.parse(await fs.readFile(args[0], 'utf8'));
      if (owner.taskId === 'operation:race' && !intercepted) { intercepted = true; reached(); await gate; }
    }
    return link(...args);
  });
  const first = startTask(root, 'race', ['one'], {}, { refreshLocal: false });
  const rejectedFirst = expect(first).rejects.toThrow('selection changed');
  await paused;
  const winner = await startTask(root, 'race', ['one'], {}, { refreshLocal: false });
  release(); await rejectedFirst; spy.mockRestore();
  expect(await fs.readdir(path.join(root, 'tasks'))).toHaveLength(1);
  const two = path.join(path.dirname(source), 'two'), three = path.join(path.dirname(source), 'three');
  await fs.cp(source, two, { recursive: true }); await fs.cp(source, three, { recursive: true }); await scanRepos(root, path.dirname(source), true);
  paused = new Promise<void>((resolve) => { reached = resolve; }); gate = new Promise<void>((resolve) => { release = resolve; }); intercepted = false;
  const nextSpy = vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (String(args[1]).includes('/workspace-locks/')) {
      const owner = JSON.parse(await fs.readFile(args[0], 'utf8'));
      if (owner.taskId === 'operation:race' && !intercepted) { intercepted = true; reached(); await gate; }
    }
    return link(...args);
  });
  const addFirst = addReposToTask(root, winner.taskRoot as string, ['two'], {}, { refreshLocal: false });
  const rejectedAdd = expect(addFirst).rejects.toThrow('manifest changed');
  await paused;
  await addReposToTask(root, winner.taskRoot as string, ['three'], {}, { refreshLocal: false });
  release(); await rejectedAdd; nextSpy.mockRestore();
  expect(Object.keys((await readManifest(winner.taskRoot as string)).repos)).toEqual(['one', 'three']);
});

it('validates the runner catalog and literal executable definitions before any agent launch', async () => {
  const file = path.join(config, 'agent-runners.json');
  await fs.rm(file);
  await expect(resolveAgentRunner('fixture')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  await fs.writeFile(file, '{');
  await expect(resolveAgentRunner('fixture')).rejects.toThrow('Cannot read');
  await fs.writeFile(file, JSON.stringify({ schema_version: 1, runners: {}, extra: true }));
  await expect(resolveAgentRunner('fixture')).rejects.toThrow('Invalid Agent runner');
  await fs.writeFile(file, JSON.stringify({ schema_version: 1, runners: {} }));
  await expect(resolveAgentRunner('fixture')).rejects.toThrow('not configured');
  for (const [executable, message] of [['./relative', 'PATH name or absolute'], ['fixture-no-such-agent-123456', 'unavailable']]) {
    await fs.writeFile(file, JSON.stringify({ schema_version: 1, runners: { fixture: { executable } } }));
    await expect(resolveAgentRunner('fixture')).rejects.toThrow(message);
  }
  await fs.writeFile(file, JSON.stringify({ schema_version: 1, runners: { fixture: { executable: 'node' } } }));
  expect(await resolveAgentRunner('fixture')).toMatchObject({ executable: await fs.realpath(process.execPath), args: [] });
  for (const extra of [{ mode: 'async' }, { executor: 'runner' }]) {
    await global([prompt('invalid', ['workspace.create.before'], extra)]);
    await expect(startTask(root, 'invalid', ['one'], {}, { refreshLocal: false })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  }
  await global([prompt('inactive', ['workspace.create.before'], { enabled: false })]);
  await expect(startTask(root, 'override', ['one'], {}, { refreshLocal: false, hookExecutor: 'runner' })).rejects.toThrow('runner name');
  expect((await cli('start', 'bad-executor', '--repo', 'one', '--hook-executor', 'auto')).code).toBe(1);
});

it('keeps standalone event dispatch and notifications observable without a lifecycle owner', async () => {
  const created = await startTask(root, 'standalone', ['one'], {}, { refreshLocal: false });
  const taskRoot = created.taskRoot as string, manifest = await readManifest(taskRoot);
  expect((await fireHooks(root, taskRoot, manifest, 'workspace.create.after', { operation: 'create' })).runs).toEqual([]);
  expect((await fireHooks(root, taskRoot, manifest, 'workspace.create.after', { operation: 'create' }, pendingHookResult)).runs).toEqual([]);
  const event = await prepareLifecycleHookEvent(root, taskRoot, manifest, 'workspace.operation.failed', { operation: 'destroy' });
  expect((await failureHooks(root, taskRoot, manifest, { operation: 'destroy' }, new Error('original'), event))).toMatchObject({ eventId: event.id });
  expect((await failureHooks(root, taskRoot, manifest, { operation: 'destroy' }, new Error('original')))).toHaveProperty('eventId');
});

it('needs the confirmation token to prepare a before event directly and rejects corrupt prompt closures before spawning', async () => {
  const created = await startTask(root, 'closure', ['one'], {}, { refreshLocal: false });
  const taskRoot = created.taskRoot as string, manifest = await readManifest(taskRoot);
  await global([prompt('prompt', ['workspace.destroy.before'])]);
  const event = 'workspace.destroy.before';
  await expect(prepareHookEvent(root, taskRoot, manifest, event, { operation: 'destroy' })).rejects.toMatchObject({ code: 'HOOK_CONFIRMATION_REQUIRED', exitCode: 6 });
  expect(await listHookRuns(root, manifest.task.id)).toEqual([]);
  const confirm = callerConfirmation(event, 'destroy', manifest, taskRoot, await planHooks(root, taskRoot, manifest, event))!.token;
  for (const executor of ['caller', 'runner'] as const) {
    const prepared = await prepareHookEvent(root, taskRoot, manifest, event, { operation: 'destroy', confirm });
    const run = await readRun(root, prepared.runIds[0]);
    if (run.hook.type !== 'prompt') throw new Error('Expected fixture prompt');
    await saveRun(root, { ...run, status: 'queued', hook: { ...run.hook, executor } });
    expect((await executeHookRun(root, run.id)).error).toContain('Prompt runner is unavailable');
  }
  const prepared = await prepareHookEvent(root, taskRoot, manifest, event, { operation: 'destroy', confirm });
  const run = await readRun(root, prepared.runIds[0]);
  await fs.rm(path.join(run.snapshotRoot, 'hooks.json'));
  expect((await dispatchHookEvent(root, prepared, pendingHookResult)).runs[0]).toMatchObject({ status: 'failed', error: 'Hook snapshot integrity check failed.' });
  expect((await readRun(root, run.id)).request).toBeUndefined();
});

it('retains committed results when terminal persistence fails, and reports a second warning persistence failure', async () => {
  const created = await startTask(root, 'persist', ['one'], {}, { refreshLocal: false });
  const taskRoot = created.taskRoot as string, manifest = await readManifest(taskRoot), write = fs.writeFile.bind(fs), unlink = fs.unlink.bind(fs);
  let failTerminal = true;
  const persist = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    if (String(args[0]).includes('/operations/') && failTerminal && JSON.parse(String(args[1])).status === 'succeeded') {
      failTerminal = false; throw new Error('fixture terminal persistence denied');
    }
    return write(...args);
  });
  const unlock = vi.spyOn(fs, 'unlink').mockImplementation(async (...args) => {
    if (String(args[0]).includes('/workspace-locks/')) throw new Error('fixture operation unlock denied');
    return unlink(...args);
  });
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, () => finishHookMain(root, manifest, { mainOperation: 'succeeded', proof: 'committed' })))
    .rejects.toMatchObject({ details: { mainOperation: 'succeeded', result: { proof: 'committed' }, operationId: expect.any(String) } });
  persist.mockRestore(); unlock.mockRestore();
  for (const file of await fs.readdir(path.join(root, 'hook-runs/workspace-locks'))) await unlink(path.join(root, 'hook-runs/workspace-locks', file));
  let released = false;
  const lateWrite = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    if (String(args[0]).includes('/operations/') && released) throw new Error('fixture warning persistence denied');
    return write(...args);
  });
  const lateUnlock = vi.spyOn(fs, 'unlink').mockImplementation(async (...args) => {
    if (String(args[0]).includes('/workspace-locks/')) { released = true; throw new Error('fixture late unlock denied'); }
    return unlink(...args);
  });
  const result = await beginHookOperation(root, taskRoot, manifest, 'create', {}, async () => ({ proof: 'committed' }));
  lateWrite.mockRestore(); lateUnlock.mockRestore();
  expect(result.maintenanceError).toContain('Warning persistence failed: fixture warning persistence denied');
});

it('reports an operation lock release failure without operation details when a live operation refused the reservation', async () => {
  const now = new Date().toISOString();
  const manifest: Manifest = { schema_version: 3, task: { id: 'live-owner', slug: 'reservation', workspace_name: null, created_at: now },
    defaults: { freshness_window_seconds: 300 }, repos: {} };
  await publishHookOperation(root, { schemaVersion: 1, id: newHookId(), kind: 'create', taskRoot: path.join(root, 'tasks/elsewhere'), manifest, input: {},
    status: 'running', phase: 'before', events: {}, result: null, failure: null, pid: process.pid, createdAt: now, updatedAt: now });
  await expect(startTask(root, 'reservation', ['one'], {}, { refreshLocal: false })).rejects.toMatchObject({ code: 'BLOCKING_STATE', message: 'A lifecycle operation still owns this workspace.' });
  const unlink = fs.unlink.bind(fs);
  const spy = vi.spyOn(fs, 'unlink').mockImplementation(async (...args) => {
    if (String(args[0]).includes('/workspace-locks/')) throw new Error('fixture reservation unlock denied');
    return unlink(...args);
  });
  await expect(startTask(root, 'reservation', ['one'], {}, { refreshLocal: false })).rejects.toMatchObject({ code: 'UNEXPECTED_ERROR', message: 'fixture reservation unlock denied', details: undefined });
  spy.mockRestore();
});
