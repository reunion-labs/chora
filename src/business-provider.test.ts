// The business registry with a checkout provider loaded: the same behaviour a real provider
// gets, driven by the fake provider of `@reunion-labs/chora/testing`.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addBusinessRepo, checkoutFromCli, expandBusinessSelection, listBusinesses, makeTestRoot, readBusinessRegistry, removeTemporaries,
  resetTestDistribution, runCli, showBusiness, useFakeCheckoutProvider, writeRegistry
} from './testing/index.js';

let root: string;

beforeEach(async () => {
  useFakeCheckoutProvider();
  ({ root } = await makeTestRoot());
  const repo = (name: string) => ({ git_url: `git@example.test/${name}.git`, source_preference: 'git-url-first' as const, base_ref: 'main', read_only: false });
  await writeRegistry(root, { repos: { gateway_app: repo('gateway_app'), service_api: repo('service_api'), extra_repo: repo('extra_repo') } });
});

afterEach(async () => {
  resetTestDistribution();
  await removeTemporaries();
});

describe('business registry with a checkout provider', () => {
  it('stores multi-repo businesses, normalizes selections and merges them in an expansion', async () => {
    await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: ['pkg-a', 'pkg-a', 'pkg-z'] });
    await addBusinessRepo(root, 'webapp', 'service_api', { type: 'full' });
    await addBusinessRepo(root, 'growth', 'gateway_app', { type: 'fake', selectors: ['pkg-b', 'pkg-a'] });

    await expect(listBusinesses(root)).resolves.toEqual([
      { business: 'growth', repos: ['gateway_app'] },
      { business: 'webapp', repos: ['gateway_app', 'service_api'] }
    ]);
    await expect(showBusiness(root, 'webapp')).resolves.toMatchObject({
      business: 'webapp',
      repos: { gateway_app: { checkout: { type: 'fake', selectors: ['pkg-a', 'pkg-z'] } }, service_api: { checkout: { type: 'full' } } }
    });
    await expect(expandBusinessSelection(root, ['webapp/gateway_app', 'growth/gateway_app', 'webapp/gateway_app'], [], ['extra_repo', 'extra_repo'])).resolves.toEqual({
      businesses: ['webapp', 'growth'],
      businessRepoSelections: ['webapp/gateway_app', 'growth/gateway_app'],
      selections: [
        { repo: 'gateway_app', businesses: ['webapp', 'growth'], checkout: { type: 'fake', selectors: ['pkg-a', 'pkg-z', 'pkg-b'] } },
        { repo: 'extra_repo', businesses: [], checkout: { type: 'full' } }
      ]
    });
  });

  it('expands every repo of a business only through explicit business-all input, merged with explicit selections', async () => {
    await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: ['pkg-a'] });
    await addBusinessRepo(root, 'webapp', 'service_api', { type: 'full' });
    await addBusinessRepo(root, 'growth', 'gateway_app', { type: 'fake', selectors: ['pkg-b'] });

    await expect(expandBusinessSelection(root, [], ['webapp', 'webapp'], [])).resolves.toEqual({
      businesses: ['webapp'],
      businessRepoSelections: ['webapp/gateway_app', 'webapp/service_api'],
      selections: [
        { repo: 'gateway_app', businesses: ['webapp'], checkout: { type: 'fake', selectors: ['pkg-a'] } },
        { repo: 'service_api', businesses: ['webapp'], checkout: { type: 'full' } }
      ]
    });
    await expect(expandBusinessSelection(root, ['growth/gateway_app'], ['webapp'], [])).resolves.toMatchObject({
      businesses: ['webapp', 'growth'],
      selections: [{ repo: 'gateway_app', businesses: ['webapp', 'growth'], checkout: { type: 'fake', selectors: ['pkg-a', 'pkg-b'] } }, { repo: 'service_api' }]
    });
  });

  it('upserts one business repo checkout', async () => {
    await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: ['pkg-a'] });
    await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'full' });
    await expect(readBusinessRegistry(root)).resolves.toEqual({ businesses: { webapp: { repos: { gateway_app: { checkout: { type: 'full' } } } } } });
  });

  it('rejects an empty selection, an unknown type, unknown names and unsafe names', async () => {
    expect(() => checkoutFromCli({ checkout: 'fake' })).toThrow('Fake checkout requires at least one selector.');
    expect(checkoutFromCli({ checkout: 'fake', fakeSelector: ['a'] })).toEqual({ type: 'fake', selectors: ['a'] });
    expect(() => checkoutFromCli({ checkout: 'partial' })).toThrowError(expect.objectContaining({ message: 'Invalid --checkout value.', hint: 'Use --checkout full or --checkout fake.' }));
    await expect(addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: [] })).rejects.toMatchObject({
      code: 'CONFIG_ERROR', message: 'Business registry schema validation failed.'
    });
    await expect(addBusinessRepo(root, 'webapp', 'missing_repo', { type: 'full' })).rejects.toMatchObject({ code: 'CONFIG_ERROR', details: { repo: 'missing_repo' } });
    await expect(expandBusinessSelection(root, ['missing_business/gateway_app'], [], [])).rejects.toMatchObject({ code: 'CONFIG_ERROR', details: { business: 'missing_business' } });
    await expect(expandBusinessSelection(root, [], ['missing_business'], [])).rejects.toMatchObject({ code: 'CONFIG_ERROR', details: { business: 'missing_business' } });
    await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'full' });
    await expect(expandBusinessSelection(root, ['webapp/service_api'], [], [])).rejects.toMatchObject({ code: 'CONFIG_ERROR', details: { business: 'webapp', repo: 'service_api' } });
    await expect(expandBusinessSelection(root, ['webapp/gateway_app/extra'], [], [])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Invalid --business-repo value.', details: { businessRepo: 'webapp/gateway_app/extra' }
    });
    await expect(showBusiness(root, 'missing_business')).rejects.toMatchObject({ code: 'CONFIG_ERROR', details: { business: 'missing_business' } });
    await expect(addBusinessRepo(root, '../bad', 'gateway_app', { type: 'full' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', details: { business: '../bad' } });
    await expect(addBusinessRepo(root, 'webapp', '../bad', { type: 'full' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', details: { repo: '../bad' } });
  });

  it('rejects full and provider checkout conflicts during expansion', async () => {
    await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: ['pkg-a'] });
    await addBusinessRepo(root, 'ops', 'gateway_app', { type: 'full' });
    await expect(expandBusinessSelection(root, ['webapp/gateway_app', 'ops/gateway_app'], [], [])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Repo checkout type conflict.', details: { repo: 'gateway_app' }
    });
    await expect(expandBusinessSelection(root, ['webapp/gateway_app'], [], ['gateway_app'])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Repo checkout type conflict.', details: { repo: 'gateway_app' }
    });
  });

  it('adds, lists and shows a business through the CLI with the provider flags', async () => {
    const add = await runCli(['--json', 'business', 'add', 'webapp', '--repo', 'gateway_app', '--checkout', 'fake', '--fake-selector', 'pkg-a', '--fake-selector', 'pkg-b'], { root });
    expect(add.exitCode, add.stderr).toBe(0);
    expect(JSON.parse(add.stdout).data).toMatchObject({ business: 'webapp', repo: 'gateway_app', checkout: { type: 'fake', selectors: ['pkg-a', 'pkg-b'] } });
    const list = await runCli(['--json', 'business', 'ls'], { root });
    expect(JSON.parse(list.stdout).data).toEqual([{ business: 'webapp', repos: ['gateway_app'] }]);
    const show = await runCli(['--json', 'business', 'show', 'webapp'], { root });
    expect(JSON.parse(show.stdout).data).toMatchObject({ business: 'webapp', repos: { gateway_app: { checkout: { type: 'fake', selectors: ['pkg-a', 'pkg-b'] } } } });
    const unknown = await runCli(['--json', 'business', 'add', 'webapp', '--repo', 'gateway_app', '--checkout', 'partial'], { root });
    expect(unknown.exitCode).toBe(1);
  });
});
