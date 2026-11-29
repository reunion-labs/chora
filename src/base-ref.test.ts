import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchBaseRef } from './base-ref.js';
import { ensureMirror, fetchRegisteredCache, mirrorPath } from './cache.js';

const MIRROR_REMOTE = 'chora-source';
import { CliError } from './errors.js';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { setPoolRepo } from './pool-config.js';
import { fillPool } from './pool-fill.js';
import { addRepo, readRegistry, requireRepo } from './registry.js';
import * as shell from './shell.js';
import { addReposToTask, doctorTask, startTask } from './task.js';
import type { ResolvedRepoSource } from './types.js';

// Calls made by the helpers below must not go through the spy of the one test
// that replaces shell.git for the code under test.
const git = shell.git;

const DEST_REF = 'refs/chora/base/task/frozen-commit';

// What Git reports when a protocol v0 server refuses a commit that is not the
// tip of a ref: the client gives up before asking when the server does not offer
// to serve tips, and the server itself refuses when it does offer that.
const UNADVERTISED = /Server does not allow request for unadvertised object/;
const NOT_OUR_REF = /not our ref/;

let base = '';
let root = '';
let counter = 0;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-base-ref-'));
  root = path.join(base, 'root');
  // No user or system Git config. `protocol.version = 0` is what makes the
  // origins below really refuse: the `uploadpack.*` policy is enforced by
  // protocol v0 (and v1) only, a protocol v2 server hands out any object it has.
  await fs.writeFile(
    path.join(base, 'user.gitconfig'),
    '[user]\n\tname = Fixture\n\temail = fixture@example.local\n[init]\n\tdefaultBranch = main\n[protocol]\n\tversion = 0\n'
  );
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(base, 'user.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
});

afterEach(async () => {
  delete process.env.GIT_TRACE;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

type Policy = 'refuse' | 'tips' | 'any';

interface Hosting {
  origin: string;
  work: string;
}

// A bare repository standing in for the hosting service and a clone to author
// history in. `refuse` is the production service: a commit can be fetched by SHA
// only while it is a branch head. `tips` advertises that tips may be requested
// and still refuses every other commit; `any` serves whatever is asked for.
async function createHosting(name: string, policy: Policy = 'refuse', defaultBranch = 'main'): Promise<Hosting> {
  const origin = path.join(base, `${name}.git`);
  const work = path.join(base, `${name}-work`);
  git(['init', '-q', '--bare', '-b', defaultBranch, origin]);
  // Git reads allowAnySHA1InWant as a superset of the other two switches, so
  // whichever of them comes later in the file wins: `false` has to come first
  // and `true` last, or it would switch the tip policy off again.
  const settings: Array<[string, boolean]> =
    policy === 'any'
      ? [['allowTipSHA1InWant', false], ['allowReachableSHA1InWant', false], ['allowAnySHA1InWant', true]]
      : [['allowAnySHA1InWant', false], ['allowReachableSHA1InWant', false], ['allowTipSHA1InWant', policy === 'tips']];
  for (const [key, value] of settings) {
    git(['--git-dir', origin, 'config', `uploadpack.${key}`, String(value)]);
  }
  git(['clone', '-q', origin, work]);
  await commit(work, 'initial');
  git(['push', '-q', 'origin', `HEAD:refs/heads/${defaultBranch}`], work);
  return { origin, work };
}

async function commit(work: string, message: string): Promise<string> {
  await fs.writeFile(path.join(work, 'notes.txt'), `${message}\n`);
  git(['add', '-A'], work);
  git(['commit', '-q', '-m', message], work);
  return git(['rev-parse', 'HEAD'], work).stdout.trim();
}

// A commit on `develop`, so every earlier commit there stops being a branch head.
async function publish(hosting: Hosting, message: string): Promise<string> {
  const sha = await commit(hosting.work, message);
  git(['push', '-q', 'origin', 'HEAD:refs/heads/develop'], hosting.work);
  return sha;
}

async function mirrorOf(hosting: Hosting, repo = 'repo-a'): Promise<string> {
  const source: ResolvedRepoSource = {
    canonical: hosting.origin,
    value: hosting.origin,
    type: 'git_url',
    preference: 'git-url-first',
    git_url: hosting.origin,
    local_path: null
  };
  return (await ensureMirror(root, repo, source, 0)).mirror;
}

function refNames(gitDir: string, prefix: string): string[] {
  return git(['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', prefix]).stdout.split('\n').filter(Boolean);
}

function refSnapshot(gitDir: string): string {
  return git(['--git-dir', gitDir, 'for-each-ref', '--format=%(refname) %(objectname)']).stdout;
}

function refTarget(gitDir: string, ref: string): string | null {
  const result = git(['--git-dir', gitDir, 'rev-parse', '--verify', '--quiet', ref], undefined, true);
  return result.status === 0 ? result.stdout.trim() : null;
}

function hasObject(gitDir: string, id: string): boolean {
  return git(['--git-dir', gitDir, 'cat-file', '-e', id], undefined, true).status === 0;
}

// The fixture is only worth anything while the origin really refuses: this asks
// it for `sha` the way the code under test does, into a repository of its own.
function expectOriginRefuses(origin: string, sha: string, serverMessage: RegExp): void {
  counter += 1;
  const probe = path.join(base, `probe-${counter}.git`);
  git(['init', '-q', '--bare', probe]);
  const attempt = git(['--git-dir', probe, 'fetch', origin, `+${sha}:refs/probe/commit`], undefined, true);
  expect(attempt.status).not.toBe(0);
  expect(attempt.stderr).toMatch(serverMessage);
  expect(refNames(probe, 'refs/probe')).toEqual([]);
}

// Runs every Git process of `action` with tracing on and returns the commands
// Git was asked to run, e.g. `git fetch <origin> +<sha>:<ref>`.
function traceGit<T>(action: () => T): { commands: string[]; fetches: string[]; outcome: { value: T } | { error: unknown } } {
  counter += 1;
  const file = path.join(base, `git-trace-${counter}.log`);
  process.env.GIT_TRACE = file;
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: action() };
  } catch (error) {
    outcome = { error };
  } finally {
    delete process.env.GIT_TRACE;
  }
  const commands = readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => /trace: built-in: (git .*)$/.exec(line)?.[1])
    .filter((command): command is string => Boolean(command));
  return { commands, fetches: commands.filter((command) => command.startsWith('git fetch ')), outcome };
}

function resolved<T>(traced: ReturnType<typeof traceGit<T>>): T {
  if ('error' in traced.outcome) {
    throw traced.outcome.error;
  }
  return traced.outcome.value;
}

function failure(traced: ReturnType<typeof traceGit<unknown>>): CliError {
  if (!('error' in traced.outcome)) {
    throw new Error('Expected the call to throw.');
  }
  expect(traced.outcome.error).toBeInstanceOf(CliError);
  return traced.outcome.error as CliError;
}

// What a fetched base that is not a commit is reported as. The message names the
// temporary ref the base was fetched into.
function expectNotACommit(error: CliError): void {
  expect(error).toMatchObject({
    code: 'GIT_CACHE_ERROR',
    exitCode: 4,
    message: `Base ref did not resolve to a commit: ${DEST_REF}`,
    hint: 'Pass a branch name or a commit SHA as the base ref.',
    details: { ref: DEST_REF }
  });
}

describe('fetchBaseRef with a full commit SHA', () => {
  // Git answers a fetch of an object the repository has completely without asking
  // the server, so the code before this change also got through here, but only
  // after it had contacted the origin. What is asserted is that no fetch runs.
  it('uses a commit that is already in the mirror without fetching, although the origin refuses it', async () => {
    const hosting = await createHosting('repo-a');
    const frozen = await publish(hosting, 'frozen');
    await publish(hosting, 'tip');
    const mirror = await mirrorOf(hosting);
    expect(hasObject(mirror, frozen)).toBe(true);
    expectOriginRefuses(hosting.origin, frozen, UNADVERTISED);
    const before = refSnapshot(mirror);

    const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, frozen, DEST_REF));

    expect(resolved(traced)).toEqual({ sha: frozen, baseRef: frozen });
    expect(traced.commands.length).toBeGreaterThan(0);
    expect(traced.fetches).toEqual([]);
    expect(refSnapshot(mirror)).toBe(before);
  });

  it('does not need the origin at all for a commit the mirror has', async () => {
    const hosting = await createHosting('repo-a');
    const frozen = await publish(hosting, 'frozen');
    await publish(hosting, 'tip');
    const mirror = await mirrorOf(hosting);

    const unreachable = path.join(base, 'does-not-exist.git');
    expect(fetchBaseRef(mirror, unreachable, frozen, DEST_REF)).toEqual({ sha: frozen, baseRef: frozen });
  });

  it('accepts the SHA in upper case and returns the canonical lower-case id', async () => {
    const hosting = await createHosting('repo-a');
    const frozen = await publish(hosting, 'frozen');
    await publish(hosting, 'tip');
    const mirror = await mirrorOf(hosting);

    const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, frozen.toUpperCase(), DEST_REF));

    expect(resolved(traced).sha).toBe(frozen);
    expect(traced.fetches).toEqual([]);
  });

  it('refreshes the remote branches, without pruning, when the mirror lacks a commit the origin will not serve by SHA', async () => {
    const hosting = await createHosting('repo-a');
    const mirror = await mirrorOf(hosting);
    const initial = refTarget(mirror, 'refs/heads/main') as string;
    // Branch history the mirror has not seen yet: its last refresh predates both commits.
    const frozen = await publish(hosting, 'frozen');
    const tip = await publish(hosting, 'tip');
    expect(hasObject(mirror, frozen)).toBe(false);
    expectOriginRefuses(hosting.origin, frozen, UNADVERTISED);
    // A remote-tracking ref whose branch no longer exists upstream: a pruning refresh would drop it.
    git(['--git-dir', mirror, 'update-ref', `refs/remotes/${MIRROR_REMOTE}/retired`, initial]);

    const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, frozen, DEST_REF));

    expect(resolved(traced)).toEqual({ sha: frozen, baseRef: frozen });
    expect(traced.fetches).toHaveLength(2);
    expect(traced.fetches[0]).toContain(`+${frozen}:${DEST_REF}`);
    expect(traced.fetches[1]).toContain(`+refs/heads/*:refs/remotes/${MIRROR_REMOTE}/*`);
    expect(traced.fetches[1]).not.toContain('--prune');
    expect(refTarget(mirror, `refs/remotes/${MIRROR_REMOTE}/develop`)).toBe(tip);
    expect(refTarget(mirror, `refs/remotes/${MIRROR_REMOTE}/retired`)).toBe(initial);
    expect(refNames(mirror, 'refs/chora')).toEqual([]);

    // The refresh keeps the commit: asking again needs no network at all.
    const again = traceGit(() => fetchBaseRef(mirror, hosting.origin, frozen, DEST_REF));
    expect(resolved(again)).toEqual({ sha: frozen, baseRef: frozen });
    expect(again.fetches).toEqual([]);
  });

  it.each([
    ['refuse', UNADVERTISED],
    ['tips', NOT_OUR_REF]
  ] as const)('fails with the original Git error and a hint when no branch has the commit (%s)', async (policy, serverMessage) => {
    const hosting = await createHosting('repo-a', policy);
    const mirror = await mirrorOf(hosting);
    // Authored and never pushed: neither the mirror nor any branch of the origin has it.
    const orphan = await commit(hosting.work, 'orphan');
    expectOriginRefuses(hosting.origin, orphan, serverMessage);
    const heads = refNames(mirror, 'refs/heads');

    const error = failure(traceGit(() => fetchBaseRef(mirror, hosting.origin, orphan, DEST_REF)));

    const args = ['--git-dir', mirror, 'fetch', hosting.origin, `+${orphan}:${DEST_REF}`];
    expect(error).toMatchObject({
      code: 'GIT_CACHE_ERROR',
      exitCode: 4,
      message: `git ${args.join(' ')} failed`,
      details: { command: 'git', args, status: expect.any(Number), timedOut: false }
    });
    expect(error.details?.status).not.toBe(0);
    expect(error.details).not.toHaveProperty('outputLimitExceeded');
    expect(error.hint).toContain('Commit is not in the mirror after refreshing branches.');
    expect(error.hint).toContain('The server may not allow fetching a commit by SHA when it is not a branch head.');
    expect(error.hint).toMatch(serverMessage);
    expect(String(error.details?.stderr)).toMatch(serverMessage);
    expect(refNames(mirror, 'refs/chora')).toEqual([]);
    expect(refNames(mirror, 'refs/heads')).toEqual(heads);
  });

  it('fails the same way for an id no repository has and for an origin that cannot be reached', async () => {
    const hosting = await createHosting('repo-a');
    const mirror = await mirrorOf(hosting);
    const unknown = '0123456789abcdef0123456789abcdef01234567';

    const refused = failure(traceGit(() => fetchBaseRef(mirror, hosting.origin, unknown, DEST_REF)));
    expect(refused.code).toBe('GIT_CACHE_ERROR');
    expect(refused.hint).toContain('Commit is not in the mirror after refreshing branches.');

    const unreachable = path.join(base, 'does-not-exist.git');
    const down = failure(traceGit(() => fetchBaseRef(mirror, unreachable, unknown, DEST_REF)));
    expect(down).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { args: ['--git-dir', mirror, 'fetch', unreachable, `+${unknown}:${DEST_REF}`] } });
    expect(down.hint).toContain('Commit is not in the mirror after refreshing branches.');
    expect(down.hint).toMatch(/does not appear to be a git repository|Could not read from remote repository/);
  });

  it('keeps stdout and the output-limit flag of the original fetch in the error', async () => {
    const hosting = await createHosting('repo-a');
    const mirror = await mirrorOf(hosting);
    const unknown = '0123456789abcdef0123456789abcdef01234567';
    vi.spyOn(shell, 'git').mockImplementation((args, cwd, allowFailure) =>
      args.includes(`+${unknown}:${DEST_REF}`)
        ? { status: 128, stdout: 'server said no', stderr: '', outputLimitExceeded: true }
        : git(args, cwd, allowFailure)
    );

    const error = failure(traceGit(() => fetchBaseRef(mirror, hosting.origin, unknown, DEST_REF)));

    expect(error.hint).toContain('server said no');
    expect(error.details).toMatchObject({ status: 128, stdout: 'server said no', stderr: '', timedOut: false, outputLimitExceeded: true });
  });

  // The id of an object that is in the mirror without being a commit.
  async function nonCommitInMirror(kind: 'tree' | 'blob'): Promise<{ hosting: Hosting; mirror: string; id: string }> {
    const hosting = await createHosting('repo-a');
    await publish(hosting, 'frozen');
    const mirror = await mirrorOf(hosting);
    const spec = kind === 'tree' ? 'refs/heads/develop^{tree}' : 'refs/heads/develop:notes.txt';
    const id = git(['--git-dir', mirror, 'rev-parse', spec]).stdout.trim();
    expect(git(['--git-dir', mirror, 'cat-file', '-t', id]).stdout.trim()).toBe(kind);
    return { hosting, mirror, id };
  }

  it.each(['tree', 'blob'] as const)('does not take the local shortcut for the id of a %s that is in the mirror', async (kind) => {
    const { hosting, mirror, id } = await nonCommitInMirror(kind);
    // With the origin out of reach nothing else can answer for the id: it has to be refused.
    const unreachable = path.join(base, 'does-not-exist.git');

    const error = failure(traceGit(() => fetchBaseRef(mirror, unreachable, id, DEST_REF)));

    expect(error.code).toBe('GIT_CACHE_ERROR');
    expect(error.hint).toContain('Commit is not in the mirror after refreshing branches.');
    // And with the origin reachable the shortcut is still not taken: Git is asked.
    const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, id, DEST_REF));
    expect(traced.fetches.some((fetch) => fetch.includes(`+${id}:${DEST_REF}`))).toBe(true);
  });

  // A base is a commit. The id of a tree or blob that is in the mirror gets past the
  // local lookup's refusal in a different way: Git answers the fetch of an object it
  // already has completely itself, creates the temporary ref at the tree or blob,
  // and only the check after the fetch can still say no.
  it.each(['tree', 'blob'] as const)('rejects the id of a %s that is in the mirror even when the origin is reachable', async (kind) => {
    const { hosting, mirror, id } = await nonCommitInMirror(kind);
    expectOriginRefuses(hosting.origin, id, UNADVERTISED);

    const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, id, DEST_REF));

    expectNotACommit(failure(traced));
    expect(traced.fetches).toHaveLength(1);
    expect(refNames(mirror, 'refs/chora')).toEqual([]);
  });

  it.each(['tree', 'blob'] as const)('rejects the id of a %s that the origin serves, and clears the temporary ref', async (kind) => {
    const hosting = await createHosting('repo-a', 'any');
    const mirror = await mirrorOf(hosting);
    await publish(hosting, 'frozen');
    const id = git(['rev-parse', kind === 'tree' ? 'HEAD^{tree}' : 'HEAD:notes.txt'], hosting.work).stdout.trim();
    expect(hasObject(mirror, id)).toBe(false);

    const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, id, DEST_REF));

    expectNotACommit(failure(traced));
    expect(hasObject(mirror, id)).toBe(true);
    expect(refNames(mirror, 'refs/chora')).toEqual([]);
  });

  it('resolves an annotated tag, by name or by object id, to the commit it tags', async () => {
    const hosting = await createHosting('repo-a');
    const mirror = await mirrorOf(hosting);
    const tagged = await publish(hosting, 'tagged');
    git(['tag', '-a', 'v1.0', '-m', 'release', tagged], hosting.work);
    git(['push', '-q', 'origin', 'refs/tags/v1.0'], hosting.work);
    const tagObject = git(['rev-parse', 'refs/tags/v1.0'], hosting.work).stdout.trim();
    expect(tagObject).not.toBe(tagged);

    expect(fetchBaseRef(mirror, hosting.origin, 'v1.0', DEST_REF)).toEqual({ sha: tagged, baseRef: 'v1.0' });
    expect(refNames(mirror, 'refs/chora')).toEqual([]);
    // The tag object came along with the tag, so its id is now a local lookup.
    expect(hasObject(mirror, tagObject)).toBe(true);
    expect(fetchBaseRef(mirror, hosting.origin, tagObject, DEST_REF)).toEqual({ sha: tagged, baseRef: tagObject });
  });

  it('removes the temporary ref after fetching a commit the origin does serve', async () => {
    const hosting = await createHosting('repo-a', 'any');
    const mirror = await mirrorOf(hosting);
    const frozen = await publish(hosting, 'frozen');
    await publish(hosting, 'tip');
    expect(hasObject(mirror, frozen)).toBe(false);

    const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, frozen, DEST_REF));

    expect(resolved(traced)).toEqual({ sha: frozen, baseRef: frozen });
    expect(traced.fetches).toHaveLength(1);
    expect(traced.fetches[0]).toContain(`+${frozen}:${DEST_REF}`);
    expect(hasObject(mirror, frozen)).toBe(true);
    expect(refNames(mirror, 'refs/chora')).toEqual([]);
    // Nothing else moved: the branch refresh is for fetches that failed.
    expect(refTarget(mirror, `refs/remotes/${MIRROR_REMOTE}/develop`)).toBeNull();
  });

  it('still fetches a branch head by SHA when the mirror lacks it, and removes the temporary ref', async () => {
    const hosting = await createHosting('repo-a');
    const mirror = await mirrorOf(hosting);
    await publish(hosting, 'frozen');
    const tip = await publish(hosting, 'tip');
    expect(hasObject(mirror, tip)).toBe(false);

    const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, tip, DEST_REF));

    expect(resolved(traced)).toEqual({ sha: tip, baseRef: tip });
    expect(traced.fetches).toHaveLength(1);
    expect(hasObject(mirror, tip)).toBe(true);
    expect(refNames(mirror, 'refs/chora')).toEqual([]);
  });

  it('clears a leftover temporary ref when the commit is fetched', async () => {
    const hosting = await createHosting('repo-a', 'any');
    const mirror = await mirrorOf(hosting);
    const stale = refTarget(mirror, 'refs/heads/main') as string;
    git(['--git-dir', mirror, 'update-ref', DEST_REF, stale]);
    const frozen = await publish(hosting, 'frozen');

    expect(fetchBaseRef(mirror, hosting.origin, frozen, DEST_REF)).toEqual({ sha: frozen, baseRef: frozen });
    expect(refNames(mirror, 'refs/chora')).toEqual([]);
  });
});

describe('fetchBaseRef with a branch name', () => {
  it('fetches the branch tip, resolves it and removes the temporary ref', async () => {
    const hosting = await createHosting('repo-a');
    const mirror = await mirrorOf(hosting);
    await publish(hosting, 'frozen');
    const tip = await publish(hosting, 'tip');

    const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, 'develop', DEST_REF));

    expect(resolved(traced)).toEqual({ sha: tip, baseRef: 'develop' });
    expect(traced.fetches).toHaveLength(1);
    expect(traced.fetches[0]).toContain(`+develop:${DEST_REF}`);
    expect(refNames(mirror, 'refs/chora')).toEqual([]);
    expect(refTarget(mirror, `refs/remotes/${MIRROR_REMOTE}/develop`)).toBeNull();
  });

  it.each([
    ['main', 'master'],
    ['master', 'main']
  ])('falls back from %s to %s when only the other exists', async (requested, existing) => {
    const hosting = await createHosting('repo-a', 'refuse', existing);
    const mirror = await mirrorOf(hosting);
    const tip = refTarget(hosting.origin, `refs/heads/${existing}`);

    const result = fetchBaseRef(mirror, hosting.origin, requested, DEST_REF);

    expect(result).toEqual({ sha: tip, baseRef: existing });
    expect(refNames(mirror, 'refs/chora')).toEqual([]);
  });

  it('keeps the requested default branch when it exists', async () => {
    const hosting = await createHosting('repo-a');
    const mirror = await mirrorOf(hosting);
    git(['push', '-q', 'origin', 'HEAD:refs/heads/master'], hosting.work);

    expect(fetchBaseRef(mirror, hosting.origin, 'main', DEST_REF).baseRef).toBe('main');
  });

  it('fails with Git\'s own error, and no commit hint, for a branch that does not exist', async () => {
    const hosting = await createHosting('repo-a');
    const mirror = await mirrorOf(hosting);

    for (const missing of ['no-such-branch', 'release/9.9']) {
      const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, missing, DEST_REF));
      const error = failure(traced);
      expect(error.code).toBe('GIT_CACHE_ERROR');
      expect(error.message).toContain(`fetch ${hosting.origin} +${missing}:${DEST_REF} failed`);
      expect(error.hint).toMatch(/couldn't find remote ref/);
      expect(error.hint).not.toContain('Commit is not in the mirror');
      expect(traced.fetches.every((fetch) => !fetch.includes('refs/remotes'))).toBe(true);
    }
    expect(refNames(mirror, 'refs/chora')).toEqual([]);
  });

  it('gives main and master no fallback when neither exists', async () => {
    const hosting = await createHosting('repo-a', 'refuse', 'trunk');
    const mirror = await mirrorOf(hosting);

    const error = failure(traceGit(() => fetchBaseRef(mirror, hosting.origin, 'main', DEST_REF)));

    expect(error.message).toContain(`fetch ${hosting.origin} +main:${DEST_REF} failed`);
    expect(error.hint).toMatch(/couldn't find remote ref main/);
  });

  it.each([
    ['39 hex digits', (sha: string) => sha.slice(0, 39)],
    ['41 hex digits', (sha: string) => `${sha}a`],
    ['an abbreviated SHA', (sha: string) => sha.slice(0, 12)],
    ['40 characters that are not all hex', (sha: string) => `${sha.slice(0, 39)}g`]
  ])('treats %s as a ref name: one fetch, no branch refresh and no commit hint', async (_label, derive) => {
    const hosting = await createHosting('repo-a');
    const mirror = await mirrorOf(hosting);
    const frozen = await publish(hosting, 'frozen');
    await publish(hosting, 'tip');
    const name = derive(frozen);

    const traced = traceGit(() => fetchBaseRef(mirror, hosting.origin, name, DEST_REF));

    const error = failure(traced);
    expect(error.message).toContain(`+${name}:${DEST_REF}`);
    expect(error.hint).not.toContain('Commit is not in the mirror');
    expect(traced.fetches.filter((fetch) => fetch.includes(`+${name}:${DEST_REF}`))).not.toHaveLength(0);
    expect(traced.fetches.some((fetch) => fetch.includes('refs/heads/*'))).toBe(false);
    expect(refTarget(mirror, `refs/remotes/${MIRROR_REMOTE}/develop`)).toBeNull();
  });
});

describe('start, add-repo and pool fill at a frozen commit', () => {
  const options = { deps: 'off' as const, refreshLocal: false };

  beforeEach(async () => {
    await initRoot(root);
  });

  async function register(hosting: Hosting, name: string): Promise<void> {
    await addRepo(root, name, { gitUrl: hosting.origin, baseRef: 'develop' });
  }

  async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = 0;
    await runCliEntrypoint(['node', 'chora', ...args], {
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
      stdin: Readable.from(['']),
      setExitCode: (value) => {
        exitCode = value;
      }
    });
    return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
  }

  it('starts a task at a commit that is in the mirror but is no branch head', async () => {
    const hosting = await createHosting('repo-a');
    const frozen = await publish(hosting, 'frozen');
    await publish(hosting, 'tip');
    await register(hosting, 'repo-a');
    expectOriginRefuses(hosting.origin, frozen, UNADVERTISED);

    const started = await startTask(root, 'frozen-start', ['repo-a'], { baseRefs: { 'repo-a': frozen } }, options);

    const taskRoot = started.taskRoot as string;
    const repo = (await readManifest(taskRoot)).repos['repo-a'];
    expect(repo).toMatchObject({ base_ref: frozen, base_ref_resolved_sha: frozen });
    const worktree = path.join(taskRoot, repo.path);
    expect(git(['rev-parse', 'HEAD'], worktree).stdout.trim()).toBe(frozen);
    expect(git(['branch', '--show-current'], worktree).stdout.trim()).toBe(repo.task_branch);
    expect(started).toMatchObject({ doctor: { ok: true } });
    expect(refNames(mirrorPath(root, 'repo-a'), 'refs/chora')).toEqual([]);

    // A resume that has to recreate the checkout resolves the same commit again.
    await fs.rm(worktree, { recursive: true, force: true });
    const resumed = await startTask(root, 'frozen-start', ['repo-a'], { baseRefs: { 'repo-a': frozen } }, options);
    expect(resumed).toMatchObject({ taskRoot, resumed: true, doctor: { ok: true } });
    expect(git(['rev-parse', 'HEAD'], worktree).stdout.trim()).toBe(frozen);
  }, 60_000);

  it('starts a task at a commit pushed after the mirror was last refreshed', async () => {
    const hosting = await createHosting('repo-a');
    await publish(hosting, 'before');
    await register(hosting, 'repo-a');
    // Creates the mirror; the next start finds it fresh and does not refresh it.
    await startTask(root, 'warm-up', ['repo-a'], {}, options);
    const frozen = await publish(hosting, 'frozen');
    const tip = await publish(hosting, 'tip');
    const mirror = mirrorPath(root, 'repo-a');
    expect(hasObject(mirror, frozen)).toBe(false);
    expectOriginRefuses(hosting.origin, frozen, UNADVERTISED);

    const started = await startTask(root, 'frozen-refresh', ['repo-a'], { baseRefs: { 'repo-a': frozen } }, options);

    const repo = (await readManifest(started.taskRoot as string)).repos['repo-a'];
    expect(repo).toMatchObject({ base_ref: frozen, base_ref_resolved_sha: frozen });
    expect(refTarget(mirror, `refs/remotes/${MIRROR_REMOTE}/develop`)).toBe(tip);
    expect(started).toMatchObject({ doctor: { ok: true } });
  }, 60_000);

  it('adds a repository at a commit pushed after that repository\'s mirror was last refreshed', async () => {
    const first = await createHosting('repo-a');
    await publish(first, 'seed');
    const second = await createHosting('repo-b');
    await register(first, 'repo-a');
    await register(second, 'repo-b');
    const started = await startTask(root, 'frozen-add', ['repo-a'], {}, options);
    const taskRoot = started.taskRoot as string;
    // The mirror of repo-b predates the history below, and add-repo finds it fresh.
    await fetchRegisteredCache(root, 'repo-b', requireRepo(await readRegistry(root), 'repo-b'));
    const frozen = await publish(second, 'frozen');
    const tip = await publish(second, 'tip');
    const mirror = mirrorPath(root, 'repo-b');
    expect(hasObject(mirror, frozen)).toBe(false);
    expectOriginRefuses(second.origin, frozen, UNADVERTISED);

    const added = await addReposToTask(root, taskRoot, ['repo-b'], { baseRefs: { 'repo-b': frozen } }, options);

    expect(added).toMatchObject({ addedRepos: ['repo-b'], doctor: { ok: true } });
    const repo = (await readManifest(taskRoot)).repos['repo-b'];
    expect(repo).toMatchObject({ base_ref: frozen, base_ref_resolved_sha: frozen });
    expect(git(['rev-parse', 'HEAD'], path.join(taskRoot, repo.path)).stdout.trim()).toBe(frozen);
    expect(refTarget(mirror, `refs/remotes/${MIRROR_REMOTE}/develop`)).toBe(tip);
    expect((await doctorTask(taskRoot)).ok).toBe(true);
  }, 60_000);

  it('reports GIT_CACHE_ERROR with the original Git failure and a hint when no branch has the commit', async () => {
    const hosting = await createHosting('repo-a');
    const orphan = await commit(hosting.work, 'orphan');
    await register(hosting, 'repo-a');

    const failed = await runCli([
      '--root',
      root,
      '--json',
      'start',
      'frozen-missing',
      '--repo',
      'repo-a',
      '--base-ref',
      `repo-a=${orphan}`,
      '--deps',
      'off',
      '--no-refresh-local'
    ]);

    expect(failed.exitCode).toBe(4);
    expect(failed.stdout).toBe('');
    const envelope = JSON.parse(failed.stderr);
    expect(envelope).toMatchObject({ ok: false, command: 'start', error: { code: 'GIT_CACHE_ERROR' } });
    expect(envelope.error.message).toContain(`fetch ${hosting.origin} +${orphan}:refs/chora/base/`);
    expect(envelope.error.hint).toContain('Commit is not in the mirror after refreshing branches.');
    expect(envelope.error.hint).toMatch(UNADVERTISED);
    expect(refNames(mirrorPath(root, 'repo-a'), 'refs/chora')).toEqual([]);
  }, 60_000);

  it('lets a pool follow a commit pushed after the mirror was last refreshed', async () => {
    const hosting = await createHosting('repo-a');
    await register(hosting, 'repo-a');
    await fetchRegisteredCache(root, 'repo-a', requireRepo(await readRegistry(root), 'repo-a'));
    const pinned = await publish(hosting, 'pinned');
    const tip = await publish(hosting, 'tip');
    const mirror = mirrorPath(root, 'repo-a');
    expect(hasObject(mirror, pinned)).toBe(false);
    expectOriginRefuses(hosting.origin, pinned, UNADVERTISED);
    await setPoolRepo(root, 'repo-a', { depth: '1', maxSize: '1g', baseRef: pinned });

    const filled = (await fillPool(root, ['repo-a'], { settleMs: 0 })).repos[0];

    expect(filled).toMatchObject({ repo: 'repo-a', status: 'ok', error: null });
    expect(filled.followed).toMatchObject({ baseRef: pinned, sha: pinned });
    expect(filled.built).toHaveLength(1);
    expect(refTarget(mirror, `refs/remotes/${MIRROR_REMOTE}/develop`)).toBe(tip);
  }, 60_000);
});
