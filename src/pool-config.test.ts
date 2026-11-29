import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rootPaths } from './paths.js';
import {
  assertPoolRepoName,
  parsePoolSize,
  poolDriftLimit,
  readPoolConfig,
  resolvePoolRepo,
  setPoolRepo
} from './pool-config.js';

let root = '';

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pool-config-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function writeConfig(text: string): Promise<void> {
  await fs.mkdir(rootPaths(root).configDir, { recursive: true });
  await fs.writeFile(rootPaths(root).poolConfig, text);
}

describe('pool.yaml', () => {
  it('is empty when the file does not exist', async () => {
    expect(await readPoolConfig(root)).toEqual({ schema_version: 1, repos: {} });
  });

  it('reads a valid file', async () => {
    await writeConfig(
      'schema_version: 1\nrepos:\n  android:\n    depth: 2\n    base_ref: release\n    max_bytes: 1000\n    max_drift_percent: 5\n  off:\n    depth: 0\n'
    );
    expect(await readPoolConfig(root)).toEqual({
      schema_version: 1,
      repos: { android: { depth: 2, base_ref: 'release', max_bytes: 1000, max_drift_percent: 5 }, off: { depth: 0 } }
    });
  });

  it.each([
    ['an unknown top-level key', 'schema_version: 1\nrepos: {}\nextra: 1\n'],
    ['another schema version', 'schema_version: 2\nrepos: {}\n'],
    ['an unknown repo key', 'schema_version: 1\nrepos:\n  a:\n    depth: 1\n    max_bytes: 5\n    surprise: true\n'],
    ['a depth above 0 without a disk cap', 'schema_version: 1\nrepos:\n  a:\n    depth: 1\n'],
    ['a depth beyond the limit', 'schema_version: 1\nrepos:\n  a:\n    depth: 9\n    max_bytes: 5\n'],
    ['a fractional depth', 'schema_version: 1\nrepos:\n  a:\n    depth: 1.5\n    max_bytes: 5\n'],
    ['a zero disk cap', 'schema_version: 1\nrepos:\n  a:\n    depth: 0\n    max_bytes: 0\n'],
    ['a drift above 100 percent', 'schema_version: 1\nrepos:\n  a:\n    depth: 0\n    max_drift_percent: 101\n'],
    ['a drift of 0 percent', 'schema_version: 1\nrepos:\n  a:\n    depth: 0\n    max_drift_percent: 0\n'],
    ['an empty base ref', 'schema_version: 1\nrepos:\n  a:\n    depth: 0\n    base_ref: ""\n'],
    ['a repo name that is a path', 'schema_version: 1\nrepos:\n  ../escape:\n    depth: 0\n'],
    ['a repo named ..', 'schema_version: 1\nrepos:\n  "..":\n    depth: 0\n']
  ])('rejects %s with CONFIG_ERROR naming the file', async (_label, text) => {
    await writeConfig(text);
    await expect(readPoolConfig(root)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      details: { filePath: rootPaths(root).poolConfig, issues: expect.any(Array) }
    });
  });
});

describe('resolvePoolRepo and poolDriftLimit', () => {
  it('follows pool.yaml base_ref, then the registry base_ref, then main', () => {
    const registry = { source_preference: 'local-first' as const, read_only: false, base_ref: 'develop', local_path: '/x' };
    expect(resolvePoolRepo('a', { depth: 1, max_bytes: 9, base_ref: 'release' }, registry)).toEqual({
      repo: 'a',
      depth: 1,
      baseRef: 'release',
      maxBytes: 9,
      maxDriftPercent: 10
    });
    expect(resolvePoolRepo('a', { depth: 1, max_bytes: 9, max_drift_percent: 25 }, registry)).toMatchObject({
      baseRef: 'develop',
      maxDriftPercent: 25
    });
    expect(resolvePoolRepo('a', { depth: 0 }, undefined)).toEqual({ repo: 'a', depth: 0, baseRef: 'main', maxBytes: null, maxDriftPercent: 10 });
    expect(resolvePoolRepo('a', { depth: 0 }, { source_preference: 'local-first', read_only: false, local_path: '/x' }).baseRef).toBe('main');
  });

  it('allows a tenth of the tracked files by default and at least one path', () => {
    expect(poolDriftLimit(259_444, undefined)).toBe(25_944);
    expect(poolDriftLimit(259_444, 5)).toBe(12_972);
    expect(poolDriftLimit(20, 50)).toBe(10);
    expect(poolDriftLimit(0, undefined)).toBe(1);
    expect(poolDriftLimit(3, 10)).toBe(1);
  });
});

describe('parsePoolSize', () => {
  it.each([
    ['1048576', 1_048_576],
    ['64k', 64 * 1024],
    ['64KB', 64 * 1024],
    ['5 MiB', 5 * 1024 ** 2],
    ['80g', 80 * 1024 ** 3],
    ['1.5T', 1.5 * 1024 ** 4],
    [' 2gib ', 2 * 1024 ** 3],
    ['10b', 10]
  ])('reads %s', (text, bytes) => {
    expect(parsePoolSize(text)).toBe(bytes);
  });

  it.each(['', 'g', '0', '0.0001k', '-5g', '1.5.2g', '12x', '5 gigabytes', '99999999999999999999t'])('rejects %j', (text) => {
    expect(() => parsePoolSize(text)).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });
});

describe('assertPoolRepoName', () => {
  it('accepts registry style names and rejects anything that is not a plain directory name', () => {
    expect(() => assertPoolRepoName('mobile_app-2.0')).not.toThrow();
    for (const name of ['', '.', '..', 'a/b', 'a b', '../x']) {
      expect(() => assertPoolRepoName(name), name).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
    }
  });
});

describe('setPoolRepo', () => {
  it('creates, merges and resets entries and keeps the file valid', async () => {
    const created = await setPoolRepo(root, 'android', { depth: '2', maxSize: '80g', baseRef: 'release', maxDrift: '15' });
    expect(created.config).toEqual({ depth: 2, max_bytes: 80 * 1024 ** 3, base_ref: 'release', max_drift_percent: 15 });
    expect(created.configPath).toBe(rootPaths(root).poolConfig);

    // Only the given values change.
    const merged = await setPoolRepo(root, 'android', { depth: '1' });
    expect(merged.config).toEqual({ depth: 1, max_bytes: 80 * 1024 ** 3, base_ref: 'release', max_drift_percent: 15 });

    const reset = await setPoolRepo(root, 'android', { baseRef: 'default', maxDrift: 'default' });
    expect(reset.config).toEqual({ depth: 1, max_bytes: 80 * 1024 ** 3 });

    // A pool that is turned off keeps its other settings and needs no cap.
    expect((await setPoolRepo(root, 'android', { depth: '0' })).config.depth).toBe(0);
    expect((await setPoolRepo(root, 'ios', { maxSize: '10m' })).config).toEqual({ depth: 0, max_bytes: 10 * 1024 ** 2 });
    expect(Object.keys((await readPoolConfig(root)).repos).sort()).toEqual(['android', 'ios']);
  });

  it.each([
    ['no option at all', 'android', {}],
    ['a depth above 0 without a cap', 'android', { depth: '1' }],
    ['a depth beyond the limit', 'android', { depth: '9', maxSize: '1g' }],
    ['a negative depth', 'android', { depth: '-1', maxSize: '1g' }],
    ['a depth that is not a number', 'android', { depth: 'two', maxSize: '1g' }],
    ['a drift of 0', 'android', { maxDrift: '0' }],
    ['a drift of 101', 'android', { maxDrift: '101' }],
    ['a size that is not a size', 'android', { maxSize: 'lots' }],
    ['a repo name that is a path', '../x', { depth: '0' }]
  ])('rejects %s without writing the file', async (_label, repo, input) => {
    await expect(setPoolRepo(root, repo, input)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(fs.stat(rootPaths(root).poolConfig)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses to change a file that does not validate', async () => {
    await writeConfig('schema_version: 1\nrepos: {}\nextra: 1\n');
    await expect(setPoolRepo(root, 'android', { depth: '0' })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });
});
