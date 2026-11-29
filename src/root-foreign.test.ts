import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import { DEFAULT_IDENTITY, type ProductIdentity } from './identity.js';
import { hookStore, listHookRuns } from './hooks-store.js';
import { guardedRoot, rootPaths, rootStorage } from './paths.js';
import { runCli } from './testing/index.js';

// A root that belongs to another product (here `old-tool`) must not be taken over: the core refuses it.
const temporaries: string[] = [];
async function temp(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'root-foreign-'));
  temporaries.push(directory);
  return directory;
}
async function foreignRoot(files = ['config.yaml', 'repos.yaml']): Promise<string> {
  const root = await temp();
  await fs.mkdir(path.join(root, '.old-tool'));
  for (const file of files) await fs.writeFile(path.join(root, '.old-tool', file), 'x: 1\n');
  return root;
}

beforeEach(() => resetDistribution());
afterEach(async () => {
  resetDistribution();
  for (const directory of temporaries.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

describe('a root of another product', () => {
  it('is refused with an error that names the other directory and the way out', async () => {
    const root = await foreignRoot();
    expect(() => rootStorage(root)).toThrow(expect.objectContaining({
      code: 'VALIDATION_ERROR',
      message: `The agent root ${root} belongs to another product: it has .old-tool/ and no .chora/.`,
      hint: expect.stringContaining('omit --root to use the default root ~/chora'),
      details: { root, foreignConfigDir: '.old-tool' }
    }));
    expect(() => rootPaths(root)).toThrow('belongs to another product');
  });

  it('is refused by the Hook store and by the guarded root even when a caller bypasses the command layer', async () => {
    const root = await foreignRoot();
    expect(() => hookStore(root)).toThrow('belongs to another product');
    await expect(listHookRuns(root)).rejects.toThrow('belongs to another product');
    expect(() => guardedRoot(root)).toThrow('belongs to another product');
    expect(guardedRoot(await temp())).toMatch(/root-foreign-/);
    expect(await fs.readdir(root)).toEqual(['.old-tool']);
  });

  it('is refused by init without writing anything into it', async () => {
    const root = await foreignRoot();
    const before = (await fs.readdir(root, { recursive: true })).sort();
    const result = await runCli(['--json', 'init'], { root });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect((await fs.readdir(root, { recursive: true })).sort()).toEqual(before);
  });

  it('is refused by every command that reads the root, doctor repair included', async () => {
    const root = await foreignRoot();
    for (const args of [['ls'], ['doctor', 'some-task', '--repair', '--execute'], ['config', 'show']]) {
      const result = await runCli(['--json', ...args], { root });
      expect(result.exitCode, args.join(' ')).toBe(1);
    }
    expect((await fs.readdir(root)).sort()).toEqual(['.old-tool']);
  });

  it('is a hidden directory with a config.yaml and a repos.yaml, whatever else it holds', async () => {
    for (const files of [['config.yaml', 'repos.yaml'], ['config.yaml', 'repos.yaml', 'plugins.yaml']]) {
      const root = await foreignRoot(files);
      expect(() => rootStorage(root)).toThrow('belongs to another product');
    }
  });

  it('is not a hidden directory with only a config.yaml (a tool directory such as .continue), a plain file or a visible directory', async () => {
    for (const files of [[], ['config.yaml'], ['repos.yaml'], ['config.yml'], ['config']]) {
      expect(rootStorage(await foreignRoot(files)).slug).toBe('chora');
    }
    const root = await temp();
    await fs.writeFile(path.join(root, '.old-tool'), 'file');
    await fs.mkdir(path.join(root, 'visible'));
    await fs.mkdir(path.join(root, 'visible-config'));
    await fs.writeFile(path.join(root, 'visible-config', 'config.yaml'), 'x: 1\n');
    expect(rootStorage(root).slug).toBe('chora');
  });

  it('is not mistaken for the directories tools keep in a project or home directory', async () => {
    const root = await temp();
    await fs.mkdir(path.join(root, '.git'));
    await fs.writeFile(path.join(root, '.git', 'config'), '[core]\n');
    for (const directory of ['.claude', '.vscode', '.cursor', '.github', '.idea', '.codex']) {
      await fs.mkdir(path.join(root, directory));
      await fs.writeFile(path.join(root, directory, 'settings.json'), '{}\n');
    }
    await fs.writeFile(path.join(root, '.github', 'config.yml'), 'x: 1\n');
    expect(rootStorage(root).slug).toBe('chora');
  });

  it('does not make a root ambiguous when the other hidden directory has only a config.yaml', async () => {
    const root = await foreignRoot(['config.yaml']);
    await fs.mkdir(path.join(root, '.chora'));
    expect(rootStorage(root).slug).toBe('chora');
  });

  it('does not affect new roots, missing roots and own roots', async () => {
    expect(rootStorage(await temp()).slug).toBe('chora');
    expect(rootStorage(path.join(await temp(), 'missing')).slug).toBe('chora');
    const own = await temp();
    await fs.mkdir(path.join(own, '.chora'));
    expect(rootStorage(own).slug).toBe('chora');
  });

  it('is refused as ambiguous when the own config directory sits next to another one, naming both and the way out', async () => {
    const root = await foreignRoot();
    await fs.mkdir(path.join(root, '.chora'));
    expect(() => rootStorage(root)).toThrow(expect.objectContaining({
      code: 'VALIDATION_ERROR',
      message: `The agent root ${root} is ambiguous: it has both .chora/ and .old-tool/, the config directory of another product.`,
      hint: expect.stringMatching(/move it out of the root.*--root <new directory> init/),
      details: { root, configDir: '.chora', foreignConfigDir: '.old-tool' }
    }));
    expect(() => rootPaths(root)).toThrow('is ambiguous');
    const result = await runCli(['--json', 'ls'], { root });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: expect.stringContaining('ambiguous') } });
    await fs.rename(path.join(root, '.old-tool'), path.join(await temp(), '.old-tool'));
    expect(rootStorage(root).slug).toBe('chora');
  });

  it('is ambiguous for an identity that reads an earlier name too, when that name and another product both have a directory', async () => {
    setDistribution({ identity: { ...DEFAULT_IDENTITY, legacyNames: ['older'] } });
    const root = await foreignRoot();
    await fs.mkdir(path.join(root, '.older'));
    expect(() => rootStorage(root)).toThrow(expect.objectContaining({ details: { root, configDir: '.older', foreignConfigDir: '.old-tool' } }));
  });

  it('does not apply to an earlier name the identity still reads', async () => {
    const identity: ProductIdentity = { ...DEFAULT_IDENTITY, legacyNames: ['old-tool'] };
    setDistribution({ identity });
    expect(rootStorage(await foreignRoot()).slug).toBe('old-tool');
  });

  it('is refused the same way for a distribution with another name, naming that product', async () => {
    setDistribution({ identity: { name: 'other', displayName: 'Other', packageName: 'other', legacyNames: [], defaultRoot: '~/code/other' } });
    const root = await foreignRoot();
    expect(() => rootStorage(root)).toThrow(expect.objectContaining({ hint: expect.stringContaining('omit --root to use the default root ~/code/other') }));
  });
});
