import fs from 'node:fs/promises';
import path from 'node:path';
import { checkoutType, findCheckoutProvider, checkoutProviders } from './checkout-providers.js';
import { ensureDir } from './fsutil.js';
import { repoWorkingPath } from './manifest.js';
import { materializationType } from './materialization.js';
import { normalizePersonalPrompt } from './personal-prompt.js';
import type { ContextSeed, Manifest, ManifestRepo } from './types.js';
import { cliName, cursorOnlyNotice, currentNames, displayName, nonCodeArtifacts } from './distribution.js';
import { storageNames, type StorageNames } from './identity.js';

/** `A, B, and other non-code work`: the kinds of work a repository-free task holds. */
function nonCodeWork(): string {
  const names = nonCodeArtifacts();
  return names.length === 1 ? `${names[0]} and other non-code work` : `${names.join(', ')}, and other non-code work`;
}

/** `A and B` / `A, B and C`. */
function nonCodeAnd(): string {
  const names = nonCodeArtifacts();
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

// Default Constraints line of context/current-task.md. renderTaskFiles keeps it in
// step with whether the manifest lists repositories (see syncDefaultConstraint).
const DEFAULT_CONSTRAINT_WITH_REPOS = '- Work only inside this task workspace; business repositories are listed in `AGENTS.md`.';
function defaultConstraintWithoutRepos(): string {
  return '- Work only inside this task workspace; it has no business repositories. Keep ' + nonCodeArtifacts().join('/') + ' drafts, research notes, and configuration under the task root or `context/`; do not run repository commands against imagined repositories.';
}

function list(items: string[] | undefined, empty: string): string {
  if (!items || items.length === 0) {
    return empty;
  }
  return items.map((item) => `- ${item}`).join('\n');
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function isSourceRepo(repo: ManifestRepo): boolean {
  return materializationType(repo) === 'dangerously-cursor-source';
}

function repoDisplayPath(taskRoot: string, repo: ManifestRepo): string {
  return isSourceRepo(repo) ? repoWorkingPath(taskRoot, repo) : repo.path;
}

function repoRuntimeLines(repo: ManifestRepo): string {
  const runtime = repo.runtime;
  const checkout = checkoutType(repo);
  const businesses = stringArray(runtime.businesses);
  const lines = [
    `  - Checkout: ${checkout}`,
    `  - Materialization: ${materializationType(repo)}`,
    `  - Businesses: ${businesses.length > 0 ? businesses.join(', ') : 'None'}`
  ];
  lines.push(...(findCheckoutProvider(checkout)?.contextLines(repo) ?? []));
  return lines.join('\n');
}

async function writeIfMissing(filePath: string, content: string): Promise<void> {
  try {
    await fs.writeFile(filePath, content, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
}

export function workspaceDisplayName(manifest: Manifest): string {
  return manifest.task.workspace_name || manifest.task.slug;
}

function sanitizeWorkspaceBase(input: string): string {
  return input
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1F]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/\s*-\s*/g, '-')
    .replace(/[. ]+$/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function isAsciiBase(value: string): boolean {
  return !/[^\x20-\x7E]/.test(value);
}

export function workspaceFileName(manifest: Manifest): string {
  const fromName = manifest.task.workspace_name ? sanitizeWorkspaceBase(manifest.task.workspace_name) : '';
  // The .code-workspace file name surfaces in Cursor's title bar, shell commands,
  // and chat-history URIs, so it must stay ASCII. A display name that sanitizes to
  // non-ASCII (e.g. CJK) falls back to the schema-validated, already-ASCII slug.
  const base = fromName && isAsciiBase(fromName) ? fromName : sanitizeWorkspaceBase(manifest.task.slug);
  /* c8 ignore next 5 -- task.slug is validated upstream (taskBranch [A-Za-z0-9._-], non-empty, no leading '-'/'.', no trailing '.'/'.lock'); sanitizeWorkspaceBase on such input is a no-op so this guard only fires if the slug schema drifts. */
  if (!base) {
    throw new Error(
      `workspaceFileName: empty base (slug=${JSON.stringify(manifest.task.slug)}, workspace_name=${JSON.stringify(manifest.task.workspace_name)})`
    );
  }
  return `${base}.code-workspace`;
}

export function codexAppNewThreadUrl(taskRoot: string): string {
  return `codex://threads/new?path=${encodeURIComponent(taskRoot)}`;
}

interface TaskFileContents {
  surfaces: Record<string, string>;
  currentTask: string;
}

function buildTaskFileContents(taskRoot: string, manifest: Manifest, seed: ContextSeed): TaskFileContents {
  const workspaceName = workspaceDisplayName(manifest);
  const workspaceFile = workspaceFileName(manifest);
  const workspacePath = path.join(taskRoot, workspaceFile);
  const noRepos = Object.keys(manifest.repos).length === 0;
  const hasSource = Object.values(manifest.repos).some((repo) => isSourceRepo(repo));
  const cursorOnlyLine = hasSource ? `\n${cursorOnlyNotice()}\n` : '';
  const repoPathRule = hasSource
    ? 'Business code lives in the repository paths listed in Active Repositories.'
    : 'Business code lives only in the repository paths listed in Active Repositories.';
  const repoCommandRule = hasSource
    ? 'Run repo commands with explicit cwd inside the repository paths listed in Active Repositories.'
    : 'Run repo commands with explicit cwd using the paths listed in Active Repositories.';
  const repoOriginRule = hasSource
    ? 'Task-local full checkout repos have Git `origin` pointed at the remote (`git_url`).'
    : 'Each task-local repo has Git `origin` pointed at the remote (`git_url`) when available, so commands from its Active Repositories path target the configured source; a local source can also accelerate materialization.';
  const fullCheckoutRule =
    'Full checkout repos are materialized by `runtime.materialization.type`: worktree is the default, and dangerously-cursor-source uses the registered source path.';

  const parentId = manifest.task.parent_id;
  const repos = Object.entries(manifest.repos)
    .map(
      ([name, repo]) =>
        `- ${name}\n  - Path: ${repoDisplayPath(taskRoot, repo)}\n  - Logical Path: ${repo.path}\n  - Source: ${repo.source.value}\n  - Source Type: ${repo.source.type}\n  - Canonical: ${repo.source.canonical}\n  - Git URL: ${repo.source.git_url || 'None'}\n  - Local Path: ${repo.source.local_path || 'None'}\n  - Base Ref: ${repo.base_ref}\n${parentId ? `  - Base Commit: ${repo.base_ref_resolved_sha || 'None'}\n` : ''}  - Task Branch: ${repo.task_branch}\n  - Read Only: ${repo.read_only}\n${repoRuntimeLines(repo)}`
    )
    .join('\n');
  const providerRules = checkoutProviders()
    .filter((provider) => Object.values(manifest.repos).some((repo) => checkoutType(repo) === provider.type))
    .map((provider) => `- ${provider.agentsRule}\n`)
    .join('');
  const hasWorktree = Object.values(manifest.repos).some(
    (repo) => checkoutType(repo) === 'full' && materializationType(repo) === 'worktree'
  );
  const worktreeRule = hasWorktree
    ? '- Worktree materialized repos use the task mirror as their Git common-dir. Keep normal business work inside the paths listed in Active Repositories and do not prune or rebuild that mirror while the task is active.\n'
    : '';

  const personalPrompt = normalizePersonalPrompt(manifest.task.personal_prompt ?? '');
  const personalPromptSection = personalPrompt
    ? `\n## User Instructions\n\nFollow these standing instructions from the workspace user in everything you do here. They override your default assumptions and habits; only defer to an explicit requirement in the task sections above or in a repository's own instructions.\n\n${personalPrompt}\n\n_Snapshot of the workspace personal prompt captured from \`${cliName()} prompt\` when this workspace was created; it is never refreshed for this task._\n`
    : '';

  const taskDirName = path.basename(taskRoot);
  const parentTaskSection = parentId
    ? `\n## Parent Task

- Parent Task ID: ${parentId}
- This is a child task. Each repository's task branch starts at the parent checkout commit listed as Base Commit under Active Repositories; Base Ref names the parent branch it came from, or repeats that commit when the parent checkout was detached. Later parent changes never reach this task.
- Materials copied from the parent are under \`context/inherited/\`, and \`context/inherited/files.json\` records what was copied and when. They are snapshots that never sync with the parent; record new conclusions and proposed design changes in this task's \`context/notes/\`.
- Do not edit the parent task or other child tasks. Inspect the parent read-only with \`${cliName()} status ${parentId} --json\`.
- Write the delivery summary in \`context/result.md\`: the problem and fix, each repository's base and fix commit or MR with the integration order, the validation and its evidence, and remaining risks. Keep evidence under \`context/\` and link it relative to result.md. Hand selected files back with \`${cliName()} child return ${taskDirName} --path result.md --json\` (paths are relative to \`context/\`); they land in the parent's \`context/child-results/${taskDirName}/\`. Code reaches the parent only through review and an explicit merge or cherry-pick into the parent branch.
- End this task before its parent: \`${cliName()} end\` refuses a parent that still has active child tasks.`
    : '';
  const startupProtocol = noRepos
    ? `1. Read \`context/current-task.md\` and \`context/manifest.yaml\`.
2. Treat \`context/current-task.md\` as the current state of the task and keep it current as described in Record Keeping.
3. Look for missing facts in files under \`context/\` and the task root before asking.
4. Ask the user only for product intent, acceptance criteria, destructive actions, or other high-impact missing decisions.
5. Keep all work products inside this task root; this workspace has no business repositories.
6. Read files that an integration keeps under \`context/<integration>/\`, such as a dispatch handoff; \`context/current-task.md\` remains the source of current facts.`
    : `1. Read \`context/current-task.md\` and \`context/manifest.yaml\`.
2. Treat \`context/current-task.md\` as the current state of the task and keep it current as described in Record Keeping.
3. If a missing fact can be discovered from the repos, explore first.
4. Ask the user only for product intent, acceptance criteria, destructive actions, or other high-impact missing decisions.
5. Keep business commands inside the repository paths listed in Active Repositories.
6. Before changing a repository, read its own \`AGENTS.md\` or contributor guide and follow its workflow.
7. Read files that an integration keeps under \`context/<integration>/\`, such as a dispatch handoff; \`context/current-task.md\` remains the source of current facts.`;
  const activeRepositories = noRepos
    ? `None.

This is a repository-free workspace for ${nonCodeWork()}. Keep drafts and research under the task root or \`context/\`; do not invent repositories or run repository commands. Add the first repository with \`${cliName()} add-repo ${taskDirName} --repo <name>\` when code changes become necessary.`
    : repos;
  const workingRules = noRepos
    ? `- Treat \`context/manifest.yaml\` as the source of truth; it currently records no repositories.
- This workspace has no business repositories. Keep ${nonCodeAnd()} drafts, research notes, and configuration under the task root or \`context/\`.
- Do not run install, build, test, lint, commit, or push commands against imagined repositories; there is no repository in this workspace to receive them.
- If code changes become necessary, add the first repository with \`${cliName()} add-repo ${taskDirName} --repo <name>\` (or a business selection), then keep code work inside the paths it lists under Active Repositories.
- Do not edit \`cache\`, \`archive\`, \`quarantine\`, or other infrastructure paths unless the task explicitly says so.`
    : `- Treat \`context/manifest.yaml\` as the source of truth for repo paths, sources, base refs, and branches.
- ${repoPathRule}
- Do not run install, build, test, lint, commit, or push from the task root.
- ${repoCommandRule}
- ${repoOriginRule}
${providerRules}${worktreeRule}- ${fullCheckoutRule}
- Do not edit \`cache\`, \`archive\`, \`quarantine\`, or other infrastructure paths unless the task explicitly says so.`;

  const agentsMd = `# ${displayName()} Guide

## Task Identity

- Task ID: ${manifest.task.id}
- Task Slug: ${manifest.task.slug}
- Workspace Name: ${workspaceName}
- Task Root: ${taskRoot}
- Manifest: context/manifest.yaml
- Current Context: context/current-task.md
${cursorOnlyLine}${parentTaskSection}

## Startup Protocol

${startupProtocol}

## Active Repositories

${activeRepositories}

## Working Rules

${workingRules}

## Record Keeping

These rules fix where records go and what shape they take, not how you work.

- Rewrite sections of \`context/current-task.md\` in place when facts change instead of appending "Latest ..." sections, and keep it readable in one pass (roughly 200 lines).
- Append history to \`context/notes/log.md\`, one dated line per event.
- Put conclusions such as designs, investigation reports, and review results in \`context/notes/<topic>.md\`.
- Record each check as one row in \`context/notes/validation.md\`: what was checked, how, the result, and the evidence path. Include cross-repo validation and ordering.
- Put raw outputs such as JSON, logs, stderr, and screenshots under \`context/evidence/<YYYYMMDD>-<topic>/\` and link them from the conclusion.
- \`context/runs/\` is written by ${cliName()}; do not add files there.
- Integrations such as bot orchestrators keep their files under \`context/<integration>/\`.

## Tooling

- Use \`${cliName()} status ${path.basename(taskRoot)} --json\` to inspect repo state.
- Use \`${cliName()} doctor ${path.basename(taskRoot)} --json\` to verify workspace health.
- Use \`${cliName()} hooks status --task-id ${manifest.task.id} --json\` to inspect lifecycle Hook runs (dependency readiness is unverified).
- Use \`${cliName()} end ${path.basename(taskRoot)} --dry-run --json\` before teardown.
- From the Cursor Remote-SSH integrated terminal on this host, open the full multi-repo workspace in the connected Cursor with \`${cliName()} open ${path.basename(taskRoot)} --ide cursor --json\`; the CLI verifies the session IPC channel and resolves the canonical workspace path, so do not hand-roll pgrep or rely on a PATH \`cursor\`.
- On a local graphical client with Cursor on PATH, open Cursor with \`cursor --new-window "${workspacePath}"\`.
- Open Codex App with \`open "${codexAppNewThreadUrl(taskRoot)}"\`. Codex App expects the task root path; do not pass the \`.code-workspace\` file.
${personalPromptSection}`;

  const defaultConstraint = noRepos ? defaultConstraintWithoutRepos() : DEFAULT_CONSTRAINT_WITH_REPOS;

  const currentTask = `# Current Task

## Goal

${seed.goal || '<!-- What this task must achieve. -->'}

## Current State

<!-- Rewrite in place as work moves: owner, branches and MRs, what is done, blockers. -->

## Next Step

<!-- The next concrete action for whoever continues. -->

## Open Questions

${list(seed.openQuestions, '<!-- Decisions only the user can make. When you can, state an assumption and keep going. -->')}

## Decisions

<!-- One line per decision: date · decision · reason. -->

## Constraints

${list(seed.constraints, defaultConstraint)}

## Success Criteria

${list(seed.successCriteria, '<!-- How to tell that the task is done. -->')}

## Expected Output

${seed.expectedOutput || '<!-- What to deliver. -->'}

## Known Facts

${list(seed.knownFacts, '<!-- Confirmed facts, with where they came from. -->')}

## Background

${seed.background || '<!-- Why this task exists. -->'}${seed.contextText ? `\n\n## Additional Context\n\n${seed.contextText.trim()}` : ''}

## Task Info

- Created at: ${manifest.task.created_at}
- Task type: ${seed.taskType || 'custom'}
`;

  const cursorRuleIntro = noRepos
    ? 'Read `AGENTS.md` and `context/current-task.md` before acting in this task. This task has no business repositories; keep ' + nonCodeArtifacts().join('/') + ' drafts, research notes, and configuration under the task root or `context/`. Do not treat infrastructure, cache, archive, or quarantine paths as business code.'
    : 'Read `AGENTS.md` and `context/current-task.md` before acting in this task. Business repositories are listed in Active Repositories. Do not treat infrastructure, cache, archive, or quarantine paths as business code.';
  const cursorRule = `---
alwaysApply: true
---

${cursorRuleIntro}${hasSource ? `\n\n${cursorOnlyNotice()}` : ''}
`;

  const workspace = {
    folders: [
      { name: 'task-context', path: '.' },
      ...Object.entries(manifest.repos).map(([name, repo]) => ({ name, path: isSourceRepo(repo) ? repoWorkingPath(taskRoot, repo) : repo.path }))
    ],
    settings: {
      'files.exclude': {
        repos: true,
        archive: true,
        quarantine: true
      },
      'search.exclude': {
        repos: true,
        archive: true,
        quarantine: true,
        '**/node_modules': true,
        '**/dist': true,
        '**/build': true,
        '**/.next': true,
        '**/.turbo': true
      },
      'git.autoRepositoryDetection': 'subFolders'
    }
  };

  return {
    surfaces: {
      'AGENTS.md': agentsMd,
      'CLAUDE.md': '@AGENTS.md\n',
      '.cursor/rules/task-context.mdc': cursorRule,
      [workspaceFile]: `${JSON.stringify(workspace, null, 2)}\n`
    },
    currentTask
  };
}

export function taskSurfaceContents(taskRoot: string, manifest: Manifest): Record<string, string> {
  return buildTaskFileContents(taskRoot, manifest, {}).surfaces;
}

// current-task.md is written once and then belongs to its users, so only the exact
// default Constraints line is swapped when repositories appear or disappear
// (remove-repo of the last repository, restore-repo or add-repo into a
// repository-free workspace). A line a user changed is never touched.
async function syncDefaultConstraint(filePath: string, noRepos: boolean): Promise<void> {
  const from = noRepos ? DEFAULT_CONSTRAINT_WITH_REPOS : defaultConstraintWithoutRepos();
  const to = noRepos ? defaultConstraintWithoutRepos() : DEFAULT_CONSTRAINT_WITH_REPOS;
  const lines = (await fs.readFile(filePath, 'utf8')).split('\n');
  if (lines.filter((line) => line === from).length !== 1) {
    return;
  }
  await fs.writeFile(filePath, lines.map((line) => (line === from ? to : line)).join('\n'));
}

export async function renderTaskFiles(taskRoot: string, manifest: Manifest, seed: ContextSeed): Promise<void> {
  await ensureDir(path.join(taskRoot, 'context', 'notes'));
  await ensureDir(path.join(taskRoot, 'context', 'runs'));
  await ensureDir(path.join(taskRoot, '.cursor', 'rules'));
  const contents = buildTaskFileContents(taskRoot, manifest, seed);
  for (const [file, content] of Object.entries(contents.surfaces)) {
    await fs.writeFile(path.join(taskRoot, file), content);
  }
  const currentTaskPath = path.join(taskRoot, 'context', 'current-task.md');
  await writeIfMissing(currentTaskPath, contents.currentTask);
  await syncDefaultConstraint(currentTaskPath, Object.keys(manifest.repos).length === 0);
  await writeIfMissing(
    path.join(taskRoot, 'context', 'notes', 'validation.md'),
    '# Validation\n\n| Date | Check | How | Result | Evidence |\n| --- | --- | --- | --- | --- |\n'
  );
}

// The block is written with the markers of the agent root's storage slug and read
// with the markers of every slug the product answers to, so a root can be read by
// either name.
function startFailureBlock(): RegExp {
  const slugs = currentNames().slugs.map((slug) => slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`<!-- (?:${slugs}):start-failure -->[\\s\\S]*?<!-- /(?:${slugs}):start-failure -->\n*`, 'g');
}
const CURRENT_STATE_HEADING = '## Current State\n\n';

// A failed start keeps the task directory so the same slug can resume it. The
// note tells whoever opens the workspace that it is incomplete; the markers let
// a later successful start remove exactly this block and nothing the user wrote.
// Neither helper throws: the note must not mask the start error or fail a start.
function startRecoveryLine(): string {
  return `- Repos may be missing. Re-run \`${cliName()} start\` with the same slug and repos to resume; this note is removed when start succeeds.`;
}

export async function recordStartFailure(
  taskRoot: string,
  failure: { code: string; message: string },
  recoveryLine = startRecoveryLine(),
  storage: StorageNames = storageNames(cliName())
): Promise<boolean> {
  const filePath = path.join(taskRoot, 'context', 'current-task.md');
  try {
    const content = (await fs.readFile(filePath, 'utf8')).replace(startFailureBlock(), '');
    const headingIndex = content.indexOf(CURRENT_STATE_HEADING);
    if (headingIndex === -1) {
      return false;
    }
    const insertAt = headingIndex + CURRENT_STATE_HEADING.length;
    const note = [
      storage.startFailureBegin,
      `- Workspace creation failed at ${new Date().toISOString()}: ${failure.code} — ${failure.message}`,
      recoveryLine,
      storage.startFailureEnd,
      '',
      ''
    ].join('\n');
    await fs.writeFile(filePath, `${content.slice(0, insertAt)}${note}${content.slice(insertAt)}`);
    return true;
  } catch {
    return false;
  }
}

export async function clearStartFailure(taskRoot: string): Promise<boolean> {
  const filePath = path.join(taskRoot, 'context', 'current-task.md');
  try {
    const content = await fs.readFile(filePath, 'utf8');
    const block = startFailureBlock();
    if (!block.test(content)) {
      return false;
    }
    await fs.writeFile(filePath, content.replace(startFailureBlock(), ''));
    return true;
  } catch {
    return false;
  }
}
