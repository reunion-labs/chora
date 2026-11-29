export type RepoSourcePreference = 'local-first' | 'git-url-first';
export type RepoSourceType = 'local_path' | 'git_url';
export type RepoBackend = 'worktree' | 'dangerously-cursor-source';
// The core backends, or the materialization type of a checkout provider.
export type RepoMaterialization = RepoBackend | (string & {});

export interface RootConfig {
  schema_version: 2;
  workspace: {
    repo_backend: RepoBackend;
    // Git parallel checkout workers for task worktrees. Absent means the
    // automatic default, min(8, CPU cores); 1 keeps Git's serial checkout.
    checkout_workers?: number;
  };
}

export interface RepoRegistryEntry {
  git_url?: string;
  local_path?: string;
  source_preference: RepoSourcePreference;
  base_ref?: string;
  read_only: boolean;
  hooks?: boolean;
}

export interface ResolvedRepoSource {
  canonical: string;
  value: string;
  type: RepoSourceType;
  preference: RepoSourcePreference;
  git_url: string | null;
  local_path: string | null;
}

export interface RepoRegistry {
  repos: Record<string, RepoRegistryEntry>;
}

export type FullCheckoutPlan = { type: 'full' };

// A checkout of a provider plugin: `type` names the provider, the rest is its own.
export interface ProviderCheckoutPlan {
  type: string;
  [key: string]: unknown;
}

export type RepoCheckoutPlan = FullCheckoutPlan | ProviderCheckoutPlan;

export interface BusinessRegistryRepo {
  checkout: RepoCheckoutPlan;
}

export interface BusinessRegistryEntry {
  repos: Record<string, BusinessRegistryRepo>;
}

export interface BusinessRegistry {
  businesses: Record<string, BusinessRegistryEntry>;
}

export interface RepoCheckoutSelection {
  repo: string;
  checkout: RepoCheckoutPlan;
  businesses: string[];
}

export interface ManifestRepo {
  source: {
    canonical: string;
    value: string;
    type: RepoSourceType;
    preference: RepoSourcePreference;
    git_url: string | null;
    local_path: string | null;
  };
  cache: string;
  path: string;
  base_ref: string;
  base_ref_resolved_sha: string | null;
  task_branch: string;
  read_only: boolean;
  runtime: Record<string, unknown>;
  fetch: {
    last_at: string | null;
    last_status: string;
  };
}

export interface Manifest {
  schema_version: 3;
  task: {
    id: string;
    slug: string;
    workspace_name: string | null;
    created_at: string;
    // Snapshot of the workspace personal prompt captured when the task was
    // created. Null/undefined means no prompt was configured; later edits to
    // the root's .chora/personal-prompt.md never mutate existing tasks.
    personal_prompt?: string | null;
    // Set only on child tasks created by `child create`: the parent task's id.
    // Children are found by scanning for it; the parent records no child list.
    parent_id?: string;
  };
  defaults: {
    freshness_window_seconds: number;
  };
  repos: Record<string, ManifestRepo>;
}

export interface ContextSeed {
  baseRefs?: Record<string, string>;
  goal?: string;
  background?: string;
  successCriteria?: string[];
  knownFacts?: string[];
  constraints?: string[];
  expectedOutput?: string;
  openQuestions?: string[];
  contextText?: string;
  taskType?: string;
  workspaceName?: string;
}
