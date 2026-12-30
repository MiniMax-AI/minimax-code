import type {
  InitializeTurnSystemOptions,
  RequestCompactionInput,
  RequestCompactionResult,
  TurnFailureProjection,
} from '../../contracts.js';
import type { SessionOperationGate } from '../../lifecycle/session-operation-gate.js';
import type {
  AdmitTurnInput,
  AdmitTurnResult,
  TurnRepository,
} from '../../persistence/contracts.js';
import type {
  ExecutionCoordinator,
  TurnController,
  TurnSessionCapabilities,
} from '../contracts.js';

/** Which Sessions the context reset applies to: Bunny's unarchived main conversation (1.1). */
export interface ContextResetPolicy {
  eligible(sessionId: string): Promise<boolean>;
  /**
   * A reset that held the Session ended, completed or failed, and released it: what waits for
   * the Session to go idle can go on. Never changes the reset; a throw is ignored.
   */
  ended?(reset: ContextResetEnd): void;
}

/** A reset that ended: its Session and Turn, and the ID a completed one answered with. */
export interface ContextResetEnd {
  readonly sessionId: string;
  readonly turnId: string;
  readonly compactionId?: string;
}

export interface ContextResetOptions {
  readonly repository: Pick<TurnRepository, 'admit' | 'settle' | 'isSessionDeleting'>;
  readonly controller: TurnController;
  readonly coordinator: Pick<ExecutionCoordinator, 'compact' | 'failAdmission'>;
  readonly failures: TurnFailureProjection;
  readonly operations: Pick<SessionOperationGate, 'tryAcquireExclusive'>;
  readonly onBeginSettlement?: (sessionId: string, turnId: string) => void;
  readonly sessions: Pick<TurnSessionCapabilities, 'has'>;
  readonly logger?: Pick<NonNullable<InitializeTurnSystemOptions['logger']>, 'info'>;
  readonly contextReset?: ContextResetPolicy;
  readonly turnSettlement?: InitializeTurnSystemOptions['turnSettlement'];
}

export function resetAdmission(
  input: RequestCompactionInput,
  turnId: string,
  candidateCreatedAtMs: number,
): AdmitTurnInput {
  return {
    sessionId: input.sessionId,
    turnId,
    busyReason: 'compaction',
    inputDigest: `bunny-context-reset:${turnId}`,
    inputMetadata: { attachmentCount: 0, hasContent: false },
    candidateCreatedAtMs,
    priority: { kind: 'fifo', candidateCreatedAtMs },
    // The reset goes ahead of queued messages and leaves the queue unpaused (3.3).
    bypassPriorityFence: true,
    consumeQueuePause: true,
  };
}

export function retriesAdmission(
  admitted: Exclude<AdmitTurnResult, { readonly status: 'accepted' }>,
) {
  return (
    admitted.status !== 'duplicate' &&
    (admitted.reason === 'active-turn' || admitted.reason === 'compaction-active')
  );
}

export function rejection(
  admitted: Exclude<AdmitTurnResult, { readonly status: 'accepted' }>,
): RequestCompactionResult {
  if (admitted.status === 'duplicate') {
    return { accepted: false, reason: 'duplicate', turnId: admitted.turnId };
  }
  return { accepted: false, reason: admitted.reason };
}

export async function waitAtMost(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      settledQuietly(promise),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function settledQuietly(promise: Promise<void>): Promise<void> {
  try {
    await promise;
  } catch {
    // Only the moment it settles matters.
  }
}
