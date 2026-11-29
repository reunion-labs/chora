import { CliError } from './errors.js';
import { cliName } from './distribution.js';

/** Removed installer compatibility boundary. No discovery, install, or worker lives here. */
export type DepsMode = 'off';
export function depsRemoved(): never {
  throw new CliError('DEPS_REMOVED',
    'Automatic dependency installation and readiness inference were removed.', 1,
    `Commit the repo's own install script as a Repo lifecycle Hook. Examples: references/hook-examples/ in the installed ${cliName()} Skill; see "Dependency migration" in its references/lifecycle-hooks.md. Use hooks plan/status/wait/retry. Legacy context/deps records are historical only.`);
}
export function parseDepsMode(value: unknown): DepsMode {
  if (value === 'off') return 'off';
  return depsRemoved();
}
export function dependencyMigration(explicit = false) {
  return { status: 'removed', readiness: 'unverified', autoInstall: false,
    warning: explicit ? '--deps off is deprecated; no installer exists. It does not disable explicit lifecycle Hooks; to skip a repo\'s Hooks, set hooks: false on its entry in repos.yaml.' : null };
}
