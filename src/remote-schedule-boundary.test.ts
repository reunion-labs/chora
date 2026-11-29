import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { run } from './shell.js';
import { initializeUpdateInstallation } from './update-store.js';

// Real launcher scheduling boundary for fixed remote discovery. A complete
// installed-package layout is built in a temp npm-global prefix (real receipt,
// real bin symlink, transpiled production modules) and worker.js is
// replaced by a sentinel that writes a marker when (and only when) the
// launcher's scheduleUpdate decides to spawn it. String assertions on argv
// cannot prove the scheduling decision; these subprocesses do.

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function buildInstalledLayout() {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-remote-schedule-')));
  const home = path.join(temporary, 'home');
  fs.mkdirSync(home, { recursive: true });
  const prefix = path.join(temporary, 'prefix');
  const root = path.join(prefix, 'lib/node_modules/@reunion-labs/chora');
  fs.mkdirSync(root, { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')) as { name: string; version: string; engines: { node: string } };
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@reunion-labs/chora', version: pkg.version, type: 'module', engines: pkg.engines, bin: { 'chora': 'dist/launcher.js' } }));
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  // Every non-test production module, transpiled the same way the update
  // integration fixture does, so the real CLI runs locate end to end.
  for (const file of fs.readdirSync(path.join(repo, 'src'), { recursive: true }) as string[]) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
    const source = fs.readFileSync(path.join(repo, 'src', file), 'utf8');
    const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
    fs.mkdirSync(path.dirname(path.join(root, 'dist', file)), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', `${file.slice(0, -3)}.js`), compiled);
  }
  // Scheduling spawns dist/worker.js; replace it with a pure marker so
  // no real update/network code runs from these probes.
  fs.writeFileSync(path.join(root, 'dist/worker.js'),
    "import fs from 'node:fs';\nimport { fileURLToPath } from 'node:url';\nexport async function runWorker() {}\nif (fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {\n  fs.writeFileSync(process.env.FIXTURE_REMOTE_WORKER, `${process.pid}\\n`);\n  process.exit(0);\n}\n");
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'));
  fs.symlinkSync(path.join(repo, 'skills'), path.join(root, 'skills'));
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  fs.symlinkSync(path.join(root, 'dist/launcher.js'), path.join(prefix, 'bin/chora'));
  fs.chmodSync(path.join(root, 'dist/launcher.js'), 0o755);
  const previousResolved = process.env.npm_package_resolved;
  const previousIntegrity = process.env.npm_package_integrity;
  process.env.npm_package_resolved = 'https://registry.example.test/chora-fixture.tgz';
  process.env.npm_package_integrity = 'sha512-fixture';
  initializeUpdateInstallation(root, true, home);
  if (previousResolved === undefined) delete process.env.npm_package_resolved; else process.env.npm_package_resolved = previousResolved;
  if (previousIntegrity === undefined) delete process.env.npm_package_integrity; else process.env.npm_package_integrity = previousIntegrity;
  const agentRoot = path.join(temporary, 'agent-root');
  fs.mkdirSync(agentRoot, { recursive: true });
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(temporary, 'xdg-config'), XDG_CACHE_HOME: path.join(temporary, 'xdg-cache'),
    CHORA_UPDATE_ROOT: root, CHORA_UPDATE_CHILD: undefined,
    CHORA_AUTO_UPDATE: undefined, CHORA_READ_ONLY: undefined,
    DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', npm_config_registry: 'http://127.0.0.1:9/'
  };
  const launch = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => run(process.execPath, [path.join(root, 'dist', 'launcher.js'), ...args], {
    cwd: home, env: { ...baseEnv, ...extraEnv }, allowFailure: true, timeoutMs: 30000
  });
  return { temporary, launch, agentRoot };
}

async function waitForMarker(marker: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fs.existsSync(marker)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

describe('remote discovery scheduling boundary through the real launcher', () => {
  it('spawns no detached update worker for locate or env-disabled version probes', async () => {
    const layout = await buildInstalledLayout();
    const marker = (tag: string) => path.join(layout.temporary, `worker-${tag}.marker`);
    try {
      // Sanity: the fixture really does schedule on an ordinary invocation.
      const scheduled = marker('scheduled');
      layout.launch(['--version'], { FIXTURE_REMOTE_WORKER: scheduled });
      expect(await waitForMarker(scheduled, 5000)).toBe(true);

      // Fixed remote locate argv (explicit flag) over non-interactive SSH.
      const locateFlag = marker('locate-flag');
      const locateResult = layout.launch(
        ['--root', layout.agentRoot, '--no-auto-update', '--json', 'locate', '--', 'demo'],
        { FIXTURE_REMOTE_WORKER: locateFlag }
      );
      expect(await waitForMarker(locateFlag, 1500)).toBe(false);
      // locate fails only because the temp root has no tasks; it did run.
      expect(locateResult.status).not.toBe(0);

      // Direct locate without the flag stays read-only by command exemption.
      const locateBare = marker('locate-bare');
      layout.launch(
        ['--root', layout.agentRoot, '--json', 'locate', '--', 'demo'],
        { FIXTURE_REMOTE_WORKER: locateBare }
      );
      expect(await waitForMarker(locateBare, 1500)).toBe(false);

      // Version probe as transported by buildSshArgs: env switch, old-CLI safe.
      const versionEnv = marker('version-env');
      layout.launch(['--version'], { FIXTURE_REMOTE_WORKER: versionEnv, CHORA_AUTO_UPDATE: '0' });
      expect(await waitForMarker(versionEnv, 1500)).toBe(false);
    } finally {
      await fsp.rm(layout.temporary, { recursive: true, force: true });
    }
  }, 30000);
});
