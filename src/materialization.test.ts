import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resetTestDistribution, useFakeCheckoutProvider } from './testing/index.js';
import { repoWorkingPath } from './manifest.js';
import { materializationType, repoUsesMirror, sourceMaterializationPath } from './materialization.js';
import { git } from './shell.js';
import type { ManifestRepo } from './types.js';
import { addWorktreeAtCommit } from './worktree.js';

function repoWithMaterialization(materialization: unknown): ManifestRepo {
  return {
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
    task_branch: 'task/materialization/repo-a/id',
    read_only: false,
    runtime: { checkout: { type: 'full' }, materialization },
    fetch: { last_at: null, last_status: 'unknown' }
  };
}

describe('materialization and worktree boundaries', () => {
  afterEach(() => resetTestDistribution());

  it('classifies every supported materialization and rejects malformed private inputs', () => {
    useFakeCheckoutProvider();
    const worktree = repoWithMaterialization({ type: 'worktree' });
    const source = repoWithMaterialization({
      type: 'dangerously-cursor-source',
      cursor_only: true,
      source_path: './source/repo-a'
    });
    const fake = repoWithMaterialization({ type: 'fake' });

    expect(materializationType(worktree)).toBe('worktree');
    expect(repoUsesMirror(worktree)).toBe(true);
    expect(sourceMaterializationPath(worktree)).toBeNull();
    expect(materializationType(source)).toBe('dangerously-cursor-source');
    expect(repoUsesMirror(source)).toBe(false);
    expect(sourceMaterializationPath(source)).toBe(path.resolve('./source/repo-a'));
    expect(materializationType(fake)).toBe('fake');
    expect(repoUsesMirror(fake)).toBe(false);
    expect(sourceMaterializationPath(fake)).toBeNull();
    // A provider whose repos are worktrees of the shared mirror counts as mirror-backed (and has no restore block, which describes a standalone clone).
    useFakeCheckoutProvider({ usesMirror: true, restore: undefined });
    expect(repoUsesMirror(fake)).toBe(true);
    // A manifest naming a checkout type no loaded plugin provides keeps its recorded type.
    resetTestDistribution();
    const unprovided = repoWithMaterialization({ type: 'fake' });
    unprovided.runtime.checkout = { type: 'fake' };
    expect(materializationType(unprovided)).toBe('fake');
    // Without its provider the type may still use a mirror, so it is treated as mirror-backed.
    expect(repoUsesMirror(unprovided)).toBe(true);
    useFakeCheckoutProvider();

    const sourceWithoutPath = repoWithMaterialization({ type: 'dangerously-cursor-source', cursor_only: true });
    expect(sourceMaterializationPath(sourceWithoutPath)).toBeNull();
    expect(() => repoWorkingPath('/task', sourceWithoutPath)).toThrow('missing its source path');

    const noMaterialization = repoWithMaterialization(null);
    expect(sourceMaterializationPath(noMaterialization)).toBeNull();
    expect(() => materializationType(noMaterialization)).toThrow('Unsupported manifest materialization type: undefined');
    expect(() => repoWorkingPath('/task', noMaterialization)).toThrow('Unsupported manifest materialization type: undefined');
    expect(() => materializationType(repoWithMaterialization({ type: 'removed-backend' }))).toThrow(
      'Unsupported manifest materialization type: removed-backend'
    );
  });

  it('adds an existing mirror branch without resetting it', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-worktree-existing-branch-'));
    const source = path.join(root, 'source');
    const mirror = path.join(root, 'mirror.git');
    const repoPath = path.join(root, 'task-repo');
    await fs.mkdir(source);
    git(['init', '-b', 'main'], source);
    git(['config', 'user.email', 'test@example.local'], source);
    git(['config', 'user.name', 'Materialization Test'], source);
    await fs.writeFile(path.join(source, 'README.md'), '# source\n');
    git(['add', '.'], source);
    git(['commit', '-m', 'init'], source);
    const sha = git(['rev-parse', 'HEAD'], source).stdout.trim();
    git(['clone', '--bare', source, mirror]);

    addWorktreeAtCommit({
      mirror,
      repoName: 'repo-a',
      repoPath,
      taskBranch: 'main',
      sha,
      origin: source,
      resetBranch: false,
      checkoutWorkers: 1
    });

    expect(git(['branch', '--show-current'], repoPath).stdout.trim()).toBe('main');
    expect(git(['rev-parse', 'HEAD'], repoPath).stdout.trim()).toBe(sha);
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(source);
  });
});
