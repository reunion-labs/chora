# Operations

## Inspect before mutation

```bash
chora ls --json
chora status <task> --json
chora doctor <task> --json
chora hooks status --task-id <manifest-task-id> --json
```

`doctor` reports strict consistency separately from operability. `drift` and `repairable` make `ok=false` and `health=degraded`; structural `error` makes `operational=false` and `health=unhealthy`. Inspect the state counts and each check's category before deciding whether work may continue.

Preview and execute only whitelisted repairs:

```bash
chora doctor <task> --repair --dry-run --json
chora doctor <task> --repair --execute --json
```

Repair may regenerate AGENTS/CLAUDE/Cursor/workspace files and restore worktree hooks or a deterministic task-local origin. It never changes a branch, base ref, business file, manifest, source checkout, or Git intermediate state. Execute reruns doctor; repeat execution is idempotent.

## Start and resume

```bash
chora start <slug> --repo <repo> --json
```

The command resolves sources, derives a safe task-local path for each new repo, rejects invalid repo/branch identities plus exact/prefix/case-insensitive path collisions, and creates and verifies parent directories one segment at a time before local/source/mirror Git mutation and manifest persistence. Provisioning performs best-effort path rechecks before mirror and checkout work. These checks reject existing and creation-time symbolic links; they are not an OS sandbox against a same-user process replacing directories after the final check. It then refreshes eligible clean local worktrees, records the manifest, renders task surfaces and the seeded `context/current-task.md`, provisions the selected materialization, renders the surfaces again, runs doctor, and emits workspace.create.after for new creation. Resume does not replay creation Hooks. If a new worktree or provider-checkout task fails after that first render, its directory stays with a marked failure note in `current-task.md`; fix the cause and re-run the same `start` to resume. A failed new source-backed task is removed. A safe network remote preserves its path below `repos/`; local filesystem forms, raw empty/dot URL paths, Windows reserved or trailing-dot segments, and other unsafe/unparseable remotes use the registered name when it is a safe path segment. Only a valid repo identity that is unsafe as a cross-platform directory segment receives a deterministic sanitized-and-hashed fallback. Resume uses the path already recorded in the manifest, but refuses case-folded aliases before repo access.

Starting the same slug resumes the active task only when its repo set, checkout plan, backend, business membership, source identity, base refs, and task branches match. Use a new slug for a different topology.

Worktree checkouts of `start`, `add-repo` and `child create` use Git parallel checkout (`checkout.workers`), `min(8, CPU cores)` workers by default; Git writes the files from several processes once at least 100 files are checked out. If a slow disk or an antivirus tool misbehaves under parallel writes, or a checkout needs to be serial for diagnosis, run `chora config set checkout-workers 1 --json`; `config set checkout-workers auto` restores the default and `config show --json` lists a configured value as `data.config.workspace.checkout_workers`. The value applies to the next command that creates a worktree and never rewrites existing checkouts. Provider checkouts and `dangerously-cursor-source` checkouts are not Git worktrees created by the core and are unaffected. See [Parallel checkout](cli-contract.md#parallel-checkout).

Recovery: a hand-edited `checkout_workers` outside 1–64 makes every command that reads the root config fail with `CONFIG_ERROR` (`config show`, `config set` for either key, `init` without `--repo-backend`, `start`, `add-repo`, `child create`), and that includes `config set checkout-workers auto`, which reads the file first. Fix or delete the `checkout_workers` line in `<agent-root>/.chora/config.yaml`, or run `init --repo-backend <backend>`, which replaces a config that cannot be read.

A selection with a checkout type supplied by a plugin needs that plugin loaded (see [Plugins](plugins.md#checkout-providers)). If a repo's checkout type has no loaded provider, `start` (new or resume) and `add-repo` fail with `CONFIG_ERROR` before they create the task, change its manifest, or run any Hook, while `status`, `ls` and `end` keep working. A provider may also run its own preflight (for example a required executable on `PATH`) at the same point, before any persistence; fix the reported cause and rerun the same command.

A new task also snapshots the workspace personal prompt: `chora prompt show|set|clear` manages `personal-prompt.md` under the agent root's `.chora/` config directory (honoring `--root`/`CHORA_ROOT`), and `start` stores its normalized content in `task.personal_prompt` (`null` when unconfigured) before the first surface render. Resume keeps the existing snapshot, so changing or clearing the workspace prompt affects only later tasks; there is no batch rewrite of old workspaces. The `## User Instructions` section is a generated surface — hand edits to it are reported as drift and overwritten by `doctor --repair`, exactly like the rest of `AGENTS.md`. An unreadable prompt file fails `start` with a `CONFIG_ERROR` naming the path; fix the permissions or remove the file rather than editing the manifest.

Worktree recovery is automatic and conservative: an unhealthy task worktree is moved into `quarantine/` before a replacement is created from the mirror and authoritative origin. Quarantined content is never deleted automatically. A replacement keeps an existing task branch that still has commits outside the resolved base instead of resetting it.

For `dangerously-cursor-source`, a dirty source remains on its current branch. The result reports `sourceBranchStatus.status: skipped` and `reason: dirty-source-repo`; do not auto-stash, discard, or commit it.

`start <slug>` without any repository selection (or with the `--no-repos` alias) runs the same lifecycle with no repositories: the manifest records `repos: {}`, no `repos/` directory, mirror, or registry refresh is created, and only global Hooks run. `--base-ref`, `--repo-backend`, `--deps` and `--no-refresh-local` are rejected without a selection, and a selection that expands to no repository remains `CONFIG_ERROR`. Resume a repository-free task with the same `start <slug>`. Such a task can be initialized even in an agent root with no registered repositories.

## Add repositories

```bash
chora add-repo <task> --repo <repo> --json
```

The command constructs and validates every selected new manifest entry in memory before creating parent directories, refreshing local sources, or persisting anything. It then provisions selected new repos only, preserves `context/current-task.md`, regenerates task surfaces, runs doctor, and emits workspace.repos.added for the new-repo delta. Do not edit manifest entries by hand. Adding the first repo to a `--no-repos` task follows the same path and keeps the task identity, `context/`, and task-root drafts; unselected registered repos are neither refreshed nor mirrored. A child task refuses `add-repo` with `VALIDATION_ERROR`; create another child task from the parent instead.

## Remove and restore repositories

```bash
chora remove-repo <task> --repo <repo> --dry-run --json
chora remove-repo <task> --repo <repo> [--force] --json
chora restore-repo <task> --repo <repo> --json
```

Worktree checkouts and the repositories of a checkout provider that supplies a `restore` block (standalone clones, see [Plugins](plugins.md#removing-and-restoring-a-providers-repositories)) can be removed and restored; a provider without it is refused before anything changes. A standalone clone can be a partial clone: building its restore point bundle may download the objects of the bundled commits, taking time and space that grow with `bundleCommits` in the plan, and a failed download or no network stops the command before anything is deleted. A clone also keeps every local branch and its stash entries in the restore point (stashes need `--force`). Always dry-run first and read `bundleCommits`: `plan[repo].blockers` lists what would stop the removal. Without `--force` uncommitted, untracked, protected ignored and unpushed work blocks; `--force` keeps it in the restore point (`context/restore-points/<repo>/<id>/`, with a Git bundle for commits and a `snapshot/` for files). A Git operation in progress is never forced through: finish or abort it in the checkout. The task branch of a worktree repo is never deleted and `end` does not delete it either for a repo already removed, so it stays in the shared mirror. Delete it by hand only when you no longer need the restore point and every commit on the branch is either pushed or inside that restore point's `repo.bundle`; deleting it earlier can lose unpushed commits. Check first:

```bash
git --git-dir <mirror> log <branch> --not --remotes --oneline                 # must print nothing, or only commits listed by the next command
git bundle list-heads <task>/context/restore-points/<repo>/<id>/repo.bundle   # the bundle's refs; git bundle verify <file> must succeed
git --git-dir <mirror> worktree list --porcelain                              # must not show branch refs/heads/<branch>
git --git-dir <mirror> branch -D <branch>
```

`--force` snapshots are written with `git diff --no-relative`, which needs Git 2.28 or later on the machine that runs `remove-repo`. Removing a worktree checkout unlocks it, renames it to `archive/.removing-<repo>-<id>` inside the task and runs `git worktree prune` on the mirror; the renamed directory is reclaimed in the background (a standalone clone is renamed and reclaimed the same way). If a repo was removed, added again with `add-repo` and you want the first checkout back: `remove-repo --repo <repo>` for the new checkout (its restore point is newer), then `restore-repo --repo <repo> --restore-point <old id>`; the ids are the directory names under `context/restore-points/<repo>/`, and the `add-repo` `restorePointHints` name the old one. Restore points are archived with the task and never expire.

Recovery: both commands are resumable. If one is interrupted or fails part-way, fix the cause and re-run the same command; it continues from the restore point, and a failed batch error names `removedRepos`, `failedRepo` and `pendingRepos`. A killed `remove-repo` whose checkout is still in place deleted nothing: re-run it, and it inspects the repo again and makes a new restore point (blockers and `--force` apply as usual); the old point is marked `discarded` if it was `prepared` and `removed` if it was `removing`, so a `removing` point with the only copy of a snapshot stays usable with `restore-repo --restore-point <old id>`; one whose checkout is already gone is finished. A repo that cannot be removed because of an initialized submodule (`submodules-initialized`) needs its submodules' work pushed and `git submodule deinit --all` run in the checkout first. A killed command can leave the per-task workspace lock behind; as with `end`, a lock whose owner is dead is recovered automatically when no Hook run is unfinished, so re-run the same command; no `hooks unlock` is needed. `BLOCKING_STATE` "The checkout does not match its restore point." means a leftover checkout from an interrupted `restore-repo` is in the way; the hint holds the exact command that deletes it. A `restore-repo` that fails (for example a fresh clone of a standalone-clone repo cannot find the recorded commits, `GIT_CACHE_ERROR` with `details.missing`) removes only what it created; the bundle in the restore point is untouched for manual recovery with `git bundle unbundle`. Both commands take the per-task operation lock, so `BLOCKING_STATE` for a lock means another `start`, `add-repo`, `end` or removal is running.

## Child tasks

```bash
chora child create <parent> <slug> --repo <repo> --input context/notes/<file>.md --dry-run --json
chora child create <parent> <slug> --repo <repo> --input context/notes/<file>.md --json
chora child return <child> --path result.md --json
```

Commit the work in the selected parent checkouts first. A parent checkout with uncommitted changes, untracked files that Git does not ignore, or an unfinished merge, rebase, cherry-pick, revert or bisect fails with `BLOCKING_STATE` and lists them in `details.repos`; nothing is created. Every invalid selection (an `--input` outside the parent's `context/` or inside `context/runs/`, a missing path, a path that leaves its directory or goes through a symbolic link, overlapping inputs, or a tracked `--repo-local-file`) fails with `VALIDATION_ERROR`, and `details.problems` lists all of them at once; these are reported before a dirty checkout. Read the dry-run before executing: it shows each repo's `baseSha` and new `taskBranch` and the paths that will be copied. Name everything the child needs; nothing else of the parent is copied.

Like `start`, `child create` first reads the root config (`<agent-root>/.chora/config.yaml`), `--dry-run` included, for the checkout worker count of the child's worktrees (see [Parallel checkout](cli-contract.md#parallel-checkout)). A root config that fails validation returns `CONFIG_ERROR` before the parent is resolved, any Hook runs or anything is created; earlier versions did not read it here.

The parent must be an active task of the same agent root. If another command holds the parent's operation lock while the child is recorded, for example the parent's own `end`, or the parent has ended meanwhile, `child create` fails with `BLOCKING_STATE` after its before Hooks have run and removes the child directory: run it again when the parent is free; an ended parent can no longer get children. Copying is not atomic, so leave the selected materials unchanged until `child create` returns.

A child task cannot be resumed. If `child create` fails after the child's task files exist, its directory stays with a marked failure note in `current-task.md`, and `start` refuses its slug: run `end <child> --dry-run --json`, end it, then run the same `child create` again. This works whichever repo step failed: a checkout that was created but failed its origin check is ended like any clean checkout, and one whose `git worktree add` failed leaves no task branch, so the plan marks it `neverCreated` (see [End](#end)). A failure never changes the parent task.

The child and its parent never synchronize. To use newer parent commits, create a new child task; to bring child code into the parent, merge or cherry-pick its task branch into the parent branch after review. Hand back notes and evidence with `child return`, which copies into the parent's `context/child-results/<child>/` and needs `--replace` for paths it already copied. It holds the child's operation lock while it checks and copies, so it fails with `BLOCKING_STATE`, touching nothing, while the child's `end` or another operation on the child runs: rerun it afterwards, before ending the child. End the children before the parent: a parent's end dry-run lists its active children in `children`, and `--execute` refuses with `BLOCKING_STATE` until they have ended. A child's unpushed commits are checked like any task's, so push its task branch, or end it with `--archive-unpushed`, even after merging it into the parent locally. Local repo files copied into it that match a protected pattern, such as `.env.local`, are protected at `end` as in any task: end it with `--archive-untracked` or remove them first. Other copied ignored files are deleted with the task.

## Lifecycle Hooks and dependencies

Dependency installation is an explicit Repo Hook. Chora does not infer a package manager or automatically install anything. Commit `<repo>/.chora/hooks.json` for `workspace.create.after` and `workspace.repos.added`; global workspace Hooks live in user-config `hooks.json` with no root/workspace override or filter. A Hook runs only when its config sets `enabled: true`; Repo Hooks are maintained by the repository's owners and need no separate approval. To skip every Hook of a repository, set `hooks: false` on its entry in `repos.yaml` (or `repo add <name> ... --no-hooks`); start, add-repo, end and retry read it each time, so it also covers existing workspaces. The bundled Skill ships install examples and pitfalls in `references/hook-examples/`. See [Lifecycle Hook contract](lifecycle-hooks.md) for events, ordering, snapshot closure and failure semantics.

A repository-free task runs only global Hooks; once `add-repo` adds its first repository, that repository's `workspace.repos.added` Repo Hooks run as for any task.

```bash
chora hooks inspect /path/to/source-repo --json
chora hooks plan <task> --event workspace.create.after --json
chora hooks status --task-id <manifest-task-id> --json
chora hooks wait <run-id> --timeout 1800 --json
chora hooks retry <run-id> --key reviewed-retry --json
```

Runs, snapshots and logs persist at `<agent-root>/hook-runs`, outside reclaimed workspaces. Hook completion does not verify dependency readiness. `--deps auto|force` and all `deps status/wait/retry/run` commands fail with `DEPS_REMOVED`; `--deps off` is accepted with a deprecation warning and does not disable explicit Hooks.

## End

Always plan first:

```bash
chora end <task> --dry-run --json
```

The plan classifies paths and commits:

- `block`: tracked changes, dirty source repos, unreadable Git state, an ignored directory that `end` searches but cannot read completely, or non-empty quarantine.
- `archive`: protected untracked files such as local config, patches, captured data, and notes. This includes those inside an ignored directory, which Git reports as one entry: `end` looks inside it and lists each protected file, and each protected directory as a whole, that it finds, while the directory itself stays in `delete`. The search skips `.git` and the fixed build and cache names that `delete` always covers, such as `node_modules`, `dist`, and a virtualenv's `site-packages`; other ignored directories such as `vendor/` are searched, so a `cacert.pem` bundled there is listed as well.
- `delete`: reproducible caches/build output reclaimed with the task sentinel.
- `__task-files__`: present only when the task root contains unmanaged top-level entries. Managed entries are `context/`, `repos/`, `archive/`, `quarantine/`, `AGENTS.md`, `CLAUDE.md`, `.cursor/`, and the canonical `.code-workspace`. Any other entry uses the same archive/delete classification as repo files, so a Prompt/configuration draft is archived to `task-files/` while a stray `dist/` rides the sentinel. A `.claude/` directory is planned per entry: Claude Code's runtime lock `.claude/scheduled_tasks.lock` and an empty `.claude/` (listed as `.claude`) are `delete`, so a Claude Code session started at the task root no longer makes teardown require `--archive-untracked`; any other entry such as `.claude/settings.local.json` is listed as `.claude/<name>` and classified like any other entry, and a `.claude/` that cannot be listed is archived whole. This is what protects work products in repository-free tasks; repository-only tasks without unmanaged top-level entries never show the key, while a Claude Code session at the task root adds a delete-only `.claude/scheduled_tasks.lock` entry.
- `unpushed`: commits reachable from the task branch or the checked-out `HEAD` in worktree or provider-checkout repos that no remote-tracking branch or the recorded base commit contains. Tags do not count, because a tag can exist only locally. Teardown deletes the task worktree and branch, so these would be lost.
- `neverCreated: true`: marks a worktree or provider-checkout repo whose checkout was never created, which a `start`, `add-repo` or `child create` that failed part-way can leave in the manifest. Its directory is missing, no directory that chora did not create is under the task's `repos/`, `archive/` or `.cursor/` (chora creates only the registered checkouts, the directories that lead to them and `.cursor/rules` there; files and symlinks do not count), and, for a worktree, the shared mirror either does not exist or can be read and holds neither the task branch nor a worktree registered at that path, so there is nothing to protect: its lists stay empty and it does not block. A never-created repo registered under a reserved plan key still blocks with `<reserved-plan-key>`. A missing checkout still blocks with `<git-status-failed>` while such a directory exists, because it could be the checkout renamed or moved, and while its mirror cannot be read, still has the task branch or a registered worktree, or registers a worktree whose path cannot be resolved. First move a renamed checkout back to its registered path, and any other such directory either to the task root, where teardown plans it, or out of the task; teardown deletes any such directory still there without planning it, even after a rerun recreates the checkout. If the plan still blocks, rerun the same `start` or `add-repo` to finish the checkout, then plan again; a child task cannot be rerun (see [Child tasks](#child-tasks)).

`git worktree add -B` creates the task branch before it checks out the tree. When that checkout fails, for example because a smudge or LFS filter fails, `start`, `add-repo` and `child create` delete the branch again if they had just created it, so the plan marks the repo `neverCreated`. Earlier versions kept the branch, and the plan blocked with `<git-status-failed>`; a command killed during the checkout, or a failed `branch -D`, still keeps it. For a child task, which cannot be rerun, clear such a branch by hand. First run `end <child> --dry-run --json` and confirm that the repo's directory is missing and its only block is `<git-status-failed>`. Take `<mirror>` and `<task_branch>` from the repo's `cache` and `task_branch` in the child's `context/manifest.yaml`. Delete the branch only when it still points at the repo's `base_ref_resolved_sha` and no worktree has it checked out; then it holds no work:

```bash
git --git-dir <mirror> rev-parse --verify refs/heads/<task_branch>   # must print base_ref_resolved_sha
git --git-dir <mirror> worktree list --porcelain                     # must not show branch refs/heads/<task_branch>
git --git-dir <mirror> branch -D <task_branch>
```

Plan again and confirm `neverCreated: true` for the repo before `end --execute`.

Execute only after reviewing the plan:

```bash
chora end <task> --execute --json
chora end <task> --execute --archive-untracked --json
chora end <task> --execute --archive-unpushed --json
```

`--archive-untracked` is required only when protected files must be preserved. Source backend files are never archived or deleted by Chora; any source dirty state blocks execution.

Prefer pushing unpushed commits. When they should only be kept, `--archive-unpushed` saves them as `archive/<task-id>/unpushed/<repo>.bundle`. To recover, run `git bundle verify <bundle>` in a clone of the same repository, then fetch each ref listed in the result's `refs` into its own branch, for example `git fetch <bundle> refs/heads/<task-branch>:refs/heads/<new-branch>` or `git fetch <bundle> HEAD:refs/heads/<new-branch>`; `verify` reports prerequisite commits the clone lacks, such as a base commit that exists only in a local source repository. The check uses the refs from the last fetch: if commits that were already pushed still show as unpushed, run `git fetch origin` in that repo and plan again. If the branch was squash-merged and deleted on the remote and its remote-tracking ref has since been pruned (for example by `git fetch --prune`), its original commits show as unpushed again; bundle them to continue.

Teardown stages `context/`, `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/task-context.mdc`, the canonical `.code-workspace`, any unpushed-commit bundles, the protected untracked files it moves out of the repos, and unmanaged task-root entries under `task-files/` in a temporary `archive/<task-id>.terminating-*` directory. Of the four generated files, it stages only those that exist; a `start` that failed before rendering the task leaves none. It then performs a final repo-state check, moves that directory to `archive/<task-id>/`, and renames the task root to `*.terminating-*`. If the final check finds changed state, `end` aborts with `BLOCKING_STATE`, puts the moved protected files back into their repos (and task-root files back at the task root), and deletes the staged directory. A path recreated in the meantime keeps its new content; the moved copy is written beside it as `<path>.chora-restored-<timestamp>` and listed in `details.restoredAside` with the repo name or `__task-files__` as prefix. If moving a protected file fails part-way, for example because a file cannot be read, `end` puts back the files already moved in the same way, deletes the staged directory, and fails with `BLOCKING_STATE`; `details.error` carries the underlying error. The same happens if moving the staged directory to `archive/<task-id>/` or renaming the task root fails, for example because `tasks/` is not writable; the task stays live, so fix the cause in `details.error` and retry. If `archive/<task-id>/` already exists, which only an interrupted or failed earlier run leaves behind, `end --execute` refuses instead of replacing it; copy anything you still need from it back into the repos and move it out of `archive/` first. Read-only directories inside a tree that `end` removes itself (moved protected paths, discarded staging or archives, and the task root with `--reclaim-sync`) or that `gc` removes are made writable and the removal is retried. The allowlist is the only filter on task-root entries: a user file whose name contains the `.terminating-` infix is still archived, since end's own sentinels never sit inside a live task root. A registered repository named `__task-files__` or `__quarantine__` blocks teardown with a `reserved-plan-key` error and is shown under the escaped plan key `__repo:<name>`; rename the repository to proceed. Renaming the task root is the logical commit point. It then appends the task's id, slug, workspace name, times, archive root, and repo names to `archive/index.jsonl`, so an archive can be found by slug or display name.

After commit, worktree metadata is pruned and ended task branches are deleted from mirrors. Recursive disk removal runs in a detached background `rm -rf`; if it cannot remove something, such as a read-only directory, the sentinel stays until `gc` removes it. `--reclaim-sync` requests removal before return; `reclaim.reclaimed === true` proves the disk was freed; a later Hook lock release failure may append `maintenanceError` without negating that result. Inspect the maintenance warning separately. Logical main-operation success can coexist with a reclamation or post-Hook error.

Interrupted sentinels are reclaimed idempotently. `gc` deletes every `*.terminating-*` entry under `tasks/` and `archive/`, including the staging directory of an `end --execute` that was killed, or failed with an unexpected error, before it finished. If that run had already moved protected untracked files, the task root is still live and those files exist only under `archive/<task-id>.terminating-*/protected-untracked/<repo>/` (files moved out of the repos) or `archive/<task-id>.terminating-*/task-files/` (unmanaged drafts moved from the task root; the task-root scan runs for every task, not only repository-free ones). Copy back anything missing from the repos to its path, and anything missing from the task root back beside it, before you run `gc`, which deletes that directory together with every other task's leftover staging. While a staging directory still holds `protected-untracked/` or `task-files/`, `end --execute` refuses with `BLOCKING_STATE` and lists it in `details.staging`; after copying the files back, remove that directory yourself, or run `gc` once no other `archive/*.terminating-*/` holds either directory, then retry:

```bash
chora gc --json
```

## Cache

```bash
chora cache inspect --json
chora cache fetch <repo> --json
chora cache rebuild <repo> --json
chora cache rebuild <repo> --execute --json
chora cache gc --json
```

`cache rebuild` refuses mirrors referenced by active worktrees. `cache gc` reports state but never destructively prunes Git objects.
`cache rebuild --execute` also removes the repo's [worktree pool](#worktree-pool) entries, which are worktrees of the mirror.

Every call that opens a mirror (`start`, `add-repo`, `cache fetch`, `repo pull`, `cache rebuild --execute`) also sets the mirror's `remote.lfsdefault` to its maintenance remote `chora-source`, so that the Git LFS files of a repository are downloaded while its worktree is checked out (Git LFS 3.0 or later reads this setting; an older Git LFS still needs a single remote); the worktree then sets its own `remote.lfsdefault` to `origin`, so later `git lfs pull` and branch switches use the repository's own remote as before. A worktree created by an earlier version has no such override and uses the mirror's remote for later LFS commands; that differs from its `origin` only for a local-first entry, where `git -C <worktree> config --worktree remote.lfsdefault origin` restores the old default. A `start` that failed with `batch request: missing protocol` on an earlier version needs nothing else: re-run the same `start`, which normalizes the mirror and resumes the task. `pool fill` does not open the mirror; run `cache fetch <repo>` first for a mirror that an earlier version made, or set it by hand with `git -C <mirror> config remote.lfsdefault chora-source`.

## Worktree pool

A repo whose full checkout takes minutes can keep ready worktrees so that `start` and `add-repo` finish in seconds ([contract](cli-contract.md#worktree-pool)). It is configured per repo and off by default. Set it up on the machine that runs the tasks:

```bash
chora cache fetch <repo> --json            # the mirror must exist; a fill never clones
chora pool set <repo> --depth 1 --max-size 60g --json
chora pool status --json
```

`pool set` starts a background fill; building one entry takes about as long as a full checkout of the repo, at background priority (on macOS under `taskpolicy -b`, so its disk I/O is throttled behind the tasks'). `pool status` shows `entries.building` while it runs, `entries.ready[]` when it is done and `fill.last` with the outcome. After that, `start` and `add-repo` claim an entry, and each of them starts a fill that replaces it; `CHORA_POOL_AUTOFILL=0` stops that, and a scheduled `chora pool fill --background` can take over.

Sizing and tuning:

- `max_bytes` counts the apparent size of the files of the ready entries (`entries.ready[].bytes`, `bytes.used`); real use is a few percent higher (block size, the worktree's index), so leave headroom, and plan for `depth` times that size. A fill stops at the cap (`degraded: "disk-cap"`) and never deletes a ready entry to make room, so lowering the cap frees nothing by itself; lowering the depth does once `pool fill` trims the entries above it; `pool prune --all --execute` removes them all.
- Read `worktreePool[].ms` and `changedPaths` in the `start` and `add-repo` results for what a claim costs. If entries often fall back with `base-too-far`, the pool follows a different ref than the tasks start from (`config.baseRef`), or tasks are created too rarely for the pool to keep up: raise `--max-drift` only after checking that the switch (`ms.switch`) is still faster than a checkout.
- Heavy disk I/O on a shared machine is the real cost of a pool: a fill writes a whole tree. Keep `depth` low and fill outside busy hours with `CHORA_POOL_AUTOFILL=0` and a scheduled `pool fill`.

Troubleshooting:

| Observation | Meaning and action |
|---|---|
| `pool fill` returns `busy` | A fill of that repo runs (`pool status`: `fill.pid`). Wait for it. A lock of a process that is gone, or older than 6 hours, is taken over by the next fill. |
| `fill.last.status` is `failed` | `fill.last.error` says why: the origin cannot be fetched, or `a fresh checkout ... is not clean` because a Git filter or line-ending rule makes the checkout differ from its commit, which no pool can serve. Entries that are already ready stay usable. |
| `skipped`, reason `mirror-missing` | Run `chora cache fetch <repo>`, then fill again. |
| `fill.last.error` says the pool and the tasks directory are on different filesystems | A pool entry reaches a task by a rename, which cannot cross filesystems. Keep `cache/` and `tasks/` of the agent root on one filesystem. |
| `entry-corrupt` in a result | Someone changed or removed something under `cache/pool/<repo>/`. The entry was dropped and the next fill rebuilds it. Do not work inside pool entries. |
| `cleanup` lists items in `pool status` | Leftovers of a process that died: `pool fill` removes them before it builds, or run `pool prune --execute`. A `stale-lock` item is a worktree lock of a claim that died (see the next row). |
| `git worktree list` shows a worktree locked with a reason like `chora pool <repo>/<id> pid <pid> at <ms>` | A `start` or `add-repo` was killed while its claim moved the entry (a window of a fraction of a second). Normally nothing to do: once `pid` is not running (or the claim is older than 30 minutes) the next `pool fill` or `pool prune --execute` unlocks it, resuming the task unlocks its checkout before it is quarantined, and `end` unlocks it before it prunes, so no locked registration stays behind. The checkout of a killed `start` is detached at the base and not on the task branch; resume the task with the same `start <slug>`, which moves it into `quarantine/` (it holds nothing but the base, remove it to let `end` run) and checks out again, or end the task as it is: the checkout has no recorded base yet, so `end` lists the base commit as unpushed and needs `--archive-unpushed` (the bundle holds nothing of yours). Only if none of that can run: `git -C <mirror> worktree unlock <path>` and `git -C <mirror> worktree prune`. A lock with any other reason is not the pool's and is never touched. |
| Disk is needed back | `pool prune --all --execute` removes the ready entries. It does not stop a fill that is running (`fill.running` in `pool status`), and the next fill builds new entries again unless `pool set --depth 0` came first, so lower the depth, wait for `fill.running` to be false, then prune. |

To turn a pool off: `chora pool set <repo> --depth 0 --json`, then `chora pool prune <repo> --execute --json`. Removing `cache/pool/<repo>/` by hand is also safe; the next checkout or fill unregisters the vanished worktrees from the mirror. Before downgrading to a version without pool support, which ignores pools and never deletes them, prune with `--all --execute`.

## Recovery

### Stale cache lock

Inspect `<agent-root>/cache/locks/<repo>.lock/owner`. If the recorded PID is gone:

```bash
chora cache unlock <repo> --json
```

If the owner still appears alive but has been independently confirmed stale:

```bash
chora cache unlock <repo> --force --json
```

Never force-unlock a live mirror operation.

### Interrupted Hook attempt

Inspect `hooks status <run-id>`, its log paths, and actual side effects. Unknown runs never replay automatically. Retry requires an explicit key and `--ack-unknown`. If no process still uses the workspace, `hooks resolve <run-id> --note <evidence> --execute` records manual abandonment without executing or undoing anything. A prepared attempt left by a veto/interruption can also be resolved, then retried using that child run ID, a new key and `--ack-unknown`. Prepared attempts cannot be retried directly; old abandoned records are never revived. Parent same-key retry only reads its existing child, even if prepared. Only the child named by the parent reservation may extend the chain; concurrent losers and orphans are refused and point to the reserved child or parent. Preserve old `context/deps` files as history; the removed installer does not read or modify them.

### Hook program rejected

On POSIX, a Hook whose interpreter, runner or native script cannot start directly fails planning with `CONFIG_ERROR`; `details.problem` names the file and reason. A rejected global `workspace.create.before` Hook blocks every `start` that creates a new task (resuming does not replay creation Hooks), and `end` plans its destroy and failure Hooks before teardown, so a rejected one blocks `end`. A rejected `workspace.create.after` or `workspace.repos.added` Hook leaves the completed `start` or `add-repo` in place; the same message appears as that event's `error` in the result's `hooks`. To print `hookOrder`, `start` and `add-repo` dry-runs, and a `start` that must first return a confirmation request, plan the global after and failure Hooks up front, so a rejected global one fails them with the same `CONFIG_ERROR`. Fix the named file (for example add `#!/bin/sh`, or `#!/usr/bin/env node` for an interpreter or runner script, or use a complete build for this CPU in place of a truncated or foreign one), point `interpreter` or the runner at a native executable, or set `enabled: false`; on any POSIX platform other than macOS and Linux on x64, arm64, arm, ia32, ppc64, riscv64 or s390x, every script and runner Hook is rejected, so disable them there. Then confirm with `hooks plan <task> --event <event> --json` or `end <task> --dry-run --json`. A retried run is checked only when it starts and records a `failed` run whose `error` names the problem.

### Hook record retention

`<agent-root>/hook-runs` grows with every lifecycle operation and is never cleaned automatically. Preview, then prune ended tasks whose newest Hook record is older than the retention window (default 30 days):

```bash
chora hooks prune --json
chora hooks prune --older-than 30 --execute --json
```

A task is kept while its directory exists, while any run other than a never-started `prepared` one is unfinished (for example `unknown`), while any operation is unfinished, and while its records are newer than the cutoff; `skipped[].reason` names the first of these that applies; on execute, a live `operation:<slug>` owner reports `operation-locked`. Resolve unknown runs (`hooks resolve`) or abandon interrupted operations (`hooks abandon`) first when their evidence is no longer needed. That records a new timestamp, so the task reports `retained` until the window passes again; a smaller `--older-than` (for example 0) prunes it sooner. Do not retry runs of a listed task while `hooks prune --execute` runs. Workspace locks and lock-resolution evidence are never pruned.

### Mirror source mismatch

The check compares the mirror's `chora-source` URL with the registry source after both pass through the same `url.<base>.insteadOf` rules, so a rule in your Git config that rewrites the source (for example `https://example.com/` to `git@example.com:`) does not cause it. A remaining mismatch means the mirror really points at another repository or location.

Do not delete or rebuild a mirror while active worktrees reference it. Either end every referencing task, or—after verifying repository identity—correct the private maintenance remote:

```bash
git -C <mirror> remote set-url chora-source <expected-source>
chora cache fetch <repo> --json
```

Use `cache inspect` to identify active references. Once none remain, `cache rebuild <repo> --execute` is allowed.

### Quarantine accumulation

Resume can leave preserved repositories under `<taskRoot>/quarantine/`. Inspect and export anything needed. Teardown remains blocked until quarantine is empty. Chora never assumes quarantined content is disposable.

### Invalid manifest or config schema

Chora reads config schema v2 and manifest schema v3 only. Do not bypass validation. Follow [Manifest Schema](manifest-schema.md), validate `status` and `doctor`, then resume normal operations.

## Caller Hooks and operation recovery

Caller prompts never hold an operation open. Exit 6 (`HOOK_CONFIRMATION_REQUIRED`) from `start`, `child create` or `end` means nothing ran: perform `error.details.prompts` in order, then rerun the same command with `--confirm <token>`. Exit 6 again with `staleConfirmation` means a Hook, repository Hook switch, executor or selection changed; perform the new prompts before confirming. `callerFollowUps` in a result, or in `error.details` of a failure, are prompts to perform after the command returned; keep outputs of destroy-after and failure follow-ups outside the task, whose workspace may already be gone. Use `--dry-run` with the same `--hook-executor` to read the whole `hookOrder` first.

Interrupted mutations with Hook runs retain the logical reservation as `unknown` operations. Use `hooks operation <id>` with the returned operation ID, including after reclamation. Inspect actual effects/processes, then preview `hooks abandon <id> --note <evidence>` and execute only when the inspection supports abandonment. This does not kill, roll back or prove success. Dead operation owner locks auto-recover. End can also recover a dead-owner runId=null teardown lock when the task has no unfinished Hook runs in any cwd; other workspace/run acquisition requires hooks locks/unlock. Runner lookup/config failures name the user-global agent-runners.json; interactive launch.yaml profiles are not runner adapters. See the bundled lifecycle contract for the complete protocol.


### Interrupted zero-run lifecycle operations

A new start/add-repo/child create/end recovers a dead-PID operation:<slug> lock and writes
lock-resolutions evidence. Live/reused PIDs still block. Only unknown operations
with empty runIds in all events and no associated orphan run auto-abandon with a
resolution note. Any prepared/disabled run still needs hooks abandon.
`end`, `remove-repo` and `restore-repo` can recover a dead-owner workspace lock with runId=null when no unfinished task Hook runs remain, including snapshot-cwd runs. This is distinct from zero-run operation abandonment. Other workspace/run acquisition remains manual (`hooks unlock`).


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

Recovery is performed only by executing lifecycle commands; dry-run and
status/plan/operation/locks observation do not write recovery state. Missing or
malformed event evidence remains manual. Add-repo dry-run reports the same
requested recovery set as execution (rechecked under the lock). A healthy
non-source checkout with a missing baseline saves observed HEAD without reset;
a source dirty-checkout null baseline is legitimate. See the [Hook recovery
contract](lifecycle-hooks.md) for complete boundaries.
