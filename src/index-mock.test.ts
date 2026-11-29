import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const requireFromModule = createRequire(import.meta.url);
const packageJson = requireFromModule('../package.json') as { version: string };

async function makeMockedTaskRoot(options: { manifest: boolean }): Promise<{ root: string; taskRoot: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-mocked-root-'));
  const taskRoot = path.join(root, 'tasks', 'task-mocked-1');
  await fs.mkdir(path.join(taskRoot, 'context'), { recursive: true });
  if (options.manifest) {
    await fs.writeFile(path.join(taskRoot, 'context', 'manifest.yaml'), 'schema_version: 3\n');
  }
  return { root, taskRoot };
}

interface RunIndexEntry {
  loggedAt: string;
  command: string;
  ok: boolean;
  error: { code: string; message: string } | null;
  dir: string;
}

async function readRunIndex(taskRoot: string): Promise<RunIndexEntry[]> {
  const text = await fs.readFile(path.join(taskRoot, 'context', 'runs', 'index.jsonl'), 'utf8');
  return text
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as RunIndexEntry);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('./init.js');
  vi.doUnmock('./task.js');
  vi.doUnmock('./task-resolver.js');
});

describe('chora CLI mocked private output branches', () => {
  it('prints the package version from the top-level version flags', async () => {
    vi.resetModules();
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { createProgram } = await import('./index.js');

    const longFlag = createProgram();
    longFlag.exitOverride();
    expect(longFlag.version()).toBe(packageJson.version);
    await expect(longFlag.parseAsync(['node', 'chora', '--version'], { from: 'node' })).rejects.toMatchObject({
      code: 'commander.version',
      exitCode: 0
    });

    const shortFlag = createProgram();
    shortFlag.exitOverride();
    await expect(shortFlag.parseAsync(['node', 'chora', '-V'], { from: 'node' })).rejects.toMatchObject({
      code: 'commander.version',
      exitCode: 0
    });

    expect(writeSpy).toHaveBeenNthCalledWith(1, `${packageJson.version}\n`);
    expect(writeSpy).toHaveBeenNthCalledWith(2, `${packageJson.version}\n`);
  });

  it('uses default stdout when no runtime writer is provided', async () => {
    vi.resetModules();
    vi.doMock('./init.js', () => ({ initRoot: vi.fn(async () => ({ ok: true })) }));
    const { runCli } = await import('./index.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await runCli(['node', 'chora', '--root', '/tmp/chora-mocked', 'init'], {
      stderr: () => undefined,
      setExitCode: () => undefined
    });

    expect(logSpy).toHaveBeenCalledWith(JSON.stringify({ ok: true }, null, 2));
  });

  it('keeps CliError instances unchanged', async () => {
    vi.resetModules();
    vi.doMock('./init.js', async () => {
      const { validationError } = await import('./errors.js');
      return { initRoot: vi.fn(async () => Promise.reject(validationError('workspace error'))) };
    });
    const { runCli } = await import('./index.js');
    const stderr: string[] = [];
    let exitCode = 0;

    await runCli(['node', 'chora', '--root', '/tmp/chora-mocked', '--json', 'init'], {
      stdout: () => undefined,
      stderr: (value) => stderr.push(value),
      setExitCode: (value) => {
        exitCode = value;
      }
    });

    expect(exitCode).toBe(1);
    expect(stderr.join('\n')).toContain('workspace error');
  });

  it('wraps non-Error thrown values', async () => {
    vi.resetModules();
    vi.doMock('./init.js', () => ({ initRoot: vi.fn(async () => Promise.reject('string failure')) }));
    const { runCli } = await import('./index.js');
    const stderr: string[] = [];
    let exitCode = 0;

    await runCli(['node', 'chora', '--root', '/tmp/chora-mocked', '--json', 'init'], {
      stdout: () => undefined,
      stderr: (value) => stderr.push(value),
      setExitCode: (value) => {
        exitCode = value;
      }
    });

    expect(exitCode).toBe(5);
    expect(JSON.parse(stderr.join('\n'))).toEqual({
      ok: false,
      command: 'init',
      error: { code: 'UNEXPECTED_ERROR', message: 'string failure' }
    });
  });

  it('wraps thrown Error instances as UNEXPECTED_ERROR in JSON and text output', async () => {
    vi.resetModules();
    vi.doMock('./init.js', () => ({ initRoot: vi.fn(async () => Promise.reject(new TypeError('disk exploded'))) }));
    const { runCli } = await import('./index.js');
    const exitCodes: number[] = [];
    const jsonStderr: string[] = [];
    const textStderr: string[] = [];

    await runCli(['node', 'chora', '--root', '/tmp/chora-mocked', '--json', 'init'], {
      stdout: () => undefined,
      stderr: (value) => jsonStderr.push(value),
      setExitCode: (value) => exitCodes.push(value)
    });
    await runCli(['node', 'chora', '--root', '/tmp/chora-mocked', 'init'], {
      stdout: () => undefined,
      stderr: (value) => textStderr.push(value),
      setExitCode: (value) => exitCodes.push(value)
    });

    expect(exitCodes).toEqual([5, 5]);
    expect(JSON.parse(jsonStderr.join('\n'))).toEqual({
      ok: false,
      command: 'init',
      error: { code: 'UNEXPECTED_ERROR', message: 'disk exploded' }
    });
    expect(textStderr).toEqual(['UNEXPECTED_ERROR: disk exploded']);
  });

  it('logs a non-Error failure of a task-scoped command into the task run index', async () => {
    vi.resetModules();
    const { taskRoot } = await makeMockedTaskRoot({ manifest: true });
    vi.doMock('./task.js', () => ({
      addReposToTask: vi.fn(async () => Promise.reject('string failure')),
      startTask: vi.fn(),
      listTasks: vi.fn(),
      statusTask: vi.fn(),
      doctorTask: vi.fn(),
      endTask: vi.fn()
    }));
    vi.doMock('./task-resolver.js', () => ({ resolveTask: vi.fn(async () => taskRoot) }));
    const { runCli } = await import('./index.js');
    let exitCode = 0;

    await runCli(['node', 'chora', '--root', '/tmp/chora-mocked', '--json', 'add-repo', 'task-mocked', '--repo', 'repo-b'], {
      stdout: () => undefined,
      stderr: () => undefined,
      setExitCode: (value) => {
        exitCode = value;
      }
    });

    expect(exitCode).toBe(5);
    const runsDir = path.join(taskRoot, 'context', 'runs');
    const lines = await readRunIndex(taskRoot);
    expect(lines).toEqual([
      {
        loggedAt: expect.any(String),
        command: 'add-repo',
        ok: false,
        error: { code: 'UNEXPECTED_ERROR', message: 'string failure' },
        dir: expect.stringMatching(/^chora-add-repo-\d+$/)
      }
    ]);
    expect(JSON.parse(await fs.readFile(path.join(runsDir, lines[0].dir, 'command-result.json'), 'utf8'))).toEqual({
      ok: false,
      command: 'add-repo',
      error: { code: 'UNEXPECTED_ERROR', message: 'string failure' },
      loggedAt: lines[0].loggedAt,
      logDir: path.join(runsDir, lines[0].dir)
    });
  });

  it('writes no implicit log for a task root without context/manifest.yaml, while --log-dir still records the result', async () => {
    vi.resetModules();
    const { root, taskRoot } = await makeMockedTaskRoot({ manifest: false });
    const removedTaskRoot = path.join(root, 'tasks', 'task-removed-1');
    const { validationError } = await import('./errors.js');
    const removedFailure = () =>
      validationError('Task doctor failed after start.', 'Run chora doctor for details.', { taskRoot: removedTaskRoot });
    const startTask = vi
      .fn()
      .mockResolvedValueOnce({ taskRoot })
      .mockRejectedValueOnce(removedFailure())
      .mockRejectedValueOnce(removedFailure());
    vi.doMock('./task.js', () => ({
      addReposToTask: vi.fn(),
      startTask,
      listTasks: vi.fn(),
      statusTask: vi.fn(),
      doctorTask: vi.fn(),
      endTask: vi.fn()
    }));
    const { runCli } = await import('./index.js');
    const exitCodes: number[] = [];
    const runtime = { stdout: () => undefined, stderr: () => undefined, setExitCode: (value: number) => exitCodes.push(value) };

    await runCli(['node', 'chora', '--root', root, '--json', 'start', 'no-manifest'], runtime);
    await runCli(['node', 'chora', '--root', root, '--json', 'start', 'removed'], runtime);
    expect(startTask).toHaveBeenCalledTimes(2);
    expect(exitCodes).toEqual([1]);
    expect(await fs.readdir(path.join(taskRoot, 'context'))).toEqual([]);
    await expect(fs.access(removedTaskRoot)).rejects.toMatchObject({ code: 'ENOENT' });

    const logDir = path.join(root, 'explicit-log');
    await runCli(['node', 'chora', '--root', root, '--json', '--log-dir', logDir, 'start', 'removed'], runtime);
    expect(exitCodes).toEqual([1, 1]);
    expect(JSON.parse(await fs.readFile(path.join(logDir, 'command-result.json'), 'utf8'))).toMatchObject({
      ok: false,
      command: 'start',
      error: { code: 'VALIDATION_ERROR', message: 'Task doctor failed after start.', details: { taskRoot: removedTaskRoot } },
      logDir
    });
    await expect(fs.access(removedTaskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('passes both populated and omitted context option arrays to start', async () => {
    vi.resetModules();
    const { root, taskRoot } = await makeMockedTaskRoot({ manifest: true });
    const startTask = vi.fn(async () => ({ taskRoot }));
    vi.doMock('./task.js', () => ({
      addReposToTask: vi.fn(),
      startTask,
      listTasks: vi.fn(),
      statusTask: vi.fn(),
      doctorTask: vi.fn(),
      endTask: vi.fn()
    }));
    const { runCli } = await import('./index.js');

    await runCli(
      [
        'node',
        'chora',
        '--root',
        root,
        '--json',
        'start',
        'full',
        '--repo',
        'extra_repo',
        '--business-repo',
        'webapp/gateway_app',
        '--business-all',
        'webapp',
        '--base-ref',
        'repo-a=release/base',
        '--success-criteria',
        'criterion',
        '--known-fact',
        'fact',
        '--constraint',
        'constraint',
        '--expected-output',
        'output',
        '--open-question',
        'question'
      ],
      { stdout: () => undefined, stderr: () => undefined, setExitCode: () => undefined }
    );
    await runCli(['node', 'chora', '--root', root, '--json', 'start', 'empty'], {
      stdout: () => undefined,
      stderr: () => undefined,
      setExitCode: () => undefined
    });

    expect((await readRunIndex(taskRoot)).map(({ command, ok, error }) => ({ command, ok, error }))).toEqual([
      { command: 'start', ok: true, error: null },
      { command: 'start', ok: true, error: null }
    ]);
    expect(startTask).toHaveBeenNthCalledWith(
      1,
      root,
      'full',
      ['extra_repo'],
      expect.objectContaining({
        successCriteria: ['criterion'],
        knownFacts: ['fact'],
        constraints: ['constraint'],
        expectedOutput: 'output',
        openQuestions: ['question'],
        baseRefs: { 'repo-a': 'release/base' }
      }),
      {
        deps: undefined,
        depsExplicit: false,
        dryRun: false,
        repoBackend: undefined,
        refreshLocal: true,
        businessRepoPairs: ['webapp/gateway_app'],
        businessAllNames: ['webapp'],
        noRepos: false
      }
    );
    expect(startTask).toHaveBeenNthCalledWith(
      2,
      root,
      'empty',
      [],
      expect.objectContaining({
        successCriteria: [],
        knownFacts: [],
        constraints: [],
        expectedOutput: undefined,
        openQuestions: []
      }),
      {
        deps: undefined,
        depsExplicit: false,
        dryRun: false,
        repoBackend: undefined,
        refreshLocal: true,
        businessRepoPairs: [],
        businessAllNames: [],
        noRepos: false
      }
    );
  });

  it('maps --no-repos to noRepos:true while keeping the --repo array separate', async () => {
    vi.resetModules();
    const { root, taskRoot } = await makeMockedTaskRoot({ manifest: true });
    const startTask = vi.fn(async () => ({ taskRoot }));
    vi.doMock('./task.js', () => ({
      addReposToTask: vi.fn(),
      startTask,
      listTasks: vi.fn(),
      statusTask: vi.fn(),
      doctorTask: vi.fn(),
      endTask: vi.fn()
    }));
    const { runCli } = await import('./index.js');

    await runCli(['node', 'chora', '--root', root, '--json', 'start', 'prompt-only', '--no-repos'], {
      stdout: () => undefined,
      stderr: () => undefined,
      setExitCode: () => undefined
    });
    expect(startTask).toHaveBeenCalledTimes(1);
    expect(startTask).toHaveBeenCalledWith(root, 'prompt-only', [], expect.any(Object), expect.objectContaining({ noRepos: true }));
  });

  it('passes add-repo selection flags to addReposToTask', async () => {
    vi.resetModules();
    const { root, taskRoot } = await makeMockedTaskRoot({ manifest: true });
    const addReposToTask = vi.fn(async () => ({ taskRoot }));
    const resolveTask = vi.fn(async () => taskRoot);
    vi.doMock('./task.js', () => ({
      addReposToTask,
      startTask: vi.fn(),
      listTasks: vi.fn(),
      statusTask: vi.fn(),
      doctorTask: vi.fn(),
      endTask: vi.fn()
    }));
    vi.doMock('./task-resolver.js', () => ({
      resolveTask
    }));
    const { runCli } = await import('./index.js');

    await runCli(
      [
        'node',
        'chora',
        '--root',
        root,
        '--json',
        'add-repo',
        'task-full',
        '--repo',
        'extra_repo',
        '--business-repo',
        'webapp/gateway_app',
        '--business-all',
        'webapp',
        '--base-ref',
        'repo-a=release/base',
        '--deps',
        'off',
        '--no-refresh-local'
      ],
      { stdout: () => undefined, stderr: () => undefined, setExitCode: () => undefined }
    );
    await runCli(['node', 'chora', '--root', root, '--json', 'add-repo', 'task-minimal'], {
      stdout: () => undefined,
      stderr: () => undefined,
      setExitCode: () => undefined
    });

    expect((await readRunIndex(taskRoot)).map(({ command, ok, error }) => ({ command, ok, error }))).toEqual([
      { command: 'add-repo', ok: true, error: null },
      { command: 'add-repo', ok: true, error: null }
    ]);
    expect(resolveTask).toHaveBeenNthCalledWith(1, root, 'task-full');
    expect(addReposToTask).toHaveBeenNthCalledWith(
      1,
      root,
      taskRoot,
      ['extra_repo'],
      {
        baseRefs: { 'repo-a': 'release/base' }
      },
      {
        deps: 'off',
        depsExplicit: true,
        dryRun: false,
        repoBackend: undefined,
        refreshLocal: false,
        businessRepoPairs: ['webapp/gateway_app'],
        businessAllNames: ['webapp']
      }
    );
    expect(resolveTask).toHaveBeenNthCalledWith(2, root, 'task-minimal');
    expect(addReposToTask).toHaveBeenNthCalledWith(
      2,
      root,
      taskRoot,
      [],
      {
        baseRefs: undefined
      },
      {
        deps: undefined,
        depsExplicit: false,
        dryRun: false,
        repoBackend: undefined,
        refreshLocal: true,
        businessRepoPairs: [],
        businessAllNames: []
      }
    );
  });
});

describe('chora prompt set fs rejection guards', () => {
  it('coerces a non-Error readFile rejection into CONFIG_ERROR details with a null code', async () => {
    vi.resetModules();
    const marker = '/tmp/chora-personal-prompt-non-error-marker.md';
    const fsPromises = (await import('node:fs/promises')) as unknown as {
      readFile: (...args: unknown[]) => Promise<unknown>;
      default: { readFile: (...args: unknown[]) => Promise<unknown> };
    };
    // Spy on the builtin module object the CLI actually imports instead of
    // vi.doMock-ing node:fs/promises: mockRestore() puts the builtin back in
    // place, so no module-registry override survives past this test.
    const originalReadFile = fsPromises.default.readFile.bind(fsPromises.default);
    const readFileSpy = vi.spyOn(fsPromises.default, 'readFile' as never).mockImplementation(
      ((...args: unknown[]) => {
        if (args[0] === marker) {
          // fs.readFile never rejects with a non-Error in practice; the command
          // keeps a defensive String()/null-coercion branch for it.
          return Promise.reject('plain thrown value');
        }
        return originalReadFile(...args);
      }) as never
    );

    try {
      const { runCli } = await import('./index.js');
      const stderr: string[] = [];
      let exitCode = 0;

      await runCli(['node', 'chora', '--json', 'prompt', 'set', '--file', marker], {
        stdout: () => undefined,
        stderr: (value) => stderr.push(value),
        setExitCode: (value) => {
          exitCode = value;
        }
      });

      expect(exitCode).toBe(3);
      const payload = JSON.parse(stderr.join('').trim());
      expect(payload).toMatchObject({
        ok: false,
        command: 'prompt set',
        error: {
          code: 'CONFIG_ERROR',
          message: 'Personal prompt source file could not be read.',
          details: { filePath: marker, reason: 'plain thrown value', code: null }
        }
      });
    } finally {
      readFileSpy.mockRestore();
    }
  });
});
