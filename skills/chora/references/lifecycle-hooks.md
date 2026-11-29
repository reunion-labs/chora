# Local lifecycle Hooks (contract v1)

Chora creates and reclaims workspaces. Explicit local scripts and Agent prompts can subscribe
to those operations; dependency installation is one possible Repo Hook. No
installer, package-manager detector, readiness inference, HTTP transport, or
plugin runtime exists in the lifecycle core.

## Configuration

There are exactly two configuration sources:

| Scope | File | Execution count |
| --- | --- | --- |
| Repo | `<repo>/.chora/hooks.json` and explicitly selected child projects' `.chora/hooks.json` | Once per matching Hook in each included config |
| Global workspace | `hooks.json` in the same user configuration directory as `launch.yaml` | Once per event, regardless of repo count |

The global directory is Linux `$XDG_CONFIG_HOME/chora` (default
`~/.config/chora`), macOS `~/Library/Application Support/chora`, or
Windows `%APPDATA%/chora`. `CHORA_CONFIG_HOME` overrides that directory.
There is no agent-root configuration layer, per-workspace override, filter, or
matching DSL; the registry switch below only turns a repository's Hooks off.

Each Hook defaults to `enabled: false` and runs only when its config sets
`enabled: true`. A Repo config is committed with its repository and maintained
by the repository's owners: an enabled Repo Hook runs in every task that
includes the repository, with no separate approval step. Global Hooks are
controlled by the user-owned global file. Chora never creates or enables
either config automatically. Each config has a SHA-256 digest that covers the
exact config bytes and every declared script, prompt and resource, including
relative paths and permission bits. Runs record it, and each run and retry
checks its snapshot against it.

Review a source checkout's configs before creating a workspace, and plan an
existing workspace to see what an event will run:

```bash
chora hooks inspect /path/to/source-repo --json
chora hooks plan <task> --event workspace.create.after --json
```

### Turning off a repository's Hooks

An entry in the repo registry (`<agent-root>/.chora/repos.yaml`) can turn
off every Hook of its repository for that agent root:

```yaml
repos:
  web:
    git_url: git@example.com:team/web.git
    source_preference: local-first
    read_only: false
    hooks: false
```

`chora repo add <name> ... --no-hooks` writes the field. `repo add` rewrites
the whole entry, so pass `--no-hooks` again when re-adding a repository;
`repo scan --write` and `init --repo-dir` keep the field. Without it, the
repository's Hooks run. The value must be the YAML boolean `false`: `no`, `off`
and a quoted `"false"` are strings, and the registry then fails validation with
`CONFIG_ERROR`. The switch belongs to the registry entry, so renaming or removing
the entry turns the repository's committed Hooks back on.

With `hooks: false`, Chora neither reads nor runs any Hook config of that
repository, root or selected child project, for any event: plans have no entry
for it and no run is recorded. Global Hooks are unaffected. The switch is read
whenever an event is planned, so it also applies to existing workspaces:
`start`, `child create`, `add-repo`, `end` and `hooks plan` follow its current value, and
`hooks retry` refuses a run of that repository while it is off. This also
unblocks a task whose repository has a broken committed config until its
owners fix it. `hooks inspect` reads a directory and ignores the switch. To stop
a single Hook instead, set `enabled: false` on it in the owning config. Neither
change affects queued or running processes.

## Events and ordering

| Event | Availability and meaning |
| --- | --- |
| `workspace.create.before` | New workspace plan is valid, before directory creation, refresh or materialization; global Hooks only. Repo configs are not read from source checkouts here. |
| `workspace.create.after` | Repositories, manifest, generated surfaces and operational doctor are available. Emitted once for new creation; resume never replays it. |
| `workspace.repos.added` | Minimal add-repo delta, after provisioning. Only newly added Repo Hooks and one set of global Hooks run. Existing repos and workspace creation events are not replayed. No-op add emits nothing. |
| `workspace.destroy.before` | Original safety checks passed; all destroy/failure closures have been prepared; before archive/removal. |
| `workspace.destroy.after` | Task-root rename committed logical reclamation. `archiveRoot` is the actual returned archive path. Disk reclamation is a separate fact. |
| `workspace.operation.failed` | An entered lifecycle operation failed; includes operation and original error. Notification failure never replaces the original error or recursively emits another failure. Invalid selection/manifest preflight may fail before an event can be formed. |

`child create` is a creation like a new `start`: it emits the same
`workspace.create.before`, `workspace.create.after` and, on failure,
`workspace.operation.failed` events, and the context's `task.parent_id` names
the parent task. `child return` emits no event.

### Execution order

Every lifecycle command runs its Hooks in one fixed sequence, and the CLI prints
it rather than leaving it to be inferred. The `start`, `child create`, `add-repo`
and `end` dry-runs return it as `hookOrder`, a confirmation request returns it as
`details.order`, and `hooks plan` lists an event's Hooks in this order with the
`stage` of each. `hooks plan` uses each Hook's configured executor; pass the
same `--hook-executor` to a lifecycle dry-run to see the order that invocation
uses:

| Step | Stage | Hooks | Performed by |
| --- | --- | --- | --- |
| 1 | `confirm` | Caller prompts of the before event (`workspace.create.before` or `workspace.destroy.before`) | The calling Agent or person, before rerunning the command with `--confirm` |
| 2 | `run` | The other Hooks of the before event | Chora; a blocking failure vetoes the operation |
| 3 | `main` | None | Chora creates the workspace, adds repositories or destroys the workspace |
| 4 | `run` | The other Hooks of the after event (`workspace.create.after`, `workspace.repos.added` or `workspace.destroy.after`), or of `workspace.operation.failed` if the operation failed | Chora |
| 5 | `follow-up` | Caller prompts of that after or failure event | The calling Agent, after the command returns them |

`hookOrder` always includes the `main` step and otherwise leaves out steps
without Hooks; it lists only Hooks that will run (disabled entries stay in the
plan with their `reason`). `add-repo` and resumed `start` have no
before event. The failure event's steps are listed last with
`when: "on-failure"`: they run only if the operation fails, right after the step
that failed, and the remaining steps are skipped. Creation and add-repo dry-runs
cannot read Repo Hooks of checkouts that do not exist yet, so their after and
failure `run` steps are always listed, name global Hooks only and carry
`repoHooks: "planned-after-materialization"`.

Within a stage, global Hooks come first, then Repo Hooks in manifest repo order.
Each repo contributes one checkout-selected layer: full reads the root; a
checkout provider plugin may instead select explicit project directories, read in
lexical path order.
Each config keeps its listing order, and must list an event's Hooks in the order
they take effect: caller prompts first for a before event, and last for an after
or failure event. A config listed otherwise is a `CONFIG_ERROR` naming the Hook,
so every file reads in execution order. The rule covers every Hook in the file,
enabled or not, and is checked whenever the file is read, including by
`hooks inspect`. `--hook-executor` can turn prompts into
caller prompts, so planning checks the rule again with it applied. A caller
prompt subscribed to both a before and an after event may have to be split into
two Hooks to satisfy both.

Synchronous Hooks complete before the next dispatch. Async Hooks are dispatched
without waiting for completion. There is no ancestor completion barrier or
inter-Hook dependency graph, even for nested selected projects.

Creation completion does not assert dependency readiness. Async install Hooks do
not wait for installation before CLI return. Sync post Hooks can delay return
until bounded execution finishes; a failure cannot undo completed creation.
No installation Hook means no installation, even if lockfiles or package manifests exist.

## Monorepo child projects

Execution reuses the task's saved checkout selection. No child-directory list is
added to hooks.json. The checkout entry comes from `businesses.yaml` →
`businesses.<business>.repos.<repo>.checkout`, saved in the task manifest runtime.
`repos.yaml` registers Git sources and each repository's Hook switch
([`hooks: false`](#turning-off-a-repositorys-hooks)).

- Full checkout reads only the root .chora/hooks.json, never child configs.
- Checkout types beyond `full` come from plugins (see `chora plugins list`).
  A checkout provider plugin may name the child project directories of its
  checkout whose own `.chora/hooks.json` is read; there is no implicit root
  configuration: a root config is used only if a selected project is the root
  itself (projectFolder "."). Such a selection uses root identity/digest without
  repo.subdirectory. No explicitly selected directories means no Repo Hooks.
- Only selected directories' own .chora/hooks.json files are read. Selected
  projects do not implicitly select nested projects, and dependency/downstream
  expansion is not eligible. Missing directory/config, omitted hooks and
  hooks: [] are no-op; malformed selected config or missing declared resource
  fails closed. Symlink directories and .git, node_modules, .chora path
  segments are excluded. No fetch or sparse expansion occurs. Unselected root
  config contents are never read.

Whole-repo actions such as dependency installation belong in selected project
Hooks. Use sync for multiple install Hooks sharing a repository lock, so they run
sequentially. Selection never runs a package manager.

`hooks inspect <repo-dir>` is an authoring view: it discovers configs under the
actual tree, skipping `.git`, `node_modules`, `.chora` and symlink directories.
Existing top-level fields describe the root config; `configs` contains root/child
configs, independent digests, resources and optional `subdirectory`. Inspection
does not select projects. Use `hooks plan <task> --event ...` for the actual
checkout-filtered plan.

Each child digest additionally binds its repository-relative directory, so the
same files in another child have a different digest. Two child configs may reuse
a Hook ID: run ID and `repo.subdirectory` distinguish their executions. The
repository's `hooks: false` switch covers the root and every child config.

`repo.path` remains the materialized repo root; `repo.subdirectory` exists only
for a child. Child `cwd: repo` is the actual project directory. Its snapshot
contains the config and declared files relative to the child root; snapshot cwd
is that isolated snapshot root. Paths cannot escape to parent project files. The
child location remains bound in snapshot checks, prompts/receipts and retries,
including after workspace destruction.

All selected configs/resources freeze before dispatch. A root Hook creating new
child config files cannot add them to the current event. Explicit retry retries
only its chosen run using its frozen snapshot/context; it does not replay other selected projects.

## Prompt Hooks and Agent runners

`type: "prompt"` requires `prompt_file`; it cannot also contain script, interpreter,
or script args. Existing script Hooks keep working with omitted `type` or explicit
`type: "script"`. Prompt files and declared resources use the same relative-file,
snapshot and digest rules as scripts. The personal standing instructions
in `<agent-root>/.chora/personal-prompt.md` are a separate feature: they are
rendered into task guides and are never automatically executed as Hook prompts.

Execution has two independent dimensions:

| mode / executor | Contract |
| --- | --- |
| sync / caller | Hand the frozen prompt to the calling Agent, which performs it; Chora neither executes it nor waits for it. A before event's prompts are confirmed before the operation starts; an after or failure event's are returned as follow-ups. |
| sync / runner | Run the configured noninteractive adapter and wait for a matching completion receipt. |
| async / runner | A detached Hook worker owns the adapter, logs, timeout and result after the invoking CLI exits. |
| async / caller | Configuration error. There is no implicit sub-Agent or fallback runner. |

`executor` defaults to `runner`, which requires a named `runner`. A caller Hook
needs no external runner. `start`, `child create`, `add-repo` and `end` accept
`--hook-executor caller|runner` to explicitly override **synchronous prompt**
execution for that invocation; async Hooks retain their configured runner. An
override to runner requires an explicitly configured name. The CLI does not infer
Agent identity from TTY, parent process or environment variables. A person
choosing caller receives the same prompts and confirms them the same way.

The user-global `agent-runners.json` lives alongside global `hooks.json` and
`launch.yaml`, using the same OS defaults and `CHORA_CONFIG_HOME` override.
It is an adapter registry, not another Hook scope. `launch.yaml/custom_agents`
opens interactive sessions and is not a completion-aware runner registry.

```json
{
  "schema_version": 1,
  "runners": {
    "coding": { "executable": "/absolute/path/to/agent-adapter", "args": [] }
  }
}
```

The executable is an installed PATH name or absolute path; arguments are literal
strings. On POSIX it must be a native executable or a script whose first line is
an absolute `#!` naming one, such as `#!/usr/bin/env node`; see Local execution
and closure. Each environment binds a portable runner name to its own adapter,
provider/model configuration and existing authentication. Missing or malformed
registries, unknown names and unavailable executables fail explicitly. Chora
never installs a model client or adds orchestrator- or provider-specific behavior.

An opt-in example (review before enabling):

```json
{
  "schema_version": 1,
  "hooks": [{
    "id": "closeout",
    "type": "prompt",
    "prompt_file": "prompts/closeout.md",
    "events": ["workspace.destroy.before"],
    "enabled": false,
    "mode": "sync",
    "executor": "runner",
    "runner": "coding",
    "cwd": "snapshot",
    "timeout_ms": 1800000
  }]
}
```

At preparation, the selected runner's executable is resolved outside the target
workspace and its executable/argv definition is frozen in the run. Later registry
edits do not redirect that run or its retries. Installed executable contents/runtime dependencies
are user-managed, as with script interpreters; they are not an OS sandbox or a
copy of an entire Agent installation.

### Adapter input and completion

The subprocess inherits existing authentication environment, receives
`CHORA_HOOK_CONTEXT`, and additionally receives two absolute file paths:

- `CHORA_AGENT_REQUEST`: immutable v1 JSON request containing `runId`,
  `eventId`, `taskId`, nullable `operationId`, prompt text, frozen context,
  nullable runner digest and `requestDigest`.
- `CHORA_AGENT_RESULT`: per-attempt output path. Write one complete JSON
  receipt there, preferably through an atomic rename, before exiting.

The receipt must match all request identity fields:

```json
{
  "schemaVersion": 1,
  "runId": "<request.runId>",
  "eventId": "<request.eventId>",
  "taskId": "<request.taskId>",
  "requestDigest": "<request.requestDigest>",
  "status": "succeeded",
  "summary": "Recorded the requested closeout summary and checked its output."
}
```

A runner succeeds only when its process exits 0 **and** its valid matching receipt
reports `succeeded`. A failed receipt, missing/invalid receipt, nonzero exit or
timeout fails the Hook. stdout/stderr remain durable diagnostic logs, not a
completion protocol. The adapter must wait for actual Agent completion; launching
a session or sending a message is insufficient. Receipts are execution reports,
not independent business acceptance. See `agent-runner-config.schema.json`,
`agent-hook-request.schema.json` and `agent-hook-receipt.schema.json` under
`docs/json-schemas/`.

### Calling Agent handoff

Chora never executes a caller prompt and never waits for its outcome. When
the prompt's stage comes, its run freezes the request (the prompt text and
context, in the same `agent-hook-request.schema.json` form a runner receives),
writes it to `<agent-root>/hook-runs/artifacts/<run-id>/agent-request.json`
(the run record keeps it as `request`), and ends with status
`handed-off`. The calling Agent performs the prompt at the point the execution
order gives it.

**Before events are confirmed first.** When `workspace.create.before` or
`workspace.destroy.before` has active (enabled) caller prompts,
`start`, `child create` and `end --execute` without a matching `--confirm` exit 6 with
`HOOK_CONFIRMATION_REQUIRED` before starting the operation. No lock, operation
or Hook record is created and nothing runs (`end` still writes its ordinary
command log), and `workspace.operation.failed` is not triggered. The
error details carry `prompts` (in order, with their text), the `context` they
apply to, the whole execution `order` and a `token`. Perform the prompts, then
rerun the same command with the token:

```bash
chora end <task> --execute --hook-executor caller --json
# Exit 6: perform error.details.prompts in order, then confirm.
chora end <task> --execute --hook-executor caller --confirm <token> --json
```

The token covers the context and the event's whole plan: configs, digests,
repository Hook switches, executor and repository selection. A new task has no
ID or root yet, so its context names only the slug, the repositories and, for
`child create`, the parent's `parent_id`; a confirmation therefore never carries
over between `start` and `child create` or between parents. If a change alters the covered plan, the rerun
exits 6 again with a new token and `staleConfirmation`. The operation checks the
plan once more under its lock, before recording any Hook; if it changed in
between, the command exits 6 the same way but with `details.operationId` instead
of `details.order`, and that operation is recorded as `failed` with no Hook run
and no failure notification. Once confirmed, the
prompts are recorded as `handed-off` runs and the event's other Hooks run.
Resumed `start` has no before event and needs no confirmation. See
`hook-confirmation-error.schema.json`.

**After and failure events return follow-ups.** Their caller prompts are handed
off after the event's other Hooks: synchronous ones have finished, asynchronous
ones have only been dispatched and may still be running. A successful command returns them in
order as `callerFollowUps`; a failed one returns them as
`error.details.callerFollowUps` beside `failureHooks`. Each carries its run ID,
event, Hook and frozen `request`. The operation has already finished; perform
the follow-ups after the command returns.

The CLI cannot prove that a prompt was performed: `--confirm` is the caller's
statement, and the frozen requests remain in the run records as evidence. No
completion receipt is exchanged and no operation waits for a caller, so there is
no caller deadline or continuation. Do not use `hooks wait` to perform a caller
prompt. A caller prompt run cannot be retried once handed off; one retried from
another state, for example after its handoff failed, is handed off again as a
new standalone attempt that `hooks retry` returns with its request.

Operation records and logical workspace reservations live outside the task in
`<agent-root>/hook-runs`. While an operation runs, conflicting start/child create/add/end and
unrelated repo-cwd retries are blocked. The short process lock is released when
the CLI returns. An operation:<slug> lock with a dead owner PID is automatically recovered
on acquisition, with evidence in hook-runs/lock-resolutions. A live/reused PID
continues to block; inspect before manual exact-ID unlock. Ordinary workspace/run
execution locks remain manual; end has the narrow teardown exception below.
Under the operation lock a new lifecycle command automatically marks an unknown
operation abandoned only when all recorded events have empty runIds and no
orphan run references the operation. Its resolution records the automatic action.
Rerun the original start/add-repo/end to use ordinary lifecycle recovery. An
interrupted `child create` is rerun only if it left no child directory;
otherwise end that child, then create it again.
Any Hook run, including disabled/prepared, retains the reservation for
manual abandonment. When end, remove-repo or restore-repo acquires the workspace lock, it also recovers
a dead owner with runId=null if the task has no unfinished Hook runs across any
cwd, including snapshots. Only succeeded/failed/timed-out/disabled/abandoned/handed-off
runs count as finished. This differs from operation abandonment, which requires
zero runs. Recovery checks runs before claiming the stale lock and again after
re-reading the owner; it records evidence before removal. Live/reused owners,
unfinished runs and ordinary workspace/run lock acquisition still block.
Only executing lifecycle commands perform recovery; dry-run/status/plan/operation/locks
observation leaves state unchanged. Missing or malformed event evidence remains
manual, never interpreted as an empty run list.
Creation before Hooks reserve the task identity without creating its directory.
Implicit CLI logs do not create the directory of a refused start or a reclaimed
task.

An operation whose owner disappears becomes `unknown`: the CLI cannot tell which
of its effects happened. Inspect them before explicitly abandoning it:

```bash
chora hooks operation <operation-id> --json
chora hooks abandon <operation-id> --note "Owner stopped; effects inspected" --json
chora hooks abandon <operation-id> --note "Owner stopped; effects inspected" --execute --json
```

Only interrupted operations can be abandoned. Abandon releases the logical
reservation; it never kills, rolls back, executes or claims success. Zero-run
operations recover on a new lifecycle invocation as above; operations with any
runs require inspection and explicit abandonment. Live repo-cwd attempts and
active operation reservations still protect the workspace.

For required closeout edits, use a destroy-before caller prompt, which is
performed and confirmed before destruction starts, or a sync runner Hook that
reports completion only after the edits are done. Async or post-destroy Agent work must use declared
snapshotted inputs and output locations outside the reclaimed workspace. Saving
only the prompt does not snapshot undeclared workspace files or the calling
Agent's conversation. Caller mode preserves access to the current conversation;
independent runners receive only the declared request/context/resources.

## Local execution and closure

```json
{
  "schema_version": 1,
  "hooks": [{
    "id": "install",
    "events": ["workspace.create.after", "workspace.repos.added"],
    "enabled": true,
    "script": "scripts/bootstrap.sh",
    "interpreter": "/bin/sh",
    "args": [],
    "resources": [],
    "mode": "async",
    "cwd": "repo",
    "timeout_ms": 300000,
    "on_failure": "block"
  }]
}
```

`script` and `resources` are individual regular files relative to the repo root
or global configuration directory. Absolute paths, parent/dot/empty segments,
drive paths and symlinks are rejected. Resources are explicit; directories,
globs, automatic dependency tracing and copying an entire repository are not
supported. Duplicate IDs, duplicate event subscriptions and unknown fields fail
validation. `interpreter` is an installed PATH name or absolute executable;
omitting it requires an executable file with a nonempty absolute shebang (without arguments), or a native ELF/Mach-O/PE header. Shebangs are resolved as explicit interpreters and receive the same real-path closure checks. For shebang arguments such as `/usr/bin/env node`, declare `interpreter: "node"` in the config instead. Invalid text is rejected. There are no interpreter arguments or
implicit shell wrappers. Shell scripts declare `/bin/sh`, `bash`, etc. explicitly.
All CLI commands and Hook modes require Node 22+; no runtime is auto-installed.
On POSIX, script and runner Hooks can start programs only on macOS and on Linux
for x64, arm64, arm, ia32, ppc64, riscv64 and s390x; on any other platform or
CPU every such Hook is rejected. On Linux, Node starts a program with the C
library's `execvp`, which reruns a file the kernel refuses with `ENOEXEC`
through `/bin/sh`. Hooks never get that fallback: the program a script or runner
Hook starts (its interpreter or runner, or the script itself when it has
neither) must be a native program or a script whose absolute `#!` interpreter is
one. On Linux a native program is an ELF file that passes the checks the kernel
makes before it commits to starting a program: byte order, word size and CPU
matching this Node, and program type; a well-formed program header table that
lies within the file; its interpreter path, and the same header and table checks
on that interpreter; its GNU property note, or its interpreter's when it names
one; and on 32-bit ARM its ABI and entry point. A build truncated or damaged in
those parts fails the check; damage elsewhere, such as a cut-off code segment,
is not detected and can make the program crash, but it is never rerun through a
shell. macOS starts programs with `posix_spawn`, which has no such fallback, and
there a native program is a Mach-O file.
Only that one `#!` level and its first word are checked, so an interpreter or
runner adapter script may start with `#!/bin/sh` or `#!/usr/bin/env node`; the
no-arguments rule above applies only to a Hook's own script. That first word
must end within the file's first 127 bytes, the part of a `#!` line that Linux
kernels before 5.1 use. Planning checks every enabled global or Repo Hook of a
repository whose Hooks are on, and rejects any other program with
`CONFIG_ERROR`: `details.hookId` names the Hook and `details.problem` the file
and reason, such as an ELF built for another CPU, a truncated ELF file, an
interpreter script without `#!`, or a program whose `#!` interpreter is itself a
script. Fix that file (add an absolute `#!` line naming a native interpreter, or
use a complete build for this CPU), point `interpreter` or the runner at a
native executable, or disable the Hook.
Each run checks its program again immediately before starting; an explicit
retry is not re-planned, so that is its only check. A failed check records a
`failed` run whose `error` names the problem. Windows skips this check and uses
direct process creation.
The process receives the script path followed by literal `args`, never a shell
command assembled from context.

Before dispatch, the config and declared files are copied into a private
`<agent-root>/hook-runs/artifacts/<run-id>/snapshot` directory. `cwd: snapshot`
(default) executes entirely there; use relative resource paths or the context's
`execution.snapshotRoot`. `cwd: repo` is allowed only for Repo creation/add
Hooks, so an installation script can update that live checkout. The script
itself still runs from its snapshot; bootstrap scripts should use cwd when they
need live repo files. Both global and Repo destroy/failure Hooks require snapshot
cwd. Interpreter symlinks are resolved and tools inside the target workspace are
rejected. No host tool is installed or global shell configuration changed.

Destroy freezes **before, after and failure** script/resource closures before the
first irreversible archival/removal action. A missing resource or invalid closure
blocks destruction. Existing prepared/queued/running/unknown repo-cwd attempts
also block it until they finish or are explicitly resolved. End, remove-repo and restore-repo may recover a dead-owner workspace lock only when no unfinished task run remains in any cwd, including snapshots. Repo-cwd queue publication and the complete teardown share an exclusive task lock; a concurrent retry cannot start using a directory being reclaimed. State and artifacts
are outside the workspace; a state directory symlink is rejected.

These checks validate the declared closure; scripts must not secretly depend on
undeclared files, background daemons, deleted repo paths in arguments, or dynamic
reads of `context.repo.path` after destruction. The original task/repo paths in
context are descriptive. The script author owns external tool/runtime and data
dependencies. Enabled scripts, including those a repository commits, run with
the user's privileges; path validation is not an OS sandbox against
concurrently hostile same-user processes.

## Failure, interruption and retry

Sync before Hooks exit nonzero or time out: default `on_failure: block` vetoes the
operation and stops later dispatches in that event. `warn` reports failure and
continues. Sync after/failure Hooks report failures separately from the completed
main operation and never roll it back. Async Hooks never veto, including worker
spawn failure. Preparation of a destroy closure is a precondition independent of
sync/async mode.

`timeout_ms` defaults to 300000 and accepts 1–86400000; it does not apply to
caller prompts, which are never timed. Output goes directly to
persistent stdout/stderr files without in-memory buffering. On POSIX a timeout
kills the script process group with SIGKILL, including children that ignore
SIGTERM; Windows terminates the direct process, without a process-tree guarantee.
Scripts must not detach descendants and keep using a live repo after completion.

Event JSON, run JSON, snapshots, context and logs live under
`<agent-root>/hook-runs`, outside target workspaces and archives. The supervisor
is detached from the CLI. Exclusive event/run claims prevent duplicate dispatch
of the same record. Claims survive process restart; interrupted work is never
automatically replayed. A disappeared supervisor or expired lease is exposed as
`unknown`, with no claim about whether side effects happened. `prepared` means no
dispatch was recorded; it can also survive an interruption or an earlier veto.

```bash
chora hooks status --task-id <manifest-task-id> --json
chora hooks status <run-id> --json
chora hooks wait <run-id> --timeout 1800 --json
chora hooks retry <failed-run-id> --key attempt-2 --json
chora hooks retry <unknown-run-id> --key inspected-retry --ack-unknown --json
```

Status/wait use run IDs or manifest task ID, so they work after task destruction.
Wait timeout leaves the process running. A terminal failed/unknown status is
returned as data, not misrepresented as execution success. Each retry has a new
run ID and `retryOf`, attempt number and idempotency key; it retains the event ID,
original context/result and exact snapshot. A repeated key returns the same retry
without executing again; a different key on the same parent is refused (inspect
the child attempt), including when that child is still `prepared`. This lookup never queues the child. Successful, active or prepared attempts cannot be retried directly. Consumers
can deduplicate logical work by event ID + Hook ID + canonical repo identity +
repo.subdirectory (empty for root), or use run ID to distinguish attempts. A retry
is a new attempt. Chora does not promise exactly-once effects.

For unknown or undispatched prepared attempts, inspect processes/effects first.
A retry does not prove the original process stopped. When verified, explicitly
record manual resolution to release a live-repo reclamation block:

```bash
chora hooks resolve <run-id> --note "Verified fixture process is stopped; effects inspected" --json
chora hooks resolve <run-id> --note "Verified fixture process is stopped; effects inspected" --execute --json
```

Resolution marks `abandoned`, retaining the record; it neither kills a process,
undoes effects nor asserts successful execution. After inspection and resolution,
retry that abandoned child with a new key and explicit acknowledgment:

```bash
chora hooks retry <resolved-child-run-id> --key inspected-recovery --ack-unknown --json
```

Both `unknown` and `abandoned` require `--ack-unknown` to create a new attempt;
repeating an already reserved key remains read-only and does not require it.
The old abandoned record is never revived. The new attempt retains the exact
snapshot, digest, event ID and result context and links to the child via `retryOf`.
This recovers a crash after reserving a retry but before recording its dispatch.
Only the child named by its parent's reservation can extend that retry chain.
Concurrent losers and orphans without a parent reservation are refused, even
with acknowledgment; inspect the returned `details.runId` instead. Reservations
are never rewritten, and are deleted only when `hooks prune` removes their whole
ended task (see `hooks prune` below). No GC automatically removes Hook evidence.

A crashed queue publisher, manual run resolution or teardown can leave a lock. Queue publication and manual resolution also share a run transition lock and re-read the run inside it, so resolution cannot overwrite queued/running state or revive abandoned work. Use `chora hooks locks --json` to query current owners, including lock ID, task ID, optional run ID and PID. Task-lock errors also include `details.owner`; queue failures retain a failed run and its error string. Automatic recovery is limited to dead-owner operation:<slug> ownership locks and end, remove-repo or restore-repo acquiring a runId=null workspace lock with no unfinished task Hook runs, as described above. Other workspace/run acquisition requires manual recovery.
After inspecting the interrupted operation and ensuring its processes have stopped,
take the exact `id` and `taskId` from the lock query and run the following recovery once, with other recovery callers stopped:

```bash
chora hooks unlock --task-id <task-id> --lock-id <reported-lock-id> --note "Owner stopped; workspace and effects inspected" --json
chora hooks unlock --task-id <task-id> --lock-id <reported-lock-id> --note "Owner stopped; workspace and effects inspected" --execute --json
```

The owner must be dead, including for dry-run; a live owner or mismatched lock ID
is rejected. The execute result is recorded under `hook-runs/lock-resolutions`.
Unlock does not resolve unknown runs, kill processes, replay Hooks, or finish a
partially completed teardown. Inspect those states separately.

Hook records are kept until explicitly pruned. `hooks prune` keeps or removes
each ended task's records as a whole: the task directory must be absent, every
run must be finished or still `prepared` (never started), every operation must be
finished, and the newest record must be older than `--older-than` days (default
30). An `unknown` run keeps its task until it is resolved; resolving or
abandoning records a new timestamp, so the task is retained for another window
unless a smaller `--older-than` is given. The default is a read-only preview
listing pruned tasks and, for each skipped task, the first condition it fails;
`--execute` removes their run, event and operation records with snapshots,
logs, claims and retry reservations. Before removing the first task it fails if
the Hook state directory is a symlink, so nothing is removed. It takes each
`operation:<slug>` lock, recovering a dead owner's, and removes that slug's
active-operation pointer only while the pointer names a pruned operation; a
live owner makes it skip the task as `operation-locked`. Do not retry runs of a listed task while `hooks prune --execute` runs.
Workspace locks and lock-resolution evidence are never pruned. See
`hooks-prune-result.schema.json`.

```bash
chora hooks prune --json
chora hooks prune --older-than 90 --execute --json
```

## JSON context and CLI outcomes

`CHORA_HOOK_CONTEXT` names a versioned JSON file. Its fields include
`schemaVersion: 1`, event/run IDs, event, phase, operation, task identity
(with `parent_id` for a child task), workspace repo set and added-repo delta, optional repo identity, main result
(including actual archiveRoot), and execution cwd/snapshot/attempt/retry linkage.
Context is not substituted into executable arguments. Scripts read the file as
data. See `docs/json-schemas/hook-context.schema.json` and
`hook-run.schema.json` for the record contracts.

Successful lifecycle JSON has `mainOperation: succeeded`, separate `hooks`
summaries and, when the after event has caller prompts, `callerFollowUps`.
A summary can contain failed/timed-out runs or a plan/dispatch error.
The main command succeeds even when a post Hook fails. Destroy maintenance
failure after the commit point retains the successful logical result and actual
archiveRoot plus `maintenanceError`. When reclamation itself failed, no successful `reclaim` result is returned. A later Hook lock release failure can instead append `maintenanceError` alongside `reclaim.reclaimed: true` and `worktreePrune`; the disk reclamation succeeded and the lock warning still needs inspection.
Start/add/child create JSON reports `dependencies: {status: removed, readiness: unverified,
autoInstall: false, warning: ...}`. A Hook returning 0 means that script completed,
not that dependencies or business behavior were independently verified.

`start --dry-run`, `child create --dry-run`, `add-repo --dry-run`, `end --dry-run`,
`hooks plan` and `hooks resolve` without execute never run Hooks or mutate user worktrees. The lifecycle
dry-runs also return `hookOrder` (see [Execution order](#execution-order)). Creation plans
explicitly say Repo Hooks are unavailable until materialization; dry-run never
fetches a repo just to discover scripts. Original dirty, untracked, quarantine,
Git-state and final teardown recheck protections remain in force.

## Dependencies

Every command and Hook mode requires Node 22+; Node 20 and older are not supported. Chora never installs a runtime automatically and never installs dependencies itself. On POSIX, script Hooks run only on macOS and on Linux for x64, arm64, arm, ia32, ppc64, riscv64 and s390x; elsewhere set up dependencies another way.

Dependency installation is an explicit Hook owned by the repository:

1. In each owning repository, create and review a local bootstrap/install script.
   Choose its tool and exact arguments explicitly. The installed chora Skill
   ships examples in `references/hook-examples/`
   (`skills/chora/references/hook-examples/` in the Chora repository);
   adapt them and commit them to the repository yourself.
2. Commit an enabled Repo Hook for create-after and repos-added with repo cwd,
   normally async (sync for selected child projects of a plugin-provided checkout, see below). It runs whenever a task
   creates or adds the repository, with no approval step; a user who does not
   want it sets `hooks: false` on the repository's registry entry.
3. Follow the run with `hooks status/wait/retry`. Use repository-owned checks and
   inspect their actual output when dependency verification is needed; a Hook
   that exits 0 does not assert readiness, and `dependencies.readiness` stays
   `unverified`.
4. The `deps status/wait/retry/run` commands, `--deps auto` / `--deps force` and
   invalid `--deps` values fail with `DEPS_REMOVED`. There is no hidden worker or
   manager fallback. `--deps off` remains a warning-bearing compatibility input;
   it does no dependency work and **does not disable explicit Hooks**.

Install Hooks commonly trip over the following; the examples handle each one:

- husky: a full checkout is a Git worktree that shares Git hooks and config
  with its mirror and every other task worktree. An install that runs husky
  writes them, so export `HUSKY=0 HUSKY_SKIP_INSTALL=1` in the install script.
- Node version: Hooks inherit the CLI's environment, including its Node 22+. A
  repository that supports only another major has to select it in its script,
  for example from an existing nvm install, and fail clearly when it is
  missing. nvm is not written for `set -e` or `set -u`: it fails under `set -u`
  when the CLI was not started from bash or zsh, and dash ignores `--no-use`,
  so loading it may first try a `.nvmrc` or default version. Turn both off
  while nvm loads and runs, then check the exit status of `nvm use` yourself.
- Plugin-provided checkouts: only the selected projects' own configs are read; the
  root's only when a selected project is the root itself (projectFolder `"."`).
  Put the install Hook in each selected project and keep `mode: sync`, so several
  selected projects install one after another instead of contending for the
  repository's install lock.
- Script location: a `cwd: repo` script runs from its snapshot copy while the
  working directory is the live checkout. Reach repository files through the
  working directory or `git rev-parse --show-toplevel`, not `$0`.
- Duration: `timeout_ms` defaults to 5 minutes; raise it for large installs. An
  async install is still running when `start` returns, so run `hooks wait
  <run-id> --timeout 1800 --json` before building or testing. Wait stops
  watching after 600 seconds by default and never stops the Hook, so running it
  again is safe.

## Consumer-neutral destroy notification

The global example `workspace-events.json` subscribes to destroy-after and
operation-failed. Its `record-event.mjs` reads the context and writes JSON to
stdout. A session manager can replace that script with its own local consumer,
use `context.result.archiveRoot`, and deduplicate by event ID. Chora does not
import a chat platform, bot identity, group, session, or larger orchestration
context. Closing a particular session belongs to that consumer.

`session-recycle.json` and `scripts/session-recycle-adapter.mjs` work the same
boundary as a complete two-phase example: a sync `block` destroy-before Hook
lets the consumer capture exact targets while the workspace still exists and
vetoes destruction on failure, and a sync `warn` destroy-after/failure Hook
reports the outcome afterward. The example resolves the destroy operation ID
from the run record, following `retryOf` because retried runs carry no
operation ID of their own, defines a consumer JSON protocol over stdin/stdout,
and reserves an exit code for a durable handoff in which the initiating
session closes itself once idle and completion is read back from the consumer.
The adapter also validates the consumer's terminal status for the phase:
`prepared` before reclamation, `closed` after it, or `closing` with the
handoff exit code, so a consumer that reports `blocked` or an unknown status
can never be recorded as success.
Its command, protocol name and exit-code meanings are the consumer's own
contract; replace them when adapting it. Chora guarantees only the
lifecycle events and the run records under `<agent-root>/hook-runs`.

Malformed Hook JSON and schema-invalid configuration are classified as `CONFIG_ERROR` with the exact `details.configPath`. When propagated directly by inspect/plan or pre-operation validation, the CLI returns exit 3. Post-operation configuration errors retain the completed main operation and are reported in `hooks`, as with other post-Hook preparation failures.


When rerunning add-repo with the same compatible selection, a requested repo
already saved in the manifest but missing or still unmaterialized is provisioned
again and included in addedRepos. Completed existing repos stay no-op; unrelated
repos are not added to the recovery set. Existing path/quarantine/doctor safety
checks still apply; no Hook run from the interrupted operation is replayed.

Add-repo dry-run computes the same requested recovery set without changing state;
execution recomputes it under the operation lock. A healthy non-source checkout
missing its baseline records the observed HEAD without resetting the branch or
touching user files. A source-backend dirty checkout may legitimately have a null
baseline and is not selected for recovery on that basis.

Whenever a full worktree checkout is recreated (on `start` resume or add-repo
recovery, or after quarantining a checkout that was not on its task branch), it
keeps its existing task branch when that branch still has commits outside the
freshly fetched base: the branch is checked out without reset and keeps its
recorded baseline (when none was saved, its fork point with the fetched base is
recorded). Only a branch already contained in the fetched base is reset to it.
