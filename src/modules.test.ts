import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { unexpectedError } from './errors.js';
import { copyInto, dirSize, readJson, readYaml, removePath, removeTree, writeJson, writeYaml } from './fsutil.js';
import { initRoot } from './init.js';
import { resetDistribution } from './distribution.js';
import { useFakeCheckoutProvider } from './testing/index.js';
import { readManifest, resolveRepoPath, taskBranch, writeManifest } from './manifest.js';
import { defaultRoot, expandHome, resolveRoot, rootPaths, slugify } from './paths.js';
import { addRepo, readRegistry, requireRepo, resolveRepoSource, scanRepos, writeRegistry } from './registry.js';
import { run } from './shell.js';
import { codexAppNewThreadUrl, renderTaskFiles, workspaceFileName } from './templates.js';
import { resolveTask } from './task-resolver.js';
import type { Manifest, RepoRegistryEntry } from './types.js';

async function makeRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  run('git', ['init', '-b', 'main'], { cwd: repo, allowFailure: true });
  run('git', ['config', 'user.email', 'test@example.local'], { cwd: repo });
  run('git', ['config', 'user.name', 'Chora Module Test'], { cwd: repo });
  run('git', ['add', '.'], { cwd: repo });
  run('git', ['commit', '-m', 'init'], { cwd: repo });
  return repo;
}

function localSource(source: string) {
  return {
    canonical: source,
    value: source,
    type: 'local_path' as const,
    preference: 'local-first' as const,
    git_url: null,
    local_path: source
  };
}

function entry(overrides: Partial<RepoRegistryEntry> = {}): RepoRegistryEntry {
  return { source_preference: 'local-first', read_only: false, ...overrides };
}

function manifestFor(_taskRoot: string, id: string, repoNames: string[] = []): Manifest {
  return {
    schema_version: 3,
    task: {
      id,
      slug: id,
      workspace_name: null,
      created_at: '2026-05-25T00:00:00.000Z'
    },
    defaults: {
      freshness_window_seconds: 300
    },
    repos: Object.fromEntries(
      repoNames.map((name) => [
        name,
        {
          source: localSource(`/tmp/${name}`),
          cache: `/tmp/cache/${name}.git`,
          path: `repos/${name}`,
          base_ref: 'main',
          base_ref_resolved_sha: null,
          task_branch: taskBranch('slug', name, id),
          read_only: false,
          runtime: {
            checkout: { type: 'full' },
            materialization: { type: 'worktree' }
          },
          fetch: {
            last_at: null,
            last_status: 'unknown'
          }
        }
      ])
    )
  };
}

// Root ignores directory modes, so real permission failures cannot be provoked.
const runningAsRoot = process.getuid?.() === 0;

describe('filesystem, path, and shell utilities', () => {
  it('handles fallback reads, directory sizing, copying, and removal', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-modules-'));
    const missingJson = await readJson(path.join(root, 'missing.json'), { fallback: true });
    const missingYaml = await readYaml(path.join(root, 'missing.yaml'), { fallback: true });
    expect(missingJson).toEqual({ fallback: true });
    expect(missingYaml).toEqual({ fallback: true });

    await writeJson(path.join(root, 'data', 'value.json'), { ok: true });
    await writeYaml(path.join(root, 'data', 'empty.yaml'), null);
    expect(await readJson(path.join(root, 'data', 'value.json'), {})).toEqual({ ok: true });
    expect(await readYaml(path.join(root, 'data', 'empty.yaml'), { fallback: true })).toEqual({ fallback: true });

    expect(await dirSize(path.join(root, 'missing-dir'))).toBe(0);
    const filePath = path.join(root, 'size.txt');
    await fs.writeFile(filePath, '12345');
    expect(await dirSize(filePath)).toBe(5);
    await fs.mkdir(path.join(root, 'nested'), { recursive: true });
    await fs.writeFile(path.join(root, 'nested', 'a.txt'), 'aa');
    await fs.writeFile(path.join(root, 'nested', 'b.txt'), 'bbb');
    expect(await dirSize(path.join(root, 'nested'))).toBe(5);

    await copyInto(path.join(root, 'nested'), path.join(root, 'copied'));
    await expect(fs.readFile(path.join(root, 'copied', 'a.txt'), 'utf8')).resolves.toBe('aa');
    await removePath(path.join(root, 'copied'));
    await expect(fs.access(path.join(root, 'copied'))).rejects.toBeTruthy();
  });

  it.skipIf(runningAsRoot)('removeTree removes nested read-only directories without following a symlink out of the tree', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remove-tree-'));
    const outside = path.join(root, 'outside');
    const tree = path.join(root, 'tree');
    const locked = path.join(tree, 'locked');
    const inner = path.join(locked, 'inner');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'keep.txt'), 'keep');
    await fs.mkdir(inner, { recursive: true });
    await fs.writeFile(path.join(tree, 'top.txt'), 'top');
    await fs.writeFile(path.join(locked, 'file.txt'), 'file');
    await fs.writeFile(path.join(inner, 'deep.txt'), 'deep');
    await fs.symlink(outside, path.join(inner, 'outside-link'));
    await fs.chmod(inner, 0o555);
    await fs.chmod(locked, 0o555);
    await fs.chmod(outside, 0o555);
    const rootMode = (await fs.stat(root)).mode;
    const rm = vi.spyOn(fs, 'rm');
    try {
      await removeTree(tree);
      expect(rm).toHaveBeenCalledTimes(2);
      await expect(fs.lstat(tree)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await fs.stat(outside)).mode & 0o7777).toBe(0o555);
      await expect(fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).resolves.toBe('keep');
      expect((await fs.stat(root)).mode).toBe(rootMode);
    } finally {
      rm.mockRestore();
      for (const dir of [outside, locked, inner]) {
        await fs.chmod(dir, 0o755).catch(() => undefined);
      }
    }
  });

  it('removeTree retries after EACCES by making each directory owner-writable and skipping files and symlinks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remove-tree-'));
    const outside = path.join(root, 'outside');
    const tree = path.join(root, 'tree');
    const sticky = path.join(tree, 'sticky');
    const sealed = path.join(sticky, 'sealed');
    await fs.mkdir(outside);
    await fs.mkdir(sealed, { recursive: true });
    await fs.writeFile(path.join(tree, 'top.txt'), 'top');
    await fs.writeFile(path.join(sealed, 'deep.txt'), 'deep');
    await fs.symlink(outside, path.join(tree, 'outside-link'));
    await fs.chmod(sealed, 0o000);
    await fs.chmod(sticky, 0o1555);
    await fs.chmod(tree, 0o550);
    await fs.chmod(outside, 0o555);
    const denied = Object.assign(new Error(`EACCES: permission denied, unlink '${path.join(sealed, 'deep.txt')}'`), { code: 'EACCES' });
    const rm = vi.spyOn(fs, 'rm').mockRejectedValueOnce(denied);
    const chmod = vi.spyOn(fs, 'chmod');
    try {
      await removeTree(tree);
      expect(rm).toHaveBeenCalledTimes(2);
      expect(chmod.mock.calls).toEqual([
        [tree, 0o750],
        [sticky, 0o1755],
        [sealed, 0o700]
      ]);
      await expect(fs.lstat(tree)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await fs.stat(outside)).mode & 0o7777).toBe(0o555);
    } finally {
      rm.mockRestore();
      chmod.mockRestore();
      await fs.chmod(outside, 0o755);
    }
  });

  it('removeTree rethrows a failure other than EACCES without chmodding or retrying', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remove-tree-'));
    const tree = path.join(root, 'tree');
    await fs.mkdir(tree);
    await fs.writeFile(path.join(tree, 'file.txt'), 'file');
    const busy = Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${tree}'`), { code: 'EBUSY' });
    const rm = vi.spyOn(fs, 'rm').mockRejectedValueOnce(busy);
    const chmod = vi.spyOn(fs, 'chmod');
    try {
      await expect(removeTree(tree)).rejects.toBe(busy);
      expect(rm).toHaveBeenCalledTimes(1);
      expect(chmod).not.toHaveBeenCalled();
      await expect(fs.readFile(path.join(tree, 'file.txt'), 'utf8')).resolves.toBe('file');
    } finally {
      rm.mockRestore();
      chmod.mockRestore();
    }
  });

  it.skipIf(runningAsRoot)('removeTree rethrows EACCES for a file in a read-only directory and leaves that directory unchanged', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remove-tree-'));
    const parent = path.join(root, 'locked');
    const file = path.join(parent, 'file.txt');
    await fs.mkdir(parent);
    await fs.writeFile(file, 'file');
    await fs.chmod(parent, 0o555);
    const rm = vi.spyOn(fs, 'rm');
    const chmod = vi.spyOn(fs, 'chmod');
    try {
      await expect(removeTree(file)).rejects.toMatchObject({ code: 'EACCES' });
      expect(rm).toHaveBeenCalledTimes(2);
      expect(chmod).not.toHaveBeenCalled();
      expect((await fs.stat(parent)).mode & 0o7777).toBe(0o555);
      await expect(fs.readFile(file, 'utf8')).resolves.toBe('file');
    } finally {
      rm.mockRestore();
      chmod.mockRestore();
      await fs.chmod(parent, 0o755);
    }
  });

  it('counts a hard-linked file once across dirSize calls that share a seen set', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-modules-'));
    await fs.mkdir(path.join(root, 'tree', 'nested'), { recursive: true });
    await fs.writeFile(path.join(root, 'tree', 'data.txt'), '12345');
    await fs.writeFile(path.join(root, 'tree', 'other.txt'), 'abc');
    await fs.link(path.join(root, 'tree', 'data.txt'), path.join(root, 'tree', 'nested', 'same.txt'));
    await fs.link(path.join(root, 'tree', 'data.txt'), path.join(root, 'outside.txt'));
    expect(await dirSize(path.join(root, 'tree'))).toBe(13);
    expect(await dirSize(path.join(root, 'outside.txt'))).toBe(5);
    expect(await dirSize(path.join(root, 'tree'), new Set())).toBe(8);
    const seen = new Set<string>();
    expect(await dirSize(path.join(root, 'outside.txt'), seen)).toBe(5);
    expect(await dirSize(path.join(root, 'tree'), seen)).toBe(3);
    expect(await dirSize(path.join(root, 'outside.txt'), seen)).toBe(0);
    expect(seen.size).toBe(2);
    await removePath(root);
  });

  it('expands roots and slugifies unsafe names', () => {
    const oldRoot = process.env.CHORA_ROOT;
    process.env.CHORA_ROOT = '/tmp/chora-env-root';
    try {
      expect(expandHome('~')).toBe(os.homedir());
      expect(expandHome('~/project')).toBe(path.join(os.homedir(), 'project'));
      expect(expandHome('/tmp/project')).toBe('/tmp/project');
      expect(defaultRoot()).toBe(path.join(os.homedir(), 'chora'));
      expect(resolveRoot()).toBe('/tmp/chora-env-root');
      expect(resolveRoot('~/explicit')).toBe(path.join(os.homedir(), 'explicit'));
      delete process.env.CHORA_ROOT;
      expect(resolveRoot()).toBe(defaultRoot());
      expect(rootPaths('/tmp/root')).toMatchObject({ mirrors: '/tmp/root/cache/mirrors' });
      expect(slugify('  Hello, Task!!  ')).toBe('hello-task');
      expect(slugify('***')).toBe('task');
    } finally {
      if (oldRoot === undefined) {
        delete process.env.CHORA_ROOT;
      } else {
        process.env.CHORA_ROOT = oldRoot;
      }
    }
  });

  it('returns process output and raises rich shell failures', () => {
    expect(run(process.execPath, ['-e', 'console.log("ok")']).stdout.trim()).toBe('ok');
    expect(run(process.execPath, ['-e', 'process.exit(7)'], { allowFailure: true }).status).toBe(7);
    expect(run('/definitely/not/a/command', [], { allowFailure: true }).stderr).toContain('spawn');
    expect(() => run(process.execPath, ['-e', 'process.stderr.write("bad"); process.exit(2)'])).toThrowError(
      expect.objectContaining({ code: 'GIT_CACHE_ERROR' })
    );
    expect(() => run(process.execPath, ['-e', 'process.stdout.write("stdout failure"); process.exit(2)'])).toThrowError(
      expect.objectContaining({ hint: 'stdout failure' })
    );
    expect(unexpectedError('surprise')).toMatchObject({ code: 'UNEXPECTED_ERROR', exitCode: 5 });
  });
});

describe('manifest and registry boundaries', () => {
  afterEach(() => resetDistribution());

  it('validates manifest paths and resolves repo paths safely', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-manifest-'));
    const taskRoot = path.join(root, 'tasks', 'task-demo-1');
    const manifest = manifestFor(taskRoot, 'demo', ['repo-a']);

    await expect(readManifest(taskRoot)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await writeManifest(taskRoot, manifest);
    await expect(readManifest(taskRoot)).resolves.toMatchObject({ task: { id: 'demo' } });
    const missingWorkspaceName = structuredClone(manifest) as unknown as Record<string, unknown>;
    delete (missingWorkspaceName.task as Record<string, unknown>).workspace_name;
    await fs.writeFile(path.join(taskRoot, 'context', 'manifest.yaml'), YAML.stringify(missingWorkspaceName));
    await expect(readManifest(taskRoot)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await writeManifest(taskRoot, manifest);
    const manifestWithRemote = structuredClone(manifest) as unknown as Record<string, unknown>;
    ((manifestWithRemote.repos as Record<string, Record<string, unknown>>)['repo-a']).remote = '/tmp/legacy-repo-a';
    await fs.writeFile(path.join(taskRoot, 'context', 'manifest.yaml'), YAML.stringify(manifestWithRemote));
    await expect(readManifest(taskRoot)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await writeManifest(taskRoot, manifest);
    expect(resolveRepoPath(taskRoot, 'repos/repo-a')).toBe(path.join(taskRoot, 'repos', 'repo-a'));
    expect(() => resolveRepoPath(taskRoot, '../outside')).toThrowError(expect.objectContaining({ code: 'CONFIG_ERROR' }));
    expect(() => resolveRepoPath(taskRoot, 'repos')).toThrowError(expect.objectContaining({ code: 'CONFIG_ERROR' }));
    expect(() => resolveRepoPath(taskRoot, path.join(root, 'other'))).toThrowError(expect.objectContaining({ code: 'CONFIG_ERROR' }));

    manifest.repos['repo-a'].path = '/tmp/repo-a';
    await expect(writeManifest(taskRoot, manifest)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('reads, writes, requires, and scans registry entries', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-registry-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-registry-src-'));
    await expect(scanRepos(root, path.join(sources, 'missing'), false)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });

    await fs.writeFile(path.join(sources, 'file.txt'), 'skip me');
    await fs.mkdir(path.join(sources, 'not-a-repo'));
    const repoA = await makeRepo(sources, 'repo-a');
    const repoB = await makeRepo(sources, 'repo-b');
    run('git', ['remote', 'add', 'origin', 'https://example.test/repo-b.git'], { cwd: repoB });
    run('git', ['checkout', '-b', 'develop'], { cwd: repoB });
    run('git', ['update-ref', 'refs/remotes/origin/develop', 'HEAD'], { cwd: repoB });
    run('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop'], { cwd: repoB });
    const repoC = await makeRepo(sources, 'repo-c');
    run('git', ['checkout', '--detach', 'HEAD'], { cwd: repoC });

    const dryScan = await scanRepos(root, sources, false);
    expect(dryScan.scanned['repo-a']).toMatchObject({ local_path: repoA, base_ref: 'main' });
    expect(dryScan.scanned['repo-b']).toMatchObject({
      local_path: repoB,
      git_url: 'https://example.test/repo-b.git',
      base_ref: 'develop'
    });
    expect(dryScan.scanned['repo-c']).toMatchObject({ base_ref: 'main' });
    expect(dryScan.registry).toBeUndefined();

    const initRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-init-root-'));
    await expect(initRoot(initRootDir, { repoDir: sources })).resolves.toMatchObject({
      registeredRepos: ['repo-a', 'repo-b', 'repo-c']
    });

    await writeRegistry(root, { repos: { existing: entry({ local_path: '/existing' }) } });
    const written = await scanRepos(root, sources, true);
    expect(written.registry?.repos).toHaveProperty('existing');
    expect(await readRegistry(root)).toHaveProperty('repos.repo-a');
    expect(requireRepo(written.registry!, 'repo-a')).toMatchObject({ local_path: repoA });
    expect(() => requireRepo({ repos: {} }, 'missing')).toThrowError(expect.objectContaining({ code: 'CONFIG_ERROR' }));
    expect(() => requireRepo({ repos: { bad: { source_preference: 'remote-first' as never, local_path: repoA, read_only: false } } }, 'bad')).toThrowError(
      expect.objectContaining({ code: 'CONFIG_ERROR' })
    );
    expect(() => requireRepo({ repos: { empty: {} as never } }, 'empty')).toThrowError(expect.objectContaining({ code: 'CONFIG_ERROR' }));
    expect(() => requireRepo({ repos: { legacy: { remote: 'https://example.test/repo-a.git' } as never } }, 'legacy')).toThrowError(
      expect.objectContaining({ code: 'CONFIG_ERROR' })
    );
    expect(() => requireRepo({ repos: { mixed: { local_path: repoA, remote: '/legacy' } as never } }, 'mixed')).toThrowError(
      expect.objectContaining({ code: 'CONFIG_ERROR' })
    );
    await writeYaml(path.join(root, '.chora', 'repos.yaml'), {
      repos: {
        mixed: {
          local_path: repoA,
          remote: '/legacy'
        }
      }
    });
    await expect(readRegistry(root)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });

    await expect(resolveRepoSource('repo-a', entry({ local_path: repoA }))).resolves.toMatchObject({
      type: 'local_path',
      value: repoA
    });
    await expect(
      resolveRepoSource('repo-a', entry({
        git_url: 'https://example.test/canonical.git',
        local_path: repoA
      }))
    ).resolves.toMatchObject({
      canonical: 'https://example.test/canonical.git',
      type: 'local_path',
      value: repoA,
      git_url: 'https://example.test/canonical.git',
      local_path: repoA
    });
    await expect(
      resolveRepoSource('repo-a', entry({
        local_path: path.join(sources, 'missing-local'),
        git_url: 'https://example.test/repo-a.git'
      }))
    ).resolves.toMatchObject({ type: 'git_url', value: 'https://example.test/repo-a.git' });
    await expect(
      resolveRepoSource('repo-a', entry({
        local_path: repoA,
        source_preference: 'git-url-first'
      }))
    ).resolves.toMatchObject({ type: 'local_path', value: repoA });
    await expect(resolveRepoSource('repo-a', entry({ git_url: 'https://example.test/repo-a.git' }))).resolves.toMatchObject({
      type: 'git_url',
      value: 'https://example.test/repo-a.git'
    });
    await expect(
      resolveRepoSource('repo-a', entry({
        git_url: 'https://example.test/preferred.git',
        local_path: repoA,
        source_preference: 'git-url-first'
      }))
    ).resolves.toMatchObject({
      type: 'git_url',
      value: 'https://example.test/preferred.git'
    });
    await expect(resolveRepoSource('repo-a', entry({ local_path: path.join(sources, 'missing-local') }))).rejects.toMatchObject({
      code: 'CONFIG_ERROR'
    });

    const addRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-add-root-'));
    await expect(addRepo(addRoot, 'direct-git', { gitUrl: 'https://example.test/direct.git' })).resolves.toMatchObject({
      repo: 'direct-git',
      entry: {
        git_url: 'https://example.test/direct.git',
        source_preference: 'local-first',
        read_only: false
      }
    });
  });

  it('accepts exactly the three manifest v3 checkout and materialization combinations', async () => {
    useFakeCheckoutProvider();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-manifest-v3-valid-'));
    const worktree = manifestFor('', 'worktree', ['repo-a']);
    const source = manifestFor('', 'source', ['repo-a']);
    source.repos['repo-a'].runtime = {
      businesses: ['editor'],
      checkout: { type: 'full' },
      materialization: {
        type: 'dangerously-cursor-source',
        cursor_only: true,
        source_path: '/tmp/repo-a',
        branch_status: {
          status: 'switched',
          reason: null,
          message: 'Source repo checked out to the task branch.',
          current_branch: 'task/source/repo-a/source',
          task_branch: 'task/source/repo-a/source',
          base_ref: 'main',
          base_ref_resolved_sha: '0123456789012345678901234567890123456789',
          dirty: []
        }
      }
    };
    const fake = manifestFor('', 'fake', ['repo-a']);
    fake.repos['repo-a'].runtime = {
      businesses: ['webapp'],
      checkout: { type: 'fake' },
      materialization: { type: 'fake' },
      fake: { selectors: ['webapp-core'] }
    };

    for (const [name, manifest] of Object.entries({ worktree, source, fake })) {
      const taskRoot = path.join(root, name);
      await expect(writeManifest(taskRoot, manifest)).resolves.toBeUndefined();
      await expect(readManifest(taskRoot)).resolves.toEqual(manifest);
    }
  });

  it('rejects clone remnants and every inconsistent or incomplete manifest v3 runtime', async () => {
    useFakeCheckoutProvider();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-manifest-v3-invalid-'));
    const invalid: Array<{ name: string; mutate: (repo: Record<string, unknown>, manifest: Record<string, unknown>) => void }> = [
      {
        name: 'clone-object',
        mutate: (repo) => {
          repo.clone = { actual_mode: 'worktree' };
        }
      },
      {
        name: 'checkout-materialization-mismatch',
        mutate: (repo) => {
          repo.runtime = { checkout: { type: 'fake' }, materialization: { type: 'worktree' } };
        }
      },
      {
        name: 'source-missing-cursor-only',
        mutate: (repo) => {
          repo.runtime = {
            checkout: { type: 'full' },
            materialization: { type: 'dangerously-cursor-source', source_path: '/tmp/repo-a' }
          };
        }
      },
      {
        name: 'source-missing-path',
        mutate: (repo) => {
          repo.runtime = {
            checkout: { type: 'full' },
            materialization: { type: 'dangerously-cursor-source', cursor_only: true }
          };
        }
      },
      {
        name: 'empty-fake-selectors',
        mutate: (repo) => {
          repo.runtime = {
            checkout: { type: 'fake' },
            materialization: { type: 'fake' },
            fake: { selectors: [] }
          };
        }
      },
      {
        name: 'empty-fake-selector-string',
        mutate: (repo) => {
          repo.runtime = {
            checkout: { type: 'fake' },
            materialization: { type: 'fake' },
            fake: { selectors: [''] }
          };
        }
      },
      {
        name: 'empty-business-name',
        mutate: (repo) => {
          repo.runtime = {
            businesses: [''],
            checkout: { type: 'full' },
            materialization: { type: 'worktree' }
          };
        }
      },
      {
        name: 'branch-status-missing-field',
        mutate: (repo) => {
          repo.runtime = {
            checkout: { type: 'full' },
            materialization: {
              type: 'dangerously-cursor-source',
              cursor_only: true,
              source_path: '/tmp/repo-a',
              branch_status: { status: 'switched' }
            }
          };
        }
      },
      {
        name: 'branch-status-unknown-field',
        mutate: (repo) => {
          repo.runtime = {
            checkout: { type: 'full' },
            materialization: {
              type: 'dangerously-cursor-source',
              cursor_only: true,
              source_path: '/tmp/repo-a',
              branch_status: {
                status: 'skipped',
                reason: 'dirty-source-repo',
                message: 'Branch switch skipped.',
                current_branch: 'main',
                task_branch: 'task/source/repo-a/source',
                base_ref: 'main',
                base_ref_resolved_sha: null,
                dirty: ['scratch.txt'],
                unexpected: true
              }
            }
          };
        }
      },
      {
        name: 'schema-v2',
        mutate: (_repo, manifest) => {
          manifest.schema_version = 2;
        }
      }
    ];

    for (const { name, mutate } of invalid) {
      const manifest = manifestFor('', name, ['repo-a']) as unknown as Record<string, unknown>;
      const repo = (manifest.repos as Record<string, Record<string, unknown>>)['repo-a'];
      mutate(repo, manifest);
      await expect(writeManifest(path.join(root, name), manifest as never)).rejects.toMatchObject({
        code: 'CONFIG_ERROR',
        message: 'Manifest schema validation failed.'
      });
    }
  });
});

describe('task resolver and templates', () => {
  it('resolves direct, named, partial, missing, and ambiguous task inputs', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-resolver-'));
    await expect(resolveTask(root, 'anything')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });

    const tasks = rootPaths(root).tasks;
    await fs.mkdir(tasks, { recursive: true });
    await fs.writeFile(path.join(tasks, 'not-a-dir'), 'skip');
    await fs.mkdir(path.join(tasks, 'task-no-manifest'));
    const one = path.join(tasks, 'task-alpha-1111');
    const two = path.join(tasks, 'task-alpha-2222');
    await writeManifest(one, manifestFor(one, 'alpha-one'));
    await writeManifest(two, manifestFor(two, 'alpha-two'));

    const exactSlug = path.join(tasks, 'task-c12-a1111111');
    const exactId = path.join(tasks, 'task-other-dc12555e');
    const idSubstringDistractor = path.join(tasks, 'task-shadow-dc12555e-copy');
    const exactSlugManifest = manifestFor(exactSlug, 'c12-task-id');
    exactSlugManifest.task.slug = 'c12';
    const exactIdManifest = manifestFor(exactId, 'dc12555e');
    exactIdManifest.task.slug = 'other-task';
    await writeManifest(exactSlug, exactSlugManifest);
    await writeManifest(exactId, exactIdManifest);
    await writeManifest(idSubstringDistractor, manifestFor(idSubstringDistractor, 'shadow-task'));

    const duplicateIdentityA = path.join(tasks, 'task-random-left');
    const duplicateIdentityB = path.join(tasks, 'task-random-right');
    const duplicateManifestA = manifestFor(duplicateIdentityA, 'duplicate-a');
    const duplicateManifestB = manifestFor(duplicateIdentityB, 'duplicate-b');
    duplicateManifestA.task.slug = 'duplicate-identity';
    duplicateManifestB.task.slug = 'duplicate-identity';
    await writeManifest(duplicateIdentityA, duplicateManifestA);
    await writeManifest(duplicateIdentityB, duplicateManifestB);

    const exactShortSlug = path.join(tasks, 'task-short-ab-random');
    const shortSubstringOnly = path.join(tasks, 'task-short-xy-random');
    const exactShortManifest = manifestFor(exactShortSlug, 'short-slug-id');
    exactShortManifest.task.slug = 'ab';
    await writeManifest(exactShortSlug, exactShortManifest);
    await writeManifest(shortSubstringOnly, manifestFor(shortSubstringOnly, 'unrelated-short-task'));

    await expect(resolveTask(root, one)).resolves.toBe(one);
    await expect(resolveTask(root, 'task-alpha-1111')).resolves.toBe(one);
    await expect(resolveTask(root, 'c12')).resolves.toBe(exactSlug);
    await expect(resolveTask(root, 'dc12555e')).resolves.toBe(exactId);
    await expect(resolveTask(root, 'ab')).resolves.toBe(exactShortSlug);
    await expect(resolveTask(root, 'xy')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await expect(resolveTask(root, '2222')).resolves.toBe(two);
    await expect(resolveTask(root, 'alpha')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await expect(resolveTask(root, 'duplicate-identity')).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      details: { matches: expect.arrayContaining([duplicateIdentityA, duplicateIdentityB]) }
    });
    await expect(resolveTask(root, 'missing')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('renders task files and surfaces unexpected write failures', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-template-'));
    expect(codexAppNewThreadUrl('/tmp/my task/root?a=1&b=two')).toBe(
      'codex://threads/new?path=%2Ftmp%2Fmy%20task%2Froot%3Fa%3D1%26b%3Dtwo'
    );
    const taskRoot = path.join(root, 'tasks', 'task-template-1');
    const manifest = manifestFor(taskRoot, 'template', []);
    await renderTaskFiles(taskRoot, manifest, { goal: 'keep existing files' });
    await expect(fs.access(path.join(taskRoot, 'context', 'notes', 'plan.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.writeFile(path.join(taskRoot, 'context', 'notes', 'validation.md'), '# Validation\n\ncustom\n');
    await renderTaskFiles(taskRoot, manifest, { goal: 'does not overwrite' });
    await expect(fs.readFile(path.join(taskRoot, 'context', 'notes', 'validation.md'), 'utf8')).resolves.toBe(
      '# Validation\n\ncustom\n'
    );
    const currentTask = await fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8');
    expect(currentTask).toContain('keep existing files');
    expect(currentTask).not.toContain('does not overwrite');
    await expect(fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8')).resolves.toContain('Workspace Name: template');
    await expect(fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8')).resolves.toContain(
      `Open Codex App with \`open "${codexAppNewThreadUrl(taskRoot)}"\`. Codex App expects the task root path; do not pass the \`.code-workspace\` file.`
    );
    const defaultWorkspaceFile = path.join(taskRoot, 'template.code-workspace');
    const defaultWorkspace = JSON.parse(await fs.readFile(defaultWorkspaceFile, 'utf8'));
    expect(workspaceFileName(manifest)).toBe('template.code-workspace');
    expect(defaultWorkspace.name).toBeUndefined();
    expect(defaultWorkspace.folders).toContainEqual({ name: 'task-context', path: '.' });

    const gitTaskRoot = path.join(root, 'tasks', 'task-template-git');
    const gitManifest = manifestFor(gitTaskRoot, 'git-template', ['repo-a']);
    gitManifest.task.workspace_name = 'Git Template Workspace';
    expect(workspaceFileName(gitManifest)).toBe('Git Template Workspace.code-workspace');
    gitManifest.task.workspace_name = ' /Unsafe:*? Name. ';
    expect(workspaceFileName(gitManifest)).toBe('Unsafe-Name.code-workspace');
    gitManifest.task.workspace_name = '...';
    expect(workspaceFileName(gitManifest)).toBe('git-template.code-workspace');
    gitManifest.task.workspace_name = '///';
    expect(workspaceFileName(gitManifest)).toBe('git-template.code-workspace');
    gitManifest.task.workspace_name = '修复 demo activity api 合规问题';
    expect(workspaceFileName(gitManifest)).toBe('git-template.code-workspace');
    gitManifest.task.workspace_name = 'Git Template Workspace';
    gitManifest.repos['repo-a'].source = {
      canonical: 'https://example.test/repo-a.git',
      value: 'https://example.test/repo-a.git',
      type: 'git_url',
      preference: 'git-url-first',
      git_url: 'https://example.test/repo-a.git',
      local_path: null
    };
    await renderTaskFiles(gitTaskRoot, gitManifest, {});
    await expect(fs.readFile(path.join(gitTaskRoot, 'AGENTS.md'), 'utf8')).resolves.toContain('Local Path: None');
    await expect(fs.readFile(path.join(gitTaskRoot, 'AGENTS.md'), 'utf8')).resolves.toContain(
      `cursor --new-window "${path.join(gitTaskRoot, 'Git Template Workspace.code-workspace')}"`
    );
    // The in-session Remote-SSH Tooling line directs agents to the IPC-verified
    // `chora open <taskDir> --ide cursor` branch instead of a PATH cursor.
    const gitAgentsMd = await fs.readFile(path.join(gitTaskRoot, 'AGENTS.md'), 'utf8');
    expect(gitAgentsMd).toContain(
      `chora open ${path.basename(gitTaskRoot)} --ide cursor --json`
    );
    expect(gitAgentsMd).toMatch(/From the Cursor Remote-SSH integrated terminal/);
    const gitWorkspace = JSON.parse(await fs.readFile(path.join(gitTaskRoot, 'Git Template Workspace.code-workspace'), 'utf8'));
    expect(gitWorkspace.name).toBeUndefined();
    expect(gitWorkspace.folders).toContainEqual({ name: 'repo-a', path: 'repos/repo-a' });

    const badTaskRoot = path.join(root, 'tasks', 'task-template-bad');
    const notesDir = path.join(badTaskRoot, 'context', 'notes');
    await fs.mkdir(notesDir, { recursive: true });
    await fs.chmod(notesDir, 0o500);
    await expect(renderTaskFiles(badTaskRoot, manifestFor(badTaskRoot, 'bad'), {})).rejects.toMatchObject({ code: 'EACCES' });
    await fs.chmod(notesDir, 0o700);
  });

});
