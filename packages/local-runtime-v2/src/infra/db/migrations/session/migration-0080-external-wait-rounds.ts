import type { MigrationEntry } from '../../migrate.js';

export const migration: MigrationEntry = {
  version: 80,
  name: 'external_wait_rounds',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_external_wait_rounds (
      turn_id TEXT PRIMARY KEY NOT NULL,
      dispatch_id TEXT NOT NULL REFERENCES local_runtime_external_dispatch_ledger(dispatch_id) ON DELETE CASCADE,
      result_length INTEGER NOT NULL CHECK (result_length >= 0),
      dispatch_phase TEXT NOT NULL,
      error_code TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ext_wait_dispatch
      ON local_runtime_external_wait_rounds(dispatch_id);
  `,
};
