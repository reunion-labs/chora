import { describe, expect, it } from 'vitest';
import {
  DEFAULT_IDENTITY, detectStorageSlug, envForAllPrefixes, envPrefix, identityDefaultRoot, identityNames, isProductIdentity, readEnvVar, storageNames,
  type ProductIdentity
} from './identity.js';

// The identity of a distribution: scoped package name, no legacy names.
const SCOPED: ProductIdentity = { name: 'old-tool', displayName: 'Old Tool', packageName: '@acme/old-tool', legacyNames: [] };

// The default name with an earlier name still read (the mechanism a future rename relies on).
const LEGACY: ProductIdentity = { ...DEFAULT_IDENTITY, legacyNames: ['old-tool'] };

describe('product identity derivation', () => {
  it('has the public name as the default identity and no legacy name', () => {
    expect(DEFAULT_IDENTITY).toEqual({ name: 'chora', displayName: 'Chora', packageName: '@reunion-labs/chora', legacyNames: [] });
    expect(identityNames(DEFAULT_IDENTITY)).toEqual({
      name: 'chora', displayName: 'Chora', binName: 'chora', envPrefix: 'CHORA_', envPrefixes: ['CHORA_'],
      skillName: 'chora', skillDir: 'skills/chora', backupInfix: '.chora-backup-', userConfigDirName: 'chora',
      packageName: '@reunion-labs/chora', packageScope: '@reunion-labs', registryConfigKey: '@reunion-labs:registry',
      installSegments: ['lib', 'node_modules', '@reunion-labs', 'chora'], lockPackageKey: 'node_modules/@reunion-labs/chora', slugs: ['chora']
    });
    expect(identityNames(LEGACY)).toMatchObject({ envPrefixes: ['CHORA_', 'OLD_TOOL_'], slugs: ['chora', 'old-tool'] });
    expect(storageNames('chora')).toEqual({
      slug: 'chora', configDirName: '.chora', mirrorRemote: 'chora-source', refNamespace: 'refs/chora/',
      runLogPrefix: 'chora-', startFailureBegin: '<!-- chora:start-failure -->', startFailureEnd: '<!-- /chora:start-failure -->',
      lockReasonPrefix: 'chora pool', restoredInfix: '.chora-restored-'
    });
  });

  it('derives every name from a scoped identity without legacy names', () => {
    expect(identityNames(SCOPED)).toEqual({
      name: 'old-tool', displayName: 'Old Tool', binName: 'old-tool', envPrefix: 'OLD_TOOL_', envPrefixes: ['OLD_TOOL_'],
      skillName: 'old-tool', skillDir: 'skills/old-tool', backupInfix: '.old-tool-backup-', userConfigDirName: 'old-tool',
      packageName: '@acme/old-tool', packageScope: '@acme', registryConfigKey: '@acme:registry',
      installSegments: ['lib', 'node_modules', '@acme', 'old-tool'], lockPackageKey: 'node_modules/@acme/old-tool', slugs: ['old-tool']
    });
    expect(storageNames('old-tool')).toEqual({
      slug: 'old-tool', configDirName: '.old-tool', mirrorRemote: 'old-tool-source', refNamespace: 'refs/old-tool/',
      runLogPrefix: 'old-tool-', startFailureBegin: '<!-- old-tool:start-failure -->', startFailureEnd: '<!-- /old-tool:start-failure -->',
      lockReasonPrefix: 'old-tool pool', restoredInfix: '.old-tool-restored-'
    });
  });

  it('derives the install location and registry key of an unscoped package name', () => {
    expect(identityNames({ name: 'plain-tool', displayName: 'Plain Tool', packageName: 'plain-tool', legacyNames: [] })).toMatchObject({
      packageName: 'plain-tool', packageScope: null, registryConfigKey: 'registry',
      installSegments: ['lib', 'node_modules', 'plain-tool'], lockPackageKey: 'node_modules/plain-tool', slugs: ['plain-tool']
    });
  });

  it('turns any name into an environment prefix', () => {
    expect(envPrefix('old-tool')).toBe('OLD_TOOL_');
    expect(envPrefix('my.tool-2')).toBe('MY_TOOL_2_');
  });
});

describe('storage slug detection', () => {
  const present = (...names: string[]) => (dirName: string) => names.includes(dirName);
  it('prefers the primary directory, then the first legacy one, then the primary name', () => {
    const multi = { ...LEGACY, legacyNames: ['old-tool', 'old-name'] };
    expect(detectStorageSlug(multi, present('.chora', '.old-tool'))).toBe('chora');
    expect(detectStorageSlug(multi, present('.old-tool', '.old-name'))).toBe('old-tool');
    expect(detectStorageSlug(multi, present('.old-name'))).toBe('old-name');
    expect(detectStorageSlug(multi, present())).toBe('chora');
    expect(detectStorageSlug(SCOPED, present('.chora'))).toBe('old-tool');
  });
});

describe('environment lookup', () => {
  it('reads the primary prefix, else each legacy prefix', () => {
    expect(readEnvVar(DEFAULT_IDENTITY, 'ROOT', {})).toBeUndefined();
    expect(readEnvVar(DEFAULT_IDENTITY, 'ROOT', { OLD_TOOL_ROOT: 'legacy' })).toBeUndefined();
    expect(readEnvVar(LEGACY, 'ROOT', { OLD_TOOL_ROOT: 'legacy' })).toBe('legacy');
    expect(readEnvVar(LEGACY, 'ROOT', { OLD_TOOL_ROOT: 'legacy', CHORA_ROOT: 'new' })).toBe('new');
    expect(readEnvVar(SCOPED, 'ROOT', { CHORA_ROOT: 'new' })).toBeUndefined();
  });

  it('writes a variable under every prefix', () => {
    expect(envForAllPrefixes(DEFAULT_IDENTITY, 'AUTO_UPDATE', '0')).toEqual({ CHORA_AUTO_UPDATE: '0' });
    expect(envForAllPrefixes(LEGACY, 'AUTO_UPDATE', '0')).toEqual({ CHORA_AUTO_UPDATE: '0', OLD_TOOL_AUTO_UPDATE: '0' });
    expect(envForAllPrefixes(SCOPED, 'AUTO_UPDATE', '0')).toEqual({ OLD_TOOL_AUTO_UPDATE: '0' });
  });
});

describe('default agent root', () => {
  it('is ~/<name> unless the identity names one', () => {
    expect(identityDefaultRoot(DEFAULT_IDENTITY)).toBe('~/chora');
    expect(identityDefaultRoot(SCOPED)).toBe('~/old-tool');
    expect(identityDefaultRoot({ ...SCOPED, defaultRoot: '~/code/old' })).toBe('~/code/old');
  });
});

describe('identity shape check', () => {
  it('accepts the default identity and the optional fields, and rejects anything else', () => {
    expect(isProductIdentity(DEFAULT_IDENTITY)).toBe(true);
    expect(isProductIdentity({ ...SCOPED, defaultRoot: '~/code/old', remoteKeyPrefix: 'old_tool' })).toBe(true);
    for (const bad of [null, 'x', { ...SCOPED, name: '' }, { ...SCOPED, legacyNames: [''] }, { ...SCOPED, legacyNames: 'x' },
      { ...SCOPED, defaultRoot: '/abs' }, { ...SCOPED, defaultRoot: '~/' }, { ...SCOPED, defaultRoot: 3 },
      { ...SCOPED, remoteKeyPrefix: 'Old-Tool' }, { ...SCOPED, remoteKeyPrefix: '' }, { ...SCOPED, remoteKeyPrefix: 4 }]) {
      expect(isProductIdentity(bad)).toBe(false);
    }
  });
});
