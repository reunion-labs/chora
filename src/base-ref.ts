import { git } from './shell.js';
import { cliName } from './distribution.js';
import { storageNames } from './identity.js';
import { gitError } from './errors.js';

const DEFAULT_BRANCH_ALIASES: Record<string, string> = {
  main: 'master',
  master: 'main'
};

// A base is a commit: a fetched tree or blob id (git satisfies a fetch of an object it already has without asking the
// origin) is refused here instead of failing later in `worktree add`.
function resolveAndClearRef(mirror: string, ref: string): string {
  const resolved = git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], undefined, true);
  git(['--git-dir', mirror, 'update-ref', '-d', ref], undefined, true);
  if (resolved.status !== 0) {
    throw gitError(`Base ref did not resolve to a commit: ${ref}`, 'Pass a branch name or a commit SHA as the base ref.', { ref });
  }
  return resolved.stdout.trim();
}

// Resolves a full commit SHA locally when available; otherwise fetches `baseRef`
// from `origin` into `destRef` of the shared mirror and deletes `destRef` again. `destRef` must be private to the
// caller (a task branch name, a pool repo), so concurrent callers sharing the
// bare mirror never collide, and the shared-mutable FETCH_HEAD file, which a
// sibling process could overwrite between the fetch and the rev-parse, is never
// read. It lives under the product's private ref namespace (refs/<slug>/*), which the
// maintenance fetch --prune (scoped to the mirror's private remote,
// refs/remotes/<slug>-source/*)
// never removes. `main` and `master` may fall back to one another; the returned
// baseRef is the one that was actually fetched.
// `mirrorRemote` is the private remote name of the agent root the mirror belongs to.
export function fetchBaseRef(mirror: string, origin: string, baseRef: string, destRef: string, mirrorRemote = storageNames(cliName()).mirrorRemote): { sha: string; baseRef: string } {
  const isCommitSha = /^[0-9a-f]{40}$/i.test(baseRef);
  const resolveCommit = () => git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], undefined, true);
  if (isCommitSha) {
    const local = resolveCommit();
    if (local.status === 0) return { sha: local.stdout.trim(), baseRef };
  }
  const primary = git(['--git-dir', mirror, 'fetch', origin, `+${baseRef}:${destRef}`], undefined, true);
  if (primary.status !== 0) {
    if (isCommitSha) {
      git(['--git-dir', mirror, 'fetch', origin, `+refs/heads/*:refs/remotes/${mirrorRemote}/*`], undefined, true);
      const refreshed = resolveCommit();
      if (refreshed.status === 0) return { sha: refreshed.stdout.trim(), baseRef };
      const args = ['--git-dir', mirror, 'fetch', origin, `+${baseRef}:${destRef}`];
      throw gitError(`git ${args.join(' ')} failed`,
        `Commit is not in the mirror after refreshing branches. The server may not allow fetching a commit by SHA when it is not a branch head. ${primary.stderr.trim() || primary.stdout.trim()}`.trim(),
        { command: 'git', args, cwd: undefined, status: primary.status, stdout: primary.stdout, stderr: primary.stderr, timedOut: false, ...(primary.outputLimitExceeded ? { outputLimitExceeded: true } : {}) });
    }
    const alternate = DEFAULT_BRANCH_ALIASES[baseRef];
    if (alternate) {
      const retry = git(['--git-dir', mirror, 'fetch', origin, `+${alternate}:${destRef}`], undefined, true);
      if (retry.status === 0) {
        return { sha: resolveAndClearRef(mirror, destRef), baseRef: alternate };
      }
    }
    git(['--git-dir', mirror, 'fetch', origin, `+${baseRef}:${destRef}`]);
  }
  return { sha: resolveAndClearRef(mirror, destRef), baseRef };
}
