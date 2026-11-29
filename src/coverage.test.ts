import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { evaluateAcceptance, runAcceptance } from './acceptance.js';
import { cacheGc, fetchRegisteredCache, inspectCache, rebuildCache } from './cache.js';
import { readConfig } from './config.js';
import { exists, readJson, readYaml, writeJson, writeYaml, dirSize, copyInto, removePath } from './fsutil.js';
import { createProgram, runCli } from './index.js';
import { initRoot } from './init.js';
import { readManifest, repoWorkingPath, resolveRepoPath, taskBranch, writeManifest } from './manifest.js';
import { defaultRoot, expandHome, resolveRoot, rootPaths, slugify } from './paths.js';
import { readRegistry, requireRepo, scanRepos, writeRegistry } from './registry.js';
import { run, runLogged, git } from './shell.js';
import { resolveTask } from './task-resolver.js';
import { doctorTask, endTask, listTasks, startTask, statusTask } from './task.js';

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'coverage@example.local'], repo);
  git(['config', 'user.name', 'Chora Coverage'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

async function runCliInProcess(args: string[]): Promise<{ stdout: string[]; stderr: string[]; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCli(['node', 'chora', ...args], {
    stdin: Readable.from(['']),
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    setExitCode: (value) => {
      exitCode = value;
    }
  });
  return { stdout, stderr, exitCode };
}

describe('small module coverage', () => {
  it('covers path helpers and filesystem utility fallbacks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-coverage-'));
    const originalRoot = process.env.CHORA_ROOT;
    process.env.CHORA_ROOT = path.join(root, 'env-root');
    try {
      expect(expandHome('~')).toBe(os.homedir());
      expect(expandHome('~/work')).toBe(path.join(os.homedir(), 'work'));
      expect(expandHome('/tmp/work')).toBe('/tmp/work');
      expect(defaultRoot()).toBe(path.join(os.homedir(), 'chora'));
      expect(resolveRoot()).toBe(path.join(root, 'env-root'));
      expect(resolveRoot(path.join(root, 'explicit'))).toBe(path.join(root, 'explicit'));
      expect(rootPaths(root).lastFetch).toBe(path.join(root, 'cache', 'metadata', 'last-fetch.json'));
      expect(slugify('  Hello, Agent!!!  ')).toBe('hello-agent');
      expect(slugify('---')).toBe('task');
      expect(slugify('x'.repeat(100))).toHaveLength(80);
    } finally {
      if (originalRoot === undefined) {
        delete process.env.CHORA_ROOT;
      } else {
        process.env.CHORA_ROOT = originalRoot;
      }
    }
    const savedRoot = process.env.CHORA_ROOT;
    delete process.env.CHORA_ROOT;
    try {
      expect(resolveRoot()).toBe(defaultRoot());
    } finally {
      if (savedRoot !== undefined) {
        process.env.CHORA_ROOT = savedRoot;
      }
    }

    const missing = path.join(root, 'missing.json');
    expect(await exists(missing)).toBe(false);
    expect(await readJson(missing, { fallback: true })).toEqual({ fallback: true });
    expect(await readYaml(path.join(root, 'missing.yaml'), { fallback: true })).toEqual({ fallback: true });
    await writeJson(path.join(root, 'nested', 'value.json'), { ok: true });
    await writeYaml(path.join(root, 'nested', 'value.yaml'), null);
    expect(await readJson(path.join(root, 'nested', 'value.json'), {})).toEqual({ ok: true });
    expect(await readYaml(path.join(root, 'nested', 'value.yaml'), { fallback: true })).toEqual({ fallback: true });
    expect(await dirSize(path.join(root, 'missing-dir'))).toBe(0);
    const file = path.join(root, 'file.txt');
    await fs.writeFile(file, 'abc');
    expect(await dirSize(file)).toBe(3);
    expect(await dirSize(path.join(root, 'nested'))).toBeGreaterThan(0);
    await copyInto(file, path.join(root, 'copy', 'file.txt'));
    expect(await fs.readFile(path.join(root, 'copy', 'file.txt'), 'utf8')).toBe('abc');
    await removePath(path.join(root, 'copy'));
    expect(await exists(path.join(root, 'copy'))).toBe(false);

    const readonly = path.join(root, 'readonly-write');
    await fs.mkdir(readonly, { recursive: true });
    await fs.chmod(readonly, 0o500);
    try {
      await expect(writeJson(path.join(readonly, 'no.json'), { ok: true })).rejects.toMatchObject({ code: 'EACCES' });
      await expect(writeYaml(path.join(readonly, 'no.yaml'), { ok: true })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      await fs.chmod(readonly, 0o700);
    }
    expect((await fs.readdir(readonly)).filter((name) => name.startsWith('no.json.tmp-') || name.startsWith('no.yaml.tmp-'))).toEqual([]);
  });

  it('covers shell success, allowed failure, thrown failure, and missing command stderr', () => {
    expect(run(process.execPath, ['-e', 'console.log("ok")']).stdout.trim()).toBe('ok');
    expect(run(process.execPath, ['-e', 'process.exit(7)'], { allowFailure: true }).status).toBe(7);
    expect(() => run(process.execPath, ['-e', 'process.stderr.write("bad"); process.exit(2)'])).toThrow('failed');
    expect(() => run(process.execPath, ['-e', 'console.log("stdout-only"); process.exit(2)'])).toThrow('stdout-only');
    const missing = run('__missing_command__', [], { allowFailure: true });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toBeTruthy();

    // Output beyond Node's 1 MiB spawnSync default must not trip ENOBUFS and be
    // misread as a failure (the raised maxBuffer covers large git status output).
    const bigBytes = 2 * 1024 * 1024;
    const big = run(process.execPath, ['-e', `process.stdout.write('x'.repeat(${bigBytes}))`], { allowFailure: true });
    expect(big.status).toBe(0);
    expect(big.stdout.length).toBe(bigBytes);

    const sleepyHang = run(
      process.execPath,
      ['-e', 'setTimeout(() => process.exit(0), 5000)'],
      { allowFailure: true, timeoutMs: 250 }
    );
    expect(sleepyHang.status).toBe(124);
    expect(sleepyHang.stderr).toContain('timeout after 250ms');
    let threw: unknown;
    try {
      run(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 5000)'], { timeoutMs: 250 });
    } catch (error) {
      threw = error;
    }
    expect(threw).toMatchObject({
      code: 'GIT_CACHE_ERROR',
      details: expect.objectContaining({ timedOut: true, status: 124 }),
      hint: expect.stringContaining('timeout after 250ms')
    });
  });

  it('covers logged shell output, allowed failures, missing commands, and thrown failures', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-run-logged-'));
    const okStdout = path.join(root, 'ok.stdout.log');
    const okStderr = path.join(root, 'ok.stderr.log');
    const ok = await runLogged(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err")'], {
      stdoutFile: okStdout,
      stderrFile: okStderr
    });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toBe('out');
    expect(ok.stderr).toBe('err');
    await expect(fs.readFile(okStdout, 'utf8')).resolves.toBe('out');
    await expect(fs.readFile(okStderr, 'utf8')).resolves.toBe('err');

    const allowed = await runLogged(process.execPath, ['-e', 'process.stderr.write("bad"); process.exit(4)'], {
      allowFailure: true,
      stdoutFile: path.join(root, 'allowed.stdout.log'),
      stderrFile: path.join(root, 'allowed.stderr.log')
    });
    expect(allowed).toMatchObject({ status: 4, stderr: 'bad' });

    const missing = await runLogged('__missing_logged_command__', [], {
      allowFailure: true,
      stdoutFile: path.join(root, 'missing.stdout.log'),
      stderrFile: path.join(root, 'missing.stderr.log')
    });
    expect(missing.status).toBe(127);
    expect(missing.stderr).toContain('spawn');

    await expect(
      runLogged(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(5)'], {
        stdoutFile: path.join(root, 'throw.stdout.log'),
        stderrFile: path.join(root, 'throw.stderr.log')
      })
    ).rejects.toThrow('failed');
    await expect(
      runLogged(process.execPath, ['-e', 'process.stdout.write("stdout boom"); process.exit(6)'], {
        stdoutFile: path.join(root, 'throw-stdout.stdout.log'),
        stderrFile: path.join(root, 'throw-stdout.stderr.log')
      })
    ).rejects.toMatchObject({ hint: 'stdout boom' });

    const timed = await runLogged(
      process.execPath,
      ['-e', 'setTimeout(() => process.exit(0), 5000)'],
      {
        allowFailure: true,
        stdoutFile: path.join(root, 'timeout.stdout.log'),
        stderrFile: path.join(root, 'timeout.stderr.log'),
        timeoutMs: 250
      }
    );
    expect(timed.status).toBe(124);
    expect(timed.stderr).toContain('timeout after 250ms');
    await expect(
      runLogged(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 5000)'], {
        stdoutFile: path.join(root, 'timeout-throw.stdout.log'),
        stderrFile: path.join(root, 'timeout-throw.stderr.log'),
        timeoutMs: 250
      })
    ).rejects.toMatchObject({ details: expect.objectContaining({ timedOut: true }) });
  });

  it('covers registry scanning branches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-registry-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-sources-'));
    await fs.writeFile(path.join(sources, 'plain-file'), 'skip');
    await fs.mkdir(path.join(sources, 'not-git'));
    const repo = await makeSourceRepo(sources, 'repo-a');
    const bare = path.join(sources, 'bare.git');
    git(['clone', '--bare', repo, bare]);
    git(['remote', 'add', 'origin', bare], repo);
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], repo);

    await expect(scanRepos(root, path.join(sources, 'missing'), false)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
    const scanned = await scanRepos(root, sources, false);
    expect(scanned.registry).toBeUndefined();
    expect(scanned.scanned['repo-a'].local_path).toBe(path.join(sources, 'repo-a'));
    expect(scanned.scanned['repo-a'].git_url).toBe(bare);
    expect(scanned.scanned['repo-a'].base_ref).toBe('main');
    await writeRegistry(root, { repos: { existing: { local_path: '/tmp/existing', source_preference: 'local-first', read_only: false } } });
    const written = await scanRepos(root, sources, true);
    expect(written.registry?.repos).toHaveProperty('existing');
    expect(requireRepo(await readRegistry(root), 'repo-a').local_path).toBe(path.join(sources, 'repo-a'));
    expect(() => requireRepo({ repos: {} }, 'missing')).toThrow('Repo "missing" is not registered');
  });

  it('keeps exact-directory and legacy partial resolution compatible with malformed manifests', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-resolve-'));
    await expect(resolveTask(root, 'missing')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    const tasks = rootPaths(root).tasks;
    const a = path.join(tasks, 'task-alpha-1111');
    const b = path.join(tasks, 'task-alpha-2222');
    await fs.mkdir(path.join(a, 'context'), { recursive: true });
    await fs.mkdir(path.join(b, 'context'), { recursive: true });
    await fs.writeFile(path.join(a, 'context', 'manifest.yaml'), 'schema_version: 3\n');
    await fs.writeFile(path.join(b, 'context', 'manifest.yaml'), 'schema_version: 3\n');
    await fs.writeFile(path.join(tasks, 'plain-file'), 'skip');
    expect(await resolveTask(root, a)).toBe(a);
    expect(await resolveTask(root, 'task-alpha-1111')).toBe(a);
    expect(await resolveTask(root, '1111')).toBe(a);
    await expect(resolveTask(root, 'alpha')).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      details: { matches: [a, b] }
    });
    await fs.rm(path.join(b, 'context', 'manifest.yaml'));
    expect(await resolveTask(root, 'alpha')).toBe(a);
  });

  it('covers manifest missing and unsafe path resolution', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-manifest-'));
    await expect(readManifest(root)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(taskBranch('slug', 'repo', '1234')).toBe('task/slug/repo/1234');
    expect(() => taskBranch('', 'repo', '1234')).toThrow('Cannot construct a valid git branch');
    expect(() => taskBranch('bad/slug', 'repo', '1234')).toThrow('Cannot construct a valid git branch');
    expect(() => taskBranch('slug', '..', '1234')).toThrow('Cannot construct a valid git branch');
    expect(() => taskBranch('slug', 'repo', '-1234')).toThrow('Cannot construct a valid git branch');
    expect(() => taskBranch('slug', 'repo', '1234.lock')).toThrow('Cannot construct a valid git branch');
    expect(() => taskBranch('slug', '.hidden', '1234')).toThrow('Cannot construct a valid git branch');
    expect(() => taskBranch('slug', 'repo.', '1234')).toThrow('Cannot construct a valid git branch');
    expect(resolveRepoPath(root, 'repos/repo-a')).toBe(path.join(root, 'repos', 'repo-a'));
    expect(() => resolveRepoPath(root, '../outside')).toThrow('outside the task repos directory');
    expect(() => resolveRepoPath(root, 'repos')).toThrow('outside the task repos directory');
    expect(() =>
      repoWorkingPath(root, {
        source: {
          canonical: '/source/repo-a',
          value: '/source/repo-a',
          type: 'local_path',
          preference: 'local-first',
          git_url: null,
          local_path: '/source/repo-a'
        },
        cache: '/cache/repo-a.git',
        path: 'repos/repo-a',
        base_ref: 'main',
        base_ref_resolved_sha: null,
        task_branch: 'task/source/repo-a/1234',
        read_only: false,
        runtime: {
          checkout: { type: 'full' },
          materialization: { type: 'dangerously-cursor-source', cursor_only: true }
        },
        fetch: { last_at: null, last_status: 'unknown' }
      })
    ).toThrow('missing its source path');
  });

  it('reports malformed root config with structured schema issues', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-config-'));
    await initRoot(root);
    await writeYaml(rootPaths(root).config, {
      schema_version: 1,
      workspace: { repo_backend: 'bad-backend' }
    });
    await expect(readConfig(root)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      details: {
        filePath: rootPaths(root).config,
        issues: expect.arrayContaining([
          expect.objectContaining({ path: 'schema_version' }),
          expect.objectContaining({ path: 'workspace.repo_backend' })
        ])
      }
    });
  });
});

describe('edge lifecycle and acceptance coverage', () => {
  it('covers cache inspect, rebuild, missing entry, stale fetch, and invalid mirror branches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-src-'));
    await initRoot(root);
    expect(await inspectCache(root)).toEqual([]);
    expect(await cacheGc(root)).toMatchObject({ destructivePrune: false, mirrors: [] });
    await expect(fetchRegisteredCache(root, 'missing', undefined as never)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });

    const source = await makeSourceRepo(sources, 'repo-a');
    await ensureMirrorForTest(root, source);
    expect(await inspectCache(root)).toHaveLength(1);
    expect(await rebuildCache(root, 'repo-a', { local_path: source, base_ref: 'main', source_preference: 'local-first', read_only: false }, false)).toMatchObject({ dryRun: true });
    await expect(rebuildCache(root, 'repo-a', { local_path: source, base_ref: 'main', source_preference: 'local-first', read_only: false }, true)).resolves.toMatchObject({
      dryRun: false
    });

    const invalidMirror = path.join(rootPaths(root).mirrors, 'bad.git');
    await fs.mkdir(invalidMirror, { recursive: true });
    await expect(fetchRegisteredCache(root, 'bad', { local_path: source, source_preference: 'local-first', read_only: false })).rejects.toMatchObject({ code: 'GIT_CACHE_ERROR' });
    const noRemoteMirror = path.join(rootPaths(root).mirrors, 'no-remote.git');
    git(['init', '--bare', noRemoteMirror]);
    await expect(fetchRegisteredCache(root, 'no-remote', { local_path: source, source_preference: 'local-first', read_only: false })).rejects.toMatchObject({ code: 'GIT_CACHE_ERROR' });
    const noMetaMirror = path.join(rootPaths(root).mirrors, 'no-meta.git');
    git(['clone', '--mirror', source, noMetaMirror]);
    expect((await inspectCache(root)).find((entry) => entry.repo === 'no-meta')?.lastFetch).toBeNull();

    const staleRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-cache-stale-'));
    await initRoot(staleRoot);
    const staleSource = await makeSourceRepo(sources, 'stale');
    await ensureMirrorForTest(staleRoot, staleSource);
    await fs.rm(staleSource, { recursive: true, force: true });
    await expect(fetchRegisteredCache(staleRoot, 'repo-a', { git_url: staleSource, source_preference: 'local-first', read_only: false })).resolves.toMatchObject({
      status: 'stale-fetch-failed'
    });
  });

  it('covers start conflict, doctor failure, and clean teardown', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-edge-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-edge-src-'));
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await makeSourceRepo(sources, 'repo-b');
    await scanRepos(root, sources, true);
    const first = await startTask(root, 'same', ['repo-a'], {});
    await expect(startTask(root, 'same', ['repo-b'], {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const dupRoot = path.join(rootPaths(root).tasks, 'task-same-duplicate');
    await fs.mkdir(path.join(dupRoot, 'context'), { recursive: true });
    await fs.cp(path.join(first.taskRoot as string, 'context', 'manifest.yaml'), path.join(dupRoot, 'context', 'manifest.yaml'));
    await expect(startTask(root, 'same', ['repo-a'], {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await fs.rm(dupRoot, { recursive: true, force: true });

    await fs.rm(path.join(first.taskRoot as string, 'AGENTS.md'));
    const doctor = await doctorTask(first.taskRoot as string);
    expect(doctor.ok).toBe(false);

    const cleanRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-clean-end-'));
    await initRoot(cleanRoot);
    await makeSourceRepo(sources, 'repo-c');
    await scanRepos(cleanRoot, sources, true);
    const clean = await startTask(cleanRoot, 'clean', ['repo-c'], {});
    await fs.writeFile(path.join(clean.taskRoot as string, 'repos', 'repo-c', 'node_modules'), 'artifact');
    await expect(endTask(cleanRoot, clean.taskRoot as string, true, { archiveUntracked: true })).resolves.toMatchObject({
      dryRun: false
    });
  });

  it('covers acceptance parser failures and nested JSON forms', async () => {
    const missing = path.join(os.tmpdir(), `chora-missing-${Date.now()}`);
    await expect(evaluateAcceptance(missing)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-acceptance-'));
    await fs.writeFile(path.join(runDir, 'bad.txt'), 'no json here');
    await expect(evaluateAcceptance(runDir)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const answer = {
      entry_request: 'SMOKE-SSR-042 gateway',
      chain: ['gateway_app', 'web_ssr_app ssr', 'activity_api page schema SCHEMA_CONFIG_MISSING', 'client_app CSR fallback'],
      root_cause: 'activity_api page schema config caused SCHEMA_CONFIG_MISSING',
      user_visible_behavior: 'CSR fallback',
      evidence: ['gateway_app', 'web_ssr_app', 'activity_api', 'client_app'],
      confidence: 'high'
    };
    await fs.writeFile(path.join(runDir, 'nested.json'), JSON.stringify({ response: JSON.stringify({ output: [answer] }) }));
    await expect(evaluateAcceptance(runDir)).resolves.toMatchObject({ ok: true });
    const arrayWithoutAnswer = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-acceptance-array-'));
    await fs.writeFile(path.join(arrayWithoutAnswer, 'array.json'), JSON.stringify([{ ignored: true }]));
    await expect(evaluateAcceptance(arrayWithoutAnswer)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    for (const rootCause of [
      'BFF returned SCHEMA_CONFIG_MISSING',
      'activity_api returned SCHEMA_CONFIG_MISSING',
      'page schema returned SCHEMA_CONFIG_MISSING'
    ]) {
      await fs.writeFile(path.join(runDir, 'nested.json'), JSON.stringify({ ...answer, root_cause: rootCause }));
      await expect(evaluateAcceptance(runDir)).resolves.toMatchObject({ ok: true });
    }
    const wrongRunDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-acceptance-wrong-'));
    await fs.writeFile(path.join(wrongRunDir, 'fenced.txt'), `before\n\`\`\`json\n${JSON.stringify({ ...answer, root_cause: 'route caused failure' })}\n\`\`\``);
    await expect(evaluateAcceptance(wrongRunDir)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('covers acceptance runner failures for codex and cursor surfaces', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-runner-'));
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin, { recursive: true });
    for (const name of ['codex', 'cursor-agent']) {
      const file = path.join(bin, name);
      await fs.writeFile(file, '#!/usr/bin/env bash\necho runner-failed >&2\nexit 9\n');
      await fs.chmod(file, 0o755);
    }
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${originalPath || ''}`;
    try {
      await expect(runAcceptance(root, 'codex', path.join(root, 'codex-run'))).rejects.toMatchObject({
        code: 'VALIDATION_ERROR'
      });
      await expect(runAcceptance(root, 'cursor-cli', path.join(root, 'cursor-run'))).rejects.toMatchObject({
        code: 'VALIDATION_ERROR'
      });
    } finally {
      process.env.PATH = originalPath;
    }

    const successBin = path.join(root, 'success-bin');
    await fs.mkdir(successBin, { recursive: true });
    const codex = path.join(successBin, 'codex');
    await fs.writeFile(
      codex,
      '#!/usr/bin/env bash\nout=""; while [[ $# -gt 0 ]]; do if [[ "$1" == "-o" ]]; then out="$2"; shift 2; else shift; fi; done; echo "{}" > "$out"; echo ok\n'
    );
    await fs.chmod(codex, 0o755);
    process.env.PATH = `${successBin}${path.delimiter}${originalPath || ''}`;
    try {
      await expect(runAcceptance(root, 'codex')).resolves.toMatchObject({ surface: 'codex', status: 0 });
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('covers default CLI runtime and createProgram construction', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    try {
      const program = createProgram();
      expect(program.name()).toBe('chora');
      await runCli(['node', 'chora', '--json', 'repo', 'scan', '/missing']);
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('covers task listing, repo health resume branches, dirty status, and teardown classifiers', async () => {
    const missingRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-missing-list-'));
    expect(await listTasks(missingRoot)).toEqual([]);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-health-'));
    const sources = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-health-src-'));
    await initRoot(root);
    await fs.writeFile(path.join(rootPaths(root).tasks, 'plain-file'), 'skip');
    await fs.mkdir(path.join(rootPaths(root).tasks, 'task-no-manifest'));
    expect(await listTasks(root)).toEqual([]);
    await makeSourceRepo(sources, 'repo-a');
    await makeSourceRepo(sources, 'repo-b');
    await scanRepos(root, sources, true);
    const rootWithoutTasks = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-no-tasks-'));
    await writeRegistry(rootWithoutTasks, { repos: { solo: { local_path: path.join(sources, 'repo-a'), source_preference: 'local-first', read_only: false } } });
    await expect(startTask(rootWithoutTasks, 'solo', ['solo'], {})).resolves.toMatchObject({ resumed: false });
    await fs.mkdir(path.join(rootPaths(root).tasks, 'task-pending-no-manifest'));

    const resumable = await startTask(root, 'resumable', ['repo-a'], {});
    await expect(startTask(root, 'resumable', ['repo-a'], {})).resolves.toMatchObject({
      resumed: true,
      taskRoot: resumable.taskRoot
    });
    await expect(startTask(root, 'resumable', ['repo-a', 'repo-b'], {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const dirty = await startTask(root, 'dirty', ['repo-a'], {});
    await fs.appendFile(path.join(dirty.taskRoot as string, 'repos', 'repo-a', 'README.md'), 'dirty\n');
    expect(JSON.stringify(await statusTask(dirty.taskRoot as string))).toContain('README.md');
    expect(JSON.stringify(await endTask(root, dirty.taskRoot as string, false))).toContain('README.md');

    const archived = await startTask(root, 'archive-kinds', ['repo-a'], {});
    const archiveRepo = path.join(archived.taskRoot as string, 'repos', 'repo-a');
    for (const file of ['a.patch', 'b.diff', 'c.har', 'd.png', 'notes.txt', 'other.tmp']) {
      await fs.writeFile(path.join(archiveRepo, file), file);
    }
    const archivePlan = await endTask(root, archived.taskRoot as string, false);
    expect(JSON.stringify(archivePlan)).toContain('other.tmp');

    const noGitDoctor = await startTask(root, 'no-git-doctor', ['repo-a'], {});
    await fs.rm(path.join(noGitDoctor.taskRoot as string, 'repos', 'repo-a', '.git'), { recursive: true, force: true });
    expect((await doctorTask(noGitDoctor.taskRoot as string)).ok).toBe(false);

    const scenarios: Array<[string, (taskRoot: string) => Promise<void>]> = [
      [
        'gitdir-bad',
        async (taskRoot) => {
          await fs.rm(path.join(taskRoot, 'repos', 'repo-a', '.git'), { recursive: true, force: true });
          await fs.mkdir(path.join(taskRoot, 'repos', 'repo-a', '.git'));
        }
      ],
      [
        'branch-bad',
        async (taskRoot) => {
          git(['checkout', '-b', 'wrong-branch'], path.join(taskRoot, 'repos', 'repo-a'));
        }
      ],
      [
        'midstate-bad',
        async (taskRoot) => {
          const repoPath = path.join(taskRoot, 'repos', 'repo-a');
          const gitPath = git(['rev-parse', '--git-path', 'MERGE_HEAD'], repoPath).stdout.trim();
          await fs.writeFile(path.isAbsolute(gitPath) ? gitPath : path.resolve(repoPath, gitPath), 'merge\n');
        }
      ],
      [
        'ancestor-bad',
        async (taskRoot) => {
          const badAncestor = await readManifest(taskRoot);
          badAncestor.repos['repo-a'].base_ref_resolved_sha = '0000000000000000000000000000000000000000';
          await writeManifest(taskRoot, badAncestor);
        }
      ]
    ];

    for (const [slug, mutate] of scenarios) {
      const started = await startTask(root, slug, ['repo-a'], {});
      await mutate(started.taskRoot as string);
      await expect(startTask(root, slug, ['repo-a'], {})).resolves.toMatchObject({ resumed: true });
      expect((await fs.readdir(path.join(started.taskRoot as string, 'quarantine'))).length).toBeGreaterThan(0);
    }
  }, 90000);
});

async function ensureMirrorForTest(root: string, source: string): Promise<void> {
  await fetchRegisteredCache(root, 'repo-a', { local_path: source, base_ref: 'main', source_preference: 'local-first', read_only: false });
}
