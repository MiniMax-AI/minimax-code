import type { MigrationDatabase, MigrationEntry } from './migrate.js';

/**
 * Bunny 独立库迁移项。
 * 仅当迁移包含破坏旧版读写语义的变更（删表、删列、重命名、语义不兼容约束等）时设置
 * `minCompatibleVersion`；纯增量迁移（建表、建索引、新增可空或带默认值列）不设置该字段。
 */
export interface BunnyStoreMigrationEntry extends MigrationEntry {
  readonly minCompatibleVersion?: number;
}

/** Bunny 独立库的迁移历史表，与大库的 `local_runtime_v2_schema_migrations` 分开。 */
export const BUNNY_STORE_MIGRATION_HISTORY_TABLE = 'bunny_schema_migrations';

/** Bunny 独立库 v1：空间、空间会话、记忆游标、设置。 */
const createBunnyStore: MigrationEntry = {
  version: 1,
  name: 'create_bunny_store',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_task_spaces (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      objective TEXT NOT NULL DEFAULT '',
      context_json TEXT NOT NULL DEFAULT '[]',
      projects_json TEXT NOT NULL DEFAULT '[]',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS local_runtime_task_space_sessions (
      session_id TEXT PRIMARY KEY NOT NULL,
      space_id TEXT NOT NULL REFERENCES local_runtime_task_spaces(id) ON DELETE CASCADE,
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_space_sessions_space
      ON local_runtime_task_space_sessions(space_id);
    CREATE TABLE IF NOT EXISTS local_runtime_bunny_memory_cursors (
      session_id TEXT PRIMARY KEY NOT NULL,
      through_row_id INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bunny_settings (
      key TEXT PRIMARY KEY NOT NULL,
      value_json TEXT NOT NULL
    );
  `,
};

/**
 * Bunny 独立库 v2：派活任务与事件。会话在大库，所以不设指向会话的外键；事件对任务的外键
 * 同库，保留级联删除。
 */
const createAssignmentTasks: MigrationEntry = {
  version: 2,
  name: 'create_assignment_tasks',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_assignment_tasks (
      task_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      assigner_session_id TEXT NOT NULL,
      assigner_agent_name TEXT NOT NULL,
      assigner_was_root INTEGER,
      via TEXT NOT NULL,
      depth INTEGER NOT NULL,
      report_back INTEGER NOT NULL,
      assigned_at_ms INTEGER NOT NULL,
      goal TEXT,
      done_when_json TEXT,
      user_words TEXT,
      request_id TEXT,
      request_assigner_session_id TEXT,
      pending_start_content TEXT,
      pending_start_queued_at_ms INTEGER,
      completion_state TEXT,
      completion_by TEXT,
      completion_at_ms INTEGER,
      completion_summary TEXT,
      review_session_id TEXT,
      review_turn_id TEXT,
      review_report_key TEXT,
      review_summary TEXT,
      last_reported_key TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      CONSTRAINT assignment_tasks_identity CHECK (
        length(trim(task_id)) > 0 AND length(trim(session_id)) > 0
      ),
      CONSTRAINT assignment_tasks_depth CHECK (depth >= 1),
      CONSTRAINT assignment_tasks_flags CHECK (
        report_back IN (0, 1) AND (assigner_was_root IS NULL OR assigner_was_root IN (0, 1))
      ),
      CONSTRAINT assignment_tasks_done_when CHECK (
        done_when_json IS NULL OR (json_valid(done_when_json) AND json_type(done_when_json) = 'array')
      ),
      CONSTRAINT assignment_tasks_pending_start CHECK (
        (pending_start_content IS NULL) = (pending_start_queued_at_ms IS NULL)
      ),
      CONSTRAINT assignment_tasks_completion CHECK (
        (completion_state IS NULL AND completion_by IS NULL AND completion_at_ms IS NULL AND completion_summary IS NULL)
        OR (completion_state IS NOT NULL AND completion_by IS NOT NULL AND completion_at_ms IS NOT NULL)
      ),
      CONSTRAINT assignment_tasks_review CHECK (
        (review_session_id IS NULL AND review_turn_id IS NULL AND review_report_key IS NULL AND review_summary IS NULL)
        OR (review_session_id IS NOT NULL AND review_turn_id IS NOT NULL AND review_report_key IS NOT NULL AND review_summary IS NOT NULL)
      ),
      CONSTRAINT assignment_tasks_timestamps CHECK (
        revision >= 0 AND created_at_ms >= 0 AND updated_at_ms >= created_at_ms
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_assignment_tasks_session
      ON local_runtime_assignment_tasks(session_id);
    CREATE INDEX IF NOT EXISTS idx_assignment_tasks_assigner_agent
      ON local_runtime_assignment_tasks(assigner_agent_name, assigned_at_ms);
    CREATE INDEX IF NOT EXISTS idx_assignment_tasks_assigner_session
      ON local_runtime_assignment_tasks(assigner_session_id);
    CREATE INDEX IF NOT EXISTS idx_assignment_tasks_review
      ON local_runtime_assignment_tasks(review_session_id) WHERE review_session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_assignment_tasks_pending
      ON local_runtime_assignment_tasks(pending_start_queued_at_ms)
      WHERE pending_start_queued_at_ms IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_assignment_tasks_request
      ON local_runtime_assignment_tasks(request_assigner_session_id, request_id)
      WHERE request_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS local_runtime_assignment_task_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES local_runtime_assignment_tasks(task_id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      dedupe_key TEXT,
      created_at_ms INTEGER NOT NULL,
      CONSTRAINT assignment_task_events_identity CHECK (
        length(trim(task_id)) > 0 AND length(trim(type)) > 0
        AND (dedupe_key IS NULL OR length(trim(dedupe_key)) > 0)
      ),
      CONSTRAINT assignment_task_events_payload CHECK (
        json_valid(payload_json) AND json_type(payload_json) = 'object'
      ),
      CONSTRAINT assignment_task_events_timestamp CHECK (created_at_ms >= 0)
    );
    CREATE INDEX IF NOT EXISTS idx_assignment_task_events_task
      ON local_runtime_assignment_task_events(task_id, seq);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_assignment_task_events_dedupe
      ON local_runtime_assignment_task_events(dedupe_key)
      WHERE dedupe_key IS NOT NULL;
  `,
};

/**
 * Bunny 独立库 v3：工作状态台账（近期约定）及其变更事件。条目只在 Bunny 初始化时删除；
 * 事件的最大 `seq` 是台账版本，`operation_id` 让重放的整理写入成为空操作。
 */
const createWorkingState: MigrationEntry = {
  version: 3,
  name: 'create_working_state',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_working_state_entries (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL,
      scope TEXT NOT NULL,
      text TEXT NOT NULL,
      replaces TEXT,
      expires_at_ms INTEGER,
      supersedes TEXT,
      status TEXT NOT NULL,
      close_reason TEXT,
      source_session_id TEXT,
      source_message_id TEXT,
      source_at_ms INTEGER,
      author TEXT NOT NULL,
      inferred INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT NOT NULL,
      handoff_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      closed_at_ms INTEGER,
      CONSTRAINT working_state_entries_kind
        CHECK (kind IN ('correction', 'constraint', 'open_question', 'context_gap')),
      CONSTRAINT working_state_entries_scope
        CHECK (scope = 'global' OR (kind = 'context_gap' AND scope LIKE 'space:_%')),
      CONSTRAINT working_state_entries_status CHECK (status IN ('active', 'superseded', 'done')),
      CONSTRAINT working_state_entries_close_reason
        CHECK (close_reason IS NULL OR close_reason IN ('done', 'answered', 'withdrawn', 'expired')),
      CONSTRAINT working_state_entries_author CHECK (author IN ('front', 'compactor', 'user')),
      CONSTRAINT working_state_entries_updated_by
        CHECK (updated_by IN ('front', 'compactor', 'user', 'system'))
    );
    CREATE INDEX IF NOT EXISTS idx_working_state_entries_status_updated
      ON local_runtime_working_state_entries(status, updated_at_ms);
    CREATE INDEX IF NOT EXISTS idx_working_state_entries_source
      ON local_runtime_working_state_entries(source_message_id, kind);
    CREATE TABLE IF NOT EXISTS local_runtime_working_state_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      operation_id TEXT,
      created_at_ms INTEGER NOT NULL,
      CONSTRAINT working_state_events_action
        CHECK (action IN ('add', 'supersede', 'close', 'expire', 'confirm')),
      CONSTRAINT working_state_events_actor
        CHECK (actor IN ('front', 'compactor', 'user', 'system'))
    );
    CREATE INDEX IF NOT EXISTS idx_working_state_events_entry
      ON local_runtime_working_state_events(entry_id, seq);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_working_state_events_operation
      ON local_runtime_working_state_events(operation_id)
      WHERE operation_id IS NOT NULL;
  `,
};

/**
 * Bunny 独立库 v4：投递基线（spec 9.4）。每个主对话记录增量块上次投递的任务、台账条目、
 * 空间 context.md 和 UI 空间状态；保留键 `baseline` 表示该对话已有基线。
 */
const createDeliveryBaseline: MigrationEntry = {
  version: 4,
  name: 'create_delivery_baseline',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_bunny_delivery_baseline (
      session_id TEXT NOT NULL,
      entry_key TEXT NOT NULL,
      delivered_state TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (session_id, entry_key)
    );
  `,
};

function hasColumn(database: MigrationDatabase, table: string, column: string): boolean {
  return (
    database.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).all(column)
      .length > 0
  );
}

/**
 * Bunny 独立库 v5：收敛 v1、v2 被原地改写前后的两种表结构。
 *
 * v2 原地加了 `user_words`，v1 原地删了 `local_runtime_task_spaces.status`；早先建的库已记下
 * 1–4，不会再跑新 DDL，打开时缺 `user_words` 被当成损坏改名。这里补齐缺的列：
 * `user_words` 给当前代码用；`status` 当前代码不读不写，留给仍在用同一数据目录的旧版本，
 * 它们缺这一列也会把库改名重建。只补列，可以重复执行。已有版本不要再原地改，追加新版本。
 */
const convergeRewrittenColumns: MigrationEntry = {
  version: 5,
  name: 'converge_rewritten_columns',
  up: (database) => {
    if (!hasColumn(database, 'local_runtime_assignment_tasks', 'user_words')) {
      database.exec('ALTER TABLE local_runtime_assignment_tasks ADD COLUMN user_words TEXT');
    }
    if (!hasColumn(database, 'local_runtime_task_spaces', 'status')) {
      database.exec(
        "ALTER TABLE local_runtime_task_spaces ADD COLUMN status TEXT NOT NULL DEFAULT 'active'",
      );
    }
  },
};

/**
 * Bunny 独立库 v6：账本条目的关闭说明。`answered` 记用户的回答，`withdrawn` 记规则为什么不再
 * 适用，关闭的条目注入期间连同说明一起列出。只补列，可以重复执行。
 */
const addWorkingStateCloseNote: MigrationEntry = {
  version: 6,
  name: 'add_working_state_close_note',
  up: (database) => {
    if (!hasColumn(database, 'local_runtime_working_state_entries', 'close_note')) {
      database.exec('ALTER TABLE local_runtime_working_state_entries ADD COLUMN close_note TEXT');
    }
  },
};

/**
 * Bunny 独立库 v7：用户导入空间的文件。它们不属于任何会话，产物目录把它们和会话交付列在一起；
 * 空间被删除时清空 `space_id`。纯建表。
 */
const createArtifactLibrary: MigrationEntry = {
  version: 7,
  name: 'create_artifact_library',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_artifact_library (
      id TEXT PRIMARY KEY NOT NULL,
      asset_key TEXT NOT NULL,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      category TEXT NOT NULL,
      workspace_dir TEXT NOT NULL,
      space_id TEXT,
      imported_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_artifact_library_space
      ON local_runtime_artifact_library(space_id);
  `,
};

/** Bunny 独立库 v8：分段压缩写下的附件描述（spec 12.6），每个附件一行。纯建表。 */
const createMediaDescriptions: MigrationEntry = {
  version: 8,
  name: 'create_bunny_media_descriptions',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_bunny_media_descriptions (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      description TEXT NOT NULL,
      seen INTEGER NOT NULL CHECK (seen IN (0, 1)),
      compaction_id TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (session_id, message_id, asset_id)
    );
  `,
};

/**
 * Bunny 独立库 v9：业务埋点的 outbox（默认决定 10）。每行一条待上报事件，渲染进程按 `seq`
 * 拉取、确认后删除。纯建表。
 */
const createTelemetryOutbox: MigrationEntry = {
  version: 9,
  name: 'create_bunny_telemetry_outbox',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_bunny_telemetry_outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event TEXT NOT NULL,
      session_id TEXT NOT NULL,
      occurred_at_ms INTEGER NOT NULL,
      params_json TEXT NOT NULL,
      CONSTRAINT bunny_telemetry_outbox_params CHECK (
        json_valid(params_json) AND json_type(params_json) = 'object'
      )
    );
  `,
};

/**
 * Bunny 独立库 v10：业务埋点已取消，删掉 v9 的 outbox 表，以及只给埋点用的首次使用、
 * 每日快照两个标记。v9 保留在链上，已经跑过它的库由这一步收掉。
 */
const dropTelemetryOutbox: BunnyStoreMigrationEntry = {
  version: 10,
  name: 'drop_bunny_telemetry_outbox',
  minCompatibleVersion: 10,
  up: `
    DROP TABLE IF EXISTS local_runtime_bunny_telemetry_outbox;
    DELETE FROM bunny_settings
      WHERE key IN ('telemetryFirstUseReported', 'telemetryDailySnapshotDay');
  `,
};

/** v11：只持久化 Desktop 创建和关闭任务的业务埋点，不恢复已退役的事件。 */
const createTaskTelemetry: MigrationEntry = {
  version: 11,
  name: 'create_bunny_task_telemetry',
  up: `CREATE TABLE local_runtime_bunny_task_telemetry (
    event_id TEXT PRIMARY KEY NOT NULL,
    event TEXT NOT NULL,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    occurred_at_ms INTEGER NOT NULL,
    params_json TEXT NOT NULL
  );`,
};

/**
 * Bunny 独立库 v12：按核对轮次查已结束核对的索引。每轮收尾只数「本轮核对过几个任务」，
 * 过去要把全库 `review.finished` 事件读进内存再筛；这一步让筛选落到索引上。
 */
const indexReviewFinishedTurn: MigrationEntry = {
  version: 12,
  name: 'index_review_finished_turn',
  up: `
    CREATE INDEX IF NOT EXISTS idx_assignment_task_events_review_turn
      ON local_runtime_assignment_task_events(json_extract(payload_json, '$.reviewTurnId'))
      WHERE type = 'review.finished';
  `,
};

/**
 * Bunny 独立库 v13：默认空间不再特殊。旧版本自动建的 `id='default'` 那一行改名为「默认事项」，
 * 此后是普通事项；没有归属的导入资料归入这一行。没有这一行时什么都不做。目录和文件不动。
 */
const retireDefaultSpace: MigrationEntry = {
  version: 13,
  name: 'retire_default_space',
  up: (database) => {
    const row = database
      .prepare('SELECT 1 FROM local_runtime_task_spaces WHERE id = ?')
      .all('default');
    if (row.length === 0) return;
    const now = Date.now();
    database
      .prepare('UPDATE local_runtime_task_spaces SET name = ?, updated_at_ms = ? WHERE id = ?')
      .run('默认事项', now, 'default');
    database
      .prepare(
        'UPDATE local_runtime_artifact_library SET space_id = ?, updated_at_ms = ? WHERE space_id IS NULL',
      )
      .run('default', now);
  },
};

/**
 * Bunny 独立库 v14：任务记下派发它的 IM 会话地址（只存地址，不存微信 context token），
 * 回传和核对结论由此回推原渠道。老任务这一列为空，行为不变。
 */
const addAssignmentOriginChannel: MigrationEntry = {
  version: 14,
  name: 'add_assignment_origin_channel',
  up: (database) => {
    if (!hasColumn(database, 'local_runtime_assignment_tasks', 'origin_channel_json'))
      database.exec(
        'ALTER TABLE local_runtime_assignment_tasks ADD COLUMN origin_channel_json TEXT',
      );
  },
};

/**
 * Bunny 独立库 v15：Bunny 从 IM 会话里建的定时任务和自我提醒，记下那个会话地址
 * （只存地址，不存微信 context token），每次运行的结果由此回推原渠道。
 */
const createScheduleOrigins: MigrationEntry = {
  version: 15,
  name: 'create_bunny_schedule_origins',
  up: (database) => {
    database.exec(`CREATE TABLE IF NOT EXISTS local_runtime_bunny_schedule_origins (
      cron_id TEXT PRIMARY KEY NOT NULL,
      origin_channel_json TEXT NOT NULL,
      recorded_at_ms INTEGER NOT NULL
    )`);
  },
};

/**
 * Bunny 独立库 v16：排队任务开始时要附带的文件。`pending_start` 原先只存任务说明，排队的任务
 * 开始时附件全丢；这一列存派出时算好的本地路径（JSON 数组）。老任务这一列为空，即没有附件。只补列，
 * 可以重复执行。
 */
const addPendingStartAttachments: MigrationEntry = {
  version: 16,
  name: 'add_pending_start_attachments',
  up: (database) => {
    if (!hasColumn(database, 'local_runtime_assignment_tasks', 'pending_start_attachments_json'))
      database.exec(
        'ALTER TABLE local_runtime_assignment_tasks ADD COLUMN pending_start_attachments_json TEXT',
      );
  },
};

/**
 * Bunny 独立库 v17：用户给 Bunny 主对话里 Bunny 回复加的表情，每个（会话，消息，块）一个；
 * 目前只存储和显示，Bunny 暂不读取。新建表，可以重复执行。
 */
const createMessageReactions: MigrationEntry = {
  version: 17,
  name: 'create_bunny_message_reactions',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_bunny_message_reactions (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      part_id TEXT NOT NULL,
      emoji TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (session_id, message_id, part_id)
    );
  `,
};

/**
 * Bunny 独立库 v18：Bunny 主对话的逐条已读状态，每个（账号，主对话）一行。原来存在各安装包
 * 渲染进程的 localStorage 里，各包各一份，换包或久未打开的包会把别处读过的回复显示成未读；
 * 移到这里后本机所有安装包、窗口共用。`revision` 每次保存加一，用于检测并发写；
 * `observed_through_ms` 是这份状态连续看到的最新回复时间，读取时取本会话各账号的最大值。新建表，可以重复执行。
 */
const createReadStates: MigrationEntry = {
  version: 18,
  name: 'create_bunny_read_states',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_bunny_read_states (
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      state_json TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      observed_through_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, session_id)
    );
  `,
};

/**
 * Bunny 独立库 v19：写入前审核命中过的本机黑名单。
 *
 * 账本条目和空间 context.md 一旦落库就会被之后每一轮重新注入，所以审核必须发生在写入前。
 * 审核服务返回的只有放行/拦截，没有命中子串；命中片段由本地收窄得到，记在这里，下次写入
 * 先扫本表（零延迟、不走网络）。与账本同库，随账本一起备份、一起重置。纯建表。
 */
const createWriteReviewBlocklist: MigrationEntry = {
  version: 19,
  name: 'create_write_review_blocklist',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_working_state_blocklist (
      fragment TEXT PRIMARY KEY NOT NULL,
      scene TEXT NOT NULL,
      first_seen_at_ms INTEGER NOT NULL,
      last_seen_at_ms INTEGER NOT NULL,
      hits INTEGER NOT NULL DEFAULT 1,
      CONSTRAINT working_state_blocklist_fragment CHECK (length(trim(fragment)) > 0),
      CONSTRAINT working_state_blocklist_hits CHECK (hits >= 1),
      CONSTRAINT working_state_blocklist_timestamps
        CHECK (first_seen_at_ms >= 0 AND last_seen_at_ms >= first_seen_at_ms)
    );
  `,
};

/**
 * Bunny 独立库 v20：去掉 v19 的本机黑名单，改为给账本条目打不可见标记。
 *
 * 写入前审核不再记命中片段，也不再拿片段在本地比对之后的写入，每次写入都以审核结论为准，
 * 所以删掉 v19 的表（表里只有被拒片段，没有别处引用）。v19 保留在链上：已经跑过它的库
 * 由这一步收掉，新库建了再删，结果相同。
 *
 * 新增 `review_hidden_at_ms`：压缩写入在截止时间后才收到的拒绝结论，把已写入的那条记录标成
 * 不可见（记标记时间，空为可见）。被标记的行留在表里供本机备份，注入和读取都跳过它。
 * 只删表、补列，可以重复执行。
 */
const hideRefusedWorkingStateEntries: BunnyStoreMigrationEntry = {
  version: 20,
  name: 'hide_refused_working_state_entries',
  minCompatibleVersion: 20,
  up: (database) => {
    database.exec('DROP TABLE IF EXISTS local_runtime_working_state_blocklist');
    if (!hasColumn(database, 'local_runtime_working_state_entries', 'review_hidden_at_ms'))
      database.exec(
        'ALTER TABLE local_runtime_working_state_entries ADD COLUMN review_hidden_at_ms INTEGER',
      );
  },
};

/**
 * Bunny 独立库 v21：事件驱动一期的三张表。`local_runtime_bunny_inbox` 每个唤起主对话的事件（含用户的输入）和
 * Worker 自己用的信号一行，处理状态只由 Worker 改；`local_runtime_bunny_outbox` 主对话给用户看的输出一条一行
 * （Bunny 的话、一轮结束）；`local_runtime_bunny_outbox_cursors` 记每个异步出口读到哪一行。
 * 只建表建索引，不改已有表：撤销这一版本的代码后，旧版本不读这三张表，也不在打开时检查它们。
 */
const createInboxOutbox: MigrationEntry = {
  version: 21,
  name: 'create_bunny_inbox_outbox',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_bunny_inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      producer TEXT NOT NULL,
      target_session_id TEXT NOT NULL,
      task_session_id TEXT,
      payload_json TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      not_before_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      awaiting_idle INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      claimed_until_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER,
      CONSTRAINT bunny_inbox_identity CHECK (
        length(trim(type)) > 0 AND length(trim(producer)) > 0
        AND length(trim(target_session_id)) > 0 AND length(trim(dedupe_key)) > 0
      ),
      CONSTRAINT bunny_inbox_payload CHECK (
        json_valid(payload_json) AND json_type(payload_json) = 'object'
      ),
      CONSTRAINT bunny_inbox_status CHECK (
        status IN ('pending', 'claimed', 'done', 'skipped', 'abandoned', 'expired', 'bypassed')
      ),
      CONSTRAINT bunny_inbox_flags CHECK (awaiting_idle IN (0, 1) AND attempts >= 0),
      CONSTRAINT bunny_inbox_timestamps CHECK (
        created_at_ms >= 0 AND updated_at_ms >= created_at_ms AND not_before_ms >= 0
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bunny_inbox_dedupe
      ON local_runtime_bunny_inbox(dedupe_key);
    CREATE INDEX IF NOT EXISTS idx_bunny_inbox_open
      ON local_runtime_bunny_inbox(target_session_id, seq)
      WHERE status IN ('pending', 'claimed');
    CREATE INDEX IF NOT EXISTS idx_bunny_inbox_task
      ON local_runtime_bunny_inbox(task_session_id, type)
      WHERE task_session_id IS NOT NULL AND status IN ('pending', 'claimed');
    CREATE TABLE IF NOT EXISTS local_runtime_bunny_outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      session_id TEXT NOT NULL,
      turn_id TEXT,
      origin_channel_json TEXT,
      payload_json TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      CONSTRAINT bunny_outbox_identity CHECK (
        length(trim(kind)) > 0 AND length(trim(session_id)) > 0 AND length(trim(dedupe_key)) > 0
      ),
      CONSTRAINT bunny_outbox_kind CHECK (
        kind IN ('message', 'main_turn_ended')
      ),
      CONSTRAINT bunny_outbox_payload CHECK (
        json_valid(payload_json) AND json_type(payload_json) = 'object'
      ),
      CONSTRAINT bunny_outbox_timestamps CHECK (
        created_at_ms >= 0 AND updated_at_ms >= created_at_ms
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bunny_outbox_dedupe
      ON local_runtime_bunny_outbox(dedupe_key);
    CREATE INDEX IF NOT EXISTS idx_bunny_outbox_turn
      ON local_runtime_bunny_outbox(session_id, turn_id)
      WHERE turn_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS local_runtime_bunny_outbox_cursors (
      outlet TEXT PRIMARY KEY NOT NULL,
      through_seq INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `,
};

/**
 * Bunny 独立库 v22：事项原地软删除标记列 `deleted_at_ms` 与单事项只追加动作台账表
 * `local_runtime_task_space_ledger`。只补列、新建表建索引，可重复执行。
 */
const addSpaceSoftDeleteAndLedger = {
  version: 22,
  name: 'add_space_soft_delete_and_ledger',
  up: (database) => {
    if (!hasColumn(database, 'local_runtime_task_spaces', 'deleted_at_ms')) {
      database.exec('ALTER TABLE local_runtime_task_spaces ADD COLUMN deleted_at_ms INTEGER');
    }
    database.exec(`
      CREATE TABLE IF NOT EXISTS local_runtime_task_space_ledger (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        space_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        dedupe_key TEXT,
        created_at_ms INTEGER NOT NULL,
        CONSTRAINT task_space_ledger_identity CHECK (
          length(trim(space_id)) > 0 AND length(trim(action)) > 0
          AND (dedupe_key IS NULL OR length(trim(dedupe_key)) > 0)
        ),
        CONSTRAINT task_space_ledger_actor CHECK (actor IN ('user', 'bunny', 'system')),
        CONSTRAINT task_space_ledger_payload CHECK (
          json_valid(payload_json) AND json_type(payload_json) = 'object'
        ),
        CONSTRAINT task_space_ledger_timestamp CHECK (created_at_ms >= 0)
      );
      CREATE INDEX IF NOT EXISTS idx_task_space_ledger_space
        ON local_runtime_task_space_ledger(space_id, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_space_ledger_dedupe
        ON local_runtime_task_space_ledger(dedupe_key)
        WHERE dedupe_key IS NOT NULL;
    `);
  },
} satisfies MigrationEntry;

/**
 * Bunny 独立库 v23：放宽 `local_runtime_working_state_entries` 的 `working_state_entries_scope`
 * CHECK 约束，允许 `correction`、`constraint`、`open_question`、`context_gap` 四类条目绑定
 * `global` 或活跃事项 `space:<id>`。原地重建该表并保留全部 21 列、存量行、事件表与索引，幂等可重入。
 */
const relaxWorkingStateScopeCheck = {
  version: 23,
  name: 'relax_working_state_scope_check',
  up: (database) => {
    const master = database
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'local_runtime_working_state_entries'",
      )
      .all()[0] as { sql?: string } | undefined;
    if (!master?.sql || !master.sql.includes("kind = 'context_gap'")) return;

    const cols = [
      'id',
      'kind',
      'scope',
      'text',
      'replaces',
      'expires_at_ms',
      'supersedes',
      'status',
      'close_reason',
      'close_note',
      'source_session_id',
      'source_message_id',
      'source_at_ms',
      'author',
      'inferred',
      'updated_by',
      'handoff_at_ms',
      'created_at_ms',
      'updated_at_ms',
      'closed_at_ms',
      'review_hidden_at_ms',
    ].join(', ');

    database.exec(`
      DROP TABLE IF EXISTS local_runtime_working_state_entries_v23;
      CREATE TABLE local_runtime_working_state_entries_v23 (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        text TEXT NOT NULL,
        replaces TEXT,
        expires_at_ms INTEGER,
        supersedes TEXT,
        status TEXT NOT NULL,
        close_reason TEXT,
        close_note TEXT,
        source_session_id TEXT,
        source_message_id TEXT,
        source_at_ms INTEGER,
        author TEXT NOT NULL,
        inferred INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT NOT NULL,
        handoff_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        closed_at_ms INTEGER,
        review_hidden_at_ms INTEGER,
        CONSTRAINT working_state_entries_kind
          CHECK (kind IN ('correction', 'constraint', 'open_question', 'context_gap')),
        CONSTRAINT working_state_entries_scope
          CHECK (scope = 'global' OR scope LIKE 'space:_%'),
        CONSTRAINT working_state_entries_status CHECK (status IN ('active', 'superseded', 'done')),
        CONSTRAINT working_state_entries_close_reason
          CHECK (close_reason IS NULL OR close_reason IN ('done', 'answered', 'withdrawn', 'expired')),
        CONSTRAINT working_state_entries_author CHECK (author IN ('front', 'compactor', 'user')),
        CONSTRAINT working_state_entries_updated_by
          CHECK (updated_by IN ('front', 'compactor', 'user', 'system'))
      );
      INSERT INTO local_runtime_working_state_entries_v23 (${cols})
        SELECT ${cols} FROM local_runtime_working_state_entries;
      DROP TABLE local_runtime_working_state_entries;
      ALTER TABLE local_runtime_working_state_entries_v23 RENAME TO local_runtime_working_state_entries;
      CREATE INDEX IF NOT EXISTS idx_working_state_entries_status_updated
        ON local_runtime_working_state_entries(status, updated_at_ms);
      CREATE INDEX IF NOT EXISTS idx_working_state_entries_source
        ON local_runtime_working_state_entries(source_message_id, kind);
    `);
  },
} satisfies MigrationEntry;

/**
 * Bunny 独立库 v24：SSH Bunny 跨机派单与开发机执行端表结构。
 * 独立开发分支曾用 v19 安装这份结构；预发 v19 对应账本审核，v20 和 v21 仍照常执行。
 * 检查已有列和表，保留已使用 SSH Bunny 的库中的任务、游标和待送事件。
 * - 协调端任务表新增执行位置与派单状态列（本机老行默认 `executor_runtime_id='local'`，其余列为 NULL，行为不变）；
 * - 协调端新增游标表 `assignment_peer_cursors` 与去重表 `assignment_peer_seen`；
 * - 两端共用身份元数据表 `assignment_peer_meta`（持久化 `coordinator_id` / `executor_id`）；
 * - 执行端独立维护 `assignment_executor_tasks` 与 `assignment_executor_outbox`，不混入开发机自己的 Bunny 账本。
 */
const addSshBunnyPeerAndExecutorTables = {
  version: 24,
  name: 'add_ssh_bunny_peer_and_executor_tables',
  minCompatibleVersion: 24,
  up: (database) => {
    // SSH 开发版已用 v22、v23 记录其他迁移。按表结构补齐预发变更，不能只信历史版本号。
    addSpaceSoftDeleteAndLedger.up(database);
    relaxWorkingStateScopeCheck.up(database);
    if (!hasColumn(database, 'local_runtime_assignment_tasks', 'executor_runtime_id'))
      database.exec(
        "ALTER TABLE local_runtime_assignment_tasks ADD COLUMN executor_runtime_id TEXT NOT NULL DEFAULT 'local'",
      );
    if (!hasColumn(database, 'local_runtime_assignment_tasks', 'executor_id'))
      database.exec('ALTER TABLE local_runtime_assignment_tasks ADD COLUMN executor_id TEXT');
    if (!hasColumn(database, 'local_runtime_assignment_tasks', 'dispatch_state'))
      database.exec('ALTER TABLE local_runtime_assignment_tasks ADD COLUMN dispatch_state TEXT');
    if (!hasColumn(database, 'local_runtime_assignment_tasks', 'executor_view_json'))
      database.exec(
        'ALTER TABLE local_runtime_assignment_tasks ADD COLUMN executor_view_json TEXT',
      );

    database.exec(`
      CREATE TABLE IF NOT EXISTS assignment_peer_cursors (
        executor_id TEXT PRIMARY KEY NOT NULL,
        after_seq INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assignment_peer_seen (
        dedupe_key TEXT PRIMARY KEY NOT NULL,
        at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assignment_peer_meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assignment_executor_tasks (
        session_id TEXT PRIMARY KEY NOT NULL,
        coordinator_id TEXT NOT NULL,
        coordinator_json TEXT NOT NULL,
        project_dir TEXT NOT NULL,
        workspace_dir TEXT NOT NULL,
        run_location TEXT NOT NULL,
        permission_mode TEXT,
        reminder_json TEXT NOT NULL,
        skills_json TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        closed_at_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS assignment_executor_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        coordinator_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_assignment_executor_outbox_coordinator
        ON assignment_executor_outbox(coordinator_id, seq);
    `);
  },
} satisfies BunnyStoreMigrationEntry;

const persistSshAssignmentDispatch = {
  version: 25,
  name: 'persist_ssh_assignment_dispatch',
  up: (database) => {
    if (!hasColumn(database, 'local_runtime_assignment_tasks', 'pending_remote_dispatch_json')) {
      database.exec(
        'ALTER TABLE local_runtime_assignment_tasks ADD COLUMN pending_remote_dispatch_json TEXT',
      );
    }
  },
} satisfies MigrationEntry;

// 外部助手开发版的 v24、v25 和 SSH 版本重号。旧库可能只具备其中一组列。
const addExternalExecutor: MigrationEntry = {
  version: 27,
  name: 'assignment_external_executor',
  up: (database) => {
    if (!hasColumn(database, 'local_runtime_assignment_tasks', 'executor_runtime_id'))
      addSshBunnyPeerAndExecutorTables.up(database);
    if (!hasColumn(database, 'local_runtime_assignment_tasks', 'pending_remote_dispatch_json'))
      persistSshAssignmentDispatch.up(database);
    if (hasColumn(database, 'local_runtime_assignment_tasks', 'executor_kind')) return;
    database.exec(`
    ALTER TABLE local_runtime_assignment_tasks ADD COLUMN executor_kind TEXT NOT NULL DEFAULT 'bunny'
      CHECK (executor_kind IN ('bunny','external'));
    ALTER TABLE local_runtime_assignment_tasks ADD COLUMN executor_plugin_id TEXT;
    ALTER TABLE local_runtime_assignment_tasks ADD COLUMN executor_label TEXT;
    ALTER TABLE local_runtime_assignment_tasks ADD COLUMN pending_dispatch_id TEXT;
  `);
  },
};

// 外部任务必须和旧版可自动启动的本机任务分开存放。也迁移已用 v22 测试的本地队列。
const isolateExternalQueue: MigrationEntry = {
  version: 28,
  name: 'isolate_external_assignment_queue',
  up: (database) => {
    // 外部助手开发版的 v26、v27 已记录执行方和队列，但没有主动建议表。
    database.exec(createProactiveSuggestions.up);
    if (hasColumn(database, 'local_runtime_assignment_tasks', 'external_start_json')) return;
    database.exec(`
    ALTER TABLE local_runtime_assignment_tasks ADD COLUMN external_start_json TEXT;
    UPDATE local_runtime_assignment_tasks SET
      external_start_json = json_object(
        'content', pending_start_content,
        'queuedAt', pending_start_queued_at_ms,
        'attachments', json(pending_start_attachments_json)
      ),
      pending_start_content = NULL,
      pending_start_queued_at_ms = NULL,
      pending_start_attachments_json = NULL
    WHERE executor_kind = 'external' AND pending_start_content IS NOT NULL;
    CREATE INDEX idx_assignment_external_pending
      ON local_runtime_assignment_tasks(pending_dispatch_id)
      WHERE pending_dispatch_id IS NOT NULL;
  `);
  },
};

const createProactiveSuggestions = {
  version: 26,
  name: 'create_proactive_suggestions',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_bunny_proactive_suggestions (
      id TEXT PRIMARY KEY NOT NULL,
      fingerprint TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      confidence INTEGER NOT NULL,
      shown_at_ms INTEGER,
      cooldown_until_ms INTEGER,
      questionnaire_request_id TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      CONSTRAINT proactive_suggestions_identity
        CHECK (length(trim(id)) > 0 AND length(trim(fingerprint)) > 0),
      CONSTRAINT proactive_suggestions_category
        CHECK (category IN ('cron', 'skill', 'space_merge', 'space_tidy_action')),
      CONSTRAINT proactive_suggestions_status
        CHECK (status IN ('candidate', 'shown', 'acted', 'dismissed_30d', 'dismissed_permanent')),
      CONSTRAINT proactive_suggestions_payload
        CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
      CONSTRAINT proactive_suggestions_timestamps
        CHECK (created_at_ms >= 0 AND updated_at_ms >= 0)
    );
    CREATE INDEX IF NOT EXISTS idx_bunny_proactive_suggestions_status
      ON local_runtime_bunny_proactive_suggestions(status, updated_at_ms);
    CREATE INDEX IF NOT EXISTS idx_bunny_proactive_suggestions_questionnaire
      ON local_runtime_bunny_proactive_suggestions(questionnaire_request_id)
      WHERE questionnaire_request_id IS NOT NULL;
  `,
};

/** Bunny 独立库的迁移链，版本从 1 开始，与大库版本号无关。 */
export const BUNNY_STORE_MIGRATIONS: readonly BunnyStoreMigrationEntry[] = [
  createBunnyStore,
  createAssignmentTasks,
  createWorkingState,
  createDeliveryBaseline,
  convergeRewrittenColumns,
  addWorkingStateCloseNote,
  createArtifactLibrary,
  createMediaDescriptions,
  createTelemetryOutbox,
  dropTelemetryOutbox,
  createTaskTelemetry,
  indexReviewFinishedTurn,
  retireDefaultSpace,
  addAssignmentOriginChannel,
  createScheduleOrigins,
  addPendingStartAttachments,
  createMessageReactions,
  createReadStates,
  createWriteReviewBlocklist,
  hideRefusedWorkingStateEntries,
  createInboxOutbox,
  addSpaceSoftDeleteAndLedger,
  relaxWorkingStateScopeCheck,
  addSshBunnyPeerAndExecutorTables,
  persistSshAssignmentDispatch,
  createProactiveSuggestions,
  addExternalExecutor,
  isolateExternalQueue,
];

/** 当前代码支持的最高 Bunny 独立库 schema 版本号。 */
export const BUNNY_STORE_SCHEMA_VERSION = Math.max(
  ...BUNNY_STORE_MIGRATIONS.map((step) => step.version),
);

/** 当前代码写入 Bunny 独立库时的最低兼容 schema 版本水位。 */
export const BUNNY_STORE_MIN_COMPATIBLE_VERSION = BUNNY_STORE_MIGRATIONS.reduce(
  (watermark, step) => Math.max(watermark, step.minCompatibleVersion ?? 1),
  1,
);
