import type { AppDb } from '../../../../infra/db/client.js';
import { queuePauses } from '../../../../infra/db/schema/queue.js';
import {
  QueueBatchEnqueueRejectedError,
  type CommittedQueueResult,
  type QueueCommittedFact,
  type QueueEnqueueBatchInput,
  type QueueEnqueueInput,
  type QueueEnqueueResult,
  type QueuePauseInput,
} from './contract.js';

/** The repository's own single-item pieces that a batch admission reuses. */
export interface QueueBatchEnqueueDeps {
  readonly nowMs: () => number;
  /** Validation, `clientRequestId` replay and front placement, unchanged. */
  enqueueInTransaction(
    db: AppDb,
    input: QueueEnqueueInput,
  ): CommittedQueueResult<QueueEnqueueResult | undefined>;
  pendingCount(db: AppDb, sessionId: string): number;
}

/**
 * All-or-nothing multi-item admission, in the caller's transaction.
 *
 * Owner: the steering requeue lane, which splits one discarded batch into one
 * item per reply target and must never expose a suffix of that set to a claim
 * while the earlier items exist only in memory. Every item runs the exact
 * single-item body, so only the transaction boundary differs from an ordinary
 * enqueue; a rejected item throws, which rolls the whole set back.
 */
export function enqueueBatchInTransaction(
  db: AppDb,
  input: QueueEnqueueBatchInput,
  deps: QueueBatchEnqueueDeps,
): CommittedQueueResult<readonly QueueEnqueueResult[]> {
  const { inputs } = input;
  if (inputs.length === 0) return { value: [], facts: [] };
  const sessionId = inputs[0]!.session.sessionId;
  if (inputs.some((one) => one.session.sessionId !== sessionId)) {
    throw new TypeError('Queue batch enqueue requires one session for every item');
  }
  if (input.pause && input.pause.sessionId !== sessionId) {
    throw new TypeError('Queue batch enqueue pause must target the items session');
  }
  const nowMs = deps.nowMs();
  const facts: QueueCommittedFact[] = [];
  const results: QueueEnqueueResult[] = [];
  for (const [index, one] of inputs.entries()) {
    const result = deps.enqueueInTransaction(db, one);
    if (result.value === undefined) {
      throw new QueueBatchEnqueueRejectedError(sessionId, index);
    }
    results.push(result.value);
    facts.push(...result.facts);
  }
  // Written after every item, inside the same transaction: no item of this set
  // is visible to a claim before its pause row exists.
  if (input.pause && deps.pendingCount(db, sessionId) > 0) {
    if (writeQueuePause(db, input.pause, nowMs)) {
      facts.push({ kind: 'execution-state-changed', sessionId, paused: true });
    }
  }
  return { value: results, facts };
}

/** Writes the Session pause row; true when this call created it. */
export function writeQueuePause(db: AppDb, input: QueuePauseInput, nowMs: number): boolean {
  return (
    db
      .insert(queuePauses)
      .values({
        sessionId: input.sessionId,
        cause: input.cause,
        triggerTurnId: input.triggerTurnId,
        pausedAtMs: nowMs,
      })
      .onConflictDoNothing({ target: queuePauses.sessionId })
      .run().changes > 0
  );
}
