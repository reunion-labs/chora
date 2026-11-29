import path from 'node:path';
import { validationError } from './errors.js';
import type { TerminalLaunchContext, TerminalLaunchOutcome, TerminalLauncher, TerminalModeResolution, TerminalRunner } from './plugin-api.js';
import { run, type RunResult } from './shell.js';
import { resolveExecutable, type ExecutableProbe, type TerminalMode } from './terminals.js';
import type { UserConfigEnv } from './user-config.js';
import { cliName, readProductEnv } from './distribution.js';

// cmux is a stateful multiplexer rather than a static-argv terminal,
// so it uses the same imperative-launcher shape: resolve the CLI, check the
// server, resolve the workspace for the task, then create a terminal inside it.
// It is the core's built-in terminal launcher: the same interface a plugin
// implements (`TerminalLauncher`), registered before any plugin.
export const CMUX_TERMINAL_ID = 'cmux';

const CMUX_COMMAND_TIMEOUT_MS = 60_000;

// Exit code cmux uses when the named session's control socket is not reachable.
const CMUX_SERVER_UNAVAILABLE_EXIT = 3;

export type CmuxRunner = TerminalRunner;

const defaultCmuxRunner: CmuxRunner = (executable, args, cwd) =>
  run(executable, args, { cwd, allowFailure: true, timeoutMs: CMUX_COMMAND_TIMEOUT_MS });

export function resolveCmuxCommandName(env: UserConfigEnv): string {
  return env.env.CMUX_CLI_COMMAND?.trim() || 'cmux';
}

// cmux routes every resource command to one named session (default `main`). It
// does not read a session name from the environment itself, so chora owns
// this override under its own namespace rather than squatting on `CMUX_SESSION`.
export function resolveCmuxSessionName(env: UserConfigEnv): string | null {
  return readProductEnv('CMUX_SESSION', env.env)?.trim() || null;
}

function globalArgs(session: string | null): string[] {
  return session ? ['--session', session, '--json'] : ['--json'];
}

// --- workspace resolution ---------------------------------------------------

export interface CmuxWorkspace {
  id: string;
  name: string;
  created: boolean;
}

interface CmuxWorkspaceRecord {
  id?: unknown;
  name?: unknown;
}

// cmux workspaces carry a name but no filesystem path, so a task binds to the
// workspace named exactly after its task directory. There is nothing
// to compare paths against, which is why the name has to be an exact match.
export function cmuxWorkspaceName(taskRoot: string): string {
  return path.basename(taskRoot);
}

export function matchCmuxWorkspaces(records: CmuxWorkspaceRecord[], name: string): CmuxWorkspace[] {
  const matches: CmuxWorkspace[] = [];
  for (const record of records) {
    if (typeof record.id !== 'string' || record.name !== name) {
      continue;
    }
    matches.push({ id: record.id, name, created: false });
  }
  return matches;
}

function parseJson(stdout: string, command: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    throw validationError('cmux returned invalid JSON.', 'Ensure the installed cmux CLI version is compatible and retry.', {
      command
    });
  }
}

function parseWorkspaceList(stdout: string, command: string): CmuxWorkspaceRecord[] {
  const parsed = parseJson(stdout, command);
  if (!Array.isArray(parsed)) {
    throw validationError('cmux workspace list did not return an array.', 'The installed cmux CLI may be an incompatible version.', {
      command
    });
  }
  return parsed as CmuxWorkspaceRecord[];
}

function readCreatedWorkspaceId(stdout: string, command: string): string {
  const parsed = parseJson(stdout, command) as { value?: { workspace_id?: unknown } };
  const id = parsed?.value?.workspace_id;
  if (typeof id !== 'string') {
    throw validationError('cmux workspace create did not return a workspace id.', 'The installed cmux CLI may be an incompatible version.', {
      command
    });
  }
  return id;
}

// A cmux wrapper can print a banner before the JSON, so a zero-exit create with
// unparseable stdout is reachable; report no handle rather than failing a
// terminal that was actually created.
function readTerminalId(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as { value?: { terminal_id?: unknown } };
    const id = parsed?.value?.terminal_id;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

// --- argv builders ----------------------------------------------------------

// `workspace <id> run -- <argv...>` takes a structured argv, so there
// is no command string to quote and no shell to re-parse it.
export function cmuxRunArgs(session: string | null, workspaceId: string, cwd: string, command: string[]): string[] {
  return [...globalArgs(session), 'workspace', workspaceId, 'run', '--cwd', cwd, '--', ...command];
}

// `run` requires an explicit argv, so a terminal-only open creates a tab instead
// and lets cmux start the user's default shell in the task directory.
export function cmuxTabCreateArgs(session: string | null, workspaceId: string, cwd: string): string[] {
  return [...globalArgs(session), 'tab', 'create', 'terminal', '--workspace', workspaceId, '--cwd', cwd];
}

// --- runtime + orchestration ------------------------------------------------

export interface CmuxStep {
  command: string[];
  ran: boolean;
  status: number | null;
}

export interface CmuxLaunchResult {
  command: string;
  executablePath: string;
  session: string | null;
  workspace: CmuxWorkspace;
  createArgs: string[];
  terminalHandle: string | null;
  steps: CmuxStep[];
  launched: boolean;
}

export interface CmuxLaunchOptions {
  env: UserConfigEnv;
  probe: ExecutableProbe;
  taskRoot: string;
  command: string[] | null;
  dryRun: boolean;
  runner?: CmuxRunner;
}

export type CmuxModeResolution = TerminalModeResolution;

// cmux only creates tabs; a requested window deterministically falls back to a tab.
export function resolveCmuxMode(requested: TerminalMode): CmuxModeResolution {
  if (requested === 'window') {
    return { requestedMode: 'window', actualMode: 'tab', fallbackReason: 'cmux-creates-tabs-only' };
  }
  return { requestedMode: 'tab', actualMode: 'tab', fallbackReason: null };
}

export async function launchCmux(options: CmuxLaunchOptions): Promise<CmuxLaunchResult> {
  const cmuxCommand = resolveCmuxCommandName(options.env);
  const executablePath = resolveExecutable(cmuxCommand, options.probe);
  if (!executablePath) {
    throw validationError('cmux CLI was not found on PATH.', `Install cmux and ensure "${cmuxCommand}" is on PATH. ${cliName()} never installs cmux automatically.`, {
      command: cmuxCommand,
      platform: options.probe.platform
    });
  }
  const session = resolveCmuxSessionName(options.env);
  const runner = options.runner ?? defaultCmuxRunner;
  const steps: CmuxStep[] = [];
  const call = (args: string[]): RunResult => {
    const result = runner(executablePath, args, options.taskRoot);
    steps.push({ command: [cmuxCommand, ...args], ran: true, status: result.status });
    return result;
  };
  const plan = (args: string[]): void => {
    steps.push({ command: [cmuxCommand, ...args], ran: false, status: null });
  };

  // 1) The cmux server must already be running. Starting one here would create a
  //    session with no attached TUI, so the tab would exist where the user cannot
  //    see it; failing closed with an actionable message is more honest.
  const statusArgs = [...globalArgs(session), 'server', 'status'];
  const statusResult = call(statusArgs);
  if (statusResult.status === CMUX_SERVER_UNAVAILABLE_EXIT) {
    throw validationError('The cmux server is not running.', `Start cmux (for example run "${cmuxCommand}" in a terminal) and retry. ${cliName()} will not start a headless cmux session, because its tabs would not be visible anywhere.`, {
      command: `${cmuxCommand} ${statusArgs.join(' ')}`,
      session
    });
  }
  if (statusResult.status !== 0) {
    throw validationError('cmux server status check failed.', 'Confirm the cmux CLI is installed and working, then retry.', {
      command: `${cmuxCommand} ${statusArgs.join(' ')}`,
      status: statusResult.status,
      stderr: statusResult.stderr
    });
  }

  // 2) Resolve the workspace named after the task directory.
  const listArgs = [...globalArgs(session), 'workspace', 'list'];
  const listResult = call(listArgs);
  if (listResult.status !== 0) {
    throw validationError('cmux workspace list failed.', 'Confirm cmux is running and the CLI is compatible, then retry.', {
      command: `${cmuxCommand} ${listArgs.join(' ')}`,
      status: listResult.status,
      stderr: listResult.stderr
    });
  }
  const workspaceName = cmuxWorkspaceName(options.taskRoot);
  const matches = matchCmuxWorkspaces(
    parseWorkspaceList(listResult.stdout, `${cmuxCommand} ${listArgs.join(' ')}`),
    workspaceName
  );
  // cmux permits duplicate workspace names, so more than one match is unresolvable
  // and chora will not guess which one the task belongs to.
  if (matches.length > 1) {
    throw validationError('Multiple cmux workspaces share this task name.', `Rename or close the duplicate cmux workspaces and retry; ${cliName()} will not guess between them.`, {
      workspaceName,
      matches: matches.map((match) => match.id)
    });
  }

  // `--empty` creates the workspace without also spawning a default shell tab in
  // the wrong directory; the terminal is created below with an explicit --cwd.
  const createWorkspaceArgs = [...globalArgs(session), 'workspace', 'create', '--name', workspaceName, '--empty'];
  let workspace: CmuxWorkspace;
  if (matches.length === 1) {
    workspace = matches[0];
  } else if (options.dryRun) {
    plan(createWorkspaceArgs);
    workspace = { id: '', name: workspaceName, created: true };
  } else {
    const createResult = call(createWorkspaceArgs);
    if (createResult.status !== 0) {
      throw validationError('cmux workspace create failed.', 'Inspect the cmux session and retry.', {
        command: `${cmuxCommand} ${createWorkspaceArgs.join(' ')}`,
        status: createResult.status,
        stderr: createResult.stderr
      });
    }
    workspace = {
      id: readCreatedWorkspaceId(createResult.stdout, `${cmuxCommand} ${createWorkspaceArgs.join(' ')}`),
      name: workspaceName,
      created: true
    };
  }

  const createArgs = options.command
    ? cmuxRunArgs(session, workspace.id, options.taskRoot, options.command)
    : cmuxTabCreateArgs(session, workspace.id, options.taskRoot);
  // Focus before creating the terminal so a focus failure aborts before the
  // visible side effect. An auto-created workspace left behind by such a failure
  // is reused by name on the next run rather than duplicated.
  const focusArgs = [...globalArgs(session), 'workspace', workspace.id, 'focus'];

  if (options.dryRun) {
    plan(focusArgs);
    plan(createArgs);
    return { command: cmuxCommand, executablePath, session, workspace, createArgs, terminalHandle: null, steps, launched: false };
  }

  const focusResult = call(focusArgs);
  if (focusResult.status !== 0) {
    throw validationError('cmux workspace focus failed.', 'Inspect the cmux session and retry; the workspace was resolved but could not be focused.', {
      command: `${cmuxCommand} ${focusArgs.join(' ')}`,
      status: focusResult.status,
      stderr: focusResult.stderr
    });
  }
  const createResult = call(createArgs);
  if (createResult.status !== 0) {
    throw validationError('cmux terminal create failed.', 'Inspect the cmux session and retry; the workspace was resolved but the terminal could not be created.', {
      command: `${cmuxCommand} ${createArgs.join(' ')}`,
      status: createResult.status,
      stderr: createResult.stderr
    });
  }
  return {
    command: cmuxCommand,
    executablePath,
    session,
    workspace,
    createArgs,
    terminalHandle: readTerminalId(createResult.stdout),
    steps,
    launched: true
  };
}

export const cmuxLauncher: TerminalLauncher = {
  id: CMUX_TERMINAL_ID,
  resultKey: 'cmux',
  // Declared after the plugin launchers so the open result keeps the key order of earlier releases (plugin launcher sections first, cmux last).
  resultOrder: 1,
  available: () => true,
  resolveMode: resolveCmuxMode,
  async launch(context: TerminalLaunchContext): Promise<TerminalLaunchOutcome> {
    const result = await launchCmux({
      env: context.env,
      probe: context.probe,
      taskRoot: context.taskRoot,
      command: context.command,
      dryRun: context.dryRun,
      runner: context.runner
    });
    return {
      terminal: { executable: result.command, executablePath: result.executablePath },
      invocation: { executable: result.executablePath, args: result.createArgs, cwd: context.cwd },
      launched: result.launched,
      pid: null,
      section: {
        command: result.command,
        executablePath: result.executablePath,
        session: result.session,
        workspace: { id: result.workspace.id, name: result.workspace.name, created: result.workspace.created },
        terminalHandle: result.terminalHandle,
        steps: result.steps
      }
    };
  }
};
