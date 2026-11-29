import { Ajv2020 } from 'ajv/dist/2020.js';
import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRegisteredCache, mirrorPath, rebuildCache } from './cache.js';
import { createChildTask } from './child.js';
import { listHookRuns } from './hooks-store.js';
import { initRoot } from './init.js';
import { readManifest, resolveRepoPath } from './manifest.js';
import { rootPaths } from './paths.js';
import { claimPoolEntry, type PoolClaimOptions, type PoolClaimReport } from './pool-claim.js';
import { setPoolRepo } from './pool-config.js';
import { fillPool } from './pool-fill.js';
import * as store from './pool-store.js';
import { listPool, poolPaths, readPoolState, writePoolState } from './pool-store.js';
import { readRegistry, requireRepo, scanRepos } from './registry.js';
import * as shell from './shell.js';
import { git, run } from './shell.js';
import { addReposToTask, doctorTask, endTask, startTask, statusTask } from './task.js';

const schemaDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'docs', 'json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const file of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, file), 'utf8')), file);
}

function expectValid(schema: string, value: unknown): void {
  const validate = ajv.getSchema(schema);
  if (!validate || !validate(value)) {
    throw new Error(`${schema} rejected ${JSON.stringify(value)}: ${JSON.stringify(validate?.errors)}`);
  }
}

const REAL_GIT = run('sh', ['-c', 'command -v git']).stdout.trim();
const IDENTITY = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];

let base = '';
let root = '';
let sources = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pool-claim-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  await fs.writeFile(path.join(base, 'user.gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(base, 'user.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

async function sourceRepo(name: string, files = 30): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(repo, { recursive: true });
  for (let index = 0; index < files; index += 1) {
    await fs.writeFile(path.join(repo, `file-${index}.txt`), `${name} ${index}\n`);
  }
  git(['init', '-q', '-b', 'main'], repo);
  git(['add', '-A'], repo);
  git([...IDENTITY, 'commit', '-q', '-m', 'init'], repo);
  return repo;
}

function commitAll(repo: string, message: string): string {
  git(['add', '-A'], repo);
  git([...IDENTITY, 'commit', '-q', '-m', message], repo);
  return git(['rev-parse', 'HEAD'], repo).stdout.trim();
}

async function advance(repo: string, count: number, message = 'advance'): Promise<string> {
  for (let index = 0; index < count; index += 1) {
    await fs.appendFile(path.join(repo, `file-${index}.txt`), `${message}\n`);
  }
  return commitAll(repo, message);
}

// A registered repo with its mirror and a pool of `depth` entries, built. The
// drift limit is half of the 30 files, 15 paths.
async function pooledRepo(name: string, options: { depth?: number; maxDrift?: string; build?: boolean } = {}): Promise<string> {
  const repo = await sourceRepo(name);
  await scanRepos(root, sources, true);
  await fetchRegisteredCache(root, name, requireRepo(await readRegistry(root), name));
  await setPoolRepo(root, name, { depth: String(options.depth ?? 1), maxSize: '1g', maxDrift: options.maxDrift ?? '50' });
  if (options.build !== false) {
    await fillPool(root, [name], { settleMs: 0 });
  }
  return repo;
}

async function ready(name: string) {
  return (await listPool(poolPaths(root, name))).ready;
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, () => false);
}

function reportOf(result: Record<string, unknown>): PoolClaimReport[] {
  return result.worktreePool as PoolClaimReport[];
}

// Puts a `git` ahead of the real one that fails any command whose arguments
// contain $AT_FAIL_PATTERN; setFailure() chooses the pattern, '' fails nothing.
async function installGitShim(): Promise<void> {
  const bin = path.join(base, 'fail-bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(
    path.join(bin, 'git'),
    `#!/bin/sh\nif [ -n "$AT_FAIL_PATTERN" ]; then case "$*" in *"$AT_FAIL_PATTERN"*) echo "simulated failure" >&2; exit 1;; esac; fi\nexec '${REAL_GIT}' "$@"\n`
  );
  await fs.chmod(path.join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
}

function setFailure(pattern: string): void {
  vi.stubEnv('AT_FAIL_PATTERN', pattern);
}

// What a claim needs for a repo, without a task around it.
async function directClaim(name: string, sha: string, overrides: Partial<PoolClaimOptions> = {}, suffix = 'direct'): Promise<PoolClaimReport | null> {
  const repoPath = path.join(base, 'direct', suffix, 'repo');
  await fs.mkdir(path.dirname(repoPath), { recursive: true });
  return claimPoolEntry({
    root,
    repoName: name,
    mirror: mirrorPath(root, name),
    repoPath,
    taskBranch: `task/${suffix}/${name}/1`,
    sha,
    origin: path.join(sources, name),
    resetBranch: true,
    checkoutWorkers: 2,
    ...overrides
  });
}

// Brings a commit of the source into the mirror, as a start's base fetch does.
function syncMirror(name: string): string {
  git(['--git-dir', mirrorPath(root, name), 'fetch', '-q', path.join(sources, name), '+main:refs/chora/test']);
  return git(['--git-dir', mirrorPath(root, name), 'rev-parse', 'refs/chora/test']).stdout.trim();
}

// Everything about a task's checkout that a user or doctor could tell apart.
async function fingerprint(taskRoot: string, repoName = 'alpha'): Promise<Record<string, unknown>> {
  const manifest = await readManifest(taskRoot);
  const repo = manifest.repos[repoName];
  const dir = resolveRepoPath(taskRoot, repo.path);
  const out = (args: string[]) => git(args, dir, true);
  const listed = git(['--git-dir', repo.cache, 'worktree', 'list', '--porcelain']).stdout.split('\n\n');
  const real = await fs.realpath(dir);
  const doctor = await doctorTask(taskRoot);
  const status = (await statusTask(taskRoot)).repos as Record<string, Record<string, unknown>>;
  return {
    head: out(['rev-parse', 'HEAD']).stdout.trim(),
    branch: out(['branch', '--show-current']).stdout.trim() === repo.task_branch,
    worktreeConfig: out(['config', '--worktree', '--list']).stdout.trim().split('\n').sort(),
    index: out(['ls-files', '-s']).stdout,
    ignoredAndUntracked: out(['status', '--porcelain', '--ignored']).stdout,
    commonDir: await fs.realpath(out(['rev-parse', '--git-common-dir']).stdout.trim()),
    bare: out(['rev-parse', '--is-bare-repository']).stdout.trim(),
    upstream: out(['rev-parse', '--abbrev-ref', '@{u}']).status,
    remotes: out(['remote', '-v']).stdout,
    registered: listed
      .filter((block) => block.startsWith(`worktree ${real}\n`))
      .map((block) => block.split('\n').slice(1).join('|').replace(repo.task_branch, '<task-branch>')),
    doctor: {
      ok: doctor.ok,
      operational: doctor.operational,
      // the workspace file is named after the task
      checks: (doctor.checks as Array<Record<string, unknown>>).map(({ check, repo: checkRepo, state }) => [String(check).replace(/^file:.*\.code-workspace$/, 'file:<workspace>'), checkRepo, state])
    },
    manifest: { ...repo, task_branch: '<task-branch>', fetch: { ...repo.fetch, last_at: null } },
    status: {
      head: status[repoName].head,
      dirty: status[repoName].dirty,
      origin: status[repoName].origin,
      materialization: status[repoName].materialization,
      checkout: status[repoName].checkout,
      runtime: status[repoName].runtime
    }
  };
}

describe('a pool entry that becomes a task checkout', () => {
  it('takes the entry in one rename and leaves a checkout that start and doctor accept', async () => {
    await pooledRepo('alpha');
    const [entry] = await ready('alpha');
    const file = path.join(entry.worktree, 'file-3.txt');
    const inode = (await fs.stat(file)).ino;

    const started = await startTask(root, 'pooled', ['alpha'], {}, { refreshLocal: false });
    expectValid('start-result.schema.json', { ok: true, command: 'start', data: started });
    expect(reportOf(started)).toEqual([
      {
        repo: 'alpha',
        outcome: 'claimed',
        entry: entry.id,
        poolCommit: entry.meta.commit,
        baseSha: entry.meta.commit,
        changedPaths: 0,
        ms: { match: expect.any(Number), verify: expect.any(Number), switch: expect.any(Number), move: expect.any(Number), finish: expect.any(Number), total: expect.any(Number) }
      }
    ]);
    const taskRoot = started.taskRoot as string;
    const manifest = await readManifest(taskRoot);
    const checkout = resolveRepoPath(taskRoot, manifest.repos.alpha.path);
    expect((await fs.stat(path.join(checkout, 'file-3.txt'))).ino).toBe(inode);
    expect(manifest.repos.alpha.base_ref_resolved_sha).toBe(entry.meta.commit);
    expect(git(['branch', '--show-current'], checkout).stdout.trim()).toBe(manifest.repos.alpha.task_branch);
    expect((await doctorTask(taskRoot)).ok).toBe(true);
    // The entry is gone from the pool, and so is its worktree directory.
    expect(await exists(entry.worktree)).toBe(false);
    const listing = await listPool(poolPaths(root, 'alpha'));
    expect(listing).toMatchObject({ ready: [], claimed: [], worktrees: [], trash: [] });
  });

  it('cannot be told apart from a normal checkout of the same base, before or after the task ends', async () => {
    await pooledRepo('alpha');
    const claimed = await startTask(root, 'claimed', ['alpha'], {}, { refreshLocal: false });
    expect(reportOf(claimed)[0].outcome).toBe('claimed');
    // The pool is empty now, so the second task checks out normally.
    const normal = await startTask(root, 'normal', ['alpha'], {}, { refreshLocal: false });
    expect(reportOf(normal)[0]).toMatchObject({ outcome: 'fallback', reason: 'no-ready-entry' });

    const fromPool = await fingerprint(claimed.taskRoot as string);
    const fromCheckout = await fingerprint(normal.taskRoot as string);
    expect(fromPool).toEqual(fromCheckout);
    expect((fromPool.worktreeConfig as string[]).join('\n')).toMatch(/core.bare=false[\s\S]*remote.origin.url=/);

    for (const task of [claimed, normal]) {
      await endTask(root, task.taskRoot as string, true, { reclaim: 'sync' });
    }
    const mirror = mirrorPath(root, 'alpha');
    expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout.split('\n').filter((line) => line.startsWith('worktree '))).toEqual([
      `worktree ${await fs.realpath(mirror)}`
    ]);
    expect(git(['--git-dir', mirror, 'for-each-ref', 'refs/heads/task']).stdout).toBe('');
  });

  it('switches only what differs when the base moved: additions, deletions, modes and directories', async () => {
    const repo = await pooledRepo('alpha');
    await fs.appendFile(path.join(repo, 'file-0.txt'), 'changed\n');
    await fs.rm(path.join(repo, 'file-1.txt'));
    await fs.mkdir(path.join(repo, 'deep', 'er'), { recursive: true });
    await fs.writeFile(path.join(repo, 'deep', 'er', 'new.sh'), '#!/bin/sh\n');
    await fs.chmod(path.join(repo, 'deep', 'er', 'new.sh'), 0o755);
    await fs.chmod(path.join(repo, 'file-2.txt'), 0o755);
    await fs.mkdir(path.join(repo, 'gone'));
    await fs.writeFile(path.join(repo, 'gone', 'only.txt'), 'x\n');
    commitAll(repo, 'adds a directory');
    await fs.rm(path.join(repo, 'gone'), { recursive: true });
    const moved = commitAll(repo, 'removes it again');
    const [entry] = await ready('alpha');

    const started = await startTask(root, 'moved', ['alpha'], {}, { refreshLocal: false });
    expect(reportOf(started)[0]).toMatchObject({ outcome: 'claimed', entry: entry.id, poolCommit: entry.meta.commit, baseSha: moved, changedPaths: 4 });
    const checkout = resolveRepoPath(started.taskRoot as string, (await readManifest(started.taskRoot as string)).repos.alpha.path);
    expect(git(['ls-files', '-s'], checkout).stdout).toBe(git(['ls-files', '-s'], repo).stdout);
    expect(git(['status', '--porcelain', '--ignored'], checkout).stdout).toBe('');
    expect(await exists(path.join(checkout, 'gone'))).toBe(false);
    expect(await exists(path.join(checkout, 'file-1.txt'))).toBe(false);
    expect((await fs.stat(path.join(checkout, 'deep', 'er', 'new.sh'))).mode & 0o111).not.toBe(0);
    expect((await doctorTask(started.taskRoot as string)).ok).toBe(true);
  });

  it('reads the Repo Hooks from the base the task starts at, with the digest of a normal checkout', async () => {
    const repo = await pooledRepo('alpha', { depth: 1 });
    const log = path.join(base, 'hook-events.jsonl');
    await fs.mkdir(path.join(repo, '.chora'), { recursive: true });
    await fs.writeFile(path.join(repo, 'hook.mjs'), "import fs from 'node:fs';\nfs.appendFileSync(process.argv[2], 'ran\\n');\n");
    await fs.writeFile(
      path.join(repo, '.chora', 'hooks.json'),
      JSON.stringify({ schema_version: 1, hooks: [{ id: 'after', events: ['workspace.create.after'], enabled: true, script: 'hook.mjs', interpreter: process.execPath, args: [log] }] })
    );
    commitAll(repo, 'adds a Repo Hook');

    const claimed = await startTask(root, 'hooked', ['alpha'], {}, { refreshLocal: false });
    expect(reportOf(claimed)[0]).toMatchObject({ outcome: 'claimed', changedPaths: 2 });
    const normal = await startTask(root, 'hooked-normal', ['alpha'], {}, { refreshLocal: false });
    expect(reportOf(normal)[0].outcome).toBe('fallback');
    expect(await fs.readFile(log, 'utf8')).toBe('ran\nran\n');
    const digests = async (taskRoot: string) => (await listHookRuns(root, (await readManifest(taskRoot)).task.id)).map((run) => run.digest);
    expect(await digests(claimed.taskRoot as string)).toEqual(await digests(normal.taskRoot as string));
    expect((await digests(claimed.taskRoot as string)).length).toBe(1);
  });

  it('serves add-repo and the recreation of a missing checkout on resume', async () => {
    await pooledRepo('alpha', { depth: 2 });
    const started = await startTask(root, 'empty', [], {}, { noRepos: true });
    expect(started.worktreePool).toBeUndefined();
    const added = await addReposToTask(root, started.taskRoot as string, ['alpha'], {}, { refreshLocal: false });
    expectValid('add-repo-result.schema.json', { ok: true, command: 'add-repo', data: added });
    expect(reportOf(added)).toEqual([expect.objectContaining({ repo: 'alpha', outcome: 'claimed' })]);

    // The checkout is deleted; starting the same slug recreates it from the second entry.
    const manifest = await readManifest(started.taskRoot as string);
    const checkout = resolveRepoPath(started.taskRoot as string, manifest.repos.alpha.path);
    await fs.rm(checkout, { recursive: true });
    git(['--git-dir', mirrorPath(root, 'alpha'), 'worktree', 'prune']);
    git(['--git-dir', mirrorPath(root, 'alpha'), 'branch', '-D', manifest.repos.alpha.task_branch]);
    const resumed = await startTask(root, 'empty', ['alpha'], {}, { refreshLocal: false });
    expect(reportOf(resumed)).toEqual([expect.objectContaining({ repo: 'alpha', outcome: 'claimed' })]);
    expect((await doctorTask(started.taskRoot as string)).ok).toBe(true);
  });

  it('is reported only for repos that have a pool: nothing changes for the others', async () => {
    await sourceRepo('plain');
    await scanRepos(root, sources, true);
    const plain = await startTask(root, 'plain', ['plain'], {}, { refreshLocal: false });
    expect('worktreePool' in plain).toBe(false);
    await setPoolRepo(root, 'plain', { depth: '0' });
    const off = await startTask(root, 'plain-off', ['plain'], {}, { refreshLocal: false });
    expect('worktreePool' in off).toBe(false);
  });
});

describe('what never touches the pool', () => {
  it('leaves the entries alone for a dry run and for a child task', async () => {
    await pooledRepo('alpha', { depth: 2 });
    const dry = await startTask(root, 'dry', ['alpha'], {}, { refreshLocal: false, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect('worktreePool' in dry).toBe(false);
    expect(await ready('alpha')).toHaveLength(2);

    const parent = await startTask(root, 'parent', ['alpha'], {}, { refreshLocal: false });
    expect(reportOf(parent)[0].outcome).toBe('claimed');
    expect(await ready('alpha')).toHaveLength(1);
    // The child starts at the parent's commit, which a pool entry is rarely near, and checks out as it always did.
    const child = await createChildTask(root, (parent.task as { id: string }).id, 'kid', { repos: ['alpha'] });
    expect('worktreePool' in child).toBe(false);
    expect(await ready('alpha')).toHaveLength(1);
    expect((await doctorTask(child.taskRoot as string)).ok).toBe(true);
  });
});

describe('falling back to a normal checkout', () => {
  async function startFallback(slug = 'fallback'): Promise<{ taskRoot: string; report: PoolClaimReport }> {
    const started = await startTask(root, slug, ['alpha'], {}, { refreshLocal: false });
    expectValid('start-result.schema.json', { ok: true, command: 'start', data: started });
    expect((await doctorTask(started.taskRoot as string)).ok).toBe(true);
    return { taskRoot: started.taskRoot as string, report: reportOf(started)[0] };
  }

  it('says so when there is no entry, and whether a fill is under way', async () => {
    await pooledRepo('alpha', { build: false });
    expect((await startFallback('first')).report).toEqual({ repo: 'alpha', outcome: 'fallback', reason: 'no-ready-entry', detail: { claimed: 0, building: false } });

    // The only entry is being claimed by another start while a fill is building.
    const paths = poolPaths(root, 'alpha');
    await fillPool(root, ['alpha'], { settleMs: 0 });
    const [entry] = await ready('alpha');
    await store.claimReady(paths, entry.id);
    await writePoolState(paths, { ...store.emptyPoolState(), building: { id: 'aaaaaaaa', pid: process.pid, startedAt: new Date().toISOString() } });
    expect((await startFallback('second')).report).toMatchObject({ reason: 'no-ready-entry', detail: { claimed: 1, building: true } });
  });

  it('says so when the base is too far from every entry', async () => {
    const repo = await pooledRepo('alpha', { maxDrift: '10' });
    await advance(repo, 5);
    const { report } = await startFallback();
    const [entry] = await ready('alpha');
    expect(report).toEqual({ repo: 'alpha', outcome: 'fallback', reason: 'base-too-far', detail: { entries: [{ id: entry.id, limit: 3 }] } });
    expect(await ready('alpha')).toHaveLength(1);
  });

  it('counts an entry at a commit the mirror does not have as too far', async () => {
    await pooledRepo('alpha');
    const [entry] = await ready('alpha');
    await store.publishEntry(poolPaths(root, 'alpha'), { ...entry.meta, commit: 'f'.repeat(40) });
    const { report } = await startFallback();
    expect(report).toMatchObject({ reason: 'base-too-far', detail: { entries: [{ id: entry.id, limit: 15 }] } });
  });

  it('keeps the commits of a task branch that outlived its checkout, and leaves the pool alone', async () => {
    await pooledRepo('alpha');
    const first = await startTask(root, 'resumable', ['alpha'], {}, { refreshLocal: false });
    const manifest = await readManifest(first.taskRoot as string);
    const checkout = resolveRepoPath(first.taskRoot as string, manifest.repos.alpha.path);
    await fs.writeFile(path.join(checkout, 'work.txt'), 'work\n');
    git(['add', '-A'], checkout);
    git([...IDENTITY, 'commit', '-q', '-m', 'work'], checkout);
    const work = git(['rev-parse', 'HEAD'], checkout).stdout.trim();
    await fs.rm(checkout, { recursive: true });
    git(['--git-dir', mirrorPath(root, 'alpha'), 'worktree', 'prune']);
    await fillPool(root, ['alpha'], { settleMs: 0 });
    const [entry] = await ready('alpha');

    const resumed = await startTask(root, 'resumable', ['alpha'], {}, { refreshLocal: false });
    expect(reportOf(resumed)).toEqual([{ repo: 'alpha', outcome: 'fallback', reason: 'task-branch-preserved' }]);
    expect(git(['rev-parse', 'HEAD'], checkout).stdout.trim()).toBe(work);
    expect((await ready('alpha')).map((candidate) => candidate.id)).toEqual([entry.id]);
  });

  it('survives an unreadable pool.yaml: the task is created, the reason is reported', async () => {
    await pooledRepo('alpha');
    await fs.writeFile(rootPaths(root).poolConfig, 'schema_version: 1\nrepos: nope\n');
    const spawn = vi.spyOn(shell, 'spawnDetached').mockImplementation(() => undefined);
    vi.stubEnv('CHORA_POOL_AUTOFILL', '1');
    const { report } = await startFallback();
    expect(report).toMatchObject({ outcome: 'fallback', reason: 'pool-config-invalid', detail: { error: expect.stringContaining('Pool config schema validation failed') } });
    // A broken file says nothing about which repos have a pool: no worker.
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['its worktree directory is gone', 'worktree-missing', async (entry: { worktree: string }) => fs.rm(entry.worktree, { recursive: true })],
    ['git no longer knows its worktree', 'not-registered', async (entry: { id: string }) => fs.rm(path.join(mirrorPath(root, 'alpha'), 'worktrees', entry.id), { recursive: true })],
    ['its head moved', 'head-mismatch', async (entry: { worktree: string }) => {
      await fs.writeFile(path.join(entry.worktree, 'extra.txt'), 'x\n');
      git(['add', '-A'], entry.worktree);
      git([...IDENTITY, 'commit', '-q', '-m', 'moved'], entry.worktree);
    }],
    ['it sits on a branch', 'head-mismatch', async (entry: { worktree: string }) => git(['switch', '-q', '-c', 'sidetrack'], entry.worktree)],
    ['a file was edited', 'dirty', async (entry: { worktree: string }) => fs.writeFile(path.join(entry.worktree, 'file-0.txt'), 'edited\n')],
    ['its index is damaged', 'status-failed', async (entry: { id: string }) => fs.writeFile(path.join(mirrorPath(root, 'alpha'), 'worktrees', entry.id, 'index'), 'not an index')]
  ])('says so and drops an entry when %s', async (_label, problem, damage) => {
    await pooledRepo('alpha');
    const [entry] = await ready('alpha');
    await damage(entry);
    const { report } = await startFallback();
    expect(report).toMatchObject({ outcome: 'fallback', reason: 'entry-corrupt', detail: { entry: entry.id, problem } });
    expect(await ready('alpha')).toEqual([]);
    const listing = await listPool(poolPaths(root, 'alpha'));
    expect(listing.claimed).toEqual([]);
    expect(listing.worktrees).toEqual([]);
  });

  it('claims the next entry when the nearest one is damaged, and reports the damage only if none works', async () => {
    const repo = await pooledRepo('alpha', { depth: 2 });
    const [older, newer] = (await ready('alpha')).sort((a, b) => a.meta.builtAt.localeCompare(b.meta.builtAt));
    await fs.writeFile(path.join(newer.worktree, 'file-0.txt'), 'edited\n');
    // Both entries are at the same base; ties go to the newest, which is the damaged one.
    const started = await startTask(root, 'second-choice', ['alpha'], {}, { refreshLocal: false });
    expect(reportOf(started)[0]).toMatchObject({ outcome: 'claimed', entry: older.id });
    expect(await ready('alpha')).toEqual([]);

    await fillPool(root, ['alpha'], { settleMs: 0 });
    for (const entry of await ready('alpha')) {
      await fs.writeFile(path.join(entry.worktree, 'file-1.txt'), 'edited\n');
    }
    const none = await directClaim('alpha', git(['rev-parse', 'HEAD'], repo).stdout.trim());
    expect(none).toMatchObject({ outcome: 'fallback', reason: 'entry-corrupt', detail: { problem: 'dirty' } });
    expect(await ready('alpha')).toEqual([]);
  });

  it('says so when another start took every entry meanwhile', async () => {
    const repo = await pooledRepo('alpha', { depth: 2 });
    const head = git(['rev-parse', 'HEAD'], repo).stdout.trim();
    vi.spyOn(store, 'claimReady').mockResolvedValue(null);
    expect(await directClaim('alpha', head)).toEqual({ repo: 'alpha', outcome: 'fallback', reason: 'lost-race' });
    vi.restoreAllMocks();
    vi.spyOn(store, 'claimReady').mockResolvedValueOnce(null);
    expect(await directClaim('alpha', head, {}, 'second')).toMatchObject({ outcome: 'claimed' });
    expect(await ready('alpha')).toHaveLength(1);
  });

  it('says so when the pool is on another filesystem than the task', async () => {
    const repo = await pooledRepo('alpha');
    const head = git(['rev-parse', 'HEAD'], repo).stdout.trim();
    const stat = vi.spyOn(fs, 'stat');
    stat.mockResolvedValueOnce({ dev: 1 } as never).mockResolvedValueOnce({ dev: 2 } as never);
    expect(await directClaim('alpha', head)).toEqual({ repo: 'alpha', outcome: 'fallback', reason: 'pool-different-volume' });
    expect(await ready('alpha')).toHaveLength(1);
  });

  it('falls back on an error it did not expect before the move, instead of failing the start', async () => {
    await pooledRepo('alpha');
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).includes(`${path.sep}claimed${path.sep}`)) {
        throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
      }
      return rename(from, to);
    });
    const { report } = await startFallback();
    expect(report).toMatchObject({ outcome: 'fallback', reason: 'claim-failed', detail: { step: 'claim', error: 'read-only file system' } });
    expect(await ready('alpha')).toHaveLength(1);
  });

  it('drops an entry whose switch fails, and one that cannot be moved, and carries on with a normal checkout', async () => {
    const repo = await pooledRepo('alpha');
    await advance(repo, 3);
    await installGitShim();
    setFailure('checkout -q --detach');
    const switchFailed = await startFallback('switch-fails');
    expect(switchFailed.report).toMatchObject({ reason: 'claim-failed', detail: { step: 'switch', error: expect.stringContaining('simulated failure') } });
    expect(await ready('alpha')).toEqual([]);

    // The pool is rebuilt at the moved base, so the next claim needs no switch and fails to move.
    setFailure('');
    await fillPool(root, ['alpha'], { settleMs: 0 });
    setFailure('worktree move');
    const moveFailed = await startFallback('move-fails');
    expect(moveFailed.report).toMatchObject({ reason: 'claim-failed', detail: { step: 'move', error: expect.stringContaining('simulated failure') } });
    expect(await ready('alpha')).toEqual([]);
    expect((await listPool(poolPaths(root, 'alpha'))).worktrees).toEqual([]);

    // A move that cannot even take its lock is a failed move as well.
    setFailure('');
    await fillPool(root, ['alpha'], { settleMs: 0 });
    setFailure('worktree lock');
    const lockFailed = await startFallback('lock-fails');
    expect(lockFailed.report).toMatchObject({ reason: 'claim-failed', detail: { step: 'move' } });
    expect(await ready('alpha')).toEqual([]);
  });
});

describe('what a start does about the pool afterwards', () => {
  it('asks for a refill once per repo that has a pool, whether it claimed or not', async () => {
    await pooledRepo('alpha');
    await sourceRepo('plain');
    await scanRepos(root, sources, true);
    const spawn = vi.spyOn(shell, 'spawnDetached').mockImplementation(() => undefined);
    vi.stubEnv('CHORA_POOL_AUTOFILL', '1');
    await startTask(root, 'both', ['alpha', 'plain'], {}, { refreshLocal: false });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][1].slice(-2)).toEqual([root, 'alpha']);
    await startTask(root, 'again', ['alpha'], {}, { refreshLocal: false });
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('is cleared with the mirror by a cache rebuild, and builds again afterwards', async () => {
    await pooledRepo('alpha', { depth: 2 });
    const [entry] = await ready('alpha');
    const registry = await readRegistry(root);
    await rebuildCache(root, 'alpha', requireRepo(registry, 'alpha'), true);
    const paths = poolPaths(root, 'alpha');
    expect(await listPool(paths)).toMatchObject({ ready: [], claimed: [], worktrees: [] });
    await vi.waitFor(async () => expect((await listPool(paths)).trash).toEqual([]), { timeout: 10_000 });
    expect(await exists(entry.worktree)).toBe(false);
    expect((await readPoolState(paths)).followed).not.toBeNull();
    const rebuilt = (await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0];
    expect(rebuilt).toMatchObject({ status: 'ok', built: [expect.anything(), expect.anything()] });
    expect((await startTask(root, 'after-rebuild', ['alpha'], {}, { refreshLocal: false })).worktreePool).toEqual([expect.objectContaining({ outcome: 'claimed' })]);
  });
});
