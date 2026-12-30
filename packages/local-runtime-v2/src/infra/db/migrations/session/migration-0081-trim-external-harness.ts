import type { MigrationEntry } from '../../migrate.js';

// v79 的实例号来自 target_ref，绑定状态恒为 active，去重键等于 dispatch_id。
// 保留已有回复，避免升级时丢失尚未汇报的内容。
export const migration: MigrationEntry = {
  version: 81,
  name: 'trim_external_harness',
  up: `
    DROP INDEX IF EXISTS idx_ext_bindings_scope;
    DROP INDEX IF EXISTS idx_ext_bindings_plugin_updated;
    DROP INDEX IF EXISTS idx_ext_dispatch_idem;
    DROP INDEX IF EXISTS idx_ext_dispatch_session_turn;
    ALTER TABLE local_runtime_external_harness_bindings DROP COLUMN instance_id;
    ALTER TABLE local_runtime_external_harness_bindings DROP COLUMN binding_state;
    ALTER TABLE local_runtime_external_dispatch_ledger DROP COLUMN idempotency_key;
    CREATE INDEX idx_ext_dispatch_session_updated
      ON local_runtime_external_dispatch_ledger(session_id, updated_at_ms);
  `,
};
