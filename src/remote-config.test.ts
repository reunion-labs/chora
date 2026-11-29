import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { describe, expect, it } from 'vitest';
import { readLaunchConfig } from './user-config.js';
import { isBoundedDriverOptions, isSafeText } from './remote-config.js';

const target = { ssh_host: 'dev-main', task_root: "/home/用户/Task Spaces/it's fine" };
const argvApp = { kind: 'argv-v1', executable: 'remote-client', platforms: ['linux'], open_args: ['--host', '{{sshHost}}', '{{remoteTaskRoot}}'] };
const driverApp = { kind: 'exec-json-v1', executable: 'remote-driver', platforms: ['darwin', 'linux', 'win32'] };

async function parse(config: unknown) {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remote-config-'));
  const configPath = path.join(configDir, 'launch.yaml');
  const raw = YAML.stringify(config);
  await fs.writeFile(configPath, raw);
  const result = await readLaunchConfig({ platform: 'linux', homedir: '/home/test', env: { CHORA_CONFIG_HOME: configDir } });
  expect(await fs.readFile(configPath, 'utf8')).toBe(raw);
  return result.config;
}

describe('launch schema v2 remote configuration', () => {
  it('validates Unicode and rejects non-JSON or resource-exhausting driver values before serialization', () => {
    expect(isSafeText("任务 ' \" shell $() `x`")).toBe(true);
    expect(isSafeText('\u0000')).toBe(false);
    expect(isSafeText('\ud800')).toBe(false);
    expect(isBoundedDriverOptions({ empty: {}, list: [null, true, false, '文本', 42, { nested: [] }] })).toBe(true);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const options of [null, false, [], new Date(), Object.create(null), { bad: undefined }, { bad: Symbol('x') }, { bad: () => 1 }, { bad: BigInt(1) }, { bad: Infinity }, { bad: NaN }, { bad: new Date() }, cycle, { wide: Array(4096).fill(1) }]) {
      expect(isBoundedDriverOptions(options)).toBe(false);
    }
  });

  it('preserves schema v1 and accepts schema v2 alongside local launch configuration without rewriting it', async () => {
    const local = { terminal: { default: 'kitty', mode: 'window' }, custom_agents: { agent: { executable: 'agent', args: ['literal'] } } };
    expect(await parse({ schema_version: 1, ...local })).toEqual({ schema_version: 1, ...local });
    expect(await parse({ schema_version: 2, ...local })).toMatchObject({ schema_version: 2, ...local });
    const result = await parse({ schema_version: 2, ...local, remote_targets: { dev: target }, remote_apps: { client: argvApp, driver: driverApp } });
    expect(result).toMatchObject({
      schema_version: 2,
      remote_targets: { dev: { ...target, executable: 'chora', connect_timeout_seconds: 10 } },
      remote_apps: { client: argvApp, driver: driverApp }
    });
  });

  it('accepts bounded driver JSON options unchanged and literal startup argv', async () => {
    const options = { enabled: true, count: 3, optional: null, nested: { rows: ['文本', false, { x: 1 }] }, text: '{{remoteTaskRoot}}' };
    const result = await parse({ schema_version: 2, remote_apps: { driver: { ...driverApp, args: ['--fixture', '/tmp/driver fixture'], driver_options: options } } });
    expect(result).toMatchObject({ remote_apps: { driver: { args: ['--fixture', '/tmp/driver fixture'], driver_options: options } } });
  });

  it.each(['', '   ', 'bad\nkey', 'bad\u0000key', 'bad\u007fkey', '\ud800', 'x'.repeat(4097)])('rejects unsafe remote target/App map keys %# throughout the config', async (key) => {
    for (const remote of [
      { remote_targets: { dev: target, [key]: target }, remote_apps: { app: argvApp } },
      { remote_targets: { dev: target }, remote_apps: { app: argvApp, [key]: driverApp } }
    ]) {
      await expect(parse({ schema_version: 2, ...remote })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    }
  });

  it.each([
    ['v1 remote fields', { schema_version: 1, remote_targets: { dev: target } }],
    ['unknown top-level field', { schema_version: 2, remote: { default_target: 'dev' } }],
    ['unknown target field', { schema_version: 2, remote_targets: { dev: { ...target, password: 'not-allowed' } } }],
    ['blank host', { schema_version: 2, remote_targets: { dev: { ...target, ssh_host: '' } } }],
    ['host with an option', { schema_version: 2, remote_targets: { dev: { ...target, ssh_host: '-oProxyCommand=bad' } } }],
    ['host with whitespace', { schema_version: 2, remote_targets: { dev: { ...target, ssh_host: 'dev --flag' } } }],
    ['host with newline', { schema_version: 2, remote_targets: { dev: { ...target, ssh_host: 'dev\nother' } } }],
    ['relative agent root', { schema_version: 2, remote_targets: { dev: { ...target, task_root: '../agent' } } }],
    ['Windows agent root', { schema_version: 2, remote_targets: { dev: { ...target, task_root: 'C:\\agent' } } }],
    ['newline root', { schema_version: 2, remote_targets: { dev: { ...target, task_root: '/agent\nother' } } }],
    ['empty executable', { schema_version: 2, remote_targets: { dev: { ...target, executable: '' } } }],
    ['zero connection timeout', { schema_version: 2, remote_targets: { dev: { ...target, connect_timeout_seconds: 0 } } }],
    ['fractional connection timeout', { schema_version: 2, remote_targets: { dev: { ...target, connect_timeout_seconds: 1.2 } } }],
    ['unknown app protocol', { schema_version: 2, remote_apps: { app: { ...argvApp, kind: 'shell-v1' } } }],
    ['unknown app field', { schema_version: 2, remote_apps: { app: { ...argvApp, shell: 'sh -c bad' } } }],
    ['missing app executable', { schema_version: 2, remote_apps: { app: { kind: 'exec-json-v1', platforms: ['linux'] } } }],
    ['unknown app platform', { schema_version: 2, remote_apps: { app: { ...argvApp, platforms: ['other'] } } }],
    ['empty app platforms', { schema_version: 2, remote_apps: { app: { ...argvApp, platforms: [] } } }],
    ['raw shell argv string', { schema_version: 2, remote_apps: { app: { ...argvApp, open_args: 'client {{remoteTaskRoot}}' } } }],
    ['exec driver open args', { schema_version: 2, remote_apps: { app: { ...driverApp, open_args: [] } } }],
    ['driver startup template', { schema_version: 2, remote_apps: { app: { ...driverApp, args: ['{{remoteTaskRoot}}'] } } }],
    ['driver startup closing template', { schema_version: 2, remote_apps: { app: { ...driverApp, args: ['bad}}'] } } }],
    ['driver startup control character', { schema_version: 2, remote_apps: { app: { ...driverApp, args: ['bad\nvalue'] } } }],
    ['argv app driver options', { schema_version: 2, remote_apps: { app: { ...argvApp, driver_options: {} } } }],
    ['non-object driver options', { schema_version: 2, remote_apps: { app: { ...driverApp, driver_options: ['not-object'] } } }],
    ['driver options above byte limit', { schema_version: 2, remote_apps: { app: { ...driverApp, driver_options: { value: 'x'.repeat(16384) } } } }],
    ['driver options above depth limit', { schema_version: 2, remote_apps: { app: { ...driverApp, driver_options: { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } } } } }]
  ])('rejects %s', async (_name, config) => {
    await expect(parse(config)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('tells an agent how to create the SSH Host alias when ssh_host is not an alias', async () => {
    await expect(parse({ schema_version: 2, remote_targets: { dev: { ...target, ssh_host: 'developer@dev-main' } } })).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      details: { issues: [{ path: 'remote_targets.dev.ssh_host', message: expect.stringMatching(/existing SSH Host alias[\s\S]*~\/\.ssh\/config[\s\S]*HostName[\s\S]*key login/) }] }
    });
  });
});
