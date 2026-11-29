import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cmuxLauncher } from './cmux.js';
import { resetDistribution, setDistribution } from './distribution.js';
import { CliError, validationError } from './errors.js';
import type { Plugin, TerminalLauncher } from './plugin-api.js';
import { findTerminalLauncher, terminalLaunchers } from './terminal-launchers.js';
import { availableTerminalNames } from './terminals.js';
import { fakePlugin, fakeTerminalLauncher } from './testing/index.js';

const launcher = fakeTerminalLauncher;
const pluginWith = (name: string, ...launchers: TerminalLauncher[]): Plugin => fakePlugin(name, { terminalLaunchers: launchers });

const context = { env: { platform: 'linux' as const, homedir: '/h', env: {} }, probe: { platform: 'linux' as const, pathEnv: '', pathext: '', isExecutableFile: () => false, appBundleExists: () => false }, taskRoot: '/t', cwd: '/t', command: null, dryRun: true };

beforeEach(() => setDistribution({ plugins: [] }));
afterEach(() => resetDistribution());

describe('the terminal launcher registry', () => {
  it('holds only the built-in cmux launcher when no plugin provides one', () => {
    expect(terminalLaunchers()).toEqual([cmuxLauncher]);
    expect(findTerminalLauncher('cmux')).toBe(cmuxLauncher);
    expect(findTerminalLauncher('orca')).toBeUndefined();
  });

  it('has a fixture launcher that is available everywhere, keeps the requested mode and plans nothing', async () => {
    const fixture = fakeTerminalLauncher('fixture');
    expect(fixture).toMatchObject({ id: 'fixture', resultKey: 'fixture' });
    expect(fixture.available('freebsd')).toBe(true);
    expect(fixture.resolveMode('window')).toEqual({ requestedMode: 'window', actualMode: 'window', fallbackReason: null });
    await expect(fixture.launch(context)).resolves.toMatchObject({ terminal: { executable: 'fixture', executablePath: '/bin/fixture' }, launched: false, pid: null, section: {} });
  });

  it('ignores a loaded plugin that provides no launcher', () => {
    setDistribution({ plugins: [{ apiVersion: 1, name: 'checkout-only', version: '1.0.0', checkoutProviders: [] }, pluginWith('a', launcher('a1'))] });
    expect(terminalLaunchers().map((item) => item.id)).toEqual(['a1', 'cmux']);
  });

  it('registers the built-in launcher first, then plugins in load order, then orders stably by resultOrder', () => {
    setDistribution({ plugins: [pluginWith('a', launcher('a1'), launcher('a2', { resultOrder: 5 })), pluginWith('b', launcher('b1', { resultOrder: -1 }))] });
    expect(terminalLaunchers().map((item) => item.id)).toEqual(['b1', 'a1', 'cmux', 'a2']);
  });

  it('returns the same guarded launcher on every call and passes data members through', () => {
    setDistribution({ plugins: [pluginWith('a', launcher('a1'))] });
    const first = findTerminalLauncher('a1');
    expect(findTerminalLauncher('a1')).toBe(first);
    expect(first).toMatchObject({ id: 'a1', resultKey: 'a1' });
  });

  it('wraps an exception that is not a core error with the plugin name, and keeps core errors', async () => {
    setDistribution({
      plugins: [pluginWith('a', launcher('boom', { launch: async () => { throw new Error('exploded'); } }), launcher('sync', { resolveMode: () => { throw new Error('bad mode'); } }), launcher('core', { launch: async () => { throw validationError('nope', 'fix it'); } }))]
    });
    await expect(findTerminalLauncher('boom')!.launch(context)).rejects.toMatchObject({ code: 'UNEXPECTED_ERROR', message: 'Plugin a failed: exploded', details: { plugin: 'a', cause: 'exploded' } });
    expect(() => findTerminalLauncher('sync')!.resolveMode('tab')).toThrow('Plugin a failed: bad mode');
    const failure: unknown = await findTerminalLauncher('core')!.launch(context).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CliError);
    expect(failure).toMatchObject({ code: 'VALIDATION_ERROR', message: 'nope' });
  });

  it('feeds the available terminal list, honouring each launcher availability', () => {
    setDistribution({ plugins: [pluginWith('a', launcher('everywhere'), launcher('mac-only', { available: (platform) => platform === 'darwin' }))] });
    expect(availableTerminalNames({ platform: 'linux', customTerminals: {} })).toContain('everywhere');
    expect(availableTerminalNames({ platform: 'linux', customTerminals: {} })).not.toContain('mac-only');
    expect(availableTerminalNames({ platform: 'darwin', customTerminals: {} })).toEqual(['cmux', 'everywhere', 'iterm2', 'mac-only', 'terminal-app']);
    expect(availableTerminalNames({ platform: 'freebsd', customTerminals: {} })).toEqual(['cmux', 'everywhere']);
  });
});
