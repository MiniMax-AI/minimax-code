import type {
  PiBeforeLlmCallHook,
  PiBeforeLlmCallHookDecision,
  PiBeforeLlmCallHookInput,
  PiBeforeLlmCallReplaceMetadata,
  PiTurnRunnerLogger,
} from '@mavis/agent-core/pi-turn-runner';
import {
  CONTEXT_USAGE_COMPONENT_KINDS,
  type ContextUsageComponent,
} from '@mavis/agent-core/protocol';

import type { AgentHostCompactionDependencies, AgentHostDependencies } from '../contracts.js';
import { hasComputerUseHistory } from '../runner/eval-reporter.js';
import type { AgentEventContext } from '../events/contracts.js';
import type { ContextCompactionHooks } from '../../compaction/host-contracts.js';
import type {
  CompletedContextCompaction,
  CompactionTokenUsage,
  ContextFootprintSource,
  CheckpointGenerationMetadata,
  CheckpointRequestShape,
  AutomaticContextCompactionInput,
  ContextCompactionLifecycleMetadata,
  ContextCompactionObservation,
  ContextCompactionObserver,
  ContextCompactionPhase,
  ContextCompactionResult,
  PostCompactionContextUsage,
  SegmentCompactionRoute,
  SegmentCompactionTurn,
} from './contracts.js';
import { SEGMENT_COMPACTION_TIMEOUT } from './contracts.js';
import {
  readBackgroundSegment,
  readSegmentCheckpointPlan,
  segmentPlanFields,
  timeSegmentCompactionWait,
} from './segment-checkpoint-plan.js';
import {
  copyCanonicalHistoryForPiCompatibility,
  validateCanonicalHistoryMessages,
} from '../history/canonical-history-validation.js';
import { captureSemanticSnapshot, detachJsonValue } from '../history/semantic-identity.js';
import { recordSharedPrefixFallbackBestEffort } from './checkpoint-request-shape.js';
import { modelKey } from './model/compaction-model-plan.js';
import {
  automaticAttemptInput,
  planAutomaticCompactionModel,
} from './model/automatic-compaction-model.js';
import { recordCheckpointAttemptBestEffort } from './diagnostics/checkpoint-attempt.js';
import { logCheckpointGeneratedBestEffort } from './diagnostics/checkpoint-generated.js';
import {
  compactionFailureCode,
  compactionFailureDisplay,
  logCompactionFailureBestEffort,
} from './diagnostics/compaction-failure.js';
import { recordHistoryRepairBestEffort } from './diagnostics/history-repair.js';
import {
  compactionTokenUsageMetadata,
  createCompactionTokenUsageAccumulator,
  persistedCompactionTokenUsage,
  readCompactionTokenUsage,
  rememberCompactionModelRole,
} from './token-usage.js';

export { createCompactionTokenUsageAccumulator, readCompactionTokenUsage } from './token-usage.js';
export { recordCheckpointAttemptBestEffort } from './diagnostics/checkpoint-attempt.js';
export { logCheckpointGeneratedBestEffort } from './diagnostics/checkpoint-generated.js';
export {
  compactionFailureCode,
  compactionFailureDisplay,
  logCompactionFailureBestEffort,
} from './diagnostics/compaction-failure.js';
export { recordHistoryRepairBestEffort } from './diagnostics/history-repair.js';

// Mark fire-and-forget deliveries as consumed without retaining a pending
// observer forever. `deliverObservation` catches both sync and async failures.
const nonAuthoritativeObservations = new WeakSet<Promise<void>>();

export class ContextCompactionResultValidationError extends Error {
  override readonly name = 'ContextCompactionResultValidationError';

  constructor(readonly field: string) {
    super(`Context compaction result ${field} is invalid.`);
  }
}

class AutomaticContextCompactionDeferredError extends Error {
  override readonly name = 'AutomaticContextCompactionDeferredError';
}

class AutomaticContextCompactionHookAbortError extends Error {
  override readonly name = 'AutomaticContextCompactionHookAbortError';
}

export type AgentHostCompactionHookDependencies = Pick<
  AgentHostCompactionDependencies,
  | 'automatic'
  | 'lifecycle'
  | 'observer'
  | 'metricsClient'
  | 'barrier'
  | 'usageAnchor'
  | 'compactionModel'
>;

export class ContextCompactionAttemptFactory {
  private namespace: string | undefined;
  private sequence = 0;

  create(context: AgentEventContext, leaseId: string, phase: ContextCompactionPhase): string {
    validateContextCompactionAttemptScope(context, leaseId, phase);
    this.namespace ??= createAttemptNamespace();
    return createContextCompactionAttemptId(this.namespace, ++this.sequence);
  }
}

/**
 * The default ladder's deadline when the segment profile handed over a
 * request it could not shrink in time; nothing left fails the Turn now.
 */
function fallbackDeadline(
  timeLimitMs: number | undefined,
): { readonly decision: PiBeforeLlmCallHookDecision } | { readonly deadline?: AbortSignal } {
  if (timeLimitMs === undefined) return {};
  if (timeLimitMs <= 0) return { decision: { type: 'abort', reason: SEGMENT_COMPACTION_TIMEOUT } };
  return { deadline: AbortSignal.timeout(timeLimitMs) };
}

interface AutomaticAttemptState {
  started: boolean;
  /** No display record for this attempt: start, card or failure. */
  quiet: boolean;
  checkpoint?: CheckpointGenerationMetadata;
}

/**
 * Segment (Bunny) profile decision before an LLM request: continue, replace the
 * history with a rebuilt segment, stop the request, or hand over to the default
 * ladder after a failed rebuild or for a repeated request the provider rejected
 * (`input.recovery`), with a deadline when the request must wait.
 */
async function decideSegmentCompaction(plan: {
  readonly turn: SegmentCompactionTurn;
  readonly input: Parameters<PiBeforeLlmCallHook>[0];
  readonly context: AgentEventContext;
  readonly attemptId: string;
  readonly barrier: AgentHostCompactionHookDependencies['barrier'];
  readonly startAttempt: () => Promise<void>;
  readonly sharedPrefixAllowed: boolean;
  readonly backgroundRoute: (() => SegmentCompactionRoute) | undefined;
  readonly onReplace: () => void;
  readonly attempt: AutomaticAttemptState;
}): Promise<
  { readonly decision: PiBeforeLlmCallHookDecision } | { readonly deadline?: AbortSignal }
> {
  const { input } = plan;
  const outcome = await plan.turn.beforeLlm(input, {
    onRebuildStarted: plan.startAttempt,
    // An emergency rebuild holds the history but is no compaction to show or admit.
    onEmergencyRebuildStarted: async () => {
      if (plan.attempt.started) return;
      await plan.barrier?.begin(plan.context.sessionId, plan.attemptId, plan.context.turnId);
      plan.attempt.started = true;
    },
    sharedPrefixAllowed: plan.sharedPrefixAllowed,
    ...(plan.backgroundRoute ? { backgroundRoute: plan.backgroundRoute } : {}),
  });
  if (outcome.kind === 'continue') return { decision: { type: 'continue' } };
  if (outcome.kind === 'fail') return { decision: { type: 'abort', reason: outcome.reason } };
  if (outcome.kind === 'default' && outcome.quiet) plan.attempt.quiet = true;
  if (outcome.kind === 'default') return fallbackDeadline(outcome.timeLimitMs);
  let result: ReturnType<typeof captureContextCompactionResult>;
  try {
    result = captureContextCompactionResult(outcome.commit.result, input.canonicalMessages.length);
    if (result.status !== 'completed') throw new ContextCompactionResultValidationError('status');
  } catch (error) {
    // A hidden rebuild is the Turn's recovery: sending the request unchanged
    // would only repeat the failure it recovers from.
    if (!outcome.commit.result.segment.hidden) throw error;
    const reason = `segment_rebuild_invalid:${describeUnknownError(error)}`;
    return { decision: { type: 'abort', reason } };
  }
  plan.onReplace();
  return {
    decision: {
      type: 'replaceMessages',
      messages: copyCanonicalHistoryForPiCompatibility(
        withCompactedComputerUseHistory(input.canonicalMessages, result.replacementMessages),
      ),
      metadata: createCompactionReplaceMetadata(result, input.phase, plan.attemptId),
      afterCommit: async () => {
        try {
          await outcome.commit.afterCommit();
        } catch {
          // Post-commit bookkeeping never fails the Turn.
        }
        return undefined;
      },
    },
  };
}

export function createAutomaticContextCompactionHook(
  dependencies: AgentHostCompactionHookDependencies,
  context: AgentEventContext,
  leaseId: string,
  options: {
    readonly maxSerializedInputBytes?: number;
    /** Host-selected checkpoint request shape for this Turn; absent means `isolated`. */
    readonly checkpointRequestShape?: CheckpointRequestShape;
    /** Whether the Turn's route is a managed one; only the compaction cache TTL reads it. */
    readonly turnManagedProvider?: boolean;
    /** The Host's request payload transform builder, handed to a dedicated model. */
    readonly buildRequestPayloadTransform?: AgentHostDependencies['buildRequestPayloadTransform'];
    readonly attempts?: ContextCompactionAttemptFactory;
    readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'error'> | undefined;
    /** Runs only after the automatic trigger matches, immediately before compaction starts. */
    readonly beforeCompaction?: () => Promise<
      boolean | { readonly abort: true; readonly reason: string }
    >;
    /**
     * Segment (Bunny) profile of this Turn. It decides first; the default
     * policy runs only when it falls back after a failed rebuild or hands it
     * the recovery of a rejected request.
     */
    readonly segmentTurn?: SegmentCompactionTurn;
    /** The model route this Turn hands to background segment compaction. */
    readonly segmentRoute?: () => SegmentCompactionRoute;
  } = {},
): PiBeforeLlmCallHook {
  const attempts = options.attempts ?? new ContextCompactionAttemptFactory();
  const trustedContext = captureSemanticSnapshot(context).value;
  const decide = async (
    input: PiBeforeLlmCallHookInput,
    wait: { started: boolean },
  ): Promise<PiBeforeLlmCallHookDecision> => {
    const attemptId = attempts.create(trustedContext, leaseId, input.phase);
    const attemptState: AutomaticAttemptState = { started: false, quiet: false };
    const providerTokenUsage = createCompactionTokenUsageAccumulator();
    // Checkpoint observers log the physical route key the request actually went to; the failure
    // log and failure card keep the configured key selected for this attempt (or the Turn's key
    // without a dedicated model), matching the manual path even when an OAuth provider runs it
    // under a different runtime key.
    let attemptModel = modelKey(input.model);
    let awaitingHistoryCommit = false;
    const startAttempt = async () => {
      if (attemptState.started) return;
      if (dependencies.barrier) {
        await dependencies.barrier.begin(
          trustedContext.sessionId,
          attemptId,
          trustedContext.turnId,
        );
      }
      const admission = await options.beforeCompaction?.();
      if (admission === false) throw new AutomaticContextCompactionDeferredError();
      if (typeof admission === 'object' && admission.abort) {
        throw new AutomaticContextCompactionHookAbortError(admission.reason);
      }
      attemptState.started = true;
      wait.started = true;
      observeCompactionBestEffort(dependencies.observer, {
        context: trustedContext,
        attemptId,
        status: 'started',
        reason: 'automatic',
        ...(attemptState.quiet ? { display: false as const } : {}),
      });
    };
    // Set when the request cannot be sent as it is and the default ladder has a deadline.
    let deadline: AbortSignal | undefined;
    try {
      const segment = options.segmentTurn
        ? await decideSegmentCompaction({
            turn: options.segmentTurn,
            input,
            context: trustedContext,
            attemptId,
            barrier: dependencies.barrier,
            startAttempt,
            sharedPrefixAllowed: options.checkpointRequestShape === 'shared_prefix',
            backgroundRoute: options.segmentRoute,
            onReplace: () => {
              awaitingHistoryCommit = true;
              // The rebuilt segment keeps the anchored reply in its tail, so until
              // the commit advances the history every later hook of this request
              // would measure it as the pre-rebuild total plus that tail.
              try {
                dependencies.usageAnchor?.advanceHistory(trustedContext.sessionId);
              } catch {
                // Process-local usage hints never change the replacement.
              }
            },
            attempt: attemptState,
          })
        : {};
      if ('decision' in segment) return segment.decision;
      deadline = segment.deadline;
      const automaticInput = automaticContextCompactionInput(input, options, deadline);
      const probe = dependencies.automatic.probeBeforeLlm?.(automaticInput);
      if (probe?.shouldStart === false) {
        return resolveAutomaticCompactionResult({
          dependencies,
          context: trustedContext,
          attemptId,
          input,
          messages: input.messages,
          result: { status: 'unchanged', reason: 'nothing-to-compact' },
        });
      }
      const messages = captureCompactionMessagesSnapshot(input.messages);
      const turnInput: AutomaticContextCompactionInput = { ...automaticInput, messages };
      // A segment (Bunny) Turn always compacts with the conversation model (spec 10.4): its
      // rebuild is a recovery of the request it is already sending, not a separate summary,
      // so the decision is not even made. Otherwise it is synchronous: the compactor must
      // still be reached before this hook's first await, so the borrowed History stays
      // detached, and only a configured dedicated model adds an await.
      const modelPlan = options.segmentTurn
        ? undefined
        : planAutomaticCompactionModel({
            dependencies,
            options,
            context: trustedContext,
            attemptId,
            phase: input.phase,
            turnModel: input.model,
            ...(input.cacheRetention === undefined ? {} : { cacheRetention: input.cacheRetention }),
            messages,
          });
      // One compaction, one attempt: a dedicated model that cannot finish it fails this
      // compaction rather than handing it to the conversation model. The input is resolved
      // without an await unless a dedicated binding has to be, so an install without one still
      // reaches its compactor before this hook's first await.
      const result = await runAutomaticCompactionAttempt({
        dependencies,
        options,
        context: trustedContext,
        attemptId,
        phase: input.phase,
        turnModel: input.model,
        compactionInput: automaticAttemptInput({
          dependencies,
          options,
          context: trustedContext,
          turnInput,
          plan: modelPlan,
          // Set before the binding is resolved, so a dedicated model that cannot be resolved
          // fails with the role of the model this compaction wanted.
          onModelSelected: (selectedModel) => {
            attemptModel = selectedModel;
            providerTokenUsage.setModelRole('dedicated');
          },
        }),
        attemptState,
        startAttempt,
        providerTokenUsage,
        messageCount: messages.length,
      });
      const decision = resolveAutomaticCompactionResult({
        dependencies,
        context: trustedContext,
        attemptId,
        input,
        messages,
        result,
      });
      awaitingHistoryCommit = decision.type === 'replaceMessages';
      // The metric labels the tokens with the model that sent them; the role never becomes part
      // of the replacement metadata the commit persists.
      if (decision.type === 'replaceMessages') {
        rememberCompactionModelRole(attemptId, providerTokenUsage.role());
      }
      return decision;
    } catch (error) {
      return await automaticCompactionFailure({
        error,
        dependencies,
        options,
        context: trustedContext,
        attemptId,
        phase: input.phase,
        thinkingLevel: input.thinkingLevel,
        attemptState,
        model: attemptModel,
        deadline,
        signal: input.signal,
        providerTokenUsage,
      });
    } finally {
      endAutomaticCompactionBarrier(
        dependencies.barrier,
        trustedContext,
        attemptId,
        awaitingHistoryCommit,
      );
    }
  };
  if (!options.segmentTurn) return (input) => decide(input, { started: false });
  // A segment (Bunny) Turn: how long the request was held for a compaction it had to wait for.
  return timeSegmentCompactionWait(dependencies.metricsClient, decide);
}

/**
 * One automatic checkpoint attempt on the model the decision picked, and nothing else: a
 * dedicated model that cannot finish it fails this compaction rather than handing it to the
 * Turn's model.
 */
async function runAutomaticCompactionAttempt(input: {
  readonly dependencies: AgentHostCompactionHookDependencies;
  readonly options: {
    readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'error'> | undefined;
  };
  readonly context: AgentEventContext;
  readonly attemptId: string;
  readonly phase: ContextCompactionPhase;
  readonly turnModel: AutomaticContextCompactionInput['model'];
  readonly compactionInput:
    | AutomaticContextCompactionInput
    | Promise<AutomaticContextCompactionInput>;
  readonly attemptState: AutomaticAttemptState;
  readonly startAttempt: () => Promise<void>;
  readonly providerTokenUsage: ReturnType<typeof createCompactionTokenUsageAccumulator>;
  readonly messageCount: number;
}): Promise<ContextCompactionResult> {
  // Resolved without an await unless a dedicated binding is still being prepared.
  const compactionInput = isThenable(input.compactionInput)
    ? await input.compactionInput
    : input.compactionInput;
  const requestedModel = compactionInput.checkpointModel?.model ?? input.turnModel;
  const requestModel = modelKey(requestedModel);
  return captureContextCompactionResult(
    await input.dependencies.automatic.compactBeforeLlm(
      compactionInput,
      automaticCompactionHooks({
        dependencies: input.dependencies,
        options: input.options,
        context: input.context,
        attemptId: input.attemptId,
        phase: input.phase,
        // The level the checkpoint request actually carries, which is the dedicated model's own
        // when one runs it.
        thinkingLevel: compactionInput.thinkingLevel,
        // The protocol of the model the checkpoint request actually went to.
        api: requestedModel.api,
        requestModel,
        attemptState: input.attemptState,
        startAttempt: input.startAttempt,
        providerTokenUsage: input.providerTokenUsage,
      }),
    ),
    input.messageCount,
  );
}

function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as Promise<T>).then === 'function';
}

/** The checkpoint observers of one automatic compaction; each is best effort. */
function automaticCompactionHooks(input: {
  readonly dependencies: AgentHostCompactionHookDependencies;
  readonly options: {
    readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'error'> | undefined;
  };
  readonly context: AgentEventContext;
  readonly attemptId: string;
  readonly phase: ContextCompactionPhase;
  readonly thinkingLevel: PiBeforeLlmCallHookInput['thinkingLevel'];
  readonly api: string;
  readonly requestModel: string;
  readonly attemptState: AutomaticAttemptState;
  readonly startAttempt: () => Promise<void>;
  readonly providerTokenUsage: ReturnType<typeof createCompactionTokenUsageAccumulator>;
}): ContextCompactionHooks {
  const { dependencies, options, context, attemptId, phase, requestModel } = input;
  const facts = {
    context,
    attemptId,
    phase,
    thinkingLevel: input.thinkingLevel,
  };
  return {
    onStarted: input.startAttempt,
    onCheckpointGenerated: (metadata) => {
      input.attemptState.checkpoint = logCheckpointGeneratedBestEffort(options.logger, {
        ...facts,
        checkpoint: metadata,
        model: requestModel,
      });
    },
    onCheckpointAttemptSettled: (metadata) => {
      recordCheckpointAttemptBestEffort(options.logger, dependencies.metricsClient, {
        ...facts,
        checkpoint: metadata,
        model: requestModel,
      });
    },
    onCheckpointSharedPrefixFallback: (reason) =>
      recordSharedPrefixFallbackBestEffort(options.logger, dependencies.metricsClient, {
        context,
        attemptId,
        phase,
        api: input.api,
        reason,
      }),
    onHistoryRepaired: (repair) =>
      recordHistoryRepairBestEffort(options.logger, dependencies.metricsClient, {
        context,
        attemptId,
        phase,
        repair,
      }),
    onProviderRequestSettled: (event) => input.providerTokenUsage.observe(event),
    getProviderTokenUsage: input.providerTokenUsage.snapshot,
  };
}

/**
 * What one failed automatic attempt decides. A PreCompact hook that deferred or stopped the
 * compaction, and a stop that arrived before the attempt started, are the caller's own
 * outcomes rather than failures; anything else fails open after the Host recorded it.
 */
async function automaticCompactionFailure(input: {
  readonly error: unknown;
  readonly dependencies: AgentHostCompactionHookDependencies;
  readonly options: {
    readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'error'> | undefined;
  };
  readonly context: AgentEventContext;
  readonly attemptId: string;
  readonly phase: ContextCompactionPhase;
  readonly thinkingLevel: PiBeforeLlmCallHookInput['thinkingLevel'];
  readonly attemptState: AutomaticAttemptState;
  /** The model this attempt's requests went to, or would have. */
  readonly model: string;
  readonly deadline: AbortSignal | undefined;
  readonly signal: AbortSignal | undefined;
  readonly providerTokenUsage: ReturnType<typeof createCompactionTokenUsageAccumulator>;
}): Promise<PiBeforeLlmCallHookDecision> {
  const { error, dependencies, options, context, attemptId, phase, attemptState } = input;
  if (error instanceof AutomaticContextCompactionDeferredError) {
    return { type: 'skip', reason: 'context_compaction_deferred_by_plugin_hook' };
  }
  if (error instanceof AutomaticContextCompactionHookAbortError) {
    return { type: 'abort', reason: error.message };
  }
  if (!attemptState.started && input.signal?.aborted) {
    return { type: 'skip', reason: 'context_compaction_aborted_before_start' };
  }
  const timedOut = ranOutOfTime(input.deadline, input.signal);
  const status = compactionFailureStatus(input.signal, attemptState.checkpoint);
  logCompactionFailureBestEffort(options.logger, {
    context,
    attemptId,
    phase,
    thinkingLevel: input.thinkingLevel,
    checkpoint: attemptState.checkpoint,
    model: input.model,
    error,
    aborted: status === 'aborted',
  });
  const failure = compactionFailureDisplay(error, input.model);
  const lifecycle = await captureFailure(() =>
    dependencies.lifecycle.failCommittedHistory({
      context,
      attemptId,
      error,
      ...(failure === undefined ? {} : { failure }),
      ...(attemptState.quiet ? { display: false as const } : {}),
    }),
  );
  observeCompactionBestEffort(dependencies.observer, {
    context,
    attemptId,
    status,
    reason: describeUnknownError(error),
    errorCode: compactionFailureCode(error, attemptState.checkpoint, status === 'aborted'),
    ...compactionTokenUsageMetadata(
      persistedCompactionTokenUsage(input.providerTokenUsage.snapshot()),
    ),
    // Which model billed the attempt travels beside the totals; a subscriber sees the totals alone.
    modelRole: input.providerTokenUsage.role(),
  });
  return failedCompactionDecision(timedOut, lifecycle.failed);
}

/** The default ladder ran past its deadline, not into the user's stop. */
/**
 * Matches `turn-commit-pipeline`'s JSON round-trip normalization so non-plain class
 * instances (e.g. an Error subclass placed into in-memory `toolResult.details`)
 * degrade to plain JSON objects instead of failing same-turn automatic compaction.
 */
const NON_PLAIN_SEMANTIC_MESSAGE =
  'Semantic identity values must contain only plain objects and arrays.';

function captureCompactionMessagesSnapshot<T>(messages: T): T {
  try {
    return captureSemanticSnapshot(messages).value;
  } catch (error) {
    if (!(error instanceof TypeError) || error.message !== NON_PLAIN_SEMANTIC_MESSAGE) {
      throw error;
    }
    return captureSemanticSnapshot(normalizeCompactionMessages(messages)).value;
  }
}

function normalizeCompactionMessages<T>(messages: T): T {
  try {
    return detachJsonValue(messages);
  } catch {
    throw new TypeError('Compaction messages must be JSON-serializable.');
  }
}

function ranOutOfTime(deadline: AbortSignal | undefined, signal: AbortSignal | undefined): boolean {
  return deadline?.aborted === true && signal?.aborted !== true;
}

function failedCompactionDecision(
  timedOut: boolean,
  recordFailed: boolean,
): PiBeforeLlmCallHookDecision {
  // A request over the input limit whose compaction ran out of time
  // cannot be sent; the Turn fails with a reason the Desktop explains.
  if (timedOut) return { type: 'abort', reason: SEGMENT_COMPACTION_TIMEOUT };
  // Automatic compaction is optional maintenance and always fails open:
  // the parent Turn continues with pre-compaction history to the payload
  // transform. Final byte admission runs there after Files API conversion;
  // a pre-transform footprint must not reject a compact file reference.
  // This also applies to POST_ADMISSION_FAILED.
  return {
    type: 'skip',
    reason: recordFailed ? 'context_compaction_failure_record_failed' : 'context_compaction_failed',
  };
}

function endAutomaticCompactionBarrier(
  barrier: AgentHostCompactionHookDependencies['barrier'],
  context: AgentEventContext,
  attemptId: string,
  awaitingHistoryCommit: boolean,
): void {
  if (!awaitingHistoryCommit) barrier?.end(context.sessionId, attemptId);
}

function automaticContextCompactionInput(
  input: PiBeforeLlmCallHookInput,
  options: {
    readonly maxSerializedInputBytes?: number;
    readonly checkpointRequestShape?: CheckpointRequestShape;
  },
  deadline?: AbortSignal,
): AutomaticContextCompactionInput {
  const { maxSerializedInputBytes, checkpointRequestShape } = options;
  const signal =
    deadline && input.signal
      ? AbortSignal.any([input.signal, deadline])
      : (deadline ?? input.signal);
  return {
    sessionId: input.sessionId,
    phase: input.phase,
    ...(input.recovery ? { recovery: input.recovery } : {}),
    messages: input.messages,
    model: input.model,
    ...(maxSerializedInputBytes === undefined ? {} : { maxSerializedInputBytes }),
    ...(checkpointRequestShape === 'shared_prefix' ? { checkpointRequestShape } : {}),
    streamFn: input.streamFn,
    apiKey: input.apiKey,
    headers: input.headers,
    maxTokens: input.maxTokens,
    cacheRetention: input.cacheRetention,
    payloadTransform: input.auxiliaryPayloadTransform ?? input.payloadTransform,
    systemPrompt: input.systemPrompt,
    tools: input.tools,
    thinkingLevel: input.thinkingLevel,
    signal,
  };
}

function compactionFailureStatus(
  signal: AbortSignal | undefined,
  checkpoint: CheckpointGenerationMetadata | undefined,
): 'aborted' | 'failed' {
  return signal?.aborted || checkpoint?.stopReason === 'aborted' ? 'aborted' : 'failed';
}

interface AutomaticCompactionResultPlan {
  readonly dependencies: AgentHostCompactionHookDependencies;
  readonly context: AgentEventContext;
  readonly attemptId: string;
  readonly input: PiBeforeLlmCallHookInput;
  readonly messages: PiBeforeLlmCallHookInput['messages'];
  readonly result: ContextCompactionResult;
}

function resolveAutomaticCompactionResult(
  plan: AutomaticCompactionResultPlan,
): PiBeforeLlmCallHookDecision {
  const { dependencies, context, attemptId, input, messages, result } = plan;
  if (result.status === 'unchanged') {
    observeCompactionBestEffort(dependencies.observer, {
      context,
      attemptId,
      status: 'unchanged',
      reason: result.reason,
    });
    return { type: 'continue' };
  }
  if (result.status === 'replaced') {
    observeCompactionBestEffort(dependencies.observer, {
      context,
      attemptId,
      status: 'unchanged',
      reason: result.reason,
    });
    return {
      type: 'replaceRequestMessages',
      messages: copyCanonicalHistoryForPiCompatibility(result.replacementMessages),
      reason: result.reason,
    };
  }
  return {
    type: 'replaceMessages',
    messages: copyCanonicalHistoryForPiCompatibility(
      withCompactedComputerUseHistory(messages, result.replacementMessages),
    ),
    metadata: createCompactionReplaceMetadata(result, input.phase, attemptId),
  };
}

/** Preserves the session-level Computer Use isolation marker across summary compactions. */
export function withCompactedComputerUseHistory<
  T extends {
    readonly role: string;
    readonly toolName?: string;
    readonly details?: unknown;
    readonly content?: unknown;
  },
>(
  previousMessages: readonly {
    readonly role: string;
    readonly toolName?: string;
    readonly details?: unknown;
    readonly content?: unknown;
  }[],
  replacementMessages: readonly T[],
): T[] {
  const cloned = [...replacementMessages];
  if (!hasComputerUseHistory(previousMessages) || hasComputerUseHistory(cloned)) return cloned;
  const summaryIndex = cloned.findIndex((msg) => msg.role === 'compactionSummary');
  const summary = summaryIndex >= 0 ? cloned[summaryIndex] : undefined;
  if (!summary) return cloned;
  cloned[summaryIndex] = { ...summary, computerUseHistory: true as const };
  return cloned;
}

export function captureContextCompactionResult(
  result: ContextCompactionResult,
  expectedMessagesBefore?: number,
): ContextCompactionResult {
  const snapshot = captureSemanticSnapshot(result).value;
  if (snapshot.status === 'unchanged') {
    if (snapshot.reason !== 'nothing-to-compact') {
      throw new ContextCompactionResultValidationError('reason');
    }
    return snapshot;
  }
  if (snapshot.status === 'replaced') {
    if (snapshot.reason !== 'internal-context-filter') {
      throw new ContextCompactionResultValidationError('reason');
    }
    const replacementId = normalizeIdentity(snapshot.replacementId, 'replacementId');
    const strategyVersion = normalizeIdentity(snapshot.strategyVersion, 'strategyVersion');
    validateReplacement(snapshot, expectedMessagesBefore);
    return captureSemanticSnapshot({
      ...snapshot,
      replacementId,
      strategyVersion,
    }).value;
  }
  if (snapshot.status !== 'completed') {
    throw new ContextCompactionResultValidationError('status');
  }
  const compactionId = normalizeIdentity(snapshot.compactionId, 'compactionId');
  const strategyVersion = normalizeIdentity(snapshot.strategyVersion, 'strategyVersion');
  validateCompletedCompaction(snapshot, expectedMessagesBefore);
  const { contextUsage: rawContextUsage, tokenUsage: rawTokenUsage, ...completed } = snapshot;
  const contextUsage = readPostCompactionContextUsage(rawContextUsage);
  const tokenUsage = readCompactionTokenUsage(rawTokenUsage);
  return captureSemanticSnapshot({
    ...completed,
    compactionId,
    strategyVersion,
    ...(contextUsage === undefined ? {} : { contextUsage }),
    ...compactionTokenUsageMetadata(tokenUsage),
  }).value;
}

function validateCompletedCompaction(
  snapshot: CompletedContextCompaction,
  expectedMessagesBefore: number | undefined,
): void {
  if (snapshot.method !== 'llm_checkpoint' && snapshot.method !== 'llm_segment_checkpoint') {
    throw new ContextCompactionResultValidationError('method');
  }
  if (typeof snapshot.summary !== 'string') {
    throw new ContextCompactionResultValidationError('summary');
  }
  validateHmidOverflowRecovery(snapshot);
  validateCompletedTokenUsage(snapshot);
  validateReplacement(snapshot, expectedMessagesBefore);
  if (snapshot.method === 'llm_segment_checkpoint') validateSegmentPlan(snapshot);
  validateCounts(snapshot, [
    'tokensBefore',
    'tokensAfter',
    'serializedBytesBefore',
    'serializedBytesAfter',
  ]);
}

function validateSegmentPlan(
  result: Extract<CompletedContextCompaction, { readonly method: 'llm_segment_checkpoint' }>,
): void {
  if (readSegmentCheckpointPlan(segmentPlanFields(result.segment), result.messagesAfter)) return;
  throw new ContextCompactionResultValidationError('segment');
}

function validateCompletedTokenUsage(snapshot: CompletedContextCompaction): void {
  if (
    Object.hasOwn(snapshot, 'tokenUsage') &&
    readCompactionTokenUsage(snapshot.tokenUsage) === undefined
  ) {
    throw new ContextCompactionResultValidationError('tokenUsage');
  }
}

function validateHmidOverflowRecovery(snapshot: CompletedContextCompaction): void {
  if (!Object.hasOwn(snapshot, 'hmidOverflowRecovered')) return;
  if (snapshot.hmidOverflowRecovered === true) return;
  throw new ContextCompactionResultValidationError('hmidOverflowRecovered');
}

export function createCompactionReplaceMetadata(
  result: CompletedContextCompaction,
  phase: ContextCompactionPhase,
  attemptId: string,
): PiBeforeLlmCallReplaceMetadata & {
  readonly compactionPhase: ContextCompactionPhase;
  readonly compactionAttemptId: string;
  readonly compactionMethod: ContextCompactionLifecycleMetadata['method'];
  readonly serializedBytesBefore: number;
  readonly serializedBytesAfter: number;
  readonly tokensBeforeSource?: ContextFootprintSource;
  readonly hmidOverflowRecovered?: true;
  /** Segment rebuilds only: each kept record's source index, -1 for a new host record. */
  readonly replacementSourceIndexes?: readonly number[];
  readonly contextUsage?: PostCompactionContextUsage;
  readonly tokenUsage?: CompactionTokenUsage;
  readonly segmentCoveredCount?: number;
  readonly segmentPrefixDigest?: string;
  readonly segmentExpectedId?: string | null;
  readonly segmentBackground?: true;
  readonly segmentHidden?: true;
} {
  const contextUsage = readPostCompactionContextUsage(result.contextUsage);
  // The replace metadata is persisted and reaches the Desktop; which model ran the checkpoint
  // is a log and metric fact, so it never becomes part of the conversation's record.
  const tokenUsage = persistedCompactionTokenUsage(readCompactionTokenUsage(result.tokenUsage));
  return captureSemanticSnapshot({
    compactionAttemptId: attemptId,
    replacementId: result.compactionId,
    strategyVersion: result.strategyVersion,
    compactionMethod: result.method,
    summary: '',
    compactedMessages: [],
    keptMessages: [],
    firstKeptIndex: 0,
    tokensBefore: result.tokensBefore,
    tokensAfter: result.tokensAfter,
    serializedBytesBefore: result.serializedBytesBefore,
    serializedBytesAfter: result.serializedBytesAfter,
    messagesBefore: result.messagesBefore,
    messagesAfter: result.messagesAfter,
    ...(result.tokensBeforeSource === undefined
      ? {}
      : { tokensBeforeSource: result.tokensBeforeSource }),
    compactionPhase: phase,
    ...(result.hmidOverflowRecovered ? { hmidOverflowRecovered: true as const } : {}),
    ...(result.method === 'llm_segment_checkpoint' ? segmentPlanFields(result.segment) : {}),
    ...(contextUsage === undefined ? {} : { contextUsage }),
    ...compactionTokenUsageMetadata(tokenUsage),
  }).value;
}

function validateReplacement(
  result: Extract<ContextCompactionResult, { readonly status: 'completed' | 'replaced' }>,
  expectedMessagesBefore: number | undefined,
): void {
  if (!Array.isArray(result.replacementMessages)) {
    throw new ContextCompactionResultValidationError('replacementMessages');
  }
  validateCanonicalHistoryMessages(result.replacementMessages);
  validateCounts(result, ['messagesBefore', 'messagesAfter']);
  if (
    (expectedMessagesBefore !== undefined && result.messagesBefore !== expectedMessagesBefore) ||
    result.messagesAfter !== result.replacementMessages.length
  ) {
    throw new ContextCompactionResultValidationError('messageCounts');
  }
}

function validateCounts(result: object, fields: readonly string[]): void {
  fields.forEach((field) => {
    const value = Reflect.get(result, field);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new ContextCompactionResultValidationError(field);
    }
  });
}

export function readCompactionLifecycleMetadata(
  value: unknown,
): ContextCompactionLifecycleMetadata | undefined {
  if (!isRecord(value)) return undefined;
  const attemptId = readCompactionAttemptId(value);
  const compactionId = readNonEmpty(value, 'replacementId');
  const strategyVersion = readNonEmpty(value, 'strategyVersion');
  const method = readCompactionMethod(Reflect.get(value, 'compactionMethod'));
  const phase = Reflect.get(value, 'compactionPhase');
  if (!attemptId || !compactionId || !strategyVersion || !method || !isCompactionPhase(phase)) {
    return undefined;
  }
  const counts = readCompactionLifecycleCounts(value);
  const contextUsage = readPostCompactionContextUsage(Reflect.get(value, 'contextUsage'));
  const tokenUsage = readCompactionTokenUsage(Reflect.get(value, 'tokenUsage'));
  if (!counts) return undefined;
  return Object.freeze({
    attemptId,
    compactionId,
    method,
    strategyVersion,
    phase,
    ...counts,
    ...tokensBeforeSourceMetadata(Reflect.get(value, 'tokensBeforeSource')),
    ...(Reflect.get(value, 'hmidOverflowRecovered') === true
      ? { hmidOverflowRecovered: true as const }
      : {}),
    ...(contextUsage === undefined ? {} : { contextUsage }),
    ...compactionTokenUsageMetadata(tokenUsage),
    ...readBackgroundSegment(value, method),
  });
}

function readCompactionLifecycleCounts(
  value: Readonly<Record<PropertyKey, unknown>>,
):
  | Pick<
      ContextCompactionLifecycleMetadata,
      | 'messagesBefore'
      | 'messagesAfter'
      | 'tokensBefore'
      | 'tokensAfter'
      | 'serializedBytesBefore'
      | 'serializedBytesAfter'
    >
  | undefined {
  const messagesBefore = readCount(value, 'messagesBefore');
  const messagesAfter = readCount(value, 'messagesAfter');
  const tokensBefore = readCount(value, 'tokensBefore');
  const tokensAfter = readCount(value, 'tokensAfter');
  const serializedBytesBefore = readCount(value, 'serializedBytesBefore');
  const serializedBytesAfter = readCount(value, 'serializedBytesAfter');
  return messagesBefore !== undefined &&
    messagesAfter !== undefined &&
    tokensBefore !== undefined &&
    tokensAfter !== undefined &&
    serializedBytesBefore !== undefined &&
    serializedBytesAfter !== undefined
    ? {
        messagesBefore,
        messagesAfter,
        tokensBefore,
        tokensAfter,
        serializedBytesBefore,
        serializedBytesAfter,
      }
    : undefined;
}

/** Anything else, including absence, reads as "unknown" rather than a guessed source. */
function readContextFootprintSource(value: unknown): ContextFootprintSource | undefined {
  return value === 'provider_anchor' || value === 'local_estimate' ? value : undefined;
}

/** Keeps the optional-field spread out of the lifecycle reader's complexity budget. */
function tokensBeforeSourceMetadata(value: unknown): {
  readonly tokensBeforeSource?: ContextFootprintSource;
} {
  const source = readContextFootprintSource(value);
  return source === undefined ? {} : { tokensBeforeSource: source };
}

function readCompactionMethod(
  value: unknown,
): ContextCompactionLifecycleMetadata['method'] | undefined {
  return value === 'llm_checkpoint' || value === 'llm_segment_checkpoint' ? value : undefined;
}

export function readPostCompactionContextUsage(
  value: unknown,
): PostCompactionContextUsage | undefined {
  if (!isRecord(value) || Reflect.get(value, 'totalCountSource') !== 'LOCAL_ESTIMATE') {
    return undefined;
  }
  const contextWindowTokens = readPositiveTokenEstimate(value, 'contextWindowTokens');
  const usedTokens = readTokenEstimate(value, 'usedTokens');
  const rawComponents = Reflect.get(value, 'components');
  if (
    contextWindowTokens === undefined ||
    usedTokens === undefined ||
    !Array.isArray(rawComponents) ||
    rawComponents.length !== CONTEXT_USAGE_COMPONENT_KINDS.length
  ) {
    return undefined;
  }
  const components = rawComponents.flatMap((component, index): ContextUsageComponent[] => {
    if (!isRecord(component)) return [];
    const expectedKind = CONTEXT_USAGE_COMPONENT_KINDS[index];
    const tokens = readTokenEstimate(component, 'tokens');
    return expectedKind !== undefined &&
      Reflect.get(component, 'kind') === expectedKind &&
      tokens !== undefined
      ? [{ kind: expectedKind, tokens }]
      : [];
  });
  if (
    components.length !== CONTEXT_USAGE_COMPONENT_KINDS.length ||
    !tokenEstimatesMatch(
      components.reduce((sum, component) => sum + component.tokens, 0),
      usedTokens,
    )
  ) {
    return undefined;
  }
  return {
    contextWindowTokens,
    usedTokens,
    totalCountSource: 'LOCAL_ESTIMATE',
    components,
  };
}

export function readCompactionAttemptId(value: unknown): string | undefined {
  return isRecord(value) ? readNonEmpty(value, 'compactionAttemptId') : undefined;
}

function createContextCompactionAttemptId(namespace: string, sequence: number): string {
  return JSON.stringify(['agent-host-context-compaction', namespace, sequence]);
}

function validateContextCompactionAttemptScope(
  context: AgentEventContext,
  leaseId: string,
  phase: ContextCompactionPhase,
): void {
  assertAttemptIdentity(context.sessionId);
  assertAttemptIdentity(context.turnId);
  assertAttemptIdentity(leaseId);
  assertAttemptSequence(context.turnSequence);
  if (!isCompactionPhase(phase)) {
    throw new ContextCompactionResultValidationError('attemptId');
  }
}

function assertAttemptIdentity(value: string): void {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ContextCompactionResultValidationError('attemptId');
  }
}

function assertAttemptSequence(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ContextCompactionResultValidationError('attemptId');
  }
}

function createAttemptNamespace(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (typeof randomUUID !== 'function') {
    throw new ContextCompactionResultValidationError('attemptId');
  }
  return Reflect.apply(randomUUID, globalThis.crypto, []);
}

export function observeCompactionBestEffort(
  observer: ContextCompactionObserver | undefined,
  fact: ContextCompactionObservation,
): void {
  if (!observer) return;
  try {
    const detached = captureSemanticSnapshot(fact).value;
    nonAuthoritativeObservations.add(deliverObservation(observer, detached));
  } catch {
    // Live/UI observation is explicitly outside the authoritative outcome.
  }
}

async function deliverObservation(
  observer: ContextCompactionObserver,
  fact: ContextCompactionObservation,
): Promise<void> {
  try {
    await observer.observe(fact);
  } catch {
    // Live/UI observation is explicitly outside the authoritative outcome.
  }
}

export function describeUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return String(error);
  } catch {
    return 'unknown error';
  }
}

type CapturedFailure =
  | { readonly failed: false }
  | { readonly failed: true; readonly error: unknown };

async function captureFailure(operation: () => Promise<void>): Promise<CapturedFailure> {
  try {
    await operation();
    return { failed: false };
  } catch (error) {
    return { failed: true, error };
  }
}

function normalizeIdentity(value: string, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ContextCompactionResultValidationError(field);
  }
  const normalized = value.trim();
  try {
    encodeURIComponent(normalized);
  } catch {
    throw new ContextCompactionResultValidationError(field);
  }
  return normalized;
}

function readNonEmpty(
  value: Readonly<Record<PropertyKey, unknown>>,
  key: string,
): string | undefined {
  const field = Reflect.get(value, key);
  return typeof field === 'string' && field.trim() ? field.trim() : undefined;
}

function readCount(value: Readonly<Record<PropertyKey, unknown>>, key: string): number | undefined {
  const field = Reflect.get(value, key);
  return typeof field === 'number' && Number.isSafeInteger(field) && field >= 0 ? field : undefined;
}

function readTokenEstimate(
  value: Readonly<Record<PropertyKey, unknown>>,
  key: string,
): number | undefined {
  const field = Reflect.get(value, key);
  return typeof field === 'number' && Number.isFinite(field) && field >= 0 ? field : undefined;
}

function readPositiveTokenEstimate(
  value: Readonly<Record<PropertyKey, unknown>>,
  key: string,
): number | undefined {
  const field = readTokenEstimate(value, key);
  return field !== undefined && field > 0 ? field : undefined;
}

function tokenEstimatesMatch(left: number, right: number): boolean {
  const tolerance =
    Number.EPSILON *
    Math.max(1, Math.abs(left), Math.abs(right)) *
    CONTEXT_USAGE_COMPONENT_KINDS.length;
  return Math.abs(left - right) <= tolerance;
}

function isCompactionPhase(value: unknown): value is ContextCompactionPhase {
  return value === 'initial' || value === 'iteration' || value === 'manual';
}

export function isRecord(value: unknown): value is Readonly<Record<PropertyKey, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
