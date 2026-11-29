import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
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

function expectEndErrorSchemaValid(label: string, error: any): void {
  expectSchemaValid('command-result.schema.json', label, {
    ok: false,
    command: 'end',
    error: { code: error.code, message: error.message, hint: error.hint, details: error.details }
  });
}

interface RepoPlan {
  block: string[];
  archive: string[];
  delete: string[];
  unpushed: Array<{ sha: string; subject: string }>;
  errors: Array<Record<string, unknown>>;
}

function repoPlan(result: Record<string, unknown>): RepoPlan {
  return (result.plan as Record<string, RepoPlan>)['repo-a'];
}

async function makeSourceRepo(parent: string, name: string, files: Record<string, string> = {}): Promise<string> {
  const repo = path.join(parent, name);
  await writeTree(repo, { 'README.md': `# ${name}\n`, ...files });
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Teardown Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

function commitAll(repoPath: string, subject: string): string {
  git(['add', '--all'], repoPath);
  git(['-c', 'user.email=test@example.local', '-c', 'user.name=Chora Teardown Test', 'commit', '--quiet', '-m', subject], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
}

interface TaskFixture {
  root: string;
  taskRoot: string;
  repoPath: string;
  taskId: string;
}

async function startTaskFixture(
  slug: string,
  repoBackend?: 'dangerously-cursor-source',
  sourceFiles: Record<string, string> = {}
): Promise<TaskFixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-teardown-root-'));
  const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-teardown-src-'));
  await initRoot(root);
  const source = await makeSourceRepo(sources, 'repo-a', sourceFiles);
  await scanRepos(root, sources, true);
  const started = await startTask(root, slug, ['repo-a'], {}, { deps: 'off', refreshLocal: false, repoBackend });
  const taskRoot = started.taskRoot as string;
  const manifest = await readManifest(taskRoot);
  return {
    root,
    taskRoot,
    repoPath: repoBackend ? source : path.join(taskRoot, 'repos', 'repo-a'),
    taskId: manifest.task.id
  };
}

// The .gitignore is committed in the source, so it is tracked in the task repo and
// does not itself show up as an untracked file to archive.
function startTaskIgnoring(slug: string, gitignore: string): Promise<TaskFixture> {
  return startTaskFixture(slug, undefined, { '.gitignore': gitignore });
}

function ignoredStatus(repoPath: string): string {
  return git(['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'], repoPath).stdout;
}

async function archiveEntries(root: string): Promise<string[]> {
  return fs.readdir(rootPaths(root).archive).catch(() => []);
}

function terminatingEntries(dir: string): string[] {
  return readdirSync(dir).filter((entry) => entry.includes('.terminating-'));
}

async function writeTree(dir: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, relative)), { recursive: true });
    await fs.writeFile(path.join(dir, relative), content);
  }
}

async function readTree(dir: string, prefix = ''): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory()) {
      Object.assign(files, await readTree(dir, relative));
    } else {
      files[relative] = await fs.readFile(path.join(dir, relative), 'utf8');
    }
  }
  return files;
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

function startingWith(prefix: string): any {
  return expect.stringMatching(new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
}

async function caughtError(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected end --execute to fail');
    },
    (error: unknown) => error
  );
}

async function makeDirsWritable(dir: string): Promise<void> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat?.isDirectory()) {
    return;
  }
  await fs.chmod(dir, 0o755);
  for (const entry of await fs.readdir(dir)) {
    await makeDirsWritable(path.join(dir, entry));
  }
}

function failRenameOnce(matches: (from: string) => boolean, message: string, onFailure: (from: string) => void): Array<[string, string]> {
  const realRename = fs.rename;
  const calls: Array<[string, string]> = [];
  let failed = false;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    calls.push([String(from), String(to)]);
    if (!failed && matches(String(from))) {
      failed = true;
      onFailure(String(from));
      throw Object.assign(new Error(message), { code: 'EACCES' });
    }
    return realRename(from, to);
  });
  return calls;
}

// Root ignores directory modes, so an unreadable directory is simulated: reading one of
// `unreadable` fails with EACCES whatever the uid. Returns every directory read.
function watchReaddir(unreadable: string[] = []): string[] {
  const realReaddir = fs.readdir as unknown as (target: string, options?: unknown) => Promise<unknown>;
  const read: string[] = [];
  vi.spyOn(fs, 'readdir').mockImplementation((async (target: string, options?: unknown) => {
    const dir = path.resolve(String(target));
    read.push(dir);
    if (unreadable.includes(dir)) {
      throw Object.assign(new Error(`EACCES: permission denied, scandir '${dir}'`), { code: 'EACCES' });
    }
    return realReaddir(target, options);
  }) as unknown as typeof fs.readdir);
  return read;
}

const moveFailedMessage = 'Could not move protected untracked files into the archive.';
const moveFailedHint =
  'Any protected files already moved were put back into the task. Fix the failure in details.error (for example file permissions), then retry end --execute.';
const finishFailedMessage = 'Could not finish teardown.';
const finishFailedHint =
  'Any protected files already moved were put back into the task and the new archive was removed. Fix the failure in details.error (for example directory permissions), then retry end --execute.';
const archiveExistsMessage = 'An archive for this task already exists.';
const archiveExistsHint =
  'An earlier end --execute was interrupted or failed after archiving. Copy anything you still need from it back into the repos, move it out of archive/, then retry.';
const strandedMessage = 'An earlier end --execute left protected files in a staging directory.';
const strandedHint =
  'It was interrupted or failed after moving them out of the task. Copy anything under protected-untracked/<repo>/ that is missing from the repos back to its path, and anything under task-files/ that is missing from the task root back beside it, remove that directory yourself (chora gc would also delete the leftover staging of every other task), then retry.';
const unreadableHint =
  'end could not check this ignored directory for protected files. Make it readable, or remove it yourself if nothing in it is needed, then retry.';
// Root ignores file modes, so the permission-based failures below cannot be provoked.
const runningAsRoot = process.getuid?.() === 0;
// A failed end --execute is a failed lifecycle operation: its error also names the
// operation and reports the failure Hooks that ran.
const failureDetails = { failureHooks: expect.objectContaining({ event: 'workspace.operation.failed' }), operationId: expect.any(String) };

async function expectFinishFailedAndRolledBack(fixture: TaskFixture, error: any, injected: string): Promise<void> {
  expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: finishFailedMessage, hint: finishFailedHint });
  expect(error.details).toEqual({ error: injected, restoredAside: [], ...failureDetails });
  expectEndErrorSchemaValid('failed final rename', error);
  expect(await archiveEntries(fixture.root)).toEqual([]);
  await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
  expect(terminatingEntries(rootPaths(fixture.root).tasks)).toEqual([]);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('./fsutil.js');
});

describe('end planning reads git status paths verbatim', () => {
  it('plans and archives untracked files with non-ASCII, quote, and backslash names under their literal paths', async () => {
    const fixture = await startTaskFixture('teardown-special-names');
    const names = ['.env.local', 'a "b".txt', 'back\\slash.txt', '笔记.md'];
    for (const name of names) {
      await fs.writeFile(path.join(fixture.repoPath, name), `content of ${name}\n`);
    }
    // Without -z, git quotes and escapes three of these names.
    const quoted = git(['status', '--porcelain', '--untracked-files=normal'], fixture.repoPath).stdout;
    expect(quoted).toContain('?? "a \\"b\\".txt"');
    expect(quoted).toContain('?? "back\\\\slash.txt"');
    expect(quoted).toContain('?? "\\347\\254\\224\\350\\256\\260.md"');

    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUntracked: true });
    expect(repoPlan(dry)).toEqual({ block: [], archive: names, delete: [], unpushed: [], errors: [] });
    expectSchemaValid('end-result.schema.json', 'end dry-run with special names', { ok: true, command: 'end', data: dry });

    const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    expect(ended).toMatchObject({ dryRun: false, archiveRoot, removedTaskRoot: fixture.taskRoot });
    const archived = path.join(archiveRoot, 'protected-untracked', 'repo-a');
    expect(readdirSync(archived).sort()).toEqual([...names].sort());
    for (const name of names) {
      expect(readFileSync(path.join(archived, name), 'utf8')).toBe(`content of ${name}\n`);
    }
    await expect(fs.access(fixture.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('blocks only the new path of a staged rename and still parses the entries after it', async () => {
    const fixture = await startTaskFixture('teardown-rename');
    await fs.writeFile(path.join(fixture.repoPath, 'tracked.txt'), 'tracked\n');
    const sha = commitAll(fixture.repoPath, 'add tracked file');
    git(['mv', 'tracked.txt', 'renamed.txt'], fixture.repoPath);
    await fs.writeFile(path.join(fixture.repoPath, 'zz-after.patch'), 'patch\n');
    expect(git(['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'], fixture.repoPath).stdout).toBe(
      'R  renamed.txt\0tracked.txt\0?? zz-after.patch\0'
    );

    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: true, requiresArchiveUntracked: true });
    expect(repoPlan(dry)).toEqual({
      block: ['renamed.txt'],
      archive: ['zz-after.patch'],
      delete: [],
      unpushed: [{ sha, subject: 'add tracked file' }],
      errors: []
    });
  });

  it('lists dirty entries of a source-backed repo in block under their literal names, renames by their new path', async () => {
    const fixture = await startTaskFixture('teardown-source-names', 'dangerously-cursor-source');
    await fs.writeFile(path.join(fixture.repoPath, '旧名.txt'), 'renamed later\n');
    await fs.writeFile(path.join(fixture.repoPath, '说明.txt'), 'original\n');
    commitAll(fixture.repoPath, 'add non-ASCII files');
    git(['mv', '旧名.txt', '新名.txt'], fixture.repoPath);
    await fs.writeFile(path.join(fixture.repoPath, '说明.txt'), 'modified\n');
    await fs.writeFile(path.join(fixture.repoPath, '笔记.md'), 'untracked note\n');

    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: true, requiresArchiveUntracked: false });
    expect(repoPlan(dry)).toEqual({ block: ['新名.txt', '说明.txt', '笔记.md'], archive: [], delete: [], unpushed: [], errors: [] });
    expectSchemaValid('end-result.schema.json', 'source-backed end dry-run with non-ASCII names', { ok: true, command: 'end', data: dry });
  });

  it.each([
    ['worktree', undefined, 'git status --porcelain=v1 -z --ignored=matching --untracked-files=normal'],
    ['source-backed', 'dangerously-cursor-source' as const, 'git status --porcelain=v1 -z --untracked-files=normal']
  ])('records the -z status command for a %s repo whose git status fails', async (_label, repoBackend, command) => {
    const fixture = await startTaskFixture(`teardown-status-${repoBackend ? 'source' : 'worktree'}`, repoBackend);
    await fs.rm(path.join(fixture.repoPath, '.git'), { recursive: true, force: true });

    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: true });
    expect(repoPlan(dry)).toEqual({
      block: ['<git-status-failed>'],
      archive: [],
      delete: [],
      unpushed: [],
      errors: [{ command, status: 128, stderr: expect.stringContaining('not a git repository'), stdout: '' }]
    });
  });
});

describe('end looks inside ignored directories for protected files', () => {
  it('requires --archive-untracked for a protected file that git reports only as its ignored directory, and archives just that file', async () => {
    const fixture = await startTaskIgnoring('ignored-dir-protected-file', 'secrets/\n');
    const secrets = path.join(fixture.repoPath, 'secrets');
    await writeTree(secrets, { '.env.local': 'SECRET=1\n', 'plain.txt': 'plain\n' });
    expect(ignoredStatus(fixture.repoPath)).toBe('!! secrets/\0');

    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUntracked: true, requiresArchiveUnpushed: false });
    expect(repoPlan(dry)).toEqual({ block: [], archive: ['secrets/.env.local'], delete: ['secrets/'], unpushed: [], errors: [] });
    expectSchemaValid('end-result.schema.json', 'end dry-run with a protected file in an ignored directory', { ok: true, command: 'end', data: dry });

    const refused = await caughtError(endTask(fixture.root, fixture.taskRoot, true, { reclaim: 'sync' }));
    expect(refused).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: 'Task has protected untracked files.' });
    expect(repoPlan(refused.details)).toEqual(repoPlan(dry));
    expectEndErrorSchemaValid('end refused for a protected file in an ignored directory', refused);
    expect(await readTree(secrets)).toEqual({ '.env.local': 'SECRET=1\n', 'plain.txt': 'plain\n' });
    expect(await archiveEntries(fixture.root)).toEqual([]);

    const read = watchReaddir();
    const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    // The plan is read again under the operation lock; the third read is the final
    // check: plain.txt is still there and nothing is left to archive.
    expect(read.filter((dir) => dir === secrets)).toHaveLength(3);
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    expect(ended).toMatchObject({ dryRun: false, archiveRoot, plan: { 'repo-a': { archive: ['secrets/.env.local'] } } });
    expectSchemaValid('end-result.schema.json', 'end --execute with a protected file in an ignored directory', { ok: true, command: 'end', data: ended });
    expect(await readTree(path.join(archiveRoot, 'protected-untracked', 'repo-a'))).toEqual({ 'secrets/.env.local': 'SECRET=1\n' });
    await expect(fs.access(fixture.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('finds protected files at any depth, archives a protected subdirectory whole, and skips build, cache, .git, and symlinked directories', async () => {
    const fixture = await startTaskIgnoring('ignored-dir-walk', 'secrets/\n');
    const secrets = path.join(fixture.repoPath, 'secrets');
    const archived = {
      'zz.key': 'top-level key\n',
      'sub/key.pem': 'nested pem\n',
      'sub/deeper/.env': 'deeper env\n',
      'notes/todo.md': 'todo\n',
      'notes/more/.env': 'env inside notes\n',
      'vendored/fix.patch': 'patch\n'
    };
    await writeTree(secrets, {
      ...archived,
      'plain.txt': 'plain\n',
      'node_modules/p/.env': 'package env\n',
      'common/temp/.env': 'rush temp env\n',
      'dist/.env': 'build output env\n',
      'vendored/.git/x.pem': 'git internals\n'
    });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-teardown-outside-'));
    await fs.writeFile(path.join(outside, '.env'), 'outside the repo\n');
    await fs.symlink(outside, path.join(secrets, 'link'));
    expect(ignoredStatus(fixture.repoPath)).toBe('!! secrets/\0');

    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUntracked: true });
    // Top-level entries are found before nested ones, so this order comes from sorting.
    expect(repoPlan(dry)).toEqual({
      block: [],
      archive: ['secrets/notes/', 'secrets/sub/deeper/.env', 'secrets/sub/key.pem', 'secrets/vendored/fix.patch', 'secrets/zz.key'],
      delete: ['secrets/'],
      unpushed: [],
      errors: []
    });

    const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    expect(ended).toMatchObject({ dryRun: false, archiveRoot });
    expect(await readTree(path.join(archiveRoot, 'protected-untracked', 'repo-a', 'secrets'))).toEqual(archived);
    await expect(fs.readFile(path.join(outside, '.env'), 'utf8')).resolves.toBe('outside the repo\n');
  });

  it('archives an ignored protected directory whole and leaves an ignored build directory in delete without reading either', async () => {
    const fixture = await startTaskIgnoring('ignored-dir-not-walked', 'notes/\ndist/\nsecrets/\n');
    await writeTree(fixture.repoPath, {
      'notes/todo.md': 'todo\n',
      'notes/.env': 'env inside notes\n',
      'dist/.env': 'build output env\n',
      'dist/app.js': 'bundle\n',
      'secrets/plain.txt': 'plain\n'
    });
    expect(ignoredStatus(fixture.repoPath)).toBe('!! dist/\0!! notes/\0!! secrets/\0');

    const read = watchReaddir();
    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(read).toContain(path.join(fixture.repoPath, 'secrets'));
    expect(read).not.toContain(path.join(fixture.repoPath, 'notes'));
    expect(read).not.toContain(path.join(fixture.repoPath, 'dist'));
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUntracked: true });
    expect(repoPlan(dry)).toEqual({ block: [], archive: ['notes/'], delete: ['dist/', 'secrets/'], unpushed: [], errors: [] });
    vi.restoreAllMocks();

    const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    expect(ended).toMatchObject({ dryRun: false, archiveRoot });
    expect(await readTree(path.join(archiveRoot, 'protected-untracked', 'repo-a'))).toEqual({
      'notes/todo.md': 'todo\n',
      'notes/.env': 'env inside notes\n'
    });
  });

  it('searches an ignored virtualenv for protected files without reading its site-packages or dist-packages', async () => {
    const fixture = await startTaskIgnoring('ignored-venv', 'venv/\n');
    const venv = path.join(fixture.repoPath, 'venv');
    await writeTree(venv, {
      'pyvenv.cfg': 'home = /usr/bin\n',
      '.env': 'VENV_SECRET=1\n',
      'lib/python3.11/site-packages/pip/_vendor/certifi/cacert.pem': 'CA bundle\n',
      'lib/python3/dist-packages/pkg/server.key': 'test key\n'
    });
    expect(ignoredStatus(fixture.repoPath)).toBe('!! venv/\0');

    const read = watchReaddir();
    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(repoPlan(dry)).toEqual({ block: [], archive: ['venv/.env'], delete: ['venv/'], unpushed: [], errors: [] });
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUntracked: true });
    expect(read).toEqual(expect.arrayContaining([path.join(venv, 'lib', 'python3.11'), path.join(venv, 'lib', 'python3')]));
    expect(read).not.toContain(path.join(venv, 'lib', 'python3.11', 'site-packages'));
    expect(read).not.toContain(path.join(venv, 'lib', 'python3', 'dist-packages'));
  });

  it('needs no --archive-untracked when protected-looking files sit only under site-packages or dist-packages', async () => {
    const fixture = await startTaskIgnoring('ignored-venv-packages-only', 'venv/\n*.pem\n');
    await writeTree(fixture.repoPath, {
      'venv/pyvenv.cfg': 'home = /usr/bin\n',
      'venv/lib/python3.11/site-packages/pip/_vendor/certifi/cacert.pem': 'CA bundle\n',
      'venv/lib/python3/dist-packages/pkg/server.key': 'test key\n',
      'lib/site-packages/foo.pem': 'reported on its own\n'
    });
    expect(ignoredStatus(fixture.repoPath)).toBe('!! lib/site-packages/foo.pem\0!! venv/\0');

    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(repoPlan(dry)).toEqual({ block: [], archive: [], delete: ['lib/site-packages/foo.pem', 'venv/'], unpushed: [], errors: [] });
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUntracked: false });

    const ended = await endTask(fixture.root, fixture.taskRoot, true, { reclaim: 'sync' });
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    expect(ended).toMatchObject({ dryRun: false, archiveRoot, reclaim: { mode: 'sync', reclaimed: true } });
    expect(existsSync(path.join(archiveRoot, 'protected-untracked'))).toBe(false);
    await expect(fs.access(fixture.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('blocks the ignored directory with ignored-directory-unreadable when a directory inside it cannot be read', async () => {
    const fixture = await startTaskIgnoring('ignored-dir-unreadable', 'secrets/\n');
    const secrets = path.join(fixture.repoPath, 'secrets');
    const locked = path.join(secrets, 'locked');
    await writeTree(secrets, { 'plain.txt': 'plain\n', 'locked/.env': 'SECRET=1\n' });
    const unreadable = {
      reason: 'ignored-directory-unreadable',
      path: 'secrets/',
      error: `EACCES: permission denied, scandir '${locked}'`,
      hint: unreadableHint
    };

    watchReaddir([locked]);
    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: true, requiresArchiveUntracked: false });
    expect(repoPlan(dry)).toEqual({ block: ['secrets/'], archive: [], delete: ['secrets/'], unpushed: [], errors: [unreadable] });
    expectSchemaValid('end-result.schema.json', 'end dry-run with an unreadable ignored directory', { ok: true, command: 'end', data: dry });

    const refused = await caughtError(endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    expect(refused).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: 'Task has blocking repository state.' });
    expect(repoPlan(refused.details)).toEqual(repoPlan(dry));
    expectEndErrorSchemaValid('end refused for an unreadable ignored directory', refused);
    vi.restoreAllMocks();
    expect(await readTree(secrets)).toEqual({ 'plain.txt': 'plain\n', 'locked/.env': 'SECRET=1\n' });
    expect(await archiveEntries(fixture.root)).toEqual([]);
    await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
  });

  it('archives an untracked directory whole instead of also listing or reading the ignored entries git reports inside it', async () => {
    const fixture = await startTaskIgnoring('ignored-inside-untracked', '*.pem\nsecrets/\n');
    const newdir = path.join(fixture.repoPath, 'newdir');
    const files = { 'a.ts': 'export {};\n', 'x.pem': 'pem\n', 'secrets/.env': 'SECRET=1\n' };
    await writeTree(newdir, files);
    expect(ignoredStatus(fixture.repoPath)).toBe('?? newdir/\0!! newdir/secrets/\0!! newdir/x.pem\0');

    const read = watchReaddir([path.join(newdir, 'secrets')]);
    const dry = await endTask(fixture.root, fixture.taskRoot, false);
    expect(read).not.toContain(path.join(newdir, 'secrets'));
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUntracked: true });
    expect(repoPlan(dry)).toEqual({ block: [], archive: ['newdir/'], delete: ['newdir/secrets/'], unpushed: [], errors: [] });
    vi.restoreAllMocks();

    const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    expect(ended).toMatchObject({ dryRun: false, archiveRoot });
    expect(await readTree(path.join(archiveRoot, 'protected-untracked', 'repo-a', 'newdir'))).toEqual(files);
    await expect(fs.access(fixture.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('puts a file found inside an ignored directory back into that directory when the final rename fails', async () => {
    const fixture = await startTaskIgnoring('ignored-dir-put-back', 'secrets/\n');
    const secrets = path.join(fixture.repoPath, 'secrets');
    await writeTree(secrets, { '.env.local': 'SECRET=1\n', 'plain.txt': 'plain\n' });
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    const options = { archiveUntracked: true, reclaim: 'sync' as const };
    const injected = 'injected failure renaming the task root';
    let atFailure: Record<string, boolean> = {};
    failRenameOnce(
      (from) => from === fixture.taskRoot,
      injected,
      () => {
        atFailure = {
          archivedEnv: existsSync(path.join(archiveRoot, 'protected-untracked', 'repo-a', 'secrets', '.env.local')),
          envInRepo: existsSync(path.join(secrets, '.env.local')),
          plainInRepo: existsSync(path.join(secrets, 'plain.txt'))
        };
      }
    );

    const error = await caughtError(endTask(fixture.root, fixture.taskRoot, true, options));
    expect(atFailure).toEqual({ archivedEnv: true, envInRepo: false, plainInRepo: true });
    await expectFinishFailedAndRolledBack(fixture, error, injected);
    expect(await readTree(secrets)).toEqual({ '.env.local': 'SECRET=1\n', 'plain.txt': 'plain\n' });

    vi.restoreAllMocks();
    const retried = await endTask(fixture.root, fixture.taskRoot, true, options);
    expect(retried).toMatchObject({ dryRun: false, archiveRoot, reclaim: { mode: 'sync', reclaimed: true } });
    expect(await readTree(path.join(archiveRoot, 'protected-untracked', 'repo-a'))).toEqual({ 'secrets/.env.local': 'SECRET=1\n' });
  });
});

describe('end --execute when moving protected files into the archive fails', () => {
  it('puts moved files back and sets a staged copy aside when removing an entry fails part-way', async () => {
    const fixture = await startTaskFixture('teardown-remove-injected');
    const notes = path.join(fixture.repoPath, 'notes');
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');
    await fs.mkdir(path.join(notes, 'deep'), { recursive: true });
    await fs.writeFile(path.join(notes, 'todo.md'), 'todo\n');
    await fs.writeFile(path.join(notes, 'deep', 'more.md'), 'more\n');
    const removalFailure = `EACCES: permission denied, rmdir '${path.join(notes, 'deep')}'`;
    const removedTrees: string[] = [];
    let failedTarget = '';
    vi.resetModules();
    vi.doMock('./fsutil.js', async () => {
      const actual = await vi.importActual<typeof import('./fsutil.js')>('./fsutil.js');
      return {
        ...actual,
        removeTree: vi.fn(async (target: string) => {
          removedTrees.push(target);
          if (!failedTarget && path.resolve(target) === notes) {
            failedTarget = target;
            await actual.removePath(path.join(notes, 'todo.md'));
            throw Object.assign(new Error(removalFailure), { code: 'EACCES' });
          }
          return actual.removeTree(target);
        })
      };
    });
    const { endTask: injectedEndTask } = await import('./task.js');

    const before = Date.now();
    const error = await caughtError(injectedEndTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    const after = Date.now();
    expect(failedTarget).toBe(`${notes}${path.sep}`);
    expect(removedTrees).toEqual([
      path.join(fixture.repoPath, '.env.local'),
      `${notes}${path.sep}`,
      startingWith(`${path.join(rootPaths(fixture.root).archive, fixture.taskId)}.terminating-`)
    ]);
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE',
      exitCode: 2,
      message: moveFailedMessage,
      hint: moveFailedHint,
      details: { error: removalFailure }
    });
    const restoredAside = error.details.restoredAside as string[];
    expect(restoredAside).toEqual([expect.stringMatching(/^repo-a\/notes\.chora-restored-\d+$/)]);
    const stamp = Number(restoredAside[0].slice('repo-a/notes.chora-restored-'.length));
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(after);

    await expect(fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
    expect(readdirSync(notes)).toEqual(['deep']);
    const aside = path.join(fixture.repoPath, restoredAside[0].slice('repo-a/'.length));
    await expect(fs.readFile(path.join(aside, 'todo.md'), 'utf8')).resolves.toBe('todo\n');
    await expect(fs.readFile(path.join(aside, 'deep', 'more.md'), 'utf8')).resolves.toBe('more\n');
    expect(await archiveEntries(fixture.root)).toEqual([]);
    await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
  });

  it.skipIf(runningAsRoot)('puts already moved files back and discards the staging copy when a copy fails', async () => {
    const fixture = await startTaskFixture('teardown-copy-fails');
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');
    const unreadable = path.join(fixture.repoPath, 'zdata', 'db.bin');
    await fs.mkdir(path.dirname(unreadable));
    await fs.writeFile(unreadable, 'db\n');
    await fs.chmod(unreadable, 0o000);
    try {
      expect(repoPlan(await endTask(fixture.root, fixture.taskRoot, false)).archive).toEqual(['.env.local', 'zdata/']);

      const error = await caughtError(endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
      expect(error).toMatchObject({
        code: 'BLOCKING_STATE',
        exitCode: 2,
        message: moveFailedMessage,
        hint: moveFailedHint,
        details: { error: expect.stringContaining('EACCES'), restoredAside: [] }
      });
      expect(error.details).toEqual({ error: expect.stringContaining('EACCES'), restoredAside: [], ...failureDetails });
      expectSchemaValid('command-result.schema.json', 'failed protected-file move', {
        ok: false,
        command: 'end',
        error: { code: error.code, message: error.message, hint: error.hint, details: error.details }
      });

      await expect(fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
      expect((await fs.stat(unreadable)).mode & 0o777).toBe(0);
      expect(readdirSync(fixture.repoPath).filter((entry) => entry.includes('chora-restored'))).toEqual([]);
      expect(await archiveEntries(fixture.root)).toEqual([]);
      await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    } finally {
      await fs.chmod(unreadable, 0o644);
    }
  });
});

describe('end --execute with read-only directories in the trees it removes', () => {
  it.skipIf(runningAsRoot)('archives a protected directory holding a read-only directory and keeps that mode in the archive', async () => {
    const fixture = await startTaskFixture('teardown-read-only-protected');
    const notes = path.join(fixture.repoPath, 'notes');
    await fs.mkdir(path.join(notes, 'locked'), { recursive: true });
    await fs.writeFile(path.join(notes, 'todo.md'), 'todo\n');
    await fs.writeFile(path.join(notes, 'locked', 'x'), 'locked content\n');
    await fs.chmod(path.join(notes, 'locked'), 0o555);
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    try {
      expect(repoPlan(await endTask(fixture.root, fixture.taskRoot, false)).archive).toEqual(['notes/']);
      const realRename = fs.rename;
      let notesAtCommit: boolean | undefined;
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (from === fixture.taskRoot) {
          notesAtCommit = existsSync(notes);
        }
        return realRename(from, to);
      });

      const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
      expect(ended).toMatchObject({ dryRun: false, archiveRoot, reclaim: { mode: 'sync', reclaimed: true } });
      expect(notesAtCommit).toBe(false);
      const archived = path.join(archiveRoot, 'protected-untracked', 'repo-a', 'notes');
      await expect(fs.readFile(path.join(archived, 'todo.md'), 'utf8')).resolves.toBe('todo\n');
      await expect(fs.readFile(path.join(archived, 'locked', 'x'), 'utf8')).resolves.toBe('locked content\n');
      expect((await fs.stat(path.join(archived, 'locked'))).mode & 0o7777).toBe(0o555);
      await expect(fs.access(fixture.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await makeDirsWritable(fixture.repoPath);
      await makeDirsWritable(rootPaths(fixture.root).archive);
    }
  });

  it.skipIf(runningAsRoot)('reclaims a task root holding a discarded read-only directory with --reclaim-sync', async () => {
    const fixture = await startTaskFixture('teardown-read-only-discarded');
    const locked = path.join(fixture.repoPath, 'node_modules', 'pkg', 'locked');
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(path.join(locked, 'index.js'), 'module.exports = 1;\n');
    await fs.chmod(locked, 0o555);
    try {
      expect(repoPlan(await endTask(fixture.root, fixture.taskRoot, false))).toMatchObject({ archive: [], delete: ['node_modules/'] });

      const ended = (await endTask(fixture.root, fixture.taskRoot, true, { reclaim: 'sync' })) as {
        reclaim: { mode: string; sentinel: string; reclaimed: boolean };
      };
      expect(ended.reclaim).toEqual({ mode: 'sync', sentinel: startingWith(`${fixture.taskRoot}.terminating-`), reclaimed: true });
      await expect(fs.access(ended.reclaim.sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(fixture.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(terminatingEntries(rootPaths(fixture.root).tasks)).toEqual([]);
    } finally {
      await makeDirsWritable(rootPaths(fixture.root).tasks);
    }
  });
});

describe('end --execute when an archive for the task already exists', () => {
  it('refuses before staging and leaves the existing archive, the repos, and the task untouched', async () => {
    const fixture = await startTaskFixture('teardown-archive-exists');
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    await fs.mkdir(archiveRoot, { recursive: true });
    await fs.writeFile(path.join(archiveRoot, 'marker.txt'), 'left by an interrupted run\n');

    await expect(endTask(fixture.root, fixture.taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has protected untracked files.'
    });
    const error = await caughtError(endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: archiveExistsMessage, hint: archiveExistsHint });
    expect(error.details).toEqual({ archiveRoot });
    expectEndErrorSchemaValid('end refused because the archive exists', error);

    await expect(fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
    expect(await archiveEntries(fixture.root)).toEqual([fixture.taskId]);
    expect(readdirSync(archiveRoot)).toEqual(['marker.txt']);
    await expect(fs.readFile(path.join(archiveRoot, 'marker.txt'), 'utf8')).resolves.toBe('left by an interrupted run\n');
    await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    expect(terminatingEntries(rootPaths(fixture.root).tasks)).toEqual([]);
  });
});

describe('end --execute when an earlier run left protected files in a staging directory', () => {
  it('refuses until the stranded files are copied back and gc removes the staging directory', async () => {
    const fixture = await startTaskFixture('teardown-stranded-staging');
    const archive = rootPaths(fixture.root).archive;
    const stranded = path.join(archive, `${fixture.taskId}.terminating-1700000000000-deadbeef`);
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');
    await fs.mkdir(path.join(stranded, 'protected-untracked', 'repo-a'), { recursive: true });
    await fs.rename(path.join(fixture.repoPath, '.env.local'), path.join(stranded, 'protected-untracked', 'repo-a', '.env.local'));
    await fs.writeFile(path.join(fixture.repoPath, 'later.patch'), 'patch\n');
    const options = { archiveUntracked: true, reclaim: 'sync' as const };

    await expect(endTask(fixture.root, fixture.taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has protected untracked files.'
    });
    const error = await caughtError(endTask(fixture.root, fixture.taskRoot, true, options));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: strandedMessage, hint: strandedHint });
    expect(error.details).toEqual({ staging: [stranded] });
    expectEndErrorSchemaValid('end refused because of a stranded staging directory', error);
    await expect(fs.readFile(path.join(fixture.repoPath, 'later.patch'), 'utf8')).resolves.toBe('patch\n');
    expect(await archiveEntries(fixture.root)).toEqual([path.basename(stranded)]);
    expect(await readTree(stranded)).toEqual({ 'protected-untracked/repo-a/.env.local': 'SECRET=1\n' });
    await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    expect(terminatingEntries(rootPaths(fixture.root).tasks)).toEqual([]);

    await fs.copyFile(path.join(stranded, 'protected-untracked', 'repo-a', '.env.local'), path.join(fixture.repoPath, '.env.local'));
    const gc = await runCli(['--root', fixture.root, '--json', 'gc']);
    expect(gc.exitCode).toBe(0);
    expect((JSON.parse(gc.stdout) as { data: { reaped: string[] } }).data.reaped).toEqual([stranded]);

    const ended = await endTask(fixture.root, fixture.taskRoot, true, options);
    expect(ended).toMatchObject({ dryRun: false, archiveRoot: path.join(archive, fixture.taskId) });
    expect(await readTree(path.join(archive, fixture.taskId, 'protected-untracked', 'repo-a'))).toEqual({
      '.env.local': 'SECRET=1\n',
      'later.patch': 'patch\n'
    });
    await expect(fs.access(fixture.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('lists every stranded staging directory of the task in sorted order', async () => {
    const fixture = await startTaskFixture('teardown-stranded-twice');
    const archive = rootPaths(fixture.root).archive;
    const first = path.join(archive, `${fixture.taskId}.terminating-1700000000001-aaaaaaaa`);
    const second = path.join(archive, `${fixture.taskId}.terminating-1700000000002-bbbbbbbb`);
    await writeTree(first, { 'protected-untracked/repo-a/a.patch': 'a\n' });
    await writeTree(second, { 'protected-untracked/repo-a/b.patch': 'b\n' });
    // readdir order is unspecified; hand the entries over in descending order so only end's own sort yields ascending order.
    const realReaddir = fs.readdir as unknown as (target: string, options?: unknown) => Promise<string[]>;
    const readdir = vi.spyOn(fs, 'readdir').mockImplementation((async (target: string, options?: unknown) => {
      const entries = await realReaddir(target, options);
      return target === archive ? [...entries].sort().reverse() : entries;
    }) as unknown as typeof fs.readdir);

    const error = await caughtError(endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    expect(readdir).toHaveBeenCalledWith(archive);
    readdir.mockRestore();
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: strandedMessage, hint: strandedHint });
    expect(error.details).toEqual({ staging: [first, second] });
    expectEndErrorSchemaValid('end refused because of two stranded staging directories', error);
    expect((await archiveEntries(fixture.root)).sort()).toEqual([path.basename(first), path.basename(second)]);
  });

  it('ignores staging without protected files and staging of other task ids, and leaves both in place', async () => {
    const fixture = await startTaskFixture('teardown-unrelated-staging');
    const archive = rootPaths(fixture.root).archive;
    const leftovers: Record<string, Record<string, string>> = {
      [`${fixture.taskId}.terminating-1700000000000-c0ffee00`]: { 'context/current-task.md': '# leftover context\n' },
      [`${fixture.taskId}x.terminating-1700000000000-deadbeef`]: { 'protected-untracked/repo-a/.env.local': 'PREFIXED=1\n' },
      ['ffffffff.terminating-1700000000000-deadbeef']: { 'protected-untracked/repo-a/.env.local': 'OTHER=1\n' }
    };
    for (const [name, files] of Object.entries(leftovers)) {
      await writeTree(path.join(archive, name), files);
    }
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');

    const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    expect(ended).toMatchObject({ dryRun: false, archiveRoot: path.join(archive, fixture.taskId) });
    await expect(fs.readFile(path.join(archive, fixture.taskId, 'protected-untracked', 'repo-a', '.env.local'), 'utf8')).resolves.toBe(
      'SECRET=1\n'
    );
    for (const [name, files] of Object.entries(leftovers)) {
      expect(await readTree(path.join(archive, name))).toEqual(files);
    }
  });

  it('ends the task and creates archive/<id>/ when archive/ does not exist yet', async () => {
    const fixture = await startTaskFixture('teardown-no-archive-dir');
    const archive = rootPaths(fixture.root).archive;
    await fs.rm(archive, { recursive: true, force: true });
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');

    const ended = await endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    expect(ended).toMatchObject({ dryRun: false, archiveRoot: path.join(archive, fixture.taskId) });
    expect((await archiveEntries(fixture.root)).sort()).toEqual([fixture.taskId, 'index.jsonl'].sort());
    await expect(fs.readFile(path.join(archive, fixture.taskId, 'protected-untracked', 'repo-a', '.env.local'), 'utf8')).resolves.toBe(
      'SECRET=1\n'
    );
  });

  it('reports an existing archive before a stranded staging directory', async () => {
    const fixture = await startTaskFixture('teardown-archive-and-staging');
    const archive = rootPaths(fixture.root).archive;
    const archiveRoot = path.join(archive, fixture.taskId);
    const stranded = path.join(archive, `${fixture.taskId}.terminating-1700000000000-deadbeef`);
    await writeTree(archiveRoot, { 'marker.txt': 'archived\n' });
    await writeTree(stranded, { 'protected-untracked/repo-a/.env.local': 'SECRET=1\n' });

    const error = await caughtError(endTask(fixture.root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: archiveExistsMessage, hint: archiveExistsHint });
    expect(error.details).toEqual({ archiveRoot });
    expect((await archiveEntries(fixture.root)).sort()).toEqual([fixture.taskId, path.basename(stranded)].sort());
    expect(await readTree(archiveRoot)).toEqual({ 'marker.txt': 'archived\n' });
    expect(await readTree(stranded)).toEqual({ 'protected-untracked/repo-a/.env.local': 'SECRET=1\n' });
  });
});

describe('end --execute when a final rename fails', () => {
  it('puts moved files back and removes archive/<id> with its bundle when renaming the task root fails', async () => {
    const fixture = await startTaskFixture('teardown-task-rename-fails');
    await fs.writeFile(path.join(fixture.repoPath, 'feature.txt'), 'feature\n');
    const sha = commitAll(fixture.repoPath, 'unpushed feature');
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');
    await fs.mkdir(path.join(fixture.repoPath, 'notes'));
    await fs.writeFile(path.join(fixture.repoPath, 'notes', 'todo.md'), 'todo\n');
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    const stagingPrefix = `${archiveRoot}.terminating-`;
    const options = { archiveUntracked: true, archiveUnpushed: true, reclaim: 'sync' as const };
    const injected = 'injected failure renaming the task root';
    let atFailure: Record<string, boolean> = {};
    const renames = failRenameOnce(
      (from) => from === fixture.taskRoot,
      injected,
      () => {
        atFailure = {
          bundle: existsSync(path.join(archiveRoot, 'unpushed', 'repo-a.bundle')),
          archivedEnv: existsSync(path.join(archiveRoot, 'protected-untracked', 'repo-a', '.env.local')),
          envInRepo: existsSync(path.join(fixture.repoPath, '.env.local')),
          notesInRepo: existsSync(path.join(fixture.repoPath, 'notes'))
        };
      }
    );

    const error = await caughtError(endTask(fixture.root, fixture.taskRoot, true, options));
    expect(renames.filter(([from]) => from === fixture.taskRoot || from.startsWith(stagingPrefix))).toEqual([
      [startingWith(stagingPrefix), archiveRoot],
      [fixture.taskRoot, startingWith(`${fixture.taskRoot}.terminating-`)]
    ]);
    expect(atFailure).toEqual({ bundle: true, archivedEnv: true, envInRepo: false, notesInRepo: false });
    await expectFinishFailedAndRolledBack(fixture, error, injected);
    await expect(fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
    await expect(fs.readFile(path.join(fixture.repoPath, 'notes', 'todo.md'), 'utf8')).resolves.toBe('todo\n');

    vi.restoreAllMocks();
    const retried = await endTask(fixture.root, fixture.taskRoot, true, options);
    const bundle = path.join(archiveRoot, 'unpushed', 'repo-a.bundle');
    expect(retried).toMatchObject({
      dryRun: false,
      archiveRoot,
      reclaim: { mode: 'sync', reclaimed: true },
      unpushedBundles: [{ repo: 'repo-a', bundle, commits: [sha] }]
    });
    expect(existsSync(bundle)).toBe(true);
    await expect(fs.readFile(path.join(archiveRoot, 'protected-untracked', 'repo-a', '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
    await expect(fs.readFile(path.join(archiveRoot, 'protected-untracked', 'repo-a', 'notes', 'todo.md'), 'utf8')).resolves.toBe('todo\n');
    await expect(fs.access(fixture.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('puts moved files back and removes the staging copy when moving it to archive/<id> fails', async () => {
    const fixture = await startTaskFixture('teardown-archive-rename-fails');
    await fs.writeFile(path.join(fixture.repoPath, '.env.local'), 'SECRET=1\n');
    const archiveRoot = path.join(rootPaths(fixture.root).archive, fixture.taskId);
    const stagingPrefix = `${archiveRoot}.terminating-`;
    const options = { archiveUntracked: true, reclaim: 'sync' as const };
    const injected = 'injected failure moving the staged archive into place';
    let atFailure: Record<string, boolean> = {};
    const renames = failRenameOnce(
      (from) => from.startsWith(stagingPrefix),
      injected,
      (staging) => {
        atFailure = {
          stagedEnv: existsSync(path.join(staging, 'protected-untracked', 'repo-a', '.env.local')),
          envInRepo: existsSync(path.join(fixture.repoPath, '.env.local')),
          archiveRoot: existsSync(archiveRoot)
        };
      }
    );

    const error = await caughtError(endTask(fixture.root, fixture.taskRoot, true, options));
    expect(renames.filter(([from]) => from === fixture.taskRoot || from.startsWith(stagingPrefix))).toEqual([
      [startingWith(stagingPrefix), archiveRoot]
    ]);
    expect(atFailure).toEqual({ stagedEnv: true, envInRepo: false, archiveRoot: false });
    await expectFinishFailedAndRolledBack(fixture, error, injected);
    await expect(fs.readFile(path.join(fixture.repoPath, '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');

    vi.restoreAllMocks();
    const retried = await endTask(fixture.root, fixture.taskRoot, true, options);
    expect(retried).toMatchObject({ dryRun: false, archiveRoot, reclaim: { mode: 'sync', reclaimed: true }, unpushedBundles: [] });
    await expect(fs.readFile(path.join(archiveRoot, 'protected-untracked', 'repo-a', '.env.local'), 'utf8')).resolves.toBe('SECRET=1\n');
    await expect(fs.access(fixture.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
