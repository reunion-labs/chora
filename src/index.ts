#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Readable } from 'node:stream';
import { Command } from 'commander';
import { CliError, asCliError, configError, describeThrown, validationError } from './errors.js';
import { exists } from './fsutil.js';
import { initRoot } from './init.js';
import { guardedRoot, rootPaths } from './paths.js';
import { parseCheckoutWorkers, parseRepoBackend, setCheckoutWorkers, setRepoBackend, showConfig } from './config.js';
import { addRepo, scanRepos, readRegistry, requireRepo } from './registry.js';
import { pullRegisteredRepos } from './repo-pull.js';
import { addReposToTask, startTask, listTasks, statusTask, doctorTask, endTask } from './task.js';
import { createChildTask, returnChildResults } from './child.js';
import { reapTerminating } from './reclaim.js';
import { removeReposFromTask, restoreReposToTask } from './repo-removal.js';
import { resolveTask } from './task-resolver.js';
import { openTask } from './open.js';
import { openTaskInIde } from './ide-open.js';
import { locateTask } from './locate.js';
import { openRemoteTask } from './remote-open.js';
import { DEFAULT_SKILL_AGENTS, installSkill, resolveSource, skillName, updateSkill } from './skill.js';
import { cacheGc, fetchRegisteredCache, inspectCache, rebuildCache, unlockCache } from './cache.js';
import { backgroundFill, poolStatus, prunePool, setPool } from './pool-admin.js';
import { fillPool } from './pool-fill.js';
import { addBusinessRepo, checkoutFromCli, checkoutTypes, listBusinesses, showBusiness } from './business.js';
import { checkoutProviders, pluginCheckoutProviders } from './checkout-providers.js';
import { CORE_FLAGS } from './reserved-names.js';
import { createLogChainAcceptance, evaluateAcceptance, runAcceptance } from './acceptance.js';
import { depsRemoved, parseDepsMode } from './deps.js';
import { HOOK_EVENTS, planHooks, publicHookPlan, readRepoHookConfigs, type HookEvent, type HookExecutor } from './hooks-config.js';
import { listHookRuns, readRun, resolveHookRun, waitForHook } from './hooks-store.js';
import { listHookLocks, unlockHookWorkspace } from './hooks-lock.js';
import { parseRetentionDays, pruneHookRecords } from './hooks-prune.js';
import { retryHook } from './hooks.js';
import { readHookOperation } from './hooks-operation-store.js';
import { resolveHookOperation } from './hooks-operation.js';
import { readManifest } from './manifest.js';
import type { ContextSeed } from './types.js';
import { configureUpdates, executeUpdate, updateStatus, type UpdateOptions } from './update.js';
import { topLevelCommand } from './update-store.js';
import { unsupportedNodeError } from './node-version.js';
import { clearPersonalPrompt, readPersonalPrompt, writePersonalPrompt } from './personal-prompt.js';
import { cliName, getDistribution, nonCodeArtifacts } from './distribution.js';
import { failLoadedPlugin, firstPluginFailure, getPluginRegistry, loadPluginRegistry, pluginsListResult, setPluginRegistry } from './plugins.js';

// The entry the launcher imports, and the distribution API: what a package that wraps the core imports
// (docs/plugins.md, "Distributions").
export { setDistribution, type Distribution, type DistributionInput } from './distribution.js';
export { launch, runDistribution } from './launch.js';
export { runPostinstall } from './postinstall.js';
export { scheduleUpdate } from './update.js';
export { runWorker } from './worker.js';
export { workerCommand, type WorkerKind } from './worker-command.js';

export interface CliRuntime {
  stdout?: (value: string) => void;
  stderr?: (value: string) => void;
  stdin?: Readable;
  setExitCode?: (value: number) => void;
}

function runtimeWithDefaults(runtime: CliRuntime): Required<CliRuntime> {
  return {
    stdout: runtime.stdout || ((value) => console.log(value)),
    stderr: runtime.stderr || ((value) => console.error(value)),
    stdin: runtime.stdin || process.stdin,
    setExitCode:
      runtime.setExitCode ||
      ((value) => {
        process.exitCode = value;
      })
  };
}

function collect(value: string, previous: string[]): string[] {
  previous.push(value);
  return previous;
}

function parseBaseRefs(values: string[] | undefined): Record<string, string> | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }
  const baseRefs: Record<string, string> = {};
  for (const value of values) {
    const separator = value.indexOf('=');
    const repo = separator === -1 ? '' : value.slice(0, separator).trim();
    const ref = separator === -1 ? '' : value.slice(separator + 1).trim();
    if (!repo || !ref) {
      throw validationError('Invalid --base-ref value.', 'Use --base-ref <repo=ref>, for example --base-ref api=release/2026-05.', {
        value
      });
    }
    if (baseRefs[repo]) {
      throw validationError('Duplicate --base-ref value for repo.', 'Pass each repo base ref at most once.', {
        repo
      });
    }
    baseRefs[repo] = ref;
  }
  return baseRefs;
}

function parseTimeout(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw validationError('Invalid --timeout value.', 'Use a non-negative number of seconds.', { value });
  }
  return parsed;
}

function parseHookExecutor(value: unknown): HookExecutor | undefined {
  if (value === undefined) return undefined;
  if (value !== 'caller' && value !== 'runner') throw validationError('Hook executor must be caller or runner.');
  return value;
}

// The one way a command gets its root: resolved and refused when it belongs to another product, before anything is read or written.
function rootFrom(program: Command): string {
  return guardedRoot(program.optsWithGlobals().root as string | undefined);
}

function output(program: Command, runtime: Required<CliRuntime>, command: string, data: unknown): void {
  if (program.optsWithGlobals().json) {
    runtime.stdout(JSON.stringify({ ok: true, command, data }, null, 2));
    return;
  }
  runtime.stdout(JSON.stringify(data, null, 2));
}

function commandLogSlug(command: string): string {
  return command.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function inferTaskRoot(data: unknown): string | null {
  const record = asRecord(data);
  if (!record) {
    return null;
  }
  if (typeof record.taskRoot === 'string') {
    return record.taskRoot;
  }
  return null;
}

async function writeCommandLog(
  program: Command,
  command: string,
  payload: Record<string, unknown>,
  taskRoot: string | null
): Promise<void> {
  const opts = program.optsWithGlobals();
  const explicitLogDir = opts.logDir as string | undefined;
  const loggedAt = new Date().toISOString();
  const writeResult = async (logDir: string) => {
    await fs.mkdir(logDir, { recursive: true });
    await fs.writeFile(path.join(logDir, 'command-result.json'), `${JSON.stringify({ ...payload, loggedAt, logDir }, null, 2)}\n`);
  };
  if (explicitLogDir) {
    await writeResult(path.resolve(explicitLogDir));
    return;
  }
  // A failed start of a new source-backed task removes the task directory; do not
  // recreate it just to hold the log.
  if (!taskRoot || !(await exists(path.join(taskRoot, 'context', 'manifest.yaml')))) {
    return;
  }
  const runsDir = path.join(taskRoot, 'context', 'runs');
  const logDir = path.join(runsDir, `${rootPaths(rootFrom(program)).storage.runLogPrefix}${commandLogSlug(command)}-${Date.now()}`);
  await writeResult(logDir);
  // One line per logged command gives a chronological view of the task without
  // opening every run directory; `dir` is relative so the index survives archival.
  const error = asRecord(payload.error);
  const entry = {
    loggedAt,
    command,
    ok: payload.ok === true,
    error: error ? { code: error.code, message: error.message } : null,
    dir: path.basename(logDir)
  };
  await fs.appendFile(path.join(runsDir, 'index.jsonl'), `${JSON.stringify(entry)}\n`);
}

async function safeWriteCommandLog(
  program: Command,
  runtime: Required<CliRuntime>,
  command: string,
  payload: Record<string, unknown>,
  taskRoot: string | null
): Promise<void> {
  try {
    await writeCommandLog(program, command, payload, taskRoot);
  } catch (logError: unknown) {
    /* c8 ignore next - fs.mkdir / fs.writeFile reject with Error instances; the String() fallback is a defensive guard for non-Error throws that no command path produces today. */
    const message = logError instanceof Error ? logError.message : String(logError);
    runtime.stderr(`warning: failed to write command log for ${command}: ${message}`);
  }
}

async function readContextOptions(opts: Record<string, unknown>, stdin: Readable): Promise<ContextSeed> {
  const seed: ContextSeed = {
    goal: opts.goal as string | undefined,
    background: opts.background as string | undefined,
    successCriteria: opts.successCriteria as string[] | undefined,
    knownFacts: opts.knownFact as string[] | undefined,
    constraints: opts.constraint as string[] | undefined,
    expectedOutput: opts.expectedOutput as string | undefined,
    openQuestions: opts.openQuestion as string[] | undefined,
    taskType: opts.taskType as string | undefined,
    workspaceName: opts.workspaceName as string | undefined,
    baseRefs: parseBaseRefs(opts.baseRef as string[] | undefined)
  };
  let contextText = '';
  if (opts.contextFile) {
    contextText += await fs.readFile(opts.contextFile as string, 'utf8');
  }
  if (opts.contextStdin) {
    contextText += await new Promise<string>((resolve, reject) => {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk) => {
        data += chunk;
      });
      stdin.on('end', () => resolve(data));
      stdin.on('error', reject);
    });
  }
  if (contextText.trim()) {
    seed.contextText = contextText;
  }
  return seed;
}

export interface ActionContext {
  setTaskRoot: (root: string) => void;
}

async function action(
  program: Command,
  runtime: Required<CliRuntime>,
  name: string,
  fn: (ctx: ActionContext) => Promise<unknown>,
  options: { implicitTaskLog?: boolean } = {}
): Promise<void> {
  // Commands that change a task persist their result under its context/runs
  // directory. Read-only commands (locate, open, status, doctor without repair
  // execution, end --dry-run) and Hook commands, which keep their own records,
  // opt out with implicitTaskLog: false so they never write into a task;
  // --log-dir still works.
  const implicitTaskLog = options.implicitTaskLog !== false;
  let explicitTaskRoot: string | null = null;
  const ctx: ActionContext = {
    setTaskRoot: (taskRoot) => {
      explicitTaskRoot = taskRoot;
    }
  };
  try {
    const data = await fn(ctx);
    const dryRun = data && typeof data === 'object' && 'dryRun' in data && data.dryRun === true;
    const taskRoot = implicitTaskLog && !dryRun ? (explicitTaskRoot ?? inferTaskRoot(data)) : null;
    await safeWriteCommandLog(program, runtime, name, { ok: true, command: name, data }, taskRoot);
    output(program, runtime, name, data);
  } catch (error: unknown) {
    const taskError = asCliError(error);
    const errorPayload = {
      ok: false,
      command: name,
      error: {
        code: taskError.code,
        message: taskError.message,
        hint: taskError.hint,
        details: taskError.details
      }
    };
    // A refusal because another lifecycle operation still owns the workspace (it
    // names that operation's lock, operation:<slug>, or its phase) never writes
    // into the task, which that operation may be tearing down. This command's own
    // failed operation is logged like any failure while the task still holds its
    // manifest.
    const details = taskError.details ?? {};
    const ownedByAnotherOperation = (typeof details.operationId === 'string' && typeof details.phase === 'string')
      || (typeof details.taskId === 'string' && details.taskId.startsWith('operation:'));
    const taskRoot = implicitTaskLog && !ownedByAnotherOperation ? (explicitTaskRoot ?? inferTaskRoot(taskError.details)) : null;
    await safeWriteCommandLog(program, runtime, name, errorPayload, taskRoot);
    if (program.optsWithGlobals().json) {
      runtime.stderr(JSON.stringify(errorPayload, null, 2));
    } else {
      runtime.stderr(`${taskError.code}: ${taskError.message}`);
      if (taskError.hint) {
        runtime.stderr(taskError.hint);
      }
    }
    runtime.setExitCode(taskError.exitCode);
  }
}

export function createProgram(runtimeInput: CliRuntime = {}): Command {
  const runtime = runtimeWithDefaults(runtimeInput);
  const program = new Command();
  program
    .name(cliName())
    .description('Manage isolated multi-repo Agent task workspaces')
    .version(getDistribution().version)
    .option(CORE_FLAGS.root, 'agent workspace root')
    .option(CORE_FLAGS.json, 'emit JSON output')
    .option(CORE_FLAGS.autoUpdate, 'do not schedule a background update for this invocation')
    .option(CORE_FLAGS.logDir, 'write command logs to a directory');

  program
    .command('init')
    .description('Initialize the agent workspace root')
    .option('--repo-dir <dir>', 'scan and register immediate child Git repos during init')
    .option('--repo <name>', 'repo name to select from --repo-dir scan', collect, [])
    .option('--repo-backend <backend>', 'default repo backend: worktree, or dangerously-cursor-source (deprecated)')
    .action((opts: { repoDir?: string; repo?: string[]; repoBackend?: string }) => {
      return action(program, runtime, 'init', () =>
        initRoot(rootFrom(program), {
          repoDir: opts.repoDir,
          repoNames: opts.repo,
          repoBackend: opts.repoBackend ? parseRepoBackend(opts.repoBackend) : undefined
        })
      );
    });

  const config = program.command('config').description(`Manage ${cliName()} root config`);
  config.command('show').action(() => {
    return action(program, runtime, 'config show', () => showConfig(rootFrom(program)));
  });
  config
    .command('set')
    .description('Set a root config value: repo-backend <backend>, or checkout-workers <1-64|auto>')
    .argument('<key>')
    .argument('<value>')
    .action((key: string, value: string) => {
      return action(program, runtime, 'config set', () => {
        if (key === 'repo-backend') {
          return setRepoBackend(rootFrom(program), parseRepoBackend(value));
        }
        if (key === 'checkout-workers') {
          return setCheckoutWorkers(rootFrom(program), parseCheckoutWorkers(value));
        }
        throw validationError('Unsupported config key.', 'Use repo-backend or checkout-workers.', { key });
      });
    });

  const prompt = program.command('prompt').description('Manage the workspace personal prompt added to new task AGENTS.md files');
  prompt.command('show').action(() => {
    return action(program, runtime, 'prompt show', () => readPersonalPrompt(rootFrom(program)));
  });
  prompt
    .command('set')
    .description('Set the personal prompt from --text, --file, or --stdin')
    .option('--text <text>', 'prompt text (shell-quoted; supports embedded newlines)')
    .option('--file <path>', 'read the prompt from a UTF-8 Markdown file')
    .option('--stdin', 'read the prompt from stdin')
    .action((opts: { text?: string; file?: string; stdin?: boolean }) => {
      return action(program, runtime, 'prompt set', async () => {
        const sources = [opts.text !== undefined, opts.file !== undefined, Boolean(opts.stdin)].filter(Boolean).length;
        if (sources !== 1) {
          throw validationError('prompt set requires exactly one source.', 'Pass exactly one of --text <text>, --file <path>, or --stdin.', {
            sources
          });
        }
        let content: string;
        if (opts.file !== undefined) {
          if (!opts.file.trim()) {
            throw validationError('Personal prompt source file path is empty.', 'Pass a readable UTF-8 Markdown file path to --file, or use --text/--stdin.', {
              filePath: opts.file
            });
          }
          try {
            content = await fs.readFile(opts.file, 'utf8');
          } catch (error) {
            const code =
              error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string' ? (error as NodeJS.ErrnoException).code : null;
            const reason = error instanceof Error ? error.message : String(error);
            if (code === 'ENOENT') {
              throw validationError('Personal prompt source file does not exist.', 'Pass a readable UTF-8 Markdown file to --file, or use --text/--stdin.', {
                filePath: opts.file,
                code
              });
            }
            throw configError('Personal prompt source file could not be read.', 'Fix the file permissions or pass a readable --file path.', {
              filePath: opts.file,
              reason,
              code
            });
          }
        } else if (opts.stdin) {
          content = await new Promise<string>((resolve, reject) => {
            let data = '';
            runtime.stdin.setEncoding('utf8');
            runtime.stdin.on('data', (chunk) => {
              data += chunk;
            });
            runtime.stdin.on('end', () => resolve(data));
            runtime.stdin.on('error', reject);
          });
        } else {
          content = opts.text as string;
        }
        if (!content.trim()) {
          throw validationError('Personal prompt content is empty.', 'Pass non-empty Markdown content, or use prompt clear to remove an existing prompt.');
        }
        return writePersonalPrompt(rootFrom(program), content);
      });
    });
  prompt.command('clear').description('Remove the workspace personal prompt file').action(() => {
    return action(program, runtime, 'prompt clear', () => clearPersonalPrompt(rootFrom(program)));
  });

  const repo = program.command('repo').description('Manage repo registry');
  repo
    .command('scan')
    .argument('<dir>')
    .option('--write', 'write scanned repos into registry')
    .action((dir: string, opts: { write?: boolean }) => {
      return action(program, runtime, 'repo scan', () => scanRepos(rootFrom(program), dir, Boolean(opts.write)));
    });
  repo
    .command('pull')
    .description('Batch pull every registered local worktree and refresh each mirror cache')
    .argument('[names...]', 'repo names to refresh (default: all registered repos)')
    .action((names: string[]) => {
      return action(program, runtime, 'repo pull', () => pullRegisteredRepos(rootFrom(program), names));
    });
  repo
    .command('add')
    .argument('<name>')
    .option('--local-path <path>', 'local Git worktree path')
    .option('--git-url <url>', 'authoritative Git remote URL')
    .option('--base-ref <ref>', 'default base ref for this repo')
    .option('--source-preference <preference>', 'local-first or git-url-first')
    .option('--read-only', 'mark repo read-only for generated tasks')
    .option('--no-hooks', "never run this repo's lifecycle Hooks (writes hooks: false)")
    .action(
      (
        name: string,
        opts: {
          localPath?: string;
          gitUrl?: string;
          baseRef?: string;
          sourcePreference?: 'local-first' | 'git-url-first';
          readOnly?: boolean;
          hooks: boolean;
        }
      ) => {
        return action(program, runtime, 'repo add', () =>
          addRepo(rootFrom(program), name, {
            localPath: opts.localPath,
            gitUrl: opts.gitUrl,
            baseRef: opts.baseRef,
            sourcePreference: opts.sourcePreference,
            readOnly: Boolean(opts.readOnly),
            hooks: opts.hooks
          })
        );
      }
    );

  const business = program.command('business').description('Manage business registry');
  const businessAdd = business
    .command('add')
    .argument('<business>')
    .requiredOption(CORE_FLAGS.repo, 'repo name from repo registry')
    .requiredOption(CORE_FLAGS.checkout, checkoutTypes().join(' or '));
  const unregistered: string[] = [];
  for (const { plugin, provider } of pluginCheckoutProviders()) {
    try {
      for (const option of provider.cli.options) businessAdd.option(option.flags, option.description, collect, []);
    } catch (error) {
      failLoadedPlugin(plugin, `could not register its CLI options: ${describeThrown(error)}`);
      unregistered.push(plugin);
    }
  }
  // Commander keeps what registered before the throw: build the program again without the plugin.
  if (unregistered.length > 0) return createProgram(runtimeInput);
  businessAdd.action((businessName: string, opts: Record<string, unknown> & { repo: string; checkout: string }) => {
    return action(program, runtime, 'business add', () =>
      addBusinessRepo(rootFrom(program), businessName, opts.repo, checkoutFromCli(opts))
    );
  });
  business.command('ls').action(() => {
    return action(program, runtime, 'business ls', () => listBusinesses(rootFrom(program)));
  });
  business.command('show').argument('<business>').action((businessName: string) => {
    return action(program, runtime, 'business show', () => showBusiness(rootFrom(program), businessName));
  });

  program
    .command('start')
    .argument('<slug>')
    .option('--repo <name>', 'repo name from registry', collect, [])
    .option('--business-repo <business/repo>', 'business repo selection in exact <business>/<repo> format', collect, [])
    .option('--business-all <business>', 'select every repo registered under one business', collect, [])
    .option('--no-repos', `compatibility alias: a start without --repo, --business-repo or --business-all already creates a workspace without repositories (${nonCodeArtifacts().join('/')}-only work)`)
    .option('--goal <text>')
    .option('--background <text>')
    .option('--success-criteria <text>', 'success criterion', collect, [])
    .option('--known-fact <text>', 'known fact', collect, [])
    .option('--constraint <text>', 'constraint', collect, [])
    .option('--expected-output <text>')
    .option('--open-question <text>', 'open question', collect, [])
    .option('--context-file <path>')
    .option('--context-stdin')
    .option('--task-type <type>')
    .option('--workspace-name <name>')
    .option('--base-ref <repo=ref>', 'override the base ref for one repo in this task', collect, [])
    .option('--repo-backend <backend>', 'repo backend for new full-checkout task repos: worktree, or dangerously-cursor-source (deprecated)')
    .option('--deps <mode>', 'deprecated: only off is accepted; use explicit lifecycle Hooks')
    .option('--hook-executor <executor>', 'explicit caller or runner execution for synchronous prompt Hooks')
    .option('--confirm <token>', 'confirm that the caller prompts returned with this token were performed')
    .option('--dry-run', 'show the creation plan without mutation or Hook execution')
    .option(
      '--no-refresh-local',
      'skip the pre-start git fetch + ff-only merge on selected full checkout local_path worktrees (default: refresh enabled)'
    )
    .action((slug: string, opts: Record<string, unknown>) => {
      return action(program, runtime, 'start', async (ctx) => {
        const result = await startTask(
          rootFrom(program),
          slug,
          opts.repo as string[],
          await readContextOptions(opts, runtime.stdin),
          {
            deps: opts.deps ? parseDepsMode(opts.deps) : undefined,
            depsExplicit: typeof opts.deps === 'string',
            hookExecutor: parseHookExecutor(opts.hookExecutor),
            confirm: opts.confirm as string | undefined,
            dryRun: Boolean(opts.dryRun),
            repoBackend: opts.repoBackend ? parseRepoBackend(opts.repoBackend) : undefined,
            refreshLocal: opts.refreshLocal !== false,
            businessRepoPairs: opts.businessRepo as string[],
            businessAllNames: opts.businessAll as string[],
            noRepos: opts.repos === false
          }
        );
        const inferred = inferTaskRoot(result);
        if (inferred) {
          ctx.setTaskRoot(inferred);
        }
        return result;
      }, { implicitTaskLog: !opts.dryRun });
    });

  program
    .command('add-repo')
    .description('Add registered repos to an existing task workspace')
    .argument('<task>')
    .option('--repo <name>', 'repo name from registry', collect, [])
    .option('--business-repo <business/repo>', 'business repo selection in exact <business>/<repo> format', collect, [])
    .option('--business-all <business>', 'select every repo registered under one business', collect, [])
    .option('--base-ref <repo=ref>', 'override the base ref for one newly added repo', collect, [])
    .option('--repo-backend <backend>', 'repo backend for newly added full-checkout task repos: worktree, or dangerously-cursor-source (deprecated)')
    .option('--deps <mode>', 'deprecated: only off is accepted; use explicit lifecycle Hooks')
    .option('--hook-executor <executor>', 'explicit caller or runner execution for synchronous prompt Hooks')
    .option('--dry-run', 'show the creation plan without mutation or Hook execution')
    .option(
      '--no-refresh-local',
      'skip the pre-add git fetch + ff-only merge on newly selected full checkout local_path worktrees (default: refresh enabled)'
    )
    .action((task: string, opts: Record<string, unknown>) => {
      return action(program, runtime, 'add-repo', async (ctx) => {
        const root = rootFrom(program);
        const taskRoot = await resolveTask(root, task);
        ctx.setTaskRoot(taskRoot);
        return addReposToTask(
          root,
          taskRoot,
          opts.repo as string[],
          {
            baseRefs: parseBaseRefs(opts.baseRef as string[] | undefined)
          },
          {
            deps: opts.deps ? parseDepsMode(opts.deps) : undefined,
            depsExplicit: typeof opts.deps === 'string',
            hookExecutor: parseHookExecutor(opts.hookExecutor),
            dryRun: Boolean(opts.dryRun),
            repoBackend: opts.repoBackend ? parseRepoBackend(opts.repoBackend) : undefined,
            refreshLocal: opts.refreshLocal !== false,
            businessRepoPairs: opts.businessRepo as string[],
            businessAllNames: opts.businessAll as string[]
          }
        );
      }, { implicitTaskLog: !opts.dryRun });
    });

  program
    .command('remove-repo')
    .description('Remove repos from an existing task workspace, keeping a restore point (no lifecycle Hooks run)')
    .argument('<task>')
    .option('--repo <name>', 'repo name in the task manifest', collect, [])
    .option('--force', 'remove a repo that has uncommitted, untracked or unpushed work, keeping that work in the restore point')
    .option('--dry-run', 'show the removal plan and blockers without changing anything')
    .action((task: string, opts: Record<string, unknown>) => {
      return action(program, runtime, 'remove-repo', async (ctx) => {
        const root = rootFrom(program);
        const taskRoot = await resolveTask(root, task);
        ctx.setTaskRoot(taskRoot);
        return removeReposFromTask(root, taskRoot, opts.repo as string[], {
          force: Boolean(opts.force),
          dryRun: Boolean(opts.dryRun)
        });
      }, { implicitTaskLog: !opts.dryRun });
    });

  program
    .command('restore-repo')
    .description('Restore repos removed with remove-repo from their restore points (no lifecycle Hooks run)')
    .argument('<task>')
    .option('--repo <name>', 'repo name that has a restore point', collect, [])
    .option('--restore-point <id>', 'restore this point instead of the latest one (needs exactly one --repo)')
    .option('--dry-run', 'show the restore steps without changing anything')
    .action((task: string, opts: Record<string, unknown>) => {
      return action(program, runtime, 'restore-repo', async (ctx) => {
        const root = rootFrom(program);
        const taskRoot = await resolveTask(root, task);
        ctx.setTaskRoot(taskRoot);
        return restoreReposToTask(root, taskRoot, opts.repo as string[], {
          dryRun: Boolean(opts.dryRun),
          restorePointId: opts.restorePoint as string | undefined
        });
      }, { implicitTaskLog: !opts.dryRun });
    });

  program
    .command('ls')
    .description('List tasks')
    .action(() => {
      return action(program, runtime, 'ls', () => listTasks(rootFrom(program)));
    });

  program.command('status').argument('<task>').action((task: string) => {
    return action(
      program,
      runtime,
      'status',
      async () => statusTask(await resolveTask(rootFrom(program), task)),
      { implicitTaskLog: false }
    );
  });

  const child = program.command('child').description('Create one-level child tasks from a parent task and hand their results back');
  child
    .command('create')
    .description('Create a child task whose repos start at the exact commits of the parent checkouts')
    .argument('<parent>')
    .argument('<slug>')
    .option('--repo <name>', 'parent repo to include in the child task', collect, [])
    .option('--input <path>', 'file or directory inside the parent task context/ to copy into context/inherited/', collect, [])
    .option('--repo-local-file <repo=path>', 'Git-ignored file of a selected parent checkout to copy to the same path', collect, [])
    .option('--goal <text>')
    .option('--background <text>')
    .option('--success-criteria <text>', 'success criterion', collect, [])
    .option('--known-fact <text>', 'known fact', collect, [])
    .option('--constraint <text>', 'constraint', collect, [])
    .option('--expected-output <text>')
    .option('--open-question <text>', 'open question', collect, [])
    .option('--context-file <path>')
    .option('--context-stdin')
    .option('--task-type <type>')
    .option('--workspace-name <name>')
    .option('--hook-executor <executor>', 'explicit caller or runner execution for synchronous prompt Hooks')
    .option('--confirm <token>', 'confirm that the caller prompts returned with this token were performed')
    .option('--dry-run', 'show the child creation plan without mutation or Hook execution')
    .action((parent: string, slug: string, opts: Record<string, unknown>) => {
      return action(program, runtime, 'child create', async (ctx) => {
        const result = await createChildTask(rootFrom(program), parent, slug, {
          repos: opts.repo as string[],
          inputs: opts.input as string[],
          repoLocalFiles: opts.repoLocalFile as string[],
          seed: await readContextOptions(opts, runtime.stdin),
          hookExecutor: parseHookExecutor(opts.hookExecutor),
          confirm: opts.confirm as string | undefined,
          dryRun: Boolean(opts.dryRun)
        });
        const inferred = inferTaskRoot(result);
        if (inferred) {
          ctx.setTaskRoot(inferred);
        }
        return result;
      }, { implicitTaskLog: !opts.dryRun });
    });
  child
    .command('return')
    .description("Copy selected files from a child task's context/ into its parent's context/child-results/<child>/")
    .argument('<child>')
    .option('--path <path>', 'file or directory relative to the child task context/', collect, [])
    .option('--replace', 'replace destinations that an earlier return already created')
    .option('--dry-run', 'show the copy plan without copying')
    .action((childTask: string, opts: { path: string[]; replace?: boolean; dryRun?: boolean }) => {
      return action(program, runtime, 'child return', async (ctx) => {
        const result = await returnChildResults(rootFrom(program), childTask, opts.path, { replace: Boolean(opts.replace), dryRun: Boolean(opts.dryRun) });
        ctx.setTaskRoot((result.parent as { root: string }).root);
        return result;
      }, { implicitTaskLog: !opts.dryRun });
    });

  program.command('locate')
    .description('Read-only exact active task resolution with canonical paths')
    .argument('<task>')
    .action((task: string) => action(program, runtime, 'locate',
      () => locateTask(rootFrom(program), task), { implicitTaskLog: false }));

  program
    .command('open')
    .description('Open a local task terminal, a remote task in an explicitly selected App, or the task IDE from inside a connected IDE Remote-SSH session')
    .argument('<task>')
    .option('--target <id>', 'configured SSH target (requires --app)')
    .option('--app <id>', 'configured remote App (requires --target)')
    .option('--ide <name>', 'open the full task workspace in the connected IDE from its Remote-SSH integrated terminal (supported: cursor)')
    .option('--agent <profile>', 'launch a coding agent profile (omit to only open a terminal)')
    .option('--terminal <name>', 'terminal adapter name (default: user config or platform default)')
    .option('--mode <mode>', 'tab or window (default: user config or tab)')
    .option('--dry-run', 'compute and return the launch plan without opening a terminal')
    .action((task: string, opts: { target?: string; app?: string; ide?: string; agent?: string; terminal?: string; mode?: string; dryRun?: boolean }) => {
      // implicitTaskLog: false — opening a terminal must never write into the
      // workspace. Task results are not persisted under context/runs; an explicit
      // --log-dir still captures the envelope if the user asks for it.
      return action(
        program,
        runtime,
        'open',
        async () => {
          if (opts.ide !== undefined) {
            // The in-session IDE branch uses the terminal's own IPC binding; it is
            // orthogonal to local terminal adapters and to client-driven --target/
            // --app remote opens, so the flag sets cannot mix.
            if (
              opts.target !== undefined
              || opts.app !== undefined
              || opts.agent !== undefined
              || opts.terminal !== undefined
              || opts.mode !== undefined
            ) {
              throw validationError('IDE open rejects --target, --app, --agent, --terminal and --mode.');
            }
            return openTaskInIde(rootFrom(program), task, { ide: opts.ide, dryRun: Boolean(opts.dryRun) });
          }
          if (opts.target !== undefined || opts.app !== undefined) {
            if (!opts.target || !opts.app || opts.agent !== undefined || opts.terminal !== undefined || opts.mode !== undefined) {
              throw validationError('Remote open requires both --target and --app and rejects --agent, --terminal and --mode.');
            }
            return openRemoteTask(task, { target: opts.target, app: opts.app, dryRun: Boolean(opts.dryRun) });
          }
          if (opts.mode !== undefined && opts.mode !== 'tab' && opts.mode !== 'window') {
            throw validationError('Invalid --mode value.', 'Use tab or window.', { mode: opts.mode });
          }
          return openTask(rootFrom(program), task, {
            agent: opts.agent,
            terminal: opts.terminal,
            mode: opts.mode as 'tab' | 'window' | undefined,
            dryRun: Boolean(opts.dryRun)
          });
        },
        { implicitTaskLog: false }
      );
    });

  program
    .command('doctor')
    .argument('<task>')
    .option('--repair', 'plan or execute repairs for repairable checks')
    .option('--dry-run', 'show the repair plan without changing files')
    .option('--execute', 'apply the repair plan and run doctor again')
    .action((task: string, opts: { repair?: boolean; dryRun?: boolean; execute?: boolean }) => {
      const repairMode = opts.dryRun ? 'dry-run' : opts.execute ? 'execute' : undefined;
      const validRepairFlags = opts.repair ? Boolean(repairMode) && !(opts.dryRun && opts.execute) : !opts.dryRun && !opts.execute;
      return action(
        program,
        runtime,
        'doctor',
        async (ctx) => {
          if (!validRepairFlags) {
            throw validationError('Doctor repair requires --repair with exactly one of --dry-run or --execute.');
          }
          const taskRoot = await resolveTask(rootFrom(program), task);
          ctx.setTaskRoot(taskRoot);
          const result = await doctorTask(taskRoot, repairMode ? { repair: repairMode } : {});
          if (repairMode !== 'dry-run' && result.ok !== true) {
            throw validationError('Task doctor failed.', 'Inspect the checks and repair the task before continuing.', result);
          }
          return result;
        },
        { implicitTaskLog: validRepairFlags && repairMode === 'execute' }
      );
    });

  program
    .command('end')
    .argument('<task>')
    .option('--dry-run', 'dry run')
    .option('--execute', 'execute teardown')
    .option('--archive-untracked', 'archive protected untracked files')
    .option('--archive-unpushed', 'save commits that no remote-tracking branch contains as Git bundles in the archive')
    .option('--hook-executor <executor>', 'explicit caller or runner execution for synchronous prompt Hooks')
    .option('--confirm <token>', 'confirm that the caller prompts returned with this token were performed')
    .option('--reclaim-sync', 'wait for disk reclamation before returning (default: reclaim in the background)')
    .action(
      (
        task: string,
        opts: {
          dryRun?: boolean;
          execute?: boolean;
          archiveUntracked?: boolean;
          archiveUnpushed?: boolean;
          reclaimSync?: boolean;
          hookExecutor?: string;
          confirm?: string;
        }
      ) => {
        return action(
          program,
          runtime,
          'end',
          async (ctx) => {
            if (opts.dryRun && opts.execute) {
              throw validationError('--dry-run and --execute cannot be used together.');
            }
            const root = rootFrom(program);
            const taskRoot = await resolveTask(root, task);
            ctx.setTaskRoot(taskRoot);
            const result = await endTask(root, taskRoot, Boolean(opts.execute), {
              archiveUntracked: Boolean(opts.archiveUntracked),
              archiveUnpushed: Boolean(opts.archiveUnpushed),
              reclaim: opts.reclaimSync ? 'sync' : 'background',
              hookExecutor: parseHookExecutor(opts.hookExecutor),
              confirm: opts.confirm
            });
            // After a successful teardown the task root is renamed to a sentinel and
            // reclaimed, so persist the command log into the durable archive instead
            // of recreating the removed task directory under its original name.
            if (typeof result.archiveRoot === 'string') {
              ctx.setTaskRoot(result.archiveRoot);
            }
            return result;
          },
          { implicitTaskLog: Boolean(opts.execute) && !opts.dryRun }
        );
      }
    );

  program
    .command('gc')
    .description('Reclaim leftover *.terminating-* task and archive sentinels')
    .action(() => {
      return action(program, runtime, 'gc', () => reapTerminating(rootFrom(program)));
    });

  const cache = program.command('cache').description('Manage mirror cache');
  cache.command('gc').action(() => {
    return action(program, runtime, 'cache gc', () => cacheGc(rootFrom(program)));
  });
  cache.command('inspect').action(() => {
    return action(program, runtime, 'cache inspect', () => inspectCache(rootFrom(program)));
  });
  cache.command('fetch').argument('<repo>').action((repoName: string) => {
    return action(program, runtime, 'cache fetch', async () => {
      const registry = await readRegistry(rootFrom(program));
      return fetchRegisteredCache(rootFrom(program), repoName, requireRepo(registry, repoName));
    });
  });
  cache
    .command('rebuild')
    .argument('<repo>')
    .option('--execute')
    .action((repoName: string, opts: { execute?: boolean }) => {
      return action(program, runtime, 'cache rebuild', async () => {
        const registry = await readRegistry(rootFrom(program));
        return rebuildCache(rootFrom(program), repoName, requireRepo(registry, repoName), Boolean(opts.execute));
      });
    });
  cache
    .command('unlock')
    .argument('<repo>')
    .option('--force', 'remove the lock even if the recorded owner pid is still alive')
    .action((repoName: string, opts: { force?: boolean }) => {
      return action(program, runtime, 'cache unlock', () =>
        unlockCache(rootFrom(program), repoName, { force: Boolean(opts.force) })
      );
    });

  const pool = program.command('pool').description('Manage the pre-warmed worktree pool of large repos');
  pool
    .command('status')
    .description('Show the pool of each repo: configuration, entries, disk use and the last fill')
    .argument('[repos...]', 'repo names (default: every repo with a pool)')
    .action((repos: string[]) => {
      return action(program, runtime, 'pool status', () => poolStatus(rootFrom(program), repos), { implicitTaskLog: false });
    });
  pool
    .command('set')
    .description('Configure the pool of a repo and start filling it')
    .argument('<repo>')
    .option('--depth <n>', 'ready entries to keep; 0 turns the pool off')
    .option('--base-ref <ref>', 'ref the pool follows (default: the repo base ref; "default" resets it)')
    .option('--max-size <size>', 'disk cap of the pool, such as 80g; required with a depth above 0')
    .option('--max-drift <percent>', 'largest share of tracked files an entry may differ from a task base, 1-100 (default 10; "default" resets it)')
    .option('--no-fill', 'do not start a background fill')
    .action((repo: string, opts: { depth?: string; baseRef?: string; maxSize?: string; maxDrift?: string; fill: boolean }) => {
      return action(
        program,
        runtime,
        'pool set',
        () => setPool(rootFrom(program), repo, { depth: opts.depth, baseRef: opts.baseRef, maxSize: opts.maxSize, maxDrift: opts.maxDrift }, { fill: opts.fill }),
        { implicitTaskLog: false }
      );
    });
  pool
    .command('fill')
    .description('Build, advance and trim the pool of each repo to its configuration')
    .argument('[repos...]', 'repo names (default: every repo with a pool)')
    .option('--background', 'start a detached worker per repo and return immediately')
    .action((repos: string[], opts: { background?: boolean }) => {
      return action(
        program,
        runtime,
        'pool fill',
        () => (opts.background ? backgroundFill(rootFrom(program), repos) : fillPool(rootFrom(program), repos)),
        { implicitTaskLog: false }
      );
    });
  pool
    .command('prune')
    .description('List, or with --execute remove, leftover and unusable pool entries')
    .argument('[repos...]', 'repo names (default: every repo with a pool)')
    .option('--all', 'remove the ready entries of a configured pool too')
    .option('--execute', 'remove (default: only list what would be removed)')
    .option('--reclaim-sync', 'wait for the disk to be freed before returning')
    .action((repos: string[], opts: { all?: boolean; execute?: boolean; reclaimSync?: boolean }) => {
      return action(program, runtime, 'pool prune', () => prunePool(rootFrom(program), repos, opts), { implicitTaskLog: false });
    });

  const deps = program.command('deps').description('Removed dependency installer; use explicit lifecycle Hooks');
  for (const name of ['status', 'wait', 'retry', 'run']) {
    deps.command(name).argument('<task>')
      .option('--timeout <seconds>')
      .option('--repo <name>', 'legacy option', collect, [])
      .option('--force')
      .action(() => action(program, runtime, `deps ${name}`, async () => depsRemoved(), { implicitTaskLog: false }));
  }

  const hooks = program.command('hooks').description('Inspect and manage durable local lifecycle Hook runs');
  hooks.command('inspect').argument('<repo-dir>')
    .action((repoDir: string) => action(program, runtime, 'hooks inspect', async () => {
      const configs = await readRepoHookConfigs(path.resolve(repoDir));
      const describe = (config: (typeof configs)[number]) => ({ configPath: config.configPath, digest: config.digest, hooks: config.hooks,
        ...(config.subdirectory !== undefined ? { subdirectory: config.subdirectory } : {}),
        resources: config.files.map((file) => ({ path: file.relativePath, bytes: file.contents.length, mode: file.mode })) });
      const rootConfig = configs.find((config) => config.subdirectory === undefined);
      return { ...(rootConfig ? describe(rootConfig) : { configPath: null, hooks: [] }), configs: configs.map(describe) };
    }, { implicitTaskLog: false }));
  hooks.command('plan').argument('<task>').requiredOption('--event <event>')
    .action((task: string, opts: { event: string }) => action(program, runtime, 'hooks plan', async () => {
      if (!HOOK_EVENTS.includes(opts.event as HookEvent)) throw validationError('Unknown lifecycle Hook event.', undefined, { events: HOOK_EVENTS });
      const root = rootFrom(program);
      const taskRoot = await resolveTask(root, task);
      return { dryRun: true, event: opts.event, plan: publicHookPlan(await planHooks(root, taskRoot, await readManifest(taskRoot), opts.event as HookEvent)) };
    }, { implicitTaskLog: false }));
  hooks.command('status').argument('[run-id]').option('--task-id <id>')
    .action((id: string | undefined, opts: { taskId?: string }) => action(program, runtime, 'hooks status', async () => {
      if (id && opts.taskId) throw validationError('Choose a run ID or --task-id.');
      return id ? readRun(rootFrom(program), id) : { runs: await listHookRuns(rootFrom(program), opts.taskId), readiness: 'unverified' };
    }, { implicitTaskLog: false }));
  hooks.command('wait').argument('<run-id>').option('--timeout <seconds>', 'observation timeout; does not cancel the Hook', '600')
    .action((id: string, opts: { timeout: string }) => action(program, runtime, 'hooks wait', async () => waitForHook(rootFrom(program), id, parseTimeout(opts.timeout)), { implicitTaskLog: false }));
  hooks.command('retry').argument('<run-id>').requiredOption('--key <key>', 'idempotency key for this explicit retry')
    .option('--ack-unknown', 'accept possible duplicate effects of an interrupted run')
    .action((id: string, opts: { key: string; ackUnknown?: boolean }) => action(program, runtime, 'hooks retry', () => retryHook(rootFrom(program), id, opts.key, Boolean(opts.ackUnknown)), { implicitTaskLog: false }));
  hooks.command('resolve').argument('<run-id>').requiredOption('--note <text>', 'evidence that no process still uses the workspace')
    .option('--execute', 'record manual resolution; this does not kill a process or undo effects')
    .action((id: string, opts: { note: string; execute?: boolean }) => action(program, runtime, 'hooks resolve', async () => ({
      dryRun: !opts.execute, run: await resolveHookRun(rootFrom(program), id, opts.note, Boolean(opts.execute))
    }), { implicitTaskLog: false }));
  hooks.command('operation').argument('<operation-id>')
    .action((id: string) => action(program, runtime, 'hooks operation', () => readHookOperation(rootFrom(program), id), { implicitTaskLog: false }));
  hooks.command('abandon').argument('<operation-id>').requiredOption('--note <text>', 'evidence that the interrupted operation and its effects have been inspected')
    .option('--execute', 'release the logical reservation without replay, cancellation, or rollback')
    .action((id: string, opts: { note: string; execute?: boolean }) => action(program, runtime, 'hooks abandon', async () => ({
      dryRun: !opts.execute, operation: await resolveHookOperation(rootFrom(program), id, opts.note, Boolean(opts.execute))
    }), { implicitTaskLog: false }));
  hooks.command('locks').action(() => action(program, runtime, 'hooks locks', async () => ({ locks: await listHookLocks(rootFrom(program)) }), { implicitTaskLog: false }));
  hooks.command('unlock').requiredOption('--task-id <id>').requiredOption('--lock-id <id>')
    .requiredOption('--note <text>', 'evidence that the interrupted operation and processes were inspected')
    .option('--execute', 'remove an exact stale lock; never kills or replays a process')
    .action((opts: { taskId: string; lockId: string; note: string; execute?: boolean }) => action(program, runtime, 'hooks unlock',
      () => unlockHookWorkspace(rootFrom(program), opts.taskId, opts.lockId, opts.note, Boolean(opts.execute)), { implicitTaskLog: false }));
  hooks.command('prune').option('--older-than <days>', 'retain ended tasks with Hook activity within this many days', '30')
    .option('--execute', 'delete the listed records; default is a read-only preview')
    .action((opts: { olderThan: string; execute?: boolean }) => action(program, runtime, 'hooks prune',
      () => pruneHookRecords(rootFrom(program), parseRetentionDays(opts.olderThan), Boolean(opts.execute)), { implicitTaskLog: false }));

  const acceptance = program.command('acceptance');
  acceptance
    .command('create')
    .argument('<scenario>')
    .action((scenario: string) => {
      return action(program, runtime, 'acceptance create', async (ctx) => {
        if (scenario !== 'log-chain') {
          throw new CliError('VALIDATION_ERROR', 'Only log-chain acceptance scenario is supported.', 1);
        }
        const result = await createLogChainAcceptance(rootFrom(program));
        const inferred = inferTaskRoot(result);
        if (inferred) {
          ctx.setTaskRoot(inferred);
        }
        return result;
      });
    });
  acceptance
    .command('run')
    .argument('<task>')
    .requiredOption('--surface <surface>', 'codex or cursor-cli')
    .option('--output-dir <path>')
    .action((task: string, opts: { surface: string; outputDir?: string }) => {
      return action(program, runtime, 'acceptance run', async (ctx) => {
        if (opts.surface !== 'codex' && opts.surface !== 'cursor-cli') {
          throw new CliError('VALIDATION_ERROR', '--surface must be codex or cursor-cli', 1);
        }
        const taskRoot = await resolveTask(rootFrom(program), task);
        ctx.setTaskRoot(taskRoot);
        return runAcceptance(taskRoot, opts.surface, opts.outputDir);
      });
    });
  acceptance.command('evaluate').argument('<run-dir>').action((runDir: string) => {
    return action(program, runtime, 'acceptance evaluate', () => evaluateAcceptance(runDir));
  });

  const update = program.command('update').description('Check, update, or recover this npm global installation');
  update.command('status').action(() => action(program, runtime, 'update status', async () => updateStatus()));
  const performUpdate = async (options: UpdateOptions) => {
    const result = await executeUpdate(options);
    if (result.phase === 'failed') throw new CliError('UPDATE_FAILED', 'The update did not complete.', 1, 'Inspect update status, resolve the reported cause, then run update recover.', { result });
    return result;
  };
  for (const mode of ['check', 'apply', 'recover'] as const) {
    update.command(mode)
      .option('--target <version>', 'explicit exact version, including major changes or prereleases')
      .option('--dry-run', 'read-only local plan, without network, locks, or installation')
      .action((opts: { target?: string; dryRun?: boolean }) => action(program, runtime, `update ${mode}`, () => performUpdate({ version: opts.target, dryRun: opts.dryRun, check: mode === 'check', recover: mode === 'recover' })));
  }
  update.command('config').argument('<mode>', 'enable or disable automatic updates')
    .option('--dry-run', 'print the config change without writing')
    .action((mode: string, opts: { dryRun?: boolean }) => action(program, runtime, 'update config', async () => {
      if (mode !== 'enable' && mode !== 'disable') throw validationError('Invalid update configuration.', 'Use update config enable or update config disable.');
      return configureUpdates(mode === 'enable', { dryRun: opts.dryRun });
    }));

  const plugins = program.command('plugins').description('Inspect the plugins this installation loads');
  plugins
    .command('list')
    .description('List bundled and configured plugins with their load status')
    .action(() => action(program, runtime, 'plugins list', async () => pluginsListResult(getPluginRegistry()), { implicitTaskLog: false }));

  const skill = program.command('skill').description(`Manage the ${cliName()} bundled skill`);
  skill
    .command('install')
    .argument('[source]', 'local path, GitHub shorthand, Git URL, or zip URL')
    .option('--skill <name>', 'skill name to install', skillName())
    .option('--agent <agent>', 'target agent to install into; repeat to override defaults', collect, [])
    .option('--project', 'install into the current project instead of user-global skill directories')
    .option('--dry-run', 'print the install command without executing')
    .action((source: string | undefined, opts: { skill: string; agent?: string[]; project?: boolean; dryRun?: boolean }) => {
      return action(program, runtime, 'skill install', () =>
        installSkill({
          source: resolveSource(source, undefined, opts.skill),
          skill: opts.skill,
          agents: opts.agent && opts.agent.length > 0 ? opts.agent : [...DEFAULT_SKILL_AGENTS],
          scope: opts.project ? 'project' : 'global',
          dryRun: Boolean(opts.dryRun)
        })
      );
    });
  skill
    .command('update')
    .argument('[skill]', `skill name to update (default: ${cliName()})`)
    .option('--project', 'update the current project skill instead of user-global skill directories')
    .option('--dry-run', 'print the update command without executing')
    .action((skillName: string | undefined, opts: { project?: boolean; dryRun?: boolean }) => {
      return action(program, runtime, 'skill update', () =>
        updateSkill({
          skill: skillName,
          scope: opts.project ? 'project' : 'global',
          dryRun: Boolean(opts.dryRun)
        })
      );
    });

  return program;
}

// Commander has not parsed yet, so global options are read from the raw arguments.
function reportEarlyError(args: string[], runtime: Required<CliRuntime>, error: CliError): void {
  const separator = args.indexOf('--');
  const options = separator === -1 ? args : args.slice(0, separator);
  if (options.includes('--json')) {
    runtime.stderr(JSON.stringify({
      ok: false,
      command: topLevelCommand(options).command ?? cliName(),
      error: { code: error.code, message: error.message, hint: error.hint, details: error.details }
    }, null, 2));
  } else {
    runtime.stderr(`${error.code}: ${error.message}`);
    runtime.stderr(error.hint as string);
  }
  runtime.setExitCode(error.exitCode);
}

export async function runCli(argv = process.argv, runtime: CliRuntime = {}): Promise<void> {
  const unsupported = unsupportedNodeError();
  if (unsupported) {
    reportEarlyError(argv.slice(2), runtimeWithDefaults(runtime), unsupported);
    return;
  }
  // Plugins load before command registration. A failed plugin fails every command closed except the ones that
  // report it (`plugins`, `doctor`) and `update`, whose recovery must stay reachable. The gate is Commander's own
  // `preAction` hook, so it decides from what Commander parsed: help (`--help`, `-h`, `help <command>`) and `--version`
  // never reach an action, and a `-h` that is the value of an option is an argument, not a help request.
  const loaded = await loadPluginRegistry(argv.slice(2));
  setPluginRegistry(loaded);
  // Built before the gate: a plugin whose CLI options cannot be registered is marked failed here.
  const program = createProgram(runtime);
  const blocked = firstPluginFailure(getPluginRegistry());
  const options = argv.slice(2);
  if (blocked !== null) {
    program.hook('preAction', (_program, actionCommand) => {
      let top = actionCommand;
      while (top.parent && top.parent !== program) top = top.parent;
      if (!['plugins', 'doctor', 'update'].includes(top.name())) throw blocked;
    });
  }
  try {
    await program.parseAsync(argv, { from: 'node' });
  } catch (error) {
    if (blocked === null || error !== blocked) throw error;
    reportEarlyError(options, runtimeWithDefaults(runtime), blocked);
  }
}

/* c8 ignore next 4 - shebang entrypoint runs only when the installed bin is invoked directly. Tests exercise runCli() through the in-process API. */
const entrypoint = process.argv[1] ? await fs.realpath(process.argv[1]).catch(() => process.argv[1] as string) : '';
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  await runCli();
}
