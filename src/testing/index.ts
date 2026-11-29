// Test helpers for the core's own tests and for plugin and distribution packages
// (`@reunion-labs/chora/testing`). They run the CLI in-process against isolated temporary
// roots; none touches the real home directory, root or global state.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { resetDistribution, setDistribution, type DistributionInput } from '../distribution.js';
import { DEFAULT_IDENTITY, identityNames } from '../identity.js';
import { runCli as runCliEntry } from '../index.js';
import { initRoot } from '../init.js';
import { setPluginRegistry } from '../plugins.js';
import { fakeCheckoutProvider, fakePlugin } from './fakes.js';
import type { CheckoutProvider } from '../plugin-api.js';
import { git } from '../shell.js';

// Library entry points for black-box lifecycle tests of plugins and distributions: the
// same functions the CLI commands call, for tests that need more than the CLI output.
export { activeMirrorReferences, ensureMirror, mirrorPath } from '../cache.js';
export { addBusinessRepo, checkoutFromCli, expandBusinessSelection, listBusinesses, readBusinessRegistry, showBusiness } from '../business.js';
export { resetDistribution, setDistribution } from '../distribution.js';
export { planHooks, readHookConfig, readRepoHookConfigs, type HookEvent } from '../hooks-config.js';
export { selectedHookDirectories } from '../hooks-selection.js';
export { listHookRuns, readRun, saveRun, waitForHook, type HookRun } from '../hooks-store.js';
export { dispatchHookEvent, executeHookRun, failureHooks, prepareHookEvent, retryHook, successfulHookResult } from '../hooks.js';
export { initRoot } from '../init.js';
export { listLaunchOptions, openTask, type OpenResult } from '../open.js';
export { OPEN_RESULT_CORE_KEYS } from '../terminals.js';
export { readManifest, repoWorkingPath, taskBranch, writeManifest } from '../manifest.js';
export { materializationType, repoUsesMirror, sourceMaterializationPath } from '../materialization.js';
export type { Manifest, ManifestRepo, RepoRegistryEntry } from '../types.js';
export { rootPaths } from '../paths.js';
export { addRepo, readRegistry, scanRepos, writeRegistry } from '../registry.js';
export { git, run } from '../shell.js';
export { removeReposFromTask, restoreReposToTask } from '../repo-removal.js';
export { addReposToTask, doctorTask, endTask, expectedOrigin, listTasks, startTask, statusTask } from '../task.js';

/** Directory of the core's JSON Schemas (`docs/json-schemas`), for tests that validate command output. */
export function jsonSchemaDirectory(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'json-schemas');
}

export { fakeCheckoutProvider, fakePlugin, fakeTerminalLauncher, type FakeCheckoutPlan } from './fakes.js';

export interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const temporaries: string[] = [];

/** A new empty directory under the system temporary directory, removed by `removeTemporaries`. */
export async function makeTempDir(prefix = 'chora-test-'): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaries.push(directory);
  return directory;
}

/** Removes every directory `makeTempDir` and `makeTestRoot` created. Call it from `afterEach`. */
export async function removeTemporaries(): Promise<void> {
  for (const directory of temporaries.splice(0)) await fs.rm(directory, { recursive: true, force: true });
}

/** A Git repository on `main` with one commit; returns its path. */
export async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

/** Writes an executable shell script `name` into `directory`; returns its path. */
export async function writeExecutable(directory: string, name: string, script: string): Promise<string> {
  const file = path.join(directory, name);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(file, script.startsWith('#!') ? script : `#!/usr/bin/env bash\n${script}`);
  await fs.chmod(file, 0o755);
  return file;
}

/** An initialised agent root and an empty directory for source repositories, both temporary. */
export async function makeTestRoot(): Promise<{ root: string; sources: string }> {
  const root = await makeTempDir('chora-root-');
  const sources = await makeTempDir('chora-sources-');
  await initRoot(root);
  return { root, sources };
}

/**
 * Removes the caller's session environment that breaks or skews test runs, and returns the function that puts it
 * back: proxy variables in both cases and `NODE_USE_ENV_PROXY` (Node prints proxy warnings to the stderr that tests
 * assert on; `NO_PROXY` and `no_proxy` are set to `*` instead), injected Git configuration (`GIT_CONFIG_PARAMETERS`,
 * `GIT_CONFIG_COUNT` and its `GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>` pairs), and every variable that starts with
 * an environment prefix of the default identity, the primary one and the legacy ones, or one of `extraPrefixes`
 * (such as `OLD_TOOL_`, for a package whose own identity has another name), which would point the CLI at foreign roots,
 * config or update state. `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM` and `GIT_AUTHOR_*` /
 * `GIT_COMMITTER_*` stay, because CI and release workers use them for the fixture identity. Host session variables
 * that change what the code detects are removed too: `SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`, every `ORCA_*`,
 * `CMUX_CLI_COMMAND` and the upper-case `NPM_CONFIG_REGISTRY`. A test sets the variables it needs itself.
 */
export function isolateSessionEnvironment(extraPrefixes: readonly string[] = []): () => void {
  const prefixes = [...identityNames(DEFAULT_IDENTITY).envPrefixes, ...extraPrefixes];
  const session = new RegExp(`^(?:(?:${prefixes.join('|')}).*|ORCA_.*|NODE_USE_ENV_PROXY|(?:HTTPS?|ALL)_PROXY|(?:https?|all)_proxy|GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\\d+|VALUE_\\d+)|SSH_(?:CONNECTION|CLIENT|TTY)|CMUX_CLI_COMMAND|NPM_CONFIG_REGISTRY)$`);
  const names = [...new Set([...Object.keys(process.env).filter((name) => session.test(name)), 'NO_PROXY', 'no_proxy'])];
  const previous = names.map((name) => process.env[name]);
  for (const name of names) delete process.env[name];
  process.env.NO_PROXY = '*';
  process.env.no_proxy = '*';
  return () => {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  };
}

/**
 * Makes the temporary directory of the process a real path: `TMPDIR` is set to `os.tmpdir()` resolved through
 * `realpath`, so a `TMPDIR` behind a symlink (the default on macOS, where `/var` links to `/private/var`) cannot make
 * a path a test builds differ from the one Git, `process.cwd()` or a child process reports for the same directory.
 * Returns the function that puts `TMPDIR` back; call it before `isolateUserConfig()`, which creates a directory there.
 */
export function isolateTemporaryDirectory(): () => void {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = fsSync.realpathSync(os.tmpdir());
  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  };
}

/**
 * Points the user config directory at a new empty temporary directory, so a test never reads the real one
 * (`hooks.json`, `launch.yaml`, `agent-runners.json`). It sets the config-home variable of every environment prefix
 * of the default identity and of `extraPrefixes` (the prefixes of another identity the package under test runs
 * with), which any variable a test sets itself overrides, and the platform defaults (`XDG_CONFIG_HOME`, `APPDATA`).
 * Returns the function that restores the variables and removes the directory.
 */
export function isolateUserConfig(extraPrefixes: readonly string[] = []): () => void {
  const directory = fsSync.mkdtempSync(path.join(os.tmpdir(), 'chora-config-home-'));
  const prefixes = [...identityNames(DEFAULT_IDENTITY).envPrefixes, ...extraPrefixes];
  const names = [...prefixes.map((prefix) => `${prefix}CONFIG_HOME`), 'XDG_CONFIG_HOME', 'APPDATA'];
  const previous = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = directory;
  return () => {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
    fsSync.rmSync(directory, { recursive: true, force: true });
  };
}

/** Sets the distribution context of this process for a test; pair it with `resetTestDistribution`. */
export function useDistribution(input: DistributionInput = {}): void {
  setDistribution(input);
}

/** Loads a plugin that provides the fake checkout provider (`type: 'fake'`); `overrides` replace members of the provider. */
export function useFakeCheckoutProvider(overrides: Partial<CheckoutProvider> = {}): void {
  useDistribution({ plugins: [fakePlugin('fake-checkout', { checkoutProviders: [fakeCheckoutProvider(overrides)] })] });
}

/** Drops the distribution context and any plugin registry a CLI run loaded. */
export function resetTestDistribution(): void {
  resetDistribution();
  setPluginRegistry({ records: [], plugins: [] });
}

/**
 * Runs the CLI in this process with captured output, as `<name> --root <root>
 * --no-auto-update <args>`. With no `root` option the root flag is left out.
 */
export async function runCli(args: string[], options: { root?: string; name?: string } = {}): Promise<CliResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  const prefix = [...(options.root ? ['--root', options.root] : []), '--no-auto-update'];
  await runCliEntry(['node', options.name ?? 'chora', ...prefix, ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => { exitCode = value; }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}
