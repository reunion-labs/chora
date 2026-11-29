# Remote workspace opening

This feature adds an explicit remote branch without changing local `open` output.
It opens an existing Linux active task root, never a repository beneath it, and
does not start a coding agent, resume a session, create a remote task or sync code.
The CLI core is implemented; native App behavior remains a separate GUI gate.

Direction matters: this branch runs **on the graphical client** and reaches the
remote host over a configured SSH connection. The inverse situation — the agent
already runs on the remote host inside a Cursor Remote-SSH integrated terminal —
uses a separate branch, `chora open <task> --ide cursor`, which posts back
to the connected desktop window over the terminal's inherited
`VSCODE_IPC_HOOK_CLI` channel without SSH. Neither branch substitutes for the
other; a plain SSH session without an IDE channel has neither capability and
remains a manual-handoff case. See
[the in-session IDE contract](cli-contract.md#open-the-task-ide-from-inside-a-connected-remote-ssh-session).

## Configuration and invocation

On the graphical client, configure user-global `launch.yaml` with
`schema_version: 2`. All schema-v1 local fields and their defaults keep their
meaning; v1 remains accepted and files are never automatically migrated.
There is no task/root override, remote default target or remote default App.

```bash
chora open exact-task-id --target dev --app cursor-remote --dry-run --json
chora open exact-task-id --target dev --app cursor-remote --json
```

Both flags are mandatory for the remote branch. `--agent`, `--terminal` and
`--mode` conflict with it. Selectors are exact directory names, ids or slugs,
not URIs, paths or `host:task` strings. Run real opens on the graphical client;
an SSH runtime is refused, although read-only remote dry-run is allowed there.
The global `--root` is not a remote target override; the selected target's
`task_root` is authoritative.

See the [checkout-only three-App configuration](../examples/remote-open/launch-v2.yaml)
and [protocol demonstration](../examples/remote-open/README.md). These examples
are source-repository assets, not files installed by the npm package. Replace
example aliases/paths yourself; Chora does not edit user configuration.

Target/App config keys and explicit CLI selections share one ID validator:
nonempty, not whitespace-only, valid Unicode, no ASCII control characters or
DEL, at most 4096 UTF-16 code units. Values are preserved exactly, not trimmed
or normalized. Every configured key and selected ID is checked before SSH;
after validated locate supplies the remote task, the complete driver request
is checked before either argv launch or driver execution. Request/result ID
schemas carry the same safe-text/nonblank constraints (runtime additionally
enforces its code-unit length cap).

Each `remote_targets.<id>` accepts only:

- `ssh_host`: existing SSH Host alias, matching `[A-Za-z0-9_][A-Za-z0-9_.-]*`;
  configure username, port and jump host in your own SSH config. The schema
  validation issue for any other shape embeds an adapt-ready
  `Host dev-main` / `HostName` / `User` block, so an agent can walk a first-time
  user through alias setup without inventing flags.
- `task_root`: normalized absolute Linux path; a
  configured root symlink may resolve to its canonical root, but `tasks/` and task
  entries cannot be symlinks. A root is required.
- `executable`: executable name or path, default is the CLI name (`chora`).
  A distribution whose product identity sets `remoteKeyPrefix` (see
  [Plugins](plugins.md)) also accepts `<prefix>_root` and `<prefix>_executable`
  as its primary keys, with at most one of each pair; every spelling normalizes
  to the same target, so nothing else in this document depends on which one a
  file uses.
- `connect_timeout_seconds`: integer 1–60, default 10; each command also has a
  60-second total timeout and a 1 MiB combined stdout/stderr output limit.

Every `remote_apps.<id>` requires `kind`, `executable` and a nonempty `platforms`
array (`darwin`, `linux`, `win32`). Two kinds are supported:

- `argv-v1`: `open_args` is an argv array (at most 128 elements). Scalar
  placeholders: `sshHost`, `targetId`, `taskId`, `taskSlug`, `displayName`,
  `remoteTaskRoot`, `sshHostUriComponent`, `remoteTaskRootUriPath`.
  Use double braces, for example `{{remoteTaskRoot}}`. Unknown, nested or
  unbalanced placeholders fail closed. All App templates are checked before SSH.
  The URI scalars percent-encode a host component and individual path segments;
  the App-specific URI scheme belongs to configuration, not the core.
- `exec-json-v1`: optional `args` is literal startup argv (at most 32 elements;
  no placeholders). Optional `driver_options` is a JSON object, passed unchanged
  as `request.app.driverOptions`, with no interpolation. Limits: depth 8, 4096
  nodes and 16 KiB serialized UTF-8. Unknown config keys fail closed. App-specific
  options, versions or profile selections belong inside `driver_options`.

Arguments are passed without a local shell. This does not make a shell executable
or an App's own command-string parser safe: drivers must quote any downstream
shell invocation correctly, and must not concatenate paths into shell scripts.
Invalid Unicode and control characters in protocol identity/path/argv text fail.

## Read-only remote discovery

The only remote lookup is a fixed, POSIX-quoted command:

```text
CHORA_AUTO_UPDATE=0 <executable> --root <task_root> --no-auto-update --json locate -- <selector>
```

The remote shell receives an `CHORA_AUTO_UPDATE=0` prefix, and locate CLIs
new enough to support the flag additionally receive `--no-auto-update`: the
read-only probe must never schedule a detached update check or install on the
remote machine. The env prefix is the switch understood by older CLIs, so the
fixed `--version` diagnostic uses only it (`CHORA_AUTO_UPDATE=0 <exe>
--version`) and stays compatible with releases that predate the flag.

`locate` shares the local exact-active resolver: exact directory takes precedence;
id and slug share a namespace; zero/multiple matches fail; malformed unrelated
manifests and terminating entries do not become matches. Before returning it
rechecks the physical `tasks/` and task directories against the canonical root.
Local `open` keeps its logical taskRoot/cwd; `locate` exposes canonical
`agentRoot`, `tasksRoot`, `taskRoot`, task name, selector and manifest identity.
It writes no implicit task log and is usable in SSH sessions.
These best-effort rechecks are not an OS sandbox against concurrent same-user
filesystem replacement after the final check.

The client requires a protocol-v1 `locate` envelope on Linux, validates exact
identity and parent relationships, and fails closed on invalid/oversized JSON.
The runner preserves real `ENOBUFS` output overflow separately from exit status.
Locate, version-probe and driver output limits are checked before generic
nonzero-exit handling, for both stdout and stderr; a locate overflow returns a
size-limit error immediately and never triggers the version probe. This also
handles children killed at the buffer limit with a null process exit status.
For a nonzero result it first recognizes structured Chora JSON errors.
Only if absent, a fixed `--version` probe diagnoses older CLIs.
It carries the same remote-shell `CHORA_AUTO_UPDATE=0` prefix and no other
flag, so it never schedules remote background work and remains runnable on CLIs
older than `--no-auto-update`.
It never parses human-language errors for business decisions, lists tasks as a
fallback, tries a user shell helper, upgrades software or retries a GUI launch.
The remote installation must contain this `locate` implementation; the current
source package version alone is not a capability guarantee.

Every remote-open error is written so another agent can act without reading
source. Unknown `--target`/`--app` (`CONFIG_ERROR`) carries `configPath` and
`configuredTargets`/`configuredApps`, distinguishing a missing v2 section from
an id typo; a missing local ssh/App executable reports `sshFound`/`appFound`.
Locate failures split into three structured cases keyed by
`details.diagnosis`:

- `remote-cli-error`: the remote Chora CLI returned its own structured
  error. `details.remoteCode` plus `remoteCommand`, the exact POSIX-quoted
  locate command, are enough to rerun it on that host. `NODE_UNSUPPORTED`
  means the Node.js running the CLI in the non-interactive SSH environment is
  older than 22 (the npm bin starts through `#!/usr/bin/env node`, so that
  environment's `PATH` decides): rerun `remoteCommand` over the same
  non-interactive SSH, not in an interactive shell that may load another Node,
  and make Node 22+ the one it finds;
- `locate-failed-version-readable`: non-interactive locate failed (its exit
  status is in `details.status`, e.g. 255 or 137) while `--version` returned
  `details.remoteVersion`. This is intentionally indeterminate — the transport
  may have been interrupted even though a second connection worked, so the
  envelope never claims the CLI is old. Re-run the exact `remoteCommand` with
  the same SSH options; upgrade the remote installation only after that rerun
  confirms locate is unsupported (`requiredCapability: locate protocol 1`),
  otherwise follow `details.checks`;
- `ssh-or-remote-executable-unavailable`: `remoteVersion: null`, `sshHost`,
  `remoteExecutable`, `agentRoot`, `connectTimeoutSeconds`, `interactiveConnect`
  (`ssh <alias>`) and ordered `details.checks`.

The ordered checks are themselves exact command lines that reuse the real
non-interactive SSH options, including `RemoteCommand=none`, so a user
`RemoteCommand` directive cannot make a self-check fail before networking while
production behaves differently: alias resolution (`ssh -G <alias>`),
non-interactive login (a copyable `ssh <full real options> -- <alias> 'true'`
line — install a key only after an interactive `ssh <alias>` run confirms an
authentication failure), host-key trust, network reachability, and the remote
executable on the non-interactive PATH (a copyable
`ssh <full real options> -- <alias> 'CHORA_AUTO_UPDATE=0 <exe> --version'`
line, carrying the same read-only env prefix as the production probe; an
interactive shell is not evidence because it may load a different PATH). Each copyable line
has its **entire outer argv** POSIX-quoted, including the last argument, which
is itself quoted for the remote shell; pasting it into a POSIX shell (bash or
zsh on macOS/Linux; Git Bash or WSL on Windows) therefore reconstructs the
exact production argv and survives spaces, apostrophes, Unicode and shell
metacharacters. The production SSH transport passes argv directly and needs no
local shell; the quoting only protects human copy-paste.

Raw SSH and driver stdout/stderr are never copied into error results, including
locale-dependent messages such as `Permission denied`; the checks above replace
them. Present the checks in order for the user to run, then retry the original
command unchanged; only the explicit host-key/auth steps use an interactive
`ssh <alias>`.

SSH uses a separate noninteractive connection: `-T`, `BatchMode=yes`, strict
host-key checks, `UpdateHostKeys=no`, no local commands, no forwarding and no
connection sharing; the validated alias follows `--`. Missing authentication or
trusted host keys require separate user setup, not automatic login or key writes.
Existing user SSH config, ProxyCommand/ProxyJump helpers, remote login hooks and
server audit logs remain user/system-controlled; this is not a sandbox or a
promise that those external programs never write anything.

## exec-json-v1 protocol

Core writes one [request JSON](json-schemas/driver-request.schema.json) to stdin;
driver stdout must contain exactly one [response JSON](json-schemas/driver-response.schema.json),
without banners, and the process must exit 0 for a valid response, including
`needs-user-action` and `unsupported`. Driver process failure is a validation
error. Raw driver/SSH stdout and stderr are not copied into error results.

The driver owns product-specific lifecycle and binding state. It must match
`targetId`, SSH alias, `taskId` and canonical `remoteTaskRoot` exactly and return
the same `requestId`. Zero matches are explicit; multiple matches are always
rejected. Display names are labels, never binding keys. `workspaceHandle` is
null until known. The required cwd is the fixed task root, not whichever cwd
an earlier interactive shell later changed to. Do not introduce a generic
workflow DSL, `new-terminal` operation, or global hotkey/profile rewrite.

| Status | CLI exit/envelope | Meaning |
| --- | --- | --- |
| `planned` | 0, `data` | Dry-run only; no open occurred. |
| `accepted-unverified` | 0, `data` | At least one successful performed launch step; no workspace readback proof. |
| `verified` | 0, `data` | Exactly one workspace, nonnull handle and matching `firstOpen` / `app-readback` evidence. |
| `needs-user-action` | 2, `REMOTE_NEEDS_USER_ACTION` | Required user action explained by `reason`; full result in `error.details.result`. |
| `unsupported` | 1, `REMOTE_UNSUPPORTED` | Unsupported operation explained by `reason`; full result in `error.details.result`. |

`data.kind: remote` selects the [remote data schema](json-schemas/remote-open-data.schema.json).
The [remote state-error schema](json-schemas/remote-open-error.schema.json) checks
the two code-to-result.status mappings; the success schema excludes those states.
`opened` is true only for `verified`; it says nothing about later terminal
inheritance. `argv-v1` always returns `planned` or `accepted-unverified`, never
`verified`. Native-new-Terminal and reconnect capabilities are independently
`unverified`, `verified` or `unsupported`. Claiming native-new-Terminal verification
requires matching `native-terminal-probe` evidence; reconnect requires its own
`app-readback` evidence. A created terminal through a Chora driver is not
an App-native new-Terminal probe. Schemas describe shape; runtime additionally
enforces these binding/state/evidence invariants.

Every step reports `id`, `kind` (`read` or `launch`), `ran` and `status` (null if
not run; 0 if successful). A failed/inconsistent step is rejected. During
real `accepted-unverified`, at least one step must be `kind: launch`, `ran: true`,
`status: 0`; empty, read-only or entirely unrun steps cannot claim acceptance.
Read-only discovery of an already-open workspace may instead return `verified`
with the exact workspace handle, one match and required App readback evidence;
it does not need to fabricate a launch step. During
dry-run the driver may only read/probe: no launch, focus, create or write. It
cannot return `accepted-unverified`/`verified` or a performed launch step.
The driver is trusted user-installed code, not sandboxed: the core checks its
reported evidence and plan but cannot detect concealed effects or fabricated
readbacks. Review the executable before granting that trust. Core itself does
not change workspace, manifest, SSH/App settings or write implicit logs; an
explicit global `--log-dir` intentionally writes the result locally.

## Initial App boundaries and GUI acceptance

| App configuration | Initial delivery | Native new Terminal / recovery gate |
| --- | --- | --- |
| Cursor | Experimental `argv-v1` Remote SSH URI example; local executable and Remote SSH extension required. | Actual folder opening, native Terminal, reconnect and App reopen must be measured on the user's installed version. No verified status from argv. |
| Native CMUX | `exec-json-v1` protocol demonstration and driver contract, not a working native GUI adapter. The existing local `--terminal cmux` TUI launcher is a different path. | A production driver must list/read exact host+canonical cwd, create/reuse then re-read, and separately prove native tab/split, SSH reconnect and reopen. Remote-helper installation needs its own approval. |
| iTerm2 | Driver options and conditional binding design; demonstration does not create a profile or terminal. | Only New Tab with Current Profile / Duplicate Tab are candidate supported native entries. Ordinary default-profile Cmd-T is unsupported. Preserve unrelated profiles/hotkeys. |

Any App whose driver depends on a registration the user made beforehand must match one registered SSH host + canonical folder, never a child Git worktree; a confirmed missing registration returns `needs-user-action` with `reason: needs-user-registration`, and duplicate matches fail closed.

There is no real-GUI acceptance in this SSH-only implementation environment.
For each installed App/version/OS, record separate evidence for first open,
native tab/pane creation, a later manual `cd` followed by native creation
(expected cwd stays the task root), SSH reconnect and App reopen. Read the
actual host and canonical cwd from each resulting terminal, not only its title.
Use a disposable task with spaces/Unicode, and a second task to expose cross-task
reuse. Inspect exact match count before and after; registration/focus/creation
must not happen in dry-run. See [acceptance gates](acceptance.md#remote-open-acceptance).
