import { spawn } from 'node:child_process';
import { configError, validationError } from './errors.js';
import { readManifest } from './manifest.js';
import { resolveActiveTask } from './locate.js';
import { readLaunchConfig, resolveUserConfigEnv, type UserConfigEnv } from './user-config.js';
import {
  availableAgentNames,
  buildAgentCommand,
  resolveAgentProfile,
  type AgentCatalog
} from './agents.js';
import {
  assertAgentArgsHaveNoPlaceholders,
  assertTerminalTemplatePlaceholders,
  availableTerminalNames,
  buildTerminalInvocation,
  defaultTerminalName,
  makeExecutableProbe,
  resolveExecutable,
  resolveTerminal,
  resolveTerminalMode,
  type ExecutableProbe,
  type TerminalCatalog,
  type TerminalMode
} from './terminals.js';
import type { TerminalRunner } from './plugin-api.js';
import { findTerminalLauncher, terminalLaunchers } from './terminal-launchers.js';
import { cliName } from './distribution.js';

// A remote selector is out of scope for the first version: the CLI and the
// workspace must live on the same machine. These markers are checked before task
// resolution so a remote path returns an explicit out-of-scope error rather than
// a generic "task not found".
const REMOTE_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
// A Windows drive path: a single drive letter, a colon, then a separator.
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
// Environment signals that the CLI itself is running over SSH / a remote runtime.
// Opening a local GUI terminal from such a session cannot reach the user's
// display, so refuse rather than silently spawn into the void.
const REMOTE_RUNTIME_ENV_KEYS = ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'] as const;

// Selector-shape checks shared by the local terminal branch and the in-session
// IDE branch: a remote-like selector can never resolve a task on this machine.
// The SSH runtime refusal is terminal-branch specific: an IDE Remote-SSH session
// can open a window through its inherited IPC channel, so the IDE branch calls
// this shape check without the runtime guard.
export function assertLocalSelectorShape(selector: string, platform: NodeJS.Platform): void {
  const trimmed = selector.trim();
  const isUnc = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  // A valid task selector (directory name, task.id, or task.slug) is made of
  // [A-Za-z0-9._-] and never contains a colon. So any colon is remote-like
  // (scheme://…, user@host:…, host:/path, 1-char host h:/repo, IPv6 [::1]:/repo),
  // with the single exception of a Windows drive path on Windows.
  const isWindowsDrive = platform === 'win32' && WINDOWS_DRIVE_RE.test(trimmed);
  const hasRemoteColon = trimmed.includes(':') && !isWindowsDrive;
  if (REMOTE_SCHEME_RE.test(trimmed) || hasRemoteColon || isUnc) {
    throw validationError(
      'Remote workspaces are out of scope.',
      `${cliName()} open only launches a terminal for a task on this machine. Pass a local task id, slug, or task directory.`,
      { selector: trimmed, scope: 'local-only' }
    );
  }
}

function assertLocalSelector(selector: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): void {
  assertLocalSelectorShape(selector, platform);
  const remoteRuntimeKey = REMOTE_RUNTIME_ENV_KEYS.find((key) => (env[key] ?? '').trim().length > 0);
  if (remoteRuntimeKey) {
    throw validationError(
      'Refusing to open a terminal from a remote (SSH) session.',
      `${cliName()} open launches a local GUI terminal, which a remote session cannot display. Run it on the machine that hosts the workspace.`,
      { scope: 'local-only', remoteRuntimeSignal: remoteRuntimeKey }
    );
  }
}

export interface SpawnOutcome {
  pid: number | null;
}

export type SpawnDetached = (executable: string, args: string[], cwd: string | null) => Promise<SpawnOutcome>;

// Launch the terminal in a detached background process so `chora open`
// returns immediately and the terminal outlives the CLI. Stdio is discarded. We
// wait for the child's first lifecycle event: a `spawn` confirms the OS started
// the process; an `error` (e.g. ENOENT/EACCES) rejects so the caller does not
// report a launch that never happened.
export const defaultSpawnDetached: SpawnDetached = (executable, args, cwd) => {
  return new Promise<SpawnOutcome>((resolve, reject) => {
    const child = spawn(executable, args, {
      detached: true,
      stdio: 'ignore',
      cwd: cwd ?? undefined
    });
    let settled = false;
    child.on('error', (error) => {
      /* c8 ignore next 3 -- defensive guard against duplicate lifecycle events. */
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    });
    child.on('spawn', () => {
      /* c8 ignore next 3 -- defensive guard against duplicate lifecycle events. */
      if (settled) {
        return;
      }
      settled = true;
      child.unref();
      /* c8 ignore next -- Node assigns a numeric pid to a successfully spawned child; the null fallback guards a shape that userland spawns do not produce. */
      resolve({ pid: child.pid ?? null });
    });
  });
};

export interface OpenOptions {
  agent?: string;
  terminal?: string;
  mode?: TerminalMode;
  dryRun?: boolean;
  userConfigEnv?: Partial<UserConfigEnv>;
  probe?: ExecutableProbe;
  spawnDetached?: SpawnDetached;
  /** Test doubles for launcher CLI calls, keyed by launcher id. */
  terminalRunners?: Record<string, TerminalRunner>;
}

export interface OpenResult {
  taskRoot: string;
  task: { id: string; slug: string; workspaceName: string | null };
  cwd: string;
  launchMode: 'terminal-only' | 'agent';
  terminal: { id: string; source: 'builtin' | 'custom'; executable: string; executablePath: string };
  requestedMode: TerminalMode;
  actualMode: TerminalMode;
  fallbackReason: string | null;
  agent: { id: string; executable: string; executablePath: string } | null;
  invocation: { executable: string; args: string[]; cwd: string | null };
  configPath: string;
  dryRun: boolean;
  launched: boolean;
  pid: number | null;
  /** One section per registered terminal launcher at its `resultKey` (see the open-result schema); null when that launcher did not run. */
  [launcherKey: string]: unknown;
}

/** The launcher sections of a local open result, in launcher order, with `section` at the launcher that ran. */
function launcherSections(ran?: { resultKey: string; section: Record<string, unknown> }): Record<string, unknown> {
  const sections: Record<string, unknown> = {};
  for (const launcher of terminalLaunchers()) {
    sections[launcher.resultKey] = ran?.resultKey === launcher.resultKey ? ran.section : null;
  }
  return sections;
}

export async function openTask(root: string, selector: string, options: OpenOptions = {}): Promise<OpenResult> {
  const userConfigEnv = resolveUserConfigEnv(options.userConfigEnv);
  // The effective platform is the injected probe's when provided (tests), else the
  // resolved user-config platform. It governs whether a Windows drive selector is
  // treated as a local path rather than a remote host.
  const platform = options.probe?.platform ?? userConfigEnv.platform;
  assertLocalSelector(selector, userConfigEnv.env, platform);
  // resolveActiveTask enforces the local + active + exact-selector contract:
  // it requires a readable context/manifest.yaml under a task directory that is a
  // direct child of this root's real tasks/ path, and matches by exact directory
  // name, task.id, or task.slug (no loose substring, no arbitrary absolute path).
  // That establishes local-filesystem containment; no extra fs.stat guard is
  // needed here.
  const { logicalTaskRoot: taskRoot } = await resolveActiveTask(root, selector);
  const manifest = await readManifest(taskRoot);
  const cwd = taskRoot;
  const { configPath, config } = await readLaunchConfig(userConfigEnv);
  // Fail closed on the whole config, not just the selected terminal: every custom
  // terminal template (window + tab) and every custom agent arg is validated for
  // malformed/unknown placeholders before anything is launched.
  for (const [name, terminalConfig] of Object.entries(config.custom_terminals ?? {})) {
    assertTerminalTemplatePlaceholders(name, terminalConfig);
  }
  for (const [name, agentConfig] of Object.entries(config.custom_agents ?? {})) {
    assertAgentArgsHaveNoPlaceholders(name, agentConfig.args ?? []);
  }
  const probe = options.probe ?? makeExecutableProbe(userConfigEnv);
  const terminalCatalog: TerminalCatalog = {
    platform: probe.platform,
    customTerminals: config.custom_terminals ?? {}
  };
  const agentCatalog: AgentCatalog = { customAgents: config.custom_agents ?? {} };

  const terminalName = options.terminal ?? config.terminal?.default ?? defaultTerminalName(terminalCatalog, probe);
  const requested: TerminalMode = options.mode ?? config.terminal?.mode ?? 'tab';
  const dryRun = Boolean(options.dryRun);

  // The coding agent argv is independent of the terminal, so resolve it once for
  // both the static-argv terminals and the imperative launchers.
  let agentSection: OpenResult['agent'] = null;
  let command: string[] | null = null;
  if (options.agent !== undefined) {
    const profile = resolveAgentProfile(options.agent, agentCatalog);
    const agentCommand = buildAgentCommand(profile, probe);
    agentSection = { id: profile.id, executable: profile.executable, executablePath: agentCommand.executablePath };
    command = agentCommand.argv;
  }

  const baseResult = {
    taskRoot,
    task: { id: manifest.task.id, slug: manifest.task.slug, workspaceName: manifest.task.workspace_name },
    cwd,
    launchMode: (command ? 'agent' : 'terminal-only') as OpenResult['launchMode'],
    agent: agentSection,
    configPath,
    dryRun
  };

  // A launcher (cmux, or one a plugin provides) is a stateful multiplexer, not a
  // static-argv terminal: it takes the imperative path of its own CLI. A custom
  // terminal of the same name still wins, matching the custom-first rule the static
  // adapters already use.
  const launcher = terminalCatalog.customTerminals[terminalName] ? undefined : findTerminalLauncher(terminalName);
  if (launcher) {
    const mode = launcher.resolveMode(requested);
    const outcome = await launcher.launch({
      env: userConfigEnv,
      probe,
      taskRoot,
      cwd,
      command,
      dryRun,
      runner: options.terminalRunners?.[launcher.id]
    });
    return {
      ...baseResult,
      terminal: {
        id: launcher.id,
        source: 'builtin',
        executable: outcome.terminal.executable,
        executablePath: outcome.terminal.executablePath
      },
      requestedMode: mode.requestedMode,
      actualMode: mode.actualMode,
      fallbackReason: mode.fallbackReason,
      invocation: outcome.invocation,
      ...launcherSections({ resultKey: launcher.resultKey, section: outcome.section }),
      launched: outcome.launched,
      pid: outcome.pid
    };
  }

  const terminal = resolveTerminal(terminalName, terminalCatalog);
  const terminalExecutablePath = resolveExecutable(terminal.executable, probe);
  if (!terminalExecutablePath) {
    throw validationError('Terminal executable was not found on PATH.', `Install the terminal or choose another; ${cliName()} never installs terminals automatically.`, {
      terminal: terminal.id,
      executable: terminal.executable,
      available: availableTerminalNames(terminalCatalog)
    });
  }

  const modeResolution = resolveTerminalMode(terminal.supportsTab, requested);

  const invocation = buildTerminalInvocation(terminal, { mode: modeResolution.actualMode, cwd, command });
  invocation.executable = terminalExecutablePath;

  const result: OpenResult = {
    ...baseResult,
    terminal: {
      id: terminal.id,
      source: terminal.source,
      executable: terminal.executable,
      executablePath: terminalExecutablePath
    },
    requestedMode: modeResolution.requestedMode,
    actualMode: modeResolution.actualMode,
    fallbackReason: modeResolution.fallbackReason,
    invocation,
    ...launcherSections(),
    launched: false,
    pid: null
  };
  if (dryRun) {
    return result;
  }
  const spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
  let outcome: SpawnOutcome;
  try {
    outcome = await spawnDetached(invocation.executable, invocation.args, invocation.cwd);
  } catch (error) {
    // A spawn failure (ENOENT/EACCES after resolution, OS refusal) must not be
    // reported as a successful launch.
    /* c8 ignore next -- injected/real spawners reject with Error instances; the String() fallback guards a non-Error throw that no spawner path produces. */
    const message = error instanceof Error ? error.message : String(error);
    throw validationError('Failed to launch the terminal.', 'The terminal executable could not be started; verify it is installed and launchable.', {
      terminal: result.terminal.id,
      executable: invocation.executable,
      reason: message
    });
  }
  result.pid = outcome.pid;
  result.launched = true;
  return result;
}

export function listLaunchOptions(
  config: { custom_terminals?: TerminalCatalog['customTerminals']; custom_agents?: AgentCatalog['customAgents'] },
  platform: NodeJS.Platform
): { terminals: string[]; agents: string[] } {
  return {
    terminals: availableTerminalNames({ platform, customTerminals: config.custom_terminals ?? {} }),
    agents: availableAgentNames({ customAgents: config.custom_agents ?? {} })
  };
}
