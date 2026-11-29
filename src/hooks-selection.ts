import { checkoutType, findCheckoutProvider } from './checkout-providers.js';
import type { ManifestRepo } from './types.js';

// Full selects the root. A provider selects its own directories; a repo whose
// provider is not loaded selects none (its Hooks cannot be discovered), so end keeps working.
export async function selectedHookDirectories(base: string, repo: ManifestRepo): Promise<string[]> {
  const type = checkoutType(repo);
  if (type === 'full') return ['.'];
  return findCheckoutProvider(type)?.hookDirectories(base, repo) ?? [];
}
