import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChildTask } from './child.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { mirrorPath } from './cache.js';
import { addRepo, scanRepos } from './registry.js';
import { git } from './shell.js';
import { doctorTask, startTask } from './task.js';
import type { Manifest } from './types.js';

// Git rewrites remote URLs through url.<base>.insteadOf before it uses them, and
// `git remote get-url` reports the rewritten URL. A user rule such as
// url."git@code.example:".insteadOf=https://code.example/ therefore made a
// worktree whose origin is exactly the recorded https source read back as SSH.
//
// Every rule and include below is written to this test's own Git global config
// file. The user's ~/.gitconfig, the system config, the chora config home
// and the default agent root are never read or written.

const HOSTED = 'https://code.example/org/';
const startOptions = { deps: 'off', refreshLocal: false } as const;

let base = '';
let root = '';
let sources = '';
let gitconfig = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-origin-insteadof-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  gitconfig = path.join(base, 'user.gitconfig');
  await fs.writeFile(gitconfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig);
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

function globalConfig(key: string, value: string): void {
  git(['config', '--file', gitconfig, key, value]);
}

// Under this rule every https://code.example/org/<name> URL is fetched from the
// local fixture repository <sources>/<name>, and reported as that path.
function hostedRule(): void {
  globalConfig(`url.${sources}/.insteadOf`, HOSTED);
}

// Git reports this origin for task worktrees only: a global include that applies
// on task branches, while the mirrors (whose HEAD is main) are left alone.
function originOnTaskBranches(url: string, pattern = 'task/**'): void {
  const include = path.join(base, `origin-${pattern.replace(/[^a-z0-9]+/gi, '-')}.gitconfig`);
  git(['config', '--file', include, 'remote.origin.url', url]);
  globalConfig(`includeIf.onbranch:${pattern}.path`, include);
}

async function sourceRepo(name: string, options: { origin?: string; bare?: boolean } = {}): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-q', '-b', 'main'], repo);
  git(['add', '-A'], repo);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], repo);
  if (options.origin) {
    git(['remote', 'add', 'origin', options.origin], repo);
  }
  return repo;
}

function checkoutPath(taskRoot: string, repo: string): string {
  return path.join(taskRoot, 'repos', repo);
}

function originCheck(doctor: Record<string, unknown>, repo: string): Record<string, unknown> | undefined {
  return (doctor.checks as Array<Record<string, unknown>>).find((check) => check.repo === repo && check.check === 'origin');
}

async function entries(dir: string): Promise<string[]> {
  return fs.readdir(dir).catch(() => []);
}

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (error: unknown) => error
  );
}

describe('worktree tasks whose recorded origin a url.<base>.insteadOf rule rewrites', () => {
  it('start, a start on the reused mirror, resume and doctor accept the rewritten https origin', async () => {
    const beta = await sourceRepo('beta', { origin: `${HOSTED}beta` });
    const gamma = await sourceRepo('gamma');
    await scanRepos(root, sources, true);
    // gamma has only a git_url: its mirror is cloned from, and fetched through, the rewritten URL.
    await addRepo(root, 'hosted-gamma', { gitUrl: `${HOSTED}gamma`, baseRef: 'main' });
    hostedRule();

    const first = await startTask(root, 'first', ['beta', 'hosted-gamma'], {}, startOptions);
    expect(first).toMatchObject({ resumed: false, doctor: { ok: true } });
    const firstRoot = first.taskRoot as string;
    const manifest = await readManifest(firstRoot);
    const betaCheckout = path.join(firstRoot, manifest.repos.beta.path);
    const gammaCheckout = path.join(firstRoot, manifest.repos['hosted-gamma'].path);
    expect(git(['config', '--worktree', '--get', 'remote.origin.url'], betaCheckout).stdout.trim()).toBe(`${HOSTED}beta`);
    expect(git(['remote', 'get-url', 'origin'], betaCheckout).stdout.trim()).toBe(beta);
    expect(git(['remote', 'get-url', 'origin'], gammaCheckout).stdout.trim()).toBe(gamma);
    expect(git(['-C', mirrorPath(root, 'hosted-gamma'), 'config', '--get', 'remote.chora-source.url']).stdout.trim()).toBe(`${HOSTED}gamma`);

    const doctor = await doctorTask(firstRoot);
    expect(doctor).toMatchObject({ ok: true });
    expect(originCheck(doctor, 'beta')).toMatchObject({ ok: true, state: 'pass', expected: `${HOSTED}beta`, actual: beta });
    expect(originCheck(doctor, 'hosted-gamma')).toMatchObject({ ok: true, state: 'pass', expected: `${HOSTED}gamma`, actual: gamma });

    // The existing mirror's source is compared under the same rule, so it is reused rather than refused.
    const second = await startTask(root, 'second', ['hosted-gamma'], {}, startOptions);
    expect(second).toMatchObject({ resumed: false, doctor: { ok: true } });

    await fs.writeFile(path.join(betaCheckout, 'work-in-progress.txt'), 'keep me\n');
    const head = git(['rev-parse', 'HEAD'], betaCheckout).stdout.trim();
    const resumed = await startTask(root, 'first', ['beta', 'hosted-gamma'], {}, startOptions);
    // Only the uncommitted file is reported, as drift.
    expect(resumed).toMatchObject({ resumed: true, taskRoot: firstRoot, doctor: { summary: { drift: 1, repairable: 0, error: 0 } } });
    expect(originCheck(resumed.doctor as Record<string, unknown>, 'beta')).toMatchObject({ ok: true, state: 'pass' });
    expect(await entries(path.join(firstRoot, 'quarantine'))).toEqual([]);
    expect(await fs.readFile(path.join(betaCheckout, 'work-in-progress.txt'), 'utf8')).toBe('keep me\n');
    expect(git(['rev-parse', 'HEAD'], betaCheckout).stdout.trim()).toBe(head);
  }, 60_000);

  it.each([
    ['another host, which no rule rewrites', 'https://other.example/org/beta', () => 'https://other.example/org/beta'],
    ['another repository on the rewritten host', `${HOSTED}other`, () => path.join(sources, 'other')]
  ])('still refuses with CONFIG_ERROR an origin that reads back as %s', async (_label, configured, reported) => {
    await sourceRepo('beta', { origin: `${HOSTED}beta` });
    await scanRepos(root, sources, true);
    hostedRule();
    originOnTaskBranches(configured);

    const error = await caught(startTask(root, 'mismatch', ['beta'], {}, startOptions));
    expect(error).toMatchObject({
      code: 'CONFIG_ERROR',
      exitCode: 3,
      message: 'Origin mismatch after worktree checkout for beta',
      details: { expected: `${HOSTED}beta`, actual: reported(), taskRoot: expect.stringMatching(/\/task-mismatch-[0-9a-f]{8}$/) }
    });
  }, 60_000);

  it('reports an origin that really changed as repairable, and the repair converges under the rule', async () => {
    const beta = await sourceRepo('beta', { origin: `${HOSTED}beta` });
    await scanRepos(root, sources, true);
    hostedRule();
    const started = await startTask(root, 'repair', ['beta'], {}, startOptions);
    const taskRoot = started.taskRoot as string;
    const checkout = path.join(taskRoot, (await readManifest(taskRoot)).repos.beta.path);
    git(['config', '--worktree', 'remote.origin.url', `${HOSTED}other`], checkout);

    const drifted = await doctorTask(taskRoot);
    expect(drifted.ok).toBe(false);
    expect(originCheck(drifted, 'beta')).toMatchObject({
      ok: false,
      state: 'repairable',
      expected: `${HOSTED}beta`,
      actual: path.join(sources, 'other'),
      repairAction: { type: 'set-origin', repo: 'beta', value: `${HOSTED}beta` }
    });

    const repaired = await doctorTask(taskRoot, { repair: 'execute' });
    expect(repaired).toMatchObject({ ok: true, repair: { actions: [expect.objectContaining({ type: 'set-origin', status: 'applied' })] } });
    expect(originCheck(repaired, 'beta')).toMatchObject({ ok: true, state: 'pass', actual: beta });
    expect(git(['config', '--worktree', '--get', 'remote.origin.url'], checkout).stdout.trim()).toBe(`${HOSTED}beta`);
  }, 60_000);
});

describe('a parent task created before a url.<base>.insteadOf rule appeared', () => {
  it('stays healthy for doctor and resume, and child create from it succeeds', async () => {
    const alpha = await sourceRepo('alpha');
    await scanRepos(root, sources, true);
    const created = await startTask(root, 'parent', ['alpha'], {}, startOptions);
    const parentRoot = created.taskRoot as string;
    const parentId = (created.task as Manifest['task']).id;
    const parentAlpha = checkoutPath(parentRoot, 'alpha');
    const head = git(['rev-parse', 'HEAD'], parentAlpha).stdout.trim();
    const branch = git(['branch', '--show-current'], parentAlpha).stdout.trim();

    // The rule appears afterwards, e.g. a later change to the user's global Git config.
    globalConfig(`url.file://${sources}/.insteadOf`, `${sources}/`);
    expect(git(['config', '--worktree', '--get', 'remote.origin.url'], parentAlpha).stdout.trim()).toBe(alpha);
    expect(git(['remote', 'get-url', 'origin'], parentAlpha).stdout.trim()).toBe(`file://${alpha}`);

    const doctor = await doctorTask(parentRoot);
    expect(doctor).toMatchObject({ ok: true });
    expect(originCheck(doctor, 'alpha')).toMatchObject({ ok: true, state: 'pass', expected: alpha, actual: `file://${alpha}` });

    // Resume checks the mirror source and the checkout health: neither may send the checkout to quarantine.
    await fs.writeFile(path.join(parentAlpha, 'notes.txt'), 'untracked parent work\n');
    const resumed = await startTask(root, 'parent', ['alpha'], {}, startOptions);
    expect(resumed).toMatchObject({ resumed: true, taskRoot: parentRoot, doctor: { summary: { drift: 1, repairable: 0, error: 0 } } });
    expect(originCheck(resumed.doctor as Record<string, unknown>, 'alpha')).toMatchObject({ ok: true, state: 'pass' });
    expect(await entries(path.join(parentRoot, 'quarantine'))).toEqual([]);
    expect(await fs.readFile(path.join(parentAlpha, 'notes.txt'), 'utf8')).toBe('untracked parent work\n');
    expect(git(['rev-parse', 'HEAD'], parentAlpha).stdout.trim()).toBe(head);
    expect(git(['branch', '--show-current'], parentAlpha).stdout.trim()).toBe(branch);

    // child create needs a clean parent checkout.
    await fs.rm(path.join(parentAlpha, 'notes.txt'));
    const child = await createChildTask(root, parentId, 'kid', { repos: ['alpha'] });
    expect(child).toMatchObject({ mainOperation: 'succeeded', doctor: { ok: true } });
    const childAlpha = checkoutPath(child.taskRoot as string, 'alpha');
    expect(git(['rev-parse', 'HEAD'], childAlpha).stdout.trim()).toBe(head);
    expect(git(['config', '--worktree', '--get', 'remote.origin.url'], childAlpha).stdout.trim()).toBe(alpha);
    expect(git(['remote', 'get-url', 'origin'], childAlpha).stdout.trim()).toBe(`file://${alpha}`);
    expect(originCheck(await doctorTask(child.taskRoot as string), 'alpha')).toMatchObject({ ok: true, state: 'pass' });
  }, 60_000);
});
