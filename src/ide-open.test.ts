import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listOwnProcs, openTaskInIde, type IdeOpenOptions, type IdeOpenResult, type RawProcess } from './ide-open.js';
import { writeManifest } from './manifest.js';
import { type RunOptions, type RunResult } from './shell.js';
import { workspaceFileName } from './templates.js';

type ManifestInput = Parameters<typeof writeManifest>[1];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UID = process.getuid?.() ?? 999_999;
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const VERSION_A = '1.2.3';
const VERSION_B = '2.0.0';
const PLATFORM_DIR = 'linux-x64';
// Real remote-cli --version output is three lines: version, 40-hex commit, arch.
const PROBE_TAIL_A = `${VERSION_A}\n${COMMIT_A}\nx64`;
const PROBE_NOT_RUN_EVIDENCE = { ran: false, status: null, outputTail: '' } as const;
const GUARD = 'Command is only available in WSL or inside a Visual Studio Code terminal.';
const CONNECT_ERROR = 'Unable to connect to VS Code server';
const OPEN_ERROR = 'Error when invoking the open command';

const tempDirs: string[] = [];
const socketClosers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(socketClosers.splice(0).map((close) => Promise.resolve(close()).catch(() => undefined)));
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// Task fixtures
// ---------------------------------------------------------------------------

interface TaskFixture {
  root: string;
  taskDir: string;
  manifest: ManifestInput;
  workspaceFile: string;
}

async function makeTaskFixture(options: {
  dirName?: string;
  workspaceName?: string | null;
  workspace?: 'file' | 'missing' | 'directory' | 'dangling';
  brokenManifest?: 'invalid-shape' | 'unparseable';
  noManifest?: boolean;
} = {}): Promise<TaskFixture> {
  const root = await tempDir('agent-ide-root-');
  const dirName = options.dirName ?? "task-demo 任务's aaaaaaaa";
  const taskDir = path.join(root, 'tasks', dirName);
  const manifest: ManifestInput = {
    schema_version: 3,
    task: {
      id: 'aaaaaaaa',
      slug: 'demo',
      workspace_name: options.workspaceName === undefined ? 'Demo Workspace' : options.workspaceName,
      created_at: '2026-09-24T00:00:00.000Z'
    },
    defaults: { freshness_window_seconds: 300 },
    repos: {}
  };
  if (!options.noManifest) {
    await fs.mkdir(path.join(taskDir, 'context'), { recursive: true });
    if (options.brokenManifest === 'unparseable') {
      await fs.writeFile(path.join(taskDir, 'context', 'manifest.yaml'), 'schema_version: [unterminated\n');
    } else if (options.brokenManifest === 'invalid-shape') {
      await fs.writeFile(path.join(taskDir, 'context', 'manifest.yaml'), 'schema_version: 99\n');
    } else {
      await writeManifest(taskDir, manifest);
    }
  }
  const workspaceFile = path.join(taskDir, workspaceFileName(manifest));
  if (options.brokenManifest === 'unparseable' || options.noManifest) {
    // No workspace file can be generated for an unreadable/absent manifest.
  } else if (options.workspace === 'directory') {
    await fs.mkdir(workspaceFile, { recursive: true });
  } else if (options.workspace === 'dangling') {
    await fs.symlink(path.join(taskDir, 'does-not-exist.code-workspace'), workspaceFile);
  } else if (options.workspace !== 'missing') {
    await fs.writeFile(workspaceFile, `${JSON.stringify({ folders: [{ name: 'task-context', path: '.' }] }, null, 2)}\n`);
  }
  return { root, taskDir, manifest, workspaceFile };
}

// ---------------------------------------------------------------------------
// Fake cursor-server install
// ---------------------------------------------------------------------------

interface InstallMutations {
  cli?: 'missing' | 'directory' | 'noexec' | 'unreadable';
  shim?: 'valid' | 'plain' | 'no-editor' | 'no-server-cli-ref';
  node?: 'missing' | 'directory' | 'noexec';
  serverCli?: 'missing' | 'directory';
  product?: 'valid' | 'missing' | 'invalid-json' | 'commit-mismatch' | 'empty-version' | 'numeric-version' | 'null-literal' | 'array-literal' | 'string-scalar' | 'number-scalar';
}

function shimContents(kind: NonNullable<InstallMutations['shim']>): string {
  switch (kind) {
    case 'plain':
      return '#!/bin/sh\nexit 0\n';
    case 'no-editor':
      return '#!/bin/sh\n# loads out/server-cli.js\n';
    case 'no-server-cli-ref':
      return '#!/bin/sh\n# editor verb only\n';
    default:
      return '#!/bin/sh\n# routes the editor verb through out/server-cli.js\n';
  }
}

async function makeInstall(home: string, commit: string, version: string, mutations: InstallMutations = {}): Promise<string> {
  const dir = path.join(home, '.cursor-server', 'bin', PLATFORM_DIR, commit);
  await fs.mkdir(path.join(dir, 'out'), { recursive: true });
  await fs.mkdir(path.join(dir, 'bin', 'remote-cli'), { recursive: true });
  await fs.writeFile(path.join(dir, 'out', 'server-main.js'), '// server main\n');

  if (mutations.product !== 'missing') {
    let contents: string;
    switch (mutations.product) {
      case 'invalid-json':
        contents = '{ not json';
        break;
      case 'commit-mismatch':
        contents = JSON.stringify({ commit: 'c'.repeat(40), version });
        break;
      case 'empty-version':
        contents = JSON.stringify({ commit, version: '' });
        break;
      case 'numeric-version':
        contents = JSON.stringify({ commit, version: 42 });
        break;
      case 'null-literal':
        contents = 'null';
        break;
      case 'array-literal':
        contents = '[]';
        break;
      case 'string-scalar':
        contents = '"scalar"';
        break;
      case 'number-scalar':
        contents = '42';
        break;
      default:
        contents = JSON.stringify({ commit, version });
    }
    await fs.writeFile(path.join(dir, 'product.json'), contents);
  }

  const nodePath = path.join(dir, 'node');
  if (mutations.node !== 'missing') {
    await fs.writeFile(nodePath, '#!/bin/sh\nexit 0\n');
    await fs.chmod(nodePath, mutations.node === 'noexec' ? 0o644 : 0o755);
  }
  if (mutations.node === 'directory') {
    await fs.rm(nodePath, { force: true });
    await fs.mkdir(nodePath);
  }

  const serverCliPath = path.join(dir, 'out', 'server-cli.js');
  if (mutations.serverCli === 'directory') {
    await fs.rm(serverCliPath, { force: true });
    await fs.mkdir(serverCliPath);
  } else if (mutations.serverCli === 'missing') {
    await fs.rm(serverCliPath, { force: true });
  } else {
    await fs.writeFile(serverCliPath, '// server cli entry point\n');
  }

  const cliPath = path.join(dir, 'bin', 'remote-cli', 'cursor');
  await fs.writeFile(cliPath, shimContents(mutations.shim ?? 'valid'));
  await fs.chmod(cliPath, mutations.cli === 'noexec' ? 0o644 : 0o755);
  if (mutations.cli === 'missing') {
    await fs.rm(cliPath, { force: true });
  } else if (mutations.cli === 'directory') {
    await fs.rm(cliPath, { force: true });
    await fs.mkdir(cliPath);
  } else if (mutations.cli === 'unreadable') {
    await fs.chmod(cliPath, 0o111);
  }
  return dir;
}

function installDir(home: string, commit: string): string {
  return path.join(home, '.cursor-server', 'bin', PLATFORM_DIR, commit);
}

function serverProc(pid: number, dir: string, extraArgs: string[] = []): RawProcess {
  return { pid, uid: UID, args: ['/fake/node', path.join(dir, 'out', 'server-main.js'), '--start-server', ...extraArgs] };
}

// ---------------------------------------------------------------------------
// Fake socket
// ---------------------------------------------------------------------------

async function makeSocket(parent: string): Promise<{ path: string; close: () => Promise<void> }> {
  const sockPath = path.join(parent, `ipc-${Math.random().toString(36).slice(2, 10)}.sock`);
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, resolve);
  });
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  socketClosers.push(close);
  return { path: sockPath, close };
}

// ---------------------------------------------------------------------------
// World: task + fake home + recording runner
// ---------------------------------------------------------------------------

interface RecordedCall {
  command: string;
  args: string[];
  options: RunOptions;
}

interface World {
  fixture: TaskFixture;
  home: string;
  installA: string;
  env: NodeJS.ProcessEnv;
  procs: RawProcess[];
  calls: RecordedCall[];
  versionResult: RunResult;
  openResult: RunResult | ((command: string, args: string[], options: RunOptions) => RunResult);
  runner: NonNullable<IdeOpenOptions['runner']>;
  attachSocket: () => Promise<string>;
}

async function makeWorld(mutations: InstallMutations = {}): Promise<World> {
  const fixture = await makeTaskFixture();
  const home = await tempDir('agent-ide-home-');
  const installA = await makeInstall(home, COMMIT_A, VERSION_A, mutations);
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    VSCODE_CLI_AUTHORITY: 'ssh-remote+dev-box',
    TERM_PROGRAM_VERSION: VERSION_A
  };
  const world: World = {
    fixture,
    home,
    installA,
    env,
    procs: [serverProc(100, installA)],
    calls: [],
    versionResult: { status: 0, stdout: `${PROBE_TAIL_A}\n`, stderr: '' },
    openResult: { status: 0, stdout: '', stderr: '' },
    runner: () => {
      throw new Error('runner placeholder replaced below');
    },
    attachSocket: async () => {
      const socket = await makeSocket(home);
      env.VSCODE_IPC_HOOK_CLI = socket.path;
      return socket.path;
    }
  };
  world.runner = (command, args, options) => {
    world.calls.push({ command, args, options });
    if (args[0] === '--version') {
      return world.versionResult;
    }
    return typeof world.openResult === 'function' ? world.openResult(command, args, options) : world.openResult;
  };
  return world;
}

async function openWith(
  world: World,
  options: {
    selector?: string;
    root?: string;
    dryRun?: boolean;
    ide?: string;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    currentUid?: number;
    runner?: IdeOpenOptions['runner'];
    listProcesses?: IdeOpenOptions['listProcesses'];
    procRoot?: string;
  } = {}
): Promise<IdeOpenResult> {
  return openTaskInIde(options.root ?? world.fixture.root, options.selector ?? path.basename(world.fixture.taskDir), {
    ide: options.ide ?? 'cursor',
    dryRun: options.dryRun ?? false,
    userConfigEnv: { platform: options.platform ?? 'linux', homedir: world.home, env: options.env ?? world.env },
    listProcesses: options.listProcesses ?? (async () => world.procs),
    procRoot: options.procRoot,
    currentUid: options.currentUid ?? UID,
    runner: options.runner ?? world.runner
  });
}

// ---------------------------------------------------------------------------
// Schema helper (Ajv 2020, external driver schemas registered as siblings)
// ---------------------------------------------------------------------------

async function assertOpenEnvelope(data: unknown, expectedValid = true): Promise<void> {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  for (const name of ['driver-request.schema.json', 'driver-response.schema.json', 'remote-open-data.schema.json']) {
    ajv.addSchema(JSON.parse(await fs.readFile(path.join(repoRoot, 'docs', 'json-schemas', name), 'utf8')));
  }
  const schema = JSON.parse(await fs.readFile(path.join(repoRoot, 'docs', 'json-schemas', 'open-result.schema.json'), 'utf8'));
  const validate = ajv.compile(schema);
  const envelope = { ok: true, command: 'open', data };
  expect(validate(envelope), JSON.stringify(validate.errors, null, 2)).toBe(expectedValid);
}

// ===========================================================================
// Input guards
// ===========================================================================

describe('openTaskInIde input guards', () => {
  it('rejects an unsupported --ide value before touching the filesystem', async () => {
    for (const ide of ['vscode', '', 'windsurf', 'Cursor']) {
      await expect(
        openTaskInIde('/definitely/missing/root', 'demo', {
          ide,
          userConfigEnv: { platform: 'linux', homedir: '/home/x', env: {} }
        })
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'Unsupported IDE.',
        details: { ide, supported: ['cursor'] }
      });
    }
  });

  it('rejects non-Linux platforms with the ide-unsupported-platform diagnosis', async () => {
    const fixture = await makeTaskFixture();
    for (const platform of ['darwin', 'win32'] as NodeJS.Platform[]) {
      await expect(
        openTaskInIde(fixture.root, 'demo', {
          ide: 'cursor',
          userConfigEnv: { platform, homedir: '/home/x', env: {} }
        })
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'In-session IDE open is only available on a Linux remote host.',
        details: { diagnosis: 'ide-unsupported-platform', platform }
      });
    }
  });

  it('reuses the shared local selector shape check for remote-like and UNC selectors', async () => {
    const fixture = await makeTaskFixture();
    for (const selector of [
      'ssh://host/path',
      'vscode-remote://x/y',
      'user@host:/srv/task',
      'host:relative',
      'h:/repo',
      '\\\\fileserver\\share\\task',
      '//fileserver/share/task'
    ]) {
      await expect(
        openTaskInIde(fixture.root, selector, {
          ide: 'cursor',
          userConfigEnv: { platform: 'linux', homedir: '/home/x', env: {} }
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Remote workspaces are out of scope.' });
    }
  });

  it('treats a Windows drive selector as local-shaped on win32 and remote-shaped on linux via the shared shape check', async () => {
    const { assertLocalSelectorShape } = await import('./open.js');
    expect(() => assertLocalSelectorShape('C:\\Users\\me\\task', 'win32')).not.toThrow();
    expect(() => assertLocalSelectorShape('C:\\Users\\me\\task', 'linux')).toThrow('Remote workspaces are out of scope.');
    // Through the IDE entry point the non-Linux platform guard fires before task resolution.
    const fixture = await makeTaskFixture();
    await expect(
      openTaskInIde(fixture.root, 'C:\\Users\\me\\task', {
        ide: 'cursor',
        userConfigEnv: { platform: 'win32', homedir: 'C:\\Users\\me', env: {} }
      })
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { diagnosis: 'ide-unsupported-platform', platform: 'win32' }
    });
  });

  it('fails task resolution for an unknown selector', async () => {
    const fixture = await makeTaskFixture();
    await expect(
      openTaskInIde(fixture.root, 'no-such-task', {
        ide: 'cursor',
        userConfigEnv: { platform: 'linux', homedir: '/home/x', env: {} }
      })
    ).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: expect.stringContaining('Task not found') });
  });

  it('surfaces manifest parse and schema failures after exact-directory resolution', async () => {
    const unparseable = await makeTaskFixture({ brokenManifest: 'unparseable' });
    await expect(
      openTaskInIde(unparseable.root, path.basename(unparseable.taskDir), {
        ide: 'cursor',
        userConfigEnv: { platform: 'linux', homedir: '/home/x', env: {} }
      })
    ).rejects.toThrow(); // YAML parse error propagates (same behavior as the local open branch)

    const invalidShape = await makeTaskFixture({ brokenManifest: 'invalid-shape' });
    await expect(
      openTaskInIde(invalidShape.root, path.basename(invalidShape.taskDir), {
        ide: 'cursor',
        userConfigEnv: { platform: 'linux', homedir: '/home/x', env: {} }
      })
    ).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });
});

// ===========================================================================
// Workspace file targeting
// ===========================================================================

describe('workspace file targeting', () => {
  it.each(['missing', 'directory', 'dangling'] as const)(
    'maps a %s workspace file to workspace-file-missing with the repair hint',
    async (kind) => {
      const fixture = await makeTaskFixture({ workspace: kind });
      await expect(
        openTaskInIde(fixture.root, path.basename(fixture.taskDir), {
          ide: 'cursor',
          userConfigEnv: { platform: 'linux', homedir: '/home/x', env: {} }
        })
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'The Cursor workspace file is missing from this task.',
        hint: expect.stringContaining('doctor <task> --repair'),
        details: { diagnosis: 'workspace-file-missing', workspacePath: fixture.workspaceFile }
      });
    }
  );

  it('maps a realpath failure on an existing regular workspace file to workspace-file-missing', async () => {
    const fixture = await makeTaskFixture();
    const nativeRealpath = fs.realpath;
    const spy = vi.spyOn(fs, 'realpath');
    spy.mockImplementation((target: Parameters<typeof fs.realpath>[0]) =>
      target === fixture.workspaceFile
        ? Promise.reject(Object.assign(new Error('stale'), { code: 'ESTALE' }))
        : nativeRealpath(target)
    );
    try {
      await expect(
        openTaskInIde(fixture.root, path.basename(fixture.taskDir), {
          ide: 'cursor',
          userConfigEnv: { platform: 'linux', homedir: '/home/x', env: {} }
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', details: { diagnosis: 'workspace-file-missing' } });
    } finally {
      spy.mockRestore();
    }
  });

  it('opens the canonical realpath through a /home-style alias with spaces and Unicode in the task path', async () => {
    const canonicalRoot = await tempDir('agent-ide-canonical-');
    const dirName = "task-demo 任务's aaaaaaaa";
    const canonicalTask = path.join(canonicalRoot, 'tasks', dirName);
    const manifest: ManifestInput = {
      schema_version: 3,
      task: { id: 'aaaaaaaa', slug: 'demo', workspace_name: 'Demo Workspace', created_at: '2026-09-24T00:00:00.000Z' },
      defaults: { freshness_window_seconds: 300 },
      repos: {}
    };
    await writeManifest(canonicalTask, manifest);
    const workspaceName = workspaceFileName(manifest);
    await fs.writeFile(path.join(canonicalTask, workspaceName), '{}\n');
    const aliasBase = await tempDir('agent-ide-alias-');
    const aliasHome = path.join(aliasBase, 'home');
    await fs.symlink(canonicalRoot, aliasHome);
    const world = await makeWorld();
    await world.attachSocket();
    const result = await openWith(world, { root: aliasHome, dryRun: true });
    expect(result.logicalTaskRoot).toBe(path.join(aliasHome, 'tasks', dirName));
    expect(result.taskRoot).toBe(canonicalTask);
    expect(result.workspaceFile).toBe(path.join(canonicalTask, workspaceName));
    expect(result.workspaceFile).toContain("task-demo 任务's");
    expect(result.workspaceFile).toBe(await fs.realpath(result.workspaceFile));
    expect(result.invocation?.args[2]).toBe(result.workspaceFile);
  });

  it('uses the ASCII slug-derived workspace filename when the workspace display name is CJK', async () => {
    const fixture = await makeTaskFixture({ workspaceName: '修复 demo activity' });
    expect(path.basename(fixture.workspaceFile)).toBe('demo.code-workspace');
    const world = await makeWorld();
    world.fixture = fixture;
    world.env.VSCODE_IPC_HOOK_CLI = undefined;
    const result = await openWith(world, { dryRun: true, env: { TERM_PROGRAM_VERSION: VERSION_A } });
    expect(result.workspaceFile).toBe(fixture.workspaceFile);
    expect(path.basename(result.workspaceFile)).toBe('demo.code-workspace');
  });
});

// ===========================================================================
// listOwnProcs over a fake /proc tree
// ===========================================================================

describe('listOwnProcs fake /proc scanning', () => {
  it('returns an empty list when /proc cannot be read', async () => {
    const missing = path.join(await tempDir('agent-ide-proc-'), 'does-not-exist');
    await expect(listOwnProcs(missing, UID)).resolves.toEqual([]);
  });

  it('skips non-numeric entries, foreign-uids, vanished dirs and unreadable cmdlines', async () => {
    const procRoot = await tempDir('agent-ide-proc-');
    await fs.mkdir(path.join(procRoot, 'self')); // non-numeric
    await fs.mkdir(path.join(procRoot, '4242')); // owned by the test uid; foreign-uid filtering is proven via the UID+1 scan below
    await fs.writeFile(path.join(procRoot, '4242', 'cmdline'), ['/srv/server', '--start-server'].join('\0') + '\0');
    await fs.mkdir(path.join(procRoot, '300')); // no cmdline: vanishes between readdir and read
    const keptDir = path.join(procRoot, '301');
    await fs.mkdir(keptDir);
    await fs.writeFile(path.join(keptDir, 'cmdline'), ['/usr/bin/node', 'srv.js', '--start-server'].join('\0') + '\0');
    await fs.mkdir(path.join(procRoot, '302'));
    await fs.writeFile(path.join(procRoot, '302', 'cmdline'), '\0'); // empty cmdline still lists
    await fs.writeFile(path.join(procRoot, '303'), ''); // regular file: cmdline read fails ENOTDIR
    const procs = await listOwnProcs(procRoot, UID);
    expect(procs.sort((a, b) => a.pid - b.pid)).toEqual([
      { pid: 301, uid: UID, args: ['/usr/bin/node', 'srv.js', '--start-server'] },
      { pid: 302, uid: UID, args: [] },
      { pid: 4242, uid: UID, args: ['/srv/server', '--start-server'] }
    ]);
    // With a different current uid every fixture entry is filtered out.
    const foreign = await listOwnProcs(procRoot, UID + 1);
    expect(foreign).toEqual([]);
  });

  it('treats an entry whose lstat vanishes as no candidate', async () => {
    const procRoot = await tempDir('agent-ide-proc-');
    await fs.mkdir(path.join(procRoot, '501'));
    await fs.writeFile(path.join(procRoot, '501', 'cmdline'), 'node\0');
    await fs.mkdir(path.join(procRoot, '502'));
    await fs.writeFile(path.join(procRoot, '502', 'cmdline'), 'node\0');
    const nativeLstat = fs.lstat;
    const spy = vi.spyOn(fs, 'lstat');
    spy.mockImplementation((target: Parameters<typeof fs.lstat>[0]) =>
      String(target).endsWith(`${path.sep}501`)
        ? Promise.reject(Object.assign(new Error('vanished'), { code: 'ENOENT' }))
        : nativeLstat(target)
    );
    await expect(listOwnProcs(procRoot, UID)).resolves.toEqual([{ pid: 502, uid: UID, args: ['node'] }]);
    spy.mockRestore();
  });
});

// ===========================================================================
// Server discovery
// ===========================================================================

describe('cursor-server discovery', () => {
  it('ignores non-server processes, non-matching cmdlines and script paths that fail realpath', async () => {
    const world = await makeWorld();
    const validPath = path.join(world.installA, 'out', 'server-main.js');
    world.procs = [
      { pid: 1, uid: UID, args: ['/bin/sleep', '10'] },
      { pid: 2, uid: UID, args: ['/fake/node', validPath] }, // no --start-server
      { pid: 3, uid: UID, args: ['/fake/node', '--start-server'] }, // no script arg
      { pid: 4, uid: UID, args: ['/fake/node', '/opt/foo/out/server-main.js', '--start-server'] }, // regex miss
      {
        pid: 5,
        uid: UID,
        args: [
          '/fake/node',
          path.join(world.home, '.cursor-server', 'bin', PLATFORM_DIR, 'f'.repeat(40), 'out', 'server-main.js'),
          '--start-server'
        ]
      }, // 40-hex commit matches SERVER_MAIN_RE but the install was never created: realpath rejects
      serverProc(6, world.installA) // the only real candidate
    ];
    const result = await openWith(world, { dryRun: true, env: { TERM_PROGRAM_VERSION: VERSION_A } });
    expect(result.channel.servers).toHaveLength(1);
    expect(result.channel.servers[0]).toMatchObject({ commit: COMMIT_A, version: VERSION_A, installDir: world.installA });
    expect(result.channel.servers[0].pids).toEqual([6]);
    expect(result.channel.reason).toBe('no-ipc-hook');
  });

  it.each([
    ['missing', 'product.json absent'],
    ['invalid-json', 'product.json unparsable'],
    ['commit-mismatch', 'product commit does not match the path'],
    ['empty-version', 'product version is empty'],
    ['numeric-version', 'product version is not a string']
  ] as const)('lists an install with %s as invalid and never picks it (%s)', async (product, _description) => {
    const world = await makeWorld({ product });
    const result = await openWith(world, { dryRun: true, env: {} });
    expect(result.channel.servers).toEqual([]);
    expect(result.channel.invalidInstalls).toEqual([world.installA]);
    expect(result.channel.reason).toBe('no-ipc-hook');
  });

  it('merges realpath aliases of the same install into one server with sorted pids', async () => {
    const world = await makeWorld();
    const aliasBase = await tempDir('agent-ide-server-alias-');
    const aliasHome = path.join(aliasBase, 'home-alias');
    await fs.symlink(world.home, aliasHome);
    const aliasInstall = installDir(aliasHome, COMMIT_A);
    world.procs = [serverProc(24810, aliasInstall), serverProc(24933, world.installA)];
    const result = await openWith(world, {
      dryRun: true,
      env: { TERM_PROGRAM_VERSION: VERSION_A, VSCODE_CLI_AUTHORITY: 'ssh-remote+dev-box' }
    });
    expect(result.channel.servers).toHaveLength(1);
    expect(result.channel.servers[0]).toMatchObject({ commit: COMMIT_A, installDir: world.installA, pids: [24810, 24933] });
  });

  it('sorts multiple discovered servers by install directory', async () => {
    const world = await makeWorld();
    const installB = await makeInstall(world.home, COMMIT_B, VERSION_B);
    world.procs = [serverProc(200, installB), serverProc(100, world.installA)];
    const result = await openWith(world, { dryRun: true, env: {} });
    expect(result.channel.servers.map((server) => server.commit)).toEqual([COMMIT_A, COMMIT_B]);
  });
});

// ===========================================================================
// invalidInstalls diagnostics
// ===========================================================================

describe('invalid cursor-server install diagnostics', () => {
  it('keeps a valid pinned server available while listing sorted broken canonical dirs, deduplicated through realpath aliases', async () => {
    const world = await makeWorld();
    // Two corrupted same-user installs: an unparsable product.json and a missing product.json.
    const brokenB = await makeInstall(world.home, COMMIT_B, VERSION_B, { product: 'invalid-json' });
    const commitC = 'c'.repeat(40);
    const brokenC = await makeInstall(world.home, commitC, VERSION_B, { product: 'missing' });
    // A /home-style alias into the same broken B install merges onto the canonical dir once.
    const aliasBase = await tempDir('agent-ide-invalid-alias-');
    const aliasHome = path.join(aliasBase, 'home-alias');
    await fs.symlink(world.home, aliasHome);
    world.procs.push(
      serverProc(200, brokenB),
      serverProc(201, installDir(aliasHome, COMMIT_B)),
      serverProc(202, brokenC)
    );
    await world.attachSocket();
    const result = await openWith(world, {
      dryRun: true,
      env: {
        VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI,
        TERM_PROGRAM_VERSION: VERSION_A,
        VSCODE_CLI_AUTHORITY: 'ssh-remote+dev-box'
      }
    });
    expect(result.channel.state).toBe('available');
    expect(result.channel.matched).toMatchObject({
      commit: COMMIT_A,
      version: VERSION_A,
      installDir: world.installA,
      pids: [100]
    });
    expect(result.channel.servers).toHaveLength(1);
    expect(result.channel.servers[0]).toMatchObject({ commit: COMMIT_A });
    // Canonical dirs only (the alias path never appears), sorted lexicographically (b* before c*).
    expect(result.channel.invalidInstalls).toEqual([brokenB, brokenC]);
    await assertOpenEnvelope(result);
  });

  it('reports no-running-server with empty servers but still lists every broken canonical dir on a dry run', async () => {
    const world = await makeWorld({ product: 'commit-mismatch' });
    const brokenB = await makeInstall(world.home, COMMIT_B, VERSION_B, { product: 'missing' });
    world.procs.push(serverProc(200, brokenB));
    await world.attachSocket();
    const result = await openWith(world, { dryRun: true });
    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'no-running-server', servers: [] });
    expect(result.channel.invalidInstalls).toEqual([world.installA, brokenB]);
    await assertOpenEnvelope(result);
  });

  it('carries the same sorted invalidInstalls in the ide-channel-unavailable error details on a real run', async () => {
    const world = await makeWorld({ product: 'empty-version' });
    const brokenB = await makeInstall(world.home, COMMIT_B, VERSION_B, { product: 'numeric-version' });
    world.procs.push(serverProc(200, brokenB));
    await world.attachSocket();
    await expect(openWith(world)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'No usable Cursor IDE channel is available in this session.',
      details: {
        diagnosis: 'ide-channel-unavailable',
        reason: 'no-running-server',
        foundServers: [],
        invalidInstalls: [world.installA, brokenB],
        versionProbe: PROBE_NOT_RUN_EVIDENCE
      }
    });
    // No version probe or editor call is spawned while every install is invalid.
    expect(world.calls).toEqual([]);
  });
});

// ===========================================================================
// IPC hook tri-state
// ===========================================================================

describe('VSCODE_IPC_HOOK_CLI checks', () => {
  it('reports no-ipc-hook when the env var is absent or whitespace while still discovering servers', async () => {
    const world = await makeWorld();
    const absent = await openWith(world, { dryRun: true, env: {} });
    expect(absent.channel).toMatchObject({ state: 'unavailable', reason: 'no-ipc-hook', ipcHook: null });
    expect(absent.channel.servers).toHaveLength(1);
    const blank = await openWith(world, { dryRun: true, env: { VSCODE_IPC_HOOK_CLI: '   ' } });
    expect(blank.channel).toMatchObject({ state: 'unavailable', reason: 'no-ipc-hook', ipcHook: null });
  });

  it('reports ipc-hook-not-a-socket for a missing path or a non-socket file', async () => {
    const world = await makeWorld();
    const missing = await openWith(world, {
      dryRun: true,
      env: { VSCODE_IPC_HOOK_CLI: path.join(world.home, 'gone.sock') }
    });
    expect(missing.channel).toMatchObject({ state: 'unavailable', reason: 'ipc-hook-not-a-socket' });
    const file = path.join(world.home, 'regular.sock');
    await fs.writeFile(file, 'not a socket\n');
    const notSocket = await openWith(world, { dryRun: true, env: { VSCODE_IPC_HOOK_CLI: file } });
    expect(notSocket.channel).toMatchObject({ state: 'unavailable', reason: 'ipc-hook-not-a-socket' });
  });

  it('reports ipc-hook-wrong-owner for a socket owned by another uid', async () => {
    const world = await makeWorld();
    const sock = await world.attachSocket();
    const result = await openWith(world, { dryRun: true, currentUid: UID + 1 });
    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'ipc-hook-wrong-owner', ipcHook: sock });
  });
});

// ===========================================================================
// TERM_PROGRAM_VERSION pinning
// ===========================================================================

describe('server pinning via TERM_PROGRAM_VERSION', () => {
  async function twoServerWorld(): Promise<World> {
    const world = await makeWorld();
    const installB = await makeInstall(world.home, COMMIT_B, VERSION_B);
    world.procs = [serverProc(200, installB), serverProc(100, world.installA)];
    return world;
  }

  it('pins exactly one matching server', async () => {
    const world = await twoServerWorld();
    await world.attachSocket();
    // The probe executes against the B install, so it must advertise B's identity.
    world.versionResult = { status: 0, stdout: `${VERSION_B}\n${COMMIT_B}\nx64\n`, stderr: '' };
    const result = await openWith(world, { dryRun: true, env: { VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI, TERM_PROGRAM_VERSION: VERSION_B } });
    expect(result.channel.reason).toBeNull();
    expect(result.channel.state).toBe('available');
    expect(result.channel.matched).toMatchObject({ version: VERSION_B, commit: COMMIT_B });
    expect(result.channel.versionProbe).toEqual({ ran: true, status: 0, outputTail: `${VERSION_B}\n${COMMIT_B}\nx64` });
  });

  it('reports session-version-not-running when the pin matches nothing or more than one', async () => {
    const world = await twoServerWorld();
    await world.attachSocket();
    const noMatch = await openWith(world, {
      dryRun: true,
      env: { VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI, TERM_PROGRAM_VERSION: '9.9.9' }
    });
    expect(noMatch.channel).toMatchObject({ state: 'unavailable', reason: 'session-version-not-running', matched: null });

    const installB2 = await makeInstall(world.home, 'c'.repeat(40), VERSION_B);
    world.procs.push(serverProc(300, installB2));
    const twoMatches = await openWith(world, {
      dryRun: true,
      env: { VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI, TERM_PROGRAM_VERSION: VERSION_B }
    });
    expect(twoMatches.channel).toMatchObject({ state: 'unavailable', reason: 'session-version-not-running' });
  });

  it('uses the only server without a pin but refuses multiple unpinned servers', async () => {
    const world = await makeWorld();
    await world.attachSocket();
    const single = await openWith(world, { dryRun: true, env: { VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI } });
    expect(single.channel).toMatchObject({ state: 'available', reason: null, termProgramVersion: null });

    const two = await twoServerWorld();
    await two.attachSocket();
    const ambiguous = await openWith(two, { dryRun: true, env: { VSCODE_IPC_HOOK_CLI: two.env.VSCODE_IPC_HOOK_CLI } });
    expect(ambiguous.channel).toMatchObject({ state: 'ambiguous', reason: 'multiple-running-servers', matched: null });
    expect(ambiguous.channel.servers).toHaveLength(2);
  });

  it('reports no-running-server with a valid hook but zero candidates', async () => {
    const world = await makeWorld();
    world.procs = [];
    await world.attachSocket();
    const result = await openWith(world, { dryRun: true });
    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'no-running-server', servers: [] });
  });
});

// ===========================================================================
// Bundled remote-cli verification
// ===========================================================================

describe('bundled remote-cli verification', () => {
  async function unavailableWith(mutations: InstallMutations): Promise<IdeOpenResult> {
    const world = await makeWorld(mutations);
    await world.attachSocket();
    return openWith(world, { dryRun: true });
  }

  it('reports remote-cli-missing when the shim is absent or not a regular file', async () => {
    const missing = await unavailableWith({ cli: 'missing' });
    expect(missing.channel).toMatchObject({ state: 'unavailable', reason: 'remote-cli-missing' });
    expect(missing.channel.matched).toMatchObject({ commit: COMMIT_A });
    const directory = await unavailableWith({ cli: 'directory' });
    expect(directory.channel).toMatchObject({ state: 'unavailable', reason: 'remote-cli-missing' });
  });

  it('reports remote-cli-not-executable without the execute bit', async () => {
    const result = await unavailableWith({ cli: 'noexec' });
    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'remote-cli-not-executable' });
  });

  it('reports node-missing for an absent, non-file or non-executable bundled node', async () => {
    const absent = await unavailableWith({ node: 'missing' });
    expect(absent.channel).toMatchObject({ state: 'unavailable', reason: 'node-missing' });
    const directory = await unavailableWith({ node: 'directory' });
    expect(directory.channel).toMatchObject({ state: 'unavailable', reason: 'node-missing' });
    const noexec = await unavailableWith({ node: 'noexec' });
    expect(noexec.channel).toMatchObject({ state: 'unavailable', reason: 'node-missing' });
  });

  it('reports server-cli-missing for an absent or non-file out/server-cli.js', async () => {
    const missing = await unavailableWith({ serverCli: 'missing' });
    expect(missing.channel).toMatchObject({ state: 'unavailable', reason: 'server-cli-missing' });
    const directory = await unavailableWith({ serverCli: 'directory' });
    expect(directory.channel).toMatchObject({ state: 'unavailable', reason: 'server-cli-missing' });
  });

  it('reports remote-cli-missing when the shim file cannot be read', async () => {
    const result = await unavailableWith({ cli: 'unreadable' });
    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'remote-cli-missing' });
  });

  it('reports editor-verb-unsupported when the shim does not route editor to server-cli.js', async () => {
    for (const shim of ['plain', 'no-editor', 'no-server-cli-ref'] as const) {
      const result = await unavailableWith({ shim });
      expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'editor-verb-unsupported' });
    }
  });

  it('fails the channel on non-zero, empty or guarded --version probes and records the probe evidence', async () => {
    const cases: Array<[string, RunResult, { status: number | null; outputTail: string }]> = [
      ['non-zero exit', { status: 1, stdout: '', stderr: 'boom' }, { status: 1, outputTail: 'boom' }],
      ['empty output', { status: 0, stdout: '   ', stderr: '' }, { status: 0, outputTail: '' }],
      ['terminal-only guard', { status: 0, stdout: `${GUARD}\n`, stderr: '' }, { status: 0, outputTail: GUARD }]
    ];
    for (const [label, probe, expected] of cases) {
      const world = await makeWorld();
      await world.attachSocket();
      world.versionResult = probe;
      const result = await openWith(world, { dryRun: true });
      expect(result.channel, label).toMatchObject({ state: 'unavailable', reason: 'version-probe-failed' });
      expect(result.channel.matched).toMatchObject({ commit: COMMIT_A });
      expect(result.channel.versionProbe).toEqual({ ran: true, status: expected.status, outputTail: expected.outputTail });
      expect(result.remoteCli).toBeNull();
      expect(world.calls).toHaveLength(1);
      expect(world.calls[0]).toMatchObject({ command: path.join(world.installA, 'bin', 'remote-cli', 'cursor'), args: ['--version'] });
      expect(world.calls[0].options).toMatchObject({
        env: world.env,
        allowFailure: true,
        timeoutMs: 15_000,
        maxBufferBytes: 64 * 1024
      });
    }
  });

  it('accepts over-long probe output without leaking the read bound into the argv decision', async () => {
    const world = await makeWorld();
    await world.attachSocket();
    world.versionResult = { status: 1, stdout: 'x'.repeat(2100), stderr: '' };
    const result = await openWith(world, { dryRun: true });
    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'version-probe-failed' });
    expect(result.channel.versionProbe).toEqual({ ran: true, status: 1, outputTail: 'x'.repeat(2000) });
    expect(world.calls[0].args).toEqual(['--version']);
    expect(world.calls[0].options.maxBufferBytes).toBe(64 * 1024);
    expect(world.calls).toHaveLength(1); // no editor invocation after a failed probe
  });

  it('accepts the install after a status-0 probe advertising the matched version, commit and arch', async () => {
    const world = await makeWorld();
    await world.attachSocket();
    const result = await openWith(world, { dryRun: true });
    expect(result.channel.state).toBe('available');
    expect(result.channel.reason).toBeNull();
    expect(result.channel.versionProbe).toEqual({ ran: true, status: 0, outputTail: PROBE_TAIL_A });
    expect(result.remoteCli).toMatchObject({
      executablePath: path.join(world.installA, 'bin', 'remote-cli', 'cursor'),
      commit: COMMIT_A,
      version: VERSION_A,
      editorVerb: true,
      versionProbe: { ran: true, status: 0, outputTail: PROBE_TAIL_A }
    });
    expect(result.invocation).toMatchObject({
      executable: path.join(world.installA, 'bin', 'remote-cli', 'cursor'),
      cwd: null
    });
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
  });
});

// ===========================================================================
// R1: the executed remote-cli must advertise the matched install's identity
// ===========================================================================

describe('remote-cli --version identity verification (R1)', () => {
  async function probed(versionResult: RunResult): Promise<World> {
    const world = await makeWorld();
    await world.attachSocket();
    world.versionResult = versionResult;
    return world;
  }

  it.each([
    ['only one line', { status: 0, stdout: `${VERSION_A}\n`, stderr: '' }],
    ['a second line that is not 40 hex', { status: 0, stdout: `${VERSION_A}\nnot-a-commit\nx64\n`, stderr: '' }],
    ['a blank second line', { status: 0, stdout: `${VERSION_A}\n\nx64\n`, stderr: '' }]
  ] as Array<[string, RunResult]>)(
    'rejects exit-0 identity output with %s as cli-identity-mismatch',
    async (_label, versionResult) => {
      const world = await probed(versionResult);
      const result = await openWith(world, { dryRun: true });
      expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'cli-identity-mismatch' });
      // The matched install stays diagnosed; only the executable was rejected.
      expect(result.channel.matched).toMatchObject({ commit: COMMIT_A, version: VERSION_A, installDir: world.installA });
      expect(result.channel.servers).toHaveLength(1);
      expect(result.channel.versionProbe).toMatchObject({ ran: true, status: 0 });
      expect(result.remoteCli).toBeNull();
      expect(result.invocation).toBeNull();
      expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
      await assertOpenEnvelope(result);
    }
  );

  it('rejects an advertised version different from the matched install as cli-identity-mismatch', async () => {
    const world = await probed({ status: 0, stdout: `0.0.0\n${COMMIT_A}\nx64\n`, stderr: '' });
    const result = await openWith(world, { dryRun: true });
    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'cli-identity-mismatch' });
    expect(result.channel.matched).toMatchObject({ commit: COMMIT_A, version: VERSION_A });
    expect(result.channel.versionProbe).toEqual({ ran: true, status: 0, outputTail: `0.0.0\n${COMMIT_A}\nx64` });
    expect(result.remoteCli).toBeNull();
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
    await assertOpenEnvelope(result);
  });

  it('rejects an advertised commit different from the matched install as cli-identity-mismatch', async () => {
    const world = await probed({ status: 0, stdout: `${VERSION_A}\n${COMMIT_B}\nx64\n`, stderr: '' });
    const result = await openWith(world, { dryRun: true });
    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'cli-identity-mismatch' });
    expect(result.channel.matched).toMatchObject({ commit: COMMIT_A, version: VERSION_A });
    expect(result.channel.versionProbe).toEqual({ ran: true, status: 0, outputTail: `${VERSION_A}\n${COMMIT_B}\nx64` });
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
  });

  it.each([
    ['three lines with arch', `${VERSION_A}\n${COMMIT_A}\nx64\n`, PROBE_TAIL_A],
    ['two lines without arch', `${VERSION_A}\n${COMMIT_A}\n`, `${VERSION_A}\n${COMMIT_A}`]
  ])('accepts matching identity output with %s and spawns nothing beyond the probe', async (_label, stdout, expectedTail) => {
    const world = await probed({ status: 0, stdout, stderr: '' });
    const result = await openWith(world, { dryRun: true });
    expect(result.channel.state).toBe('available');
    expect(result.channel.reason).toBeNull();
    expect(result.channel.versionProbe).toEqual({ ran: true, status: 0, outputTail: expectedTail });
    expect(result.remoteCli).toMatchObject({ commit: COMMIT_A, version: VERSION_A });
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
  });

  it('fails a real run before the editor argv when the identity mismatches, so the editor is never spawned', async () => {
    const world = await probed({ status: 0, stdout: `0.0.0\n${COMMIT_B}\nx64\n`, stderr: '' });
    world.openResult = () => {
      throw new Error('editor argv must never execute after an identity mismatch');
    };
    await expect(openWith(world)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: {
        diagnosis: 'ide-channel-unavailable',
        reason: 'cli-identity-mismatch',
        versionProbe: { ran: true, status: 0, outputTail: `0.0.0\n${COMMIT_B}\nx64` }
      }
    });
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
  });

  it.each([
    ['non-zero exit with custom stderr', { status: 126, stdout: '', stderr: 'probe-denied-126\n' }, 126, 'probe-denied-126'],
    ['combined stdout and stderr tail', { status: 126, stdout: 'partial-stdout\n', stderr: 'boom-stderr' }, 126, 'partial-stdout\nboom-stderr'],
    ['empty output with exit 0', { status: 0, stdout: '   \n', stderr: '' }, 0, ''],
    ['terminal-only guard message', { status: 0, stdout: `${GUARD}\n`, stderr: '' }, 0, GUARD],
    ['null status (timeout class)', { status: null, stdout: '', stderr: 'probe timeout after 15000ms' } as unknown as RunResult, null, 'probe timeout after 15000ms'],
    ['runner result omitting stdout/stderr keys', { status: 1 } as RunResult, 1, '']
  ] as Array<[string, RunResult, number | null, string]>)(
    'keeps %s as version-probe-failed, distinct from identity mismatch',
    async (_label, versionResult, expectedStatus, expectedTail) => {
      const world = await probed(versionResult);
      const result = await openWith(world, { dryRun: true });
      expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'version-probe-failed' });
      expect(result.channel.versionProbe).toEqual({ ran: true, status: expectedStatus, outputTail: expectedTail });
      expect(result.remoteCli).toBeNull();
      expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
    }
  );
});

// ===========================================================================
// R1 tail fix: identity is parsed from raw stdout, the terminal-only guard is
// detected on the raw combined output, and outputTail stays a truncated
// diagnostic only. A long stderr can neither evict a correct identity nor mask
// a wrong stdout identity / guard message.
// ===========================================================================

describe('version probe raw-output identity and guards vs truncated diagnostic tail (R1 tail fix)', () => {
  const CORRECT_STDOUT = `${VERSION_A}\n${COMMIT_A}\nx64\n`;
  const WRONG_IDENTITY_STDOUT = `0.0.0\n${COMMIT_B}\nx64\n`;
  const GUARD_STDOUT = `${GUARD}\n`;
  // Stderr long enough to push the 51-char stdout out of the last 2000 chars.
  const BENIGN_STDERR = 'benign diagnostic warning\n'.repeat(100); // 2600 chars
  // Newline padding followed by a *correct* identity at the very end: feeding
  // the truncated tail alone to the identity parser would accept the install.
  const DECOY_TAIL_STDERR = `\n`.repeat(2100) + CORRECT_STDOUT;

  // Spec for the diagnostic field: last 2000 chars of trimmed raw combined.
  function expectedTail(stdout: string, stderr: string): string {
    const trimmed = `${stdout}${stderr}`.trim();
    return trimmed.length <= 2000 ? trimmed : trimmed.slice(trimmed.length - 2000);
  }

  async function probed(versionResult: RunResult): Promise<World> {
    const world = await makeWorld();
    await world.attachSocket();
    world.versionResult = versionResult;
    return world;
  }

  it('accepts a correct identity from raw stdout with a 2600-char benign stderr that evicts the identity from the truncated tail', async () => {
    const world = await probed({ status: 0, stdout: CORRECT_STDOUT, stderr: BENIGN_STDERR });
    const result = await openWith(world, { dryRun: true });

    // The 2651-char combined output is truncated for diagnostics: the tail no
    // longer carries the identity, which must not affect the accept decision.
    const tail = result.channel.versionProbe.outputTail;
    expect(tail).toBe(expectedTail(CORRECT_STDOUT, BENIGN_STDERR));
    expect(tail).toHaveLength(2000);
    expect(tail.includes(VERSION_A)).toBe(false);
    expect(tail.includes(COMMIT_A)).toBe(false);

    expect(result.channel).toMatchObject({ state: 'available', reason: null });
    expect(result.channel.versionProbe).toMatchObject({ ran: true, status: 0 });
    expect(result.remoteCli).toMatchObject({ commit: COMMIT_A, version: VERSION_A });
    // The same diagnostic-only evidence is attached to the assembled CLI.
    expect(result.remoteCli?.versionProbe).toEqual(result.channel.versionProbe);
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
    await assertOpenEnvelope(result);
  });

  it('reports cli-identity-mismatch from wrong raw stdout even though the truncated tail alone would parse the correct identity', async () => {
    const world = await probed({ status: 0, stdout: WRONG_IDENTITY_STDOUT, stderr: DECOY_TAIL_STDERR });
    const result = await openWith(world, { dryRun: true });

    // The retained tail ends with the decoy "correct" identity (diagnostic
    // evidence); a tail-only parse would be fooled, but the raw stdout wins.
    const tail = result.channel.versionProbe.outputTail;
    expect(tail).toBe(expectedTail(WRONG_IDENTITY_STDOUT, DECOY_TAIL_STDERR));
    expect(tail).toHaveLength(2000);
    expect(tail.endsWith(`${VERSION_A}\n${COMMIT_A}\nx64`)).toBe(true);
    expect(tail.includes(VERSION_A)).toBe(true);
    expect(tail.includes(COMMIT_A)).toBe(true);

    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'cli-identity-mismatch' });
    expect(result.channel.versionProbe).toMatchObject({ ran: true, status: 0 });
    expect(result.channel.matched).toMatchObject({ commit: COMMIT_A, version: VERSION_A });
    expect(result.remoteCli).toBeNull();
    expect(result.invocation).toBeNull();
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
    await assertOpenEnvelope(result);
  });

  it('throws ide-channel-unavailable/cli-identity-mismatch on a real run before the editor argv when wrong raw stdout hides behind a correct tail', async () => {
    const world = await probed({ status: 0, stdout: WRONG_IDENTITY_STDOUT, stderr: DECOY_TAIL_STDERR });
    world.openResult = () => {
      throw new Error('editor argv must never execute when raw stdout identity mismatches');
    };
    await expect(openWith(world)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: {
        diagnosis: 'ide-channel-unavailable',
        reason: 'cli-identity-mismatch',
        versionProbe: { ran: true, status: 0, outputTail: expectedTail(WRONG_IDENTITY_STDOUT, DECOY_TAIL_STDERR) }
      }
    });
    // The guard: only the read-only probe ever ran, never the editor verb.
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
  });

  it('reports version-probe-failed from the raw terminal-only guard on stdout even though the truncated tail alone would parse the correct identity', async () => {
    const world = await probed({ status: 0, stdout: GUARD_STDOUT, stderr: DECOY_TAIL_STDERR });
    const result = await openWith(world, { dryRun: true });

    // The guard sits at the raw stdout head and is pushed out of the tail by
    // the 2100 newlines; the tail ends with the decoy identity, yet the guard
    // is detected on the raw combined output before identity parsing.
    const tail = result.channel.versionProbe.outputTail;
    expect(tail).toBe(expectedTail(GUARD_STDOUT, DECOY_TAIL_STDERR));
    expect(tail).toHaveLength(2000);
    expect(tail.includes(GUARD)).toBe(false);
    expect(tail.endsWith(`${VERSION_A}\n${COMMIT_A}\nx64`)).toBe(true);

    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'version-probe-failed' });
    expect(result.channel.versionProbe).toMatchObject({ ran: true, status: 0 });
    expect(result.remoteCli).toBeNull();
    expect(result.invocation).toBeNull();
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
    await assertOpenEnvelope(result);
  });

  it('throws ide-channel-unavailable/version-probe-failed on a real run before the editor argv when the raw stdout guard is hidden by a correct tail', async () => {
    const world = await probed({ status: 0, stdout: GUARD_STDOUT, stderr: DECOY_TAIL_STDERR });
    world.openResult = () => {
      throw new Error('editor argv must never execute when raw stdout carries the terminal guard');
    };
    await expect(openWith(world)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: {
        diagnosis: 'ide-channel-unavailable',
        reason: 'version-probe-failed',
        versionProbe: { ran: true, status: 0, outputTail: expectedTail(GUARD_STDOUT, DECOY_TAIL_STDERR) }
      }
    });
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
  });

  it.each([
    ['combined output exactly 2000 chars keeps the full identity in the diagnostic tail', 1949, true],
    ['combined output 2001 chars truncates the identity head from the tail without changing the decision', 1950, false]
  ] as Array<[string, number, boolean]>)(
    'decouples truncation at the 2000/2001 boundary from the accept decision: %s',
    async (_label, fillerLength, tailKeepsIdentity) => {
      const stderr = 'd'.repeat(fillerLength);
      const world = await probed({ status: 0, stdout: CORRECT_STDOUT, stderr });
      const result = await openWith(world, { dryRun: true });

      const tail = result.channel.versionProbe.outputTail;
      expect(`${CORRECT_STDOUT}${stderr}`.trim()).toHaveLength(2000 + (tailKeepsIdentity ? 0 : 1));
      expect(tail).toHaveLength(2000);
      expect(tail.startsWith(VERSION_A)).toBe(tailKeepsIdentity);
      expect(tail.includes(COMMIT_A)).toBe(true); // 40-char commit survives both tails

      // Either way availability comes from raw stdout, never from the tail.
      expect(result.channel).toMatchObject({ state: 'available', reason: null });
      expect(result.channel.versionProbe).toMatchObject({ ran: true, status: 0 });
      expect(result.remoteCli).toMatchObject({ commit: COMMIT_A, version: VERSION_A });
      expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
    }
  );
});

// ===========================================================================
// R2: product.json that parses to null / array / scalar must not abort scan
// ===========================================================================

describe('non-object product.json discovery (R2)', () => {
  it.each([
    ['null literal', 'null-literal'],
    ['array literal', 'array-literal'],
    ['string scalar', 'string-scalar'],
    ['number scalar', 'number-scalar']
  ] as Array<[string, NonNullable<InstallMutations['product']>]>)(
    'lists an install whose product.json is a %s as invalid without throwing or dropping the scan',
    async (_label, product) => {
      const world = await makeWorld({ product });
      const result = await openWith(world, { dryRun: true, env: {} });
      expect(result.channel.servers).toEqual([]);
      expect(result.channel.invalidInstalls).toEqual([world.installA]);
      expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'no-ipc-hook' });
      expect(result.channel.versionProbe).toEqual(PROBE_NOT_RUN_EVIDENCE);
    }
  );

  it('pins and probes a healthy install next to a null product.json install, listing the broken canonical dir once across /home aliases', async () => {
    const world = await makeWorld();
    const brokenB = await makeInstall(world.home, COMMIT_B, VERSION_B, { product: 'null-literal' });
    // Both a canonical proc and a /home-style alias proc point at the same broken dir.
    const aliasBase = await tempDir('agent-ide-null-alias-');
    const aliasHome = path.join(aliasBase, 'home-alias');
    await fs.symlink(world.home, aliasHome);
    world.procs.push(serverProc(200, brokenB), serverProc(201, installDir(aliasHome, COMMIT_B)));
    await world.attachSocket();
    const result = await openWith(world, {
      dryRun: true,
      env: { VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI, TERM_PROGRAM_VERSION: VERSION_A }
    });
    expect(result.channel.state).toBe('available');
    expect(result.channel.matched).toMatchObject({ commit: COMMIT_A, version: VERSION_A, installDir: world.installA });
    expect(result.channel.servers).toHaveLength(1);
    expect(result.channel.invalidInstalls).toEqual([brokenB]);
  });
});

// ===========================================================================
// R3: versionProbe evidence is carried end to end
// ===========================================================================

describe('versionProbe evidence end to end (R3)', () => {
  type OpenPlan = () => Promise<IdeOpenResult>;

  async function captureOpenError(world: World): Promise<{ code: string; details: Record<string, unknown> }> {
    try {
      await openWith(world);
    } catch (error) {
      return error as { code: string; details: Record<string, unknown> };
    }
    throw new Error('expected openWith to reject on a real run');
  }

  it.each([
    [
      'no-ipc-hook',
      async () => {
        const world = await makeWorld();
        return openWith(world, { dryRun: true, env: {} });
      }
    ],
    [
      'ipc-hook-not-a-socket',
      async () => {
        const world = await makeWorld();
        return openWith(world, { dryRun: true, env: { VSCODE_IPC_HOOK_CLI: path.join(world.home, 'missing.sock') } });
      }
    ],
    [
      'ipc-hook-wrong-owner',
      async () => {
        const world = await makeWorld();
        await world.attachSocket();
        return openWith(world, { dryRun: true, currentUid: UID + 1 });
      }
    ],
    [
      'no-running-server',
      async () => {
        const world = await makeWorld();
        world.procs = [];
        await world.attachSocket();
        return openWith(world, { dryRun: true });
      }
    ],
    [
      'multiple-running-servers',
      async () => {
        const world = await makeWorld();
        await makeInstall(world.home, COMMIT_B, VERSION_B);
        world.procs.push(serverProc(200, installDir(world.home, COMMIT_B)));
        await world.attachSocket();
        return openWith(world, { dryRun: true, env: { VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI, VSCODE_CLI_AUTHORITY: 'ssh-remote+dev-box' } });
      }
    ],
    [
      'session-version-not-running',
      async () => {
        const world = await makeWorld();
        await world.attachSocket();
        return openWith(world, { dryRun: true, env: { VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI, TERM_PROGRAM_VERSION: '9.9.9' } });
      }
    ],
    [
      'remote-cli-missing',
      async () => {
        const world = await makeWorld({ cli: 'missing' });
        await world.attachSocket();
        return openWith(world, { dryRun: true });
      }
    ],
    [
      'remote-cli-not-executable',
      async () => {
        const world = await makeWorld({ cli: 'noexec' });
        await world.attachSocket();
        return openWith(world, { dryRun: true });
      }
    ],
    [
      'node-missing',
      async () => {
        const world = await makeWorld({ node: 'missing' });
        await world.attachSocket();
        return openWith(world, { dryRun: true });
      }
    ],
    [
      'server-cli-missing',
      async () => {
        const world = await makeWorld({ serverCli: 'missing' });
        await world.attachSocket();
        return openWith(world, { dryRun: true });
      }
    ],
    [
      'editor-verb-unsupported',
      async () => {
        const world = await makeWorld({ shim: 'plain' });
        await world.attachSocket();
        return openWith(world, { dryRun: true });
      }
    ]
  ] as Array<[string, OpenPlan]>)(
    'reports the strict not-run probe evidence when discovery stops at %s',
    async (reason, openPlan) => {
      const result = await openPlan();
      expect(result.channel.reason).toBe(reason);
      expect(result.channel.versionProbe).toEqual({ ran: false, status: null, outputTail: '' });
      expect(result.remoteCli).toBeNull();
      await assertOpenEnvelope(result);
    }
  );

  it('carries version-probe-failed evidence (status 126, custom stderr) in both the dry-run channel and the real-run error details', async () => {
    const probe: RunResult = { status: 126, stdout: '', stderr: 'probe-denied-126\n' };
    const evidence = { ran: true, status: 126, outputTail: 'probe-denied-126' };

    const dryWorld = await makeWorld();
    await dryWorld.attachSocket();
    dryWorld.versionResult = probe;
    const planned = await openWith(dryWorld, { dryRun: true });
    expect(planned.channel).toMatchObject({ state: 'unavailable', reason: 'version-probe-failed' });
    expect(planned.channel.versionProbe).toEqual(evidence);
    await assertOpenEnvelope(planned);

    const realWorld = await makeWorld();
    await realWorld.attachSocket();
    realWorld.versionResult = probe;
    const error = await captureOpenError(realWorld);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details).toMatchObject({ diagnosis: 'ide-channel-unavailable', reason: 'version-probe-failed' });
    expect(error.details.versionProbe).toEqual(evidence);
    expect(realWorld.calls.map((call) => call.args)).toEqual([['--version']]);
  });

  it('carries a null probe status (timeout class) through the dry-run channel and the real-run error details', async () => {
    const probe = { status: null, stdout: '', stderr: 'probe timeout after 15000ms' } as unknown as RunResult;
    const evidence = { ran: true, status: null, outputTail: 'probe timeout after 15000ms' };

    const dryWorld = await makeWorld();
    await dryWorld.attachSocket();
    dryWorld.versionResult = probe;
    const planned = await openWith(dryWorld, { dryRun: true });
    expect(planned.channel).toMatchObject({ reason: 'version-probe-failed' });
    expect(planned.channel.versionProbe).toEqual(evidence);

    const realWorld = await makeWorld();
    await realWorld.attachSocket();
    realWorld.versionResult = probe;
    const error = await captureOpenError(realWorld);
    expect(error.details).toMatchObject({ reason: 'version-probe-failed' });
    expect(error.details.versionProbe).toEqual(evidence);
  });

  it('carries cli-identity-mismatch evidence (0.0.0 / b*40) through the dry-run channel and the real-run error details', async () => {
    const probe: RunResult = { status: 0, stdout: `0.0.0\n${COMMIT_B}\nx64\n`, stderr: '' };
    const evidence = { ran: true, status: 0, outputTail: `0.0.0\n${COMMIT_B}\nx64` };

    const dryWorld = await makeWorld();
    await dryWorld.attachSocket();
    dryWorld.versionResult = probe;
    const planned = await openWith(dryWorld, { dryRun: true });
    expect(planned.channel).toMatchObject({ state: 'unavailable', reason: 'cli-identity-mismatch' });
    expect(planned.channel.versionProbe).toEqual(evidence);
    expect(planned.remoteCli).toBeNull();
    await assertOpenEnvelope(planned);

    const realWorld = await makeWorld();
    await realWorld.attachSocket();
    realWorld.versionResult = probe;
    const error = await captureOpenError(realWorld);
    expect(error.details).toMatchObject({ diagnosis: 'ide-channel-unavailable', reason: 'cli-identity-mismatch' });
    expect(error.details.versionProbe).toEqual(evidence);
    expect(realWorld.calls.map((call) => call.args)).toEqual([['--version']]);
  });

  it('uses identical versionProbe evidence in channel and remoteCli on a successful probe, for dry-run and real-run', async () => {
    const evidence = { ran: true, status: 0, outputTail: PROBE_TAIL_A };

    const dryWorld = await makeWorld();
    await dryWorld.attachSocket();
    const planned = await openWith(dryWorld, { dryRun: true });
    expect(planned.channel.state).toBe('available');
    expect(planned.channel.versionProbe).toEqual(evidence);
    expect(planned.remoteCli?.versionProbe).toEqual(evidence);

    const realWorld = await makeWorld();
    await realWorld.attachSocket();
    const accepted = await openWith(realWorld);
    expect(accepted.status).toBe('accepted-unverified');
    expect(accepted.channel.versionProbe).toEqual(evidence);
    expect(accepted.remoteCli?.versionProbe).toEqual(evidence);
  });
});

// ===========================================================================
// Dry-run vs real run
// ===========================================================================

describe('dry-run and real-run gating', () => {
  it('returns the full available-channel plan without an editor call', async () => {
    const world = await makeWorld();
    await world.attachSocket();
    const result = await openWith(world, { dryRun: true });
    expect(result).toMatchObject({
      kind: 'ide',
      schemaVersion: 1,
      ide: 'cursor',
      status: 'planned',
      dryRun: true,
      opened: false
    });
    expect(result.invocation?.args).toEqual(['editor', '--new-window', result.workspaceFile]);
    expect(world.calls.map((call) => call.args)).toEqual([['--version']]);
    await assertOpenEnvelope(result);
  });

  it('returns an unavailable plan with null remoteCli/invocation and spawns nothing', async () => {
    const world = await makeWorld(); // no hook
    const result = await openWith(world, { dryRun: true, env: {} });
    expect(result).toMatchObject({
      status: 'planned',
      dryRun: true,
      opened: false,
      remoteCli: null,
      invocation: null
    });
    expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'no-ipc-hook' });
    expect(world.calls).toEqual([]);
    await assertOpenEnvelope(result);
  });

  it('returns an ambiguous plan without throwing or spawning an editor', async () => {
    const world = await makeWorld();
    const installB = await makeInstall(world.home, COMMIT_B, VERSION_B);
    world.procs.push(serverProc(200, installB));
    await world.attachSocket();
    const result = await openWith(world, {
      dryRun: true,
      env: { VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI, VSCODE_CLI_AUTHORITY: 'ssh-remote+dev-box' }
    });
    expect(result).toMatchObject({
      status: 'planned',
      channel: { state: 'ambiguous', reason: 'multiple-running-servers', matched: null },
      remoteCli: null,
      invocation: null
    });
    expect(result.channel.servers).toHaveLength(2);
    expect(world.calls).toEqual([]);
    await assertOpenEnvelope(result);
  });

  it('throws a structured VALIDATION_ERROR for unavailable and ambiguous channels on a real run', async () => {
    const world = await makeWorld(); // valid server, no hook
    await expect(openWith(world)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'No usable Cursor IDE channel is available in this session.',
      details: {
        diagnosis: 'ide-channel-unavailable',
        reason: 'no-ipc-hook',
        foundServers: [{ version: VERSION_A, commit: COMMIT_A, installDir: world.installA }]
      }
    });
    expect(world.calls).toEqual([]);

    const installB = await makeInstall(world.home, COMMIT_B, VERSION_B);
    world.procs.push(serverProc(200, installB));
    await world.attachSocket();
    const ambiguous = openWith(world, {
      env: { VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI, VSCODE_CLI_AUTHORITY: 'ssh-remote+dev-box' }
    });
    await expect(ambiguous).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { diagnosis: 'ide-channel-unavailable', reason: 'multiple-running-servers' }
    });
    expect(world.calls).toEqual([]);
  });

  it('reports session pin failures with every candidate server in foundServers', async () => {
    const world = await makeWorld();
    const installB = await makeInstall(world.home, COMMIT_B, VERSION_B);
    world.procs.push(serverProc(200, installB));
    await world.attachSocket();
    await expect(
      openWith(world, { env: { VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI, TERM_PROGRAM_VERSION: '9.9.9' } })
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { reason: 'session-version-not-running', foundServers: expect.arrayContaining([expect.objectContaining({ version: VERSION_A }), expect.objectContaining({ version: VERSION_B })]) }
    });
  });
});

// ===========================================================================
// The real editor invocation: argv, env, cwd and failure classification
// ===========================================================================

describe('real remote-cli invocation', () => {
  async function availableWorld(): Promise<World> {
    const world = await makeWorld();
    await world.attachSocket();
    return world;
  }

  it('invokes editor --new-window with the canonical realpath, session env and fixed timeouts, returning accepted-unverified', async () => {
    const world = await availableWorld();
    const result = await openWith(world);
    expect(result).toMatchObject({ status: 'accepted-unverified', dryRun: false, opened: false });
    expect(result.invocation).toEqual({
      executable: path.join(world.installA, 'bin', 'remote-cli', 'cursor'),
      args: ['editor', '--new-window', result.workspaceFile],
      cwd: null
    });
    expect(world.calls.map((call) => call.args)).toEqual([['--version'], ['editor', '--new-window', result.workspaceFile]]);
    const openCall = world.calls[1];
    expect(openCall.options).toMatchObject({
      env: world.env,
      allowFailure: true,
      timeoutMs: 30_000,
      maxBufferBytes: 256 * 1024
    });
    expect(openCall.options.cwd).toBeUndefined();
    expect(openCall.options.env).toMatchObject({
      VSCODE_IPC_HOOK_CLI: world.env.VSCODE_IPC_HOOK_CLI,
      VSCODE_CLI_AUTHORITY: 'ssh-remote+dev-box'
    });
    await assertOpenEnvelope(result);
  });

  it('treats benign stdout with exit 0 as accepted-unverified', async () => {
    const world = await availableWorld();
    world.openResult = { status: 0, stdout: 'opening...\n', stderr: '' };
    const result = await openWith(world);
    expect(result.status).toBe('accepted-unverified');
  });

  it('accepts an exit-0 runner result that omits stdout/stderr keys via the empty-string fallbacks', async () => {
    const world = await availableWorld();
    world.openResult = { status: 0 } as RunResult;
    const result = await openWith(world);
    expect(result).toMatchObject({ status: 'accepted-unverified', opened: false });
    expect(result.invocation).toEqual({
      executable: path.join(world.installA, 'bin', 'remote-cli', 'cursor'),
      args: ['editor', '--new-window', result.workspaceFile],
      cwd: null
    });
  });

  it.each([
    ['terminal-only guard with exit 0', { status: 0, stdout: `${GUARD}\n`, stderr: '' }, 'ipc-binding-lost'],
    ['silent Message no-op with exit 0', { status: 0, stdout: 'Message {\n  uri: "file:///x"\n}\n', stderr: '' }, 'ipc-binding-lost'],
    ['indented Message no-op with exit 0', { status: 0, stdout: '   Message { }\n', stderr: '' }, 'ipc-binding-lost'],
    ['socket connect error', { status: 0, stdout: '', stderr: `${CONNECT_ERROR}: ENOENT\n` }, 'ipc-connect-failed'],
    ['rejected open error', { status: 0, stdout: '', stderr: `${OPEN_ERROR}: bad uri\n` }, 'ide-rejected-open'],
    ['unknown non-zero empty result', { status: 1, stdout: '', stderr: '' }, 'ide-open-unconfirmed'],
    ['unknown non-zero with output', { status: 42, stdout: '', stderr: 'something else went wrong\n' }, 'ide-open-unconfirmed']
  ] as const)('classifies %s as %s without trusting the exit code', async (_label, openResult, reason) => {
    const world = await availableWorld();
    world.openResult = openResult;
    await expect(openWith(world)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.any(String),
      hint: expect.any(String),
      details: { diagnosis: 'ide-open-failed', reason, status: openResult.status, outputTail: expect.any(String) }
    });
    expect(world.calls.map((call) => call.args)).toEqual([['--version'], ['editor', '--new-window', expect.any(String)]]);
  });

  it('classifies when a runner result omits stdout/stderr keys (marker checks and the tail use the empty fallback)', async () => {
    const world = await availableWorld();
    world.openResult = { status: 1 } as RunResult;
    await expect(openWith(world)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      // The failure tail coerces omitted fields to empty strings: the RunResult
      // contract guarantees strings, only a shape-violating injected runner can
      // omit them, and the tail must stay an empty string rather than "undefinedundefined".
      details: { diagnosis: 'ide-open-failed', reason: 'ide-open-unconfirmed', status: 1, outputTail: '' }
    });
  });

  it('keeps only the last 2000 chars of the failure output tail', async () => {
    const world = await availableWorld();
    world.openResult = { status: 1, stdout: '', stderr: 'z'.repeat(2100) };
    let caught: unknown;
    try {
      await openWith(world);
    } catch (error) {
      caught = error;
    }
    const details = (caught as { details?: { outputTail?: string } }).details;
    expect(details?.outputTail).toHaveLength(2000);
    expect(details?.outputTail).toBe('z'.repeat(2000));
  });
});

// ===========================================================================
// Real executable integration through the actual synchronous runner
// ===========================================================================

describe('integration with the real shell runner', () => {
  async function realExecutableWorld(failMode: '' | 'guard' | 'connect'): Promise<{ world: World; trace: string }> {
    const world = await makeWorld();
    const trace = path.join(world.home, 'open-trace.jsonl');
    // Mirror the real Cursor layout: a POSIX shim execs the install's OWN
    // bundled node on out/server-cli.js. It must not rely on PATH node —
    // world.env pins PATH to /usr/bin:/bin, where CI hosts have no node.
    const bundledNode = path.join(world.installA, 'node');
    await fs.copyFile(process.execPath, bundledNode);
    await fs.chmod(bundledNode, 0o755);
    const serverCli = `// test double for Cursor out/server-cli.js
const fs = require('node:fs');
if (process.argv.includes('--version')) { process.stdout.write(${JSON.stringify(VERSION_A)} + '\\n' + ${JSON.stringify(COMMIT_A)} + '\\nx64\\n'); process.exit(0); }
fs.appendFileSync(process.env.IDE_TRACE, JSON.stringify({ argv: process.argv.slice(2), hook: process.env.VSCODE_IPC_HOOK_CLI, authority: process.env.VSCODE_CLI_AUTHORITY, fail: process.env.IDE_OPEN_FAIL }) + '\\n');
if (process.env.IDE_OPEN_FAIL === 'guard') { process.stdout.write(${JSON.stringify(GUARD)} + '\\n'); process.exit(0); }
if (process.env.IDE_OPEN_FAIL === 'connect') { process.stderr.write(${JSON.stringify(CONNECT_ERROR)} + ': gone\\n'); process.exit(1); }
process.exit(0);
`;
    await fs.writeFile(path.join(world.installA, 'out', 'server-cli.js'), serverCli);
    const cliPath = path.join(world.installA, 'bin', 'remote-cli', 'cursor');
    const script = `#!/bin/sh
# test double of the Cursor remote-cli shim: route every verb (editor,
# --version) to the install's bundled node and out/server-cli.js.
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
exec "$ROOT/node" "$ROOT/out/server-cli.js" "$@"
`;
    await fs.writeFile(cliPath, script);
    await fs.chmod(cliPath, 0o755);
    await world.attachSocket();
    world.env.IDE_TRACE = trace;
    world.env.IDE_OPEN_FAIL = failMode;
    return { world, trace };
  }

  it('opens through a real executable with argv elements intact and session env inherited', async () => {
    const { world, trace } = await realExecutableWorld('');
    const result = await openTaskInIde(world.fixture.root, path.basename(world.fixture.taskDir), {
      ide: 'cursor',
      userConfigEnv: { platform: 'linux', homedir: world.home, env: world.env },
      listProcesses: async () => world.procs,
      currentUid: UID
      // runner intentionally omitted: exercises the real spawnSync-backed run()
    });
    expect(result).toMatchObject({ status: 'accepted-unverified', opened: false });
    const lines = (await fs.readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(lines).toHaveLength(1); // --version never records; exactly one editor call
    expect(lines[0].argv).toEqual(['editor', '--new-window', result.workspaceFile]);
    expect(lines[0].hook).toBe(world.env.VSCODE_IPC_HOOK_CLI);
    expect(lines[0].authority).toBe('ssh-remote+dev-box');
    expect(lines[0].fail).toBe('');
  });

  it('classifies a real guard no-op (exit 0) and a real connect failure', async () => {
    for (const mode of ['guard', 'connect'] as const) {
      const { world, trace } = await realExecutableWorld(mode);
      await expect(
        openTaskInIde(world.fixture.root, path.basename(world.fixture.taskDir), {
          ide: 'cursor',
          userConfigEnv: { platform: 'linux', homedir: world.home, env: world.env },
          listProcesses: async () => world.procs,
          currentUid: UID
        })
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { diagnosis: 'ide-open-failed', reason: mode === 'guard' ? 'ipc-binding-lost' : 'ipc-connect-failed' }
      });
      const lines = (await fs.readFile(trace, 'utf8')).trim().split('\n');
      expect(lines).toHaveLength(1);
    }
  });
});

// ===========================================================================
// process.getuid fallback on runtimes without it
// ===========================================================================

describe('current uid fallback', () => {
  it('uses -1 when process.getuid is unavailable, failing the socket owner check', async () => {
    const world = await makeWorld();
    await world.attachSocket();
    const getuidDescriptor = Object.getOwnPropertyDescriptor(process, 'getuid');
    const original = process.getuid;
    delete (process as NodeJS.Process & { getuid?: () => number }).getuid;
    try {
      const result = await openTaskInIde(world.fixture.root, path.basename(world.fixture.taskDir), {
        ide: 'cursor',
        dryRun: true,
        userConfigEnv: { platform: 'linux', homedir: world.home, env: world.env },
        listProcesses: async () => world.procs
        // currentUid omitted on purpose
      });
      expect(result.channel).toMatchObject({ state: 'unavailable', reason: 'ipc-hook-wrong-owner' });
    } finally {
      if (getuidDescriptor) {
        Object.defineProperty(process, 'getuid', getuidDescriptor);
      }
      expect(process.getuid).toBe(original);
    }
  });
});
