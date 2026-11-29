import type { PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli as runCliEntrypoint } from './index.js';
import { manifestSchema } from './manifest.js';
import {
  PERSONAL_PROMPT_FILE,
  clearPersonalPrompt,
  normalizePersonalPrompt,
  personalPromptPath,
  readPersonalPrompt,
  writePersonalPrompt
} from './personal-prompt.js';

const promptSchemaPath = path.resolve('docs/json-schemas/prompt-result.schema.json');

async function runCli(
  args: string[],
  options: { stdin?: string } = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCliEntrypoint(['node', 'chora', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from([options.stdin ?? '']),
    setExitCode: (value) => {
      exitCode = value;
    }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}

async function expectPromptSchemaValid(value: unknown): Promise<void> {
  const schema = JSON.parse(await fs.readFile(promptSchemaPath, 'utf8'));
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  if (!validate(value)) {
    throw new Error(`prompt-result.schema.json rejected a runtime sample: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

async function makeRoot(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('personal prompt module', () => {
  it('resolves the file under the agent root config directory', async () => {
    const root = await makeRoot('chora-pp-path-');
    expect(PERSONAL_PROMPT_FILE).toBe('personal-prompt.md');
    expect(personalPromptPath(root)).toBe(path.join(root, '.chora', PERSONAL_PROMPT_FILE));
  });

  it('normalizes CRLF line endings and outer whitespace while keeping multiline Markdown and CJK text', () => {
    expect(normalizePersonalPrompt('\r\n\r\n# Heading\r\n\r\n- one\r\n- two\r\n')).toBe('# Heading\n\n- one\n- two');
    expect(normalizePersonalPrompt('  \n\t # 个人习惯 \n  - 先说结论\n- 用中文回复  \n\t ')).toBe(
      '# 个人习惯 \n  - 先说结论\n- 用中文回复'
    );
    expect(normalizePersonalPrompt('plain')).toBe('plain');
    expect(normalizePersonalPrompt('   \r\n\t  \r\n ')).toBe('');
    expect(normalizePersonalPrompt('')).toBe('');
  });

  it('reads a missing file as unconfigured and an existing or whitespace-only file with normalization', async () => {
    const root = await makeRoot('chora-pp-read-');
    const filePath = personalPromptPath(root);
    await fs.mkdir(path.dirname(filePath), { recursive: true });

    await expect(readPersonalPrompt(root)).resolves.toEqual({ configPath: filePath, configured: false, prompt: '' });

    await fs.writeFile(filePath, '\r\n  # 全局个人 Prompt\r\n\r\n1. 回答用中文\r\n2. 先给结论 \r\n  ');
    await expect(readPersonalPrompt(root)).resolves.toEqual({
      configPath: filePath,
      configured: true,
      prompt: '# 全局个人 Prompt\n\n1. 回答用中文\n2. 先给结论'
    });

    // Whitespace-only content is normalized to empty and counts as unconfigured.
    await fs.writeFile(filePath, '  \r\n\t \n');
    await expect(readPersonalPrompt(root)).resolves.toEqual({ configPath: filePath, configured: false, prompt: '' });
  });

  it('surfaces a non-ENOENT read failure as CONFIG_ERROR with file details', async () => {
    // chmod 000 is bypassed for root; mirrors the guard in user-config.test.ts.
    if (process.getuid && process.getuid() === 0) {
      return;
    }
    const root = await makeRoot('chora-pp-eacces-');
    const filePath = personalPromptPath(root);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, 'secret\n');
    await fs.chmod(filePath, 0o000);
    try {
      await expect(readPersonalPrompt(root)).rejects.toMatchObject({
        code: 'CONFIG_ERROR',
        message: 'Personal prompt file could not be read.',
        details: { filePath, code: 'EACCES' }
      });
    } finally {
      await fs.chmod(filePath, 0o600);
    }
  });

  it('creates parent directories, writes normalized content with one trailing newline, and overwrites', async () => {
    const parent = await makeRoot('chora-pp-write-');
    const root = path.join(parent, 'nested', 'root');
    const filePath = personalPromptPath(root);

    const first = await writePersonalPrompt(root, '\r\n# 初版\r\n内容\r\n');
    expect(first).toEqual({ configPath: filePath, configured: true, prompt: '# 初版\n内容' });
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('# 初版\n内容\n');

    const second = await writePersonalPrompt(root, '  replaced content  \n');
    expect(second).toEqual({ configPath: filePath, configured: true, prompt: 'replaced content' });
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('replaced content\n');

    // The module itself allows empty content (the CLI layer intercepts it).
    const emptied = await writePersonalPrompt(root, '  \n');
    expect(emptied).toEqual({ configPath: filePath, configured: true, prompt: '' });
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('\n');
  });

  it('wraps write IO failures as CONFIG_ERROR', async () => {
    const blocker = await makeRoot('chora-pp-blocker-');
    // A regular file standing in for the root makes creating .chora fail
    // with ENOTDIR while ensuring the parent directories.
    const root = path.join(blocker, 'not-a-dir');
    await fs.writeFile(root, 'x');
    const filePath = personalPromptPath(root);

    await expect(writePersonalPrompt(root, 'hello')).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Personal prompt file could not be written.',
      details: { filePath, code: 'ENOTDIR' }
    });
  });

  it('clears idempotently when missing, removes when present, and wraps non-ENOENT failures', async () => {
    const root = await makeRoot('chora-pp-clear-');
    const filePath = personalPromptPath(root);
    await fs.mkdir(path.dirname(filePath), { recursive: true });

    await expect(clearPersonalPrompt(root)).resolves.toEqual({ configPath: filePath, configured: false, prompt: '' });

    await fs.writeFile(filePath, 'doomed\n');
    await expect(clearPersonalPrompt(root)).resolves.toEqual({ configPath: filePath, configured: false, prompt: '' });
    await expect(fs.access(filePath)).rejects.toMatchObject({ code: 'ENOENT' });

    // unlink(2) on a directory fails (EPERM on Linux, EISDIR on some platforms):
    // any non-ENOENT errno must surface as CONFIG_ERROR instead of success.
    await fs.mkdir(filePath);
    try {
      await expect(clearPersonalPrompt(root)).rejects.toMatchObject({
        code: 'CONFIG_ERROR',
        message: 'Personal prompt file could not be removed.',
        details: { filePath, code: expect.stringMatching(/^(EPERM|EISDIR)$/) }
      });
    } finally {
      await fs.rm(filePath, { recursive: true, force: true });
    }
  });
});

describe('personal prompt atomic write', () => {
  // Each test gates or fails fs.rename/fs.writeFile via spies; restore after
  // every case so the scheduling never leaks across tests.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function tmpEntries(entries: string[]): string[] {
    return entries.filter((name) => name.startsWith(`${PERSONAL_PROMPT_FILE}.tmp-`));
  }

  // Gate the rename that replaces the personal prompt file: the returned
  // promise resolves once atomicWrite has fully written the temp file and is
  // parked at rename; release() unblocks it. Renames targeting other files
  // pass through untouched.
  function gatePromptRename(filePath: string): { entered: Promise<string>; release: () => void } {
    let enterResolve!: (tmpPath: string) => void;
    let release!: () => void;
    const entered = new Promise<string>((resolve) => {
      enterResolve = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath: PathLike, newPath: PathLike) => {
      if (String(newPath) === filePath) {
        enterResolve(String(oldPath));
        await released;
      }
      return originalRename(oldPath, newPath);
    });
    return { entered, release };
  }

  it('lets a reader observe only the complete old file while parked at rename, then the complete new file', async () => {
    const root = await makeRoot('chora-pp-atomic-');
    const filePath = personalPromptPath(root);
    const configDir = path.dirname(filePath);
    const oldText = '# 旧的个人习惯\n- 旧规则一\n- 旧规则二';
    const newText = '# 新的个人习惯\n- 新规则一\n- 新规则二';
    await writePersonalPrompt(root, oldText);
    const oldBytes = await fs.readFile(filePath);

    const { entered, release } = gatePromptRename(filePath);
    const writing = writePersonalPrompt(root, newText);
    try {
      const tmpPath = await entered;

      // Rename has not happened: the target is still byte-for-byte the old
      // prompt and a complete temp file sits next to it.
      await expect(fs.readFile(filePath)).resolves.toEqual(oldBytes);
      await expect(fs.readFile(tmpPath, 'utf8')).resolves.toBe(`${newText}\n`);
      const parkedEntries = await fs.readdir(configDir);
      expect(tmpEntries(parkedEntries)).toEqual([path.basename(tmpPath)]);
      expect(parkedEntries).toContain(PERSONAL_PROMPT_FILE);

      // A concurrent reader can only see the complete previous value, never a
      // truncated or empty file.
      await expect(readPersonalPrompt(root)).resolves.toEqual({
        configPath: filePath,
        configured: true,
        prompt: oldText
      });

      release();
    } finally {
      // Guarantee the parked rename is unblocked even if an assertion fails.
      release();
    }
    await writing;

    await expect(readPersonalPrompt(root)).resolves.toEqual({
      configPath: filePath,
      configured: true,
      prompt: newText
    });
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(`${newText}\n`);
    expect(tmpEntries(await fs.readdir(configDir))).toEqual([]);
  });

  it('wraps a failed rename as CONFIG_ERROR, keeps the old file, and removes the temp file', async () => {
    const root = await makeRoot('chora-pp-rename-eio-');
    const filePath = personalPromptPath(root);
    const configDir = path.dirname(filePath);
    const oldText = 'survive this rename failure';
    const newText = 'never become visible';
    await writePersonalPrompt(root, oldText);
    const oldBytes = await fs.readFile(filePath);

    const failure = Object.assign(new Error('simulated rename i/o error'), { code: 'EIO' });
    const originalRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath: PathLike, newPath: PathLike) => {
      if (String(newPath) === filePath) {
        throw failure;
      }
      return originalRename(oldPath, newPath);
    });

    try {
      await expect(writePersonalPrompt(root, newText)).rejects.toMatchObject({
        code: 'CONFIG_ERROR',
        message: 'Personal prompt file could not be written.',
        details: {
          filePath,
          reason: 'simulated rename i/o error',
          code: 'EIO'
        }
      });
    } finally {
      renameSpy.mockRestore();
    }

    // A failed atomic swap leaves the previous config fully readable.
    await expect(fs.readFile(filePath)).resolves.toEqual(oldBytes);
    await expect(readPersonalPrompt(root)).resolves.toEqual({
      configPath: filePath,
      configured: true,
      prompt: oldText
    });
    expect(tmpEntries(await fs.readdir(configDir))).toEqual([]);
  });

  it('wraps a failed temp-file write as CONFIG_ERROR, keeps the old file, and cleans up', async () => {
    const root = await makeRoot('chora-pp-write-enospc-');
    const filePath = personalPromptPath(root);
    const configDir = path.dirname(filePath);
    const oldText = 'survive this write failure';
    const newText = 'never landed on disk';
    await writePersonalPrompt(root, oldText);
    const oldBytes = await fs.readFile(filePath);

    const failure = Object.assign(new Error('simulated no space left'), { code: 'ENOSPC' });
    const originalWriteFile = fs.writeFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
    const writeFileSpy = vi.spyOn(fs, 'writeFile' as never).mockImplementation(
      (async (target: string, ...rest: unknown[]) => {
        if (String(target).includes(`${PERSONAL_PROMPT_FILE}.tmp-`)) {
          throw failure;
        }
        return originalWriteFile(target, ...rest);
      }) as never
    );

    try {
      await expect(writePersonalPrompt(root, newText)).rejects.toMatchObject({
        code: 'CONFIG_ERROR',
        message: 'Personal prompt file could not be written.',
        details: {
          filePath,
          reason: 'simulated no space left',
          code: 'ENOSPC'
        }
      });
    } finally {
      writeFileSpy.mockRestore();
    }

    await expect(fs.readFile(filePath)).resolves.toEqual(oldBytes);
    await expect(readPersonalPrompt(root)).resolves.toEqual({
      configPath: filePath,
      configured: true,
      prompt: oldText
    });
    expect(tmpEntries(await fs.readdir(configDir))).toEqual([]);
  });
});

describe('chora prompt CLI', () => {
  it('shows the unconfigured state through the JSON action envelope', async () => {
    const root = await makeRoot('chora-cli-pp-show-');
    const result = await runCli(['--root', root, '--json', 'prompt', 'show']);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope).toMatchObject({
      ok: true,
      command: 'prompt show',
      data: {
        configPath: personalPromptPath(root),
        configured: false,
        prompt: ''
      }
    });
    await expectPromptSchemaValid(envelope);
  });

  it('sets from --text with multiline CJK content and round-trips through show', async () => {
    const root = await makeRoot('chora-cli-pp-text-');
    const text = '\n# 我的工作习惯\n\n- 提交信息使用中文\n- 先总结再展开\n';
    const set = await runCli(['--root', root, '--json', 'prompt', 'set', '--text', text]);
    expect(set.exitCode).toBe(0);
    const setEnvelope = JSON.parse(set.stdout);
    expect(setEnvelope).toMatchObject({
      ok: true,
      command: 'prompt set',
      data: { configured: true, prompt: '# 我的工作习惯\n\n- 提交信息使用中文\n- 先总结再展开' }
    });
    expect(setEnvelope.data.configPath).toBe(personalPromptPath(root));
    await expectPromptSchemaValid(setEnvelope);
    // The on-disk file carries exactly one trailing newline.
    await expect(fs.readFile(personalPromptPath(root), 'utf8')).resolves.toBe(
      '# 我的工作习惯\n\n- 提交信息使用中文\n- 先总结再展开\n'
    );

    const show = await runCli(['--root', root, '--json', 'prompt', 'show']);
    expect(JSON.parse(show.stdout).data.configured).toBe(true);
  });

  it('sets from --file and normalizes the file contents', async () => {
    const root = await makeRoot('chora-cli-pp-file-');
    const source = path.join(root, 'source.md');
    await fs.writeFile(source, '\r\n# From File\r\n\r\nKeep `code` and **bold**.\r\n  ');
    const result = await runCli(['--root', root, '--json', 'prompt', 'set', '--file', source]);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope).toMatchObject({
      ok: true,
      command: 'prompt set',
      data: { configured: true, prompt: '# From File\n\nKeep `code` and **bold**.' }
    });
    await expectPromptSchemaValid(envelope);
  });

  it('sets from --stdin', async () => {
    const root = await makeRoot('chora-cli-pp-stdin-');
    const result = await runCli(['--root', root, '--json', 'prompt', 'set', '--stdin'], {
      stdin: 'piped habit\nsecond line\n'
    });
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope).toMatchObject({
      ok: true,
      command: 'prompt set',
      data: { configured: true, prompt: 'piped habit\nsecond line' }
    });
    await expectPromptSchemaValid(envelope);
  });

  it('rejects zero or multiple sources and whitespace-only content with VALIDATION_ERROR', async () => {
    const root = await makeRoot('chora-cli-pp-invalid-');
    const source = path.join(root, 'source.md');
    await fs.writeFile(source, 'file content\n');

    const none = await runCli(['--root', root, '--json', 'prompt', 'set']);
    expect(none.exitCode).toBe(1);
    expect(JSON.parse(none.stderr)).toMatchObject({
      ok: false,
      command: 'prompt set',
      error: { code: 'VALIDATION_ERROR', details: { sources: 0 } }
    });

    const two = await runCli(['--root', root, '--json', 'prompt', 'set', '--text', 'x', '--stdin'], { stdin: 'y' });
    expect(two.exitCode).toBe(1);
    expect(JSON.parse(two.stderr)).toMatchObject({ error: { code: 'VALIDATION_ERROR', details: { sources: 2 } } });

    const allThree = await runCli(['--root', root, '--json', 'prompt', 'set', '--text', 'x', '--file', source, '--stdin'], {
      stdin: 'z'
    });
    expect(allThree.exitCode).toBe(1);
    expect(JSON.parse(allThree.stderr)).toMatchObject({ error: { code: 'VALIDATION_ERROR', details: { sources: 3 } } });

    const blank = await runCli(['--root', root, '--json', 'prompt', 'set', '--text', '  \r\n\t \n']);
    expect(blank.exitCode).toBe(1);
    expect(JSON.parse(blank.stderr)).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Personal prompt content is empty.',
        hint: expect.stringContaining('prompt clear')
      }
    });
    // A rejected set must not have created the file.
    await expect(fs.access(personalPromptPath(root))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('counts --text plus an empty --file as two sources and leaves an existing config untouched', async () => {
    const root = await makeRoot('chora-cli-pp-empty-file-two-');
    const filePath = personalPromptPath(root);
    const seeded = await runCli(['--root', root, '--json', 'prompt', 'set', '--text', 'keep me']);
    expect(seeded.exitCode).toBe(0);
    const bytesBefore = await fs.readFile(filePath);

    const rejected = await runCli(['--root', root, '--json', 'prompt', 'set', '--text', 'x', '--file', '']);
    expect(rejected.exitCode).toBe(1);
    expect(JSON.parse(rejected.stderr)).toMatchObject({
      ok: false,
      command: 'prompt set',
      error: {
        code: 'VALIDATION_ERROR',
        message: 'prompt set requires exactly one source.',
        details: { sources: 2 }
      }
    });

    // Rejection must not truncate or replace the configured prompt.
    await expect(fs.readFile(filePath)).resolves.toEqual(bytesBefore);
    const show = await runCli(['--root', root, '--json', 'prompt', 'show']);
    expect(JSON.parse(show.stdout).data).toMatchObject({ configured: true, prompt: 'keep me' });
  });

  it('rejects prompt set --file with an empty path and leaves an existing config untouched', async () => {
    const root = await makeRoot('chora-cli-pp-empty-file-');
    const filePath = personalPromptPath(root);
    await runCli(['--root', root, '--json', 'prompt', 'set', '--text', 'keep me']);
    const bytesBefore = await fs.readFile(filePath);

    const rejected = await runCli(['--root', root, '--json', 'prompt', 'set', '--file', '']);
    expect(rejected.exitCode).toBe(1);
    const payload = JSON.parse(rejected.stderr);
    expect(payload).toMatchObject({ ok: false, command: 'prompt set' });
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(String(payload.error.message)).toBe('Personal prompt source file path is empty.');
    expect(payload.error.details).toEqual({ filePath: '' });

    await expect(fs.readFile(filePath)).resolves.toEqual(bytesBefore);
    const show = await runCli(['--root', root, '--json', 'prompt', 'show']);
    expect(JSON.parse(show.stdout).data).toMatchObject({ configured: true, prompt: 'keep me' });
  });

  it('rejects prompt set --file with a whitespace-only path and leaves an existing config untouched', async () => {
    const root = await makeRoot('chora-cli-pp-blank-file-');
    const filePath = personalPromptPath(root);
    await runCli(['--root', root, '--json', 'prompt', 'set', '--text', 'keep me']);
    const bytesBefore = await fs.readFile(filePath);

    const rejected = await runCli(['--root', root, '--json', 'prompt', 'set', '--file', '   ']);
    expect(rejected.exitCode).toBe(1);
    const payload = JSON.parse(rejected.stderr);
    expect(payload).toMatchObject({ ok: false, command: 'prompt set' });
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(String(payload.error.message)).toBe('Personal prompt source file path is empty.');
    expect(payload.error.details).toEqual({ filePath: '   ' });

    await expect(fs.readFile(filePath)).resolves.toEqual(bytesBefore);
    const show = await runCli(['--root', root, '--json', 'prompt', 'show']);
    expect(JSON.parse(show.stdout).data).toMatchObject({ configured: true, prompt: 'keep me' });
  });

  it('rejects a missing --file source with VALIDATION_ERROR carrying the path and code', async () => {
    const root = await makeRoot('chora-cli-pp-missing-file-');
    const missing = path.join(root, 'does-not-exist.md');
    const result = await runCli(['--root', root, '--json', 'prompt', 'set', '--file', missing]);
    expect(result.exitCode).toBe(1);
    const payload = JSON.parse(result.stderr);
    expect(payload).toMatchObject({ ok: false, command: 'prompt set' });
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(String(payload.error.message)).toBe('Personal prompt source file does not exist.');
    expect(payload.error.details).toMatchObject({ filePath: missing, code: 'ENOENT' });
    // A rejected set must not have created the personal prompt file.
    await expect(fs.access(personalPromptPath(root))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('maps a directory passed to --file to CONFIG_ERROR carrying the path, reason, and code', async () => {
    const root = await makeRoot('chora-cli-pp-unreadable-file-');
    // fs.readFile on a directory rejects with EISDIR on Linux even for root,
    // unlike EACCES which is unreliable under privileged users.
    const result = await runCli(['--root', root, '--json', 'prompt', 'set', '--file', root]);
    expect(result.exitCode).toBe(3);
    const payload = JSON.parse(result.stderr);
    expect(payload).toMatchObject({ ok: false, command: 'prompt set' });
    expect(payload.error.code).toBe('CONFIG_ERROR');
    expect(String(payload.error.message)).toBe('Personal prompt source file could not be read.');
    expect(payload.error.details).toMatchObject({ filePath: root, code: 'EISDIR' });
    expect(String(payload.error.details.reason)).toContain('EISDIR');
    // A rejected set must not have created the personal prompt file.
    await expect(fs.access(personalPromptPath(root))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('clears a configured prompt and validates the clear envelope', async () => {
    const root = await makeRoot('chora-cli-pp-clear-');

    const set = await runCli(['--root', root, '--json', 'prompt', 'set', '--text', 'temporary habit']);
    expect(set.exitCode).toBe(0);

    const clear = await runCli(['--root', root, '--json', 'prompt', 'clear']);
    expect(clear.exitCode).toBe(0);
    const clearEnvelope = JSON.parse(clear.stdout);
    expect(clearEnvelope).toMatchObject({
      ok: true,
      command: 'prompt clear',
      data: { configured: false, prompt: '' }
    });
    await expectPromptSchemaValid(clearEnvelope);

    // Clearing again stays idempotent, and show reports unconfigured.
    const secondClear = await runCli(['--root', root, '--json', 'prompt', 'clear']);
    expect(secondClear.exitCode).toBe(0);
    expect(JSON.parse((await runCli(['--root', root, '--json', 'prompt', 'show'])).stdout).data.configured).toBe(false);
  });

  it('uses the plain error path and exit code without --json and emits bare data on success', async () => {
    const root = await makeRoot('chora-cli-pp-no-json-');

    const failure = await runCli(['--root', root, 'prompt', 'set']);
    expect(failure.exitCode).toBe(1);
    expect(failure.stderr).toContain('VALIDATION_ERROR');
    expect(failure.stderr).toContain('prompt set requires exactly one source.');
    expect(() => JSON.parse(failure.stderr)).toThrow();

    const success = await runCli(['--root', root, 'prompt', 'show']);
    expect(success.exitCode).toBe(0);
    const data = JSON.parse(success.stdout);
    expect(data).toEqual({ configPath: personalPromptPath(root), configured: false, prompt: '' });
    expect(data).not.toHaveProperty('ok');
  });
});

describe('manifest schema personal_prompt field', () => {
  const baseTask = { id: 'task-id', slug: 'task-slug', workspace_name: null, created_at: '2026-09-20T00:00:00.000Z' };
  const baseManifest = {
    schema_version: 3 as const,
    task: baseTask,
    defaults: { freshness_window_seconds: 300 },
    repos: {}
  };

  it('accepts string, null, and absent snapshots but rejects wrong types and unknown task fields', () => {
    expect(manifestSchema.safeParse({ ...baseManifest, task: { ...baseTask } }).success).toBe(true);
    expect(manifestSchema.safeParse({ ...baseManifest, task: { ...baseTask, personal_prompt: 'snapshot text' } }).success).toBe(true);
    expect(manifestSchema.safeParse({ ...baseManifest, task: { ...baseTask, personal_prompt: null } }).success).toBe(true);

    for (const bad of [1, true, ['x'], { nested: true }]) {
      const result = manifestSchema.safeParse({ ...baseManifest, task: { ...baseTask, personal_prompt: bad } });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((issue) => issue.path.join('.') === 'task.personal_prompt')).toBe(true);
      }
    }

    // Strictness on task is preserved.
    const unknownTaskField = manifestSchema.safeParse({ ...baseManifest, task: { ...baseTask, unexpected: true } });
    expect(unknownTaskField.success).toBe(false);

    // Strictness on the manifest root is preserved.
    const unknownRootField = manifestSchema.safeParse({ ...baseManifest, extra: true });
    expect(unknownRootField.success).toBe(false);
  });
});
