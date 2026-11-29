import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentHookRequest, validateAgentHookReceipt } from './hooks-prompt.js';
import { assertHookOperationAvailable } from './hooks-operation-store.js';
import { blockingError, validationError } from './errors.js';
import { ensureDir, readJson, writeJson } from './fsutil.js';
import { hookInterpreter, planHooks, readHookConfig, reposWithHooksOff, type HookEvent, type HookPlanEntry, type HookExecutor } from './hooks-config.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { assertCallerConfirmation } from './hooks-order.js';
import { runHookProcess, spawnHookWorker } from './hooks-process.js';
import { workerCommand } from './worker-command.js';
import { assertDurableHookStore, canonicalHookPath, claimRun, hookStore, newHookId, readRun, recordPath, saveRun, type HookContext, type HookEventRecord, type HookRun } from './hooks-store.js';
import type { Manifest } from './types.js';

const requireFromModule = createRequire(import.meta.url);

export interface HookOptions { repos?: string[]; operation: HookContext['operation']; executor?: HookExecutor; operationId?: string; confirm?: string }
export interface HookSummary {
  eventId: string;
  event: HookEvent;
  runIds: string[];
  runs: Array<{ id: string; hookId: string; status: HookRun['status']; mode: 'sync' | 'async'; error: string | null }>;
  veto: boolean;
}

function phase(event: HookEvent): HookContext['phase'] {
  return event.endsWith('.before') ? 'before' : event.endsWith('.failed') ? 'failure' : 'after';
}

async function snapshot(root: string, id: string, entry: HookPlanEntry): Promise<string> {
  const destination = path.join(hookStore(root), 'artifacts', id, 'snapshot');
  await fs.mkdir(destination, { recursive: true, mode: 0o700 });
  for (const file of entry.files) {
    const target = path.join(destination, file.relativePath);
    await ensureDir(path.dirname(target));
    await fs.writeFile(target, file.contents);
    await fs.chmod(target, file.mode);
  }
  return destination;
}

export async function prepareHookEvent(root: string, taskRoot: string, manifest: Manifest, event: HookEvent, options: HookOptions): Promise<HookEventRecord> {
  const store = hookStore(root);
  await assertDurableHookStore(root, taskRoot);
  const plan = await planHooks(root, taskRoot, manifest, event, options);
  // Commands check confirmation before starting their operation; checking the
  // exact plan recorded here also rejects a change made since then.
  if (phase(event) === 'before') await assertCallerConfirmation(event, options.operation, manifest, taskRoot, plan, options.confirm);
  // Resolving an interpreter inside the workspace is unsafe even when the script
  // itself was snapshotted: the interpreter would vanish after destroy.
  const realTaskRoot = await canonicalHookPath(taskRoot);
  for (const entry of plan) {
    const executable = entry.runner?.executable ?? entry.interpreterPath;
    if (executable && (executable === realTaskRoot || executable.startsWith(`${realTaskRoot}${path.sep}`))) {
      throw validationError('Hook interpreter must live outside the target workspace.', undefined, { interpreterPath: executable });
    }
  }
  await fs.mkdir(store, { recursive: true, mode: 0o700 });
  const eventId = newHookId();
  const context: HookEventRecord['context'] = {
    schemaVersion: 1, eventId, event, phase: phase(event), operation: options.operation,
    task: manifest.task, workspace: { taskRoot, repos: Object.keys(manifest.repos), addedRepos: options.repos ?? [] },
    result: { status: 'pending', error: null, archiveRoot: null, diskReclaimed: null }
  };
  const record: HookEventRecord = { schemaVersion: 1, id: eventId, taskId: manifest.task.id, event, context, runIds: [], status: 'prepared', createdAt: new Date().toISOString(), ...(options.operationId ? { operationId: options.operationId } : {}) };
  for (const entry of plan) {
    const id = newHookId();
    const snapshotRoot = await snapshot(root, id, entry);
    const cwd = entry.hook.cwd === 'repo' ? path.join(entry.repo!.path, entry.repo!.subdirectory ?? '') : snapshotRoot;
    const run: HookRun = {
      schemaVersion: 1, id, eventId, taskId: manifest.task.id, hookId: entry.hook.id, scope: entry.scope, repo: entry.repo,
      digest: entry.digest, configPath: entry.configPath, hook: entry.hook, interpreterPath: entry.interpreterPath,
      ...(entry.runner ? { runner: entry.runner } : {}), ...(options.operationId ? { operationId: options.operationId } : {}),
      snapshotRoot, snapshotDigest: entry.digest,
      context: { ...context, runId: id, repo: entry.repo, execution: { cwd, snapshotRoot, attempt: 1, retryOf: null } },
      status: entry.reason ?? 'prepared', pid: null, createdAt: record.createdAt, startedAt: null, endedAt: null,
      heartbeatAt: null, exitCode: null, error: null, retryOf: null, retryKey: null, attempt: 1,
      stdoutPath: path.join(hookStore(root), 'artifacts', id, 'stdout.log'),
      stderrPath: path.join(hookStore(root), 'artifacts', id, 'stderr.log')
    };
    await saveRun(root, run);
    record.runIds.push(id);
  }
  await writeJson(recordPath(root, eventId, 'events'), record);
  return record;
}

export async function executeHookRun(root: string, id: string): Promise<HookRun> {
  let run = await readRun(root, id);
  if (run.status !== 'queued' || !await claimRun(root, id)) return run;
  run = { ...run, status: 'running', pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() };
  await saveRun(root, run);
  // Chain heartbeat writes so no stale running write can race a terminal result.
  let heartbeat = Promise.resolve();
  const timer = setInterval(() => {
    heartbeat = heartbeat.then(async () => { run.heartbeatAt = new Date().toISOString(); await saveRun(root, run); });
  }, 1000);
  try {
    const config = await readHookConfig(run.snapshotRoot, run.scope, run.repo?.subdirectory);
    if (!config || config.digest !== run.snapshotDigest) throw validationError('Hook snapshot integrity check failed.');
    if (!run.hook.enabled) throw validationError('Disabled Hooks never run.');
    const contextPath = path.join(path.dirname(run.stdoutPath), 'context.json');
    await writeJson(contextPath, run.context);
    let command: string;
    let args: string[];
    let agentRequestPath: string | undefined;
    let agentResultPath: string | undefined;
    if (run.hook.type === 'prompt') {
      if (run.hook.executor !== 'runner' || !run.runner) throw validationError('Prompt runner is unavailable.');
      run.request = await createAgentHookRequest(run);
      await saveRun(root, run);
      agentRequestPath = path.join(path.dirname(run.stdoutPath), 'agent-request.json');
      agentResultPath = path.join(path.dirname(run.stdoutPath), 'agent-result.json');
      await writeJson(agentRequestPath, run.request);
      command = run.runner.executable; args = run.runner.args;
    } else {
      if (run.hook.interpreter && !run.interpreterPath) throw validationError('Hook interpreter is unavailable.');
      const script = path.join(run.snapshotRoot, run.hook.script);
      command = run.interpreterPath ?? script;
      args = run.interpreterPath ? [script, ...run.hook.args] : run.hook.args;
    }
    const result = await runHookProcess(command, args, {
      cwd: run.context.execution.cwd, contextPath, stdoutPath: run.stdoutPath, stderrPath: run.stderrPath,
      timeoutMs: run.hook.timeout_ms, agentRequestPath, agentResultPath
    });
    run.exitCode = result.exitCode;
    run.status = result.timedOut ? 'timed-out' : result.exitCode === 0 ? 'succeeded' : 'failed';
    run.error = result.error;
    if (agentResultPath && run.status === 'succeeded') {
      run.receipt = validateAgentHookReceipt(run, JSON.parse(await fs.readFile(agentResultPath, 'utf8')));
      run.status = run.receipt.status;
      if (run.receipt.status === 'failed') run.error = run.receipt.summary;
    }
  } catch (error) {
    run.status = 'failed';
    run.error = (error as Error).message;
  } finally {
    clearInterval(timer);
    await heartbeat;
  }
  run.endedAt = new Date().toISOString();
  await saveRun(root, run);
  return run;
}

async function startRun(root: string, run: HookRun, result?: HookContext['result']): Promise<HookRun> {
  const transition = await acquireHookWorkspaceLock(root, run.taskId, run.context.workspace.taskRoot, run.id);
  try {
  run = await readRun(root, run.id);
  if (result) run.context.result = result;
  if (run.status !== 'prepared') { await saveRun(root, run); return run; }
  let handedOff = false;
  try {
    const release = run.hook.cwd === 'repo'
      ? await acquireHookWorkspaceLock(root, run.taskId, run.context.workspace.taskRoot) : null;
    try {
      if (run.hook.cwd === 'repo') {
        await assertHookOperationAvailable(root, run.context.task.slug, run.operationId);
        await fs.access(run.context.execution.cwd);
      }
      if (run.hook.type === 'prompt' && run.hook.executor === 'caller') {
        const config = await readHookConfig(run.snapshotRoot, run.scope, run.repo?.subdirectory);
        if (!config || config.digest !== run.snapshotDigest) throw validationError('Hook snapshot integrity check failed.');
        // The calling Agent performs it: before a confirmed operation, or as a
        // follow-up the command returns. Nothing waits for its outcome.
        run.request = await createAgentHookRequest(run);
        await writeJson(path.join(path.dirname(run.stdoutPath), 'agent-request.json'), run.request);
        run.status = 'handed-off'; run.startedAt = run.endedAt = new Date().toISOString();
        await saveRun(root, run);
        handedOff = true;
        return run;
      }
      run.status = 'queued'; run.pid = null; run.heartbeatAt = new Date().toISOString();
      await saveRun(root, run);
    } finally { if (release) await release(); }
  } catch (error) {
    if (handedOff) run.error = `Hook workspace lock release failed: ${(error as Error).message}`;
    else { run.status = 'failed'; run.error = (error as Error).message; run.endedAt = new Date().toISOString(); }
    await saveRun(root, run);
    return run;
  }
  } finally {
    try { await transition(); }
    catch (error) {
      if (run.status !== 'handed-off') throw error;
      run.error = `${run.error ?? ''} Hook run lock release failed: ${(error as Error).message}`.trim();
      await saveRun(root, run);
    }
  }
  if (run.hook.mode === 'sync') return executeHookRun(root, run.id);
  try {
    const command = workerCommand('hooks');
    // The worker writes its own pid when it claims the run. Do not overwrite a
    // result if a short-lived worker already finished before spawn resolves.
    await spawnHookWorker(command.command, [...command.args, root, run.id], hookStore(root));
    return run;
  } catch (error) {
    run.status = 'failed'; run.error = (error as Error).message; run.endedAt = new Date().toISOString();
    await saveRun(root, run);
    return run;
  }
}

export async function dispatchHookEvent(root: string, record: HookEventRecord, result: HookContext['result']): Promise<HookSummary> {
  const summary: HookSummary = { eventId: record.id, event: record.event, runIds: record.runIds, runs: [], veto: false };
  // Event-level claim makes repeated dispatch observation-only, including after
  // interruption. A prepared but undispatched run is never silently replayed.
  const eventClaim = path.join(hookStore(root), 'event-claims', record.id);
  await ensureDir(path.dirname(eventClaim));
  let claimed = true;
  try { await fs.mkdir(eventClaim); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') claimed = false; else throw error; }
  if (claimed) {
    record.context.result = result; record.status = 'dispatching';
    await writeJson(recordPath(root, record.id, 'events'), record);
  }
  // Runs were recorded in stage order, so this is the printed execution order.
  for (const id of record.runIds) {
    let run = await readRun(root, id);
    if (claimed && !summary.veto) run = await startRun(root, run, result);
    summary.runs.push({ id, hookId: run.hookId, status: run.status, mode: run.hook.mode, error: run.error });
    if (run.context.phase === 'before' && run.hook.mode === 'sync' && run.hook.on_failure === 'block' && ['failed', 'timed-out', 'unknown', 'abandoned'].includes(run.status)) summary.veto = true;
  }
  if (claimed) {
    record.status = 'dispatched';
    await writeJson(recordPath(root, record.id, 'events'), record);
  }
  // Async workers can finish during later dispatches. Report observed states
  // instead of returning stale queued summaries.
  for (const entry of summary.runs) {
    const current = await readRun(root, entry.id);
    entry.status = current.status; entry.error = current.error;
  }
  return summary;
}

export const pendingHookResult: HookContext['result'] = { status: 'pending', error: null, archiveRoot: null, diskReclaimed: null };
export const successfulHookResult: HookContext['result'] = { ...pendingHookResult, status: 'succeeded' };

export async function fireHooks(root: string, taskRoot: string, manifest: Manifest, event: HookEvent, options: HookOptions, result = successfulHookResult): Promise<HookSummary> {
  return dispatchHookEvent(root, await prepareHookEvent(root, taskRoot, manifest, event, options), result);
}

export function assertHooksAllowOperation(summary: HookSummary): void {
  if (summary.veto) throw blockingError('Synchronous before Hook blocked the workspace operation.', 'Inspect hooks status and logs; retry is explicit.', { hooks: summary, mainOperation: 'not-completed' });
}

export async function retryHook(root: string, id: string, key: string, ackUnknown: boolean): Promise<HookRun> {
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(key)) throw validationError('Hook retry needs a nonempty idempotency key (letters, digits, dot, underscore, dash).');
  const retryPath = path.join(hookStore(root), 'retries', `${id}.json`);
  const run = await readRun(root, id);
  await assertDurableHookStore(root, run.context.workspace.taskRoot);
  const existing = await readJson<{ key: string; id: string } | null>(retryPath, null);
  if (existing) {
    if (existing.key !== key) throw blockingError('This attempt already has a retry. Inspect or retry the new attempt.', undefined, { runId: existing.id });
    return readRun(root, existing.id);
  }
  // Only the child published by its parent's reservation may extend the chain.
  // Losing or interrupted-before-reservation records must not create a fork.
  if (run.retryOf) {
    const parent = await readJson<{ key: string; id: string } | null>(path.join(hookStore(root), 'retries', `${run.retryOf}.json`), null);
    if (parent?.id !== run.id) throw blockingError('This attempt does not own its parent retry reservation.', 'Inspect or retry the reserved attempt, or its parent if no reservation exists.', { runId: parent?.id ?? run.retryOf, parentRunId: run.retryOf });
  }
  if (!['failed', 'timed-out', 'unknown', 'abandoned'].includes(run.status)) throw blockingError('Only failed, timed-out, unknown, or abandoned Hook attempts can be retried.', undefined, { status: run.status });
  if (['unknown', 'abandoned'].includes(run.status) && !ackUnknown) throw blockingError('Unknown or abandoned Hook outcome may already have side effects.', 'Inspect its effects and pass --ack-unknown to explicitly accept possible duplication in a new attempt.');
  if (run.scope === 'repo' && (await reposWithHooksOff(root)).has(run.repo!.name)) {
    throw blockingError('Hooks are turned off for this repo.', 'Remove `hooks: false` from its entry in the repo registry (repos.yaml) to retry.', { repo: run.repo!.name });
  }
  const config = await readHookConfig(run.snapshotRoot, run.scope, run.repo?.subdirectory);
  if (!config || config.digest !== run.snapshotDigest) throw validationError('Hook snapshot integrity check failed.');
  const interpreterPath = await hookInterpreter(run.hook);
  if (run.hook.type !== 'prompt' && run.hook.interpreter && !interpreterPath) throw validationError('Hook interpreter is unavailable.');
  const realTaskRoot = await canonicalHookPath(run.context.workspace.taskRoot);
  const executable = run.runner?.executable ?? interpreterPath;
  if (executable && (executable === realTaskRoot || executable.startsWith(`${realTaskRoot}${path.sep}`))) {
    throw validationError('Hook interpreter must live outside the target workspace.');
  }
  const retryId = newHookId();
  const artifact = path.join(hookStore(root), 'artifacts', retryId);
  await ensureDir(artifact);
  const retried: HookRun = { ...run, operationId: undefined, request: undefined, receipt: undefined, id: retryId, interpreterPath, status: 'prepared', pid: null,
    createdAt: new Date().toISOString(), startedAt: null, endedAt: null, heartbeatAt: null, exitCode: null, error: null,
    retryOf: id, retryKey: key, attempt: run.attempt + 1,
    stdoutPath: path.join(artifact, 'stdout.log'), stderrPath: path.join(artifact, 'stderr.log'),
    context: { ...run.context, runId: retryId, execution: { ...run.context.execution, attempt: run.attempt + 1, retryOf: id } } };
  // Save a prepared record before reserving the parent. The losing concurrent
  // request never starts its record. The exclusive reservation is removed only
  // when `hooks prune` removes its whole task; interruption requires inspection,
  // not an automatic second dispatch.
  await saveRun(root, retried);
  await ensureDir(path.dirname(retryPath));
  const reservation = path.join(artifact, 'reservation.json');
  await writeJson(reservation, { key, id: retryId });
  // Link a complete record atomically with no overwrite. An interrupted write
  // cannot leave a partial JSON reservation that defeats same-key recovery.
  try { await fs.link(reservation, retryPath); }
  catch (error) {
    retried.status = 'abandoned'; retried.error = 'Retry reservation failed; this prepared attempt was never dispatched.';
    retried.endedAt = new Date().toISOString();
    await saveRun(root, retried);
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const winner = await readJson<{ key: string; id: string }>(retryPath, { key: '', id: '' });
      if (winner.key !== key) throw blockingError('A concurrent retry already reserved this attempt.', undefined, { runId: winner.id });
      return readRun(root, winner.id);
    }
    throw error;
  }
  return startRun(root, retried);
}

export async function failureHooks(root: string, taskRoot: string, manifest: Manifest, options: HookOptions, error: unknown, prepared?: HookEventRecord): Promise<HookSummary | { notificationError: string }> {
  try {
    const record = prepared ?? await prepareHookEvent(root, taskRoot, manifest, 'workspace.operation.failed', options);
    return await dispatchHookEvent(root, record, { ...pendingHookResult, status: 'failed', error: (error as Error).message });
  } catch (notificationError) { return { notificationError: (notificationError as Error).message }; }
}
