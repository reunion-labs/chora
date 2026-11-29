#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJsonPath = path.join(repoRoot, 'package.json');
// The skill directory is named after the CLI: the single bin of the package.
const [binName = ''] = Object.keys(JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).bin ?? {});
const skillDir = process.argv[2] || `skills/${binName}`;
const absoluteSkillDir = path.resolve(skillDir);
const skillFile = path.join(absoluteSkillDir, 'SKILL.md');
const openaiYamlFile = path.join(absoluteSkillDir, 'agents', 'openai.yaml');
const errors = [];
let skillName = binName;

function readFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    errors.push(`Missing or unreadable file: ${file}`);
    return null;
  }
}

const skillContent = readFile(skillFile);
if (skillContent) {
  const match = skillContent.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) {
    errors.push('SKILL.md must start with YAML frontmatter delimited by ---');
  } else {
    let frontmatter = {};
    try {
      frontmatter = YAML.parse(match[1]) || {};
    } catch (error) {
      errors.push(`Invalid SKILL.md frontmatter YAML: ${error.message}`);
    }
    if (!/^[a-z0-9-]+$/.test(String(frontmatter.name || ''))) {
      errors.push('SKILL.md frontmatter name must use lowercase letters, digits, and hyphens only');
    }
    skillName = String(frontmatter.name || binName);
    if (!frontmatter.description || String(frontmatter.description).trim().length < 20) {
      errors.push('SKILL.md frontmatter description must be present and descriptive');
    }
    const allowedKeys = new Set(['name', 'description', 'metadata']);
    const extraKeys = Object.keys(frontmatter).filter((key) => !allowedKeys.has(key));
    if (extraKeys.length > 0) {
      errors.push(
        `SKILL.md frontmatter may only contain: ${[...allowedKeys].join(', ')}. Found extra: ${extraKeys.join(', ')}`
      );
    }
    const metadata = frontmatter.metadata;
    if (metadata === undefined) {
      errors.push(
        'SKILL.md frontmatter must define metadata.version mirroring package.json version (run `pnpm sync:skill-version`)'
      );
    } else if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
      errors.push('SKILL.md frontmatter metadata must be a mapping');
    } else {
      const version = metadata.version;
      if (typeof version !== 'string' || version.trim().length === 0) {
        errors.push('SKILL.md frontmatter metadata.version must be a non-empty string');
      } else {
        let pkgVersion = null;
        try {
          const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
          pkgVersion = pkg.version;
        } catch (error) {
          errors.push(`Could not read ${packageJsonPath} for version comparison: ${error.message}`);
        }
        if (pkgVersion !== null && pkgVersion !== version) {
          errors.push(
            `SKILL.md frontmatter metadata.version (${version}) does not match package.json (${pkgVersion}); run \`pnpm sync:skill-version\``
          );
        }
      }
    }
    if (!match[2].trim()) {
      errors.push('SKILL.md body must not be empty');
    }
  }
}

const openaiYamlContent = readFile(openaiYamlFile);
if (openaiYamlContent) {
  let openaiYaml = {};
  try {
    openaiYaml = YAML.parse(openaiYamlContent) || {};
  } catch (error) {
    errors.push(`Invalid agents/openai.yaml: ${error.message}`);
  }
  const iface = openaiYaml.interface || {};
  if (!iface.display_name) {
    errors.push('agents/openai.yaml interface.display_name is required');
  }
  if (!iface.short_description) {
    errors.push('agents/openai.yaml interface.short_description is required');
  }
  if (!String(iface.default_prompt || '').includes(`$${skillName}`)) {
    errors.push(`agents/openai.yaml interface.default_prompt must mention $${skillName}`);
  }
}

if (errors.length > 0) {
  console.error('skill:check failed');
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exitCode = 1;
} else {
  console.log(`skill:check passed for ${path.relative(process.cwd(), absoluteSkillDir) || '.'}`);
}
