import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock('./update.js');
  vi.doUnmock(path.join(repoRoot, 'dist/index.js'));
  vi.doUnmock(path.join(repoRoot, 'dist/update.js'));
  vi.resetModules();
});

describe('structured explicit update CLI contract', () => {
  it('routes status, check, apply, recover, config and errors without disturbing JSON output', async () => {
    vi.resetModules();
    const executeUpdate = vi.fn(async () => ({ schemaVersion: 1, phase: 'planned', dryRun: true }));
    const updateStatus = vi.fn(() => ({ schemaVersion: 1, phase: 'idle' }));
    const configureUpdates = vi.fn((enabled: boolean) => ({ schemaVersion: 1, enabled }));
    vi.doMock('./update.js', () => ({ executeUpdate, updateStatus, configureUpdates }));
    const { runCli } = await import('./index.js');
    async function cli(args: string[]) {
      const stdout: string[] = [], stderr: string[] = [];
      let exitCode = 0;
      await runCli(['node', 'chora', '--json', '--no-auto-update', 'update', ...args], {
        stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text),
        setExitCode: (value) => { exitCode = value; }
      });
      return { stdout, stderr, exitCode };
    }
    const status = await cli(['status']);
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout.join(''))).toMatchObject({ ok: true, command: 'update status', data: { phase: 'idle' } });
    expect(status.stderr).toEqual([]);
    for (const mode of ['check', 'apply', 'recover']) {
      expect((await cli([mode, '--target', '3.0.0-rc.1', '--dry-run'])).exitCode).toBe(0);
      expect(executeUpdate).toHaveBeenLastCalledWith({ version: '3.0.0-rc.1', dryRun: true, check: mode === 'check', recover: mode === 'recover' });
    }
    expect((await cli(['apply'])).exitCode).toBe(0);
    expect(executeUpdate).toHaveBeenLastCalledWith({ version: undefined, dryRun: undefined, check: false, recover: false });
    await cli(['config', 'enable', '--dry-run']);
    expect(configureUpdates).toHaveBeenLastCalledWith(true, { dryRun: true });
    await cli(['config', 'disable']);
    expect(configureUpdates).toHaveBeenLastCalledWith(false, { dryRun: undefined });
    const invalid = await cli(['config', 'maybe']);
    expect(invalid.exitCode).toBe(1);
    expect(JSON.parse(invalid.stderr.join(''))).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    executeUpdate.mockResolvedValueOnce({ schemaVersion: 1, phase: 'failed', dryRun: false });
    const failed = await cli(['apply']);
    expect(failed.stdout).toEqual([]);
    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.stderr.join(''))).toMatchObject({ ok: false, error: { code: 'UPDATE_FAILED', details: { result: { phase: 'failed' } } } });
    const schema = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs/json-schemas/command-result.schema.json'), 'utf8'));
    const validate = new Ajv2020({ allErrors: true }).compile(schema);
    expect(validate(JSON.parse(failed.stderr.join(''))), JSON.stringify(validate.errors)).toBe(true);
  });
});

describe('pinned-generation launch and background worker entry', () => {
  it('keeps status, config, and recovery on the bootstrap control entry when selected runtime loading fails', async () => {
    const runCli = vi.fn(async () => undefined);
    const scheduleUpdate = vi.fn();
    vi.doMock(path.join(repoRoot, 'dist/index.js'), () => ({ runCli }));
    vi.doMock(path.join(repoRoot, 'dist/update.js'), () => ({ scheduleUpdate }));
    const store = await import('./update-store.js');
    const select = vi.spyOn(store, 'selectedRoot').mockImplementation(() => { throw new Error('selected runtime unavailable'); });
    const { launch } = await import('./launch.js');
    for (const subcommand of ['status', 'config', 'recover']) {
      const argv = ['node', 'chora', '--root', '/task-root', '--json', 'update', subcommand];
      await launch(argv);
      expect(runCli).toHaveBeenLastCalledWith(argv);
      expect(scheduleUpdate).toHaveBeenLastCalledWith(argv.slice(2), repoRoot);
    }
    expect(select).not.toHaveBeenCalled();
    for (const args of [['update'], ['update', 'apply'], ['update', 'check']]) {
      await expect(launch(['node', 'chora', ...args])).rejects.toThrow('selected runtime unavailable');
    }
  });

  it('resolves one generation and preserves the original argv through scheduling and business execution', async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-launcher-unit-'));
    fs.mkdirSync(path.join(temporary, 'dist'));
    fs.writeFileSync(path.join(temporary, 'package.json'), '{"type":"module"}');
    const capture = path.join(temporary, 'calls.jsonl');
    fs.writeFileSync(path.join(temporary, 'dist/index.js'), `import fs from 'node:fs';
export async function runCli(args) { fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ operation: 'run', args, root: process.env.CHORA_UPDATE_ROOT }) + '\\n'); }
`);
    fs.writeFileSync(path.join(temporary, 'dist/update.js'), `import fs from 'node:fs';
export function scheduleUpdate(args, root) { fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ operation: 'schedule', args, root }) + '\\n'); }
`);
    vi.stubEnv('CHORA_UPDATE_ROOT', 'before-launch');
    const store = await import('./update-store.js');
    const selector = vi.spyOn(store, 'selectedRoot').mockReturnValue(temporary);
    const { launch } = await import('./launch.js');
    const argv = ['node', 'chora', '--json', 'status', 'update'];
    await launch(argv);
    await launch();
    expect(selector).toHaveBeenCalledTimes(2);
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const calls = fs.readFileSync(capture, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(calls).toEqual([
      { operation: 'schedule', args: argv.slice(2), root }, { operation: 'run', args: argv, root },
      { operation: 'schedule', args: process.argv.slice(2), root }, { operation: 'run', args: process.argv, root }
    ]);
  });
});
