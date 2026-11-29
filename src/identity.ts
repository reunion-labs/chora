// The product identity: the only place that spells the product name. Every other
// name (env prefix, config dir, mirror remote, refs, markers, skill dir, ...) is
// derived from it by the pure helpers below. `legacyNames` lists earlier names
// whose on-disk and environment conventions are still read (read-compat only).

export interface ProductIdentity {
  /** CLI name, skill name, user-config dir and storage slug. */
  name: string;
  displayName: string;
  /** npm package used by the self-updater, scoped (`@scope/name`) or not. */
  packageName: string;
  legacyNames: readonly string[];
  /** Default agent root as a `~/...` path; omitted: `~/<name>`. */
  defaultRoot?: string;
  /**
   * Prefix of the product-named `launch.yaml` remote target keys (`<prefix>_root`, `<prefix>_executable`), which then
   * are the primary keys with `task_root` / `executable` as aliases; omitted: only the neutral keys exist.
   */
  remoteKeyPrefix?: string;
}

export const DEFAULT_IDENTITY: ProductIdentity = {
  name: 'chora',
  displayName: 'Chora',
  packageName: '@reunion-labs/chora',
  legacyNames: []
};

/** Runtime shape check for an identity that arrives from outside (environment, plugin). */
export function isProductIdentity(value: unknown): value is ProductIdentity {
  if (!value || typeof value !== 'object') return false;
  const { name, displayName, packageName, legacyNames, defaultRoot, remoteKeyPrefix } = value as Record<string, unknown>;
  const text = (item: unknown) => typeof item === 'string' && item.length > 0;
  const homeRelative = (item: unknown) => typeof item === 'string' && item.startsWith('~/') && item.length > 2;
  const keyPrefix = (item: unknown) => typeof item === 'string' && /^[a-z][a-z0-9_]*$/.test(item);
  return text(name) && text(displayName) && text(packageName) && Array.isArray(legacyNames) && legacyNames.every(text)
    && (defaultRoot === undefined || homeRelative(defaultRoot)) && (remoteKeyPrefix === undefined || keyPrefix(remoteKeyPrefix));
}

/** The default agent root of an identity, as a `~/...` path. */
export function identityDefaultRoot(identity: ProductIdentity): string {
  return identity.defaultRoot ?? `~/${identity.name}`;
}

/** `chora` -> `CHORA_`. */
export function envPrefix(name: string): string {
  return `${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_`;
}

/** The names persisted inside one agent root; fixed per root by its storage slug. */
export interface StorageNames {
  slug: string;
  /** Root config directory name, `.<slug>`. */
  configDirName: string;
  /** Private fetch remote inside a repo mirror. */
  mirrorRemote: string;
  /** Prefix of the private refs in a mirror, `refs/<slug>/`. */
  refNamespace: string;
  /** Prefix of a run-log directory name, `<slug>-`. */
  runLogPrefix: string;
  startFailureBegin: string;
  startFailureEnd: string;
  /** Reason prefix of a pool claim lock, `<slug> pool`. */
  lockReasonPrefix: string;
  /** Infix of a stranded-restore directory, `.<slug>-restored-`. */
  restoredInfix: string;
}

export function storageNames(slug: string): StorageNames {
  return {
    slug,
    configDirName: `.${slug}`,
    mirrorRemote: `${slug}-source`,
    refNamespace: `refs/${slug}/`,
    runLogPrefix: `${slug}-`,
    startFailureBegin: `<!-- ${slug}:start-failure -->`,
    startFailureEnd: `<!-- /${slug}:start-failure -->`,
    lockReasonPrefix: `${slug} pool`,
    restoredInfix: `.${slug}-restored-`
  };
}

/** The identity's names that do not depend on a root. */
export interface IdentityNames {
  name: string;
  displayName: string;
  /** Executable name of the CLI. */
  binName: string;
  envPrefix: string;
  /** Every env prefix read, primary first. */
  envPrefixes: string[];
  /** Skill name; its bundled directory is `skillDir`. */
  skillName: string;
  skillDir: string;
  /** Infix of a displaced Skill backup next to its target, `.<name>-backup-`. */
  backupInfix: string;
  /** User-config directory name for the primary name. */
  userConfigDirName: string;
  packageName: string;
  /** `@scope` of the package, or null when unscoped. */
  packageScope: string | null;
  /** `npm config get <key>` key for the registry of the package. */
  registryConfigKey: string;
  /** Path segments under the npm global prefix: `lib/node_modules/<package>`. */
  installSegments: string[];
  /** `node_modules/<package>` in a lockfile (always `/`). */
  lockPackageKey: string;
  /** Primary slug first, then the legacy ones. */
  slugs: string[];
}

export function identityNames(identity: ProductIdentity): IdentityNames {
  const scope = identity.packageName.startsWith('@') ? identity.packageName.split('/')[0] : null;
  return {
    name: identity.name,
    displayName: identity.displayName,
    binName: identity.name,
    envPrefix: envPrefix(identity.name),
    envPrefixes: [identity.name, ...identity.legacyNames].map(envPrefix),
    skillName: identity.name,
    skillDir: `skills/${identity.name}`,
    backupInfix: `.${identity.name}-backup-`,
    userConfigDirName: identity.name,
    packageName: identity.packageName,
    packageScope: scope,
    registryConfigKey: scope ? `${scope}:registry` : 'registry',
    installSegments: ['lib', 'node_modules', ...identity.packageName.split('/')],
    lockPackageKey: `node_modules/${identity.packageName}`,
    slugs: [identity.name, ...identity.legacyNames]
  };
}

/**
 * The storage slug of one agent root. `.<name>/` present -> name; else the first
 * legacy `.<legacy>/` present -> that legacy name; else (a new root) -> name.
 * A root never mixes slugs.
 */
export function detectStorageSlug(identity: ProductIdentity, hasDir: (dirName: string) => boolean): string {
  const slugs = [identity.name, ...identity.legacyNames];
  return slugs.find((slug) => hasDir(`.${slug}`)) ?? identity.name;
}

/** Reads `<PREFIX>X` for the primary prefix, else each legacy prefix. */
export function readEnvVar(identity: ProductIdentity, suffix: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const prefix of identityNames(identity).envPrefixes) {
    const value = env[`${prefix}${suffix}`];
    if (value !== undefined) return value;
  }
  return undefined;
}

/** `{ <PREFIX>X: value }` for the primary prefix and every legacy prefix. */
export function envForAllPrefixes(identity: ProductIdentity, suffix: string, value: string): Record<string, string> {
  return Object.fromEntries(identityNames(identity).envPrefixes.map((prefix) => [`${prefix}${suffix}`, value]));
}
