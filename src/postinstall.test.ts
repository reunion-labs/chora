import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceScript = path.join(repoRoot, 'scripts', 'postinstall.mjs');
const sourceBundledSkill = path.join(repoRoot, 'skills', 'chora');
const packagedSkillsCli = path.join(repoRoot, 'node_modules', 'skills', 'bin', 'cli.mjs');
const packagedSkillsJson = path.join(repoRoot, 'node_modules', 'skills', 'package.json');

type FixtureInstall = 'mock' | 'packaged-skills-cli';

interface Fixture {
  root: string;
  home: string;
  claudeHome: string;
  agentRoot: string;
  script: string;
  installLog: string;
  bundledSkill: string;
  universalTarget: string;
  claudeTarget: string;
}

interface InstallCall {
  args: unknown[];
  home: string | undefined;
  claudeConfigDir: string | undefined;
  agentRoot: string | undefined;
  upstreamStatus?: number | null;
  upstreamStdout?: string;
  upstreamStderr?: string;
}

function mockInstallModule(): string {
  return `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bundledSkill = fileURLToPath(new URL('../skills/chora/', import.meta.url));

export async function installSkill(...args) {
  fs.appendFileSync(
    process.env.POSTINSTALL_TEST_LOG,
    JSON.stringify({
      args,
      home: process.env.HOME,
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
      agentRoot: process.env.CHORA_ROOT
    }) + '\\n'
  );
  const mode = process.env.POSTINSTALL_TEST_MODE || 'success';
  if (mode === 'throw') {
    const error = new Error('synthetic install failure');
    error.hint = 'synthetic recovery hint';
    throw error;
  }

  const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude');
  const targets = [
    path.join(process.env.HOME, '.agents', 'skills', 'chora'),
    path.join(claudeHome, 'skills', 'chora')
  ];
  for (const target of targets) {
    fs.cpSync(bundledSkill, target, { recursive: true, force: true });
  }
  if (mode === 'missing') {
    fs.rmSync(path.join(targets[0], 'references', 'acceptance.md'));
  }
  if (mode === 'stale') {
    fs.writeFileSync(path.join(targets[1], 'SKILL.md'), '# stale chora skill\\n');
  }
  return { skill: 'chora' };
}
`;
}

function packagedSkillsInstallModule(bundledSkill: string): string {
  return `import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

export async function installSkill(...args) {
  const upstream = spawnSync(
    process.execPath,
    [
      ${JSON.stringify(packagedSkillsCli)},
      'add',
      ${JSON.stringify(bundledSkill)},
      '--skill',
      'chora',
      '--agent',
      'codex',
      'cursor',
      'claude-code',
      '--yes',
      '--global'
    ],
    { encoding: 'utf8', env: process.env }
  );
  fs.appendFileSync(
    process.env.POSTINSTALL_TEST_LOG,
    JSON.stringify({
      args,
      home: process.env.HOME,
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
      agentRoot: process.env.CHORA_ROOT,
      upstreamStatus: upstream.status,
      upstreamStdout: upstream.stdout,
      upstreamStderr: upstream.stderr
    }) + '\\n'
  );
  if (upstream.status !== 0) {
    throw new Error('packaged skills CLI unexpectedly returned a non-zero status: ' + upstream.status);
  }
  return { skill: 'chora' };
}
`;
}

async function makeFixture(install: FixtureInstall = 'mock'): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-postinstall-'));
  const home = path.join(root, 'home');
  const claudeHome = path.join(home, '.claude');
  const agentRoot = path.join(root, 'agent-root');
  const script = path.join(root, 'scripts', 'postinstall.mjs');
  const installLog = path.join(root, 'install-calls.ndjson');
  const bundledSkill = path.join(root, 'skills', 'chora');
  const universalTarget = path.join(home, '.agents', 'skills', 'chora');
  const claudeTarget = path.join(claudeHome, 'skills', 'chora');

  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.mkdir(path.join(root, 'dist'), { recursive: true });
  await fs.mkdir(path.join(root, 'tmp'), { recursive: true });
  await fs.mkdir(path.join(root, 'cache'), { recursive: true });
  await fs.mkdir(path.join(root, 'config'), { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await fs.copyFile(sourceScript, script);
  await fs.cp(sourceBundledSkill, bundledSkill, { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
  await fs.writeFile(
    path.join(root, 'dist', 'skill.js'),
    install === 'mock' ? mockInstallModule() : packagedSkillsInstallModule(bundledSkill)
  );
  // The real distribution context and identity modules, compiled, so the script
  // reads the name, prefixes and package root exactly as an installed package does.
  for (const module of ['distribution', 'identity', 'postinstall']) {
    const source = await fs.readFile(path.join(repoRoot, 'src', `${module}.ts`), 'utf8');
    const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
    await fs.writeFile(path.join(root, 'dist', `${module}.js`), compiled);
  }
  await fs.writeFile(path.join(root, 'dist', 'update-store.js'), `import fs from 'node:fs';
export function initializeUpdateInstallation(...args) {
  fs.appendFileSync(process.env.POSTINSTALL_TEST_UPDATE_LOG, JSON.stringify({ operation: 'initialize', args }) + '\\n');
}
export function registerManagedSkill(...args) {
  fs.appendFileSync(process.env.POSTINSTALL_TEST_UPDATE_LOG, JSON.stringify({ operation: 'register', args }) + '\\n');
}
`);

  return {
    root,
    home,
    claudeHome,
    agentRoot,
    script,
    installLog,
    bundledSkill,
    universalTarget,
    claudeTarget
  };
}

function runPostinstall(
  fixture: Fixture,
  overrides: Record<string, string | undefined> = {}
): SpawnSyncReturns<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    CLAUDE_CONFIG_DIR: fixture.claudeHome,
    CHORA_ROOT: fixture.agentRoot,
    POSTINSTALL_TEST_LOG: fixture.installLog,
    POSTINSTALL_TEST_UPDATE_LOG: path.join(fixture.root, 'update-calls.ndjson'),
    TMPDIR: path.join(fixture.root, 'tmp'),
    XDG_CACHE_HOME: path.join(fixture.root, 'cache'),
    XDG_CONFIG_HOME: path.join(fixture.root, 'config'),
    NODE_COMPILE_CACHE: path.join(fixture.root, 'node-compile-cache')
  };
  delete env.npm_config_global;
  delete env.CHORA_SKIP_AUTO_SKILL_INSTALL;
  delete env.POSTINSTALL_TEST_MODE;
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[name];
    } else {
      env[name] = value;
    }
  }
  return spawnSync(process.execPath, [fixture.script], {
    cwd: fixture.root,
    encoding: 'utf8',
    env
  });
}

async function readInstallCalls(fixture: Fixture): Promise<InstallCall[]> {
  try {
    const content = await fs.readFile(fixture.installLog, 'utf8');
    return content
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as InstallCall);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

async function listRelativeFiles(root: string, relative = ''): Promise<string[]> {
  const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const entryRelative = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listRelativeFiles(root, entryRelative)));
    } else if (entry.isFile()) {
      files.push(entryRelative);
    }
  }
  return files.sort();
}

async function skillSnapshot(root: string): Promise<Record<string, string>> {
  const files = await listRelativeFiles(root);
  return Object.fromEntries(
    await Promise.all(
      files.map(async (relative) => [relative, (await fs.readFile(path.join(root, relative))).toString('base64')])
    )
  );
}

describe('npm postinstall bundled skill installation', () => {
  it('ships the postinstall script, wires it to npm, and pins the packaged skills CLI', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      files?: string[];
      scripts?: Record<string, string>;
    };
    const skillsPkg = JSON.parse(await fs.readFile(packagedSkillsJson, 'utf8')) as { version?: string };

    expect(pkg.scripts?.postinstall).toBe('node scripts/postinstall.mjs');
    expect(pkg.files).toContain('scripts/postinstall.mjs');
    expect(skillsPkg.version).toBe('1.4.4');
    await expect(fs.access(sourceScript)).resolves.toBeUndefined();
  });

  it.each(['1', 'true'])('installs and verifies every bundled file for npm_config_global=%s', async (globalValue) => {
    const fixture = await makeFixture();

    const result = runPostinstall(fixture, { npm_config_global: globalValue });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Installed bundled chora skill');
    await expect(readInstallCalls(fixture)).resolves.toEqual([
      {
        args: [],
        home: fixture.home,
        claudeConfigDir: fixture.claudeHome,
        agentRoot: fixture.agentRoot
      }
    ]);
    const expected = await skillSnapshot(fixture.bundledSkill);
    expect((await fs.readFile(path.join(fixture.root, 'update-calls.ndjson'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      { operation: 'initialize', args: [] },
      { operation: 'register', args: ['chora'] }
    ]);
    expect(Object.keys(expected).length).toBeGreaterThan(1);
    await expect(skillSnapshot(fixture.universalTarget)).resolves.toEqual(expected);
    await expect(skillSnapshot(fixture.claudeTarget)).resolves.toEqual(expected);
  });

  it('rejects an upstream success when an installed bundled file is missing', async () => {
    const fixture = await makeFixture();
    const missing = path.join(fixture.universalTarget, 'references', 'acceptance.md');

    const result = runPostinstall(fixture, {
      npm_config_global: 'true',
      POSTINSTALL_TEST_MODE: 'missing'
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('installed skill does not match the bundled package files');
    expect(result.stderr).toContain(missing);
    await expect(readInstallCalls(fixture)).resolves.toHaveLength(1);
  });

  it('rejects an upstream success when an installed bundled file is stale', async () => {
    const fixture = await makeFixture();
    const stale = path.join(fixture.claudeTarget, 'SKILL.md');

    const result = runPostinstall(fixture, {
      npm_config_global: 'true',
      POSTINSTALL_TEST_MODE: 'stale'
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('installed skill does not match the bundled package files');
    expect(result.stderr).toContain(stale);
    await expect(readInstallCalls(fixture)).resolves.toHaveLength(1);
  });

  it.each([undefined, '0', 'false', 'yes'])(
    'has no side effects for a non-global install (npm_config_global=%s)',
    async (globalValue) => {
      const fixture = await makeFixture();

      const result = runPostinstall(fixture, { npm_config_global: globalValue });

      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
      await expect(readInstallCalls(fixture)).resolves.toEqual([]);
      await expect(fs.readdir(fixture.home)).resolves.toEqual([]);
      await expect(fs.access(fixture.claudeHome)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(fixture.agentRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  );

  it.each(['1', 'true'])('honors CHORA_SKIP_AUTO_SKILL_INSTALL=%s', async (skipValue) => {
    const fixture = await makeFixture();

    const result = runPostinstall(fixture, {
      npm_config_global: 'true',
      CHORA_SKIP_AUTO_SKILL_INSTALL: skipValue
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Skipped automatic bundled skill installation');
    expect(result.stderr).toBe('');
    await expect(readInstallCalls(fixture)).resolves.toEqual([]);
    expect((await fs.readFile(path.join(fixture.root, 'update-calls.ndjson'), 'utf8')).trim()).toBe(JSON.stringify({ operation: 'initialize', args: [null, true] }));
    await expect(fs.readdir(fixture.home)).resolves.toEqual([]);
    await expect(fs.access(fixture.claudeHome)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(fixture.agentRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('fails the npm lifecycle when installSkill throws', async () => {
    const fixture = await makeFixture();

    const result = runPostinstall(fixture, {
      npm_config_global: 'true',
      POSTINSTALL_TEST_MODE: 'throw'
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Automatic bundled skill installation failed: synthetic install failure');
    expect(result.stderr).toContain('synthetic recovery hint');
    expect(result.stderr).toContain('CHORA_SKIP_AUTO_SKILL_INSTALL=1');
    await expect(readInstallCalls(fixture)).resolves.toEqual([
      {
        args: [],
        home: fixture.home,
        claudeConfigDir: fixture.claudeHome,
        agentRoot: fixture.agentRoot
      }
    ]);
  });

  it('rejects the real packaged skills@1.4.4 false success when every install target is ENOTDIR', async () => {
    const fixture = await makeFixture('packaged-skills-cli');
    const blockedHome = path.join(fixture.root, 'home-not-a-directory');
    const blockedClaudeHome = path.join(fixture.root, 'claude-home-not-a-directory');
    await fs.writeFile(blockedHome, 'not a directory\n');
    await fs.writeFile(blockedClaudeHome, 'not a directory\n');

    const result = runPostinstall(fixture, {
      npm_config_global: 'true',
      HOME: blockedHome,
      USERPROFILE: blockedHome,
      CLAUDE_CONFIG_DIR: blockedClaudeHome
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('installed skill does not match the bundled package files');
    expect(result.stderr).toContain(path.join(blockedHome, '.agents', 'skills', 'chora', 'SKILL.md'));
    const calls = await readInstallCalls(fixture);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      args: [],
      home: blockedHome,
      claudeConfigDir: blockedClaudeHome,
      agentRoot: fixture.agentRoot,
      upstreamStatus: 0,
      upstreamStdout: expect.stringContaining('Failed to install 3')
    });
    await expect(fs.stat(blockedHome)).resolves.toMatchObject({ size: 16 });
    await expect(fs.stat(blockedClaudeHome)).resolves.toMatchObject({ size: 16 });
    await expect(fs.readdir(fixture.home)).resolves.toEqual([]);
    await expect(fs.access(fixture.agentRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
