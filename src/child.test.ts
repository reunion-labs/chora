import { execFileSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChildTask, returnChildResults } from './child.js';
import { acquireHookWorkspaceLock, listHookLocks } from './hooks-lock.js';
import { readHookOperation } from './hooks-operation-store.js';
import { readRun } from './hooks-store.js';
import { runCli } from './index.js';
import { initRoot } from './init.js';
import { readManifest, writeManifest } from './manifest.js';
import { personalPromptPath } from './personal-prompt.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { addReposToTask, endTask, startTask } from './task.js';
import type { Manifest } from './types.js';

let base = '';
let root = '';
let sources = '';
let config = '';
let orderLog = '';
const lockedDirs: string[] = [];

const IGNORED = '.env.local\nlocal/\nlocallink\nlinkdir\n*.ignored\n';
const PROMPT = 'Confirm the child plan.';
const SELECTION_INVALID = 'The child task selection is not valid.';
const CHECKOUT_REASON =
  'The parent checkout is missing, has no commit, or does not use the task mirror recorded in its manifest; run chora doctor on the parent task.';
const COPY_CHANGED = 'A selected path changed into a symbolic link or special file while it was being copied.';
const CHILD_NOTE =
  /## Current State\n\n<!-- chora:start-failure -->\n- Workspace creation failed at (\S+): ([A-Z_]+) — (.+)\n- Repos, inherited materials or local files may be missing\. A child task cannot be resumed: check `chora end <task> --dry-run --json`, end this task, then run `chora child create` again\.\n<!-- \/chora:start-failure -->\n\n/;
const recorderScript = `import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.CHORA_HOOK_CONTEXT, 'utf8'));
fs.appendFileSync(process.argv[2], JSON.stringify({ label: process.argv[3], event: context.event, result: context.result.status, parentId: context.task.parent_id ?? null }) + '\\n');
if (process.argv[3].startsWith('fail-')) process.exit(9);
`;
const mutateScript = `import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
const [kind, target, linkTarget] = process.argv.slice(2);
fs.rmSync(target, { recursive: true, force: true });
if (kind === 'symlink') fs.symlinkSync(linkTarget, target);
else execFileSync('mkfifo', [target]);
`;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-child-'));
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  config = path.join(base, 'config');
  orderLog = path.join(base, 'order.jsonl');
  await fs.mkdir(config, { recursive: true });
  vi.stubEnv('CHORA_CONFIG_HOME', config);
  for (const name of ['alpha', 'beta', 'gamma']) {
    await sourceRepo(name);
  }
  await initRoot(root);
  await scanRepos(root, sources, true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock('./doctor.js');
  for (const dir of lockedDirs.splice(0)) {
    await fs.chmod(dir, 0o755);
  }
  await fs.rm(base, { recursive: true, force: true });
});

async function sourceRepo(name: string): Promise<void> {
  const repo = path.join(sources, name);
  await write(path.join(repo, 'README.md'), `${name}\n`);
  await write(path.join(repo, '.gitignore'), IGNORED);
  git(['init', '-q', '-b', 'main'], repo);
  commitAll(repo, 'init');
}

function commitAll(repo: string, message: string): string {
  git(['add', '-A'], repo);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', message], repo);
  return headOf(repo);
}

function headOf(repo: string): string {
  return git(['rev-parse', 'HEAD'], repo).stdout.trim();
}

async function commitFile(repo: string, file: string, content: string, message: string): Promise<string> {
  await write(path.join(repo, file), content);
  return commitAll(repo, message);
}

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

function mkfifo(file: string): void {
  execFileSync('mkfifo', [file]);
}

function checkout(taskRoot: string, repo: string): string {
  return path.join(taskRoot, 'repos', repo);
}

async function startParent(repos = ['alpha', 'beta'], slug = 'parent') {
  const created = await startTask(root, slug, repos, { goal: 'Parent goal' }, { refreshLocal: false });
  const taskRoot = created.taskRoot as string;
  return { root: taskRoot, id: (created.task as Manifest['task']).id, name: path.basename(taskRoot) };
}

function ref(created: Record<string, unknown>) {
  const task = created.task as Manifest['task'];
  return { id: task.id, slug: task.slug, name: path.basename(created.taskRoot as string), root: created.taskRoot as string };
}

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (error: unknown) => error
  );
}

async function entries(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function taskNames(): Promise<string[]> {
  return entries(path.join(root, 'tasks'));
}

// Content of every entry below dir; special files are only lstat-ed, never opened.
async function snapshot(dir: string, skip: (relative: string) => boolean = () => false): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (current: string): Promise<void> => {
    for (const name of (await fs.readdir(current)).sort()) {
      const absolute = path.join(current, name);
      const relative = path.relative(dir, absolute);
      if (skip(relative)) continue;
      const stat = await fs.lstat(absolute);
      if (stat.isSymbolicLink()) {
        result[relative] = `link:${await fs.readlink(absolute)}`;
      } else if (stat.isDirectory()) {
        result[relative] = 'dir';
        await walk(absolute);
      } else if (stat.isFile()) {
        result[relative] = `file:${await fs.readFile(absolute, 'utf8')}`;
      } else {
        result[relative] = 'special';
      }
    }
  };
  await walk(dir);
  return result;
}

async function runIndex(taskRoot: string): Promise<Array<Record<string, unknown>>> {
  try {
    const text = await fs.readFile(path.join(taskRoot, 'context', 'runs', 'index.jsonl'), 'utf8');
    return text.trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

const outcomes = (lines: Array<Record<string, unknown>>) => lines.map(({ command, ok, error }) => ({ command, ok, error }));

let ajv: Ajv2020 | undefined;
async function valid(schemaName: string, value: unknown): Promise<void> {
  if (!ajv) {
    ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false });
    const dir = path.join(process.cwd(), 'docs/json-schemas');
    for (const file of await fs.readdir(dir)) {
      if (file.endsWith('.schema.json')) ajv.addSchema(JSON.parse(await fs.readFile(path.join(dir, file), 'utf8')), file);
    }
  }
  const validate = ajv.getSchema(`${schemaName}.schema.json`)!;
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

async function cliWith(run: typeof runCli, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  let code = 0;
  await run(['node', 'chora', '--root', root, '--json', ...args], {
    stdout: (value) => out.push(value),
    stderr: (value) => err.push(value),
    setExitCode: (value) => {
      code = value;
    }
  });
  return { code, output: out.length ? JSON.parse(out.join('\n')) : null, error: err.length ? JSON.parse(err.join('\n')) : null };
}

async function cli(...args: string[]) {
  return cliWith(runCli, ...args);
}

function onOperationLock(slug: string, change: () => Promise<unknown>) {
  const link = fs.link.bind(fs);
  let changed = false;
  const spy = vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (!changed && String(args[1]).includes('/workspace-locks/') && JSON.parse(await fs.readFile(args[0], 'utf8')).taskId === `operation:${slug}`) {
      changed = true;
      await change();
    }
    return link(...args);
  });
  return () => spy.mockRestore();
}

// A copy that opens a FIFO blocks until a writer appears: open one without
// blocking so the stuck operation can finish, then fail instead of hanging.
async function settlesWithoutWaitingOn<T>(fifo: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([promise, new Promise<'blocked'>((resolve) => { timer = setTimeout(() => resolve('blocked'), 15_000); })]);
    if (outcome !== 'blocked') return outcome;
  } finally {
    clearTimeout(timer);
  }
  const writer = await fs.open(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK).catch(() => null);
  await writer?.close();
  await promise.catch(() => undefined);
  throw new Error(`the operation blocked on the FIFO ${fifo}`);
}

async function globalHooks(hooks: Record<string, unknown>[]): Promise<void> {
  await fs.writeFile(path.join(config, 'prompt.md'), PROMPT);
  await fs.writeFile(path.join(config, 'record.mjs'), recorderScript);
  await fs.writeFile(path.join(config, 'mutate.mjs'), mutateScript);
  await fs.writeFile(path.join(config, 'hooks.json'), JSON.stringify({ schema_version: 1, hooks }));
}

function prompt(id: string, events: string[]) {
  return { id, type: 'prompt', prompt_file: 'prompt.md', enabled: true, events, executor: 'caller', timeout_ms: 30_000 };
}

function script(id: string, events: string[], extra: Record<string, unknown> = {}) {
  return { id, enabled: true, events, script: 'record.mjs', interpreter: process.execPath, args: [orderLog, id], ...extra };
}

async function executed(): Promise<Array<Record<string, unknown>>> {
  try {
    return (await fs.readFile(orderLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function importWithDoctor(doctor: () => Promise<unknown>) {
  vi.resetModules();
  vi.doMock('./doctor.js', async () => ({
    ...(await vi.importActual<typeof import('./doctor.js')>('./doctor.js')),
    doctorTask: vi.fn(doctor)
  }));
  return { child: await import('./child.js'), index: await import('./index.js') };
}

const step = (hookId: string, type = 'script', scope = 'global', repo: string | null = null) => ({ hookId, scope, repo, type, mode: 'sync' });
const later = { repoHooks: 'planned-after-materialization' };
const main = { stage: 'main', event: null, when: 'always', hooks: [] };
type Summary = { event: string; runs: Array<{ id: string; hookId: string; status: string }> };
const statuses = (summaries: Summary[]) => summaries.map((summary) => [summary.event, summary.runs.map((run) => [run.hookId, run.status])]);

describe('child create', () => {
  it('starts each child repo at the exact parent commit from the shared mirror and copies only the selected materials', async () => {
    const parent = await startParent(['alpha', 'beta']);
    const alpha = checkout(parent.root, 'alpha');
    const beta = checkout(parent.root, 'beta');
    const parentManifest = await readManifest(parent.root);
    const alphaSha = await commitFile(alpha, 'src/feature.ts', 'export const feature = 1;\n', 'parent work');
    const betaSha = await commitFile(beta, 'beta.txt', 'beta work\n', 'beta work');
    git(['checkout', '-q', '--detach'], beta);
    await write(path.join(alpha, '.env.local'), 'SECRET=1\n');
    await write(path.join(alpha, 'local/secret.txt'), 'nested secret\n');
    await write(path.join(alpha, ':colon.ignored'), 'colon\n');
    await write(path.join(parent.root, 'context/notes/design.md'), 'design v1\n');
    await write(path.join(parent.root, 'context/evidence/run1/out.txt'), 'output\n');
    await fs.mkdir(path.join(parent.root, 'context/evidence/empty'));
    await write(personalPromptPath(root), 'Personal prompt v1');
    const upstream = await commitFile(path.join(sources, 'alpha'), 'upstream.txt', 'upstream\n', 'upstream only');
    const parentBefore = await snapshot(parent.root);

    const result = await createChildTask(root, parent.id, 'Kid Task', {
      repos: ['alpha', 'beta', 'alpha'],
      inputs: ['context/notes/design.md', 'context/evidence/'],
      repoLocalFiles: ['alpha=.env.local', 'alpha=local/secret.txt', 'alpha=:colon.ignored'],
      seed: { goal: 'Child goal', workspaceName: 'Kid workspace' }
    });
    await valid('child-create-result', { ok: true, command: 'child create', data: result });
    const childRoot = result.taskRoot as string;
    const task = result.task as Manifest['task'];
    expect(childRoot).toBe(path.join(root, 'tasks', `task-kid-task-${task.id}`));
    expect(task).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{8}$/),
      slug: 'kid-task',
      workspace_name: 'Kid workspace',
      created_at: expect.any(String),
      personal_prompt: 'Personal prompt v1',
      parent_id: parent.id
    });
    expect(result).toMatchObject({
      workspacePath: path.join(childRoot, result.workspaceFile as string),
      mainOperation: 'succeeded',
      parent: { id: parent.id, slug: 'parent', name: parent.name, root: parent.root },
      repos: [
        { repo: 'alpha', path: 'repos/alpha', parentBranch: `task/parent/alpha/${parent.id}`, baseSha: alphaSha, taskBranch: `task/kid-task/alpha/${task.id}` },
        { repo: 'beta', path: 'repos/beta', parentBranch: null, baseSha: betaSha, taskBranch: `task/kid-task/beta/${task.id}` }
      ],
      inputs: [
        { from: 'context/notes/design.md', to: 'context/inherited/notes/design.md' },
        { from: 'context/evidence', to: 'context/inherited/evidence' }
      ],
      repoLocalFiles: [
        { repo: 'alpha', path: '.env.local' },
        { repo: 'alpha', path: 'local/secret.txt' },
        { repo: 'alpha', path: ':colon.ignored' }
      ],
      receipt: 'context/inherited/files.json',
      doctor: { operational: true }
    });

    const childManifest = await readManifest(childRoot);
    await valid('manifest', childManifest);
    expect(childManifest.task).toEqual(task);
    expect(childManifest.defaults).toEqual(parentManifest.defaults);
    const fetch = { last_at: null, last_status: 'parent-head' };
    expect(childManifest.repos).toEqual({
      alpha: { ...parentManifest.repos.alpha, base_ref: `task/parent/alpha/${parent.id}`, base_ref_resolved_sha: alphaSha, task_branch: `task/kid-task/alpha/${task.id}`, fetch },
      beta: { ...parentManifest.repos.beta, base_ref: betaSha, base_ref_resolved_sha: betaSha, task_branch: `task/kid-task/beta/${task.id}`, fetch }
    });
    for (const [repo, sha] of [['alpha', alphaSha], ['beta', betaSha]]) {
      const repoPath = checkout(childRoot, repo!);
      expect(headOf(repoPath)).toBe(sha);
      expect(git(['symbolic-ref', '--short', 'HEAD'], repoPath).stdout.trim()).toBe(`task/kid-task/${repo}/${task.id}`);
      const commonDir = path.resolve(repoPath, git(['rev-parse', '--git-common-dir'], repoPath).stdout.trim());
      expect(await fs.realpath(commonDir)).toBe(await fs.realpath(parentManifest.repos[repo!]!.cache));
      expect(git(['remote', 'get-url', 'origin'], repoPath).stdout).toBe(git(['remote', 'get-url', 'origin'], checkout(parent.root, repo!)).stdout);
      expect(git(['status', '--porcelain'], repoPath).stdout).toBe('');
    }

    const childAlpha = checkout(childRoot, 'alpha');
    expect(await fs.readFile(path.join(childAlpha, '.env.local'), 'utf8')).toBe('SECRET=1\n');
    expect(await fs.readFile(path.join(childAlpha, 'local/secret.txt'), 'utf8')).toBe('nested secret\n');
    expect(await fs.readFile(path.join(childAlpha, ':colon.ignored'), 'utf8')).toBe('colon\n');
    expect(await entries(checkout(childRoot, 'beta'))).not.toContain('.env.local');
    const inherited = path.join(childRoot, 'context/inherited');
    expect(await snapshot(inherited, (relative) => relative === 'files.json')).toEqual({
      evidence: 'dir',
      'evidence/empty': 'dir',
      'evidence/run1': 'dir',
      'evidence/run1/out.txt': 'file:output\n',
      notes: 'dir',
      'notes/design.md': 'file:design v1\n'
    });
    const receipt = JSON.parse(await fs.readFile(path.join(inherited, 'files.json'), 'utf8'));
    expect(receipt).toEqual({ version: 1, copied_at: expect.any(String), inputs: result.inputs, repo_local_files: result.repoLocalFiles });
    expect(new Date(receipt.copied_at).toISOString()).toBe(receipt.copied_at);

    const agents = await fs.readFile(path.join(childRoot, 'AGENTS.md'), 'utf8');
    expect(agents).toContain(`## Parent Task\n\n- Parent Task ID: ${parent.id}\n`);
    expect(agents).toContain(`  - Base Ref: task/parent/alpha/${parent.id}\n  - Base Commit: ${alphaSha}\n  - Task Branch: task/kid-task/alpha/${task.id}\n`);
    expect(agents).toContain(`  - Base Ref: ${betaSha}\n  - Base Commit: ${betaSha}\n  - Task Branch: task/kid-task/beta/${task.id}\n`);
    expect(agents).toContain(`chora child return ${path.basename(childRoot)} --path result.md --json`);
    expect(await fs.readFile(path.join(childRoot, 'context/current-task.md'), 'utf8')).toContain('Child goal');

    expect(await snapshot(parent.root)).toEqual(parentBefore);
    expect(git(['--git-dir', parentManifest.repos.alpha!.cache, 'cat-file', '-e', `${upstream}^{commit}`], undefined, true).status).not.toBe(0);

    const laterSha = await commitFile(alpha, 'later.txt', 'later\n', 'later parent work');
    expect(headOf(childAlpha)).toBe(alphaSha);
    expect(git(['merge-base', '--is-ancestor', laterSha, 'HEAD'], childAlpha, true).status).toBe(1);
    const second = await createChildTask(root, parent.root, 'kid-two', { repos: ['alpha'] });
    const secondTask = second.task as Manifest['task'];
    expect(second.repos).toEqual([
      { repo: 'alpha', path: 'repos/alpha', parentBranch: `task/parent/alpha/${parent.id}`, baseSha: laterSha, taskBranch: `task/kid-two/alpha/${secondTask.id}` }
    ]);
    expect(headOf(checkout(second.taskRoot as string, 'alpha'))).toBe(laterSha);
    expect(headOf(childAlpha)).toBe(alphaSha);
    expect(secondTask).toMatchObject({ parent_id: parent.id, workspace_name: null, personal_prompt: 'Personal prompt v1' });
    expect(JSON.parse(await fs.readFile(path.join(second.taskRoot as string, 'context/inherited/files.json'), 'utf8'))).toEqual({
      version: 1,
      copied_at: expect.any(String),
      inputs: [],
      repo_local_files: []
    });
  }, 120_000);

  it('plans read-only with --dry-run, like start, and creates the same plan from the CLI with a log only in the child', async () => {
    const parent = await startParent(['alpha']);
    await write(path.join(parent.root, 'context/notes/design.md'), 'design\n');
    await write(path.join(checkout(parent.root, 'alpha'), '.env.local'), 'SECRET=1\n');
    const args = [
      'child', 'create', parent.name, 'kid', '--repo', 'alpha', '--input', 'context/notes/design.md', '--repo-local-file', 'alpha=.env.local',
      '--goal', 'Child goal', '--workspace-name', 'Kid'
    ];
    const before = await snapshot(root, (relative) => relative === 'cache');
    const dry = await cli(...args, '--dry-run');
    expect(dry.code).toBe(0);
    expect(dry.error).toBeNull();
    await valid('child-create-result', dry.output);
    expect(await snapshot(root, (relative) => relative === 'cache')).toEqual(before);
    const plan = dry.output.data;
    const startDry = await cli('start', 'other', '--repo', 'alpha', '--dry-run', '--no-refresh-local');
    expect(plan).toEqual({
      dryRun: true,
      taskRoot: path.join(root, 'tasks', `task-kid-${plan.task.id}`),
      task: { id: plan.task.id, slug: 'kid', workspace_name: 'Kid', created_at: expect.any(String), personal_prompt: null, parent_id: parent.id },
      parent: { id: parent.id, slug: 'parent', name: parent.name, root: parent.root },
      repos: [
        {
          repo: 'alpha',
          path: 'repos/alpha',
          parentBranch: `task/parent/alpha/${parent.id}`,
          baseSha: headOf(checkout(parent.root, 'alpha')),
          taskBranch: `task/kid/alpha/${plan.task.id}`
        }
      ],
      inputs: [{ from: 'context/notes/design.md', to: 'context/inherited/notes/design.md' }],
      repoLocalFiles: [{ repo: 'alpha', path: '.env.local' }],
      receipt: 'context/inherited/files.json',
      hooks: startDry.output.data.hooks,
      hookOrder: startDry.output.data.hookOrder,
      repoHooks: 'unavailable-until-materialization',
      dependencies: startDry.output.data.dependencies
    });

    const created = await cli(...args);
    expect(created.code).toBe(0);
    await valid('child-create-result', created.output);
    const data = created.output.data;
    expect(data.task.id).not.toBe(plan.task.id);
    expect(data.repos).toEqual([{ ...plan.repos[0], taskBranch: `task/kid/alpha/${data.task.id}` }]);
    expect({ parent: data.parent, inputs: data.inputs, repoLocalFiles: data.repoLocalFiles }).toEqual({
      parent: plan.parent,
      inputs: plan.inputs,
      repoLocalFiles: plan.repoLocalFiles
    });
    const logged = await runIndex(data.taskRoot);
    expect(logged).toEqual([
      { loggedAt: expect.any(String), command: 'child create', ok: true, error: null, dir: expect.stringMatching(/^chora-child-create-\d+$/) }
    ]);
    await valid('run-index-entry', logged[0]);
    await valid('child-create-result', JSON.parse(await fs.readFile(path.join(data.taskRoot, 'context/runs', logged[0]!.dir as string, 'command-result.json'), 'utf8')));
    expect(await runIndex(parent.root)).toEqual([]);
  }, 60_000);

  it('collects every selection problem in one VALIDATION_ERROR and creates nothing', async () => {
    const parent = await startParent(['alpha', 'beta', 'gamma']);
    const alpha = checkout(parent.root, 'alpha');
    const context = path.join(parent.root, 'context');
    await write(path.join(context, 'notes/design.md'), 'design\n');
    await write(path.join(context, 'evidence/a.txt'), 'a\n');
    await fs.symlink(path.join(context, 'notes'), path.join(context, 'link-dir'));
    await fs.symlink('notes/design.md', path.join(context, 'link-file.md'));
    await write(path.join(context, 'tree/ok.md'), 'ok\n');
    await fs.symlink('ok.md', path.join(context, 'tree/inner-link'));
    mkfifo(path.join(context, 'pipe'));
    await fs.mkdir(path.join(context, 'pipes/nested'), { recursive: true });
    mkfifo(path.join(context, 'pipes/nested/p'));
    await write(path.join(alpha, '.env.local'), 'SECRET=1\n');
    await fs.mkdir(path.join(alpha, 'local'));
    mkfifo(path.join(alpha, 'local/pipe'));
    await write(path.join(alpha, 'x.ignored'), 'real\n');
    await fs.symlink('x.ignored', path.join(alpha, 'locallink'));
    await fs.symlink('local', path.join(alpha, 'linkdir'));
    await fs.rm(checkout(parent.root, 'gamma'), { recursive: true, force: true });
    const before = await snapshot(root, (relative) => relative === 'cache');

    const absolute = path.join(parent.root, 'context/notes');
    const inputs = [
      '', '/', absolute, 'C:/context/notes', 'context\\notes', 'context/no\0tes', 'context//notes', './context/notes', 'context/../context/notes',
      'notes/design.md', 'context', 'context/',
      'context/.git/config', 'context/notes/.git',
      'context/manifest.yaml', 'context/runs', 'context/runs/x',
      'context/files.json',
      'context/notes/design.md', 'context/notes/design.md', 'context/notes/design.md/',
      'context/notes', 'context/NOTES/design.md',
      'context/evidence', 'context/evidence/a.txt',
      'context/missing.md', 'context/current-task.md/x',
      'context/link-dir/design.md', 'context/link-file.md', 'context/tree',
      'context/pipe', 'context/pipes'
    ];
    const repoLocalFiles = [
      'alpha', '=x', 'alpha=',
      'beta=.env.local', 'nope=.env.local',
      'alpha=.git/config', 'alpha=../outside', 'alpha=/etc/passwd', 'alpha=sub/.git', 'alpha=a//b',
      'gamma=.env.local',
      'alpha=.env.local', 'alpha=.env.local', 'alpha=.env.local/',
      'alpha=README.md', 'alpha=missing.ignored', 'alpha=README.md/x', 'alpha=local', 'alpha=local/pipe', 'alpha=locallink', 'alpha=linkdir/pipe'
    ];
    const form = 'Use a path relative to the parent task root without ".", ".." or empty segments.';
    const outside = 'Inputs must be files or directories inside the parent task context/, for example context/notes/design.md.';
    const gitMetadata = 'Git metadata is never inherited.';
    const identity = 'Task identity and run records are never inherited.';
    const missing = 'The path does not exist in the parent task.';
    const malformed = 'Use --repo-local-file <repo=path>.';
    const unselected = 'The repo is not selected with --repo.';
    const localForm = 'Use a path relative to the repository root without ".", "..", empty or .git segments.';
    const tracked = 'Only files that Git ignores can be copied as local repo files; tracked files already come with the commit.';
    const absent = 'The file does not exist in the parent checkout.';
    const irregular = 'Only regular files can be copied as local repo files.';
    const input = (value: string, reason: string) => ({ kind: 'input', path: value, reason });
    const local = (repo: string, value: string, reason: string) => ({ kind: 'repo-local-file', repo, path: value, reason });
    const problems = [
      { kind: 'repo', repo: 'gamma', path: 'repos/gamma', reason: CHECKOUT_REASON },
      ...['', '/', absolute, 'C:/context/notes', 'context\\notes', 'context/no\0tes', 'context//notes', './context/notes', 'context/../context/notes'].map((value) => input(value, form)),
      input('notes/design.md', outside), input('context', outside), input('context/', outside),
      input('context/.git/config', gitMetadata), input('context/notes/.git', gitMetadata),
      input('context/manifest.yaml', identity), input('context/runs', identity), input('context/runs/x', identity),
      input('context/files.json', 'It would overwrite the copy receipt context/inherited/files.json.'),
      input('context/notes', 'The path overlaps context/notes/design.md.'),
      input('context/NOTES/design.md', 'The path overlaps context/notes/design.md.'),
      input('context/evidence/a.txt', 'The path overlaps context/evidence.'),
      input('context/missing.md', missing), input('context/current-task.md/x', 'context/current-task.md is not a directory.'),
      input('context/link-dir/design.md', 'context/link-dir is a symbolic link.'),
      input('context/link-file.md', 'context/link-file.md is a symbolic link.'),
      input('context/tree', 'context/tree/inner-link is a symbolic link.'),
      input('context/pipe', 'context/pipe is not a regular file or directory.'),
      input('context/pipes', 'context/pipes/nested/p is not a regular file or directory.'),
      { kind: 'repo-local-file', path: 'alpha', reason: malformed },
      { kind: 'repo-local-file', path: '=x', reason: malformed },
      { kind: 'repo-local-file', path: 'alpha=', reason: malformed },
      local('beta', '.env.local', unselected), local('nope', '.env.local', unselected),
      ...['.git/config', '../outside', '/etc/passwd', 'sub/.git', 'a//b'].map((value) => local('alpha', value, localForm)),
      local('alpha', 'README.md', tracked),
      local('alpha', 'missing.ignored', absent), local('alpha', 'README.md/x', 'README.md is not a directory.'),
      local('alpha', 'local', irregular), local('alpha', 'local/pipe', irregular),
      local('alpha', 'locallink', 'locallink is a symbolic link.'),
      local('alpha', 'linkdir/pipe', 'linkdir is a symbolic link.')
    ];

    const error = await caught(createChildTask(root, parent.id, 'kid', { repos: ['alpha', 'gamma'], inputs, repoLocalFiles }));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1, message: SELECTION_INVALID, hint: 'Fix every entry in details.problems; nothing was created.' });
    expect(error.details).toEqual({ problems });

    const viaCli = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha', '--input', 'context', '--input', 'context/missing.md', '--repo-local-file', 'alpha=README.md');
    expect(viaCli.code).toBe(1);
    expect(viaCli.output).toBeNull();
    await valid('command-result', viaCli.error);
    expect(viaCli.error).toEqual({
      ok: false,
      command: 'child create',
      error: {
        code: 'VALIDATION_ERROR',
        message: SELECTION_INVALID,
        hint: 'Fix every entry in details.problems; nothing was created.',
        details: { problems: [input('context', outside), input('context/missing.md', missing), local('alpha', 'README.md', tracked)] }
      }
    });
    expect(await snapshot(root, (relative) => relative === 'cache')).toEqual(before);
  }, 60_000);

  it('stops on a selected path that cannot be inspected, without listing it as a problem or creating anything', async () => {
    const parent = await startParent(['alpha']);
    const locked = path.join(parent.root, 'context/locked');
    await write(path.join(locked, 'file.md'), 'secret\n');
    await fs.chmod(locked, 0o000);
    lockedDirs.push(locked);
    expect(await caught(createChildTask(root, parent.id, 'kid', { repos: ['alpha'], inputs: ['context/locked/file.md'] }))).toMatchObject({ code: 'EACCES' });
    const viaCli = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha', '--input', 'context/locked/file.md');
    expect(viaCli.code).toBe(5);
    expect(viaCli.error.error).toMatchObject({ code: 'UNEXPECTED_ERROR', message: expect.stringContaining('EACCES') });
    expect(await taskNames()).toEqual([parent.name]);
  });

  it('refuses a child parent, a missing or unknown repo selection and a taken slug before inspecting checkouts', async () => {
    const parent = await startParent(['alpha', 'beta']);
    const child = await createChildTask(root, parent.id, 'kid', { repos: ['alpha'] });
    const childRoot = child.taskRoot as string;

    const nested = await caught(createChildTask(root, path.basename(childRoot), 'grandkid', { repos: [] }));
    expect(nested).toMatchObject({
      code: 'VALIDATION_ERROR',
      exitCode: 1,
      message: 'Child tasks cannot have child tasks.',
      hint: 'Create the child task from the top-level parent instead; only one level is supported.'
    });
    expect(nested.details).toEqual({ parentRoot: childRoot, parentId: parent.id });

    const noRepo = await cli('child', 'create', parent.id, 'kid-two');
    expect(noRepo.code).toBe(1);
    await valid('command-result', noRepo.error);
    expect(noRepo.error.error).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'At least one --repo is required for child create.',
      hint: 'Select the parent repos the child task needs, for example --repo web --repo api.',
      details: { parentRepos: ['alpha', 'beta'] }
    });

    const unknown = await caught(createChildTask(root, parent.id, 'kid-two', { repos: ['alpha', 'nope', 'gamma', 'nope'] }));
    expect(unknown).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Selected repos are not in the parent task.',
      hint: 'Use the repo names listed under Active Repositories in the parent task.'
    });
    expect(unknown.details).toEqual({ unknownRepos: ['nope', 'gamma'], parentRepos: ['alpha', 'beta'] });

    for (const [slug, taskRoot] of [['kid', childRoot], ['KID', childRoot], ['parent', parent.root]]) {
      const taken = await caught(createChildTask(root, parent.id, slug!, { repos: ['alpha'] }));
      expect(taken).toMatchObject({ code: 'VALIDATION_ERROR', message: 'A task with this slug already exists.', hint: 'Use a new slug; child create never resumes an existing task.' });
      expect(taken.details).toEqual({ slug: slug!.toLowerCase(), taskRoots: [taskRoot] });
    }

    const unresolved = await cli('child', 'create', 'no-such-task', 'kid-two', '--repo', 'alpha');
    expect(unresolved.code).toBe(3);
    expect(unresolved.error.error).toMatchObject({ code: 'CONFIG_ERROR', message: 'Task not found: no-such-task' });
    expect(await taskNames()).toEqual([parent.name, path.basename(childRoot)].sort());
  }, 60_000);

  it('refuses a parent from another agent root, a hand-copied parent with the same id and an ending parent, creating nothing in either root', async () => {
    const parent = await startParent(['alpha']);
    const otherRoot = path.join(base, 'other-root');
    await initRoot(otherRoot);
    await scanRepos(otherRoot, sources, true);
    const foreign = (await startTask(otherRoot, 'foreign', ['alpha'], { goal: 'Foreign goal' }, { refreshLocal: false })).taskRoot as string;
    const copied = path.join(otherRoot, 'tasks', parent.name);
    await fs.cp(parent.root, copied, { recursive: true });
    expect((await readManifest(copied)).task.id).toBe(parent.id);
    const refusal = (parentRoot: string) => ({
      code: 'VALIDATION_ERROR',
      message: 'The parent must be an active task of this agent root.',
      hint: 'Pass a task under this agent root by its directory name, id or slug; a task that is ending cannot get child tasks.',
      details: { parentRoot, tasksDir: path.join(root, 'tasks') }
    });
    const skipCache = (relative: string) => relative === 'cache';
    const rootBefore = await snapshot(root, skipCache);
    const otherBefore = await snapshot(otherRoot, skipCache);

    for (const parentRoot of [foreign, copied]) {
      const refused = await cli('child', 'create', parentRoot, 'kid', '--repo', 'alpha');
      expect(refused.code).toBe(1);
      expect(refused.output).toBeNull();
      await valid('command-result', refused.error);
      expect(refused.error.error).toEqual(refusal(parentRoot));
    }
    const terminating = `${parent.root}.terminating-1760486400000`;
    await fs.rename(parent.root, terminating);
    try {
      expect(await caught(createChildTask(root, terminating, 'kid', { repos: ['alpha'] }))).toMatchObject({ exitCode: 1, ...refusal(terminating) });
    } finally {
      await fs.rename(terminating, parent.root);
    }
    expect(await snapshot(root, skipCache)).toEqual(rootBefore);
    expect(await snapshot(otherRoot, skipCache)).toEqual(otherBefore);
  }, 60_000);

  it('accepts this root’s parent through a symlinked task directory, tasks directory or agent root', async () => {
    const parent = await startParent(['alpha']);
    const linkedTask = path.join(base, 'parent-link');
    const linkedTasks = path.join(base, 'tasks-link');
    const linkedRoot = path.join(base, 'root-link');
    await fs.symlink(parent.root, linkedTask);
    await fs.symlink(path.join(root, 'tasks'), linkedTasks);
    await fs.symlink(root, linkedRoot);
    const listed = { id: parent.id, slug: 'parent', name: parent.name, root: parent.root };
    const variants = [
      { agentRoot: root, parentInput: linkedTask, slug: 'kid-a', parent: listed },
      { agentRoot: root, parentInput: path.join(linkedTasks, parent.name), slug: 'kid-b', parent: listed },
      { agentRoot: linkedRoot, parentInput: parent.root, slug: 'kid-c', parent: { ...listed, root: path.join(linkedRoot, 'tasks', parent.name) } }
    ];

    const created: Array<Record<string, unknown>> = [];
    for (const variant of variants) {
      const dry = await createChildTask(variant.agentRoot, variant.parentInput, variant.slug, { repos: ['alpha'], dryRun: true });
      await valid('child-create-result', { ok: true, command: 'child create', data: dry });
      expect(dry.parent).toEqual(variant.parent);
      const child = await createChildTask(variant.agentRoot, variant.parentInput, variant.slug, { repos: ['alpha'] });
      await valid('child-create-result', { ok: true, command: 'child create', data: child });
      expect(child).toMatchObject({ mainOperation: 'succeeded', task: { parent_id: parent.id } });
      expect(child.parent).toEqual(variant.parent);
      created.push(child);
    }
    const children = (await endTask(root, parent.root, false)).children as Array<{ name: string }>;
    expect(children.map((child) => child.name)).toEqual(created.map((child) => path.basename(child.taskRoot as string)));
  }, 60_000);

  it('fails without leaving a child while another holder has the parent operation lock, and the parent can still end', async () => {
    const parent = await startParent(['alpha']);
    await globalHooks([script('failed', ['workspace.operation.failed'])]);
    const message = 'Workspace Hook execution or teardown is locked.';
    const release = await acquireHookWorkspaceLock(root, 'operation:parent', parent.root);
    let blocked: Awaited<ReturnType<typeof cli>>;
    try {
      blocked = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha');
      expect((await listHookLocks(root)).map((lock) => lock.taskId)).toEqual(['operation:parent']);
    } finally {
      await release();
    }
    expect(blocked.code).toBe(2);
    await valid('command-result', blocked.error);
    expect(blocked.error.error).toMatchObject({
      code: 'BLOCKING_STATE',
      message,
      hint: 'Wait for the owner. After a crash, inspect the workspace and use hooks unlock with this exact lock ID.'
    });
    const details = blocked.error.error.details;
    expect(details).toMatchObject({
      taskId: 'operation:parent',
      owner: { taskId: 'operation:parent', runId: null, pid: process.pid },
      operationId: expect.any(String),
      failureHooks: { event: 'workspace.operation.failed' }
    });
    expect(details).not.toHaveProperty('taskRoot');
    expect(await taskNames()).toEqual([parent.name]);
    expect(await executed()).toEqual([{ label: 'failed', event: 'workspace.operation.failed', result: 'failed', parentId: parent.id }]);
    const operation = await readHookOperation(root, details.operationId);
    expect(operation).toMatchObject({ kind: 'create', status: 'failed', failure: { code: 'BLOCKING_STATE', message } });
    await valid('hook-operation', operation);
    expect(await runIndex(parent.root)).toEqual([]);
    expect(await listHookLocks(root)).toEqual([]);

    await fs.rm(path.join(config, 'hooks.json'));
    await endTask(root, parent.root, true, { reclaim: 'sync' });
    expect(await taskNames()).toEqual([]);
  }, 60_000);

  it('fails without leaving a child when the parent stops being active before child create records it', async () => {
    const parent = await startParent(['alpha']);
    await globalHooks([script('failed', ['workspace.operation.failed'])]);
    const message = 'The parent task ended before child create recorded the child.';
    const terminating = `${parent.root}.terminating-1760486400000`;
    const restore = onOperationLock('parent', () => fs.rename(parent.root, terminating));
    const ended = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha');
    restore();
    expect(ended.code).toBe(2);
    await valid('command-result', ended.error);
    expect(ended.error.error).toMatchObject({ code: 'BLOCKING_STATE', message, hint: 'The child directory was removed, but workspace.create.before Hooks had already run; create the child from an active parent task.' });
    const details = ended.error.error.details;
    expect(details).toMatchObject({ parentRoot: parent.root, operationId: expect.any(String), failureHooks: { event: 'workspace.operation.failed' } });
    expect(details).not.toHaveProperty('taskRoot');
    expect(await taskNames()).toEqual([path.basename(terminating)]);
    expect(await executed()).toEqual([{ label: 'failed', event: 'workspace.operation.failed', result: 'failed', parentId: parent.id }]);
    expect(await readHookOperation(root, details.operationId)).toMatchObject({ kind: 'create', status: 'failed', failure: { code: 'BLOCKING_STATE', message } });
    expect(await listHookLocks(root)).toEqual([]);

    await fs.rename(terminating, parent.root);
    expect(await endTask(root, parent.root, false)).not.toHaveProperty('children');
  }, 60_000);

  it('reports parent checkouts that are missing, have no commit or use another mirror', async () => {
    const parent = await startParent(['alpha', 'beta', 'gamma']);
    git(['checkout', '-q', '--orphan', 'empty'], checkout(parent.root, 'alpha'));
    const manifest = await readManifest(parent.root);
    manifest.repos.beta!.cache = manifest.repos.gamma!.cache;
    await writeManifest(parent.root, manifest);
    await fs.rm(checkout(parent.root, 'gamma'), { recursive: true, force: true });

    const error = await caught(createChildTask(root, parent.id, 'kid', { repos: ['alpha', 'beta', 'gamma'] }));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: SELECTION_INVALID });
    expect(error.details).toEqual({
      problems: ['alpha', 'beta', 'gamma'].map((repo) => ({ kind: 'repo', repo, path: `repos/${repo}`, reason: CHECKOUT_REASON }))
    });
    expect(await taskNames()).toEqual([parent.name]);
  });

  it('refuses parent repos that are not worktree checkouts and does not check their local files', async () => {
    await sourceRepo('delta');
    await scanRepos(root, sources, true);
    const created = await startTask(root, 'source-parent', ['delta'], {}, { repoBackend: 'dangerously-cursor-source', refreshLocal: false });
    const error = await caught(createChildTask(root, created.taskRoot as string, 'kid', { repos: ['delta'], repoLocalFiles: ['delta=.env.local'] }));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: SELECTION_INVALID });
    expect(error.details).toEqual({
      problems: [{ kind: 'repo', repo: 'delta', reason: 'Only worktree checkouts can be forked; this repo uses dangerously-cursor-source.' }]
    });
  });

  it('blocks on uncommitted parent changes and unfinished Git operations, after every validation problem', async () => {
    const parent = await startParent(['alpha', 'beta', 'gamma']);
    const [alpha, beta, gamma] = ['alpha', 'beta', 'gamma'].map((repo) => checkout(parent.root, repo));
    await fs.appendFile(path.join(alpha!, 'README.md'), 'changed\n');
    await write(path.join(beta!, 'new.txt'), 'untracked\n');
    await write(path.join(beta!, 'kept.ignored'), 'ignored\n');
    git(['bisect', 'start'], gamma);

    const blocked = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha', '--repo', 'beta', '--repo', 'gamma');
    expect(blocked.code).toBe(2);
    await valid('command-result', blocked.error);
    expect(blocked.error.error).toEqual({
      code: 'BLOCKING_STATE',
      message: 'Parent repositories have uncommitted changes or an unfinished Git operation.',
      hint: 'Commit (or finish) the work in the parent checkouts first, so the child starts from an exact commit; nothing was created.',
      details: {
        repos: [
          { repo: 'alpha', path: alpha, reason: 'uncommitted-changes', files: ['README.md'] },
          { repo: 'beta', path: beta, reason: 'uncommitted-changes', files: ['new.txt'] },
          { repo: 'gamma', path: gamma, reason: 'mid-git-state' }
        ]
      }
    });
    const invalid = await caught(createChildTask(root, parent.id, 'kid', { repos: ['alpha', 'beta', 'gamma'], inputs: ['context/missing.md'] }));
    expect(invalid).toMatchObject({ code: 'VALIDATION_ERROR', message: SELECTION_INVALID });
    expect(invalid.details).toEqual({ problems: [{ kind: 'input', path: 'context/missing.md', reason: 'The path does not exist in the parent task.' }] });
    expect(await taskNames()).toEqual([parent.name]);

    git(['checkout', '--', 'README.md'], alpha);
    await fs.rm(path.join(beta!, 'new.txt'));
    git(['bisect', 'reset'], gamma);
    const created = await createChildTask(root, parent.id, 'kid', { repos: ['alpha', 'beta', 'gamma'] });
    expect(created.mainOperation).toBe('succeeded');
    expect(await entries(checkout(created.taskRoot as string, 'beta'))).not.toContain('kept.ignored');
  }, 60_000);

  it('refuses when the slug or the reserved child path appears while child create acquires its operation lock', async () => {
    const parent = await startParent(['alpha']);
    const parentManifest = await readManifest(parent.root);
    const intruder = path.join(root, 'tasks', 'task-kid-00000000');
    const restore = onOperationLock('kid', () => writeManifest(intruder, { ...parentManifest, task: { ...parentManifest.task, id: '00000000', slug: 'kid' } }));
    const raced = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha');
    restore();
    const message = 'Task selection changed before child create acquired its operation lock.';
    expect(raced.code).toBe(2);
    await valid('command-result', raced.error);
    expect(raced.error.error).toMatchObject({ code: 'BLOCKING_STATE', message, hint: 'Use a new slug and retry.' });
    expect(raced.error.error.details).toEqual({ slug: 'kid', operationId: expect.any(String) });
    const operation = await readHookOperation(root, raced.error.error.details.operationId);
    expect(operation).toMatchObject({ kind: 'create', status: 'failed', events: {}, failure: { code: 'BLOCKING_STATE', message } });
    await valid('hook-operation', operation);
    expect(await taskNames()).toEqual([parent.name, 'task-kid-00000000'].sort());
    expect(await entries(path.join(intruder, 'context'))).toEqual(['manifest.yaml']);
    await fs.rm(intruder, { recursive: true });

    const writeFile = fs.writeFile.bind(fs);
    let reserved = '';
    vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      if (!reserved && String(args[0]).includes('/operations/')) {
        reserved = JSON.parse(String(args[1])).taskRoot;
        await fs.mkdir(reserved, { recursive: true });
      }
      return writeFile(...args);
    });
    const occupied = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha');
    vi.restoreAllMocks();
    expect(occupied.code).toBe(2);
    expect(occupied.error.error).toMatchObject({ code: 'BLOCKING_STATE', message, details: { slug: 'kid', operationId: expect.any(String) } });
    expect(reserved).toMatch(/\/task-kid-[0-9a-f]{8}$/);
    expect(await entries(reserved)).toEqual([]);
  }, 60_000);

  it('removes the child directory when creation fails before the task files exist', async () => {
    const parent = await startParent(['alpha']);
    await globalHooks([script('fail-before', ['workspace.create.before']), script('failed', ['workspace.operation.failed'])]);
    const vetoed = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha');
    expect(vetoed.code).toBe(2);
    await valid('command-result', vetoed.error);
    const details = vetoed.error.error.details;
    expect(vetoed.error.error).toMatchObject({ code: 'BLOCKING_STATE', message: 'Synchronous before Hook blocked the workspace operation.' });
    expect(details).toMatchObject({ mainOperation: 'not-completed', operationId: expect.any(String), failureHooks: { event: 'workspace.operation.failed' } });
    expect(details).not.toHaveProperty('taskRoot');
    expect(await executed()).toEqual([
      { label: 'fail-before', event: 'workspace.create.before', result: 'pending', parentId: parent.id },
      { label: 'failed', event: 'workspace.operation.failed', result: 'failed', parentId: parent.id }
    ]);
    const operation = await readHookOperation(root, details.operationId);
    expect(operation).toMatchObject({ kind: 'create', status: 'failed', phase: 'failure', manifest: { task: { slug: 'kid', parent_id: parent.id } } });
    await valid('hook-operation', operation);
    expect(await taskNames()).toEqual([parent.name]);
    await fs.rm(path.join(config, 'hooks.json'));

    const childAgents = /\/tasks\/task-kid-[0-9a-f]{8}\/AGENTS\.md$/;
    const writeFile = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      if (childAgents.test(String(args[0]))) throw new Error('fixture render denied');
      return writeFile(...args);
    });
    const unrendered = await caught(createChildTask(root, parent.id, 'kid', { repos: ['alpha'] }));
    expect(unrendered).toMatchObject({ code: 'UNEXPECTED_ERROR', exitCode: 5, message: 'fixture render denied', details: { operationId: expect.any(String) } });
    expect(unrendered.details).not.toHaveProperty('taskRoot');
    expect(await taskNames()).toEqual([parent.name]);

    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
      if (/\/tasks\/task-kid-[0-9a-f]{8}$/.test(String(args[0]))) throw Object.assign(new Error('fixture remove denied'), { code: 'EPERM' });
      return rm(...args);
    });
    const unremoved = await caught(createChildTask(root, parent.id, 'kid', { repos: ['alpha'] }));
    vi.restoreAllMocks();
    expect(unremoved).toMatchObject({ code: 'UNEXPECTED_ERROR', message: 'fixture render denied' });
    const leftovers = (await taskNames()).filter((name) => name !== parent.name);
    expect(leftovers).toEqual([expect.stringMatching(/^task-kid-[0-9a-f]{8}$/)]);
    expect(await entries(path.join(root, 'tasks', leftovers[0]!))).not.toContain('AGENTS.md');
  }, 60_000);

  it('keeps a child whose doctor fails after creation with a marked note and its log, and lets end and a new child create recover', async () => {
    const parent = await startParent(['alpha']);
    await write(path.join(parent.root, 'context/notes/design.md'), 'design\n');
    await write(path.join(checkout(parent.root, 'alpha'), '.env.local'), 'SECRET=1\n');
    const parentRuns = await snapshot(path.join(parent.root, 'context/runs'));

    const failing = await importWithDoctor(async () => ({ ok: false, operational: false, summary: { pass: 0, drift: 0, repairable: 0, error: 1 }, checks: [] }));
    const failed = await cliWith(
      failing.index.runCli,
      'child', 'create', parent.id, 'kid', '--repo', 'alpha', '--input', 'context/notes/design.md', '--repo-local-file', 'alpha=.env.local'
    );
    expect(failed.code).toBe(1);
    await valid('command-result', failed.error);
    const message = 'Task doctor failed after child create.';
    expect(failed.error.error).toMatchObject({ code: 'VALIDATION_ERROR', message, hint: 'Run chora doctor for details before using this workspace.' });
    const details = failed.error.error.details;
    expect(details).toMatchObject({
      taskRoot: expect.stringMatching(/\/task-kid-[0-9a-f]{8}$/),
      doctor: { operational: false },
      operationId: expect.any(String),
      failureHooks: { event: 'workspace.operation.failed' }
    });
    const childRoot = details.taskRoot as string;
    const [, failedAt, code, noted] = (await fs.readFile(path.join(childRoot, 'context/current-task.md'), 'utf8')).match(CHILD_NOTE)!;
    expect({ code, noted }).toEqual({ code: 'VALIDATION_ERROR', noted: message });
    expect(new Date(failedAt!).toISOString()).toBe(failedAt);
    expect(await fs.readFile(path.join(childRoot, 'context/inherited/notes/design.md'), 'utf8')).toBe('design\n');
    expect(await fs.readFile(path.join(checkout(childRoot, 'alpha'), '.env.local'), 'utf8')).toBe('SECRET=1\n');
    expect(JSON.parse(await fs.readFile(path.join(childRoot, 'context/inherited/files.json'), 'utf8'))).toMatchObject({ version: 1 });
    const logged = await runIndex(childRoot);
    expect(logged).toEqual([
      { loggedAt: expect.any(String), command: 'child create', ok: false, error: { code: 'VALIDATION_ERROR', message }, dir: expect.stringMatching(/^chora-child-create-\d+$/) }
    ]);
    await valid('run-index-entry', logged[0]);
    expect(await snapshot(path.join(parent.root, 'context/runs'))).toEqual(parentRuns);

    const crashing = await importWithDoctor(async () => {
      throw new Error('doctor crashed');
    });
    const crashed = await caught(crashing.child.createChildTask(root, parent.id, 'kid-two', { repos: ['alpha'] }));
    expect(crashed).toMatchObject({
      code: 'UNEXPECTED_ERROR',
      exitCode: 5,
      message: 'doctor crashed',
      details: { taskRoot: expect.stringMatching(/\/task-kid-two-[0-9a-f]{8}$/), operationId: expect.any(String) }
    });
    expect((await fs.readFile(path.join(crashed.details.taskRoot, 'context/current-task.md'), 'utf8')).match(CHILD_NOTE)?.slice(2)).toEqual([
      'UNEXPECTED_ERROR',
      'doctor crashed'
    ]);
    vi.doUnmock('./doctor.js');

    const resumed = await cli('start', 'kid', '--repo', 'alpha', '--no-refresh-local');
    expect(resumed.code).toBe(1);
    expect(resumed.error.error).toMatchObject({ message: 'The slug belongs to a child task, which start cannot resume.', details: { childRoot, parentId: parent.id } });
    expect(await caught(createChildTask(root, parent.id, 'kid', { repos: ['alpha'] }))).toMatchObject({ message: 'A task with this slug already exists.' });
    expect(await endTask(root, childRoot, false)).toMatchObject({ hasBlock: false, requiresArchiveUntracked: true, requiresArchiveUnpushed: false });
    await endTask(root, childRoot, true, { archiveUntracked: true, reclaim: 'sync' });
    const recreated = await createChildTask(root, parent.id, 'kid', { repos: ['alpha'] });
    expect(recreated.mainOperation).toBe('succeeded');
    expect(await fs.readFile(path.join(recreated.taskRoot as string, 'context/current-task.md'), 'utf8')).not.toContain('chora:start-failure');
  }, 120_000);

  it('keeps the child and names the source when a selected path turns into a link or special file while it is copied', async () => {
    const parent = await startParent(['alpha']);
    const design = path.join(parent.root, 'context/notes/design.md');
    const nested = path.join(parent.root, 'context/evidence/run1/out.txt');
    await write(design, 'design\n');
    await write(nested, 'output\n');
    await globalHooks([
      script('swap', ['workspace.create.before'], { script: 'mutate.mjs', args: ['symlink', design, '/etc/hostname'] }),
      script('failed', ['workspace.operation.failed'])
    ]);
    const swapped = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha', '--input', 'context/notes/design.md');
    expect(swapped.code).toBe(1);
    await valid('command-result', swapped.error);
    expect(swapped.error.error).toMatchObject({ code: 'VALIDATION_ERROR', message: COPY_CHANGED, hint: 'Restore it and retry.' });
    const details = swapped.error.error.details;
    expect(details).toMatchObject({
      source: design,
      taskRoot: expect.stringMatching(/\/task-kid-[0-9a-f]{8}$/),
      operationId: expect.any(String),
      failureHooks: { event: 'workspace.operation.failed' }
    });
    expect(await fs.readFile(path.join(details.taskRoot, 'context/current-task.md'), 'utf8')).toMatch(CHILD_NOTE);
    expect(await entries(path.join(details.taskRoot, 'context'))).not.toContain('inherited');
    expect(outcomes(await runIndex(details.taskRoot))).toEqual([{ command: 'child create', ok: false, error: { code: 'VALIDATION_ERROR', message: COPY_CHANGED } }]);
    expect(await executed()).toEqual([{ label: 'failed', event: 'workspace.operation.failed', result: 'failed', parentId: parent.id }]);

    await globalHooks([script('swap', ['workspace.create.before'], { script: 'mutate.mjs', args: ['fifo', nested] })]);
    const fifo = await caught(createChildTask(root, parent.id, 'kid-two', { repos: ['alpha'], inputs: ['context/evidence'] }));
    expect(fifo).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: COPY_CHANGED,
      details: { source: nested, taskRoot: expect.stringMatching(/\/task-kid-two-[0-9a-f]{8}$/) }
    });
    expect(await snapshot(path.join(fifo.details.taskRoot, 'context/inherited'))).toEqual({ evidence: 'dir', 'evidence/run1': 'dir' });
  }, 60_000);

  it('keeps the child and names the source when a local repo file turns into a link or a FIFO after planning, without following or waiting on it', async () => {
    const parent = await startParent(['alpha']);
    const env = path.join(checkout(parent.root, 'alpha'), '.env.local');
    const sentinel = path.join(base, 'outside-secret.txt');
    await write(env, 'PARENT=1\n');
    await write(sentinel, 'SENTINEL outside the parent\n');
    await globalHooks([
      script('swap', ['workspace.create.before'], { script: 'mutate.mjs', args: ['symlink', env, sentinel] }),
      script('failed', ['workspace.operation.failed'])
    ]);
    const linked = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha', '--repo-local-file', 'alpha=.env.local');
    expect(linked.code).toBe(1);
    await valid('command-result', linked.error);
    expect(linked.error.error).toMatchObject({ code: 'VALIDATION_ERROR', message: COPY_CHANGED, hint: 'Restore it and retry.' });
    const details = linked.error.error.details;
    expect(details).toMatchObject({
      source: env,
      taskRoot: expect.stringMatching(/\/task-kid-[0-9a-f]{8}$/),
      operationId: expect.any(String),
      failureHooks: { event: 'workspace.operation.failed' }
    });
    const childRoot = details.taskRoot as string;
    expect(await fs.readFile(path.join(childRoot, 'context/current-task.md'), 'utf8')).toMatch(CHILD_NOTE);
    expect(await entries(checkout(childRoot, 'alpha'))).not.toContain('.env.local');
    expect(Object.entries(await snapshot(childRoot)).filter(([, value]) => value.includes('SENTINEL'))).toEqual([]);
    expect(outcomes(await runIndex(childRoot))).toEqual([{ command: 'child create', ok: false, error: { code: 'VALIDATION_ERROR', message: COPY_CHANGED } }]);
    expect(await executed()).toEqual([{ label: 'failed', event: 'workspace.operation.failed', result: 'failed', parentId: parent.id }]);

    await fs.rm(env);
    await write(env, 'PARENT=1\n');
    await globalHooks([script('swap', ['workspace.create.before'], { script: 'mutate.mjs', args: ['fifo', env] })]);
    const fifo = await settlesWithoutWaitingOn(env, caught(createChildTask(root, parent.id, 'kid-two', { repos: ['alpha'], repoLocalFiles: ['alpha=.env.local'] })));
    expect(fifo).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: COPY_CHANGED,
      details: { source: env, taskRoot: expect.stringMatching(/\/task-kid-two-[0-9a-f]{8}$/) }
    });
    expect(await entries(checkout(fifo.details.taskRoot, 'alpha'))).not.toContain('.env.local');
    expect(await fs.readFile(path.join(fifo.details.taskRoot, 'context/current-task.md'), 'utf8')).toMatch(CHILD_NOTE);
  }, 60_000);

  it('asks for caller prompts before anything exists, then runs the confirmed child create in the printed order', async () => {
    const parent = await startParent(['alpha']);
    const alpha = checkout(parent.root, 'alpha');
    await write(path.join(alpha, 'record.mjs'), recorderScript);
    await write(path.join(alpha, '.chora/hooks.json'), JSON.stringify({ schema_version: 1, hooks: [script('repo-after', ['workspace.create.after'])] }));
    const baseSha = commitAll(alpha, 'repo hooks');
    await globalHooks([
      prompt('ask', ['workspace.create.before']),
      script('check', ['workspace.create.before']),
      script('after', ['workspace.create.after']),
      prompt('tell', ['workspace.create.after']),
      script('failed', ['workspace.operation.failed'])
    ]);
    const hookStore = await snapshot(path.join(root, 'hook-runs'));
    const args = ['child', 'create', parent.id, 'kid', '--repo', 'alpha'];

    const gated = await cli(...args);
    expect(gated.code).toBe(6);
    expect(gated.output).toBeNull();
    await valid('command-result', gated.error);
    const details = gated.error.error.details;
    expect(gated.error).toMatchObject({
      ok: false,
      command: 'child create',
      error: {
        code: 'HOOK_CONFIRMATION_REQUIRED',
        message: 'Caller prompt Hooks must be performed and confirmed before this operation starts.',
        hint: `Nothing has run. Perform details.prompts in order, then rerun the same command with --confirm ${details.token}.`
      }
    });
    expect(details.token).toMatch(/^[a-f0-9]{32}$/);
    expect(details.context).toMatchObject({ event: 'workspace.create.before', phase: 'before', operation: 'create', task: { slug: 'kid' }, workspace: { repos: ['alpha'] } });
    expect(details.prompts).toEqual([
      { hookId: 'ask', scope: 'global', repo: null, configPath: path.join(config, 'hooks.json'), digest: expect.stringMatching(/^[a-f0-9]{64}$/), prompt: PROMPT }
    ]);
    expect(details.order).toEqual([
      { stage: 'confirm', event: 'workspace.create.before', when: 'always', hooks: [step('ask', 'prompt')] },
      { stage: 'run', event: 'workspace.create.before', when: 'always', hooks: [step('check')] },
      main,
      { stage: 'run', event: 'workspace.create.after', when: 'always', hooks: [step('after')], ...later },
      { stage: 'follow-up', event: 'workspace.create.after', when: 'always', hooks: [step('tell', 'prompt')], ...later },
      { stage: 'run', event: 'workspace.operation.failed', when: 'on-failure', hooks: [step('failed')], ...later }
    ]);
    const nothingRan = async () => {
      expect(await taskNames()).toEqual([parent.name]);
      expect(await snapshot(path.join(root, 'hook-runs'))).toEqual(hookStore);
      expect(await executed()).toEqual([]);
    };
    await nothingRan();
    const dry = await cli(...args, '--dry-run');
    await valid('child-create-result', dry.output);
    expect(dry.output.data.hookOrder).toEqual(details.order);
    expect(dry.output.data.hooks.map((entry: { hook: { id: string }; stage: string }) => [entry.hook.id, entry.stage])).toEqual([['ask', 'confirm'], ['check', 'run']]);
    const stale = await cli(...args, '--confirm', 'f'.repeat(32));
    expect(stale.code).toBe(6);
    expect(stale.error.error.details).toEqual({ ...details, staleConfirmation: 'f'.repeat(32) });
    await nothingRan();

    const created = await cli(...args, '--confirm', details.token);
    expect(created.code).toBe(0);
    await valid('child-create-result', created.output);
    const data = created.output.data;
    expect(statuses(data.hooks)).toEqual([
      ['workspace.create.before', [['ask', 'handed-off'], ['check', 'succeeded']]],
      ['workspace.create.after', [['after', 'succeeded'], ['repo-after', 'succeeded'], ['tell', 'handed-off']]]
    ]);
    for (const summary of data.hooks) await valid('hook-summary', summary);
    expect(await executed()).toEqual([
      { label: 'check', event: 'workspace.create.before', result: 'pending', parentId: parent.id },
      { label: 'after', event: 'workspace.create.after', result: 'succeeded', parentId: parent.id },
      { label: 'repo-after', event: 'workspace.create.after', result: 'succeeded', parentId: parent.id }
    ]);
    const tell = data.hooks[1].runs.find((run: { hookId: string }) => run.hookId === 'tell');
    expect(data.callerFollowUps).toEqual([
      { runId: tell.id, event: 'workspace.create.after', hookId: 'tell', scope: 'global', repo: null, request: expect.objectContaining({ prompt: PROMPT }) }
    ]);
    expect(data.callerFollowUps[0].request.context).toMatchObject({
      event: 'workspace.create.after',
      phase: 'after',
      operation: 'create',
      task: data.task,
      workspace: { taskRoot: data.taskRoot },
      result: { status: 'succeeded' }
    });
    await valid('agent-hook-request', data.callerFollowUps[0].request);
    const ask = await readRun(root, data.hooks[0].runs[0].id);
    expect(ask).toMatchObject({ status: 'handed-off', request: { taskId: data.task.id, prompt: PROMPT, context: { task: { parent_id: parent.id } } } });
    await valid('hook-run', ask);
    const operation = await readHookOperation(root, ask.operationId!);
    expect(operation).toMatchObject({ kind: 'create', status: 'succeeded', failure: null, manifest: { task: { parent_id: parent.id } } });
    await valid('hook-operation', operation);
    expect(headOf(checkout(data.taskRoot, 'alpha'))).toBe(baseSha);
  }, 120_000);

  it('rejects a caller prompt changed while child create acquires its lock without running any Hook, then accepts the new token', async () => {
    const parent = await startParent(['alpha']);
    await globalHooks([prompt('ask', ['workspace.create.before']), script('failed', ['workspace.operation.failed'])]);
    const args = ['child', 'create', parent.id, 'kid', '--repo', 'alpha'];
    const token = (await cli(...args)).error.error.details.token as string;
    const restore = onOperationLock('kid', () => fs.writeFile(path.join(config, 'prompt.md'), 'Changed while the lock was acquired.'));
    const raced = await cli(...args, '--confirm', token);
    restore();
    expect(raced.code).toBe(6);
    await valid('command-result', raced.error);
    const details = raced.error.error.details;
    expect(details).toMatchObject({
      event: 'workspace.create.before',
      staleConfirmation: token,
      operationId: expect.any(String),
      prompts: [{ hookId: 'ask', prompt: 'Changed while the lock was acquired.' }]
    });
    expect(details).not.toHaveProperty('order');
    expect(details).not.toHaveProperty('failureHooks');
    const failed = await readHookOperation(root, details.operationId);
    expect(failed).toMatchObject({ kind: 'create', status: 'failed', phase: 'before', events: {}, result: null, failure: { code: 'HOOK_CONFIRMATION_REQUIRED', exitCode: 6 } });
    await valid('hook-operation', failed);
    expect(await taskNames()).toEqual([parent.name]);
    expect(await executed()).toEqual([]);
    const created = await cli(...args, '--confirm', details.token);
    expect(created.code).toBe(0);
    expect(created.output.data.task.parent_id).toBe(parent.id);
  }, 60_000);

  it('reports exit 6 in the shape of hook-confirmation-error.schema.json', async () => {
    const parent = await startParent(['alpha']);
    await globalHooks([prompt('ask', ['workspace.create.before'])]);
    const gated = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha');
    expect(gated.code).toBe(6);
    await valid('hook-confirmation-error', gated.error);
  });

  it('names the parent in the confirmation context, so a confirmation never carries over from start or another parent', async () => {
    const parent = await startParent(['alpha']);
    const other = await startParent(['alpha'], 'other');
    await globalHooks([prompt('ask', ['workspace.create.before'])]);
    const fromStart = await cli('start', 'kid', '--repo', 'alpha', '--no-refresh-local');
    const fromParent = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha');
    const fromOther = await cli('child', 'create', other.id, 'kid', '--repo', 'alpha');
    expect([fromStart.code, fromParent.code, fromOther.code]).toEqual([6, 6, 6]);
    expect(fromStart.error.error.details.context.task).toEqual({ slug: 'kid' });
    expect(fromParent.error.error.details.context.task).toEqual({ slug: 'kid', parent_id: parent.id });
    expect(fromOther.error.error.details.context.task).toEqual({ slug: 'kid', parent_id: other.id });
    const tokens = [fromStart, fromParent, fromOther].map((gated) => gated.error.error.details.token as string);
    expect(new Set(tokens).size).toBe(3);

    const carried = await cli('child', 'create', parent.id, 'kid', '--repo', 'alpha', '--confirm', tokens[0]!);
    expect(carried.code).toBe(6);
    expect(carried.error.error.details).toMatchObject({ token: tokens[1], staleConfirmation: tokens[0] });
    expect(await taskNames()).toEqual([other.name, parent.name].sort());
  });
});

describe('child return', () => {
  async function parentWithChild() {
    const parent = await startParent(['alpha']);
    const created = await createChildTask(root, parent.id, 'kid', { repos: ['alpha'] });
    const childRoot = created.taskRoot as string;
    return { parent, childRoot, childName: path.basename(childRoot), childId: (created.task as Manifest['task']).id };
  }

  it('reports every invalid hand-back path in one VALIDATION_ERROR and copies nothing', async () => {
    const { parent, childRoot, childName } = await parentWithChild();
    const context = path.join(childRoot, 'context');
    await write(path.join(context, 'result.md'), 'result\n');
    await write(path.join(context, 'artifacts/report.txt'), 'report\n');
    await fs.symlink('result.md', path.join(context, 'link.md'));
    await write(path.join(context, 'tree/ok.md'), 'ok\n');
    await fs.symlink('ok.md', path.join(context, 'tree/inner-link'));
    mkfifo(path.join(context, 'pipe'));
    const parentBefore = await snapshot(parent.root);
    const form = 'Use a path relative to the child task context/ directory without ".", ".." or empty segments.';
    const never = 'Task identity, run records and Git metadata are never handed back.';
    const missing = 'The path does not exist in the child task context/.';
    const problem = (value: string, reason: string) => ({ kind: 'path', path: value, reason });

    const error = await caught(
      returnChildResults(root, childRoot, [
        '', '/tmp/x', '../x', 'a//b', 'C:/x',
        'manifest.yaml', 'runs', 'runs/index.jsonl', 'notes/.git',
        'result.md', 'result.md', 'RESULT.md', 'artifacts', 'artifacts/report.txt',
        'missing.md', 'current-task.md/x', 'link.md', 'tree', 'pipe'
      ])
    );
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1, message: 'The hand-back selection is not valid.', hint: 'Fix every entry in details.problems; nothing was copied.' });
    expect(error.details).toEqual({
      problems: [
        ...['', '/tmp/x', '../x', 'a//b', 'C:/x'].map((value) => problem(value, form)),
        ...['manifest.yaml', 'runs', 'runs/index.jsonl', 'notes/.git'].map((value) => problem(value, never)),
        problem('RESULT.md', 'The path overlaps result.md.'),
        problem('artifacts/report.txt', 'The path overlaps artifacts.'),
        problem('missing.md', missing),
        problem('current-task.md/x', 'current-task.md is not a directory.'),
        problem('link.md', 'link.md is a symbolic link.'),
        problem('tree', 'tree/inner-link is a symbolic link.'),
        problem('pipe', 'pipe is not a regular file or directory.')
      ]
    });
    const viaCli = await cli('child', 'return', childName, '--path', 'runs', '--path', 'missing.md');
    expect(viaCli.code).toBe(1);
    await valid('command-result', viaCli.error);
    expect(viaCli.error.error.details).toEqual({ problems: [problem('runs', never), problem('missing.md', missing)] });
    expect(await snapshot(parent.root)).toEqual(parentBefore);
    expect(await runIndex(childRoot)).toEqual([]);
  });

  it('plans with --dry-run, copies into the parent context/child-results/<child>/ and replaces earlier copies only with --replace', async () => {
    const { parent, childRoot, childName, childId } = await parentWithChild();
    const context = path.join(childRoot, 'context');
    await write(path.join(context, 'result.md'), 'result v1\n');
    await write(path.join(context, 'artifacts/report.txt'), 'report v1\n');
    await fs.mkdir(path.join(context, 'artifacts/empty'));
    const destination = `context/child-results/${childName}`;
    const results = path.join(parent.root, destination);
    const plan = {
      dryRun: true,
      child: { id: childId, slug: 'kid', name: childName, root: childRoot },
      parent: { id: parent.id, slug: 'parent', name: parent.name, root: parent.root },
      destination,
      files: [
        { path: 'result.md', destination: `${destination}/result.md`, replaced: false },
        { path: 'artifacts', destination: `${destination}/artifacts`, replaced: false }
      ]
    };

    const dry = await cli('child', 'return', childName, '--path', 'result.md', '--path', 'artifacts/', '--path', 'result.md', '--dry-run');
    expect(dry.code).toBe(0);
    await valid('child-return-result', dry.output);
    expect(dry.output).toEqual({ ok: true, command: 'child return', data: plan });
    expect(await entries(path.join(parent.root, 'context/child-results'))).toEqual([]);
    expect(await runIndex(parent.root)).toEqual([]);

    const copied = await cli('child', 'return', childName, '--path', 'result.md', '--path', 'artifacts/');
    expect(copied.code).toBe(0);
    await valid('child-return-result', copied.output);
    expect(copied.output.data).toEqual({ ...plan, dryRun: false });
    expect(await snapshot(results)).toEqual({
      artifacts: 'dir',
      'artifacts/empty': 'dir',
      'artifacts/report.txt': 'file:report v1\n',
      'result.md': 'file:result v1\n'
    });
    const logged = await runIndex(parent.root);
    expect(logged).toEqual([
      { loggedAt: expect.any(String), command: 'child return', ok: true, error: null, dir: expect.stringMatching(/^chora-child-return-\d+$/) }
    ]);
    await valid('run-index-entry', logged[0]);
    await valid('child-return-result', JSON.parse(await fs.readFile(path.join(parent.root, 'context/runs', logged[0]!.dir as string, 'command-result.json'), 'utf8')));
    expect(await runIndex(childRoot)).toEqual([]);

    const taken = (value: string) => ({ kind: 'path', path: value, reason: `${destination}/${value} already exists in the parent; pass --replace to replace it.` });
    const again = await cli('child', 'return', childName, '--path', 'result.md', '--path', 'artifacts');
    expect(again.code).toBe(1);
    await valid('command-result', again.error);
    expect(again.error.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'The hand-back selection is not valid.' });
    expect(again.error.error.details).toEqual({ problems: [taken('result.md'), taken('artifacts')] });
    expect(await runIndex(parent.root)).toHaveLength(1);

    await write(path.join(context, 'result.md'), 'result v2\n');
    await fs.rm(path.join(context, 'artifacts/report.txt'));
    await write(path.join(context, 'artifacts/new.txt'), 'new\n');
    await write(path.join(context, 'notes/summary.md'), 'summary\n');
    const replaced = await returnChildResults(root, childName, ['result.md', 'artifacts', 'notes/summary.md'], { replace: true });
    await valid('child-return-result', { ok: true, command: 'child return', data: replaced });
    expect(replaced.files).toEqual([
      { path: 'result.md', destination: `${destination}/result.md`, replaced: true },
      { path: 'artifacts', destination: `${destination}/artifacts`, replaced: true },
      { path: 'notes/summary.md', destination: `${destination}/notes/summary.md`, replaced: false }
    ]);
    expect(await snapshot(results)).toEqual({
      artifacts: 'dir',
      'artifacts/empty': 'dir',
      'artifacts/new.txt': 'file:new\n',
      notes: 'dir',
      'notes/summary.md': 'file:summary\n',
      'result.md': 'file:result v2\n'
    });

    await fs.symlink(path.join(parent.root, 'context/notes'), path.join(results, 'linked'));
    await write(path.join(context, 'linked/file.md'), 'linked\n');
    const linked = await caught(returnChildResults(root, childRoot, ['linked/file.md'], { replace: true }));
    expect(linked.details).toEqual({
      problems: [{ kind: 'path', path: 'linked/file.md', reason: `The parent destination cannot be used: ${destination}/linked is a symbolic link.` }]
    });
    expect(await entries(path.join(parent.root, 'context/notes'))).not.toContain('file.md');
  }, 60_000);

  it('hands back a child passed through a symbolic link under its task directory name, never under the link name', async () => {
    const { parent, childRoot, childName, childId } = await parentWithChild();
    const context = path.join(childRoot, 'context');
    await write(path.join(context, 'result.md'), 'result v1\n');
    await write(path.join(context, 'artifacts/report.txt'), 'report\n');
    const linkedChild = path.join(base, 'kid-link');
    const linkedTasks = path.join(base, 'tasks-link');
    const linkedRoot = path.join(base, 'root-link');
    await fs.symlink(childRoot, linkedChild);
    await fs.symlink(path.join(root, 'tasks'), linkedTasks);
    await fs.symlink(root, linkedRoot);
    const results = path.join(parent.root, 'context/child-results');
    const outsideResults = (relative: string) => relative.startsWith('context/child-results') || relative.startsWith('context/runs');
    const parentBefore = await snapshot(parent.root, outsideResults);
    const destination = `context/child-results/${childName}`;
    const plan = {
      dryRun: true,
      child: { id: childId, slug: 'kid', name: childName, root: childRoot },
      parent: { id: parent.id, slug: 'parent', name: parent.name, root: parent.root },
      destination,
      files: [
        { path: 'result.md', destination: `${destination}/result.md`, replaced: false },
        { path: 'artifacts', destination: `${destination}/artifacts`, replaced: false }
      ]
    };

    const dry = await cli('child', 'return', linkedChild, '--path', 'result.md', '--path', 'artifacts', '--dry-run');
    expect(dry.code).toBe(0);
    await valid('child-return-result', dry.output);
    expect(dry.output.data).toEqual(plan);
    expect(await entries(results)).toEqual([]);

    const copied = await cli('child', 'return', linkedChild, '--path', 'result.md', '--path', 'artifacts');
    expect(copied.code).toBe(0);
    await valid('child-return-result', copied.output);
    expect(copied.output.data).toEqual({ ...plan, dryRun: false });
    expect(await entries(results)).toEqual([childName]);
    expect(await snapshot(path.join(results, childName))).toEqual({ artifacts: 'dir', 'artifacts/report.txt': 'file:report\n', 'result.md': 'file:result v1\n' });

    await write(path.join(context, 'result.md'), 'result v2\n');
    const childThroughTasks = path.join(linkedTasks, childName);
    const again = await cli('child', 'return', childThroughTasks, '--path', 'result.md');
    expect(again.code).toBe(1);
    await valid('command-result', again.error);
    expect(again.error.error.details).toEqual({
      problems: [{ kind: 'path', path: 'result.md', reason: `${destination}/result.md already exists in the parent; pass --replace to replace it.` }]
    });
    const replacedPlan = {
      dryRun: true,
      child: plan.child,
      parent: plan.parent,
      destination,
      files: [{ path: 'result.md', destination: `${destination}/result.md`, replaced: true }]
    };
    const replacedDry = await cli('child', 'return', childThroughTasks, '--path', 'result.md', '--replace', '--dry-run');
    expect(replacedDry.code).toBe(0);
    await valid('child-return-result', replacedDry.output);
    expect(replacedDry.output.data).toEqual(replacedPlan);
    const replaced = await cli('child', 'return', childThroughTasks, '--path', 'result.md', '--replace');
    expect(replaced.code).toBe(0);
    await valid('child-return-result', replaced.output);
    expect(replaced.output.data).toEqual({ ...replacedPlan, dryRun: false });
    expect(await entries(results)).toEqual([childName]);
    expect(await fs.readFile(path.join(results, childName, 'result.md'), 'utf8')).toBe('result v2\n');

    await write(path.join(context, 'result.md'), 'result v3\n');
    const linkedRootPlan = {
      ...replacedPlan,
      child: { ...plan.child, root: path.join(linkedRoot, 'tasks', childName) },
      parent: { ...plan.parent, root: path.join(linkedRoot, 'tasks', parent.name) }
    };
    const fromLinkedRootDry = await returnChildResults(linkedRoot, childRoot, ['result.md'], { replace: true, dryRun: true });
    await valid('child-return-result', { ok: true, command: 'child return', data: fromLinkedRootDry });
    expect(fromLinkedRootDry).toEqual(linkedRootPlan);
    const fromLinkedRoot = await returnChildResults(linkedRoot, childRoot, ['result.md'], { replace: true });
    await valid('child-return-result', { ok: true, command: 'child return', data: fromLinkedRoot });
    expect(fromLinkedRoot).toEqual({ ...linkedRootPlan, dryRun: false });
    expect(await entries(results)).toEqual([childName]);
    expect(await fs.readFile(path.join(results, childName, 'result.md'), 'utf8')).toBe('result v3\n');
    expect(await snapshot(parent.root, outsideResults)).toEqual(parentBefore);
    expect((await runIndex(parent.root)).map((entry) => [entry.command, entry.ok])).toEqual([['child return', true], ['child return', true]]);
    expect(await runIndex(childRoot)).toEqual([]);
  });

  it('refuses a child from another agent root, a hand-copied child with the same id and an ending child, leaving existing parent results intact', async () => {
    const { parent, childRoot, childName, childId } = await parentWithChild();
    await write(path.join(childRoot, 'context/result.md'), 'result v1\n');
    await returnChildResults(root, childName, ['result.md']);
    await write(path.join(childRoot, 'context/result.md'), 'result v2\n');

    const otherRoot = path.join(base, 'other-root');
    await initRoot(otherRoot);
    await scanRepos(otherRoot, sources, true);
    const otherParent = (await startTask(otherRoot, 'other-parent', ['alpha'], { goal: 'Other goal' }, { refreshLocal: false })).taskRoot as string;
    const foreignChild = (await createChildTask(otherRoot, otherParent, 'foreign-kid', { repos: ['alpha'] })).taskRoot as string;
    await write(path.join(foreignChild, 'context/result.md'), 'foreign\n');
    const copied = path.join(otherRoot, 'tasks', childName);
    await fs.cp(childRoot, copied, { recursive: true });
    expect((await readManifest(copied)).task.id).toBe(childId);

    const refusal = (target: string) => ({
      code: 'VALIDATION_ERROR',
      message: 'The child must be an active task of this agent root.',
      hint: 'Pass a child task under this agent root by its directory name, id or slug; a task that is ending cannot hand back results.',
      details: { childRoot: target, tasksDir: path.join(root, 'tasks') }
    });
    const parentBefore = await snapshot(parent.root);
    const otherBefore = await snapshot(otherRoot, (relative) => relative === 'cache');

    for (const target of [foreignChild, copied]) {
      for (const extra of [['--dry-run'], [], ['--replace']]) {
        const refused = await cli('child', 'return', target, '--path', 'result.md', ...extra);
        expect(refused.code).toBe(1);
        expect(refused.output).toBeNull();
        await valid('command-result', refused.error);
        expect(refused.error.error).toEqual(refusal(target));
      }
    }
    const terminating = `${childRoot}.terminating-1760486400000`;
    await fs.rename(childRoot, terminating);
    try {
      for (const extra of [['--dry-run'], [], ['--replace']]) {
        const refused = await cli('child', 'return', terminating, '--path', 'result.md', ...extra);
        expect(refused.code).toBe(1);
        expect(refused.output).toBeNull();
        await valid('command-result', refused.error);
        expect(refused.error.error).toEqual(refusal(terminating));
      }
    } finally {
      await fs.rename(terminating, childRoot);
    }
    expect(await fs.readFile(path.join(parent.root, 'context/child-results', childName, 'result.md'), 'utf8')).toBe('result v1\n');
    expect(await snapshot(parent.root)).toEqual(parentBefore);
    expect(await snapshot(otherRoot, (relative) => relative === 'cache')).toEqual(otherBefore);
    expect(await runIndex(parent.root)).toEqual([]);
    expect(await runIndex(childRoot)).toEqual([]);
    expect(await listHookLocks(root)).toEqual([]);
  }, 60_000);

  it('coordinates child return --replace with the child operation lock so concurrent end cannot erase existing parent results', async () => {
    const { parent, childRoot, childName, childId } = await parentWithChild();
    const context = path.join(childRoot, 'context');
    const destination = `context/child-results/${childName}`;
    const resultDest = path.join(parent.root, destination, 'result.md');
    await write(path.join(context, 'result.md'), 'result v1\n');
    await returnChildResults(root, childName, ['result.md']);
    await write(path.join(context, 'result.md'), 'result v2\n');
    const parentBefore = await snapshot(parent.root);
    const lockMessage = 'Workspace Hook execution or teardown is locked.';

    const release = await acquireHookWorkspaceLock(root, 'operation:kid', childRoot);
    let blocked: Awaited<ReturnType<typeof cli>>;
    try {
      const dry = await cli('child', 'return', childName, '--path', 'result.md', '--replace', '--dry-run');
      expect(dry.code).toBe(0);
      await valid('child-return-result', dry.output);
      expect(dry.output.data).toEqual({
        dryRun: true,
        child: { id: childId, slug: 'kid', name: childName, root: childRoot },
        parent: { id: parent.id, slug: 'parent', name: parent.name, root: parent.root },
        destination,
        files: [{ path: 'result.md', destination: `${destination}/result.md`, replaced: true }]
      });
      blocked = await cli('child', 'return', childName, '--path', 'result.md', '--replace');
      expect((await listHookLocks(root)).map((lock) => lock.taskId)).toEqual(['operation:kid']);
    } finally {
      await release();
    }
    expect(blocked.code).toBe(2);
    await valid('command-result', blocked.error);
    expect(blocked.error.error).toMatchObject({
      code: 'BLOCKING_STATE',
      message: lockMessage,
      hint: 'Wait for the owner. After a crash, inspect the workspace and use hooks unlock with this exact lock ID.'
    });
    expect(blocked.error.error.details).toMatchObject({
      taskId: 'operation:kid',
      owner: { taskId: 'operation:kid', runId: null, pid: process.pid }
    });
    expect(await fs.readFile(resultDest, 'utf8')).toBe('result v1\n');
    expect(await snapshot(parent.root)).toEqual(parentBefore);
    expect(await runIndex(parent.root)).toEqual([]);
    expect(await runIndex(childRoot)).toEqual([]);
    expect(await listHookLocks(root)).toEqual([]);

    const terminating = `${childRoot}.terminating-1760486400000`;
    const restoreLockHook = onOperationLock('kid', () => fs.rename(childRoot, terminating));
    let endedMidAcquire: Awaited<ReturnType<typeof cli>>;
    try {
      endedMidAcquire = await cli('child', 'return', childName, '--path', 'result.md', '--replace');
      expect(await listHookLocks(root)).toEqual([]);
    } finally {
      restoreLockHook();
      await fs.rename(terminating, childRoot);
    }
    expect(endedMidAcquire.code).toBe(1);
    await valid('command-result', endedMidAcquire.error);
    expect(endedMidAcquire.error.error).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'The child must be an active task of this agent root.',
      hint: 'Pass a child task under this agent root by its directory name, id or slug; a task that is ending cannot hand back results.',
      details: { childRoot, tasksDir: path.join(root, 'tasks') }
    });
    expect(await fs.readFile(resultDest, 'utf8')).toBe('result v1\n');
    expect(await snapshot(parent.root)).toEqual(parentBefore);
    expect(await runIndex(parent.root)).toEqual([]);
    expect(await runIndex(childRoot)).toEqual([]);

    const copyFile = fs.copyFile.bind(fs);
    let destinationRemovedBeforeCopy = false;
    let concurrentEnd: Awaited<ReturnType<typeof cli>> | undefined;
    const copySpy = vi.spyOn(fs, 'copyFile').mockImplementation(async (...args) => {
      if (!concurrentEnd && args[0] === path.join(context, 'result.md')) {
        destinationRemovedBeforeCopy = (await entries(path.join(parent.root, destination))).length === 0;
        concurrentEnd = await cli('end', childName, '--execute', '--reclaim-sync');
      }
      return copyFile(...args);
    });
    let replaced: Awaited<ReturnType<typeof cli>>;
    try {
      replaced = await cli('child', 'return', childName, '--path', 'result.md', '--replace');
    } finally {
      copySpy.mockRestore();
    }
    expect(destinationRemovedBeforeCopy).toBe(true);
    expect(concurrentEnd).toBeDefined();
    expect(concurrentEnd!.code).toBe(2);
    await valid('command-result', concurrentEnd!.error);
    expect(concurrentEnd!.error.error).toMatchObject({
      code: 'BLOCKING_STATE',
      message: lockMessage,
      hint: 'Wait for the owner. After a crash, inspect the workspace and use hooks unlock with this exact lock ID.'
    });
    expect(concurrentEnd!.error.error.details).toMatchObject({
      taskId: 'operation:kid',
      owner: { taskId: 'operation:kid', runId: null, pid: process.pid }
    });
    expect(replaced.code).toBe(0);
    await valid('child-return-result', replaced.output);
    expect(replaced.output.data).toEqual({
      dryRun: false,
      child: { id: childId, slug: 'kid', name: childName, root: childRoot },
      parent: { id: parent.id, slug: 'parent', name: parent.name, root: parent.root },
      destination,
      files: [{ path: 'result.md', destination: `${destination}/result.md`, replaced: true }]
    });
    expect(await fs.readFile(resultDest, 'utf8')).toBe('result v2\n');
    expect(await listHookLocks(root)).toEqual([]);

    const endedAfter = await cli('end', childName, '--execute', '--reclaim-sync');
    expect(endedAfter.code).toBe(0);
    await valid('end-result', endedAfter.output);
    expect(await fs.readFile(resultDest, 'utf8')).toBe('result v2\n');
    expect(await taskNames()).toEqual([parent.name]);
  }, 60_000);

  it('refuses a destination or source that goes through a file, in the plan and the dry-run alike, and copies none of the valid entries', async () => {
    const { parent, childRoot, childName } = await parentWithChild();
    const context = path.join(childRoot, 'context');
    await write(path.join(context, 'result.md'), 'result\n');
    await write(path.join(context, 'a/b.md'), 'b\n');
    await write(path.join(context, 'notes.md'), 'notes\n');
    const destination = `context/child-results/${childName}`;
    await write(path.join(parent.root, destination, 'a'), 'occupied\n');
    const parentBefore = await snapshot(parent.root);
    const refusal = (problems: Array<{ path: string; reason: string }>) => ({
      code: 'VALIDATION_ERROR',
      message: 'The hand-back selection is not valid.',
      hint: 'Fix every entry in details.problems; nothing was copied.',
      details: { problems: problems.map((problem) => ({ kind: 'path', ...problem })) }
    });
    const throughFiles = refusal([
      { path: 'a/b.md', reason: `The parent destination cannot be used: ${destination}/a is not a directory.` },
      { path: 'notes.md/x', reason: 'notes.md is not a directory.' }
    ]);

    for (const extra of [['--dry-run'], [], ['--replace']]) {
      const refused = await cli('child', 'return', childName, '--path', 'result.md', '--path', 'a/b.md', '--path', 'notes.md/x', ...extra);
      expect(refused.code).toBe(1);
      expect(refused.output).toBeNull();
      await valid('command-result', refused.error);
      expect(refused.error.error).toEqual(throughFiles);
    }
    expect(await snapshot(parent.root)).toEqual(parentBefore);

    await fs.rm(path.join(parent.root, 'context/child-results'), { recursive: true });
    await write(path.join(parent.root, 'context/child-results'), 'occupied\n');
    for (const dryRun of [true, false]) {
      expect(await caught(returnChildResults(root, childRoot, ['result.md'], { replace: true, dryRun }))).toMatchObject(
        refusal([{ path: 'result.md', reason: 'The parent destination cannot be used: context/child-results is not a directory.' }])
      );
    }
    expect(await fs.readFile(path.join(parent.root, 'context/child-results'), 'utf8')).toBe('occupied\n');
    expect(await runIndex(parent.root)).toEqual([]);
  });

  it('refuses a task that is not a child, an inactive parent and an empty selection', async () => {
    const { parent, childRoot, childName } = await parentWithChild();
    await write(path.join(childRoot, 'context/result.md'), 'result\n');

    const notChild = await caught(returnChildResults(root, parent.root, ['result.md']));
    expect(notChild).toMatchObject({ code: 'VALIDATION_ERROR', message: 'child return only works for child tasks.', hint: 'Pass a task created with chora child create.' });
    expect(notChild.details).toEqual({ childRoot: parent.root });

    const none = await cli('child', 'return', childName);
    expect(none.code).toBe(1);
    await valid('command-result', none.error);
    expect(none.error.error).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Select at least one --path to hand back.',
      hint: 'Paths are relative to the child task context/ directory, for example --path result.md --path artifacts.'
    });

    const terminating = `${parent.root}.terminating-1760486400000`;
    await fs.rename(parent.root, terminating);
    try {
      const inactive = await cli('child', 'return', childName, '--path', 'result.md');
      expect(inactive.code).toBe(1);
      await valid('command-result', inactive.error);
      expect(inactive.error.error).toEqual({
        code: 'VALIDATION_ERROR',
        message: 'The parent task is not active.',
        hint: 'Results can only be handed back to an active parent task.',
        details: { childRoot, parentId: parent.id }
      });
    } finally {
      await fs.rename(terminating, parent.root);
    }
    expect(await entries(path.join(parent.root, 'context/child-results'))).toEqual([]);
    expect(await runIndex(parent.root)).toEqual([]);
    expect(await runIndex(childRoot)).toEqual([]);
  });
});

describe('child tasks in other commands', () => {
  it('are never resumed by start, are refused by add-repo, and report parent_id in ls, status and doctor', async () => {
    const parent = await startParent(['alpha', 'beta']);
    const created = await createChildTask(root, parent.id, 'kid', { repos: ['alpha'] });
    const childRoot = created.taskRoot as string;
    const childName = path.basename(childRoot);

    for (const selection of [['--repo', 'alpha', '--no-refresh-local'], ['--repo', 'beta', '--dry-run'], ['--no-repos']]) {
      const started = await cli('start', 'kid', ...selection);
      expect(started.code).toBe(1);
      await valid('command-result', started.error);
      expect(started.error.error).toEqual({
        code: 'VALIDATION_ERROR',
        message: 'The slug belongs to a child task, which start cannot resume.',
        hint: 'Use a different slug for a new task. If creating the child task failed, end it with chora end <task> --execute --json and run chora child create again.',
        details: { childRoot, parentId: parent.id }
      });
    }
    expect(await runIndex(childRoot)).toEqual([]);

    const refusal = {
      code: 'VALIDATION_ERROR',
      message: 'add-repo does not support child tasks.',
      hint: 'A child task keeps the repositories chosen at child create. Create another child task from the parent with the repositories you need.',
      details: { taskRoot: childRoot, parentId: parent.id }
    };
    for (const extra of [['--dry-run'], []]) {
      const added = await cli('add-repo', childName, '--repo', 'beta', '--no-refresh-local', ...extra);
      expect(added.code).toBe(1);
      await valid('command-result', added.error);
      expect(added.error.error).toEqual(refusal);
    }
    expect(await caught(addReposToTask(root, childRoot, ['beta'], {}, { refreshLocal: false }))).toMatchObject(refusal);
    expect(Object.keys((await readManifest(childRoot)).repos)).toEqual(['alpha']);
    expect(outcomes(await runIndex(childRoot))).toEqual([{ command: 'add-repo', ok: false, error: { code: 'VALIDATION_ERROR', message: refusal.message } }]);

    const listed = await cli('ls');
    expect(listed.code).toBe(0);
    await valid('list-result', listed.output);
    const rows = listed.output.data as Array<Record<string, unknown>>;
    expect(rows.find((row) => row.root === childRoot)).toMatchObject({ parentId: parent.id });
    expect(rows.find((row) => row.root === parent.root)).not.toHaveProperty('parentId');
    const status = await cli('status', childName);
    expect(status.code).toBe(0);
    await valid('status-result', status.output);
    expect(status.output.data.task).toEqual(created.task);
    const doctor = await cli('doctor', childName);
    expect(doctor.code).toBe(0);
    await valid('doctor-result', doctor.output.data);
    expect(doctor.output.data.task).toMatchObject({ id: (created.task as Manifest['task']).id, parent_id: parent.id });
  }, 60_000);
});

describe('end with child tasks', () => {
  it('refuses a parent while children are active and counts a child commit as unpushed even after a local merge into the parent branch', async () => {
    const parent = await startParent(['alpha']);
    const kidA = await createChildTask(root, parent.id, 'kid-a', { repos: ['alpha'] });
    const kidB = await createChildTask(root, parent.id, 'kid-b', { repos: ['alpha'] });
    const work = await commitFile(checkout(kidA.taskRoot as string, 'alpha'), 'child.txt', 'child work\n', 'child work');
    const parentAlpha = checkout(parent.root, 'alpha');
    git(['merge', '-q', '--ff-only', work], parentAlpha);
    expect(headOf(parentAlpha)).toBe(work);

    const dry = await cli('end', parent.name);
    expect(dry.code).toBe(0);
    await valid('end-result', dry.output);
    expect(dry.output.data).toMatchObject({ dryRun: true, hasBlock: true, children: [ref(kidA), ref(kidB)], requiresArchiveUnpushed: true });
    expect(dry.output.data.plan.alpha.unpushed).toEqual([{ sha: work, subject: 'child work' }]);
    const kidDry = await endTask(root, kidA.taskRoot as string, false);
    expect(kidDry).toMatchObject({ dryRun: true, hasBlock: false, requiresArchiveUnpushed: true });
    expect(kidDry).not.toHaveProperty('children');
    expect((kidDry.plan as Record<string, { unpushed: unknown[] }>).alpha!.unpushed).toEqual([{ sha: work, subject: 'child work' }]);

    await fs.appendFile(path.join(parentAlpha, 'README.md'), 'dirty\n');
    await globalHooks([prompt('closeout', ['workspace.destroy.before'])]);
    const refused = await cli('end', parent.name, '--execute', '--archive-unpushed', '--archive-untracked', '--reclaim-sync');
    expect(refused.code).toBe(2);
    await valid('command-result', refused.error);
    expect(refused.error.error).toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has active child tasks.',
      hint: 'End each child task before its parent; details.children lists them.',
      details: { children: [ref(kidA), ref(kidB)], plan: { alpha: { block: expect.any(Array) } } }
    });
    expect(outcomes(await runIndex(parent.root))).toEqual([{ command: 'end', ok: false, error: { code: 'BLOCKING_STATE', message: 'Task has active child tasks.' } }]);
    await fs.rm(path.join(config, 'hooks.json'));
    git(['checkout', '--', 'README.md'], parentAlpha);

    expect(await caught(endTask(root, kidA.taskRoot as string, true, { reclaim: 'sync' }))).toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'Task has commits that no remote-tracking branch contains.'
    });
    const endedA = await endTask(root, kidA.taskRoot as string, true, { archiveUnpushed: true, reclaim: 'sync' });
    expect(endedA.unpushedBundles).toEqual([expect.objectContaining({ repo: 'alpha', commits: [work] })]);
    const gone = await cli('child', 'return', path.basename(kidA.taskRoot as string), '--path', 'result.md');
    expect(gone.code).toBe(3);
    expect(gone.error.error).toMatchObject({ code: 'CONFIG_ERROR' });
    expect((await endTask(root, parent.root, false)).children).toEqual([ref(kidB)]);

    await endTask(root, kidB.taskRoot as string, true, { reclaim: 'sync' });
    const parentDry = await endTask(root, parent.root, false);
    expect(parentDry).toMatchObject({ hasBlock: false, requiresArchiveUnpushed: true });
    expect(parentDry).not.toHaveProperty('children');
    await valid('end-result', { ok: true, command: 'end', data: parentDry });
    const ended = await cli('end', parent.name, '--execute', '--archive-unpushed', '--reclaim-sync');
    expect(ended.code).toBe(0);
    await valid('end-result', ended.output);
    expect(await taskNames()).toEqual([]);
  }, 180_000);

  it('refuses under its operation lock a parent whose child appeared after the first check, and keeps the parent intact', async () => {
    const parent = await startParent(['alpha']);
    const parentManifest = await readManifest(parent.root);
    const parentAlpha = checkout(parent.root, 'alpha');
    const alphaHead = headOf(parentAlpha);
    let kid: Record<string, unknown> | undefined;
    const restore = onOperationLock('parent', async () => {
      kid = await createChildTask(root, parent.id, 'kid', { repos: ['alpha'] });
    });
    const refused = await cli('end', parent.name, '--execute', '--reclaim-sync');
    restore();
    expect(kid).toMatchObject({ mainOperation: 'succeeded', task: { parent_id: parent.id } });
    const message = 'Task has active child tasks.';
    expect(refused.code).toBe(2);
    await valid('command-result', refused.error);
    expect(refused.error.error).toMatchObject({ code: 'BLOCKING_STATE', message, hint: 'End each child task before its parent; details.children lists them.' });
    const dry = await endTask(root, parent.root, false);
    expect(dry).toMatchObject({ hasBlock: true, children: [ref(kid!)] });
    expect(refused.error.error.details).toMatchObject({ children: [ref(kid!)], plan: dry.plan, operationId: expect.any(String) });
    const operation = await readHookOperation(root, refused.error.error.details.operationId);
    expect(operation).toMatchObject({ kind: 'destroy', status: 'failed', failure: { code: 'BLOCKING_STATE', message } });
    await valid('hook-operation', operation);
    expect(outcomes(await runIndex(parent.root))).toEqual([{ command: 'end', ok: false, error: { code: 'BLOCKING_STATE', message } }]);
    expect(await readManifest(parent.root)).toEqual(parentManifest);
    expect(headOf(parentAlpha)).toBe(alphaHead);
    expect(await taskNames()).toEqual([parent.name, path.basename(kid!.taskRoot as string)].sort());
    expect(await listHookLocks(root)).toEqual([]);

    await endTask(root, kid!.taskRoot as string, true, { reclaim: 'sync' });
    await endTask(root, parent.root, true, { reclaim: 'sync' });
    expect(await taskNames()).toEqual([]);
  }, 60_000);
});
