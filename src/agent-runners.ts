import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { configError } from './errors.js';
import { makeExecutableProbe, resolveExecutable } from './terminals.js';
import { defaultUserConfigEnv, userConfigDir } from './user-config.js';

const argument = z.string().regex(/^[^\0]*$/, 'NUL is not allowed');
export const agentRunnerConfigSchema = z.object({
  schema_version: z.literal(1),
  runners: z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/), z.object({
    executable: argument.min(1), args: z.array(argument).default([])
  }).strict())
}).strict();

export interface AgentRunner {
  name: string; configPath: string; executable: string; args: string[]; digest: string;
}

export async function resolveAgentRunner(name: string): Promise<AgentRunner> {
  const configPath = path.join(userConfigDir(), 'agent-runners.json');
  let raw: unknown;
  try { raw = JSON.parse(await fs.readFile(configPath, 'utf8')); }
  catch (error) { throw configError('Cannot read Agent runner configuration.', undefined, { configPath, error: (error as Error).message }); }
  const parsed = agentRunnerConfigSchema.safeParse(raw);
  if (!parsed.success) throw configError('Invalid Agent runner configuration.', undefined, { configPath, issues: parsed.error.issues });
  const runner = parsed.data.runners[name];
  if (!runner) throw configError('Agent runner is not configured.', undefined, { configPath, runner: name });
  if (/[\\/]/.test(runner.executable) && !path.isAbsolute(runner.executable)) {
    throw configError('Agent runner executable must be a PATH name or absolute path.', undefined, { configPath, runner: name });
  }
  const resolved = resolveExecutable(runner.executable, makeExecutableProbe(defaultUserConfigEnv()));
  if (!resolved) throw configError('Agent runner executable is unavailable.', undefined, { configPath, runner: name });
  const executable = await fs.realpath(resolved);
  const digest = crypto.createHash('sha256').update(JSON.stringify({ name, executable, args: runner.args })).digest('hex');
  return { name, configPath, executable, args: runner.args, digest };
}
