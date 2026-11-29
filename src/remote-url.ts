import { git } from './shell.js';

// Git rewrites a remote URL through url.<base>.insteadOf before it uses it, and
// `git remote get-url` reports the rewritten URL. Under a rule such as
// url."git@code.example:".insteadOf=https://code.example/, a remote set to an
// https://code.example/ source reads back as git@code.example:..., so the URL a
// remote should have is rewritten by the same rules in the same repository
// before the two are compared: they then match exactly when Git uses the same
// URL for both, and a different host or path still differs.
export function rewrittenRemoteUrl(url: string, cwd: string): string {
  return git(['ls-remote', '--get-url', '--', url], cwd).stdout.trim();
}
