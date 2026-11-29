import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mirrorPath } from './cache.js';
import { initRoot } from './init.js';
import { readManifest, writeManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { endTask, startTask } from './task.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaDir = path.join(repoRoot, 'docs', 'json-schemas');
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

interface UnpushedCommit {
  sha: string;
  subject: string;
}

interface RepoPlan {
  block: string[];
  archive: string[];
  delete: string[];
  unpushed: UnpushedCommit[];
  errors: Array<Record<string, unknown>>;
}

function repoPlan(result: Record<string, unknown>, repo = 'repo-a'): RepoPlan {
  return (result.plan as Record<string, RepoPlan>)[repo];
}

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Unpushed Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

function commitFile(repoPath: string, file: string, subject: string): string {
  writeFileSync(path.join(repoPath, file), `${subject}\n`);
  git(['add', file], repoPath);
  git(['-c', 'user.email=test@example.local', '-c', 'user.name=Chora Unpushed Test', 'commit', '--quiet', '-m', subject], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
}

function objectPath(repoPath: string, sha: string): string {
  const objects = path.resolve(repoPath, git(['rev-parse', '--git-path', 'objects'], repoPath).stdout.trim());
  return path.join(objects, sha.slice(0, 2), sha.slice(2));
}

async function archiveEntries(root: string): Promise<string[]> {
  return fs.readdir(rootPaths(root).archive).catch(() => []);
}

interface WorktreeFixture {
  root: string;
  source: string;
  taskRoot: string;
  repoPath: string;
  taskId: string;
  taskBranch: string;
  baseSha: string;
}

async function startWorktreeTask(slug: string): Promise<WorktreeFixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-unpushed-root-'));
  const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-unpushed-src-'));
  await initRoot(root);
  const source = await makeSourceRepo(sources, 'repo-a');
  await scanRepos(root, sources, true);
  const started = await startTask(root, slug, ['repo-a'], {}, { deps: 'off', refreshLocal: false });
  const taskRoot = started.taskRoot as string;
  const manifest = await readManifest(taskRoot);
  return {
    root,
    source,
    taskRoot,
    repoPath: path.join(taskRoot, 'repos', 'repo-a'),
    taskId: manifest.task.id,
    taskBranch: manifest.repos['repo-a'].task_branch,
    baseSha: manifest.repos['repo-a'].base_ref_resolved_sha as string
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('./shell.js');
});

describe('end planning for unpushed commits', () => {
  it('lists commits only the task branch can reach with their sha and subject, and requires --archive-unpushed', async () => {
    const fixture = await startWorktreeTask('unpushed-dry-run');
    // A fresh worktree task has no remote-tracking refs or tags, so only the
    // recorded base commit keeps the initial commit out of the plan.
    expect(git(['for-each-ref', 'refs/remotes', 'refs/tags'], fixture.repoPath).stdout.trim()).toBe('');
    const fresh = await endTask(fixture.root, fixture.taskRoot, false);
    expect(fresh).toMatchObject({ dryRun: true, hasBlock: false, requiresArchiveUntracked: false, requiresArchiveUnpushed: false });
    expect(repoPlan(fresh).unpushed).toEqual([]);

    const first = commitFile(fixture.repoPath, 'first.txt', 'first unpushed');
    const second = commitFile(fixture.repoPath, 'second.txt', '修复: subject with\ta tab and trailing text');
    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: false, requiresArchiveUntracked: false, requiresArchiveUnpushed: true });
    expect(repoPlan(dry)).toEqual({
      block: [],
      archive: [],
      delete: [],
      unpushed: [
        { sha: second, subject: '修复: subject with\ta tab and trailing text' },
        { sha: first, subject: 'first unpushed' }
      ],
      errors: []
    });
    expectSchemaValid('end-result.schema.json', 'end dry-run with unpushed commits', { ok: true, command: 'end', data: dry });
    const { requiresArchiveUnpushed: _flag, ...withoutFlag } = dry;
    const withoutSubject = { ...dry, plan: { 'repo-a': { ...repoPlan(dry), unpushed: [{ sha: second }] } } };
    for (const invalid of [withoutFlag, withoutSubject]) {
      expect(ajv.getSchema('end-result.schema.json')?.({ ok: true, command: 'end', data: invalid })).toBe(false);
    }
  });

  it('excludes commits a remote-tracking branch contains and keeps detached HEAD commits', async () => {
    const fixture = await startWorktreeTask('unpushed-exclusions');
    const pushed = commitFile(fixture.repoPath, 'pushed.txt', 'pushed work');
    git(['push', '--quiet', 'origin', fixture.taskBranch], fixture.repoPath);
    expect(git(['rev-parse', '--verify', `refs/remotes/origin/${fixture.taskBranch}`], fixture.repoPath).stdout.trim()).toBe(pushed);
    const pushedPlan = await endTask(fixture.root, fixture.taskRoot, false);
    expect(pushedPlan).toMatchObject({ requiresArchiveUnpushed: false });
    expect(repoPlan(pushedPlan).unpushed).toEqual([]);

    const onBranch = commitFile(fixture.repoPath, 'branch.txt', 'branch work');
    git(['checkout', '--quiet', '--detach'], fixture.repoPath);
    const detached = commitFile(fixture.repoPath, 'detached.txt', 'detached work');
    expect(git(['rev-parse', `refs/heads/${fixture.taskBranch}`], fixture.repoPath).stdout.trim()).toBe(onBranch);
    const detachedPlan = await endTask(fixture.root, fixture.taskRoot, false);
    expect(detachedPlan).toMatchObject({ hasBlock: false, requiresArchiveUnpushed: true });
    expect(repoPlan(detachedPlan).unpushed).toEqual([
      { sha: detached, subject: 'detached work' },
      { sha: onBranch, subject: 'branch work' }
    ]);

    // With the task branch gone, the detached HEAD is the only tip and still protects its whole unpushed history.
    git(['branch', '--quiet', '-D', fixture.taskBranch], fixture.repoPath);
    expect(repoPlan(await endTask(fixture.root, fixture.taskRoot, false)).unpushed).toEqual([
      { sha: detached, subject: 'detached work' },
      { sha: onBranch, subject: 'branch work' }
    ]);
    const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUnpushed: true, reclaim: 'sync' });
    const bundle = path.join(ended.archiveRoot as string, 'unpushed', 'repo-a.bundle');
    expect(ended.unpushedBundles).toEqual([{ repo: 'repo-a', bundle, refs: ['HEAD'], commits: [detached, onBranch] }]);
    const mirror = mirrorPath(fixture.root, 'repo-a');
    expect(git(['--git-dir', mirror, 'bundle', 'verify', bundle], undefined, true).status).toBe(0);
    expect(git(['--git-dir', mirror, 'bundle', 'list-heads', bundle]).stdout.trim()).toBe(`${detached} HEAD`);
  });

  it('treats a commit that only a local tag holds as unpushed: lists it, blocks --execute, and bundles it', async () => {
    const fixture = await startWorktreeTask('unpushed-local-tag');
    const tagged = commitFile(fixture.repoPath, 'tagged.txt', 'tagged work');
    git(['tag', 'keep-tagged-work'], fixture.repoPath);
    git(['-c', 'user.email=test@example.local', '-c', 'user.name=Chora Unpushed Test', 'tag', '--annotate', '--message', 'annotated', 'keep-annotated-work'], fixture.repoPath);
    expect(git(['for-each-ref', '--format=%(refname)', 'refs/remotes'], fixture.repoPath).stdout.trim()).toBe('');

    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUnpushed: true });
    expect(repoPlan(dry).unpushed).toEqual([{ sha: tagged, subject: 'tagged work' }]);

    await expect(endTask(fixture.root, fixture.taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has commits that no remote-tracking branch contains.',
      details: { plan: { 'repo-a': { unpushed: [{ sha: tagged, subject: 'tagged work' }] } } }
    });
    await expect(fs.access(fixture.repoPath)).resolves.toBeUndefined();
    expect(await archiveEntries(fixture.root)).toEqual([]);

    const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUnpushed: true, reclaim: 'sync' });
    const bundle = path.join(ended.archiveRoot as string, 'unpushed', 'repo-a.bundle');
    expect(ended.unpushedBundles).toEqual([
      { repo: 'repo-a', bundle, refs: ['HEAD', `refs/heads/${fixture.taskBranch}`], commits: [tagged] }
    ]);
    const restore = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'chora-unpushed-tag-restore-')), 'restore');
    git(['clone', '--quiet', fixture.source, restore]);
    git(['fetch', '--quiet', bundle, `refs/heads/${fixture.taskBranch}:refs/heads/restored`], restore);
    expect(git(['rev-parse', 'restored'], restore).stdout.trim()).toBe(tagged);
    expect(git(['show', 'restored:tagged.txt'], restore).stdout).toBe('tagged work\n');
  });

  it('ignores an unresolvable or missing recorded base instead of failing git log', async () => {
    const fixture = await startWorktreeTask('unpushed-base');
    const manifest = await readManifest(fixture.taskRoot);
    manifest.repos['repo-a'].base_ref_resolved_sha = 'f'.repeat(40);
    await writeManifest(fixture.taskRoot, manifest);
    const unresolvable = await endTask(fixture.root, fixture.taskRoot, false);
    expect(unresolvable).toMatchObject({ hasBlock: false, requiresArchiveUnpushed: true });
    expect(repoPlan(unresolvable)).toMatchObject({ block: [], errors: [], unpushed: [{ sha: fixture.baseSha, subject: 'init' }] });

    manifest.repos['repo-a'].base_ref_resolved_sha = null;
    await writeManifest(fixture.taskRoot, manifest);
    const missing = await endTask(fixture.root, fixture.taskRoot, false);
    expect(repoPlan(missing)).toMatchObject({ block: [], errors: [], unpushed: [{ sha: fixture.baseSha, subject: 'init' }] });
  });

  it('lists nothing when neither HEAD nor the task branch resolves', async () => {
    const fixture = await startWorktreeTask('unpushed-no-tips');
    commitFile(fixture.repoPath, 'deleted.txt', 'work on a branch the user deleted');
    git(['checkout', '--quiet', '--orphan', 'scratch'], fixture.repoPath);
    git(['rm', '-r', '--quiet', '-f', '.'], fixture.repoPath);
    git(['branch', '--quiet', '-D', fixture.taskBranch], fixture.repoPath);

    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUnpushed: false });
    expect(repoPlan(dry)).toEqual({ block: [], archive: [], delete: [], unpushed: [], errors: [] });
    await expect(endTask(fixture.root, fixture.taskRoot, true, { reclaim: 'sync' })).resolves.toMatchObject({ unpushedBundles: [] });
  });

  it('blocks the plan with <git-log-failed> when git log cannot walk the task history', async () => {
    const fixture = await startWorktreeTask('unpushed-log-failure');
    const parent = commitFile(fixture.repoPath, 'parent.txt', 'parent');
    commitFile(fixture.repoPath, 'child.txt', 'child');
    await fs.rm(objectPath(fixture.repoPath, parent), { force: true });
    expect(git(['cat-file', '-e', parent], fixture.repoPath, true).status).not.toBe(0);

    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true, requiresArchiveUnpushed: false });
    const plan = repoPlan(dry);
    expect(plan.block).toEqual(['<git-log-failed>']);
    expect(plan.unpushed).toEqual([]);
    expect(plan.errors).toEqual([
      {
        command: `git log --format=%H%x09%s HEAD refs/heads/${fixture.taskBranch} --not --remotes ${fixture.baseSha}`,
        status: expect.any(Number),
        stderr: expect.stringContaining(parent),
        stdout: expect.any(String)
      }
    ]);
    expect(plan.errors[0].status).not.toBe(0);
    expectSchemaValid('end-result.schema.json', 'end dry-run with a failed git log', { ok: true, command: 'end', data: dry });

    await expect(endTask(fixture.root, fixture.taskRoot, true, { archiveUnpushed: true })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has blocking repository state.'
    });
    await expect(fs.access(fixture.repoPath)).resolves.toBeUndefined();
    expect(await archiveEntries(fixture.root)).toEqual([]);
  });

});

describe('end --execute with unpushed commits', () => {
  it('refuses teardown without --archive-unpushed and leaves the task untouched', async () => {
    const fixture = await startWorktreeTask('unpushed-blocked');
    const sha = commitFile(fixture.repoPath, 'work.txt', 'unpushed work');
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');

    await expect(endTask(fixture.root, fixture.taskRoot, true)).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has protected untracked files.'
    });
    await expect(endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      exitCode: 2,
      message: 'Task has commits that no remote-tracking branch contains.',
      hint: expect.stringContaining('--archive-unpushed'),
      details: { plan: { 'repo-a': { archive: ['.env.local'], unpushed: [{ sha, subject: 'unpushed work' }] } } }
    });

    expect(await archiveEntries(fixture.root)).toEqual([]);
    await expect(fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
    expect(git(['rev-parse', `refs/heads/${fixture.taskBranch}`], fixture.repoPath).stdout.trim()).toBe(sha);
    await expect(endTask(fixture.root, fixture.taskRoot, false)).resolves.toMatchObject({ requiresArchiveUnpushed: true });
  });

  it('bundles unpushed commits so a fresh clone can restore them and appends the archive index', async () => {
    const fixture = await startWorktreeTask('unpushed-bundle');
    const first = commitFile(fixture.repoPath, 'first.txt', 'first unpushed');
    const second = commitFile(fixture.repoPath, 'second.txt', 'second unpushed');
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');

    const ended = await endTask(fixture.root, fixture.taskRoot, true, {
      archiveUntracked: true,
      archiveUnpushed: true,
      reclaim: 'sync'
    });
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    const indexPath = path.join(rootPaths(fixture.root).archive, 'index.jsonl');
    const bundle = path.join(archiveRoot, 'unpushed', 'repo-a.bundle');
    expect(ended).toMatchObject({
      dryRun: false,
      archiveRoot,
      archiveIndex: indexPath,
      removedTaskRoot: fixture.taskRoot,
      unpushedBundles: [{ repo: 'repo-a', bundle, refs: ['HEAD', `refs/heads/${fixture.taskBranch}`], commits: [second, first] }],
      plan: {
        'repo-a': {
          unpushed: [
            { sha: second, subject: 'second unpushed' },
            { sha: first, subject: 'first unpushed' }
          ]
        }
      }
    });
    expectSchemaValid('end-result.schema.json', 'end --execute --archive-unpushed result', { ok: true, command: 'end', data: ended });
    await expect(fs.readFile(path.join(archiveRoot, 'protected-untracked', 'repo-a', '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
    expect(await archiveEntries(fixture.root)).toEqual([fixture.taskId, 'index.jsonl'].sort());

    // Teardown removed the only refs to these commits; the bundle is what is left.
    await expect(fs.access(fixture.taskRoot)).rejects.toBeTruthy();
    const mirror = mirrorPath(fixture.root, 'repo-a');
    expect(git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `refs/heads/${fixture.taskBranch}`], undefined, true).status).not.toBe(0);

    const restore = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'chora-unpushed-restore-')), 'restore');
    git(['clone', '--quiet', fixture.source, restore]);
    expect(git(['bundle', 'verify', bundle], restore, true).status).toBe(0);
    expect(git(['bundle', 'list-heads', bundle], restore).stdout.trim().split('\n').sort()).toEqual(
      [`${second} HEAD`, `${second} refs/heads/${fixture.taskBranch}`].sort()
    );
    const [{ refs }] = ended.unpushedBundles as Array<{ refs: string[] }>;
    refs.forEach((ref, index) => {
      git(['fetch', '--quiet', bundle, `${ref}:refs/heads/restored-${index}`], restore);
      expect(git(['rev-parse', `restored-${index}`], restore).stdout.trim()).toBe(second);
    });
    git(['fetch', '--quiet', bundle, `refs/heads/${fixture.taskBranch}:refs/heads/restored`], restore);
    expect(git(['log', '--format=%H%x09%s', 'restored', '--not', fixture.baseSha], restore).stdout).toBe(
      `${second}\tsecond unpushed\n${first}\tfirst unpushed\n`
    );
    expect(git(['show', 'restored:second.txt'], restore).stdout).toBe('second unpushed\n');

    const archivedManifest = await readManifest(archiveRoot);
    const indexText = await fs.readFile(indexPath, 'utf8');
    expect(indexText.endsWith('\n')).toBe(true);
    const lines = indexText.trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(entry).toEqual({
      endedAt: expect.any(String),
      id: fixture.taskId,
      slug: 'unpushed-bundle',
      workspaceName: null,
      createdAt: archivedManifest.task.created_at,
      archiveRoot,
      repos: ['repo-a']
    });
    expect(new Date(entry.endedAt as string).toISOString()).toBe(entry.endedAt);
    expectSchemaValid('archive-index-entry.schema.json', 'archive index line', entry);
  }, 60_000);

  it.each([
    ['the recorded base', false],
    ['a pushed commit', true]
  ])('reports only the task branch ref when HEAD sits on %s and the branch is ahead', async (label, pushFirst) => {
    const fixture = await startWorktreeTask(pushFirst ? 'unpushed-refs-pushed' : 'unpushed-refs-base');
    let headTarget = fixture.baseSha;
    if (pushFirst) {
      headTarget = commitFile(fixture.repoPath, 'pushed.txt', 'pushed work');
      git(['push', '--quiet', 'origin', fixture.taskBranch], fixture.repoPath);
    }
    const ahead = commitFile(fixture.repoPath, 'ahead.txt', 'task branch work');
    git(['checkout', '--quiet', '--detach', headTarget], fixture.repoPath);
    expect(repoPlan(await endTask(fixture.root, fixture.taskRoot, false)).unpushed).toEqual([{ sha: ahead, subject: 'task branch work' }]);

    const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUnpushed: true, reclaim: 'sync' });
    const bundle = path.join(ended.archiveRoot as string, 'unpushed', 'repo-a.bundle');
    expect(ended.unpushedBundles).toEqual([{ repo: 'repo-a', bundle, refs: [`refs/heads/${fixture.taskBranch}`], commits: [ahead] }]);
    expectSchemaValid('end-result.schema.json', `end result with HEAD on ${label}`, { ok: true, command: 'end', data: ended });

    const restore = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'chora-unpushed-refs-restore-')), 'restore');
    git(['clone', '--quiet', fixture.source, restore]);
    expect(git(['bundle', 'list-heads', bundle], restore).stdout.trim()).toBe(`${ahead} refs/heads/${fixture.taskBranch}`);
    git(['fetch', '--quiet', bundle, `refs/heads/${fixture.taskBranch}:refs/heads/restored`], restore);
    expect(git(['rev-parse', 'restored'], restore).stdout.trim()).toBe(ahead);
    expect(git(['show', 'restored:ahead.txt'], restore).stdout).toBe('task branch work\n');
  });

  it('appends one archive index line per ended task, carrying the workspace name', async () => {
    const fixture = await startWorktreeTask('unpushed-index-first');
    await endTask(fixture.root, fixture.taskRoot, true, { reclaim: 'sync' });
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-unpushed-index-src-'));
    await makeSourceRepo(sources, 'repo-b');
    await scanRepos(fixture.root, sources, true);
    const named = await startTask(fixture.root, 'unpushed-index-named', ['repo-b'], { workspaceName: 'Index Display Name' }, {
      deps: 'off',
      refreshLocal: false
    });
    const namedManifest = await readManifest(named.taskRoot as string);
    const ended = await endTask(fixture.root, named.taskRoot as string, true, { reclaim: 'sync' });
    const indexPath = path.join(rootPaths(fixture.root).archive, 'index.jsonl');
    expect(ended).toMatchObject({ archiveIndex: indexPath, unpushedBundles: [] });

    const entries = (await fs.readFile(indexPath, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries.map((entry) => entry.slug)).toEqual(['unpushed-index-first', 'unpushed-index-named']);
    expect(entries[1]).toMatchObject({
      id: namedManifest.task.id,
      workspaceName: 'Index Display Name',
      createdAt: namedManifest.task.created_at,
      archiveRoot: ended.archiveRoot,
      repos: ['repo-b']
    });
    for (const entry of entries) {
      expectSchemaValid('archive-index-entry.schema.json', `archive index line for ${String(entry.slug)}`, entry);
    }
  }, 60_000);

  it('reports archiveIndex null but still completes teardown when the index cannot be appended', async () => {
    const fixture = await startWorktreeTask('unpushed-index-failure');
    const indexPath = path.join(rootPaths(fixture.root).archive, 'index.jsonl');
    await fs.mkdir(indexPath, { recursive: true });

    const ended = await endTask(fixture.root, fixture.taskRoot, true, { reclaim: 'sync' });
    expect(ended).toMatchObject({ dryRun: false, archiveIndex: null, unpushedBundles: [], removedTaskRoot: fixture.taskRoot });
    expectSchemaValid('end-result.schema.json', 'end result with a failed archive index append', { ok: true, command: 'end', data: ended });
    await expect(fs.access(fixture.taskRoot)).rejects.toBeTruthy();
    await expect(fs.access(path.join(ended.archiveRoot as string, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    expect((await fs.stat(indexPath)).isDirectory()).toBe(true);
  });

  it('fails with GIT_CACHE_ERROR before moving protected files when the bundle cannot be written', async () => {
    const fixture = await startWorktreeTask('unpushed-bundle-failure');
    const sha = commitFile(fixture.repoPath, 'lost-blob.txt', 'commit whose blob goes missing');
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');
    // Planning only reads commits, while bundling must pack trees and blobs too.
    const blob = git(['rev-parse', 'HEAD:lost-blob.txt'], fixture.repoPath).stdout.trim();
    await fs.rm(objectPath(fixture.repoPath, blob), { force: true });
    await expect(endTask(fixture.root, fixture.taskRoot, false)).resolves.toMatchObject({
      hasBlock: false,
      requiresArchiveUntracked: true,
      requiresArchiveUnpushed: true
    });

    await expect(
      endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, archiveUnpushed: true, reclaim: 'sync' })
    ).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR',
      exitCode: 4,
      message: 'Could not bundle unpushed commits before teardown.',
      hint: expect.stringContaining('retry end --execute'),
      details: {
        repo: 'repo-a',
        command: expect.stringMatching(
          new RegExp(`^git bundle create .*unpushed/repo-a\\.bundle HEAD refs/heads/${fixture.taskBranch} --not --remotes ${fixture.baseSha}$`)
        ),
        status: expect.any(Number),
        stderr: expect.stringContaining(blob)
      }
    });

    expect(await archiveEntries(fixture.root)).toEqual([]);
    await expect(fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
    expect(git(['rev-parse', 'HEAD'], fixture.repoPath).stdout.trim()).toBe(sha);
    await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
  });

});

describe('end --execute final check after protected files were moved', () => {
  const changedHint = 'Any protected files already moved were put back into the task. Inspect the final plan before retrying end --execute.';

  async function importEndTaskWithGitHook(beforeGit: (args: string[]) => void): Promise<typeof endTask> {
    vi.resetModules();
    vi.doMock('./shell.js', async () => {
      const actual = await vi.importActual<typeof import('./shell.js')>('./shell.js');
      return {
        ...actual,
        git: vi.fn((args: string[], cwd?: string, allowFailure?: boolean) => {
          beforeGit(args);
          return actual.git(args, cwd, allowFailure);
        })
      };
    });
    return (await import('./task.js')).endTask;
  }

  async function writeProtectedWork(repoPath: string): Promise<void> {
    await fs.writeFile(path.join(repoPath, '.env.local'), 'SECRET=1\n');
    await fs.mkdir(path.join(repoPath, 'notes', 'deep'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'notes', 'todo.md'), 'original todo\n');
    await fs.writeFile(path.join(repoPath, 'notes', 'deep', 'more.md'), 'original more\n');
  }

  async function caughtError(promise: Promise<unknown>): Promise<any> {
    return promise.then(
      () => {
        throw new Error('expected end --execute to abort');
      },
      (error: unknown) => error
    );
  }

  it('puts moved files and directories back and discards the staged archive when unpushed commits change', async () => {
    const fixture = await startWorktreeTask('unpushed-final-check');
    const first = commitFile(fixture.repoPath, 'first.txt', 'first unpushed');
    await writeProtectedWork(fixture.repoPath);
    expect(repoPlan(await endTask(fixture.root, fixture.taskRoot, false)).archive).toEqual(['.env.local', 'notes/']);
    let raced = '';
    let statusCalls = 0;
    const repoEntriesAtFinalCheck: string[] = [];
    const hookedEndTask = await importEndTaskWithGitHook((args) => {
      if (args[0] === 'bundle' && args[1] === 'list-heads' && !raced) {
        raced = commitFile(fixture.repoPath, 'raced.txt', 'committed during teardown');
      }
      // The plan is checked again under the operation lock; the third status is the final check.
      if (args[0] === 'status' && ++statusCalls === 3) {
        repoEntriesAtFinalCheck.push(...readdirSync(fixture.repoPath));
      }
    });

    const error = await caughtError(
      hookedEndTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, archiveUnpushed: true, reclaim: 'sync' })
    );
    expect(raced).toMatch(/^[0-9a-f]{40}$/);
    expect(statusCalls).toBe(3);
    // Both entries had been moved out of the repo when the final check ran.
    expect(repoEntriesAtFinalCheck).not.toContain('.env.local');
    expect(repoEntriesAtFinalCheck).not.toContain('notes');
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE',
      exitCode: 2,
      message: 'Task state changed during teardown.',
      hint: changedHint,
      details: {
        plan: {
          'repo-a': {
            block: [],
            archive: [],
            unpushed: [
              { sha: raced, subject: 'committed during teardown' },
              { sha: first, subject: 'first unpushed' }
            ]
          }
        }
      }
    });
    expect(error.details.restoredAside).toEqual([]);

    await expect(fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
    await expect(fs.readFile(path.join(fixture.repoPath, 'notes', 'todo.md'), 'utf8')).resolves.toBe('original todo\n');
    await expect(fs.readFile(path.join(fixture.repoPath, 'notes', 'deep', 'more.md'), 'utf8')).resolves.toBe('original more\n');
    expect(readdirSync(fixture.repoPath).filter((entry) => entry.includes('chora-restored'))).toEqual([]);
    // Nothing was committed to the archive: no staging directory, no final archive directory, no index line.
    expect(await archiveEntries(fixture.root)).toEqual([]);
    await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    expect(git(['rev-parse', `refs/heads/${fixture.taskBranch}`], fixture.repoPath).stdout.trim()).toBe(raced);
    const retry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(retry).toMatchObject({ dryRun: true, requiresArchiveUntracked: true, requiresArchiveUnpushed: true });
    expect(repoPlan(retry).archive).toEqual(['.env.local', 'notes/']);
  });

  it('keeps paths recreated during teardown and restores the moved file and directory beside them', async () => {
    const fixture = await startWorktreeTask('unpushed-final-check-collision');
    await writeProtectedWork(fixture.repoPath);
    let statusCalls = 0;
    const hookedEndTask = await importEndTaskWithGitHook((args) => {
      if (args[0] === 'status' && ++statusCalls === 3) {
        writeFileSync(path.join(fixture.repoPath, '.env.local'), 'RECREATED=1\n');
        mkdirSync(path.join(fixture.repoPath, 'notes'));
        writeFileSync(path.join(fixture.repoPath, 'notes', 'new.md'), 'recreated note\n');
      }
    });

    const before = Date.now();
    const error = await caughtError(hookedEndTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    const after = Date.now();
    expect(statusCalls).toBe(3);
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task state changed during teardown.',
      hint: changedHint,
      details: { plan: { 'repo-a': { block: [], archive: ['.env.local', 'notes/'], unpushed: [] } } }
    });
    const restoredAside = error.details.restoredAside as string[];
    expect(restoredAside).toEqual([
      expect.stringMatching(/^repo-a\/\.env\.local\.chora-restored-\d+$/),
      expect.stringMatching(/^repo-a\/notes\.chora-restored-\d+$/)
    ]);
    const suffix = restoredAside[0].slice('repo-a/.env.local'.length);
    expect(restoredAside[1]).toBe(`repo-a/notes${suffix}`);
    const stamp = Number(suffix.slice('.chora-restored-'.length));
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(after);

    // The recreated content stays at the planned paths and is not merged with the moved copies.
    await expect(fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).resolves.toBe('RECREATED=1\n');
    expect(readdirSync(path.join(fixture.repoPath, 'notes'))).toEqual(['new.md']);
    await expect(fs.readFile(path.join(fixture.repoPath, `.env.local${suffix}`), 'utf8')).resolves.toBe('SECRET=1\n');
    expect(readdirSync(path.join(fixture.repoPath, `notes${suffix}`)).sort()).toEqual(['deep', 'todo.md']);
    await expect(fs.readFile(path.join(fixture.repoPath, `notes${suffix}`, 'todo.md'), 'utf8')).resolves.toBe('original todo\n');
    await expect(fs.readFile(path.join(fixture.repoPath, `notes${suffix}`, 'deep', 'more.md'), 'utf8')).resolves.toBe('original more\n');
    expect(await archiveEntries(fixture.root)).toEqual([]);
    await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();

    // A retry would rescue both the recreated paths and the restored copies.
    expect(repoPlan(await endTask(fixture.root, fixture.taskRoot, false)).archive.sort()).toEqual(
      ['.env.local', `.env.local${suffix}`, 'notes/', `notes${suffix}/`].sort()
    );
  });

  it('reports a quarantine entry created mid-teardown as BLOCKING_STATE and puts moved files back', async () => {
    const fixture = await startWorktreeTask('unpushed-final-check-quarantine');
    await writeProtectedWork(fixture.repoPath);
    let quarantined = false;
    let logCalls = 0;
    const hookedEndTask = await importEndTaskWithGitHook((args) => {
      // Each plan reads the quarantine directory before it walks the repo history, so
      // one created during the check under the operation lock is first seen by the final check.
      if (args[0] === 'log' && ++logCalls === 2) {
        quarantined = true;
        mkdirSync(path.join(fixture.taskRoot, 'quarantine', 'late-repo'), { recursive: true });
      }
    });

    const error = await caughtError(hookedEndTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    expect(quarantined).toBe(true);
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE',
      exitCode: 2,
      message: 'Task state changed during teardown.',
      hint: changedHint,
      details: {
        plan: {
          __quarantine__: {
            block: ['late-repo'],
            archive: [],
            delete: [],
            unpushed: [],
            errors: [{ reason: 'quarantine-not-empty', hint: 'Inspect, export, or remove quarantined repos before teardown.' }]
          },
          'repo-a': { block: [], archive: [], unpushed: [] }
        },
        restoredAside: []
      }
    });
    await expect(fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
    await expect(fs.readFile(path.join(fixture.repoPath, 'notes', 'todo.md'), 'utf8')).resolves.toBe('original todo\n');
    await expect(fs.readFile(path.join(fixture.repoPath, 'notes', 'deep', 'more.md'), 'utf8')).resolves.toBe('original more\n');
    expect(await archiveEntries(fixture.root)).toEqual([]);
    await expect(fs.access(path.join(fixture.taskRoot, 'quarantine', 'late-repo'))).resolves.toBeUndefined();
    await expect(endTask(fixture.root, fixture.taskRoot, false)).resolves.toMatchObject({ hasBlock: true });
  });
});
