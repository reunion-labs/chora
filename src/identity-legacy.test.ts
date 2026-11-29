import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import type { ProductIdentity } from './identity.js';
import { readHookConfig, readRepoHookConfigs } from './hooks-config.js';
import { runHookProcess } from './hooks-process.js';
import { runCli } from './index.js';
import { initRoot } from './init.js';
import { resolveRoot, rootPaths, rootStorage } from './paths.js';
import { poolClaimLocks, poolLockReason } from './pool-store.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { endTask } from './task.js';
import { clearStartFailure, recordStartFailure } from './templates.js';

// Legacy compatibility, covered with a fixture identity that has the same name as the default one and an earlier name,
// `old-tool`: the conventions of the earlier name stay readable. The default identity itself has no legacy name.
const WITH_LEGACY: ProductIdentity = { name: 'chora', displayName: 'Chora', packageName: '@reunion-labs/chora', legacyNames: ['old-tool'] };

const temporaries: string[] = [];
async function temp(prefix = 'identity-legacy-'): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaries.push(directory);
  return directory;
}

beforeEach(() => setDistribution({ identity: WITH_LEGACY }));

afterEach(async () => {
  resetDistribution();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const directory of temporaries.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

async function makeSourceRepo(parent: string, name: string): Promise<void> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Identity Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
}

describe('environment variables', () => {
  it('reads the primary prefix first and falls back to each legacy prefix', () => {
    vi.stubEnv('CHORA_ROOT', '');
    vi.stubEnv('OLD_TOOL_ROOT', '');
    delete process.env.CHORA_ROOT;
    delete process.env.OLD_TOOL_ROOT;
    expect(resolveRoot()).toBe(path.join(os.homedir(), 'chora'));
    vi.stubEnv('OLD_TOOL_ROOT', '/legacy/root');
    expect(resolveRoot()).toBe('/legacy/root');
    vi.stubEnv('CHORA_ROOT', '/primary/root');
    expect(resolveRoot()).toBe('/primary/root');
  });

  it('hands the hook contract variables to a hook process under every prefix', async () => {
    const base = await temp();
    const options = { cwd: base, contextPath: '/ctx.json', stdoutPath: path.join(base, 'out'), stderrPath: path.join(base, 'err'), timeoutMs: 5000 };
    const script = 'process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => /HOOK_CONTEXT|AGENT_REQUEST|AGENT_RESULT/.test(name)))))';
    await expect(runHookProcess(process.execPath, ['-e', script], options)).resolves.toMatchObject({ exitCode: 0 });
    expect(JSON.parse(await fs.readFile(options.stdoutPath, 'utf8'))).toEqual({
      CHORA_HOOK_CONTEXT: '/ctx.json', OLD_TOOL_HOOK_CONTEXT: '/ctx.json'
    });
    const withAgent = { ...options, stdoutPath: path.join(base, 'out2'), agentRequestPath: '/req.json', agentResultPath: '/res.json' };
    await runHookProcess(process.execPath, ['-e', script], withAgent);
    expect(JSON.parse(await fs.readFile(withAgent.stdoutPath, 'utf8'))).toEqual({
      CHORA_HOOK_CONTEXT: '/ctx.json', OLD_TOOL_HOOK_CONTEXT: '/ctx.json',
      CHORA_AGENT_REQUEST: '/req.json', OLD_TOOL_AGENT_REQUEST: '/req.json',
      CHORA_AGENT_RESULT: '/res.json', OLD_TOOL_AGENT_RESULT: '/res.json'
    });
  });
});

describe('agent root storage slug', () => {
  it('uses the primary name for a new root and the legacy name for an existing legacy root', async () => {
    const root = await temp();
    expect(rootStorage(root)).toMatchObject({
      slug: 'chora', configDirName: '.chora', mirrorRemote: 'chora-source', refNamespace: 'refs/chora/',
      runLogPrefix: 'chora-', lockReasonPrefix: 'chora pool', restoredInfix: '.chora-restored-',
      startFailureBegin: '<!-- chora:start-failure -->', startFailureEnd: '<!-- /chora:start-failure -->'
    });
    expect(rootPaths(root).config).toBe(path.join(root, '.chora', 'config.yaml'));
    await fs.mkdir(path.join(root, '.old-tool'));
    expect(rootStorage(root)).toMatchObject({
      slug: 'old-tool', configDirName: '.old-tool', mirrorRemote: 'old-tool-source', refNamespace: 'refs/old-tool/',
      runLogPrefix: 'old-tool-', lockReasonPrefix: 'old-tool pool', restoredInfix: '.old-tool-restored-'
    });
    expect(rootPaths(root).registry).toBe(path.join(root, '.old-tool', 'repos.yaml'));
    // A root that has both keeps the primary slug.
    await fs.mkdir(path.join(root, '.chora'));
    expect(rootStorage(root).slug).toBe('chora');
  });

  it.each([
    ['legacy', '.old-tool', 'old-tool', 'Chora'],
    ['new', '.chora', 'chora', 'Chora']
  ])('keeps every persisted name of a %s root on its own slug through start, status and end', async (_kind, configDir, slug) => {
    const root = await temp('identity-root-');
    const sources = await temp('identity-src-');
    if (configDir === '.old-tool') await fs.mkdir(path.join(root, configDir));
    await initRoot(root);
    expect((await fs.stat(path.join(root, configDir, 'config.yaml'))).isFile()).toBe(true);
    await expect(fs.access(path.join(root, configDir === '.chora' ? '.old-tool' : '.chora'))).rejects.toThrow();
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const cli = async (...args: string[]) => {
      const stdout: string[] = [];
      await runCli(['node', 'chora', '--root', root, '--json', '--no-auto-update', ...args], {
        stdout: (value) => stdout.push(value), stderr: () => undefined, stdin: Readable.from(['']), setExitCode: () => undefined
      });
      return JSON.parse(stdout.join('\n')) as { ok: boolean; data: Record<string, unknown> };
    };
    const trace = path.join(root, 'git-trace.log');
    process.env.GIT_TRACE = trace;
    let started;
    try {
      started = (await cli('start', 'identity', '--repo', 'repo-a')).data;
    } finally {
      delete process.env.GIT_TRACE;
    }
    const taskRoot = started.taskRoot as string;
    const mirror = path.join(root, 'cache', 'mirrors', 'repo-a.git');
    expect(git(['-C', mirror, 'config', '--get', `remote.${slug}-source.url`]).stdout.trim()).not.toBe('');
    expect(git(['-C', mirror, 'config', '--get', 'remote.lfsdefault']).stdout.trim()).toBe(`${slug}-source`);
    const fetches = readFileSync(trace, 'utf8').split('\n').filter((line) => line.includes('built-in: git fetch'));
    expect(fetches.some((line) => line.includes(`:refs/${slug}/base/`))).toBe(true);
    expect(fetches.every((line) => !line.includes(`refs/${slug === 'chora' ? 'old-tool' : 'chora'}/`))).toBe(true);
    expect(git(['-C', mirror, 'remote']).stdout.trim().split('\n')).toEqual([`${slug}-source`]);

    // Prose and generated names follow the running identity.
    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('# Chora Guide');
    expect(agents).toContain('`chora status ');
    expect(agents).not.toContain('old-tool');
    expect(agents).toContain('`context/runs/` is written by chora; do not add files there.');

    // The run log of the start command takes the root's slug as its prefix.
    const runs = (await fs.readdir(path.join(taskRoot, 'context', 'runs'))).filter((name) => name !== 'index.jsonl');
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((name) => name.startsWith(`${slug}-`))).toBe(true);

    await expect(endTask(root, taskRoot, true, { reclaim: 'sync' })).resolves.toMatchObject({ dryRun: false, archiveRoot: expect.any(String) });
  });

  it('writes the start-failure note with the root slug and clears notes of every known slug', async () => {
    const taskRoot = await temp();
    await fs.mkdir(path.join(taskRoot, 'context'));
    const file = path.join(taskRoot, 'context', 'current-task.md');
    const body = '# Task\n\n## Current State\n\nnotes\n';
    await fs.writeFile(file, body);
    await expect(recordStartFailure(taskRoot, { code: 'X', message: 'boom' })).resolves.toBe(true);
    let content = await fs.readFile(file, 'utf8');
    expect(content).toContain('<!-- chora:start-failure -->');
    expect(content).toContain('Re-run `chora start` with the same slug');
    await expect(clearStartFailure(taskRoot)).resolves.toBe(true);
    await expect(fs.readFile(file, 'utf8')).resolves.toBe(body);
    await expect(clearStartFailure(taskRoot)).resolves.toBe(false);

    await expect(recordStartFailure(taskRoot, { code: 'X', message: 'boom' }, 'line', rootStorage(await legacyRoot()))).resolves.toBe(true);
    content = await fs.readFile(file, 'utf8');
    expect(content).toContain('<!-- old-tool:start-failure -->');
    expect(content).toContain('<!-- /old-tool:start-failure -->');
    // A later failure replaces the block even when it was written by the other slug.
    await recordStartFailure(taskRoot, { code: 'Y', message: 'again' });
    content = await fs.readFile(file, 'utf8');
    expect(content).not.toContain('old-tool:start-failure');
    expect(content.match(/chora:start-failure/g)).toHaveLength(2);
    // The legacy block is removed by name.
    await fs.writeFile(file, body.replace('notes', '<!-- old-tool:start-failure -->\nold\n<!-- /old-tool:start-failure -->\nnotes'));
    await expect(clearStartFailure(taskRoot)).resolves.toBe(true);
    await expect(fs.readFile(file, 'utf8')).resolves.toBe(body);
  });

  async function legacyRoot(): Promise<string> {
    const root = await temp();
    await fs.mkdir(path.join(root, '.old-tool'));
    return root;
  }
});

describe('pool claim lock reasons', () => {
  it('writes the slug prefix and recognizes the reasons of every known slug', async () => {
    const base = await temp();
    const source = path.join(base, 'source');
    await fs.mkdir(source);
    git(['init', '-q', '-b', 'main'], source);
    await fs.writeFile(path.join(source, 'a.txt'), 'a\n');
    git(['add', '-A'], source);
    git(['-c', 'user.name=F', '-c', 'user.email=f@e.l', 'commit', '-q', '-m', 'init'], source);
    const mirror = path.join(base, 'mirror.git');
    git(['clone', '-q', '--mirror', source, mirror]);
    const claim = { id: 'aaaa0001', pid: 4242, claimedAt: 1_700_000_000_000 };
    expect(poolLockReason('alpha', claim)).toBe('chora pool alpha/aaaa0001 pid 4242 at 1700000000000');
    const legacy = poolLockReason('alpha', { ...claim, id: 'bbbb0001' }, rootStorage(await (async () => {
      const root = await temp();
      await fs.mkdir(path.join(root, '.old-tool'));
      return root;
    })()).lockReasonPrefix);
    expect(legacy).toBe('old-tool pool alpha/bbbb0001 pid 4242 at 1700000000000');
    for (const [id, reason] of [['aaaa0001', poolLockReason('alpha', claim)], ['bbbb0001', legacy], ['cccc0001', 'someone else alpha/cccc0001 pid 4242 at 1700000000000']]) {
      const tree = path.join(base, 'trees', id);
      git(['--git-dir', mirror, 'worktree', 'add', '-q', '--detach', tree, 'main']);
      git(['--git-dir', mirror, 'worktree', 'lock', '--reason', reason, tree]);
    }
    expect(poolClaimLocks(mirror).map((lock) => lock.id).sort()).toEqual(['aaaa0001', 'bbbb0001']);
  });
});

describe('repo hook configuration', () => {
  async function writeConfig(directory: string, dirName: string, id: string): Promise<void> {
    await fs.mkdir(path.join(directory, dirName), { recursive: true });
    await fs.writeFile(path.join(directory, 'hook.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
    await fs.writeFile(path.join(directory, dirName, 'hooks.json'), JSON.stringify({
      schema_version: 1, hooks: [{ id, events: ['workspace.create.after'], enabled: true, script: 'hook.mjs', interpreter: process.execPath }]
    }));
  }

  it('reads .<name>/hooks.json, else the legacy .<legacy>/hooks.json, else nothing', async () => {
    const repo = await temp();
    await expect(readHookConfig(repo, 'repo')).resolves.toBeNull();
    await writeConfig(repo, '.old-tool', 'legacy');
    const legacy = await readHookConfig(repo, 'repo');
    expect(legacy?.hooks.map((hook) => hook.id)).toEqual(['legacy']);
    expect(legacy?.configPath).toBe(path.join(repo, '.old-tool', 'hooks.json'));
    await writeConfig(repo, '.chora', 'primary');
    const primary = await readHookConfig(repo, 'repo');
    expect(primary?.hooks.map((hook) => hook.id)).toEqual(['primary']);
    expect(primary?.configPath).toBe(path.join(repo, '.chora', 'hooks.json'));
  });

  it('fails closed when a config directory is not a directory', async () => {
    const repo = await temp();
    await fs.writeFile(path.join(repo, '.chora'), 'file');
    await expect(readHookConfig(repo, 'repo')).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  it('fails closed when the base of a global config is not a directory', async () => {
    const base = path.join(await temp(), 'file');
    await fs.writeFile(base, 'file');
    await expect(readHookConfig(base, 'global')).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  it('discovers nested configurations of either name and skips every config directory name', async () => {
    const repo = await temp();
    await writeConfig(path.join(repo, 'one'), '.old-tool', 'one');
    await writeConfig(path.join(repo, 'two'), '.chora', 'two');
    for (const hidden of ['.old-tool/inner', '.chora/inner']) {
      await writeConfig(path.join(repo, hidden), '.chora', 'hidden');
    }
    expect((await readRepoHookConfigs(repo)).map((config) => config.subdirectory)).toEqual(['one', 'two']);
    // Explicit directories that name a config directory are skipped too.
    expect((await readRepoHookConfigs(repo, ['one', '.old-tool/inner', '.chora/inner'])).map((config) => config.subdirectory)).toEqual(['one']);
  });

});
