import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const docsCheckScript = path.join(repoRoot, 'scripts', 'docs-check.mjs');
const syncDecisionHint = 'Either update the missing documentation or add a reviewed decision under docs/sync-decisions/*.md.';
const temporaryRepos: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRepos.splice(0).map((repo) => fs.rm(repo, { recursive: true, force: true })));
});

async function makeRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-docs-check-'));
  temporaryRepos.push(dir);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

async function writeFile(root: string, file: string, content = 'content\n'): Promise<void> {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

function runDocsCheck(root: string, extraArgs: string[] = []): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [docsCheckScript, ...extraArgs], {
    cwd: root,
    encoding: 'utf8'
  });
}

function commit(repo: string, message: string): void {
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.email=test@example.local', '-c', 'user.name=Docs Test', 'commit', '-m', message], {
    cwd: repo,
    stdio: 'ignore'
  });
}

function git(repo: string, args: string[], input?: string): string {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    input
  }).trim();
}

function packageValue(version = '1.0.0'): Record<string, unknown> {
  return {
    name: '@example/docs-check',
    version,
    scripts: { test: 'vitest run', build: 'tsc' },
    dependencies: { example: '^1.0.0' },
    files: ['dist/', 'skills/'],
    metadata: { nested: { enabled: true }, channels: ['latest', 'beta'] }
  };
}

function packageText(version = '1.0.0'): string {
  return `${JSON.stringify(packageValue(version), null, 2)}\n`;
}

async function makePackageRepo(content = packageText()): Promise<{ repo: string; baseline: string }> {
  const repo = await makeRepo();
  await writeFile(repo, 'package.json', content);
  commit(repo, 'baseline package');
  return { repo, baseline: git(repo, ['rev-parse', 'HEAD']) };
}

type PackageSnapshot = 'baseline' | 'HEAD' | 'index' | 'worktree';

async function makeSnapshotRepo(snapshot: PackageSnapshot, content: string): Promise<{ repo: string; baseline: string }> {
  const fixture = await makePackageRepo(snapshot === 'baseline' ? content : packageText());
  const { repo } = fixture;
  if (snapshot === 'baseline') {
    await writeFile(repo, 'package.json', packageText('1.0.2'));
    commit(repo, 'restore regular package');
  } else {
    await writeFile(repo, 'package.json', content);
    if (snapshot === 'HEAD') commit(repo, 'change committed package');
    if (snapshot === 'index') git(repo, ['add', 'package.json']);
    if (snapshot !== 'worktree') {
      await writeFile(repo, 'package.json', packageText('1.0.1'));
      if (snapshot === 'HEAD') git(repo, ['add', 'package.json']);
    }
  }
  return fixture;
}

function expectVersionOnly(repo: string, args: string[] = []): void {
  const result = runDocsCheck(repo, [...args, '--json']);
  expect(result.error).toBeUndefined();
  expect(result.status, String(result.stderr)).toBe(0);
  expect(JSON.parse(String(result.stdout))).toMatchObject({
    ok: true,
    changed: ['package.json'],
    matchedRules: [],
    documentationChanged: [],
    errors: []
  });
}

function expectPackageDocumentation(repo: string, args: string[] = []): void {
  const result = runDocsCheck(repo, [...args, '--json']);
  expect(result.error).toBeUndefined();
  expect(result.status, String(result.stderr)).toBe(1);
  expect(JSON.parse(String(result.stdout))).toMatchObject({
    ok: false,
    errors: [
      {
        type: 'missing-documentation',
        violations: [
          {
            rule: 'Developer workflow, package scripts, and validation policy',
            changed: ['package.json'],
            missingDocs: ['docs/development.md', 'docs/acceptance.md']
          }
        ]
      }
    ]
  });
}

describe('docs:check script', () => {
  describe('version-only package metadata', () => {
    it.each(['unstaged', 'staged', 'mixed', 'staged-reverted', 'committed'])(
      'exempts %s version-only changes without requiring release artifacts',
      async (state) => {
        const { repo, baseline } = await makePackageRepo();
        await writeFile(repo, 'package.json', packageText('1.0.1'));
        if (state !== 'unstaged') git(repo, ['add', 'package.json']);
        if (state === 'mixed') await writeFile(repo, 'package.json', packageText('1.0.2'));
        if (state === 'staged-reverted') await writeFile(repo, 'package.json', packageText());
        if (state === 'committed') commit(repo, 'version only');

        expectVersionOnly(repo, state === 'committed' ? ['--base', baseline] : []);
      }
    );

    it('checks a mixed committed, staged and unstaged version-only range against --base', async () => {
      const { repo, baseline } = await makePackageRepo();
      await writeFile(repo, 'package.json', packageText('1.0.1'));
      commit(repo, 'committed version');
      await writeFile(repo, 'package.json', packageText('1.0.2'));
      git(repo, ['add', 'package.json']);
      await writeFile(repo, 'package.json', packageText('1.0.3'));

      expectVersionOnly(repo, [`--base=${baseline}`]);
    });

    it('uses HEAD as the baseline when no --base was supplied', async () => {
      const { repo, baseline } = await makePackageRepo();
      const changed = packageValue('1.0.1');
      changed.scripts = { test: 'vitest run', build: 'different build' };
      await writeFile(repo, 'package.json', JSON.stringify(changed));
      commit(repo, 'previous workflow update');
      await writeFile(repo, 'package.json', JSON.stringify({ ...changed, version: '1.0.2' }));

      expectVersionOnly(repo);
      expectPackageDocumentation(repo, ['--base', baseline]);
    });

    it('uses the merge-base rather than an independently changed target tip', async () => {
      const { repo, baseline } = await makePackageRepo();
      git(repo, ['checkout', '-b', 'target']);
      const target = packageValue('2.0.0');
      target.scripts = { test: 'target-only test' };
      await writeFile(repo, 'package.json', JSON.stringify(target));
      commit(repo, 'target workflow change');
      git(repo, ['checkout', '-b', 'candidate', baseline]);
      await writeFile(repo, 'package.json', packageText('1.0.1'));
      commit(repo, 'candidate version only');
      expect(git(repo, ['merge-base', 'target', 'HEAD'])).toBe(baseline);
      expect(git(repo, ['rev-parse', 'target'])).not.toBe(baseline);

      expectVersionOnly(repo, ['--base', 'target']);
    });

    it.each(['1.0.1-beta.1', '0.9.0'])(
      'accepts canonical %s metadata without enforcing release channel or monotonicity',
      async (version) => {
        const { repo } = await makePackageRepo();
        await writeFile(repo, 'package.json', packageText(version));
        expectVersionOnly(repo);
      }
    );

    it('compares parsed fields rather than formatting or object key order', async () => {
      const { repo } = await makePackageRepo();
      const value = packageValue('1.0.1');
      value.scripts = { build: 'tsc', test: 'vitest run' };
      value.metadata = { channels: ['latest', 'beta'], nested: { enabled: true } };
      await writeFile(repo, 'package.json', JSON.stringify(Object.fromEntries(Object.entries(value).reverse())));

      expectVersionOnly(repo);
    });

    it('does not exempt formatting-only changes when no snapshot version differs', async () => {
      const { repo } = await makePackageRepo();
      await writeFile(repo, 'package.json', JSON.stringify(packageValue()));

      expectPackageDocumentation(repo);
    });

    const payloadMutations: Array<{ label: string; mutate: (value: Record<string, unknown>) => void }> = [
      { label: 'scripts', mutate: (value) => { value.scripts = { test: 'unexpected command' }; } },
      { label: 'dependencies', mutate: (value) => { value.dependencies = { example: '^2.0.0' }; } },
      { label: 'name', mutate: (value) => { value.name = '@example/other-package'; } },
      { label: 'nested metadata', mutate: (value) => { value.metadata = { nested: { enabled: false }, channels: ['latest', 'beta'] }; } },
      { label: 'array order', mutate: (value) => { value.files = ['skills/', 'dist/']; } },
      { label: 'added field', mutate: (value) => { value.private = true; } },
      { label: 'removed field', mutate: (value) => { delete value.files; } }
    ];
    const snapshots: PackageSnapshot[] = ['baseline', 'HEAD', 'index', 'worktree'];
    it.each(snapshots.flatMap((snapshot) => payloadMutations.map((mutation) => ({ snapshot, ...mutation }))))(
      'requires documentation for $label changed in $snapshot even if other snapshots hide it',
      async ({ snapshot, mutate }) => {
        const value = packageValue('1.0.1');
        mutate(value);
        const { repo, baseline } = await makeSnapshotRepo(snapshot, JSON.stringify(value));

        expectPackageDocumentation(repo, ['--base', baseline]);
      }
    );

    it.each(['index', 'HEAD'] as const)('does not hide a %s payload change behind a worktree-only revert', async (snapshot) => {
      const { repo, baseline } = await makePackageRepo();
      const value = packageValue('1.0.1');
      value.scripts = { test: 'unexpected command' };
      await writeFile(repo, 'package.json', JSON.stringify(value));
      if (snapshot === 'HEAD') commit(repo, 'committed payload change');
      else git(repo, ['add', 'package.json']);
      await writeFile(repo, 'package.json', packageText());

      expectPackageDocumentation(repo, snapshot === 'HEAD' ? ['--base', baseline] : []);
    });

    const invalidPackages = [
      { label: 'malformed JSON', content: '{"version":' },
      { label: 'null package', content: 'null' },
      { label: 'array package', content: '[]' },
      { label: 'primitive package', content: '42' },
      { label: 'missing version', content: JSON.stringify(Object.fromEntries(Object.entries(packageValue()).filter(([key]) => key !== 'version'))) },
      { label: 'numeric version', content: JSON.stringify({ ...packageValue(), version: 1 }) },
      ...['', 'not-semver', 'v1.0.1', ' 1.0.1', '1.0', '01.0.1', '1.0.1-01', '1.0.1+build.7'].map((version) => ({
        label: `invalid or noncanonical version ${JSON.stringify(version)}`,
        content: packageText(version)
      }))
    ];
    it.each(snapshots.flatMap((snapshot) => invalidPackages.map((invalid) => ({ snapshot, ...invalid }))))(
      'requires documentation for $label in $snapshot even when hidden by valid later snapshots',
      async ({ snapshot, content }) => {
        const { repo, baseline } = await makeSnapshotRepo(snapshot, content);
        expectPackageDocumentation(repo, ['--base', baseline]);
      }
    );

    it.each(['unstaged', 'staged', 'committed'])('does not exempt a new %s package absent from the baseline', async (state) => {
      const repo = await makeRepo();
      await writeFile(repo, 'baseline.txt');
      commit(repo, 'baseline without package');
      const baseline = git(repo, ['rev-parse', 'HEAD']);
      await writeFile(repo, 'package.json', packageText('1.0.1'));
      if (state === 'staged') git(repo, ['add', 'package.json']);
      if (state === 'committed') commit(repo, 'new package');

      expectPackageDocumentation(repo, ['--base', baseline]);
    });

    it('does not exempt an untracked package without any HEAD', async () => {
      const repo = await makeRepo();
      await writeFile(repo, 'package.json', packageText('1.0.1'));
      expectPackageDocumentation(repo);
    });

    it('does not exempt a missing index entry masked by a regular worktree package', async () => {
      const { repo } = await makePackageRepo();
      git(repo, ['rm', '--cached', 'package.json']);
      await writeFile(repo, 'package.json', packageText('1.0.1'));
      expect(git(repo, ['ls-files', '--stage', '--', 'package.json'])).toBe('');

      expectPackageDocumentation(repo);
    });

    it('does not exempt a missing HEAD package restored in the index and worktree', async () => {
      const { repo, baseline } = await makePackageRepo();
      git(repo, ['rm', 'package.json']);
      commit(repo, 'remove package');
      await writeFile(repo, 'package.json', packageText('1.0.1'));
      git(repo, ['add', 'package.json']);

      expectPackageDocumentation(repo, ['--base', baseline]);
    });

    it.each(['missing', 'directory'])('does not exempt a %s working package', async (state) => {
      const { repo } = await makePackageRepo();
      await writeFile(repo, 'package.json', packageText('1.0.1'));
      git(repo, ['add', 'package.json']);
      await fs.rm(path.join(repo, 'package.json'));
      if (state === 'directory') await fs.mkdir(path.join(repo, 'package.json'));

      expectPackageDocumentation(repo);
    });

    it.each(snapshots)('does not exempt a symlink package in %s', async (snapshot) => {
      const repo = await makeRepo();
      await writeFile(repo, 'package-target.json', packageText('1.0.1'));
      if (snapshot === 'baseline') await fs.symlink('package-target.json', path.join(repo, 'package.json'));
      else await writeFile(repo, 'package.json', packageText());
      commit(repo, 'baseline package');
      const baseline = git(repo, ['rev-parse', 'HEAD']);
      if (snapshot === 'baseline') {
        await fs.rm(path.join(repo, 'package.json'));
        await writeFile(repo, 'package.json', packageText('1.0.1'));
        commit(repo, 'regular package');
      } else {
        await fs.rm(path.join(repo, 'package.json'));
        await fs.symlink('package-target.json', path.join(repo, 'package.json'));
        if (snapshot === 'HEAD') commit(repo, 'symlink package');
        if (snapshot === 'index') git(repo, ['add', 'package.json']);
        if (snapshot !== 'worktree') {
          await fs.rm(path.join(repo, 'package.json'));
          await writeFile(repo, 'package.json', packageText('1.0.1'));
          if (snapshot === 'HEAD') git(repo, ['add', 'package.json']);
        }
      }

      expectPackageDocumentation(repo, ['--base', baseline]);
    });

    it('does not exempt an unmerged index even when its worktree is valid version-only JSON', async () => {
      const { repo } = await makePackageRepo();
      const baseBlob = git(repo, ['rev-parse', 'HEAD:package.json']);
      const oursBlob = git(repo, ['hash-object', '-w', '--stdin'], packageText('1.0.1'));
      const theirsBlob = git(repo, ['hash-object', '-w', '--stdin'], packageText('1.0.2'));
      git(repo, ['update-index', '--index-info'], [
        `0 ${'0'.repeat(baseBlob.length)}\tpackage.json`,
        `100644 ${baseBlob} 1\tpackage.json`,
        `100644 ${oursBlob} 2\tpackage.json`,
        `100644 ${theirsBlob} 3\tpackage.json`,
        ''
      ].join('\n'));
      await writeFile(repo, 'package.json', packageText('1.0.3'));
      expect(git(repo, ['ls-files', '--unmerged', '--', 'package.json']).split('\n')).toHaveLength(3);

      expectPackageDocumentation(repo);
    });

    it.each([
      { file: 'tsconfig.json', documentation: 'docs/development.md' },
      { file: 'src/index.ts', documentation: 'docs/cli-contract.md' },
      { file: 'scripts/sync-skill-version.mjs', documentation: 'docs/development.md' }
    ])('still requires mapped documentation for $file alongside a version-only package', async ({ file, documentation }) => {
      const { repo } = await makePackageRepo();
      await writeFile(repo, 'package.json', packageText('1.0.1'));
      await writeFile(repo, file);

      const result = runDocsCheck(repo, ['--json']);
      expect(result.status).toBe(1);
      expect(JSON.parse(String(result.stdout))).toMatchObject({
        ok: false,
        changed: expect.arrayContaining(['package.json', file]),
        matchedRules: [{ changed: [file] }],
        errors: [{ type: 'missing-documentation', violations: [{ changed: [file], missingDocs: expect.arrayContaining([documentation]) }] }]
      });
    });
  });

  describe('bundled user skill boundaries', () => {
    const bundledSkill = 'skills/chora/SKILL.md';

    it.each([
      { source: 'src/update.ts', name: 'Automatic CLI and bundled Skill updates' },
      { source: 'src/index.ts', name: 'CLI contract and command surface' },
      { source: 'src/open.ts', name: 'Terminal launch and coding agent open command' },
      { source: 'src/repo-layout.ts', name: 'Repository checkout path layout' },
      { source: 'src/templates.ts', name: 'Generated task context and workspace files' },
      { source: 'src/pool-fill.ts', name: 'Pre-warmed worktree pool' },
      { source: 'src/base-ref.ts', name: 'Pre-warmed worktree pool' },
      { source: 'src/deps.ts', name: 'Dependency installation behavior' },
      { source: 'src/acceptance.ts', name: 'Acceptance fixture or evaluator behavior' },
      { source: 'src/skill.ts', name: 'Bundled skill install and package sync' },
      { source: 'scripts/postinstall.mjs', name: 'Bundled skill install and package sync' }
    ])('keeps the bundled user skill required for $source', async ({ source, name }) => {
      const repo = await makeRepo();
      await writeFile(repo, source);
      const initial = runDocsCheck(repo, ['--json']);
      expect(initial.status).toBe(1);
      const { matchedRules } = JSON.parse(String(initial.stdout));
      expect(matchedRules).toEqual([{
        name,
        changed: [source],
        expectedDocs: expect.arrayContaining([bundledSkill])
      }]);
      for (const documentation of matchedRules[0].expectedDocs.filter((file: string) => file !== bundledSkill)) {
        await writeFile(repo, documentation);
      }

      const missing = runDocsCheck(repo, ['--json']);
      expect(missing.status).toBe(1);
      expect(JSON.parse(String(missing.stdout))).toMatchObject({
        ok: false,
        errors: [{
          type: 'missing-documentation',
          violations: [{ rule: name, changed: [source], missingDocs: [bundledSkill] }]
        }]
      });

      await writeFile(repo, bundledSkill);
      const complete = runDocsCheck(repo, ['--json']);
      expect(complete.status, String(complete.stderr)).toBe(0);
      expect(JSON.parse(String(complete.stdout))).toMatchObject({ ok: true, errors: [] });
    });
  });

  it('fails when a mapped code change is missing required documentation', async () => {
    const repo = await makeRepo();
    await writeFile(repo, 'src/index.ts');

    const result = runDocsCheck(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('docs:check failed');
    expect(result.stderr).toContain('docs/cli-contract.md');
    expect(result.stderr).toContain(syncDecisionHint);
  });

  it('passes when mapped code changes include required documentation updates', async () => {
    const repo = await makeRepo();
    await writeFile(repo, 'src/index.ts');
    await writeFile(repo, 'docs/cli-contract.md');
    await writeFile(repo, 'README.md');
    await writeFile(repo, 'skills/chora/SKILL.md');
    await writeFile(repo, 'docs/json-schemas/config-result.schema.json');
    await writeFile(repo, 'docs/json-schemas/business-registry.schema.json');
    await writeFile(repo, 'docs/json-schemas/start-result.schema.json');
    await writeFile(repo, 'docs/json-schemas/add-repo-result.schema.json');
    await writeFile(repo, 'docs/json-schemas/doctor-result.schema.json');
    await writeFile(repo, 'docs/json-schemas/business-add-result.schema.json');
    await writeFile(repo, 'docs/json-schemas/business-list-result.schema.json');
    await writeFile(repo, 'docs/json-schemas/business-show-result.schema.json');

    const result = runDocsCheck(repo);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('docs:check passed');
  });

  describe('remote, identity and Hook mappings', () => {
    const skill = 'skills/chora/SKILL.md';
    const mappings = [
      {
        name: 'Remote open and remote task protocol',
        sources: ['src/remote-config.ts', 'src/remote-open.ts', 'src/remote-protocol.ts', 'src/remote-task.ts', 'src/remote-url.ts'],
        docs: ['docs/remote-open.md', 'docs/cli-contract.md', skill, 'docs/json-schemas/remote-open-data.schema.json', 'docs/json-schemas/remote-open-error.schema.json']
      },
      { name: 'Product identity and the rename tool', sources: ['src/identity.ts', 'scripts/rename.mjs'], docs: ['docs/architecture.md', 'docs/development.md'] },
      {
        name: 'Lifecycle Hooks',
        sources: ['src/hooks.ts', 'src/hooks-config.ts', 'src/hooks-prune.ts'],
        docs: ['docs/lifecycle-hooks.md', 'skills/chora/references/lifecycle-hooks.md']
      }
    ];
    it.each(mappings.flatMap((rule) => rule.sources.map((source) => ({ ...rule, source }))))('requires $docs for $source', async ({ name, docs, source }) => {
      const repo = await makeRepo();
      await writeFile(repo, source);
      const missing = runDocsCheck(repo, ['--json']);
      expect(missing.status).toBe(1);
      expect(JSON.parse(String(missing.stdout))).toMatchObject({
        matchedRules: [{ name, changed: [source], expectedDocs: docs }],
        errors: [{ type: 'missing-documentation', violations: [{ rule: name, changed: [source], missingDocs: docs }] }]
      });
      for (const documentation of docs) await writeFile(repo, documentation);
      const complete = runDocsCheck(repo, ['--json']);
      expect(complete.status, String(complete.stderr)).toBe(0);
      expect(JSON.parse(String(complete.stdout))).toMatchObject({ ok: true, errors: [] });
    });

    it.each(['src/remote-open.test.ts', 'src/hooks-order.test.ts', 'src/remoteness.ts', 'src/xhooks.ts'])('does not map %s to those documents', async (file) => {
      const repo = await makeRepo();
      await writeFile(repo, file);
      const result = runDocsCheck(repo, ['--json']);
      expect(JSON.parse(String(result.stdout)).matchedRules).toEqual([]);
    });
  });

  it('requires architecture and schema sync for task lifecycle changes', async () => {
    const repo = await makeRepo();
    await writeFile(repo, 'src/task.ts');
    await writeFile(repo, 'docs/operations.md');

    const missingLifecycleDocs = runDocsCheck(repo);

    expect(missingLifecycleDocs.status).toBe(1);
    expect(missingLifecycleDocs.stderr).toContain('docs/architecture.md');
    expect(missingLifecycleDocs.stderr).toContain('docs/json-schemas/start-result.schema.json');
    expect(missingLifecycleDocs.stderr).toContain('docs/json-schemas/end-result.schema.json');
    expect(missingLifecycleDocs.stderr).toContain('docs/json-schemas/business-registry.schema.json');
    expect(missingLifecycleDocs.stderr).toContain('docs/json-schemas/status-result.schema.json');
    expect(missingLifecycleDocs.stderr).toContain('docs/json-schemas/doctor-result.schema.json');
    expect(missingLifecycleDocs.stderr).toContain('docs/json-schemas/add-repo-result.schema.json');

    await writeFile(repo, 'docs/architecture.md');
    await writeFile(repo, 'docs/json-schemas/start-result.schema.json');
    await writeFile(repo, 'docs/json-schemas/end-result.schema.json');
    await writeFile(repo, 'docs/json-schemas/business-registry.schema.json');
    await writeFile(repo, 'docs/json-schemas/status-result.schema.json');
    await writeFile(repo, 'docs/json-schemas/doctor-result.schema.json');
    await writeFile(repo, 'docs/json-schemas/add-repo-result.schema.json');
    const complete = runDocsCheck(repo);

    expect(complete.status).toBe(0);
    expect(complete.stdout).toContain('docs:check passed');
  });

  it('maps worktree lifecycle modules to the lifecycle contracts and docs', async () => {
    for (const source of ['src/worktree.ts', 'src/git-state.ts', 'src/materialization.ts']) {
      const repo = await makeRepo();
      await writeFile(repo, source);

      const missing = runDocsCheck(repo);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain('docs/architecture.md');
      expect(missing.stderr).toContain('docs/operations.md');
      expect(missing.stderr).toContain('docs/json-schemas/status-result.schema.json');

      await writeFile(repo, 'docs/operations.md');
      await writeFile(repo, 'docs/architecture.md');
      await writeFile(repo, 'docs/json-schemas/start-result.schema.json');
      await writeFile(repo, 'docs/json-schemas/end-result.schema.json');
      await writeFile(repo, 'docs/json-schemas/business-registry.schema.json');
      await writeFile(repo, 'docs/json-schemas/status-result.schema.json');
      await writeFile(repo, 'docs/json-schemas/doctor-result.schema.json');
      await writeFile(repo, 'docs/json-schemas/add-repo-result.schema.json');

      const complete = runDocsCheck(repo);
      expect(complete.status).toBe(0);
      expect(complete.stdout).toContain('docs:check passed');
    }
  });

  it('requires dependency install documentation and schema sync for deps changes', async () => {
    const repo = await makeRepo();
    await writeFile(repo, 'src/deps.ts');
    await writeFile(repo, 'docs/cli-contract.md');
    await writeFile(repo, 'docs/operations.md');
    await writeFile(repo, 'skills/chora/SKILL.md');

    const missingDepsDocs = runDocsCheck(repo);

    expect(missingDepsDocs.status).toBe(1);
    expect(missingDepsDocs.stderr).toContain('docs/json-schemas/deps-status.schema.json');

    await writeFile(repo, 'docs/json-schemas/deps-status.schema.json');
    await writeFile(repo, 'docs/json-schemas/deps-job-result.schema.json');
    const complete = runDocsCheck(repo);

    expect(complete.status).toBe(0);
    expect(complete.stdout).toContain('docs:check passed');
  });

  it('accepts a reviewed sync decision instead of documentation edits', async () => {
    const repo = await makeRepo();
    await writeFile(repo, 'src/index.ts');
    await writeFile(
      repo,
      'docs/sync-decisions/2026-05-25-cli-neutral.md',
      `# Docs Sync Decision: cli-neutral

## Changed Code

- src/index.ts

## Checked Documentation

- docs/cli-contract.md

## Decision

No documentation update is needed because the change is internal only.

## Reviewer

- Test Agent, 2026-05-25
`
    );

    const result = runDocsCheck(repo);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Decision files:');
  });

  it('rejects incomplete sync decision files and unmapped production changes', async () => {
    const repo = await makeRepo();
    await writeFile(repo, 'src/errors.ts');
    await writeFile(repo, 'docs/sync-decisions/2026-05-25-incomplete.md', '# Missing sections\n');

    const result = runDocsCheck(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Invalid docs sync decision file');
    expect(result.stderr).toContain('## Changed Code');
  });

  it('fails unmapped production source changes without documentation or a decision', async () => {
    const repo = await makeRepo();
    await writeFile(repo, 'src/errors.ts');

    const result = runDocsCheck(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unmapped production source changed');
    expect(result.stderr).toContain('src/errors.ts');
  });

  describe('bundled document copies', () => {
    const source = 'docs/lifecycle-hooks.md';
    const copy = 'skills/chora/references/lifecycle-hooks.md';

    it('passes when the bundled copy matches its source byte for byte', async () => {
      const repo = await makeRepo();
      await writeFile(repo, source, '# Hooks\n');
      await writeFile(repo, copy, '# Hooks\n');

      const result = runDocsCheck(repo, ['--json']);

      expect(result.status, String(result.stderr)).toBe(0);
      expect(JSON.parse(String(result.stdout)).errors).toEqual([]);
    });

    const notAFile = `${copy} is not a readable regular file (npm leaves symlinks out of the package): replace it with a regular file`;

    it.each([
      {
        name: 'differs only in line endings',
        state: 'differs',
        target: copy,
        advice: `${copy} differs from ${source}: copy ${source} over it`,
        setup: async (repo: string) => {
          await writeFile(repo, source, '# Hooks\n');
          await writeFile(repo, copy, '# Hooks\r\n');
        }
      },
      {
        name: 'is missing',
        state: 'copy-missing',
        target: copy,
        advice: `${copy} is missing: copy ${source} to it`,
        setup: async (repo: string) => {
          await writeFile(repo, source, '# Hooks\n');
        }
      },
      {
        name: 'has no source',
        state: 'source-missing',
        target: source,
        advice: `${source} is missing: restore it, or delete ${copy} and its bundledCopies entry in scripts/docs-check.mjs`,
        setup: async (repo: string) => {
          await writeFile(repo, copy, '# Hooks\n');
        }
      },
      {
        name: 'is a symlink to its source',
        state: 'not-a-file',
        target: copy,
        advice: notAFile,
        setup: async (repo: string) => {
          await writeFile(repo, source, '# Hooks\n');
          await fs.mkdir(path.join(repo, path.dirname(copy)), { recursive: true });
          await fs.symlink(path.join(repo, source), path.join(repo, copy));
        }
      },
      {
        name: 'is a directory',
        state: 'not-a-file',
        target: copy,
        advice: notAFile,
        setup: async (repo: string) => {
          await writeFile(repo, source, '# Hooks\n');
          await fs.mkdir(path.join(repo, copy), { recursive: true });
        }
      }
    ])('fails when the bundled copy $name, even with a sync decision', async ({ state, target, advice, setup }) => {
      const repo = await makeRepo();
      await setup(repo);
      await writeFile(
        repo,
        'docs/sync-decisions/2026-10-12-copy.md',
        '## Changed Code\n\n## Checked Documentation\n\n## Decision\n\n## Reviewer\n'
      );

      const json = runDocsCheck(repo, ['--json']);
      expect(json.status).toBe(1);
      expect(JSON.parse(String(json.stdout)).errors).toEqual([
        { type: 'diverged-copy', files: [{ source, copy, state, path: target }] }
      ]);

      const text = runDocsCheck(repo);
      expect(text.status).toBe(1);
      expect(text.stderr).toContain(`- ${advice}`);
      expect(text.stderr).not.toContain('docs/sync-decisions/');
    });

    it('reports a diverged copy alongside other errors and keeps their sync decision hint', async () => {
      const repo = await makeRepo();
      await writeFile(repo, source, '# Hooks\n');
      await writeFile(repo, copy, '# Old hooks\n');
      await writeFile(repo, 'src/index.ts');

      const json = runDocsCheck(repo, ['--json']);
      expect(json.status).toBe(1);
      expect(JSON.parse(String(json.stdout)).errors.map((error: { type: string }) => error.type)).toEqual([
        'diverged-copy',
        'missing-documentation'
      ]);

      const text = runDocsCheck(repo);
      expect(text.status).toBe(1);
      expect(text.stderr).toContain('Code changes require documentation sync:');
      expect(text.stderr).toContain(`- ${copy} differs from ${source}: copy ${source} over it`);
      expect(text.stderr).toContain(syncDecisionHint);
    });
  });

  it('honors --base by including diff against the base ref alongside working-tree changes', async () => {
    const repo = await makeRepo();
    await writeFile(repo, 'baseline.txt', 'baseline\n');
    commit(repo, 'baseline');

    await writeFile(repo, 'src/index.ts', 'export const x = 1;\n');
    await writeFile(repo, 'docs/cli-contract.md', 'docs\n');
    await writeFile(repo, 'README.md', 'readme\n');
    await writeFile(repo, 'skills/chora/SKILL.md', 'skill\n');
    await writeFile(repo, 'docs/json-schemas/config-result.schema.json', '{}\n');
    await writeFile(repo, 'docs/json-schemas/business-registry.schema.json', '{}\n');
    await writeFile(repo, 'docs/json-schemas/start-result.schema.json', '{}\n');
    await writeFile(repo, 'docs/json-schemas/add-repo-result.schema.json', '{}\n');
    await writeFile(repo, 'docs/json-schemas/doctor-result.schema.json', '{}\n');
    await writeFile(repo, 'docs/json-schemas/business-add-result.schema.json', '{}\n');
    await writeFile(repo, 'docs/json-schemas/business-list-result.schema.json', '{}\n');
    await writeFile(repo, 'docs/json-schemas/business-show-result.schema.json', '{}\n');
    commit(repo, 'feature');

    const noBaseClean = runDocsCheck(repo, ['--json']);
    expect(noBaseClean.status).toBe(0);
    const noBaseParsed = JSON.parse(String(noBaseClean.stdout));
    expect(noBaseParsed.baseRef).toBeNull();
    expect(noBaseParsed.changed).toEqual([]);

    const withBase = runDocsCheck(repo, ['--base', 'HEAD~1', '--json']);
    expect(withBase.status).toBe(0);
    const parsed = JSON.parse(String(withBase.stdout));
    expect(parsed.baseRef).toBe('HEAD~1');
    expect(parsed.changed).toEqual(expect.arrayContaining(['src/index.ts', 'docs/cli-contract.md']));

    const bareRepo = await makeRepo();
    await writeFile(bareRepo, 'baseline.txt', 'baseline\n');
    commit(bareRepo, 'baseline');
    await writeFile(bareRepo, 'src/index.ts', 'export const x = 1;\n');
    commit(bareRepo, 'feature-no-docs');

    const missing = runDocsCheck(bareRepo, ['--base=HEAD~1']);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('docs/cli-contract.md');
  });
});
