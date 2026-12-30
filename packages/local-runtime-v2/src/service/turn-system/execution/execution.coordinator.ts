import {
  describeEvalTurnAbort,
  type AgentHost,
  type AgentHostTurnOutcome,
  type CompactionOutcome,
} from '@mavis/harness';
import type { QueuePauseCause } from '../../session-system/index.js';
import type {
  InitializeTurnSystemOptions,
  TurnFailureProjection,
  TurnPreparationProjection,
} from '../contracts.js';
import type {
  AcceptedAgentTurn,
  AcceptedCompactionTurn,
  ExecutionCoordinator,
  RegisterAcceptedTurnInput,
  TurnController,
} from './contracts.js';
import {
  allowsPostStopQueueResumeOnAbort,
  pausesQueueOnAbort,
  wakesQueueOnAbort,
} from './queue-pause-on-abort.js';
import type { TurnReleasedSignal } from '../lifecycle/turn-released-signal.js';
import type { TurnRepository, TurnTerminalOutcome } from '../persistence/contracts.js';

export interface ExecutionCoordinatorOptions {
  readonly host: AgentHost;
  readonly repository: Pick<TurnRepository, 'settle'>;
  readonly controller: Pick<TurnController, 'complete' | 'isForceReleased'>;
  readonly preparation: TurnPreparationProjection;
  readonly failures: TurnFailureProjection;
  readonly released: Pick<TurnReleasedSignal, 'publish'>;
  readonly beforeStart?: InitializeTurnSystemOptions['beforeStart'];
  /** Closes admission cancellation before any terminal persistence or release await. */
  readonly onBeginSettlement?: (sessionId: string, turnId: string) => void;
  /** Best-effort observer invoked only after this Turn's exact durable settlement commits. */
  readonly afterSettlement?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly outcome: TurnTerminalOutcome;
  }) => Promise<void>;
  /**
   * Decision v5 pre-release steering commit: runs after the Host outcome
   * resolved (the assistant tail is already reconciled) and before the
   * terminal repository settlement, so the settle→complete pair stays
   * adjacent and a stop-then-send Turn admitted after the release reads the
   * fallen steering rows. The sink is bounded and non-throwing by contract;
   * even a misbehaving sink never blocks the settlement.
   */
  readonly steeringTeardown?: {
    commitDiscardedBeforeRelease(input: {
      readonly sessionId: string;
      readonly turnId: string;
    }): Promise<void>;
    /**
     * Read-only probe for discarded steering of the Turn that is not durable
     * yet. Missing means none; a throwing probe counts as pending.
     */
    hasPendingForTurn?(input: { readonly sessionId: string; readonly turnId: string }): boolean;
  };
  readonly turnSettlement?: {
    settle(input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly status: 'completed' | 'failed' | 'aborted';
    }): Promise<void>;
    /**
     * Called once this coordinator has exhausted its settle retries. No later
     * attempt will run for this Turn, so the product must release anything it
     * pinned for it.
     */
    abandon?(input: { readonly sessionId: string; readonly turnId: string }): Promise<void>;
  };
  /**
   * Sessions whose queue still runs while a question waits for the user, such as a
   * coordinator's main conversation. Every other Session keeps queued messages until the
   * user answers; absent or failing, no Session is woken.
   */
  readonly wakesQueueWhileWaitingForUser?:
    | ((sessionId: string) => boolean | Promise<boolean>)
    | undefined;
  /** Best-effort diagnostics; a failing logger never changes a Turn outcome. */
  readonly logger?: ExecutionCoordinatorLogger;
}

interface ExecutionCoordinatorLogger {
  warn(fields: Record<string, unknown>, message: string): void;
  error?(fields: Record<string, unknown>, message: string): void;
  debug?(fields: Record<string, unknown>, message: string): void;
}

/**
 * Settles Turn ownership after AgentHost completes. AgentHost exclusively owns
 * runtime Session/history/stream projection. Pre-Host preparation explicitly
 * projects its started state and terminal failures through SessionSystem.
 */
export function createExecutionCoordinator(
  options: ExecutionCoordinatorOptions,
): ExecutionCoordinator {
  return {
    startTurn: async ({ turn, request, executionStart, beforeHost, compensate }) => {
      return {
        completion: executeAgentTurn(options, {
          turn,
          request,
          executionStart,
          beforeHost,
          compensate,
        }),
      };
    },
    failTurn: async ({ turn, error, provenance }) => ({
      completion: settlePreHostFailure(options, turn, error, provenance),
    }),
    failAdmission: async ({ admission, error, provenance }) => ({
      completion: settleFailedAdmission(options, admission, error, provenance),
    }),
    compact: async (input) => {
      let outcome: CompactionOutcome;
      try {
        outcome = await options.host.compact(input);
      } catch (error) {
        outcome = { status: 'failed', error };
      }
      return settleCompaction(options, input.lease, outcome);
    },
  };
}

async function executeAgentTurn(
  options: ExecutionCoordinatorOptions,
  {
    turn,
    request,
    executionStart,
    beforeHost,
    compensate,
  }: Parameters<ExecutionCoordinator['startTurn']>[0],
): Promise<AgentHostTurnOutcome> {
  let beforeCapabilityCapture: (() => void) | undefined;
  try {
    await executionStart;
    turn.signal.throwIfAborted();
    if (beforeHost) {
      await options.preparation.projectStarted({
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        turnSequence: turn.acceptedSequence,
        eventId: `${turn.turnId}:pre-host-started`,
        provenance: { source: request.provenance.source },
      });
      turn.signal.throwIfAborted();
      await beforeHost(turn.signal);
    }
    beforeCapabilityCapture = await prepareTurnStart(options, turn, request);
    turn.signal.throwIfAborted();
  } catch (error) {
    try {
      await compensate?.();
    } catch (compensationError) {
      if (turn.signal.aborted) {
        return settleAgentTurn(options, turn, request, runHost(options, turn, request));
      }
      return settlePreHostFailure(
        options,
        turn,
        new AggregateError([error, compensationError], 'Pre-host preparation compensation failed', {
          cause: error,
        }),
      );
    }
    if (turn.signal.aborted) {
      return settleAgentTurn(options, turn, request, runHost(options, turn, request));
    }
    return settlePreHostFailure(options, turn, error, originOf(request));
  }
  return settleAgentTurn(
    options,
    turn,
    request,
    runHost(options, turn, request, beforeCapabilityCapture),
  );
}

async function prepareTurnStart(
  options: ExecutionCoordinatorOptions,
  turn: AcceptedAgentTurn,
  request: Parameters<AgentHost['run']>[0]['request'],
): Promise<(() => void) | undefined> {
  turn.signal.throwIfAborted();
  if (!options.beforeStart) return;
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(turn.signal.reason);
    turn.signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const guard = await Promise.race([
      options.beforeStart({
        input: request.input,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        turnSequence: turn.acceptedSequence,
        source: request.provenance.source,
        ...(request.provenance.sourceContext
          ? { sourceContext: request.provenance.sourceContext }
          : {}),
        ...(request.immediateSendBatch ? { immediateSendBatch: request.immediateSendBatch } : {}),
        signal: turn.signal,
      }),
      cancelled,
    ]);
    return guard ?? undefined;
  } finally {
    turn.signal.removeEventListener('abort', abort);
  }
}

async function runHost(
  options: ExecutionCoordinatorOptions,
  turn: AcceptedAgentTurn,
  request: Parameters<AgentHost['run']>[0]['request'],
  beforeCapabilityCapture?: () => void,
): Promise<AgentHostTurnOutcome> {
  if (turn.signal.aborted) {
    // The display input and Query may already be committed before Host entry.
    // Project their terminal fact while keeping cancelled work out of AgentHost.
    const error = await projectPreHostTerminal(options.failures, turn, turn.signal.reason, {
      status: 'aborted',
      abortInitiator: describeEvalTurnAbort({ signal: turn.signal }).abortInitiator,
      provenance: originOf(request),
    });
    return error
      ? { status: 'failed', error }
      : { status: 'aborted', reason: String(turn.signal.reason) };
  }
  return options.host.run({
    lease: turn,
    request,
    ...(beforeCapabilityCapture ? { beforeCapabilityCapture } : {}),
  });
}

async function resolveTurnWakeQueue(
  options: ExecutionCoordinatorOptions,
  turn: AcceptedAgentTurn,
  request: Parameters<AgentHost['run']>[0]['request'],
  outcome: AgentHostTurnOutcome,
): Promise<boolean> {
  if (outcome.status === 'aborted') return wakesQueueOnAbort(turn.signal.reason);
  if (outcome.status !== 'completed') return false;
  if (outcome.waitingForUser !== true || request.provenance.source === 'thread-goal') return true;
  return wakesQueueWhileWaitingForUser(options, turn.sessionId);
}

async function settleAgentTurn(
  options: ExecutionCoordinatorOptions,
  turn: AcceptedAgentTurn,
  request: Parameters<AgentHost['run']>[0]['request'],
  pending: Promise<AgentHostTurnOutcome>,
): Promise<AgentHostTurnOutcome> {
  let outcome: AgentHostTurnOutcome;
  let settlementStarted = false;
  try {
    outcome = await pending;
  } catch (error) {
    // Ended by force (context reset spec 3.2): it was already settled as stopped.
    const forced = settleIfForceReleased(options, turn, false);
    if (forced) return forced;
    outcome = { status: 'failed', error };
    // Close admission cancellation before the failure projection.
    options.onBeginSettlement?.(turn.sessionId, turn.turnId);
    settlementStarted = true;
    await projectPostHostFailure(options, turn, error, originOf(request));
  }
  const forced = settleIfForceReleased(options, turn, settlementStarted);
  if (forced) return forced;
  const settlementOptions = settlementStarted
    ? { ...options, onBeginSettlement: undefined }
    : options;
  const settlementError = await settleAndRelease(settlementOptions, {
    turn,
    outcome: outcome.status,
    controllerTurn: turn,
    wakeQueue: await resolveTurnWakeQueue(options, turn, request, outcome),
  });
  return settlementError ? { status: 'failed', error: settlementError } : outcome;
}

function settleIfForceReleased(
  options: Pick<ExecutionCoordinatorOptions, 'controller' | 'onBeginSettlement'>,
  turn: Pick<AcceptedAgentTurn, 'sessionId' | 'turnId'>,
  settlementStarted: boolean,
): AgentHostTurnOutcome | undefined {
  if (!options.controller.isForceReleased?.(turn.sessionId, turn.turnId)) return undefined;
  if (!settlementStarted) options.onBeginSettlement?.(turn.sessionId, turn.turnId);
  return { status: 'aborted', reason: 'force-released' };
}

async function wakesQueueWhileWaitingForUser(
  options: ExecutionCoordinatorOptions,
  sessionId: string,
): Promise<boolean> {
  try {
    return (await options.wakesQueueWhileWaitingForUser?.(sessionId)) === true;
  } catch {
    return false;
  }
}

/**
 * A rejected Host run may have died before writing its own terminal Session
 * state (for example when a full disk fails that write), which would leave the
 * Session `started` forever. Project the failure once more while this Turn
 * still holds its durable lock and in-process owner. When the Host already
 * wrote its terminal, the Session state fence rejects this write as a
 * conflict: an expected no-op that never changes the Turn outcome.
 */
async function projectPostHostFailure(
  options: ExecutionCoordinatorOptions,
  turn: AcceptedAgentTurn,
  error: unknown,
  provenance: TurnOrigin,
): Promise<void> {
  try {
    await options.failures.project({
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      turnSequence: turn.acceptedSequence,
      eventId: `${turn.turnId}:post-host-failed`,
      error,
      provenance,
    });
  } catch (projectionError) {
    try {
      options.logger?.debug?.(
        {
          event: 'turn_post_host_failure_projection_skipped',
          session_id: turn.sessionId,
          turn_id: turn.turnId,
          error: describeError(projectionError),
        },
        '[local-runtime-v2] Post-Host failure projection skipped',
      );
    } catch {
      // Diagnostics must never change the Turn outcome.
    }
  }
}

async function settlePreHostFailure(
  options: ExecutionCoordinatorOptions,
  turn: AcceptedAgentTurn,
  error: unknown,
  provenance?: TurnOrigin,
): Promise<Extract<AgentHostTurnOutcome, { readonly status: 'failed' }>> {
  const projectionError = await projectPreHostTerminal(options.failures, turn, error, {
    provenance,
  });
  const settlementError = await settleAndRelease(options, {
    turn,
    outcome: 'failed',
    controllerTurn: turn,
    wakeQueue: true,
  });
  return {
    status: 'failed',
    error: settlementError ?? projectionError ?? error,
  };
}

async function settleFailedAdmission(
  options: ExecutionCoordinatorOptions,
  admission: RegisterAcceptedTurnInput,
  error: unknown,
  provenance?: TurnOrigin,
): Promise<Extract<AgentHostTurnOutcome, { readonly status: 'failed' }>> {
  options.onBeginSettlement?.(admission.sessionId, admission.turnId);
  const projectionError = await projectPreHostTerminal(options.failures, admission, error, {
    provenance,
  });
  const settlementError = await settleAndRelease(options, {
    turn: admission,
    outcome: 'failed',
    wakeQueue: true,
  });
  return {
    status: 'failed',
    error: settlementError ?? projectionError ?? error,
  };
}

async function settleCompaction(
  options: ExecutionCoordinatorOptions,
  turn: AcceptedCompactionTurn,
  outcome: CompactionOutcome,
): Promise<CompactionOutcome> {
  const settlementError = await settleAndRelease(options, {
    turn,
    outcome: compactionTerminal(outcome),
    controllerTurn: turn,
    wakeQueue: true,
  });
  return settlementError ? { status: 'failed', error: settlementError } : outcome;
}

async function projectPreHostTerminal(
  failures: TurnFailureProjection,
  turn: Pick<RegisterAcceptedTurnInput, 'sessionId' | 'turnId' | 'acceptedSequence'>,
  error: unknown,
  {
    status,
    abortInitiator,
    provenance,
  }: {
    readonly status?: 'aborted';
    readonly abortInitiator?: string | undefined;
    readonly provenance?: TurnOrigin;
  } = {},
): Promise<unknown | undefined> {
  const input = {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    turnSequence: turn.acceptedSequence,
    eventId: `${turn.turnId}:pre-host-${status ?? 'failed'}`,
    error,
    ...(status ? { status } : {}),
    ...(abortInitiator ? { abortInitiator } : {}),
    ...(provenance ? { provenance } : {}),
  };
  try {
    await failures.project(input);
    return undefined;
  } catch {
    try {
      await failures.project(input);
      return undefined;
    } catch (projectionError) {
      return projectionError;
    }
  }
}

async function publishQueueReleaseSafely(
  options: ExecutionCoordinatorOptions,
  sessionId: string,
): Promise<void> {
  try {
    await options.released.publish(sessionId);
  } catch {
    // Durable settlement makes a later Queue wake retry-safe.
  }
}

function resolveQueuePauseCutoffAtMs(
  queuePauseCause: ReturnType<typeof terminalQueuePauseCause>,
  controllerTurn: AcceptedAgentTurn | AcceptedCompactionTurn | undefined,
): number | undefined {
  return queuePauseCause === 'user-stop' &&
    controllerTurn?.busyReason === 'turn' &&
    allowsPostStopQueueResumeOnAbort(controllerTurn.signal.reason)
    ? controllerTurn.abortedAtMs
    : undefined;
}

async function settleAndRelease(
  options: ExecutionCoordinatorOptions,
  input: {
    readonly turn: Pick<
      RegisterAcceptedTurnInput,
      'sessionId' | 'turnId' | 'leaseId' | 'busyReason' | 'acceptedAtMs'
    >;
    readonly outcome: TurnTerminalOutcome;
    readonly controllerTurn?: AcceptedAgentTurn | AcceptedCompactionTurn;
    readonly wakeQueue: boolean;
  },
): Promise<unknown | undefined> {
  if (input.controllerTurn) {
    options.onBeginSettlement?.(input.turn.sessionId, input.turn.turnId);
    // Decision v5: fallen steering commits here — the Host outcome already
    // resolved, so the assistant tail is reconciled, and the terminal
    // repository settlement has not run yet, so concurrent admissions still
    // observe the active Turn. Committing before the settle keeps the
    // settle→complete pair adjacent: an admission racing that gap would pass
    // the repository gate and then fail controller registration, consuming
    // the queued item pre-host.
    await commitDiscardedSteering(options, input.turn);
  }
  const queuePauseCause = terminalQueuePauseCause(input);
  const queuePauseCutoffAtMs = resolveQueuePauseCutoffAtMs(queuePauseCause, input.controllerTurn);
  const settlement = await settleRepository(options.repository, {
    sessionId: input.turn.sessionId,
    turnId: input.turn.turnId,
    leaseId: input.turn.leaseId,
    outcome: input.outcome,
    ...(queuePauseCause ? { queuePauseCause } : {}),
    ...(queuePauseCutoffAtMs !== undefined ? { queuePauseCutoffAtMs } : {}),
  });
  if (settlement.error) {
    await releaseUnsettledTurn(options, input, settlement.error);
    return settlement.error;
  }
  if (input.controllerTurn) options.controller.complete(input.controllerTurn);
  await notifyAfterSettlement(options, settlement.value, input.turn, input.outcome);
  const productSettlementError = await settleProductTurnIfRequired(
    options,
    settlement.value,
    input,
  );
  if (shouldWakeQueue(settlement.value, productSettlementError, input)) {
    await publishQueueReleaseSafely(options, input.turn.sessionId);
  }
  return productSettlementError ?? staleSettlementOwnershipError(settlement.value, input.turn);
}

async function settleProductTurnIfRequired(
  options: ExecutionCoordinatorOptions,
  settlement: Awaited<ReturnType<ExecutionCoordinatorOptions['repository']['settle']>> | undefined,
  input: {
    readonly turn: Pick<RegisterAcceptedTurnInput, 'sessionId' | 'turnId' | 'busyReason'>;
    readonly outcome: TurnTerminalOutcome;
  },
): Promise<unknown | undefined> {
  if (!shouldSettleProductTurn(settlement, input.turn)) return undefined;
  return settleRequiredProductTurn(options.turnSettlement, {
    sessionId: input.turn.sessionId,
    turnId: input.turn.turnId,
    status: input.outcome,
  });
}

function staleSettlementOwnershipError(
  settlement: Awaited<ReturnType<ExecutionCoordinatorOptions['repository']['settle']>> | undefined,
  turn: Pick<RegisterAcceptedTurnInput, 'sessionId' | 'turnId'>,
): Error | undefined {
  return settlement?.status === 'stale-owner'
    ? new Error(`Turn settlement lost ownership: ${turn.sessionId}/${turn.turnId}`)
    : undefined;
}

/**
 * Terminal persistence failed after its retry. The repository keeps a pending
 * settlement that the next admission recovers inside its own transaction,
 * failing the Turn and applying the same Queue pause, so the durable lock heals
 * itself. The in-process owner has no such recovery: left registered, a stop
 * times out and every later send or rewind of the Session fails until the
 * Runtime restarts. Release it here unless discarded steering of this Turn is
 * still unpersisted. No Queue wake: nothing durable changed, and the next
 * admission must recover the lock and pause first.
 */
async function releaseUnsettledTurn(
  options: ExecutionCoordinatorOptions,
  input: {
    readonly turn: Pick<RegisterAcceptedTurnInput, 'sessionId' | 'turnId' | 'busyReason'>;
    readonly outcome: TurnTerminalOutcome;
    readonly controllerTurn?: AcceptedAgentTurn | AcceptedCompactionTurn;
  },
  error: unknown,
): Promise<void> {
  const release = !hasUnpersistedSteering(options, input.turn);
  // The decision and the release stay synchronous: no await in between.
  if (release && input.controllerTurn) options.controller.complete(input.controllerTurn);
  logSettlementPersistenceFailure(options, input, error, release);
  if (release && input.turn.busyReason === 'turn' && options.turnSettlement) {
    await abandonProductTurn(options.turnSettlement, input.turn);
  }
}

function hasUnpersistedSteering(
  options: ExecutionCoordinatorOptions,
  turn: Pick<RegisterAcceptedTurnInput, 'sessionId' | 'turnId'>,
): boolean {
  const steering = options.steeringTeardown;
  if (!steering?.hasPendingForTurn) return false;
  try {
    return steering.hasPendingForTurn({ sessionId: turn.sessionId, turnId: turn.turnId });
  } catch {
    // Unknown durability: keep the owner rather than let the next Turn overtake it.
    return true;
  }
}

function logSettlementPersistenceFailure(
  options: ExecutionCoordinatorOptions,
  input: {
    readonly turn: Pick<RegisterAcceptedTurnInput, 'sessionId' | 'turnId' | 'busyReason'>;
    readonly outcome: TurnTerminalOutcome;
  },
  error: unknown,
  ownerReleased: boolean,
): void {
  const logger = options.logger;
  if (!logger) return;
  try {
    const fields = {
      event: 'turn_settlement_persist_failed',
      session_id: input.turn.sessionId,
      turn_id: input.turn.turnId,
      busy_reason: input.turn.busyReason,
      outcome: input.outcome,
      owner_released: ownerReleased,
      error: describeError(error),
    };
    const message = '[local-runtime-v2] Turn settlement persistence failed';
    if (logger.error) logger.error(fields, message);
    else logger.warn(fields, message);
  } catch {
    // Diagnostics must never change the Turn outcome.
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function notifyAfterSettlement(
  options: ExecutionCoordinatorOptions,
  settlement: Awaited<ReturnType<TurnRepository['settle']>> | undefined,
  turn: Pick<RegisterAcceptedTurnInput, 'sessionId' | 'turnId'>,
  outcome: TurnTerminalOutcome,
): Promise<void> {
  if (settlement?.status !== 'settled') return;
  try {
    await options.afterSettlement?.({
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      outcome,
    });
  } catch {
    // Settlement is durable; recovery can retry any best-effort observer work.
  }
}

/**
 * Decision v5: fallen steering commits between the Host outcome (tail
 * reconciled) and the terminal settlement. Fail-open: the settlement must
 * never hang on the sink, so any misbehavior defers to the detached lane.
 */
async function commitDiscardedSteering(
  options: ExecutionCoordinatorOptions,
  turn: Pick<RegisterAcceptedTurnInput, 'sessionId' | 'turnId'>,
): Promise<void> {
  if (!options.steeringTeardown) return;
  try {
    await options.steeringTeardown.commitDiscardedBeforeRelease({
      sessionId: turn.sessionId,
      turnId: turn.turnId,
    });
  } catch {
    // The detached post-release lane still owns the batch.
  }
}

function terminalQueuePauseCause(input: {
  readonly turn: Pick<RegisterAcceptedTurnInput, 'busyReason' | 'foreground'>;
  readonly outcome: TurnTerminalOutcome;
  readonly controllerTurn?: AcceptedAgentTurn | AcceptedCompactionTurn;
}): QueuePauseCause | undefined {
  if (input.turn.busyReason !== 'turn' || input.turn.foreground !== true) return undefined;
  if (input.outcome === 'failed') return 'turn-final-failure';
  if (
    input.outcome === 'aborted' &&
    input.controllerTurn?.busyReason === 'turn' &&
    pausesQueueOnAbort(input.controllerTurn.signal.reason)
  ) {
    return 'user-stop';
  }
  return undefined;
}

function shouldSettleProductTurn(
  settlement: Awaited<ReturnType<TurnRepository['settle']>> | undefined,
  turn: Pick<RegisterAcceptedTurnInput, 'busyReason'>,
): boolean {
  return settlement?.status === 'settled' && turn.busyReason === 'turn';
}

function shouldWakeQueue(
  settlement: Awaited<ReturnType<TurnRepository['settle']>> | undefined,
  productSettlementError: unknown | undefined,
  input: {
    readonly outcome: TurnTerminalOutcome;
    readonly controllerTurn?: AcceptedAgentTurn | AcceptedCompactionTurn;
    readonly wakeQueue: boolean;
  },
): boolean {
  const wakesAfterStop =
    input.outcome === 'aborted' &&
    settlement?.status === 'settled' &&
    settlement.wakeQueue === true;
  return (
    settlement?.status !== 'stale-owner' &&
    !productSettlementError &&
    (wakesAfterStop ||
      (input.wakeQueue &&
        (input.outcome !== 'aborted' ||
          (input.controllerTurn !== undefined &&
            wakesQueueOnAbort(input.controllerTurn.signal.reason)))))
  );
}

async function settleRequiredProductTurn(
  settlement: ExecutionCoordinatorOptions['turnSettlement'],
  input: Parameters<NonNullable<ExecutionCoordinatorOptions['turnSettlement']>['settle']>[0],
): Promise<unknown | undefined> {
  if (!settlement) return undefined;
  try {
    await settlement.settle(input);
    return undefined;
  } catch {
    try {
      await settlement.settle(input);
      return undefined;
    } catch (error) {
      // Both attempts are spent, so nothing else will settle this Turn. Only
      // here does the product learn its Turn-scoped state is never completing.
      await abandonProductTurn(settlement, input);
      return error;
    }
  }
}

async function abandonProductTurn(
  settlement: NonNullable<ExecutionCoordinatorOptions['turnSettlement']>,
  input: { readonly sessionId: string; readonly turnId: string },
): Promise<void> {
  try {
    await settlement.abandon?.({ sessionId: input.sessionId, turnId: input.turnId });
  } catch {
    // The settle failure above stays the reported outcome for this Turn.
  }
}

async function settleRepository(
  repository: Pick<TurnRepository, 'settle'>,
  input: Parameters<TurnRepository['settle']>[0],
): Promise<{
  readonly value?: Awaited<ReturnType<TurnRepository['settle']>>;
  readonly error?: unknown;
}> {
  try {
    return { value: await repository.settle(input) };
  } catch {
    try {
      return { value: await repository.settle(input) };
    } catch (error) {
      return { error };
    }
  }
}

function compactionTerminal(outcome: CompactionOutcome): TurnTerminalOutcome {
  if (outcome.status === 'aborted') return 'aborted';
  if (outcome.status === 'failed') return 'failed';
  return 'completed';
}

type TurnOrigin = { readonly source: string };

/** Display projections only need where the Turn came from, never its routing data. */
function originOf(request: Parameters<AgentHost['run']>[0]['request']): TurnOrigin {
  return { source: request.provenance.source };
}
