import type { MigrationEntry } from '../../migrate.js';

/**
 * Records where a locally installed Work Share copy came from. One row per installed
 * Plugin name or Skill `SKILL.md` location; a missing row means the work was not
 * installed from a share link.
 *
 * Work Share development builds recorded this as version 66, which PreviewTrain also uses. Such a
 * profile skips the train's 66, but the train's 67 replays it, and the table here is idempotent.
 */
export const migration: MigrationEntry = {
  version: 75,
  name: 'create_share_installation',
  up: `
    CREATE TABLE IF NOT EXISTS local_runtime_share_installation (
      kind TEXT NOT NULL CHECK (kind IN ('plugin','skill')),
      local_key TEXT NOT NULL,
      share_code TEXT NOT NULL,
      version_id TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      sharer_profile_id TEXT NOT NULL,
      installed_at_ms INTEGER NOT NULL,
      PRIMARY KEY (kind, local_key)
    );
  `,
};
