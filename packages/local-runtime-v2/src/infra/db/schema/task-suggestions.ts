import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const taskSuggestions = sqliteTable(
  'local_runtime_task_suggestions',
  {
    id: text('id').notNull(),
    scopeId: text('scope_id').notNull(),
    sourceSessionId: text('source_session_id').notNull(),
    sourceTurnId: text('source_turn_id').notNull(),
    sourceCallId: text('source_call_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    revision: integer('revision').notNull(),
    status: text('status').notNull(),
    recordJson: text('record_json').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    uniqueIndex('idx_task_suggestions_call').on(
      table.scopeId,
      table.sourceSessionId,
      table.sourceTurnId,
      table.sourceCallId,
    ),
    uniqueIndex('idx_task_suggestions_fingerprint').on(table.scopeId, table.fingerprint),
    index('idx_task_suggestions_pending').on(table.scopeId, table.status, table.updatedAtMs),
    index('idx_task_suggestions_source').on(
      table.scopeId,
      table.sourceSessionId,
      table.sourceTurnId,
    ),
  ],
);
