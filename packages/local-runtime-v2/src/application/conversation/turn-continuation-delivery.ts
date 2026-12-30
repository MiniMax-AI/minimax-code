import type { AbortSessionReq } from '@mavis/protocol/local';
import { normalizeAbortSource } from '@mavis/agent-core/pi-turn-runner';
import {
  writeQueryCollapseView,
  type QueryCollapseState,
  type SessionFrame,
  type SessionStreamService,
} from '../../service/session-system/index.js';
import {
  type AgentHostTurnOutcome,
  type ContinueTurnResult,
  type TurnService,
} from '../../service/turn-system/index.js';
import {
  taskChildConcurrencyRejectionFor,
  taskChildResumeRejection,
  taskChildResumeRequestedTurnId,
  type TaskChildResumeBindingPort,
  type TaskChildResumePort,
  type TaskChildResumeRejection,
} from './task-child-resume-port.js';

const continuationObservations = new WeakSet<Promise<void>>();

interface TurnContinuationDeliveryServiceOptions {
  readonly turns: Pick<TurnService, 'continueTurn'>;
  readonly stream: Pick<SessionStreamService, 'reserve' | 'write'>;
  readonly queryCollapse: {
    readonly resolve: (sessionId: string, turnId: string) => Promise<string>;
    readonly start: QueryCollapseState['start'];
  };
  /** Binds a continue click in a finished task child Session to its owner. */
  readonly taskChildResume?: TaskChildResumePort;
}

export type TurnContinuationDeliveryResult =
  | {
      readonly accepted: true;
      readonly turnId: string;
      readonly completion: Promise<AgentHostTurnOutcome>;
      readonly frames: AsyncIterableIterator<SessionFrame>;
    }
  | Exclude<ContinueTurnResult, { readonly accepted: true }>
  | TaskChildResumeRejection;

export interface TurnContinuationDeliveryOptions {
  readonly signal?: AbortSignal;
  readonly remoteControl?: boolean;
  readonly unattended?: boolean;
}

export interface TurnContinuationDelivery {
  open(
    sessionId: string,
    options?: TurnContinuationDeliveryOptions,
  ): Promise<TurnContinuationDeliveryResult>;
}

export class TurnContinuationDeliveryService implements TurnContinuationDelivery {
  constructor(private readonly options: TurnContinuationDeliveryServiceOptions) {}

  async open(
    sessionId: string,
    options?: TurnContinuationDeliveryOptions,
  ): Promise<TurnContinuationDeliveryResult> {
    if (options?.signal?.aborted) {
      return { accepted: false, reason: 'unavailable' };
    }
    const reservation = this.options.stream.reserve(sessionId);
    let binding: TaskChildResumeBindingPort | undefined;
    try {
      const resume = await this.options.taskChildResume?.prepare({ childSessionId: sessionId });
      if (resume?.kind === 'rejected') {
        reservation.discardIfEmpty();
        return taskChildResumeRejection(resume);
      }
      binding = resume?.kind === 'resume' ? resume.binding : undefined;
      const result = await this.options.turns.continueTurn({
        sessionId,
        ...taskChildResumeRequestedTurnId(binding, undefined),
        ...(options?.remoteControl ? { remoteControl: true } : {}),
        ...(options?.unattended ? { unattended: true } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
        onAccepted: async ({ turnId }) => {
          // Before the reservation binds: a row that cannot be persisted must
          // reject the admission instead of leaving an unbound Turn behind.
          await binding?.accept(turnId);
          reservation.bindTurn(turnId);
          await startContinuationQuery(this.options, sessionId, turnId);
        },
      });
      if (!result.accepted) {
        // Read before the claim is released: an admission rejection carries no
        // occupancy of its own, and the cap is what the user has to act on.
        const concurrency = await taskChildConcurrencyRejectionFor(
          this.options.taskChildResume,
          sessionId,
          result.reason,
        );
        await binding?.fail(new Error(`Turn continuation was rejected: ${result.reason}`));
        reservation.discardIfEmpty();
        return concurrency ?? result;
      }
      binding?.registerCompletion({ turnId: result.turnId, completion: result.completion });
      continuationObservations.add(
        completeAfterSettlement(result.completion, reservation.complete),
      );
      return {
        accepted: true,
        turnId: result.turnId,
        completion: result.completion,
        frames: reservation.source,
      };
    } catch (error) {
      await binding?.fail(error);
      reservation.discardIfEmpty();
      throw error;
    }
  }
}

async function startContinuationQuery(
  options: TurnContinuationDeliveryServiceOptions,
  sessionId: string,
  turnId: string,
): Promise<void> {
  try {
    const queryKey = await options.queryCollapse.resolve(sessionId, turnId);
    const state = await options.queryCollapse.start({
      sessionId,
      queryKey,
      currentTurnId: turnId,
    });
    writeQueryCollapseView(options.stream, state);
  } catch {
    // Query collapse is an optional display sidecar and cannot reject continuation admission.
  }
}

async function completeAfterSettlement(
  completion: Promise<unknown>,
  complete: () => void,
): Promise<void> {
  try {
    await completion;
  } finally {
    complete();
  }
}

export interface PreparedAbortSession {
  readonly preflightInitiator: 'model_switch' | 'turn_continuation' | undefined;
  readonly effectiveReason: string;
  readonly abortSource: ReturnType<typeof normalizeAbortSource>;
}

export function prepareAbortSession(req: AbortSessionReq): PreparedAbortSession {
  const preflightInitiator =
    req.reason === 'model_switch' || req.reason === 'turn_continuation' ? req.reason : undefined;
  const effectiveReason = req.reason ?? 'user';
  return {
    preflightInitiator,
    effectiveReason,
    abortSource: normalizeAbortSource(effectiveReason),
  };
}

export function buildSessionAbortInput(input: {
  readonly req: AbortSessionReq;
  readonly prepared: PreparedAbortSession;
  readonly onAcceptedGoalPause: () => Promise<void>;
}): Parameters<TurnService['abort']>[0] {
  const { req, prepared, onAcceptedGoalPause } = input;
  const initiator = prepared.preflightInitiator;
  const pausesGoal =
    prepared.abortSource === 'user_stop' || prepared.abortSource === 'session_leave';
  return {
    sessionId: req.id,
    ...(req.turnId ? { turnId: req.turnId } : {}),
    reason: prepared.effectiveReason,
    ...(initiator ? { initiator } : {}),
    // Leaving a conversation pauses its Goal exactly like an explicit
    // stop; only `user_stop` additionally cascades into background work.
    ...(pausesGoal ? { onAccepted: onAcceptedGoalPause } : {}),
  };
}
