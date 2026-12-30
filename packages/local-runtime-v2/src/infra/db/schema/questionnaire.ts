import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Read-only mapping of the v1-owned Questionnaire table. The v1 migration
 * remains the sole DDL owner while v2 compatibility adapters use typed Drizzle
 * expressions against the shared database.
 */
export const questionnaireRequests = sqliteTable('questionnaire_requests', {
  requestId: text('request_id').primaryKey(),
  sessionId: text('session_id').notNull(),
  /** v1 migration 21: the asking Agent, nullable on rows from before it was recorded. */
  agentName: text('agent_name'),
  requestJson: text('request_json').notNull(),
  status: text('status').notNull(),
  createdAt: integer('created_at').notNull(),
  replyPayload: text('reply_payload'),
  injectedAt: integer('injected_at'),
  dismissedAt: integer('dismissed_at'),
  /**
   * v1 migration 36 (AskUser v2). NULL = legacy questionnaire; 'sync'/'async'
   * rows never gate Plan entry or Plan cards, so v2 read models filter on it.
   */
  responseMode: text('response_mode'),
});
