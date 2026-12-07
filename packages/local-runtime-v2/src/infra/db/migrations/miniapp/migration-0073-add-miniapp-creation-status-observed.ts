import type { MigrationDatabase, MigrationEntry } from '../../migrate.js';

/**
 * Whether a creation's status was observed or inferred. Some end statuses are repairs (a session
 * that vanished, a stream that ended without a terminal frame, bookkeeping that failed after the
 * turn); they are persisted but not reported. Without this column an inferred status masked the
 * observed one with the same name that followed it, so a real failure went unreported. Rows from
 * before the column are treated as observed, so the upgrade reports nothing retroactively.
 *
 * Version 73 follows 72 (`drop_turn_end_merge_request_links`), which `preview_train` already
 * publishes.
 */
export const migration: MigrationEntry = {
  version: 73,
  name: 'add_miniapp_creation_status_observed',
  up: addMiniAppCreationStatusObserved,
};

function addMiniAppCreationStatusObserved(database: MigrationDatabase): void {
  const columns = new Set(
    database
      .prepare('PRAGMA table_info(local_runtime_miniapp_creations)')
      .all()
      .map((row) => (row as { readonly name?: unknown }).name),
  );
  // A missing creation table belongs to whichever repair later creates it.
  if (columns.size === 0 || columns.has('status_observed')) return;
  database.exec(
    'ALTER TABLE local_runtime_miniapp_creations ADD COLUMN status_observed INTEGER NOT NULL DEFAULT 1',
  );
}
