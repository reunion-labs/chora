import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { addReposToTask, startTask } from './task.js';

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

const WITH_REPOS_LINE = '- Work only inside this task workspace; business repositories are listed in `AGENTS.md`.';
const WITHOUT_REPOS_LINE =
  '- Work only inside this task workspace; it has no business repositories. Keep Prompt/configuration drafts, research notes, and configuration under the task root or `context/`; do not run repository commands against imagined repositories.';

let base = '';
let root = '';
let sources = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remove-cli-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  const gitconfig = path.join(base, 'user.gitconfig');
  await fs.writeFile(gitconfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  for (const name of ['repo-a', 'repo-b']) {
    const repo = path.join(sources, name);
    await fs.mkdir(repo, { recursive: true });
    await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
    git(['init', '-q', '-b', 'main'], repo);
    git(['add', '-A'], repo);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], repo);
  }
  await scanRepos(root, sources, true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string; out: any; err: any }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let code = 0;
  await runCliEntrypoint(['node', 'chora', '--root', root, ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => {
      code = value;
    }
  });
  const out = stdout.join('\n');
  const err = stderr.join('\n');
  const parse = (text: string) => {
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  };
  return { code, stdout: out, stderr: err, out: parse(out), err: parse(err) };
}

async function startWith(slug: string, repos: string[]): Promise<string> {
  const started = await startTask(root, slug, repos, { goal: 'CLI' }, { deps: 'off', refreshLocal: false });
  return started.taskRoot as string;
}

const runLogs = async (taskRoot: string, command: string): Promise<string[]> =>
  (await fs.readdir(path.join(taskRoot, 'context', 'runs')).catch(() => [] as string[])).filter((name) => name.startsWith(`chora-${command}-`));

describe('remove-repo and restore-repo through the CLI', () => {
  it('prints schema-valid JSON for a dry run (no run log), an execution and a no-op, and logs executions into the task', async () => {
    const taskRoot = await startWith('cli-remove', ['repo-a', 'repo-b']);

    const dry = await cli('--json', 'remove-repo', 'cli-remove', '--repo', 'repo-a', '--dry-run');
    expect(dry.code).toBe(0);
    expectSchemaValid('remove-repo-result.schema.json', 'cli dry run', dry.out);
    expect(dry.out.data).toMatchObject({ dryRun: true, removedRepos: ['repo-a'], hasBlock: false });
    expect(await runLogs(taskRoot, 'remove-repo')).toEqual([]);
    expect(existsSync(path.join(taskRoot, 'repos', 'repo-a'))).toBe(true);

    const removed = await cli('--json', 'remove-repo', 'cli-remove', '--repo', 'repo-a');
    expect(removed.code).toBe(0);
    expectSchemaValid('remove-repo-result.schema.json', 'cli remove', removed.out);
    expect(removed.out.data).toMatchObject({ dryRun: false, removedRepos: ['repo-a'], repos: ['repo-b'] });
    expect(await runLogs(taskRoot, 'remove-repo')).toHaveLength(1);

    const again = await cli('--json', 'remove-repo', 'cli-remove', '--repo', 'repo-a');
    expect(again.code).toBe(0);
    expect(again.out.data).toMatchObject({ removedRepos: [], alreadyRemovedRepos: ['repo-a'] });

    const restoreDry = await cli('--json', 'restore-repo', 'cli-remove', '--repo', 'repo-a', '--dry-run');
    expect(restoreDry.code).toBe(0);
    expectSchemaValid('restore-repo-result.schema.json', 'cli restore dry run', restoreDry.out);
    expect(await runLogs(taskRoot, 'restore-repo')).toEqual([]);

    const restored = await cli('--json', 'restore-repo', 'cli-remove', '--repo', 'repo-a');
    expect(restored.code).toBe(0);
    expectSchemaValid('restore-repo-result.schema.json', 'cli restore', restored.out);
    expect(restored.out.data).toMatchObject({ restoredRepos: ['repo-a'], repos: ['repo-b', 'repo-a'] });
    expect(await runLogs(taskRoot, 'restore-repo')).toHaveLength(1);
    expect(existsSync(path.join(taskRoot, 'repos', 'repo-a', 'README.md'))).toBe(true);
  });

  it('restores a named point through --restore-point', async () => {
    const taskRoot = await startWith('cli-point', ['repo-a']);
    await cli('--json', 'remove-repo', 'cli-point', '--repo', 'repo-a');
    const points = path.join(taskRoot, 'context', 'restore-points', 'repo-a');
    const [id] = await fs.readdir(points);

    const unknown = await cli('--json', 'restore-repo', 'cli-point', '--repo', 'repo-a', '--restore-point', '20200101T000000000Z-00000000');
    expect(unknown.code).toBe(1);
    expect(unknown.err.error).toMatchObject({ code: 'VALIDATION_ERROR' });
    const noRepo = await cli('--json', 'restore-repo', 'cli-point', '--restore-point', id);
    expect(noRepo.code).toBe(3);
    expect(noRepo.err.error.code).toBe('CONFIG_ERROR');
    const twoRepos = await cli('--json', 'restore-repo', 'cli-point', '--repo', 'repo-a', '--repo', 'repo-b', '--restore-point', id);
    expect(twoRepos.code).toBe(3);

    const dry = await cli('--json', 'restore-repo', 'cli-point', '--repo', 'repo-a', '--restore-point', id, '--dry-run');
    expect(dry.out.data.plan['repo-a'].restorePointId).toBe(id);
    const done = await cli('--json', 'restore-repo', 'cli-point', '--repo', 'repo-a', '--restore-point', id);
    expect(done.code).toBe(0);
    expect(done.out.data.restorePoints['repo-a']).toMatchObject({ id, state: 'restored' });
  });

  it('exits 3 with a CONFIG_ERROR envelope when --repo is missing, and logs it into the task', async () => {
    const taskRoot = await startWith('cli-missing-repo', ['repo-a']);
    for (const command of ['remove-repo', 'restore-repo']) {
      const result = await cli('--json', command, 'cli-missing-repo');
      expect(result.code).toBe(3);
      expectSchemaValid('command-result.schema.json', `${command} missing --repo`, result.err);
      expect(result.err).toMatchObject({ ok: false, command, error: { code: 'CONFIG_ERROR', message: `At least one --repo is required for ${command}.` } });
      expect(await runLogs(taskRoot, command)).toHaveLength(1);
    }
    // Without --json the error is printed as text.
    const text = await cli('remove-repo', 'cli-missing-repo');
    expect(text.code).toBe(3);
    expect(text.stderr).toContain('CONFIG_ERROR: At least one --repo is required for remove-repo.');
  });

  it('exits 2 for a blocked removal and keeps the plan in the error details', async () => {
    const taskRoot = await startWith('cli-blocked', ['repo-a']);
    await fs.writeFile(path.join(taskRoot, 'repos', 'repo-a', 'todo.txt'), 'todo\n');
    const blocked = await cli('--json', 'remove-repo', 'cli-blocked', '--repo', 'repo-a');
    expect(blocked.code).toBe(2);
    expectSchemaValid('command-result.schema.json', 'blocked remove', blocked.err);
    expect(blocked.err.error).toMatchObject({ code: 'BLOCKING_STATE', details: { hasBlock: true, requiresForce: true } });
    expect(blocked.err.error.details.plan['repo-a'].blockers).toEqual([{ reason: 'untracked-files', forceable: true, count: 1 }]);

    const forced = await cli('--json', 'remove-repo', 'cli-blocked', '--repo', 'repo-a', '--force');
    expect(forced.code).toBe(0);
    expect(forced.out.data).toMatchObject({ force: true, removedRepos: ['repo-a'] });
  });

  it('exits 1 for an unknown repo and for an unknown task', async () => {
    await startWith('cli-unknown', ['repo-a']);
    const unknownRepo = await cli('--json', 'remove-repo', 'cli-unknown', '--repo', 'repo-zzz');
    expect(unknownRepo.code).toBe(1);
    expect(unknownRepo.err.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { repo: 'repo-zzz' } });
    const noTask = await cli('--json', 'restore-repo', 'no-such-task', '--repo', 'repo-a');
    expect(noTask.code).toBe(3);
    expect(noTask.err.error.code).toBe('CONFIG_ERROR');
  });
});

describe('the default Constraints line of current-task.md', () => {
  const currentTask = (taskRoot: string) => fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8');
  const count = (text: string, line: string) => text.split('\n').filter((item) => item === line).length;

  it('follows the repositories of the workspace in both directions and leaves the rest of the file alone', async () => {
    const taskRoot = await startWith('line-sync', ['repo-a', 'repo-b']);
    await fs.appendFile(path.join(taskRoot, 'context', 'current-task.md'), '\nUser note that must survive.\n');
    const initial = await currentTask(taskRoot);
    expect(count(initial, WITH_REPOS_LINE)).toBe(1);

    // Removing one of two repos changes nothing.
    await cli('--json', 'remove-repo', 'line-sync', '--repo', 'repo-b');
    expect(await currentTask(taskRoot)).toBe(initial);

    // Removing the last one swaps the line.
    await cli('--json', 'remove-repo', 'line-sync', '--repo', 'repo-a');
    const free = await currentTask(taskRoot);
    expect(count(free, WITHOUT_REPOS_LINE)).toBe(1);
    expect(count(free, WITH_REPOS_LINE)).toBe(0);
    expect(free).toBe(initial.replace(WITH_REPOS_LINE, WITHOUT_REPOS_LINE));
    expect(free).toContain('User note that must survive.');

    // A second render does not change it.
    await cli('--json', 'remove-repo', 'line-sync', '--repo', 'repo-a');
    expect(await currentTask(taskRoot)).toBe(free);

    // Restoring a repo swaps it back; add-repo into the repo-free workspace works the same way.
    await cli('--json', 'restore-repo', 'line-sync', '--repo', 'repo-a');
    expect(await currentTask(taskRoot)).toBe(initial);
    await cli('--json', 'remove-repo', 'line-sync', '--repo', 'repo-a');
    await addReposToTask(root, taskRoot, ['repo-b'], {}, { deps: 'off', refreshLocal: false });
    expect(await currentTask(taskRoot)).toBe(initial);
  });

  it('gives a task started without repositories the repository line once add-repo adds one', async () => {
    const started = await startTask(root, 'line-add', [], { goal: 'Prompt' }, {});
    const taskRoot = started.taskRoot as string;
    expect(count(await currentTask(taskRoot), WITHOUT_REPOS_LINE)).toBe(1);
    await addReposToTask(root, taskRoot, ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const text = await currentTask(taskRoot);
    expect(count(text, WITH_REPOS_LINE)).toBe(1);
    expect(count(text, WITHOUT_REPOS_LINE)).toBe(0);
  });

  it('never touches a line the user changed, nor a default line that appears more than once', async () => {
    const taskRoot = await startWith('line-user', ['repo-a']);
    const file = path.join(taskRoot, 'context', 'current-task.md');
    const edited = (await currentTask(taskRoot)).replace(WITH_REPOS_LINE, `${WITH_REPOS_LINE} Plus my own rule.`);
    await fs.writeFile(file, edited);
    await cli('--json', 'remove-repo', 'line-user', '--repo', 'repo-a');
    expect(await currentTask(taskRoot)).toBe(edited);

    await cli('--json', 'restore-repo', 'line-user', '--repo', 'repo-a');
    const twice = `${await currentTask(taskRoot)}\n${WITH_REPOS_LINE}\n`;
    await fs.writeFile(file, twice.replace(`${WITH_REPOS_LINE} Plus my own rule.`, WITH_REPOS_LINE));
    const before = await currentTask(taskRoot);
    expect(count(before, WITH_REPOS_LINE)).toBe(2);
    await cli('--json', 'remove-repo', 'line-user', '--repo', 'repo-a');
    expect(await currentTask(taskRoot)).toBe(before);
    expect(Object.keys((await readManifest(taskRoot)).repos)).toEqual([]);
  });
});
