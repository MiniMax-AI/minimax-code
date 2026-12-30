import { basename } from 'node:path';
import { observeGitRead, type GitReadObserver } from '../git-read-observation.js';

import type {
  GitBranchesInfo,
  GitChangesBase,
  GitChangesInfo,
  GitChangesMode,
  GitChangesValue,
  GitDefaultBranchInfo,
  GitFileChangeAction,
  GitMetadataInfo,
  GitMetadataValue,
  GitMutationResult,
  GitChangeScope,
  InitializeWorkspaceGitServiceOptions,
  WorkspaceDiffContext,
  WorkspaceDiffSnapshot,
  WorkspaceFileDiff,
  GitWorktreesInfo,
  WorkspaceReviewCommitList,
  WorkspaceReviewFileContent,
  WorkspaceReviewSearchResult,
  WorkspaceReviewSource,
  WorkspaceReviewSummary,
  WorkspaceWorktreeBatchRemovalResult,
  WorkspaceWorktreeCreateOptions,
  WorkspaceWorktreeCreateResult,
  WorkspaceWorktreeRemovalResult,
} from '../contracts.js';
import {
  captureGitChangesBase,
  classifyWorkspacePathsIgnored,
  enrichGitChanges,
  getDefaultBranch,
  getGitBranches,
  listRecentGitBranches,
  searchGitBranches,
  type GitBranchSearchOptions,
  getGitMetadata,
  isGitRepo,
  isTransientPartialGitChanges,
  limitGitChangesFiles,
} from '../operations/changes.js';
import {
  getWorkspaceDiffContext,
  getWorkspaceFileDiff,
  listWorkspaceFileDiffs,
} from '../operations/diffs.js';
import {
  applyFileChangeAction,
  checkoutBranch,
  commit,
  commitAndPush,
  createBranch,
  push,
  saveWorkspaceFile,
} from '../operations/mutations.js';
import { createWorkspaceGitWorktree, listWorkspaceGitWorktrees } from '../operations/worktrees.js';
import { removeManagedWorktree, removeManagedWorktreesBatch } from '../git/managed-worktrees.js';
import {
  getWorkspaceReviewFileContent,
  getWorkspaceReviewSummary,
  listWorkspaceReviewCommits,
  listWorkspaceReviewFileDiffs,
  searchWorkspaceReviewDiffs,
} from '../operations/review.js';
import { WorkspaceGitGraphReader } from '../operations/graph.js';
import { WorkspaceReviewSearchIndexCache } from '../operations/review-search.js';
import { normalizeWorkspacePath } from '../operations/filesystem/workspace-identity.js';
import { WorkspaceGitSnapshotManager } from '../snapshot/snapshot-manager.js';
import { createWorkspaceGitWatcher } from '../snapshot/watcher.js';

type SnapshotManager = WorkspaceGitSnapshotManager<
  GitChangesBase,
  GitChangesValue,
  GitMetadataValue
>;

export class WorkspaceGitService {
  private readonly manager: SnapshotManager;
  private readonly graphReader = new WorkspaceGitGraphReader();
  private readonly reviewSearchCache = new WorkspaceReviewSearchIndexCache();
  private readonly projectedChanges = new WeakMap<object, GitChangesInfo>();
  private readonly boundedChanges = new WeakMap<GitChangesInfo, GitChangesInfo>();
  private readonly projectedMetadata = new WeakMap<object, GitMetadataInfo>();
  private readonly listRunningWorktreeDirs?: () => Promise<readonly string[]>;

  constructor(options: InitializeWorkspaceGitServiceOptions = {}) {
    this.listRunningWorktreeDirs = options.listRunningWorktreeDirs;
    this.manager = new WorkspaceGitSnapshotManager({
      loadBase: captureGitChangesBase,
      loadFull: enrichGitChanges,
      shouldCacheFull: (value) => !isTransientPartialGitChanges(value),
      loadMetadata: getGitMetadata,
      ...(options.watchWorkspace !== false
        ? {
            changeNotificationWindowMs: 250,
            startWatcher: (workspace, callbacks) =>
              createWorkspaceGitWatcher({
                workspace,
                callbacks,
                classifyIgnored: (paths) => classifyWorkspacePathsIgnored(workspace, paths),
              }),
          }
        : {}),
      ...(options.publishChanged ? { onChanged: options.publishChanged } : {}),
      ...(options.instanceId ? { instanceId: options.instanceId } : {}),
      ...(options.maxWorkspaces ? { maxWorkspaces: options.maxWorkspaces } : {}),
    });
  }

  async getChanges(
    workspace: string,
    mode: GitChangesMode,
    observer?: GitReadObserver,
    signal?: AbortSignal,
  ): Promise<GitChangesInfo> {
    return observeGitRead(mode, observer, async (trace) => {
      const identity = await this.resolveSnapshotIdentity(workspace);
      const snapshot =
        mode === 'fast'
          ? await this.manager.getChanges(identity, 'fast', trace, signal)
          : await this.manager.getChanges(identity, 'full', trace, signal);
      const rawValue = 'changes' in snapshot.value ? snapshot.value.changes : snapshot.value;
      const value =
        snapshot.stale && rawValue.lineStatsStatus === 'ready'
          ? { ...rawValue, lineStatsStatus: 'partial' as const }
          : rawValue;
      const result = this.projectChanges(snapshot.snapshotId, value);
      if (trace) {
        trace.is_git_repo = result.isGitRepo;
        trace.result_error = Boolean(result.error);
        trace.line_stats = result.lineStatsStatus;
        trace.changed_files = result.changedFiles;
        trace.result_untracked_files = result.untrackedFiles;
      }
      return result;
    });
  }

  /**
   * Changes as returned to clients: identical to {@link getChanges} except the
   * `files` list is bounded (see `limitGitChangesFiles`). Internal consumers
   * that need every path keep using {@link getChanges}.
   */
  async getChangesForResponse(
    workspace: string,
    mode: GitChangesMode,
    observer?: GitReadObserver,
    signal?: AbortSignal,
  ): Promise<GitChangesInfo> {
    const changes = await this.getChanges(workspace, mode, observer, signal);
    const cached = this.boundedChanges.get(changes);
    if (cached) return cached;
    const bounded = limitGitChangesFiles(changes);
    this.boundedChanges.set(changes, bounded);
    return bounded;
  }

  async getMetadata(workspace: string): Promise<GitMetadataInfo> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    const snapshot = await this.manager.getMetadata(identity);
    const cached = this.projectedMetadata.get(snapshot.value);
    if (cached?.snapshotId === snapshot.snapshotId) return cached;
    const result = { snapshotId: snapshot.snapshotId, ...snapshot.value };
    this.projectedMetadata.set(snapshot.value, result);
    return result;
  }

  async probe(workspace: string): Promise<{ isGitRepo: boolean }> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    await this.manager.observeWorkspace(identity);
    return { isGitRepo: await isGitRepo(identity) };
  }

  async suggestCommitMessage(workspace: string): Promise<string> {
    const changes = await this.getChanges(workspace, 'full');
    if (!changes.isGitRepo) throw new Error('Not a git repository');
    const first = changes.files[0];
    if (!first) throw new Error('No changes to summarize');
    let action = 'update';
    if (first.status === 'added') action = 'add';
    else if (first.status === 'deleted') action = 'remove';
    return `chore: ${action} ${basename(first.path)}`;
  }

  async getBranches(workspace: string, includeRemote = false): Promise<GitBranchesInfo> {
    const identity = await this.resolveWorkspaceIdentity(workspace);
    return getGitBranches(identity, includeRemote);
  }

  async listRecentBranches(
    workspace: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<GitBranchesInfo> {
    const identity = await this.resolveWorkspaceIdentity(workspace);
    return listRecentGitBranches(identity, limit, signal);
  }

  async searchBranches(
    workspace: string,
    query: string,
    options: GitBranchSearchOptions = {},
  ): Promise<GitBranchesInfo> {
    const identity = await this.resolveWorkspaceIdentity(workspace);
    return searchGitBranches(identity, query, options);
  }

  async getDefaultBranch(workspace: string): Promise<GitDefaultBranchInfo> {
    const identity = await this.resolveWorkspaceIdentity(workspace);
    return getDefaultBranch(identity);
  }

  async getBranchPicker(workspace: string): Promise<GitBranchesInfo & GitWorktreesInfo> {
    const identity = await this.resolveWorkspaceIdentity(workspace);
    const [branches, worktrees] = await Promise.all([
      getGitBranches(identity, false),
      listWorkspaceGitWorktrees(identity),
    ]);
    return { ...branches, worktrees: worktrees.worktrees };
  }

  async listWorktrees(workspace: string): Promise<GitWorktreesInfo> {
    const identity = await this.resolveWorkspaceIdentity(workspace);
    return listWorkspaceGitWorktrees(identity);
  }

  /** Settings needs the repository's real main worktree, even from a linked worktree. */
  async listManagedWorktrees(workspace: string): Promise<GitWorktreesInfo> {
    const identity = await this.resolveWorkspaceIdentity(workspace);
    return listWorkspaceGitWorktrees(identity, { usePrimaryWorktree: true });
  }

  createWorktree(
    workspace: string,
    options?: WorkspaceWorktreeCreateOptions,
  ): Promise<WorkspaceWorktreeCreateResult> {
    return createWorkspaceGitWorktree(workspace, options);
  }

  removeWorktree(workspace: string, worktreeDir: string): Promise<WorkspaceWorktreeRemovalResult> {
    return this.removeManagedWorktree(workspace, worktreeDir);
  }

  async removeManagedWorktree(
    workspace: string,
    worktreeDir: string,
    activeWorktreeDir?: string,
  ): Promise<WorkspaceWorktreeRemovalResult> {
    const running = (await this.listRunningWorktreeDirs?.()) ?? [];
    const { status, body } = await removeManagedWorktree(
      workspace,
      worktreeDir,
      activeWorktreeDir,
      running,
    );
    return { status, ...body };
  }

  async removeManagedWorktreesBatch(
    items: readonly { workspace: string; worktreeDir: string }[],
    activeWorktreeDir?: string,
  ): Promise<WorkspaceWorktreeBatchRemovalResult> {
    const running = (await this.listRunningWorktreeDirs?.()) ?? [];
    return removeManagedWorktreesBatch([...items], activeWorktreeDir, running);
  }

  async getFileDiff(
    workspace: string,
    filePath: string,
    options?: { scope?: GitChangeScope; snapshotId?: string; lean?: boolean },
  ): Promise<WorkspaceFileDiff> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return getWorkspaceFileDiff(this.manager, identity, filePath, options);
  }

  async listFileDiffs(
    workspace: string,
    options?: { scope?: GitChangeScope; snapshotId?: string },
  ): Promise<WorkspaceDiffSnapshot> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return listWorkspaceFileDiffs(this.manager, identity, options);
  }

  async getDiffContext(
    workspace: string,
    filePath: string,
    options?: { scope?: GitChangeScope; snapshotId?: string },
  ): Promise<WorkspaceDiffContext | undefined> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return getWorkspaceDiffContext(this.manager, identity, filePath, options);
  }

  async getFileStatus(workspace: string) {
    const changes = await this.getChanges(workspace, 'full');
    return changes.files.map((file) => ({
      path: file.path,
      ...(file.originalPath ? { originalPath: file.originalPath } : {}),
      added: file.additions,
      removed: file.deletions,
      status: file.status,
      ...(file.changeScope ? { changeScope: file.changeScope } : {}),
    }));
  }

  async getGraph(workspace: string, cursor?: string, limit?: number) {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return this.graphReader.read(identity, cursor, limit);
  }

  async listReviewCommits(
    workspace: string,
    baseRef: string,
    query?: string,
    limit?: number,
  ): Promise<WorkspaceReviewCommitList> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return listWorkspaceReviewCommits(identity, baseRef, query, limit);
  }

  async getReviewSummary(
    workspace: string,
    source: WorkspaceReviewSource,
  ): Promise<WorkspaceReviewSummary> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return getWorkspaceReviewSummary(this.manager, identity, source);
  }

  async listReviewFileDiffs(
    workspace: string,
    source: WorkspaceReviewSource,
    request: { reviewSnapshotId: string; fileIds?: string[] },
  ) {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return listWorkspaceReviewFileDiffs({
      manager: this.manager,
      workspace: identity,
      source,
      expectedSnapshotId: request.reviewSnapshotId,
      ...(request.fileIds ? { fileIds: request.fileIds } : {}),
    });
  }

  async getReviewFileContent(
    workspace: string,
    source: WorkspaceReviewSource,
    request: { reviewSnapshotId: string; fileId: string; side: 'old' | 'new' },
  ): Promise<WorkspaceReviewFileContent> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return getWorkspaceReviewFileContent({
      manager: this.manager,
      workspace: identity,
      source,
      expectedSnapshotId: request.reviewSnapshotId,
      targetFileId: request.fileId,
      side: request.side,
    });
  }

  async searchReviewDiffs(
    workspace: string,
    source: WorkspaceReviewSource,
    request: {
      reviewSnapshotId: string;
      query: string;
      includeUntrackedFiles: boolean;
      pageIndex?: number;
      pageSize?: number;
      signal?: AbortSignal;
    },
  ): Promise<WorkspaceReviewSearchResult> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return searchWorkspaceReviewDiffs({
      manager: this.manager,
      workspace: identity,
      source,
      expectedSnapshotId: request.reviewSnapshotId,
      query: request.query,
      includeUntrackedFiles: request.includeUntrackedFiles,
      pageIndex: request.pageIndex ?? 0,
      pageSize: request.pageSize ?? 10,
      cache: this.reviewSearchCache,
      ...(request.signal ? { signal: request.signal } : {}),
    });
  }

  async saveFile(workspace: string, filePath: string, content: string): Promise<void> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return saveWorkspaceFile(this.manager, identity, filePath, content);
  }

  async runFileMutation<T>(workspace: string, operation: () => Promise<T>): Promise<T> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return this.manager.runMutation(identity, 'workspace', operation);
  }

  async checkout(workspace: string, branch: string): Promise<GitMutationResult> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return checkoutBranch(this.manager, identity, branch);
  }

  async createBranch(workspace: string, branch: string): Promise<GitMutationResult> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return createBranch(this.manager, identity, branch);
  }

  async commit(
    workspace: string,
    message: string,
    includeUnstaged?: boolean,
  ): Promise<GitMutationResult> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return commit(this.manager, identity, message, includeUnstaged);
  }

  async commitAndPush(workspace: string, message: string, includeUnstaged?: boolean) {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return commitAndPush(this.manager, identity, message, includeUnstaged);
  }

  async push(workspace: string): Promise<GitMutationResult> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return push(this.manager, identity);
  }

  async applyFileChangeAction(
    workspace: string,
    action: GitFileChangeAction,
    paths: string[],
    scope?: GitChangeScope,
  ): Promise<GitMutationResult> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    return applyFileChangeAction(this.manager, identity, { action, paths, scope });
  }

  async invalidate(
    workspace: string,
    kind: 'workspace' | 'repository' = 'repository',
  ): Promise<string> {
    const identity = await this.resolveSnapshotIdentity(workspace);
    this.reviewSearchCache.clear();
    return this.manager.invalidate(identity, { kind, reason: 'manual' });
  }

  invalidateAll(): void {
    this.reviewSearchCache.clear();
    this.manager.invalidateAll('manual');
  }

  async releaseWorkspace(workspace: string): Promise<boolean> {
    const identity = await this.resolveWorkspaceIdentity(workspace);
    this.reviewSearchCache.clear();
    this.graphReader.release(identity);
    return this.manager.releaseWorkspace(identity);
  }

  resolveWorkspaceIdentity(workspace: string): Promise<string> {
    return normalizeWorkspacePath(workspace);
  }

  close(): void {
    this.graphReader.clear();
    this.reviewSearchCache.clear();
    this.manager.close();
  }

  private async resolveSnapshotIdentity(workspace: string): Promise<string> {
    const identity = await this.resolveWorkspaceIdentity(workspace);
    this.manager.registerWorkspaceAlias(identity, workspace);
    return identity;
  }

  private projectChanges(snapshotId: string, value: GitChangesValue): GitChangesInfo {
    const cached = this.projectedChanges.get(value);
    if (cached?.snapshotId === snapshotId) return cached;
    const result = { snapshotId, ...value };
    this.projectedChanges.set(value, result);
    return result;
  }
}
