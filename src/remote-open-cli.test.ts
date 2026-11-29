import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { runCli } from './index.js';
import { writeManifest } from './manifest.js';
import { quotePosix } from './remote-task.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function assertSchema(schemaName: string, value: unknown, accepted = true) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  for (const name of ['driver-request.schema.json', 'driver-response.schema.json', 'remote-open-data.schema.json']) {
    ajv.addSchema(JSON.parse(await fs.readFile(path.join(repoRoot, 'docs', 'json-schemas', name), 'utf8')));
  }
  const schema = JSON.parse(await fs.readFile(path.join(repoRoot, 'docs', 'json-schemas', schemaName), 'utf8'));
  const validate = ajv.getSchema(schemaName) ?? ajv.compile(schema);
  expect(validate(value), JSON.stringify(validate.errors)).toBe(accepted);
}

async function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const previousEnv = process.env;
  process.env = { ...previousEnv, ...env };
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  try {
    await runCli(['node', 'chora', '--json', ...args], {
      stdout: (s) => stdout.push(s), stderr: (s) => stderr.push(s), setExitCode: (n) => { exitCode = n; }
    });
    return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
  } finally { process.env = previousEnv; }
}

async function writeExecutable(filename: string, script: string) {
  await fs.writeFile(filename, script);
  await fs.chmod(filename, 0o755);
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remote-cli-'));
  const remoteRoot = path.join(root, "remote 任务's agent");
  const taskRoot = path.join(remoteRoot, 'tasks', "task-任务's demo-deadbeef");
  await writeManifest(taskRoot, {
    schema_version: 3, task: { id: 'deadbeef', slug: 'demo', workspace_name: '任务的工作区', created_at: '2026-09-12T00:00:00.000Z' },
    defaults: { freshness_window_seconds: 300 }, repos: {}
  });
  const configDir = path.join(root, 'config');
  const binDir = path.join(root, 'bin');
  await fs.mkdir(configDir);
  await fs.mkdir(binDir);
  const sshTrace = path.join(root, 'ssh-trace.jsonl');
  const driverTrace = path.join(root, 'driver-trace.jsonl');
  const appTrace = path.join(root, 'app-trace.json');
  const remoteExecutable = path.join(binDir, 'remote-chora');
  await writeExecutable(remoteExecutable, `#!/bin/sh\nexec ${quotePosix(path.join(repoRoot, 'node_modules', '.bin', 'tsx'))} ${quotePosix(path.join(repoRoot, 'src', 'index.ts'))} "$@"\n`);
  await writeExecutable(path.join(binDir, 'ssh'), `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(sshTrace)}, JSON.stringify(args) + '\\n');
const result = spawnSync('sh', ['-c', args.at(-1)], { encoding: 'utf8', input: '' });
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
process.exit(result.status === null ? 1 : result.status);
`);
  await writeExecutable(path.join(binDir, 'remote-client'), `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(appTrace)}, JSON.stringify(process.argv.slice(2)));\n`);
  await writeExecutable(path.join(binDir, 'remote-driver'), `#!/usr/bin/env node
const fs = require('node:fs');
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(${JSON.stringify(driverTrace)}, JSON.stringify({ request, argv: process.argv.slice(2) }) + '\\n');
const status = request.dryRun ? 'planned' : (request.app.driverOptions.status || 'accepted-unverified');
const performedLaunch = !request.dryRun && !request.app.driverOptions.noLaunch;
process.stdout.write(JSON.stringify({
  protocolVersion: 1, requestId: request.requestId, status,
  binding: { workspaceHandle: 'workspace:fake', targetId: request.target.id, sshHost: request.target.sshHost, taskId: request.task.id, remoteTaskRoot: request.task.remoteTaskRoot },
  matchedWorkspaceCount: 1, capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' },
  steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }, { id: 'open', kind: 'launch', ran: performedLaunch, status: performedLaunch ? 0 : null }],
  evidence: status === 'verified' ? [{ capability: 'firstOpen', source: 'app-readback', sshHost: request.target.sshHost, remoteTaskRoot: request.task.remoteTaskRoot }] : [],
  reason: ['unsupported', 'needs-user-action'].includes(status) ? 'needs-user-registration' : null, warnings: []
}));
`);
  const config = {
    schema_version: 2,
    custom_terminals: { 'local-client': { executable: 'remote-client', window_args: ['{{cwd}}'] } },
    remote_targets: { dev: { ssh_host: 'dev-main', task_root: remoteRoot, executable: remoteExecutable } },
    remote_apps: {
      client: { kind: 'argv-v1', executable: 'remote-client', platforms: ['linux'], open_args: ['--host', '{{sshHost}}', '--root', '{{remoteTaskRoot}}'] },
      driver: { kind: 'exec-json-v1', executable: 'remote-driver', platforms: ['linux'], args: ['--fixture'], driver_options: { status: 'verified', marker: "任务's {{remoteTaskRoot}}" } }
    }
  };
  const configPath = path.join(configDir, 'launch.yaml');
  await fs.writeFile(configPath, YAML.stringify(config));
  const env = { CHORA_CONFIG_HOME: configDir, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`, SSH_CONNECTION: '', SSH_CLIENT: '', SSH_TTY: '' };
  return { root, remoteRoot, taskRoot, configPath, config, env, sshTrace, driverTrace, appTrace };
}

describe('remote open CLI with isolated SSH and App executables', () => {
  it.each(['client', 'driver'])('rejects unsafe CLI IDs and config keys without invoking SSH or %s', async (app) => {
    const f = await fixture();
    for (const field of ['--target', '--app']) {
      for (const value of ['   ', 'bad\nvalue', 'bad\u0000value', '\ud800']) {
        const selected = field === '--target' ? ['--target', value, '--app', app] : ['--target', 'dev', '--app', value];
        const result = await cli(['open', 'demo', ...selected], f.env);
        expect(result.exitCode).toBe(1);
        expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Invalid remote target or App ID.' } });
      }
    }
    for (const key of ['', 'bad\nkey', '\u0000']) {
      for (const field of ['remote_targets', 'remote_apps'] as const) {
        const extraValue = field === 'remote_targets' ? f.config.remote_targets.dev : f.config.remote_apps[app as 'client' | 'driver'];
        await fs.writeFile(f.configPath, YAML.stringify({ ...f.config, [field]: { ...f.config[field], [key]: extraValue } }));
        const result = await cli(['open', 'demo', '--target', 'dev', '--app', app], f.env);
        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: 'CONFIG_ERROR' } });
      }
    }
    for (const trace of [f.sshTrace, f.driverTrace, f.appTrace]) await expect(fs.stat(trace)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['--target', 'dev'], ['--app', 'client'],
    ['--target', 'dev', '--app', 'client', '--agent', 'codex'],
    ['--target', 'dev', '--app', 'client', '--terminal', 'kitty'],
    ['--target', 'dev', '--app', 'client', '--mode', 'tab'],
    ['--target', '', '--app', 'client'], ['--target', 'dev', '--app', '']
  ].map((flags) => ({ flags })))('rejects incomplete or conflicting explicit selectors %# before configuration or SSH', async ({ flags }) => {
    const result = await cli(['open', 'demo', ...flags]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, command: 'open', error: { code: 'VALIDATION_ERROR', message: 'Remote open requires both --target and --app and rejects --agent, --terminal and --mode.' } });
  });

  it('runs real locate over fake SSH and launches argv without shell interpolation or remote workspace writes', async () => {
    const f = await fixture();
    const before = (await fs.readdir(f.remoteRoot, { recursive: true })).sort();
    const configBefore = await fs.readFile(f.configPath, 'utf8');
    const plan = await cli(['--root', '/unused-local-agent-root', 'open', 'demo', '--target', 'dev', '--app', 'client', '--dry-run'], f.env);
    expect(plan.exitCode).toBe(0);
    await assertSchema('open-result.schema.json', JSON.parse(plan.stdout));
    for (const status of ['needs-user-action', 'unsupported']) {
      const invalidSuccess = JSON.parse(plan.stdout);
      invalidSuccess.data.status = status;
      invalidSuccess.data.reason = 'user-action-required';
      await assertSchema('open-result.schema.json', invalidSuccess, false);
    }
    expect(JSON.parse(plan.stdout)).toMatchObject({ ok: true, command: 'open', data: { kind: 'remote', status: 'planned', taskRoot: await fs.realpath(f.taskRoot), opened: false, invocation: { args: ['--host', 'dev-main', '--root', await fs.realpath(f.taskRoot)] } } });
    await expect(fs.stat(f.appTrace)).rejects.toMatchObject({ code: 'ENOENT' });
    const opened = await cli(['open', 'demo', '--target', 'dev', '--app', 'client'], f.env);
    expect(opened.exitCode).toBe(0);
    await assertSchema('open-result.schema.json', JSON.parse(opened.stdout));
    expect(JSON.parse(opened.stdout).data).toMatchObject({ status: 'accepted-unverified', opened: false, pid: expect.any(Number), capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' } });
    for (const steps of [[], [{ id: 'inspect', kind: 'read', ran: true, status: 0 }], [{ id: 'open', kind: 'launch', ran: false, status: null }]]) {
      const invalidAcceptance = JSON.parse(opened.stdout);
      invalidAcceptance.data.steps = steps;
      await assertSchema('driver-response.schema.json', invalidAcceptance.data, false);
      await assertSchema('open-result.schema.json', invalidAcceptance, false);
    }
    for (const fields of [['app', 'id'], ['target', 'id'], ['binding', 'targetId'], ['binding', 'taskId']]) {
      for (const value of ['', '   ', 'bad\nvalue']) {
        const invalidIdentity = JSON.parse(opened.stdout);
        invalidIdentity.data[fields[0]][fields[1]] = value;
        await assertSchema('open-result.schema.json', invalidIdentity, false);
      }
    }
    await expect.poll(async () => JSON.parse(await fs.readFile(f.appTrace, 'utf8')), { timeout: 5000 }).toEqual(['--host', 'dev-main', '--root', await fs.realpath(f.taskRoot)]);
    const trace = (await fs.readFile(f.sshTrace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[]);
    expect(trace).toHaveLength(2);
    expect(trace.every((args) => args.at(-1)?.includes("'locate' '--' 'demo'"))).toBe(true);
    const localPlan = await cli(['--root', f.remoteRoot, 'open', 'demo', '--terminal', 'local-client', '--dry-run'], f.env);
    expect(localPlan.exitCode).toBe(0);
    await assertSchema('open-result.schema.json', JSON.parse(localPlan.stdout));
    expect(JSON.parse(localPlan.stdout).data).toMatchObject({ launchMode: 'terminal-only', taskRoot: f.taskRoot, launched: false });
    expect((await fs.readdir(f.remoteRoot, { recursive: true })).sort()).toEqual(before);
    expect(await fs.readFile(f.configPath, 'utf8')).toBe(configBefore);
  });

  it('round-trips exec-json stdin and maps verified, needs-action, unsupported and missing-task outcomes', async () => {
    const f = await fixture();
    const before = (await fs.readdir(f.remoteRoot, { recursive: true })).sort();
    const plan = await cli(['open', 'demo', '--target', 'dev', '--app', 'driver', '--dry-run'], f.env);
    expect(plan.exitCode).toBe(0);
    await assertSchema('open-result.schema.json', JSON.parse(plan.stdout));
    expect(JSON.parse(plan.stdout).data).toMatchObject({ status: 'planned', opened: false });
    const opened = await cli(['open', 'demo', '--target', 'dev', '--app', 'driver'], f.env);
    expect(opened.exitCode).toBe(0);
    await assertSchema('open-result.schema.json', JSON.parse(opened.stdout));
    expect(JSON.parse(opened.stdout).data).toMatchObject({ status: 'verified', opened: true, taskRoot: await fs.realpath(f.taskRoot), capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' } });
    const requests = (await fs.readFile(f.driverTrace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ argv: ['--fixture'], request: { dryRun: true, operation: 'open-workspace', app: { id: 'driver', driverOptions: f.config.remote_apps.driver.driver_options }, task: { remoteTaskRoot: await fs.realpath(f.taskRoot) } } });
    expect(requests[0].request.requestId).not.toBe(requests[1].request.requestId);
    for (const entry of requests) await assertSchema('driver-request.schema.json', entry.request);
    for (const [status, code, exitCode] of [['needs-user-action', 'REMOTE_NEEDS_USER_ACTION', 2], ['unsupported', 'REMOTE_UNSUPPORTED', 1]] as const) {
      f.config.remote_apps.driver.driver_options.status = status;
      await fs.writeFile(f.configPath, YAML.stringify(f.config));
      const result = await cli(['open', 'demo', '--target', 'dev', '--app', 'driver'], f.env);
      expect(result.exitCode).toBe(exitCode);
      const errorEnvelope = JSON.parse(result.stderr);
      await assertSchema('remote-open-data.schema.json', errorEnvelope.error.details.result);
      await assertSchema('remote-open-error.schema.json', errorEnvelope);
      expect(errorEnvelope).toMatchObject({ ok: false, error: { code, details: { result: { status, opened: false } } } });
      const mismatched = structuredClone(errorEnvelope);
      mismatched.error.details.result.status = status === 'needs-user-action' ? 'unsupported' : 'needs-user-action';
      await assertSchema('remote-open-error.schema.json', mismatched, false);
      for (const impossibleStatus of ['planned', 'accepted-unverified', 'verified']) {
        const invalidError = structuredClone(errorEnvelope);
        invalidError.error.details.result.status = impossibleStatus;
        await assertSchema('remote-open-error.schema.json', invalidError, false);
      }
    }
    const missing = await cli(['open', 'missing', '--target', 'dev', '--app', 'driver'], f.env);
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stderr)).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR', details: { remoteCode: 'CONFIG_ERROR' } } });
    expect((await fs.readdir(f.remoteRoot, { recursive: true })).sort()).toEqual(before);
  });

  it('rejects a driver accepting an unperformed launch but permits verified read-only workspace reuse', async () => {
    const f = await fixture();
    for (const status of ['accepted-unverified', 'verified']) {
      const config = { ...f.config, remote_apps: { ...f.config.remote_apps, driver: { ...f.config.remote_apps.driver, driver_options: { status, noLaunch: true } } } };
      await fs.writeFile(f.configPath, YAML.stringify(config));
      const result = await cli(['open', 'demo', '--target', 'dev', '--app', 'driver'], f.env);
      if (status === 'accepted-unverified') {
        expect(result.exitCode).toBe(1);
        expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Accepted remote open requires a successful performed launch step.' } });
      } else {
        expect(result.exitCode).toBe(0);
        const envelope = JSON.parse(result.stdout);
        expect(envelope.data).toMatchObject({ status: 'verified', opened: true, steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }, { id: 'open', kind: 'launch', ran: false, status: null }] });
        await assertSchema('open-result.schema.json', envelope);
      }
    }
  });
});
