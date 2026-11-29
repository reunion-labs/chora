import path from 'node:path';
import { z } from 'zod';
import { displayName, productEnv } from './distribution.js';
import { validationError } from './errors.js';
import { remoteKeys, remotePathSchema, remoteTextSchema, type RemoteTargetConfig } from './remote-config.js';
import { isTerminatingName } from './reclaim.js';
import { run, type RunOptions, type RunResult } from './shell.js';

export type RemoteRunner = (executable: string, args: string[], options: RunOptions) => RunResult;
export const REMOTE_OUTPUT_LIMIT = 1024 * 1024;

export function assertRemoteOutputLimit(result: RunResult, label: string): void {
  if (result.outputLimitExceeded || Buffer.byteLength(result.stdout, 'utf8') + Buffer.byteLength(result.stderr, 'utf8') > REMOTE_OUTPUT_LIMIT) {
    throw validationError(`${label} output exceeds the size limit.`);
  }
}

export function quotePosix(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function posixCommand(argv: string[]): string {
  return argv.map(quotePosix).join(' ');
}

export function remoteLocateArgv(target: RemoteTargetConfig, selector: string): string[] {
  // --no-auto-update makes the read-only locate discovery explicit for any
  // remote CLI new enough to know the flag: the remote invocation must never
  // schedule a detached update check/install. The remote shell command built
  // in buildSshArgs additionally exports <PREFIX>_AUTO_UPDATE=0 so the
  // guarantee does not rely on this flag alone.
  return [target.executable, '--root', target.task_root, '--no-auto-update', '--json', 'locate', '--', selector];
}

// Fixed environment exported to the REMOTE shell for every locate/version
// probe. The env prefix is the only switch understood by old CLIs that predate
// --no-auto-update, so the version probe stays compatible with them; SSH
// SendEnv/AcceptEnv is not assumed. The value is a constant token, exported under
// every prefix the product answers to, because the remote CLI may be an older
// release that only knows a legacy name.
export function remoteReadOnlyEnv(): Record<string, string> {
  return productEnv('AUTO_UPDATE', '0');
}

function remoteShellCommand(command: string[]): string {
  const envPrefix = Object.entries(remoteReadOnlyEnv()).map(([name, value]) => `${name}=${quotePosix(value)}`).join(' ');
  return `${envPrefix} ${posixCommand(command)}`;
}

export function buildSshArgs(target: RemoteTargetConfig, command: string[]): string[] {
  return [
    '-T', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${target.connect_timeout_seconds}`,
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
    '-o', 'PermitLocalCommand=no', '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'RemoteCommand=none',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no',
    '--', target.ssh_host, remoteShellCommand(command)
  ];
}

// A user-facing command line for a POSIX local shell that carries the same
// options as a real call. Every outer argv element is POSIX-quoted, including
// the final element which is already quoted for the REMOTE shell; joining raw
// argv would let the local shell consume the inner quotes and split the remote
// command (breaking spaced paths and allowing copy-paste injection).
export function nonInteractiveSshCommandLine(target: RemoteTargetConfig, command: string[]): string {
  return posixCommand(['ssh', ...buildSshArgs(target, command)]);
}

const POSIX_SHELL_SCOPE = 'run in a POSIX shell (bash/zsh on macOS or Linux; Git Bash or WSL on Windows; the production SSH transport passes argv directly and needs no shell)';

// Ordered, self-contained diagnostics for agents guiding a user whose SSH path
// fails. They intentionally never include remote stderr: SSH messages are
// locale-dependent and the design never parses them for business decisions.
export function sshGuidanceChecks(target: RemoteTargetConfig, remoteVersionArgv: string[]): string[] {
  const alias = target.ssh_host;
  return [
    `Alias resolution: run "ssh -G ${alias}" and confirm the resolved hostname, user and port; if the alias is missing, add a Host block for "${alias}" to ~/.ssh/config (HostName, User, optionally Port and ProxyJump).`,
    `Non-interactive login: ${POSIX_SHELL_SCOPE}: "${nonInteractiveSshCommandLine(target, ['true'])}" must exit 0. The options mirror the real locate call exactly, including RemoteCommand=none, so a configured RemoteCommand directive cannot change the result. If it fails, first run "ssh ${alias}" interactively and read the actual cause; install a key (for example ssh-copy-id ${alias}) only after the output confirms an authentication failure.`,
    `Host key trust: StrictHostKeyChecking=yes is used, so connect once interactively with "ssh ${alias}" and accept the fingerprint, or pre-populate known_hosts.`,
    `Network reachability: the connect timeout is ${target.connect_timeout_seconds} seconds; check VPN, network and any ProxyJump when the host is unreachable.`,
    `Remote executable on the non-interactive PATH: ${POSIX_SHELL_SCOPE}: "${nonInteractiveSshCommandLine(target, remoteVersionArgv)}" (an interactive shell is not evidence, because it may load a different PATH). If it cannot find "${target.executable}", fix the non-login PATH or set ${remoteKeys().executable} to an absolute path in launch.yaml.`
  ];
}

export const remoteLocationSchema = z.object({
  schemaVersion: z.literal(1), selector: remoteTextSchema, platform: z.literal('linux'),
  agentRoot: remotePathSchema, tasksRoot: remotePathSchema, taskRoot: remotePathSchema,
  taskName: remoteTextSchema,
  task: z.object({ id: remoteTextSchema, slug: remoteTextSchema, workspaceName: remoteTextSchema.nullable() })
});
export type RemoteLocation = z.infer<typeof remoteLocationSchema>;

function parseJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}

export function parseRemoteLocation(stdout: string, selector: string): RemoteLocation {
  const parsed = z.object({ ok: z.literal(true), command: z.literal('locate'), data: remoteLocationSchema }).safeParse(parseJson(stdout));
  if (!parsed.success) {
    throw validationError('Remote locate returned an incompatible response.', `Use a remote ${displayName()} CLI with locate protocol version 1 on Linux.`);
  }
  const result = parsed.data.data;
  if (result.selector !== selector ||
      ![result.taskName, result.task.id, result.task.slug].includes(selector) ||
      result.taskName !== path.posix.basename(result.taskRoot) ||
      result.tasksRoot !== path.posix.join(result.agentRoot, 'tasks') ||
      path.posix.dirname(result.taskRoot) !== result.tasksRoot || isTerminatingName(result.taskName)) {
    throw validationError('Remote locate identity or containment mismatch.', 'Inspect the remote active task and retry with its exact directory name.');
  }
  return result;
}

export function discoverRemoteTask(
  sshExecutable: string, target: RemoteTargetConfig, selector: string, runner: RemoteRunner = run
): { location: RemoteLocation; args: string[] } {
  const locateArgv = remoteLocateArgv(target, selector);
  const args = buildSshArgs(target, locateArgv);
  const options = { allowFailure: true, timeoutMs: 60_000, maxBufferBytes: REMOTE_OUTPUT_LIMIT, input: '' };
  const result = runner(sshExecutable, args, options);
  assertRemoteOutputLimit(result, 'Remote locate');
  if (result.status !== 0) {
    const failureSchema = z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) });
    const stderrFailure = failureSchema.safeParse(parseJson(result.stderr));
    const structured = stderrFailure.success ? stderrFailure : failureSchema.safeParse(parseJson(result.stdout));
    if (structured.success) {
      throw validationError('Remote task resolution failed.',
        `The remote ${displayName()} CLI rejected locate with code ${structured.data.error.code}. Re-run ${posixCommand(locateArgv)} on host ${target.ssh_host} (or over SSH) and resolve that remote error; the remote message is not copied here.`,
        {
          diagnosis: 'remote-cli-error',
          status: result.status, remoteCode: structured.data.error.code,
          sshHost: target.ssh_host, remoteCommand: posixCommand(locateArgv)
        });
    }
    // Old Commander versions may print human text. Probe the fixed version
    // command instead of parsing localized stderr or falling back to ls.
    const versionArgv = [target.executable, '--version'];
    const version = runner(sshExecutable, buildSshArgs(target, versionArgv), options);
    assertRemoteOutputLimit(version, 'Remote version probe');
    const versionText = version.stdout.trim();
    const remoteVersion = version.status === 0 && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(versionText) ? versionText : null;
    if (remoteVersion) {
      // A readable version after a failed locate is not proof of an old CLI:
      // the locate transport may have been interrupted (ssh exit 255, a killed
      // 137 process, a timeout) even when a second connection works. Report the
      // observations and let a human confirm the missing capability; an
      // unsupported-command reply on rerun is the upgrade trigger.
      throw validationError('Remote locate failed while the remote version is readable.',
        `Non-interactive locate on ${target.ssh_host} exited ${result.status}, while "${target.executable} --version" returned ${remoteVersion}; the cause is not determined. Re-run ${nonInteractiveSshCommandLine(target, locateArgv)} with the same options: upgrade ${displayName()} on that host only after it reports locate unsupported (required capability: locate protocol 1); if it fails identically, follow error.details.checks. No ls, shell-helper, retry or auto-upgrade fallback is used.`,
        {
          diagnosis: 'locate-failed-version-readable',
          status: result.status, remoteVersion, requiredCapability: 'locate protocol 1',
          sshHost: target.ssh_host, remoteCommand: posixCommand(locateArgv),
          interactiveConnect: `ssh ${target.ssh_host}`,
          checks: sshGuidanceChecks(target, versionArgv)
        });
    }
    throw validationError('Remote locate is unavailable.',
      `SSH could not run ${displayName()} on ${target.ssh_host}: the Host alias is missing, non-interactive key login or host-key trust failed, the host was unreachable within ${target.connect_timeout_seconds}s, or the remote executable was not found by the non-interactive shell. Follow error.details.checks in order and re-run; raw SSH stderr is intentionally omitted.`,
      {
        diagnosis: 'ssh-or-remote-executable-unavailable',
        status: result.status, remoteVersion: null,
        sshHost: target.ssh_host, remoteExecutable: target.executable,
        agentRoot: target.task_root, connectTimeoutSeconds: target.connect_timeout_seconds,
        remoteCommand: posixCommand(locateArgv),
        interactiveConnect: `ssh ${target.ssh_host}`,
        checks: sshGuidanceChecks(target, versionArgv)
      });
  }
  return { location: parseRemoteLocation(result.stdout, selector), args };
}
