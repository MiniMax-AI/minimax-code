import type { PluginAppearanceList } from '@mavis/shared/plugin-appearance';
import type { PptPreviewQueries } from '@mavis/shared/ppt-preview';
import type { GlobalEvent, GlobalThreadGoal } from '@mavis/shared/global-events';
import type { ThreadGoalAttachment, ThreadGoalPatchInput } from '@mavis/goal';
import type {
  AskQuestionnaireReplyAnswer,
  AskQuestionnaireRequest,
  AskQuestionnaireState,
  AskQuestionnaireStatus,
  AskUserToolInput,
} from '@mavis/shared/questionnaire';
import type { QuestionnaireRequestRecord } from '../../service/questionnaire/index.js';
import type { LocalSkillService } from '../../service/skill/index.js';
import type { LocalMcpPublicFacade, McpAuthFacade } from '../../service/mcp/index.js';
import type { AdvisorSelectionView, SelectAdvisorInput } from './model-provider-contracts.js';
import type {
  MiniAppAgentAgents,
  MiniAppAgentModels,
  MiniAppAgentModelSelection,
  MiniAppAgentObservedEvent,
  MiniAppAgentPermissionDecision,
  MiniAppAgentRunEvent,
  MiniAppAgentRunResult,
  MiniAppAgentWhenBusy,
  MiniAppAgentObserveTarget,
  MiniAppAgentSessionDetail,
  MiniAppAgentSessions,
  MiniAppSessionRunEvent,
  MiniAppSessionRunResult,
  MiniAppAttentionSnapshot,
  MiniAppSurfaceSleeper,
  MiniAppSurfaceWindow,
  MiniAppToolApprovals,
} from '../../service/miniapp/index.js';
import type {
  AddPluginMarketplaceReq,
  AddPluginMarketplaceResp,
  ListInstalledPluginsReq,
  ListInstalledPluginsResp,
  ListMarketplacePluginsReq,
  ListMarketplacePluginsResp,
  ListPluginMarketplacesReq,
  ListPluginMarketplacesResp,
  ListRuntimeSkillsReq,
  ListRuntimeSkillsResp,
  MutatePluginReq,
  MutatePluginResp,
  RefreshPluginMarketplacesReq,
  RefreshPluginMarketplacesResp,
  RemovePluginMarketplaceReq,
  RemovePluginMarketplaceResp,
  SetPluginMarketplaceAutoUpdateReq,
  SetPluginMarketplaceAutoUpdateResp,
} from '@mavis/protocol/local';
import type {
  MiniAppAutostartSetRequest,
  MiniAppAutostartState,
  MiniAppCapacity,
  MiniAppPermissionList,
  MiniAppPermissionSetRequest,
  MiniAppPermissionSubmitRequest,
  MiniAppSurfaceSummary,
} from '@mavis/shared/miniapp-surface';
import type { SessionReportManifest } from '../../service/session-system/index.js';
import type { HarnessPluginHookLifecycle } from '../../service/turn-system/index.js';
import type { BunnyFeedbackReport } from '../../service/bunny/index.js';
import type { ModelAccessApplication } from './model-access-application.js';
import type {
  ByokProviderPresetView,
  CodexOAuthStartResult,
  CodexOAuthLoginOptions,
  CodexOAuthStatus,
  UserModelInputView,
} from '../../service/model-system/index.js';

export type {
  McpAuthStartResult,
  McpAuthState,
  McpAuthStateView,
  McpAuthTarget,
  McpAuthTestResult,
} from '../../service/mcp/index.js';

/**
 * The Goal as the in-process TUI / CLI reads it: the shared projection, which
 * carries `usageRecoveryScheduled` (spec §7) like the Goal events and the
 * DesktopService `GoalState` do.
 */
export type ProcessLocalGoal = GlobalThreadGoal;

/**
 * What `/goal resume` actually led to. `started`: a Goal Turn bound to the Goal
 * was admitted. `waiting`: the Goal is active and parked on `goal.executionWait`
 * until it clears. `queued`: its Goal Turn runs after the work already running
 * in the Session. `not_resumed`: the Goal is not active (a concurrent change won
 * or the Goal Turn already ended); `goal.status` says where it is.
 */
export interface ProcessLocalGoalResume {
  readonly goal: ProcessLocalGoal;
  readonly outcome: 'started' | 'waiting' | 'queued' | 'not_resumed';
  readonly turnId?: string;
}

/** A page caller as the Electron bridge supplies it; `runId` is the process generation. */
interface MiniAppAgentPageCaller {
  readonly pluginId: string;
  readonly runId: string;
  readonly hostSessionId?: string;
}

/** The user operations shared with Desktop; no package-path imports or credential payloads. */
type ProcessLocalModelAccess = Pick<
  ModelAccessApplication,
  | 'snapshot'
  | 'setGlobal'
  | 'setTarget'
  | 'beginLogin'
  | 'loginStatus'
  | 'submitLogin'
  | 'cancelLogin'
  | 'discoverBorrow'
  | 'useBorrow'
  | 'enablePublic'
  | 'disablePublic'
  | 'scanApi'
  | 'listApiCandidates'
  | 'importApi'
  | 'getFailover'
  | 'setFailover'
  | 'queryUsage'
>;
export type ProcessLocalModelInput = Omit<UserModelInputView, 'modalities'> & {
  modalities?: { input?: readonly string[]; output?: readonly string[] };
};

export interface ProcessLocalMiniAppLaunch {
  readonly miniApp: MiniAppSurfaceSummary;
  /** Main-process-only launch coordinates. Never forward this object to a renderer. */
  readonly launch: {
    readonly origin: string;
    readonly surfacePath: string;
    readonly runId: string;
    /** Sent by Electron main as the loopback auth header; never exposed to page or renderer. */
    readonly loopbackToken: string;
    /** Manifest-declared window whitelist; absent uses the Host's popped-out defaults. */
    readonly window?: MiniAppSurfaceWindow;
  };
}

/**
 * Main-process-only credential of the run serving a Mini App right now. Reading it never
 * starts a Mini App; `running: false` covers every state without an accepting active run.
 */
type ProcessLocalMiniAppCredential =
  | {
      readonly credential: Pick<
        ProcessLocalMiniAppLaunch['launch'],
        'origin' | 'runId' | 'loopbackToken'
      >;
    }
  | { readonly running: false };

/**
 * A page call that may wait for the user to choose a permission: `signal` ends the wait with the
 * page, `onWaiting(true)` / `onWaiting(false)` bracket each wait.
 */
interface ProcessLocalMiniAppAgentWait {
  readonly signal?: AbortSignal;
  readonly onWaiting?: (waiting: boolean) => void;
}

/** The tab identity Main resolves for a page-path Mini App Agent call. */
interface ProcessLocalMiniAppAgentCaller {
  readonly pluginId: string;
  readonly runId: string;
  readonly hostSessionId?: string;
}

/** Host-owned presentation capability used by the Agent MiniApp control tool. */
export interface MiniAppPresenter {
  open(input: {
    readonly sessionId: string;
    readonly pluginId: string;
    readonly path?: string;
    /** The Agent turn that asked to open it; the Host may give that turn control of the page. */
    readonly turnId?: string;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  /** Closes every managed native surface for one plugin after its runtime has stopped. */
  close(input: { readonly pluginId: string }): Promise<void>;
  /** Host prompt for a Mini App tool call or `tool.request`; absent where no Host UI exists. */
  requestToolApproval?: MiniAppToolApprovals['request'];
  /** Puts one hidden page, or every page, of a Mini App to sleep; absent where no Host UI exists. */
  sleep?: MiniAppSurfaceSleeper['sleep'];
}

export type LocalRuntimeBackgroundTaskStatus =
  | 'queued'
  | 'running'
  | 'stopping'
  | 'succeeded'
  | 'failed'
  | 'canceled'
  | 'lost';

export interface LocalRuntimeBackgroundTaskView {
  readonly taskId: string;
  readonly kind: 'bash' | 'subagent' | 'workflow' | 'custom';
  readonly status: LocalRuntimeBackgroundTaskStatus;
  readonly ownerSessionId: string;
  readonly description?: string;
  /** Persisted execution metadata, including the full Bash command when available. */
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly deliveredAt?: number;
  readonly lastError?: { readonly message: string };
  /**
   * Terminal Tasks only: whether the root conversation still owes this Task's notification.
   * Absent when the Runtime cannot read it; readers then treat the notification as settled.
   */
  readonly notification?: LocalRuntimeBackgroundTaskNotification;
}

/**
 * `pending`: terminal, and no Turn has taken the notification yet. `settled`: it was steered into
 * a running Turn or admitted as a new one (`turnId`), the result was read, or the user stopped
 * the Task. Settlement does not wait for the receiving Turn to finish.
 */
interface LocalRuntimeBackgroundTaskNotification {
  readonly state: 'pending' | 'settled';
  readonly turnId?: string;
}

export interface LocalRuntimeBackgroundTaskQuery {
  readonly ownerSessionId: string;
  readonly statuses?: readonly LocalRuntimeBackgroundTaskStatus[];
  readonly kinds?: readonly LocalRuntimeBackgroundTaskView['kind'][];
  readonly undeliveredOnly?: boolean;
  /**
   * Leave out terminal Tasks whose terminal write deliberately scheduled no delivery
   * (`metadata.deliveryDeferred`). They stay unread for `undeliveredOnly`, but can no
   * longer wake their owner.
   */
  readonly excludeDeliveryDeferred?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
  /**
   * Read each terminal Task's root notification receipt and project `notification`. Off by
   * default: only machine-status consumers need it, and other callers skip the ledger read.
   */
  readonly includeNotification?: boolean;
}

/** Internal peripheral Application surface consumed by process-local delivery. */
export interface LocalRuntimeApplication {
  readonly modelAccess?: ProcessLocalModelAccess;
  readonly pptPreview?: PptPreviewQueries;
  /** Desktop Host only: plugin appearance read by the Electron main process. */
  readonly pluginAppearance?: {
    listPluginAppearance(): Promise<PluginAppearanceList>;
  };
  readonly events: {
    watch(signal?: AbortSignal): AsyncGenerator<GlobalEvent>;
  };
  readonly usage?: {
    watchCommits(signal?: AbortSignal): AsyncGenerator<string>;
  };
  readonly skills: Pick<LocalSkillService, 'listSkills' | 'getSkill' | 'setSkillEnabled'> & {
    listRuntimeSkills(req: ListRuntimeSkillsReq): Promise<ListRuntimeSkillsResp>;
  };
  readonly plugins: {
    refresh(): Promise<void>;
    listMarketplacePlugins(req: ListMarketplacePluginsReq): Promise<ListMarketplacePluginsResp>;
    listInstalledPlugins(req: ListInstalledPluginsReq): Promise<ListInstalledPluginsResp>;
    installPlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
    uninstallPlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
    enablePlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
    disablePlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
    updatePlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
    listPluginMarketplaces(req: ListPluginMarketplacesReq): Promise<ListPluginMarketplacesResp>;
    addPluginMarketplace(req: AddPluginMarketplaceReq): Promise<AddPluginMarketplaceResp>;
    refreshPluginMarketplaces(
      req: RefreshPluginMarketplacesReq,
    ): Promise<RefreshPluginMarketplacesResp>;
    setPluginMarketplaceAutoUpdate(
      req: SetPluginMarketplaceAutoUpdateReq,
    ): Promise<SetPluginMarketplaceAutoUpdateResp>;
    removePluginMarketplace(req: RemovePluginMarketplaceReq): Promise<RemovePluginMarketplaceResp>;
  };
  readonly miniApps?: {
    /** `capacity` is present when the memory manager runs (desktop Host). */
    list(): Promise<{
      readonly miniApps: readonly MiniAppSurfaceSummary[];
      readonly capacity?: MiniAppCapacity;
      /** Installed Mini Apps with the start-with-app switch on, in switch-on order. */
      readonly autostartPluginIds?: readonly string[];
    }>;
    open(input: {
      readonly initiator?: 'agent';
      readonly pluginId: string;
      readonly signal?: AbortSignal;
    }): Promise<ProcessLocalMiniAppLaunch>;
    /**
     * Starts a switched-on Mini App at App start only when it is stopped and a slot is free;
     * `skipped` when it already runs or is starting. Errors: `NOT_FOUND`, and `BUSY` with
     * `capacity_busy` when the Runtime is full.
     */
    openForAutostart(input: {
      readonly pluginId: string;
      readonly signal?: AbortSignal;
    }): Promise<ProcessLocalMiniAppLaunch | { readonly skipped: true }>;
    stop(input: { readonly pluginId: string; readonly signal?: AbortSignal }): Promise<void>;
    credential(input: {
      readonly pluginId: string;
      readonly signal?: AbortSignal;
    }): Promise<ProcessLocalMiniAppCredential>;
    /** Restarts a running Mini App on its newest marketplace package and returns the new launch. */
    applyUpdate(input: {
      readonly pluginId: string;
      readonly signal?: AbortSignal;
    }): Promise<ProcessLocalMiniAppLaunch>;
    /**
     * The grants of the package that is running, else the available one; `requested: true` on
     * the items a call is waiting on right now. Errors: `NOT_FOUND` for a Mini App that is not
     * installed and enabled.
     */
    listPermissions(input: { readonly pluginId: string }): Promise<MiniAppPermissionList>;
    /**
     * Errors: `NOT_FOUND`, `PERMISSION_UNKNOWN` for a permission the Mini App does not declare, or
     * a state (with a resource) it cannot take.
     */
    setPermission(input: MiniAppPermissionSetRequest): Promise<MiniAppPermissionList>;
    /**
     * Stores the user's answers in one write (the Host's prompt sends one at a time) and returns
     * the list as it is after the write. An answer is taken only for a permission that is still
     * undecided; whether a call still waits on it is not checked. Errors: `NOT_FOUND`,
     * `PERMISSION_UNKNOWN`, with nothing changed, for a malformed batch, a choice the running
     * package does not ask, or one naming a permission already allowed or denied (a prompt that
     * is out of date). Settings use `setPermission`, which overwrites.
     */
    submitPermissions(input: MiniAppPermissionSubmitRequest): Promise<MiniAppPermissionList>;
    /**
     * Hears that a Mini App's grants or its requested permissions changed: `{ pluginId }` for
     * one Mini App, `{}` when every Mini App's this-run grants ended.
     */
    subscribePermissions(listener: (change: { readonly pluginId?: string }) => void): () => void;
    /** Errors: `NOT_FOUND` for a Mini App that is not installed, or a runtime without the switch. */
    getAutostart(input: { readonly pluginId: string }): Promise<MiniAppAutostartState>;
    /**
     * Errors: `NOT_FOUND` for a Mini App that is not installed, or a runtime without the switch;
     * `BUSY` / `capacity_busy` when the device limit of switched-on Mini Apps is reached.
     */
    setAutostart(input: MiniAppAutostartSetRequest): Promise<MiniAppAutostartState>;
    /** Main's full Mini App tab state; replaces the previous snapshot. */
    reportAttention(snapshot: MiniAppAttentionSnapshot): void;
  };
  /**
   * Page-path `window.mcode.miniapp.tool.request(names)`. Main resolves `pluginId` from the
   * tab; the request runs on that plugin's live process, so it needs `toolAccess`.
   */
  readonly miniAppTools?: {
    request(input: {
      readonly pluginId: string;
      readonly names: readonly unknown[];
      readonly signal?: AbortSignal;
    }): Promise<{
      readonly permissions: Readonly<Record<string, 'allow' | 'ask' | 'deny'>>;
      readonly approvalRequired: boolean;
    }>;
  };
  /**
   * Page-path entry for the Mini App Agent API. Main resolves `caller` from the tab
   * that sent the request; the page payload never carries identity. `runId` is the
   * launch `runId` (= process generation) and must match a registered arena;
   * `hostSessionId` is the chat session the tab is bound to, when any.
   */
  readonly miniAppAgent?: {
    run(input: {
      readonly caller: {
        readonly pluginId: string;
        readonly runId: string;
        readonly hostSessionId?: string;
      };
      readonly text: string;
      readonly sessionId?: string;
      /** Only with a new session: the agent it is created for. */
      readonly agent?: string;
      /** Switches the session to this model before the turn. */
      readonly model?: MiniAppAgentModelSelection;
      /** Only with `sessionId`: queue or steer instead of failing busy when it is running. */
      readonly whenBusy?: MiniAppAgentWhenBusy;
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
      /** `true` when the call starts waiting for the user to choose a permission, `false` when it stops. */
      readonly onWaiting?: (waiting: boolean) => void;
    }): Promise<MiniAppAgentRunResult>;
    /**
     * `session.run`: continue one of the user's sessions; without `sessionId`, the chat the tab
     * is in. `signal` is the page's explicit cancel; `detachSignal` is the page going away, which
     * leaves a turn already running in the session alone.
     */
    sessionRun(
      input: {
        readonly caller: ProcessLocalMiniAppAgentCaller;
        readonly text: string;
        readonly sessionId?: string;
        readonly whenBusy?: MiniAppAgentWhenBusy;
        readonly detachSignal?: AbortSignal;
        readonly onEvent?: (event: MiniAppSessionRunEvent) => void;
      } & ProcessLocalMiniAppAgentWait,
    ): Promise<MiniAppSessionRunResult>;
    models(input: { readonly caller: ProcessLocalMiniAppAgentCaller }): Promise<MiniAppAgentModels>;
    agents(input: { readonly caller: ProcessLocalMiniAppAgentCaller }): Promise<MiniAppAgentAgents>;
    /** Creates a session bound like a first `run` would, without running a turn. */
    create(
      input: {
        readonly caller: ProcessLocalMiniAppAgentCaller;
        readonly agent?: string;
      } & ProcessLocalMiniAppAgentWait,
    ): Promise<{ readonly sessionId: string }>;
    reply(input: {
      readonly caller: {
        readonly pluginId: string;
        readonly runId: string;
        readonly hostSessionId?: string;
      };
      readonly sessionId: string;
      readonly requestId: string;
      readonly decision: MiniAppAgentPermissionDecision;
    }): Promise<void>;
    answer(input: {
      readonly caller: {
        readonly pluginId: string;
        readonly runId: string;
        readonly hostSessionId?: string;
      };
      readonly sessionId: string;
      readonly requestId: string;
      readonly answers: readonly AskQuestionnaireReplyAnswer[];
      /** Switches the session to this model before the continuation turn. */
      readonly model?: MiniAppAgentModelSelection;
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
      /** `true` when the call starts waiting for the user to choose a permission, `false` when it stops. */
      readonly onWaiting?: (waiting: boolean) => void;
    }): Promise<MiniAppAgentRunResult>;
    /** Ownership + host check for showing a Mini App session in the host chat's side panel. */
    open(
      input: {
        readonly caller: {
          readonly pluginId: string;
          readonly runId: string;
          readonly hostSessionId?: string;
        };
        readonly sessionId: string;
      } & ProcessLocalMiniAppAgentWait,
    ): Promise<{ readonly sessionId: string; readonly hostSessionId: string }>;
    /** Host reports the side panel now shows / no longer shows a Mini App session (after its UI accepted). */
    panelOpened(input: {
      readonly sessionId: string;
      readonly hostSessionId: string;
    }): Promise<void>;
    panelClosed(input: {
      readonly sessionId: string;
      readonly hostSessionId: string;
    }): Promise<void>;
    /** Settles once the subscription ended (the signal aborted, the session was deleted …). */
    observe(input: {
      readonly caller: MiniAppAgentPageCaller;
      readonly target: MiniAppAgentObserveTarget;
      readonly signal?: AbortSignal;
      readonly onEvent: (event: MiniAppAgentObservedEvent) => void;
      readonly onWaiting?: (waiting: boolean) => void;
    }): Promise<void>;
    sessions(
      input: { readonly caller: MiniAppAgentPageCaller } & ProcessLocalMiniAppAgentWait,
    ): Promise<MiniAppAgentSessions>;
    /** Without `sessionId`: the host chat's session; undefined when the tab is in no chat. */
    session(
      input: {
        readonly caller: MiniAppAgentPageCaller;
        readonly sessionId?: string;
      } & ProcessLocalMiniAppAgentWait,
    ): Promise<MiniAppAgentSessionDetail | undefined>;
  };
  /**
   * Plugin Hook Session lifecycle of the runtime harness, driven by the TUI
   * around `/clear` and Session switches.
   */
  readonly pluginHookSessions?: Pick<
    HarnessPluginHookLifecycle,
    'markNextSessionStart' | 'abortSessionTurn' | 'endSession'
  >;
  readonly goals?: {
    isEnabled(): boolean;
    get(sessionId: string): Promise<ProcessLocalGoal | undefined>;
    create(input: {
      sessionId: string;
      objective: string;
      tokenBudget?: number | null;
      kickoffAttachments?: readonly ThreadGoalAttachment[];
    }): Promise<ProcessLocalGoal>;
    patch(
      sessionId: string,
      patch: Pick<ThreadGoalPatchInput, 'status' | 'objective' | 'tokenBudget'>,
    ): Promise<ProcessLocalGoal>;
    /**
     * Resume a stopped Goal and report what that led to, so the caller can say
     * so truthfully instead of assuming the Goal is running. Rejects when the
     * resume failed; the Goal is then stopped again.
     */
    resume(sessionId: string): Promise<ProcessLocalGoalResume>;
    clear(sessionId: string): Promise<boolean>;
    /**
     * The Goal Turn running in the Session, which pausing or clearing its Goal
     * stops; undefined when the running Turn, if any, is not one and so keeps
     * running.
     */
    runningTurnId(sessionId: string): string | undefined;
  };
  readonly mcp?: Pick<
    LocalMcpPublicFacade,
    | 'listLocalMcpServers'
    | 'listMcpCapabilities'
    | 'configureSessionServers'
    | 'clearSessionServers'
    | 'inspectProjectMcp'
  > &
    Partial<
      Pick<
        LocalMcpPublicFacade,
        'inspectProjectMcpWorkspace' | 'approveProjectMcpServer' | 'revokeProjectMcpServer'
      >
    >;
  /** MCP OAuth user actions; the host opens the browser, the runtime never does. */
  readonly mcpAuth?: McpAuthFacade;
  readonly questionnaires?: {
    /** Create a pending request from an Agent ask_user tool call. */
    begin?(input: {
      toolInput: AskUserToolInput;
      sessionId: string;
      agentName?: string;
      messageId?: string;
      callId?: string;
      runId?: string;
    }): Promise<{
      requestId: string;
      schemaVersion: number;
      stepCount: number;
    }>;
    /** Read a questionnaire record for reconnect/hydration. */
    get?(input: {
      fromLocalDesktop?: boolean;
      agentName: string;
      requestId: string;
    }): Promise<LocalRuntimeQuestionnaireRecord | undefined>;
    getPending(input: {
      fromLocalDesktop?: boolean;
      agentName: string;
      sessionId: string;
      /** Only questionnaires without an AskUser v2 response mode (the ones that gate the queue). */
      legacyOnly?: boolean;
      /** Leave out AskUser v2 questions the user skipped (still answerable, not waiting). */
      excludeSkipped?: boolean;
    }): Promise<AskQuestionnaireRequest | undefined>;
    /** Complete unanswered v2 snapshot for reconnect; legacy pending remains separate. */
    listUnanswered?(input: {
      fromLocalDesktop?: boolean;
      agentName: string;
      sessionId: string;
      /** Answerable skipped questions do not count as waiting for the user. */
      excludeSkipped?: boolean;
    }): Promise<AskQuestionnaireRequest[]>;
    /** Cross-session pending questionnaires, optionally scoped to one coordinator main conversation and its tasks. */
    listPending?(input?: {
      fromLocalDesktop?: boolean;
      bunnyMainSessionId?: string;
    }): Promise<AskQuestionnaireRequest[]>;
    /** Full persisted record for trusted runtime dispatch provenance verification. */
    getRecord?(input: {
      agentName: string;
      requestId: string;
    }): Promise<QuestionnaireRequestRecord | null>;
    /** Synchronous ordinary questionnaires issued in a turn, for dispatch provenance verification. */
    syncForTurn?(sessionId: string, turnId: string): Promise<QuestionnaireRequestRecord[]>;
    /**
     * Queue gate: when a user message queued at `queuedAt` (Unix ms) must wait
     * for an AskUser v2 async countdown, the latest deadline (Unix ms) and the
     * questionnaire holding it; undefined when nothing holds it.
     * `latestUserQueuedAt` is the newest user-typed item in the Session queue:
     * a questionnaire created at or before it holds nothing any more.
     */
    findAsyncCountdownHold?(input: {
      agentName: string;
      sessionId: string;
      queuedAt: number;
      latestUserQueuedAt?: number;
    }): Promise<{ readonly requestId: string; readonly deadlineAt: number } | undefined>;
    getLatestPlanReview(input: {
      agentName: string;
      sessionId: string;
    }): Promise<LocalRuntimeQuestionnaireRecord | undefined>;
    reply(input: {
      fromLocalDesktop?: boolean;
      agentName: string;
      requestId: string;
      answers: AskQuestionnaireReplyAnswer[];
      submittedAt: number;
      remoteControl?: boolean;
    }): Promise<{
      ok: true;
      requestId: string;
      sessionId: string;
      agentName?: string;
      answeredAt: number;
      state?: AskQuestionnaireState;
    }>;
    dismiss(input: { agentName: string; requestId: string; fromLocalDesktop?: boolean }): Promise<{
      ok: true;
      requestId: string;
      sessionId: string;
      agentName?: string;
      dismissedAt: number;
    }>;
  };
  readonly plan?: {
    isEntryEnabled(): boolean;
  };
  readonly backgroundTasks?: {
    list(
      input: LocalRuntimeBackgroundTaskQuery,
    ): Promise<readonly LocalRuntimeBackgroundTaskView[]>;
  };
  readonly workspace?: {
    readonly git: {
      getMetadata(workspaceDir: string): Promise<Record<string, unknown>>;
      getReviewLink?(
        workspaceDir: string,
        branch: string,
      ): Promise<Record<string, unknown> | undefined>;
    };
    listFileTree?(input: {
      workspaceDir: string;
      path?: string;
      signal?: AbortSignal;
    }): Promise<readonly unknown[]>;
    searchFiles?(input: {
      workspaceDir: string;
      query: string;
      limit: number;
      signal?: AbortSignal;
    }): Promise<readonly string[]>;
  };
  readonly permissions?: {
    listPending(input?: {
      signal?: AbortSignal;
    }): Promise<readonly LocalRuntimePendingPermission[]>;
    reply(input: {
      requestIds: readonly string[];
      fromRemoteControl?: boolean;
      decision: 'allowAlways' | 'allowOnce' | 'deny';
    }): Promise<{ processed: readonly string[]; skipped: readonly string[] }>;
    /** Remove a pending request without persisting a permission rule. */
    dismiss?(input: { requestId: string }): Promise<boolean> | boolean;
  };
  readonly account?: {
    getStatus(input?: { sessionId?: string; model?: string }): Promise<Record<string, unknown>>;
  };
  readonly diagnostics?: {
    getRuntimeSnapshot(): Promise<Record<string, unknown>>;
    collectSessionReport?(sessionId: string): Promise<SessionReportManifest>;
    /** Bunny's recent Sessions and state, collected read-only for one feedback upload. */
    collectBunnyFeedbackReport?(mainSessionId: string): Promise<BunnyFeedbackReport>;
  };
  readonly instructions?: {
    listSources(input: {
      workspaceDir: string;
    }): Promise<readonly { readonly scope: 'global' | 'project'; readonly path: string }[]>;
  };
  readonly configuration?: {
    getPermissionMode(): Promise<unknown>;
    setPermissionMode(input: {
      mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | 'off';
    }): Promise<unknown>;
    /** Effective next-message suggestion switch, as this host's config projection sees it. */
    getPromptSuggestionEnabled?(): Promise<boolean>;
    /** Persists `promptSuggestion.enabled` in config.yaml and returns the effective value. */
    setPromptSuggestionEnabled?(input: { enabled: boolean }): Promise<boolean>;
    /** Effective `beta.ptc` for Sessions created (or compacted) from now on. */
    getPtcEnabled?(): Promise<boolean>;
    /** Persists `beta.ptc` in config.yaml and returns the effective value. */
    setPtcEnabled?(input: { enabled: boolean }): Promise<boolean>;
    /** Effective global advisor switch, as this host's config projection sees it. */
    getAdvisorEnabled?(): Promise<boolean>;
    /** Persists `advisor.enabled` in config.yaml and returns the effective value. */
    setAdvisorEnabled?(input: { enabled: boolean }): Promise<boolean>;
    /** Effective per-Session subagent concurrency limit (`subagent.maxConcurrentPerSession`). */
    getSubagentConcurrencyLimit?(): Promise<number>;
    /** Persists `subagent.maxConcurrentPerSession` in config.yaml and returns the effective limit. */
    setSubagentConcurrencyLimit?(input: { limit: number }): Promise<number>;
  };
  readonly models?: {
    list(input?: { sessionId?: string }): Promise<readonly unknown[]>;
    select(input: {
      providerId: string;
      modelId: string;
      variant?: string;
      sessionId?: string;
    }): Promise<boolean>;
    /** The advisor ListModels carries: the Session's with `sessionId`, else the default. */
    getAdvisor(input?: { sessionId?: string }): Promise<AdvisorSelectionView>;
    /** Same write as DesktopService SelectAdvisorModel. */
    selectAdvisor(input: SelectAdvisorInput): Promise<AdvisorSelectionView>;
    /** Adds or removes a model favorite; absent when the host has no preference store. */
    setFavorite?(input: {
      providerId: string;
      modelId: string;
      favorite: boolean;
    }): Promise<boolean>;
  };
  readonly modelProviders?: {
    listProviderPresets(): Promise<readonly ByokProviderPresetView[]>;
    getCodexOAuthStatus(): Promise<CodexOAuthStatus>;
    startCodexOAuthLogin(options?: CodexOAuthLoginOptions): Promise<CodexOAuthStartResult>;
    cancelCodexOAuthLogin(loginId: string): Promise<CodexOAuthStatus>;
    listUser(): Promise<readonly Record<string, unknown>[]>;
    getMiniMaxApiKeyStatus(): Promise<Record<string, unknown>>;
    getMiniMaxModelSource(): Promise<'token_plan' | 'minimax_api_key'>;
    setMiniMaxModelSource(input: {
      source: 'token_plan' | 'minimax_api_key';
    }): Promise<'token_plan' | 'minimax_api_key'>;
    upsertMiniMaxApiKey(input: { apiKey: string; saveAndUse?: boolean }): Promise<unknown>;
    create(input: {
      name?: string;
      baseUrl: string;
      apiKey: string;
      apiFormat?: string;
      models?: readonly ProcessLocalModelInput[];
      saveAndUse?: boolean;
    }): Promise<unknown>;
    discoverCandidate(
      input: { baseUrl: string } & (
        | { providerId: string; expectedRevision: string }
        | { name: string; apiKey: string; apiFormat: string }
      ),
    ): Promise<readonly { modelId: string; displayName?: string }[]>;
    saveCandidate(input: {
      candidate: {
        providerId?: string;
        expectedRevision?: string;
        name?: string;
        baseUrl: string;
        apiKey?: string;
        apiFormat?: string;
        models?: readonly ProcessLocalModelInput[];
      };
      modelId?: string;
      saveAndUse?: boolean;
      skipConnectionTest?: boolean;
    }): Promise<{
      success: boolean;
      status?: Record<string, unknown>;
      provider?: Record<string, unknown>;
    }>;
    update(input: {
      providerId: string;
      name?: string;
      baseUrl?: string;
      apiKey?: string;
      apiFormat?: string;
      enabled?: boolean;
      models?: readonly ProcessLocalModelInput[];
      saveAndUse?: boolean;
    }): Promise<unknown>;
    delete(input: { providerId: string }): Promise<void>;
    testProvider(input: { providerId: string }): Promise<unknown>;
    testModel(input: { providerId: string; modelId: string }): Promise<unknown>;
  };
}

/** Stable, transport-neutral questionnaire record projection. */
export interface LocalRuntimeQuestionnaireRecord {
  readonly request: AskQuestionnaireRequest;
  readonly status: AskQuestionnaireStatus;
  readonly sessionId: string;
  readonly agentName?: string;
  readonly createdAt: number;
  readonly answeredAt?: number;
  readonly dismissedAt?: number;
}

export interface LocalRuntimePendingPermission {
  readonly requestId: string;
  readonly sessionId: string;
  readonly agentName: string;
  readonly toolName: string;
  readonly ruleContents: readonly string[];
  readonly toolInput?: string;
  readonly toolDescription?: string;
  readonly reason: string;
  readonly allowAlwaysSupported: boolean;
  readonly createdAt: number;
  readonly taskSessionId?: string;
  readonly bunnyMainSessionId?: string;
}

/** Shared compile-time ports used by the process-local and compatibility assemblies. */
export type { ManagedWorktreeServicePort } from '../../service/workspace/index.js';
export type { HostChannelWireInput } from '../../service/channel-system/index.js';
export type {
  CopyPendingQuestionnaireForForkInput,
  LocalQuestionnaireService,
  QuestionnaireOwnedActionHandler,
  QuestionnaireRequestAdmission,
  ReopenQuestionnaireAfterSafetyRecallInput,
} from '../../service/questionnaire/index.js';
export type { RuntimeGoalHost } from '../../service/goal/index.js';
// The desktop Agent tool owners a v1 host binds. The compatibility leaf reaches
// them through this contract, because it may not depend on those services.
export type { DesktopAgentToolsOwner } from '../../service/desktop-agent-tools/index.js';
export type { SidebarToolsOwner } from '../../service/sidebar-tools/index.js';
export type { UiRequestBroker } from '../../service/ui-request/index.js';
