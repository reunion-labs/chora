import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  defaultLaunchConfig,
  defaultUserConfigEnv,
  launchConfigPath,
  readLaunchConfig,
  resolveUserConfigEnv,
  userConfigDir,
  type UserConfigEnv
} from './user-config.js';

function envFor(overrides: Partial<UserConfigEnv>): Partial<UserConfigEnv> {
  return overrides;
}

describe('user launch config location', () => {
  it('resolves the per-platform user config directory with explicit override precedence', () => {
    const home = '/home/tester';
    const linux = userConfigDir(envFor({ platform: 'linux', homedir: home, env: {} }));
    expect(linux).toBe(path.join(home, '.config', 'chora'));

    const linuxXdg = userConfigDir(envFor({ platform: 'linux', homedir: home, env: { XDG_CONFIG_HOME: '/xdg/conf' } }));
    expect(linuxXdg).toBe(path.join('/xdg/conf', 'chora'));

    const linuxXdgBlank = userConfigDir(envFor({ platform: 'linux', homedir: home, env: { XDG_CONFIG_HOME: '   ' } }));
    expect(linuxXdgBlank).toBe(path.join(home, '.config', 'chora'));

    const mac = userConfigDir(envFor({ platform: 'darwin', homedir: home, env: {} }));
    expect(mac).toBe(path.join(home, 'Library', 'Application Support', 'chora'));

    const winAppData = userConfigDir(envFor({ platform: 'win32', homedir: home, env: { APPDATA: 'C:\\Users\\t\\AppData\\Roaming' } }));
    expect(winAppData).toBe(path.join(path.resolve('C:\\Users\\t\\AppData\\Roaming'), 'chora'));

    const winFallback = userConfigDir(envFor({ platform: 'win32', homedir: home, env: {} }));
    expect(winFallback).toBe(path.join(home, 'AppData', 'Roaming', 'chora'));

    const explicit = userConfigDir(envFor({ platform: 'linux', homedir: home, env: { CHORA_CONFIG_HOME: '/custom/dir' } }));
    expect(explicit).toBe(path.resolve('/custom/dir'));

    expect(launchConfigPath(envFor({ platform: 'linux', homedir: home, env: { CHORA_CONFIG_HOME: '/custom/dir' } }))).toBe(
      path.join(path.resolve('/custom/dir'), 'launch.yaml')
    );
  });

  it('exposes process-derived defaults and merges partial env overrides', () => {
    const base = defaultUserConfigEnv();
    expect(base.platform).toBe(process.platform);
    expect(base.homedir).toBe(os.homedir());
    expect(base.env).toBe(process.env);

    const merged = resolveUserConfigEnv({ platform: 'win32' });
    expect(merged.platform).toBe('win32');
    expect(merged.homedir).toBe(os.homedir());

    const full = resolveUserConfigEnv({ platform: 'darwin', homedir: '/h', env: { A: '1' } });
    expect(full).toEqual({ platform: 'darwin', homedir: '/h', env: { A: '1' } });

    // No argument path uses process defaults.
    expect(resolveUserConfigEnv()).toEqual(base);
  });

  it('returns defaults when the file is absent and parses a valid config', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-launch-'));
    const env = envFor({ platform: 'linux', homedir: '/home/x', env: { CHORA_CONFIG_HOME: dir } });

    const empty = await readLaunchConfig(env);
    expect(empty.config).toEqual(defaultLaunchConfig());
    expect(empty.configPath).toBe(path.join(dir, 'launch.yaml'));

    await fs.writeFile(
      empty.configPath,
      [
        'schema_version: 1',
        'terminal:',
        '  default: iterm2',
        '  mode: window',
        'custom_terminals:',
        '  myterm:',
        '    executable: myterm',
        '    window_args: ["--cwd", "{{cwd}}", "{{command}}"]',
        '    tab_args: ["--tab", "--cwd", "{{cwd}}", "{{command}}"]',
        'custom_agents:',
        '  mycli:',
        '    executable: my-agent',
        '    args: ["--flag"]',
        '    aliases: ["ma"]',
        ''
      ].join('\n')
    );
    const parsed = await readLaunchConfig(env);
    expect(parsed.config.terminal).toEqual({ default: 'iterm2', mode: 'window' });
    expect(parsed.config.custom_terminals?.myterm.executable).toBe('myterm');
    expect(parsed.config.custom_agents?.mycli.aliases).toEqual(['ma']);
  });

  it('rejects unknown fields, wrong schema version, and raw shell strings via strict schema', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-launch-bad-'));
    const env = envFor({ platform: 'linux', homedir: '/home/x', env: { CHORA_CONFIG_HOME: dir } });
    const filePath = path.join(dir, 'launch.yaml');

    const invalids = [
      'schema_version: 3\n',
      'schema_version: 1\nterminal:\n  mode: split\n',
      'schema_version: 1\nshell: "rm -rf /"\n',
      'schema_version: 1\ncustom_terminals:\n  t:\n    executable: t\n    window_args: "not-an-array"\n',
      'schema_version: 1\ncustom_terminals:\n  t:\n    window_args: []\n',
      'schema_version: 1\ncustom_agents:\n  a:\n    args: ["x"]\n'
    ];
    for (const raw of invalids) {
      await fs.writeFile(filePath, raw);
      await expect(readLaunchConfig(env)).rejects.toMatchObject({
        code: 'CONFIG_ERROR',
        message: 'Launch config schema validation failed.',
        details: { filePath }
      });
    }
  });

  it('distinguishes a missing file, an empty file, unreadable files, and invalid YAML', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-launch-read-'));
    const env = envFor({ platform: 'linux', homedir: '/home/x', env: { CHORA_CONFIG_HOME: dir } });
    const filePath = path.join(dir, 'launch.yaml');

    // Missing file -> defaults.
    await expect(readLaunchConfig(env)).resolves.toEqual({ configPath: filePath, config: defaultLaunchConfig() });

    // Empty file -> defaults (YAML parses to null).
    await fs.writeFile(filePath, '');
    await expect(readLaunchConfig(env)).resolves.toEqual({ configPath: filePath, config: defaultLaunchConfig() });

    // Invalid YAML -> configError (not a silent fallback).
    await fs.writeFile(filePath, 'schema_version: 1\n  bad: [unclosed\n');
    await expect(readLaunchConfig(env)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Launch config YAML is invalid.',
      details: { filePath }
    });

    // A directory at the config path (EISDIR) is unreadable, not "missing": it must
    // surface loudly with the path instead of falling back to defaults.
    const dirAtPath = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-launch-dir-'));
    const dirEnv = envFor({ platform: 'linux', homedir: '/home/x', env: { CHORA_CONFIG_HOME: dirAtPath } });
    await fs.mkdir(path.join(dirAtPath, 'launch.yaml'));
    await expect(readLaunchConfig(dirEnv)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Launch config file could not be read.',
      details: { filePath: path.join(dirAtPath, 'launch.yaml') }
    });

    // An unreadable file (mode 000) also surfaces loudly rather than falling back.
    // Skipped when running as root, where the permission bit is ignored.
    if (process.getuid && process.getuid() !== 0) {
      const noReadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-launch-noread-'));
      const noReadEnv = envFor({ platform: 'linux', homedir: '/home/x', env: { CHORA_CONFIG_HOME: noReadDir } });
      const noReadPath = path.join(noReadDir, 'launch.yaml');
      await fs.writeFile(noReadPath, 'schema_version: 1\n');
      await fs.chmod(noReadPath, 0o000);
      try {
        await expect(readLaunchConfig(noReadEnv)).rejects.toMatchObject({
          code: 'CONFIG_ERROR',
          message: 'Launch config file could not be read.',
          details: { filePath: noReadPath, code: 'EACCES' }
        });
      } finally {
        await fs.chmod(noReadPath, 0o600);
      }
    }
  });
});
