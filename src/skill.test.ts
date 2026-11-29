import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { CliError } from './errors.js';
import * as shell from './shell.js';
import {
  buildInstallCommand,
  buildUpdateCommand,
  bundledSkillNames,
  DEFAULT_SKILL_AGENTS,
  defaultBundledSkillSource,
  defaultSkillsCliPath,
  installSkill,
  resolveSource,
  SKILL_COMMAND_TIMEOUT_MS,
  skillName,
  updateSkill
} from './skill.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkChangelogScript = path.join(repoRoot, 'scripts', 'check-changelog.mjs');
const syncSkillVersionScript = path.join(repoRoot, 'scripts', 'sync-skill-version.mjs');
const validateSkillScript = path.join(repoRoot, 'scripts', 'validate-skill.mjs');

async function writePackageJson(dir: string, value: Record<string, unknown>): Promise<string> {
  const file = path.join(dir, 'package.json');
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

describe('skill helpers', () => {
  it('resolves source from argument or bundled skill directory', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-pkg-'));
    await fs.mkdir(path.join(dir, 'skills', skillName()), { recursive: true });
    await fs.writeFile(path.join(dir, 'skills', skillName(), 'SKILL.md'), '# skill\n');
    const packageJsonPath = await writePackageJson(dir, {
      name: '@reunion-labs/chora'
    });

    expect(resolveSource(' explicit-source ', packageJsonPath)).toBe('explicit-source');
    expect(resolveSource(undefined, packageJsonPath)).toBe(path.join(dir, 'skills', skillName()));
    expect(resolveSource(undefined, undefined, 'custom-skill')).toBe(defaultBundledSkillSource());
    expect(defaultBundledSkillSource()).toBe(path.join(repoRoot, 'skills', skillName()));
    expect(defaultSkillsCliPath()).toBe(path.join(repoRoot, 'node_modules', 'skills', 'bin', 'cli.mjs'));
  });

  it.each(bundledSkillNames())('resolves an explicit local %s source even when the default bundle is missing', async (skill) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-explicit-skill-'));
    const source = path.join(dir, 'local-skill');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'SKILL.md'), `---\nname: ${skill}\n---\n`);
    const bundled = defaultBundledSkillSource(skill);
    const exists = fsSync.existsSync;
    const realpath = fsSync.realpathSync;
    const missing = (file: fsSync.PathLike) => String(file) === bundled || String(file).startsWith(`${bundled}${path.sep}`);
    const existsSpy = vi.spyOn(fsSync, 'existsSync').mockImplementation((file) => !missing(file) && exists(file));
    const realpathSpy = vi.spyOn(fsSync, 'realpathSync').mockImplementation(((file: fsSync.PathLike, options?: unknown) => {
      if (missing(file)) throw Object.assign(new Error('fixture bundled source missing'), { code: 'ENOENT' });
      return realpath(file, options as undefined);
    }) as typeof fsSync.realpathSync);
    try {
      expect(resolveSource(` ${source} `, undefined, skill)).toBe(source);
      const runner = vi.fn(() => ({ stdout: 'installed explicit source', stderr: '', status: 0 }));
      expect(await installSkill({ source, skill, scope: 'project', run: runner })).toMatchObject({ source, installed: true });
      expect(runner).toHaveBeenCalledWith(process.execPath, expect.arrayContaining(['add', source, '--skill', skill]), expect.any(Object));
      expect(() => resolveSource(undefined, undefined, skill)).toThrow(`Bundled ${skill} skill is missing`);
      expect(realpathSpy.mock.calls.some(([file]) => String(file) === bundled)).toBe(false);
    } finally {
      realpathSpy.mockRestore();
      existsSpy.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('throws when the bundled source is missing and no source argument is provided', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-pkg-'));
    const packageJsonPath = await writePackageJson(dir, { name: '@reunion-labs/chora' });

    expect(() => resolveSource(undefined, packageJsonPath)).toThrow(CliError);
    try {
      resolveSource(undefined, packageJsonPath);
    } catch (error) {
      expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3 });
    }
  });

  it('builds install command and supports dry-run', async () => {
    expect(
      buildInstallCommand({
        source: '/pkg/skills/chora',
        skill: skillName(),
        skillsCliPath: '/pkg/node_modules/skills/bin/cli.mjs',
        nodePath: '/node'
      })
    ).toEqual([
      '/node',
      '/pkg/node_modules/skills/bin/cli.mjs',
      'add',
      '/pkg/skills/chora',
      '--skill',
      skillName(),
      '--agent',
      ...DEFAULT_SKILL_AGENTS,
      '--yes',
      '--global'
    ]);
    expect(
      buildInstallCommand({
        source: '/pkg/skills/chora',
        skill: 'custom',
        agents: ['codex'],
        scope: 'project',
        skillsCliPath: '/pkg/node_modules/skills/bin/cli.mjs',
        nodePath: '/node'
      })
    ).toEqual([
      '/node',
      '/pkg/node_modules/skills/bin/cli.mjs',
      'add',
      '/pkg/skills/chora',
      '--skill',
      'custom',
      '--agent',
      'codex',
      '--yes'
    ]);

    const result = await installSkill({
      source: '/pkg/skills/chora',
      dryRun: true
    });
    expect(result).toMatchObject({
      dryRun: true,
      installed: false,
      source: '/pkg/skills/chora',
      skill: skillName()
    });
  });

  it('installs through the skills CLI and surfaces failures', async () => {
    let installOptions: shell.RunOptions | undefined;
    const success = await installSkill({
      source: '/pkg/skills/chora',
      timeoutMs: 4242,
      run: (_command, _args, options) => {
        installOptions = options;
        return { stdout: 'installed', stderr: '', status: 0 };
      }
    });
    expect(success).toMatchObject({ installed: true, stdout: 'installed' });
    expect(installOptions).toMatchObject({ timeoutMs: 4242 });

    await expect(
      installSkill({
        source: '/pkg/skills/chora',
        run: () => ({ stdout: '', stderr: 'auth required', status: 1 })
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1 });
  });

  it('uses the default local skills CLI, bundled source, shell runner, and hard timeout when options are omitted', async () => {
    const runSpy = vi.spyOn(shell, 'run').mockReturnValue({ stdout: 'installed', stderr: '', status: 0 });
    const result = await installSkill();
    expect(result.installed).toBe(true);
    expect(runSpy).toHaveBeenCalledWith(
      process.execPath,
      [
        defaultSkillsCliPath(),
        'add',
        defaultBundledSkillSource(),
        '--skill',
        skillName(),
        '--agent',
        ...DEFAULT_SKILL_AGENTS,
        '--yes',
        '--global'
      ],
      expect.objectContaining({
        allowFailure: true,
        timeoutMs: SKILL_COMMAND_TIMEOUT_MS
      })
    );
    runSpy.mockRestore();
  });

  it('builds the update command and supports dry-run with the default skill name', async () => {
    expect(
      buildUpdateCommand({
        source: '/pkg/skills/chora',
        skill: skillName(),
        agents: [...DEFAULT_SKILL_AGENTS],
        skillsCliPath: '/pkg/node_modules/skills/bin/cli.mjs',
        nodePath: '/node'
      })
    ).toEqual([
      '/node',
      '/pkg/node_modules/skills/bin/cli.mjs',
      'add',
      '/pkg/skills/chora',
      '--skill',
      skillName(),
      '--agent',
      ...DEFAULT_SKILL_AGENTS,
      '--yes',
      '--global'
    ]);
    expect(
      buildUpdateCommand({
        skill: skillName(),
        skillsCliPath: '/pkg/node_modules/skills/bin/cli.mjs',
        nodePath: '/node'
      }).slice(0, 4)
    ).toEqual(['/node', '/pkg/node_modules/skills/bin/cli.mjs', 'add', defaultBundledSkillSource()]);
    expect(
      buildUpdateCommand({
        source: 'owner/repo/skills/custom',
        skill: skillName(),
        scope: 'project',
        skillsCliPath: '/pkg/node_modules/skills/bin/cli.mjs',
        nodePath: '/node'
      })
    ).toEqual([
      '/node',
      '/pkg/node_modules/skills/bin/cli.mjs',
      'add',
      'owner/repo/skills/custom',
      '--skill',
      skillName(),
      '--yes',
    ]);

    const runSpy = vi.spyOn(shell, 'run');
    const result = await updateSkill({ dryRun: true });
    expect(result).toMatchObject({
      dryRun: true,
      updated: false,
      skill: skillName(),
      command: [
        process.execPath,
        defaultSkillsCliPath(),
        'add',
        defaultBundledSkillSource(),
        '--skill',
        skillName(),
        '--agent',
        ...DEFAULT_SKILL_AGENTS,
        '--yes',
        '--global'
      ]
    });
    expect(runSpy).not.toHaveBeenCalled();
    runSpy.mockRestore();
  });

  it('resolves named skill updates from the global skills lock', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-home-'));
    vi.stubEnv('HOME', home);
    try {
      const lockDir = path.join(home, '.agents');
      await fs.mkdir(lockDir, { recursive: true });
      await fs.writeFile(
        path.join(lockDir, '.skill-lock.json'),
        JSON.stringify(
          {
            version: 3,
            skills: {
              'other-skill': {
                source: 'owner/repo',
                sourceType: 'github',
                sourceUrl: 'https://github.com/owner/repo.git',
                skillPath: 'skills/other-skill/SKILL.md',
                ref: 'release'
              }
            }
          },
          null,
          2
        )
      );

      const result = await updateSkill({ skill: 'other-skill', dryRun: true });
      expect(result).toMatchObject({
        dryRun: true,
        updated: false,
        skill: 'other-skill',
        command: [
          process.execPath,
          defaultSkillsCliPath(),
          'add',
          'owner/repo/skills/other-skill#release',
          '--skill',
          'other-skill',
          '--yes',
          '--global'
        ]
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('resolves global lock source fallback forms for named updates', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-home-'));
    vi.stubEnv('HOME', home);
    try {
      const lockDir = path.join(home, '.agents');
      await fs.mkdir(lockDir, { recursive: true });
      await fs.writeFile(
        path.join(lockDir, '.skill-lock.json'),
        JSON.stringify(
          {
            version: 3,
            skills: {
              'root-skill': {
                source: 'owner/root-repo',
                sourceType: 'github',
                skillPath: 'SKILL.md',
                ref: 'main'
              },
              'url-skill': {
                sourceType: 'zip',
                sourceUrl: 'https://example.com/url-skill.zip',
                ref: 'v1'
              },
              'source-skill': {
                source: 'owner/source-repo',
                sourceType: 'github',
                ref: 'dev'
              },
              'source-no-type': {
                source: 'owner/no-type-repo'
              },
              'trailing-skill': {
                source: 'owner/trailing-repo',
                sourceType: 'github',
                skillPath: 'skills/trailing-skill/'
              }
            }
          },
          null,
          2
        )
      );

      await expect(updateSkill({ skill: 'root-skill', dryRun: true })).resolves.toMatchObject({
        command: [
          process.execPath,
          defaultSkillsCliPath(),
          'add',
          'owner/root-repo#main',
          '--skill',
          'root-skill',
          '--yes',
          '--global'
        ]
      });
      await expect(updateSkill({ skill: 'url-skill', dryRun: true })).resolves.toMatchObject({
        command: [
          process.execPath,
          defaultSkillsCliPath(),
          'add',
          'https://example.com/url-skill.zip#v1',
          '--skill',
          'url-skill',
          '--yes',
          '--global'
        ]
      });
      await expect(updateSkill({ skill: 'source-skill', dryRun: true })).resolves.toMatchObject({
        command: [
          process.execPath,
          defaultSkillsCliPath(),
          'add',
          'owner/source-repo#dev',
          '--skill',
          'source-skill',
          '--yes',
          '--global'
        ]
      });
      await expect(updateSkill({ skill: 'source-no-type', dryRun: true })).resolves.toMatchObject({
        command: [
          process.execPath,
          defaultSkillsCliPath(),
          'add',
          'owner/no-type-repo',
          '--skill',
          'source-no-type',
          '--yes',
          '--global'
        ]
      });
      await expect(updateSkill({ skill: 'trailing-skill', dryRun: true })).resolves.toMatchObject({
        command: [
          process.execPath,
          defaultSkillsCliPath(),
          'add',
          'owner/trailing-repo/skills/trailing-skill',
          '--skill',
          'trailing-skill',
          '--yes',
          '--global'
        ]
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('updates the default skill and surfaces failures', async () => {
    let updateOptions: shell.RunOptions | undefined;
    const success = await updateSkill({
      timeoutMs: 4242,
      run: (_command, _args, options) => {
        updateOptions = options;
        return { stdout: 'updated', stderr: '', status: 0 };
      }
    });
    expect(success).toMatchObject({ skill: skillName(), updated: true, stdout: 'updated' });
    expect(updateOptions).toMatchObject({ timeoutMs: 4242 });

    let captured: CliError | undefined;
    try {
      await updateSkill({
        run: () => ({ stdout: '', stderr: 'not installed', status: 1 })
      });
    } catch (error) {
      captured = error as CliError;
    }
    expect(captured).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1 });
    expect(captured?.hint).toContain('chora skill install <source>');
    expect(captured?.hint).toContain('chora skill update`');
    expect(captured?.hint).not.toContain('--skill');
  });

  it('rejects named updates when the skill is not in the skills lock', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-home-'));
    vi.stubEnv('HOME', home);
    try {
      await updateSkill({
        skill: 'other-skill',
        dryRun: true
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1 });
      expect((error as CliError).message).toContain('No installed skill matched');
      expect((error as CliError).details).toMatchObject({
        skill: 'other-skill',
        scope: 'global',
        lockPath: path.join(home, '.agents', '.skill-lock.json')
      });
      return;
    } finally {
      vi.unstubAllEnvs();
    }
    throw new Error('Expected updateSkill to reject');
  });

  it('rejects named updates when the global skills lock has no skills object', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-home-'));
    vi.stubEnv('HOME', home);
    try {
      const lockDir = path.join(home, '.agents');
      await fs.mkdir(lockDir, { recursive: true });
      await fs.writeFile(path.join(lockDir, '.skill-lock.json'), JSON.stringify({ version: 3 }));
      await updateSkill({
        skill: 'other-skill',
        dryRun: true
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1 });
      expect((error as CliError).message).toContain('No installed skill matched');
      return;
    } finally {
      vi.unstubAllEnvs();
    }
    throw new Error('Expected updateSkill to reject');
  });

  it('rejects named updates when the global skills lock has an invalid skills object', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-home-'));
    vi.stubEnv('HOME', home);
    try {
      const lockDir = path.join(home, '.agents');
      await fs.mkdir(lockDir, { recursive: true });
      await fs.writeFile(path.join(lockDir, '.skill-lock.json'), JSON.stringify({ version: 3, skills: 'bad' }));
      await updateSkill({
        skill: 'other-skill',
        dryRun: true
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1 });
      expect((error as CliError).message).toContain('No installed skill matched');
      return;
    } finally {
      vi.unstubAllEnvs();
    }
    throw new Error('Expected updateSkill to reject');
  });

  it('resolves named project updates from the project skills lock', async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-project-'));
    const originalCwd = process.cwd();
    try {
      process.chdir(project);
      await fs.writeFile(
        path.join(project, 'skills-lock.json'),
        JSON.stringify({
          version: 1,
          skills: {
            'other-skill': {
              source: 'owner/project-repo',
              sourceType: 'github',
              ref: 'project-ref',
              computedHash: 'abc123'
            }
          }
        })
      );
      await expect(updateSkill({ skill: 'other-skill', scope: 'project', dryRun: true })).resolves.toMatchObject({
        command: [
          process.execPath,
          defaultSkillsCliPath(),
          'add',
          'owner/project-repo#project-ref',
          '--skill',
          'other-skill',
          '--yes'
        ]
      });
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('includes project scope in the missing project lock update hint', async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-project-'));
    const originalCwd = process.cwd();
    try {
      process.chdir(project);
      await updateSkill({
        skill: 'other-skill',
        scope: 'project',
        dryRun: true
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1 });
      expect((error as CliError).hint).toContain('chora skill update other-skill --project');
      return;
    } finally {
      process.chdir(originalCwd);
    }
    throw new Error('Expected updateSkill to reject');
  });

  it('rejects project lock entries without an updateable source', async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-project-'));
    const realProject = await fs.realpath(project);
    const originalCwd = process.cwd();
    try {
      process.chdir(project);
      await fs.writeFile(
        path.join(project, 'skills-lock.json'),
        JSON.stringify({
          version: 1,
          skills: {
            'other-skill': {
              source: '/local/skill',
              sourceType: 'local',
              computedHash: 'abc123'
            }
          }
        })
      );
      await updateSkill({
        skill: 'other-skill',
        scope: 'project',
        dryRun: true
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1 });
      expect((error as CliError).message).toContain('cannot be updated automatically');
      expect((error as CliError).details).toMatchObject({
        skill: 'other-skill',
        scope: 'project',
        lockPath: path.join(realProject, 'skills-lock.json')
      });
      return;
    } finally {
      process.chdir(originalCwd);
    }
    throw new Error('Expected updateSkill to reject');
  });

  it('rejects project node_modules lock entries without an updateable source', async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-project-'));
    const originalCwd = process.cwd();
    try {
      process.chdir(project);
      await fs.writeFile(
        path.join(project, 'skills-lock.json'),
        JSON.stringify({
          version: 1,
          skills: {
            'other-skill': {
              source: 'workspace-package',
              sourceType: 'node_modules',
              computedHash: 'abc123'
            }
          }
        })
      );
      await updateSkill({
        skill: 'other-skill',
        scope: 'project',
        dryRun: true
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1 });
      expect((error as CliError).message).toContain('cannot be updated automatically');
      return;
    } finally {
      process.chdir(originalCwd);
    }
    throw new Error('Expected updateSkill to reject');
  });

  it('rejects project lock entries that omit source', async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-project-'));
    const originalCwd = process.cwd();
    try {
      process.chdir(project);
      await fs.writeFile(
        path.join(project, 'skills-lock.json'),
        JSON.stringify({
          version: 1,
          skills: {
            'other-skill': {
              sourceType: 'github',
              computedHash: 'abc123'
            }
          }
        })
      );
      await updateSkill({
        skill: 'other-skill',
        scope: 'project',
        dryRun: true
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1 });
      expect((error as CliError).message).toContain('cannot be updated automatically');
      return;
    } finally {
      process.chdir(originalCwd);
    }
    throw new Error('Expected updateSkill to reject');
  });

  it('rejects global lock entries without an updateable source', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-home-'));
    vi.stubEnv('HOME', home);
    try {
      const lockDir = path.join(home, '.agents');
      await fs.mkdir(lockDir, { recursive: true });
      await fs.writeFile(
        path.join(lockDir, '.skill-lock.json'),
        JSON.stringify({
          version: 3,
          skills: {
            'other-skill': {
              sourceType: 'github'
            }
          }
        })
      );
      await updateSkill({
        skill: 'other-skill',
        dryRun: true
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1 });
      expect((error as CliError).message).toContain('cannot be updated automatically');
      return;
    } finally {
      vi.unstubAllEnvs();
    }
    throw new Error('Expected updateSkill to reject');
  });

  it('tailors the update failure hint to a named skill', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-home-'));
    vi.stubEnv('HOME', home);
    let captured: CliError | undefined;
    try {
      const lockDir = path.join(home, '.agents');
      await fs.mkdir(lockDir, { recursive: true });
      await fs.writeFile(
        path.join(lockDir, '.skill-lock.json'),
        JSON.stringify({
          version: 3,
          skills: {
            'other-skill': {
              source: 'owner/repo',
              sourceType: 'github',
              skillPath: 'skills/other-skill/SKILL.md'
            }
          }
        })
      );
      await updateSkill({
        skill: 'other-skill',
        run: () => ({ stdout: '', stderr: 'boom', status: 1 })
      });
    } catch (error) {
      captured = error as CliError;
    } finally {
      vi.unstubAllEnvs();
    }
    expect(captured?.hint).toContain('--skill other-skill');
    expect(captured?.hint).toContain('chora skill update other-skill');
  });

  it('tailors the install failure hint to a named skill', async () => {
    let captured: CliError | undefined;
    try {
      await installSkill({
        source: '/pkg/skills/chora',
        skill: 'other-skill',
        run: () => ({ stdout: '', stderr: 'boom', status: 1 })
      });
    } catch (error) {
      captured = error as CliError;
    }
    expect(captured?.hint).toContain('--skill other-skill');
  });

  it('uses the default local skills CLI, shell runner, and hard timeout for updates when options are omitted', async () => {
    const runSpy = vi.spyOn(shell, 'run').mockReturnValue({ stdout: 'updated', stderr: '', status: 0 });
    const result = await updateSkill();
    expect(result.updated).toBe(true);
    expect(runSpy).toHaveBeenCalledWith(
      process.execPath,
      [
        defaultSkillsCliPath(),
        'add',
        defaultBundledSkillSource(),
        '--skill',
        skillName(),
        '--agent',
        ...DEFAULT_SKILL_AGENTS,
        '--yes',
        '--global'
      ],
      expect.objectContaining({
        allowFailure: true,
        timeoutMs: SKILL_COMMAND_TIMEOUT_MS
      })
    );
    runSpy.mockRestore();
  });

  it('rejects an empty explicit agent list', () => {
    expect(() =>
      buildInstallCommand({
        source: '/pkg/skills/chora',
        skill: skillName(),
        agents: ['   '],
        skillsCliPath: '/pkg/node_modules/skills/bin/cli.mjs',
        nodePath: '/node'
      })
    ).toThrow(CliError);
  });
});

describe('sync-skill-version script', () => {
  async function makeFixture(initialPkgVersion: string, initialSkillFrontmatter: string) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-sync-'));
    const packageJsonPath = path.join(dir, 'package.json');
    const skillFile = path.join(dir, 'SKILL.md');
    await fs.writeFile(packageJsonPath, `${JSON.stringify({ version: initialPkgVersion }, null, 2)}\n`);
    const skillBody = '\n\n# Body\n\nSkill body content here.\n';
    await fs.writeFile(skillFile, `---\n${initialSkillFrontmatter}\n---${skillBody}`);
    return { dir, packageJsonPath, skillFile, skillBody };
  }

  function runSync(args: string[]) {
    return spawnSync(process.execPath, [syncSkillVersionScript, ...args], {
      cwd: repoRoot,
      encoding: 'utf8'
    });
  }

  it.each(['--check', '--dry-run', 'apply'])('applies %s consistently to the default bundled skill file', async (mode) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-sync-'));
    await fs.mkdir(path.join(root, 'scripts'));
    await fs.copyFile(syncSkillVersionScript, path.join(root, 'scripts', 'sync-skill-version.mjs'));
    await fs.symlink(path.join(repoRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    await writePackageJson(root, { version: '9.8.7', bin: { 'chora': 'dist/launcher.js' } });
    const file = path.join(root, 'skills/chora/SKILL.md');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const before = `---\nname: chora\ndescription: A fixture skill with enough descriptive content.\nmetadata:\n  version: "1.2.3"\n---\n\n# Preserved body\n`;
    await fs.writeFile(file, before);
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'sync-skill-version.mjs'), ...(mode === 'apply' ? [] : [mode])], { cwd: root, encoding: 'utf8' });
    expect(result.status).toBe(mode === '--check' ? 1 : 0);
    expect(`${result.stdout}${result.stderr}`.split('\n').filter(Boolean)).toHaveLength(1);
    const after = await fs.readFile(file, 'utf8');
    if (mode === 'apply') {
      expect(after).toContain('version: "9.8.7"');
      expect(after).toContain('# Preserved body');
    } else {
      expect(after).toBe(before);
    }
  });

  it('reports already-in-sync when versions match', async () => {
    const { packageJsonPath, skillFile } = await makeFixture(
      '1.2.3',
      'name: example\ndescription: An example skill description that is long enough.\nmetadata:\n  version: "1.2.3"'
    );
    const result = runSync(['--check', '--package-json', packageJsonPath, '--skill-file', skillFile]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('already matches');
  });

  it('exits with code 1 in --check mode when versions diverge', async () => {
    const { packageJsonPath, skillFile } = await makeFixture(
      '2.0.0',
      'name: example\ndescription: An example skill description that is long enough.\nmetadata:\n  version: "1.2.3"'
    );
    const result = runSync(['--check', '--package-json', packageJsonPath, '--skill-file', skillFile]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('does not match');
    expect(result.stderr).toContain('pnpm sync:skill-version');
  });

  it('writes the new version in place and preserves description on a single line', async () => {
    const longDescription = 'A long single-line description '.repeat(10).trim();
    const { packageJsonPath, skillFile, skillBody } = await makeFixture(
      '2.0.0',
      `name: example\ndescription: ${longDescription}\nmetadata:\n  version: "1.2.3"`
    );
    const result = runSync(['--package-json', packageJsonPath, '--skill-file', skillFile]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('updated 1.2.3 -> 2.0.0');

    const updated = (await fs.readFile(skillFile, 'utf8')).split('\n');
    expect(updated).toContain(`description: ${longDescription}`);
    expect(updated).toContain('  version: "2.0.0"');
    expect(updated.join('\n')).toContain(skillBody);
  });

  it('inserts metadata.version when missing', async () => {
    const { packageJsonPath, skillFile } = await makeFixture(
      '3.4.5',
      'name: example\ndescription: An example skill description that is long enough.'
    );
    const result = runSync(['--package-json', packageJsonPath, '--skill-file', skillFile]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('<unset> -> 3.4.5');
    const updated = await fs.readFile(skillFile, 'utf8');
    expect(updated).toMatch(/metadata:\n {2}version: "3\.4\.5"/);
  });

  it('does not write the file in --dry-run mode', async () => {
    const { packageJsonPath, skillFile } = await makeFixture(
      '2.0.0',
      'name: example\ndescription: An example skill description that is long enough.\nmetadata:\n  version: "1.2.3"'
    );
    const before = await fs.readFile(skillFile, 'utf8');
    const result = runSync(['--dry-run', '--package-json', packageJsonPath, '--skill-file', skillFile]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('would update');
    expect(await fs.readFile(skillFile, 'utf8')).toBe(before);
  });

  it('rejects unknown arguments', async () => {
    const result = runSync(['--what-is-this']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unknown argument: --what-is-this');
  });

  it('rejects missing frontmatter', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-sync-'));
    const packageJsonPath = path.join(dir, 'package.json');
    const skillFile = path.join(dir, 'SKILL.md');
    await fs.writeFile(packageJsonPath, `${JSON.stringify({ version: '1.0.0' }, null, 2)}\n`);
    await fs.writeFile(skillFile, '# No frontmatter\n');
    const result = runSync(['--package-json', packageJsonPath, '--skill-file', skillFile]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('must start with YAML frontmatter');
  });

  it('rejects when metadata.version is a non-scalar (list/map)', async () => {
    const { packageJsonPath, skillFile } = await makeFixture(
      '1.0.0',
      'name: example\ndescription: An example skill description that is long enough.\nmetadata:\n  version:\n    - 1\n    - 2'
    );
    const result = runSync(['--package-json', packageJsonPath, '--skill-file', skillFile]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('must be a scalar string');
  });

  it('rejects when metadata is not a mapping', async () => {
    const { packageJsonPath, skillFile } = await makeFixture(
      '1.0.0',
      'name: example\ndescription: An example skill description that is long enough.\nmetadata: just-a-string'
    );
    const result = runSync(['--package-json', packageJsonPath, '--skill-file', skillFile]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('metadata must be a mapping');
  });

  it('rejects an invalid package.json version', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-sync-'));
    const packageJsonPath = path.join(dir, 'package.json');
    const skillFile = path.join(dir, 'SKILL.md');
    await fs.writeFile(packageJsonPath, `${JSON.stringify({ version: '' }, null, 2)}\n`);
    await fs.writeFile(
      skillFile,
      '---\nname: example\ndescription: An example skill description that is long enough.\n---\n\nBody.\n'
    );
    const result = runSync(['--package-json', packageJsonPath, '--skill-file', skillFile]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('must be a non-empty string');
  });

  it('wires the npm `version` lifecycle to sync and stage SKILL.md', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
    const versionScript = pkg.scripts?.version;
    expect(versionScript).toEqual(expect.any(String));
    expect(versionScript).toContain('sync:skill-version');
    expect(versionScript).toContain('changelog:check');
    expect(versionScript).toContain('git add skills CHANGELOG.md');
  });
});

describe('check-changelog script', () => {
  function runChangelog(args: string[]) {
    return spawnSync(process.execPath, [checkChangelogScript, ...args], {
      cwd: repoRoot,
      encoding: 'utf8'
    });
  }

  async function makeFixture(version: string, changelog: string) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-changelog-check-'));
    const packageJsonPath = path.join(dir, 'package.json');
    const changelogPath = path.join(dir, 'CHANGELOG.md');
    await fs.writeFile(packageJsonPath, `${JSON.stringify({ version }, null, 2)}\n`);
    await fs.writeFile(changelogPath, changelog);
    return { packageJsonPath, changelogPath };
  }

  it('passes when CHANGELOG.md has a section for package.json version', async () => {
    const { packageJsonPath, changelogPath } = await makeFixture(
      '1.2.3',
      '# Changelog\n\n## 1.2.3\n\n- Released.\n'
    );
    const result = runChangelog(['--package-json', packageJsonPath, '--changelog', changelogPath]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('changelog:check passed for 1.2.3');
  });

  it('fails when the current package version is missing from CHANGELOG.md', async () => {
    const { packageJsonPath, changelogPath } = await makeFixture(
      '2.0.0',
      '# Changelog\n\n## 1.9.9\n\n- Previous release.\n'
    );
    const result = runChangelog(['--package-json', packageJsonPath, '--changelog', changelogPath]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('missing a section for package.json version 2.0.0');
  });
});

describe('validate-skill metadata.version check', () => {
  function runValidate(skillDir: string, env?: Record<string, string>) {
    return spawnSync(process.execPath, [validateSkillScript, skillDir], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, ...(env || {}) }
    });
  }

  async function setupSkillDir(frontmatter: string) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-validate-'));
    const skillDir = path.join(dir, 'chora');
    await fs.mkdir(path.join(skillDir, 'agents'), { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      `---\n${frontmatter}\n---\n\nBody content with sufficient length.\n`
    );
    await fs.writeFile(
      path.join(skillDir, 'agents', 'openai.yaml'),
      'interface:\n  display_name: Example\n  short_description: ' +
        'An example skill that mentions $chora in its prompt for validation.\n' +
        '  default_prompt: |\n    Hello $chora.\n'
    );
    return skillDir;
  }

  it('fails when metadata is missing', async () => {
    const skillDir = await setupSkillDir(
      'name: chora\ndescription: An example skill description that is long enough to pass validation.'
    );
    const result = runValidate(skillDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('must define metadata.version');
  });

  it('fails when metadata.version mismatches package.json', async () => {
    const skillDir = await setupSkillDir(
      'name: chora\ndescription: An example skill description that is long enough to pass validation.\nmetadata:\n  version: "0.0.0"'
    );
    const result = runValidate(skillDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('does not match package.json');
  });

  it('fails when frontmatter contains an unexpected key', async () => {
    const skillDir = await setupSkillDir(
      'name: chora\ndescription: An example skill description that is long enough to pass validation.\nmetadata:\n  version: "0.6.1"\nextra: nope'
    );
    const result = runValidate(skillDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Found extra: extra');
  });

  it('fails when metadata.version is not a string', async () => {
    const skillDir = await setupSkillDir(
      'name: chora\ndescription: An example skill description that is long enough to pass validation.\nmetadata:\n  version: 123'
    );
    const result = runValidate(skillDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('metadata.version must be a non-empty string');
  });

  it('fails when metadata is not a mapping', async () => {
    const skillDir = await setupSkillDir(
      'name: chora\ndescription: An example skill description that is long enough to pass validation.\nmetadata: just-a-string'
    );
    const result = runValidate(skillDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('metadata must be a mapping');
  });
});
