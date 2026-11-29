# Context Files

Task context is intentionally lightweight.

`AGENTS.md` is the stable generated protocol. It tells agents to read `context/current-task.md` and `context/manifest.yaml`, discover repository facts before asking the user, run business commands inside the concrete repository paths listed under Active Repositories, read each repository's own `AGENTS.md` or contributor guide before changing it, and read files an integration keeps under `context/<integration>/`. Its Record Keeping section fixes where records go and what shape they take (see [Record keeping](#record-keeping)); it does not prescribe how agents work.

For each repo it includes:

- physical and logical paths;
- source identity and origin URL;
- base ref and task branch (and, in a child task, the base commit);
- checkout and materialization;
- business membership;
- checkout-provider details when a plugin supplies the checkout type.

Worktree and provider-checkout repos use the task-local path recorded in the manifest. New entries preserve cross-platform-safe Git remote path segments, for example `git@example.com:team/service.git` becomes `repos/team/service`; local, raw empty/dot URL, Windows-reserved, trailing-dot, and other unsafe forms use the safe registered name. A valid repo identity that is unsafe only as a directory segment receives a deterministic sanitized-and-hashed fallback; identity-invalid names remain rejected. Colliding paths or existing/creation-time symbolic-link redirection fail before provisioning; persisted case-only aliases fail before repo access. `dangerously-cursor-source` lists its absolute source path and adds a note to the generated guidance that the workspace supports Cursor only.

A repository-free task (`start` without a repository selection, or `--no-repos`) gets the same surface set with no-repository wording instead: Active Repositories renders `None.` plus guidance to keep Prompt/configuration drafts and research under the task root or `context/` and to add the first repository with `add-repo`; the startup protocol omits repository discovery and repository-contributor-guide steps; the working rules forbid running repository commands against imagined repositories; and the Cursor rule states that no business repositories exist. The `.code-workspace` still contains the `task-context` folder mapped to `.` so task files remain openable, and it has no repository folders. After `add-repo` or `restore-repo` gives the task a repository, the surfaces regenerate with the normal repository wording; removing the last repository with `remove-repo` regenerates the no-repository wording.

`context/current-task.md` is the current-state snapshot of the task. New tasks get these sections, in this order: Goal, Current State, Next Step, Open Questions, Decisions, Constraints, Success Criteria, Expected Output, Known Facts, Background, an optional Additional Context, and Task Info (creation time and task type). `start` can seed it with:

- `--goal`
- `--background`
- `--success-criteria`
- `--known-fact`
- `--constraint`
- `--expected-output`
- `--open-question`
- `--context-file`
- `--context-stdin` (both render as Additional Context)
- `--task-type`

Omitted values render as a short HTML comment that says what belongs in the section, not as `TBD`; an omitted `--constraint` renders the default "work only inside this task workspace" line, which for a `--no-repos` task states that no business repositories exist and forbids repository commands against imagined repositories. The repository list is not repeated here because `add-repo` could not keep it current; it lives in `AGENTS.md` and the manifest. After creation the file is user-owned: `add-repo`, `remove-repo`, `restore-repo`, resume, and doctor repair preserve it, and existing tasks keep their original layout. The one exception is that default constraint line itself: whenever task files are rendered, a line that is exactly the generator's repository wording is switched to the no-repository wording when the manifest has no repos, and the reverse, so the line follows `remove-repo` of the last repo and `restore-repo` or `add-repo` giving the workspace a repo again; a line a user edited, or a file where it does not occur exactly once, is untouched. The only CLI edits come from a failed new `start` or a failed `child create` that kept its directory. A failed `start` inserts a note between `<!-- chora:start-failure -->` and `<!-- /chora:start-failure -->` under `## Current State`, and the next successful `start` removes exactly that block. A failed `child create` inserts the same block, telling the reader to end the child and create it again, because a child task is never resumed.

`context/manifest.yaml` is the machine-readable task source of truth. It requires schema v3 with explicit checkout and materialization for every repo. See [Manifest Schema](manifest-schema.md).

`workspace_name` is recorded verbatim. The `.code-workspace` filename remains ASCII: if a display name contains non-ASCII characters, it falls back to the ASCII task slug. Use the returned `workspacePath` only for Cursor.

The generated `## Tooling` section distinguishes the two Cursor situations instead of assuming a PATH `cursor` on the workspace host:

- from a Cursor Remote-SSH integrated terminal on the host, it directs agents to `chora open <task-dir> --ide cursor --json`, which verifies the session IPC channel and opens the canonical workspace path itself — a raw `cursor` is typically absent from the dev-machine PATH and `workspacePath` may be a `/home` alias rather than the canonical path;
- on a local graphical client with Cursor on PATH, it keeps the `cursor --new-window "<workspacePath>"` form.

Codex App receives the URL-encoded task root:

```bash
open "codex://threads/new?path=<url-encoded-task-root>"
```

Do not pass a `.code-workspace` path to Codex App.

`add-repo` regenerates `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/task-context.mdc`, and the canonical `.code-workspace` from the updated manifest. Task-local Cursor folders use each repo's recorded logical path, including nested paths; source-backed folders point at their absolute source paths. No generated task file depends on a workspace-local CLI shim.

Those four surfaces are deterministic derivatives of the manifest. `doctor` reports missing or content-drifted copies as `repairable`; `doctor --repair --execute` may regenerate them. It never regenerates `context/current-task.md`, because that file is user-owned after creation. When a release changes the generated text, existing tasks report their surfaces as `repairable`, and a plain `doctor` exits with `VALIDATION_ERROR`, until `doctor --repair --execute`, `add-repo`, or a resumed `start` regenerates them.

## Record keeping

The generated Record Keeping section gives every task the same places for records:

| Path | Owner | Shape |
| --- | --- | --- |
| `context/current-task.md` | Agents and users | Current state, rewritten in place; readable in one pass (roughly 200 lines). |
| `context/notes/log.md` | Agents | History, one dated line per event. Created on first use. |
| `context/notes/<topic>.md` | Agents | Conclusions such as designs, investigation reports, and review results. |
| `context/notes/validation.md` | Agents | One table row per check: date, check, how, result, evidence path. `start` creates it with the table header. |
| `context/evidence/<YYYYMMDD>-<topic>/` | Agents | Raw outputs such as JSON, logs, stderr, and screenshots, linked from a conclusion. |
| `context/runs/` | chora | Command logs of commands that change the task, plus `index.jsonl` with one line per logged command. Agents do not write here. |
| `context/restore-points/<repo>/<id>/` | chora | One restore point per `remove-repo` of a repo: `restore-point.json` ([schema](json-schemas/restore-point.schema.json)) with the manifest entry, HEAD, branches and state (`prepared`, `removing`, `removed`, `restoring`, `restored`, `discarded`); `repo.bundle` with the unpushed commits (for a standalone clone, every commit the base lacks), when there were any; `snapshot/` with `index.patch`, `worktree.patch` and `files/` when `--force` kept uncommitted work. `restore-repo` reads them; the newest id of a repo is the one used. They are built in `.staging-<id>` and renamed, never expire, are archived with `context/` by `end`, and are not edited by hand or by Agents. |
| `context/<integration>/` | That integration | Files an external orchestrator keeps for the task, such as a dispatch handoff. |
| `context/child-results/<child>/` | chora (`child return`) | What a child task handed back, one directory per child task. Read it; chora never merges it elsewhere. See [Child tasks](#child-tasks). |
| `context/inherited/` | chora (`child create`) | In a child task: materials copied from the parent's `context/` and the `files.json` receipt. Snapshots; never synced. |
| `context/result.md` | Agents of a child task | The child's delivery summary, which its `AGENTS.md` describes, handed back with `child return`. |

## Child tasks

A child task created by `chora child create` gets the normal surfaces, rendered from its manifest, with two additions to `AGENTS.md`:

- a `## Parent Task` section after Task Identity: the parent task id; that each repo's task branch starts at the parent checkout commit listed as `Base Commit` and that later parent changes never arrive; that `context/inherited/` holds snapshots described by `context/inherited/files.json` and that new conclusions go to the child's own `context/notes/`; not to edit the parent or sibling tasks and to inspect the parent read-only with `chora status <parent-id> --json`; what the delivery summary `context/result.md` covers (the problem and fix, each repo's base and fix commit or MR with the integration order, the validation and its evidence, and remaining risks) and how to hand it back with `chora child return <child> --path result.md --json`, landing in the parent's `context/child-results/<child>/`, while code reaches the parent only through review and an explicit merge or cherry-pick; and that the child must end before its parent;
- a `Base Commit` line under each repo in Active Repositories, from `base_ref_resolved_sha`.

`context/current-task.md` is seeded from the context options exactly as for `start`; chora does not create `context/result.md`. Links inside handed-back files should be relative and stay within `context/`, so they still resolve under the parent's `context/child-results/<child>/`.

`context/inherited/files.json` records what `child create` copied, and when, without any file contents:

```json
{
  "version": 1,
  "copied_at": "2026-10-15T09:49:34.652Z",
  "inputs": [{ "from": "context/notes/design.md", "to": "context/inherited/notes/design.md" }],
  "repo_local_files": [{ "repo": "web-app", "path": ".env.local" }]
}
```

The parent task itself is unchanged: its manifest records no children, its surfaces do not mention them, and `child return` writes only below its `context/child-results/`, plus its command log under `context/runs/`. Nothing syncs between the two tasks after creation.

## Lifecycle Hook context

Generated task guides use `hooks status --task-id <manifest-task-id>` and keep dependency readiness unverified. Hook state and JSON context are stored outside the workspace under `<agent-root>/hook-runs`. Script context v1 carries event/run identity, operation, phase, task/workspace/repo, execution snapshot/cwd and the main result including actual archiveRoot; see [Hook contract](lifecycle-hooks.md). No Hook declarations or repository Hook switches are stored in task context.

## Personal prompt section

When a task is created, the workspace personal prompt (`chora prompt`, stored as `personal-prompt.md` in the agent root's `.chora/` config directory) is read once and snapshotted into the manifest field `task.personal_prompt`. The generated `AGENTS.md` renders it verbatim as its final `## User Instructions` section after the standard sections, headed by an imperative instruction so agents treat the content as standing rules; multi-line Markdown and non-ASCII content are preserved. With no configured prompt the field is `null` and no section is rendered.

Because the section is a manifest derivative like the other surfaces, resume, `add-repo`, and `doctor --repair` regenerate it from the snapshot without duplication or loss. The snapshot is not refreshed after creation: changing or clearing the workspace prompt affects only later `start` calls and never rewrites an existing workspace. Business repositories' own `AGENTS.md` files are never modified.

## Prompt Hook request context

Prompt Hook requests snapshot prompt text, the Hook JSON context and selected runner binding; `requestDigest` binds the run/event/task IDs and the frozen request. Declared resources remain in the external run snapshot. This is distinct from `task.personal_prompt` standing instructions, and independent runners do not implicitly receive the invoking Agent's conversation. Caller mode receives the prompt text and context in the command's JSON (a confirmation error before the operation, or `callerFollowUps` after it) and performs it in the existing Agent context; the frozen request stays in the `handed-off` run. Durable operation records preserve the planned task identity and actual post-operation archive path.
