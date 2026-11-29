#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import semver from 'semver';

const rawArgs = process.argv.slice(2);
const args = new Set(rawArgs);
const json = args.has('--json');
function readOptionValue(flag) {
  const inline = rawArgs.find((value) => value.startsWith(`${flag}=`));
  if (inline) {
    return inline.slice(flag.length + 1);
  }
  const index = rawArgs.indexOf(flag);
  if (index >= 0 && index + 1 < rawArgs.length) {
    return rawArgs[index + 1];
  }
  return null;
}
const baseRef = readOptionValue('--base');

function git(args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch {
    return '';
  }
}

function splitLines(value) {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

// A pattern is an exact path, a `dir/` prefix, or a path with `*` (any characters except `/`).
function matches(file, pattern) {
  if (pattern.includes('*')) {
    return new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`).test(file);
  }
  return pattern.endsWith('/') ? file.startsWith(pattern) : file === pattern;
}

function isDocumentation(file) {
  return (
    file === 'README.md' ||
    file === 'AGENTS.md' ||
    file === 'CLAUDE.md' ||
    file.startsWith('docs/') ||
    file.startsWith('examples/') ||
    file.startsWith('skills/')
  );
}

function isProductionSource(file) {
  return file.startsWith('src/') && file.endsWith('.ts') && !file.endsWith('.test.ts');
}

function validateDecisionFile(file) {
  if (!fs.existsSync(path.join(repoRoot, file))) {
    return null;
  }
  const content = fs.readFileSync(path.join(repoRoot, file), 'utf8');
  const requiredSections = ['## Changed Code', '## Checked Documentation', '## Decision', '## Reviewer'];
  const missingSections = requiredSections.filter((section) => !content.includes(section));
  return missingSections.length > 0 ? { file, missingSections } : null;
}

// The package root is the working directory (`pnpm docs:check` runs it there). The
// package may sit inside a larger Git repository (a workspace), so changed paths are
// read relative to it and files outside it are not this package's concern.
const repoRoot = process.cwd();
// The bundled skill is named after the CLI: the single bin of the package this script belongs to.
const scriptPackage = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
const [binName = ''] = Object.keys(JSON.parse(fs.readFileSync(scriptPackage, 'utf8')).bin ?? {});
const SKILL_DIR = `skills/${binName}`;
const SKILL_FILE = `${SKILL_DIR}/SKILL.md`;

const changedFileEntries = [
  ...splitLines(git(['diff', '--relative', '--name-only', '--cached', '--diff-filter=ACMRDTUXB'])),
  ...splitLines(git(['diff', '--relative', '--name-only', '--diff-filter=ACMRDTUXB'])),
  ...splitLines(git(['ls-files', '--others', '--exclude-standard']))
];

if (baseRef) {
  changedFileEntries.push(...splitLines(git(['diff', '--relative', '--name-only', `${baseRef}...HEAD`, '--diff-filter=ACMRDTUXB'])));
}

const changedFiles = new Set(changedFileEntries);

const changed = [...changedFiles].sort();
const documentationChanged = changed.filter(isDocumentation);
const decisionFiles = changed.filter((file) => file.startsWith('docs/sync-decisions/') && file.endsWith('.md'));
const hasDecision = decisionFiles.length > 0;

const rules = [
  {
    name: 'Automatic CLI and bundled Skill updates',
    triggers: ['src/update.ts', 'src/update-store.ts', 'src/worker.ts', 'src/worker-command.ts', 'src/launcher.ts'],
    docs: [
      'README.md', 'docs/cli-contract.md', 'docs/auto-update.md', 'docs/acceptance.md',
      'docs/json-schemas/update-result.schema.json', 'docs/json-schemas/update-result.example.json',
      SKILL_FILE
    ]
  },
  {
    name: 'CLI contract and command surface',
    triggers: ['src/index.ts', 'src/config.ts', 'src/repo-pull.ts', 'src/business.ts'],
    docs: [
      'docs/cli-contract.md',
      'README.md',
      SKILL_FILE,
      'docs/json-schemas/config-result.schema.json',
      'docs/json-schemas/business-registry.schema.json',
      'docs/json-schemas/start-result.schema.json',
      'docs/json-schemas/add-repo-result.schema.json',
      'docs/json-schemas/doctor-result.schema.json',
      'docs/json-schemas/business-add-result.schema.json',
      'docs/json-schemas/business-list-result.schema.json',
      'docs/json-schemas/business-show-result.schema.json'
    ]
  },
  {
    name: 'Plugin API, registry and loading',
    triggers: ['src/plugin-api.ts', 'src/plugins.ts', 'src/checkout-providers.ts', 'src/distribution.ts', 'src/testing/'],
    docs: [
      'docs/plugins.md',
      'docs/cli-contract.md',
      'docs/architecture.md',
      'README.md',
      SKILL_FILE,
      'docs/json-schemas/plugins-list-result.schema.json',
      'docs/json-schemas/plugins-config.schema.json',
      'docs/json-schemas/doctor-result.schema.json'
    ]
  },
  {
    name: 'Terminal launch and coding agent open command',
    triggers: ['src/open.ts', 'src/ide-open.ts', 'src/terminals.ts', 'src/terminal-launchers.ts', 'src/agents.ts', 'src/user-config.ts', 'src/cmux.ts'],
    docs: [
      'docs/cli-contract.md',
      'docs/remote-open.md',
      'README.md',
      SKILL_FILE,
      'docs/acceptance.md',
      'docs/json-schemas/open-result.schema.json'
    ]
  },
  {
    name: 'Remote open and remote task protocol',
    triggers: ['src/remote-*.ts'],
    except: /\.test\.ts$/,
    docs: [
      'docs/remote-open.md',
      'docs/cli-contract.md',
      SKILL_FILE,
      'docs/json-schemas/remote-open-data.schema.json',
      'docs/json-schemas/remote-open-error.schema.json'
    ]
  },
  {
    name: 'Product identity and the rename tool',
    triggers: ['src/identity.ts', 'scripts/rename.mjs'],
    docs: ['docs/architecture.md', 'docs/development.md']
  },
  {
    name: 'Lifecycle Hooks',
    triggers: ['src/hooks*.ts'],
    except: /\.test\.ts$/,
    docs: ['docs/lifecycle-hooks.md', `${SKILL_DIR}/references/lifecycle-hooks.md`]
  },
  {
    name: 'Repository checkout path layout',
    triggers: ['src/repo-layout.ts'],
    docs: [
      'README.md',
      'docs/cli-contract.md',
      'docs/context.md',
      'docs/manifest-schema.md',
      'docs/json-schemas/manifest.schema.json',
      'docs/json-schemas/status-result.schema.json',
      'docs/architecture.md',
      'docs/operations.md',
      'docs/acceptance.md',
      SKILL_FILE
    ]
  },
  {
    name: 'Generated task context and workspace files',
    triggers: ['src/templates.ts'],
    docs: ['docs/context.md', SKILL_FILE]
  },
  {
    name: 'Workspace personal prompt storage and snapshot',
    triggers: ['src/personal-prompt.ts'],
    docs: [
      'README.md',
      'docs/cli-contract.md',
      'docs/context.md',
      'docs/manifest-schema.md',
      'docs/architecture.md',
      'docs/operations.md',
      'docs/acceptance.md',
      'docs/json-schemas/prompt-result.schema.json',
      'docs/json-schemas/manifest.schema.json',
      SKILL_FILE
    ]
  },
  {
    name: 'Manifest schema and typed task model',
    triggers: ['src/manifest.ts', 'src/types.ts'],
    docs: ['docs/manifest-schema.md', 'docs/json-schemas/manifest.schema.json']
  },
  {
    name: 'Task lifecycle, registry, resolver, and cache behavior',
    triggers: [
      'src/task.ts',
      'src/child.ts',
      'src/task-relations.ts',
      'src/doctor.ts',
      'src/task-resolver.ts',
      'src/cache.ts',
      'src/init.ts',
      'src/registry.ts',
      'src/paths.ts',
      'src/reclaim.ts',
      'src/materialization.ts',
      'src/worktree.ts',
      'src/git-state.ts'
    ],
    docs: [
      'docs/architecture.md',
      'docs/operations.md',
      'docs/json-schemas/start-result.schema.json',
      'docs/json-schemas/end-result.schema.json',
      'docs/json-schemas/business-registry.schema.json',
      'docs/json-schemas/status-result.schema.json',
      'docs/json-schemas/doctor-result.schema.json',
      'docs/json-schemas/add-repo-result.schema.json'
    ]
  },
  {
    name: 'Pre-warmed worktree pool',
    triggers: [
      'src/base-ref.ts',
      'src/pool-admin.ts',
      'src/pool-claim.ts',
      'src/pool-config.ts',
      'src/pool-dispatch.ts',
      'src/pool-fill.ts',
      'src/pool-store.ts'
    ],
    docs: [
      'README.md',
      'docs/cli-contract.md',
      'docs/architecture.md',
      'docs/operations.md',
      'docs/acceptance.md',
      'docs/json-schemas/pool-status-result.schema.json',
      'docs/json-schemas/pool-fill-result.schema.json',
      'docs/json-schemas/pool-prune-result.schema.json',
      'docs/json-schemas/pool-set-result.schema.json',
      'docs/json-schemas/start-result.schema.json',
      'docs/json-schemas/add-repo-result.schema.json',
      SKILL_FILE
    ]
  },
  {
    name: 'Dependency installation behavior',
    triggers: ['src/deps.ts', 'src/git-baseline.ts', 'src/node-version.ts'],
    docs: [
      'docs/cli-contract.md',
      'docs/operations.md',
      'docs/json-schemas/deps-status.schema.json',
      'docs/json-schemas/deps-job-result.schema.json',
      SKILL_FILE
    ]
  },
  {
    name: 'Acceptance fixture or evaluator behavior',
    triggers: ['src/acceptance.ts', 'fixtures/'],
    docs: ['docs/acceptance.md', SKILL_FILE]
  },
  {
    name: 'Developer workflow, package scripts, and validation policy',
    triggers: ['package.json', 'tsconfig.json', 'vitest.config.ts', 'AGENTS.md'],
    docs: ['docs/development.md', 'docs/acceptance.md']
  },
  {
    name: 'Bundled skill install and package sync',
    triggers: ['src/skill.ts', 'src/postinstall.ts', 'scripts/postinstall.mjs'],
    docs: ['docs/cli-contract.md', SKILL_FILE]
  },
  {
    name: 'Release metadata and changelog sync',
    triggers: ['scripts/sync-skill-version.mjs', 'scripts/validate-skill.mjs', 'scripts/check-changelog.mjs'],
    docs: ['docs/development.md', 'docs/acceptance.md']
  }
];

function packageVersionOnly() {
  if (!changedFiles.has('package.json')) return false;
  try {
    const baseline = baseRef ? git(['merge-base', baseRef, 'HEAD']).trim() : 'HEAD';
    if (!baseline || !fs.lstatSync(path.join(repoRoot, 'package.json')).isFile()) return false;
    const revisions = [baseline, 'HEAD'];
    if (revisions.some((rev) => !/^100(?:644|755) blob /.test(git(['ls-tree', rev, '--', 'package.json'])))) return false;
    if (!/^100(?:644|755) [0-9a-f]+ 0\tpackage\.json\n$/.test(git(['ls-files', '--stage', '--', 'package.json']))) return false;
    const snapshots = [
      ...revisions.map((rev) => git(['show', `${rev}:./package.json`])),
      git(['show', ':./package.json']),
      fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
    ].map((text) => JSON.parse(text));
    if (snapshots.some((value) => !value || Array.isArray(value) || typeof value !== 'object' ||
        typeof value.version !== 'string' || semver.valid(value.version) !== value.version)) return false;
    const withoutVersion = ({ version, ...rest }) => rest;
    return snapshots.some((value) => value.version !== snapshots[0].version) &&
      snapshots.every((value) => isDeepStrictEqual(withoutVersion(value), withoutVersion(snapshots[0])));
  } catch {
    return false;
  }
}

const versionOnlyPackage = packageVersionOnly();
const matchedRules = rules
  .map((rule) => ({
    ...rule,
    changedTriggers: changed.filter((file) => !(file === 'package.json' && versionOnlyPackage) &&
      !rule.except?.test(file) && rule.triggers.some((trigger) => matches(file, trigger)))
  }))
  .filter((rule) => rule.changedTriggers.length > 0);

const violations = matchedRules
  .map((rule) => ({
    rule: rule.name,
    changed: rule.changedTriggers,
    missingDocs: rule.docs.filter((doc) => !changedFiles.has(doc))
  }))
  .filter((violation) => violation.missingDocs.length > 0);

const matchedTriggerFiles = new Set(matchedRules.flatMap((rule) => rule.changedTriggers));
const unmappedSources = changed.filter((file) => isProductionSource(file) && !matchedTriggerFiles.has(file));
const invalidDecisionFiles = decisionFiles.map(validateDecisionFile).filter(Boolean);

// Bundled Skill copies of a document: each must be a regular file matching its
// source byte for byte, because npm leaves symlinks out of the package.
const bundledCopies = [{ source: 'docs/lifecycle-hooks.md', copy: `${SKILL_DIR}/references/lifecycle-hooks.md` }];

function readRegularFile(file) {
  try {
    if (!fs.lstatSync(path.join(repoRoot, file)).isFile()) return { state: 'invalid' };
    return { state: 'file', bytes: fs.readFileSync(path.join(repoRoot, file)) };
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : 'invalid' };
  }
}

function copyDivergence({ source, copy }) {
  const sourceFile = readRegularFile(source);
  const copyFile = readRegularFile(copy);
  if (sourceFile.state === 'invalid') return { source, copy, state: 'not-a-file', path: source };
  if (copyFile.state === 'invalid') return { source, copy, state: 'not-a-file', path: copy };
  if (sourceFile.state === 'missing') return copyFile.state === 'missing' ? null : { source, copy, state: 'source-missing', path: source };
  if (copyFile.state === 'missing') return { source, copy, state: 'copy-missing', path: copy };
  return sourceFile.bytes.equals(copyFile.bytes) ? null : { source, copy, state: 'differs', path: copy };
}

const copyAdvice = {
  differs: ({ source, copy }) => `${copy} differs from ${source}: copy ${source} over it`,
  'copy-missing': ({ source, copy }) => `${copy} is missing: copy ${source} to it`,
  'source-missing': ({ source, copy }) => `${source} is missing: restore it, or delete ${copy} and its bundledCopies entry in scripts/docs-check.mjs`,
  'not-a-file': ({ path: file }) => `${file} is not a readable regular file (npm leaves symlinks out of the package): replace it with a regular file`
};

const divergedCopies = bundledCopies.map(copyDivergence).filter(Boolean);

const errors = [];
if (divergedCopies.length > 0) {
  errors.push({
    type: 'diverged-copy',
    files: divergedCopies
  });
}
if (invalidDecisionFiles.length > 0) {
  errors.push({
    type: 'invalid-decision-file',
    files: invalidDecisionFiles
  });
}

if (violations.length > 0 && !hasDecision) {
  errors.push({
    type: 'missing-documentation',
    violations
  });
}

if (unmappedSources.length > 0 && documentationChanged.length === 0 && !hasDecision) {
  errors.push({
    type: 'unmapped-production-source',
    files: unmappedSources
  });
}

const result = {
  ok: errors.length === 0,
  baseRef: baseRef || null,
  changed,
  matchedRules: matchedRules.map((rule) => ({
    name: rule.name,
    changed: rule.changedTriggers,
    expectedDocs: rule.docs
  })),
  documentationChanged,
  decisionFiles,
  unmappedSources,
  errors
};

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else if (result.ok) {
  console.log('docs:check passed');
  if (matchedRules.length > 0) {
    console.log(`Matched rules: ${matchedRules.map((rule) => rule.name).join('; ')}`);
  }
  if (hasDecision) {
    console.log(`Decision files: ${decisionFiles.join(', ')}`);
  }
} else {
  console.error('docs:check failed');
  for (const error of errors) {
    if (error.type === 'missing-documentation') {
      console.error('\nCode changes require documentation sync:');
      for (const violation of error.violations) {
        console.error(`- ${violation.rule}`);
        console.error(`  Changed: ${violation.changed.join(', ')}`);
        console.error(`  Missing docs: ${violation.missingDocs.join(', ')}`);
      }
    }
    if (error.type === 'unmapped-production-source') {
      console.error('\nUnmapped production source changed:');
      for (const file of error.files) {
        console.error(`- ${file}`);
      }
      console.error('Add a rule to scripts/docs-check.mjs or update documentation / add a sync decision.');
    }
    if (error.type === 'invalid-decision-file') {
      console.error('\nInvalid docs sync decision file:');
      for (const file of error.files) {
        console.error(`- ${file.file}: missing ${file.missingSections.join(', ')}`);
      }
    }
    if (error.type === 'diverged-copy') {
      console.error('\nBundled copies must match their source byte for byte (a sync decision does not waive this):');
      for (const file of error.files) {
        console.error(`- ${copyAdvice[file.state](file)}`);
      }
    }
  }
  if (errors.some((error) => error.type !== 'diverged-copy')) {
    console.error('\nEither update the missing documentation or add a reviewed decision under docs/sync-decisions/*.md.');
  }
}

process.exitCode = result.ok ? 0 : 1;
