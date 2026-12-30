import { streamSimple, type Api, type Model } from '@earendil-works/pi-ai';
import { withLLMRetry } from '@mavis/agent-core/pi-turn-runner';
import {
  buildLocalTurnPayloadTransform,
  readSessionAgentExecutionSnapshot,
  type AgentExecutionSnapshot,
  type AgentExecutionSource,
} from '@mavis/harness';
import type { IAgentConfig } from '@mavis/protocol';
import {
  SessionTitleModelAdapter,
  type SessionRecord,
  type SessionTitleModel,
} from '../../session-system/index.js';
import { completeTitleModel } from '../../session-system/sessions/title/title-model-completion.js';
import {
  mutableTitleContext,
  textCompletionStream,
} from '../agent-host/preparation/text-completion.js';
import type { LocalAgentPreparationService } from '../agent-host/preparation/local-agent-preparation-service.js';
import type { ProductionSessionTitleProductCapabilities } from '../production-composition.js';

export interface ModelCompletionProduct<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly agents: AgentExecutionSource<TAgent>;
  readonly preparation: Pick<LocalAgentPreparationService, 'buildAgentConfig' | 'resolveModel'>;
}

function buildAuxiliaryPayloadTransform(
  agentConfig: IAgentConfig | undefined,
  resolved: Pick<
    Awaited<ReturnType<LocalAgentPreparationService['resolveModel']>>,
    'thinkingLevel' | 'thinkingRequestPatch' | 'managedProvider'
  >,
) {
  return buildLocalTurnPayloadTransform(
    { model: agentConfig?.model },
    {
      thinkingLevel: resolved.thinkingLevel,
      thinkingRequestPatch: resolved.thinkingRequestPatch,
      managedProvider: resolved.managedProvider,
    },
  );
}

/** Auxiliary text-only calls reuse the current Session's immutable model policy. */
export function createProductionModelTextCompletion<TAgent extends AgentExecutionSnapshot>(
  product: ModelCompletionProduct<TAgent>,
  nowMs: () => number,
) {
  return (input: {
    session: SessionRecord;
    turnId: string;
    systemPrompt: string;
    userPrompt: string;
    maxTokens: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }) =>
    completeTitleModel<IAgentConfig, Model<Api>>(
      {
        buildAgentConfig: async (session) => {
          const agent = await readSessionAgentExecutionSnapshot(product.agents, session);
          if (!agent) throw new Error('Session Agent unavailable');
          return product.preparation.buildAgentConfig({
            session,
            agent,
            isSessionFirstTurn: false,
          });
        },
        resolveModel: async (request) => {
          const resolved = await product.preparation.resolveModel(request);
          const onPayload = buildAuxiliaryPayloadTransform(request.agentConfig, resolved);
          const resolvedStream = textCompletionStream(resolved, {
            sessionId: request.sessionId,
            turnId: request.turnId,
            scope: 'ppt',
          });
          return {
            model: resolved.model,
            apiKey: resolved.apiKey,
            headers: resolved.headers,
            ...(resolved.fetch ? { fetch: resolved.fetch } : {}),
            thinkingLevel: resolved.thinkingLevel,
            stream: (model, context, options) =>
              resolvedStream(model, mutableTitleContext(context), {
                ...options,
                onPayload,
              }),
          };
        },
        stream: (model, context, options) =>
          streamSimple(model, mutableTitleContext(context), options),
        nowMs,
      },
      input,
    );
}

/** Uses the same product Agent/config/model resolution as normal native AgentHost turns. */
export function createProductionSessionTitleModel<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
>(
  product: ProductionSessionTitleProductCapabilities<TAgent>,
  nowMs?: () => number,
): SessionTitleModel {
  const { preparation } = product;
  return new SessionTitleModelAdapter<IAgentConfig, Model<Api>>({
    buildAgentConfig: async (session) => {
      const agent = await readSessionAgentExecutionSnapshot(product.agents, session);
      if (!agent) throw new Error(`Session title Agent not found: ${session.agentName}`);
      return preparation.buildAgentConfig({
        session,
        agent,
        isSessionFirstTurn: true,
        // A title is a 1,000-token auxiliary request under a 10s budget: inheriting the
        // conversation's thinking tier spends that budget on reasoning instead of the summary.
        minimumThinking: true,
        useOfficialTitleModel: true,
      });
    },
    resolveModel: async (input) => {
      const resolved = await preparation.resolveModel(input);
      const onPayload = buildAuxiliaryPayloadTransform(input.agentConfig, resolved);
      const baseStream = resolved.streamFn ?? streamSimple;
      const resolvedStream =
        resolved.callLifecycle || input.purpose === 'review'
          ? withLLMRetry(baseStream, {
              sessionId: input.sessionId,
              turnId: input.turnId,
              scope: 'title',
              lifecycle: resolved.callLifecycle,
              ...(input.purpose === 'review' ? { policy: { maxRetries: 0 } } : {}),
            })
          : baseStream;
      return {
        model: resolved.model,
        apiKey: resolved.apiKey,
        headers: resolved.headers,
        ...(resolved.fetch ? { fetch: resolved.fetch } : {}),
        ...(resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
        stream: (model, context, options) =>
          resolvedStream(model, mutableTitleContext(context), {
            ...options,
            onPayload,
          }),
      };
    },
    stream: (model, context, options) => streamSimple(model, mutableTitleContext(context), options),
    ...(nowMs ? { nowMs } : {}),
  });
}
