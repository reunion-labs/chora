import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as shell from './shell.js';
import * as store from './update-store.js';
import { installSkill, updateSkill } from './skill.js';
import {
  acquireUpdateLock, chooseVersion, configureUpdates, executeUpdate,
  scheduleUpdate, shouldScheduleUpdate, UPDATE_TIMEOUT_MS, updateStatus,
  type UpdateState
} from './update.js';
import {
  atomicJson, digestTree, initializeUpdateInstallation, linkAtomic, readJson,
  registerManagedSkill, selectedRoot, updatePackage, updatePaths, type Installation
} from './update-store.js';
import { remoteLocateArgv, remoteReadOnlyEnv } from './remote-task.js';

const registry = 'https://registry.example.test';
const temporaries: string[] = [];
function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function payload(root: string, version: string): void {
  write(path.join(root, 'package.json'), JSON.stringify({ name: updatePackage(), version, type: 'module', engines: { node: '>=20' }, bin: { 'chora': 'dist/launcher.js' } }));
  write(path.join(root, 'dist/launcher.js'), '// launcher\n');
  write(path.join(root, 'dist/index.js'), `console.log(${JSON.stringify(version)});\n`);
  write(path.join(root, 'skills/chora/SKILL.md'), `---\nname: chora\nversion: "${version}"\n---\n`);
  write(path.join(root, 'skills/chora/references/detail.md'), `resource ${version}\n`);
}
function fixture(skills = true) {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-updater-')));
  const prefix = path.join(temporary, 'prefix');
  const root = path.join(prefix, 'lib/node_modules/@reunion-labs/chora');
  const home = path.join(temporary, 'home');
  fs.mkdirSync(home);
  payload(root, '2.3.0');
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  fs.symlinkSync(path.join(root, 'dist/launcher.js'), path.join(prefix, 'bin/chora'));
  vi.stubEnv('npm_package_resolved', `${registry}/chora-2.3.0.tgz`);
  vi.stubEnv('npm_package_integrity', 'sha512-fixture');
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
  initializeUpdateInstallation(root, !skills, home);
  if (skills) {
    for (const parent of ['.agents/skills', '.claude/skills']) {
      const target = path.join(home, parent, 'chora');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(path.join(root, 'skills/chora'), target, { recursive: true });
    }
    registerManagedSkill('chora', root, home);
  }
  return { temporary, prefix, root, home, paths: updatePaths(root) };
}
type Fixture = ReturnType<typeof fixture>;
interface FakeRegistry {
  versions?: string[];
  metadata?: Record<string, unknown>;
  prefix?: string;
  installedVersion?: string;
  executionVersion?: string;
  install?: (root: string) => void;
  before?: (args: string[]) => Promise<void> | void;
}
function fakeRunner(f: Fixture, options: FakeRegistry = {}) {
  return vi.fn<typeof shell.runBounded>(async (_command, args, commandOptions) => {
    expect(commandOptions.cwd).toBe(f.prefix);
    expect(commandOptions.timeoutMs).toBeGreaterThan(0);
    expect(commandOptions.env).toMatchObject({ CHORA_UPDATE_CHILD: '1', CHORA_AUTO_UPDATE: '0', CHORA_SKIP_AUTO_SKILL_INSTALL: '1', CHORA_UPDATE_ROOT: f.root });
    await options.before?.(args);
    let stdout = '';
    if (args[1] === '--version') stdout = options.executionVersion || '2.4.0';
    else if (args[1] === 'prefix') stdout = commandOptions.env?.npm_config_prefix || options.prefix || f.prefix;
    else if (args[1] === 'config') stdout = registry;
    else if (args[1] === 'view' && args[3] === 'versions') stdout = JSON.stringify(options.versions || ['2.3.0', '2.4.0', '2.5.0-beta.1', '3.0.0']);
    else if (args[1] === 'view') stdout = JSON.stringify({ name: updatePackage(), version: '2.4.0', engines: { node: '>=20' }, dist: { tarball: `${registry}/chora-2.4.0.tgz`, integrity: 'sha512-fixture-next' }, ...options.metadata });
    else if (args[1] === 'install') {
      const stage = args[args.indexOf('--prefix') + 1];
      const root = path.join(stage, 'node_modules/@reunion-labs/chora');
      payload(root, options.installedVersion || '2.4.0');
      atomicJson(path.join(stage, 'package-lock.json'), { packages: { 'node_modules/@reunion-labs/chora': { version: '2.4.0', resolved: `${registry}/chora-2.4.0.tgz`, integrity: 'sha512-fixture-next' } } });
      options.install?.(root);
    } else throw new Error(`Unexpected fixture subprocess: ${args.join(' ')}`);
    return { stdout, stderr: '', status: 0 };
  });
}
function options(f: Fixture) { return { root: f.root, home: f.home }; }
function state(f: Fixture) { return readJson<UpdateState>(f.paths.state)!; }
function withNodeVersion<T>(node: string, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process.versions, 'node') as PropertyDescriptor;
  Object.defineProperty(process.versions, 'node', { ...original, value: node });
  try { return run(); } finally { Object.defineProperty(process.versions, 'node', original); }
}
function recoveryJournal(f: Fixture, next: string): UpdateState {
  const receipt = readJson<Installation>(f.paths.receipt)!;
  return {
    phase: 'ready', checkedAt: 1, targetVersion: '2.4.0', previousRoot: f.root, nextRoot: next, failures: 3, retryAfter: 500,
    previousSkills: receipt.skills,
    nextSkills: receipt.skills.map((skill) => ({ ...skill, digest: digestTree(path.join(next, 'skills', skill.name)) })),
    runtimeDigest: store.runtimeDigest(next), bundledRuntimeDigest: { nextRoot: next, digest: store.bundledRuntimeDigest(next) }
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const temporary of temporaries.splice(0)) fs.rmSync(temporary, { recursive: true, force: true });
});

describe('update version and status contracts', () => {
  it('validates documented examples and actual command data against the published JSON schema', async () => {
    const schemaDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs/json-schemas');
    const validate = new Ajv2020({ allErrors: true }).compile(readJson(path.join(schemaDir, 'update-result.schema.json'))!);
    expect(validate(readJson(path.join(schemaDir, 'update-result.example.json'))), JSON.stringify(validate.errors)).toBe(true);
    const f = fixture();
    const runner = fakeRunner(f);
    const results: Array<{ command: string; data: unknown }> = [
      { command: 'update status', data: updateStatus() },
      { command: 'update status', data: updateStatus(options(f)) },
      { command: 'update apply', data: await executeUpdate({ ...options(f), runner, dryRun: true }) },
      { command: 'update config', data: configureUpdates(false, { ...options(f), dryRun: true }) },
      { command: 'update check', data: await executeUpdate({ ...options(f), runner, check: true }) }
    ];
    const release = acquireUpdateLock(f.root)!;
    results.push({ command: 'update apply', data: await executeUpdate({ ...options(f), runner }) });
    release();
    results.push({ command: 'update apply', data: await executeUpdate({ ...options(f), runner }) });
    results.push({ command: 'update check', data: await executeUpdate({ ...options(f), runner, check: true }) });
    await executeUpdate({ ...options(f), runner, version: 'missing' });
    results.push({ command: 'update status', data: updateStatus(options(f)) });
    results.push({ command: 'update apply', data: await executeUpdate({ ...options(f), runner, automatic: true }) });
    results.push({ command: 'update config', data: configureUpdates(false, options(f)) });
    results.push({ command: 'update apply', data: await executeUpdate({ ...options(f), runner, automatic: true }) });
    for (const result of results) expect(validate({ ok: true, ...JSON.parse(JSON.stringify(result)) }), JSON.stringify(validate.errors)).toBe(true);
  });
  it('chooses the highest newer same-major stable release on every check', () => {
    expect(chooseVersion(['1.9.0', '2.2.0', 'bad', '2.4.0', '2.9.0-rc.1', '2.6.0', '3.0.0'], '2.3.0')).toBe('2.6.0');
    expect(chooseVersion(['2.3.0', '3.0.0'], '2.3.0')).toBeNull();
    expect(chooseVersion(['3.0.0-beta.1'], '2.3.0', '3.0.0-beta.1')).toBe('3.0.0-beta.1');
    expect(chooseVersion(['1.0.0'], '2.3.0', '1.0.0')).toBe('1.0.0');
    expect(() => chooseVersion(['2.4.0'], 'invalid')).toThrow('invalid current');
    expect(() => chooseVersion(['2.4.0'], '2.3.0-beta.1')).toThrow('explicit');
    expect(() => chooseVersion(['2.4.0'], '2.3.0', 'latest')).toThrow('available exact');
    expect(() => chooseVersion(['2.4.0'], '2.3.0', '2.5.0')).toThrow('available exact');
  });

  it('reports source copies without writing update state and provides a read-only dry-run', async () => {
    expect(updateStatus()).toMatchObject({ supported: false, enabled: false, phase: 'unsupported', dryRun: false });
    expect(await executeUpdate()).toMatchObject({ supported: false, phase: 'unsupported' });
    expect(configureUpdates(true)).toMatchObject({ supported: false, enabled: false, requestedEnabled: true });
    const f = fixture();
    const before = fs.readdirSync(f.paths.store);
    const runner = fakeRunner(f);
    expect(await executeUpdate({ ...options(f), runner, dryRun: true })).toMatchObject({ phase: 'planned', policy: 'same-major-stable', requestedVersion: null, dryRun: true });
    expect(await executeUpdate({ ...options(f), runner, dryRun: true, version: '3.0.0' })).toMatchObject({ policy: 'explicit-version', requestedVersion: '3.0.0' });
    expect(runner).not.toHaveBeenCalled();
    expect(fs.readdirSync(f.paths.store)).toEqual(before);
    expect(configureUpdates(false, { ...options(f), dryRun: true })).toMatchObject({ enabled: true, requestedEnabled: false });
    expect(fs.existsSync(f.paths.config)).toBe(false);
    expect(configureUpdates(false, options(f))).toMatchObject({ enabled: false });
    expect(updateStatus(options(f))).toMatchObject({ bootstrapVersion: '2.3.0', activeVersion: '2.3.0', executionRoot: f.root, state: null, locked: false });
    expect(updateStatus(options(f))).toMatchObject({ runningRoot: store.packageRoot(), runningVersion: readJson<{ version: string }>(path.join(store.packageRoot(), 'package.json'))!.version });
    expect(await executeUpdate({ ...options(f), runner, automatic: true })).toMatchObject({ phase: 'disabled' });
    configureUpdates(true, options(f));
    vi.stubEnv('CHORA_AUTO_UPDATE', '0');
    expect(await executeUpdate({ ...options(f), runner, automatic: true })).toMatchObject({ phase: 'disabled' });
  });

  it('checks every successful invocation without normal-operation throttling and never installs for check', async () => {
    const f = fixture();
    const runner = fakeRunner(f);
    for (let index = 0; index < 2; index++) {
      expect(await executeUpdate({ ...options(f), runner, check: true, automatic: true })).toMatchObject({ phase: 'available', targetVersion: '2.4.0' });
    }
    expect(runner.mock.calls.filter(([, args]) => args[1] === 'view' && args[3] === 'versions')).toHaveLength(2);
    expect(runner.mock.calls.some(([, args]) => args[1] === 'install')).toBe(false);
    expect(selectedRoot(f.root)).toBe(f.root);
    expect(state(f)).toMatchObject({ failures: 0, retryAfter: 0 });
  });

  it('reports already-current and explicit-current releases with failure backoff cleared', async () => {
    const f = fixture(false);
    const runner = fakeRunner(f, { versions: ['2.3.0', '3.0.0'] });
    expect(await executeUpdate({ ...options(f), runner })).toMatchObject({ phase: 'current' });
    expect(await executeUpdate({ ...options(f), runner, version: '2.3.0' })).toMatchObject({ phase: 'current' });
    expect(state(f)).toMatchObject({ phase: 'current', failures: 0, retryAfter: 0 });
  });

  it('makes the explicit read-only environment cover manual apply and configuration writes', async () => {
    const f = fixture();
    const runner = fakeRunner(f);
    vi.stubEnv('CHORA_READ_ONLY', '1');
    expect((await executeUpdate({ ...options(f), runner })).phase).toBe('planned');
    expect(configureUpdates(false, options(f))).toMatchObject({ enabled: false, configuredEnabled: true, dryRun: true });
    expect(runner).not.toHaveBeenCalled();
    expect(fs.existsSync(f.paths.config)).toBe(false);
  });
});

describe('isolated generation installation and shared Skill pointer switching', () => {
  it('keeps the old package complete until readback and switches CLI plus managed Skills together', async () => {
    const f = fixture();
    const oldDigest = digestTree(path.join(f.root, 'skills/chora'));
    const thirdParty = path.join(f.home, '.agents/skills/third-party/SKILL.md');
    write(thirdParty, 'keep third party');
    const runner = fakeRunner(f, { before: (args) => {
      if (args[1] === '--version') {
        expect(selectedRoot(f.root)).toBe(f.root);
        expect(fs.readFileSync(path.join(f.home, '.agents/skills/chora/references/detail.md'), 'utf8')).toBe('resource 2.3.0\n');
      }
    } });
    const result = await executeUpdate({ ...options(f), runner });
    expect(result).toMatchObject({ phase: 'updated', activeVersion: '2.4.0', bootstrapVersion: '2.3.0' });
    expect(selectedRoot(f.root)).toBe(state(f).nextRoot);
    expect(digestTree(path.join(f.root, 'skills/chora'))).toBe(oldDigest);
    expect(fs.readFileSync(path.join(f.home, '.agents/skills/chora/references/detail.md'), 'utf8')).toBe('resource 2.4.0\n');
    expect(fs.readFileSync(path.join(f.home, '.claude/skills/chora/references/detail.md'), 'utf8')).toBe('resource 2.4.0\n');
    expect(fs.readFileSync(thirdParty, 'utf8')).toBe('keep third party');
    expect(fs.existsSync(path.join(f.home, '.agents/skills/chora-extra'))).toBe(false);
    const install = runner.mock.calls.find(([, args]) => args[1] === 'install')!;
    expect(install[1]).toEqual(expect.arrayContaining(['--global=false', '--install-strategy=nested', '--package-lock=true', '--save-exact', '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0', `${updatePackage()}@2.4.0`]));
    expect(install[1][install[1].indexOf('--prefix') + 1]).toContain(f.paths.generations);
    expect(fs.realpathSync(path.join(f.prefix, 'bin/chora'))).toBe(path.join(f.root, 'dist/launcher.js'));
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    expect(fs.readFileSync(f.paths.log, 'utf8').trim().split('\n').map((line) => JSON.parse(line).phase)).toEqual(['checking', 'installing', 'ready', 'updated']);
  });

  it('deduplicates concurrent updates and leaves another invocation on the complete old version', async () => {
    const f = fixture();
    let entered!: () => void;
    let resume!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const runner = fakeRunner(f, { before: async (args) => { if (args[1] === 'install') { entered(); await gate; } } });
    const first = executeUpdate({ ...options(f), runner });
    await started;
    expect(await executeUpdate({ ...options(f), runner })).toMatchObject({ phase: 'busy', locked: true });
    expect(updateStatus(options(f))).toMatchObject({ activeVersion: '2.3.0', locked: true });
    resume();
    expect(await first).toMatchObject({ phase: 'updated', activeVersion: '2.4.0' });
    expect(runner.mock.calls.filter(([, args]) => args[1] === 'install')).toHaveLength(1);
  });

  it.each([
    ['wrong package version', { installedVersion: '2.4.1' }],
    ['wrong executable version', { executionVersion: '2.4.1' }],
    ['missing package', { install: (root: string) => fs.rmSync(path.join(root, 'package.json')) }],
    ['missing bin declaration', { install: (root: string) => atomicJson(path.join(root, 'package.json'), { name: updatePackage(), version: '2.4.0' }) }],
    ['incompatible installed Node', { install: (root: string) => { const pkg = readJson<Record<string, unknown>>(path.join(root, 'package.json'))!; atomicJson(path.join(root, 'package.json'), { ...pkg, engines: { node: '<1' } }); } }],
    ['missing installed engine', { install: (root: string) => { const pkg = readJson<Record<string, unknown>>(path.join(root, 'package.json'))!; delete pkg.engines; atomicJson(path.join(root, 'package.json'), pkg); } }],
    ['stale bundled Skill', { install: (root: string) => write(path.join(root, 'skills/chora/SKILL.md'), 'version: "2.3.0"\n') }],
    ['missing Skill resource', { install: (root: string) => fs.rmSync(path.join(root, 'skills/chora/SKILL.md')) }]
  ] as const)('rejects installer success with %s without switching', async (_label, settings) => {
    const f = fixture();
    const result = await executeUpdate({ ...options(f), runner: fakeRunner(f, settings) });
    expect(result.phase).toBe('failed');
    expect(selectedRoot(f.root)).toBe(f.root);
    expect(state(f)).toMatchObject({ phase: 'failed', failures: 1 });
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it('does not overwrite local Skill edits made while installation is running', async () => {
    const f = fixture();
    const target = path.join(f.home, '.agents/skills/chora/SKILL.md');
    const runner = fakeRunner(f, { install: () => write(target, 'user edit during install') });
    expect((await executeUpdate({ ...options(f), runner })).phase).toBe('failed');
    expect(state(f).error).toContain('Modified Skill content');
    expect(selectedRoot(f.root)).toBe(f.root);
    expect(fs.readFileSync(target, 'utf8')).toBe('user edit during install');
  });

  it('rejects a concurrently changed pointer and rolls back a post-switch Skill verification failure', async () => {
    const f = fixture();
    const alternative = path.join(f.paths.generations, 'alternative/node_modules/@reunion-labs/chora');
    payload(alternative, '2.3.1');
    const runner = fakeRunner(f, { install: () => linkAtomic(alternative, f.paths.current) });
    expect((await executeUpdate({ ...options(f), runner })).phase).toBe('failed');
    expect(state(f).error).toContain('Active version changed');
    expect(selectedRoot(f.root)).toBe(alternative);
    linkAtomic(f.root, f.paths.current);
    const verify = store.verifyManagedSkills;
    vi.spyOn(store, 'verifyManagedSkills').mockImplementation((installation, active) => {
      if (active !== f.root) throw new Error('synthetic post-switch Skill readback failure');
      return verify(installation, active);
    });
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f) })).phase).toBe('failed');
    expect(selectedRoot(f.root)).toBe(f.root);
    expect(readJson<Installation>(f.paths.receipt)!.skills[0].digest).toBe(digestTree(path.join(f.root, 'skills/chora')));
  });

  it.each(['absent', 'empty', 'version', 'source', 'integrity'])('rejects staged package-lock %s mismatch', async (mismatch) => {
    const f = fixture();
    const runner = fakeRunner(f, { install: (root) => {
      const file = path.resolve(root, '../../..', 'package-lock.json');
      if (mismatch === 'absent') fs.rmSync(file);
      else if (mismatch === 'empty') atomicJson(file, { packages: {} });
      else {
        const lock = readJson<{ packages: Record<string, Record<string, string>> }>(file)!;
        const entry = lock.packages['node_modules/@reunion-labs/chora'];
        entry[mismatch === 'source' ? 'resolved' : mismatch] = 'mismatch';
        atomicJson(file, lock);
      }
    } });
    expect((await executeUpdate({ ...options(f), runner })).phase).toBe('failed');
    expect(state(f).error).toContain('integrity/provenance readback mismatch');
    expect(selectedRoot(f.root)).toBe(f.root);
  });

  it('accepts the alternate npm package-lock package key after exact provenance verification', async () => {
    const f = fixture(false);
    const runner = fakeRunner(f, { install: (root) => {
      const file = path.resolve(root, '../../..', 'package-lock.json');
      const lock = readJson<{ packages: Record<string, unknown> }>(file)!;
      atomicJson(file, { packages: { '@reunion-labs/chora': lock.packages['node_modules/@reunion-labs/chora'] } });
    } });
    expect((await executeUpdate({ ...options(f), runner })).phase).toBe('updated');
  });
});

describe('update failures, environment compatibility, backoff and recovery', () => {
  it.each([
    ['package identity', { name: 'wrong-package' }], ['target version', { version: '2.9.0' }],
    ['engine missing', { engines: undefined }], ['engine incompatible', { engines: { node: '<1' } }],
    ['OS incompatible', { os: ['not-this-platform'] }], ['CPU incompatible', { cpu: ['not-this-cpu'] }],
    ['integrity missing', { dist: { tarball: `${registry}/package.tgz` } }],
    ['tarball missing', { dist: { integrity: 'sha512-fixture' } }],
    ['registry mismatch', { dist: { integrity: 'sha512-fixture', tarball: 'https://untrusted.example/package.tgz' } }]
  ])('rejects candidate %s before install', async (_label, metadata) => {
    const f = fixture();
    const runner = fakeRunner(f, { metadata: metadata as Record<string, unknown> });
    expect((await executeUpdate({ ...options(f), runner })).phase).toBe('failed');
    expect(runner.mock.calls.some(([, args]) => args[1] === 'install')).toBe(false);
    expect(selectedRoot(f.root)).toBe(f.root);
  });

  it.each([undefined, {}, { resolved: undefined }, { integrity: undefined }, { resolved: 'file:/tmp/package.tgz' }])('rejects unproven npm installation provenance (%j)', async (entry) => {
    const f = fixture();
    const receipt = readJson<Installation>(f.paths.receipt)!;
    const source = entry === undefined || Object.keys(entry).length === 0 ? entry : { ...receipt.source, ...entry };
    atomicJson(f.paths.receipt, { ...receipt, source });
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f) })).phase).toBe('failed');
    expect(state(f).error).toContain('provenance');
  });

  it('accepts compatible OS/CPU metadata', async () => {
    const f = fixture(false);
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f, { metadata: { os: [process.platform], cpu: [process.arch] } }), check: true })).phase).toBe('available');
  });

  it('uses the verified receipt prefix even when the current npm default targets another installation', async () => {
    const f = fixture();
    const runner = fakeRunner(f, { prefix: f.home });
    const result = await executeUpdate({ ...options(f), runner });
    expect(result).toMatchObject({ phase: 'updated', locked: false });
    expect(runner.mock.calls.every(([, , opts]) => opts.env?.npm_config_prefix === f.prefix)).toBe(true);
    for (const [, args, opts] of runner.mock.calls.filter(([, args]) => args[1] === 'prefix')) {
      expect(args).toContain('--global');
      expect(opts.env?.npm_config_prefix).toBe(f.prefix);
    }
    expect(runner.mock.calls.every(([, , opts]) => opts.cwd === f.prefix)).toBe(true);
    expect(fs.readdirSync(f.home)).toEqual(expect.arrayContaining(['.agents', '.claude']));
    expect(selectedRoot(f.root)).toContain(f.paths.generations);
  });

  it('rejects npm returning another prefix even after the subprocess environment is explicitly scoped', async () => {
    const f = fixture();
    const delegate = fakeRunner(f);
    const runner: typeof shell.runBounded = async (command, args, opts) => {
      expect(opts.env?.npm_config_prefix).toBe(f.prefix);
      return args[1] === 'prefix' ? { stdout: f.home, stderr: '', status: 0 } : delegate(command, args, opts);
    };
    expect(await executeUpdate({ ...options(f), runner })).toMatchObject({ phase: 'failed', locked: false });
    expect(state(f).error).toContain('prefix differs');
    expect(selectedRoot(f.root)).toBe(f.root);
  });

  it('does not suppress non-JSON filesystem failures while reading the selected manifest', () => {
    const f = fixture();
    const generation = path.join(f.paths.generations, 'unreadable/node_modules/@reunion-labs/chora');
    payload(generation, '2.4.0');
    linkAtomic(generation, f.paths.current);
    const read = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(file) === path.join(generation, 'package.json')) throw Object.assign(new Error('synthetic selected manifest access denied'), { code: 'EACCES' });
      return read(file, opts as undefined);
    }) as typeof fs.readFileSync);
    expect(() => updateStatus(options(f))).toThrow('selected manifest access denied');
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it('rejects ordinary updates with unknown active version instead of inventing a current version', async () => {
    const f = fixture();
    const runner = fakeRunner(f);
    await executeUpdate({ ...options(f), runner });
    fs.rmSync(path.join(selectedRoot(f.root), 'package.json'));
    expect(await executeUpdate({ ...options(f), runner })).toMatchObject({ phase: 'failed', locked: false });
    expect(state(f).error).toContain('invalid current');
  });

  it('returns busy with the live lock state when an owner appears after the initial status snapshot', async () => {
    const f = fixture();
    const mkdir = fs.mkdirSync;
    let raced = false;
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((directory: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
      if (String(directory) === f.paths.lock && !raced) {
        raced = true;
        mkdir(directory, opts);
        atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: process.pid, token: 'race-owner' });
      }
      return mkdir(directory, opts);
    }) as typeof fs.mkdirSync);
    const runner = fakeRunner(f);
    expect(await executeUpdate({ ...options(f), runner })).toMatchObject({ phase: 'busy', locked: true });
    expect(runner).not.toHaveBeenCalled();
    expect(fs.existsSync(f.paths.lock)).toBe(true);
  });

  it('reports terminal results after releasing its lock while preserving another owner as busy', async () => {
    const f = fixture();
    const runner = fakeRunner(f);
    expect(await executeUpdate({ ...options(f), runner, check: true })).toMatchObject({ phase: 'available', locked: false });
    const release = acquireUpdateLock(f.root)!;
    expect(await executeUpdate({ ...options(f), runner })).toMatchObject({ phase: 'busy', locked: true });
    release();
    expect(await executeUpdate({ ...options(f), runner })).toMatchObject({ phase: 'updated', locked: false });
    expect(await executeUpdate({ ...options(f), runner })).toMatchObject({ phase: 'current', locked: false });
    const fail: typeof shell.runBounded = async () => ({ stdout: '', stderr: 'npm error code ENETUNREACH', status: 1 });
    expect(await executeUpdate({ ...options(f), runner: fail })).toMatchObject({ phase: 'failed', locked: false });
    expect(updateStatus(options(f))).toMatchObject({ locked: false });
  });

  it('persists network/permission/installer failure, backs off only failures, and allows explicit retry', async () => {
    const f = fixture();
    const runner = vi.fn<typeof shell.runBounded>(async () => ({ stdout: '', stderr: 'network or permission error', status: 13 }));
    expect((await executeUpdate({ ...options(f), runner, now: () => 1000 })).phase).toBe('failed');
    expect(state(f)).toMatchObject({ failures: 1, checkedAt: 1000, retryAfter: 31000 });
    expect((await executeUpdate({ ...options(f), runner, now: () => 1001, automatic: true })).phase).toBe('backoff');
    expect(runner).toHaveBeenCalledTimes(1);
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f), now: () => 1001 })).phase).toBe('updated');
    expect(state(f)).toMatchObject({ failures: 0, retryAfter: 0 });
  });

  it.each(['view', 'install'])('preserves the active generation when npm %s fails and permits explicit recovery', async (operation) => {
    const f = fixture();
    const registryRunner = fakeRunner(f);
    const runner: typeof shell.runBounded = async (executable, args, opts) => args[1] === operation
      ? { stdout: '', stderr: operation === 'view' ? 'npm error code ENETUNREACH' : 'npm error code EACCES', status: 1 }
      : registryRunner(executable, args, opts);
    expect((await executeUpdate({ ...options(f), runner })).phase).toBe('failed');
    expect(state(f).error).toContain(operation === 'view' ? 'ENETUNREACH' : 'EACCES');
    expect(selectedRoot(f.root)).toBe(f.root);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    expect((await executeUpdate({ ...options(f), runner: registryRunner, recover: true })).phase).toBe('updated');
  });

  it('enforces a single total deadline and caps repeated failure backoff', async () => {
    const f = fixture();
    atomicJson(f.paths.state, { phase: 'failed', checkedAt: 0, failures: 10, retryAfter: 0 });
    const result = await executeUpdate({ ...options(f), timeoutMs: 0, now: () => 1000, runner: fakeRunner(f) });
    expect(result.phase).toBe('failed');
    expect(state(f)).toMatchObject({ error: 'Update deadline exceeded.', retryAfter: 3601000 });
  });

  it('uses the default bounded runner and stores safe failure codes without leaking subprocess output', async () => {
    const f = fixture();
    const bounded = vi.spyOn(shell, 'runBounded');
    bounded.mockResolvedValueOnce({ stdout: '', stderr: 'npm ERR! code EACCES secret-token-should-not-be-saved', status: 13 });
    expect((await executeUpdate(options(f))).phase).toBe('failed');
    expect(state(f).error).toContain('EACCES');
    expect(fs.readFileSync(f.paths.log, 'utf8')).not.toContain('secret-token');
    bounded.mockResolvedValueOnce({ stdout: '', stderr: '', status: 124 });
    expect((await executeUpdate(options(f))).phase).toBe('failed');
    expect(state(f).error).toContain('TIMEOUT');
  });

  it('rejects an unrecognized npm executable and releases locks when failure logging also fails', async () => {
    const f = fixture();
    const original = fs.realpathSync;
    const npm = path.join(path.dirname(process.execPath), 'npm');
    vi.spyOn(fs, 'realpathSync').mockImplementation((file, opts) => String(file) === npm ? '/unknown-installer.js' : original(file, opts as undefined));
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f) })).phase).toBe('failed');
    expect(state(f).error).toContain('reliably locate');
    vi.restoreAllMocks();
    vi.spyOn(fs, 'appendFileSync').mockImplementation(() => { throw new Error('log permission denied'); });
    await expect(executeUpdate({ ...options(f), runner: fakeRunner(f) })).rejects.toThrow('log permission denied');
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it('releases the acquired lock even if pointer resolution fails before update work starts', async () => {
    const f = fixture();
    const select = store.selectedRoot;
    let reads = 0;
    vi.spyOn(store, 'selectedRoot').mockImplementation((root) => {
      if (++reads === 2) throw new Error('pointer became unreadable after lock acquisition');
      return select(root);
    });
    await expect(executeUpdate({ ...options(f), runner: fakeRunner(f) })).rejects.toThrow('pointer became unreadable');
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['identity', 'disabled', 'backoff'])('rechecks %s after acquiring the lock instead of acting on the earlier snapshot', async (change) => {
    const f = fixture();
    const runner = fakeRunner(f);
    const mkdir = fs.mkdirSync;
    let changed = false;
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((directory: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
      const result = mkdir(directory, opts);
      if (String(directory) === f.paths.lock && !changed) {
        changed = true;
        if (change === 'identity') fs.rmSync(f.paths.receipt);
        else if (change === 'disabled') atomicJson(f.paths.config, { enabled: false });
        else atomicJson(f.paths.state, { phase: 'failed', checkedAt: 100, failures: 1, retryAfter: 10000 });
      }
      return result;
    }) as typeof fs.mkdirSync);
    expect((await executeUpdate({ ...options(f), runner, automatic: true, now: () => 100 })).phase).toBe(change === 'identity' ? 'unsupported' : change);
    expect(runner).not.toHaveBeenCalled();
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it('recovers a committed generation by independently verifying its package and Skills', async () => {
    const f = fixture();
    const next = path.join(f.paths.generations, 'interrupted/lib/node_modules/@reunion-labs/chora');
    payload(next, '2.4.0');
    linkAtomic(next, f.paths.current);
    atomicJson(f.paths.state, recoveryJournal(f, next));
    const runner = fakeRunner(f);
    expect((await executeUpdate({ ...options(f), runner, recover: true })).phase).toBe('updated');
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith(process.execPath, [path.join(next, 'dist/index.js'), '--version'], expect.anything());
    expect(state(f)).toMatchObject({ failures: 0, retryAfter: 0 });
    expect(readJson<Installation>(f.paths.receipt)!.skills.every((skill) => skill.digest === digestTree(path.join(next, 'skills', skill.name)))).toBe(true);
  });

  it('verifies the runtime of a distribution that bundles packages beyond its thin dist entries', async () => {
    const f = fixture();
    const next = path.join(f.paths.generations, 'bundled/node_modules/@reunion-labs/chora');
    payload(next, '2.4.0');
    write(path.join(next, 'package.json'), JSON.stringify({ name: updatePackage(), version: '2.4.0', type: 'module', engines: { node: '>=20' }, bin: { 'chora': 'dist/launcher.js' }, bundleDependencies: ['inner'] }));
    const runtime = path.join(next, 'node_modules/inner/dist/runtime.js');
    write(runtime, '// real runtime\n');
    atomicJson(f.paths.state, recoveryJournal(f, next));
    linkAtomic(next, f.paths.current);
    write(runtime, '// tampered runtime\n');
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true })).phase).toBe('failed');
    expect(state(f).error).toContain('runtime readback mismatch');
    write(runtime, '// real runtime\n');
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true })).phase).toBe('updated');
  });

  it('keeps accepting update state written by an earlier release, which has only the dist-only runtimeDigest', async () => {
    const f = fixture();
    const next = path.join(f.paths.generations, 'legacy/node_modules/@reunion-labs/chora');
    payload(next, '2.4.0');
    write(path.join(next, 'package.json'), JSON.stringify({ name: updatePackage(), version: '2.4.0', type: 'module', engines: { node: '>=20' }, bin: { 'chora': 'dist/launcher.js' }, bundleDependencies: ['inner'] }));
    write(path.join(next, 'node_modules/inner/dist/runtime.js'), '// not covered by the earlier rule\n');
    const { bundledRuntimeDigest: _bundled, ...journal } = recoveryJournal(f, next);
    atomicJson(f.paths.state, journal);
    linkAtomic(next, f.paths.current);
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true })).phase).toBe('updated');
  });

  it('ignores a full-runtime digest that belongs to another generation but still checks dist', async () => {
    const f = fixture();
    const next = path.join(f.paths.generations, 'other/node_modules/@reunion-labs/chora');
    payload(next, '2.4.0');
    atomicJson(f.paths.state, { ...recoveryJournal(f, next), bundledRuntimeDigest: { nextRoot: f.root, digest: '0'.repeat(64) } });
    linkAtomic(next, f.paths.current);
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true })).phase).toBe('updated');
  });

  it('rejects a full-runtime digest of this generation that no longer matches', async () => {
    const f = fixture();
    const next = path.join(f.paths.generations, 'mismatch/node_modules/@reunion-labs/chora');
    payload(next, '2.4.0');
    atomicJson(f.paths.state, { ...recoveryJournal(f, next), bundledRuntimeDigest: { nextRoot: next, digest: '0'.repeat(64) } });
    linkAtomic(next, f.paths.current);
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true })).phase).toBe('failed');
    expect(state(f).error).toContain('runtime readback mismatch');
  });

  it('writes state an earlier bootstrap can recover from: runtimeDigest is exactly the digest of dist', async () => {
    const f = fixture();
    let staged = '';
    const runner = fakeRunner(f, {
      install: (root) => {
        staged = root;
        write(path.join(root, 'package.json'), JSON.stringify({ name: updatePackage(), version: '2.4.0', type: 'module', engines: { node: '>=20' }, bin: { 'chora': 'dist/launcher.js' }, bundleDependencies: ['inner'] }));
        write(path.join(root, 'node_modules/inner/dist/runtime.js'), '// bundled runtime\n');
      }
    });
    expect((await executeUpdate({ ...options(f), runner })).phase).toBe('updated');
    const written = state(f);
    // An earlier `update recover` compares nothing but this.
    expect(written.runtimeDigest).toBe(digestTree(path.join(staged, 'dist')));
    expect(written).not.toHaveProperty('runtimeDigestVersion');
    expect(written.bundledRuntimeDigest).toEqual({ nextRoot: staged, digest: store.bundledRuntimeDigest(staged) });
    expect(written.bundledRuntimeDigest!.digest).not.toBe(written.runtimeDigest);
    // The same state, interrupted before `updated`, recovers under the new rules and detects a tampered bundled package.
    atomicJson(f.paths.state, { ...written, phase: 'ready' });
    write(path.join(staged, 'node_modules/inner/dist/runtime.js'), '// tampered\n');
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true })).phase).toBe('failed');
    expect(state(f).error).toContain('runtime readback mismatch');
  });

  it('retains the commit journal after failed recovery and re-verifies it before a successful retry', async () => {
    const f = fixture();
    const next = path.join(f.paths.generations, 'retry/node_modules/@reunion-labs/chora');
    payload(next, '2.4.0');
    const journal = recoveryJournal(f, next);
    atomicJson(f.paths.state, journal);
    linkAtomic(next, f.paths.current);
    const executable = path.join(next, 'dist/index.js');
    const expected = fs.readFileSync(executable, 'utf8');
    write(executable, '// modified after interrupted commit');
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true })).phase).toBe('failed');
    expect(state(f)).toMatchObject({ nextRoot: next, runtimeDigest: journal.runtimeDigest, nextSkills: journal.nextSkills });
    write(executable, expected);
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true })).phase).toBe('updated');
  });

  it.each(['skills', 'runtime', 'version', 'target'])('rejects interrupted commit with missing or mismatched %s evidence', async (missing) => {
    const f = fixture();
    const next = path.join(f.paths.generations, 'invalid/node_modules/@reunion-labs/chora');
    payload(next, '2.4.0');
    const journal = recoveryJournal(f, next);
    if (missing === 'skills') delete journal.nextSkills;
    if (missing === 'runtime') delete journal.runtimeDigest;
    if (missing === 'target') delete journal.targetVersion;
    atomicJson(f.paths.state, journal);
    linkAtomic(next, f.paths.current);
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f, { executionVersion: missing === 'version' ? 'wrong' : '2.4.0' }), recover: true })).phase).toBe('failed');
    expect(state(f).error).toContain('Interrupted commit');
  });

  it.each(['ready', 'updated'])('rebuilds an explicitly requested same version from a fresh generation when a %s runtime is damaged', async (phase) => {
    const f = fixture();
    const next = path.join(f.paths.generations, 'damaged/node_modules/@reunion-labs/chora');
    payload(next, '2.4.0');
    const journal = recoveryJournal(f, next);
    atomicJson(f.paths.state, { ...journal, phase });
    if (phase === 'updated') {
      const receipt = readJson<Installation>(f.paths.receipt)!;
      atomicJson(f.paths.receipt, { ...receipt, skills: journal.nextSkills });
    }
    linkAtomic(next, f.paths.current);
    fs.rmSync(path.join(next, 'dist/index.js'));
    const runner = fakeRunner(f);
    expect((await executeUpdate({ ...options(f), runner, recover: true, version: '2.4.0' })).phase).toBe('updated');
    expect(selectedRoot(f.root)).not.toBe(next);
    expect(fs.existsSync(path.join(selectedRoot(f.root), 'dist/index.js'))).toBe(true);
    expect(runner.mock.calls.filter(([, args]) => args[1] === 'install')).toHaveLength(1);
  });

  it.each(['missing', 'malformed'])('recovers an exact target without reading a valid current version from a %s selected package.json', async (failure) => {
    const f = fixture();
    const runner = fakeRunner(f);
    expect((await executeUpdate({ ...options(f), runner })).phase).toBe('updated');
    const damaged = selectedRoot(f.root);
    const manifest = path.join(damaged, 'package.json');
    if (failure === 'missing') fs.rmSync(manifest);
    else write(manifest, '{invalid-json');
    const status = updateStatus(options(f));
    expect(status).toMatchObject({ executionRoot: damaged, supported: true });
    expect(await executeUpdate({ ...options(f), runner, recover: true, version: '2.4.0' })).toMatchObject({ phase: 'updated', activeVersion: '2.4.0', locked: false });
    expect(selectedRoot(f.root)).not.toBe(damaged);
    expect(readJson<{ version: string }>(path.join(selectedRoot(f.root), 'package.json'))!.version).toBe('2.4.0');
  });

  it('preserves the current Skill ownership journal when an explicit repair install fails, allowing a second repair', async () => {
    const f = fixture();
    const next = path.join(f.paths.generations, 'pending/node_modules/@reunion-labs/chora');
    payload(next, '2.4.0');
    const journal = recoveryJournal(f, next);
    atomicJson(f.paths.state, journal);
    linkAtomic(next, f.paths.current);
    fs.rmSync(path.join(next, 'dist/index.js'));
    const registryRunner = fakeRunner(f);
    const failInstall: typeof shell.runBounded = async (executable, args, opts) => args[1] === 'install'
      ? { stdout: '', stderr: 'npm error code ENETUNREACH', status: 1 }
      : registryRunner(executable, args, opts);
    expect((await executeUpdate({ ...options(f), runner: failInstall, recover: true, version: '2.4.0' })).phase).toBe('failed');
    expect(state(f).previousSkills).toEqual(journal.nextSkills);
    expect(selectedRoot(f.root)).toBe(next);
    expect((await executeUpdate({ ...options(f), runner: registryRunner, recover: true, version: '2.4.0' })).phase).toBe('updated');
    expect(selectedRoot(f.root)).not.toBe(next);
  });

  it('repairs a receipt from the previous verified Skill journal after an interrupted rollback', async () => {
    const f = fixture();
    const next = path.join(f.paths.generations, 'rolled-back/node_modules/@reunion-labs/chora');
    payload(next, '2.4.0');
    const journal = recoveryJournal(f, next);
    atomicJson(f.paths.state, { ...journal, phase: 'failed' });
    const receipt = readJson<Installation>(f.paths.receipt)!;
    atomicJson(f.paths.receipt, { ...receipt, skills: journal.nextSkills });
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true, check: true })).phase).toBe('available');
    expect(readJson<Installation>(f.paths.receipt)!.skills).toEqual(journal.previousSkills);
  });

  it('requires explicit recovery after interrupted pointer commit', async () => {
    const f = fixture();
    atomicJson(f.paths.state, { phase: 'ready', nextRoot: f.root, failures: 0, retryAfter: 0 });
    expect((await executeUpdate({ ...options(f), runner: fakeRunner(f) })).phase).toBe('failed');
    expect(state(f).error).toContain('Interrupted commit requires');
  });
});

describe('explicit custom Skill transactions', () => {
  function skillFixture() {
    const f = fixture();
    temporaries.push(f.temporary);
    const bundled = path.join(f.root, 'skills/chora');
    fs.rmSync(bundled, { recursive: true });
    fs.cpSync(path.join(store.packageRoot(), 'skills/chora'), bundled, { recursive: true });
    registerManagedSkill('chora', f.root, f.home);
    const custom = path.join(f.temporary, 'custom-source');
    fs.cpSync(path.join(f.root, 'skills/chora'), custom, { recursive: true });
    write(path.join(custom, 'custom-workflow.txt'), 'preserve the explicitly selected workflow\n');
    vi.stubEnv('HOME', f.home);
    vi.stubEnv('USERPROFILE', f.home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(f.home, '.claude'));
    vi.stubEnv('CHORA_UPDATE_ROOT', f.root);
    vi.spyOn(os, 'homedir').mockReturnValue(f.home);
    // Imported Skill functions execute from the source package. All receipt,
    // pointer, target and payload mutations remain confined to the temp prefix.
    vi.spyOn(store, 'selectedRoot').mockReturnValue(store.packageRoot());
    const targets = [path.join(f.home, '.agents/skills/chora'), path.join(f.home, '.claude/skills/chora')];
    return { ...f, custom, targets };
  }
  function entry(target: string) {
    const stat = fs.lstatSync(target);
    return { link: stat.isSymbolicLink() ? fs.readlinkSync(target) : null, digest: digestTree(target) };
  }
  function backups(target: string) {
    const parent = path.dirname(target);
    return fs.readdirSync(parent).filter((name) => name.startsWith(`${path.basename(target)}.chora-backup-`)).map((name) => path.join(parent, name)).sort();
  }
  function copyInstaller(f: ReturnType<typeof skillFixture>, targets = f.targets, source = f.custom) {
    return vi.fn<typeof shell.run>(() => {
      expect(fs.existsSync(f.paths.lock)).toBe(true);
      // Deliberately do not unlink first: a transaction must detach managed
      // symlinks before an installer can write through them into package data.
      for (const target of targets) {
        fs.mkdirSync(target, { recursive: true });
        for (const file of fs.readdirSync(source)) {
          fs.cpSync(path.join(source, file), path.join(target, file), { recursive: true });
        }
      }
      return { stdout: 'installed', stderr: '', status: 0 };
    });
  }

  it.each([
    ['codex', ['codex'], 1], ['cursor', ['cursor'], 1],
    ['claude-code', ['claude-code'], 2], ['default agents', undefined, 2]
  ] as const)('withdraws only affected ownership for custom success with %s and leaves other targets and payload intact', async (_label, agents, affectedCount) => {
    const f = skillFixture();
    const before = readJson<Installation>(f.paths.receipt)!;
    const snapshots = new Map(before.skills.map((skill) => [skill.target, entry(skill.target)]));
    const payloadDigest = digestTree(path.join(f.root, 'skills'));
    const customDigest = digestTree(f.custom);
    const affected = f.targets.slice(0, affectedCount);
    const runner = copyInstaller(f, affected);
    expect((await installSkill({ source: f.custom, agents: agents ? [...agents] : undefined, run: runner })).installed).toBe(true);
    expect(runner).toHaveBeenCalledOnce();
    const after = readJson<Installation>(f.paths.receipt)!;
    expect(after.skills).toEqual(before.skills.filter((skill) => !affected.includes(skill.target)));
    expect(after.cliOnly).toBe(affectedCount === 2);
    const schema = readJson(path.join(store.packageRoot(), 'docs/json-schemas/update-result.schema.json'))!;
    const validate = new Ajv2020({ allErrors: true }).compile(schema);
    const status = updateStatus(options(f));
    expect(status.installation?.customSkills).toEqual(affected.map((target) => ({ name: 'chora', target, digest: customDigest })));
    expect(validate({ ok: true, command: 'update status', data: JSON.parse(JSON.stringify(status)) }), JSON.stringify(validate.errors)).toBe(true);
    for (const target of affected) expect(entry(target)).toEqual({ link: null, digest: customDigest });
    for (const skill of after.skills) expect(entry(skill.target)).toEqual(snapshots.get(skill.target));
    expect(digestTree(path.join(f.root, 'skills'))).toBe(payloadDigest);
    expect(digestTree(f.custom)).toBe(customDigest);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['nonzero runner', 'throwing runner', 'receipt write'] as const)('restores managed target entries and receipt after %s failure without mutating linked sources', async (failure) => {
    const f = skillFixture();
    const receipt = fs.readFileSync(f.paths.receipt, 'utf8');
    const before = readJson<Installation>(f.paths.receipt)!;
    const snapshots = before.skills.map((skill) => [skill.target, entry(skill.target)] as const);
    const payloadDigest = digestTree(path.join(f.root, 'skills'));
    const customDigest = digestTree(f.custom);
    const copy = copyInstaller(f, [f.targets[0]]);
    let receiptFailure = false;
    if (failure === 'receipt write') {
      const rename = fs.renameSync;
      vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
        if (String(target) === f.paths.receipt && !receiptFailure) {
          receiptFailure = true;
          throw new Error('synthetic receipt write failure');
        }
        rename(source, target);
      });
    }
    const runner = vi.fn<typeof shell.run>((...args) => {
      copy(...args);
      if (failure === 'throwing runner') throw new Error('synthetic installer exception');
      return { stdout: '', stderr: 'synthetic partial installer failure', status: failure === 'nonzero runner' ? 13 : 0 };
    });
    await expect(installSkill({ source: f.custom, agents: ['codex'], run: runner })).rejects.toThrow();
    expect(runner).toHaveBeenCalledOnce();
    if (failure === 'receipt write') expect(receiptFailure).toBe(true);
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(receipt);
    for (const [target, snapshot] of snapshots) expect(entry(target)).toEqual(snapshot);
    expect(digestTree(path.join(f.root, 'skills'))).toBe(payloadDigest);
    expect(digestTree(f.custom)).toBe(customDigest);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it('restores a previously recorded custom directory after a second custom installer partially writes and fails', async () => {
    const f = skillFixture();
    await installSkill({ source: f.custom, run: copyInstaller(f) });
    const receipt = fs.readFileSync(f.paths.receipt, 'utf8');
    const snapshots = f.targets.map((target) => entry(target));
    const sourceDigest = digestTree(f.custom);
    const runner = vi.fn<typeof shell.run>(() => {
      write(path.join(f.targets[0], 'partial-new-file.txt'), 'must disappear on rollback');
      return { stdout: '', stderr: 'partial custom install failed', status: 13 };
    });
    await expect(installSkill({ source: f.custom, run: runner })).rejects.toThrow();
    expect(runner).toHaveBeenCalledOnce();
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(receipt);
    expect(f.targets.map((target) => entry(target))).toEqual(snapshots);
    expect(digestTree(f.custom)).toBe(sourceDigest);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each([
    ['install', 'nonzero runner'], ['install', 'receipt write'],
    ['update', 'nonzero runner'], ['update', 'receipt write']
  ] as const)('restores custom targets and prior ownership when bundled %s has a %s failure', async (operation, failure) => {
    const f = skillFixture();
    await installSkill({ source: f.custom, run: copyInstaller(f) });
    const receipt = fs.readFileSync(f.paths.receipt, 'utf8');
    const snapshots = f.targets.map((target) => entry(target));
    const sourceDigest = digestTree(f.custom);
    let receiptFailure = false;
    if (failure === 'receipt write') {
      const rename = fs.renameSync;
      vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
        if (String(target) === f.paths.receipt && !receiptFailure) {
          receiptFailure = true;
          throw new Error('synthetic bundled receipt write failure');
        }
        rename(source, target);
      });
    }
    const copy = copyInstaller(f, f.targets, path.join(store.packageRoot(), 'skills/chora'));
    const runner = vi.fn<typeof shell.run>((...args) => {
      copy(...args);
      return { stdout: '', stderr: 'synthetic bundled runner failure', status: failure === 'nonzero runner' ? 13 : 0 };
    });
    await expect(operation === 'install' ? installSkill({ run: runner }) : updateSkill({ run: runner })).rejects.toThrow();
    expect(runner).toHaveBeenCalledOnce();
    if (failure === 'receipt write') expect(receiptFailure).toBe(true);
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(receipt);
    expect(f.targets.map((target) => entry(target))).toEqual(snapshots);
    expect(digestTree(f.custom)).toBe(sourceDigest);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['bundled', 'custom'] as const)('does not leave stale ownership after %s installation with mixed supported and other agents', async (kind) => {
    const f = skillFixture();
    const before = readJson<Installation>(f.paths.receipt)!;
    const source = kind === 'bundled' ? path.join(store.packageRoot(), 'skills/chora') : f.custom;
    const untouched = before.skills.filter((skill) => skill.target !== f.targets[0]);
    const snapshots = untouched.map((skill) => entry(skill.target));
    const runner = copyInstaller(f, [f.targets[0]], source);
    expect((await installSkill({ source, agents: ['codex', 'opencode'], run: runner })).installed).toBe(true);
    expect(runner).toHaveBeenCalledOnce();
    const after = readJson<Installation>(f.paths.receipt)!;
    expect(() => store.verifyManagedSkills(after, f.root)).not.toThrow();
    expect(after.skills.filter((skill) => skill.target !== f.targets[0])).toEqual(untouched);
    expect(untouched.map((skill) => entry(skill.target))).toEqual(snapshots);
    expect(digestTree(f.targets[0])).toBe(digestTree(source));
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['install', 'update'] as const)('preserves edited recorded custom content before the bundled %s runner can overwrite it', async (operation) => {
    const f = skillFixture();
    await installSkill({ source: f.custom, run: copyInstaller(f) });
    const receipt = fs.readFileSync(f.paths.receipt, 'utf8');
    write(path.join(f.targets[0], 'custom-workflow.txt'), 'later local customization must survive');
    const snapshots = f.targets.map((target) => entry(target));
    const runner = copyInstaller(f, f.targets, path.join(store.packageRoot(), 'skills/chora'));
    await expect(operation === 'install' ? installSkill({ run: runner }) : updateSkill({ run: runner })).rejects.toThrow('Modified or unowned');
    expect(runner).not.toHaveBeenCalled();
    expect(f.targets.map((target) => entry(target))).toEqual(snapshots);
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(receipt);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['custom install', 'bundled install', 'update'] as const)('releases the lock and retains backups when %s target rollback itself fails', async (operation) => {
    const f = skillFixture();
    const initial = backups(f.targets[0]);
    const rm = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation((target, opts) => {
      if (String(target) === f.targets[0]) throw new Error('synthetic rollback denied');
      rm(target, opts);
    });
    const runner = vi.fn<typeof shell.run>(() => ({ stdout: '', stderr: 'synthetic runner failure', status: 13 }));
    const operations = { 'custom install': () => installSkill({ source: f.custom, run: runner }), 'bundled install': () => installSkill({ run: runner }), update: () => updateSkill({ run: runner }) };
    await expect(operations[operation]()).rejects.toThrow('synthetic rollback denied');
    expect(runner).toHaveBeenCalledOnce();
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    const retained = backups(f.targets[0]).filter((backup) => !initial.includes(backup));
    expect(retained).toHaveLength(1);
    expect(fs.readlinkSync(retained[0])).toBe(path.join(f.paths.current, 'skills/chora'));
  });

  it.each([
    ['install', undefined], ['codex install', ['codex']], ['update', undefined]
  ] as const)('removes the backups made redundant by a bundled %s over managed links and keeps earlier backups', async (operation, agents) => {
    const f = skillFixture();
    const payload = path.join(f.root, 'skills/chora'), managed = path.join(f.paths.current, 'skills/chora');
    const earlier = f.targets.map((target) => `${target}.chora-backup-earlier`);
    fs.cpSync(payload, earlier[0], { recursive: true });
    fs.symlinkSync(managed, earlier[1]);
    const runner = copyInstaller(f, agents ? [f.targets[0]] : f.targets, path.join(store.packageRoot(), 'skills/chora'));
    const done = operation === 'update' ? (await updateSkill({ run: runner })).updated : (await installSkill({ agents: agents ? [...agents] : undefined, run: runner })).installed;
    expect(done).toBe(true);
    expect(runner).toHaveBeenCalledOnce();
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt.cliOnly).toBe(false);
    expect(receipt.skills).toHaveLength(2);
    for (const target of f.targets) expect(receipt.skills).toContainEqual({ name: 'chora', target, digest: digestTree(payload) });
    expect(() => store.verifyManagedSkills(receipt, f.root)).not.toThrow();
    for (const [index, target] of f.targets.entries()) {
      expect(fs.readlinkSync(target)).toBe(managed);
      expect(backups(target)).toEqual([earlier[index]]);
    }
    expect(digestTree(earlier[0])).toBe(digestTree(payload));
    expect(fs.readlinkSync(earlier[1])).toBe(managed);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['install', 'update'] as const)('restores managed links when bundled %s registration fails after the installer ran', async (operation) => {
    const f = skillFixture();
    const managed = path.join(f.paths.current, 'skills/chora');
    const receipt = fs.readFileSync(f.paths.receipt, 'utf8');
    const rename = fs.renameSync;
    let failed = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(target) === f.paths.receipt && !failed) {
        failed = true;
        throw new Error('synthetic receipt write failure');
      }
      rename(source, target);
    });
    const runner = copyInstaller(f, f.targets, path.join(store.packageRoot(), 'skills/chora'));
    await expect(operation === 'install' ? installSkill({ run: runner }) : updateSkill({ run: runner })).rejects.toThrow('synthetic receipt write failure');
    expect(runner).toHaveBeenCalledOnce();
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(receipt);
    for (const target of f.targets) {
      expect(fs.readlinkSync(target)).toBe(managed);
      expect(backups(target)).toEqual([]);
    }
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['standard alias', 'payload copy'] as const)('keeps only the differing custom backup when the bundled Skill restores a custom directory with a Claude %s', async (claude) => {
    const f = skillFixture();
    const payload = path.join(f.root, 'skills/chora'), managed = path.join(f.paths.current, 'skills/chora');
    const customDigest = digestTree(f.custom);
    const initial = f.targets.map((target) => backups(target));
    await installSkill({ source: f.custom, run: copyInstaller(f) });
    const displaced = f.targets.flatMap((target, index) => backups(target).filter((backup) => !initial[index].includes(backup)));
    fs.rmSync(f.targets[1], { recursive: true });
    if (claude === 'standard alias') fs.symlinkSync(f.targets[0], f.targets[1]);
    else fs.cpSync(payload, f.targets[1], { recursive: true });
    const before = f.targets.map((target) => backups(target));
    const runner = copyInstaller(f, f.targets, path.join(store.packageRoot(), 'skills/chora'));
    expect((await installSkill({ run: runner })).installed).toBe(true);
    expect(readJson<Installation>(f.paths.receipt)).toMatchObject({ cliOnly: false, customSkills: [], skills: f.targets.map((target) => ({ name: 'chora', target, digest: digestTree(payload) })) });
    const added = backups(f.targets[0]).filter((backup) => !before[0].includes(backup));
    expect(added).toHaveLength(1);
    expect(fs.lstatSync(added[0]).isDirectory()).toBe(true);
    expect(digestTree(added[0])).toBe(customDigest);
    expect(fs.readFileSync(path.join(added[0], 'custom-workflow.txt'), 'utf8')).toBe('preserve the explicitly selected workflow\n');
    expect(backups(f.targets[1])).toEqual(before[1]);
    expect(displaced).toHaveLength(2);
    for (const backup of displaced) expect(fs.readlinkSync(backup)).toBe(managed);
    expect(digestTree(f.custom)).toBe(customDigest);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it('keeps every backup of custom replacements, including copies of the content they install', async () => {
    const f = skillFixture();
    const managed = path.join(f.paths.current, 'skills/chora'), customDigest = digestTree(f.custom);
    const initial = f.targets.map((target) => backups(target));
    await installSkill({ source: f.custom, run: copyInstaller(f) });
    const first = f.targets.map((target) => backups(target));
    for (const [index] of f.targets.entries()) {
      const added = first[index].filter((backup) => !initial[index].includes(backup));
      expect(added).toHaveLength(1);
      expect(fs.readlinkSync(added[0])).toBe(managed);
    }
    await installSkill({ source: f.custom, run: copyInstaller(f) });
    for (const [index, target] of f.targets.entries()) {
      expect(backups(target)).toEqual(expect.arrayContaining(first[index]));
      const added = backups(target).filter((backup) => !first[index].includes(backup));
      expect(added).toHaveLength(1);
      expect(fs.lstatSync(added[0]).isDirectory()).toBe(true);
      expect(digestTree(added[0])).toBe(customDigest);
      expect(digestTree(target)).toBe(customDigest);
    }
    expect(readJson<Installation>(f.paths.receipt)!.customSkills).toEqual(f.targets.map((target) => ({ name: 'chora', target, digest: customDigest })));
  });

  it.each(['install', 'update'] as const)('succeeds and keeps the redundant backups it cannot remove after a bundled %s', async (operation) => {
    const f = skillFixture();
    const payload = path.join(f.root, 'skills/chora');
    const initial = f.targets.map((target) => backups(target));
    const rm = fs.rmSync;
    const removal = vi.spyOn(fs, 'rmSync').mockImplementation((target, opts) => {
      if (String(target).includes('.chora-backup-')) throw Object.assign(new Error('synthetic backup removal denied'), { code: 'EPERM' });
      rm(target, opts);
    });
    const runner = copyInstaller(f, f.targets, path.join(store.packageRoot(), 'skills/chora'));
    expect(operation === 'install' ? (await installSkill({ run: runner })).installed : (await updateSkill({ run: runner })).updated).toBe(true);
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt.skills).toEqual(f.targets.map((target) => ({ name: 'chora', target, digest: digestTree(payload) })));
    expect(() => store.verifyManagedSkills(receipt, f.root)).not.toThrow();
    for (const [index, target] of f.targets.entries()) {
      const kept = backups(target).filter((backup) => !initial[index].includes(backup));
      expect(kept.map((backup) => fs.lstatSync(backup).isSymbolicLink()).sort()).toEqual([false, true]);
      for (const backup of kept) {
        expect(removal).toHaveBeenCalledWith(backup, { recursive: true, force: true });
        expect(digestTree(backup)).toBe(digestTree(payload));
      }
    }
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['trailing separator', 'dot segment', 'symlink alias'] as const)('reenrolls a canonical-equivalent bundled %s and preserves the replaced custom directory in a backup', async (form) => {
    const f = skillFixture();
    await installSkill({ source: f.custom, run: copyInstaller(f) });
    const customDigest = digestTree(f.custom);
    const bundled = path.join(store.packageRoot(), 'skills/chora');
    let source = form === 'trailing separator' ? `${bundled}/` : `${bundled}/../chora`;
    if (form === 'symlink alias') {
      source = path.join(f.temporary, 'bundled-alias');
      fs.symlinkSync(bundled, source, 'dir');
    }
    const runner = copyInstaller(f, f.targets, bundled);
    const result = await installSkill({ source, run: runner });
    expect(result.installed).toBe(true);
    expect(result.source).toBe(fs.realpathSync(bundled));
    const after = readJson<Installation>(f.paths.receipt)!;
    expect(after.cliOnly).toBe(false);
    expect(after.skills).toHaveLength(2);
    for (const target of f.targets) {
      expect(after.skills.some((skill) => skill.name === 'chora' && skill.target === target)).toBe(true);
      expect(fs.realpathSync(target)).toBe(path.join(f.root, 'skills/chora'));
      const siblings = fs.readdirSync(path.dirname(target)).map((name) => path.join(path.dirname(target), name));
      expect(siblings.some((candidate) => candidate !== target && fs.lstatSync(candidate).isDirectory() && digestTree(candidate) === customDigest)).toBe(true);
    }
    expect(digestTree(f.custom)).toBe(customDigest);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });
});

describe('update process lock ownership and automatic scheduling', () => {
  it('detects edits through an owned Skill symlink before either explicit installer runs', async () => {
    const f = fixture();
    const source = path.join(f.root, 'skills/chora');
    fs.rmSync(source, { recursive: true });
    fs.cpSync(path.join(store.packageRoot(), 'skills/chora'), source, { recursive: true });
    registerManagedSkill('chora', f.root, f.home);
    const edited = path.join(f.home, '.agents/skills/chora/SKILL.md');
    write(edited, 'user edits through owned link');
    vi.stubEnv('CHORA_UPDATE_ROOT', f.root);
    vi.spyOn(os, 'homedir').mockReturnValue(f.home);
    vi.spyOn(store, 'selectedRoot').mockReturnValue(store.packageRoot());
    const runner = vi.fn(() => ({ stdout: '', stderr: '', status: 0 }));
    await expect(installSkill({ run: runner })).rejects.toThrow('Modified Skill content');
    await expect(updateSkill({ run: runner })).rejects.toThrow('Modified Skill content');
    expect(runner).not.toHaveBeenCalled();
    expect(fs.readFileSync(edited, 'utf8')).toBe('user edits through owned link');
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['copy', 'source-link'])('rejects unowned Skill %s content before the installer can touch it', async (kind) => {
    const f = fixture(false);
    vi.stubEnv('CHORA_UPDATE_ROOT', f.root);
    vi.spyOn(os, 'homedir').mockReturnValue(f.home);
    vi.spyOn(store, 'selectedRoot').mockReturnValue(store.packageRoot());
    const source = path.join(f.temporary, 'custom-source');
    const target = path.join(f.home, '.agents/skills/chora');
    fs.cpSync(path.join(store.packageRoot(), 'skills/chora'), source, { recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (kind === 'source-link') fs.symlinkSync(source, target);
    else {
      fs.cpSync(source, target, { recursive: true });
      write(path.join(target, 'my-local-note.md'), 'preserve this customization');
    }
    const before = digestTree(target);
    const runner = vi.fn(() => ({ stdout: '', stderr: '', status: 0 }));
    await expect(installSkill({ run: runner, agents: ['codex'] })).rejects.toThrow(kind === 'source-link' ? 'Unmanaged Skill link' : 'Modified or unowned');
    await expect(updateSkill({ run: runner })).rejects.toThrow(kind === 'source-link' ? 'Unmanaged Skill link' : 'Modified or unowned');
    expect(runner).not.toHaveBeenCalled();
    expect(digestTree(target)).toBe(before);
    if (kind === 'source-link') expect(fs.readlinkSync(target)).toBe(source);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it('serializes explicit bundled Skill installs and updates with the CLI updater and releases on failures', async () => {
    const f = fixture();
    fs.rmSync(path.join(f.root, 'skills/chora'), { recursive: true });
    fs.cpSync(path.join(store.packageRoot(), 'skills/chora'), path.join(f.root, 'skills/chora'), { recursive: true });
    registerManagedSkill('chora', f.root, f.home);
    vi.stubEnv('CHORA_UPDATE_ROOT', f.root);
    vi.spyOn(os, 'homedir').mockReturnValue(f.home);
    // Imported functions stand in for the installed package; receipt and target
    // mutations still use the isolated prefix and HOME.
    vi.spyOn(store, 'selectedRoot').mockReturnValue(store.packageRoot());
    const source = path.join(f.temporary, 'fixture-skill');
    fs.cpSync(path.join(f.root, 'skills/chora'), source, { recursive: true });
    const runner = vi.fn<typeof shell.run>((_command, args) => {
      expect(fs.existsSync(f.paths.lock)).toBe(true);
      for (const parent of ['.agents/skills', '.claude/skills']) {
        fs.cpSync(args[2], path.join(f.home, parent, 'chora'), { recursive: true });
      }
      return { stdout: 'installed', stderr: '', status: 0 };
    });
    expect((await installSkill({ source, run: runner })).installed).toBe(true);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    expect((await updateSkill({ run: runner })).updated).toBe(true);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    const release = acquireUpdateLock(f.root)!;
    await expect(installSkill({ source, run: runner })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('owns this installation') });
    await expect(updateSkill({ run: runner })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect((await installSkill({ source, run: runner, dryRun: true })).dryRun).toBe(true);
    expect((await updateSkill({ run: runner, dryRun: true })).dryRun).toBe(true);
    release();
    const failed = () => ({ stdout: '', stderr: 'synthetic install failure', status: 13 });
    await expect(installSkill({ source, run: failed })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    await expect(updateSkill({ run: failed })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it('refuses writes from a process pinned to an older package after another updater switches the current pointer', async () => {
    const f = fixture();
    vi.stubEnv('CHORA_UPDATE_ROOT', f.root);
    vi.spyOn(os, 'homedir').mockReturnValue(f.home);
    const runner = vi.fn(() => ({ stdout: '', stderr: '', status: 0 }));
    await expect(installSkill({ run: runner })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('generation') });
    await expect(updateSkill({ run: runner })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(runner).not.toHaveBeenCalled();
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    expect(selectedRoot(f.root)).toBe(f.root);
    expect(fs.readFileSync(path.join(f.root, 'skills/chora/references/detail.md'), 'utf8')).toBe('resource 2.3.0\n');
  });

  it('deduplicates active owners and never removes a replaced lock when releasing', () => {
    const f = fixture();
    const release = acquireUpdateLock(f.root)!;
    expect(acquireUpdateLock(f.root)).toBeNull();
    expect(acquireUpdateLock(f.root, true)).toBeNull();
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: process.pid, token: 'different owner' });
    release();
    expect(fs.existsSync(f.paths.lock)).toBe(true);
    fs.rmSync(path.join(f.paths.lock, 'owner.json'));
    release();
    expect(fs.existsSync(f.paths.lock)).toBe(true);
  });

  it('recovers dead owners and old ownerless locks but retains live or recent ones', () => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovered = acquireUpdateLock(f.root, true)!;
    expect(recovered).toBeTypeOf('function');
    recovered();
    fs.mkdirSync(f.paths.lock);
    expect(acquireUpdateLock(f.root, true)).toBeNull();
    const old = new Date(Date.now() - UPDATE_TIMEOUT_MS - 1000);
    fs.utimesSync(f.paths.lock, old, old);
    acquireUpdateLock(f.root, true)!();
    fs.mkdirSync(f.paths.lock);
    fs.mkdirSync(`${f.paths.lock}.recovery`);
    expect(acquireUpdateLock(f.root, true)).toBeNull();
  });

  it('recovers the secondary owner left by a process that crashes immediately after acquiring recovery', async () => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const script = `
      import fs from 'node:fs';
      import { acquireUpdateLock } from './src/update.ts';
      const rename = fs.renameSync;
      fs.renameSync = (source, target) => {
        rename(source, target);
        if (String(target) === ${JSON.stringify(`${f.paths.lock}.recovery`)}) process.exit(19);
      };
      acquireUpdateLock(${JSON.stringify(f.root)}, true);
      process.exit(20);
    `;
    expect(await shell.runBounded(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: repoRoot, timeoutMs: 5000 })).toMatchObject({ status: 19 });
    const recovery = `${f.paths.lock}.recovery`;
    const ownerFiles = fs.readdirSync(recovery);
    expect(ownerFiles).toHaveLength(1);
    expect(ownerFiles[0]).toMatch(/^owner-.+\.json$/);
    const owner = readJson<{ pid: number; startedAt: number }>(path.join(recovery, ownerFiles[0]))!;
    expect(owner.pid).not.toBe(process.pid);
    expect(owner.startedAt).toBeGreaterThan(0);
    expect(() => process.kill(owner.pid, 0)).toThrow();
    const release = acquireUpdateLock(f.root, true);
    expect(release).toBeTypeOf('function');
    expect(fs.existsSync(recovery)).toBe(false);
    release!();
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    acquireUpdateLock(f.root, true)!();
  });

  it('allows exactly one real concurrent recovery caller to own a crashed installation', async () => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    atomicJson(path.join(`${f.paths.lock}.recovery`, 'owner-aaaaaaaa.json'), { pid: 99999999 });
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const gate = path.join(f.temporary, 'go'), finish = path.join(f.temporary, 'finish');
    const scripts = Array.from({ length: 4 }, (_, index) => `
      import fs from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      import { acquireUpdateLock } from './src/update.ts';
      fs.writeFileSync(${JSON.stringify(path.join(f.temporary, `ready-${index}`))}, 'ready');
      while (!fs.existsSync(${JSON.stringify(gate)})) await setTimeout(5);
      const release = acquireUpdateLock(${JSON.stringify(f.root)}, true);
      fs.writeFileSync(${JSON.stringify(path.join(f.temporary, `result-${index}`))}, JSON.stringify({ pid: process.pid, acquired: Boolean(release) }));
      if (release) {
        while (!fs.existsSync(${JSON.stringify(finish)})) await setTimeout(5);
        release();
      }
    `);
    const children = scripts.map((script) => shell.runBounded(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: repoRoot, timeoutMs: 10000 }));
    try {
      await vi.waitFor(() => {
        for (let index = 0; index < scripts.length; index++) expect(fs.existsSync(path.join(f.temporary, `ready-${index}`))).toBe(true);
      }, { timeout: 5000 });
      fs.writeFileSync(gate, 'go');
      await vi.waitFor(() => {
        for (let index = 0; index < scripts.length; index++) expect(fs.existsSync(path.join(f.temporary, `result-${index}`))).toBe(true);
      }, { timeout: 5000 });
      const results = scripts.map((_, index) => readJson<{ pid: number; acquired: boolean }>(path.join(f.temporary, `result-${index}`))!);
      const winners = results.filter((result) => result.acquired);
      expect(winners).toHaveLength(1);
      expect(readJson(path.join(f.paths.lock, 'owner.json'))).toMatchObject({ pid: winners[0].pid });
      expect(acquireUpdateLock(f.root, true)).toBeNull();
      expect(readJson(path.join(f.paths.lock, 'owner.json'))).toMatchObject({ pid: winners[0].pid });
    } finally {
      fs.writeFileSync(gate, 'go');
      fs.writeFileSync(finish, 'finish');
      const results = await Promise.all(children);
      for (const result of results) expect(result, result.stderr).toMatchObject({ status: 0 });
    }
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    expect(fs.existsSync(`${f.paths.lock}.recovery`)).toBe(false);
    acquireUpdateLock(f.root, true)!();
  });

  it.each([false, true])('never deletes a live secondary owner, including a permission-protected PID (%s)', (permissionProtected) => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    const filename = path.join(recovery, 'owner-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json');
    atomicJson(filename, { pid: process.pid, token: 'live-token' });
    const old = new Date(Date.now() - UPDATE_TIMEOUT_MS - 1000);
    fs.utimesSync(recovery, old, old);
    if (permissionProtected) vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    expect(acquireUpdateLock(f.root, true)).toBeNull();
    expect(readJson(filename)).toEqual({ pid: process.pid, token: 'live-token' });
    expect(readJson(path.join(f.paths.lock, 'owner.json'))).toEqual({ pid: 99999999 });
  });

  it('keeps an ownerless legacy secondary for the full five-minute grace then permits recovery', () => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    fs.mkdirSync(recovery);
    const started = fs.statSync(recovery).mtimeMs;
    expect(acquireUpdateLock(f.root, true, started + UPDATE_TIMEOUT_MS - 1)).toBeNull();
    expect(fs.existsSync(recovery)).toBe(true);
    const release = acquireUpdateLock(f.root, true, started + UPDATE_TIMEOUT_MS + 1);
    expect(release).toBeTypeOf('function');
    expect(fs.existsSync(recovery)).toBe(false);
    release!();
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['before-unlink', 'before-rmdir'])('preserves a live secondary replacement racing stale cleanup %s', (point) => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    const stale = path.join(recovery, 'owner-aaaaaaaa.json');
    const live = path.join(recovery, 'owner-bbbbbbbb.json');
    atomicJson(stale, { pid: 99999999 });
    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (String(file) === stale) {
        if (point === 'before-unlink') {
          fs.renameSync(recovery, path.join(f.temporary, 'replaced-recovery'));
          atomicJson(live, { pid: process.pid });
        } else {
          unlink(file);
          atomicJson(live, { pid: process.pid });
          return;
        }
      }
      unlink(file);
    });
    expect(acquireUpdateLock(f.root, true)).toBeNull();
    expect(readJson(live)).toEqual({ pid: process.pid });
    expect(readJson(path.join(f.paths.lock, 'owner.json'))).toEqual({ pid: 99999999 });
    spy.mockRestore();
    atomicJson(live, { pid: 99999999 });
    acquireUpdateLock(f.root, true)!();
    expect(fs.existsSync(recovery)).toBe(false);
  });

  it('does not remove a live secondary replacement during its own final cleanup', () => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    const live = path.join(recovery, 'owner-bbbbbbbb.json');
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (path.dirname(String(file)) === recovery) {
        fs.renameSync(recovery, path.join(f.temporary, 'previous-owned-recovery'));
        atomicJson(live, { pid: process.pid });
      }
      unlink(file);
    });
    const release = acquireUpdateLock(f.root, true);
    expect(release).toBeTypeOf('function');
    expect(readJson(live)).toEqual({ pid: process.pid });
    release!();
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    expect(readJson(live)).toEqual({ pid: process.pid });
  });

  it.each(['EEXIST', 'ENOTEMPTY'])('loses a recovery publication race without erasing the winning owner (%s)', (code) => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    const live = path.join(recovery, 'owner-bbbbbbbb.json');
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(target) === recovery) {
        const names = fs.readdirSync(source);
        expect(names).toHaveLength(1);
        expect(readJson(path.join(String(source), names[0]))).toMatchObject({ pid: process.pid });
        atomicJson(live, { pid: process.pid });
        throw Object.assign(new Error('publication lost race'), { code });
      }
      rename(source, target);
    });
    expect(acquireUpdateLock(f.root, true)).toBeNull();
    expect(readJson(live)).toEqual({ pid: process.pid });
    expect(fs.readdirSync(path.dirname(recovery)).filter((name) => name.startsWith(`${path.basename(recovery)}-`))).toEqual([]);
    spy.mockRestore();
    atomicJson(live, { pid: 99999999 });
    acquireUpdateLock(f.root, true)!();
  });

  it.each(['unlink', 'rmdir'])('releases the newly acquired primary if secondary %s cleanup fails and allows retries', (operation) => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    const denied = Object.assign(new Error('secondary cleanup denied'), { code: 'EACCES' });
    const unlink = fs.unlinkSync, rmdir = fs.rmdirSync;
    const spy = operation === 'unlink'
      ? vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        if (path.dirname(String(file)) === recovery) throw denied;
        unlink(file);
      })
      : vi.spyOn(fs, 'rmdirSync').mockImplementation((directory, options) => {
        if (String(directory) === recovery) throw denied;
        rmdir(directory, options);
      });
    expect(() => acquireUpdateLock(f.root, true)).toThrow('secondary cleanup denied');
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    spy.mockRestore();
    const retry = acquireUpdateLock(f.root, true);
    expect(retry).toBeTypeOf('function');
    retry!();
    // A later process can also recover the abandoned secondary, whether populated
    // after unlink failure or legacy-empty after rmdir failure.
    for (const entry of fs.readdirSync(recovery)) atomicJson(path.join(recovery, entry), { pid: 99999999 });
    const old = new Date(Date.now() - UPDATE_TIMEOUT_MS - 1000);
    fs.utimesSync(recovery, old, old);
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    acquireUpdateLock(f.root, true)!();
    expect(fs.existsSync(recovery)).toBe(false);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it('surfaces secondary cleanup failure without deleting an existing live primary', () => {
    const f = fixture();
    const release = acquireUpdateLock(f.root)!;
    const owner = readJson(path.join(f.paths.lock, 'owner.json'));
    const recovery = `${f.paths.lock}.recovery`;
    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (path.dirname(String(file)) === recovery) throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
      unlink(file);
    });
    expect(() => acquireUpdateLock(f.root, true)).toThrow('cleanup denied');
    expect(readJson(path.join(f.paths.lock, 'owner.json'))).toEqual(owner);
    spy.mockRestore();
    release();
  });

  it.each([false, true])('cleans a primary whose owner write fails during recovery=%s', (recover) => {
    const f = fixture();
    if (recover) {
      fs.mkdirSync(f.paths.lock);
      atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    }
    const writeFile = fs.writeFileSync;
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (path.dirname(String(file)) === f.paths.lock) throw Object.assign(new Error('owner write denied'), { code: 'EACCES' });
      writeFile(file, data, options);
    });
    expect(() => acquireUpdateLock(f.root, recover)).toThrow('owner write denied');
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    expect(fs.existsSync(`${f.paths.lock}.recovery`)).toBe(false);
    spy.mockRestore();
    acquireUpdateLock(f.root, true)!();
  });

  it.each([{}, { pid: 0 }, { pid: -1 }, { pid: 1.5 }, { pid: '99999999' }])('retains secondary metadata with an invalid PID %j', (owner) => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const filename = path.join(`${f.paths.lock}.recovery`, 'owner-aaaaaaaa.json');
    atomicJson(filename, owner);
    expect(acquireUpdateLock(f.root, true)).toBeNull();
    expect(readJson(filename)).toEqual(owner);
  });

  it.each([['unexpected'], ['owner-aaaaaaaa.json', 'owner-bbbbbbbb.json']])('retains unrecognized or multiple recovery entries %j', (...entries) => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    for (const entry of entries) write(path.join(recovery, entry), '{}');
    const old = new Date(Date.now() - UPDATE_TIMEOUT_MS - 1000);
    fs.utimesSync(recovery, old, old);
    expect(acquireUpdateLock(f.root, true)).toBeNull();
    expect(fs.readdirSync(recovery)).toEqual(entries);
  });

  it('retains malformed recovery metadata without touching the primary', () => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const owner = path.join(`${f.paths.lock}.recovery`, 'owner-aaaaaaaa.json');
    write(owner, '{broken-json');
    expect(() => acquireUpdateLock(f.root, true)).toThrow(SyntaxError);
    expect(fs.readFileSync(owner, 'utf8')).toBe('{broken-json');
    expect(readJson(path.join(f.paths.lock, 'owner.json'))).toEqual({ pid: 99999999 });
  });

  it('returns busy when an observed recovery owner disappears before it is read', () => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    const owner = path.join(recovery, 'owner-aaaaaaaa.json');
    atomicJson(owner, { pid: 99999999 });
    const readdir = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((directory: fs.PathLike, options?: unknown) => {
      const result = readdir(directory, options as undefined);
      if (String(directory) === recovery) fs.unlinkSync(owner);
      return result;
    }) as typeof fs.readdirSync);
    expect(acquireUpdateLock(f.root, true)).toBeNull();
    expect(fs.existsSync(f.paths.lock)).toBe(true);
  });

  it.each(['readdir', 'stat', 'candidate-write'])('surfaces recovery %s permission failures without changing the primary', (operation) => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    const error = Object.assign(new Error(`${operation} denied`), { code: 'EACCES' });
    if (operation === 'readdir') {
      const readdir = fs.readdirSync;
      vi.spyOn(fs, 'readdirSync').mockImplementation(((directory: fs.PathLike, options?: unknown) => {
        if (String(directory) === recovery) throw error;
        return readdir(directory, options as undefined);
      }) as typeof fs.readdirSync);
    } else if (operation === 'stat') {
      fs.mkdirSync(recovery);
      const stat = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options?: unknown) => {
        if (String(file) === recovery) throw error;
        return stat(file, options as undefined);
      }) as typeof fs.statSync);
    } else {
      const writeFile = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (String(file).startsWith(`${recovery}-`)) throw error;
        writeFile(file, data, options);
      });
    }
    expect(() => acquireUpdateLock(f.root, true)).toThrow(`${operation} denied`);
    expect(readJson(path.join(f.paths.lock, 'owner.json'))).toEqual({ pid: 99999999 });
    expect(fs.readdirSync(path.dirname(recovery)).filter((name) => name.startsWith(`${path.basename(recovery)}-`))).toEqual([]);
  });

  it.each(['before-stat', 'before-rmdir'])('continues safely if a legacy recovery directory disappears %s', (point) => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    fs.mkdirSync(recovery);
    const old = new Date(Date.now() - UPDATE_TIMEOUT_MS - 1000);
    fs.utimesSync(recovery, old, old);
    if (point === 'before-stat') {
      const stat = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options?: unknown) => {
        if (String(file) === recovery) fs.rmdirSync(recovery);
        return stat(file, options as undefined);
      }) as typeof fs.statSync);
    } else {
      const rmdir = fs.rmdirSync;
      let first = true;
      vi.spyOn(fs, 'rmdirSync').mockImplementation((directory, options) => {
        if (String(directory) === recovery && first) { first = false; rmdir(directory); }
        return rmdir(directory, options);
      });
    }
    acquireUpdateLock(f.root, true)!();
    expect(fs.existsSync(recovery)).toBe(false);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });

  it.each(['EEXIST', 'ENOTEMPTY'])('retains a live owner appearing in a legacy secondary before rmdir (%s)', (code) => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const recovery = `${f.paths.lock}.recovery`;
    fs.mkdirSync(recovery);
    const old = new Date(Date.now() - UPDATE_TIMEOUT_MS - 1000);
    fs.utimesSync(recovery, old, old);
    const rmdir = fs.rmdirSync;
    const live = path.join(recovery, 'owner-bbbbbbbb.json');
    vi.spyOn(fs, 'rmdirSync').mockImplementation((directory, options) => {
      if (String(directory) === recovery) {
        atomicJson(live, { pid: process.pid });
        throw Object.assign(new Error('secondary became occupied'), { code });
      }
      return rmdir(directory, options);
    });
    expect(acquireUpdateLock(f.root, true)).toBeNull();
    expect(readJson(live)).toEqual({ pid: process.pid });
    expect(readJson(path.join(f.paths.lock, 'owner.json'))).toEqual({ pid: 99999999 });
  });

  it('surfaces primary abandonment errors and releases its secondary ownership', () => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(source) === f.paths.lock) throw Object.assign(new Error('abandonment denied'), { code: 'EACCES' });
      rename(source, target);
    });
    expect(() => acquireUpdateLock(f.root, true)).toThrow('abandonment denied');
    expect(fs.existsSync(`${f.paths.lock}.recovery`)).toBe(false);
    expect(readJson(path.join(f.paths.lock, 'owner.json'))).toEqual({ pid: 99999999 });
  });

  it('reacquires the primary when it disappears after publishing recovery ownership', () => {
    const f = fixture();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      rename(source, target);
      if (String(target) === `${f.paths.lock}.recovery`) fs.rmSync(f.paths.lock, { recursive: true });
    });
    const release = acquireUpdateLock(f.root, true);
    expect(release).toBeTypeOf('function');
    expect(readJson(path.join(f.paths.lock, 'owner.json'))).toMatchObject({ pid: process.pid });
    release!();
    expect(fs.existsSync(`${f.paths.lock}.recovery`)).toBe(false);
  });

  it('keeps owners that cannot be probed due to permissions', () => {
    const f = fixture();
    acquireUpdateLock(f.root);
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    expect(acquireUpdateLock(f.root, true)).toBeNull();
  });

  it('surfaces permission errors and safely loses a takeover race to a competing lock owner', () => {
    const f = fixture();
    const mkdir = fs.mkdirSync;
    const deny = Object.assign(new Error('lock permission denied'), { code: 'EACCES' });
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation(((directory: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
      if (String(directory) === f.paths.lock) throw deny;
      return mkdir(directory, opts);
    }) as typeof fs.mkdirSync);
    expect(() => acquireUpdateLock(f.root)).toThrow('lock permission denied');
    spy.mockRestore();
    fs.mkdirSync(f.paths.lock);
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    const renameRecovery = fs.renameSync;
    const recoverySpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(target) === `${f.paths.lock}.recovery`) throw deny;
      return renameRecovery(source, target);
    });
    expect(() => acquireUpdateLock(f.root, true)).toThrow('lock permission denied');
    recoverySpy.mockRestore();
    const rename = fs.renameSync;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      rename(source, target);
      if (String(source) === f.paths.lock) fs.mkdirSync(f.paths.lock);
    });
    expect(acquireUpdateLock(f.root, true)).toBeNull();
    expect(fs.existsSync(`${f.paths.lock}.recovery`)).toBe(false);
    renameSpy.mockRestore();
    atomicJson(path.join(f.paths.lock, 'owner.json'), { pid: 99999999 });
    let lockAttempts = 0;
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((directory: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
      if (String(directory) === f.paths.lock && ++lockAttempts === 2) throw deny;
      return mkdir(directory, opts);
    }) as typeof fs.mkdirSync);
    expect(() => acquireUpdateLock(f.root, true)).toThrow('lock permission denied');
    expect(fs.existsSync(`${f.paths.lock}.recovery`)).toBe(false);
  });

  it('avoids recursion, explicit updater/Skill commands, disabled and read-only invocations', () => {
    expect(shouldScheduleUpdate(['status'], {})).toBe(true);
    expect(shouldScheduleUpdate(['--version'], {})).toBe(true);
    expect(shouldScheduleUpdate(['status', 'update'], {})).toBe(true);
    expect(shouldScheduleUpdate(['start', 'skill'], {})).toBe(true);
    expect(shouldScheduleUpdate(['--root', '/update', '--log-dir', '/skill', '--json', 'update', 'status'], {})).toBe(false);
    for (const env of [{ CHORA_UPDATE_CHILD: '1' }, { CHORA_AUTO_UPDATE: '0' }, { CHORA_READ_ONLY: '1' }]) expect(shouldScheduleUpdate(['status'], env)).toBe(false);
    for (const flag of ['--no-auto-update', '--dry-run', 'update', 'skill']) expect(shouldScheduleUpdate([flag], {})).toBe(false);
    // Fixed remote discovery argv over non-interactive SSH must never schedule
    // on the remote host: the locate argv carries the flag, the locate command
    // itself is read-only even without it, and the version probe relies on the
    // remote-shell env switch so old CLIs (no flag) stay compatible.
    const remoteTarget = { ssh_host: 'dev-main', task_root: '/srv/agent', executable: 'chora', connect_timeout_seconds: 10 };
    expect(shouldScheduleUpdate(remoteLocateArgv(remoteTarget, 'demo'), {})).toBe(false);
    expect(shouldScheduleUpdate(['--root', '/srv/agent', '--json', 'locate', '--', 'demo'], {})).toBe(false);
    expect(shouldScheduleUpdate(['--version'], remoteReadOnlyEnv())).toBe(false);
    expect(shouldScheduleUpdate(['--version'], { ...remoteReadOnlyEnv(), CHORA_AUTO_UPDATE: '1' })).toBe(true);
  });

  it('never schedules for an invocation the CLI refuses on an unsupported Node.js', () => {
    expect(shouldScheduleUpdate(['status'], {}, '22.23.1')).toBe(true);
    for (const node of ['20.20.2', '18.20.8', '16.20.2']) {
      expect(shouldScheduleUpdate(['status'], {}, node)).toBe(false);
      expect(shouldScheduleUpdate(['--version'], {}, node)).toBe(false);
    }
    const f = fixture();
    try {
      vi.spyOn(os, 'homedir').mockReturnValue(f.home);
      const spawn = vi.spyOn(shell, 'spawnDetached').mockReturnValue();
      withNodeVersion('20.20.2', () => scheduleUpdate(['status'], f.root));
      expect(spawn).not.toHaveBeenCalled();
      scheduleUpdate(['status'], f.root);
      expect(spawn).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(f.temporary, { recursive: true, force: true });
    }
  });

  it('spawns independently on each normal invocation and suppresses foreground scheduling errors', () => {
    const f = fixture();
    vi.spyOn(os, 'homedir').mockReturnValue(f.home);
    const spawn = vi.spyOn(shell, 'spawnDetached').mockReturnValue();
    scheduleUpdate(['status'], f.root);
    scheduleUpdate(['status'], f.root);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenCalledWith(process.execPath, [path.join(f.root, 'dist/worker.js'), 'update'], { cwd: f.home, env: { CHORA_UPDATE_ROOT: f.root, CHORA_UPDATE_CHILD: '1' } });
    configureUpdates(false, options(f));
    scheduleUpdate(['status'], f.root);
    scheduleUpdate(['--dry-run'], f.root);
    scheduleUpdate(['status']);
    expect(spawn).toHaveBeenCalledTimes(2);
    configureUpdates(true, options(f));
    spawn.mockImplementationOnce(() => { throw new Error('spawn denied'); });
    expect(() => scheduleUpdate(['status'], f.root)).not.toThrow();
    vi.stubEnv('CHORA_UPDATE_ROOT', f.root);
    scheduleUpdate(['status']);
    expect(spawn).toHaveBeenCalledTimes(4);
  });
});
