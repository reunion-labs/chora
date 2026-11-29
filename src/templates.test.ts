import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import { clearStartFailure, recordStartFailure, renderTaskFiles, taskSurfaceContents } from './templates.js';
import type { ContextSeed, Manifest } from './types.js';

const CREATED_AT = '2026-05-25T00:00:00.000Z';
const VALIDATION_HEADER = '# Validation\n\n| Date | Check | How | Result | Evidence |\n| --- | --- | --- | --- | --- |\n';

function manifestFor(id: string, workspaceName: string | null = null): Manifest {
  return {
    schema_version: 3,
    task: { id, slug: `slug-${id}`, workspace_name: workspaceName, created_at: CREATED_AT },
    defaults: { freshness_window_seconds: 300 },
    repos: {
      'repo-a': {
        source: { canonical: '/tmp/repo-a', value: '/tmp/repo-a', type: 'local_path', preference: 'local-first', git_url: null, local_path: '/tmp/repo-a' },
        cache: '/tmp/cache/repo-a.git',
        path: 'repos/repo-a',
        base_ref: 'main',
        base_ref_resolved_sha: null,
        task_branch: `task/slug-${id}/repo-a/${id}`,
        read_only: false,
        runtime: { checkout: { type: 'full' }, materialization: { type: 'worktree' } },
        fetch: { last_at: null, last_status: 'unknown' }
      }
    }
  };
}

async function render(id: string, seed: ContextSeed = {}, workspaceName: string | null = null) {
  const taskRoot = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'chora-templates-')), `task-${id}`);
  const manifest = manifestFor(id, workspaceName);
  await renderTaskFiles(taskRoot, manifest, seed);
  const read = (file: string) => fs.readFile(path.join(taskRoot, file), 'utf8');
  return { taskRoot, manifest, read, currentTaskPath: path.join(taskRoot, 'context', 'current-task.md') };
}

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`${heading}\n\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = markdown.slice(start + heading.length + 2);
  const next = body.search(/\n\n## /);
  return next === -1 ? body : body.slice(0, next);
}

describe('rendered AGENTS.md', () => {
  it('adds startup steps 6 and 7 and a Record Keeping section between Working Rules and Tooling', async () => {
    const { taskRoot, manifest, read } = await render('agents01');
    const agents = await read('AGENTS.md');

    expect(agents.match(/^## .+$/gm)).toEqual([
      '## Task Identity',
      '## Startup Protocol',
      '## Active Repositories',
      '## Working Rules',
      '## Record Keeping',
      '## Tooling'
    ]);
    expect(section(agents, '## Startup Protocol')).toBe(
      [
        '1. Read `context/current-task.md` and `context/manifest.yaml`.',
        '2. Treat `context/current-task.md` as the current state of the task and keep it current as described in Record Keeping.',
        '3. If a missing fact can be discovered from the repos, explore first.',
        '4. Ask the user only for product intent, acceptance criteria, destructive actions, or other high-impact missing decisions.',
        '5. Keep business commands inside the repository paths listed in Active Repositories.',
        '6. Before changing a repository, read its own `AGENTS.md` or contributor guide and follow its workflow.',
        '7. Read files that an integration keeps under `context/<integration>/`, such as a dispatch handoff; `context/current-task.md` remains the source of current facts.'
      ].join('\n')
    );
    expect(section(agents, '## Record Keeping')).toBe(
      [
        'These rules fix where records go and what shape they take, not how you work.',
        '',
        '- Rewrite sections of `context/current-task.md` in place when facts change instead of appending "Latest ..." sections, and keep it readable in one pass (roughly 200 lines).',
        '- Append history to `context/notes/log.md`, one dated line per event.',
        '- Put conclusions such as designs, investigation reports, and review results in `context/notes/<topic>.md`.',
        '- Record each check as one row in `context/notes/validation.md`: what was checked, how, the result, and the evidence path. Include cross-repo validation and ordering.',
        '- Put raw outputs such as JSON, logs, stderr, and screenshots under `context/evidence/<YYYYMMDD>-<topic>/` and link them from the conclusion.',
        '- `context/runs/` is written by chora; do not add files there.',
        '- Integrations such as bot orchestrators keep their files under `context/<integration>/`.'
      ].join('\n')
    );
    expect(section(agents, '## Working Rules')).not.toContain('validation.md');
    expect(agents).not.toContain('whiteboard');
    expect(agents).toBe(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']);
  });

  it('does not depend on the context seed', async () => {
    const seeded = await render('agents02', { goal: 'Seeded goal', knownFacts: ['fact'], contextText: 'context' });
    const agents = await seeded.read('AGENTS.md');
    expect(agents).toBe(taskSurfaceContents(seeded.taskRoot, seeded.manifest)['AGENTS.md']);
    expect(agents).not.toContain('Seeded goal');
  });
});

describe('rendered current-task.md', () => {
  it('renders the section skeleton with comment placeholders when there is no seed', async () => {
    const { read } = await render('current01', {}, 'Display Name');
    expect(await read('context/current-task.md')).toBe(`# Current Task

## Goal

<!-- What this task must achieve. -->

## Current State

<!-- Rewrite in place as work moves: owner, branches and MRs, what is done, blockers. -->

## Next Step

<!-- The next concrete action for whoever continues. -->

## Open Questions

<!-- Decisions only the user can make. When you can, state an assumption and keep going. -->

## Decisions

<!-- One line per decision: date · decision · reason. -->

## Constraints

- Work only inside this task workspace; business repositories are listed in \`AGENTS.md\`.

## Success Criteria

<!-- How to tell that the task is done. -->

## Expected Output

<!-- What to deliver. -->

## Known Facts

<!-- Confirmed facts, with where they came from. -->

## Background

<!-- Why this task exists. -->

## Task Info

- Created at: ${CREATED_AT}
- Task type: custom
`);
  });

  it('fills every seeded section in place and adds trimmed Additional Context before Task Info', async () => {
    const { read } = await render(
      'current02',
      {
        goal: 'Ship the retry fix',
        background: 'Retries fail on 5xx.',
        successCriteria: ['retries succeed', 'no duplicate writes'],
        knownFacts: ['error rate is 2%'],
        constraints: ['no schema changes'],
        expectedOutput: 'An MR with tests',
        openQuestions: ['Which regions?'],
        taskType: 'bugfix',
        contextText: '\n  pasted context\nsecond line  \n\n'
      },
      'Retry Fix'
    );
    const currentTask = await read('context/current-task.md');
    expect(currentTask.match(/^## .+$/gm)).toEqual([
      '## Goal',
      '## Current State',
      '## Next Step',
      '## Open Questions',
      '## Decisions',
      '## Constraints',
      '## Success Criteria',
      '## Expected Output',
      '## Known Facts',
      '## Background',
      '## Additional Context',
      '## Task Info'
    ]);
    expect(section(currentTask, '## Goal')).toBe('Ship the retry fix');
    expect(section(currentTask, '## Open Questions')).toBe('- Which regions?');
    expect(section(currentTask, '## Constraints')).toBe('- no schema changes');
    expect(section(currentTask, '## Success Criteria')).toBe('- retries succeed\n- no duplicate writes');
    expect(section(currentTask, '## Expected Output')).toBe('An MR with tests');
    expect(section(currentTask, '## Known Facts')).toBe('- error rate is 2%');
    expect(section(currentTask, '## Background')).toBe('Retries fail on 5xx.');
    expect(section(currentTask, '## Additional Context')).toBe('pasted context\nsecond line');
    expect(section(currentTask, '## Task Info')).toBe(`- Created at: ${CREATED_AT}\n- Task type: bugfix\n`);
    expect(currentTask).not.toContain('Workspace name');
    expect(currentTask).not.toContain('repos/');
  });

  it('uses the placeholders for empty seed lists', async () => {
    const { read } = await render('current03', { successCriteria: [], constraints: [], knownFacts: [], openQuestions: [] });
    const currentTask = await read('context/current-task.md');
    expect(section(currentTask, '## Success Criteria')).toBe('<!-- How to tell that the task is done. -->');
    expect(section(currentTask, '## Constraints')).toBe('- Work only inside this task workspace; business repositories are listed in `AGENTS.md`.');
    expect(section(currentTask, '## Known Facts')).toBe('<!-- Confirmed facts, with where they came from. -->');
    expect(section(currentTask, '## Open Questions')).toBe(
      '<!-- Decisions only the user can make. When you can, state an assumption and keep going. -->'
    );
  });
});

describe('rendered context files', () => {
  it('creates a validation table and an empty runs directory but no plan.md, and keeps existing records on re-render', async () => {
    const { taskRoot, manifest, read } = await render('files01', { goal: 'First goal' });
    expect(await fs.readdir(path.join(taskRoot, 'context', 'notes'))).toEqual(['validation.md']);
    expect(await fs.readdir(path.join(taskRoot, 'context', 'runs'))).toEqual([]);
    expect(await read('context/notes/validation.md')).toBe(VALIDATION_HEADER);

    const row = '| 2026-05-25 | unit tests | pnpm test | pass | context/evidence/20260525-tests/ |\n';
    await fs.appendFile(path.join(taskRoot, 'context', 'notes', 'validation.md'), row);
    const currentTask = await read('context/current-task.md');
    await fs.writeFile(path.join(taskRoot, 'AGENTS.md'), 'drifted\n');

    await renderTaskFiles(taskRoot, manifest, { goal: 'Second goal' });
    expect(await read('context/notes/validation.md')).toBe(`${VALIDATION_HEADER}${row}`);
    expect(await read('context/current-task.md')).toBe(currentTask);
    expect(await read('AGENTS.md')).toBe(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']);
    await expect(fs.access(path.join(taskRoot, 'context', 'notes', 'plan.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('rendered repository-free surfaces', () => {
  function noRepoManifest(id: string, workspaceName: string | null = null): Manifest {
    return {
      schema_version: 3,
      task: { id, slug: `slug-${id}`, workspace_name: workspaceName, created_at: CREATED_AT },
      defaults: { freshness_window_seconds: 300 },
      repos: {}
    };
  }

  async function renderNoRepos(id: string, seed: ContextSeed = {}) {
    const taskRoot = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'chora-templates-')), `task-${id}`);
    const manifest = noRepoManifest(id);
    await renderTaskFiles(taskRoot, manifest, seed);
    const read = (file: string) => fs.readFile(path.join(taskRoot, file), 'utf8');
    return { taskRoot, manifest, read };
  }

  it('renders the repository-free AGENTS.md protocol, repository list, and working rules', async () => {
    const { taskRoot, manifest, read } = await renderNoRepos('noagents01');
    const agents = await read('AGENTS.md');
    expect(agents.match(/^## .+$/gm)).toEqual([
      '## Task Identity',
      '## Startup Protocol',
      '## Active Repositories',
      '## Working Rules',
      '## Record Keeping',
      '## Tooling'
    ]);
    expect(section(agents, '## Startup Protocol')).toBe(
      [
        '1. Read `context/current-task.md` and `context/manifest.yaml`.',
        '2. Treat `context/current-task.md` as the current state of the task and keep it current as described in Record Keeping.',
        '3. Look for missing facts in files under `context/` and the task root before asking.',
        '4. Ask the user only for product intent, acceptance criteria, destructive actions, or other high-impact missing decisions.',
        '5. Keep all work products inside this task root; this workspace has no business repositories.',
        '6. Read files that an integration keeps under `context/<integration>/`, such as a dispatch handoff; `context/current-task.md` remains the source of current facts.'
      ].join('\n')
    );
    expect(section(agents, '## Active Repositories')).toBe(
      [
        'None.',
        '',
        'This is a repository-free workspace for Prompt, configuration, and other non-code work. Keep drafts and research under the task root or `context/`; do not invent repositories or run repository commands. Add the first repository with `chora add-repo task-noagents01 --repo <name>` when code changes become necessary.'
      ].join('\n')
    );
    const workingRules = section(agents, '## Working Rules');
    expect(workingRules).toContain('- This workspace has no business repositories. Keep Prompt and configuration drafts, research notes, and configuration under the task root or `context/`.');
    expect(workingRules).toContain('Do not run install, build, test, lint, commit, or push commands against imagined repositories');
    expect(workingRules).toContain('- If code changes become necessary, add the first repository with `chora add-repo task-noagents01 --repo <name>` (or a business selection)');
    expect(workingRules).not.toContain('source of truth for repo paths');
    expect(agents).toBe(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']);
  });

  it('renders the repository-free current-task constraint and cursor rule, and a workspace with only the context folder', async () => {
    const { read } = await renderNoRepos('nocurrent01');
    const currentTask = await read('context/current-task.md');
    expect(section(currentTask, '## Constraints')).toBe(
      '- Work only inside this task workspace; it has no business repositories. Keep Prompt/configuration drafts, research notes, and configuration under the task root or `context/`; do not run repository commands against imagined repositories.'
    );

    const mdc = await read('.cursor/rules/task-context.mdc');
    expect(mdc).toBe(
      '---\nalwaysApply: true\n---\n\nRead `AGENTS.md` and `context/current-task.md` before acting in this task. This task has no business repositories; keep Prompt/configuration drafts, research notes, and configuration under the task root or `context/`. Do not treat infrastructure, cache, archive, or quarantine paths as business code.\n'
    );

    const workspace = JSON.parse(await read('slug-nocurrent01.code-workspace'));
    expect(workspace.folders).toEqual([{ name: 'task-context', path: '.' }]);
    expect(await read('CLAUDE.md')).toBe('@AGENTS.md\n');
  });

  describe('distribution wording', () => {
    afterEach(() => resetDistribution());
    const wording = (text: unknown) => setDistribution({
      plugins: [{ apiVersion: 1, name: 'wording', version: '1.0.0', profile: { identity: { name: 'acme', displayName: 'Acme', packageName: 'acme', legacyNames: [] }, text } } as never]
    });
    const sourceManifest = () => {
      const manifest = manifestFor('worded01');
      manifest.repos['repo-a'].runtime = { checkout: { type: 'full' }, materialization: { type: 'dangerously-cursor-source', cursor_only: true, source_path: '/tmp/repo-a' } };
      return manifest;
    };

    it('words the repository-free surfaces from the profile: one, two or three kinds of work', async () => {
      for (const [artifacts, work, and, slash] of [
        [['Notes'], 'Notes and other non-code work', 'Notes', 'Notes'],
        [['Alpha', 'Beta'], 'Alpha, Beta, and other non-code work', 'Alpha and Beta', 'Alpha/Beta'],
        [['A', 'B', 'C'], 'A, B, C, and other non-code work', 'A, B and C', 'A/B/C']
      ] as const) {
        wording({ nonCodeArtifacts: [...artifacts] });
        const taskRoot = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'chora-templates-')), 'task-worded01');
        await renderTaskFiles(taskRoot, noRepoManifest('worded01'), {});
        const files = {
          'AGENTS.md': await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8'),
          'context/current-task.md': await fs.readFile(path.join(taskRoot, 'context/current-task.md'), 'utf8'),
          '.cursor/rules/task-context.mdc': await fs.readFile(path.join(taskRoot, '.cursor/rules/task-context.mdc'), 'utf8')
        };
        expect(files['AGENTS.md']).toContain(`This is a repository-free workspace for ${work}.`);
        expect(files['AGENTS.md']).toContain(`Keep ${and} drafts, research notes,`);
        expect(files['context/current-task.md']).toContain(`Keep ${slash} drafts, research notes,`);
        expect(files['.cursor/rules/task-context.mdc']).toContain(`keep ${slash} drafts, research notes,`);
      }
    });

    it('words the Cursor-only notice from the profile, and keeps the core default without one', () => {
      wording({ cursorOnlyNotice: 'Cursor only here.' });
      const worded = taskSurfaceContents('/tmp/task-worded01', sourceManifest());
      expect(worded['AGENTS.md']).toContain('\nCursor only here.\n');
      expect(worded['.cursor/rules/task-context.mdc']).toContain('\n\nCursor only here.\n');
      wording(undefined);
      const standard = taskSurfaceContents('/tmp/task-worded01', sourceManifest());
      expect(standard['AGENTS.md']).toContain('\nThis workspace supports Cursor only.\n');
      expect(standard['.cursor/rules/task-context.mdc']).toContain('\n\nThis workspace supports Cursor only.\n');
      expect(taskSurfaceContents('/tmp/task-worded01', noRepoManifest('worded01'))['AGENTS.md']).toContain('workspace for Prompt, configuration, and other non-code work.');
    });
  });

  it('uses a seeded constraint verbatim instead of the repository-free default', async () => {
    const { read } = await renderNoRepos('nocurrent02', { constraints: ['A bespoke constraint.'] });
    expect(section(await read('context/current-task.md'), '## Constraints')).toBe('- A bespoke constraint.');
  });

  it('does not use repository-free wording for a manifest with repositories', async () => {
    const { taskRoot, manifest, read } = await render('agents-norepo-guard');
    const agents = await read('AGENTS.md');
    expect(agents).not.toContain('repository-free workspace');
    expect(agents).not.toContain('imagined repositories');
    expect(agents).toContain('If a missing fact can be discovered from the repos, explore first.');
    const mdc = await read('.cursor/rules/task-context.mdc');
    expect(mdc).toContain('Business repositories are listed in Active Repositories.');
    expect(section(await read('context/current-task.md'), '## Constraints')).toBe(
      '- Work only inside this task workspace; business repositories are listed in `AGENTS.md`.'
    );
    const workspace = JSON.parse(await read('slug-agents-norepo-guard.code-workspace'));
    expect(workspace.folders).toEqual([
      { name: 'task-context', path: '.' },
      { name: 'repo-a', path: 'repos/repo-a' }
    ]);
    expect(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']).toBe(agents);
  });
});

describe('rendered child task surfaces', () => {
  const BASE_SHA = 'a'.repeat(40);

  function childManifest(id: string): Manifest {
    const manifest = manifestFor(id);
    const repo = manifest.repos['repo-a']!;
    manifest.task.parent_id = 'parent01';
    manifest.repos['repo-a'] = { ...repo, base_ref: 'feature/parent', base_ref_resolved_sha: BASE_SHA };
    manifest.repos['repo-b'] = { ...structuredClone(repo), path: 'repos/repo-b', task_branch: `task/slug-${id}/repo-b/${id}` };
    return manifest;
  }

  it('adds a Parent Task section after Task Identity and a Base Commit line to every repository', async () => {
    const taskRoot = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'chora-templates-')), 'task-slug-child01-child01');
    const manifest = childManifest('child01');
    await renderTaskFiles(taskRoot, manifest, {});
    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');

    expect(agents.match(/^## .+$/gm)).toEqual([
      '## Task Identity',
      '## Parent Task',
      '## Startup Protocol',
      '## Active Repositories',
      '## Working Rules',
      '## Record Keeping',
      '## Tooling'
    ]);
    expect(section(agents, '## Task Identity').endsWith('- Current Context: context/current-task.md')).toBe(true);
    expect(section(agents, '## Parent Task')).toBe(
      [
        '- Parent Task ID: parent01',
        "- This is a child task. Each repository's task branch starts at the parent checkout commit listed as Base Commit under Active Repositories; Base Ref names the parent branch it came from, or repeats that commit when the parent checkout was detached. Later parent changes never reach this task.",
        "- Materials copied from the parent are under `context/inherited/`, and `context/inherited/files.json` records what was copied and when. They are snapshots that never sync with the parent; record new conclusions and proposed design changes in this task's `context/notes/`.",
        '- Do not edit the parent task or other child tasks. Inspect the parent read-only with `chora status parent01 --json`.',
        "- Write the delivery summary in `context/result.md`: the problem and fix, each repository's base and fix commit or MR with the integration order, the validation and its evidence, and remaining risks. Keep evidence under `context/` and link it relative to result.md. Hand selected files back with `chora child return task-slug-child01-child01 --path result.md --json` (paths are relative to `context/`); they land in the parent's `context/child-results/task-slug-child01-child01/`. Code reaches the parent only through review and an explicit merge or cherry-pick into the parent branch.",
        '- End this task before its parent: `chora end` refuses a parent that still has active child tasks.'
      ].join('\n')
    );
    expect(agents).toContain(`  - Base Ref: feature/parent\n  - Base Commit: ${BASE_SHA}\n  - Task Branch: task/slug-child01/repo-a/child01\n`);
    expect(agents).toContain('  - Base Ref: main\n  - Base Commit: None\n  - Task Branch: task/slug-child01/repo-b/child01\n');
    expect(agents.match(/Base Commit:/g)).toHaveLength(2);
    expect(agents).toBe(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']);
  });

  it('renders neither the section nor Base Commit lines for a task without a parent', async () => {
    const { read } = await render('child02');
    const agents = await read('AGENTS.md');
    expect(agents).not.toContain('## Parent Task');
    expect(agents).not.toContain('Base Commit');
    expect(agents).not.toContain('child return');
    expect(agents).toContain('  - Base Ref: main\n  - Task Branch: task/slug-child02/repo-a/child02\n');
  });

  it('writes the given recovery line into the failure note instead of the start one', async () => {
    const { taskRoot, currentTaskPath } = await render('child03');
    const original = await fs.readFile(currentTaskPath, 'utf8');
    await expect(recordStartFailure(taskRoot, { code: 'VALIDATION_ERROR', message: 'doctor failed' }, '- A custom recovery line.')).resolves.toBe(true);
    const noted = await fs.readFile(currentTaskPath, 'utf8');
    expect(noted).toMatch(
      /## Current State\n\n<!-- chora:start-failure -->\n- Workspace creation failed at \S+: VALIDATION_ERROR — doctor failed\n- A custom recovery line\.\n<!-- \/chora:start-failure -->\n\n/
    );
    expect(noted).not.toContain('Re-run `chora start`');
    await expect(clearStartFailure(taskRoot)).resolves.toBe(true);
    await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe(original);
  });
});

describe('start failure note', () => {
  const NOTE =
    /^([\s\S]*## Current State\n\n)<!-- chora:start-failure -->\n- Workspace creation failed at (\S+): (\S+) — (.*)\n- Repos may be missing\. Re-run `chora start` with the same slug and repos to resume; this note is removed when start succeeds\.\n<!-- \/chora:start-failure -->\n\n([\s\S]*)$/;

  it('inserts one note right after Current State, replaces an older note, and clearing restores the file', async () => {
    const { taskRoot, currentTaskPath } = await render('note01', { goal: 'Keep this goal' });
    const original = await fs.readFile(currentTaskPath, 'utf8');
    const [head, tail] = original.split('## Current State\n\n');

    const before = Date.now();
    await expect(recordStartFailure(taskRoot, { code: 'GIT_CACHE_ERROR', message: 'fetch failed' })).resolves.toBe(true);
    const first = (await fs.readFile(currentTaskPath, 'utf8')).match(NOTE);
    expect(first).not.toBeNull();
    const [, prefix, failedAt, code, message, rest] = first as RegExpMatchArray;
    expect({ prefix, code, message, rest }).toEqual({
      prefix: `${head}## Current State\n\n`,
      code: 'GIT_CACHE_ERROR',
      message: 'fetch failed',
      rest: tail
    });
    expect(new Date(failedAt).toISOString()).toBe(failedAt);
    expect(Date.parse(failedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(failedAt)).toBeLessThanOrEqual(Date.now());

    await expect(recordStartFailure(taskRoot, { code: 'VALIDATION_ERROR', message: 'second failure' })).resolves.toBe(true);
    const second = await fs.readFile(currentTaskPath, 'utf8');
    expect(second.split('<!-- chora:start-failure -->')).toHaveLength(2);
    expect(second.match(NOTE)?.slice(3, 5)).toEqual(['VALIDATION_ERROR', 'second failure']);
    expect(second).not.toContain('fetch failed');

    await expect(clearStartFailure(taskRoot)).resolves.toBe(true);
    await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe(original);
    await expect(clearStartFailure(taskRoot)).resolves.toBe(false);
    await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe(original);
  });

  it('removes every marked block when clearing and keeps the text the user wrote around them', async () => {
    const { taskRoot, currentTaskPath } = await render('note02');
    await fs.writeFile(
      currentTaskPath,
      [
        '# Current Task',
        '',
        '## Current State',
        '',
        '<!-- chora:start-failure -->',
        '- Workspace creation failed at 2026-05-25T00:00:00.000Z: GIT_CACHE_ERROR — old',
        '<!-- /chora:start-failure -->',
        '',
        'Owner: me',
        '',
        '## Notes',
        '',
        '<!-- chora:start-failure -->',
        '- copied by hand',
        '<!-- /chora:start-failure -->',
        'kept line',
        ''
      ].join('\n')
    );
    await expect(clearStartFailure(taskRoot)).resolves.toBe(true);
    await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe('# Current Task\n\n## Current State\n\nOwner: me\n\n## Notes\n\nkept line\n');
  });

  it('never throws and reports false when current-task.md is missing, has no Current State section, or cannot be written', async () => {
    const missingRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-templates-missing-'));
    await expect(recordStartFailure(missingRoot, { code: 'UNEXPECTED_ERROR', message: 'x' })).resolves.toBe(false);
    await expect(clearStartFailure(missingRoot)).resolves.toBe(false);
    await expect(fs.readdir(missingRoot)).resolves.toEqual([]);

    const { taskRoot, currentTaskPath } = await render('note03');
    for (const content of ['# Old Task Context\n\n## Progress Notes\n\n- note\n', '# Current Task\n\n## Current State\nno blank line\n']) {
      await fs.writeFile(currentTaskPath, content);
      await expect(recordStartFailure(taskRoot, { code: 'UNEXPECTED_ERROR', message: 'x' })).resolves.toBe(false);
      await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe(content);
    }

    const rendered = await render('note04');
    const writable = await fs.readFile(rendered.currentTaskPath, 'utf8');
    await fs.chmod(rendered.currentTaskPath, 0o444);
    try {
      await expect(recordStartFailure(rendered.taskRoot, { code: 'UNEXPECTED_ERROR', message: 'x' })).resolves.toBe(false);
      await expect(fs.readFile(rendered.currentTaskPath, 'utf8')).resolves.toBe(writable);
    } finally {
      await fs.chmod(rendered.currentTaskPath, 0o644);
    }
    await recordStartFailure(rendered.taskRoot, { code: 'UNEXPECTED_ERROR', message: 'x' });
    const noted = await fs.readFile(rendered.currentTaskPath, 'utf8');
    await fs.chmod(rendered.currentTaskPath, 0o444);
    try {
      await expect(clearStartFailure(rendered.taskRoot)).resolves.toBe(false);
      await expect(fs.readFile(rendered.currentTaskPath, 'utf8')).resolves.toBe(noted);
    } finally {
      await fs.chmod(rendered.currentTaskPath, 0o644);
    }
  });
});
