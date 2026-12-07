import { parseSubagentConfig, SUBAGENT_CONFIG_DEFAULTS } from '@mavis/config';
import { inArray } from 'drizzle-orm';

import type { AppDb } from '../../../infra/db/client.js';
import { sessionLocks } from '../../../infra/db/schema/turn.js';
import type {
  QueueDispatchCapability,
  TaskExecutionAdmissionCapability,
} from '../../session-system/index.js';
import type { TurnAdmissionPolicy } from '../admission-contracts.js';
import {
  COMPACTION_DELETING_OWNER_KIND,
  TURN_DELETING_OWNER_KIND,
} from '../persistence/turn-lease-recovery.js';

export const DESKTOP_SUBAGENT_CONCURRENCY_LIMIT = SUBAGENT_CONFIG_DEFAULTS.maxConcurrentPerSession;
export const DESKTOP_SUBAGENT_CONCURRENCY_REJECTION = 'policy:subagent:concurrency-limit' as const;

/**
 * Durable execution owners that keep a Task child executing until exact Turn
 * settlement. Legacy send/dispatcher owners remain conservative occupants
 * while the existing process-restart recovery decides whether they are live.
 */
const TASK_EXECUTION_OWNER_KINDS = [
  'turn',
  'compaction',
  'send',
  'dispatcher',
  TURN_DELETING_OWNER_KIND,
  COMPACTION_DELETING_OWNER_KIND,
] as const;

export interface DesktopSubagentConcurrency {
  readonly admissionPolicy: TurnAdmissionPolicy;
  wakeQueuedSiblings(input: {
    readonly releasedSessionId: string;
    readonly queue: Pick<QueueDispatchCapability, 'listPendingSessionIds'>;
    readonly dispatch: (sessionId: string) => Promise<void>;
  }): Promise<void>;
  /**
   * Desktop recovery scans only durable pending Task-child queues. The normal
   * Queue dispatcher still owns pause, claim, and admission decisions.
   */
  recoverQueuedTaskChildren(input: {
    readonly queue: Pick<QueueDispatchCapability, 'listPendingSessionIds'>;
    readonly dispatch: (sessionId: string) => Promise<void>;
    /** Existing exact owner recovery; desktop composition supplies the liveness boundary. */
    readonly recoverTaskOwners?: (sessionIds: readonly string[]) => Promise<void>;
    /** Runtime close: no further owner recovery or dispatch starts. */
    readonly signal?: AbortSignal;
  }): Promise<boolean>;
  /** Point-in-time read of the same occupancy admission enforces; it reserves nothing. */
  occupancy(parentSessionId: string): DesktopSubagentOccupancy;
}

interface DesktopSubagentOccupancy {
  readonly active: number;
  readonly limit: number;
  /** Task children of the parent that currently hold an execution owner. */
  readonly activeChildSessionIds: readonly string[];
}

export interface CreateDesktopSubagentConcurrencyOptions {
  readonly db: AppDb;
  readonly tasks: TaskExecutionAdmissionCapability;
  /**
   * Reads the current Runtime setting on every admission and occupancy read, so
   * a committed config update applies without a restart. Invalid values retain
   * the safe default.
   */
  readonly readMaxConcurrentPerSession?: () => unknown;
  /** Diagnostics only; admission decisions never depend on it. */
  readonly logger?: {
    info(fields: Record<string, unknown>, message: string): void;
  };
}

/**
 * Desktop-only composition supplies this policy to the shared Turn admission
 * transaction. There is intentionally no process-local occupancy counter.
 */
export function createDesktopSubagentConcurrency(
  options: CreateDesktopSubagentConcurrencyOptions,
): DesktopSubagentConcurrency {
  const currentLimit = (): number =>
    parseSubagentConfig({
      maxConcurrentPerSession: options.readMaxConcurrentPerSession?.(),
    }).maxConcurrentPerSession;
  const readOccupancy = (db: AppDb, parentSessionId: string): DesktopSubagentOccupancy => {
    const activeChildSessionIds = options.tasks.taskChildIdsForCandidatesInTransaction(db, {
      parentSessionId,
      candidateSessionIds: executionSessionIdsInTransaction(db),
    });
    return { active: activeChildSessionIds.length, limit: currentLimit(), activeChildSessionIds };
  };
  return {
    admissionPolicy: {
      applyInTransaction(db, input) {
        const parentSessionId = options.tasks.taskParentIdInTransaction(db, input.sessionId);
        if (!parentSessionId) return undefined;
        const occupancy = readOccupancy(db, parentSessionId);
        if (occupancy.active < occupancy.limit) return undefined;
        // Every entry (task, task_append, session send, queue dispatch) is
        // rejected here, so this records which children held the slots.
        logAdmissionRejected(options.logger, input.sessionId, parentSessionId, occupancy);
        return DESKTOP_SUBAGENT_CONCURRENCY_REJECTION;
      },
    },
    occupancy: (parentSessionId) => readOccupancy(options.db, parentSessionId),
    wakeQueuedSiblings: async ({ releasedSessionId, queue, dispatch }) => {
      const pendingSessionIds = await queue.listPendingSessionIds();
      const siblingSessionIds = await options.tasks.taskSiblingIdsForCandidates(
        releasedSessionId,
        pendingSessionIds,
      );
      if (siblingSessionIds.length === 0) return;
      await Promise.allSettled(siblingSessionIds.map((sessionId) => dispatch(sessionId)));
    },
    recoverQueuedTaskChildren: async ({ queue, dispatch, recoverTaskOwners, signal }) => {
      const aborted = () => signal?.aborted === true;
      const pendingSessionIds = await queue.listPendingSessionIds();
      if (aborted()) return false;
      const taskChildren = await options.tasks.taskChildrenForCandidates(pendingSessionIds);
      if (taskChildren.length === 0 || aborted()) return false;
      const parentSessionIds = new Set(taskChildren.map((child) => child.parentSessionId));
      const executingTaskChildren = await options.tasks.taskChildrenForCandidates(
        executionSessionIdsInTransaction(options.db),
      );
      const staleOwnerSessionIds = executingTaskChildren
        .filter((child) => parentSessionIds.has(child.parentSessionId))
        .map((child) => child.sessionId);
      await recoverTaskOwners?.(staleOwnerSessionIds);
      if (aborted()) return false;
      await Promise.allSettled(taskChildren.map(({ sessionId }) => dispatch(sessionId)));
      if (aborted()) return false;
      const remainingSessionIds = await queue.listPendingSessionIds();
      return (await options.tasks.taskChildrenForCandidates(remainingSessionIds)).length > 0;
    },
  };
}

function logAdmissionRejected(
  logger: CreateDesktopSubagentConcurrencyOptions['logger'],
  sessionId: string,
  parentSessionId: string,
  occupancy: DesktopSubagentOccupancy,
): void {
  try {
    logger?.info(
      {
        sessionId,
        parentSessionId,
        active: occupancy.active,
        limit: occupancy.limit,
        activeChildSessionIds: occupancy.activeChildSessionIds,
      },
      'subagent_concurrency_admission_rejected',
    );
  } catch {
    // Runs inside the admission transaction; a logging failure must not abort it.
  }
}

function executionSessionIdsInTransaction(db: AppDb): readonly string[] {
  return db
    .select({ sessionId: sessionLocks.sessionId })
    .from(sessionLocks)
    .where(inArray(sessionLocks.ownerKind, [...TASK_EXECUTION_OWNER_KINDS]))
    .all()
    .map((lock) => lock.sessionId);
}
