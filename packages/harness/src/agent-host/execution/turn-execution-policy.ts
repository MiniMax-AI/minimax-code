import type {
  LLMModelConfig,
  PiBeforeLlmCallHookInput,
  PiEventWriter,
  PiTurnHooks,
  PiTurnTiming,
  RunTurnInput,
  UserMessageInput,
} from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool, ToolExecutionContext } from '@mavis/agent-core/tools';

import { readTrustedAgentCoordination } from '../assembly/local-turn-tool-catalog-source.js';
import { AgentHostDependencyUnavailableError } from '../empty-dependencies.js';
import { settlesInterruptedToolCalls } from '../history/continuation-history.js';
import type { HistoryReconcileIntent } from '../history/contracts.js';
import type { AgentExecutionSnapshot } from '../preparation/contracts.js';
import { isUserTypedTurn } from '../preparation/turn-wake-reasons.js';
import type {
  AgentHostCommittedFacts,
  AgentHostFileChangeObservation,
  AgentHostSavedPtcScript,
  AgentHostTurnOutcome,
  LocalTurnExecutionInput,
  LocalTurnOutputTokenCapResolver,
} from '../runner/contracts.js';
import type {
  LocalRuntimeTurnExecutorOptions,
  LocalRuntimeTurnRunnerInput,
  LocalRuntimeTurnRunnerResult,
  LocalTurnHookMergeOptions,
  ProductRequestTurn,
} from './contracts.js';
import { createControlledToolHooks } from './plugin-hook-tool-lifecycle.js';
import type { ContextTaskReads } from './task-output-read.js';
import { createContinuationControl, userSteeringToolContext } from './user-input-control.js';

type PiAgentMessage = NonNullable<RunTurnInput['history']>[number];

export function hostOutputTokenCap<TAgent extends AgentExecutionSnapshot>(
  resolver: LocalTurnOutputTokenCapResolver | undefined,
  input: LocalTurnExecutionInput<TAgent>,
): {
  readonly hostMaxOutputTokens?: number;
  readonly resolveHostMaxOutputTokens?: () => number | undefined;
} {
  const context = {
    ...(input.assemblyContext.turnIntent ? { turnIntent: input.assemblyContext.turnIntent } : {}),
  };
  const cap = resolver?.resolveOutputTokenCap(context);
  return cap === undefined
    ? {}
    : {
        hostMaxOutputTokens: cap,
        // A budgeted owner disappearing mid-turn must not remove its constraint.
        resolveHostMaxOutputTokens: () => resolver?.resolveOutputTokenCap(context) ?? 0,
      };
}

/** A product host's content review switches; only the TUI narrows review, and only by region. */
export interface ModelOutputReviewPolicy {
  readonly tuiProductPolicy?: true;
  readonly contentReviewEnabled?: boolean;
}

/**
 * Whether a model's traffic goes to content review: managed models only, narrowed by the product
 * policy. It decides a Turn's input and output review, and the advisor's input and advice review
 * by the advisor's own model. Prompt suggestions and archive titles still apply their own
 * managed-only check.
 */
export function isModelOutputReviewed(
  managedProvider: boolean,
  policy: Pick<ModelOutputReviewPolicy, 'contentReviewEnabled'> & {
    readonly tuiProductPolicy?: boolean;
  },
): boolean {
  return (
    managedProvider && !(policy.tuiProductPolicy === true && policy.contentReviewEnabled === false)
  );
}

export function contentReviewOptions<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  options: Pick<
    LocalRuntimeTurnExecutorOptions<TAgent, ToolExecutionContext>,
    'cliProductPolicy' | 'tuiProductPolicy' | 'contentReviewEnabled'
  >,
): { contentReviewRequired?: boolean; streamUnreviewedOutput?: boolean } {
  const reviewed = isModelOutputReviewed(input.preparation.llm.managedProvider === true, options);
  if (options.tuiProductPolicy === true) {
    return {
      contentReviewRequired: reviewed,
      ...(reviewed ? {} : { streamUnreviewedOutput: true }),
    };
  }
  if (options.cliProductPolicy === true) return { contentReviewRequired: reviewed };
  // Desktop：BYOK（含自定义 Provider、Codex OAuth）不送 MiniMax 内容审核，输出直接流式下发；
  // 托管模型保持原有审核归属。
  return reviewed ? {} : { contentReviewRequired: false, streamUnreviewedOutput: true };
}

/**
 * Retry options, plus the request barrier and step stop of a Turn its owner
 * accounts in logical requests (Goal main execution).
 */
export async function requestControlledRunOptions<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(
  input: LocalTurnExecutionInput<TAgent>,
  options: Pick<
    LocalRuntimeTurnExecutorOptions<TAgent, TContext>,
    'resolveLlmRetry' | 'resolveTurnRequestControl' | 'resolveTurnUsageRecorder'
  >,
): Promise<Pick<RunTurnInput, 'llmRetry' | 'shouldStopAfterTurn' | 'isWorkClosed'>> {
  const turn = { sessionId: input.lease.sessionId, turnId: input.lease.turnId };
  const usageRecorder = options.resolveTurnUsageRecorder?.(turn);
  const llmRetry = {
    ...(await resolveLlmRetryOptions(input, options)),
    ...(usageRecorder ? { usageRecorder } : {}),
  };
  const control = options.resolveTurnRequestControl?.(turn);
  if (!control) return { llmRetry };
  return {
    llmRetry: { ...llmRetry, requestLifecycle: control.requestLifecycle },
    shouldStopAfterTurn: control.shouldStopAfterStep,
    isWorkClosed: control.isWorkClosed,
  };
}

async function resolveLlmRetryOptions<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(
  input: LocalTurnExecutionInput<TAgent>,
  options: Pick<LocalRuntimeTurnExecutorOptions<TAgent, TContext>, 'resolveLlmRetry'>,
): Promise<NonNullable<RunTurnInput['llmRetry']>> {
  return (await options.resolveLlmRetry?.(input)) ?? {};
}

/** What the Turn observed in process; the Host confirms the candidates after commit. */
export interface TurnCommittedFactCandidates {
  readonly backgroundTaskReadCandidates: ReadonlySet<string>;
  readonly savedPtcScripts?: ReadonlyMap<string, AgentHostSavedPtcScript>;
  /** Rounds whose resumed-task reminder block reached this Turn's user message. */
  readonly resumedTaskReminderIds?: readonly string[];
}

const NO_SAVED_SCRIPTS: ReadonlyMap<string, AgentHostSavedPtcScript> = new Map();

/** `{ key: values }` for a non-empty list, and nothing at all for an empty one. */
function listFact<K extends string, V>(
  key: K,
  values: readonly V[],
): Record<K, readonly V[]> | undefined {
  return values.length === 0 ? undefined : ({ [key]: values } as Record<K, readonly V[]>);
}

export function attachCommittedFacts(
  outcome: AgentHostTurnOutcome,
  fileChangeObservation: AgentHostFileChangeObservation | undefined,
  candidates: TurnCommittedFactCandidates,
): AgentHostTurnOutcome {
  // Only a completed Turn whose history was not retracted durably carried its
  // reads and its reminder block, so only it may confirm them; the next Turn
  // announces or reads them again. A PTC safety stop (`safety-reconcile`)
  // completes the Turn but rewrites its run_code results to "PTC output was
  // withheld", so the child task_output bodies never stay in history either.
  const completed =
    outcome.status === 'completed' &&
    outcome.historyReconcile?.kind !== 'output-recall' &&
    outcome.historyReconcile?.kind !== 'safety-reconcile';
  const fragments: Partial<AgentHostCommittedFacts> = {
    ...(fileChangeObservation ? { fileChangeObservation } : {}),
    // Saved scripts are already on disk, so a failed or aborted Turn reports them too.
    ...listFact('savedPtcScripts', [...(candidates.savedPtcScripts ?? NO_SAVED_SCRIPTS).values()]),
    ...listFact(
      'backgroundTaskReadCandidates',
      completed ? [...candidates.backgroundTaskReadCandidates] : [],
    ),
    ...listFact(
      'resumedTaskReminderIds',
      completed ? [...new Set(candidates.resumedTaskReminderIds ?? [])] : [],
    ),
  };
  if (Object.keys(fragments).length === 0) return outcome;
  return { ...outcome, committedFacts: { ...outcome.committedFacts, ...fragments } };
}

export function attachWaitingForUser(
  outcome: AgentHostTurnOutcome,
  waitingForUser: boolean,
): AgentHostTurnOutcome {
  return waitingForUser && outcome.status === 'completed'
    ? { ...outcome, waitingForUser: true }
    : outcome;
}

/**
 * Maps the neutral runner's optional reconcile signal onto a host reconcile
 * intent. The concrete detection lives in the v2 native runner adapter; the
 * host only normalizes the approved partial content to a string.
 */
export function reconcileIntent(
  result: LocalRuntimeTurnRunnerResult | void,
): HistoryReconcileIntent | undefined {
  const signal = result?.reconcile;
  if (!signal) return undefined;
  switch (signal.kind) {
    case 'output-recall':
      return {
        kind: 'output-recall',
        source: signal.source,
        variant: signal.variant,
        ...slowNetworkReadField(signal),
      };
    case 'network-reconcile':
      return {
        kind: 'network-reconcile',
        approvedContent: signal.approvedContent ?? '',
        ...slowNetworkReadField(signal),
      };
    case 'safety-reconcile':
      return { kind: 'safety-reconcile', approvedContent: signal.approvedContent };
    case 'abort-reconcile':
      return { kind: 'abort-reconcile', approvedContent: signal.approvedContent ?? '' };
    case 'reply-reconcile':
      return { kind: 'reply-reconcile' };
    default:
      return undefined;
  }
}

function slowNetworkReadField(signal: { readonly slowNetworkRead?: true }): {
  readonly slowNetworkRead?: true;
} {
  return signal.slowNetworkRead ? { slowNetworkRead: true } : {};
}

/**
 * 本轮的触发输入全部由用户在本机给出时告诉 runner；网关模式下输出被打回、撤完什么都不剩时，
 * 只有这样的轮次才整轮撤回。
 */
export function userTypedTurnField(input: Pick<LocalTurnExecutionInput, 'request'>): {
  readonly userTypedTurn?: true;
} {
  return isUserTypedTurn(input.request) ? { userTypedTurn: true } : {};
}

export function continuationRunMode(input: Pick<LocalTurnExecutionInput, 'request' | 'history'>): {
  readonly startMode?: 'continue' | 'resume-tool-calls' | 'settle-interrupted-tool-calls';
} {
  if (input.request.executionMode !== 'continuation') return {};
  if (input.request.continuation?.resumeFrom === 'pending-tool-calls') {
    return { startMode: 'resume-tool-calls' };
  }
  return settlesInterruptedToolCalls(input.request, input.history.messages)
    ? { startMode: 'settle-interrupted-tool-calls' }
    : { startMode: 'continue' };
}

/** Yield wiring the runner forwards to Pi; absent unless the run can yield. */
export function turnYieldRunOptions(
  input: Pick<LocalTurnExecutionInput, 'isYieldStopped' | 'resumeAssistantMessageId'>,
): Pick<LocalTurnExecutionInput, 'isYieldStopped' | 'resumeAssistantMessageId'> {
  return {
    ...(input.isYieldStopped ? { isYieldStopped: input.isYieldStopped } : {}),
    ...(input.resumeAssistantMessageId
      ? { resumeAssistantMessageId: input.resumeAssistantMessageId }
      : {}),
  };
}

export function providerHistory(
  input: Pick<LocalTurnExecutionInput, 'history' | 'runnerHistory'>,
): readonly unknown[] {
  return (input.runnerHistory ?? input.history).messages;
}

async function ackCommittedToolResultTailClaims(
  messages: readonly PiAgentMessage[],
  pendingClaims: Set<string>,
  input: Pick<LocalTurnExecutionInput, 'control'>,
): Promise<void> {
  for (const message of messages) {
    if (message.role !== 'toolResult' || !pendingClaims.has(message.toolCallId)) continue;
    await input.control.ackToolResultTail(message.toolCallId);
    pendingClaims.delete(message.toolCallId);
  }
}

/** The first `beforeLlmCall` hook input of a Turn, before any provider request is built. */
export function createInitialHookInput(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly signal: AbortSignal;
  readonly llm: LLMModelConfig;
  readonly canonicalMessages: PiAgentMessage[];
  readonly systemPrompt: string;
  readonly tools: readonly RuntimeTool[];
  readonly eventWriter: PiEventWriter;
}): PiBeforeLlmCallHookInput {
  const { llm } = input;
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    phase: 'initial',
    messages: input.canonicalMessages,
    canonicalMessages: input.canonicalMessages,
    model: llm.model,
    ...(llm.apiKey === undefined ? {} : { apiKey: llm.apiKey }),
    ...(llm.headers === undefined ? {} : { headers: llm.headers }),
    ...(llm.maxTokens === undefined ? {} : { maxTokens: llm.maxTokens }),
    ...(llm.maxSerializedInputBytes === undefined
      ? {}
      : { maxSerializedInputBytes: llm.maxSerializedInputBytes }),
    systemPrompt: input.systemPrompt,
    tools: input.tools.map((tool) => ({
      name: tool.def.name,
      description: tool.def.description,
      parameters: tool.def.schema,
    })),
    thinkingLevel: llm.thinkingLevel ?? 'off',
    signal: input.signal,
    eventWriter: input.eventWriter,
  };
}

/** Ends the `preparing` stage right before the runner takes the turn. */
export function preparedTurnTiming(
  timing: PiTurnTiming | undefined,
  nowMs: () => number = Date.now,
): { readonly turnTiming?: PiTurnTiming } {
  return timing ? { turnTiming: { ...timing, preparedAtMs: nowMs() } } : {};
}

export function describeUnknownError(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return 'unknown error';
  }
}

export function withoutInitialHistoryMessages<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
): LocalTurnExecutionInput<TAgent> {
  if (!input.history && !input.runnerHistory) return input;
  const copy = {
    ...input,
    ...(input.history
      ? {
          history: {
            revision: input.history.revision,
            messages: [],
            ...(input.history.identityVector
              ? { identityVector: input.history.identityVector }
              : {}),
          },
        }
      : {}),
  };
  Reflect.deleteProperty(copy, 'runnerHistory');
  return copy;
}

/** The Turn facts a product request hook gets (`ProductRequestTurn` without the admission). */
export function productRequestTurn<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  isWorkClosed: (() => Promise<boolean>) | undefined,
): Omit<ProductRequestTurn, 'canAppend'> {
  return {
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    signal: input.lease.signal,
    ...(input.preparation.advisor ? { advisor: input.preparation.advisor } : {}),
    ...userSteeringToolContext(input.control),
    ...(isWorkClosed ? { isWorkClosed } : {}),
  };
}

export function isTurnUserMessage(message: PiAgentMessage, userMessage: UserMessageInput): boolean {
  if (message.role !== 'user') return false;
  const [first] = Array.isArray(message.content) ? message.content : [];
  return first?.type === 'text' && first.text === userMessage.text;
}

export function toRunnerLlmConfig(
  prepared: LocalTurnExecutionInput<AgentExecutionSnapshot>['preparation']['llm'],
): LLMModelConfig {
  const { maxRequestBodyBytes, ...preparedLlm } = prepared;
  return {
    ...preparedLlm,
    ...(maxRequestBodyBytes === undefined ? {} : { maxSerializedInputBytes: maxRequestBodyBytes }),
  };
}

/** The Turn registry the event bridge fills for post-commit observers; absent in older callers. */
export function toolCallContentOption(
  input: LocalTurnExecutionInput,
): Pick<LocalRuntimeTurnRunnerInput, 'toolCallContent'> {
  return input.toolCallContent ? { toolCallContent: input.toolCallContent } : {};
}

export function continuationLeaseOf(input: LocalTurnExecutionInput): {
  continuationLeaseId?: string;
} {
  return input.request.executionMode === 'continuation' && input.isYieldStopped
    ? { continuationLeaseId: input.lease.leaseId }
    : {};
}

/**
 * Assembly plus host LLM-call hooks, kept in their own function so `mergeTurnHooks`
 * stays under the complexity limit. Both arrays keep the order they had inline.
 */
function mergeLlmCallHooks<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(
  options: LocalTurnHookMergeOptions<TAgent, TContext>,
): Pick<PiTurnHooks, 'beforeLlmCallHook' | 'afterLlmCallHook' | 'onLlmCallPreparedHook'> {
  const assemblyHooks = options.input.assembly.hooks;
  const mainRequestObserver = options.input.mainRequestObserver;
  const productPrepared = options.productOnLlmCallPreparedHooks;
  const hasPreparedOverride = Boolean(mainRequestObserver) || (productPrepared?.length ?? 0) > 0;
  return {
    beforeLlmCallHook: [
      ...(assemblyHooks.beforeLlmCallHook ?? []),
      ...options.hostBeforeLlmCallHooks,
    ],
    // Host observers first: a later hook that rejects the response cannot hide that it arrived.
    // Product response hooks last: they may consult a model before the Turn goes on (the
    // proactive advisor's review before delivery), so they run only on a response every other
    // hook kept. A retry ends the chain before them.
    afterLlmCallHook: [
      ...options.hostAfterLlmCallHooks,
      ...(assemblyHooks.afterLlmCallHook ?? []),
      ...options.productAfterLlmCallHooks,
    ],
    ...(hasPreparedOverride
      ? {
          onLlmCallPreparedHook: [
            ...(assemblyHooks.onLlmCallPreparedHook ?? []),
            ...(productPrepared ?? []),
            ...(mainRequestObserver ? [mainRequestObserver] : []),
          ],
        }
      : {}),
  };
}

export function mergeTurnHooks<
  TAgent extends AgentExecutionSnapshot,
  TContext extends ToolExecutionContext,
>(options: LocalTurnHookMergeOptions<TAgent, TContext>): PiTurnHooks {
  const {
    input,
    toolResolution,
    pendingToolResultTailClaims,
    readTaskOutputTaskIds,
    contextTaskReads,
    savedPtcScripts,
    ptcObserver,
    toolsDisabled,
    toolSafetyGuard,
    toolPolicyGuard,
    finalizeToolResultForHistory,
    ptcFactCollector,
    reportCommittedHistory,
  } = options;
  // The same trusted declaration the tool context carries, so a coordinator's
  // legacy mavis call reads one refusal everywhere.
  const coordination = readTrustedAgentCoordination(input.preparation.agentConfig);
  const toolHooks = createControlledToolHooks({
    input,
    effectiveTurnTools: options.effectiveTurnTools,
    pluginHookCoordinator: options.pluginHookCoordinator,
    permissionGuard: toolResolution.permissionGuard,
    ...(coordination ? { coordination } : {}),
    pendingToolResultTailClaims,
    readTaskOutputTaskIds,
    ...(contextTaskReads ? { contextTaskReads } : {}),
    savedPtcScripts,
    ptcObserver,
    toolsDisabled,
    toolSafetyGuard,
    toolPolicyGuard,
    finalizeToolResultForHistory,
    deferredExecutionReason: options.deferredExecutionReason,
    ...(ptcFactCollector ? { ptcFactCollector } : {}),
    toolContentReview: options.toolContentReview,
    ...(options.logger ? { logger: options.logger } : {}),
  });
  return {
    ...input.assembly.hooks,
    ...toolHooks,
    ...mergeLlmCallHooks(options),
    onHistoryChangedHook: [
      async (change) => {
        await input.onHistoryChanged(change);
        if (change.reason === 'messageDelta') {
          contextTaskReads?.onHistoryCommitted(change.messages);
        }
        reportCommittedHistory(change.messages);
        try {
          await input.pluginHookTranscriptWriter?.apply(change);
        } catch (error) {
          options.logger?.warn?.(
            { session_id: change.sessionId, turn_id: change.turnId, error },
            '[agent-host] plugin hook transcript projection failed; continuing committed turn',
          );
        }
        await ackCommittedToolResultTailClaims(change.messages, pendingToolResultTailClaims, input);
      },
      ...(input.assembly.hooks.onHistoryChangedHook ?? []),
      ...(options.productOnHistoryChangedHooks ?? []),
    ],
    onStepEndHook: input.assembly.hooks.onStepEndHook ?? [],
    ...mergeFailureHook(input),
  };
}

function mergeFailureHook<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
): Pick<PiTurnHooks, 'turnFailureHook'> {
  return {
    ...(input.turnFailureHook
      ? {
          turnFailureHook: [...(input.assembly.hooks.turnFailureHook ?? []), input.turnFailureHook],
        }
      : {}),
  };
}

export function outputAttemptRecallOption<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  contextTaskReads: ContextTaskReads,
  readTaskOutputTaskIds: Set<string>,
): { readonly recallOutputAttemptHistory: (attempt: number) => Promise<void> } {
  return {
    recallOutputAttemptHistory: async (attempt: number) => {
      if (!input.recallOutputAttemptHistory) {
        throw new AgentHostDependencyUnavailableError('history-retract-turn');
      }
      await input.recallOutputAttemptHistory(attempt);
      contextTaskReads.reset();
      readTaskOutputTaskIds.clear();
      input.rearmPrimaryUserMessageIdAfterOutputRecall();
    },
  };
}

export function reconcileSteeringOption(
  reconcileSteering: LocalRuntimeTurnExecutorOptions<
    AgentExecutionSnapshot,
    ToolExecutionContext
  >['reconcileSteering'],
  lease: Pick<LocalTurnExecutionInput['lease'], 'sessionId' | 'turnId'>,
  contextTaskReads: ContextTaskReads,
): Pick<Parameters<typeof createContinuationControl>[3], 'reconcileSteering'> {
  if (!reconcileSteering) return {};
  return {
    reconcileSteering: (message) =>
      reconcileSteering({
        sessionId: lease.sessionId,
        turnId: lease.turnId,
        message,
        seenTaskIds: contextTaskReads.seenTaskIds(),
      }),
  };
}

export function preparedMessageRunnerOptions(prepared: {
  readonly beforeUserMessages: NonNullable<LocalRuntimeTurnRunnerInput['beforeUserMessages']>;
  readonly continuationMessages: NonNullable<LocalRuntimeTurnRunnerInput['continuationMessages']>;
}): Pick<LocalRuntimeTurnRunnerInput, 'beforeUserMessages' | 'continuationMessages'> {
  return {
    ...(prepared.beforeUserMessages.length > 0
      ? { beforeUserMessages: prepared.beforeUserMessages }
      : {}),
    ...(prepared.continuationMessages.length > 0
      ? { continuationMessages: prepared.continuationMessages }
      : {}),
  };
}

export function preparedContextUsageRunnerOptions(prepared: {
  readonly contextUsagePromptRanges?: LocalRuntimeTurnRunnerInput['contextUsagePromptRanges'];
  readonly contextUsageRequiresProviderAnchor?: boolean;
}): Pick<
  LocalRuntimeTurnRunnerInput,
  'contextUsagePromptRanges' | 'contextUsageRequiresProviderAnchor'
> {
  return prepared.contextUsagePromptRanges !== undefined
    ? {
        contextUsagePromptRanges: prepared.contextUsagePromptRanges,
        contextUsageRequiresProviderAnchor: prepared.contextUsageRequiresProviderAnchor,
      }
    : {};
}
