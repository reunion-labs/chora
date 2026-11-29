import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openTask, listLaunchOptions, type OpenResult } from './open.js';
import { startTask } from './task.js';
import { addRepo } from './registry.js';
import { git } from './shell.js';
import type { ExecutableProbe } from './terminals.js';
import { resetDistribution, setDistribution } from './distribution.js';
import type { Plugin, TerminalLauncher, TerminalRunner } from './plugin-api.js';
import { OPEN_RESULT_CORE_KEYS } from './terminals.js';
import type { RunResult } from './shell.js';

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Open Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

interface Fixture {
  root: string;
  taskRoot: string;
  configDir: string;
}

async function makeTaskFixture(): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-root-'));
  const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-src-'));
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-cfg-'));
  await makeSourceRepo(sources, 'repo-a');
  await addRepo(root, 'repo-a', { localPath: path.join(sources, 'repo-a') });
  const started = (await startTask(root, 'demo', ['repo-a'], {}, { deps: 'off', refreshLocal: false })) as {
    taskRoot: string;
  };
  return { root, taskRoot: started.taskRoot, configDir };
}

function probe(present: string[], platform: NodeJS.Platform = 'linux', apps: string[] = []): ExecutableProbe {
  const set = new Set(present);
  const appSet = new Set(apps);
  return {
    platform,
    pathEnv: '/usr/bin',
    pathext: '.EXE',
    isExecutableFile: (candidate) => set.has(candidate),
    appBundleExists: (paths) => paths.some((p) => appSet.has(p))
  };
}

// A launcher section of an open result, loosely typed because its shape belongs to the launcher.
function section(result: OpenResult, key: string): Record<string, any> | null {
  return result[key] as Record<string, any> | null;
}

function envFor(configDir: string) {
  return { platform: 'linux' as NodeJS.Platform, homedir: '/home/x', env: { CHORA_CONFIG_HOME: configDir } };
}

describe('chora open orchestration', () => {
  it('opens a terminal only, spawning a detached process at the task root', async () => {
    const { root, taskRoot, configDir } = await makeTaskFixture();
    const calls: Array<{ executable: string; args: string[]; cwd: string | null }> = [];
    const result = await openTask(root, 'demo', {
      terminal: 'gnome-terminal',
      userConfigEnv: envFor(configDir),
      probe: probe(['/usr/bin/gnome-terminal']),
      spawnDetached: async (executable, args, cwd) => {
        calls.push({ executable, args, cwd });
        return { pid: 4242 };
      }
    });
    expect(result.launchMode).toBe('terminal-only');
    expect(result.agent).toBeNull();
    expect(result.launched).toBe(true);
    expect(result.pid).toBe(4242);
    expect(result.cwd).toBe(taskRoot);
    expect(result.terminal.executablePath).toBe('/usr/bin/gnome-terminal');
    expect(calls).toHaveLength(1);
    expect(calls[0].executable).toBe('/usr/bin/gnome-terminal');
    expect(calls[0].args).toContain(`--working-directory=${taskRoot}`);
  });

  it('launches a coding agent as a standalone mode with safe argv', async () => {
    const { root, taskRoot, configDir } = await makeTaskFixture();
    const result = await openTask(root, 'demo', {
      agent: 'cc',
      terminal: 'gnome-terminal',
      dryRun: true,
      userConfigEnv: envFor(configDir),
      probe: probe(['/usr/bin/gnome-terminal', '/usr/bin/claude'])
    });
    expect(result.launchMode).toBe('agent');
    expect(result.agent).toEqual({ id: 'claude', executable: 'claude', executablePath: '/usr/bin/claude' });
    expect(result.launched).toBe(false);
    expect(result.pid).toBeNull();
    // The agent executable is a discrete argv element after the terminal's `--`.
    expect(result.invocation.args).toEqual([
      '--tab',
      `--working-directory=${taskRoot}`,
      '--',
      '/usr/bin/claude'
    ]);
  });

  it('reports deterministic tab->window fallback for terminals without tab support', async () => {
    const { root, configDir } = await makeTaskFixture();
    const result = await openTask(root, 'demo', {
      terminal: 'kitty',
      mode: 'tab',
      dryRun: true,
      userConfigEnv: envFor(configDir),
      probe: probe(['/usr/bin/kitty'])
    });
    expect(result.requestedMode).toBe('tab');
    expect(result.actualMode).toBe('window');
    expect(result.fallbackReason).toBe('terminal-does-not-support-tab');
  });

  it('rejects remote selectors as out of scope before resolving a task', async () => {
    const { root, configDir } = await makeTaskFixture();
    for (const selector of [
      'ssh://host/path',
      'user@host:/repo',
      'vscode-remote://x/y',
      'server:/repo', // bare host:path
      'h:/repo', // single-character host (not a Windows drive on linux)
      '[::1]:/repo', // bare IPv6 host
      'host:path', // bare host:relative
      '\\\\fileserver\\share\\task', // UNC
      '//fileserver/share/task' // POSIX-style UNC
    ]) {
      await expect(
        openTask(root, selector, { dryRun: true, userConfigEnv: envFor(configDir), probe: probe([]) })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Remote workspaces are out of scope.' });
    }
  });

  it('treats a Windows drive selector as local only on win32', async () => {
    const { root, configDir } = await makeTaskFixture();
    // On win32 a drive path is local: it passes the remote guard and then fails at
    // task resolution (an absolute path is not an exact active selector).
    await expect(
      openTask(root, 'C:\\Users\\me\\task', {
        dryRun: true,
        userConfigEnv: { platform: 'win32', homedir: 'C:\\Users\\me', env: { CHORA_CONFIG_HOME: configDir } },
        probe: probe(['/usr/bin/gnome-terminal'], 'win32')
      })
    ).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    // The very same selector on linux is remote-like (colon) and rejected earlier.
    await expect(
      openTask(root, 'C:\\Users\\me\\task', { dryRun: true, userConfigEnv: envFor(configDir), probe: probe([]) })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Remote workspaces are out of scope.' });
  });

  it('refuses to open a GUI terminal from a remote SSH session', async () => {
    const { root, configDir } = await makeTaskFixture();
    for (const key of ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY']) {
      await expect(
        openTask(root, 'demo', {
          dryRun: true,
          userConfigEnv: { platform: 'linux', homedir: '/home/x', env: { CHORA_CONFIG_HOME: configDir, [key]: 'x' } },
          probe: probe(['/usr/bin/gnome-terminal'])
        })
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'Refusing to open a terminal from a remote (SSH) session.',
        details: expect.objectContaining({ remoteRuntimeSignal: key })
      });
    }
  });

  it('resolves only an exact active task by directory, id, or slug and rejects loose or unknown selectors', async () => {
    const { root, taskRoot, configDir } = await makeTaskFixture();
    const dirName = path.basename(taskRoot);
    const id = dirName.replace(/^task-demo-/, '');
    // Exact directory name, slug, and id all resolve to the same task.
    for (const selector of [dirName, 'demo', id]) {
      const result = await openTask(root, selector, {
        dryRun: true,
        terminal: 'gnome-terminal',
        userConfigEnv: envFor(configDir),
        probe: probe(['/usr/bin/gnome-terminal'])
      });
      expect(result.taskRoot).toBe(taskRoot);
    }
    // A loose substring of the directory name is not accepted (unlike resolveTask).
    for (const selector of ['dem', 'task-demo', 'missing']) {
      await expect(
        openTask(root, selector, { dryRun: true, userConfigEnv: envFor(configDir), probe: probe([]) })
      ).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: `Task not found: ${selector}` });
    }
    // An empty selector is rejected.
    await expect(
      openTask(root, '   ', { dryRun: true, userConfigEnv: envFor(configDir), probe: probe([]) })
    ).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Task argument is required.' });
  });

  it('does not report launched when the terminal fails to spawn', async () => {
    const { root, configDir } = await makeTaskFixture();
    await expect(
      openTask(root, 'demo', {
        terminal: 'gnome-terminal',
        userConfigEnv: envFor(configDir),
        probe: probe(['/usr/bin/gnome-terminal']),
        spawnDetached: async () => {
          throw new Error('spawn ENOENT');
        }
      })
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Failed to launch the terminal.',
      details: expect.objectContaining({ terminal: 'gnome-terminal', reason: 'spawn ENOENT' })
    });
  });

  it('fails closed on malformed custom terminal templates and agent placeholders in config', async () => {
    const { root, configDir } = await makeTaskFixture();
    await fs.writeFile(
      path.join(configDir, 'launch.yaml'),
      [
        'schema_version: 1',
        'custom_terminals:',
        '  bad:',
        '    executable: bad',
        '    window_args: ["--cwd", "{{cwd}}"]',
        '    tab_args: ["--tab", "{{evil}}"]',
        ''
      ].join('\n')
    );
    await expect(
      openTask(root, 'demo', { dryRun: true, terminal: 'gnome-terminal', userConfigEnv: envFor(configDir), probe: probe(['/usr/bin/gnome-terminal']) })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Unknown placeholder in argument template.' });

    await fs.writeFile(
      path.join(configDir, 'launch.yaml'),
      ['schema_version: 1', 'custom_agents:', '  bad:', '    executable: bad', '    args: ["{{cwd}}"]', ''].join('\n')
    );
    await expect(
      openTask(root, 'demo', { dryRun: true, terminal: 'gnome-terminal', userConfigEnv: envFor(configDir), probe: probe(['/usr/bin/gnome-terminal']) })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Coding agent arguments cannot contain placeholders.' });
  });

  it('fails closed when the terminal or agent executable is missing', async () => {
    const { root, configDir } = await makeTaskFixture();
    await expect(
      openTask(root, 'demo', {
        terminal: 'gnome-terminal',
        dryRun: true,
        userConfigEnv: envFor(configDir),
        probe: probe([])
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Terminal executable was not found on PATH.' });

    await expect(
      openTask(root, 'demo', {
        terminal: 'gnome-terminal',
        agent: 'codex',
        dryRun: true,
        userConfigEnv: envFor(configDir),
        probe: probe(['/usr/bin/gnome-terminal'])
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Coding agent executable was not found on PATH.' });
  });

  it('picks a default terminal and honors user config default and custom entries', async () => {
    const { root, taskRoot, configDir } = await makeTaskFixture();
    // No --terminal: falls back to the first available builtin from the probe.
    const auto = await openTask(root, 'demo', {
      dryRun: true,
      userConfigEnv: envFor(configDir),
      probe: probe(['/usr/bin/konsole'])
    });
    expect(auto.terminal.id).toBe('konsole');

    // launch.yaml default + mode + a custom terminal that runs an agent.
    await fs.writeFile(
      path.join(configDir, 'launch.yaml'),
      [
        'schema_version: 1',
        'terminal:',
        '  default: myterm',
        '  mode: window',
        'custom_terminals:',
        '  myterm:',
        '    executable: myterm',
        '    window_args: ["--cd", "{{cwd}}", "{{command}}"]',
        'custom_agents:',
        '  local-cli:',
        '    executable: local-cli',
        '    args: ["chat"]',
        '  argless-cli:',
        '    executable: argless-cli',
        ''
      ].join('\n')
    );
    const custom = await openTask(root, 'demo', {
      agent: 'local-cli',
      dryRun: true,
      userConfigEnv: envFor(configDir),
      probe: probe(['/usr/bin/myterm', '/usr/bin/local-cli'])
    });
    expect(custom.terminal.id).toBe('myterm');
    expect(custom.terminal.source).toBe('custom');
    expect(custom.requestedMode).toBe('window');
    expect(custom.agent?.id).toBe('local-cli');
    expect(custom.invocation.args).toEqual(['--cd', taskRoot, '/usr/bin/local-cli', 'chat']);
  });

  it('spawns for real with the default detached spawner and probe, returning a pid', async () => {
    const { root, configDir } = await makeTaskFixture();
    // Register a custom terminal mapped to the real `true` binary. window_args
    // carries the cwd inline (so invocation.cwd is null) and no {{command}} is
    // present, so `true` runs to completion without opening any GUI while the real
    // default spawner and default executable probe are exercised.
    await fs.writeFile(
      path.join(configDir, 'launch.yaml'),
      ['schema_version: 1', 'custom_terminals:', '  truthy:', '    executable: "true"', '    window_args: ["{{cwd}}"]', ''].join('\n')
    );
    // No probe and no spawnDetached: both defaults run. The injected env provides a
    // PATH that contains the real `true` binary location.
    const result = await openTask(root, 'demo', {
      terminal: 'truthy',
      userConfigEnv: {
        platform: 'linux',
        homedir: '/home/x',
        env: { CHORA_CONFIG_HOME: configDir, PATH: '/usr/bin:/bin' }
      }
    });
    expect(result.launched).toBe(true);
    expect(result.invocation.cwd).toBeNull();
    expect(typeof result.pid === 'number' || result.pid === null).toBe(true);
  });

  it('propagates a real spawn failure from the default spawner as a launch error', async () => {
    const { root, configDir } = await makeTaskFixture();
    // A probe that "finds" a non-existent binary so resolution passes but the real
    // default spawner hits ENOENT and rejects.
    const bogus = '/nonexistent/chora-test-terminal';
    const bogusProbe: ExecutableProbe = {
      platform: 'linux',
      pathEnv: '/usr/bin',
      pathext: '.EXE',
      isExecutableFile: (candidate) => candidate === bogus,
      appBundleExists: () => false
    };
    await fs.writeFile(
      path.join(configDir, 'launch.yaml'),
      ['schema_version: 1', 'custom_terminals:', '  bogus:', `    executable: "${bogus}"`, '    window_args: ["{{cwd}}"]', '    cwd_via_spawn: true', ''].join('\n')
    );
    await expect(
      openTask(root, 'demo', {
        terminal: 'bogus',
        userConfigEnv: { platform: 'linux', homedir: '/home/x', env: { CHORA_CONFIG_HOME: configDir, PATH: '/usr/bin' } },
        probe: bogusProbe
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Failed to launch the terminal.' });
  });

  it('skips non-task, terminating, malformed, and symlinked entries and reports id/slug ambiguity', async () => {
    const { root, taskRoot, configDir } = await makeTaskFixture();
    const tasksDir = path.dirname(taskRoot);
    // A non-directory file in tasks/.
    await fs.writeFile(path.join(tasksDir, 'not-a-dir'), 'x');
    // A directory without a manifest.
    await fs.mkdir(path.join(tasksDir, 'task-empty-00000000'), { recursive: true });
    // A terminating sentinel is ignored.
    await fs.mkdir(path.join(tasksDir, 'task-demo-99999999.terminating-1', 'context'), { recursive: true });
    await fs.writeFile(path.join(tasksDir, 'task-demo-99999999.terminating-1', 'context', 'manifest.yaml'), 'schema_version: 3\n');
    // A directory whose manifest is malformed: not matchable by id/slug.
    await fs.mkdir(path.join(tasksDir, 'task-broken-11111111', 'context'), { recursive: true });
    await fs.writeFile(path.join(tasksDir, 'task-broken-11111111', 'context', 'manifest.yaml'), 'not: [valid');
    // A symlinked entry (even to a real task tree) is rejected outright: a normal
    // task root is a real directory.
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-outside-'));
    await fs.mkdir(path.join(outside, 'context'), { recursive: true });
    await fs.copyFile(path.join(taskRoot, 'context', 'manifest.yaml'), path.join(outside, 'context', 'manifest.yaml'));
    await fs.symlink(outside, path.join(tasksDir, 'task-linked-22222222'));

    const opts = {
      dryRun: true,
      terminal: 'gnome-terminal',
      userConfigEnv: envFor(configDir),
      probe: probe(['/usr/bin/gnome-terminal'])
    };
    // The real task still resolves cleanly past all the decoy entries.
    const ok = await openTask(root, 'demo', opts);
    expect(ok.taskRoot).toBe(taskRoot);

    // Duplicate the real task's manifest into a second active directory to force
    // slug (and id) ambiguity through the exact resolver.
    const dupDir = path.join(tasksDir, 'task-demo-dup00000', 'context');
    await fs.mkdir(dupDir, { recursive: true });
    await fs.copyFile(path.join(taskRoot, 'context', 'manifest.yaml'), path.join(dupDir, 'manifest.yaml'));
    await expect(openTask(root, 'demo', opts)).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Ambiguous task: demo' });
    // The shared id is also ambiguous.
    const id = path.basename(taskRoot).replace(/^task-demo-/, '');
    await expect(openTask(root, id, opts)).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: `Ambiguous task: ${id}` });
  });

  it('rejects a task entry whose name symlinks to a terminating sentinel or another active task', async () => {
    const { root, taskRoot, configDir } = await makeTaskFixture();
    const tasksDir = path.dirname(taskRoot);
    const opts = {
      dryRun: true,
      terminal: 'gnome-terminal',
      userConfigEnv: envFor(configDir),
      probe: probe(['/usr/bin/gnome-terminal'])
    };

    // A retired (terminating) task tree, aliased by a normal-looking symlink name.
    const retired = path.join(tasksDir, 'task-retired-deadbeef.terminating-1');
    await fs.mkdir(path.join(retired, 'context'), { recursive: true });
    await fs.copyFile(path.join(taskRoot, 'context', 'manifest.yaml'), path.join(retired, 'context', 'manifest.yaml'));
    await fs.symlink(retired, path.join(tasksDir, 'task-alias-deadbeef'));
    // The alias must not be openable by its normal name: symlinked entries are rejected.
    await expect(openTask(root, 'task-alias-deadbeef', opts)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Task not found: task-alias-deadbeef'
    });

    // A normal-named symlink aliasing another active task must not create a
    // duplicate active entry; the real task still resolves by directory name.
    await fs.symlink(taskRoot, path.join(tasksDir, 'task-alias-active'));
    const stillOk = await openTask(root, path.basename(taskRoot), opts);
    expect(stillOk.taskRoot).toBe(taskRoot);
    await expect(openTask(root, 'task-alias-active', opts)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Task not found: task-alias-active'
    });
  });

  it('rejects a tasks/ directory that symlinks outside the agent root', async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-esc-cfg-'));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-esc-root-'));
    // Point <root>/tasks at a real directory outside the root that holds a task.
    const externalTasks = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-esc-ext-'));
    const externalTask = path.join(externalTasks, 'task-escape-00000000', 'context');
    await fs.mkdir(externalTask, { recursive: true });
    await fs.writeFile(path.join(externalTask, 'manifest.yaml'), 'schema_version: 3\n');
    await fs.symlink(externalTasks, path.join(root, 'tasks'));

    await expect(
      openTask(root, 'task-escape-00000000', { dryRun: true, userConfigEnv: envFor(configDir), probe: probe([]) })
    ).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Task directory is not contained in this agent root.' });
  });

  it.each(['63429931', 'a1b2c3d4'])('reports id/slug cross-namespace collision as ambiguous for id %s', async (id) => {
    const { root, taskRoot, configDir } = await makeTaskFixture();
    const tasksDir = path.dirname(taskRoot);
    // Fix both numeric-only and hexadecimal ids rather than depending on the
    // randomly generated id to exercise YAML's scalar type inference.
    const manifestPath = path.join(taskRoot, 'context', 'manifest.yaml');
    const manifest = (await fs.readFile(manifestPath, 'utf8')).replace(/id: .*/, `id: ${JSON.stringify(id)}`);
    await fs.writeFile(manifestPath, manifest);
    // Build a second active task whose slug equals the first task's id. Copy the
    // real manifest and rewrite task.slug/task.id so it is a distinct valid task.
    const rewritten = manifest
      .replace(/slug: .*/, `slug: ${JSON.stringify(id)}`)
      .replace(/id: .*/, 'id: "ffffffff"');
    const otherDir = path.join(tasksDir, 'task-other-ffffffff', 'context');
    await fs.mkdir(otherDir, { recursive: true });
    await fs.writeFile(path.join(otherDir, 'manifest.yaml'), rewritten);

    const opts = { dryRun: true, terminal: 'gnome-terminal', userConfigEnv: envFor(configDir), probe: probe(['/usr/bin/gnome-terminal']) };
    // Selector `id` matches task A by id and task B by slug — must be ambiguous,
    // not silently resolved to A.
    await expect(openTask(root, id, opts)).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: `Ambiguous task: ${id}` });
  });

  it('reports no tasks directory as task not found', async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-empty-'));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-emptyroot-'));
    await expect(
      openTask(root, 'demo', { dryRun: true, userConfigEnv: envFor(configDir), probe: probe([]) })
    ).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Task not found: demo' });
  });

  it('opens a task in cmux via the imperative launcher branch', async () => {
    const { root, taskRoot, configDir } = await makeTaskFixture();
    const workspaceName = path.basename(taskRoot);
    const ok = (stdout: string): RunResult => ({ stdout, stderr: '', status: 0 });
    const seen: string[][] = [];
    const cmuxRunner: TerminalRunner = (_exe, args) => {
      seen.push(args);
      const rest = args.filter((a) => a !== '--json');
      if (rest[0] === 'server') {
        return ok('{}');
      }
      if (rest[0] === 'workspace' && rest[1] === 'list') {
        // cmux workspaces have no filesystem path, so the task binds by name.
        return ok(
          JSON.stringify([
            { id: 'ws_other', name: 'unrelated', index: 0, focused: true, session_id: 'main' },
            { id: 'ws_task', name: workspaceName, index: 1, focused: false, session_id: 'main' }
          ])
        );
      }
      return ok(JSON.stringify({ value: { kind: 'terminal', terminal_id: 'term_7' } }));
    };
    const linuxEnv = {
      platform: 'linux' as NodeJS.Platform,
      homedir: '/home/x',
      env: { CHORA_CONFIG_HOME: configDir, PATH: '/usr/bin' }
    };
    const result = await openTask(root, 'demo', {
      terminal: 'cmux',
      agent: 'cc',
      userConfigEnv: linuxEnv,
      probe: probe(['/usr/bin/cmux', '/usr/bin/claude']),
      terminalRunners: { cmux: cmuxRunner }
    });
    expect(result.terminal.id).toBe('cmux');
    expect(result.terminal.source).toBe('builtin');
    expect(result.terminal.executable).toBe('cmux');
    expect(result.launchMode).toBe('agent');
    expect(result).not.toHaveProperty('orca');
    expect(section(result, 'cmux')?.session).toBeNull();
    expect(section(result, 'cmux')?.workspace).toEqual({ id: 'ws_task', name: workspaceName, created: false });
    expect(section(result, 'cmux')?.terminalHandle).toBe('term_7');
    // An agent launch uses `workspace <id> run` with a discrete argv, never a
    // serialized command string.
    expect(result.invocation.args).toEqual([
      '--json',
      'workspace',
      'ws_task',
      'run',
      '--cwd',
      taskRoot,
      '--',
      '/usr/bin/claude'
    ]);
    expect(result.invocation.cwd).toBe(taskRoot);
    expect(section(result, 'cmux')?.steps.map((step: { ran: boolean }) => step.ran)).toEqual([true, true, true, true]);
    expect(result.launched).toBe(true);
    expect(result.pid).toBeNull();

    // A terminal-only open uses `tab create terminal` instead, because `run`
    // requires an explicit argv.
    const terminalOnly = await openTask(root, 'demo', {
      terminal: 'cmux',
      mode: 'window',
      userConfigEnv: linuxEnv,
      probe: probe(['/usr/bin/cmux']),
      terminalRunners: { cmux: cmuxRunner }
    });
    expect(terminalOnly.invocation.args).toEqual([
      '--json',
      'tab',
      'create',
      'terminal',
      '--workspace',
      'ws_task',
      '--cwd',
      taskRoot
    ]);
    // window mode falls back to a tab with a reported reason.
    expect(terminalOnly.requestedMode).toBe('window');
    expect(terminalOnly.actualMode).toBe('tab');
    expect(terminalOnly.fallbackReason).toBe('cmux-creates-tabs-only');

    // A dry-run stops after the read-only steps and never creates the terminal.
    const before = seen.length;
    const plan = await openTask(root, 'demo', {
      terminal: 'cmux',
      dryRun: true,
      userConfigEnv: linuxEnv,
      probe: probe(['/usr/bin/cmux']),
      terminalRunners: { cmux: cmuxRunner }
    });
    expect(plan.launched).toBe(false);
    expect(seen.slice(before).map((args) => args.filter((a) => a !== '--json')[0])).toEqual(['server', 'workspace']);
    expect(section(plan, 'cmux')?.steps.map((step: { ran: boolean }) => step.ran)).toEqual([true, true, false, false]);
  });

  it('surfaces a cmux launcher failure instead of reporting a launch', async () => {
    const { root, configDir } = await makeTaskFixture();
    // Exit 3 is cmux's "server unavailable"; chora refuses to start a headless
    // session whose tabs nobody could see.
    const cmuxRunner: TerminalRunner = () => ({
      stdout: JSON.stringify({ code: 'server.unavailable' }),
      stderr: '',
      status: 3
    });
    await expect(
      openTask(root, 'demo', {
        terminal: 'cmux',
        userConfigEnv: envFor(configDir),
        probe: probe(['/usr/bin/cmux']),
        terminalRunners: { cmux: cmuxRunner }
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'The cmux server is not running.' });
  });

  it('lets a custom terminal named cmux override the built-in launcher and lists cmux for unknown names', async () => {
    const { root, taskRoot, configDir } = await makeTaskFixture();
    // The custom-first rule applies to the built-in cmux launcher exactly as it does to a plugin launcher.
    await fs.writeFile(
      path.join(configDir, 'launch.yaml'),
      ['schema_version: 1', 'custom_terminals:', '  cmux:', '    executable: my-cmux', '    window_args: ["--cd", "{{cwd}}"]', ''].join('\n')
    );
    const overridden = await openTask(root, 'demo', {
      terminal: 'cmux',
      dryRun: true,
      userConfigEnv: envFor(configDir),
      probe: probe(['/usr/bin/my-cmux'])
    });
    expect(overridden.terminal.source).toBe('custom');
    expect(section(overridden, 'cmux')).toBeNull();
    expect(overridden).not.toHaveProperty('orca');
    expect(overridden.invocation.args).toEqual(['--cd', taskRoot]);

    // An unknown terminal reports cmux among the available names.
    await expect(
      openTask(root, 'demo', { terminal: 'nope', dryRun: true, userConfigEnv: envFor(configDir), probe: probe([]) })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', details: { available: expect.arrayContaining(['cmux']) } });
  });

  it('lists launch options from config for the given platform', () => {
    const options = listLaunchOptions(
      { custom_terminals: { zt: { executable: 'z', window_args: ['{{cwd}}'] } }, custom_agents: { za: { executable: 'z' } } },
      'linux'
    );
    expect(options.terminals).toContain('zt');
    expect(options.terminals).toContain('gnome-terminal');
    // cmux is a built-in imperative launcher and is always listed for discovery on every platform.
    expect(options.terminals).toContain('cmux');
    expect(options.agents).toContain('za');
    expect(options.agents).toContain('claude');
    // Empty config still returns builtin options, including the launcher.
    const empty = listLaunchOptions({}, 'darwin');
    expect(empty.terminals).toEqual(['cmux', 'iterm2', 'terminal-app']);
    expect(empty.agents).toContain('codex');
    // Even a platform with no builtin static adapters lists the launcher.
    expect(listLaunchOptions({}, 'freebsd').terminals).toEqual(['cmux']);
  });

  describe('with a registry-driven launcher set', () => {
    afterEach(() => resetDistribution());

    const fakeLauncher = (calls: string[]): TerminalLauncher => ({
      id: 'fake',
      resultKey: 'fakeSection',
      available: () => true,
      resolveMode: (requested) => ({ requestedMode: requested, actualMode: 'tab', fallbackReason: 'fake-tabs-only' }),
      async launch(context) {
        calls.push(`${context.taskRoot}|${context.cwd}|${String(context.command)}|${context.dryRun}|${context.runner ? 'runner' : 'no-runner'}`);
        return {
          terminal: { executable: 'fake-cli', executablePath: '/usr/bin/fake-cli' },
          invocation: { executable: '/usr/bin/fake-cli', args: ['go'], cwd: context.cwd },
          launched: true,
          pid: 4242,
          section: { hello: 'world' }
        };
      }
    });
    const fakePlugin = (calls: string[]): Plugin => ({ apiVersion: 1, name: 'fake-plugin', version: '1.0.0', terminalLaunchers: [fakeLauncher(calls)] });

    it('opens through a plugin launcher, reports its section and null for every launcher that did not run', async () => {
      const { root, taskRoot, configDir } = await makeTaskFixture();
      const calls: string[] = [];
      setDistribution({ plugins: [fakePlugin(calls)] });
      const runner: TerminalRunner = () => ({ stdout: '', stderr: '', status: 0 });
      const result = await openTask(root, 'demo', {
        terminal: 'fake', agent: 'cc', userConfigEnv: envFor(configDir), probe: probe(['/usr/bin/claude']), terminalRunners: { fake: runner }
      });
      expect(calls).toEqual([`${taskRoot}|${taskRoot}|/usr/bin/claude|false|runner`]);
      expect(result).toMatchObject({
        terminal: { id: 'fake', source: 'builtin', executable: 'fake-cli', executablePath: '/usr/bin/fake-cli' },
        requestedMode: 'tab', actualMode: 'tab', fallbackReason: 'fake-tabs-only',
        invocation: { executable: '/usr/bin/fake-cli', args: ['go'], cwd: taskRoot },
        launched: true, pid: 4242, cmux: null
      });
      expect(result.fakeSection).toEqual({ hello: 'world' });
      expect(Object.keys(result).filter((key) => !OPEN_RESULT_CORE_KEYS.includes(key))).toEqual(['fakeSection', 'cmux']);

      // A launcher that does not run leaves its key at null, and the others are unaffected by a missing runner.
      const dryStatic = await openTask(root, 'demo', { terminal: 'xterm', dryRun: true, userConfigEnv: envFor(configDir), probe: probe(['/usr/bin/xterm']) });
      expect(dryStatic.fakeSection).toBeNull();
      expect(dryStatic.cmux).toBeNull();
      const noRunner = await openTask(root, 'demo', { terminal: 'fake', dryRun: true, userConfigEnv: envFor(configDir), probe: probe([]) });
      expect(noRunner.launched).toBe(true);
      expect(calls[1]).toBe(`${taskRoot}|${taskRoot}|null|true|no-runner`);
    });

    it('lets a custom terminal with the launcher id win over it', async () => {
      const { root, taskRoot, configDir } = await makeTaskFixture();
      const calls: string[] = [];
      setDistribution({ plugins: [fakePlugin(calls)] });
      await fs.writeFile(
        path.join(configDir, 'launch.yaml'),
        ['schema_version: 1', 'custom_terminals:', '  fake:', '    executable: my-fake', '    window_args: ["--cd", "{{cwd}}"]', ''].join('\n')
      );
      const overridden = await openTask(root, 'demo', { terminal: 'fake', dryRun: true, userConfigEnv: envFor(configDir), probe: probe(['/usr/bin/my-fake']) });
      expect(overridden.terminal.source).toBe('custom');
      expect(overridden.fakeSection).toBeNull();
      expect(overridden.invocation.args).toEqual(['--cd', taskRoot]);
      expect(calls).toEqual([]);
    });

    it('fails a terminal no plugin provides as unknown, with the registry-derived list', async () => {
      const { root, configDir } = await makeTaskFixture();
      setDistribution({ plugins: [] });
      await expect(
        openTask(root, 'demo', { terminal: 'fake', dryRun: true, userConfigEnv: envFor(configDir), probe: probe(['/usr/bin/fake-cli']) })
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'Unknown terminal.',
        details: { terminal: 'fake', available: expect.not.arrayContaining(['fake']) }
      });
      expect(listLaunchOptions({}, 'darwin').terminals).toEqual(['cmux', 'iterm2', 'terminal-app']);
      const withoutPlugin = await openTask(root, 'demo', { terminal: 'xterm', dryRun: true, userConfigEnv: envFor(configDir), probe: probe(['/usr/bin/xterm']) });
      expect(withoutPlugin).not.toHaveProperty('fakeSection');
      expect(withoutPlugin.cmux).toBeNull();
    });

    it('keeps the core result keys in the reserved list', async () => {
      const { root, configDir } = await makeTaskFixture();
      const result = await openTask(root, 'demo', { terminal: 'xterm', dryRun: true, userConfigEnv: envFor(configDir), probe: probe(['/usr/bin/xterm']) });
      expect(Object.keys(result).filter((key) => key !== 'cmux').sort()).toEqual([...OPEN_RESULT_CORE_KEYS].sort());
    });
  });
});
