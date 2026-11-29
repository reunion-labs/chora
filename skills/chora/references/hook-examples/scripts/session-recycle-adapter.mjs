#!/usr/bin/env node
// Worked-example global lifecycle Hook adapter for a two-phase session manager.
//
// It translates Chora workspace.destroy.* events into the example
// "session-recycle.v1" contract of YOUR OWN session manager. Chora stays
// consumer-neutral: the CLI contains no session, group or bot logic, and this
// file is an inert example. Copy it into the global config directory, point
// --consumer at a command you ship, and enable the Hooks only after review.
//
// Inputs (provided by Chora):
//   CHORA_HOOK_CONTEXT - path to hook-context.schema.json v1 JSON.
// Args (declared in hooks.json):
//   --consumer <command>   required; installed outside every task workspace.
//   --chora <command> chora executable, default "chora".
//
// Consumer protocol (stdin receives one JSON object; reply as JSON on stdout):
//   { protocol, operationId, phase: "before-reclaim", workspacePath }
//   { protocol, operationId, phase: "after-reclaim", eventId, outcome }
//   reply: { operationId, status } where the accepted status depends on phase:
//     before-reclaim + exit 0 -> "prepared"
//     after-reclaim  + exit 0 -> "closed"
//     after-reclaim  + exit 3 -> "closing" (durable self-close handoff)
//   exit 0 = reply is final; 1 = blocked; 2 = invalid input;
//   exit 3 = durable handoff: the initiating session closes itself once idle
//            and the consumer finishes asynchronously (poll its own status).
//   Any other status (for example "blocked" after reclamation) fails the Hook.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const PROTOCOL = 'session-recycle.v1';
const SNAPSHOT_ROOT = /^(.+)\/hook-runs\/artifacts\/[^/]+\/snapshot$/;
const MAX_RETRY_CHAIN = 64;

const option = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
};
const consumer = option('--consumer', null);
const choraBin = option('--chora', 'chora');

const fail = (code, message) => {
  console.error(`session-recycle-adapter: ${message}`);
  process.exit(code);
};

if (!consumer) fail(2, 'declare your session manager with --consumer <command> in hooks.json');
if (!process.env.CHORA_HOOK_CONTEXT) fail(2, 'CHORA_HOOK_CONTEXT is not set');
const context = JSON.parse(readFileSync(process.env.CHORA_HOOK_CONTEXT, 'utf8'));
if (context.schemaVersion !== 1) fail(2, `unsupported hook context schemaVersion ${context.schemaVersion}`);
const events = ['workspace.destroy.before', 'workspace.destroy.after', 'workspace.operation.failed'];
if (!events.includes(context.event)) fail(2, `unsupported event ${context.event}`);
// Only destroy operations own session closeout; create/add-repo events never reach here.
if (context.operation !== 'destroy') process.exit(0);
if (context.event === 'workspace.destroy.after' && context.result?.status !== 'succeeded') {
  fail(1, `destroy.after reports result status ${context.result?.status}`);
}

// The operation ID lives on Chora's run record, not in the context. A
// retried run has none of its own; its retryOf chain leads to the run that does.
const resolveOperationId = () => {
  const agentRoot = SNAPSHOT_ROOT.exec(context.execution?.snapshotRoot ?? '')?.[1];
  if (!agentRoot) fail(2, `cannot derive the agent root from ${context.execution?.snapshotRoot}`);
  let runId = context.runId;
  for (let hops = 0; runId && hops < MAX_RETRY_CHAIN; hops++) {
    const res = spawnSync(choraBin, ['--root', agentRoot, 'hooks', 'status', runId, '--json', '--no-auto-update'],
      { encoding: 'utf8' });
    if (res.error || res.status !== 0) {
      fail(1, `chora hooks status ${runId} failed: ${res.error?.message ?? res.stderr.trim()}`);
    }
    const run = JSON.parse(res.stdout).data;
    if (run?.operationId) return run.operationId;
    runId = run?.retryOf ?? null;
  }
  return null;
};

const operationId = resolveOperationId();
if (!operationId) {
  // A failure notification without a recorded operation cannot close anything;
  // it is informational, so let the warn-only Hook finish.
  if (context.event === 'workspace.operation.failed') process.exit(0);
  fail(1, `run ${context.runId} has no Chora operation ID`);
}

// Prepare while the directory still exists; finish only after reclamation, so
// retries and replays deduplicate on operationId and after events on eventId.
const event = context.event === 'workspace.destroy.before'
  ? { protocol: PROTOCOL, operationId, phase: 'before-reclaim', workspacePath: context.workspace.taskRoot }
  : {
      protocol: PROTOCOL, operationId, phase: 'after-reclaim', eventId: context.eventId,
      outcome: context.event === 'workspace.destroy.after' ? 'succeeded' : 'failed',
    };

const res = spawnSync(consumer, [], {
  input: JSON.stringify(event), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'],
  maxBuffer: 64 * 1024 * 1024,
});
if (res.error) fail(1, `cannot run ${consumer}: ${res.error.message}`);
if (res.status !== 0 && res.status !== 3) process.exit(res.status ?? 1);

// A consumer that is not installed may print general help and still exit 0:
// only a reply for this operation counts. Exit 3 carries the same readback.
let reply = null;
try { reply = JSON.parse(res.stdout); } catch {}
if (reply?.operationId !== event.operationId) {
  fail(1, `${consumer} returned no ${PROTOCOL} reply for ${event.operationId}`);
}
// The terminal status must match both the phase and the exit code: before
// reclamation only a "prepared" reply veto-proofs the destroy; after it, only
// "closed" (exit 0) or "closing" (exit 3 handoff) count as handled. A consumer
// that reports "blocked" or anything else must not look like success.
if (event.phase === 'before-reclaim') {
  if (res.status !== 0 || reply.status !== 'prepared') fail(1, `prepare returned ${reply.status}`);
} else if (res.status === 0 && reply.status !== 'closed') {
  fail(1, `finish returned ${reply.status}`);
} else if (res.status === 3 && reply.status !== 'closing') {
  fail(1, `handoff returned ${reply.status}`);
}
// Exit 3: the initiating session closes itself once idle; completion is read
// back through the consumer's own status, not through this Hook.
process.exit(0);
