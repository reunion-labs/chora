import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultCheckoutWorkers,
  defaultConfig,
  effectiveCheckoutWorkers,
  ensureConfig,
  MAX_CHECKOUT_WORKERS,
  parseCheckoutWorkers,
  parseRepoBackend,
  readCheckoutWorkers,
  readConfig,
  repoBackendWarning,
  setCheckoutWorkers,
  setRepoBackend,
  showConfig,
  sourceBackendDeprecation,
  writeConfig
} from './config.js';
import { initRoot } from './init.js';
import { rootPaths } from './paths.js';

describe('root config v2', () => {
  it('uses worktree by default and accepts only the two 2.0 materialization backends', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-config-root-'));

    expect(defaultConfig()).toEqual({
      schema_version: 2,
      workspace: { repo_backend: 'worktree' }
    });
    await expect(readConfig(root)).resolves.toEqual(defaultConfig());
    expect(parseRepoBackend('worktree')).toBe('worktree');
    expect(parseRepoBackend('dangerously-cursor-source')).toBe('dangerously-cursor-source');
    for (const invalid of ['clone', 'mirror', '', null]) {
      expect(() => parseRepoBackend(invalid)).toThrowError(
        expect.objectContaining({
          code: 'VALIDATION_ERROR',
          message: 'Invalid repo backend value.',
          details: { repo_backend: invalid }
        })
      );
    }

    await initRoot(root);
    await expect(readConfig(root)).resolves.toEqual(defaultConfig());
    await expect(fs.readFile(rootPaths(root).config, 'utf8')).resolves.toContain('schema_version: 2');

    await expect(setRepoBackend(root, 'dangerously-cursor-source')).resolves.toEqual({
      configPath: rootPaths(root).config,
      config: { schema_version: 2, workspace: { repo_backend: 'dangerously-cursor-source' } },
      warning: sourceBackendDeprecation()
    });
    await expect(showConfig(root)).resolves.toEqual({
      configPath: rootPaths(root).config,
      config: { schema_version: 2, workspace: { repo_backend: 'dangerously-cursor-source' } },
      warning: sourceBackendDeprecation()
    });
    await expect(ensureConfig(root, 'worktree')).resolves.toEqual(defaultConfig());
  });

  it('rejects v1, clone, unknown fields, and malformed v2 config instead of upgrading them', async () => {
    const invalidConfigs = [
      'schema_version: 1\nworkspace:\n  repo_backend: worktree\n',
      'schema_version: 2\nworkspace:\n  repo_backend: clone\n',
      'schema_version: 2\nworkspace:\n  repo_backend: mirror\n',
      'schema_version: 2\nworkspace:\n  repo_backend: worktree\n  clone_compat: true\n',
      'schema_version: 2\nworkspace: {}\n'
    ];
    for (const raw of invalidConfigs) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-config-invalid-'));
      await fs.mkdir(rootPaths(root).configDir, { recursive: true });
      await fs.writeFile(rootPaths(root).config, raw);
      await expect(readConfig(root)).rejects.toMatchObject({
        code: 'CONFIG_ERROR',
        message: 'Agent task config schema validation failed.',
        details: { filePath: rootPaths(root).config }
      });
    }

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-config-write-invalid-'));
    await expect(
      writeConfig(root, {
        schema_version: 2,
        workspace: { repo_backend: 'clone' }
      } as never)
    ).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });
});

describe('deprecated dangerously-cursor-source backend', () => {
  const tempRoots: string[] = [];
  const sourceConfig = { schema_version: 2, workspace: { repo_backend: 'dangerously-cursor-source' } };
  const worktreeConfig = { schema_version: 2, workspace: { repo_backend: 'worktree' } };

  async function makeRoot(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-config-deprecation-'));
    tempRoots.push(root);
    return root;
  }

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it('builds the deprecation warning only for dangerously-cursor-source', () => {
    expect(sourceBackendDeprecation()).toContain('dangerously-cursor-source repo backend is deprecated');
    expect(sourceBackendDeprecation()).toContain('chora config set repo-backend worktree');
    expect(repoBackendWarning('dangerously-cursor-source')).toEqual({ warning: sourceBackendDeprecation() });
    expect(repoBackendWarning('worktree')).toEqual({});
    expect(repoBackendWarning('worktree')).not.toHaveProperty('warning');
  });

  it('returns the warning from config set and show only while the deprecated backend is configured', async () => {
    const root = await makeRoot();
    const configPath = rootPaths(root).config;

    const defaultShow = await showConfig(root);
    expect(defaultShow).toEqual({ configPath, config: worktreeConfig });
    expect(defaultShow).not.toHaveProperty('warning');

    await expect(setRepoBackend(root, 'dangerously-cursor-source')).resolves.toEqual({
      configPath,
      config: sourceConfig,
      warning: sourceBackendDeprecation()
    });
    await expect(showConfig(root)).resolves.toEqual({ configPath, config: sourceConfig, warning: sourceBackendDeprecation() });
    // The warning is reported, never persisted into the strict config file.
    await expect(readConfig(root)).resolves.toEqual(sourceConfig);
    await expect(fs.readFile(configPath, 'utf8')).resolves.not.toContain('warning');

    const setWorktree = await setRepoBackend(root, 'worktree');
    expect(setWorktree).toEqual({ configPath, config: worktreeConfig });
    expect(setWorktree).not.toHaveProperty('warning');
    const worktreeShow = await showConfig(root);
    expect(worktreeShow).toEqual({ configPath, config: worktreeConfig });
    expect(worktreeShow).not.toHaveProperty('warning');
  });

  it('returns the warning from init only while the deprecated backend is the configured default', async () => {
    const root = await makeRoot();
    await expect(initRoot(root, { repoBackend: 'dangerously-cursor-source' })).resolves.toMatchObject({
      repoBackend: 'dangerously-cursor-source',
      warning: sourceBackendDeprecation()
    });
    // Without --repo-backend, init keeps the configured deprecated default and still warns.
    await expect(initRoot(root)).resolves.toMatchObject({
      repoBackend: 'dangerously-cursor-source',
      warning: sourceBackendDeprecation()
    });
    const switched = await initRoot(root, { repoBackend: 'worktree' });
    expect(switched).toMatchObject({ repoBackend: 'worktree' });
    expect(switched).not.toHaveProperty('warning');

    const defaultInit = await initRoot(await makeRoot());
    expect(defaultInit).toMatchObject({ repoBackend: 'worktree', registeredRepos: [] });
    expect(defaultInit).not.toHaveProperty('warning');
  });

  it('names dangerously-cursor-source as deprecated in the invalid backend hint', () => {
    for (const invalid of ['clone', 'mirror', '', null]) {
      expect(() => parseRepoBackend(invalid)).toThrowError(
        expect.objectContaining({
          code: 'VALIDATION_ERROR',
          message: 'Invalid repo backend value.',
          hint: 'Use worktree, or the deprecated dangerously-cursor-source.',
          details: { repo_backend: invalid }
        })
      );
    }
  });
});

describe('checkout workers setting', () => {
  const tempRoots: string[] = [];
  const workersYaml = (value: string) => `schema_version: 2\nworkspace:\n  repo_backend: worktree\n  checkout_workers: ${value}\n`;

  async function makeRoot(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-config-workers-'));
    tempRoots.push(root);
    return root;
  }

  async function writeRawConfig(root: string, raw: string): Promise<void> {
    await fs.mkdir(rootPaths(root).configDir, { recursive: true });
    await fs.writeFile(rootPaths(root).config, raw);
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it('defaults to min(8, CPU cores) and is not part of the default config', async () => {
    const cores = vi.spyOn(os, 'availableParallelism');
    // Node never reports 0 cores, but Git reads checkout.workers=0 as "every core",
    // so the floor of 1 keeps that meaning out of the default.
    for (const [available, expected] of [[64, 8], [18, 8], [9, 8], [8, 8], [4, 4], [2, 2], [1, 1], [0, 1]] as const) {
      cores.mockReturnValue(available);
      expect(defaultCheckoutWorkers(), `${available} cores`).toBe(expected);
      expect(effectiveCheckoutWorkers(defaultConfig()), `${available} cores`).toBe(expected);
    }
    expect(defaultConfig().workspace).not.toHaveProperty('checkout_workers');
    expect(MAX_CHECKOUT_WORKERS).toBe(64);

    const root = await makeRoot();
    cores.mockReturnValue(32);
    await expect(readCheckoutWorkers(root)).resolves.toBe(8);
    await writeConfig(root, defaultConfig());
    await expect(readCheckoutWorkers(root)).resolves.toBe(8);
    await expect(fs.readFile(rootPaths(root).config, 'utf8')).resolves.not.toContain('checkout_workers');
  });

  it('lets checkout_workers override the default, above the CPU count too, and 1 means serial', async () => {
    const root = await makeRoot();
    const cores = vi.spyOn(os, 'availableParallelism').mockReturnValue(2);
    for (const configured of [1, 3, 8, 64]) {
      await writeRawConfig(root, workersYaml(String(configured)));
      await expect(readConfig(root)).resolves.toEqual({
        schema_version: 2,
        workspace: { repo_backend: 'worktree', checkout_workers: configured }
      });
      await expect(readCheckoutWorkers(root)).resolves.toBe(configured);
      expect(effectiveCheckoutWorkers({ schema_version: 2, workspace: { repo_backend: 'worktree', checkout_workers: configured } })).toBe(
        configured
      );
    }
    cores.mockReturnValue(32);
    await expect(readCheckoutWorkers(root)).resolves.toBe(64);
  });

  it('rejects checkout_workers that is not a whole number from 1 to 64', async () => {
    // YAML spellings count too: an empty value is null, 0x41 is 65, 1e2 is 100, and
    // .nan/.inf are numbers that are not whole.
    const invalidValues = ['0', '-0', '65', '0x41', '1e2', '-1', '1.5', '.nan', '.inf', '-.inf', '"4"', '"64"', '"auto"', '""', '', 'null', '~', 'true', '[4]', '{}'];
    for (const invalid of invalidValues) {
      const root = await makeRoot();
      await writeRawConfig(root, workersYaml(invalid));
      await expect(readConfig(root), invalid).rejects.toMatchObject({
        code: 'CONFIG_ERROR',
        message: 'Agent task config schema validation failed.',
        details: { filePath: rootPaths(root).config, issues: expect.arrayContaining([expect.objectContaining({ path: 'workspace.checkout_workers' })]) }
      });
      await expect(readCheckoutWorkers(root), invalid).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    }
    await expect(
      writeConfig(await makeRoot(), { schema_version: 2, workspace: { repo_backend: 'worktree', checkout_workers: 100 } })
    ).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('parses config set values: whole numbers from 1 to 64, and auto as null', () => {
    expect(parseCheckoutWorkers('1')).toBe(1);
    expect(parseCheckoutWorkers('8')).toBe(8);
    expect(parseCheckoutWorkers('08')).toBe(8);
    expect(parseCheckoutWorkers('64')).toBe(64);
    expect(parseCheckoutWorkers('064')).toBe(64);
    expect(parseCheckoutWorkers('auto')).toBeNull();
    // Number() would accept several of these (1e1, 0x10, +4, ' 4', '4\n', 4.0): only plain decimal digits count.
    const invalidValues = ['0', '00', '65', '065', '-1', '1.5', '4.0', '.5', '1e1', '0x10', '+4', ' 4', '4 ', '4\n', '1,0', '٤', '', 'abc', 'AUTO', 'Auto', ' auto', 'off', 'NaN', 'Infinity', '99999999999999999999', '9'.repeat(400)];
    for (const invalid of [...invalidValues, 4, true, null, undefined, {}, []]) {
      expect(() => parseCheckoutWorkers(invalid), String(invalid)).toThrowError(
        expect.objectContaining({
          code: 'VALIDATION_ERROR',
          message: 'Invalid checkout workers value.',
          hint: 'Use a whole number from 1 to 64 (1 turns parallel checkout off), or auto for min(8, CPU cores).',
          details: { checkout_workers: invalid }
        })
      );
    }
  });

  it('persists the setting only while it is set, keeps the deprecation warning, and removes it with null', async () => {
    const root = await makeRoot();
    const configPath = rootPaths(root).config;

    const set = await setCheckoutWorkers(root, 4);
    expect(set).toEqual({ configPath, config: { schema_version: 2, workspace: { repo_backend: 'worktree', checkout_workers: 4 } } });
    expect(set).not.toHaveProperty('warning');
    await expect(fs.readFile(configPath, 'utf8')).resolves.toBe(workersYaml('4'));
    await expect(showConfig(root)).resolves.toEqual(set);

    // Switching the backend keeps the worker count, and the warning follows the backend.
    const source = await setRepoBackend(root, 'dangerously-cursor-source');
    expect(source).toEqual({
      configPath,
      config: { schema_version: 2, workspace: { repo_backend: 'dangerously-cursor-source', checkout_workers: 4 } },
      warning: sourceBackendDeprecation()
    });
    await expect(setCheckoutWorkers(root, 1)).resolves.toEqual({
      configPath,
      config: { schema_version: 2, workspace: { repo_backend: 'dangerously-cursor-source', checkout_workers: 1 } },
      warning: sourceBackendDeprecation()
    });

    const cleared = await setCheckoutWorkers(root, null);
    expect(cleared.config.workspace).toEqual({ repo_backend: 'dangerously-cursor-source' });
    await expect(fs.readFile(configPath, 'utf8')).resolves.toBe('schema_version: 2\nworkspace:\n  repo_backend: dangerously-cursor-source\n');
    // Clearing an unset value is a no-op.
    await expect(setCheckoutWorkers(root, null)).resolves.toEqual(cleared);
  });

  it('keeps the setting when init or ensureConfig is given a backend, and replaces only an unreadable config', async () => {
    const root = await makeRoot();
    await initRoot(root);
    await setCheckoutWorkers(root, 5);

    await expect(ensureConfig(root, 'dangerously-cursor-source')).resolves.toEqual({
      schema_version: 2,
      workspace: { repo_backend: 'dangerously-cursor-source', checkout_workers: 5 }
    });
    await expect(initRoot(root, { repoBackend: 'worktree' })).resolves.toMatchObject({ repoBackend: 'worktree' });
    await expect(initRoot(root)).resolves.toMatchObject({ repoBackend: 'worktree' });
    await expect(fs.readFile(rootPaths(root).config, 'utf8')).resolves.toBe(workersYaml('5'));

    // An invalid backend never reaches the file.
    await expect(ensureConfig(root, 'clone' as never)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(fs.readFile(rootPaths(root).config, 'utf8')).resolves.toBe(workersYaml('5'));

    // As before, an explicit backend replaces a config that cannot be read.
    await writeRawConfig(root, 'schema_version: 1\nworkspace:\n  repo_backend: worktree\n');
    await expect(ensureConfig(root, 'worktree')).resolves.toEqual(defaultConfig());
    await expect(readConfig(root)).resolves.toEqual(defaultConfig());
  });

  it('writes the same config file for an untouched root as before the setting existed', async () => {
    const root = await makeRoot();
    const unchanged = 'schema_version: 2\nworkspace:\n  repo_backend: worktree\n';

    await initRoot(root);
    await expect(fs.readFile(rootPaths(root).config, 'utf8')).resolves.toBe(unchanged);
    await initRoot(root, { repoBackend: 'worktree' });
    await expect(fs.readFile(rootPaths(root).config, 'utf8')).resolves.toBe(unchanged);
    await setRepoBackend(root, 'worktree');
    await expect(fs.readFile(rootPaths(root).config, 'utf8')).resolves.toBe(unchanged);
    // Setting auto where nothing is set writes nothing new either.
    await setCheckoutWorkers(root, null);
    await expect(fs.readFile(rootPaths(root).config, 'utf8')).resolves.toBe(unchanged);
    await expect(showConfig(root)).resolves.toEqual({
      configPath: rootPaths(root).config,
      config: { schema_version: 2, workspace: { repo_backend: 'worktree' } }
    });
  });

  it('keeps a hand-edited bad value in the file: only a rewrite with an explicit backend replaces it', async () => {
    const root = await makeRoot();
    const configPath = rootPaths(root).config;
    await writeRawConfig(root, workersYaml('0'));
    const configError = { code: 'CONFIG_ERROR', details: { filePath: configPath, issues: expect.arrayContaining([expect.objectContaining({ path: 'workspace.checkout_workers' })]) } };

    // Reading, setting either key and a plain init all report it and leave the file as it was.
    await expect(showConfig(root)).rejects.toMatchObject(configError);
    await expect(setCheckoutWorkers(root, 4)).rejects.toMatchObject(configError);
    await expect(setCheckoutWorkers(root, null)).rejects.toMatchObject(configError);
    await expect(setRepoBackend(root, 'worktree')).rejects.toMatchObject(configError);
    await expect(initRoot(root)).rejects.toMatchObject(configError);
    await expect(fs.readFile(configPath, 'utf8')).resolves.toBe(workersYaml('0'));

    // init --repo-backend rewrites a config that cannot be read, as it always has; the bad value is not carried over.
    await expect(initRoot(root, { repoBackend: 'worktree' })).resolves.toMatchObject({ repoBackend: 'worktree' });
    await expect(fs.readFile(configPath, 'utf8')).resolves.toBe('schema_version: 2\nworkspace:\n  repo_backend: worktree\n');
    await expect(readCheckoutWorkers(root)).resolves.toBe(defaultCheckoutWorkers());
  });
});
