import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import type { ProductIdentity } from './identity.js';
import { resolveAgentRunner } from './agent-runners.js';
import { remoteKeys } from './remote-config.js';
import { launchConfigPath, readLaunchConfig, userConfigDir } from './user-config.js';

// The default name with an earlier name still read, and a distribution's own identity: another name, no legacy names,
// product-named launch.yaml keys.
const WITH_LEGACY: ProductIdentity = { name: 'chora', displayName: 'Chora', packageName: '@reunion-labs/chora', legacyNames: ['old-tool'] };
const OTHER_IDENTITY: ProductIdentity = { name: 'old-tool', displayName: 'Old Tool', packageName: '@acme/old-tool', legacyNames: [], remoteKeyPrefix: 'old_tool' };
const temporaries: string[] = [];
async function temp(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'launch-identity-'));
  temporaries.push(directory);
  return directory;
}

beforeEach(() => setDistribution({ identity: WITH_LEGACY }));

afterEach(async () => {
  resetDistribution();
  vi.unstubAllEnvs();
  for (const directory of temporaries.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

describe('user config directory with a legacy name', () => {
  it('uses <config>/<name>, else <config>/<legacy>, on every platform', async () => {
    const home = await temp();
    const xdg = path.join(home, 'xdg');
    const mac = path.join(home, 'Library', 'Application Support');
    const win = path.join(home, 'roaming');
    const cases = [
      { platform: 'linux' as const, env: { XDG_CONFIG_HOME: xdg }, base: xdg },
      { platform: 'linux' as const, env: {}, base: path.join(home, '.config') },
      { platform: 'darwin' as const, env: {}, base: mac },
      { platform: 'win32' as const, env: { APPDATA: win }, base: win }
    ];
    for (const { platform, env, base } of cases) {
      const input = { platform, homedir: home, env };
      expect(userConfigDir(input)).toBe(path.join(base, 'chora'));
      await fs.mkdir(path.join(base, 'old-tool'), { recursive: true });
      expect(userConfigDir(input)).toBe(path.join(base, 'old-tool'));
      await fs.mkdir(path.join(base, 'chora'), { recursive: true });
      expect(userConfigDir(input)).toBe(path.join(base, 'chora'));
    }
  });

  it('reads launch.yaml and agent-runners.json from the legacy directory when only it exists', async () => {
    const home = await temp();
    const legacyDir = path.join(home, '.config', 'old-tool');
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, 'launch.yaml'), YAML.stringify({ schema_version: 1, terminal: { default: 'kitty' } }));
    const input = { platform: 'linux' as const, homedir: home, env: {} };
    expect(launchConfigPath(input)).toBe(path.join(legacyDir, 'launch.yaml'));
    expect((await readLaunchConfig(input)).config).toEqual({ schema_version: 1, terminal: { default: 'kitty' } });
  });

  it.skipIf(process.platform !== 'linux')('reads agent-runners.json from the legacy directory too', async () => {
    const config = await temp();
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('CHORA_CONFIG_HOME', '');
    vi.stubEnv('OLD_TOOL_CONFIG_HOME', '');
    await fs.mkdir(path.join(config, 'old-tool'));
    const file = path.join(config, 'old-tool', 'agent-runners.json');
    await fs.writeFile(file, JSON.stringify({ schema_version: 1, runners: { node: { executable: process.execPath } } }));
    await expect(resolveAgentRunner('node')).resolves.toMatchObject({ configPath: file });
  });

  it('honours the primary and the legacy explicit override variable', async () => {
    const home = await temp();
    const input = (env: NodeJS.ProcessEnv) => ({ platform: 'linux' as const, homedir: home, env });
    expect(userConfigDir(input({ OLD_TOOL_CONFIG_HOME: '/legacy/home' }))).toBe('/legacy/home');
    expect(userConfigDir(input({ OLD_TOOL_CONFIG_HOME: '/legacy/home', CHORA_CONFIG_HOME: '/new/home' }))).toBe('/new/home');
  });
});

describe('launch.yaml v2 remote target keys', () => {
  const remote = (target: Record<string, unknown>) => ({ schema_version: 2, remote_targets: { dev: { ssh_host: 'dev-main', ...target } } });
  async function parse(config: unknown) {
    const configDir = await temp();
    await fs.writeFile(path.join(configDir, 'launch.yaml'), YAML.stringify(config));
    return (await readLaunchConfig({ platform: 'linux', homedir: '/home/test', env: { OLD_TOOL_CONFIG_HOME: configDir } })).config;
  }
  const issues = async (config: unknown) => {
    try { await parse(config); } catch (error) { return (error as { details: { issues: Array<{ path: string; message: string }> } }).details.issues; }
    throw new Error('expected a launch config error');
  };
  const target = async (config: unknown) => (await parse(config) as unknown as { remote_targets: { dev: Record<string, unknown> } }).remote_targets.dev;

  describe('an identity without product-named keys (the default)', () => {
    it('accepts task_root and executable and normalizes them to the same keys', async () => {
      expect(await target(remote({ task_root: '/srv/tasks', executable: '/opt/bin/tool' }))).toEqual({ ssh_host: 'dev-main', task_root: '/srv/tasks', executable: '/opt/bin/tool', connect_timeout_seconds: 10 });
    });

    it('defaults the executable to the running CLI name', async () => {
      expect(await target(remote({ task_root: '/srv/tasks' }))).toMatchObject({ executable: 'chora' });
    });

    it('requires a root, validates it and knows no product-named key', async () => {
      expect(remoteKeys()).toEqual({ root: 'task_root', executable: 'executable', named: false });
      expect(await issues(remote({ executable: 'x' }))).toEqual([{ path: 'remote_targets.dev.task_root', message: 'Required' }]);
      expect(await issues(remote({ task_root: 'relative' }))).toEqual([{ path: 'remote_targets.dev.task_root', message: 'Use a normalized absolute Linux path.' }]);
      const unknown = await issues(remote({ task_root: '/a', old_tool_root: '/a' }));
      expect(unknown).toHaveLength(1);
      expect(unknown[0].message).toContain('old_tool_root');
    });
  });

  describe('an identity with product-named keys', () => {
    beforeEach(() => setDistribution({ identity: OTHER_IDENTITY }));

    it('names the keys after the prefix', () => {
      expect(remoteKeys()).toEqual({ root: 'old_tool_root', executable: 'old_tool_executable', named: true });
    });

    it('accepts the named keys and the neutral aliases, mixed one of each pair, and normalizes to the neutral shape', async () => {
      expect(await target(remote({ old_tool_root: '/srv/tasks', old_tool_executable: 'tool' }))).toEqual({ ssh_host: 'dev-main', task_root: '/srv/tasks', executable: 'tool', connect_timeout_seconds: 10 });
      expect(await target(remote({ task_root: '/srv/tasks', executable: '/opt/bin/tool' }))).toMatchObject({ task_root: '/srv/tasks', executable: '/opt/bin/tool' });
      expect(await target(remote({ task_root: '/srv/tasks', old_tool_executable: 'tool' }))).toMatchObject({ task_root: '/srv/tasks', executable: 'tool' });
    });

    it('defaults the executable to the running CLI name', async () => {
      expect(await target(remote({ task_root: '/srv/tasks' }))).toMatchObject({ executable: 'old-tool' });
    });

    it('refuses both spellings of one setting and a missing root, naming the product keys', async () => {
      expect(await issues(remote({ task_root: '/a', old_tool_root: '/a' }))).toEqual([{ path: 'remote_targets.dev.task_root', message: 'Set only one of task_root and old_tool_root.' }]);
      expect(await issues(remote({ task_root: '/a', executable: 'x', old_tool_executable: 'x' }))).toEqual([{ path: 'remote_targets.dev.executable', message: 'Set only one of executable and old_tool_executable.' }]);
      expect(await issues(remote({ executable: 'x' }))).toEqual([{ path: 'remote_targets.dev.old_tool_root', message: 'Required' }]);
      expect(await issues(remote({ task_root: 'relative' }))).toEqual([{ path: 'remote_targets.dev.task_root', message: 'Use a normalized absolute Linux path.' }]);
    });
  });
});
