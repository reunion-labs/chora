import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rewrittenRemoteUrl } from './remote-url.js';
import { git } from './shell.js';

// Every rule below lives in a Git global config file of this test's own; the
// user's ~/.gitconfig and the system config are never read.
let base = '';
let globalConfig = '';
let repo = '';

function globalRule(key: string, value: string): void {
  git(['config', '--file', globalConfig, key, value]);
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-remote-url-'));
  globalConfig = path.join(base, 'user.gitconfig');
  await fs.writeFile(globalConfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  repo = path.join(base, 'repo');
  git(['init', '-q', '-b', 'main', repo]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

describe('rewrittenRemoteUrl', () => {
  it('returns every URL form unchanged when Git has no url.<base>.insteadOf rule', () => {
    for (const url of ['https://code.example/org/repo.git', 'git@code.example:org/repo.git', 'ssh://git@code.example/org/repo.git', '/srv/git/repo', 'file:///srv/git/repo']) {
      expect(rewrittenRemoteUrl(url, repo)).toBe(url);
    }
  });

  it('rewrites a URL the way git remote get-url reports it under a global insteadOf rule', () => {
    globalRule('url.git@code.example:.insteadOf', 'https://code.example/');
    expect(rewrittenRemoteUrl('https://code.example/org/repo.git', repo)).toBe('git@code.example:org/repo.git');

    // The comparison it exists for: a remote set to the https form reads back as the rewritten one.
    git(['remote', 'add', 'origin', 'https://code.example/org/repo.git'], repo);
    expect(git(['remote', 'get-url', 'origin'], repo).stdout.trim()).toBe('git@code.example:org/repo.git');
    expect(rewrittenRemoteUrl('https://code.example/org/repo.git', repo)).toBe(git(['remote', 'get-url', 'origin'], repo).stdout.trim());
  });

  it('leaves URLs of other hosts, other forms and look-alike prefixes alone', () => {
    globalRule('url.git@code.example:.insteadOf', 'https://code.example/');
    expect(rewrittenRemoteUrl('https://other.example/org/repo.git', repo)).toBe('https://other.example/org/repo.git');
    expect(rewrittenRemoteUrl('https://code.example.evil/org/repo.git', repo)).toBe('https://code.example.evil/org/repo.git');
    expect(rewrittenRemoteUrl('git@code.example:org/repo.git', repo)).toBe('git@code.example:org/repo.git');
    expect(rewrittenRemoteUrl('/srv/git/repo', repo)).toBe('/srv/git/repo');
  });

  it('rewrites a local path source and follows the longest matching rule, as Git does', () => {
    globalRule('url.file:///srv/git/.insteadOf', '/srv/git/');
    globalRule('url.https://mirror.example/team/.insteadOf', '/srv/git/team/');
    expect(rewrittenRemoteUrl('/srv/git/repo', repo)).toBe('file:///srv/git/repo');
    expect(rewrittenRemoteUrl('/srv/git/team/repo', repo)).toBe('https://mirror.example/team/repo');
    expect(rewrittenRemoteUrl('/srv/other/repo', repo)).toBe('/srv/other/repo');
  });

  it('applies a rule of the repository it runs in, and only there', async () => {
    git(['config', 'url.git@code.example:.insteadOf', 'https://code.example/'], repo);
    const other = path.join(base, 'other');
    git(['init', '-q', '-b', 'main', other]);
    expect(rewrittenRemoteUrl('https://code.example/org/repo.git', repo)).toBe('git@code.example:org/repo.git');
    expect(rewrittenRemoteUrl('https://code.example/org/repo.git', other)).toBe('https://code.example/org/repo.git');
  });

  it('treats a URL that starts with a dash as a URL, not an option', () => {
    expect(rewrittenRemoteUrl('--upload-pack=touch pwned', repo)).toBe('--upload-pack=touch pwned');
  });
});
