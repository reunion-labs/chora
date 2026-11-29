import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRegisteredCache, mirrorPath } from './cache.js';
import { initRoot } from './init.js';
import { poolStatus, prunePool } from './pool-admin.js';
import { setPoolRepo } from './pool-config.js';
import { fillPool } from './pool-fill.js';
import { listPool, poolPaths } from './pool-store.js';
import { readRegistry, requireRepo, scanRepos } from './registry.js';
import { rootPaths } from './paths.js';
import { git, run } from './shell.js';
import { lockedWorktrees } from './worktree.js';

// Gaps found by the independent test review of the worktree pool. Each test
// describes behaviour the pool should have and currently does not (see the
// comment on each); they pass once the production code is fixed.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsx = createRequire(import.meta.url).resolve('tsx');
const IDENTITY = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
const REAL_GIT = run('sh', ['-c', 'command -v git']).stdout.trim();

let base = '';
let root = '';
let sources = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pool-gaps-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  await fs.writeFile(path.join(base, 'user.gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(base, 'user.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  const source = path.join(sources, 'alpha');
  await fs.mkdir(source, { recursive: true });
  for (let index = 0; index < 30; index += 1) {
    await fs.writeFile(path.join(source, `file-${index}.txt`), `alpha ${index}\n`);
  }
  git(['init', '-q', '-b', 'main'], source);
  git(['add', '-A'], source);
  git([...IDENTITY, 'commit', '-q', '-m', 'init'], source);
  await scanRepos(root, sources, true);
  await fetchRegisteredCache(root, 'alpha', requireRepo(await readRegistry(root), 'alpha'));
  await setPoolRepo(root, 'alpha', { depth: '1', maxSize: '1g', maxDrift: '50' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

describe('a stray file in cache/pool', () => {
  // `.DS_Store` appears as soon as the folder is opened in Finder. pool status and
  // pool prune without repo names list the directory, took the file for a repo,
  // and failed with ENOTDIR from `scandir cache/pool/.DS_Store/ready`.
  it('is not taken for the pool of a repo by status and prune', async () => {
    await fillPool(root, ['alpha'], { settleMs: 0 });
    await fs.writeFile(path.join(rootPaths(root).pool, '.DS_Store'), 'not a pool');

    expect((await poolStatus(root, [])).repos.map((entry) => entry.repo)).toEqual(['alpha']);
    const preview = await prunePool(root, [], {});
    expect(preview.repos.map((entry) => entry.repo)).toEqual(['alpha']);
    expect(preview.totals.removed).toBe(0);
  });
});

describe('a fill killed while git is still checking out its entry', () => {
  // `git worktree add` registers the worktree locked with the reason
  // "initializing" and unlocks it when the checkout is done; a SIGKILL leaves the
  // lock behind. The fill that follows discards the tree as an orphan, but
  // `git worktree prune` skips a locked worktree, so the registration of the
  // vanished tree stayed in the mirror for good (git worktree list: "locked"),
  // and neither pool fill, pool prune --execute nor pool status mentions it.
  it('does not leave the registration of the discarded tree locked in the mirror', async () => {
    const mirror = mirrorPath(root, 'alpha');
    // A `git` that lets `worktree add` finish, puts back the lock that git removes at the end of a checkout, and kills its parent.
    const bin = path.join(base, 'kill-in-add');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(
      path.join(bin, 'git'),
      `#!/bin/sh\ncase " $* " in *" worktree add "*) '${REAL_GIT}' "$@"; status=$?; for d in '${mirror}'/worktrees/*; do printf initializing > "$d/locked"; done; kill -9 $PPID; exit $status;; esac\nexec '${REAL_GIT}' "$@"\n`
    );
    await fs.chmod(path.join(bin, 'git'), 0o755);
    const script = `
      const [moduleUrl, root] = process.argv.slice(1);
      const { fillPool } = await import(moduleUrl);
      await fillPool(root, ['alpha'], { settleMs: 0 });
    `;
    const child = spawn(process.execPath, ['--import', tsx, '--input-type=module', '-e', script, '--', pathToFileURL(path.join(repoRoot, 'src', 'pool-fill.ts')).href, root], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` }
    });
    const signal = await new Promise((resolve) => child.on('close', (_code, sig) => resolve(sig)));
    expect(signal).toBe('SIGKILL');
    expect(lockedWorktrees(mirror)).toEqual([expect.objectContaining({ reason: 'initializing' })]);

    const filled = (await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0];
    expect(filled.cleaned.map((item) => item.kind)).toEqual(['orphan-worktree']);
    expect(filled.built).toHaveLength(1);
    expect(lockedWorktrees(mirror)).toEqual([]);
    const pool = await listPool(poolPaths(root, 'alpha'));
    expect(await fs.readdir(path.join(mirror, 'worktrees'))).toEqual(pool.worktrees);
  }, 90_000);
});

describe('pool prune --all', () => {
  // An entry whose worktree is gone is listed by the leftover plan (orphan-entry)
  // and, with --all or a pool that is off, once more as an `entry`: `removed` names
  // it twice and totals.removed / totals.bytes count it twice.
  it('lists an entry whose worktree is gone once', async () => {
    await fillPool(root, ['alpha'], { settleMs: 0 });
    const [entry] = (await listPool(poolPaths(root, 'alpha'))).ready;
    await fs.rm(entry.worktree, { recursive: true });

    for (const all of [false, true]) {
      const preview = await prunePool(root, ['alpha'], { all });
      expect(preview.repos[0].removed.filter((item) => item.id === entry.id)).toHaveLength(1);
      expect(preview.totals.removed).toBe(1);
      expect(preview.totals.bytes).toBe(entry.meta.bytes);
    }
  });
});
