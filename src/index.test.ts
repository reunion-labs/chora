import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sourceBackendDeprecation } from './config.js';
import { createProgram, runCli as runCliEntrypoint } from './index.js';
import { readBusinessRegistry, writeBusinessRegistry } from './business.js';
import { readManifest, writeManifest } from './manifest.js';
import { readRegistry } from './registry.js';
import { git } from './shell.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Chora CLI Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

async function runCli(
  args: string[],
  options: { stdin?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const originalEnv = { ...process.env };
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  Object.assign(process.env, options.env || {});
  try {
    await runCliEntrypoint(['node', 'chora', ...args], {
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
      stdin: Readable.from([options.stdin || '']),
      setExitCode: (value) => {
        exitCode = value;
      }
    });
    return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
  } finally {
    process.env = originalEnv;
  }
}

async function makeFakeBin(dir: string, name: string, body: string): Promise<void> {
  const file = path.join(dir, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
  await fs.chmod(file, 0o755);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('chora CLI entrypoint', () => {
  it('exposes only 2.0 backends and rejects clone inputs and retired commands', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));

    const defaultShow = await runCli(['--root', root, '--json', 'config', 'show']);
    expect(JSON.parse(defaultShow.stdout)).toMatchObject({
      ok: true,
      command: 'config show',
      data: {
        configPath: path.join(root, '.chora', 'config.yaml'),
        config: {
          schema_version: 2,
          workspace: { repo_backend: 'worktree' }
        }
      }
    });

    const setClone = await runCli(['--root', root, '--json', 'config', 'set', 'repo-backend', 'clone']);
    expect(setClone.exitCode).toBe(1);
    expect(JSON.parse(setClone.stderr)).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR', details: { repo_backend: 'clone' } }
    });

    const initialized = await runCli(['--root', await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-')), '--json', 'init', '--repo-backend', 'clone']);
    expect(initialized.exitCode).toBe(1);
    expect(JSON.parse(initialized.stderr)).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR', details: { repo_backend: 'clone' } }
    });

    const startRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-src-'));
    await makeSourceRepo(sources, 'repo-a');
    await expect(runCli(['--root', startRoot, '--json', 'init'])).resolves.toMatchObject({ exitCode: 0 });
    await expect(runCli(['--root', startRoot, '--json', 'repo', 'scan', sources, '--write'])).resolves.toMatchObject({ exitCode: 0 });
    const started = await runCli(['--root', startRoot, '--json', 'start', 'cli-backend', '--repo', 'repo-a', '--repo-backend', 'clone']);
    expect(started.exitCode).toBe(1);
    expect(JSON.parse(started.stderr)).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR', details: { repo_backend: 'clone' } }
    });
    const validStart = await runCli([
      '--root',
      startRoot,
      '--json',
      'start',
      'cli-backend-valid',
      '--repo',
      'repo-a',
      '--no-refresh-local'
    ]);
    expect(validStart.exitCode).toBe(0);
    const validTask = path.basename(JSON.parse(validStart.stdout).data.taskRoot as string);

    const badKey = await runCli(['--root', root, '--json', 'config', 'set', 'unknown', 'clone']);
    expect(badKey.exitCode).toBe(1);
    expect(badKey.stderr).toContain('Unsupported config key');
    const badValue = await runCli(['--root', root, '--json', 'config', 'set', 'repo-backend', 'mirror']);
    expect(badValue.exitCode).toBe(1);
    expect(badValue.stderr).toContain('Invalid repo backend value');

    const addClone = await runCli([
      '--root',
      startRoot,
      '--json',
      'add-repo',
      validTask,
      '--repo',
      'repo-a',
      '--repo-backend',
      'clone'
    ]);
    expect(addClone.exitCode).toBe(1);
    expect(JSON.parse(addClone.stderr)).toMatchObject({
      error: { code: 'VALIDATION_ERROR', details: { repo_backend: 'clone' } }
    });

    const commandSurface = createProgram();
    expect(commandSurface.commands.map((command) => command.name())).not.toEqual(
      expect.arrayContaining(['migrate-to-worktree', 'seal'])
    );
    const listCommand = commandSurface.commands.find((command) => command.name() === 'ls');
    expect(listCommand).toBeDefined();
    expect(listCommand?.options.map((option) => option.long)).not.toContain('--legacy-clone');
  }, 60_000);

  it('runs the primary task and cache commands with JSON output and logs', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-src-'));
    const logDir = path.join(root, 'command-log');
    const contextFile = path.join(root, 'context.txt');
    await fs.writeFile(contextFile, 'file context\n');
    const repoA = await makeSourceRepo(sources, 'repo-a');
    git(['checkout', '-b', 'feature/base-ref'], repoA);
    await fs.writeFile(path.join(repoA, 'feature.txt'), 'feature base\n');
    git(['add', '.'], repoA);
    git(['commit', '-m', 'feature base'], repoA);
    const featureSha = git(['rev-parse', 'HEAD'], repoA).stdout.trim();
    git(['checkout', 'main'], repoA);

    await expect(runCli(['--root', root, '--json', '--log-dir', logDir, 'init'])).resolves.toMatchObject({ exitCode: 0 });
    await expect(fs.readFile(path.join(logDir, 'command-result.json'), 'utf8')).resolves.toContain('"command": "init"');

    const scan = await runCli(['--root', root, '--json', 'repo', 'scan', sources, '--write']);
    expect(JSON.parse(scan.stdout)).toMatchObject({ ok: true, command: 'repo scan' });
    const minimal = await runCli(['--root', root, '--json', 'start', 'minimal', '--repo', 'repo-a']);
    expect(JSON.parse(minimal.stdout)).toMatchObject({ ok: true, command: 'start' });
    const minimalData = JSON.parse(minimal.stdout).data;
    const minimalTaskRoot = minimalData.taskRoot as string;
    expect(minimalData.task.workspace_name).toBeNull();
    expect(minimalData.workspaceFile).toBe('minimal.code-workspace');
    expect(minimalData.workspacePath).toBe(path.join(minimalTaskRoot, 'minimal.code-workspace'));
    await expect(readManifest(minimalTaskRoot)).resolves.toMatchObject({ task: { workspace_name: null } });
    const minimalWorkspace = JSON.parse(await fs.readFile(path.join(minimalTaskRoot, 'minimal.code-workspace'), 'utf8'));
    expect(minimalWorkspace.name).toBeUndefined();
    await expect(fs.readFile(path.join(minimalTaskRoot, 'AGENTS.md'), 'utf8')).resolves.toContain(
      'Workspace Name: minimal'
    );
    const minimalCurrentTask = await fs.readFile(path.join(minimalTaskRoot, 'context', 'current-task.md'), 'utf8');
    expect(minimalCurrentTask).toContain(`## Task Info\n\n- Created at: ${minimalData.task.created_at}\n- Task type: custom\n`);
    expect(minimalCurrentTask).not.toContain('Workspace name');

    const started = await runCli([
      '--root',
      root,
      '--json',
      'start',
      'cli-demo',
      '--repo',
      'repo-a',
      '--base-ref',
      'repo-a=feature/base-ref',
      '--workspace-name',
      'CLI Demo Workspace',
      '--goal',
      'goal',
      '--background',
      'background',
      '--success-criteria',
      'criterion',
      '--known-fact',
      'fact',
      '--constraint',
      'constraint',
      '--expected-output',
      'output',
      '--open-question',
      'question',
      '--context-file',
      contextFile,
      '--context-stdin',
      '--task-type',
      'investigation'
    ], { stdin: 'stdin context\n' });
    const startedData = JSON.parse(started.stdout).data;
    const taskRoot = startedData.taskRoot as string;
    const taskName = path.basename(taskRoot);
    expect(startedData.task.workspace_name).toBe('CLI Demo Workspace');
    expect(startedData.workspaceFile).toBe('CLI Demo Workspace.code-workspace');
    expect(startedData.workspacePath).toBe(path.join(taskRoot, 'CLI Demo Workspace.code-workspace'));
    const workspace = JSON.parse(await fs.readFile(path.join(taskRoot, 'CLI Demo Workspace.code-workspace'), 'utf8'));
    expect(workspace.name).toBeUndefined();
    const manifest = await readManifest(taskRoot);
    expect(manifest.repos['repo-a'].base_ref).toBe('feature/base-ref');
    expect(manifest.repos['repo-a'].base_ref_resolved_sha).toBe(featureSha);
    expect(git(['rev-parse', 'HEAD'], path.join(taskRoot, 'repos', 'repo-a')).stdout.trim()).toBe(featureSha);
    await expect(fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8')).resolves.toContain('Workspace Name: CLI Demo Workspace');
    const demoCurrentTask = await fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8');
    expect(demoCurrentTask).toContain(
      '## Background\n\nbackground\n\n## Additional Context\n\nfile context\nstdin context\n\n## Task Info\n'
    );
    expect(demoCurrentTask).toContain('- Task type: investigation\n');
    expect(demoCurrentTask).not.toContain('Workspace name');
    const runsDir = path.join(taskRoot, 'context', 'runs');
    const runEntries = await fs.readdir(runsDir);
    expect(runEntries.some((entry) => entry.startsWith('chora-start-'))).toBe(true);
    expect(runEntries).toContain('index.jsonl');

    const list = await runCli(['--root', root, '--json', 'ls']);
    expect(list).toMatchObject({ exitCode: 0 });
    const listedTask = JSON.parse(list.stdout).data.find((task: Record<string, unknown>) => task.name === taskName);
    expect(listedTask).toMatchObject({
      workspaceFile: 'CLI Demo Workspace.code-workspace',
      workspacePath: path.join(taskRoot, 'CLI Demo Workspace.code-workspace')
    });
    await expect(runCli(['--root', root, '--json', 'status', taskName])).resolves.toMatchObject({ exitCode: 0 });
    await expect(runCli(['--root', root, '--json', 'doctor', taskName])).resolves.toMatchObject({ exitCode: 0 });
    await expect(runCli(['--root', root, '--json', 'end', taskName, '--dry-run'])).resolves.toMatchObject({ exitCode: 0 });
    // Read-only commands never write into the task.
    expect((await fs.readdir(runsDir)).sort()).toEqual([...runEntries].sort());
    await expect(runCli(['--root', root, '--json', 'cache', 'inspect'])).resolves.toMatchObject({ exitCode: 0 });
    await expect(runCli(['--root', root, '--json', 'cache', 'gc'])).resolves.toMatchObject({ exitCode: 0 });
    await expect(runCli(['--root', root, '--json', 'cache', 'fetch', 'repo-a'])).resolves.toMatchObject({ exitCode: 0 });
    await expect(runCli(['--root', root, '--json', 'cache', 'rebuild', 'repo-a'])).resolves.toMatchObject({ exitCode: 1 });

  });

  it('initializes repo registrations from a repo dir and supports explicit repo add modes', async () => {
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-src-'));
    const repoA = await makeSourceRepo(sources, 'repo-a');
    const repoB = await makeSourceRepo(sources, 'repo-b');
    const repoC = await makeSourceRepo(sources, 'repo-c');
    await fs.mkdir(path.join(sources, 'not-a-repo'));
    await makeSourceRepo(path.join(sources, 'not-a-repo'), 'nested-repo');

    const allRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const scanned = await runCli(['--root', allRoot, '--json', 'repo', 'scan', sources]);
    expect(JSON.parse(scanned.stdout)).toMatchObject({
      ok: true,
      command: 'repo scan',
      data: {
        scanned: {
          'repo-a': { local_path: repoA },
          'repo-b': { local_path: repoB },
          'repo-c': { local_path: repoC }
        }
      }
    });
    expect(JSON.parse(scanned.stdout).data.scanned).not.toHaveProperty('nested-repo');

    const allInit = await runCli(['--root', allRoot, '--json', 'init', '--repo-dir', sources]);
    expect(allInit.exitCode).toBe(0);
    expect(JSON.parse(allInit.stdout)).toMatchObject({
      ok: true,
      command: 'init',
      data: {
        repoBackend: 'worktree',
        registeredRepos: ['repo-a', 'repo-b', 'repo-c']
      }
    });
    const configShow = await runCli(['--root', allRoot, '--json', 'config', 'show']);
    expect(JSON.parse(configShow.stdout)).toMatchObject({
      ok: true,
      command: 'config show',
      data: {
        config: {
          schema_version: 2,
          workspace: { repo_backend: 'worktree' }
        }
      }
    });
    const configSet = await runCli(['--root', allRoot, '--json', 'config', 'set', 'repo-backend', 'dangerously-cursor-source']);
    expect(JSON.parse(configSet.stdout)).toMatchObject({
      ok: true,
      command: 'config set',
      data: {
        config: {
          workspace: { repo_backend: 'dangerously-cursor-source' }
        }
      }
    });
    const badConfigKey = await runCli(['--root', allRoot, '--json', 'config', 'set', 'unknown', 'clone']);
    expect(badConfigKey.exitCode).toBe(1);
    expect(JSON.parse(badConfigKey.stderr)).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        details: { key: 'unknown' }
      }
    });
    const badConfigValue = await runCli(['--root', allRoot, '--json', 'config', 'set', 'repo-backend', 'bad-backend']);
    expect(badConfigValue.exitCode).toBe(1);
    expect(JSON.parse(badConfigValue.stderr)).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        details: { repo_backend: 'bad-backend' }
      }
    });
    await expect(readRegistry(allRoot)).resolves.toMatchObject({
      repos: {
        'repo-a': { local_path: repoA, base_ref: 'main', source_preference: 'local-first', read_only: false },
        'repo-b': { local_path: repoB, base_ref: 'main', source_preference: 'local-first', read_only: false },
        'repo-c': { local_path: repoC, base_ref: 'main', source_preference: 'local-first', read_only: false }
      }
    });
    expect((await readRegistry(allRoot)).repos).not.toHaveProperty('nested-repo');

    const subsetRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const subsetInit = await runCli([
      '--root',
      subsetRoot,
      '--json',
      'init',
      '--repo-dir',
      sources,
      '--repo',
      'repo-c',
      '--repo',
      'repo-a'
    ]);
    expect(subsetInit.exitCode).toBe(0);
    expect(JSON.parse(subsetInit.stdout)).toMatchObject({
      ok: true,
      command: 'init',
      data: {
        repoBackend: 'worktree',
        registeredRepos: ['repo-a', 'repo-c']
      }
    });
    await expect(readRegistry(subsetRoot)).resolves.toMatchObject({
      repos: {
        'repo-a': { local_path: repoA },
        'repo-c': { local_path: repoC }
      }
    });
    expect((await readRegistry(subsetRoot)).repos).not.toHaveProperty('repo-b');

    const sourceBackendRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const sourceBackendInit = await runCli([
      '--root',
      sourceBackendRoot,
      '--json',
      'init',
      '--repo-backend',
      'dangerously-cursor-source'
    ]);
    expect(JSON.parse(sourceBackendInit.stdout)).toMatchObject({
      ok: true,
      command: 'init',
      data: {
        repoBackend: 'dangerously-cursor-source'
      }
    });

    const explicitBackendSources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-source-backend-src-'));
    const explicitSourceA = await makeSourceRepo(explicitBackendSources, 'repo-a');
    const explicitSourceB = await makeSourceRepo(explicitBackendSources, 'repo-b');
    const explicitBackendRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    await runCli(['--root', explicitBackendRoot, '--json', 'init', '--repo-dir', explicitBackendSources]);
    const explicitStart = await runCli([
      '--root',
      explicitBackendRoot,
      '--json',
      'start',
      'explicit-source',
      '--repo',
      'repo-a',
      '--repo-backend',
      'dangerously-cursor-source',
      '--deps',
      'off'
    ]);
    expect(explicitStart.exitCode).toBe(0);
    const explicitStartData = JSON.parse(explicitStart.stdout).data;
    const explicitTaskRoot = explicitStartData.taskRoot as string;
    const explicitManifest = await readManifest(explicitTaskRoot);
    expect(explicitManifest.repos['repo-a'].runtime.materialization).toMatchObject({
      type: 'dangerously-cursor-source',
      cursor_only: true,
      source_path: explicitSourceA
    });
    await expect(fs.access(path.join(explicitTaskRoot, 'repos', 'repo-a'))).rejects.toMatchObject({ code: 'ENOENT' });

    const explicitAddRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    await runCli(['--root', explicitAddRoot, '--json', 'init', '--repo-dir', explicitBackendSources]);
    const worktreeStart = await runCli([
      '--root',
      explicitAddRoot,
      '--json',
      'start',
      'mixed-explicit',
      '--repo',
      'repo-a',
      '--deps',
      'off'
    ]);
    expect(worktreeStart.exitCode).toBe(0);
    const mixedTaskRoot = JSON.parse(worktreeStart.stdout).data.taskRoot as string;
    const explicitAdd = await runCli([
      '--root',
      explicitAddRoot,
      '--json',
      'add-repo',
      path.basename(mixedTaskRoot),
      '--repo',
      'repo-b',
      '--repo-backend',
      'dangerously-cursor-source',
      '--deps',
      'off'
    ]);
    expect(explicitAdd.exitCode).toBe(0);
    const mixedManifest = await readManifest(mixedTaskRoot);
    expect(mixedManifest.repos['repo-a'].runtime.materialization).toEqual({ type: 'worktree' });
    expect(mixedManifest.repos['repo-b'].runtime.materialization).toMatchObject({
      type: 'dangerously-cursor-source',
      cursor_only: true,
      source_path: explicitSourceB
    });
    const mixedWorkspace = JSON.parse(await fs.readFile(path.join(mixedTaskRoot, 'mixed-explicit.code-workspace'), 'utf8'));
    expect(mixedWorkspace.folders).toEqual([
      { name: 'task-context', path: '.' },
      { name: 'repo-a', path: 'repos/repo-a' },
      { name: 'repo-b', path: explicitSourceB }
    ]);

    const missingInit = await runCli(['--root', subsetRoot, '--json', 'init', '--repo-dir', sources, '--repo', 'missing-repo']);
    expect(missingInit.exitCode).toBe(1);
    expect(JSON.parse(missingInit.stderr)).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        details: {
          missingRepos: ['missing-repo'],
          scannedRepos: ['repo-a', 'repo-b', 'repo-c']
        }
      }
    });

    const addRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    await runCli(['--root', addRoot, '--json', 'init']);
    const autoLocal = await makeSourceRepo(sources, 'auto-local');
    git(['remote', 'add', 'origin', 'https://example.test/auto-local.git'], autoLocal);

    const localOnly = await runCli(['--root', addRoot, '--json', 'repo', 'add', 'local-only', '--local-path', autoLocal]);
    expect(localOnly.exitCode).toBe(0);
    expect(JSON.parse(localOnly.stdout)).toMatchObject({
      ok: true,
      command: 'repo add',
      data: {
        repo: 'local-only',
        entry: {
          local_path: autoLocal,
          git_url: 'https://example.test/auto-local.git',
          base_ref: 'main',
          source_preference: 'local-first',
          read_only: false
        }
      }
    });

    const gitOnly = await runCli([
      '--root',
      addRoot,
      '--json',
      'repo',
      'add',
      'git-only',
      '--git-url',
      'https://example.test/git-only.git',
      '--base-ref',
      'master'
    ]);
    expect(gitOnly.exitCode).toBe(0);
    expect(JSON.parse(gitOnly.stdout)).toMatchObject({
      data: {
        entry: {
          git_url: 'https://example.test/git-only.git',
          base_ref: 'master',
          source_preference: 'local-first',
          read_only: false
        }
      }
    });

    const mixed = await runCli([
      '--root',
      addRoot,
      '--json',
      'repo',
      'add',
      'mixed',
      '--local-path',
      repoA,
      '--git-url',
      'https://example.test/mixed.git',
      '--source-preference',
      'git-url-first',
      '--read-only'
    ]);
    expect(mixed.exitCode).toBe(0);
    expect(JSON.parse(mixed.stdout)).toMatchObject({
      data: {
        entry: {
          local_path: repoA,
          git_url: 'https://example.test/mixed.git',
          base_ref: 'main',
          source_preference: 'git-url-first',
          read_only: true
        }
      }
    });

    const invalidLocalPath = path.join(sources, 'missing-local');
    const invalidLocal = await runCli(['--root', addRoot, '--json', 'repo', 'add', 'bad-local', '--local-path', invalidLocalPath]);
    expect(invalidLocal.exitCode).toBe(1);
    expect(JSON.parse(invalidLocal.stderr)).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        details: {
          repo: 'bad-local',
          local_path: invalidLocalPath
        }
      }
    });

    const fallbackGit = await runCli([
      '--root',
      addRoot,
      '--json',
      'repo',
      'add',
      'fallback-git',
      '--local-path',
      invalidLocalPath,
      '--git-url',
      'https://example.test/fallback.git'
    ]);
    expect(fallbackGit.exitCode).toBe(0);
    expect(JSON.parse(fallbackGit.stdout)).toMatchObject({
      data: {
        entry: {
          local_path: invalidLocalPath,
          git_url: 'https://example.test/fallback.git',
          source_preference: 'local-first',
          read_only: false
        }
      }
    });
  });

  it('starts from explicit business repo CLI selections', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-src-'));
    await makeSourceRepo(sources, 'gateway_app');
    await makeSourceRepo(sources, 'service_api');
    await expect(runCli(['--root', root, '--json', 'init'])).resolves.toMatchObject({ exitCode: 0 });
    await expect(runCli(['--root', root, '--json', 'repo', 'scan', sources, '--write'])).resolves.toMatchObject({
      exitCode: 0
    });
    await expect(
      runCli(['--root', root, '--json', 'business', 'add', 'webapp', '--repo', 'gateway_app', '--checkout', 'full'])
    ).resolves.toMatchObject({ exitCode: 0 });
    await expect(
      runCli(['--root', root, '--json', 'business', 'add', 'webapp', '--repo', 'service_api', '--checkout', 'full'])
    ).resolves.toMatchObject({ exitCode: 0 });
    await expect(
      runCli(['--root', root, '--json', 'business', 'add', 'ops', '--repo', 'service_api', '--checkout', 'full'])
    ).resolves.toMatchObject({ exitCode: 0 });

    const selected = await runCli([
      '--root',
      root,
      '--json',
      'start',
      'cli-business-subset',
      '--business-repo',
      'webapp/service_api',
      '--no-refresh-local'
    ]);
    expect(selected.exitCode).toBe(0);
    const selectedData = JSON.parse(selected.stdout).data;
    expect(selectedData).toMatchObject({
      businesses: ['webapp'],
      businessRepoSelections: ['webapp/service_api'],
      repos: ['service_api'],
      repoSelections: [{ repo: 'service_api', businesses: ['webapp'], checkout: { type: 'full' } }]
    });
    await expect(readManifest(selectedData.taskRoot as string)).resolves.toMatchObject({
      repos: {
        service_api: {
          runtime: {
            businesses: ['webapp'],
            checkout: { type: 'full' }
          }
        }
      }
    });
    expect(Object.keys((await readManifest(selectedData.taskRoot as string)).repos)).toEqual(['service_api']);

    const allAndPair = await runCli([
      '--root',
      root,
      '--json',
      'start',
      'cli-business-all-plus-pair',
      '--business-all',
      'webapp',
      '--business-repo',
      'ops/service_api',
      '--no-refresh-local'
    ]);
    expect(allAndPair.exitCode).toBe(0);
    expect(JSON.parse(allAndPair.stdout).data).toMatchObject({
      businesses: ['webapp', 'ops'],
      businessRepoSelections: ['webapp/gateway_app', 'webapp/service_api', 'ops/service_api'],
      repos: ['gateway_app', 'service_api'],
      repoSelections: [
        { repo: 'gateway_app', businesses: ['webapp'], checkout: { type: 'full' } },
        { repo: 'service_api', businesses: ['webapp', 'ops'], checkout: { type: 'full' } }
      ]
    });

    const badFormat = await runCli([
      '--root',
      root,
      '--json',
      'start',
      'bad-business-repo',
      '--business-repo',
      'webapp/service_api/extra'
    ]);
    expect(badFormat.exitCode).toBe(1);
    expect(JSON.parse(badFormat.stderr)).toMatchObject({
      ok: false,
      command: 'start',
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid --business-repo value.',
        details: { businessRepo: 'webapp/service_api/extra' }
      }
    });

    const missingBusiness = await runCli([
      '--root',
      root,
      '--json',
      'start',
      'missing-business',
      '--business-repo',
      'missing/service_api'
    ]);
    expect(missingBusiness.exitCode).toBe(3);
    expect(JSON.parse(missingBusiness.stderr)).toMatchObject({
      ok: false,
      command: 'start',
      error: {
        code: 'CONFIG_ERROR',
        details: { business: 'missing' }
      }
    });

    const missingBusinessRepo = await runCli([
      '--root',
      root,
      '--json',
      'start',
      'missing-business-repo',
      '--business-repo',
      'webapp/missing_repo'
    ]);
    expect(missingBusinessRepo.exitCode).toBe(3);
    expect(JSON.parse(missingBusinessRepo.stderr)).toMatchObject({
      ok: false,
      command: 'start',
      error: {
        code: 'CONFIG_ERROR',
        details: { business: 'webapp', repo: 'missing_repo' }
      }
    });

    // A selection that expands to nothing (a business without repos) is still an error;
    // only the absence of any selection creates a repository-free workspace.
    const businessRegistry = await readBusinessRegistry(root);
    businessRegistry.businesses['hollow-business'] = { repos: {} };
    await writeBusinessRegistry(root, businessRegistry);
    const emptySelection = await runCli(['--root', root, '--json', 'start', 'empty-business-selection', '--business-all', 'hollow-business']);
    expect(emptySelection.exitCode).toBe(3);
    expect(JSON.parse(emptySelection.stderr)).toMatchObject({
      ok: false,
      command: 'start',
      error: {
        code: 'CONFIG_ERROR',
        message: 'The repository selection expanded to no repositories.'
      }
    });

    const implicitNoRepos = await runCli(['--root', root, '--json', 'start', 'implicit-no-repos']);
    expect(implicitNoRepos.exitCode).toBe(0);
    expect(JSON.parse(implicitNoRepos.stdout).data).toMatchObject({ resumed: false, repos: [], dependencies: { status: 'removed' } });
  });

  it('honors --no-refresh-local on start and refreshes by default otherwise', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-src-'));
    await makeSourceRepo(sources, 'repo-a');
    await runCli(['--root', root, '--json', 'init', '--repo-dir', sources]);

    const skipped = await runCli(['--root', root, '--json', 'start', 'no-refresh', '--repo', 'repo-a', '--no-refresh-local']);
    expect(skipped.exitCode).toBe(0);
    expect(JSON.parse(skipped.stdout).data.localRefresh).toEqual({ enabled: false, repos: [] });

    const refreshed = await runCli(['--root', root, '--json', 'start', 'with-refresh', '--repo', 'repo-a']);
    expect(refreshed.exitCode).toBe(0);
    const refreshData = JSON.parse(refreshed.stdout).data.localRefresh;
    expect(refreshData.enabled).toBe(true);
    // makeSourceRepo creates a worktree without an upstream, so refresh skips
    // non-destructively with a structured reason rather than mutating the worktree.
    expect(refreshData.repos).toEqual([
      expect.objectContaining({ repo: 'repo-a', status: 'skipped', reason: 'no-upstream' })
    ]);
  });

  it('batches local pull and mirror refresh through repo pull', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const upstreams = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-upstream-'));
    const workdirs = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-local-'));
    const alphaUpstream = path.join(upstreams, 'alpha.git');
    await fs.mkdir(alphaUpstream, { recursive: true });
    git(['init', '--bare', '-b', 'main', alphaUpstream]);
    const alphaLocal = path.join(workdirs, 'alpha');
    git(['clone', alphaUpstream, alphaLocal]);
    git(['config', 'user.email', 'test@example.local'], alphaLocal);
    git(['config', 'user.name', 'Chora Repo Pull CLI'], alphaLocal);
    await fs.writeFile(path.join(alphaLocal, 'README.md'), '# alpha\n');
    git(['add', '.'], alphaLocal);
    git(['commit', '-m', 'init'], alphaLocal);
    git(['push', 'origin', 'main'], alphaLocal);

    await runCli(['--root', root, '--json', 'init']);
    await runCli(['--root', root, '--json', 'repo', 'add', 'alpha', '--local-path', alphaLocal]);

    const pulled = await runCli(['--root', root, '--json', 'repo', 'pull']);
    expect(pulled.exitCode).toBe(0);
    const payload = JSON.parse(pulled.stdout);
    expect(payload).toMatchObject({ ok: true, command: 'repo pull' });
    expect(payload.data.repos[0]).toMatchObject({
      repo: 'alpha',
      localPull: { status: 'pulled', branch: 'main', upstream: 'origin/main' },
      mirrorFetch: { status: 'initialized', error: null }
    });
    expect(payload.data.summary).toMatchObject({ total: 1, localPulled: 1, mirrorFetched: 1 });

    const missing = await runCli(['--root', root, '--json', 'repo', 'pull', 'nope']);
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stderr)).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        details: { missingRepos: ['nope'], availableRepos: ['alpha'] }
      }
    });
  });

  it('prints plain output and formats expected CLI validation failures', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-src-'));
    await makeSourceRepo(sources, 'repo-a');
    await runCli(['--root', root, 'init']);

    const initRepoWithoutDir = await runCli(['--root', root, '--json', 'init', '--repo', 'repo-a']);
    expect(initRepoWithoutDir.exitCode).toBe(1);
    expect(JSON.parse(initRepoWithoutDir.stderr)).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect(initRepoWithoutDir.stderr).toContain('--repo requires --repo-dir during init');

    const plainScan = await runCli(['--root', root, 'repo', 'scan', sources]);
    expect(plainScan.stdout).toContain('"repo-a"');
    await expect(runCli(['--root', root, '--json', 'repo', 'scan', sources, '--write'])).resolves.toMatchObject({
      exitCode: 0
    });

    const repoAddMissingSource = await runCli(['--root', root, '--json', 'repo', 'add', 'empty-source']);
    expect(repoAddMissingSource.exitCode).toBe(1);
    expect(JSON.parse(repoAddMissingSource.stderr)).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect(repoAddMissingSource.stderr).toContain('Repo add requires --local-path, --git-url, or both');

    const repoAddBadPreference = await runCli([
      '--root',
      root,
      '--json',
      'repo',
      'add',
      'bad-preference',
      '--git-url',
      'https://example.test/bad.git',
      '--source-preference',
      'remote-first'
    ]);
    expect(repoAddBadPreference.exitCode).toBe(1);
    expect(JSON.parse(repoAddBadPreference.stderr)).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect(repoAddBadPreference.stderr).toContain('Invalid --source-preference value');

    const missingDir = await runCli(['--root', root, '--json', 'repo', 'scan', path.join(sources, 'missing')]);
    expect(missingDir.exitCode).toBe(1);
    expect(missingDir.stderr).toContain('Scan directory does not exist');

    const endConflict = await runCli(['--root', root, '--json', 'end', 'missing-task', '--dry-run', '--execute']);
    expect(endConflict.exitCode).toBe(1);
    expect(endConflict.stderr).toContain('--dry-run and --execute cannot be used together');

    const badBaseRef = await runCli(['--root', root, '--json', 'start', 'bad-base-ref', '--repo', 'repo-a', '--base-ref', 'repo-a']);
    expect(badBaseRef.exitCode).toBe(1);
    expect(JSON.parse(badBaseRef.stderr)).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect(badBaseRef.stderr).toContain('Invalid --base-ref value');

    const unknownBaseRef = await runCli([
      '--root',
      root,
      '--json',
      'start',
      'unknown-base-ref',
      '--repo',
      'repo-a',
      '--base-ref',
      'repo-b=main'
    ]);
    expect(unknownBaseRef.exitCode).toBe(1);
    expect(JSON.parse(unknownBaseRef.stderr)).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect(unknownBaseRef.stderr).toContain('Base ref override references repos that are not in this task');

    const duplicateBaseRef = await runCli([
      '--root',
      root,
      '--json',
      'start',
      'duplicate-base-ref',
      '--repo',
      'repo-a',
      '--base-ref',
      'repo-a=main',
      '--base-ref',
      'repo-a=release'
    ]);
    expect(duplicateBaseRef.exitCode).toBe(1);
    expect(JSON.parse(duplicateBaseRef.stderr)).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect(duplicateBaseRef.stderr).toContain('Duplicate --base-ref value');

    const doctorFailure = await runCli(['--root', root, 'doctor', 'missing-task']);
    expect(doctorFailure.exitCode).toBe(3);
    expect(doctorFailure.stderr).toContain('CONFIG_ERROR: Task not found');
  });

  it('uses the default runtime and reports unhealthy doctor results', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-src-'));
    await makeSourceRepo(sources, 'repo-a');
    await runCli(['--root', root, '--json', 'init']);
    await runCli(['--root', root, '--json', 'repo', 'scan', sources, '--write']);
    const started = await runCli(['--root', root, '--json', 'start', 'bad-doctor', '--repo', 'repo-a']);
    const taskRoot = JSON.parse(started.stdout).data.taskRoot as string;
    git(['config', '--worktree', 'core.hooksPath', path.join(taskRoot, 'wrong-hooks')], path.join(taskRoot, 'repos', 'repo-a'));

    const badDoctor = await runCli(['--root', root, '--json', 'doctor', path.basename(taskRoot)]);
    expect(badDoctor.exitCode).toBe(1);
    expect(badDoctor.stderr).toContain('Task doctor failed');

    const originalExitCode = process.exitCode;
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.exitCode = undefined;
    try {
      await runCliEntrypoint(['node', 'chora', '--root', root, '--json', 'ls']);
      expect(stdout).toHaveBeenCalled();
      stdout.mockClear();
      await runCliEntrypoint(['node', 'chora', '--root', root, '--json', 'acceptance', 'create', 'other']);
      expect(process.exitCode).toBe(1);
      expect(stderr).toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      process.exitCode = originalExitCode;
    }
  });

  it('wraps unexpected command logging failures', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));

    const result = await runCli(['--root', root, '--json', 'start', 'missing-context', '--repo', 'repo-a', '--context-file', path.join(root, 'missing.txt')]);

    expect(result.exitCode).toBe(5);
    expect(result.stderr).toContain('UNEXPECTED_ERROR');
  });

  it('rejects empty and unsafe task arguments and warns when command-log writes fail', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    await runCli(['--root', root, '--json', 'init']);

    const emptyTask = await runCli(['--root', root, '--json', 'status', '']);
    expect(emptyTask.exitCode).toBe(3);
    expect(emptyTask.stderr).toContain('Task argument is required');

    const shortTask = await runCli(['--root', root, '--json', 'status', 'ab']);
    expect(shortTask.exitCode).toBe(3);
    expect(shortTask.stderr).toContain('Task not found: ab');

    const separatorTask = await runCli(['--root', root, '--json', 'status', 'foo/bar']);
    expect(separatorTask.exitCode).toBe(3);
    expect(separatorTask.stderr).toContain('Task not found: foo/bar');

    const logFile = path.join(root, 'command-log-file');
    await fs.writeFile(logFile, 'not a directory');
    const logFailure = await runCli(['--root', root, '--json', '--log-dir', logFile, 'ls']);
    expect(logFailure.exitCode).toBe(0);
    expect(logFailure.stderr).toContain('warning: failed to write command log for ls');
    const lsPayload = JSON.parse(logFailure.stdout);
    expect(lsPayload).toMatchObject({ ok: true, command: 'ls' });

    const unlockMissing = await runCli(['--root', root, '--json', 'cache', 'unlock', 'never-locked']);
    expect(unlockMissing.exitCode).toBe(0);
    expect(JSON.parse(unlockMissing.stdout).data).toMatchObject({ removed: false, reason: 'no-lock' });

    const liveLock = path.join(root, 'cache', 'locks', 'cli-live.lock');
    await fs.mkdir(liveLock, { recursive: true });
    await fs.writeFile(path.join(liveLock, 'owner'), `${process.pid}\n${new Date().toISOString()}\n`);
    const aliveRefuse = await runCli(['--root', root, '--json', 'cache', 'unlock', 'cli-live']);
    expect(aliveRefuse.exitCode).toBe(1);
    expect(JSON.parse(aliveRefuse.stderr)).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR' }
    });
    const forced = await runCli(['--root', root, '--json', 'cache', 'unlock', 'cli-live', '--force']);
    expect(forced.exitCode).toBe(0);
    expect(JSON.parse(forced.stdout).data).toMatchObject({ removed: true, forced: true });
  });

  it('creates and evaluates the acceptance fixture without real external agents', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-root-'));
    const bin = path.join(root, 'bin');
    await runCli(['--root', root, '--json', 'init']);
    await makeFakeBin(
      bin,
      'codex',
      'out=""; while [[ $# -gt 0 ]]; do if [[ "$1" == "-o" ]]; then out="$2"; shift 2; else shift; fi; done; [[ -n "$out" ]] && printf "%s\\n" "{\\"entry_request\\":\\"gateway_app gateway logid SMOKE-SSR-042\\",\\"chain\\":[\\"gateway_app gateway\\",\\"web_ssr_app ssr\\",\\"activity_api page schema SCHEMA_CONFIG_MISSING\\",\\"client_app csr fallback\\"],\\"root_cause\\":\\"BFF page schema config missing caused SCHEMA_CONFIG_MISSING\\",\\"user_visible_behavior\\":\\"client_app CSR fallback\\",\\"evidence\\":[\\"gateway_app/logs/access.log\\",\\"web_ssr_app/logs/ssr.log\\",\\"activity_api/logs/api.log\\",\\"client_app/logs/client.log\\"],\\"confidence\\":\\"high\\"}" > "$out"; echo codex-ok'
    );
    await makeFakeBin(
      bin,
      'cursor-agent',
      'printf "%s\\n" "{\\"entry_request\\":\\"gateway_app gateway logid SMOKE-SSR-042\\",\\"chain\\":[\\"gateway_app gateway\\",\\"web_ssr_app ssr\\",\\"activity_api page schema SCHEMA_CONFIG_MISSING\\",\\"client_app csr fallback\\"],\\"root_cause\\":\\"BFF page schema config missing caused SCHEMA_CONFIG_MISSING\\",\\"user_visible_behavior\\":\\"client_app CSR fallback\\",\\"evidence\\":[\\"gateway_app/logs/access.log\\",\\"web_ssr_app/logs/ssr.log\\",\\"activity_api/logs/api.log\\",\\"client_app/logs/client.log\\"],\\"confidence\\":\\"high\\"}"'
    );

    const created = await runCli(['--root', root, '--json', 'acceptance', 'create', 'log-chain']);
    const createdData = JSON.parse(created.stdout).data;
    const taskRoot = createdData.taskRoot as string;
    const taskName = path.basename(taskRoot);
    expect(createdData.acceptanceRoot).toBe(path.join(root, '.chora', 'acceptance', 'log-chain-smoke'));
    expect(taskRoot).toContain(path.join(root, '.chora', 'acceptance', 'log-chain-smoke', 'tasks'));
    await expect(readRegistry(root)).resolves.toEqual({ repos: {} });
    const codexRun = path.join(root, 'codex-run');
    const cursorRun = path.join(root, 'cursor-run');

    await expect(
      runCli(['--root', root, '--json', 'acceptance', 'run', taskRoot, '--surface', 'codex', '--output-dir', codexRun], {
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` }
      })
    ).resolves.toMatchObject({ exitCode: 0 });
    await expect(runCli(['--root', root, '--json', 'acceptance', 'evaluate', codexRun])).resolves.toMatchObject({ exitCode: 0 });
    await expect(
      runCli(['--root', root, '--json', 'acceptance', 'run', taskName, '--surface', 'cursor-cli', '--output-dir', cursorRun], {
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` }
      })
    ).resolves.toMatchObject({ exitCode: 3 });
    await expect(
      runCli(['--root', root, '--json', 'acceptance', 'run', taskRoot, '--surface', 'cursor-cli', '--output-dir', cursorRun], {
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` }
      })
    ).resolves.toMatchObject({ exitCode: 0 });

    const badScenario = await runCli(['--root', root, '--json', 'acceptance', 'create', 'other']);
    expect(badScenario.exitCode).toBe(1);
    expect(badScenario.stderr).toContain('Only log-chain acceptance scenario is supported');

    const badSurface = await runCli(['--root', root, '--json', 'acceptance', 'run', taskRoot, '--surface', 'browser']);
    expect(badSurface.exitCode).toBe(1);
    expect(badSurface.stderr).toContain('--surface must be codex or cursor-cli');
  });

  it('installs the bundled skill through skill install', async () => {
    const dryRun = await runCli([
      '--json',
      'skill',
      'install',
      '/tmp/example-skills/chora',
      '--dry-run'
    ]);
    expect(dryRun.exitCode).toBe(0);
    expect(JSON.parse(dryRun.stdout)).toMatchObject({
      ok: true,
      command: 'skill install',
      data: {
        dryRun: true,
        installed: false,
        source: '/tmp/example-skills/chora',
        skill: 'chora',
        command: [
          process.execPath,
          path.join(repoRoot, 'node_modules', 'skills', 'bin', 'cli.mjs'),
          'add',
          '/tmp/example-skills/chora',
          '--skill',
          'chora',
          '--agent',
          'codex',
          'cursor',
          'claude-code',
          '--yes',
          '--global'
        ]
      }
    });

    const bundledSource = await runCli(['--json', 'skill', 'install', '--dry-run']);
    expect(bundledSource.exitCode).toBe(0);
    expect(JSON.parse(bundledSource.stdout)).toMatchObject({
      ok: true,
      command: 'skill install',
      data: {
        dryRun: true,
        installed: false,
        source: path.join(repoRoot, 'skills', 'chora'),
        skill: 'chora'
      }
    });

    const projectSource = await runCli([
      '--json',
      'skill',
      'install',
      '/tmp/example-skills/chora',
      '--agent',
      'codex',
      '--project',
      '--dry-run'
    ]);
    expect(projectSource.exitCode).toBe(0);
    expect(JSON.parse(projectSource.stdout)).toMatchObject({
      data: {
        command: [
          process.execPath,
          path.join(repoRoot, 'node_modules', 'skills', 'bin', 'cli.mjs'),
          'add',
          '/tmp/example-skills/chora',
          '--skill',
          'chora',
          '--agent',
          'codex',
          '--yes'
        ]
      }
    });
  });

  it('updates the bundled skill through skill update', async () => {
    const defaultUpdate = await runCli(['--json', 'skill', 'update', '--dry-run']);
    expect(defaultUpdate.exitCode).toBe(0);
    expect(JSON.parse(defaultUpdate.stdout)).toMatchObject({
      ok: true,
      command: 'skill update',
      data: {
        dryRun: true,
        updated: false,
        skill: 'chora',
        command: [
          process.execPath,
          path.join(repoRoot, 'node_modules', 'skills', 'bin', 'cli.mjs'),
          'add',
          path.join(repoRoot, 'skills', 'chora'),
          '--skill',
          'chora',
          '--agent',
          'codex',
          'cursor',
          'claude-code',
          '--yes',
          '--global'
        ]
      }
    });

    const namedUpdate = await runCli(['--json', 'skill', 'update', 'missing-chora-test-skill', '--dry-run']);
    expect(namedUpdate.exitCode).toBe(1);
    expect(JSON.parse(namedUpdate.stderr)).toMatchObject({
      ok: false,
      command: 'skill update',
      error: {
        code: 'VALIDATION_ERROR',
        message: 'No installed skill matched the update request.'
      }
    });

    const projectUpdate = await runCli(['--json', 'skill', 'update', '--project', '--dry-run']);
    expect(projectUpdate.exitCode).toBe(0);
    expect(JSON.parse(projectUpdate.stdout)).toMatchObject({
      data: {
        command: [
          process.execPath,
          path.join(repoRoot, 'node_modules', 'skills', 'bin', 'cli.mjs'),
          'add',
          path.join(repoRoot, 'skills', 'chora'),
          '--skill',
          'chora',
          '--agent',
          'codex',
          'cursor',
          'claude-code',
          '--yes',
        ]
      }
    });
  });

  it('opens a task workspace in a terminal and validates the mode option', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-cli-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-cli-src-'));
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-cli-cfg-'));
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-cli-bin-'));
    await makeSourceRepo(sources, 'repo-a');
    // A fake terminal that records its invocation instead of opening a GUI.
    const marker = path.join(binDir, 'invoked.txt');
    await makeFakeBin(binDir, 'gnome-terminal', `printf '%s\\n' "$@" > ${JSON.stringify(marker)}`);
    await makeFakeBin(binDir, 'claude', 'exit 0');

    const openEnv = {
      CHORA_CONFIG_HOME: configDir,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      // The CI/test host may itself run over SSH; clear the remote-runtime signals
      // so the local-launch guard does not refuse in a legitimately local test.
      SSH_CONNECTION: '',
      SSH_CLIENT: '',
      SSH_TTY: ''
    };

    await expect(runCli(['--root', root, '--json', 'init'])).resolves.toMatchObject({ exitCode: 0 });
    await expect(runCli(['--root', root, '--json', 'repo', 'scan', sources, '--write'])).resolves.toMatchObject({
      exitCode: 0
    });
    const started = await runCli(['--root', root, '--json', 'start', 'demo', '--repo', 'repo-a', '--no-refresh-local']);
    expect(started.exitCode).toBe(0);
    const taskRoot = JSON.parse(started.stdout).data.taskRoot as string;

    // Dry-run returns the plan without spawning, including safe argv.
    const plan = await runCli(
      ['--root', root, '--json', 'open', 'demo', '--dry-run', '--terminal', 'gnome-terminal', '--agent', 'cc'],
      { env: openEnv }
    );
    expect(plan.exitCode).toBe(0);
    const planData = JSON.parse(plan.stdout).data;
    expect(planData.launchMode).toBe('agent');
    expect(planData.agent.id).toBe('claude');
    expect(planData.dryRun).toBe(true);
    expect(planData.launched).toBe(false);
    expect(planData.taskRoot).toBe(taskRoot);
    // open must NOT write into the workspace: no implicit context/runs log.
    const runsDir = path.join(taskRoot, 'context', 'runs');
    const runDirsBefore = await fs.readdir(runsDir).catch(() => [] as string[]);
    expect(runDirsBefore.some((entry) => entry.startsWith('chora-open-'))).toBe(false);

    // An explicit --log-dir still captures the envelope on request.
    const explicitLogDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'chora-open-log-')), 'log');
    const logged = await runCli(
      ['--root', root, '--json', '--log-dir', explicitLogDir, 'open', 'demo', '--dry-run', '--terminal', 'gnome-terminal'],
      { env: openEnv }
    );
    expect(logged.exitCode).toBe(0);
    await expect(fs.readFile(path.join(explicitLogDir, 'command-result.json'), 'utf8')).resolves.toContain('"command": "open"');
    // Still no implicit workspace log after the explicit-log-dir run.
    const runDirsAfter = await fs.readdir(runsDir).catch(() => [] as string[]);
    expect(runDirsAfter.some((entry) => entry.startsWith('chora-open-'))).toBe(false);

    // Real (non-dry-run) launch spawns the fake terminal detached; poll for the marker.
    const launched = await runCli(
      ['--root', root, '--json', 'open', 'demo', '--terminal', 'gnome-terminal'],
      { env: openEnv }
    );
    expect(launched.exitCode).toBe(0);
    expect(JSON.parse(launched.stdout).data.launched).toBe(true);
    let recorded = '';
    for (let attempt = 0; attempt < 50 && !recorded; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      recorded = await fs.readFile(marker, 'utf8').catch(() => '');
    }
    expect(recorded).toContain(`--working-directory=${taskRoot}`);

    // Invalid --mode is rejected before any launch work.
    const badMode = await runCli(['--root', root, '--json', 'open', 'demo', '--mode', 'split'], { env: openEnv });
    expect(badMode.exitCode).toBe(1);
    expect(JSON.parse(badMode.stderr)).toMatchObject({
      ok: false,
      command: 'open',
      error: { code: 'VALIDATION_ERROR', message: 'Invalid --mode value.' }
    });
  });

  it('opens a task in cmux through the built-in imperative launcher', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cmux-cli-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cmux-cli-src-'));
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cmux-cli-cfg-'));
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cmux-cli-bin-'));
    await makeSourceRepo(sources, 'repo-a');
    await makeFakeBin(binDir, 'claude', 'exit 0');

    const openEnv = {
      CHORA_CONFIG_HOME: configDir,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      SSH_CONNECTION: '',
      SSH_CLIENT: '',
      SSH_TTY: ''
    };

    await expect(runCli(['--root', root, '--json', 'init'])).resolves.toMatchObject({ exitCode: 0 });
    await expect(runCli(['--root', root, '--json', 'repo', 'scan', sources, '--write'])).resolves.toMatchObject({
      exitCode: 0
    });
    const started = await runCli(['--root', root, '--json', 'start', 'demo', '--repo', 'repo-a', '--no-refresh-local']);
    expect(started.exitCode).toBe(0);
    const taskRoot = JSON.parse(started.stdout).data.taskRoot as string;
    const workspaceName = path.basename(taskRoot);

    // A fake `cmux` whose workspace list starts empty, so the launcher must create
    // the workspace named after the task before focusing and running in it. This
    // exercises the real default cmux runner (no injected runner).
    const stateFile = path.join(binDir, 'cmux-state.txt');
    const runMarker = path.join(binDir, 'cmux-run.txt');
    await makeFakeBin(
      binDir,
      'cmux',
      [
        // Drop the leading global --json so positional matching is stable.
        'if [ "$1" = "--json" ]; then shift; fi',
        'if [ "$1" = "server" ]; then echo \'{"value":{"running":true}}\'; exit 0; fi',
        'if [ "$1" = "workspace" ] && [ "$2" = "list" ]; then',
        `  if [ -f ${JSON.stringify(stateFile)} ]; then`,
        `    printf '%s' '[{"id":"ws_made","name":"${workspaceName}","index":0,"focused":false,"session_id":"main"}]'`,
        '  else',
        "    printf '%s' '[]'",
        '  fi',
        '  exit 0',
        'fi',
        'if [ "$1" = "workspace" ] && [ "$2" = "create" ]; then',
        `  printf '%s\\n' "$@" > ${JSON.stringify(stateFile)}`,
        '  echo \'{"value":{"kind":"workspace","workspace_id":"ws_made"}}\'; exit 0',
        'fi',
        'if [ "$1" = "workspace" ] && [ "$3" = "run" ]; then',
        `  printf '%s\\n' "$@" > ${JSON.stringify(runMarker)}`,
        '  echo \'{"value":{"kind":"terminal","terminal_id":"term_it"}}\'; exit 0',
        'fi',
        "echo '{}'; exit 0"
      ].join('\n')
    );

    const opened = await runCli(['--root', root, '--json', 'open', 'demo', '--terminal', 'cmux', '--agent', 'cc'], {
      env: openEnv
    });
    expect(opened.exitCode).toBe(0);
    const data = JSON.parse(opened.stdout).data;
    expect(data.terminal.id).toBe('cmux');
    expect(data).not.toHaveProperty('orca');
    expect(data.cmux.workspace).toEqual({ id: 'ws_made', name: workspaceName, created: true });
    expect(data.cmux.session).toBeNull();
    expect(data.cmux.terminalHandle).toBe('term_it');
    expect(data.launched).toBe(true);
    // `--empty` avoids a default shell tab in the wrong directory.
    expect((await fs.readFile(stateFile, 'utf8')).split('\n')).toContain('--empty');
    // The agent argv reaches cmux as discrete tokens after `--`.
    const runArgs = (await fs.readFile(runMarker, 'utf8')).split('\n');
    expect(runArgs).toContain('ws_made');
    expect(runArgs).toContain('--');
    expect(runArgs).toContain(taskRoot);

    // A second open reuses the now-existing workspace by name rather than
    // creating a duplicate.
    await fs.rm(runMarker, { force: true });
    const reopened = await runCli(['--root', root, '--json', 'open', 'demo', '--terminal', 'cmux', '--agent', 'cc'], {
      env: openEnv
    });
    expect(reopened.exitCode).toBe(0);
    expect(JSON.parse(reopened.stdout).data.cmux.workspace).toEqual({
      id: 'ws_made',
      name: workspaceName,
      created: false
    });

    // Dry-run resolves the workspace but never runs anything in it.
    await fs.rm(runMarker, { force: true });
    const plan = await runCli(['--root', root, '--json', 'open', 'demo', '--terminal', 'cmux', '--dry-run'], {
      env: openEnv
    });
    expect(plan.exitCode).toBe(0);
    expect(JSON.parse(plan.stdout).data.launched).toBe(false);
    await expect(fs.readFile(runMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('deprecated dangerously-cursor-source backend CLI surface', () => {
  const tempRoots: string[] = [];
  const invalidBackendHint = 'Use worktree, or the deprecated dangerously-cursor-source.';

  async function makeRoot(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-deprecation-'));
    tempRoots.push(root);
    return root;
  }

  async function runJson(args: string[]): Promise<{ ok: boolean; command: string; data: Record<string, unknown> }> {
    const result = await runCli(args);
    expect(result.exitCode, `${args.join(' ')}: ${result.stderr}`).toBe(0);
    return JSON.parse(result.stdout);
  }

  async function expectConfigResultValid(envelope: unknown): Promise<void> {
    const schema = JSON.parse(await fs.readFile(path.join(repoRoot, 'docs', 'json-schemas', 'config-result.schema.json'), 'utf8'));
    const validate = new Ajv2020({ strict: true }).compile(schema);
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
  }

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it('returns data.warning from config show and set only while dangerously-cursor-source is configured', async () => {
    const root = await makeRoot();
    const defaultShow = await runJson(['--root', root, '--json', 'config', 'show']);
    expect(defaultShow).toMatchObject({ ok: true, command: 'config show', data: { config: { workspace: { repo_backend: 'worktree' } } } });
    expect(defaultShow.data).not.toHaveProperty('warning');
    await expectConfigResultValid(defaultShow);

    for (const args of [['config', 'set', 'repo-backend', 'dangerously-cursor-source'], ['config', 'show']]) {
      const envelope = await runJson(['--root', root, '--json', ...args]);
      expect(envelope).toMatchObject({
        ok: true,
        command: args.slice(0, 2).join(' '),
        data: { config: { workspace: { repo_backend: 'dangerously-cursor-source' } }, warning: sourceBackendDeprecation() }
      });
      await expectConfigResultValid(envelope);
    }
    // Success output is JSON in both modes, so the warning also reaches human output.
    const humanShow = await runCli(['--root', root, 'config', 'show']);
    expect(JSON.parse(humanShow.stdout)).toMatchObject({ warning: sourceBackendDeprecation() });

    for (const args of [['config', 'set', 'repo-backend', 'worktree'], ['config', 'show']]) {
      const envelope = await runJson(['--root', root, '--json', ...args]);
      expect(envelope).toMatchObject({ ok: true, command: args.slice(0, 2).join(' '), data: { config: { workspace: { repo_backend: 'worktree' } } } });
      expect(envelope.data).not.toHaveProperty('warning');
      await expectConfigResultValid(envelope);
    }
  });

  it('returns data.warning from init only while dangerously-cursor-source is the configured default', async () => {
    const sourceRoot = await makeRoot();
    const explicit = await runJson(['--root', sourceRoot, '--json', 'init', '--repo-backend', 'dangerously-cursor-source']);
    expect(explicit).toMatchObject({
      ok: true,
      command: 'init',
      data: { repoBackend: 'dangerously-cursor-source', warning: sourceBackendDeprecation() }
    });
    const reinit = await runJson(['--root', sourceRoot, '--json', 'init']);
    expect(reinit.data).toMatchObject({ repoBackend: 'dangerously-cursor-source', warning: sourceBackendDeprecation() });
    const switched = await runJson(['--root', sourceRoot, '--json', 'init', '--repo-backend', 'worktree']);
    expect(switched.data).toMatchObject({ repoBackend: 'worktree' });
    expect(switched.data).not.toHaveProperty('warning');

    const defaultInit = await runJson(['--root', await makeRoot(), '--json', 'init']);
    expect(defaultInit).toMatchObject({ ok: true, command: 'init', data: { repoBackend: 'worktree' } });
    expect(defaultInit.data).not.toHaveProperty('warning');
  });

  it('names dangerously-cursor-source as deprecated in the invalid --repo-backend hint', async () => {
    const root = await makeRoot();
    for (const args of [
      ['config', 'set', 'repo-backend', 'mirror'],
      ['init', '--repo-backend', 'clone'],
      ['start', 'bad-backend', '--repo', 'repo-a', '--repo-backend', 'clone']
    ]) {
      const result = await runCli(['--root', root, '--json', ...args]);
      expect(result.exitCode, args.join(' ')).toBe(1);
      expect(JSON.parse(result.stderr), args.join(' ')).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid repo backend value.', hint: invalidBackendHint }
      });
    }
    const human = await runCli(['--root', root, 'config', 'set', 'repo-backend', 'mirror']);
    expect(human.exitCode).toBe(1);
    expect(human.stderr).toBe(`VALIDATION_ERROR: Invalid repo backend value.\n${invalidBackendHint}`);
  });

  it('marks dangerously-cursor-source deprecated in --repo-backend help for init, start, and add-repo', () => {
    const program = createProgram();
    for (const name of ['init', 'start', 'add-repo']) {
      const command = program.commands.find((candidate) => candidate.name() === name);
      const option = command?.options.find((candidate) => candidate.long === '--repo-backend');
      expect(option?.description, name).toMatch(/: worktree, or dangerously-cursor-source \(deprecated\)$/);
      expect(command?.helpInformation(), name).toContain('(deprecated)');
    }
  });
});

describe('checkout-workers config CLI surface', () => {
  const tempRoots: string[] = [];
  const invalidHint = 'Use a whole number from 1 to 64 (1 turns parallel checkout off), or auto for min(8, CPU cores).';

  async function makeRoot(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cli-workers-'));
    tempRoots.push(root);
    return root;
  }

  async function runJson(args: string[]): Promise<{ ok: boolean; command: string; data: Record<string, unknown> }> {
    const result = await runCli(args);
    expect(result.exitCode, `${args.join(' ')}: ${result.stderr}`).toBe(0);
    return JSON.parse(result.stdout);
  }

  async function configResultValidator() {
    const schema = JSON.parse(await fs.readFile(path.join(repoRoot, 'docs', 'json-schemas', 'config-result.schema.json'), 'utf8'));
    return new Ajv2020({ strict: true }).compile(schema);
  }

  async function expectConfigResultValid(envelope: unknown): Promise<void> {
    const validate = await configResultValidator();
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
  }

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it('documents the same 1 to 64 whole-number bounds in the result schema as the CLI accepts', async () => {
    const validate = await configResultValidator();
    const envelope = (checkoutWorkers: unknown) => ({
      ok: true,
      command: 'config show',
      data: { configPath: '/root/.chora/config.yaml', config: { schema_version: 2, workspace: { repo_backend: 'worktree', checkout_workers: checkoutWorkers } } }
    });
    for (const accepted of [1, 8, 64]) {
      expect(validate(envelope(accepted)), String(accepted)).toBe(true);
    }
    for (const rejected of [0, 65, -1, 1.5, '4', null]) {
      expect(validate(envelope(rejected)), String(rejected)).toBe(false);
    }
    // The key is optional: results of an untouched config do not carry it.
    expect(validate({ ...envelope(1), data: { configPath: '/c', config: { schema_version: 2, workspace: { repo_backend: 'worktree' } } } })).toBe(true);
  });

  it('sets, shows and resets checkout-workers, and leaves the default config shape alone', async () => {
    const root = await makeRoot();
    const configPath = path.join(root, '.chora', 'config.yaml');

    const initial = await runJson(['--root', root, '--json', 'config', 'show']);
    expect(initial.data.config).toEqual({ schema_version: 2, workspace: { repo_backend: 'worktree' } });
    await expectConfigResultValid(initial);

    for (const value of ['4', '1', '64']) {
      const set = await runJson(['--root', root, '--json', 'config', 'set', 'checkout-workers', value]);
      expect(set).toMatchObject({
        ok: true,
        command: 'config set',
        data: { configPath, config: { schema_version: 2, workspace: { repo_backend: 'worktree', checkout_workers: Number(value) } } }
      });
      expect(set.data).not.toHaveProperty('warning');
      await expectConfigResultValid(set);
      const shown = await runJson(['--root', root, '--json', 'config', 'show']);
      expect(shown.data).toEqual(set.data);
      await expectConfigResultValid(shown);
    }
    await expect(fs.readFile(configPath, 'utf8')).resolves.toContain('checkout_workers: 64');

    const reset = await runJson(['--root', root, '--json', 'config', 'set', 'checkout-workers', 'auto']);
    expect(reset.data.config).toEqual({ schema_version: 2, workspace: { repo_backend: 'worktree' } });
    await expectConfigResultValid(reset);
    await expect(fs.readFile(configPath, 'utf8')).resolves.not.toContain('checkout_workers');
  });

  it('keeps the deprecation warning on config set checkout-workers while the deprecated backend is configured', async () => {
    const root = await makeRoot();
    await runJson(['--root', root, '--json', 'config', 'set', 'repo-backend', 'dangerously-cursor-source']);
    const set = await runJson(['--root', root, '--json', 'config', 'set', 'checkout-workers', '2']);
    expect(set.data).toMatchObject({
      config: { workspace: { repo_backend: 'dangerously-cursor-source', checkout_workers: 2 } },
      warning: sourceBackendDeprecation()
    });
    await expectConfigResultValid(set);
  });

  it('rejects invalid checkout-workers values without changing the config', async () => {
    const root = await makeRoot();
    await runJson(['--root', root, '--json', 'config', 'set', 'checkout-workers', '6']);
    const before = await fs.readFile(path.join(root, '.chora', 'config.yaml'), 'utf8');

    for (const value of ['0', '65', '1.5', 'abc', '', 'AUTO', '-1']) {
      // `--` lets a negative number reach the command as its value.
      const result = await runCli(['--root', root, '--json', 'config', 'set', 'checkout-workers', ...(value === '-1' ? ['--'] : []), value]);
      expect(result.exitCode, value).toBe(1);
      expect(JSON.parse(result.stderr), value).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid checkout workers value.', hint: invalidHint, details: { checkout_workers: value } }
      });
    }
    await expect(fs.readFile(path.join(root, '.chora', 'config.yaml'), 'utf8')).resolves.toBe(before);

    const human = await runCli(['--root', root, 'config', 'set', 'checkout-workers', '0']);
    expect(human.exitCode).toBe(1);
    expect(human.stderr).toBe(`VALIDATION_ERROR: Invalid checkout workers value.\n${invalidHint}`);
  });

  it('keeps checkout-workers across init, with and without --repo-backend', async () => {
    const root = await makeRoot();
    const configPath = path.join(root, '.chora', 'config.yaml');
    await runJson(['--root', root, '--json', 'init']);
    await runJson(['--root', root, '--json', 'config', 'set', 'checkout-workers', '7']);

    for (const args of [['init', '--repo-backend', 'dangerously-cursor-source'], ['init'], ['init', '--repo-backend', 'worktree']]) {
      const init = await runJson(['--root', root, '--json', ...args]);
      // init reports the backend only: no field of its result mentions the worker count.
      expect(Object.keys(init.data).filter((key) => /checkout|workers/i.test(key)), args.join(' ')).toEqual([]);
      const shown = await runJson(['--root', root, '--json', 'config', 'show']);
      expect(shown.data.config, args.join(' ')).toMatchObject({ workspace: { checkout_workers: 7 } });
    }
    await expect(fs.readFile(configPath, 'utf8')).resolves.toBe('schema_version: 2\nworkspace:\n  repo_backend: worktree\n  checkout_workers: 7\n');
  });

  it('reports a hand-edited checkout_workers outside 1 to 64 as CONFIG_ERROR and leaves the file alone', async () => {
    const root = await makeRoot();
    const configPath = path.join(root, '.chora', 'config.yaml');
    await runJson(['--root', root, '--json', 'init']);
    const bad = 'schema_version: 2\nworkspace:\n  repo_backend: worktree\n  checkout_workers: 65\n';
    await fs.writeFile(configPath, bad);

    for (const args of [['config', 'show'], ['config', 'set', 'checkout-workers', '4'], ['config', 'set', 'checkout-workers', 'auto'], ['config', 'set', 'repo-backend', 'worktree'], ['init']]) {
      const result = await runCli(['--root', root, '--json', ...args]);
      expect(result.exitCode, args.join(' ')).toBe(3);
      expect(JSON.parse(result.stderr), args.join(' ')).toMatchObject({
        ok: false,
        error: {
          code: 'CONFIG_ERROR',
          message: 'Agent task config schema validation failed.',
          details: { filePath: configPath, issues: expect.arrayContaining([expect.objectContaining({ path: 'workspace.checkout_workers' })]) }
        }
      });
      await expect(fs.readFile(configPath, 'utf8'), args.join(' ')).resolves.toBe(bad);
    }

    // init --repo-backend still rewrites a config that cannot be read.
    await runJson(['--root', root, '--json', 'init', '--repo-backend', 'worktree']);
    await expect(fs.readFile(configPath, 'utf8')).resolves.toBe('schema_version: 2\nworkspace:\n  repo_backend: worktree\n');
  });

  it('names both supported keys for an unsupported key and in the command help', async () => {
    const root = await makeRoot();
    const result = await runCli(['--root', root, '--json', 'config', 'set', 'checkout-worker', '4']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'Unsupported config key.', hint: 'Use repo-backend or checkout-workers.', details: { key: 'checkout-worker' } }
    });

    const configCommand = createProgram().commands.find((command) => command.name() === 'config');
    const setCommand = configCommand?.commands.find((command) => command.name() === 'set');
    expect(setCommand?.description()).toBe('Set a root config value: repo-backend <backend>, or checkout-workers <1-64|auto>');
  });
});
