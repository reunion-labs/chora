import { randomUUID } from 'node:crypto';
import { CliError, configError, validationError } from './errors.js';
import { defaultSpawnDetached, type SpawnDetached } from './open.js';
import { isSafeText, remoteIdSchema, remoteKeys } from './remote-config.js';
import { validateDriverRequest, validateDriverResponse, type RemoteDriverRequest, type RemoteDriverResponse } from './remote-protocol.js';
import { assertRemoteOutputLimit, discoverRemoteTask, REMOTE_OUTPUT_LIMIT, type RemoteRunner } from './remote-task.js';
import { run } from './shell.js';
import { makeExecutableProbe, resolveExecutable, type ExecutableProbe } from './terminals.js';
import { readLaunchConfig, resolveUserConfigEnv, type UserConfigEnv } from './user-config.js';
import { displayName } from './distribution.js';

const PLACEHOLDERS = ['sshHost', 'targetId', 'taskId', 'taskSlug', 'displayName', 'remoteTaskRoot', 'sshHostUriComponent', 'remoteTaskRootUriPath'] as const;
type RemoteValues = Record<typeof PLACEHOLDERS[number], string>;

export function renderRemoteArgs(templates: string[], values: RemoteValues): string[] {
  return templates.map((template) => {
    if (/\{\{\{|\}\}\}/.test(template)) throw configError('Malformed remote App placeholder.');
    const remaining = template.replace(/\{\{([^{}]*)\}\}/g, (_match, name: string) => {
      if (!PLACEHOLDERS.includes(name as typeof PLACEHOLDERS[number])) {
        throw configError('Unknown remote App placeholder.', 'Use only the documented generic scalar placeholders.', { name });
      }
      return '';
    });
    if (remaining.includes('{{') || remaining.includes('}}')) throw configError('Malformed remote App placeholder.');
    const arg = template.replace(/\{\{([^{}]*)\}\}/g, (_match, name: string) => values[name as typeof PLACEHOLDERS[number]]);
    if (!isSafeText(arg)) throw validationError('Remote App argument contains invalid text.');
    return arg;
  });
}

export interface RemoteOpenOptions {
  target: string;
  app: string;
  dryRun?: boolean;
  userConfigEnv?: Partial<UserConfigEnv>;
  probe?: ExecutableProbe;
  runner?: RemoteRunner;
  spawnDetached?: SpawnDetached;
}

export interface RemoteOpenResult extends RemoteDriverResponse {
  kind: 'remote';
  schemaVersion: 1;
  taskRoot: string;
  task: RemoteDriverRequest['task'];
  target: { id: string; sshHost: string; agentRoot: string };
  app: { id: string; kind: 'argv-v1' | 'exec-json-v1'; executablePath: string };
  configPath: string;
  dryRun: boolean;
  opened: boolean;
  pid: number | null;
  discovery: { command: string[] };
  invocation: { executable: string; args: string[]; cwd: null };
}

export async function openRemoteTask(selector: string, options: RemoteOpenOptions): Promise<RemoteOpenResult> {
  // Validate selection values before config lookup or any SSH/App subprocess.
  if (!remoteIdSchema.safeParse(options.target).success || !remoteIdSchema.safeParse(options.app).success) {
    throw validationError('Invalid remote target or App ID.', 'Use nonblank safe text IDs matching the configured keys.');
  }
  const trimmed = selector.trim();
  if (!trimmed || !isSafeText(trimmed) || /[\\/:]/.test(trimmed)) {
    throw validationError('Invalid remote task selector.', 'Pass an exact active task id, slug or directory name.');
  }
  const env = resolveUserConfigEnv(options.userConfigEnv);
  const dryRun = Boolean(options.dryRun);
  if (!dryRun && ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'].some((key) => (env.env[key] ?? '').trim())) {
    throw validationError('Run remote open on the local graphical client.', 'This SSH session cannot display an App on your computer.');
  }
  const { config, configPath } = await readLaunchConfig(env);
  const configuredTargets = config.schema_version === 2 && config.remote_targets ? Object.keys(config.remote_targets) : [];
  if (config.schema_version !== 2 || !config.remote_targets || !Object.hasOwn(config.remote_targets, options.target)) {
    throw configError('Unknown remote target.',
      configuredTargets.length === 0
        ? `No remote target is configured in ${configPath}. Add "schema_version: 2" with a remote_targets map: define a Host alias in ~/.ssh/config (HostName/User/Port/ProxyJump, key login), then add remote_targets.<id> with ssh_host and ${remoteKeys().root}, and pass that id as --target.`
        : `Pass --target <id> with a key under remote_targets in ${configPath}; configured ids: ${configuredTargets.join(', ')}. To add "${options.target}", define a matching Host alias in ~/.ssh/config and a remote_targets entry with ssh_host and ${remoteKeys().root}.`,
      { target: options.target, configPath, configuredTargets });
  }
  const configuredApps = config.remote_apps ? Object.keys(config.remote_apps) : [];
  if (!config.remote_apps || !Object.hasOwn(config.remote_apps, options.app)) {
    throw configError('Unknown remote App.',
      configuredApps.length === 0
        ? `No remote App is configured in ${configPath}. Add a remote_apps map entry with kind argv-v1 (executable/platforms/open_args) or exec-json-v1 (executable/platforms, optional args/driver_options), then pass its key as --app.`
        : `Pass --app <id> with a key under remote_apps in ${configPath}; configured ids: ${configuredApps.join(', ')}. Define "${options.app}" with kind argv-v1 or exec-json-v1 before retrying.`,
      { app: options.app, configPath, configuredApps });
  }
  const target = config.remote_targets[options.target];
  const app = config.remote_apps[options.app];
  const probe = options.probe ?? makeExecutableProbe(env);
  if (!app.platforms.some((platform) => platform === probe.platform)) throw validationError('Remote App does not support this client platform.');
  // Validate all templates before running even the read-only SSH discovery.
  const emptyValues = Object.fromEntries(PLACEHOLDERS.map((name) => [name, ''])) as RemoteValues;
  for (const candidate of Object.values(config.remote_apps)) {
    if (candidate.kind === 'argv-v1') renderRemoteArgs(candidate.open_args, emptyValues);
  }
  const sshExecutable = resolveExecutable('ssh', probe);
  const appExecutable = resolveExecutable(app.executable, probe);
  if (!sshExecutable || !appExecutable) {
    throw configError('SSH or remote App executable is unavailable.',
      `Install the missing client or fix its PATH; ${displayName()} never installs ssh or an App. Windows requires PATHEXT resolution and POSIX an execute bit. An App executable can also be set to an absolute path in launch.yaml.`,
      { sshFound: Boolean(sshExecutable), appId: options.app, appExecutable: app.executable, appFound: Boolean(appExecutable) });
  }
  const runner = options.runner ?? run;
  const discovery = discoverRemoteTask(sshExecutable, target, trimmed, runner);
  const location = discovery.location;
  // Task fields only become available after read-only locate. Validate the
  // entire outgoing request before either argv launch or trusted driver code.
  const request = validateDriverRequest({
    protocolVersion: 1, requestId: randomUUID(), operation: 'open-workspace', dryRun,
    app: { id: options.app, driverOptions: app.kind === 'exec-json-v1' ? (app.driver_options ?? {}) : {} },
    target: { id: options.target, sshHost: target.ssh_host },
    task: { id: location.task.id, slug: location.task.slug, displayName: location.task.workspaceName ?? location.task.slug, remoteTaskRoot: location.taskRoot },
    requiredBinding: { host: 'same', cwd: 'task-root', nativeNewTerminal: true }
  });
  let response: RemoteDriverResponse;
  let pid: number | null = null;
  let args: string[];
  if (app.kind === 'argv-v1') {
    args = renderRemoteArgs(app.open_args, {
      sshHost: target.ssh_host, targetId: options.target, taskId: location.task.id,
      taskSlug: location.task.slug, displayName: request.task.displayName, remoteTaskRoot: location.taskRoot,
      sshHostUriComponent: encodeURIComponent(target.ssh_host),
      remoteTaskRootUriPath: location.taskRoot.split('/').map((segment) => encodeURIComponent(segment)).join('/')
    });
    if (!dryRun) {
      try { pid = (await (options.spawnDetached ?? defaultSpawnDetached)(appExecutable, args, null)).pid; }
      catch { throw validationError('Remote App process could not be started.', 'Check the client executable and its permissions.'); }
    }
    response = {
      protocolVersion: 1, requestId: request.requestId, status: dryRun ? 'planned' : 'accepted-unverified',
      binding: { workspaceHandle: null, targetId: options.target, sshHost: target.ssh_host, taskId: location.task.id, remoteTaskRoot: location.taskRoot },
      matchedWorkspaceCount: 0, capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' },
      steps: [{ id: 'open-app', kind: 'launch', ran: !dryRun, status: dryRun ? null : 0 }],
      evidence: [], reason: null, warnings: ['argv-v1 cannot verify the App window or its native new Terminal.']
    };
  } else {
    args = app.args ?? [];
    const result = runner(appExecutable, args, { input: JSON.stringify(request), allowFailure: true, timeoutMs: 60_000, maxBufferBytes: REMOTE_OUTPUT_LIMIT });
    assertRemoteOutputLimit(result, 'Remote App driver');
    if (result.status !== 0) throw validationError('Remote App driver failed.', 'Inspect the trusted driver locally; stdout/stderr are not copied into the result.', { status: result.status });
    response = validateDriverResponse(result.stdout, request);
  }
  const output: RemoteOpenResult = {
    ...response, kind: 'remote', schemaVersion: 1, taskRoot: location.taskRoot,
    task: request.task, target: { ...request.target, agentRoot: location.agentRoot },
    app: { id: options.app, kind: app.kind, executablePath: appExecutable },
    configPath, dryRun, opened: response.status === 'verified', pid,
    discovery: { command: [sshExecutable, ...discovery.args] },
    invocation: { executable: appExecutable, args, cwd: null }
  };
  if (response.status === 'needs-user-action' || response.status === 'unsupported') {
    throw new CliError(response.status === 'needs-user-action' ? 'REMOTE_NEEDS_USER_ACTION' : 'REMOTE_UNSUPPORTED',
      'The remote App has not confirmed an open workspace.', response.status === 'needs-user-action' ? 2 : 1,
      response.reason as string, { result: output });
  }
  return output;
}
