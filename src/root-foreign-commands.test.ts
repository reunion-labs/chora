import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import { createProgram } from './index.js';
import { runCli } from './testing/index.js';

// Every command, and every Hook subcommand, against a root that belongs to another product: the core identity
// against a root of the fixture profile `other`, and the profile against a root of the core. The foreign tree must
// come out byte-for-byte and mtime-for-mtime identical: no file or directory created, removed or touched, run logs
// and lock directories included.
const OTHER = { name: 'other', displayName: 'Other', packageName: 'other', legacyNames: [], defaultRoot: '~/other' };

// The commands that read or write a root, with arguments that satisfy their parser.
const ROOT_COMMANDS: Record<string, string[]> = {
  init: [],
  'config show': [],
  'config set': ['repo-backend', 'worktree'],
  'prompt show': [],
  'prompt set': ['--text', 'hello'],
  'prompt clear': [],
  'repo scan': ['/nonexistent-scan-dir'],
  'repo pull': [],
  'repo add': ['some-repo', '--local-path', '/nonexistent-repo'],
  'business add': ['some-business', '--repo', 'some-repo', '--checkout', 'full'],
  'business ls': [],
  'business show': ['some-business'],
  start: ['some-slug'],
  'add-repo': ['some-task', '--repo', 'some-repo'],
  'remove-repo': ['some-task', '--repo', 'some-repo'],
  'restore-repo': ['some-task', '--repo', 'some-repo'],
  ls: [],
  status: ['some-task'],
  'child create': ['some-task', 'child-slug'],
  'child return': ['some-task'],
  locate: ['some-task'],
  open: ['some-task', '--dry-run'],
  doctor: ['some-task', '--repair', '--execute'],
  end: ['some-task', '--execute'],
  gc: [],
  'cache gc': [],
  'cache inspect': [],
  'cache fetch': ['some-repo'],
  'cache rebuild': ['some-repo', '--execute'],
  'cache unlock': ['some-repo', '--force'],
  'pool status': [],
  'pool set': ['some-repo', '--max-size', '2'],
  'pool fill': [],
  'pool prune': [],
  'hooks plan': ['some-task', '--event', 'workspace.create.before'],
  'hooks status': [],
  'hooks wait': ['run-1', '--timeout', '0'],
  'hooks retry': ['run-1', '--key', 'k1'],
  'hooks resolve': ['run-1', '--note', 'checked', '--execute'],
  'hooks operation': ['operation-1'],
  'hooks abandon': ['operation-1', '--note', 'checked', '--execute'],
  'hooks locks': [],
  'hooks unlock': ['--task-id', 'task-1', '--lock-id', 'lock-1', '--note', 'checked', '--execute'],
  'hooks prune': ['--older-than', '0', '--execute'],
  'acceptance create': ['log-chain'],
  'acceptance run': ['some-task', '--surface', 'codex']
};
// Further invocations of the same commands that take other paths through the root: by ID, filtered, dry run.
const ROOT_VARIANTS: string[][] = [
  ['hooks', 'status', 'run-1'],
  ['hooks', 'status', '--task-id', 'task-1'],
  ['hooks', 'prune'],
  ['hooks', 'prune', '--older-than', '0'],
  ['start', 'some-slug', '--dry-run'],
  ['end', 'some-task', '--dry-run'],
  ['pool', 'fill', 'some-repo'],
  ['repo', 'pull', 'some-repo']
];
// The commands that run without a root: they never read or write one, so a foreign root changes nothing for them.
const ROOTLESS_COMMANDS: Record<string, string[]> = {
  'deps status': ['some-task'],
  'deps wait': ['some-task'],
  'deps retry': ['some-task'],
  'deps run': ['some-task'],
  'hooks inspect': ['/nonexistent-repo-dir'],
  'acceptance evaluate': ['/nonexistent-run-dir'],
  'update status': [],
  'update check': ['--dry-run'],
  'update apply': ['--dry-run'],
  'update recover': ['--dry-run'],
  'update config': ['enable', '--dry-run'],
  'plugins list': [],
  'skill install': ['--dry-run'],
  'skill update': ['--dry-run']
};

function leafCommands(command: Command, prefix = ''): string[] {
  return command.commands.flatMap((child) => {
    const name = `${prefix}${child.name()}`;
    return child.commands.length ? leafCommands(child, `${name} `) : [name];
  });
}

const temporaries: string[] = [];
async function temp(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'root-foreign-commands-'));
  temporaries.push(directory);
  return directory;
}

// The tree of a product's root with the records every command group reads and writes.
async function productRoot(slug: string): Promise<string> {
  const root = await temp();
  const files: Record<string, string> = {
    [`.${slug}/config.yaml`]: 'schema_version: 1\n',
    [`.${slug}/repos.yaml`]: 'repos: {}\n',
    [`.${slug}/businesses.yaml`]: 'businesses: {}\n',
    [`.${slug}/pool.yaml`]: 'pool: {}\n',
    'cache/locks/some-repo.lock': 'lock\n',
    'cache/metadata/last-fetch.json': '{}\n',
    'cache/mirrors/some-repo.git/HEAD': 'ref: refs/heads/main\n',
    'cache/pool/some-repo/slot-1/README.md': 'pooled\n',
    'tasks/task-some-slug-1a2b3c4d/context/manifest.yaml': 'task: {}\n',
    'tasks/task-some-slug-1a2b3c4d/context/runs/index.jsonl': '{}\n',
    'archive/old-task/context/current-task.md': 'done\n',
    'archive/index.jsonl': '{}\n',
    'hook-runs/runs/run-1.json': '{"id":"run-1","taskId":"task-1","status":"failed"}\n',
    'hook-runs/events/event-1.json': '{"id":"event-1"}\n',
    'hook-runs/operations/operation-1.json': '{"id":"operation-1"}\n',
    'hook-runs/active-operations/slug.json': '{"id":"operation-1"}\n',
    'hook-runs/workspace-locks/lock-1.json': '{"id":"lock-1","taskId":"task-1"}\n',
    'hook-runs/lock-claims/claim-1.json': '{}\n',
    'hook-runs/claims/run-1/owner': 'x\n'
  };
  for (const [relative, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), contents);
  }
  // Old timestamps, so that any write shows up as a changed mtime.
  const old = new Date('2020-01-01T00:00:00Z');
  for (const entry of await fs.readdir(root, { recursive: true })) await fs.utimes(path.join(root, entry), old, old);
  await fs.utimes(root, old, old);
  return root;
}

// Every entry of the tree: type, size, mtime, and a digest of the contents of files and link targets.
async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const relative of ['.', ...(await fs.readdir(root, { recursive: true }))]) {
    const target = path.join(root, relative);
    const stat = await fs.lstat(target);
    const digest = stat.isFile() ? crypto.createHash('sha256').update(await fs.readFile(target)).digest('hex') : stat.isSymbolicLink() ? await fs.readlink(target) : '';
    result[relative] = `${stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other'} ${stat.size} ${stat.mtimeMs} ${digest}`;
  }
  return result;
}

beforeEach(() => resetDistribution());
afterEach(async () => {
  resetDistribution();
  delete process.env.CHORA_ROOT;
  for (const directory of temporaries.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

describe('the command table', () => {
  it('names every command of the program once, as one that reads a root or one that never does', () => {
    const all = leafCommands(createProgram()).sort();
    const named = [...Object.keys(ROOT_COMMANDS), ...Object.keys(ROOTLESS_COMMANDS)].sort();
    expect(named).toEqual(all);
    expect(all.filter((name) => name.startsWith('hooks ')).filter((name) => name !== 'hooks inspect').sort())
      .toEqual(Object.keys(ROOT_COMMANDS).filter((name) => name.startsWith('hooks ')).sort());
  });
});

describe.each([
  ['the core identity', undefined, 'other', 'chora'],
  ['a profile identity', OTHER, 'chora', 'other']
])('%s against a root of the other product', (_label, identity, foreignSlug, ownSlug) => {
  const invocations = [
    ...Object.entries(ROOT_COMMANDS).map(([name, args]) => [name, [...name.split(' '), ...args]] as const),
    ...ROOT_VARIANTS.map((args) => [args.join(' '), args] as const)
  ];

  it.each(invocations)('refuses `%s` with VALIDATION_ERROR and leaves the other tree untouched', async (_name, args) => {
    if (identity) setDistribution({ identity });
    const root = await productRoot(foreignSlug);
    const before = await snapshot(root);
    const result = await runCli(['--json', ...args], { root, name: ownSlug });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: expect.stringContaining(`it has .${foreignSlug}/ and no .${ownSlug}/`), details: { root, foreignConfigDir: `.${foreignSlug}` } }
    });
    expect(await snapshot(root)).toEqual(before);
  });

  it.each(Object.entries(ROOTLESS_COMMANDS))('does not touch the other tree with `%s`, which never reads a root', async (name, args) => {
    if (identity) setDistribution({ identity });
    const root = await productRoot(foreignSlug);
    const before = await snapshot(root);
    await runCli(['--json', ...name.split(' '), ...args], { root, name: ownSlug });
    expect(await snapshot(root)).toEqual(before);
  });

  it('refuses a root given by the environment variable as well', async () => {
    if (identity) setDistribution({ identity });
    const root = await productRoot(foreignSlug);
    const before = await snapshot(root);
    process.env.CHORA_ROOT = root;
    process.env.OTHER_ROOT = root;
    try {
      const result = await runCli(['--json', 'hooks', 'prune', '--older-than', '0', '--execute'], { name: ownSlug });
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    } finally {
      delete process.env.OTHER_ROOT;
    }
    expect(await snapshot(root)).toEqual(before);
  });
});
