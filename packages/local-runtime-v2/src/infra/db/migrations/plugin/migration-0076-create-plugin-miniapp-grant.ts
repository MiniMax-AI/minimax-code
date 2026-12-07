import type { MigrationEntry } from '../../migrate.js';

/**
 * Adds the per-account Mini App grant table. Additive only: the switches in
 * `local_runtime_plugin_miniapp_permission` stay where they are and the Plugin repository reads
 * their `enabled = 0` rows as a deny for every account, so a failed or quarantined run of this
 * migration cannot reopen a permission the user turned off.
 */
export const migration: MigrationEntry = {
  version: 76,
  name: 'create_plugin_miniapp_grant',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_plugin_miniapp_grant (
      account_id TEXT NOT NULL,
      plugin_id TEXT NOT NULL,
      plugin_source TEXT NOT NULL,
      permission TEXT NOT NULL,
      resource TEXT NOT NULL DEFAULT '',
      decision TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (account_id, plugin_id, plugin_source, permission, resource),
      CONSTRAINT local_runtime_plugin_miniapp_grant_source
        CHECK (plugin_source IN ('local', 'official')),
      CONSTRAINT local_runtime_plugin_miniapp_grant_decision CHECK (decision IN ('allow', 'deny'))
    );
  `,
};
