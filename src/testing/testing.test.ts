import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fakeCheckoutProvider, fakePlugin, git, jsonSchemaDirectory, makeSourceRepo, makeTempDir, makeTestRoot, removeTemporaries, resetTestDistribution, runCli,
  useFakeCheckoutProvider, writeExecutable, type ManifestRepo
} from './index.js';
import { getPluginRegistry } from '../plugins.js';

afterEach(async () => {
  vi.unstubAllEnvs();
  resetTestDistribution();
  await removeTemporaries();
});

describe('@reunion-labs/chora/testing', () => {
  it('creates and removes temporary directories, roots, sources and executables', async () => {
    const directory = await makeTempDir('testing-helper-');
    expect(path.basename(directory)).toMatch(/^testing-helper-/);
    const { root, sources } = await makeTestRoot();
    expect(await fs.readdir(root)).toContain('tasks');
    const repo = await makeSourceRepo(sources, 'repo-a');
    expect((await fs.readFile(path.join(repo, 'README.md'), 'utf8'))).toBe('# repo-a\n');
    const plain = await writeExecutable(directory, 'plain', 'echo plain');
    const shebang = await writeExecutable(path.join(directory, 'bin'), 'custom', '#!/bin/sh\necho custom\n');
    expect(await fs.readFile(plain, 'utf8')).toBe('#!/usr/bin/env bash\necho plain');
    expect(await fs.readFile(shebang, 'utf8')).toBe('#!/bin/sh\necho custom\n');
    expect((await fs.stat(plain)).mode & 0o111).not.toBe(0);
    await removeTemporaries();
    await expect(fs.access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('runs the CLI in-process with a root, a name and no auto-update, capturing output and the exit code', async () => {
    const { root } = await makeTestRoot();
    const listed = await runCli(['--json', 'plugins', 'list'], { root });
    expect(listed.exitCode).toBe(0);
    expect(JSON.parse(listed.stdout)).toMatchObject({ ok: true, command: 'plugins list', data: { plugins: [] } });
    const failed = await runCli(['--json', 'status', 'nobody'], { root, name: 'chora' });
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).not.toBe('');
    // Without a root option the root comes from the environment, as for any CLI run.
    vi.stubEnv('CHORA_ROOT', root);
    const fromEnvironment = await runCli(['--json', 'plugins', 'list']);
    expect(fromEnvironment.exitCode).toBe(0);
  });

  it('points at the core JSON Schemas', async () => {
    expect(await fs.readdir(jsonSchemaDirectory())).toContain('status-result.schema.json');
  });

  it('loads and drops the fake checkout provider as a bundled plugin', () => {
    // `restore` describes a standalone clone, so a provider that uses the mirror cannot have it.
    useFakeCheckoutProvider({ usesMirror: true, restore: undefined });
    expect(getPluginRegistry().plugins.map((plugin) => [plugin.name, plugin.checkoutProviders?.map((provider) => provider.type)])).toEqual([['fake-checkout', ['fake']]]);
    expect(getPluginRegistry().plugins[0].checkoutProviders![0].usesMirror).toBe(true);
    resetTestDistribution();
    expect(getPluginRegistry().plugins).toEqual([]);
  });
});

describe('the fake checkout provider', () => {
  const provider = fakeCheckoutProvider();

  it('reads, normalizes, merges and compares plans, tolerating damaged runtime data', () => {
    expect(provider.readPlan(undefined)).toEqual({ type: 'fake', selectors: [] });
    expect(provider.readPlan({ selectors: ['a', 1, 'b'] })).toEqual({ type: 'fake', selectors: ['a', 'b'] });
    expect(provider.readPlan({ selectors: 'a' })).toEqual({ type: 'fake', selectors: [] });
    expect(provider.normalize({ type: 'fake', selectors: ['a', 'a', 'b'] })).toEqual({ type: 'fake', selectors: ['a', 'b'] });
    const target = { type: 'fake', selectors: ['a'] };
    provider.merge(target, { type: 'fake', selectors: ['a', 'b'] });
    expect(target.selectors).toEqual(['a', 'b']);
    expect(provider.equals(target, { type: 'fake', selectors: ['a', 'b'] })).toBe(true);
    expect(provider.equals(target, { type: 'fake', selectors: ['b', 'a'] })).toBe(false);
    expect(provider.buildRuntime(target)).toEqual({ selectors: ['a', 'b'] });
  });

  it('describes its repos in task files and selects the existing directories for Hooks', async () => {
    const repo = { runtime: { fake: { selectors: ['a', 'missing'] } } } as never;
    expect(provider.contextLines(repo)).toEqual(['  - Fake Selectors: a, missing']);
    expect(provider.contextLines({ runtime: {} } as never)).toEqual(['  - Fake Selectors: None']);
    const base = await makeTempDir('fake-hooks-');
    await fs.mkdir(path.join(base, 'a'));
    await expect(provider.hookDirectories(base, repo)).resolves.toEqual(['a']);
  });

  it('recreates a standalone clone for restore-repo: a clone of the base ref with the recorded selection, and a branch checked out at a commit', async () => {
    const parent = await makeTempDir('fake-restore-');
    const source = await makeSourceRepo(parent, 'source');
    const repo = { base_ref: 'main', source: { git_url: source }, runtime: { fake: { selectors: ['pkg-a', 'pkg-b'] } } } as unknown as ManifestRepo;
    const restore = provider.restore!;
    expect(restore.cloneStep(repo)).toBe('Clone main and apply the recorded fake selection.');
    expect(restore.label).toBe('Fake');

    const repoPath = path.join(parent, 'clone');
    restore.clone({ repoName: 'source', repo, repoPath });
    expect(git(['config', '--get', 'core.fakeSelection'], repoPath).stdout.trim()).toBe('pkg-a,pkg-b');
    expect(git(['branch', '--show-current'], repoPath).stdout.trim()).toBe('main');
    expect(git(['for-each-ref', '--format=%(refname)', 'refs/heads'], repoPath).stdout.trim()).toBe('refs/heads/main');
    expect(provider.isHealthy({ repoName: 'source', repo, repoPath })).toBe(true);

    const sha = git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
    restore.checkoutBranch({ repoName: 'source', repo, repoPath }, 'task/feature', sha);
    expect(git(['branch', '--show-current'], repoPath).stdout.trim()).toBe('task/feature');
    expect(git(['rev-parse', 'task/feature'], repoPath).stdout.trim()).toBe(sha);
    // checkout -B moves a branch that exists already.
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.local', 'commit', '-q', '--allow-empty', '-m', 'next'], repoPath);
    restore.checkoutBranch({ repoName: 'source', repo, repoPath }, 'task/feature', sha);
    expect(git(['rev-parse', 'HEAD'], repoPath).stdout.trim()).toBe(sha);
  });

  it('leaves the restore block out when an override removes it, as a provider that does not support remove-repo and restore-repo', () => {
    expect(fakeCheckoutProvider({ restore: undefined }).restore).toBeUndefined();
    const replaced = { cloneStep: () => 'step', clone: () => undefined, checkoutBranch: () => undefined };
    expect(fakeCheckoutProvider({ restore: replaced }).restore).toBe(replaced);
  });

  it('wraps a fake plugin around any parts, with version 1.0.0 unless overridden', () => {
    expect(fakePlugin('p')).toEqual({ apiVersion: 1, name: 'p', version: '1.0.0' });
    expect(fakePlugin('p', { version: '2.0.0', coreRange: '>=4' })).toMatchObject({ version: '2.0.0', coreRange: '>=4' });
  });
});
