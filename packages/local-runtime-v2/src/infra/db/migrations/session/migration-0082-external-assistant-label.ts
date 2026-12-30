import type { MigrationEntry } from '../../migrate.js';

// 初始化 Bunny 会清空任务库，主库保留的外部会话仍需显示派发时的助手和目标名称。
export const migration: MigrationEntry = {
  version: 82,
  name: 'external_assistant_label',
  up: `ALTER TABLE local_runtime_external_harness_bindings ADD COLUMN assistant_label TEXT;`,
};
