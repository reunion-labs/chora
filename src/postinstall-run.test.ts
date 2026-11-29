import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { corePackageRoot, resetDistribution } from './distribution.js';

// `runPostinstall` in this process, with the updater store and the Skill installer replaced by
// recorders; the script that calls it is covered by postinstall.test.ts.
const bundled = path.join(corePackageRoot(), 'skills', 'chora');
let home: string;
let claude: string;
let log: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
const initialize = vi.fn();
const register = vi.fn();

async function load(install: () => Promise<unknown>) {
  vi.resetModules();
  vi.doMock('./update-store.js', () => ({ initializeUpdateInstallation: initialize, registerManagedSkill: register }));
  vi.doMock('./skill.js', () => ({ installSkill: install }));
  return (await import('./postinstall.js')).runPostinstall;
}

async function copyBundled(...targets: string[]): Promise<{ skill: string }> {
  for (const target of targets) await fs.cp(bundled, target, { recursive: true });
  return { skill: 'chora' };
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'postinstall-run-'));
  claude = path.join(home, 'claude-config');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
  vi.stubEnv('CHORA_SKIP_AUTO_SKILL_INSTALL', '');
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  initialize.mockReset();
  register.mockReset();
});

afterEach(async () => {
  resetDistribution();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.doUnmock('./update-store.js');
  vi.doUnmock('./skill.js');
  vi.resetModules();
  await fs.rm(home, { recursive: true, force: true });
});

describe('the global postinstall step', () => {
  it('installs the bundled Skill, verifies both targets and registers the installation', async () => {
    const install = vi.fn(() => copyBundled(path.join(home, '.agents', 'skills', 'chora'), path.join(claude, 'skills', 'chora')));
    await expect((await load(install))()).resolves.toBe(0);
    expect(install).toHaveBeenCalledOnce();
    expect(initialize.mock.calls).toEqual([[]]);
    expect(register.mock.calls).toEqual([['chora']]);
    expect(log.mock.calls).toEqual([['[chora] Installed bundled chora skill for Codex, Cursor, and Claude Code.']]);
    expect(error).not.toHaveBeenCalled();
  });

  it('looks for the Claude Code copy under ~/.claude when no config directory is set', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '   ');
    const install = vi.fn(() => copyBundled(path.join(home, '.agents', 'skills', 'chora'), path.join(home, '.claude', 'skills', 'chora')));
    await expect((await load(install))()).resolves.toBe(0);
  });

  it.each(['1', 'true', ' TRUE '])('skips the Skill and only records a CLI-only installation for CHORA_SKIP_AUTO_SKILL_INSTALL=%j', async (value) => {
    vi.stubEnv('CHORA_SKIP_AUTO_SKILL_INSTALL', value);
    const install = vi.fn();
    await expect((await load(install))()).resolves.toBe(0);
    expect(install).not.toHaveBeenCalled();
    expect(initialize.mock.calls).toEqual([[undefined, true]]);
    expect(register).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([['[chora] Skipped automatic bundled skill installation.']]);
  });

  it('fails when an installed file differs from or is missing in the package, naming each one', async () => {
    const universal = path.join(home, '.agents', 'skills', 'chora');
    const install = vi.fn(async () => {
      await copyBundled(universal);
      await fs.writeFile(path.join(universal, 'SKILL.md'), '# stale\n');
      return { skill: 'chora' };
    });
    await expect((await load(install))()).resolves.toBe(1);
    const messages = error.mock.calls.map((call) => String(call[0]));
    expect(messages[0]).toContain('installed skill does not match the bundled package files:');
    expect(messages[0]).toContain(path.join(universal, 'SKILL.md'));
    expect(messages[0]).toContain(path.join(claude, 'skills', 'chora', 'SKILL.md'));
    expect(messages.at(-1)).toContain('CHORA_SKIP_AUTO_SKILL_INSTALL=1');
    expect(register).not.toHaveBeenCalled();
  });

  it('reports an install failure with its hint, and one without', async () => {
    const hinted = Object.assign(new Error('synthetic install failure'), { hint: 'synthetic recovery hint' });
    await expect((await load(async () => { throw hinted; }))()).resolves.toBe(1);
    expect(error.mock.calls.map((call) => String(call[0])).slice(0, 2)).toEqual([
      '[chora] Automatic bundled skill installation failed: synthetic install failure',
      '[chora] synthetic recovery hint'
    ]);
    error.mockClear();
    await expect((await load(async () => { throw 'plain text'; }))()).resolves.toBe(1);
    expect(String(error.mock.calls[0][0])).toBe('[chora] Automatic bundled skill installation failed: plain text');
    expect(error).toHaveBeenCalledTimes(2);
    error.mockClear();
    await expect((await load(async () => { throw Object.assign(new Error('x'), { hint: 7 }); }))()).resolves.toBe(1);
    expect(error).toHaveBeenCalledTimes(2);
  });
});
