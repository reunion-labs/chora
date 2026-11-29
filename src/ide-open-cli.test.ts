import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { ValidateFunction } from 'ajv';
import { runCli } from './index.js';
import { writeManifest } from './manifest.js';
import { workspaceFileName } from './templates.js';

type ManifestInput = Parameters<typeof writeManifest>[1];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const examplesDir = path.join(repoRoot, 'examples', 'ide-open');

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

async function cli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const previousEnv = process.env;
  process.env = { PATH: previousEnv.PATH ?? '', LANG: previousEnv.LANG ?? 'C', ...env };
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  try {
    await runCli(['node', 'chora', ...args], {
      stdout: (s) => stdout.push(s),
      stderr: (s) => stderr.push(s),
      setExitCode: (n) => {
        exitCode = n;
      }
    });
    return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
  } finally {
    process.env = previousEnv;
  }
}

async function makeTask(root: string): Promise<{ taskDir: string; selector: string; workspaceFile: string }> {
  const selector = "task-demo 任务's aaaaaaaa";
  const taskDir = path.join(root, 'tasks', selector);
  const manifest: ManifestInput = {
    schema_version: 3,
    task: { id: 'aaaaaaaa', slug: 'demo', workspace_name: 'Demo Workspace', created_at: '2026-09-24T00:00:00.000Z' },
    defaults: { freshness_window_seconds: 300 },
    repos: {}
  };
  await writeManifest(taskDir, manifest);
  const workspaceFile = path.join(taskDir, workspaceFileName(manifest));
  await fs.writeFile(workspaceFile, `${JSON.stringify({ folders: [{ name: 'task-context', path: '.' }] })}\n`);
  return { taskDir, selector, workspaceFile };
}

// A controlled environment with no IDE IPC binding: the in-session branch must
// discover the channel itself (read-only real /proc scan) and report no-ipc-hook.
function noIpcEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { SSH_CONNECTION: '', SSH_CLIENT: '', SSH_TTY: '', ...extra };
}

let validator: ValidateFunction | null = null;

async function getValidator(): Promise<ValidateFunction> {
  if (validator) {
    return validator;
  }
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  for (const name of ['driver-request.schema.json', 'driver-response.schema.json', 'remote-open-data.schema.json']) {
    ajv.addSchema(JSON.parse(await fs.readFile(path.join(repoRoot, 'docs', 'json-schemas', name), 'utf8')));
  }
  const schema = JSON.parse(await fs.readFile(path.join(repoRoot, 'docs', 'json-schemas', 'open-result.schema.json'), 'utf8'));
  validator = ajv.compile(schema);
  return validator;
}

async function assertSchema(value: unknown, expectedValid = true): Promise<void> {
  const validate = await getValidator();
  expect(validate(value), JSON.stringify(validate.errors, null, 2)).toBe(expectedValid);
}

describe('chora open --ide CLI wiring', () => {
  it.each([
    ['--target', 'dev'],
    ['--app', 'client'],
    ['--agent', 'codex'],
    ['--terminal', 'kitty'],
    ['--mode', 'tab']
  ])('rejects --ide together with %s before any resolution', async (_flag, value) => {
    const result = await cli(['--json', 'open', 'demo', '--ide', 'cursor', _flag, value], noIpcEnv());
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      command: 'open',
      error: {
        code: 'VALIDATION_ERROR',
        message: 'IDE open rejects --target, --app, --agent, --terminal and --mode.'
      }
    });
  });

  it('rejects an unsupported IDE name with the supported list', async () => {
    const result = await cli(['--json', 'open', 'demo', '--ide', 'vscode'], noIpcEnv());
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      command: 'open',
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Unsupported IDE.',
        details: { ide: 'vscode', supported: ['cursor'] }
      }
    });
  });

  it('dry-runs the IDE branch end to end with no IPC hook and writes no command log', async () => {
    const root = await tempDir('agent-ide-cli-root-');
    const task = await makeTask(root);
    const result = await cli(
      ['--root', root, '--json', 'open', task.selector, '--ide', 'cursor', '--dry-run'],
      noIpcEnv()
    );
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope).toMatchObject({
      ok: true,
      command: 'open',
      data: {
        kind: 'ide',
        schemaVersion: 1,
        ide: 'cursor',
        status: 'planned',
        dryRun: true,
        opened: false,
        workspaceFile: await fs.realpath(task.workspaceFile),
        channel: { state: 'unavailable', reason: 'no-ipc-hook', ipcHook: null, matched: null },
        remoteCli: null,
        invocation: null
      }
    });
    // invalidInstalls is always emitted: an array of canonical install dir strings.
    expect(Array.isArray(envelope.data.channel.invalidInstalls)).toBe(true);
    expect(envelope.data.channel.invalidInstalls.every((item: unknown) => typeof item === 'string')).toBe(true);
    // Discovery stopped before any probe: the not-run evidence is carried strictly.
    expect(envelope.data.channel.versionProbe).toEqual({ ran: false, status: null, outputTail: '' });
    await assertSchema(envelope);
    await expect(fs.readdir(path.join(task.taskDir, 'context'))).resolves.not.toContain('runs');

    // Whitespace-only hooks are treated as absent.
    const blank = await cli(
      ['--root', root, '--json', 'open', task.selector, '--ide', 'cursor', '--dry-run'],
      noIpcEnv({ VSCODE_IPC_HOOK_CLI: '   ' })
    );
    expect(blank.exitCode).toBe(0);
    expect(JSON.parse(blank.stdout).data.channel).toMatchObject({ state: 'unavailable', reason: 'no-ipc-hook' });
  });

  it('fails a real IDE run before spawning anything when the channel is unavailable', async () => {
    const root = await tempDir('agent-ide-cli-root-');
    const task = await makeTask(root);
    const result = await cli(['--root', root, '--json', 'open', task.selector, '--ide', 'cursor'], noIpcEnv());
    expect(result.exitCode).toBe(1);
    const envelope = JSON.parse(result.stderr);
    expect(envelope).toMatchObject({
      ok: false,
      command: 'open',
      error: {
        code: 'VALIDATION_ERROR',
        message: 'No usable Cursor IDE channel is available in this session.',
        details: { diagnosis: 'ide-channel-unavailable', reason: 'no-ipc-hook', foundServers: expect.any(Array), invalidInstalls: expect.any(Array) }
      }
    });
    // The real-run error envelope carries the same versionProbe evidence alongside the server diagnostics.
    expect(envelope.error.details.versionProbe).toEqual({ ran: false, status: null, outputTail: '' });
    await expect(fs.readdir(path.join(task.taskDir, 'context'))).resolves.not.toContain('runs');
  });
});

describe('examples/ide-open validate against open-result.schema.json', () => {
  it.each(['planned-available.json', 'planned-unavailable.json', 'planned-identity-mismatch.json', 'accepted-unverified.json'])(
    'validates %s',
    async (name) => {
      const envelope = JSON.parse(await fs.readFile(path.join(examplesDir, name), 'utf8'));
      await assertSchema(envelope);
      expect(envelope.ok).toBe(true);
      // The shipped examples carry the required diagnostics array (empty by default).
      expect(envelope.data.channel.invalidInstalls).toEqual([]);
      expect(envelope.data.channel.versionProbe).toBeTruthy();
      if (name === 'planned-identity-mismatch.json') {
        expect(envelope.data.channel).toMatchObject({
          state: 'unavailable',
          reason: 'cli-identity-mismatch',
          versionProbe: { ran: true, status: 0, outputTail: `0.0.0\n${'b'.repeat(40)}\nx64` }
        });
        expect(envelope.data.remoteCli).toBeNull();
        expect(envelope.data.invocation).toBeNull();
      }
    }
  );

  it('rejects tampered example variants', async () => {
    const accepted = JSON.parse(await fs.readFile(path.join(examplesDir, 'accepted-unverified.json'), 'utf8'));
    accepted.data.opened = true;
    await assertSchema(accepted, false);
    const planned = JSON.parse(await fs.readFile(path.join(examplesDir, 'planned-unavailable.json'), 'utf8'));
    planned.data.channel.reason = 'made-up-reason';
    await assertSchema(planned, false);
  });
});

describe('open-result schema versionProbe rules', () => {
  function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  it('rejects a channel missing versionProbe or any evidence field, and a fabricated reason', async () => {
    const available = JSON.parse(await fs.readFile(path.join(examplesDir, 'planned-available.json'), 'utf8'));

    const missingProbe = clone(available);
    delete missingProbe.data.channel.versionProbe;
    await assertSchema(missingProbe, false);

    const missingRan = clone(available);
    delete missingRan.data.channel.versionProbe.ran;
    await assertSchema(missingRan, false);

    const missingStatus = clone(available);
    delete missingStatus.data.channel.versionProbe.status;
    await assertSchema(missingStatus, false);

    const missingTail = clone(available);
    delete missingTail.data.channel.versionProbe.outputTail;
    await assertSchema(missingTail, false);

    const fabricatedReason = clone(available);
    fabricatedReason.data.channel.reason = 'made-up-reason';
    await assertSchema(fabricatedReason, false);
  });

  it('does not cross-validate ran with status/outputTail: ran:false with a non-empty tail stays schema-valid', async () => {
    const available = JSON.parse(await fs.readFile(path.join(examplesDir, 'planned-available.json'), 'utf8'));
    const staleEvidence = clone(available);
    staleEvidence.data.channel.versionProbe = { ran: false, status: 126, outputTail: 'stale tail' };
    await assertSchema(staleEvidence, true);
  });

  it('rejects a remoteCli.versionProbe that breaks the shared $def evidence shape', async () => {
    const accepted = JSON.parse(await fs.readFile(path.join(examplesDir, 'accepted-unverified.json'), 'utf8'));
    delete accepted.data.remoteCli.versionProbe.outputTail;
    await assertSchema(accepted, false);
  });
});

describe('open-result schema three-branch regression', () => {
  it('accepts the ide, local and remote data variants from one oneOf schema', async () => {
    // ide branch: real CLI dry-run envelope.
    const root = await tempDir('agent-ide-cli-branch-');
    const task = await makeTask(root);
    const ideResult = await cli(
      ['--root', root, '--json', 'open', task.selector, '--ide', 'cursor', '--dry-run'],
      noIpcEnv()
    );
    const ideEnvelope = JSON.parse(ideResult.stdout);
    expect(ideEnvelope.data.kind).toBe('ide');
    await assertSchema(ideEnvelope);

    // local branch: custom terminal dry-run envelope through the real CLI.
    const configDir = await tempDir('agent-ide-cli-cfg-');
    const binDir = await tempDir('agent-ide-cli-bin-');
    const fakeClient = path.join(binDir, 'fake-client');
    await fs.writeFile(fakeClient, '#!/bin/sh\nexit 0\n');
    await fs.chmod(fakeClient, 0o755);
    await fs.writeFile(
      path.join(configDir, 'launch.yaml'),
      YAML.stringify({
        schema_version: 2,
        custom_terminals: { 'local-client': { executable: 'fake-client', window_args: ['{{cwd}}'] } }
      })
    );
    const localResult = await cli(
      ['--root', root, '--json', 'open', 'demo', '--dry-run', '--terminal', 'local-client'],
      noIpcEnv({
        CHORA_CONFIG_HOME: configDir,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`
      })
    );
    expect(localResult.exitCode).toBe(0);
    const localEnvelope = JSON.parse(localResult.stdout);
    expect(localEnvelope.data.kind).toBeUndefined();
    expect(localEnvelope.data.launchMode).toBe('terminal-only');
    await assertSchema(localEnvelope);

    // remote branch: minimal planned payload exercising the remote-open-data $ref chain.
    const remoteEnvelope = {
      ok: true,
      command: 'open',
      data: {
        kind: 'remote',
        schemaVersion: 1,
        taskRoot: '/remote/agent/tasks/task-1',
        task: { id: 't1', slug: 'task-1', displayName: 'Task 1', remoteTaskRoot: '/remote/agent/tasks/task-1' },
        target: { id: 'dev', sshHost: 'dev-main', agentRoot: '/remote/agent' },
        app: { id: 'client', kind: 'argv-v1', executablePath: '/bin/remote-client' },
        configPath: '/home/alice/.config/chora/launch.yaml',
        dryRun: true,
        opened: false,
        pid: null,
        protocolVersion: 1,
        requestId: 'req-0001',
        status: 'planned',
        binding: {
          workspaceHandle: 'workspace:fake',
          targetId: 'dev',
          sshHost: 'dev-main',
          taskId: 't1',
          remoteTaskRoot: '/remote/agent/tasks/task-1'
        },
        matchedWorkspaceCount: 1,
        capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' },
        steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }],
        evidence: [],
        reason: null,
        warnings: [],
        discovery: { command: ['ssh', '-o', 'BatchMode=yes', 'dev-main'] },
        invocation: { executable: '/bin/remote-client', args: ['--root', '/remote/agent/tasks/task-1'], cwd: null }
      }
    };
    await assertSchema(remoteEnvelope);
  });

  it('rejects unknown shapes against every branch', async () => {
    await assertSchema({ ok: true, command: 'open', data: { kind: 'ide' } }, false);
    const root = await tempDir('agent-ide-cli-bad-');
    const task = await makeTask(root);
    const result = await cli(
      ['--root', root, '--json', 'open', task.selector, '--ide', 'cursor', '--dry-run'],
      noIpcEnv()
    );
    const envelope = JSON.parse(result.stdout);
    envelope.data.unexpectedField = 1;
    await assertSchema(envelope, false);
  });
});
