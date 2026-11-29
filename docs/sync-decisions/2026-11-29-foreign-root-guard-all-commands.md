# Docs Sync Decision: the foreign-root guard covers every command

## Changed Code

- `src/paths.ts`: new `guardedRoot(root?)`, the one resolution a command uses (resolve, then `rootStorage`). `rootStorage` now refuses a root with a hidden directory that holds a `config.yaml` and a `repos.yaml` and is none of the identity's own directories when the own directory is missing (as before) and when it exists (new: ambiguous root, `VALIDATION_ERROR` naming both directories and how to resolve it).
- `src/index.ts`: `rootFrom` calls `guardedRoot`, so every command that reads or writes a root, the `hooks` commands and the command run logs included, is refused before it touches anything.
- `src/hooks-store.ts`: `hookStore` calls `rootStorage`, so no Hook record, claim, lock or operation path can be built for another product's root even by a caller that bypasses the command layer.
- `src/hooks-config.ts`: comment only. `src/testing/isolate-user-config.ts`, `src/restore-points.test.ts`: wording only.
- Tests: `src/root-foreign-commands.test.ts` (every command and every `hooks` subcommand, core identity against a profile identity and back; refusal and a byte-and-mtime identical tree) and `src/root-foreign.test.ts`.
- `.github/workflows/release.yml`: header comment only; the workflow's behavior is unchanged.

## Checked Documentation

- Updated: `docs/cli-contract.md` (the foreign-root paragraph lists the guarded commands and those that never read a root), `docs/releasing.md` and the `release.yml` header (first release manually without provenance, later releases through the workflow), `docs/operations.md` and `docs/json-schemas/manifest.schema.json` (no references to earlier releases), `docs/manifest-schema.md`, `examples/` and two tests (neutral example paths), the 2026-11-24 and 2026-11-28 sync decisions (wording), `CHANGELOG.md`.
- Checked and current: `README.md`, `skills/chora/SKILL.md`, `docs/architecture.md`, `docs/acceptance.md`; no command, flag, output shape or exit code changed.

## Decision

Unreleased core 0.1.0. The guard of the previous change stops at the commands that call `rootPaths`; the `hooks` commands built their paths from the root directly and bypassed it. The guard now sits at the point where every command resolves its root and again at the Hook store. `plugins list`, `update`, `skill`, `hooks inspect`, `acceptance evaluate` and the removed `deps` commands never read a root and stay unaffected. No JSON shape changes.

A root is treated as another product's only when a hidden directory holds both a `config.yaml` and a `repos.yaml`. `init` always writes both, so every root config directory has both, while a tool directory such as `.continue/` with only a `config.yaml`, in a project or home directory, would otherwise make a root refuse every command.

## Reviewer

- Authoring check, 2026-11-29: `pnpm validate` of the core.
- Independent read-only review, 2026-11-29: no hole in the guard (every command resolves its root through `guardedRoot`, every Hook path through `hookStore`); the table test fails for a command without a row. Its two findings, wording in this record and the unscanned history of an export parent, were fixed before commit.
