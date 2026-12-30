import { sql } from 'drizzle-orm';
import {
  check,
  getTableConfig,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { taskExecutor } from '../bunny-task-executor.js';

/**
 * Bunny 独立库（`<dataDir>/bunny/data/bunny.sqlite`）的表。
 *
 * 表名沿用 `local_runtime_*` 前缀；这些表只在本库，大库里没有同名表。
 */
export const bunnySpaces = sqliteTable('local_runtime_task_spaces', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  color: text('color').notNull(),
  objective: text('objective').notNull().default(''),
  context: text('context_json', { mode: 'json' })
    .$type<{ id: string; name: string; path: string; kind: string }[]>()
    .notNull()
    .default([]),
  projects: text('projects_json', { mode: 'json' }).$type<string[]>().notNull().default([]),
  createdAtMs: integer('created_at_ms').notNull(),
  updatedAtMs: integer('updated_at_ms').notNull(),
  deletedAtMs: integer('deleted_at_ms'),
});

/** 会话归属哪个空间。会话在大库，所以这里不设指向会话的外键，读取时按大库过滤。 */
export const bunnySpaceSessions = sqliteTable('local_runtime_task_space_sessions', {
  sessionId: text('session_id').primaryKey().notNull(),
  spaceId: text('space_id')
    .notNull()
    .references(() => bunnySpaces.id, { onDelete: 'cascade' }),
  createdAtMs: integer('created_at_ms').notNull(),
});

export const bunnyMemoryCursors = sqliteTable('local_runtime_bunny_memory_cursors', {
  sessionId: text('session_id').primaryKey(),
  throughRowId: integer('through_row_id').notNull(),
  updatedAtMs: integer('updated_at_ms').notNull(),
});

export const BUNNY_SETTINGS_TABLE_NAME = 'bunny_settings';

/** Bunny 自己的设置项，值是 JSON。 */
export const bunnySettings = sqliteTable(BUNNY_SETTINGS_TABLE_NAME, {
  key: text('key').primaryKey().notNull(),
  valueJson: text('value_json').notNull(),
});

export const BUNNY_ASSIGNMENT_TASK_TABLE_NAME = 'local_runtime_assignment_tasks';

/**
 * One delegated piece of work and the only source of its delegation state.
 *
 * The table stores facts, never a cached run state: whether a task is queued
 * or running still comes from the turn system. Vocabulary that grows with new
 * collaboration shapes (`via`, completion actor, event types) is validated in
 * code so it can widen without rebuilding the table; checks here only keep
 * grouped facts whole. Lives in the Bunny store: Bunny is the only assigner
 * today, but the columns keep assigner identity and depth so other assigners
 * would add rows rather than change the shape.
 */
export const bunnyAssignmentTasks = sqliteTable(
  BUNNY_ASSIGNMENT_TASK_TABLE_NAME,
  {
    taskId: text('task_id').primaryKey().notNull(),
    /** 会话在大库，这里不设外键；会话删除时由删除流程清理（C1），启动时清理孤儿（C13）。 */
    sessionId: text('session_id').notNull(),
    assignerSessionId: text('assigner_session_id').notNull(),
    assignerAgentName: text('assigner_agent_name').notNull(),
    /** Null keeps "never recorded" apart from false. */
    assignerWasRoot: integer('assigner_was_root', { mode: 'boolean' }),
    via: text('via').notNull(),
    depth: integer('depth').notNull(),
    reportBack: integer('report_back', { mode: 'boolean' }).notNull(),
    assignedAtMs: integer('assigned_at_ms').notNull(),
    goal: text('goal'),
    doneWhen: text('done_when_json', { mode: 'json' }).$type<string[]>(),
    /** The user's own words that led to the task (R4.1). */
    userWords: text('user_words'),
    /**
     * The IM chat the task was dispatched from: report-back replies go back there.
     * Address fields only; WeChat context tokens are never stored.
     */
    originChannel: text('origin_channel_json', { mode: 'json' }).$type<{
      platform: string;
      clientName: string;
      chatId: string;
      chatType: string;
      senderId?: string;
      threadId?: string;
    }>(),
    requestId: text('request_id'),
    requestAssignerSessionId: text('request_assigner_session_id'),
    executorKind: text('executor_kind', { enum: [taskExecutor.builtIn, taskExecutor.external] })
      .notNull()
      .default(taskExecutor.builtIn),
    executorPluginId: text('executor_plugin_id'),
    executorLabel: text('executor_label'),
    pendingDispatchId: text('pending_dispatch_id'),
    externalStart: text('external_start_json', { mode: 'json' }).$type<{
      content: string;
      queuedAt: number;
      attachments?: readonly string[] | null;
    }>(),
    pendingStartContent: text('pending_start_content'),
    pendingStartQueuedAtMs: integer('pending_start_queued_at_ms'),
    /** A queued task's files, as a JSON array of local paths; null when it has none. */
    pendingStartAttachments: text('pending_start_attachments_json', { mode: 'json' }).$type<
      string[]
    >(),
    completionState: text('completion_state'),
    completionBy: text('completion_by'),
    completionAtMs: integer('completion_at_ms'),
    completionSummary: text('completion_summary'),
    reviewSessionId: text('review_session_id'),
    reviewTurnId: text('review_turn_id'),
    reviewReportKey: text('review_report_key'),
    reviewSummary: text('review_summary'),
    lastReportedKey: text('last_reported_key'),
    /** Where the task runs: 'local' on this machine or 'ssh-project:<uuid>' on an SSH host. */
    executorRuntimeId: text('executor_runtime_id').notNull().default('local'),
    /** Stable executor_id reported by the SSH host executing this task; null for local tasks. */
    executorId: text('executor_id'),
    /** Remote dispatch phase: null for local tasks; queued|dispatching|dispatched|dispatch_failed|close_pending. */
    dispatchState: text('dispatch_state'),
    /** Last AssignmentExecutionView snapshot fetched from the SSH executor. */
    executorViewJson: text('executor_view_json'),
    pendingRemoteDispatchJson: text('pending_remote_dispatch_json'),
    /** Optimistic concurrency token; every named write increments it. */
    revision: integer('revision').notNull().default(0),
    createdAtMs: integer('created_at_ms').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [
    // One task per session today; dropping this index alone allows several later.
    uniqueIndex('idx_assignment_tasks_session').on(table.sessionId),
    index('idx_assignment_tasks_assigner_agent').on(table.assignerAgentName, table.assignedAtMs),
    index('idx_assignment_tasks_assigner_session').on(table.assignerSessionId),
    index('idx_assignment_tasks_review')
      .on(table.reviewSessionId)
      .where(sql`${table.reviewSessionId} IS NOT NULL`),
    index('idx_assignment_tasks_pending')
      .on(table.pendingStartQueuedAtMs)
      .where(sql`${table.pendingStartQueuedAtMs} IS NOT NULL`),
    index('idx_assignment_external_pending')
      .on(table.pendingDispatchId)
      .where(sql`${table.pendingDispatchId} IS NOT NULL`),
    index('idx_assignment_tasks_request')
      .on(table.requestAssignerSessionId, table.requestId)
      .where(sql`${table.requestId} IS NOT NULL`),
    check(
      'assignment_tasks_identity',
      sql`length(trim(${table.taskId})) > 0 AND length(trim(${table.sessionId})) > 0`,
    ),
    check('assignment_tasks_depth', sql`${table.depth} >= 1`),
    check(
      'assignment_tasks_flags',
      sql`${table.reportBack} IN (0, 1) AND (${table.assignerWasRoot} IS NULL OR ${table.assignerWasRoot} IN (0, 1))`,
    ),
    check(
      'assignment_tasks_done_when',
      sql`${table.doneWhen} IS NULL OR (json_valid(${table.doneWhen}) AND json_type(${table.doneWhen}) = 'array')`,
    ),
    check(
      'assignment_tasks_pending_start',
      sql`(${table.pendingStartContent} IS NULL) = (${table.pendingStartQueuedAtMs} IS NULL)`,
    ),
    check(
      'assignment_tasks_completion',
      sql`(${table.completionState} IS NULL AND ${table.completionBy} IS NULL AND ${table.completionAtMs} IS NULL AND ${table.completionSummary} IS NULL)
        OR (${table.completionState} IS NOT NULL AND ${table.completionBy} IS NOT NULL AND ${table.completionAtMs} IS NOT NULL)`,
    ),
    check(
      'assignment_tasks_review',
      sql`(${table.reviewSessionId} IS NULL AND ${table.reviewTurnId} IS NULL AND ${table.reviewReportKey} IS NULL AND ${table.reviewSummary} IS NULL)
        OR (${table.reviewSessionId} IS NOT NULL AND ${table.reviewTurnId} IS NOT NULL AND ${table.reviewReportKey} IS NOT NULL AND ${table.reviewSummary} IS NOT NULL)`,
    ),
    check(
      'assignment_tasks_timestamps',
      sql`${table.revision} >= 0 AND ${table.createdAtMs} >= 0 AND ${table.updatedAtMs} >= ${table.createdAtMs}`,
    ),
  ],
);

/**
 * Append-only history of one task. Counters such as review redeliveries are
 * projections of these rows, so they survive restarts by construction. A
 * dedupe key makes a replayed write a no-op.
 */
export const bunnyAssignmentTaskEvents = sqliteTable(
  'local_runtime_assignment_task_events',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    taskId: text('task_id')
      .notNull()
      .references(() => bunnyAssignmentTasks.taskId, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    payload: text('payload_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    dedupeKey: text('dedupe_key'),
    createdAtMs: integer('created_at_ms').notNull(),
  },
  (table) => [
    index('idx_assignment_task_events_task').on(table.taskId, table.seq),
    uniqueIndex('idx_assignment_task_events_dedupe')
      .on(table.dedupeKey)
      .where(sql`${table.dedupeKey} IS NOT NULL`),
    check(
      'assignment_task_events_identity',
      sql`length(trim(${table.taskId})) > 0 AND length(trim(${table.type})) > 0
        AND (${table.dedupeKey} IS NULL OR length(trim(${table.dedupeKey})) > 0)`,
    ),
    check(
      'assignment_task_events_payload',
      sql`json_valid(${table.payload}) AND json_type(${table.payload}) = 'object'`,
    ),
    check('assignment_task_events_timestamp', sql`${table.createdAtMs} >= 0`),
  ],
);

/**
 * Bunny's working-state ledger ("近期约定"): cross-space corrections, constraints, open
 * questions and decisions not yet in a space context.md. Rows are never deleted except by Bunny
 * initialization; closing or replacing an entry changes its status.
 */
export const bunnyWorkingStateEntries = sqliteTable(
  'local_runtime_working_state_entries',
  {
    id: text('id').primaryKey().notNull(),
    kind: text('kind', {
      enum: ['correction', 'constraint', 'open_question', 'context_gap'],
    }).notNull(),
    scope: text('scope').notNull(),
    text: text('text').notNull(),
    replaces: text('replaces'),
    expiresAtMs: integer('expires_at_ms'),
    supersedes: text('supersedes'),
    status: text('status', { enum: ['active', 'superseded', 'done'] }).notNull(),
    closeReason: text('close_reason', { enum: ['done', 'answered', 'withdrawn', 'expired'] }),
    /** Why it was closed, in words: the user's answer, or why a rule no longer applies. */
    closeNote: text('close_note'),
    sourceSessionId: text('source_session_id'),
    sourceMessageId: text('source_message_id'),
    sourceAtMs: integer('source_at_ms'),
    author: text('author', { enum: ['front', 'compactor', 'user'] }).notNull(),
    inferred: integer('inferred', { mode: 'boolean' }).notNull().default(false),
    /** Who made the latest change; the delta block reports changes Bunny did not make. */
    updatedBy: text('updated_by', { enum: ['front', 'compactor', 'user', 'system'] }).notNull(),
    /** When a handoff header first carried this entry; compactor entries wait for it. */
    handoffAtMs: integer('handoff_at_ms'),
    createdAtMs: integer('created_at_ms').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
    closedAtMs: integer('closed_at_ms'),
    /**
     * Set when a content review that missed the write's deadline came back refusing. The row is
     * kept for the local backup but never injected, listed or read again; null is visible.
     */
    reviewHiddenAtMs: integer('review_hidden_at_ms'),
  },
  (table) => [
    index('idx_working_state_entries_status_updated').on(table.status, table.updatedAtMs),
    index('idx_working_state_entries_source').on(table.sourceMessageId, table.kind),
    check(
      'working_state_entries_kind',
      sql`${table.kind} IN ('correction', 'constraint', 'open_question', 'context_gap')`,
    ),
    check(
      'working_state_entries_scope',
      sql`${table.scope} = 'global' OR ${table.scope} LIKE 'space:_%'`,
    ),
    check('working_state_entries_status', sql`${table.status} IN ('active', 'superseded', 'done')`),
    check(
      'working_state_entries_close_reason',
      sql`${table.closeReason} IS NULL OR ${table.closeReason} IN ('done', 'answered', 'withdrawn', 'expired')`,
    ),
    check('working_state_entries_author', sql`${table.author} IN ('front', 'compactor', 'user')`),
    check(
      'working_state_entries_updated_by',
      sql`${table.updatedBy} IN ('front', 'compactor', 'user', 'system')`,
    ),
  ],
);

/**
 * One row per ledger change. The largest `seq` is the ledger revision; an operation ID
 * (batch ID + sequence) makes a replayed compactor write a no-op.
 */
export const bunnyWorkingStateEvents = sqliteTable(
  'local_runtime_working_state_events',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    entryId: text('entry_id').notNull(),
    action: text('action', {
      enum: ['add', 'supersede', 'close', 'expire', 'confirm'],
    }).notNull(),
    actor: text('actor', { enum: ['front', 'compactor', 'user', 'system'] }).notNull(),
    operationId: text('operation_id'),
    createdAtMs: integer('created_at_ms').notNull(),
  },
  (table) => [
    index('idx_working_state_events_entry').on(table.entryId, table.seq),
    uniqueIndex('idx_working_state_events_operation')
      .on(table.operationId)
      .where(sql`${table.operationId} IS NOT NULL`),
    check(
      'working_state_events_action',
      sql`${table.action} IN ('add', 'supersede', 'close', 'expire', 'confirm')`,
    ),
    check(
      'working_state_events_actor',
      sql`${table.actor} IN ('front', 'compactor', 'user', 'system')`,
    ),
  ],
);

/**
 * What the last delta block delivered to each Bunny main conversation (spec 9.4):
 * one row per task, ledger entry, space context.md and the UI space, plus the
 * reserved `baseline` row. Cleared on a segment rebuild, a rewind and Bunny
 * initialization; the next delta block then sends the full state.
 */
export const bunnyDeliveryBaseline = sqliteTable(
  'local_runtime_bunny_delivery_baseline',
  {
    sessionId: text('session_id').notNull(),
    entryKey: text('entry_key').notNull(),
    deliveredState: text('delivered_state').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.entryKey] })],
);

/**
 * Files the user imported into a space. They belong to no session, so the artifact catalog
 * lists them next to session deliveries; `space_id` is cleared when the space is deleted.
 */
export const bunnyArtifactLibrary = sqliteTable(
  'local_runtime_artifact_library',
  {
    id: text('id').primaryKey().notNull(),
    assetKey: text('asset_key').notNull(),
    name: text('name').notNull(),
    path: text('path').notNull(),
    category: text('category').notNull(),
    workspaceDir: text('workspace_dir').notNull(),
    spaceId: text('space_id'),
    importedAtMs: integer('imported_at_ms').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [index('idx_artifact_library_space').on(table.spaceId)],
);

/**
 * Attachment descriptions a segment compaction committed (spec 12.6), keyed by
 * (session, message ID, asset ID). The conversation search index appends one to the
 * attachment's file-name line.
 */
export const bunnyMediaDescriptions = sqliteTable(
  'local_runtime_bunny_media_descriptions',
  {
    sessionId: text('session_id').notNull(),
    messageId: text('message_id').notNull(),
    assetId: text('asset_id').notNull(),
    description: text('description').notNull(),
    seen: integer('seen', { mode: 'boolean' }).notNull(),
    compactionId: text('compaction_id').notNull(),
    createdAtMs: integer('created_at_ms').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.messageId, table.assetId] })],
);

/** Desktop task facts awaiting SDK acceptance; event IDs stay stable across retries. */
export const bunnyTaskTelemetry = sqliteTable('local_runtime_bunny_task_telemetry', {
  eventId: text('event_id').primaryKey().notNull(),
  event: text('event').notNull(),
  sessionId: text('session_id').notNull(),
  seq: integer('seq').notNull(),
  occurredAtMs: integer('occurred_at_ms').notNull(),
  params: text('params_json', { mode: 'json' }).$type<Record<string, string>>().notNull(),
});

/**
 * The IM chat a Bunny schedule (cron task or self-reminder) was created from: its
 * runs reply there. Address fields only; WeChat context tokens are never stored.
 */
export const bunnyScheduleOrigins = sqliteTable('local_runtime_bunny_schedule_origins', {
  cronId: text('cron_id').primaryKey().notNull(),
  originChannel: text('origin_channel_json', { mode: 'json' })
    .$type<{
      platform: string;
      clientName: string;
      chatId: string;
      chatType: string;
      senderId?: string;
      threadId?: string;
    }>()
    .notNull(),
  recordedAtMs: integer('recorded_at_ms').notNull(),
});

/**
 * The emoji the user put on a Bunny reply in its main conversation: one per (session, message,
 * block), replaced by the next choice and deleted when taken back. Stored and shown to the user
 * only; Bunny does not read them yet.
 */
export const bunnyMessageReactions = sqliteTable(
  'local_runtime_bunny_message_reactions',
  {
    sessionId: text('session_id').notNull(),
    messageId: text('message_id').notNull(),
    partId: text('part_id').notNull(),
    emoji: text('emoji').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.messageId, table.partId] })],
);

/**
 * The per-reply read state of Bunny's main conversation, one row per (account, conversation),
 * shared by every desktop build and window. `state_json` is Desktop's own structure; `revision`
 * grows with each save so a stale writer is turned away instead of overwriting.
 */
export const bunnyReadStates = sqliteTable(
  'local_runtime_bunny_read_states',
  {
    userId: text('user_id').notNull(),
    sessionId: text('session_id').notNull(),
    stateJson: text('state_json').notNull(),
    revision: integer('revision').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
    /** Newest reply this state has seen without gaps; 0 when the caller did not say. */
    observedThroughMs: integer('observed_through_ms').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.sessionId] })],
);

/** The processing states of an inbox event: two open ones, then five terminal ones. */
export const BUNNY_INBOX_STATUSES = [
  'pending',
  'claimed',
  'done',
  'skipped',
  'abandoned',
  'expired',
  'bypassed',
] as const;

/**
 * Bunny's inbox (event-driven phase one, spec 2): one row per event that wakes the main
 * conversation, the user's own input included, and per signal the Worker uses itself. Producers
 * only insert; the Worker is the only reader and the only writer of `status`, `attempts`,
 * `awaiting_idle`, `claimed_until_ms` and the outcome columns.
 */
export const bunnyInbox = sqliteTable(
  'local_runtime_bunny_inbox',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    type: text('type').notNull(),
    producer: text('producer').notNull(),
    targetSessionId: text('target_session_id').notNull(),
    /** The task Session a report or a verdict is about. */
    taskSessionId: text('task_session_id'),
    payload: text('payload_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    /** The earliest moment the Worker may process it. */
    notBeforeMs: integer('not_before_ms').notNull(),
    status: text('status', { enum: BUNNY_INBOX_STATUSES }).notNull(),
    /** It waits for its target Session to go idle; only that signal takes it up again. */
    awaitingIdle: integer('awaiting_idle', { mode: 'boolean' }).notNull().default(false),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    claimedUntilMs: integer('claimed_until_ms'),
    createdAtMs: integer('created_at_ms').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
    finishedAtMs: integer('finished_at_ms'),
  },
  (table) => [
    uniqueIndex('idx_bunny_inbox_dedupe').on(table.dedupeKey),
    index('idx_bunny_inbox_open')
      .on(table.targetSessionId, table.seq)
      .where(sql`${table.status} IN ('pending', 'claimed')`),
    index('idx_bunny_inbox_task')
      .on(table.taskSessionId, table.type)
      .where(sql`${table.taskSessionId} IS NOT NULL AND ${table.status} IN ('pending', 'claimed')`),
    check(
      'bunny_inbox_identity',
      sql`length(trim(${table.type})) > 0 AND length(trim(${table.producer})) > 0
        AND length(trim(${table.targetSessionId})) > 0 AND length(trim(${table.dedupeKey})) > 0`,
    ),
    check(
      'bunny_inbox_payload',
      sql`json_valid(${table.payload}) AND json_type(${table.payload}) = 'object'`,
    ),
    check(
      'bunny_inbox_status',
      sql`${table.status} IN ('pending', 'claimed', 'done', 'skipped', 'abandoned', 'expired', 'bypassed')`,
    ),
    check('bunny_inbox_flags', sql`${table.awaitingIdle} IN (0, 1) AND ${table.attempts} >= 0`),
    check(
      'bunny_inbox_timestamps',
      sql`${table.createdAtMs} >= 0 AND ${table.updatedAtMs} >= ${table.createdAtMs} AND ${table.notBeforeMs} >= 0`,
    ),
  ],
);

/** The kinds of an outbox record (event-driven phase one, spec 6.1). */
export const BUNNY_OUTBOX_KINDS = ['message', 'main_turn_ended'] as const;

/**
 * Bunny's outbox (event-driven phase one, spec 6): one row per output of the main conversation
 * the user sees — a `send_to_user` call, the end of a main-conversation Turn. Records carry no
 * state. Dispatch is its only reader for the outlets.
 */
export const bunnyOutbox = sqliteTable(
  'local_runtime_bunny_outbox',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    kind: text('kind', { enum: BUNNY_OUTBOX_KINDS }).notNull(),
    /** The main conversation that spoke or ran the Turn. */
    sessionId: text('session_id').notNull(),
    turnId: text('turn_id'),
    /** The IM chat the work came from; null when it started on the desktop. */
    originChannel: text('origin_channel_json', { mode: 'json' }).$type<Record<string, unknown>>(),
    payload: text('payload_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    createdAtMs: integer('created_at_ms').notNull(),
    /** Changed once at most: a Turn end takes its IM reply facts when they are read. */
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [
    uniqueIndex('idx_bunny_outbox_dedupe').on(table.dedupeKey),
    index('idx_bunny_outbox_turn')
      .on(table.sessionId, table.turnId)
      .where(sql`${table.turnId} IS NOT NULL`),
    check(
      'bunny_outbox_identity',
      sql`length(trim(${table.kind})) > 0 AND length(trim(${table.sessionId})) > 0
        AND length(trim(${table.dedupeKey})) > 0`,
    ),
    check('bunny_outbox_kind', sql`${table.kind} IN ('message', 'main_turn_ended')`),
    check(
      'bunny_outbox_payload',
      sql`json_valid(${table.payload}) AND json_type(${table.payload}) = 'object'`,
    ),
    check(
      'bunny_outbox_timestamps',
      sql`${table.createdAtMs} >= 0 AND ${table.updatedAtMs} >= ${table.createdAtMs}`,
    ),
  ],
);

/** How far each asynchronous outlet read the outbox: the last record it took (spec 6.3). */
export const bunnyOutboxCursors = sqliteTable('local_runtime_bunny_outbox_cursors', {
  outlet: text('outlet').primaryKey().notNull(),
  throughSeq: integer('through_seq').notNull(),
  updatedAtMs: integer('updated_at_ms').notNull(),
});

/** Coordinator-side event pull cursor per remote executor_id. */
export const assignmentPeerCursors = sqliteTable('assignment_peer_cursors', {
  executorId: text('executor_id').primaryKey().notNull(),
  afterSeq: integer('after_seq').notNull(),
  updatedAtMs: integer('updated_at_ms').notNull(),
});

/** Coordinator-side dedupe log for pulled remote executor events (retained 30 days). */
export const assignmentPeerSeen = sqliteTable('assignment_peer_seen', {
  dedupeKey: text('dedupe_key').primaryKey().notNull(),
  atMs: integer('at_ms').notNull(),
});

/** Shared peer identity & watermark metadata (coordinator_id, executor_id, outbox watermarks). */
export const assignmentPeerMeta = sqliteTable('assignment_peer_meta', {
  key: text('key').primaryKey().notNull(),
  value: text('value').notNull(),
});

/** Executor-side external task records (isolated from this machine's own Bunny assignment ledger). */
export const assignmentExecutorTasks = sqliteTable('assignment_executor_tasks', {
  sessionId: text('session_id').primaryKey().notNull(),
  coordinatorId: text('coordinator_id').notNull(),
  coordinatorJson: text('coordinator_json').notNull(),
  projectDir: text('project_dir').notNull(),
  workspaceDir: text('workspace_dir').notNull(),
  runLocation: text('run_location').notNull(),
  permissionMode: text('permission_mode'),
  reminderJson: text('reminder_json').notNull(),
  skillsJson: text('skills_json').notNull(),
  state: text('state').notNull(),
  createdAtMs: integer('created_at_ms').notNull(),
  closedAtMs: integer('closed_at_ms'),
});

/** Executor-side reliable outbox partitioned by coordinator_id. */
export const assignmentExecutorOutbox = sqliteTable(
  'assignment_executor_outbox',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    coordinatorId: text('coordinator_id').notNull(),
    sessionId: text('session_id').notNull(),
    turnId: text('turn_id'),
    kind: text('kind').notNull(),
    payloadJson: text('payload_json').notNull(),
    createdAtMs: integer('created_at_ms').notNull(),
  },
  (table) => [
    index('idx_assignment_executor_outbox_coordinator').on(table.coordinatorId, table.seq),
  ],
);

/**
 * Per-item append-only action ledger (`local_runtime_task_space_ledger`). Written synchronously
 * and deterministically on every substantive item change; read only by Bunny tools and tests.
 */
export const bunnySpaceLedger = sqliteTable(
  'local_runtime_task_space_ledger',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    spaceId: text('space_id').notNull(),
    action: text('action').notNull(),
    actor: text('actor').notNull(),
    payload: text('payload_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    dedupeKey: text('dedupe_key'),
    createdAtMs: integer('created_at_ms').notNull(),
  },
  (table) => [
    index('idx_task_space_ledger_space').on(table.spaceId, table.seq),
    uniqueIndex('idx_task_space_ledger_dedupe')
      .on(table.dedupeKey)
      .where(sql`${table.dedupeKey} IS NOT NULL`),
    check(
      'task_space_ledger_identity',
      sql`length(trim(${table.spaceId})) > 0 AND length(trim(${table.action})) > 0
        AND (${table.dedupeKey} IS NULL OR length(trim(${table.dedupeKey})) > 0)`,
    ),
    check('task_space_ledger_actor', sql`${table.actor} IN ('user', 'bunny', 'system')`),
    check(
      'task_space_ledger_payload',
      sql`json_valid(${table.payload}) AND json_type(${table.payload}) = 'object'`,
    ),
    check('task_space_ledger_timestamp', sql`${table.createdAtMs} >= 0`),
  ],
);

const BUNNY_PROACTIVE_SUGGESTION_CATEGORIES = [
  'cron',
  'skill',
  'space_merge',
  'space_tidy_action',
] as const;

export type BunnyProactiveSuggestionCategory =
  (typeof BUNNY_PROACTIVE_SUGGESTION_CATEGORIES)[number];

const BUNNY_PROACTIVE_SUGGESTION_STATUSES = [
  'candidate',
  'shown',
  'acted',
  'dismissed_30d',
  'dismissed_permanent',
] as const;

export type BunnyProactiveSuggestionStatus = (typeof BUNNY_PROACTIVE_SUGGESTION_STATUSES)[number];

/**
 * Single-candidate proactive suggestion pool and cooldown/permanent-dismissal ledger (`v26`).
 * At most one row may stay in `status = 'candidate'` at a time; dismissed and acted rows keep
 * their `fingerprint` so 30-day cooldowns and permanent dismissals remain enforceable.
 */
export const bunnyProactiveSuggestions = sqliteTable(
  'local_runtime_bunny_proactive_suggestions',
  {
    id: text('id').primaryKey().notNull(),
    fingerprint: text('fingerprint').notNull().unique(),
    category: text('category', { enum: BUNNY_PROACTIVE_SUGGESTION_CATEGORIES }).notNull(),
    status: text('status', { enum: BUNNY_PROACTIVE_SUGGESTION_STATUSES }).notNull(),
    payloadJson: text('payload_json').notNull(),
    confidence: integer('confidence').notNull(),
    shownAtMs: integer('shown_at_ms'),
    cooldownUntilMs: integer('cooldown_until_ms'),
    questionnaireRequestId: text('questionnaire_request_id'),
    createdAtMs: integer('created_at_ms').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [
    index('idx_bunny_proactive_suggestions_status').on(table.status, table.updatedAtMs),
    index('idx_bunny_proactive_suggestions_questionnaire')
      .on(table.questionnaireRequestId)
      .where(sql`${table.questionnaireRequestId} IS NOT NULL`),
    check(
      'proactive_suggestions_identity',
      sql`length(trim(${table.id})) > 0 AND length(trim(${table.fingerprint})) > 0`,
    ),
    check(
      'proactive_suggestions_category',
      sql`${table.category} IN ('cron', 'skill', 'space_merge', 'space_tidy_action')`,
    ),
    check(
      'proactive_suggestions_status',
      sql`${table.status} IN ('candidate', 'shown', 'acted', 'dismissed_30d', 'dismissed_permanent')`,
    ),
    check(
      'proactive_suggestions_payload',
      sql`json_valid(${table.payloadJson}) AND json_type(${table.payloadJson}) = 'object'`,
    ),
    check(
      'proactive_suggestions_timestamps',
      sql`${table.createdAtMs} >= 0 AND ${table.updatedAtMs} >= 0`,
    ),
  ],
);

const BUNNY_STORE_TABLES = [
  bunnyTaskTelemetry,
  bunnySpaces,
  bunnySpaceSessions,
  bunnySpaceLedger,
  bunnyMemoryCursors,
  bunnySettings,
  bunnyAssignmentTasks,
  bunnyAssignmentTaskEvents,
  bunnyWorkingStateEntries,
  bunnyWorkingStateEvents,
  bunnyDeliveryBaseline,
  bunnyArtifactLibrary,
  bunnyMediaDescriptions,
  bunnyScheduleOrigins,
  bunnyMessageReactions,
  bunnyReadStates,
  bunnyInbox,
  bunnyOutbox,
  bunnyOutboxCursors,
  bunnyProactiveSuggestions,
  assignmentPeerCursors,
  assignmentPeerSeen,
  assignmentPeerMeta,
  assignmentExecutorTasks,
  assignmentExecutorOutbox,
] as const;

/** 启动时的轻量 schema 检查用：每张表应有的列。 */
export const BUNNY_STORE_TABLE_METADATA = BUNNY_STORE_TABLES.map((table) => {
  const config = getTableConfig(table);
  return { name: config.name, columns: config.columns.map((column) => column.name) };
});

/**
 * Bunny 步快照（service/bunny-step-snapshot，经 infra/db/bunny-store-snapshot.ts 只读）整表复制的表：
 * 这些行原地更新，只有副本能说明当时的值。不含任务遥测、媒体描述、产物库、消息表情、已读状态、inbox 与 outbox（不进提示词）和只追加的事件表。
 */
export const BUNNY_STEP_SNAPSHOT_TABLE_NAMES: readonly string[] = [
  bunnySpaces,
  bunnySpaceSessions,
  bunnyMemoryCursors,
  bunnySettings,
  bunnyAssignmentTasks,
  bunnyWorkingStateEntries,
  bunnyDeliveryBaseline,
  bunnyScheduleOrigins,
  bunnyProactiveSuggestions,
].map((table) => getTableConfig(table).name);

/** 步快照只记最大 seq 的只追加事件表：按 seq 截断即可还原。 */
export const BUNNY_STEP_HIGH_WATER_TABLE_NAMES: readonly string[] = [
  bunnyAssignmentTaskEvents,
  bunnyWorkingStateEvents,
  bunnySpaceLedger,
].map((table) => getTableConfig(table).name);
