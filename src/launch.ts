import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDistribution, installationEnv, setDistribution } from './distribution.js';
import type { ProductIdentity } from './identity.js';
import type { Plugin } from './plugin-api.js';
import { selectedRoot, topLevelCommand } from './update-store.js';

export async function launch(argv = process.argv): Promise<void> {
  // The distribution package root, not this file's location: a distribution that
  // wraps the core passes its own root through runDistribution.
  const root = getDistribution().packageRoot;
  const { command, subcommand } = topLevelCommand(argv.slice(2));
  const control = command === 'update' && ['status', 'config', 'recover'].includes(subcommand || '');
  // Recovery controls must remain reachable even if an active entry is damaged.
  const active = control ? root : selectedRoot(root);
  Object.assign(process.env, installationEnv('UPDATE_ROOT', root));
  // Resolve once. Every later module/resource lookup stays in this generation.
  // The generation is a file tree with its own module instances: its entry
  // (`dist/index.js`) establishes the distribution itself, as `dist/update.js` and
  // `dist/worker.js` do; nothing is handed over from this process.
  const cli = await import(pathToFileURL(path.join(active, 'dist', 'index.js')).href) as { runCli: (args: string[]) => Promise<void> };
  const updater = await import(pathToFileURL(path.join(active, 'dist', 'update.js')).href) as { scheduleUpdate: (args: string[], root: string) => void };
  updater.scheduleUpdate(argv.slice(2), root);
  await cli.runCli(argv);
}

// The entry a distribution package calls once at start-up: it fixes the
// distribution context (identity, package root, bundled plugins; the version is
// read from that package) and then runs the launcher.
export async function runDistribution(options: { packageRoot: string; identity?: ProductIdentity; plugins?: readonly Plugin[]; argv?: string[] }): Promise<void> {
  setDistribution({ packageRoot: options.packageRoot, identity: options.identity, plugins: options.plugins });
  await launch(options.argv);
}
