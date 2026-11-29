import { createRequire } from 'node:module';
import semver from 'semver';
import { CliError } from './errors.js';
import { cliName, getDistribution } from './distribution.js';

// The Node.js requirement is the core's own; the version shown is the distribution's.
const packageJson = createRequire(import.meta.url)('../package.json') as { engines: { node: string } };

/** Returns the refusal for a Node.js release outside this package's `engines.node` range. */
export function unsupportedNodeError(node = process.versions.node): CliError | undefined {
  const required = packageJson.engines.node;
  const minimum = semver.minVersion(required) as semver.SemVer;
  // includePrerelease admits later nightlies, but it would also admit prereleases of the minimum itself.
  if (semver.satisfies(node, required, { includePrerelease: true }) && semver.gte(node, minimum)) {
    return undefined;
  }
  const major = minimum.major;
  return new CliError(
    'NODE_UNSUPPORTED',
    `${cliName()} ${getDistribution().version} requires Node.js ${required}; this process runs Node.js ${node}.`,
    1,
    `Switch to Node.js ${major} or newer (for example \`nvm install ${major} && nvm use ${major}\`), check \`node --version\`, then rerun. Nothing was run.`,
    { node, requiredNode: required, execPath: process.execPath, version: getDistribution().version }
  );
}
