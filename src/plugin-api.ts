// The plugin surface: the only module a plugin may import from the core. Version 1
// is the contract described in docs/plugins.md; a breaking change bumps
// PLUGIN_API_VERSION together with the core major version.
import type { z } from 'zod';
import type { ProductIdentity } from './identity.js';
import type { RunResult } from './shell.js';
import type { ExecutableProbe, TerminalMode } from './terminals.js';
import type { ManifestRepo, RepoRegistryEntry, ResolvedRepoSource } from './types.js';
import type { UserConfigEnv } from './user-config.js';

export const PLUGIN_API_VERSION = 1;

/** Product identity supplied by a bundled plugin; it becomes the distribution identity. */
export interface DistributionProfile {
  identity: ProductIdentity;
  /** Wording of generated task files; a member left out keeps the core default. */
  text?: DistributionText;
}

/** The fragments of generated task files that name something a distribution may want to word differently. */
export interface DistributionText {
  /** Kinds of non-code work a repository-free task holds, such as `['Prompt', 'configuration']`; at least one, each non-empty. */
  nonCodeArtifacts?: string[];
  /** The sentence added to a task whose repositories include a Cursor-only source checkout. */
  cursorOnlyNotice?: string;
}

/** A checkout selection as the registry, the CLI and the manifest carry it; `type` names the provider. */
export interface CheckoutPlan {
  type: string;
  [key: string]: unknown;
}

/** One `business add` flag a provider contributes (Commander syntax, for example `--scope <name>`). Every flag may repeat: its value is a string array that defaults to `[]`. */
export interface CheckoutCliOption {
  flags: string;
  description: string;
}

/** A doctor check as data; the core adds `ok`, `state` and `category` in the one shape every check has. */
export interface CheckoutDoctorCheck {
  check: Record<string, unknown>;
  ok: boolean;
  failureState: 'drift' | 'repairable' | 'error';
  category: string;
}

export interface CheckoutRepoContext {
  repoName: string;
  repo: ManifestRepo;
  /** The repository's working directory. */
  repoPath: string;
}

export interface CheckoutSourceContext {
  repoName: string;
  entry: RepoRegistryEntry;
  /** The root's config directory name (for hints such as `<dir>/repos.yaml`). */
  configDirName: string;
}

/**
 * What `remove-repo` and `restore-repo` need from a provider whose repositories are standalone clones
 * (`usesMirror: false`). The core does everything that is plain Git: it inspects the clone, keeps every local
 * branch, stash and unpushed commit in a restore point, deletes the clone, and on restore recovers the recorded
 * commits, HEAD, branches, stashes and sparse-checkout scope and then verifies the result. The provider supplies only
 * what is specific to its tooling: how its clone is created and how a branch is moved onto it, and optionally a label
 * that names its kind of checkout in messages.
 */
export interface CheckoutRestore {
  /** What this kind of checkout is called in messages, such as the list of supported checkouts in a refusal hint. Optional; default: the provider's `type`. */
  label?: string;
  /** One sentence of the `restore-repo --dry-run` plan: what `clone` does for this repository. */
  cloneStep(repo: ManifestRepo): string;
  /**
   * Creates a fresh clone of the repository's recorded base ref at `repoPath`, with the repository's recorded
   * selection applied (`repo` is the manifest entry the restore point kept). It creates no task branch and does
   * nothing else: the core recovers the recorded state itself.
   */
  clone(context: CheckoutRepoContext): void | Promise<void>;
  /** Points `branch` at `sha` and checks it out (`git checkout -B` semantics), with the provider's own tooling when that keeps its selection in step. */
  checkoutBranch(context: CheckoutRepoContext, branch: string, sha: string): void | Promise<void>;
}

/**
 * Owns one checkout type next to the built-in `full`. The type is also the
 * materialization type of its repositories. `full` cannot be provided.
 */
export interface CheckoutProvider {
  /** Value of `--checkout`, of `checkout.type` in the registries and the manifest, and of `materialization.type`. */
  type: string;
  /** Key of the provider's own runtime block in the manifest runtime and of the field in `status`. */
  runtimeKey: string;
  /** Whether repositories of this type are worktrees of the shared mirror. */
  usesMirror: boolean;
  /** One arm of the business registry `checkout` union. */
  registrySchema: z.ZodType<CheckoutPlan, z.ZodTypeDef, unknown>;
  normalize(plan: CheckoutPlan): CheckoutPlan;
  /** Folds `source` into `target` when one start selects the repo twice with this type. */
  merge(target: CheckoutPlan, source: CheckoutPlan): void;
  equals(left: CheckoutPlan, right: CheckoutPlan): boolean;
  cli: {
    options: CheckoutCliOption[];
    /** Builds the plan from the parsed `business add` options; throws a validation error when they are unusable. */
    fromOptions(options: Record<string, unknown>): CheckoutPlan;
  };
  /** Schema of `runtime[runtimeKey]` in the manifest. */
  runtimeSchema: z.ZodTypeAny;
  /** The value stored at `runtime[runtimeKey]` for a new repository. */
  buildRuntime(plan: CheckoutPlan): unknown;
  /** Reads the plan back from `runtime[runtimeKey]`; tolerant of damaged data. */
  readPlan(runtime: unknown): CheckoutPlan;
  /** The manifest source of a new repository; throws a validation error when the registry entry cannot serve it. */
  resolveSource(context: CheckoutSourceContext): ResolvedRepoSource;
  /** Resume: throws a validation error when the registry no longer matches the recorded source. */
  checkSource(context: CheckoutSourceContext & { repo: ManifestRepo }): void;
  /**
   * Before confirmation, Hooks and persistence of `start` and `add-repo`, and before `restore-repo` changes anything;
   * `repos` are this provider's repos. `restore-repo` is only passed when the provider has `restore`.
   */
  preflight(input: { command: 'start' | 'add-repo' | 'restore-repo'; repos: string[] }): void;
  /** Creates the checkout at `repoPath`; the core records the baseline and the fetch status. */
  provision(context: CheckoutRepoContext): { baseSha: string; fetchStatus: string };
  isHealthy(context: CheckoutRepoContext): boolean;
  /** Provider checks after the generic ones, in doctor array order. */
  doctorChecks(context: CheckoutRepoContext): CheckoutDoctorCheck[];
  /** Lines under the repo in AGENTS.md and context files, already indented as list items. */
  contextLines(repo: ManifestRepo): string[];
  /** One Working Rules sentence, added when a task has a repository of this type. */
  agentsRule: string;
  /** Repository-relative directories whose Hook configuration applies. */
  hookDirectories(base: string, repo: ManifestRepo): Promise<string[]>;
  /**
   * Optional. Makes the provider's repositories removable with `remove-repo` and restorable with `restore-repo`;
   * only valid for a provider whose repositories are standalone clones (`usesMirror: false`). Without it both
   * commands refuse the provider's repositories with a validation error before they change anything.
   */
  restore?: CheckoutRestore;
}

/** Runs one CLI call of a launcher; injectable so tests need no real binary. */
export type TerminalRunner = (executable: string, args: string[], cwd: string) => RunResult;

export interface TerminalModeResolution {
  requestedMode: TerminalMode;
  actualMode: TerminalMode;
  fallbackReason: string | null;
}

export interface TerminalLaunchContext {
  env: UserConfigEnv;
  probe: ExecutableProbe;
  taskRoot: string;
  /** The directory the terminal opens in. */
  cwd: string;
  /** The coding agent argv to run in the terminal, or null for a terminal-only open. */
  command: string[] | null;
  /** Plan only: no visible side effect, no state change. */
  dryRun: boolean;
  /** A test double for the launcher's CLI calls; absent in production. */
  runner?: TerminalRunner;
}

export interface TerminalLaunchOutcome {
  /** The terminal's executable name and its resolved path. */
  terminal: { executable: string; executablePath: string };
  invocation: { executable: string; args: string[]; cwd: string | null };
  launched: boolean;
  pid: number | null;
  /** Stored at `[resultKey]` of the open result (a JSON object). */
  section: Record<string, unknown>;
}

/**
 * Owns one imperative `open --terminal <id>` launcher next to the static-argv
 * terminals: a multi-step flow against a terminal multiplexer's own CLI. A custom
 * terminal of the same name in launch.yaml wins over the launcher.
 */
export interface TerminalLauncher {
  /** Value of `--terminal`; unique among the built-in terminals, launchers and plugins. */
  id: string;
  /** Key of the launcher's section in the local `open` result; `null` there when the launcher did not run. */
  resultKey: string;
  /** Position of `resultKey` among the launcher keys of the open result (ascending; ties keep registration order). Default 0. */
  resultOrder?: number;
  /** Whether the launcher is offered on this platform. */
  available(platform: NodeJS.Platform): boolean;
  resolveMode(requested: TerminalMode): TerminalModeResolution;
  launch(context: TerminalLaunchContext): Promise<TerminalLaunchOutcome>;
}

/**
 * A plugin. Extension points are optional members; a plugin that does not
 * provide them stays valid.
 */
export interface Plugin {
  apiVersion: 1;
  /** Unique across all loaded plugins; normally the npm package name. */
  name: string;
  version: string;
  /** Semver range over the core version (prereleases included). Omitted: any core with this API version. */
  coreRange?: string;
  /** Accepted from bundled plugins only; at most one. */
  profile?: DistributionProfile;
  /** Extra checkout types next to the built-in `full`; a type may be provided once across all loaded plugins. */
  checkoutProviders?: CheckoutProvider[];
  /** Extra `open --terminal` launchers; an id may be provided once across the built-in terminals, the built-in launchers and all loaded plugins. */
  terminalLaunchers?: TerminalLauncher[];
}

/** What a module's default export may be: a plugin, or a factory that receives the `config` from plugins.yaml. */
export type PluginExport = Plugin | ((config: Record<string, unknown>) => Plugin | Promise<Plugin>);

export { CliError, blockingError, configError, gitError, unexpectedError, validationError } from './errors.js';
export { git, run, type RunOptions, type RunResult } from './shell.js';
export { rewrittenRemoteUrl } from './remote-url.js';
export { defaultUserConfigEnv } from './user-config.js';
export { z } from 'zod';
export type { ManifestRepo, RepoRegistryEntry, ResolvedRepoSource } from './types.js';
export { makeExecutableProbe, resolveExecutable, type ExecutableProbe, type TerminalMode } from './terminals.js';
export type { UserConfigEnv } from './user-config.js';
export { DEFAULT_IDENTITY, type ProductIdentity } from './identity.js';
export { cliName, currentIdentity, currentNames, displayName, getDistribution, productEnv, readProductEnv } from './distribution.js';
