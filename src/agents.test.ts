import { describe, expect, it } from 'vitest';
import {
  BUILTIN_AGENTS,
  availableAgentNames,
  buildAgentCommand,
  resolveAgentProfile,
  type AgentCatalog
} from './agents.js';
import type { ExecutableProbe } from './terminals.js';

const emptyCatalog: AgentCatalog = { customAgents: {} };

function probe(present: string[] = [], pathEnv = '/usr/bin'): ExecutableProbe {
  const set = new Set(present);
  return {
    platform: 'linux',
    pathEnv,
    pathext: '.EXE',
    isExecutableFile: (candidate) => set.has(candidate),
    appBundleExists: () => false
  };
}

describe('coding agent profiles', () => {
  it('normalizes cc to claude and resolves every builtin id case-insensitively', () => {
    expect(resolveAgentProfile('cc', emptyCatalog).id).toBe('claude');
    expect(resolveAgentProfile('CLAUDE', emptyCatalog).id).toBe('claude');
    expect(resolveAgentProfile('  claude  ', emptyCatalog).id).toBe('claude');
    expect(resolveAgentProfile('cursor', emptyCatalog).executable).toBe('cursor-agent');
    expect(resolveAgentProfile('cursor-agent', emptyCatalog).id).toBe('cursor');
    expect(resolveAgentProfile('goose', emptyCatalog).args).toEqual(['session']);
    for (const id of Object.keys(BUILTIN_AGENTS)) {
      expect(resolveAgentProfile(id, emptyCatalog).id).toBe(id);
    }
  });

  it('lists available agents including custom names, sorted', () => {
    const catalog: AgentCatalog = { customAgents: { zeta: { executable: 'z' } } };
    const names = availableAgentNames(catalog);
    expect(names).toContain('claude');
    expect(names).toContain('zeta');
    expect([...names]).toEqual([...names].sort());
  });

  it('resolves custom agents with aliases and args', () => {
    const catalog: AgentCatalog = {
      customAgents: { mine: { executable: 'my-agent', args: ['--interactive'], aliases: ['m'] } }
    };
    expect(resolveAgentProfile('m', catalog).id).toBe('mine');
    const profile = resolveAgentProfile('mine', catalog);
    expect(profile.executable).toBe('my-agent');
    expect(profile.args).toEqual(['--interactive']);
    // A custom agent with no args/aliases returns empty arrays.
    const bare: AgentCatalog = { customAgents: { bare: { executable: 'bare' } } };
    const bareProfile = resolveAgentProfile('bare', bare);
    expect(bareProfile.args).toEqual([]);
    expect(bareProfile.aliases).toEqual([]);
  });

  it('returns the available list for unknown agent names instead of guessing', () => {
    expect(() => resolveAgentProfile('nonexistent', emptyCatalog)).toThrowError(
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: 'Unknown coding agent.',
        details: expect.objectContaining({ agent: 'nonexistent' })
      })
    );
  });

  it('rejects a custom agent that collides with a builtin name or alias as ambiguous', () => {
    const idClash: AgentCatalog = { customAgents: { claude: { executable: 'other' } } };
    expect(() => resolveAgentProfile('claude', idClash)).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Ambiguous coding agent name.' })
    );

    const aliasClash: AgentCatalog = { customAgents: { mine: { executable: 'm', aliases: ['cc'] } } };
    expect(() => resolveAgentProfile('cc', aliasClash)).toThrowError(
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: 'Ambiguous coding agent name.',
        details: expect.objectContaining({ conflictingProfiles: expect.arrayContaining(['claude', 'mine']) })
      })
    );
  });

  it('builds an agent command from a resolved executable and fails closed when missing', () => {
    const profile = resolveAgentProfile('goose', emptyCatalog);
    const found = probe(['/usr/bin/goose']);
    const command = buildAgentCommand(profile, found);
    expect(command.executablePath).toBe('/usr/bin/goose');
    expect(command.argv).toEqual(['/usr/bin/goose', 'session']);

    expect(() => buildAgentCommand(profile, probe([]))).toThrowError(
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: 'Coding agent executable was not found on PATH.',
        details: expect.objectContaining({ agent: 'goose', executable: 'goose' })
      })
    );
  });
});
