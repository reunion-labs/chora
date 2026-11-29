import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// The tool is exercised on a fixture tree with made-up product names, so this file
// never names the real product (the tool would rewrite it).
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(packageRoot, 'scripts', 'rename.mjs');
const temporaries: string[] = [];

afterEach(() => {
  for (const directory of temporaries.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function identityBlock(name: string, display: string, packageName: string, legacy: string[]): string {
  return [
    'export const DEFAULT_IDENTITY: ProductIdentity = {',
    `  name: '${name}',`,
    `  displayName: '${display}',`,
    `  packageName: '${packageName}',`,
    `  legacyNames: [${legacy.map((item) => `'${item}'`).join(', ')}]`,
    '};'
  ].join('\n');
}

const FIXTURE_FILES: Record<string, (name: string) => string> = {
  'package.json': () => `${JSON.stringify({ name: 'alpha-tool', version: '1.0.0', bin: { 'alpha-tool': 'dist/launcher.js' }, scripts: { 'skill:check': 'node check.mjs skills/alpha-tool' } }, null, 2)}\n`,
  'src/identity.ts': () => `// \`alpha-tool\` -> \`ALPHA_TOOL_\`.\n${identityBlock('alpha-tool', 'Alpha Tool', 'alpha-tool', [])}\nexport const other = 'alpha-tool';\n`,
  'skills/alpha-tool/SKILL.md': () => '---\nname: alpha-tool\ndescription: Use alpha-tool to manage things.\n---\n\n# Alpha Tool guide\n\nRun `alpha-tool status`.\n',
  'skills/alpha-tool/agents/openai.yaml': () => 'interface:\n  display_name: "Alpha Tool guide"\n  default_prompt: "Use $alpha-tool."\n',
  'docs/alpha-tool-overview.md': () => [
    '# Alpha Tool',
    'Set `ALPHA_TOOL_ROOT`; the directory is `.alpha-tool/`, the mirror remote `alpha-tool-source`, refs `refs/alpha-tool/`.',
    'Result type AlphaToolResult and AlphaToolConfig.',
    'Not touched: alpha-tools, myalpha-tool, ALPHA_TOOLS, XALPHA_TOOL_Y, AlphaToolbox.',
    ''
  ].join('\n'),
  'README.md': () => 'Install with `npm i -g alpha-tool`, then run `alpha-tool init`.\n',
  'notes/legacy.md': () => 'This allowlisted file keeps alpha-tool and ALPHA_TOOL_ROOT.\n',
  'docs/kept.md': () => [
    'before alpha-tool',
    'kept alpha-tool <!-- rename:keep -->',
    '<!-- rename:keep-begin -->',
    'region alpha-tool and Alpha Tool',
    '<!-- rename:keep-end -->',
    'after alpha-tool',
    ''
  ].join('\n'),
  'scripts/rename-allowlist.json': () => `${JSON.stringify({ files: ['notes/legacy.md', 'docs/*.legacy.txt', 'archive/'], legacyFiles: ['tests/identity.test.txt'] })}\n`,
  'tests/identity.test.txt': () => 'Default alpha-tool still reads the older-tool names.\n',
  'docs/guide.legacy.txt': () => 'alpha-tool glob-allowlisted\n',
  'archive/old.md': () => 'alpha-tool prefix-allowlisted\n',
  'node_modules/dep/index.md': () => 'alpha-tool in a dependency\n',
  'dist/out.js': () => "console.log('alpha-tool');\n",
  'coverage/report.txt': () => 'alpha-tool coverage\n'
};

function makeFixture(files: Record<string, (name: string) => string> = FIXTURE_FILES): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-tool-'));
  temporaries.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content('alpha-tool'));
  }
  fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([0x61, 0x6c, 0x70, 0x68, 0x61, 0x2d, 0x74, 0x6f, 0x6f, 0x6c, 0x00, 0x01]));
  return root;
}

function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else result[path.relative(root, full).split(path.sep).join('/')] = fs.readFileSync(full, 'latin1');
    }
  };
  visit(root);
  return result;
}

function run(root: string | null, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [script, ...(root ? ['--root', root] : []), ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('rename tool', () => {
  it('rewrites the identity, package, skill, paths and text, and leaves the protected parts alone', () => {
    const root = makeFixture();
    const before = snapshot(root);
    const result = run(root, '--to', 'beta-tool', '--display', 'Beta Tool', '--package', '@acme/beta-tool', '--keep-legacy');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('identity alpha-tool -> beta-tool (display "Beta Tool", package @acme/beta-tool, legacy [alpha-tool])');
    const after = snapshot(root);

    // Identity declaration: the old name moves into legacyNames; the rest of the file is rewritten.
    expect(after['src/identity.ts']).toBe(`// \`beta-tool\` -> \`BETA_TOOL_\`.\n${identityBlock('beta-tool', 'Beta Tool', '@acme/beta-tool', ['alpha-tool'])}\nexport const other = 'beta-tool';\n`);
    // package.json: name and bin; the script text follows the name.
    expect(JSON.parse(after['package.json'])).toEqual({
      name: '@acme/beta-tool', version: '1.0.0', bin: { 'beta-tool': 'dist/launcher.js' }, scripts: { 'skill:check': 'node check.mjs skills/beta-tool' }
    });
    // The skill directory, its frontmatter name and the agent metadata.
    expect(after['skills/beta-tool/SKILL.md']).toBe('---\nname: beta-tool\ndescription: Use beta-tool to manage things.\n---\n\n# Beta Tool guide\n\nRun `beta-tool status`.\n');
    expect(after['skills/beta-tool/agents/openai.yaml']).toBe('interface:\n  display_name: "Beta Tool guide"\n  default_prompt: "Use $beta-tool."\n');
    expect(Object.keys(after).some((file) => file.startsWith('skills/alpha-tool'))).toBe(false);
    // A file name that carries the name moves too; word boundaries hold.
    expect(after['docs/beta-tool-overview.md']).toBe([
      '# Beta Tool',
      'Set `BETA_TOOL_ROOT`; the directory is `.beta-tool/`, the mirror remote `beta-tool-source`, refs `refs/beta-tool/`.',
      'Result type BetaToolResult and BetaToolConfig.',
      'Not touched: alpha-tools, myalpha-tool, ALPHA_TOOLS, XALPHA_TOOL_Y, AlphaToolbox.',
      ''
    ].join('\n'));
    expect(after['README.md']).toBe('Install with `npm i -g beta-tool`, then run `beta-tool init`.\n');
    // Protected: allowlist (exact, glob, prefix), the line marker and the marker region.
    for (const file of ['notes/legacy.md', 'docs/guide.legacy.txt', 'archive/old.md', 'scripts/rename-allowlist.json']) expect(after[file]).toBe(before[file]);
    // A legacy-name file is rewritten for the current name; its legacy spelling stays.
    expect(after['tests/identity.test.txt']).toBe('Default beta-tool still reads the older-tool names.\n');
    // Keep markers protect legacy names only: the current name on a kept line is rewritten too.
    expect(after['docs/kept.md']).toBe(before['docs/kept.md'].replaceAll('alpha-tool', 'beta-tool').replace('Alpha Tool', 'Beta Tool'));
    // Never touched: excluded directories and binary files.
    for (const file of ['node_modules/dep/index.md', 'dist/out.js', 'coverage/report.txt', 'bin.dat']) expect(after[file]).toBe(before[file]);
    // The renamed tree agrees with its identity, and the legacy name is allowed where it is kept.
    expect(run(root, '--check').status).toBe(0);
    const checked = run(root, '--check');
    expect(checked.stdout).toContain('ok, every name agrees with the identity beta-tool');
  });

  it('renames there and back to the original tree', () => {
    const root = makeFixture();
    const before = snapshot(root);
    expect(run(root, '--to', 'beta-tool', '--display', 'Beta Tool', '--keep-legacy').status).toBe(0);
    const forward = snapshot(root);
    expect(forward['package.json']).toContain('"name": "beta-tool"');
    expect(run(root, '--to', 'alpha-tool', '--display', 'Alpha Tool').status).toBe(0);
    const back = snapshot(root);
    // Back to the original, apart from the Markdown that the kept region protected and re-serialized JSON formatting.
    expect(back).toEqual(before);
  });

  it('moves a scoped package in step with the name and leaves other packages of the scope alone', () => {
    const root = makeFixture({
      'package.json': () => `${JSON.stringify({ name: '@org/alpha-tool', bin: { 'alpha-tool': 'x.js' } }, null, 2)}\n`,
      'src/identity.ts': () => `${identityBlock('alpha-tool', 'Alpha Tool', '@org/alpha-tool', [])}\n`,
      'README.md': () => 'Install `@org/alpha-tool`, run `alpha-tool`, not `@org/alpha-tool-plugin` or `@org/alpha-tool_x`.\n'
    });
    expect(run(root, '--to', 'beta-tool', '--package', '@org/beta-tool').status).toBe(0);
    expect(snapshot(root)['README.md']).toBe('Install `@org/beta-tool`, run `beta-tool`, not `@org/alpha-tool-plugin` or `@org/alpha-tool_x`.\n');
    expect(snapshot(root)['src/identity.ts']).toBe(`${identityBlock('beta-tool', 'Beta Tool', '@org/beta-tool', [])}\n`);
  });

  describe('module specifiers', () => {
    const files: Record<string, (name: string) => string> = {
      'package.json': () => `${JSON.stringify({ name: 'alpha-tool', bin: { 'alpha-tool': 'dist/launcher.js' }, exports: { '.': './dist/index.js', './plugin': './dist/plugin.js', './testing': './dist/testing.js', './package.json': './package.json' } }, null, 2)}\n`,
      'src/identity.ts': () => `${identityBlock('alpha-tool', 'Alpha Tool', 'alpha-tool', [])}\n`,
      'plugin/package.json': () => `${JSON.stringify({ name: 'alpha-plugin', dependencies: { 'alpha-tool': 'workspace:*' }, bin: { 'alpha-tool': 'dist/x.js' } }, null, 2)}\n`,
      'plugin/src/use.ts': () => [
        "import { x } from 'alpha-tool';",
        'import type { P } from "alpha-tool/plugin";',
        "import { t } from 'alpha-tool/testing';",
        "const later = await import('alpha-tool/testing');",
        "const cjs = require('alpha-tool');",
        "vi.mock('alpha-tool/plugin', () => ({}));",
        "const cli = ['node', 'alpha-tool', 'ls'];",
        "program.name('alpha-tool');",
        'Run `alpha-tool status`; subpaths alpha-tool/plugin and alpha-tool/testing.',
        'Not a subpath: alpha-tool/pluginx and alpha-tool/other and src/alpha-tool/plugin.',
        ''
      ].join('\n')
    };

    it('follows --package, not the CLI name, and goes back with the original tree', () => {
      const root = makeFixture(files);
      const before = snapshot(root);
      const result = run(root, '--to', 'acme', '--package', '@acme/acme');
      expect(result.status, result.stderr).toBe(0);
      const after = snapshot(root);
      expect(after['plugin/src/use.ts']).toBe([
        "import { x } from '@acme/acme';",
        'import type { P } from "@acme/acme/plugin";',
        "import { t } from '@acme/acme/testing';",
        "const later = await import(" + "'@acme/acme/testing');",
        "const cjs = require('@acme/acme');",
        "vi.mock('@acme/acme/plugin', () => ({}));",
        "const cli = ['node', 'acme', 'ls'];",
        "program.name('acme');",
        'Run `acme status`; subpaths @acme/acme/plugin and @acme/acme/testing.',
        'Not a subpath: acme/pluginx and acme/other and src/acme/plugin.',
        ''
      ].join('\n'));
      const plugin = JSON.parse(after['plugin/package.json']);
      expect(plugin.dependencies).toEqual({ '@acme/acme': 'workspace:*' });
      expect(plugin.bin).toEqual({ acme: 'dist/x.js' });
      expect(JSON.parse(after['package.json'])).toMatchObject({ name: '@acme/acme', bin: { acme: 'dist/launcher.js' } });
      expect(run(root, '--check').status).toBe(0);
      expect(run(root, '--to', 'alpha-tool').status).toBe(0);
      expect(snapshot(root)).toEqual(before);
    });

    it('rewrites every occurrence as the CLI name when package and CLI name stay the same', () => {
      const root = makeFixture(files);
      expect(run(root, '--to', 'acme').status).toBe(0);
      const use = snapshot(root)['plugin/src/use.ts'];
      expect(use).toContain("import { x } from 'acme';");
      expect(use).toContain("import('acme/testing')");
    });

    it('does not treat a package without exports or without a package.json as having subpaths', () => {
      const root = makeFixture({
        'package.json': () => `${JSON.stringify({ name: 'alpha-tool', bin: { 'alpha-tool': 'x.js' } })}\n`,
        'src/identity.ts': () => `${identityBlock('alpha-tool', 'Alpha Tool', 'alpha-tool', [])}\n`,
        'src/a.ts': () => "import a from 'alpha-tool'; // alpha-tool/plugin\n"
      });
      expect(run(root, '--to', 'acme', '--package', '@acme/acme').status).toBe(0);
      expect(snapshot(root)['src/a.ts']).toBe("import a from '@acme/acme'; // acme/plugin\n");
      const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-tool-'));
      temporaries.push(bare);
      fs.mkdirSync(path.join(bare, 'src'));
      fs.writeFileSync(path.join(bare, 'src/identity.ts'), `${identityBlock('alpha-tool', 'Alpha Tool', 'alpha-tool', [])}\n`);
      fs.writeFileSync(path.join(bare, 'src/a.ts'), "import a from 'alpha-tool/plugin';\n");
      expect(run(bare, '--to', 'acme', '--package', '@acme/acme').status).toBe(0);
      expect(snapshot(bare)['src/a.ts']).toBe("import a from '@acme/acme/plugin';\n");
    });
  });

  it('protects only the legacy names on kept lines and in kept regions, in every spelling, and rewrites the current name there', () => {
    const lines = (name: string, display: string, pascal: string, env: string, legacy: string[]) => [
      `outside ${name}`,
      `line ${name}, ${legacy[0]}, ${legacy[1]}, ${legacy[2]}, ${legacy[3]} <!-- rename:keep -->`,
      '<!-- rename:keep-begin -->',
      `region ${name} ${display} ${pascal}Result ${env}_ROOT`,
      `legacy ${legacy[0]} ${legacy[1]} ${legacy[2]} ${legacy[3]}`,
      '<!-- rename:keep-end -->',
      ''
    ].join('\n');
    const legacy = ['older-tool', 'Older Tool', 'OlderToolResult', 'OLDER_TOOL_ROOT'];
    const root = makeFixture({
      'src/identity.ts': () => `${identityBlock('alpha-tool', 'Alpha Tool', 'alpha-tool', ['older-tool'])}\n`,
      'docs/kept-legacy.md': () => lines('alpha-tool', 'Alpha Tool', 'AlphaTool', 'ALPHA_TOOL', legacy)
    });
    expect(run(root, '--to', 'beta-tool').status).toBe(0);
    expect(snapshot(root)['docs/kept-legacy.md']).toBe(lines('beta-tool', 'Beta Tool', 'BetaTool', 'BETA_TOOL', legacy));
    expect(run(root, '--check').status).toBe(0);
  });

  it('keeps the legacy names already listed and drops the new name from them', () => {
    const root = makeFixture({
      'package.json': () => `${JSON.stringify({ name: 'alpha-tool', bin: { 'alpha-tool': 'x.js' } })}\n`,
      'src/identity.ts': () => `${identityBlock('alpha-tool', 'Alpha Tool', 'alpha-tool', ['older', 'beta-tool'])}\n`
    });
    expect(run(root, '--to', 'beta-tool', '--keep-legacy').status).toBe(0);
    expect(snapshot(root)['src/identity.ts']).toBe(`${identityBlock('beta-tool', 'Beta Tool', 'beta-tool', ['alpha-tool', 'older'])}\n`);
  });

  it('shows what it would do with --dry-run and changes nothing', () => {
    const root = makeFixture();
    const before = snapshot(root);
    const result = run(root, '--to', 'beta-tool', '--dry-run');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('would update README.md');
    expect(result.stdout).toContain('would rename skills/alpha-tool -> skills/beta-tool');
    expect(result.stdout).toContain('dry-run: identity alpha-tool -> beta-tool');
    expect(snapshot(root)).toEqual(before);
  });

  describe('--check', () => {
    function checked(mutate: (root: string) => void, ...args: string[]): { status: number | null; stderr: string; stdout: string } {
      const root = makeFixture();
      mutate(root);
      return run(root, '--check', ...args);
    }
    const write = (root: string, file: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    };
    const withLegacy = (root: string) => write(root, 'src/identity.ts', `${identityBlock('alpha-tool', 'Alpha Tool', 'alpha-tool', ['older-tool'])}\n`);

    it('passes on a consistent tree', () => {
      expect(checked(() => undefined)).toMatchObject({ status: 0 });
    });

    it('reports a legacy name that is spelled in any form outside the allowlist, with file and line', () => {
      for (const [text, label] of [['older-tool', 'kebab'], ['OLDER_TOOL_ROOT', 'env'], ['Older Tool', 'display'], ['OlderToolResult', 'pascal']]) {
        const result = checked((root) => {
          withLegacy(root);
          write(root, 'docs/notes.md', `fine\nuses ${text} here\n`);
        });
        expect(result.status, label).toBe(1);
        expect(result.stderr, label).toContain(`docs/notes.md:2: uses ${text} here`);
        expect(result.stderr).toContain('1 problem(s); current identity is alpha-tool');
      }
    });

    it('does not report a legacy name inside a word, in a protected place or in the declaration itself', () => {
      const result = checked((root) => {
        withLegacy(root);
        write(root, 'docs/ok.md', 'xolder-tool, older-tools, OlderToolbox\nolder-tool <!-- rename:keep -->\n<!-- rename:keep-begin -->\nolder-tool\n<!-- rename:keep-end -->\n');
        write(root, 'notes/legacy.md', 'older-tool is allowlisted\n');
        write(root, 'tests/identity.test.txt', 'older-tool is a legacy-name file\n');
      });
      expect(result.status, result.stderr).toBe(0);
    });

    it('reports a path that names a legacy identity, but not an allowlisted one', () => {
      const result = checked((root) => {
        withLegacy(root);
        write(root, 'docs/older-tool-guide.md', 'clean\n');
        write(root, 'archive/older-tool.md', 'clean\n');
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('docs/older-tool-guide.md: the path names another identity');
      expect(result.stderr).not.toContain('archive/older-tool.md');
    });

    it('fails on an unclosed keep-begin marker, and a rename warns about it', () => {
      const root = makeFixture();
      const begin = ['rename', 'keep-begin'].join(':');
      const open = ['top alpha-tool', `<!-- ${begin} -->`, 'never closed alpha-tool', ''].join('\n');
      fs.writeFileSync(path.join(root, 'docs/open.md'), open);
      const result = run(root, '--check');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('docs/open.md:2: unclosed keep-begin marker');
      const renamed = run(root, '--to', 'beta-tool');
      expect(renamed.status).toBe(0);
      expect(renamed.stderr).toContain('rename: warning: docs/open.md:2: unclosed keep-begin marker');
      expect(snapshot(root)['docs/open.md']).toBe(open.replaceAll('alpha-tool', 'beta-tool'));
    });

    it('takes more names to look for with --also', () => {
      const result = checked((root) => write(root, 'docs/notes.md', 'mentions stray-name\n'), '--also', 'stray-name');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('docs/notes.md:1: mentions stray-name');
    });

    it('looks for --also names on kept lines too, since a keep marker protects only legacy names', () => {
      const begin = ['rename', 'keep-begin'].join(':'), end = ['rename', 'keep-end'].join(':'), keep = ['rename', 'keep'].join(':');
      const files = (root: string) => {
        withLegacy(root);
        write(root, 'docs/kept.md', [`older-tool and stray-name <!-- ${keep} -->`, `<!-- ${begin} -->`, 'older-tool', 'stray-name here', `<!-- ${end} -->`, 'older-tool only <!-- ' + keep + ' -->', ''].join('\n'));
      };
      expect(checked(files).status).toBe(0);
      const result = checked(files, '--also', 'stray-name');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('docs/kept.md:1: older-tool and stray-name');
      expect(result.stderr).toContain('docs/kept.md:4: stray-name here');
      expect(result.stderr).not.toContain('docs/kept.md:3');
      expect(result.stderr).not.toContain('docs/kept.md:6');
      expect(result.stderr).toContain('2 problem(s)');
    });

    it('reports package.json, skill directory and frontmatter that disagree with the identity', () => {
      const packageName = checked((root) => write(root, 'package.json', `${JSON.stringify({ name: 'wrong', bin: { 'alpha-tool': 'x.js' } })}\n`));
      expect(packageName.stderr).toContain('package.json: name is wrong, the identity says alpha-tool');
      const bin = checked((root) => write(root, 'package.json', `${JSON.stringify({ name: 'alpha-tool', bin: { other: 'x.js', 'alpha-tool': 'x.js' } })}\n`));
      expect(bin.stderr).toContain('package.json: bin is [other, alpha-tool], the identity says alpha-tool');
      const noBin = checked((root) => write(root, 'package.json', `${JSON.stringify({ name: 'alpha-tool' })}\n`));
      expect(noBin.stderr).toContain('package.json: bin is [], the identity says alpha-tool');
      const skills = checked((root) => fs.mkdirSync(path.join(root, 'skills', 'extra')));
      expect(skills.stderr).toContain('skills/: directories are [alpha-tool, extra], the identity says alpha-tool');
      const frontmatter = checked((root) => write(root, 'skills/alpha-tool/SKILL.md', '---\nname: other\n---\n'));
      expect(frontmatter.stderr).toContain('skills/alpha-tool/SKILL.md: frontmatter name is other');
      const missing = checked((root) => write(root, 'skills/alpha-tool/SKILL.md', 'no frontmatter\n'));
      expect(missing.stderr).toContain('frontmatter name is <missing>');
      for (const result of [packageName, bin, noBin, skills, frontmatter, missing]) expect(result.status).toBe(1);
    });

    it('is fine without a package.json, a skills directory or an allowlist', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-tool-'));
      temporaries.push(root);
      write(root, 'src/identity.ts', `${identityBlock('alpha-tool', 'Alpha Tool', 'alpha-tool', [])}\n`);
      expect(run(root, '--check').status).toBe(0);
    });
  });

  describe('usage and failures', () => {
    it('prints usage for --help', () => {
      const result = run(null, '--help');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('rename.mjs --to <name>');
      expect(run(null, '-h').status).toBe(0);
    });

    it.each([
      [[], '--to <name> or --check is required'],
      [['--bogus'], 'unknown argument: --bogus'],
      [['--to'], '--to requires a value'],
      [['--to', '--keep-legacy'], '--to requires a value'],
      [['--to', 'Bad_Name'], '--to must be lowercase letters, digits and hyphens: Bad_Name'],
      [['--to', 'beta-tool', '--package', 'Not A Package'], '--package is not a valid npm package name: Not A Package'],
      [['--to', 'alpha-tool'], 'the identity is already alpha-tool'],
      [['--check', '--to', 'beta-tool'], '--check does not take --to']
    ])('rejects %j with exit 2', (args, message) => {
      const root = makeFixture();
      const result = run(root, ...(args as string[]));
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(message);
      expect(result.stderr).toContain('Usage:');
    });

    it('fails with exit 1 when the identity declaration is missing or incomplete', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-tool-'));
      temporaries.push(root);
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/identity.ts'), 'export const x = 1;\n');
      expect(run(root, '--check')).toMatchObject({ status: 1, stderr: expect.stringContaining('DEFAULT_IDENTITY declaration not found') });
      fs.writeFileSync(path.join(root, 'src/identity.ts'), "export const DEFAULT_IDENTITY: ProductIdentity = {\n  name: 'a',\n};\n");
      expect(run(root, '--check').stderr).toContain('DEFAULT_IDENTITY.displayName not found');
      fs.writeFileSync(path.join(root, 'src/identity.ts'), "export const DEFAULT_IDENTITY: ProductIdentity = {\n  name: 'a', displayName: 'A', packageName: 'a',\n};\n");
      expect(run(root, '--check').stderr).toContain('DEFAULT_IDENTITY.legacyNames not found');
    });
  });

  it('agrees with the real package: the working tree uses one identity', () => {
    const result = run(null, '--check');
    expect(result.status, result.stderr).toBe(0);
  });
});
