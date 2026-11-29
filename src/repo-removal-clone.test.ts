// remove-repo and restore-repo for a repository that is a standalone clone made by a checkout provider
// (usesMirror: false, a `restore` block), driven by the fake provider of `@reunion-labs/chora/testing`.
// The core does everything that is plain Git; the provider supplies only how its clone is created and a branch moved.
import { readdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitError, validationError } from './errors.js';
import type { CheckoutRestore } from './plugin-api.js';
import {
  addBusinessRepo, fakeCheckoutProvider, git, initRoot, readManifest, removeReposFromTask, resetTestDistribution, restoreReposToTask, startTask,
  useFakeCheckoutProvider, writeManifest, writeRegistry
} from './testing/index.js';

// Failure injection goes through the shell module: every Git call in the code under
// test passes through `git`, so a test can fail or watch one chosen command.
const inject = vi.hoisted(() => {
  // The setup file imports the testing entry, which loads the module graph (shell.js included) before this file's mock
  // is registered. A module that is already loaded keeps its real imports, so the cache is cleared first.
  vi.resetModules();
  return {
    fail: null as null | ((args: string[], cwd?: string) => boolean),
    before: null as null | ((args: string[], cwd?: string) => void)
  };
});

vi.mock('./shell.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shell.js')>();
  return {
    ...actual,
    git: (args: string[], cwd?: string, allowFailure = false) => {
      inject.before?.(args, cwd);
      if (inject.fail?.(args, cwd)) {
        if (allowFailure) {
          return { stdout: '', stderr: 'injected failure', status: 1 };
        }
        throw gitError(`git ${args.join(' ')} failed`, 'injected failure', { args, cwd });
      }
      return actual.git(args, cwd, allowFailure);
    }
  };
});

const schemaDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'docs', 'json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const schemaFile of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, schemaFile), 'utf8')), schemaFile);
}

function expectSchemaValid(schemaName: string, label: string, value: unknown): void {
  const validate = ajv.getSchema(schemaName);
  if (!validate) {
    throw new Error(`${schemaName} is not registered`);
  }
  if (!validate(value)) {
    throw new Error(`${schemaName} rejected ${label}: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

let base = '';
let root = '';
let sources = '';
let remote = '';

async function makeSource(name: string): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-q', '-b', 'main'], repo);
  git(['add', '-A'], repo);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], repo);
  return repo;
}

beforeEach(async () => {
  useFakeCheckoutProvider();
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remove-clone-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  const gitconfig = path.join(base, 'user.gitconfig');
  await fs.writeFile(gitconfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  const liveSource = await makeSource('live-source');
  const plainSource = await makeSource('repo-a');
  remote = path.join(sources, 'gateway_app.git');
  git(['clone', '--quiet', '--bare', liveSource, remote]);
  await writeRegistry(root, {
    repos: {
      // file:// forces a real transfer; a plain path clone would hardlink every object, reachable or not.
      gateway_app: { local_path: liveSource, git_url: `file://${remote}`, source_preference: 'git-url-first', base_ref: 'main', read_only: false },
      'repo-a': { local_path: plainSource, source_preference: 'local-first', base_ref: 'main', read_only: false }
    }
  });
  await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: ['pkg-a'] });
});

afterEach(async () => {
  inject.fail = null;
  inject.before = null;
  resetTestDistribution();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (error: unknown) => error
  );
}

interface Fixture {
  taskRoot: string;
  repoPath: string;
  taskBranch: string;
}

async function startClone(slug: string, repos: string[] = []): Promise<Fixture> {
  const started = await startTask(root, slug, repos, { goal: 'Clone' }, { deps: 'off', refreshLocal: false, businessRepoPairs: ['webapp/gateway_app'] });
  const taskRoot = started.taskRoot as string;
  const manifest = await readManifest(taskRoot);
  return { taskRoot, repoPath: path.join(taskRoot, manifest.repos.gateway_app.path), taskBranch: manifest.repos.gateway_app.task_branch };
}

function commitFile(repoPath: string, file: string, subject: string): string {
  writeFileSync(path.join(repoPath, file), `${subject}\n`);
  git(['add', file], repoPath);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', subject], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
}

const head = (repoPath: string) => git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
const branchOf = (repoPath: string) => git(['branch', '--show-current'], repoPath).stdout.trim();
const porcelain = (repoPath: string) => git(['status', '--porcelain=v1', '--untracked-files=normal'], repoPath).stdout;
const stashList = (repoPath: string) => git(['stash', 'list', '--format=%H %gs'], repoPath).stdout;
const selection = (repoPath: string) => git(['config', '--get', 'core.fakeSelection'], repoPath).stdout.trim();

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

function rawPointOf(point: Record<string, any>): Record<string, any> {
  const { dir: _dir, ...raw } = point;
  return raw;
}

async function pointOf(taskRoot: string, repo: string): Promise<Record<string, any>> {
  const dir = path.join(taskRoot, 'context', 'restore-points', repo);
  const ids = (await fs.readdir(dir)).filter((name) => !name.startsWith('.staging-')).sort();
  const id = ids[ids.length - 1];
  return { ...JSON.parse(await fs.readFile(path.join(dir, id, 'restore-point.json'), 'utf8')), dir: path.join(dir, id) };
}

async function editPoint(taskRoot: string, repo: string, change: (point: Record<string, any>) => void): Promise<void> {
  const { dir, ...point } = await pointOf(taskRoot, repo);
  change(point);
  await fs.writeFile(path.join(dir as string, 'restore-point.json'), JSON.stringify(point, null, 2));
}

// Another clone pushes a commit to the remote's main, and the task's clone moves onto it.
async function advanceRemoteMain(fixture: Fixture, file: string): Promise<string> {
  const other = path.join(base, `other-${file}`);
  git(['clone', '--quiet', `file://${remote}`, other]);
  const sha = commitFile(other, file, `remote ${file}`);
  git(['push', '--quiet', 'origin', 'main'], other);
  git(['fetch', '--quiet', 'origin'], fixture.repoPath);
  return sha;
}

// The remote forgets its newest main commit again, so only a ref that still names it keeps it fetchable.
function rewindRemoteMain(): void {
  const initial = git(['--git-dir', remote, 'rev-parse', 'main~1']).stdout.trim();
  git(['--git-dir', remote, 'update-ref', 'refs/heads/main', initial]);
}

// A provider whose own clone fetches only the base branch, like a narrow clone does; `scope` is what it leaves in
// the sparse-checkout file ('none' creates no sparse checkout at all).
function useNarrowClones(scope: { value: string | null } | 'none' = 'none'): void {
  const standard = fakeCheckoutProvider().restore as CheckoutRestore;
  useFakeCheckoutProvider({
    restore: {
      ...standard,
      clone({ repo, repoPath }) {
        git(['clone', '--quiet', '--single-branch', '--branch', repo.base_ref, repo.source.git_url as string, repoPath]);
        git(['config', 'core.fakeSelection', 'pkg-a'], repoPath);
        if (scope !== 'none') {
          git(['config', 'core.sparseCheckout', 'true'], repoPath);
          if (scope.value !== null) {
            writeFileSync(sparseFileOf(repoPath), scope.value);
          }
        }
      }
    }
  });
}

function sparseFileOf(repoPath: string): string {
  return path.resolve(repoPath, git(['rev-parse', '--git-path', 'info/sparse-checkout'], repoPath).stdout.trim());
}

describe('removing and restoring a standalone clone', () => {
  it('removes and restores a clone with every local branch and the unpushed work', async () => {
    const fixture = await startClone('clone-roundtrip');
    git(['config', 'user.email', 'a@example.local'], fixture.repoPath);
    const onTask = commitFile(fixture.repoPath, 'task.txt', 'task work');
    git(['checkout', '-q', '-b', 'user/extra-1', 'HEAD~1'], fixture.repoPath);
    const extra1 = commitFile(fixture.repoPath, 'extra1.txt', 'extra one');
    git(['branch', 'user/extra-2', 'HEAD'], fixture.repoPath);
    git(['checkout', '-q', fixture.taskBranch], fixture.repoPath);
    await write(path.join(fixture.repoPath, 'todo.txt'), 'todo\n');
    const localBranches = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], fixture.repoPath).stdout.split('\n').filter(Boolean).sort();
    expect(localBranches).toEqual(expect.arrayContaining([fixture.taskBranch, 'user/extra-1', 'user/extra-2']));

    const dry = await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true });
    const plan = (dry.plan as any).gateway_app;
    expect(plan.backend).toBe('fake');
    expect(plan.unpushed.map((commit: any) => commit.subject).sort()).toEqual(['extra one', 'task work']);
    expect(plan.blockers.map((blocker: any) => blocker.reason).sort()).toEqual(['unpushed-commits', 'untracked-files']);

    const removed = await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { force: true });
    expectSchemaValid('remove-repo-result.schema.json', 'clone remove', { ok: true, command: 'remove-repo', data: removed });
    expect(existsSync(fixture.repoPath)).toBe(false);
    const point = await pointOf(fixture.taskRoot, 'gateway_app');
    expect(point).toMatchObject({ backend: 'fake', head: { branch: fixture.taskBranch, sha: onTask } });
    expect(point.branches.map((branch: any) => branch.name).sort()).toEqual(localBranches);
    expect(point.bundle.commits).toBe(2);
    expectSchemaValid('restore-point.schema.json', 'clone point', rawPointOf(point));

    const restoreDry = await restoreReposToTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true });
    expect((restoreDry.plan as any).gateway_app).toMatchObject({ backend: 'fake', bundle: true, snapshot: true });
    expect((restoreDry.plan as any).gateway_app.steps).toEqual([
      'Clone main and apply the recorded fake selection.',
      'Import the unpushed commits from the restore point bundle.',
      'Restore HEAD and the recorded local branches.',
      expect.stringContaining('Re-apply'),
      expect.stringContaining('Verify HEAD'),
      expect.stringContaining('Add the repository back')
    ]);
    const calls: string[][] = [];
    inject.before = (args) => calls.push(args);
    const restored = await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    inject.before = null;
    // The bundle verifies against the fresh clone and supplies every recorded commit, so no fetch is needed.
    expect(calls.filter((args) => args[0] === 'fetch')).toEqual([]);
    expect(calls.filter((args) => args[0] === 'bundle').map((args) => args[1])).toEqual(['verify', 'unbundle']);
    expectSchemaValid('restore-repo-result.schema.json', 'clone restore', { ok: true, command: 'restore-repo', data: restored });
    expect(head(fixture.repoPath)).toBe(onTask);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
    expect(git(['rev-parse', 'user/extra-1'], fixture.repoPath).stdout.trim()).toBe(extra1);
    expect(git(['rev-parse', 'user/extra-2'], fixture.repoPath).stdout.trim()).toBe(extra1);
    expect(porcelain(fixture.repoPath)).toBe('?? todo.txt\n');
    expect(selection(fixture.repoPath)).toBe('pkg-a');
    expect(restored.doctor).toBeTruthy();
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual(['gateway_app']);
  }, 60_000);

  it('restores a detached HEAD of a clone', async () => {
    const fixture = await startClone('clone-detached');
    git(['checkout', '-q', '--detach', 'HEAD'], fixture.repoPath);
    const detached = head(fixture.repoPath);
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(head(fixture.repoPath)).toBe(detached);
    expect(branchOf(fixture.repoPath)).toBe('');
    // The task branch is a recorded local branch and comes back too.
    expect(git(['rev-parse', '--verify', fixture.taskBranch], fixture.repoPath).stdout.trim()).toBe(detached);
  }, 60_000);

  it('keeps a pushed task branch in the bundle, so it comes back after the remote branch is deleted and its objects are gone', async () => {
    const fixture = await startClone('clone-pushed');
    git(['config', 'user.email', 'a@example.local'], fixture.repoPath);
    const pushed = commitFile(fixture.repoPath, 'pushed.txt', 'pushed to the remote');
    git(['push', '--quiet', 'origin', fixture.taskBranch], fixture.repoPath);
    // The remote has it, so the unpushed check is clean and no --force is needed.
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true });
    expect((dry.plan as any).gateway_app).toMatchObject({ unpushed: [], blockers: [], bundle: true, bundleCommits: 1 });
    const manifest = await readManifest(fixture.taskRoot);
    const expectedCount = Number(
      git(['rev-list', '--count', '--branches', '--not', manifest.repos.gateway_app.base_ref_resolved_sha as string, 'refs/remotes/origin/main'], fixture.repoPath).stdout.trim()
    );
    expect(expectedCount).toBe(1);

    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    const point = await pointOf(fixture.taskRoot, 'gateway_app');
    expect(point.bundle.commits).toBe(expectedCount);
    expect(point.bundle.refs).toEqual(expect.arrayContaining([`refs/heads/${fixture.taskBranch}`]));

    // The MR was merged with "delete source branch": the remote forgets the branch and the commit.
    git(['--git-dir', remote, 'branch', '-D', fixture.taskBranch]);
    git(['--git-dir', remote, 'reflog', 'expire', '--expire=now', '--all']);
    git(['--git-dir', remote, 'gc', '--prune=now', '-q']);
    expect(git(['--git-dir', remote, 'cat-file', '-e', `${pushed}^{commit}`], undefined, true).status).not.toBe(0);

    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(head(fixture.repoPath)).toBe(pushed);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
  }, 60_000);

  it('writes no bundle when the clone has nothing beyond the base commit and the remote base branch', async () => {
    const fixture = await startClone('clone-no-bundle');
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true });
    expect((dry.plan as any).gateway_app).toMatchObject({ bundle: false, bundleCommits: 0, blockers: [] });
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    const point = await pointOf(fixture.taskRoot, 'gateway_app');
    expect(point).toMatchObject({ bundle: null, stashes: [], sparseCheckout: null });
    expect(existsSync(path.join(point.dir, 'repo.bundle'))).toBe(false);

    // Without a bundle and without a snapshot the plan has no import and no re-apply step.
    const restoreDry = await restoreReposToTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true });
    expect((restoreDry.plan as any).gateway_app).toMatchObject({ bundle: false, snapshot: false });
    expect((restoreDry.plan as any).gateway_app.steps).toEqual([
      'Clone main and apply the recorded fake selection.',
      'Restore HEAD and the recorded local branches.',
      expect.stringContaining('Verify HEAD'),
      expect.stringContaining('Add the repository back')
    ]);
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
    expect(porcelain(fixture.repoPath)).toBe('');
  }, 60_000);

  it('plans no bundle for a clone in which no revision can be resolved', async () => {
    const fixture = await startClone('clone-no-revisions');
    inject.fail = (args) => args[0] === 'rev-parse' && args.includes('--quiet');
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true });
    expect((dry.plan as any).gateway_app).toMatchObject({ bundle: false, bundleCommits: 0, unpushed: [] });
  }, 60_000);

  it('bundles what the recorded base commit does not have when the manifest recorded none, and ignores a base commit the clone lacks', async () => {
    const fixture = await startClone('clone-base-sha');
    commitFile(fixture.repoPath, 'work.txt', 'on the task branch');
    const edit = async (sha: string | null) => {
      const manifest = await readManifest(fixture.taskRoot);
      manifest.repos.gateway_app.base_ref_resolved_sha = sha;
      await writeManifest(fixture.taskRoot, manifest);
    };
    for (const sha of [null, 'f'.repeat(40)]) {
      await edit(sha);
      const dry = await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true });
      expect((dry.plan as any).gateway_app).toMatchObject({ bundle: true, bundleCommits: 1 });
      expect((dry.plan as any).gateway_app.unpushed.map((commit: any) => commit.subject)).toEqual(['on the task branch']);
    }
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { force: true });
    expect((await pointOf(fixture.taskRoot, 'gateway_app')).bundle).toMatchObject({ commits: 1 });
  }, 60_000);

  it('fetches every remote branch when the fresh clone lacks recorded commits, and reports what stays missing', async () => {
    useNarrowClones();
    const fixture = await startClone('clone-fetch-fallback');
    // The clone moves onto a commit of the remote's main (so no bundle holds it); the remote then rewinds main.
    const moved = await advanceRemoteMain(fixture, 'moved.txt');
    git(['checkout', '-q', '--detach', 'origin/main'], fixture.repoPath);
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    expect((await pointOf(fixture.taskRoot, 'gateway_app')).bundle).toBeNull();
    rewindRemoteMain();

    // Nothing in the remote's refs has the commit, and there is no bundle to fall back on.
    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app']));
    expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { repo: 'gateway_app', bundle: null, missing: [moved] } });
    expect(error.message).toBe('The recorded commits cannot be recovered in a fresh clone.');
    expect(error.hint).toContain('remote no longer has');
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(await pointOf(fixture.taskRoot, 'gateway_app')).toMatchObject({ state: 'removed' });
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual([]);

    // Another remote branch keeps it, which a narrow clone does not fetch by itself.
    git(['--git-dir', remote, 'branch', 'keep', moved]);
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(head(fixture.repoPath)).toBe(moved);
  }, 60_000);

  it('reports a bundle whose prerequisite commits the remote no longer has, and applies it once they are fetchable', async () => {
    useNarrowClones();
    const fixture = await startClone('clone-bundle-prerequisite');
    git(['config', 'user.email', 'a@example.local'], fixture.repoPath);
    const moved = await advanceRemoteMain(fixture, 'moved.txt');
    git(['checkout', '-q', '--detach', 'origin/main'], fixture.repoPath);
    const work = commitFile(fixture.repoPath, 'work.txt', 'on top of the remote main');
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { force: true });
    rewindRemoteMain();

    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app']));
    expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { repo: 'gateway_app', failedRepo: 'gateway_app' } });
    expect(error.message).toContain('cannot be recovered in a fresh clone');
    expect(error.hint).toContain('repo.bundle');
    expect(error.details.bundle).toEqual(expect.stringContaining('repo.bundle'));
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(await pointOf(fixture.taskRoot, 'gateway_app')).toMatchObject({ state: 'removed' });

    // `moved` is on another remote branch: the fetch of every branch supplies the bundle's prerequisite.
    git(['--git-dir', remote, 'branch', 'keep', moved]);
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(head(fixture.repoPath)).toBe(work);
  }, 60_000);

  it('blocks stash entries without --force and carries them through the bundle with --force, in the same order', async () => {
    const fixture = await startClone('clone-stash');
    git(['config', 'user.email', 'a@example.local'], fixture.repoPath);
    git(['config', 'user.name', 'A'], fixture.repoPath);
    await write(path.join(fixture.repoPath, 'README.md'), '# first stash\n');
    git(['stash', 'push', '-m', 'first stash'], fixture.repoPath);
    await write(path.join(fixture.repoPath, 'README.md'), '# second stash\n');
    git(['stash', 'push', '-m', 'second stash'], fixture.repoPath);
    const listBefore = stashList(fixture.repoPath);
    expect(listBefore.split('\n').filter(Boolean)).toHaveLength(2);
    expect(porcelain(fixture.repoPath)).toBe('');

    const blocked = await caught(removeReposFromTask(root, fixture.taskRoot, ['gateway_app']));
    expect(blocked).toMatchObject({ code: 'BLOCKING_STATE', details: { requiresForce: true } });
    expect(blocked.details.plan.gateway_app.blockers).toEqual([{ reason: 'stash-entries', forceable: true, count: 2 }]);
    expect(existsSync(fixture.repoPath)).toBe(true);

    // The temporary refs that carry the stashes into the bundle are removed even when the bundle fails.
    inject.fail = (args) => args[0] === 'bundle' && args[1] === 'create';
    await caught(removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { force: true }));
    inject.fail = null;
    expect(git(['for-each-ref', 'refs/chora'], fixture.repoPath).stdout).toBe('');
    expect(stashList(fixture.repoPath)).toBe(listBefore);

    // The stash commits count toward the bundle only when --force keeps them.
    const withoutForce = await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true });
    const withForce = await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true, force: true });
    expect((withoutForce.plan as any).gateway_app).toMatchObject({ bundle: false, bundleCommits: 0 });
    expect((withForce.plan as any).gateway_app.bundleCommits).toBeGreaterThanOrEqual(2);
    const removed = await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { force: true });
    const point = await pointOf(fixture.taskRoot, 'gateway_app');
    expect((removed.plan as any).gateway_app.bundleCommits).toBe(point.bundle.commits);
    expect(point.bundle.commits).toBe((withForce.plan as any).gateway_app.bundleCommits);
    expect(point.stashes.map((stash: any) => stash.message)).toEqual([expect.stringContaining('second stash'), expect.stringContaining('first stash')]);
    expect(point.bundle.commits).toBeGreaterThanOrEqual(2);
    expect(point.bundle.refs.filter((ref: string) => ref.startsWith('refs/chora/stash/'))).toHaveLength(2);
    expectSchemaValid('restore-point.schema.json', 'clone point with stashes', rawPointOf(point));

    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(stashList(fixture.repoPath)).toBe(listBefore);
    expect(git(['for-each-ref', 'refs/chora'], fixture.repoPath).stdout).toBe('');
    expect(git(['show', 'stash@{0}:README.md'], fixture.repoPath).stdout).toBe('# second stash\n');
    expect(git(['show', 'stash@{1}:README.md'], fixture.repoPath).stdout).toBe('# first stash\n');
  }, 60_000);

  it('records the sparse-checkout file and writes it back and reapplies it only when the fresh clone differs', async () => {
    const sparse = '/*\n!/ignored-dir/\n';
    const scope: { value: string | null } = { value: null };
    useNarrowClones(scope);
    const fixture = await startClone('clone-sparse');
    await write(sparseFileOf(fixture.repoPath), sparse);
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    expect((await pointOf(fixture.taskRoot, 'gateway_app')).sparseCheckout).toBe(sparse);

    // The provider's own clone leaves no scope, so the recorded one differs and is applied.
    const calls: string[][] = [];
    inject.before = (args) => calls.push(args);
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(await fs.readFile(sparseFileOf(fixture.repoPath), 'utf8')).toBe(sparse);
    expect(calls.filter((args) => args[0] === 'sparse-checkout' && args[1] === 'reapply')).toHaveLength(1);

    // A provider that already produced the same scope leaves it alone.
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    scope.value = sparse;
    calls.length = 0;
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(await fs.readFile(sparseFileOf(fixture.repoPath), 'utf8')).toBe(sparse);
    expect(calls.filter((args) => args[0] === 'sparse-checkout')).toEqual([]);

    // A scope the user narrowed or grew by hand differs from the one the provider made, and wins.
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    scope.value = '/*\n';
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(await fs.readFile(sparseFileOf(fixture.repoPath), 'utf8')).toBe(sparse);
  }, 60_000);

  it('restores a clone that had no checkout when it was removed by provisioning it again, through the provider', async () => {
    const preflight = vi.fn();
    useFakeCheckoutProvider({ preflight });
    const fixture = await startClone('clone-never-there');
    await fs.rm(fixture.repoPath, { recursive: true });
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    const point = await pointOf(fixture.taskRoot, 'gateway_app');
    expect(point).toMatchObject({ backend: 'fake', checkout: { present: false }, bundle: null, branches: [], stashes: [], sparseCheckout: null });

    const restoreDry = await restoreReposToTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true });
    expect((restoreDry.plan as any).gateway_app.steps).toEqual([
      'Add the repository back to context/manifest.yaml.',
      'Provision a fresh checkout, as add-repo does (the repository had none when it was removed).'
    ]);
    preflight.mockClear();
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(preflight).toHaveBeenCalledWith({ command: 'restore-repo', repos: ['gateway_app'] });
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
    expect(selection(fixture.repoPath)).toBe('pkg-a');
  }, 60_000);

  it('tells how to remove a leftover clone from an interrupted restore that differs from the point', async () => {
    const fixture = await startClone('clone-interrupted');
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    const manifest = await readManifest(fixture.taskRoot);
    delete manifest.repos.gateway_app;
    await writeManifest(fixture.taskRoot, manifest);
    await editPoint(fixture.taskRoot, 'gateway_app', (point) => {
      point.state = 'restoring';
    });
    await write(path.join(fixture.repoPath, 'manual.txt'), 'manual\n');
    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app']));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE' });
    expect(error.hint).toContain(`rm -rf ${fixture.repoPath}`);
    expect(error.hint).not.toContain('worktree remove');
    expect(existsSync(path.join(fixture.repoPath, 'manual.txt'))).toBe(true);
  }, 60_000);

  it('keeps a leftover clone from an interrupted restore that matches the point, and never deletes it', async () => {
    const fixture = await startClone('clone-interrupted-match');
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    const manifest = await readManifest(fixture.taskRoot);
    delete manifest.repos.gateway_app;
    await writeManifest(fixture.taskRoot, manifest);
    await editPoint(fixture.taskRoot, 'gateway_app', (point) => {
      point.state = 'restoring';
    });
    const result = await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(result.restoredRepos).toEqual(['gateway_app']);
    expect((result.restorePoints as any).gateway_app).toMatchObject({ state: 'restored', recovered: true });
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual(['gateway_app']);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
  }, 60_000);
});

const later = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 25));

describe('a provider whose restore steps are asynchronous', () => {
  it('is awaited: the directory that arrives late is the one that is verified and the branch is moved before the check', async () => {
    const standard = fakeCheckoutProvider().restore as CheckoutRestore;
    const order: string[] = [];
    useFakeCheckoutProvider({
      restore: {
        ...standard,
        async clone(context) {
          await later();
          await standard.clone(context);
          order.push('clone');
        },
        async checkoutBranch(context, branch, sha) {
          await later();
          await standard.checkoutBranch(context, branch, sha);
          order.push('checkoutBranch');
        }
      }
    });
    const fixture = await startClone('clone-async');
    const onTask = commitFile(fixture.repoPath, 'task.txt', 'task work');
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { force: true });
    const restored = await restoreReposToTask(root, fixture.taskRoot, ['gateway_app']);
    expect(restored.restoredRepos).toEqual(['gateway_app']);
    expect(order).toEqual(['clone', 'checkoutBranch']);
    expect(head(fixture.repoPath)).toBe(onTask);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
  }, 60_000);

  const failures: [string, () => Promise<never> | never][] = [
    ['rejected', () => Promise.reject(new Error('boom'))],
    ['thrown', () => {
      throw new Error('boom');
    }]
  ];
  it.each(failures)('handles a %s clone like any failure: the same error, no leftover and a retry that works', async (label, fail) => {
    const standard = fakeCheckoutProvider().restore as CheckoutRestore;
    const fixture = await startClone(`clone-async-fail-${label}`);
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    useFakeCheckoutProvider({ restore: { ...standard, clone: fail } });
    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app']));
    expect(error).toMatchObject({ code: 'UNEXPECTED_ERROR', message: 'Plugin fake-checkout failed: boom', details: { plugin: 'fake-checkout', cause: 'boom', failedRepo: 'gateway_app' } });
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual([]);
    expect(await pointOf(fixture.taskRoot, 'gateway_app')).toMatchObject({ state: 'removed' });
    useFakeCheckoutProvider();
    expect((await restoreReposToTask(root, fixture.taskRoot, ['gateway_app'])).restoredRepos).toEqual(['gateway_app']);
  }, 60_000);

  it('rolls back the clone that already exists when checkoutBranch rejects after the directory arrived', async () => {
    const standard = fakeCheckoutProvider().restore as CheckoutRestore;
    const fixture = await startClone('clone-async-checkout-fail');
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    useFakeCheckoutProvider({
      restore: {
        ...standard,
        async checkoutBranch() {
          await later();
          throw new Error('late boom');
        }
      }
    });
    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app']));
    expect(error).toMatchObject({ code: 'UNEXPECTED_ERROR', message: 'Plugin fake-checkout failed: late boom' });
    expect(existsSync(fixture.repoPath)).toBe(false);
    useFakeCheckoutProvider();
    expect((await restoreReposToTask(root, fixture.taskRoot, ['gateway_app'])).restoredRepos).toEqual(['gateway_app']);
  }, 60_000);
});

describe('the provider is asked before a restore, and only for a real run', () => {
  it('calls preflight with restore-repo for the clones that are restored, not in a dry run and not on remove-repo', async () => {
    const preflight = vi.fn();
    useFakeCheckoutProvider({ preflight });
    const fixture = await startClone('clone-preflight', ['repo-a']);
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(preflight).toHaveBeenLastCalledWith({ command: 'start', repos: ['gateway_app'] });
    preflight.mockClear();

    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app', 'repo-a']);
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app', 'repo-a'], { dryRun: true });
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app', 'repo-a'], { dryRun: true });
    expect(preflight).not.toHaveBeenCalled();

    // The worktree repository is not the provider's: only the clone is passed.
    await restoreReposToTask(root, fixture.taskRoot, ['gateway_app', 'repo-a']);
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(preflight).toHaveBeenCalledWith({ command: 'restore-repo', repos: ['gateway_app'] });

    // A worktree-only restore never reaches the provider.
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    preflight.mockClear();
    await restoreReposToTask(root, fixture.taskRoot, ['repo-a']);
    expect(preflight).not.toHaveBeenCalled();
  }, 60_000);

  it('stops a restore whose preflight fails before anything changes, and restores once the cause is gone', async () => {
    let failing = false;
    useFakeCheckoutProvider({
      preflight: ({ command }) => {
        if (failing && command === 'restore-repo') {
          throw validationError('The fake tool is missing.', 'Install it.', { repos: ['gateway_app'] });
        }
      }
    });
    const fixture = await startClone('clone-preflight-fails');
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    const before = await fs.readFile(path.join((await pointOf(fixture.taskRoot, 'gateway_app')).dir, 'restore-point.json'), 'utf8');

    failing = true;
    const dry = await restoreReposToTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true });
    expect(dry.restoredRepos).toEqual(['gateway_app']);
    const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app']));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'The fake tool is missing.', details: { repos: ['gateway_app'] } });
    expect(existsSync(fixture.repoPath)).toBe(false);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual([]);
    expect(await fs.readFile(path.join((await pointOf(fixture.taskRoot, 'gateway_app')).dir, 'restore-point.json'), 'utf8')).toBe(before);

    failing = false;
    expect((await restoreReposToTask(root, fixture.taskRoot, ['gateway_app'])).restoredRepos).toEqual(['gateway_app']);
  }, 60_000);

  it('wraps what the provider throws while it clones, plans or checks out a branch into UNEXPECTED_ERROR naming the plugin', async () => {
    const standard = fakeCheckoutProvider().restore as CheckoutRestore;
    let broken: 'cloneStep' | 'clone' | 'checkoutBranch' | null = null;
    useFakeCheckoutProvider({
      restore: {
        cloneStep: (repo) => {
          if (broken === 'cloneStep') throw new Error('plan boom');
          return standard.cloneStep(repo);
        },
        clone: (context) => {
          if (broken === 'clone') throw new Error('clone boom');
          standard.clone(context);
        },
        checkoutBranch: (context, branch, sha) => {
          if (broken === 'checkoutBranch') throw new Error('checkout boom');
          standard.checkoutBranch(context, branch, sha);
        }
      }
    });
    const fixture = await startClone('clone-plugin-errors');
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);

    broken = 'cloneStep';
    expect(await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true }))).toMatchObject({
      code: 'UNEXPECTED_ERROR', details: { plugin: 'fake-checkout', cause: 'plan boom' }
    });
    for (const [which, cause] of [['clone', 'clone boom'], ['checkoutBranch', 'checkout boom']] as const) {
      broken = which;
      const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app']));
      expect(error).toMatchObject({ code: 'UNEXPECTED_ERROR', message: `Plugin fake-checkout failed: ${cause}`, details: { plugin: 'fake-checkout', cause, failedRepo: 'gateway_app' } });
      // A failed restore leaves no checkout and no manifest entry, and the point stays restorable.
      expect(existsSync(fixture.repoPath)).toBe(false);
      expect(await pointOf(fixture.taskRoot, 'gateway_app')).toMatchObject({ state: 'removed' });
    }
    broken = null;
    expect((await restoreReposToTask(root, fixture.taskRoot, ['gateway_app'])).restoredRepos).toEqual(['gateway_app']);
  }, 60_000);
});
