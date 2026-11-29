import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChildTask } from './child.js';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { addReposToTask, doctorTask, endTask, startTask } from './task.js';
import type { Manifest } from './types.js';

// A checkout that fails inside `git worktree add -B` (a smudge or LFS filter, a
// full disk) used to leave the task branch it had just created in the shared
// mirror: end then blocked on the repo, and the same child create could not be
// run again. These tests make the checkout fail with a required smudge filter
// that exits non-zero, and recover with end and a rerun.
//
// The filter, the attributes file and every other Git setting are written to this
// test's own Git global config file; the user's ~/.gitconfig, the system config,
// the chora config home and the default agent root are never read or written.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaDir = path.join(repoRoot, 'docs', 'json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const schemaFile of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, schemaFile), 'utf8')), schemaFile);
}

function expectSchemaValid(schemaName: string, label: string, value: unknown): void {
  const validate = ajv.getSchema(schemaName)!;
  if (!validate(value)) {
    throw new Error(`${schemaName} rejected ${label}: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

const CHILD_NOTE = /<!-- chora:start-failure -->\n- Workspace creation failed at \S+: ([A-Z_]+) — (.+)\n/;
const neverCreated = { block: [], archive: [], delete: [], unpushed: [], errors: [], neverCreated: true };
const cleanCheckout = { block: [], archive: [], delete: [], unpushed: [], errors: [] };
const startOptions = { deps: 'off', refreshLocal: false } as const;

let base = '';
let root = '';
let sources = '';
let gitconfig = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-checkout-failure-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  gitconfig = path.join(base, 'user.gitconfig');
  await fs.writeFile(gitconfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  for (const name of ['alpha', 'beta']) {
    const repo = path.join(sources, name);
    await fs.mkdir(repo, { recursive: true });
    await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
    git(['init', '-q', '-b', 'main'], repo);
    git(['add', '-A'], repo);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], repo);
  }
  await initRoot(root);
  await scanRepos(root, sources, true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

function globalConfig(key: string, value: string): void {
  git(['config', '--file', gitconfig, key, value]);
}

// The checkout of README.md runs a smudge filter that fails. Its clean side
// passes content through, so reading the parent's checkout never runs into it.
async function failCheckouts(): Promise<void> {
  const attributes = path.join(base, 'attributes');
  await fs.writeFile(attributes, 'README.md filter=boom\n');
  globalConfig('core.attributesFile', attributes);
  globalConfig('filter.boom.smudge', 'false');
  globalConfig('filter.boom.clean', 'cat');
  globalConfig('filter.boom.required', 'true');
}

function allowCheckouts(): void {
  git(['config', '--file', gitconfig, '--unset', 'core.attributesFile']);
}

async function runCli(...args: string[]): Promise<{ code: number; output: any; error: any }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let code = 0;
  await runCliEntrypoint(['node', 'chora', '--root', root, '--json', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => {
      code = value;
    }
  });
  return { code, output: stdout.length ? JSON.parse(stdout.join('\n')) : null, error: stderr.length ? JSON.parse(stderr.join('\n')) : null };
}

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (error: unknown) => error
  );
}

function refs(mirror: string): Record<string, string> {
  const listed = git(['--git-dir', mirror, 'for-each-ref', '--format=%(refname) %(objectname)']).stdout.trim().split('\n');
  return Object.fromEntries(listed.filter(Boolean).map((line) => line.split(' ') as [string, string]));
}

function withoutTask(listed: Record<string, string>, slug: string): Record<string, string> {
  return Object.fromEntries(Object.entries(listed).filter(([ref]) => !ref.startsWith(`refs/heads/task/${slug}/`)));
}

function taskBranches(mirror: string, slug: string): string[] {
  return Object.keys(refs(mirror)).filter((ref) => ref.startsWith(`refs/heads/task/${slug}/`));
}

async function absent(target: string): Promise<boolean> {
  return fs.lstat(target).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
  );
}

// Everything about the parent that a child create and the end of a child must leave alone.
async function parentState(parentRoot: string) {
  const manifest = await readManifest(parentRoot);
  const result: Record<string, unknown> = {};
  for (const [name, repo] of Object.entries(manifest.repos)) {
    const checkout = path.join(parentRoot, repo.path);
    result[name] = {
      head: git(['rev-parse', 'HEAD'], checkout).stdout.trim(),
      branch: git(['branch', '--show-current'], checkout).stdout.trim(),
      status: git(['status', '--porcelain=v1', '--ignored', '--untracked-files=all'], checkout).stdout,
      taskBranchTip: git(['--git-dir', repo.cache, 'rev-parse', `refs/heads/${repo.task_branch}`]).stdout.trim(),
      mirrorRefs: refs(repo.cache)
    };
  }
  return result;
}

describe('a child whose checkout fails inside git worktree add', () => {
  it('leaves no child task branch, so end plans the repos as never created and the same child create then succeeds', async () => {
    const created = await startTask(root, 'parent', ['alpha', 'beta'], {}, startOptions);
    const parentRoot = created.taskRoot as string;
    const parentId = (created.task as Manifest['task']).id;
    const parentManifest = await readManifest(parentRoot);
    const mirrors = { alpha: parentManifest.repos.alpha.cache, beta: parentManifest.repos.beta.cache };
    const parentBefore = await parentState(parentRoot);
    expect(parentBefore.alpha).toMatchObject({ status: '' });

    await failCheckouts();
    const failed = await runCli('child', 'create', parentId, 'kid', '--repo', 'alpha', '--repo', 'beta');
    expect(failed.code).toBe(4);
    expect(failed.output).toBeNull();
    expectSchemaValid('command-result.schema.json', 'failed child create', failed.error);
    expect(failed.error).toMatchObject({
      ok: false,
      command: 'child create',
      error: {
        code: 'GIT_CACHE_ERROR',
        message: expect.stringMatching(/worktree add -B task\/kid\/alpha\/[0-9a-f]{8} .* failed$/),
        details: { taskRoot: expect.stringMatching(/\/tasks\/task-kid-[0-9a-f]{8}$/), operationId: expect.any(String) }
      }
    });
    const childRoot = failed.error.error.details.taskRoot as string;
    const childManifest = await readManifest(childRoot);
    expect(childManifest.task).toMatchObject({ slug: 'kid', parent_id: parentId });
    const [, code] = (await fs.readFile(path.join(childRoot, 'context', 'current-task.md'), 'utf8')).match(CHILD_NOTE)!;
    expect(code).toBe('GIT_CACHE_ERROR');

    // The failed checkout left neither the branch it created nor a worktree behind.
    expect(taskBranches(mirrors.alpha, 'kid')).toEqual([]);
    expect(taskBranches(mirrors.beta, 'kid')).toEqual([]);
    expect(await absent(path.join(childRoot, childManifest.repos.alpha.path))).toBe(true);
    expect(await absent(path.join(childRoot, childManifest.repos.beta.path))).toBe(true);
    expect(git(['--git-dir', mirrors.alpha, 'worktree', 'list', '--porcelain']).stdout).not.toContain(childRoot);
    expect(await parentState(parentRoot)).toEqual(parentBefore);
    allowCheckouts();

    const dryRun = await runCli('end', path.basename(childRoot), '--dry-run');
    expect(dryRun.code).toBe(0);
    expectSchemaValid('command-result.schema.json', 'end dry run', dryRun.output);
    expect(dryRun.output.data).toMatchObject({ dryRun: true, hasBlock: false, plan: { alpha: neverCreated, beta: neverCreated } });

    const ended = await runCli('end', path.basename(childRoot), '--execute', '--reclaim-sync');
    expect(ended.code).toBe(0);
    expect(ended.output.data).toMatchObject({ dryRun: false, removedTaskRoot: childRoot, plan: { alpha: neverCreated, beta: neverCreated } });
    expect(await absent(childRoot)).toBe(true);
    expect(await parentState(parentRoot)).toEqual(parentBefore);

    const retried = await runCli('child', 'create', parentId, 'kid', '--repo', 'alpha', '--repo', 'beta');
    expect(retried.code).toBe(0);
    expect(retried.output.data).toMatchObject({ mainOperation: 'succeeded', doctor: { ok: true } });
    const retriedRoot = retried.output.data.taskRoot as string;
    expect(retriedRoot).not.toBe(childRoot);
    const retriedManifest = await readManifest(retriedRoot);
    for (const repo of ['alpha', 'beta'] as const) {
      const checkout = path.join(retriedRoot, retriedManifest.repos[repo].path);
      expect(git(['rev-parse', 'HEAD'], checkout).stdout.trim()).toBe((parentBefore[repo] as { head: string }).head);
      expect(git(['branch', '--show-current'], checkout).stdout.trim()).toBe(retriedManifest.repos[repo].task_branch);
      expect(taskBranches(mirrors[repo], 'kid')).toEqual([`refs/heads/${retriedManifest.repos[repo].task_branch}`]);
    }
    expect(await fs.readFile(path.join(retriedRoot, 'context', 'current-task.md'), 'utf8')).not.toContain('chora:start-failure');

    // The parent, its branches and every other ref of the shared mirrors are as they were.
    const parentAfter = await parentState(parentRoot);
    for (const repo of ['alpha', 'beta']) {
      const before = parentBefore[repo] as { mirrorRefs: Record<string, string> };
      const after = parentAfter[repo] as { mirrorRefs: Record<string, string> };
      expect({ ...after, mirrorRefs: withoutTask(after.mirrorRefs, 'kid') }).toEqual(before);
    }
    expect((await doctorTask(parentRoot)).ok).toBe(true);
  }, 90_000);

  it('ends a child whose checkout succeeded but whose origin check failed, and the same child create then succeeds', async () => {
    const created = await startTask(root, 'parent', ['alpha'], {}, startOptions);
    const parentRoot = created.taskRoot as string;
    const parentId = (created.task as Manifest['task']).id;
    const mirror = (await readManifest(parentRoot)).repos.alpha.cache;
    const parentBefore = await parentState(parentRoot);

    // Git reports another origin for the child's branches only, through a global include.
    const elsewhere = path.join(base, 'elsewhere', 'alpha');
    const include = path.join(base, 'child-origin.gitconfig');
    git(['config', '--file', include, 'remote.origin.url', elsewhere]);
    globalConfig('includeIf.onbranch:task/kid/**.path', include);

    const failed = await caught(createChildTask(root, parentId, 'kid', { repos: ['alpha'] }));
    expect(failed).toMatchObject({
      code: 'CONFIG_ERROR',
      exitCode: 3,
      message: 'Origin mismatch after worktree checkout for alpha',
      details: { expected: path.join(sources, 'alpha'), actual: elsewhere, taskRoot: expect.stringMatching(/\/task-kid-[0-9a-f]{8}$/) }
    });
    const childRoot = failed.details.taskRoot as string;
    const childRepo = (await readManifest(childRoot)).repos.alpha;
    // The checkout itself exists, on its task branch.
    expect(git(['branch', '--show-current'], path.join(childRoot, childRepo.path)).stdout.trim()).toBe(childRepo.task_branch);
    expect(taskBranches(mirror, 'kid')).toEqual([`refs/heads/${childRepo.task_branch}`]);
    git(['config', '--file', gitconfig, '--unset', 'includeIf.onbranch:task/kid/**.path']);

    const dryRun = await endTask(root, childRoot, false);
    expect(dryRun).toMatchObject({ dryRun: true, hasBlock: false, plan: { alpha: cleanCheckout } });
    expect(await endTask(root, childRoot, true, { reclaim: 'sync' })).toMatchObject({ removedTaskRoot: childRoot });
    expect(await absent(childRoot)).toBe(true);
    expect(taskBranches(mirror, 'kid')).toEqual([]);

    const retried = await createChildTask(root, parentId, 'kid', { repos: ['alpha'] });
    expect(retried).toMatchObject({ mainOperation: 'succeeded', doctor: { ok: true } });
    const after = await parentState(parentRoot);
    const alphaAfter = after.alpha as { mirrorRefs: Record<string, string> };
    expect({ ...alphaAfter, mirrorRefs: withoutTask(alphaAfter.mirrorRefs, 'kid') }).toEqual(parentBefore.alpha);
  }, 90_000);
});

describe('a start or add-repo whose checkout fails inside git worktree add', () => {
  it('leaves no task branch for that repo, so end plans it as never created, and a rerun succeeds', async () => {
    await failCheckouts();
    const failed = await caught(startTask(root, 'starting', ['alpha'], {}, startOptions));
    expect(failed).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { taskRoot: expect.stringMatching(/\/task-starting-[0-9a-f]{8}$/) } });
    const taskRoot = failed.details.taskRoot as string;
    const alpha = (await readManifest(taskRoot)).repos.alpha;
    expect(taskBranches(alpha.cache, 'starting')).toEqual([]);
    expect(await absent(path.join(taskRoot, alpha.path))).toBe(true);
    expect(await endTask(root, taskRoot, false)).toMatchObject({ hasBlock: false, plan: { alpha: neverCreated } });

    // start resumes the same task once the checkout can succeed.
    allowCheckouts();
    const resumed = await startTask(root, 'starting', ['alpha'], {}, startOptions);
    expect(resumed).toMatchObject({ resumed: true, taskRoot, doctor: { ok: true } });
    expect(taskBranches(alpha.cache, 'starting')).toEqual([`refs/heads/${alpha.task_branch}`]);

    // add-repo of a second repo fails the same way and leaves the first repo alone.
    const alphaTip = git(['--git-dir', alpha.cache, 'rev-parse', `refs/heads/${alpha.task_branch}`]).stdout.trim();
    await failCheckouts();
    await expect(addReposToTask(root, taskRoot, ['beta'], {}, startOptions)).rejects.toMatchObject({ code: 'GIT_CACHE_ERROR' });
    const beta = (await readManifest(taskRoot)).repos.beta;
    expect(beta).toBeDefined();
    expect(taskBranches(beta.cache, 'starting')).toEqual([]);
    expect(git(['--git-dir', alpha.cache, 'rev-parse', `refs/heads/${alpha.task_branch}`]).stdout.trim()).toBe(alphaTip);
    allowCheckouts();
    expect(await endTask(root, taskRoot, false)).toMatchObject({ hasBlock: false, plan: { alpha: cleanCheckout, beta: neverCreated } });

    const added = await addReposToTask(root, taskRoot, ['beta'], {}, startOptions);
    expect(added).toMatchObject({ doctor: { ok: true } });
    expect(taskBranches(beta.cache, 'starting')).toEqual([`refs/heads/${beta.task_branch}`]);
  }, 90_000);
});
