# Development

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the contribution workflow. This page describes how the repository is organised and how its checks work. Node.js 22 or newer is required.

## Layout

| Path | Contents |
| --- | --- |
| `src/` | the CLI, the library, the plugin API (`plugin-api.ts`) and the test helpers (`testing/`); tests sit next to the code as `*.test.ts` |
| `src/identity.ts` | the single definition of the product identity (CLI name, display name, package name, legacy names, default root, launch.yaml key prefix) |
| `dist/` | build output; the package `exports` are `.` (CLI and distribution API), `./plugin` (plugin API) and `./testing` (test helpers) |
| `docs/` | contracts, architecture, operations, hook and plugin guides, and JSON Schemas (`docs/json-schemas/`) |
| `skills/chora/` | the Skill that teaches an agent to operate the installed CLI; shipped in the npm package |
| `scripts/` | `docs-check.mjs`, `validate-skill.mjs`, `sync-skill-version.mjs`, `check-changelog.mjs`, `rename.mjs` (see [Renaming the product](#renaming-the-product)) and the package `postinstall.mjs` |
| `examples/`, `fixtures/` | configuration examples and acceptance fixtures |
| `.github/` | CI, release workflow, issue and pull request templates |

The core bundles no plugin. Its provider and launcher code paths are tested with the fixtures of `@reunion-labs/chora/testing` (`fakeCheckoutProvider`, `fakeTerminalLauncher`, `fakePlugin`), never with a real plugin. A test (`plugin-boundaries.test.ts`) fails if a core source file imports a plugin or a scoped package.

## Scripts

| Script | Purpose |
| --- | --- |
| `pnpm dev <args>` | run the CLI from source with `tsx` |
| `pnpm typecheck` | type-check without emitting |
| `pnpm docs:check` | documentation sync check (see below); also runs `name:check` first, so extra arguments such as `--base <ref>` reach the sync check: `pnpm --filter @reunion-labs/chora docs:check -- --base <ref>` |
| `pnpm skill:check` | validate `skills/chora/` and its version against `package.json` |
| `pnpm changelog:check` | `CHANGELOG.md` has a section for the package version |
| `pnpm name:check` | fail if a name other than the configured identity appears where it should not |
| `pnpm test` / `pnpm test:coverage` | Vitest, without and with the coverage thresholds |
| `pnpm build` | compile to `dist/` |
| `pnpm validate` | typecheck, docs:check, skill:check, changelog:check, test, test:coverage, build, in this order |

Install with `corepack enable && pnpm install --frozen-lockfile`.

`package.json` also carries the registry metadata that `npm publish --provenance` needs: `repository.url` (it must match the GitHub repository that runs the release workflow), `homepage` and `bugs`. CI (`.github/workflows/ci.yml`) runs `pnpm validate`, then checks the packed file list with `npm pack --dry-run --json --ignore-scripts` (the build is already done, and `prepack` would mix its output into the JSON), and scans the history for secrets with a pinned, checksum-verified gitleaks CLI (see [releasing](releasing.md)).

## Test isolation

Tests must never touch real user data. Each test creates a temporary agent root, a temporary `HOME`, and temporary config directories, and passes them explicitly. Git repositories used by lifecycle tests are created in temporary directories, and external tools (terminals, plugin binaries) are replaced by fake executables on a controlled `PATH`.

Every test file also starts through one shared Vitest setup file, `src/testing/isolate-user-config.ts` (`setupFiles` of each package's `vitest.config.ts`). It calls `isolateSessionEnvironment()`, which removes proxy variables in both cases and `NODE_USE_ENV_PROXY` (Node prints proxy warnings to the stderr that tests assert on), injected Git configuration (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT` and its `GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>` pairs), host session variables that change what the code detects (`SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`, every `ORCA_*`, `CMUX_CLI_COMMAND` and the upper-case `NPM_CONFIG_REGISTRY`) and every variable with a product environment prefix (`CHORA_`, the prefixes of the default identity's legacy names and the extra prefixes it is given) and sets `NO_PROXY=*` and `no_proxy=*`, then `isolateTemporaryDirectory()`, which sets `TMPDIR` to its `realpath` once per file (a `TMPDIR` behind a symlink, the macOS default, otherwise makes the paths a test builds differ from the ones Git and child processes report), and then `isolateUserConfig()`, which gives the file an empty temporary user config directory and sets the config-home variable of every prefix; a package whose tests run with an identity of another name lists that identity's prefixes (comma separated) in `ISOLATE_EXTRA_ENV_PREFIXES`, the `test.env` of its vitest config, and the same setup file clears and isolates them too; all three are undone, and the directory removed, in the Vitest `afterAll` of the file (not at process exit, which does not run in every worker). `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM` and `GIT_AUTHOR_*`/`GIT_COMMITTER_*` stay, because CI and release workers use them for the fixture identity; a test sets any variable it needs itself. The setup does not handle preload injections such as `LD_PRELOAD` (rerun with `env -u LD_PRELOAD`), and commands that run outside Vitest do not get it, so the clean environment below is still the reference.

Run the suite in a clean environment: a fresh `HOME` with only a Git identity and no session, IDE or SSH variables. Several tests start the CLI, Git and fake executables, and variables inherited from a developer session change their results.

```bash
home=$(mktemp -d)
printf '[user]\n\tname = Test Runner\n\temail = test-runner@example.invalid\n[init]\n\tdefaultBranch = main\n' > "$home/.gitconfig"
env -i HOME="$home" PATH="$PATH" LANG=C.UTF-8 TERM=xterm TMPDIR=/tmp pnpm validate
```

Vitest runs with one or two file workers and a 30 second test timeout because lifecycle suites create many temporary repositories and subprocesses. Do not raise the worker count or timeout to hide a slow test; investigate it. JSON contract tests validate real command output against the checked-in schemas with a pinned `ajv` dev dependency, rather than hand-written field assertions.

## Coverage and `c8 ignore` policy

Thresholds are 100% for statements, branches, functions and lines on every file under `src/` except test files and `src/types.ts`. Prefer a real test, including failure paths and exit codes. A `/* c8 ignore */` directive is reserved for code that depends on how the CLI is started (the direct-entry guards of the bin, the worker and the index) or a defensive branch tests cannot reach. Each one carries an inline comment that says why, and a justification in the pull request description.

## Documentation and Skill sync

Every production source file is mapped to the documents that describe it in `scripts/docs-check.mjs`. When a mapped file changes, `pnpm docs:check` requires the mapped documents to change in the same change. The alternative is a reviewed decision file under `docs/sync-decisions/*.md` with the sections `## Changed Code`, `## Checked Documentation`, `## Decision` and `## Reviewer`, which a maintainer adds only for a change that truly needs no documentation edit. Version-only `package.json` changes are exempt. Keep command behaviour in `docs/cli-contract.md`, output shapes in `docs/json-schemas/`, and the agent-facing workflow in `skills/chora/`.

`skills/chora/references/lifecycle-hooks.md` is a byte copy of `docs/lifecycle-hooks.md`: copy the file over after editing it, because `docs:check` fails while they differ. `skill:check` enforces that the Skill's `metadata.version` equals the package `version`; `pnpm sync:skill-version` writes it. Never edit it by hand.

### Documentation sync mapping

| Changed path | Required documentation |
| --- | --- |
| `src/update.ts`, `src/update-store.ts`, `src/worker.ts`, `src/worker-command.ts`, `src/launcher.ts` | `README.md`, `docs/cli-contract.md`, `docs/auto-update.md`, `docs/acceptance.md`, `docs/json-schemas/update-result.schema.json`, `docs/json-schemas/update-result.example.json`, the bundled Skill |
| `src/index.ts`, `src/config.ts`, `src/repo-pull.ts`, `src/business.ts` | `docs/cli-contract.md`, `README.md`, `skills/chora/SKILL.md`, and the schemas `config-result`, `business-registry`, `start-result`, `add-repo-result`, `doctor-result`, `business-add-result`, `business-list-result`, `business-show-result` |
| `src/plugin-api.ts`, `src/plugins.ts`, `src/checkout-providers.ts`, `src/distribution.ts`, `src/testing/**` | `docs/plugins.md`, `docs/cli-contract.md`, `docs/architecture.md`, `README.md`, the bundled Skill, and the schemas `plugins-list-result`, `plugins-config`, `doctor-result` |
| `src/open.ts`, `src/ide-open.ts`, `src/terminals.ts`, `src/terminal-launchers.ts`, `src/agents.ts`, `src/user-config.ts`, `src/cmux.ts` | `docs/cli-contract.md`, `docs/remote-open.md`, `README.md`, the bundled Skill, `docs/acceptance.md`, `docs/json-schemas/open-result.schema.json` |
| `src/repo-layout.ts` | `README.md`, `docs/cli-contract.md`, `docs/context.md`, `docs/manifest-schema.md`, `docs/architecture.md`, `docs/operations.md`, `docs/acceptance.md`, the bundled Skill, and the schemas `manifest`, `status-result` |
| `src/templates.ts` | `docs/context.md`, the bundled Skill |
| `src/personal-prompt.ts` | `README.md`, `docs/cli-contract.md`, `docs/context.md`, `docs/manifest-schema.md`, `docs/architecture.md`, `docs/operations.md`, `docs/acceptance.md`, the bundled Skill, and the schemas `prompt-result`, `manifest` |
| `src/manifest.ts`, `src/types.ts` | `docs/manifest-schema.md`, `docs/json-schemas/manifest.schema.json` |
| `src/task.ts`, `src/child.ts`, `src/task-relations.ts`, `src/doctor.ts`, `src/task-resolver.ts`, `src/cache.ts`, `src/init.ts`, `src/registry.ts`, `src/paths.ts`, `src/reclaim.ts`, `src/materialization.ts`, `src/worktree.ts`, `src/git-state.ts` | `docs/architecture.md`, `docs/operations.md`, and the schemas `start-result`, `end-result`, `business-registry`, `status-result`, `doctor-result`, `add-repo-result` |
| `src/pool-*.ts`, `src/base-ref.ts` | `README.md`, `docs/cli-contract.md`, `docs/architecture.md`, `docs/operations.md`, `docs/acceptance.md`, the bundled Skill, and the schemas `pool-status-result`, `pool-fill-result`, `pool-prune-result`, `pool-set-result`, `start-result`, `add-repo-result` |
| `src/deps.ts`, `src/git-baseline.ts`, `src/node-version.ts` | `docs/cli-contract.md`, `docs/operations.md`, the bundled Skill, and the schemas `deps-status`, `deps-job-result` |
| `src/acceptance.ts`, `fixtures/` | `docs/acceptance.md`, the bundled Skill |
| `src/skill.ts`, `src/postinstall.ts`, `scripts/postinstall.mjs` | `docs/cli-contract.md`, the bundled Skill |
| `src/remote-*.ts` (tests exempt) | `docs/remote-open.md`, `docs/cli-contract.md`, the bundled Skill, and the schemas `remote-open-data`, `remote-open-error` |
| `src/identity.ts`, `scripts/rename.mjs` | `docs/architecture.md`, `docs/development.md` |
| `src/hooks*.ts` (tests exempt) | `docs/lifecycle-hooks.md` and its byte copy `skills/<name>/references/lifecycle-hooks.md` |
| `package.json`, `tsconfig.json`, `vitest.config.ts`, `AGENTS.md` | `docs/development.md`, `docs/acceptance.md` |
| `scripts/sync-skill-version.mjs`, `scripts/validate-skill.mjs`, `scripts/check-changelog.mjs` | `docs/development.md`, `docs/acceptance.md` |

## Renaming the product

The product name lives in `DEFAULT_IDENTITY` (`src/identity.ts`) and nowhere else in the code; everything else follows it. To change the name in one step, run in the repository root:

```bash
node scripts/rename.mjs --to <new-name> [--display "<Display Name>"] [--package <npm-name>] [--keep-legacy] [--dry-run]
```

It rewrites `DEFAULT_IDENTITY` (the old name moves into `legacyNames` only with `--keep-legacy`), the `name` and `bin` of `package.json`, the skill directory `skills/<name>/` and its frontmatter, every file or directory name that carries the old name, and every occurrence of the old CLI name, display name, PascalCase name, environment prefix and package name in all text files (word-boundary aware; never `node_modules`, `dist`, `coverage` or `.git`). Module specifiers of the package (`from 'name'`, `from 'name/plugin'`, `import('name/testing')`, `require`, `vi.mock`, a `"name": "workspace:*"` dependency entry and `name/<export>` for every subpath in `exports`) become the new `--package` name instead of the CLI name when the two differ. A region opened with a begin marker and never closed is reported as a warning during a rename and fails `--check`; a line that names both markers opens no region. `--dry-run` reports the plan without writing.

`node scripts/rename.mjs --check [--also <name>]...` (part of `pnpm docs:check`, and `pnpm name:check` on its own) changes nothing and fails when a name other than the current identity is still used: the identity's `legacyNames` and every `--also <name>` are looked for, and `package.json`, the skill directory and its frontmatter must agree with the identity. Intentional mentions are protected in `scripts/rename-allowlist.json` (`files`: exact paths, `dir/` prefixes or `*` globs, neither rewritten nor reported), by a `rename:keep` marker on a line, or between `rename:keep-begin` and `rename:keep-end` (the two kinds of marker protect the legacy names, in every spelling, and nothing else: the current name on a kept line is still rewritten by a rename, so none is left behind). The `legacyFiles` list names files, such as the identity tests, that may spell a legacy name (`--check` skips them) but still follow a rename of the current name. A scoped package that merely starts with the old package name (`@scope/name-plugin`) is not rewritten. Finish every rename with `pnpm validate`.

## Compatibility with legacy names

The default identity has no legacy name. The mechanism (environment variables, the root storage directory, the repository hook file and the user config directory read under earlier names) stays for a future rename, covered by tests with a fixture identity (`identity*.test.ts`, `launch-identity.test.ts`, `update-identity.test.ts`). Do not write new data under legacy names. Existing CLI flags, JSON result shapes, manifests, registries, generated workspace files and agent workflows keep working unless a change documents the break and its migration. A breaking change to the plugin API bumps `PLUGIN_API_VERSION` and the package major version.
