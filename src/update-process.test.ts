import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBounded, spawnDetached } from './shell.js';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.doUnmock('node:child_process'); vi.resetModules(); });

describe('bounded and detached update subprocesses', () => {
  it('captures output and exit codes while forwarding only explicitly supplied environment additions', async () => {
    const result = await runBounded(process.execPath, ['-e', 'process.stdout.write(process.env.AGENT_TEST_UPDATE_VALUE); process.stderr.write("diagnostic"); process.exit(7)'], { env: { AGENT_TEST_UPDATE_VALUE: 'value' }, timeoutMs: 2000 });
    expect(result).toEqual({ stdout: 'value', stderr: 'diagnostic', status: 7 });
    expect(await runBounded(process.execPath, ['-e', 'process.kill(process.pid,"SIGTERM")'], { timeoutMs: 2000 })).toMatchObject({ status: 1 });
    const missing = await runBounded('__missing_update_command__', [], { timeoutMs: 2000 });
    expect(missing.status).toBe(127);
    expect(missing.stderr).toContain('ENOENT');
  });

  it.each([undefined, 0, -1])('waits for normal completion without scheduling a timer when timeoutMs is %s', async (timeoutMs) => {
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const result = await runBounded(process.execPath, ['-e', 'setTimeout(() => { process.stdout.write("completed"); process.stderr.write("normal diagnostic"); process.exit(7); }, 30)'], timeoutMs === undefined ? {} : { timeoutMs });
    expect(result).toEqual({ stdout: 'completed', stderr: 'normal diagnostic', status: 7 });
    expect(timer).not.toHaveBeenCalled();
  });

  it('reports spawn errors without a timeout', async () => {
    const result = await runBounded('__missing_unbounded_update_command__', [], {});
    expect(result).toMatchObject({ stdout: '', status: 127 });
    expect(result.stderr).toContain('ENOENT');
  });

  it('terminates an update process group at the hard timeout and falls back to direct child termination', async () => {
    expect(await runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 50 })).toMatchObject({ status: 124, stderr: 'Update subprocess timeout.' });
    vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('group signal denied'); });
    expect(await runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 50 })).toMatchObject({ status: 124 });
  });

  it('detaches without stdout and tolerates failure to spawn', async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-detached-'));
    const file = path.join(temporary, 'result');
    spawnDetached(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(file)}, process.env.AGENT_TEST_UPDATE_VALUE)`], { cwd: temporary, env: { AGENT_TEST_UPDATE_VALUE: 'detached' } });
    await vi.waitFor(() => expect(fs.readFileSync(file, 'utf8')).toBe('detached'), { timeout: 2000 });
    spawnDetached('__missing_detached_update_command__', []);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('settles a timeout even when the runtime cannot provide a child PID', async () => {
    vi.resetModules();
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: undefined });
    vi.doMock('node:child_process', () => ({ spawn: () => child, spawnSync: vi.fn() }));
    vi.useFakeTimers();
    const { runBounded: mockedBounded } = await import('./shell.js');
    const result = mockedBounded('fixture', [], { timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    child.emit('close', null);
    expect(await result).toEqual({ stdout: '', stderr: 'Update subprocess timeout.', status: 124 });
  });
});
