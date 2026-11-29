import { describe, expect, it, vi } from 'vitest';
import { CliError } from './errors.js';
import { HOOK_EVENTS, hookDefinitionSchema, type HookDefinition, type HookEvent, type HookPlanEntry } from './hooks-config.js';
import { assertCallerConfirmation, assertHookListOrder, callerConfirmation, hookOrder, hookStage, isCallerPrompt, sortByStage } from './hooks-order.js';
import type { Manifest } from './types.js';

const BEFORE_EVENTS = HOOK_EVENTS.filter((event) => event.endsWith('.before'));
const LATER_EVENTS = HOOK_EVENTS.filter((event) => !event.endsWith('.before'));

function script(id: string, extra: Record<string, unknown> = {}): HookDefinition {
  return hookDefinitionSchema.parse({ id, events: ['workspace.create.after'], enabled: true, script: 'hook.sh', interpreter: '/bin/sh', ...extra });
}
function runner(id: string, extra: Record<string, unknown> = {}): HookDefinition {
  return hookDefinitionSchema.parse({ id, events: ['workspace.create.after'], enabled: true, type: 'prompt', prompt_file: `${id}.md`, executor: 'runner', runner: 'fixture', ...extra });
}
function caller(id: string, extra: Record<string, unknown> = {}): HookDefinition {
  return hookDefinitionSchema.parse({ id, events: ['workspace.create.after'], enabled: true, type: 'prompt', prompt_file: `${id}.md`, executor: 'caller', ...extra });
}
const repo = { name: 'one', canonical: 'local:one', path: '/tasks/demo/repos/one', taskBranch: 'task/demo' };
function entry(event: HookEvent, hook: HookDefinition, overrides: Partial<HookPlanEntry> = {}): HookPlanEntry {
  const file = hook.type === 'prompt' ? hook.prompt_file : hook.script;
  return { hook, scope: 'global', repo: null, configPath: '/config/hooks.json', digest: 'a'.repeat(64), reason: null,
    stage: hookStage(event, hook), interpreterPath: null, files: [{ relativePath: file, contents: Buffer.from(`Perform ${hook.id}.\n`), mode: 0o644 }], ...overrides };
}
function manifest(task: Partial<Manifest['task']> = {}, repos = ['one', 'two']): Manifest {
  return { schema_version: 3, task: { id: 'task-1', slug: 'demo', workspace_name: null, created_at: '2026-09-24T00:00:00.000Z', ...task },
    defaults: { freshness_window_seconds: 300 }, repos: Object.fromEntries(repos.map((name) => [name, {} as Manifest['repos'][string]])) };
}
async function rejection(promise: Promise<unknown>): Promise<CliError> {
  try { await promise; } catch (error) { return error as CliError; }
  throw new Error('Expected a rejection');
}
function thrown(action: () => void): CliError {
  try { action(); } catch (error) { return error as CliError; }
  throw new Error('Expected an error');
}

describe('caller prompt stages', () => {
  it('identifies only prompt Hooks whose effective executor is the calling Agent', () => {
    expect(isCallerPrompt(caller('ask'))).toBe(true);
    expect(isCallerPrompt(runner('delegate'))).toBe(false);
    expect(isCallerPrompt(script('check'))).toBe(false);
    expect(isCallerPrompt(script('typed', { type: 'script' }))).toBe(false);
    expect(isCallerPrompt({ ...runner('overridden'), executor: 'caller' } as HookDefinition)).toBe(true);
  });

  it.each(BEFORE_EVENTS)('confirms caller prompts of %s first and runs every other Hook', (event) => {
    expect(hookStage(event, caller('ask'))).toBe('confirm');
    expect(hookStage(event, runner('delegate'))).toBe('run');
    expect(hookStage(event, script('check'))).toBe('run');
  });

  it.each(LATER_EVENTS)('runs other Hooks of %s and returns its caller prompts as follow-ups', (event) => {
    expect(hookStage(event, caller('ask'))).toBe('follow-up');
    expect(hookStage(event, runner('delegate'))).toBe('run');
    expect(hookStage(event, script('check'))).toBe('run');
  });

  it('sorts by stage without reordering Hooks of the same stage or mutating the input', () => {
    const items = [script('s1'), caller('c1'), runner('r1'), caller('c2'), script('s2')].map((hook) => ({ hook, label: hook.id }));
    const original = [...items];
    expect(sortByStage('workspace.destroy.before', items).map((item) => item.label)).toEqual(['c1', 'c2', 's1', 'r1', 's2']);
    expect(sortByStage('workspace.create.after', items).map((item) => item.label)).toEqual(['s1', 'r1', 's2', 'c1', 'c2']);
    expect(sortByStage('workspace.operation.failed', items).map((item) => item.label)).toEqual(['s1', 'r1', 's2', 'c1', 'c2']);
    expect(items).toEqual(original);
    expect(sortByStage('workspace.create.before', [])).toEqual([]);
  });
});

describe('config listing order', () => {
  it.each(BEFORE_EVENTS)('accepts %s configs listing caller prompts before every other Hook', (event) => {
    for (const hooks of [[], [script('only')], [caller('only')], [caller('c1'), caller('c2'), script('s1'), runner('r1')], [caller('c1'), runner('r1'), script('s1')]]) {
      expect(() => assertHookListOrder('/config/hooks.json', event, hooks)).not.toThrow();
    }
  });

  it.each(LATER_EVENTS)('accepts %s configs listing caller prompts after every other Hook', (event) => {
    for (const hooks of [[], [script('only')], [caller('only')], [script('s1'), runner('r1'), caller('c1'), caller('c2')]]) {
      expect(() => assertHookListOrder('/config/hooks.json', event, hooks)).not.toThrow();
    }
  });

  it.each(BEFORE_EVENTS)('rejects a %s caller prompt listed after another Hook, naming both Hooks and the event', (event) => {
    for (const [hooks, hookId, listedAfter] of [
      [[script('check'), caller('ask')], 'ask', 'check'],
      [[runner('delegate'), caller('ask')], 'ask', 'delegate'],
      [[caller('first'), script('check'), caller('late')], 'late', 'check']
    ] as const) {
      const error = thrown(() => assertHookListOrder('/config/hooks.json', event, [...hooks]));
      expect(error).toBeInstanceOf(CliError);
      expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, message: 'A before event lists a caller prompt Hook after its other Hooks.',
        details: { configPath: '/config/hooks.json', event, hookId, listedAfter } });
      expect(error.hint).toContain('caller prompts first for before events');
    }
  });

  it.each(LATER_EVENTS)('rejects a %s Hook listed after a caller prompt, naming both Hooks and the event', (event) => {
    for (const [hooks, hookId, listedAfter] of [
      [[caller('tell'), script('record')], 'record', 'tell'],
      [[script('first'), caller('tell'), runner('delegate')], 'delegate', 'tell']
    ] as const) {
      const error = thrown(() => assertHookListOrder('/repo/.chora/hooks.json', event, [...hooks]));
      expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, message: 'An after or failure event lists a caller prompt Hook before its other Hooks.',
        details: { configPath: '/repo/.chora/hooks.json', event, hookId, listedAfter } });
      expect(error.hint).toContain('last for after and failure events');
    }
  });
});

describe('printed execution order', () => {
  it('has only the main step without events', () => {
    expect(hookOrder([])).toEqual([{ stage: 'main', event: null, when: 'always', hooks: [] }]);
  });

  it('prints before events ahead of the main operation and later events after it in their given order', () => {
    const repoHook = entry('workspace.destroy.after', script('repo-record'), { scope: 'repo', repo: { ...repo, subdirectory: 'packages/a' } });
    const steps = hookOrder([
      { event: 'workspace.destroy.after', plan: [entry('workspace.destroy.after', script('gone', { mode: 'async' })), repoHook, entry('workspace.destroy.after', caller('bye'))] },
      { event: 'workspace.operation.failed', plan: [entry('workspace.operation.failed', script('failed')), entry('workspace.operation.failed', caller('oops'))] },
      { event: 'workspace.destroy.before', plan: [entry('workspace.destroy.before', caller('ask')), entry('workspace.destroy.before', runner('delegate'))] }
    ]);
    expect(steps).toEqual([
      { stage: 'confirm', event: 'workspace.destroy.before', when: 'always', hooks: [{ hookId: 'ask', scope: 'global', repo: null, type: 'prompt', mode: 'sync' }] },
      { stage: 'run', event: 'workspace.destroy.before', when: 'always', hooks: [{ hookId: 'delegate', scope: 'global', repo: null, type: 'prompt', mode: 'sync' }] },
      { stage: 'main', event: null, when: 'always', hooks: [] },
      { stage: 'run', event: 'workspace.destroy.after', when: 'always', hooks: [
        { hookId: 'gone', scope: 'global', repo: null, type: 'script', mode: 'async' },
        { hookId: 'repo-record', scope: 'repo', repo: 'one', type: 'script', mode: 'sync' }] },
      { stage: 'follow-up', event: 'workspace.destroy.after', when: 'always', hooks: [{ hookId: 'bye', scope: 'global', repo: null, type: 'prompt', mode: 'sync' }] },
      { stage: 'run', event: 'workspace.operation.failed', when: 'on-failure', hooks: [{ hookId: 'failed', scope: 'global', repo: null, type: 'script', mode: 'sync' }] },
      { stage: 'follow-up', event: 'workspace.operation.failed', when: 'on-failure', hooks: [{ hookId: 'oops', scope: 'global', repo: null, type: 'prompt', mode: 'sync' }] }
    ]);
  });

  it('omits disabled and empty stages but keeps a planned-later run stage for Repo Hooks', () => {
    const steps = hookOrder([
      { event: 'workspace.create.before', plan: [entry('workspace.create.before', caller('off'), { reason: 'disabled' }), entry('workspace.create.before', script('check'))] },
      { event: 'workspace.create.after', plan: [entry('workspace.create.after', script('repo', { enabled: false }), { reason: 'disabled' })], repoHooksLater: true },
      { event: 'workspace.operation.failed', plan: [entry('workspace.operation.failed', caller('oops'))], repoHooksLater: true },
      { event: 'workspace.repos.added', plan: [] }
    ]);
    expect(steps).toEqual([
      { stage: 'run', event: 'workspace.create.before', when: 'always', hooks: [{ hookId: 'check', scope: 'global', repo: null, type: 'script', mode: 'sync' }] },
      { stage: 'main', event: null, when: 'always', hooks: [] },
      { stage: 'run', event: 'workspace.create.after', when: 'always', hooks: [], repoHooks: 'planned-after-materialization' },
      { stage: 'run', event: 'workspace.operation.failed', when: 'on-failure', hooks: [], repoHooks: 'planned-after-materialization' },
      { stage: 'follow-up', event: 'workspace.operation.failed', when: 'on-failure', hooks: [{ hookId: 'oops', scope: 'global', repo: null, type: 'prompt', mode: 'sync' }],
        repoHooks: 'planned-after-materialization' }
    ]);
  });
});

describe('caller prompt confirmation', () => {
  const event = 'workspace.destroy.before';
  const plan = () => [entry(event, caller('ask')), entry(event, caller('also', { timeout_ms: 1000 }), { scope: 'repo', repo, configPath: '/repo/.chora/hooks.json', digest: 'b'.repeat(64) }),
    entry(event, script('check'))];

  it('needs no confirmation without active caller prompts of the before event', () => {
    const task = manifest();
    expect(callerConfirmation(event, 'destroy', task, '/tasks/demo', [])).toBeNull();
    expect(callerConfirmation(event, 'destroy', task, '/tasks/demo', [entry(event, script('check')), entry(event, runner('delegate'))])).toBeNull();
    expect(callerConfirmation(event, 'destroy', task, '/tasks/demo', [entry(event, caller('off'), { reason: 'disabled' }), entry(event, caller('other', { enabled: false }), { reason: 'disabled' })])).toBeNull();
    expect(callerConfirmation('workspace.destroy.after', 'destroy', task, '/tasks/demo', [entry('workspace.destroy.after', caller('tell'))])).toBeNull();
  });

  it('returns the prompts in order with their text and a deterministic token over the destroy context', () => {
    const first = callerConfirmation(event, 'destroy', manifest(), '/tasks/demo', plan())!;
    expect(first.token).toMatch(/^[a-f0-9]{32}$/);
    expect(callerConfirmation(event, 'destroy', manifest(), '/tasks/demo', plan())!.token).toBe(first.token);
    expect(first.context).toEqual({ event, phase: 'before', operation: 'destroy', task: manifest().task, workspace: { taskRoot: '/tasks/demo', repos: ['one', 'two'] } });
    expect(first.prompts).toEqual([
      { hookId: 'ask', scope: 'global', repo: null, configPath: '/config/hooks.json', digest: 'a'.repeat(64), prompt: 'Perform ask.\n' },
      { hookId: 'also', scope: 'repo', repo: 'one', configPath: '/repo/.chora/hooks.json', digest: 'b'.repeat(64), prompt: 'Perform also.\n' }
    ]);
  });

  it('confirms a new task by slug and repositories only, before it has an ID or root', () => {
    const createPlan = [entry('workspace.create.before', caller('ask'))];
    const first = callerConfirmation('workspace.create.before', 'create', manifest(), '/tasks/task-demo-1', createPlan)!;
    expect(first.context).toEqual({ event: 'workspace.create.before', phase: 'before', operation: 'create', task: { slug: 'demo' }, workspace: { repos: ['one', 'two'] } });
    expect(callerConfirmation('workspace.create.before', 'create', manifest({ id: 'task-2', created_at: 'later' }), '/tasks/task-demo-2', createPlan)!.token).toBe(first.token);
    expect(callerConfirmation('workspace.create.before', 'create', manifest({ slug: 'other' }), '/tasks/task-demo-1', createPlan)!.token).not.toBe(first.token);
    expect(callerConfirmation('workspace.create.before', 'create', manifest({}, ['one']), '/tasks/task-demo-1', createPlan)!.token).not.toBe(first.token);
  });

  it('changes the token when any covered Hook definition, digest, scope, source, reason or context changes', () => {
    const token = (entries: HookPlanEntry[], task = manifest(), taskRoot = '/tasks/demo', operation: 'create' | 'destroy' = 'destroy', planned: HookEvent = event) =>
      callerConfirmation(planned, operation, task, taskRoot, entries)!.token;
    const base = token(plan());
    const variants: Array<[string, string]> = [
      ['prompt definition', token([entry(event, caller('ask', { timeout_ms: 5 })), ...plan().slice(1)])],
      ['other Hook definition', token([...plan().slice(0, 2), entry(event, script('check', { args: ['--strict'] }))])],
      ['other Hook added', token([...plan(), entry(event, script('extra'))])],
      ['digest', token([entry(event, caller('ask'), { digest: 'c'.repeat(64) }), ...plan().slice(1)])],
      ['other Hook digest', token([...plan().slice(0, 2), entry(event, script('check'), { digest: 'd'.repeat(64) })])],
      ['scope', token([entry(event, caller('ask'), { scope: 'repo', repo }), ...plan().slice(1)])],
      ['canonical source', token([plan()[0], { ...plan()[1], repo: { ...repo, canonical: 'local:elsewhere' } }, plan()[2]])],
      ['subdirectory', token([plan()[0], { ...plan()[1], repo: { ...repo, subdirectory: 'packages/a' } }, plan()[2]])],
      ['reason', token([...plan().slice(0, 2), entry(event, script('check'), { reason: 'disabled' })])],
      ['task', token(plan(), manifest({ workspace_name: 'Renamed' }))],
      ['repositories', token(plan(), manifest({}, ['one']))],
      ['task root', token(plan(), manifest(), '/tasks/moved')],
      ['operation', token(plan(), manifest(), '/tasks/demo', 'create')],
      ['event', token(plan().map((item) => ({ ...item, stage: hookStage('workspace.create.before', item.hook) })), manifest(), '/tasks/demo', 'destroy', 'workspace.create.before')]
    ];
    for (const [label, changed] of variants) expect(changed, label).not.toBe(base);
    expect(new Set(variants.map(([, changed]) => changed)).size).toBe(variants.length);
  });

  it('passes without prompts regardless of --confirm and never plans the order', async () => {
    const order = vi.fn(async () => []);
    for (const confirm of [undefined, '', 'anything']) {
      await expect(assertCallerConfirmation(event, 'destroy', manifest(), '/tasks/demo', [entry(event, script('check'))], confirm, order)).resolves.toBeUndefined();
    }
    expect(order).not.toHaveBeenCalled();
  });

  it('requires confirmation with exit 6 details and plans the order only when asked', async () => {
    const confirmation = callerConfirmation(event, 'destroy', manifest(), '/tasks/demo', plan())!;
    const steps = [{ stage: 'main' as const, event: null, when: 'always' as const, hooks: [] }];
    const order = vi.fn(async () => steps);
    const missing = await rejection(assertCallerConfirmation(event, 'destroy', manifest(), '/tasks/demo', plan(), undefined, order));
    expect(missing).toBeInstanceOf(CliError);
    expect(missing).toMatchObject({ code: 'HOOK_CONFIRMATION_REQUIRED', exitCode: 6, message: 'Caller prompt Hooks must be performed and confirmed before this operation starts.' });
    expect(missing.hint).toBe(`Nothing has run. Perform details.prompts in order, then rerun the same command with --confirm ${confirmation.token}.`);
    expect(missing.details).toEqual({ event, token: confirmation.token, context: confirmation.context, prompts: confirmation.prompts, order: steps });
    expect(order).toHaveBeenCalledTimes(1);
    const empty = await rejection(assertCallerConfirmation(event, 'destroy', manifest(), '/tasks/demo', plan(), ''));
    expect(empty.details).toEqual({ event, token: confirmation.token, context: confirmation.context, prompts: confirmation.prompts });
  });

  it('echoes a stale confirmation and accepts only the current token', async () => {
    const confirmation = callerConfirmation(event, 'destroy', manifest(), '/tasks/demo', plan())!;
    const stale = await rejection(assertCallerConfirmation(event, 'destroy', manifest(), '/tasks/demo', plan(), 'f'.repeat(32)));
    expect(stale.details).toMatchObject({ token: confirmation.token, staleConfirmation: 'f'.repeat(32) });
    expect(stale.details).not.toHaveProperty('order');
    const order = vi.fn(async () => []);
    await expect(assertCallerConfirmation(event, 'destroy', manifest(), '/tasks/demo', plan(), confirmation.token, order)).resolves.toBeUndefined();
    expect(order).not.toHaveBeenCalled();
    const changed = await rejection(assertCallerConfirmation(event, 'destroy', manifest({ workspace_name: 'Renamed' }), '/tasks/demo', plan(), confirmation.token));
    expect(changed.details).toMatchObject({ staleConfirmation: confirmation.token });
    expect((changed.details as { token: string }).token).not.toBe(confirmation.token);
  });
});
