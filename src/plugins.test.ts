import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import type { ProductIdentity } from './identity.js';
import { PLUGIN_API_VERSION, type Plugin } from './plugin-api.js';
import {
  firstPluginFailure, getPluginRegistry, guardPlugin, loadBundledPlugins, loadPluginRegistry, loadPlugins, pluginsConfigPath, pluginsListResult, prescanRoot,
  setPluginRegistry, wrapPluginError
} from './plugins.js';
import { CliError, unexpectedError } from './errors.js';
import { fakeCheckoutProvider, fakeTerminalLauncher } from './testing/fakes.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RENAMED: ProductIdentity = { name: 'chora', displayName: 'Chora', packageName: 'chora', legacyNames: ['chora'] };
const temporaries: string[] = [];
const fixturePackage = path.join(repoRoot, 'node_modules', `at-test-plugin-${process.pid}`);

function temp(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'plugins-'));
  temporaries.push(directory);
  return directory;
}

function plugin(overrides: Record<string, unknown> = {}): Plugin {
  return { apiVersion: 1, name: 'p', version: '1.0.0', ...overrides } as Plugin;
}

function moduleFile(directory: string, file: string, source: string): string {
  const target = path.join(directory, file);
  fs.writeFileSync(target, source);
  return target;
}

function configure(root: string, entries: unknown[]): void {
  fs.mkdirSync(path.join(root, '.chora'), { recursive: true });
  fs.writeFileSync(pluginsConfigPath(root), YAML.stringify({ schema_version: 1, plugins: entries }));
}

async function load(root: string, bundled: Plugin[] = [], coreVersion = '4.4.3') {
  return loadPlugins({ root, bundled, coreVersion });
}

// The tests in this file load plugins explicitly; the distribution context passes none of its own.
beforeEach(() => {
  setDistribution({ plugins: [] });
});

afterEach(() => {
  resetDistribution();
  setPluginRegistry({ records: [], plugins: [] });
  vi.unstubAllEnvs();
});

afterAll(() => {
  fs.rmSync(fixturePackage, { recursive: true, force: true });
  for (const directory of temporaries.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('prescanRoot', () => {
  it('reads both spellings, the last one wins and nothing after -- counts', () => {
    expect(prescanRoot(['--root', 'a', 'status'])).toBe('a');
    expect(prescanRoot(['status', '--root=b'])).toBe('b');
    expect(prescanRoot(['--root', 'a', '--root=b'])).toBe('b');
    expect(prescanRoot(['--root=b', '--root', 'a'])).toBe('a');
    expect(prescanRoot(['status', '--', '--root', 'c'])).toBeUndefined();
    expect(prescanRoot(['status', '--root'])).toBeUndefined();
    expect(prescanRoot(['--root=', 'status'])).toBeUndefined();
    expect(prescanRoot(['status'])).toBeUndefined();
  });
});

describe('bundled plugins', () => {
  it('loads valid plugins in the order given and reports what they provide', async () => {
    const registry = await load(temp(), [plugin({ name: 'a' }), plugin({ name: 'b', coreRange: '>=4.0.0 <5', profile: { identity: RENAMED } })]);
    expect(registry.plugins.map((item) => item.name)).toEqual(['a', 'b']);
    expect(registry.records).toEqual([
      { name: 'a', version: '1.0.0', apiVersion: 1, source: 'bundled', module: null, status: 'loaded', provides: { profile: false, checkoutProviders: [], terminalLaunchers: [] }, error: null },
      { name: 'b', version: '1.0.0', apiVersion: 1, source: 'bundled', module: null, status: 'loaded', provides: { profile: true, checkoutProviders: [], terminalLaunchers: [] }, error: null }
    ]);
  });

  it('takes the bundled plugins of the distribution context and the running core version by default', async () => {
    setDistribution({ plugins: [plugin({ name: 'ctx', profile: { identity: RENAMED } })] });
    const registry = await loadPlugins({ root: temp() });
    expect(registry.records.map((item) => [item.name, item.status])).toEqual([['ctx', 'loaded']]);
    expect((await loadPluginRegistry(['--root', temp()])).plugins.map((item) => item.name)).toEqual(['ctx']);
  });

  it.each([
    ['invalid-export: not an object', null, 'invalid-export', 'bundled[0]'],
    ['invalid-export: no name', { apiVersion: 1, version: '1' }, 'invalid-export', 'bundled[0]'],
    ['invalid-export: empty version', { apiVersion: 1, name: 'x', version: '' }, 'invalid-export', 'bundled[0]'],
    ['incompatible-api', { apiVersion: 2, name: 'x', version: '1' }, 'incompatible-api', 'x'],
    ['invalid-export: coreRange type', { apiVersion: 1, name: 'x', version: '1', coreRange: 4 }, 'invalid-export', 'x'],
    ['invalid-export: coreRange syntax', { apiVersion: 1, name: 'x', version: '1', coreRange: 'not a range' }, 'invalid-export', 'x'],
    ['incompatible-core', { apiVersion: 1, name: 'x', version: '1', coreRange: '>=5' }, 'incompatible-core', 'x'],
    ['invalid-export: profile shape', { apiVersion: 1, name: 'x', version: '1', profile: 'nope' }, 'invalid-export', 'x'],
    ['invalid-export: profile identity', { apiVersion: 1, name: 'x', version: '1', profile: { identity: { name: 'x' } } }, 'invalid-export', 'x'],
    ['invalid-export: profile text', { apiVersion: 1, name: 'x', version: '1', profile: { identity: RENAMED, text: { nonCodeArtifacts: [] } } }, 'invalid-export', 'x']
  ])('fails closed on %s', async (_label, value, reason, name) => {
    const registry = await load(temp(), [value as Plugin]);
    expect(registry.plugins).toEqual([]);
    expect(registry.records).toHaveLength(1);
    expect(registry.records[0]).toMatchObject({ name, status: 'failed', source: 'bundled', module: null, version: null, apiVersion: null });
    expect(registry.records[0].error).toMatchObject({ code: 'CONFIG_ERROR', details: { plugin: name, module: null, reason } });
  });

  it('accepts a prerelease core when the range allows it', async () => {
    const registry = await load(temp(), [plugin({ coreRange: '>=4.5.0-0 <5' })], '4.5.0-beta.1');
    expect(registry.records[0].status).toBe('loaded');
  });

  it('rejects duplicate names and a second profile, keeping the first', async () => {
    const registry = await load(temp(), [
      plugin({ name: 'a', profile: { identity: RENAMED } }), plugin({ name: 'a' }), plugin({ name: 'b', profile: { identity: RENAMED } })
    ]);
    expect(registry.records.map((item) => [item.name, item.status, item.error?.details.reason])).toEqual([
      ['a', 'loaded', undefined], ['a', 'failed', 'duplicate'], ['b', 'failed', 'duplicate']
    ]);
    expect(registry.plugins).toHaveLength(1);
  });
});

describe('configured plugins', () => {
  it('treats a missing plugins.yaml as no configured plugins', async () => {
    expect((await load(temp())).records).toEqual([]);
  });

  it.each([
    ['unparseable', ': : :\n  - ['],
    ['empty', ''],
    ['wrong schema_version', 'schema_version: 2\nplugins: []\n'],
    ['unknown key', 'schema_version: 1\nextra: true\n'],
    ['unknown entry key', 'schema_version: 1\nplugins:\n  - module: x\n    bogus: 1\n']
  ])('reports an invalid plugins.yaml (%s) as one failed entry', async (_label, text) => {
    const root = temp();
    fs.mkdirSync(path.join(root, '.chora'));
    fs.writeFileSync(pluginsConfigPath(root), text);
    const registry = await load(root, [plugin({ name: 'bundled' })]);
    expect(registry.records.map((item) => [item.name, item.status])).toEqual([['bundled', 'loaded'], ['plugins.yaml', 'failed']]);
    expect(registry.records[1]).toMatchObject({
      source: 'config', module: pluginsConfigPath(root), error: { code: 'CONFIG_ERROR', details: { plugin: null, reason: 'invalid-config' } }
    });
    expect(registry.plugins).toHaveLength(1);
  });

  it('defaults to no entries when plugins is omitted, and skips disabled entries', async () => {
    const root = temp();
    fs.mkdirSync(path.join(root, '.chora'));
    fs.writeFileSync(pluginsConfigPath(root), 'schema_version: 1\n');
    expect((await load(root)).records).toEqual([]);
    configure(root, [{ module: path.join(root, 'missing.mjs'), enabled: false }]);
    expect((await load(root)).records).toEqual([]);
  });

  it('loads object and factory exports from absolute paths, bundled first, in file order', async () => {
    const root = temp();
    const objectFile = moduleFile(root, 'object.mjs', "export default { apiVersion: 1, name: 'object', version: '2.0.0' };\n");
    const factoryFile = moduleFile(root, 'factory.mjs', "export default (config) => ({ apiVersion: 1, name: 'factory-' + config.suffix, version: '3.0.0' });\n");
    const asyncFile = moduleFile(root, 'async.mjs', "export default async () => ({ apiVersion: 1, name: 'async', version: '1.1.1' });\n");
    configure(root, [{ module: factoryFile, config: { suffix: 'x' } }, { module: objectFile }, { module: asyncFile, enabled: true }]);
    const registry = await load(root, [plugin({ name: 'bundled' })]);
    expect(registry.records.map((item) => [item.name, item.source, item.module])).toEqual([
      ['bundled', 'bundled', null], ['factory-x', 'config', factoryFile], ['object', 'config', objectFile], ['async', 'config', asyncFile]
    ]);
    expect(registry.records.every((item) => item.status === 'loaded')).toBe(true);
  });

  it('resolves a package name from the core installation', async () => {
    fs.mkdirSync(fixturePackage, { recursive: true });
    fs.writeFileSync(path.join(fixturePackage, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', main: 'index.cjs' }));
    fs.writeFileSync(path.join(fixturePackage, 'index.cjs'), "module.exports = { apiVersion: 1, name: 'from-package', version: '1.2.3' };\n");
    const root = temp();
    configure(root, [{ module: path.basename(fixturePackage) }]);
    const registry = await load(root);
    expect(registry.records[0]).toMatchObject({ name: 'from-package', status: 'loaded', module: path.basename(fixturePackage) });
  });

  it('reports every failure reason for configured modules and keeps loading the rest', async () => {
    const root = temp();
    const files = {
      throws: moduleFile(root, 'throws.mjs', "throw new Error('boom');\n"),
      noDefault: moduleFile(root, 'nodefault.mjs', 'export const x = 1;\n'),
      badFactory: moduleFile(root, 'bad-factory.mjs', "export default () => { throw new Error('nope'); };\n"),
      notObject: moduleFile(root, 'not-object.mjs', 'export default 42;\n'),
      api: moduleFile(root, 'api.mjs', "export default { apiVersion: 9, name: 'api', version: '1' };\n"),
      core: moduleFile(root, 'core.mjs', "export default { apiVersion: 1, name: 'core', version: '1', coreRange: '>=99' };\n"),
      profile: moduleFile(root, 'profile.mjs', "export default { apiVersion: 1, name: 'profile', version: '1', profile: { identity: { name: 'a', displayName: 'A', packageName: 'a', legacyNames: [] } } };\n"),
      good: moduleFile(root, 'good.mjs', "export default { apiVersion: 1, name: 'dup', version: '1' };\n"),
      again: moduleFile(root, 'again.mjs', "export default { apiVersion: 1, name: 'dup', version: '2' };\n")
    };
    const missing = path.join(root, 'missing.mjs');
    configure(root, [
      ...Object.values(files).map((module) => ({ module })), { module: missing }, { module: 'at-test-no-such-package' }
    ]);
    const registry = await load(root);
    const summary = registry.records.map((item) => [path.basename(item.module as string), item.status, item.error?.details.reason ?? null]);
    expect(summary).toEqual([
      ['throws.mjs', 'failed', 'invalid-export'],
      ['nodefault.mjs', 'failed', 'invalid-export'],
      ['bad-factory.mjs', 'failed', 'invalid-export'],
      ['not-object.mjs', 'failed', 'invalid-export'],
      ['api.mjs', 'failed', 'incompatible-api'],
      ['core.mjs', 'failed', 'incompatible-core'],
      ['profile.mjs', 'failed', 'profile-not-bundled'],
      ['good.mjs', 'loaded', null],
      ['again.mjs', 'failed', 'duplicate'],
      ['missing.mjs', 'failed', 'not-found'],
      ['at-test-no-such-package', 'failed', 'not-found']
    ]);
    expect(registry.records[0].error?.message).toContain('boom');
    expect(registry.records[2].error?.message).toContain('nope');
    expect(registry.records[10].error?.details).toEqual({ plugin: 'at-test-no-such-package', module: 'at-test-no-such-package', reason: 'not-found' });
  });

  it('does not let a configured plugin reuse a bundled name', async () => {
    const root = temp();
    configure(root, [{ module: moduleFile(root, 'same.mjs', "export default { apiVersion: 1, name: 'p', version: '9' };\n") }]);
    const registry = await load(root, [plugin()]);
    expect(registry.records.map((item) => [item.source, item.status, item.error?.details.reason])).toEqual([
      ['bundled', 'loaded', undefined], ['config', 'failed', 'duplicate']
    ]);
  });
});

describe('loading for an invocation', () => {
  it('resolves the root from --root, then --root=, then the root environment variable', async () => {
    const byFlag = temp();
    const byEnv = temp();
    const objectFile = (root: string, name: string) => moduleFile(root, `${name}.mjs`, `export default { apiVersion: 1, name: '${name}', version: '1' };\n`);
    configure(byFlag, [{ module: objectFile(byFlag, 'flag') }]);
    configure(byEnv, [{ module: objectFile(byEnv, 'env') }]);
    vi.stubEnv('CHORA_ROOT', byEnv);
    expect((await loadPluginRegistry(['--root', byFlag, 'x'])).plugins.map((item) => item.name)).toEqual(['flag']);
    expect((await loadPluginRegistry([`--root=${byFlag}`])).plugins.map((item) => item.name)).toEqual(['flag']);
    expect((await loadPluginRegistry(['status'])).plugins.map((item) => item.name)).toEqual(['env']);
  });

  it('keeps the registry of the invocation', () => {
    expect(getPluginRegistry()).toEqual({ records: [], plugins: [] });
    const next = { records: [], plugins: [plugin()] };
    setPluginRegistry(next);
    expect(getPluginRegistry()).toBe(next);
  });
});

describe('errors and the list result', () => {
  it('turns the first failed plugin into a CONFIG_ERROR with its details', async () => {
    expect(firstPluginFailure({ records: [], plugins: [] })).toBeNull();
    const registry = await load(temp(), [plugin({ name: 'ok' }), { apiVersion: 3, name: 'bad', version: '1' } as unknown as Plugin]);
    const error = firstPluginFailure(registry) as CliError;
    expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, details: { plugin: 'bad', module: null, reason: 'incompatible-api' } });
  });

  it('keeps core errors and wraps anything else as UNEXPECTED_ERROR with the plugin and cause', () => {
    const own = unexpectedError('own', { a: 1 });
    expect(wrapPluginError('p', own)).toBe(own);
    expect(wrapPluginError('p', new Error('kaput'))).toMatchObject({ code: 'UNEXPECTED_ERROR', exitCode: 5, details: { plugin: 'p', cause: 'kaput' } });
    expect(wrapPluginError('p', 'text')).toMatchObject({ code: 'UNEXPECTED_ERROR', details: { plugin: 'p', cause: 'text' } });
  });

  it('guards class-instance providers: prototype methods keep their receiver and their errors are wrapped', async () => {
    class Base {
      secret = 'base';
      inherited(): string { return this.secret; }
      get accessor(): string { return 'getter'; }
    }
    class Provider extends Base {
      constructor(readonly state: { calls: number }) { super(); }
      method(value: number): number { this.state.calls += 1; return value * 2; }
      overridden(): string { return 'child'; }
      fail(): never { throw new Error('boom'); }
      async rejects(): Promise<never> { throw new Error('later'); }
    }
    const state = { calls: 0 };
    const guarded = guardPlugin('acme', new Provider(state));
    expect(guarded.method(21)).toBe(42);
    expect(state.calls).toBe(1);
    expect(guarded.inherited()).toBe('base');
    expect(guarded.overridden()).toBe('child');
    expect(Object.keys(guarded)).not.toContain('constructor');
    // A getter on the prototype chain is read once, when the guard is made.
    expect(guarded.accessor).toBe('getter');
    expect(() => guarded.fail()).toThrow(expect.objectContaining({ code: 'UNEXPECTED_ERROR', details: { plugin: 'acme', cause: 'boom' } }));
    await expect(guarded.rejects()).rejects.toMatchObject({ code: 'UNEXPECTED_ERROR', details: { plugin: 'acme', cause: 'later' } });
    // Objects without a prototype are guarded by their own members only.
    expect((guardPlugin('acme', Object.assign(Object.create(null) as { f(): number }, { f: () => 7 }))).f()).toBe(7);
    // An own function wins over a prototype method of the same name.
    const own = Object.assign(new Provider(state), { method: () => 'own' });
    expect((guardPlugin('acme', own) as unknown as { method(): string }).method()).toBe('own');
  });

  it('describes the core, the distribution and the plugins', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { name: string; version: string };
    expect(pluginsListResult()).toEqual({
      apiVersion: PLUGIN_API_VERSION,
      core: { name: pkg.name, version: pkg.version },
      distribution: { name: '@reunion-labs/chora', version: pkg.version },
      plugins: []
    });
    setDistribution({ identity: RENAMED, version: '9.9.9' });
    expect(pluginsListResult().distribution).toEqual({ name: 'chora', version: '9.9.9' });
  });
});

// A full provider whose flag is its own, so providers of several types can load together.
function provider(type: string, extra: Record<string, unknown> = {}) {
  return fakeCheckoutProvider({
    type, runtimeKey: type,
    cli: { options: [{ flags: `--${type}-sel <value>`, description: type }], fromOptions: () => ({ type }) },
    ...extra
  });
}

// A provider as a plain module: every member present, none of them doing anything.
const PROVIDER_SOURCE = `const schema = { parse() {}, safeParse() {} }; const noop = () => undefined;
const base = { type: 'b', runtimeKey: 'b', usesMirror: false, agentsRule: '', registrySchema: schema, runtimeSchema: schema, cli: { options: [], fromOptions: noop },
  normalize: noop, merge: noop, equals: noop, buildRuntime: noop, readPlan: noop, resolveSource: noop, checkSource: noop, preflight: noop, provision: noop, isHealthy: noop, doctorChecks: noop, contextLines: noop, hookDirectories: noop };`;

describe('checkout providers of a plugin', () => {
  it('are listed by type in provides, in provider order', async () => {
    const registry = await load(temp(), [plugin({ name: 'a', checkoutProviders: [provider('x'), provider('y')] }), plugin({ name: 'b' })]);
    expect(registry.records.map((item) => item.provides.checkoutProviders)).toEqual([['x', 'y'], []]);
  });

  it.each([
    ['not a list', { checkoutProviders: 'x' }],
    ['an entry that is not an object', { checkoutProviders: ['x'] }],
    ['an entry without a type', { checkoutProviders: [{ ...provider('x'), type: undefined }] }],
    ['an entry with an empty type', { checkoutProviders: [provider('')] }],
    ['an entry without a runtimeKey', { checkoutProviders: [{ ...provider('x'), runtimeKey: undefined }] }],
    ['an entry with an empty runtimeKey', { checkoutProviders: [{ ...provider('x'), runtimeKey: '' }] }]
  ])('fail the plugin as invalid-export when the list is malformed (%s)', async (_label, extra) => {
    const registry = await load(temp(), [plugin({ name: 'x', ...extra })]);
    expect(registry.plugins).toEqual([]);
    expect(registry.records[0]).toMatchObject({ name: 'x', status: 'failed', error: { details: { plugin: 'x', reason: 'invalid-export' } } });
  });

  it('cannot provide the built-in full type, and a clash fails the later plugin as a whole', async () => {
    const registry = await load(temp(), [
      plugin({ name: 'a', checkoutProviders: [provider('x')] }),
      plugin({ name: 'full', checkoutProviders: [provider('full')] }),
      plugin({ name: 'b', checkoutProviders: [provider('y'), provider('x')] }),
      plugin({ name: 'c', checkoutProviders: [provider('y')] })
    ]);
    expect(registry.records.map((item) => [item.name, item.status, item.error?.details.reason])).toEqual([
      ['a', 'loaded', undefined], ['full', 'failed', 'duplicate'], ['b', 'failed', 'duplicate'], ['c', 'loaded', undefined]
    ]);
    expect(registry.records[1].error?.message).toContain('built in');
    expect(registry.records[2].error?.message).toBe('Checkout type x is already provided by plugin a.');
  });

  it('cannot be repeated inside one plugin either', async () => {
    const registry = await load(temp(), [plugin({ name: 'a', checkoutProviders: [provider('x'), provider('x')] })]);
    expect(registry.records[0]).toMatchObject({ status: 'failed', error: { message: 'Checkout type x is already provided by plugin a.', details: { reason: 'duplicate' } } });
  });

  it('clash with a bundled plugin when a configured one provides the same type', async () => {
    const root = temp();
    configure(root, [{ module: moduleFile(root, 'dup.mjs', `${PROVIDER_SOURCE}\nexport default { apiVersion: 1, name: 'dup', version: '1', checkoutProviders: [{ ...base, type: 'x', runtimeKey: 'x' }] };\n`) }]);
    const registry = await load(root, [plugin({ name: 'a', checkoutProviders: [provider('x')] })]);
    expect(registry.records.map((item) => [item.name, item.status, item.error?.details.reason])).toEqual([['a', 'loaded', undefined], ['dup', 'failed', 'duplicate']]);
  });
});

function launcherEntry(id: string, resultKey = id) {
  return fakeTerminalLauncher(id, { resultKey });
}

describe('the restore block of a checkout provider', () => {
  const restoreBlock = (): Record<string, unknown> => ({ cloneStep: () => 'Clone it.', clone: () => undefined, checkoutBranch: () => undefined });
  const invalid = (reason: string) => `Plugin p has an invalid checkoutProviders (entry 0): ${reason}.`;

  it('is optional, and a provider that has a valid one loads next to one that has none', async () => {
    const registry = await load(temp(), [plugin({
      name: 'p', checkoutProviders: [provider('with'), provider('without', { restore: undefined }), provider('custom', { restore: restoreBlock() })]
    })]);
    expect(registry.records[0]).toMatchObject({ name: 'p', status: 'loaded', error: null, provides: { checkoutProviders: ['with', 'without', 'custom'] } });
    const [withRestore, withoutRestore, custom] = registry.plugins[0].checkoutProviders!;
    expect(typeof withRestore.restore?.clone).toBe('function');
    expect(withoutRestore.restore).toBeUndefined();
    expect(custom.restore?.cloneStep({} as never)).toBe('Clone it.');
    expect(pluginsListResult(registry).plugins[0]).toMatchObject({ name: 'p', status: 'loaded', provides: { checkoutProviders: ['with', 'without', 'custom'] } });
  });

  it.each([
    ['a string', 'text'], ['a number', 42], ['true', true], ['null', null], ['an array', []], ['a function', () => undefined]
  ])('fails the plugin as invalid-export when restore is %s', async (_label, value) => {
    const registry = await load(temp(), [plugin({ name: 'p', checkoutProviders: [provider('x', { restore: value })] })]);
    expect(registry.plugins).toEqual([]);
    expect(registry.records[0]).toMatchObject({ status: 'failed', error: { details: { plugin: 'p', reason: 'invalid-export' } } });
    expect(registry.records[0].error?.message).toBe(invalid('restore must be an object'));
  });

  it.each(['cloneStep', 'clone', 'checkoutBranch'].flatMap((key) => [[key, 'missing', undefined], [key, 'not a function', 'text'], [key, 'null', null]]))(
    'fails the plugin as invalid-export when restore.%s is %s',
    async (key, _label, value) => {
      const registry = await load(temp(), [plugin({ name: 'p', checkoutProviders: [provider('x', { restore: { ...restoreBlock(), [key as string]: value } })] })]);
      expect(registry.plugins).toEqual([]);
      expect(registry.records[0]).toMatchObject({ status: 'failed', error: { details: { plugin: 'p', reason: 'invalid-export' } } });
      expect(registry.records[0].error?.message).toBe(invalid(`restore.${key} must be a function`));
    }
  );

  it('needs usesMirror to be false, because it describes how to recreate a standalone clone', async () => {
    const registry = await load(temp(), [plugin({ name: 'p', checkoutProviders: [provider('x', { usesMirror: true })] })]);
    expect(registry.plugins).toEqual([]);
    expect(registry.records[0]).toMatchObject({ status: 'failed', error: { details: { plugin: 'p', reason: 'invalid-export' } } });
    expect(registry.records[0].error?.message).toBe(invalid('restore needs usesMirror to be false (it describes how to recreate a standalone clone)'));
    // A provider of mirror worktrees stays valid without it.
    const mirror = await load(temp(), [plugin({ name: 'p', checkoutProviders: [provider('x', { usesMirror: true, restore: undefined })] })]);
    expect(mirror.records[0]).toMatchObject({ status: 'loaded', error: null });
  });

  it('keeps an optional label, which names the checkout in messages, and leaves it out of the snapshot when the plugin gave none', async () => {
    const registry = await load(temp(), [plugin({
      name: 'p', checkoutProviders: [provider('plain', { restore: restoreBlock() }), provider('named', { restore: { ...restoreBlock(), label: 'Named' } })]
    })]);
    expect(registry.records[0]).toMatchObject({ status: 'loaded', error: null });
    const [plain, named] = registry.plugins[0].checkoutProviders!;
    expect(named.restore?.label).toBe('Named');
    expect(plain.restore?.label).toBeUndefined();
    expect(Object.keys(plain.restore!)).not.toContain('label');
    // The fake provider gives itself the label Fake.
    expect(fakeCheckoutProvider().restore?.label).toBe('Fake');
  });

  it.each([
    ['empty', ''], ['a number', 42], ['null', null], ['true', true], ['an array', ['Alpha']], ['an object', { name: 'Alpha' }]
  ])('fails the plugin as invalid-export when restore.label is %s', async (_label, value) => {
    const registry = await load(temp(), [plugin({ name: 'p', checkoutProviders: [provider('x', { restore: { ...restoreBlock(), label: value } })] })]);
    expect(registry.plugins).toEqual([]);
    expect(registry.records[0]).toMatchObject({ status: 'failed', error: { details: { plugin: 'p', reason: 'invalid-export' } } });
    expect(registry.records[0].error?.message).toBe(invalid('restore.label must be a non-empty string'));
  });

  it('reports a missing function before a bad label, and a bad label before usesMirror', async () => {
    const both = await load(temp(), [plugin({ name: 'p', checkoutProviders: [provider('x', { restore: { ...restoreBlock(), clone: undefined, label: '' } })] })]);
    expect(both.records[0].error?.message).toBe(invalid('restore.clone must be a function'));
    const mirror = await load(temp(), [plugin({ name: 'p', checkoutProviders: [provider('x', { usesMirror: true, restore: { ...restoreBlock(), label: '' } })] })]);
    expect(mirror.records[0].error?.message).toBe(invalid('restore.label must be a non-empty string'));
  });

  it('reports a restore that is incomplete before it reports usesMirror', async () => {
    const registry = await load(temp(), [plugin({ name: 'p', checkoutProviders: [provider('x', { usesMirror: true, restore: { ...restoreBlock(), clone: undefined } })] })]);
    expect(registry.records[0].error?.message).toBe(invalid('restore.clone must be a function'));
  });

  it('loads from a module a plugins.yaml names, and fails there the same way', async () => {
    const root = temp();
    const source = (extra: string, mirror = 'false') => `${PROVIDER_SOURCE}
const restore = { cloneStep: () => 'Clone.', clone: () => undefined, checkoutBranch: () => undefined };
export default { apiVersion: 1, name: 'mod', version: '1', checkoutProviders: [{ ...base, usesMirror: ${mirror}, type: 'x', runtimeKey: 'x', restore${extra} }] };
`;
    configure(root, [{ module: moduleFile(root, 'ok.mjs', source('')) }]);
    expect((await load(root)).records[0]).toMatchObject({ name: 'mod', status: 'loaded' });
    configure(root, [{ module: moduleFile(root, 'bad.mjs', source(': { ...restore, clone: 3 }')) }]);
    expect((await load(root)).records[0].error?.message).toBe('Plugin mod has an invalid checkoutProviders (entry 0): restore.clone must be a function.');
    configure(root, [{ module: moduleFile(root, 'label.mjs', source(': { ...restore, label: 7 }')) }]);
    expect((await load(root)).records[0].error?.message).toBe('Plugin mod has an invalid checkoutProviders (entry 0): restore.label must be a non-empty string.');
    configure(root, [{ module: moduleFile(root, 'named.mjs', source(': { ...restore, label: \'Mod\' }')) }]);
    expect((await load(root)).plugins[0].checkoutProviders![0].restore?.label).toBe('Mod');
    configure(root, [{ module: moduleFile(root, 'mirror.mjs', source('', 'true')) }]);
    expect((await load(root)).records[0].error?.details.reason).toBe('invalid-export');
  });
});

describe('terminal launchers of a plugin', () => {
  it('are listed by id in provides, in launcher order', async () => {
    const registry = await load(temp(), [plugin({ name: 'a', terminalLaunchers: [launcherEntry('x'), launcherEntry('y')] }), plugin({ name: 'b' })]);
    expect(registry.records.map((item) => item.provides.terminalLaunchers)).toEqual([['x', 'y'], []]);
  });

  it.each([
    ['not a list', { terminalLaunchers: 'x' }],
    ['an entry that is not an object', { terminalLaunchers: ['x'] }],
    ['an entry without an id', { terminalLaunchers: [{ ...launcherEntry('x'), id: undefined }] }],
    ['an entry with an empty id', { terminalLaunchers: [launcherEntry('', 'x')] }],
    ['an entry without a resultKey', { terminalLaunchers: [{ ...launcherEntry('x'), resultKey: undefined }] }],
    ['an entry with an empty resultKey', { terminalLaunchers: [launcherEntry('x', '')] }]
  ])('fail the plugin as invalid-export when the list is malformed (%s)', async (_label, extra) => {
    const registry = await load(temp(), [plugin({ name: 'x', ...extra })]);
    expect(registry.plugins).toEqual([]);
    expect(registry.records[0]).toMatchObject({ name: 'x', status: 'failed', error: { details: { plugin: 'x', reason: 'invalid-export' } } });
  });

  it('cannot take the id of a built-in terminal or launcher, and a clash fails the later plugin as a whole', async () => {
    const registry = await load(temp(), [
      plugin({ name: 'a', terminalLaunchers: [launcherEntry('x')] }),
      plugin({ name: 'cmux', terminalLaunchers: [launcherEntry('cmux', 'other')] }),
      plugin({ name: 'xterm', terminalLaunchers: [launcherEntry('y'), launcherEntry('xterm')] }),
      plugin({ name: 'b', terminalLaunchers: [launcherEntry('y'), launcherEntry('x', 'z')] }),
      plugin({ name: 'c', terminalLaunchers: [launcherEntry('y')] })
    ]);
    expect(registry.records.map((item) => [item.name, item.status, item.error?.details.reason])).toEqual([
      ['a', 'loaded', undefined], ['cmux', 'failed', 'duplicate'], ['xterm', 'failed', 'duplicate'], ['b', 'failed', 'duplicate'], ['c', 'loaded', undefined]
    ]);
    expect(registry.records[1].error?.message).toBe('Plugin cmux provides terminal id cmux, which is built in.');
    expect(registry.records[2].error?.message).toBe('Plugin xterm provides terminal id xterm, which is built in.');
    expect(registry.records[3].error?.message).toBe('Terminal id x is already provided by plugin a.');
  });

  it('cannot repeat an id inside one plugin or across plugins, nor reuse a result key', async () => {
    const registry = await load(temp(), [
      plugin({ name: 'a', terminalLaunchers: [launcherEntry('x'), launcherEntry('x', 'x2')] }),
      plugin({ name: 'b', terminalLaunchers: [launcherEntry('p', 'k')] }),
      plugin({ name: 'c', terminalLaunchers: [launcherEntry('q', 'k')] }),
      plugin({ name: 'd', terminalLaunchers: [launcherEntry('r', 'cmux')] }),
      plugin({ name: 'e', terminalLaunchers: [launcherEntry('s', 'taskRoot')] }),
      plugin({ name: 'f', terminalLaunchers: [launcherEntry('t', 'same'), launcherEntry('u', 'same')] })
    ]);
    expect(registry.records.map((item) => item.error?.message)).toEqual([
      'Terminal id x is already provided by plugin a.',
      undefined,
      'Terminal result key k is already provided by plugin b.',
      'Plugin d provides terminal result key cmux, which is built in.',
      'Plugin e provides terminal result key taskRoot, which is built in.',
      'Terminal result key same is already provided by plugin f.'
    ]);
  });
});

describe('the registry without runCli', () => {
  it('holds the bundled plugins of the distribution context, loaded once per context', () => {
    const bundled = [plugin({ name: 'ctx' })];
    setDistribution({ plugins: bundled });
    const registry = getPluginRegistry();
    expect(registry.records.map((item) => [item.name, item.source, item.status])).toEqual([['ctx', 'bundled', 'loaded']]);
    expect(getPluginRegistry()).toBe(registry);
    setDistribution({ plugins: [plugin({ name: 'other' })] });
    expect(getPluginRegistry().plugins.map((item) => item.name)).toEqual(['other']);
  });

  it('defaults to no plugins at all: the core bundles none', () => {
    setDistribution({});
    expect(getPluginRegistry().plugins).toEqual([]);
    expect(getPluginRegistry().records).toEqual([]);
    resetDistribution();
    expect(getPluginRegistry().plugins).toEqual([]);
  });

  it('prefers what runCli loaded, until the distribution context changes', () => {
    setDistribution({ plugins: [plugin({ name: 'ctx' })] });
    const loaded = { records: [], plugins: [plugin({ name: 'loaded' })] };
    setPluginRegistry(loaded);
    expect(getPluginRegistry()).toBe(loaded);
    setDistribution({ plugins: [plugin({ name: 'ctx' })] });
    expect(getPluginRegistry()).not.toBe(loaded);
    expect(getPluginRegistry().plugins.map((item) => item.name)).toEqual(['ctx']);
  });

  it('loads bundled plugins alone without reading anything from disk', () => {
    expect(loadBundledPlugins([plugin({ name: 'a' })], '4.4.3').records[0]).toMatchObject({ name: 'a', status: 'loaded' });
    expect(loadBundledPlugins([plugin({ name: 'a', coreRange: '>=5' })], '4.4.3').records[0]).toMatchObject({ status: 'failed', error: { details: { reason: 'incompatible-core' } } });
    expect(loadBundledPlugins([plugin()]).records[0].status).toBe('loaded');
  });
});
