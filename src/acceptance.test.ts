import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateAcceptance, runAcceptance } from './acceptance.js';

function correctAnswer(rootCause: string = 'BFF config missing caused SCHEMA_CONFIG_MISSING.') {
  return {
    entry_request: 'gateway_app gateway logid SMOKE-SSR-042',
    chain: [
      'gateway_app gateway forwards to web_ssr_app SSR',
      'web_ssr_app SSR calls activity_api page schema',
      'activity_api returns SCHEMA_CONFIG_MISSING',
      'client_app shows CSR fallback'
    ],
    root_cause: rootCause,
    user_visible_behavior: 'client_app CSR fallback is visible',
    evidence: [
      'gateway_app/logs/access.log',
      'web_ssr_app/logs/ssr.log',
      'activity_api/logs/api.log',
      'client_app/logs/client.log'
    ],
    confidence: 'high'
  };
}

async function makeRunDir(content: string): Promise<string> {
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-acceptance-'));
  await fs.writeFile(path.join(runDir, 'output.txt'), content);
  return runDir;
}

async function makeFakeCodex(dir: string): Promise<string> {
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin, { recursive: true });
  const file = path.join(bin, 'codex');
  await fs.writeFile(file, '#!/usr/bin/env bash\necho codex-default-output\n');
  await fs.chmod(file, 0o755);
  return bin;
}

describe('acceptance output evaluation', () => {
  it('rejects missing run dirs and outputs without required answers', async () => {
    const missing = path.join(os.tmpdir(), `chora-acceptance-missing-${Date.now()}`);
    await expect(evaluateAcceptance(missing)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const noJson = await makeRunDir('not json and not an answer');
    await expect(evaluateAcceptance(noJson)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const partial = await makeRunDir(JSON.stringify({ nested: { entry_request: 'SMOKE-SSR-042' } }));
    await expect(evaluateAcceptance(partial)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('extracts answers from nested strings, arrays, fences, and surrounding text', async () => {
    const nested = await makeRunDir(JSON.stringify({ response: JSON.stringify({ answer: correctAnswer('activity_api page schema returned SCHEMA_CONFIG_MISSING.') }) }));
    await expect(evaluateAcceptance(nested)).resolves.toMatchObject({ ok: true });

    const array = await makeRunDir(JSON.stringify([{ ignored: true }, { answer: correctAnswer('page schema config missing caused SCHEMA_CONFIG_MISSING.') }]));
    await expect(evaluateAcceptance(array)).resolves.toMatchObject({ ok: true });

    const fenced = await makeRunDir(`Here is the answer:\n\`\`\`json\n${JSON.stringify(correctAnswer('BFF config missing caused SCHEMA_CONFIG_MISSING.'))}\n\`\`\``);
    await expect(evaluateAcceptance(fenced)).resolves.toMatchObject({ ok: true });

    const surrounded = await makeRunDir(`prefix ${JSON.stringify(correctAnswer('page schema config missing caused SCHEMA_CONFIG_MISSING.'))} suffix`);
    await expect(evaluateAcceptance(surrounded)).resolves.toMatchObject({ ok: true });

    const bff = await makeRunDir(JSON.stringify(correctAnswer('BFF caused SCHEMA_CONFIG_MISSING.')));
    await expect(evaluateAcceptance(bff)).resolves.toMatchObject({ ok: true });

    const pageSchema = await makeRunDir(JSON.stringify(correctAnswer('page schema caused SCHEMA_CONFIG_MISSING.')));
    await expect(evaluateAcceptance(pageSchema)).resolves.toMatchObject({ ok: true });
  });

  it('reports missing fixture signals and wrong root-cause layers', async () => {
    const missingSignals = {
      entry_request: 'request without fixture id',
      chain: ['api returned schema_config_missing and fallback csr'],
      root_cause: 'schema_config_missing from config',
      user_visible_behavior: 'csr fallback',
      evidence: ['activity_api/logs/api.log'],
      confidence: 'low'
    };
    const missingRun = await makeRunDir(JSON.stringify(missingSignals));
    await expect(evaluateAcceptance(missingRun)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: expect.objectContaining({ missing: expect.arrayContaining(['logid', 'gateway-entry', 'evidence-paths']) })
    });

    const routeCause = await makeRunDir(JSON.stringify(correctAnswer('failure was caused by client overlay handling.')));
    await expect(evaluateAcceptance(routeCause)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: expect.objectContaining({ wrongRootCause: true })
    });

    const negated = await makeRunDir(JSON.stringify(correctAnswer('schema_config_missing from config; not client overlay.')));
    await expect(evaluateAcceptance(negated)).resolves.toMatchObject({ ok: true });
  });

  it('uses a default run directory when no acceptance output dir is provided', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-acceptance-task-'));
    const bin = await makeFakeCodex(root);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${oldPath || ''}`;
    try {
      const result = await runAcceptance(root, 'codex');
      expect(result.runDir).toContain(path.join(root, 'context', 'runs', 'acceptance-codex-'));
    } finally {
      process.env.PATH = oldPath;
    }
  });
});
