import crypto from 'node:crypto';
import { resolveAgentRunner, type AgentRunner } from './agent-runners.js';
import fs from 'node:fs/promises';
import { HOOK_EXECUTABLE_HINT, hookExecutableProblem } from './hooks-executable.js';
import { assertHookListOrder, hookStage, sortByStage, type HookStage } from './hooks-order.js';
import path from 'node:path';
import { z } from 'zod';
import { configError } from './errors.js';
import { assertRepoPathsUsable, repoWorkingPath } from './manifest.js';
import { readRegistry } from './registry.js';
import { makeExecutableProbe, resolveExecutable } from './terminals.js';
import { currentNames } from './distribution.js';
import { defaultUserConfigEnv, userConfigDir } from './user-config.js';
import type { Manifest } from './types.js';
import { selectedHookDirectories } from './hooks-selection.js';

export const HOOK_EVENTS = [
  'workspace.create.before', 'workspace.create.after', 'workspace.repos.added',
  'workspace.destroy.before', 'workspace.destroy.after', 'workspace.operation.failed'
] as const;
export type HookEvent = typeof HOOK_EVENTS[number];

const text = z.string().regex(/^[^\0]*$/, 'NUL is not allowed');
const relativePath = text.min(1).refine((value) =>
  !path.isAbsolute(value) && !/[\\:]/.test(value) &&
  value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
'Use a relative path without empty, dot, parent, drive, or backslash segments');

const commonHook = {
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
  events: z.array(z.enum(HOOK_EVENTS)).min(1),
  enabled: z.boolean().default(false),
  resources: z.array(relativePath).default([]),
  mode: z.enum(['sync', 'async']).default('sync'),
  cwd: z.enum(['snapshot', 'repo']).default('snapshot'),
  timeout_ms: z.number().int().min(1).max(86_400_000).default(300_000),
  on_failure: z.enum(['block', 'warn']).default('block')
};
const scriptHookSchema = z.object({ ...commonHook,
  type: z.literal('script').optional(), script: relativePath,
  interpreter: text.min(1).optional(), args: z.array(text).default([])
}).strict();
const promptHookSchema = z.object({ ...commonHook,
  type: z.literal('prompt'), prompt_file: relativePath,
  executor: z.enum(['caller', 'runner']).default('runner'),
  runner: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/).optional()
}).strict().superRefine((hook, ctx) => {
  if (hook.executor === 'caller' && hook.mode === 'async') ctx.addIssue({ code: 'custom', message: 'Async caller Hooks are not supported.', path: ['executor'] });
  if (hook.executor === 'runner' && !hook.runner) ctx.addIssue({ code: 'custom', message: 'A runner name is required.', path: ['runner'] });
});
export const hookDefinitionSchema = z.union([scriptHookSchema, promptHookSchema]);
export type HookExecutor = 'caller' | 'runner';

export const hookConfigSchema = z.object({
  schema_version: z.literal(1),
  hooks: z.array(hookDefinitionSchema).default([])
}).strict();
export type HookDefinition = z.infer<typeof hookDefinitionSchema>;
export interface HookFile { relativePath: string; contents: Buffer; mode: number }
export interface HookConfig {
  configPath: string;
  base: string;
  subdirectory?: string;
  digest: string;
  hooks: HookDefinition[];
  files: HookFile[];
}
export interface HookPlanEntry {
  hook: HookDefinition;
  scope: 'global' | 'repo';
  repo: { name: string; canonical: string; path: string; taskBranch: string; subdirectory?: string } | null;
  configPath: string;
  digest: string;
  reason: 'disabled' | null;
  stage: HookStage;
  interpreterPath: string | null;
  runner?: AgentRunner;
  files: HookFile[];
}

export async function hookInterpreter(hook: HookDefinition): Promise<string | null> {
  if (hook.type === 'prompt' || !hook.interpreter) return null;
  // Relative interpreter paths depend on the invoking cwd and cannot describe a
  // durable tool. Bare names resolve through PATH; absolute names are explicit.
  if (/[\\/]/.test(hook.interpreter) && !path.isAbsolute(hook.interpreter)) {
    throw configError('Hook interpreter must be a PATH name or absolute executable.');
  }
  const resolved = resolveExecutable(hook.interpreter, makeExecutableProbe(defaultUserConfigEnv()));
  return resolved ? fs.realpath(resolved) : null;
}

// Files are an explicit execution closure. Never follow symlinks, including
// ancestor segments; no glob traversal and no implicit copy of a whole repo.
async function readHookFile(base: string, relative: string): Promise<HookFile> {
  let current = base;
  const baseStat = await fs.lstat(base);
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw configError('Hook base must be a real directory.', undefined, { base });
  }
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) {
      throw configError('Hook paths must not contain symlinks.', undefined, { path: current });
    }
  }
  const stat = await fs.stat(current);
  if (!stat.isFile()) {
    throw configError('Hook resources must name individual regular files.', undefined, { path: current });
  }
  return { relativePath: relative, contents: await fs.readFile(current), mode: stat.mode & 0o777 };
}

// The first of `.<name>/hooks.json` for the identity's name, then for each of its
// legacy names (none by default), that exists in the repository; the primary name's
// path when none does.
async function repoConfigRelative(base: string): Promise<string> {
  const { slugs } = currentNames();
  for (const slug of slugs) {
    try {
      await fs.lstat(path.join(base, `.${slug}`, 'hooks.json'));
      return `.${slug}/hooks.json`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return `.${slugs[0]}/hooks.json`;
}

export async function readHookConfig(base: string, scope: 'global' | 'repo', subdirectory?: string): Promise<HookConfig | null> {
  if (subdirectory !== undefined) relativePath.parse(subdirectory);
  const relative = scope === 'repo' ? await repoConfigRelative(base) : 'hooks.json';
  const configPath = path.join(base, relative);
  // Only a missing config is absent; inaccessible and malformed files fail closed.
  try {
    await fs.lstat(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const configFile = await readHookFile(base, relative);
  let raw: unknown;
  try { raw = JSON.parse(configFile.contents.toString('utf8')); }
  catch (error) { throw configError('Invalid lifecycle Hook JSON.', undefined, { configPath, error: (error as SyntaxError).message }); }
  const parsed = hookConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw configError('Invalid lifecycle Hook configuration.', undefined, { configPath, issues: parsed.error.issues });
  }
  const ids = new Set<string>();
  const files = new Map<string, HookFile>([[relative, configFile]]);
  for (const hook of parsed.data.hooks) {
    if (ids.has(hook.id) || new Set(hook.events).size !== hook.events.length) {
      throw configError('Duplicate Hook ID or event.', undefined, { configPath, hookId: hook.id });
    }
    ids.add(hook.id);
    if (scope === 'repo' && hook.events.includes('workspace.create.before')) {
      throw configError('Repo Hooks are unavailable before materialization.', undefined, { configPath, hookId: hook.id });
    }
    if (hook.cwd === 'repo' && (scope === 'global' || hook.events.some((event) =>
      event === 'workspace.destroy.before' || event === 'workspace.destroy.after' || event === 'workspace.operation.failed'))) {
      throw configError('Destroy and failure Hooks require snapshot cwd; global Hooks always use snapshot cwd.', undefined, { configPath, hookId: hook.id });
    }
    for (const file of [hook.type === 'prompt' ? hook.prompt_file : hook.script, ...hook.resources]) {
      if (!files.has(file)) files.set(file, await readHookFile(base, file));
    }
    if (hook.type === 'prompt') continue;
    if (!hook.interpreter && !(files.get(hook.script)!.mode & 0o111)) {
      throw configError('Hook script is not executable; specify an interpreter or set its executable bit.', undefined, { configPath, hookId: hook.id });
    }
    const contents = files.get(hook.script)!.contents;
    const header = contents.subarray(0, 4).toString('hex');
    if (!hook.interpreter && header.startsWith('2321')) {
      const shebang = /^#![ \t]*(\/[^\s\0]+)[ \t]*\r?\n/.exec(contents.subarray(0, 256).toString('utf8'));
      if (!shebang) throw configError('Use a nonempty absolute shebang without arguments, or declare interpreter explicitly.');
      hook.interpreter = shebang[1];
    }
    if (!hook.interpreter && !/^(2321|7f454c46|4d5a|feedface|feedfacf|cefaedfe|cffaedfe|cafebabe|bebafeca)/.test(header)) {
      throw configError('Direct Hook execution requires a shebang or a native executable; specify an interpreter for text scripts.', undefined, { configPath, hookId: hook.id });
    }
  }
  for (const event of HOOK_EVENTS) assertHookListOrder(configPath, event, parsed.data.hooks.filter((hook) => hook.events.includes(event)));
  const sorted = [...files.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en'));
  const hash = crypto.createHash('sha256');
  // A child digest also covers its repository-relative location and live cwd;
  // root digests omit it.
  if (subdirectory !== undefined) hash.update(JSON.stringify(['subdirectory', subdirectory]));
  for (const file of sorted) {
    hash.update(JSON.stringify([file.relativePath, file.mode, file.contents.length]));
    hash.update(file.contents);
  }
  return { configPath, base, ...(subdirectory !== undefined ? { subdirectory } : {}), digest: hash.digest('hex'), hooks: parsed.data.hooks, files: sorted };
}

// Lifecycle callers provide exact checkout-selected directories (full: ['.']).
// Only authoring inspection omits the list to discover configurations.
export async function readRepoHookConfigs(base: string, directories?: string[]): Promise<HookConfig[]> {
  const configs: HookConfig[] = [];
  if (directories?.length === 0) return configs;
  let baseStat;
  try { baseStat = await fs.lstat(base); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return configs; throw error; }
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) throw configError('Hook base must be a real directory.', undefined, { base });
  if (directories === undefined || directories.includes('.')) {
    const root = await readHookConfig(base, 'repo');
    if (root) configs.push(root);
  }
  const excluded = new Set(['.git', 'node_modules', ...currentNames().slugs.map((slug) => `.${slug}`)]);
  const children = new Set<string>();
  if (directories) {
    for (const directory of directories) {
      if (directory === '.') continue;
      relativePath.parse(directory);
      let current = base;
      let present = true;
      for (const segment of directory.split('/')) {
        current = path.join(current, segment);
        let stat;
        try { stat = await fs.lstat(current); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          present = false; break;
        }
        if (excluded.has(segment) || stat.isSymbolicLink() || !stat.isDirectory()) { present = false; break; }
      }
      if (present) children.add(directory);
    }
  } else {
    const visit = async (directory: string): Promise<void> => {
      for (const entry of await fs.readdir(path.join(base, directory), { withFileTypes: true })) {
        if (!entry.isDirectory() || excluded.has(entry.name)) continue;
        const child = directory ? `${directory}/${entry.name}` : entry.name;
        children.add(child);
        await visit(child);
      }
    };
    await visit('');
  }
  for (const directory of [...children].sort()) {
    const config = await readHookConfig(path.join(base, directory), 'repo', directory);
    if (config) configs.push(config);
  }
  return configs;
}

// `hooks: false` on a registry entry turns off every Hook config of that repo.
// It is read at each plan and retry, so it also covers existing tasks.
export async function reposWithHooksOff(root: string): Promise<Set<string>> {
  const { repos } = await readRegistry(root);
  return new Set(Object.keys(repos).filter((name) => repos[name]!.hooks === false));
}

// The program a process Hook starts: its runner or interpreter, or else the
// script itself, judged by the bytes that were read and digested.
async function hookProgramProblem(hook: HookDefinition, program: string | null, config: HookConfig): Promise<string | null> {
  if (program) return hookExecutableProblem(program);
  if (hook.type === 'prompt') return null;
  return hookExecutableProblem(path.join(config.base, hook.script), config.files.find((file) => file.relativePath === hook.script)!.contents);
}

export async function planHooks(root: string, taskRoot: string, manifest: Manifest, event: HookEvent, options: { repos?: string[]; executor?: HookExecutor } = {}): Promise<HookPlanEntry[]> {
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const sources: Array<{ config: HookConfig | null; scope: 'global' | 'repo'; repo: HookPlanEntry['repo'] }> = [
    { config: await readHookConfig(userConfigDir(), 'global'), scope: 'global', repo: null }
  ];
  if (event !== 'workspace.create.before') {
    const included = Object.entries(manifest.repos).filter(([name]) => !options.repos || options.repos.includes(name));
    const off = included.length ? await reposWithHooksOff(root) : new Set<string>();
    for (const [name, repo] of included) {
      if (off.has(name)) continue;
      const repoPath = repoWorkingPath(taskRoot, repo);
      for (const config of await readRepoHookConfigs(repoPath, await selectedHookDirectories(repoPath, repo))) {
        sources.push({ config, scope: 'repo', repo: { name, canonical: repo.source.canonical, path: repoPath, taskBranch: repo.task_branch,
          ...(config.subdirectory !== undefined ? { subdirectory: config.subdirectory } : {}) } });
      }
    }
  }
  const plan: HookPlanEntry[] = [];
  for (const source of sources) {
    const config = source.config;
    if (!config) continue;
    // An invocation chooses who executes synchronous prompt Hooks; async
    // Hooks retain their explicitly configured background runner.
    const hooks = config.hooks.filter((item) => item.events.includes(event)).map((configured) =>
      configured.type === 'prompt' && configured.mode === 'sync' && options.executor ? { ...configured, executor: options.executor } : configured);
    assertHookListOrder(config.configPath, event, hooks);
    for (const hook of hooks) {
      if (hook.type === 'prompt' && hook.executor === 'runner' && !hook.runner) {
        throw configError('A runner name is required; caller execution never silently falls back.');
      }
      let runner: AgentRunner | undefined;
      if (hook.enabled && hook.type === 'prompt' && hook.executor === 'runner') {
        runner = await resolveAgentRunner(hook.runner!);
      }
      const interpreterPath = await hookInterpreter(hook);
      if (hook.enabled && hook.type !== 'prompt' && hook.interpreter && !interpreterPath) {
        throw configError('Hook interpreter is unavailable.', undefined, { configPath: config.configPath, hookId: hook.id, interpreter: hook.interpreter });
      }
      const problem = hook.enabled && process.platform !== 'win32' ? await hookProgramProblem(hook, runner?.executable ?? interpreterPath, config) : null;
      if (problem) {
        throw configError(`Hook executable cannot run directly: ${problem}.`, HOOK_EXECUTABLE_HINT, { configPath: config.configPath, hookId: hook.id, problem });
      }
      plan.push({ hook, scope: source.scope, repo: source.repo, configPath: config.configPath, digest: config.digest,
        reason: hook.enabled ? null : 'disabled', stage: hookStage(event, hook), interpreterPath,
        ...(runner ? { runner } : {}), files: config.files });
    }
  }
  return sortByStage(event, plan);
}

export function publicHookPlan(plan: HookPlanEntry[]) {
  return plan.map(({ files, ...entry }) => ({ ...entry, resources: files.map((file) => ({ path: file.relativePath, bytes: file.contents.length, mode: file.mode })) }));
}
