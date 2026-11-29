import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hookInterpreter, planHooks, readHookConfig, reposWithHooksOff } from './hooks-config.js';
import { writeRegistry } from './registry.js';
import type { Manifest } from './types.js';

let base: string;
let root: string;
let configHome: string;
let repoRoot: string;
let manifest: Manifest;
let taskRoot: string;
const hook = { id: 'one', events: ['workspace.create.after'], enabled: true, script: 'scripts/run.sh', interpreter: '/bin/sh' };
async function config(hooks: unknown[] = [hook], extra: Record<string, unknown> = {}) {
  await fs.writeFile(path.join(repoRoot, '.chora/hooks.json'), JSON.stringify({ schema_version: 1, hooks, ...extra }));
}
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-hook-config-'));
  root = path.join(base, 'root'); taskRoot = path.join(base, 'task'); repoRoot = path.join(taskRoot, 'repos', 'one'); configHome = path.join(base, 'config');
  await fs.mkdir(path.join(repoRoot, '.chora'), { recursive: true });
  await fs.mkdir(path.join(repoRoot, 'scripts')); await fs.mkdir(configHome);
  await fs.writeFile(path.join(repoRoot, 'scripts/run.sh'), 'echo fixture');
  vi.stubEnv('CHORA_CONFIG_HOME', configHome);
  manifest = { schema_version: 3, task: { id: 'abc', slug: 'fixture', workspace_name: null, created_at: '2026-09-12T00:00:00Z' }, defaults: { freshness_window_seconds: 300 },
    repos: { one: { source: { canonical: 'local:one', value: repoRoot, type: 'local_path', preference: 'local-first', git_url: null, local_path: repoRoot }, cache: path.join(base, 'mirror'),
      path: 'repos/one', base_ref: 'main', base_ref_resolved_sha: null, task_branch: 'task/test', read_only: false, runtime: { checkout: { type: 'full' }, materialization: { type: 'worktree' } }, fetch: { last_at: null, last_status: 'unfetched' } } } };
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(base, { recursive: true, force: true }); });

describe('strict two-scope Hook configuration', () => {
  it('has no config defaults, applies safe field defaults, and rejects unknown configuration fields', async () => {
    expect(await readHookConfig(repoRoot, 'repo')).toBeNull();
    expect(await reposWithHooksOff(root)).toEqual(new Set());
    await config([{ id: 'one', events: ['workspace.create.after'], script: 'scripts/run.sh', interpreter: '/bin/sh' }]);
    const parsed = (await readHookConfig(repoRoot, 'repo'))!;
    expect(parsed.hooks[0]).toMatchObject({ enabled: false, args: [], resources: [], mode: 'sync', cwd: 'snapshot', timeout_ms: 300000, on_failure: 'block' });
    expect((await planHooks(root, taskRoot, manifest, 'workspace.create.after'))[0].reason).toBe('disabled');
    expect(await planHooks(root, taskRoot, manifest, 'workspace.create.before')).toEqual([]);
    expect(await planHooks(root, taskRoot, manifest, 'workspace.repos.added', { repos: [] })).toEqual([]);
    await config([hook], { filters: ['*'] });
    await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('Invalid lifecycle');
    for (const definition of [
      { ...hook, unknown: true }, { ...hook, script: '../outside' }, { ...hook, script: '/outside' },
      { ...hook, script: 'C:escape' }, { ...hook, script: 'scripts//run.sh' }, { ...hook, script: 'scripts/./run.sh' },
      { ...hook, script: 'scripts\\run.sh' }, { ...hook, args: 'shell string' }, { ...hook, args: ['NUL\0'] },
      { ...hook, events: ['http'] }, { ...hook, events: [] }, { ...hook, timeout_ms: 0 }, { ...hook, timeout_ms: 86_400_001 },
      { ...hook, resources: ['../outside'] }, { ...hook, mode: 'background' }, { ...hook, id: '../id' }
    ]) {
      await config([definition]); await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('Invalid lifecycle');
    }
  });

  it('enforces unique IDs/events and real materialization stages', async () => {
    await config([hook, hook]); await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('Duplicate');
    await config([{ ...hook, events: ['workspace.create.after', 'workspace.create.after'] }]);
    await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('Duplicate');
    await config([{ ...hook, events: ['workspace.create.before'] }]); await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('unavailable before');
    for (const event of ['workspace.destroy.before', 'workspace.destroy.after', 'workspace.operation.failed']) {
      await config([{ ...hook, events: [event], cwd: 'repo' }]); await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('snapshot cwd');
    }
    await fs.writeFile(path.join(configHome, 'scripts.sh'), 'exit 0');
    await fs.writeFile(path.join(configHome, 'hooks.json'), JSON.stringify({ schema_version: 1, hooks: [{ ...hook, cwd: 'repo', script: 'scripts.sh' }] }));
    await expect(readHookConfig(configHome, 'global')).rejects.toThrow('snapshot cwd');
  });

  it('validates resources, executable mode, and digest including declared files and permission bits', async () => {
    await config([{ ...hook, interpreter: undefined }]);
    await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('not executable');
    await fs.chmod(path.join(repoRoot, 'scripts/run.sh'), 0o755);
    await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('shebang');
    await fs.writeFile(path.join(repoRoot, 'scripts/run.sh'), '#!/bin/sh\necho fixture');
    await fs.writeFile(path.join(repoRoot, 'scripts/data.txt'), 'data');
    await config([{ ...hook, interpreter: undefined, resources: ['scripts/data.txt', 'scripts/run.sh'] }]);
    const first = (await readHookConfig(repoRoot, 'repo'))!;
    expect(first.files).toHaveLength(3);
    expect(await hookInterpreter(first.hooks[0])).toBe(await fs.realpath('/bin/sh'));
    expect(await hookInterpreter({ ...first.hooks[0], type: 'script', script: 'scripts/run.sh', args: [], interpreter: undefined })).toBeNull();
    await fs.chmod(path.join(repoRoot, 'scripts/data.txt'), 0o600);
    expect((await readHookConfig(repoRoot, 'repo'))!.digest).not.toBe(first.digest);
    await config([{ ...hook, resources: ['scripts'] }]);
    await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('regular files');
    await config([{ ...hook, resources: ['missing.txt'] }]);
    await expect(readHookConfig(repoRoot, 'repo')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects symlinked configs, base directories, resource ancestors, and resource files', async () => {
    await config();
    const linkedRepo = path.join(base, 'linked'); await fs.symlink(repoRoot, linkedRepo);
    await expect(readHookConfig(linkedRepo, 'repo')).rejects.toThrow('real directory');
    const cfg = path.join(repoRoot, '.chora/hooks.json'); await fs.rename(cfg, path.join(base, 'config.json')); await fs.symlink(path.join(base, 'config.json'), cfg);
    await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('symlinks');
    await fs.unlink(cfg); await config();
    await fs.rename(path.join(repoRoot, 'scripts'), path.join(base, 'scripts'));
    await fs.symlink(path.join(base, 'scripts'), path.join(repoRoot, 'scripts'));
    await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('symlinks');
    await fs.unlink(path.join(repoRoot, 'scripts')); await fs.rename(path.join(base, 'scripts'), path.join(repoRoot, 'scripts'));
    await fs.rename(path.join(repoRoot, 'scripts/run.sh'), path.join(base, 'script.sh'));
    await fs.symlink(path.join(base, 'script.sh'), path.join(repoRoot, 'scripts/run.sh'));
    await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('symlinks');
  });

  it('does not treat read errors as missing configuration and refuses missing interpreters only for executable plans', async () => {
    await config([{ ...hook, enabled: false, interpreter: 'chora-fixture-missing-interpreter' }]);
    expect((await planHooks(root, taskRoot, manifest, 'workspace.create.after'))[0]).toMatchObject({ reason: 'disabled', interpreterPath: null });
    await config([{ ...hook, interpreter: 'chora-fixture-missing-interpreter' }]);
    await expect(planHooks(root, taskRoot, manifest, 'workspace.create.after')).rejects.toThrow('interpreter is unavailable');
    await writeRegistry(root, { repos: { one: { local_path: repoRoot, source_preference: 'local-first', read_only: false, hooks: false } } });
    expect(await planHooks(root, taskRoot, manifest, 'workspace.create.after')).toEqual([]);
    await writeRegistry(root, { repos: {} });
    await config([{ ...hook, interpreter: './tool' }]);
    await expect(planHooks(root, taskRoot, manifest, 'workspace.create.after')).rejects.toThrow('PATH name or absolute');
    const stat = vi.spyOn(fs, 'lstat').mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    await expect(readHookConfig(repoRoot, 'repo')).rejects.toThrow('permission denied'); stat.mockRestore();
  });
});
