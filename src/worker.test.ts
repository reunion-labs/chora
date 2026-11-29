import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { corePackageRoot, getDistribution, resetDistribution, setDistribution } from './distribution.js';
import type { ProductIdentity } from './identity.js';
import { fakePlugin } from './testing/index.js';
import { workerCommand } from './worker-command.js';
import { runWorker } from './worker.js';

const RENAMED: ProductIdentity = { name: 'tool', displayName: 'Tool', packageName: '@acme/tool', legacyNames: [] };

afterEach(() => {
  resetDistribution();
  vi.restoreAllMocks();
  vi.doUnmock('./update.js');
  vi.doUnmock('./pool-dispatch.js');
  vi.doUnmock('./hooks.js');
  vi.resetModules();
  process.exitCode = undefined;
});

describe('the worker command', () => {
  it('runs the worker entry of the distribution that starts it, compiled', () => {
    expect(workerCommand('hooks', { moduleUrl: 'file:///pkg/dist/hooks.js', packageRoot: '/dist-root' })).toEqual({
      command: process.execPath, args: ['/dist-root/dist/worker.js', 'hooks']
    });
    setDistribution({ packageRoot: corePackageRoot(), identity: RENAMED });
    expect(workerCommand('update', { moduleUrl: 'file:///pkg/dist/update.js' }).args).toEqual([path.join(corePackageRoot(), 'dist', 'worker.js'), 'update']);
    expect(getDistribution().packageRoot).toBe(corePackageRoot());
  });

  it('can be told to run compiled whatever module asks, as the update scheduler does', () => {
    expect(workerCommand('update', { moduleUrl: 'file:///repo/src/update.ts', packageRoot: '/p', source: false }).args).toEqual(['/p/dist/worker.js', 'update']);
    expect(workerCommand('update', { moduleUrl: 'file:///repo/dist/update.js', source: true }).args[0]).toBe('--import');
  });

  it('runs this package source under tsx when started from source', () => {
    const tsx = createRequire(import.meta.url).resolve('tsx');
    expect(workerCommand('hooks', { moduleUrl: 'file:///repo/src/hooks.ts' })).toEqual({
      command: process.execPath, args: ['--import', tsx, '/repo/src/worker.ts', 'hooks']
    });
  });
});

describe('the worker entry', () => {
  it('runs the update, pool and hooks workers with their arguments', async () => {
    const executeUpdate = vi.fn(async () => ({ phase: 'current' }));
    const runPoolFillWorker = vi.fn(async () => []);
    const executeHookRun = vi.fn(async () => ({}));
    vi.doMock('./update.js', () => ({ executeUpdate }));
    vi.doMock('./pool-dispatch.js', () => ({ runPoolFillWorker }));
    vi.doMock('./hooks.js', () => ({ executeHookRun }));
    vi.resetModules();
    const { runWorker: run } = await import('./worker.js');
    await run(['update']);
    await run(['pool', '/root', 'repo']);
    await run(['hooks', '/root', 'run-1']);
    expect(executeUpdate.mock.calls).toEqual([[{ automatic: true }]]);
    expect(runPoolFillWorker.mock.calls).toEqual([['/root', 'repo']]);
    expect(executeHookRun.mock.calls).toEqual([['/root', 'run-1']]);
  });

  it('describes the distribution it runs under, so a started worker can be checked', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    setDistribution({ identity: RENAMED, plugins: [fakePlugin('a'), fakePlugin('b')] });
    await runWorker(['describe']);
    expect(JSON.parse(write.mock.calls[0][0] as string)).toEqual({
      identity: RENAMED, packageRoot: corePackageRoot(), version: getDistribution().version, plugins: ['a', 'b']
    });
  });

  it('refuses an unknown kind with exit code 2', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await runWorker(['nope']);
    await runWorker([]);
    expect(write.mock.calls.map((call) => call[0])).toEqual(['Unknown worker kind: nope\n', 'Unknown worker kind: (none)\n']);
    expect(process.exitCode).toBe(2);
  });
});

describe('the bin of the default distribution', () => {
  it('is the launcher entry, which does nothing when it is only imported', async () => {
    const launcher = await import('./launcher.js');
    expect(Object.keys(launcher)).toEqual([]);
  });
});
