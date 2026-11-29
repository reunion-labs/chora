#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);

function usage() {
  return [
    'Usage: check-changelog [--package-json <path>] [--changelog <path>]',
    '',
    'Checks that CHANGELOG.md contains a section for package.json version.'
  ].join('\n');
}

function readOption(name, fallback) {
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline) {
    return inline.slice(name.length + 1);
  }
  const index = args.indexOf(name);
  if (index >= 0) {
    const value = args[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`${name} requires a value`);
    }
    return value;
  }
  return fallback;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

try {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage());
    process.exit(0);
  }
  const unknown = args.filter((arg, index) => {
    if (['--package-json', '--changelog'].includes(args[index - 1])) {
      return false;
    }
    return !arg.startsWith('--package-json=') && !arg.startsWith('--changelog=') && !['--package-json', '--changelog'].includes(arg);
  });
  if (unknown.length > 0) {
    throw new Error(`unknown argument: ${unknown[0]}`);
  }

  const repoRoot = process.cwd();
  const packageJsonPath = path.resolve(readOption('--package-json', path.join(repoRoot, 'package.json')));
  const changelogPath = path.resolve(readOption('--changelog', path.join(repoRoot, 'CHANGELOG.md')));
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  if (!pkg.version || typeof pkg.version !== 'string') {
    throw new Error('package.json version must be a non-empty string');
  }
  const changelog = fs.readFileSync(changelogPath, 'utf8');
  const heading = new RegExp(`^##\\s+\\[?${escapeRegExp(pkg.version)}\\]?(?:\\s|$)`, 'm');
  if (!heading.test(changelog)) {
    throw new Error(
      `CHANGELOG.md is missing a section for package.json version ${pkg.version}. Add \`## ${pkg.version}\` before releasing.`
    );
  }
  console.log(`changelog:check passed for ${pkg.version}.`);
} catch (error) {
  console.error(`changelog:check: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
