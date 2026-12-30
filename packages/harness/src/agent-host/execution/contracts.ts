import type { ReadBunnyReplyOrigin } from '../runner/output/send-to-user-display-projection.js';
import type { TurnSideEventRouter } from '../events/turn-side-event-router.js';
import type { SavedPtcScriptSink } from './ptc/saved-script-record.js';
import type { RuntimeEvent } from '@mavis/agent-core/protocol';
import type {
  LLMRequestLifecycle,
  LLMUsageRecorder,
  PiAfterToolCallHook,
  PiAfterLlmCallHook,
  PiBeforeLlmCallHook,
  PiOnHistoryChangedHook,
  PiOnLlmCallPreparedHook,
  PiBeforeLlmCallHookInput,
  PiBeforeToolCallHook,
  PiEventWriter,
  PiTurnRunnerLogger,
  RunTurnAgentKind,
  RunTurnCaller,
  RunTurnInput,
  RunTurnWake,
  TurnEventReporter,
  UserMessageInput,
} from '@mavis/agent-core/pi-turn-runner';
import type {
  PtcToolFactCollector,
  PtcToolResultProjection,
  RuntimeTool,
  ToolExecutionContext,
} from '@mavis/agent-core/tools';

import type { InputSafetyDecision } from '../runner/input-safety.js';
import type { TurnSafetyWithdrawal } from '../runner/gateway/safety-withdrawal.js';
import type { LocalPluginHooks } from '../assembly/local-turn-plugin-hooks.js';
import type { PtcPrefixBaselines } from '../runner/observability/ptc-prefix-fingerprint.js';
import type { PluginHookCoordinator } from '@mavis/plugin-hooks';
import type {
  AgentCoordinationConfig,
  AgentExecutionSnapshot,
  AgentHostBrowserAsset,
  AgentHostChannelContext,
  ContextUsagePromptRange,
  ResolvedAdvisorModel,
} from '../preparation/contracts.js';
import type { SessionContext } from '../../contracts/session.js';
import type { ComputerUseGrantRoute } from '../preparation/computer-use-grant-policy.js';
import type {
  AgentHostFileChangeObservation,
  AgentHostSteeringMessage,
  ComputerUseCaptureSession,
  LocalTurnExecutionInput,
  LocalTurnOutputTokenCapResolver,
  LocalTurnToolPolicyGuard,
} from '../runner/contracts.js';
import type { PromptSuggestionTurnPort } from '../runner/prompt-suggestion/prompt-suggestion-service.js';
import type {
  PtcChildDisplayStats,
  PtcMetrics,
  PtcSurface,
  PtcTurnObserver,
} from '../runner/ptc/ptc-observability.js';
import type { PtcReturnArtifactWriter } from './ptc/return-spill.js';
import type {
  FileApiUploadStoreSource,
  MessagesFileApiPatcherLogger,
} from '../assembly/payload/messages-file-api-patcher.js';
import type {
  LocalTurnEventWriter,
  RuntimeEventProjector,
} from '../events/runtime-event-writer.js';
import type { InputReviewResolvedObserver } from '../runner/policy/input-review-runner-options.js';
import type { BackgroundReminderFacts } from '../assembly/local-turn-input-preparation.js';
import type { ToolContentReview } from '../safety/tool-stage-review.js';
import type { PtcSessionStore } from './ptc/session-store/index.js';
import type { TurnStateLayerPort } from './turn-state-layer/turn-state-port.js';

/** Ephemeral, source-verified tool facts; no persistence or control ownership. */
interface AgentHostToolProgressObservation {
  readonly toolCallId: string;
  readonly loopKey: unknown;
  readonly progressKey: unknown;
  readonly stateChanged?: boolean;
  readonly artifactChanged?: boolean;
  readonly newFacts?: number;
}

export type LocalContextUsagePromptRange = ContextUsagePromptRange;

/** Flat SessionContext projection for the optional V1 eval reporter port. */
export interface LocalEvalSessionFields {
  readonly agentName?: string;
  readonly sessionKind?: string;
  readonly sessionType?: string;
  readonly parentSessionId?: string | null;
  readonly sessionOrigin?: string;
  readonly sessionCreatedAtMs?: number;
  readonly isDefaultWorkspace?: boolean;
  readonly sessionPurpose?: string;
}

export type LocalRuntimeTurnRunnerInput<
  TContext extends ToolExecutionContext = LocalRuntimeTurnToolContext,
> = Omit<RunTurnInput<TContext>, 'eventWriter' | 'toolConfig'> & {
  readonly eventWriter: LocalTurnEventWriter;
  readonly evalSessionFields?: LocalEvalSessionFields;
  /** Host-authorized local CU evidence capture; present only with explicit storage consent. */
  readonly computerUseCapture?: ComputerUseCaptureSession;
  readonly tools?: readonly RuntimeTool[];
  /** Hidden PTC child catalog after the same process-local result policy as visible tools. */
  readonly ptcTools?: readonly RuntimeTool[];
  readonly disableBuiltinToolFallback?: boolean;
  readonly toolContext?: TContext;
  readonly replyOrigin?: ReadBunnyReplyOrigin;
  /**
   * 本轮用户可见输入的原话（只有 `requiresInputReview` 的 turn 才有）。本地送审模式拿它做输入审核；
   * 网关模式下网关自己从请求体取用户的话，runner 据它判断要不要等第一条正常回复才算接受原话。
   */
  readonly reviewUserInput?: string;
  readonly promptMetadata?: Readonly<Record<string, unknown>>;
  /**
   * MiniMax-managed turns require the product content-review gateway; BYOK turns do not.
   * 网关模式下只有明确为 false 才不开网关打回处理（BYOK 直连 provider）。
   */
  readonly contentReviewRequired?: boolean;
  /** TUI-only direct streaming for turns that do not require content review. */
  readonly streamUnreviewedOutput?: boolean;
  /** TUI-only: publish the input-review decision after the answer has settled. */
  readonly deferInputReviewResolution?: boolean;
  readonly inputSafetyDecision?: InputSafetyDecision;
  readonly inputSafetyDigest?: string;
  readonly getSteeringMessages?: NonNullable<RunTurnInput['getSteeringMessages']>;
  readonly shouldStopAfterSteering?: NonNullable<RunTurnInput['shouldStopAfterSteering']>;
  readonly shouldStopAfterTurn?: NonNullable<RunTurnInput['shouldStopAfterTurn']>;
  readonly tryBeginClose?: NonNullable<RunTurnInput['tryBeginClose']>;
  readonly recallOutputAttemptHistory?: (attempt: number) => Promise<void>;
  readonly onOutputRecall?: (input: {
    readonly attempt: number;
    readonly messageIds: readonly string[];
    /** true：只撤回 `messageIds` 里的消息（网关打回单条回复）；缺省时撤回本轮全部 assistant 输出。 */
    readonly messagesOnly?: boolean;
  }) => void | Promise<void>;
  /** 网关模式下 runner 只在本轮用户原话被接受时调用一次（会话标题据此生成）。 */
  readonly onInputReviewResolved?: (rejected: boolean) => void;
  /**
   * 本轮的触发输入全部由用户在本机给出（打的字或问卷回答），整轮撤回能把它放回去；由执行器按请求算好。
   * 网关模式下输出被打回、撤掉这一条后本轮什么都不剩时，只有它为 true 才整轮撤回；没给按不是处理。
   * 本地送审模式不读。
   */
  readonly userTypedTurn?: boolean;
  readonly persistApprovedPartialOnNetworkStop?: boolean;
  readonly eventIdGenerator?: (kind: string) => string;
  readonly runtimeSeqGenerator?: () => number;
  /** Native side events raised outside Pi; routed through the attempt's safety writer. */
  readonly sideEventRouter?: TurnSideEventRouter;
  readonly onLlmAttempt?: (input: {
    readonly attemptIndex: number;
    readonly systemPrompt: string;
  }) => void;
  readonly contextUsagePromptRanges?: readonly LocalContextUsagePromptRange[];
  /** BYOK snapshots require terminal Provider input usage and context-window anchors. */
  readonly contextUsageRequiresProviderAnchor?: boolean;
  /**
   * Prepared alongside the Turn's System Prompt.
   * 网关模式下，网关要求重新生成但没给引导词时用它作为这次重发的修正指令。
   */
  readonly outputRevisionInstruction?: string;
};

export type { LocalTurnEventWriter } from '../events/runtime-event-writer.js';

export interface LocalRuntimeTurnToolContext extends ToolExecutionContext {
  /** Host-bound schemas retained in the latest prepared model request. */
  readonly hostToolContracts?: ReadonlySet<string>;
  /** Project folders besides the Session cwd, fixed for this Turn by preparation. */
  readonly workspaceRoots?: readonly string[];
  readonly agentName: string;
  readonly parentAgentConfig: Readonly<Record<string, unknown>>;
  /** Resolved request-level image count ceiling from the Turn's active model. */
  readonly maxImagesPerRequest?: number;
  /** True when the Turn's active transport externalizes inline media into short file references. */
  readonly externalizesRequestMedia?: boolean;
  /**
   * Frozen from the final catalog. Explicit background Bash may start only
   * when its owner can consume output through trusted native `task_output`.
   */
  readonly canConsumeBackgroundBashOutput?: boolean;
  /**
   * Set only by the trusted built-in Explore Turn profile. When the local
   * sandbox is enabled, Bash uses its existing read-only filesystem policy.
   */
  readonly forceReadOnlyFilesystem?: boolean;
  /** Set only from a trusted built-in profile that declares `x-mavis.coordination`. */
  readonly coordination?: AgentCoordinationConfig;
  readonly eventWriter: PiEventWriter;
  readonly reporter?: TurnEventReporter;
  /** Session is in Plan mode for this Turn; ask_user uses it to pick the Plan policy. */
  readonly askUserPlanActive?: boolean;
  /** Session carries `miniAppOrigin`; ask_user keeps the legacy protocol so the Turn ends. */
  readonly askUserMiniAppSession?: boolean;
  /**
   * Turn-scoped revocable Computer Use grant state shared by reference across `executor` and
   * `PiTurnRunner` context copies. Initialized from `AgentExecutionSnapshot.computerUseGrantSource`
   * and `computerUseGrantRoute`, updated in place on steering, and read by the assignment tools.
   */
  readonly computerUseGrant?: {
    source?: 'desktop' | 'channel';
    route?: ComputerUseGrantRoute;
  };
  /**
   * The user watches this Turn and can answer the background desktop setup card: their own send
   * from this desktop to an ordinary conversation, outside a Goal and Remote Control. Otherwise
   * Computer Use runs on the user's desktop instead of waiting for an answer nobody gives.
   */
  readonly computerUseAttended?: boolean;
  readonly channelContext?: AgentHostChannelContext;
  /**
   * The IM chat a task report or verdict Turn answers in, read at assembly from the origin the
   * assignment runtime wrote on its `communication` input. Kept apart from `channelContext`:
   * the Turn did not arrive through IM, so typing and Computer Use grants keep their desktop
   * handling (its permission cards reach the chat through the runtime's own Bunny ask origin).
   * Only `assignment_create` reads it, so a task created there answers the same chat.
   */
  readonly reportReplyChannel?: AgentHostChannelContext;
  readonly trustedExactWritePaths: readonly string[];
  /** Native files materialized from user attachments during this active Turn. */
  readonly browserAssets?: readonly AgentHostBrowserAsset[];
  /**
   * Host runner logger, present only on PTC turns. run_code writes one
   * structured line per program with it, and the runner two lines per direct
   * call of a run_code child (the call, then its argument repair); guest code
   * can never reach it.
   */
  readonly ptcLogger?: Pick<PiTurnRunnerLogger, 'info' | 'warn'>;
  /**
   * Present only on PTC turns. run_code and the direct-call wiring report
   * programs, children and direct calls to it, and the runner closes it with
   * one `ptc turn summary` line; guest code can never reach it.
   */
  readonly ptcObserver?: PtcTurnObserver;
  /**
   * Present only on PTC turns. Reads back how many of one program's children
   * had their display copy shortened and how many full texts could not be
   * saved, for the `ptc run_code finished` line.
   */
  readonly ptcChildDisplayStats?: (parentToolCallId: string) => PtcChildDisplayStats;
}

export type LocalRuntimeTurnReconcileSignal =
  | {
      readonly kind: 'output-recall';
      readonly source?: 'input-review' | 'output-review';
      readonly variant: 'content' | 'network' | 'auth';
      /** 仅随 `variant: 'network'` 出现：导致失败的那次送审等了 15 秒以上。 */
      readonly slowNetworkRead?: true;
    }
  | {
      readonly kind: 'network-reconcile';
      readonly approvedContent?: string;
      /** 让输出停下的那次送审等了 15 秒以上。 */
      readonly slowNetworkRead?: true;
    }
  | { readonly kind: 'safety-reconcile'; readonly approvedContent: string }
  | { readonly kind: 'abort-reconcile'; readonly approvedContent?: string }
  /** 输出被拦：只删被拦的那一条回复（它通常没写进历史），本轮之前的步骤和用户输入都保留。 */
  | { readonly kind: 'reply-reconcile' };

export interface LocalRuntimeTurnRunnerResult {
  readonly reconcile?: LocalRuntimeTurnReconcileSignal;
  readonly safetyWithdrawal?: TurnSafetyWithdrawal;
  readonly events?: readonly RuntimeEvent[];
  readonly retracted?: boolean;
  readonly networkStopped?: boolean;
  readonly approvedPartial?: {
    readonly thinking: string;
    readonly content: string;
    readonly msgId?: string;
  };
  readonly retractionVariant?: 'content' | 'network' | 'auth';
  readonly timingEventsStartIndex?: number;
  readonly outcome?: LocalRuntimeTurnRuntimeOutcome;
}

export interface LocalRuntimeTurnRuntimeOutcome {
  readonly status: 'completed' | 'aborted' | 'failed' | 'unknown';
  readonly errorMessage?: string;
  readonly errorCode?: number;
  readonly errorSource?: string;
  readonly errorDetail?: string;
  readonly errorProviderId?: string;
  readonly messageId?: string;
  /**
   * The last assistant message that carried visible text: the reply the user
   * reads, copies and rates. Unlike `messageId`, tool-call-only frames, user
   * frames and system events never count.
   */
  readonly replyMessageId?: string;
  readonly miniAppSuggestionMessageId?: string;
  readonly waitingForUser?: boolean;
}

export interface LocalRuntimeTurnRunnerPort<
  TContext extends ToolExecutionContext = LocalRuntimeTurnToolContext,
> {
  runTurn(
    input: LocalRuntimeTurnRunnerInput<TContext>,
  ): Promise<LocalRuntimeTurnRunnerResult | void>;
}

export interface LocalTurnPermissionResolution<TContext extends ToolExecutionContext> {
  readonly context: TContext;
  readonly disableBuiltinToolFallback: boolean;
  /** Host-owned fail-closed permission policy applied to every executable tool. */
  readonly permissionGuard: PiBeforeToolCallHook;
}

export interface LocalToolResultHistoryFinalizerInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly agentName: string;
  readonly workspaceDir: string;
  readonly toolContext: Parameters<PiAfterToolCallHook>[0];
}

/** Runs after Plugin PostToolUse and immediately before Pi records the ToolResult in History. */
export type LocalToolResultHistoryFinalizer = (
  input: LocalToolResultHistoryFinalizerInput,
  signal: AbortSignal,
) => ReturnType<PiAfterToolCallHook>;

/** Per-turn host safety seam that runs outside user- and plugin-controlled hooks. */
export interface LocalTurnToolSafetyGuard {
  readonly beforeToolCall: PiBeforeToolCallHook;
  readonly afterToolCall: (
    input: Parameters<PiAfterToolCallHook>[0],
    signal?: AbortSignal,
  ) => void | Promise<void>;
}

export interface LocalTurnHookMergeOptions<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
> {
  readonly input: LocalTurnExecutionInput<TAgent>;
  readonly effectiveTurnTools?: readonly RuntimeTool[];
  readonly pluginHookCoordinator: PluginHookCoordinator;
  readonly toolResolution: LocalTurnPermissionResolution<TContext>;
  readonly pendingToolResultTailClaims: Set<string>;
  readonly hostBeforeLlmCallHooks: readonly PiBeforeLlmCallHook[];
  readonly hostAfterLlmCallHooks: readonly PiAfterLlmCallHook[];
  /** Product response hooks; they run after every other after-LLM hook. */
  readonly productAfterLlmCallHooks: readonly PiAfterLlmCallHook[];
  /** Product history-change observers; errors are isolated so history commits stay intact. */
  readonly productOnHistoryChangedHooks?: readonly PiOnHistoryChangedHook[];
  /** Product prepared-request observers; run after every beforeLlmCall hook finished. */
  readonly productOnLlmCallPreparedHooks?: readonly PiOnLlmCallPreparedHook[];
  readonly readTaskOutputTaskIds: Set<string>;
  readonly contextTaskReads?: import('./task-output-read.js').ContextTaskReads;
  readonly savedPtcScripts: SavedPtcScriptSink;
  /** Present only on PTC Turns; save metrics are reported through it. */
  readonly ptcObserver?: PtcTurnObserver;
  readonly toolsDisabled: boolean;
  readonly toolSafetyGuard?: LocalTurnToolSafetyGuard;
  readonly toolPolicyGuard?: LocalTurnToolPolicyGuard;
  readonly finalizeToolResultForHistory?: LocalToolResultHistoryFinalizer;
  readonly ptcFactCollector?: PtcToolFactCollector;
  /** Sees each history change once it is durably committed. */
  readonly reportCommittedHistory: (
    messages: readonly NonNullable<RunTurnInput['history']>[number][],
  ) => void;
  readonly toolContentReview?: ToolContentReview;
  /** `LocalPluginHookConfig.deferredExecutionReason`. */
  readonly deferredExecutionReason?: string;
  readonly logger?: LocalRuntimeTurnExecutorOptions<TAgent, TContext>['logger'];
}

export interface LocalTurnExecutionPreparation<TContext extends ToolExecutionContext> {
  readonly initialBatchMessages?: readonly UserMessageInput[];
  readonly initialBatchGenuineUserQueryTexts?: readonly string[];
  readonly promptText?: string;
  readonly genuineUserQueryText?: string;
  readonly userMessage: Readonly<Omit<UserMessageInput, 'text'>>;
  readonly caller: RunTurnCaller;
  /** Owner classification for `pi_*` metrics; omitted keeps the legacy label set. */
  readonly agentKind?: RunTurnAgentKind;
  /** What woke the Turn, for the turn-level first-output metrics. */
  readonly wake?: RunTurnWake;
  readonly staticReminderBlocks?: readonly string[];
  readonly reminderBlocks: readonly string[];
  /** Rounds the resumed-task block announced this Turn; confirmed only after commit. */
  readonly resumedTaskReminderIds?: readonly string[];
  readonly loadBackgroundReminder: () => Promise<BackgroundReminderFacts>;
  readonly systemReminderDiagnostic?: unknown;
  readonly prepareSteering?: (
    input: AgentHostSteeringMessage,
  ) => Promise<PreparedSteeringUserMessage>;
  readonly toolResolution: LocalTurnPermissionResolution<TContext>;
}

export interface PreparedSteeringUserMessage {
  readonly userMessage: UserMessageInput;
  readonly genuineUserQueryText: string;
}

export interface LocalTurnExecutionPreparationSource<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
> {
  prepare(input: {
    readonly execution: LocalTurnExecutionInput<TAgent>;
    readonly eventWriter: PiEventWriter;
    readonly pluginHookCoordinator: PluginHookCoordinator;
  }): Promise<LocalTurnExecutionPreparation<TContext>>;
}

export interface LocalTurnFileChangeLifecycle {
  begin(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly agentName: string;
    readonly workspaceDir: string;
  }): Promise<void>;
  finalize(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly assistantMessageId?: string;
  }): Promise<AgentHostFileChangeObservation | undefined>;
  markFailed(input: { readonly sessionId: string; readonly turnId: string }): Promise<void>;
  /** Optional during migration; reads only active-Turn memory and performs no I/O. */
  takeToolProgress?(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly toolCallIds: readonly string[];
  }): readonly AgentHostToolProgressObservation[];
}

/** Product-owned Background reminder projection injected into AgentHost execution. */
export interface BackgroundCadenceReminder {
  prepare(input: {
    readonly hookInput: PiBeforeLlmCallHookInput;
    readonly loadFacts: () => Promise<BackgroundReminderFacts>;
    readonly hasSuccessfulTaskOutputRead: () => boolean;
  }): Promise<{
    readonly beforeUserMessages: NonNullable<RunTurnInput['beforeUserMessages']>;
    readonly hook: PiBeforeLlmCallHook;
  }>;
}

/**
 * The model-visible Memory summary for this Turn.
 * - `ready`: the current summary block, used only when the window carries none yet.
 * - `none`: nothing to show right now (not generated yet, storage failure); a copy
 *   already in the window stays frozen.
 * - `disabled`: no recall access (recall off, Session created before a Reset);
 *   copies are withdrawn from the request.
 */
type MemorySummaryContext =
  | { readonly status: 'ready'; readonly content: string }
  | { readonly status: 'none' }
  | { readonly status: 'disabled' };

export type MemorySummaryContextLoader = (sessionId: string) => Promise<MemorySummaryContext>;

/** A rendered `<run-code-scripts>` block and the counts that reach the metric. */
export interface PtcScriptCatalogBlock {
  readonly content: string;
  /** How many entries `content` lists, and whether more exist than were listed. */
  readonly entries: number;
  readonly truncated: boolean;
}

/**
 * The saved-PTC-script catalog for this Turn, split so that deciding whether
 * the catalog exists at all never reads the script directories.
 * - `disabled`: this Turn has no PTC (or runs lightweight), so copies are withdrawn
 *   from the request. Only the Session's tool call mode decides this.
 * - `enabled`: `load` renders the catalog, or returns undefined when no script is
 *   saved. It reads both script directories and the listed headers, so it runs
 *   only when a copy really has to be written; a window that already carries one
 *   keeps it frozen without reading anything.
 */
type PtcScriptCatalogContext =
  | { readonly status: 'disabled' }
  | { readonly status: 'enabled'; readonly load: () => Promise<PtcScriptCatalogBlock | undefined> };

export type PtcScriptCatalogLoader = (sessionId: string) => Promise<PtcScriptCatalogContext>;

/**
 * Called when a catalog copy is actually placed in a provider request, so a
 * metric counts injected catalogs rather than every Turn that looked for one.
 */
export type PtcScriptCatalogInjection = (catalog: {
  readonly entries: number;
  readonly truncated: boolean;
}) => void;

/** Places the PTC script catalog as a hidden history message; the loader owns its text. */
export interface PtcScriptCatalogReminder {
  prepare(input: { readonly hookInput: PiBeforeLlmCallHookInput }): Promise<{
    readonly beforeUserMessages: NonNullable<RunTurnInput['beforeUserMessages']>;
    /** Run in order after compaction: request copy filtering first, then restoration. */
    readonly hooks: readonly PiBeforeLlmCallHook[];
  }>;
}

/** Places the Memory summary as a hidden history message; Memory owns its text. */
export interface MemorySummaryReminder {
  prepare(input: { readonly hookInput: PiBeforeLlmCallHookInput }): Promise<{
    readonly beforeUserMessages: NonNullable<RunTurnInput['beforeUserMessages']>;
    /** Run in order after compaction: request copy filtering first, then restoration. */
    readonly hooks: readonly PiBeforeLlmCallHook[];
  }>;
}

/** The Turn a product request hook serves; see {@link ProductRequestHooks}. */
export interface ProductRequestTurn {
  readonly sessionId: string;
  readonly turnId: string;
  /** The Turn's abort signal, so background product work ends with the Turn. */
  readonly signal?: AbortSignal;
  /** The Turn's advisor binding (`LocalTurnPreparation.advisor`). */
  readonly advisor?: ResolvedAdvisorModel;
  /** The Turn's user steering, for work that should give way to a message the user sent. */
  readonly userSteering?: NonNullable<ToolExecutionContext['userSteering']>;
  /**
   * True once only the Turn's wrap-up request may follow (a Goal out of budget): that request has
   * no tools. Absent for a Turn no owner accounts in requests.
   */
  readonly isWorkClosed?: () => Promise<boolean>;
  /** Final-request admission of a marker, the rule the durable reminders follow. */
  canAppend(
    input: PiBeforeLlmCallHookInput,
    marker: PiBeforeLlmCallHookInput['messages'][number],
  ): boolean;
}

/**
 * Product hooks of one Turn (the proactive advisor review), built once per Turn so the hooks
 * share the Turn: `beforeLlmCall` hooks may append one durable hidden message to a main request,
 * `afterLlmCall` hooks may keep the Turn going after a final response, `onHistoryChanged` observes
 * committed progress within the Turn, and `close` releases any Turn-scoped timers when the Turn
 * ends. Any other decision, an append that does not fit and a hook that throws all leave the Turn
 * as it was (`model-hooks/product-request-hooks.ts`).
 */
export type ProductRequestHooks = (turn: ProductRequestTurn) => {
  readonly beforeLlmCall?: readonly PiBeforeLlmCallHook[];
  readonly afterLlmCall?: readonly PiAfterLlmCallHook[];
  readonly onHistoryChanged?: readonly PiOnHistoryChangedHook[];
  readonly onLlmCallPrepared?: readonly PiOnLlmCallPreparedHook[];
  readonly close?: () => void;
};

export type ExecutionBudgetReminderAdmission = (
  input: PiBeforeLlmCallHookInput,
  marker: PiBeforeLlmCallHookInput['messages'][number],
) => boolean;

/**
 * Rewrites the native `bash` definition of a new Turn for the Session shell,
 * background output and deletion guidance; the Bash contract is a Host product fact.
 */
export type LocalTurnBashToolsPreparer = (
  admittedTools: readonly RuntimeTool[],
  background: boolean,
  nativeDelete: boolean,
  agentShell?: SessionContext['agentShell'],
) => readonly RuntimeTool[];

export interface LocalRuntimeTurnExecutorOptions<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
> {
  readonly runtime: LocalRuntimeTurnRunnerPort<TContext>;
  /** The harness instance's Plugin Hook owner; a bare executor owns a private one. */
  readonly pluginHooks?: LocalPluginHooks;
  /** The harness instance's PTC prefix baselines; a bare executor owns private ones. */
  readonly ptcPrefixBaselines?: PtcPrefixBaselines;
  readonly backgroundCadenceReminder?: BackgroundCadenceReminder;
  /**
   * Decided once per Turn from the frozen Agent config. True drops the generic
   * execution reminders, including `genericExecutionReminderHooks`.
   */
  readonly suppressExecutionReminders?: (
    session: SessionContext,
    agentConfig: Readonly<Record<string, unknown>>,
  ) => boolean;
  readonly memorySummaryReminder?: MemorySummaryReminder;
  /** The saved PTC script catalog, injected the same way as the Memory summary. */
  readonly ptcScriptCatalogReminder?: PtcScriptCatalogReminder;
  /** Read when preparing a new Turn's Bash guidance, not during the model loop. */
  readonly nativeDelete?: () => boolean;
  /** Host Bash guidance for a new Turn; absent keeps the admitted tools. */
  readonly prepareBashTools?: LocalTurnBashToolsPreparer;
  readonly canAppendExecutionBudgetReminder?: ExecutionBudgetReminderAdmission;
  /** Exact child Turn scope; notifications join this Turn and never independently reactivate it. */
  readonly createChildBashLifecycle?: (input: {
    readonly session: SessionContext;
    readonly turnId: string;
    readonly signal: AbortSignal;
  }) =>
    | {
        hasPending(): Promise<boolean>;
        poll(input: {
          readonly wait: boolean;
          readonly readTaskIds: ReadonlySet<string>;
          readonly steeringSignal?: AbortSignal;
          readonly onWaitingChanged?: (waiting: boolean) => void;
        }): Promise<string | undefined>;
        close(): Promise<void>;
      }
    | undefined;
  readonly executionPreparation: LocalTurnExecutionPreparationSource<TAgent, TContext>;
  /** Optional next-message suggestion. Absent or disabled collects no context. */
  readonly promptSuggestion?: PromptSuggestionTurnPort;
  /** Detached product work for a completed, non-waiting Turn with a durable visible reply. */
  readonly onReplyCommitted?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly replyMessageId: string;
  }) => void;
  readonly fileChanges: LocalTurnFileChangeLifecycle;
  readonly nowMs?: () => number;
  readonly attemptRecall: {
    recallAssistantAttempt(input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly attempt: number;
      readonly messageIds: readonly string[];
      readonly messagesOnly?: boolean;
    }): Promise<void>;
  };
  /** Shared command-line product policy selected by CLI and TUI compositions. */
  readonly cliProductPolicy?: boolean;
  /** Immutable policy selected only by the new TUI Runtime composition. */
  readonly tuiProductPolicy?: boolean;
  /** Product surface named in PTC state logs and metrics; absent reads `other`. */
  readonly ptcSurface?: PtcSurface;
  /**
   * Whether this host wired saved run_code script support (`beta.ptcScripts`).
   * Reported on the `ptc admission` line only; absent reads off.
   */
  readonly ptcScriptsEnabled?: boolean;
  /**
   * Borrowed from the runner. Used only for PTC metrics: `ptc_turn_total` on
   * Turns of a PTC-mode Session and program-level metrics on PTC Turns.
   */
  readonly metricsClient?: PtcMetrics;
  /** TUI-only region policy: only CN TUI hosts review MiniMax-managed turns. */
  readonly contentReviewEnabled?: boolean;
  readonly disableTools?: boolean;
  /** Creates isolated safety state once for each admitted product Turn. */
  readonly createTurnToolSafetyGuard?: () => LocalTurnToolSafetyGuard;
  /** Content-safety `tool-args` / `tool-result` stages; absent when the policy enables neither. */
  readonly toolContentReview?: ToolContentReview;
  readonly toolPolicyGuard?: LocalTurnToolPolicyGuard;
  /** Concrete product projection is composed outside the neutral executor. */
  readonly createPtcResultProjection?: (collector: PtcToolFactCollector) => PtcToolResultProjection;
  /**
   * Bounds a run_code child's display copy with a head-and-tail preview. Off
   * unless the Host turns it on: a Host that leaves it off keeps every child's
   * whole result in the display copy, history and the UI, which is what Desktop
   * does. A Host whose conversation storage cannot carry multi-megabyte child
   * copies opts in.
   */
  readonly ptcChildDisplayPreview?: boolean;
  /**
   * Saves the whole text of a PTC child whose display copy was shortened, so
   * the note in the preview can name a file. Same writer and Session
   * directory as `writePtcReturnArtifact`. Absent, an opted-in Turn still
   * shortens the copy; only the note changes, saying the full text was not
   * saved.
   */
  readonly writePtcChildDisplayArtifact?: PtcReturnArtifactWriter;
  readonly finalizeToolResultForHistory?: LocalToolResultHistoryFinalizer;
  /** Host budget bound to this turn's provider requests; absent for ordinary turns. */
  readonly outputTokenCap?: LocalTurnOutputTokenCapResolver;
  readonly reportFailure?: (sessionId: string, message: string) => void;
  /** warn: the PTC reminder restorer reports its own failures (fail-open). */
  readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'warn'>;
  /**
   * Session values PTC programs `store` and `load`. Also what the PTC reminder
   * restored after a compaction lists, so a compacted conversation still knows
   * what it kept. Absent means this Turn has no store.
   */
  readonly ptcSessionStore?: PtcSessionStore;
  readonly projectRuntimeEvent?: RuntimeEventProjector;
  readonly fileApi?: {
    readonly uploadStores: FileApiUploadStoreSource;
    readonly fetchImpl?: typeof fetch;
    readonly logger?: MessagesFileApiPatcherLogger;
  };
  readonly resolveBeforeLlmCallHooks?: (
    input: LocalTurnExecutionInput<TAgent>,
  ) => Promise<readonly PiBeforeLlmCallHook[]>;
  /** Fixed host hooks that must observe the post-compaction request history. */
  readonly afterCompactionBeforeLlmCallHooks?: readonly PiBeforeLlmCallHook[];
  /** Post-compaction generic reminders, left out when `suppressExecutionReminders` holds. */
  readonly genericExecutionReminderHooks?: readonly PiBeforeLlmCallHook[];
  /**
   * Product hooks that may append a durable message (`ProductRequestHook`), run in order after
   * the generic reminders and before the request-only ones; installed only with
   * `canAppendExecutionBudgetReminder` (`model-hooks/product-request-hooks.ts`).
   */
  readonly productRequestHooks?: ProductRequestHooks;
  readonly captureToolTiming?: (input: LocalTurnExecutionInput<TAgent>) => boolean;
  /** Resolves host-owned, non-secret Hook protocol metadata for one Session snapshot. */
  readonly resolvePluginHookRuntimeContext?: (session: SessionContext) => {
    readonly transcriptPath?: string | null;
    readonly codexTranscriptPath?: string | null;
    readonly permissionMode?: string;
  };
  /** Clears Hook-added Session permission state after logical SessionEnd completes. */
  readonly clearPluginHookSessionPermissions?: (sessionId: string) => Promise<void>;
  /** Prepares durable ownership only after normal Turn preparation reaches Hook admission. */
  readonly preparePluginHookSessionOwnership?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly ownershipClaimId: string;
  }) => Promise<void>;
  /** Activates ownership after the process-local Hook coordinator is bound. */
  readonly activatePluginHookSessionOwnership?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly ownershipClaimId: string;
  }) => Promise<void>;
  readonly onSteeringConsumed?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
  }) => void | Promise<void>;
  /**
   * Filters or trims drained background steering messages against task IDs whose
   * terminal results already entered this Turn's committed history (`delivered ∪ notified`).
   * Returning `undefined` acknowledges and drops a superseded notice without feeding it to the model.
   */
  readonly reconcileSteering?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
    readonly seenTaskIds: ReadonlySet<string>;
  }) => AgentHostSteeringMessage | undefined | Promise<AgentHostSteeringMessage | undefined>;
  readonly onInputReviewResolved?: InputReviewResolvedObserver;
  /**
   * Canonical history has committed the Turn's user message, and everything the
   * assembly rendered into its prefix. A Skill preload settles the receipts it
   * wrote here; a continuation resumes without a message and never calls it.
   */
  readonly onUserMessageSubmitted?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
  }) => void;
  readonly resolveLlmRetry?: (
    input: LocalTurnExecutionInput<TAgent>,
  ) => Promise<NonNullable<RunTurnInput['llmRetry']>> | NonNullable<RunTurnInput['llmRetry']>;
  /** Request control for Turns an owner accounts in logical requests; see `TurnRequestControl`. */
  readonly resolveTurnRequestControl?: TurnRequestControlResolver;
  /** Counting-only usage observation for Turns whose requests an owner charges. */
  readonly resolveTurnUsageRecorder?: TurnUsageRecorderResolver;
  /**
   * The coordinator's main-conversation state (spec 8, 9): the delta block written before
   * the Turn's input and the frozen system prompt and tools. Read once per Turn, since the
   * coordination owners bind it after the executor exists; undefined while unbound. Every
   * Session that is not a coordinator's main conversation gets undefined from its `prepare`.
   */
  readonly turnStateLayer?: () => TurnStateLayerPort | undefined;
  /**
   * How many records at the head of a Session's active history the last
   * segment checkpoint wrote (handoff header and retained text), for the
   * coordinator Turn's trace layers; undefined while unknown.
   */
  readonly segmentPrefixLength?: (sessionId: string) => number | undefined;
  /**
   * Verification-only pause after the Turn is registered and before its input
   * reaches history; inert unless a verification instance configures it. A
   * hold that ends with late output has the Turn write it before going on.
   */
  readonly turnFaults?: {
    holdBeforeHistory(input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly signal: AbortSignal;
    }): Promise<{ readonly lateText: string } | undefined | void>;
  };
}

/**
 * Per-Turn control of a Turn whose owner accounts it in logical LLM requests
 * (Goal main execution): an awaited barrier around every request and a stop
 * asked after every step, before the next request.
 */
export interface TurnRequestControl {
  readonly requestLifecycle: LLMRequestLifecycle;
  readonly shouldStopAfterStep: () => Promise<boolean>;
  /** No further ordinary work request may follow; user input then waits for the next Turn. */
  readonly isWorkClosed: () => Promise<boolean>;
}

/** Undefined for every Turn that no owner accounts in requests. */
export type TurnRequestControlResolver = (turn: {
  readonly sessionId: string;
  readonly turnId: string;
}) => TurnRequestControl | undefined;

/**
 * The recorder charging a Turn's requests to their owner without gating them:
 * the requests of a scope no request lifecycle governs (automatic compaction
 * of a Goal Turn, every request of a sub-session round a Goal Turn started).
 * Undefined for every Turn no owner charges.
 */
export type TurnUsageRecorderResolver = (turn: {
  readonly sessionId: string;
  readonly turnId: string;
}) => LLMUsageRecorder | undefined;
