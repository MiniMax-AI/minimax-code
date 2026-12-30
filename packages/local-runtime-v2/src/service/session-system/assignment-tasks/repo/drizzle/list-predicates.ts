import { and, eq, inArray, isNotNull, or, sql, type SQL } from 'drizzle-orm';

import { bunnyAssignmentTasks as assignmentTasks } from '../../../../../infra/db/schema/bunny-store.js';
import type { AssignmentTaskListOptions } from '../contract.js';
import { chunks } from './chunks.js';

/** Task-side filters, applied in the Bunny store. */
export function listPredicates(options: AssignmentTaskListOptions): (SQL | undefined)[] {
  // `archived` is a Session fact, filtered in `sessionOrder`.
  return [
    options.assignerAgentName === undefined
      ? undefined
      : eq(assignmentTasks.assignerAgentName, options.assignerAgentName),
    options.assignerSessionId === undefined
      ? undefined
      : assignerSessionPredicate(options.assignerSessionId),
    options.reviewSessionId === undefined
      ? undefined
      : eq(assignmentTasks.reviewSessionId, options.reviewSessionId),
    options.pendingStart
      ? or(
          isNotNull(assignmentTasks.pendingStartQueuedAtMs),
          isNotNull(assignmentTasks.pendingDispatchId),
        )
      : undefined,
    options.request
      ? and(
          eq(assignmentTasks.requestAssignerSessionId, options.request.assignerSessionId),
          eq(assignmentTasks.requestId, options.request.requestId),
        )
      : undefined,
  ];
}

/**
 * The assigner Session filter, chunked the way every other id-set read here is:
 * one `IN` list per chunk keeps the statement under the SQLite bound-parameter
 * ceiling however wide a coordinator's closure grew.
 * No id at all matches nothing, never everything.
 */
function assignerSessionPredicate(value: string | readonly string[]): SQL {
  const ids = typeof value === 'string' ? [value] : [...new Set(value)];
  if (ids.length === 0) return sql`0`;
  const parts: SQL[] = chunks(ids).map((chunk) =>
    inArray(assignmentTasks.assignerSessionId, chunk),
  );
  const [first, ...rest] = parts;
  if (!first) return sql`0`;
  return rest.length === 0 ? first : (or(first, ...rest) ?? first);
}
