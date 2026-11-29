import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cliName, currentNames, getDistribution, readProductEnv } from './distribution.js';
import { initializeUpdateInstallation, registerManagedSkill } from './update-store.js';

const truthy = new Set(['1', 'true']);

function enabled(value: string | undefined): boolean {
  return truthy.has((value || '').trim().toLowerCase());
}

async function listFiles(root: string, relative = ''): Promise<string[]> {
  const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const entryRelative = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(root, entryRelative)));
    else if (entry.isFile()) files.push(entryRelative);
  }
  return files;
}

async function verifyBundledSkillInstallation(options: { packageRoot: string; skillName: string }): Promise<void> {
  const bundledRoot = path.join(options.packageRoot, 'skills', options.skillName);
  const home = os.homedir();
  const claudeHome = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');
  const targets = [
    path.join(home, '.agents', 'skills', options.skillName),
    path.join(claudeHome, 'skills', options.skillName)
  ];
  const bundledFiles = await listFiles(bundledRoot);
  const mismatches: string[] = [];
  for (const target of targets) {
    for (const relative of bundledFiles) {
      try {
        const [expected, actual] = await Promise.all([
          fs.readFile(path.join(bundledRoot, relative)),
          fs.readFile(path.join(target, relative))
        ]);
        if (!expected.equals(actual)) mismatches.push(path.join(target, relative));
      } catch {
        mismatches.push(path.join(target, relative));
      }
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`installed skill does not match the bundled package files: ${mismatches.join(', ')}`);
  }
}

/**
 * The package `postinstall` step of a global installation: installs the
 * distribution's bundled Skill, verifies it and registers the installation with the
 * updater. The distribution's `scripts/postinstall.mjs` establishes its distribution
 * (identity, package root) first and returns the exit code of this.
 */
export async function runPostinstall(): Promise<number> {
  const name = cliName();
  const prefix = `[${name}]`;
  if (enabled(readProductEnv('SKIP_AUTO_SKILL_INSTALL'))) {
    initializeUpdateInstallation(undefined, true);
    console.log(`${prefix} Skipped automatic bundled skill installation.`);
    return 0;
  }
  try {
    const { installSkill } = await import('./skill.js');
    const result = await installSkill();
    await verifyBundledSkillInstallation({ packageRoot: getDistribution().packageRoot, skillName: name });
    initializeUpdateInstallation();
    registerManagedSkill(name);
    console.log(`${prefix} Installed bundled ${result.skill} skill for Codex, Cursor, and Claude Code.`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${prefix} Automatic bundled skill installation failed: ${message}`);
    if (error && typeof error === 'object' && 'hint' in error && typeof error.hint === 'string') {
      console.error(`${prefix} ${error.hint}`);
    }
    console.error(
      `${prefix} Retry the CLI installation, or set ${currentNames().envPrefix}SKIP_AUTO_SKILL_INSTALL=1 and run \`${name} skill install --json\` afterward. A CLI-only installation does not check the installed Skill and can discard edits made to it, so first copy out any content reported above.`
    );
    return 1;
  }
}
