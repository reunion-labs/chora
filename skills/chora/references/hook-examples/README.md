# Lifecycle Hook examples

These files ship with the chora Skill and are inert: nothing installs or
enables them. Copy what fits into the repository that owns it, adapt it, set
`enabled: true` and commit it. From then on every task that includes the
repository runs it; the repository's owners maintain it like any other committed
file. A user who does not want a repository's Hooks sets `hooks: false` on its
entry in the repo registry (`repos.yaml`, or `chora repo add <name> ... --no-hooks`).

## Dependency installation (Repo Hook)

1. Copy the script for the repository's tool from `scripts/` to
   `.chora/install-deps.sh` in the repository. Each script is one explicit
   choice: none detects a package manager or falls back to another, and the
   tool must already be installed.
2. Copy `repo-hooks.json` to `.chora/hooks.json`, set `enabled: true`, and
   adjust `mode` and `timeout_ms`.
3. Check it before committing: `chora hooks inspect <checkout> --json` lists
   the config and its files. In a task, `chora hooks plan <task> --event
   workspace.create.after --json` shows what will run.

| Files | Use |
| --- | --- |
| `scripts/install-pnpm.sh`, `install-npm.sh`, `install-rush.sh`, `install-bootstrap.sh`, `install-go.sh` with `repo-hooks.json` | Install from the root of a full checkout |
| `scripts/select-node-major.sh` | Block to paste into an install script when the repository needs a Node major other than the CLI's |

A script that exits 0 has completed; it does not prove the dependencies are
ready. Add the repository's own checks if it needs them.

### Server-side Go repositories

Backend Go services use the same Repo Hook shape with `scripts/install-go.sh`:

```sh
set -eu
go version        # log the toolchain first: cold-cache failures need it
go mod download
```

Notes:

- `go mod download` downloads modules into the user's shared module cache and
  may add missing entries to the live checkout's `go.sum` (see the
  [Go module reference](https://go.dev/ref/mod#authenticating-modules)); it
  neither builds nor tests. Because `cwd: repo` is the live checkout, it can
  leave a `go.sum` worktree change for the task. If a task must start from
  verified readiness, end the script with a repository-owned check such as
  `go build ./...`.
- Toolchain, proxy and private-module selection stay with the user's Go
  environment (`GOTOOLCHAIN`, `GOPROXY`, `GOPRIVATE`, `GONOSUMDB`). The script
  sets none of them and never installs Go; a missing toolchain fails clearly.
- There is no husky/Node step and no lockfile flag; a cold module cache can be
  slow, so keep `timeout_ms` generous (these examples use 30 minutes).

## Pitfalls

- **husky.** A full checkout is a Git worktree that shares Git hooks and config
  with the repository's mirror and every other task worktree. An install that
  runs husky (through a `prepare` script or a husky dependency) would write
  them, so the full-checkout scripts export `HUSKY=0 HUSKY_SKIP_INSTALL=1`.
- **Node version.** Hooks inherit the environment of the chora CLI,
  including its Node (22 or later). A repository that supports only another
  major, for example Node 18 in its `engines` field, has to
  select it in its script. `select-node-major.sh` switches to an existing nvm
  install and otherwise fails with a clear message; it never installs Node.
  nvm is not written for `set -e` or `set -u`: it fails under `set -u` when the
  CLI was not started from bash or zsh, and dash ignores `--no-use`, so loading
  it may first try a `.nvmrc` or default version that is not installed. The
  block turns both off while nvm loads and runs, then checks `nvm use` itself.
- **Script location.** A `cwd: repo` Hook runs a snapshot copy of its script,
  with the live checkout (the project directory for a child config) as the
  working directory. Reach repository files through the working directory or
  `git rev-parse --show-toplevel`, never through `$0`.
- **Duration.** `timeout_ms` defaults to 5 minutes; these examples allow 30.
  Raise it above the slowest install you expect, since a run that exceeds it is
  killed and ends `timed-out`. An async install keeps running after `start`
  returns: find it with `chora hooks status --task-id <task-id> --json`
  and run `chora hooks wait <run-id> --timeout 1800 --json` before
  building or testing. `hooks wait` stops watching after 600 seconds by
  default; it never stops the Hook, so running it again is safe.

## Workspace events (global Hook)

For global events, copy `workspace-events.json` as `hooks.json` in the user
config directory and `scripts/record-event.mjs` into its `scripts/`; enable it
only after review. The sample just records versioned context to persistent
stdout. A session manager implements its own consumer; Chora contains no
session, group or bot logic. The context's original repo path is descriptive
after destruction. Use snapshot cwd and declare every resource individually.

### Closing sessions on workspace destruction

`session-recycle.json` with `scripts/session-recycle-adapter.mjs` is a worked
two-phase example for a session manager that should close the sessions tied to
a reclaimed workspace. Copy both into the global config directory, replace the
`session-closectl` argument of `--consumer` with a command you ship, review, and
only then set both entries `enabled: true`. The two Hooks are deliberately
separate:

| Phase | Event | Mode / failure | Why |
| --- | --- | --- | --- |
| prepare | `workspace.destroy.before` | sync, `block` | Capture the exact sessions while the workspace directory still exists. Any failure vetoes destruction, so nothing is reclaimed with sessions unhandled. |
| finish | `workspace.destroy.after` and `workspace.operation.failed` | sync, `warn` | Report `succeeded`/`failed` after the fact; a failure is reported alongside the completed operation and cannot undo it. |

The adapter derives the agent root from the snapshot path, resolves the Hook
operation ID from the run record (following the `retryOf` chain, because a
retried run has no operation ID of its own), and sends the consumer one JSON
object on stdin:

```json
{ "protocol": "session-recycle.v1", "operationId": "<uuid>", "phase": "before-reclaim", "workspacePath": "/abs/task-root" }
{ "protocol": "session-recycle.v1", "operationId": "<uuid>", "phase": "after-reclaim", "eventId": "<uuid>", "outcome": "succeeded" }
```

The consumer replies `{ "operationId": "...", "status": "..." }`. The adapter
validates the status against the phase and exit code, so a consumer that is
still blocked can never be recorded as success:

| Phase | Exit | Accepted `status` |
| --- | --- | --- |
| before-reclaim | `0` | `prepared` |
| after-reclaim | `0` | `closed` |
| after-reclaim | `3` | `closing` |

Deduplicate retries on `operationId` and after replays on `eventId`. Exit codes:
`0` reply is final; `1` blocked; `2` invalid input; `3` durable handoff, meaning
the initiating session closes itself once idle and the consumer finishes
asynchronously with status `closing`, read back through its own status command.
Exit `3` is rejected at prepare, and any other status (`blocked`, unknown) fails
the Hook. A reply whose `operationId` does not match fails the Hook, so a
consumer binary that is missing and prints help with exit 0 can never be
mistaken for success.

Boundaries: install the consumer outside every task workspace (the Hook runs
from a snapshot and the workspace may already be gone); keep the Hook snapshot
cwd; do not read workspace files after destruction; and put any chat platform,
bot or group logic in the consumer, never in Chora. A standalone
collaboration companion can implement the same pattern behind its own command
and protocol; Chora only guarantees the lifecycle events.

`agent/` holds an Agent prompt Hook example with its runner configuration.

The full contract is `../lifecycle-hooks.md`.
