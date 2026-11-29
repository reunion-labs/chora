import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { CliError } from './errors.js';
import { unsupportedNodeError } from './node-version.js';

const packageJson = createRequire(import.meta.url)('../package.json') as { version: string; engines: { node: string } };

function withNodeVersion<T>(node: string, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process.versions, 'node') as PropertyDescriptor;
  Object.defineProperty(process.versions, 'node', { ...original, value: node });
  try {
    return run();
  } finally {
    Object.defineProperty(process.versions, 'node', original);
  }
}

function expectRefusal(node: string, error = unsupportedNodeError(node)): void {
  expect(error).toBeInstanceOf(CliError);
  expect(error).toMatchObject({
    name: 'CliError',
    code: 'NODE_UNSUPPORTED',
    exitCode: 1,
    message: `chora ${packageJson.version} requires Node.js ${packageJson.engines.node}; this process runs Node.js ${node}.`
  });
  expect(error?.details).toEqual({ node, requiredNode: packageJson.engines.node, execPath: process.execPath, version: packageJson.version });
  expect(error?.hint).toContain('Node.js 22');
  expect(error?.hint).toContain('nvm install 22 && nvm use 22');
}

describe('unsupportedNodeError', () => {
  it('requires the package engines.node range', () => {
    expect(packageJson.engines.node).toBe('>=22');
  });

  it.each(['22.0.0', '22.23.1', '24.1.0', '23.0.0-nightly20240101abcdef'])('accepts Node.js %s', (node) => {
    expect(unsupportedNodeError(node)).toBeUndefined();
  });

  it.each(['20.20.2', '18.20.8', '16.20.2'])('refuses Node.js %s with NODE_UNSUPPORTED, exit code 1, a Node.js 22 hint and runtime details', (node) => {
    expectRefusal(node);
  });

  it('refuses 22.0.0-rc.1, a prerelease that precedes the minimum 22.0.0', () => {
    expectRefusal('22.0.0-rc.1');
  });

  it('checks the running process.versions.node when called without an argument', () => {
    expect(Number(process.versions.node.split('.')[0])).toBeGreaterThanOrEqual(22);
    expect(unsupportedNodeError()).toBeUndefined();
    const refusal = withNodeVersion('20.20.2', () => unsupportedNodeError());
    expectRefusal('20.20.2', refusal);
    expect(process.versions.node).not.toBe('20.20.2');
  });
});
