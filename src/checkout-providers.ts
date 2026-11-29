import { configError } from './errors.js';
import type { CheckoutProvider } from './plugin-api.js';
import { getPluginRegistry, guardPlugin } from './plugins.js';
import type { ManifestRepo, RepoCheckoutPlan } from './types.js';

const guarded = new WeakMap<CheckoutProvider, CheckoutProvider>();

/** The checkout providers of every loaded plugin with the plugin's name, in load order, guarded. */
export function pluginCheckoutProviders(): { plugin: string; provider: CheckoutProvider }[] {
  return getPluginRegistry().plugins.flatMap((plugin) => (plugin.checkoutProviders ?? []).map((provider) => {
    let result = guarded.get(provider);
    if (!result) {
      result = guardPlugin(plugin.name, provider);
      guarded.set(provider, result);
    }
    return { plugin: plugin.name, provider: result };
  }));
}

/** The checkout providers of every loaded plugin, in load order, guarded. */
export function checkoutProviders(): CheckoutProvider[] {
  return pluginCheckoutProviders().map(({ provider }) => provider);
}

export function findCheckoutProvider(type: string): CheckoutProvider | undefined {
  return checkoutProviders().find((provider) => provider.type === type);
}

/** The provider of a non-`full` checkout type, or CONFIG_ERROR when no loaded plugin provides it. */
export function requireCheckoutProvider(type: string): CheckoutProvider {
  const provider = findCheckoutProvider(type);
  if (!provider) {
    throw configError(
      `Checkout type '${type}' needs a plugin that is not loaded.`,
      `Bundle or list a plugin that provides checkout type "${type}" (plugins.yaml in the root config directory); \`plugins list\` shows what is loaded.`,
      { checkoutType: type }
    );
  }
  return provider;
}

/** `checkout.type` of a manifest repo; `full` when it is absent or not a string. */
export function checkoutType(repo: ManifestRepo): string {
  const checkout = repo.runtime.checkout;
  const type = checkout && typeof checkout === 'object' && !Array.isArray(checkout) ? (checkout as Record<string, unknown>).type : undefined;
  return typeof type === 'string' && type ? type : 'full';
}

/** The plan of a manifest repo: the provider's reading, or just the type when no provider is loaded. */
export function checkoutPlan(repo: ManifestRepo): RepoCheckoutPlan {
  const type = checkoutType(repo);
  if (type === 'full') return { type: 'full' };
  const provider = findCheckoutProvider(type);
  return provider ? provider.readPlan(repo.runtime[provider.runtimeKey]) : { type };
}
