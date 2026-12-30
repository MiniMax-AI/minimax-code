export interface DesktopGoalState {
  requestLimit?: number;
  activeSecondsLimit?: number;
  effectiveLimits?: {
    tokenLimit?: number;
    requestLimit?: number;
    activeSecondsLimit?: number;
  };
  tokenUsage?: {
    inputTokens?: number;
    cacheWriteTokens?: number;
    cacheReadTokens?: number;
    outputTokens?: number;
  };
  usageRecoveryScheduled?: boolean;
  accountingVersion?: number;
  requestsUsed?: number;
  workRequests?: number;
  graceRequests?: number;
  legacyTurns?: number;
  reservedRequests?: number;
  unknownRequests?: number;
  usageIncomplete?: boolean;
}
export type BunnyGreetingState = Record<string, any>;
export type SessionAssignmentStateView = Record<string, any>;
export type ArtifactSpaceView = Record<string, any>;
import type { AskQuestionnaireRequest, AskQuestionnaireState } from './questionnaire.js';
import type { SessionLLMRetryEventPayload } from './llm-retry-event.js';
import type { CanvasPluginCommand } from './canvas-plugin.js';
import type { BunnyNavigateTarget } from './plugin-extension/sites.js';

export type { BunnyNavigateTarget as BunnyExtensionNavigateTarget } from './plugin-extension/sites.js';

// Contract admission rules: ./global-events/README.md

export const GLOBAL_EVENT_TYPES = [
  'miniapp.launchpad.updated',
  'quota.auto_resume.updated',
  'background_task.updated',
  'bunny.greeting.updated',
  'bunny.permission_mode.changed',
  'bunny.alert.updated',
  'bunny.read_state.updated',
  'cron.created',
  'cron.updated',
  'cron.deleted',
  'bunny.extension.navigate',
  'assignment.updated',
  'workline.updated',
  'agent.created',
  'agent.updated',
  'project.icon_updated',
  'project.metadata_updated',
  'sidebar.changed',
  'ui.request',
  'ui.request.cancelled',
  'session.created',
  'session.visibility_updated',
  'session.deleted',
  'session.pinned_updated',
  'session.title_updated',
  'session.model_updated',
  'session.workspace_updated',
  'session.interaction_mode.changed',
  'session.start',
  'session.finish',
  'session.error',
  'session.abort',
  'subagent.execution',
  'session.queue.updated',
  'session.compaction.started',
  'session.compaction.completed',
  'session.compaction.failed',
  'session.llm_retry',
  'session.background_task_wait',
  'permission.ask',
  'permission.resolved',
  'config.permission_mode.changed',
  'config.browser_use_tooling.changed',
  'questionnaire.ask',
  'questionnaire.state',
  'questionnaire.dismiss',
  'questionnaire.superseded',
  'message.rewind',
  'turn.prompt_suggestion.generated',
  'turn.prompt_suggestion.status',
  'notification.read',
  'notification.refresh',
  'content.retry.exceeded',
  'content.review.slow',
  'rotation.completed',
  'thread_goal.updated',
  'thread_goal.cleared',
  'thread_goal.objective_updated_steering',
  'workspace.git.changed',
  'workspace.worktree.progress',
  'model_access.dev_requests_updated',
  'mcp.auth_updated',
  'mcp.auth_required',
  'mcp.project_updated',
  'merge_request.updated',
  'channel.binding_updated',
] as const satisfies readonly (keyof GlobalEventPayloadMap)[];

export type GlobalEventType = keyof GlobalEventPayloadMap;

/** Live state of a Turn waiting for its owned background commands. */
export interface SessionBackgroundTaskWait {
  turnId: string;
  turnSequence: number;
  revision: number;
  waiting: boolean;
}

export interface CompactionTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  incomplete: boolean;
}

/** Shared by the three `session.compaction.*` events. */
export interface CompactionEventDisplay {
  /**
   * `false` only when the attempt writes no display record at all (a Bunny emergency
   * rebuild, and the default compaction it hands a rejected request to): the conversation
   * a client shows does not change, so there is nothing to reload. Absent otherwise.
   */
  display?: false;
}

/** Correlated event name + payload emitted by backend product-event producers. */
export type GlobalEventInput<Type extends GlobalEventType = GlobalEventType> = {
  [EventType in Type]: {
    type: EventType;
    payload: GlobalEventPayloadMap[EventType];
  };
}[Type];

type SessionStartSource = 'queued-drain' | 'background-task-delivery' | 'subagent-headless-turn';

type SessionTerminalSource = 'background-task-delivery' | 'subagent-headless-turn';

type SessionTerminalPayload<Status extends 'finished' | 'error' | 'aborted' | 'interrupted'> = {
  sessionId: string;
  agentName: string;
  turnId: string;
  turnSequence?: number;
  status: Status;
  /** Set only for a Goal Turn: the Goal it works for. */
  goalId?: string;
  waitingForUser?: boolean;
  /** Set only on `session.finish` when the Turn ended on a next-step card that asks a question. */
  hasNextStepCard?: true;
  /**
   * Set only on the `session.finish` of a silent Bunny Turn: woken by system
   * events alone, it consumed no user input and showed no text. Clients do
   * not notify it or count it as unread.
   */
  silent?: true;
  /** Local Bunny result/reminder notification; ordinary replies omit it. */
  bunnyNotification?: { messageId: string };
  /** Set only on a Bunny child task or derived child Session's `session.finish`. */
  bunnyMainSessionId?: string;
  /**
   * Set only on the `session.finish` of a local Turn that a background Task's
   * report woke, that took in no user input and does not wait for the user,
   * while the Session still has background Tasks (subagent, Bash, workflow)
   * that have not finished or whose result has not reached it. Desktop clients
   * may leave such a progress Turn un-notified.
   */
  backgroundProgress?: true;
  taskId?: string;
  source?: SessionTerminalSource;
  date?: string;
  error?: string;
  errorCode?: number;
  errorSource?: string;
  errorDetail?: string;
  errorProviderId?: string;
};

export type GlobalThreadGoalStatusReason =
  | 'complete(worker_proposal)'
  | 'complete(verifier_met)'
  | 'complete(user_requested)'
  | 'paused(user_requested)'
  | 'paused(retracted)'
  | 'paused(message_undelivered)'
  | 'paused(infra_retryable)'
  | 'paused(accounting_unavailable)'
  | 'paused(questionnaire_failed)'
  | 'paused(verifier_unavailable)'
  | 'paused(route_unavailable)'
  | 'paused(verifier_timeout)'
  | 'paused(verifier_protocol)'
  | 'paused(verifier_runtime)'
  | 'paused(verifier_budget)'
  | 'paused(verifier_capability)'
  | 'paused(verifier_aborted)'
  | 'paused(no_progress)'
  | 'paused(no_progress_after_completion_claim)'
  | 'blocked(worker_reported)'
  | 'blocked(safety_policy)'
  | 'blocked(verifier_impossible)'
  | 'budget_limited(token)'
  | 'budget_limited(main_turn)'
  | 'budget_limited(active_time)'
  | 'usage_limited(provider_quota)'
  | 'usage_limited(rate_limit)';

/** Why an `active` Goal has not started its next Turn. Mirrors `ThreadGoalWaitReason`. */
export type GlobalThreadGoalWaitReason =
  | 'questionnaire'
  | 'permission'
  | 'plan'
  | 'required_background'
  | 'automation_owner_conflict'
  | 'dependency_unavailable'
  | 'verification'
  | 'unknown';

/** One background task a waiting Goal depends on (`GoalWaitedTask` field names). */
export interface GlobalThreadGoalWaitedTask {
  taskId: string;
  name: string;
  startedAt: number;
}

export type GlobalThreadGoal = {
  goalId: string;
  sessionId: string;
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'complete' | 'budget_limited' | 'usage_limited';
  createdAt: number;
  updatedAt: number;
  /** 完成提示的持久化隐藏时间；缺省表示尚未隐藏。 */
  dismissedAt?: number;
  tokensUsed: number;
  turnsUsed: number;
  timeUsedSeconds: number;
  tokenBudget: number | null;
  statusReason: GlobalThreadGoalStatusReason | null;
  lastVerification?: {
    backend: 'evaluator' | 'subagent';
    verdict: 'met' | 'not_met' | 'impossible' | 'inconclusive';
    reason: string;
    missing: string[];
    notMetStreak: number;
    at: number;
  };
  hasKickoffAttachments: boolean;
  /**
   * Why an `active` Goal is not running yet; `null`/absent when unblocked.
   * Orthogonal to `status` — see the `GoalExecutionState` wire contract.
   */
  executionWait?: {
    reason: GlobalThreadGoalWaitReason;
    sinceMs: number;
    /**
     * The background tasks a `required_background` wait is on (Unix ms
     * `startedAt`); absent when the runtime has not read them.
     */
    waitedTasks?: GlobalThreadGoalWaitedTask[];
    /** This Goal's ended background tasks of the same family, across its Turns. */
    finishedTaskCount?: number;
    /** A `dependency_unavailable` wait caused by an unreadable task list. */
    backgroundTasksUnreadable?: boolean;
  } | null;
} & GlobalThreadGoalRequestAccounting &
  GlobalThreadGoalUsageRecovery &
  GlobalThreadGoalTokenUsage &
  GlobalThreadGoalLimits;

/**
 * Per-Goal limits and the limits in force, with the field names and types of
 * the generated DesktopService `GoalState`. `requestLimit` /
 * `activeSecondsLimit` are present only when this Goal stores its own value.
 * `effectiveLimits` is present on a local Goal whose runtime resolves limits
 * (the Goal's own value, else the global default); a missing member means that
 * dimension is unlimited. A client without `effectiveLimits` falls back to
 * `tokenBudget`.
 */
export type GlobalThreadGoalLimits = Pick<
  DesktopGoalState,
  'requestLimit' | 'activeSecondsLimit' | 'effectiveLimits'
>;

/**
 * Four-part token breakdown of a local Goal metered under the full-usage
 * accounting: `tokensUsed` equals the sum of the four parts. Absent on a Goal
 * metered before that accounting (legacy) and on a Cloud Goal; never derived
 * from `tokensUsed`. Field name and part names of the generated DesktopService
 * `GoalState.tokenUsage`, with every part present except `cacheWriteTokens`,
 * which is absent when a request's route never reported its cache writes.
 */
type DesktopGoalTokenUsage = NonNullable<DesktopGoalState['tokenUsage']>;
export type GlobalThreadGoalTokenUsage = {
  tokenUsage?: Required<Omit<DesktopGoalTokenUsage, 'cacheWriteTokens'>> &
    Pick<DesktopGoalTokenUsage, 'cacheWriteTokens'>;
};

/**
 * `usageRecoveryScheduled` is `true` while a `usage_limited(provider_quota)`
 * Goal resumes by itself at a trusted quota reset time; absent otherwise. The
 * reset time itself is not exposed. Field name and type of the generated
 * DesktopService `GoalState`.
 */
export type GlobalThreadGoalUsageRecovery = Pick<DesktopGoalState, 'usageRecoveryScheduled'>;

/**
 * Request accounting of a local Goal (accounting version 2), with the field
 * names and types of the generated DesktopService `GoalState`. Absent on a Goal
 * not counted in requests; never derived from `turnsUsed`.
 */
export type GlobalThreadGoalRequestAccounting = Pick<
  DesktopGoalState,
  | 'accountingVersion'
  | 'requestsUsed'
  | 'workRequests'
  | 'graceRequests'
  | 'legacyTurns'
  | 'reservedRequests'
  | 'unknownRequests'
  | 'usageIncomplete'
>;

/**
 * Ordered steps of one new-worktree creation. `fetch` is present only when the
 * Runtime actually refreshes the base branch from its upstream.
 */
export type WorktreeCreationStepKind = 'workspace' | 'fetch' | 'checkout';

export type WorktreeCreationStepStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface WorktreeCreationProgressStep {
  kind: WorktreeCreationStepKind;
  status: WorktreeCreationStepStatus;
  /** Percentage reported by Git (0-100) while the step runs; absent otherwise. */
  percent?: number;
}

/** Full snapshot of a worktree creation; every event replaces the previous one. */
export interface WorktreeCreationProgress {
  /** Repository the worktree is created from, as requested by the caller. */
  workspace: string;
  /** Branch created for the new worktree; identifies one creation attempt. */
  branch: string;
  steps: WorktreeCreationProgressStep[];
  /** Bounded tail of the Git output, with carriage-return progress collapsed. */
  output: string;
}

/** Closed catalog of product events exchanged between the runtime and its frontends. */
/** Why a settled Turn produced no next-message suggestion. */
export type PromptSuggestionUnavailableReason =
  | 'kill_switch'
  | 'not_sampled'
  | 'concurrency_limit'
  | 'skipped_pending_input'
  | 'abstained'
  | 'rejected_validation'
  | 'rejected_safety'
  | 'cancelled'
  | 'error';

/** Usage of the suggestion request alone, never of the main Turn. */
export type PromptSuggestionUsage = {
  /** The whole prompt, including any provider-cached prefix. */
  inputTokens?: number;
  outputTokens?: number;
};

/**
 * Facts about one suggestion attempt that a terminal event carries for
 * analytics. Never the suggestion text, the prompt or any conversation.
 */
export type PromptSuggestionAttempt = {
  /** Binds this attempt to the exact prompt that drove it. */
  promptVersion?: string;
  /** Model id of the suggestion request; the main Turn's model. */
  model?: string;
  /** msg_id of the reply this suggestion follows. */
  msgId?: string;
  /** Present once a model request was issued. */
  elapsedMs?: number;
  usage?: PromptSuggestionUsage;
};

export type GlobalMcpAuthState =
  | 'unknown'
  | 'not_required'
  | 'static'
  | 'needs_auth'
  | 'authorizing'
  | 'authorized'
  | 'needs_reauth'
  | 'failed';

/** How the most recent authorization attempt of a target ended. */
export type GlobalMcpAuthAttemptOutcome = 'authorized' | 'failed' | 'cancelled' | 'expired';

/** Wire shape of `LocalMcpAuthTarget`; never carries credentials or URLs. */
export interface GlobalMcpAuthTarget {
  kind: 'user' | 'project' | 'plugin';
  serverName: string;
  pluginName?: string;
  pluginMarketplace?: string;
  pluginSource?: string;
  sessionId?: string;
  workspaceRoot?: string;
}

/**
 * One operation an Agent tool asks the desktop UI to perform, because the
 * capability lives in the renderer or the Electron main process and the
 * Runtime cannot reach it. The UI replies over HTTP with the same
 * `requestId`; the Runtime keeps only the first reply.
 */
export type GlobalUiRequestOperation =
  | 'session.open'
  | 'session.mark_read'
  | 'sidebar.preferences.update'
  | 'usage.get'
  | 'app.update_check'
  | 'panel.open_file'
  | 'panel.open_review'
  | 'notification.show'
  | 'canvas.edit';

/** Per-operation input; the discriminant keeps the whole payload closed. */
export type GlobalUiRequestTarget =
  | {
      operation: 'canvas.edit';
      target: CanvasPluginCommand & { readonly documentOnly?: true };
    }
  | { operation: 'session.open'; target: { sessionId: string } }
  | { operation: 'session.mark_read'; target: { sessionId: string; read: boolean } }
  | {
      operation: 'sidebar.preferences.update';
      target: { agentName: string; viewMode: 'recents' | 'projects' };
    }
  | { operation: 'usage.get'; target: Record<string, never> }
  | { operation: 'app.update_check'; target: Record<string, never> }
  | {
      operation: 'panel.open_file';
      target: { path: string; line?: number; lineEnd?: number };
    }
  | {
      operation: 'panel.open_review';
      target: { path?: string; line?: number };
    }
  | {
      operation: 'notification.show';
      /** Plain text: a system notification renders no Markdown. */
      target: { title: string; body: string };
    };

/** Which part of the sidebar a `sidebar.changed` event asks a client to refetch. */
export type GlobalSidebarScope = 'projects' | 'pins' | 'sessions' | 'sections';

export interface QuotaAutoResumePlannedItem {
  sessionId: string;
  turnId: string;
  resumeAtMs: number;
  miniAppPluginId?: string;
}

export interface QuotaAutoResumePendingConfirmation {
  batchId: string;
  totalCount: number;
  miniAppCount: number;
  sessionIds: string[];
}

export interface QuotaAutoResumeStartedNotice {
  batchId: string;
  totalCount: number;
  sessionId: string;
}

export interface QuotaAutoResumeActiveBatch {
  batchId: string;
  totalCount: number;
  activeSessionId: string | null;
  activeCount?: number;
  preparingSessionId?: string | null;
  queuedCount: number;
  queuedSessionIds?: string[];
}

export interface QuotaAutoResumeUpdatedEventPayload {
  instanceId?: string;
  instanceStartedAtMs?: number;
  revision?: number;
  plannedSessions: QuotaAutoResumePlannedItem[];
  pendingConfirmation: QuotaAutoResumePendingConfirmation | null;
  activeBatch?: QuotaAutoResumeActiveBatch | null;
  /** Emitted once when a serial auto-resume batch begins so Desktop shows a notice. */
  startedNotice?: QuotaAutoResumeStartedNotice;
}

export type GlobalEventPayloadMap = {
  'miniapp.launchpad.updated': { accountId: string };
  'quota.auto_resume.updated': QuotaAutoResumeUpdatedEventPayload;
  'bunny.greeting.updated': { sessionId: string; greeting: BunnyGreetingState };
  'bunny.permission_mode.changed': {
    permissionMode: 'follow' | 'default' | 'auto' | 'bypassPermissions';
  };
  'bunny.read_state.updated': { sessionId: string; revision: number };
  'cron.created': { cronId: string; agentName: string };
  'cron.updated': { cronId: string; agentName: string };
  'cron.deleted': { cronId: string; agentName: string };
  'bunny.alert.updated': {
    alertId: string;
    sessionId: string;
    worklineId?: string;
    status: string;
    updatedAtMs: number;
  };
  'bunny.extension.navigate': {
    sessionId: string;
    originSessionId?: string;
    originSlot?: string;
    originKey?: string;
    originAcceptedAtMs?: number;
    originVisibleToken?: string;
    executorRuntimeId?: string;
    title?: string;
    pluginId: string;
    target: BunnyNavigateTarget;
  };
  /** Current runtime state of one assigned session, same shape as ListAgentAssignments rows. */
  'assignment.updated': { assignment: SessionAssignmentStateView };
  /** A workline/space was durably created, changed, or soft-deleted. */
  'workline.updated': { workline: ArtifactSpaceView; deleted?: true };
  'background_task.updated': { sessionId: string; taskId: string };
  /**
   * An agent's request to run or keep a model access extension changed (asked, approved,
   * dismissed). `sessionId` is the conversation whose consent card should refresh.
   */
  'model_access.dev_requests_updated': { sessionId?: string };
  'project.icon_updated': {
    projectId: number;
    workspaceDir?: string;
    extraDataJson: string;
    updatedAt: number;
  };
  /** Committed project name change; `displayName: null` restores the directory default. */
  'project.metadata_updated': {
    projectId: number;
    workspaceDir?: string;
    projectKey?: string;
    displayName: string | null;
    extraDataJson: string;
    /** Folders of a workspace project after a create or folder edit, primary first. */
    workspaceRoots?: string[];
    updatedAt: number;
  };
  /**
   * The sidebar's own data changed outside the sidebar UI, so the affected
   * area refetches what it owns. `scope` says which area; the payload carries
   * no data because the query stays the source of truth. Consumers refresh in
   * place: the current conversation, the open page and the scroll position do
   * not change.
   */
  'sidebar.changed': { scope: GlobalSidebarScope };
  /**
   * One Agent tool asking the desktop UI to perform an operation only the UI
   * can do. `sessionId` is the conversation whose Turn asked, which is what
   * the panel operations check before touching the shared side panel. The
   * reply arrives over `POST /mavis/api/ui-requests/:requestId/reply`; only
   * the `main` window handles a request and only the first reply counts.
   */
  'ui.request': {
    requestId: string;
    sessionId: string;
    expiresAtMs?: number;
  } & GlobalUiRequestTarget;
  'ui.request.cancelled': { requestId: string; sessionId: string };
  'agent.created': { agentName: string };
  'agent.updated': {
    agentName: string;
    agentId?: string;
    change?: 'updated';
  };
  'session.created': {
    sessionId: string;
    agentName: string;
    sessionType: 'root' | 'branch';
    sessionKind?: string;
    visibility?: 'visible' | 'hidden';
    title?: string | null;
    parentSessionId?: string | null;
    mainSessionId?: string;
  };
  'session.visibility_updated': {
    sessionId: string;
    agentName?: string;
    visibility: 'visible' | 'hidden';
    previousMainSessionId?: string;
  };
  'session.deleted': { sessionId: string; agentName?: string; previousMainSessionId?: string };
  'session.pinned_updated': { sessionId: string; agentName?: string; pinned: boolean };
  'session.title_updated': { sessionId: string; agentName?: string; title: string };
  'session.model_updated': {
    /** Omitted for a committed global-default selection. */
    sessionId?: string;
    agentName?: string;
    providerId: string;
    modelId: string;
    variant?: string | null;
    thinking?: { effort?: string } | null;
    contextLimit?: number | null;
    /**
     * Present only when the Runtime replaced a model the official catalog no
     * longer lists, or (`reason: 'unavailable'`) one whose agent model access
     * provider this build or the server withdrew; never for a user selection.
     * The UI shows a read-only notice.
     */
    replacedFrom?: { providerId: string; modelId: string; reason?: 'unavailable' };
  };
  /** A local task moved to another Project folder; later Turns run in `workspaceDir`. */
  'session.workspace_updated': {
    sessionId: string;
    agentName: string;
    workspaceDir: string;
    isDefaultWorkspace: boolean;
  };
  'session.interaction_mode.changed': {
    sessionId: string;
    interactionMode: 'default' | 'plan' | 'goal';
  };
  'session.start': {
    sessionId: string;
    agentName: string;
    turnId?: string;
    turnSequence?: number;
    taskId?: string;
    source?: SessionStartSource;
    queueItemIds?: string[];
    /** Set only for a Goal Turn: the Goal it works for. */
    goalId?: string;
  };
  'session.finish': SessionTerminalPayload<'finished'>;
  'session.error': SessionTerminalPayload<'error'>;
  'session.abort': SessionTerminalPayload<'aborted' | 'interrupted'>;
  /** Committed display-only parent timeline fact; never wakes a model Turn. */
  'subagent.execution': {
    eventType: 'subagent.execution';
    sessionId: string;
    msgId: string;
    timestamp: number;
    parent_session_id: string;
    child_session_id: string;
    turn_id: string;
    agent_name: string;
    agent_display_name?: string;
    status: 'started' | 'completed' | 'failed' | 'aborted' | 'interrupted';
  };
  'session.queue.updated': {
    sessionId: string;
    itemId?: string;
    status?:
      | 'queued'
      | 'running'
      | 'completed'
      | 'failed'
      | 'expired'
      | 'cancelled'
      | 'injected'
      | 'accepted'
      | 'composer-transferred'
      | 'admission-rejected';
    failedReason?: string;
    queuedCount?: number;
    source?: string;
    clientRequestId?: string;
    reason?:
      | 'enqueued'
      | 'cancelled'
      | 'expired'
      | 'accepted'
      | 'injected'
      | 'composer-transferred'
      | 'admission-rejected';
    admissionReason?:
      | `policy:${string}`
      | 'invalid-session'
      | 'unsupported-runtime'
      | 'ingress-conflict'
      | 'duplicate-ingress';
    /** Optional structured rejection details; not a Session lifecycle error. */
    errorSource?: string;
    error?: string;
  };
  'session.compaction.started': {
    sessionId: string;
    compactionId: string;
  } & CompactionEventDisplay;
  'session.compaction.completed': {
    sessionId: string;
    compactionId: string;
    messagesBefore: number;
    messagesAfter: number;
    tokensBefore: number;
    tokensAfter: number;
    tokenUsage?: CompactionTokenUsage;
  } & CompactionEventDisplay;
  'session.compaction.failed': {
    sessionId: string;
    compactionId: string;
    tokenUsage?: CompactionTokenUsage;
  } & CompactionEventDisplay;
  'session.llm_retry': SessionLLMRetryEventPayload;
  'session.background_task_wait': SessionBackgroundTaskWait & { sessionId: string };
  'permission.ask': {
    requestId: string;
    sessionId: string;
    /** Turn that produced this ask. Missing only on historical/external events. */
    turnId?: string;
    agentName: string;
    toolName: string;
    ruleContents: string[];
    toolInput?: string;
    toolDescription?: string;
    /** Parent run_code id for a PTC child request. */
    parentToolCallId?: string;
    /** Model-provided outer run_code description, displayed by current Desktop UI. */
    parentToolDescription?: string;
    /** Denial stops only the enclosing PTC program, never the entire Turn. */
    stopPtcOnDeny?: boolean;
    reason: string;
    allowAlwaysSupported: boolean;
    createdAt: number;
    taskSessionId?: string;
    bunnyMainSessionId?: string;
  };
  'permission.resolved': {
    requestId: string;
    sessionId: string;
    decision: 'allowAlways' | 'allowOnce' | 'deny';
  };
  'config.permission_mode.changed': {
    permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | 'off';
  };
  'config.browser_use_tooling.changed': { browserUseTooling: boolean };
  'questionnaire.ask': {
    requestId: string;
    sessionId: string;
    agentName?: string;
    request: AskQuestionnaireRequest;
    /** A startup re-emission must not restart an initial async presentation. */
    deliveryReason?: 'created' | 'recovery';
    taskSessionId?: string;
    bunnyMainSessionId?: string;
  };
  /**
   * v2 questionnaires only (`responseMode` set): published whenever `status`,
   * `injectedAt` or `dismissedAt` changes. A v2 skip only sets `dismissedAt`
   * (the question stays pending and answerable) and publishes this event alone;
   * `questionnaire.dismiss` still means the question finished. Legacy
   * questionnaires keep using `questionnaire.dismiss` /
   * `questionnaire.superseded` alone.
   */
  'questionnaire.state': {
    requestId: string;
    sessionId: string;
    agentName?: string;
    state: AskQuestionnaireState;
  };
  'questionnaire.dismiss': {
    requestId: string;
    sessionId: string;
    agentName?: string;
    status: 'answered' | 'dismissed';
    reason?: 'rewind';
  };
  'questionnaire.superseded': {
    requestId: string;
    sessionId: string;
    agentName?: string;
    keepRequestId: string;
    supersededAt: number;
  };
  'message.rewind': { sessionId: string; contextReset?: boolean };
  'turn.prompt_suggestion.status': PromptSuggestionAttempt & {
    sessionId: string;
    turnId: string;
    status: 'generating' | 'unavailable' | 'cancelled';
    /** Set on a terminal status: why this Turn ended without a suggestion. */
    reason?: PromptSuggestionUnavailableReason;
    /** Set on a terminal status: whether a model request was issued. */
    requested?: boolean;
  };
  'turn.prompt_suggestion.generated': PromptSuggestionAttempt & {
    sessionId: string;
    turnId: string;
    suggestion: string;
  };
  'notification.read': {
    notification_id: string;
    read_at_ms: number;
  };
  'notification.refresh': {
    scope: 'user' | 'biz';
    reason: 'direct_created' | 'broadcast_created' | 'revoked' | 'mark_all_read';
  };
  'content.retry.exceeded': {
    sessionId: string;
    /** Exact committed turn identity when provided by the runtime. */
    turnId?: string;
    /**
     * `reply`：输出被拦，只删了被拦的那一条回复，用户消息和本轮之前的步骤都保留；
     * 不带 `lastUserMsgId` / `lastUserContent`，客户端只提示、不动输入框。
     */
    variant: 'content' | 'network' | 'auth' | 'reply';
    lastUserMsgId?: string;
    /**
     * `lastUserMsgId` 的展示文字，在 runtime 删掉这一轮之前读出。客户端的消息 store 里没有
     * 这条消息时，用它回填输入框。只给本机输入带，目标第一轮则和 `clearedGoal` 一起带。
     */
    lastUserContent?: string;
    /**
     * 仅随 `variant: 'network'` 出现，且只会是 true：导致本轮停止的那次送审等了
     * 15 秒以上，客户端可以据此提示用户检查电脑负荷。
     */
    slowNetworkRead?: boolean;
    /** 为被撤回的回答重新创建的待回答问卷；它先于这个事件发出。 */
    reopenedQuestionnaireRequestId?: string;
    /** 因第一轮被撤回而删掉的目标；客户端据此重建 `/goal`。 */
    clearedGoal?: { goalId: string; tokenBudget?: number };
  };
  /**
   * 本轮有一次送审（输入或输出审核）等了 15 秒以上，不管最后成功还是失败；一轮最多一次。
   * 多半是本机后台进程太忙、没及时读到回包，客户端据此在输入框上方提示用户检查电脑负荷。
   */
  'content.review.slow': { sessionId: string; turnId: string; cleared?: boolean };
  'rotation.completed': {
    agentName: string;
    oldSessionId: string;
    newSessionId: string;
    reason: string;
  };
  'thread_goal.updated': { goal: GlobalThreadGoal };
  'thread_goal.cleared': { sessionId: string; goalId: string };
  'thread_goal.objective_updated_steering': { sessionId: string; goalId: string };
  'workspace.git.changed': {
    /** Canonical realpath owned by the Runtime snapshot manager. */
    workspace: string;
    /** Caller-visible spellings that share the canonical snapshot. */
    aliases?: string[];
    snapshotId: string;
    kind: 'workspace' | 'repository';
    reason: 'watcher' | 'watcher-error' | 'mutation' | 'manual';
  };
  /**
   * Progress of a new worktree created for a Session launch. Published only
   * while the create request is in flight; the request result stays the
   * authoritative outcome.
   */
  'workspace.worktree.progress': WorktreeCreationProgress;
  /** Committed MCP authorization state change for one source-scoped server. */
  'mcp.auth_updated': {
    target: GlobalMcpAuthTarget;
    authState: GlobalMcpAuthState;
    reason?: string;
    /**
     * Set when the change ended an attempt, so a host waiting on `attemptId`
     * can tell a failed re-authorization from the still-valid previous token.
     */
    attemptId?: string;
    attemptOutcome?: GlobalMcpAuthAttemptOutcome;
    /** Stable error code; set for `failed`. */
    errorCode?: string;
  };
  /**
   * A background connection needs user authorization. Turn discovery sets the
   * Session and Turn; user-scoped initial `auth_required` publishes once per
   * target, while project-scoped or degraded states publish once per Session and target.
   */
  'mcp.auth_required': {
    target: GlobalMcpAuthTarget;
    reason: 'auth_required' | 'insufficient_scope' | 'reauth_required';
    sessionId?: string;
    turnId?: string;
  };
  /** Committed local approval change for a workspace's `.mcp.json` server. */
  'mcp.project_updated': {
    workspaceRoot: string;
    realRoot?: string;
    serverName: string;
    action: 'approved' | 'revoked';
    sessionId?: string;
  };
  /**
   * The merge requests of a Session changed: the user linked or removed one,
   * the runtime recorded one that an agent created or that the branch had at the
   * end of a Turn, a background read brought newer platform data, or the user
   * changed a merge request from MCode (merge, edit, comment, retry). The panel
   * re-reads the Session's list.
   */
  'merge_request.updated': {
    sessionId: string;
    reason: 'linked' | 'unlinked' | 'recorded' | 'refreshed' | 'changed';
  };
  /**
   * An IM channel's active session binding pointer changed (for example, an
   * inbound route persisted a new session or desktop "New Chat" moved the
   * binding cursor). The UI refreshes its channel session binding inventory.
   */
  'channel.binding_updated': {
    channel?: string;
    sessionId?: string;
    previousSessionId?: string;
  };
};

type AssertNever<Value extends never> = Value;
type GlobalEventCatalogMissingTypeMustBeNever = AssertNever<
  Exclude<GlobalEventType, (typeof GLOBAL_EVENT_TYPES)[number]>
>;

type GlobalEventFor<Type extends GlobalEventType> = {
  type: Type;
  timestamp: number;
  source: 'local-runtime';
  payload: GlobalEventPayloadMap[Type];
};

export type GlobalEvent = {
  [Type in GlobalEventType]: GlobalEventFor<Type>;
}[GlobalEventType] &
  ([GlobalEventCatalogMissingTypeMustBeNever] extends [never] ? unknown : never);

export type DecodedGlobalEventFrame =
  | { kind: 'heartbeat'; timestamp: number }
  | { kind: 'event'; event: GlobalEvent };

/** Publishes one product event to the runtime's own event bus. */
export type GlobalEventPublisher = (event: GlobalEventInput) => void;

/** A committed business result remains primary when event publication or reporting fails. */
export function publishBestEffort(
  publisher: GlobalEventPublisher,
  event: GlobalEventInput,
  onFailure?: (event: GlobalEventInput, error: unknown) => void,
): void {
  try {
    publisher(event);
  } catch (error) {
    try {
      onFailure?.(event, error);
    } catch {
      // A committed business result remains primary.
    }
  }
}

const GLOBAL_EVENT_TYPE_SET: ReadonlySet<string> = new Set(GLOBAL_EVENT_TYPES);

export function isGlobalEventType(value: unknown): value is GlobalEventType {
  return typeof value === 'string' && GLOBAL_EVENT_TYPE_SET.has(value);
}

/** Decode the generated Thrift/SSE frame without duplicating every payload schema at runtime. */
export function decodeGlobalEventFrame(frame: unknown): DecodedGlobalEventFrame | undefined {
  if (!isRecord(frame) || !isTimestamp(frame.timestamp)) return undefined;

  if (frame.kind === 'heartbeat') {
    return { kind: 'heartbeat', timestamp: frame.timestamp };
  }
  if (
    frame.kind !== 'event' ||
    frame.source !== 'local-runtime' ||
    !isGlobalEventType(frame.type) ||
    typeof frame.payloadJson !== 'string'
  ) {
    return undefined;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(frame.payloadJson);
  } catch {
    return undefined;
  }
  if (!isRecord(payload)) return undefined;

  return {
    kind: 'event',
    event: {
      type: frame.type,
      timestamp: frame.timestamp,
      source: 'local-runtime',
      payload,
    } as GlobalEvent,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
