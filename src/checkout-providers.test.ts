import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkoutPlan, checkoutProviders, checkoutType, findCheckoutProvider, requireCheckoutProvider } from './checkout-providers.js';
import { resetDistribution, setDistribution } from './distribution.js';
import { CliError, validationError } from './errors.js';
import { z, type CheckoutProvider, type Plugin } from './plugin-api.js';
import { setPluginRegistry } from './plugins.js';
import { preflightCheckouts } from './task.js';
import type { ManifestRepo } from './types.js';

/** A minimal provider; `overrides` replace members so each test can make one of them misbehave. */
function fakeProvider(overrides: Partial<CheckoutProvider> = {}): CheckoutProvider {
  return {
    type: 'fake',
    runtimeKey: 'fake',
    usesMirror: false,
    registrySchema: z.object({ type: z.literal('fake'), value: z.string() }).strict() as unknown as CheckoutProvider['registrySchema'],
    normalize: (plan) => plan,
    merge: () => undefined,
    equals: (left, right) => left.value === right.value,
    cli: { options: [{ flags: '--fake-value <value>', description: 'Fake value' }], fromOptions: (options) => ({ type: 'fake', value: String(options.fakeValue) }) },
    runtimeSchema: z.object({ value: z.string() }).strict(),
    buildRuntime: (plan) => ({ value: plan.value }),
    readPlan: (runtime) => ({ type: 'fake', value: (runtime as { value: string }).value }),
    resolveSource: () => { throw new Error('unused'); },
    checkSource: () => undefined,
    preflight: () => undefined,
    provision: () => ({ baseSha: 'a'.repeat(40), fetchStatus: 'fake' }),
    isHealthy: () => true,
    doctorChecks: () => [],
    contextLines: () => ['  - Fake Value: v'],
    agentsRule: 'Fake checkouts are fake.',
    hookDirectories: async () => ['.'],
    ...overrides
  };
}

function fakePlugin(provider: CheckoutProvider = fakeProvider(), name = 'fake-plugin'): Plugin {
  return { apiVersion: 1, name, version: '1.0.0', checkoutProviders: [provider] };
}

function repo(runtime: Record<string, unknown>): ManifestRepo {
  return {
    source: { canonical: 'c', value: 'c', type: 'git_url', preference: 'local-first', git_url: 'c', local_path: null },
    cache: '/cache', path: 'repos/a', base_ref: 'main', base_ref_resolved_sha: null, task_branch: 't', read_only: false,
    runtime, fetch: { last_at: null, last_status: 'unknown' }
  };
}

beforeEach(() => setDistribution({ plugins: [fakePlugin()] }));
afterEach(() => {
  resetDistribution();
  setPluginRegistry({ records: [], plugins: [] });
});

describe('checkout provider registry', () => {
  it('lists the providers of the loaded plugins and finds them by type', () => {
    expect(checkoutProviders().map((provider) => provider.type)).toEqual(['fake']);
    expect(findCheckoutProvider('fake')?.runtimeKey).toBe('fake');
    expect(findCheckoutProvider('other')).toBeUndefined();
    setDistribution({ plugins: [{ apiVersion: 1, name: 'none', version: '1' }] });
    expect(checkoutProviders()).toEqual([]);
  });

  it('reuses the guarded provider and keeps schemas and plain values as they are', () => {
    const [first] = checkoutProviders();
    expect(checkoutProviders()[0]).toBe(first);
    const original = fakeProvider();
    setDistribution({ plugins: [fakePlugin(original)] });
    const [guarded] = checkoutProviders();
    expect(guarded.registrySchema).toBe(original.registrySchema);
    expect(guarded.runtimeSchema).toBe(original.runtimeSchema);
    expect(guarded.type).toBe('fake');
    expect(guarded.cli.options).toEqual(original.cli.options);
    expect(guarded.cli.fromOptions({ fakeValue: 3 })).toEqual({ type: 'fake', value: '3' });
  });

  it('requires a provider with CONFIG_ERROR, the type and a hint naming the plugin mechanism', () => {
    expect(requireCheckoutProvider('fake').type).toBe('fake');
    expect(() => requireCheckoutProvider('sparo')).toThrowError(expect.objectContaining({
      code: 'CONFIG_ERROR', exitCode: 3, message: "Checkout type 'sparo' needs a plugin that is not loaded.",
      details: { checkoutType: 'sparo' }, hint: expect.stringContaining('plugins.yaml')
    }));
  });
});

describe('plugin exceptions', () => {
  it('wrap anything that is not a core error and name the plugin, sync or async, nested or not', async () => {
    setDistribution({ plugins: [fakePlugin(fakeProvider({
      preflight: () => { throw new Error('boom'); },
      hookDirectories: async () => { throw new TypeError('later'); },
      cli: { options: [], fromOptions: () => { throw new RangeError('nested'); } }
    }))] });
    const [provider] = checkoutProviders();
    const expected = (cause: string) => expect.objectContaining({ code: 'UNEXPECTED_ERROR', exitCode: 5, details: { plugin: 'fake-plugin', cause } });
    expect(() => provider.preflight({ command: 'start', repos: ['a'] })).toThrowError(expected('boom'));
    await expect(provider.hookDirectories('/b', repo({}))).rejects.toEqual(expected('later'));
    expect(() => provider.cli.fromOptions({})).toThrowError(expected('nested'));
  });

  it('pass core errors through unchanged, sync or async', async () => {
    const failure = validationError('plugin says no', 'hint');
    setDistribution({ plugins: [fakePlugin(fakeProvider({
      preflight: () => { throw failure; },
      hookDirectories: async () => { throw failure; }
    }))] });
    const [provider] = checkoutProviders();
    try { provider.preflight({ command: 'start', repos: [] }); expect.unreachable(); } catch (error) { expect(error).toBe(failure); expect(error).toBeInstanceOf(CliError); }
    await expect(provider.hookDirectories('/b', repo({}))).rejects.toBe(failure);
  });
});

describe('the restore block of a provider', () => {
  const context = () => ({ repoName: 'a', repo: repo({}), repoPath: '/work/a' });
  const expected = (cause: string) => expect.objectContaining({ code: 'UNEXPECTED_ERROR', exitCode: 5, details: { plugin: 'fake-plugin', cause } });

  it('is kept by the guard: results pass through and the calls reach the plugin with their arguments', () => {
    const calls: unknown[][] = [];
    setDistribution({ plugins: [fakePlugin(fakeProvider({
      restore: {
        label: 'Fake kind',
        cloneStep: (entry) => `Clone ${entry.base_ref}.`,
        clone: (...args) => { calls.push(['clone', ...args]); },
        checkoutBranch: (...args) => { calls.push(['checkoutBranch', ...args]); }
      }
    }))] });
    const restore = findCheckoutProvider('fake')?.restore;
    expect(restore?.label).toBe('Fake kind');
    expect(restore?.cloneStep(repo({}))).toBe('Clone main.');
    restore?.clone(context());
    restore?.checkoutBranch(context(), 'task/a', 'abc');
    expect(calls).toEqual([['clone', context()], ['checkoutBranch', context(), 'task/a', 'abc']]);
    // A provider without the block stays without it.
    setDistribution({ plugins: [fakePlugin(fakeProvider())] });
    expect(findCheckoutProvider('fake')?.restore).toBeUndefined();
  });

  it('wraps what cloneStep, clone and checkoutBranch throw, sync or async, and passes core errors through', async () => {
    const failure = validationError('plugin says no', 'hint');
    setDistribution({ plugins: [fakePlugin(fakeProvider({
      restore: {
        cloneStep: () => { throw new Error('plan boom'); },
        clone: (async () => { throw new TypeError('clone boom'); }) as never,
        checkoutBranch: () => { throw failure; }
      }
    }))] });
    const restore = findCheckoutProvider('fake')!.restore!;
    expect(() => restore.cloneStep(repo({}))).toThrowError(expected('plan boom'));
    await expect(restore.clone(context()) as unknown as Promise<void>).rejects.toEqual(expected('clone boom'));
    try { restore.checkoutBranch(context(), 'b', 's'); expect.unreachable(); } catch (error) { expect(error).toBe(failure); }
  });

  it('is passed restore-repo by preflight, with only the repos of the provider that owns them', () => {
    const fakeCalls = vi.fn();
    const otherCalls = vi.fn();
    setDistribution({ plugins: [
      fakePlugin(fakeProvider({ preflight: fakeCalls })),
      fakePlugin(fakeProvider({ type: 'other', runtimeKey: 'other', preflight: otherCalls, cli: { options: [], fromOptions: () => ({ type: 'other' }) } }), 'other-plugin')
    ] });
    preflightCheckouts('restore-repo', {
      a: repo({ checkout: { type: 'fake' } }), b: repo({ checkout: { type: 'full' } }), c: repo({ checkout: { type: 'fake' } })
    });
    expect(fakeCalls).toHaveBeenCalledTimes(1);
    expect(fakeCalls).toHaveBeenCalledWith({ command: 'restore-repo', repos: ['a', 'c'] });
    expect(otherCalls).not.toHaveBeenCalled();
    preflightCheckouts('restore-repo', { b: repo({ checkout: { type: 'full' } }) });
    expect(fakeCalls).toHaveBeenCalledTimes(1);
  });
});

describe('manifest repo readers', () => {
  it('read checkout.type, defaulting to full for anything that is not a non-empty string', () => {
    expect(checkoutType(repo({ checkout: { type: 'fake' } }))).toBe('fake');
    expect(checkoutType(repo({ checkout: { type: 'full' } }))).toBe('full');
    for (const checkout of [undefined, null, [], 'fake', { type: 5 }, { type: '' }]) expect(checkoutType(repo({ checkout }))).toBe('full');
  });

  it('read the plan through the provider, or just the type when no plugin provides it', () => {
    expect(checkoutPlan(repo({ checkout: { type: 'full' } }))).toEqual({ type: 'full' });
    expect(checkoutPlan(repo({ checkout: { type: 'fake' }, fake: { value: 'x' } }))).toEqual({ type: 'fake', value: 'x' });
    expect(checkoutPlan(repo({ checkout: { type: 'unknown' }, unknown: { value: 'x' } }))).toEqual({ type: 'unknown' });
  });
});
