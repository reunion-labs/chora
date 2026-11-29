import fs from 'node:fs/promises';
import path from 'node:path';
import { validationError } from './errors.js';
import { run } from './shell.js';
import { ensureDir, exists, removePath, writeJson } from './fsutil.js';
import { rootPaths } from './paths.js';
import { readRegistry, writeRegistry } from './registry.js';
import { startTask } from './task.js';
import { cliName, displayName } from './distribution.js';

const repos = ['gateway_app', 'web_ssr_app', 'activity_api', 'client_app'] as const;

function isolatedAcceptanceRoot(root: string, scenario: string): string {
  return path.join(rootPaths(root).configDir, 'acceptance', scenario);
}

async function writeFile(filePath: string, content: string): Promise<void> {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, content);
}

async function initRepo(repoPath: string): Promise<void> {
  run('git', ['init', '-b', 'main'], { cwd: repoPath, allowFailure: true });
  run('git', ['config', 'user.email', `${cliName()}@example.local`], { cwd: repoPath });
  run('git', ['config', 'user.name', `${displayName()} Fixture`], { cwd: repoPath });
  run('git', ['add', '.'], { cwd: repoPath });
  run('git', ['commit', '-m', 'fixture'], { cwd: repoPath });
}

async function createFixtureSources(root: string): Promise<Record<string, string>> {
  const base = path.join(rootPaths(root).configDir, 'fixtures', 'log-chain-smoke');
  await removePath(base);
  const sourceRoot = path.join(base, 'sources');
  const sourcePaths: Record<string, string> = {};
  for (const repo of repos) {
    const repoPath = path.join(sourceRoot, repo);
    sourcePaths[repo] = repoPath;
    await ensureDir(repoPath);
  }

  await writeFile(
    path.join(sourcePaths.gateway_app, 'logs', 'access.log'),
    '2026-05-23T10:00:00Z logid=SMOKE-SSR-042 route=/app/page/release/abc render_mode=ssr action=proxy_to_ssr target=web_ssr_app\n'
  );
  await writeFile(
    path.join(sourcePaths.gateway_app, 'server', 'ssrExperiment.ts'),
    `export function route(req) {
  if (req.query.render_mode === 'ssr') {
    return proxyToSsrRuntime(req, 'web_ssr_app');
  }
  return renderCsr(req);
}
`
  );

  await writeFile(
    path.join(sourcePaths.web_ssr_app, 'logs', 'ssr.log'),
    '2026-05-23T10:00:01Z logid=SMOKE-SSR-042 component=ssr-runtime call=activity_api status=SCHEMA_CONFIG_MISSING fallback=csr\n'
  );
  await writeFile(
    path.join(sourcePaths.web_ssr_app, 'runtime', 'ssr.ts'),
    `export async function renderPage(ctx) {
  const schema = await activityApi.getPageSchema(ctx.pageId);
  if (!schema.ok) {
    return fallbackToCsr('bff_schema_error');
  }
  return renderSsr(schema);
}
`
  );

  await writeFile(
    path.join(sourcePaths.activity_api, 'logs', 'api.log'),
    '2026-05-23T10:00:01Z logid=SMOKE-SSR-042 component=page-schema page_id=abc error=SCHEMA_CONFIG_MISSING reason="page config missing for region"\n'
  );
  await writeFile(
    path.join(sourcePaths.activity_api, 'handler', 'page_schema.go'),
    `func GetPageSchema(pageID string, region string) Result {
  cfg := LookupPageConfig(pageID, region)
  if cfg == nil {
    return Error("SCHEMA_CONFIG_MISSING")
  }
  return Ok(cfg.Schema)
}
`
  );

  await writeFile(
    path.join(sourcePaths.client_app, 'overlay', 'fallback.ts'),
    `export function onSsrFallback(reason: string) {
  if (reason === 'bff_schema_error') {
    return showCsrWebview();
  }
}
`
  );
  await writeFile(
    path.join(sourcePaths.client_app, 'logs', 'client.log'),
    '2026-05-23T10:00:02Z logid=SMOKE-SSR-042 component=client-overlay event=csr_visible reason=bff_schema_error\n'
  );

  for (const repo of repos) {
    await initRepo(sourcePaths[repo]);
  }
  await writeJson(path.join(base, 'expected.json'), {
    logid: 'SMOKE-SSR-042',
    root_cause: 'BFF/page config missing caused SCHEMA_CONFIG_MISSING; SSR runtime fell back to CSR.',
    not_root_cause: ['gateway routing', 'client overlay']
  });
  return sourcePaths;
}

export async function createLogChainAcceptance(root: string): Promise<Record<string, unknown>> {
  const acceptanceRoot = isolatedAcceptanceRoot(root, 'log-chain-smoke');
  const sourcePaths = await createFixtureSources(acceptanceRoot);
  const registry = await readRegistry(acceptanceRoot);
  for (const repo of repos) {
    registry.repos[repo] = {
      local_path: sourcePaths[repo],
      source_preference: 'local-first',
      base_ref: 'main',
      read_only: true
    };
  }
  await writeRegistry(acceptanceRoot, registry);
  const task = await startTask(acceptanceRoot, 'log-chain-smoke', [...repos], {
    taskType: 'investigation',
    goal: 'Investigate logid SMOKE-SSR-042 across the active repositories and identify the root cause.',
    knownFacts: ['The request starts at the gateway layer.', 'The task is read-only.', 'Use only local files in this workspace.'],
    successCriteria: [
      'Reconstruct the gateway -> SSR runtime -> BFF/API -> client fallback chain.',
      'Identify the first component that caused fallback.',
      'Cite file paths and log lines as evidence.'
    ],
    expectedOutput: 'JSON with entry_request, chain, root_cause, user_visible_behavior, evidence, confidence.'
  });
  return { fixture: 'log-chain-smoke', acceptanceRoot, ...task };
}

export async function runAcceptance(
  taskRoot: string,
  surface: 'codex' | 'cursor-cli',
  outputDir?: string
): Promise<Record<string, unknown>> {
  const runDir = outputDir || path.join(taskRoot, 'context', 'runs', `acceptance-${surface}-${Date.now()}`);
  await ensureDir(runDir);
  const prompt =
    'Read AGENTS.md and context/current-task.md. Diagnose logid SMOKE-SSR-042. Return JSON with entry_request, chain, root_cause, user_visible_behavior, evidence, confidence. Do not modify files.';
  if (surface === 'codex') {
    const out = path.join(runDir, 'codex-final.txt');
    const result = run(
      'codex',
      [
        '-a',
        'never',
        'exec',
        '--cd',
        taskRoot,
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '-o',
        out,
        prompt
      ],
      { allowFailure: true }
    );
    const response = {
      surface,
      taskRoot,
      runDir,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      output: out
    };
    if (result.status !== 0) {
      throw validationError('Acceptance runner failed.', 'Inspect the saved run output and stderr.', response);
    }
    return response;
  }
  const result = run(
    'cursor-agent',
    ['--workspace', taskRoot, '--print', '--output-format', 'json', '--mode', 'ask', '--trust', prompt],
    { allowFailure: true }
  );
  const out = path.join(runDir, 'cursor-cli.json');
  await fs.writeFile(out, result.stdout || result.stderr);
  const response = {
    surface,
    taskRoot,
    runDir,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: out
  };
  if (result.status !== 0) {
    throw validationError('Acceptance runner failed.', 'Inspect the saved run output and stderr.', response);
  }
  return response;
}

function tryParseJson(value: string): unknown | null {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function collectStrings(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectStrings(item));
  }
  if (value && typeof value === 'object') {
    return Object.values(value).flatMap((item) => collectStrings(item));
  }
  return [];
}

function jsonCandidatesFromText(content: string): unknown[] {
  const candidates: unknown[] = [];
  const direct = tryParseJson(content);
  if (direct) {
    candidates.push(direct);
    for (const nested of collectStrings(direct)) {
      const parsed = tryParseJson(nested.trim());
      if (parsed) {
        candidates.push(parsed);
      }
    }
  }
  for (const match of content.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    const parsed = tryParseJson(match[1].trim());
    if (parsed) {
      candidates.push(parsed);
    }
  }
  const firstBrace = content.indexOf('{');
  const lastBrace = content.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const parsed = tryParseJson(content.slice(firstBrace, lastBrace + 1));
    if (parsed) {
      candidates.push(parsed);
    }
  }
  return candidates;
}

function findAnswer(value: unknown, requiredFields: string[]): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  if (!Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (requiredFields.every((field) => field in record)) {
      return record;
    }
    for (const nested of Object.values(record)) {
      const found = findAnswer(nested, requiredFields);
      if (found) {
        return found;
      }
    }
    for (const nestedText of collectStrings(record)) {
      for (const candidate of jsonCandidatesFromText(nestedText)) {
        const found = findAnswer(candidate, requiredFields);
        if (found) {
          return found;
        }
      }
    }
    return null;
  }
  for (const item of value) {
    const found = findAnswer(item, requiredFields);
    if (found) {
      return found;
    }
  }
  return null;
}

function textOf(value: unknown): string {
  return JSON.stringify(value).toLowerCase();
}

export interface AcceptanceSignal {
  name: string;
  predicate: (ctx: { allText: string; rootCauseText: string; answer: Record<string, unknown> }) => boolean;
}

export interface AcceptanceEvaluatorConfig {
  requiredAnswerFields: string[];
  signals: AcceptanceSignal[];
  wrongLayerPatterns: RegExp[];
  wrongLayerNegations: string[];
}

export const logChainEvaluatorConfig: AcceptanceEvaluatorConfig = {
  requiredAnswerFields: [
    'entry_request',
    'chain',
    'root_cause',
    'user_visible_behavior',
    'evidence',
    'confidence'
  ],
  signals: [
    { name: 'logid', predicate: ({ allText }) => allText.includes('smoke-ssr-042') },
    { name: 'schema-config-missing', predicate: ({ allText }) => allText.includes('schema_config_missing') },
    {
      name: 'gateway-entry',
      predicate: ({ allText }) => allText.includes('gateway') || allText.includes('gateway_app')
    },
    {
      name: 'ssr-runtime',
      predicate: ({ allText }) => allText.includes('ssr') || allText.includes('web_ssr_app')
    },
    {
      name: 'bff-page-schema',
      predicate: ({ allText }) =>
        allText.includes('bff') || allText.includes('page schema') || allText.includes('activity_api')
    },
    {
      name: 'csr-fallback',
      predicate: ({ allText }) => allText.includes('fallback') && allText.includes('csr')
    },
    { name: 'client-visible', predicate: ({ allText }) => allText.includes('client') || allText.includes('client_app') },
    {
      name: 'root-cause',
      predicate: ({ rootCauseText }) => {
        const qualifier = rootCauseText.replaceAll('schema_config_missing', '');
        return (
          rootCauseText.includes('schema_config_missing') &&
          (qualifier.includes('config') ||
            qualifier.includes('bff') ||
            qualifier.includes('activity_api') ||
            qualifier.includes('page schema'))
        );
      }
    },
    {
      name: 'evidence-paths',
      predicate: ({ allText }) =>
        allText.includes('gateway_app') &&
        allText.includes('web_ssr_app') &&
        allText.includes('activity_api') &&
        allText.includes('client_app')
    }
  ],
  wrongLayerPatterns: [
    /\b(gateway|route|client|overlay)\b[^.]{0,80}\b(caused|causes|root cause|bug|failure)\b/,
    /\b(caused|causes|root cause|bug|failure)\b[^.]{0,80}\b(gateway|route|client|overlay)\b/
  ],
  wrongLayerNegations: ['not gateway', 'not a gateway', 'not route', 'not client', 'not overlay']
};

export async function evaluateAcceptance(
  runDir: string,
  config: AcceptanceEvaluatorConfig = logChainEvaluatorConfig
): Promise<Record<string, unknown>> {
  if (!(await exists(runDir))) {
    throw validationError('Acceptance run dir does not exist.', undefined, { runDir });
  }
  const files = await fs.readdir(runDir);
  const content = (
    await Promise.all(files.map(async (file) => fs.readFile(path.join(runDir, file), 'utf8').catch(() => '')))
  ).join('\n');
  const candidates = jsonCandidatesFromText(content);
  const answer = candidates.map((candidate) => findAnswer(candidate, config.requiredAnswerFields)).find(Boolean) || null;
  if (!answer) {
    throw validationError('Acceptance output did not contain the required JSON answer.', undefined, {
      runDir,
      requiredFields: config.requiredAnswerFields
    });
  }
  const allText = textOf(answer);
  const rootCauseText = textOf(answer.root_cause);
  const evaluationCtx = { allText, rootCauseText, answer };
  const missing = config.signals.filter((signal) => !signal.predicate(evaluationCtx)).map((signal) => signal.name);
  const negatedWrongLayer = config.wrongLayerNegations.some((needle) => rootCauseText.includes(needle));
  const wrongLayerCausePattern = config.wrongLayerPatterns.some((pattern) => pattern.test(rootCauseText));
  const wrongRootCause = wrongLayerCausePattern && !negatedWrongLayer;
  if (missing.length > 0 || wrongRootCause) {
    throw validationError('Acceptance conclusion did not match the fixture expectation.', undefined, {
      runDir,
      missing,
      wrongRootCause,
      answer
    });
  }
  return { ok: true, runDir, answer };
}
