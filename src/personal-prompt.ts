import fs from 'node:fs/promises';
import path from 'node:path';
import { configError } from './errors.js';
import { atomicWrite } from './fsutil.js';
import { rootPaths } from './paths.js';

// The personal prompt is a workspace-level plain-Markdown file stored next to
// the agent root config (.chora/config.yaml). It holds the user's habitual
// agent instructions and is snapshotted into each task workspace's AGENTS.md
// once, when the workspace is created.
export const PERSONAL_PROMPT_FILE = 'personal-prompt.md';

export function personalPromptPath(root: string): string {
  return path.join(rootPaths(root).configDir, PERSONAL_PROMPT_FILE);
}

// The file is plain Markdown: only normalize line endings and outer whitespace
// so the configured text keeps its multi-line Markdown and CJK semantics.
export function normalizePersonalPrompt(content: string): string {
  return content.replace(/\r\n/g, '\n').trim();
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string';
}

function errnoCode(error: unknown): string | null {
  /* c8 ignore next - fs rejects with ErrnoException instances; the fallback guards a non-Error throw no fs path produces. */
  return isErrnoException(error) ? (error.code ?? null) : null;
}

export interface PersonalPromptRecord {
  configPath: string;
  configured: boolean;
  prompt: string;
}

export async function readPersonalPrompt(root: string): Promise<PersonalPromptRecord> {
  const filePath = personalPromptPath(root);
  let contents: string;
  try {
    contents = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return { configPath: filePath, configured: false, prompt: '' };
    }
    /* c8 ignore next - fs.readFile rejects with an Error; the String() fallback guards a non-Error throw no fs path produces. */
    const message = error instanceof Error ? error.message : String(error);
    throw configError('Personal prompt file could not be read.', 'Fix the file permissions or remove personal-prompt.md.', {
      filePath,
      reason: message,
      code: errnoCode(error)
    });
  }
  const prompt = normalizePersonalPrompt(contents);
  return { configPath: filePath, configured: prompt.length > 0, prompt };
}

export async function writePersonalPrompt(root: string, content: string): Promise<PersonalPromptRecord> {
  const filePath = personalPromptPath(root);
  const prompt = normalizePersonalPrompt(content);
  try {
    // Temp file in the same directory followed by rename: a concurrent start
    // snapshots either the complete previous prompt or the complete new one,
    // and a failed write leaves the previous prompt in place.
    await atomicWrite(filePath, `${prompt}\n`);
  } catch (error) {
    /* c8 ignore next - fs.mkdir/writeFile reject with an Error; the String() fallback guards a non-Error throw no fs path produces. */
    const message = error instanceof Error ? error.message : String(error);
    throw configError('Personal prompt file could not be written.', `Check the ${rootPaths(root).storage.configDirName} directory permissions.`, {
      filePath,
      reason: message,
      code: errnoCode(error)
    });
  }
  return { configPath: filePath, configured: true, prompt };
}

export async function clearPersonalPrompt(root: string): Promise<PersonalPromptRecord> {
  const filePath = personalPromptPath(root);
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return { configPath: filePath, configured: false, prompt: '' };
    }
    /* c8 ignore next - fs.unlink rejects with an Error; the String() fallback guards a non-Error throw no fs path produces. */
    const message = error instanceof Error ? error.message : String(error);
    throw configError('Personal prompt file could not be removed.', 'Fix the file permissions or remove personal-prompt.md manually.', {
      filePath,
      reason: message,
      code: errnoCode(error)
    });
  }
  return { configPath: filePath, configured: false, prompt: '' };
}
