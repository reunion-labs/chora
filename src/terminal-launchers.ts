import { cmuxLauncher } from './cmux.js';
import type { TerminalLauncher } from './plugin-api.js';
import { getPluginRegistry, guardPlugin } from './plugins.js';

const guarded = new WeakMap<TerminalLauncher, TerminalLauncher>();

/**
 * Every terminal launcher in registration order (the built-in cmux first, then the
 * loaded plugins' in load order), then stably by `resultOrder`. Plugin launchers are
 * guarded so that an exception that is not a core error names the plugin.
 */
export function terminalLaunchers(): TerminalLauncher[] {
  const fromPlugins = getPluginRegistry().plugins.flatMap((plugin) => (plugin.terminalLaunchers ?? []).map((launcher) => {
    let result = guarded.get(launcher);
    if (!result) {
      result = guardPlugin(plugin.name, launcher);
      guarded.set(launcher, result);
    }
    return result;
  }));
  return [cmuxLauncher, ...fromPlugins].sort((left, right) => (left.resultOrder ?? 0) - (right.resultOrder ?? 0));
}

export function findTerminalLauncher(id: string): TerminalLauncher | undefined {
  return terminalLaunchers().find((launcher) => launcher.id === id);
}
