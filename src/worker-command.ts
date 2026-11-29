import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDistribution } from './distribution.js';

const requireFromModule = createRequire(import.meta.url);

/** What a detached worker does; the first argument of the worker entry. */
export type WorkerKind = 'update' | 'pool' | 'hooks' | 'describe';

/**
 * The command that starts one worker process. A worker runs through the entry of
 * the distribution that starts it, `<packageRoot>/dist/worker.js`, which
 * establishes the same distribution (identity, package root, bundled plugins) before
 * it runs. From source (tsx and vitest, `moduleUrl` ending in `.ts`, or `source`) it runs
 * this package's own `src/worker.ts` under the default distribution.
 */
export function workerCommand(kind: WorkerKind, options: { moduleUrl?: string; packageRoot?: string; source?: boolean } = {}): { command: string; args: string[] } {
  const moduleUrl = options.moduleUrl ?? import.meta.url;
  if (options.source ?? moduleUrl.endsWith('.ts')) {
    return { command: process.execPath, args: ['--import', requireFromModule.resolve('tsx'), fileURLToPath(new URL('./worker.ts', moduleUrl)), kind] };
  }
  return { command: process.execPath, args: [path.join(options.packageRoot ?? getDistribution().packageRoot, 'dist', 'worker.js'), kind] };
}
