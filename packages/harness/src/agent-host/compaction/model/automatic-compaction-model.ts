import type { PiBeforeLlmCallHookInput, PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';

import type { AgentHostCompactionDependencies, AgentHostDependencies } from '../../contracts.js';
import type { AgentEventContext } from '../../events/contracts.js';
import { lastModelRequestFacts } from '../../execution/turn-state-layer/turn-state.js';
import type {
  AutomaticContextCompactionInput,
  CheckpointRequestShape,
  CompactionModelBinding,
  ContextCompactionPhase,
} from '../contracts.js';
import {
  effectiveCheckpointModel,
  resolveCompactionModelBinding,
  selectCompactionModelPlan,
  smallerRequestBodyBytes,
  type CompactionModelSelectionPlan,
} from './compaction-model-plan.js';

/** The two facts the automatic model decision reads from the hook's dependencies. */
type AutomaticCompactionModelDependencies = Pick<
  AgentHostCompactionDependencies,
  'compactionModel' | 'metricsClient'
>;

/**
 * The dedicated model's own automatic-compaction input, or `undefined` when the Turn's model
 * takes this compaction. The decision itself is synchronous: an install with no dedicated
 * model configured never gains an await before its compactor is reached.
 */
export function planAutomaticCompactionModel(input: {
  readonly dependencies: AutomaticCompactionModelDependencies;
  readonly options: {
    readonly checkpointRequestShape?: CheckpointRequestShape;
    readonly turnManagedProvider?: boolean;
    readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'error'> | undefined;
  };
  readonly context: AgentEventContext;
  readonly attemptId: string;
  readonly phase: ContextCompactionPhase;
  readonly turnModel: AutomaticContextCompactionInput['model'];
  readonly cacheRetention?: PiBeforeLlmCallHookInput['cacheRetention'];
  readonly messages: AutomaticContextCompactionInput['messages'];
}): CompactionModelSelectionPlan {
  const { dependencies, options, context, attemptId, phase, turnModel } = input;
  const lastRequest = lastModelRequestFacts(input.messages);
  return selectCompactionModelPlan({
    source: dependencies.compactionModel,
    context,
    attemptId,
    phase,
    turnModel,
    ...(options.turnManagedProvider === undefined
      ? {}
      : { turnManagedProvider: options.turnManagedProvider }),
    ...(input.cacheRetention === undefined ? {} : { turnCacheRetention: input.cacheRetention }),
    requestShape: options.checkpointRequestShape ?? 'isolated',
    ...(lastRequest === undefined ? {} : { lastModelRequestAtMs: lastRequest.atMs }),
    ...(lastRequest?.modelKey === undefined
      ? {}
      : { lastModelRequestModelKey: lastRequest.modelKey }),
    nowMs: Date.now(),
    logger: options.logger,
    metrics: dependencies.metricsClient,
  });
}

/**
 * The input one automatic attempt runs on: the dedicated model's when the decision picked one,
 * as a promise only then. `onModelSelected` names the configured key before the binding is
 * resolved, so a failure that happens there still says which model this compaction wanted.
 */
export function automaticAttemptInput(input: {
  readonly dependencies: AutomaticCompactionModelDependencies;
  readonly options: {
    readonly buildRequestPayloadTransform?: AgentHostDependencies['buildRequestPayloadTransform'];
  };
  readonly context: AgentEventContext;
  readonly turnInput: AutomaticContextCompactionInput;
  readonly plan: CompactionModelSelectionPlan | undefined;
  readonly onModelSelected: (modelKey: string) => void;
}): AutomaticContextCompactionInput | Promise<AutomaticContextCompactionInput> {
  const plan = input.plan;
  if (!plan?.needsBinding) return input.turnInput;
  input.onModelSelected(plan.compactionModelKey ?? '');
  return prepareDedicatedAutomaticInput({
    dependencies: input.dependencies,
    options: input.options,
    context: input.context,
    turnInput: input.turnInput,
    plan,
  });
}

async function prepareDedicatedAutomaticInput(input: {
  readonly dependencies: AutomaticCompactionModelDependencies;
  readonly options: {
    readonly buildRequestPayloadTransform?: AgentHostDependencies['buildRequestPayloadTransform'];
    readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'error'> | undefined;
  };
  readonly context: AgentEventContext;
  readonly turnInput: AutomaticContextCompactionInput;
  readonly plan: CompactionModelSelectionPlan;
}): Promise<AutomaticContextCompactionInput> {
  const { dependencies, options, context, turnInput } = input;
  const binding = await resolveCompactionModelBinding({
    source: dependencies.compactionModel,
    plan: input.plan,
    request: {
      sessionId: context.sessionId,
      turnId: context.turnId,
      modelKey: input.plan.compactionModelKey ?? '',
      ...(turnInput.signal === undefined ? {} : { signal: turnInput.signal }),
      ...(options.buildRequestPayloadTransform
        ? { buildPayloadTransform: options.buildRequestPayloadTransform }
        : {}),
    },
  });
  return dedicatedAutomaticInput(turnInput, binding);
}

/**
 * The same automatic compaction, run by a dedicated model.
 *
 * The trigger already ran on the Turn's own input, and `model`, `maxTokens` and
 * `maxSerializedInputBytes` stay the Turn's so the reported footprint and the final
 * admission keep describing the next main request. Everything the checkpoint request itself
 * needs comes from the binding, and the request keeps the shape this Turn already resolved:
 * a dedicated model follows the shared-prefix switch exactly as the Turn's model does.
 */
function dedicatedAutomaticInput(
  turn: AutomaticContextCompactionInput,
  binding: CompactionModelBinding,
): AutomaticContextCompactionInput {
  const checkpointBytes = smallerRequestBodyBytes(
    turn.maxSerializedInputBytes,
    binding.maxRequestBodyBytes,
  );
  return {
    sessionId: turn.sessionId,
    phase: turn.phase,
    ...(turn.recovery === undefined ? {} : { recovery: turn.recovery }),
    messages: turn.messages,
    model: turn.model,
    ...turnRequestLimits(turn),
    streamFn: binding.streamFn,
    ...(binding.apiKey === undefined ? {} : { apiKey: binding.apiKey }),
    ...(binding.headers === undefined ? {} : { headers: binding.headers }),
    ...(binding.cacheRetention === undefined ? {} : { cacheRetention: binding.cacheRetention }),
    ...(binding.payloadTransform === undefined
      ? {}
      : { payloadTransform: binding.payloadTransform }),
    systemPrompt: turn.systemPrompt,
    tools: turn.tools,
    ...dedicatedCheckpointRequestShape(turn),
    thinkingLevel: binding.thinkingLevel,
    ...(turn.signal === undefined ? {} : { signal: turn.signal }),
    checkpointModel: {
      // The checkpoint's input has to fit the Turn's route as well, so its window is the
      // smaller of the two and the candidate ladder shrinks exactly as it would there.
      model: effectiveCheckpointModel(turn.model, binding.model),
      ...(binding.maxTokens === undefined ? {} : { maxTokens: binding.maxTokens }),
      ...(checkpointBytes === undefined ? {} : { maxSerializedInputBytes: checkpointBytes }),
    },
  };
}

/** The Turn's own output and byte limits, which keep describing the next main request. */
function turnRequestLimits(
  turn: AutomaticContextCompactionInput,
): Pick<AutomaticContextCompactionInput, 'maxSerializedInputBytes' | 'maxTokens'> {
  return {
    ...(turn.maxSerializedInputBytes === undefined
      ? {}
      : { maxSerializedInputBytes: turn.maxSerializedInputBytes }),
    ...(turn.maxTokens === undefined ? {} : { maxTokens: turn.maxTokens }),
  };
}

/**
 * The request shape the Host resolved for this Turn, which a dedicated model follows exactly
 * as the Turn's own model does. Absent stays absent: it already means the isolated request.
 */
function dedicatedCheckpointRequestShape(turn: AutomaticContextCompactionInput): {
  readonly checkpointRequestShape?: CheckpointRequestShape;
} {
  return turn.checkpointRequestShape === undefined
    ? {}
    : { checkpointRequestShape: turn.checkpointRequestShape };
}
