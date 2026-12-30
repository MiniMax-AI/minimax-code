import type { MigrationEntry } from '../../migrate.js';

// 入队时还没有 Turn。只有拿到 Turn 且抢到 pre_submit 的请求才可以外发。
export const migration: MigrationEntry = {
  version: 79,
  name: 'external_harness_tables',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_external_harness_bindings (
      session_id TEXT PRIMARY KEY NOT NULL
        REFERENCES local_runtime_sessions(session_id) ON DELETE CASCADE,
      plugin_id TEXT NOT NULL,
      harness_id TEXT NOT NULL,
      instance_id TEXT NOT NULL DEFAULT 'default',
      driver_kind TEXT NOT NULL CHECK (driver_kind IN ('acp', 'native-protocol', 'cli-stream', 'custom-adapter')),
      pinned_driver_version TEXT NOT NULL,
      external_thread_id TEXT,
      target_ref TEXT,
      capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
      binding_state TEXT NOT NULL DEFAULT 'active' CHECK (binding_state IN ('active', 'expired', 'detached')),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ext_bindings_plugin_updated
      ON local_runtime_external_harness_bindings(plugin_id, updated_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_ext_bindings_scope
      ON local_runtime_external_harness_bindings(plugin_id, instance_id, external_thread_id)
      WHERE external_thread_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS local_runtime_external_dispatch_ledger (
      dispatch_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL REFERENCES local_runtime_sessions(session_id) ON DELETE CASCADE,
      turn_id TEXT,
      plugin_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      dispatch_phase TEXT NOT NULL CHECK (
        dispatch_phase IN ('pre_submit', 'sending', 'accepted', 'unknown', 'completed', 'unconfirmed', 'failed', 'cancelled')
      ),
      external_ref TEXT,
      external_prompt_hash TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachments_json)),
      result_text TEXT,
      error_code TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ext_dispatch_idem
      ON local_runtime_external_dispatch_ledger(plugin_id, idempotency_key);
    CREATE INDEX IF NOT EXISTS idx_ext_dispatch_session_turn
      ON local_runtime_external_dispatch_ledger(session_id, turn_id, created_at_ms DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ext_dispatch_turn
      ON local_runtime_external_dispatch_ledger(session_id, turn_id) WHERE turn_id IS NOT NULL;
  `,
};
