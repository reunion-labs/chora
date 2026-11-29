import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { describe, expect, it } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import { openRemoteTask, renderRemoteArgs, type RemoteOpenOptions } from './remote-open.js';
import type { RemoteDriverRequest, RemoteDriverResponse } from './remote-protocol.js';
import { REMOTE_OUTPUT_LIMIT, type RemoteLocation, type RemoteRunner } from './remote-task.js';
import type { ExecutableProbe } from './terminals.js';
import type { RunOptions, RunResult } from './shell.js';
import { run } from './shell.js';

const remoteTaskRoot = "/canonical/Task Spaces/任务 demo's-deadbeef";
const location: RemoteLocation = { schemaVersion: 1, selector: 'demo', platform: 'linux', agentRoot: '/canonical', tasksRoot: '/canonical/tasks', taskRoot: '/canonical/tasks/task-demo-deadbeef', taskName: 'task-demo-deadbeef', task: { id: 'deadbeef', slug: 'demo', workspaceName: '任务' } };
const argvApp = { kind: 'argv-v1', executable: 'remote-client', platforms: ['linux'], open_args: ['--host', '{{sshHost}}', '{{remoteTaskRoot}}', '{{displayName}}'] };
const driverApp = { kind: 'exec-json-v1', executable: 'remote-driver', platforms: ['linux'] };
const target = { ssh_host: 'dev-main', task_root: '/configured/agent-alias' };

function probe(present = ['ssh', 'remote-client', 'remote-driver'], platform: NodeJS.Platform = 'linux'): ExecutableProbe {
  return { platform, pathEnv: '/usr/bin', pathext: '.EXE', isExecutableFile: (file) => present.some((name) => file === `/usr/bin/${name}`), appBundleExists: () => false };
}

function driverResponse(request: RemoteDriverRequest): RemoteDriverResponse {
  return {
    protocolVersion: 1, requestId: request.requestId, status: request.dryRun ? 'planned' : 'accepted-unverified',
    binding: { workspaceHandle: 'workspace:fixture', targetId: request.target.id, sshHost: request.target.sshHost, taskId: request.task.id, remoteTaskRoot: request.task.remoteTaskRoot },
    matchedWorkspaceCount: 1, capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' },
    steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }, { id: 'open', kind: 'launch', ran: !request.dryRun, status: request.dryRun ? null : 0 }],
    evidence: [], reason: null, warnings: []
  };
}

async function fixture(config: unknown = { schema_version: 2, remote_targets: { dev: target }, remote_apps: { client: argvApp, driver: driverApp } }) {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remote-open-'));
  const configPath = path.join(configDir, 'launch.yaml');
  const rawConfig = YAML.stringify(config);
  await fs.writeFile(configPath, rawConfig);
  const calls: Array<{ executable: string; args: string[]; options: RunOptions }> = [];
  const runner: RemoteRunner = (executable, args, options) => {
    calls.push({ executable, args, options });
    const data = executable.endsWith('/ssh') ? { ok: true, command: 'locate', data: location } : driverResponse(JSON.parse(options.input!) as RemoteDriverRequest);
    return { status: 0, stderr: '', stdout: JSON.stringify(data) };
  };
  const options: RemoteOpenOptions = { target: 'dev', app: 'client', userConfigEnv: { platform: 'linux', homedir: '/home/test', env: { CHORA_CONFIG_HOME: configDir } }, probe: probe(), runner };
  return { configDir, configPath, rawConfig, calls, runner, options };
}

describe('remote App argument templates', () => {
  const values = { sshHost: 'dev-main', targetId: 'dev', taskId: 'deadbeef', taskSlug: 'demo', displayName: '任务 {{sshHost}}', remoteTaskRoot, sshHostUriComponent: 'dev-main', remoteTaskRootUriPath: remoteTaskRoot.split('/').map(encodeURIComponent).join('/') };
  it('uses only scalar argv replacement and does not recursively interpret substituted values', () => {
    expect(renderRemoteArgs(['', '{{sshHost}}', '{{targetId}}', '{{taskId}}', '{{taskSlug}}', '{{displayName}}', '{{remoteTaskRoot}}', 'remote://{{sshHostUriComponent}}{{remoteTaskRootUriPath}}', 'literal $() `x`'], values)).toEqual([
      '', 'dev-main', 'dev', 'deadbeef', 'demo', '任务 {{sshHost}}', remoteTaskRoot, `remote://dev-main${values.remoteTaskRootUriPath}`, 'literal $() `x`'
    ]);
  });
  it.each(['{{command}}', '{{cwd}}', '{{vscodeRemoteUri}}', '{{unknown}}', '{{}}'])('rejects undocumented placeholder %s', (template) => {
    expect(() => renderRemoteArgs([template], values)).toThrowError('Unknown remote App placeholder.');
  });
  it.each(['{{sshHost', 'sshHost}}', '{{{sshHost}}}', '{{{{sshHost}}'])('rejects malformed placeholder %s', (template) => {
    expect(() => renderRemoteArgs([template], values)).toThrowError('Malformed remote App placeholder.');
  });
  it('rejects unsafe substituted text', () => {
    expect(() => renderRemoteArgs(['{{displayName}}'], { ...values, displayName: '\ud800' })).toThrowError('Remote App argument contains invalid text.');
    expect(() => renderRemoteArgs(['bad\nvalue'], values)).toThrowError('Remote App argument contains invalid text.');
  });
});

describe('remote open orchestration', () => {
  it.each(['client', 'driver'])('validates selected IDs before any transport or %s launch', async (app) => {
    const { options, calls } = await fixture();
    let spawns = 0;
    for (const field of ['target', 'app']) {
      for (const value of ['', '   ', 'bad\nvalue', 'bad\u0000value', 'bad\u007fvalue', '\ud800', 'x'.repeat(4097)]) {
        await expect(openRemoteTask('demo', { ...options, app, [field]: value, spawnDetached: async () => { spawns++; return { pid: 1 }; } })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      }
    }
    expect(calls).toEqual([]);
    expect(spawns).toBe(0);
  });

  it.each(['argv-v1', 'exec-json-v1'])('preserves valid Unicode and space-containing config IDs for %s', async (kind) => {
    const targetId = ' 开发机 target ';
    const appId = ' 我的 App ';
    const app = kind === 'argv-v1' ? argvApp : driverApp;
    const { options } = await fixture({ schema_version: 2, remote_targets: { [targetId]: target }, remote_apps: { [appId]: app } });
    const result = await openRemoteTask('demo', { ...options, target: targetId, app: appId, dryRun: true });
    expect(result).toMatchObject({ status: 'planned', target: { id: targetId }, app: { id: appId }, binding: { targetId } });
  });

  it.each(['argv-v1', 'exec-json-v1'])('rejects unsafe unselected map keys before SSH for %s', async (kind) => {
    const app = kind === 'argv-v1' ? argvApp : driverApp;
    for (const key of ['', 'bad\nkey', '\u0000']) {
      const { options, calls } = await fixture({ schema_version: 2, remote_targets: { dev: target }, remote_apps: { client: app, [key]: app } });
      let spawns = 0;
      await expect(openRemoteTask('demo', { ...options, spawnDetached: async () => { spawns++; return { pid: 1 }; } })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
      expect(calls).toEqual([]);
      expect(spawns).toBe(0);
    }
  });

  it.each(['client', 'driver'])('validates the whole discovered request before invoking %s', async (app) => {
    const { options } = await fixture();
    const calls: string[] = [];
    let spawns = 0;
    // locate's legacy task identity shape permits nonempty whitespace; the
    // outgoing request requires a nonblank task ID before either App path.
    const invalidIdentity = { ...location, task: { ...location.task, id: '   ' } };
    const runner: RemoteRunner = (executable) => {
      calls.push(executable);
      return { status: 0, stdout: JSON.stringify({ ok: true, command: 'locate', data: invalidIdentity }), stderr: '' };
    };
    await expect(openRemoteTask('demo', { ...options, app, runner, spawnDetached: async () => { spawns++; return { pid: 1 }; } })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Remote App request is invalid.' });
    expect(calls).toEqual(['/usr/bin/ssh']);
    expect(spawns).toBe(0);
  });

  it('plans argv without spawning and does not alter config or task files', async () => {
    const { options, configDir, configPath, rawConfig, calls } = await fixture();
    let spawned = false;
    const result = await openRemoteTask(' demo ', { ...options, dryRun: true, spawnDetached: async () => { spawned = true; return { pid: 1 }; } });
    expect(result).toMatchObject({ kind: 'remote', schemaVersion: 1, status: 'planned', dryRun: true, opened: false, pid: null, taskRoot: location.taskRoot, target: { id: 'dev', sshHost: 'dev-main', agentRoot: '/canonical' }, app: { id: 'client', kind: 'argv-v1' }, invocation: { executable: '/usr/bin/remote-client', args: ['--host', 'dev-main', location.taskRoot, '任务'], cwd: null } });
    expect(result.capabilities).toEqual({ nativeNewTerminal: 'unverified', reconnect: 'unverified' });
    expect(result.steps).toEqual([{ id: 'open-app', kind: 'launch', ran: false, status: null }]);
    expect(spawned).toBe(false);
    expect(calls).toHaveLength(1);
    expect(await fs.readFile(configPath, 'utf8')).toBe(rawConfig);
    expect(await fs.readdir(configDir)).toEqual(['launch.yaml']);
  });

  it('launches argv in the local process without adopting the remote cwd or claiming GUI verification', async () => {
    const { options } = await fixture();
    const spawns: unknown[] = [];
    const result = await openRemoteTask('demo', { ...options, spawnDetached: async (...args) => { spawns.push(args); return { pid: 123 }; } });
    expect(spawns).toEqual([['/usr/bin/remote-client', ['--host', 'dev-main', location.taskRoot, '任务'], null]]);
    expect(result).toMatchObject({ status: 'accepted-unverified', opened: false, pid: 123, matchedWorkspaceCount: 0 });
    expect(result.evidence).toEqual([]);
  });

  it('derives product-neutral URI values, preserves path characters, and falls back to task slug for display', async () => {
    const { options } = await fixture({ schema_version: 2, remote_targets: { dev: target }, remote_apps: { client: { ...argvApp, open_args: ['uri://{{sshHostUriComponent}}{{remoteTaskRootUriPath}}', '{{taskId}}', '{{taskSlug}}', '{{displayName}}'] } } });
    const taskName = "任务 demo's-deadbeef";
    const changed = { ...location, agentRoot: '/canonical/Task Spaces', tasksRoot: '/canonical/Task Spaces/tasks', taskRoot: `/canonical/Task Spaces/tasks/${taskName}`, taskName, task: { ...location.task, workspaceName: null } };
    const result = await openRemoteTask('demo', { ...options, dryRun: true, runner: () => ({ status: 0, stderr: '', stdout: JSON.stringify({ ok: true, command: 'locate', data: changed }) }) });
    expect(result.invocation.args).toEqual([`uri://dev-main${changed.taskRoot.split('/').map(encodeURIComponent).join('/')}`, 'deadbeef', 'demo', 'demo']);
    expect(result.task.remoteTaskRoot).toBe(changed.taskRoot);
  });

  it('translates detached spawn failure without leaking process diagnostics', async () => {
    const { options } = await fixture();
    await expect(openRemoteTask('demo', { ...options, spawnDetached: async () => { throw new Error('private diagnostic'); } })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Remote App process could not be started.' });
  });

  it.each(['', '   ', '/task/path', '../task', 'host:task', 'ssh://host/path', 'C:\\task', 'task\nother', '\ud800'])('rejects selector %s before discovery', async (selector) => {
    const { options, calls } = await fixture();
    await expect(openRemoteTask(selector, options)).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Invalid remote task selector.' });
    expect(calls).toEqual([]);
  });

  it.each(['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'])('allows read-only SSH-session planning but refuses graphical opening with %s', async (key) => {
    const { options } = await fixture();
    const remoteEnv = { ...options.userConfigEnv, env: { ...options.userConfigEnv!.env, [key]: 'remote-session' } };
    await expect(openRemoteTask('demo', { ...options, userConfigEnv: remoteEnv })).rejects.toMatchObject({ message: 'Run remote open on the local graphical client.' });
    expect((await openRemoteTask('demo', { ...options, userConfigEnv: remoteEnv, dryRun: true })).status).toBe('planned');
  });

  it.each([
    [{ schema_version: 1 }, 'dev', 'client', 'Unknown remote target.', [], []],
    [{ schema_version: 2 }, 'dev', 'client', 'Unknown remote target.', [], []],
    [{ schema_version: 2, remote_targets: {} }, 'dev', 'client', 'Unknown remote target.', [], []],
    [{ schema_version: 2, remote_targets: { dev: target, other: target } }, 'toString', 'client', 'Unknown remote target.', ['dev', 'other'], []],
    [{ schema_version: 2, remote_targets: { dev: target } }, 'dev', 'client', 'Unknown remote App.', [], []],
    [{ schema_version: 2, remote_targets: { dev: target }, remote_apps: { client: argvApp } }, 'dev', 'toString', 'Unknown remote App.', [], ['client']]
  ])('requires explicitly configured target/App with configured ids and config path in details %#', async (config, targetId, app, message, expectedTargets, expectedApps) => {
    const { options, calls, configPath } = await fixture(config);
    await expect(openRemoteTask('demo', { ...options, target: targetId as string, app: app as string })).rejects.toMatchObject({
      code: 'CONFIG_ERROR', message,
      details: expect.objectContaining(message === 'Unknown remote target.'
        ? { configPath, configuredTargets: expectedTargets }
        : { configPath, configuredApps: expectedApps })
    });
    expect(calls).toEqual([]);
  });

  it('guides adding a missing target through a ~/.ssh/config Host block in the hint', async () => {
    const { options } = await fixture({ schema_version: 2, remote_targets: { dev: target }, remote_apps: { client: argvApp } });
    await expect(openRemoteTask('demo', { ...options, target: 'bj', app: 'client' })).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      hint: expect.stringMatching(/~\/\.ssh\/config[\s\S]*ssh_host[\s\S]*task_root/),
      details: { target: 'bj', configuredTargets: ['dev'] }
    });
  });

  it('names the product-named key in the hint of an identity that has one', async () => {
    setDistribution({ identity: { name: 'old-tool', displayName: 'Old Tool', packageName: 'old-tool', legacyNames: [], remoteKeyPrefix: 'old_tool' } });
    try {
      const { options, configDir } = await fixture({ schema_version: 2, remote_targets: { dev: { ssh_host: 'dev-main', old_tool_root: '/configured/agent-alias' } }, remote_apps: { client: argvApp } });
      const userConfigEnv = { platform: 'linux' as const, homedir: '/home/test', env: { OLD_TOOL_CONFIG_HOME: configDir } };
      await expect(openRemoteTask('demo', { ...options, userConfigEnv, target: 'bj', app: 'client' })).rejects.toMatchObject({ hint: expect.stringContaining('ssh_host and old_tool_root.') });
    } finally {
      resetDistribution();
    }
  });

  it('rejects unsupported client platform, missing executables, and bad unselected templates before SSH', async () => {
    const { options, calls } = await fixture();
    await expect(openRemoteTask('demo', { ...options, dryRun: true, probe: probe(undefined, 'darwin') })).rejects.toMatchObject({ message: 'Remote App does not support this client platform.' });
    for (const [present, expected] of [
      [[], { sshFound: false, appFound: false }],
      [['ssh'], { sshFound: true, appFound: false }],
      [['remote-client'], { sshFound: false, appFound: true }]
    ] as const) {
      await expect(openRemoteTask('demo', { ...options, dryRun: true, probe: probe([...present]) })).rejects.toMatchObject({
        code: 'CONFIG_ERROR', message: 'SSH or remote App executable is unavailable.',
        details: { appId: 'client', appExecutable: 'remote-client', ...expected }
      });
    }
    expect(calls).toEqual([]);
    const bad = await fixture({ schema_version: 2, remote_targets: { dev: target }, remote_apps: { client: argvApp, other: { ...argvApp, open_args: ['{{command}}'] } } });
    await expect(openRemoteTask('demo', { ...bad.options, dryRun: true })).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Unknown remote App placeholder.' });
    expect(bad.calls).toEqual([]);
  });

  it('sends validated driver options unchanged in a single stdin request with literal startup argv', async () => {
    const driverOptions = { nested: { value: '{{remoteTaskRoot}}', list: [true, 2, null] } };
    const { options, calls } = await fixture({ schema_version: 2, remote_targets: { dev: target }, remote_apps: { driver: { ...driverApp, args: ['--fixture', '/tmp/driver fixture'], driver_options: driverOptions } } });
    const result = await openRemoteTask('demo', { ...options, app: 'driver', dryRun: true });
    const driverCall = calls[1];
    const request = JSON.parse(driverCall.options.input!) as RemoteDriverRequest;
    expect(request).toEqual({ protocolVersion: 1, requestId: expect.any(String), operation: 'open-workspace', dryRun: true, app: { id: 'driver', driverOptions }, target: { id: 'dev', sshHost: 'dev-main' }, task: { id: 'deadbeef', slug: 'demo', displayName: '任务', remoteTaskRoot: location.taskRoot }, requiredBinding: { host: 'same', cwd: 'task-root', nativeNewTerminal: true } });
    expect(driverCall.args).toEqual(['--fixture', '/tmp/driver fixture']);
    expect(driverCall.options).toMatchObject({ allowFailure: true, timeoutMs: 60000, maxBufferBytes: REMOTE_OUTPUT_LIMIT });
    expect(result).toMatchObject({ status: 'planned', opened: false, pid: null, invocation: { args: ['--fixture', '/tmp/driver fixture'] } });
  });

  it('defaults driver startup args and options without inferring a completed open from exit zero', async () => {
    const { options, calls } = await fixture();
    const result = await openRemoteTask('demo', { ...options, app: 'driver' });
    expect(calls[1].args).toEqual([]);
    expect(JSON.parse(calls[1].options.input!).app.driverOptions).toEqual({});
    expect(result).toMatchObject({ status: 'accepted-unverified', opened: false });
  });

  it.each([
    [],
    [{ id: 'inspect', kind: 'read', ran: true, status: 0 }],
    [{ id: 'open', kind: 'launch', ran: false, status: null }]
  ].map((steps) => ({ steps })))('rejects a zero-exit driver that accepts opening without performing a launch %#', async ({ steps }) => {
    const { options, runner } = await fixture();
    const noOpen: RemoteRunner = (executable, args, runOptions) => {
      if (executable.endsWith('/ssh')) return runner(executable, args, runOptions);
      const result = driverResponse(JSON.parse(runOptions.input!) as RemoteDriverRequest);
      return { status: 0, stderr: '', stdout: JSON.stringify({ ...result, steps }) };
    };
    await expect(openRemoteTask('demo', { ...options, app: 'driver', runner: noOpen })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it.each(['stdout', 'stderr'])('classifies real nonzero driver %s ENOBUFS before generic driver failure', async (channel) => {
    const { options, runner } = await fixture();
    let overflowResult: RunResult | undefined;
    const overflowDriver: RemoteRunner = (executable, args, runOptions) => {
      if (executable.endsWith('/ssh')) return runner(executable, args, runOptions);
      overflowResult = run(process.execPath, ['-e', `require('node:fs').writeSync(${channel === 'stdout' ? 1 : 2},Buffer.alloc(${REMOTE_OUTPUT_LIMIT * 2},'x'));process.exit(7)`], runOptions);
      return overflowResult;
    };
    await expect(openRemoteTask('demo', { ...options, app: 'driver', runner: overflowDriver })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Remote App driver output exceeds the size limit.' });
    expect(overflowResult?.outputLimitExceeded).toBe(true);
    expect(overflowResult?.status).not.toBe(0);
  });

  it('reports opened only for validated first-open App readback and keeps native capabilities separate', async () => {
    const { options, runner } = await fixture();
    const verifyRunner: RemoteRunner = (executable, args, runOptions) => {
      if (executable.endsWith('/ssh')) return runner(executable, args, runOptions);
      const req = JSON.parse(runOptions.input!) as RemoteDriverRequest;
      const result = driverResponse(req);
      result.status = 'verified';
      result.evidence = [{ capability: 'firstOpen', source: 'app-readback', sshHost: req.target.sshHost, remoteTaskRoot: req.task.remoteTaskRoot }];
      return { status: 0, stderr: '', stdout: JSON.stringify(result) };
    };
    expect(await openRemoteTask('demo', { ...options, app: 'driver', runner: verifyRunner })).toMatchObject({ status: 'verified', opened: true, capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' } });
  });

  it.each([['needs-user-action', 'REMOTE_NEEDS_USER_ACTION', 2], ['unsupported', 'REMOTE_UNSUPPORTED', 1]] as const)('maps driver %s to structured recovery with exit code %s', async (status, code, exitCode) => {
    const { options, runner } = await fixture();
    const actionRunner: RemoteRunner = (executable, args, runOptions) => {
      if (executable.endsWith('/ssh')) return runner(executable, args, runOptions);
      const result = driverResponse(JSON.parse(runOptions.input!) as RemoteDriverRequest);
      return { status: 0, stderr: '', stdout: JSON.stringify({ ...result, status, reason: 'needs-user-registration' }) };
    };
    await expect(openRemoteTask('demo', { ...options, app: 'driver', runner: actionRunner })).rejects.toMatchObject({ code, exitCode, hint: 'needs-user-registration', details: { result: { status, opened: false, taskRoot: location.taskRoot } } });
  });

  it.each([
    [{ status: 124, stdout: 'private diagnostic', stderr: 'private diagnostic' }, 'Remote App driver failed.'],
    [{ status: 0, stdout: 'x'.repeat(REMOTE_OUTPUT_LIMIT + 1), stderr: '' }, 'Remote App driver output exceeds the size limit.'],
    [{ status: 0, stdout: '{}', stderr: '' }, 'Remote App driver response is incompatible.']
  ])('fails closed on bounded driver execution and protocol errors %#', async (driverResult, message) => {
    const { options, runner } = await fixture();
    const failDriver: RemoteRunner = (executable, args, runOptions) => executable.endsWith('/ssh') ? runner(executable, args, runOptions) : driverResult as RunResult;
    await expect(openRemoteTask('demo', { ...options, app: 'driver', runner: failDriver })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message });
  });
});
