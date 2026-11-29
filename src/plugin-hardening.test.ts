import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Option } from 'commander';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import { CLI_ERROR_BRAND, CliError, asCliError, describeThrown, isCliError, validationError } from './errors.js';
import { createProgram, runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { PLUGIN_API_VERSION, type CheckoutProvider, type CheckoutRestore, type Plugin } from './plugin-api.js';
import { MANIFEST_RUNTIME_KEYS, RESERVED_CHECKOUT_TYPES, RESERVED_FLAG_CLAIMS, RESERVED_RUNTIME_KEYS, STATUS_REPO_KEYS, flagClaims } from './reserved-names.js';
import {
  failLoadedPlugin, getPluginRegistry, guardPlugin, loadPlugins, pluginsConfigPath, setPluginRegistry, wrapPluginError
} from './plugins.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { readManifest } from './manifest.js';
import { startTask, statusTask } from './task.js';
import { fakeCheckoutProvider, fakePlugin, fakeTerminalLauncher } from './testing/fakes.js';

const temporaries: string[] = [];

async function temp(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-hardening-'));
  temporaries.push(directory);
  return directory;
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCliEntrypoint(['node', 'chora', '--no-auto-update', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => { exitCode = value; }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}

/** Runs the CLI where Commander itself ends the process (`--version`, help): the output and the exit code it asked for. */
async function runThroughCommander(args: string[]): Promise<{ stdout: string; exitCode: number | null }> {
  const written: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => { written.push(String(chunk)); return true; }) as never);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  let exitCode: number | null = null;
  try {
    await runCliEntrypoint(['node', 'chora', '--no-auto-update', ...args]);
  } catch (error) {
    exitCode = Number((error as Error).message.replace('exit ', ''));
  }
  return { stdout: written.join(''), exitCode };
}

async function configure(root: string, entries: unknown[]): Promise<void> {
  await fs.mkdir(path.join(root, '.chora'), { recursive: true });
  await fs.writeFile(pluginsConfigPath(root), YAML.stringify({ schema_version: 1, plugins: entries }));
}

beforeEach(() => {
  setDistribution({ plugins: [] });
});

afterEach(async () => {
  resetDistribution();
  setPluginRegistry({ records: [], plugins: [] });
  vi.restoreAllMocks();
  for (const directory of temporaries.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

function provider(type: string, overrides: Record<string, unknown> = {}): CheckoutProvider {
  return fakeCheckoutProvider({
    type, runtimeKey: type,
    cli: { options: [{ flags: `--${type}-sel <value>`, description: type }], fromOptions: () => ({ type }) },
    ...overrides
  } as Partial<CheckoutProvider>);
}

async function loadBundled(...plugins: unknown[]) {
  return loadPlugins({ root: await temp(), bundled: plugins as Plugin[], coreVersion: '4.4.3' });
}

function outcome(registry: Awaited<ReturnType<typeof loadBundled>>) {
  return registry.records.map((record) => [record.name, record.status, record.error?.details.reason ?? null]);
}

describe('every member of a checkout provider and a terminal launcher is validated', () => {
  const noop = () => undefined;
  it.each([
    ['type', 'not a string', 42],
    ['type', 'empty', ''],
    ['runtimeKey', 'not a string', 42],
    ['agentsRule', 'missing', undefined],
    ['usesMirror', 'not a boolean', 'yes'],
    ['usesMirror', 'missing', undefined],
    ['registrySchema', 'missing', undefined],
    ['registrySchema', 'not a schema', { parse: noop }],
    ['registrySchema', 'a string', 'schema'],
    ['runtimeSchema', 'not a schema', {}],
    ...['normalize', 'merge', 'equals', 'buildRuntime', 'readPlan', 'resolveSource', 'checkSource', 'preflight', 'provision', 'isHealthy', 'doctorChecks', 'contextLines', 'hookDirectories']
      .flatMap((member) => [[member, 'missing', undefined], [member, 'not a function', 'text']]),
    ['cli', 'missing', undefined],
    ['cli', 'without options', { fromOptions: noop }],
    ['cli', 'with options that are not a list', { options: 'x', fromOptions: noop }],
    ['cli', 'without fromOptions', { options: [] }],
    ['cli', 'that is a string', 'nope' as never],
    ['cli', 'with an option that is not an object', { options: ['--x <y>'], fromOptions: noop }],
    ['cli', 'with an option without flags', { options: [{ description: 'd' }], fromOptions: noop }],
    ['cli', 'with an option with empty flags', { options: [{ flags: '', description: 'd' }], fromOptions: noop }],
    ['cli', 'with an option without a description', { options: [{ flags: '--x <y>' }], fromOptions: noop }],
    ['cli', 'with flags that have no long form', { options: [{ flags: 'nonsense', description: 'd' }], fromOptions: noop }],
    ['cli', 'with a short form that is not one character', { options: [{ flags: '-xy, --x <y>', description: 'd' }], fromOptions: noop }]
  ] as [string, string, unknown][])('rejects a provider whose %s is %s as invalid-export', async (member, _label, value) => {
    const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [provider('x', { [member]: value })] }));
    expect(outcome(registry)).toEqual([['p', 'failed', 'invalid-export']]);
    expect(registry.records[0].error?.message).toContain('invalid checkoutProviders (entry 0)');
    expect(registry.plugins).toEqual([]);
  });

  it.each([
    ['id', 'not a string', 42],
    ['resultKey', 'empty', ''],
    ['resultOrder', 'not a number', '3'],
    ['resultOrder', 'not finite', Number.POSITIVE_INFINITY],
    ['available', 'missing', undefined],
    ['resolveMode', 'not a function', 'text'],
    ['launch', 'missing', undefined]
  ] as [string, string, unknown][])('rejects a launcher whose %s is %s as invalid-export', async (member, _label, value) => {
    const registry = await loadBundled(fakePlugin('p', { terminalLaunchers: [fakeTerminalLauncher('t', { [member]: value } as never)] }));
    expect(outcome(registry)).toEqual([['p', 'failed', 'invalid-export']]);
    expect(registry.records[0].error?.message).toContain('invalid terminalLaunchers (entry 0)');
  });

  it('accepts a launcher with a finite resultOrder and a short flag next to the long one', async () => {
    const registry = await loadBundled(fakePlugin('p', {
      terminalLaunchers: [fakeTerminalLauncher('t', { resultOrder: 3 })],
      checkoutProviders: [provider('x', { cli: { options: [{ flags: '-q, --quiet-x <v>', description: 'q' }], fromOptions: noop } })]
    }));
    expect(outcome(registry)).toEqual([['p', 'loaded', null]]);
  });

  it('takes a plugin whose members are Proxy traps (nothing enumerable) from the interface names', async () => {
    const base = provider('prox');
    const proxy = new Proxy({}, { get: (_target, key) => (base as unknown as Record<PropertyKey, unknown>)[key] });
    const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [proxy as CheckoutProvider] }));
    expect(outcome(registry)).toEqual([['p', 'loaded', null]]);
    expect(registry.plugins[0].checkoutProviders?.[0].type).toBe('prox');
  });
});

describe('CLI flag conflicts', () => {
  it.each([
    ['--repo <x>', '--repo'], ['--checkout <x>', '--checkout'], ['--root <x>', '--root'], ['--json', '--json'], ['--log-dir <x>', '--log-dir'],
    ['--no-auto-update', '--no-auto-update'], ['--auto-update', 'key:autoUpdate'], ['--help', '--help'], ['-h, --hh', '-h'], ['--version', '--version'],
    ['-V, --vv', '-V']
  ])('fails a plugin whose flag "%s" collides with a flag the core has (%s)', async (flags, claim) => {
    const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [provider('x', { cli: { options: [{ flags, description: 'd' }], fromOptions: () => ({ type: 'x' }) } })] }));
    expect(outcome(registry)).toEqual([['p', 'failed', 'duplicate']]);
    expect(registry.records[0].error?.message).toBe(`Plugin p provides CLI flag ${claim}, which is built in.`);
  });

  it('fails the later plugin when two plugins use the same flag or the same option key, and one plugin that repeats a flag', async () => {
    const flagged = (name: string, flags: string[]) => fakePlugin(name, {
      checkoutProviders: [provider(name, { cli: { options: flags.map((flag) => ({ flags: flag, description: 'd' })), fromOptions: () => ({ type: name }) } })]
    });
    const registry = await loadBundled(
      flagged('a', ['--shared <v>']), flagged('b', ['--other <v>', '--shared <v>']), flagged('c', ['--shared-two <v>', '--sharedTwo <v>']), flagged('d', ['--fresh <v>'])
    );
    expect(outcome(registry)).toEqual([['a', 'loaded', null], ['b', 'failed', 'duplicate'], ['c', 'failed', 'duplicate'], ['d', 'loaded', null]]);
    expect(registry.records[1].error?.message).toBe('CLI flag --shared is already provided by plugin a.');
    expect(registry.records[2].error?.message).toBe('CLI flag key:sharedTwo is already provided by plugin c.');
  });

  it('matches exactly the flags createProgram registers on the program and on `business add`', () => {
    const program = createProgram({ stdout: () => undefined, stderr: () => undefined });
    const business = program.commands.find((command) => command.name() === 'business')!;
    const add = business.commands.find((command) => command.name() === 'add')!;
    const real = new Set([...program.options, ...add.options, new Option('-h, --help')].flatMap(flagClaims));
    expect(RESERVED_FLAG_CLAIMS).toEqual(real);
  });
});

describe('checkout type', () => {
  it('reserves exactly the checkout and materialization types of the core', () => {
    expect([...RESERVED_CHECKOUT_TYPES].sort()).toEqual(['dangerously-cursor-source', 'full', 'worktree']);
  });

  it.each([...RESERVED_CHECKOUT_TYPES])('rejects the reserved type %s as duplicate and loads the plugin that follows', async (type) => {
    const registry = await loadBundled(
      fakePlugin('p', { checkoutProviders: [provider(type, { runtimeKey: 'own-key' })] }),
      fakePlugin('q', { checkoutProviders: [provider('fine')] })
    );
    expect(outcome(registry)).toEqual([['p', 'failed', 'duplicate'], ['q', 'loaded', null]]);
    expect(registry.records[0].error?.message).toBe(`Plugin p provides checkout type ${type}, which is built in.`);
  });
});

describe('runtimeKey', () => {
  it.each([...RESERVED_RUNTIME_KEYS])('rejects the reserved key %s as duplicate', async (key) => {
    const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [provider('x', { runtimeKey: key })] }));
    expect(outcome(registry)).toEqual([['p', 'failed', 'duplicate']]);
    expect(registry.records[0].error?.message).toBe(`Plugin p provides runtime key ${key}, which is built in.`);
  });

  it('reserves what status and the manifest runtime of a repository use, derived from a real task', async () => {
    const root = await temp();
    const sources = await temp();
    await initRoot(root);
    const source = path.join(sources, 'repo-a');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'README.md'), '# a\n');
    git(['init', '-b', 'main'], source, true);
    git(['config', 'user.email', 'hardening@example.local'], source);
    git(['config', 'user.name', 'Hardening'], source);
    git(['add', '.'], source);
    git(['commit', '-m', 'init'], source);
    await scanRepos(root, sources, true);
    const taskRoot = (await startTask(root, 'reserved-keys', ['repo-a'], {}, { deps: 'off', refreshLocal: false })).taskRoot as string;
    const status = await statusTask(taskRoot) as { repos: Record<string, Record<string, unknown>> };
    expect(Object.keys(status.repos['repo-a'])).toEqual([...STATUS_REPO_KEYS]);
    const manifest = await readManifest(taskRoot);
    expect(Object.keys(manifest.repos['repo-a'].runtime).sort()).toEqual([...MANIFEST_RUNTIME_KEYS].filter((key) => key !== 'businesses').sort());
  });

  it('is unique across plugins and inside one plugin', async () => {
    const registry = await loadBundled(
      fakePlugin('a', { checkoutProviders: [provider('x', { runtimeKey: 'shared' })] }),
      fakePlugin('b', { checkoutProviders: [provider('y', { runtimeKey: 'shared' })] }),
      fakePlugin('c', { checkoutProviders: [provider('p', { runtimeKey: 'twice' }), provider('q', { runtimeKey: 'twice' })] })
    );
    expect(outcome(registry)).toEqual([['a', 'loaded', null], ['b', 'failed', 'duplicate'], ['c', 'failed', 'duplicate']]);
    expect(registry.records[1].error?.message).toBe('Runtime key shared is already provided by plugin a.');
  });
});

describe('a frozen snapshot of what a plugin provides', () => {
  it('reads every getter once, binds methods of the prototype chain to the plugin object and ignores later changes', async () => {
    let usesMirrorReads = 0;
    const base = provider('snap');
    class Snap {
      constructor(readonly calls: { count: number }) {
        // `usesMirror` is true on its first read, which a restore block does not allow, so the instance has none.
        for (const [key, value] of Object.entries(base)) if (!['type', 'runtimeKey', 'usesMirror', 'normalize', 'restore'].includes(key)) (this as Record<string, unknown>)[key] = value;
      }
      type = 'snap';
      get runtimeKey(): string { return 'snap'; }
      get usesMirror(): boolean { usesMirrorReads += 1; return usesMirrorReads === 1; }
      normalize(plan: { type: string }) { this.calls.count += 1; return plan; }
    }
    const calls = { count: 0 };
    const original = new Snap(calls);
    const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [original as unknown as CheckoutProvider] }));
    expect(outcome(registry)).toEqual([['p', 'loaded', null]]);
    const snapshot = registry.plugins[0].checkoutProviders![0];
    expect(usesMirrorReads).toBe(1);
    expect([snapshot.usesMirror, snapshot.usesMirror, snapshot.runtimeKey]).toEqual([true, true, 'snap']);
    expect(snapshot.normalize({ type: 'snap' })).toEqual({ type: 'snap' });
    expect(calls.count).toBe(1);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(registry.plugins[0])).toBe(true);
    expect(Object.isFrozen(registry.plugins[0].checkoutProviders)).toBe(true);
    expect(Object.isFrozen(snapshot.cli)).toBe(true);
    (original as { type: string }).type = 'changed';
    (original as unknown as CheckoutProvider).cli.options.push({ flags: '--late <v>', description: 'late' });
    expect(snapshot.type).toBe('snap');
    expect(snapshot.cli.options.map((option) => option.flags)).toEqual(['--snap-sel <value>']);
  });

  it('snapshots the restore block: getters read once, the methods of a class bound to it, frozen, and later changes of the plugin ignored', async () => {
    class Recorder {
      readonly calls: string[] = [];
      reads = 0;
      labelReads = 0;
      get label() { this.labelReads += 1; return 'Recorded'; }
      get cloneStep() { this.reads += 1; return (repo: { base_ref: string }) => `Clone ${repo.base_ref}`; }
      clone(context: { repoPath: string }): void { this.calls.push(`clone ${context.repoPath}`); }
      checkoutBranch(_context: unknown, branch: string, sha: string): void { this.calls.push(`checkout ${branch} ${sha}`); }
    }
    const original = new Recorder();
    const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [provider('rec', { restore: original as never })] }));
    expect(outcome(registry)).toEqual([['p', 'loaded', null]]);
    const restore = registry.plugins[0].checkoutProviders![0].restore!;
    expect(original.reads).toBe(1);
    expect(original.labelReads).toBe(1);
    expect(restore.label).toBe('Recorded');
    expect(Object.isFrozen(restore)).toBe(true);
    expect(Object.isFrozen(registry.plugins[0].checkoutProviders![0])).toBe(true);
    expect(restore.cloneStep({ base_ref: 'main' } as never)).toBe('Clone main');
    const context = { repoName: 'r', repo: {} as never, repoPath: '/work/r' };
    restore.clone(context);
    restore.checkoutBranch(context, 'task/r', 'abc123');
    expect(original.calls).toEqual(['clone /work/r', 'checkout task/r abc123']);
    // What the plugin does to its object afterwards, or what a getter would answer the second time, does not reach the core.
    Object.defineProperty(original, 'clone', { value: () => { throw new Error('replaced'); } });
    Object.defineProperty(original, 'cloneStep', { get() { throw new Error('read again'); } });
    Object.defineProperty(original, 'label', { get() { throw new Error('label read again'); } });
    expect(() => restore.clone(context)).not.toThrow();
    expect(restore.cloneStep({ base_ref: 'main' } as never)).toBe('Clone main');
    expect(restore.label).toBe('Recorded');
    expect(original.reads).toBe(1);
    expect(original.labelReads).toBe(1);
  });

  it('snapshots a plain restore object: removing or replacing its members afterwards changes nothing', async () => {
    const calls: string[] = [];
    const restore: Record<string, unknown> = {
      label: 'Plain', cloneStep: () => 'Clone.', clone: () => { calls.push('original clone'); }, checkoutBranch: () => { calls.push('original checkout'); }
    };
    const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [provider('plain', { restore: restore as never })] }));
    const snapshot = registry.plugins[0].checkoutProviders![0].restore!;
    restore.clone = () => { calls.push('replaced clone'); };
    restore.label = 'Changed';
    delete restore.checkoutBranch;
    restore.extra = () => undefined;
    snapshot.clone({} as never);
    snapshot.checkoutBranch({} as never, 'b', 's');
    expect(calls).toEqual(['original clone', 'original checkout']);
    expect(snapshot).not.toBe(restore);
    expect(snapshot.label).toBe('Plain');
    expect(Object.keys(snapshot).sort()).toEqual(['checkoutBranch', 'clone', 'cloneStep', 'label']);
  });

  it('turns a restore getter that throws into a failed record', async () => {
    const restore = { cloneStep: () => 'x', checkoutBranch: () => undefined, get clone(): never { throw new Error('clone getter boom'); } };
    const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [provider('thrower', { restore: restore as never })] }));
    expect(outcome(registry)).toEqual([['p', 'failed', 'invalid-export']]);
    expect(registry.records[0].error?.message).toBe('Plugin p has an unreadable checkoutProviders (entry 0): clone getter boom');
  });

  it('snapshots a cli object that is a class instance and keeps plain nested objects and schemas as they are', async () => {
    class Cli {
      get options() { return [{ flags: '--cls-sel <v>', description: 'c' }]; }
      fromOptions() { return { type: 'cls' }; }
    }
    const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [provider('cls', { cli: new Cli(), extra: { nested: { fn() { return 1; } }, list: [1, { a: 2 }] } })] }));
    expect(outcome(registry)).toEqual([['p', 'loaded', null]]);
    const snapshot = registry.plugins[0].checkoutProviders![0] as unknown as Record<string, unknown> & CheckoutProvider;
    expect(snapshot.cli.options).toEqual([{ flags: '--cls-sel <v>', description: 'c' }]);
    expect(snapshot.cli.fromOptions({})).toEqual({ type: 'cls' });
    expect((snapshot.extra as { nested: { fn(): number } }).nested.fn()).toBe(1);
    expect(snapshot.extra).toMatchObject({ list: [1, { a: 2 }] });
    expect(Object.isFrozen((snapshot.extra as { list: unknown[] }).list)).toBe(true);
  });

  it.each([
    ['a getter of a provider that throws', () => fakePlugin('p', { checkoutProviders: [Object.defineProperty({ ...provider('t') }, 'type', { get() { throw new Error('type boom'); }, enumerable: true }) as CheckoutProvider] }), 'type boom'],
    ['a getter that throws a value without a prototype', () => fakePlugin('p', { terminalLaunchers: [Object.defineProperty({ ...fakeTerminalLauncher('t') }, 'id', { get() { throw Object.create(null); }, enumerable: true }) as never] }), 'Unknown error'],
    ['a plugin member getter that throws', () => ({ apiVersion: 1, name: 'p', version: '1', get checkoutProviders(): never { throw new Error('list boom'); } }), 'list boom']
  ])('turns %s into a failed record instead of a crash', async (_label, make, text) => {
    const registry = await loadBundled(make());
    expect(outcome(registry)).toEqual([['p', 'failed', 'invalid-export']]);
    expect(registry.records[0].error?.message).toContain(text);
  });

  it('reads the members of a plugin once even when a getter answers differently the second time', async () => {
    let reads = 0;
    const flaky = { apiVersion: 1, name: 'flaky', version: '1', get checkoutProviders() { reads += 1; if (reads > 1) throw new Error('second read'); return undefined; } };
    const registry = await loadBundled(flaky);
    expect(outcome(registry)).toEqual([['flaky', 'loaded', null]]);
    expect(reads).toBe(1);
  });

  it('guards prototype getters and members of a null-prototype object, wraps non-native thenables and values without a prototype', async () => {
    class P { get kind() { return 'cls'; } method(): string { return 'm'; } }
    const guarded = guardPlugin('acme', new P());
    expect(guarded.kind).toBe('cls');
    expect(guarded.method()).toBe('m');
    const thenable = guardPlugin('acme', { run() { return { then(_resolve: unknown, reject: (error: unknown) => void) { reject(Object.create(null)); } }; } });
    await expect(thenable.run()).rejects.toMatchObject({ code: 'UNEXPECTED_ERROR', details: { plugin: 'acme', cause: 'Unknown error' } });
    const nullProto = guardPlugin('acme', { run() { throw Object.create(null); } });
    expect(() => nullProto.run()).toThrow(expect.objectContaining({ code: 'UNEXPECTED_ERROR' }));
    expect(guardPlugin('acme', { nested: Object.assign(Object.create(null) as object, { f: () => 1 }) }).nested).toBeDefined();
  });
});

describe('thrown values', () => {
  it('describes whatever was thrown without throwing itself', () => {
    expect(describeThrown(new Error('boom'))).toBe('boom');
    expect(describeThrown(42)).toBe('42');
    expect(describeThrown(Object.create(null))).toBe('Unknown error');
    expect(describeThrown(Object.defineProperty(new Error('x'), 'message', { get() { throw new Error('inner'); } }))).toBe('Unknown error');
  });

  it.each([
    ['a number', 'throw 42;', '42'],
    ['undefined', 'throw undefined;', 'undefined'],
    ['a null-prototype value', 'throw Object.create(null);', 'Unknown error'],
    ['an error whose message getter throws', "throw Object.defineProperty(new Error('x'), 'message', { get() { throw new Error('inner'); } });", 'Unknown error']
  ])('records a plugin factory that throws %s as invalid-export', async (_label, body, text) => {
    const root = await temp();
    const file = path.join(root, 'factory.mjs');
    await fs.writeFile(file, `export default () => { ${body} };\n`);
    await configure(root, [{ module: file }]);
    const registry = await loadPlugins({ root, bundled: [], coreVersion: '4.4.3' });
    expect(registry.records[0]).toMatchObject({ status: 'failed', error: { details: { reason: 'invalid-export' } } });
    expect(registry.records[0].error?.message).toBe(`Plugin factory of ${file} threw: ${text}`);
  });

  it('records a module that throws a null-prototype value while importing, and a plugin whose name getter throws', async () => {
    const root = await temp();
    const importing = path.join(root, 'importing.mjs');
    const named = path.join(root, 'named.mjs');
    await fs.writeFile(importing, 'throw Object.create(null);\n');
    await fs.writeFile(named, "export default { apiVersion: 1, get name() { throw new Error('name getter boom'); }, version: '1' };\n");
    await configure(root, [{ module: importing }, { module: named }]);
    const registry = await loadPlugins({ root, bundled: [], coreVersion: '4.4.3' });
    expect(registry.records.map((record) => [record.status, record.error?.details.reason])).toEqual([['failed', 'invalid-export'], ['failed', 'invalid-export']]);
    expect(registry.records[1].error?.message).toBe(`Plugin ${named} could not be read: name getter boom`);
  });
});

describe('core errors are recognised by brand', () => {
  const foreign = (): Error => {
    const error = Object.assign(new Error('from another copy'), { code: 'VALIDATION_ERROR', exitCode: 1, hint: 'h' });
    Object.defineProperty(error, Symbol.for('task-workspace-cli.cli-error'), { value: true });
    return error;
  };

  it('uses a symbol that every copy of the core shares', () => {
    expect(CLI_ERROR_BRAND).toBe(Symbol.for('task-workspace-cli.cli-error'));
    expect(isCliError(validationError('x'))).toBe(true);
    expect(isCliError(new CliError('X', 'm', 3))).toBe(true);
  });

  it('accepts an error of another copy of the core and nothing that only looks like one', () => {
    const other = foreign();
    expect(other).not.toBeInstanceOf(CliError);
    expect(isCliError(other)).toBe(true);
    expect(asCliError(other)).toBe(other);
    expect(wrapPluginError('p', other)).toBe(other);
    for (const value of [
      null, undefined, 'text', 7, new Error('plain'), { code: 'X', message: 'm', exitCode: 1 },
      Object.assign(foreign(), { code: 5 }), Object.assign(foreign(), { exitCode: '1' }),
      Object.defineProperty(foreign(), 'message', { value: 7 }),
      new Proxy({}, { get() { throw new Error('trap'); } })
    ]) expect(isCliError(value)).toBe(false);
  });

  it('keeps the validation error of a plugin that loaded another copy a core error through a guarded provider', async () => {
    const guarded = guardPlugin('acme', { fail(): never { throw foreign(); } });
    expect(() => guarded.fail()).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'from another copy' }));
  });
});

describe('a plugin whose CLI options cannot be registered', () => {
  it('is turned into a failed record and the program is built without it', () => {
    const broken = fakePlugin('broken', { checkoutProviders: [{ ...provider('brk'), cli: { options: [{ flags: 42 as unknown as string, description: 'd' }], fromOptions: () => ({ type: 'brk' }) } }] });
    const fine = fakePlugin('fine', { checkoutProviders: [provider('fin')] });
    setPluginRegistry({
      records: [broken, fine].map((plugin) => ({ name: plugin.name, version: '1.0.0', apiVersion: 1, source: 'bundled', module: null, status: 'loaded', provides: { profile: false, checkoutProviders: [], terminalLaunchers: [] }, error: null })),
      plugins: [broken, fine]
    });
    const program = createProgram({ stdout: () => undefined, stderr: () => undefined });
    const registry = getPluginRegistry();
    expect(registry.plugins.map((plugin) => plugin.name)).toEqual(['fine']);
    expect(registry.records[0]).toMatchObject({ name: 'broken', status: 'failed', error: { code: 'CONFIG_ERROR', details: { plugin: 'broken', module: null, reason: 'invalid-export' } } });
    expect(registry.records[0].error?.message).toContain('could not register its CLI options');
    expect(registry.records[1].status).toBe('loaded');
    const add = program.commands.find((command) => command.name() === 'business')!.commands.find((command) => command.name() === 'add')!;
    expect(add.options.map((option) => option.long)).toEqual(['--repo', '--checkout', '--fin-sel']);
  });

  it('leaves the registry alone when the plugin is not a loaded one', () => {
    setPluginRegistry({ records: [], plugins: [] });
    failLoadedPlugin('ghost', 'reason');
    expect(getPluginRegistry()).toEqual({ records: [], plugins: [] });
  });
});

// The plugins of the first review round, as modules a plugins.yaml can name.
const FULL_PROVIDER = `const schema = { parse() {}, safeParse() {} }; const noop = () => undefined;
const full = (type, runtimeKey, flags = '--' + type + '-sel <v>') => ({ type, runtimeKey, usesMirror: false, agentsRule: '', registrySchema: schema, runtimeSchema: schema,
  cli: { options: [{ flags, description: 'd' }], fromOptions: noop }, normalize: noop, merge: noop, equals: noop, buildRuntime: noop, readPlan: noop, resolveSource: noop,
  checkSource: noop, preflight: noop, provision: noop, isHealthy: noop, doctorChecks: noop, contextLines: noop, hookDirectories: noop });`;
const REVIEW_PLUGINS: Record<string, { source: string; reason: string }> = {
  'min-provider': { source: "export default { apiVersion: 1, name: 'min-provider', version: '1', checkoutProviders: [{ type: 'mytype', runtimeKey: 'mykey' }] };", reason: 'invalid-export' },
  'cli-conflict': { source: `${FULL_PROVIDER}\nexport default { apiVersion: 1, name: 'cli-conflict', version: '1', checkoutProviders: [full('fake', 'fake', '--repo <x>')] };`, reason: 'duplicate' },
  'getter-throws': { source: "export default { apiVersion: 1, get name() { throw new Error('name getter boom'); }, version: '1' };", reason: 'invalid-export' },
  'throws-nullproto': { source: 'export default () => { throw Object.create(null); };', reason: 'invalid-export' },
  'rk-path': { source: `${FULL_PROVIDER}\nexport default { apiVersion: 1, name: 'rk-path', version: '1', checkoutProviders: [full('fake', 'path')] };`, reason: 'duplicate' }
};

describe.each(Object.entries(REVIEW_PLUGINS))('the review plugin %s', (name, { source, reason }) => {
  async function rootWith(): Promise<string> {
    const root = await temp();
    const file = path.join(root, `${name}.mjs`);
    await fs.writeFile(file, source);
    await configure(root, [{ module: file }]);
    return root;
  }

  it('lets --version, plugins list and update status return normally with the plugin marked failed', async () => {
    const root = await rootWith();
    const version = await runThroughCommander(['--root', root, '--version']);
    expect(version).toMatchObject({ exitCode: 0 });
    expect(version.stdout).toMatch(/^\d+\.\d+\.\d+/);
    const list = await runCli(['--root', root, '--json', 'plugins', 'list']);
    expect(list.exitCode).toBe(0);
    const plugins = JSON.parse(list.stdout).data.plugins;
    expect(plugins).toHaveLength(1);
    expect(plugins[0]).toMatchObject({ status: 'failed', error: { code: 'CONFIG_ERROR', details: { reason } } });
    const update = await runCli(['--root', root, '--json', 'update', 'status']);
    expect(update.stderr).toBe('');
    expect(JSON.parse(update.stdout)).toMatchObject({ ok: true, command: 'update status' });
  });

  it('fails other commands closed with the load failure, not with a crash', async () => {
    const root = await rootWith();
    const result = await runCli(['--root', root, '--json', 'status', 'nothing']);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, error: { code: 'CONFIG_ERROR', details: { reason } } });
  });
});

describe('a runtimeKey of the core cannot damage status', () => {
  it('keeps the path of a full repository when a plugin asks for the key `path`', async () => {
    const root = await temp();
    const sources = await temp();
    await initRoot(root);
    const source = path.join(sources, 'repo-a');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'README.md'), '# a\n');
    git(['init', '-b', 'main'], source, true);
    git(['config', 'user.email', 'hardening@example.local'], source);
    git(['config', 'user.name', 'Hardening'], source);
    git(['add', '.'], source);
    git(['commit', '-m', 'init'], source);
    await scanRepos(root, sources, true);
    const taskRoot = (await startTask(root, 'rk-path', ['repo-a'], {}, { deps: 'off', refreshLocal: false })).taskRoot as string;
    setPluginRegistry(await loadPlugins({ root, bundled: [fakePlugin('rk-path', { checkoutProviders: [provider('fake', { runtimeKey: 'path' })] })], coreVersion: '4.4.3' }));
    expect(getPluginRegistry().records[0]).toMatchObject({ status: 'failed', error: { details: { reason: 'duplicate' } } });
    const status = await statusTask(taskRoot) as { repos: Record<string, { path: string | null }> };
    expect(status.repos['repo-a'].path).toBe(path.join(taskRoot, 'repos', 'repo-a'));
  });
});

describe('help stays reachable while a plugin failed', () => {
  async function brokenRoot(): Promise<string> {
    const root = await temp();
    await configure(root, [{ module: path.join(root, 'missing.mjs') }]);
    return root;
  }

  it.each([
    [['start', '--help']], [['start', '-h']], [['--help']], [['help', 'start']], [['help']], [['business', 'add', '--help']]
  ])('shows help for %j', async (args) => {
    const root = await brokenRoot();
    const result = await runThroughCommander(['--root', root, ...args]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage:');
  });

  it('still refuses a command whose --help comes after `--`, and any other command', async () => {
    const root = await brokenRoot();
    for (const args of [['ls', '--', '--help'], ['ls', '--', '-h'], ['ls']]) {
      const result = await runCli(['--root', root, '--json', ...args]);
      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stderr).error.code).toBe('CONFIG_ERROR');
    }
  });

  it.each([
    [['prompt', 'set', '--text', '-h']], [['prompt', 'set', '--text', '--help']], [['start', 'bypass1', '--no-repos', '--goal', '--help']], [['start', 'bypass2', '--no-repos', '--goal', '-h']]
  ])('does not take a -h or --help that is an option value for a help request: %j', async (args) => {
    const root = await brokenRoot();
    const before = await fs.readdir(root);
    const result = await runCli(['--root', root, ...args, '--json']);
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toEqual({
      ok: false, command: args[0], error: { code: 'CONFIG_ERROR', message: expect.stringContaining('missing.mjs'), hint: expect.any(String), details: expect.objectContaining({ reason: 'not-found' }) }
    });
    // Nothing was written: no personal prompt, no task directory.
    expect(await fs.readdir(root)).toEqual(before);
    await expect(fs.access(path.join(root, '.chora', 'personal-prompt.md'))).rejects.toThrow();
  });

  it.each([['plugins', 'list'], ['doctor', 'no-such-task'], ['update', 'status']])('keeps %j reachable while a plugin failed', async (...args) => {
    const root = await brokenRoot();
    const result = await runCli(['--root', root, '--json', ...args]);
    // Whatever the command itself reports, it is not the plugin gate's refusal.
    expect(result.stderr).not.toContain('missing.mjs does not exist');
  });

  it('prints the plain-text error of a gated command and leaves --version working', async () => {
    const root = await brokenRoot();
    const text = await runCli(['--root', root, 'prompt', 'show']);
    expect(text.exitCode).toBe(3);
    expect(text.stderr).toContain('CONFIG_ERROR: ');
    const version = await runThroughCommander(['--root', root, '--version']);
    expect(version.exitCode).toBe(0);
  });

  it('rethrows what is not the gate: an error of a hook of the program', async () => {
    const root = await brokenRoot();
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    await expect(runCliEntrypoint(['node', 'chora', '--no-auto-update', '--root', root, '--bogus'])).rejects.toThrow('exit 1');
  });
});

describe('what the core takes from a plugin once', () => {
  it('copies cli.options into plain frozen { flags, description } objects, reading each entry and field once', async () => {
    let reads = 0;
    const list = new Proxy([] as unknown[], {
      get(target, key, receiver) {
        if (key === 'length') return 1;
        if (key === '0') { reads += 1; return entry; }
        return Reflect.get(target, key, receiver) as unknown;
      }
    });
    let flagReads = 0;
    const entry = { get flags() { flagReads += 1; return flagReads === 1 ? '--once <v>' : '-h, --help'; }, description: 'd', extra: 'dropped' };
    const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [provider('once', { cli: { options: list as never, fromOptions: () => ({ type: 'once' }) } })] }));
    expect(outcome(registry)).toEqual([['p', 'loaded', null]]);
    const options = registry.plugins[0].checkoutProviders![0].cli.options;
    expect(options).toEqual([{ flags: '--once <v>', description: 'd' }]);
    expect(Object.getPrototypeOf(options)).toBe(Array.prototype);
    expect(Object.isFrozen(options) && Object.isFrozen(options[0])).toBe(true);
    expect([reads, flagReads]).toEqual([1, 1]);
  });

  it('rejects a cli option entry that is not an object, or whose fields are not strings', async () => {
    for (const entry of ['--x <y>', { flags: ['--x <y>'], description: 'd' }, { flags: '--x <y>', description: 5 }]) {
      const registry = await loadBundled(fakePlugin('p', { checkoutProviders: [provider('bad', { cli: { options: [entry] as never, fromOptions: () => ({ type: 'bad' }) } })] }));
      expect(outcome(registry)).toEqual([['p', 'failed', 'invalid-export']]);
    }
  });

  it('does not let a plugin-thrown error that imitates a failure record pass as the loader\'s own', async () => {
    const forged = (): CliError => Object.assign(new CliError('CONFIG_ERROR', 'forged', 3, 'hint', { plugin: 'sparo', module: null, reason: 'duplicate' }));
    const registry = await loadBundled(
      { apiVersion: 1, version: '1', get name(): string { throw forged(); } } as unknown as Plugin,
      fakePlugin('sparo', {})
    );
    expect(registry.records[0]).toMatchObject({ name: 'bundled[0]', status: 'failed', error: { details: { plugin: 'bundled[0]', reason: 'invalid-export' } } });
    expect(registry.records[0].error?.message).toContain('could not be read: forged');
    expect(outcome(registry)[1]).toEqual(['sparo', 'loaded', null]);
  });

  it('rejects a prototype chain deeper than 16 levels as invalid-export, and accepts 16', async () => {
    const chain = (depth: number): object => {
      let proto: object = Object.prototype;
      for (let level = 0; level < depth; level++) proto = Object.create(proto) as object;
      return Object.assign(Object.create(proto) as object, provider('deep'));
    };
    const ok = await loadBundled(fakePlugin('p', { checkoutProviders: [chain(15) as CheckoutProvider] }));
    expect(outcome(ok)).toEqual([['p', 'loaded', null]]);
    const deep = await loadBundled(fakePlugin('p', { checkoutProviders: [chain(16) as CheckoutProvider] }));
    expect(outcome(deep)).toEqual([['p', 'failed', 'invalid-export']]);
    expect(deep.records[0].error?.message).toContain('deeper than 16 levels');
  });

  it('turns a fromOptions result that is not a plan of the provider type into that plugin\'s error', async () => {
    const results: unknown[] = [{ type: 'other' }, null, 'plan', [{ type: 'plan' }], {}];
    for (const result of results) {
      const registry = await loadBundled(fakePlugin('acme', { checkoutProviders: [provider('plan', { cli: { options: [], fromOptions: () => result as never } })] }));
      expect(outcome(registry)).toEqual([['acme', 'loaded', null]]);
      const wrapped = guardPlugin('acme', registry.plugins[0].checkoutProviders![0]);
      expect(() => wrapped.cli.fromOptions({})).toThrow(expect.objectContaining({ code: 'UNEXPECTED_ERROR', message: expect.stringContaining('Plugin acme failed'), details: expect.objectContaining({ plugin: 'acme' }) }));
    }
    const good = await loadBundled(fakePlugin('acme', { checkoutProviders: [provider('plan', { cli: { options: [], fromOptions: () => ({ type: 'plan', extra: 1 }) as never } })] }));
    expect(good.plugins[0].checkoutProviders![0].cli.fromOptions({})).toEqual({ type: 'plan', extra: 1 });
  });

  it('turns a restore.cloneStep result that is not a sentence into that plugin\'s error, and passes a sentence through', async () => {
    const standard = provider('plan').restore as CheckoutRestore;
    for (const result of [undefined, '', 3, null, ['Clone.']]) {
      const registry = await loadBundled(fakePlugin('acme', { checkoutProviders: [provider('plan', { restore: { ...standard, cloneStep: () => result as never } })] }));
      expect(outcome(registry)).toEqual([['acme', 'loaded', null]]);
      const restore = registry.plugins[0].checkoutProviders![0].restore as CheckoutRestore;
      expect(() => restore.cloneStep({} as never)).toThrow(expect.objectContaining({
        code: 'UNEXPECTED_ERROR', message: 'Plugin acme failed: restore.cloneStep of checkout type plan must return a non-empty string', details: expect.objectContaining({ plugin: 'acme' })
      }));
    }
    const good = await loadBundled(fakePlugin('acme', { checkoutProviders: [provider('plan', { restore: { ...standard, cloneStep: () => 'Clone it.' } })] }));
    expect((good.plugins[0].checkoutProviders![0].restore as CheckoutRestore).cloneStep({} as never)).toBe('Clone it.');
  });
});

describe('the plugin API version stays 1', () => {
  it('is still PLUGIN_API_VERSION 1', () => {
    expect(PLUGIN_API_VERSION).toBe(1);
  });
});
