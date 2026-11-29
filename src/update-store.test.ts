import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  atomicJson, beginSkillReplacement, bundledRuntimeDigest, digestTree, runtimeDigest, discoverInstallation, initializeUpdateInstallation,
  linkAtomic, packageRoot, preflightManagedSkill, readJson, registerManagedSkill, selectedRoot, topLevelCommand,
  updatePackage, updateSkills, updatePaths, verifyManagedSkills,
  type Installation
} from './update-store.js';

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const temporaries: string[] = [];

function fixture(cliOnly = true) {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-update-store-')));
  temporaries.push(temporary);
  const prefix = path.join(temporary, 'prefix');
  const root = path.join(prefix, 'lib/node_modules/@reunion-labs/chora');
  const home = path.join(temporary, 'home');
  fs.mkdirSync(home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
  write(path.join(root, 'package.json'), JSON.stringify({ name: updatePackage(), version: '2.3.0' }));
  write(path.join(root, 'dist/launcher.js'), '// launcher\n');
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  fs.symlinkSync(path.join(root, 'dist/launcher.js'), path.join(prefix, 'bin/chora'));
  for (const name of updateSkills()) {
    write(path.join(root, 'skills', name, 'SKILL.md'), `# ${name}\nversion: 2.3.0\n`);
    write(path.join(root, 'skills', name, 'references/detail.md'), 'old detail\n');
  }
  initializeUpdateInstallation(root, cliOnly, home);
  return { temporary, prefix, root, home, paths: updatePaths(root) };
}

function installCopies(root: string, home: string, name = 'chora') {
  const universal = path.join(home, '.agents/skills', name);
  const claude = path.join(home, '.claude/skills', name);
  fs.mkdirSync(path.dirname(universal), { recursive: true });
  fs.mkdirSync(path.dirname(claude), { recursive: true });
  fs.cpSync(path.join(root, 'skills', name), universal, { recursive: true });
  fs.cpSync(path.join(root, 'skills', name), claude, { recursive: true });
  return { universal, claude };
}

function managedFixture(pointer: 'the bootstrap root' | 'a generation' = 'the bootstrap root') {
  const f = fixture();
  const claudeHome = path.join(f.home, '.claude');
  const active = pointer === 'a generation' ? path.join(f.paths.generations, 'g1/node_modules/@reunion-labs/chora') : f.root;
  if (active !== f.root) {
    write(path.join(active, 'skills/chora/SKILL.md'), '# chora\nversion: 2.3.1\n');
    linkAtomic(active, f.paths.current);
  }
  const targets = installCopies(active, f.home);
  registerManagedSkill('chora', f.root, f.home, claudeHome);
  const preflight = () => preflightManagedSkill('chora', path.join(f.root, 'skills/chora'), ['codex', 'claude-code'], f.root, f.home, claudeHome);
  return { ...f, claudeHome, active, targets, preflight };
}

// npm's retirePath: the old package waits here while the new package's postinstall runs.
function retire(f: ReturnType<typeof managedFixture>) {
  const hash = createHash('sha1').update(f.root).digest('base64').replace(/[^a-zA-Z0-9]+/g, '').slice(0, 8);
  const retired = path.join(path.dirname(f.root), `.chora-${hash}`);
  fs.renameSync(f.root, retired);
  write(path.join(f.root, 'package.json'), JSON.stringify({ name: updatePackage(), version: '2.4.0' }));
  write(path.join(f.root, 'skills/chora/SKILL.md'), '# chora\nversion: 2.4.0\n');
  return { retired, paths: updatePaths(retired), content: path.join(retired, path.relative(f.root, f.active), 'skills/chora') };
}

function backups(target: string): string[] {
  const parent = path.dirname(target);
  return fs.readdirSync(parent).filter((name) => name.startsWith(`${path.basename(target)}.chora-backup-`)).map((name) => path.join(parent, name)).sort();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const temporary of temporaries.splice(0)) fs.rmSync(temporary, { recursive: true, force: true });
});

describe('update installation storage and ownership', () => {
  it('persists private JSON atomically and distinguishes absent, malformed, and unreadable files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-update-json-'));
    const file = path.join(dir, 'nested/state.json');
    expect(readJson(file)).toBeNull();
    atomicJson(file, { value: 1 });
    expect(readJson(file)).toEqual({ value: 1 });
    atomicJson(file, { value: 2 });
    expect(readJson(file)).toEqual({ value: 2 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['state.json']);
    fs.writeFileSync(file, '{bad');
    expect(() => readJson(file)).toThrow();
    expect(() => readJson(dir)).toThrow();
  });

  it('digests the runtime by the dist-only rule (what earlier releases compare) or by dist plus bundled packages', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runtime-digest-'));
    write(path.join(root, 'dist/index.js'), 'thin');
    write(path.join(root, 'package.json'), JSON.stringify({ bundleDependencies: ['zeta', 'alpha', 7] }));
    write(path.join(root, 'node_modules/alpha/dist/a.js'), 'a');
    write(path.join(root, 'node_modules/zeta/dist/z.js'), 'z');
    expect(runtimeDigest(root)).toBe(digestTree(path.join(root, 'dist')));
    const digest = bundledRuntimeDigest(root);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toBe(runtimeDigest(root));
    write(path.join(root, 'node_modules/zeta/node_modules/dep/index.js'), 'nested is ignored');
    expect(bundledRuntimeDigest(root)).toBe(digest);
    write(path.join(root, 'node_modules/zeta/dist/z.js'), 'changed');
    expect(bundledRuntimeDigest(root)).not.toBe(digest);
    write(path.join(root, 'node_modules/zeta/dist/z.js'), 'z');
    expect(bundledRuntimeDigest(root)).toBe(digest);
    fs.rmSync(path.join(root, 'node_modules/alpha'), { recursive: true });
    expect(() => bundledRuntimeDigest(root)).toThrow();
    write(path.join(root, 'package.json'), JSON.stringify({ bundleDependencies: 'not-a-list' }));
    expect(bundledRuntimeDigest(root)).toMatch(/^[a-f0-9]{64}$/);
    fs.rmSync(path.join(root, 'package.json'));
    expect(bundledRuntimeDigest(root)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('hashes all sorted files and directories and rejects symlink or special content', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-update-digest-'));
    write(path.join(dir, 'b'), 'b');
    write(path.join(dir, 'nested/a'), 'a');
    const digest = digestTree(dir);
    const copy = `${dir}-copy`;
    fs.cpSync(dir, copy, { recursive: true });
    expect(digestTree(copy)).toBe(digest);
    write(path.join(copy, 'nested/a'), 'changed');
    expect(digestTree(copy)).not.toBe(digest);
    fs.symlinkSync(path.join(dir, 'b'), path.join(copy, 'linked'));
    expect(() => digestTree(copy)).toThrow('symlink');
    fs.rmSync(path.join(copy, 'linked'));
    const stat = fs.lstatSync(path.join(copy, 'b'));
    vi.spyOn(fs, 'lstatSync').mockReturnValue({ ...stat, isSymbolicLink: () => false, isDirectory: () => false, isFile: () => false } as fs.Stats);
    expect(() => digestTree(copy)).toThrow('Unsupported Skill content');
  });

  it('selects only its bootstrap or a generation inside its own store', () => {
    const f = fixture();
    expect(selectedRoot(f.root)).toBe(f.root);
    fs.rmSync(f.paths.current);
    expect(selectedRoot(f.root)).toBe(f.root);
    const generation = path.join(f.paths.generations, 'v2/lib/node_modules/@reunion-labs/chora');
    fs.mkdirSync(generation, { recursive: true });
    linkAtomic(generation, f.paths.current);
    expect(selectedRoot(f.root)).toBe(generation);
    linkAtomic(f.home, f.paths.current);
    expect(() => selectedRoot(f.root)).toThrow('outside this installation');
  });

  it('identifies the exact npm global prefix and records the CLI-only policy', () => {
    const f = fixture();
    expect(discoverInstallation(f.root, f.home)).toMatchObject({
      supported: true, reason: 'npm-global', hint: '',
      installation: { schemaVersion: 1, root: f.root, prefix: f.prefix, home: f.home, bootstrapVersion: '2.3.0', cliOnly: true, skills: [] }
    });
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt.node).toBe(fs.realpathSync(process.execPath));
    expect(() => verifyManagedSkills(receipt, f.root)).not.toThrow();
    expect(discoverInstallation(packageRoot()).reason).toBe('not-npm-global');
    expect(discoverInstallation().supported).toBe(false);
    vi.stubEnv('CHORA_UPDATE_ROOT', f.root);
    vi.spyOn(os, 'homedir').mockReturnValue(f.home);
    expect(discoverInstallation().supported).toBe(true);
  });

  it('rejects missing receipt, changed owner, schema, prefix, root, skills and entry path', () => {
    const f = fixture();
    const receipt = readJson<Installation>(f.paths.receipt)!;
    fs.rmSync(f.paths.receipt);
    expect(discoverInstallation(f.root, f.home).reason).toBe('missing-installation-receipt');
    for (const override of [{ schemaVersion: 2 }, { root: f.home }, { prefix: f.home }, { home: f.root }, { skills: null }]) {
      atomicJson(f.paths.receipt, { ...receipt, ...override });
      expect(discoverInstallation(f.root, f.home).reason).toBe('installation-identity-mismatch');
    }
    atomicJson(f.paths.receipt, receipt);
    fs.rmSync(path.join(f.prefix, 'bin/chora'));
    expect(discoverInstallation(f.root, f.home).reason).toBe('entry-path-mismatch');
    fs.symlinkSync(path.join(f.root, 'package.json'), path.join(f.prefix, 'bin/chora'));
    expect(discoverInstallation(f.root, f.home).reason).toBe('entry-path-mismatch');
  });

  it('does not manage source, linked, temporary npx, project, or unsupported-platform installs', () => {
    const f = fixture();
    const source = path.join(f.temporary, 'source');
    fs.mkdirSync(source);
    initializeUpdateInstallation(source);
    expect(fs.existsSync(updatePaths(source).store)).toBe(false);
    initializeUpdateInstallation();
    const linkedRoot = path.join(f.temporary, 'linked/lib/node_modules/@reunion-labs/chora');
    fs.mkdirSync(path.dirname(linkedRoot), { recursive: true });
    fs.symlinkSync(f.root, linkedRoot);
    initializeUpdateInstallation(linkedRoot);
    expect(discoverInstallation(linkedRoot, f.home).reason).toBe('not-npm-global');
    for (const root of [source, path.join(f.temporary, '_npx/hash/node_modules/@reunion-labs/chora'), path.join(f.temporary, 'project/node_modules/@reunion-labs/chora')]) {
      expect(discoverInstallation(root, f.home)).toMatchObject({ supported: false, reason: 'not-npm-global', hint: expect.stringContaining('installer') });
    }
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      initializeUpdateInstallation(f.root);
      expect(discoverInstallation(f.root, f.home).reason).toBe('unsupported-platform');
    } finally { Object.defineProperty(process, 'platform', platform); }
  });

  it('rejects unexpected or absent package identity before creating a receipt', () => {
    const f = fixture();
    write(path.join(f.root, 'package.json'), JSON.stringify({ name: 'other', version: '2.3.0' }));
    expect(() => initializeUpdateInstallation(f.root)).toThrow('package identity');
    fs.rmSync(path.join(f.root, 'package.json'));
    expect(() => initializeUpdateInstallation(f.root)).toThrow('package identity');
  });

  it('rejects changed bootstrap package or Node identity and captures the npm lifecycle provenance', () => {
    vi.stubEnv('npm_package_resolved', 'https://registry.example.test/package.tgz');
    vi.stubEnv('npm_package_integrity', 'sha512-npm-lifecycle');
    const f = fixture();
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt.source).toEqual({ resolved: 'https://registry.example.test/package.tgz', integrity: 'sha512-npm-lifecycle' });
    for (const pkg of [{ name: 'other', version: '2.3.0' }, { name: updatePackage(), version: '2.3.1' }]) {
      atomicJson(path.join(f.root, 'package.json'), pkg);
      expect(discoverInstallation(f.root, f.home).reason).toBe('package-or-node-identity-mismatch');
    }
    fs.rmSync(path.join(f.root, 'package.json'));
    expect(discoverInstallation(f.root, f.home).reason).toBe('package-or-node-identity-mismatch');
    atomicJson(path.join(f.root, 'package.json'), { name: updatePackage(), version: '2.3.0' });
    atomicJson(f.paths.receipt, { ...receipt, node: '/different/node' });
    expect(discoverInstallation(f.root, f.home).reason).toBe('package-or-node-identity-mismatch');
  });
});

describe('managed bundled Skill enrollment and conflict protection', () => {
  it('parses the actual command while skipping global option values and unrelated task names', () => {
    expect(topLevelCommand([])).toEqual({ command: undefined, subcommand: undefined });
    expect(topLevelCommand(['--root', '/update', '--log-dir', '/skill', '--json', 'update', 'status', 'ignored'])).toEqual({ command: 'update', subcommand: 'status' });
    expect(topLevelCommand(['--root=/tmp', 'status', 'update'])).toEqual({ command: 'status', subcommand: 'update' });
  });

  it('preflights selected destinations before installer execution, preserving custom content and source links', () => {
    const f = fixture();
    const source = path.join(f.root, 'skills/chora');
    expect(() => preflightManagedSkill('chora', '/missing-source', ['codex'])).not.toThrow();
    expect(() => preflightManagedSkill('chora', '/missing-source', ['unknown'], f.root, f.home)).toThrow('ENOENT');
    expect(() => preflightManagedSkill('chora', source, ['codex'], f.root, f.home)).not.toThrow();
    const targets = installCopies(f.root, f.home);
    expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home)).not.toThrow();
    fs.rmSync(targets.claude, { recursive: true });
    fs.symlinkSync(targets.universal, targets.claude);
    expect(() => preflightManagedSkill('chora', source, ['claude-code'], f.root, f.home)).not.toThrow();
    write(path.join(targets.universal, 'custom.md'), 'local customization');
    expect(() => preflightManagedSkill('chora', source, ['codex'], f.root, f.home)).toThrow('Modified or unowned');
    for (const agents of [['unknown'], ['codex', 'opencode'], ['claude-code', 'opencode']]) {
      expect(() => preflightManagedSkill('chora', source, agents, f.root, f.home)).toThrow('Modified or unowned');
    }
    fs.rmSync(path.join(targets.universal, 'custom.md'));
    const external = path.join(f.temporary, 'source-checkout');
    fs.cpSync(targets.universal, external, { recursive: true });
    fs.rmSync(targets.universal, { recursive: true });
    fs.symlinkSync(external, targets.universal);
    expect(() => preflightManagedSkill('chora', source, ['codex'], f.root, f.home)).toThrow('Unmanaged Skill link');
    expect(fs.readlinkSync(targets.universal)).toBe(external);
    expect(fs.readFileSync(path.join(external, 'SKILL.md'), 'utf8')).toContain('version: 2.3.0');
  });

  it('preflights already managed links and unregistered npm targets without masking access failures', () => {
    const f = fixture();
    const source = path.join(f.root, 'skills/chora');
    installCopies(f.root, f.home);
    registerManagedSkill('chora', f.root, f.home);
    vi.stubEnv('CHORA_UPDATE_ROOT', f.root);
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(f.home, '.claude'));
    vi.spyOn(os, 'homedir').mockReturnValue(f.home);
    expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'])).not.toThrow();
    fs.rmSync(f.paths.receipt);
    expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home, path.join(f.home, '.claude'))).not.toThrow();
    const target = path.join(f.home, '.agents/skills/chora');
    fs.rmSync(target);
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, opts?: fs.StatOptions) => {
      if (String(file) === target) throw Object.assign(new Error('preflight access denied'), { code: 'EACCES' });
      return lstat(file, opts as undefined);
    }) as typeof fs.lstatSync);
    expect(() => preflightManagedSkill('chora', source, ['codex'], f.root, f.home)).toThrow('preflight access denied');
  });

  it('accepts its own links left dangling after npm replaced the package directory and receipt', () => {
    const f = fixture();
    const claudeHome = path.join(f.home, '.claude'), source = path.join(f.root, 'skills/chora');
    const targets = installCopies(f.root, f.home);
    registerManagedSkill('chora', f.root, f.home, claudeHome);
    fs.rmSync(f.paths.store, { recursive: true, force: true });
    expect(fs.existsSync(targets.universal)).toBe(false);
    expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home, claudeHome)).not.toThrow();
    fs.rmSync(targets.claude);
    fs.symlinkSync(path.relative(path.dirname(targets.claude), targets.universal), targets.claude);
    expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home, claudeHome)).not.toThrow();
    expect(fs.readlinkSync(targets.universal)).toBe(path.join(f.paths.current, 'skills/chora'));
    expect(fs.existsSync(f.paths.store)).toBe(false);
  });

  it.each(['the bootstrap root', 'a generation'] as const)('refuses its own dangling links when npm\'s retired copy holds Skill content edited through them under %s, also through the standard Claude alias', (pointer) => {
    const f = managedFixture(pointer);
    fs.appendFileSync(path.join(f.targets.universal, 'SKILL.md'), 'my local note\n');
    write(path.join(f.targets.universal, 'my-notes.md'), 'notes kept beside the Skill\n');
    const { content } = retire(f), edited = digestTree(content);
    // Node lists directory entries in byte order, so these siblings come before npm's retired copy.
    fs.mkdirSync(path.join(path.dirname(f.root), '.agent-skills-Q1w2E3r4'));
    fs.mkdirSync(path.join(path.dirname(f.root), '.chora-.empty'));
    write(path.join(path.dirname(f.root), '.chora-.lock'), 'not an installation\n');
    expect(fs.existsSync(f.targets.universal)).toBe(false);
    expect(f.preflight).toThrow(`Modified or unowned Skill content: ${f.targets.universal}.`);
    expect(f.preflight).toThrow('moving the link does not keep them');
    expect(f.preflight).toThrow('chora update recover --json');
    fs.rmSync(f.targets.universal);
    expect(f.preflight).toThrow(`Modified or unowned Skill content: ${f.targets.claude}.`);
    fs.rmSync(f.targets.claude);
    fs.symlinkSync(path.relative(path.dirname(f.targets.claude), f.targets.universal), f.targets.claude);
    expect(f.preflight).toThrow(`Modified or unowned Skill content: ${f.targets.claude}.`);
    expect(digestTree(content)).toBe(edited);
    expect(fs.readFileSync(path.join(content, 'my-notes.md'), 'utf8')).toBe('notes kept beside the Skill\n');
  });

  it.each(['the bootstrap root', 'a generation'] as const)('accepts its own dangling links when npm\'s retired copy still matches its receipt under %s, also through the standard Claude alias', (pointer) => {
    const f = managedFixture(pointer);
    const { paths, content } = retire(f);
    expect(readJson<Installation>(paths.receipt)!.skills.map((skill) => skill.digest)).toEqual([digestTree(content), digestTree(content)]);
    expect(digestTree(content)).not.toBe(digestTree(path.join(f.root, 'skills/chora')));
    expect(f.preflight).not.toThrow();
    fs.rmSync(f.targets.universal);
    fs.rmSync(f.targets.claude);
    fs.symlinkSync(path.relative(path.dirname(f.targets.claude), f.targets.universal), f.targets.claude);
    expect(f.preflight).not.toThrow();
  });

  it.each([
    'a receipt for another root', 'no receipt entry for the target', 'malformed skills', 'no receipt', 'no current pointer',
    'a directory as current pointer', 'a pointer to another package', 'a pointer beside the generations directory',
    'no Skill content', 'an unrelated name', 'only a regular file under the retired name'
  ] as const)('ignores npm\'s retired copy with %s and accepts its own dangling links', (kind) => {
    const f = managedFixture();
    write(path.join(f.targets.universal, 'my-notes.md'), 'edited through the managed link\n');
    const { retired, paths, content } = retire(f);
    const receipt = readJson<Installation>(paths.receipt)!;
    const repointWithEditedCopy = (pointer: string) => {
      fs.rmSync(paths.current);
      fs.symlinkSync(pointer, paths.current);
      fs.cpSync(content, path.join(retired, path.relative(f.root, pointer), 'skills/chora'), { recursive: true });
    };
    if (kind === 'a receipt for another root') atomicJson(paths.receipt, { ...receipt, root: path.join(f.temporary, 'other/lib/node_modules/@reunion-labs/chora') });
    if (kind === 'no receipt entry for the target') atomicJson(paths.receipt, { ...receipt, skills: receipt.skills.flatMap((skill) => [{ ...skill, target: `${skill.target}-old` }, { ...skill, name: 'other-skill' }]) });
    if (kind === 'malformed skills') atomicJson(paths.receipt, { ...receipt, skills: Object.fromEntries(receipt.skills.map((skill) => [skill.target, skill])) });
    if (kind === 'no receipt') fs.rmSync(paths.receipt);
    if (kind === 'no current pointer') fs.rmSync(paths.current);
    if (kind === 'a directory as current pointer') {
      fs.rmSync(paths.current);
      fs.cpSync(content, path.join(paths.current, 'skills/chora'), { recursive: true });
    }
    if (kind === 'a pointer to another package') repointWithEditedCopy(path.join(path.dirname(f.root), 'chora-fork'));
    if (kind === 'a pointer beside the generations directory') repointWithEditedCopy(path.join(f.paths.store, 'generations-old/g1'));
    if (kind === 'no Skill content') fs.rmSync(content, { recursive: true });
    if (kind === 'an unrelated name') fs.renameSync(retired, path.join(path.dirname(retired), path.basename(retired).replace('.chora-', '.unrelated-')));
    if (kind === 'only a regular file under the retired name') {
      fs.rmSync(retired, { recursive: true });
      write(retired, 'not an installation\n');
    }
    expect(fs.existsSync(f.targets.universal)).toBe(false);
    expect(f.preflight).not.toThrow();
  });

  it('accepts its own links resolving to the bundled payload after a CLI-only reinstall recorded no Skills', () => {
    const f = fixture();
    const claudeHome = path.join(f.home, '.claude'), source = path.join(f.root, 'skills/chora');
    const targets = installCopies(f.root, f.home);
    registerManagedSkill('chora', f.root, f.home, claudeHome);
    fs.rmSync(f.paths.store, { recursive: true, force: true });
    initializeUpdateInstallation(f.root, true, f.home);
    const receipt = fs.readFileSync(f.paths.receipt, 'utf8');
    expect(JSON.parse(receipt)).toMatchObject({ cliOnly: true, skills: [] });
    for (const target of [targets.universal, targets.claude]) expect(fs.realpathSync(target)).toBe(source);
    expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home, claudeHome)).not.toThrow();
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(receipt);
  });

  it.each(['no receipt', 'a CLI-only receipt'] as const)('refuses its own link resolving to modified content with %s and keeps the edit', (state) => {
    const f = fixture();
    const claudeHome = path.join(f.home, '.claude'), source = path.join(f.root, 'skills/chora');
    const targets = installCopies(f.root, f.home);
    registerManagedSkill('chora', f.root, f.home, claudeHome);
    fs.rmSync(f.paths.store, { recursive: true, force: true });
    if (state === 'a CLI-only receipt') initializeUpdateInstallation(f.root, true, f.home);
    const generation = path.join(f.paths.generations, 'edited/lib/node_modules/@reunion-labs/chora');
    fs.mkdirSync(path.join(generation, 'skills'), { recursive: true });
    fs.cpSync(source, path.join(generation, 'skills/chora'), { recursive: true });
    linkAtomic(generation, f.paths.current);
    write(path.join(targets.universal, 'SKILL.md'), 'user edit through the managed link\n');
    const preflight = () => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home, claudeHome);
    expect(preflight).toThrow(`Modified or unowned Skill content: ${targets.universal}.`);
    expect(preflight).not.toThrow('moving the link');
    expect(fs.readlinkSync(targets.universal)).toBe(path.join(f.paths.current, 'skills/chora'));
    expect(fs.readFileSync(path.join(targets.universal, 'SKILL.md'), 'utf8')).toBe('user edit through the managed link\n');
  });

  it.each(['no receipt', 'a receipt listing both targets'] as const)('refuses links into another installation root with %s, whether they dangle or hold identical content', (state) => {
    const f = fixture(), other = fixture();
    const claudeHome = path.join(f.home, '.claude'), source = path.join(f.root, 'skills/chora');
    const targets = installCopies(f.root, f.home);
    registerManagedSkill('chora', f.root, f.home, claudeHome);
    if (state === 'no receipt') fs.rmSync(f.paths.store, { recursive: true, force: true });
    const own = fs.readlinkSync(targets.universal), foreign = path.join(other.paths.current, 'skills/chora');
    expect(digestTree(foreign)).toBe(digestTree(source));
    for (const dangling of [false, true]) {
      if (dangling) fs.rmSync(other.paths.store, { recursive: true, force: true });
      for (const target of [targets.universal, targets.claude]) {
        fs.rmSync(target);
        fs.symlinkSync(foreign, target);
        expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home, claudeHome)).toThrow(`Unmanaged Skill link: ${target}.`);
        expect(fs.readlinkSync(target)).toBe(foreign);
        fs.rmSync(target);
        fs.symlinkSync(own, target);
      }
    }
  });

  it.each(['a removed source checkout', 'the bundled payload outside the update pointer'] as const)('refuses a link to %s at either target next to its own dangling links', (kind) => {
    const f = fixture();
    const claudeHome = path.join(f.home, '.claude'), source = path.join(f.root, 'skills/chora');
    const targets = installCopies(f.root, f.home);
    registerManagedSkill('chora', f.root, f.home, claudeHome);
    fs.rmSync(f.paths.store, { recursive: true, force: true });
    const own = fs.readlinkSync(targets.universal);
    const external = kind === 'a removed source checkout' ? path.join(f.temporary, 'removed-checkout/skills/chora') : source;
    expect(fs.existsSync(external)).toBe(kind !== 'a removed source checkout');
    for (const target of [targets.universal, targets.claude]) {
      fs.rmSync(target);
      fs.symlinkSync(external, target);
      expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home, claudeHome)).toThrow(`Unmanaged Skill link: ${target}.`);
      expect(fs.readlinkSync(target)).toBe(external);
      fs.rmSync(target);
      fs.symlinkSync(own, target);
    }
  });

  it.each(['a generation path of this root', 'current/skills/other-skill', 'a case variant of its own link', 'current/skills/chora-copy'] as const)('refuses a link to %s at either target although it resembles its own link', (kind) => {
    const f = fixture();
    const claudeHome = path.join(f.home, '.claude'), source = path.join(f.root, 'skills/chora');
    const targets = installCopies(f.root, f.home);
    registerManagedSkill('chora', f.root, f.home, claudeHome);
    const own = fs.readlinkSync(targets.universal);
    const external = {
      'a generation path of this root': path.join(f.paths.generations, 'g1/node_modules/@reunion-labs/chora/skills/chora'),
      'current/skills/other-skill': path.join(f.paths.current, 'skills/other-skill'),
      'a case variant of its own link': path.join(f.paths.current, 'skills/Chora'),
      'current/skills/chora-copy': path.join(f.paths.current, 'skills/chora-copy')
    }[kind];
    if (kind !== 'a case variant of its own link') fs.cpSync(source, external, { recursive: true });
    for (const target of [targets.universal, targets.claude]) {
      fs.rmSync(target);
      fs.symlinkSync(external, target);
      expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home, claudeHome)).toThrow(`Unmanaged Skill link: ${target}.`);
      expect(fs.readlinkSync(target)).toBe(external);
      fs.rmSync(target);
      fs.symlinkSync(own, target);
    }
  });

  it('registers complete base copies through one pointer without leaving their backups and leaves an absent companion absent', () => {
    registerManagedSkill('third-party');
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    registerManagedSkill('chora', f.root, f.home);
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt.cliOnly).toBe(false);
    expect(receipt.skills.map((skill) => skill.target)).toEqual([targets.universal, targets.claude]);
    expect(fs.readlinkSync(targets.universal)).toBe(path.join(f.paths.current, 'skills/chora'));
    expect(() => verifyManagedSkills(receipt, f.root)).not.toThrow();
    for (const target of [targets.universal, targets.claude]) expect(fs.readdirSync(path.dirname(target))).toEqual(['chora']);
    registerManagedSkill('chora', f.root, f.home);
    expect(readJson<Installation>(f.paths.receipt)!.skills).toHaveLength(2);
    for (const target of [targets.universal, targets.claude]) expect(fs.readdirSync(path.dirname(target))).toEqual(['chora']);
    registerManagedSkill('chora-extra', f.root, f.home);
    expect(readJson<Installation>(f.paths.receipt)!.skills).toHaveLength(2);
    expect(fs.existsSync(path.join(f.home, '.agents/skills/chora-extra'))).toBe(false);
  });

  it('replaces an identical copy and its standard Claude alias without leaving backups and never touches earlier backups', () => {
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    const payload = path.join(f.root, 'skills/chora');
    fs.rmSync(targets.claude, { recursive: true });
    fs.symlinkSync(targets.universal, targets.claude);
    const earlierCopy = `${targets.universal}.chora-backup-earlier`;
    const earlierLink = `${targets.claude}.chora-backup-earlier`;
    fs.cpSync(payload, earlierCopy, { recursive: true });
    fs.symlinkSync(targets.universal, earlierLink);
    registerManagedSkill('chora', f.root, f.home);
    expect(readJson<Installation>(f.paths.receipt)!.skills.map((skill) => skill.target)).toEqual([targets.universal, targets.claude]);
    for (const target of [targets.universal, targets.claude]) expect(fs.readlinkSync(target)).toBe(path.join(f.paths.current, 'skills/chora'));
    expect(backups(targets.universal)).toEqual([earlierCopy]);
    expect(backups(targets.claude)).toEqual([earlierLink]);
    expect(digestTree(earlierCopy)).toBe(digestTree(payload));
    expect(fs.readlinkSync(earlierLink)).toBe(targets.universal);
  });

  it('completes registration and keeps a replaced copy whose backup cannot be removed', () => {
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    const rm = fs.rmSync;
    const removal = vi.spyOn(fs, 'rmSync').mockImplementation((target, opts) => {
      if (String(target).startsWith(`${targets.universal}.chora-backup-`)) throw Object.assign(new Error('synthetic backup removal denied'), { code: 'EACCES' });
      rm(target, opts);
    });
    expect(() => registerManagedSkill('chora', f.root, f.home)).not.toThrow();
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt.skills.map((skill) => skill.target)).toEqual([targets.universal, targets.claude]);
    expect(() => verifyManagedSkills(receipt, f.root)).not.toThrow();
    const kept = backups(targets.universal);
    expect(kept).toHaveLength(1);
    expect(removal).toHaveBeenCalledWith(kept[0], { recursive: true, force: true });
    expect(digestTree(kept[0])).toBe(receipt.skills[0].digest);
    expect(fs.readdirSync(path.dirname(targets.claude))).toEqual(['chora']);
  });

  it('keeps the backup of a copy written to after the readback hashed it', () => {
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    const notes = 'written while the readback hashed the Claude copy\n';
    const readdir = fs.readdirSync;
    let written = false;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((directory: fs.PathLike, options?: unknown) => {
      if (!written && String(directory) === targets.claude) {
        written = true;
        write(path.join(targets.universal, 'my-notes.md'), notes);
      }
      return readdir(directory, options as undefined);
    }) as typeof fs.readdirSync);
    registerManagedSkill('chora', f.root, f.home);
    expect(written).toBe(true);
    expect(readJson<Installation>(f.paths.receipt)!.skills.map((skill) => skill.target)).toEqual([targets.universal, targets.claude]);
    expect(fs.readlinkSync(targets.universal)).toBe(path.join(f.paths.current, 'skills/chora'));
    const [kept] = backups(targets.universal);
    expect(backups(targets.universal)).toEqual([kept]);
    expect(fs.readFileSync(path.join(kept, 'my-notes.md'), 'utf8')).toBe(notes);
    expect(backups(targets.claude)).toEqual([]);
    expect(fs.existsSync(path.join(f.root, 'skills/chora/my-notes.md'))).toBe(false);
  });

  it('registers only selected known agent targets without enabling unrelated agents', () => {
    const f = fixture();
    const universal = path.join(f.home, '.agents/skills/chora');
    fs.mkdirSync(path.dirname(universal), { recursive: true });
    fs.cpSync(path.join(f.root, 'skills/chora'), universal, { recursive: true });
    registerManagedSkill('chora', f.root, f.home, undefined, ['codex']);
    expect(readJson<Installation>(f.paths.receipt)!.skills.map((skill) => skill.target)).toEqual([universal]);
    expect(fs.existsSync(path.join(f.home, '.claude'))).toBe(false);
    const before = fs.readFileSync(f.paths.receipt, 'utf8');
    registerManagedSkill('chora', f.root, f.home, undefined, ['unknown-agent']);
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(before);
  });

  it('requires both targets to match all bundled content before registration can succeed', () => {
    const f = fixture();
    expect(() => registerManagedSkill('chora', f.root, f.home)).toThrow('Skill readback failed');
    const targets = installCopies(f.root, f.home);
    write(path.join(targets.universal, 'SKILL.md'), 'local custom content');
    expect(() => registerManagedSkill('chora', f.root, f.home)).toThrow('Skill readback failed');
    expect(fs.readFileSync(path.join(targets.universal, 'SKILL.md'), 'utf8')).toBe('local custom content');
  });

  it('rejects an unrelated Claude source symlink even if its payload is identical', () => {
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    const external = path.join(f.temporary, 'source-skill');
    fs.cpSync(path.join(f.root, 'skills/chora'), external, { recursive: true });
    fs.rmSync(targets.claude, { recursive: true });
    fs.symlinkSync(external, targets.claude);
    expect(() => registerManagedSkill('chora', f.root, f.home)).toThrow('Unmanaged Skill link');
    expect(fs.readlinkSync(targets.claude)).toBe(external);
  });

  it('restores the original directory if replacement with a managed link fails', () => {
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    vi.spyOn(fs, 'symlinkSync').mockImplementationOnce(() => { throw new Error('synthetic permission denial'); });
    expect(() => registerManagedSkill('chora', f.root, f.home)).toThrow('permission denial');
    expect(fs.lstatSync(targets.universal).isDirectory()).toBe(true);
    expect(digestTree(targets.universal)).toBe(digestTree(path.join(f.root, 'skills/chora')));
  });

  it('keeps the backup of a copy when registration fails and its rollback cannot restore it', () => {
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(target) === f.paths.receipt) throw new Error('synthetic receipt write failure');
      if (String(source).startsWith(`${targets.universal}.chora-backup-`)) throw new Error('synthetic restore denied');
      rename(source, target);
    });
    expect(() => registerManagedSkill('chora', f.root, f.home)).toThrow('synthetic restore denied');
    const kept = backups(targets.universal);
    expect(kept).toHaveLength(1);
    expect(digestTree(kept[0])).toBe(digestTree(path.join(f.root, 'skills/chora')));
    expect(fs.lstatSync(targets.claude).isDirectory()).toBe(true);
    expect(backups(targets.claude)).toEqual([]);
    expect(readJson<Installation>(f.paths.receipt)!.skills).toEqual([]);
  });

  it('preserves same-content universal source links and rolls all registered targets back if receipt persistence fails', () => {
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    const source = path.join(f.temporary, 'source-skill');
    fs.cpSync(targets.universal, source, { recursive: true });
    fs.rmSync(targets.universal, { recursive: true });
    fs.symlinkSync(source, targets.universal);
    expect(() => registerManagedSkill('chora', f.root, f.home)).toThrow('Unmanaged Skill link');
    expect(fs.readlinkSync(targets.universal)).toBe(source);
    fs.rmSync(targets.universal);
    fs.cpSync(source, targets.universal, { recursive: true });
    fs.rmSync(targets.claude, { recursive: true });
    fs.symlinkSync(targets.universal, targets.claude);
    const originalWrite = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (String(file).startsWith(f.paths.receipt)) throw new Error('receipt permission denied');
      return originalWrite(file, data, options);
    });
    expect(() => registerManagedSkill('chora', f.root, f.home)).toThrow('receipt permission denied');
    expect(fs.lstatSync(targets.universal).isDirectory()).toBe(true);
    expect(fs.readlinkSync(targets.claude)).toBe(targets.universal);
    expect(readJson<Installation>(f.paths.receipt)!.skills).toEqual([]);
  });

  it('records custom replacements selectively and reenrolls only selected recorded targets', () => {
    const f = fixture();
    const base = installCopies(f.root, f.home);
    registerManagedSkill('chora', f.root, f.home);
    const replacement = beginSkillReplacement('chora', ['codex'], f.root, f.home)!;
    write(path.join(base.universal, 'SKILL.md'), 'custom chora');
    replacement.commitCustom();
    const before = readJson<Installation>(f.paths.receipt)!;
    expect(before.cliOnly).toBe(false);
    expect(before.customSkills).toHaveLength(1);
    expect(before.skills.map((skill) => skill.target)).toEqual([base.claude]);
    const second = beginSkillReplacement('chora', ['codex'], f.root, f.home)!;
    write(path.join(base.universal, 'SKILL.md'), 'second explicit custom payload');
    second.commitCustom();
    const changed = readJson<Installation>(f.paths.receipt)!;
    expect(changed.customSkills).toHaveLength(1);
    expect(changed.customSkills![0].target).toBe(base.universal);
    expect(changed.customSkills![0].digest).toBe(digestTree(base.universal));
    preflightManagedSkill('chora', path.join(f.root, 'skills/chora'), ['codex'], f.root, f.home);
    beginSkillReplacement('chora', ['codex'], f.root, f.home);
    fs.cpSync(path.join(f.root, 'skills/chora'), base.universal, { recursive: true });
    registerManagedSkill('chora', f.root, f.home, undefined, ['codex']);
    const restored = readJson<Installation>(f.paths.receipt)!;
    expect(restored.customSkills).toEqual([]);
    expect(restored.skills.map((skill) => skill.target)).toEqual([base.claude, base.universal]);
    expect(restored.cliOnly).toBe(false);
  });

  it.each(['directory', 'standard alias', 'external link', 'canonical source link'] as const)('requires unchanged recorded custom content and safe target topology for %s restoration', (kind) => {
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    write(path.join(targets.universal, 'custom.txt'), 'original custom content');
    if (kind === 'directory') write(path.join(targets.claude, 'custom.txt'), 'original custom content');
    else {
      fs.rmSync(targets.claude, { recursive: true });
      fs.symlinkSync(targets.universal, targets.claude);
    }
    const receipt = readJson<Installation>(f.paths.receipt)!;
    receipt.customSkills = [targets.universal, targets.claude].map((target) => ({ name: 'chora', target, digest: digestTree(target) }));
    atomicJson(f.paths.receipt, receipt);
    const source = path.join(f.root, 'skills/chora');
    if (kind === 'external link' || kind === 'canonical source link') {
      const external = path.join(f.temporary, 'external-source');
      fs.cpSync(targets.universal, external, { recursive: true });
      const target = kind === 'external link' ? targets.claude : targets.universal;
      fs.rmSync(target, { recursive: true });
      fs.symlinkSync(external, target);
      expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home)).toThrow('Unmanaged Skill link');
      expect(fs.readlinkSync(target)).toBe(external);
      expect(digestTree(external)).toBe(receipt.customSkills[0].digest);
    } else {
      expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home)).not.toThrow();
      write(path.join(targets.universal, 'custom.txt'), 'later user customization');
      expect(() => preflightManagedSkill('chora', source, ['codex', 'claude-code'], f.root, f.home)).toThrow('Modified or unowned');
      expect(fs.readFileSync(path.join(targets.universal, 'custom.txt'), 'utf8')).toBe('later user customization');
    }
    expect(readJson<Installation>(f.paths.receipt)).toEqual(receipt);
  });

  it('rolls back newly created targets without touching a missing installation or unknown Skill', () => {
    const f = fixture();
    expect(beginSkillReplacement('third-party', ['codex'], f.root, f.home)).toBeUndefined();
    expect(beginSkillReplacement('chora', ['codex'], f.home, f.home)).toBeUndefined();
    const receipt = fs.readFileSync(f.paths.receipt, 'utf8');
    const target = path.join(f.home, '.agents/skills/chora');
    const replacement = beginSkillReplacement('chora', ['codex'], f.root, f.home)!;
    write(path.join(target, 'SKILL.md'), 'incomplete first install');
    replacement.rollback();
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(receipt);
  });

  it.each(['lstat', 'rename', 'ordinary file'] as const)('restores earlier targets when preparing the second target fails at %s', (failure) => {
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    const original = digestTree(targets.universal);
    const receipt = fs.readFileSync(f.paths.receipt, 'utf8');
    if (failure === 'ordinary file') {
      fs.rmSync(targets.claude, { recursive: true });
      write(targets.claude, 'user file');
    } else if (failure === 'lstat') {
      const lstat = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, opts?: fs.StatOptions) => {
        if (String(file) === targets.claude) throw Object.assign(new Error('synthetic lstat denied'), { code: 'EACCES' });
        return lstat(file, opts as undefined);
      }) as typeof fs.lstatSync);
    } else {
      const rename = fs.renameSync;
      vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
        if (String(source) === targets.claude) throw new Error('synthetic rename denied');
        rename(source, target);
      });
    }
    expect(() => beginSkillReplacement('chora', ['codex', 'claude-code'], f.root, f.home)).toThrow(failure === 'ordinary file' ? 'Unsupported Skill target' : `synthetic ${failure} denied`);
    expect(digestTree(targets.universal)).toBe(original);
    expect(fs.readdirSync(path.dirname(targets.universal))).toEqual(['chora']);
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(receipt);
    if (failure === 'ordinary file') expect(fs.readFileSync(targets.claude, 'utf8')).toBe('user file');
  });

  it('commits a bundled replacement by dropping displaced links and payload copies while keeping differing content and earlier backups', () => {
    const f = fixture();
    const targets = installCopies(f.root, f.home);
    const payload = path.join(f.root, 'skills/chora');
    write(path.join(targets.universal, 'custom.md'), 'differing custom content');
    const customDigest = digestTree(targets.universal);
    const earlier = `${targets.claude}.chora-backup-earlier`;
    fs.cpSync(payload, earlier, { recursive: true });
    const replaceWithPayload = () => {
      const replacement = beginSkillReplacement('chora', ['codex', 'claude-code'], f.root, f.home)!;
      for (const target of [targets.universal, targets.claude]) fs.cpSync(payload, target, { recursive: true });
      registerManagedSkill('chora', f.root, f.home);
      replacement.commitManaged();
    };
    replaceWithPayload();
    const [custom] = backups(targets.universal);
    expect(backups(targets.universal)).toEqual([custom]);
    expect(fs.lstatSync(custom).isDirectory()).toBe(true);
    expect(digestTree(custom)).toBe(customDigest);
    expect(backups(targets.claude)).toEqual([earlier]);
    replaceWithPayload();
    expect(backups(targets.universal)).toEqual([custom]);
    expect(backups(targets.claude)).toEqual([earlier]);
    expect(fs.readFileSync(path.join(custom, 'custom.md'), 'utf8')).toBe('differing custom content');
    expect(digestTree(earlier)).toBe(digestTree(payload));
    expect(() => verifyManagedSkills(readJson<Installation>(f.paths.receipt)!, f.root)).not.toThrow();
  });

  it('compares displaced copies with the payload of the selected generation, not the bootstrap package', () => {
    const f = managedFixture('a generation');
    const bootstrap = path.join(f.root, 'skills/chora'), selected = path.join(f.active, 'skills/chora');
    expect(digestTree(selected)).not.toBe(digestTree(bootstrap));
    for (const [target, content] of [[f.targets.universal, selected], [f.targets.claude, bootstrap]]) {
      fs.rmSync(target);
      fs.cpSync(content, target, { recursive: true });
    }
    const replacement = beginSkillReplacement('chora', ['codex', 'claude-code'], f.root, f.home, f.claudeHome)!;
    for (const target of [f.targets.universal, f.targets.claude]) fs.cpSync(selected, target, { recursive: true });
    registerManagedSkill('chora', f.root, f.home, f.claudeHome);
    replacement.commitManaged();
    expect(readJson<Installation>(f.paths.receipt)!.skills.map((skill) => skill.digest)).toEqual([digestTree(selected), digestTree(selected)]);
    expect(backups(f.targets.universal)).toEqual([]);
    const [bootstrapCopy] = backups(f.targets.claude);
    expect(backups(f.targets.claude)).toEqual([bootstrapCopy]);
    expect(digestTree(bootstrapCopy)).toBe(digestTree(bootstrap));
  });

  it('keeps displaced entries it cannot inspect or remove and skips targets that were absent', () => {
    const f = fixture();
    const payload = path.join(f.root, 'skills/chora');
    const universal = path.join(f.home, '.agents/skills/chora'), claude = path.join(f.home, '.claude/skills/chora');
    for (const target of [universal, claude]) fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(payload, universal, { recursive: true });
    fs.symlinkSync(payload, path.join(universal, 'nested-link'));
    const first = beginSkillReplacement('chora', ['codex', 'claude-code'], f.root, f.home)!;
    for (const target of [universal, claude]) fs.cpSync(payload, target, { recursive: true });
    registerManagedSkill('chora', f.root, f.home);
    first.commitManaged();
    const [unreadable] = backups(universal);
    expect(backups(universal)).toEqual([unreadable]);
    expect(fs.readlinkSync(path.join(unreadable, 'nested-link'))).toBe(payload);
    expect(backups(claude)).toEqual([]);
    const second = beginSkillReplacement('chora', ['codex', 'claude-code'], f.root, f.home)!;
    for (const target of [universal, claude]) fs.cpSync(payload, target, { recursive: true });
    registerManagedSkill('chora', f.root, f.home);
    const [vanished] = backups(universal).filter((entry) => entry !== unreadable);
    fs.rmSync(vanished);
    const rm = fs.rmSync;
    const removal = vi.spyOn(fs, 'rmSync').mockImplementation((target, opts) => {
      if (String(target).startsWith(`${claude}.chora-backup-`)) throw Object.assign(new Error('synthetic backup removal denied'), { code: 'EPERM' });
      rm(target, opts);
    });
    expect(() => second.commitManaged()).not.toThrow();
    const [stuck] = backups(claude);
    expect(backups(claude)).toEqual([stuck]);
    expect(removal).toHaveBeenCalledWith(stuck, { recursive: true, force: true });
    expect(removal).not.toHaveBeenCalledWith(vanished, expect.anything());
    expect(fs.readlinkSync(stuck)).toBe(path.join(f.paths.current, 'skills/chora'));
    expect(backups(universal)).toEqual([unreadable]);
    expect(() => verifyManagedSkills(readJson<Installation>(f.paths.receipt)!, f.root)).not.toThrow();
  });

  it('detects missing base registration, unknown names, replaced links, and locally changed content', () => {
    const f = fixture(false);
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(() => verifyManagedSkills(receipt, f.root)).toThrow('Base Skill is not registered');
    receipt.cliOnly = true;
    receipt.skills = [{ name: 'third-party', target: f.home, digest: '' }];
    expect(() => verifyManagedSkills(receipt, f.root)).toThrow('Unrecognized managed Skill');
    const targets = installCopies(f.root, f.home);
    registerManagedSkill('chora', f.root, f.home);
    const managed = readJson<Installation>(f.paths.receipt)!;
    fs.rmSync(targets.universal);
    fs.mkdirSync(targets.universal);
    expect(() => verifyManagedSkills(managed, f.root)).toThrow('Skill link conflict');
    fs.rmSync(targets.universal, { recursive: true });
    fs.symlinkSync(path.join(f.root, 'skills/chora'), targets.universal);
    expect(() => verifyManagedSkills(managed, f.root)).toThrow('Skill link conflict');
    fs.rmSync(targets.universal);
    fs.symlinkSync(path.join(f.paths.current, 'skills/chora'), targets.universal);
    write(path.join(targets.universal, 'SKILL.md'), 'modified through the managed link');
    expect(() => verifyManagedSkills(managed, f.root)).toThrow('Modified Skill content');
  });
});
