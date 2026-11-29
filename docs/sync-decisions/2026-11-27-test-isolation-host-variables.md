# Docs Sync Decision: test isolation clears host session variables and removes its temporary directory in afterAll

## Changed Code

- `src/testing/index.ts`: `isolateSessionEnvironment()` also removes `SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`, every `ORCA_*`, `CMUX_CLI_COMMAND` and the upper-case `NPM_CONFIG_REGISTRY`.
- `src/testing/isolate-user-config.ts`: restores the environment and removes the temporary config directory in Vitest's `afterAll` instead of `process.once('exit')`, which does not run in fork workers (every test file leaked a directory).
- `src/testing/isolate-config.test.ts`: the cleared list and the `afterAll` hook are pinned. `vitest.config.ts` of the core: `hookTimeout: 30000`.
- `src/restore-points.test.ts`: neutral task ID and branch fixtures.

## Checked Documentation

- Updated: `docs/development.md` and `docs/plugins.md` (the cleared variables, the `afterAll` cleanup).
- No command, flag, output shape or schema changes; the CLI is untouched.

## Decision

Test-only change. No user-visible behaviour, JSON shape or exit code changes, so no CHANGELOG line and no schema or Skill change.

## Reviewer

- Authoring check, 2026-11-27: `pnpm validate` passes; the suite also passes with `SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`, `ORCA_*`, `CMUX_CLI_COMMAND` and `NPM_CONFIG_REGISTRY` set on the host, without a Git identity, and leaves no `chora-config-home-*` directory behind.
- Independent documentation review, 2026-11-27: PASS, no must-fix. `docs/development.md` and `docs/plugins.md` name exactly the variables of the `isolateSessionEnvironment()` pattern and the `afterAll` cleanup of the setup file; the published `testing` entry stays free of a test framework.
