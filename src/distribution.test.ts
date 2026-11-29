import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bundledPlugins, cliName, cursorOnlyNotice, DEFAULT_TEXT, nonCodeArtifacts, corePackage, corePackageRoot, coreVersion, currentIdentity, currentNames, displayName, getDistribution, productEnv,
  readProductEnv, resetDistribution, setDistribution
} from './distribution.js';
import { DEFAULT_IDENTITY, type ProductIdentity } from './identity.js';
import { runDistribution } from './launch.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Another identity than the default: what a distribution with its own name supplies.
const OTHER: ProductIdentity = { name: 'old-tool', displayName: 'Old Tool', packageName: '@acme/old-tool', legacyNames: [] };
const temporaries: string[] = [];

afterEach(() => {
  resetDistribution();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const directory of temporaries.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('distribution context', () => {
  it('defaults to the core package, the default identity and the version of that package', () => {
    const version = (JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;
    expect(corePackageRoot()).toBe(repoRoot);
    expect(getDistribution()).toEqual({ identity: DEFAULT_IDENTITY, text: DEFAULT_TEXT, packageRoot: repoRoot, version });
    expect(currentIdentity()).toBe(DEFAULT_IDENTITY);
    expect(cliName()).toBe('chora');
    expect(displayName()).toBe('Chora');
    expect(currentNames().packageName).toBe('@reunion-labs/chora');
  });

  it('takes identity, root and version from the distribution that sets it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'distribution-'));
    temporaries.push(root);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@reunion-labs/chora', version: '9.8.7' }));
    expect(setDistribution({ identity: OTHER, packageRoot: root })).toEqual({ identity: OTHER, text: DEFAULT_TEXT, packageRoot: root, version: '9.8.7' });
    expect(getDistribution().version).toBe('9.8.7');
    expect(cliName()).toBe('old-tool');
    expect(setDistribution({ identity: OTHER, version: '1.2.3' }).version).toBe('1.2.3');
    expect(setDistribution({ identity: OTHER, version: '1.2.3' }).packageRoot).toBe(repoRoot);
  });

  it('reads and writes environment variables under every prefix of the identity: the default one has no earlier name', () => {
    expect(readProductEnv('ROOT', {})).toBeUndefined();
    expect(readProductEnv('ROOT', { OLD_TOOL_ROOT: 'other' })).toBeUndefined();
    vi.stubEnv('CHORA_ROOT', 'from-process');
    expect(readProductEnv('ROOT')).toBe('from-process');
    expect(productEnv('AUTO_UPDATE', '0')).toEqual({ CHORA_AUTO_UPDATE: '0' });
    setDistribution({ identity: { ...DEFAULT_IDENTITY, legacyNames: ['old-tool'] } });
    expect(readProductEnv('ROOT', { OLD_TOOL_ROOT: 'legacy' })).toBe('legacy');
    expect(productEnv('AUTO_UPDATE', '0')).toEqual({ CHORA_AUTO_UPDATE: '0', OLD_TOOL_AUTO_UPDATE: '0' });
  });

  it('is never handed to a child process through the environment: a worker starts through its distribution entry', () => {
    const before = Object.keys(process.env).sort();
    setDistribution({ identity: OTHER });
    expect(Object.keys(process.env).sort()).toEqual(before);
    resetDistribution();
    expect(getDistribution().identity).toBe(DEFAULT_IDENTITY);
  });
});

describe('runDistribution', () => {
  it('sets the context from the distribution package and runs the launcher from its root', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'distribution-run-'));
    temporaries.push(root);
    fs.mkdirSync(path.join(root, 'dist'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@reunion-labs/chora', version: '4.5.6', type: 'module' }));
    const capture = path.join(root, 'calls.jsonl');
    fs.writeFileSync(path.join(root, 'dist/index.js'), `import fs from 'node:fs';
export async function runCli(args) { fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ operation: 'run', args, 'chora': process.env.CHORA_UPDATE_ROOT, legacy: process.env.OLD_TOOL_UPDATE_ROOT }) + '\\n'); }
`);
    fs.writeFileSync(path.join(root, 'dist/update.js'), `import fs from 'node:fs';
export function scheduleUpdate(args, updateRoot) { fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ operation: 'schedule', args, root: updateRoot }) + '\\n'); }
`);
    // The launcher exports the update root; stubbing restores the variables afterwards.
    vi.stubEnv('CHORA_UPDATE_ROOT', '');
    vi.stubEnv('OLD_TOOL_UPDATE_ROOT', '');
    // Unset for the first run: it must export only the prefixes of its identity.
    delete process.env.CHORA_UPDATE_ROOT;
    delete process.env.OLD_TOOL_UPDATE_ROOT;
    const argv = ['node', 'tool', '--json', 'status'];
    await runDistribution({ packageRoot: root, identity: OTHER, argv });
    expect(getDistribution()).toEqual({ identity: OTHER, text: DEFAULT_TEXT, packageRoot: root, version: '4.5.6' });
    // The update root identifies this installation, so it is exported under the primary prefix only, never a legacy one;
    // the variable left by the first run is removed to show that.
    delete process.env.OLD_TOOL_UPDATE_ROOT;
    await runDistribution({ packageRoot: root, identity: DEFAULT_IDENTITY, argv });
    const calls = fs.readFileSync(capture, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(calls).toEqual([
      { operation: 'schedule', args: argv.slice(2), root },
      { operation: 'run', args: argv, legacy: root },
      { operation: 'schedule', args: argv.slice(2), root },
      { operation: 'run', args: argv, 'chora': root }
    ]);
    // Without an identity the default applies.
    await runDistribution({ packageRoot: root, argv });
    expect(getDistribution().identity).toBe(DEFAULT_IDENTITY);
  });
});

describe('bundled plugins in the distribution context', () => {
  const profile = { apiVersion: 1 as const, name: 'profile', version: '1.0.0', profile: { identity: OTHER } };
  const plain = { apiVersion: 1 as const, name: 'plain', version: '1.0.0' };

  it('keeps the plugins in order and defaults to none', () => {
    expect(bundledPlugins()).toEqual([]);
    setDistribution({ plugins: [plain, profile] });
    expect(bundledPlugins()).toEqual([plain, profile]);
    resetDistribution();
    expect(bundledPlugins()).toEqual([]);
    expect(coreVersion()).toBe(corePackage().version);
  });

  it('takes the identity from a bundled profile, unless one is given explicitly', () => {
    expect(setDistribution({ plugins: [plain, profile] }).identity).toEqual(OTHER);
    expect(setDistribution({ identity: DEFAULT_IDENTITY, plugins: [profile] }).identity).toBe(DEFAULT_IDENTITY);
    const damaged = [null, { profile: null }, { profile: { identity: { name: 'x' } } }] as never[];
    expect(setDistribution({ plugins: damaged }).identity).toBe(DEFAULT_IDENTITY);
  });

  it('takes the wording of generated text from the profile, member by member, and defaults the rest', () => {
    const withText = (text: unknown) => setDistribution({ plugins: [{ ...profile, profile: { identity: OTHER, text } } as never] });
    expect(setDistribution({ plugins: [profile] }).text).toEqual(DEFAULT_TEXT);
    expect(DEFAULT_TEXT).toEqual({ nonCodeArtifacts: ['Prompt', 'configuration'], cursorOnlyNotice: 'This workspace supports Cursor only.' });
    expect(withText({ nonCodeArtifacts: ['Notes'] }).text).toEqual({ nonCodeArtifacts: ['Notes'], cursorOnlyNotice: DEFAULT_TEXT.cursorOnlyNotice });
    expect(withText({ cursorOnlyNotice: 'Only Cursor.' }).text).toEqual({ nonCodeArtifacts: DEFAULT_TEXT.nonCodeArtifacts, cursorOnlyNotice: 'Only Cursor.' });
    expect(nonCodeArtifacts()).toEqual(DEFAULT_TEXT.nonCodeArtifacts);
    expect(cursorOnlyNotice()).toBe('Only Cursor.');
    // A damaged text is ignored here; the loader reports it.
    for (const damaged of ['text', [], { nonCodeArtifacts: [] }, { nonCodeArtifacts: [''] }, { nonCodeArtifacts: [1] }, { nonCodeArtifacts: 'Notes' }, { cursorOnlyNotice: ' ' }, { cursorOnlyNotice: 3 }]) {
      expect(withText(damaged).text).toEqual(DEFAULT_TEXT);
    }
    // The default text is a copy: changing it does not change the next distribution.
    withText(undefined).text.nonCodeArtifacts.push('mutated');
    expect(setDistribution().text.nonCodeArtifacts).toEqual(DEFAULT_TEXT.nonCodeArtifacts);
  });

  it('hands nothing to the generation entry: the entry establishes its own distribution', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'distribution-entry-'));
    temporaries.push(root);
    fs.mkdirSync(path.join(root, 'dist'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@reunion-labs/chora', version: '1.0.0', type: 'module' }));
    const capture = path.join(root, 'calls.jsonl');
    fs.writeFileSync(path.join(root, 'dist/index.js'), `import fs from 'node:fs';
export function setDistribution(input) { fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ operation: 'hand-over', input }) + '\\n'); }
export async function runCli() { fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ operation: 'run' }) + '\\n'); }
`);
    fs.writeFileSync(path.join(root, 'dist/update.js'), 'export function scheduleUpdate() {}\n');
    await runDistribution({ packageRoot: root, plugins: [profile], argv: ['node', 'chora', 'status'] });
    expect(fs.readFileSync(capture, 'utf8').trim().split('\n').map((line) => JSON.parse(line))).toEqual([{ operation: 'run' }]);
  });
});
