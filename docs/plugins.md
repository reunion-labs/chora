# Plugins

The core loads plugins through one small, versioned API. A plugin is an ES module that exports a plugin object; the core validates it, records the result and reports it with `plugins list`. This guide is the contract for plugin authors and distribution maintainers. The generic machinery (API version, discovery, loading, compatibility, errors, `plugins list`, `doctor`) comes with two extension points, the [checkout provider](#checkout-providers) and the [terminal launcher](#terminal-launchers); further extension points are added to the interface by later core versions as optional members, so a plugin written now stays valid.

## API version

`PLUGIN_API_VERSION` is `1`. A plugin declares `apiVersion: 1`; any other value fails to load with `incompatible-api`. A breaking change to the plugin API bumps the version and the core major version.

`@reunion-labs/chora/plugin` (the module `src/plugin-api.ts`) is the only part of the core a plugin may import; `@reunion-labs/chora/testing` may be used in plugin tests (see [Testing a plugin](#testing-a-plugin)). It exports:

- the `Plugin`, `DistributionProfile`, `DistributionText` and `PluginExport` types, `PLUGIN_API_VERSION`, the checkout provider types (`CheckoutProvider`, `CheckoutPlan`, `CheckoutCliOption`, `CheckoutDoctorCheck`, `CheckoutRepoContext`, `CheckoutSourceContext`, `CheckoutRestore`) and the terminal launcher types (`TerminalLauncher`, `TerminalLaunchContext`, `TerminalLaunchOutcome`, `TerminalModeResolution`, `TerminalRunner`, `TerminalMode`, `UserConfigEnv`);
- the error constructors (`validationError`, `blockingError`, `configError`, `gitError`, `unexpectedError`) and `CliError`;
- `z` (zod, for provider schemas) and the manifest types `ManifestRepo`, `RepoRegistryEntry`, `ResolvedRepoSource`;
- the command runner (`run`, `git`, `RunOptions`, `RunResult`), `rewrittenRemoteUrl`, `defaultUserConfigEnv` and executable resolution (`makeExecutableProbe`, `resolveExecutable`, `ExecutableProbe`): all subprocess work goes through the runner;
- the identity and distribution getters (`DEFAULT_IDENTITY`, `ProductIdentity`, `cliName`, `currentIdentity`, `currentNames`, `displayName`, `getDistribution`, `productEnv`, `readProductEnv`).

## The plugin object

```ts
interface Plugin {
  apiVersion: 1;
  name: string;            // unique across all loaded plugins; normally the npm package name
  version: string;
  coreRange?: string;      // semver range over the core version; default: any core with this API version
  profile?: { identity: ProductIdentity; text?: DistributionText };   // bundled plugins only; at most one
  checkoutProviders?: CheckoutProvider[];    // extra checkout types next to the built-in `full`
  terminalLaunchers?: TerminalLauncher[];    // extra `open --terminal <id>` launchers next to the built-in cmux
}
```

The module's `default` export is either the plugin object or a factory `(config) => Plugin | Promise<Plugin>`. A factory receives the `config` mapping of its `plugins.yaml` entry (`{}` when absent) and is what makes configuration possible; bundled plugins are plain objects.

```js
// chora-plugin-example.mjs
export default (config) => ({ apiVersion: 1, name: 'chora-plugin-example', version: '1.0.0', coreRange: '>=0.1.0 <1' });
```

## Discovery and loading

1. **Bundled plugins.** A distribution passes them, statically and ordered, to `runDistribution({ packageRoot, identity?, plugins?, argv? })` (or `setDistribution({ plugins })`; see [Distributions](#distributions)). The core bundles none: without a `plugins` list the distribution context has no plugins. This is the only way to supply a `profile`. When a bundled plugin carries a profile and the distribution passes no explicit `identity`, the profile's identity becomes the distribution identity; the identity is applied when the distribution context is set, before anything reads it. An explicit `identity` wins over a profile. At most one plugin may carry a profile; a second one fails with `duplicate`.
2. **Configured plugins.** `<root>/<root config dir>/plugins.yaml` (for example `.chora/plugins.yaml`; the directory follows the root's storage slug, see [Architecture](architecture.md)):

   ```yaml
   schema_version: 1
   plugins:
     - module: chora-plugin-example     # package name or absolute path to an ES module file
       enabled: true              # default true; false skips the entry (it is not listed)
       config: {}                 # passed to a factory export
   ```

   A package name is resolved from the core installation (`createRequire`, so the package must be resolvable through a `require`-reachable entry such as `main` or an `exports` `default`/`require` condition) and an absolute path is imported as is. Nothing is scanned in `node_modules`; nothing loads that is not listed. A missing file means no configured plugins. Schema: [`plugins-config.schema.json`](json-schemas/plugins-config.schema.json).

The root used for loading is resolved before commands are registered: `--root <path>` or `--root=<path>` pre-scanned from the arguments (the last one wins; arguments after `--` are ignored), else the root environment variable, else the default root.

Load order is bundled plugins in the order given, then `plugins.yaml` entries in file order. The core's built-in behaviour is never replaced.

## Profile identity

The `identity` of a bundled profile is the `ProductIdentity` the whole core derives its names from:

```ts
interface ProductIdentity {
  name: string;                 // CLI name, skill name, user-config directory and storage slug
  displayName: string;
  packageName: string;          // npm package of the self-updater, `@scope/name` or `name`
  legacyNames: readonly string[];  // earlier names whose conventions are still read; [] for none
  defaultRoot?: string;         // default agent root, a `~/...` path; default `~/<name>`
  remoteKeyPrefix?: string;     // `[a-z][a-z0-9_]*`; see below
}
```

`defaultRoot` and `remoteKeyPrefix` are optional additions to API version 1 (a profile written before they existed stays valid): without `defaultRoot` the agent root defaults to `~/<name>` (`~/chora` for the core's own identity), and a present value that is not a `~/...` path, like a malformed `remoteKeyPrefix`, makes the profile `invalid-export`. With a `remoteKeyPrefix` such as `old_tool`, `launch.yaml` v2 remote targets accept `old_tool_root` and `old_tool_executable` as their primary keys next to the neutral `task_root` and `executable` (at most one of each pair), and messages and hints name the prefixed keys; without it only the neutral keys exist. See [Remote open](remote-open.md).

## Profile text

A bundled profile may word two fragments of the generated task files (`AGENTS.md`, `context/current-task.md`, the Cursor rule) and of the `--no-repos` messages. Both members are optional; a member left out keeps the core default.

```ts
interface DistributionText {
  nonCodeArtifacts?: string[];   // kinds of non-code work; at least one, each non-empty. Default ['Prompt', 'configuration']
  cursorOnlyNotice?: string;     // non-empty. Default 'This workspace supports Cursor only.'
}
```

`nonCodeArtifacts` is rendered in the repository-free surfaces as `A, B, and other non-code work` (`A and other non-code work` for one entry), `A and B drafts` (`A, B and C drafts` for three), `A/B drafts`, and in the `--no-repos` help text and the start hint as `A/B-only work`. `cursorOnlyNotice` is the sentence added to the `AGENTS.md` and the Cursor rule of a task that has a `dangerously-cursor-source` repository. A distribution changing these strings changes the files it generates for new and existing tasks (doctor reports the difference as content drift), so a distribution that already shipped task files sets them to its established text. The distribution context carries the resolved wording as `getDistribution().text`.

## Distributions

A distribution is a package that wraps the core: it picks the identity, the package root (where `package.json`, `skills/<name>/` and the update store `.updates` live) and the bundled plugins, and exposes one `bin`. The core never infers who it is from its own file location, except for the default context (the core package itself, `DEFAULT_IDENTITY`, no plugins).

```ts
import { runDistribution } from '@reunion-labs/chora';
await runDistribution({ packageRoot, plugins: [profilePlugin, otherPlugin], argv: process.argv });
```

`runDistribution` sets the process-wide context (`setDistribution`, also exported) and runs the launcher, which resolves the active generation under `<packageRoot>/.updates`, imports its entry and runs the CLI. A generation is a different file tree with its own module instances, and a worker is a different process, so **a distribution establishes itself in every entry it ships** instead of handing anything over. A distribution package provides these files (the core's own `dist/` is the default distribution and provides all of them):

| File | Contract |
| --- | --- |
| `bin` → `dist/launcher.js` | establishes the distribution, then calls `launch()` (or `runDistribution`). |
| `dist/index.js` | establishes the distribution, exports `runCli(argv)`; run directly (`node dist/index.js --version`) it runs the CLI, which the updater uses to read a generation back. |
| `dist/update.js` | establishes the distribution, exports `scheduleUpdate(argv, root)`. |
| `dist/worker.js` | establishes the distribution, then calls `runWorker(process.argv.slice(2))`. |
| `scripts/postinstall.mjs` → `dist/postinstall.js` | a global install only: establishes the distribution, then runs `runPostinstall()`. |

Every detached process the core starts is a **worker** and runs through `<packageRoot>/dist/worker.js` of the distribution that started it: `update` (the background update check and install), `pool <root> <repo>` (a worktree pool refill) and `hooks <root> <run id>` (an asynchronous or queued Hook run). `workerCommand(kind)` builds the command from the current distribution's package root (the source tree under test runs `src/worker.ts` through `tsx` instead). So a worker sees the same identity, package root and bundled plugins as its parent without any environment variable. `node dist/worker.js describe` prints that distribution as JSON (`identity`, `packageRoot`, `version`, `plugins`), which a distribution test can use to check its entry. A distribution that lacks `dist/worker.js` cannot run the update, pool or Hook workers.

## Validation and compatibility

A plugin is checked in this order; the first failure wins and the plugin is not loaded:

1. it is an object with a non-empty string `name` and `version` (else `invalid-export`);
2. `apiVersion` equals `1` (else `incompatible-api`);
3. `coreRange`, when present, is a valid semver range (else `invalid-export`) that contains the running core version, evaluated with `includePrerelease` (else `incompatible-core`). The core version is the core package's `package.json` version, tracked separately from the distribution version even though they are equal today;
4. `profile`, when present, comes from a bundled plugin (else `profile-not-bundled`) and carries a valid identity and, when `text` is present, a valid text (else `invalid-export`; see [Profile text](#profile-text));
5. every member of every entry of `checkoutProviders` and `terminalLaunchers` is present and of the right type (else `invalid-export`): for a provider the non-empty strings `type` and `runtimeKey`, the string `agentsRule`, the boolean `usesMirror`, the schemas `registrySchema` and `runtimeSchema` (objects with `parse` and `safeParse`), every function member (`normalize`, `merge`, `equals`, `buildRuntime`, `readPlan`, `resolveSource`, `checkSource`, `preflight`, `provision`, `isHealthy`, `doctorChecks`, `contextLines`, `hookDirectories`) and `cli`, whose `options` is a list of `{ flags, description }` strings (`flags` needs a long form such as `--name <value>`; a short form must be one character) and whose `fromOptions` is a function, and, when `restore` is present, an object whose `cloneStep`, `clone` and `checkoutBranch` are functions on a provider whose `usesMirror` is `false` (a `restore` on a mirror-based provider is refused with `restore needs usesMirror to be false (it describes how to recreate a standalone clone)`), and a `label`, when present, that is a non-empty string (else `restore.label must be a non-empty string`); for a launcher the non-empty strings `id` and `resultKey`, a finite number or nothing for `resultOrder`, and the functions `available`, `resolveMode` and `launch`;
6. the name is not already loaded, at most one profile is loaded, no checkout type is provided twice, inside one plugin or across plugins, or is one the core reserves (`full`, `worktree` and `dangerously-cursor-source`), no `runtimeKey` is provided twice or is reserved by the core, no `business add` flag of a provider repeats (inside one plugin or across plugins) or collides with a flag of the core, no terminal launcher `id` is provided twice or is the id of a built-in terminal (any platform) or of the built-in cmux launcher, and no launcher `resultKey` is provided twice or is a key of the `open` result (else `duplicate`; a clash fails the later plugin as a whole).

The reserved `runtimeKey`s are the keys of a repository in `status` (`path`, `logicalPath`, `branch`, `head`, `dirty`, `origin`, `source`, `materialization`, `sourceBranch`, `checkout`, `businesses`, `runtime`, `lastFetch`) and the keys the core writes into a manifest repository's `runtime` (`businesses`, `checkout`, `materialization`), plus `__proto__`; they are defined once in `src/reserved-names.ts`, which `status` and the manifest builder are typed against, so a key the core adds later is reserved with it. The flags a provider may not take are the core's: the program's (`--root`, `--json`, `--no-auto-update`, `--log-dir`, `--version`/`-V`), `business add`'s own (`--repo`, `--checkout`) and `--help`/`-h`. A flag claims its long and short form and the option key it parses to (`--auto-update` collides with `--no-auto-update`, `--sparo-profile` with `--sparoProfile`).

The core reads everything a plugin hands over once, and keeps a **frozen snapshot**: a getter is read exactly once, methods (own or inherited from a class) are bound to the plugin's own object, plain nested objects and arrays are copied, and schemas and class instances held as members are kept as they are. A plugin that changes its object after loading, or whose getter answers differently the second time, therefore cannot change what the core uses. `cli` and `restore` are snapshotted as nested contract objects whatever their prototype: the core keeps a frozen copy of each, with the functions bound to the object that held them, like the provider itself. A getter that throws while the core reads the plugin fails the plugin as `invalid-export`; a plugin can never crash the CLI while loading or while registering its `business add` flags (a plugin whose flags the parser rejects is marked failed, with `invalid-export`, and the command line is built without it).

Plugin packages should also declare a `peerDependencies` range on the core for their package manager; the runtime check above is authoritative.

## Error model

No new error codes. A load or validation failure is a `CONFIG_ERROR` (exit code 3) with `details: { plugin, module, reason }`, where `plugin` is the plugin name when known (else the module spec or `bundled[<index>]`, `null` for an invalid `plugins.yaml`), `module` is the package name or absolute path (`null` for bundled plugins, the file path for an invalid `plugins.yaml`) and `reason` is one of:

| reason | meaning |
| --- | --- |
| `not-found` | the module path does not exist or the package cannot be resolved from the core installation |
| `invalid-export` | the module failed to load, has no object or factory default export, the factory threw (any value: a non-`Error` is described, never rethrown), a member could not be read, the shape is wrong (including a missing or mistyped member of a provider or launcher), `coreRange`/`profile` is malformed, or the plugin's CLI options could not be registered |
| `duplicate` | name already loaded, a second profile, a checkout type that the core reserves or that is already provided, a `runtimeKey` that is reserved or already provided, a CLI flag that collides with a core flag or another plugin's, or a terminal launcher id or result key that is built in or already provided |
| `incompatible-api` | `apiVersion` is not `1` |
| `incompatible-core` | `coreRange` does not contain the running core version |
| `profile-not-bundled` | a `plugins.yaml` plugin carries a `profile` |
| `invalid-config` | `plugins.yaml` does not parse or violates its schema |

One bad plugin never hides the others: every plugin is attempted and each result recorded. **Every command except `plugins`, `doctor` and `update` fails closed** when any plugin failed: it prints the first failure and exits 3 before doing anything. `plugins list` and `doctor` report failures as data; `update` (every subcommand) still runs, because a release that fixes a broken plugin has to be installable and an interrupted update recoverable. The gate is Commander's `preAction` hook, so it acts on what Commander actually parsed, never on the raw arguments: a command line that ends in a help screen (`<command> --help`, `-h`, `help [<command>]`) or `--version` never reaches an action and so is never refused, while a `-h` or `--help` that is the value of an option (`prompt set --text -h`, `start x --goal --help`) belongs to that option, the command is a real invocation and is refused with the rest.

For code that calls into a plugin, `wrapPluginError(plugin, error)` (in `src/plugins.ts`) keeps core errors unchanged and wraps anything else, whatever it is (a string, a value without a prototype, an `Error` whose `message` throws), as `UNEXPECTED_ERROR` (exit code 5) with `details: { plugin, cause }`.

A core error is recognised by `instanceof CliError` **or** by a brand, so the `validationError(...)` of a plugin that resolved another copy of the core (where `instanceof` fails) is still treated as a core error. The brand is the property `Symbol.for('task-workspace-cli.cli-error')` set to `true` on the error (on the prototype of `CliError`), together with a string `code`, a string `message` and a numeric `exitCode`. The key is neutral on purpose: it is part of this contract and does not follow the product name, so a rename keeps it. `isCliError(value)` (in `src/errors.ts`) is the check.

## JSON contract

`plugins list --json` is read-only: no task log, no task or root writes.

```json
{
  "ok": true,
  "command": "plugins list",
  "data": {
    "apiVersion": 1,
    "core": { "name": "chora", "version": "0.1.0" },
    "distribution": { "name": "my-distribution", "version": "1.0.0" },
    "plugins": [
      { "name": "chora-plugin-example", "version": "1.0.0", "apiVersion": 1, "source": "config", "module": "/abs/chora-plugin-example.mjs",
        "status": "loaded", "provides": { "profile": false, "checkoutProviders": [], "terminalLaunchers": [] }, "error": null }
    ]
  }
}
```

`source` is `bundled` or `config`; `status` is `loaded` or `failed`. A failed entry has `error: { code: "CONFIG_ERROR", message, details }` and `version`/`apiVersion` `null` when they were not known. `provides` lists what a plugin supplies: `profile` (boolean) `checkoutProviders` (the checkout types it provides, in provider order) and `terminalLaunchers` (the launcher ids it provides, in launcher order); both are `[]` for a failed plugin. Later core versions add further members, so consumers must ignore unknown ones. Schema: [`plugins-list-result.schema.json`](json-schemas/plugins-list-result.schema.json).

`doctor` adds one check for every plugin considered except a bundled plugin that loaded, with `category: "plugins"` and `check: "plugin:<name>"` (`pass`, or `error` with the failure message in `actual`), after all other checks. A loaded bundled plugin is part of the distribution, not of the workspace's health, so the `doctor --json` of a distribution whose bundled plugins all load has no `plugins` check at all; a bundled plugin that failed, and every configured plugin (loaded or failed), still gets one. A repo whose checkout type no loaded plugin provides adds a `checkout-provider` check (see below).

## Checkout providers

The core knows one checkout type, `full` (a worktree of the shared mirror, or the deprecated `dangerously-cursor-source`). Any other `--checkout` value, `checkout.type` in the business registry and `runtime.checkout.type` in the manifest belongs to a **checkout provider** that a plugin supplies in `checkoutProviders`. A fake provider for tests lives in `@reunion-labs/chora/testing` (`fakeCheckoutProvider`) and shows the whole shape. `full` is native and cannot be provided or overridden; neither can `worktree` and `dangerously-cursor-source`, the materialization types of the core (a restore point records `worktree` for a worktree, and a provider's `type` is also the materialization type of its repositories); a type is provided at most once across all loaded plugins.

```ts
interface CheckoutProvider {
  type: string;                   // --checkout value, checkout.type, and materialization.type of its repos
  runtimeKey: string;             // runtime[runtimeKey] in the manifest, and the field in `status`
  usesMirror: boolean;            // are its repos worktrees of the shared mirror (cache accounting)
  registrySchema: ZodType<CheckoutPlan>;   // one arm of the business registry `checkout` union
  normalize(plan): CheckoutPlan;
  merge(target, source): void;    // the same repo selected twice by one start
  equals(left, right): boolean;   // resume / add-repo compatibility
  cli: { options: { flags, description }[]; fromOptions(options): CheckoutPlan };  // `business add` flags (all repeatable)
  runtimeSchema: ZodTypeAny;      // schema of runtime[runtimeKey]
  buildRuntime(plan): unknown;    // value stored at runtime[runtimeKey]
  readPlan(runtime): CheckoutPlan;            // tolerant read back
  resolveSource({ repoName, entry, configDirName }): ResolvedRepoSource;        // the manifest source of a new repo
  checkSource({ repoName, entry, configDirName, repo }): void;                  // resume: registry still matches
  preflight({ command, repos }): void;        // before confirmation, Hooks and persistence; command is 'start' | 'add-repo' | 'restore-repo'
  provision({ repoName, repo, repoPath }): { baseSha, fetchStatus };            // create the checkout
  isHealthy({ repoName, repo, repoPath }): boolean;
  doctorChecks({ repoName, repo, repoPath }): { check, ok, failureState, category }[];
  contextLines(repo): string[];   // extra lines under the repo in AGENTS.md / context
  agentsRule: string;             // one Working Rules sentence when a task has such a repo
  hookDirectories(base, repo): Promise<string[]>;   // directories whose Hook config applies
  restore?: CheckoutRestore;      // optional: makes its repos removable and restorable (needs usesMirror: false)
}

// What `remove-repo` and `restore-repo` need from a provider whose repositories are standalone clones.
interface CheckoutRestore {
  label?: string;                          // what this kind of checkout is called in messages (the list in a refusal hint); default: the provider's type
  cloneStep(repo: ManifestRepo): string;   // one sentence of the `restore-repo --dry-run` plan: what `clone` does for this repo
  clone({ repoName, repo, repoPath }): void;       // a fresh clone of the recorded base ref at repoPath, recorded selection applied
  checkoutBranch({ repoName, repo, repoPath }, branch, sha): void;   // point `branch` at `sha` and check it out (`git checkout -B` semantics)
}
```

How the core uses a provider:

- **`business add`** gains `--checkout <type>` listing `full` and the provider types (`full or <provider type>`) and the provider's `cli.options`; an unknown type is `VALIDATION_ERROR` (`Use --checkout full or --checkout <provider type>.`). Registry parsing accepts exactly the registered arms; `normalize` and `merge` run on selection, `equals` on resume and add-repo.
- **Manifest.** A provider's repo has `runtime.checkout.type`, `runtime.materialization.type` (both `type`) and `runtime[runtimeKey]` (`runtimeSchema`); `status` carries `[runtimeKey]` for every repo of a task: the plan for a repo of that provider, `null` for the others.
- **`start` and `add-repo`**: `resolveSource` builds the source, `preflight` runs after the dry-run return and before confirmation, Hooks and any persistence (`repos` are the provider's repos, new and existing), `provision` creates the checkout where the core would create a worktree (the core records `baseSha`, the current time and `fetchStatus` as `fetch.last_status`) and `isHealthy` decides whether an existing directory can be kept. `checkSource` guards resume.
- **`remove-repo` and `restore-repo`**: when the provider has a `restore` block, its repositories can be taken out of a task and brought back; the core does everything that is plain Git and calls the provider only to create a fresh clone, to move a branch and to say what the dry run will do, and `preflight` receives the command `restore-repo` for the targets of a real restore. See [Removing and restoring a provider's repositories](#removing-and-restoring-a-providers-repositories).
- **`doctor`**: `doctorChecks` returns the provider's checks, which the core renders in the common shape and array position (after the generic repo checks).
- **Task files**: `contextLines` and `agentsRule` extend AGENTS.md and the context files; **Hooks**: `hookDirectories` selects where repository Hook configuration is read (`full` selects the root).
- **Cache accounting** (`cache inspect` and the mirror lock): `usesMirror`.

### A checkout type without a loaded provider

A manifest or business entry may name a checkout type no loaded plugin provides (for example a task created under a distribution that bundled the plugin, read by one that does not). It still parses (a generic arm keeps `checkout.type`, `materialization.type` and the rest as is), so `status`, `ls` and `end` keep working; `status` shows `checkout: { type }` and no `[runtimeKey]` field, task files render the type without provider lines, and repository Hooks of that repo are not discovered. Anything that needs the provider fails with `CONFIG_ERROR` (exit code 3), message `Checkout type '<type>' needs a plugin that is not loaded.`, `details: { checkoutType }` and a hint naming `plugins.yaml`: `start` (new or resume), `add-repo` (when the task holds such a repo or selects one), and `remove-repo` and `restore-repo` (when a target repo, or the restore point's `backend`, is such a type). `business add` with such a `--checkout` is a `VALIDATION_ERROR`, because the flag only accepts the types that are loaded. `doctor` adds one `checkout-provider` error check (`category: "plugins"`, `repo`, `checkoutType`, `actual: "not-loaded"`) per such repo and skips that repo's provider checks.

### Removing and restoring a provider's repositories

`remove-repo` and `restore-repo` ([CLI contract](cli-contract.md#remove-and-restore-repos)) take a repository out of a task and bring it back from a **restore point**, a directory under the task's `context/restore-points/<repo>/<id>/`. The core handles two kinds of checkout: a worktree of the shared mirror (type `full`) and a **standalone clone**, a repository whose `checkout.type` is a provider type and whose provider has `usesMirror: false`. A provider opts in with the optional `restore` member; without it the commands refuse the provider's repositories. Adding `restore` is additive: `PLUGIN_API_VERSION` stays `1`, and a plugin written without it stays valid.

Everything that is plain Git for a standalone clone is done by the core, so a provider does not implement it: inspecting the clone with the rules of `end` (tracked changes, untracked and protected ignored files, unfinished Git operations, submodules), treating every local branch as an unpushed candidate, recording stashes (`--force`) and the sparse-checkout file, bundling every commit the base lacks (and the stashes), renaming the clone away and reclaiming it in the background, and on restore recovering the recorded commits, HEAD, branches, stashes and sparse-checkout scope and verifying HEAD, branch and `git status` against the point. The restore point records the repository's manifest entry unchanged and `backend`: `worktree` for a worktree, otherwise the provider's `type` (so the generic `restore-point.json` and the JSON results carry a string, not an enum). The provider only supplies how to create the clone, because only it knows its tooling, and an optional name for its kind of checkout:

- `label` (optional, a non-empty string; default: the provider's `type`) is what this kind of checkout is called in messages: it is the entry of the provider in the list of supported checkouts in the hint of a refusal (see below).
- `cloneStep(repo)` returns one sentence (a non-empty string; any other result is reported as that plugin's `UNEXPECTED_ERROR`, like a result of `cli.fromOptions` that is not a plan of the provider's type), shown in the `restore-repo --dry-run` plan of a clone whose restore point had a checkout, first (after the "Resume the interrupted restore" step when an interrupted restore is resumed); the remaining steps are generic. `repo` is the manifest entry the restore point kept.
- `clone({ repoName, repo, repoPath })` (synchronous, or asynchronous and then awaited: its result type is `void | Promise<void>`) creates a fresh clone of the repository's recorded `base_ref` at `repoPath` and applies the recorded selection (`repo.runtime[runtimeKey]`). The parent directory exists and `repoPath` does not. It creates no task branch and does nothing else: the commits, branches, stashes and sparse-checkout scope are recovered by the core afterwards.
- `checkoutBranch({ repoName, repo, repoPath }, branch, sha)` (also `void | Promise<void>`, awaited) points `branch` at `sha` and checks it out with `git checkout -B` semantics, and may use the provider's own tooling when that keeps the provider's selection in step with the checkout. The core calls it once, for the branch that was checked out when the repository was removed (a detached HEAD is restored with `git checkout --detach` and does not call it); the other recorded branches are moved with `git branch -f`.

The restore sequence for a clone is therefore: `preflight` (`restore-repo`, real run only), `clone`, the bundle, when the point has one, is verified and unbundled (with a single `git fetch origin +refs/heads/*:refs/remotes/origin/*` as the fallback when a recorded commit is still missing; otherwise `GIT_CACHE_ERROR` "The recorded commits cannot be recovered in a fresh clone."), HEAD (`git checkout --detach`, else `checkoutBranch`), the other branches, the stashes (oldest first, `git stash store`), the sparse-checkout file and `git sparse-checkout reapply` when it differs from what the clone has, re-application of a kept snapshot, and verification against the point. If a step fails, whether it throws or returns a promise that rejects, the core removes only the clone it created and leaves the point restorable; the final `doctor` runs the provider's checks as for any repository. Temporary refs used while building a bundle live under the root's ref namespace (`<ref namespace>stash/<n>`, for example `refs/chora/stash/0`) and are deleted afterwards.

`preflight` is called with `command: 'restore-repo'` for the targets of a provider that has `restore`, in a real run only (not in `--dry-run`), before the check for live Hook runs and before anything is changed, so a missing required executable fails the command the way it fails `start`. A `restore-repo --dry-run` does not call it.

Refusals, made before anything changes and also in `--dry-run` (`restore-repo` makes them on the restore point's `backend`, after the state and ownership checks):

| Situation | Result |
| --- | --- |
| the checkout type is provided by a loaded plugin without `restore` | `VALIDATION_ERROR`, exit code 1: ``Repository <name> uses the <type> checkout type, which remove-repo and restore-repo do not support.``, hint `Only <list> checkouts can be removed and restored.`, where `<list>` is `worktree` followed by the label of every loaded provider that has `restore`, joined as `A and B` or `A, B and C` (for example `Only worktree and Foo checkouts can be removed and restored.`; `Only worktree checkouts can be removed and restored.` when no loaded provider has `restore`), `details: { repo, checkoutType }` |
| the checkout type is not provided by any loaded plugin | `CONFIG_ERROR`, exit code 3: ``Checkout type '<type>' needs a plugin that is not loaded.`` (see [above](#a-checkout-type-without-a-loaded-provider)) |
| the repository uses the deprecated `dangerously-cursor-source` backend | `VALIDATION_ERROR`, same hint (the list is built the same way), message ``Repository <name> uses the deprecated dangerously-cursor-source backend, which remove-repo and restore-repo do not support.`` |

The hint of both refusals names the supported kinds of checkout, so it depends on what is loaded: a distribution that bundles a provider labelled `Foo` shows `Only worktree and Foo checkouts can be removed and restored.`, and `Only worktree checkouts can be removed and restored.` is shown when no loaded provider has `restore`.

A provider whose repositories are worktrees of the shared mirror (`usesMirror: true`) cannot offer `restore`: such a plugin fails to load with `invalid-export`, because `restore` describes how to recreate a standalone clone and a mirror-based repository is not one. The functions of `restore` run behind `wrapPluginError` like the rest of the provider (see below).

### Errors from provider code

Every function of a provider runs behind `wrapPluginError`: an `CliError` keeps its code, anything else becomes `UNEXPECTED_ERROR` (exit code 5) with `details: { plugin, cause }`. Providers should throw core errors for expected failures.

## Terminal launchers

`chora open` knows the static-argv terminals (`gnome-terminal`, `iterm2`, ...), which are templates, and **terminal launchers**: imperative, multi-step flows against a terminal multiplexer's own CLI. cmux is a launcher built into the core; further launchers come from plugins in `terminalLaunchers`. Both use the same interface; the core has no knowledge of any plugin launcher.

```ts
interface TerminalLauncher {
  id: string;                // --terminal value; unique among built-in terminals, built-in launchers and plugins
  resultKey: string;         // key of the launcher's section in the local `open` result
  resultOrder?: number;      // position of resultKey among the launcher keys (ascending, ties keep registration order; default 0)
  available(platform): boolean;                    // whether `--terminal` lists it on that platform
  resolveMode(requested: 'tab' | 'window'): { requestedMode, actualMode, fallbackReason };
  launch(context: TerminalLaunchContext): Promise<TerminalLaunchOutcome>;
}
interface TerminalLaunchContext {
  env: UserConfigEnv; probe: ExecutableProbe;      // environment and executable probe
  taskRoot: string; cwd: string;                   // the task root and the directory the terminal opens in
  command: string[] | null;                        // the coding agent argv, or null for a terminal-only open
  dryRun: boolean;                                 // plan only: no visible side effect, no state change
  runner?: TerminalRunner;                         // (executable, args, cwd) => RunResult; a test double, absent in production
}
interface TerminalLaunchOutcome {
  terminal: { executable: string; executablePath: string };
  invocation: { executable: string; args: string[]; cwd: string | null };
  launched: boolean; pid: number | null;
  section: Record<string, unknown>;                // stored at [resultKey] of the open result
}
```

Dispatch: the terminal name selects, in this order, a custom terminal of that name from `launch.yaml` (a custom terminal always wins over a launcher with the same id), then a launcher (cmux first, then plugins in load order), then a built-in static terminal; anything else fails with `VALIDATION_ERROR` `Unknown terminal.` whose `details.available` is derived from the registry (the static terminals of the platform, the launchers that are `available` there, and the custom terminals, sorted). The core records the terminal as `{ id, source: "builtin", executable, executablePath }` from the launcher's `id` and `terminal`, the modes and `fallbackReason` from `resolveMode`, and takes `invocation`, `launched` and `pid` from the outcome.

The local `open` result carries `[resultKey]` for **every registered launcher**: the launcher's `section` when it ran, `null` otherwise, so a distribution that bundles a launcher always emits its key. Launcher keys are placed after `invocation` and before `launched`, ordered by `resultOrder`: a launcher declares 0 by default and cmux declares 1, so a plugin launcher that declares none is listed before cmux. A terminal no loaded plugin provides is an unknown terminal and the result has no key for it.

`OpenOptions.terminalRunners` maps a launcher id to a `TerminalRunner` for tests. Every function of a plugin launcher runs behind `wrapPluginError`, like checkout providers.

## Testing a plugin

`@reunion-labs/chora/testing` is shipped and documented for plugin and distribution tests. It runs the CLI in-process against isolated temporary roots and never touches the real home directory or agent root:

- `runCli(args, { root?, name? })` runs `<name> --root <root> --no-auto-update <args>` with captured output and returns `{ stdout, stderr, exitCode }`;
- `useDistribution({ plugins, identity? })` and `resetTestDistribution()` set and drop the distribution context of the test process; `makeTestRoot()`, `makeTempDir()`, `removeTemporaries()`, `makeSourceRepo()` and `writeExecutable()` build isolated roots, Git sources and fake executables;
- `isolateSessionEnvironment()` removes the caller's session environment from a test process and returns the function that restores it: proxy variables in both cases and `NODE_USE_ENV_PROXY` (and sets `NO_PROXY` and `no_proxy` to `*`), injected Git configuration (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`), host session variables (`SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`, every `ORCA_*`, `CMUX_CLI_COMMAND`, `NPM_CONFIG_REGISTRY`) and every variable that starts with an environment prefix of the core identity (`CHORA_`) or of an optional `extraPrefixes` argument (for a package whose tests run with an identity of another name, such as `['OLD_TOOL_']`); `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM` and `GIT_AUTHOR_*` / `GIT_COMMITTER_*` stay for the fixture identity;
- `isolateTemporaryDirectory()` sets `TMPDIR` to `os.tmpdir()` resolved through `realpath` and returns the function that puts it back, so a `TMPDIR` behind a symlink (the default on macOS) does not make a path a test builds differ from the one Git or a child process reports for the same directory; call it before `isolateUserConfig()`;
- `isolateUserConfig(extraPrefixes?)` points the user config directory (the config-home variable of the core prefix and of each extra prefix, `XDG_CONFIG_HOME` and `APPDATA`) at a new empty temporary directory and returns the function that undoes it; a test that sets its own `*_CONFIG_HOME` still wins, so a test never reads the real `hooks.json` or `launch.yaml`;
- the three isolations are plain functions with no test framework behind them. The setup file the workspace's own packages use, `src/testing/isolate-user-config.ts`, lives in the core's source tree and is **not** part of the published package (only `dist/` ships), so a plugin author does not name it in `setupFiles`; write a setup file of your own that calls them in this order and undoes them in Vitest's `afterAll` (the same calls work with any runner that has a per-file hook):

  ```ts
  // test-setup.ts, listed in `setupFiles` of your vitest.config.ts
  import { afterAll } from 'vitest';
  import { isolateSessionEnvironment, isolateTemporaryDirectory, isolateUserConfig } from '@reunion-labs/chora/testing';

  const restoreSession = isolateSessionEnvironment();
  const restoreTemporary = isolateTemporaryDirectory();
  const restoreConfig = isolateUserConfig();
  afterAll(() => {
    restoreConfig();
    restoreTemporary();
    restoreSession();
  });
  ```

  The core does not ship that file as a subpath because it would have to import `vitest`, and a published package would then need `vitest` as a peer dependency for every user who never writes a test;
- `fakeCheckoutProvider()`, `fakeTerminalLauncher(id)` and `fakePlugin(name, parts)` are fixtures that stand in for a plugin without any real binary; the fake provider is a plain-Git standalone clone (`usesMirror: false`) and carries a `restore` block, and `fakeCheckoutProvider({ restore: undefined })` makes a provider that `remove-repo` and `restore-repo` refuse;
- the library entry points the CLI calls (`startTask`, `addReposToTask`, `removeReposFromTask`, `restoreReposToTask`, `doctorTask`, `endTask`, `statusTask`, `addBusinessRepo`, `readManifest`, `openTask`, hook planning, ...) and `jsonSchemaDirectory()` for validating output against the core's JSON Schemas.

The identity helpers (`cliName`, `currentIdentity`, `displayName`, `productEnv`, ...) a plugin imports from `@reunion-labs/chora/plugin` reflect the core copy that import resolves to. A plugin that is not part of the distribution's own dependency tree (a configured plugin that resolves its own `@reunion-labs/chora`) therefore sees the default identity, unless that copy is the distribution's own; code that must follow the running product's identity should use the objects the core hands to the plugin's functions rather than these helpers. A single-file plugin that lives outside a package cannot `import '@reunion-labs/chora/plugin'` at all, because there is nothing to resolve it from: use the objects the core hands over, or ship the plugin as a package that depends on `@reunion-labs/chora`.

A plugin package imports only `@reunion-labs/chora/plugin` in its shipped code and may add `@reunion-labs/chora/testing` and `@reunion-labs/chora` in its tests; a test in each package enforces it.
