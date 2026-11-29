import path from 'node:path';
import { checkoutType, findCheckoutProvider } from './checkout-providers.js';
import type { ManifestRepo, RepoMaterialization } from './types.js';

function runtimeRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function expectedOrigin(source: { git_url: string | null; value: string }): string {
  return source.git_url ?? source.value;
}

export function materializationType(repo: ManifestRepo): RepoMaterialization {
  const materialization = runtimeRecord(repo.runtime.materialization);
  const type = materialization.type;
  if (type === 'worktree' || type === 'dangerously-cursor-source') {
    return type;
  }
  // A provider's type; or, for a repo whose checkout type no loaded plugin provides,
  // whatever the manifest recorded (status, ls and end must keep working).
  if (typeof type === 'string' && (findCheckoutProvider(type) || (checkoutType(repo) !== 'full' && !findCheckoutProvider(checkoutType(repo))))) {
    return type;
  }
  throw new Error(`Unsupported manifest materialization type: ${String(type)}`);
}

export function sourceMaterializationPath(repo: ManifestRepo): string | null {
  const materialization = runtimeRecord(repo.runtime.materialization);
  return materialization.type === 'dangerously-cursor-source' && typeof materialization.source_path === 'string'
    ? path.resolve(materialization.source_path)
    : null;
}

export function repoUsesMirror(repo: ManifestRepo): boolean {
  const type = materializationType(repo);
  if (type === 'worktree') return true;
  if (type === 'dangerously-cursor-source') return false;
  const provider = findCheckoutProvider(type);
  // A type no loaded plugin provides may use a mirror: assume it does, so cache rebuild and gc never drop one it needs.
  return provider ? Boolean(provider.usesMirror) : true;
}
