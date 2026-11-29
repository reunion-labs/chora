import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RESTORE_POINT_FILE,
  createRestorePoint,
  latestRestorePoint,
  newRestorePointId,
  readRestorePoint,
  removeStagingDirectories,
  restorePointDirectory,
  restorePointHints,
  restorePointRelativePath,
  restorePointsRoot,
  saveRestorePoint,
  transitionRestorePoint,
  type RestorePoint
} from './restore-points.js';
import type { ManifestRepo } from './types.js';

let taskRoot = '';

beforeEach(async () => {
  taskRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-restore-points-'));
});

afterEach(async () => {
  await fs.rm(taskRoot, { recursive: true, force: true });
});

const entry: ManifestRepo = {
  source: { canonical: 'canonical', value: 'value', type: 'local_path', preference: 'local-first', git_url: null, local_path: '/src/repo-a' },
  cache: '/cache/repo-a.git',
  path: 'repos/repo-a',
  base_ref: 'main',
  base_ref_resolved_sha: null,
  task_branch: 'task/x/repo-a/1',
  read_only: false,
  runtime: { checkout: { type: 'full' }, materialization: { type: 'worktree' } },
  fetch: { last_at: null, last_status: 'ok' }
} as unknown as ManifestRepo;

function point(id: string, overrides: Partial<RestorePoint> = {}): RestorePoint {
  return {
    schemaVersion: 1,
    id,
    taskId: 'abc12345',
    repo: 'repo-a',
    state: 'removed',
    createdAt: '2026-11-14T00:00:00.000Z',
    removedAt: '2026-11-14T00:00:01.000Z',
    restoredAt: null,
    discardedAt: null,
    force: false,
    backend: 'worktree',
    manifestEntry: entry,
    checkout: { path: 'repos/repo-a', present: true },
    head: { branch: null, sha: null },
    branches: [],
    bundle: null,
    stashes: [],
    sparseCheckout: null,
    snapshot: null,
    status: [],
    discarded: [],
    trashPath: null,
    ...overrides
  };
}

const ID_1 = '20261114T000000001Z-00000001';
const ID_2 = '20261114T000000002Z-00000002';

describe('restore point ids and paths', () => {
  it('builds sortable ids and task-relative paths', () => {
    const id = newRestorePointId(new Date('2026-11-14T02:03:04.123Z'));
    expect(id).toMatch(/^20261114T020304123Z-[0-9a-f]{8}$/);
    expect(newRestorePointId()).toMatch(/^\d{8}T\d{9}Z-[0-9a-f]{8}$/);
    expect(restorePointRelativePath('repo-a', id)).toBe(`context/restore-points/repo-a/${id}`);
    expect(restorePointDirectory(taskRoot, 'repo-a', id)).toBe(path.join(restorePointsRoot(taskRoot), 'repo-a', id));
  });
});

describe('restore point storage', () => {
  it('creates a point atomically, reads it back and returns the newest one while ignoring staging directories', async () => {
    expect(await latestRestorePoint(taskRoot, 'repo-a')).toBeNull();
    await createRestorePoint(taskRoot, point(ID_1), async (directory) => {
      await fs.writeFile(path.join(directory, 'extra.txt'), 'payload');
    });
    await createRestorePoint(taskRoot, point(ID_2), async () => undefined);
    expect(await fs.readFile(path.join(restorePointDirectory(taskRoot, 'repo-a', ID_1), 'extra.txt'), 'utf8')).toBe('payload');
    await fs.mkdir(path.join(restorePointsRoot(taskRoot), 'repo-a', `.staging-${'20261114T999999999Z-ffffffff'}`));

    expect((await latestRestorePoint(taskRoot, 'repo-a'))?.id).toBe(ID_2);
    expect(await readRestorePoint(taskRoot, 'repo-a', ID_1)).toMatchObject({ id: ID_1, state: 'removed' });
  });

  it('removes a half-built staging directory and rethrows when populating fails or the point is invalid', async () => {
    await expect(
      createRestorePoint(taskRoot, point(ID_1), async () => {
        throw new Error('populate failed');
      })
    ).rejects.toThrow('populate failed');
    await expect(createRestorePoint(taskRoot, point(ID_1, { taskId: '' }), async () => undefined)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Restore point validation failed.'
    });
    expect(await fs.readdir(path.join(restorePointsRoot(taskRoot), 'repo-a'))).toEqual([]);
    expect(await latestRestorePoint(taskRoot, 'repo-a')).toBeNull();
  });

  it('cleans leftover staging directories and nothing else', async () => {
    await createRestorePoint(taskRoot, point(ID_1), async () => undefined);
    const stale = path.join(restorePointsRoot(taskRoot), 'repo-a', `.staging-${ID_2}`);
    await fs.mkdir(path.join(stale, 'snapshot'), { recursive: true });
    await removeStagingDirectories(taskRoot, 'repo-a');
    await removeStagingDirectories(taskRoot, 'repo-never');
    expect(await fs.readdir(path.join(restorePointsRoot(taskRoot), 'repo-a'))).toEqual([ID_1]);
  });

  it('rethrows directory errors other than a missing one', async () => {
    await fs.mkdir(restorePointsRoot(taskRoot), { recursive: true });
    await fs.writeFile(path.join(restorePointsRoot(taskRoot), 'repo-a'), 'a file where the directory should be');
    await expect(latestRestorePoint(taskRoot, 'repo-a')).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  it('records state changes with their timestamps', async () => {
    const base = point(ID_1, { state: 'removing', removedAt: null });
    await createRestorePoint(taskRoot, base, async () => undefined);
    await transitionRestorePoint(taskRoot, base, 'removed');
    expect(await readRestorePoint(taskRoot, 'repo-a', ID_1)).toMatchObject({ state: 'removed', removedAt: expect.any(String) });
    await transitionRestorePoint(taskRoot, base, 'restoring');
    expect(await readRestorePoint(taskRoot, 'repo-a', ID_1)).toMatchObject({ state: 'restoring', restoredAt: null });
    await transitionRestorePoint(taskRoot, base, 'restored');
    expect(await readRestorePoint(taskRoot, 'repo-a', ID_1)).toMatchObject({ state: 'restored', restoredAt: expect.any(String) });
    await transitionRestorePoint(taskRoot, base, 'discarded');
    expect(await readRestorePoint(taskRoot, 'repo-a', ID_1)).toMatchObject({ state: 'discarded', discardedAt: expect.any(String) });
    base.state = 'removing';
    await saveRestorePoint(taskRoot, base);
    expect((await readRestorePoint(taskRoot, 'repo-a', ID_1)).state).toBe('removing');
  });
});

describe('restore point validation', () => {
  async function plant(id: string, content: string, repo = 'repo-a'): Promise<void> {
    const dir = restorePointDirectory(taskRoot, repo, id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, RESTORE_POINT_FILE), content);
  }

  it('reports a missing, malformed, invalid or misplaced restore point file as CONFIG_ERROR', async () => {
    await fs.mkdir(restorePointDirectory(taskRoot, 'repo-a', ID_1), { recursive: true });
    await expect(readRestorePoint(taskRoot, 'repo-a', ID_1)).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Restore point cannot be read.' });

    await plant(ID_1, '{ nope');
    await expect(readRestorePoint(taskRoot, 'repo-a', ID_1)).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Restore point is not valid JSON.' });

    await plant(ID_1, JSON.stringify({ ...point(ID_1), state: 'exploded' }));
    const invalid = await readRestorePoint(taskRoot, 'repo-a', ID_1).catch((error) => error);
    expect(invalid).toMatchObject({ code: 'CONFIG_ERROR', message: 'Restore point validation failed.' });
    expect(invalid.details.issues[0].path).toBe('state');

    await plant(ID_1, JSON.stringify(point(ID_2)));
    await expect(readRestorePoint(taskRoot, 'repo-a', ID_1)).rejects.toMatchObject({ message: 'Restore point does not match its directory.' });
    await plant(ID_1, JSON.stringify(point(ID_1, { repo: 'repo-b' })));
    await expect(readRestorePoint(taskRoot, 'repo-a', ID_1)).rejects.toMatchObject({ message: 'Restore point does not match its directory.' });
    await expect(latestRestorePoint(taskRoot, 'repo-a')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('keeps files named in a point inside the point directory', async () => {
    for (const file of ['/etc/passwd', '../outside', 'a/../../b']) {
      const bundle = { file, refs: [], commits: 0 };
      await expect(createRestorePoint(taskRoot, point(ID_1, { bundle }), async () => undefined)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
      const snapshot = { indexPatch: file, worktreePatch: null, files: [], intentToAdd: [] };
      await expect(createRestorePoint(taskRoot, point(ID_1, { snapshot }), async () => undefined)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    }
    await createRestorePoint(
      taskRoot,
      point(ID_1, { bundle: { file: 'repo.bundle', refs: ['HEAD'], commits: 1 }, snapshot: { indexPatch: 'snapshot/index.patch', worktreePatch: null, files: ['a'], intentToAdd: [] } }),
      async () => undefined
    );
  });
});

describe('restorePointHints', () => {
  it('hints only for repos whose newest point is removed, and never fails on an unreadable point', async () => {
    await createRestorePoint(taskRoot, point(ID_1), async () => undefined);
    await createRestorePoint(taskRoot, point(ID_1, { repo: 'repo-restored', state: 'restored' }), async () => undefined);
    await createRestorePoint(taskRoot, point(ID_1, { repo: 'repo-broken' }), async () => undefined);
    await fs.writeFile(path.join(restorePointDirectory(taskRoot, 'repo-broken', ID_1), RESTORE_POINT_FILE), 'garbage');

    const hints = await restorePointHints(taskRoot, ['repo-a', 'repo-restored', 'repo-broken', 'repo-none']);
    expect(hints).toEqual([
      {
        repo: 'repo-a',
        restorePointId: ID_1,
        removedAt: '2026-11-14T00:00:01.000Z',
        path: `context/restore-points/repo-a/${ID_1}`,
        hint: expect.stringContaining(`restore-repo --repo repo-a --restore-point ${ID_1}`)
      }
    ]);
  });
});

// A restore point as an earlier release wrote it for a standalone clone of a checkout provider (the type `clonetool` is arbitrary).
// The core knows no provider by name, yet the file must still read and validate: `backend` is the type of the provider that
// owned the repository.
const SHA_BASE = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
const SHA_TASK = '2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e';
const SHA_EXTRA = '3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f';
const SHA_STASH = '4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70';
const CLONE_ID = '20261114T093015123Z-9f3a7c1e';
const CLONE_POINT = {
  schemaVersion: 1,
  id: CLONE_ID,
  taskId: '0a1b2c3d',
  repo: 'gateway_app',
  state: 'removed',
  createdAt: '2026-11-14T09:30:15.123Z',
  removedAt: '2026-11-14T09:30:16.456Z',
  restoredAt: null,
  discardedAt: null,
  force: true,
  backend: 'clonetool',
  manifestEntry: {
    source: {
      canonical: 'git@code.example.com:web/gateway_app.git',
      value: 'git@code.example.com:web/gateway_app.git',
      type: 'git_url',
      preference: 'git-url-first',
      git_url: 'git@code.example.com:web/gateway_app.git',
      local_path: null
    },
    cache: '/home/dev/agent/cache/gateway_app.git',
    path: 'repos/web/gateway_app',
    base_ref: 'main',
    base_ref_resolved_sha: SHA_BASE,
    task_branch: 'task/example/app/0a1b2c3d',
    read_only: false,
    runtime: {
      businesses: ['webapp'],
      checkout: { type: 'clonetool' },
      materialization: { type: 'clonetool' },
      clonetool: { profiles: ['webapp-core'], to: ['apps/web'], from: [] }
    },
    fetch: { last_at: '2026-11-14T09:00:00.000Z', last_status: 'clonetool' }
  },
  checkout: { path: 'repos/web/gateway_app', present: true },
  head: { branch: 'task/example/app/0a1b2c3d', sha: SHA_TASK },
  branches: [
    { name: 'task/example/app/0a1b2c3d', sha: SHA_TASK },
    { name: 'user/extra', sha: SHA_EXTRA }
  ],
  bundle: {
    file: 'repo.bundle',
    refs: ['refs/heads/task/example/app/0a1b2c3d', 'refs/heads/user/extra', 'refs/chora/stash/0'],
    commits: 3
  },
  snapshot: { indexPatch: 'snapshot/index.patch', worktreePatch: null, files: ['notes/todo.txt'], intentToAdd: [] },
  stashes: [{ sha: SHA_STASH, message: 'On task/example/app/0a1b2c3d: wip' }],
  sparseCheckout: '/*\n!/ignored-dir/\n',
  status: ['M  README.md', '?? notes/todo.txt'],
  discarded: [],
  trashPath: 'archive/.removing-gateway_app-20261114T093015123Z-9f3a7c1e'
};

describe('restore points of a standalone clone', () => {
  const schemaDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'docs', 'json-schemas');
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  for (const schemaFile of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
    ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, schemaFile), 'utf8')), schemaFile);
  }
  const validate = (value: unknown) => {
    const check = ajv.getSchema('restore-point.schema.json')!;
    return { ok: check(value) as boolean, errors: JSON.stringify(check.errors) };
  };

  async function plant(value: unknown): Promise<void> {
    const dir = restorePointDirectory(taskRoot, 'gateway_app', CLONE_ID);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, RESTORE_POINT_FILE), JSON.stringify(value, null, 2));
  }

  it('reads an existing point whose backend is a provider type, with its provider runtime, stashes and sparse-checkout scope', async () => {
    await plant(CLONE_POINT);
    const read = await readRestorePoint(taskRoot, 'gateway_app', CLONE_ID);
    expect(read).toMatchObject({
      backend: 'clonetool',
      state: 'removed',
      force: true,
      stashes: [{ sha: SHA_STASH, message: 'On task/example/app/0a1b2c3d: wip' }],
      sparseCheckout: '/*\n!/ignored-dir/\n',
      bundle: { commits: 3 },
      manifestEntry: { runtime: { checkout: { type: 'clonetool' }, clonetool: { profiles: ['webapp-core'], to: ['apps/web'], from: [] } } }
    });
    expect((await latestRestorePoint(taskRoot, 'gateway_app'))?.id).toBe(CLONE_ID);
  });

  it('validates a clone point, and a worktree point without the standalone-clone fields filled, against the generic schema', () => {
    const clone = validate(CLONE_POINT);
    expect(clone.ok, clone.errors).toBe(true);
    const worktree = validate({ ...CLONE_POINT, backend: 'worktree', stashes: [], sparseCheckout: null });
    expect(worktree.ok, worktree.errors).toBe(true);
    for (const backend of ['', 7, null]) expect(validate({ ...CLONE_POINT, backend }).ok).toBe(false);
  });

  it('rejects an empty backend, and a backend that is not a string', async () => {
    for (const backend of ['', 7]) {
      await plant({ ...CLONE_POINT, backend });
      const error = await readRestorePoint(taskRoot, 'gateway_app', CLONE_ID).catch((failure) => failure);
      expect(error).toMatchObject({ code: 'CONFIG_ERROR', message: 'Restore point validation failed.' });
      expect(error.details.issues).toEqual([expect.objectContaining({ path: 'backend' })]);
    }
  });

  it('keeps asking for the fields of a clone: a point without stashes or sparseCheckout is invalid', async () => {
    for (const field of ['stashes', 'sparseCheckout']) {
      const incomplete: Record<string, unknown> = { ...CLONE_POINT };
      delete incomplete[field];
      await plant(incomplete);
      await expect(readRestorePoint(taskRoot, 'gateway_app', CLONE_ID)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
      expect(validate(incomplete).ok).toBe(false);
    }
  });
});
