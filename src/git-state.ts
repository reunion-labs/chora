import { existsSync } from 'node:fs';
import path from 'node:path';
import { git } from './shell.js';

function resolvedGitPath(repoPath: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(repoPath, value);
}

export function gitPath(repoPath: string, item: string): string {
  const result = git(['rev-parse', '--git-path', item], repoPath, true);
  return result.status === 0 && result.stdout.trim()
    ? resolvedGitPath(repoPath, result.stdout.trim())
    : path.join(repoPath, '.git', item);
}

export function hasMidGitState(repoPath: string): boolean {
  return ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START'].some((item) =>
    existsSync(gitPath(repoPath, item))
  );
}
