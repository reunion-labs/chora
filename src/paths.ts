import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cliName, currentIdentity, displayName, readProductEnv } from './distribution.js';
import { validationError } from './errors.js';
import { detectStorageSlug, identityDefaultRoot, storageNames, type StorageNames } from './identity.js';

export function expandHome(input: string): string {
  if (input === '~') {
    return os.homedir();
  }
  if (input.startsWith('~/')) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

export function defaultRoot(): string {
  return expandHome(identityDefaultRoot(currentIdentity()));
}

export function resolveRoot(root?: string): string {
  return path.resolve(expandHome(root || readProductEnv('ROOT') || defaultRoot()));
}

// A config directory of another product in a root: a hidden directory with both the `config.yaml` and the `repos.yaml`
// whose name is none of this identity's slugs. Both, because `init` always writes both, so every root config directory
// has them; a tool directory with only a `config.yaml` (`.continue/`, say) is not another product's root and must not
// make a root ambiguous.
function foreignConfigDir(root: string, slugs: string[]): string | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name.startsWith('.')).map((entry) => entry.name).sort();
  } catch {
    return undefined;
  }
  return names.find((name) => !slugs.includes(name.slice(1)) && ['config.yaml', 'repos.yaml'].every((file) => fs.existsSync(path.join(root, name, file))));
}

// The names persisted inside one agent root. The slug is fixed per root by which
// config directory it already has (see detectStorageSlug), so it is read from disk
// on every call: a root created by this process picks up its slug as soon as the
// config directory exists, and a legacy root keeps its legacy names. A root that has
// a config directory of another product is that product's root, or a root two products
// would share: it is refused instead of being given a second set of names, which the two
// would then rewrite and break each other's files in.
export function rootStorage(root: string): StorageNames {
  const identity = currentIdentity();
  const storage = unguardedRootStorage(root);
  const own = `.${storage.slug}`;
  const foreign = foreignConfigDir(root, [identity.name, ...identity.legacyNames]);
  if (foreign && fs.existsSync(path.join(root, own))) {
    throw validationError(`The agent root ${root} is ambiguous: it has both ${own}/ and ${foreign}/, the config directory of another product.`, `Use a root that belongs to one product. If ${foreign}/ is not needed here, move it out of the root; otherwise run ${cliName()} --root <new directory> init for a separate root. ${displayName()} does not read or change the other product's directory.`, { root, configDir: own, foreignConfigDir: foreign });
  }
  if (foreign) {
    throw validationError(`The agent root ${root} belongs to another product: it has ${foreign}/ and no ${own}/.`, `Use a root created by ${cliName()}: omit --root to use the default root ${identityDefaultRoot(identity)}, or run ${cliName()} --root <new directory> init. ${displayName()} does not read or change the other product's root.`, { root, foreignConfigDir: foreign });
  }
  return storage;
}

/** The root a command works on, resolved from `--root`, the environment or the default, and refused when it belongs to another product (see `rootStorage`). Every command that reads or writes a root gets it here, before anything is touched. */
export function guardedRoot(root?: string): string {
  const resolved = resolveRoot(root);
  rootStorage(resolved);
  return resolved;
}

/** The storage names of a root without the check for another product's root: only for reading what this product itself would put there (the plugin loader runs before any command can refuse). */
export function unguardedRootStorage(root: string): StorageNames {
  return storageNames(detectStorageSlug(currentIdentity(), (dirName) => fs.existsSync(path.join(root, dirName))));
}

export function rootPaths(root: string) {
  const storage = rootStorage(root);
  const configDir = path.join(root, storage.configDirName);
  return {
    root,
    storage,
    configDir,
    config: path.join(configDir, 'config.yaml'),
    registry: path.join(configDir, 'repos.yaml'),
    businesses: path.join(configDir, 'businesses.yaml'),
    poolConfig: path.join(configDir, 'pool.yaml'),
    cache: path.join(root, 'cache'),
    mirrors: path.join(root, 'cache', 'mirrors'),
    pool: path.join(root, 'cache', 'pool'),
    locks: path.join(root, 'cache', 'locks'),
    metadata: path.join(root, 'cache', 'metadata'),
    lastFetch: path.join(root, 'cache', 'metadata', 'last-fetch.json'),
    tasks: path.join(root, 'tasks'),
    archive: path.join(root, 'archive')
  };
}

export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'task';
}
