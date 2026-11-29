import fs from 'node:fs/promises';
import path from 'node:path';
import { validationError } from './errors.js';
import { resolveActiveTask } from './locate.js';
import { readManifest } from './manifest.js';
import { assertLocalSelectorShape } from './open.js';
import { run, type RunOptions, type RunResult } from './shell.js';
import { workspaceFileName } from './templates.js';
import { resolveUserConfigEnv, type UserConfigEnv } from './user-config.js';
import { cliName } from './distribution.js';

// In-session IDE open: the agent runs ON the remote host, inside a Cursor
// Remote-SSH terminal. Cursor's own remote-cli (shipped inside the running
// cursor-server install) posts an IPC open request to the connected desktop
// window through the VSCODE_IPC_HOOK_CLI socket inherited by this session.
// This is the inverse direction of remote-open (which runs on the desktop
// client and reaches out over SSH).

export const SUPPORTED_IDES = ['cursor'] as const;
export type IdeId = (typeof SUPPORTED_IDES)[number];

const IPC_HOOK_ENV = 'VSCODE_IPC_HOOK_CLI';
const TERM_PROGRAM_VERSION_ENV = 'TERM_PROGRAM_VERSION';
const OUTPUT_TAIL_LIMIT = 2000;
const VERSION_PROBE_TIMEOUT_MS = 15_000;
const OPEN_TIMEOUT_MS = 30_000;
const OUTPUT_LIMIT_BYTES = 256 * 1024;
// server-cli prints this and exits 0 when neither the IPC hook nor
// VSCODE_CLIENT_COMMAND is present, so the message must be read explicitly.
const TERMINAL_ONLY_MESSAGE = 'Command is only available in WSL or inside a Visual Studio Code terminal.';
// With no hook the CLI prints the would-be message and exits 0: a silent no-op.
const SILENT_NOOP_PREFIX = 'Message {';
const IPC_CONNECT_ERROR = 'Unable to connect to VS Code server';
const IPC_OPEN_ERROR = 'Error when invoking the open command';

interface ProductSpec {
  readonly serverDir: string;
  readonly cliPath: readonly string[];
  readonly displayName: string;
}

const PRODUCTS: Record<IdeId, ProductSpec> = {
  cursor: { serverDir: '.cursor-server', cliPath: ['bin', 'remote-cli', 'cursor'], displayName: 'Cursor' }
};

export interface RawProcess {
  pid: number;
  uid: number;
  args: string[];
}

export type ServerProcessLister = () => Promise<RawProcess[]>;

export interface IdeServerInstance {
  commit: string;
  version: string;
  installDir: string;
  pids: number[];
}

type ChannelReason =
  | 'no-ipc-hook'
  | 'ipc-hook-not-a-socket'
  | 'ipc-hook-wrong-owner'
  | 'no-running-server'
  | 'multiple-running-servers'
  | 'session-version-not-running'
  | 'remote-cli-missing'
  | 'remote-cli-not-executable'
  | 'node-missing'
  | 'server-cli-missing'
  | 'editor-verb-unsupported'
  | 'version-probe-failed'
  | 'cli-identity-mismatch';

// Open-time failures are distinct from channel-probe reasons: the channel was
// usable at probe time, but the actual IPC open did not come back confirmed.
type OpenFailureReason =
  | 'ipc-binding-lost'
  | 'ipc-connect-failed'
  | 'ide-rejected-open'
  | 'ide-open-unconfirmed';

interface ProductJson {
  commit?: unknown;
  version?: unknown;
}

// Bounded evidence about the read-only `remote-cli/cursor --version` probe. It
// is carried even when the probe fails or rejects the install, so a dry run or
// an error details object can show the actual exit code and output tail.
interface VersionProbeEvidence {
  ran: boolean;
  status: number | null;
  outputTail: string;
}

const PROBE_NOT_RUN: VersionProbeEvidence = { ran: false, status: null, outputTail: '' };

interface ChannelInfo {
  ipcHook: string | null;
  authority: string | null;
  termProgramVersion: string | null;
  matched: IdeServerInstance | null;
  servers: IdeServerInstance[];
  invalidInstalls: string[];
  versionProbe: VersionProbeEvidence;
}

// The non-null remoteCli is inseparable from an available channel: the CLI is
// assembled as the last probe step, so an unavailable probe never carries one.
type AvailableProbe = ChannelInfo & { state: 'available'; reason: null };
type UnavailableProbe = ChannelInfo & { state: 'unavailable' | 'ambiguous'; reason: ChannelReason };
type ChannelProbe = AvailableProbe | UnavailableProbe;

type ChannelOutcome =
  | { state: 'available'; probe: AvailableProbe; remoteCli: RemoteCliInfo }
  | { state: 'unavailable' | 'ambiguous'; probe: UnavailableProbe; remoteCli: null };

export interface RemoteCliInfo {
  executablePath: string;
  nodePath: string;
  serverCliPath: string;
  commit: string;
  version: string;
  editorVerb: boolean;
  versionProbe: VersionProbeEvidence;
}

export interface IdeOpenResult {
  kind: 'ide';
  schemaVersion: 1;
  taskRoot: string;
  logicalTaskRoot: string;
  task: { id: string; slug: string; workspaceName: string | null };
  ide: IdeId;
  workspaceFile: string;
  channel: {
    state: ChannelProbe['state'];
    reason: ChannelReason | null;
    ipcHook: string | null;
    authority: string | null;
    termProgramVersion: string | null;
    matched: { commit: string; version: string; installDir: string; pids: number[] } | null;
    servers: Array<{ commit: string; version: string; installDir: string; pids: number[] }>;
    invalidInstalls: string[];
    versionProbe: VersionProbeEvidence;
  };
  remoteCli: Omit<RemoteCliInfo, 'nodePath' | 'serverCliPath'> | null;
  invocation: { executable: string; args: string[]; cwd: null } | null;
  status: 'planned' | 'accepted-unverified';
  dryRun: boolean;
  opened: false;
}

export interface IdeOpenOptions {
  ide: string;
  dryRun?: boolean;
  userConfigEnv?: Partial<UserConfigEnv>;
  runner?: (command: string, args: string[], options: RunOptions) => RunResult;
  listProcesses?: ServerProcessLister;
  procRoot?: string;
  currentUid?: number;
}

function tail(value: string): string {
  return value.length <= OUTPUT_TAIL_LIMIT ? value : value.slice(value.length - OUTPUT_TAIL_LIMIT);
}

// Read /proc for same-user candidate processes. /proc is the deterministic,
// shell-free source: no pgrep, no first-match guessing, no other users.
export async function listOwnProcs(procRoot: string, currentUid: number): Promise<RawProcess[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(procRoot);
  } catch {
    return [];
  }
  const found: RawProcess[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    try {
      const pidDir = path.join(procRoot, entry);
      const stat = await fs.lstat(pidDir);
      if (stat.uid !== currentUid) {
        continue;
      }
      const cmdline = await fs.readFile(path.join(pidDir, 'cmdline'), 'utf8');
      const args = cmdline.split('\0').filter((arg) => arg.length > 0);
      found.push({ pid: Number(entry), uid: stat.uid, args });
    } catch {
      // The process, its /proc entry, or cmdline can vanish between readdir and
      // read; treat a vanished process as no candidate.
    }
  }
  return found;
}

// .../.cursor-server/bin/<platform>/<commit>/out/server-main.js
const SERVER_MAIN_RE = /(^|\/)\.cursor-server\/bin\/([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-f0-9]{40})\/out\/server-main\.js$/;

// `remote-cli/cursor --version` prints version, commit and arch on separate
// lines. Returns null for any shape that cannot be matched to an install, so
// an unrecognized or stale CLI is rejected rather than assumed.
function parseCliIdentity(output: string): { version: string; commit: string } | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2 || !/^[a-f0-9]{40}$/.test(lines[1])) {
    return null;
  }
  return { version: lines[0], commit: lines[1] };
}

async function discoverServers(procs: RawProcess[]): Promise<{ servers: IdeServerInstance[]; invalidInstalls: string[] }> {
  const groups = new Map<string, { commit: string; pids: Set<number> }>();
  for (const proc of procs) {
    if (!proc.args.includes('--start-server')) {
      continue;
    }
    const scriptMatch = proc.args
      .map((arg) => ({ arg, match: SERVER_MAIN_RE.exec(arg) }))
      .find((entry): entry is { arg: string; match: RegExpExecArray } => entry.match !== null);
    if (!scriptMatch) {
      continue;
    }
    const commit = scriptMatch.match[3];
    let installDir: string;
    try {
      // Resolve through the install dir itself so a /home alias never reaches
      // the product checks or the remote-cli path. The regex match starts at
      // the slash before .cursor-server, so realpath must use the full arg.
      installDir = path.dirname(path.dirname(await fs.realpath(scriptMatch.arg)));
    } catch {
      continue;
    }
    const group = groups.get(installDir) ?? { commit, pids: new Set<number>() };
    group.pids.add(proc.pid);
    groups.set(installDir, group);
  }
  const servers: IdeServerInstance[] = [];
  const invalidInstalls: string[] = [];
  for (const [installDir, group] of groups) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(path.join(installDir, 'product.json'), 'utf8')) as unknown;
    } catch {
      invalidInstalls.push(installDir);
      continue;
    }
    // Valid JSON can still be null, an array, or a scalar; the type assertion
    // alone would let `.version` throw and abort the whole discovery scan.
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      invalidInstalls.push(installDir);
      continue;
    }
    const product = parsed as ProductJson;
    if (typeof product.version !== 'string' || product.version.length === 0 || product.commit !== group.commit) {
      invalidInstalls.push(installDir);
      continue;
    }
    servers.push({ commit: group.commit, version: product.version, installDir, pids: [...group.pids].sort((a, b) => a - b) });
  }
  servers.sort((a, b) => a.installDir.localeCompare(b.installDir));
  return { servers, invalidInstalls: invalidInstalls.sort() };
}

async function assembleRemoteCli(
  ide: IdeId,
  server: IdeServerInstance,
  env: NodeJS.ProcessEnv,
  runner: NonNullable<IdeOpenOptions['runner']>
): Promise<ChannelOutcome> {
  const spec = PRODUCTS[ide];
  const cliPath = path.join(server.installDir, ...spec.cliPath);
  const nodePath = path.join(server.installDir, 'node');
  const serverCliPath = path.join(server.installDir, 'out', 'server-cli.js');
  const fail = (reason: ChannelReason, versionProbe: VersionProbeEvidence = PROBE_NOT_RUN): ChannelOutcome => ({
    state: 'unavailable',
    probe: { state: 'unavailable', reason, ipcHook: null, authority: null, termProgramVersion: null, matched: server, servers: [], invalidInstalls: [], versionProbe },
    remoteCli: null
  });
  // Lstat each shipped component separately so a missing node runtime is not
  // misreported as a missing CLI or server-cli.
  let fileStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    fileStat = await fs.lstat(cliPath);
  } catch {
    return fail('remote-cli-missing');
  }
  if (!fileStat.isFile()) {
    return fail('remote-cli-missing');
  }
  if ((fileStat.mode & 0o111) === 0) {
    return fail('remote-cli-not-executable');
  }
  try {
    fileStat = await fs.lstat(nodePath);
  } catch {
    return fail('node-missing');
  }
  if (!fileStat.isFile() || (fileStat.mode & 0o111) === 0) {
    return fail('node-missing');
  }
  try {
    fileStat = await fs.lstat(serverCliPath);
  } catch {
    return fail('server-cli-missing');
  }
  if (!fileStat.isFile()) {
    return fail('server-cli-missing');
  }
  // The `editor` verb is a shell-shim route, not a server-cli flag, so read the
  // shim itself rather than probing with an actual open.
  let shim = '';
  try {
    shim = await fs.readFile(cliPath, 'utf8');
  } catch {
    return fail('remote-cli-missing');
  }
  const editorVerb = /\beditor\b/.test(shim) && shim.includes('server-cli.js');
  if (!editorVerb) {
    return fail('editor-verb-unsupported');
  }
  // --version is handled by the option parser and never posts an IPC open.
  const result = runner(cliPath, ['--version'], { env, allowFailure: true, timeoutMs: VERSION_PROBE_TIMEOUT_MS, maxBufferBytes: 64 * 1024 });
  const rawStdout = result.stdout ?? '';
  const rawCombined = `${rawStdout}${result.stderr ?? ''}`;
  // outputTail is a bounded diagnostic only: identity parsing and guard
  // detection run on the untruncated raw output, so a long stderr can neither
  // evict a correct identity nor mask a wrong one.
  const outputTail = tail(rawCombined.trim());
  const versionProbe: VersionProbeEvidence = { ran: true, status: result.status, outputTail };
  if (result.status !== 0 || rawCombined.trim().length === 0 || rawCombined.includes(TERMINAL_ONLY_MESSAGE)) {
    return fail('version-probe-failed', versionProbe);
  }
  // Real stdout is three lines: <version>\n<commit>\n<arch>. The process path
  // and product.json alone cannot prove the executed shim belongs to this
  // install (partial upgrades leave mixed components), so the advertised
  // version and commit must match exactly before any open request.
  const identity = parseCliIdentity(rawStdout);
  if (identity === null || identity.version !== server.version || identity.commit !== server.commit) {
    return fail('cli-identity-mismatch', versionProbe);
  }
  return {
    state: 'available',
    probe: { state: 'available', reason: null, ipcHook: null, authority: null, termProgramVersion: null, matched: server, servers: [], invalidInstalls: [], versionProbe },
    remoteCli: { executablePath: cliPath, nodePath, serverCliPath, commit: server.commit, version: server.version, editorVerb, versionProbe }
  };
}

async function probeChannel(
  ide: IdeId,
  env: NodeJS.ProcessEnv,
  options: { runner: NonNullable<IdeOpenOptions['runner']>; listProcesses: ServerProcessLister; currentUid: number }
): Promise<ChannelOutcome> {
  const base: Omit<ChannelInfo, 'matched'> = {
    ipcHook: (env[IPC_HOOK_ENV] ?? '').trim() || null,
    authority: (env.VSCODE_CLI_AUTHORITY ?? '').trim() || null,
    termProgramVersion: (env[TERM_PROGRAM_VERSION_ENV] ?? '').trim() || null,
    servers: [],
    invalidInstalls: [],
    versionProbe: PROBE_NOT_RUN
  };
  const { servers, invalidInstalls } = await discoverServers(await options.listProcesses());
  base.servers = servers;
  base.invalidInstalls = invalidInstalls;
  const withoutCli = (state: 'unavailable' | 'ambiguous', reason: ChannelReason, matched: IdeServerInstance | null): ChannelOutcome => ({
    state,
    probe: { ...base, state, reason, matched },
    remoteCli: null
  });

  const hook = base.ipcHook;
  if (!hook) {
    return withoutCli('unavailable', 'no-ipc-hook', null);
  }
  try {
    const hookStat = await fs.lstat(hook);
    if (!hookStat.isSocket()) {
      return withoutCli('unavailable', 'ipc-hook-not-a-socket', null);
    }
    if (hookStat.uid !== options.currentUid) {
      return withoutCli('unavailable', 'ipc-hook-wrong-owner', null);
    }
  } catch {
    return withoutCli('unavailable', 'ipc-hook-not-a-socket', null);
  }
  if (servers.length === 0) {
    return withoutCli('unavailable', 'no-running-server', null);
  }
  const pinnedVersion = base.termProgramVersion;
  let matched: IdeServerInstance;
  if (pinnedVersion) {
    const pin = servers.filter((server) => server.version === pinnedVersion);
    if (pin.length !== 1) {
      return withoutCli('unavailable', 'session-version-not-running', null);
    }
    matched = pin[0];
  } else if (servers.length === 1) {
    matched = servers[0];
  } else {
    return withoutCli('ambiguous', 'multiple-running-servers', null);
  }
  const assembled = await assembleRemoteCli(ide, matched, env, options.runner);
  assembled.probe.ipcHook = base.ipcHook;
  assembled.probe.authority = base.authority;
  assembled.probe.termProgramVersion = base.termProgramVersion;
  assembled.probe.servers = servers;
  assembled.probe.invalidInstalls = invalidInstalls;
  return assembled;
}

function channelError(
  reason: ChannelReason,
  productName: string,
  channel: ChannelProbe['servers'],
  invalidInstalls: readonly string[],
  versionProbe: VersionProbeEvidence
): Error {
  const detail = {
    diagnosis: 'ide-channel-unavailable',
    reason,
    foundServers: channel.map((server) => ({ version: server.version, commit: server.commit, installDir: server.installDir })),
    invalidInstalls: [...invalidInstalls],
    versionProbe
  };
  const hints: Record<ChannelReason, string> = {
    'no-ipc-hook': `Run this command from the integrated terminal of the ${productName} window already connected to this host over Remote-SSH, then retry. A plain SSH session has no IDE channel: connect this host in ${productName} or open the .code-workspace manually.`,
    'ipc-hook-not-a-socket': `The inherited IPC hook is stale. Close the ${productName} Remote-SSH window for this host and reconnect, then rerun from its integrated terminal.`,
    'ipc-hook-wrong-owner': 'The inherited IPC hook belongs to another user. Run the command from your own Cursor Remote-SSH integrated terminal.',
    'no-running-server': `No running ${productName} server owned by this user was found. Connect to this host in ${productName} (Remote-SSH) and rerun from its integrated terminal.`,
    'multiple-running-servers': `Several ${productName} server installs are running. Rerun from the integrated terminal of the target ${productName} window (its TERM_PROGRAM_VERSION pins the exact install), or close windows belonging to stale installs. Details list every same-user candidate; none is guessed.`,
    'session-version-not-running': `The terminal's ${productName} version does not match any running same-user server. Reconnect the ${productName} Remote-SSH window so its server matches the client, then rerun from that window's integrated terminal.`,
    'remote-cli-missing': `The matched ${productName} server install has no bin/remote-cli/cursor. The install is incomplete; reconnect the Remote-SSH window to reinstall the server.`,
    'remote-cli-not-executable': `The matched ${productName} remote-cli is not executable. Repair the server install by reconnecting the Remote-SSH window.`,
    'node-missing': `The matched ${productName} server install is missing its bundled node runtime. Reconnect the Remote-SSH window to repair the install.`,
    'server-cli-missing': `The matched ${productName} server install is missing out/server-cli.js. Reconnect the Remote-SSH window to repair the install.`,
    'editor-verb-unsupported': `This ${productName} server build has no remote-cli "editor" verb. Upgrade ${productName} on the client and reconnect so the matching server is installed.`,
    'version-probe-failed': `The matched ${productName} remote-cli did not answer its read-only --version probe. Reconnect the Remote-SSH window and retry; details carry the probe exit code and output tail.`,
    'cli-identity-mismatch': `The matched ${productName} remote-cli reported a different version or commit than the running server install, so its components are mixed or partially upgraded. Reconnect the Remote-SSH window to reinstall the matched server, then rerun from its integrated terminal; details carry the probe output and the matched install.`
  };
  return validationError('No usable Cursor IDE channel is available in this session.', hints[reason], detail);
}

function classifyOpenFailure(result: RunResult): { reason: OpenFailureReason; message: string; hint: string } {
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  if (stdout.includes(TERMINAL_ONLY_MESSAGE) || stdout.trimStart().startsWith(SILENT_NOOP_PREFIX)) {
    return {
      reason: 'ipc-binding-lost',
      message: 'Cursor remote-cli could not reach a connected IDE window (no IPC binding at execution time).',
      hint: 'Rerun from the integrated terminal of the Cursor Remote-SSH window that owns this session.'
    };
  }
  if (stderr.includes(IPC_CONNECT_ERROR)) {
    return {
      reason: 'ipc-connect-failed',
      message: 'Cursor remote-cli could not connect to its IDE window socket.',
      hint: 'The Cursor window may have closed. Reconnect the Remote-SSH window, open its integrated terminal, and retry.'
    };
  }
  if (stderr.includes(IPC_OPEN_ERROR)) {
    return {
      reason: 'ide-rejected-open',
      message: 'The connected Cursor window rejected the open request.',
      hint: 'Inspect the Cursor window for an error dialog and retry; the remote CLI output is attached for diagnosis.'
    };
  }
  return {
    reason: 'ide-open-unconfirmed',
    message: 'Cursor remote-cli exited without confirming the open request.',
    hint: 'Reconnect the Cursor Remote-SSH window and retry; the remote CLI output is attached for diagnosis.'
  };
}

export async function openTaskInIde(root: string, selector: string, options: IdeOpenOptions): Promise<IdeOpenResult> {
  if (!(SUPPORTED_IDES as readonly string[]).includes(options.ide)) {
    throw validationError('Unsupported IDE.', `Supported --ide values: ${SUPPORTED_IDES.join(', ')}.`, { ide: options.ide, supported: [...SUPPORTED_IDES] });
  }
  const ide = options.ide as IdeId;
  const dryRun = Boolean(options.dryRun);
  const userConfigEnv = resolveUserConfigEnv(options.userConfigEnv);
  if (userConfigEnv.platform !== 'linux') {
    throw validationError('In-session IDE open is only available on a Linux remote host.',
      'On a local graphical client, open Cursor directly, or use --target/--app for a configured remote host. Cursor Remote-SSH servers run on Linux.',
      { diagnosis: 'ide-unsupported-platform', platform: userConfigEnv.platform });
  }
  assertLocalSelectorShape(selector, userConfigEnv.platform);

  const resolved = await resolveActiveTask(root, selector);
  const manifest = await readManifest(resolved.logicalTaskRoot);
  const workspaceFile = path.join(resolved.taskRoot, workspaceFileName(manifest));
  let workspaceReal: string;
  try {
    const workspaceStat = await fs.lstat(workspaceFile);
    if (!workspaceStat.isFile()) {
      throw new Error('not a regular file');
    }
    workspaceReal = await fs.realpath(workspaceFile);
  } catch {
    throw validationError('The Cursor workspace file is missing from this task.',
      `Regenerate task surfaces with "${cliName()} doctor <task> --repair --execute --json", then retry.`,
      { diagnosis: 'workspace-file-missing', workspacePath: workspaceFile });
  }

  const runner = options.runner ?? run;
  const currentUid = options.currentUid ?? process.getuid?.() ?? -1;
  const listProcesses: ServerProcessLister = options.listProcesses ?? (() => listOwnProcs(options.procRoot ?? '/proc', currentUid));
  const outcome = await probeChannel(ide, userConfigEnv.env, { runner, listProcesses, currentUid });
  const { probe } = outcome;

  const channelView: IdeOpenResult['channel'] = {
    state: probe.state,
    reason: probe.reason,
    ipcHook: probe.ipcHook,
    authority: probe.authority,
    termProgramVersion: probe.termProgramVersion,
    matched: probe.matched
      ? { commit: probe.matched.commit, version: probe.matched.version, installDir: probe.matched.installDir, pids: probe.matched.pids }
      : null,
    servers: probe.servers.map((server) => ({ commit: server.commit, version: server.version, installDir: server.installDir, pids: server.pids })),
    invalidInstalls: probe.invalidInstalls,
    versionProbe: probe.versionProbe
  };

  const args = ['editor', '--new-window', workspaceReal];
  const remoteCliView = (remoteCli: RemoteCliInfo) => ({
    executablePath: remoteCli.executablePath,
    commit: remoteCli.commit,
    version: remoteCli.version,
    editorVerb: remoteCli.editorVerb,
    versionProbe: remoteCli.versionProbe
  });

  if (!dryRun) {
    if (outcome.state !== 'available') {
      throw channelError(outcome.probe.reason, PRODUCTS[ide].displayName, probe.servers, probe.invalidInstalls, probe.versionProbe);
    }
    const { remoteCli } = outcome;

    // The session env (VSCODE_IPC_HOOK_CLI, VSCODE_CLI_AUTHORITY, PWD, ...) is the
    // current window's binding and must be inherited unchanged.
    const result = runner(remoteCli.executablePath, args, {
      env: userConfigEnv.env,
      allowFailure: true,
      timeoutMs: OPEN_TIMEOUT_MS,
      maxBufferBytes: OUTPUT_LIMIT_BYTES
    });
    if (result.status !== 0
        || (result.stdout ?? '').includes(TERMINAL_ONLY_MESSAGE)
        || (result.stdout ?? '').trimStart().startsWith(SILENT_NOOP_PREFIX)
        || (result.stderr ?? '').includes(IPC_CONNECT_ERROR)
        || (result.stderr ?? '').includes(IPC_OPEN_ERROR)) {
      const failure = classifyOpenFailure(result);
      throw validationError(failure.message, failure.hint, {
        diagnosis: 'ide-open-failed',
        reason: failure.reason,
        status: result.status,
        outputTail: tail(`${result.stdout ?? ''}${result.stderr ?? ''}`.trim())
      });
    }

    return {
      kind: 'ide',
      schemaVersion: 1,
      taskRoot: resolved.taskRoot,
      logicalTaskRoot: resolved.logicalTaskRoot,
      task: { id: manifest.task.id, slug: manifest.task.slug, workspaceName: manifest.task.workspace_name },
      ide,
      workspaceFile: workspaceReal,
      channel: channelView,
      remoteCli: remoteCliView(remoteCli),
      invocation: { executable: remoteCli.executablePath, args, cwd: null },
      status: 'accepted-unverified',
      dryRun: false,
      opened: false
    };
  }

  return {
    kind: 'ide',
    schemaVersion: 1,
    taskRoot: resolved.taskRoot,
    logicalTaskRoot: resolved.logicalTaskRoot,
    task: { id: manifest.task.id, slug: manifest.task.slug, workspaceName: manifest.task.workspace_name },
    ide,
    workspaceFile: workspaceReal,
    channel: channelView,
    remoteCli: outcome.state === 'available' ? remoteCliView(outcome.remoteCli) : null,
    invocation: outcome.state === 'available' ? { executable: outcome.remoteCli.executablePath, args, cwd: null } : null,
    status: 'planned',
    dryRun: true,
    opened: false
  };
}
