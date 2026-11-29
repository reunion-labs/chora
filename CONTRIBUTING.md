# Contributing to Chora

Thanks for helping. This guide covers setup, the quality gates and the rules every change follows.

## Setup

Requirements: Node.js 22 and pnpm (through Corepack).

```bash
corepack enable
pnpm install
pnpm dev --root /tmp/chora-root init --json   # run from source against a throwaway root
```

Never point development or tests at your real agent root.

## Gates

```bash
pnpm validate
```

`pnpm validate` runs, in order (`name:check`, which fails when a stale product name remains in sources, docs or the skill, runs as part of `docs:check`):

| Script | Checks |
| --- | --- |
| `typecheck` | `tsc --noEmit` |
| `docs:check` | docs, JSON schemas, skill and package metadata agree with the code; also runs `name:check` |
| `skill:check` | the bundled skill in `skills/chora/` is valid and its version matches `package.json` |
| `changelog:check` | `CHANGELOG.md` has a section for the `package.json` version |
| `test` | Vitest suite |
| `test:coverage` | 100% statements, branches, functions and lines |
| `build` | production build into `dist/` |

CI runs the same gate on Linux with Node 22, checks the packed file list, and scans the history for secrets with the pinned gitleaks CLI (no licence needed). You can run the same scan locally with `gitleaks detect --redact`.

## Coding rules

- Commands are non-interactive by default, support `--json`, return stable exit codes, and return structured errors another agent can act on.
- Keep modules in `src/` small; prefer a new module over growing a command file.
- All subprocesses (Git and others) go through the command runner helpers. Do not call `child_process` directly.
- Mutating lifecycle commands are idempotent or offer `--dry-run`.
- Preserve compatibility by default: existing flags, JSON shapes, manifests, registries and generated files keep working. A breaking change needs an explicit maintainer decision, a CHANGELOG entry and a migration note.
- A behaviour change updates, in the same pull request: `docs/cli-contract.md`, the JSON schema in `docs/json-schemas/` for any new or changed output shape, and the bundled skill in `skills/chora/`. Run `pnpm docs:check` and `pnpm skill:check`.
- Tests use temporary roots and a temporary `HOME` and config directory. They must not read or write real user data.
- Coverage stays at 100%. Add a `c8 ignore` directive only for a defensive path that cannot be reached from a test, with an inline comment saying why and a justification in the pull request description. Prefer a real test.

## Adding a plugin extension point

The plugin API is versioned and small on purpose. To add an extension point:

1. Propose it in an issue first: what core code it replaces, and why a plugin (not a built-in) is right.
2. Define the interface in the plugin API module and export only the helpers plugins need. Plugins may import nothing else from core; a test scans plugin imports to enforce this.
3. Route the core code path through the interface, with a built-in implementation going through the same interface where possible.
4. Define behaviour for a missing plugin (read-only commands keep working, mutating commands fail with `CONFIG_ERROR` and a `details` object naming what is missing) and for id clashes.
5. Extend `plugins list` output and its schema, add the loading rules to `docs/plugins.md`, and cover every branch with tests.
6. A breaking change to the API bumps `PLUGIN_API_VERSION` and the core major version.

## Commits and pull requests

- Branch from `main`; keep each pull request to one logical change.
- Write imperative commit subjects (`Add plugins list command`), under about 72 characters, with context in the body. Conventional Commit prefixes are welcome but not required.
- Fill in the pull request template: what changed, why, how it was validated, and any compatibility or documentation impact.
- CI must pass on the latest revision. Maintainers merge; squash merging is the default.
- Do not bump `version` in `package.json`; releases are prepared by maintainers (see [docs/releasing.md](docs/releasing.md)).

## Changelog

Every user-visible change edits [CHANGELOG.md](CHANGELOG.md) under `## Unreleased` in the same pull request, using the headings Added, Changed, Fixed, Removed and Security. Purely internal changes (tests, refactors, CI) do not need an entry.

## Conduct

Be respectful and assume good faith. Maintainers may remove comments or contributions that are abusive.

## Security

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).
