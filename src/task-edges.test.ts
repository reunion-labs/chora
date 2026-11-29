import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initRoot } from './init.js';
import { readManifest, writeManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { scanRepos, writeRegistry } from './registry.js';
import { git } from './shell.js';
import { endTask, listTasks, startTask } from './task.js';
import { workspaceFileName } from './templates.js';
import type { Manifest } from './types.js';

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Edge Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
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

async function startFixture(root: string, slug: string): Promise<string> {
  const started = await startTask(root, slug, ['repo-a'], {});
  return started.taskRoot as string;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('./cache.js');
  vi.doUnmock('./registry.js');
  vi.doUnmock('./shell.js');
  vi.doUnmock('./templates.js');
  vi.doUnmock('./manifest.js');
});

describe('task lifecycle edge branches', () => {
  it('covers missing task dirs, list skips, and worktree resume compatibility', async () => {
    const rootWithoutTasks = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-no-tasks-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-edge-src-'));
    const source = await makeSourceRepo(sources, 'repo-a');
    await writeRegistry(rootWithoutTasks, { repos: { 'repo-a': { local_path: source, source_preference: 'local-first', read_only: false } } });
    await expect(startTask(rootWithoutTasks, 'first-task', ['repo-a'], {})).resolves.toMatchObject({ resumed: false });

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-edge-root-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-b');
    await scanRepos(root, sources, true);
    await fs.writeFile(path.join(rootPaths(root).tasks, 'plain-file'), 'skip');
    await fs.mkdir(path.join(rootPaths(root).tasks, 'task-resume-edges-no-manifest'));

    const taskRoot = await startFixture(root, 'resume-edges');
    await expect(startTask(root, 'resume-edges', ['repo-a', 'repo-b'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });

    await expect(startTask(root, 'resume-edges', ['repo-a'], {})).resolves.toMatchObject({ resumed: true });

    const listed = await listTasks(root);
    expect(listed.map((task) => task.slug)).toContain('resume-edges');
    await expect(listTasks(path.join(root, 'missing-root'))).resolves.toEqual([]);
  });

  it('repairs unhealthy worktrees and recognizes every supported Git mid-state marker', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-health-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-health-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const cases: Array<[string, (taskRoot: string) => Promise<void>]> = [
      [
        'missing-git',
        async (taskRoot) => {
          await fs.rm(path.join(taskRoot, 'repos', 'repo-a', '.git'), { recursive: true, force: true });
        }
      ],
      [
        'wrong-branch',
        async (taskRoot) => {
          git(['checkout', '-B', 'wrong-branch'], path.join(taskRoot, 'repos', 'repo-a'));
        }
      ],
      [
        'bad-ancestor',
        async (taskRoot) => {
          const manifest = await readManifest(taskRoot);
          manifest.repos['repo-a'].base_ref_resolved_sha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
          await writeManifest(taskRoot, manifest);
        }
      ]
    ];

    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START']) {
      cases.push([
        marker.toLowerCase(),
        async (taskRoot) => {
          const repoPath = path.join(taskRoot, 'repos', 'repo-a');
          const markerPath = git(['rev-parse', '--git-path', marker], repoPath).stdout.trim();
          await fs.mkdir(path.dirname(markerPath), { recursive: true });
          await fs.writeFile(markerPath, 'state\n');
        }
      ]);
    }

    for (const [slug, mutate] of cases) {
      const taskRoot = await startFixture(root, slug);
      await mutate(taskRoot);
      await expect(startTask(root, slug, ['repo-a'], {})).resolves.toMatchObject({ resumed: true });
      const quarantine = await fs.readdir(path.join(taskRoot, 'quarantine'));
      expect(quarantine.length).toBeGreaterThan(0);
    }
  }, 90000);

  it('classifies tracked, archived, deleted, ignored, and default untracked paths during end planning', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-end-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-end-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const taskRoot = await startFixture(root, 'end-planning');
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');

    // Commit a baseline with .gitignore plus placeholder dirs so ignored nested
    // build artifacts surface at their own depth under `--ignored=matching`
    // instead of folding into an otherwise-untracked parent directory.
    for (const dir of ['packages/foo', 'common', 'apps/web/common']) {
      await fs.mkdir(path.join(repoPath, dir), { recursive: true });
      await fs.writeFile(path.join(repoPath, dir, '.keep'), '');
    }
    await fs.writeFile(
      path.join(repoPath, '.gitignore'),
      ['packages/*/dist/', 'common/temp/', 'apps/*/common/temp/', ''].join('\n')
    );
    git(['config', 'user.email', 'test@example.local'], repoPath);
    git(['config', 'user.name', 'Chora Test'], repoPath);
    git(['add', '.'], repoPath);
    git(['commit', '-m', 'baseline'], repoPath);

    // Tracked modification -> block.
    await fs.appendFile(path.join(repoPath, 'README.md'), 'modified\n');
    // Untracked (not gitignored) real work -> archive.
    await fs.writeFile(path.join(repoPath, 'fix.patch'), 'patch\n');
    await fs.writeFile(path.join(repoPath, 'plain.txt'), 'plain\n');
    // Untracked node_modules (not gitignored) folds to one entry; artifact rule wins -> delete.
    await fs.mkdir(path.join(repoPath, 'node_modules'));
    await fs.writeFile(path.join(repoPath, 'node_modules', 'artifact.txt'), 'artifact\n');
    // Ignored nested monorepo build artifacts at any depth -> delete (segments preserved).
    await fs.mkdir(path.join(repoPath, 'packages', 'foo', 'dist'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'packages', 'foo', 'dist', 'bundle.js'), 'js\n');
    await fs.mkdir(path.join(repoPath, 'common', 'temp'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'common', 'temp', 'pnpm-lock.yaml'), 'lock\n');
    await fs.mkdir(path.join(repoPath, 'apps', 'web', 'common', 'temp'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'apps', 'web', 'common', 'temp', 'cache.bin'), 'bin\n');

    const plan = await endTask(root, taskRoot, false);
    const repoPlan = (plan.plan as Record<string, { block: string[]; archive: string[]; delete: string[] }>)['repo-a'];
    expect(repoPlan.block).toContain('README.md');
    expect(repoPlan.archive).toEqual(expect.arrayContaining(['fix.patch', 'plain.txt']));
    expect(repoPlan.delete).toContain('node_modules/');
    expect(repoPlan.delete.filter((entry) => entry.startsWith('node_modules/'))).toEqual(['node_modules/']);
    expect(repoPlan.delete).toEqual(
      expect.arrayContaining(['packages/foo/dist/', 'common/temp/', 'apps/web/common/temp/'])
    );
    expect(repoPlan.archive).not.toEqual(expect.arrayContaining(['common/temp/']));
  });

  it('rejects resume drift, archives task tool-surface files, and removes the task root via terminating rename', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-resume-checks-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-resume-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const taskRoot = await startFixture(root, 'resume-checks');
    const manifest = await readManifest(taskRoot);
    manifest.repos['repo-a'].task_branch = 'task/something-else/repo-a/00000000';
    await writeManifest(taskRoot, manifest);
    await expect(startTask(root, 'resume-checks', ['repo-a'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('Existing task branch does not match')
    });

    const fixed = await readManifest(taskRoot);
    fixed.repos['repo-a'].task_branch = `task/resume-checks/repo-a/${fixed.task.id}`;
    fixed.repos['repo-a'].source.canonical = '/totally/different/path';
    fixed.repos['repo-a'].source.value = '/totally/different/path';
    fixed.repos['repo-a'].source.local_path = '/totally/different/path';
    await writeManifest(taskRoot, fixed);
    await expect(startTask(root, 'resume-checks', ['repo-a'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('Repository source has changed')
    });

    const restored = await readManifest(taskRoot);
    const originalSource = (await scanRepos(root, sources, true), await fs.realpath(path.join(sources, 'repo-a')));
    restored.repos['repo-a'].source.canonical = originalSource;
    restored.repos['repo-a'].source.value = originalSource;
    restored.repos['repo-a'].source.local_path = originalSource;
    await writeManifest(taskRoot, restored);
    const archiveWorkspaceFile = workspaceFileName(restored);
    const ended = await endTask(root, taskRoot, true);
    expect(ended.removedTaskRoot).toBe(taskRoot);
    await expect(fs.access(taskRoot)).rejects.toBeDefined();
    const archiveRoot = ended.archiveRoot as string;
    await expect(fs.access(path.join(archiveRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(archiveRoot, 'AGENTS.md'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(archiveRoot, 'CLAUDE.md'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(archiveRoot, '.cursor', 'rules', 'task-context.mdc'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(archiveRoot, archiveWorkspaceFile))).resolves.toBeUndefined();

    const stragglerArchive = path.join(rootPaths(root).archive, 'left.terminating-1234-deadbeef');
    await fs.mkdir(stragglerArchive);
    const stragglerTask = path.join(rootPaths(root).tasks, 'task-straggler-abc.terminating-1234-deadbeef');
    await fs.mkdir(path.join(stragglerTask, 'context'), { recursive: true });
    await fs.writeFile(path.join(stragglerTask, 'context', 'manifest.yaml'), 'task: stale\n');
    const listed = await listTasks(root);
    expect(listed.find((task) => String(task.name).includes('.terminating-'))).toBeUndefined();
  });
});

describe('task lifecycle mocked rare branches', () => {
  it('keeps private source-branch status parsing total beyond the strict manifest boundary', async () => {
    vi.resetModules();
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-private-source-status-'));
    const source = await makeSourceRepo(sources, 'repo-a');
    const baseRepo = {
      source: localSource(source),
      cache: '/mirror/repo-a.git',
      path: 'repos/repo-a',
      base_ref: 'main',
      base_ref_resolved_sha: null,
      task_branch: 'task/private-source/repo-a/id',
      read_only: false,
      runtime: {
        checkout: { type: 'full' },
        materialization: {
          type: 'dangerously-cursor-source',
          cursor_only: true,
          source_path: source
        }
      },
      fetch: { last_at: null, last_status: 'unknown' }
    };
    const partial = {
      schema_version: 3,
      task: { id: 'id', slug: 'private-source', workspace_name: null, created_at: '2026-07-12T00:00:00.000Z' },
      defaults: { freshness_window_seconds: 300 },
      repos: {
        'repo-a': {
          ...structuredClone(baseRepo),
          runtime: {
            checkout: { type: 'full' },
            materialization: {
              type: 'dangerously-cursor-source',
              cursor_only: true,
              source_path: source,
              branch_status: {
                status: 'switched',
                reason: null,
                current_branch: null,
                base_ref_resolved_sha: null,
                dirty: []
              }
            }
          }
        }
      }
    } as Manifest;
    const pending = {
      ...structuredClone(partial),
      repos: { 'repo-a': structuredClone(baseRepo) }
    } as Manifest;
    const manifests = [partial, pending];
    vi.doMock('./manifest.js', async () => {
      const actual = await vi.importActual<typeof import('./manifest.js')>('./manifest.js');
      return { ...actual, readManifest: vi.fn(async () => manifests.shift() as Manifest) };
    });
    const { statusTask: mockedStatusTask } = await import('./task.js');

    const switchedStatus = await mockedStatusTask('/task/private-source');
    expect((switchedStatus.repos as Record<string, Record<string, unknown>>)['repo-a']).toMatchObject({
      sourceBranch: {
        status: 'switched',
        message: 'Source repo checked out to the task branch.',
        taskBranch: baseRepo.task_branch,
        baseRef: 'main'
      }
    });
    const pendingStatus = await mockedStatusTask('/task/private-source');
    expect((pendingStatus.repos as Record<string, Record<string, unknown>>)['repo-a']).toMatchObject({
      sourceBranch: {
        status: 'pending',
        message: 'Source repo branch has not been switched to the task branch yet.'
      }
    });
  });

  it('rechecks unreadable and mismatched origins when mirror refresh has no config side effect', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-origin-health-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-origin-health-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const missing = await startTask(root, 'origin-missing', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const mismatched = await startTask(root, 'origin-mismatch-private', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const missingRepo = path.join(missing.taskRoot as string, 'repos', 'repo-a');
    const mismatchedRepo = path.join(mismatched.taskRoot as string, 'repos', 'repo-a');
    git(['config', '--worktree', '--unset-all', 'remote.origin.url'], missingRepo, true);
    git(['config', '--worktree', 'remote.origin.url', '/wrong/origin'], mismatchedRepo);

    vi.resetModules();
    vi.doMock('./cache.js', async () => {
      const actual = await vi.importActual<typeof import('./cache.js')>('./cache.js');
      return {
        ...actual,
        ensureMirror: vi.fn(async (_root: string, repoName: string) => ({
          mirror: path.join(rootPaths(root).mirrors, `${repoName}.git`),
          lastFetchAt: null,
          status: 'fresh'
        }))
      };
    });
    const { startTask: mockedStartTask } = await import('./task.js');

    await expect(
      mockedStartTask(root, 'origin-missing', ['repo-a'], {}, { deps: 'off', refreshLocal: false })
    ).resolves.toMatchObject({ resumed: true });
    await expect(
      mockedStartTask(root, 'origin-mismatch-private', ['repo-a'], {}, { deps: 'off', refreshLocal: false })
    ).resolves.toMatchObject({ resumed: true });
    expect(await fs.readdir(path.join(missing.taskRoot as string, 'quarantine'))).toHaveLength(1);
    expect(await fs.readdir(path.join(mismatched.taskRoot as string, 'quarantine'))).toHaveLength(1);
  });

  it('raises origin mismatch after worktree checkout', async () => {
    vi.resetModules();
    vi.doMock('./cache.js', () => ({
      ensureMirror: vi.fn(async () => ({ mirror: '/mirror/repo-a.git', lastFetchAt: 'now', status: 'fetched' })),
      mirrorPath: vi.fn((_root: string, repo: string) => `/mirror/${repo}.git`)
    }));
    vi.doMock('./registry.js', () => ({
      readRegistry: vi.fn(async () => ({
        repos: { 'repo-a': { local_path: '/source/repo-a', base_ref: 'main', source_preference: 'local-first', read_only: false } }
      })),
      requireRepo: vi.fn((registry: { repos: Record<string, unknown> }, name: string) => registry.repos[name]),
      resolveRepoSource: vi.fn(async () => localSource('/source/repo-a'))
    }));
    vi.doMock('./templates.js', async () => {
      const actual = await vi.importActual<typeof import('./templates.js')>('./templates.js');
      return {
        ...actual,
        renderTaskFiles: vi.fn(async () => undefined),
        workspaceFileName: vi.fn((manifest: { task: { slug: string } }) => `${manifest.task.slug}.code-workspace`)
      };
    });
    vi.doMock('./shell.js', () => ({
      git: vi.fn((args: string[]) => {
        if (args[0] === 'rev-parse' && args[1] === 'FETCH_HEAD') {
          return { stdout: 'abc123\n', stderr: '', status: 0 };
        }
        // rewrittenRemoteUrl: no url.<base>.insteadOf rule applies in these fakes.
        if (args[0] === 'ls-remote' && args[1] === '--get-url') {
          return { stdout: `${args[args.length - 1]}\n`, stderr: '', status: 0 };
        }
        if (args[0] === 'remote') {
          return { stdout: '/different/repo-a\n', stderr: '', status: 0 };
        }
        return { stdout: '', stderr: '', status: 0 };
      })
    }));
    const { startTask: mockedStartTask } = await import('./task.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-mocked-origin-'));

    await expect(mockedStartTask(root, 'origin-mismatch', ['repo-a'], {})).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Origin mismatch after worktree checkout for repo-a',
      details: { expected: '/source/repo-a', actual: '/different/repo-a' }
    });
  });

  it('falls back from main to master for worktree provisioning', async () => {
    vi.resetModules();
    vi.doMock('./cache.js', () => ({
      ensureMirror: vi.fn(async () => ({ mirror: '/mirror/repo-a.git', lastFetchAt: 'now', status: 'fetched' })),
      mirrorPath: vi.fn((_root: string, repo: string) => `/mirror/${repo}.git`)
    }));
    vi.doMock('./registry.js', () => ({
      readRegistry: vi.fn(async () => ({
        repos: { 'repo-a': { local_path: '/source/repo-a', source_preference: 'local-first', read_only: false } }
      })),
      requireRepo: vi.fn((registry: { repos: Record<string, unknown> }, name: string) => registry.repos[name]),
      resolveRepoSource: vi.fn(async () => localSource('/source/repo-a'))
    }));
    vi.doMock('./templates.js', async () => {
      const actual = await vi.importActual<typeof import('./templates.js')>('./templates.js');
      return {
        ...actual,
        renderTaskFiles: vi.fn(async () => undefined),
        workspaceFileName: vi.fn((manifest: { task: { slug: string } }) => `${manifest.task.slug}.code-workspace`)
      };
    });
    vi.doMock('./shell.js', () => ({
      git: vi.fn((args: string[], _cwd?: string, allowFailure = false) => {
        if (args[0] === '--git-dir' && args[2] === 'fetch' && args[4].startsWith('+main:') && allowFailure) {
          return { stdout: '', stderr: 'no such ref', status: 1 };
        }
        if (args[0] === '--git-dir' && args[2] === 'fetch' && args[4].startsWith('+master:')) {
          return { stdout: '', stderr: '', status: 0 };
        }
        // The ref is the last argument: `rev-parse --verify --quiet <ref>^{commit}` resolves a base to a commit.
        if (args[0] === '--git-dir' && args[2] === 'rev-parse' && args[args.length - 1].startsWith('refs/chora/base/')) {
          return { stdout: 'masterheadsha\n', stderr: '', status: 0 };
        }
        // rewrittenRemoteUrl: no url.<base>.insteadOf rule applies in these fakes.
        if (args[0] === 'ls-remote' && args[1] === '--get-url') {
          return { stdout: `${args[args.length - 1]}\n`, stderr: '', status: 0 };
        }
        if (args[0] === 'remote' && args[1] === 'get-url') {
          return { stdout: '/source/repo-a\n', stderr: '', status: 0 };
        }
        return { stdout: '', stderr: '', status: 0 };
      })
    }));
    const { startTask: mockedStartTask } = await import('./task.js');
    const { readManifest: mockedReadManifest } = await import('./manifest.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-mocked-worktree-fallback-'));
    await expect(mockedStartTask(root, 'worktree-main-fallback', ['repo-a'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
    const taskDirs = await fs.readdir(rootPaths(root).tasks);
    const taskDir = taskDirs.find((name) => name.startsWith('task-worktree-main-fallback-'));
    expect(taskDir).toBeDefined();
    const manifest = await mockedReadManifest(path.join(rootPaths(root).tasks, taskDir as string));
    expect(manifest.repos['repo-a'].base_ref).toBe('master');
    expect(manifest.repos['repo-a'].runtime.materialization).toEqual({ type: 'worktree' });
    expect(manifest.repos['repo-a'].base_ref_resolved_sha).toBe('masterheadsha');
  });

  it('raises when worktree provisioning cannot fetch main or master', async () => {
    vi.resetModules();
    vi.doMock('./cache.js', () => ({
      ensureMirror: vi.fn(async () => ({ mirror: '/mirror/repo-a.git', lastFetchAt: 'now', status: 'fetched' })),
      mirrorPath: vi.fn((_root: string, repo: string) => `/mirror/${repo}.git`)
    }));
    vi.doMock('./registry.js', () => ({
      readRegistry: vi.fn(async () => ({
        repos: { 'repo-a': { local_path: '/source/repo-a', source_preference: 'local-first', read_only: false } }
      })),
      requireRepo: vi.fn((registry: { repos: Record<string, unknown> }, name: string) => registry.repos[name]),
      resolveRepoSource: vi.fn(async () => localSource('/source/repo-a'))
    }));
    vi.doMock('./templates.js', async () => {
      const actual = await vi.importActual<typeof import('./templates.js')>('./templates.js');
      return {
        ...actual,
        renderTaskFiles: vi.fn(async () => undefined),
        workspaceFileName: vi.fn((manifest: { task: { slug: string } }) => `${manifest.task.slug}.code-workspace`)
      };
    });
    vi.doMock('./shell.js', async () => {
      const { gitError } = await import('./errors.js');
      return {
        git: vi.fn((args: string[], _cwd?: string, allowFailure = false) => {
          if (args[0] === '--git-dir' && args[2] === 'fetch') {
            if (allowFailure) {
              return { stdout: '', stderr: 'no such ref', status: 1 };
            }
            throw gitError('git fetch failed for both main and master', undefined, { args });
          }
          return { stdout: '', stderr: '', status: 0 };
        })
      };
    });
    const { startTask: mockedStartTask } = await import('./task.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-mocked-worktree-fallback-fail-'));

    await expect(mockedStartTask(root, 'worktree-fallback-fail', ['repo-a'], {})).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR'
    });
  });

  it('fails start when post-render doctor is unhealthy', async () => {
    vi.resetModules();
    vi.doMock('./cache.js', () => ({
      ensureMirror: vi.fn(async () => ({ mirror: '/mirror/repo-a.git', lastFetchAt: 'now', status: 'fetched' })),
      mirrorPath: vi.fn((_root: string, repo: string) => `/mirror/${repo}.git`)
    }));
    vi.doMock('./registry.js', () => ({
      readRegistry: vi.fn(async () => ({
        repos: { 'repo-a': { local_path: '/source/repo-a', base_ref: 'main', source_preference: 'local-first', read_only: false } }
      })),
      requireRepo: vi.fn((registry: { repos: Record<string, unknown> }, name: string) => registry.repos[name]),
      resolveRepoSource: vi.fn(async () => localSource('/source/repo-a'))
    }));
    vi.doMock('./templates.js', async () => {
      const actual = await vi.importActual<typeof import('./templates.js')>('./templates.js');
      return {
        ...actual,
        renderTaskFiles: vi.fn(async () => undefined),
        workspaceFileName: vi.fn((manifest: { task: { slug: string } }) => `${manifest.task.slug}.code-workspace`)
      };
    });
    vi.doMock('./shell.js', () => ({
      git: vi.fn((args: string[]) => {
        if (args[0] === 'rev-parse' && args[1] === 'FETCH_HEAD') {
          return { stdout: 'abc123\n', stderr: '', status: 0 };
        }
        // rewrittenRemoteUrl: no url.<base>.insteadOf rule applies in these fakes.
        if (args[0] === 'ls-remote' && args[1] === '--get-url') {
          return { stdout: `${args[args.length - 1]}\n`, stderr: '', status: 0 };
        }
        if (args[0] === 'remote') {
          return { stdout: '/source/repo-a\n', stderr: '', status: 0 };
        }
        return { stdout: '', stderr: '', status: 0 };
      })
    }));
    const { startTask: mockedStartTask } = await import('./task.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-mocked-doctor-'));

    await expect(mockedStartTask(root, 'bad-doctor', ['repo-a'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
  });

  it('reports missing worktree hook configuration during doctor', async () => {
    vi.resetModules();
    let repoPath = '';
    let gitPathCalls = 0;
    vi.doMock('./shell.js', () => ({
      git: vi.fn((args: string[]) => {
        if (args[0] === 'rev-parse' && args[1] === '--git-dir') {
          return { stdout: '.git\n', stderr: '', status: 0 };
        }
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { stdout: `${repoPath}\n`, stderr: '', status: 0 };
        }
        if (args[0] === 'rev-parse' && args[1] === '--git-path') {
          gitPathCalls += 1;
          if (gitPathCalls === 1) {
            return { stdout: path.join('.git', args[2]), stderr: '', status: 0 };
          }
          if (gitPathCalls === 2) {
            return { stdout: path.join(repoPath, '.git', args[2]), stderr: '', status: 0 };
          }
          return { stdout: '', stderr: 'git-path unavailable', status: 1 };
        }
        if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
          return { stdout: '/mirror/repo-a.git\n', stderr: '', status: 0 };
        }
        if (args[0] === 'rev-parse' && args[1] === '--is-bare-repository') {
          return { stdout: 'false\n', stderr: '', status: 0 };
        }
        // rewrittenRemoteUrl: no url.<base>.insteadOf rule applies in these fakes.
        if (args[0] === 'ls-remote' && args[1] === '--get-url') {
          return { stdout: `${args[args.length - 1]}\n`, stderr: '', status: 0 };
        }
        if (args[0] === 'remote' && args[1] === 'get-url') {
          return { stdout: '/source/repo-a\n', stderr: '', status: 0 };
        }
        if (args[0] === 'branch' && args[1] === '--show-current') {
          return { stdout: 'task/hooks-missing/repo-a/id\n', stderr: '', status: 0 };
        }
        if (args[0] === 'config' && args[1] === '--worktree' && args[2] === '--get' && args[3] === 'core.hooksPath') {
          return { stdout: '', stderr: '', status: 1 };
        }
        return { stdout: '', stderr: '', status: 0 };
      })
    }));
    const { doctorTask: mockedDoctorTask } = await import('./task.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-doctor-worktree-hooks-'));
    const taskRoot = path.join(rootPaths(root).tasks, 'task-hooks-missing');
    repoPath = path.join(taskRoot, 'repos', 'repo-a');
    const manifest: Manifest = {
      schema_version: 3,
      task: {
        id: 'hooks-missing',
        slug: 'hooks-missing',
        workspace_name: null,
        created_at: '2026-05-25T00:00:00.000Z'
      },
      defaults: {
        freshness_window_seconds: 300
      },
      repos: {
        'repo-a': {
          source: localSource('/source/repo-a'),
          cache: '/mirror/repo-a.git',
          path: 'repos/repo-a',
          base_ref: 'main',
          base_ref_resolved_sha: 'abc123',
          task_branch: 'task/hooks-missing/repo-a/id',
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
      }
    };
    await writeManifest(taskRoot, manifest);
    await fs.mkdir(repoPath, { recursive: true });

    const doctor = await mockedDoctorTask(taskRoot);
    expect(doctor.ok).toBe(false);
    expect(doctor.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ repo: 'repo-a', check: 'origin', ok: true, expected: '/source/repo-a', actual: '/source/repo-a' }),
        expect.objectContaining({ repo: 'repo-a', check: 'worktree-hooks-path', ok: false, actual: null })
      ])
    );
  });

  it('detects teardown state changes during the final check', async () => {
    vi.resetModules();
    let statusCalls = 0;
    const gitMock = vi.fn((args: string[]) => {
      if (args[0] === 'status') {
        statusCalls += 1;
        // The plan before the operation lock and the re-check under it see the
        // original file; the final check after archiving sees a new one.
        return { stdout: statusCalls <= 2 ? '?? keep.patch\0' : '?? new.patch\0', stderr: '', status: 0 };
      }
      // Neither HEAD nor the task branch resolves in this fake repo, so no
      // unpushed commits are planned and git log is never needed.
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return { stdout: '', stderr: '', status: 1 };
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    });
    vi.doMock('./shell.js', () => ({ git: gitMock }));
    const { endTask: mockedEndTask } = await import('./task.js');
    const { writeManifest: mockedWriteManifest } = await import('./manifest.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-mocked-end-'));
    const taskRoot = path.join(rootPaths(root).tasks, 'task-end-race');
    const manifest: Manifest = {
      schema_version: 3,
      task: {
        id: 'end-race',
        slug: 'end-race',
        workspace_name: null,
        created_at: '2026-05-25T00:00:00.000Z'
      },
      defaults: {
        freshness_window_seconds: 300
      },
      repos: {
        'repo-a': {
          source: localSource('/source/repo-a'),
          cache: '/mirror/repo-a.git',
          path: 'repos/repo-a',
          base_ref: 'main',
          base_ref_resolved_sha: null,
          task_branch: 'task/end-race/repo-a/id',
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
      }
    };
    await mockedWriteManifest(taskRoot, manifest);
    await fs.mkdir(path.join(taskRoot, 'repos', 'repo-a'), { recursive: true });
    await fs.mkdir(path.join(taskRoot, 'context'), { recursive: true });
    await fs.writeFile(path.join(taskRoot, 'context', 'current-task.md'), 'context\n');
    await fs.writeFile(path.join(taskRoot, 'AGENTS.md'), 'agents\n');
    await fs.writeFile(path.join(taskRoot, 'CLAUDE.md'), '@AGENTS.md\n');
    await fs.mkdir(path.join(taskRoot, '.cursor', 'rules'), { recursive: true });
    await fs.writeFile(path.join(taskRoot, '.cursor', 'rules', 'task-context.mdc'), 'cursor rule\n');
    await fs.writeFile(path.join(taskRoot, workspaceFileName(manifest)), '{}\n');
    await fs.writeFile(path.join(taskRoot, 'repos', 'repo-a', 'keep.patch'), 'patch\n');

    await expect(mockedEndTask(root, taskRoot, true, { archiveUntracked: true })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task state changed during teardown.',
      details: { plan: { 'repo-a': { archive: ['new.patch'], unpushed: [] } }, restoredAside: [] }
    });
    expect(statusCalls).toBe(3);
    const statusArgs = ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'];
    expect(gitMock.mock.calls.map(([args]) => args).filter((args) => args[0] === 'status')).toEqual([statusArgs, statusArgs, statusArgs]);
    await expect(fs.access(taskRoot)).resolves.toBeUndefined();
    await expect(fs.readFile(path.join(taskRoot, 'repos', 'repo-a', 'keep.patch'), 'utf8')).resolves.toBe('patch\n');
    expect(await fs.readdir(rootPaths(root).archive)).toEqual([]);
  });
});
