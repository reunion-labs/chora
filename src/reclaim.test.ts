import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { rootPaths } from './paths.js';
import { reapTerminating } from './reclaim.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { endTask, startTask } from './task.js';

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Reclaim Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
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

async function gone(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => false,
    () => true
  );
}

async function waitUntilGone(target: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await gone(target)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`sentinel was not reclaimed in time: ${target}`);
}

describe('task workspace reclamation', () => {
  it('reclaims synchronously when reclaim mode is sync', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-reclaim-sync-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-reclaim-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'sync-end', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;

    const ended = (await endTask(root, taskRoot, true, { reclaim: 'sync' })) as {
      removedTaskRoot: string;
      reclaim: { mode: string; sentinel: string; reclaimed: boolean };
    };
    expect(ended.removedTaskRoot).toBe(taskRoot);
    expect(ended.reclaim).toMatchObject({ mode: 'sync', reclaimed: true });
    expect(await gone(taskRoot)).toBe(true);
    expect(await gone(ended.reclaim.sentinel)).toBe(true);
  });

  it('returns before reclamation finishes when reclaim mode defaults to background', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-reclaim-bg-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-reclaim-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'bg-end', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;

    const ended = (await endTask(root, taskRoot, true)) as {
      removedTaskRoot: string;
      reclaim: { mode: string; sentinel: string; pid: number | null };
    };
    expect(ended.removedTaskRoot).toBe(taskRoot);
    expect(ended.reclaim.mode).toBe('background');
    expect(typeof ended.reclaim.pid).toBe('number');
    // The task root is logically gone the moment end returns, even though the
    // detached reclaim is still unlinking the sentinel's files.
    expect(await gone(taskRoot)).toBe(true);
    await waitUntilGone(ended.reclaim.sentinel);
  });

  it('reaps leftover sentinels from tasks/ and archive/ while ignoring live entries', async () => {
    const emptyRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-reap-empty-'));
    expect(await reapTerminating(emptyRoot)).toEqual({ reaped: [] });

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-reap-'));
    const { tasks, archive } = rootPaths(root);
    await fs.mkdir(tasks, { recursive: true });
    await fs.mkdir(archive, { recursive: true });

    const liveTask = path.join(tasks, 'task-live-abcd1234');
    const taskSentinel = path.join(tasks, 'task-old-abcd1234.terminating-1700000000000-deadbeef');
    const liveArchive = path.join(archive, 'abcd1234');
    const archiveSentinel = path.join(archive, 'old1234.terminating-1700000000000-cafef00d');
    for (const dir of [liveTask, taskSentinel, liveArchive, archiveSentinel]) {
      await fs.mkdir(path.join(dir, 'nested'), { recursive: true });
      await fs.writeFile(path.join(dir, 'nested', 'file'), 'x');
    }

    const result = await reapTerminating(root);
    expect(result.reaped.sort()).toEqual([archiveSentinel, taskSentinel].sort());
    expect(await gone(taskSentinel)).toBe(true);
    expect(await gone(archiveSentinel)).toBe(true);
    expect(await gone(liveTask)).toBe(false);
    expect(await gone(liveArchive)).toBe(false);

    // Idempotent: a second pass over the now-clean root reaps nothing.
    expect(await reapTerminating(root)).toEqual({ reaped: [] });
  });

  // Root ignores directory modes, so the read-only directory would not stop removal.
  it.skipIf(process.getuid?.() === 0)('gc reaps a sentinel holding a read-only directory and goes on to the next sentinel', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-reap-read-only-'));
    await initRoot(root);
    const { tasks, archive } = rootPaths(root);
    const taskSentinel = path.join(tasks, 'task-old-abcd1234.terminating-1700000000000-deadbeef');
    const locked = path.join(taskSentinel, 'repos', 'repo-a', 'node_modules', 'pkg', 'locked');
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(path.join(locked, 'index.js'), 'module.exports = 1;\n');
    await fs.chmod(locked, 0o555);
    const archiveSentinel = path.join(archive, 'old1234.terminating-1700000000000-cafef00d');
    await fs.mkdir(archiveSentinel, { recursive: true });
    await fs.writeFile(path.join(archiveSentinel, 'file'), 'x');
    try {
      const gc = await runCli(['--root', root, '--json', 'gc']);
      expect(gc.exitCode).toBe(0);
      expect((JSON.parse(gc.stdout) as { data: { reaped: string[] } }).data.reaped).toEqual([taskSentinel, archiveSentinel]);
      expect(await gone(taskSentinel)).toBe(true);
      expect(await gone(archiveSentinel)).toBe(true);
    } finally {
      await fs.chmod(locked, 0o755).catch(() => undefined);
    }
  });

  it('exposes gc and end --reclaim-sync through the CLI', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-reclaim-cli-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-reclaim-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const syncTask = await startTask(root, 'cli-sync-end', ['repo-a'], {});
    const syncBase = path.basename(syncTask.taskRoot as string);

    // Dry-run keeps the task in place and, being read-only, writes no command log.
    const dry = await runCli(['--root', root, '--json', 'end', syncBase, '--dry-run']);
    expect(dry.exitCode).toBe(0);
    expect(JSON.parse(dry.stdout).data.dryRun).toBe(true);
    expect(await gone(syncTask.taskRoot as string)).toBe(false);
    expect(await fs.readdir(path.join(syncTask.taskRoot as string, 'context', 'runs'))).toEqual([]);

    const syncEnd = await runCli(['--root', root, '--json', 'end', syncBase, '--execute', '--reclaim-sync']);
    expect(syncEnd.exitCode).toBe(0);
    const syncPayload = JSON.parse(syncEnd.stdout) as {
      command: string;
      data: { archiveRoot: string; reclaim: { mode: string; sentinel: string } };
    };
    expect(syncPayload.command).toBe('end');
    expect(syncPayload.data.reclaim.mode).toBe('sync');
    expect(await gone(syncPayload.data.reclaim.sentinel)).toBe(true);
    // Regression guard: the CLI must not recreate the removed task root by writing
    // its command log back into it; the teardown log lands in the archive instead.
    expect(await gone(syncTask.taskRoot as string)).toBe(true);
    const archivedLogs = await fs.readdir(path.join(syncPayload.data.archiveRoot, 'context', 'runs'));
    expect(archivedLogs.filter((entry) => entry.startsWith('chora-end-'))).toHaveLength(1);
    expect(archivedLogs).toContain('index.jsonl');

    const bgTask = await startTask(root, 'cli-bg-end', ['repo-a'], {});
    const bgEnd = await runCli(['--root', root, '--json', 'end', path.basename(bgTask.taskRoot as string), '--execute']);
    expect(bgEnd.exitCode).toBe(0);
    const bgPayload = JSON.parse(bgEnd.stdout) as { data: { reclaim: { mode: string; sentinel: string } } };
    expect(bgPayload.data.reclaim.mode).toBe('background');
    await waitUntilGone(bgPayload.data.reclaim.sentinel);

    // A leftover sentinel is reclaimed by gc.
    const straggler = path.join(rootPaths(root).archive, 'straggler.terminating-1700000000000-feedface');
    await fs.mkdir(straggler, { recursive: true });
    const gc = await runCli(['--root', root, '--json', 'gc']);
    expect(gc.exitCode).toBe(0);
    const gcPayload = JSON.parse(gc.stdout) as { command: string; data: { reaped: string[] } };
    expect(gcPayload.command).toBe('gc');
    expect(gcPayload.data.reaped).toContain(straggler);
    expect(await gone(straggler)).toBe(true);
  });
});
