// remove-repo and restore-repo refuse a repository whose checkout they cannot handle, before anything changes:
// a provider without a `restore` block, a checkout type no loaded plugin provides and the deprecated source backend.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckoutProvider, CheckoutRestore } from './plugin-api.js';
import {
  addBusinessRepo, fakeCheckoutProvider, fakePlugin, git, initRoot, makeSourceRepo, readManifest, removeReposFromTask, resetTestDistribution,
  restoreReposToTask, runCli, startTask, useDistribution, useFakeCheckoutProvider, writeRegistry
} from './testing/index.js';

const schemaDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'docs', 'json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const schemaFile of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, schemaFile), 'utf8')), schemaFile);
}

function expectSchemaValid(schemaName: string, label: string, value: unknown): void {
  const validate = ajv.getSchema(schemaName);
  if (!validate) {
    throw new Error(`${schemaName} is not registered`);
  }
  if (!validate(value)) {
    throw new Error(`${schemaName} rejected ${label}: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

const UNSUPPORTED_MESSAGE = 'Repository gateway_app uses the fake checkout type, which remove-repo and restore-repo do not support.';
// No loaded provider can restore its clones in these tests, so only the worktree is named.
const UNSUPPORTED_HINT = 'Only worktree checkouts can be removed and restored.';
const NOT_LOADED_MESSAGE = "Checkout type 'fake' needs a plugin that is not loaded.";

let base = '';
let root = '';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remove-refusals-'));
  root = path.join(base, 'root');
  const gitconfig = path.join(base, 'user.gitconfig');
  await fs.writeFile(gitconfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  const sources = path.join(base, 'sources');
  const liveSource = await makeSourceRepo(sources, 'live-source');
  const remote = path.join(sources, 'gateway_app.git');
  git(['clone', '--quiet', '--bare', liveSource, remote]);
  const plainSource = await makeSourceRepo(sources, 'repo-a');
  await writeRegistry(root, {
    repos: {
      gateway_app: { local_path: liveSource, git_url: remote, source_preference: 'git-url-first', base_ref: 'main', read_only: false },
      'repo-a': { local_path: plainSource, source_preference: 'local-first', base_ref: 'main', read_only: false }
    }
  });
  await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: ['pkg-a'] });
});

afterEach(async () => {
  resetTestDistribution();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (error: unknown) => error
  );
}

interface Fixture {
  slug: string;
  taskRoot: string;
  repoPath: string;
}

async function startClone(slug: string): Promise<Fixture> {
  const started = await startTask(root, slug, [], { goal: 'Refuse' }, { deps: 'off', refreshLocal: false, businessRepoPairs: ['webapp/gateway_app'] });
  const taskRoot = started.taskRoot as string;
  return { slug, taskRoot, repoPath: path.join(taskRoot, (await readManifest(taskRoot)).repos.gateway_app.path) };
}

const pointsDirectory = (taskRoot: string) => path.join(taskRoot, 'context', 'restore-points');

async function pointFile(taskRoot: string): Promise<string> {
  const directory = path.join(pointsDirectory(taskRoot), 'gateway_app');
  const [id] = (await fs.readdir(directory)).filter((name) => !name.startsWith('.staging-'));
  return path.join(directory, id, 'restore-point.json');
}

// What a refused command must leave alone.
async function snapshotOf(fixture: Fixture): Promise<Record<string, unknown>> {
  return {
    manifest: await fs.readFile(path.join(fixture.taskRoot, 'context', 'manifest.yaml'), 'utf8'),
    checkout: existsSync(fixture.repoPath),
    points: existsSync(pointsDirectory(fixture.taskRoot)) ? await fs.readFile(await pointFile(fixture.taskRoot), 'utf8') : null
  };
}

describe('a provider without a restore block', () => {
  it('refuses remove-repo, also as a dry run, before anything changes', async () => {
    useFakeCheckoutProvider({ restore: undefined });
    const fixture = await startClone('no-restore-remove');
    const before = await snapshotOf(fixture);
    for (const dryRun of [true, false]) {
      const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { dryRun, force: true }));
      expect(error).toMatchObject({
        code: 'VALIDATION_ERROR', exitCode: 1, message: UNSUPPORTED_MESSAGE, hint: UNSUPPORTED_HINT, details: { repo: 'gateway_app', checkoutType: 'fake' }
      });
    }
    expect(await snapshotOf(fixture)).toEqual(before);
    expect(existsSync(pointsDirectory(fixture.taskRoot))).toBe(false);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual(['gateway_app']);
  });

  it('refuses restore-repo for a restore point of that type, also as a dry run, and leaves the point restorable', async () => {
    useFakeCheckoutProvider();
    const fixture = await startClone('no-restore-restore');
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    const before = await snapshotOf(fixture);
    expect(JSON.parse(before.points as string)).toMatchObject({ backend: 'fake', state: 'removed' });

    // The same root, now with a distribution whose provider cannot recreate its clones.
    useFakeCheckoutProvider({ restore: undefined });
    for (const dryRun of [true, false]) {
      const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app'], { dryRun }));
      expect(error).toMatchObject({
        code: 'VALIDATION_ERROR', exitCode: 1, message: UNSUPPORTED_MESSAGE, hint: UNSUPPORTED_HINT, details: { repo: 'gateway_app', checkoutType: 'fake' }
      });
    }
    expect(await snapshotOf(fixture)).toEqual(before);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toEqual([]);

    // Nothing was spent: a distribution that can restore it brings it back.
    useFakeCheckoutProvider();
    expect((await restoreReposToTask(root, fixture.taskRoot, ['gateway_app'])).restoredRepos).toEqual(['gateway_app']);
    expect(existsSync(path.join(fixture.repoPath, 'README.md'))).toBe(true);
  });

  it('checks the restore point of another task, and the state of the point, before it asks the provider', async () => {
    useFakeCheckoutProvider();
    const fixture = await startClone('no-restore-order');
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    useFakeCheckoutProvider({ restore: undefined });
    const file = await pointFile(fixture.taskRoot);
    const original = await fs.readFile(file, 'utf8');

    await fs.writeFile(file, original.replace(/"taskId": "[^"]+"/, '"taskId": "someone-else"'));
    expect(await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true }))).toMatchObject({
      code: 'VALIDATION_ERROR', message: 'The restore point of gateway_app belongs to another task.'
    });

    await fs.writeFile(file, original.replace('"state": "removed"', '"state": "discarded"'));
    expect(await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app'], { dryRun: true }))).toMatchObject({
      code: 'BLOCKING_STATE', message: 'The latest restore point of gateway_app is discarded, not removed.'
    });
  });
});

describe('a checkout type that no loaded plugin provides', () => {
  it('refuses remove-repo, also as a dry run, with CONFIG_ERROR and changes nothing', async () => {
    useFakeCheckoutProvider();
    const fixture = await startClone('not-loaded-remove');
    const before = await snapshotOf(fixture);
    resetTestDistribution();
    for (const dryRun of [true, false]) {
      const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['gateway_app'], { dryRun, force: true }));
      expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, message: NOT_LOADED_MESSAGE, details: { checkoutType: 'fake' } });
    }
    expect(await snapshotOf(fixture)).toEqual(before);
  });

  it('refuses restore-repo, also as a dry run, with CONFIG_ERROR and leaves the point restorable', async () => {
    useFakeCheckoutProvider();
    const fixture = await startClone('not-loaded-restore');
    await removeReposFromTask(root, fixture.taskRoot, ['gateway_app']);
    const before = await snapshotOf(fixture);
    resetTestDistribution();
    for (const dryRun of [true, false]) {
      const error = await caught(restoreReposToTask(root, fixture.taskRoot, ['gateway_app'], { dryRun }));
      expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, message: NOT_LOADED_MESSAGE, details: { checkoutType: 'fake' } });
    }
    expect(await snapshotOf(fixture)).toEqual(before);

    useFakeCheckoutProvider();
    expect((await restoreReposToTask(root, fixture.taskRoot, ['gateway_app'])).restoredRepos).toEqual(['gateway_app']);
  });
});

describe('the hint of a refusal names the checkouts that can be removed and restored', () => {
  // A provider of its own type, flag and runtime key whose restore block is the fake one, with the given label.
  function provider(type: string, restore: 'label' | 'no label' | 'none', label = type.toUpperCase()): CheckoutProvider {
    const { cloneStep, clone, checkoutBranch } = fakeCheckoutProvider().restore as CheckoutRestore;
    const block: CheckoutRestore = restore === 'label' ? { label, cloneStep, clone, checkoutBranch } : { cloneStep, clone, checkoutBranch };
    return fakeCheckoutProvider({
      type, runtimeKey: type, cli: { options: [{ flags: `--${type}-sel <value>`, description: type }], fromOptions: () => ({ type }) },
      restore: restore === 'none' ? undefined : block
    });
  }

  const load = (...providers: CheckoutProvider[]) => useDistribution({ plugins: providers.map((item) => fakePlugin(`plugin-${item.type}`, { checkoutProviders: [item] })) });
  const hint = (listed: string) => `Only ${listed} checkouts can be removed and restored.`;

  // The task holds a source-backed repo, which the commands always refuse, and a repo of the provider `fake`, which
  // they refuse when no loaded `fake` provider has a restore block.
  async function refusals(slug: string): Promise<{ source: Fixture; fake: Fixture }> {
    useFakeCheckoutProvider({ restore: undefined });
    const source = await startTask(root, `${slug}-source`, ['repo-a'], { goal: 'Hint' }, { deps: 'off', refreshLocal: false, repoBackend: 'dangerously-cursor-source' });
    return { source: { slug: `${slug}-source`, taskRoot: source.taskRoot as string, repoPath: '' }, fake: await startClone(`${slug}-fake`) };
  }

  async function hintsOf({ source, fake }: { source: Fixture; fake: Fixture }): Promise<string[]> {
    const hints: string[] = [];
    for (const [fixture, repo] of [[source, 'repo-a'], [fake, 'gateway_app']] as const) {
      for (const dryRun of [true, false]) {
        hints.push((await caught(removeReposFromTask(root, fixture.taskRoot, [repo], { dryRun }))).hint);
      }
    }
    return hints;
  }

  it('names only the worktree when no loaded provider has a restore block, and does not list a provider that has none', async () => {
    const fixtures = await refusals('hint-none');
    expect(await hintsOf(fixtures)).toEqual(Array(4).fill(hint('worktree')));
    resetTestDistribution();
    expect((await caught(removeReposFromTask(root, fixtures.source.taskRoot, ['repo-a'], { dryRun: true }))).hint).toBe(hint('worktree'));
    load(provider('alpha', 'none'));
    expect((await caught(removeReposFromTask(root, fixtures.source.taskRoot, ['repo-a'], { dryRun: true }))).hint).toBe(hint('worktree'));
  });

  it('adds the label of a provider that has a restore block, or its type when it gives none', async () => {
    const fixtures = await refusals('hint-one');
    load(fakeCheckoutProvider({ restore: undefined }), provider('alpha', 'label', 'Alpha'));
    expect(await hintsOf(fixtures)).toEqual(Array(4).fill(hint('worktree and Alpha')));
    load(fakeCheckoutProvider({ restore: undefined }), provider('beta', 'no label'));
    expect(await hintsOf(fixtures)).toEqual(Array(4).fill(hint('worktree and beta')));
  });

  it('lists the label of the fake provider, which is Fake', async () => {
    const fixtures = await refusals('hint-fake');
    // The source-backed repo is refused whichever providers are loaded; the fake one is supported now.
    useFakeCheckoutProvider();
    expect((await caught(removeReposFromTask(root, fixtures.source.taskRoot, ['repo-a'], { dryRun: true }))).hint).toBe(hint('worktree and Fake'));
    const supported = await removeReposFromTask(root, fixtures.fake.taskRoot, ['gateway_app'], { dryRun: true });
    expect(supported.removedRepos).toEqual(['gateway_app']);
  });

  it('joins several providers in load order: A, B and C, skipping the ones without a restore block', async () => {
    const fixtures = await refusals('hint-many');
    load(provider('alpha', 'label', 'Alpha'), fakeCheckoutProvider({ restore: undefined }), provider('beta', 'no label'));
    expect(await hintsOf(fixtures)).toEqual(Array(4).fill(hint('worktree, Alpha and beta')));
    load(provider('alpha', 'label', 'Alpha'), provider('beta', 'no label'), provider('gamma', 'label', 'Gamma'), fakeCheckoutProvider({ restore: undefined }));
    expect(await hintsOf(fixtures)).toEqual(Array(4).fill(hint('worktree, Alpha, beta and Gamma')));
  });
});

describe('the refusals through the CLI', () => {
  const envelope = (text: string) => JSON.parse(text) as { ok: boolean; command: string; error: { code: string; message: string; hint?: string; details?: Record<string, unknown> } };

  it('prints a VALIDATION_ERROR envelope with exit code 1 for a provider without restore support', async () => {
    useFakeCheckoutProvider({ restore: undefined });
    const fixture = await startClone('cli-no-restore');
    for (const args of [['remove-repo', fixture.slug, '--repo', 'gateway_app'], ['remove-repo', fixture.slug, '--repo', 'gateway_app', '--dry-run']]) {
      const result = await runCli(['--json', ...args], { root });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe('');
      const failure = envelope(result.stderr);
      expectSchemaValid('command-result.schema.json', 'unsupported remove', failure);
      expect(failure).toMatchObject({
        ok: false, command: 'remove-repo', error: { code: 'VALIDATION_ERROR', message: UNSUPPORTED_MESSAGE, hint: UNSUPPORTED_HINT, details: { repo: 'gateway_app', checkoutType: 'fake' } }
      });
    }
    const text = await runCli(['remove-repo', fixture.slug, '--repo', 'gateway_app'], { root });
    expect(text.exitCode).toBe(1);
    expect(text.stderr).toContain(`VALIDATION_ERROR: ${UNSUPPORTED_MESSAGE}`);
    expect(existsSync(fixture.repoPath)).toBe(true);
  });

  it('prints the same envelope for restore-repo of a point whose provider cannot restore it, as a dry run and for real', async () => {
    useFakeCheckoutProvider();
    const fixture = await startClone('cli-no-restore-restore');
    expect((await runCli(['--json', 'remove-repo', fixture.slug, '--repo', 'gateway_app'], { root })).exitCode).toBe(0);
    useFakeCheckoutProvider({ restore: undefined });
    for (const extra of [[], ['--dry-run']]) {
      const result = await runCli(['--json', 'restore-repo', fixture.slug, '--repo', 'gateway_app', ...extra], { root });
      expect(result.exitCode).toBe(1);
      const failure = envelope(result.stderr);
      expectSchemaValid('command-result.schema.json', 'unsupported restore', failure);
      expect(failure).toMatchObject({
        ok: false, command: 'restore-repo', error: { code: 'VALIDATION_ERROR', message: UNSUPPORTED_MESSAGE, hint: UNSUPPORTED_HINT, details: { repo: 'gateway_app', checkoutType: 'fake' } }
      });
    }
    expect(existsSync(fixture.repoPath)).toBe(false);
  });

  it('prints a CONFIG_ERROR envelope with exit code 3 when no loaded plugin provides the checkout type', async () => {
    useFakeCheckoutProvider();
    const fixture = await startClone('cli-not-loaded');
    expect((await runCli(['--json', 'remove-repo', fixture.slug, '--repo', 'gateway_app'], { root })).exitCode).toBe(0);
    useFakeCheckoutProvider();
    const second = await startClone('cli-not-loaded-two');
    resetTestDistribution();
    for (const [command, slug] of [['remove-repo', second.slug], ['restore-repo', fixture.slug]]) {
      for (const extra of [[], ['--dry-run']]) {
        const result = await runCli(['--json', command, slug, '--repo', 'gateway_app', ...extra], { root });
        expect(result.exitCode).toBe(3);
        const failure = envelope(result.stderr);
        expectSchemaValid('command-result.schema.json', `${command} without the plugin`, failure);
        expect(failure).toMatchObject({ ok: false, command, error: { code: 'CONFIG_ERROR', message: NOT_LOADED_MESSAGE, details: { checkoutType: 'fake' } } });
      }
    }
    expect(existsSync(second.repoPath)).toBe(true);
  });

  it('prints a VALIDATION_ERROR envelope for the deprecated dangerously-cursor-source backend with the generic hint', async () => {
    const started = await startTask(root, 'cli-cursor-source', ['repo-a'], { goal: 'Refuse' }, { deps: 'off', refreshLocal: false, repoBackend: 'dangerously-cursor-source' });
    const result = await runCli(['--json', 'remove-repo', 'cli-cursor-source', '--repo', 'repo-a'], { root });
    expect(result.exitCode).toBe(1);
    const failure = envelope(result.stderr);
    expectSchemaValid('command-result.schema.json', 'cursor source remove', failure);
    expect(failure).toMatchObject({
      ok: false,
      command: 'remove-repo',
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Repository repo-a uses the deprecated dangerously-cursor-source backend, which remove-repo and restore-repo do not support.',
        hint: UNSUPPORTED_HINT,
        details: { repo: 'repo-a' }
      }
    });
    expect(existsSync(path.join(started.taskRoot as string, 'context', 'restore-points'))).toBe(false);
  });
});
