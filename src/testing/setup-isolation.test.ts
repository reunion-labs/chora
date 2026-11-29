import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('test isolation', () => {
  it('runs with an empty temporary user config directory, never the real one', () => {
    const directory = process.env.XDG_CONFIG_HOME as string;
    expect(path.dirname(directory)).toBe(os.tmpdir());
    expect(fs.readdirSync(directory)).toEqual([]);
    expect(process.env.APPDATA).toBe(directory);
  });

  it('runs without proxy variables, injected Git config or product variables other than the temporary config home', () => {
    const left = Object.keys(process.env).filter((name) => /^(?:NODE_USE_ENV_PROXY|(?:HTTPS?|ALL)_PROXY|(?:https?|all)_proxy|GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)|CHORA_.*)$/.test(name));
    expect(left).toEqual(['CHORA_CONFIG_HOME']);
    expect(process.env.CHORA_CONFIG_HOME).toBe(process.env.XDG_CONFIG_HOME);
    expect([process.env.NO_PROXY, process.env.no_proxy]).toEqual(['*', '*']);
  });
});
