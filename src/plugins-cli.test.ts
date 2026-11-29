import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import type { Plugin } from './plugin-api.js';
import { setPluginRegistry, loadPlugins, pluginsConfigPath } from './plugins.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { doctorTask, startTask } from './task.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemas = path.join(repoRoot, 'docs', 'json-schemas');
const temporaries: string[] = [];

async function temp(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'plugins-cli-'));
  temporaries.push(directory);
  return directory;
}

async function validator(file: string) {
  return new Ajv2020({ strict: false }).compile(JSON.parse(await fs.readFile(path.join(schemas, file), 'utf8')));
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCliEntrypoint(['node', 'chora', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => { exitCode = value; }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}

async function configure(root: string, entries: unknown[]): Promise<void> {
  await fs.mkdir(path.join(root, '.chora'), { recursive: true });
  await fs.writeFile(pluginsConfigPath(root), YAML.stringify({ schema_version: 1, plugins: entries }));
}

// Most tests here are about plugins they load themselves; the distribution context passes none of its own.
beforeEach(() => {
  setDistribution({ plugins: [] });
});

afterEach(async () => {
  resetDistribution();
  setPluginRegistry({ records: [], plugins: [] });
  vi.restoreAllMocks();
  for (const directory of temporaries.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

describe('plugins list', () => {
  it('lists nothing for a root without plugins and matches the schema', async () => {
    const root = await temp();
    const result = await runCli(['--root', root, '--json', 'plugins', 'list']);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout);
    const validate = await validator('plugins-list-result.schema.json');
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
    expect(envelope).toMatchObject({ ok: true, command: 'plugins list', data: { apiVersion: 1, plugins: [] } });
    await expect(fs.stat(path.join(root, 'tasks'))).rejects.toThrow();
  });

  it('lists bundled and configured plugins, failures included, still exiting 0', async () => {
    const root = await temp();
    const good = path.join(root, 'good.mjs');
    await fs.writeFile(good, "export default (config) => ({ apiVersion: 1, name: 'good-' + config.n, version: '2.0.0' });\n");
    await configure(root, [{ module: good, config: { n: 1 } }, { module: path.join(root, 'missing.mjs') }]);
    setDistribution({ plugins: [{ apiVersion: 1, name: 'bundled', version: '1.0.0' }] });
    const result = await runCli(['--root=' + root, '--json', 'plugins', 'list']);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout);
    const validate = await validator('plugins-list-result.schema.json');
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
    expect(envelope.data.plugins.map((item: { name: string; source: string; status: string }) => [item.name, item.source, item.status])).toEqual([
      ['bundled', 'bundled', 'loaded'], ['good-1', 'config', 'loaded'], [path.join(root, 'missing.mjs'), 'config', 'failed']
    ]);
    expect(envelope.data.plugins[2].error.details.reason).toBe('not-found');
  });

  it('lists a plugin whose checkout provider has a restore block as loaded, and one whose restore block is invalid as failed', async () => {
    const root = await temp();
    const source = (name: string, extra: string) => `const schema = { parse() {}, safeParse() {} }; const noop = () => undefined;
const restore = { cloneStep: () => 'Clone.', clone: noop, checkoutBranch: noop };
export default { apiVersion: 1, name: '${name}', version: '1.0.0', checkoutProviders: [{
  type: '${name}', runtimeKey: '${name}', usesMirror: false, agentsRule: '', registrySchema: schema, runtimeSchema: schema,
  cli: { options: [{ flags: '--${name}-sel <v>', description: 'd' }], fromOptions: noop },
  normalize: noop, merge: noop, equals: noop, buildRuntime: noop, readPlan: noop, resolveSource: noop, checkSource: noop, preflight: noop,
  provision: noop, isHealthy: noop, doctorChecks: noop, contextLines: noop, hookDirectories: noop, restore${extra}
}] };
`;
    const entries = [['canrestore', ''], ['norestore', ': undefined'], ['mirror', ': restore, usesMirror: true'], ['broken', ': { ...restore, checkoutBranch: 1 }'], ['badlabel', ': { ...restore, label: \'\' }'], ['labelled', ': { ...restore, label: \'Labelled\' }']];
    for (const [name, extra] of entries) await fs.writeFile(path.join(root, `${name}.mjs`), source(name, extra));
    await configure(root, entries.map(([name]) => ({ module: path.join(root, `${name}.mjs`) })));
    const result = await runCli(['--root', root, '--json', 'plugins', 'list']);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout);
    const validate = await validator('plugins-list-result.schema.json');
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
    expect(envelope.data.plugins.map((item: { name: string; status: string; provides: { checkoutProviders: string[] } }) => [item.name, item.status, item.provides.checkoutProviders])).toEqual([
      ['canrestore', 'loaded', ['canrestore']], ['norestore', 'loaded', ['norestore']], ['mirror', 'failed', []], ['broken', 'failed', []],
      ['badlabel', 'failed', []], ['labelled', 'loaded', ['labelled']]
    ]);
    expect(envelope.data.plugins[2].error).toMatchObject({
      message: 'Plugin mirror has an invalid checkoutProviders (entry 0): restore needs usesMirror to be false (it describes how to recreate a standalone clone).',
      details: { reason: 'invalid-export' }
    });
    expect(envelope.data.plugins[3].error.message).toBe('Plugin broken has an invalid checkoutProviders (entry 0): restore.checkoutBranch must be a function.');
    expect(envelope.data.plugins[4].error.message).toBe('Plugin badlabel has an invalid checkoutProviders (entry 0): restore.label must be a non-empty string.');
  });

  it('reports an invalid plugins.yaml as data', async () => {
    const root = await temp();
    await fs.mkdir(path.join(root, '.chora'));
    await fs.writeFile(pluginsConfigPath(root), 'schema_version: 7\n');
    const result = await runCli(['--root', root, '--json', 'plugins', 'list']);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).data.plugins).toMatchObject([{ name: 'plugins.yaml', status: 'failed', error: { details: { reason: 'invalid-config' } } }]);
  });

  it('validates the schema against both kinds of invalid output', async () => {
    const validate = await validator('plugins-list-result.schema.json');
    const entry = { name: 'a', version: '1', apiVersion: 1, source: 'bundled', module: null, status: 'loaded', provides: { profile: false, checkoutProviders: [], terminalLaunchers: [] }, error: null };
    const envelope = (plugin: unknown) => ({ ok: true, command: 'plugins list', data: { apiVersion: 1, core: { name: 'c', version: '1' }, distribution: { name: 'd', version: '1' }, plugins: [plugin] } });
    expect(validate(envelope(entry))).toBe(true);
    expect(validate(envelope({ ...entry, status: 'failed' }))).toBe(false);
    expect(validate(envelope({ ...entry, source: 'npm' }))).toBe(false);
    expect(validate(envelope({ ...entry, error: { code: 'CONFIG_ERROR', message: 'm', details: { plugin: null, module: null, reason: 'odd' } } }))).toBe(false);
  });
});

describe('plugins.yaml schema', () => {
  it('accepts the documented shape and rejects unknown keys', async () => {
    const validate = await validator('plugins-config.schema.json');
    expect(validate({ schema_version: 1 })).toBe(true);
    expect(validate({ schema_version: 1, plugins: [{ module: 'x', enabled: false, config: { a: 1 } }] })).toBe(true);
    expect(validate({ schema_version: 2 })).toBe(false);
    expect(validate({ schema_version: 1, plugins: [{ module: '' }] })).toBe(false);
    expect(validate({ schema_version: 1, plugins: [{ module: 'x', extra: true }] })).toBe(false);
  });
});

describe('failing closed', () => {
  async function brokenRoot(): Promise<string> {
    const root = await temp();
    await configure(root, [{ module: path.join(root, 'missing.mjs') }]);
    return root;
  }

  it('refuses every command except plugins, doctor and update, as JSON or text', async () => {
    const root = await brokenRoot();
    const json = await runCli(['--root', root, '--json', 'ls']);
    expect(json.exitCode).toBe(3);
    expect(json.stdout).toBe('');
    expect(JSON.parse(json.stderr)).toMatchObject({
      ok: false, command: 'ls', error: { code: 'CONFIG_ERROR', details: { reason: 'not-found', module: path.join(root, 'missing.mjs') } }
    });
    const text = await runCli(['--root', root, 'ls']);
    expect(text.exitCode).toBe(3);
    expect(text.stderr).toContain('CONFIG_ERROR: ');
    const doctor = await runCli(['--root', root, '--json', 'doctor', 'no-such-task']);
    expect(JSON.parse(doctor.stderr).error.details?.reason).toBeUndefined();
    expect((await runCli(['--root', root, '--json', 'plugins', 'list'])).exitCode).toBe(0);
  });

  it('keeps every update subcommand reachable so recovery works while a plugin is broken', async () => {
    const root = await brokenRoot();
    for (const args of [['update', 'status'], ['update', 'recover', '--dry-run'], ['update', 'check', '--dry-run']]) {
      const result = await runCli(['--root', root, '--json', ...args]);
      const envelope = JSON.parse(result.stdout || result.stderr);
      expect(envelope.command).toBe(args.slice(0, 2).join(' '));
      expect(envelope.error?.details?.reason).not.toBe('not-found');
    }
  });

  it('lets help and version through to the parser', async () => {
    const root = await brokenRoot();
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(runCliEntrypoint(['node', 'chora', '--root', root, '--version'])).rejects.toThrow('exit 0');
    expect(exit).toHaveBeenCalledWith(0);
  });
});

describe('doctor plugin checks', () => {
  it('adds a plugins check for failed bundled plugins and every configured plugin, none for loaded bundled ones', async () => {
    const root = await temp();
    const sources = await temp();
    await initRoot(root);
    const source = path.join(sources, 'repo-a');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'README.md'), '# a\n');
    git(['init', '-b', 'main'], source, true);
    git(['config', 'user.email', 'doctor@example.local'], source);
    git(['config', 'user.name', 'Doctor'], source);
    git(['add', '.'], source);
    git(['commit', '-m', 'init'], source);
    await scanRepos(root, sources, true);
    const taskRoot = (await startTask(root, 'plugin-doctor', ['repo-a'], {}, { deps: 'off', refreshLocal: false })).taskRoot as string;
    const validate = await validator('doctor-result.schema.json');

    // A distribution without plugins adds nothing.
    setDistribution({});
    const plain = await doctorTask(taskRoot);
    expect((plain.checks as Array<{ category: string }>).some((check) => check.category === 'plugins')).toBe(false);
    expect(validate(plain), JSON.stringify(validate.errors)).toBe(true);

    const good = path.join(root, 'good.mjs');
    await fs.writeFile(good, "export default { apiVersion: 1, name: 'configured-ok', version: '1.0.0' };\n");
    await configure(root, [{ module: good }, { module: path.join(root, 'missing.mjs') }]);
    const bundled: Plugin[] = [{ apiVersion: 1, name: 'ok', version: '1.0.0' }, { apiVersion: 4 } as unknown as Plugin];
    setPluginRegistry(await loadPlugins({ root, bundled }));
    const result = await doctorTask(taskRoot);
    const pluginChecks = (result.checks as Array<Record<string, unknown>>).filter((check) => check.category === 'plugins');
    expect(pluginChecks).toMatchObject([
      { check: 'plugin:bundled[1]', ok: false, state: 'error', source: 'bundled' },
      { check: 'plugin:configured-ok', ok: true, state: 'pass', source: 'config', actual: 'loaded' },
      { check: `plugin:${path.join(root, 'missing.mjs')}`, ok: false, state: 'error', source: 'config' }
    ]);
    expect(result).toMatchObject({ ok: false, health: 'unhealthy', operational: false });
    expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
  });
});
