import { evalTurnErrorOutcome, evalTurnOutcome, openGatewayCallSeqSlot } from '@mavis/harness';

import { LocalEventSink, type LocalEventWriter } from '../../../../infra/events/sink.js';
import {
  beginLocalEvalTurn,
  finishLocalEvalTurn,
  observeApprovedLocalEvalAssistantMessages,
  withLocalEvalReporting,
} from '../../../session-clio/index.js';
import type { LocalEvalReporterFactoryLike } from '../../../../infra/observability/eval-contracts.js';
import type {
  LocalRuntimeTurnInput,
  LocalRuntimeTurnOutput,
  LocalToolContext,
} from '../host-types.js';
import { deriveLocalRuntimeTurnOutcome } from './turn-outcome.js';

interface RunLocalRuntimeEvalTurnOptions<TCtx extends LocalToolContext> {
  readonly input: LocalRuntimeTurnInput<TCtx>;
  readonly reporterFactory: LocalEvalReporterFactoryLike | undefined;
  readonly execute: (
    input: LocalRuntimeTurnInput<TCtx> & { readonly eventWriter: LocalEventWriter },
  ) => Promise<LocalRuntimeTurnOutput>;
}

/**
 * Owns the fail-open eval lifecycle around one local runtime turn. The observed
 * sink is the same sink passed to output safety, so only approved assistant
 * output can enter the trajectory.
 */
export async function runLocalRuntimeEvalTurn<TCtx extends LocalToolContext>(
  options: RunLocalRuntimeEvalTurnOptions<TCtx>,
): Promise<LocalRuntimeTurnOutput> {
  const { input } = options;
  const eventWriter: LocalEventWriter = input.eventWriter ?? new LocalEventSink();
  const reporter = beginLocalEvalTurn(options.reporterFactory, {
    sessionId: input.sessionId,
    workspaceDir: input.workspaceDir,
    ...(input.evalSessionFields ? { sessionFields: input.evalSessionFields } : {}),
    turnId: input.turnId,
    userMessage: input.userMessage.text,
    model: input.llm.model,
    apiKey: input.llm.apiKey,
  });
  const gatewayCall = reporter ? openGatewayCallSeqSlot(reporter, input.llm) : undefined;
  const stopObservingApprovedMessages = reporter
    ? observeApprovedLocalEvalAssistantMessages(eventWriter, reporter, input.llm.model)
    : undefined;

  try {
    const output = await options.execute({
      ...input,
      ...(gatewayCall ? { llm: { ...input.llm, requestHeaders: gatewayCall.headers } } : {}),
      eventWriter,
      ...(reporter
        ? { hooks: withLocalEvalReporting(input.hooks, reporter, input.llm.model, gatewayCall) }
        : {}),
    });
    finishLocalEvalTurn(
      reporter,
      evalTurnOutcome(
        {
          retracted: output.retracted,
          networkStopped: output.networkStopped,
          outcome: deriveLocalRuntimeTurnOutcome(output.events),
        },
        input.signal,
      ),
    );
    return output;
  } catch (error) {
    finishLocalEvalTurn(reporter, evalTurnErrorOutcome(error, input.signal));
    throw error;
  } finally {
    stopObservingApprovedMessages?.();
  }
}
