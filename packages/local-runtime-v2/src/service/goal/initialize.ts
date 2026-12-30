import type { PiLLMRequestFailureInfo } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeConversation } from '@mavis/conversation-contract';
import type { SubagentVerificationExecutionPort } from '@mavis/goal';
import type { ObservabilityLogger } from '@mavis/shared/local-runtime-diagnostics/types';

import type { AppDb } from '../../infra/db/client.js';
import { logger } from '../../infra/logging/index.js';
import { readBackgroundTaskFacts } from './admission/dependency-gates.js';
import type {
  GlobalEventPublisher,
  GoalBackgroundTaskRecord,
  GoalDependencyTaskKind,
  GoalObjectiveAssets,
  GoalObjectiveImageLoader,
  GoalOwnerDeps,
  GoalQuestionnaireOperations,
  GoalQuestionnaireWorkOwner,
} from './contracts.js';
import {
  LocalThreadGoalKickoffQueue,
  type GoalLegacyQueueItems,
} from './continuation/kickoff-host.js';
import { createGoalConversationPorts } from './execution/conversation-ports.js';
import { DeferredGoalConversation } from './execution/deferred-conversation.js';
import {
  createFailedTurnPauseRelease,
  createStoppedQueueContinuation,
  type GoalFailedTurnQueue,
} from './execution/stopped-queue.js';
import { createGoalTurnLifecycle, type GoalTurnLifecycle } from './execution/turn-lifecycle.js';
import {
  readBuiltinQuotaUsageRecoveryAtMs,
  ThreadGoalUsageRecoveryHints,
} from './execution/usage-recovery-hint.js';
import { resolveConversationSessionModel } from '../session-system/index.js';
import type { SubscriptionQuotaReader } from '../subscription-quota/index.js';
import { GoalService } from './goal.service.js';
import type { ThreadGoalGateConfig } from './lifecycle/gate.js';
import type { LocalEvalReporterFactoryLike } from './observability/eval-observability.js';
import { createThreadGoalObservabilityEventSink } from './observability/runtime-event-sink.js';
import { DrizzleGoalStore } from './persistence/store.js';
import { GoalQuestionnairePolicy } from './questionnaire/goal-questionnaire-policy.js';
import { LocalActiveTurnTimingRegistry } from './settlement/turn-timing.js';
import type { GoalVerifierSessionFacts } from './verification/verifier-session.js';
import {
  createLocalGoalVerifierExecution,
  type GoalVerifierRunRegistry,
  type GoalVerifierTaskRunner,
} from './verification/verifier-execution.js';

type ConversationPort = Pick<RuntimeConversation, 'query' | 'ingress'>;

/**
 * Shared v1 capabilities as the runtime composition receives them. Composition
 * derives the automation-owner and verifier-session checks from them and binds
 * the Goal as the owner of Goal questionnaires.
 */
export interface RuntimeGoalHost extends Omit<
  GoalHostCapabilities,
  'hasAutomationOwnerConflict' | 'isGoalVerifierChildSession' | 'sessionExists'
> {
  hasActiveTeamOwner(sessionId: string): Promise<boolean>;
  readSessionFacts(sessionId: string): Promise<GoalVerifierSessionFacts | undefined>;
  isReadOnlyLegacySession(sessionId: string): Promise<boolean>;
  bindQuestionnaireWorkOwner(owner: GoalQuestionnaireWorkOwner): void;
  /** Learn which Turn asked for each sub-session round, before the round sends a request. */
  bindSubSessionRoundAttribution(port: GoalSubSessionRoundAttribution): void;
}

/** What the host reports about sub-session rounds; see `GoalTokenCharging.attributeRound`. */
interface GoalSubSessionRoundAttribution {
  attributeRound(input: {
    readonly parentSessionId: string;
    readonly parentTurnId: string;
    readonly childSessionId?: string;
    readonly childTurnId: string;
    readonly kind?: string;
  }): Promise<void>;
  forgetRound(childTurnId: string): void;
}

type GoalBackgroundTaskRecordReader = (
  sessionId: string,
  kinds: readonly GoalDependencyTaskKind[],
) => Promise<readonly GoalBackgroundTaskRecord[]>;

/**
 * Shared capabilities the Goal owner borrows; every one is injected by composition.
 *
 * @internal Exported only so focused tests can build host fakes.
 */
export interface GoalHostCapabilities {
  /** The shared questionnaire capability; Goal questionnaire policy lives in this owner. */
  readonly questionnaires: () => GoalQuestionnaireOperations;
  /** A pending questionnaire or an answered one whose injection is not acknowledged yet. */
  readonly hasUnresolvedQuestionnaire: (sessionId: string) => Promise<boolean>;
  readonly hasPendingPermission: GoalOwnerDeps['hasPendingPermission'];
  readonly hasAutomationOwnerConflict: GoalOwnerDeps['hasAutomationOwnerConflict'];
  /** Raw task rows; the Goal owner maps them (see `readBackgroundTaskFacts`). */
  readonly listUnfinishedBackgroundTasks: GoalBackgroundTaskRecordReader;
  readonly listFinishedBackgroundTasks: GoalBackgroundTaskRecordReader;
  readonly isGoalVerifierChildSession: GoalOwnerDeps['isGoalVerifierChildSession'];
  readonly sessionExists: GoalOwnerDeps['sessionExists'];
  readonly objectiveAssets: GoalObjectiveAssets;
  readonly loadObjectiveImages: GoalObjectiveImageLoader;
  readonly verifierTaskRunner: GoalVerifierTaskRunner;
  readonly observability?: {
    readonly logger: ObservabilityLogger;
    readonly evalReporterFactory?: LocalEvalReporterFactoryLike;
  };
}

export interface InitializeGoalServiceInput {
  readonly db: AppDb;
  readonly nowMs: () => number;
  readonly publishGlobalEvent: GlobalEventPublisher;
  readonly configGetter: () => ThreadGoalGateConfig;
  readonly isEnabled?: () => boolean;
  readonly reportFailure: (sessionId: string, message: string) => void;
  readonly formatError: (error: unknown) => string;
  readonly host: GoalHostCapabilities;
  /** The committed Session queue, once Sessions exist; used to retire pre-upgrade items. */
  readonly legacyQueueItems?: () => GoalLegacyQueueItems | undefined;
  /**
   * The committed Session queue, once Sessions exist: a Goal resume ends its
   * stop or failure pause, and an ordinary Turn's final failure ends its pause
   * for the active Goal's queued continuation.
   */
  readonly stoppedQueue?: () => GoalFailedTurnQueue | undefined;
  /** Effective single-turn context window and max-output limits of a Session's model. */
  readonly resolveContextWindowLimits?: GoalOwnerDeps['resolveContextWindowLimits'];
  /** Pending `<background-task-finished>` delivery check so Goal continuations defer rather than cancel. */
  readonly hasPendingBackgroundTaskDelivery?: GoalOwnerDeps['hasPendingBackgroundTaskDelivery'];
  /** Account-scoped Token Plan quota reader for headerless builtin platform quota stops. */
  readonly subscriptionQuota?: SubscriptionQuotaReader;
  /** True when `modelName` consumes the signed-in builtin account's Token Plan quota. */
  readonly usesBuiltinAccountModel?: (modelName: string) => boolean;
  /**
   * True when Desktop `QuotaAutoResumeService` owns headerless builtin Token Plan
   * 5h quota recovery, avoiding a competing second timer on `usage_recovery_at_ms`.
   */
  readonly desktopQuotaAutoResumeOwned?: boolean;
  /** The Desktop composer's follow-up preference (see `GoalOwnerDeps`). */
}

/** Everything the runtime composition wires from the single Goal owner. */
export interface GoalCapability {
  readonly service: GoalService;
  readonly turnLifecycle: GoalTurnLifecycle;
  /** Whether a Turn currently runs in a Session; the Goal owner owns that timing. */
  readonly isSessionBusy: (sessionId: string) => boolean;
  /** Late-bound: the runtime conversation exists only after Session Applications. */
  bindConversation(conversation: ConversationPort): void;
  /** Feed every raw LLM request failure so quota resets can be scheduled. */
  observeLLMRequestFailure(info: PiLLMRequestFailureInfo): void;
  /**
   * Startup phase one: settle interrupted requests, stale verification waits
   * and pre-upgrade budget summaries. Submits no Turn and wakes no queue, so
   * it runs before the v1 conversation is bound.
   */
  recoverFacts(): Promise<void>;
  /**
   * Startup phase two: re-arm quota schedules and resume kickoffs and active
   * continuations. Submitting dispatches the queue, so it runs after the v1
   * conversation is bound and questionnaire recovery has finished. An aborted
   * `signal` (runtime close) starts no further scan or submission.
   */
  takeOver(conversation?: ConversationPort, signal?: AbortSignal): Promise<void>;
  /** What the shared questionnaire capability asks about Goal questionnaires. */
  readonly questionnaireOwner: GoalQuestionnaireWorkOwner;
  /** Startup recovery of Goal questionnaires; runs before the shared recovery. */
  recoverQuestionnaires(signal?: AbortSignal): Promise<void>;
  createVerifierExecution(registry: GoalVerifierRunRegistry): SubagentVerificationExecutionPort;
  /** Stop quota and questionnaire timers; the durable rows keep every schedule. */
  close(): void;
}

export function initializeGoalService(input: InitializeGoalServiceInput): GoalCapability {
  const { host } = input;
  const store = new DrizzleGoalStore(input.db, input.nowMs);
  const turnTimings = new LocalActiveTurnTimingRegistry(input.nowMs);
  const usageRecoveryHints = new ThreadGoalUsageRecoveryHints(input.nowMs);
  const questionnairePolicy = new GoalQuestionnairePolicy({
    questionnaires: host.questionnaires,
    readGoal: (sessionId) => store.getBySession(sessionId),
    isActiveGoal: (sessionId, goalId) => store.isActiveGoal(sessionId, goalId),
    nowMs: input.nowMs,
  });
  const conversation = new DeferredGoalConversation();
  const requireConversation = (): ConversationPort => conversation.port;
  let service: GoalService | undefined;
  const requireService = (): GoalService => {
    if (!service) throw new Error('Goal service is not initialized');
    return service;
  };
  const kickoffQueue = new LocalThreadGoalKickoffQueue({
    conversation: conversation.port,
    getIntegration: requireService,
    ...(input.legacyQueueItems ? { legacyQueueItems: input.legacyQueueItems } : {}),
    reportFailure: input.reportFailure,
    reportRecoveryFailure: (error) => logger.warn({ error }, 'Thread Goal kickoff recovery failed'),
  });
  service = new GoalService(
    {
      nowMs: input.nowMs,
      turnTimingReader: turnTimings,
      publishGlobalEvent: input.publishGlobalEvent,
      objectiveAssets: host.objectiveAssets,
      loadObjectiveImages: host.loadObjectiveImages,
      hasPendingQuestionnaire: (sessionId, expectedGoalId) =>
        expectedGoalId
          ? questionnairePolicy.blocksContinuation(sessionId, expectedGoalId)
          : host.hasUnresolvedQuestionnaire(sessionId),
      retireGoalQuestionnaire: (sessionId, goalId) => questionnairePolicy.retire(sessionId, goalId),
      settleOverdueGoalQuestionnaire: (sessionId, goalId) =>
        questionnairePolicy.settleOverdue(sessionId, goalId),
      hasPendingPermission: host.hasPendingPermission,
      hasAutomationOwnerConflict: host.hasAutomationOwnerConflict,
      listUnfinishedBackgroundTasks: readBackgroundTaskFacts(host.listUnfinishedBackgroundTasks),
      listFinishedBackgroundTasks: readBackgroundTaskFacts(host.listFinishedBackgroundTasks),
      isGoalVerifierChildSession: host.isGoalVerifierChildSession,
      sessionExists: host.sessionExists,
      ...createGoalConversationPorts({
        conversation: requireConversation,
      }),
      ...kickoffQueue.integrationDeps(),
      ...(input.stoppedQueue
        ? {
            endStoppedQueuePause: createStoppedQueueContinuation(input.stoppedQueue),
            releaseFailedTurnPause: createFailedTurnPauseRelease(input.stoppedQueue),
          }
        : {}),
      reportFailure: input.reportFailure,
      formatError: input.formatError,
      configGetter: input.configGetter,
      ...(input.isEnabled ? { isEnabled: input.isEnabled } : {}),
      ...(input.desktopQuotaAutoResumeOwned
        ? {
            isUsageRecoveryEnabled: () => {
              const cfg = input.configGetter() as ThreadGoalGateConfig & {
                readonly quotaAutoResume?: { readonly enabled?: boolean };
              };
              return cfg.quotaAutoResume?.enabled !== false;
            },
          }
        : {}),
      ...(host.observability
        ? {
            emitRuntimeEvent: createThreadGoalObservabilityEventSink(
              host.observability.logger,
              host.observability.evalReporterFactory,
            ),
          }
        : {}),
      readUsageRecoveryHint: (turnId, failureContext) =>
        resolveGoalUsageRecoveryHint({
          input,
          usageRecoveryHints,
          getSession: (sessionId) => conversation.port.query.getSession(sessionId),
          turnId,
          failureContext,
        }),
      ...(input.resolveContextWindowLimits
        ? { resolveContextWindowLimits: input.resolveContextWindowLimits }
        : {}),
      ...(input.hasPendingBackgroundTaskDelivery
        ? { hasPendingBackgroundTaskDelivery: input.hasPendingBackgroundTaskDelivery }
        : {}),
    },
    store,
  );
  const goals = service;
  return {
    service: goals,
    isSessionBusy: (sessionId) => turnTimings.getBySession(sessionId) !== undefined,
    turnLifecycle: createGoalTurnLifecycle({ goals, turnTimings }),
    bindConversation: (runtimeConversation) => conversation.bind(runtimeConversation),
    observeLLMRequestFailure: (info) => usageRecoveryHints.observeLLMRequestFailure(info),
    recoverFacts: async () => {
      // Before any Goal Turn can start again: settle what the last process left
      // open. A failure leaves those rows as they were (still occupying budget)
      // and must not block the rest of startup recovery.
      try {
        await goals.recoverInterruptedRequests();
      } catch (error) {
        logger.warn({ error }, 'Thread Goal request recovery failed');
      }
      await kickoffQueue.recoverFacts();
    },
    takeOver: (runtimeConversation, signal) => kickoffQueue.takeOver(runtimeConversation, signal),
    questionnaireOwner: questionnairePolicy.workOwner(),
    recoverQuestionnaires: async (signal) => {
      await questionnairePolicy.recoverOnStartup(signal);
    },
    createVerifierExecution: (registry) =>
      createLocalGoalVerifierExecution(host.verifierTaskRunner, registry, {
        onChildStarted: (child) => goals.recordVerifierChildStarted(child),
      }),
    close: () => {
      goals.stopUsageRecovery();
      questionnairePolicy.close();
      conversation.close();
    },
  };
}

type UsageRecoveryFailureContext = Parameters<
  NonNullable<GoalOwnerDeps['readUsageRecoveryHint']>
>[1];

interface ResolveGoalUsageRecoveryHintInput {
  readonly input: InitializeGoalServiceInput;
  readonly usageRecoveryHints: ThreadGoalUsageRecoveryHints;
  readonly getSession: (sessionId: string) => Promise<unknown>;
  readonly turnId: string;
  readonly failureContext: UsageRecoveryFailureContext;
}

function consumeExplicitRecoveryHint(
  hints: ThreadGoalUsageRecoveryHints,
  turnId: string,
  verifierTurnId?: string,
): number | undefined {
  const verifierHint = verifierTurnId ? hints.consume(verifierTurnId) : undefined;
  return hints.consume(turnId) ?? verifierHint;
}

async function resolveSessionOrDefaultModelKey(
  getSession: (sessionId: string) => Promise<unknown>,
  failureContext: UsageRecoveryFailureContext,
  defaultModel?: string,
): Promise<string | undefined> {
  const explicit = failureContext?.workerModelKey?.trim();
  if (explicit) return explicit;
  if (!failureContext?.sessionId) return defaultModel?.trim() || undefined;
  let session:
    | {
        readonly effectiveModel?: string | null;
        readonly sessionKind?: string | null;
      }
    | null
    | undefined;
  try {
    session = (await getSession(failureContext.sessionId)) as typeof session;
  } catch (error) {
    logger.warn(
      { error, sessionId: failureContext.sessionId },
      'Failed to read Session model for Goal quota recovery hint',
    );
    return undefined;
  }
  if (!session) return undefined;
  return resolveConversationSessionModel(session, defaultModel).modelName;
}

async function resolveGoalUsageRecoveryHint(
  params: ResolveGoalUsageRecoveryHintInput,
): Promise<number | undefined> {
  const currentConfig = params.input.configGetter() as ThreadGoalGateConfig & {
    readonly defaultModel?: string;
    readonly quotaAutoResume?: { readonly enabled?: boolean };
  };
  const fromHeadersOrBody = consumeExplicitRecoveryHint(
    params.usageRecoveryHints,
    params.turnId,
    params.failureContext?.verifierTurnId,
  );
  const desktopOwned = params.input.desktopQuotaAutoResumeOwned === true;
  if (desktopOwned && currentConfig.quotaAutoResume?.enabled === false) return undefined;
  if (fromHeadersOrBody !== undefined) return fromHeadersOrBody;
  if (params.failureContext?.failureClass !== 'provider_quota') return undefined;
  if (desktopOwned) return undefined;
  const modelKey = await resolveSessionOrDefaultModelKey(
    params.getSession,
    params.failureContext,
    currentConfig.defaultModel,
  );
  return readBuiltinQuotaUsageRecoveryAtMs({
    modelKey,
    subscriptionQuota: params.input.subscriptionQuota,
    usesBuiltinAccountModel: params.input.usesBuiltinAccountModel,
    nowMs: params.input.nowMs,
  });
}
