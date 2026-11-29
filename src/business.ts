import { z } from 'zod';
import { checkoutProviders, findCheckoutProvider } from './checkout-providers.js';
import { configError, validationError } from './errors.js';
import { ensureDir, readYaml, writeYaml } from './fsutil.js';
import { rootPaths } from './paths.js';
import { readRegistry, requireRepo } from './registry.js';
import type {
  BusinessRegistry,
  BusinessRegistryEntry,
  RepoCheckoutPlan,
  RepoCheckoutSelection
} from './types.js';
import { cliName } from './distribution.js';

const namePattern = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

const fullCheckoutSchema = z
  .object({
    type: z.literal('full')
  })
  .strict();

// Built on each parse: the arms depend on the checkout providers loaded now. A type
// no loaded plugin provides is kept as is (generic arm); only start and add-repo need its provider.
function checkoutSchema(): z.ZodTypeAny {
  const providers = checkoutProviders();
  const types = new Set(['full', ...providers.map((provider) => provider.type)]);
  const arms = [
    fullCheckoutSchema,
    ...providers.map((provider) => provider.registrySchema),
    z.object({ type: z.string().min(1).refine((type) => !types.has(type)) }).passthrough()
  ] as unknown as [z.ZodTypeAny, z.ZodTypeAny];
  return z.union(arms);
}

const businessRegistrySchema = z
  .object({
    businesses: z.record(
      z.object({
        repos: z.record(
          z
            .object({
              checkout: z.lazy(checkoutSchema)
            })
            .strict()
        )
      }).strict()
    )
  })
  .strict();

function formatIssues(error: z.ZodError): Array<Record<string, string>> {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message
  }));
}

function assertSafeName(kind: 'business' | 'repo', value: string): void {
  if (!namePattern.test(value)) {
    throw validationError(`Invalid ${kind} name.`, 'Use letters, numbers, ".", "_", and "-"; "." and ".." are not allowed.', {
      [kind]: value
    });
  }
}

function validateNameKeys(registry: BusinessRegistry, filePath: string): void {
  for (const [business, entry] of Object.entries(registry.businesses)) {
    if (!namePattern.test(business)) {
      throw configError('Business registry contains an invalid business name.', undefined, {
        filePath,
        business
      });
    }
    for (const repo of Object.keys(entry.repos)) {
      if (!namePattern.test(repo)) {
        throw configError('Business registry contains an invalid repo name.', undefined, {
          filePath,
          business,
          repo
        });
      }
    }
  }
}

function normalizeCheckout(checkout: RepoCheckoutPlan): RepoCheckoutPlan {
  if (checkout.type === 'full') {
    return { type: 'full' };
  }
  const provider = findCheckoutProvider(checkout.type);
  return provider ? provider.normalize(checkout) : checkout;
}

function validateRegistry(value: unknown, filePath: string): BusinessRegistry {
  const parsed = businessRegistrySchema.safeParse(value);
  if (!parsed.success) {
    throw configError('Business registry schema validation failed.', undefined, {
      filePath,
      issues: formatIssues(parsed.error)
    });
  }
  const data = parsed.data as BusinessRegistry;
  validateNameKeys(data, filePath);
  return data;
}

export async function readBusinessRegistry(root: string): Promise<BusinessRegistry> {
  const filePath = rootPaths(root).businesses;
  return validateRegistry(await readYaml<unknown>(filePath, { businesses: {} }), filePath);
}

export async function writeBusinessRegistry(root: string, registry: BusinessRegistry): Promise<void> {
  await ensureDir(rootPaths(root).configDir);
  const filePath = rootPaths(root).businesses;
  await writeYaml(filePath, validateRegistry(registry, filePath));
}

export async function addBusinessRepo(
  root: string,
  business: string,
  repo: string,
  checkout: RepoCheckoutPlan
): Promise<{ business: string; repo: string; checkout: RepoCheckoutPlan }> {
  assertSafeName('business', business);
  assertSafeName('repo', repo);
  const registry = await readRegistry(root);
  requireRepo(registry, repo);
  const businessRegistry = await readBusinessRegistry(root);
  const entry: BusinessRegistryEntry = businessRegistry.businesses[business] || { repos: {} };
  entry.repos[repo] = { checkout: normalizeCheckout(checkout) };
  businessRegistry.businesses[business] = entry;
  await writeBusinessRegistry(root, businessRegistry);
  return { business, repo, checkout: entry.repos[repo].checkout };
}

export async function listBusinesses(root: string): Promise<Array<{ business: string; repos: string[] }>> {
  const registry = await readBusinessRegistry(root);
  return Object.entries(registry.businesses)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([business, entry]) => ({
      business,
      repos: Object.keys(entry.repos).sort()
    }));
}

export async function showBusiness(root: string, business: string): Promise<{ business: string; repos: BusinessRegistryEntry['repos'] }> {
  assertSafeName('business', business);
  const registry = await readBusinessRegistry(root);
  const entry = registry.businesses[business];
  if (!entry) {
    throw configError(`Business "${business}" is not registered`, `Use ${cliName()} business add to register it.`, {
      business
    });
  }
  return { business, repos: entry.repos };
}

function businessRepoKey(business: string, repo: string): string {
  return `${business}/${repo}`;
}

function parseBusinessRepoPair(value: string): { business: string; repo: string; key: string } {
  const parts = value.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw validationError('Invalid --business-repo value.', 'Use the exact <business>/<repo> format.', {
      businessRepo: value
    });
  }
  const [business, repo] = parts;
  assertSafeName('business', business);
  assertSafeName('repo', repo);
  return { business, repo, key: businessRepoKey(business, repo) };
}

function addSelection(
  selections: Map<string, RepoCheckoutSelection>,
  repo: string,
  checkout: RepoCheckoutPlan,
  business: string | null
): void {
  const existing = selections.get(repo);
  if (!existing) {
    selections.set(repo, {
      repo,
      checkout: normalizeCheckout(checkout),
      businesses: business ? [business] : []
    });
    return;
  }
  if (business && !existing.businesses.includes(business)) {
    existing.businesses.push(business);
  }
  if (existing.checkout.type !== checkout.type) {
    throw validationError('Repo checkout type conflict.', `Use either ${checkoutTypes().join(' or ')} checkout for a repo in one start command.`, {
      repo,
      existingCheckout: existing.checkout,
      requestedCheckout: checkout,
      businesses: existing.businesses
    });
  }
  findCheckoutProvider(checkout.type)?.merge(existing.checkout, checkout);
}

export async function expandBusinessSelection(
  root: string,
  businessRepoPairs: string[],
  businessAllNames: string[],
  directRepoNames: string[]
): Promise<{ businesses: string[]; businessRepoSelections: string[]; selections: RepoCheckoutSelection[] }> {
  const uniqueBusinessAllNames: string[] = [];
  for (const business of businessAllNames) {
    assertSafeName('business', business);
    if (!uniqueBusinessAllNames.includes(business)) {
      uniqueBusinessAllNames.push(business);
    }
  }
  const parsedPairs: Array<{ business: string; repo: string; key: string }> = [];
  const seenPairs = new Set<string>();
  for (const value of businessRepoPairs) {
    const pair = parseBusinessRepoPair(value);
    if (!seenPairs.has(pair.key)) {
      seenPairs.add(pair.key);
      parsedPairs.push(pair);
    }
  }
  const uniqueDirectRepos: string[] = [];
  for (const repo of directRepoNames) {
    assertSafeName('repo', repo);
    if (!uniqueDirectRepos.includes(repo)) {
      uniqueDirectRepos.push(repo);
    }
  }

  const repoRegistry = await readRegistry(root);
  const selections = new Map<string, RepoCheckoutSelection>();
  const businesses: string[] = [];
  const businessRepoSelections: string[] = [];
  const selectedPairKeys = new Set<string>();

  const addBusinessRepoSelection = (
    businessRegistry: BusinessRegistry,
    business: string,
    repo: string,
    key: string
  ): void => {
    const entry = businessRegistry.businesses[business];
    if (!entry) {
      throw configError(`Business "${business}" is not registered`, `Use ${cliName()} business add to register it.`, {
        business
      });
    }
    const repoEntry = entry.repos[repo];
    if (!repoEntry) {
      throw configError(`Repo "${repo}" is not registered under business "${business}"`, `Use ${cliName()} business show to inspect registered repos.`, {
        business,
        repo
      });
    }
    requireRepo(repoRegistry, repo);
    if (!selectedPairKeys.has(key)) {
      selectedPairKeys.add(key);
      businessRepoSelections.push(key);
    }
    if (!businesses.includes(business)) {
      businesses.push(business);
    }
    addSelection(selections, repo, repoEntry.checkout, business);
  };

  if (uniqueBusinessAllNames.length > 0 || parsedPairs.length > 0) {
    const businessRegistry = await readBusinessRegistry(root);
    for (const business of uniqueBusinessAllNames) {
      const entry = businessRegistry.businesses[business];
      if (!entry) {
        throw configError(`Business "${business}" is not registered`, `Use ${cliName()} business add to register it.`, {
          business
        });
      }
      for (const [repo, repoEntry] of Object.entries(entry.repos)) {
        requireRepo(repoRegistry, repo);
        const key = businessRepoKey(business, repo);
        if (!selectedPairKeys.has(key)) {
          selectedPairKeys.add(key);
          businessRepoSelections.push(key);
        }
        if (!businesses.includes(business)) {
          businesses.push(business);
        }
        addSelection(selections, repo, repoEntry.checkout, business);
      }
    }
    for (const pair of parsedPairs) {
      addBusinessRepoSelection(businessRegistry, pair.business, pair.repo, pair.key);
    }
  }

  for (const repo of uniqueDirectRepos) {
    requireRepo(repoRegistry, repo);
    addSelection(selections, repo, { type: 'full' }, null);
  }

  return {
    businesses,
    businessRepoSelections,
    selections: [...selections.values()]
  };
}

/** `full`, then the types of the loaded providers, for help and hints. */
export function checkoutTypes(): string[] {
  return ['full', ...checkoutProviders().map((provider) => provider.type)];
}

export function checkoutFromCli(options: Record<string, unknown> & { checkout?: string }): RepoCheckoutPlan {
  if (options.checkout === 'full') {
    return { type: 'full' };
  }
  const provider = findCheckoutProvider(options.checkout as string);
  if (!provider) {
    throw validationError('Invalid --checkout value.', `Use ${checkoutTypes().map((type) => `--checkout ${type}`).join(' or ')}.`, {
      checkout: options.checkout
    });
  }
  return provider.cli.fromOptions(options);
}
