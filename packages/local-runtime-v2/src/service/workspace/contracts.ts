export interface WorkspaceSnapshotMaintenance {
  runSnapshotMaintenance?(): Promise<void>;
}
import type { WorkspaceGitChangedEvent } from './snapshot/snapshot-support.js';

export interface WorkspaceGitGraphRef {
  name: string;
  kind: 'head' | 'branch' | 'remote' | 'tag';
}

export interface WorkspaceGitGraphCommit {
  hash: string;
  parents: string[];
  author: string;
  authoredAt: number;
  subject: string;
  refs: WorkspaceGitGraphRef[];
}

export interface WorkspaceGitGraphPage {
  commits: WorkspaceGitGraphCommit[];
  nextCursor?: string;
}

export class WorkspaceGitGraphError extends Error {
  constructor(
    public readonly code: 'GRAPH_EXPIRED' | 'INVALID_GRAPH_REQUEST' | 'GRAPH_UNAVAILABLE',
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceGitGraphError';
  }
}

export interface HtmlPreviewLeaseError {
  ok: false;
  status: number;
  code: string;
  error: string;
}

export interface CreateWorkspaceHtmlPreviewOptions {
  bridgeScriptTag?: string;
  managed?: boolean;
}

export type CreateHtmlPreviewLeaseResult =
  | { ok: true; url: string; lease?: { token: string; ownerToken: string } }
  | HtmlPreviewLeaseError;

export type WorkspaceHtmlPreviewResourceResult =
  | {
      ok: true;
      body: string | ReadableStream<Uint8Array> | null;
      status: number;
      headers: Record<string, string>;
    }
  | HtmlPreviewLeaseError;

export interface ResolvedHtmlPreviewResource {
  ok: true;
  absolutePath: string;
  contentType: string;
}

export type GitChangesMode = 'fast' | 'full';
export type GitChangeScope = 'staged' | 'unstaged' | 'all';
export type ScopedGitChangeScope = Exclude<GitChangeScope, 'all'>;
export type GitFileChangeAction = 'stage' | 'unstage' | 'discard';

export interface GitChangedFile {
  path: string;
  originalPath?: string;
  status: 'added' | 'deleted' | 'modified';
  additions: number;
  deletions: number;
  changeScope?: ScopedGitChangeScope;
}

export interface GitChangesInfo {
  snapshotId: string;
  isGitRepo: boolean;
  changedFiles: number;
  stagedFiles: number;
  unstagedFiles: number;
  untrackedFiles: number;
  insertions: number;
  deletions: number;
  hasHead: boolean;
  files: GitChangedFile[];
  lineStatsStatus: 'ready' | 'partial' | 'skipped';
  error?: string;
}

export type GitChangesValue = Omit<GitChangesInfo, 'snapshotId'>;

export interface GitChangesBase {
  changes: GitChangesValue;
  untrackedPaths: Set<string>;
}

export interface GitMetadataInfo {
  snapshotId: string;
  isGitRepo: boolean;
  branch: string;
  isWorktree?: boolean;
  ahead?: number;
  behind?: number;
  hasUpstream?: boolean;
  hasRemote?: boolean;
  canPush?: boolean;
  hasHead?: boolean;
  error?: string;
}

export type GitMetadataValue = Omit<GitMetadataInfo, 'snapshotId'>;

export interface WorkspaceFileContent {
  type: 'text' | 'binary';
  content: string;
  encoding?: string;
  mimeType?: string;
  error?: string;
}

/** Runtime-owned file-system surface exposed by DesktopService. */
export interface WorkspaceFileTreeEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'other';
  ignored?: boolean;
}

export interface WorkspaceFileTreeResult {
  entries: WorkspaceFileTreeEntry[];
  nextCursor?: string;
  snapshotId: string;
}

export interface WorkspaceFileReadOptions {
  offset?: number;
  length?: number;
  maxBytes?: number;
  /** Preserve the selected bytes as base64 while retaining the logical file type. */
  raw?: boolean;
}

/** @internal Composition options; callers should depend on WorkspaceFileService. */
export interface WorkspaceFileServiceOptions {
  /** Maximum inline payload returned by read/preview operations. */
  maxInlineFileBytes?: number;
  /** Shares the workspace mutation barrier with Git and snapshot readers. */
  runFileMutation?: <T>(workspace: string, operation: () => Promise<T>) => Promise<T>;
}

export type InitializeWorkspaceFileServiceOptions = WorkspaceFileServiceOptions;

export interface WorkspaceFileWatchTarget {
  workspace: string;
  path: string;
}

export interface WorkspaceFileWatchFrame {
  kind: string;
  indexes?: number[];
}

export interface WorkspaceFileSearchInput {
  searchId: string;
  workspace: string;
  query: string;
  limit?: number;
  includeDirectories?: boolean;
}

export interface WorkspaceFileSearchUpdate {
  searchId: string;
  query: string;
  paths: string[];
  complete: boolean;
}

export interface WorkspaceFileService {
  /**
   * `managesPath` names the files the interceptor owns; chunked uploads refuse them. Without it
   * the interceptor owns every path and chunked uploads are refused.
   */
  bindSaveInterceptor(
    interceptor: <T>(path: string, content: string, save: () => Promise<T>) => Promise<T>,
    managesPath?: (path: string) => Promise<boolean>,
  ): void;
  watchFiles(targets: readonly WorkspaceFileWatchTarget[]): AsyncIterable<WorkspaceFileWatchFrame>;
  streamSearch(
    input: WorkspaceFileSearchInput,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<WorkspaceFileSearchUpdate>>;
  stopSearch(searchId: string): void;
  listFileTree(input: {
    workspace: string;
    path?: string;
    cursor?: string;
    limit?: number;
    includeHidden?: boolean;
  }): Promise<WorkspaceFileTreeResult>;
  readFile(
    workspace: string,
    filePath: string,
    options?: WorkspaceFileReadOptions,
  ): Promise<
    WorkspaceFileContent & {
      sizeBytes: number;
      truncated: boolean;
      revision?: string;
    }
  >;
  saveFile(input: {
    workspace: string;
    filePath: string;
    content?: string;
    contentBase64?: string;
    encoding?: string;
    expectedRevision?: string;
  }): Promise<{ ok: boolean; revision?: string; error?: string }>;
  /** Chunked save for files that do not fit one request; same semantics as `saveFile`. */
  beginUpload(input: {
    workspace: string;
    filePath: string;
    sizeBytes: number;
    expectedRevision?: string;
  }): Promise<{ uploadId: string; maxChunkBytes: number }>;
  appendUpload(input: {
    uploadId: string;
    offset: number;
    contentBase64: string;
  }): Promise<{ receivedBytes: number }>;
  commitUpload(input: { uploadId: string }): Promise<{ ok: boolean; revision?: string }>;
  abortUpload(input: { uploadId: string }): Promise<{ ok: boolean }>;
  searchFiles(
    workspace: string,
    query: string,
    limit?: number,
    includeDirectories?: boolean,
  ): Promise<string[]>;
  previewFile(filePath: string): Promise<{
    contentBase64: string;
    mimeType: string;
    sizeBytes: number;
  }>;
  listFsDirs(input: {
    directory?: string;
    query?: string;
    maxdepth?: number;
    offset?: number;
    limit?: number;
    hideDotFiles?: boolean;
  }): Promise<{
    entries: Array<{ relative: string; absolute: string; type: 'dir' }>;
    total: number;
  }>;
  getFsGitInfo(path: string): Promise<{
    isGitWorkspace: boolean;
    isInsideWorktree: boolean;
    hasHead: boolean;
  }>;
  /** Resolves once in-flight uploads ended and their temporary files were removed. */
  close(): void | Promise<void>;
}

export interface WorkspaceIndexingPreference {
  enabled: boolean;
  forced: boolean;
}

/** Session identity required by the workspace indexing owner. */
export interface WorkspaceIndexingSession {
  readonly sessionId: string;
  readonly workspaceDir: string;
  /** Only an explicitly selected workspace is eligible for remote indexing. */
  readonly isDefaultWorkspace?: boolean;
  /** Eval captures follow root conversations and SideChats; child Turns land in the root's next capture. */
  readonly parentSessionId?: string | null;
  readonly visibility?: 'visible' | 'hidden';
  readonly sideChatOrigin?: unknown;
}

/** Why an internal-build eval capture is taken; `turnId` matches the Turn's model-call reports. */
export type WorkspaceEvalCaptureTrigger =
  | { readonly trigger: 'session_created' }
  | { readonly trigger: 'turn_start'; readonly turnId: string; readonly turnSequence: number }
  | { readonly trigger: 'turn_end'; readonly turnId: string; readonly turnSequence: number };

export type WorkspaceIndexingPreparationResult =
  | { readonly status: 'disabled' }
  | { readonly status: 'no_session' }
  | { readonly status: 'no_workspace' }
  | { readonly status: 'degraded'; readonly code: string }
  | { readonly status: 'already_prepared'; readonly revisionId: string }
  | {
      readonly status: 'skipped_limit';
      readonly reason: 'file_count' | 'total_bytes';
      readonly limit?: number;
      readonly observed?: number;
    }
  | { readonly status: 'skipped_timeout'; readonly timeoutMs: number }
  | {
      readonly status: 'captured';
      readonly kind: 'initial' | 'revision';
      readonly revisionId: string;
      readonly rootHash: string;
    };

export type WorkspaceIndexingRevisionResult =
  | { readonly status: 'disabled' }
  | { readonly status: 'not_prepared' }
  | { readonly status: 'unchanged'; readonly revisionId: string }
  | { readonly status: 'degraded'; readonly code: string }
  | Exclude<
      WorkspaceIndexingPreparationResult,
      | { readonly status: 'disabled' }
      | { readonly status: 'no_session' }
      | { readonly status: 'no_workspace' }
      | { readonly status: 'already_prepared' }
    >;

/** Low-level worker seam. The V2 owner keeps preference and session policy above it. */
export interface WorkspaceIndexingWorker extends WorkspaceSnapshotMaintenance {
  prepareSessionStart(
    input: Pick<WorkspaceIndexingSession, 'sessionId' | 'workspaceDir'>,
  ): Promise<WorkspaceIndexingPreparationResult>;
  captureRevisionAfterTurn(
    input: Pick<WorkspaceIndexingSession, 'sessionId' | 'workspaceDir'>,
  ): Promise<WorkspaceIndexingRevisionResult>;
  /** Internal builds only; a no-op on every other build. */
  captureEvalTurn?(
    input: Pick<WorkspaceIndexingSession, 'sessionId' | 'workspaceDir'> & {
      readonly eval: WorkspaceEvalCaptureTrigger;
      readonly signal?: AbortSignal;
    },
  ): Promise<void>;
  prewarm(workspaceDir: string): void | Promise<void>;
  holdTurn?(input: { readonly workspaceDir: string; readonly turnKey: string }): Promise<void>;
  releaseTurn?(turnKey: string): void;
  closePrewarm(): void;
  /** Optional until the worker's storage cleanup is fully moved into V2. */
  deleteSession?(sessionId: string, completeDeletion?: () => Promise<void>): Promise<void>;
}

export interface WorkspaceIdeApp {
  readonly id?: string;
  readonly name?: string;
  readonly icon?: string;
  readonly available?: boolean;
}

export interface WorkspaceLocalActionInput {
  readonly workspace?: string;
  readonly path?: string;
}

export interface WorkspaceLocalFileInput {
  readonly workspace: string;
  readonly path: string;
}

export interface WorkspaceOpenInIdeInput extends WorkspaceLocalActionInput {
  readonly ideId: string;
}

export interface WorkspaceLocalActionResult {
  readonly ok?: boolean;
  readonly error?: string;
  readonly code?: string;
}

/** Host-local effects (open/reveal/IDE) are explicitly separated from remote file operations. */
export interface WorkspaceLocalActionsPort {
  openApp(input: WorkspaceLocalActionInput): Promise<void>;
  listIdeApps(): Promise<readonly WorkspaceIdeApp[]>;
  openFile(input: WorkspaceLocalFileInput): Promise<WorkspaceLocalActionResult>;
  revealFile(input: WorkspaceLocalFileInput): Promise<WorkspaceLocalActionResult>;
  openFileInIde(input: WorkspaceOpenInIdeInput): Promise<WorkspaceLocalActionResult>;
}

export interface WorkspaceLocalActionsService extends WorkspaceLocalActionsPort {}

export interface InitializeWorkspaceLocalActionsServiceOptions {
  /** Omitted for headless owners; calls then fail closed without touching the OS. */
  readonly port?: WorkspaceLocalActionsPort;
}

export interface WorkspaceIndexingService extends WorkspaceSnapshotMaintenance {
  getPreference(): Promise<WorkspaceIndexingPreference>;
  setEnabled(enabled: boolean): Promise<WorkspaceIndexingPreference>;
  prewarm(workspaceDir: string): Promise<void>;
  prepareSessionStart(sessionId: string): Promise<WorkspaceIndexingPreparationResult>;
  captureRevisionAfterTurn(sessionId: string): Promise<WorkspaceIndexingRevisionResult>;
  /**
   * Internal-build eval chain. Detached: the caller never waits for the scan,
   * failures are swallowed, and the indexing preference is not read.
   */
  captureEvalTurn(sessionId: string, trigger: WorkspaceEvalCaptureTrigger): void;
  /**
   * Pre-Turn eval capture awaited before `AgentHost` starts executing the Turn
   * so inter-Turn manual edits (`A0 -> A1`) are separated from Agent mutations
   * (`A1 -> B`). Bounded and non-throwing; instant no-op on non-internal builds.
   */
  captureEvalTurnBeforeStart(
    sessionId: string,
    turn: {
      readonly turnId: string;
      readonly turnSequence: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<void>;
  beginTurn?(sessionId: string, turnId: string, signal?: AbortSignal): Promise<void>;
  endTurn?(sessionId: string, turnId: string): void;
  deleteSession(sessionId: string, completeDeletion?: () => Promise<void>): Promise<void>;
  close(): void;
}

export interface InitializeWorkspaceIndexingServiceOptions {
  preferences: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
  };
  /** Existing scanner/worker exposed through a narrow compatibility port. */
  worker?: WorkspaceIndexingWorker;
  /** V2 Session repository lookup used for eligibility and workspace binding. */
  getSession?: (sessionId: string) => Promise<WorkspaceIndexingSession | undefined>;
  prewarm?: (workspaceDir: string) => Promise<unknown> | unknown;
  forced?: boolean;
}

export interface WorkspaceFileDiff extends WorkspaceFileContent {
  file?: string;
  originalPath?: string;
  additions?: number;
  deletions?: number;
  status?: GitChangedFile['status'];
  diff?: string;
  previewState?: 'ready' | 'binary' | 'too_large' | 'no_diff';
  changeScope?: ScopedGitChangeScope;
}

export interface WorkspaceDiffSnapshot {
  snapshotId: string;
  diffs: WorkspaceFileDiff[];
}

export interface WorkspaceDiffContext {
  contextContent: string;
  changeScope?: ScopedGitChangeScope;
}

export type WorkspaceReviewSource =
  | { type: 'workspace' }
  | { type: 'commit'; baseRef: string; commitSha: string }
  | { type: 'branch'; baseRef: string };

export interface WorkspaceReviewCommit {
  sha: string;
  shortSha: string;
  subject: string;
  authorName: string;
  message?: string;
  committedAtMs: number;
  additions?: number;
  deletions?: number;
  isMerge?: boolean;
}

export interface WorkspaceReviewCommitList {
  baseCommit: string;
  headCommit: string;
  totalCount: number;
  items: WorkspaceReviewCommit[];
}

export interface WorkspaceReviewUntrackedOmission {
  count: number;
  limit: number;
}

export interface WorkspaceReviewFile {
  fileId: string;
  path: string;
  originalPath?: string;
  status: GitChangedFile['status'];
  changeScope?: ScopedGitChangeScope;
  revision: string;
  type?: 'text' | 'binary';
  additions: number;
  deletions: number;
  changedBytes?: number;
  maxChangedLineBytes?: number;
  generated?: boolean;
  untracked?: boolean;
}

export interface WorkspaceReviewSummary {
  repositoryId: string;
  reviewSnapshotId: string;
  source: WorkspaceReviewSource;
  baseCommit?: string;
  headCommit?: string;
  workspaceSnapshotId?: string;
  files: WorkspaceReviewFile[];
  totals: {
    files: number;
    additions: number;
    deletions: number;
    changedBytes?: number;
  };
  untrackedFilesOmitted?: WorkspaceReviewUntrackedOmission;
}

export interface WorkspaceReviewFileDiff {
  fileId: string;
  diff?: WorkspaceFileDiff;
  errorCode?: string;
  error?: string;
}

export interface WorkspaceReviewFileContent extends WorkspaceFileContent {
  fileId: string;
  path: string;
  side: 'old' | 'new';
}

interface WorkspaceReviewSearchFile {
  fileId: string;
  path: string;
  matchCount: number;
}

export interface WorkspaceReviewSearchResult {
  reviewSnapshotId: string;
  matchedFiles: WorkspaceReviewSearchFile[];
  totalMatches: number;
  totalMatchedFiles: number;
  pageIndex: number;
  pageSize: number;
  matchesBeforePage: number;
  hasPreviousPage: boolean;
  hasNextPage: boolean;
  untrackedFilesOmitted?: WorkspaceReviewUntrackedOmission;
}

export type WorkspaceReviewSearchTooLargeReason = 'index';

export class WorkspaceReviewSearchTooLargeError extends Error {
  override readonly name = 'WorkspaceReviewSearchTooLargeError';

  constructor(readonly reason: WorkspaceReviewSearchTooLargeReason) {
    super('Review search exceeded its safe in-memory index budget');
  }
}

export interface GitMutationResult {
  success: boolean;
  output?: string;
  error?: string;
}

export interface GitBranchesInfo {
  success: boolean;
  current: string;
  branches: string[];
  local?: string[];
  remote?: string[];
  error?: string;
}

export interface GitDefaultBranchInfo {
  success: boolean;
  branch?: string;
  source?: string;
  error?: string;
}

export interface GitWorktreeInfo {
  path?: string;
  branch?: string;
  head?: string;
  isMain?: boolean;
  isLocked?: boolean;
  isActive?: boolean;
  isMcodeManaged?: boolean;
  lastModifiedMs?: number;
}

export interface GitWorktreesInfo {
  success: boolean;
  current?: string;
  worktrees?: GitWorktreeInfo[];
  error?: string;
}

export interface WorkspaceWorktreeCreateOptions {
  branch?: string;
  dirName?: string;
  base?: string;
}

export interface WorkspaceWorktreeCreateResult {
  success: boolean;
  status?: number;
  worktreeDir?: string;
  branch?: string;
  resolvedBase?: string;
  error?: string;
}

/** @internal Shared result detail for the HTTP adapter. */
export type WorktreeRemovalReason =
  | 'main_worktree'
  | 'active_worktree'
  | 'not_found'
  | 'locked_worktree'
  | 'dirty_worktree'
  | 'unknown';

export interface WorkspaceWorktreeRemovalResult {
  status: number;
  success: boolean;
  reason?: WorktreeRemovalReason;
  error?: string;
}

export interface WorkspaceWorktreeBatchRemovalResult {
  success: boolean;
  removedPaths: string[];
  failedItems: Array<{ worktreeDir: string; reason: WorktreeRemovalReason; error?: string }>;
  error?: string;
}

export interface InitializeWorkspaceGitServiceOptions {
  watchWorkspace?: boolean;
  publishChanged?: (event: WorkspaceGitChangedEvent) => void;
  instanceId?: string;
  maxWorkspaces?: number;
  listRunningWorktreeDirs?: () => Promise<readonly string[]>;
}

export class WorkspaceGitSnapshotChangedError extends Error {
  override readonly name = 'WorkspaceGitSnapshotChangedError';

  constructor(readonly snapshotId?: string) {
    super('Workspace Git snapshot changed while the requested content was being generated');
  }
}

export class WorkspaceGitCommandError extends Error {
  override readonly name = 'WorkspaceGitCommandError';

  constructor(
    readonly operation: 'diff' | 'ls-files',
    readonly exitCode: number,
    details: string,
  ) {
    super(`Git ${operation} failed with exit code ${exitCode}: ${details || 'unknown error'}`);
  }
}
