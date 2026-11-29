import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addBusinessRepo, readBusinessRegistry, writeBusinessRegistry } from './business.js';
import { mirrorPath } from './cache.js';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { addReposToTask, doctorTask, endTask, listTasks, startTask, statusTask } from './task.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaDir = path.join(repoRoot, 'docs', 'json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const schemaFile of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, schemaFile), 'utf8')), schemaFile);
}

function expectSchemaValid(schemaName: string, label: string, value: unknown): void {
  const validate = ajv.getSchema(schemaName);
  if (!validate) {
    throw new Error(`${schemaName} is not registered`);
  }
  if (!validate(value)) {
    throw new Error(`${schemaName} rejected ${label}: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora No-Repos Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

async function makeEmptyRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-norepos-root-'));
  await initRoot(root);
  return root;
}

async function makeRootWithRepos(names: string[]): Promise<{ root: string; sources: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-norepos-root-'));
  const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-norepos-src-'));
  await initRoot(root);
  for (const name of names) {
    await makeSourceRepo(sources, name);
  }
  await scanRepos(root, sources, true);
  return { root, sources };
}

async function startNoRepo(root: string, slug: string): Promise<{ taskRoot: string; id: string }> {
  const started = await startTask(root, slug, [], { goal: 'Draft a prompt' }, { noRepos: true });
  const taskRoot = started.taskRoot as string;
  const manifest = await readManifest(taskRoot);
  return { taskRoot, id: manifest.task.id };
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCliEntrypoint(['node', 'chora', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => {
      exitCode = value;
    }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}

async function writeTree(dir: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, relative)), { recursive: true });
    await fs.writeFile(path.join(dir, relative), content);
  }
}

async function readTree(dir: string, prefix = ''): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory()) {
      Object.assign(files, await readTree(dir, relative));
    } else {
      files[relative] = await fs.readFile(path.join(dir, relative), 'utf8');
    }
  }
  return files;
}

async function caughtError(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected promise to reject');
    },
    (error: unknown) => error
  );
}

const taskFilesPlan = (result: Record<string, unknown>) =>
  (result.plan as Record<string, Record<string, unknown[]>>)['__task-files__'];

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('./fsutil.js');
});

describe('start --no-repos repository-free workspace', () => {
  it('starts with zero registered repositories, no repos directory or mirrors, and no dependency installer', async () => {
    const root = await makeEmptyRoot();
    const started = await startTask(root, 'prompt-only', [], { goal: 'Draft a prompt' }, { noRepos: true });
    const taskRoot = started.taskRoot as string;
    const taskDirName = path.basename(taskRoot);

    expect(started).toMatchObject({
      resumed: false,
      repos: [],
      workspaceFile: 'prompt-only.code-workspace',
      dependencies: { status: 'removed', autoInstall: false, warning: null },
      doctor: { ok: true, health: 'healthy', operational: true }
    });
    const manifest = await readManifest(taskRoot);
    expect(manifest.repos).toEqual({});

    // No repository materialization happened.
    await expect(fs.access(path.join(taskRoot, 'repos'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(path.join(rootPaths(root).cache, 'mirrors'))).toEqual([]);

    // Doctor only runs the task-structure and generated-surface checks (6 of them).
    const doctor = await doctorTask(taskRoot);
    expect(doctor).toMatchObject({
      ok: true,
      health: 'healthy',
      operational: true,
      summary: { pass: 6, drift: 0, repairable: 0, error: 0 }
    });
    for (const check of doctor.checks as Array<Record<string, unknown>>) {
      expect(check).not.toHaveProperty('repo');
    }

    // No deps worker or status file was written, and without repositories only
    // global Hooks could run.
    await expect(fs.access(path.join(taskRoot, 'context', 'deps'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((started.hooks as Array<{ event: string; runs: unknown[] }>).map((summary) => [summary.event, summary.runs])).toEqual([
      ['workspace.create.before', []],
      ['workspace.create.after', []]
    ]);

    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('5. Keep all work products inside this task root; this workspace has no business repositories.');
    expect(agents).toContain('None.\n\nThis is a repository-free workspace for Prompt, configuration, and other non-code work.');
    expect(agents).toContain(`chora add-repo ${taskDirName} --repo <name>`);
    expect(agents).toContain('Do not run install, build, test, lint, commit, or push commands against imagined repositories');
    expect(agents).not.toContain('- repo-a');

    expect(await fs.readFile(path.join(taskRoot, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
    const mdc = await fs.readFile(path.join(taskRoot, '.cursor', 'rules', 'task-context.mdc'), 'utf8');
    expect(mdc).toContain('This task has no business repositories; keep Prompt/configuration drafts, research notes, and configuration');
    expect(mdc).not.toContain('This workspace supports Cursor only');

    const workspace = JSON.parse(await fs.readFile(path.join(taskRoot, 'prompt-only.code-workspace'), 'utf8'));
    expect(workspace.folders).toEqual([{ name: 'task-context', path: '.' }]);

    const currentTask = await fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8');
    expect(currentTask).toContain(
      'Work only inside this task workspace; it has no business repositories. Keep Prompt/configuration drafts, research notes'
    );
    expect(currentTask).toContain('Draft a prompt');
  });

  it('passes --no-repos through the CLI, supports ls, status and locate, and reports deps as removed', async () => {
    const root = await makeEmptyRoot();
    const start = await runCli(['--root', root, '--json', 'start', 'cli-norepos', '--no-repos', '--goal', 'Prompt work']);
    expect(start.exitCode).toBe(0);
    const startEnvelope = JSON.parse(start.stdout);
    expect(startEnvelope).toMatchObject({
      ok: true,
      command: 'start',
      data: { resumed: false, repos: [], dependencies: { status: 'removed', autoInstall: false } }
    });
    expectSchemaValid('start-result.schema.json', 'no-repos start', startEnvelope);
    const taskRoot = startEnvelope.data.taskRoot as string;

    const ls = await runCli(['--root', root, '--json', 'ls']);
    expect(ls.exitCode).toBe(0);
    const tasks = (JSON.parse(ls.stdout).data as Array<Record<string, unknown>>).filter((task) => task.slug === 'cli-norepos');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ repoCount: 0, root: taskRoot });

    const status = await runCli(['--root', root, '--json', 'status', 'cli-norepos']);
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout).data).toMatchObject({ task: { slug: 'cli-norepos' }, repos: {} });

    const locate = await runCli(['--root', root, '--json', 'locate', 'cli-norepos']);
    expect(locate.exitCode).toBe(0);
    expect(JSON.parse(locate.stdout).data).toMatchObject({ taskRoot, task: { slug: 'cli-norepos' } });

    const deps = await runCli(['--root', root, '--json', 'deps', 'status', 'cli-norepos']);
    expect(deps.exitCode).toBe(1);
    expect(JSON.parse(deps.stderr)).toMatchObject({ ok: false, command: 'deps status', error: { code: 'DEPS_REMOVED' } });
    await expect(fs.access(path.join(taskRoot, 'context', 'deps', 'latest.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('--no-repos flag exclusivity', () => {
  const exclusivityMessage = '--no-repos cannot be combined with repository flags.';
  const exclusivityHint =
    'Drop --no-repos to select repositories, or drop the conflicting flags for a repository-free workspace.';

  it.each([
    [
      '--repo',
      async () => {
        const { root } = await makeRootWithRepos(['repo-a']);
        return { root, repoNames: ['repo-a'], seed: {}, options: {} };
      }
    ],
    [
      '--business-repo',
      async () => {
        const { root } = await makeRootWithRepos(['repo-a']);
        await addBusinessRepo(root, 'webapp', 'repo-a', { type: 'full' });
        return { root, repoNames: [], seed: {}, options: { businessRepoPairs: ['webapp/repo-a'] } };
      }
    ],
    [
      '--business-all',
      async () => {
        const { root } = await makeRootWithRepos(['repo-a']);
        await addBusinessRepo(root, 'webapp', 'repo-a', { type: 'full' });
        return { root, repoNames: [], seed: {}, options: { businessAllNames: ['webapp'] } };
      }
    ],
    ['--base-ref', async () => {
      const { root } = await makeRootWithRepos(['repo-a']);
      return { root, repoNames: [], seed: { baseRefs: { 'repo-a': 'main' } }, options: {} };
    }],
    ['--repo-backend', async () => ({ root: await makeEmptyRoot(), repoNames: [], seed: {}, options: { repoBackend: 'worktree' } })],
    ['--deps', async () => ({ root: await makeEmptyRoot(), repoNames: [], seed: {}, options: { deps: 'off', depsExplicit: true } })],
    [
      '--no-refresh-local',
      async () => ({ root: await makeEmptyRoot(), repoNames: [], seed: {}, options: { refreshLocal: false } })
    ]
  ])('rejects %s alongside --no-repos with VALIDATION_ERROR', async (flag, arrange) => {
    const { root, repoNames, seed, options } = await arrange();
    const error = await caughtError(startTask(root, `conflict-${flag.replace(/^--/, '')}`, repoNames, seed, { noRepos: true, ...options }));
    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR',
      exitCode: 1,
      message: exclusivityMessage,
      hint: exclusivityHint,
      details: { conflicts: [flag] }
    });
    // The rejected start leaves no task directory behind.
    expect(await fs.readdir(path.join(root, 'tasks')).catch(() => [])).toEqual([]);
  });

  it('reports every conflict in flags order when several are combined', async () => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const error = await caughtError(
      startTask(
        root,
        'conflict-many',
        ['repo-a'],
        { baseRefs: { 'repo-a': 'main' } },
        { noRepos: true, deps: 'off', depsExplicit: true }
      )
    );
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', details: { conflicts: ['--repo', '--base-ref', '--deps'] } });
  });

  it.each([
    ['unregistered --repo', { repoNames: ['missing'], options: {} }, ['--repo']],
    ['unregistered --business-all', { repoNames: [], options: { businessAllNames: ['ghost-business'] } }, ['--business-all']],
    [
      'unregistered --business-repo',
      { repoNames: [], options: { businessRepoPairs: ['ghost-business/missing'] } },
      ['--business-repo']
    ]
  ])('validates %s before registry/business expansion', async (_label, setup, expectedConflicts) => {
    const root = await makeEmptyRoot();
    const error = await caughtError(
      startTask(root, 'conflict-before-expand', setup.repoNames, {}, { noRepos: true, ...setup.options })
    );
    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: exclusivityMessage,
      details: { conflicts: expectedConflicts }
    });
    // The agent must not be pushed toward registering a repo it never asked for.
    expect(error.message).not.toContain('is not registered');
    expect(await fs.readdir(path.join(root, 'tasks')).catch(() => [])).toEqual([]);
  });

  it('reports multiple conflicts before an unregistered repo is expanded', async () => {
    const root = await makeEmptyRoot();
    const error = await caughtError(
      startTask(root, 'conflict-before-expand-many', ['missing'], {}, {
        noRepos: true,
        deps: 'off',
        depsExplicit: true,
        repoBackend: 'worktree'
      })
    );
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', details: { conflicts: ['--repo', '--repo-backend', '--deps'] } });
  });

  it('surfaces the conflict through the CLI as a VALIDATION_ERROR envelope', async () => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const result = await runCli(['--root', root, '--json', 'start', 'conflict-cli', '--no-repos', '--repo', 'repo-a']);
    expect(result.exitCode).toBe(1);
    const envelope = JSON.parse(result.stderr);
    expect(envelope).toMatchObject({
      ok: false,
      command: 'start',
      error: { code: 'VALIDATION_ERROR', message: exclusivityMessage, details: { conflicts: ['--repo'] } }
    });
    expectSchemaValid('command-result.schema.json', 'no-repos conflict envelope', envelope);
    expect(await fs.readdir(path.join(root, 'tasks')).catch(() => [])).toEqual([]);
  });

  it('creates a repository-free workspace when no repository is selected, exactly as --no-repos does', async () => {
    const left = await makeRootWithRepos(['repo-a']);
    const right = await makeRootWithRepos(['repo-a']);
    const seed = { goal: 'Draft a prompt' };
    const normalize = (value: unknown, taskRoot: string, rootDir: string): unknown => {
      const id = (value as { task: { id: string } }).task.id;
      return JSON.parse(
        JSON.stringify(value)
          .split(taskRoot)
          .join('<TASK_ROOT>')
          .split(rootDir)
          .join('<ROOT>')
          .split(id)
          .join('<ID>')
          .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<TS>')
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>')
          .replace(/\b\d{8}\b/g, '<DATE>')
          .replace(/"operationId":"[^"]+"/g, '"operationId":"<OP>"')
      );
    };

    for (const dryRun of [true, false]) {
      const implicit = await startTask(left.root, 'implicit-same', [], seed, { dryRun });
      const explicit = await startTask(right.root, 'implicit-same', [], seed, { dryRun, noRepos: true });
      expect(normalize(implicit, implicit.taskRoot as string, left.root), `dryRun=${dryRun}`).toEqual(
        normalize(explicit, explicit.taskRoot as string, right.root)
      );
      expect(implicit).toMatchObject({ repos: [] });
      expectSchemaValid('start-result.schema.json', `implicit no-repos dryRun=${dryRun}`, { ok: true, command: 'start', data: implicit });
    }

    // Execution wrote the same manifest and generated files in both roots.
    const leftTask = (await fs.readdir(path.join(left.root, 'tasks')))[0];
    const rightTask = (await fs.readdir(path.join(right.root, 'tasks')))[0];
    const leftManifest = await readManifest(path.join(left.root, 'tasks', leftTask));
    const rightManifest = await readManifest(path.join(right.root, 'tasks', rightTask));
    expect(leftManifest.repos).toEqual({});
    expect(rightManifest.repos).toEqual({});
    expect({ ...leftManifest.task, id: '', created_at: '', updated_at: '' }).toEqual({ ...rightManifest.task, id: '', created_at: '', updated_at: '' });
    await expect(fs.access(path.join(left.root, 'tasks', leftTask, 'repos'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(left.root, 'tasks', leftTask, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
  });

  it.each([
    ['--base-ref', { baseRefs: { 'repo-a': 'main' } }, {}],
    ['--repo-backend', {}, { repoBackend: 'worktree' }],
    ['--deps', {}, { deps: 'off', depsExplicit: true }],
    ['--no-refresh-local', {}, { refreshLocal: false }]
  ])('rejects %s without any repository selection and does not mention --no-repos', async (flag, seed, options) => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const error = await caughtError(startTask(root, 'implicit-conflict', [], seed, options as never));
    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR',
      exitCode: 1,
      message: 'These flags need repositories, but no repository was selected.',
      details: { conflicts: [flag] }
    });
    expect(error.message).not.toContain('--no-repos');
    expect(error.hint).toContain('Without a repository selection start creates a repository-free workspace.');
    expect(await fs.readdir(path.join(root, 'tasks')).catch(() => [])).toEqual([]);
  });

  it('still reports CONFIG_ERROR when a selection was written but expands to no repositories', async () => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const registry = await readBusinessRegistry(root);
    registry.businesses.hollow = { repos: {} };
    await writeBusinessRegistry(root, registry);
    const error = await caughtError(startTask(root, 'hollow-selection', [], {}, { businessAllNames: ['hollow'] }));
    expect(error).toMatchObject({
      code: 'CONFIG_ERROR',
      exitCode: 3,
      message: 'The repository selection expanded to no repositories.'
    });
    expect(await fs.readdir(path.join(root, 'tasks')).catch(() => [])).toEqual([]);
  });

  it('keeps the explicit --no-repos conflict messages', async () => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const error = await caughtError(startTask(root, 'explicit-conflict', ['repo-a'], {}, { noRepos: true }));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: exclusivityMessage, hint: exclusivityHint, details: { conflicts: ['--repo'] } });
  });

  it('starts without a repository selection through the CLI', async () => {
    const root = await makeEmptyRoot();
    const result = await runCli(['--root', root, '--json', 'start', 'cli-implicit']);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope).toMatchObject({ ok: true, command: 'start', data: { repos: [], dependencies: { status: 'removed' } } });
    expectSchemaValid('start-result.schema.json', 'cli implicit no-repos', envelope);
  });
});

describe('resuming repository-free and repository tasks', () => {
  it('resumes a --no-repos task with the same flag and keeps its identity', async () => {
    const root = await makeEmptyRoot();
    const first = await startTask(root, 'resume-norepos', [], { goal: 'first' }, { noRepos: true });
    const taskRoot = first.taskRoot as string;
    await fs.appendFile(path.join(taskRoot, 'context', 'current-task.md'), '\nPreserve this prompt note.\n');

    const second = await startTask(root, 'resume-norepos', [], { goal: 'second' }, { noRepos: true });
    expect(second).toMatchObject({ resumed: true, taskRoot, repos: [], doctor: { ok: true } });
    const manifest = await readManifest(taskRoot);
    expect(manifest.task.id).toBe((first.task as { id: string }).id);
    expect(manifest.repos).toEqual({});
    await expect(fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).resolves.toContain(
      'Preserve this prompt note.'
    );
    await expect(fs.access(path.join(taskRoot, 'repos'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects resuming a repository-free task with a repository selection without touching disk', async () => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const { taskRoot } = await startNoRepo(root, 'resume-cross');
    await fs.appendFile(path.join(taskRoot, 'context', 'current-task.md'), '\nKeep this note.\n');

    const error = await caughtError(startTask(root, 'resume-cross', ['repo-a'], {}, { refreshLocal: false }));
    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Existing task uses a different repo set.',
      details: { existingRepos: [], requestedRepos: ['repo-a'] }
    });
    const manifest = await readManifest(taskRoot);
    expect(manifest.repos).toEqual({});
    await expect(fs.access(path.join(taskRoot, 'repos'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).resolves.toContain('Keep this note.');
  });

  it('rejects resuming a repository task without a selection the same way', async () => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const started = await startTask(root, 'resume-implicit', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const error = await caughtError(startTask(root, 'resume-implicit', [], {}));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', details: { existingRepos: ['repo-a'], requestedRepos: [] } });
    expect(Object.keys((await readManifest(started.taskRoot as string)).repos)).toEqual(['repo-a']);
  });

  it('resumes a repository-free task without a selection', async () => {
    const root = await makeEmptyRoot();
    const first = await startTask(root, 'resume-implicit-free', [], {});
    const second = await startTask(root, 'resume-implicit-free', [], {});
    expect(second).toMatchObject({ resumed: true, taskRoot: first.taskRoot, repos: [] });
  });

  it('rejects resuming a repository task with --no-repos without touching disk', async () => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const started = await startTask(root, 'resume-cross-reverse', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;

    const error = await caughtError(startTask(root, 'resume-cross-reverse', [], {}, { noRepos: true }));
    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Existing task uses a different repo set.',
      details: { existingRepos: ['repo-a'], requestedRepos: [] }
    });
    const manifest = await readManifest(taskRoot);
    expect(Object.keys(manifest.repos)).toEqual(['repo-a']);
    await expect(fs.access(path.join(taskRoot, 'repos', 'repo-a', '.git'))).resolves.toBeUndefined();
  });
});

describe('end planning for files at the task root', () => {
  it('classifies drafts as archive entries, build output as delete, and protects entries whose names contain the terminating infix', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot } = await startNoRepo(root, 'end-plan-task-files');

    await writeTree(taskRoot, {
      'prompt-draft.md': '# Prompt draft\n',
      'prompt.terminating-notes.md': 'interrupted-looking name, real content\n',
      'research/notes.md': 'research findings\n',
      'leftover.terminating-1700000000000-deadbeef/draft.md': 'a directory whose name contains the infix is still user content\n'
    });
    await fs.mkdir(path.join(taskRoot, 'dist'), { recursive: true });
    await fs.writeFile(path.join(taskRoot, 'dist', 'bundle.js'), 'throw 1;\n');

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: false, requiresArchiveUntracked: true, requiresArchiveUnpushed: false });
    const plan = taskFilesPlan(dry) as unknown as Record<string, string[]>;
    expect(plan.block).toEqual([]);
    expect(plan.unpushed).toEqual([]);
    expect(plan.errors).toEqual([]);
    expect([...plan.archive].sort()).toEqual([
      'leftover.terminating-1700000000000-deadbeef',
      'prompt-draft.md',
      'prompt.terminating-notes.md',
      'research'
    ]);
    expect(plan.delete).toEqual(['dist']);
    expect(Object.keys(dry.plan as object)).toEqual(['__task-files__']);
    expectSchemaValid('end-result.schema.json', 'no-repos end dry-run', { ok: true, command: 'end', data: dry });
  });

  it('omits the __task-files__ plan key when a repository-free task root only has managed entries', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot } = await startNoRepo(root, 'end-plan-clean');
    const dry = await endTask(root, taskRoot, false);
    expect(dry.plan).toEqual({});
    expect(dry).toMatchObject({ requiresArchiveUntracked: false });
    expect('__task-files__' in (dry.plan as Record<string, unknown>)).toBe(false);
    expectSchemaValid('end-result.schema.json', 'clean no-repos end dry-run', { ok: true, command: 'end', data: dry });
  });

  it('keeps the plan shape unchanged for an ordinary repository task without stray task-root files', async () => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const started = await startTask(root, 'end-plan-with-repos', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const dry = await endTask(root, started.taskRoot as string, false);
    expect(Object.keys(dry.plan as object)).toEqual(['repo-a']);
    expect(taskFilesPlan(dry)).toBeUndefined();
  });
});

describe('end --execute with task-root files', () => {
  it('requires --archive-untracked when task-root drafts exist', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot } = await startNoRepo(root, 'end-execute-refusal');
    await fs.writeFile(path.join(taskRoot, 'prompt-draft.md'), 'draft\n');
    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has protected untracked files.'
    });
    await expect(fs.access(path.join(taskRoot, 'prompt-draft.md'))).resolves.toBeUndefined();
  });

  it('archives drafts under task-files/, lets delete entries ride the sentinel, records index.jsonl, and reclaims', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot, id } = await startNoRepo(root, 'end-execute-task-files');
    await writeTree(taskRoot, {
      'prompt-draft.md': '# Prompt draft\n',
      'research/notes.md': 'research findings\n'
    });
    await fs.mkdir(path.join(taskRoot, 'dist'), { recursive: true });
    await fs.writeFile(path.join(taskRoot, 'dist', 'bundle.js'), 'rebuildable\n');

    const ended = await endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    const archiveRoot = path.join(rootPaths(root).archive, id);
    expect(ended).toMatchObject({
      dryRun: false,
      archiveRoot,
      removedTaskRoot: taskRoot,
      reclaim: { mode: 'sync', reclaimed: true },
      unpushedBundles: []
    });
    expect(Object.keys(ended.plan as object)).toEqual(['__task-files__']);
    expectSchemaValid('end-result.schema.json', 'no-repos end execute', { ok: true, command: 'end', data: ended });

    expect(await readTree(path.join(archiveRoot, 'task-files'))).toEqual({
      'prompt-draft.md': '# Prompt draft\n',
      'research/notes.md': 'research findings\n'
    });
    await expect(fs.access(path.join(archiveRoot, 'protected-untracked'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(path.join(archiveRoot, 'task-files', 'dist'))).rejects.toMatchObject({ code: 'ENOENT' });
    // Context and generated surfaces are archived as usual.
    await expect(fs.access(path.join(archiveRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(archiveRoot, 'AGENTS.md'))).resolves.toBeUndefined();

    const indexLines = (await fs.readFile(path.join(rootPaths(root).archive, 'index.jsonl'), 'utf8')).trim().split('\n');
    const indexEntry = JSON.parse(indexLines[indexLines.length - 1]);
    expect(indexEntry).toMatchObject({ id, slug: 'end-execute-task-files', archiveRoot, repos: [] });

    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access((ended.reclaim as { sentinel: string }).sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('archives entries whose names contain the terminating infix instead of treating them as sentinels', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot, id } = await startNoRepo(root, 'end-execute-infix-names');
    await writeTree(taskRoot, {
      'prompt.terminating-notes.md': 'interrupted-looking name, real content\n',
      'leftover.terminating-1700000000000-deadbeef/draft.md': 'a directory whose name contains the infix is still user content\n'
    });

    const ended = await endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    const archiveRoot = path.join(rootPaths(root).archive, id);
    expect(ended).toMatchObject({ dryRun: false, archiveRoot });
    expect(await readTree(path.join(archiveRoot, 'task-files'))).toEqual({
      'prompt.terminating-notes.md': 'interrupted-looking name, real content\n',
      'leftover.terminating-1700000000000-deadbeef/draft.md': 'a directory whose name contains the infix is still user content\n'
    });
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

// Claude Code started at the task root keeps .claude/scheduled_tasks.lock there.
describe('end with a task-root .claude/ left by Claude Code', () => {
  const lock = '.claude/scheduled_tasks.lock';

  it('lets a lone scheduled_tasks.lock ride the sentinel, so end --execute needs no --archive-untracked', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot, id } = await startNoRepo(root, 'end-claude-lock-only');
    await writeTree(taskRoot, { [lock]: '{"pid":4242}\n' });

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: false, requiresArchiveUntracked: false, requiresArchiveUnpushed: false });
    expect(taskFilesPlan(dry)).toEqual({ block: [], archive: [], delete: [lock], unpushed: [], errors: [] });
    expectSchemaValid('end-result.schema.json', 'end dry-run with only the Claude lock', { ok: true, command: 'end', data: dry });

    const ended = await runCli(['--root', root, '--json', 'end', path.basename(taskRoot), '--execute', '--reclaim-sync']);
    expect(ended.exitCode, ended.stderr).toBe(0);
    const data = JSON.parse(ended.stdout).data;
    const archiveRoot = path.join(rootPaths(root).archive, id);
    expect(data).toMatchObject({ dryRun: false, archiveRoot, removedTaskRoot: taskRoot, reclaim: { mode: 'sync', reclaimed: true } });
    expect(taskFilesPlan(data)).toMatchObject({ archive: [], delete: [lock] });
    expectSchemaValid('end-result.schema.json', 'end execute with only the Claude lock', { ok: true, command: 'end', data });
    await expect(fs.access(path.join(archiveRoot, 'task-files'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('archives .claude/settings.local.json but not the lock beside it, and still requires --archive-untracked for it', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot, id } = await startNoRepo(root, 'end-claude-settings');
    await writeTree(taskRoot, { [lock]: '{"pid":4242}\n', '.claude/settings.local.json': '{"permissions":{}}\n' });

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUntracked: true });
    const plan = taskFilesPlan(dry) as unknown as Record<string, string[]>;
    expect(plan.archive).toEqual(['.claude/settings.local.json']);
    expect(plan.delete).toEqual([lock]);

    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has protected untracked files.'
    });
    expect(await readTree(path.join(taskRoot, '.claude'))).toEqual({ 'scheduled_tasks.lock': '{"pid":4242}\n', 'settings.local.json': '{"permissions":{}}\n' });

    const ended = await endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    const archiveRoot = path.join(rootPaths(root).archive, id);
    expect(ended).toMatchObject({ dryRun: false, archiveRoot, removedTaskRoot: taskRoot });
    expectSchemaValid('end-result.schema.json', 'end execute archiving Claude settings', { ok: true, command: 'end', data: ended });
    expect(await readTree(path.join(archiveRoot, 'task-files'))).toEqual({ '.claude/settings.local.json': '{"permissions":{}}\n' });
    await expect(fs.access(path.join(archiveRoot, 'task-files', lock))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('plans an empty .claude/ as delete and ends without --archive-untracked', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot, id } = await startNoRepo(root, 'end-claude-empty');
    await fs.mkdir(path.join(taskRoot, '.claude'));

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ requiresArchiveUntracked: false });
    expect(taskFilesPlan(dry)).toEqual({ block: [], archive: [], delete: ['.claude'], unpushed: [], errors: [] });

    const ended = await endTask(root, taskRoot, true, { reclaim: 'sync' });
    expect(ended).toMatchObject({ dryRun: false, archiveRoot: path.join(rootPaths(root).archive, id) });
    await expect(fs.access(path.join(rootPaths(root).archive, id, 'task-files'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('classifies every other .claude/ entry on its own and leaves a nested .claude/ to the ordinary task-root rule', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot, id } = await startNoRepo(root, 'end-claude-entries');
    await writeTree(taskRoot, {
      [lock]: 'lock\n',
      '.claude/node_modules/pkg/index.js': 'rebuildable\n',
      '.claude/skills/review/SKILL.md': '# review\n',
      'nested/.claude/scheduled_tasks.lock': 'not at the task root\n'
    });

    const dry = await endTask(root, taskRoot, false);
    const plan = taskFilesPlan(dry) as unknown as Record<string, string[]>;
    expect([...plan.archive].sort()).toEqual(['.claude/skills', 'nested']);
    expect([...plan.delete].sort()).toEqual(['.claude/node_modules', lock]);
    expect(dry).toMatchObject({ requiresArchiveUntracked: true });

    const ended = await endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    expect(await readTree(path.join(rootPaths(root).archive, id, 'task-files'))).toEqual({
      '.claude/skills/review/SKILL.md': '# review\n',
      'nested/.claude/scheduled_tasks.lock': 'not at the task root\n'
    });
    expect(ended).toMatchObject({ removedTaskRoot: taskRoot });
  });

  it('archives a directory named scheduled_tasks.lock instead of treating it as the runtime lock', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot, id } = await startNoRepo(root, 'end-claude-lock-dir');
    await writeTree(taskRoot, { [`${lock}/note.md`]: 'a directory, not the lock\n' });

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ requiresArchiveUntracked: true });
    expect(taskFilesPlan(dry)).toMatchObject({ archive: [lock], delete: [] });

    await endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    expect(await readTree(path.join(rootPaths(root).archive, id, 'task-files'))).toEqual({ [`${lock}/note.md`]: 'a directory, not the lock\n' });
  });

  it.each([
    ['a symlink to a directory', 'symlink'],
    ['a regular file', 'file']
  ])('archives .claude whole when it is %s, without looking inside', async (_label, kind) => {
    const root = await makeEmptyRoot();
    const { taskRoot, id } = await startNoRepo(root, `end-claude-${kind}`);
    const target = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-claude-target-'));
    try {
      await writeTree(target, { 'scheduled_tasks.lock': 'lock\n' });
      if (kind === 'symlink') {
        await fs.symlink(target, path.join(taskRoot, '.claude'));
      } else {
        await fs.writeFile(path.join(taskRoot, '.claude'), 'not a directory\n');
      }

      const dry = await endTask(root, taskRoot, false);
      expect(dry).toMatchObject({ requiresArchiveUntracked: true });
      expect(taskFilesPlan(dry)).toEqual({ block: [], archive: ['.claude'], delete: [], unpushed: [], errors: [] });

      await endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' });
      const archived = path.join(rootPaths(root).archive, id, 'task-files', '.claude');
      if (kind === 'symlink') {
        expect((await fs.lstat(archived)).isSymbolicLink()).toBe(true);
        expect(await fs.readlink(archived)).toBe(target);
      } else {
        await expect(fs.readFile(archived, 'utf8')).resolves.toBe('not a directory\n');
      }
      // The link target outside the task is never touched.
      expect(await readTree(target)).toEqual({ 'scheduled_tasks.lock': 'lock\n' });
    } finally {
      await fs.rm(target, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)('archives an unreadable .claude/ whole, so execute surfaces the error instead of dropping it', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot } = await startNoRepo(root, 'end-claude-unreadable');
    const claudeDir = path.join(taskRoot, '.claude');
    await writeTree(taskRoot, { [lock]: 'lock\n', '.claude/settings.local.json': '{}\n' });
    await fs.chmod(claudeDir, 0o000);
    try {
      const dry = await endTask(root, taskRoot, false);
      expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUntracked: true });
      expect(taskFilesPlan(dry)).toEqual({ block: [], archive: ['.claude'], delete: [], unpushed: [], errors: [] });

      const failed = await caughtError(endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
      expect(failed).toMatchObject({ code: 'BLOCKING_STATE', message: 'Could not move protected untracked files into the archive.' });
      expect(failed.details.error).toContain('EACCES');
      await expect(fs.access(path.join(taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    } finally {
      await fs.chmod(claudeDir, 0o755);
    }
    expect(await readTree(claudeDir)).toEqual({ 'scheduled_tasks.lock': 'lock\n', 'settings.local.json': '{}\n' });
  });

  it('plans the lock beside an ordinary repository task without requiring --archive-untracked', async () => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const started = await startTask(root, 'end-claude-repo-task', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    await writeTree(taskRoot, { [lock]: 'lock\n' });

    const dry = await endTask(root, taskRoot, false);
    expect(Object.keys(dry.plan as object)).toEqual(['repo-a', '__task-files__']);
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUntracked: false });
    expect(taskFilesPlan(dry)).toMatchObject({ archive: [], delete: [lock] });

    const ended = await endTask(root, taskRoot, true, { reclaim: 'sync' });
    expect(ended).toMatchObject({ dryRun: false, removedTaskRoot: taskRoot });
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('end --execute when an interrupted run left task-files in a staging directory', () => {
  it('refuses while the staging copy is the only draft, then completes after copy-back and gc', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot, id } = await startNoRepo(root, 'end-stranded-task-files');
    const archive = rootPaths(root).archive;
    const stranded = path.join(archive, `${id}.terminating-1700000000000-deadbeef`);
    const draft = path.join(taskRoot, 'prompt-draft.md');
    await fs.writeFile(draft, 'sole draft copy\n');
    await fs.mkdir(path.join(stranded, 'task-files'), { recursive: true });
    await fs.rename(draft, path.join(stranded, 'task-files', 'prompt-draft.md'));
    const options = { archiveUntracked: true, reclaim: 'sync' as const };

    const error = await caughtError(endTask(root, taskRoot, true, options));
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE',
      exitCode: 2,
      message: 'An earlier end --execute left protected files in a staging directory.',
      hint: expect.stringContaining('anything under task-files/ that is missing from the task root back beside it'),
      details: { staging: [stranded] }
    });
    // The refused retry must not delete or move the staging copy, which is the only one left.
    expect(await readTree(stranded)).toEqual({ 'task-files/prompt-draft.md': 'sole draft copy\n' });
    expect(existsSync(draft)).toBe(false);
    await expect(fs.access(path.join(taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    expect(readdirSync(rootPaths(root).tasks).filter((entry) => entry.includes('.terminating-'))).toEqual([]);

    await fs.copyFile(path.join(stranded, 'task-files', 'prompt-draft.md'), draft);
    const gc = await runCli(['--root', root, '--json', 'gc']);
    expect(gc.exitCode).toBe(0);
    expect((JSON.parse(gc.stdout) as { data: { reaped: string[] } }).data.reaped).toEqual([stranded]);

    const ended = await endTask(root, taskRoot, true, options);
    const archiveRoot = path.join(archive, id);
    expect(ended).toMatchObject({ dryRun: false, archiveRoot });
    expect(await readTree(path.join(archiveRoot, 'task-files'))).toEqual({ 'prompt-draft.md': 'sole draft copy\n' });
    await expect(fs.access(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses on a single staging directory that holds both protected-untracked/ and task-files/', async () => {
    const { root } = await makeRootWithRepos(['repo-a']);
    const started = await startTask(root, 'end-stranded-both-kinds', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const id = (await readManifest(taskRoot)).task.id;
    const archive = rootPaths(root).archive;
    const stranded = path.join(archive, `${id}.terminating-1700000000001-cafef00d`);
    const repoEnv = path.join(taskRoot, 'repos', 'repo-a', '.env.local');
    const draft = path.join(taskRoot, 'prompt.md');
    await fs.writeFile(repoEnv, 'SECRET=1\n');
    await fs.writeFile(draft, 'draft\n');
    await fs.mkdir(path.join(stranded, 'protected-untracked', 'repo-a'), { recursive: true });
    await fs.mkdir(path.join(stranded, 'task-files'), { recursive: true });
    await fs.rename(repoEnv, path.join(stranded, 'protected-untracked', 'repo-a', '.env.local'));
    await fs.rename(draft, path.join(stranded, 'task-files', 'prompt.md'));

    const error = await caughtError(endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'An earlier end --execute left protected files in a staging directory.',
      details: { staging: [stranded] }
    });
    expect(await readTree(stranded)).toEqual({
      'protected-untracked/repo-a/.env.local': 'SECRET=1\n',
      'task-files/prompt.md': 'draft\n'
    });
    expect(existsSync(repoEnv)).toBe(false);
    expect(existsSync(draft)).toBe(false);
  });
});

describe('end planning when a repository is registered under a reserved plan key', () => {
  it('keeps task-root files and the repository on separate plan keys, blocks teardown, and refuses execute without touching files', async () => {
    const { root } = await makeRootWithRepos(['__task-files__']);
    const started = await startTask(root, 'end-reserved-key-repo', ['__task-files__'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    await fs.writeFile(path.join(taskRoot, 'prompt.md'), 'task root draft\n');
    const repoPath = path.join(taskRoot, 'repos', '__task-files__');
    await fs.writeFile(path.join(repoPath, 'untracked-notes.md'), 'repo work\n');

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true, requiresArchiveUntracked: true });
    const plan = dry.plan as Record<string, Record<string, unknown>>;
    expect(Object.keys(plan)).toEqual(['__repo:__task-files__', '__task-files__']);
    expect(plan['__task-files__']).toMatchObject({ block: [], archive: ['prompt.md'], delete: [], unpushed: [] });
    const repoPlan = plan['__repo:__task-files__'] as Record<string, unknown>;
    expect(repoPlan.block).toEqual(['<reserved-plan-key>']);
    expect(repoPlan.archive).toEqual(['untracked-notes.md']);
    expect(repoPlan.errors).toEqual([
      {
        reason: 'reserved-plan-key',
        key: '__task-files__',
        hint: 'Rename the registered repository; "__task-files__" is reserved for task-level end planning.'
      }
    ]);
    expectSchemaValid('end-result.schema.json', 'reserved-key repo end dry-run', { ok: true, command: 'end', data: dry });

    await expect(endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has blocking repository state.'
    });
    await expect(fs.readFile(path.join(taskRoot, 'prompt.md'), 'utf8')).resolves.toBe('task root draft\n');
    await expect(fs.readFile(path.join(repoPath, 'untracked-notes.md'), 'utf8')).resolves.toBe('repo work\n');
    await expect(fs.access(path.join(taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
  });

  it('keeps a repository named __quarantine__ apart from a real non-empty quarantine and blocks on both', async () => {
    const { root } = await makeRootWithRepos(['__quarantine__']);
    const started = await startTask(root, 'end-reserved-quarantine-key', ['__quarantine__'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    await fs.mkdir(path.join(taskRoot, 'quarantine', 'stranded-repo'), { recursive: true });
    await fs.writeFile(path.join(taskRoot, 'quarantine', 'stranded-repo', 'note.txt'), 'quarantined\n');
    const repoPath = path.join(taskRoot, 'repos', '__quarantine__');
    await fs.writeFile(path.join(repoPath, 'untracked-notes.md'), 'repo work\n');

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    const plan = dry.plan as Record<string, Record<string, unknown>>;
    expect(Object.keys(plan)).toEqual(['__repo:__quarantine__', '__quarantine__']);
    expect(plan['__quarantine__']).toMatchObject({
      block: ['stranded-repo'],
      errors: [{ reason: 'quarantine-not-empty' }]
    });
    const repoPlan = plan['__repo:__quarantine__'] as Record<string, unknown>;
    expect(repoPlan.block).toEqual(['<reserved-plan-key>']);
    expect(repoPlan.archive).toEqual(['untracked-notes.md']);
    expect(repoPlan.errors).toEqual([
      {
        reason: 'reserved-plan-key',
        key: '__quarantine__',
        hint: 'Rename the registered repository; "__quarantine__" is reserved for task-level end planning.'
      }
    ]);
    expectSchemaValid('end-result.schema.json', 'reserved quarantine-key repo end dry-run', { ok: true, command: 'end', data: dry });

    await expect(endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' })).rejects.toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has blocking repository state.'
    });
    await expect(fs.readFile(path.join(taskRoot, 'quarantine', 'stranded-repo', 'note.txt'), 'utf8')).resolves.toBe('quarantined\n');
    await expect(fs.readFile(path.join(repoPath, 'untracked-notes.md'), 'utf8')).resolves.toBe('repo work\n');
  });
});

describe('aborted end --execute puts task-root files back', () => {
  it('restores a moved draft beside the copy that failed to remove and reports it as restoredAside', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot } = await startNoRepo(root, 'end-abort-move');
    const draft = path.join(taskRoot, 'prompt-draft.md');
    await fs.writeFile(draft, 'draft body\n');

    vi.resetModules();
    vi.doMock('./fsutil.js', async () => {
      const actual = await vi.importActual<typeof import('./fsutil.js')>('./fsutil.js');
      return {
        ...actual,
        removeTree: vi.fn(async (target: string) => {
          if (path.resolve(target) === draft) {
            throw Object.assign(new Error(`EACCES: permission denied, unlink '${draft}'`), { code: 'EACCES' });
          }
          return actual.removeTree(target);
        })
      };
    });
    const { endTask: injectedEndTask } = await import('./task.js');

    const before = Date.now();
    const error = await caughtError(injectedEndTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    const after = Date.now();
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE',
      exitCode: 2,
      message: 'Could not move protected untracked files into the archive.',
      hint: 'Any protected files already moved were put back into the task. Fix the failure in details.error (for example file permissions), then retry end --execute.',
      details: { error: expect.stringContaining('EACCES') }
    });
    const restoredAside = error.details.restoredAside as string[];
    expect(restoredAside).toHaveLength(1);
    expect(restoredAside[0]).toMatch(/^__task-files__\/prompt-draft\.md\.chora-restored-\d+$/);
    const stamp = Number(restoredAside[0].slice('__task-files__/prompt-draft.md.chora-restored-'.length));
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(after);

    // The original draft is untouched and the staged copy sits beside it.
    await expect(fs.readFile(draft, 'utf8')).resolves.toBe('draft body\n');
    await expect(
      fs.readFile(path.join(taskRoot, 'prompt-draft.md.chora-restored-'.concat(`${stamp}`)), 'utf8')
    ).resolves.toBe('draft body\n');
    expect(await fs.readdir(rootPaths(root).archive).catch(() => [])).toEqual([]);
    await expect(fs.access(path.join(taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
  });

  it('puts files back on the final re-check: a recreated path keeps its content and the moved copy goes aside', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot } = await startNoRepo(root, 'end-abort-final-check');
    const draftA = path.join(taskRoot, 'draft-a.md');
    const draftB = path.join(taskRoot, 'draft-b.md');
    await fs.writeFile(draftA, 'original A\n');
    await fs.writeFile(draftB, 'original B\n');

    let taskRootScans = 0;
    vi.spyOn(fs, 'readdir').mockImplementation((async (target: string, options?: unknown) => {
      const realReaddir = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).readdir;
      if (path.resolve(String(target)) === taskRoot && options && (options as { withFileTypes?: boolean }).withFileTypes) {
        taskRootScans += 1;
        // The plan is checked again under the operation lock before anything moves.
        if (taskRootScans === 3) {
          // A draft reappears while archival is finishing: the final re-plan must catch it.
          await fs.writeFile(draftA, 'RECREATED A\n');
        }
      }
      return realReaddir(target as any, options as any);
    }) as unknown as typeof fs.readdir);

    const before = Date.now();
    const error = await caughtError(endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    const after = Date.now();
    expect(taskRootScans).toBe(3);
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task state changed during teardown.',
      hint: 'Any protected files already moved were put back into the task. Inspect the final plan before retrying end --execute.',
      details: { plan: { ['__task-files__']: { archive: ['draft-a.md'] } } }
    });
    const restoredAside = error.details.restoredAside as string[];
    expect(restoredAside).toHaveLength(1);
    expect(restoredAside[0]).toMatch(/^__task-files__\/draft-a\.md\.chora-restored-\d+$/);
    const stamp = Number(restoredAside[0].slice('__task-files__/draft-a.md.chora-restored-'.length));
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(after);

    await expect(fs.readFile(draftA, 'utf8')).resolves.toBe('RECREATED A\n');
    await expect(fs.readFile(path.join(taskRoot, `draft-a.md.chora-restored-${stamp}`), 'utf8')).resolves.toBe('original A\n');
    // draft-b was not recreated, so its archived copy goes back to its original path.
    await expect(fs.readFile(draftB, 'utf8')).resolves.toBe('original B\n');
    expect(await fs.readdir(rootPaths(root).archive).catch(() => [])).toEqual([]);
    await expect(fs.access(path.join(taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
  });

  it('puts task-root files back and discards the new archive when the final task-root rename fails', async () => {
    const root = await makeEmptyRoot();
    const { taskRoot } = await startNoRepo(root, 'end-abort-rename');
    const draft = path.join(taskRoot, 'prompt-draft.md');
    await fs.writeFile(draft, 'draft body\n');
    const archiveRoot = path.join(rootPaths(root).archive, (await readManifest(taskRoot)).task.id);
    const injected = 'injected failure renaming the task root';
    let failedOnce = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!failedOnce && String(from) === taskRoot) {
        failedOnce = true;
        throw Object.assign(new Error(injected), { code: 'EACCES' });
      }
      const realRename = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).rename;
      return realRename(from, to);
    });

    const error = await caughtError(endTask(root, taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    expect(failedOnce).toBe(true);
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Could not finish teardown.',
      hint: 'Any protected files already moved were put back into the task and the new archive was removed. Fix the failure in details.error (for example directory permissions), then retry end --execute.',
      details: { error: injected, restoredAside: [] }
    });
    await expect(fs.readFile(draft, 'utf8')).resolves.toBe('draft body\n');
    expect(existsSync(archiveRoot)).toBe(false);
    expect(readdirSync(rootPaths(root).archive).filter((entry) => entry.includes('.terminating-'))).toEqual([]);
    await expect(fs.access(path.join(taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
  });
});

describe('add-repo on a repository-free task', () => {
  it('adds the first repository, preserves task identity, and provisions only the selected repository', async () => {
    const { root } = await makeRootWithRepos(['repo-a', 'repo-b']);
    const { taskRoot, id } = await startNoRepo(root, 'add-first-repo');
    await fs.appendFile(path.join(taskRoot, 'context', 'current-task.md'), '\nPrompt research preserved.\n');

    const added = await addReposToTask(root, taskRoot, ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    expect(added).toMatchObject({
      taskRoot,
      repos: ['repo-a'],
      addedRepos: ['repo-a'],
      alreadyPresentRepos: [],
      doctor: { ok: true, health: 'healthy', operational: true },
      dependencies: { status: 'removed', autoInstall: false }
    });

    const manifest = await readManifest(taskRoot);
    expect(manifest.task.id).toBe(id);
    expect(Object.keys(manifest.repos)).toEqual(['repo-a']);
    await expect(fs.access(path.join(taskRoot, 'repos', 'repo-a', '.git'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(taskRoot, 'repos', 'repo-b'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(mirrorPath(root, 'repo-b'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(mirrorPath(root, 'repo-a'))).resolves.toBeUndefined();

    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('- repo-a\n  - Path: repos/repo-a');
    expect(agents).not.toContain('repository-free workspace');
    const workspace = JSON.parse(await fs.readFile(path.join(taskRoot, 'add-first-repo.code-workspace'), 'utf8'));
    expect(workspace.folders).toEqual([
      { name: 'task-context', path: '.' },
      { name: 'repo-a', path: 'repos/repo-a' }
    ]);
    await expect(fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).resolves.toContain(
      'Prompt research preserved.'
    );

    const status = await statusTask(taskRoot);
    expect(Object.keys(status.repos as Record<string, unknown>)).toEqual(['repo-a']);
    const tasks = await listTasks(root);
    expect(tasks.find((task) => task.slug === 'add-first-repo')).toMatchObject({ repoCount: 1 });
  });
});
