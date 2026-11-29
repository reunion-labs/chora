import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { locateTask } from './locate.js';
import { writeManifest } from './manifest.js';
import { runCli } from './index.js';
import { Ajv2020 } from 'ajv/dist/2020.js';

afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-locate-'));
  const taskName = 'task-任务 demo-deadbeef';
  const taskRoot = path.join(root, 'tasks', taskName);
  await writeTask(taskRoot);
  return { root, taskName, taskRoot };
}

async function writeTask(taskRoot: string, id = 'deadbeef', slug = 'demo', workspaceName: string | null = '任务的工作区') {
  await writeManifest(taskRoot, {
    schema_version: 3,
    task: { id, slug, workspace_name: workspaceName, created_at: '2026-09-12T00:00:00.000Z' },
    defaults: { freshness_window_seconds: 300 },
    repos: {}
  });
}

describe('read-only active task location', () => {
  it('returns canonical identity for exact directory, id, and slug without creating logs', async () => {
    const { root, taskRoot, taskName } = await fixture();
    const before = await fs.readdir(path.join(taskRoot, 'context'));
    for (const selector of [taskName, 'deadbeef', 'demo']) {
      expect(await locateTask(root, selector)).toEqual({
        schemaVersion: 1,
        selector,
        platform: process.platform,
        agentRoot: await fs.realpath(root),
        tasksRoot: await fs.realpath(path.join(root, 'tasks')),
        taskRoot: await fs.realpath(taskRoot),
        taskName,
        task: { id: 'deadbeef', slug: 'demo', workspaceName: '任务的工作区' }
      });
    }
    expect(await fs.readdir(path.join(taskRoot, 'context'))).toEqual(before);
    expect(await fs.readdir(root)).toEqual(['tasks']);
  });

  it('canonicalizes an agent root alias and preserves null workspace names', async () => {
    const { root, taskRoot } = await fixture();
    await writeTask(taskRoot, 'deadbeef', 'demo', null);
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-locate-alias-'));
    const alias = path.join(parent, 'alias');
    await fs.symlink(root, alias);
    expect(await locateTask(alias, 'demo')).toMatchObject({
      agentRoot: await fs.realpath(root), taskRoot: await fs.realpath(taskRoot), task: { workspaceName: null }
    });
  });

  it('rejects loose, arbitrary, archived, and empty selectors', async () => {
    const { root, taskRoot } = await fixture();
    await writeTask(path.join(root, 'archive', 'task-archived-cafebabe'), 'cafebabe', 'archived');
    for (const selector of ['dem', 'dead', 'missing', 'archived', 'cafebabe', taskRoot, '../tasks', '', '   ']) {
      await expect(locateTask(root, selector)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    }
    const emptyRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-locate-empty-'));
    await expect(locateTask(emptyRoot, 'demo')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('ignores non-tasks, incomplete manifests, transient directories, and task symlinks', async () => {
    const { root, taskRoot } = await fixture();
    const tasks = path.join(root, 'tasks');
    await fs.writeFile(path.join(tasks, 'ordinary-file'), 'file');
    await fs.mkdir(path.join(tasks, 'empty-folder'));
    await writeTask(path.join(tasks, 'task-hidden-eeeeeeee.terminating-1'), 'eeeeeeee', 'hidden');
    await fs.mkdir(path.join(tasks, 'broken', 'context'), { recursive: true });
    await fs.writeFile(path.join(tasks, 'broken', 'context', 'manifest.yaml'), 'invalid: [yaml');
    await fs.symlink(taskRoot, path.join(tasks, 'task-alias-eeeeeeee'));
    expect(await locateTask(root, 'demo')).toMatchObject({ taskRoot: await fs.realpath(taskRoot) });
    for (const selector of ['hidden', 'eeeeeeee', 'task-hidden-eeeeeeee.terminating-1', 'task-alias-eeeeeeee']) {
      await expect(locateTask(root, selector)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    }
    await expect(locateTask(root, 'broken')).rejects.toThrow();
  });

  it('rejects tasks-directory and task-entry symlinks escaping the canonical agent root', async () => {
    const { root } = await fixture();
    const external = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-locate-outside-'));
    await writeTask(path.join(external, 'task-external-cafebabe'), 'cafebabe', 'external');
    await fs.symlink(path.join(external, 'task-external-cafebabe'), path.join(root, 'tasks', 'task-external-cafebabe'));
    await expect(locateTask(root, 'task-external-cafebabe')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    const aliasRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-locate-task-alias-'));
    await fs.symlink(external, path.join(aliasRoot, 'tasks'));
    await expect(locateTask(aliasRoot, 'external')).rejects.toMatchObject({
      code: 'CONFIG_ERROR', message: 'Task directory is not contained in this agent root.'
    });
  });

  it('rejects shared id/slug and cross-namespace collisions but permits exact directory selection', async () => {
    const { root, taskName } = await fixture();
    await writeTask(path.join(root, 'tasks', 'task-copy-deadbeef'));
    for (const selector of ['demo', 'deadbeef']) {
      await expect(locateTask(root, selector)).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: `Ambiguous task: ${selector}` });
    }
    expect(await locateTask(root, taskName)).toMatchObject({ taskName });
    await writeTask(path.join(root, 'tasks', 'task-cross-cafebabe'), 'cafebabe', 'deadbeef');
    await expect(locateTask(root, 'deadbeef')).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Ambiguous task: deadbeef' });
  });

  it.each(['tasks-type', 'task-type', 'tasks-canonical', 'task-canonical'])('rejects %s changing after discovery', async (change) => {
    const { root, taskRoot } = await fixture();
    const tasksRoot = path.join(root, 'tasks');
    if (change.endsWith('-type')) {
      const realLstat = fs.lstat;
      vi.spyOn(fs, 'lstat').mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
        const checked = String(args[0]);
        if ((change === 'tasks-type' && checked === tasksRoot) || (change === 'task-type' && checked === taskRoot)) {
          return { isDirectory: () => false } as never;
        }
        return realLstat(...args);
      });
    } else {
      const realRealpath = fs.realpath;
      let tasksReads = 0;
      vi.spyOn(fs, 'realpath').mockImplementation(async (...args: Parameters<typeof fs.realpath>) => {
        const checked = String(args[0]);
        if (checked === tasksRoot && ++tasksReads === 2 && change === 'tasks-canonical') return '/moved/tasks' as never;
        if (checked === taskRoot && change === 'task-canonical') return '/moved/task' as never;
        return realRealpath(...args);
      });
    }
    await expect(locateTask(root, 'demo')).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Task directory changed or is not contained in this agent root.' });
  });

  it('exposes the locate JSON contract through the CLI without implicit task logs', async () => {
    const { root, taskRoot } = await fixture();
    const before = await fs.readdir(path.join(taskRoot, 'context'));
    const stdout: string[] = [];
    const stderr: string[] = [];
    let code = 0;
    await runCli(['node', 'chora', '--root', root, 'locate', 'demo', '--json'], {
      stdout: (s) => stdout.push(s), stderr: (s) => stderr.push(s), setExitCode: (n) => { code = n; }
    });
    expect({ code, stderr }).toEqual({ code: 0, stderr: [] });
    const envelope = JSON.parse(stdout.join('\n'));
    expect(envelope).toMatchObject({ ok: true, command: 'locate', data: { taskRoot: await fs.realpath(taskRoot), schemaVersion: 1 } });
    const schema = JSON.parse(await fs.readFile(path.resolve('docs/json-schemas/locate-result.schema.json'), 'utf8'));
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
    expect(await fs.readdir(path.join(taskRoot, 'context'))).toEqual(before);
  });
});
