import { describe, expect, it } from 'vitest';
import {
  CMUX_TERMINAL_ID,
  cmuxRunArgs,
  cmuxTabCreateArgs,
  cmuxWorkspaceName,
  launchCmux,
  matchCmuxWorkspaces,
  resolveCmuxCommandName,
  resolveCmuxMode,
  resolveCmuxSessionName,
  type CmuxRunner
} from './cmux.js';
import type { RunResult } from './shell.js';
import type { ExecutableProbe } from './terminals.js';
import type { UserConfigEnv } from './user-config.js';

function env(platform: NodeJS.Platform, vars: NodeJS.ProcessEnv = {}): UserConfigEnv {
  return { platform, homedir: '/home/x', env: vars };
}

function probe(present: string[], platform: NodeJS.Platform = 'linux'): ExecutableProbe {
  const set = new Set(present);
  return {
    platform,
    pathEnv: '/usr/bin',
    pathext: '.EXE',
    isExecutableFile: (candidate) => set.has(candidate),
    appBundleExists: () => false
  };
}

function ok(stdout: string): RunResult {
  return { stdout, stderr: '', status: 0 };
}
function fail(stderr = 'boom', status = 1): RunResult {
  return { stdout: '', stderr, status };
}

// cmux exits 3 with {"code":"server.unavailable"} when the session socket is
// unreachable, which is the one status the launcher treats specially.
const SERVER_DOWN: RunResult = {
  stdout: JSON.stringify({ code: 'server.unavailable', message: 'no server' }),
  stderr: '',
  status: 3
};

function wsList(records: Array<Record<string, unknown>>): string {
  return JSON.stringify(records);
}

function created(id: string): string {
  return JSON.stringify({ value: { kind: 'workspace', workspace_id: id } });
}

// Reduce a full cmux argv to a stable key, skipping the global `--session <n>`
// and `--json` prefix so a scripted response matches regardless of session.
function commandKey(args: string[]): string {
  const rest = [...args];
  if (rest[0] === '--session') {
    rest.splice(0, 2);
  }
  if (rest[0] === '--json') {
    rest.shift();
  }
  if (rest[0] === 'workspace') {
    if (rest[1] === 'list' || rest[1] === 'create') {
      return `workspace ${rest[1]}`;
    }
    // `workspace <id> focus` / `workspace <id> run`
    return `workspace ${rest[2]}`;
  }
  if (rest[0] === 'tab') {
    return 'tab create';
  }
  return `${rest[0]} ${rest[1]}`;
}

function scriptedRunner(responses: Record<string, RunResult | RunResult[]>): {
  runner: CmuxRunner;
  calls: string[][];
  cwds: string[];
  executables: string[];
} {
  const calls: string[][] = [];
  const cwds: string[] = [];
  const executables: string[] = [];
  const counters: Record<string, number> = {};
  const runner: CmuxRunner = (executable, args, cwd) => {
    calls.push(args);
    cwds.push(cwd);
    executables.push(executable);
    const key = commandKey(args);
    const value = responses[key];
    if (Array.isArray(value)) {
      const idx = counters[key] ?? 0;
      counters[key] = idx + 1;
      return value[Math.min(idx, value.length - 1)];
    }
    if (value) {
      return value;
    }
    /* c8 ignore next -- an unmatched key indicates a test wiring bug, not a product path. */
    throw new Error(`unexpected cmux call: ${key}`);
  };
  return { runner, calls, cwds, executables };
}

function keysOf(calls: string[][]): string[] {
  return calls.map(commandKey);
}

describe('cmux CLI command + session resolution', () => {
  it('defaults to cmux and honors CMUX_CLI_COMMAND', () => {
    expect(resolveCmuxCommandName(env('linux'))).toBe('cmux');
    expect(resolveCmuxCommandName(env('darwin', { CMUX_CLI_COMMAND: 'my-cmux' }))).toBe('my-cmux');
    // A whitespace-only override is not a command name; fall back to the default.
    expect(resolveCmuxCommandName(env('linux', { CMUX_CLI_COMMAND: '   ' }))).toBe('cmux');
    // Unlike Orca there is no per-platform name: cmux is cmux everywhere.
    expect(resolveCmuxCommandName(env('win32'))).toBe('cmux');
  });

  it('reads the session override from the chora namespace only', () => {
    // No session means no `--session` flag at all, so cmux uses its own default.
    expect(resolveCmuxSessionName(env('linux'))).toBeNull();
    expect(resolveCmuxSessionName(env('linux', { CHORA_CMUX_SESSION: 'work' }))).toBe('work');
    expect(resolveCmuxSessionName(env('linux', { CHORA_CMUX_SESSION: '  ' }))).toBeNull();
    // cmux's own CMUX_SESSION is deliberately not squatted on.
    expect(resolveCmuxSessionName(env('linux', { CMUX_SESSION: 'other' }))).toBeNull();
  });
});

describe('cmux workspace binding by name', () => {
  it('derives the workspace name from the task directory basename', () => {
    expect(cmuxWorkspaceName('/home/x/chora/tasks/task-demo-1234')).toBe('task-demo-1234');
    expect(cmuxWorkspaceName('/tmp/solo')).toBe('solo');
  });

  it('matches only records with a string id and an exactly equal name', () => {
    const records = [
      { id: 'ws_1', name: 'task-a' },
      { id: 'ws_2', name: 'task-b' },
      // A non-string id cannot be used as a selector.
      { id: 42, name: 'task-a' },
      // A near-miss name must not match: binding is exact, not fuzzy.
      { id: 'ws_3', name: 'task-a ' },
      { name: 'task-a' }
    ];
    expect(matchCmuxWorkspaces(records, 'task-a')).toEqual([{ id: 'ws_1', name: 'task-a', created: false }]);
    expect(matchCmuxWorkspaces(records, 'task-missing')).toEqual([]);
  });

  it('returns every duplicate so the caller can fail closed', () => {
    expect(
      matchCmuxWorkspaces(
        [
          { id: 'ws_1', name: 'dup' },
          { id: 'ws_2', name: 'dup' }
        ],
        'dup'
      )
    ).toHaveLength(2);
  });
});

describe('cmux argv builders + mode', () => {
  it('builds a structured run argv after the -- separator', () => {
    expect(cmuxRunArgs(null, 'ws_1', '/tmp/t', ['/usr/bin/claude', '--flag', 'a b'])).toEqual([
      '--json',
      'workspace',
      'ws_1',
      'run',
      '--cwd',
      '/tmp/t',
      '--',
      '/usr/bin/claude',
      '--flag',
      'a b'
    ]);
    // A session prefixes every call; the agent argv stays discrete (never quoted
    // into a string the way Orca's --command requires).
    expect(cmuxRunArgs('work', 'ws_1', '/tmp/t', ['codex'])).toEqual([
      '--session',
      'work',
      '--json',
      'workspace',
      'ws_1',
      'run',
      '--cwd',
      '/tmp/t',
      '--',
      'codex'
    ]);
  });

  it('builds a tab-create argv for a terminal-only open', () => {
    // `workspace run` requires an explicit argv, so terminal-only uses tab create
    // and lets cmux start the default shell.
    expect(cmuxTabCreateArgs(null, 'ws_1', '/tmp/t')).toEqual([
      '--json',
      'tab',
      'create',
      'terminal',
      '--workspace',
      'ws_1',
      '--cwd',
      '/tmp/t'
    ]);
    expect(cmuxTabCreateArgs('s', 'ws_1', '/tmp/t')).toEqual([
      '--session',
      's',
      '--json',
      'tab',
      'create',
      'terminal',
      '--workspace',
      'ws_1',
      '--cwd',
      '/tmp/t'
    ]);
  });

  it('falls a requested window back to a tab deterministically', () => {
    expect(resolveCmuxMode('tab')).toEqual({ requestedMode: 'tab', actualMode: 'tab', fallbackReason: null });
    expect(resolveCmuxMode('window')).toEqual({
      requestedMode: 'window',
      actualMode: 'tab',
      fallbackReason: 'cmux-creates-tabs-only'
    });
  });
});

describe('launchCmux flow', () => {
  const baseProbe = probe(['/usr/bin/cmux']);
  const baseEnv = env('linux');
  const taskRoot = '/tmp/cmux-taskroot';

  it('reuses the single workspace named after the task and runs the agent argv in it', async () => {
    const { runner, calls, cwds, executables } = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(
        wsList([
          { id: 'ws_other', name: 'something-else', index: 0, focused: false, session_id: 'main' },
          { id: 'ws_task', name: 'cmux-taskroot', index: 1, focused: false, session_id: 'main' }
        ])
      ),
      'workspace focus': ok('{}'),
      'workspace run': ok(JSON.stringify({ value: { kind: 'terminal', terminal_id: 'term_9' } }))
    });
    const result = await launchCmux({
      env: baseEnv,
      probe: baseProbe,
      taskRoot,
      command: ['/usr/bin/claude', '--flag', 'a b'],
      dryRun: false,
      runner
    });
    expect(result.command).toBe('cmux');
    expect(result.executablePath).toBe('/usr/bin/cmux');
    expect(result.session).toBeNull();
    expect(result.workspace).toEqual({ id: 'ws_task', name: 'cmux-taskroot', created: false });
    expect(result.terminalHandle).toBe('term_9');
    expect(result.launched).toBe(true);
    // Focus happens before the terminal is created, so a focus failure aborts
    // before the visible side effect.
    expect(keysOf(calls)).toEqual(['server status', 'workspace list', 'workspace focus', 'workspace run']);
    expect(result.createArgs).toEqual([
      '--json',
      'workspace',
      'ws_task',
      'run',
      '--cwd',
      taskRoot,
      '--',
      '/usr/bin/claude',
      '--flag',
      'a b'
    ]);
    // Every step is recorded with the user-facing command name, not the abs path.
    expect(result.steps.every((step) => step.command[0] === 'cmux')).toBe(true);
    expect(result.steps.every((step) => step.ran && step.status === 0)).toBe(true);
    // Each call runs the resolved absolute executable from the task root.
    expect(new Set(executables)).toEqual(new Set(['/usr/bin/cmux']));
    expect(new Set(cwds)).toEqual(new Set([taskRoot]));
  });

  it('creates a tab (not a run) for a terminal-only open', async () => {
    const { runner, calls } = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(wsList([{ id: 'ws_task', name: 'cmux-taskroot' }])),
      'workspace focus': ok('{}'),
      // `tab create terminal` silently ignores a trailing `-- argv`, so it is only
      // ever used when there is no agent command to run.
      'tab create': ok(JSON.stringify({ value: { terminal_id: 'term_tab' } }))
    });
    const result = await launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner });
    expect(keysOf(calls)).toEqual(['server status', 'workspace list', 'workspace focus', 'tab create']);
    expect(result.createArgs).toEqual([
      '--json',
      'tab',
      'create',
      'terminal',
      '--workspace',
      'ws_task',
      '--cwd',
      taskRoot
    ]);
    expect(result.createArgs).not.toContain('--');
    expect(result.terminalHandle).toBe('term_tab');
  });

  it('auto-creates an empty workspace when none is bound to the task name', async () => {
    const { runner, calls } = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(wsList([{ id: 'ws_other', name: 'unrelated' }])),
      'workspace create': ok(created('ws_new')),
      'workspace focus': ok('{}'),
      'tab create': ok('{}')
    });
    const result = await launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner });
    expect(result.workspace).toEqual({ id: 'ws_new', name: 'cmux-taskroot', created: true });
    expect(keysOf(calls)).toEqual([
      'server status',
      'workspace list',
      'workspace create',
      'workspace focus',
      'tab create'
    ]);
    // `--empty` avoids spawning a default shell tab in the wrong directory.
    expect(calls[2]).toEqual(['--json', 'workspace', 'create', '--name', 'cmux-taskroot', '--empty']);
  });

  it('threads CHORA_CMUX_SESSION through every call', async () => {
    const { runner, calls } = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(wsList([])),
      'workspace create': ok(created('ws_s')),
      'workspace focus': ok('{}'),
      'tab create': ok('{}')
    });
    const result = await launchCmux({
      env: env('linux', { CHORA_CMUX_SESSION: ' work ', CMUX_CLI_COMMAND: 'my-cmux' }),
      probe: probe(['/usr/bin/my-cmux']),
      taskRoot,
      command: null,
      dryRun: false,
      runner
    });
    expect(result.session).toBe('work');
    expect(result.command).toBe('my-cmux');
    expect(result.executablePath).toBe('/usr/bin/my-cmux');
    for (const args of calls) {
      expect(args.slice(0, 3)).toEqual(['--session', 'work', '--json']);
    }
    expect(result.steps[0].command).toEqual(['my-cmux', '--session', 'work', '--json', 'server', 'status']);
  });

  it('fails closed when the cmux CLI is not on PATH', async () => {
    await expect(
      launchCmux({ env: baseEnv, probe: probe([]), taskRoot, command: null, dryRun: false })
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'cmux CLI was not found on PATH.',
      details: { command: 'cmux', platform: 'linux' }
    });
  });

  it('never starts a headless server: exit 3 gets an actionable start-cmux error', async () => {
    const { runner, calls } = scriptedRunner({ 'server status': SERVER_DOWN });
    await expect(
      launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner })
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'The cmux server is not running.',
      details: { session: null }
    });
    // It aborts at the status probe; nothing else is attempted.
    expect(keysOf(calls)).toEqual(['server status']);
  });

  it('reports a generic failure for a non-zero status that is not the unavailable code', async () => {
    const { runner } = scriptedRunner({ 'server status': fail('bad cli', 2) });
    await expect(
      launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner })
    ).rejects.toMatchObject({
      message: 'cmux server status check failed.',
      details: { status: 2, stderr: 'bad cli' }
    });
  });

  it('fails on workspace list error, invalid JSON, or a non-array payload', async () => {
    const listErr = scriptedRunner({ 'server status': ok('{}'), 'workspace list': fail('nope', 4) });
    await expect(
      launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner: listErr.runner })
    ).rejects.toMatchObject({ message: 'cmux workspace list failed.', details: { status: 4, stderr: 'nope' } });

    const listBad = scriptedRunner({ 'server status': ok('{}'), 'workspace list': ok('not json') });
    await expect(
      launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner: listBad.runner })
    ).rejects.toMatchObject({ message: 'cmux returned invalid JSON.' });

    // The list command returns a bare array; an object payload is an incompatible
    // CLI version, not an empty result.
    const listShape = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(JSON.stringify({ value: { workspaces: [] } }))
    });
    await expect(
      launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner: listShape.runner })
    ).rejects.toMatchObject({ message: 'cmux workspace list did not return an array.' });
  });

  it('fails closed when several workspaces share the task name', async () => {
    // cmux permits duplicate workspace names (workspace create does not upsert),
    // so chora refuses to guess which one the task owns.
    const { runner, calls } = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(
        wsList([
          { id: 'ws_a', name: 'cmux-taskroot' },
          { id: 'ws_b', name: 'cmux-taskroot' }
        ])
      )
    });
    await expect(
      launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner })
    ).rejects.toMatchObject({
      message: 'Multiple cmux workspaces share this task name.',
      details: { workspaceName: 'cmux-taskroot', matches: ['ws_a', 'ws_b'] }
    });
    expect(keysOf(calls)).toEqual(['server status', 'workspace list']);
  });

  it('fails when workspace create returns non-zero or omits the workspace id', async () => {
    const createErr = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(wsList([])),
      'workspace create': fail('full', 5)
    });
    await expect(
      launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner: createErr.runner })
    ).rejects.toMatchObject({ message: 'cmux workspace create failed.', details: { status: 5, stderr: 'full' } });

    // A null payload, a payload without `value`, and a non-string id are all
    // unusable as a selector.
    for (const stdout of ['null', '{}', JSON.stringify({ value: {} }), JSON.stringify({ value: { workspace_id: 7 } })]) {
      const shape = scriptedRunner({
        'server status': ok('{}'),
        'workspace list': ok(wsList([])),
        'workspace create': ok(stdout)
      });
      await expect(
        launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner: shape.runner })
      ).rejects.toMatchObject({ message: 'cmux workspace create did not return a workspace id.' });
    }

    // Unparseable create output is reported as invalid JSON, not a missing id.
    const badJson = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(wsList([])),
      'workspace create': ok('<html>')
    });
    await expect(
      launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner: badJson.runner })
    ).rejects.toMatchObject({ message: 'cmux returned invalid JSON.' });
  });

  it('aborts before creating a terminal when focus fails', async () => {
    const { runner, calls } = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(wsList([{ id: 'ws_task', name: 'cmux-taskroot' }])),
      'workspace focus': fail('gone', 6)
    });
    await expect(
      launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner })
    ).rejects.toMatchObject({ message: 'cmux workspace focus failed.', details: { status: 6, stderr: 'gone' } });
    // No tab/run call was made, so no visible tab was left behind.
    expect(keysOf(calls)).toEqual(['server status', 'workspace list', 'workspace focus']);
  });

  it('fails when the terminal create step returns non-zero', async () => {
    const { runner } = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(wsList([{ id: 'ws_task', name: 'cmux-taskroot' }])),
      'workspace focus': ok('{}'),
      'workspace run': fail('cannot run', 7)
    });
    await expect(
      launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: ['codex'], dryRun: false, runner })
    ).rejects.toMatchObject({
      message: 'cmux terminal create failed.',
      details: { status: 7, stderr: 'cannot run' }
    });
  });

  it('reports a null handle when create output carries no string terminal_id', async () => {
    const { runner } = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(wsList([{ id: 'ws_task', name: 'cmux-taskroot' }])),
      'workspace focus': ok('{}'),
      'tab create': ok(JSON.stringify({ value: { terminal_id: 123 } }))
    });
    const result = await launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: false, runner });
    expect(result.terminalHandle).toBeNull();
    expect(result.launched).toBe(true);
  });

  it('reports a null handle rather than failing when successful create output is unparseable', async () => {
    // A zero exit with non-JSON stdout is reachable from userland (a wrapper that
    // prints a banner), and must degrade to a null handle, not throw: the terminal
    // was actually created, so the launch did succeed.
    for (const stdout of ['not json', '', 'null', '{}', JSON.stringify({ value: null })]) {
      const { runner } = scriptedRunner({
        'server status': ok('{}'),
        'workspace list': ok(wsList([{ id: 'ws_task', name: 'cmux-taskroot' }])),
        'workspace focus': ok('{}'),
        'workspace run': ok(stdout)
      });
      const result = await launchCmux({
        env: baseEnv,
        probe: baseProbe,
        taskRoot,
        command: ['codex'],
        dryRun: false,
        runner
      });
      expect(result.terminalHandle).toBeNull();
      expect(result.launched).toBe(true);
    }
  });

  it('dry-run only performs the read-only steps for an existing workspace', async () => {
    const { runner, calls } = scriptedRunner({
      'server status': ok('{}'),
      'workspace list': ok(wsList([{ id: 'ws_task', name: 'cmux-taskroot' }]))
    });
    const result = await launchCmux({
      env: baseEnv,
      probe: baseProbe,
      taskRoot,
      command: ['/usr/bin/claude'],
      dryRun: true,
      runner
    });
    expect(result.launched).toBe(false);
    expect(result.terminalHandle).toBeNull();
    expect(result.workspace).toEqual({ id: 'ws_task', name: 'cmux-taskroot', created: false });
    // Only `server status` and `workspace list` actually ran.
    expect(keysOf(calls)).toEqual(['server status', 'workspace list']);
    expect(result.steps.map((step) => [commandKey(step.command.slice(1)), step.ran, step.status])).toEqual([
      ['server status', true, 0],
      ['workspace list', true, 0],
      ['workspace focus', false, null],
      ['workspace run', false, null]
    ]);
  });

  it('dry-run plans the create step with an empty workspace id instead of creating one', async () => {
    const { runner, calls } = scriptedRunner({ 'server status': ok('{}'), 'workspace list': ok(wsList([])) });
    const result = await launchCmux({ env: baseEnv, probe: baseProbe, taskRoot, command: null, dryRun: true, runner });
    expect(result.launched).toBe(false);
    // Nothing exists yet, so there is no id to plan against.
    expect(result.workspace).toEqual({ id: '', name: 'cmux-taskroot', created: true });
    expect(result.createArgs).toEqual([
      '--json',
      'tab',
      'create',
      'terminal',
      '--workspace',
      '',
      '--cwd',
      taskRoot
    ]);
    expect(keysOf(calls)).toEqual(['server status', 'workspace list']);
    expect(result.steps.map((step) => [commandKey(step.command.slice(1)), step.ran])).toEqual([
      ['server status', true],
      ['workspace list', true],
      ['workspace create', false],
      ['workspace focus', false],
      ['tab create', false]
    ]);
  });

  it('runs real subprocesses through the default runner when none is injected', async () => {
    // No runner is injected, so the real spawn-based runner executes. `false` is a
    // real binary that exits non-zero without side effects, which drives the
    // status-check failure path through an actual subprocess.
    const real = '/bin/false';
    await expect(
      launchCmux({
        env: env('linux', { CMUX_CLI_COMMAND: real }),
        probe: probe([real]),
        taskRoot: process.cwd(),
        command: null,
        dryRun: false
      })
    ).rejects.toMatchObject({ message: 'cmux server status check failed.', details: { status: 1 } });
  });
});

describe('exported id', () => {
  it('is cmux', () => {
    expect(CMUX_TERMINAL_ID).toBe('cmux');
  });
});
