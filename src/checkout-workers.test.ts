import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChildTask } from './child.js';
import { setCheckoutWorkers } from './config.js';
import { fetchRegisteredCache } from './cache.js';
import { hookStore } from './hooks-store.js';
import { runCli } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { materializationType } from './materialization.js';
import { setPoolRepo } from './pool-config.js';
import { fillPool } from './pool-fill.js';
import { rootPaths } from './paths.js';
import { readRegistry, requireRepo, scanRepos } from './registry.js';
import { git, run } from './shell.js';
import { addReposToTask, startTask } from './task.js';
import type { Manifest } from './types.js';
import { addPoolWorktree, addWorktreeAtCommit } from './worktree.js';

// Git below 2.32 has no parallel checkout and ignores checkout.workers, so only
// the tests that count real checkout workers depend on the Git version.
const gitVersion = /(\d+)\.(\d+)/.exec(run('git', ['--version']).stdout);
const parallelCheckoutSupported =
  gitVersion !== null && (Number(gitVersion[1]) > 2 || (Number(gitVersion[1]) === 2 && Number(gitVersion[2]) >= 32));

// How the worker count would show up in a result or a manifest (the temp paths of these tests say checkout-workers, which is not it).
const REPORTS_WORKER_COUNT = /checkout_workers|checkoutWorkers|checkout\.workers/i;

// The git the recorder below hands every call to, found before any PATH change so
// that a second recordGit() in one test cannot make the recorder exec itself.
const REAL_GIT = run('sh', ['-c', 'command -v git']).stdout.trim();

// Git only fans a checkout out to workers from this many files (its default
// checkout.thresholdForParallelism is 100).
const FILES_PER_REPO = 120;

let base = '';
let root = '';
let sources = '';
let userGitConfig = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-checkout-workers-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  // The developer's own ~/.gitconfig (a checkout.workers or a larger
  // checkout.thresholdForParallelism) must not change what these tests count.
  userGitConfig = path.join(base, 'user.gitconfig');
  await fs.writeFile(userGitConfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', userGitConfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const name of ['alpha', 'beta']) {
    await sourceRepo(name);
  }
  await initRoot(root);
  await scanRepos(root, sources, true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

async function sourceRepo(name: string): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(repo, { recursive: true });
  for (let index = 0; index < FILES_PER_REPO; index += 1) {
    await fs.writeFile(path.join(repo, `file-${index}.txt`), `${name} ${index}\n`);
  }
  git(['init', '-q', '-b', 'main'], repo);
  git(['add', '-A'], repo);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], repo);
  return repo;
}

// Every Git invocation the recorder below has seen, arguments space joined.
async function gitCalls(): Promise<string[]> {
  return (await fs.readFile(path.join(base, 'git-calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
}

// Puts a `git` ahead of the real one on PATH that logs each invocation's
// arguments (one line, space joined) and then runs the real Git. The returned
// function lists the `worktree add` invocations seen so far.
async function recordGit(): Promise<() => Promise<string[]>> {
  const bin = path.join(base, 'recorder-bin');
  const log = path.join(base, 'git-calls.log');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${REAL_GIT}' "$@"\n`);
  await fs.chmod(path.join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
  return async () => (await gitCalls()).filter((line) => line.includes(' worktree add '));
}

// The checkout.workers value that leads each `worktree add` invocation, which
// must come before --git-dir because it is an option of git itself.
function workersOf(worktreeAdds: string[]): number[] {
  return worktreeAdds.map((line) => {
    const match = /^-c checkout\.workers=(\d+) --git-dir \S+ worktree add /.exec(line);
    expect(match, line).not.toBeNull();
    return Number(match![1]);
  });
}

function mockCores(count: number) {
  return vi.spyOn(os, 'availableParallelism').mockReturnValue(count);
}

// Counts the checkout workers Git started, from its trace output.
async function countCheckoutWorkers(trace: string): Promise<number> {
  const text = await fs.readFile(trace, 'utf8').catch(() => '');
  return (text.match(/run_command: git checkout--worker/g) ?? []).length;
}

function traceTo(name: string): string {
  const trace = path.join(base, `${name}.trace`);
  vi.stubEnv('GIT_TRACE', trace);
  return trace;
}

function parentId(created: Record<string, unknown>): string {
  return (created.task as Manifest['task']).id;
}

// Ids of the lifecycle operations recorded under the root: every operation that
// began leaves one, whatever its outcome, and a dry run or an early failure none.
async function operationIds(): Promise<string[]> {
  return (await fs.readdir(path.join(hookStore(root), 'operations')).catch(() => [] as string[])).sort();
}

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  let code = 0;
  await runCli(['node', 'chora', '--root', root, '--json', ...args], {
    stdout: (value) => out.push(value),
    stderr: (value) => err.push(value),
    setExitCode: (value) => {
      code = value;
    }
  });
  return { code, stdout: out.join('\n'), stderr: err.join('\n') };
}

describe('addWorktreeAtCommit', () => {
  it('passes checkout.workers before the subcommand for a new and for an existing task branch', async () => {
    const source = path.join(sources, 'alpha');
    const mirror = path.join(base, 'mirror.git');
    const sha = git(['rev-parse', 'HEAD'], source).stdout.trim();
    git(['clone', '--bare', '-q', source, mirror]);
    const worktreeAdds = await recordGit();

    const created = path.join(base, 'created');
    addWorktreeAtCommit({
      mirror,
      repoName: 'alpha',
      repoPath: created,
      taskBranch: 'task/alpha',
      sha,
      origin: source,
      resetBranch: true,
      checkoutWorkers: 6
    });
    const existing = path.join(base, 'existing');
    addWorktreeAtCommit({
      mirror,
      repoName: 'alpha',
      repoPath: existing,
      taskBranch: 'main',
      sha,
      origin: source,
      resetBranch: false,
      checkoutWorkers: 1
    });

    expect(await worktreeAdds()).toEqual([
      `-c checkout.workers=6 --git-dir ${mirror} worktree add -B task/alpha ${created} ${sha}`,
      `-c checkout.workers=1 --git-dir ${mirror} worktree add ${existing} main`
    ]);
    expect(git(['rev-parse', 'HEAD'], created).stdout.trim()).toBe(sha);
    expect(git(['branch', '--show-current'], existing).stdout.trim()).toBe('main');
  });
});

describe('addPoolWorktree', () => {
  it('passes checkout.workers before the subcommand, like every task worktree', async () => {
    const source = path.join(sources, 'alpha');
    const mirror = path.join(base, 'mirror.git');
    const sha = git(['rev-parse', 'HEAD'], source).stdout.trim();
    git(['clone', '--bare', '-q', source, mirror]);
    const worktreeAdds = await recordGit();
    const pooled = path.join(base, 'pooled');
    addPoolWorktree({ mirror, repoName: 'alpha', worktreePath: pooled, sha, origin: source, checkoutWorkers: 5 });
    expect(await worktreeAdds()).toEqual([`-c checkout.workers=5 --git-dir ${mirror} worktree add --detach ${pooled} ${sha}`]);
    expect(git(['rev-parse', 'HEAD'], pooled).stdout.trim()).toBe(sha);
  });
});

describe('every worktree checkout carries the checkout worker count', () => {
  it('start defaults to min(8, CPU cores), whatever the machine', async () => {
    const worktreeAdds = await recordGit();
    const cores = mockCores(32);
    const wide = await startTask(root, 'default-wide', ['alpha'], {}, { refreshLocal: false });
    cores.mockReturnValue(8);
    await startTask(root, 'default-eight', ['alpha'], {}, { refreshLocal: false });
    cores.mockReturnValue(4);
    await startTask(root, 'default-narrow', ['alpha'], {}, { refreshLocal: false });
    cores.mockReturnValue(1);
    await startTask(root, 'default-single', ['alpha'], {}, { refreshLocal: false });

    expect(workersOf(await worktreeAdds())).toEqual([8, 8, 4, 1]);
    // The default is not written into the root config, and nothing the task records or returns mentions it.
    await expect(fs.readFile(rootPaths(root).config, 'utf8')).resolves.not.toContain('checkout_workers');
    expect(JSON.stringify(wide)).not.toMatch(REPORTS_WORKER_COUNT);
    await expect(fs.readFile(path.join(wide.taskRoot as string, 'context', 'manifest.yaml'), 'utf8')).resolves.not.toMatch(REPORTS_WORKER_COUNT);
  }, 60_000);

  it('start and add-repo use the configured count, even above the CPU count, and 1 turns parallel checkout off', async () => {
    mockCores(2);
    await setCheckoutWorkers(root, 12);
    const worktreeAdds = await recordGit();
    const started = await startTask(root, 'configured', ['alpha'], {}, { refreshLocal: false });
    await addReposToTask(root, started.taskRoot as string, ['beta'], {}, { refreshLocal: false });
    await setCheckoutWorkers(root, 1);
    const serial = await startTask(root, 'serial', ['alpha'], {}, { refreshLocal: false });
    await addReposToTask(root, serial.taskRoot as string, ['beta'], {}, { refreshLocal: false });
    // Back to automatic: auto removes the setting.
    await setCheckoutWorkers(root, null);
    await startTask(root, 'automatic', ['alpha'], {}, { refreshLocal: false });

    expect(workersOf(await worktreeAdds())).toEqual([12, 12, 1, 1, 2]);
  }, 60_000);

  it('a resumed start that recreates a missing checkout uses the current setting', async () => {
    await setCheckoutWorkers(root, 2);
    const started = await startTask(root, 'resumable', ['alpha'], {}, { refreshLocal: false });
    const manifest = await readManifest(started.taskRoot as string);
    await fs.rm(path.join(started.taskRoot as string, manifest.repos.alpha.path), { recursive: true, force: true });
    await setCheckoutWorkers(root, 5);
    const worktreeAdds = await recordGit();

    const resumed = await startTask(root, 'resumable', ['alpha'], {}, { refreshLocal: false });

    expect(resumed.resumed).toBe(true);
    expect(workersOf(await worktreeAdds())).toEqual([5]);
  });

  it('a resumed start that recreates a checkout whose task branch holds commits keeps the branch and still passes the setting', async () => {
    await setCheckoutWorkers(root, 2);
    const started = await startTask(root, 'keepsake', ['alpha'], {}, { refreshLocal: false });
    const manifest = await readManifest(started.taskRoot as string);
    const checkout = path.join(started.taskRoot as string, manifest.repos.alpha.path);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '--allow-empty', '-q', '-m', 'work'], checkout);
    const work = git(['rev-parse', 'HEAD'], checkout).stdout.trim();
    await fs.rm(checkout, { recursive: true, force: true });
    await setCheckoutWorkers(root, 6);
    const worktreeAdds = await recordGit();

    await startTask(root, 'keepsake', ['alpha'], {}, { refreshLocal: false });

    // The task branch already has work on it, so it is checked out as it is (no -B reset).
    const adds = await worktreeAdds();
    expect(workersOf(adds)).toEqual([6]);
    expect(adds[0]).not.toContain(' -B ');
    expect(git(['rev-parse', 'HEAD'], checkout).stdout.trim()).toBe(work);
  }, 60_000);

  it('child create uses the default and the configured count', async () => {
    const parent = await startTask(root, 'parent', ['alpha'], {}, { refreshLocal: false });
    const worktreeAdds = await recordGit();
    mockCores(16);
    await createChildTask(root, parentId(parent), 'kid-default', { repos: ['alpha'] });
    await setCheckoutWorkers(root, 3);
    await createChildTask(root, parentId(parent), 'kid-configured', { repos: ['alpha'] });
    await setCheckoutWorkers(root, 1);
    await createChildTask(root, parentId(parent), 'kid-serial', { repos: ['alpha'] });

    expect(workersOf(await worktreeAdds())).toEqual([8, 3, 1]);
  }, 60_000);

  it('child create reads the root config before it creates anything', async () => {
    const parent = await startTask(root, 'parent', ['alpha'], {}, { refreshLocal: false });
    await fs.writeFile(rootPaths(root).config, 'schema_version: 2\nworkspace:\n  repo_backend: worktree\n  checkout_workers: 0\n');

    await expect(createChildTask(root, parentId(parent), 'kid', { repos: ['alpha'] })).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Agent task config schema validation failed.',
      details: { issues: expect.arrayContaining([expect.objectContaining({ path: 'workspace.checkout_workers' })]) }
    });
    expect(await fs.readdir(rootPaths(root).tasks)).toEqual([path.basename(parent.taskRoot as string)]);
  });

  it('child create reads the root config before its before Hooks run', async () => {
    const parent = await startTask(root, 'parent', ['alpha'], {}, { refreshLocal: false });
    const configHome = path.join(base, 'config');
    const marker = path.join(base, 'before-hook.log');
    await fs.mkdir(configHome, { recursive: true });
    await fs.writeFile(path.join(configHome, 'mark.mjs'), "import fs from 'node:fs';\nfs.appendFileSync(process.argv[2], 'ran\\n');\n");
    await fs.writeFile(
      path.join(configHome, 'hooks.json'),
      JSON.stringify({
        schema_version: 1,
        hooks: [{ id: 'mark', enabled: true, events: ['workspace.create.before'], script: 'mark.mjs', interpreter: process.execPath, args: [marker] }]
      })
    );

    // With a sound config the Hook runs for the child...
    await createChildTask(root, parentId(parent), 'kid-sound', { repos: ['alpha'] });
    await expect(fs.readFile(marker, 'utf8')).resolves.toBe('ran\n');

    // ...and with a bad value create stops before it runs again.
    await fs.writeFile(rootPaths(root).config, 'schema_version: 2\nworkspace:\n  repo_backend: worktree\n  checkout_workers: 65\n');
    await expect(createChildTask(root, parentId(parent), 'kid-broken', { repos: ['alpha'] })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await expect(fs.readFile(marker, 'utf8')).resolves.toBe('ran\n');
  }, 60_000);

  it('child create reads the root config before its dry run too, like start and add-repo: a bad value fails at once and no operation begins', async () => {
    const parent = await startTask(root, 'parent', ['alpha'], {}, { refreshLocal: false });
    const taskRoot = parent.taskRoot as string;
    const configError = { code: 'CONFIG_ERROR', details: { issues: expect.arrayContaining([expect.objectContaining({ path: 'workspace.checkout_workers' })]) } };

    // With a sound config the dry run previews the child, begins no operation, and does not report the worker count.
    const operationsBefore = await operationIds();
    const preview = await createChildTask(root, parentId(parent), 'kid', { repos: ['alpha'], dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, task: { slug: 'kid' } });
    expect(JSON.stringify(preview)).not.toMatch(REPORTS_WORKER_COUNT);
    expect(await operationIds()).toEqual(operationsBefore);

    const tasksBefore = await fs.readdir(rootPaths(root).tasks);
    const worktreeAdds = await recordGit();
    for (const invalid of ['0', '65', '1.5', '"4"', 'null']) {
      await fs.writeFile(rootPaths(root).config, `schema_version: 2\nworkspace:\n  repo_backend: worktree\n  checkout_workers: ${invalid}\n`);
      // The dry runs of start and add-repo already failed this way; child create now does too.
      await expect(startTask(root, 'fresh', ['alpha'], {}, { refreshLocal: false, dryRun: true }), `start --dry-run ${invalid}`).rejects.toMatchObject(configError);
      await expect(addReposToTask(root, taskRoot, ['beta'], {}, { refreshLocal: false, dryRun: true }), `add-repo --dry-run ${invalid}`).rejects.toMatchObject(configError);
      await expect(createChildTask(root, parentId(parent), 'kid', { repos: ['alpha'], dryRun: true }), `child create --dry-run ${invalid}`).rejects.toMatchObject(configError);
      // The real run fails the same way, before a lifecycle operation (and so a failure Hook) begins.
      await expect(createChildTask(root, parentId(parent), 'kid', { repos: ['alpha'] }), `child create ${invalid}`).rejects.toMatchObject(configError);
    }
    // Any root config that fails validation stops it, not only a bad checkout_workers (4.2 never read the file here).
    await fs.writeFile(rootPaths(root).config, 'schema_version: 1\nworkspace:\n  repo_backend: worktree\n');
    const versionError = { code: 'CONFIG_ERROR', details: { issues: expect.arrayContaining([expect.objectContaining({ path: 'schema_version' })]) } };
    await expect(createChildTask(root, parentId(parent), 'kid', { repos: ['alpha'], dryRun: true })).rejects.toMatchObject(versionError);
    await expect(createChildTask(root, parentId(parent), 'kid', { repos: ['alpha'] })).rejects.toMatchObject(versionError);
    expect(await operationIds()).toEqual(operationsBefore);
    expect(await fs.readdir(rootPaths(root).tasks)).toEqual(tasksBefore);
    expect(await worktreeAdds()).toEqual([]);

    // Once the value is fixed the same call succeeds, and only then does an operation begin.
    await fs.writeFile(rootPaths(root).config, 'schema_version: 2\nworkspace:\n  repo_backend: worktree\n  checkout_workers: 4\n');
    await createChildTask(root, parentId(parent), 'kid', { repos: ['alpha'] });
    expect(await operationIds()).toHaveLength(operationsBefore.length + 1);
    expect(workersOf(await worktreeAdds())).toEqual([4]);
  }, 60_000);

  it('child create --dry-run on the command line exits with CONFIG_ERROR for a bad checkout_workers and prints nothing else', async () => {
    const parent = await startTask(root, 'parent', ['alpha'], {}, { refreshLocal: false });
    const parentName = path.basename(parent.taskRoot as string);

    const sound = await cli('child', 'create', parentName, 'kid', '--repo', 'alpha', '--dry-run');
    expect(sound.code).toBe(0);
    expect(JSON.parse(sound.stdout)).toMatchObject({ ok: true, command: 'child create', data: { dryRun: true } });
    expect(sound.stdout).not.toMatch(REPORTS_WORKER_COUNT);

    await fs.writeFile(rootPaths(root).config, 'schema_version: 2\nworkspace:\n  repo_backend: worktree\n  checkout_workers: 65\n');
    const broken = await cli('child', 'create', parentName, 'kid', '--repo', 'alpha', '--dry-run');
    expect(broken.code).toBe(3);
    expect(broken.stdout).toBe('');
    expect(JSON.parse(broken.stderr)).toMatchObject({
      ok: false,
      command: 'child create',
      error: {
        code: 'CONFIG_ERROR',
        message: 'Agent task config schema validation failed.',
        details: { filePath: rootPaths(root).config, issues: expect.arrayContaining([expect.objectContaining({ path: 'workspace.checkout_workers' })]) }
      }
    });
    await expect(fs.readFile(rootPaths(root).config, 'utf8')).resolves.toContain('checkout_workers: 65');
  }, 60_000);

  it('a checkout_workers outside 1 to 64 stops start, resume, add-repo and child create before Git adds any worktree', async () => {
    const started = await startTask(root, 'sound', ['alpha'], {}, { refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const manifestFile = path.join(taskRoot, 'context', 'manifest.yaml');
    const manifestBefore = await fs.readFile(manifestFile, 'utf8');
    const tasksBefore = await fs.readdir(rootPaths(root).tasks);
    const worktreeAdds = await recordGit();
    const configError = { code: 'CONFIG_ERROR', details: { issues: expect.arrayContaining([expect.objectContaining({ path: 'workspace.checkout_workers' })]) } };

    for (const invalid of ['0', '65', '1.5', '"4"', 'null']) {
      await fs.writeFile(rootPaths(root).config, `schema_version: 2\nworkspace:\n  repo_backend: worktree\n  checkout_workers: ${invalid}\n`);
      await expect(startTask(root, 'fresh', ['alpha'], {}, { refreshLocal: false }), `start ${invalid}`).rejects.toMatchObject(configError);
      await expect(startTask(root, 'sound', ['alpha'], {}, { refreshLocal: false }), `resume ${invalid}`).rejects.toMatchObject(configError);
      await expect(addReposToTask(root, taskRoot, ['beta'], {}, { refreshLocal: false }), `add-repo ${invalid}`).rejects.toMatchObject(configError);
      await expect(createChildTask(root, parentId(started), 'kid', { repos: ['alpha'] }), `child ${invalid}`).rejects.toMatchObject(configError);
    }

    // No value reached Git, and nothing was created or changed.
    expect(await worktreeAdds()).toEqual([]);
    expect((await gitCalls()).filter((call) => call.includes('checkout.workers'))).toEqual([]);
    expect(await fs.readdir(rootPaths(root).tasks)).toEqual(tasksBefore);
    await expect(fs.readFile(manifestFile, 'utf8')).resolves.toBe(manifestBefore);
  }, 60_000);

  it('leaves the dangerously-cursor-source backend alone: it adds no worktree and passes no checkout.workers', async () => {
    await setCheckoutWorkers(root, 5);
    await recordGit();

    const started = await startTask(root, 'source-backed', ['alpha'], {}, { refreshLocal: false, repoBackend: 'dangerously-cursor-source' });

    expect(materializationType((await readManifest(started.taskRoot as string)).repos.alpha)).toBe('dangerously-cursor-source');
    const calls = await gitCalls();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((call) => / worktree add /.test(call) || call.includes('checkout.workers'))).toEqual([]);
  }, 60_000);
});

describe('addWorktreeAtCommit is the only place that adds a worktree', () => {
  it('has no other production source that runs git worktree add, so no caller can skip the worker count', async () => {
    const srcDir = path.dirname(fileURLToPath(import.meta.url));
    const adders: string[] = [];
    for (const file of (await fs.readdir(srcDir)).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts')).sort()) {
      if (/['"`]worktree['"`]\s*,\s*['"`]add['"`]/.test(await fs.readFile(path.join(srcDir, file), 'utf8'))) {
        adders.push(file);
      }
    }
    expect(adders).toEqual(['worktree.ts']);
  });
});

describe.skipIf(!parallelCheckoutSupported)('Git checks worktrees out in parallel', () => {
  it('start: min(8, CPU cores) workers by default, the configured count, and none at 1', async () => {
    mockCores(32);
    const byDefault = traceTo('start-default');
    await startTask(root, 'parallel-default', ['alpha'], {}, { refreshLocal: false });
    expect(await countCheckoutWorkers(byDefault)).toBe(8);

    await setCheckoutWorkers(root, 3);
    const configured = traceTo('start-configured');
    await startTask(root, 'parallel-configured', ['alpha'], {}, { refreshLocal: false });
    expect(await countCheckoutWorkers(configured)).toBe(3);

    await setCheckoutWorkers(root, 1);
    const serial = traceTo('start-serial');
    const started = await startTask(root, 'parallel-serial', ['alpha'], {}, { refreshLocal: false });
    expect(await countCheckoutWorkers(serial)).toBe(0);
    // The serial checkout is complete, not partial.
    const manifest = await readManifest(started.taskRoot as string);
    const files = await fs.readdir(path.join(started.taskRoot as string, manifest.repos.alpha.path));
    expect(files.filter((file) => file.startsWith('file-'))).toHaveLength(FILES_PER_REPO);
  }, 60_000);

  it('add-repo and child create check out with the configured workers', async () => {
    await setCheckoutWorkers(root, 2);
    const parent = await startTask(root, 'parallel-parent', ['alpha'], {}, { refreshLocal: false });

    const added = traceTo('add-repo');
    await addReposToTask(root, parent.taskRoot as string, ['beta'], {}, { refreshLocal: false });
    expect(await countCheckoutWorkers(added)).toBe(2);

    await setCheckoutWorkers(root, 4);
    const child = traceTo('child-create');
    const created = await createChildTask(root, parentId(parent), 'parallel-kid', { repos: ['alpha'] });
    expect(await countCheckoutWorkers(child)).toBe(4);
    const manifest = await readManifest(created.taskRoot as string);
    const files = await fs.readdir(path.join(created.taskRoot as string, manifest.repos.alpha.path));
    expect(files.filter((file) => file.startsWith('file-'))).toHaveLength(FILES_PER_REPO);
  }, 60_000);

  it('a pool fill checks its entries out with the configured workers', async () => {
    await setCheckoutWorkers(root, 3);
    await fetchRegisteredCache(root, 'alpha', requireRepo(await readRegistry(root), 'alpha'));
    await setPoolRepo(root, 'alpha', { depth: '1', maxSize: '1g' });
    const worktreeAdds = await recordGit();
    const trace = traceTo('pool-fill');
    const filled = (await fillPool(root, ['alpha'], { settleMs: 0 })).repos[0];
    expect(filled.built).toHaveLength(1);
    expect(workersOf(await worktreeAdds())).toEqual([3]);
    expect(await countCheckoutWorkers(trace)).toBe(3);
  }, 60_000);

  it('the root config wins over checkout.workers in the user Git config, and 1 is passed explicitly', async () => {
    await fs.writeFile(userGitConfig, '[checkout]\n\tworkers = 3\n');
    // Without the option chora passes, this Git config alone starts 3 workers.
    const mirror = path.join(base, 'mirror.git');
    git(['clone', '--bare', '-q', path.join(sources, 'alpha'), mirror]);
    const bare = traceTo('user-config-alone');
    git(['--git-dir', mirror, 'worktree', 'add', '--detach', path.join(base, 'plain-worktree')]);
    expect(await countCheckoutWorkers(bare)).toBe(3);

    mockCores(32);
    const byDefault = traceTo('user-config-default');
    await startTask(root, 'user-default', ['alpha'], {}, { refreshLocal: false });
    expect(await countCheckoutWorkers(byDefault)).toBe(8);

    await setCheckoutWorkers(root, 1);
    const serial = traceTo('user-config-serial');
    await startTask(root, 'user-serial', ['alpha'], {}, { refreshLocal: false });
    expect(await countCheckoutWorkers(serial)).toBe(0);
  }, 60_000);
});
