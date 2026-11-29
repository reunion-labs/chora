// Hook execution order is a fixed, printed sequence rather than an inference:
// a before event first hands its caller prompts to the calling Agent, which
// performs them and confirms, then runs its other Hooks; the main operation
// follows; after and failure events run their Hooks, then return their caller
// prompts to the calling Agent as follow-ups.
import crypto from 'node:crypto';
import { CliError, configError } from './errors.js';
import type { HookDefinition, HookEvent, HookPlanEntry } from './hooks-config.js';
import type { HookContext } from './hooks-store.js';
import type { Manifest } from './types.js';

export type HookStage = 'confirm' | 'run' | 'follow-up';
const STAGES: HookStage[] = ['confirm', 'run', 'follow-up'];

export interface HookOrderStep {
  stage: HookStage | 'main';
  event: HookEvent | null;
  when: 'always' | 'on-failure';
  hooks: Array<{ hookId: string; scope: 'global' | 'repo'; repo: string | null; type: 'script' | 'prompt'; mode: 'sync' | 'async' }>;
  repoHooks?: 'planned-after-materialization';
}

export function isCallerPrompt(hook: HookDefinition): boolean {
  return hook.type === 'prompt' && hook.executor === 'caller';
}

export function hookStage(event: HookEvent, hook: HookDefinition): HookStage {
  if (!isCallerPrompt(hook)) return 'run';
  return event.endsWith('.before') ? 'confirm' : 'follow-up';
}

export function sortByStage<T extends { hook: HookDefinition }>(event: HookEvent, items: T[]): T[] {
  return [...items].sort((a, b) => STAGES.indexOf(hookStage(event, a.hook)) - STAGES.indexOf(hookStage(event, b.hook)));
}

// Within one config file, listing order is execution order, so a before
// event's caller prompts come first and an after or failure event's come last.
export function assertHookListOrder(configPath: string, event: HookEvent, hooks: HookDefinition[]): void {
  const before = event.endsWith('.before');
  for (const [index, hook] of hooks.entries()) {
    const previous = hooks[index - 1];
    if (!previous || isCallerPrompt(hook) === isCallerPrompt(previous) || isCallerPrompt(hook) !== before) continue;
    throw configError(before ? 'A before event lists a caller prompt Hook after its other Hooks.' : 'An after or failure event lists a caller prompt Hook before its other Hooks.',
      'List caller prompts first for before events and last for after and failure events, which is the order they take effect; split a Hook that subscribes to both kinds of event.',
      { configPath, event, hookId: hook.id, listedAfter: previous.id });
  }
}

export interface PlannedHookEvent { event: HookEvent; plan: HookPlanEntry[]; repoHooksLater?: boolean }

// Every step of one operation in order. A step lists only Hooks that will run;
// disabled entries stay visible in the plan itself.
export function hookOrder(events: PlannedHookEvent[]): HookOrderStep[] {
  const steps: HookOrderStep[] = [];
  const add = ({ event, plan, repoHooksLater }: PlannedHookEvent) => {
    for (const stage of STAGES) {
      const hooks = plan.filter((entry) => !entry.reason && hookStage(event, entry.hook) === stage).map((entry) => ({
        hookId: entry.hook.id, scope: entry.scope, repo: entry.repo?.name ?? null,
        type: entry.hook.type === 'prompt' ? 'prompt' as const : 'script' as const, mode: entry.hook.mode
      }));
      if (!hooks.length && !(repoHooksLater && stage === 'run')) continue;
      steps.push({ stage, event, when: event === 'workspace.operation.failed' ? 'on-failure' : 'always', hooks,
        ...(repoHooksLater ? { repoHooks: 'planned-after-materialization' as const } : {}) });
    }
  };
  events.filter(({ event }) => event.endsWith('.before')).forEach(add);
  steps.push({ stage: 'main', event: null, when: 'always', hooks: [] });
  events.filter(({ event }) => !event.endsWith('.before')).forEach(add);
  return steps;
}

// A new task has no ID or root before creation, so its confirmation cannot
// name them; everything else a prompt receives is covered.
function confirmationContext(event: HookEvent, operation: HookContext['operation'], manifest: Manifest, taskRoot: string) {
  const repos = Object.keys(manifest.repos);
  const { slug, parent_id } = manifest.task;
  return operation === 'create'
    ? { event, phase: 'before' as const, operation, task: parent_id ? { slug, parent_id } : { slug }, workspace: { repos } }
    : { event, phase: 'before' as const, operation, task: manifest.task, workspace: { taskRoot, repos } };
}

export function callerConfirmation(event: HookEvent, operation: HookContext['operation'], manifest: Manifest, taskRoot: string, plan: HookPlanEntry[]) {
  const prompts = plan.filter((entry) => !entry.reason && hookStage(event, entry.hook) === 'confirm');
  if (!prompts.length) return null;
  const context = confirmationContext(event, operation, manifest, taskRoot);
  // The whole event plan is covered: any config, repo Hook switch or executor
  // change before the confirmed rerun needs a new confirmation.
  const covered = plan.map((entry) => [entry.scope, entry.repo?.canonical ?? null, entry.repo?.subdirectory ?? null, entry.digest, entry.hook, entry.reason]);
  const token = crypto.createHash('sha256').update(JSON.stringify({ context, covered })).digest('hex').slice(0, 32);
  return {
    token, context,
    prompts: prompts.map((entry) => ({
      hookId: entry.hook.id, scope: entry.scope, repo: entry.repo?.name ?? null, configPath: entry.configPath, digest: entry.digest,
      prompt: entry.files.find((file) => entry.hook.type === 'prompt' && file.relativePath === entry.hook.prompt_file)!.contents.toString('utf8')
    }))
  };
}

// `order` is planned only when confirmation is actually required.
export async function assertCallerConfirmation(event: HookEvent, operation: HookContext['operation'], manifest: Manifest, taskRoot: string,
  plan: HookPlanEntry[], confirm: string | undefined, order?: () => Promise<HookOrderStep[]>): Promise<void> {
  const confirmation = callerConfirmation(event, operation, manifest, taskRoot, plan);
  if (!confirmation || confirm === confirmation.token) return;
  throw new CliError('HOOK_CONFIRMATION_REQUIRED', 'Caller prompt Hooks must be performed and confirmed before this operation starts.', 6,
    `Nothing has run. Perform details.prompts in order, then rerun the same command with --confirm ${confirmation.token}.`,
    { event, token: confirmation.token, ...(confirm ? { staleConfirmation: confirm } : {}), context: confirmation.context, prompts: confirmation.prompts,
      ...(order ? { order: await order() } : {}) });
}
