import type { GlobalEventInput } from '@mavis/shared/global-events';

import {
  lookupLocalModelLimits,
  parseSourceQualifiedModelKey,
  sanitizeStoredModelParameters,
  type LocalRuntimeConfig,
  type ModelSystemOwner,
} from '../../service/model-system/index.js';
import type { SessionSystemOwner } from '../../service/session-system/index.js';
import type { SubscriptionQuotaReader } from '../../service/subscription-quota/index.js';
import {
  initializeGoalService,
  isGoalVerifierChildSession,
  type GoalCapability,
  type RuntimeGoalHost,
} from '../../service/goal/index.js';
import { createRuntimeAgentProduct } from '../agent/runtime-agent-product.js';
import { hasPendingBackgroundTaskDelivery } from './background-task-delivery.js';
import { createRuntimeGoalPort, type RuntimeGoalPort } from './runtime-goal-port.js';
import type { ModelProviderApplication } from './model-provider-application.js';
import { describeError } from './turn-message-delivery.js';

interface GoalContextResolutionPorts {
  readonly sessionSystem?: SessionSystemOwner;
  readonly modelSystem?: ModelSystemOwner;
  readonly modelProviderApplication?: ModelProviderApplication;
  readonly modelConfig: () => LocalRuntimeConfig;
}

interface GoalOwnerCompositionInput {
  readonly db: Parameters<typeof initializeGoalService>[0]['db'];
  readonly goalHost: RuntimeGoalHost;
  readonly publishGlobalEvent: (event: GlobalEventInput) => void;
  readonly nowMs: () => number;
  readonly subscriptionQuota?: SubscriptionQuotaReader;
  readonly usesBuiltinAccountModel?: (modelName: string) => boolean;
  readonly runtimeOwnerKind?: string;
  readonly quotaAutoResume?: unknown;
  readonly desktopQuotaAutoResumeOwned?: boolean;
}

/** Build the single Goal owner over the product it borrows turn infrastructure from. */
export function composeGoalOwner(
  input: GoalOwnerCompositionInput,
  baseProduct: ReturnType<typeof createRuntimeAgentProduct>,
  ports: () => GoalContextResolutionPorts,
): {
  readonly goal: GoalCapability;
  readonly goalPort: RuntimeGoalPort;
  readonly bindGoalCronOwnerReader: (reader: (sessionId: string) => boolean) => void;
} {
  let goalCronOwnerReader: ((sessionId: string) => boolean) | undefined;
  const committedQueue = () => ports().sessionSystem?.queue.committed;
  const goal = initializeGoalService({
    db: input.db,
    legacyQueueItems: committedQueue,
    stoppedQueue: committedQueue,
    nowMs: input.nowMs,
    publishGlobalEvent: input.publishGlobalEvent,
    configGetter: baseProduct.preparation.configBuilder.config,
    reportFailure: (sessionId, message) => baseProduct.executor.reportFailure?.(sessionId, message),
    formatError: describeError,
    resolveContextWindowLimits: (sessionId) =>
      resolveGoalSessionContextWindowLimits(sessionId, ports()),
    hasPendingBackgroundTaskDelivery: (sessionId) => hasPendingBackgroundTaskDelivery(sessionId),
    ...(input.subscriptionQuota ? { subscriptionQuota: input.subscriptionQuota } : {}),
    ...(input.usesBuiltinAccountModel
      ? { usesBuiltinAccountModel: input.usesBuiltinAccountModel }
      : {}),
    ...((input.desktopQuotaAutoResumeOwned ??
    (input.runtimeOwnerKind === 'electron' && input.quotaAutoResume !== undefined))
      ? { desktopQuotaAutoResumeOwned: true }
      : {}),
    host: {
      ...input.goalHost,
      hasAutomationOwnerConflict: async (sessionId) =>
        (await input.goalHost.hasActiveTeamOwner(sessionId)) ||
        goalCronOwnerReader?.(sessionId) === true,
      isGoalVerifierChildSession: async (sessionId) =>
        isGoalVerifierChildSession(await input.goalHost.readSessionFacts(sessionId)),
      sessionExists: async (sessionId) =>
        (await input.goalHost.readSessionFacts(sessionId)) !== undefined,
    },
  });
  const goalPort = createRuntimeGoalPort(goal);
  input.goalHost.bindQuestionnaireWorkOwner(goal.questionnaireOwner);
  input.goalHost.bindSubSessionRoundAttribution({
    attributeRound: (round) => goal.service.attributeSubSessionRound(round),
    forgetRound: (childTurnId) => goal.service.forgetSubSessionRound(childTurnId),
  });
  return {
    goal,
    goalPort,
    bindGoalCronOwnerReader: (reader) => {
      goalCronOwnerReader = reader;
    },
  };
}

interface FrozenSessionModelLimits {
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
}

function positiveSafeInt(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function resolveSessionModelLimits(
  session: {
    readonly effectiveModel?: string | null;
    readonly effectiveModelContextWindow?: number | null;
    readonly effectiveModelMaxOutputTokens?: number | null;
  },
  parsed: { readonly providerId: string; readonly modelId: string },
  cfg: LocalRuntimeConfig,
): FrozenSessionModelLimits {
  // An existing model-bound Session preserves its accepted frozen parameters
  // (both context window and max output tokens) without re-filtering against
  // a later catalog option change, matching real Turn execution.
  if (session.effectiveModel?.trim()) {
    const contextWindow = positiveSafeInt(session.effectiveModelContextWindow);
    const maxOutputTokens = positiveSafeInt(session.effectiveModelMaxOutputTokens);
    return {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    };
  }
  const defaultWindow = positiveSafeInt(cfg.defaultModelContextWindow);
  if (defaultWindow === undefined) return {};
  const sanitized = sanitizeStoredModelParameters(cfg, parsed.providerId, parsed.modelId, {
    contextLimit: defaultWindow,
  }).contextLimit;
  return sanitized !== undefined ? { contextWindow: sanitized } : {};
}

async function resolveGoalSessionContextWindowLimits(
  sessionId: string,
  ports: GoalContextResolutionPorts,
): Promise<
  { readonly contextWindow: number; readonly configuredMaxOutputTokens?: number } | undefined
> {
  if (!ports.sessionSystem || !ports.modelSystem || !ports.modelProviderApplication) {
    return undefined;
  }
  const [session, key] = await Promise.all([
    ports.sessionSystem.repositories.sessions.get(sessionId),
    ports.modelProviderApplication.sessionModel(sessionId),
  ]);
  const parsed = parseSourceQualifiedModelKey(key);
  if (!session || !key || !parsed) return undefined;
  const chosen = resolveSessionModelLimits(session, parsed, ports.modelConfig());
  return (
    (await tryResolveLiveModelLimits(ports.modelSystem, sessionId, parsed, chosen)) ??
    fallbackModelLimits(parsed, chosen)
  );
}

function fallbackModelLimits(
  parsed: { readonly providerId: string; readonly modelId: string },
  chosen: FrozenSessionModelLimits,
): { readonly contextWindow: number; readonly configuredMaxOutputTokens?: number } {
  const fallback = lookupLocalModelLimits(parsed.providerId, parsed.modelId);
  const maxOut =
    chosen.maxOutputTokens ?? (fallback.maxTokens > 0 ? fallback.maxTokens : undefined);
  return {
    contextWindow: chosen.contextWindow ?? fallback.contextWindow,
    ...(maxOut !== undefined ? { configuredMaxOutputTokens: maxOut } : {}),
  };
}

async function tryResolveLiveModelLimits(
  modelSystem: ModelSystemOwner,
  sessionId: string,
  parsed: { readonly providerId: string; readonly modelId: string },
  chosen: FrozenSessionModelLimits,
): Promise<
  { readonly contextWindow: number; readonly configuredMaxOutputTokens?: number } | undefined
> {
  try {
    const resolved = await modelSystem.resolver.resolveModel({
      sessionId,
      turnId: `goal:context-window:${sessionId}`,
      agentConfig: {
        system_prompt: '',
        model: {
          provider: parsed.providerId,
          model_id: parsed.modelId,
          ...(chosen.contextWindow !== undefined ? { context_window: chosen.contextWindow } : {}),
          ...(chosen.maxOutputTokens !== undefined ? { max_tokens: chosen.maxOutputTokens } : {}),
        },
        tools: [],
        skills: [],
      },
    });
    if (resolved.model.contextWindow > 0) {
      return {
        contextWindow: resolved.model.contextWindow,
        ...(resolved.model.maxTokens > 0
          ? { configuredMaxOutputTokens: resolved.model.maxTokens }
          : {}),
      };
    }
  } catch {
    // Fall back to catalog limits when credentials or live resolution are unavailable.
  }
  return undefined;
}
