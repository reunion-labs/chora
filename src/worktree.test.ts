import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { git, run } from './shell.js';
import {
  addPoolWorktree,
  addWorktreeAtCommit,
  changedPathCount,
  commitTreeStats,
  configureWorktreeRepo,
  lockedWorktrees,
  moveWorktree,
  prepareWorktreeMirror,
  refreshWorktreeIndex,
  switchWorktreeDetached,
  switchWorktreeToBranch,
  unlockWorktree,
  worktreeCleanliness,
  worktreeHead
} from './worktree.js';

let base = '';
let source = '';
let mirror = '';

function commitAll(message: string): string {
  git(['add', '-A'], source);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', message], source);
  return git(['rev-parse', 'HEAD'], source).stdout.trim();
}

function fetchSource(): void {
  git(['--git-dir', mirror, 'fetch', '-q', source, '+main:refs/heads/main']);
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-worktree-'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(base, 'user.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  await fs.writeFile(path.join(base, 'user.gitconfig'), '');
  source = path.join(base, 'source');
  mirror = path.join(base, 'mirror.git');
  await fs.mkdir(source);
  git(['init', '-q', '-b', 'main'], source);
  for (let index = 0; index < 12; index += 1) {
    await fs.writeFile(path.join(source, `file-${index}.txt`), `file ${index}\n`);
  }
  commitAll('init');
  git(['clone', '-q', '--mirror', source, mirror]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

describe('prepareWorktreeMirror', () => {
  it('writes extensions.worktreeConfig once and only reads it afterwards', async () => {
    const enabled = () => git(['--git-dir', mirror, 'config', '--get', 'extensions.worktreeConfig'], undefined, true);
    expect(enabled().status).not.toBe(0);
    prepareWorktreeMirror(mirror);
    expect(enabled().stdout.trim()).toBe('true');

    // A second writer would collide with a concurrent one on config.lock, so a
    // mirror that has the setting is not written to again: a held lock proves it.
    const lock = path.join(mirror, 'config.lock');
    await fs.writeFile(lock, '');
    expect(() => prepareWorktreeMirror(mirror)).not.toThrow();
    await fs.rm(lock);
  });
});

describe('pool worktree mechanics', () => {
  it('adds a detached, configured, clean worktree and switches and moves it', async () => {
    const first = git(['--git-dir', mirror, 'rev-parse', 'main']).stdout.trim();
    const pooled = path.join(base, 'pool', 'entry');
    await fs.mkdir(path.dirname(pooled));
    addPoolWorktree({ mirror, repoName: 'alpha', worktreePath: pooled, sha: first, origin: source, checkoutWorkers: 2 });

    expect(worktreeHead(pooled)).toEqual({ commit: first, branch: null });
    expect(git(['config', '--worktree', '--get', 'core.bare'], pooled).stdout.trim()).toBe('false');
    expect(git(['remote', 'get-url', 'origin'], pooled).stdout.trim()).toBe(source);
    refreshWorktreeIndex(pooled);
    expect(worktreeCleanliness(pooled)).toBe('clean');

    await fs.appendFile(path.join(source, 'file-0.txt'), 'more\n');
    await fs.writeFile(path.join(source, 'added.txt'), 'added\n');
    const second = commitAll('second');
    fetchSource();
    switchWorktreeDetached(pooled, second, 2);
    expect(worktreeHead(pooled)).toEqual({ commit: second, branch: null });
    expect(await fs.readFile(path.join(pooled, 'added.txt'), 'utf8')).toBe('added\n');

    const moved = path.join(base, 'tasks', 'repos', 'alpha');
    await fs.mkdir(path.dirname(moved), { recursive: true });
    moveWorktree(mirror, pooled, moved, 'test claim');
    await expect(fs.stat(pooled)).rejects.toMatchObject({ code: 'ENOENT' });
    // It was locked for the move only.
    expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout).not.toContain('locked');
    switchWorktreeToBranch(moved, 'task/pool/alpha/1', second);
    expect(worktreeHead(moved)).toEqual({ commit: second, branch: 'task/pool/alpha/1' });
    expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout).toContain(`worktree ${await fs.realpath(moved)}`);
  });

  it('leaves a worktree that could not be moved where it was, and unlocked', async () => {
    const first = git(['--git-dir', mirror, 'rev-parse', 'main']).stdout.trim();
    const pooled = path.join(base, 'entry');
    addPoolWorktree({ mirror, repoName: 'alpha', worktreePath: pooled, sha: first, origin: source, checkoutWorkers: 1 });
    const unlocked = () => expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout).not.toContain('locked');

    // A path that exists would receive the worktree as a subdirectory, like mv does.
    const taken = path.join(base, 'taken');
    await fs.mkdir(taken);
    expect(() => moveWorktree(mirror, pooled, taken, 'test claim')).toThrowError(expect.objectContaining({ code: 'GIT_CACHE_ERROR', message: expect.stringContaining('exists') }));
    expect(await fs.readdir(taken)).toEqual([]);
    // A target whose parent directory is missing is refused by git, after the lock was taken.
    expect(() => moveWorktree(mirror, pooled, path.join(base, 'missing-parent', 'task'), 'test claim')).toThrowError(expect.objectContaining({ code: 'GIT_CACHE_ERROR' }));
    expect(worktreeHead(pooled).commit).toBe(first);
    unlocked();
    // A worktree that git does not know cannot even be locked.
    expect(() => moveWorktree(mirror, path.join(base, 'unknown'), path.join(base, 'elsewhere'), 'test claim')).toThrowError(expect.objectContaining({ code: 'GIT_CACHE_ERROR' }));
    unlocked();
  });

  it('reports a dirty and a failing status, and a head that cannot be read', async () => {
    const first = git(['--git-dir', mirror, 'rev-parse', 'main']).stdout.trim();
    const pooled = path.join(base, 'entry');
    addPoolWorktree({ mirror, repoName: 'alpha', worktreePath: pooled, sha: first, origin: source, checkoutWorkers: 1 });
    await fs.writeFile(path.join(pooled, 'untracked.txt'), 'x\n');
    expect(worktreeCleanliness(pooled)).toBe('dirty');
    await fs.rm(path.join(pooled, 'untracked.txt'));
    await fs.writeFile(path.join(pooled, 'file-1.txt'), 'changed\n');
    expect(worktreeCleanliness(pooled)).toBe('dirty');
    git(['checkout', '--', 'file-1.txt'], pooled);
    expect(worktreeCleanliness(pooled)).toBe('clean');
    // Ignored files count too: a task worktree must start without any.
    await fs.mkdir(path.join(mirror, 'info'), { recursive: true });
    await fs.writeFile(path.join(mirror, 'info', 'exclude'), 'ignored.log\n');
    await fs.writeFile(path.join(pooled, 'ignored.log'), 'x\n');
    expect(worktreeCleanliness(pooled)).toBe('dirty');
    await fs.rm(path.join(pooled, 'ignored.log'));

    await fs.rm(path.join(mirror, 'worktrees'), { recursive: true });
    expect(worktreeCleanliness(pooled)).toBe('status-failed');
    expect(worktreeHead(pooled)).toEqual({ commit: null, branch: null });
  });
});

describe('locks on worktrees', () => {
  it('lists the locked worktrees with their reasons, whether or not their directory exists', async () => {
    const first = git(['--git-dir', mirror, 'rev-parse', 'main']).stdout.trim();
    const add = (name: string) => {
      const target = path.join(base, name);
      addPoolWorktree({ mirror, repoName: 'alpha', worktreePath: target, sha: first, origin: source, checkoutWorkers: 1 });
      return target;
    };
    const free = add('free');
    const reasoned = add('reasoned');
    const bare = add('bare');
    const gone = add('gone');
    git(['--git-dir', mirror, 'worktree', 'lock', '--reason', 'on a portable drive', reasoned]);
    git(['--git-dir', mirror, 'worktree', 'lock', bare]);
    git(['--git-dir', mirror, 'worktree', 'lock', '--reason', 'its directory was removed', gone]);
    await fs.rm(gone, { recursive: true });

    // An administrative directory that lost its gitdir file says where nothing is, and is left out.
    await fs.mkdir(path.join(mirror, 'worktrees', 'broken'));
    await fs.writeFile(path.join(mirror, 'worktrees', 'broken', 'locked'), 'no gitdir');
    // Git registers the real paths (/private/var on macOS), also of a worktree whose directory is gone.
    const real = async (target: string) => path.join(await fs.realpath(path.dirname(target)), path.basename(target));
    const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
    expect(lockedWorktrees(mirror).sort(byPath)).toEqual(
      [
        { path: await real(reasoned), reason: 'on a portable drive' },
        { path: await real(bare), reason: '' },
        { path: await real(gone), reason: 'its directory was removed' }
      ].sort(byPath)
    );
    expect(lockedWorktrees(mirror).map((item) => item.path)).not.toContain(await real(free));
    // A mirror that cannot be listed has no locks.
    expect(lockedWorktrees(path.join(base, 'no-such-mirror.git'))).toEqual([]);
  });

  it('unlocks a worktree, and shrugs off one that is not locked or not there', async () => {
    const first = git(['--git-dir', mirror, 'rev-parse', 'main']).stdout.trim();
    const target = path.join(base, 'entry');
    addPoolWorktree({ mirror, repoName: 'alpha', worktreePath: target, sha: first, origin: source, checkoutWorkers: 1 });
    git(['--git-dir', mirror, 'worktree', 'lock', '--reason', 'held', target]);
    expect(lockedWorktrees(mirror)).toHaveLength(1);
    unlockWorktree(mirror, target);
    expect(lockedWorktrees(mirror)).toEqual([]);
    expect(() => unlockWorktree(mirror, target)).not.toThrow();
    expect(() => unlockWorktree(mirror, path.join(base, 'never-existed'))).not.toThrow();
  });

  it('moves under a lock that carries the reason it was given, and leaves it behind only if the process dies', async () => {
    const first = git(['--git-dir', mirror, 'rev-parse', 'main']).stdout.trim();
    const pooled = path.join(base, 'entry');
    addPoolWorktree({ mirror, repoName: 'alpha', worktreePath: pooled, sha: first, origin: source, checkoutWorkers: 1 });
    const moved = path.join(base, 'moved');
    // A git that records the lock reason in force when the move runs.
    const bin = path.join(base, 'bin');
    await fs.mkdir(bin);
    const seen = path.join(base, 'seen.txt');
    const realGit = run('sh', ['-c', 'command -v git']).stdout.trim();
    await fs.writeFile(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" worktree move "*) '${realGit}' --git-dir '${mirror}' worktree list --porcelain > '${seen}';; esac\nexec '${realGit}' "$@"\n`);
    await fs.chmod(path.join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);

    moveWorktree(mirror, pooled, moved, 'chora pool alpha/aaaa0001 pid 1 at 2');
    expect(await fs.readFile(seen, 'utf8')).toContain('locked chora pool alpha/aaaa0001 pid 1 at 2');
    expect(lockedWorktrees(mirror)).toEqual([]);
    expect(worktreeHead(moved).commit).toBe(first);
  });
});

describe('commit tree facts', () => {
  it('counts tracked entries and sums blob sizes, treating a gitlink as size zero', async () => {
    const stats = commitTreeStats(mirror, 'main');
    // ten files of 'file N\n' (7 bytes) and two of 'file NN\n' (8 bytes)
    expect(stats).toEqual({ files: 12, bytes: 10 * 7 + 2 * 8 });

    git(['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/sub`], source);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'gitlink'], source);
    const withGitlink = git(['rev-parse', 'HEAD'], source).stdout.trim();
    fetchSource();
    // Git reports the gitlink without a size.
    expect(commitTreeStats(mirror, withGitlink)).toEqual({ files: 13, bytes: stats.bytes });
  });

  it('counts the paths that differ and gives up beyond a limit, on a missing commit and on an oversized listing', async () => {
    const first = git(['--git-dir', mirror, 'rev-parse', 'main']).stdout.trim();
    expect(changedPathCount(mirror, first, first, 5)).toBe(0);

    await fs.appendFile(path.join(source, 'file-0.txt'), 'more\n');
    await fs.appendFile(path.join(source, 'file-1.txt'), 'more\n');
    await fs.rm(path.join(source, 'file-2.txt'));
    await fs.writeFile(path.join(source, 'new.txt'), 'new\n');
    const second = commitAll('second');
    fetchSource();
    expect(changedPathCount(mirror, first, second, 10)).toBe(4);
    expect(changedPathCount(mirror, second, first, 10)).toBe(4);
    expect(changedPathCount(mirror, first, second, 3)).toBe(Number.POSITIVE_INFINITY);
    expect(changedPathCount(mirror, first, 'f'.repeat(40), 10)).toBe(Number.POSITIVE_INFINITY);

    // The listing is read with a buffer sized for the limit; a longer one is "too many".
    for (let index = 0; index < 30; index += 1) {
      await fs.writeFile(path.join(source, `a-rather-long-file-name-${'x'.repeat(200)}-${index}.txt`), 'x\n');
    }
    const third = commitAll('many long names');
    fetchSource();
    const outcome = run('git', ['--git-dir', mirror, 'diff-tree', '-r', '--name-only', '-z', second, third], { maxBufferBytes: 1_000_000 });
    expect(outcome.stdout.length).toBeGreaterThan(4096);
    expect(changedPathCount(mirror, second, third, 1)).toBe(Number.POSITIVE_INFINITY);
  });
});

// Rules and failing filters below are written to this test's own Git global
// config file (GIT_CONFIG_GLOBAL, set in beforeEach), never to the user's.
function globalConfig(key: string, value: string): void {
  git(['config', '--file', path.join(base, 'user.gitconfig'), key, value]);
}

function unsetGlobalConfig(key: string): void {
  git(['config', '--file', path.join(base, 'user.gitconfig'), '--unset-all', key]);
}

// An origin that Git reports for task worktrees only: a global include that
// applies on task branches, while the mirror's own config stays untouched.
async function originOnTaskBranches(url: string): Promise<void> {
  const include = path.join(base, 'task-branch-origin.gitconfig');
  git(['config', '--file', include, 'remote.origin.url', url]);
  globalConfig('includeIf.onbranch:task/**.path', include);
}

// A smudge filter that fails, so `git worktree add` fails while it checks the tree out;
// the clean side passes content through, so reading a checkout never runs into it.
async function failingCheckout(): Promise<void> {
  const attributes = path.join(base, 'attributes');
  await fs.writeFile(attributes, 'file-0.txt filter=boom\n');
  globalConfig('core.attributesFile', attributes);
  globalConfig('filter.boom.smudge', 'false');
  globalConfig('filter.boom.clean', 'cat');
  globalConfig('filter.boom.required', 'true');
}

function branchTip(branch: string): string | null {
  const result = git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], undefined, true);
  return result.status === 0 ? result.stdout.trim() : null;
}

function mirrorBranches(): string {
  return git(['--git-dir', mirror, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/']).stdout;
}

async function registeredWorktrees(): Promise<string[]> {
  return git(['--git-dir', mirror, 'worktree', 'list', '--porcelain'])
    .stdout.split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

describe('the origin check after a worktree checkout under url.<base>.insteadOf', () => {
  const https = 'https://code.example/org/alpha.git';

  // As in a task mirror (cache.ts), the mirror's own remote is chora-source:
  // an `origin` left in the shared config would be the one a worktree reports first.
  beforeEach(() => {
    git(['--git-dir', mirror, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
    git(['--git-dir', mirror, 'remote', 'rename', 'origin', 'chora-source']);
  });

  function addTaskWorktree(origin: string, name = 'task-repo'): string {
    const repoPath = path.join(base, name);
    const sha = git(['--git-dir', mirror, 'rev-parse', 'main']).stdout.trim();
    addWorktreeAtCommit({ mirror, repoName: 'alpha', repoPath, taskBranch: `task/${name}/alpha/1`, sha, origin, resetBranch: true, checkoutWorkers: 1 });
    return repoPath;
  }

  it('accepts an https origin that a global rule rewrites to SSH, and keeps the recorded URL in the worktree config', () => {
    globalConfig('url.git@code.example:.insteadOf', 'https://code.example/');
    const repoPath = addTaskWorktree(https);
    expect(git(['config', '--worktree', '--get', 'remote.origin.url'], repoPath).stdout.trim()).toBe(https);
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe('git@code.example:org/alpha.git');
  });

  it('accepts a local source that a rule rewrites, and an origin configured again after a rule appeared', () => {
    const before = addTaskWorktree(source, 'before-rule');
    globalConfig(`url.file://${base}/.insteadOf`, `${base}/`);
    expect(git(['remote', 'get-url', 'origin'], before).stdout.trim()).toBe(`file://${source}`);
    expect(() => configureWorktreeRepo('alpha', before, source)).not.toThrow();

    const after = addTaskWorktree(source, 'after-rule');
    expect(git(['config', '--worktree', '--get', 'remote.origin.url'], after).stdout.trim()).toBe(source);
    expect(git(['remote', 'get-url', 'origin'], after).stdout.trim()).toBe(`file://${source}`);
  });

  it.each([
    ['another host, which no rule rewrites', 'https://other.example/org/alpha.git', 'https://other.example/org/alpha.git'],
    ['another path on the rewritten host', 'https://code.example/org/other.git', 'git@code.example:org/other.git']
  ])('still refuses an origin that reads back as %s, reporting the recorded and the reported URL', async (_label, configured, reported) => {
    globalConfig('url.git@code.example:.insteadOf', 'https://code.example/');
    const repoPath = addTaskWorktree(https);
    await originOnTaskBranches(configured);
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(reported);

    expect(() => configureWorktreeRepo('alpha', repoPath, https)).toThrowError(
      expect.objectContaining({
        code: 'CONFIG_ERROR',
        message: 'Origin mismatch after worktree checkout for alpha',
        details: { expected: https, actual: reported }
      })
    );
    // A new checkout is refused the same way.
    expect(() => addTaskWorktree(https, 'second')).toThrowError(
      expect.objectContaining({ code: 'CONFIG_ERROR', details: { expected: https, actual: reported } })
    );
  });

  it('still refuses a local origin that reads back as another path under the same rule', async () => {
    globalConfig(`url.file://${base}/.insteadOf`, `${base}/`);
    const repoPath = addTaskWorktree(source);
    await originOnTaskBranches(path.join(base, 'elsewhere'));
    expect(() => configureWorktreeRepo('alpha', repoPath, source)).toThrowError(
      expect.objectContaining({
        code: 'CONFIG_ERROR',
        message: 'Origin mismatch after worktree checkout for alpha',
        details: { expected: source, actual: `file://${path.join(base, 'elsewhere')}` }
      })
    );
  });
});

describe('addWorktreeAtCommit when the checkout itself fails', () => {
  it('deletes the task branch it had just created and leaves the mirror as it was, so the same checkout can be retried', async () => {
    const sha = git(['--git-dir', mirror, 'rev-parse', 'main']).stdout.trim();
    const repoPath = path.join(base, 'tasks', 'kid', 'repos', 'alpha');
    await fs.mkdir(path.dirname(repoPath), { recursive: true });
    const options = { mirror, repoName: 'alpha', repoPath, taskBranch: 'task/kid/alpha/1', sha, origin: source, resetBranch: true, checkoutWorkers: 1 };
    prepareWorktreeMirror(mirror);
    const branchesBefore = mirrorBranches();
    const worktreesBefore = await registeredWorktrees();
    await failingCheckout();

    expect(() => addWorktreeAtCommit(options)).toThrowError(
      expect.objectContaining({ code: 'GIT_CACHE_ERROR', message: expect.stringContaining('worktree add -B task/kid/alpha/1') })
    );
    expect(branchTip('task/kid/alpha/1')).toBeNull();
    expect(mirrorBranches()).toBe(branchesBefore);
    expect(await registeredWorktrees()).toEqual(worktreesBefore);
    await expect(fs.lstat(repoPath)).rejects.toMatchObject({ code: 'ENOENT' });

    unsetGlobalConfig('core.attributesFile');
    addWorktreeAtCommit(options);
    expect(worktreeHead(repoPath)).toEqual({ commit: sha, branch: 'task/kid/alpha/1' });
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(source);
  });

  it('keeps a task branch that existed before the failed checkout, with its earlier commits', async () => {
    const first = git(['--git-dir', mirror, 'rev-parse', 'main']).stdout.trim();
    await fs.appendFile(path.join(source, 'file-1.txt'), 'more\n');
    const second = commitAll('second');
    fetchSource();
    git(['--git-dir', mirror, 'branch', 'task/resumed/alpha/1', first]);
    const repoPath = path.join(base, 'resumed');
    await failingCheckout();

    expect(() =>
      addWorktreeAtCommit({ mirror, repoName: 'alpha', repoPath, taskBranch: 'task/resumed/alpha/1', sha: second, origin: source, resetBranch: true, checkoutWorkers: 1 })
    ).toThrowError(expect.objectContaining({ code: 'GIT_CACHE_ERROR' }));
    const tip = branchTip('task/resumed/alpha/1');
    expect(tip).not.toBeNull();
    expect(git(['--git-dir', mirror, 'merge-base', '--is-ancestor', first, tip as string], undefined, true).status).toBe(0);
    await expect(fs.lstat(repoPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
