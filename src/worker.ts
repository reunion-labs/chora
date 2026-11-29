import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bundledPlugins, getDistribution } from './distribution.js';
import { executeHookRun } from './hooks.js';
import { runPoolFillWorker } from './pool-dispatch.js';
import { executeUpdate } from './update.js';
import type { WorkerKind } from './worker-command.js';

/**
 * Runs one detached worker: `update`, `pool <root> <repo>`, `hooks <root> <run id>`
 * or `describe`, which prints the distribution the worker runs under. A
 * distribution's `dist/worker.js` establishes its distribution and then calls this.
 */
export async function runWorker(args: string[]): Promise<void> {
  const kind = args[0] as WorkerKind | undefined;
  if (kind === 'update') await executeUpdate({ automatic: true });
  else if (kind === 'pool') await runPoolFillWorker(args[1], args[2]);
  else if (kind === 'hooks') await executeHookRun(args[1], args[2]);
  else if (kind === 'describe') {
    const { identity, packageRoot, version } = getDistribution();
    process.stdout.write(`${JSON.stringify({ identity, packageRoot, version, plugins: bundledPlugins().map((plugin) => plugin.name) })}\n`);
  } else {
    process.stderr.write(`Unknown worker kind: ${kind ?? '(none)'}\n`);
    process.exitCode = 2;
  }
}

/* c8 ignore next 3 -- Direct worker entry is exercised by subprocess integration tests. */
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runWorker(process.argv.slice(2));
}
