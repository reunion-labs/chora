import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CliError } from './errors.js';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { rootPaths } from './paths.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { startTask } from './task.js';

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

const NOTE_PATTERN =
  /## Current State\n\n<!-- chora:start-failure -->\n- Workspace creation failed at (\S+): ([A-Z_]+) — (.+)\n- Repos may be missing\. Re-run `chora start` with the same slug and repos to resume; this note is removed when start succeeds\.\n<!-- \/chora:start-failure -->\n\n<!-- Rewrite in place as work moves/;

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Start Failure Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

async function makeRoot(): Promise<{ root: string; source: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-start-failure-root-'));
  const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-start-failure-src-'));
  await initRoot(root);
  const source = await makeSourceRepo(sources, 'repo-a');
  await scanRepos(root, sources, true);
  return { root, source };
}

async function runCli(
  args: string[],
  entrypoint: typeof runCliEntrypoint = runCliEntrypoint
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await entrypoint(['node', 'chora', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => {
      exitCode = value;
    }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (error: unknown) => error
  );
}

async function readRunIndex(taskRoot: string): Promise<Array<Record<string, unknown>>> {
  const text = await fs.readFile(path.join(taskRoot, 'context', 'runs', 'index.jsonl'), 'utf8');
  return text
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function taskDirs(root: string): Promise<string[]> {
  return fs.readdir(rootPaths(root).tasks).catch(() => []);
}

const startOptions = { deps: 'off', refreshLocal: false } as const;

// Every failed start is a failed lifecycle operation: its error names the
// operation and reports the failure Hooks that ran.
const failureDetails = { failureHooks: expect.objectContaining({ event: 'workspace.operation.failed' }), operationId: expect.any(String) };

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('./doctor.js');
});

describe('failed start of a new task', () => {
  it('keeps the rendered workspace with its seed and a failure note, and clears the note once resume succeeds', async () => {
    const { root, source } = await makeRoot();
    const seed = { goal: 'Ship the fix', successCriteria: ['tests pass'], baseRefs: { 'repo-a': 'feature/later' } };

    const error = await caught(startTask(root, 'start-fails', ['repo-a'], seed, startOptions));
    expect(error).toBeInstanceOf(CliError);
    expect(error).toMatchObject({
      code: 'GIT_CACHE_ERROR',
      exitCode: 4,
      message: expect.stringContaining('+feature/later:'),
      details: { taskRoot: expect.any(String), command: 'git', args: expect.arrayContaining(['fetch']), status: expect.any(Number) }
    });
    const taskRoot = error.details.taskRoot as string;
    expect(path.dirname(taskRoot)).toBe(rootPaths(root).tasks);
    expect(path.basename(taskRoot)).toMatch(/^task-start-fails-/);

    await expect(fs.readFile(path.join(taskRoot, 'context', 'manifest.yaml'), 'utf8')).resolves.toContain('slug: start-fails');
    await expect(fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8')).resolves.toContain('## Record Keeping');
    await expect(fs.readFile(path.join(taskRoot, 'CLAUDE.md'), 'utf8')).resolves.toBe('@AGENTS.md\n');
    await expect(fs.readFile(path.join(taskRoot, 'context', 'notes', 'validation.md'), 'utf8')).resolves.toMatch(/^# Validation\n/);
    await expect(fs.access(path.join(taskRoot, 'repos', 'repo-a'))).rejects.toBeTruthy();

    const currentTaskPath = path.join(taskRoot, 'context', 'current-task.md');
    const failed = await fs.readFile(currentTaskPath, 'utf8');
    expect(failed).toContain('## Goal\n\nShip the fix\n');
    expect(failed).toContain('## Success Criteria\n\n- tests pass\n');
    const note = failed.match(NOTE_PATTERN);
    expect(note).not.toBeNull();
    const [, failedAt, code, message] = note as RegExpMatchArray;
    expect(new Date(failedAt).toISOString()).toBe(failedAt);
    expect({ code, message }).toEqual({ code: 'GIT_CACHE_ERROR', message: error.message });
    expect(failed.split('chora:start-failure -->')).toHaveLength(3);

    // A resumed start that fails again keeps the first note as it was.
    const again = await caught(startTask(root, 'start-fails', ['repo-a'], seed, startOptions));
    expect(again).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { taskRoot } });
    await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe(failed);

    git(['branch', 'feature/later'], source);
    const resumed = await startTask(root, 'start-fails', ['repo-a'], seed, startOptions);
    expect(resumed).toMatchObject({ taskRoot, resumed: true, doctor: { ok: true } });
    const cleared = await fs.readFile(currentTaskPath, 'utf8');
    expect(cleared).not.toContain('chora:start-failure');
    expect(cleared).toBe(failed.replace(/<!-- chora:start-failure -->[\s\S]*?<!-- \/chora:start-failure -->\n\n/, ''));
    expect(cleared).toContain('## Current State\n\n<!-- Rewrite in place as work moves');
    expect(await taskDirs(root)).toEqual([path.basename(taskRoot)]);
  }, 60_000);

  it('reports the kept taskRoot from the CLI and logs the failed and resumed start into that task', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-start-failure-cli-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-start-failure-cli-src-'));
    const source = await makeSourceRepo(sources, 'repo-a');
    expect((await runCli(['--root', root, '--json', 'init'])).exitCode).toBe(0);
    expect((await runCli(['--root', root, '--json', 'repo', 'scan', sources, '--write'])).exitCode).toBe(0);
    const startArgs = [
      '--root',
      root,
      '--json',
      'start',
      'cli-start-fails',
      '--repo',
      'repo-a',
      '--base-ref',
      'repo-a=feature/later',
      '--goal',
      'CLI goal',
      '--deps',
      'off',
      '--no-refresh-local'
    ];

    const failed = await runCli(startArgs);
    expect(failed.exitCode).toBe(4);
    expect(failed.stdout).toBe('');
    const envelope = JSON.parse(failed.stderr);
    expectSchemaValid('command-result.schema.json', 'failed start envelope', envelope);
    expect(envelope).toMatchObject({ ok: false, command: 'start', error: { code: 'GIT_CACHE_ERROR', details: { taskRoot: expect.any(String) } } });
    const taskRoot = envelope.error.details.taskRoot as string;
    await expect(fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).resolves.toMatch(NOTE_PATTERN);

    const failedLines = await readRunIndex(taskRoot);
    expect(failedLines).toEqual([
      {
        loggedAt: expect.any(String),
        command: 'start',
        ok: false,
        error: { code: 'GIT_CACHE_ERROR', message: envelope.error.message },
        dir: expect.stringMatching(/^chora-start-\d+$/)
      }
    ]);
    expectSchemaValid('run-index-entry.schema.json', 'failed start run index line', failedLines[0]);
    const failedLog = JSON.parse(
      await fs.readFile(path.join(taskRoot, 'context', 'runs', failedLines[0].dir as string, 'command-result.json'), 'utf8')
    );
    expect(failedLog).toEqual({ ...envelope, loggedAt: failedLines[0].loggedAt, logDir: path.join(taskRoot, 'context', 'runs', failedLines[0].dir as string) });

    git(['branch', 'feature/later'], source);
    const resumed = await runCli(startArgs);
    expect(resumed).toMatchObject({ exitCode: 0, stderr: '' });
    expect(JSON.parse(resumed.stdout).data).toMatchObject({ taskRoot, resumed: true });
    await expect(fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).resolves.not.toContain('chora:start-failure');
    const lines = await readRunIndex(taskRoot);
    expect(lines.map(({ command, ok, error }) => ({ command, ok, error }))).toEqual([
      { command: 'start', ok: false, error: { code: 'GIT_CACHE_ERROR', message: envelope.error.message } },
      { command: 'start', ok: true, error: null }
    ]);
    for (const line of lines) {
      expectSchemaValid('run-index-entry.schema.json', `start run index line ${String(line.dir)}`, line);
    }
  }, 60_000);

  it('reports failures raised before the task files are rendered without keeping, annotating, or logging a task', async () => {
    const { root } = await makeRoot();
    const tasksDir = rootPaths(root).tasks;
    await fs.mkdir(tasksDir, { recursive: true });
    await fs.chmod(tasksDir, 0o500);
    try {
      const error = await caught(startTask(root, 'pre-render-fails', ['repo-a'], {}, startOptions));
      expect(error).toBeInstanceOf(CliError);
      expect(error).toMatchObject({ code: 'UNEXPECTED_ERROR', exitCode: 5, message: expect.stringContaining('EACCES') });
      expect(error.details).toEqual(failureDetails);

      const cli = await runCli(['--root', root, '--json', 'start', 'pre-render-fails', '--repo', 'repo-a', '--deps', 'off', '--no-refresh-local']);
      expect(cli.exitCode).toBe(5);
      const envelope = JSON.parse(cli.stderr);
      expect(envelope.error).toMatchObject({ code: 'UNEXPECTED_ERROR', message: expect.stringContaining('EACCES') });
      expect(envelope.error.details).toEqual(failureDetails);
    } finally {
      await fs.chmod(tasksDir, 0o755);
    }
    expect(await taskDirs(root)).toEqual([]);
  });
});

describe('failed start after rendering, with injected failures', () => {
  async function importTaskWithDoctorFailure(failure: () => unknown) {
    vi.resetModules();
    vi.doMock('./doctor.js', async () => ({
      ...(await vi.importActual<typeof import('./doctor.js')>('./doctor.js')),
      doctorTask: vi.fn(async () => {
        throw failure();
      })
    }));
    return import('./task.js');
  }

  async function importTaskWithDoctorAgentError(failure: (errors: typeof import('./errors.js')) => unknown) {
    vi.resetModules();
    const errors = await import('./errors.js');
    const thrown = failure(errors);
    vi.doMock('./doctor.js', async () => ({
      ...(await vi.importActual<typeof import('./doctor.js')>('./doctor.js')),
      doctorTask: vi.fn(async () => {
        throw thrown;
      })
    }));
    return { task: await import('./task.js'), errors, thrown };
  }

  it('normalizes a non-CliError into UNEXPECTED_ERROR carrying taskRoot and records it in the note', async () => {
    const { root } = await makeRoot();
    const { startTask: startWithFailingDoctor } = await importTaskWithDoctorFailure(() => 'doctor exploded');
    const error = await caught(startWithFailingDoctor(root, 'non-error-failure', ['repo-a'], {}, startOptions));
    const [taskName] = await taskDirs(root);
    const taskRoot = path.join(rootPaths(root).tasks, taskName);
    expect(error).toMatchObject({ code: 'UNEXPECTED_ERROR', exitCode: 5, message: 'doctor exploded' });
    expect(error.details).toEqual({ taskRoot, ...failureDetails });
    await expect(fs.access(path.join(taskRoot, 'repos', 'repo-a', 'README.md'))).resolves.toBeUndefined();
    const note = (await fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).match(NOTE_PATTERN);
    expect(note?.slice(2)).toEqual(['UNEXPECTED_ERROR', 'doctor exploded']);

    const { startTask: startWithThrowingDoctor } = await importTaskWithDoctorFailure(() => new Error('doctor crashed'));
    const second = await caught(startWithThrowingDoctor(root, 'error-failure', ['repo-a'], {}, startOptions));
    expect(second).toMatchObject({ code: 'UNEXPECTED_ERROR', message: 'doctor crashed', details: { taskRoot: expect.stringContaining('task-error-failure-') } });
  }, 60_000);

  it('adds taskRoot to an CliError without one while keeping its code, hint, exit code, and details', async () => {
    const { root } = await makeRoot();
    const { task, errors, thrown } = await importTaskWithDoctorAgentError((module) => module.gitError('mirror broke', 'Fix the mirror.', { repo: 'repo-a' }));
    const error = await caught(task.startTask(root, 'wrapped-failure', ['repo-a'], {}, startOptions));
    const [taskName] = await taskDirs(root);
    const taskRoot = path.join(rootPaths(root).tasks, taskName);
    expect(error).not.toBe(thrown);
    expect(error).toBeInstanceOf(errors.CliError);
    expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', exitCode: 4, message: 'mirror broke', hint: 'Fix the mirror.' });
    expect(error.details).toEqual({ repo: 'repo-a', taskRoot, ...failureDetails });
    const note = (await fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).match(NOTE_PATTERN);
    expect(note?.slice(2)).toEqual(['GIT_CACHE_ERROR', 'mirror broke']);
  }, 60_000);

  it('keeps the taskRoot that an CliError already names', async () => {
    const { root } = await makeRoot();
    const { task, errors } = await importTaskWithDoctorAgentError((module) =>
      module.validationError('doctor refused', 'Wait for the other task.', { taskRoot: '/elsewhere/task', reason: 'busy' })
    );
    const error = await caught(task.startTask(root, 'named-failure', ['repo-a'], {}, startOptions));
    expect(error).toBeInstanceOf(errors.CliError);
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1, message: 'doctor refused', hint: 'Wait for the other task.' });
    expect(error.details).toEqual({ taskRoot: '/elsewhere/task', reason: 'busy', ...failureDetails });
    const [taskName] = await taskDirs(root);
    const note = (await fs.readFile(path.join(rootPaths(root).tasks, taskName, 'context', 'current-task.md'), 'utf8')).match(NOTE_PATTERN);
    expect(note?.slice(2)).toEqual(['VALIDATION_ERROR', 'doctor refused']);
  }, 60_000);

  it('removes a new source-backed task and reports the failure without a taskRoot', async () => {
    const { root, source } = await makeRoot();
    const { startTask: startWithFailingDoctor } = await importTaskWithDoctorFailure(() => new Error('doctor crashed for source task'));
    const error = await caught(
      startWithFailingDoctor(root, 'source-failure', ['repo-a'], {}, { ...startOptions, repoBackend: 'dangerously-cursor-source' })
    );
    expect(error).toMatchObject({ code: 'UNEXPECTED_ERROR', exitCode: 5, message: 'doctor crashed for source task' });
    expect(error.details).toEqual(failureDetails);
    expect(await taskDirs(root)).toEqual([]);
    await expect(fs.access(path.join(source, 'README.md'))).resolves.toBeUndefined();
  }, 60_000);

  it('leaves no task directory or run log behind when a new source-backed start fails through the CLI --json', async () => {
    const sourceStart = ['--deps', 'off', '--no-refresh-local', '--repo-backend', 'dangerously-cursor-source'];

    const thrown = await makeRoot();
    vi.resetModules();
    vi.doMock('./doctor.js', async () => ({
      ...(await vi.importActual<typeof import('./doctor.js')>('./doctor.js')),
      doctorTask: vi.fn(async () => {
        throw new Error('doctor crashed for source task');
      })
    }));
    const thrownCli = await runCli(
      ['--root', thrown.root, '--json', 'start', 'source-cli-thrown', '--repo', 'repo-a', ...sourceStart],
      (await import('./index.js')).runCli
    );
    expect(thrownCli.exitCode).toBe(5);
    const thrownEnvelope = JSON.parse(thrownCli.stderr);
    expectSchemaValid('command-result.schema.json', 'thrown source-backed start failure', thrownEnvelope);
    expect(thrownEnvelope).toEqual({
      ok: false,
      command: 'start',
      error: { code: 'UNEXPECTED_ERROR', message: 'doctor crashed for source task', details: failureDetails }
    });
    expect(await taskDirs(thrown.root)).toEqual([]);

    // A lifecycle-blocking doctor result fails with details.taskRoot, which the CLI would otherwise log into.
    const refused = await makeRoot();
    vi.resetModules();
    vi.doUnmock('./doctor.js');
    vi.doMock('./doctor.js', async () => ({
      ...(await vi.importActual<typeof import('./doctor.js')>('./doctor.js')),
      doctorTask: vi.fn(async () => ({ ok: false, operational: false, summary: { pass: 0, drift: 0, repairable: 0, error: 1 }, checks: [] }))
    }));
    const refusedCli = await runCli(
      ['--root', refused.root, '--json', 'start', 'source-cli-refused', '--repo', 'repo-a', ...sourceStart],
      (await import('./index.js')).runCli
    );
    expect(refusedCli.exitCode).toBe(1);
    const refusedEnvelope = JSON.parse(refusedCli.stderr);
    expectSchemaValid('command-result.schema.json', 'refused source-backed start failure', refusedEnvelope);
    expect(refusedEnvelope).toMatchObject({
      ok: false,
      command: 'start',
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Task doctor failed after start.',
        details: { taskRoot: expect.any(String), doctor: { operational: false } }
      }
    });
    const taskRoot = refusedEnvelope.error.details.taskRoot as string;
    expect(path.dirname(taskRoot)).toBe(rootPaths(refused.root).tasks);
    expect(path.basename(taskRoot)).toMatch(/^task-source-cli-refused-/);
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await taskDirs(refused.root)).toEqual([]);
    await expect(fs.access(path.join(refused.source, 'README.md'))).resolves.toBeUndefined();
  }, 60_000);
});
