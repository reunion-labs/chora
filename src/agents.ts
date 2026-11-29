import { validationError } from './errors.js';
import { resolveExecutable, type ExecutableProbe } from './terminals.js';
import type { CustomAgentConfig } from './user-config.js';
import { cliName } from './distribution.js';

export interface AgentProfile {
  id: string;
  executable: string;
  args: string[];
  aliases: string[];
}

// Built-in coding agent profiles. Each launches an interactive session in the
// terminal's working directory. The executable is the exact binary typed at a
// shell prompt; `args` are appended after it. `cc` and `claude` are normalized to
// one profile because `cc` is only a user alias, not an official binary.
export const BUILTIN_AGENTS: Record<string, Omit<AgentProfile, 'id'>> = {
  claude: { executable: 'claude', args: [], aliases: ['cc'] },
  codex: { executable: 'codex', args: [], aliases: [] },
  // xAI has no official terminal CLI; `grok` is the community superagent-ai binary.
  grok: { executable: 'grok', args: [], aliases: [] },
  cursor: { executable: 'cursor-agent', args: [], aliases: ['cursor-agent'] },
  gemini: { executable: 'gemini', args: [], aliases: [] },
  aider: { executable: 'aider', args: [], aliases: [] },
  opencode: { executable: 'opencode', args: [], aliases: [] },
  qwen: { executable: 'qwen', args: [], aliases: [] },
  // Goose needs an explicit `session` subcommand; the bare binary only prints help.
  goose: { executable: 'goose', args: ['session'], aliases: [] }
};

export interface AgentCatalog {
  customAgents: Record<string, CustomAgentConfig>;
}

function builtinProfile(id: string): AgentProfile {
  const def = BUILTIN_AGENTS[id];
  return { id, executable: def.executable, args: [...def.args], aliases: [...def.aliases] };
}

function customProfile(id: string, config: CustomAgentConfig): AgentProfile {
  return {
    id,
    executable: config.executable,
    args: config.args ? [...config.args] : [],
    aliases: config.aliases ? [...config.aliases] : []
  };
}

export function availableAgentNames(catalog: AgentCatalog): string[] {
  return [...Object.keys(BUILTIN_AGENTS), ...Object.keys(catalog.customAgents)].sort();
}

// Build a lookup from every accepted name (profile id + aliases) to its profile.
// A collision between two distinct profiles that both claim the same name is a
// configuration error surfaced at resolution time. Profiles are distinguished by
// source so a custom profile that reuses a built-in id still counts as a clash.
function buildIndex(catalog: AgentCatalog): { index: Map<string, AgentProfile>; conflicts: Map<string, string[]> } {
  const index = new Map<string, AgentProfile>();
  const owners = new Map<string, Set<string>>();
  const register = (name: string, profile: AgentProfile, ownerKey: string): void => {
    const key = name.trim().toLowerCase();
    const existing = owners.get(key) ?? new Set<string>();
    existing.add(ownerKey);
    owners.set(key, existing);
    if (!index.has(key)) {
      index.set(key, profile);
    }
  };
  for (const id of Object.keys(BUILTIN_AGENTS)) {
    const profile = builtinProfile(id);
    register(id, profile, `builtin:${id}`);
    for (const alias of profile.aliases) {
      register(alias, profile, `builtin:${id}`);
    }
  }
  // Custom profiles are registered after built-ins. A custom profile whose id or
  // alias duplicates a built-in name is a conflict and does not silently shadow.
  for (const [id, config] of Object.entries(catalog.customAgents)) {
    const profile = customProfile(id, config);
    register(id, profile, `custom:${id}`);
    for (const alias of profile.aliases) {
      register(alias, profile, `custom:${id}`);
    }
  }
  const conflicts = new Map<string, string[]>();
  for (const [key, ids] of owners) {
    if (ids.size > 1) {
      conflicts.set(key, [...ids].map((owner) => owner.split(':')[1]));
    }
  }
  return { index, conflicts };
}

export function resolveAgentProfile(name: string, catalog: AgentCatalog): AgentProfile {
  const trimmed = name.trim();
  const key = trimmed.toLowerCase();
  const { index, conflicts } = buildIndex(catalog);
  if (conflicts.has(key)) {
    throw validationError(
      'Ambiguous coding agent name.',
      'Rename the conflicting custom agent so it does not collide with a built-in profile or alias.',
      { agent: trimmed, conflictingProfiles: conflicts.get(key), available: availableAgentNames(catalog) }
    );
  }
  const profile = index.get(key);
  if (!profile) {
    throw validationError('Unknown coding agent.', 'Choose one of the available agents or define it under custom_agents.', {
      agent: trimmed,
      available: availableAgentNames(catalog)
    });
  }
  return profile;
}

export interface AgentCommand {
  profile: AgentProfile;
  executablePath: string;
  argv: string[];
}

// Resolve the agent binary on PATH and return the argv (absolute executable path
// followed by profile args). The argv is composed of literal strings and is
// spliced into the terminal template as discrete elements, so a shell never
// re-parses agent arguments.
export function buildAgentCommand(profile: AgentProfile, probe: ExecutableProbe): AgentCommand {
  const executablePath = resolveExecutable(profile.executable, probe);
  if (!executablePath) {
    throw validationError(
      'Coding agent executable was not found on PATH.',
      `Install ${profile.executable} or adjust PATH; ${cliName()} never installs or logs in to agents automatically.`,
      { agent: profile.id, executable: profile.executable }
    );
  }
  return { profile, executablePath, argv: [executablePath, ...profile.args] };
}
