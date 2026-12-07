import {
  composeStreamFn,
  recordPiLLMCallMetrics,
  withLLMRetry,
  withTurnRequestPhase,
} from '@mavis/agent-core/pi-turn-runner';

import type { AgentHostCompactionDependencies, AgentHostDependencies } from '../../contracts.js';
import type { AgentEventContext } from '../../events/contracts.js';
import type { CredentialedTurnPreparation } from '../../preparation/contracts.js';
import { lastModelRequestFacts } from '../../execution/turn-state-layer/turn-state.js';
import type {
  AgentCompactionInput,
  CheckpointRequestShape,
  CompactionModelBinding,
  ManualContextCompactionInput,
} from '../contracts.js';
import {
  resolveCompactionModelBinding,
  selectCompactionModelPlan,
} from './compaction-model-plan.js';

/**
 * The Turn's route stream for one manual compaction. Like automatic compaction, every request
 * carries the compaction phase; the host names the header for the managed route only.
 */
export function manualCompactionStreamFn(input: {
  readonly llm: CredentialedTurnPreparation['llm'];
  readonly sessionId: string;
  readonly turnId: string;
  readonly metricsClient: AgentHostCompactionDependencies['metricsClient'];
  readonly llmRetry?: AgentHostCompactionDependencies['llmRetry'];
}): NonNullable<ManualContextCompactionInput['streamFn']> {
  return withTurnRequestPhase(
    withLLMRetry(composeStreamFn(input.llm), {
      ...input.llmRetry,
      sessionId: input.sessionId,
      turnId: input.turnId,
      scope: 'compaction',
      lifecycle: input.llm.callLifecycle,
      onCallSettled: (event) =>
        recordPiLLMCallMetrics(input.metricsClient, 'compact', event, input.llm.route),
    }),
    () => 'compaction',
    input.llm.turnPhaseHeader,
  );
}

/** Names the model this compaction selected, before its binding is resolved. */
export interface ManualBindingInput {
  readonly compactionDependencies: AgentHostCompactionDependencies;
  readonly onModelSelected?: (modelKey: string) => void;
  readonly logger: AgentHostDependencies['logger'];
  readonly buildRequestPayloadTransform: AgentHostDependencies['buildRequestPayloadTransform'];
  readonly context: AgentEventContext;
  readonly attemptId: string;
  readonly lease: AgentCompactionInput['lease'];
  readonly llm: CredentialedTurnPreparation['llm'];
  readonly messages: readonly unknown[];
  readonly requestShape: CheckpointRequestShape;
}

/**
 * The binding one manual compaction runs on, or `undefined` when the conversation model takes
 * it. A Bunny Session always compacts with the conversation model (spec 10.4), including a
 * manual `/compact` a failed rebuild handed to the default ladder: no decision is made there, so
 * neither the selection log nor its counter appears.
 */
export async function resolveManualCompactionBinding(
  input: ManualBindingInput,
): Promise<CompactionModelBinding | undefined> {
  if (input.compactionDependencies.segments?.usesSegmentProfile?.(input.lease.sessionId) === true) {
    return undefined;
  }
  return await resolveDedicatedManualBinding(input);
}

/**
 * The dedicated model's binding for one manual compaction, or `undefined` when the
 * conversation model takes it. A configured model that cannot be resolved at all fails this
 * compaction instead.
 */
async function resolveDedicatedManualBinding(
  input: ManualBindingInput,
): Promise<CompactionModelBinding | undefined> {
  const { compactionDependencies, context, attemptId, lease, llm } = input;
  const lastRequest = lastModelRequestFacts(input.messages);
  const modelPlan = selectCompactionModelPlan({
    source: compactionDependencies.compactionModel,
    context,
    attemptId,
    phase: 'manual',
    turnModel: llm.model,
    ...(llm.managedProvider === undefined ? {} : { turnManagedProvider: llm.managedProvider }),
    ...(llm.cacheRetention === undefined ? {} : { turnCacheRetention: llm.cacheRetention }),
    requestShape: input.requestShape,
    ...(lastRequest === undefined ? {} : { lastModelRequestAtMs: lastRequest.atMs }),
    ...(lastRequest?.modelKey === undefined
      ? {}
      : { lastModelRequestModelKey: lastRequest.modelKey }),
    nowMs: Date.now(),
    logger: input.logger,
    metrics: compactionDependencies.metricsClient,
  });
  if (!modelPlan.needsBinding) return undefined;
  // The failure log names this model, so it is recorded before the binding is resolved.
  input.onModelSelected?.(modelPlan.compactionModelKey ?? '');
  return await resolveCompactionModelBinding({
    source: compactionDependencies.compactionModel,
    plan: modelPlan,
    request: {
      sessionId: lease.sessionId,
      turnId: lease.turnId,
      modelKey: modelPlan.compactionModelKey ?? '',
      signal: lease.signal,
      ...(input.buildRequestPayloadTransform
        ? { buildPayloadTransform: input.buildRequestPayloadTransform }
        : {}),
    },
  });
}
