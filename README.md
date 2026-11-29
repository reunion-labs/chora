# Chora

Chora (/ˈkɔːrə/, like the start of *chorus*) — a place for the work, not a way of working.

*Verba volant, scripta manent.* Spoken words fly away; written ones remain.

Chora is an agent-first, non-interactive CLI for isolated multi-repository task workspaces. For each task it creates Git worktrees from shared mirrors, writes task context files that a coding agent can read, runs lifecycle hooks, launches agents, terminals and IDEs in the workspace, and reports everything through a stable JSON contract with fixed exit codes.

> Status: pre-1.0. The CLI, JSON shapes and plugin API may change between minor versions. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Why the name

In Plato's *Timaeus*, *chora* is the receptacle that gives everything that comes into being a place, while having no shape of its own. Chora does the same for a task: it gives each task an isolated place (worktrees, context files, hooks) and leaves how agents work to the agents. What is written in that place remains for whoever picks the work up next.

## Install

Requires Node.js 22 or newer. Chora does not install a runtime; on an older Node.js every command exits 1 with `NODE_UNSUPPORTED`.

```bash
npm install -g @reunion-labs/chora
chora --version
```

A global install also installs the bundled `chora` skill for supported coding agents. Set `CHORA_SKIP_AUTO_SKILL_INSTALL=1` to skip that, and run `chora skill install --json` later. The skill is also what teaches a coding agent the workflow, so most users keep it.

## Quick start

Every command takes `--json`. Examples below use it so output is machine-readable.

```bash
# 1. Create the agent root (default ~/chora; override with --root or CHORA_ROOT)
chora init --repo-dir ~/code --json

# 2. Register repositories explicitly (init and `repo scan` also discover them)
chora repo add web --local-path ~/code/web --json
chora repo add api --git-url git@example.com:team/api.git --base-ref main --json

# 3. Start a task with two repositories
chora start investigate-issue \
  --repo web --repo api \
  --goal "Find and verify the root cause" \
  --success-criteria "Root cause has code and runtime evidence" \
  --json

# 4. Inspect, then open a terminal (optionally with a coding agent)
chora status investigate-issue --json
chora open investigate-issue --agent claude --dry-run --json
chora open investigate-issue --agent claude --json

# 5. Preview and reclaim the workspace
chora end investigate-issue --dry-run --json
chora end investigate-issue --execute --json
```

Starting the same slug with the same selection resumes the task; an incompatible selection fails with `VALIDATION_ERROR` and changes nothing. Add repositories later with `chora add-repo <task> --repo <name> --json`. A `chora start <slug>` without a repository selection (`--no-repos` is an alias) creates a repository-free workspace for work that needs no repository.

Take repositories out of an active task, and bring them back, with `remove-repo` and `restore-repo`. Every removal keeps a restore point under `context/restore-points/`, so nothing is lost by mistake:

```bash
chora remove-repo <task> --repo web --dry-run --json   # plan and blockers, changes nothing
chora remove-repo <task> --repo web --json             # blocked by uncommitted, untracked or unpushed work
chora remove-repo <task> --repo web --force --json     # keep that work in the restore point
chora restore-repo <task> --repo web --json            # checkout, branch, HEAD and changes back
```

Worktree checkouts, and the checkouts of a plugin that supports them, can be removed and restored. A worktree's task branch is never deleted. A Git operation in progress is never forced through. If a command is interrupted, re-run it. Removing the last repository leaves a repository-free workspace. Neither command runs lifecycle Hooks. See the [CLI contract](docs/cli-contract.md#remove-and-restore-repos).

## Concepts

**Agent root.** One directory holds all state outside your source repositories:

```text
<agent-root>/
  .chora/       root config, repository registry
  tasks/        one directory per active task
  cache/        shared Git mirrors
  archive/      ended tasks and their logs
```

**Task.** `tasks/<name>/` contains `repos/<logical path>` worktrees, generated `AGENTS.md` / `CLAUDE.md`, an editor workspace file, and `context/`.

**Manifest.** `context/manifest.yaml` is the single source of truth for a task: repositories, branches, base refs and checkout strategy. Change it through the CLI, not by hand.

**Context files.** `context/current-task.md` carries the current goal and state; `context/notes/`, `context/evidence/` and `context/runs/` hold notes, raw outputs and per-command logs.

**Hooks.** Lifecycle hooks (for example `workspace.create.after`, `workspace.repos.added`) run scripts or agent prompts at fixed points. A repository commits `.chora/hooks.json`; user-global hooks live in the user config directory. Dependency installation is an explicit hook, never inferred.

**Safety.** Mutating commands expose `--dry-run`. `end` refuses to discard unpushed or untracked work unless you pass `--archive-unpushed` or `--archive-untracked`.

## Plugins

Chora loads plugins through a small versioned API. Extension points:

- checkout providers: extra `checkout.type` values next to the built-in `full` (for example a sparse-checkout strategy);
- terminal launchers: extra `open --terminal <id>` targets;
- distribution profiles: product identity and update channel, accepted from bundled plugins only.

```bash
chora plugins list --json
```

Configure plugins in `<agent-root>/.chora/plugins.yaml`:

```yaml
schema_version: 1
plugins:
  - module: chora-plugin-example   # package name or absolute path
    enabled: true
    config: {}
```

Nothing loads unless it is listed. See [docs/plugins.md](docs/plugins.md) for the API, loading rules and error codes.

## JSON output contract

With `--json`, success is `{ "ok": true, "command", "data" }` on stdout; failure is `{ "ok": false, "command", "error": { "code", "message", "hint", "details" } }` on stderr. Exit codes are stable per error code. See [docs/cli-contract.md](docs/cli-contract.md) for every command and error code, and [docs/json-schemas/](docs/json-schemas/) for JSON Schemas of the result shapes.

## Documentation

- [CLI contract](docs/cli-contract.md): every command, flag, exit code and error code
- [Architecture](docs/architecture.md), [Operations](docs/operations.md), [Context files](docs/context.md), [Manifest schema](docs/manifest-schema.md)
- [Lifecycle hooks](docs/lifecycle-hooks.md), [Plugins](docs/plugins.md), [Remote open](docs/remote-open.md), [Automatic updates](docs/auto-update.md), [Acceptance](docs/acceptance.md)
- [JSON Schemas](docs/json-schemas/)
- [Development](docs/development.md) and [Releasing](docs/releasing.md)
- [Contributing](CONTRIBUTING.md), [Security policy](SECURITY.md), [Changelog](CHANGELOG.md)

## Development

```bash
corepack enable
pnpm install
pnpm validate
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
