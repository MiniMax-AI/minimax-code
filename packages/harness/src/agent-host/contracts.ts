import type { PromptSuggestionTurnPort } from './runner/prompt-suggestion/prompt-suggestion-service.js';
import type {
  AgentRuntime,
  AssemblyResult,
  ModelContextAssemblyCtx,
  TurnAssemblyCtx,
} from '@mavis/agent-runtime';
import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';

import {
  parseBackgroundTaskOriginMetadata,
  type BackgroundTaskOriginMetadata,
} from '../contracts/history.js';
import type { SessionContext, SessionContextReader } from '../contracts/session.js';
import type {
  AgentCompactionInput,
  AgentHostCompactionControl,
  AutomaticContextCompactor,
  CompactionModelSource,
  CompactionOutcome,
  ContextCompactionLifecycle,
  ContextCompactionBarrier,
  ContextCompactionObserver,
  ContextCompactor,
  SegmentCompactionTurnPort,
} from './compaction/contracts.js';
import type { AgentEventDelivery } from './events/contracts.js';
import type { LocalPluginHooks } from './assembly/local-turn-plugin-hooks.js';
import type { PtcPrefixBaselines } from './runner/observability/ptc-prefix-fingerprint.js';
import type {
  AgentHostHistoryFailure,
  AgentHostUsageProjection,
  CanonicalHistoryStore,
} from './history/contracts.js';
import type {
  AgentExecutionSnapshot,
  AgentExecutionSource,
  AgentHostExecutionRequest,
  AgentHostPeerSessionInputOrigin,
  CredentialedPreparationSource,
  CredentialedTurnPreparation,
  TurnRuntimeFactSource,
} from './preparation/contracts.js';
import type {
  AcceptedTurnLease,
  AgentHostTurnControl,
  AgentHostTurnOutcome,
  LocalTurnExecutor,
} from './runner/contracts.js';
import type {
  AgentHostTurnCapabilityLifecycle,
  AgentHostTurnCapabilityView,
} from './assembly/turn-capability-lifecycle.js';

export {
  BACKGROUND_CADENCE_REMINDER_CUSTOM_TYPE,
  BACKGROUND_TASK_READ_SETTLEMENT_CUSTOM_TYPE,
  hasValidBackgroundTaskHostMetadata,
  isBackgroundTaskReadSettlement,
  parseBackgroundTaskOriginMetadata,
  readBackgroundTaskOriginMetadata,
  type BackgroundTaskOriginMetadata,
} from '../contracts/history.js';

/**
 * Hidden messages the Turn state layer writes into canonical history; compaction, rewind and
 * history identity tell them apart by these types.
 */
export {
  isRecallPointersMessage,
  isStateDeltaMessage,
} from './execution/turn-state-layer/hidden-messages.js';

/**
 * Accepts exactly the origin `mavis-session-send.ts` freezes at delivery.
 *
 * Extra keys fail closed: a caller that smuggles fields past the shape must
 * not have them reach the model-facing envelope.
 *
 * A SideChat hand-back to its main Session is stored with a SideChat origin
 * (`kind: 'sidechat-send'`) so the desktop can label its bubble. For the model
 * it is still a message from another local Session that may need an answer, so
 * it reads as a peer origin naming the SideChat: the main Session gets the same
 * envelope and reply note as any other session send. Display keeps reading the
 * stored SideChat origin.
 */
export function parsePeerSessionOrigin(
  value: unknown,
): AgentHostPeerSessionInputOrigin | undefined {
  const sideChatSessionId = sideChatHandBackSender(value);
  if (sideChatSessionId) return { fromSession: sideChatSessionId, command: 'session send' };
  if (!isPeerSessionOriginShape(value)) return undefined;
  const fromAgent = optionalProtocolString(value, 'fromAgent');
  const fromTitle = optionalProtocolString(value, 'fromTitle');
  const fromDevice = optionalProtocolString(value, 'fromDevice');
  if (fromAgent === null || fromTitle === null || fromDevice === null) return undefined;
  return {
    fromSession: value['fromSession'] as string,
    command: 'session send',
    ...(fromAgent !== undefined ? { fromAgent } : {}),
    ...(fromTitle !== undefined ? { fromTitle } : {}),
    ...(fromDevice !== undefined ? { fromDevice } : {}),
    ...(value['remote'] === true ? { remote: true as const } : {}),
  };
}

/**
 * The SideChat id of a stored SideChat hand-back origin
 * (`@mavis/shared/sidechat-send-origin`, read by shape because the AgentHost
 * core stays self-contained). Lenient on extra keys like the shared reader.
 */
function sideChatHandBackSender(value: unknown): string | undefined {
  if (!isProtocolRecord(value) || value['kind'] !== 'sidechat-send') return undefined;
  const id = value['sideChatSessionId'];
  return typeof id === 'string' && id.trim().length > 0 ? id : undefined;
}

const PEER_SESSION_ORIGIN_OPTIONAL_KEYS = [
  'fromAgent',
  'fromTitle',
  'fromDevice',
  'remote',
] as const;

function isPeerSessionOriginShape(value: unknown): value is Readonly<Record<string, unknown>> {
  if (!isProtocolRecord(value)) return false;
  const keys = [
    'fromSession',
    'command',
    ...PEER_SESSION_ORIGIN_OPTIONAL_KEYS.filter((key) => Object.hasOwn(value, key)),
  ];
  const fromSession = value['fromSession'];
  return (
    hasExactProtocolKeys(value, keys) &&
    value['command'] === 'session send' &&
    typeof fromSession === 'string' &&
    fromSession.trim().length > 0 &&
    // Only `remote: true` is accepted, so a sender on this runtime cannot mark itself remote by accident.
    (!Object.hasOwn(value, 'remote') || value['remote'] === true)
  );
}

/** `undefined` when absent, `null` when present with the wrong type. */
function optionalProtocolString(
  value: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined | null {
  const field = value[key];
  if (field === undefined) return undefined;
  return typeof field === 'string' ? field : null;
}

/**
 * Display snapshots and the IM reply address stay on the queue message (the final-reply
 * observer reads the address from the Turn's source); AgentHost receives only execution
 * metadata.
 */
export function parseBackgroundTaskDeliveryOrigin(
  value: unknown,
): BackgroundTaskOriginMetadata | undefined {
  if (!isProtocolRecord(value)) return undefined;
  const metadata = { ...value };
  delete metadata.tasks;
  delete metadata.replyChannel;
  return parseBackgroundTaskOriginMetadata(metadata);
}

function hasExactProtocolKeys(value: object, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isProtocolRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface AgentHostRunInput {
  /** Accepted TurnSystem ownership/lease fence, not a Session snapshot. */
  readonly lease: AcceptedTurnLease;
  /** Admitted execution request detached and validated by AgentHost at callback entry. */
  readonly request: AgentHostExecutionRequest;
  /** Synchronous validation after preparation/publication waits and immediately before capture. */
  readonly beforeCapabilityCapture?: () => void;
}

export interface RequestToolPreparationPolicy {
  readonly cliProductPolicy?: boolean;
  readonly nativeDelete?: () => boolean;
  readonly prepareBashTools?: (
    admittedTools: readonly RuntimeTool[],
    canConsumeNativeTaskOutput: boolean,
    nativeDelete: boolean,
    agentShell?: SessionContext['agentShell'],
  ) => readonly RuntimeTool[];
}

export interface AgentHostCompactionDependencies<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly preparation: Pick<CredentialedPreparationSource<TAgent>, 'prepareCompaction'>;
  readonly automatic: AutomaticContextCompactor;
  readonly manual: ContextCompactor;
  readonly control: AgentHostCompactionControl;
  readonly lifecycle: ContextCompactionLifecycle;
  readonly barrier?: ContextCompactionBarrier;
  readonly observer?: ContextCompactionObserver;
  /**
   * Remote switch for the cache-sharing checkpoint request on non-managed
   * Providers, read once per Turn and per manual compaction. Absent: every
   * checkpoint request keeps the isolated shape.
   */
  readonly checkpointSharedPrefixEnabled?: () => boolean;
  /**
   * A model dedicated to context compaction. Absent: every compaction uses the Turn's own
   * model. A dedicated model that cannot run fails its compaction rather than handing it to
   * the Turn's model.
   */
  readonly compactionModel?: CompactionModelSource;
  readonly metricsClient?: {
    counter(name: string, value: number, labels?: Record<string, string>): void;
    histogram(name: string, value: number, labels?: Record<string, string>): void;
  };
  readonly usageAnchor?: {
    recordBound(scope: string, messages: readonly unknown[]): boolean;
    advanceHistory(scope: string): void;
  };
  /** Segment (Bunny) compaction profile; absent: every Session uses the default profile. */
  readonly segments?: SegmentCompactionTurnPort;
  /** Optional host retry observer and offline network recovery for manual and segment compaction. */
  readonly llmRetry?: Pick<
    NonNullable<import('@mavis/agent-core/pi-turn-runner').RunTurnInput['llmRetry']>,
    'observer' | 'networkRecovery'
  >;
  /** Shared Turn tool-admission and Bash definition policy for cache-aligned manual compaction. */
  readonly toolPreparation?: RequestToolPreparationPolicy;
}

/** Constructor seam for the accepted-work Host; it contains no product workflow. */
export interface AgentHostDependencies<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly sessions: SessionContextReader;
  /** The harness instance's Plugin Hook owner; omitted test bags own a private one. */
  readonly pluginHooks?: LocalPluginHooks;
  /** The harness instance's PTC prefix baselines, reset by a committed compaction. */
  readonly ptcPrefixBaselines?: PtcPrefixBaselines;
  /** Required for Plan snapshots; omitted test bags may execute only Default sessions. */
  readonly planDocuments?: {
    resolveAndEnsure(sessionId: string): Promise<{ readonly canonicalPath: string }>;
  };
  readonly agentRuntimes: AgentHostRuntimeProfiles;
  readonly agents: AgentExecutionSource<TAgent>;
  /** Dynamic product facts captured once by TurnPreflight; omitted legacy/test bags use Agent defaults. */
  readonly turnRuntimeFacts?: TurnRuntimeFactSource;
  readonly preparation: Pick<CredentialedPreparationSource<TAgent>, 'prepare'>;
  readonly history: CanonicalHistoryStore;
  readonly events: AgentEventDelivery;
  /**
   * Effects a committed compaction has outside History. The assembly layer
   * binds the managed-Skill receipt clear; AgentHost forwards it to the
   * committed history writer so that writer stays free of receipt-store
   * imports. The PTC prefix baseline reset is the writer's own, through the
   * instance's `ptcPrefixBaselines`.
   */
  readonly onCompactionCommitted?: (sessionId: string, messages: readonly unknown[]) => void;
  /**
   * The Turn ended, whatever its outcome. The assembly layer settles anything
   * it recorded for a user message this Turn may never have handed to the
   * model; AgentHost only owns the one exit every Turn path returns through.
   */
  readonly onTurnSettled?: (sessionId: string, turnId: string) => void;
  readonly executor: LocalTurnExecutor<TAgent>;
  /**
   * Confirms candidate task reads only after the owning Turn's History and
   * turn-end handlers are durably committed, and before terminal delivery.
   * The host stops waiting after BACKGROUND_TASK_READ_CONFIRM_TIMEOUT_MS and
   * then skips the settlement; the confirmation itself is not cancelled.
   */
  readonly backgroundTaskReads?: {
    confirm(input: {
      readonly sessionId: string;
      readonly taskIds: readonly string[];
    }): Promise<readonly string[]>;
  };
  /**
   * Marks resumed-task reminders announced only after the owning Turn is
   * durably committed, so a Turn that never carried the block announces again.
   */
  readonly resumedTaskReminders?: {
    confirm(input: {
      readonly sessionId: string;
      readonly taskIds: readonly string[];
    }): Promise<readonly string[]>;
  };
  readonly turnControl: AgentHostTurnControl;
  /** Host-owned non-secret metadata needed by Compatible/Codex-compatible Hook stdin. */
  readonly resolvePluginHookRuntimeContext?: (session: SessionContext) => {
    readonly transcriptPath?: string | null;
    readonly codexTranscriptPath?: string | null;
    readonly permissionMode?: string;
  };
  /** V2-owned Plugin/App/MCP snapshot generation and per-turn lease lifecycle. */
  readonly turnCapabilities?: AgentHostTurnCapabilityLifecycle;
  /** Observes the exact immutable assembly selected for this accepted Turn. */
  readonly assemblyObserver?: AgentHostAssemblyObserver;
  /**
   * Optional next-message suggestion seam: told when a Turn starts, and
   * forwarded to the Turn executor for the post-commit generation.
   */
  readonly promptSuggestion?: PromptSuggestionTurnPort;
  /** Best-effort latency checkpoints of an accepted Turn; see {@link AgentHostTurnTimingPort}. */
  readonly turnTiming?: AgentHostTurnTimingPort;
  /** Best-effort structured diagnostics; production binds the persistent local-runtime logger. */
  readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'error'>;
  /** Request-scoped payload transform shared by normal and manual Provider calls. */
  readonly buildRequestPayloadTransform?: (input: {
    readonly agentConfig: CredentialedTurnPreparation['agentConfig'];
    readonly llm: CredentialedTurnPreparation['llm'];
    readonly sessionId: string;
    readonly signal: AbortSignal;
  }) => CredentialedTurnPreparation['llm']['payloadTransform'];
  /**
   * Required by the production factory and by `compact()`. Raw test bags may
   * omit it; such bags cannot execute automatic or manual compaction.
   */
  readonly compaction?: AgentHostCompactionDependencies<TAgent>;
  readonly historyFailure?: AgentHostHistoryFailure;
  /** Optional fail-open analytics projection owned outside required event replay. */
  readonly usage?: AgentHostUsageProjection;
  /** Product-owned policy; AgentHost core defaults to fail-closed when omitted. */
  readonly isRuntimeErrorRetryable?: (errorCode: number | undefined) => boolean;
  /** Host-owned product error code for a terminal failure; absent writes no `payload.error`. */
  readonly terminalProtocolError?: (
    error: unknown,
    message: string,
  ) => import('@mavis/agent-core/protocol').RuntimeProtocolError | undefined;
  /**
   * Stores each assistant message under the aligned Display id it streamed
   * under, so a `pending-tool-calls` continuation can finish that same Display
   * message. Cloud Hosts only; omitted keeps host-derived assistant identities.
   */
  readonly alignAssistantMessageIds?: boolean;
}

export interface AgentHostAssemblyObserver {
  observe(input: {
    readonly context: TurnAssemblyCtx;
    readonly assembly: AssemblyResult;
  }): Promise<void>;
}

export interface AgentHostRuntimeProfiles {
  readonly normal: {
    assembleModelContext(
      context: ModelContextAssemblyCtx,
      desktopCapabilities?: AgentHostTurnCapabilityView,
    ): ReturnType<AgentRuntime['assembleModelContext']>;
    assembleTurn(
      context: TurnAssemblyCtx,
      desktopCapabilities?: AgentHostTurnCapabilityView,
    ): ReturnType<AgentRuntime['assembleTurn']>;
  };
}

/** Stable accepted-work facade consumed only by TurnSystem coordination. */
export interface AgentHost {
  run(input: AgentHostRunInput): Promise<AgentHostTurnOutcome>;
  compact(input: AgentCompactionInput): Promise<CompactionOutcome>;
}

// Compatibility type exports keep the established AgentHost facade stable
// while definitions stay with their owning preparation/history/event/runner modules.
export type { AgentExecutionSnapshot } from './preparation/contracts.js';
export type { AgentHostTurnOutcome } from './runner/contracts.js';

/**
 * Best-effort latency checkpoints of an accepted Turn, keyed by Session and
 * Turn. The Host calls each when the Turn reaches it and ignores failures;
 * the consumer keeps only the first call per Turn.
 */
export interface AgentHostTurnTimingPort {
  /** The Host began running the Turn, right after the start fence released it. */
  hostStarted(turn: { readonly sessionId: string; readonly turnId: string }): void;
  /** A final main reply request is about to call the provider. */
  mainRequestPrepared(turn: { readonly sessionId: string; readonly turnId: string }): void;
  /** What asking to preempt the running generation did for a user steering. */
  steeringPreemption?(
    turn: { readonly sessionId: string; readonly turnId: string },
    result: AgentHostSteeringPreemptionResult,
  ): void;
}

type AgentHostSteeringPreemptionResult = 'preempted' | 'not-streaming' | 'failed';
