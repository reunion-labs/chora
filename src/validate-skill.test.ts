import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const validateSkillScript = path.join(repoRoot, 'scripts', 'validate-skill.mjs');

async function makeSkill(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-skill-check-'));
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  return dir;
}

function runSkillCheck(dir: string): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [validateSkillScript, dir], {
    cwd: repoRoot,
    encoding: 'utf8'
  });
}

describe('skill validation script', () => {
  it('accepts the bundled chora skill shape', async () => {
    const result = runSkillCheck(path.join(repoRoot, 'skills', 'chora'));

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('skill:check passed');
  });

  it('rejects invalid skill metadata', async () => {
    const dir = await makeSkill({
      'SKILL.md': `---
name: Bad Name
extra: nope
---

Missing description.
`,
      'agents/openai.yaml': `interface:
  display_name: ""
  short_description: ""
  default_prompt: "Use it."
`
    });

    const result = runSkillCheck(dir);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('skill:check failed');
    expect(result.stderr).toContain('description');
    expect(result.stderr).toContain('$Bad Name');
  });
});
