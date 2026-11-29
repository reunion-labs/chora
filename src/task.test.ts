import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateAcceptance } from './acceptance.js';
import { activeMirrorReferences, ensureMirror, mirrorPath } from './cache.js';
import { addBusinessRepo } from './business.js';
import { setRepoBackend, sourceBackendDeprecation } from './config.js';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { readManifest, writeManifest } from './manifest.js';
import { scanRepos, writeRegistry } from './registry.js';
import { addReposToTask, startTask, doctorTask, endTask, expectedOrigin, listTasks, statusTask } from './task.js';
import { git } from './shell.js';

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

// Build a local-first source whose registry entry also carries a real git_url:
// a bare repo the task worktree can fetch from once origin is configured. The
// local source is then advanced one commit past the bare so base_ref_resolved_sha
// can only equal the remote tip if the base_ref fetch truly targets git_url.
async function makeRemoteBackedRepo(
  parent: string,
  name: string
): Promise<{ source: string; remote: string; remoteSha: string; localSha: string }> {
  const source = await makeSourceRepo(parent, name);
  const remote = path.join(parent, `${name}-remote.git`);
  git(['clone', '--bare', source, remote]);
  git(['remote', 'add', 'origin', remote], source);
  const remoteSha = git(['rev-parse', 'main'], remote).stdout.trim();
  await fs.appendFile(path.join(source, 'README.md'), 'local ahead of remote\n');
  git(['add', '.'], source);
  git(['commit', '-m', 'local ahead'], source);
  const localSha = git(['rev-parse', 'HEAD'], source).stdout.trim();
  return { source, remote, remoteSha, localSha };
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCliEntrypoint(['node', 'chora', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => {
      exitCode = value;
    }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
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

async function expectNoActiveTaskRoot(root: string, slug: string): Promise<void> {
  const activeTasks = await listTasks(root);
  expect(activeTasks.map((task) => task.slug)).not.toContain(slug);
  const taskDirPrefix = `task-${slug}-`;
  const taskDirEntries = await fs.readdir(path.join(root, 'tasks')).catch(() => []);
  expect(taskDirEntries.filter((entry) => entry.startsWith(taskDirPrefix))).toEqual([]);
}

describe('task lifecycle', () => {
  it('uses worktree materialization by default and keeps lifecycle commands consistent', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'worktree-default', ['repo-a'], { successCriteria: ['doctor passes'] });
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');
    const manifest = await readManifest(taskRoot);
    const repo = manifest.repos['repo-a'];
    expect(repo.base_ref_resolved_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(repo.runtime).toMatchObject({
      checkout: { type: 'full' },
      materialization: { type: 'worktree' }
    });
    expect((await fs.stat(path.join(repoPath, '.git'))).isFile()).toBe(true);
    expect(await fs.realpath(git(['rev-parse', '--git-common-dir'], repoPath).stdout.trim())).toBe(
      await fs.realpath(mirrorPath(root, 'repo-a'))
    );
    // Git templates may omit hooks, so verify the configured mirror parent without requiring that directory.
    const configuredHooks = git(['config', '--worktree', '--get', 'core.hooksPath'], repoPath).stdout.trim();
    expect(path.basename(configuredHooks)).toBe('hooks');
    expect(await fs.realpath(path.dirname(configuredHooks))).toBe(
      await fs.realpath(mirrorPath(root, 'repo-a'))
    );
    expect(await fs.access(path.join(repoPath, '.chora')).then(() => true, () => false)).toBe(false);

    const doctor = await doctorTask(taskRoot);
    expect(doctor.ok).toBe(true);
    expect(doctor.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ repo: 'repo-a', check: 'worktree-not-bare', ok: true }),
        expect.objectContaining({ repo: 'repo-a', check: 'worktree-common-dir', ok: true }),
        expect.objectContaining({ repo: 'repo-a', check: 'worktree-hooks-path', ok: true })
      ])
    );
    git(['config', '--worktree', '--unset', 'core.hooksPath'], repoPath);
    const missingHooksDoctor = await doctorTask(taskRoot);
    expect(missingHooksDoctor.ok).toBe(false);
    expect(missingHooksDoctor.checks).toEqual(
      expect.arrayContaining([expect.objectContaining({ repo: 'repo-a', check: 'worktree-hooks-path', ok: false, actual: null })])
    );
    git(['config', '--worktree', 'core.hooksPath', path.join(mirrorPath(root, 'repo-a'), 'hooks')], repoPath);
    const status = await statusTask(taskRoot);
    expect((status.repos as Record<string, Record<string, unknown>>)['repo-a']).toMatchObject({
      materialization: 'worktree',
      runtime: {
        checkout: { type: 'full' },
        materialization: { type: 'worktree' }
      }
    });
    // The repository list lives only in AGENTS.md, which add-repo regenerates.
    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('- repo-a\n  - Path: repos/repo-a\n  - Logical Path: repos/repo-a');
    expect(agents).toContain('  - Checkout: full\n  - Materialization: worktree');
    const currentTask = await fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8');
    expect(currentTask).toContain('## Success Criteria\n\n- doctor passes\n');
    expect(currentTask).not.toContain('repos/repo-a');
    expect((await activeMirrorReferences(root))[mirrorPath(root, 'repo-a')]).toContain(taskRoot);
    await expect(startTask(root, 'worktree-default', ['repo-a'], {}, { repoBackend: 'worktree', refreshLocal: false })).resolves.toMatchObject({
      resumed: true
    });
    await expect(startTask(root, 'worktree-default', ['repo-a'], {}, { repoBackend: 'dangerously-cursor-source' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Existing task uses different repo backend settings.',
      details: {
        repo: 'repo-a',
        existingRepoBackend: 'worktree',
        requestedRepoBackend: 'dangerously-cursor-source'
      }
    });
    const worktreeTaskBranch = repo.task_branch;
    const ended = await endTask(root, taskRoot, true, { reclaim: 'sync' });
    expect(ended.worktreePrune).toEqual([expect.objectContaining({ mirror: mirrorPath(root, 'repo-a'), status: 0 })]);
    expect((await activeMirrorReferences(root))[mirrorPath(root, 'repo-a')] || []).not.toContain(taskRoot);
    // Teardown removes the task's own branch from the shared mirror so worktree tasks
    // do not leak a dead refs/heads/task/* branch (and its objects) for every run.
    expect(
      git(['-C', mirrorPath(root, 'repo-a'), 'rev-parse', '--verify', `refs/heads/${worktreeTaskBranch}`], undefined, true).status
    ).not.toBe(0);
    await expect(fs.access(taskRoot)).rejects.toBeTruthy();
  }, 60_000);

  it('provisions worktrees with non-destructive remote config (push/fetch/pull are safe)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    const { remote } = await makeRemoteBackedRepo(sources, 'repo-a');
    // A branch that lives only on the real remote, never in the local mirror. A
    // destructive `git push --mirror` (the pre-fix inherited behavior) would
    // delete it; a safe per-branch push must leave it intact.
    git(['branch', 'keepme', 'main'], remote);
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'worktree-remote-safety', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');

    // Origin targets the real remote with plain-clone (non-mirror) semantics.
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(remote);
    expect(git(['config', '--get', 'remote.origin.mirror'], repoPath, true).stdout.trim()).toBe('false');
    expect(git(['config', '--get-all', 'remote.origin.fetch'], repoPath, true).stdout.trim()).toBe(
      '+refs/heads/*:refs/remotes/origin/*'
    );

    const taskBranch = git(['branch', '--show-current'], repoPath).stdout.trim();
    await fs.writeFile(path.join(repoPath, 'worktree-change.txt'), 'change\n');
    git(['add', 'worktree-change.txt'], repoPath);
    git(['-c', 'user.email=t@e.local', '-c', 'user.name=T', 'commit', '-m', 'worktree change'], repoPath);

    // A normal explicit branch push must reach the real remote without mirroring
    // away sibling refs.
    const push = git(['push', 'origin', taskBranch], repoPath, true);
    expect(push.status).toBe(0);
    const remoteRefs = git(['for-each-ref', '--format=%(refname)'], remote).stdout;
    expect(remoteRefs).toContain('refs/heads/main');
    expect(remoteRefs).toContain('refs/heads/keepme');
    expect(remoteRefs).toContain(`refs/heads/${taskBranch}`);

    // fetch/pull only move remote-tracking refs; the checked-out task branch is
    // never fetched-into or pruned away.
    expect(git(['fetch', 'origin'], repoPath, true).status).toBe(0);
    expect(git(['pull', '--ff-only', 'origin', 'main'], repoPath, true).status).toBe(0);
    expect(git(['rev-parse', '--verify', taskBranch], repoPath, true).status).toBe(0);

    expect((await doctorTask(taskRoot)).ok).toBe(true);
  });

  it('keeps active task branches when the shared mirror re-fetches and prunes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'prune-keeps-branch', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;
    const manifest = await readManifest(taskRoot);
    const taskBranch = manifest.repos['repo-a'].task_branch;
    const mirror = mirrorPath(root, 'repo-a');
    // The worktree lives on refs/heads/<taskBranch> inside the shared mirror.
    expect(git(['-C', mirror, 'rev-parse', '--verify', `refs/heads/${taskBranch}`], undefined, true).status).toBe(0);

    // Force a stale re-fetch (freshness window 0) so ensureMirror runs the
    // maintenance `git fetch --prune origin`. It must not prune chora's own
    // task branches nor report a spurious stale-fetch failure.
    const refetch = await ensureMirror(root, 'repo-a', localSource(path.join(sources, 'repo-a')), 0);
    expect(refetch.status).toBe('fetched');
    expect(git(['-C', mirror, 'rev-parse', '--verify', `refs/heads/${taskBranch}`], undefined, true).status).toBe(0);
  });

  it('moves unhealthy worktrees into quarantine and frees the task branch on resume', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'worktree-quarantine', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');
    const manifest = await readManifest(taskRoot);
    const taskBranch = manifest.repos['repo-a'].task_branch;
    await fs.writeFile(path.join(repoPath, 'notes.patch'), 'important worktree patch\n');
    git(['config', '--worktree', 'core.hooksPath', path.join(taskRoot, 'wrong-hooks')], repoPath);

    const resumed = await startTask(root, 'worktree-quarantine', ['repo-a'], {});

    expect(resumed.resumed).toBe(true);
    const quarantineEntries = await fs.readdir(path.join(taskRoot, 'quarantine'));
    expect(quarantineEntries).toHaveLength(1);
    const quarantinePath = path.join(taskRoot, 'quarantine', quarantineEntries[0]);
    await expect(fs.readFile(path.join(quarantinePath, 'notes.patch'), 'utf8')).resolves.toContain('important worktree patch');
    expect(git(['branch', '--show-current'], quarantinePath).stdout.trim()).toMatch(/^quarantine\/worktree-quarantine\/repo-a\//);
    expect(git(['branch', '--show-current'], repoPath).stdout.trim()).toBe(taskBranch);
  });

  it('quarantines a valid checkout when a worktree repo has the wrong common directory', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    const source = await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'worktree-wrong-common-dir', ['repo-a'], {}, { deps: 'off' });
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');
    const manifest = await readManifest(taskRoot);
    const taskBranch = manifest.repos['repo-a'].task_branch;

    await fs.rm(repoPath, { recursive: true, force: true });
    git(['clone', source, repoPath]);
    git(['checkout', '-B', taskBranch], repoPath);
    await fs.writeFile(path.join(repoPath, 'notes.patch'), 'preserve this checkout\n');

    const resumed = await startTask(root, 'worktree-wrong-common-dir', ['repo-a'], {}, { deps: 'off' });

    expect(resumed.resumed).toBe(true);
    const quarantineEntries = await fs.readdir(path.join(taskRoot, 'quarantine'));
    expect(quarantineEntries).toHaveLength(1);
    await expect(fs.readFile(path.join(taskRoot, 'quarantine', quarantineEntries[0], 'notes.patch'), 'utf8')).resolves.toBe(
      'preserve this checkout\n'
    );
    expect(await fs.realpath(git(['rev-parse', '--git-common-dir'], repoPath).stdout.trim())).toBe(
      await fs.realpath(mirrorPath(root, 'repo-a'))
    );
  });

  it('resolves worktree base refs through default branch fallback', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    const source = await makeSourceRepo(sources, 'repo-a');
    git(['branch', '-m', 'master'], source);
    await writeRegistry(root, {
      repos: {
        'repo-a': {
          local_path: source,
          source_preference: 'local-first',
          base_ref: 'main',
          read_only: false
        }
      }
    });

    const started = await startTask(root, 'worktree-main-fallback', ['repo-a'], {}, { refreshLocal: false });
    const manifest = await readManifest(started.taskRoot as string);

    expect(manifest.repos['repo-a'].base_ref).toBe('master');
    expect(manifest.repos['repo-a'].runtime.materialization).toEqual({ type: 'worktree' });

    const aliasFailureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const aliasFailureSource = await makeSourceRepo(sources, 'repo-alias-failure');
    git(['branch', '-m', 'develop'], aliasFailureSource);
    await initRoot(aliasFailureRoot);
    await writeRegistry(aliasFailureRoot, {
      repos: {
        'repo-a': {
          local_path: aliasFailureSource,
          source_preference: 'local-first',
          base_ref: 'main',
          read_only: false
        }
      }
    });
    await expect(startTask(aliasFailureRoot, 'worktree-alias-failure', ['repo-a'], {}, { refreshLocal: false })).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR'
    });

    const missingRefRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const missingRefSource = await makeSourceRepo(sources, 'repo-missing-ref');
    await initRoot(missingRefRoot);
    await writeRegistry(missingRefRoot, {
      repos: {
        'repo-a': {
          local_path: missingRefSource,
          source_preference: 'local-first',
          base_ref: 'release/missing',
          read_only: false
        }
      }
    });
    await expect(startTask(missingRefRoot, 'worktree-missing-ref', ['repo-a'], {}, { refreshLocal: false })).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR'
    });
  });

  it('starts a repository-free workspace when no repo selection flags are provided', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    await initRoot(root);

    const started = await startTask(root, 'empty-selection', [], {});
    expect(started).toMatchObject({ resumed: false, repos: [] });
    expect((await readManifest(started.taskRoot as string)).repos).toEqual({});
  });

  it('adds registered repos to an existing task and is idempotent for compatible selections', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await makeSourceRepo(sources, 'repo-b');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'add-to-existing', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    await fs.appendFile(path.join(taskRoot, 'context', 'current-task.md'), '\nPreserve this task note.\n');

    await expect(addReposToTask(root, taskRoot, [], {}, { deps: 'off' })).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'At least one --repo, --business-repo, or --business-all is required for add-repo.'
    });

    const added = await addReposToTask(root, taskRoot, ['repo-a', 'repo-b'], {}, { deps: 'off' });
    expect(added).toMatchObject({
      taskRoot,
      workspaceFile: 'add-to-existing.code-workspace',
      workspacePath: path.join(taskRoot, 'add-to-existing.code-workspace'),
      repos: ['repo-a', 'repo-b'],
      addedRepos: ['repo-b'],
      alreadyPresentRepos: ['repo-a'],
      localRefresh: {
        enabled: true,
        repos: [expect.objectContaining({ repo: 'repo-b', status: 'skipped', reason: 'no-upstream' })]
      },
      dependencies: { autoInstall: false, readiness: 'unverified', status: 'removed' },
      doctor: { ok: true }
    });

    const manifest = await readManifest(taskRoot);
    expect(Object.keys(manifest.repos)).toEqual(['repo-a', 'repo-b']);
    expect(manifest.repos['repo-a'].runtime.materialization).toEqual({ type: 'worktree' });
    expect(manifest.repos['repo-b']).toMatchObject({
      path: 'repos/repo-b',
      base_ref: 'main',
      runtime: { checkout: { type: 'full' }, materialization: { type: 'worktree' } }
    });
    await expect(fs.access(path.join(taskRoot, 'repos', 'repo-a', '.git'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(taskRoot, 'repos', 'repo-b', '.git'))).resolves.toBeUndefined();

    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('- repo-a\n  - Path: repos/repo-a');
    expect(agents).toContain('- repo-b\n  - Path: repos/repo-b');
    const workspace = JSON.parse(await fs.readFile(path.join(taskRoot, 'add-to-existing.code-workspace'), 'utf8'));
    expect(workspace.folders).toEqual([
      { name: 'task-context', path: '.' },
      { name: 'repo-a', path: 'repos/repo-a' },
      { name: 'repo-b', path: 'repos/repo-b' }
    ]);
    await expect(fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).resolves.toContain(
      'Preserve this task note.'
    );

    await fs.writeFile(path.join(taskRoot, 'repos', 'repo-b', 'agent-note.txt'), 'keep me\n');
    const idempotent = await addReposToTask(
      root,
      taskRoot,
      ['repo-b'],
      { baseRefs: { 'repo-b': 'main' } },
      { refreshLocal: false }
    );
    expect(idempotent).toMatchObject({
      repos: ['repo-a', 'repo-b'],
      addedRepos: [],
      alreadyPresentRepos: ['repo-b'],
      localRefresh: { enabled: false, repos: [] },
      doctor: { ok: false, health: 'degraded', operational: true, summary: { drift: 1, error: 0 } },
      dependencies: { autoInstall: false, readiness: 'unverified', status: 'removed' }
    });
    await expect(fs.readFile(path.join(taskRoot, 'repos', 'repo-b', 'agent-note.txt'), 'utf8')).resolves.toBe('keep me\n');
  });

  it('starts a Cursor-only source backend task without cloning business repos', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    const { source, remote, remoteSha } = await makeRemoteBackedRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'source-mode', ['repo-a'], {}, { deps: 'off' });
    const taskRoot = started.taskRoot as string;
    const manifest = await readManifest(taskRoot);
    const repo = manifest.repos['repo-a'];
    expect(started).toMatchObject({
      localRefresh: { enabled: false, repos: [] },
      dependencies: { autoInstall: false, readiness: 'unverified', status: 'removed' },
      sourceBranchStatus: [
        {
          repo: 'repo-a',
          status: 'switched',
          reason: null,
          message: 'Source repo checked out to the task branch.',
          localPath: source,
          currentBranch: repo.task_branch,
          taskBranch: repo.task_branch,
          baseRef: 'main',
          baseRefResolvedSha: remoteSha,
          dirty: []
        }
      ],
      doctor: { ok: true }
    });
    expect(repo.path).toBe('repos/repo-a');
    expect(repo.runtime).toMatchObject({
      checkout: { type: 'full' },
      materialization: {
        type: 'dangerously-cursor-source',
        cursor_only: true,
        source_path: source,
        branch_status: {
          status: 'switched',
          reason: null,
          current_branch: repo.task_branch,
          task_branch: repo.task_branch,
          base_ref: 'main',
          base_ref_resolved_sha: remoteSha,
          dirty: []
        }
      }
    });
    expect(repo.base_ref_resolved_sha).toBe(remoteSha);
    await expect(fs.access(path.join(taskRoot, 'repos', 'repo-a'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(['branch', '--show-current'], source).stdout.trim()).toBe(repo.task_branch);
    expect(git(['rev-parse', 'HEAD'], source).stdout.trim()).toBe(remoteSha);

    const workspace = JSON.parse(await fs.readFile(path.join(taskRoot, 'source-mode.code-workspace'), 'utf8'));
    expect(workspace.folders).toEqual([
      { name: 'task-context', path: '.' },
      { name: 'repo-a', path: source }
    ]);
    await expect(fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8')).resolves.toContain('This workspace supports Cursor only.');
    await expect(fs.readFile(path.join(taskRoot, '.cursor', 'rules', 'task-context.mdc'), 'utf8')).resolves.toContain(
      'This workspace supports Cursor only.'
    );

    const status = await statusTask(taskRoot);
    expect((status.repos as Record<string, Record<string, unknown>>)['repo-a']).toMatchObject({
      path: source,
      logicalPath: 'repos/repo-a',
      origin: remote,
      materialization: 'dangerously-cursor-source',
      dirty: []
    });
    await expect(startTask(root, 'source-mode', ['repo-a'], {}, { deps: 'off' })).resolves.toMatchObject({
      resumed: true,
      dependencies: { autoInstall: false, readiness: 'unverified', status: 'removed' }
    });
    expect((await activeMirrorReferences(root))[mirrorPath(root, 'repo-a')] || []).not.toContain(taskRoot);
    expect(await endTask(root, taskRoot, false)).toMatchObject({ dryRun: true, hasBlock: false });

    await fs.writeFile(path.join(source, 'scratch.txt'), 'dirty\n');
    const dirtyDoctor = await doctorTask(taskRoot);
    expect(dirtyDoctor.ok).toBe(false);
    expect(JSON.stringify(dirtyDoctor)).toContain('scratch.txt');
    const dirtyEnd = await endTask(root, taskRoot, false);
    expect(dirtyEnd).toMatchObject({ dryRun: true, hasBlock: true });
    expect(JSON.stringify(dirtyEnd)).toContain('scratch.txt');
  });

  it('reports source backend local-only status and infers an omitted optional branch status', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    const source = await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'source-local-only', ['repo-a'], {}, { deps: 'off' });
    const taskRoot = started.taskRoot as string;
    const status = await statusTask(taskRoot);
    expect((status.repos as Record<string, Record<string, unknown>>)['repo-a']).toMatchObject({
      path: source,
      origin: null,
      materialization: 'dangerously-cursor-source',
      sourceBranch: {
        status: 'switched',
        currentBranch: expect.stringContaining('task/source-local-only/repo-a/'),
        message: 'Source repo checked out to the task branch.'
      }
    });

    const manifestWithoutBranchStatus = await readManifest(taskRoot);
    delete (manifestWithoutBranchStatus.repos['repo-a'].runtime.materialization as Record<string, unknown>).branch_status;
    await writeManifest(taskRoot, manifestWithoutBranchStatus);
    await expect(startTask(root, 'source-local-only', ['repo-a'], {}, { deps: 'off' })).resolves.toMatchObject({
      resumed: true,
      sourceBranchStatus: [
        {
          repo: 'repo-a',
          status: 'switched',
          message: 'Source repo checked out to the task branch.',
          currentBranch: manifestWithoutBranchStatus.repos['repo-a'].task_branch
        }
      ]
    });
  });

  it('rejects source backend resume when registry or manifest source fields drift', async () => {
    async function startSourceFixture(label: string): Promise<{ root: string; sources: string; source: string; taskRoot: string }> {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), `chora-${label}-root-`));
      const sources = await fs.mkdtemp(path.join(os.tmpdir(), `chora-${label}-src-`));
      await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
      const source = await makeSourceRepo(sources, 'repo-a');
      await scanRepos(root, sources, true);
      const started = await startTask(root, label, ['repo-a'], {}, { deps: 'off' });
      return { root, sources, source, taskRoot: started.taskRoot as string };
    }

    const missingLocal = await startSourceFixture('source-drift-missing-local');
    await writeRegistry(missingLocal.root, {
      repos: {
        'repo-a': {
          git_url: 'https://example.test/repo-a.git',
          source_preference: 'git-url-first',
          base_ref: 'main',
          read_only: false
        }
      }
    });
    await expect(startTask(missingLocal.root, 'source-drift-missing-local', ['repo-a'], {}, { deps: 'off' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'repo-a' }
    });

    const pathDrift = await startSourceFixture('source-drift-path');
    const otherSource = await makeSourceRepo(pathDrift.sources, 'repo-a-other');
    await writeRegistry(pathDrift.root, {
      repos: {
        'repo-a': { local_path: otherSource, source_preference: 'local-first', base_ref: 'main', read_only: false }
      }
    });
    await expect(startTask(pathDrift.root, 'source-drift-path', ['repo-a'], {}, { deps: 'off' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'repo-a' }
    });

    const manifestDrift = await startSourceFixture('source-drift-manifest');
    const driftedManifest = await readManifest(manifestDrift.taskRoot);
    driftedManifest.repos['repo-a'].source.local_path = path.join(manifestDrift.sources, 'elsewhere');
    await writeManifest(manifestDrift.taskRoot, driftedManifest);
    await expect(startTask(manifestDrift.root, 'source-drift-manifest', ['repo-a'], {}, { deps: 'off' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'repo-a' }
    });

    const gitUrlDrift = await startSourceFixture('source-drift-git-url');
    await writeRegistry(gitUrlDrift.root, {
      repos: {
        'repo-a': {
          local_path: gitUrlDrift.source,
          git_url: 'https://example.test/repo-a.git',
          source_preference: 'local-first',
          base_ref: 'main',
          read_only: false
        }
      }
    });
    await expect(startTask(gitUrlDrift.root, 'source-drift-git-url', ['repo-a'], {}, { deps: 'off' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'repo-a' }
    });
  });

  it('keeps dirty source backend repos in Cursor workspace without switching branches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    const source = await makeSourceRepo(sources, 'repo-a');
    await fs.writeFile(path.join(source, 'scratch.txt'), 'dirty\n');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'dirty-source', ['repo-a'], {}, { deps: 'off' });
    const taskRoot = started.taskRoot as string;
    const manifest = await readManifest(taskRoot);
    const repo = manifest.repos['repo-a'];

    expect(started).toMatchObject({
      doctor: { ok: false, health: 'degraded', operational: true, summary: { drift: 1, error: 0 } },
      dependencies: { autoInstall: false, readiness: 'unverified', status: 'removed' },
      sourceBranchStatus: [
        {
          repo: 'repo-a',
          status: 'skipped',
          reason: 'dirty-source-repo',
          message: expect.stringContaining('Branch switch did not succeed'),
          localPath: source,
          currentBranch: 'main',
          taskBranch: repo.task_branch,
          baseRef: 'main',
          baseRefResolvedSha: null,
          dirty: [expect.stringContaining('scratch.txt')]
        }
      ]
    });
    expect(repo.base_ref_resolved_sha).toBeNull();
    expect(repo.runtime.materialization).toMatchObject({
      type: 'dangerously-cursor-source',
      cursor_only: true,
      source_path: source,
      branch_status: {
        status: 'skipped',
        reason: 'dirty-source-repo',
        message: expect.stringContaining('Branch switch did not succeed'),
        current_branch: 'main',
        task_branch: repo.task_branch,
        base_ref: 'main',
        base_ref_resolved_sha: null,
        dirty: [expect.stringContaining('scratch.txt')]
      }
    });
    expect(git(['branch', '--show-current'], source).stdout.trim()).toBe('main');
    await expect(fs.access(path.join(taskRoot, 'repos', 'repo-a'))).rejects.toMatchObject({ code: 'ENOENT' });
    const workspace = JSON.parse(await fs.readFile(path.join(taskRoot, 'dirty-source.code-workspace'), 'utf8'));
    expect(workspace.folders).toContainEqual({ name: 'repo-a', path: source });

    const status = await statusTask(taskRoot);
    expect((status.repos as Record<string, Record<string, unknown>>)['repo-a']).toMatchObject({
      path: source,
      branch: 'main',
      dirty: [expect.stringContaining('scratch.txt')],
      sourceBranch: {
        status: 'skipped',
        reason: 'dirty-source-repo',
        message: expect.stringContaining('Branch switch did not succeed'),
        currentBranch: 'main',
        taskBranch: repo.task_branch,
        baseRefResolvedSha: null,
        dirty: [expect.stringContaining('scratch.txt')]
      }
    });
    const doctor = await doctorTask(taskRoot);
    expect(doctor).toMatchObject({ ok: false, health: 'degraded', operational: true, summary: { drift: 1, error: 0 } });
    expect(JSON.stringify(doctor)).toContain('Branch switch did not succeed');
    expect(JSON.stringify(doctor)).toContain('dirty-source-repo');
    const dirtyEnd = await endTask(root, taskRoot, false);
    expect(dirtyEnd).toMatchObject({ dryRun: true, hasBlock: true });
  });

  it('adds dirty source backend repos without switching branches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    const sourceB = await makeSourceRepo(sources, 'repo-b');
    await fs.writeFile(path.join(sourceB, 'scratch.txt'), 'dirty\n');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'add-dirty-source', ['repo-a'], {}, { deps: 'off' });
    const taskRoot = started.taskRoot as string;
    const added = await addReposToTask(
      root,
      taskRoot,
      ['repo-b'],
      {},
      { repoBackend: 'dangerously-cursor-source', deps: 'off' }
    );
    const manifest = await readManifest(taskRoot);
    const repoB = manifest.repos['repo-b'];
    expect(added).toMatchObject({
      addedRepos: ['repo-b'],
      localRefresh: { enabled: false, repos: [] },
      doctor: { ok: false, health: 'degraded', operational: true, summary: { drift: 1, error: 0 } },
      dependencies: { autoInstall: false, readiness: 'unverified', status: 'removed' },
      sourceBranchStatus: [
        {
          repo: 'repo-b',
          status: 'skipped',
          reason: 'dirty-source-repo',
          message: expect.stringContaining('Branch switch did not succeed'),
          localPath: sourceB,
          currentBranch: 'main',
          taskBranch: repoB.task_branch,
          dirty: [expect.stringContaining('scratch.txt')]
        }
      ]
    });
    expect(git(['branch', '--show-current'], sourceB).stdout.trim()).toBe('main');
    expect(repoB.base_ref_resolved_sha).toBeNull();
    await expect(fs.access(path.join(taskRoot, 'repos', 'repo-b'))).rejects.toMatchObject({ code: 'ENOENT' });
    const workspace = JSON.parse(await fs.readFile(path.join(taskRoot, 'add-dirty-source.code-workspace'), 'utf8'));
    expect(workspace.folders).toContainEqual({ name: 'repo-b', path: sourceB });
  });

  it('reports dirty detached source backend repos without switching branches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    const source = await makeSourceRepo(sources, 'repo-a');
    git(['checkout', '--detach', 'HEAD'], source);
    await fs.writeFile(path.join(source, 'scratch.txt'), 'dirty\n');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'dirty-detached-source', ['repo-a'], {}, { deps: 'off' });
    const taskRoot = started.taskRoot as string;
    expect(started).toMatchObject({
      sourceBranchStatus: [
        {
          repo: 'repo-a',
          status: 'skipped',
          reason: 'dirty-source-repo',
          message: expect.stringContaining('Branch switch did not succeed'),
          currentBranch: null,
          dirty: [expect.stringContaining('scratch.txt')]
        }
      ],
      doctor: { ok: false, health: 'degraded', operational: true, summary: { drift: 1, error: 0 } }
    });
    const status = await statusTask(taskRoot);
    expect((status.repos as Record<string, Record<string, unknown>>)['repo-a']).toMatchObject({
      branch: '',
      sourceBranch: {
        status: 'skipped',
        reason: 'dirty-source-repo',
        currentBranch: null
      }
    });
    await expect(startTask(root, 'dirty-detached-source', ['repo-a'], {}, { deps: 'off' })).resolves.toMatchObject({
      resumed: true,
      sourceBranchStatus: [
        {
          repo: 'repo-a',
          status: 'skipped',
          reason: 'dirty-source-repo',
          currentBranch: null
        }
      ]
    });
  });

  it('keeps the manifest backend on implicit resume and rejects an explicit backend change', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'backend-resume-conflict', ['repo-a'], {}, { deps: 'off' });
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });

    await expect(startTask(root, 'backend-resume-conflict', ['repo-a'], {}, { deps: 'off' })).resolves.toMatchObject({
      resumed: true,
      taskRoot: started.taskRoot
    });
    await expect(
      startTask(root, 'backend-resume-conflict', ['repo-a'], {}, { deps: 'off', repoBackend: 'dangerously-cursor-source' })
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Existing task uses different repo backend settings.',
      details: {
        repo: 'repo-a',
        existingRepoBackend: 'worktree',
        requestedRepoBackend: 'dangerously-cursor-source'
      }
    });
  });

  it('keeps source repos out of local refresh when an implicit resume preserves their backend', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'source-resume-refresh', ['repo-a'], {}, { deps: 'off' });
    expect(started.localRefresh).toEqual({ enabled: false, repos: [] });
    await initRoot(root, { repoBackend: 'worktree' });

    const resumed = await startTask(root, 'source-resume-refresh', ['repo-a'], {}, { deps: 'off' });

    expect(resumed).toMatchObject({
      resumed: true,
      taskRoot: started.taskRoot,
      localRefresh: { enabled: false, repos: [] }
    });
  });

  it('refreshes only mirror-backed repos when resuming a mixed-backend task', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    await makeSourceRepo(sources, 'repo-a');
    await makeSourceRepo(sources, 'repo-b');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'mixed-resume-refresh', ['repo-a'], {}, { deps: 'off' });
    const taskRoot = started.taskRoot as string;
    await initRoot(root, { repoBackend: 'worktree' });
    await addReposToTask(root, taskRoot, ['repo-b'], {}, { deps: 'off' });

    const resumed = await startTask(root, 'mixed-resume-refresh', ['repo-a', 'repo-b'], {}, { deps: 'off' });

    expect(resumed).toMatchObject({
      resumed: true,
      taskRoot,
      localRefresh: {
        enabled: true,
        repos: [
          {
            repo: 'repo-b',
            status: 'skipped',
            reason: 'no-upstream'
          }
        ]
      }
    });
  });

  it('returns repo-level source backend preparation failures', async () => {
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));

    const missingLocalRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    await initRoot(missingLocalRoot, { repoBackend: 'dangerously-cursor-source' });
    await writeRegistry(missingLocalRoot, {
      repos: {
        'repo-a': {
          git_url: 'https://example.test/repo-a.git',
          source_preference: 'git-url-first',
          base_ref: 'main',
          read_only: false
        }
      }
    });
    await expect(startTask(missingLocalRoot, 'missing-local', ['repo-a'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'repo-a', repoBackend: 'dangerously-cursor-source' }
    });
    await expectNoActiveTaskRoot(missingLocalRoot, 'missing-local');

    const notGitRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    await initRoot(notGitRoot, { repoBackend: 'dangerously-cursor-source' });
    const notGitPath = path.join(sources, 'not-git');
    await fs.mkdir(notGitPath);
    await writeRegistry(notGitRoot, {
      repos: {
        'repo-a': { local_path: notGitPath, source_preference: 'local-first', base_ref: 'main', read_only: false }
      }
    });
    await expect(startTask(notGitRoot, 'not-git', ['repo-a'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'repo-a', localPath: notGitPath, reason: 'not-a-git-repo' }
    });
    await expectNoActiveTaskRoot(notGitRoot, 'not-git');

    const statusFailRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    await initRoot(statusFailRoot, { repoBackend: 'dangerously-cursor-source' });
    const statusFailSource = await makeSourceRepo(sources, 'status-fail');
    await fs.writeFile(path.join(statusFailSource, '.git', 'index'), 'not a git index');
    await writeRegistry(statusFailRoot, {
      repos: {
        'repo-a': { local_path: statusFailSource, source_preference: 'local-first', base_ref: 'main', read_only: false }
      }
    });
    await expect(startTask(statusFailRoot, 'status-fail', ['repo-a'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'repo-a', localPath: statusFailSource, reason: 'git-status-failed' }
    });
    await expectNoActiveTaskRoot(statusFailRoot, 'status-fail');

    const fetchFailRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    await initRoot(fetchFailRoot, { repoBackend: 'dangerously-cursor-source' });
    const fetchFailSource = await makeSourceRepo(sources, 'fetch-fail');
    const missingRemote = path.join(sources, 'missing-remote.git');
    await writeRegistry(fetchFailRoot, {
      repos: {
        'repo-a': {
          local_path: fetchFailSource,
          git_url: missingRemote,
          source_preference: 'git-url-first',
          base_ref: 'main',
          read_only: false
        }
      }
    });
    await expect(startTask(fetchFailRoot, 'fetch-fail', ['repo-a'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'repo-a', localPath: fetchFailSource, reason: 'fetch-base-ref-failed' }
    });
    await expectNoActiveTaskRoot(fetchFailRoot, 'fetch-fail');

    const baseFailRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    await initRoot(baseFailRoot, { repoBackend: 'dangerously-cursor-source' });
    const baseFailSource = await makeSourceRepo(sources, 'base-fail');
    await writeRegistry(baseFailRoot, {
      repos: {
        'repo-a': { local_path: baseFailSource, source_preference: 'local-first', base_ref: 'missing-base', read_only: false }
      }
    });
    await expect(startTask(baseFailRoot, 'base-fail', ['repo-a'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'repo-a', localPath: baseFailSource, reason: 'resolve-base-ref-failed' }
    });
    await expectNoActiveTaskRoot(baseFailRoot, 'base-fail');

    const checkoutFailRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    await initRoot(checkoutFailRoot, { repoBackend: 'dangerously-cursor-source' });
    const checkoutFailSource = await makeSourceRepo(sources, 'checkout-fail');
    const currentSha = git(['rev-parse', 'HEAD'], checkoutFailSource).stdout.trim();
    await fs.writeFile(path.join(checkoutFailSource, '.git', 'refs', 'heads', 'task'), `${currentSha}\n`);
    await writeRegistry(checkoutFailRoot, {
      repos: {
        'repo-a': { local_path: checkoutFailSource, source_preference: 'local-first', base_ref: 'main', read_only: false }
      }
    });
    await expect(startTask(checkoutFailRoot, 'checkout-fail', ['repo-a'], {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'repo-a', localPath: checkoutFailSource, reason: 'checkout-task-branch-failed' }
    });
    await expectNoActiveTaskRoot(checkoutFailRoot, 'checkout-fail');
  });

  it('rejects add-repo when the existing workspace fails doctor after provisioning', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await makeSourceRepo(sources, 'repo-b');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'add-doctor-failure', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    git(['remote', 'set-url', 'origin', path.join(sources, 'wrong-origin')], path.join(taskRoot, 'repos', 'repo-a'));

    await expect(addReposToTask(root, taskRoot, ['repo-b'], {}, { deps: 'off', refreshLocal: false })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Task doctor failed after add-repo.',
      details: {
        taskRoot,
        doctor: expect.objectContaining({ ok: false })
      }
    });
  });

  it('refreshes local sources before maintained worktree materialization and reflects the result on start', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);

    // upstream-tracked: local clone of a bare remote so refreshLocal has work to do.
    const upstream = path.join(sources, 'tracked.git');
    git(['init', '--bare', '-b', 'main', upstream]);
    const tracked = path.join(sources, 'tracked');
    git(['clone', upstream, tracked]);
    git(['config', 'user.email', 'test@example.local'], tracked);
    git(['config', 'user.name', 'Chora Refresh Test'], tracked);
    await fs.writeFile(path.join(tracked, 'README.md'), '# tracked\n');
    git(['add', '.'], tracked);
    git(['commit', '-m', 'init'], tracked);
    git(['push', 'origin', 'main'], tracked);
    const beforeSha = git(['rev-parse', 'HEAD'], tracked).stdout.trim();
    const sidecar = path.join(sources, 'sidecar');
    git(['clone', upstream, sidecar]);
    git(['config', 'user.email', 'test@example.local'], sidecar);
    git(['config', 'user.name', 'Chora Refresh Sidecar'], sidecar);
    await fs.writeFile(path.join(sidecar, 'new.txt'), 'upstream advance\n');
    git(['add', '.'], sidecar);
    git(['commit', '-m', 'upstream advance'], sidecar);
    git(['push', 'origin', 'main'], sidecar);
    const advancedSha = git(['rev-parse', 'main'], upstream).stdout.trim();
    expect(advancedSha).not.toBe(beforeSha);

    // dirty: local worktree has uncommitted changes; refresh must skip it safely.
    // Clone from a bare upstream so the dirty check is the one that fires (a
    // worktree without an upstream would trip the no-upstream guard first).
    const dirtyUpstream = path.join(sources, 'dirty.git');
    git(['init', '--bare', '-b', 'main', dirtyUpstream]);
    const dirty = path.join(sources, 'dirty');
    git(['clone', dirtyUpstream, dirty]);
    git(['config', 'user.email', 'test@example.local'], dirty);
    git(['config', 'user.name', 'Chora Refresh Dirty'], dirty);
    await fs.writeFile(path.join(dirty, 'README.md'), '# dirty\n');
    git(['add', '.'], dirty);
    git(['commit', '-m', 'init'], dirty);
    git(['push', 'origin', 'main'], dirty);
    await fs.writeFile(path.join(dirty, 'scratch.txt'), 'untracked\n');

    await scanRepos(root, sources, true);

    const started = await startTask(root, 'refresh-default', ['tracked', 'dirty'], {});
    const refresh = started.localRefresh as { enabled: boolean; repos: Array<Record<string, unknown>> };
    expect(refresh.enabled).toBe(true);
    expect(refresh.repos).toHaveLength(2);
    const trackedEntry = refresh.repos.find((entry) => entry.repo === 'tracked');
    expect(trackedEntry).toMatchObject({
      status: 'pulled',
      reason: null,
      branch: 'main',
      upstream: 'origin/main',
      before: beforeSha,
      after: advancedSha
    });
    expect(refresh.repos.find((entry) => entry.repo === 'dirty')).toMatchObject({
      status: 'skipped',
      reason: 'dirty'
    });
    // After refresh, the tracked worktree itself advanced to the upstream tip.
    expect(git(['rev-parse', 'HEAD'], tracked).stdout.trim()).toBe(advancedSha);
    // And the task worktree picked up the advanced commit through the refreshed source.
    const manifest = await readManifest(started.taskRoot as string);
    expect(manifest.repos.tracked.base_ref_resolved_sha).toBe(advancedSha);

    // Opt-out: refreshLocal=false leaves the worktree untouched and reports it.
    const upstream2 = path.join(sources, 'optout.git');
    git(['init', '--bare', '-b', 'main', upstream2]);
    const optout = path.join(sources, 'optout');
    git(['clone', upstream2, optout]);
    git(['config', 'user.email', 'test@example.local'], optout);
    git(['config', 'user.name', 'Chora Refresh Opt-Out'], optout);
    await fs.writeFile(path.join(optout, 'README.md'), '# optout\n');
    git(['add', '.'], optout);
    git(['commit', '-m', 'init'], optout);
    git(['push', 'origin', 'main'], optout);
    const optoutBefore = git(['rev-parse', 'HEAD'], optout).stdout.trim();
    const optoutSidecar = path.join(sources, 'optout-sidecar');
    git(['clone', upstream2, optoutSidecar]);
    git(['config', 'user.email', 'test@example.local'], optoutSidecar);
    git(['config', 'user.name', 'Chora Refresh Opt-Out Sidecar'], optoutSidecar);
    await fs.writeFile(path.join(optoutSidecar, 'new.txt'), 'opt-out advance\n');
    git(['add', '.'], optoutSidecar);
    git(['commit', '-m', 'opt-out advance'], optoutSidecar);
    git(['push', 'origin', 'main'], optoutSidecar);
    await scanRepos(root, sources, true);

    const skipped = await startTask(root, 'refresh-off', ['optout'], {}, { refreshLocal: false });
    expect(skipped.localRefresh).toEqual({ enabled: false, repos: [] });
    expect(git(['rev-parse', 'HEAD'], optout).stdout.trim()).toBe(optoutBefore);
  });

  it('resolves the authoritative origin from git_url with a local-source fallback', () => {
    expect(expectedOrigin({ git_url: 'https://git.example.test/acme/repo.git', value: '/local/repo' })).toBe(
      'https://git.example.test/acme/repo.git'
    );
    expect(expectedOrigin({ git_url: null, value: '/local/repo' })).toBe('/local/repo');
  });

  it('keeps a worktree origin on git_url while using the local mirror as its common Git directory', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    const { source, remote, remoteSha, localSha } = await makeRemoteBackedRepo(sources, 'repo-a');
    expect(remoteSha).not.toBe(localSha);
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'remote-origin', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');

    // Authoritative origin is the remote git_url, not the local-first source.
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(remote);
    const status = await statusTask(taskRoot);
    expect((status.repos as Record<string, { origin: string }>)['repo-a'].origin).toBe(remote);

    expect(await fs.realpath(git(['rev-parse', '--git-common-dir'], repoPath).stdout.trim())).toBe(
      await fs.realpath(mirrorPath(root, 'repo-a'))
    );

    // base_ref was fetched from the remote tip, not from the ahead-of-remote local source.
    const manifest = await readManifest(taskRoot);
    expect(manifest.repos['repo-a'].base_ref_resolved_sha).toBe(remoteSha);
    expect(manifest.repos['repo-a'].base_ref_resolved_sha).not.toBe(localSha);
    expect(manifest.repos['repo-a'].source.git_url).toBe(remote);
    expect(manifest.repos['repo-a'].source.value).toBe(source);

    expect((await doctorTask(taskRoot)).ok).toBe(true);
  });

  it('starts only selected business repos and expands all business repos explicitly', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    const liveSource = await makeSourceRepo(sources, 'gateway_app');
    const serviceSource = await makeSourceRepo(sources, 'service_api');
    await writeRegistry(root, {
      repos: {
        gateway_app: {
          local_path: liveSource,
          source_preference: 'local-first',
          base_ref: 'main',
          read_only: false
        },
        service_api: {
          local_path: serviceSource,
          source_preference: 'local-first',
          base_ref: 'main',
          read_only: false
        }
      }
    });
    await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'full' });
    await addBusinessRepo(root, 'webapp', 'service_api', { type: 'full' });
    await addBusinessRepo(root, 'ops', 'service_api', { type: 'full' });

    const selected = await startTask(root, 'business-subset', [], {}, {
      businessRepoPairs: ['webapp/service_api'],
      refreshLocal: false
    });
    const subsetManifest = await readManifest(selected.taskRoot as string);
    expect(selected).toMatchObject({
      businesses: ['webapp'],
      businessRepoSelections: ['webapp/service_api'],
      repos: ['service_api']
    });
    expect(Object.keys(subsetManifest.repos)).toEqual(['service_api']);
    expect(subsetManifest.repos.service_api.runtime).toEqual({
      businesses: ['webapp'],
      checkout: { type: 'full' },
      materialization: { type: 'worktree' }
    });

    await expect(
      startTask(root, 'business-subset', [], {}, {
        businessAllNames: ['webapp'],
        refreshLocal: false
      })
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Existing task uses a different repo set.',
      details: {
        existingRepos: ['service_api'],
        requestedRepos: ['gateway_app', 'service_api']
      }
    });

    const allAndPair = await startTask(root, 'business-all-plus-pair', [], {}, {
      businessAllNames: ['webapp'],
      businessRepoPairs: ['ops/service_api'],
      refreshLocal: false
    });
    const allManifest = await readManifest(allAndPair.taskRoot as string);
    expect(allAndPair).toMatchObject({
      businesses: ['webapp', 'ops'],
      businessRepoSelections: ['webapp/gateway_app', 'webapp/service_api', 'ops/service_api'],
      repos: ['gateway_app', 'service_api']
    });
    expect(allAndPair.repoSelections).toEqual([
      { repo: 'gateway_app', businesses: ['webapp'], checkout: { type: 'full' } },
      { repo: 'service_api', businesses: ['webapp', 'ops'], checkout: { type: 'full' } }
    ]);
    expect(allManifest.repos.service_api.runtime).toEqual({
      businesses: ['webapp', 'ops'],
      checkout: { type: 'full' },
      materialization: { type: 'worktree' }
    });
  });

  it('rejects resume when business membership changes for the same repo checkout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    const serviceSource = await makeSourceRepo(sources, 'service_api');
    await writeRegistry(root, {
      repos: {
        service_api: {
          local_path: serviceSource,
          source_preference: 'local-first',
          base_ref: 'main',
          read_only: false
        }
      }
    });
    await addBusinessRepo(root, 'webapp', 'service_api', { type: 'full' });
    await addBusinessRepo(root, 'ops', 'service_api', { type: 'full' });

    await expect(startTask(root, 'business-membership', [], {}, { businessRepoPairs: ['webapp/service_api'], refreshLocal: false })).resolves.toMatchObject({
      resumed: false
    });
    await expect(startTask(root, 'business-membership', [], {}, { businessRepoPairs: ['ops/service_api'], refreshLocal: false })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Existing task uses different business membership.',
      details: {
        repo: 'service_api',
        existingBusinesses: ['webapp'],
        requestedBusinesses: ['ops']
      }
    });
  });

  it('fails doctor and restores the authoritative origin when worktree config drifts', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    const { source, remote } = await makeRemoteBackedRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'origin-drift', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');
    expect((await doctorTask(taskRoot)).ok).toBe(true);

    // Repointing origin back at the local-first source is unhealthy.
    git(['remote', 'set-url', 'origin', source], repoPath);
    const doctor = await doctorTask(taskRoot);
    expect(doctor.ok).toBe(false);
    const originCheck = (doctor.checks as Array<Record<string, unknown>>).find(
      (check) => check.repo === 'repo-a' && check.check === 'origin'
    );
    expect(originCheck).toMatchObject({ ok: false, expected: remote, actual: source });

    // Mirror refresh reasserts the per-worktree remote config before resume health checks.
    await expect(startTask(root, 'origin-drift', ['repo-a'], {})).resolves.toMatchObject({ resumed: true });
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toEqual([]);
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(remote);
  });

  it('doctors the display-name workspace file instead of a slug-derived decoy', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const started = await startTask(root, 'dynamic-doctor', ['repo-a'], {
      workspaceName: 'Dynamic Doctor Workspace'
    });
    const taskRoot = started.taskRoot as string;
    const workspacePath = started.workspacePath as string;
    expect(started.workspaceFile).toBe('Dynamic Doctor Workspace.code-workspace');

    await fs.writeFile(path.join(taskRoot, 'decoy.code-workspace'), '{}\n');
    await fs.rm(workspacePath);

    const doctor = await doctorTask(taskRoot);
    expect(doctor.ok).toBe(false);
    expect(JSON.stringify(doctor)).toContain('file:Dynamic Doctor Workspace.code-workspace');
    expect(JSON.stringify(doctor)).not.toContain('file:decoy.code-workspace');
  });

  it('resumes an existing task for the same slug and repo set', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    await expect(startTask(root, 'unknown-base-ref', ['repo-a'], { baseRefs: { 'repo-b': 'main' } })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
    const first = await startTask(root, 'resume-me', ['repo-a'], { goal: 'first context' });
    const taskRoot = first.taskRoot as string;
    await fs.appendFile(path.join(taskRoot, 'context', 'current-task.md'), '\nAgent-added note.\n');

    const second = await startTask(root, 'resume-me', ['repo-a'], { goal: 'second context', baseRefs: { 'repo-a': 'main' } });
    expect(second.taskRoot).toBe(taskRoot);
    expect(second.resumed).toBe(true);
    await expect(startTask(root, 'resume-me', ['repo-a'], { baseRefs: { 'repo-a': 'release/other' } })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
    await expect(startTask(root, 'resume-me', [], {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Existing task uses a different repo set.' });
    const currentTask = await fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8');
    expect(currentTask).toContain('Agent-added note.');
    expect(currentTask).toContain('first context');
    expect(currentTask).not.toContain('second context');
  });

  it('quarantines unhealthy repos on resume and blocks teardown until quarantine is inspected', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'quarantine-me', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');
    await fs.writeFile(path.join(repoPath, 'notes.patch'), 'important local patch\n');
    git(['checkout', '-b', 'wrong-branch'], repoPath);

    const resumed = await startTask(root, 'quarantine-me', ['repo-a'], {});
    expect(resumed.resumed).toBe(true);
    const quarantineEntries = await fs.readdir(path.join(taskRoot, 'quarantine'));
    expect(quarantineEntries.length).toBe(1);
    await expect(fs.readFile(path.join(taskRoot, 'quarantine', quarantineEntries[0], 'notes.patch'), 'utf8')).resolves.toContain(
      'important local patch'
    );

    const dryRun = await endTask(root, taskRoot, false);
    expect(dryRun.hasBlock).toBe(true);
    expect(JSON.stringify(dryRun)).toContain('quarantine-not-empty');
    await expect(endTask(root, taskRoot, true, { archiveUntracked: true })).rejects.toMatchObject({
      code: 'BLOCKING_STATE'
    });
  });

  it('blocks end --execute when git status cannot be read', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'broken-status', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;

    await fs.rm(path.join(taskRoot, 'repos', 'repo-a', '.git'), { recursive: true, force: true });
    const dryRun = await endTask(root, taskRoot, false);
    expect(dryRun.hasBlock).toBe(true);
    await expect(endTask(root, taskRoot, true, { archiveUntracked: true })).rejects.toMatchObject({
      code: 'BLOCKING_STATE'
    });
    await expect(fs.access(taskRoot)).resolves.toBeUndefined();
  });

  it('requires --archive-untracked before archiving protected untracked files', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'archive-env', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;
    await fs.writeFile(path.join(taskRoot, 'repos', 'repo-a', '.env.local'), 'SECRET=value\n');

    await expect(endTask(root, taskRoot, true)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
    const ended = await endTask(root, taskRoot, true, { archiveUntracked: true });
    const archiveRoot = ended.archiveRoot as string;
    await expect(fs.readFile(path.join(archiveRoot, 'protected-untracked', 'repo-a', '.env.local'), 'utf8')).resolves.toContain(
      'SECRET=value'
    );
    await expect(fs.access(taskRoot)).rejects.toBeTruthy();
  });

  it('folds ignored build dirs to delete, rescues protected and untracked, discards plain ignored', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'reclaim-classify', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;
    const repo = path.join(taskRoot, 'repos', 'repo-a');

    // Commit baseline dirs + .gitignore so ignored children surface at their own
    // depth instead of folding into an otherwise-empty parent directory.
    for (const dir of ['.rush', 'common', 'app']) {
      await fs.mkdir(path.join(repo, dir), { recursive: true });
      await fs.writeFile(path.join(repo, dir, '.keep'), '');
    }
    await fs.writeFile(
      path.join(repo, '.gitignore'),
      ['node_modules/', '.rush/temp/', 'common/temp/', 'dist/', 'app/.env', 'config.local', 'debug.log', ''].join('\n')
    );
    git(['config', 'user.email', 'test@example.local'], repo);
    git(['config', 'user.name', 'Chora Test'], repo);
    git(['add', '.'], repo);
    git(['commit', '-m', 'baseline'], repo);
    const baselineSha = git(['rev-parse', 'HEAD'], repo).stdout.trim();

    // Ignored build/cache trees -> delete (each folds to a single entry).
    await fs.mkdir(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'x');
    await fs.writeFile(path.join(repo, 'node_modules', 'a.js'), 'x');
    await fs.mkdir(path.join(repo, '.rush', 'temp'), { recursive: true });
    await fs.writeFile(path.join(repo, '.rush', 'temp', 'build.json'), 'x');
    await fs.mkdir(path.join(repo, 'common', 'temp'), { recursive: true });
    await fs.writeFile(path.join(repo, 'common', 'temp', 'install.lock'), 'x');
    await fs.mkdir(path.join(repo, 'dist'), { recursive: true });
    await fs.writeFile(path.join(repo, 'dist', 'out.js'), 'x');

    // Ignored but protected -> archive.
    await fs.writeFile(path.join(repo, 'app', '.env'), 'SECRET=1');
    await fs.writeFile(path.join(repo, 'config.local'), 'k=v');

    // Ignored and unprotected -> delete.
    await fs.writeFile(path.join(repo, 'debug.log'), 'noise');

    // Untracked real work -> archive.
    await fs.writeFile(path.join(repo, 'newcode.ts'), 'export const x = 1;\n');

    const dry = await endTask(root, taskRoot, false);
    expect(dry.hasBlock).toBe(false);
    // The baseline commit exists only on the task branch, so teardown must bundle it.
    expect(dry.requiresArchiveUnpushed).toBe(true);
    const plan = (
      dry.plan as Record<
        string,
        { block: string[]; archive: string[]; delete: string[]; unpushed: Array<{ sha: string; subject: string }> }
      >
    )['repo-a'];
    expect(plan.block).toEqual([]);
    expect(plan.unpushed).toEqual([{ sha: baselineSha, subject: 'baseline' }]);

    // node_modules folds to one entry; its inner files never appear individually.
    expect(plan.delete).toContain('node_modules/');
    expect(plan.delete.filter((entry) => entry.startsWith('node_modules/'))).toEqual(['node_modules/']);
    expect(plan.delete).toEqual(
      expect.arrayContaining(['node_modules/', '.rush/temp/', 'common/temp/', 'dist/', 'debug.log'])
    );
    expect(plan.archive).toEqual(expect.arrayContaining(['app/.env', 'config.local', 'newcode.ts']));
    expect(plan.archive).not.toContain('debug.log');
    expect(plan.delete).not.toContain('app/.env');

    // Executing rescues only the archive bucket, bundles the unpushed commit, then
    // removes the task root wholesale.
    await expect(endTask(root, taskRoot, true, { archiveUntracked: true })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has commits that no remote-tracking branch contains.'
    });
    const ended = await endTask(root, taskRoot, true, { archiveUntracked: true, archiveUnpushed: true });
    expect(ended.unpushedBundles).toEqual([
      expect.objectContaining({ repo: 'repo-a', bundle: path.join(ended.archiveRoot as string, 'unpushed', 'repo-a.bundle'), commits: [baselineSha] })
    ]);
    const protectedRoot = path.join(ended.archiveRoot as string, 'protected-untracked', 'repo-a');
    await expect(fs.readFile(path.join(protectedRoot, 'app', '.env'), 'utf8')).resolves.toContain('SECRET=1');
    await expect(fs.access(path.join(protectedRoot, 'config.local'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(protectedRoot, 'newcode.ts'))).resolves.toBeUndefined();
    await expect(fs.access(taskRoot)).rejects.toBeTruthy();
  });

  it('rejects pre-2.0 manifest schema before use', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const taskRoot = path.join(root, 'tasks', 'task-bad-1234');
    await fs.mkdir(path.join(taskRoot, 'context'), { recursive: true });
    await fs.writeFile(path.join(taskRoot, 'context', 'manifest.yaml'), 'schema_version: 2\nrepos: []\n');

    await expect(readManifest(taskRoot)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('rejects manifest repo paths outside repos/<name>', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const taskRoot = path.join(root, 'tasks', 'task-bad-path-1234');
    await fs.mkdir(path.join(taskRoot, 'context'), { recursive: true });
    await fs.writeFile(
      path.join(taskRoot, 'context', 'manifest.yaml'),
      `schema_version: 3
task:
  id: bad-path
  slug: bad-path
  workspace_name: null
  created_at: 2026-05-25T00:00:00.000Z
defaults:
  freshness_window_seconds: 300
repos:
  repo-a:
    source:
      canonical: /tmp/repo-a
      value: /tmp/repo-a
      type: local_path
      preference: local-first
      git_url: null
      local_path: /tmp/repo-a
    cache: /tmp/cache/repo-a.git
    path: ../outside
    base_ref: main
    base_ref_resolved_sha: null
    task_branch: task/bad-path/repo-a/1234
    read_only: false
    runtime:
      checkout:
        type: full
      materialization:
        type: worktree
    fetch:
      last_at: null
      last_status: unknown
`
    );

    await expect(readManifest(taskRoot)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('rejects unsafe manifest repo names before path resolution', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const taskRoot = path.join(root, 'tasks', 'task-bad-name-1234');
    await fs.mkdir(path.join(taskRoot, 'context'), { recursive: true });
    await fs.writeFile(
      path.join(taskRoot, 'context', 'manifest.yaml'),
      `schema_version: 3
task:
  id: bad-name
  slug: bad-name
  workspace_name: null
  created_at: 2026-05-25T00:00:00.000Z
defaults:
  freshness_window_seconds: 300
repos:
  ..:
    source:
      canonical: /tmp/repo-a
      value: /tmp/repo-a
      type: local_path
      preference: local-first
      git_url: null
      local_path: /tmp/repo-a
    cache: /tmp/cache/repo-a.git
    path: repos/..
    base_ref: main
    base_ref_resolved_sha: null
    task_branch: task/bad-name/repo-a/1234
    read_only: false
    runtime:
      checkout:
        type: full
      materialization:
        type: worktree
    fetch:
      last_at: null
      last_status: unknown
`
    );

    await expect(readManifest(taskRoot)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('refuses to reuse a mirror when the registry source changes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    const sourceA = await makeSourceRepo(sources, 'repo-a');
    const sourceB = await makeSourceRepo(sources, 'repo-b');

    await expect(ensureMirror(root, 'repo-a', localSource(sourceA), 0)).resolves.toMatchObject({
      status: 'initialized'
    });
    await expect(ensureMirror(root, 'repo-a', localSource(sourceB), 0)).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR'
    });
  });

  it('evaluates acceptance output structurally and rejects wrong root causes', async () => {
    const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-run-'));
    const answer = {
      entry_request: 'gateway_app gateway logid SMOKE-SSR-042',
      chain: [
        'gateway_app gateway forwards to web_ssr_app SSR',
        'web_ssr_app SSR calls activity_api page schema',
        'activity_api returns SCHEMA_CONFIG_MISSING',
        'client_app shows CSR fallback'
      ],
      root_cause: 'BFF/page config missing caused SCHEMA_CONFIG_MISSING.',
      user_visible_behavior: 'CSR fallback is visible in client_app.',
      evidence: [
        'gateway_app/logs/access.log',
        'web_ssr_app/logs/ssr.log',
        'activity_api/logs/api.log',
        'client_app/logs/client.log'
      ],
      confidence: 'high'
    };
    await fs.writeFile(path.join(runDir, 'agent.txt'), JSON.stringify(answer));
    await expect(evaluateAcceptance(runDir)).resolves.toMatchObject({ ok: true });

    answer.root_cause = 'BFF/page config missing caused SCHEMA_CONFIG_MISSING; not gateway route issue.';
    await fs.writeFile(path.join(runDir, 'agent.txt'), JSON.stringify(answer));
    await expect(evaluateAcceptance(runDir)).resolves.toMatchObject({ ok: true });

    answer.root_cause = 'gateway route bug caused the fallback.';
    await fs.writeFile(path.join(runDir, 'agent.txt'), JSON.stringify(answer));
    await expect(evaluateAcceptance(runDir)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('returns CLI failures for conflicting end flags and unhealthy doctor results', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'cli-failure', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const taskName = path.basename(taskRoot);

    const conflict = await runCli(['--root', root, '--json', 'end', taskName, '--dry-run', '--execute']);
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr).toContain('--dry-run and --execute cannot be used together');

    git(['config', '--worktree', '--unset', 'core.hooksPath'], path.join(taskRoot, 'repos', 'repo-a'));
    const doctor = await runCli(['--root', root, '--json', 'doctor', taskName]);
    expect(doctor.exitCode).toBe(1);
    expect(doctor.stderr).toContain('Task doctor failed');
  });
});

describe('deprecated dangerously-cursor-source backend warning', () => {
  const schemaDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'json-schemas');
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  let base: string;
  let root: string;
  let sources: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-source-deprecation-'));
    root = path.join(base, 'root');
    sources = path.join(base, 'sources');
    await fs.mkdir(sources);
    await fs.mkdir(path.join(base, 'config'));
    vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(base, { recursive: true, force: true });
  });

  async function expectSchemaValid(schemaName: string, label: string, envelope: unknown): Promise<void> {
    if (!ajv.getSchema(schemaName)) {
      ajv.addSchema(JSON.parse(await fs.readFile(path.join(schemaDir, schemaName), 'utf8')), schemaName);
    }
    const validate = ajv.getSchema(schemaName)!;
    expect(validate(envelope), `${schemaName} rejected ${label}: ${JSON.stringify(validate.errors, null, 2)}`).toBe(true);
  }

  async function cliJson(args: string[]): Promise<{ ok: boolean; command: string; data: Record<string, unknown> }> {
    const result = await runCli(['--root', root, '--json', ...args]);
    expect(result.exitCode, `${args.join(' ')}: ${result.stderr}`).toBe(0);
    return JSON.parse(result.stdout);
  }

  it('warns from start --repo-backend dangerously-cursor-source, its dry run, and a resume without the flag', async () => {
    await initRoot(root);
    const source = await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const startArgs = ['start', 'explicit-source', '--repo', 'repo-a'];

    const dryRun = await cliJson([...startArgs, '--repo-backend', 'dangerously-cursor-source', '--dry-run']);
    expect(dryRun.data).toMatchObject({ dryRun: true, resumed: false, repos: ['repo-a'], warning: sourceBackendDeprecation() });
    await expectSchemaValid('start-result.schema.json', 'source-backed start dry run', dryRun);
    await expect(fs.access(dryRun.data.taskRoot as string)).rejects.toMatchObject({ code: 'ENOENT' });

    const started = await cliJson([...startArgs, '--repo-backend', 'dangerously-cursor-source']);
    expect(started.data).toMatchObject({
      resumed: false,
      warning: sourceBackendDeprecation(),
      sourceBranchStatus: [{ repo: 'repo-a', status: 'switched', localPath: source }]
    });
    await expectSchemaValid('start-result.schema.json', 'source-backed start', started);
    const taskRoot = started.data.taskRoot as string;
    expect((await readManifest(taskRoot)).repos['repo-a'].runtime.materialization).toMatchObject({
      type: 'dangerously-cursor-source',
      source_path: source
    });

    // The task keeps its source-backed repo, so resuming it without the flag still warns.
    const resumedDryRun = await cliJson([...startArgs, '--dry-run']);
    expect(resumedDryRun.data).toMatchObject({ dryRun: true, resumed: true, taskRoot, warning: sourceBackendDeprecation() });
    await expectSchemaValid('start-result.schema.json', 'source-backed resume dry run', resumedDryRun);
    const resumed = await cliJson(startArgs);
    expect(resumed.data).toMatchObject({ resumed: true, taskRoot, warning: sourceBackendDeprecation() });
    await expectSchemaValid('start-result.schema.json', 'source-backed resume', resumed);
  });

  it('warns from start on a configured dangerously-cursor-source default and keeps warning for that task', async () => {
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    for (const name of ['repo-a', 'repo-b', 'repo-c']) {
      await makeSourceRepo(sources, name);
    }
    await scanRepos(root, sources, true);

    await expect(startTask(root, 'default-source', ['repo-a'], {}, { dryRun: true })).resolves.toMatchObject({
      dryRun: true,
      warning: sourceBackendDeprecation()
    });
    const started = await startTask(root, 'default-source', ['repo-a'], {});
    expect(started).toMatchObject({ resumed: false, warning: sourceBackendDeprecation() });
    const taskRoot = started.taskRoot as string;
    expect((await readManifest(taskRoot)).repos['repo-a'].runtime.materialization).toMatchObject({ type: 'dangerously-cursor-source' });

    // An explicit worktree backend overrides the deprecated default; that task has nothing to warn about.
    const worktreeOptions = { repoBackend: 'worktree', refreshLocal: false } as const;
    const worktreeDryRun = await startTask(root, 'explicit-worktree', ['repo-b'], {}, { ...worktreeOptions, dryRun: true });
    expect(worktreeDryRun).toMatchObject({ dryRun: true, repos: ['repo-b'] });
    expect(worktreeDryRun).not.toHaveProperty('warning');
    const worktreeStart = await startTask(root, 'explicit-worktree', ['repo-b'], {}, worktreeOptions);
    expect(worktreeStart).toMatchObject({ resumed: false, repos: ['repo-b'] });
    expect(worktreeStart).not.toHaveProperty('warning');

    // Returning the default to worktree does not rewrite the older source-backed repo: resume and a worktree add-repo still warn.
    await setRepoBackend(root, 'worktree');
    await expect(startTask(root, 'default-source', ['repo-a'], {})).resolves.toMatchObject({
      resumed: true,
      taskRoot,
      warning: sourceBackendDeprecation()
    });
    await expect(addReposToTask(root, taskRoot, ['repo-c'], {}, { refreshLocal: false, dryRun: true })).resolves.toMatchObject({
      dryRun: true,
      addedRepos: ['repo-c'],
      warning: sourceBackendDeprecation()
    });
    await expect(addReposToTask(root, taskRoot, ['repo-c'], {}, { refreshLocal: false })).resolves.toMatchObject({
      addedRepos: ['repo-c'],
      warning: sourceBackendDeprecation()
    });
    expect((await readManifest(taskRoot)).repos['repo-c'].runtime.materialization).toEqual({ type: 'worktree' });
  });

  it('warns from add-repo whenever the task, including the repos it adds, has a source-backed repo', async () => {
    await initRoot(root);
    for (const name of ['repo-a', 'repo-b', 'repo-c', 'repo-d']) {
      await makeSourceRepo(sources, name);
    }
    await scanRepos(root, sources, true);
    const started = await cliJson(['start', 'add-warning', '--repo', 'repo-a', '--no-refresh-local']);
    expect(started.data).not.toHaveProperty('warning');
    await expectSchemaValid('start-result.schema.json', 'worktree start', started);
    const taskRoot = started.data.taskRoot as string;
    const taskName = path.basename(taskRoot);

    async function addRepo(args: string[], label: string): Promise<{ dryRun: Record<string, unknown>; added: Record<string, unknown> }> {
      const dryRun = await cliJson(['add-repo', taskName, ...args, '--no-refresh-local', '--dry-run']);
      await expectSchemaValid('add-repo-result.schema.json', `${label} dry run`, dryRun);
      const added = await cliJson(['add-repo', taskName, ...args, '--no-refresh-local']);
      await expectSchemaValid('add-repo-result.schema.json', label, added);
      return { dryRun: dryRun.data, added: added.data };
    }

    const worktreeOnly = await addRepo(['--repo', 'repo-b'], 'worktree-only add-repo');
    expect(worktreeOnly.dryRun).toMatchObject({ dryRun: true, addedRepos: ['repo-b'] });
    expect(worktreeOnly.dryRun).not.toHaveProperty('warning');
    expect(worktreeOnly.added).toMatchObject({ addedRepos: ['repo-b'] });
    expect(worktreeOnly.added).not.toHaveProperty('warning');

    const sourceAdd = await addRepo(['--repo', 'repo-c', '--repo-backend', 'dangerously-cursor-source'], 'source-backed add-repo');
    expect(sourceAdd.dryRun).toMatchObject({ dryRun: true, addedRepos: ['repo-c'], warning: sourceBackendDeprecation() });
    expect(sourceAdd.added).toMatchObject({ addedRepos: ['repo-c'], warning: sourceBackendDeprecation() });

    const worktreeIntoSourceTask = await addRepo(['--repo', 'repo-d'], 'worktree add-repo into a source-backed task');
    expect(worktreeIntoSourceTask.dryRun).toMatchObject({ dryRun: true, addedRepos: ['repo-d'], warning: sourceBackendDeprecation() });
    expect(worktreeIntoSourceTask.added).toMatchObject({ addedRepos: ['repo-d'], warning: sourceBackendDeprecation() });
    const alreadyPresent = await cliJson(['add-repo', taskName, '--repo', 'repo-d', '--no-refresh-local']);
    expect(alreadyPresent.data).toMatchObject({ addedRepos: [], alreadyPresentRepos: ['repo-d'], warning: sourceBackendDeprecation() });

    const manifest = await readManifest(taskRoot);
    expect(Object.keys(manifest.repos).sort()).toEqual(['repo-a', 'repo-b', 'repo-c', 'repo-d']);
    expect(manifest.repos).toMatchObject({
      'repo-a': { runtime: { materialization: { type: 'worktree' } } },
      'repo-b': { runtime: { materialization: { type: 'worktree' } } },
      'repo-c': { runtime: { materialization: { type: 'dangerously-cursor-source' } } },
      'repo-d': { runtime: { materialization: { type: 'worktree' } } }
    });
  });

});
