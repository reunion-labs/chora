import { Ajv2020 } from 'ajv/dist/2020.js';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRegisteredCache } from './cache.js';
import { initRoot } from './init.js';
import { setPoolRepo } from './pool-config.js';
import { fillPool, type PoolRepoFill } from './pool-fill.js';
import { acquirePoolLock, listPool, poolPaths } from './pool-store.js';
import { readRegistry, requireRepo, scanRepos } from './registry.js';
import { git } from './shell.js';

// pool-fill.test.ts checks the result of a fill against the schema nowhere; pool-admin.test.ts
// only for a fill that succeeds. This is the result of a fill in each state it can report.
const schemaDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'docs', 'json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const file of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, file), 'utf8')), file);
}

function expectValid(value: unknown): void {
  const validate = ajv.getSchema('pool-fill-result.schema.json');
  if (!validate || !validate(value)) {
    throw new Error(`pool-fill-result.schema.json rejected ${JSON.stringify(value)}: ${JSON.stringify(validate?.errors)}`);
  }
}

const IDENTITY = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
let base = '';
let root = '';
let source = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-pool-fill-schema-'));
  root = path.join(base, 'root');
  await fs.writeFile(path.join(base, 'user.gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(base, 'user.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  source = path.join(base, 'sources', 'alpha');
  await fs.mkdir(source, { recursive: true });
  for (let index = 0; index < 30; index += 1) {
    await fs.writeFile(path.join(source, `file-${index}.txt`), `alpha ${index}\n`);
  }
  git(['init', '-q', '-b', 'main'], source);
  git(['add', '-A'], source);
  git([...IDENTITY, 'commit', '-q', '-m', 'init'], source);
  await scanRepos(root, path.dirname(source), true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

async function fill(): Promise<PoolRepoFill> {
  const result = await fillPool(root, ['alpha'], { settleMs: 0 });
  expectValid(result);
  return result.repos[0];
}

describe('the result of pool fill, whatever it reports', () => {
  it('is disabled, skipped, busy or failed, and matches the schema each time', async () => {
    expect(await fill()).toMatchObject({ status: 'disabled', reason: 'not-configured' });
    await setPoolRepo(root, 'alpha', { depth: '0' });
    expect(await fill()).toMatchObject({ status: 'disabled', reason: 'depth-0' });

    await setPoolRepo(root, 'alpha', { depth: '1', maxSize: '1g' });
    expect(await fill()).toMatchObject({ status: 'skipped', reason: 'mirror-missing' });

    await fetchRegisteredCache(root, 'alpha', requireRepo(await readRegistry(root), 'alpha'));
    const lock = await acquirePoolLock(poolPaths(root, 'alpha'));
    expect(await fill()).toMatchObject({ status: 'busy', reason: 'fill-running' });
    await lock!.release();

    await setPoolRepo(root, 'alpha', { baseRef: 'no-such-branch' });
    const failed = await fill();
    expect(failed).toMatchObject({ status: 'failed', built: [] });
    expect(failed.error).toEqual(expect.any(String));
  });

  it('reports what it built, advanced, discarded and cleaned, and the disk cap', async () => {
    await fetchRegisteredCache(root, 'alpha', requireRepo(await readRegistry(root), 'alpha'));
    await setPoolRepo(root, 'alpha', { depth: '2', maxSize: '1g', maxDrift: '50' });
    expect((await fill()).built).toHaveLength(2);

    // The base moves, the depth shrinks, and a process that is gone left a claim behind.
    await fs.appendFile(path.join(source, 'file-0.txt'), 'moved\n');
    git(['add', '-A'], source);
    git([...IDENTITY, 'commit', '-q', '-m', 'moved'], source);
    await setPoolRepo(root, 'alpha', { depth: '1' });
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    await fs.mkdir(poolPaths(root, 'alpha').claimed, { recursive: true });
    await fs.writeFile(path.join(poolPaths(root, 'alpha').claimed, `deadbeef.${dead}.1.json`), '{}');
    const result = await fill();
    expect(result).toMatchObject({
      status: 'ok',
      advanced: [expect.objectContaining({ changedPaths: 1 })],
      discarded: [expect.objectContaining({ reason: 'excess' })],
      cleaned: [{ kind: 'stale-claim', id: 'deadbeef' }]
    });
    expect((await listPool(poolPaths(root, 'alpha'))).ready).toHaveLength(1);

    // A cap that fits one entry stops the build of the second.
    await setPoolRepo(root, 'alpha', { depth: '3', maxSize: '400' });
    expect(await fill()).toMatchObject({ status: 'ok', degraded: 'disk-cap', built: [] });
  });
});
