# Acceptance

All CLI commands and Hook modes require Node 22+. Every command, `--version` and `--help` included, refuses an older Node.js with `NODE_UNSUPPORTED` (exit 1, JSON envelope on stderr under `--json`) before it parses options, writes a log or schedules an update. Both required CI gates run on pinned Node 22.23.1 after checking its version. Full validation preserves the non-root user, 1–2 Vitest workers, the 30-second default timeout and all four 100% coverage thresholds. Verify caller confirmation/follow-ups and Script/Runner execution through isolated CLI fixtures. On POSIX, verify that planning rejects an enabled global or Repo Hook whose program is an ELF for another CPU, an ELF the Linux kernel would refuse with `ENOEXEC` (for example a build cut off before the end of its program header table, or a program header table or interpreter path it rejects), a file that is not a native executable, a FIFO or other non-regular file (without blocking on it), or a script whose `#!` interpreter is not native, is itself a script, or does not end within the file's first 127 bytes, and rejects every script and runner Hook on a platform or CPU the check does not cover; that an interpreter or runner script starting with `#!/usr/bin/env node` is accepted; and that a program replaced after planning, or first checked by an explicit retry, fails its run before starting. None of them may run through `/bin/sh`.

## Required validation

Run before finishing tool changes:

```bash
pnpm docs:check
pnpm skill:check
pnpm changelog:check
pnpm typecheck
pnpm test
pnpm test:coverage
pnpm build
```

Statements, branches, functions, and lines must remain at 100%.

The core is validated without any plugin. Its checkout-provider and terminal-launcher code paths run against the fixtures of `@reunion-labs/chora/testing` (`fakeCheckoutProvider`, `fakeTerminalLauncher`, `fakePlugin`) and a missing-provider case; the behaviour of a real plugin (for example sparse checkouts or a terminal multiplexer) is accepted in that plugin's own package, driving the core through `@reunion-labs/chora/testing`. `plugin-boundaries.test.ts` fails when a core file imports a plugin or an internal package.

The validation gate must run with the committed Vitest worker policy: at least
one and at most two test-file workers, with the 30-second default per-test
timeout and existing scoped exceptions still enforced. The cap keeps Git-heavy
lifecycle suites deterministic under disk I/O load; do not bypass
`prepublishOnly` or broadly raise timeouts solely to make a release pass.

Documentation-check regressions must accept version-only package changes in unstaged, staged, mixed and committed `--base` ranges, using the same merge-base comparison as the file diff. They must reject non-version changes hidden in HEAD or the index by a working-tree revert, malformed/missing/noncanonical versions, non-regular files and unresolved index entries. The exemption must not suppress other changed-file rules or replace the release gate. The bundled-copy check must fail, even with a valid sync decision, when `skills/chora/references/lifecycle-hooks.md` differs from `docs/lifecycle-hooks.md` by any byte (including line endings), when only one of them exists, and when either is not a regular file.

Package metadata and CI: `package.json` must keep `repository.url`, `homepage` and `bugs` (required by `npm publish --provenance`), and `node scripts/rename.mjs --to <name>` must rewrite the package name inside them. In a standalone copy of the package, `pnpm install --frozen-lockfile`, `pnpm validate` and the `Check packed files` step of `ci.yml` (`npm pack --dry-run --json --ignore-scripts`, whose stdout must be pure JSON) must pass in that order.

## Tool tests

Core acceptance must prove:

- root config schema v2 accepts `worktree` and `dangerously-cursor-source` only;
- Git parallel checkout: root config schema v2 also accepts an optional `workspace.checkout_workers`, a whole number from 1 to 64, that is absent from a default config; `config set checkout-workers <n>` stores it, `auto` removes it, and anything else (`0`, negative or decimal numbers, values above 64, other text) returns `VALIDATION_ERROR` without changing the file, with `config show`/`config set` results conforming to `config-result.schema.json`; `init --repo-backend` keeps the value; a bad hand-edited value fails `config show`, `config set` for either key (`checkout-workers auto` included), `init` without `--repo-backend`, `start`, `add-repo` and `child create` with `CONFIG_ERROR` and leaves the file alone, until it is fixed, deleted or replaced by `init --repo-backend`; `child create` reads the root config first, dry run included, so any invalid root config fails it before the parent is resolved, any Hook runs or a lifecycle operation begins; every `git worktree add` of `start`, `add-repo`, a resume that recreates a missing checkout, and `child create` is `git -c checkout.workers=<n> --git-dir <mirror> worktree add ...` with `<n>` the configured value or `min(8, CPU cores)` (`1` passed explicitly to keep checkout serial); with Git 2.32 or later and at least 100 files, Git starts exactly `<n>` `checkout--worker` processes (none for 1), checked through `GIT_TRACE`; `dangerously-cursor-source` and checkout providers pass no `checkout.workers`; no other JSON result changes;
- pre-warmed worktree pool: `.chora/pool.yaml` accepts a strict per-repo `depth` (0-8, default off), `base_ref`, `max_bytes` (required above depth 0) and `max_drift_percent`; `pool set|status|fill|prune` return JSON that matches `pool-*-result.schema.json`; a fill builds clean detached worktrees of the mirror up to the depth and the disk cap, advances an entry in place to a moved base, replaces one that is too far or cannot be advanced, trims entries above the depth, reports `busy` while another process fills and never clones a mirror; `start`, `start` resume and `add-repo` claim an entry with a checkout that doctor, the manifest, `git worktree list` and `end` cannot tell from `git worktree add -B` of the same base, and otherwise fall back to that checkout with `worktreePool.reason` set for no entry, a base too far away, a damaged entry, a lost race, a preserved task branch, another filesystem, an invalid `pool.yaml` and a failed switch or move; of several processes that claim at once, each entry has one owner; a process killed while it claims or fills leaves nothing that blocks the next start or fill; `child create` and repos without a pool are unchanged, and their results carry no `worktreePool`;
- `dangerously-cursor-source` is deprecated but still works: `init`, `config show`, and `config set` return `data.warning` while it is the configured default, `start` and `add-repo` (dry runs included) return it whenever the task has, or for a dry run would have, a repo materialized with it, and worktree-only results have no `warning`;
- manifest schema v3 requires explicit checkout/materialization and top-level `base_ref_resolved_sha`;
- new task repos preserve safe multi-segment Git remote paths; local, Windows drive/UNC, raw empty/dot URL, Windows-reserved, trailing-dot, and other unsafe paths fall back to the safe registered name, while identities valid for branches but unsafe only as cross-platform directory segments use a deterministic sanitized-and-hashed name; identity-invalid names, overlapping/case-colliding paths, and existing/creation-time symbolic-link redirection are rejected before parent creation, local/source/mirror Git mutation, manifest persistence, or provisioning; existing manifests retain persisted paths but case-folded aliases are rejected before lifecycle and Hook repo access;
- unsupported config and manifest schema versions, removed clone backend values, removed commands and removed flags are rejected or absent;
- start, resume, and add-repo preserve task identity and reject incompatible topology;
- full 40-digit commit base refs: use a commit already in the mirror without a base fetch even when it is not a branch head; after a rejected SHA fetch refresh branches without pruning and retry the local lookup; if still absent, retain the original Git fetch error and explain the possible server restriction; a fetched base that is not a commit (the id of a tree or blob) is refused with `GIT_CACHE_ERROR` (`Base ref did not resolve to a commit`) and leaves no temporary ref, and an annotated tag resolves to the commit it tags; branch ref fetching and `main`/`master` fallback remain unchanged;
- Git LFS: every mirror carries `remote.lfsdefault=chora-source` after creation and after normalization of an older one, a fresh mirror and one with a stray `origin` included, and a directory without the maintenance remote gets neither; with a real `git-lfs` 3.0 or later (the tests skip where it is missing or older, since `remote.lfsdefault` arrived in 3.0), `start`, `add-repo` and a pool fill check out the LFS files of a repository although Git LFS sees more than one remote, for example because of `remote.pushDefault`, and after the checkout a task worktree's `git lfs pull` uses its own `origin` (worktree `remote.lfsdefault=origin`), also for a local-first entry;
- zero-repository workspaces: in an initialized agent root with zero or several registered repos, `start <slug> --no-repos` creates a formal task with `repos: {}`, no `repos/` directory, no mirror creation or registered-repo refresh, doctor passing on structure/surface checks only, `dependencies.status: "removed"`, and only global Hooks planned and run; generated AGENTS/CLAUDE/Cursor/workspace surfaces use the no-repository wording while the `.code-workspace` still contains the `task-context` `.` folder, and the seeded `current-task.md` carries the no-repository default constraint; `start` with no selection flags is the same as `--no-repos` (identical dry run, result, manifest and generated files), `--base-ref`, `--repo-backend`, `--deps off` or `--no-refresh-local` without a selection is `VALIDATION_ERROR` listing `details.conflicts` (message does not mention `--no-repos`), a selection that expands to no repository (a `--business-all` business without repos) stays `CONFIG_ERROR`, an unknown `--repo` still fails registry lookup, and `--no-repos` combined with `--repo`, `--business-repo`, `--business-all`, `--base-ref`, `--repo-backend`, `--deps off`, or `--no-refresh-local` is `VALIDATION_ERROR` listing conflicts (`--deps auto|force` fail earlier with `DEPS_REMOVED`); resume with the same selection-less `start <slug>` (or `--no-repos`) is idempotent, and resume of a repository-bearing task without a selection is `VALIDATION_ERROR`; `ls` reports `repoCount: 0`, `status` returns `repos: {}`, and `deps status` fails with `DEPS_REMOVED` as for any task; `add-repo` adds the first repository with identity/context/drafts preserved and only the selected repo provisioned or refreshed; an `end` plan with unmanaged task-root drafts classifies them under `__task-files__` (archive) while build/cache entries ride the sentinel (delete), the key is absent without stray entries, `--execute --archive-untracked` copies drafts to `archive/<task-id>/task-files/`, and final-rescan and put-back semantics cover task-root files; task-root files or directories whose names contain the `.terminating-` infix are still archived rather than mistaken for sentinels (dry-run plan and execute archive); a staging directory left by an interrupted run under `task-files/` is refused via `BLOCKING_STATE` with `details.staging`, its sole copy survives the refused retry, and copy-back plus `gc` unblocks a successful teardown; a registered repository named `__task-files__` keeps the task-root plan under `__task-files__` and its own plan under `__repo:__task-files__` with a `<reserved-plan-key>` block and `reserved-plan-key` error, and `end --execute` refuses without touching either file; the mutex `VALIDATION_ERROR` for `--no-repos` conflicts fires before unregistered-repo/business expansion (the message never reports the unknown registry entry, and no task directory is created), including when several conflicts combine;
- a failed new worktree or checkout-provider start keeps its task surfaces and seeded `current-task.md`, names the directory in `details.taskRoot`, logs the failure to its `context/runs/`, and inserts a marked Current State note that the next successful start removes; a failed new source-backed start is still removed;
- child tasks: `child create` gives each selected repo a new task branch at the parent checkout's exact `HEAD` (`base_ref` the parent branch, or that commit when detached; `base_ref_resolved_sha` that commit; `fetch.last_status: parent-head`) without fetching or reading the local source, and records `task.parent_id`; a parent that is not an active task of this agent root (another root's task directory, a hand-copied one, or one that `end` has moved aside) is `VALIDATION_ERROR`, while the same parent reached through a symbolic link still works and is reported by its task directory; `child create` holds the parent's operation lock while it writes the child manifest, so with that lock held elsewhere, or the parent ended meanwhile, it is `BLOCKING_STATE` and the child directory is removed, and a parent's `end --execute` re-checks its children under that lock; a selected path, or anything inside it, that becomes a symbolic link or special file while it is copied, local repo files included, fails without being followed or read; a dirty or mid-operation parent checkout, including one with an untracked file that Git does not ignore, is `BLOCKING_STATE` with `details.repos`, reported only when the selection itself is valid; a parent that is itself a child, an unknown or non-worktree repo, a used slug, and every invalid path (an input outside `context/`, `context/manifest.yaml`, `context/runs/`, a `.git` segment, traversal, a symbolic link at any depth, a special or missing file, overlapping inputs, a tracked `--repo-local-file`, a repo that `--repo` does not select) are `VALIDATION_ERROR` with every problem listed and nothing created; only named paths are copied, without overwriting, and `context/inherited/files.json` holds paths, not contents; the dry-run is read-only; a failure before the task files exist removes the child, a later one keeps it with a marked note and `details.taskRoot`, and the parent never changes; `start` refuses a child slug and `add-repo` a child; `ls` adds `parentId`; `end` refuses a parent with an active child (`children` in the dry-run, `BLOCKING_STATE` with `details.children`) and checks a child's unpushed commits like any task's; `child return` copies only named `context/` paths into the active parent's `context/child-results/<child>/`, named after the child's task directory even when the child is passed through a symbolic link, needs `--replace` for an existing destination, reports a destination whose path runs through a file or symbolic link as a problem with nothing copied, and refuses a task that is not a child or whose parent has ended, and a child that is not an active task of this agent root; with the child's operation lock held elsewhere, for example by its `end`, it is `BLOCKING_STATE` and an earlier copy in the parent stays intact; Hook contexts carry `task.parent_id`, and a caller prompt on `workspace.create.before` makes `child create` exit 6 until confirmed, with `parent_id` in `details.context.task` and a token that differs from the same `start`; results and command logs conform to their schemas;
- commands that change a task write `context/runs/chora-<command>-<timestamp>/command-result.json` plus one `context/runs/index.jsonl` line conforming to its schema, read-only commands write nothing into the task, and `--log-dir` writes only `command-result.json`;
- open reports id/slug cross-namespace ambiguity for both numeric-only and hexadecimal IDs; manifest fixtures encode those identities as YAML strings rather than relying on random IDs to avoid scalar coercion;
- worktree provisioning uses the expected mirror common-dir, authoritative origin, task branch, base SHA, and hooks path;
- origin comparison under `url.<base>.insteadOf`: with a Git config rule that rewrites the recorded source (for example an `https://` source rewritten to another form), worktree provisioning, `child create`, a reused mirror's source check, resume health and `doctor` accept the origin, including a parent task created before the rule appeared; an origin on another host or path still fails with `CONFIG_ERROR` "Origin mismatch after worktree checkout" (a checkout provider reports its own origin mismatch), `GIT_CACHE_ERROR` "Mirror source does not match registry entry." or a doctor origin `repairable`, and error `expected`/`actual` keep the recorded and reported URLs;
- a `git worktree add -B` whose checkout fails (for example a required smudge filter fails) deletes the task branch it had just created and keeps one that existed before, so a failed `child create`, `start` or `add-repo` leaves no task branch for that repo, `end --dry-run` plans it `neverCreated`, `end --execute` tears the child down, and the same `child create` then succeeds with the parent checkout, branches and mirror unchanged;
- concurrent base fetches use task-scoped refs rather than shared `FETCH_HEAD`;
- unhealthy worktree resume quarantines and recreates the checkout without deleting preserved state;
- cache inspection/rebuild protects mirrors used by active worktrees;
- source mode handles clean and dirty source repos without automatic stash/discard/commit;
- checkout providers: a provider's own validation runs before any confirmation, Hook, task directory or manifest change, and a task or registry entry whose `checkout.type` has no loaded provider still parses with `status`, `ls` and `end` working, while every operation that needs the provider refuses (see [Plugins](plugins.md));
- local refresh is fast-forward-only and every refusal-to-touch case is a structured skip;
- status emits `materialization` and conforms to its schema;
- doctor classifies pass/drift/repairable/error, reports strict and operational health, repairs only generated surfaces/hooks/deterministic origins, reruns after execute, and is idempotent;
- Hook integration covers global/multi-repo ordering, repository-free tasks running only global Hooks, creation/add/destroy stages, committed Repo Hooks running without approval, the per-repo registry `hooks: false` switch (plan, start, add-repo, end, retry, scan/init preservation), no Hook/no installation, sync veto/warn/post failure, async durable status, timeout/process interruption, explicit retry/resolution, snapshot closure and removed `deps` command errors;
- end dry-run classification, including protected files found inside ignored directories that Git reports as one entry (`.git` and the fixed build/cache names, including a virtualenv's `site-packages`, skipped; protected directories listed whole; an unreadable directory blocks) and no second `archive` entry for a path inside a directory archived whole, unpushed-commit detection (only remote-tracking branches and the base commit count as kept, tags do not; source repos skipped), planning worktree and provider-checkout repos whose checkout was never created (directory missing, no directory that chora did not create under the task's `repos/`, `archive/` or `.cursor/`, and, for a worktree, a shared mirror that either does not exist or is readable with neither the task branch nor a worktree registered at that path) as `neverCreated` with empty lists and tearing the task down, also when the failed `start` wrote none of the generated `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/task-context.mdc` and workspace file, while such a directory (for example a checkout renamed or moved there), an unreadable mirror, a surviving task branch, a registered worktree or a worktree registration whose path cannot be resolved still blocks with `<git-status-failed>` and a never-created repo registered under a reserved plan key still blocks with `<reserved-plan-key>`, a task-root `.claude/` planned per entry under `__task-files__` (Claude Code's `.claude/scheduled_tasks.lock` regular file and an empty `.claude/` are `delete` and do not require `--archive-untracked`, a directory of that name is archived, every other entry is classified as `.claude/<name>` by the usual rule, an unlistable `.claude/` is archived whole, and executing with the lock beside other entries stages those entries into `task-files/.claude/` while the lock rides the sentinel and the final re-scan passes), archive and `--archive-unpushed` confirmation, bundles restorable with `git fetch` whose reported `refs` match `git bundle list-heads`, final state recheck including a changed unpushed set and restoring moved protected files when it aborts (a recreated path keeps its content and the moved copy is listed in `details.restoredAside`), putting back already-moved protected files when a move fails part-way, refusing an existing `archive/<task-id>/` or a leftover staging directory that holds protected files, putting moved files back and keeping the task live when a final rename fails, removing trees that contain read-only directories, verbatim non-ASCII plan paths, rename commit point, `archive/index.jsonl` append (reported as `null` on failure), worktree prune, branch deletion, and background/synchronous reclaim are correct;
- generated `AGENTS.md` (including Record Keeping), `CLAUDE.md`, Cursor rule, workspace, the new-task `current-task.md` and `validation.md` templates (no `plan.md`, no `TBD`), bundled skill, README, CLI contract, operations, architecture, context, and schema docs agree.
- personal prompt: `prompt show/set/clear` persist and remove workspace-level multi-line Markdown (including non-ASCII text) at `.chora/personal-prompt.md` in the resolved `--root` (not the per-OS user config directory), through exactly one of `--text`/`--file`/`--stdin`; zero/ambiguous sources (counted by option presence, so `--text x --file ''` is two sources), empty content, an empty or whitespace-only `--file` path, and a missing `--file` source are `VALIDATION_ERROR`, an unconfigured personal prompt file reads as absent, and an unreadable source or read/write/remove IO failure surfaces a path-naming `CONFIG_ERROR`; `start` snapshots the normalized content into manifest `task.personal_prompt` (`null` when unconfigured) and renders exactly one final `## User Instructions` section with an imperative lead-in and standard sections preserved; resume and `add-repo` keep the task's own snapshot regardless of later workspace-prompt changes, `doctor` reports hand edits as repairable drift and `--repair --execute` restores the section idempotently, clearing the workspace prompt leaves existing tasks unchanged while later new tasks render no section, and business repos' own `AGENTS.md` files are never modified; prompt, manifest, start, add-repo, status, doctor, and end schemas agree.
- the packed npm artifact contains `scripts/postinstall.mjs`; an isolated global install automatically installs exact bundled files for Codex, Cursor, and Claude Code, while project-local and explicit-skip installs leave user-global skill directories untouched; real `skills@1.4.4` false-success output and ordinary hook failures both make installation fail.

The removal gate must also assert that production source has no legacy provisioning, repair, alternates, seal, inventory, or migration module. Legitimate uses of the word `clone` in `git clone --mirror` and pnpm's package import method are not backend remnants.

## Remote open acceptance

Automated acceptance must independently cover:

- shared exact-active resolver compatibility: logical local paths/output unchanged,
  canonical locate roots, exact directory priority, merged id/slug ambiguity,
  missing/malformed manifests, symlink/escape/terminating refusal and final rechecks;
- launch config v1 compatibility and strict v2, explicit target/App pairing and
  local flag conflicts, missing executables/platform refusal, literal bounded
  driver options, placeholder validation and Unicode/quoting-safe argv;
- shared config-key/CLI ID validation rejects empty, whitespace-only, control,
  invalid Unicode and overlong target/App IDs before SSH, for argv and exec;
  full outgoing request validation precedes App effects, with request/result
  schema regression assertions for the same unsafe identifiers;
- fixed SSH locate argv, strict noninteractive/no-host-key-update behavior,
  timeout/output bounds, structured remote error and fixed old-version diagnostic,
  invalid/unknown protocol, identity/root mismatch and no ls/helper fallback;
  scheduling boundary: the locate argv carries `--no-auto-update`, every remote
  shell command (locate and version probe) exports `CHORA_AUTO_UPDATE=0` for
  old-CLI compatibility, and `shouldScheduleUpdate` independently rejects the
  locate command even with neither switch present; the read-only env suppresses
  scheduling for every command (a plain invocation without the flag or env still
  schedules, and serves as the regression sanity case) — so a read-only remote
  probe can never spawn a detached updater on the remote host; the boundary is
  proven through the real launcher in a complete transpiled installed layout
  with a sentinel update worker (marker file written only when the detached
  worker is actually spawned), not through argv-string assertions alone;
- agent-actionable error envelopes: invalid ssh_host issues carry a config Host
  block, unknown target/App errors carry configPath and configured id lists,
  missing executables carry sshFound/appFound, and locate failures carry
  details.diagnosis (remote-cli-error / locate-failed-version-readable /
  ssh-or-remote-executable-unavailable); a readable version after a failed
  locate (including exit 255 and 137) stays indeterminate and never asserts an
  old CLI, unavailable SSH carries ordered checks, interactiveConnect and the
  rerunnable remoteCommand; every self-check command reuses the real
  non-interactive SSH options (including RemoteCommand=none), and every
  copyable command line POSIX-quotes its complete outer argv — including the
  final argument already quoted for the remote shell — for a local POSIX shell
  (bash/zsh on macOS/Linux; Git Bash or WSL on Windows; the production
  transport passes argv directly); the PATH check
  rides that same transport, and key setup is advised only after an
  interactive run confirms an auth failure; raw SSH/remote stderr stays out of
  every envelope;
- argv dry-run versus actual process acceptance, with no argv verified claim;
  stdin driver request shape, exact binding/taskId/count, all five status/exit
  mappings, independent native-Terminal/reconnect evidence and dry-run violations;
- real accepted-unverified rejects empty/all-read/all-unrun steps, while verified
  read-only reuse works with exact App readback. Schema rejects the same bogus
  acceptance states;
- real subprocess stdout and stderr buffer overflow retains ENOBUFS distinctly
  from timeout/process failure; locate, version probe and App driver fail with a
  size-limit error before generic status handling, and locate never version-probes
  after overflow. Injected status-0 oversized output alone is insufficient proof;
- actual CLI processes with disposable fake SSH/App executables: real locate
  against a temporary task root containing spaces, Unicode and apostrophes;
  no config/task-tree changes, JSON success/error branches and schema
  validation. Copyable guidance command lines must additionally traverse a
  real local POSIX shell into a fake ssh that captures argv and simulates the
  remote shell on the final argument, covering spaces, apostrophes, Unicode,
  semicolons and command substitution: the captured argv must equal the
  production argv, the remote side must receive the exact locate argv with no
  extra command executed, and a regression must counter-demonstrate that the
  old raw-argv-join rendering really does execute an injected marker;
- checkout example YAML and protocol demo dry-run/real responses. Demonstrations
  must never imply real GUI queries or launches.

Keep the 100% coverage gate and existing worker policy. Mock/fake executables
prove protocol/core behavior only. They do not prove a real App's remote folder,
terminal inheritance, SSH reconnect or App reopen.

For authorized graphical-client acceptance, record exact App version/OS and
separate host + canonical cwd readbacks for first open, native tab and split,
manual `cd` followed by native new Terminal (fixed task root expected), SSH
reconnect and App reopen. Test two tasks to catch accidental reuse, plus
duplicate bindings, missing registrations and dry-run without focus/create.
Cursor is experimental argv; native CMUX requires its own driver/GUI validation,
not the unrelated local cmux TUI suite. iTerm2 may use Current Profile/Duplicate,
while default-profile Cmd-T is explicitly unsupported. A launcher that reuses a window or session the user registered beforehand must match the exact remote host/folder, never a child Git worktree. No global hotkey/profile
rewrites or implicit remote-helper installs. See [remote contract](remote-open.md).

## In-session IDE open acceptance

Automated acceptance for `open <task> --ide cursor` must independently cover:

- branch wiring: `--ide` is rejected together with `--target`, `--app`,
  `--agent`, `--terminal` and `--mode`; unsupported `--ide` values and
  non-Linux platforms fail with `VALIDATION_ERROR` and the documented
  `details.diagnosis`; the shared exact-active resolver is reused unchanged
  (logical and canonical roots, ambiguity and symlink refusal), and the local
  terminal branch still refuses SSH runtimes — the SSH refusal is not deleted
  or weakened, it simply does not apply to the IDE branch;
- workspace targeting: the opened path is the canonical realpath of the full
  multi-repo `.code-workspace` after a regular-file lstat, including task
  roots reached through a `/home` alias and paths containing spaces and
  Unicode; a single repository folder, a non-regular workspace path and a
  missing workspace file fail with `workspace-file-missing` and the repair
  hint rather than opening a substitute;
- deterministic server discovery over a fake `/proc`: same-uid filtering,
  non-numeric/vanished entries skipped, `out/server-main.js --start-server`
  path matching, realpath through install-dir aliases, `product.json`
  validation (readable JSON object whose commit/version validate) with failed
  installs surfaced in `channel.invalidInstalls` (and error details) but never
  picked; valid JSON `null`, arrays and scalar metadata must be rejected as
  invalid installs without a TypeError and must not abort the scan — with a
  healthy candidate alongside them the healthy install is still pinned and
  the bad dirs are still listed; other-user, non-running and stale installs
  are never candidates;
- IPC socket checks: missing hook (`no-ipc-hook`), non-socket/stale hook,
  wrong-owner socket, and pinning semantics — `TERM_PROGRAM_VERSION` matches
  exactly one running server (`session-version-not-running` otherwise), no
  version env with one server succeeds, with multiple servers is
  `multiple-running-servers`, and no server is `no-running-server`;
- bundled CLI verification: missing/non-file/non-executable
  `bin/remote-cli/cursor`, missing bundled `node`, missing
  `out/server-cli.js`, and a shim without the `editor` verb each produce
  their exact reason; injected runners must prove no probe is executed for
  those paths and `channel.versionProbe` reads
  `{ran:false,status:null,outputTail:""}`;
- version probe execution and identity: the real `--version` stdout is three
  nonempty lines (`<version>`, `<40-hex-commit>`, `<arch>`); a normal three
  line answer matching the install's version and commit passes, while a probe
  that exits non-zero, prints nothing, returns no status (timeout), or prints
  the terminal-only guard yields `version-probe-failed`, and an exit-0 probe
  with unrecognized stdout, a mismatched version, or a mismatched commit
  yields `cli-identity-mismatch` (injected runners, no network); identity is
  parsed from raw stdout and the guard is checked on raw combined output, so
  long-output fixtures prove a >2000-char stderr neither evicts a correct
  identity (still available) nor masks a wrong stdout identity (still
  `cli-identity-mismatch`) or a stdout guard (still
  `version-probe-failed`); on a real run both failure classes reject before
  any `editor` open, and the actual status and bounded output tail survive
  end to end in `channel.versionProbe` (dry-run) and error
  `details.versionProbe`;
- dry-run versus real run: dry-run returns `status: planned` with full channel
  diagnosis and planned invocation even when the channel is unavailable or
  ambiguous and spawns nothing; a real run with a non-available channel fails
  before spawning; an available-channel real run invokes
  `bin/remote-cli/cursor editor --new-window <canonical-workspace>` with the
  session env inherited (IPC hook and authority preserved) and argv elements
  unquoted/unjoined;
- open-result classification despite unreliable exit codes: the terminal-only
  guard and the `Message {` silent no-op map to `ipc-binding-lost`, "Unable to
  connect to VS Code server" maps to `ipc-connect-failed`, "Error when
  invoking the open command" maps to `ide-rejected-open`, and an unrecognized
  non-zero/empty result maps to `ide-open-unconfirmed` — including an exit-0
  no-op, so exit code alone never decides success; success is
  `accepted-unverified` with `opened: false` and every result validates
  against the new `ide` branch of `open-result.schema.json`, while local and
  remote fixtures still validate against their branches;
- generated surfaces and guidance: the workspace `AGENTS.md` Tooling section
  directs in-session agents to `chora open <taskDir> --ide cursor
  --json` instead of a PATH `cursor` over a logical path, while the local
  graphical-client `cursor --new-window` guidance is retained; the bundled
  Skill, CLI contract and README describe the same three-branch decision.

Keep the 100% coverage gate. Fake `/proc` trees, fake sockets and injected
runners prove the discovery and protocol logic only. They do not prove that a
real connected Cursor desktop window opens the workspace: real-GUI acceptance
requires a user's Cursor Remote-SSH session (exact Cursor app and
cursor-server/commit recorded), confirmation that the full multi-repo
`.code-workspace` opens in a new window on the desktop, plus reconnect,
hook-lost and ambiguous-multi-instance manual checks. Until that manual
readback exists the feature remains accepted-unverified; the CLI must never
report `opened: true`.

## Black-box worktree checks

For release validation, create two tasks for the same repo and verify:

- distinct task roots, branches, indexes, and working trees;
- shared expected mirror common-dir;
- independent dirty state;
- authoritative origin and correct upstream;
- one task can end without damaging the other;
- resume repairs only the selected unhealthy task;
- cache rebuild remains blocked while either task is active.

## Black-box worktree pool checks

With the built CLI and a disposable agent root, register a repo with a few hundred files, run `cache fetch`, `pool set <repo> --depth 2 --max-size 1g --no-fill` and `pool fill <repo>`, and verify:

- `pool status` shows two ready entries at the followed base, `fill.running` false and the bytes used;
- after a new commit on the source, `pool fill` advances both entries (same ids) when it touches enough paths, and replaces them when the commit is beyond `max_drift_percent`;
- `start <slug> --repo <repo>` returns `worktreePool[0].outcome: "claimed"` with `changedPaths`, `doctor` passes, and `git -C <task>/repos/<repo> status --ignored` is empty; `pool status` shows one entry left, and a worker started by the start refills it (`CHORA_POOL_AUTOFILL=0` prevents that);
- two `start` commands at the same time never report the same `entry`;
- an edit inside a pool entry makes the next start report `entry-corrupt` and still produce a clean checkout;
- `end` of the task leaves `git --git-dir <mirror> worktree list` with the mirror and the pool entries only;
- a `start` killed with SIGKILL while its claim moves the entry (for example through a `git` wrapper on `PATH` that kills its parent when it is asked for `worktree unlock`) leaves the checkout locked with a reason `chora pool <repo>/<id> pid <pid> at <ms>`; `pool prune` lists a `stale-lock` for it, `pool prune --execute` or `pool fill` unlocks it and keeps the checkout, a second `start <slug>` resumes the task (the unfinished checkout goes to `quarantine/`), and `end` leaves no locked or stale entry in `git --git-dir <mirror> worktree list`;
- `pool set <repo> --depth 0` followed by `pool prune <repo> --execute` leaves `cache/pool/<repo>/` without entries.

## Black-box child task checks

With the built CLI and a disposable agent root (not a root that an older installed CLI also reads), create a parent task with two repos, commit work in both, create two child tasks with different repo selections, and verify:

- each child's task branches start at the parent's commits, differ from each other and from the parent's, and share the parent's mirror;
- a parent commit made after the first child exists never reaches it, while a child created afterwards starts from it;
- each child got only its named inputs and local repo files, and `files.json` holds no file contents;
- `child return` from both children lands in separate `context/child-results/<child>/` directories and changes nothing else in the parent apart from its command logs under `context/runs/`;
- the parent's `end` is refused until both children have ended, and a child whose branch was merged into the parent only locally still needs a push or `--archive-unpushed`;
- with a disposable config home holding a global caller prompt and a script Hook, `child create` exits 6 without `--confirm` and creates nothing, runs both create events after confirmation with `task.parent_id` in each Hook context, and a blocking before Hook leaves no child directory and notifies `workspace.operation.failed`.

New Hook acceptance uses the built CLI and a disposable root/config home with committed fixture repos, records the exact commit/build, and proves creation → increment → async wait → destruction → post-destroy status. No registry publication or installed global Hook is required or authorized for development-line validation. A package release uses the repository's exact-artifact release checks.

## Black-box remove-repo and restore-repo checks

Run in an isolated root with at least two registered repos and a worktree task. The checks that name a standalone clone need a checkout provider plugin that supplies a `restore` block and a task with a repository of its type (see [Plugins](plugins.md#removing-and-restoring-a-providers-repositories)); the core's test suite uses the fake provider of `@reunion-labs/chora/testing` for them. Validate each result against `remove-repo-result.schema.json` / `restore-repo-result.schema.json` and each `restore-point.json` against `restore-point.schema.json`.

- Clean removal: `remove-repo --dry-run` changes nothing (no restore point, no log, no lock) and shows `hasBlock: false`; the real run deletes the checkout, drops the repo from `manifest.yaml`, `AGENTS.md`, `CLAUDE.md`, the Cursor rule and the `.code-workspace`, removes the empty `repos/...` parents, leaves the worktree task branch in the shared mirror, and writes a `removed` restore point. `git worktree list` of the mirror no longer lists the path. Re-running is a no-op (`alreadyRemovedRepos`), and a repo name that was never in the task is `VALIDATION_ERROR`.
- Dirty states: a tracked edit, a staged edit, an untracked file, a protected ignored file, an unpushed commit and (standalone clone) a stash entry each make the default run `BLOCKING_STATE` with the reason in `details.plan` and nothing removed; build/cache artifacts alone do not block and appear in `discarded`. A batch with one blocked repo removes none.
- `--force`: the same states are removed; the restore point holds `repo.bundle` for unpushed commits and `snapshot/` (`index.patch`, `worktree.patch`, `files/`). A merge, rebase, cherry-pick, revert or bisect in progress, unmerged index entries (`unmerged-entries`), an initialized submodule (`submodules-initialized`, hint: push the submodule work, then `git submodule deinit --all`), a directory that is not a Git checkout and an unreadable ignored directory still return `BLOCKING_STATE` with `--force` (the dry run marks them `forceable: false`). Snapshot patches are unaffected by the user's Git config (set `diff.noprefix`, `color.ui=always`, `diff.relative` and a textconv driver) and a snapshot that cannot be applied fails the command with nothing removed. `plan[repo].bundleCommits` is an integer in dry run and execution (standalone clone: `rev-list` count; worktree: unpushed count; the old `bundle.commits` for a finished interrupted removal, 0 without a bundle). A standalone-clone point with `--force` carries stash entries (restored with `git stash store`), the sparse-checkout content, and a bundle with pushed commits too, so it restores after the remote branch is deleted; a worktree bundle holds unpushed commits only.
- Restore: `restore-repo` rebuilds the checkout with the same HEAD, branch (the task branch, another branch, or detached), staged and unstaged changes, untracked and ignored files and unpushed commits; `verification` matches the restore point; the manifest entry is the recorded one; `restorePoints[repo].state` is `restored`, a second run is a no-op (`alreadyRestoredRepos`), and `add-repo` of a removed repo reports `restorePointHints` without restoring anything. Remove with `--force`, delete the task branch from the mirror (worktree) and restore from the bundle; restore a standalone clone whose unpushed commits come only from the bundle, after the remote branch is deleted.
- Restore refusals: a repo with no restore point is `VALIDATION_ERROR`; a repo re-added by `add-repo` is `BLOCKING_STATE` until it is removed again, after which `restore-repo --restore-point <old id>` brings back the old point (the checkout, HEAD and kept changes of the first removal, not the new checkout); `--restore-point` with two `--repo` or none is `CONFIG_ERROR`, a malformed or unknown id is `VALIDATION_ERROR`, and the `restorePointHints` and the error hint name that command; an existing path at the recorded location is `BLOCKING_STATE` and is not deleted; a worktree task branch that moved is `BLOCKING_STATE`. A failed restore (for example a recorded commit that is in neither the bundle nor the remote of a fresh clone, `GIT_CACHE_ERROR` with `details.missing`) deletes only what it created and leaves the point `removed`.
- Last repo: removing the only repo gives `repos: {}`, no `repos/` directory, and manifest, `AGENTS.md`, `CLAUDE.md`, Cursor rule, `.code-workspace`, `status` and `doctor` equal to a fresh `start` with no selection, apart from task id, slug and timestamps. The default Constraints line of `current-task.md` switches to the no-repository wording, a user-edited line is left alone, and `restore-repo` or `add-repo` switches it back.
- Start without selection: `start <slug>` and `start <slug> --no-repos` produce the same dry run, result, manifest and files; `--base-ref`, `--repo-backend`, `--deps off` and `--no-refresh-local` alone are `VALIDATION_ERROR`; an empty `--business-all` expansion is `CONFIG_ERROR`.
- Interruption: kill `remove-repo` after the restore point is `prepared` and after `removing` with the checkout still in place (re-run inspects again and makes a new point, marking the old one `discarded` if it was `prepared` and `removed` if it was `removing`, and the `removing` one is still restorable with `--restore-point`; a checkout that gained dirty files since is blocked again unless `--force`), after `removing` with the checkout already renamed away, and between manifest rewrite and `removed` (re-run finishes); a `restoring` point makes `remove-repo` `BLOCKING_STATE` for any repo; a killed run's dead-owner workspace lock is recovered by the re-run without `hooks unlock`; kill `restore-repo` after `restoring` with and without a leftover checkout (matching: re-run finishes it; differing: `BLOCKING_STATE` naming the delete command, `git worktree remove` for a worktree and `rm -rf` for a standalone clone). A failing second repo in a batch keeps the first one done and reports `removedRepos` / `failedRepo` / `pendingRepos`.
- Guards: a child task, an archived copy, a `dangerously-cursor-source` repo and a live repo-cwd Hook run are refused; a repo whose checkout type comes from a plugin without a `restore` block is `VALIDATION_ERROR` (message ``Repository <name> uses the <type> checkout type, which remove-repo and restore-repo do not support.``, hint `Only <list> checkouts can be removed and restored.` with `worktree` and the label, else the type, of every loaded provider that has `restore`; the `dangerously-cursor-source` refusal has the same hint) from `remove-repo`, from `restore-repo` and from `restore-repo --dry-run` before anything changes, and one whose type no loaded plugin provides is `CONFIG_ERROR`; for a provider with `restore`, a real `restore-repo` calls its `preflight` with the command `restore-repo` before it changes anything (a failing preflight changes nothing) and `--dry-run` does not, and the dry run of a non-resumed restore of a standalone clone that had a checkout starts with the provider's `cloneStep` sentence; a concurrent `start`, `add-repo`, `end` or second `remove-repo` for the task returns the lock `BLOCKING_STATE`; no lifecycle Hook runs for either command; `end` after a removal archives `context/restore-points/` with the task and leaves the removed worktree repo's task branch in the mirror.

## Hook regression matrix

Monorepo regression covers a root-only Repo Hook configuration and explicit-project-only selection through a checkout provider; a root config ignored even when physically present; selected "." identity; unselected invalid project entries; zero project configs skipping selector parsing; selected path/name failures; a missing repository config producing an empty selection, global clone-failure notification and a valid end dry-run plan; invalid JSON/symlink/permission errors still failing; empty configs; independent digest/cwd/snapshot/caller/retry; one repository switch turning off root and child configs; async dispatch without ancestor waits, including nested selections. Validate actual schemas.
Interrupt zero-Hook start/add-repo/end and rerun; verify dead-PID operation lock
recovery with evidence, zero event/orphan-run abandonment, and any run/live owner
blocking. Interrupt end after teardown lock acquisition; with no unfinished runs,
rerun succeeds and records recovery evidence. Check terminal runs (including
`handed-off`) permit lock
recovery, while prepared/queued/running/unknown runs in any cwd
(including snapshots), live owners and ordinary workspace/run acquisition block.
Check owner replacement, run insertion between recovery checks, and evidence
write failure cannot remove a newer or unsafe lock. Drive the teardown recovery
through `end --execute` itself: a planted dead-owner runId=null lock is recovered
with evidence, while an unfinished run keeps the lock and fails end.

Hook record pruning: dry-run changes nothing; execute removes only whole ended
tasks older than the cutoff (records, snapshots, logs, claims, retry
reservations, events, operations and their active pointer). Existing or
uncheckable task directories, unknown runs, unfinished operations, fresh records
and a busy operation lock are skipped with their reasons, while never-started
`prepared` runs and finished `handed-off` runs do not block pruning. When a task
is due for removal, a symlinked Hook state directory fails execute before any
record is removed, whichever task comes first; a hard-linked retry reservation
counts once in its task's `bytes`. Workspace locks and
lock-resolution evidence survive. Invalid `--older-than` values fail validation,
and results match `hooks-prune-result.schema.json`.

Resume and add-repo re-provisioning of a missing full worktree checkout keeps a
task branch with commits outside the resolved base (no reset; the recorded
baseline, or its fork point when none was saved) and resets a branch already
contained in that base.

Use `src/hooks.test.ts`, `src/hooks-config.test.ts`, CLI/schema tests and fault-injection tests. Validate real run/context/start/add/end JSON with the checked-in schemas. Include resources unavailable after destruction, a symlinked interpreter/state path, ignored SIGTERM and inherited grandchildren, duplicate retries, vanished supervisors, and logical destroy success with maintenance plus post-Hook errors. Keep the existing 1–2 workers, 30-second default and 100% coverage thresholds. Run all standard validation commands before handoff.

- Hook teardown race: pause a global destroy-before fixture, concurrently retry a failed repo-cwd attempt, and verify no process starts before reclamation. Outside the end-specific dead-owner/no-unfinished-run exception, recover stale workspace locks only by exact ID after the owner stops. Reject executable text without shebang or explicit interpreter.

- Retry reservation crash: SIGKILL a separate CLI process immediately after durable reservation, verify same-key readback never dispatches the prepared child, require inspection/resolve plus acknowledged child retry, retain exact snapshot/event lineage, and refuse loser/orphan forks.
- End lock release failure: validate the actual normal-success plus `maintenanceError` result with strict Ajv, including both lock-only and combined reclamation/lock failures.

- Malformed Repo Hook JSON in inspect and malformed global Hook JSON in start pre-validation return CONFIG_ERROR/exit 3 with the exact configPath; invalid global config creates no task or dispatch.

## Automatic CLI/Skill update acceptance

Review regressions must cover one-time `--prefix` installation followed by check/apply/recover without ambient prefix; a real `npm install -g` of the same or a newer version over an existing managed installation re-registering its own Skill links, and `skill install` or `skill update` doing the same after a CLI-only reinstall, while links into another root stay refused and content edited through an own link makes the reinstall fail, with npm restoring the previous installation and the edit; canonical-equivalent bundled paths; custom success, selective agents, automatic update, backup-preserving restore, no redundant `.chora-backup-*` entries after a fresh postinstall, an `npm install -g` reinstall or upgrade, or a bundled install/update over managed links, including own links left by a CLI-only reinstall (other backups and rollback-failure backups kept), failed installer/receipt writes and rollback; missing/malformed selected package.json through real bootstrap status/config/recover; and terminal JSON lock state matching disk while concurrent busy stays locked.

Use `src/update-integration.test.ts` for real npm registry installation/update in temporary HOME, CLAUDE_CONFIG_DIR, prefix, npm config/cache, and a loopback registry. Inherited uppercase `NPM_CONFIG_CACHE` must not override the fixture cache: inject an unusable external cache path and prove pack, bootstrap, and update still use temporary caches without changing the external sentinel. No published package, real user's Skill directory or active workspace is a test target.

- Every normal call schedules independently; concurrent workers merge under one installation lock; successful checks have no daily TTL. Foreground stdout/JSON/exit remains original and can exit before installation finishes.
- Keep an old CLI process alive across activation, then read a late module/resource from its old generation. A second call during staging stays old; a new process after verified activation loads the new CLI and exact matching managed Skills.
- Verify npm lifecycle source/integrity receipts and actual global bin paths; global npm need not write a hidden lock. Reject source/link/npx/project/other-installer copies and changed registry/prefix/Node identities.
- Check base-only, persistent CLI-only, selective supported agents, untouched third-party Skills, custom/extra/missing files, and source-link conflicts. Global bundled Skill operations share the update lock.
- Verify recovery-lock crash/dead-owner takeover, old versus recent ownerless directories, live/unprobeable owner protection, competing recoverers, replacement-owner preservation, and cleanup failures without leaking an acquired primary lock. Check the bounded runner with omitted/nonpositive timeout and with a real positive deadline. A valid explicit local Skill source remains installable when the default bundled directory is absent.
- Inject registry, permission, install, timeout, stale/missing content, executable mismatch, changed active pointer, failed receipt writes, and interrupted commit/rollback. Preserve old generations and custom files; use stored hashes when recovering and never bless changed candidate data.
- Validate status/check/apply/recover/config JSON against `docs/json-schemas/update-result.schema.json`, including unsupported/busy/failed states and effective enable state. Dry-run/read-only must create no network, lock, installation, or config side effects.

The npm bootstrap version, effective CLI version/path, installer exit, and final Skill readback are separate evidence. These tests do not prove a package was published, installed on the real host, merged, or deployed to a browser environment.

## Prompt Hook regression matrix

Use isolated roots/config homes and a local fixture runner implementing the actual request/receipt files. Cover the printed execution order: `hookOrder` in start/add-repo/end dry-runs and confirmation errors, `stage` in `hooks plan`, dispatch in that order, and `CONFIG_ERROR` for a caller prompt listed out of order, including after a `--hook-executor` override. Cover sync caller before create/destroy: exit 6 with no lock, operation or Hook record created, nothing run (only `end`'s ordinary command log is written) and no failure Hooks; the rerun with `--confirm`; stale tokens after config, digest, repository Hook switch, executor or selection changes; and a change between the command's check and the operation's own check. Cover `handed-off` runs and ordered `callerFollowUps` after create/add/destroy success and in failure details; destroy-after completion after source deletion; default/explicit executor selection and rejected async caller; sync/async runner results, malformed/missing receipts, process exit and timeout; retry of a failed Repo runner prompt with its frozen runner; and frozen prompt/runner/resource definitions.

Inject concurrent starts/adds with stale pre-lock snapshots, vanished operation owners, abandonment of interrupted operations only, and lock release failure after a handoff. Assert no implicit log recreates a missing task. Validate actual CLI result/error/run/event/request/receipt/operation JSON against strict schemas, then run built CLI processes with real exit/restart boundaries. Preserve 1–2 Vitest workers, 30-second default and all four 100% source coverage thresholds.
