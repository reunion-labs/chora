import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { publishHookOperation } from './hooks-operation-store.js';
import { newHookId } from './hooks-store.js';
import { createProgram, runCli as runCliEntrypoint } from './index.js';
import { readManifest } from './manifest.js';
import { git } from './shell.js';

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

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Runs Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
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

interface CliTask {
  root: string;
  taskRoot: string;
  taskName: string;
  runsDir: string;
}

async function startCliTask(slug: string): Promise<CliTask> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-runs-root-'));
  const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-runs-src-'));
  await makeSourceRepo(sources, 'repo-a');
  await makeSourceRepo(sources, 'repo-b');
  expect((await runCli(['--root', root, '--json', 'init'])).exitCode).toBe(0);
  expect((await runCli(['--root', root, '--json', 'repo', 'scan', sources, '--write'])).exitCode).toBe(0);
  const started = await runCli(['--root', root, '--json', 'start', slug, '--repo', 'repo-a', '--deps', 'off', '--no-refresh-local']);
  expect(started).toMatchObject({ exitCode: 0, stderr: '' });
  const taskRoot = JSON.parse(started.stdout).data.taskRoot as string;
  return { root, taskRoot, taskName: path.basename(taskRoot), runsDir: path.join(taskRoot, 'context', 'runs') };
}

interface RunIndexLine {
  loggedAt: string;
  command: string;
  ok: boolean;
  error: { code: string; message: string } | null;
  dir: string;
}

async function snapshotRuns(runsDir: string): Promise<{ entries: string[]; index: string }> {
  return {
    entries: (await fs.readdir(runsDir)).sort(),
    index: await fs.readFile(path.join(runsDir, 'index.jsonl'), 'utf8')
  };
}

// Every index line must validate, point at a run directory in the same runs
// folder, and agree with that directory's command-result.json.
async function readConsistentRunIndex(runsDir: string): Promise<RunIndexLine[]> {
  const text = await fs.readFile(path.join(runsDir, 'index.jsonl'), 'utf8');
  expect(text.endsWith('\n')).toBe(true);
  const lines = text
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as RunIndexLine);
  const runDirs = (await fs.readdir(runsDir)).filter((name) => name !== 'index.jsonl').sort();
  expect(lines.map((line) => line.dir).sort()).toEqual(runDirs);
  for (const line of lines) {
    expectSchemaValid('run-index-entry.schema.json', `run index line ${line.dir}`, line);
    expect(line.dir).toMatch(new RegExp(`^chora-${line.command.replace(/ /g, '-')}-\\d+$`));
    const result = JSON.parse(await fs.readFile(path.join(runsDir, line.dir, 'command-result.json'), 'utf8'));
    expectSchemaValid('command-result.schema.json', `command-result.json in ${line.dir}`, result);
    expect(result).toMatchObject({ ok: line.ok, command: line.command, loggedAt: line.loggedAt });
    expect(path.basename(result.logDir)).toBe(line.dir);
    expect(line.error).toEqual(result.ok ? null : { code: result.error.code, message: result.error.message });
  }
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('task run logs', () => {
  it('records start in context/runs/index.jsonl and keeps read-only commands out of the task', async () => {
    const task = await startCliTask('runs-read-only');
    const startLines = await readConsistentRunIndex(task.runsDir);
    expect(startLines).toEqual([{ loggedAt: expect.any(String), command: 'start', ok: true, error: null, dir: expect.any(String) }]);
    const before = await snapshotRuns(task.runsDir);

    const readOnly: Array<{ args: string[]; exitCode: number }> = [
      { args: ['status', task.taskName], exitCode: 0 },
      { args: ['deps', 'status', task.taskName], exitCode: 1 },
      { args: ['deps', 'wait', task.taskName, '--timeout', '0'], exitCode: 1 },
      { args: ['locate', task.taskName], exitCode: 0 },
      { args: ['doctor', task.taskName], exitCode: 0 },
      { args: ['doctor', task.taskName, '--repair', '--dry-run'], exitCode: 0 },
      { args: ['doctor', task.taskName, '--execute'], exitCode: 1 },
      { args: ['doctor', task.taskName, '--repair', '--dry-run', '--execute'], exitCode: 1 },
      { args: ['end', task.taskName], exitCode: 0 },
      { args: ['end', task.taskName, '--dry-run'], exitCode: 0 },
      { args: ['end', task.taskName, '--dry-run', '--execute'], exitCode: 1 }
    ];
    for (const command of readOnly) {
      const result = await runCli(['--root', task.root, '--json', ...command.args]);
      expect({ args: command.args, exitCode: result.exitCode }).toEqual(command);
    }

    // Failures of read-only commands are not logged either.
    const repoPath = path.join(task.taskRoot, 'repos', 'repo-a');
    git(['checkout', '--quiet', '-b', 'runs-drift'], repoPath);
    const failedDoctor = await runCli(['--root', task.root, '--json', 'doctor', task.taskName]);
    expect(failedDoctor.exitCode).toBe(1);
    expect(JSON.parse(failedDoctor.stderr).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Task doctor failed.' });

    expect(await snapshotRuns(task.runsDir)).toEqual(before);
  }, 60_000);

  it('logs doctor --repair --execute and add-repo, including failures, as ordered index lines', async () => {
    const task = await startCliTask('runs-mutating');
    const agentsPath = path.join(task.taskRoot, 'AGENTS.md');
    const generated = await fs.readFile(agentsPath, 'utf8');
    await fs.writeFile(agentsPath, `${generated}\nlocal drift\n`);
    const repaired = await runCli(['--root', task.root, '--json', 'doctor', task.taskName, '--repair', '--execute']);
    expect(repaired.exitCode).toBe(0);
    await expect(fs.readFile(agentsPath, 'utf8')).resolves.toBe(generated);

    const unknown = await runCli(['--root', task.root, '--json', 'add-repo', task.taskName, '--repo', 'missing-repo', '--deps', 'off']);
    expect(unknown.exitCode).not.toBe(0);
    const unknownError = JSON.parse(unknown.stderr).error as { code: string; message: string };

    const added = await runCli(['--root', task.root, '--json', 'add-repo', task.taskName, '--repo', 'repo-b', '--deps', 'off', '--no-refresh-local']);
    expect(added).toMatchObject({ exitCode: 0, stderr: '' });

    git(['checkout', '--quiet', '-b', 'runs-drift'], path.join(task.taskRoot, 'repos', 'repo-a'));
    const unrepairable = await runCli(['--root', task.root, '--json', 'doctor', task.taskName, '--repair', '--execute']);
    expect(unrepairable.exitCode).toBe(1);

    const lines = await readConsistentRunIndex(task.runsDir);
    expect(lines.map(({ command, ok, error }) => ({ command, ok, error }))).toEqual([
      { command: 'start', ok: true, error: null },
      { command: 'doctor', ok: true, error: null },
      { command: 'add-repo', ok: false, error: { code: unknownError.code, message: unknownError.message } },
      { command: 'add-repo', ok: true, error: null },
      { command: 'doctor', ok: false, error: { code: 'VALIDATION_ERROR', message: 'Task doctor failed.' } }
    ]);
    const timestamps = lines.map((line) => Date.parse(line.loggedAt));
    expect(timestamps).toEqual([...timestamps].sort((left, right) => left - right));
  }, 60_000);

  it('writes nothing into the task when another lifecycle operation still owns it', async () => {
    const task = await startCliTask('runs-owned');
    const before = await snapshotRuns(task.runsDir);
    const manifest = await readManifest(task.taskRoot);
    const addRepo = () => runCli(['--root', task.root, '--json', 'add-repo', task.taskName, '--repo', 'repo-b', '--no-refresh-local']);
    const end = () => runCli(['--root', task.root, '--json', 'end', task.taskName, '--execute', '--reclaim-sync']);

    // Another lifecycle command is still running and holds the operation lock.
    const release = await acquireHookWorkspaceLock(task.root, `operation:${manifest.task.slug}`, task.taskRoot);
    try {
      for (const command of [addRepo, end]) {
        const locked = await command();
        expect(locked.exitCode).toBe(2);
        expect(JSON.parse(locked.stderr).error).toMatchObject({
          code: 'BLOCKING_STATE',
          message: 'Workspace Hook execution or teardown is locked.',
          details: { taskId: `operation:${manifest.task.slug}` }
        });
      }
    } finally {
      await release();
    }
    expect(await snapshotRuns(task.runsDir)).toEqual(before);

    // Its operation record is still unfinished after the lock is released.
    const now = new Date().toISOString();
    await publishHookOperation(task.root, { schemaVersion: 1, id: newHookId(), kind: 'destroy', taskRoot: task.taskRoot, manifest, input: {},
      status: 'running', phase: 'mutation', events: {}, result: null, failure: null, pid: process.pid, createdAt: now, updatedAt: now });
    for (const command of [addRepo, end]) {
      const refused = await command();
      expect(refused.exitCode).toBe(2);
      expect(JSON.parse(refused.stderr).error).toMatchObject({
        code: 'BLOCKING_STATE',
        message: 'A lifecycle operation still owns this workspace.',
        details: { status: 'running', phase: 'mutation', taskRoot: task.taskRoot, operationId: expect.any(String) }
      });
    }
    expect(await snapshotRuns(task.runsDir)).toEqual(before);
  }, 60_000);

  it('writes only command-result.json to an explicit --log-dir, for read-only and mutating commands alike', async () => {
    const task = await startCliTask('runs-log-dir');
    const before = await snapshotRuns(task.runsDir);
    const logParent = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-runs-log-dir-'));

    const cases: Array<{ name: string; args: string[]; schema: string }> = [
      { name: 'status', args: ['status', task.taskName], schema: 'command-result.schema.json' },
      { name: 'end-dry-run', args: ['end', task.taskName, '--dry-run'], schema: 'end-result.schema.json' },
      {
        name: 'add-repo',
        args: ['add-repo', task.taskName, '--repo', 'repo-b', '--deps', 'off', '--no-refresh-local'],
        schema: 'command-result.schema.json'
      }
    ];
    for (const entry of cases) {
      const logDir = path.join(logParent, entry.name);
      const result = await runCli(['--root', task.root, '--json', '--log-dir', logDir, ...entry.args]);
      expect(result.exitCode).toBe(0);
      expect(await fs.readdir(logDir)).toEqual(['command-result.json']);
      const logged = JSON.parse(await fs.readFile(path.join(logDir, 'command-result.json'), 'utf8'));
      expect(logged).toMatchObject({ ok: true, logDir, loggedAt: expect.any(String), data: JSON.parse(result.stdout).data });
      expectSchemaValid(entry.schema, `--log-dir result for ${entry.name}`, logged);
    }

    expect(await snapshotRuns(task.runsDir)).toEqual(before);
    await expect(readManifest(task.taskRoot)).resolves.toMatchObject({ repos: { 'repo-b': expect.any(Object) } });
  }, 60_000);

  it('logs a refused end --execute into the task and a completed one into the archive', async () => {
    const endCommand = createProgram().commands.find((command) => command.name() === 'end');
    expect(endCommand?.options.find((option) => option.long === '--archive-unpushed')?.description).toBe(
      'save commits that no remote-tracking branch contains as Git bundles in the archive'
    );
    const task = await startCliTask('runs-end');
    const manifest = await readManifest(task.taskRoot);
    const repoPath = path.join(task.taskRoot, 'repos', 'repo-a');
    await fs.writeFile(path.join(repoPath, 'work.txt'), 'work\n');
    git(['add', 'work.txt'], repoPath);
    git(['-c', 'user.email=test@example.local', '-c', 'user.name=Chora Runs Test', 'commit', '--quiet', '-m', 'unpushed work'], repoPath);
    const sha = git(['rev-parse', 'HEAD'], repoPath).stdout.trim();

    const refused = await runCli(['--root', task.root, '--json', 'end', task.taskName, '--execute', '--reclaim-sync']);
    expect(refused.exitCode).toBe(2);
    const refusedEnvelope = JSON.parse(refused.stderr);
    expectSchemaValid('command-result.schema.json', 'refused end envelope', refusedEnvelope);
    expect(refusedEnvelope.error).toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has commits that no remote-tracking branch contains.',
      details: { plan: { 'repo-a': { unpushed: [{ sha, subject: 'unpushed work' }] } } }
    });
    expect((await readConsistentRunIndex(task.runsDir)).map(({ command, error }) => ({ command, error }))).toEqual([
      { command: 'start', error: null },
      { command: 'end', error: { code: 'BLOCKING_STATE', message: 'Task has commits that no remote-tracking branch contains.' } }
    ]);

    const ended = await runCli(['--root', task.root, '--json', 'end', task.taskName, '--execute', '--archive-unpushed', '--reclaim-sync']);
    expect(ended).toMatchObject({ exitCode: 0, stderr: '' });
    const envelope = JSON.parse(ended.stdout);
    expectSchemaValid('end-result.schema.json', 'end --execute --archive-unpushed stdout envelope', envelope);
    const archiveRoot = path.join(task.root, 'archive', manifest.task.id);
    const bundle = path.join(archiveRoot, 'unpushed', 'repo-a.bundle');
    expect(envelope.data).toMatchObject({
      archiveRoot,
      archiveIndex: path.join(task.root, 'archive', 'index.jsonl'),
      unpushedBundles: [{ repo: 'repo-a', bundle, commits: [sha] }]
    });
    await expect(fs.stat(bundle)).resolves.toMatchObject({ size: expect.any(Number) });
    await expect(fs.access(task.taskRoot)).rejects.toBeTruthy();

    const archivedRuns = path.join(archiveRoot, 'context', 'runs');
    const archivedLines = await readConsistentRunIndex(archivedRuns);
    expect(archivedLines.map(({ command, ok }) => ({ command, ok }))).toEqual([
      { command: 'start', ok: true },
      { command: 'end', ok: false },
      { command: 'end', ok: true }
    ]);
    const endLog = JSON.parse(await fs.readFile(path.join(archivedRuns, archivedLines[2].dir, 'command-result.json'), 'utf8'));
    expect(endLog).toMatchObject({ logDir: path.join(archivedRuns, archivedLines[2].dir), data: envelope.data });
    expectSchemaValid('end-result.schema.json', 'archived end command-result.json', endLog);

    const archiveIndex = (await fs.readFile(path.join(task.root, 'archive', 'index.jsonl'), 'utf8')).trimEnd().split('\n');
    expect(archiveIndex).toHaveLength(1);
    const archiveEntry = JSON.parse(archiveIndex[0]);
    expect(archiveEntry).toMatchObject({ id: manifest.task.id, slug: 'runs-end', workspaceName: null, archiveRoot, repos: ['repo-a'] });
    expectSchemaValid('archive-index-entry.schema.json', 'archive index line written by the CLI', archiveEntry);
  }, 60_000);
});
