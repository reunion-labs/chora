# Chora Repository Guide

This repository implements the `chora` CLI: agent-first, non-interactive management of isolated multi-repository task workspaces. Human contributors should read [CONTRIBUTING.md](CONTRIBUTING.md); this file is the short version for coding agents.

## Architecture rules

- Keep task data outside this repository. Task data lives under the agent root (`tasks/`, `cache/`, `archive/`, `.chora/`).
- `context/manifest.yaml` is the source of truth for a task.
- Keep generated `AGENTS.md` and `context/current-task.md` lightweight; do not build a heavy intake workflow into the CLI.
- Do not add PATH shims, OS sandboxing, shared mutable dependency directories or cross-repository atomic commits.
- Product names come from one identity module. Never hard-code the product name in runtime code; reviewers have to catch it, because `name:check` (run by `pnpm docs:check`) only reports a name other than the current one (the identity's legacy names, none today) outside protected lines and checks that `package.json` and the skill directory agree with the identity. A hard-coded current name passes it, and `node scripts/rename.mjs --to <name>` would still rewrite it. The default identity has no legacy names; the mechanism stays for a future rename.

## Editing rules

- Commands are non-interactive, support `--json`, and return stable exit codes with structured errors.
- Prefer small modules in `src/`.
- All subprocesses go through the command runner helpers.
- Mutating lifecycle commands are idempotent or expose `--dry-run`.
- Preserve compatibility by default for flags, JSON shapes, manifests, registries and generated files. Break compatibility only with an explicit maintainer decision, a CHANGELOG entry and a migration note.
- New or changed command: update `docs/cli-contract.md`. New or changed output shape: add or update a schema in `docs/json-schemas/`. Changed agent workflow: update `skills/chora/SKILL.md`.
- Plugins may import only the plugin API module. Extension points follow the checklist in CONTRIBUTING.md.
- Tests use temporary roots, `HOME` and config directories, never real user data.
- Do not edit `version` in `package.json`; releases are maintainer-run.
- Add a line under `## Unreleased` in `CHANGELOG.md` for every user-visible change.

## Validation

Run before finishing:

```bash
pnpm validate
```

This runs typecheck, `docs:check` (including the name check), `skill:check`, `changelog:check`, tests, coverage and build. Coverage must stay at 100% for statements, branches, functions and lines. A new `c8 ignore` directive needs an inline justification and a note in the pull request; prefer a real test.

## Safety

- Do not run the CLI against the real agent root during development; use `--root <temp dir>` or `CHORA_ROOT`.
- Do not publish, tag or push releases. See `docs/releasing.md`; only maintainers do that.
