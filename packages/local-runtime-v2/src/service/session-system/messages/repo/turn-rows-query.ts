import { asc, placeholder, sql } from 'drizzle-orm';

import type { AppDb } from '../../../../infra/db/client.js';
import { messageRows } from '../../../../infra/db/schema/messages.js';

/**
 * One Turn's rows in write order. The Turn is found on a pinned `turn_source` index: with a plain
 * `ORDER BY id` the planner may pick `(session_id, id)` to skip the sort, and that walks every
 * row of the Session; with `sqlite_stat1` present its choice can change again.
 */
export function turnRowsQuery(db: AppDb) {
  return db
    .select()
    .from(messageRows)
    .where(
      sql`${messageRows.id} IN (
        SELECT id FROM ${messageRows} INDEXED BY idx_local_runtime_message_rows_turn_source
        WHERE session_id = ${placeholder('sessionId')} AND turn_id = ${placeholder('turnId')}
      )`,
    )
    .orderBy(asc(messageRows.id));
}
