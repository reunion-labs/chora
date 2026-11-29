#!/usr/bin/env node
// One-step rename of the product identity, inside this package only.
//
//   node scripts/rename.mjs --to <name> [--display "<Display Name>"] [--package <npm-name>] [--keep-legacy]
//   node scripts/rename.mjs --check [--also <name>]...
//
// The current identity is `DEFAULT_IDENTITY` in `src/identity.ts`. A rename rewrites
// that constant, `package.json` (`name`, `bin`), the bundled skill directory and its
// frontmatter, every file or directory whose name contains the old CLI name, and every
// textual occurrence of the old CLI name, display name, PascalCase name, env prefix and
// package name in all text files (word-boundary aware; never `node_modules`, `dist`,
// `coverage` or `.git`).
//
// Intentional mentions of another name are protected, never rewritten and never
// reported by `--check`. A keep marker (a `rename:keep` line, a keep-begin/keep-end
// region) protects the legacy names only: the current name on those lines is rewritten
// like anywhere else, so a rename leaves no old current name behind. The other entries
// protect everything:
//   - files and directories listed in `scripts/rename-allowlist.json` (`files`: exact
//     path, `dir/` prefix, or a `*` glob),
//   - files listed under `legacyFiles` in the same file: they may spell a legacy name
//     (`--check` skips them) but still follow a rename of the current name, which is
//     what tests of the legacy-name support need,
//   - a line that contains `rename:keep`,
//   - the lines between a line containing `rename:keep-begin` and one containing
//     `rename:keep-end`,
//   - the `DEFAULT_IDENTITY` declaration itself.
//
// `--check` exits 1 when a name other than the current one (the identity's
// `legacyNames` plus every `--also`) still appears outside those protections, or when
// `package.json` / the skill directory disagree with the identity.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git']);
const IDENTITY_FILE = 'src/identity.ts';
const ALLOWLIST_FILE = 'scripts/rename-allowlist.json';
const IDENTITY_BLOCK = /export const DEFAULT_IDENTITY: ProductIdentity = \{[\s\S]*?\n\};/;

class UsageError extends Error {}

function usage() {
  return [
    'Usage:',
    '  rename.mjs --to <name> [--display "<Display Name>"] [--package <npm-name>] [--keep-legacy] [--dry-run]',
    '  rename.mjs --check [--also <name>]...',
    '',
    'Options:',
    '  --root <dir>   package root (default: the package this script belongs to)'
  ].join('\n');
}

function parseArgs(argv) {
  const args = { to: null, display: null, packageName: null, keepLegacy: false, check: false, dryRun: false, also: [], root: null, help: false };
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} requires a value`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--keep-legacy') args.keepLegacy = true;
    else if (flag === '--check') args.check = true;
    else if (flag === '--dry-run') args.dryRun = true;
    else if (flag === '--to') args.to = takeValue(i++, flag);
    else if (flag === '--display') args.display = takeValue(i++, flag);
    else if (flag === '--package') args.packageName = takeValue(i++, flag);
    else if (flag === '--also') args.also.push(takeValue(i++, flag));
    else if (flag === '--root') args.root = path.resolve(takeValue(i++, flag));
    else throw new UsageError(`unknown argument: ${flag}`);
  }
  return args;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `chora` -> `CHORA` (an env prefix without its trailing underscore). */
function envWord(name) {
  return name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/** `chora` -> `Chora`. */
function titleCase(name) {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');
}

/** `chora` -> `Chora`. */
function pascalCase(name) {
  return titleCase(name).replace(/ /g, '');
}

function validateName(name) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) throw new UsageError(`--to must be lowercase letters, digits and hyphens: ${name}`);
}

function validatePackage(name) {
  if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) throw new UsageError(`--package is not a valid npm package name: ${name}`);
}

function readIdentity(root) {
  const source = fs.readFileSync(path.join(root, IDENTITY_FILE), 'utf8');
  const block = source.match(IDENTITY_BLOCK);
  if (!block) throw new Error(`${IDENTITY_FILE}: DEFAULT_IDENTITY declaration not found`);
  const field = (key) => {
    const match = block[0].match(new RegExp(`${key}:\\s*'([^']*)'`));
    if (!match) throw new Error(`${IDENTITY_FILE}: DEFAULT_IDENTITY.${key} not found`);
    return match[1];
  };
  const [name, displayName, packageName] = [field('name'), field('displayName'), field('packageName')];
  const legacy = block[0].match(/legacyNames:\s*\[([^\]]*)\]/);
  if (!legacy) throw new Error(`${IDENTITY_FILE}: DEFAULT_IDENTITY.legacyNames not found`);
  const legacyNames = [...legacy[1].matchAll(/'([^']*)'/g)].map((match) => match[1]);
  return { name, displayName, packageName, legacyNames, block: block[0] };
}

function renderIdentityBlock(identity) {
  const legacy = identity.legacyNames.map((name) => `'${name}'`).join(', ');
  return [
    'export const DEFAULT_IDENTITY: ProductIdentity = {',
    `  name: '${identity.name}',`,
    `  displayName: '${identity.displayName}',`,
    `  packageName: '${identity.packageName}',`,
    `  legacyNames: [${legacy}]`,
    '};'
  ].join('\n');
}

function loadAllowlist(root, key = 'files') {
  const file = path.join(root, ALLOWLIST_FILE);
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return (parsed[key] ?? []).map((pattern) => {
    if (pattern.endsWith('/')) return (rel) => rel.startsWith(pattern);
    if (pattern.includes('*')) {
      const regex = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('[^/]*')}$`);
      return (rel) => regex.test(rel);
    }
    return (rel) => rel === pattern;
  });
}

/** Relative POSIX paths of every non-excluded file (and directory) below the root. */
function walk(root) {
  const files = [];
  const dirs = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (EXCLUDED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        dirs.push(rel);
        visit(full);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  };
  visit(root);
  return { files, dirs };
}

function readText(file) {
  const buffer = fs.readFileSync(file);
  return buffer.includes(0) ? null : buffer.toString('utf8');
}

/** Per line: whether it is protected by a marker. `.unclosed` is the 1-based line of a region that never ends, else 0. */
function protectedLines(lines) {
  let inRegion = 0;
  const result = lines.map((line, index) => {
    // A line that names both markers (as prose does) opens nothing.
    if (line.includes('rename:keep-begin') && line.includes('rename:keep-end')) return true;
    if (line.includes('rename:keep-begin')) {
      inRegion = index + 1;
      return true;
    }
    if (line.includes('rename:keep-end')) {
      inRegion = 0;
      return true;
    }
    return inRegion > 0 || line.includes('rename:keep');
  });
  result.unclosed = inRegion;
  return result;
}

/** `(?<![A-Za-z0-9])word(?![A-Za-z0-9])`, with extra characters excluded on either side. */
function bounded(word, { before = '', after = '' } = {}) {
  return new RegExp(`(?<![A-Za-z0-9${before}])${escapeRegExp(word)}(?![A-Za-z0-9${after}])`, 'g');
}

/** A PascalCase name also matches as the prefix of a longer identifier (`ProductNameResult`), not inside a word. */
function pascalBounded(name) {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(pascalCase(name))}(?![a-z0-9])`, 'g');
}

/** The subpaths the package exports (`./plugin` -> `plugin`), read from its `package.json`. */
function exportedSubpaths(root) {
  const file = path.join(root, 'package.json');
  if (!fs.existsSync(file)) return [];
  const exported = JSON.parse(fs.readFileSync(file, 'utf8')).exports;
  return Object.keys(exported && typeof exported === 'object' ? exported : {})
    .filter((key) => /^\.\/[A-Za-z0-9_-]+$/.test(key))
    .map((key) => key.slice(2));
}

/**
 * Module specifiers of the package. They name the npm package, not the CLI: when the package name is not the CLI name
 * (and the old one was), they must follow `--package`, so they are rewritten first and kept out of the name rules.
 */
function specifierRules(from, to, subpaths) {
  const name = escapeRegExp(from.name);
  const importer = '(?:\\bfrom\\s+|\\bimport\\s*\\(\\s*|\\bimport\\s+|\\brequire\\(\\s*|\\bmock\\(\\s*|\\bimportActual\\(\\s*)';
  const rules = [
    // from 'name', from 'name/sub', import('name/sub'), require('name'), vi.mock('name/sub')
    [new RegExp(`(?<=${importer}['"])${name}(?=(?:/[^'"\\s]*)?['"])`, 'g'), to.packageName],
    // "name": "workspace:*" and other dependency entries (not a `bin` entry, whose value is a path)
    [new RegExp(`(?<=")${name}(?="\\s*:\\s*"(?:workspace:|file:|link:|npm:|[\\^~*<>=]|\\d))`, 'g'), to.packageName]
  ];
  if (subpaths.length > 0) {
    // name/plugin, name/testing wherever they are written
    rules.push([new RegExp(`(?<![A-Za-z0-9/@-])${name}(?=/(?:${subpaths.map(escapeRegExp).join('|')})(?![A-Za-z0-9_-]))`, 'g'), to.packageName]);
  }
  for (const rule of rules) rule.sticky = true;
  return rules;
}

function buildRules(from, to, subpaths = []) {
  const rules = [];
  if (from.packageName === from.name && to.packageName !== to.name) rules.push(...specifierRules(from, to, subpaths));
  // The package name first: it is the most specific. Skipped when it equals the CLI name.
  if (from.packageName !== from.name) rules.push([bounded(from.packageName, { after: '_-' }), to.packageName]);
  rules.push([bounded(from.displayName), to.displayName]);
  rules.push([pascalBounded(from.name), pascalCase(to.name)]);
  rules.push([bounded(envWord(from.name), { before: '_' }), envWord(to.name)]);
  rules.push([bounded(from.name), to.name]);
  rules.protect = siblingPackages(from);
  // What a keep marker protects: the legacy names (every spelling), not the current one.
  rules.legacy = from.legacyNames.flatMap((legacy) => [
    bounded(legacy), bounded(titleCase(legacy)), pascalBounded(legacy), bounded(envWord(legacy), { before: '_' })
  ]);
  return rules;
}

function applyRules(text, rules, keepLegacy = false) {
  const stash = [];
  let next = keepLegacy ? rules.legacy.reduce((value, regex) => value.replace(regex, (match) => `\u0001${stash.push(match) - 1}\u0001`), text) : text;
  next = rules.protect ? next.replace(rules.protect, (match) => `\u0001${stash.push(match) - 1}\u0001`) : next;
  for (const rule of rules) {
    const [regex, replacement] = rule;
    // A sticky rule's output is kept out of the later rules.
    next = next.replace(regex, () => (rule.sticky ? `\u0001${stash.push(replacement) - 1}\u0001` : replacement));
  }
  return next.replace(/\u0001(\d+)\u0001/g, (_, index) => stash[Number(index)]);
}

/** Another package that merely starts with the old package name (`@scope/name-plugin`) is not the old package. */
function siblingPackages(from) {
  return from.packageName === from.name ? null : new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(from.packageName)}(?=[-_][A-Za-z0-9])[-_A-Za-z0-9.]*`, 'g');
}

/** Rewrites `content` except protected lines (and an extra protected span). */
function rewriteContent(content, rules, spans = []) {
  let placeholderIndex = 0;
  const stash = [];
  let work = content;
  for (const span of spans) {
    const token = `\u0000KEEP${placeholderIndex++}\u0000`;
    stash.push([token, span]);
    work = work.replace(span, token);
  }
  const lines = work.split('\n');
  const keep = protectedLines(lines);
  // A keep marker protects the legacy names on its lines; the current name there is rewritten like anywhere else.
  const out = lines.map((line, index) => applyRules(line, rules, keep[index]));
  let result = out.join('\n');
  for (const [token, span] of stash) result = result.replace(token, () => span);
  return result;
}

function rename(root, args) {
  const from = readIdentity(root);
  validateName(args.to);
  const to = {
    name: args.to,
    displayName: args.display ?? titleCase(args.to),
    packageName: args.packageName ?? args.to
  };
  validatePackage(to.packageName);
  if (to.name === from.name && to.displayName === from.displayName && to.packageName === from.packageName) {
    throw new UsageError(`the identity is already ${from.name}`);
  }
  const legacyNames = [...(args.keepLegacy ? [from.name] : []), ...from.legacyNames].filter((name, index, all) => name !== to.name && all.indexOf(name) === index);
  const nextIdentity = { ...to, legacyNames };
  const rules = buildRules(from, to, exportedSubpaths(root));
  const allowed = loadAllowlist(root);
  const isAllowed = (rel) => allowed.some((test) => test(rel));
  const changed = [];

  const { files, dirs } = walk(root);
  for (const rel of files) {
    if (isAllowed(rel)) continue;
    const full = path.join(root, rel);
    const content = readText(full);
    if (content === null) continue;
    const unclosed = protectedLines(content.split('\n')).unclosed;
    if (unclosed) console.error(`rename: warning: ${rel}:${unclosed}: unclosed keep-begin marker; legacy names after it are left alone`);
    const next = rel === IDENTITY_FILE ? rewriteContent(content, rules, [from.block]) : rewriteContent(content, rules);
    if (next !== content) {
      changed.push(rel);
      if (!args.dryRun) fs.writeFileSync(full, next);
    }
  }

  // The identity declaration, last: it is protected from the text pass.
  const identityPath = path.join(root, IDENTITY_FILE);
  const identitySource = fs.readFileSync(identityPath, 'utf8');
  const identityNext = identitySource.replace(IDENTITY_BLOCK, () => renderIdentityBlock(nextIdentity));
  if (identityNext !== identitySource) {
    if (!changed.includes(IDENTITY_FILE)) changed.push(IDENTITY_FILE);
    if (!args.dryRun) fs.writeFileSync(identityPath, identityNext);
  }

  // package.json: name and bin.
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.name = to.packageName;
    const binEntries = Object.entries(pkg.bin ?? {});
    if (binEntries.length > 0) pkg.bin = Object.fromEntries(binEntries.map(([key, value]) => [key === from.name || key === to.name ? to.name : key, value]));
    const serialized = `${JSON.stringify(pkg, null, 2)}\n`;
    if (serialized !== fs.readFileSync(pkgPath, 'utf8')) {
      if (!changed.includes('package.json')) changed.push('package.json');
      if (!args.dryRun) fs.writeFileSync(pkgPath, serialized);
    }
  }

  // Renames of files and directories whose name carries the old CLI name, deepest first.
  const nameRule = bounded(from.name);
  const renamed = [];
  const targets = [...files, ...dirs]
    .filter((rel) => !isAllowed(rel) && path.posix.basename(rel).replace(nameRule, () => to.name) !== path.posix.basename(rel))
    .sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b));
  for (const rel of targets) {
    const target = path.posix.join(path.posix.dirname(rel), path.posix.basename(rel).replace(nameRule, () => to.name));
    renamed.push([rel, target]);
    if (!args.dryRun) fs.renameSync(path.join(root, rel), path.join(root, target));
  }

  // The skill directory and its frontmatter name.
  const skillBase = path.join(root, 'skills');
  const skillDir = path.join(skillBase, to.name);
  if (!args.dryRun && fs.existsSync(path.join(skillDir, 'SKILL.md'))) {
    const skillFile = path.join(skillDir, 'SKILL.md');
    const skill = fs.readFileSync(skillFile, 'utf8');
    const next = skill.replace(/^(---\n[\s\S]*?^name:\s*).*$/m, (_, head) => `${head}${to.name}`);
    if (next !== skill) fs.writeFileSync(skillFile, next);
  }

  for (const rel of changed.sort()) console.log(`${args.dryRun ? 'would update' : 'updated'} ${rel}`);
  for (const [source, target] of renamed) console.log(`${args.dryRun ? 'would rename' : 'renamed'} ${source} -> ${target}`);
  console.log(
    `${args.dryRun ? 'dry-run: ' : ''}identity ${from.name} -> ${to.name} (display "${to.displayName}", package ${to.packageName}, legacy [${legacyNames.join(', ')}])`
  );
  return 0;
}

function check(root, args) {
  const identity = readIdentity(root);
  const foreign = [...new Set([...identity.legacyNames, ...args.also])].filter((name) => name !== identity.name);
  const allowed = [...loadAllowlist(root), ...loadAllowlist(root, 'legacyFiles')];
  const isAllowed = (rel) => allowed.some((test) => test(rel));
  const problems = [];
  const spellings = (names) => names.flatMap((name) => [
    bounded(name),
    bounded(titleCase(name)),
    pascalBounded(name),
    bounded(envWord(name), { before: '_' })
  ]);
  const anyMatch = (patterns) => (text) => patterns.some((regex) => ((regex.lastIndex = 0), regex.test(text)));
  const matches = anyMatch(spellings(foreign));
  // A keep marker protects the legacy names only; a name given with --also is looked for on kept lines too.
  const matchesAlso = anyMatch(spellings([...new Set(args.also)].filter((name) => name !== identity.name)));

  const { files, dirs } = walk(root);
  for (const rel of [...files, ...dirs]) {
    if (isAllowed(rel)) continue;
    if (matches(rel)) problems.push(`${rel}: the path names another identity`);
  }
  for (const rel of files) {
    if (isAllowed(rel)) continue;
    const content = readText(path.join(root, rel));
    if (content === null) continue;
    const scanned = rel === IDENTITY_FILE ? content.replace(IDENTITY_BLOCK, '') : content;
    const lines = scanned.split('\n');
    const keep = protectedLines(lines);
    if (keep.unclosed) problems.push(`${rel}:${keep.unclosed}: unclosed keep-begin marker`);
    lines.forEach((line, index) => {
      if ((keep[index] ? matchesAlso(line) : matches(line))) problems.push(`${rel}:${index + 1}: ${line.trim().slice(0, 120)}`);
    });
  }

  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg.name !== identity.packageName) problems.push(`package.json: name is ${pkg.name}, the identity says ${identity.packageName}`);
    const bins = Object.keys(pkg.bin ?? {});
    if (bins.length !== 1 || bins[0] !== identity.name) problems.push(`package.json: bin is [${bins.join(', ')}], the identity says ${identity.name}`);
  }
  const skillsDir = path.join(root, 'skills');
  if (fs.existsSync(skillsDir)) {
    const names = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    if (names.length !== 1 || names[0] !== identity.name) problems.push(`skills/: directories are [${names.join(', ')}], the identity says ${identity.name}`);
    const skillFile = path.join(skillsDir, identity.name, 'SKILL.md');
    if (fs.existsSync(skillFile)) {
      const frontmatterName = fs.readFileSync(skillFile, 'utf8').match(/^---\n[\s\S]*?^name:\s*(.*)$/m)?.[1]?.trim();
      if (frontmatterName !== identity.name) problems.push(`skills/${identity.name}/SKILL.md: frontmatter name is ${frontmatterName ?? '<missing>'}`);
    }
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`rename --check: ${problem}`);
    console.error(`rename --check: ${problems.length} problem(s); current identity is ${identity.name}`);
    return 1;
  }
  console.log(`rename --check: ok, every name agrees with the identity ${identity.name}`);
  return 0;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return 0;
  }
  const root = args.root ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (args.check) {
    if (args.to) throw new UsageError('--check does not take --to');
    return check(root, args);
  }
  if (!args.to) throw new UsageError('--to <name> or --check is required');
  return rename(root, args);
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`rename: ${error instanceof Error ? error.message : String(error)}`);
  if (error instanceof UsageError) console.error(usage());
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
