import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8')) as { scripts: Record<string, string> };

describe('package scripts', () => {
  it('ends docs:check with the sync check so `-- --base <ref>` reaches it and not the rename check', () => {
    expect(manifest.scripts['docs:check']).toBe('node scripts/rename.mjs --check && node scripts/docs-check.mjs');
  });
});
