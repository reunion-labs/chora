import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = path.dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(fs.readFileSync(path.join(src, '..', 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>; devDependencies: Record<string, string>; peerDependencies?: Record<string, string>;
};

// This file is left out: its synthetic examples contain the very imports it forbids.
function sourceFiles(): string[] {
  return (fs.readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts') && file !== 'plugin-boundaries.test.ts').map((file) => file.split(path.sep).join('/'));
}

/** Every module specifier a file imports or re-exports, static or dynamic, type-only included. */
function specifiers(text: string): string[] {
  const found: string[] = [];
  const statements = /^[ \t]*(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|^[ \t]*import\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/gm;
  for (const match of text.matchAll(statements)) found.push(match[1] ?? match[2] ?? match[3]);
  return found;
}

const TYPE_AND_TEST_SCOPES = /^@(types|vitest)\//;

/** A scoped package or a plugin package: the core imports neither (its few dependencies are unscoped). */
function isScopedOrPlugin(specifier: string): boolean {
  return /^@[^/]+\//.test(specifier) || /(^|[/-])plugin-(?!api(\.|$))[a-z]/.test(specifier);
}

/**
 * Violations of the core's boundary: it depends on no plugin and on nothing of a
 * package scope, and its shipped code never imports its own test helpers; `files`
 * maps a path relative to src to its text.
 */
function boundaryViolations(files: Record<string, string>): string[] {
  const violations: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    for (const specifier of specifiers(text)) {
      if (isScopedOrPlugin(specifier)) violations.push(`${file} imports ${specifier}; the core depends on no plugin or scoped package`);
      else if (specifier.startsWith('.') && /(^|\/)plugins\//.test(specifier)) violations.push(`${file} imports ${specifier}; the core has no bundled plugin sources`);
      else if (specifier.startsWith('.') && /(^|\/)testing\//.test(specifier) && !file.startsWith('testing/') && !file.endsWith('.test.ts')) violations.push(`${file} imports test helpers ${specifier}`);
    }
  }
  return violations;
}

describe('core import boundaries', () => {
  it('imports no plugin, no scoped package and no plugin source, and ships no test helper use', () => {
    const files = Object.fromEntries(sourceFiles().map((file) => [file, fs.readFileSync(path.join(src, file), 'utf8')]));
    expect(Object.keys(files)).toContain('plugin-api.ts');
    expect(Object.keys(files)).toContain('testing/index.ts');
    expect(boundaryViolations(files)).toEqual([]);
  });

  it('declares no dependency on a plugin or on a scoped package', () => {
    const declared = [...Object.keys(packageJson.dependencies), ...Object.keys(packageJson.devDependencies), ...Object.keys(packageJson.peerDependencies ?? {})];
    expect(declared.filter((name) => isScopedOrPlugin(name) && !TYPE_AND_TEST_SCOPES.test(name))).toEqual([]);
  });

  it('detects imports across the boundary, in every import form', () => {
    expect(boundaryViolations({
      'task.ts': "import { x } from '@acme/chora-plugin-example';",
      'a/b.ts': "export * from 'chora-plugin-example-internal';\nexport * from '../plugins/example/plan.js';",
      'c.ts': "const m = await import('@acme/other');",
      'd.ts': "import './testing/fakes.js';",
      'e.test.ts': "import { fakePlugin } from './testing/index.js';",
      'testing/index.ts': "import { z } from './fakes.js';\nimport zod from 'zod';\nimport fs from 'node:fs';"
    })).toEqual([
      'task.ts imports @acme/chora-plugin-example; the core depends on no plugin or scoped package',
      'a/b.ts imports chora-plugin-example-internal; the core depends on no plugin or scoped package',
      'a/b.ts imports ../plugins/example/plan.js; the core has no bundled plugin sources',
      'c.ts imports @acme/other; the core depends on no plugin or scoped package',
      'd.ts imports test helpers ./testing/fakes.js'
    ]);
  });
});
