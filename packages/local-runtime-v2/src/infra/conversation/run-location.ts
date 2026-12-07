type LocalRunLocationMode = 'current' | 'new-worktree' | 'existing-worktree';

export interface LocalRunLocationInput {
  mode: LocalRunLocationMode;
  worktreeDir?: string;
  branch?: string;
  newWorktreeBranch?: string;
  /** Optional start point passed as the final `<commit-ish>` to `git worktree add`. */
  newWorktreeBase?: string;
}

export interface ResolvedLocalRunLocation {
  mode: LocalRunLocationMode;
  resolvedDir: string;
  resolvedBranch?: string;
  parentRepoDir?: string;
  createdAt: number;
  /** Set once automatic cleanup removed the worktree (Unix ms). */
  cleanedAt?: number;
  /** False once restore found the cleanup snapshot gone. */
  restorable?: boolean;
}
