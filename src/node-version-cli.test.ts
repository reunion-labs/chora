import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unsupportedNodeError } from './node-version.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = createRequire(import.meta.url)('../package.json') as { version: string; engines: { node: string } };
const OLD_NODE = '20.20.2';
const temporaryDirs: string[] = [];

type RunCli = (typeof import('./index.js'))['runCli'];

async function temporaryDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-node-guard-'));
  temporaryDirs.push(dir);
  return dir;
}

function withNodeVersion<T>(node: string, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process.versions, 'node') as PropertyDescriptor;
  Object.defineProperty(process.versions, 'node', { ...original, value: node });
  try {
    return run();
  } finally {
    Object.defineProperty(process.versions, 'node', original);
  }
}

// The mocked guard keeps the real message, hint and details, and evaluates
// OLD_NODE when runCli calls it without an argument.
async function importCliOnOldNode() {
  vi.resetModules();
  vi.doMock('./node-version.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./node-version.js')>();
    return { unsupportedNodeError: vi.fn((node: string = OLD_NODE) => actual.unsupportedNodeError(node)) };
  });
  const { runCli } = await import('./index.js');
  const guard = vi.mocked((await import('./node-version.js')).unsupportedNodeError);
  return { runCli, guard };
}

async function capture(runCli: RunCli, args: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCodes: number[] = [];
  await runCli(['node', 'chora', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    setExitCode: (value) => exitCodes.push(value)
  });
  return { stdout, stderr, exitCodes };
}

function refusalEnvelope(command: string, node = OLD_NODE) {
  return {
    ok: false,
    command,
    error: {
      code: 'NODE_UNSUPPORTED',
      message: `chora ${packageJson.version} requires Node.js ${packageJson.engines.node}; this process runs Node.js ${node}.`,
      hint: unsupportedNodeError(node)?.hint,
      details: { node, requiredNode: packageJson.engines.node, execPath: process.execPath, version: packageJson.version }
    }
  };
}

function jsonRefusal(command: string, node = OLD_NODE) {
  return { stdout: [], stderr: [JSON.stringify(refusalEnvelope(command, node), null, 2)], exitCodes: [1] };
}

function humanRefusal(node = OLD_NODE) {
  const { error } = refusalEnvelope('chora', node);
  return { stdout: [], stderr: [`NODE_UNSUPPORTED: ${error.message}`, error.hint], exitCodes: [1] };
}

beforeEach(async () => {
  // Keeps every root-dependent path inside a temporary directory should a
  // regression let a command run.
  vi.stubEnv('CHORA_ROOT', await temporaryDir());
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock('./node-version.js');
  vi.doUnmock('./init.js');
  vi.resetModules();
  await Promise.all(temporaryDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('runCli on an unsupported Node.js runtime', () => {
  it('writes one schema-valid JSON error envelope to stderr for --json ls and nothing to stdout', async () => {
    const { runCli, guard } = await importCliOnOldNode();
    const parse = vi.spyOn(Command.prototype, 'parseAsync');

    const result = await capture(runCli, ['--json', 'ls']);

    expect(result).toEqual(jsonRefusal('ls'));
    const schema = JSON.parse(await fs.readFile(path.join(repoRoot, 'docs/json-schemas/command-result.schema.json'), 'utf8'));
    const validate = new Ajv2020({ allErrors: true }).compile(schema);
    expect(validate(JSON.parse(result.stderr[0])), JSON.stringify(validate.errors)).toBe(true);
    expect(guard).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalledWith();
    expect(parse).not.toHaveBeenCalled();
  });

  it('names the first command word, skipping --root and --log-dir values, or chora when there is none', async () => {
    const { runCli } = await importCliOnOldNode();
    const root = await temporaryDir();
    const cases: Array<[string[], string]> = [
      [['--json'], 'chora'],
      [['--json', '--version'], 'chora'],
      [['--json', '--help'], 'chora'],
      [['--root', root, '--json', 'status', 'x'], 'status'],
      [['--log-dir', path.join(root, 'logs'), '--root', root, '--json', 'start', 'demo'], 'start'],
      [['ls', '--json'], 'ls'],
      [['--json', 'update', 'status'], 'update'],
      [['--json', 'locate', '--', 'demo'], 'locate']
    ];
    for (const [args, command] of cases) {
      expect(await capture(runCli, args), args.join(' ')).toEqual(jsonRefusal(command));
    }
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('writes exactly the code/message line and the hint line in human mode, also when --json only follows --', async () => {
    const { runCli } = await importCliOnOldNode();
    for (const args of [['ls'], ['status', '--', '--json'], ['--', '--json']]) {
      expect(await capture(runCli, args), args.join(' ')).toEqual(humanRefusal());
    }
  });

  it('refuses --version and --help before Commander can write to stdout or exit', async () => {
    const { runCli } = await importCliOnOldNode();
    const parse = vi.spyOn(Command.prototype, 'parseAsync');
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });
    for (const args of [['--version'], ['-V'], ['--help'], ['-h'], ['help']]) {
      expect(await capture(runCli, args), args.join(' ')).toEqual(humanRefusal());
    }
    expect(parse).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('runs no command and writes no command log, even with --log-dir', async () => {
    const initRoot = vi.fn(async () => ({ ok: true }));
    vi.doMock('./init.js', () => ({ initRoot }));
    const { runCli } = await importCliOnOldNode();
    const base = await temporaryDir();
    const root = path.join(base, 'root');
    const logDir = path.join(base, 'logs');

    expect(await capture(runCli, ['--root', root, '--log-dir', logDir, '--json', 'init'])).toEqual(jsonRefusal('init'));
    expect(await capture(runCli, ['--root', root, '--log-dir', logDir, 'init'])).toEqual(humanRefusal());

    expect(initRoot).not.toHaveBeenCalled();
    expect(await fs.readdir(base)).toEqual([]);
  });

  it('falls back to console.error and process.exitCode when runCli gets no runtime', async () => {
    const { runCli } = await importCliOnOldNode();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await runCli(['node', 'chora', '--json', 'ls']);
      expect(process.exitCode).toBe(1);
      expect(error.mock.calls).toEqual([jsonRefusal('ls').stderr]);

      process.exitCode = undefined;
      error.mockClear();
      await runCli(['node', 'chora', '--version']);
      expect(process.exitCode).toBe(1);
      expect(error.mock.calls).toEqual(humanRefusal().stderr.map((line) => [line]));
      expect(log).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('refuses through the real guard when process.versions.node reports an old release', async () => {
    vi.resetModules();
    const { runCli } = await import('./index.js');

    // runCli refuses before its first await, so the override spans the whole refusal.
    const result = await withNodeVersion('18.20.8', () => capture(runCli, ['--json', 'doctor', 'demo']));

    expect(result).toEqual(jsonRefusal('doctor', '18.20.8'));
  });
});

describe('runCli on a supported Node.js runtime', () => {
  it('parses and runs the command, including its --log-dir result', async () => {
    vi.resetModules();
    const { runCli } = await import('./index.js');
    const parse = vi.spyOn(Command.prototype, 'parseAsync');
    const base = await temporaryDir();
    const logDir = path.join(base, 'logs');

    const result = await capture(runCli, ['--root', path.join(base, 'root'), '--log-dir', logDir, '--json', 'config', 'show']);

    expect(result.stderr).toEqual([]);
    expect(result.exitCodes).toEqual([]);
    expect(JSON.parse(result.stdout.join(''))).toMatchObject({ ok: true, command: 'config show' });
    expect(parse).toHaveBeenCalledOnce();
    expect(JSON.parse(await fs.readFile(path.join(logDir, 'command-result.json'), 'utf8'))).toMatchObject({ ok: true, command: 'config show', logDir });
  });
});
