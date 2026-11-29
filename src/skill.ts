import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cliName, currentNames, getDistribution } from './distribution.js';
import { configError, validationError } from './errors.js';
import { run, type RunResult } from './shell.js';
import { beginSkillReplacement, discoverInstallation, preflightManagedSkill, registerManagedSkill, selectedRoot, verifyManagedSkills } from './update-store.js';
import { acquireUpdateLock } from './update.js';

// The bundled Skill is named after the product; its payload lives under
// `<packageRoot>/skills/<name>` of the distribution package.
export function skillName(): string { return currentNames().skillName; }
export function bundledSkillNames(): string[] { return [skillName()]; }
export const DEFAULT_SKILL_AGENTS = ['codex', 'cursor', 'claude-code'] as const;
export type SkillInstallScope = 'global' | 'project';

// The underlying `skills` CLI can still touch git or filesystem paths. These
// commands run in the foreground, so keep a hard timeout and report the timeout
// through the normal structured command failure path.
export const SKILL_COMMAND_TIMEOUT_MS = 5 * 60 * 1000;

export interface InstallSkillOptions {
  source?: string;
  skill?: string;
  agents?: string[];
  scope?: SkillInstallScope;
  dryRun?: boolean;
  timeoutMs?: number;
  run?: typeof run;
}

export interface InstallSkillResult {
  skill: string;
  source: string;
  command: string[];
  dryRun: boolean;
  installed: boolean;
  stdout?: string;
  stderr?: string;
}

export interface UpdateSkillOptions {
  skill?: string;
  scope?: SkillInstallScope;
  dryRun?: boolean;
  timeoutMs?: number;
  run?: typeof run;
}

export interface UpdateSkillResult {
  skill: string;
  command: string[];
  dryRun: boolean;
  updated: boolean;
  stdout?: string;
  stderr?: string;
}

interface LockedSkillEntry {
  source?: unknown;
  sourceType?: unknown;
  sourceUrl?: unknown;
  skillPath?: unknown;
  ref?: unknown;
}

function defaultPackageRoot(): string {
  return getDistribution().packageRoot;
}

export function defaultBundledSkillSource(skill = skillName()): string {
  return path.join(defaultPackageRoot(), 'skills', skill);
}

export function defaultSkillsCliPath(): string {
  return path.join(defaultPackageRoot(), 'node_modules', 'skills', 'bin', 'cli.mjs');
}

export function resolveSource(argSource?: string, packageJsonPath?: string, skill = skillName()): string {
  const trimmed = argSource?.trim();
  if (trimmed) {
    return bundledSkillNames().includes(skill) && fs.existsSync(trimmed) && fs.existsSync(defaultBundledSkillSource(skill)) && fs.realpathSync(trimmed) === fs.realpathSync(defaultBundledSkillSource(skill))
      ? defaultBundledSkillSource(skill) : trimmed;
  }
  const bundledSkill = bundledSkillNames().includes(skill) ? skill : skillName();
  const source = packageJsonPath
    ? path.join(path.dirname(packageJsonPath), 'skills', bundledSkill)
    : defaultBundledSkillSource(bundledSkill);
  if (fs.existsSync(path.join(source, 'SKILL.md'))) {
    return source;
  }
  throw configError(
    `Bundled ${bundledSkill} skill is missing from the installed package.`,
    `Reinstall ${currentNames().packageName}, or pass an explicit local path, Git URL, or GitHub shorthand to \`${cliName()} skill install <source>\`.`,
    { skill: bundledSkill, source }
  );
}

export function buildInstallCommand(options: {
  source: string;
  skill: string;
  agents?: string[];
  scope?: SkillInstallScope;
  skillsCliPath?: string;
  nodePath?: string;
}): string[] {
  const agents = normalizeAgents(options.agents);
  const command = [
    options.nodePath || process.execPath,
    options.skillsCliPath || defaultSkillsCliPath(),
    'add',
    options.source,
    '--skill',
    options.skill,
    '--agent',
    ...agents,
    '--yes'
  ];
  if ((options.scope || 'global') === 'global') {
    command.push('--global');
  }
  return command;
}

function buildAddCommand(options: {
  source: string;
  skill: string;
  agents?: string[];
  scope?: SkillInstallScope;
  skillsCliPath?: string;
  nodePath?: string;
}): string[] {
  const command = [
    options.nodePath || process.execPath,
    options.skillsCliPath || defaultSkillsCliPath(),
    'add',
    options.source,
    '--skill',
    options.skill
  ];
  if (options.agents) {
    command.push('--agent', ...normalizeAgents(options.agents));
  }
  command.push('--yes');
  if ((options.scope || 'global') === 'global') {
    command.push('--global');
  }
  return command;
}

function normalizeAgents(agents: string[] | undefined): string[] {
  const normalized = (agents && agents.length > 0 ? agents : [...DEFAULT_SKILL_AGENTS])
    .map((agent) => agent.trim())
    .filter(Boolean);
  if (normalized.length === 0) {
    throw validationError('No target agents were provided.', 'Pass at least one --agent value.', {
      defaultAgents: [...DEFAULT_SKILL_AGENTS]
    });
  }
  return normalized;
}

function lockSkillOperation(skill: string, scope: SkillInstallScope): () => void {
  const installation = bundledSkillNames().includes(skill) && scope === 'global' ? discoverInstallation().installation : undefined;
  if (!installation) return () => undefined;
  const release = acquireUpdateLock(installation.root);
  if (!release) throw validationError('Another CLI or Skill update owns this installation.', `Inspect ${cliName()} update status; retry after it completes, or use update recover for an abandoned lock.`);
  try {
    if (selectedRoot(installation.root) !== defaultPackageRoot()) throw validationError('This Skill command pinned an older CLI generation.', 'Run the Skill command again in a new process so it uses the active package payload.');
    if (installation.skills.length > 0) verifyManagedSkills(installation, selectedRoot(installation.root));
    return release;
  } catch (error) { release(); throw error; }
}

export async function installSkill(options: InstallSkillOptions = {}): Promise<InstallSkillResult> {
  const skill = options.skill?.trim() || skillName();
  const source = resolveSource(options.source, undefined, skill);
  const command = buildInstallCommand({
    source,
    skill,
    agents: options.agents,
    scope: options.scope
  });
  const dryRun = Boolean(options.dryRun);
  const result: InstallSkillResult = {
    skill,
    source,
    command,
    dryRun,
    installed: false
  };
  if (dryRun) {
    return result;
  }
  const release = lockSkillOperation(skill, options.scope || 'global');
  let replacement: ReturnType<typeof beginSkillReplacement>;
  try {
    const global = (options.scope || 'global') === 'global';
    if (global && source === defaultBundledSkillSource(skill)) preflightManagedSkill(skill, source, normalizeAgents(options.agents));
    if (global && bundledSkillNames().includes(skill)) replacement = beginSkillReplacement(skill, normalizeAgents(options.agents));
    const runner = options.run || run;
    const runResult: RunResult = runner(command[0], command.slice(1), {
      allowFailure: true,
      timeoutMs: options.timeoutMs ?? SKILL_COMMAND_TIMEOUT_MS
    });
    if (runResult.status !== 0) {
      const skillFlag = skill === skillName() ? '' : ` --skill ${skill}`;
      throw validationError(
        `Failed to install the ${cliName()} skill.`,
        `Verify the source and retry \`${cliName()} skill install <source>${skillFlag}\`. The command can fail when the local bundled skills CLI is missing, the source is invalid, or the command times out.`,
        {
          skill,
          source,
          command,
          status: runResult.status,
          stdout: runResult.stdout,
          stderr: runResult.stderr
        }
      );
    }
    if (global && source === defaultBundledSkillSource(skill) && normalizeAgents(options.agents).every((agent) => DEFAULT_SKILL_AGENTS.includes(agent as typeof DEFAULT_SKILL_AGENTS[number]))) {
      registerManagedSkill(skill, undefined, undefined, undefined, normalizeAgents(options.agents));
      replacement?.commitManaged();
    } else replacement?.commitCustom();
    result.installed = true;
    result.stdout = runResult.stdout;
    result.stderr = runResult.stderr;
    return result;
  } finally {
    try { if (!result.installed) replacement?.rollback(); }
    finally { release(); }
  }
}

export function buildUpdateCommand(options: {
  skill: string;
  source?: string;
  agents?: string[];
  scope?: SkillInstallScope;
  skillsCliPath?: string;
  nodePath?: string;
}): string[] {
  return buildAddCommand({
    source: options.source || defaultBundledSkillSource(),
    skill: options.skill,
    agents: options.agents,
    scope: options.scope,
    skillsCliPath: options.skillsCliPath,
    nodePath: options.nodePath
  });
}

function lockedSkillPath(scope: SkillInstallScope): string {
  return scope === 'global'
    ? path.join(os.homedir(), '.agents', '.skill-lock.json')
    : path.join(process.cwd(), 'skills-lock.json');
}

function readLockedSkill(skill: string, scope: SkillInstallScope): { entry?: LockedSkillEntry; lockPath: string } {
  const lockPath = lockedSkillPath(scope);
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { skills?: unknown };
    if (!parsed.skills || typeof parsed.skills !== 'object') {
      return { lockPath };
    }
    const entry = (parsed.skills as Record<string, LockedSkillEntry>)[skill];
    return { entry, lockPath };
  } catch {
    return { lockPath };
  }
}

function formatSourceWithRef(source: string, ref: unknown): string {
  return typeof ref === 'string' && ref.trim() ? `${source}#${ref.trim()}` : source;
}

function skillFolderFromPath(skillPath: string): string {
  let folder = skillPath;
  if (folder.endsWith('/SKILL.md')) {
    folder = folder.slice(0, -9);
  } else if (folder.endsWith('SKILL.md')) {
    folder = folder.slice(0, -8);
  }
  return folder.endsWith('/') ? folder.slice(0, -1) : folder;
}

function sourceFromLockedSkill(entry: LockedSkillEntry, scope: SkillInstallScope): string | undefined {
  const source = typeof entry.source === 'string' ? entry.source.trim() : '';
  const sourceUrl = typeof entry.sourceUrl === 'string' ? entry.sourceUrl.trim() : '';
  const sourceType = typeof entry.sourceType === 'string' ? entry.sourceType : '';
  const skillPath = typeof entry.skillPath === 'string' ? entry.skillPath.trim() : '';

  if (scope === 'project') {
    if (sourceType === 'local' || sourceType === 'node_modules') {
      return undefined;
    }
    return source ? formatSourceWithRef(source, entry.ref) : undefined;
  }

  if (source && skillPath) {
    const folder = skillFolderFromPath(skillPath);
    return formatSourceWithRef(folder ? `${source}/${folder}` : source, entry.ref);
  }
  if (sourceUrl) {
    return formatSourceWithRef(sourceUrl, entry.ref);
  }
  if (source) {
    return formatSourceWithRef(source, entry.ref);
  }
  return undefined;
}

function resolveUpdateSource(skill: string, scope: SkillInstallScope): string {
  if (bundledSkillNames().includes(skill)) {
    return resolveSource(undefined, undefined, skill);
  }
  const { entry, lockPath } = readLockedSkill(skill, scope);
  if (!entry) {
    throw validationError(
      'No installed skill matched the update request.',
      `No ${scope} skills lock entry exists for "${skill}". Run \`${cliName()} skill install <source> --skill ${skill}\` and retry \`${cliName()} skill update ${skill}${scope === 'project' ? ' --project' : ''}\`.`,
      { skill, scope, lockPath }
    );
  }
  const source = sourceFromLockedSkill(entry, scope);
  if (!source) {
    throw validationError(
      'Installed skill cannot be updated automatically.',
      `The ${scope} skills lock entry for "${skill}" does not include an updateable source. Reinstall it with \`${cliName()} skill install <source> --skill ${skill}\`.`,
      { skill, scope, lockPath, entry }
    );
  }
  return source;
}

export async function updateSkill(options: UpdateSkillOptions = {}): Promise<UpdateSkillResult> {
  const skill = options.skill?.trim() || skillName();
  const scope = options.scope || 'global';
  const source = resolveUpdateSource(skill, scope);
  const command = buildUpdateCommand({
    skill,
    source,
    agents: bundledSkillNames().includes(skill) ? [...DEFAULT_SKILL_AGENTS] : undefined,
    scope
  });
  const dryRun = Boolean(options.dryRun);
  const result: UpdateSkillResult = {
    skill,
    command,
    dryRun,
    updated: false
  };
  if (dryRun) {
    return result;
  }
  const release = lockSkillOperation(skill, scope);
  let replacement: ReturnType<typeof beginSkillReplacement>;
  try {
    if (scope === 'global' && bundledSkillNames().includes(skill)) {
      preflightManagedSkill(skill, source, [...DEFAULT_SKILL_AGENTS]);
      replacement = beginSkillReplacement(skill, [...DEFAULT_SKILL_AGENTS]);
    }
    const runner = options.run || run;
    const runResult: RunResult = runner(command[0], command.slice(1), {
      allowFailure: true,
      timeoutMs: options.timeoutMs ?? SKILL_COMMAND_TIMEOUT_MS
    });
    if (runResult.status !== 0) {
      const installHint = skill === skillName() ? '<source>' : `<source> --skill ${skill}`;
      const retryHint = skill === skillName() ? '' : ` ${skill}`;
      throw validationError(
        `Failed to update the ${cliName()} skill.`,
        `Ensure the skill is installed (\`${cliName()} skill install ${installHint}\`), then retry \`${cliName()} skill update${retryHint}\`. Invalid local skills state or a command timeout can also cause this.`,
        {
          skill,
          command,
          status: runResult.status,
          stdout: runResult.stdout,
          stderr: runResult.stderr
        }
      );
    }
    if (scope === 'global' && bundledSkillNames().includes(skill)) {
      registerManagedSkill(skill);
      replacement?.commitManaged();
    }
    result.updated = true;
    result.stdout = runResult.stdout;
    result.stderr = runResult.stderr;
    return result;
  } finally {
    try { if (!result.updated) replacement?.rollback(); }
    finally { release(); }
  }
}
