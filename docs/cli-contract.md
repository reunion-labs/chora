# CLI Contract

`chora` is non-interactive by default. Every command accepts global `--root`, `--json`, `--log-dir`, and `--no-auto-update` options.

```bash
chora [--root <path>] [--json] [--log-dir <path>] [--no-auto-update] <command>
```

The default root is `~/chora`, overridable through `CHORA_ROOT` or `--root`. A root that has a config directory of another product (a hidden directory with both a `config.yaml` and a `repos.yaml`, as `init` writes them, whose name is none of this product's own) is that product's root, or a root two products would share. It is refused with `VALIDATION_ERROR` (exit 1) before anything in it is read, created, changed or removed, so two products never rewrite each other's files:

- No directory of its own: the error says the root belongs to another product and names the other directory. Use the default root, or `--root <new directory> init`.
- Its own config directory and another product's: the error says the root is ambiguous and names both directories. Move the other product's directory out of the root, or use a separate root.

The refusal covers every command that reads or writes a root: `init`, `config show|set`, `prompt show|set|clear`, `repo scan|pull|add`, `business add|ls|show`, `start`, `add-repo`, `remove-repo`, `restore-repo`, `ls`, `status`, `child create|return`, `locate`, `open`, `doctor` (repair included), `end`, `gc`, `cache gc|inspect|fetch|rebuild|unlock`, `pool status|set|fill|prune`, `hooks plan|status|wait|retry|resolve|operation|abandon|locks|unlock|prune`, `acceptance create|run`, the command run logs, and the background workers those commands start. Commands that never read a root are not affected: help, `--version`, `plugins list`, `update ...`, `skill install|update`, `hooks inspect`, `acceptance evaluate` and the removed `deps ...` commands. `plugins list` only reads the plugin file of this product's own config directory, if there is one.

## Output streams

With `--json`, success is written to stdout:

```json
{
  "ok": true,
  "command": "status",
  "data": {}
}
```

Failure is written to stderr:

```json
{
  "ok": false,
  "command": "status",
  "error": {
    "code": "CONFIG_ERROR",
    "message": "Manifest schema validation failed.",
    "hint": null,
    "details": {}
  }
}
```

Without `--json`, success still emits indented JSON. Failure emits the code/message and optional hint on stderr.

Task-scoped commands that change a task (`start`, `add-repo`, `remove-repo`, `restore-repo`, `child create`, `child return`, `doctor --repair --execute`, `end --execute`, `acceptance create`, `acceptance run`) persist the full envelope under `context/runs/chora-<command>-<timestamp>/command-result.json`, with `loggedAt` and `logDir`, and append one line to `context/runs/index.jsonl` with `loggedAt`, `command`, `ok`, `error` (`{ code, message }` or `null`), and `dir`, the run directory name relative to `context/runs/` ([schema](json-schemas/run-index-entry.schema.json)). A failed `start` is logged there too when its error carries `details.taskRoot` and that directory still holds the task's manifest: a new worktree or provider-checkout task that failed after its surfaces were rendered, or a resume that failed after its compatibility checks. `child create` logs into the new child task, a failure only once the child's task files exist, and `child return` logs a success into the parent task. A successful `end --execute` writes its log under `archive/<task-id>/context/runs/`, because the task root is gone. Read-only commands (`locate`, `open`, `status`, `doctor` without `--repair --execute`, `end` without `--execute`), successful dry runs, the removed `deps` commands, and Hook commands, which keep their own records under `<agent-root>/hook-runs`, write nothing into the task. `--log-dir` selects another destination explicitly for any command; it writes only `command-result.json` there and no index line. A logging failure does not replace the command result; it is reported separately on stderr.

## Errors and exit codes

| Exit | Code | Meaning |
|---:|---|---|
| 0 | — | success |
| 1 | `VALIDATION_ERROR` | invalid input or incompatible request |
| 1 | `DEPS_REMOVED` | the automatic dependency commands and `--deps auto\|force` do not exist; use explicit Hooks |
| 1 | `UPDATE_FAILED` | explicit CLI/Skill generation update failed; inspect `error.details.result` |
| 2 | `BLOCKING_STATE` | task state must be resolved before mutation |
| 2 | `REMOTE_NEEDS_USER_ACTION` | remote App needs user action; inspect `error.details.result` |
| 1 | `REMOTE_UNSUPPORTED` | remote App operation unsupported; inspect `error.details.result` |
| 1 | `NODE_UNSUPPORTED` | the running Node.js is outside the package `engines.node` range (22+); nothing ran |
| 3 | `CONFIG_ERROR` | invalid/missing config, registry, manifest, or task identity |
| 4 | `GIT_CACHE_ERROR` | mirror, lock, or Git cache failure |
| 5 | `UNEXPECTED_ERROR` | unclassified failure |
| 6 | `HOOK_CONFIRMATION_REQUIRED` | caller prompt Hooks of the before event must be performed, then confirmed with `--confirm <token>`; nothing ran |

Every invocation, `--version` and `--help` included, first checks the running Node.js against the package `engines.node` range (`>=22`); a prerelease is inside it only when it sorts after 22.0.0, so `22.0.0-rc.1` is refused and a later nightly accepted. A Node.js too old to load the CLI at all fails with its own error before this check. Outside the range, the command fails with `NODE_UNSUPPORTED` before options are parsed: nothing runs, no command log is written, not even to an explicit `--log-dir`, and no background update is scheduled. When `--json` appears before any `--`, stderr receives the error envelope, whose `command` is the first command word (`chora` when there is none) and whose `details` hold `node`, `requiredNode`, `execPath`, and the CLI `version`; otherwise stderr shows the code, message, and hint. `update status`, `update config`, and `update recover` load from the retained npm bootstrap, so they refuse only once that bootstrap includes this check; an older bootstrap runs them unchanged.

Successful dry-runs and all `hooks` commands do not write implicit task command logs. An explicit `--log-dir` remains an opt-in output destination.

## Installation updates

These commands operate on the exact executing npm global installation and installing account, independently of `--root` and task manifests. A verified installation receipt supplies the npm prefix even when the original install used a one-time `--prefix` argument:

| Command | Behavior |
| --- | --- |
| `update status` | Local identity, effective/configured enable state, bootstrap/active versions, execution path, stored state and lock presence; no network or writes. |
| `update check [--target <exact-version>]` | Check registry compatibility/availability and persist status; do not install. |
| `update apply [--target <exact-version>]` | Check, install in an isolated generation, verify, and switch the CLI plus registered bundled Skills. |
| `update recover [--target <exact-version>]` | Reconcile an interrupted commit or reclaim dead worker/recovery locks and retry; live owners return `busy`, ownerless locks require a five-minute grace, and unknown recovery contents are preserved. |
| `update config <enable\|disable>` | Persist the automatic-update setting for this installation. |

All commands accept `--json`; check/apply/recover/config accept `--dry-run`, which is entirely local and writes nothing. Default selection is the highest newer stable version in the active major; an exact target explicitly permits another major, prerelease, or downgrade subject to Node/platform/launcher compatibility. Unsupported source/link/npx/project/other-installer copies return a hint and are not installed globally. The status/config/recover controls load from the retained bootstrap even when the selected candidate entry is damaged. `recover --target` stages a fresh copy even if the exact target is already selected, while preserving local Skill conflicts. No command changes registry, PATH, shell, other machines, or workspace data.

Normal eligible invocations schedule an independent detached worker, including version/help invocations. Concurrent work shares the installation lock. Successful checks have no daily TTL; only failures have exponential 30-second to one-hour backoff. Update controls, explicit Skill commands, the read-only `locate` command (including when invoked over non-interactive SSH by the remote-open flow), `--dry-run`, `--no-auto-update`, `CHORA_AUTO_UPDATE=0`, `CHORA_READ_ONLY=1`, and invocations refused with `NODE_UNSUPPORTED` do not schedule background work. Remote discovery doubly suppresses scheduling: the fixed SSH locate argv carries `--no-auto-update`, and its remote shell command exports `CHORA_AUTO_UPDATE=0`, which is also the only switch on the fixed `--version` diagnostic so older remote CLIs stay compatible; the local scheduler excludes `locate` independently of the caller. `CHORA_READ_ONLY=1` additionally makes explicit update/config commands dry runs, without changing unrelated workspace command semantics. Foreground output, exits, and the generation used by the current process remain unchanged by the background operation.

The effective version may differ from npm's retained bootstrap version. `data.activeVersion` and `data.executionRoot` identify the current selected activation for subsequent normal processes; `runningVersion`/`runningRoot` identify this updater/control process; `bootstrapVersion` identifies the immutable bootstrap. Managed bundled Skill targets share one generation pointer and exact package-version payload. CLI-only installation is persistent. Existing Skill sessions reload instructions on their own next session/reload.

Results use [update-result.schema.json](json-schemas/update-result.schema.json). `phase` is `idle`, `unsupported`, `disabled`, `planned`, `backoff`, `busy`, `available`, `current`, `updated`, or `failed`; a non-`updated` phase is not an installation-success claim. Stored state separately records `checking`, `installing`, `ready`, `current`, `updated`, or `failed`, with timestamps, retry data, and a recovery journal. An explicit operation returning `phase: failed` uses the standard stderr envelope, `UPDATE_FAILED`/exit 1, and the full result in `error.details.result`. Unclassified exceptions outside that result, including lock acquisition/cleanup filesystem errors, use `UNEXPECTED_ERROR`/exit 5 without a guaranteed update result. `locked` is sampled after releasing an operation's own lock; `busy` retains `locked: true`. Missing/malformed selected package metadata omits `activeVersion` without disabling bootstrap status/config/recover; exact-target recovery does not depend on that metadata. Other read/parse/configuration errors retain the existing structured error behavior. See [ownership, activation, and recovery details](auto-update.md).

## Root config and backends

Config schema v2 is strict:

```yaml
schema_version: 2
workspace:
  repo_backend: worktree
  checkout_workers: 8   # optional; absent unless set
```

Commands:

```bash
chora config show --json
chora config set repo-backend worktree --json
chora config set checkout-workers <1-64|auto> --json
```

`repo-backend` accepts only `worktree` and `dangerously-cursor-source`. Worktree is the default. Source mode is Cursor-only and requires registry `local_path`. `checkout-workers` is described under [Parallel checkout](#parallel-checkout).

`dangerously-cursor-source` is deprecated and may be removed in a future major release. Selecting it still works and tasks that already use it keep working, but results then carry `data.warning`, a deprecation message that recommends `config set repo-backend worktree`. `init`, `config show`, and `config set` include it while the configured default is `dangerously-cursor-source`. `start` and `add-repo` results, dry runs included, include it whenever the task has, or for a dry run would have, a repo whose `runtime.materialization.type` is `dangerously-cursor-source`, whether that repo came from `--repo-backend`, the configured default, or an earlier invocation. The field is absent otherwise; no other command reports it.

### Parallel checkout

Every task worktree that Git creates is checked out with Git parallel checkout. `start`, `add-repo` (and a `start` resume that recreates a missing checkout) and `child create` create each worktree with `git -c checkout.workers=<n> --git-dir <mirror> worktree add ...`; the option is inherited by the `reset --hard` that populates the new tree. A repo with a [worktree pool](#worktree-pool) does not run `git worktree add` in `start` and `add-repo` while a ready entry fits: the entry is claimed instead. The fill that built it used the same option, and so does the `git checkout --detach` that switches the entry to the task's base. `child create` never uses the pool. `<n>` is `workspace.checkout_workers` when the key is present, otherwise `min(8, CPU cores)` using Node's `os.availableParallelism()`. In one measurement on a single machine, a 259k-file repository took 79–105 s to check out serially and about 50 s with the default 8 workers (18 workers: 43–51 s, so more than 8 gained little).

- `config set checkout-workers <n>` stores a whole number from 1 to 64. It may exceed the CPU count. `1` turns parallel checkout off (`checkout.workers=1` is still passed explicitly). Anything else, including `0`, a decimal number, or a number above 64, returns `VALIDATION_ERROR` and changes nothing.
- `config set checkout-workers auto` removes the key and restores the `min(8, CPU cores)` default. The key is never written by default, so `config show` of an untouched config is unchanged. A set value appears as `data.config.workspace.checkout_workers` in `config show` and `config set` results (see `docs/json-schemas/config-result.schema.json`).
- A hand-edited `checkout_workers` that is not a whole number from 1 to 64 fails every command that reads the root config with `CONFIG_ERROR`: `config show`, `config set` for either key, `init` without `--repo-backend`, `start`, `add-repo` and `child create`. That includes `config set checkout-workers auto`, which reads the file before it changes it. Fix or delete the `checkout_workers` line in `<agent-root>/.chora/config.yaml`, or run `init --repo-backend <backend>`, which replaces a config that cannot be read with one that holds only that backend.
- `child create` reads the root config first, before it resolves the parent, runs a Hook or writes a file, and `--dry-run` does too. A root config that fails its strict schema, for any reason and not only `checkout_workers`, therefore makes it fail at once with `CONFIG_ERROR`, as it does `start` and `add-repo` (dry runs included), and no lifecycle operation begins.
- The value is read when a command materializes a worktree, so a change applies to the next `start`, `add-repo` or `child create`. Existing checkouts, manifests, and every other JSON result are unchanged: no result reports the worker count.
- The count is passed on the Git command line, which takes precedence over `checkout.workers` in the user's, global or system Git configuration. Set the root config value to tune it.
- Git applies parallel checkout only from Git 2.32 (older Git ignores the option) and only when at least `checkout.thresholdForParallelism` files (default 100) are written, so small repositories check out as before. `dangerously-cursor-source` switches a branch inside the user's own repository and a provider checkout is created by its plugin; neither is a Git worktree created by the core and neither is changed.
- `init --repo-backend <backend>` changes only `repo_backend`; it keeps `checkout_workers` and any other setting of a readable config, and still replaces a config that cannot be read.

## Root and registry commands

```bash
chora init [--repo-dir <dir>] [--repo <name>...] [--repo-backend <backend>] --json
chora repo scan <dir> [--write] --json
chora repo add <name> [--git-url <url>] [--local-path <path>] [--source-preference <preference>] [--base-ref <ref>] [--read-only] [--no-hooks] --json
chora repo pull [repo...] --json
```

`init --repo-dir` scans immediate child Git repositories. `--repo` narrows the scanned set and requires `--repo-dir`.

Registry source rules:

- `local-first`: use a valid local Git path when available, otherwise `git_url`.
- `git-url-first`: prefer `git_url`, otherwise use `local_path`.
- at least one source is required.
- `git_url` remains the task repo's authoritative `origin` when present.
- Every origin check (worktree provisioning, the mirror's source check, resume health and `doctor`) compares the URL that `git remote get-url` reports with the recorded URL after Git's `url.<base>.insteadOf` rules of that repository have rewritten it too (`git ls-remote --get-url`). With a rule such as `url."git@example.com:".insteadOf=https://example.com/`, an `https://example.com/...` source therefore matches the `git@example.com:...` URL it reads back as, while a remote on another host or path still mismatches; HTTPS and SSH forms are equal only when such a rule makes them equal. The `expected` and `actual` fields of the error or doctor check keep the recorded URL and the reported one.
- `repo add --local-path` and `repo scan` discover `git_url` from the local worktree's `origin`; no `origin` is required for a local-only full checkout.
- optional `hooks: false` turns off every lifecycle Hook of the repo (see [Lifecycle Hooks](lifecycle-hooks.md#turning-off-a-repositorys-hooks)). `repo add --no-hooks` writes it; `repo add` rewrites the whole entry, while `repo scan --write` and `init --repo-dir` keep the field. The value must be the YAML boolean `false`: `no`, `off` and a quoted `"false"` are strings and fail registry validation with `CONFIG_ERROR`. Renaming or removing the entry turns the repository's committed Hooks back on.

For each newly added task repo, Chora derives its logical checkout path from a safe network remote path when available. For example, `git@example.com:team/service.git` becomes `repos/team/service`. The transport, credentials, port, and host are not directory segments; the terminal `.git` is removed. Raw empty/dot URL segments are rejected before URL normalization. Local filesystem remotes (including Windows drive and UNC forms), missing origins, Windows reserved or trailing-dot segments, and other unsafe/unparseable remote paths fall back to `repos/<registered-name>` when that name is a safe path segment. If a repo name satisfies the existing identity/task-branch rules but is unsafe only as a cross-platform path segment, such as `CON` or `NUL.txt`, it receives a sanitized prefix and deterministic eight-hex hash suffix. Path derivation never makes an otherwise invalid repo identity valid; start and add-repo reject those names before parent creation, local refresh, source/mirror mutation, or manifest persistence. Exact, prefix, and case-insensitive collisions among newly planned paths fail at the same boundary. Persisted paths are checked together before lifecycle operations, so legacy case-only aliases remain readable as data but cannot be used as two checkout paths. Parent directories are created and checked one segment at a time before local/source/mirror Git mutation and manifest persistence, with best-effort rechecks immediately before checkout. These checks reject existing and creation-time symbolic links, but do not claim filesystem isolation against a same-user process that replaces a directory after the final check. The selected path is stored in the manifest and is never re-derived for resume, status, doctor, dependencies, or teardown. Existing task manifests therefore keep their current paths.

`repo pull` performs a safe local fast-forward attempt plus a forced mirror refresh per repo. Dirty, detached, no-upstream, missing-path, and non-worktree sources are structured skips. One repo failure is recorded in its result and does not abort the batch; agents inspect the returned summary.

## Business registry

```bash
chora business add <business> --repo <repo> --checkout full --json
chora business add <business> --repo <repo> --checkout <provider-type> \
  [<provider options>...] --json
chora business ls --json
chora business show <business> --json
```

`business add` is an upsert for one business/repo pair. `--checkout` accepts `full` and the types supplied by loaded checkout provider plugins; a provider adds its own repeatable options to `business add` and validates its registry entry (see [Plugins](plugins.md#checkout-providers)). An unknown type is `VALIDATION_ERROR`. Business registry JSON shapes are documented in `docs/json-schemas/business-*.schema.json`.

## Start and resume

```bash
chora start <slug> \
  [--repo <name>...] \
  [--business-repo <business/repo>...] \
  [--business-all <business>...] \
  [--no-repos] \
  [--base-ref <repo=ref>...] \
  [--repo-backend worktree|dangerously-cursor-source] \
  [--workspace-name <name>] \
  [--no-refresh-local] \
  [--deps off] [--confirm <token>] [--dry-run] \
  [context options] --json
```

A repository selection is optional. With one or more `--repo`, `--business-repo` or `--business-all`, `start` creates a repository workspace; with none of them it creates a repository-free workspace (see below). `--no-repos` is kept as a compatibility alias for that no-selection form. Direct `--repo` means a full checkout. Business selections use their registered checkout strategy. When several selections name one repo, the provider merges their checkout plans; a conflict between `full` and a provider type for one repo fails.

A `start` without any repository selection creates a formal repository-free workspace for Prompt, configuration, and other non-code work; `--no-repos` says the same thing explicitly and gives an identical dry run, result, manifest and generated files. Manifest v3 is written with `repos: {}`, no `repos/` directory or mirror is created, no registry entry is fetched or refreshed, generated surfaces describe the no-repository state, and only global Hooks run because no repository can contribute Repo Hooks. Flags that only make sense with repositories (`--base-ref`, `--repo-backend`, `--deps`, `--no-refresh-local`) cannot be given without a selection: the command returns `VALIDATION_ERROR` with the flag list in `details.conflicts` and, for the implicit form, the message "These flags need repositories, but no repository was selected." (the explicit `--no-repos` form keeps "--no-repos cannot be combined with repository flags." and also lists `--repo`, `--business-repo` and `--business-all` as conflicts). Only `--deps off` reaches that check: `--deps auto` and `--deps force` already fail with `DEPS_REMOVED`. The mutex validation runs before any registry or business expansion. A selection that was written but expands to no repository (for example `--business-all` for a business with no registered repos) stays `CONFIG_ERROR` ("The repository selection expanded to no repositories."), so it can never silently become a zero-repository task; unknown `--repo` names still fail through the registry lookup.

Because a `start` without selection is repository-free, resuming a repository-bearing task with `start <slug>` and no selection (or with `--no-repos`) is an incompatible request and returns `VALIDATION_ERROR`; a repository-free task is resumed by the same selection-less `start <slug>`. The same selection-compatibility rules apply otherwise. A workspace also becomes repository-free when its last repo is taken out with [`remove-repo`](#remove-and-restore-repos).

`--base-ref` targets only selected repos and changes only the task manifest. For a full 40-digit commit SHA, base resolution uses the commit already in the mirror without a base fetch. Otherwise it tries fetching the SHA; if that fails, it refreshes remote branches without pruning and checks again. If the commit remains unavailable, `GIT_CACHE_ERROR` retains the original fetch failure and notes that servers may reject SHA fetches for non-head commits. Earlier mirror maintenance may still access the network. A base that is not a commit (the id of a tree or blob) is refused with `GIT_CACHE_ERROR` (`Base ref did not resolve to a commit`), and an annotated tag resolves to the commit it tags. Default-branch fallback is limited to `main` ↔ `master`.

`--repo-backend` applies to new full-checkout repos; `dangerously-cursor-source` is deprecated and adds `data.warning` to the result (see [Root config and backends](#root-config-and-backends)).

Worktree checkouts use Git parallel checkout by default, with `min(8, CPU cores)` workers unless `config set checkout-workers` says otherwise (see [Parallel checkout](#parallel-checkout)). A repo with a worktree pool takes a ready entry instead of running a checkout when one fits, and the result then carries `worktreePool` (see [Worktree pool](#worktree-pool)).

A repo with a pre-warmed pool (see [Worktree pool](#worktree-pool)) takes a ready worktree from it instead of checking out the base from scratch, and the result then carries `worktreePool` with what happened; a repo without a pool is checked out and reported exactly as before.

An active task with the same slug is resumed only when repo set, checkout, backend, business membership, sources, base refs, and task branches match. Incompatible requests return `VALIDATION_ERROR` without mutation. A slug that belongs to a child task is never resumed: `start` returns `VALIDATION_ERROR` with `details.childRoot` and `details.parentId` (see [Child tasks](#child-tasks)).

Before provisioning, eligible full-checkout local paths receive `git fetch` plus `merge --ff-only @{u}`. Skips are non-destructive. `--no-refresh-local` disables this phase.

The command writes manifest v3, renders task surfaces and the seeded `context/current-task.md`, provisions repos, renders the surfaces again, requires `doctor.operational=true` with no remaining `repairable` checks, and emits the new-workspace create-after Hook event. Allowed branch/base/dirty drift stays visible through strict `doctor.ok=false` but does not invalidate an otherwise operational lifecycle result. No backend has an automatic dependency installer. Resume does not replay creation Hooks.

When the task being started or extended holds a repo whose checkout type no loaded plugin provides, `start` (new or resume) and `add-repo` fail with `CONFIG_ERROR` (exit code 3), message `Checkout type '<type>' needs a plugin that is not loaded.`, `details.checkoutType` and a hint naming `plugins.yaml`; `status`, `ls` and `end` keep working for such a task ([Plugins](plugins.md#a-checkout-type-without-a-loaded-provider)). A checkout provider may also run a preflight (for example a check for a required executable) after the dry-run return and before caller confirmation, Hooks, or any task change; a failed preflight creates no task directory and changes no manifest, so the same command can be rerun once the cause is fixed, and no `workspace.operation.failed` Hook runs for it because the lifecycle operation has not started.

If a new worktree or provider-checkout task fails after its task surfaces and seeded `current-task.md` are rendered (for example while provisioning repos or in the final doctor check), the task directory is kept for resume. The error's `details.taskRoot` names it, the failure is logged to its `context/runs/`, and a marked note under `## Current State` in `current-task.md` says that creation failed; the failure Hook event runs as for any failed operation. Re-running `start` with the same slug and repos resumes the task; a successful start removes only that marked note. To discard the task instead, run `end`; see [End and reclaim](#end-and-reclaim) for repos whose checkout was never created. A failed new source-backed task is still removed, and its error names no `taskRoot`. Once start has entered its lifecycle operation, every failure, including one before the task files are rendered, runs the failure Hook event and reports it in `details.failureHooks`.

For a new task, the workspace personal prompt is snapshotted into `task.personal_prompt` and rendered into `AGENTS.md`; resuming an existing task keeps that task's snapshot regardless of later workspace-prompt changes (see [Personal prompt](#personal-prompt)).

Result schema: `docs/json-schemas/start-result.schema.json`.

Commands that accept `<task>` resolve an exact task directory name or absolute task root first, then an exact `task.slug` or `task.id` from `context/manifest.yaml`, and only then use the legacy safe directory-substring fallback. An exact manifest identity wins over incidental matches inside another task's generated ID; multiple exact identities or multiple fallback matches remain `CONFIG_ERROR` ambiguities.

## Add repos

```bash
chora add-repo <task> \
  [--repo <name>...] [--business-repo <business/repo>...] [--business-all <business>...] \
  [--base-ref <repo=ref>...] [--repo-backend <backend>] [--no-refresh-local] [--deps off] [--dry-run] --json
```

New repos reuse the task slug/id and are provisioned independently. If the task's existing or new repos include a provider checkout, `add-repo` first runs the same provider preflight as `start`. Already-present repos must be compatible; otherwise the command fails. `current-task.md` is preserved while generated task surfaces and Cursor workspace are regenerated. `add-repo` is also the supported way to give a repository-free (`--no-repos`) task its first repository: the task identity, `context/` contents, and task-root work products are kept, and only the newly selected repos are provisioned and refreshed; other registered repos stay untouched. After the first repository is added the task follows the normal repository lifecycle, including that repository's `workspace.repos.added` Repo Hooks. `add-repo` refuses a child task with `VALIDATION_ERROR`, because its repos start at parent commits rather than at a resolved base ref; create another child task for other repos. `add-repo` claims from a repo's [worktree pool](#worktree-pool) like `start` does.

Each new worktree is checked out with Git parallel checkout, `min(8, CPU cores)` workers unless `config set checkout-workers` says otherwise (see [Parallel checkout](#parallel-checkout)); a repo with a worktree pool takes a ready entry instead when one fits (see [Worktree pool](#worktree-pool)).

When a repo that `add-repo` adds (or re-adds, dry run included) has a restore point in state `removed` (left by [`remove-repo`](#remove-and-restore-repos)), the result, dry run included, carries `restorePointHints`: one `{ repo, restorePointId, removedAt, path, hint }` per such repo, where `path` is the task-relative restore point directory. `add-repo` still creates a new checkout from the base ref; it does not restore the removed one and never reads the restore point. The hint says how to get the removed state back: run `remove-repo --repo <name>` for the new checkout and then `restore-repo --repo <name> --restore-point <restorePointId>`, or skip `add-repo` and run `restore-repo --repo <name>` alone. The field is absent when no added repo has such a point. A restore point that cannot be read is skipped without a hint and never fails `add-repo`. Result schema: `docs/json-schemas/add-repo-result.schema.json`.

## Remove and restore repos

```bash
chora remove-repo <task> --repo <name>... [--force] [--dry-run] --json
chora restore-repo <task> --repo <name>... [--restore-point <id>] [--dry-run] --json
```

`remove-repo` takes repositories out of an active task workspace and leaves a **restore point** for each; `restore-repo` brings them back from it. `--repo` is required (missing is `CONFIG_ERROR`), may repeat, is de-duplicated in order and must be a registered-name shape (`[A-Za-z0-9._-]+`). `--business-repo` and `--business-all` do not exist here. Neither command runs lifecycle Hooks (no new Hook event, no change to the Hook contract); they still take the same operation and workspace locks as `start`, `add-repo`, `child create` and `end`, so a concurrent call of any of them returns the existing `BLOCKING_STATE` lock error. A dry run takes no lock and writes nothing, not even an implicit task log.

Scope. Two kinds of checkout are supported: a worktree of the shared mirror (the built-in `full` type) and a **standalone clone** owned by a checkout provider whose repositories are not worktrees of the shared mirror, when that provider supplies a `restore` block ([Removing and restoring a provider's repositories](plugins.md#removing-and-restoring-a-providers-repositories)). A repo whose checkout type is provided by a plugin without a `restore` block is refused with `VALIDATION_ERROR` before anything changes (message ``Repository <name> uses the <type> checkout type, which remove-repo and restore-repo do not support.``, hint `Only <list> checkouts can be removed and restored.`, where `<list>` is `worktree` followed by the label of every loaded provider that has `restore`, joined as `A and B` or `A, B and C` (for example `Only worktree and Foo checkouts can be removed and restored.`; `Only worktree checkouts can be removed and restored.` when no loaded provider has `restore`), `details.repo` and `details.checkoutType`). A repo whose checkout type no loaded plugin provides is `CONFIG_ERROR` (``Checkout type '<type>' needs a plugin that is not loaded.``), as for `start` and `add-repo`. A repo on the deprecated `dangerously-cursor-source` backend is refused with `VALIDATION_ERROR` and the same hint. A provider names its kind of checkout in that list with the optional `label` of its `restore` block (default: its checkout type). Child tasks are refused (`VALIDATION_ERROR`), as for `add-repo`. The task must be active: an archived copy or a terminating sentinel is `VALIDATION_ERROR`. A live repo-cwd Hook run (prepared, queued, running or unknown) for a target repo is `BLOCKING_STATE`. Every check runs for the whole batch before the first repo is touched, and again under the lock.

### remove-repo

Every target is classified first. A repo in the manifest is a target. A repo not in the manifest whose newest restore point is `removed` is already removed: a no-op listed in `alreadyRemovedRepos`, which makes the command idempotent. One whose newest point is `removing` and whose checkout is already gone is an interrupted removal and is finished. A repo, in the manifest or not, whose newest point is `restoring` is always `BLOCKING_STATE`: re-run `restore-repo` first. A name with no restore point and no manifest entry is `VALIDATION_ERROR` ("not part of this workspace"), so a typo never succeeds silently.

The checkout is inspected with the same classification and unpushed-commit rule as `end`. Without `--force`, any of these returns `BLOCKING_STATE` with the whole plan in `details.plan` and nothing removed: tracked changes (staged or unstaged), untracked files that `end` would archive, protected ignored files, unpushed commits (HEAD plus the task branch; for a standalone clone every local branch; remote-tracking branches and the base commit do not count), and, for a standalone clone only, Git stash entries (`stash-entries`; a worktree's stashes live in the shared mirror and are not touched). Build and cache artifacts never block; they are discarded with the checkout and listed in the restore point's `discarded`. `--force` accepts exactly the blockers marked `forceable` in the plan and keeps that work in the restore point (see below). It does not override the others: a Git operation in progress (merge, rebase, cherry-pick, revert, bisect), a directory that is not a Git checkout, a failing `git status` or `git log`, or an ignored directory that cannot be read are never forceable, and `--force` returns `BLOCKING_STATE` for them too; finish or abort the Git operation by hand first. So are unmerged index entries (`unmerged-entries`, resolve or discard them) and an initialized submodule (`submodules-initialized`; a repository with an initialized submodule cannot be removed: push the submodules' work, then run `git submodule deinit --all` in the checkout). The complete `reason` values are `not-a-git-checkout`, `git-status-failed`, `unmerged-entries`, `submodules-initialized`, `ignored-directory-unreadable`, `git-log-failed`, `git-mid-state` (never forceable) and `tracked-changes`, `untracked-files`, `protected-ignored-files`, `unpushed-commits`, `stash-entries` (forceable); a blocker may carry a `hint`, and the error hint repeats the hints of the non-forceable ones. A checkout directory that is already missing is allowed: the restore point records `checkout.present: false` and nothing is captured. The restore point is checked against the checkout again once it exists; if HEAD, branch or status changed meanwhile the point is `discarded`, nothing is removed and the error is `BLOCKING_STATE`. With `--force`, the snapshot patches are written independently of the user's Git configuration (no color, textconv, custom prefixes or relative paths) and are test-applied to a scratch index before anything is deleted; a snapshot that cannot be applied again fails the command with nothing removed.

Dry run returns `hasBlock` (execution would fail), `requiresForce` (at least one blocker is forceable), `removedRepos` (the targets), `alreadyRemovedRepos`, `repos` (what would remain) and `plan`, one entry per target: `backend` (`worktree`, or the checkout type of the provider that owns a standalone clone), `path`, `checkout.present`, `head`, `taskBranch`, `dirty.{tracked,untracked,protectedIgnored}`, `discarded`, `unpushed[]`, `midGitState`, `blockers[]` (`{ reason, forceable, count?, detail?, hint? }`), `snapshot` (whether a snapshot would be taken, which needs `--force` and something to keep), `bundle` (whether commits would be bundled: the unpushed ones, or for a standalone clone every commit the base lacks), `bundleCommits` (how many commits that bundle holds: for a standalone clone the `rev-list` count with stashes when `--force`, for a worktree the unpushed commits, for a finished interrupted removal the old point's `bundle.commits`, and 0 when no bundle is written; the same key is in the execution result's `plan`) and `resume` (`prepared`, `removing` or `null`). The dry run does not report a plan for `alreadyRemovedRepos`. The execution result has the same keys without `hasBlock` and `requiresForce`, and adds `doctor`; `restorePoints` maps each repo to `{ id, path, state, recovered }`, where `recovered: true` marks an interrupted removal, whose checkout was already gone, that this call finished. `plan` in an execution result describes the state before removal.

Execution per repo: write the restore point (`prepared`), set `removing`, delete the checkout, delete the manifest entry and rewrite the task surfaces, then set `removed`. A worktree is unlocked, renamed to `archive/.removing-<repo>-<id>` inside the task, and forgotten by the shared mirror with `git worktree prune`; a standalone clone is renamed to the same place. The renamed directory is then deleted by a background reclaim, so the command does not wait for it. A standalone clone can be a partial clone, so building its bundle may download from the network the blobs of the bundled commits; time and size grow with `bundleCommits`, so dry-run first and read it. If the download fails or the network is down the command fails before anything is deleted. The task branch of a worktree repo is never deleted: it stays in the shared mirror with the commits on it. For a standalone clone the clone's local branches go with the clone and are recorded in the restore point instead. Directories that become empty between the checkout and the task's `repos/` (including `repos/`) are removed. The repository is gone from `context/manifest.yaml`, `AGENTS.md`, `CLAUDE.md`, the Cursor rule and the `.code-workspace` file, and the final `doctor` must pass (`VALIDATION_ERROR` otherwise, as for `add-repo`).

Removing the last repo leaves a repository-free workspace: `repos: {}`, no `repos/` directory, and the generated files and `status` / `doctor` the same as `start` without a selection produces. `context/current-task.md` is written once and otherwise belongs to its users; the only exception is the default Constraints line. Whenever task files are rendered, that line, exactly as the generator writes it, is switched between its repository and its repository-free wording to match whether the manifest lists repos (so it follows `remove-repo` of the last repo, and `restore-repo` or `add-repo` giving the workspace a repo again); a line that was edited, or a file where the line does not occur exactly once, is left alone.

A batch that fails part-way keeps the repos already finished (each has a complete restore point). The failing repo stops in a resumable state, and the error carries `details.removedRepos`, `failedRepo`, `pendingRepos` and `restorePoints`. Fix the cause and re-run the same command: a `prepared` or `removing` point whose checkout is still in place deleted nothing, so the removal starts over: the checkout is inspected again, a new point is made, and the blockers and `--force` rules apply as for a first run. The old point is marked `discarded` when it was `prepared` (it may be half written) and `removed` when it was `removing` (it is complete and may be the only copy of the snapshot and bundle, so `restore-repo --restore-point <old id>` can still use it). A `removing` point whose checkout is already gone is finished (manifest entry, surfaces, state `removed`). Repos already removed are no-ops.

### restore-repo

The target is a repo that is not in the manifest and whose newest restore point is `removed`. `--restore-point <id>` restores that point instead of the newest one (an older point of a repo that was removed, added again and removed once more); it needs exactly one `--repo` (otherwise `CONFIG_ERROR`), and an id that is malformed or has no directory under `context/restore-points/<repo>/` is `VALIDATION_ERROR`. Every other rule below applies to the named point, including its state; the newer points are left as they are. A repo already in the manifest whose newest point is `restored` is a no-op (`alreadyRestoredRepos`). A repo with no restore point is `VALIDATION_ERROR`. A point of another task id is `VALIDATION_ERROR`. `BLOCKING_STATE` covers: the newest point is `prepared` or `removing` (finish `remove-repo` first); the repo is not in the manifest and its newest point is `restored` or `discarded` (nothing left to restore); the repo is in the manifest with a `removed` point (it was added again after the removal; run `remove-repo --repo <name>` for the new checkout, which makes a newer restore point, then `restore-repo --repo <name> --restore-point <old id>`; older points stay on disk, and the `restorePointHints` of `add-repo` and the error hint name that id); the recorded checkout path overlaps another repo or already exists; a worktree task branch that now points at a different commit than recorded; or the restored checkout does not match the point after it is rebuilt. The restore point's `backend` decides how the repo is rebuilt: a standalone clone needs the checkout provider that owns its type to be loaded (`CONFIG_ERROR` otherwise) and to supply a `restore` block (`VALIDATION_ERROR` otherwise; this check follows the state and ownership checks and also runs in a dry run). In a real run, not in a dry run, the provider's `preflight` is called with the command `restore-repo` for its targets before the check for live Hook runs and before any change, and fails the same way it does for `start` (for example a missing required executable).

Restore rebuilds the checkout from the restore point and writes the recorded manifest entry back unchanged. A worktree is added on its task branch in the shared mirror (the mirror is recreated if it was garbage-collected; a missing task branch is recreated from the point's bundle or recorded commit), then HEAD (the task branch, another branch, or detached) is restored. A standalone clone is first created by its provider (`restore.clone`: a fresh clone of the recorded `base_ref` with the recorded checkout selection applied, no task branch). The core then imports the unpushed commits from the bundle (verified first; with one `git fetch origin +refs/heads/*:refs/remotes/origin/*` as the fallback when a recorded commit is still missing) and restores HEAD (detached with `git checkout --detach`, otherwise through the provider's `restore.checkoutBranch`), the other recorded local branches (`git branch -f`), the stashes recorded by a `--force` removal (`git stash store`, oldest first) and the recorded sparse-checkout scope when it differs from what the clone has. If the commits are in neither the bundle nor the remote the command fails with `GIT_CACHE_ERROR` ("The recorded commits cannot be recovered in a fresh clone.") and `details.missing`, leaving the bundle for manual recovery. A kept snapshot is re-applied (staged changes, unstaged changes, then the untracked and ignored files). HEAD, branch and `git status` are then compared with the point and a difference fails the restore. A repo whose point has `checkout.present: false` is added back and provisioned like `add-repo` does, with no verification. Clone-local Git config (extra remotes, `user.*`) of a standalone clone is not kept.

A failed restore removes only the checkout and manifest entry that this call created, sets the point back to `removed` and reports the original error, so it can be retried; nothing that was not created by the call is deleted. A restore that was killed leaves the point in `restoring`: re-run the same command. A leftover checkout that matches the point is accepted and the restore is finished; one that differs is `BLOCKING_STATE` with the exact command that deletes it in the hint, and is never deleted automatically.

Dry run returns `restoredRepos`, `alreadyRestoredRepos`, `repos` (the manifest repos plus those that would be restored), `restorePoints` and `plan` per target: `backend`, `path`, `restorePointId`, `state`, `resume`, `checkout.present`, `bundle`, `snapshot` and `steps[]` (readable steps; for a standalone clone whose point had a checkout, the provider's `restore.cloneStep` sentence comes first (after the "Resume the interrupted restore" step when an interrupted restore is resumed); the rest are generic). The execution result has `restoredRepos`, `alreadyRestoredRepos`, `repos`, `restorePoints`, `verification` (per repo `{ head, branch, status }` as observed after the restore) and `doctor`; its batch-failure details are `restoredRepos`, `failedRepo`, `pendingRepos` and `restorePoints`.

### Restore points

A restore point is the directory `<task>/context/restore-points/<repo>/<id>/` (`<id>` is `<UTC yyyyMMddTHHmmssSSSZ>-<8 hex>`, so names sort in time order; the newest one is the one commands use). It is built in `.staging-<id>` and renamed into place, so a readable point is complete. It holds `restore-point.json` ([schema](json-schemas/restore-point.schema.json)) and, when needed, `repo.bundle` (a Git bundle, written whenever it would be non-empty, with or without `--force`: for a worktree the unpushed commits only, because the task branch itself stays in the shared mirror, which is never cleaned; for a standalone clone, which is deleted whole, every commit that is neither the recorded base commit nor on `origin/<base_ref>`, pushed or not, so the point still restores after a remote branch is deleted; with `--force` also the stash entries, carried by temporary refs `<root storage ref namespace>stash/<n>`, for example `refs/chora/stash/0`, that are deleted afterwards) and `snapshot/` (with `--force`: `index.patch`, `worktree.patch` and `files/<path>` for untracked and protected ignored files, copied as they are). `backend` is `worktree` or, for a standalone clone, the checkout type of the provider that owned it. `stashes` (standalone clones with `--force`: sha and message of each stash, put back with `git stash store` at restore) and `sparseCheckout` (the clone's `info/sparse-checkout` content, replayed at restore) are recorded too. `state` is `prepared`, `removing`, `removed`, `restoring`, `restored` or `discarded`. Points live under `context/`, so `end` archives them with the rest of the task context; they are never expired or pruned. `end` does not delete the task branch of a worktree repo that was removed from the manifest earlier (it only deletes the branches of repos still in the manifest), so that branch stays in the shared mirror. The checkout being deleted is renamed to `archive/.removing-<repo>-<id>` inside the task and normally removed by a background reclaim; if that reclaim fails, what is left is cleaned up with the task root. Restore points are not edited by hand.

Result schemas: `docs/json-schemas/remove-repo-result.schema.json`, `docs/json-schemas/restore-repo-result.schema.json`. Errors use the standard codes: `CONFIG_ERROR` (exit 3, missing `--repo`, unreadable restore point, a provider type that is not loaded), `VALIDATION_ERROR` (exit 1), `BLOCKING_STATE` (exit 2), `GIT_CACHE_ERROR` (exit 4).

## Child tasks

```bash
chora child create <parent> <slug> --repo <name>... \
  [--input <path>...] [--repo-local-file <repo=path>...] \
  [--workspace-name <name>] [context options] \
  [--hook-executor caller|runner] [--confirm <token>] [--dry-run] --json
chora child return <child> --path <path>... [--replace] [--dry-run] --json
```

A child task is an ordinary task workspace for parallel work that must start from what a parent task has now, with one extra manifest field: `task.parent_id`. There is one level only: `child create` refuses a parent that is itself a child task (`VALIDATION_ERROR`). The parent records no child list; children are found by scanning the active tasks.

`child create` resolves `<parent>` like any `<task>` argument, but the parent must be an active task of this agent root: a task directory of another root, or one that `end` has already moved aside, fails with `VALIDATION_ERROR`, and while the parent's own `end` is still running, `child create` fails later with `BLOCKING_STATE` (see execution below). It needs at least one `--repo` that names a repo of the parent task; other names fail with `details.unknownRepos`. A slug already used by an active task fails too: `child create` never resumes. Each selected parent repo must be a worktree checkout (not a provider checkout or `dangerously-cursor-source`) that uses the mirror recorded in the parent manifest and has a commit checked out; otherwise it is a `repo` problem of the `VALIDATION_ERROR` below. It must also be clean: an unfinished merge, rebase, cherry-pick, revert or bisect, or anything `git status` reports, untracked files included and ignored files not, returns `BLOCKING_STATE` "Parent repositories have uncommitted changes or an unfinished Git operation." with `details.repos` entries `{repo, path, reason: mid-git-state | uncommitted-changes, files}` (`files` only for uncommitted changes), so commit the parent work first. This check comes after the selection checks, and the `--repo-local-file` entries of a dirty checkout are checked once it is clean. The child repo keeps the parent's repo name, path, source and mirror. Its new task branch `task/<slug>/<repo>/<id>` starts at the exact commit checked out in the parent, recorded as `base_ref_resolved_sha`; `base_ref` is the parent branch (that commit when the parent checkout is detached) and `fetch.last_status` is `parent-head`. Nothing is fetched and no local source is read or refreshed: repo entries come from the parent manifest, not the registry, whose per-repo `hooks: false` switch still applies to Repo Hooks. Later parent commits never reach the child, and nothing syncs in either direction.

Files outside Git are copied only from an explicit list:

- `--input <path>` copies a file or directory inside the parent task's `context/` to the same path under the child's `context/inherited/`: `--input context/notes/design.md` lands in `context/inherited/notes/design.md`.
- `--repo-local-file <repo=path>` copies one regular file that Git ignores in a selected parent checkout, such as `.env.local`, to the same path in the child checkout. A tracked file is refused because it already comes with the commit.

Every path must be relative, without `.`, `..` or empty segments, backslashes, or a `.git` segment. An input must lie inside `context/` and cannot be `context/` as a whole, `context/manifest.yaml`, anything in `context/runs/`, or `context/files.json`, which would replace the receipt. A selected path must exist, and a symbolic link in it or anywhere inside a selected directory, a special file, or two overlapping inputs are refused, as is a `--repo-local-file` for a repo that `--repo` does not select. All such problems are reported together in `details.problems` of one `VALIDATION_ERROR` "The child task selection is not valid.", each as `{kind: input | repo-local-file | repo, path, repo, reason}` with `path` and `repo` where they apply, and nothing is created. A path or repo named twice counts once.

`--dry-run` is read-only. It returns the parent (`id`, `slug`, directory `name`, `root`), each repo's `parentBranch`, `baseSha` and new `taskBranch`, the `inputs` (`from`, `to`) and `repoLocalFiles` (`repo`, `path`) exactly as the receipt will record them, and the Hook plan and `hookOrder` as `start` reports them. The task id, and with it `taskRoot` and the task branches, is drawn again when the command runs.

Before anything else, `child create` reads the root config for the checkout worker count of the child's worktrees (see [Parallel checkout](#parallel-checkout)), `--dry-run` included. A root config that fails its strict schema, such as a `checkout_workers` that is not a whole number from 1 to 64 or any other unknown or invalid key, fails it at once with `CONFIG_ERROR`, before the parent is resolved or any Hook runs and without starting a lifecycle operation, just as `start --dry-run` and `add-repo --dry-run` fail.

Execution runs `workspace.create.before` Hooks, writes the manifest and the task files, adds each worktree at the planned commit with Git parallel checkout (see [Parallel checkout](#parallel-checkout)), copies the inputs and local repo files, writes the receipt `context/inherited/files.json`, and requires an operational doctor like `start`; `workspace.create.after` Hooks, Repo Hooks included, run last. The child manifest is written while `child create` holds the parent's `operation:<slug>` lock, and the parent's `end --execute` checks for children again under that lock, so a parent never ends while a child is being recorded. When another command holds the parent's lock at that moment, such as the parent's own `end`, or the parent has ended meanwhile, `child create` fails with `BLOCKING_STATE`; its `workspace.create.before` Hooks have already run, so it removes the child directory and sends `workspace.operation.failed`. Run it again once the parent's operation has finished; a parent that has ended can no longer get children. The child gets the planned commits even if the parent moves on meanwhile. Copying is not atomic, so leave the selected materials unchanged while a child is being created; each selected path and everything inside it is checked again as it is copied (the directories above it are not), and one that has become a symbolic link or special file fails the command with `VALIDATION_ERROR` and `details.source` instead of being followed. The receipt holds paths and the copy time only, never file contents: `{ "version": 1, "copied_at": "...", "inputs": [{ "from", "to" }], "repo_local_files": [{ "repo", "path" }] }`. Copies never overwrite a file. The generated `AGENTS.md` gains a `## Parent Task` section, which also says what the delivery summary `context/result.md` should contain, and a `Base Commit` line per repo. The workspace personal prompt and the context options work as for `start`. A failure before the task files exist removes the child directory. A later failure keeps it, names it in `details.taskRoot`, logs to its `context/runs/`, and leaves a marked note in its `current-task.md`; a child task cannot be resumed, so end it and run `child create` again. The parent is never changed.

`child return` copies what a child task hands back: each `--path`, a file or directory relative to the child's `context/`, goes to the same relative path under the parent's `context/child-results/<child task directory>/`. The child must be an active task of this agent root, checked as for the parent of `child create` (a task directory of another root, a hand-copied one, or one that `end` has moved aside fails with `VALIDATION_ERROR`), and its parent must be active; the path rules above apply, and `manifest.yaml`, `runs/` and `.git` are refused. Without `--dry-run`, `child return` holds the child's `operation:<slug>` lock, which the child's `end --execute` also holds, from these checks until the last copy, so the child cannot end and move its sources away while an earlier copy is being replaced. When another command holds that lock, it fails with `BLOCKING_STATE` before anything is removed or copied; run it again once that operation has finished. A destination that already exists needs `--replace`, which removes it before copying, and a destination whose path runs through a file or a symbolic link cannot be used; problems (`kind: path`) are reported together in one `VALIDATION_ERROR` and nothing is copied. A source that turns into a symbolic link or special file while it is copied fails with `VALIDATION_ERROR` and `details.source`: paths copied before it stay, and its own destination may be incomplete, with any earlier copy already removed. Apart from the command log under the parent's `context/runs/`, nothing else in the parent and no repository is written: decisions move into the parent's `current-task.md` or notes, and code into the parent branch, only through a later explicit step such as a reviewed merge or cherry-pick. The result lists each path with its `destination` and whether it `replaced` an earlier copy; `--dry-run` shows the same plan without copying.

Otherwise a child task behaves like any task, with these differences: `start` never resumes it and `add-repo` refuses it; its `task.parent_id` appears wherever the task identity is reported, such as `status`, `doctor` and the Hook context, and `ls` adds `parentId`; and `end` refuses a parent while any child task is active (see [End and reclaim](#end-and-reclaim)). A child's unpushed commits are checked as for any task, so commits merged only into the parent's local task branch still count until they are pushed or archived with `--archive-unpushed`.

Result schemas: `docs/json-schemas/child-create-result.schema.json` and `docs/json-schemas/child-return-result.schema.json`.

## List, status, and doctor

```bash
chora ls --json
chora status <task> --json
chora doctor <task> --json
chora doctor <task> --repair --dry-run --json
chora doctor <task> --repair --execute --json
```

`ls` returns `name`, `id`, `slug`, `workspaceName`, `workspaceFile`, `workspacePath`, `root`, `createdAt`, and `repoCount`, plus `parentId` for a child task. A repository-free task reports `repoCount: 0`; `status` then returns `repos: {}` and `doctor` runs only the task-structure and generated-surface checks, which must all pass.

`status` returns physical/logical paths, branch, HEAD, dirty entries, origin, source, `materialization`, checkout, source-branch state, business membership, provider runtime data (a `[runtimeKey]` field for repos of a checkout provider), and last fetch. Supported materializations are `worktree`, `dangerously-cursor-source` (deprecated), and the types supplied by checkout providers. For a child task, `task.parent_id` names its parent task.

Every doctor check includes `state: pass | drift | repairable | error` and a category. `ok` remains strict: it is true only when every check passes. `health` is `healthy | degraded | unhealthy`; `operational` is false only for structural errors. A normal doctor or an execute result that is not strictly OK returns `VALIDATION_ERROR`; an explicit repair dry-run returns the plan successfully even when the task is degraded or unhealthy.

Repair is whitelist-only. Generated `AGENTS.md`, `CLAUDE.md`, Cursor rule, and workspace files may be regenerated; worktree hooks and deterministic task-local origins may be restored. Branches, base refs, dirty business files, `context/manifest.yaml`, source checkouts, and Git intermediate state are never repaired. Execute reruns doctor and reports `before`, applied actions, and `after`; repeating execute after success is a no-op.

Doctor appends one check per plugin (category `plugins`, check `plugin:<name>`) for every configured plugin and every bundled plugin that failed to load; a failed plugin is an `error` check. A bundled plugin that loaded adds nothing (it is part of the distribution), so a distribution whose bundled plugins all load reports no `plugins` check. A repo whose checkout type no loaded plugin provides adds one `checkout-provider` error check (category `plugins`).

Result schemas: `docs/json-schemas/status-result.schema.json` and `docs/json-schemas/doctor-result.schema.json`.

## Locate an active task

```bash
chora --root <agent-root> locate <exact-task> --json
```

Read-only exact directory/id/slug resolution, shared with local `open`. Exact
directory takes precedence, id/slug collisions are ambiguous, terminating
entries are excluded, and symlinked task entries or `tasks/` fail closed. Final
directory type/containment rechecks return canonical `agentRoot`, `tasksRoot`,
`taskRoot`, `taskName`, trimmed `selector`, `platform` and manifest task identity
under `data.schemaVersion: 1`. Local `open` still returns its original logical
paths/shape. No GUI runtime restriction, creation or implicit task log; explicit
`--log-dir` is still honored. Schema: `docs/json-schemas/locate-result.schema.json`.
Remote callers require Linux and this protocol, not a list-and-guess fallback.

## Plugins

```bash
chora plugins list --json
```

Read-only: lists the plugins this installation loads, bundled first (distribution order) and then the entries of `<root>/<root config dir>/plugins.yaml`, with `{ apiVersion, core, distribution, plugins: [{ name, version, apiVersion, source, module, status, provides, error }] }`. It writes nothing into the root or a task (no implicit task log). A plugin that failed to load is listed with `status: failed` and a `CONFIG_ERROR` `error` (`details: { plugin, module, reason }`) and the command still exits 0; every other command except `doctor` and `update` (every subcommand, so a broken plugin never blocks recovery or the release that fixes it) refuses to run while any plugin failed (`CONFIG_ERROR`, exit code 3). Help and version are not refused: `--version`, `<command> --help`, `-h` and `help [<command>]` still print, whatever failed, because the refusal is Commander's `preAction` hook and a help screen never reaches an action. A `-h` or `--help` that is the value of an option (`prompt set --text -h`) is not a help request, so that command is refused. Plugins load from the root given by `--root` (either spelling), else the root environment variable, else the default root. A plugin that supplies a checkout provider lists its type (for example `provides.checkoutProviders: ["<provider type>"]`). Authoring, discovery, compatibility and error model: [Plugins](plugins.md). Schemas: `docs/json-schemas/plugins-list-result.schema.json` and `docs/json-schemas/plugins-config.schema.json` (`plugins.yaml`).

## Open in a local terminal

```bash
chora open <task> [--agent <profile>] [--terminal <name>] [--mode tab|window] [--dry-run] --json
```

Without `--target`/`--app`, `open` resolves exactly one active task contained in this root's `tasks/` directory by an exact selector — an exact task directory name, `task.id`, or `task.slug` (no loose substring, no arbitrary absolute manifest path). A task entry must be a real directory: symlinked entries are rejected so a normal-looking name cannot alias a terminating sentinel or another active task, and containment is anchored on the real agent root so a `tasks/` directory that itself symlinks outside the root is refused. Terminating (`*.terminating-*`) sentinels are ignored. Identity is a single namespace: `task.id` and `task.slug` matches are merged and de-duplicated by canonical task root, so a selector that matches one task's id and a different task's slug is reported as ambiguous rather than silently resolved. The CLI and the workspace must be on the same machine: a selector containing a colon is treated as remote (`ssh://…`, any `scheme://…`, `user@host:…`, `host:/path`, a single-character host `h:/repo`, or a bare IPv6 `[::1]:/repo`) and returns `VALIDATION_ERROR` with `scope: local-only` — the sole exception is a Windows drive path (`C:\…`) on Windows. UNC paths (`\\server\share`, `//server/share`) are rejected too, and running `open` from a remote runtime (`SSH_CONNECTION`, `SSH_CLIENT`, or `SSH_TTY` set) is refused because a local GUI terminal cannot reach a remote display. The in-session IDE branch documented below reuses this same exact local task resolution, but its SSH-runtime refusal does not apply there: it does not spawn a local GUI process — it asks the IDE the terminal is already attached to over the inherited IPC channel. Opening never mutates the manifest, branches, or workspace contents, never writes into the workspace, and never creates a task.

Two independent launch modes:

- Terminal-only (default): opens a terminal at the task root. `launchMode` is `terminal-only` and `agent` is `null`.
- Agent: `--agent <profile>` also starts a coding agent in that terminal. `launchMode` is `agent`.

`--dry-run` returns the full plan without opening any window: resolved `taskRoot`, `task`, `cwd`, terminal, agent, and the exact `invocation.args` that would be spawned. On a real launch the terminal is spawned detached and the CLI waits for the OS to confirm startup; a spawn failure (missing/unlaunchable executable, OS refusal) returns `VALIDATION_ERROR` — `launched` is never reported `true` for a launch that did not start. `open` never writes a task command log under `context/runs`; an explicit global `--log-dir` still captures the envelope on request. Result schema: `docs/json-schemas/open-result.schema.json`.

### Terminals

Built-in adapters (selected by platform): macOS `terminal-app`, `iterm2`; Linux `gnome-terminal`, `konsole`, `kitty`, `wezterm`, `alacritty`, `xterm`; Windows `windows-terminal`. In addition, `cmux` is available on every platform as a built-in *imperative launcher* rather than a static-argv adapter, so it appears in the available-terminal list everywhere; see the cmux section below. Plugins can supply further launchers (see [Terminal launchers from plugins](#terminal-launchers-from-plugins)). Custom terminals are declared in user config as a managed `executable` plus argv arrays (`window_args`, optional `tab_args`); raw shell command strings are not accepted. Every argv element is spawned without a shell, so paths and arguments containing spaces, Unicode, quotes, or shell metacharacters are passed verbatim. Only the `{{cwd}}` and `{{command}}` placeholders are substituted; any other `{{…}}` token, an unterminated `{{`, or a `{{command}}` embedded inside a larger string fails closed. All configured terminal templates (both `window_args` and `tab_args`) are validated when the config is read, not only the selected one. A terminal-only custom adapter (no `{{command}}`) cannot be asked to launch an agent. Some terminals reparse specific characters even inside one argv element — Windows Terminal splits on `;`, so a `cwd` or agent argument containing `;` fails closed rather than risk starting extra panes.

The no-shell guarantee describes how chora hands an argv element to the executable; it cannot extend past an executable that is itself a shell. Declaring a custom terminal as `executable: sh` with `window_args: ["-c", "cd {{cwd}} && …"]` asks for a shell explicitly, and the substituted `{{cwd}}` is then re-parsed by that shell, so a task path containing `;` or other metacharacters splits the template. Prefer an executable that takes the working directory as its own argument, or `cwd_via_spawn: true`, over wrapping one in `sh -c`.

The default preference is to reuse the running application and open a new tab. `--mode window` (or user config) requests a fresh window; Windows Terminal uses `-w -1` so a window is always a new window regardless of the user's `windowingBehavior`. When the requested mode is `tab` and the selected terminal has no tab adapter, `open` deterministically falls back to a window and reports `requestedMode: tab`, `actualMode: window`, and `fallbackReason: terminal-does-not-support-tab`.

On macOS `osascript` is always present, so it does not prove a specific GUI terminal is installed. The default therefore only auto-selects `iterm2` when the iTerm app bundle is detected; otherwise it falls back to the always-installed `terminal-app`. An explicit `--terminal iterm2` or `terminal.default: iterm2` still selects it.

### Coding agents

Named, extensible profiles. Built-in profiles: `claude` (alias `cc`), `codex`, `grok`, `cursor` (alias `cursor-agent`), `gemini`, `aider`, `opencode`, `qwen`, and `goose`. Custom profiles are declared in user config with an `executable`, optional `args`, and optional `aliases`. Agent `args` are passed literally and are never templated: any `{{…}}` in a custom agent arg is rejected when the config is read. An unknown or ambiguous agent name returns `VALIDATION_ERROR` with the available list instead of a fuzzy guess; a custom profile that collides with a built-in id or alias is reported as ambiguous. The terminal and agent executables are resolved on `PATH` (with `PATHEXT` on Windows; on POSIX the file must have an execute bit) before launch; a missing or non-executable target fails closed. `open` never installs, upgrades, or logs in to a terminal or agent.

### cmux

`--terminal cmux` is the built-in imperative launcher: a flow of several calls against a stateful terminal multiplexer's own CLI. The CLI name is `cmux`, overridable with `CMUX_CLI_COMMAND`. Every cmux resource command is routed to one named session; with no `--session` flag cmux uses the session named `main`. `CHORA_CMUX_SESSION` adds an explicit `--session <name>` ahead of `--json` on every call (`cmux --session <name> --json server status`), and when it is unset no `--session` flag is passed at all (`cmux --json server status`). The launch is `server status` → `workspace list` → `workspace create --name <task> --empty` only when no workspace matches → `workspace <id> focus` → the terminal-creating step.

The cmux server must already be running: exit code 3 (`server.unavailable`) fails closed with an actionable message. `open` never starts a cmux server, because a server started here would be headless and its tabs would not be visible in any attached TUI.

A cmux workspace has a name but no filesystem path, so a task binds to the workspace whose name is exactly the task directory name. Exactly one match is reused. Zero matches auto-creates the workspace with `--empty`, which is safe because creating a cmux workspace is a pure session-state operation that needs no GUI interaction. `cmux workspace create` does not upsert, so more than one workspace with the task's name is unresolvable and fails closed rather than guessing. cmux creates tabs only, so `--mode window` deterministically reports `requestedMode: window`, `actualMode: tab`, and `fallbackReason: cmux-creates-tabs-only`.

The terminal-creating step depends on the launch mode. With `--agent`, it is `cmux --json workspace <id> run --cwd <task-root> -- <agent argv...>`, which takes a **structured argv** — so no command string is serialized and no shell re-parses the arguments. Without `--agent`, it is `cmux --json tab create terminal --workspace <id> --cwd <task-root>`, which starts the user's default shell in the task root; `run` is not used there because it requires an explicit argv, and `tab create terminal` silently ignores a trailing argv, so the two cases must not be mixed. Workspace focus is requested before the terminal is created so a focus failure aborts before any visible side effect. `--dry-run` runs only the read-only `server status` and `workspace list` steps; it then reports the remaining steps with `ran: false` — focus and the terminal step always, plus the create step only when no workspace matches yet. When a dry run would have had to create the workspace, that id does not exist yet, so `workspace.id` is an empty string next to `created: true`, and the planned focus/terminal argv embeds that same empty id — it is a plan, not a runnable command. A dry run against an existing workspace reports its real id and omits the create step entirely. The result carries a `cmux` section with the resolved command and `executablePath`, session, workspace id/name/`created` flag, terminal handle, and every step with its `ran` flag and exit status; it is `null` for every other terminal. `cmux` is listed among the available terminals on every platform, and a `custom_terminals` entry named `cmux` overrides the built-in launcher.

### Terminal launchers from plugins

A plugin can supply further imperative launchers (`terminalLaunchers`, see [Plugins](plugins.md#terminal-launchers)). Each one adds an `open --terminal <id>` value next to the static terminals and `cmux`; it is listed among the available terminals only on the platforms where the launcher says it is `available`, and `chora plugins list` shows the ids a plugin provides. The id is chosen in this order: a `custom_terminals` entry of that name, then a launcher (cmux first, then plugins in load order), then a static terminal. A terminal that no loaded plugin provides is an unknown terminal (`VALIDATION_ERROR`, with the available list in `details.available`).

The local `open` result carries one extra section per registered launcher, keyed by the launcher's result key (`cmux` for the built-in one): the launcher's section when it ran and `null` otherwise, placed after `invocation` and before `launched`. A launcher may also resolve the requested mode itself, so `requestedMode`, `actualMode` and `fallbackReason` can come from it. The section's content is defined by the plugin, not by the core, and `open-result.schema.json` accepts it as an open object.

### User configuration

Launch defaults are user-global only — there is no root, workspace, or task override. The file is `launch.yaml` under the per-OS user configuration directory: `$XDG_CONFIG_HOME/chora/` (default `~/.config/chora/`) on Linux, `~/Library/Application Support/chora/` on macOS, and `%APPDATA%\chora\` on Windows. `CHORA_CONFIG_HOME` overrides the directory. A missing file uses built-in defaults, but a file that exists yet cannot be read — a permission error (`EACCES`), a directory at the path (`EISDIR`), or invalid YAML — fails with a `CONFIG_ERROR` naming the path instead of silently falling back to defaults. Launch schema v1 remains accepted; v2 preserves all these local fields and adds the explicit remote configuration described below. Both versions are strict:

```yaml
schema_version: 1
terminal:
  default: iterm2      # optional; omitted means the first available platform default
  mode: tab            # optional; tab (default) or window
custom_terminals:      # optional
  my-term:
    executable: my-term
    window_args: ["--working-directory", "{{cwd}}", "{{command}}"]
    tab_args: ["--tab", "--working-directory", "{{cwd}}", "{{command}}"]
custom_agents:         # optional
  my-cli:
    executable: my-cli
    args: ["chat"]
    aliases: ["mc"]
```

## Lifecycle Hooks and dependencies

Dependency installation is an explicit Repo Hook. Chora does not infer a package manager or automatically install anything. Commit `<repo>/.chora/hooks.json` for `workspace.create.after` and `workspace.repos.added`; global workspace Hooks live in user-config `hooks.json` with no root/workspace override or filter. A Hook runs only when its config sets `enabled: true`; Repo Hooks are maintained by the repository's owners and need no separate approval. Registry `hooks: false` turns off every Hook of a repository; it is read whenever an event is planned and before an explicit retry. The bundled Skill ships install examples in `references/hook-examples/`. See [Lifecycle Hook contract](lifecycle-hooks.md) for events, ordering, snapshot closure and failure semantics.

### Prompt Hook commands

`start`, `child create`, `add-repo`, and `end` accept `--hook-executor caller|runner` for synchronous prompt Hooks; async Hooks keep their configured runner. The caller is selected explicitly, never detected by process/TTY heuristics. Hook `type: prompt` uses `prompt_file`, `executor` and (for runner) a name from user-global `agent-runners.json`. `async + caller` is a configuration error. Existing script definitions remain valid.

Chora never executes or waits for a caller prompt. It hands the prompt to the calling Agent at a fixed point of the [execution order](lifecycle-hooks.md#execution-order), which the `start`, `child create`, `add-repo` and `end` dry-runs return as `hookOrder` and `hooks plan` shows as each entry's `stage` (`confirm`, `run` or `follow-up`, in that order). A config that lists a caller prompt out of that order is a `CONFIG_ERROR`. `hooks plan` reflects configured executors only; a lifecycle dry-run with the same `--hook-executor` shows the order that override produces.

- Before events: `start`, `child create` and `end --execute` exit 6 with `HOOK_CONFIRMATION_REQUIRED` until rerun with `--confirm <token>`; no lock, operation or Hook record is created and nothing runs first (`end` still writes its ordinary command log), and `workspace.operation.failed` is not triggered. `error.details` carries `event`, `token`, the ordered `prompts` with their text, their `context` (for `child create`, `context.task` also names the `parent_id`) and the full `order`; `staleConfirmation` echoes a token that no longer matches the plan. If the plan changes between this check and the operation's own check, the error carries `details.operationId` instead of `order` and the operation is recorded as failed; no Hook ran. See `hook-confirmation-error.schema.json`.
- After and failure events: caller prompts are handed off after the event's other Hooks and returned in order as `callerFollowUps`, or as `error.details.callerFollowUps` beside `failureHooks` when the operation failed. Each has its run ID, event, Hook and frozen `request`.

Handed-off runs end with status `handed-off`. Caller prompts have no receipt, deadline, pending operation or continuation.

| Command | Result and mutation |
| --- | --- |
| `hooks operation <operation-id>` | Read the durable operation, phase, frozen input and saved main result. |
| `hooks abandon <operation-id> --note <evidence> [--execute]` | Default read-only; execute releases an inspected interrupted (`unknown`) operation. No cancellation, rollback or replay. |

A release failure adds `maintenanceError` without turning a committed main action into failure. Errors associated with an operation identify `details.operationId`. A failed operation is logged into its task only while the task still holds its manifest, so logging never recreates a removed task directory; a refusal because another operation still owns the workspace writes nothing into the task, whether that operation still holds its lock (`details.taskId` is `operation:<slug>`) or its record is unfinished (`details` carry its `operationId`, `status` and `phase`). Abandon dry-runs have no Hook or lifecycle effects. Schemas: `agent-runner-config`, `agent-hook-request`, `agent-hook-receipt` (runner receipts), `hook-operation` and `hook-confirmation-error`. The [full contract](lifecycle-hooks.md#prompt-hooks-and-agent-runners) defines snapshots, adapter environment, result matching, ordering, unknown recovery and standalone retries.

### Personal prompt

The personal prompt stores the user's habitual agent instructions once per agent root and injects them into every newly created task workspace under that root. It is a workspace-level plain-Markdown file, `personal-prompt.md`, in the root config directory `.chora/`, next to `config.yaml`; the `prompt` commands resolve the root from global `--root`/`CHORA_ROOT` exactly like every other root-scoped command. Multi-line Markdown and non-ASCII content are preserved verbatim; only CRLF line endings and surrounding whitespace are normalized.

```bash
chora prompt show --json
chora prompt set --text "Reply in Chinese for every task." --json
chora prompt set --file ~/my-prompt.md --json
cat my-prompt.md | chora prompt set --stdin --json
chora prompt clear --json
```

`set` requires exactly one of `--text`, `--file`, or `--stdin`. Empty or whitespace-only content is rejected with `VALIDATION_ERROR`; use `clear` to remove an existing prompt. Each command returns `configPath`, `configured`, and the normalized `prompt`. A missing personal prompt file reads as unconfigured; an empty or whitespace-only `--file` path is a `VALIDATION_ERROR` (`Personal prompt source file path is empty.`) naming the path, a `--file` source path that otherwise does not exist is a `VALIDATION_ERROR` naming the path, while an unreadable `--file` source or a write/removal failure returns a `CONFIG_ERROR` naming the path and `errno` code. Result schema: `docs/json-schemas/prompt-result.schema.json`.

At `start`, the current personal prompt is read once and snapshotted into `context/manifest.yaml` as `task.personal_prompt` (`null` when unconfigured). The generated workspace root `AGENTS.md` renders the snapshot as its final `## User Instructions` section after the standard content; an empty snapshot adds no section. Resume, `add-repo`, and `doctor --repair` regenerate surfaces from the snapshot, so the section is never duplicated or dropped. Editing or clearing the workspace prompt never rewrites an existing task: only later `start` calls pick up the new content.

## Open the task IDE from inside a connected Remote-SSH session

```bash
chora open <task> --ide cursor [--dry-run] --json
```

This is the third `open` branch, orthogonal to the other two: the Agent runs **on** the remote Linux host, inside the integrated terminal of a Cursor window already connected to that host over Remote-SSH. Cursor's own `remote-cli/cursor` ships inside the running cursor-server install and posts an open request to the connected desktop window through the `VSCODE_IPC_HOOK_CLI` Unix socket the terminal inherited. It is the inverse direction of `--target/--app` (which runs on the graphical client and reaches out over SSH), and it never starts an SSH connection or a local GUI terminal. `--ide` therefore rejects `--target`, `--app`, `--agent`, `--terminal`, and `--mode`. Only `cursor` is supported (`SUPPORTED_IDES`); an unknown value is a `VALIDATION_ERROR`. The branch is Linux-only: on non-Linux hosts it fails with `details.diagnosis: ide-unsupported-platform` and points to the local or `--target/--app` branches. Selector-shape checks are identical to local `open` (remote-like and UNC selectors rejected, Windows drive allowed on Windows); task resolution is the same exact-active local resolver, and the opened target is the **canonical realpath of the full multi-repo `.code-workspace`** — never a single repository folder, a logical `/home`-alias path, or an `open_resource`-style substitute. A missing or non-regular workspace file fails with `details.diagnosis: workspace-file-missing` and a `doctor --repair` hint.

Channel discovery is deterministic and never guesses. Running servers are found by scanning `/proc` for same-uid processes whose cmdline contains `out/server-main.js --start-server` under `~/.cursor-server/bin/<platform>/<commit>/`; each install is validated through its own `product.json`, which must parse to a non-null JSON object whose `commit` matches the process path and whose `version` is a nonempty string — `null`, arrays, scalars and unreadable files are invalid metadata, never a crash. One bad candidate never aborts the scan: invalid dirs are reported in `channel.invalidInstalls` while healthy candidates are still discovered. Processes of other users, non-running disk installs, and stale directories are never selected. The session socket (`$VSCODE_IPC_HOOK_CLI`) must exist, be a Unix socket, and be owned by the current user. Candidate selection pins the exact install: `TERM_PROGRAM_VERSION` (the desktop **app** version, not the commit) must match exactly one running server; without that env var a single running server is usable and several running servers are `ambiguous` (`multiple-running-servers`); a pinned version with no matching server is `session-version-not-running`. Nothing is inferred from disk newest-ness, first process order, another window's socket, or another user's session.

The matched install's bundled `bin/remote-cli/cursor`, bundled `node`, and `out/server-cli.js` must all be present; the CLI must be executable and its shell shim must route the `editor` verb to `server-cli.js`. A read-only `remote-cli/cursor --version` probe is then executed and its identity is verified, not just its exit code: the version and commit are parsed from the probe's **raw stdout** as nonempty `<version>`, `<40-hex-commit>` and an optional `<arch>` line, and both values must equal the matched install's `product.json` identity — the process path alone cannot prove the executed shim belongs to the install after a partial upgrade or mixed components. A non-zero exit, an empty combined output, or the terminal-only guard found in the untruncated combined stdout/stderr fails the probe; those raw outputs are never truncated before the check, and the bounded `versionProbe.outputTail` is diagnostic evidence only and is never used for identity parsing or guard detection, so a long stderr can neither evict a correct identity nor mask a wrong one. A probe that exits non-zero, prints nothing, prints the "only available in WSL or inside a Visual Studio Code terminal" guard, times out, or returns no status is `version-probe-failed`; an exit-0 probe whose raw stdout is unrecognized, carries a mismatched version, or carries a mismatched commit is `cli-identity-mismatch`, and a real run rejects it before any `editor` open. Every failed precondition is a `VALIDATION_ERROR` with `details.diagnosis: ide-channel-unavailable`, a machine-readable `reason`, `foundServers` (`version`/`commit`/`installDir`), `invalidInstalls` (canonical dirs that failed `product.json` validation), and `versionProbe`, plus a hint tailored to that reason. The full reason list is: `no-ipc-hook`, `ipc-hook-not-a-socket`, `ipc-hook-wrong-owner`, `no-running-server`, `multiple-running-servers`, `session-version-not-running`, `remote-cli-missing`, `remote-cli-not-executable`, `node-missing`, `server-cli-missing`, `editor-verb-unsupported`, `version-probe-failed`, `cli-identity-mismatch`.

`channel.versionProbe` (and the same object in a real run's error `details`) is bounded evidence `{ran, status, outputTail}`: `ran: false` with `status: null` and an empty `outputTail` means discovery stopped before the probe ran (socket, server or component checks); once the probe executes, `ran: true` and the actual exit status and the combined stdout/stderr tail are retained both on success and on `version-probe-failed` / `cli-identity-mismatch`, so a timeout, a broken runtime or an identity conflict stay distinguishable. The tail is bounded purely for display; the acceptance decision never reads it — identity parsing and guard checks use raw output. A successful channel repeats the evidence in `remoteCli.versionProbe`.

The launch argv is `bin/remote-cli/cursor editor --new-window <canonical-workspace-realpath>`, spawned with the session environment inherited unchanged so the current window's IPC binding and authority stay intact. Cursor's server-cli exit code is not trustworthy on its own — without a hook it prints the would-be `Message {...}` and exits 0, and request errors can also exit 0 — so stdout/stderr markers are classified explicitly: the terminal-only guard or a `Message {` no-op mean the binding was lost (`ipc-binding-lost`), "Unable to connect to VS Code server" means `ipc-connect-failed`, "Error when invoking the open command" means `ide-rejected-open`, and anything else is `ide-open-unconfirmed`; all are `VALIDATION_ERROR` with `details.diagnosis: ide-open-failed`, the exit status and an output tail. Success returns `data.kind: "ide"` with `status: "accepted-unverified"` and **`opened: false`**: the request was accepted by the CLI/channel, but chora cannot read back the real desktop window, so a real macOS (or other client) GUI window opening remains an explicit manual verification item, never claimed by the CLI. `--dry-run` performs all read-only discovery and validation and returns `status: "planned"` with the full `channel` diagnosis and planned `invocation` — including when the channel is unavailable, which is not an error for a dry run. A real run with anything other than an available channel fails before any process is spawned. Like local `open`, this branch writes no task command log. Result shape: the `ide` branch of `docs/json-schemas/open-result.schema.json`.

## Open a remote task via SSH

```bash
chora open <exact-task> --target <target-id> --app <app-id> [--dry-run] --json
```

The two explicit flags select a separate branch; either flag alone or mixing
them with `--agent`, `--terminal` or `--mode` is a validation error before any
SSH or launch. Remote URI/path selectors are not accepted. Real opens must run
on the graphical client, not in an SSH runtime. Only read-only dry-run is
permitted from an SSH runtime. No coding agent or business command is started.

Strict launch schema v2 preserves all v1 local fields and adds `remote_targets`
and `remote_apps`. There are no remote defaults or automatic config writes.
The selected target, not global `--root`, supplies the remote root.
A target names it with `task_root` and may set `executable` (default the CLI name). A distribution whose identity names a `remoteKeyPrefix` accepts product-named keys next to them (exactly one of each pair; [Remote open](remote-open.md)).
Target/App config keys and CLI IDs must be nonblank safe Unicode text without
ASCII controls/DEL (max 4096 UTF-16 units), checked before SSH without trimming.
After locate, the complete outgoing request is checked before any App execution.
Apps use
generic `argv-v1` scalar templates or `exec-json-v1` stdin/stdout with bounded
literal `driver_options`; no built-in App-specific remote logic or workflow DSL.
Full fields and runnable checkout examples: [remote contract](remote-open.md).

Discovery uses only fixed SSH `locate` protocol 1 (and a fixed `--version`
diagnostic for non-JSON command failure). The remote shell command exports
`CHORA_AUTO_UPDATE=0` and the locate argv carries `--no-auto-update`, so a
read-only probe never schedules a detached updater on the remote host; the
version probe uses only the env prefix and stays compatible with CLIs older than
the flag. It verifies canonical containment,
selector and task identity, with strict noninteractive host-key checks, timeout
and output bounds. There is no `ls`, shell-helper or automatic upgrade fallback.
Combined stdout/stderr and real runner ENOBUFS are checked before exit status
for locate, version probe and App driver. Locate overflow produces a size-limit
error directly, never a misleading version probe or authentication diagnosis.
Neither locate nor open implicitly writes task logs.

Remote errors are agent-actionable. `CONFIG_ERROR` for an unknown
`--target`/`--app` includes `details.configPath` and
`configuredTargets`/`configuredApps`; an invalid `ssh_host` schema issue
embeds an adapt-ready `~/.ssh/config` Host block; missing local executables
report `sshFound` and `appFound`. Locate failures carry
`details.diagnosis`: `remote-cli-error` (`remoteCode` plus the rerunnable
POSIX-quoted `remoteCommand`), `locate-failed-version-readable` (the locate
exit status plus a readable `remoteVersion` and the required
`locate protocol 1` capability — deliberately indeterminate, because a
dropped connection or killed process can produce the same observations, so
upgrade follows only a manual rerun confirming the unsupported command), or
`ssh-or-remote-executable-unavailable` (`interactiveConnect` plus ordered
`details.checks`). Every guided check is an exact command line reusing the
real non-interactive SSH options (including `RemoteCommand=none`, so a
configured `RemoteCommand` cannot split self-check from production), with the
whole outer argv POSIX-quoted for a local POSIX shell (bash/zsh on macOS/Linux;
Git Bash or WSL on Windows), including the final remote-shell-quoted argument;
the PATH check rides that same transport rather than an interactive shell, and
key installation is advised only after an interactive run confirms an
authentication failure. Raw SSH/remote stderr is never copied into the
envelope.

Success follows the existing envelope, but `data.kind: remote` discriminates
the new schema from unchanged local `data`. Status is `planned` (dry-run),
`accepted-unverified` (launch acceptance) or `verified` (exact App readback).
Acceptance requires a performed successful launch step; an empty/read-only/unrun
step list cannot report it. Read-only reuse of an already-open workspace uses
`verified` with exact readback evidence, not `accepted-unverified`.
`opened` is true only for `verified`; native new Terminal and reconnect remain
independent capabilities. Valid driver `needs-user-action`/`unsupported`
responses become the error codes above and retain the full remote data in
`error.details.result`. Driver binding/evidence inconsistencies or invalid
JSON are `VALIDATION_ERROR`; missing/invalid launch config is `CONFIG_ERROR`.

`docs/json-schemas/open-result.schema.json` references the local, in-session IDE
and remote branches. Register sibling `driver-request.schema.json`,
`driver-response.schema.json` and `remote-open-data.schema.json` when validating
with a standalone JSON Schema compiler. Shape schemas supplement, not replace,
runtime request-binding, state and evidence checks. Drivers are trusted user
executables. `remote-open-error.schema.json` separately validates the two
remote state-error code/status mappings; the success schema excludes them.
Dry-run permits only reads, but the CLI cannot sandbox concealed
driver side effects or authenticate fabricated evidence.

## Dependencies

```bash
chora hooks inspect /path/to/source-repo --json
chora hooks plan <task> --event workspace.create.after --json
chora hooks status --task-id <manifest-task-id> --json
chora hooks wait <run-id> --timeout 1800 --json
chora hooks retry <run-id> --key reviewed-retry --json
```

Runs, snapshots and logs persist at `<agent-root>/hook-runs`, outside reclaimed workspaces. Hook completion does not verify dependency readiness. `--deps auto|force` and all `deps status/wait/retry/run` commands fail with `DEPS_REMOVED`; `--deps off` is accepted with a deprecation warning and does not disable explicit Hooks.

A repository-free task has no Repo Hooks: `start --no-repos` runs only global Hooks and reports `dependencies.status: "removed"` like any start, `--deps` cannot be used without a repository selection, and its `deps` commands fail with `DEPS_REMOVED` as for any task.

Additional commands:

```bash
chora hooks status [<run-id>] [--task-id <id>] --json
chora hooks resolve <run-id> --note <evidence> [--execute] --json
chora hooks locks --json
chora hooks unlock --task-id <id> --lock-id <id> --note <text> [--execute] --json
chora hooks retry <run-id> --key <idempotency-key> [--ack-unknown] --json
chora hooks prune [--older-than <days>] [--execute] --json
```

Repo Hook configuration is read from the directories the repo's checkout selects: the repository root for a `full` checkout, the directories the provider returns from `hookDirectories` for a provider checkout, and none for a repo whose provider is not loaded (its Hooks are not discovered, so `end` keeps working). Missing repository directories (ENOENT/ENOTDIR) yield an empty selection, preserving global failure notification after a failed checkout and `end` dry-run plans. Bad JSON, symlinks and permission errors still fail. Configs may be absent/empty. Async dispatch has
no ancestor waits. Each child digest binds its directory (repo.subdirectory);
repo.path stays root. Inspect is authoring discovery; plan filters by checkout.

Dead-owner operation:<slug> locks recover automatically with lock-resolutions
evidence. Under that lock a new start/add-repo/child create/end auto-abandons unknown operations
only when all event runIds are empty and no orphan run references them. Any run
retains manual hooks abandon. `end`, `remove-repo` and `restore-repo` can recover a dead-owner workspace lock with runId=null when no unfinished task Hook runs remain, including snapshot-cwd runs. This is distinct from zero-run operation abandonment. Other workspace/run acquisition remains manual (`hooks unlock`).

Malformed Hook JSON and schema-invalid config are `CONFIG_ERROR` with `details.configPath`; inspect/plan or pre-operation validation returns exit 3 when propagating this error. Post-operation configuration failures preserve main-operation success and are reported separately in `hooks`.

`hooks plan` requires `--event` from the six documented lifecycle events. Resolve defaults to a read-only plan; execute is explicit. `hooks retry` refuses a run of a repository whose Hooks are turned off (`BLOCKING_STATE` with `details.repo`). Status/wait do not need an active task and return terminal Hook failure as data. Unknown and abandoned attempts require `--ack-unknown` before creating a new retry. Prepared attempts require inspected resolution first, then retry the resolved child with a new key and acknowledgment. A parent same-key request only returns its existing child, including prepared children. Only the child named by the parent reservation may extend the chain; losing/orphan attempts are refused with `details.runId` pointing to the reserved child or parent. Resolution records abandonment only after the caller verifies no process uses the workspace; it does not kill a process. All Hook commands avoid implicit command logs inside target workspaces. Hook/context/config schemas and command examples live under `docs/json-schemas/`.

## End and reclaim

```bash
chora end <task> --dry-run --json
chora end <task> --execute [--archive-untracked] [--archive-unpushed] [--reclaim-sync] [--confirm <token>] --json
chora gc --json
```

Missing repository directories do not prevent Hook planning or global failure notifications. Dry-run returns a per-repo `block` / `archive` / `delete` / `unpushed` plan with `hasBlock`, `requiresArchiveUntracked`, and `requiresArchiveUnpushed`, plus read-only before/after/failure Hook plans and their `hookOrder`. While active child tasks name the task as their parent, the dry-run also lists them in `children` (`id`, `slug`, `name`, `root`) with `hasBlock: true`, and `end --execute`, which checks again under its operation lock, fails with `BLOCKING_STATE` "Task has active child tasks." and `details.children`: end each child task first (see [Child tasks](#child-tasks)). Execution refuses blocking state, requires `--archive-untracked` for protected untracked files, and requires `--archive-unpushed` when a worktree or provider-checkout repo has unpushed commits. Plan paths are repo-relative and listed verbatim, including non-ASCII names. A worktree or provider-checkout repo whose checkout was never created (its directory is missing, no directory that chora did not create is under the task's `repos/`, `archive/` or `.cursor/`, and, for a worktree, the shared mirror either does not exist or can be read and has neither its task branch nor a worktree registered at its path) has `neverCreated: true` and empty lists, and does not block, unless the repo is registered under a reserved plan key, which still lists `<reserved-plan-key>` and blocks; any other missing or unreadable checkout blocks. `git worktree add -B` creates the task branch before it checks out the tree; when the checkout then fails (for example a smudge or LFS filter fails), `start`, `add-repo` and `child create` delete the branch again if they had just created it, so the repo is planned as never created. A task branch that existed before the command is kept. In those three directories chora creates only the registered checkouts, the directories that lead to them and `.cursor/rules`, and teardown removes the rest with the task root without planning it, so a checkout renamed or moved into them blocks instead.

In addition to per-repo entries, the plan may contain `__task-files__` for entries at the task root itself. The managed top-level entries are `context/`, `repos/`, `archive/`, `quarantine/`, `AGENTS.md`, `CLAUDE.md`, `.cursor/`, and the dynamic `<workspace>.code-workspace`; anything else is a user work product (Prompt/configuration drafts and research files in repository-free tasks). Such an entry is classified `delete` when one of its path segments is a build/cache name and rides the terminating sentinel; otherwise it is classified `archive` and is copied to `archive/<task-id>/task-files/` before teardown, gated by the same `--archive-untracked` flag as protected repo files. A `.claude/` directory is planned entry by entry: Claude Code keeps the runtime lock `.claude/scheduled_tasks.lock` there while it runs from the task root, so that regular file, like an empty `.claude/` (listed as `.claude`), is classified `delete` and needs no `--archive-untracked`; every other entry (for example `.claude/settings.local.json`) is listed as `.claude/<name>` and classified like any other entry, and a `.claude/` that cannot be listed is archived whole as `.claude`. The allowlist is the only filter: a user file or directory whose name happens to contain the `.terminating-` infix (for example `prompt.terminating-notes.md`) is still classified and protected like any other work product, because end's own sentinels live outside the live task root. The key is omitted entirely for a task with no unmanaged top-level entries, so existing repository-only tasks see an identical plan. Task-root files participate in the same final re-scan and put-back guarantees as protected repo files; `details.restoredAside` prefixes them with `__task-files__/`. The pseudo keys `__task-files__` and `__quarantine__` are reserved: should a registered repository carry either name, its plan is emitted under the unambiguous escaped key `__repo:<name>` (repository names match `[A-Za-z0-9._-]+`, so a colon can never collide), its `block` lists `<reserved-plan-key>` with a `reserved-plan-key` error, and `end --execute` refuses until the repository is renamed, so the task-root plan can never be overwritten by a repository plan.

Git reports a directory that an ignore rule matches as a single entry and does not list its contents. The plan looks inside each such directory and lists the protected files it finds under `archive` one by one, for example `secrets/.env.local` when `.gitignore` lists `secrets/`; the directory itself stays in `delete`, so the rest of it is removed with the task. A directory whose own name matches a protected pattern, such as `notes/`, is instead listed under `archive` as one entry and moved whole, whether Git reports it or the search finds it. The search skips `.git` and every path with one of the fixed build and cache names that `delete` always covers (`node_modules`, `.next`, `.turbo`, `.venv`, `site-packages`, `dist-packages`, `.gradle`, `coverage`, `dist`, `build`, `target`, `.pnpm-store`, `.rush-temp`, `.parcel-cache`, `.cache`, `common/temp`, and `.rush/temp`), and does not follow symbolic links. The package directories of a virtualenv are skipped whatever the virtualenv is called, but other ignored dependency directories such as `vendor/` are searched, so a bundled file there that matches a protected pattern, such as a `cacert.pem`, is listed under `archive`. If any part of such a directory cannot be read, the ignored directory is listed in `block` and its `errors` entry has `reason: "ignored-directory-unreadable"`. Paths inside a directory that is archived whole, such as protected ignored files inside an untracked directory, are not listed in `archive` again.

`unpushed` lists `{ sha, subject }` for commits reachable from the task branch or the checked-out `HEAD` but not from any remote-tracking branch or the recorded base commit, using the refs from the last fetch. Tags do not count, because a tag can exist only locally. Teardown deletes the task worktree and branch, so these commits would otherwise be lost. `--archive-unpushed` writes one Git bundle per repo that has unpushed commits to `archive/<task-id>/unpushed/<repo>.bundle` and reports them in `unpushedBundles`; each entry's `refs` are the refs stored in the bundle as `git bundle list-heads` reports them (`HEAD` and/or `refs/heads/<task-branch>`; Git leaves out one whose commit is already excluded). To restore, run `git bundle verify <bundle>` in a clone of the same repository, then `git fetch <bundle> <ref>:refs/heads/<new-branch>` for each of those refs; `verify` reports prerequisite commits the clone lacks. If writing a bundle fails, `end` stops with `GIT_CACHE_ERROR` before moving any file and discards the staged archive. Source-backed repos are never listed because teardown does not delete their branches.

Before staging anything, `end --execute` refuses with `BLOCKING_STATE` when `archive/<task-id>/` already exists, which only an interrupted or failed earlier run leaves behind; `details.archiveRoot` names it. It also refuses while such a run's staging directory `archive/<task-id>.terminating-*` still holds `protected-untracked/` (files moved out of the repos) or `task-files/` (drafts moved from the task root), either of which may hold the only remaining copy; `details.staging` lists those directories. Copy the missing files back to their paths — under the task root for anything below `task-files/` — and remove the staging directory yourself, or run `gc` once no staging directory still holds either one, then retry. Other leftover staging directories are ignored and left for `gc`. Before archival, all destruction Hook scripts/resources are snapshotted outside the workspace, and synchronous before Hooks may veto. Existing live/unknown repo-cwd Hooks block reclamation. Context, task surfaces, bundles, and protected untracked files are then staged in the archive. A final state check then aborts with `BLOCKING_STATE` if a repo gained blocking state or new protected files, or if its unpushed commits differ from the plan. The abort puts the moved protected files back into their repos and discards the staged archive; a path recreated in the meantime keeps its new content and gets the moved copy beside it as `<path>.chora-restored-<timestamp>`; `details.restoredAside` lists each such copy as `<repo>/<path>.chora-restored-<timestamp>`. If copying or removing a protected file fails part-way (for example because a file cannot be read), `end` puts back the entries already moved in the same way, discards the staged archive, and fails with `BLOCKING_STATE` (`Could not move protected untracked files into the archive.`), with the underlying error in `details.error`. If moving the staged archive into place or renaming the task root fails, `end` likewise puts the moved files back, removes the new archive, and fails with `BLOCKING_STATE` (`Could not finish teardown.`); the task stays live. When `end` removes moved protected files, discarded staging or archives, or (with `--reclaim-sync`) the ended task root, and when `gc` removes sentinels, a permission error makes every directory inside that tree writable and the removal is retried. Default background reclamation runs `rm -rf`, which does not do this, so a task root with read-only directories stays behind as a sentinel until `gc` removes it. The task-root rename to a terminating sentinel is the logical commit point. `end --execute` then appends one line to `archive/index.jsonl` with the task id, slug, workspace name, creation and end time, archive root, and repo names ([schema](json-schemas/archive-index-entry.schema.json)). `archiveIndex` is that file's path, or `null` if the append failed; teardown still succeeds in that case. Worktree mirrors are pruned and task branches deleted; `worktreePrune` reports the `git worktree prune` exit status for each mirror, and a mirror that a failed `start` or `add-repo` never created is listed with a non-zero `status` without failing teardown. Recursive reclamation is asynchronous unless `--reclaim-sync` is used. A later Hook lock release failure can add `maintenanceError` to a successful result containing `reclaim` and `worktreePrune`; `reclaim.reclaimed: true` still confirms removal. `gc` removes interrupted sentinels idempotently.

Result schema: `docs/json-schemas/end-result.schema.json`.

## Cache

```bash
chora cache inspect --json
chora cache fetch <repo> --json
chora cache rebuild <repo> [--execute] --json
chora cache unlock <repo> [--force] --json
chora cache gc --json
```

`cache rebuild` is dry-run unless `--execute` is present and refuses mirrors referenced by active worktrees. `cache gc` is conservative: it reports mirrors and does not destructively prune Git objects. `cache rebuild --execute` first removes the repo's [worktree pool](#worktree-pool) entries, which are worktrees of the mirror and cannot outlive it; they are rebuilt by the next fill.

## Worktree pool

A very large repo can keep a few ready worktrees, called entries, of its mirror: fully checked out, with a warm index. `start`, a `start` that recreates a missing checkout, and `add-repo` claim one for a repo instead of running `git worktree add`; the entry is switched to the task's base commit and moved into the task directory. A claim takes a fraction of a second plus the time to rewrite the paths that differ between the entry and the base (one measurement: 7 s for 2,876 paths of a 259k-file repo), against a minute or more for a full checkout of such a repo. A pool is off by default, per repo, and local to the agent root. `child create` never uses it.

```bash
chora pool set <repo> [--depth <n>] [--base-ref <ref|default>] [--max-size <size>] [--max-drift <percent|default>] [--no-fill] --json
chora pool status [<repo>...] --json
chora pool fill [<repo>...] [--background] --json
chora pool prune [<repo>...] [--all] [--execute] [--reclaim-sync] --json
```

### Configuration

`<agent-root>/.chora/pool.yaml` is a separate strict file, so that an older chora, which rejects unknown keys in `repos.yaml`, still reads the registry. `pool set` validates the values, merges them into the repo's entry and writes the file; a repo can also be edited by hand.

```yaml
schema_version: 1
repos:
  mobile-app:
    depth: 2                  # ready entries to keep, 0-8; 0 turns the pool off
    base_ref: main            # optional; default: the registry base_ref, else main
    max_bytes: 85899345920    # required when depth is above 0
    max_drift_percent: 10     # optional, 1-100, default 10
```

- `depth` is how many entries a fill keeps ready. `pool set <repo> --depth 0` keeps the other settings and stops claims and refills; run `pool prune <repo> --execute` to free the disk.
- `base_ref` is the ref a fill keeps entries at, resolved like a task's base ref (including local full-SHA lookup and the `main`/`master` fallback). `--base-ref default` removes it.
- `max_bytes` (`--max-size 80g`, binary `k`/`m`/`g`/`t`) caps the apparent size, the summed sizes of the tracked files, of a repo's ready entries. A fill builds an entry only if it fits under the cap, and it never removes a ready entry to make room. A depth above 0 without a cap is rejected, so a pool cannot grow unbounded.
- `max_drift_percent` (`--max-drift`, `default` resets it) is the share of an entry's tracked files in which it may differ from a task's base commit. A claim only takes an entry within that limit: switching more than a tenth of a tree is about as slow as a normal checkout.

A `pool.yaml` that fails validation is `CONFIG_ERROR` for the `pool` commands. `start` and `add-repo` do not fail on it: they check out normally and report `pool-config-invalid`.

### Claiming

For a repo with `depth` above 0 that needs a new checkout, `start` and `add-repo` do this once the base commit is known:

1. Pick the ready entry that differs from the base in the fewest paths (the newest on a tie), provided it is within its drift limit.
2. Claim it by renaming its `ready/<id>.json` to `claimed/<id>.<pid>.<ms>.json` in `cache/pool/<repo>/`. Rename is atomic: of any number of processes only one gets an entry, and the others try the next one. Nothing waits for another process.
3. Check that the entry is intact: its worktree exists and belongs to the repo's mirror, its head is the commit it was published at and detached, and `git status` including ignored files is empty.
4. Switch it, still inside the pool, to the base with `git checkout --detach`, which rewrites only the differing paths.
5. Move it into the task directory with `git worktree move` (the commit point; the worktree is locked for the move, because a concurrent `git worktree prune` between the rename and the update of the worktree's `gitdir` file would drop its administrative directory, and unlocked right after), create the task branch at the base with `git checkout -B`, and configure `origin` and the hooks path as for any task worktree. The reason of the lock names the claim: `chora pool <repo>/<id> pid <pid> at <ms>`, the same pid and time as in the name of the claim file.

The checkout is the one `git worktree add -B <task-branch> <path> <base>` makes: doctor passes, the manifest (`base_ref_resolved_sha`, `fetch`) is the same, the branch has no upstream, and the worktree is clean. Only Git's internal name for the worktree (the entry id instead of the directory name) and file modification times differ. Repo Hooks are planned from the claimed checkout, which is at the base like any checkout, so their digests do not change; an entry never runs a Hook, and dependency readiness is as unverified as after a normal checkout.

Any problem before the move, an unexpected error included, leaves the task to a normal checkout, which the output reports. A failure after the move is a failure of `git worktree add` at that point, and resuming the task recovers from it.

A process killed between the lock and the unlock, a window of a fraction of a second, leaves the worktree locked: in the pool if it died before the move, in the task directory if it died after, where the checkout is detached and not yet on the task branch. The lock is abandoned once its `pid` is not running or its claim is more than 30 minutes old (a recycled pid), and then it is removed without any action of yours:

- `pool fill` and `pool prune --execute` unlock it (a `stale-lock` item: in `cleanup` of `pool status`, in `cleaned` of `pool fill` and in `removed` of `pool prune`) before they discard the stale claim, which removes a tree that is still in the pool and unregisters it. A task's checkout is only unlocked, never deleted.
- `start` and `add-repo` unlock it when they resume the task, before they move the unfinished checkout into `quarantine/` as they do with any checkout that fails its health check (it is not on the task branch). The quarantined copy holds nothing but the base; it blocks `end` like any quarantined checkout until it is removed.
- `end` unlocks it before it prunes the mirror, so no locked registration of the removed task directory stays behind.

A lock with any other reason, or one held by a process that is still running, is never touched.

`start` and `add-repo` results (not dry runs) carry `worktreePool` when the command checked out a repo that has a pool, or while `pool.yaml` is invalid: one item per such repo (every checked-out repo while the file is invalid), `{ repo, outcome: "claimed", entry, poolCommit, baseSha, changedPaths, ms }` where `ms` has `match`, `verify`, `switch`, `move`, `finish` and `total`, or `{ repo, outcome: "fallback", reason, detail? }`:

| `reason` | Meaning |
|---|---|
| `no-ready-entry` | Nothing ready. `detail.claimed` counts entries being claimed or advanced right now and `detail.building` says whether a fill is building one. |
| `base-too-far` | Every ready entry differs from the base in more paths than its limit (`detail.entries[]` with `id` and `limit`). |
| `entry-corrupt` | The chosen entry failed the check (`detail.entry`, `detail.problem`: `worktree-missing`, `not-registered`, `head-mismatch`, `dirty`, `status-failed`). It is discarded and the next one is tried; the reason is the first failure. |
| `claim-failed` | The switch or the move failed (`detail.step` is `switch` or `move`, with `detail.entry` and `detail.error`) and the entry is discarded; or an unexpected error came while an entry was being chosen or taken (`detail.step` is `claim`, with `detail.error` and no `detail.entry`, and no entry is discarded). |
| `lost-race` | Other processes took every candidate first. |
| `task-branch-preserved` | The checkout is recreated for a task branch that has commits outside the base, which a normal checkout keeps. |
| `pool-different-volume` | The pool and the task directory are on different filesystems, which a rename cannot cross. |
| `pool-config-invalid` | `pool.yaml` is invalid (`detail.error`). |

Result schemas: the `worktreePool` item is defined in `start-result.schema.json` and `add-repo-result.schema.json`.

### Filling

`pool fill` brings the pool of each named repo (every repo with `depth` above 0 by default) to its configuration, in this order: it removes leftovers of crashed processes (claims, build trees, and the worktree locks of claims that died), resolves the followed base using the task base-ref rules, discards entries above `depth` (oldest first), advances or replaces each remaining entry, then builds new entries until `depth` is reached or the next one would not fit under `max_bytes`.

- An entry that is not at the followed base is advanced in place with `git checkout --detach <base>`, which rewrites only the differing paths and keeps the rest of the tree and its index data. One that cannot be advanced, or that differs from the base in more paths than its drift limit, is discarded and rebuilt.
- A new entry is `git -c checkout.workers=<n> worktree add --detach` (the same parallel checkout as a task), a pause of about a second, an index refresh, and a check that `git status` is clean. A repo whose fresh checkout is not clean, for example because of a Git filter, makes the fill fail with that explanation instead of publishing entries that no claim could use. An entry becomes claimable only when its `ready/<id>.json` is written, as the last step.
- Discarded trees are renamed into `trash/` first and deleted afterwards.
- One fill runs per repo: `cache/pool/<repo>/fill.lock` names its process, and a second `pool fill` reports `busy` and does nothing. A lock whose process is gone is taken over.
- A fill never creates the mirror: with none, the repo is `skipped` with reason `mirror-missing`; run `chora cache fetch <repo>` first.
- A fill fails when the pool and the `tasks/` directory are on different filesystems: an entry there could never be moved into a task by a rename.
- A failed fill (for example, the origin cannot be reached) is a result with `status: "failed"` and `error`, not a command error. The outcome of the last fill is kept in `pool status`.

`pool fill --background` starts the fill of each repo in a detached worker and returns at once (`status`: `spawned`, or `running` if one already fills the repo). The same worker is started automatically after every `start` and `add-repo` that touches a repo with a pool, whether it claimed or fell back, and after `pool set` with a depth above 0; `CHORA_POOL_AUTOFILL=0` turns that off. A worker never blocks the command that started it. On macOS it runs under `/usr/sbin/taskpolicy -b`, the background class with low CPU priority and throttled disk I/O inherited by every `git` it starts, and on every platform it lowers its own CPU priority; where `taskpolicy` does not exist, it runs as it is. Its environment sets `GIT_TERMINAL_PROMPT=0`, so a `git` that wants credentials fails instead of waiting.

### Status and pruning

`pool status` is read-only and uses no network. For each repo with a pool configured or on disk it returns the configuration, the followed base of the last fill, the ready entries (`commit`, `bytes`, `behindPaths` from the followed base, `claimable`, `problems`), entries being claimed, the running build, bytes used against the cap, whether a fill runs and the outcome of the last one, `degraded: "disk-cap"` when the cap stopped a fill, and `cleanup`, the leftovers `pool prune` would remove.

`pool prune` lists, and with `--execute` removes, what no process uses: worktree locks and claims whose process is gone (their trees too, except a task's checkout, which is only unlocked), worktrees without an entry, entries without a worktree or that do not parse, and the trash; plus every ready entry of a repo whose pool is off or not configured (`reason: "pool-disabled"`). `--all` also removes the ready entries of configured pools. Deleting is done in the background unless `--reclaim-sync` is given. An entry that a start claims while the prune runs is left to that start. A prune does not stop a fill that is running: lower `depth` and let `pool status` show no running fill first.

Result schemas: `docs/json-schemas/pool-status-result.schema.json`, `pool-fill-result.schema.json`, `pool-prune-result.schema.json` and `pool-set-result.schema.json`.

### Compatibility

Entries of a mirror that was rebuilt by hand fail the check in step 3 and are discarded when a start finds them.

## Acceptance and bundled skill

```bash
chora acceptance create log-chain --json
chora acceptance run <task> --surface codex|cursor-cli [--output-dir <path>] --json
chora acceptance evaluate <run-dir> --json

chora skill install [source] [--skill <name>] [--agent <agent>...] [--project] [--dry-run] --json
chora skill update [skill] [--project] [--dry-run] --json
```

The npm package owns the single bundled `chora` skill. With no explicit source, `skill install` resolves that payload inside the installed package; `skill update chora` refreshes the same package-owned source for Codex, Cursor, and Claude Code, including project scope. Other named skills require an explicit source and retain exact lockfile-source resolution. Equivalent local bundled paths are canonicalized before enrollment. Explicit custom replacements remove only affected managed targets after successful installation/readback and retain original target backups; failed installs/receipt writes restore affected entries. When a bundled install or update, postinstall included, registers the Skill, it removes the backups it created of displaced links and of copies identical to the registered payload. Every other backup stays, including those left by custom replacements, failed rollbacks and earlier releases. Optional `installation.customSkills` stores custom digests, not update ownership; unchanged recorded custom targets can be restored by explicit bundled install/update. Local edits and external source links remain protected. Results retain the existing install/update JSON shapes. Update never falls back to a broad community update.

Installing `@reunion-labs/chora` globally runs a non-interactive postinstall that installs or refreshes the bundled skill for Codex, Cursor, and Claude Code. It compares every bundled file with the universal and Claude targets before reporting success, independently of the delegated CLI's exit status. Reinstalling or upgrading an existing installation with `npm install -g` succeeds the same way: npm replaces the package directory, receipt included, before postinstall, and links to that root's own `.updates/current/skills/chora` are recognized as managed whether or not a receipt lists them, then registered again. If the previous installation's receipt lists such a link and content edited through it is still in npm's retired copy of that installation, postinstall refuses instead and npm restores that installation; a CLI-only reinstall runs no such check, so the edit is deleted with the retired copy. After a CLI-only reinstall, `skill install` and `skill update` re-register them the same way. A successful reinstall also resets the setting saved with `update config` to enabled, because it lives in the replaced package directory. Project-local dependency installation does not touch user-global skill directories. To bypass an environmental failure, retry the global install with `CHORA_SKIP_AUTO_SKILL_INSTALL=1`, then run `chora skill install --json` after fixing the reported cause.

Hook workspace lock recovery: `hooks unlock` defaults to dry-run, requires the exact reported lock ID and a dead owner, and records the supplied inspection note on execute. Serialize recovery callers. It does not terminate or replay a process; unknown runs still require separate inspection. See `hook-unlock-result.schema.json`.

`hooks locks --json` returns `{ "locks": [...] }` with exact owner IDs, task IDs, nullable run IDs and PIDs; see `hook-locks-result.schema.json`. All CLI commands and Hook modes require Node 22+; no runtime is installed. A script Hook without `interpreter` must be a native binary or start with an absolute shebang without arguments, which becomes its interpreter. On POSIX, the program a script or runner Hook starts (its interpreter or runner, else the script itself) must be a native program or a script whose absolute `#!` interpreter is one. On Linux (x64, arm64, arm, ia32, ppc64, riscv64 and s390x) a native program is an ELF file that passes the checks the kernel makes before it commits to starting a program (byte order, word size and CPU matching this Node, program type, program header table, interpreter path and the same header and table checks on that interpreter, GNU property note, and on 32-bit ARM the ABI and entry point), so the kernel never refuses it with the `ENOEXEC` that Node's `execvp` would answer with `/bin/sh`; on macOS, which starts programs with `posix_spawn` and has no such fallback, it is a Mach-O file. On any other POSIX platform or CPU, every script and runner Hook is rejected. Only that one `#!` level and its first word are checked, so interpreter and runner scripts may start with `#!/usr/bin/env node`; that word must end within the file's first 127 bytes, the part of a `#!` line that Linux kernels before 5.1 use. Planning an enabled global Hook, or an enabled Repo Hook of a repository whose Hooks are on, rejects anything else with `CONFIG_ERROR` (details `configPath`, `hookId` and `problem`, which names the file and reason). A program that fails the check when a run or retry starts records a `failed` run instead. Nothing is rerun through a shell; Windows skips this check.

`hooks prune` defaults to a read-only preview; only `--execute` deletes. `--older-than` takes whole days from 0 to 36500 (default 30); other values are `VALIDATION_ERROR`. Records are grouped by manifest task ID and kept or removed as a whole. A task is pruned only when its directory is absent, every run is finished or still `prepared`, every operation is finished, and the task's newest record is older than the cutoff. Otherwise `skipped[].reason` names the first failing check, in this order: `task-exists` (including a directory that cannot be checked), `unfinished-runs` (for example an unresolved `unknown` run), `unfinished-operations`, `retained`, or, on execute only, `operation-locked` (a live owner holds `operation:<slug>`; a dead owner's lock is recovered with lock-resolutions evidence). Before removing the first task, execute fails if the Hook state directory is a symlink, so nothing is removed. It removes run/event/operation records with their snapshots, logs, claims and retry reservations, and, under the `operation:<slug>` lock, removes the active-operation pointer only while it still names a pruned operation. `totals.bytes` counts a file hard-linked within one task's records, such as a retry reservation, once. Do not retry runs of a listed task while `--execute` runs. Workspace locks and lock-resolution evidence are never pruned. See `hooks-prune-result.schema.json`.


When rerunning add-repo with the same compatible selection, a requested repo
already saved in the manifest but missing or still unmaterialized is provisioned
again and included in addedRepos. Completed existing repos stay no-op; unrelated
repos are not added to the recovery set. Existing path/quarantine/doctor safety
checks still apply; no Hook run from the interrupted operation is replayed.
Whenever a full worktree checkout is recreated (on `start` resume or add-repo
recovery, or after quarantining a checkout that was not on its task branch), a
task branch that still has commits outside the resolved base is checked out
without reset and keeps its recorded baseline (or records its fork point with
the resolved base when none was saved); only a branch contained in the resolved
base is reset to it.

Add-repo dry-run reports the same requested recovery set in addedRepos and leaves
state unchanged; execution recomputes it under the operation lock. Healthy
non-source checkouts missing a baseline save their observed HEAD without reset.
A source-backend dirty checkout with a legitimate null baseline stays no-op.
Only executing lifecycle commands perform automatic recovery; dry-run and
status/plan/operation/locks observations do not. Missing/malformed event evidence
requires manual recovery.
