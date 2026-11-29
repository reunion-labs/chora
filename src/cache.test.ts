import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeMirrorReferences,
  cacheGc,
  ensureMirror,
  fetchRegisteredCache,
  inspectCache,
  mirrorPath,
  rebuildCache,
  unlockCache
} from './cache.js';
import { initRoot } from './init.js';
import { resetTestDistribution, useFakeCheckoutProvider } from './testing/index.js';
import { readManifest, writeManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { setPoolRepo } from './pool-config.js';
import { fillPool } from './pool-fill.js';
import { listPool, poolPaths } from './pool-store.js';
import { addRepo, readRegistry, requireRepo, scanRepos } from './registry.js';
import { git, run } from './shell.js';
import { addReposToTask, doctorTask, startTask } from './task.js';
import type { Manifest } from './types.js';

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Cache Test'], repo);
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

function manifestWithCache(
  root: string,
  taskName: string,
  repoName: string,
  mode: 'worktree' | 'dangerously-cursor-source' | 'fake' = 'worktree'
): Manifest {
  return {
    schema_version: 3,
    task: {
      id: taskName,
      slug: taskName,
      workspace_name: null,
      created_at: '2026-05-25T00:00:00.000Z'
    },
    defaults: {
      freshness_window_seconds: 300
    },
    repos: {
      [repoName]: {
        source: localSource(`/tmp/${repoName}`),
        cache: mirrorPath(root, repoName),
        path: `repos/${repoName}`,
        base_ref: 'main',
        base_ref_resolved_sha: null,
        task_branch: `task/${taskName}/${repoName}/id`,
        read_only: false,
        runtime:
          mode === 'fake'
            ? {
                checkout: { type: 'fake' },
                materialization: { type: 'fake' },
                fake: { selectors: ['packages/a'] }
              }
            : mode === 'dangerously-cursor-source'
              ? {
                  checkout: { type: 'full' },
                  materialization: { type: mode, cursor_only: true, source_path: `/tmp/${repoName}` }
                }
              : { checkout: { type: 'full' }, materialization: { type: mode } },
        fetch: {
          last_at: null,
          last_status: 'unknown'
        }
      }
    }
  };
}

async function startWorktreeTask(root: string, slug: string): Promise<string> {
  const started = await startTask(root, slug, ['repo-a'], {}, { refreshLocal: false });
  return started.taskRoot as string;
}

// Every value of `remote.lfsdefault` in a mirror, which Git LFS reads to find the remote whose endpoint it talks to.
function remoteLfsDefault(mirror: string): string[] {
  return git(['-C', mirror, 'config', '--get-all', 'remote.lfsdefault'], undefined, true).stdout.split('\n').filter(Boolean);
}

afterEach(() => {
  resetTestDistribution();
  vi.restoreAllMocks();
});

describe('mirror cache behavior', () => {
  it('reports fresh, fetched, failed, corrupt, and locked mirror states', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-src-'));
    const source = await makeSourceRepo(sources, 'repo-a');
    await initRoot(root);

    await expect(ensureMirror(root, 'repo-a', localSource(source), 0)).resolves.toMatchObject({
      status: 'initialized'
    });
    await expect(ensureMirror(root, 'repo-a', localSource(source))).resolves.toMatchObject({
      status: 'fresh'
    });

    await fs.writeFile(path.join(source, 'CHANGE.md'), 'change\n');
    git(['add', '.'], source);
    git(['commit', '-m', 'change'], source);
    await expect(ensureMirror(root, 'repo-a', localSource(source), 0)).resolves.toMatchObject({
      status: 'fetched'
    });

    await fs.rm(source, { recursive: true, force: true });
    await expect(ensureMirror(root, 'repo-a', localSource(source), 0)).resolves.toMatchObject({
      status: 'stale-fetch-failed'
    });

    await fs.mkdir(mirrorPath(root, 'not-bare'), { recursive: true });
    await expect(ensureMirror(root, 'not-bare', localSource('/tmp/not-bare'), 0)).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR'
    });

    const noRemote = mirrorPath(root, 'no-remote');
    git(['init', '--bare', noRemote]);
    await expect(ensureMirror(root, 'no-remote', localSource('/tmp/no-remote'), 0)).rejects.toMatchObject({
      details: expect.objectContaining({ actual: null })
    });

    await fs.mkdir(path.join(rootPaths(root).locks, 'locked.lock'), { recursive: true });
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1).mockReturnValue(60001);
    await expect(ensureMirror(root, 'locked', localSource('/tmp/locked'), 0)).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR'
    });
  });

  it('converges normalizeMirrorRemote when a mirror carries both origin and chora-source remotes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-src-'));
    const source = await makeSourceRepo(sources, 'both-remotes');
    await initRoot(root);

    // First provision initializes the canonical mirror remote.
    await expect(ensureMirror(root, 'both-remotes', localSource(source), 0)).resolves.toMatchObject({
      status: 'initialized'
    });
    const mirror = mirrorPath(root, 'both-remotes');

    // Simulate the (practically unreachable) both-remotes state left by an
    // interrupted initialization or manual edit: a stray `origin` alongside the
    // canonical `chora-source`.
    git(['-C', mirror, 'remote', 'add', 'origin', source]);
    expect(git(['-C', mirror, 'remote'], undefined, true).stdout.trim().split('\n').sort()).toEqual(['origin', 'chora-source'].sort());

    // normalizeMirrorRemote (via ensureMirror) must converge without throwing:
    // drop the stray origin and keep a single canonical chora-source remote.
    await expect(ensureMirror(root, 'both-remotes', localSource(source), 0)).resolves.toMatchObject({
      status: 'fetched'
    });
    expect(git(['-C', mirror, 'remote'], undefined, true).stdout.trim()).toBe('chora-source');
    expect(git(['-C', mirror, 'config', '--get-all', 'remote.chora-source.fetch'], undefined, true).stdout.trim()).toBe(
      '+refs/heads/*:refs/remotes/chora-source/*'
    );
    expect(git(['-C', mirror, 'config', '--get', 'remote.chora-source.mirror'], undefined, true).stdout.trim()).toBe(
      'false'
    );

    // Idempotent: a subsequent run stays converged on the single remote.
    await expect(ensureMirror(root, 'both-remotes', localSource(source), 0)).resolves.toMatchObject({
      status: 'fetched'
    });
    expect(git(['-C', mirror, 'remote'], undefined, true).stdout.trim()).toBe('chora-source');
  });

  it('points Git LFS at the mirror\'s own remote when it creates a mirror and whenever it normalizes one', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-src-'));
    const source = await makeSourceRepo(sources, 'lfs-default');
    await initRoot(root);
    const mirror = mirrorPath(root, 'lfs-default');

    await expect(ensureMirror(root, 'lfs-default', localSource(source), 0)).resolves.toMatchObject({ status: 'initialized' });
    expect(remoteLfsDefault(mirror)).toEqual(['chora-source']);

    // A mirror that a chora without this setting normalized gets it on the next call,
    // also when that call finds the mirror fresh and fetches nothing.
    git(['-C', mirror, 'config', '--unset', 'remote.lfsdefault']);
    expect(remoteLfsDefault(mirror)).toEqual([]);
    await expect(ensureMirror(root, 'lfs-default', localSource(source))).resolves.toMatchObject({ status: 'fresh' });
    expect(remoteLfsDefault(mirror)).toEqual(['chora-source']);

    // Another value is put back, and the setting stays one value however often it is written.
    git(['-C', mirror, 'config', 'remote.lfsdefault', 'origin']);
    await expect(ensureMirror(root, 'lfs-default', localSource(source), 0)).resolves.toMatchObject({ status: 'fetched' });
    await expect(ensureMirror(root, 'lfs-default', localSource(source), 0)).resolves.toMatchObject({ status: 'fetched' });
    expect(remoteLfsDefault(mirror)).toEqual(['chora-source']);
  });

  it('sets it while renaming the origin remote that git clone --mirror leaves, and while dropping a stray one', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-src-'));
    const source = await makeSourceRepo(sources, 'legacy');
    await initRoot(root);
    // A mirror from before the remote was renamed: plain `git clone --mirror`, nothing else done to it.
    const mirror = mirrorPath(root, 'legacy');
    git(['clone', '--mirror', source, mirror]);
    expect(git(['-C', mirror, 'remote']).stdout.trim()).toBe('origin');
    expect(remoteLfsDefault(mirror)).toEqual([]);

    await expect(ensureMirror(root, 'legacy', localSource(source), 0)).resolves.toMatchObject({ status: 'fetched' });
    expect(git(['-C', mirror, 'remote']).stdout.trim()).toBe('chora-source');
    expect(remoteLfsDefault(mirror)).toEqual(['chora-source']);

    // The both-remotes state: the stray origin goes, and the setting is there afterwards.
    git(['-C', mirror, 'remote', 'add', 'origin', source]);
    git(['-C', mirror, 'config', '--unset', 'remote.lfsdefault']);
    await expect(ensureMirror(root, 'legacy', localSource(source), 0)).resolves.toMatchObject({ status: 'fetched' });
    expect(git(['-C', mirror, 'remote']).stdout.trim()).toBe('chora-source');
    expect(remoteLfsDefault(mirror)).toEqual(['chora-source']);
  });

  it('invents neither a remote nor an LFS default for a mirror directory that has no remote', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-root-'));
    await initRoot(root);
    const mirror = mirrorPath(root, 'no-remote');
    git(['init', '--bare', mirror]);

    await expect(ensureMirror(root, 'no-remote', localSource('/tmp/no-remote'), 0)).rejects.toMatchObject({
      details: expect.objectContaining({ actual: null })
    });

    expect(git(['-C', mirror, 'remote']).stdout.trim()).toBe('');
    expect(remoteLfsDefault(mirror)).toEqual([]);
  });

  it('handles missing mirror directories and lock creation errors', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-root-'));
    await expect(inspectCache(root)).resolves.toEqual([]);

    await initRoot(root);
    await fs.chmod(rootPaths(root).locks, 0o500);
    try {
      await expect(ensureMirror(root, 'permission-denied', localSource('/tmp/missing'), 0)).rejects.toMatchObject({
        code: 'EACCES'
      });
    } finally {
      await fs.chmod(rootPaths(root).locks, 0o700);
    }
  });

  it('inspects active references and rebuilds inactive mirrors', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-src-'));
    await initRoot(root);
    const source = await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    await expect(activeMirrorReferences(path.join(root, 'no-such-root'))).resolves.toEqual({});
    await fs.writeFile(path.join(rootPaths(root).tasks, 'plain-file'), 'skip');
    await fs.mkdir(path.join(rootPaths(root).tasks, 'task-without-manifest'));
    await expect(activeMirrorReferences(root)).resolves.toEqual({});

    const taskRoot = await startWorktreeTask(root, 'cache-active');
    const active = await activeMirrorReferences(root);
    expect(active[mirrorPath(root, 'repo-a')]).toContain(taskRoot);
    await expect(rebuildCache(root, 'repo-a', { local_path: source, base_ref: 'main', source_preference: 'local-first', read_only: false }, false)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });

    await fs.rm(taskRoot, { recursive: true, force: true });
    await expect(rebuildCache(root, 'repo-a', { local_path: source, base_ref: 'main', source_preference: 'local-first', read_only: false }, false)).resolves.toMatchObject({
      dryRun: true
    });
    await expect(rebuildCache(root, 'repo-a', { local_path: source, base_ref: 'main', source_preference: 'local-first', read_only: false }, true)).resolves.toMatchObject({
      dryRun: false,
      fetched: { status: 'initialized' }
    });

    await fs.writeFile(path.join(rootPaths(root).mirrors, 'skip.txt'), 'skip');
    await fs.mkdir(path.join(rootPaths(root).mirrors, 'skip-dir'));
    await fs.mkdir(path.join(rootPaths(root).mirrors, 'orphan.git'));
    const inspected = await inspectCache(root);
    expect(inspected.map((entry) => entry.repo)).toContain('repo-a');
    expect(inspected.find((entry) => entry.repo === 'orphan')?.lastFetch).toBeNull();
    expect(inspected.map((entry) => entry.repo)).not.toContain('skip-dir');
    await expect(cacheGc(root)).resolves.toMatchObject({ destructivePrune: false });

    await expect(fetchRegisteredCache(root, 'missing', undefined as never)).rejects.toMatchObject({
      code: 'CONFIG_ERROR'
    });
  });

  it('collects worktree manifests and unknown types, and ignores source and provider-backed materializations that need no mirror', async () => {
    useFakeCheckoutProvider();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-root-'));
    await initRoot(root);
    const worktreeTask = path.join(rootPaths(root).tasks, 'task-worktree');
    const sourceTask = path.join(rootPaths(root).tasks, 'task-source');
    const fakeTask = path.join(rootPaths(root).tasks, 'task-fake');
    await writeManifest(worktreeTask, manifestWithCache(root, 'task-worktree', 'repo-a', 'worktree'));
    await writeManifest(sourceTask, manifestWithCache(root, 'task-source', 'repo-a', 'dangerously-cursor-source'));
    await writeManifest(fakeTask, manifestWithCache(root, 'task-fake', 'repo-a', 'fake'));
    // The same shape with its provider not loaded: it may use the mirror, so the mirror stays referenced.
    const unknownTask = path.join(rootPaths(root).tasks, 'task-unknown');
    await writeManifest(unknownTask, manifestWithCache(root, 'task-unknown', 'repo-a', 'fake'));
    resetTestDistribution();
    const known = await activeMirrorReferences(root);
    expect(known[mirrorPath(root, 'repo-a')]).toEqual([fakeTask, unknownTask, worktreeTask]);
    useFakeCheckoutProvider();
    await fs.rm(unknownTask, { recursive: true });

    const refs = await activeMirrorReferences(root);

    expect(refs[mirrorPath(root, 'repo-a')]).toEqual([worktreeTask]);
  });

  it('reaps stale cache locks, refuses live locks without force, and isolates corrupted manifests', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-root-'));
    await initRoot(root);

    await expect(unlockCache(root, 'no-lock')).resolves.toMatchObject({ removed: false, reason: 'no-lock' });

    const noOwnerLockDir = path.join(rootPaths(root).locks, 'no-owner.lock');
    await fs.mkdir(noOwnerLockDir, { recursive: true });
    await expect(unlockCache(root, 'no-owner')).resolves.toMatchObject({ removed: true, owner: null });

    const badLockDir = path.join(rootPaths(root).locks, 'bad.lock');
    await fs.mkdir(badLockDir, { recursive: true });
    await fs.writeFile(path.join(badLockDir, 'owner'), 'not-a-pid\n2026-05-28T00:00:00.000Z\n');
    await expect(unlockCache(root, 'bad')).resolves.toMatchObject({ removed: true, owner: null });

    const zeroLockDir = path.join(rootPaths(root).locks, 'zero.lock');
    await fs.mkdir(zeroLockDir, { recursive: true });
    await fs.writeFile(path.join(zeroLockDir, 'owner'), '0\n2026-05-28T00:00:00.000Z\n');
    await expect(unlockCache(root, 'zero')).resolves.toMatchObject({ removed: true, owner: { pid: 0 } });

    const deadLockDir = path.join(rootPaths(root).locks, 'dead.lock');
    await fs.mkdir(deadLockDir, { recursive: true });
    await fs.writeFile(path.join(deadLockDir, 'owner'), `99999999\n${new Date().toISOString()}\n`);
    await expect(unlockCache(root, 'dead')).resolves.toMatchObject({
      removed: true,
      owner: { pid: 99999999 }
    });

    const liveLockDir = path.join(rootPaths(root).locks, 'live.lock');
    await fs.mkdir(liveLockDir, { recursive: true });
    await fs.writeFile(path.join(liveLockDir, 'owner'), `${process.pid}\n${new Date().toISOString()}\n`);
    await expect(unlockCache(root, 'live')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: expect.objectContaining({ repo: 'live' })
    });
    await expect(unlockCache(root, 'live', { force: true })).resolves.toMatchObject({
      removed: true,
      forced: true
    });

    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-src-'));
    const reapSource = await makeSourceRepo(sources, 'reap-target');
    const staleLockDir = path.join(rootPaths(root).locks, 'reap-target.lock');
    await fs.mkdir(staleLockDir, { recursive: true });
    await fs.writeFile(path.join(staleLockDir, 'owner'), `99999999\n${new Date().toISOString()}\n`);
    await expect(ensureMirror(root, 'reap-target', localSource(reapSource), 0)).resolves.toMatchObject({
      status: 'initialized'
    });

    const agedLockDir = path.join(rootPaths(root).locks, 'aged.lock');
    await fs.mkdir(agedLockDir, { recursive: true });
    await fs.writeFile(path.join(agedLockDir, 'owner'), `${process.pid}\n2000-01-01T00:00:00.000Z\n`);
    const agedSource = await makeSourceRepo(sources, 'aged');
    await expect(ensureMirror(root, 'aged', localSource(agedSource), 0)).resolves.toMatchObject({
      status: 'initialized'
    });

    const baddateLockDir = path.join(rootPaths(root).locks, 'baddate.lock');
    await fs.mkdir(baddateLockDir, { recursive: true });
    await fs.writeFile(path.join(baddateLockDir, 'owner'), `99999998\nnot-a-timestamp\n`);
    const baddateSource = await makeSourceRepo(sources, 'baddate');
    await expect(ensureMirror(root, 'baddate', localSource(baddateSource), 0)).resolves.toMatchObject({
      status: 'initialized'
    });

    const noNewlineLockDir = path.join(rootPaths(root).locks, 'no-newline.lock');
    await fs.mkdir(noNewlineLockDir, { recursive: true });
    await fs.writeFile(path.join(noNewlineLockDir, 'owner'), '99999997');
    const noNewlineSource = await makeSourceRepo(sources, 'no-newline');
    await expect(ensureMirror(root, 'no-newline', localSource(noNewlineSource), 0)).resolves.toMatchObject({
      status: 'initialized'
    });


    const busyLockDir = path.join(rootPaths(root).locks, 'busy.lock');
    await fs.mkdir(busyLockDir, { recursive: true });
    await fs.writeFile(path.join(busyLockDir, 'owner'), `${process.pid}\n${new Date().toISOString()}\n`);
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(0) // deadline = 60_000
      .mockReturnValueOnce(1) // tryReapStaleLock ageMs (reap returns false: live owner, fresh stamp)
      .mockReturnValueOnce(100) // first Date.now > deadline check -> sleep + continue
      .mockReturnValue(60_001); // second loop deadline check -> throw
    await expect(ensureMirror(root, 'busy', localSource('/tmp/busy'), 0)).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR',
      message: expect.stringContaining('Timed out')
    });
    nowSpy.mockRestore();

    const goodTask = path.join(rootPaths(root).tasks, 'task-good');
    const corruptTask = path.join(rootPaths(root).tasks, 'task-corrupt');
    await writeManifest(goodTask, manifestWithCache(root, 'task-good', 'repo-good'));
    await fs.mkdir(path.join(corruptTask, 'context'), { recursive: true });
    await fs.writeFile(path.join(corruptTask, 'context', 'manifest.yaml'), '- not\n- an\n- object\n');
    const refs = await activeMirrorReferences(root);
    expect(refs[mirrorPath(root, 'repo-good')]).toEqual([goodTask]);
    expect(Object.keys(refs)).toHaveLength(1);
  });
});

// The tests below use the real git-lfs, as a developer's machine has it. They are skipped where it is not installed
// and where it is older than 3.0, which added `remote.lfsdefault` (the CI image's Debian package is a 2.x).
const lfsVersion = run('git', ['lfs', 'version'], { allowFailure: true });
const lfsMajor = lfsVersion.status === 0 ? Number(/git-lfs\/(\d+)\./.exec(lfsVersion.stdout)?.[1] ?? 0) : 0;

describe.skipIf(lfsMajor < 3)('a repository that keeps files in Git LFS', () => {
  const content = Buffer.alloc(4096, 'chora keeps this in Git LFS\n');
  let base = '';
  let root = '';

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-lfs-'));
    root = path.join(base, 'root');
    // The Git configuration of a developer who uses Git LFS and has a push default. Git LFS counts every
    // `remote.<name>.*` key as a remote, `remote.pushDefault` included, and picks the only remote on its own
    // just as long as it sees exactly one: this is what stops it from finding the mirror's remote by itself.
    const gitconfig = path.join(base, 'user.gitconfig');
    await fs.writeFile(
      gitconfig,
      '[user]\n\tname = Fixture\n\temail = fixture@example.local\n[init]\n\tdefaultBranch = main\n[remote]\n\tpushDefault = origin\n'
    );
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
    vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
    run('git', ['lfs', 'install', '--skip-repo']);
    await initRoot(root);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(base, { recursive: true, force: true });
  });

  // A bare repository that stands in for the hosting service and keeps the LFS objects in its own `lfs/`
  // directory (a file:// endpoint), and the clone that history is authored in.
  async function createLfsRepo(name: string): Promise<{ origin: string; work: string }> {
    const origin = path.join(base, `${name}.git`);
    const work = path.join(base, `${name}-work`);
    git(['init', '-q', '--bare', '-b', 'main', origin]);
    git(['clone', '-q', origin, work]);
    await fs.writeFile(path.join(work, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    await fs.writeFile(path.join(work, 'asset.bin'), content);
    await fs.writeFile(path.join(work, 'README.md'), `# ${name}\n`);
    git(['add', '-A'], work);
    git(['commit', '-q', '-m', 'LFS content'], work);
    git(['lfs', 'push', 'origin', 'main'], work);
    git(['push', '-q', 'origin', 'HEAD:refs/heads/main'], work);
    // The fixture proves nothing unless the object is in the origin's store, and what Git itself holds is a pointer.
    const oid = createHash('sha256').update(content).digest('hex');
    await fs.access(path.join(origin, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid));
    expect(git(['--git-dir', origin, 'cat-file', '-s', 'main:asset.bin']).stdout.trim()).not.toBe(String(content.length));
    return { origin, work };
  }

  // Whether the checkout holds the real file, not the pointer that is committed, and Git LFS agrees.
  async function expectLfsFile(checkout: string): Promise<void> {
    expect((await fs.readFile(path.join(checkout, 'asset.bin'))).equals(content)).toBe(true);
    expect(git(['lfs', 'ls-files'], checkout).stdout).toMatch(/ \* asset\.bin$/m);
  }

  it('checks out its LFS files for a new task', async () => {
    const { origin } = await createLfsRepo('lfs-start');
    await addRepo(root, 'lfs-start', { gitUrl: origin, baseRef: 'main' });

    const started = await startTask(root, 'lfs-start', ['lfs-start'], {}, { deps: 'off', refreshLocal: false });

    const taskRoot = started.taskRoot as string;
    await expectLfsFile(path.join(taskRoot, (await readManifest(taskRoot)).repos['lfs-start'].path));
    expect(remoteLfsDefault(mirrorPath(root, 'lfs-start'))).toEqual(['chora-source']);
    expect(started).toMatchObject({ doctor: { ok: true } });
  }, 60_000);

  it('checks out its LFS files for a repository added to a task', async () => {
    const first = await createLfsRepo('lfs-first');
    const second = await createLfsRepo('lfs-second');
    await addRepo(root, 'lfs-first', { gitUrl: first.origin, baseRef: 'main' });
    await addRepo(root, 'lfs-second', { gitUrl: second.origin, baseRef: 'main' });
    const taskRoot = (await startTask(root, 'lfs-add', ['lfs-first'], {}, { deps: 'off', refreshLocal: false })).taskRoot as string;

    const added = await addReposToTask(root, taskRoot, ['lfs-second'], {}, { deps: 'off', refreshLocal: false });

    expect(added).toMatchObject({ addedRepos: ['lfs-second'], doctor: { ok: true } });
    await expectLfsFile(path.join(taskRoot, (await readManifest(taskRoot)).repos['lfs-second'].path));
    expect((await doctorTask(taskRoot)).ok).toBe(true);
  }, 60_000);

  it('builds its pool entries with their LFS files', async () => {
    const { origin } = await createLfsRepo('lfs-pool');
    await addRepo(root, 'lfs-pool', { gitUrl: origin, baseRef: 'main' });
    await fetchRegisteredCache(root, 'lfs-pool', requireRepo(await readRegistry(root), 'lfs-pool'));
    await setPoolRepo(root, 'lfs-pool', { depth: '1', maxSize: '1g' });

    const filled = (await fillPool(root, ['lfs-pool'], { settleMs: 0 })).repos[0];

    expect(filled).toMatchObject({ repo: 'lfs-pool', status: 'ok', error: null });
    const ready = (await listPool(poolPaths(root, 'lfs-pool'))).ready;
    expect(ready).toHaveLength(1);
    await expectLfsFile(ready[0].worktree);
  }, 60_000);

  // Local-first: the registry entry has a local clone, so the mirror is cloned from it, while the worktree's
  // `origin` is the git_url that the local clone itself has as its origin.
  async function startLocalFirstTask(): Promise<{ origin: string; work: string; checkout: string }> {
    const { origin, work } = await createLfsRepo('lfs-local');
    await addRepo(root, 'lfs-local', { localPath: work });
    const started = await startTask(root, 'lfs-local', ['lfs-local'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    return { origin, work, checkout: path.join(taskRoot, (await readManifest(taskRoot)).repos['lfs-local'].path) };
  }

  it('checks out its LFS files from the local clone that the mirror was made from', async () => {
    const { origin, work, checkout } = await startLocalFirstTask();

    expect(git(['--git-dir', mirrorPath(root, 'lfs-local'), 'remote', 'get-url', 'chora-source']).stdout.trim()).toBe(work);
    expect(git(['remote', 'get-url', 'origin'], checkout).stdout.trim()).toBe(origin);
    await expectLfsFile(checkout);
  }, 60_000);

  // The mirror's `remote.lfsdefault` serves the checkout; the worktree's own `remote.lfsdefault = origin` then sends later
  // LFS commands to the repository's git_url, which differs from the mirror's source for a local-first entry.
  it('keeps Git LFS in a task worktree on its own origin once it is checked out', async () => {
    const { work, checkout } = await startLocalFirstTask();
    await expectLfsFile(checkout);

    // Only the origin has the object now: the local clone and the mirror drop theirs, and so does the checkout.
    await fs.rm(path.join(work, '.git', 'lfs'), { recursive: true, force: true });
    await fs.rm(path.join(mirrorPath(root, 'lfs-local'), 'lfs'), { recursive: true, force: true });
    await fs.rm(path.join(checkout, 'asset.bin'));

    const pull = git(['lfs', 'pull'], checkout, true);

    expect(pull.status, pull.stderr).toBe(0);
    await expectLfsFile(checkout);
  }, 60_000);
});

// Git rewrites the remote URL through url.<base>.insteadOf, so `git remote get-url`
// of a mirror reports the rewritten URL. The rules live in this test's own Git
// global config file; the user's ~/.gitconfig and the system config are never read.
describe('a reused mirror whose source a url.<base>.insteadOf rule rewrites', () => {
  let base = '';
  let root = '';
  let sources = '';
  let gitconfig = '';

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-insteadof-'));
    root = path.join(base, 'root');
    sources = path.join(base, 'sources');
    gitconfig = path.join(base, 'user.gitconfig');
    await fs.writeFile(gitconfig, '');
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
    await initRoot(root);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(base, { recursive: true, force: true });
  });

  function rule(baseUrl: string, insteadOf: string): void {
    git(['config', '--file', gitconfig, `url.${baseUrl}.insteadOf`, insteadOf]);
  }

  function gitUrlSource(url: string) {
    return { canonical: url, value: url, type: 'git_url' as const, preference: 'git-url-first' as const, git_url: url, local_path: null };
  }

  const remoteUrl = (mirror: string) => git(['-C', mirror, 'remote', 'get-url', 'chora-source']).stdout.trim();

  it('fetches into a mirror of an https source that the rule sends to another URL, instead of calling it a different source', async () => {
    const source = await makeSourceRepo(sources, 'repo-a');
    rule(`${sources}/`, 'https://code.example/org/');
    const https = gitUrlSource('https://code.example/org/repo-a');

    await expect(ensureMirror(root, 'repo-a', https, 0)).resolves.toMatchObject({ status: 'initialized' });
    const mirror = mirrorPath(root, 'repo-a');
    expect(git(['-C', mirror, 'config', '--get', 'remote.chora-source.url']).stdout.trim()).toBe(https.value);
    expect(remoteUrl(mirror)).toBe(source);

    await fs.writeFile(path.join(source, 'CHANGE.md'), 'change\n');
    git(['add', '.'], source);
    git(['commit', '-m', 'change'], source);
    const head = git(['rev-parse', 'HEAD'], source).stdout.trim();
    await expect(ensureMirror(root, 'repo-a', https, 0)).resolves.toMatchObject({ status: 'fetched' });
    expect(git(['--git-dir', mirror, 'rev-parse', 'refs/remotes/chora-source/main']).stdout.trim()).toBe(head);
    await expect(ensureMirror(root, 'repo-a', https)).resolves.toMatchObject({ status: 'fresh' });
  });

  it('keeps using a mirror created before a rule appeared that rewrites its local source', async () => {
    const source = await makeSourceRepo(sources, 'repo-a');
    await expect(ensureMirror(root, 'repo-a', localSource(source), 0)).resolves.toMatchObject({ status: 'initialized' });
    rule(`file://${sources}/`, `${sources}/`);
    expect(remoteUrl(mirrorPath(root, 'repo-a'))).toBe(`file://${source}`);

    await expect(ensureMirror(root, 'repo-a', localSource(source), 0)).resolves.toMatchObject({ status: 'fetched' });
  });

  it('still refuses a mirror whose source is another repository or host under the same rule', async () => {
    const source = await makeSourceRepo(sources, 'repo-a');
    await makeSourceRepo(sources, 'repo-b');
    rule(`${sources}/`, 'https://code.example/org/');
    await ensureMirror(root, 'repo-a', gitUrlSource('https://code.example/org/repo-a'), 0);
    const mirror = mirrorPath(root, 'repo-a');

    for (const expected of ['https://code.example/org/repo-b', 'https://other.example/org/repo-a', source.replace(/repo-a$/, 'repo-b')]) {
      const value = expected.startsWith('https://') ? gitUrlSource(expected) : localSource(expected);
      await expect(ensureMirror(root, 'repo-a', value, 0)).rejects.toMatchObject({
        code: 'GIT_CACHE_ERROR',
        message: 'Mirror source does not match registry entry.',
        details: { repo: 'repo-a', mirror, expected, actual: source }
      });
    }
  });
});
