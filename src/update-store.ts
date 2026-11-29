import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { cliName, currentNames, getDistribution, readInstallationEnv } from './distribution.js';

// The package the updater manages, its Skills and the distribution root come from
// the distribution context, never from this file's location.
export function updatePackage(): string { return currentNames().packageName; }
export function updateSkills(): string[] { return [currentNames().skillName]; }
export function packageRoot(): string { return getDistribution().packageRoot; }
// The updater's root: the launcher's explicit root, else the distribution root.
export function updateRoot(): string { return readInstallationEnv('UPDATE_ROOT') || packageRoot(); }
// `lib/node_modules/<package>` under the npm global prefix.
function installSuffix(): string { return path.join(...currentNames().installSegments); }
export interface ManagedSkill { name: string; target: string; digest: string }
export interface Installation {
  schemaVersion: 1; root: string; prefix: string; home: string; node: string;
  bootstrapVersion: string; cliOnly: boolean; skills: ManagedSkill[]; customSkills?: ManagedSkill[];
  source: { resolved: string; integrity: string };
}
export interface Discovery { supported: boolean; reason: string; hint: string; installation?: Installation }
export function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
export function atomicJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}
export function updatePaths(root: string) {
  const store = path.join(root, '.updates');
  return { store, receipt: path.join(store, 'installation.json'), current: path.join(store, 'current'),
    config: path.join(store, 'config.json'), state: path.join(store, 'state.json'),
    lock: path.join(store, 'lock'), log: path.join(store, 'events.jsonl'), generations: path.join(store, 'generations') };
}
export function digestTree(root: string, skip: (relative: string) => boolean = () => false): string {
  const hash = createHash('sha256');
  function walk(directory: string, relative: string): void {
    for (const name of fs.readdirSync(directory).sort()) {
      if (skip(path.join(relative, name))) continue;
      const file = path.join(directory, name), rel = path.join(relative, name), stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error(`Skill content contains a symlink: ${file}`);
      if (stat.isDirectory()) { hash.update(`directory:${rel}\0`); walk(file, rel); }
      else if (stat.isFile()) { hash.update(`file:${rel}\0`); hash.update(fs.readFileSync(file)); }
      else throw new Error(`Unsupported Skill content: ${file}`);
    }
  }
  walk(root, '');
  return hash.digest('hex');
}
/**
 * Digest of a distribution's `dist` directory: the value of the state field `runtimeDigest`. It is the only rule earlier
 * bootstraps know (their `update recover` compares exactly this), so it never changes meaning.
 */
export function runtimeDigest(root: string): string {
  return digestTree(path.join(root, 'dist'));
}
/**
 * Digest of the full runtime of a distribution that bundles packages: `dist` plus every package listed in `bundleDependencies` (under
 * `<root>/node_modules/<name>`, without nested `node_modules`), in sorted name order, because such a distribution keeps
 * its real runtime there. Stored in the state field `bundledRuntimeDigest`, next to the unchanged `runtimeDigest`.
 */
export function bundledRuntimeDigest(root: string): string {
  const hash = createHash('sha256');
  hash.update(`dist\0${runtimeDigest(root)}\n`);
  const bundled = readJson<{ bundleDependencies?: unknown }>(path.join(root, 'package.json'))?.bundleDependencies;
  const names = Array.isArray(bundled) ? bundled.filter((name): name is string => typeof name === 'string').sort() : [];
  for (const name of names) {
    hash.update(`${name}\0${digestTree(path.join(root, 'node_modules', name), (relative) => relative === 'node_modules')}\n`);
  }
  return hash.digest('hex');
}
export function linkAtomic(target: string, link: string): void {
  const temporary = `${link}.${randomUUID()}.tmp`;
  fs.symlinkSync(target, temporary, 'dir');
  fs.renameSync(temporary, link);
}
export function selectedRoot(root: string): string {
  const current = updatePaths(root).current;
  if (!fs.existsSync(current)) return root;
  const selected = fs.realpathSync(current);
  if (selected !== root && !selected.startsWith(`${updatePaths(root).generations}${path.sep}`)) {
    throw new Error('Update pointer is outside this installation.');
  }
  return selected;
}
export function discoverInstallation(root = updateRoot(), home = os.homedir()): Discovery {
  const hint = 'Use the installer that owns this copy (source: git pull/build; npm link: update its source; npx: rerun with an explicit version; project: update its dependency; other installers: their upgrade command).';
  const reject = (reason: string): Discovery => ({ supported: false, reason, hint });
  if (process.platform === 'win32') return reject('unsupported-platform');
  const suffix = installSuffix();
  if (!root.endsWith(`${path.sep}${suffix}`) || fs.realpathSync(root) !== root) return reject('not-npm-global');
  const prefix = root.slice(0, -(suffix.length + 1));
  const receipt = readJson<Installation>(updatePaths(root).receipt);
  if (!receipt) return reject('missing-installation-receipt');
  if (receipt.schemaVersion !== 1 || receipt.root !== root || receipt.prefix !== prefix || receipt.home !== home || !Array.isArray(receipt.skills)) return reject('installation-identity-mismatch');
  const pkg = readJson<{ name: string; version: string }>(path.join(root, 'package.json'));
  if (!pkg || pkg.name !== updatePackage() || pkg.version !== receipt.bootstrapVersion || receipt.node !== fs.realpathSync(process.execPath)) return reject('package-or-node-identity-mismatch');
  const bin = path.join(prefix, 'bin', cliName());
  if (!fs.existsSync(bin) || fs.realpathSync(bin) !== path.join(root, 'dist', 'launcher.js')) return reject('entry-path-mismatch');
  return { supported: true, reason: 'npm-global', hint: '', installation: receipt };
}
/** Called only by the explicitly requested npm global installation lifecycle. */
export function initializeUpdateInstallation(root = packageRoot(), cliOnly = false, home = os.homedir()): void {
  const suffix = installSuffix();
  if (process.platform === 'win32' || !root.endsWith(`${path.sep}${suffix}`) || fs.realpathSync(root) !== root) return;
  const paths = updatePaths(root);
  const pkg = readJson<{ name: string; version: string }>(path.join(root, 'package.json'));
  if (!pkg || pkg.name !== updatePackage()) throw new Error('Unexpected installed package identity.');
  const receipt: Installation = { schemaVersion: 1, root, prefix: root.slice(0, -(suffix.length + 1)), home,
    node: fs.realpathSync(process.execPath), bootstrapVersion: pkg.version, cliOnly, skills: [],
    source: { resolved: process.env.npm_package_resolved || '', integrity: process.env.npm_package_integrity || '' } };
  fs.mkdirSync(paths.store, { recursive: true });
  linkAtomic(root, paths.current);
  atomicJson(paths.receipt, receipt);
}
// npm moves the installed package to a `.<name>-<hash>` sibling before the new package's install
// scripts run and moves it back if they fail, so content edited through an own link that now
// dangles is still there and can be compared with that installation's receipt.
function retiredSkillModified(root: string, name: string, target: string): boolean {
  const parent = path.dirname(root), prefix = `.${path.basename(root)}-`;
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const retiredRoot = path.join(parent, entry.name), retired = updatePaths(retiredRoot);
    const receipt = readJson<Installation>(retired.receipt);
    const skill = receipt?.root === root && Array.isArray(receipt.skills) ? receipt.skills.find((item) => item.name === name && item.target === target) : undefined;
    if (!skill || !fs.lstatSync(retired.current, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    const pointer = path.resolve(retired.store, fs.readlinkSync(retired.current));
    if (pointer !== root && !pointer.startsWith(`${updatePaths(root).generations}${path.sep}`)) continue;
    const content = path.join(retiredRoot, path.relative(root, pointer), 'skills', name);
    if (fs.existsSync(content) && digestTree(content) !== skill.digest) return true;
  }
  return false;
}
/** Protect existing targets before the community installer can remove them. */
export function preflightManagedSkill(name: string, source: string, agents: readonly string[], root = updateRoot(), home = os.homedir(), claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')): void {
  const receipt = readJson<Installation>(updatePaths(root).receipt);
  if (!receipt && !root.endsWith(installSuffix())) return;
  const targets = [path.join(home, '.agents', 'skills', name)];
  if (agents.includes('claude-code')) targets.push(path.join(claudeHome, 'skills', name));
  const expected = digestTree(source);
  for (const target of targets) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(target); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const custom = receipt?.customSkills?.find((skill) => skill.name === name && skill.target === target);
    if (custom && digestTree(target) === custom.digest && (!stat.isSymbolicLink() || (target !== targets[0] && path.resolve(path.dirname(target), fs.readlinkSync(target)) === targets[0]))) continue;
    if (stat.isSymbolicLink()) {
      const resolvedLink = path.resolve(path.dirname(target), fs.readlinkSync(target));
      // Only this installation links into its own store. The receipt cannot vouch for such a link: an npm
      // reinstall replaces the package directory, receipt included, before postinstall, and a CLI-only
      // reinstall records no Skills.
      const owned = resolvedLink === path.join(updatePaths(root).current, 'skills', name);
      const standardClaude = target !== targets[0] && resolvedLink === targets[0];
      if (!owned && !standardClaude) throw new Error(`Unmanaged Skill link: ${target}. Preserve it before explicitly reinstalling.`);
      if (!fs.existsSync(target)) {
        if (retiredSkillModified(root, name, target)) throw new Error(`Modified or unowned Skill content: ${target}. Copy its files out (for example cp -RL ${target} <backup>) before reinstalling; moving the link does not keep them. If nothing was edited, an interrupted automatic update can cause this: run ${cliName()} update recover --json and retry.`);
        continue;
      }
    }
    if (digestTree(target) !== expected) throw new Error(`Modified or unowned Skill content: ${target}. Preserve it before explicitly reinstalling.`);
  }
}

export function beginSkillReplacement(name: string, agents: readonly string[], root = updateRoot(), home = os.homedir(), claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')) {
  const paths = updatePaths(root), receipt = readJson<Installation>(paths.receipt);
  if (!receipt || !updateSkills().includes(name)) return undefined;
  const targets = [path.join(home, '.agents', 'skills', name)];
  if (agents.includes('claude-code')) targets.push(path.join(claudeHome, 'skills', name));
  const changes: Array<{ target: string; backup?: string }> = [];
  const rollback = () => {
    for (const { target, backup } of [...changes].reverse()) {
      fs.rmSync(target, { recursive: true, force: true });
      if (backup) fs.renameSync(backup, target);
    }
  };
  try {
    for (const target of targets) {
      let stat: fs.Stats;
      try { stat = fs.lstatSync(target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        changes.push({ target });
        continue;
      }
      if (!stat.isDirectory() && !stat.isSymbolicLink()) throw new Error(`Unsupported Skill target: ${target}`);
      const backup = `${target}${currentNames().backupInfix}${randomUUID()}`;
      fs.renameSync(target, backup);
      changes.push({ target, backup });
    }
  } catch (error) { rollback(); throw error; }
  return {
    rollback,
    /** After bundled registration, drops displaced links and copies of the registered payload; other backups stay. */
    commitManaged() {
      for (const { backup } of changes) {
        if (backup && redundantBackup(backup, () => digestTree(path.join(selectedRoot(root), 'skills', name)))) removeBackup(backup);
      }
    },
    commitCustom() {
      const custom = targets.map((target) => ({ name, target, digest: digestTree(target) }));
      receipt.skills = receipt.skills.filter((skill) => !targets.includes(skill.target));
      receipt.customSkills = [...(receipt.customSkills || []).filter((skill) => !targets.includes(skill.target)), ...custom];
      if (name === currentNames().skillName) receipt.cliOnly = !receipt.skills.some((skill) => skill.name === name);
      atomicJson(paths.receipt, receipt);
    }
  };
}

export function topLevelCommand(argv: string[]): { command?: string; subcommand?: string } {
  const commands: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--root' || arg === '--log-dir') { index++; continue; }
    if (!arg.startsWith('-')) commands.push(arg);
    if (commands.length === 2) break;
  }
  return { command: commands[0], subcommand: commands[1] };
}

/** Explicit bundled Skill installation opts this exact, verified payload into updates. */
export function registerManagedSkill(name: string, root = updateRoot(), home = os.homedir(), claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), agents: readonly string[] = ['codex', 'cursor', 'claude-code']): void {
  const paths = updatePaths(root), receipt = readJson<Installation>(paths.receipt);
  if (!receipt || !updateSkills().includes(name)) return;
  const active = selectedRoot(root), bundled = path.join(active, 'skills', name), digest = digestTree(bundled);
  if (agents.some((agent) => !['codex', 'cursor', 'claude-code'].includes(agent))) return;
  const targets = [path.join(home, '.agents', 'skills', name)];
  if (agents.includes('claude-code')) targets.push(path.join(claudeHome, 'skills', name));
  // Validate every destination before changing any of them. A same-content
  // symlink into a source checkout is still user-owned and must remain intact.
  const desired = path.join(paths.current, 'skills', name);
  for (const target of targets) {
    if (!fs.existsSync(target) || digestTree(target) !== digest) throw new Error(`Skill readback failed: ${target}`);
    if (fs.lstatSync(target).isSymbolicLink()) {
      const real = fs.realpathSync(target);
      if (real !== bundled && (target === targets[0] || real !== fs.realpathSync(targets[0]))) throw new Error(`Unmanaged Skill link: ${target}`);
    }
  }
  const changes: Array<{ target: string; backup?: string; link?: string }> = [];
  try {
    for (const target of targets) {
      if (fs.lstatSync(target).isSymbolicLink()) {
        const link = fs.readlinkSync(target);
        linkAtomic(desired, target);
        changes.push({ target, link });
      } else {
        const backup = `${target}${currentNames().backupInfix}${randomUUID()}`;
        fs.renameSync(target, backup);
        changes.push({ target, backup });
        fs.symlinkSync(desired, target, 'dir');
      }
    }
    receipt.skills = receipt.skills.filter((skill) => !targets.includes(skill.target));
    receipt.skills.push(...targets.map((target) => ({ name, target, digest })));
    if (receipt.customSkills) receipt.customSkills = receipt.customSkills.filter((skill) => !targets.includes(skill.target));
    if (name === currentNames().skillName) receipt.cliOnly = false;
    atomicJson(paths.receipt, receipt);
  } catch (error) {
    for (const change of changes.reverse()) {
      if (change.backup) {
        if (fs.existsSync(change.target)) fs.unlinkSync(change.target);
        fs.renameSync(change.backup, change.target);
      } else if (change.link) linkAtomic(change.link, change.target);
    }
    throw error;
  }
  // The readback above ran before the move, so a directory written to since then must stay.
  for (const { backup } of changes) if (backup && redundantBackup(backup, () => digest)) removeBackup(backup);
}
function redundantBackup(backup: string, payloadDigest: () => string): boolean {
  try { return fs.lstatSync(backup).isSymbolicLink() || digestTree(backup) === payloadDigest(); }
  catch { return false; }
}
function removeBackup(backup: string): void {
  try { fs.rmSync(backup, { recursive: true, force: true }); }
  catch { /* The receipt is already written, so a backup that cannot be removed only stays behind. */ }
}
export function verifyManagedSkills(installation: Installation, active: string): void {
  if (!installation.cliOnly && !installation.skills.some((skill) => skill.name === currentNames().skillName)) throw new Error(`Base Skill is not registered; run ${cliName()} skill install.`);
  for (const skill of installation.skills) {
    if (!updateSkills().includes(skill.name)) throw new Error('Unrecognized managed Skill.');
    const desired = path.join(updatePaths(installation.root).current, 'skills', skill.name);
    if (!fs.lstatSync(skill.target).isSymbolicLink() || path.resolve(path.dirname(skill.target), fs.readlinkSync(skill.target)) !== desired) throw new Error(`Skill link conflict: ${skill.target}`);
    const bundled = path.join(active, 'skills', skill.name);
    if (digestTree(skill.target) !== skill.digest || digestTree(bundled) !== skill.digest) throw new Error(`Modified Skill content: ${skill.target}`);
  }
}
