# Docs Sync Decision: preparation of the core before the repository goes public

## Changed Code

- `src/repo-removal.ts`, `src/plugin-api.ts`: `restore-repo` awaits `CheckoutRestore.clone` and `checkoutBranch`; their types are `void | Promise<void>`. A rejection is handled like a thrown error (rollback, the same error envelope).
- `src/plugins.ts`: a `restore.cloneStep` result that is not a non-empty string is reported as that plugin's `UNEXPECTED_ERROR` (as a `cli.fromOptions` result that is not a plan already is); the reserved checkout types come from `RESERVED_CHECKOUT_TYPES` in `src/reserved-names.ts`: `full`, `worktree` and `dangerously-cursor-source`.
- `src/testing/index.ts`, `src/testing/isolate-user-config.ts`: new `isolateTemporaryDirectory()`, which the shared test setup runs; it resolves `TMPDIR` through `realpath` so the suite passes with a `TMPDIR` behind a symlink.
- `src/update.ts`, `src/update-store.ts`: comments only (no mention of a release number).
- `skills/chora/references/repo-session-examples/scripts/repo-session.sh`: tmux sessions are named `chora-<taskId>-<repo>` instead of `ts-...`.
- `scripts/docs-check.mjs`: the trigger list of the dependency source group no longer names `src/deps-planner.ts` and `src/node-runtime.ts` (both were deleted when automatic dependency installs were retired) and names `src/node-version.ts`.
- `.github/dependabot.yml`: npm semver-major updates are ignored; GitHub Actions updates are kept.
- Wording only: tests and comments that named release numbers or the product of another distribution; the `$id` of three JSON Schemas (`skill-update-result`, `skill-install-result`, `repo-pull-result`) is now relative like the other schemas of the directory (no change of the described shape).

## Checked Documentation

- Updated: `docs/plugins.md` (reserved checkout types, awaited and asynchronous `clone` / `checkoutBranch`, `cloneStep` result, `isolateTemporaryDirectory()`, and the setup file a plugin author writes, because `src/testing/isolate-user-config.ts` is not in the published package), `docs/development.md` (the setup resolves `TMPDIR`; the table row without the deleted files), `docs/releasing.md` (approval comes before the job starts, as the workflow and the roles section say), `AGENTS.md` (`name:check` finds legacy names, not a hard-coded current name), `CHANGELOG.md` (unreleased 0.1.0), `skills/chora/references/repo-session-examples/README.md` (session name), `docs/json-schemas/update-result.schema.json` (description wording and a relative `$id` like the other schemas), `docs/auto-update.md` (the `runtimeDigest` paragraph no longer names a release number or another distribution).
- Checked and current: `docs/cli-contract.md`, `docs/architecture.md`, `README.md`, `docs/acceptance.md` and `skills/chora/SKILL.md` describe no changed command, flag, output shape or exit code; the update state fields and digests are unchanged.

## Decision

No change to a command, flag, JSON shape, exit code or on-disk name of the CLI. The plugin API stays at version 1: the async widening only accepts more, and reserving `worktree` and `dangerously-cursor-source` rejects a plugin type that could not work before (`worktree` is the built-in restore point sentinel). Coverage stays at 100%.

## Reviewer

- Authoring check, 2026-11-28: `pnpm validate` of the core passes, also with `TMPDIR` behind a symlink and without a Git identity.
- Independent read-only review, 2026-11-28: changes needed, then addressed: `docs/auto-update.md` still named a release number and another distribution, and `update-result.schema.json` kept an absolute `$id`; both fixed, and a test title no longer names a release number. The code review of the awaited restore steps, the `cloneStep` check, the reserved types and `isolateTemporaryDirectory()` found no defect.
