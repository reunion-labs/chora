import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { captureGitBaseline, compareGitBaselines, gitBaselineSummary, type GitBaseline } from './git-baseline.js';
import { git } from './shell.js';

const originalPath = process.env.PATH;

async function fakeGit(body: string): Promise<string> {
  const bin = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-fake-git-'));
  const executable = path.join(bin, 'git');
  await fs.writeFile(executable, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
  await fs.chmod(executable, 0o755);
  process.env.PATH = `${bin}${path.delimiter}${originalPath || ''}`;
  return bin;
}

afterEach(() => {
  process.env.PATH = originalPath;
});

async function makeRepo(): Promise<string> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-git-baseline-'));
  await fs.writeFile(path.join(repo, '.gitignore'), 'ignored/\n');
  await fs.writeFile(path.join(repo, 'staged.txt'), 'initial staged\n');
  await fs.writeFile(path.join(repo, 'unstaged.txt'), 'initial unstaged\n');
  await fs.writeFile(path.join(repo, 'old name.txt'), 'initial rename\n');
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'baseline@example.local'], repo);
  git(['config', 'user.name', 'Baseline Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

function baseline(overrides: Partial<GitBaseline> = {}): GitBaseline {
  return {
    readable: true,
    reason: null,
    branch: 'main',
    head: 'a'.repeat(40),
    midGitState: false,
    entries: {},
    ...overrides
  };
}

describe('Git dependency baseline protection', () => {
  it('captures staged, unstaged, untracked, ignored, and unreadable-untracked state without changing the repo', async () => {
    const repo = await makeRepo();
    await fs.writeFile(path.join(repo, 'staged.txt'), 'user staged\n');
    git(['add', 'staged.txt'], repo);
    await fs.writeFile(path.join(repo, 'unstaged.txt'), 'user unstaged\n');
    await fs.writeFile(path.join(repo, 'quote"file.txt'), 'quoted path\n');
    await fs.writeFile(path.join(repo, 'unreadable.txt'), 'unreadable path\n');
    await fs.chmod(path.join(repo, 'unreadable.txt'), 0o000);
    await fs.symlink('missing-target', path.join(repo, 'broken-link'));
    await fs.mkdir(path.join(repo, 'ignored'));
    await fs.writeFile(path.join(repo, 'ignored', 'cache.txt'), 'ignored\n');
    const statusBefore = git(['status', '--porcelain=v1', '--untracked-files=all'], repo).stdout;

    const first = await captureGitBaseline(repo);
    const second = await captureGitBaseline(repo);

    expect(first).toMatchObject({ readable: true, reason: null, branch: 'main', midGitState: false });
    expect(first.head).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(first.entries).sort()).toEqual(['broken-link', 'quote"file.txt', 'staged.txt', 'unreadable.txt', 'unstaged.txt']);
    expect(gitBaselineSummary(first)).toMatchObject({
      readable: true,
      dirty: ['broken-link', 'quote"file.txt', 'staged.txt', 'unreadable.txt', 'unstaged.txt']
    });
    expect(compareGitBaselines(first, second)).toEqual({
      unchanged: true,
      branchChanged: false,
      headChanged: false,
      added: [],
      removed: [],
      changed: []
    });
    await fs.unlink(path.join(repo, 'broken-link'));
    await fs.symlink('different-missing-target', path.join(repo, 'broken-link'));
    const changedLink = await captureGitBaseline(repo);
    expect(compareGitBaselines(second, changedLink)).toEqual({
      unchanged: false,
      branchChanged: false,
      headChanged: false,
      added: [],
      removed: [],
      changed: ['broken-link']
    });
    expect(git(['status', '--porcelain=v1', '--untracked-files=all'], repo).stdout).toBe(statusBefore);
  });

  it('reports exact added, removed, and changed paths while preserving the resulting files', async () => {
    const repo = await makeRepo();
    await fs.writeFile(path.join(repo, 'staged.txt'), 'user staged\n');
    git(['add', 'staged.txt'], repo);
    await fs.writeFile(path.join(repo, 'notes.txt'), 'keep me\n');
    const before = await captureGitBaseline(repo);

    await fs.appendFile(path.join(repo, 'staged.txt'), 'installer change\n');
    await fs.rm(path.join(repo, 'notes.txt'));
    await fs.writeFile(path.join(repo, 'generated.txt'), 'generated\n');
    const after = await captureGitBaseline(repo);
    const comparison = compareGitBaselines(before, after);

    expect(comparison).toEqual({
      unchanged: false,
      branchChanged: false,
      headChanged: false,
      added: ['generated.txt'],
      removed: ['notes.txt'],
      changed: ['staged.txt']
    });
    await expect(fs.readFile(path.join(repo, 'generated.txt'), 'utf8')).resolves.toBe('generated\n');
    await expect(fs.readFile(path.join(repo, 'staged.txt'), 'utf8')).resolves.toContain('installer change');
  });

  it('tracks a renamed file by its real destination path and detects later unstaged edits', async () => {
    const repo = await makeRepo();
    git(['mv', 'old name.txt', 'new "name".txt'], repo);
    const before = await captureGitBaseline(repo);
    expect(gitBaselineSummary(before).dirty).toContain('new "name".txt');

    await fs.appendFile(path.join(repo, 'new "name".txt'), 'installer edit\n');
    const after = await captureGitBaseline(repo);
    expect(compareGitBaselines(before, after)).toMatchObject({
      unchanged: false,
      added: [],
      removed: [],
      changed: ['new "name".txt']
    });
  });

  it('marks non-repositories unreadable and reports mid-Git state', async () => {
    const notRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-git-baseline-bad-'));
    await expect(captureGitBaseline(notRepo)).resolves.toMatchObject({
      readable: false,
      reason: 'git-baseline-unreadable',
      branch: null,
      head: null,
      midGitState: false,
      entries: {}
    });

    const repo = await makeRepo();
    const gitDir = git(['rev-parse', '--git-dir'], repo).stdout.trim();
    await fs.writeFile(path.join(repo, gitDir, 'MERGE_HEAD'), 'a'.repeat(40));
    const merging = await captureGitBaseline(repo);
    expect(merging).toMatchObject({ readable: true, midGitState: true });
  });

  it('compares unreadable, branch, and HEAD changes conservatively', () => {
    expect(compareGitBaselines(baseline({ readable: false }), baseline())).toMatchObject({ unchanged: false });
    expect(compareGitBaselines(baseline(), baseline({ readable: false }))).toMatchObject({ unchanged: false });
    expect(compareGitBaselines(baseline(), baseline({ midGitState: true }))).toEqual({
      unchanged: false,
      branchChanged: false,
      headChanged: false,
      added: [],
      removed: [],
      changed: []
    });
    expect(compareGitBaselines(baseline(), baseline({ branch: 'other' }))).toEqual({
      unchanged: false,
      branchChanged: true,
      headChanged: false,
      added: [],
      removed: [],
      changed: []
    });
    expect(compareGitBaselines(baseline(), baseline({ head: 'b'.repeat(40) }))).toEqual({
      unchanged: false,
      branchChanged: false,
      headChanged: true,
      added: [],
      removed: [],
      changed: []
    });
  });

  it('keeps partial Git identity diagnostics when status fails', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-git-baseline-partial-'));
    await fakeGit(`
if [ "$1" = "status" ]; then exit 2; fi
if [ "$1" = "branch" ]; then printf 'main\\n'; exit 0; fi
if [ "$1" = "rev-parse" ]; then printf '${'a'.repeat(40)}\\n'; exit 0; fi
exit 1`);

    await expect(captureGitBaseline(repo)).resolves.toMatchObject({
      readable: false,
      branch: 'main',
      head: 'a'.repeat(40),
      entries: {}
    });

    await fakeGit(`
if [ "$1" = "status" ]; then exit 2; fi
if [ "$1" = "branch" ] || [ "$1" = "rev-parse" ]; then exit 0; fi
exit 1`);
    await expect(captureGitBaseline(repo)).resolves.toMatchObject({ readable: false, branch: null, head: null });
  });

  it('treats empty successful branch and HEAD output as null and parses copy records defensively', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-git-baseline-empty-'));
    await fakeGit(`
if [ "$1" = "status" ]; then printf 'C  copied.txt\\0source.txt\\0'; exit 0; fi
if [ "$1" = "branch" ] || [ "$1" = "rev-parse" ]; then exit 0; fi
if [ "$1" = "diff" ]; then exit 0; fi
exit 1`);

    await expect(captureGitBaseline(repo)).resolves.toMatchObject({
      readable: true,
      branch: null,
      head: null,
      entries: { 'copied.txt': expect.any(String) }
    });
  });
});
