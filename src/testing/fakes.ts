// Fixtures that stand in for plugins: a checkout provider that needs only Git, a
// terminal launcher that opens nothing, and a plugin wrapper. They let the core's
// provider and launcher code paths be tested without any real plugin.
import fs from 'node:fs';
import path from 'node:path';
import { validationError } from '../errors.js';
import { git } from '../shell.js';
import { PLUGIN_API_VERSION, z, type CheckoutPlan, type CheckoutProvider, type Plugin, type TerminalLauncher } from '../plugin-api.js';

export interface FakeCheckoutPlan extends CheckoutPlan {
  type: 'fake';
  selectors: string[];
}

const selectors = z.array(z.string().min(1));

function dedupe(values: string[]): string[] {
  return values.filter((value, index) => values.indexOf(value) === index);
}

const plan = (value: CheckoutPlan) => value as FakeCheckoutPlan;

function readSelectors(runtime: unknown): string[] {
  const value = (runtime as { selectors?: unknown } | undefined)?.selectors;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * A checkout provider of type `fake`: a clone of `git_url` restricted by a list of
 * selectors, recorded in `core.fakeSelection`. It mirrors the shape of a real
 * sparse-checkout provider (registry arm, flags, runtime block, provisioning,
 * doctor checks, Hook directories, `restore`) with plain Git. `overrides` replace members; `restore: undefined`
 * makes a provider that does not support `remove-repo` and `restore-repo`.
 */
export function fakeCheckoutProvider(overrides: Partial<CheckoutProvider> = {}): CheckoutProvider {
  return {
    type: 'fake',
    runtimeKey: 'fake',
    usesMirror: false,
    registrySchema: z.object({ type: z.literal('fake'), selectors }).strict().refine((value) => value.selectors.length > 0, { message: 'Fake checkout requires at least one selector.' }) as unknown as CheckoutProvider['registrySchema'],
    normalize: (value) => ({ type: 'fake', selectors: dedupe(plan(value).selectors) }),
    merge(target, source) {
      for (const selector of plan(source).selectors) if (!plan(target).selectors.includes(selector)) plan(target).selectors.push(selector);
    },
    equals: (left, right) => plan(left).selectors.join('\n') === plan(right).selectors.join('\n'),
    cli: {
      options: [{ flags: '--fake-selector <selector>', description: 'Fake selector' }],
      fromOptions(options) {
        const chosen = [...((options.fakeSelector as string[] | undefined) ?? [])];
        if (chosen.length === 0) throw validationError('Fake checkout requires at least one selector.', 'Pass --fake-selector.');
        return { type: 'fake', selectors: chosen } as FakeCheckoutPlan;
      }
    },
    runtimeSchema: z.object({ selectors: selectors.min(1) }).strict(),
    buildRuntime: (value) => ({ selectors: [...plan(value).selectors] }),
    readPlan: (runtime) => ({ type: 'fake', selectors: readSelectors(runtime) }) as FakeCheckoutPlan,
    resolveSource({ repoName, entry, configDirName }) {
      if (!entry.git_url) {
        throw validationError('Fake checkout requires a repo git_url.', `Add git_url to ${configDirName}/repos.yaml for this repo.`, { repo: repoName });
      }
      return {
        canonical: entry.git_url, value: entry.git_url, type: 'git_url', preference: entry.source_preference,
        git_url: entry.git_url, local_path: entry.local_path ? path.resolve(entry.local_path) : null
      };
    },
    checkSource({ repoName, repo, entry }) {
      if (!entry.git_url || entry.git_url !== repo.source.value) {
        throw validationError('Repository source has changed since this task was created.', 'Start a new slug for a changed fake source.', { repo: repoName });
      }
    },
    preflight: () => undefined,
    provision({ repo, repoPath }) {
      const gitUrl = repo.source.git_url as string;
      git(['clone', '--branch', repo.base_ref, gitUrl, repoPath]);
      git(['config', 'core.fakeSelection', ((repo.runtime.fake as { selectors: string[] }).selectors).join(',')], repoPath);
      const sha = git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
      git(['checkout', '-B', repo.task_branch, sha], repoPath);
      return { baseSha: sha, fetchStatus: 'fake' };
    },
    isHealthy: ({ repoPath }) => git(['config', '--get', 'core.fakeSelection'], repoPath, true).stdout.trim() !== '',
    doctorChecks({ repoName, repoPath }) {
      const actual = git(['config', '--get', 'core.fakeSelection'], repoPath, true).stdout.trim();
      return [{ check: { repo: repoName, check: 'fake-selection', actual: actual || null }, ok: actual !== '', failureState: 'error', category: 'fake-materialization' }];
    },
    contextLines: (repo) => [`  - Fake Selectors: ${readSelectors(repo.runtime.fake).join(', ') || 'None'}`],
    agentsRule: 'Fake checkout repos are restricted by selectors.',
    async hookDirectories(base, repo) {
      const chosen = readSelectors(repo.runtime.fake);
      return chosen.filter((selector) => fs.existsSync(path.join(base, selector)));
    },
    restore: {
      label: 'Fake',
      cloneStep: (repo) => `Clone ${repo.base_ref} and apply the recorded fake selection.`,
      clone({ repo, repoPath }) {
        git(['clone', '--branch', repo.base_ref, repo.source.git_url as string, repoPath]);
        git(['config', 'core.fakeSelection', readSelectors(repo.runtime.fake).join(',')], repoPath);
      },
      checkoutBranch: ({ repoPath }, branch, sha) => {
        git(['checkout', '-q', '-B', branch, sha], repoPath);
      }
    },
    ...overrides
  };
}

/** A terminal launcher that plans and "launches" nothing; `overrides` replace members. */
export function fakeTerminalLauncher(id: string, overrides: Partial<TerminalLauncher> = {}): TerminalLauncher {
  return {
    id,
    resultKey: id,
    available: () => true,
    resolveMode: (requested) => ({ requestedMode: requested, actualMode: requested, fallbackReason: null }),
    launch: async () => ({ terminal: { executable: id, executablePath: `/bin/${id}` }, invocation: { executable: id, args: [], cwd: null }, launched: false, pid: null, section: {} }),
    ...overrides
  };
}

/** A plugin of API version 1 that provides the given parts. */
export function fakePlugin(name: string, parts: Partial<Omit<Plugin, 'apiVersion' | 'name'>> = {}): Plugin {
  return { apiVersion: PLUGIN_API_VERSION, name, version: '1.0.0', ...parts };
}
