import { and, isNotNull, ne, or, sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sessions } from './sessions.js';

const timestamps = () => ({
  createdAtMs: integer('created_at_ms').notNull(),
  updatedAtMs: integer('updated_at_ms').notNull(),
});

export const externalHarnessBindings = sqliteTable('local_runtime_external_harness_bindings', {
  sessionId: text('session_id')
    .primaryKey()
    .references(() => sessions.sessionId, { onDelete: 'cascade' }),
  pluginId: text('plugin_id').notNull(),
  label: text('assistant_label'),
  harnessId: text('harness_id').notNull(),
  driverKind: text('driver_kind', {
    enum: ['acp', 'cli-stream'],
  }).notNull(),
  pinnedDriverVersion: text('pinned_driver_version').notNull(),
  externalThreadId: text('external_thread_id'),
  targetRef: text('target_ref'),
  capabilities: text('capabilities_json', { mode: 'json' }).$type<string[]>().notNull(),
  ...timestamps(),
});

export const externalDispatches = sqliteTable(
  'local_runtime_external_dispatch_ledger',
  {
    dispatchId: text('dispatch_id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.sessionId, { onDelete: 'cascade' }),
    turnId: text('turn_id'),
    pluginId: text('plugin_id').notNull(),
    phase: text('dispatch_phase', {
      enum: [
        'pre_submit',
        'sending',
        'accepted',
        'unknown',
        'completed',
        'unconfirmed',
        'failed',
        'cancelled',
      ],
    }).notNull(),
    externalRef: text('external_ref'),
    promptHash: text('external_prompt_hash').notNull(),
    attachments: text('attachments_json', { mode: 'json' }).$type<string[]>().notNull().default([]),
    resultText: text('result_text'),
    errorCode: text('error_code'),
    ...timestamps(),
  },
  (row) => [
    index('idx_ext_dispatch_session_updated').on(row.sessionId, row.updatedAtMs),
    uniqueIndex('idx_ext_dispatch_turn')
      .on(row.sessionId, row.turnId)
      .where(sql`${row.turnId} IS NOT NULL`),
  ],
);

type DispatchState = Pick<typeof externalDispatches.$inferSelect, 'turnId' | 'phase'>;

export function waitableDispatch({ turnId, phase }: DispatchState) {
  return turnId !== null && ['accepted', 'unknown', 'unconfirmed', 'cancelled'].includes(phase);
}

export function canWait(binding: { capabilities: readonly string[] }, row: DispatchState) {
  return binding.capabilities.includes('resume_wait') && waitableDispatch(row);
}

// 先占用轮次再调驱动。确定没发出、也没有回执的新提问不能挡住上一条回复。
export function submittedDispatch() {
  return and(
    isNotNull(externalDispatches.turnId),
    or(ne(externalDispatches.phase, 'failed'), isNotNull(externalDispatches.externalRef)),
  );
}

// 同一个请求的结果只追加。保留旧轮次结束时的 JS 字符串长度，读回时按同一单位截取。
export const externalWaitRounds = sqliteTable(
  'local_runtime_external_wait_rounds',
  {
    turnId: text('turn_id').primaryKey(),
    dispatchId: text('dispatch_id')
      .notNull()
      .references(() => externalDispatches.dispatchId, { onDelete: 'cascade' }),
    resultLength: integer('result_length').notNull(),
    phase: text('dispatch_phase')
      .$type<(typeof externalDispatches.$inferSelect)['phase']>()
      .notNull(),
    errorCode: text('error_code'),
  },
  (row) => [index('idx_ext_wait_dispatch').on(row.dispatchId)],
);
