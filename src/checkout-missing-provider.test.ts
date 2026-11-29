// A task or business entry whose checkout type has no loaded provider: it still
// parses, status/ls/end work, and everything that needs the provider refuses.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { activeMirrorReferences } from './cache.js';
import { listBusinesses, readBusinessRegistry } from './business.js';
import { checkoutType } from './checkout-providers.js';
import { resetDistribution, setDistribution } from './distribution.js';
import { selectedHookDirectories } from './hooks-selection.js';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { materializationType, repoUsesMirror } from './materialization.js';
import { rootPaths } from './paths.js';
import { setPluginRegistry } from './plugins.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { addReposToTask, doctorTask, startTask, statusTask } from './task.js';
import { taskSurfaceContents } from './templates.js';

const schemas = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'docs', 'json-schemas');
const temporaries: string[] = [];
let root: string;
let taskRoot: string;

async function temp(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'missing-provider-'));
  temporaries.push(directory);
  return directory;
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCliEntrypoint(['node', 'chora', '--root', root, '--json', '--no-auto-update', ...args], {
    stdout: (value) => stdout.push(value), stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']), setExitCode: (value) => { exitCode = value; }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}

async function commit(directory: string): Promise<void> {
  await fs.writeFile(path.join(directory, 'README.md'), '# repo\n');
  git(['init', '-b', 'main'], directory, true);
  git(['config', 'user.email', 'missing@example.local'], directory);
  git(['config', 'user.name', 'Missing'], directory);
  git(['add', '.'], directory);
  git(['commit', '-m', 'init'], directory);
}

beforeEach(async () => {
  root = await temp();
  const sources = await temp();
  await initRoot(root);
  for (const name of ['repo-a', 'repo-b']) {
    await fs.mkdir(path.join(sources, name));
    await commit(path.join(sources, name));
  }
  await scanRepos(root, sources, true);
  taskRoot = (await startTask(root, 'missing-provider', ['repo-a'], {}, { deps: 'off', refreshLocal: false })).taskRoot as string;
  // Make repo-a look like a Sparo task, as a distribution without the Sparo plugin would find it.
  const file = path.join(taskRoot, 'context', 'manifest.yaml');
  const manifest = YAML.parse(await fs.readFile(file, 'utf8'));
  manifest.repos['repo-a'].runtime = {
    checkout: { type: 'sparo' }, materialization: { type: 'sparo' }, sparo: { profiles: [], to: ['app'], from: [] }
  };
  await fs.writeFile(file, YAML.stringify(manifest));
  await fs.writeFile(rootPaths(root).businesses, YAML.stringify({
    businesses: { shop: { repos: { 'repo-a': { checkout: { type: 'sparo', profiles: [], to: ['app'], from: [] } } } } }
  }));
  setDistribution({ plugins: [] });
});

afterEach(async () => {
  resetDistribution();
  setPluginRegistry({ records: [], plugins: [] });
  for (const directory of temporaries.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

describe('without a provider for the checkout type', () => {
  it('parses the manifest and the business registry and reads the type', async () => {
    const manifest = await readManifest(taskRoot);
    const repo = manifest.repos['repo-a'];
    expect(checkoutType(repo)).toBe('sparo');
    expect(materializationType(repo)).toBe('sparo');
    // Unknown type: conservatively mirror-backed, so cache rebuild never drops a mirror it may use.
    expect(repoUsesMirror(repo)).toBe(true);
    expect((await readBusinessRegistry(root)).businesses.shop.repos['repo-a'].checkout).toMatchObject({ type: 'sparo', to: ['app'] });
    expect(await listBusinesses(root)).toEqual([{ business: 'shop', repos: ['repo-a'] }]);
    expect(await selectedHookDirectories(path.join(taskRoot, 'repos/repo-a'), repo)).toEqual([]);
  });

  it('keeps the mirror of such a task referenced so cache rebuild and gc cannot drop it', async () => {
    const manifest = await readManifest(taskRoot);
    expect(await activeMirrorReferences(root)).toEqual({ [manifest.repos['repo-a'].cache]: [taskRoot] });
  });

  it('keeps status, ls and end working', async () => {
    const status = (await statusTask(taskRoot)).repos as Record<string, Record<string, unknown>>;
    expect(status['repo-a']).toMatchObject({ checkout: { type: 'sparo' }, materialization: 'sparo' });
    expect(status['repo-a']).not.toHaveProperty('sparo');
    const listed = await runCli(['ls']);
    expect(listed.exitCode).toBe(0);
    const ended = await runCli(['end', 'missing-provider', '--dry-run']);
    expect(ended.exitCode, ended.stderr).toBe(0);
    expect(JSON.parse(ended.stdout).data.dryRun).toBe(true);
  });

  it('reports one checkout-provider error check per such repo and no Sparo checks', async () => {
    const result = await doctorTask(taskRoot);
    const checks = result.checks as Array<Record<string, unknown>>;
    expect(checks.filter((check) => check.check === 'checkout-provider')).toEqual([
      { repo: 'repo-a', check: 'checkout-provider', checkoutType: 'sparo', actual: 'not-loaded', ok: false, state: 'error', category: 'plugins' }
    ]);
    expect(checks.some((check) => String(check.check).startsWith('sparo-'))).toBe(false);
    expect(result).toMatchObject({ ok: false, health: 'unhealthy', operational: false });
    const validate = new Ajv2020({ strict: false }).compile(JSON.parse(await fs.readFile(path.join(schemas, 'doctor-result.schema.json'), 'utf8')));
    expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
  });

  it('renders the checkout type in the task files, without provider lines or rule', async () => {
    const contents = taskSurfaceContents(taskRoot, await readManifest(taskRoot));
    expect(contents['AGENTS.md']).toContain('  - Checkout: sparo\n  - Materialization: sparo\n  - Businesses: None');
    expect(contents['AGENTS.md']).not.toMatch(/Sparo/);
    const result = await doctorTask(taskRoot);
    expect((result.checks as Array<Record<string, unknown>>).find((check) => check.check === 'file:AGENTS.md')).toMatchObject({ actual: 'content-drift' });
  });

  it('refuses to resume the task, as CONFIG_ERROR naming the checkout type', async () => {
    await expect(startTask(root, 'missing-provider', ['repo-a'], {}, { deps: 'off', refreshLocal: false })).rejects.toMatchObject({
      code: 'CONFIG_ERROR', exitCode: 3, details: { checkoutType: 'sparo' }
    });
  });

  it('refuses add-repo to a task that holds such a repo', async () => {
    await expect(addReposToTask(root, taskRoot, ['repo-b'], {}, { deps: 'off', refreshLocal: false })).rejects.toMatchObject({
      code: 'CONFIG_ERROR', details: { checkoutType: 'sparo' }
    });
  });

  it('refuses to start a task from such a business entry', async () => {
    const result = await runCli(['start', 'from-business', '--business-all', 'shop']);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stderr).error).toMatchObject({ code: 'CONFIG_ERROR', details: { checkoutType: 'sparo' } });
    const dry = await runCli(['start', 'from-business', '--business-all', 'shop', '--dry-run']);
    expect(dry.exitCode).toBe(3);
  });

  it('rejects business add for a type no plugin provides and lists only the known types', async () => {
    const result = await runCli(['business', 'add', 'shop', '--repo', 'repo-a', '--checkout', 'sparo']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr).error).toMatchObject({ code: 'VALIDATION_ERROR', hint: 'Use --checkout full.' });
  });
});
