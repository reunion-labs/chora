#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML, { Scalar, YAMLMap } from 'yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The skill directory is named after the CLI: the single bin of the package. */
function skillFileOf(packageJson) {
  const [binName = ''] = Object.keys(JSON.parse(fs.readFileSync(packageJson, 'utf8')).bin ?? {});
  return path.join(path.dirname(packageJson), 'skills', binName, 'SKILL.md');
}

function parseArgs(argv) {
  const args = {
    check: false,
    dryRun: false,
    packageJson: path.join(repoRoot, 'package.json'),
    skillFiles: null
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--check') {
      args.check = true;
    } else if (flag === '--dry-run') {
      args.dryRun = true;
    } else if (flag === '--package-json') {
      args.packageJson = path.resolve(argv[++i] || '');
    } else if (flag === '--skill-file') {
      args.skillFiles = [path.resolve(argv[++i] || '')];
    } else {
      fail(`unknown argument: ${flag}`);
    }
  }
  args.skillFiles ??= [skillFileOf(args.packageJson)];
  args.skillFiles ??= [skillFileOf(args.packageJson)];
  return args;
}

function fail(message) {
  console.error(`sync-skill-version: ${message}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const pkg = JSON.parse(fs.readFileSync(args.packageJson, 'utf8'));
const targetVersion = pkg.version;
if (typeof targetVersion !== 'string' || targetVersion.length === 0) {
  fail(`${args.packageJson} version must be a non-empty string`);
}

const updates = args.skillFiles.map((skillFile) => {
  const content = fs.readFileSync(skillFile, 'utf8');
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) fail(`${skillFile} must start with YAML frontmatter delimited by ---`);
  const doc = YAML.parseDocument(match[1]);
  if (doc.errors.length > 0) fail(`invalid SKILL.md frontmatter YAML: ${doc.errors[0].message}`);
  const metadata = doc.get('metadata', true);
  if (metadata !== undefined && !(metadata instanceof YAMLMap)) {
    fail('SKILL.md frontmatter metadata must be a mapping (got a non-map value)');
  }
  const currentNode = doc.getIn(['metadata', 'version'], true);
  if (currentNode !== undefined && !(currentNode instanceof Scalar)) {
    fail('SKILL.md frontmatter metadata.version must be a scalar string');
  }
  const currentVersion = currentNode ? currentNode.value : undefined;
  if (currentVersion !== undefined && typeof currentVersion !== 'string') {
    fail('SKILL.md frontmatter metadata.version must be a string');
  }
  const versionScalar = new Scalar(targetVersion);
  versionScalar.type = Scalar.QUOTE_DOUBLE;
  doc.setIn(['metadata', 'version'], versionScalar);
  const frontmatter = doc.toString({ lineWidth: 0 }).replace(/\s*$/, '');
  return { skillFile, currentVersion, content: `---\n${frontmatter}\n---\n${match[2]}` };
});

for (const { skillFile, currentVersion, content } of updates) {
  if (currentVersion === targetVersion) {
    console.log(`sync-skill-version: SKILL.md metadata.version already matches package.json (${targetVersion}).`);
  } else if (args.check) {
    console.error(`sync-skill-version: SKILL.md metadata.version (${currentVersion ?? '<unset>'}) does not match package.json (${targetVersion}). Run \`pnpm sync:skill-version\` to update.`);
    process.exitCode = 1;
  } else if (args.dryRun) {
    console.log(`sync-skill-version: would update SKILL.md metadata.version ${currentVersion ?? '<unset>'} -> ${targetVersion} (dry-run).`);
  } else {
    fs.writeFileSync(skillFile, content);
    console.log(`sync-skill-version: SKILL.md metadata.version updated ${currentVersion ?? '<unset>'} -> ${targetVersion}.`);
  }
}
