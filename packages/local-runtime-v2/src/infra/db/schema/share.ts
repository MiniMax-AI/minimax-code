import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Provenance of works installed from a Work Share link. */
export const shareInstallations = sqliteTable(
  'local_runtime_share_installation',
  {
    kind: text('kind', { enum: ['plugin', 'skill'] }).notNull(),
    /** Plugin name, or the Skill's `SKILL.md` location URI. */
    localKey: text('local_key').notNull(),
    shareCode: text('share_code').notNull(),
    versionId: text('version_id').notNull(),
    contentDigest: text('content_digest').notNull(),
    sharerProfileId: text('sharer_profile_id').notNull(),
    installedAtMs: integer('installed_at_ms').notNull(),
  },
  (table) => [primaryKey({ columns: [table.kind, table.localKey] })],
);
