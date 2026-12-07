import type { PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';

import type { CompactionCheckpointModel } from '../../../compaction/host-contracts.js';
import type { CredentialedTurnPreparation } from '../../preparation/contracts.js';
import type { copyCanonicalHistoryForPiCompatibility } from '../../history/canonical-history-validation.js';
import { effectiveCheckpointModel, smallerRequestBodyBytes } from './compaction-model-plan.js';
import type {
  AgentCompactionInput,
  CheckpointRequestShape,
  CompactionModelBinding,
  ManualContextCompactionInput,
} from '../contracts.js';

/** Everything one manual checkpoint request shares, whatever model runs it. */
export interface ManualCompactionRequestPlan {
  readonly input: AgentCompactionInput;
  readonly messages: ReturnType<typeof copyCanonicalHistoryForPiCompatibility>;
  readonly preparation: CredentialedTurnPreparation;
  readonly thinkingLevel: ManualContextCompactionInput['thinkingLevel'];
  readonly streamFn: ManualContextCompactionInput['streamFn'];
  readonly payloadTransform: ManualContextCompactionInput['payloadTransform'];
  readonly systemPrompt: ManualContextCompactionInput['systemPrompt'];
  readonly tools: ManualContextCompactionInput['tools'];
  readonly contextUsagePromptRanges: ManualContextCompactionInput['contextUsagePromptRanges'];
  readonly checkpointRequestShape: NonNullable<
    ManualContextCompactionInput['checkpointRequestShape']
  >;
  /** A dedicated compaction model runs the checkpoint instead of the Turn's route. */
  readonly dedicated?: CompactionModelBinding;
  /** Byte cap of the checkpoint request when a dedicated model runs it. */
  readonly checkpointMaxSerializedInputBytes?: number;
}

/** The plan fields every manual request of one compaction shares. */
export type ManualBaseRequestPlan = Omit<
  ManualCompactionRequestPlan,
  'checkpointRequestShape' | 'dedicated' | 'checkpointMaxSerializedInputBytes'
>;

/** The call facts a dedicated model replaces, and the Turn's own values without one. */
type ManualCallOverrides = Pick<
  ManualContextCompactionInput,
  'apiKey' | 'headers' | 'cacheRetention' | 'payloadTransform' | 'streamFn'
> & { readonly thinkingLevel: ManualContextCompactionInput['thinkingLevel'] };

export function manualBaseRequestPlan(input: {
  readonly input: AgentCompactionInput;
  readonly messages: ManualCompactionRequestPlan['messages'];
  readonly preparation: CredentialedTurnPreparation;
  readonly thinkingLevel: PiBeforeLlmCallHookInput['thinkingLevel'];
  readonly streamFn: ManualCompactionRequestPlan['streamFn'];
  readonly payloadTransform: ManualCompactionRequestPlan['payloadTransform'];
  readonly providerContext: {
    readonly systemPrompt: string;
    readonly tools: NonNullable<ManualCompactionRequestPlan['tools']>;
    readonly contextUsagePromptRanges?: ManualCompactionRequestPlan['contextUsagePromptRanges'];
  };
}): ManualBaseRequestPlan {
  return {
    input: input.input,
    messages: input.messages,
    preparation: input.preparation,
    thinkingLevel: input.thinkingLevel,
    streamFn: input.streamFn,
    payloadTransform: input.payloadTransform,
    systemPrompt: input.providerContext.systemPrompt,
    tools: [...(input.providerContext.tools ?? [])],
    contextUsagePromptRanges: input.providerContext.contextUsagePromptRanges,
  };
}

/**
 * The two manual request plans of one compaction: the conversation model's, and the dedicated
 * model's when the decision picked one. Both keep the shape the Host resolved for this Turn,
 * and the dedicated plan takes the smaller of the two routes' byte caps.
 */
export function manualRequestPlans(input: {
  readonly base: ManualBaseRequestPlan;
  readonly turnRequestShape: CheckpointRequestShape;
  readonly binding: CompactionModelBinding | undefined;
  readonly turnMaxRequestBodyBytes: number | undefined;
}): {
  readonly turnRequestPlan: ManualCompactionRequestPlan;
  readonly dedicatedRequestPlan: ManualCompactionRequestPlan | undefined;
} {
  const turnRequestPlan: ManualCompactionRequestPlan = {
    ...input.base,
    checkpointRequestShape: input.turnRequestShape,
  };
  if (!input.binding) return { turnRequestPlan, dedicatedRequestPlan: undefined };
  const checkpointBytes = smallerRequestBodyBytes(
    input.turnMaxRequestBodyBytes,
    input.binding.maxRequestBodyBytes,
  );
  return {
    turnRequestPlan,
    dedicatedRequestPlan: {
      ...input.base,
      checkpointRequestShape: input.turnRequestShape,
      dedicated: input.binding,
      ...(checkpointBytes === undefined
        ? {}
        : { checkpointMaxSerializedInputBytes: checkpointBytes }),
    },
  };
}

/**
 * The request one manual compaction sends. `model` and `maxTokens` always stay the Turn's: the
 * trigger, the reported footprint and the final admission all describe the next main request. A
 * dedicated model replaces the whole call — credentials, retry-wrapped stream, payload transform
 * and thinking level — and adds its own checkpoint facts.
 */
export function createManualCompactionRequest(
  plan: ManualCompactionRequestPlan,
): ManualContextCompactionInput {
  const { input, messages, preparation } = plan;
  return {
    sessionId: input.lease.sessionId,
    messages,
    model: preparation.llm.model,
    ...(preparation.llm.maxTokens === undefined ? {} : { maxTokens: preparation.llm.maxTokens }),
    maxSerializedInputBytes: preparation.llm.maxRequestBodyBytes,
    signal: input.lease.signal,
    systemPrompt: plan.systemPrompt,
    tools: plan.tools,
    ...manualCallOverrides(plan),
    ...(input.customInstructions ? { customInstructions: input.customInstructions } : {}),
    ...(plan.contextUsagePromptRanges === undefined
      ? {}
      : { contextUsagePromptRanges: plan.contextUsagePromptRanges }),
    ...(plan.checkpointRequestShape === 'isolated'
      ? {}
      : { checkpointRequestShape: plan.checkpointRequestShape }),
    ...manualCheckpointModel(plan),
  };
}

/** The dedicated model's call, or the Turn's own when no dedicated model runs the checkpoint. */
function manualCallOverrides(plan: ManualCompactionRequestPlan): ManualCallOverrides {
  const dedicated = plan.dedicated;
  if (dedicated) return dedicatedCallOverrides(dedicated);
  const llm = plan.preparation.llm;
  return {
    streamFn: plan.streamFn,
    thinkingLevel: plan.thinkingLevel,
    ...(llm.apiKey === undefined ? {} : { apiKey: llm.apiKey }),
    ...(llm.headers === undefined ? {} : { headers: llm.headers }),
    ...(llm.cacheRetention === undefined ? {} : { cacheRetention: llm.cacheRetention }),
    ...(plan.payloadTransform === undefined ? {} : { payloadTransform: plan.payloadTransform }),
  };
}

/** Everything the dedicated route brings to the checkpoint request. */
function dedicatedCallOverrides(dedicated: CompactionModelBinding): ManualCallOverrides {
  return {
    streamFn: dedicated.streamFn,
    thinkingLevel: dedicated.thinkingLevel,
    ...(dedicated.apiKey === undefined ? {} : { apiKey: dedicated.apiKey }),
    ...(dedicated.headers === undefined ? {} : { headers: dedicated.headers }),
    ...(dedicated.cacheRetention === undefined ? {} : { cacheRetention: dedicated.cacheRetention }),
    ...(dedicated.payloadTransform === undefined
      ? {}
      : { payloadTransform: dedicated.payloadTransform }),
  };
}

/**
 * The checkpoint's own model facts. Its input has to fit the Turn's route as well, so the
 * window is the smaller of the two and the candidate ladder shrinks exactly as it would there.
 */
function manualCheckpointModel(plan: ManualCompactionRequestPlan): {
  readonly checkpointModel?: CompactionCheckpointModel;
} {
  const dedicated = plan.dedicated;
  if (!dedicated) return {};
  return {
    checkpointModel: {
      model: effectiveCheckpointModel(plan.preparation.llm.model, dedicated.model),
      ...(dedicated.maxTokens === undefined ? {} : { maxTokens: dedicated.maxTokens }),
      ...(plan.checkpointMaxSerializedInputBytes === undefined
        ? {}
        : { maxSerializedInputBytes: plan.checkpointMaxSerializedInputBytes }),
    },
  };
}
