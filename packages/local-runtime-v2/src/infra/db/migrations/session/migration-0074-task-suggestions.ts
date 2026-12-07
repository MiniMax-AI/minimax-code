import type { MigrationDatabase, MigrationEntry } from '../../migrate.js';
import { migration as pptPreview } from '../runtime/migration-0054-create-ppt-preview.js';

// Word for word as in migration 66 rather than shared: a merged migration is frozen, and a helper
// shared from outside it could later change it without touching its file.
function hasTable(database: MigrationDatabase, table: string): boolean {
  return (
    database
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .all(table).length === 1
  );
}

/** The table exists without a column that a migration this profile skipped would have added. */
function lacksColumn(database: MigrationDatabase, table: string, column: string) {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all();
  return columns.length > 0 && !columns.some((row) => (row as { name?: string }).name === column);
}

function applyFrozen(database: MigrationDatabase, entry: MigrationEntry): void {
  if (typeof entry.up === 'string') database.exec(entry.up);
  else entry.up(database);
}

export const migration: MigrationEntry = {
  version: 74,
  name: 'task_suggestions',
  up(database) {
    // Unpublished suggestion builds recorded this migration as 53, 54, 65, 66 and 71. The ledger is
    // version-only, so those profiles skipped the train's migration of that number. Repair the
    // project display name (53) and PPT preview (54) here; the train's 66 convergence, replayed
    // by 67, already restores what its 65 and 66 add. A profile that recorded 71 lacks the merge
    // request table, so the train's 72 fails there and is quarantined, and the safe-mode schema
    // snapshot creates the table: the residual the migration fault tolerance ADR accepts for
    // draft builds. Only such a profile has the suggestion table before this migration creates
    // it; train profiles skip every repair.
    const previewProfile = hasTable(database, 'local_runtime_task_suggestions');
    if (previewProfile && lacksColumn(database, 'local_runtime_projects', 'display_name')) {
      database.exec('ALTER TABLE local_runtime_projects ADD COLUMN display_name TEXT');
    }
    if (previewProfile && !hasTable(database, 'local_runtime_ppt_preview_artifacts')) {
      applyFrozen(database, pptPreview);
    }
    database.exec(`
      CREATE TABLE IF NOT EXISTS local_runtime_task_suggestions (
        id TEXT PRIMARY KEY NOT NULL,
        scope_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        source_turn_id TEXT NOT NULL,
        source_call_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        revision INTEGER NOT NULL,
        status TEXT NOT NULL,
        record_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_suggestions_call ON local_runtime_task_suggestions
        (scope_id, source_session_id, source_turn_id, source_call_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_suggestions_fingerprint ON local_runtime_task_suggestions
        (scope_id, fingerprint);
      CREATE INDEX IF NOT EXISTS idx_task_suggestions_pending ON local_runtime_task_suggestions
        (scope_id, status, updated_at_ms);
      CREATE INDEX IF NOT EXISTS idx_task_suggestions_source ON local_runtime_task_suggestions
        (scope_id, source_session_id, source_turn_id);
    `);
    // The withdraw tool of preview builds is gone: a withdrawn card is declined work like a dismissed one.
    // Every rewrite below advances the revision like any change, so the next turn tells the model once.
    database.exec(`
      UPDATE local_runtime_task_suggestions
      SET status = 'dismissed',
          revision = revision + 1,
          record_json = json_remove(
            json_set(record_json, '$.status', 'dismissed', '$.revision', revision + 1),
            '$.reason'
          )
      WHERE status = 'withdrawn';
    `);
    // Preview builds kept launch receipts in their own table. A submitted card now carries its
    // target itself. An interrupted launch goes back to pending: it used the same session purpose
    // and message request id, so starting it again finds whatever it already created or sent.
    if (hasTable(database, 'local_runtime_task_suggestion_launches')) {
      database.exec(`
        UPDATE local_runtime_task_suggestions
        SET status = 'started',
            revision = revision + 1,
            record_json = json_set(
              record_json,
              '$.status', 'started',
              '$.revision', revision + 1,
              '$.targetSessionId', (
                SELECT NULLIF(json_extract(launch.record_json, '$.targetSessionId'), '')
                FROM local_runtime_task_suggestion_launches AS launch
                WHERE launch.suggestion_id = local_runtime_task_suggestions.id
              )
            )
        WHERE status = 'submitted'
          AND (
            SELECT NULLIF(json_extract(launch.record_json, '$.targetSessionId'), '')
            FROM local_runtime_task_suggestion_launches AS launch
            WHERE launch.suggestion_id = local_runtime_task_suggestions.id
          ) IS NOT NULL;
        UPDATE local_runtime_task_suggestions
        SET status = 'pending',
            revision = revision + 1,
            record_json = json_set(record_json, '$.status', 'pending', '$.revision', revision + 1)
        WHERE status IN ('starting', 'submitted');
        DROP TABLE local_runtime_task_suggestion_launches;
      `);
    }
  },
};
