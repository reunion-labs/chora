import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isolateSessionEnvironment, isolateTemporaryDirectory, isolateUserConfig } from './index.js';
import { userConfigDir } from '../user-config.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('isolateTemporaryDirectory', () => {
  it('resolves a TMPDIR behind a symlink to its real path and puts the variable back', () => {
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chora-realtmp-')));
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    try {
      vi.stubEnv('TMPDIR', link);
      expect(os.tmpdir()).toBe(link);
      const restore = isolateTemporaryDirectory();
      expect(process.env.TMPDIR).toBe(real);
      expect(os.tmpdir()).toBe(real);
      restore();
      expect(process.env.TMPDIR).toBe(link);
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(real, { recursive: true, force: true });
    }
  });

  it('sets the resolved default when TMPDIR is not set, and unsets it again', () => {
    vi.stubEnv('TMPDIR', undefined);
    delete process.env.TMPDIR;
    const restore = isolateTemporaryDirectory();
    expect(process.env.TMPDIR).toBe(fs.realpathSync(os.tmpdir()));
    restore();
    expect('TMPDIR' in process.env).toBe(false);
  });
});

describe('isolateUserConfig', () => {
  it('points the user config directory at one empty temporary directory, lets variables a test sets win, and restores everything', () => {
    vi.stubEnv('XDG_CONFIG_HOME', '/real/xdg');
    delete process.env.APPDATA;
    delete process.env.CHORA_CONFIG_HOME;
    const restore = isolateUserConfig();
    const directory = userConfigDir();
    expect([process.env.XDG_CONFIG_HOME, process.env.APPDATA]).toEqual([directory, directory]);
    expect(Reflect.get(process.env, 'CHORA_CONFIG_HOME')).toBe(directory);
    expect(fs.readdirSync(directory)).toEqual([]);
    // A test that sets the variable itself is not overridden by the isolation.
    vi.stubEnv('CHORA_CONFIG_HOME', '/own/primary');
    expect(userConfigDir()).toBe('/own/primary');
    vi.unstubAllEnvs();
    restore();
    expect(process.env.XDG_CONFIG_HOME).toBe('/real/xdg');
    expect('APPDATA' in process.env).toBe(false);
    expect('CHORA_CONFIG_HOME' in process.env).toBe(false);
    expect(fs.existsSync(directory)).toBe(false);
  });

  it('also sets the config home of every extra prefix, for a package that runs with an identity of another name', () => {
    delete process.env.OLD_TOOL_CONFIG_HOME;
    const restore = isolateUserConfig(['OLD_TOOL_']);
    const directory = process.env.XDG_CONFIG_HOME as string;
    expect([process.env.CHORA_CONFIG_HOME, process.env.OLD_TOOL_CONFIG_HOME]).toEqual([directory, directory]);
    restore();
    expect('OLD_TOOL_CONFIG_HOME' in process.env).toBe(false);
  });

  it('is what the setup file for test runs does, undone in the afterAll of the test file', async () => {
    const hooks: (() => void)[] = [];
    vi.doMock('vitest', () => ({ afterAll: (hook: () => void) => { hooks.push(hook); } }));
    vi.stubEnv('XDG_CONFIG_HOME', '/real/xdg');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.invalid:1');
    vi.stubEnv('CHORA_ROOT', '/real/root');
    vi.stubEnv('CHORA_CONFIG_HOME', '/real/config-home');
    vi.stubEnv('SSH_CONNECTION', '1.2.3.4 1 5.6.7.8 22');
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chora-realtmp-')));
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    vi.stubEnv('TMPDIR', link);
    await import('./isolate-user-config.js');
    vi.doUnmock('vitest');
    const directory = process.env.XDG_CONFIG_HOME as string;
    expect(directory).not.toBe('/real/xdg');
    expect(fs.existsSync(directory)).toBe(true);
    // The config directory is created under the resolved temporary directory, not under the link.
    expect([process.env.TMPDIR, path.dirname(directory)]).toEqual([real, real]);
    // The session variables are gone first, so the config-home variable the isolation sets is the only one left.
    expect([process.env.HTTPS_PROXY, process.env.CHORA_ROOT, process.env.SSH_CONNECTION, process.env.NO_PROXY]).toEqual([undefined, undefined, undefined, '*']);
    expect(process.env.CHORA_CONFIG_HOME).toBe(directory);
    expect(hooks).toHaveLength(1);
    hooks[0]();
    expect(process.env.XDG_CONFIG_HOME).toBe('/real/xdg');
    expect(process.env.CHORA_CONFIG_HOME).toBe('/real/config-home');
    expect([process.env.HTTPS_PROXY, process.env.CHORA_ROOT, process.env.SSH_CONNECTION]).toEqual(['http://proxy.invalid:1', '/real/root', '1.2.3.4 1 5.6.7.8 22']);
    expect(fs.existsSync(directory)).toBe(false);
    expect(process.env.TMPDIR).toBe(link);
    fs.rmSync(link, { force: true });
    fs.rmSync(real, { recursive: true, force: true });
  });
});

describe('the setup file with extra prefixes', () => {
  it('clears and isolates the variables of the prefixes ISOLATE_EXTRA_ENV_PREFIXES lists, and puts them back', async () => {
    const hooks: (() => void)[] = [];
    vi.doMock('vitest', () => ({ afterAll: (hook: () => void) => { hooks.push(hook); } }));
    vi.stubEnv('ISOLATE_EXTRA_ENV_PREFIXES', 'OLD_TOOL_,');
    vi.stubEnv('OLD_TOOL_ROOT', '/other/root');
    vi.stubEnv('OLD_TOOL_CONFIG_HOME', '/other/config');
    await import('./isolate-user-config.js');
    vi.doUnmock('vitest');
    expect(process.env.OLD_TOOL_ROOT).toBeUndefined();
    expect(process.env.OLD_TOOL_CONFIG_HOME).toBe(process.env.XDG_CONFIG_HOME);
    hooks[0]();
    expect([process.env.OLD_TOOL_ROOT, process.env.OLD_TOOL_CONFIG_HOME]).toEqual(['/other/root', '/other/config']);
  });
});

describe('isolateSessionEnvironment', () => {
  // CI and release workers provide the fixture identity through these.
  const kept = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];
  const stripped = [
    'NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
    'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_12', 'GIT_CONFIG_VALUE_12',
    'CHORA_ROOT', 'CHORA_CONFIG_HOME', 'CHORA_AUTO_UPDATE', 'CHORA_SKIP_AUTO_SKILL_INSTALL',
    'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'ORCA_X', 'ORCA_WORKSPACE_ID', 'CMUX_CLI_COMMAND', 'NPM_CONFIG_REGISTRY'
  ];

  it('removes proxy, injected Git config and the variables of every product prefix, keeps the Git identity, and restores them', () => {
    for (const name of stripped) vi.stubEnv(name, `polluted-${name}`);
    for (const name of kept) vi.stubEnv(name, `kept-${name}`);
    vi.stubEnv('no_proxy', 'example.com');
    delete process.env.NO_PROXY;
    // Names that look similar but are not session variables stay.
    vi.stubEnv('CHORAL_UNRELATED', 'stays');
    vi.stubEnv('OLD_TOOL_ROOT', 'stays');
    vi.stubEnv('GIT_CONFIG_KEYS', 'stays');
    vi.stubEnv('SSH_AUTH_SOCK', 'stays');
    vi.stubEnv('ORCAS', 'stays');
    vi.stubEnv('npm_config_registry', 'stays');
    const restore = isolateSessionEnvironment();
    for (const name of stripped) expect(process.env[name], name).toBeUndefined();
    expect(Object.keys(process.env).filter((name) => /^GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/.test(name))).toEqual([]);
    expect(Object.keys(process.env).filter((name) => /^CHORA_/.test(name))).toEqual([]);
    // The default identity has no other name: a variable of some other product's prefix stays.
    expect(process.env.OLD_TOOL_ROOT).toBe('stays');
    expect([process.env.NO_PROXY, process.env.no_proxy]).toEqual(['*', '*']);
    for (const name of kept) expect(process.env[name], name).toBe(`kept-${name}`);
    expect([process.env.CHORAL_UNRELATED, process.env.GIT_CONFIG_KEYS, process.env.SSH_AUTH_SOCK, process.env.ORCAS, process.env.npm_config_registry]).toEqual(['stays', 'stays', 'stays', 'stays', 'stays']);

    restore();
    expect(process.env.OLD_TOOL_ROOT).toBe('stays');
    for (const name of stripped) expect(process.env[name], name).toBe(`polluted-${name}`);
    expect(process.env.no_proxy).toBe('example.com');
    expect('NO_PROXY' in process.env).toBe(false);
    for (const name of kept) expect(process.env[name], name).toBe(`kept-${name}`);
  });
});

describe('isolateSessionEnvironment with extra prefixes', () => {
  it('also removes and restores the variables of the extra environment prefixes', () => {
    vi.stubEnv('OLD_TOOL_ROOT', '/other/root');
    vi.stubEnv('OLD_TOOL_CONFIG_HOME', '/other/config');
    vi.stubEnv('OLD_TOOLBOX', 'stays');
    const restore = isolateSessionEnvironment(['OLD_TOOL_']);
    expect(Object.keys(process.env).filter((name) => name.startsWith('OLD_TOOL_'))).toEqual([]);
    expect(process.env.OLD_TOOLBOX).toBe('stays');
    restore();
    expect([process.env.OLD_TOOL_ROOT, process.env.OLD_TOOL_CONFIG_HOME]).toEqual(['/other/root', '/other/config']);
  });
});
