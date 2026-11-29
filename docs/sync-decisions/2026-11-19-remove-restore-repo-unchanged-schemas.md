# Docs Sync Decision: remove-repo / restore-repo, start without selection, the checkout provider `restore` member, and unchanged schemas

## Changed Code

- `src/index.ts`: new commands `remove-repo` and `restore-repo`; the `--no-repos` help text calls it a compatibility alias of a `start` without a repository selection.
- `src/repo-removal.ts` (new; its refusal hint `Only <list> checkouts can be removed and restored.` is derived from the loaded providers by `supportedCheckouts()`: `worktree` plus the label of every provider that has `restore`), `src/restore-points.ts` (new), `src/repo-reclaim.ts` (new; the dirty-state classification and unpushed-commit logic of `end`, shared with `remove-repo`), `src/hooks-store.ts` (`assertNoLiveRepoHooks` can be narrowed to the target repos).
- `src/task.ts`: `start` without any repository selection creates a repository-free workspace; the repository-only flags are rejected there; an empty selection expansion stays `CONFIG_ERROR`; `add-repo` adds the optional `restorePointHints`; `preflightCheckouts` accepts the command `restore-repo`; several helpers are exported for restore. `end` behaviour is unchanged.
- `src/templates.ts`: `renderTaskFiles` switches only the exact default Constraints line of `context/current-task.md` between its repository and repository-free wording.
- `src/manifest.ts`: the exported repo entry schema is reused for restore points; the manifest format is unchanged.
- `src/plugin-api.ts`, `src/plugins.ts`: the optional `restore` member (`CheckoutRestore`) of a checkout provider and `'restore-repo'` in the `preflight` command union; validation (`invalid-export`), snapshot and guard of the new member; the optional `restore.label` (a non-empty string, default the provider `type`; `invalid-export` when present and empty) names the provider's checkouts in that hint. `PLUGIN_API_VERSION` stays 1.
- `src/testing/fakes.ts`, `src/testing/index.ts`: the fake provider carries a `restore` block (`label: 'Fake'`); `removeReposFromTask` and `restoreReposToTask` are exported from testing.

## Checked Documentation

- Updated: `docs/cli-contract.md` (Start and resume, Add repos, new Remove and restore repos section with the provider scope and refusals, task log list), `docs/plugins.md` (the `restore` member, validation, the new subsection Removing and restoring a provider's repositories, testing), `docs/architecture.md`, `docs/operations.md`, `docs/manifest-schema.md`, `docs/context.md`, `docs/acceptance.md` (new black-box section, updated zero-repository bullet), `docs/lifecycle-hooks.md`, `README.md`, `skills/chora/SKILL.md` and its `references/lifecycle-hooks.md`, `CHANGELOG.md`.
- New schemas: `docs/json-schemas/remove-repo-result.schema.json`, `restore-repo-result.schema.json`, `restore-point.schema.json` (generic: `backend` is a string, `worktree` or the provider's checkout type). Updated: `add-repo-result.schema.json` (optional `restorePointHints`).
- `docs/json-schemas/start-result.schema.json`: only two `description` strings changed (the empty `repos` case now reads "a start without a repository selection, or with --no-repos"); structure is unchanged.
- `docs/json-schemas/status-result.schema.json`: only the `repos` description changed (also empty after `remove-repo` removed the last repository); structure is unchanged.
- `docs/json-schemas/end-result.schema.json`, `doctor-result.schema.json`: `end` and `doctor` code and serializers are untouched; the provider's `doctorChecks` contract is unchanged.
- `docs/json-schemas/manifest.schema.json`: no change; `repos: {}` was already valid and restore reuses the existing entry shape (copied into `restore-point.schema.json`).
- `docs/json-schemas/plugins-list-result.schema.json`, `plugins-config.schema.json`: `plugins list` and `plugins.yaml` are untouched; `provides.checkoutProviders` still lists only the types, and the `restore` member adds no field to either.
- `docs/json-schemas/config-result.schema.json`, `business-registry.schema.json`, `business-add-result.schema.json`, `business-list-result.schema.json`, `business-show-result.schema.json`: root config and the registry/business commands are untouched.

## Decision

The schemas listed as structurally unchanged are pulled in by the broad `src/index.ts`, `src/task.ts`, `src/manifest.ts` and plugin API path rules, but this change adds no field, enum value or serializer to their commands. The new command results have their own schemas, and the provider's new member is documented in `docs/plugins.md`. Editing the untouched files would be artificial drift. This file is not an exemption from tests or implementation review.

## Reviewer

- Independent read-only documentation review Agent, 2026-11-19, two rounds. Round 1 asked for changes (the stale `restore.label` entries in this decision, the first-step wording of the `restore-repo --dry-run` plan, the bundle description in `context.md`, a provider name in a test fixture); all were applied. Round 2: PASS, with nits that were applied. One optional follow-up was left out on purpose: `scripts/docs-check.mjs` has no trigger rule for `src/repo-removal.ts`, `src/restore-points.ts` and `src/repo-reclaim.ts`.
