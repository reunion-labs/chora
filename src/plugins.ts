import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Option } from 'commander';
import semver from 'semver';
import YAML from 'yaml';
import { z } from 'zod';
import { cmuxLauncher } from './cmux.js';
import { CliError, configError, describeThrown, isCliError, unexpectedError } from './errors.js';
import { corePackage, currentIdentity, bundledPlugins, distributionGeneration, getDistribution, isDistributionText } from './distribution.js';
import { isProductIdentity } from './identity.js';
import { resolveRoot, unguardedRootStorage } from './paths.js';
import { PLUGIN_API_VERSION, type CheckoutProvider, type Plugin, type TerminalLauncher } from './plugin-api.js';
import { RESERVED_CHECKOUT_TYPES, RESERVED_FLAG_CLAIMS, RESERVED_RUNTIME_KEYS, flagClaims } from './reserved-names.js';
import { OPEN_RESULT_CORE_KEYS, builtinTerminalIds } from './terminals.js';

export type PluginFailureReason =
  | 'not-found'
  | 'invalid-export'
  | 'duplicate'
  | 'incompatible-api'
  | 'incompatible-core'
  | 'profile-not-bundled'
  | 'invalid-config';

export type PluginSource = 'bundled' | 'config';

export interface PluginFailure {
  code: string;
  message: string;
  details: { plugin: string | null; module: string | null; reason: PluginFailureReason };
}

export interface PluginRecord {
  name: string;
  version: string | null;
  apiVersion: number | null;
  source: PluginSource;
  /** Package name or absolute path for configured plugins; null for bundled ones. */
  module: string | null;
  status: 'loaded' | 'failed';
  provides: { profile: boolean; checkoutProviders: string[]; terminalLaunchers: string[] };
  error: PluginFailure | null;
}

export interface PluginRegistry {
  /** Every plugin considered, in load order: bundled first, then plugins.yaml order. */
  records: PluginRecord[];
  /** The plugins that loaded, in the same order. */
  plugins: Plugin[];
}

export interface PluginsListResult {
  apiVersion: number;
  core: { name: string; version: string };
  distribution: { name: string; version: string };
  plugins: PluginRecord[];
}

const pluginsConfigSchema = z.object({
  schema_version: z.literal(1),
  plugins: z.array(z.object({
    module: z.string().min(1),
    enabled: z.boolean().default(true),
    config: z.record(z.unknown()).default({})
  }).strict()).default([])
}).strict();

// Both are valid for one distribution context (see distributionGeneration).
let explicit: { registry: PluginRegistry; generation: number } | undefined;
let derived: { registry: PluginRegistry; generation: number } | undefined;

/**
 * The registry of the running invocation: what `runCli` loaded (bundled plus
 * configured plugins), else the bundled plugins of the current distribution context,
 * loaded once per context so library-level callers see them without `runCli`.
 * Setting a new distribution context drops an earlier registry.
 */
export function getPluginRegistry(): PluginRegistry {
  const generation = distributionGeneration();
  if (explicit?.generation === generation) return explicit.registry;
  if (derived?.generation !== generation) derived = { registry: loadBundledPlugins(bundledPlugins()), generation };
  return derived.registry;
}

export function setPluginRegistry(next: PluginRegistry): void {
  explicit = { registry: next, generation: distributionGeneration() };
}

export function pluginsConfigPath(root: string): string {
  // Without the check for another product's root: loading runs before any command can refuse that root, and the
  // path of a foreign root is simply a plugins.yaml that does not exist.
  return path.join(root, unguardedRootStorage(root).configDirName, 'plugins.yaml');
}

/**
 * `--root` is read from the raw arguments (both `--root x` and `--root=x`, the last
 * one wins, nothing after `--`) because plugins load before Commander parses.
 */
export function prescanRoot(args: string[]): string | undefined {
  const end = args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end);
  let found: string | undefined;
  for (let index = 0; index < options.length; index++) {
    const arg = options[index];
    if (arg === '--root') {
      found = options[index + 1];
      index++;
    } else if (arg.startsWith('--root=')) {
      found = arg.slice('--root='.length);
    }
  }
  return found || undefined;
}

// The failures this loader made. Plugin code cannot reach the set, so a thrown error that imitates a failure record is still the plugin's own error.
const ownFailures = new WeakSet<CliError>();

function failure(reason: PluginFailureReason, message: string, plugin: string | null, module: string | null): CliError {
  const created = configError(message, 'Run `plugins list --json` for the load status of every plugin.', { plugin, module, reason });
  ownFailures.add(created);
  return created;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PROVIDER_KEYS = [
  'type', 'runtimeKey', 'usesMirror', 'registrySchema', 'normalize', 'merge', 'equals', 'cli', 'runtimeSchema', 'buildRuntime', 'readPlan',
  'resolveSource', 'checkSource', 'preflight', 'provision', 'isHealthy', 'doctorChecks', 'contextLines', 'agentsRule', 'hookDirectories', 'restore'
] as const;
const PROVIDER_FUNCTIONS = [
  'normalize', 'merge', 'equals', 'buildRuntime', 'readPlan', 'resolveSource', 'checkSource', 'preflight', 'provision', 'isHealthy',
  'doctorChecks', 'contextLines', 'hookDirectories'
] as const;
const RESTORE_FUNCTIONS = ['cloneStep', 'clone', 'checkoutBranch'] as const;
const RESTORE_KEYS = ['label', ...RESTORE_FUNCTIONS] as const;
const LAUNCHER_KEYS = ['id', 'resultKey', 'resultOrder', 'available', 'resolveMode', 'launch'] as const;
const LAUNCHER_FUNCTIONS = ['available', 'resolveMode', 'launch'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

const MAX_PROTOTYPE_DEPTH = 16;

/** The names a member of `value` may have: the interface's own, then every own and inherited one (class instances keep theirs on the prototype chain). */
function memberNames(value: object, known: readonly string[]): string[] {
  const names = new Set<string>(known);
  let depth = 0;
  for (let holder: object | null = value; holder !== null && holder !== Object.prototype; holder = Object.getPrototypeOf(holder) as object | null) {
    if (++depth > MAX_PROTOTYPE_DEPTH) throw new Error(`its prototype chain is deeper than ${MAX_PROTOTYPE_DEPTH} levels`);
    for (const name of Object.getOwnPropertyNames(holder)) if (name !== 'constructor') names.add(name);
  }
  return [...names];
}

function snapshotMember(member: unknown, receiver: object): unknown {
  if (typeof member === 'function') return (member as (...args: unknown[]) => unknown).bind(receiver);
  if (Array.isArray(member)) return Object.freeze(member.map((item: unknown) => (isPlainObject(item) ? snapshotObject(item, []) : item)));
  if (isPlainObject(member)) return snapshotObject(member, []);
  return member;
}

/**
 * A frozen plain copy of `value` taken once: every getter is read once (with `value` as receiver), methods, own
 * or inherited, are bound to `value`, and plain nested objects and arrays are copied. Later changes to the plugin's
 * object, or getters that answer differently the second time, no longer reach the core.
 */
function snapshotObject(value: object, known: readonly string[], skip: readonly string[] = []): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const name of memberNames(value, known)) {
    if (skip.includes(name)) continue;
    const member = (value as Record<string, unknown>)[name];
    if (member !== undefined) copy[name] = snapshotMember(member, value);
  }
  return Object.freeze(copy);
}

/**
 * The option list as plain frozen `{ flags, description }` objects, each entry and each field read once, so an array
 * subclass or an entry with getters cannot answer differently between validation and use. An entry that is not an
 * object stays as it is for the validation to reject.
 */
function snapshotOptions(options: unknown): unknown {
  if (!Array.isArray(options)) return options;
  const length = options.length as number;
  const copy: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const entry = (options as unknown[])[index];
    copy.push(isRecord(entry) ? Object.freeze({ flags: entry.flags, description: entry.description }) : entry);
  }
  return Object.freeze(copy);
}

function snapshotProvider(value: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...snapshotObject(value, PROVIDER_KEYS, ['cli', 'restore']) };
  // `cli` and `restore` are nested contract objects whatever their prototype.
  const cli = value.cli;
  if (isRecord(cli)) {
    const members = { ...snapshotObject(cli, ['options', 'fromOptions'], ['options']), options: snapshotOptions(cli.options) };
    copy.cli = Object.freeze(members);
  } else if (cli !== undefined) {
    copy.cli = cli;
  }
  const restore = value.restore;
  if (isRecord(restore)) {
    copy.restore = snapshotObject(restore, RESTORE_KEYS);
  } else if (restore !== undefined) {
    copy.restore = restore;
  }
  return Object.freeze(copy);
}

function isSchema(value: unknown): boolean {
  return isRecord(value) && typeof value.safeParse === 'function' && typeof value.parse === 'function';
}

function validFlags(flags: string): boolean {
  const option = new Option(flags);
  return Boolean(option.long?.startsWith('--')) && (option.short === undefined || /^-[A-Za-z0-9]$/.test(option.short));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** What is wrong with a provider snapshot, or null. */
function providerProblem(item: Record<string, unknown>): string | null {
  for (const key of ['type', 'runtimeKey'] as const) if (!nonEmptyString(item[key])) return `${key} must be a non-empty string`;
  if (typeof item.agentsRule !== 'string') return 'agentsRule must be a string';
  if (typeof item.usesMirror !== 'boolean') return 'usesMirror must be a boolean';
  for (const key of ['registrySchema', 'runtimeSchema'] as const) if (!isSchema(item[key])) return `${key} must be a schema`;
  for (const key of PROVIDER_FUNCTIONS) if (typeof item[key] !== 'function') return `${key} must be a function`;
  const cli = item.cli;
  if (!isRecord(cli) || !Array.isArray(cli.options) || typeof cli.fromOptions !== 'function') return 'cli must have an options list and a fromOptions function';
  for (const option of cli.options as unknown[]) {
    if (!isRecord(option) || !nonEmptyString(option.flags) || typeof option.description !== 'string') return 'every cli option needs string flags and a description';
    if (!validFlags(option.flags)) return `cli option "${option.flags}" needs a long flag such as --name <value>`;
  }
  const restore = item.restore;
  if (restore !== undefined) {
    if (!isRecord(restore)) return 'restore must be an object';
    for (const key of RESTORE_FUNCTIONS) if (typeof restore[key] !== 'function') return `restore.${key} must be a function`;
    if (restore.label !== undefined && !nonEmptyString(restore.label)) return 'restore.label must be a non-empty string';
    if (item.usesMirror) return 'restore needs usesMirror to be false (it describes how to recreate a standalone clone)';
  }
  return null;
}

/** What is wrong with a launcher snapshot, or null. */
function launcherProblem(item: Record<string, unknown>): string | null {
  for (const key of ['id', 'resultKey'] as const) if (!nonEmptyString(item[key])) return `${key} must be a non-empty string`;
  if (item.resultOrder !== undefined && (typeof item.resultOrder !== 'number' || !Number.isFinite(item.resultOrder))) return 'resultOrder must be a finite number';
  for (const key of LAUNCHER_FUNCTIONS) if (typeof item[key] !== 'function') return `${key} must be a function`;
  return null;
}

/** Runs a read of the plugin's members; a getter that throws becomes an `invalid-export` failure that names the plugin. */
function readMembers<T>(name: string, module: string | null, what: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw failure('invalid-export', `Plugin ${name} has an unreadable ${what}: ${describeThrown(error)}`, name, module);
  }
}

function snapshotList(name: string, module: string | null, kind: string, list: unknown, problem: (item: Record<string, unknown>) => string | null, snapshot: (item: Record<string, unknown>) => Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(list) || list.some((item) => !isRecord(item))) throw failure('invalid-export', `Plugin ${name} has an invalid ${kind} list.`, name, module);
  return list.map((item: Record<string, unknown>, index) => {
    const copy = readMembers(name, module, `${kind} (entry ${index})`, () => snapshot(item));
    const reason = problem(copy);
    if (reason !== null) throw failure('invalid-export', `Plugin ${name} has an invalid ${kind} (entry ${index}): ${reason}.`, name, module);
    return copy;
  });
}

/** The provider with a `cli.fromOptions` that only returns a plan of the provider's own type and a `restore.cloneStep` that only returns a sentence; anything else is that plugin's error. */
function checkPlans(plugin: string, provider: Record<string, unknown>): Record<string, unknown> {
  const cli = provider.cli as { options: unknown; fromOptions: (options: Record<string, unknown>) => unknown };
  const fromOptions = (options: Record<string, unknown>): unknown => {
    const plan = cli.fromOptions(options);
    if (!isRecord(plan) || plan.type !== provider.type) {
      throw wrapPluginError(plugin, new Error(`cli.fromOptions of checkout type ${String(provider.type)} must return a plan of that type`));
    }
    return plan;
  };
  const restore = provider.restore as Record<string, unknown> | undefined;
  if (restore === undefined) return Object.freeze({ ...provider, cli: Object.freeze({ ...cli, fromOptions }) });
  const cloneStep = restore.cloneStep as (repo: unknown) => unknown;
  const checkedStep = (repo: unknown): string => {
    const step = cloneStep(repo);
    if (typeof step !== 'string' || step === '') {
      throw wrapPluginError(plugin, new Error(`restore.cloneStep of checkout type ${String(provider.type)} must return a non-empty string`));
    }
    return step;
  };
  return Object.freeze({ ...provider, cli: Object.freeze({ ...cli, fromOptions }), restore: Object.freeze({ ...restore, cloneStep: checkedStep }) });
}

/**
 * Checks everything the plugin hands over, reading each member once, and returns the plugin as the core keeps it: a
 * frozen copy whose providers and launchers are the frozen snapshots (see snapshotObject).
 */
function validate(value: unknown, source: PluginSource, module: string | null, fallback: string, coreVersion: string): Plugin {
  if (!isRecord(value)) throw failure('invalid-export', 'The plugin is not an object.', fallback, module);
  const { name, version } = value;
  if (typeof name !== 'string' || !name || typeof version !== 'string' || !version) {
    throw failure('invalid-export', 'A plugin needs a non-empty string name and version.', fallback, module);
  }
  const { apiVersion, coreRange, profile, checkoutProviders, terminalLaunchers } = readMembers(name, module, 'plugin', () => ({
    apiVersion: value.apiVersion, coreRange: value.coreRange, profile: value.profile, checkoutProviders: value.checkoutProviders, terminalLaunchers: value.terminalLaunchers
  }));
  if (apiVersion !== PLUGIN_API_VERSION) {
    throw failure('incompatible-api', `Plugin ${name} targets plugin API ${String(apiVersion)}; this core supports ${PLUGIN_API_VERSION}.`, name, module);
  }
  if (coreRange !== undefined) {
    if (typeof coreRange !== 'string' || semver.validRange(coreRange) === null) {
      throw failure('invalid-export', `Plugin ${name} has an invalid coreRange.`, name, module);
    }
    if (!semver.satisfies(coreVersion, coreRange, { includePrerelease: true })) {
      throw failure('incompatible-core', `Plugin ${name} requires core ${coreRange}; this is ${coreVersion}.`, name, module);
    }
  }
  const result: Record<string, unknown> = { apiVersion, name, version };
  if (coreRange !== undefined) result.coreRange = coreRange;
  if (checkoutProviders !== undefined) {
    result.checkoutProviders = Object.freeze(snapshotList(name, module, 'checkoutProviders', checkoutProviders, providerProblem, snapshotProvider).map((provider) => checkPlans(name, provider)));
  }
  if (terminalLaunchers !== undefined) {
    result.terminalLaunchers = Object.freeze(snapshotList(name, module, 'terminalLaunchers', terminalLaunchers, launcherProblem, (item) => snapshotObject(item, LAUNCHER_KEYS)));
  }
  if (profile !== undefined) {
    if (source !== 'bundled') throw failure('profile-not-bundled', `Plugin ${name} carries a profile; only bundled plugins may.`, name, module);
    if (!isRecord(profile) || !isProductIdentity(profile.identity)) {
      throw failure('invalid-export', `Plugin ${name} has an invalid profile identity.`, name, module);
    }
    if (profile.text !== undefined && !isDistributionText(profile.text)) {
      throw failure('invalid-export', `Plugin ${name} has an invalid profile text.`, name, module);
    }
    result.profile = profile;
  }
  return Object.freeze(result) as unknown as Plugin;
}

async function importExport(spec: string, config: Record<string, unknown>): Promise<unknown> {
  let file: string;
  if (path.isAbsolute(spec)) {
    if (!fs.existsSync(spec)) throw failure('not-found', `Plugin module ${spec} does not exist.`, spec, spec);
    file = spec;
  } else {
    try {
      file = createRequire(import.meta.url).resolve(spec);
    } catch {
      throw failure('not-found', `Plugin module ${spec} cannot be resolved from the core installation.`, spec, spec);
    }
  }
  let loaded: { default?: unknown };
  try {
    loaded = await import(pathToFileURL(file).href) as { default?: unknown };
  } catch (error) {
    throw failure('invalid-export', `Plugin module ${spec} failed to load: ${describeThrown(error)}`, spec, spec);
  }
  const exported = loaded.default;
  if (typeof exported !== 'function') return exported;
  try {
    return await (exported as (config: Record<string, unknown>) => unknown)(config);
  } catch (error) {
    throw failure('invalid-export', `Plugin factory of ${spec} threw: ${describeThrown(error)}`, spec, spec);
  }
}

function readConfig(root: string): { module: string; config: Record<string, unknown> }[] {
  const file = pluginsConfigPath(root);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = pluginsConfigSchema.parse(YAML.parse(fs.readFileSync(file, 'utf8')));
    return parsed.plugins.filter((entry) => entry.enabled).map(({ module, config }) => ({ module, config }));
  } catch (error) {
    throw failure('invalid-config', `${file} is not a valid plugins.yaml: ${describeThrown(error)}`, null, file);
  }
}

/** The failure a thrown value stands for: a failure this loader created, as it is, anything else (a getter that threw, a non-Error value) as `invalid-export`. */
function asFailure(error: unknown, fallback: string, module: string | null): CliError {
  if (error instanceof CliError && ownFailures.has(error)) return error;
  return failure('invalid-export', `Plugin ${fallback} could not be read: ${describeThrown(error)}`, fallback, module);
}

function failedRecord(thrown: unknown, source: PluginSource, fallback: string, module: string | null): PluginRecord {
  const error = asFailure(thrown, fallback, module);
  const details = error.details as PluginFailure['details'];
  return {
    name: details.plugin ?? fallback, version: null, apiVersion: null, source, module, status: 'failed',
    provides: { profile: false, checkoutProviders: [], terminalLaunchers: [] },
    error: { code: error.code, message: error.message, details }
  };
}

interface Loader {
  records: PluginRecord[];
  plugins: Plugin[];
  accept(value: unknown, source: PluginSource, module: string | null, fallback: string): void;
}

function newLoader(version: string): Loader {
  const records: PluginRecord[] = [];
  const plugins: Plugin[] = [];
  const names = new Set<string>();
  const types = new Map<string, string>();
  const runtimeKeys = new Map<string, string>();
  const flags = new Map<string, string>();
  const launcherIds = new Map<string, string>();
  const launcherKeys = new Map<string, string>();
  const builtinLauncherIds = new Set([...builtinTerminalIds(), cmuxLauncher.id]);
  const builtinLauncherKeys = new Set([...OPEN_RESULT_CORE_KEYS, cmuxLauncher.resultKey]);

  /** Rejects values that are built in, taken by an earlier plugin or repeated inside this plugin. */
  const checkClaims = (label: string, values: string[], builtin: ReadonlySet<string>, owners: Map<string, string>, plugin: string, module: string | null): void => {
    values.forEach((value, index) => {
      if (builtin.has(value)) throw failure('duplicate', `Plugin ${plugin} provides ${label} ${value}, which is built in.`, plugin, module);
      const owner = owners.get(value) ?? (values.indexOf(value) < index ? plugin : undefined);
      if (owner !== undefined) throw failure('duplicate', `${label[0].toUpperCase()}${label.slice(1)} ${value} is already provided by plugin ${owner}.`, plugin, module);
    });
  };
  let profile: string | null = null;

  const accept = (value: unknown, source: PluginSource, module: string | null, fallback: string): void => {
    try {
      const plugin = validate(value, source, module, fallback, version);
      if (names.has(plugin.name)) throw failure('duplicate', `Plugin name ${plugin.name} is already loaded.`, plugin.name, module);
      if (plugin.profile && profile !== null) {
        throw failure('duplicate', `Plugin ${plugin.name} carries a profile, but ${profile} already does; at most one is allowed.`, plugin.name, module);
      }
      const provided = (plugin.checkoutProviders ?? []).map((provider) => provider.type);
      checkClaims('checkout type', provided, RESERVED_CHECKOUT_TYPES, types, plugin.name, module);
      const runtimeKeyList = (plugin.checkoutProviders ?? []).map((provider) => provider.runtimeKey);
      checkClaims('runtime key', runtimeKeyList, RESERVED_RUNTIME_KEYS, runtimeKeys, plugin.name, module);
      const flagList = (plugin.checkoutProviders ?? []).flatMap((provider) => provider.cli.options.flatMap((option) => flagClaims(new Option(option.flags))));
      checkClaims('CLI flag', flagList, RESERVED_FLAG_CLAIMS, flags, plugin.name, module);
      const launchers = plugin.terminalLaunchers ?? [];
      const launcherIdList = launchers.map((launcher) => launcher.id);
      const launcherKeyList = launchers.map((launcher) => launcher.resultKey);
      checkClaims('terminal id', launcherIdList, builtinLauncherIds, launcherIds, plugin.name, module);
      checkClaims('terminal result key', launcherKeyList, builtinLauncherKeys, launcherKeys, plugin.name, module);
      names.add(plugin.name);
      provided.forEach((type) => types.set(type, plugin.name));
      runtimeKeyList.forEach((key) => runtimeKeys.set(key, plugin.name));
      flagList.forEach((flag) => flags.set(flag, plugin.name));
      launcherIdList.forEach((id) => launcherIds.set(id, plugin.name));
      launcherKeyList.forEach((key) => launcherKeys.set(key, plugin.name));
      if (plugin.profile) profile = plugin.name;
      plugins.push(plugin);
      records.push({
        name: plugin.name, version: plugin.version, apiVersion: plugin.apiVersion, source, module, status: 'loaded',
        provides: { profile: Boolean(plugin.profile), checkoutProviders: provided, terminalLaunchers: launcherIdList }, error: null
      });
    } catch (error) {
      records.push(failedRecord(error, source, fallback, module));
    }
  };
  return { records, plugins, accept };
}

/** Loads only the bundled plugins of a distribution; nothing is read from disk. */
export function loadBundledPlugins(bundled: readonly Plugin[], coreVersion?: string): PluginRegistry {
  const loader = newLoader(coreVersion ?? corePackage().version);
  bundled.forEach((plugin, index) => loader.accept(plugin, 'bundled', null, `bundled[${index}]`));
  return { records: loader.records, plugins: loader.plugins };
}

/**
 * Bundled plugins load first, in the order the distribution passed them, then the
 * entries of `<root>/<config dir>/plugins.yaml`. One bad plugin never hides the
 * others: every failure is recorded and the caller decides (fail closed, or report).
 */
export async function loadPlugins(input: { root: string; bundled?: readonly Plugin[]; coreVersion?: string }): Promise<PluginRegistry> {
  const loader = newLoader(input.coreVersion ?? corePackage().version);
  const { records, plugins, accept } = loader;
  (input.bundled ?? bundledPlugins()).forEach((plugin, index) => accept(plugin, 'bundled', null, `bundled[${index}]`));

  let entries: { module: string; config: Record<string, unknown> }[] = [];
  try {
    entries = readConfig(input.root);
  } catch (error) {
    records.push(failedRecord(error, 'config', 'plugins.yaml', pluginsConfigPath(input.root)));
  }
  for (const entry of entries) {
    try {
      accept(await importExport(entry.module, entry.config), 'config', entry.module, entry.module);
    } catch (error) {
      records.push(failedRecord(error, 'config', entry.module, entry.module));
    }
  }
  return { records, plugins };
}

/** Loads for this invocation: root from `--root`, else the root environment variable, else the default root. */
export async function loadPluginRegistry(args: string[]): Promise<PluginRegistry> {
  return loadPlugins({ root: resolveRoot(prescanRoot(args)) });
}

/** The first failure as the error a command that fails closed reports. */
export function firstPluginFailure(value: PluginRegistry): CliError | null {
  const failed = value.records.find((record) => record.error);
  if (!failed?.error) return null;
  return configError(failed.error.message, 'Fix or disable the plugin, then retry; `plugins list --json` shows every plugin.', failed.error.details);
}

/** Wraps an exception thrown by plugin code; core errors pass through unchanged. */
export function wrapPluginError(plugin: string, error: unknown): CliError {
  if (isCliError(error)) return error;
  const cause = describeThrown(error);
  return unexpectedError(`Plugin ${plugin} failed: ${cause}`, { plugin, cause });
}

// Every function a plugin hands over is wrapped, so an exception that is not a
// core error reaches the user as UNEXPECTED_ERROR naming the plugin (see
// wrapPluginError). The wrapper works on a snapshot (see snapshotObject): the methods a
// class-based provider keeps on its prototype chain are included, and getters are read
// once. Schemas and class instances held as members pass through untouched.
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

export function guardPlugin<T extends object>(plugin: string, value: T): T {
  const wrapped: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(snapshotObject(value, []))) {
    if (typeof member === 'function') {
      wrapped[key] = (...args: unknown[]): unknown => {
        try {
          const result = (member as (...args: unknown[]) => unknown)(...args);
          return isThenable(result) ? Promise.resolve(result).catch((error: unknown) => { throw wrapPluginError(plugin, error); }) : result;
        } catch (error) {
          throw wrapPluginError(plugin, error);
        }
      };
    } else if (isPlainObject(member)) {
      wrapped[key] = guardPlugin(plugin, member);
    } else {
      wrapped[key] = member;
    }
  }
  return Object.freeze(wrapped) as T;
}

/**
 * Marks a loaded plugin as failed after the core found, past loading, that it cannot use it (its CLI options
 * could not be registered). The registry of the invocation loses its providers and launchers and lists it as failed.
 */
export function failLoadedPlugin(name: string, reason: string): void {
  const registry = getPluginRegistry();
  const records = registry.records.map((record) => {
    if (record.name !== name || record.status !== 'loaded') return record;
    return failedRecord(failure('invalid-export', `Plugin ${name} ${reason}`, name, record.module), record.source, name, record.module);
  });
  setPluginRegistry({ records, plugins: registry.plugins.filter((plugin) => plugin.name !== name) });
}

export function pluginsListResult(source: PluginRegistry = getPluginRegistry()): PluginsListResult {
  const core = corePackage();
  return {
    apiVersion: PLUGIN_API_VERSION,
    core: { name: core.name, version: core.version },
    distribution: { name: currentIdentity().packageName, version: getDistribution().version },
    plugins: source.records
  };
}
