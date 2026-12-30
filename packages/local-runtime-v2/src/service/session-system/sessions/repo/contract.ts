import type { AgentShellPreference, ResolvedAgentShell } from '../../../agent-shell/index.js';
import type { AppDb } from '../../../../infra/db/client.js';
import type { ConversationModelThinkingSelection } from '@mavis/conversation-contract';
import type {
  SessionAgentDefinition,
  FrozenAgentExecutionDefinition,
  SessionAgentDefinitionCreate,
  TaskSessionBinding,
  TaskSessionBindingCreate,
} from './agent-binding.js';
import type { SessionMemoryPolicy } from '../memory-policy.js';

export const SESSION_RUNTIMES = ['pi-agent', 'opencode'] as const;
export const SESSION_TYPES = ['root', 'branch'] as const;
export const SESSION_STATUSES = ['idle', 'started', 'error', 'aborted', 'interrupted'] as const;
export const LEGACY_SESSION_STATUSES = [...SESSION_STATUSES, 'finished'] as const;
export const SESSION_VISIBILITIES = ['visible', 'hidden'] as const;
export const SESSION_KINDS = [
  'conversation',
  'task',
  'peek',
  'channel',
  'cron',
  'unknown',
] as const;
export const SESSION_RUN_LOCATION_MODES = ['current', 'new-worktree', 'existing-worktree'] as const;

export type SessionRuntime = (typeof SESSION_RUNTIMES)[number];
export type SessionType = (typeof SESSION_TYPES)[number];
export type SessionTypeInput = SessionType | 'task';
export type SessionStatus = (typeof SESSION_STATUSES)[number];
export type LegacySessionStatus = (typeof LEGACY_SESSION_STATUSES)[number];
export type SessionVisibility = (typeof SESSION_VISIBILITIES)[number];
export type SessionKind = (typeof SESSION_KINDS)[number];
export type SessionRunLocationMode = (typeof SESSION_RUN_LOCATION_MODES)[number];
export type SessionDataOrigin = 'local-runtime' | 'legacy-opencode' | 'unknown';
export type SessionOrigin = 'user' | 'root-repair';
export type SessionTitleSource = 'default' | 'auto' | 'manual';
export type SessionTitleReviewState = 'pending' | 'completed';

export interface SessionTitleExpectation {
  readonly title: string | null;
  readonly source?: SessionTitleSource;
  readonly reviewState?: SessionTitleReviewState;
  readonly reviewTurnId?: string | null;
}
export type AppMode = 'coding' | 'work';
/**
 * How a Session calls tools: `ptc` hides ordinary tools behind run_code, `native` calls them
 * directly. Absent (Sessions created before the field existed) reads as `native`.
 */
export type SessionToolCallMode = 'native' | 'ptc';
export type SessionInteractionMode = 'plan' | 'goal';

export interface SessionRunLocation {
  readonly mode: SessionRunLocationMode;
  readonly resolvedDir: string;
  readonly resolvedBranch?: string;
  readonly parentRepoDir?: string;
  readonly createdAt: number;
  /** Unix ms when automatic cleanup removed this worktree; absent while it exists. */
  readonly cleanedAt?: number;
  /** False once restore found the cleanup snapshot gone; absent means restorable. */
  readonly restorable?: false;
}

export interface SessionMiniAppOrigin {
  readonly pluginId: string;
  readonly createdAtMs: number;
  /** Chat session whose side panel opened the Mini App; absent for Node-initiated sessions. */
  readonly hostSessionId?: string;
}

export interface SideChatOrigin {
  readonly mainSessionId: string;
  readonly capturedAtMs: number;
  readonly historyRevision: string;
  readonly sourceMessageId?: string;
  readonly inheritedThroughMessageId?: string;
}

export interface SessionBunnyGreeting {
  readonly status: 'queued' | 'running' | 'ready' | 'failed' | 'skipped';
  readonly attempt: number;
  readonly requestId?: string;
  readonly turnId?: string;
  readonly result?: { readonly greeting: string; readonly prompts: string[] };
  readonly candidate?: { readonly greeting: string; readonly prompts: string[] };
  readonly error?: string;
}

/**
 * Per-Session second-opinion model selection. The runtime resolves it on every Turn and never
 * persists anything derived from it.
 */
export interface SessionAdvisorSelection {
  readonly enabled: boolean;
  /** `providerId/modelId`. */
  readonly model?: string;
  readonly thinking?: ConversationModelThinkingSelection;
  /** The advisor's own window choice; absent uses the catalog default. */
  readonly contextWindow?: number;
}

export interface SessionBunnyTaskModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly effort?: string;
  readonly contextLimit?: number;
}

export interface SessionRecord {
  /** Bunny stores both halves of an applied preset in one root-session update. */
  readonly bunnyModelPlan?: {
    readonly automatic?: boolean;
    readonly id?: string;
    /** Absent inherits the task setting; null records an explicit clear. */
    readonly task?: SessionBunnyTaskModel | null;
  };
  readonly bunnyGreeting?: SessionBunnyGreeting;
  readonly agentShell?: ResolvedAgentShell;
  /**
   * Frozen Shell preference snapshot captured at Session create time.
   * Independent of any later global preference change so historical Sessions
   * keep their originally selected Shell even after the user toggles it.
   */
  readonly agentShellPreference?: AgentShellPreference;
  readonly sessionId: string;
  readonly agentName: string;
  readonly workspaceDir: string;
  /**
   * The registered Project this Session belongs to, when the creator knows it and the
   * execution directory alone would say something else: an assignment asked to run in a
   * directory inside a Project records the Project root here, so neither the record service
   * nor the database trigger registers the sub directory as a Project of its own. Absent for
   * every other creator, which keeps the `workspaceDir`-derived behaviour unchanged.
   */
  readonly projectWorkspaceDir?: string;
  readonly isDefaultWorkspace?: boolean;
  readonly runtime: SessionRuntime;
  readonly sessionType: SessionType;
  readonly sessionKind: SessionKind;
  readonly archived: boolean;
  readonly title?: string | null;
  readonly titleSource?: SessionTitleSource;
  /** Only newly generated automatic titles opt in; terminal claims survive restarts. */
  readonly titleReviewState?: SessionTitleReviewState;
  readonly titleReviewTurnId?: string;
  /** Claimed naming attempts for a Session that still shows a fallback title; bounds the retries. */
  readonly titleReviewAttempts?: number;
  readonly parentSessionId?: string | null;
  readonly visibility?: SessionVisibility;
  /** Set only when startup stale-empty sweep hid a visible conversation; cleared on reopen. */
  readonly staleEmptyHidden?: true;
  readonly purpose?: string;
  readonly originCronId?: string;
  /** Mini App that owns this hidden Agent session; immutable after create. */
  readonly miniAppOrigin?: SessionMiniAppOrigin;
  readonly runLocation?: SessionRunLocation;
  readonly appMode?: AppMode;
  /**
   * Set when the Session is created and refreshed only after a summary (`llm_checkpoint`)
   * compaction, so a `beta.ptc` toggle never rewrites the prompt prefix of an ongoing
   * conversation.
   */
  readonly toolCallMode?: SessionToolCallMode;
  readonly interactionMode?: SessionInteractionMode;
  readonly memoryPolicy?: SessionMemoryPolicy;
  readonly status: SessionStatus;
  readonly errorMessage?: string;
  readonly errorCode?: number;
  readonly errorSource?: string;
  readonly errorDetail?: string;
  readonly errorProviderId?: string;
  readonly effectiveModel?: string | null;
  readonly effectiveModelVariant?: string | null;
  readonly effectiveModelThinking?: ConversationModelThinkingSelection | null;
  readonly effectiveModelContextWindow?: number | null;
  readonly effectiveModelMaxOutputTokens?: number | null;
  /** `null` clears the selection on update; a persisted read returns it as absent. */
  readonly advisor?: SessionAdvisorSelection | null;
  readonly scratchpadPath?: string;
  readonly origin?: SessionOrigin;
  readonly sideChatOrigin?: SideChatOrigin;
  readonly sessionDataVersion?: number;
  readonly sessionOrigin?: SessionDataOrigin;
  /** Caller Session recorded by session_create. Absent for every other creator. */
  readonly createdBySessionId?: string;
  /** Directory relative to <dataDir>/v2/sessions; assigned once by the history owner. */
  readonly historyRelativeDir?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type SessionWriteRecord = Omit<SessionRecord, 'sessionType'> & {
  readonly sessionType: SessionTypeInput;
};

/** Lightweight identity sufficient to resolve the canonical history directory. */
export type SessionHistoryIdentity = Pick<
  SessionRecord,
  'sessionId' | 'createdAtMs' | 'historyRelativeDir'
>;

export interface SessionCreateInput {
  readonly agentShell?: ResolvedAgentShell;
  readonly agentShellPreference?: AgentShellPreference;
  readonly sessionId: string;
  readonly agentName: string;
  readonly workspaceDir: string;
  /** Storage-only Project association used by the Project list query. */
  readonly projectId?: number | null;
  readonly runtime: SessionRuntime;
  readonly sessionKind?: SessionKind;
  readonly sessionType?: SessionTypeInput;
  readonly status?: SessionStatus;
  readonly archived?: boolean;
  readonly visibility?: 'visible' | 'hidden';
  readonly title?: string | null;
  readonly titleSource?: SessionTitleSource;
  readonly parentSessionId?: string | null;
  readonly purpose?: string;
  readonly originCronId?: string;
  readonly miniAppOrigin?: SessionMiniAppOrigin;
  readonly isDefaultWorkspace?: boolean;
  readonly projectWorkspaceDir?: SessionRecord['projectWorkspaceDir'];
  readonly runLocation?: SessionRecord['runLocation'];
  readonly appMode?: SessionRecord['appMode'];
  readonly toolCallMode?: SessionRecord['toolCallMode'];
  readonly errorMessage?: string;
  readonly errorCode?: number;
  readonly errorSource?: string;
  readonly errorDetail?: string;
  readonly errorProviderId?: string;
  readonly effectiveModel?: string | null;
  readonly effectiveModelVariant?: string | null;
  readonly effectiveModelThinking?: ConversationModelThinkingSelection | null;
  readonly effectiveModelContextWindow?: number | null;
  readonly effectiveModelMaxOutputTokens?: number | null;
  readonly advisor?: SessionAdvisorSelection | null;
  readonly memoryPolicy?: SessionMemoryPolicy;
  readonly origin?: SessionOrigin;
  readonly sideChatOrigin?: SideChatOrigin;
  readonly sessionOrigin?: SessionDataOrigin;
  readonly sessionDataVersion?: number;
  /** Caller Session recorded by session_create. Other creators leave it unset. */
  readonly createdBySessionId?: string;
  readonly scratchpadPath?: string;
  /** Immutable execution authority, written atomically with every new Task Session row. */
  readonly agentDefinition?: SessionAgentDefinitionCreate;
  /** V1 compatibility input for Task callers that have not moved to `agentDefinition`. */
  readonly taskAgentBinding?: TaskSessionBindingCreate;
  readonly createdAtMs?: number;
  readonly updatedAtMs?: number;
}

/** Frozen config snapshot persisted for a historical Task without rewriting its model group. */
export interface SessionTaskAgentBindingBackfill {
  readonly taskAgentBinding: TaskSessionBindingCreate;
}

/** Frozen config snapshot persisted without changing a historical model group. */
export interface SessionAgentDefinitionBackfill {
  readonly agentDefinition: SessionAgentDefinitionCreate;
}

type CanonicalSessionUpdateFields = Partial<
  Omit<
    SessionRecord,
    | 'sessionId'
    | 'createdAtMs'
    | 'runtime'
    | 'sessionOrigin'
    | 'originCronId'
    | 'miniAppOrigin'
    | 'sessionKind'
    | 'sessionDataVersion'
    | 'historyRelativeDir'
    | 'agentShellPreference'
  >
>;

export type SessionUpdateFields = Omit<CanonicalSessionUpdateFields, 'sessionType'> & {
  readonly sessionType?: SessionTypeInput;
  readonly modelParameterSnapshot?: FrozenAgentExecutionDefinition['model']['parameterSnapshot'];
};

/** The folder a Session works in after it moves to another Project. */
export interface SessionWorkspaceRebind {
  readonly workspaceDir: string;
  readonly isDefaultWorkspace: boolean;
}

export interface SessionListOptions {
  readonly excludeInternalDefaultRoots?: boolean;
  /** 默认为最近更新优先；后台回填使用最旧更新优先及对应游标。 */
  readonly order?: 'recent' | 'oldest-updated';
  readonly agentName?: string;
  readonly runtime?: SessionRuntime;
  readonly workspaceDir?: string;
  /** 落在其中任一工作目录的 Session；空列表不限。 */
  readonly workspaceDirs?: readonly string[];
  /** 工作目录是其中某个目录、或在它之下的 Session；空列表不限。 */
  readonly workspaceRoots?: readonly string[];
  /** 属于其中任一项目的 Session，取值同项目 key（`default` 或 `workspace:<项目目录>`）；空列表不限。 */
  readonly projectKeys?: readonly string[];
  readonly requireWorkspaceDir?: boolean;
  /** `null` lists only sessions without a cron origin. */
  readonly originCronId?: string | null;
  readonly parentSessionId?: string | null;
  readonly archived?: boolean;
  readonly includeHidden?: boolean;
  readonly includeSessionKinds?: readonly SessionKind[];
  readonly excludeSessionKinds?: readonly SessionKind[];
  readonly includePurposePrefix?: string;
  readonly excludePurposePrefix?: string;
  readonly sessionType?: SessionType;
  readonly search?: string;
  readonly cursor?: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly scanLimit?: number;
}

export type SessionCountOptions = Omit<
  SessionListOptions,
  'originCronId' | 'search' | 'cursor' | 'offset' | 'limit' | 'scanLimit'
>;

export interface SessionPage {
  readonly sessions: readonly SessionRecord[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
  /** 只有搜索时才有：本页正文命中关键词的 Session 每个一条，标题命中的也算。 */
  readonly messageMatches?: readonly SessionSearchMessageMatch[];
  /** 只有搜索时才有：本页每个 Session 所属项目的 key，键是 sessionId。 */
  readonly projectKeys?: Readonly<Record<string, string>>;
}

/** 正文命中关键词的 Session 里最新的一条命中消息，`snippet` 是它正文里关键词前后的一小段。 */
export interface SessionSearchMessageMatch {
  readonly sessionId: string;
  readonly messageId: string;
  readonly snippet: string;
}

export interface SessionSearchOptions {
  readonly keyword?: string;
  readonly agentName?: string;
  readonly limit?: number;
  readonly cursor?: string;
  /** 只要这些工作目录里的 Session；不传或空列表不限。传了 `projectKeys` 时以它为准。 */
  readonly workspaceDirs?: readonly string[];
  /** 只要这些项目里的 Session，项目 key 和侧栏一致（`default` 或 `workspace:<项目目录>`）。 */
  readonly projectKeys?: readonly string[];
  readonly includeArchived?: boolean;
}

export interface SessionCronOriginPageOptions {
  readonly originCronId: string;
  readonly archived?: boolean;
  readonly includeHidden?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface SessionTreeFilter {
  readonly archived?: boolean;
  readonly includeHidden: boolean;
  readonly excludeInternalTreeSessions: boolean;
  readonly includeSessionKinds?: readonly SessionKind[];
  readonly excludeSessionKinds?: readonly SessionKind[];
  readonly includePurposePrefix?: string;
  readonly excludePurposePrefix?: string;
}

export type SessionRootPageOptions = SessionTreeFilter & {
  /**
   * Scopes the root scan to a single Agent. Leaving it undefined keeps the scan
   * cross-Agent, which is what the sidebar aggregate needs: Desktop renders one
   * Recents list covering every Agent, not just the primary one.
   * `sessionAgentNamePredicate` already emits no WHERE clause for `undefined`,
   * so the cross-Agent read reuses the same keyset-cursor query instead of a
   * second SQL path.
   */
  readonly agentName?: string;
  readonly runtime?: SessionRuntime;
  readonly limit?: number;
  readonly cursor?: string;
};

export type SessionProjectRootPageOptions = SessionTreeFilter & {
  readonly projectId: number;
  readonly agentName?: string;
  readonly limit?: number;
  readonly cursor?: string;
};

export type SessionProjectPreviewOptions = SessionTreeFilter & {
  readonly agentName?: string;
  readonly limit?: number;
};

export type SessionChildrenOptions = SessionTreeFilter;

export interface SessionStaleOptions {
  readonly updatedBeforeMs?: number;
  readonly excludedSessionIds?: readonly string[];
  readonly limit?: number;
}

export interface StaleSessionCandidate {
  readonly sessionId: string;
  readonly agentName: string;
  readonly status: 'started';
  readonly updatedAtMs: number;
}

export interface SessionRootSwapInput {
  readonly visibility?: SessionVisibility;
  readonly agentName: string;
  readonly nextRootSessionId: string;
  readonly archivedRootTitle: string;
  readonly linkPreviousRootsToNext?: boolean;
}

export interface SessionRootSwapResult {
  readonly previousRoots: readonly SessionRecord[];
  readonly nextRoot: SessionRecord;
}

export type AgentSessionTerminalOutcome = 'completed' | 'failed' | 'aborted';

/** The Turn a Session's last Agent terminal write belongs to, and its outcome. */
export interface AgentTurnTerminal {
  readonly turnId: string;
  readonly outcome: AgentSessionTerminalOutcome;
}

export interface AgentSessionStateMutation {
  readonly sessionId: string;
  readonly turnId: string;
  readonly turnSequence: number;
  readonly eventId: string;
  readonly runtimeSeq?: number;
  readonly update: SessionUpdateFields & { readonly status: SessionStatus };
  readonly terminalOutcome?: AgentSessionTerminalOutcome;
}

export type AgentSessionStateWriteResult =
  | { readonly status: 'applied' }
  | { readonly status: 'duplicate' }
  | { readonly status: 'stale' }
  | { readonly status: 'not-found' }
  | { readonly status: 'conflict' };

export const SESSION_REPOSITORY_CAPABILITIES = [
  'get',
  'getMany',
  'has',
  'create',
  'getTaskAgentBinding',
  'backfillTaskAgentBindingIfAbsent',
  'upsertImportedLegacy',
  'upsert',
  'update',
  'detachCronSessions',
  'delete',
  'touch',
  'swapRoot',
  'reparentChildren',
  'applyAgentState',
  'readAgentTurnTerminal',
  'list',
  'count',
  'listPage',
  'searchPage',
  'listByCronOriginPage',
  'listStalePiSessions',
  'listRootPage',
  'listChildren',
  'listChildrenMany',
  'listProjectRootPage',
  'listProjectRootPreviews',
] as const;

export interface SessionRepository {
  get(sessionId: string): Promise<SessionRecord | undefined>;
  getMany(sessionIds: readonly string[]): Promise<Array<SessionRecord | undefined>>;
  has(sessionId: string): Promise<boolean>;
  create(input: SessionCreateInput): Promise<SessionRecord>;
  getSessionAgentDefinition(sessionId: string): Promise<SessionAgentDefinition | undefined>;
  backfillSessionAgentDefinitionIfAbsent(
    sessionId: string,
    backfill: SessionAgentDefinitionBackfill,
  ): Promise<SessionAgentDefinition>;
  replaceSessionAgentDefinitionIfLegacy(
    sessionId: string,
    next: SessionAgentDefinitionBackfill,
  ): Promise<SessionAgentDefinition>;
  /** V1 rollback mirror only; production turns must use the generic API above. */
  getTaskAgentBinding(sessionId: string): Promise<TaskSessionBinding | undefined>;
  backfillTaskAgentBindingIfAbsent(
    sessionId: string,
    backfill: SessionTaskAgentBindingBackfill,
  ): Promise<TaskSessionBinding>;
  upsertImportedLegacy(record: SessionWriteRecord): Promise<void>;
  upsert(record: SessionWriteRecord): Promise<void>;
  /** Title text and optional provenance are checked atomically with the write. */
  update(
    sessionId: string,
    fields: SessionUpdateFields,
    expectedModel?: SessionModelSnapshot,
    expectedTitle?: SessionTitleExpectation,
  ): Promise<SessionRecord | undefined>;
  /**
   * Points an existing Session at another folder in one transaction and keeps its activity
   * time. Drops the old folder's Project hint and run location and rebinds a V2 frozen Agent
   * definition's Project; the Project triggers move the association.
   */
  rebindWorkspace(
    sessionId: string,
    target: SessionWorkspaceRebind,
  ): Promise<SessionRecord | undefined>;
  /** Remove scheduled-task ownership while preserving the conversation and its content. */
  detachCronSessions(originCronId: string, targetSessionId?: string): Promise<SessionRecord[]>;
  delete(sessionId: string): Promise<void>;
  touch(sessionId: string, updatedAtMs?: number): Promise<void>;
  swapRoot(input: SessionRootSwapInput): Promise<SessionRootSwapResult>;
  reparentChildren(parentSessionId: string, nextParentSessionId: string | null): Promise<void>;
  applyAgentState(input: AgentSessionStateMutation): Promise<AgentSessionStateWriteResult>;
  /**
   * Turn and terminal outcome the AgentHost last reported for this Session.
   * Starting a Turn clears the outcome, so `failed` means the Turn named by
   * `turnId` ended as a runtime failure and not as a Queue rejection or a
   * crash recovery.
   */
  readAgentTurnTerminal(sessionId: string): Promise<AgentTurnTerminal | undefined>;
  /** First writer wins; returns the authoritative persisted directory. */
  bindHistoryRelativeDir(sessionId: string, relativeDir: string): Promise<string | undefined>;
  listHistoryIdentities(): Promise<SessionHistoryIdentity[]>;
  list(options?: SessionListOptions): Promise<SessionRecord[]>;
  count(options?: SessionCountOptions): Promise<number>;
  listPage(options?: SessionListOptions): Promise<SessionPage>;
  searchPage(options?: SessionSearchOptions): Promise<SessionPage>;
  listByCronOriginPage(options: SessionCronOriginPageOptions): Promise<SessionPage>;
  listStalePiSessions(options?: SessionStaleOptions): Promise<StaleSessionCandidate[]>;
  listRootPage(options: SessionRootPageOptions): Promise<SessionPage>;
  listChildren(parentSessionId: string): Promise<SessionRecord[]>;
  listChildrenMany(
    parentSessionIds: readonly string[],
    options?: SessionChildrenOptions,
  ): Promise<ReadonlyMap<string, readonly SessionRecord[]>>;
  listProjectRootPage(options: SessionProjectRootPageOptions): Promise<SessionPage>;
  listProjectRootPreviews(
    projectIds: readonly number[],
    options?: SessionProjectPreviewOptions,
  ): Promise<ReadonlyMap<number, SessionPage>>;
  close?(): Promise<void>;
}

export interface SessionRepositoryOptions {
  readonly agentInternalWorkspaceDir?: (agentName: string) => string;
  readonly db: AppDb;
  readonly nowMs?: () => number;
  /** Optional path to the on-disk SQLite file so slow content searches run in a read-only Worker. */
  readonly readonlyDatabasePath?: string;
  /** Optional native SQLite module override directory or entry path. */
  readonly sqlite3ModulePath?: string;
}

export class SessionUniqueViolation extends Error {
  constructor(readonly sessionId: string) {
    super(`Session ${sessionId} already exists`);
    this.name = 'SessionUniqueViolation';
  }
}

export class SessionRootSwapError extends Error {
  constructor(readonly reason: 'next-root-not-found' | 'agent-mismatch' | 'unsupported-runtime') {
    super(`Session root swap failed: ${reason}`);
    this.name = 'SessionRootSwapError';
  }
}

export class SessionTitleConflictError extends Error {
  constructor() {
    super('Session title changed');
    this.name = 'SessionTitleConflictError';
  }
}

/** All model-owned fields observed by a conditional model repair. */
export type SessionModelSnapshot = Pick<
  SessionRecord,
  | 'effectiveModel'
  | 'effectiveModelVariant'
  | 'effectiveModelThinking'
  | 'effectiveModelContextWindow'
  | 'effectiveModelMaxOutputTokens'
> & { readonly bunnyModelPlan?: SessionRecord['bunnyModelPlan'] | null };
