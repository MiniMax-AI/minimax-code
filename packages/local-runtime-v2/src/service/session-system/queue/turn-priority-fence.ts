import type { OrdinaryQuestionnaireResponseOrigin } from '@mavis/shared/questionnaire';
import { and, asc, eq, gt, isNull, lte, lt, min, ne, not, notInArray, or, sql } from 'drizzle-orm';

import { queueSessionFilter, queueStatusFilter } from '../../../infra/db/queue-storage.js';
import type { AppDb } from '../../../infra/db/client.js';
import { queueItems, queuePauses } from '../../../infra/db/schema/queue.js';
import type { TurnAdmissionPriority, TurnAdmissionPriorityFence } from '../contracts.js';
import type { QueueCommittedFactSink } from './committed-service.js';
import type { QueuePause } from './repo/contract.js';

const QUESTIONNAIRE_RESPONSE_ORIGIN_KIND: OrdinaryQuestionnaireResponseOrigin['kind'] =
  'questionnaire-response';

function liveQueueItemFilter(sessionId: string, atMs: number) {
  return and(
    queueSessionFilter(sessionId),
    queueStatusFilter('queued', 'claimed'),
    or(
      queueStatusFilter('claimed'),
      isNull(queueItems.expiresAtMs),
      gt(queueItems.expiresAtMs, atMs),
    ),
  );
}

/**
 * Matches only user-authored Queue items (composer message, questionnaire answer,
 * code review, or inbound IM user message), excluding autonomous producers
 * (`cron`, `background-task`, `thread-goal`, `communication`, `task`, or `api`
 * carrying a system/task-report `origin`) and anything marked `unattended`, such as
 * an `automatic_timeout` questionnaire answer. Uses SQLite `IS` so missing JSON fields
 * evaluate to boolean `0`/`1` rather than SQL `NULL` under `NOT (...)`. An unreadable
 * row (`json_valid` false) never counts as user input, so it pauses conservatively
 * instead of making `json_extract` abort the settlement transaction.
 */
function userResumedQueueItemFilter() {
  // Legacy rows may leave the `source` column NULL and keep the source in dataJson.
  const source = sql`COALESCE(${queueItems.source}, ${queueMessageField('$.source')})`;
  // COALESCE(..., 0) keeps the result a definite 0/1, so an unknown source counts
  // as autonomous under NOT and pauses conservatively.
  return sql`COALESCE((
    json_valid(${queueItems.dataJson}) = 1
    AND (
      ${source} IN ('questionnaire', 'code_review')
      OR ${source} LIKE 'channel:%'
      OR (
        ${source} = 'api'
        AND (
          ${queueMessageField('$.message.origin')} IS NULL
          OR ${queueMessageField('$.message.origin.kind')} IS ${QUESTIONNAIRE_RESPONSE_ORIGIN_KIND}
        )
      )
    )
    AND ${queueMessageField('$.message.unattended')} IS NOT 1
  ), 0) = 1`;
}

/** Reads a JSON field only from a valid row; SQLite does not short-circuit `AND`. */
function queueMessageField(path: string) {
  return sql`CASE WHEN json_valid(${queueItems.dataJson}) THEN json_extract(${queueItems.dataJson}, ${path}) END`;
}

/**
 * Gives already-enqueued work priority without leaking Queue persistence into
 * TurnSystem. Exact Queue claims and explicit retry continuations bypass the
 * durable Pause; ordinary candidates are fenced by Queue order.
 */
export function createQueueTurnAdmissionPriorityFence(
  options: {
    readonly facts?: QueueCommittedFactSink;
  } = {},
): TurnAdmissionPriorityFence {
  return {
    blocksInTransaction: blocksQueueCandidate,
    acceptedInTransaction: (db, input) => {
      if (!input.consumeQueuePause) return { facts: [] };
      const row = db
        .select()
        .from(queuePauses)
        .where(eq(queuePauses.sessionId, input.sessionId))
        .get();
      if (!row) return { facts: [] };
      db.delete(queuePauses).where(eq(queuePauses.sessionId, input.sessionId)).run();
      const revokeToken: QueuePause = {
        cause: row.cause as QueuePause['cause'],
        triggerTurnId: row.triggerTurnId,
        pausedAtMs: row.pausedAtMs,
      };
      return {
        revokeToken,
        facts: [
          {
            kind: 'execution-state-changed',
            sessionId: input.sessionId,
            paused: false,
          },
        ],
      };
    },
    settledInTransaction: (db, input) => {
      if (!input.cause) return [];
      const pauseCutoffAtMs =
        input.cause === 'user-stop' &&
        input.pauseCutoffAtMs !== undefined &&
        Number.isFinite(input.pauseCutoffAtMs)
          ? input.pauseCutoffAtMs
          : undefined;
      const activeItemFilter = liveQueueItemFilter(input.sessionId, input.pausedAtMs);
      if (
        !shouldRecordQueuePause(db, {
          activeItemFilter,
          pauseCutoffAtMs,
        })
      ) {
        return [];
      }
      const recorded =
        db
          .insert(queuePauses)
          .values({
            sessionId: input.sessionId,
            cause: input.cause,
            triggerTurnId: input.triggerTurnId,
            pausedAtMs: input.pausedAtMs,
          })
          .onConflictDoUpdate({
            target: queuePauses.sessionId,
            set: {
              cause: input.cause,
              triggerTurnId: input.triggerTurnId,
              pausedAtMs: input.pausedAtMs,
            },
          })
          .run().changes === 1;
      return recorded
        ? [
            {
              kind: 'execution-state-changed',
              sessionId: input.sessionId,
              paused: true,
            },
          ]
        : [];
    },
    hasRunnableAfterStopInTransaction: (db, input) => {
      const paused = db
        .select({ sessionId: queuePauses.sessionId })
        .from(queuePauses)
        .where(eq(queuePauses.sessionId, input.sessionId))
        .get();
      if (paused) return false;
      return Boolean(
        db
          .select({ id: queueItems.id })
          .from(queueItems)
          .where(
            and(
              liveQueueItemFilter(input.sessionId, input.nowMs),
              gt(queueItems.createdAtMs, input.afterCreatedAtMs),
              userResumedQueueItemFilter(),
            ),
          )
          .limit(1)
          .get(),
      );
    },
    revokedInTransaction: (db, input) => {
      if (!input.revokeToken) return [];
      const pending = Boolean(
        db
          .select({ id: queueItems.id })
          .from(queueItems)
          .where(liveQueueItemFilter(input.sessionId, input.restoredAtMs))
          .limit(1)
          .get(),
      );
      if (!pending) return [];
      const inserted =
        db
          .insert(queuePauses)
          .values({
            sessionId: input.sessionId,
            cause: input.revokeToken.cause,
            triggerTurnId: input.revokeToken.triggerTurnId,
            pausedAtMs: input.revokeToken.pausedAtMs,
          })
          .onConflictDoNothing({ target: queuePauses.sessionId })
          .run().changes === 1;
      return inserted
        ? [
            {
              kind: 'execution-state-changed',
              sessionId: input.sessionId,
              paused: true,
            },
          ]
        : [];
    },
    publishCommitted: (facts) => options.facts?.handle(facts),
  };
}

function shouldRecordQueuePause(
  db: AppDb,
  input: {
    readonly activeItemFilter: ReturnType<typeof liveQueueItemFilter>;
    readonly pauseCutoffAtMs: number | undefined;
  },
): boolean {
  if (input.pauseCutoffAtMs === undefined) {
    return (
      (db
        .select({ total: sql<number>`count(*)`.mapWith(Number) })
        .from(queueItems)
        .where(input.activeItemFilter)
        .get()?.total ?? 0) > 0
    );
  }
  // Skip pausing only when every active Queue item arrived after Stop AND was authored
  // by the user; any pre-stop item or autonomous item in the unwind window still pauses.
  return Boolean(
    db
      .select({ id: queueItems.id })
      .from(queueItems)
      .where(
        and(
          input.activeItemFilter,
          or(lte(queueItems.createdAtMs, input.pauseCutoffAtMs), not(userResumedQueueItemFilter())),
        ),
      )
      .limit(1)
      .get(),
  );
}

function blocksQueueCandidate(
  db: AppDb,
  input: {
    readonly sessionId: string;
    readonly priority: TurnAdmissionPriority;
  },
): boolean {
  const paused = Boolean(
    db
      .select({ sessionId: queuePauses.sessionId })
      .from(queuePauses)
      .where(eq(queuePauses.sessionId, input.sessionId))
      .limit(1)
      .get(),
  );
  if (paused && !bypassesQueuePause(input.priority)) return true;
  if (bypassesQueueOrder(input.priority)) return false;
  if ('queueClaimId' in input.priority && input.priority.queueClaimId) {
    return claimedQueueItemBlocks(db, input.sessionId, input.priority, input.priority.queueClaimId);
  }
  if (input.priority.kind === 'selected-queue-item') return true;
  if (input.priority.kind === 'continued-queue-head') return true;
  const skipDeferredGoalRows = input.priority.kind === 'background-task-delivery';
  return Boolean(
    db
      .select({ id: queueItems.id })
      .from(queueItems)
      .where(
        and(
          queueSessionFilter(input.sessionId),
          queueStatusFilter('queued', 'claimed'),
          lte(queueItems.createdAtMs, input.priority.candidateCreatedAtMs),
          ...(skipDeferredGoalRows ? [ne(queueItems.source, 'thread-goal')] : []),
        ),
      )
      .orderBy(asc(queueItems.id))
      .limit(1)
      .get(),
  );
}

function claimedQueueItemBlocks(
  db: AppDb,
  sessionId: string,
  priority: Extract<
    TurnAdmissionPriority,
    { readonly kind: 'fifo' | 'continued-queue-head' | 'selected-queue-item' }
  >,
  queueClaimId: string,
): boolean {
  const firstClaimedId = db
    .select({ id: min(queueItems.id) })
    .from(queueItems)
    .where(
      and(
        queueSessionFilter(sessionId),
        eq(queueItems.claimId, queueClaimId),
        queueStatusFilter('claimed'),
      ),
    )
    .get()?.id;
  if (firstClaimedId === null || firstClaimedId === undefined) return true;
  if (priority.kind === 'selected-queue-item') return false;
  // Rows that yielded their position for this very claim are not blockers.
  // They keep their queue position and identity; only this admission ignores
  // them, and only because the selection policy already approved the yield.
  const yieldedItemIds =
    'yieldedQueueItemIds' in priority ? (priority.yieldedQueueItemIds ?? []) : [];
  return Boolean(
    db
      .select({ id: queueItems.id })
      .from(queueItems)
      .where(
        and(
          queueSessionFilter(sessionId),
          queueStatusFilter('queued', 'claimed'),
          lt(queueItems.id, firstClaimedId),
          ...(yieldedItemIds.length > 0
            ? [notInArray(queueItems.itemId, [...yieldedItemIds])]
            : []),
        ),
      )
      .orderBy(asc(queueItems.id))
      .limit(1)
      .get(),
  );
}

function bypassesQueuePause(priority: TurnAdmissionPriority): boolean {
  return (
    priority.kind === 'continued-queue-head' ||
    priority.kind === 'selected-queue-item' ||
    priority.kind === 'retry-continuation' ||
    priority.kind === 'turn-continuation' ||
    priority.kind === 'paused-queue-send' ||
    priority.kind === 'user-input-resume'
  );
}

function bypassesQueueOrder(priority: TurnAdmissionPriority): priority is Extract<
  TurnAdmissionPriority,
  {
    readonly kind:
      | 'retry-continuation'
      | 'turn-continuation'
      | 'paused-queue-send'
      | 'user-input-resume';
  }
> {
  return (
    priority.kind === 'retry-continuation' ||
    priority.kind === 'turn-continuation' ||
    priority.kind === 'paused-queue-send' ||
    priority.kind === 'user-input-resume'
  );
}
