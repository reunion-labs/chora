// Start, add-repo, resume, doctor and repair with a checkout provider loaded, driven by the
// fake provider of `@reunion-labs/chora/testing` (plain Git, no real plugin).
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activeMirrorReferences, addBusinessRepo, addReposToTask, doctorTask, git, listTasks, makeSourceRepo, makeTestRoot, mirrorPath,
  readManifest, removeTemporaries, resetTestDistribution, startTask, statusTask, useFakeCheckoutProvider, writeRegistry
} from './testing/index.js';
import { validationError } from './errors.js';

let root: string;
let sources: string;
let liveRemote: string;

beforeEach(async () => {
  useFakeCheckoutProvider();
  ({ root, sources } = await makeTestRoot());
  const liveSource = await makeSourceRepo(sources, 'live-source');
  liveRemote = path.join(sources, 'gateway_app.git');
  git(['clone', '--bare', liveSource, liveRemote]);
  const serviceSource = await makeSourceRepo(sources, 'service_api');
  const extraSource = await makeSourceRepo(sources, 'extra_repo');
  await writeRegistry(root, {
    repos: {
      gateway_app: { git_url: liveRemote, local_path: liveSource, source_preference: 'git-url-first', base_ref: 'main', read_only: false },
      service_api: { local_path: serviceSource, source_preference: 'local-first', base_ref: 'main', read_only: false },
      extra_repo: { local_path: extraSource, source_preference: 'local-first', base_ref: 'main', read_only: false }
    }
  });
  await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: ['pkg-a'] });
  await addBusinessRepo(root, 'webapp', 'service_api', { type: 'full' });
  await addBusinessRepo(root, 'growth', 'gateway_app', { type: 'fake', selectors: ['pkg-b', 'pkg-a'] });
});

afterEach(async () => {
  resetTestDistribution();
  await removeTemporaries();
});

const options = { deps: 'off' as const, refreshLocal: false };

describe('a task with a provider-backed repo', () => {
  it('starts with merged provider selections and full extra repos, and shows the provider in every surface', async () => {
    const started = await startTask(root, 'business-fake', ['extra_repo'], {}, { ...options, businessRepoPairs: ['webapp/gateway_app', 'webapp/service_api', 'growth/gateway_app'] });
    const taskRoot = started.taskRoot as string;
    expect(started).toMatchObject({
      resumed: false, businesses: ['webapp', 'growth'], repos: ['gateway_app', 'service_api', 'extra_repo'], localRefresh: { enabled: false, repos: [] }
    });
    const manifest = await readManifest(taskRoot);
    const live = manifest.repos.gateway_app;
    expect(live.source).toMatchObject({ canonical: liveRemote, type: 'git_url', git_url: liveRemote });
    expect(live.runtime).toEqual({
      businesses: ['webapp', 'growth'], checkout: { type: 'fake' }, materialization: { type: 'fake' }, fake: { selectors: ['pkg-a', 'pkg-b'] }
    });
    expect(live.fetch.last_status).toBe('fake');
    expect(live.base_ref_resolved_sha).toMatch(/^[0-9a-f]{40}$/);
    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('  - Checkout: fake\n  - Materialization: fake\n  - Businesses: webapp, growth');
    expect(agents).toContain('  - Fake Selectors: pkg-a, pkg-b');
    expect(agents).toContain('Fake checkout repos are restricted by selectors.');
    expect((await activeMirrorReferences(root))[mirrorPath(root, 'gateway_app')] ?? []).not.toContain(taskRoot);

    const status = (await statusTask(taskRoot)).repos as Record<string, Record<string, unknown>>;
    expect(status.gateway_app).toMatchObject({ materialization: 'fake', checkout: { type: 'fake', selectors: ['pkg-a', 'pkg-b'] }, fake: { type: 'fake', selectors: ['pkg-a', 'pkg-b'] } });
    expect(status.service_api.fake).toBeNull();
    const doctor = await doctorTask(taskRoot);
    expect(doctor.ok).toBe(true);
    expect(doctor.checks as unknown[]).toEqual(expect.arrayContaining([expect.objectContaining({ repo: 'gateway_app', check: 'fake-selection', ok: true })]));
    expect(await listTasks(root)).toHaveLength(1);
  });

  it('resumes the same selection, refuses a changed one and quarantines an unhealthy checkout', async () => {
    const pairs = { businessRepoPairs: ['webapp/gateway_app'] };
    const started = await startTask(root, 'resume-fake', [], {}, { ...options, ...pairs });
    const taskRoot = started.taskRoot as string;
    await expect(startTask(root, 'resume-fake', [], {}, { ...options, ...pairs, repoBackend: 'worktree' })).resolves.toMatchObject({ resumed: true });

    git(['config', '--unset-all', 'core.fakeSelection'], path.join(taskRoot, 'repos', 'gateway_app'), true);
    await expect(startTask(root, 'resume-fake', [], {}, { ...options, ...pairs })).resolves.toMatchObject({ resumed: true });
    expect((await fs.readdir(path.join(taskRoot, 'quarantine'))).length).toBeGreaterThan(0);

    await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: ['pkg-c'] });
    await expect(startTask(root, 'resume-fake', [], {}, { ...options, ...pairs })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Existing task uses different checkout settings.'
    });
  });

  it('refuses a registry that lost its git_url at start, and a source that changed on resume', async () => {
    const registry = { source_preference: 'local-first' as const, base_ref: 'main', read_only: false };
    await writeRegistry(root, { repos: { gateway_app: { ...registry, local_path: path.join(sources, 'live-source') } } });
    await expect(startTask(root, 'no-url', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Fake checkout requires a repo git_url.'
    });

    await writeRegistry(root, { repos: { gateway_app: { git_url: liveRemote, source_preference: 'git-url-first', base_ref: 'main', read_only: false } } });
    await startTask(root, 'source-drift', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] });
    await writeRegistry(root, { repos: { gateway_app: { git_url: `${liveRemote}.moved`, source_preference: 'git-url-first', base_ref: 'main', read_only: false } } });
    await expect(startTask(root, 'source-drift', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Repository source has changed since this task was created.'
    });
  });

  it('refuses an existing repo whose checkout type, backend, business membership or base ref differs, on resume and on add-repo', async () => {
    const provider = await startTask(root, 'conflicts', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] });
    // The same repo selected as a full checkout where the task holds it with the provider.
    await expect(startTask(root, 'conflicts', ['gateway_app'], {}, options)).rejects.toMatchObject({ message: 'Existing task uses different checkout settings.' });
    await expect(addReposToTask(root, provider.taskRoot as string, ['gateway_app'], {}, { deps: 'off' })).rejects.toMatchObject({ message: 'Task already has repo with different checkout settings.' });

    const full = (await startTask(root, 'conflicts-full', ['service_api'], {}, options)).taskRoot as string;
    await expect(addReposToTask(root, full, ['service_api'], {}, { deps: 'off', repoBackend: 'dangerously-cursor-source' })).rejects.toMatchObject({
      message: 'Task already has repo with different repo backend settings.'
    });
    await expect(addReposToTask(root, full, [], {}, { deps: 'off', businessRepoPairs: ['webapp/service_api'] })).rejects.toMatchObject({
      message: 'Task already has repo with different business membership.'
    });
    await expect(addReposToTask(root, full, ['service_api'], { baseRefs: { service_api: 'release' } }, { deps: 'off' })).rejects.toMatchObject({
      message: 'Task already has repo with different base ref.'
    });
  });

  it('refreshes only the full repos from their local sources when a start also holds a provider repo', async () => {
    const started = await startTask(root, 'refresh-mixed', ['extra_repo'], {}, { deps: 'off', businessRepoPairs: ['webapp/gateway_app'] });
    expect(started.localRefresh).toMatchObject({ enabled: true, repos: [expect.objectContaining({ repo: 'extra_repo' })] });
    expect((started.localRefresh as { repos: unknown[] }).repos).toHaveLength(1);
  });

  it('adds provider repos to an existing task, refreshing only the full ones, and keeps them beside a source-backed repo', async () => {
    const started = await startTask(root, 'add-fake', ['service_api'], {}, options);
    const taskRoot = started.taskRoot as string;
    const added = await addReposToTask(root, taskRoot, [], {}, { deps: 'off', businessRepoPairs: ['webapp/gateway_app'] });
    expect(added).toMatchObject({ addedRepos: ['gateway_app'], alreadyPresentRepos: [], localRefresh: { enabled: true, repos: [] }, doctor: { ok: true } });
    expect((await readManifest(taskRoot)).repos.gateway_app.runtime).toMatchObject({ checkout: { type: 'fake' }, fake: { selectors: ['pkg-a'] } });

    const mixed = await addReposToTask(root, taskRoot, ['extra_repo'], {}, { deps: 'off', repoBackend: 'dangerously-cursor-source', businessRepoPairs: ['webapp/gateway_app'] });
    expect(mixed).toMatchObject({ addedRepos: ['extra_repo'], alreadyPresentRepos: ['gateway_app'], doctor: { ok: true } });
    expect((await readManifest(taskRoot)).repos.gateway_app.runtime.materialization).toEqual({ type: 'fake' });

    await expect(addReposToTask(root, taskRoot, [], {}, { deps: 'off', businessRepoPairs: ['growth/gateway_app'] })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Task already has repo with different checkout settings.'
    });
  });

  it('asks the provider to check its repos before anything is persisted, on start and on add-repo, but not on a dry run', async () => {
    const calls: unknown[] = [];
    useFakeCheckoutProvider({
      preflight(input) {
        calls.push(input);
        if (calls.length > 2) throw validationError('The fake tool is missing.', 'Install it.');
      }
    });
    const first = await startTask(root, 'preflight', ['service_api'], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] });
    expect(calls).toEqual([{ command: 'start', repos: ['gateway_app'] }]);
    // Adding only a full repo still checks the provider's existing repos.
    await addReposToTask(root, first.taskRoot as string, ['extra_repo'], {}, { deps: 'off' });
    expect(calls).toEqual([{ command: 'start', repos: ['gateway_app'] }, { command: 'add-repo', repos: ['gateway_app'] }]);

    const tasksBefore = await fs.readdir(path.join(root, 'tasks'));
    await expect(startTask(root, 'dry', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'], dryRun: true })).resolves.toMatchObject({ dryRun: true });
    expect(calls).toHaveLength(2);
    await expect(startTask(root, 'refused', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'The fake tool is missing.'
    });
    expect(await fs.readdir(path.join(root, 'tasks'))).toEqual(tasksBefore);
  });

  it('reports the provider checks in doctor and repairs a wrong or missing origin of a non-worktree repo', async () => {
    const started = await startTask(root, 'repair-fake', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] });
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'gateway_app');

    git(['config', '--unset-all', 'core.fakeSelection'], repoPath, true);
    const unhealthy = await doctorTask(taskRoot);
    expect(unhealthy.ok).toBe(false);
    expect(unhealthy.checks as unknown[]).toEqual(expect.arrayContaining([expect.objectContaining({ repo: 'gateway_app', check: 'fake-selection', ok: false, state: 'error', category: 'fake-materialization' })]));
    git(['config', 'core.fakeSelection', 'pkg-a'], repoPath);

    git(['remote', 'set-url', 'origin', path.join(sources, 'wrong.git')], repoPath);
    const repaired = await doctorTask(taskRoot, { repair: 'execute' });
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(liveRemote);
    expect((repaired.repair as { actions: unknown[] }).actions).toEqual(expect.arrayContaining([expect.objectContaining({ repo: 'gateway_app', check: 'origin', status: 'applied' })]));

    git(['remote', 'remove', 'origin'], repoPath);
    await doctorTask(taskRoot, { repair: 'execute' });
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(liveRemote);
    expect((await doctorTask(taskRoot)).ok).toBe(true);
  });
});
