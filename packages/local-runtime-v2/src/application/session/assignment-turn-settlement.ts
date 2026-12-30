import {
  resolveTurnWakeReasons,
  type InitializeTurnSystemOptions,
  type TurnWakeReason,
} from '../../service/turn-system/index.js';

type TurnSettlement = NonNullable<InitializeTurnSystemOptions['turnSettlement']>;
type BeforeStartTurnInput = Parameters<NonNullable<InitializeTurnSystemOptions['beforeStart']>>[0];

type ProactiveBriefSettlementStatus = 'completed' | 'failed' | 'aborted';

interface ProactiveBriefBeforeStartInput {
  readonly bunnyProactiveBriefBeforeStart?: (turn: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly wakeReasons: readonly TurnWakeReason[];
    readonly origin?: unknown;
    readonly source?: string;
    readonly sourceContext?: Readonly<Record<string, unknown>>;
    readonly channelAnchored?: boolean;
  }) => void;
  readonly bunnyProactiveBriefTurnSettled?: (turn: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly status: ProactiveBriefSettlementStatus;
  }) => void;
  readonly options: {
    readonly logger?: {
      warn(fields: Record<string, unknown>, message: string): void;
    };
  };
}

/**
 * Assigned task state reads the Turn's committed end, which lands after the
 * terminal event, so the state published for that event can still show the
 * admitted Turn. Settlement is the first point where the read is current;
 * the other settlement participants run unchanged after the notice. Only the
 * Turns of coordinator-owned Sessions are noticed: a coordinator's own Session
 * and a task Session; every other Turn settles without entering assignment code.
 */
export function withAssignmentTurnSettlement(
  assignment: {
    readonly owns: (sessionId: string) => Promise<boolean>;
    readonly settled: (sessionId: string, turnId: string) => void;
    readonly proactiveBriefSettled?: (turn: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly status: ProactiveBriefSettlementStatus;
    }) => void;
  },
  next: TurnSettlement | undefined,
): TurnSettlement {
  const settleProactive = (turn: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly status: ProactiveBriefSettlementStatus;
  }) => {
    try {
      assignment.proactiveBriefSettled?.(turn);
    } catch {
      // Proactive brief recovery must not fail the required settlement path.
    }
  };
  return {
    settle: async (input) => {
      settleProactive(input);
      try {
        if (await assignment.owns(input.sessionId))
          assignment.settled(input.sessionId, input.turnId);
      } catch {
        // A task-state refresh must not fail the required settlement path.
      }
      await next?.settle(input);
    },
    ...(next?.abandon || assignment.proactiveBriefSettled
      ? {
          abandon: async (turn) => {
            settleProactive({ ...turn, status: 'aborted' });
            await next?.abandon?.(turn);
          },
        }
      : {}),
  };
}

export function withSessionIdleTurnSettlement(
  base: TurnSettlement,
  onSessionTurnSettled?: (sessionId: string) => void,
): TurnSettlement {
  if (!onSessionTurnSettled) return base;
  const notify = (sessionId: string) => {
    try {
      onSessionTurnSettled(sessionId);
    } catch {
      // Best-effort Cron wake must not fail Turn settlement.
    }
  };
  return {
    settle: async (turn) => {
      await base.settle(turn);
      notify(turn.sessionId);
    },
    ...(base.abandon
      ? {
          abandon: async (turn) => {
            await base.abandon?.(turn);
            notify(turn.sessionId);
          },
        }
      : {}),
  };
}

export function prepareProactiveBriefBeforeStart(
  input: ProactiveBriefBeforeStartInput,
  turnInput: BeforeStartTurnInput,
): void {
  if (!input.bunnyProactiveBriefBeforeStart || turnInput.signal.aborted) return;
  try {
    const wakeReasons = resolveTurnWakeReasons({
      provenance: {
        source: turnInput.source,
        ...(turnInput.sourceContext ? { sourceContext: turnInput.sourceContext } : {}),
        routingFingerprint: turnInput.source,
      },
      ...(turnInput.immediateSendBatch ? { immediateSendBatch: turnInput.immediateSendBatch } : {}),
      input: turnInput.input,
    });
    input.bunnyProactiveBriefBeforeStart({
      sessionId: turnInput.sessionId,
      turnId: turnInput.turnId,
      wakeReasons,
      origin: turnInput.sourceContext?.origin ?? turnInput.input.origin,
      ...(turnInput.source ? { source: turnInput.source } : {}),
      ...(turnInput.sourceContext ? { sourceContext: turnInput.sourceContext } : {}),
      channelAnchored: Boolean(
        turnInput.input.channelContext ||
        turnInput.input.queuedMessages?.some((message) => message.channelContext),
      ),
    });
  } catch (error) {
    input.options.logger?.warn(
      { error: String(error), sessionId: turnInput.sessionId, turnId: turnInput.turnId },
      'Proactive brief pre-start preparation failed; continuing turn normally',
    );
  }
}

export function settleFailedProactiveBriefBeforeStart(
  input: ProactiveBriefBeforeStartInput,
  turnInput: Pick<BeforeStartTurnInput, 'sessionId' | 'turnId'>,
  status: 'failed' | 'aborted',
): void {
  try {
    input.bunnyProactiveBriefTurnSettled?.({
      sessionId: turnInput.sessionId,
      turnId: turnInput.turnId,
      status,
    });
  } catch (error) {
    input.options.logger?.warn(
      { error: String(error), sessionId: turnInput.sessionId, turnId: turnInput.turnId, status },
      'Proactive brief pre-start failure compensation failed',
    );
  }
}
