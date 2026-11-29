import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as cache from './cache.js';
import { initRoot } from './init.js';
import { rootPaths } from './paths.js';
import { addRepo, readRegistry, writeRegistry } from './registry.js';
import { pullRegisteredRepos } from './repo-pull.js';
import { git } from './shell.js';

async function makeUpstreamRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, `${name}.git`);
  await fs.mkdir(repo, { recursive: true });
  git(['init', '--bare', '-b', 'main', repo]);
  return repo;
}

async function cloneFromUpstream(parent: string, upstream: string, name: string): Promise<string> {
  const local = path.join(parent, name);
  git(['clone', upstream, local]);
  git(['config', 'user.email', 'test@example.local'], local);
  git(['config', 'user.name', 'Chora Repo Pull Test'], local);
  await fs.writeFile(path.join(local, 'README.md'), `# ${name}\n`);
  git(['add', '.'], local);
  git(['commit', '-m', 'init'], local);
  git(['push', 'origin', 'main'], local);
  return local;
}

async function commitAndPushFromAnotherClone(parent: string, upstream: string, label: string): Promise<void> {
  const sidecar = path.join(parent, `sidecar-${label}`);
  git(['clone', upstream, sidecar]);
  git(['config', 'user.email', 'test@example.local'], sidecar);
  git(['config', 'user.name', 'Chora Repo Pull Sidecar'], sidecar);
  await fs.writeFile(path.join(sidecar, `${label}.txt`), `${label}\n`);
  git(['add', '.'], sidecar);
  git(['commit', '-m', label], sidecar);
  git(['push', 'origin', 'main'], sidecar);
  await fs.rm(sidecar, { recursive: true, force: true });
}

async function makeWorkspaceRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-pull-root-'));
  await initRoot(root);
  return root;
}

describe('pullRegisteredRepos', () => {
  it('classifies every documented local-pull outcome and refreshes mirrors', async () => {
    const root = await makeWorkspaceRoot();
    const upstreams = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-pull-upstream-'));
    const workdirs = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-pull-local-'));

    // happy: clean worktree with a new upstream commit -> pulled with before != after
    const happyUpstream = await makeUpstreamRepo(upstreams, 'happy');
    const happyLocal = await cloneFromUpstream(workdirs, happyUpstream, 'happy');
    await commitAndPushFromAnotherClone(workdirs, happyUpstream, 'happy-new');
    await addRepo(root, 'happy', { localPath: happyLocal });

    // up-to-date: clean worktree, no new commits upstream -> pulled with before == after
    const upToDateUpstream = await makeUpstreamRepo(upstreams, 'uptodate');
    const upToDateLocal = await cloneFromUpstream(workdirs, upToDateUpstream, 'uptodate');
    await addRepo(root, 'uptodate', { localPath: upToDateLocal });

    // dirty: untracked file present -> skipped/dirty
    const dirtyUpstream = await makeUpstreamRepo(upstreams, 'dirty');
    const dirtyLocal = await cloneFromUpstream(workdirs, dirtyUpstream, 'dirty');
    await fs.writeFile(path.join(dirtyLocal, 'untracked.txt'), 'dirty\n');
    await addRepo(root, 'dirty', { localPath: dirtyLocal });

    // no-upstream: branch has no tracking -> skipped/no-upstream
    const orphanUpstream = await makeUpstreamRepo(upstreams, 'orphan');
    const orphanLocal = await cloneFromUpstream(workdirs, orphanUpstream, 'orphan');
    git(['checkout', '-b', 'feature/no-upstream'], orphanLocal);
    await addRepo(root, 'orphan', { localPath: orphanLocal });

    // detached: HEAD detached at the initial commit -> skipped/detached
    const detachedUpstream = await makeUpstreamRepo(upstreams, 'detached');
    const detachedLocal = await cloneFromUpstream(workdirs, detachedUpstream, 'detached');
    const detachedSha = git(['rev-parse', 'HEAD'], detachedLocal).stdout.trim();
    git(['checkout', '--detach', detachedSha], detachedLocal);
    await addRepo(root, 'detached', { localPath: detachedLocal });

    // not-git-worktree: local_path exists but has no .git -> skipped/not-git-worktree
    // Pair it with a working git_url so the mirror step still succeeds.
    const notWorktreeUpstream = await makeUpstreamRepo(upstreams, 'notworktree');
    await cloneFromUpstream(workdirs, notWorktreeUpstream, 'notworktree-seed');
    const notWorktreeLocal = path.join(workdirs, 'notworktree-fake');
    await fs.mkdir(notWorktreeLocal, { recursive: true });
    await fs.writeFile(path.join(notWorktreeLocal, 'README.md'), 'not a worktree\n');
    await addRepo(root, 'notworktree', {
      localPath: notWorktreeLocal,
      gitUrl: notWorktreeUpstream,
      baseRef: 'main'
    });

    // no-local-path: only git_url registered -> skipped/no-local-path, mirror still fetches.
    const remoteOnlyUpstream = await makeUpstreamRepo(upstreams, 'remoteonly');
    await cloneFromUpstream(workdirs, remoteOnlyUpstream, 'remoteonly-seed');
    await addRepo(root, 'remoteonly', { gitUrl: remoteOnlyUpstream, baseRef: 'main' });

    // non-ff: diverged history -> failed/non-ff
    const divergedUpstream = await makeUpstreamRepo(upstreams, 'diverged');
    const divergedLocal = await cloneFromUpstream(workdirs, divergedUpstream, 'diverged');
    await commitAndPushFromAnotherClone(workdirs, divergedUpstream, 'diverged-remote');
    git(['reset', '--hard', 'HEAD~0'], divergedLocal);
    await fs.writeFile(path.join(divergedLocal, 'local-only.txt'), 'local diverging\n');
    git(['add', '.'], divergedLocal);
    git(['commit', '-m', 'local diverging commit'], divergedLocal);
    await addRepo(root, 'diverged', { localPath: divergedLocal });

    // fetch-failed: rewire origin to a non-existent path -> failed/fetch-failed
    const fetchFailUpstream = await makeUpstreamRepo(upstreams, 'fetchfail');
    const fetchFailLocal = await cloneFromUpstream(workdirs, fetchFailUpstream, 'fetchfail');
    git(['remote', 'set-url', 'origin', path.join(upstreams, 'does-not-exist.git')], fetchFailLocal);
    await addRepo(root, 'fetchfail', { localPath: fetchFailLocal });

    // mirror failure: mirror directory exists but is not a bare repo -> mirrorFetch.failed,
    // while local pull still succeeds.
    const mirrorFailUpstream = await makeUpstreamRepo(upstreams, 'mirrorfail');
    const mirrorFailLocal = await cloneFromUpstream(workdirs, mirrorFailUpstream, 'mirrorfail');
    await addRepo(root, 'mirrorfail', { localPath: mirrorFailLocal });
    await fs.mkdir(cache.mirrorPath(root, 'mirrorfail'), { recursive: true });

    const result = await pullRegisteredRepos(root);
    expect(result.repos.map((entry) => entry.repo)).toEqual([
      'detached',
      'dirty',
      'diverged',
      'fetchfail',
      'happy',
      'mirrorfail',
      'notworktree',
      'orphan',
      'remoteonly',
      'uptodate'
    ]);

    const byName = Object.fromEntries(result.repos.map((entry) => [entry.repo, entry]));

    expect(byName.happy.localPull).toMatchObject({
      status: 'pulled',
      reason: null,
      branch: 'main',
      upstream: 'origin/main'
    });
    expect(byName.happy.localPull.before).not.toBe(byName.happy.localPull.after);
    expect(byName.happy.mirrorFetch).toMatchObject({ status: 'initialized', error: null });

    expect(byName.uptodate.localPull).toMatchObject({ status: 'pulled', reason: null });
    expect(byName.uptodate.localPull.before).toBe(byName.uptodate.localPull.after);

    expect(byName.dirty.localPull).toMatchObject({ status: 'skipped', reason: 'dirty', branch: 'main' });
    expect(byName.orphan.localPull).toMatchObject({ status: 'skipped', reason: 'no-upstream' });
    expect(byName.detached.localPull).toMatchObject({ status: 'skipped', reason: 'detached' });
    expect(byName.notworktree.localPull).toMatchObject({ status: 'skipped', reason: 'not-git-worktree' });
    expect(byName.notworktree.mirrorFetch).toMatchObject({ status: 'initialized', error: null });
    expect(byName.remoteonly.localPull).toMatchObject({
      status: 'skipped',
      reason: 'no-local-path',
      localPath: null
    });
    expect(byName.remoteonly.mirrorFetch).toMatchObject({ status: 'initialized', error: null });

    expect(byName.diverged.localPull).toMatchObject({ status: 'failed', reason: 'non-ff' });
    expect(byName.diverged.localPull.stderr).toBeTruthy();

    expect(byName.fetchfail.localPull).toMatchObject({ status: 'failed', reason: 'fetch-failed' });
    expect(byName.fetchfail.localPull.stderr).toBeTruthy();

    expect(byName.mirrorfail.localPull.status).toBe('pulled');
    expect(byName.mirrorfail.mirrorFetch).toMatchObject({
      status: 'failed',
      mirror: null,
      lastFetchAt: null,
      error: { code: 'GIT_CACHE_ERROR' }
    });

    expect(result.summary).toMatchObject({
      total: 10,
      localPulled: 3,
      localSkipped: 5,
      localFailed: 2,
      mirrorFailed: 1
    });
    expect(result.summary.mirrorFetched + result.summary.mirrorFailed).toBe(result.summary.total);
  }, 90_000);

  it('filters by name and rejects unknown repos', async () => {
    const root = await makeWorkspaceRoot();
    const upstreams = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-pull-upstream-'));
    const workdirs = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-pull-local-'));
    const alphaUpstream = await makeUpstreamRepo(upstreams, 'alpha');
    const alphaLocal = await cloneFromUpstream(workdirs, alphaUpstream, 'alpha');
    const bravoUpstream = await makeUpstreamRepo(upstreams, 'bravo');
    const bravoLocal = await cloneFromUpstream(workdirs, bravoUpstream, 'bravo');
    await addRepo(root, 'alpha', { localPath: alphaLocal });
    await addRepo(root, 'bravo', { localPath: bravoLocal });

    const filtered = await pullRegisteredRepos(root, ['bravo', 'bravo']);
    expect(filtered.repos.map((entry) => entry.repo)).toEqual(['bravo']);
    expect(filtered.summary.total).toBe(1);

    await expect(pullRegisteredRepos(root, ['alpha', 'nonexistent', 'also-missing'])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: {
        missingRepos: ['also-missing', 'nonexistent'],
        availableRepos: ['alpha', 'bravo']
      }
    });
  });

  it('returns an empty result when no repos are registered', async () => {
    const root = await makeWorkspaceRoot();
    const empty = await pullRegisteredRepos(root);
    expect(empty).toEqual({
      repos: [],
      summary: {
        total: 0,
        localPulled: 0,
        localSkipped: 0,
        localFailed: 0,
        mirrorFetched: 0,
        mirrorFailed: 0
      }
    });
  });

  it('demotes unexpected non-CliError throws from ensureMirror to a failed entry', async () => {
    const root = await makeWorkspaceRoot();
    const upstreams = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-pull-upstream-'));
    const workdirs = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-pull-local-'));
    const upstream = await makeUpstreamRepo(upstreams, 'unexpected');
    const local = await cloneFromUpstream(workdirs, upstream, 'unexpected');
    await addRepo(root, 'unexpected', { localPath: local });

    // Stage an unparseable mirror metadata file: readLastFetch parses it lazily,
    // so the throw escapes ensureMirror unwrapped.
    await fs.writeFile(rootPaths(root).lastFetch, 'not-json');

    const result = await pullRegisteredRepos(root);
    const entry = result.repos.find((repoEntry) => repoEntry.repo === 'unexpected');
    expect(entry?.mirrorFetch.status).toBe('failed');
    expect(entry?.mirrorFetch.error?.code).toBeTruthy();
  });

  it('records mirror status when the registry entry resolves only to a git_url', async () => {
    // A git_url-only entry exercises the git-url-first branch of resolveRepoSource
    // through the batch path so mirror initialization without local_path is covered.
    const root = await makeWorkspaceRoot();
    const upstreams = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-pull-upstream-'));
    const workdirs = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-repo-pull-local-'));
    const upstream = await makeUpstreamRepo(upstreams, 'remote-pref');
    await cloneFromUpstream(workdirs, upstream, 'remote-pref-seed');

    const registry = await readRegistry(root);
    registry.repos['remote-pref'] = {
      git_url: upstream,
      source_preference: 'git-url-first',
      base_ref: 'main',
      read_only: false
    };
    await writeRegistry(root, registry);

    const result = await pullRegisteredRepos(root, ['remote-pref']);
    const entry = result.repos[0];
    expect(entry.repo).toBe('remote-pref');
    expect(entry.localPull).toMatchObject({ status: 'skipped', reason: 'no-local-path' });
    expect(entry.mirrorFetch).toMatchObject({ status: 'initialized', error: null });
  });
});
