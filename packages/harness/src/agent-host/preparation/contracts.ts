import type { UserModelSelection } from './config/model-selection-input.js';
import type {
  AgentBuiltinMcpToolId,
  AgentBuiltinSkillId,
  AgentBuiltinToolId,
  ResolvedAgentCapabilities,
} from '@mavis/config';
import type { AgentCoordinationConfig } from '@mavis/shared/agent-coordination';
import type { InputSafetyDecision } from '../runner/input-safety.js';
import type { LLMModelConfig } from '@mavis/agent-core/pi-turn-runner';
import type { SessionContext, UserMessageId } from '../../contracts/session.js';
import type { CanonicalHistorySnapshot } from '../history/contracts.js';
import type { AgentHostTurnCapabilityView } from '../assembly/turn-capability-lifecycle.js';

/** Re-exported so the orchestration core reads coordination through its own module. */
export type { AgentCoordinationConfig };

export interface AgentHostInputAttachment {
  /** `file`, `image`, or `folder` (a Drive folder, which never has a local source). */
  readonly type?: string;
  readonly filePath?: string;
  readonly fileName?: string;
  readonly mimeType?: string;
  readonly desktopPath?: string;
  readonly dataUrl?: string;
  readonly assetId?: string;
  readonly error?: string;
  /** Drive node the attachment came from; only used to print its asset reference line. */
  readonly driveNodeId?: string;
  /** Drive path of the node (`/a/b.docx`, folders without a trailing `/`). */
  readonly drivePath?: string;
  /** Drive file size in bytes, when known. */
  readonly sizeBytes?: number;
}

/** Materialized native attachment identity exposed only to Turn-scoped tool policy. */
export interface AgentHostBrowserAsset {
  readonly filePath: string;
  readonly fileName: string;
  readonly mimeType: string;
}

export interface AgentHostChannelContext {
  readonly platform: string;
  readonly chatType?: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly clientName?: string;
  readonly threadId?: string;
  readonly sourceMessageId?: string;
  readonly contextToken?: string;
  readonly channel?: string;
  readonly channel_id?: string;
  readonly targetAgentId?: string;
}

interface AgentHostBackgroundTaskInputOrigin {
  readonly kind: 'background-task-terminal';
  readonly taskIds: readonly string[];
  /** Absent only for a legacy automatic delivery row. */
  readonly observedTerminalCount?: number;
}

/** Frozen at send time from the caller Session, never from the model. */
export interface AgentHostPeerSessionInputOrigin {
  /** Absent so `origin?.kind` still tells the background marker apart. */
  readonly kind?: undefined;
  readonly fromSession: string;
  readonly command: 'session send';
  readonly fromAgent?: string;
  readonly fromTitle?: string;
  /** Sender device name, when the sender is a session on another device. */
  readonly fromDevice?: string;
  /** The sender is a session on another device, reached through SendRemoteMessage. */
  readonly remote?: true;
}

export type AgentHostInputOrigin =
  | AgentHostBackgroundTaskInputOrigin
  | AgentHostPeerSessionInputOrigin;

export interface AgentHostQueuedUserInput {
  readonly computerUse?: { readonly enable: boolean };
  /** 新版 GenUI 的 widget 状态快照与发布请求；只渲染进模型输入，不进用户正文。 */
  readonly genUi?: import('./gen-ui-input.js').AgentHostGenUiInput;
  readonly text: string;
  readonly attachments?: readonly AgentHostInputAttachment[];
  readonly origin?: AgentHostInputOrigin;
  readonly quotedMessage?: {
    readonly text: string;
    readonly senderName?: string;
  };
  readonly channelContext?: AgentHostChannelContext;
}

/**
 * Host-owned admitted input. `queuedMessages` remains outside AgentRuntime;
 * AgentHost renders it once into the secret-free `TurnAssemblyCtx.userInput`.
 */
export interface AgentHostUserInput extends AgentHostQueuedUserInput {
  readonly queuedMessages?: readonly AgentHostQueuedUserInput[];
  readonly computerUse?: { readonly enable: boolean };
  readonly model?: UserModelSelection & {
    readonly parameterSnapshot?: {
      readonly context: 'default' | 'selection' | 'legacy';
      readonly effort: 'default' | 'selection' | 'legacy';
    };
    readonly maxOutputTokens?: number;
    readonly frozen?: true;
    readonly modelSource?: 'agent' | 'runtime-default';
  };
}

export interface AgentHostCanonicalUserInput {
  readonly text: string;
  readonly messages: readonly AgentHostQueuedUserInput[];
}

/**
 * Why a Turn started, judged by who delivered its input rather than by the raw
 * `source` alone. One function answers it for every consumer: the forced first
 * tool, the `<wake>` line and the silent-Turn decision.
 */
export type TurnWakeReason =
  | 'user'
  | 'user_answer'
  | 'task_report'
  | 'attention'
  | 'brief'
  | 'cron'
  | 'self_reminder'
  | 'background_task'
  | 'peer';

export interface AgentHostTurnProvenance {
  readonly source: string;
  readonly sourceContext?: Readonly<Record<string, unknown>>;
  readonly routingFingerprint: string;
}

export type TurnOutputContract =
  | { readonly type: 'json_object' }
  | {
      readonly type: 'json_schema';
      readonly schema: Readonly<Record<string, unknown>>;
    };

export interface AgentHostExecutionRequest {
  readonly immediateSendBatch?: {
    readonly id: string;
    readonly members: readonly {
      readonly input: AgentHostQueuedUserInput;
      readonly genuineUserQueryText: string;
      readonly userMessageId: UserMessageId;
      readonly messageKey: string;
      readonly createdAt: number;
      readonly provenance: AgentHostTurnProvenance;
    }[];
  };
  readonly input: AgentHostUserInput;
  readonly outputContract?: TurnOutputContract;
  /** Advisory Unix-ms deadline from the process-local cancellation owner. */
  readonly executionDeadlineAtMs?: number;
  readonly genuineUserQueryText: string;
  readonly inputSafetyDecision?: InputSafetyDecision;
  /** Set only for a committed, visible user query; hidden continuations skip input review. */
  readonly requiresInputReview?: boolean;
  readonly provenance: AgentHostTurnProvenance;
  readonly clientRequestId?: string;
  readonly userMessageId?: UserMessageId;
  /** Original id on a queued item when a redelivery uses a new clientRequestId. */
  readonly queuedClientRequestId?: string;
  readonly queueItemIds?: readonly string[];
  readonly clientIntent?: string;
  /** Re-enter the current canonical agent loop without appending another user message. */
  readonly executionMode?: 'continuation';
  /**
   * The continuation was admitted while the previous Turn was a runtime
   * failure, so its history tail may still carry a stale user-wait marker.
   */
  readonly continuationAfterFailedTurn?: true;
  /** Where a continuation re-enters; requires `executionMode: 'continuation'`. Omitted means `tail`. */
  readonly continuation?: {
    readonly resumeFrom: AgentHostResumeFrom;
    /**
     * Only with `tail`: the run before this one stopped without settling
     * (drained or dead), so tool calls it left without a result get an
     * "interrupted, outcome unknown" error result instead of being dropped
     * with their assistant or run again.
     */
    readonly interruptedToolCalls?: true;
    /**
     * Only with `interruptedToolCalls`: history ends with the summary an
     * in-Turn compaction of the interrupted Turn wrote (the Host checked the
     * summary's durable turn id), so the run re-enters there and samples from
     * the summary as that Turn was about to. Any other summary tail is a
     * finished compaction and stays non-continuable.
     */
    readonly fromCompactionSummary?: true;
  };
}

/**
 * `tail` drops an assistant tail that did not end normally and samples again
 * (the user's "continue", recovery after a crash). `pending-tool-calls` keeps
 * the assistant tail and runs only its tool calls that have no result yet,
 * with their original `toolCallId`; it is meant for a run that yielded.
 */
export type AgentHostResumeFrom = 'tail' | 'pending-tool-calls';

export interface TurnRuntimeFactSource {
  /** Official Plugin id (`name@official`) whose Binding admits Computer Use; absent admits none. */
  readonly computerUsePluginId?: string;
  /** Only preflight for an eligible local conversation may request this non-persistent default. */
  resolveComputerUseDefault?(): Promise<'enabled' | 'disabled'>;
  /** Reads the saved selection without starting or probing the driver (used by manual compaction). */
  readComputerUseSelection?(input: { readonly sessionId: string }): Promise<boolean>;
  /** Saves an accepted explicit selection without probing the driver again. */
  persistComputerUseSelection?(input: { readonly sessionId: string }): Promise<boolean>;
  /** Durable, session-isolated selection; undefined preserves the current selection. */
  resolveComputerUseSelection?(input: {
    readonly sessionId: string;
    readonly selection?: boolean;
  }): Promise<boolean>;
  snapshot(): {
    readonly computerUseGloballyEnabled: boolean;
    readonly computerUseRequiresInteractiveTurn?: boolean;
    readonly interactiveDesktop?: boolean;
  };
}

export interface AgentExecutionSnapshot {
  readonly agentName: string;
  /**
   * Internal behaviour owner frozen for the whole Turn. For the primary family
   * `agentName` stays the persisted storage owner (`main` on upgraded
   * installs) while this field pins persona / profile / identity / config /
   * capability ceiling / skill policy to the canonical row. Absent for callers
   * that predate the split; consumers fall back to `agentName`.
   */
  readonly executionOwnerName?: string;
  /** Physical Agent resource owner; differs for migrated `main` -> `mavis` aliases. */
  readonly resourceAgentName?: string;
  readonly displayName?: string;
  readonly agentRole?: string;
  readonly agentConfigDir?: string;
  readonly persona?: string;
  readonly systemPrompt: string;
  /** The supplied system prompt already owns the common base layer. */
  readonly systemPromptIncludesBase?: boolean;
  readonly builtinCapabilities?: ResolvedAgentCapabilities;
  readonly builtinSkillNames?: readonly string[];
  readonly computerUseActive?: boolean;
  /**
   * Frozen by preflight: the grant path (`computer-use-grant-policy.ts`) this Turn's own user
   * message opens — `desktop` (typed in an MCode client with an explicit selection) or `channel`
   * (an IM direct message saying `@computer-use`, sender verified by the runtime). Only then may
   * a coordinator hand Computer Use on to a task it dispatches. Never derived from the Session's
   * saved selection or the conversation default.
   */
  readonly computerUseGrantSource?: 'desktop' | 'channel';
  readonly model?: Readonly<Record<string, unknown>>;
  readonly tools?: Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LocalAgentCapabilityCeiling {
  readonly personaEnabled: boolean;
  readonly tools?: readonly AgentBuiltinToolId[];
  readonly builtinTools?: readonly AgentBuiltinMcpToolId[];
  readonly skills?: readonly AgentBuiltinSkillId[];
  readonly features: Readonly<{
    mavis: boolean;
    delegation: boolean;
    webSearch: boolean;
  }>;
}

export interface LocalAgentExecutionProfile {
  readonly excludeAgentResources?: boolean;
  readonly skipAgentResolution?: boolean;
  readonly expectedAgentInstanceId?: string;
  readonly requestRef: string;
  readonly resourceReadRef: string;
  readonly exactOwnerName: string;
  readonly canonicalViewName: string;
  readonly resolvedAgentName: string;
  readonly agentRole: string;
  readonly creationSource: 'manual' | 'auto' | 'builtin';
  readonly surface: 'interactive' | 'task-child' | 'cli';
  /** Session-derived task classification; authorization requires separate host-owned provenance. */
  readonly taskExecutionMode?: 'foreground' | 'background' | 'team';
  readonly memoryReadAgentNames: readonly string[];
  readonly persona?: string;
  /** Canonical Agent-owned prompt, before Runtime shared/surface layers. */
  readonly agentSystemPrompt?: string;
  readonly promptMetadata?: Readonly<Record<string, unknown>>;
  readonly corePrompt: string;
  readonly surfacePrompt: string;
  /** Raw canonical selectors; ready-runtime inventory still forms the upper bound. */
  readonly configSelection?: LocalAgentConfigurationSelection;
  readonly capabilityCeiling: LocalAgentCapabilityCeiling;
  /** Bundled coordinator capabilities; honoured only with a trusted built-in owner. */
  readonly coordination?: AgentCoordinationConfig;
  readonly provenance: Readonly<{
    source: 'builtin' | 'custom' | 'legacy-read-through';
    assetAgentName: string;
    locale: string;
    appMode?: 'coding' | 'work';
    promptChannel?: 'online' | 'internal';
  }>;
}

export interface LocalAgentConfigurationSelection {
  readonly model?: string;
  readonly effort?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly mcpServers?: readonly string[];
  /** Skills preloaded on the Session's first Turn; they do not limit Skills. */
  readonly skills?: readonly string[];
  /** Diagnostics only: set on profiles rendered from a Task snapshot. */
  readonly frozenSelectorVersion?: 2 | 'legacy';
}

export interface AgentExecutionSource<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  getExecutionSnapshot(
    agentName: string,
    context?: {
      readonly sessionId?: string;
      readonly appMode?: SessionContext['appMode'];
      /** Task snapshots must not consume mutable Custom-Agent files. */
      readonly sessionKind?: SessionContext['sessionKind'];
    },
  ): Promise<TAgent | undefined>;
}

export const CONTEXT_USAGE_PROMPT_KINDS = ['MEMORY', 'SKILLS', 'OTHER'] as const;

export interface ContextUsagePromptRange {
  readonly kind: (typeof CONTEXT_USAGE_PROMPT_KINDS)[number];
  readonly startOffset: number;
  readonly endOffset: number;
}

/**
 * Provider credential of one resolved model. The Host hands it out per Turn or
 * compaction through `ModelAccess`; a preparation never carries it.
 */
export interface ModelCredential extends Pick<LLMModelConfig, 'apiKey' | 'headers' | 'fetch'> {
  /** Managed-login File API transport identity; absent for every BYOK route. */
  readonly fileApiGatewayAuth?: {
    readonly gatewayHeaders: Readonly<Record<string, string>>;
    readonly callerIdentityHash: string;
  };
}

/** Runner model resolved by the Host for one Turn, without its credential. */
export interface ResolvedModelConfig extends Omit<LLMModelConfig, keyof ModelCredential> {
  /** Final resolved ModelRef capability for OpenAI-compatible JSON object output. */
  readonly supportsJsonObjectOutput?: boolean;
  /** Provider-specific payload fields that preserve explicit Thinking Off on the wire. */
  readonly thinkingRequestPatch?: Readonly<Record<string, unknown>>;
  /** True only for the platform-owned Token Plan / Credits inference path. */
  readonly managedProvider?: boolean;
  /** Client byte budget for compaction estimates and final transformed JSON payload admission. */
  readonly maxRequestBodyBytes?: number;
}

/** The model every provider request of a Turn is built from. */
export type CredentialedModelConfig = ResolvedModelConfig & ModelCredential;

/** Resolved v2-owned AgentConfig and runner model; the credential comes through `ModelAccess`. */
export interface LocalTurnPreparation {
  /** Session shell resolved with the Environment prompt for this Turn. */
  readonly agentShell?: SessionContext['agentShell'];
  readonly agentConfig: Readonly<Record<string, unknown>>;
  readonly llm: ResolvedModelConfig;
  readonly outputRevisionInstruction?: string;
  /** Replaces the persisted retry fallback only for this model call. */
  readonly retryContinuationPrompt?: string;
  /** Project folders besides the Session cwd, read once with this Turn's System Prompt. */
  readonly additionalWorkspaceRoots?: readonly string[];
  /**
   * This Turn's advisor binding: the Session's advisor selection resolved and the advisor
   * tool is allowed for this Agent and surface. The tool is offered exactly when this is present.
   */
  readonly advisor?: ResolvedAdvisorModel;
  /**
   * The `<skill-availability-update>` reminder this Turn's skill catalog window planned
   * (normal Turns only); appended to the Turn's user prompt prefix.
   */
  readonly skillAvailabilityNotice?: string;
}

/** The advisor model group a selection resolves to for one Turn; recomputed every Turn. */
export interface ResolvedAdvisorModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly effort?: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  /**
   * Proactive mode (by steps): assistant steps between two reviews the runtime asks the advisor
   * for. The main model is then not offered the `advisor` tool.
   */
  readonly reviewEverySteps?: number;
  /**
   * Proactive mode (by time): wall-clock milliseconds between two reviews the runtime asks the
   * advisor for. The main model is then not offered the `advisor` tool.
   */
  readonly reviewIntervalMs?: number;
  /** Per-consultation timeout in milliseconds (`advisor.timeoutMs`). */
  readonly timeoutMs?: number;
}

/** A preparation after the harness added the credential of its model. */
export interface CredentialedTurnPreparation extends Omit<LocalTurnPreparation, 'llm'> {
  readonly llm: CredentialedModelConfig;
}

export interface LocalTurnPreparationInput<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly turnId: string;
  readonly request: AgentHostExecutionRequest;
  readonly session: SessionContext;
  readonly agent: TAgent;
  readonly history: CanonicalHistorySnapshot;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
}

/**
 * V2 conversation-preparation owner shared by AgentHost and later compaction /
 * title / context-debug callers.
 */
export interface LocalTurnPreparationSource<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  prepare(input: LocalTurnPreparationInput<TAgent>): Promise<LocalTurnPreparation>;
}

export interface ContextCompactionPreparationInput<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly turnId: string;
  readonly session: SessionContext;
  readonly agent: TAgent;
  readonly history: CanonicalHistorySnapshot;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
}

export interface ContextCompactionPreparationSource<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  prepareCompaction(
    input: ContextCompactionPreparationInput<TAgent>,
  ): Promise<LocalTurnPreparation>;
}

/** The kernel's view of the Host preparation: every model already carries its credential. */
export interface CredentialedPreparationSource<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  prepare(input: LocalTurnPreparationInput<TAgent>): Promise<CredentialedTurnPreparation>;
  prepareCompaction(
    input: ContextCompactionPreparationInput<TAgent>,
  ): Promise<CredentialedTurnPreparation>;
}

export interface LocalPromptSkillReader {
  listRuntimeSkills(scope: LocalPromptSkillScope): Promise<{
    readonly skills: readonly LocalPromptSkill[];
  }>;
  /** The live entries `<available_skills>` would list; the skill catalog window renders them. */
  listCatalogEntries(
    scope: LocalPromptSkillScope,
  ): Promise<readonly LocalPromptSkillCatalogEntry[]>;
}

export interface LocalPromptSkillCatalogEntry {
  readonly name: string;
  readonly description: string;
  readonly builtin: boolean;
}

export interface LocalPromptSkillScope {
  readonly excludeAgentResources?: boolean;
  readonly skipAgentResolution?: boolean;
  readonly expectedAgentInstanceId?: string;
  readonly agentName: string;
  readonly workspaceDir: string;
  readonly builtinSkillNames?: readonly string[];
  readonly computerUseActive?: boolean;
  /** Host-owned MiniApp Tool availability for this exact execution surface. */
  readonly miniappAvailable?: boolean;
  /** Rendered Agent surface; lets capability owners offer surface-bound Skills. */
  readonly surface?: 'interactive' | 'task-child' | 'cli';
  readonly pptPreviewAvailable?: boolean;
  /** Desktop plugin discovery tools are exposed for this local conversation surface. */
  readonly pluginRecommendationAvailable?: boolean;
  /** An Electron-only adapter registered this Turn's desktop namespace tools. */
  readonly desktopManageAvailable?: boolean;
  /** The Cron adapter registered this Turn's scheduled-task tools. */
  readonly cronToolsAvailable?: boolean;
  /** The memory tools are registered for this Turn. */
  readonly memoryToolsAvailable?: boolean;
  /** The GenUI `show_widget` tool is registered for this Turn. */
  readonly genUiToolsAvailable?: boolean;
  /** Supplied by the V2 Agent owner; gates the catalog by the rendered ceiling. */
  readonly agentPolicy?: {
    readonly canonicalRole: string;
    readonly builtinAgent: boolean;
    /** Trusted built-in coordinator (Bunny); gates the Skills its own tools replaced. */
    readonly coordinator?: boolean;
    readonly capabilities: ResolvedAgentCapabilities;
  };
}

export interface LocalPromptSkill {
  readonly name: string;
  readonly description?: string;
  readonly sourceType?: number;
  /** Availability is already decided by a capability owner, outside standalone Skill selectors. */
  readonly selectionScope?: 'capability-owned';
}
