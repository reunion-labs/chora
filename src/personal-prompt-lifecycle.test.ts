import { readdirSync, readFileSync } from 'node:fs';
import type { PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it, vi } from 'vitest';
import { initRoot } from './init.js';
import { manifestRelativePath, readManifest } from './manifest.js';
import { personalPromptPath, readPersonalPrompt, writePersonalPrompt } from './personal-prompt.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { addReposToTask, doctorTask, endTask, startTask, statusTask } from './task.js';
import { taskSurfaceContents } from './templates.js';

const manifestSchemaPath = path.resolve('docs/json-schemas/manifest.schema.json');

// Result schemas cross-reference each other (e.g. status-result references
// business-registry via relative $ref), so every *.schema.json shares one Ajv
// instance and validators are fetched by file name.
const resultSchemaDir = path.resolve('docs/json-schemas');
const resultAjv = new Ajv2020({ allErrors: true, strict: false });
for (const schemaFile of readdirSync(resultSchemaDir).filter((name) => name.endsWith('.schema.json'))) {
  resultAjv.addSchema(JSON.parse(readFileSync(path.join(resultSchemaDir, schemaFile), 'utf8')), schemaFile);
}

function expectResultSchemaValid(schemaName: string, label: string, value: unknown): void {
  const validate = resultAjv.getSchema(schemaName);
  if (!validate) {
    throw new Error(`${schemaName} is not registered in the shared schema registry`);
  }
  if (!validate(value)) {
    throw new Error(`${schemaName} rejected ${label}: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

const PERSONAL_SECTION_HEADING = '## User Instructions';
const PERSONAL_SECTION_FOOTER =
  '_Snapshot of the workspace personal prompt captured from `chora prompt` when this workspace was created; it is never refreshed for this task._';

async function makeSourceRepo(parent: string, name: string, agentsMd?: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  if (agentsMd !== undefined) {
    await fs.writeFile(path.join(repo, 'AGENTS.md'), agentsMd);
  }
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

async function expectManifestSchemaValid(value: unknown): Promise<void> {
  const schema = JSON.parse(await fs.readFile(manifestSchemaPath, 'utf8'));
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  if (!validate(value)) {
    throw new Error(`manifest.schema.json rejected a runtime sample: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

// The personal prompt lives in the agent root config directory.
function promptFilePath(root: string): string {
  return personalPromptPath(root);
}

describe('personal prompt task lifecycle snapshot', () => {
  it('snapshots the prompt at start and keeps it stable across resume, add-repo, and repair', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pp-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pp-src-'));
    await makeSourceRepo(sources, 'repo-a');
    await makeSourceRepo(sources, 'repo-b');
    await initRoot(root);
    await scanRepos(root, sources, true);
    const lifecycleOptions = { deps: 'off' as const, refreshLocal: false };

    // (b) A task created without a configured prompt renders no section and
    // stores an explicit null snapshot.
    const baseline = await startTask(root, 'pp-baseline', ['repo-a'], {}, lifecycleOptions);
    const baselineRoot = baseline.taskRoot as string;
    const baselineManifest = await readManifest(baselineRoot);
    expect(baseline.task).toMatchObject({ personal_prompt: null });
    expect(baselineManifest.task.personal_prompt).toBeNull();
    const baselineAgents = await fs.readFile(path.join(baselineRoot, 'AGENTS.md'), 'utf8');
    expect(baselineAgents).not.toContain(PERSONAL_SECTION_HEADING);
    expect(baselineAgents).toContain('## Tooling');
    expect(baselineAgents.trimEnd().split('\n').at(-1)).toContain('Codex App');
    expect(baselineAgents).toBe(taskSurfaceContents(baselineRoot, baselineManifest)['AGENTS.md']);
    await expectManifestSchemaValid(baselineManifest);
    expectResultSchemaValid('start-result.schema.json', 'start envelope whose baseline snapshot is null', {
      ok: true,
      command: 'start',
      data: baseline
    });

    // A pre-feature manifest without the field at all stays readable and
    // renders the same section-less AGENTS.md.
    const manifestFile = path.join(baselineRoot, manifestRelativePath);
    const legacyYaml = (await fs.readFile(manifestFile, 'utf8'))
      .split('\n')
      .filter((line) => !/^\s*personal_prompt:/.test(line))
      .join('\n');
    await fs.writeFile(manifestFile, legacyYaml);
    const legacyManifest = await readManifest(baselineRoot);
    expect(legacyManifest.task).not.toHaveProperty('personal_prompt');
    expect(taskSurfaceContents(baselineRoot, legacyManifest)['AGENTS.md']).toBe(baselineAgents);
    await expect((await doctorTask(baselineRoot)).health).toBe('healthy');

    // (a) Configure a multiline CJK prompt with CRLF and surrounding spaces.
    const raw = '\r\n# 个人工作习惯\r\n\r\n1. 回答始终使用中文\r\n2. 先给结论，再讲细节\r\n  ';
    await fs.writeFile(promptFilePath(root), raw);
    const expected = raw.replace(/\r\n/g, '\n').trim();

    const started = await startTask(root, 'prompt-snapshot', ['repo-a'], {}, lifecycleOptions);
    const taskRoot = started.taskRoot as string;
    const manifest = await readManifest(taskRoot);
    expect(manifest.task.personal_prompt).toBe(expected);
    const agentsPath = path.join(taskRoot, 'AGENTS.md');
    const agents = await fs.readFile(agentsPath, 'utf8');
    expect(countOccurrences(agents, PERSONAL_SECTION_HEADING)).toBe(1);
    expect(agents).toContain('## Task Identity');
    expect(agents).toContain('## Tooling');
    expect(agents).toContain('Follow these standing instructions from the workspace user in everything you do here.');
    expect(agents).toContain(expected);
    expect(agents).toContain(PERSONAL_SECTION_FOOTER);
    // The prompt body comes before the snapshot footer.
    expect(agents.indexOf(expected)).toBeLessThan(agents.indexOf(PERSONAL_SECTION_FOOTER));
    expect(agents).toBe(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']);
    await expectManifestSchemaValid(manifest);
    expectResultSchemaValid('start-result.schema.json', 'start envelope carrying the prompt snapshot', {
      ok: true,
      command: 'start',
      data: started
    });

    // The snapshot projects through every command that returns data.task.
    expect(started.task).toMatchObject({ personal_prompt: expected });
    const snapshotStatus = await statusTask(taskRoot);
    expect(snapshotStatus.task).toMatchObject({ personal_prompt: expected });
    expectResultSchemaValid('status-result.schema.json', 'status envelope carrying the snapshot', {
      ok: true,
      command: 'status',
      data: snapshotStatus
    });
    const endPlan = await endTask(root, taskRoot, false);
    expect(endPlan).toMatchObject({ dryRun: true, task: { personal_prompt: expected } });
    expectResultSchemaValid('end-result.schema.json', 'end dry-run envelope carrying the snapshot', {
      ok: true,
      command: 'end',
      data: endPlan
    });
    const healthyDoctor = await doctorTask(taskRoot);
    expect(healthyDoctor.task).toMatchObject({ personal_prompt: expected });
    expectResultSchemaValid('doctor-result.schema.json', 'healthy doctor assessment with the snapshot', healthyDoctor);

    // (c) Changing the workspace prompt then resuming keeps the old snapshot and
    // never injects a second section.
    const updated = '## 新的工作区习惯\n根目录配置文件已更新';
    await fs.writeFile(promptFilePath(root), `${updated}\n`);
    const resumed = await startTask(root, 'prompt-snapshot', ['repo-a'], {}, lifecycleOptions);
    expect(resumed.resumed).toBe(true);
    expectResultSchemaValid('start-result.schema.json', 'resumed start envelope still carrying the original snapshot', {
      ok: true,
      command: 'start',
      data: resumed
    });
    const resumedManifest = await readManifest(taskRoot);
    expect(resumedManifest.task.personal_prompt).toBe(expected);
    const resumedAgents = await fs.readFile(agentsPath, 'utf8');
    expect(resumedAgents).toBe(agents);
    expect(countOccurrences(resumedAgents, PERSONAL_SECTION_HEADING)).toBe(1);
    expect(resumedAgents).not.toContain('新的工作区习惯');

    // (d) add-repo re-renders surfaces from the manifest without duplication.
    const added = await addReposToTask(root, taskRoot, ['repo-b'], {}, lifecycleOptions);
    expect(added.addedRepos).toEqual(['repo-b']);
    expect(added.task).toMatchObject({ personal_prompt: expected });
    expectResultSchemaValid('add-repo-result.schema.json', 'add-repo envelope carrying the snapshot', {
      ok: true,
      command: 'add-repo',
      data: added
    });
    const addedManifest = await readManifest(taskRoot);
    const addedAgents = await fs.readFile(agentsPath, 'utf8');
    expect(countOccurrences(addedAgents, PERSONAL_SECTION_HEADING)).toBe(1);
    expect(addedAgents).toContain('- repo-b');
    expect(addedAgents).toContain(expected);
    expect(addedAgents).toContain(PERSONAL_SECTION_FOOTER);
    expect(addedAgents).toBe(taskSurfaceContents(taskRoot, addedManifest)['AGENTS.md']);
    await expect((await doctorTask(taskRoot)).health).toBe('healthy');

    // (e) Manual AGENTS.md edits are content drift; repair restores the
    // snapshot-derived content and repeated repairs are no-ops.
    await fs.appendFile(agentsPath, '\nmanual noise that must not survive\n');
    const drifted = await doctorTask(taskRoot);
    expect(drifted.health).toBe('degraded');
    expect(drifted.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ check: 'file:AGENTS.md', ok: false, state: 'repairable', actual: 'content-drift' })
      ])
    );
    const repaired = await doctorTask(taskRoot, { repair: 'execute' });
    expect(repaired.ok).toBe(true);
    expect(repaired.health).toBe('healthy');
    expect(repaired.repair).toMatchObject({
      mode: 'execute',
      actions: expect.arrayContaining([
        expect.objectContaining({ check: 'file:AGENTS.md', status: 'applied' })
      ])
    });
    expectResultSchemaValid('doctor-result.schema.json', 'doctor repair execute report', repaired);
    const restoredAgents = await fs.readFile(agentsPath, 'utf8');
    expect(restoredAgents).toBe(addedAgents);
    expect(countOccurrences(restoredAgents, PERSONAL_SECTION_HEADING)).toBe(1);
    const repeat = await doctorTask(taskRoot, { repair: 'execute' });
    expect(repeat.ok).toBe(true);
    expect(repeat.repair).toMatchObject({ actions: [] });

    // (f) Clearing the workspace config only affects later, brand-new tasks.
    await fs.rm(promptFilePath(root), { force: true });
    const later = await startTask(root, 'after-clear', ['repo-a'], {}, lifecycleOptions);
    const laterRoot = later.taskRoot as string;
    const laterManifest = await readManifest(laterRoot);
    expect(laterManifest.task.personal_prompt).toBeNull();
    const laterAgents = await fs.readFile(path.join(laterRoot, 'AGENTS.md'), 'utf8');
    expect(laterAgents).not.toContain(PERSONAL_SECTION_HEADING);
    // The older task keeps its snapshot section byte-for-byte.
    expect(await fs.readFile(agentsPath, 'utf8')).toBe(restoredAgents);
  }, 90_000);

  it('never modifies a business repo AGENTS.md while generating the workspace AGENTS.md', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pp-biz-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pp-biz-src-'));
    const businessAgents = '# Business Repo Guide\n\n业务仓库自己的说明，必须原样保留。\n';
    const source = await makeSourceRepo(sources, 'repo-c', businessAgents);
    await initRoot(root);
    await scanRepos(root, sources, true);

    await fs.writeFile(promptFilePath(root), 'workspace-level personal habit\n');
    const started = await startTask(root, 'business-agents', ['repo-c'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;

    // Generated workspace guide exists with the personal section...
    const workspaceAgents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');
    expect(countOccurrences(workspaceAgents, PERSONAL_SECTION_HEADING)).toBe(1);
    expect(workspaceAgents).toContain('workspace-level personal habit');

    // ...while the business repo's own AGENTS.md is byte-identical to source.
    const businessPath = path.join(taskRoot, 'repos', 'repo-c', 'AGENTS.md');
    await expect(fs.readFile(businessPath, 'utf8')).resolves.toBe(businessAgents);
    expect(await fs.readFile(path.join(source, 'AGENTS.md'), 'utf8')).toBe(businessAgents);
    expect(businessAgents).not.toContain(PERSONAL_SECTION_HEADING);
  }, 60_000);

  it('never persists a null/empty snapshot when start races a prompt write parked at rename', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pp-race-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pp-race-src-'));
    await makeSourceRepo(sources, 'repo-a');
    await initRoot(root);
    await scanRepos(root, sources, true);

    const promptA = '# 习惯 A\n- 完整的旧内容，多行 A\n- 第二行 A';
    const promptB = '# 习惯 B\n- 完整的新内容，多行 B\n- 第二行 B';
    await writePersonalPrompt(root, promptA);
    const filePath = promptFilePath(root);
    const configDir = path.dirname(filePath);

    // Park writePersonalPrompt(root, B) after its temp file is fully written
    // but before the atomic rename; every other rename (manifest/surfaces)
    // passes straight through, so startTask can run to completion.
    let enterResolve!: (tmpPath: string) => void;
    let release!: () => void;
    const entered = new Promise<string>((resolve) => {
      enterResolve = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath: PathLike, newPath: PathLike) => {
      if (String(newPath) === filePath) {
        enterResolve(String(oldPath));
        await released;
      }
      return originalRename(oldPath, newPath);
    });

    let writeFailure: unknown;
    const writing = writePersonalPrompt(root, promptB).catch((error: unknown) => {
      writeFailure = error;
    });
    try {
      const tmpPath = await entered;
      // The swap is parked: target still holds complete A and a complete temp
      // file for B is present.
      await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(`${promptA}\n`);
      await expect(fs.readFile(tmpPath, 'utf8')).resolves.toBe(`${promptB}\n`);

      const started = await startTask(
        root,
        'race-prompt-snapshot',
        ['repo-a'],
        {},
        { deps: 'off', refreshLocal: false }
      );
      const raceTaskRoot = started.taskRoot as string;
      const manifest = await readManifest(raceTaskRoot);
      const snapshot = manifest.task.personal_prompt;

      // The snapshot must be one complete prompt, never null or empty.
      expect(snapshot === promptA || snapshot === promptB).toBe(true);
      expect(snapshot).not.toBeNull();
      expect(typeof snapshot === 'string' && snapshot.length).toBeGreaterThan(0);
      expect([promptA.length, promptB.length]).toContain(snapshot?.length);
      expect(started.task).toMatchObject({ personal_prompt: snapshot });

      // With the rename deterministically parked, start observes the old value.
      expect(snapshot).toBe(promptA);

      // The generated guide carries exactly one complete User Instructions
      // section derived from that snapshot.
      const agents = await fs.readFile(path.join(raceTaskRoot, 'AGENTS.md'), 'utf8');
      expect(countOccurrences(agents, PERSONAL_SECTION_HEADING)).toBe(1);
      expect(agents).toContain(snapshot);
      expect(agents).toContain(PERSONAL_SECTION_FOOTER);
      expect(agents.indexOf(snapshot ?? '')).toBeLessThan(agents.indexOf(PERSONAL_SECTION_FOOTER));
      expect(agents).not.toContain(snapshot === promptA ? promptB : promptA);
      expect(agents).toBe(taskSurfaceContents(raceTaskRoot, manifest)['AGENTS.md']);
      await expectManifestSchemaValid(manifest);

      release();
    } finally {
      release();
      renameSpy.mockRestore();
    }
    await writing;
    expect(writeFailure).toBeUndefined();

    // Once released the new prompt lands whole and no temp file remains.
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(`${promptB}\n`);
    await expect(readPersonalPrompt(root)).resolves.toMatchObject({ configured: true, prompt: promptB });
    expect(
      (await fs.readdir(configDir)).filter((name) => name.startsWith('personal-prompt.md.tmp-'))
    ).toEqual([]);
  }, 90_000);
});
