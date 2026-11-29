import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { validateDriverResponse, type RemoteDriverRequest } from './remote-protocol.js';
import { readLaunchConfig } from './user-config.js';
import { run } from './shell.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const examples = path.join(repoRoot, 'examples', 'remote-open');

describe('executable remote-open source examples', () => {
  it('keeps the outgoing request schema aligned with nonblank safe identity fields', async () => {
    const request = JSON.parse(await fs.readFile(path.join(examples, 'request.json'), 'utf8'));
    const schema = JSON.parse(await fs.readFile(path.join(repoRoot, 'docs/json-schemas/driver-request.schema.json'), 'utf8'));
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
    expect(validate(request), JSON.stringify(validate.errors)).toBe(true);
    for (const fields of [['requestId'], ['app', 'id'], ['target', 'id'], ['task', 'id']]) {
      for (const value of ['', '   ', 'bad\nvalue', 'bad\u0000value', '\ud800', 'x'.repeat(4097)]) {
        const invalid = structuredClone(request);
        if (fields.length === 1) invalid[fields[0]] = value;
        else invalid[fields[0]][fields[1]] = value;
        expect(validate(invalid), `${fields.join('.')}: ${JSON.stringify(value)} should not match the request schema`).toBe(false);
      }
    }
  });

  it('loads the example launch config under schema v2 without activating any App', async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remote-example-'));
    const raw = await fs.readFile(path.join(examples, 'launch-v2.yaml'), 'utf8');
    await fs.writeFile(path.join(configDir, 'launch.yaml'), raw);
    const { config } = await readLaunchConfig({ platform: 'linux', homedir: '/home/test', env: { CHORA_CONFIG_HOME: configDir } });
    expect(config.schema_version).toBe(2);
    if (config.schema_version !== 2) throw new Error('Expected schema v2');
    expect(Object.keys(config.remote_apps!)).toEqual(['cursor-remote', 'cmux-native-demo', 'iterm2-demo']);
    expect(config.remote_apps!['cursor-remote']).toMatchObject({ kind: 'argv-v1', executable: 'cursor' });
    for (const name of ['cmux-native-demo', 'iterm2-demo']) {
      expect(config.remote_apps![name]).toMatchObject({ kind: 'exec-json-v1', executable: 'node', args: ['/absolute/checkout/examples/remote-open/protocol-demo.mjs'] });
    }
    expect(await fs.readFile(path.join(configDir, 'launch.yaml'), 'utf8')).toBe(raw);
  });

  it.each([true, false])('runs the stdin demo with dryRun=%s without claiming App verification', async (dryRun) => {
    const request: RemoteDriverRequest = { ...JSON.parse(await fs.readFile(path.join(examples, 'request.json'), 'utf8')), dryRun };
    const requestSchema = JSON.parse(await fs.readFile(path.join(repoRoot, 'docs/json-schemas/driver-request.schema.json'), 'utf8'));
    const validateRequest = new Ajv2020({ allErrors: true, strict: false }).compile(requestSchema);
    expect(validateRequest(request), JSON.stringify(validateRequest.errors)).toBe(true);
    const executed = run(process.execPath, [path.join(examples, 'protocol-demo.mjs')], { input: JSON.stringify(request), timeoutMs: 5000 });
    expect(executed.status).toBe(0);
    expect(executed.stderr).toBe('');
    const response = validateDriverResponse(executed.stdout, request);
    expect(response).toMatchObject({ status: dryRun ? 'planned' : 'needs-user-action', matchedWorkspaceCount: 0, binding: { workspaceHandle: null }, capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' }, evidence: [], reason: dryRun ? null : 'demo-only-install-a-trusted-app-driver' });
    expect(response.steps.filter((step) => step.kind === 'launch').every((step) => !step.ran && step.status === null)).toBe(true);
    const responseSchema = JSON.parse(await fs.readFile(path.join(repoRoot, 'docs/json-schemas/driver-response.schema.json'), 'utf8'));
    const validateResponse = new Ajv2020({ allErrors: true, strict: false }).compile(responseSchema);
    expect(validateResponse(response), JSON.stringify(validateResponse.errors)).toBe(true);
  });

  it.each([{ protocolVersion: 2, operation: 'open-workspace' }, { protocolVersion: 1, operation: 'create-terminal' }])('rejects an incompatible demo request %#', (request) => {
    const result = run(process.execPath, [path.join(examples, 'protocol-demo.mjs')], { input: JSON.stringify(request), timeoutMs: 5000, allowFailure: true });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Expected a Chora exec-json-v1 open-workspace request.');
  });
});
