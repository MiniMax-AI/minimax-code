import {
  readBunnyProactiveBriefState,
  updateBunnyProactiveBriefState,
  type BunnyDb,
} from '../../../../infra/db/bunny-store.js';
import type { BunnyInboxEvent } from '../../../bunny-inbox/index.js';
import type { BunnyProactiveBriefServiceOptions } from './brief-delivery-runtime.js';
import type { HeldMergedBriefs, PendingTurnBriefAttachment } from './brief-facts.js';
import {
  buildConfluenceRollbackSnapshot,
  resolveDailyPayloadWithDeliveryEnd,
  type BriefConfluenceRollbackSnapshot,
} from './brief-messages.js';
import type { ProactiveBriefKind } from './brief-payload.js';
import {
  rollbackUndeliveredStandaloneBrief,
  type StandaloneBriefRollbackSnapshot,
} from './brief-suggestion-runtime.js';

/**
 * How a brief Turn's inbox rows and cursors settle when it ends. A merging user Turn and a
 * standalone brief Turn both hold their rows until then: the rows end and the cursors move only
 * once the Turn delivers, so a process that dies mid-Turn leaves them pending at the next start.
 * An undelivered merge is restored; an undelivered standalone brief rewinds.
 */

/** A brief Turn that never reports its end gives its held rows back after this. */
export const BRIEF_HOLD_MS = 60 * 60_000;

export interface BriefSettlementDeps {
  readonly bunnyDb: BunnyDb;
  readonly inbox: BunnyProactiveBriefServiceOptions['inbox'];
  readonly nowMs: () => number;
  readonly wallInboxNowMs: () => number;
  readonly armDailyTimer: (minDelayMs?: number) => void;
  readonly warn?: (error: unknown) => void;
}

/**
 * A user Turn takes the pending briefs up: it holds their rows until it ends, so a process that
 * dies before the Turn delivers them leaves them pending again at the next start.
 */
function holdPendingBriefsForMerge(input: {
  readonly inbox: BunnyProactiveBriefServiceOptions['inbox'];
  readonly composerDeferredSeqs: Set<number>;
  readonly sessionId: string;
  readonly holdMs: number;
}):
  | {
      readonly heldRows: readonly BunnyInboxEvent[];
      readonly newestHeld: BunnyInboxEvent;
      readonly hasDaily: boolean;
    }
  | undefined {
  const pendingBriefs =
    input.inbox.openForTarget?.({
      type: 'proactive_brief',
      targetSessionId: input.sessionId,
      pendingOnly: true,
    }) ?? [];
  const heldRows: BunnyInboxEvent[] = [];
  let newestHeld: BunnyInboxEvent | undefined;
  let sawDaily = false;
  for (const row of pendingBriefs) {
    if (!input.inbox.hold(row.seq, input.holdMs)) continue;
    input.composerDeferredSeqs.delete(row.seq);
    heldRows.push(row);
    newestHeld = row;
    if (row.payload['kind'] === 'daily') sawDaily = true;
  }
  if (!newestHeld) return undefined;
  return {
    heldRows,
    newestHeld,
    hasDaily: sawDaily || newestHeld.payload['kind'] !== 'idle_task',
  };
}

/**
 * The user Turn holds the pending briefs; their rows end and the cursors move only once it
 * delivers them (settleHeldMerge). Nothing about the merge is kept only in memory before then,
 * so a process that dies mid-Turn leaves the briefs pending at the next start.
 */
export function holdPendingBriefsAsMerge(
  deps: BriefSettlementDeps,
  input: {
    readonly sessionId: string;
    readonly composerDeferredSeqs: Set<number>;
    readonly nowMs: number;
  },
): PendingTurnBriefAttachment | undefined {
  const nowMs = input.nowMs;
  const preMergeState = readBunnyProactiveBriefState(deps.bunnyDb);
  const consumed = holdPendingBriefsForMerge({
    inbox: deps.inbox,
    composerDeferredSeqs: input.composerDeferredSeqs,
    sessionId: input.sessionId,
    holdMs: BRIEF_HOLD_MS,
  });
  if (!consumed) return undefined;
  const kind: ProactiveBriefKind =
    consumed.newestHeld.payload['kind'] === 'idle_task' ? 'idle_task' : 'daily';
  const resolved = resolveDailyPayloadWithDeliveryEnd(consumed.newestHeld.payload, kind, nowMs);
  const rollbackOnFailure = buildConfluenceRollbackSnapshot(
    consumed,
    resolved.payload,
    preMergeState,
  );
  return {
    kind,
    mergedWithUserInput: true,
    payload: resolved.payload,
    inboxSeq: consumed.newestHeld.seq,
    rollbackOnFailure,
    heldMerge: {
      seqs: consumed.heldRows.map((row) => row.seq),
      lastBriefAtMs: nowMs,
      ...(consumed.hasDaily ? { lastDailyBriefAtMs: resolved.dailyEndMs ?? nowMs } : {}),
    },
  };
}

/** The rows a standalone brief Turn holds and the cursors its success commits. */
export function standaloneHeldBriefs(
  seq: number,
  payload: Readonly<Record<string, unknown>>,
  kind: ProactiveBriefKind,
  nowMs: number,
): HeldMergedBriefs {
  const rawEnd = payload['windowEndMs'];
  const dailyEndMs = typeof rawEnd === 'number' && Number.isFinite(rawEnd) ? rawEnd : nowMs;
  return {
    seqs: [seq],
    lastBriefAtMs: nowMs,
    ...(kind === 'daily' ? { lastDailyBriefAtMs: dailyEndMs } : {}),
  };
}

/**
 * Ends the held rows (bypassed for a merge, done for a standalone brief); a Turn that delivered
 * them also moves the cursors past them. Rows ended elsewhere already move nothing.
 */
export function settleHeldBriefs(
  deps: BriefSettlementDeps,
  held: HeldMergedBriefs,
  merged: boolean,
  delivered: boolean,
): void {
  const status = merged ? 'bypassed' : 'done';
  try {
    let ended = false;
    for (const seq of held.seqs) ended = deps.inbox.endHold(seq, status) || ended;
    if (!delivered || !ended) return;
    updateBunnyProactiveBriefState(deps.bunnyDb, {
      lastBriefAtMs: held.lastBriefAtMs,
      ...(held.lastDailyBriefAtMs !== undefined
        ? { lastDailyBriefAtMs: held.lastDailyBriefAtMs }
        : {}),
    });
    if (held.lastDailyBriefAtMs !== undefined) deps.armDailyTimer();
  } catch (error) {
    deps.warn?.(error);
  }
}

/** The brief data could not be built: the held rows go back to pending, cursors untouched. */
export function releaseMergedBriefs(
  deps: BriefSettlementDeps,
  attachment: PendingTurnBriefAttachment,
): void {
  for (const seq of attachment.heldMerge?.seqs ?? []) {
    try {
      deps.inbox.releaseHold(seq);
    } catch (error) {
      deps.warn?.(error);
    }
  }
}

export function settleUndeliveredBriefTurn(
  deps: BriefSettlementDeps,
  input: {
    readonly reason: string | undefined;
    readonly sessionId: string;
    readonly turnId: string;
    readonly attachment: PendingTurnBriefAttachment | undefined;
    readonly standaloneRollback: StandaloneBriefRollbackSnapshot | undefined;
    readonly deferMs: number;
    readonly retryAfterMs: number;
  },
): void {
  const { attachment, standaloneRollback } = input;
  if (attachment?.mergedWithUserInput && attachment.rollbackOnFailure) {
    restoreFailedMergedBriefToInbox({
      bunnyDb: deps.bunnyDb,
      inbox: deps.inbox,
      sessionId: input.sessionId,
      turnId: input.turnId,
      rollback: attachment.rollbackOnFailure,
      awaitUserConfluenceOnly: input.reason === 'aborted',
      nowMs: deps.nowMs,
      wallInboxNowMs: deps.wallInboxNowMs,
      deferMs: input.deferMs,
      armDailyTimer: () => deps.armDailyTimer(),
      warn: deps.warn,
    });
    return;
  }
  if (!attachment?.mergedWithUserInput && standaloneRollback) {
    rewindStandaloneBriefSafely(deps, standaloneRollback, input.retryAfterMs);
  }
}

function rewindStandaloneBriefSafely(
  deps: BriefSettlementDeps,
  standaloneRollback: StandaloneBriefRollbackSnapshot,
  retryAfterMs: number,
): void {
  try {
    // The cursor rewinds so the brief is not lost, but the gates it passed still hold:
    // retry after a full idle window instead of re-sending every few seconds while the
    // provider keeps failing or right after the user stopped it. The wait is stored, not only
    // scheduled, because coming back to Bunny evaluates the daily brief outside the timer.
    const rewound = rollbackUndeliveredStandaloneBrief(
      deps.bunnyDb,
      standaloneRollback,
      deps.nowMs() + retryAfterMs,
    );
    if (rewound && standaloneRollback.hasDaily) deps.armDailyTimer();
  } catch (error) {
    deps.warn?.(error);
  }
}

function restoreFailedMergedBriefToInbox(input: {
  readonly bunnyDb: BunnyDb;
  readonly inbox: BunnyProactiveBriefServiceOptions['inbox'];
  readonly sessionId: string;
  readonly turnId: string;
  readonly rollback: BriefConfluenceRollbackSnapshot;
  readonly awaitUserConfluenceOnly: boolean;
  readonly nowMs: () => number;
  readonly wallInboxNowMs: () => number;
  readonly deferMs: number;
  readonly armDailyTimer: () => void;
  readonly warn?: (error: unknown) => void;
}): void {
  const { rollback } = input;
  try {
    updateBunnyProactiveBriefState(input.bunnyDb, {
      lastBriefAtMs: rollback.previousLastBriefAtMs,
      ...(rollback.hasDaily ? { lastDailyBriefAtMs: rollback.previousLastDailyBriefAtMs } : {}),
    });
    if (rollback.hasDaily) input.armDailyTimer();
    const currentNow = input.nowMs();
    const notBeforeMs = input.wallInboxNowMs() + input.deferMs;
    const restoredBasePayload = Object.fromEntries(
      Object.entries(rollback.payload).filter(([key]) => key !== 'awaitUserConfluenceOnly'),
    );
    const restored = input.inbox.append({
      type: 'proactive_brief',
      producer: 'runtime',
      targetSessionId: input.sessionId,
      dedupeKey: `${rollback.dedupeKey}:retry:${input.turnId}`,
      notBeforeMs,
      payload: {
        ...restoredBasePayload,
        ...(!input.awaitUserConfluenceOnly ? { enqueuedAtMs: currentNow } : {}),
        initialNotBeforeMs: notBeforeMs,
        previousLastBriefAtMs: rollback.previousLastBriefAtMs,
        previousLastDailyBriefAtMs: rollback.previousLastDailyBriefAtMs,
        ...(input.awaitUserConfluenceOnly ? { awaitUserConfluenceOnly: true } : {}),
      },
    });
    if (restored && !input.awaitUserConfluenceOnly) {
      updateBunnyProactiveBriefState(input.bunnyDb, {
        lastBriefAtMs: currentNow,
        ...(rollback.hasDaily ? { lastDailyBriefAtMs: currentNow } : {}),
      });
      if (rollback.hasDaily) input.armDailyTimer();
    }
  } catch (error) {
    input.warn?.(error);
  }
}
