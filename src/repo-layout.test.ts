import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mirrorPath } from './cache.js';
import { planHooks } from './hooks-config.js';
import { initRoot } from './init.js';
import {
  assertRepoPathsUsable,
  ensureRepoParentDirectories,
  readManifest,
  resolveRepoPath,
  writeManifest
} from './manifest.js';
import { deriveRepoTaskPath, isSafeRepoPathSegment } from './repo-layout.js';
import { writeRegistry } from './registry.js';
import { git } from './shell.js';
import { addReposToTask, doctorTask, endTask, startTask, statusTask } from './task.js';
import { renderTaskFiles } from './templates.js';
import type { Manifest, ManifestRepo, RepoRegistryEntry } from './types.js';

function registryEntry(overrides: Partial<RepoRegistryEntry> = {}): RepoRegistryEntry {
  return { source_preference: 'local-first', read_only: false, ...overrides };
}

async function makeSourceRepo(parent: string, name: string, origin?: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Repo Layout Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  if (origin) {
    git(['remote', 'add', 'origin', origin], repo);
  }
  return repo;
}

async function makeBehindTrackedSource(
  parent: string,
  name: string,
  layoutOrigin: string
): Promise<{ source: string; beforeSha: string; upstreamSha: string }> {
  const upstream = path.join(parent, `${name}-upstream.git`);
  git(['init', '--bare', '-b', 'main', upstream]);
  const source = path.join(parent, name);
  git(['clone', upstream, source]);
  git(['config', 'user.email', 'test@example.local'], source);
  git(['config', 'user.name', 'Chora Repo Layout Test'], source);
  await fs.writeFile(path.join(source, 'README.md'), `# ${name}\n`);
  git(['add', '.'], source);
  git(['commit', '-m', 'init'], source);
  git(['push', '-u', 'origin', 'main'], source);
  const beforeSha = git(['rev-parse', 'HEAD'], source).stdout.trim();
  git(['remote', 'rename', 'origin', 'upstream'], source);
  git(['remote', 'add', 'origin', layoutOrigin], source);
  git(['branch', '--set-upstream-to', 'upstream/main', 'main'], source);

  const sidecar = path.join(parent, `${name}-sidecar`);
  git(['clone', upstream, sidecar]);
  git(['config', 'user.email', 'test@example.local'], sidecar);
  git(['config', 'user.name', 'Chora Repo Layout Sidecar'], sidecar);
  await fs.writeFile(path.join(sidecar, 'upstream.txt'), 'upstream advance\n');
  git(['add', '.'], sidecar);
  git(['commit', '-m', 'upstream advance'], sidecar);
  git(['push', 'origin', 'main'], sidecar);
  const upstreamSha = git(['rev-parse', 'main'], upstream).stdout.trim();
  return { source, beforeSha, upstreamSha };
}

function manifestRepo(name: string, repoPath: string): ManifestRepo {
  const source = `/tmp/${name}`;
  return {
    source: {
      canonical: source,
      value: source,
      type: 'local_path',
      preference: 'local-first',
      git_url: null,
      local_path: source
    },
    cache: `/tmp/cache/${name}.git`,
    path: repoPath,
    base_ref: 'main',
    base_ref_resolved_sha: null,
    task_branch: `task/layout/${name}/layout`,
    read_only: false,
    runtime: {
      checkout: { type: 'full' },
      materialization: { type: 'worktree' }
    },
    fetch: {
      last_at: null,
      last_status: 'unknown'
    }
  };
}

function manifestForPaths(paths: Record<string, string>): Manifest {
  return {
    schema_version: 3,
    task: {
      id: 'layout',
      slug: 'layout',
      workspace_name: null,
      created_at: '2026-08-19T00:00:00.000Z'
    },
    defaults: { freshness_window_seconds: 300 },
    repos: Object.fromEntries(Object.entries(paths).map(([name, repoPath]) => [name, manifestRepo(name, repoPath)]))
  };
}

describe('repository task path derivation', () => {
  it.each([
    ['SCP', 'git@example.test:division/platform/service.git', 'repos/division/platform/service'],
    ['SSH', 'ssh://git@example.test/division/platform/service.git', 'repos/division/platform/service'],
    ['HTTPS', 'https://example.test/division/platform/service.GIT', 'repos/division/platform/service']
  ])('derives nested paths from %s remotes and strips .git', (_kind, gitUrl, expected) => {
    expect(deriveRepoTaskPath('registry-name', registryEntry({ git_url: gitUrl }))).toBe(expected);
  });

  it('discovers a remote from local_path when git_url is not registered', async () => {
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-layout-origin-'));
    const source = await makeSourceRepo(
      sources,
      'service',
      'ssh://git@example.test/division/platform/local-service.git'
    );

    expect(deriveRepoTaskPath('local-alias', registryEntry({ local_path: source }))).toBe(
      'repos/division/platform/local-service'
    );
  });

  it('falls back to the registry name for no-origin, local, file, and unsafe local origins', async () => {
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-layout-fallback-'));
    const cases = [
      ['no-origin', undefined],
      ['local-origin', path.join(sources, 'upstream.git')],
      ['file-origin', `file://${path.join(sources, 'upstream.git')}`],
      ['unsafe-origin', 'git@example.test:division/../service.git']
    ] as const;

    for (const [name, origin] of cases) {
      const source = await makeSourceRepo(sources, name, origin);
      expect(deriveRepoTaskPath('registry-name', registryEntry({ local_path: source }))).toBe('repos/registry-name');
    }
  });

  it.each([
    ['missing source', registryEntry()],
    ['blank remote', registryEntry({ git_url: '   ' })],
    ['local path', registryEntry({ git_url: '/tmp/local.git' })],
    ['file URL', registryEntry({ git_url: 'file:///tmp/local.git' })],
    ['URL without a host', registryEntry({ git_url: 'ssh:///division/service.git' })],
    ['URL without a path', registryEntry({ git_url: 'https://example.test?ref=main' })],
    ['malformed URL', registryEntry({ git_url: 'https://[' })],
    ['empty URL path', registryEntry({ git_url: 'ssh://git@example.test///' })],
    ['dot segment', registryEntry({ git_url: 'git@example.test:.' })],
    ['traversal segment', registryEntry({ git_url: 'git@example.test:division/../service.git' })],
    ['empty name after suffix stripping', registryEntry({ git_url: 'git@example.test:.git' })],
    ['unsafe path character', registryEntry({ git_url: 'git@example.test:division/bad name.git' })]
  ])('defensively falls back for %s', (_label, entry) => {
    expect(deriveRepoTaskPath('registry-name', entry)).toBe('repos/registry-name');
  });

  it.each([
    ['drive path with slash', 'C:/workspace/team/service.git'],
    ['drive path with backslash', 'C:\\workspace\\team\\service.git'],
    ['drive path with double slash', 'C://workspace/team/service.git'],
    ['UNC path', '//server/share/team/service.git']
  ])('treats %s as a local Windows path and falls back', (_label, gitUrl) => {
    expect(deriveRepoTaskPath('registry-name', registryEntry({ git_url: gitUrl }))).toBe('repos/registry-name');
  });

  it.each([
    ['repeated slash', 'https://example.test/org//service.git'],
    ['literal dot', 'https://example.test/org/./service.git'],
    ['literal traversal', 'https://example.test/org/../service.git'],
    ['encoded lowercase dot', 'https://example.test/org/%2e/service.git'],
    ['encoded uppercase dot', 'https://example.test/org/%2E/service.git'],
    ['encoded lowercase traversal', 'https://example.test/org/%2e%2e/service.git'],
    ['encoded uppercase traversal', 'https://example.test/org/%2E%2E/service.git'],
    ['encoded mixed-case traversal', 'https://example.test/org/%2e%2E/service.git'],
    ['encoded reverse-mixed traversal', 'https://example.test/org/%2E%2e/service.git']
  ])('rejects a URL whose raw path contains %s before WHATWG normalization', (_label, gitUrl) => {
    expect(deriveRepoTaskPath('registry-name', registryEntry({ git_url: gitUrl }))).toBe('repos/registry-name');
  });

  it.each([
    ['CON', 'https://example.test/org/CON/service.git'],
    ['NUL with extension', 'https://example.test/org/NUL.txt.git'],
    ['COM1', 'https://example.test/COM1/service.git'],
    ['lowercase LPT9 with extension', 'https://example.test/org/lpt9.log/service.git'],
    ['intermediate trailing dot', 'https://example.test/org./service.git'],
    ['terminal trailing dot', 'https://example.test/org/service..git']
  ])('falls back when a remote contains Windows-reserved segment %s', (_label, gitUrl) => {
    expect(deriveRepoTaskPath('registry-name', registryEntry({ git_url: gitUrl }))).toBe('repos/registry-name');
  });

  it('does not over-reject ordinary names that begin like Windows devices', () => {
    expect(
      deriveRepoTaskPath(
        'registry-name',
        registryEntry({ git_url: 'https://example.test/CONSOLE/COM10/LPT10/service.git' })
      )
    ).toBe('repos/CONSOLE/COM10/LPT10/service');
  });

  it('sanitizes unsafe fallback names deterministically into safe flat paths', () => {
    const unsafeRemote = registryEntry({ git_url: 'https://example.test/org/../service.git' });
    const expectedPaths = {
      CON: 'repos/repo-a3dbc4b6',
      'NUL.txt': 'repos/repo-0241e4ee',
      COM1: 'repos/repo-6eac394b',
      LPT9: 'repos/repo-fc889fa9',
      'trailing.': 'repos/trailing-44c12a4e',
      'unsafe name.': 'repos/unsafe-name-eb1946dd',
      '...': 'repos/repo-ab5df625'
    };

    for (const names of [Object.keys(expectedPaths), Object.keys(expectedPaths).reverse()]) {
      const actual = Object.fromEntries(
        names.map((repoName) => [repoName, deriveRepoTaskPath(repoName, unsafeRemote)])
      );
      expect(actual).toEqual(expectedPaths);
      for (const [repoName, repoPath] of Object.entries(actual)) {
        expect(deriveRepoTaskPath(repoName, unsafeRemote)).toBe(repoPath);
        expect(repoPath.split('/')).toHaveLength(2);
        expect(isSafeRepoPathSegment(repoPath.slice('repos/'.length))).toBe(true);
      }
    }
  });
});

describe('nested manifest repository paths', () => {
  it('accepts safe nested paths, resolves them, and renders them into the workspace', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-nested-manifest-'));
    const taskRoot = path.join(root, 'task-layout');
    const manifest = manifestForPaths({
      'repo-a': 'repos/division/platform/repo-a',
      'repo-b': 'repos/another-team/repo-b'
    });

    await expect(writeManifest(taskRoot, manifest)).resolves.toBeUndefined();
    await expect(readManifest(taskRoot)).resolves.toEqual(manifest);
    expect(resolveRepoPath(taskRoot, manifest.repos['repo-a'].path)).toBe(
      path.join(taskRoot, 'repos', 'division', 'platform', 'repo-a')
    );

    await renderTaskFiles(taskRoot, manifest, {});
    const workspace = JSON.parse(await fs.readFile(path.join(taskRoot, 'layout.code-workspace'), 'utf8')) as {
      folders: Array<{ name: string; path: string }>;
    };
    expect(workspace.folders).toEqual([
      { name: 'task-context', path: '.' },
      { name: 'repo-a', path: 'repos/division/platform/repo-a' },
      { name: 'repo-b', path: 'repos/another-team/repo-b' }
    ]);
    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('- repo-a\n  - Path: repos/division/platform/repo-a\n  - Logical Path: repos/division/platform/repo-a');
    expect(agents).toContain('- repo-b\n  - Path: repos/another-team/repo-b\n  - Logical Path: repos/another-team/repo-b');
    await expect(fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).resolves.not.toContain('repos/');
  });

  it.each([
    ['traversal', 'repos/division/../repo-a'],
    ['dot segment', 'repos/division/./repo-a'],
    ['backslashes', 'repos\\division\\repo-a'],
    ['absolute path', '/tmp/repos/division/repo-a'],
    ['Windows absolute path', 'C:\\repos\\division\\repo-a'],
    ['missing child path', 'repos'],
    ['wrong root', 'worktrees/division/repo-a'],
    ['empty segment', 'repos/division//repo-a'],
    ['unsafe character', 'repos/division/repo a'],
    ['reserved CON segment', 'repos/division/CON/repo-a'],
    ['reserved NUL extension segment', 'repos/division/NUL.txt'],
    ['reserved COM1 segment', 'repos/COM1/repo-a'],
    ['reserved lowercase LPT9 extension segment', 'repos/division/lpt9.log/repo-a'],
    ['intermediate trailing dot', 'repos/division./repo-a'],
    ['terminal trailing dot', 'repos/division/repo-a.']
  ])('rejects %s in manifest and direct path resolution', async (_label, repoPath) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-unsafe-manifest-'));
    const taskRoot = path.join(root, 'task-layout');
    const manifest = manifestForPaths({ 'repo-a': repoPath });

    await expect(writeManifest(taskRoot, manifest)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Manifest repo path is outside the allowed task repo root.',
      details: { repo: 'repo-a', path: repoPath }
    });
    expect(() => resolveRepoPath(taskRoot, repoPath)).toThrowError(expect.objectContaining({ code: 'CONFIG_ERROR' }));
  });

  it.each([
    [
      'exact overlaps',
      { 'repo-a': 'repos/division/platform/service', 'repo-b': 'repos/division/platform/service' }
    ],
    ['parent before child', { 'repo-a': 'repos/division/platform', 'repo-b': 'repos/division/platform/service' }],
    ['child before parent', { 'repo-a': 'repos/division/platform/service', 'repo-b': 'repos/division/platform' }]
  ])('rejects %s', async (_label, paths) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-overlap-manifest-'));
    const taskRoot = path.join(root, 'task-layout');

    await expect(writeManifest(taskRoot, manifestForPaths(paths))).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Manifest repo paths overlap.',
      details: { repos: ['repo-a', 'repo-b'], paths: Object.values(paths) }
    });
  });

  it('keeps existing case-only path differences readable for compatibility', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-case-compatible-manifest-'));
    const taskRoot = path.join(root, 'task-layout');
    const manifest = manifestForPaths({
      'repo-a': 'repos/Division/Platform/Service',
      'repo-b': 'repos/division/platform/service'
    });

    await expect(writeManifest(taskRoot, manifest)).resolves.toBeUndefined();
    await expect(readManifest(taskRoot)).resolves.toEqual(manifest);
  });

  it.each([
    ['case-only exact aliases', ['repos/Division/Platform/Service', 'repos/division/platform/service']],
    ['case-only parent before child', ['repos/Division/Platform', 'repos/division/platform/service']],
    ['case-only child before parent', ['repos/division/platform/service', 'repos/Division/Platform']]
  ])('rejects readable legacy %s when paths are used at runtime', (_label, repoPaths) => {
    const taskRoot = path.join(os.tmpdir(), 'chora-case-runtime');

    expect(() => assertRepoPathsUsable(taskRoot, repoPaths)).toThrowError(
      expect.objectContaining({
        code: 'CONFIG_ERROR',
        message: 'Manifest repo paths collide when compared case-insensitively.',
        details: { taskRoot, paths: repoPaths }
      })
    );
  });

  it('rejects a pre-existing symbolic-link ancestor during path resolution', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-symlink-path-'));
    const taskRoot = path.join(root, 'task-layout');
    const outside = path.join(root, 'outside');
    const linkedSegment = path.join(taskRoot, 'repos', 'division');
    await fs.mkdir(path.join(taskRoot, 'repos'), { recursive: true });
    await fs.mkdir(outside);
    await fs.symlink(outside, linkedSegment);

    expect(() => resolveRepoPath(taskRoot, 'repos/division/platform/service')).toThrowError(
      expect.objectContaining({
        code: 'CONFIG_ERROR',
        message: 'Resolved repo path contains a symbolic-link segment.',
        details: { taskRoot, repoPath: 'repos/division/platform/service', segmentPath: linkedSegment }
      })
    );
  });

  it('detects a file replacement while creating nested repo parent directories', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-file-path-'));
    const taskRoot = path.join(root, 'task-layout');
    const fileSegment = path.join(taskRoot, 'repos', 'division');
    await fs.mkdir(path.dirname(fileSegment), { recursive: true });

    const originalMkdir = fs.mkdir.bind(fs) as typeof fs.mkdir;
    let replaced = false;
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(
      (async (target, options) => {
        const result = (await Reflect.apply(
          originalMkdir,
          fs,
          options === undefined ? [target] : [target, options]
        )) as Awaited<ReturnType<typeof fs.mkdir>>;
        if (!replaced && path.resolve(String(target)) === fileSegment) {
          replaced = true;
          await fs.rmdir(fileSegment);
          await fs.writeFile(fileSegment, 'not a directory\n');
        }
        return result;
      }) as typeof fs.mkdir
    );
    try {
      await expect(
        ensureRepoParentDirectories(taskRoot, 'repos/division/platform/service')
      ).rejects.toMatchObject({
        code: 'CONFIG_ERROR',
        message: 'Resolved repo path contains a non-directory segment.',
        details: {
          taskRoot,
          repoPath: 'repos/division/platform/service',
          segmentPath: fileSegment
        }
      });
    } finally {
      mkdirSpy.mockRestore();
    }
    expect(replaced).toBe(true);
  });
});

describe('nested repository path lifecycle', () => {
  it('uses manifest paths across start, add-repo, status, doctor, workspace generation, and end', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-nested-lifecycle-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-nested-sources-'));
    await initRoot(root);

    const sourceSpecs = {
      service: ['service', 'ssh://git@example.test/org/team/service.git'],
      auxiliary: ['auxiliary', 'ssh://git@example.test/another/team/auxiliary.git'],
      child: ['child', 'ssh://git@example.test/org/team/service/child.git'],
      parent: ['parent', 'ssh://git@example.test/org/team.git'],
      same: ['same', 'ssh://git@example.test/org/team/service.git'],
      differentCase: ['different-case', 'ssh://git@example.test/ORG/TEAM/SERVICE.git']
    } as const;
    const sourcesByName = Object.fromEntries(
      await Promise.all(
        Object.entries(sourceSpecs).map(async ([name, [directory, origin]]) => [name, await makeSourceRepo(sources, directory, origin)])
      )
    ) as Record<keyof typeof sourceSpecs, string>;

    await writeRegistry(root, {
      repos: {
        'service-registry': registryEntry({ local_path: sourcesByName.service }),
        'auxiliary-alias': registryEntry({ local_path: sourcesByName.auxiliary }),
        'child-alias': registryEntry({ local_path: sourcesByName.child }),
        'parent-alias': registryEntry({ local_path: sourcesByName.parent }),
        'same-alias': registryEntry({ local_path: sourcesByName.same }),
        'case-alias': registryEntry({ local_path: sourcesByName.differentCase })
      }
    });

    const started = await startTask(root, 'nested-layout', ['service-registry'], {}, {
      deps: 'off',
      refreshLocal: false
    });
    const taskRoot = started.taskRoot as string;
    const nestedPath = 'repos/org/team/service';
    const nestedPhysicalPath = path.join(taskRoot, 'repos', 'org', 'team', 'service');
    expect((await readManifest(taskRoot)).repos['service-registry'].path).toBe(nestedPath);
    await expect(fs.access(path.join(nestedPhysicalPath, '.git'))).resolves.toBeUndefined();

    const added = await addReposToTask(
      root,
      taskRoot,
      ['auxiliary-alias'],
      {},
      { deps: 'off', refreshLocal: false }
    );
    expect(added).toMatchObject({
      addedRepos: ['auxiliary-alias'],
      doctor: { ok: true }
    });
    const addedManifest = await readManifest(taskRoot);
    expect(Object.fromEntries(Object.entries(addedManifest.repos).map(([name, repo]) => [name, repo.path]))).toEqual({
      'service-registry': nestedPath,
      'auxiliary-alias': 'repos/another/team/auxiliary'
    });

    for (const [repo, candidate] of [
      ['child-alias', 'repos/org/team/service/child'],
      ['parent-alias', 'repos/org/team'],
      ['same-alias', 'repos/org/team/service'],
      ['case-alias', 'repos/ORG/TEAM/SERVICE']
    ] as const) {
      await expect(
        addReposToTask(root, taskRoot, [repo], {}, { deps: 'off', refreshLocal: false })
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'Repository checkout paths conflict after applying the Git remote layout.',
        details: {
          repo,
          candidates: { [repo]: candidate },
          existingPaths: {
            'service-registry': nestedPath,
            'auxiliary-alias': 'repos/another/team/auxiliary'
          }
        }
      });
      expect((await readManifest(taskRoot)).repos[repo]).toBeUndefined();
    }

    const workspace = JSON.parse(await fs.readFile(path.join(taskRoot, 'nested-layout.code-workspace'), 'utf8')) as {
      folders: Array<{ name: string; path: string }>;
    };
    expect(workspace.folders).toContainEqual({ name: 'service-registry', path: nestedPath });

    const status = await statusTask(taskRoot);
    expect((status.repos as Record<string, Record<string, unknown>>)['service-registry']).toMatchObject({
      path: nestedPhysicalPath,
      logicalPath: nestedPath,
      materialization: 'worktree',
      dirty: []
    });
    const doctor = await doctorTask(taskRoot);
    expect(doctor.ok).toBe(true);
    expect(doctor.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ repo: 'service-registry', check: 'repo-path', expected: nestedPhysicalPath, actual: nestedPhysicalPath })
      ])
    );

    await expect(endTask(root, taskRoot, false)).resolves.toMatchObject({ dryRun: true, hasBlock: false });
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).resolves.toMatchObject({
      dryRun: false,
      removedTaskRoot: taskRoot,
      reclaim: { mode: 'sync', reclaimed: true }
    });
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects colliding remote layouts independently of selection order', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-layout-planner-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-layout-planner-sources-'));
    await initRoot(root);

    const alpha = await makeSourceRepo(sources, 'alpha-source', 'git@example.test:org/team.git');
    const beta = await makeSourceRepo(sources, 'beta-source', 'git@example.test:org/team/service.git');
    const gamma = await makeSourceRepo(sources, 'gamma-source', 'git@example.test:org/team/service/child.git');
    const upper = await makeSourceRepo(sources, 'upper-source', 'git@example.test:org/shared.git');
    const lower = await makeSourceRepo(sources, 'lower-source', 'git@example.test:ORG/SHARED.git');
    const publicHost = await makeSourceRepo(sources, 'public-host-source', 'git@public.example:org/cross-host.git');
    const privateHost = await makeSourceRepo(sources, 'private-host-source', 'git@private.example:org/cross-host.git');
    await writeRegistry(root, {
      repos: {
        alpha: registryEntry({ local_path: alpha }),
        beta: registryEntry({ local_path: beta }),
        gamma: registryEntry({ local_path: gamma }),
        Foo: registryEntry({ local_path: upper }),
        foo: registryEntry({ local_path: lower }),
        public: registryEntry({ local_path: publicHost }),
        private: registryEntry({ local_path: privateHost })
      }
    });

    for (const [slug, names, candidates] of [
      [
        'prefix-forward',
        ['alpha', 'beta', 'gamma'],
        { alpha: 'repos/org/team', beta: 'repos/org/team/service', gamma: 'repos/org/team/service/child' }
      ],
      [
        'prefix-reverse',
        ['gamma', 'beta', 'alpha'],
        { gamma: 'repos/org/team/service/child', beta: 'repos/org/team/service', alpha: 'repos/org/team' }
      ],
      ['case-forward', ['Foo', 'foo'], { Foo: 'repos/org/shared', foo: 'repos/ORG/SHARED' }],
      ['case-reverse', ['foo', 'Foo'], { foo: 'repos/ORG/SHARED', Foo: 'repos/org/shared' }],
      [
        'cross-host-forward',
        ['public', 'private'],
        { public: 'repos/org/cross-host', private: 'repos/org/cross-host' }
      ],
      [
        'cross-host-reverse',
        ['private', 'public'],
        { private: 'repos/org/cross-host', public: 'repos/org/cross-host' }
      ]
    ] as const) {
      await expect(
        startTask(root, slug, [...names], {}, {
          deps: 'off',
          refreshLocal: false,
          repoBackend: 'dangerously-cursor-source'
        })
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'Repository checkout paths conflict after applying the Git remote layout.',
        details: {
          candidates,
          existingPaths: {}
        }
      });
    }
  }, 60_000);

  it('rejects readable legacy case aliases before lifecycle or Hook repo access', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-case-runtime-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-case-runtime-sources-'));
    await initRoot(root);

    const first = await makeBehindTrackedSource(
      sources,
      'first-case-source',
      'ssh://git@example.test/original/first-case-source.git'
    );
    const second = await makeSourceRepo(
      sources,
      'second-case-source',
      'ssh://git@example.test/original/second-case-source.git'
    );
    const addition = await makeBehindTrackedSource(
      sources,
      'addition-case-source',
      'ssh://git@example.test/original/addition-case-source.git'
    );
    await writeRegistry(root, {
      repos: {
        first: registryEntry({ local_path: first.source }),
        second: registryEntry({ local_path: second }),
        addition: registryEntry({ local_path: addition.source })
      }
    });

    const started = await startTask(root, 'legacy-case-aliases', ['first', 'second'], {}, {
      deps: 'off',
      refreshLocal: false
    });
    const taskRoot = started.taskRoot as string;
    const manifest = await readManifest(taskRoot);
    const casePaths = ['repos/Division/Platform/Service', 'repos/division/platform/service'];
    manifest.repos.first.path = casePaths[0];
    manifest.repos.second.path = casePaths[1];
    await writeManifest(taskRoot, manifest);
    await expect(readManifest(taskRoot)).resolves.toEqual(manifest);

    const manifestFile = path.join(taskRoot, 'context', 'manifest.yaml');
    const manifestBefore = await fs.readFile(manifestFile, 'utf8');
    const expectedError = {
      code: 'CONFIG_ERROR',
      message: 'Manifest repo paths collide when compared case-insensitively.',
      details: { taskRoot, paths: casePaths }
    };

    await expect(
      startTask(root, 'legacy-case-aliases', ['first', 'second'], {}, { deps: 'off' })
    ).rejects.toMatchObject(expectedError);
    await expect(
      addReposToTask(root, taskRoot, ['addition'], {}, { deps: 'off' })
    ).rejects.toMatchObject(expectedError);
    await expect(statusTask(taskRoot)).rejects.toMatchObject(expectedError);
    await expect(endTask(root, taskRoot, false)).rejects.toMatchObject(expectedError);
    await expect(planHooks(root, taskRoot, await readManifest(taskRoot), 'workspace.destroy.after')).rejects.toMatchObject(expectedError);

    const doctor = await doctorTask(taskRoot);
    expect(doctor).toMatchObject({
      ok: false,
      health: 'unhealthy',
      operational: false,
      task: null,
      checks: [
        expect.objectContaining({
          check: 'file:context/manifest.yaml',
          state: 'error',
          actual: 'Manifest repo paths collide when compared case-insensitively.'
        })
      ]
    });
    await expect(planHooks(root, taskRoot, await readManifest(taskRoot), 'workspace.create.after')).rejects.toMatchObject(expectedError);

    expect(git(['rev-parse', 'HEAD'], first.source).stdout.trim()).toBe(first.beforeSha);
    expect(git(['rev-parse', 'refs/remotes/upstream/main'], first.source).stdout.trim()).toBe(first.beforeSha);
    expect(git(['rev-parse', 'HEAD'], addition.source).stdout.trim()).toBe(addition.beforeSha);
    expect(git(['rev-parse', 'refs/remotes/upstream/main'], addition.source).stdout.trim()).toBe(addition.beforeSha);
    expect(await fs.readFile(manifestFile, 'utf8')).toBe(manifestBefore);
    expect((await readManifest(taskRoot)).repos.addition).toBeUndefined();
    await expect(fs.access(mirrorPath(root, 'addition'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(path.join(taskRoot, 'repos', 'Division'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toEqual([]);
  }, 60_000);

  it('rejects an identity-invalid add-repo name before parent, refresh, manifest, mirror, or checkout mutations', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-invalid-repo-name-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-invalid-repo-name-sources-'));
    await initRoot(root);

    const base = await makeSourceRepo(sources, 'valid-base');
    const invalid = await makeBehindTrackedSource(
      sources,
      'invalid-name-source',
      'ssh://git@example.test/identity-invalid/team/service.git'
    );
    await writeRegistry(root, {
      repos: {
        base: registryEntry({ local_path: base }),
        '-invalid': registryEntry({ local_path: invalid.source })
      }
    });

    const started = await startTask(root, 'invalid-repo-name', ['base'], {}, {
      deps: 'off',
      refreshLocal: false
    });
    const taskRoot = started.taskRoot as string;
    const manifestFile = path.join(taskRoot, 'context', 'manifest.yaml');
    const manifestBefore = await fs.readFile(manifestFile, 'utf8');
    const sourceBranch = git(['branch', '--show-current'], invalid.source).stdout.trim();
    const remoteTrackingBefore = git(['rev-parse', 'refs/remotes/upstream/main'], invalid.source).stdout.trim();
    const parentPath = path.join(taskRoot, 'repos', 'identity-invalid');
    const checkoutPath = path.join(parentPath, 'team', 'service');
    const invalidMirror = mirrorPath(root, '-invalid');
    await expect(fs.access(parentPath)).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(addReposToTask(root, taskRoot, ['-invalid'], {}, { deps: 'off' })).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Cannot construct a valid git branch from repo-name.',
      details: { 'repo-name': '-invalid' }
    });

    expect(git(['rev-parse', 'HEAD'], invalid.source).stdout.trim()).toBe(invalid.beforeSha);
    expect(git(['branch', '--show-current'], invalid.source).stdout.trim()).toBe(sourceBranch);
    expect(git(['rev-parse', 'refs/remotes/upstream/main'], invalid.source).stdout.trim()).toBe(remoteTrackingBefore);
    expect(remoteTrackingBefore).toBe(invalid.beforeSha);
    expect(remoteTrackingBefore).not.toBe(invalid.upstreamSha);
    expect(await fs.readFile(manifestFile, 'utf8')).toBe(manifestBefore);
    expect((await readManifest(taskRoot)).repos['-invalid']).toBeUndefined();
    await expect(fs.access(parentPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(checkoutPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(invalidMirror)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toEqual([]);
  });

  it('rejects a symlinked add-repo path before refresh, manifest, mirror, or source checkout mutations', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-symlink-preflight-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-symlink-preflight-sources-'));
    await initRoot(root);

    const base = await makeSourceRepo(sources, 'base');
    const tracked = await makeBehindTrackedSource(
      sources,
      'blocked-service',
      'ssh://git@example.test/redirect/team/blocked-service.git'
    );
    expect(tracked.upstreamSha).not.toBe(tracked.beforeSha);
    await writeRegistry(root, {
      repos: {
        base: registryEntry({ local_path: base }),
        blocked: registryEntry({ local_path: tracked.source })
      }
    });

    const started = await startTask(root, 'symlink-preflight', ['base'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const redirectedRoot = path.join(root, 'redirected-outside');
    const symlinkSegment = path.join(taskRoot, 'repos', 'redirect');
    await fs.mkdir(redirectedRoot);
    await fs.writeFile(path.join(redirectedRoot, 'sentinel.txt'), 'untouched\n');
    await fs.symlink(redirectedRoot, symlinkSegment);

    const manifestFile = path.join(taskRoot, 'context', 'manifest.yaml');
    const manifestBefore = await fs.readFile(manifestFile, 'utf8');
    const branchBefore = git(['branch', '--show-current'], tracked.source).stdout.trim();
    const remoteTrackingBefore = git(['rev-parse', 'refs/remotes/upstream/main'], tracked.source).stdout.trim();
    const blockedMirror = mirrorPath(root, 'blocked');
    const expectedError = {
      code: 'CONFIG_ERROR',
      message: 'Resolved repo path contains a symbolic-link segment.',
      details: {
        taskRoot,
        repoPath: 'repos/redirect/team/blocked-service',
        segmentPath: symlinkSegment
      }
    };

    await expect(addReposToTask(root, taskRoot, ['blocked'], {}, { deps: 'off' })).rejects.toMatchObject(expectedError);
    await expect(
      addReposToTask(root, taskRoot, ['blocked'], {}, {
        deps: 'off',
        repoBackend: 'dangerously-cursor-source'
      })
    ).rejects.toMatchObject(expectedError);

    expect(git(['rev-parse', 'HEAD'], tracked.source).stdout.trim()).toBe(tracked.beforeSha);
    expect(git(['branch', '--show-current'], tracked.source).stdout.trim()).toBe(branchBefore);
    expect(git(['rev-parse', 'refs/remotes/upstream/main'], tracked.source).stdout.trim()).toBe(remoteTrackingBefore);
    expect(await fs.readFile(manifestFile, 'utf8')).toBe(manifestBefore);
    expect((await readManifest(taskRoot)).repos.blocked).toBeUndefined();
    await expect(fs.access(blockedMirror)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(redirectedRoot)).toEqual(['sentinel.txt']);
    await expect(fs.access(path.join(redirectedRoot, 'team', 'blocked-service'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('detects a symlink replacement while creating repo parents before mirror or checkout side effects', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-symlink-race-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-symlink-race-sources-'));
    await initRoot(root);
    const base = await makeSourceRepo(sources, 'race-base');
    const racingSource = await makeSourceRepo(
      sources,
      'racing-service',
      'ssh://git@example.test/race/team/racing-service.git'
    );
    await writeRegistry(root, {
      repos: {
        base: registryEntry({ local_path: base }),
        racing: registryEntry({ local_path: racingSource })
      }
    });

    const started = await startTask(root, 'symlink-race', ['base'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const manifestFile = path.join(taskRoot, 'context', 'manifest.yaml');
    const manifestBefore = await fs.readFile(manifestFile, 'utf8');
    const sourceHead = git(['rev-parse', 'HEAD'], racingSource).stdout.trim();
    const sourceBranch = git(['branch', '--show-current'], racingSource).stdout.trim();
    const raceSegment = path.join(taskRoot, 'repos', 'race');
    const displacedSegment = path.join(taskRoot, 'repos', 'race-displaced');
    const redirectedRoot = path.join(root, 'race-outside');
    await fs.mkdir(redirectedRoot);
    await fs.writeFile(path.join(redirectedRoot, 'sentinel.txt'), 'untouched\n');

    const originalMkdir = fs.mkdir.bind(fs) as typeof fs.mkdir;
    let replaced = false;
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(
      (async (target, options) => {
        const result = (await Reflect.apply(originalMkdir, fs,
          options === undefined ? [target] : [target, options])) as Awaited<ReturnType<typeof fs.mkdir>>;
        if (!replaced && path.resolve(String(target)) === raceSegment) {
          replaced = true;
          await fs.rename(raceSegment, displacedSegment);
          await fs.symlink(redirectedRoot, raceSegment);
        }
        return result;
      }) as typeof fs.mkdir
    );
    try {
      await expect(
        addReposToTask(root, taskRoot, ['racing'], {}, { deps: 'off', refreshLocal: false })
      ).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    } finally {
      mkdirSpy.mockRestore();
    }

    expect(replaced).toBe(true);
    expect(git(['rev-parse', 'HEAD'], racingSource).stdout.trim()).toBe(sourceHead);
    expect(git(['branch', '--show-current'], racingSource).stdout.trim()).toBe(sourceBranch);
    expect(await fs.readFile(manifestFile, 'utf8')).toBe(manifestBefore);
    expect((await readManifest(taskRoot)).repos.racing).toBeUndefined();
    await expect(fs.access(mirrorPath(root, 'racing'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(redirectedRoot)).toEqual(['sentinel.txt']);
    await expect(fs.access(path.join(redirectedRoot, 'team', 'racing-service'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
