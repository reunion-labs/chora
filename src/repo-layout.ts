import crypto from 'node:crypto';
import path from 'node:path';
import { git } from './shell.js';
import type { RepoRegistryEntry } from './types.js';

const SAFE_REPO_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;
const WINDOWS_RESERVED_SEGMENT = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const NETWORK_GIT_PROTOCOLS = new Set(['git:', 'http:', 'https:', 'ssh:']);

export function isSafeRepoPathSegment(segment: string): boolean {
  return (
    SAFE_REPO_PATH_SEGMENT.test(segment) &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.endsWith('.') &&
    !WINDOWS_RESERVED_SEGMENT.test(segment)
  );
}

function safeFallbackSegment(repoName: string): string {
  if (isSafeRepoPathSegment(repoName)) {
    return repoName;
  }
  const readable = repoName
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.+$/g, '')
    .slice(0, 64);
  const prefix = readable && isSafeRepoPathSegment(readable) ? readable : 'repo';
  const digest = crypto.createHash('sha256').update(repoName).digest('hex').slice(0, 8);
  return `${prefix}-${digest}`;
}

function rawUrlPath(remote: string, schemePrefixLength: number): string {
  const pathStart = remote.indexOf('/', schemePrefixLength);
  const queryStart = remote.indexOf('?', schemePrefixLength);
  const fragmentStart = remote.indexOf('#', schemePrefixLength);
  const authorityEnd = [pathStart, queryStart, fragmentStart]
    .filter((index) => index >= 0)
    .reduce((left, right) => Math.min(left, right), remote.length);
  const rawPathStart = authorityEnd === pathStart ? pathStart : remote.length;
  const pathEnd = [queryStart, fragmentStart]
    .filter((index) => index > rawPathStart)
    .reduce((left, right) => Math.min(left, right), remote.length);
  return remote.slice(rawPathStart, pathEnd);
}

function splitRemotePath(remotePath: string, urlPath: boolean): string[] | null {
  const pathValue = urlPath || remotePath.startsWith('/') ? remotePath.slice(1) : remotePath;
  const segments = pathValue.split('/');
  if (segments.length === 0 || segments.some((segment) => segment.length === 0)) {
    return null;
  }
  segments[segments.length - 1] = segments[segments.length - 1].replace(/\.git$/i, '');
  return segments.every(isSafeRepoPathSegment) ? segments : null;
}

function safeRemoteSegments(remote: string): string[] | null {
  const trimmed = remote.trim();
  if (!trimmed) {
    return null;
  }
  if (/^[A-Za-z]:/.test(trimmed) || /^(?:\\|\/\/)/.test(trimmed)) {
    return null;
  }

  let remotePath: string | null = null;
  let urlPath = false;
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(trimmed);
  if (scheme) {
    try {
      const parsed = new URL(trimmed);
      if (!NETWORK_GIT_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
        return null;
      }
      remotePath = rawUrlPath(trimmed, scheme[0].length);
      urlPath = true;
    } catch {
      return null;
    }
  } else {
    const scpLike = /^(?:(?:[^/@:\s]+)@)?(?:\[[^\]\s]+\]|[^/:\s]+):(.+)$/.exec(trimmed);
    if (!scpLike) {
      return null;
    }
    remotePath = scpLike[1];
  }
  return remotePath ? splitRemotePath(remotePath, urlPath) : null;
}

function localOrigin(entry: RepoRegistryEntry): string | null {
  if (!entry.local_path) {
    return null;
  }
  const result = git(['remote', 'get-url', 'origin'], path.resolve(entry.local_path), true);
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

export function deriveRepoTaskPath(repoName: string, entry: RepoRegistryEntry): string {
  const remote = entry.git_url || localOrigin(entry);
  const segments = remote ? safeRemoteSegments(remote) : null;
  return segments ? ['repos', ...segments].join('/') : `repos/${safeFallbackSegment(repoName)}`;
}
