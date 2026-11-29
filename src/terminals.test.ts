import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_TERMINALS,
  CWD_PLACEHOLDER,
  COMMAND_PLACEHOLDER,
  assertAgentArgsHaveNoPlaceholders,
  assertTerminalTemplatePlaceholders,
  availableTerminalNames,
  buildTerminalInvocation,
  builtinTerminalIdsForPlatform,
  defaultTerminalName,
  makeExecutableProbe,
  resolveExecutable,
  resolveTerminal,
  resolveTerminalMode,
  substituteArgs,
  type ExecutableProbe,
  type TerminalCatalog
} from './terminals.js';
import type { UserConfigEnv } from './user-config.js';

function probe(overrides: Partial<ExecutableProbe> & { present?: string[]; apps?: string[] } = {}): ExecutableProbe {
  const present = new Set((overrides.present ?? []).map((p) => p));
  const apps = new Set(overrides.apps ?? []);
  return {
    platform: overrides.platform ?? 'linux',
    pathEnv: overrides.pathEnv ?? '/usr/bin:/bin',
    pathext: overrides.pathext ?? '.COM;.EXE;.BAT;.CMD',
    isExecutableFile: overrides.isExecutableFile ?? ((candidate: string) => present.has(candidate)),
    appBundleExists: overrides.appBundleExists ?? ((paths: string[]) => paths.some((p) => apps.has(p)))
  };
}

const emptyCatalog = (platform: NodeJS.Platform): TerminalCatalog => ({ platform, customTerminals: {} });

describe('terminal executable resolution', () => {
  it('resolves via PATH on posix and PATHEXT on windows, honoring directory separators', () => {
    const posix = probe({ present: ['/usr/bin/gnome-terminal'], pathEnv: '/usr/bin:/bin' });
    expect(resolveExecutable('gnome-terminal', posix)).toBe('/usr/bin/gnome-terminal');
    expect(resolveExecutable('missing', posix)).toBeNull();

    const win = probe({
      platform: 'win32',
      pathEnv: '/winbin',
      pathext: '.EXE;.CMD',
      present: [`${path.resolve('/winbin', 'wt')}.EXE`]
    });
    expect(resolveExecutable('wt', win)).toBe(`${path.resolve('/winbin', 'wt')}.EXE`);
    // A bare PATHEXT entry with surrounding blanks is trimmed and ignored.
    const winBlankExt = probe({ platform: 'win32', pathEnv: '/winbin', pathext: ' ;.EXE', present: [`${path.resolve('/winbin', 'wt')}.EXE`] });
    expect(resolveExecutable('wt', winBlankExt)).toBe(`${path.resolve('/winbin', 'wt')}.EXE`);

    // A name containing a separator is resolved relative to cwd, not PATH dirs.
    const abs = probe({ present: [path.resolve('./bin/term')] });
    expect(resolveExecutable('./bin/term', abs)).toBe(path.resolve('./bin/term'));

    const winSep = probe({ platform: 'win32', present: [`${path.resolve('sub\\term')}`] });
    expect(resolveExecutable('sub\\term', winSep)).toBe(path.resolve('sub\\term'));
    // A windows separator on a posix probe is not treated as a directory separator,
    // so the bare name is looked up on PATH instead.
    const winSepOnPosix = probe({ platform: 'linux', pathEnv: '/usr/bin', present: ['/usr/bin/sub\\term'] });
    expect(resolveExecutable('sub\\term', winSepOnPosix)).toBe('/usr/bin/sub\\term');

    // makeExecutableProbe reads PATH/PATHEXT from the injected env with defaults.
    const env: UserConfigEnv = { platform: 'win32', homedir: '/h', env: {} };
    const madeDefault = makeExecutableProbe(env);
    expect(madeDefault.pathext).toBe('.COM;.EXE;.BAT;.CMD');
    expect(madeDefault.pathEnv).toBe('');
    const made = makeExecutableProbe({ platform: 'linux', homedir: '/h', env: { PATH: '/x' } });
    expect(made.pathEnv).toBe('/x');
  });

  it('uses the default filesystem probe to detect launchable files and app bundles', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-probe-'));
    const execFile = path.join(dir, 'runnable');
    const plainFile = path.join(dir, 'plain');
    const appDir = path.join(dir, 'Some.app');
    await fs.writeFile(execFile, '#!/bin/sh\n');
    await fs.chmod(execFile, 0o755);
    await fs.writeFile(plainFile, 'data');
    await fs.chmod(plainFile, 0o644);
    await fs.mkdir(appDir);

    const posix = makeExecutableProbe({ platform: 'linux', homedir: '/h', env: { PATH: dir } });
    expect(posix.isExecutableFile(execFile)).toBe(true);
    // A readable but non-executable POSIX file is not launchable.
    expect(posix.isExecutableFile(plainFile)).toBe(false);
    // A directory is not a file.
    expect(posix.isExecutableFile(dir)).toBe(false);
    expect(posix.isExecutableFile('/definitely/not/here/xyz')).toBe(false);

    // Windows ignores the execute bit and relies on PATHEXT, so a plain file is
    // treated as launchable.
    const win = makeExecutableProbe({ platform: 'win32', homedir: '/h', env: {} });
    expect(win.isExecutableFile(plainFile)).toBe(true);

    // App bundle probe: an existing directory is detected; a missing one is not.
    expect(posix.appBundleExists([appDir])).toBe(true);
    expect(posix.appBundleExists([path.join(dir, 'Missing.app')])).toBe(false);
    // A plain file is not an app bundle directory.
    expect(posix.appBundleExists([plainFile])).toBe(false);
  });
});

describe('builtin terminal catalog', () => {
  it('lists platform-specific builtin terminals and merges custom names', () => {
    expect(builtinTerminalIdsForPlatform('darwin')).toEqual(['terminal-app', 'iterm2']);
    expect(builtinTerminalIdsForPlatform('win32')).toEqual(['windows-terminal']);
    expect(builtinTerminalIdsForPlatform('linux')).toContain('gnome-terminal');

    const catalog: TerminalCatalog = {
      platform: 'linux',
      customTerminals: { zterm: { executable: 'z', window_args: ['--cwd', CWD_PLACEHOLDER] } }
    };
    expect(availableTerminalNames(catalog)).toContain('zterm');
    expect(availableTerminalNames(catalog)).toContain('gnome-terminal');
  });

  it('builds tab and window invocations for every builtin adapter without a shell', () => {
    for (const [id, def] of Object.entries(BUILTIN_TERMINALS)) {
      for (const platform of def.platforms) {
        const terminal = resolveTerminal(id, emptyCatalog(platform));
        const cwd = '/tmp/space dir/世界';
        const modeResolution = resolveTerminalMode(terminal.supportsTab, 'tab');
        const openInv = buildTerminalInvocation(terminal, { mode: modeResolution.actualMode, cwd, command: null });
        expect(openInv.executable).toBe(def.executable);
        // cwd is delivered either inline or as spawn cwd, never dropped.
        const inlineHasCwd = openInv.args.some((a) => a.includes(cwd));
        expect(inlineHasCwd || openInv.cwd === cwd).toBe(true);

        const agentInv = buildTerminalInvocation(terminal, {
          mode: modeResolution.actualMode,
          cwd,
          command: ['/abs/claude', '--flag']
        });
        expect(agentInv.args).toContain('/abs/claude');
        expect(agentInv.args).toContain('--flag');
        // No placeholder tokens survive into the final argv.
        expect(agentInv.args.every((a) => !a.includes('{{'))).toBe(true);
      }
    }
  });
});

describe('custom terminal resolution', () => {
  it('resolves custom terminals with tab support and command capability', () => {
    const catalog: TerminalCatalog = {
      platform: 'linux',
      customTerminals: {
        myterm: {
          executable: 'myterm',
          window_args: ['--cwd', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER],
          tab_args: ['--tab', '--cwd', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER]
        }
      }
    };
    const terminal = resolveTerminal('myterm', catalog);
    expect(terminal.source).toBe('custom');
    expect(terminal.supportsTab).toBe(true);
    expect(terminal.agentCapable).toBe(true);
    const inv = buildTerminalInvocation(terminal, { mode: 'tab', cwd: '/w', command: ['agent'] });
    expect(inv.args).toEqual(['--tab', '--cwd', '/w', 'agent']);
  });

  it('supports cwd_via_spawn custom terminals and terminal-only capable ones', () => {
    const catalog: TerminalCatalog = {
      platform: 'linux',
      customTerminals: {
        spawnterm: { executable: 'spawnterm', window_args: ['--here'], cwd_via_spawn: true }
      }
    };
    const terminal = resolveTerminal('spawnterm', catalog);
    expect(terminal.cwdViaSpawn).toBe(true);
    expect(terminal.agentCapable).toBe(false);
    const inv = buildTerminalInvocation(terminal, { mode: 'window', cwd: '/w', command: null });
    expect(inv.cwd).toBe('/w');
    expect(inv.args).toEqual(['--here']);
  });

  it('rejects a custom terminal that never delivers the working directory', () => {
    const catalog: TerminalCatalog = {
      platform: 'linux',
      customTerminals: { bad: { executable: 'bad', window_args: ['--no-cwd'] } }
    };
    expect(() => resolveTerminal('bad', catalog)).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Custom terminal does not deliver the working directory.' })
    );

    const tabMissing: TerminalCatalog = {
      platform: 'linux',
      customTerminals: {
        bad2: { executable: 'bad2', window_args: ['--cwd', CWD_PLACEHOLDER], tab_args: ['--tab'] }
      }
    };
    expect(() => resolveTerminal('bad2', tabMissing)).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR' })
    );
  });

  it('errors when asking a terminal-only custom terminal to run an agent', () => {
    const catalog: TerminalCatalog = {
      platform: 'linux',
      customTerminals: { spawnterm: { executable: 'spawnterm', window_args: ['--here'], cwd_via_spawn: true } }
    };
    const terminal = resolveTerminal('spawnterm', catalog);
    expect(() => buildTerminalInvocation(terminal, { mode: 'window', cwd: '/w', command: ['agent'] })).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Selected terminal cannot launch a coding agent.' })
    );
  });

  it('rejects unknown terminals and terminals from the wrong platform', () => {
    expect(() => resolveTerminal('nope', emptyCatalog('linux'))).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Unknown terminal.' })
    );
    // windows-terminal is not selectable on linux.
    expect(() => resolveTerminal('windows-terminal', emptyCatalog('linux'))).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Unknown terminal.' })
    );
  });
});

describe('default terminal selection', () => {
  it('prefers a lone custom terminal, then the first available builtin', () => {
    const soloCustom: TerminalCatalog = {
      platform: 'linux',
      customTerminals: { only: { executable: 'only', window_args: ['--cwd', CWD_PLACEHOLDER] } }
    };
    expect(defaultTerminalName(soloCustom, probe())).toBe('only');

    const linuxProbe = probe({ present: ['/usr/bin/konsole'], pathEnv: '/usr/bin' });
    expect(defaultTerminalName(emptyCatalog('linux'), linuxProbe)).toBe('konsole');

    // macOS: osascript is always present, but without the iTerm2 app bundle the
    // default falls through to the always-installed Terminal.app.
    const macNoIterm = probe({ platform: 'darwin', present: ['/usr/bin/osascript'], pathEnv: '/usr/bin' });
    expect(defaultTerminalName(emptyCatalog('darwin'), macNoIterm)).toBe('terminal-app');

    // With the iTerm2 app bundle present, iTerm2 is preferred (it is first in order).
    const macWithIterm = probe({
      platform: 'darwin',
      present: ['/usr/bin/osascript'],
      pathEnv: '/usr/bin',
      apps: ['/Applications/iTerm.app']
    });
    expect(defaultTerminalName(emptyCatalog('darwin'), macWithIterm)).toBe('iterm2');
  });

  it('throws when no builtin terminal executable is available', () => {
    expect(() => defaultTerminalName(emptyCatalog('linux'), probe({ present: [] }))).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'No default terminal is available on this platform.' })
    );
    // Unknown platform has no default order at all.
    expect(() => defaultTerminalName(emptyCatalog('aix' as NodeJS.Platform), probe())).toThrowError(
      expect.objectContaining({ message: 'No default terminal is available on this platform.' })
    );
  });
});

describe('terminal mode fallback', () => {
  it('falls back deterministically from tab to window when tabs are unsupported', () => {
    expect(resolveTerminalMode(true, 'tab')).toEqual({ requestedMode: 'tab', actualMode: 'tab', fallbackReason: null });
    expect(resolveTerminalMode(false, 'tab')).toEqual({
      requestedMode: 'tab',
      actualMode: 'window',
      fallbackReason: 'terminal-does-not-support-tab'
    });
    expect(resolveTerminalMode(false, 'window')).toEqual({
      requestedMode: 'window',
      actualMode: 'window',
      fallbackReason: null
    });
  });
});

describe('placeholder substitution safety', () => {
  it('passes paths with spaces, unicode, quotes, and shell metacharacters verbatim', () => {
    const nasty = '/tmp/a b/"q"/$(rm -rf)/世界/;&|';
    const out = substituteArgs(['--cwd', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER], {
      cwd: nasty,
      command: ['agent', '--x'],
      source: 'terminal:test'
    });
    expect(out).toEqual(['--cwd', nasty, 'agent', '--x']);
    // Embedded cwd placeholder substring is replaced without splitting.
    expect(substituteArgs([`--working-directory=${CWD_PLACEHOLDER}`], { cwd: nasty, command: null, source: 's' })).toEqual([
      `--working-directory=${nasty}`
    ]);
  });

  it('drops the command placeholder for terminal-only launches', () => {
    expect(substituteArgs(['--cwd', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER], { cwd: '/w', command: null, source: 's' })).toEqual([
      '--cwd',
      '/w'
    ]);
  });

  it('rejects unknown placeholders and embedded command placeholders', () => {
    expect(() => substituteArgs(['{{evil}}'], { cwd: '/w', command: null, source: 's' })).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Unknown placeholder in argument template.' })
    );
    expect(() => substituteArgs([`x${COMMAND_PLACEHOLDER}`], { cwd: '/w', command: ['a'], source: 's' })).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'The command placeholder must be a standalone argument.' })
    );
    // Whitespace inside the token is not the exact placeholder, so it fails closed.
    expect(() => substituteArgs(['{{ cwd }}'], { cwd: '/w', command: null, source: 's' })).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Unknown placeholder in argument template.' })
    );
  });
});

describe('Windows Terminal adapter safety', () => {
  it('uses -w -1 for a deterministic new window and keeps -w 0 nt for tabs', () => {
    const wt = resolveTerminal('windows-terminal', emptyCatalog('win32'));
    const windowInv = buildTerminalInvocation(wt, { mode: 'window', cwd: 'C:/w', command: null });
    expect(windowInv.args.slice(0, 2)).toEqual(['-w', '-1']);
    const tabInv = buildTerminalInvocation(wt, { mode: 'tab', cwd: 'C:/w', command: null });
    expect(tabInv.args.slice(0, 3)).toEqual(['-w', '0', 'nt']);
  });

  it('fails closed when a cwd or agent argument contains the wt command separator', () => {
    const wt = resolveTerminal('windows-terminal', emptyCatalog('win32'));
    expect(() => buildTerminalInvocation(wt, { mode: 'tab', cwd: 'C:/a;calc', command: null })).toThrowError(
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: 'A path or agent argument contains a character this terminal cannot safely receive.',
        details: expect.objectContaining({ terminal: 'windows-terminal', character: ';' })
      })
    );
    expect(() =>
      buildTerminalInvocation(wt, { mode: 'tab', cwd: 'C:/w', command: ['agent.exe', '--x;calc'] })
    ).toThrowError(
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: 'A path or agent argument contains a character this terminal cannot safely receive.',
        details: expect.objectContaining({ character: ';', value: '--x;calc' })
      })
    );
  });
});

describe('executable resolution requires launchable targets', () => {
  it('rejects a POSIX file without the execute bit and accepts one with it', () => {
    const files = new Map<string, number>([
      ['/usr/bin/plain', 0o644],
      ['/usr/bin/runnable', 0o755]
    ]);
    const statProbe = makeExecutableProbe(
      { platform: 'linux', homedir: '/h', env: { PATH: '/usr/bin' } },
      {
        isExecutableFile: (candidate) => {
          // Emulate the default probe's mode check against a fake stat table.
          const mode = files.get(candidate);
          return mode !== undefined && (mode & 0o111) !== 0;
        }
      }
    );
    expect(resolveExecutable('plain', statProbe)).toBeNull();
    expect(resolveExecutable('runnable', statProbe)).toBe('/usr/bin/runnable');
  });
});

describe('config-wide placeholder validation', () => {
  it('validates all terminal templates including the tab mode and malformed tokens', () => {
    // Valid window + tab templates pass.
    assertTerminalTemplatePlaceholders('ok', {
      executable: 't',
      window_args: ['--cwd', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER],
      tab_args: ['--tab', '--cwd', CWD_PLACEHOLDER, COMMAND_PLACEHOLDER]
    });
    // An unknown token only present in the tab template still fails closed.
    expect(() =>
      assertTerminalTemplatePlaceholders('bad-tab', {
        executable: 't',
        window_args: ['--cwd', CWD_PLACEHOLDER],
        tab_args: ['--tab', '{{evil}}']
      })
    ).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Unknown placeholder in argument template.' }));
    // An unterminated placeholder fails closed.
    expect(() =>
      assertTerminalTemplatePlaceholders('unterminated', { executable: 't', window_args: ['{{cwd'] })
    ).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Malformed placeholder in argument template.' }));
  });

  it('rejects any placeholder inside custom agent args', () => {
    assertAgentArgsHaveNoPlaceholders('ok', ['chat', '--model', 'x']);
    for (const arg of ['{{cwd}}', '{{evil}}', 'a{{b']) {
      expect(() => assertAgentArgsHaveNoPlaceholders('bad', [arg])).toThrowError(
        expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Coding agent arguments cannot contain placeholders.' })
      );
    }
  });
});
