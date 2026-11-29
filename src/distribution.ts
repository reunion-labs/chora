import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DistributionProfile, Plugin } from './plugin-api.js';
import {
  DEFAULT_IDENTITY,
  envForAllPrefixes,
  identityNames,
  isProductIdentity,
  readEnvVar,
  type IdentityNames,
  type ProductIdentity
} from './identity.js';

// The process-wide distribution context: who this process is (identity), where
// the distribution package lives (update store, bundled skill, version). The core
// never infers it from its own file location except for the default context.
export interface ResolvedDistributionText {
  nonCodeArtifacts: string[];
  cursorOnlyNotice: string;
}

/** The wording of generated task files when the distribution's profile does not set it. */
export const DEFAULT_TEXT: ResolvedDistributionText = {
  nonCodeArtifacts: ['Prompt', 'configuration'],
  cursorOnlyNotice: 'This workspace supports Cursor only.'
};

export function isDistributionText(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { nonCodeArtifacts, cursorOnlyNotice } = value as { nonCodeArtifacts?: unknown; cursorOnlyNotice?: unknown };
  const artifacts = nonCodeArtifacts === undefined
    || (Array.isArray(nonCodeArtifacts) && nonCodeArtifacts.length > 0 && nonCodeArtifacts.every((item) => typeof item === 'string' && item.trim() !== ''));
  return artifacts && (cursorOnlyNotice === undefined || (typeof cursorOnlyNotice === 'string' && cursorOnlyNotice.trim() !== ''));
}

export interface Distribution {
  identity: ProductIdentity;
  text: ResolvedDistributionText;
  packageRoot: string;
  version: string;
}

export interface DistributionInput {
  identity?: ProductIdentity;
  packageRoot?: string;
  version?: string;
  /** Bundled plugins: static, ordered. The single one that carries a `profile` supplies the identity. Omitted: none. */
  plugins?: readonly Plugin[];
}

export function corePackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function readPackage(packageRoot: string): { name: string; version: string } {
  return JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { name: string; version: string };
}

function readVersion(packageRoot: string): string {
  return readPackage(packageRoot).version;
}

/** The core package itself; the distribution's name and version may differ once the core is a dependency. */
export function corePackage(): { name: string; version: string } {
  return readPackage(corePackageRoot());
}

export function coreVersion(): string {
  return corePackage().version;
}

/** The `profile` of the first bundled plugin that carries a valid identity. Validation of the rest is the loader's job. */
function bundledProfile(plugins: readonly Plugin[]): DistributionProfile | undefined {
  for (const plugin of plugins) {
    const profile = (plugin as { profile?: { identity?: unknown } } | null)?.profile;
    if (isProductIdentity(profile?.identity)) return profile as DistributionProfile;
  }
  return undefined;
}

let current: Distribution | undefined;
let bundled: readonly Plugin[] = [];
// Counts the contexts set explicitly; whatever was derived from an earlier one (the plugin registry) is stale.
let generation = 0;

/** Changes whenever the distribution context is set or reset (not when the default one is first read). */
export function distributionGeneration(): number {
  return generation;
}

// Called once at start-up. Omitted fields fall back to the core package: its root,
// the default identity, and the version of the package at the (given) root. An
// explicit identity wins over a bundled profile; without either the default applies.
export function setDistribution(input: DistributionInput = {}): Distribution {
  generation += 1;
  const packageRoot = input.packageRoot ?? corePackageRoot();
  bundled = input.plugins ?? [];
  const profile = bundledProfile(bundled);
  const text = isDistributionText(profile?.text) ? profile?.text : undefined;
  current = {
    identity: input.identity ?? profile?.identity ?? DEFAULT_IDENTITY,
    text: { nonCodeArtifacts: [...(text?.nonCodeArtifacts ?? DEFAULT_TEXT.nonCodeArtifacts)], cursorOnlyNotice: text?.cursorOnlyNotice ?? DEFAULT_TEXT.cursorOnlyNotice },
    packageRoot,
    version: input.version ?? readVersion(packageRoot)
  };
  return current;
}

// Without a prior setDistribution the default context applies: the core's own
// package, the default identity and no bundled plugins. A separate process (a
// worker) never inherits a distribution from its parent; it starts through the
// distribution's own worker entry, which establishes it first.
export function getDistribution(): Distribution {
  if (current) return current;
  const before = generation;
  const created = setDistribution();
  generation = before;
  return created;
}

/** Drops the context so the next read rebuilds the default one (tests). */
export function resetDistribution(): void {
  generation += 1;
  current = undefined;
  bundled = [];
}

/** The plugins the distribution passed to `setDistribution`, in order; none for the default context. */
export function bundledPlugins(): readonly Plugin[] {
  return bundled;
}

export function currentIdentity(): ProductIdentity {
  return getDistribution().identity;
}

export function currentNames(): IdentityNames {
  return identityNames(currentIdentity());
}

/** Kinds of non-code work a repository-free task holds, as the distribution words them. */
export function nonCodeArtifacts(): string[] {
  return getDistribution().text.nonCodeArtifacts;
}

/** The notice for a task with a Cursor-only source checkout, as the distribution words it. */
export function cursorOnlyNotice(): string {
  return getDistribution().text.cursorOnlyNotice;
}

/** The CLI name of the running distribution. */
export function cliName(): string {
  return currentIdentity().name;
}

/** The product's display name, for prose. */
export function displayName(): string {
  return currentIdentity().displayName;
}

/** Reads `<PRIMARY>_<suffix>`, else each legacy prefix. */
export function readProductEnv(suffix: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readEnvVar(currentIdentity(), suffix, env);
}

/** `<PREFIX>_<suffix>=value` under the primary and every legacy prefix. */
export function productEnv(suffix: string, value: string): Record<string, string> {
  return envForAllPrefixes(currentIdentity(), suffix, value);
}

/**
 * Reads a variable that identifies this installation (`UPDATE_ROOT`, `UPDATE_CHILD`): the primary prefix only.
 * Another product installed on the same machine, such as the one this one replaced, sets its own under its own
 * prefix; honouring that here would point this process at the other installation.
 */
export function readInstallationEnv(suffix: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`${currentNames().envPrefix}${suffix}`];
}

/** `<PRIMARY>_<suffix>=value` for a variable that identifies this installation; never written under a legacy prefix. */
export function installationEnv(suffix: string, value: string): Record<string, string> {
  return { [`${currentNames().envPrefix}${suffix}`]: value };
}
