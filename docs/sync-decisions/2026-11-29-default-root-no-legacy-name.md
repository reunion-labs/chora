# Docs Sync Decision: own default root and no legacy name in the default identity

## Changed Code

- `src/identity.ts`, `src/paths.ts`: `DEFAULT_IDENTITY.legacyNames` is empty; `ProductIdentity` gains the optional `defaultRoot` (a `~/...` path, default `~/<name>`, so `~/chora`) and `remoteKeyPrefix`; `defaultRoot()` follows the identity. Both fields are validated by `isProductIdentity`. `PLUGIN_API_VERSION` stays 1.
- `src/remote-config.ts`, `src/remote-task.ts`, `src/remote-open.ts`: the primary launch.yaml remote target keys are `task_root` / `executable`; an identity with a `remoteKeyPrefix` also accepts `<prefix>_root` / `<prefix>_executable` as its primary keys (messages and hints name them). The normalized target uses the neutral names.
- `src/paths.ts`, `src/plugins.ts`: a root that has a config directory of another product and none of its own is refused (`VALIDATION_ERROR`) instead of being given a second set of names.
- `src/testing/index.ts`, `src/testing/isolate-user-config.ts`: `isolateSessionEnvironment()` and `isolateUserConfig()` take extra environment prefixes; the shared setup reads them from `ISOLATE_EXTRA_ENV_PREFIXES` (the `test.env` of a package's vitest config).
- Tests of the legacy mechanism run against a fixture identity named `old-tool`.

## Checked Documentation

- Updated: `README.md`, `skills/chora/SKILL.md` (and its acceptance reference), `docs/architecture.md`, `docs/cli-contract.md`, `docs/development.md`, `docs/plugins.md`, `docs/remote-open.md`, `AGENTS.md`, `CHANGELOG.md`.
- Checked and current: `docs/acceptance.md`, `docs/operations.md`, `docs/json-schemas/` (no output shape changes).

## Decision

Unreleased core 0.1.0: the default root is `~/chora` and nothing is read from an earlier product name. No release number changes; the legacy mechanism stays for a future rename.

## Reviewer

- Authoring check, 2026-11-29: `pnpm validate` of the core.
- Independent read-only review, 2026-11-29: PASS, no must-fix. A distribution's profile identity is applied before the core runs, so a profile that sets `defaultRoot` and `remoteKeyPrefix` keeps its names, default root and launch.yaml keys; the foreign-root guard has no false positive on a root that has its own config directory.
