import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readHookConfig } from './hooks-config.js';
import { run } from './shell.js';

const examples = path.join(process.cwd(), 'skills/chora/references/hook-examples');
let base: string;
beforeEach(async () => { base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-hook-examples-')); });
afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });

async function place(files: Record<string, string>) {
  for (const [target, source] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(base, target)), { recursive: true });
    await fs.copyFile(path.join(examples, source), path.join(base, target));
  }
}

it.each([
  ['repo', 'repo-hooks.json', { '.chora/hooks.json': 'repo-hooks.json', '.chora/install-deps.sh': 'scripts/install-pnpm.sh' }],
  ['global', 'workspace-events.json', { 'hooks.json': 'workspace-events.json', 'scripts/record-event.mjs': 'scripts/record-event.mjs' }],
  ['global', 'session-recycle.json', { 'hooks.json': 'session-recycle.json', 'scripts/session-recycle-adapter.mjs': 'scripts/session-recycle-adapter.mjs' }],
  ['repo', 'agent/hooks.example.json', { '.chora/hooks.json': 'agent/hooks.example.json', 'prompts/closeout.md': 'agent/closeout.md' }]
] as const)('ships the inert %s example %s in the documented layout', async (scope, config, files) => {
  await place(files);
  const loaded = await readHookConfig(base, scope);
  expect(loaded!.hooks.length).toBeGreaterThan(0);
  expect(loaded!.hooks.every((hook) => !hook.enabled)).toBe(true);
  const schema = JSON.parse(await fs.readFile(path.join(process.cwd(), 'docs/json-schemas/hook-config.schema.json'), 'utf8'));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  expect(validate(JSON.parse(await fs.readFile(path.join(examples, config), 'utf8'))), JSON.stringify(validate.errors)).toBe(true);
});

it('ships install scripts and the Node selection block as valid POSIX sh', async () => {
  const scripts = (await fs.readdir(path.join(examples, 'scripts'))).filter((name) => name.endsWith('.sh'));
  expect(scripts).toContain('select-node-major.sh');
  for (const name of scripts) {
    const checked = run('/bin/sh', ['-n', path.join(examples, 'scripts', name)], { allowFailure: true });
    expect(checked.status, `${name}: ${checked.stderr}`).toBe(0);
  }
});

async function writeExecutable(file: string, body: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

it('selects an installed Node major through an nvm that breaks under set -eu, and fails clearly without it', async () => {
  const system = path.join(base, 'system');
  const nvmDir = path.join(base, 'nvm');
  await writeExecutable(path.join(system, 'node'), 'echo v22.0.0');
  await fs.mkdir(nvmDir);
  // Like the real nvm: loading it reads an unset variable and can return nonzero.
  await fs.writeFile(path.join(nvmDir, 'nvm.sh'), [
    ': "$NVM_EXAMPLE_TEST_UNSET"',
    'nvm() {',
    '  [ "$1" = use ] && [ -x "$NVM_DIR/versions/node/v$2/bin/node" ] || return 3',
    '  PATH="$NVM_DIR/versions/node/v$2/bin:$PATH"',
    '}',
    'false',
    ''
  ].join('\n'));
  const select = (dir: string) => run('/bin/sh', ['-c', 'set -eu; . "$1"', 'sh', path.join(examples, 'scripts', 'select-node-major.sh')],
    { allowFailure: true, env: { PATH: `${system}:/usr/bin:/bin`, NVM_DIR: dir } });
  const failure = 'This repository needs Node 18; install it first, for example: nvm install 18';

  expect(select(nvmDir)).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining(failure) });
  expect(select(path.join(base, 'no-nvm'))).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining(failure) });
  await writeExecutable(path.join(nvmDir, 'versions/node/v18/bin/node'), 'echo v18.20.8');
  expect(select(nvmDir)).toMatchObject({ status: 0, stdout: 'v18.20.8\n' });
});

it('ships an Agent runner example that matches the runner config schema', async () => {
  const schema = JSON.parse(await fs.readFile(path.join(process.cwd(), 'docs/json-schemas/agent-runner-config.schema.json'), 'utf8'));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  const example = JSON.parse(await fs.readFile(path.join(examples, 'agent/agent-runners.example.json'), 'utf8'));
  expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
});

describe('session recycle adapter example', () => {
  const adapter = path.join(examples, 'scripts/session-recycle-adapter.mjs');
  let contextPath: string;
  let consumer: string;
  let choraStub: string;
  let inputLog: string;
  let snapshotRoot: string;

  const hookContext = (overrides: Record<string, unknown>) => ({
    schemaVersion: 1,
    eventId: '11111111-1111-1111-1111-111111111111',
    runId: 'run-1',
    event: 'workspace.destroy.before',
    phase: 'before',
    operation: 'destroy',
    task: { id: 'task-1', slug: 'task-1', workspace_name: null, created_at: 'now' },
    workspace: { taskRoot: path.join(base, 'task-root'), repos: [], addedRepos: [] },
    repo: null,
    result: { status: 'succeeded', error: null, archiveRoot: null, diskReclaimed: null },
    execution: { cwd: snapshotRoot, snapshotRoot, attempt: 1, retryOf: null },
    ...overrides
  });

  beforeEach(async () => {
    snapshotRoot = path.join(base, 'agent-root/hook-runs/artifacts/run-1/snapshot');
    await fs.mkdir(snapshotRoot, { recursive: true });
    inputLog = path.join(base, 'consumer-input.json');
    contextPath = path.join(base, 'context.json');
    // Args are: --root <root> hooks status <runId> --json --no-auto-update, so $5 is the run ID.
    await writeExecutable(path.join(base, 'chora-stub'), [
      `case "$5" in`,
      `  retry-run) printf '%s' '{"data":{"retryOf":"original-run"}}' ;;`,
      `  original-run) printf '%s' '{"data":{"operationId":"op-123"}}' ;;`,
      `  no-op-run) printf '%s' '{"data":{}}' ;;`,
      `  *) printf '%s' '{"data":{"operationId":"op-123"}}' ;;`,
      `esac`,
      ''
    ].join('\n'));
    choraStub = path.join(base, 'chora-stub');
    await writeExecutable(path.join(base, 'consumer-stub'), [
      'cat > "$RECYCLE_INPUT_LOG"',
      `printf '{"operationId":"%s","status":"%s"}' "$REPLY_OPERATION" "$REPLY_STATUS"`,
      'exit "${REPLY_EXIT:-0}"',
      ''
    ].join('\n'));
    consumer = path.join(base, 'consumer-stub');
  });

  async function runAdapter(overrides: Record<string, unknown> = {}, extraArgs: string[] = [], extraEnv: Record<string, string> = {}) {
    await fs.writeFile(contextPath, JSON.stringify(hookContext(overrides)));
    // Launch the adapter through the exact Node running the tests: the controlled
    // PATH below deliberately contains no node (CI's Node lives elsewhere).
    return run(process.execPath, [adapter, '--consumer', consumer, '--chora', choraStub, ...extraArgs], {
      allowFailure: true,
      env: {
        PATH: '/usr/bin:/bin',
        CHORA_HOOK_CONTEXT: contextPath,
        RECYCLE_INPUT_LOG: inputLog,
        REPLY_OPERATION: 'op-123',
        REPLY_STATUS: 'prepared',
        ...extraEnv
      }
    });
  }

  const receivedEvent = async () => JSON.parse(await fs.readFile(inputLog, 'utf8'));

  it('prepares session closeout before reclamation and vetoes on a blocked consumer', async () => {
    const prepared = await runAdapter();
    expect(prepared.status).toBe(0);
    const beforeEvent = await receivedEvent();
    expect(beforeEvent).toMatchObject({
      protocol: 'session-recycle.v1', operationId: 'op-123',
      phase: 'before-reclaim', workspacePath: path.join(base, 'task-root')
    });

    const blocked = await runAdapter({}, [], { REPLY_EXIT: '1', REPLY_STATUS: 'blocked' });
    expect(blocked.status).toBe(1);
  });

  it('reports the after-reclaim outcome for success and failure, including exit 3 handoff', async () => {
    const succeeded = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_STATUS: 'closed' });
    expect(succeeded.status).toBe(0);
    expect(await receivedEvent()).toMatchObject({ phase: 'after-reclaim', outcome: 'succeeded', eventId: '11111111-1111-1111-1111-111111111111' });

    const failed = await runAdapter({ event: 'workspace.operation.failed', phase: 'failure' }, [], { REPLY_STATUS: 'closed' });
    expect(failed.status).toBe(0);
    expect(await receivedEvent()).toMatchObject({ phase: 'after-reclaim', outcome: 'failed' });

    const handedOff = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_EXIT: '3', REPLY_STATUS: 'closing' });
    expect(handedOff.status).toBe(0);
  });

  it('rejects consumer terminal statuses that do not match the phase and exit code', async () => {
    // exit 0 after reclamation must report "closed"; "blocked" cannot look like success.
    const blocked = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_STATUS: 'blocked' });
    expect(blocked.status).toBe(1);
    const unknown = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_STATUS: 'weird' });
    expect(unknown.status).toBe(1);
    // exit 3 is the durable handoff: only "closing" matches it, not "closed".
    const mismatchedHandoff = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_EXIT: '3', REPLY_STATUS: 'closed' });
    expect(mismatchedHandoff.status).toBe(1);
    // before reclamation only "prepared" on exit 0 counts.
    const earlyClose = await runAdapter({}, [], { REPLY_STATUS: 'closed' });
    expect(earlyClose.status).toBe(1);
  });

  it('refuses an exit 3 handoff at prepare and a reply for another operation', async () => {
    const prepareHandoff = await runAdapter({}, [], { REPLY_EXIT: '3' });
    expect(prepareHandoff.status).toBe(1);

    const foreignReply = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_OPERATION: 'other-op' });
    expect(foreignReply.status).toBe(1);
  });

  it('ignores failure events of non-destroy operations without calling the consumer', async () => {
    // The finish Hook also subscribes to workspace.operation.failed, which fires
    // for failed create/add-repo operations; those must not drive closeout.
    const result = await runAdapter({ operation: 'create', event: 'workspace.operation.failed', phase: 'failure' });
    expect(result.status).toBe(0);
    await expect(fs.access(inputLog)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('resolves the operation ID through the retry chain and tolerates a missing one on failure only', async () => {
    const retried = await runAdapter({ runId: 'retry-run' });
    expect(retried.status).toBe(0);
    expect(await receivedEvent()).toMatchObject({ operationId: 'op-123' });

    const failureWithoutOp = await runAdapter({
      event: 'workspace.operation.failed', phase: 'failure', runId: 'no-op-run'
    });
    expect(failureWithoutOp.status).toBe(0);
    const beforeWithoutOp = await runAdapter({ runId: 'no-op-run' });
    expect(beforeWithoutOp.status).toBe(1);
  });

  it('fails clearly without a declared consumer', async () => {
    await fs.writeFile(contextPath, JSON.stringify(hookContext({})));
    const result = run(process.execPath, [adapter, '--chora', choraStub], {
      allowFailure: true, env: { PATH: '/usr/bin:/bin', CHORA_HOOK_CONTEXT: contextPath }
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--consumer');
  });
});
