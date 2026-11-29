import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertRemoteOutputLimit, buildSshArgs, discoverRemoteTask, nonInteractiveSshCommandLine, parseRemoteLocation, posixCommand, quotePosix, remoteLocateArgv, remoteReadOnlyEnv, sshGuidanceChecks, REMOTE_OUTPUT_LIMIT, type RemoteLocation, type RemoteRunner } from './remote-task.js';
import { run, type RunOptions, type RunResult } from './shell.js';

const target = { ssh_host: 'dev-main', task_root: "/home/用户/Task Spaces/it's fine", executable: '/opt/Chora/bin/chora', connect_timeout_seconds: 10 };
const location: RemoteLocation = {
  schemaVersion: 1, selector: 'demo', platform: 'linux', agentRoot: '/canonical/agent', tasksRoot: '/canonical/agent/tasks',
  taskRoot: '/canonical/agent/tasks/task-demo-deadbeef', taskName: 'task-demo-deadbeef', task: { id: 'deadbeef', slug: 'demo', workspaceName: '任务' }
};
const envelope = (data: unknown = location) => JSON.stringify({ ok: true, command: 'locate', data });
const ok = (stdout: string): RunResult => ({ stdout, stderr: '', status: 0 });
const envPrefix = Object.entries(remoteReadOnlyEnv()).map(([name, value]) => `${name}=${quotePosix(value)}`).join(' ');

describe('remote locate transport', () => {
  it('quotes Linux command arguments without interpreting spaces, quotes, substitutions, or Unicode', () => {
    const values = ['', 'plain', "it's fine", '任务 space', '$(printf bad)', '`printf bad`', 'a;b', '"quoted"'];
    const command = `printf '%s\\n' ${values.map(quotePosix).join(' ')}`;
    const result = run('sh', ['-c', command]);
    expect(result.stdout).toBe(values.map((value) => `${value}\n`).join(''));
    const locateArgv = remoteLocateArgv(target, 'demo');
    expect(locateArgv).toContain('--no-auto-update');
    const args = buildSshArgs(target, locateArgv);
    expect(args.slice(-3)).toEqual(['--', 'dev-main', `${envPrefix} ${quotePosix(target.executable)} '--root' ${quotePosix(target.task_root)} '--no-auto-update' '--json' 'locate' '--' 'demo'`]);
    // The env prefix sits outside the quoted argv and is the old-CLI-safe switch.
    expect(args.at(-1)!.startsWith(`${envPrefix} `)).toBe(true);
    for (const flag of ['BatchMode=yes', 'ConnectTimeout=10', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'PermitLocalCommand=no', 'ClearAllForwardings=yes', 'ForwardAgent=no', 'ForwardX11=no', 'RemoteCommand=none', 'ControlMaster=no', 'ControlPath=none', 'ControlPersist=no']) expect(args).toContain(flag);
    expect(args[0]).toBe('-T');
  });

  it('accepts exact task identities and canonical roots, including a configured root alias', () => {
    for (const selector of ['demo', 'deadbeef', location.taskName]) {
      expect(parseRemoteLocation(envelope({ ...location, selector }), selector)).toEqual({ ...location, selector });
    }
    expect(parseRemoteLocation(JSON.stringify({ ok: true, command: 'locate', extra: 'future', data: { ...location, future: true, task: { ...location.task, workspaceName: null, future: 1 } } }), 'demo')).toMatchObject({ agentRoot: '/canonical/agent', task: { workspaceName: null } });
  });

  it.each([
    'not json', '', 'null', '{}', '[]', '{}\n{}', JSON.stringify({ ok: false }),
    JSON.stringify({ ok: true, command: 'ls', data: location }),
    envelope({ ...location, platform: 'darwin' }), envelope({ ...location, schemaVersion: 2 }),
    envelope({ ...location, taskRoot: '/canonical/agent/tasks/../task' }),
    envelope({ ...location, taskRoot: 'C:\\agent\\tasks\\demo' }),
    envelope({ ...location, task: { id: 'deadbeef' } })
  ])('rejects incompatible output %s', (output) => {
    expect(() => parseRemoteLocation(output, 'demo')).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Remote locate returned an incompatible response.' }));
  });

  it.each([
    { ...location, selector: 'wrong' },
    { ...location, task: { ...location.task, slug: 'other' } },
    { ...location, taskName: 'wrong' },
    { ...location, tasksRoot: '/canonical/other/tasks' },
    { ...location, taskRoot: '/canonical/agent/archive/task-demo-deadbeef' },
    { ...location, taskRoot: '/canonical/agent/tasks/nested/task-demo-deadbeef' },
    { ...location, taskRoot: '/canonical/agent/tasks/task-demo-deadbeef.terminating-1', taskName: 'task-demo-deadbeef.terminating-1' }
  ])('rejects identity or containment mismatch %#', (data) => {
    expect(() => parseRemoteLocation(envelope(data), 'demo')).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Remote locate identity or containment mismatch.' }));
  });

  it('performs fresh discovery every time with stdin closed, bounded output, and timeout', () => {
    const calls: Array<{ executable: string; args: string[]; options: RunOptions }> = [];
    const runner: RemoteRunner = (executable, args, options) => {
      calls.push({ executable, args, options });
      return ok(envelope());
    };
    for (let i = 0; i < 2; i++) expect(discoverRemoteTask('/bin/ssh', target, 'demo', runner).location).toEqual(location);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ executable: '/bin/ssh', options: { allowFailure: true, timeoutMs: 60000, maxBufferBytes: REMOTE_OUTPUT_LIMIT, input: '' } });
    expect(calls[0].args.at(-1)).toContain("'locate' '--' 'demo'");
  });

  it.each(['stdout', 'stderr'] as const)('preserves a structured remote task failure from %s without probing a legacy version or copying the remote message', (channel) => {
    let calls = 0;
    const runner: RemoteRunner = () => {
      calls++;
      return { status: 3, stdout: '', stderr: '', [channel]: JSON.stringify({ ok: false, error: { code: 'CONFIG_ERROR', message: 'task private diagnostic' } }) };
    };
    expect(() => discoverRemoteTask('/bin/ssh', target, 'missing', runner)).toThrowError(expect.objectContaining({
      code: 'VALIDATION_ERROR', message: 'Remote task resolution failed.',
      hint: expect.stringContaining('CONFIG_ERROR'),
      details: {
        diagnosis: 'remote-cli-error',
        status: 3, remoteCode: 'CONFIG_ERROR', sshHost: 'dev-main',
        remoteCommand: `${quotePosix(target.executable)} '--root' ${quotePosix(target.task_root)} '--no-auto-update' '--json' 'locate' '--' 'missing'`
      }
    }));
    expect(calls).toBe(1);
  });

  it('builds guidance self-check commands from the real SSH argv, outer-quoted for a local POSIX shell', () => {
    const versionArgv = [target.executable, '--version'];
    const checks = sshGuidanceChecks(target, versionArgv);
    expect(checks).toHaveLength(5);
    const loginLine = posixCommand(['ssh', ...buildSshArgs(target, ['true'])]);
    expect(nonInteractiveSshCommandLine(target, ['true'])).toBe(loginLine);
    // The final element is itself remote-shell-quoted; outer quoting must wrap
    // it (and every option) instead of joining raw argv.
    expect(loginLine.startsWith("'ssh' '-T' '-o' 'BatchMode=yes'")).toBe(true);
    expect(loginLine).toContain("'RemoteCommand=none'");
    expect(loginLine).not.toContain("-- 'dev-main'");
    // The final outer element wraps the env prefix AND the remote-shell-quoted
    // argument: the local shell must keep them as one argv element for ssh.
    expect(loginLine.endsWith(quotePosix(`${envPrefix} ${quotePosix('true')}`))).toBe(true);
    expect(loginLine).toContain('CHORA_AUTO_UPDATE=');
    expect(checks[1]).toContain(`: "${loginLine}"`);
    for (const option of ['-T', 'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'ClearAllForwardings=yes', 'RemoteCommand=none', 'ControlMaster=no']) {
      expect(checks[1]).toContain(option);
    }
    expect(checks[1]).toContain('POSIX shell');
    // Key installation is conditional on confirming the auth cause.
    expect(checks[1]).toContain('only after the output confirms an authentication failure');
    // The PATH check rides the same non-interactive SSH transport, never an
    // interactive shell whose PATH may differ.
    const versionLine = nonInteractiveSshCommandLine(target, versionArgv);
    expect(checks[4]).toContain(`: "${versionLine}"`);
    expect(checks[4]).toContain('RemoteCommand=none');
    // The PATH self-check must carry the same read-only env switch as the real
    // version probe, including for old CLIs that do not know --no-auto-update.
    expect(versionLine).toContain('CHORA_AUTO_UPDATE=');
    expect(versionLine).not.toContain('--no-auto-update');
    expect(checks[4]).toContain('interactive shell is not evidence');
  });

  it.each([
    [255, ok('2.3.0\n'), '2.3.0'], [137, ok('2.4.0-beta.1+build\n'), '2.4.0-beta.1+build'],
    [255, ok('a localized help screen'), null], [255, { status: 255, stdout: '2.3.0', stderr: 'connection failed' }, null]
  ])('keeps locate failure cause indeterminate when only the version is readable, without a listing fallback (locate status %s)', (locateStatus, versionResult, remoteVersion) => {
    const commands: string[] = [];
    const runner: RemoteRunner = (_executable, args) => {
      commands.push(args.at(-1)!);
      return commands.length === 1 ? { status: locateStatus, stdout: '', stderr: 'unstructured localized error' } : versionResult as RunResult;
    };
    let caught: unknown;
    try {
      discoverRemoteTask('/bin/ssh', target, 'demo', runner);
    } catch (error) {
      caught = error;
    }
    const details = (caught as { details: Record<string, unknown>; hint: string }).details;
    const hint = (caught as { hint: string }).hint;
    expect(details).toMatchObject({ status: locateStatus, remoteVersion, sshHost: 'dev-main', remoteCommand: expect.stringContaining("'locate' '--' 'demo'") });
    if (remoteVersion === null) {
      expect(caught).toEqual(expect.objectContaining({ message: 'Remote locate is unavailable.' }));
      expect(details.diagnosis).toBe('ssh-or-remote-executable-unavailable');
      expect(details).toMatchObject({ remoteExecutable: target.executable, agentRoot: target.task_root, connectTimeoutSeconds: 10, interactiveConnect: 'ssh dev-main' });
    } else {
      expect(caught).toEqual(expect.objectContaining({ message: 'Remote locate failed while the remote version is readable.' }));
      expect(details.diagnosis).toBe('locate-failed-version-readable');
      expect(details.requiredCapability).toBe('locate protocol 1');
      // Observations only: no certain "old CLI" verdict or unconditional upgrade.
      expect(hint).toContain('cause is not determined');
      expect(hint).toContain(`exited ${locateStatus}`);
      expect(hint).toContain(remoteVersion);
      expect(hint).toContain('only after it reports locate unsupported');
      expect(hint).not.toContain('does not provide locate protocol 1');
    }
    const checks = details.checks as string[];
    expect(checks).toHaveLength(5);
    expect(checks.join('\n')).toContain('ssh -G dev-main');
    expect(checks.join('\n')).toContain('RemoteCommand=none');
    expect(checks[4]).toContain(target.executable);
    expect(checks[4]).toContain('--version');
    expect(commands).toHaveLength(2);
    expect(commands[1]).toBe(`${envPrefix} ${quotePosix(target.executable)} '--version'`);
    expect(commands.some((command) => command.includes("'ls'"))).toBe(false);
  });

  it.each([
    'demo; printf REMOTE_MARKER; #',
    'demo$(printf CMD_MARKER)',
    'demo`printf BT_MARKER`',
    "任务 demo's spaced"
  ])('copied guidance survives a real local shell, fake SSH argv capture and simulated remote shell for selector %s', async (selector) => {
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-shell-roundtrip-'));
    const localBin = path.join(work, 'local-bin');
    const trace = path.join(work, 'ssh-argv.json');
    const remoteExeDir = path.join(work, 'Chora', 'bin');
    const remoteExe = path.join(remoteExeDir, 'chora');
    await fs.mkdir(localBin, { recursive: true });
    await fs.mkdir(remoteExeDir, { recursive: true });
    await fs.writeFile(remoteExe, "#!/bin/sh\nprintf 'ENV=%s\\n' \"$CHORA_AUTO_UPDATE\"\nprintf 'REMOTE_STUB\\n'\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done\n");
    await fs.chmod(remoteExe, 0o755);
    // Fake SSH: capture exactly the argv the local shell delivered, then
    // simulate the SSH server by giving the final argument to a remote sh.
    await fs.writeFile(path.join(localBin, 'ssh'), `#!/usr/bin/env node
const fs = require('node:fs'); const cp = require('node:child_process');
fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)));
const r = cp.spawnSync('sh', ['-c', process.argv[process.argv.length - 1]], { encoding: 'utf8' });
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
process.exit(r.status === null ? 1 : r.status);
`);
    await fs.chmod(path.join(localBin, 'ssh'), 0o755);
    const rt = { ssh_host: 'dev-main', task_root: "/home/用户/Task Spaces/it's fine", executable: remoteExe, connect_timeout_seconds: 10 };
    const locateArgv = remoteLocateArgv(rt, selector);
    const env = { ...process.env, PATH: `${localBin}:${process.env.PATH ?? ''}` };

    const result = run('sh', ['-c', nonInteractiveSshCommandLine(rt, locateArgv)], { env });
    expect(result.status).toBe(0);
    // Local shell handed SSH exactly the production argv, one element each.
    const captured = JSON.parse(await fs.readFile(trace, 'utf8')) as string[];
    expect(captured).toEqual(buildSshArgs(rt, locateArgv));
    // Remote shell parsed the final element back into the exact argv; the
    // spaced Unicode/apostrophe root and the selector survive verbatim. The
    // fixed read-only env switch reached the remote process.
    const lines = result.stdout.split('\n').filter((line) => line.length > 0);
    expect(lines).toEqual(['ENV=0', 'REMOTE_STUB', '--root', rt.task_root, '--no-auto-update', '--json', 'locate', '--', selector]);
    // No injected command ever executed: each marker may only appear verbatim
    // inside the echoed selector argument, never on another stdout line or on
    // stderr (executing the printf would add or glue a standalone marker).
    for (const marker of ['REMOTE_MARKER', 'CMD_MARKER', 'BT_MARKER']) {
      expect(lines.filter((line) => line !== selector && line.includes(marker))).toEqual([]);
      expect(result.stderr).not.toContain(marker);
    }

    // The login self-check line must execute true(1) over the same two shells.
    expect(run('sh', ['-c', nonInteractiveSshCommandLine(rt, ['true'])], { env }).status).toBe(0);
  });

  it('the previous raw-join rendering really executes an injected marker through the two shells', async () => {
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-shell-rawjoin-'));
    const localBin = path.join(work, 'local-bin');
    const remoteExeDir = path.join(work, 'Chora', 'bin');
    const remoteExe = path.join(remoteExeDir, 'chora');
    await fs.mkdir(localBin, { recursive: true });
    await fs.mkdir(remoteExeDir, { recursive: true });
    await fs.writeFile(remoteExe, "#!/bin/sh\nprintf 'REMOTE_STUB\\n'\n");
    await fs.chmod(remoteExe, 0o755);
    await fs.writeFile(path.join(localBin, 'ssh'), `#!/usr/bin/env node
const cp = require('node:child_process');
const r = cp.spawnSync('sh', ['-c', process.argv[process.argv.length - 1]], { encoding: 'utf8' });
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
process.exit(0);
`);
    await fs.chmod(path.join(localBin, 'ssh'), 0o755);
    const rt = { ssh_host: 'dev-main', task_root: '/home/developer/chora', executable: remoteExe, connect_timeout_seconds: 10 };
    const selector = 'demo; printf REMOTE_MARKER; #';
    const env = { ...process.env, PATH: `${localBin}:${process.env.PATH ?? ''}` };
    const rawJoin = `ssh ${buildSshArgs(rt, remoteLocateArgv(rt, selector)).join(' ')}`;
    const result = run('sh', ['-c', rawJoin], { env, allowFailure: true });
    // Documents the bug: with raw joining the remote shell runs the injected
    // printf and also loses the spaced executable path.
    expect(result.stdout + result.stderr).toContain('REMOTE_MARKER');
  });

  it('bounds injected transport output and executes the default command runner against an isolated fake SSH', async () => {
    expect(() => discoverRemoteTask('/bin/ssh', target, 'demo', () => ok('x'.repeat(REMOTE_OUTPUT_LIMIT + 1)))).toThrowError('Remote locate output exceeds the size limit.');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-fake-ssh-'));
    const executable = path.join(dir, 'ssh');
    await fs.writeFile(executable, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(envelope())});\n`);
    await fs.chmod(executable, 0o755);
    expect(discoverRemoteTask(executable, target, 'demo').location).toEqual(location);
  });

  it('transports a single JSON stdin document and enforces caller-specific process output limits', () => {
    const input = JSON.stringify({ root: "任务 ' spaced", options: { nested: true } });
    const echoed = run(process.execPath, ['-e', 'process.stdin.setEncoding("utf8");process.stdin.on("data",s=>process.stdout.write(s))'], { input });
    expect(echoed).toEqual({ status: 0, stdout: input, stderr: '' });
    const bounded = run(process.execPath, ['-e', 'process.stdout.write("x".repeat(1024*1024))'], { maxBufferBytes: 1024, allowFailure: true });
    expect(bounded.status).not.toBe(0);
    expect(bounded.outputLimitExceeded).toBe(true);
  });

  it.each(['stdout', 'stderr', 'combined'] as const)('retains real child ENOBUFS evidence for %s and nonzero exits', (channel) => {
    const chunks = channel === 'combined' ? [[1, 768], [2, 768]] : [[channel === 'stdout' ? 1 : 2, 1048576]];
    const child = `const fs=require('node:fs');for(const [fd,n] of ${JSON.stringify(chunks)})fs.writeSync(fd,Buffer.alloc(n,'x'));process.exit(7)`;
    const result = run(process.execPath, ['-e', child], { maxBufferBytes: 1024, allowFailure: true, timeoutMs: 5000 });
    expect(result.status).not.toBe(0);
    expect(result.outputLimitExceeded).toBe(true);
    expect(() => run(process.execPath, ['-e', child], { maxBufferBytes: 1024, timeoutMs: 5000 })).toThrowError(expect.objectContaining({ details: expect.objectContaining({ outputLimitExceeded: true }) }));
  });

  it('checks preserved overflow and combined UTF-8 byte counts before interpreting process exit status', () => {
    expect(() => assertRemoteOutputLimit({ status: 7, stdout: '', stderr: '', outputLimitExceeded: true }, 'Remote locate')).toThrowError('Remote locate output exceeds the size limit.');
    const half = '文'.repeat(Math.floor(REMOTE_OUTPUT_LIMIT / 6) + 1);
    expect(Buffer.byteLength(half)).toBeLessThan(REMOTE_OUTPUT_LIMIT);
    expect(() => assertRemoteOutputLimit({ status: 7, stdout: half, stderr: half }, 'Remote version')).toThrowError('Remote version output exceeds the size limit.');
    expect(() => assertRemoteOutputLimit({ status: 7, stdout: 'short stdout', stderr: 'short stderr' }, 'Remote locate')).not.toThrow();
  });

  it.each([
    { stage: 'locate', channel: 'stdout', expectedCalls: 1 },
    { stage: 'locate', channel: 'stderr', expectedCalls: 1 },
    { stage: 'version', channel: 'stdout', expectedCalls: 2 },
    { stage: 'version', channel: 'stderr', expectedCalls: 2 }
  ])('classifies real SSH $stage $channel overflow without an inappropriate version fallback', async ({ stage, channel, expectedCalls }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-overflow-ssh-'));
    const executable = path.join(dir, 'ssh');
    const trace = path.join(dir, 'calls.jsonl');
    const script = `#!/usr/bin/env node
const fs=require('node:fs');
const command=process.argv.at(-1);
fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(command)+'\\n');
if(${JSON.stringify(stage)}==='version'&&command.includes("'locate'")){process.stderr.write('unknown command');process.exit(2);}
fs.writeSync(${channel === 'stdout' ? 1 : 2},Buffer.alloc(${REMOTE_OUTPUT_LIMIT * 2},'x'));
process.exit(7);
`;
    await fs.writeFile(executable, script);
    await fs.chmod(executable, 0o755);
    expect(() => discoverRemoteTask(executable, target, 'demo')).toThrowError(/output exceeds the size limit/);
    const commands = (await fs.readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string);
    expect(commands).toHaveLength(expectedCalls);
    if (stage === 'locate') expect(commands.every((command) => !command.includes("'--version'"))).toBe(true);
    else expect(commands[1]).toContain("'--version'");
  });
});
