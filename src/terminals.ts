import fs from 'node:fs';
import path from 'node:path';
import { validationError } from './errors.js';
import { terminalLaunchers } from './terminal-launchers.js';
import type { CustomTerminalConfig, UserConfigEnv } from './user-config.js';

export type TerminalMode = 'tab' | 'window';

// Only these placeholders may appear in a terminal (or agent) argument template.
// `{{cwd}}` is substituted as a substring; `{{command}}` must be a standalone
// element and is spliced with the resolved agent argv (or removed for
// terminal-only launches). Any other `{{token}}` fails closed.
export const CWD_PLACEHOLDER = '{{cwd}}';
export const COMMAND_PLACEHOLDER = '{{command}}';
const PLACEHOLDER_RE = /\{\{[^}]*\}\}/g;

export interface TerminalTemplate {
  executable: string;
  // When true the working directory is delivered as the spawned process cwd
  // instead of a `{{cwd}}` placeholder (used by terminals without a working-dir
  // flag, e.g. xterm).
  cwdViaSpawn?: boolean;
  // Characters that the terminal reparses even inside a single argv element
  // (e.g. `;` for Windows Terminal). If any substituted cwd/command value
  // contains one, the invocation fails closed instead of risking reinterpretation.
  unsafeSubstitutionChars?: string[];
  window: { open: string[]; agent: string[] };
  tab?: { open: string[]; agent: string[] };
}

interface BuiltinTerminal extends TerminalTemplate {
  platforms: NodeJS.Platform[];
  // GUI app bundle paths that must exist for this terminal to be auto-selected as
  // the platform default. Terminals whose executable presence already proves the
  // app (e.g. osascript is always present on macOS but does not prove iTerm2) use
  // this to avoid defaulting to an app the user has not installed. An explicit
  // --terminal or terminal.default still selects it without this gate.
  requiredAppBundles?: string[];
}

// macOS terminals run a command through AppleScript. The script text is a fixed
// constant; the working directory and every agent-argv token are passed as
// `osascript` run-arguments and quoted by AppleScript's `quoted form of`, so the
// eventual shell command is assembled by AppleScript, never string-concatenated
// here.
function appleScriptArgs(lines: string[]): string[] {
  return lines.flatMap((line) => ['-e', line]);
}

const TERMINAL_APP_SCRIPT = appleScriptArgs([
  'on run argv',
  'set d to item 1 of argv',
  'set c to "cd " & quoted form of d',
  'if (count of argv) > 1 then',
  '  set c to c & " &&"',
  '  repeat with i from 2 to (count of argv)',
  '    set c to c & " " & quoted form of (item i of argv)',
  '  end repeat',
  'end if',
  'tell application "Terminal"',
  '  activate',
  '  do script c',
  'end tell',
  'end run'
]);

const ITERM_SCRIPT = appleScriptArgs([
  'on run argv',
  'set d to item 1 of argv',
  'set c to "cd " & quoted form of d',
  'if (count of argv) > 1 then',
  '  set c to c & " &&"',
  '  repeat with i from 2 to (count of argv)',
  '    set c to c & " " & quoted form of (item i of argv)',
  '  end repeat',
  'end if',
  'tell application "iTerm"',
  '  activate',
  '  set w to (create window with default profile)',
  '  tell current session of w to write text c',
  'end tell',
  'end run'
]);

export const BUILTIN_TERMINALS: Record<string, BuiltinTerminal> = {
  'terminal-app': {
    executable: 'osascript',
    platforms: ['darwin'],
    window: {
      open: [...TERMINAL_APP_SCRIPT, '--', CWD_PLACEHOLDER],
      agent: [...TERMINAL_APP_SCRIPT, '--', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER]
    }
  },
  iterm2: {
    executable: 'osascript',
    platforms: ['darwin'],
    // osascript is always present on macOS, so it cannot prove iTerm2 is
    // installed. Require the app bundle before auto-selecting iTerm2 as default.
    requiredAppBundles: ['/Applications/iTerm.app', '/Applications/iTerm2.app'],
    window: {
      open: [...ITERM_SCRIPT, '--', CWD_PLACEHOLDER],
      agent: [...ITERM_SCRIPT, '--', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER]
    }
  },
  'windows-terminal': {
    executable: 'wt',
    platforms: ['win32'],
    // `wt` treats `;` as a command delimiter even inside a single argv element,
    // so a cwd or agent argument containing `;` would silently start extra panes
    // or commands. Discrete Node argv cannot make `;` safe here, so the adapter
    // fails closed on it rather than guessing at wt's escaping rules.
    unsafeSubstitutionChars: [';'],
    window: {
      // `-w -1` forces a brand-new window regardless of the user's
      // windowingBehavior setting, so window mode is deterministic.
      open: ['-w', '-1', '-d', CWD_PLACEHOLDER],
      agent: ['-w', '-1', '-d', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER]
    },
    tab: {
      open: ['-w', '0', 'nt', '-d', CWD_PLACEHOLDER],
      agent: ['-w', '0', 'nt', '-d', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER]
    }
  },
  'gnome-terminal': {
    executable: 'gnome-terminal',
    platforms: ['linux'],
    window: {
      open: ['--window', `--working-directory=${CWD_PLACEHOLDER}`],
      agent: ['--window', `--working-directory=${CWD_PLACEHOLDER}`, '--', COMMAND_PLACEHOLDER]
    },
    tab: {
      open: ['--tab', `--working-directory=${CWD_PLACEHOLDER}`],
      agent: ['--tab', `--working-directory=${CWD_PLACEHOLDER}`, '--', COMMAND_PLACEHOLDER]
    }
  },
  konsole: {
    executable: 'konsole',
    platforms: ['linux'],
    window: {
      open: ['--workdir', CWD_PLACEHOLDER],
      agent: ['--workdir', CWD_PLACEHOLDER, '-e', COMMAND_PLACEHOLDER]
    },
    tab: {
      open: ['--new-tab', '--workdir', CWD_PLACEHOLDER],
      agent: ['--new-tab', '--workdir', CWD_PLACEHOLDER, '-e', COMMAND_PLACEHOLDER]
    }
  },
  kitty: {
    executable: 'kitty',
    platforms: ['linux'],
    window: {
      open: ['--directory', CWD_PLACEHOLDER],
      agent: ['--directory', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER]
    }
  },
  wezterm: {
    executable: 'wezterm',
    platforms: ['linux'],
    window: {
      open: ['start', '--cwd', CWD_PLACEHOLDER],
      agent: ['start', '--cwd', CWD_PLACEHOLDER, '--', COMMAND_PLACEHOLDER]
    }
  },
  alacritty: {
    executable: 'alacritty',
    platforms: ['linux'],
    window: {
      open: ['--working-directory', CWD_PLACEHOLDER],
      agent: ['--working-directory', CWD_PLACEHOLDER, '-e', COMMAND_PLACEHOLDER]
    }
  },
  xterm: {
    executable: 'xterm',
    platforms: ['linux'],
    cwdViaSpawn: true,
    window: {
      open: [],
      agent: ['-e', COMMAND_PLACEHOLDER]
    }
  }
};

// Preference order used to pick a default terminal when the user has not
// configured one. Terminal.app is always present on macOS; Windows Terminal is
// the modern default console on Windows; Linux probes common emulators.
const DEFAULT_TERMINAL_ORDER: Record<string, string[]> = {
  darwin: ['iterm2', 'terminal-app'],
  win32: ['windows-terminal'],
  linux: ['gnome-terminal', 'konsole', 'kitty', 'wezterm', 'alacritty', 'xterm']
};

export function builtinTerminalIdsForPlatform(platform: NodeJS.Platform): string[] {
  return Object.entries(BUILTIN_TERMINALS)
    .filter(([, term]) => term.platforms.includes(platform))
    .map(([id]) => id);
}

export interface ExecutableProbe {
  platform: NodeJS.Platform;
  pathEnv: string;
  pathext: string;
  isExecutableFile: (candidate: string) => boolean;
  // Whether a GUI application bundle / launcher directory exists. Used to gate
  // default terminal selection so a Mac without iTerm2 does not silently pick it.
  appBundleExists: (candidatePaths: string[]) => boolean;
}

function defaultIsExecutableFile(platform: NodeJS.Platform): (candidate: string) => boolean {
  return (candidate: string) => {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) {
        return false;
      }
      // On POSIX a plain readable file (e.g. /etc/hosts) is not launchable, so
      // require an execute bit. Windows uses PATHEXT, not the execute mode.
      if (platform === 'win32') {
        return true;
      }
      return (stat.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  };
}

function defaultAppBundleExists(candidatePaths: string[]): boolean {
  return candidatePaths.some((candidate) => {
    try {
      return fs.statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  });
}

export function makeExecutableProbe(
  env: UserConfigEnv,
  overrides: { isExecutableFile?: (candidate: string) => boolean; appBundleExists?: (paths: string[]) => boolean } = {}
): ExecutableProbe {
  return {
    platform: env.platform,
    pathEnv: env.env.PATH ?? '',
    pathext: env.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
    isExecutableFile: overrides.isExecutableFile ?? defaultIsExecutableFile(env.platform),
    appBundleExists: overrides.appBundleExists ?? defaultAppBundleExists
  };
}

// Resolve an executable name to an absolute path using PATH (and PATHEXT on
// Windows). Returns null when the executable cannot be found so callers can fail
// closed with a clear message rather than spawning something that does not exist.
export function resolveExecutable(name: string, probe: ExecutableProbe): string | null {
  const isWindows = probe.platform === 'win32';
  const extensions = isWindows ? ['', ...probe.pathext.split(';').map((ext) => ext.trim()).filter(Boolean)] : [''];
  const hasDirSeparator = name.includes('/') || (isWindows && name.includes('\\'));
  const candidateDirs = hasDirSeparator ? [''] : probe.pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of candidateDirs) {
    const base = dir ? path.resolve(dir, name) : path.resolve(name);
    for (const ext of extensions) {
      const candidate = `${base}${ext}`;
      if (probe.isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export interface ResolvedTerminal {
  id: string;
  source: 'builtin' | 'custom';
  executable: string;
  cwdViaSpawn: boolean;
  supportsTab: boolean;
  agentCapable: boolean;
  unsafeSubstitutionChars: string[];
  argsFor: (mode: TerminalMode, command: string[] | null) => string[];
}

function templateHasCommand(args: string[]): boolean {
  return args.includes(COMMAND_PLACEHOLDER);
}

function builtinResolvedTerminal(id: string, term: BuiltinTerminal): ResolvedTerminal {
  return {
    id,
    source: 'builtin',
    executable: term.executable,
    cwdViaSpawn: Boolean(term.cwdViaSpawn),
    supportsTab: Boolean(term.tab),
    agentCapable: true,
    unsafeSubstitutionChars: term.unsafeSubstitutionChars ? [...term.unsafeSubstitutionChars] : [],
    argsFor: (mode, command) => {
      const group = mode === 'tab' && term.tab ? term.tab : term.window;
      return command ? group.agent : group.open;
    }
  };
}

function customResolvedTerminal(name: string, config: CustomTerminalConfig): ResolvedTerminal {
  const supportsTab = Array.isArray(config.tab_args);
  const cwdViaSpawn = Boolean(config.cwd_via_spawn);
  const windowHasCwd = config.window_args.some((arg) => arg.includes(CWD_PLACEHOLDER));
  const tabHasCwd = supportsTab ? (config.tab_args as string[]).some((arg) => arg.includes(CWD_PLACEHOLDER)) : true;
  if (!cwdViaSpawn && (!windowHasCwd || !tabHasCwd)) {
    throw validationError(
      'Custom terminal does not deliver the working directory.',
      `Add a "${CWD_PLACEHOLDER}" placeholder to the terminal argv, or set cwd_via_spawn: true.`,
      { terminal: name }
    );
  }
  const agentCapable =
    templateHasCommand(config.window_args) && (!supportsTab || templateHasCommand(config.tab_args as string[]));
  return {
    id: name,
    source: 'custom',
    executable: config.executable,
    cwdViaSpawn,
    supportsTab,
    agentCapable,
    unsafeSubstitutionChars: [],
    argsFor: (mode) => (mode === 'tab' && supportsTab ? (config.tab_args as string[]) : config.window_args)
  };
}

export interface TerminalCatalog {
  platform: NodeJS.Platform;
  customTerminals: Record<string, CustomTerminalConfig>;
}

// Imperative launchers (cmux built in, others from plugins) are multi-step CLI flows
// rather than static-argv adapters, so they are not in BUILTIN_TERMINALS; they come
// from the launcher registry (`terminal-launchers.ts`). Their ids belong to the
// terminal namespace, so discovery and unknown-name errors stay in this module.

/** Ids of every static terminal on any platform; a plugin launcher may not reuse them. */
export function builtinTerminalIds(): string[] {
  return Object.keys(BUILTIN_TERMINALS);
}

/** Keys of the `open` result that launcher sections may not take. */
export const OPEN_RESULT_CORE_KEYS: readonly string[] = [
  'taskRoot', 'task', 'cwd', 'launchMode', 'terminal', 'requestedMode', 'actualMode', 'fallbackReason',
  'agent', 'invocation', 'configPath', 'dryRun', 'launched', 'pid'
];

export function availableTerminalNames(catalog: TerminalCatalog): string[] {
  const names = new Set([
    ...builtinTerminalIdsForPlatform(catalog.platform),
    ...terminalLaunchers().filter((launcher) => launcher.available(catalog.platform)).map((launcher) => launcher.id),
    ...Object.keys(catalog.customTerminals)
  ]);
  return [...names].sort();
}

export function resolveTerminal(name: string, catalog: TerminalCatalog): ResolvedTerminal {
  const custom = catalog.customTerminals[name];
  if (custom) {
    return customResolvedTerminal(name, custom);
  }
  const builtin = BUILTIN_TERMINALS[name];
  if (builtin && builtin.platforms.includes(catalog.platform)) {
    return builtinResolvedTerminal(name, builtin);
  }
  throw validationError('Unknown terminal.', 'Choose one of the available terminals or define it under custom_terminals.', {
    terminal: name,
    platform: catalog.platform,
    available: availableTerminalNames(catalog)
  });
}

export function defaultTerminalName(catalog: TerminalCatalog, probe: ExecutableProbe): string {
  const customNames = Object.keys(catalog.customTerminals);
  if (customNames.length === 1) {
    return customNames[0];
  }
  const order = DEFAULT_TERMINAL_ORDER[catalog.platform] ?? [];
  for (const id of order) {
    const term = BUILTIN_TERMINALS[id];
    if (!resolveExecutable(term.executable, probe)) {
      continue;
    }
    // A terminal that gates on an app bundle (e.g. iTerm2) is only auto-selected
    // when that bundle exists; otherwise fall through to the next candidate
    // (e.g. Terminal.app, which is always present on macOS).
    if (term.requiredAppBundles && !probe.appBundleExists(term.requiredAppBundles)) {
      continue;
    }
    return id;
  }
  throw validationError(
    'No default terminal is available on this platform.',
    'Install a supported terminal or set terminal.default (and custom_terminals) in launch.yaml.',
    { platform: catalog.platform, probed: order }
  );
}

export interface TerminalModeResolution {
  requestedMode: TerminalMode;
  actualMode: TerminalMode;
  fallbackReason: string | null;
}

export function resolveTerminalMode(supportsTab: boolean, requested: TerminalMode): TerminalModeResolution {
  if (requested === 'tab' && !supportsTab) {
    return { requestedMode: 'tab', actualMode: 'window', fallbackReason: 'terminal-does-not-support-tab' };
  }
  return { requestedMode: requested, actualMode: requested, fallbackReason: null };
}

function assertPlaceholders(arg: string, terminalOrAgent: string): void {
  // Reject a malformed/unterminated placeholder such as `{{evil` or `a{{b`. Any
  // `{{` that is not part of a well-formed `{{token}}` fails closed.
  const stripped = arg.replace(PLACEHOLDER_RE, '');
  if (stripped.includes('{{')) {
    throw validationError('Malformed placeholder in argument template.', `Only "${CWD_PLACEHOLDER}" and "${COMMAND_PLACEHOLDER}" are supported; close every "{{" with "}}".`, {
      source: terminalOrAgent,
      argument: arg
    });
  }
  const tokens = arg.match(PLACEHOLDER_RE) ?? [];
  for (const token of tokens) {
    if (token === COMMAND_PLACEHOLDER) {
      if (arg !== COMMAND_PLACEHOLDER) {
        throw validationError(
          'The command placeholder must be a standalone argument.',
          `Use "${COMMAND_PLACEHOLDER}" as its own argv element, not embedded in another string.`,
          { source: terminalOrAgent, argument: arg }
        );
      }
      continue;
    }
    if (token !== CWD_PLACEHOLDER) {
      throw validationError('Unknown placeholder in argument template.', `Only "${CWD_PLACEHOLDER}" and "${COMMAND_PLACEHOLDER}" are supported.`, {
        source: terminalOrAgent,
        argument: arg,
        placeholder: token
      });
    }
  }
}

// Validate a full terminal argv template (window + optional tab) at config-read
// time so a malformed or unknown placeholder in a not-currently-selected mode
// still fails closed rather than only when that mode is used.
export function assertTerminalTemplatePlaceholders(name: string, config: CustomTerminalConfig): void {
  const source = `terminal:${name}`;
  for (const arg of config.window_args) {
    assertPlaceholders(arg, source);
  }
  if (Array.isArray(config.tab_args)) {
    for (const arg of config.tab_args) {
      assertPlaceholders(arg, source);
    }
  }
}

// Agent args are literal and never templated: no placeholder is substituted into
// an agent command, so any `{{…}}` (or unterminated `{{`) in a custom agent arg
// is a configuration error rather than a silently pass-through string.
export function assertAgentArgsHaveNoPlaceholders(name: string, args: string[]): void {
  for (const arg of args) {
    if (arg.includes('{{')) {
      throw validationError('Coding agent arguments cannot contain placeholders.', 'Agent args are passed literally; remove the "{{…}}" token.', {
        source: `agent:${name}`,
        argument: arg
      });
    }
  }
}

// Substitute `{{cwd}}` and `{{command}}` in an argv template. Every element is a
// literal string handed to spawn without a shell, so paths and arguments with
// spaces, Unicode, quotes, or shell metacharacters are passed verbatim and are
// never interpreted by a shell.
export function substituteArgs(
  template: string[],
  options: { cwd: string; command: string[] | null; source: string }
): string[] {
  const result: string[] = [];
  for (const arg of template) {
    assertPlaceholders(arg, options.source);
    if (arg === COMMAND_PLACEHOLDER) {
      if (options.command) {
        result.push(...options.command);
      }
      continue;
    }
    result.push(arg.split(CWD_PLACEHOLDER).join(options.cwd));
  }
  return result;
}

export interface TerminalInvocation {
  executable: string;
  args: string[];
  cwd: string | null;
}

export function buildTerminalInvocation(
  terminal: ResolvedTerminal,
  options: { mode: TerminalMode; cwd: string; command: string[] | null }
): TerminalInvocation {
  if (options.command && !terminal.agentCapable) {
    throw validationError(
      'Selected terminal cannot launch a coding agent.',
      `Add a "${COMMAND_PLACEHOLDER}" placeholder to the terminal argv, or choose a terminal that supports running a command.`,
      { terminal: terminal.id }
    );
  }
  // Some terminals reparse specific characters even inside a single argv element
  // (e.g. wt splits on `;`). Fail closed when a substituted value carries one,
  // because a discrete Node argv cannot make it safe.
  if (terminal.unsafeSubstitutionChars.length > 0) {
    const substituted = [options.cwd, ...(options.command ?? [])];
    for (const value of substituted) {
      const offending = terminal.unsafeSubstitutionChars.find((char) => value.includes(char));
      if (offending) {
        throw validationError(
          'A path or agent argument contains a character this terminal cannot safely receive.',
          `The ${terminal.id} terminal reparses "${offending}"; move or rename the workspace, or choose another terminal.`,
          { terminal: terminal.id, character: offending, value }
        );
      }
    }
  }
  const template = terminal.argsFor(options.mode, options.command);
  const args = substituteArgs(template, {
    cwd: options.cwd,
    command: options.command,
    source: `terminal:${terminal.id}`
  });
  return {
    executable: terminal.executable,
    args,
    cwd: terminal.cwdViaSpawn ? options.cwd : null
  };
}
