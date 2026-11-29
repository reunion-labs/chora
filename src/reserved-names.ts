// Names the core owns and a plugin must not claim: the keys of a repository in `status` and of the manifest
// runtime, and the flags of the program and of `business add`. `task.ts` and `index.ts` build their objects
// from these lists, so a key the core adds cannot be forgotten here (the compiler objects), and the loader
// rejects a plugin that claims one.
import { Option } from 'commander';

/** Keys of a repository object in `status` and `status --json`; a provider's `runtimeKey` is added next to them. */
export const STATUS_REPO_KEYS = [
  'path', 'logicalPath', 'branch', 'head', 'dirty', 'origin', 'source', 'materialization', 'sourceBranch', 'checkout',
  'businesses', 'runtime', 'lastFetch'
] as const;
export type StatusRepoKey = (typeof STATUS_REPO_KEYS)[number];

/** Keys the core itself writes into a manifest repository's `runtime`; a provider's block is stored next to them. */
export const MANIFEST_RUNTIME_KEYS = ['businesses', 'checkout', 'materialization'] as const;
export type ManifestRuntimeKey = (typeof MANIFEST_RUNTIME_KEYS)[number];

export const RESERVED_RUNTIME_KEYS: ReadonlySet<string> = new Set<string>([...STATUS_REPO_KEYS, ...MANIFEST_RUNTIME_KEYS, '__proto__']);

/**
 * Checkout and materialization types the core owns: `full` is the built-in checkout type, `worktree` and
 * `dangerously-cursor-source` are its materializations (restore points record `worktree` as the built-in sentinel).
 * A provider's `type` is both a checkout type and a materialization type, so it may be none of them.
 */
export const RESERVED_CHECKOUT_TYPES: ReadonlySet<string> = new Set<string>(['full', 'worktree', 'dangerously-cursor-source']);

/** The flags of the program and of `business add` that `createProgram` registers itself. */
export const CORE_FLAGS = {
  root: '--root <path>',
  json: '--json',
  autoUpdate: '--no-auto-update',
  logDir: '--log-dir <path>',
  repo: '--repo <repo>',
  checkout: '--checkout <type>'
} as const;

/** Commander adds these to the program and to every command. */
const COMMANDER_FLAGS = ['-V, --version', '-h, --help'] as const;

/** What a flag claims: its long and short form and the option key it parses to (`--no-x` and `--x` share `x`). */
export function flagClaims(option: Option): string[] {
  return [option.long, option.short, `key:${option.attributeName()}`].filter((claim): claim is string => claim !== undefined);
}

/** Every claim the core's own flags make on `business add`. */
export const RESERVED_FLAG_CLAIMS: ReadonlySet<string> = new Set(
  [...COMMANDER_FLAGS, ...Object.values(CORE_FLAGS)].flatMap((flags) => flagClaims(new Option(flags)))
);
