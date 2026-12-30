import { AsyncLocalStorage } from 'node:async_hooks';

import type {
  ConversationEditAdmissionInput,
  ConversationEditAdmissionResult,
  InitializeTurnSystemOptions,
  TurnService,
  TurnSystemOwner,
} from './contracts.js';
import {
  createExecutionCoordinator,
  type ExecutionCoordinatorOptions,
} from './execution/execution.coordinator.js';
import { hasUserQueueInputSince } from './execution/message-query-authorship.js';
import { createSteerSessionService } from './execution/steering/steer-session.service.js';
import { createSideMessageDelivery } from './execution/steering/side-message/delivery.js';
import { createTurnController } from './execution/turn-controller/turn.controller.js';
import { createTurnExecutionService } from './execution/turn-execution.service.js';
import { createSessionOperationGate } from './lifecycle/session-operation-gate.js';
import { createSessionTurnDeletionService } from './lifecycle/session-turn-deletion.js';
import {
  createRecoveredQueueWake,
  createTurnReleasedSignal,
  type TurnReleasedSignal,
} from './lifecycle/turn-released-signal.js';
import { createTurnFactProjector } from './persistence/turn-fact-projector.js';
import { createTurnRepository } from './persistence/turn.repository.js';
import { createQueueDispatcher, type QueueDispatcher } from './queue.dispatcher.js';
import { createQueuedTurnCompletionRegistry } from './queued-turn-completion.js';
import {
  createSteeringRequeue,
  type SteeringRequeue,
} from './execution/steering/steering-requeue.js';
import { createSteeringTeardownCommit } from './execution/steering/steering-teardown-commit.js';
import { createTurnSubmissionService } from './turn-submission.service.js';
import { createHistoryMutationCapability } from './lifecycle/history-mutation-capability.js';
import { createCoordinatorExtensionSlot } from './lifecycle/coordinator-extension.js';
import type {
  QueueCommittedFact,
  QueueDispatchCapability,
  SessionMaintenanceGuard,
  SessionMaintenanceLease,
} from '../session-system/index.js';
import { createUserMessageId, SessionMaintenanceService } from '../session-system/index.js';
import type { TurnRecoveryTerminalFact, TurnRepository } from './persistence/contracts.js';
import type { SessionOperationGate } from './lifecycle/session-operation-gate.js';
import { createTurnContinuationService } from './execution/turn-continuation.service.js';

function createTurnInspection(
  repository: TurnRepository,
  execution: Pick<ReturnType<typeof createTurnExecutionService>, 'activeTurnId'>,
  controller: Pick<
    ReturnType<typeof createTurnController>,
    'hasPendingUserSteering' | 'backgroundTaskWait' | 'activeTurnProvenance'
  >,
  sessions: InitializeTurnSystemOptions['sessions'],
): NonNullable<TurnSystemOwner['inspection']> {
  return {
    backgroundTaskWait: (sessionId) => controller.backgroundTaskWait(sessionId),
    activeTurnId: (sessionId) => execution.activeTurnId(sessionId),
    activeTurnProvenance: (sessionId) => controller.activeTurnProvenance(sessionId),
    hasPendingUserSteering: (sessionId) => controller.hasPendingUserSteering(sessionId),
    hasQueuedUserInputSince: async (sessionId, sinceMs) =>
      hasUserQueueInputSince(await sessions.queue.submission.list(sessionId), sinceMs),
    activeTurn: async (sessionId) => {
      const active = await repository.findActiveTurn(sessionId);
      return active
        ? { ...active, locallyOwned: execution.activeTurnId(sessionId) === active.turnId }
        : undefined;
    },
    latestTurnActivity: (sessionId) => repository.findLatestTurnActivity(sessionId),
    latestExecutionTurn: (sessionId) => repository.findLatestExecutionTurn(sessionId),
    turnSafetyWithdrawal: (sessionId, turnId) =>
      repository.findTurnSafetyWithdrawal?.(sessionId, turnId) ?? Promise.resolve(undefined),
    turnIngressSource: (sessionId, turnId) =>
      repository.findTurnIngressSource?.(sessionId, turnId) ?? Promise.resolve(undefined),
    continuedFromTurnId: (sessionId, turnId) => repository.findTurnContinuedFrom(sessionId, turnId),
    previousTurnStartedAt: (sessionId, turnId) =>
      repository.findPreviousTurnStartedAt(sessionId, turnId),
  };
}

function hostPluginHookSessionOwnership(
  repository: TurnRepository,
): import('./contracts.js').TurnSystemHostCapabilities['pluginHookSessionOwnership'] {
  return {
    prepare: (input) => repository.preparePluginHookSessionOwnership(input),
    activate: (input) => repository.activatePluginHookSessionOwnership(input),
  };
}

/** Initializes one production Turn graph over the SessionSystem persistence owner. */
export async function initializeTurnSystem(
  options: InitializeTurnSystemOptions,
): Promise<TurnSystemOwner> {
  const coordinatorExtension = createCoordinatorExtensionSlot();
  const released = createTurnReleasedSignal();
  const recoveredQueueWake = createRecoveredQueueWake(released);
  const repository = createRuntimeTurnRepository(options, recoveredQueueWake.wake);
  const steeringRequeue = createRuntimeSteeringRequeue(options, released);
  const { controller, completions } = createQueuedTurnControl(options, repository, steeringRequeue);
  recoveredQueueWake.bindController(controller);
  const prepareQueuedExecution = createQueuedExecutionPreparation(options, completions);
  const operations = createSessionOperationGate();
  // A Session lifecycle fence owns the in-process admission gate, but its archive commit still
  // needs the persistent maintenance lease. Async context makes that re-entry owner-scoped while
  // unrelated Turns and mutations remain blocked.
  const exclusiveSession = new AsyncLocalStorage<string>();
  const maintenance = createOperationGatedMaintenance(
    repository,
    operations,
    released,
    (sessionId) => exclusiveSession.getStore() === sessionId,
  );
  const sessionEndMaintenance = new SessionMaintenanceService(maintenance);
  const host = await options.createHost({
    coordinatorExtension: coordinatorExtension.read,
    turnControl: controller,
    turnFacts: createTurnFactProjector(repository),
    pluginHookSessionOwnership: hostPluginHookSessionOwnership(repository),
  });
  const queue = options.sessions.queue.createDispatch(repository);
  const subagentSiblingWake = createSubagentSiblingWake(options.subagentConcurrency);
  const onBeginSettlement = beginTurnSettlement(completions, options.onTurnSettling);
  const coordinator = createExecutionCoordinator({
    host,
    repository,
    controller,
    preparation: options.sessions.agentProjection.preparation,
    failures: options.sessions.agentProjection.failures,
    onBeginSettlement,
    released,
    ...(subagentSiblingWake.afterSettlement
      ? { afterSettlement: subagentSiblingWake.afterSettlement }
      : {}),
    ...(options.beforeStart ? { beforeStart: options.beforeStart } : {}),
    // Decision v5: fallen steering commits before the Turn releases Session
    // ownership, so a stop-then-send Turn reads the rows (TS-75).
    steeringTeardown: steeringRequeue,
    ...(options.turnSettlement ? { turnSettlement: options.turnSettlement } : {}),
    wakesQueueWhileWaitingForUser: options.wakesQueueWhileWaitingForUser,
    ...(options.logger ? { logger: options.logger } : {}),
  });
  const execution = createTurnExecutionService({
    repository,
    controller,
    coordinator,
    preparation: options.sessions.agentProjection.preparation,
    failures: options.sessions.agentProjection.failures,
    operations,
    onBeginSettlement,
    onInterruptSendReleased: (sessionId) => released.publish(sessionId),
    sessions: {
      has: (sessionId) => options.sessions.sessions.repository.has(sessionId),
    },
    ...turnExecutionOverrides(options),
  });
  const continuation = createRuntimeTurnContinuation(options, execution);
  const messageDelivery = options.createMessageDelivery({
    execution: { execute: (input) => execution.submit(input) },
  });
  const trustedMessageDelivery = options.createMessageDelivery({
    execution: { execute: (input) => execution.submitTrusted(input) },
  });
  const recovery = createRuntimeRecoveryCoordinator(options, repository, subagentSiblingWake);
  const dispatcher: QueueDispatcher = createQueueDispatcher({
    queue,
    executor: messageDelivery.queue,
    onPreparing: prepareQueuedExecution,
    onExecution: completions.observe,
    isCancellationRequested: (item) =>
      item.requestedTurnId !== undefined &&
      completions.cancellationReason(item.sessionId, item.requestedTurnId) !== undefined,
    ...queueSelectionOverrides(options),
    ...(options.classifyQueuedItem ? { classifyQueuedItem: options.classifyQueuedItem } : {}),
    recoverState: recovery.recoverState,
  });
  subagentSiblingWake.bind(
    queue,
    dispatcher,
    recovery.requestSubagentRetry,
    recovery.recoverSubagentTaskOwners,
  );
  recovery.bind(dispatcher);
  const unsubscribeQueueFacts = options.sessions.queue.facts.subscribe(completions.handleFacts);
  const unsubscribeSubagentQueueFacts = options.subagentConcurrency
    ? options.sessions.queue.facts.subscribe(subagentSiblingWake.handleFacts)
    : () => undefined;
  const unsubscribeReleased = released.subscribe((sessionId) => dispatcher.dispatch(sessionId));
  const deletion = createSessionTurnDeletionService({
    repository,
    controller,
    dispatcher,
    operations,
    beginProcessDeletion: (sessionId) => options.sessions.sessions.deletion.begin(sessionId),
    completeProcessDeletion: (sessionId) => options.sessions.sessions.deletion.complete(sessionId),
    disposeRuntimeSession: options.disposeRuntimeSession,
  });
  const steer = createSteerSessionService({
    supportsSteering: options.supportsSteering,
    turns: execution,
    activation: messageDelivery.activation,
    receipts: repository,
    ...(options.sessionClio ? { sessionClio: options.sessionClio } : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
  const submissionOptions = turnSubmissionOptions(options);
  const createSubmission = (activation: typeof messageDelivery.activation) =>
    createTurnSubmissionService({
      activation,
      queue: options.sessions.queue.submission,
      dispatcher,
      completions,
      activeTurnId: (sessionId) => execution.activeTurnId(sessionId),
      ...submissionOptions,
    });
  const submission = createSubmission(messageDelivery.activation);
  const trustedSubmission = createSubmission(trustedMessageDelivery.activation);
  const historyMutation = createHistoryMutationCapability({
    sessions: options.sessions.sessions.historyMutation,
    harnessHistory: options.harnessHistory,
    forkProjections: options.forkProjections,
    rewindProjections: options.rewindProjections,
    activeTurnId: (sessionId) => execution.activeTurnId(sessionId),
    ...(options.onTurnDiffRewindSkipped
      ? { onTurnDiffRewindSkipped: options.onTurnDiffRewindSkipped }
      : {}),
  });
  const turns = createTurnFacade({
    execution,
    completions,
    historyMutation,
    submission,
    dispatcher,
    steer,
    continuation,
    deletion,
    receipts: repository,
    options,
  });
  let readyPromise: Promise<void> | undefined;
  let closed = false;
  let closePromise: Promise<void> | undefined;

  return {
    bindCoordinatorExtension: coordinatorExtension.bind,
    turns,
    ...subagentCapabilities(options.subagentConcurrency, recovery),
    sessionLifecycle: {
      runExclusive: async <T>(sessionId: string, operation: () => Promise<T>): Promise<T> => {
        const lease = operations.tryAcquireExclusive(sessionId);
        if (!lease) throw new Error(`Session lifecycle operation is already active: ${sessionId}`);
        try {
          return await exclusiveSession.run(sessionId, operation);
        } finally {
          lease.release();
        }
      },
      tryRunExclusive: (sessionId, operation) =>
        sessionEndMaintenance.tryRunExclusive(sessionId, operation),
    },
    pluginHookSessionOwnership: pluginHookSessionOwnership(repository),
    queueSteer: createRuntimeQueueSteer(queue, completions, prepareQueuedExecution),
    inspection: createTurnInspection(repository, execution, controller, options.sessions),
    processLifecycle: createProcessLifecycle(controller),
    maintenance,
    receipts: receiptReader(repository),
    trustedEditSubmission: createTrustedEditSubmission(trustedSubmission),
    ready: () => {
      readyPromise ??= closed ? Promise.resolve() : recovery.recoverPending();
      return readyPromise;
    },
    close: () => {
      if (closePromise) return closePromise;
      closed = true;
      unsubscribeReleased();
      unsubscribeQueueFacts();
      unsubscribeSubagentQueueFacts();
      completions.close();
      // Quiesce active Turns within a bounded window so responsive Turns finish
      // appending their in-flight toolResult before steering teardown appends user
      // rows, while hung Turns that ignore abort persist their steering to the
      // queue well within the utility process drain grace window.
      closePromise = settleShutdown(
        [
          recovery.close(),
          dispatcher.close(),
          controller.close(),
          ...(readyPromise ? [readyPromise] : []),
        ],
        steeringRequeue,
      );
      return closePromise;
    },
  };
}

/** User side messages: steer, else the Queue fallback of the same message. */
function createRuntimeSideMessageDelivery(
  options: Pick<InitializeTurnSystemOptions, 'sessions' | 'sideMessages'>,
  steer: ReturnType<typeof createSteerSessionService>,
  submission: ReturnType<typeof createTurnSubmissionService>,
  receipts: Pick<TurnRepository, 'findSteeringReceipt'>,
) {
  return createSideMessageDelivery({
    steer,
    submission,
    queue: options.sessions.queue.submission,
    receipts,
    ...(options.sideMessages?.faults ? { faults: options.sideMessages.faults } : {}),
    ...(options.sideMessages?.observe ? { observe: options.sideMessages.observe } : {}),
    ...(options.sideMessages?.undelivered ? { undelivered: options.sideMessages.undelivered } : {}),
    ...(options.sideMessages?.nowMs ? { nowMs: options.sideMessages.nowMs } : {}),
  });
}

type QueuedExecutionPreparation = ReturnType<
  typeof createQueuedTurnCompletionRegistry
>['prepareExecution'];

/**
 * Prepares a claimed queue item to run as `turnId` and tells the
 * `onQueuedTurnIdentity` owner when that id differs from the ids the item was
 * asked for or tried under before (a redelivery mints a fresh one).
 */
function createQueuedExecutionPreparation(
  options: Pick<InitializeTurnSystemOptions, 'onQueuedTurnIdentity'>,
  completions: Pick<ReturnType<typeof createQueuedTurnCompletionRegistry>, 'prepareExecution'>,
): QueuedExecutionPreparation {
  return (claim, turnId) => {
    completions.prepareExecution(claim, turnId);
    const previousTurnIds = [
      ...(claim.item.requestedTurnId ? [claim.item.requestedTurnId] : []),
      ...(claim.item.deliveryAttempts ?? []).map((attempt) => attempt.turnId),
    ].filter((previous) => previous !== turnId);
    if (previousTurnIds.length === 0) return;
    options.onQueuedTurnIdentity?.({ sessionId: claim.sessionId, turnId, previousTurnIds });
  };
}

function createRuntimeQueueSteer(
  queue: Pick<QueueDispatchCapability, 'prepareDelivery' | 'claimNext' | 'consume' | 'release'>,
  completions: Pick<ReturnType<typeof createQueuedTurnCompletionRegistry>, 'observe'>,
  prepareExecution: QueuedExecutionPreparation,
): TurnSystemOwner['queueSteer'] {
  return {
    prepareDelivery: (claim, turnId) => {
      prepareExecution(claim, turnId);
      return queue.prepareDelivery({
        sessionId: claim.sessionId,
        claimId: claim.claimId,
        turnId,
      });
    },
    observe: (claim, result) => completions.observe(claim, result),
    claim: ({ sessionId, itemId }) => queue.claimNext({ sessionId, itemId }),
    consume: async (claim, outcome) => {
      await queue.consume({
        sessionId: claim.sessionId,
        claimId: claim.claimId,
        reason: outcome.mode === 'activated' ? 'accepted' : 'injected',
      });
    },
    release: (claim) => queue.release({ sessionId: claim.sessionId, claimId: claim.claimId }),
  };
}

interface SubagentQueueWake {
  readonly afterSettlement?: ExecutionCoordinatorOptions['afterSettlement'];
  bind(
    queue: Pick<QueueDispatchCapability, 'listPendingSessionIds'>,
    dispatcher: Pick<QueueDispatcher, 'dispatch'>,
    requestRecovery: () => void,
    recoverTaskOwners: (sessionIds: readonly string[]) => Promise<void>,
  ): void;
  recoverQueuedTaskChildren(signal?: AbortSignal): Promise<boolean>;
  handleFacts(facts: readonly QueueCommittedFact[]): void;
}

function subagentCapabilities(
  subagentConcurrency: InitializeTurnSystemOptions['subagentConcurrency'],
  recovery: Pick<RuntimeRecoveryCoordinator, 'recoverQueuedSubagents'>,
): Pick<TurnSystemOwner, 'subagentOccupancy' | 'recoverQueuedSubagents'> {
  return {
    recoverQueuedSubagents: recovery.recoverQueuedSubagents,
    ...(subagentConcurrency
      ? {
          subagentOccupancy: (parentSessionId: string) =>
            subagentConcurrency.occupancy(parentSessionId),
        }
      : {}),
  };
}

function createSubagentSiblingWake(
  subagentConcurrency: InitializeTurnSystemOptions['subagentConcurrency'],
): SubagentQueueWake {
  let wakeQueuedSiblings: ((releasedSessionId: string) => Promise<void>) | undefined;
  let recoverQueuedTaskChildren: ((signal?: AbortSignal) => Promise<boolean>) | undefined;
  let requestRecovery: (() => void) | undefined;
  const afterSettlement: ExecutionCoordinatorOptions['afterSettlement'] | undefined =
    subagentConcurrency
      ? async ({ sessionId }) => {
          await wakeQueuedSiblings?.(sessionId);
        }
      : undefined;
  return {
    ...(afterSettlement ? { afterSettlement } : {}),
    bind: (queue, dispatcher, nextRequestRecovery, nextRecoverTaskOwners) => {
      if (!subagentConcurrency) return;
      requestRecovery = nextRequestRecovery;
      wakeQueuedSiblings = (releasedSessionId) =>
        subagentConcurrency.wakeQueuedSiblings({
          releasedSessionId,
          queue,
          dispatch: (sessionId) => dispatcher.dispatch(sessionId),
        });
      recoverQueuedTaskChildren = (signal) =>
        subagentConcurrency.recoverQueuedTaskChildren({
          ...(signal ? { signal } : {}),
          queue,
          dispatch: (sessionId) => dispatcher.dispatch(sessionId),
          recoverTaskOwners: nextRecoverTaskOwners,
        });
    },
    recoverQueuedTaskChildren: async (signal) =>
      (await recoverQueuedTaskChildren?.(signal)) ?? false,
    handleFacts: (facts) => {
      if (
        facts.some(
          (fact) =>
            fact.kind === 'requeued' &&
            fact.admissionReason === 'policy:subagent:concurrency-limit',
        )
      ) {
        requestRecovery?.();
      }
    },
  };
}

/** Optional Queue-selection policies the product owner may leave unbound. */
function queueSelectionOverrides(options: InitializeTurnSystemOptions) {
  return {
    ...(options.classifyQueuedItem ? { classifyQueuedItem: options.classifyQueuedItem } : {}),
    ...(options.shouldYieldFifoPosition
      ? { shouldYieldFifoPosition: options.shouldYieldFifoPosition }
      : {}),
  };
}

function pluginHookSessionOwnership(
  repository: TurnRepository,
): TurnSystemOwner['pluginHookSessionOwnership'] {
  return {
    latest: (sessionId) => repository.findLatestPluginHookSessionOwnership(sessionId),
    tryClaimSessionEnd: (input) => repository.tryClaimPluginHookSessionEnd(input),
    completeSessionEnd: (input) => repository.completePluginHookSessionEnd(input),
  };
}

function turnExecutionOverrides(options: InitializeTurnSystemOptions) {
  return {
    ...(options.submissionPreparation
      ? { submissionPreparation: options.submissionPreparation }
      : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.makeTurnId ? { makeTurnId: options.makeTurnId } : {}),
    ...(options.userStop ? { userStop: options.userStop } : {}),
    ...(options.contextReset ? { contextReset: options.contextReset } : {}),
    ...(options.turnSettlement ? { turnSettlement: options.turnSettlement } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  };
}

function createRuntimeSteeringRequeue(
  options: InitializeTurnSystemOptions,
  released: TurnReleasedSignal,
): SteeringRequeue {
  const projectDisplay = options.commitSteeringTeardownProjection;
  return createSteeringRequeue({
    queue: options.sessions.queue.submission,
    released,
    ...(projectDisplay
      ? {
          teardown: createSteeringTeardownCommit({
            projectDisplay,
            canonicalHistory: options.sessions.canonicalHistory,
            ...(options.receiverIsCoordinator
              ? { receiverIsCoordinator: options.receiverIsCoordinator }
              : {}),
            ...(options.nowMs ? { nowMs: options.nowMs } : {}),
            ...(options.logger ? { logger: options.logger } : {}),
            ...(options.onSteeringTeardownCommitted
              ? { onMessageDurable: options.onSteeringTeardownCommitted }
              : {}),
          }),
        }
      : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
}

function createRuntimeTurnContinuation(
  options: InitializeTurnSystemOptions,
  execution: Parameters<typeof createTurnContinuationService>[0]['execution'],
): ReturnType<typeof createTurnContinuationService> {
  return createTurnContinuationService({
    history: options.sessions.canonicalHistory,
    execution,
    harness: options.harnessHistory,
    previousTurn: {
      readTerminal: (sessionId) =>
        options.sessions.sessions.repository.readAgentTurnTerminal(sessionId),
    },
    ...(options.logger ? { logger: options.logger } : {}),
  });
}

function turnSubmissionOptions(options: InitializeTurnSystemOptions) {
  return {
    ...(options.makeTurnId ? { makeTurnId: options.makeTurnId } : {}),
    ...(options.onQueueWakeFailure ? { onQueueWakeFailure: options.onQueueWakeFailure } : {}),
    ...(options.resolveChannelInputModel
      ? { resolveChannelInputModel: options.resolveChannelInputModel }
      : {}),
    ...(options.queueSubmissionRejections
      ? { queueSubmissionRejections: options.queueSubmissionRejections }
      : {}),
    ...(options.sessionClio ? { sessionClio: options.sessionClio } : {}),
  };
}

function createRuntimeTurnRepository(
  options: InitializeTurnSystemOptions,
  onQueueWake: (sessionId: string) => void,
): TurnRepository {
  return createTurnRepository({
    onQueueWake,
    db: options.db,
    priorityFence: options.sessions.queue.priorityFence,
    sessionAdmission: options.sessions.sessions.deletion.turnAdmission,
    ...(options.admissionPolicy ? { admissionPolicy: options.admissionPolicy } : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.makeLeaseId ? { makeLeaseId: options.makeLeaseId } : {}),
    ...(options.makeDeletionOwnerId ? { makeDeletionOwnerId: options.makeDeletionOwnerId } : {}),
    ...(options.isLeaseOwnerAlive ? { isLeaseOwnerAlive: options.isLeaseOwnerAlive } : {}),
    ...(options.isLeaseOwnerCurrent ? { isLeaseOwnerCurrent: options.isLeaseOwnerCurrent } : {}),
  });
}

interface RuntimeRecoveryCoordinator {
  readonly recoverState: () => Promise<void>;
  /** Queued Task children are scanned only once released (see `subagentQueueReleased`). */
  recoverPending(): Promise<void>;
  /** Not awaited by `close()`: startup recovery bounds its own wait and aborts `signal`. */
  recoverQueuedSubagents(signal?: AbortSignal): Promise<void>;
  bind(dispatcher: Pick<QueueDispatcher, 'recoverPending'>): void;
  requestSubagentRetry(): void;
  recoverSubagentTaskOwners(sessionIds: readonly string[]): Promise<void>;
  close(): Promise<void>;
}

function createRuntimeRecoveryCoordinator(
  options: InitializeTurnSystemOptions,
  repository: Pick<TurnRepository, 'recoverProcessRestart'>,
  subagentQueueWake: Pick<SubagentQueueWake, 'recoverQueuedTaskChildren'>,
): RuntimeRecoveryCoordinator {
  const pendingDeletionSessionIds = new Set<string>();
  let recoverDispatcher: (() => Promise<void>) | undefined;
  let inFlightRecovery: Promise<void> | undefined;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let liveSessionsRemain = false;
  let pendingTaskOwners = false;
  let retryDesktopSubagentQueue = false;
  // Queued Task children are dispatched only once startup recovery reached
  // them, or a wake of this process asked for a retry: a reconciliation retry
  // (a failed deletion, live Sessions) must not start them earlier, nor at all
  // under the quarantined startup policy.
  let subagentQueueReleased = false;
  let lastTaskRecoveryState: string | undefined;
  const pendingRecoveredTurnIds = new Set<string>();
  let closed = false;

  const schedule = () => {
    if (closed || recoveryTimer) return;
    const delayMs = Math.max(1, Math.floor(options.runtimeRecoveryRetryMs ?? 10_000));
    recoveryTimer = setTimeout(() => void runScheduledRecovery(), delayMs);
    recoveryTimer.unref?.();
  };

  const resumePendingDeletions = async (): Promise<void> => {
    for (const sessionId of [...pendingDeletionSessionIds]) {
      if (closed) return;
      if (!options.resumeSessionDeletion) continue;
      try {
        await options.resumeSessionDeletion(sessionId);
        pendingDeletionSessionIds.delete(sessionId);
      } catch (error) {
        options.onRuntimeRecoveryFailure?.({ sessionId, error });
      }
    }
  };

  const reconcileRecoveredTaskTurns = async (force: boolean): Promise<void> => {
    if (!force && pendingRecoveredTurnIds.size === 0) return;
    pendingTaskOwners = (await options.onRuntimeRecovery?.([...pendingRecoveredTurnIds])) === true;
    pendingRecoveredTurnIds.clear();
  };

  const recoverState = async (): Promise<void> => {
    const restarted = await repository.recoverProcessRestart({
      processStartedAtMs: options.processStartedAtMs,
    });
    for (const fact of restarted.terminalFacts) pendingRecoveredTurnIds.add(fact.turnId);
    for (const sessionId of restarted.pendingDeletionSessionIds ?? []) {
      pendingDeletionSessionIds.add(sessionId);
    }
    const protectedSessionIds = [...(restarted.liveSessionIds ?? []), ...pendingDeletionSessionIds];
    await options.sessions.sessions.recovery.recoverPreviousProcess({
      processStartedAtMs: options.processStartedAtMs,
      ...(protectedSessionIds.length > 0 ? { protectedSessionIds } : {}),
      ...sessionRecoveryEvidence(restarted.terminalFacts),
    });
    const taskRecoveryState = JSON.stringify([...protectedSessionIds].sort());
    if (taskRecoveryState !== lastTaskRecoveryState || pendingRecoveredTurnIds.size > 0) {
      await reconcileRecoveredTaskTurns(true);
      lastTaskRecoveryState = taskRecoveryState;
    } else if (pendingTaskOwners) {
      pendingTaskOwners = (await options.pollRuntimeRecovery?.()) === true;
    }
    liveSessionsRemain = (restarted.liveSessionIds?.length ?? 0) > 0;
  };

  const runRecovery = async (): Promise<void> => {
    if (!recoverDispatcher) throw new Error('Runtime recovery dispatcher is not bound');
    await recoverDispatcher();
    if (closed) return;
    if (subagentQueueReleased) {
      retryDesktopSubagentQueue = false;
      retryDesktopSubagentQueue ||= await subagentQueueWake.recoverQueuedTaskChildren();
    }
    await resumePendingDeletions();
    if (
      liveSessionsRemain ||
      pendingTaskOwners ||
      pendingDeletionSessionIds.size > 0 ||
      (retryDesktopSubagentQueue && subagentQueueReleased)
    ) {
      schedule();
    }
  };

  const recoverPending = async (): Promise<void> => {
    const recovery = runRecovery();
    inFlightRecovery = recovery;
    try {
      await recovery;
    } finally {
      inFlightRecovery = undefined;
    }
  };

  const runScheduledRecovery = async (): Promise<void> => {
    recoveryTimer = undefined;
    if (closed) return;
    try {
      await recoverPending();
    } catch (error) {
      options.onRuntimeRecoveryFailure?.({ sessionId: '<runtime>', error });
      schedule();
    }
  };

  const recoverQueuedSubagents = async (signal?: AbortSignal): Promise<void> => {
    if (closed || signal?.aborted) return;
    subagentQueueReleased = true;
    const retry = await subagentQueueWake.recoverQueuedTaskChildren(signal);
    if (closed || signal?.aborted) return;
    retryDesktopSubagentQueue = retry;
    if (retryDesktopSubagentQueue) schedule();
  };

  const recoverSubagentTaskOwners = async (sessionIds: readonly string[]): Promise<void> => {
    if (sessionIds.length === 0) return;
    const restarted = await repository.recoverProcessRestart({
      processStartedAtMs: currentRecoveryObservationMs(options),
      sessionIds,
    });
    for (const fact of restarted.terminalFacts) pendingRecoveredTurnIds.add(fact.turnId);
    await reconcileRecoveredTaskTurns(false);
  };

  return {
    recoverState,
    recoverPending,
    recoverQueuedSubagents,
    bind: (dispatcher) => {
      recoverDispatcher = () =>
        dispatcher.recoverPending({ processStartedAtMs: options.processStartedAtMs });
    },
    requestSubagentRetry: () => {
      retryDesktopSubagentQueue = true;
      subagentQueueReleased = true;
      schedule();
    },
    recoverSubagentTaskOwners,
    close: async () => {
      closed = true;
      if (recoveryTimer) clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
      if (inFlightRecovery) await inFlightRecovery;
    },
  };
}

function sessionRecoveryEvidence(terminalFacts: readonly TurnRecoveryTerminalFact[]): {
  readonly terminalFacts?: readonly TurnRecoveryTerminalFact[];
} {
  return terminalFacts.length > 0 ? { terminalFacts } : {};
}

function currentRecoveryObservationMs(options: InitializeTurnSystemOptions): number {
  const observedAtMs = options.nowMs?.() ?? Date.now();
  if (!Number.isFinite(observedAtMs)) {
    throw new TypeError('runtime recovery observation time must be finite');
  }
  return Math.max(options.processStartedAtMs, observedAtMs);
}

function createTrustedEditSubmission(
  trustedSubmission: ReturnType<typeof createTurnSubmissionService>,
): TurnSystemOwner['trustedEditSubmission'] {
  return {
    submit: async (
      request: ConversationEditAdmissionInput,
    ): Promise<ConversationEditAdmissionResult> => {
      const messageKey = `edit:${request.operationId}`;
      const userMessageId = createUserMessageId({ sessionId: request.sessionId, messageKey });
      const result = await trustedSubmission.submit({
        sessionId: request.sessionId,
        input: { text: request.content, attachments: request.attachments },
        allowQueue: false,
        provenance: {
          source: 'conversation-mutation',
          routingFingerprint: `conversation-edit:${request.operationId}`,
          sourceContext: {
            clientRequestId: request.operationId,
            ...(request.remoteControl === true ? { remoteControl: true } : {}),
          },
        },
        clientRequestId: request.operationId,
        userMessageId,
        delivery: {
          messageKey,
          userMessageId,
          ...(request.displayAttachments ? { displayAttachments: request.displayAttachments } : {}),
        },
      });
      return { ...result, userMessageId };
    },
  };
}

/** Keep pending Queue cancellation and future in-process ownership in one graph. */
function createQueuedTurnControl(
  options: Pick<
    InitializeTurnSystemOptions,
    | 'logger'
    | 'nowMs'
    | 'onActiveTurnCountChanged'
    | 'onBackgroundTaskWaitChanged'
    | 'steeringObserver'
  >,
  repository: ReturnType<typeof createRuntimeTurnRepository>,
  steeringRequeue: ReturnType<typeof createRuntimeSteeringRequeue>,
) {
  const completions = createQueuedTurnCompletionRegistry();
  const controller = createTurnController({
    renew: repository.renew,
    onBackgroundTaskWaitChanged: options.onBackgroundTaskWaitChanged,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.onActiveTurnCountChanged
      ? { onActiveTurnCountChanged: options.onActiveTurnCountChanged }
      : {}),
    onRegister: completions.beginExecution,
    onSteeringAdmitted: options.steeringObserver?.admitted,
    onSteeringDiscarded: (batch) => {
      try {
        options.steeringObserver?.discarded?.(batch);
      } catch {
        // Observation never changes where unconsumed steering goes.
      }
      steeringRequeue.discard(batch);
    },
    ...(options.logger ? { logger: options.logger } : {}),
  });
  return { controller, completions };
}

function createTurnFacade(input: {
  readonly completions: ReturnType<typeof createQueuedTurnCompletionRegistry>;
  readonly execution: ReturnType<typeof createTurnExecutionService>;
  readonly submission: ReturnType<typeof createTurnSubmissionService>;
  readonly dispatcher: ReturnType<typeof createQueueDispatcher>;
  readonly steer: ReturnType<typeof createSteerSessionService>;
  readonly continuation: ReturnType<typeof createTurnContinuationService>;
  readonly deletion: ReturnType<typeof createSessionTurnDeletionService>;
  readonly historyMutation: ReturnType<typeof createHistoryMutationCapability>;
  readonly receipts: Pick<TurnRepository, 'findSteeringReceipt'>;
  readonly options: Pick<
    InitializeTurnSystemOptions,
    'onQueueWakeFailure' | 'sessions' | 'sideMessages'
  >;
}): TurnService {
  const sideMessages = createRuntimeSideMessageDelivery(
    input.options,
    input.steer,
    input.submission,
    input.receipts,
  );
  return {
    prepareSideChat: (request) => input.historyMutation.prepareSideChat(request),
    fork: (request) => input.historyMutation.fork(request),
    inspectForkBoundary: (request) => input.historyMutation.inspectForkBoundary(request),
    rewind: (request) => input.historyMutation.rewind(request),
    submit: (request) => input.submission.submit(request),
    resumeUserInput: (request) => input.submission.resumeUserInput(request),
    inspectContinuation: (sessionId) => input.continuation.inspect(sessionId),
    continueTurn: (request) => input.continuation.continueTurn(request),
    requestCompaction: (request) => input.execution.requestCompaction(request),
    abort: async (request) => {
      const pending = request.turnId
        ? input.completions.requestCancellation(request.sessionId, request.turnId, request.reason)
        : false;
      if (pending)
        queueMicrotask(
          () => void wakeCancelledQueue(input.dispatcher, input.options, request.sessionId),
        );
      const result = await abortQueuedExecution(input, request);
      if (
        pending &&
        request.turnId &&
        input.completions.isPending(request.sessionId, request.turnId) &&
        (result.status === 'not-running' || result.status === 'turn-mismatch')
      ) {
        await request.onAccepted?.();
        return { status: 'aborted', turnId: request.turnId };
      }
      return result;
    },
    steer: (request) => input.steer.steer(request),
    deliverSideMessage: (request, callOptions) => sideMessages.deliver(request, callOptions),
    dispatchSessionQueue: (sessionId) => input.dispatcher.continuePaused(sessionId),
    dispatchQueue: (sessionId) => input.dispatcher.dispatch(sessionId),
    sessionDeletion: (sessionId, cleanup) => input.deletion.run(sessionId, cleanup),
  };
}

/** Retried Queue work keeps the original caller identity while its controller owns a new Turn. */
async function abortQueuedExecution(
  input: Pick<Parameters<typeof createTurnFacade>[0], 'execution' | 'completions'>,
  request: Parameters<TurnService['abort']>[0],
) {
  const turnId = request.turnId
    ? input.completions.executionTurnId(request.sessionId, request.turnId)
    : undefined;
  const result = await input.execution.abort(turnId ? { ...request, turnId } : request);
  return turnId && request.turnId && 'turnId' in result
    ? { ...result, turnId: request.turnId }
    : result;
}

async function wakeCancelledQueue(
  dispatcher: Pick<QueueDispatcher, 'dispatch'>,
  options: Pick<InitializeTurnSystemOptions, 'onQueueWakeFailure'>,
  sessionId: string,
): Promise<void> {
  // A cancellation can race the final await of claim release. Request another
  // drain now; the dispatcher's wake counter serializes it after that release.
  try {
    await dispatcher.dispatch(sessionId);
  } catch (error) {
    try {
      options.onQueueWakeFailure?.({ sessionId, error });
    } catch {
      // Diagnostics cannot turn a handled wake failure into an unhandled rejection.
    }
  }
}

function createOperationGatedMaintenance(
  repository: Pick<
    TurnRepository,
    'tryAcquireSessionMaintenance' | 'renewSessionMaintenance' | 'releaseSessionMaintenance'
  >,
  operations: Pick<SessionOperationGate, 'tryEnter'>,
  released: Pick<TurnReleasedSignal, 'publish'>,
  isExclusiveSessionOwner: (sessionId: string) => boolean,
): SessionMaintenanceGuard {
  const permits = new Map<string, { readonly release: () => void }>();
  const ownedFencePermit = { release: () => undefined };
  return {
    tryAcquireSessionMaintenance: async (sessionId) => {
      const ownsExclusiveSession = isExclusiveSessionOwner(sessionId);
      const permit = ownsExclusiveSession ? ownedFencePermit : operations.tryEnter(sessionId);
      if (!permit) return undefined;
      try {
        const lease = await repository.tryAcquireSessionMaintenance(sessionId);
        if (!lease) {
          permit.release();
          return undefined;
        }
        permits.set(maintenanceLeaseKey(lease), permit);
        return lease;
      } catch (error) {
        permit.release();
        throw error;
      }
    },
    renewSessionMaintenance: (lease) => repository.renewSessionMaintenance(lease),
    releaseSessionMaintenance: async (lease) => {
      const key = maintenanceLeaseKey(lease);
      const permit = permits.get(key);
      try {
        await repository.releaseSessionMaintenance(lease);
      } finally {
        permits.delete(key);
        permit?.release();
      }
      await released.publish(lease.sessionId);
    },
  };
}

function maintenanceLeaseKey(lease: SessionMaintenanceLease): string {
  return `${lease.sessionId}\0${lease.leaseId}`;
}

const SHUTDOWN_STEERING_QUIESCE_MS = 1_500;

async function settleShutdown(
  operations: readonly Promise<void>[],
  steeringRequeue?: Pick<ReturnType<typeof createSteeringRequeue>, 'drain'>,
): Promise<void> {
  const settledPromise = Promise.allSettled(operations);
  let quiescedInTime = false;
  if (steeringRequeue) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const settledFlag = async (): Promise<true> => {
        await settledPromise;
        return true;
      };
      quiescedInTime = await Promise.race([
        settledFlag(),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), SHUTDOWN_STEERING_QUIESCE_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!quiescedInTime) {
      await Promise.allSettled([steeringRequeue.drain({ unreleasedRoute: 'requeue' })]);
    }
  }
  const results = [...(await settledPromise)];
  if (steeringRequeue) {
    results.push(
      ...(await Promise.allSettled([
        steeringRequeue.drain(quiescedInTime ? undefined : { unreleasedRoute: 'requeue' }),
      ])),
    );
  }
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure) throw failure.reason;
}

function createProcessLifecycle(
  controller: ReturnType<typeof createTurnController>,
): TurnSystemOwner['processLifecycle'] {
  return {
    counts: () => controller.counts(),
    beginDrain: () => controller.beginDrain(),
    tryBeginDrainIfIdle: () => controller.tryBeginDrainIfIdle(),
  };
}

function receiptReader(repository: TurnRepository): TurnSystemOwner['receipts'] {
  return {
    findReceipt: (turnId) => repository.findReceipt(turnId),
    findClientRequestBindings: (input) => repository.findClientRequestBindings(input),
  };
}

const MAX_SETTLED_TURN_KEYS = 1024;

/**
 * Settlement first closes admission cancellation, then releases per-Turn holds
 * (Mini App memory, Workspace prewarm). Guarded so a force-released Turn and a
 * later late-unwinding Host promise cannot fire onTurnSettling twice.
 */
function beginTurnSettlement(
  completions: { beginSettlement(sessionId: string, turnId: string): void },
  onTurnSettling: InitializeTurnSystemOptions['onTurnSettling'],
): (sessionId: string, turnId: string) => void {
  const settledKeys = new Set<string>();
  return (sessionId, turnId) => {
    const key = `${sessionId}\u0000${turnId}`;
    if (settledKeys.has(key)) return;
    settledKeys.add(key);
    if (settledKeys.size > MAX_SETTLED_TURN_KEYS) {
      const oldest = settledKeys.values().next().value;
      if (oldest !== undefined) settledKeys.delete(oldest);
    }
    completions.beginSettlement(sessionId, turnId);
    try {
      onTurnSettling?.({ sessionId, turnId });
    } catch {
      // onTurnSettling is non-throwing by contract; never block settlement.
    }
  };
}
