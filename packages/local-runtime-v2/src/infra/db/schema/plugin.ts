import { sql } from 'drizzle-orm';
import { check, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const pluginOfficialStates = sqliteTable(
  'local_runtime_plugin_official_state',
  {
    principalId: text('principal_id').notNull(),
    deployment: text('deployment').notNull(),
    stateJson: text('state_json').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [primaryKey({ columns: [table.principalId, table.deployment] })],
);

export const pluginDisabledLocalRoots = sqliteTable('local_runtime_plugin_local_disabled', {
  canonicalRoot: text('canonical_root').primaryKey(),
  updatedAtMs: integer('updated_at_ms').notNull(),
});

/**
 * The session preview record: the candidate a session's preview of a plugin last bound, per
 * `(session, plugin)`. Whether the Agent may preview is an `extension` / `preview` permission rule.
 * Migration 0068 creates the table; a record is consumed when its `boundDigest` is the installed
 * version.
 */
export const extensionPreviewBindings = sqliteTable(
  'extension_preview_consents',
  {
    sessionId: text('session_id').notNull(),
    pluginId: text('plugin_id').notNull(),
    boundDigest: text('bound_digest').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.pluginId] })],
);

/**
 * The Mini App permission switches before grants: a row with `enabled = 0` is a switch the user
 * turned off, read as a deny for every account. `agent:run` / `session:read` may be stored under
 * their old keys `agent:session.run` / `agent:session.read`. Writing a grant for the permission
 * deletes its rows here.
 *
 * @deprecated Remove once a later migration moves any remaining rows into the grant table and
 * drops it.
 */
export const pluginMiniAppPermissions = sqliteTable(
  'local_runtime_plugin_miniapp_permission',
  {
    pluginId: text('plugin_id').notNull(),
    pluginSource: text('plugin_source', { enum: ['local', 'official'] }).notNull(),
    permission: text('permission').notNull(),
    enabled: integer('enabled').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.pluginId, table.pluginSource, table.permission] }),
    check(
      'local_runtime_plugin_miniapp_permission_source',
      sql`${table.pluginSource} IN ('local', 'official')`,
    ),
    check('local_runtime_plugin_miniapp_permission_enabled', sql`${table.enabled} IN (0, 1)`),
  ],
);

/**
 * Stored Mini App grants: an "always allow" or a remembered deny per account, Mini App, package
 * source, permission and resource (`''` when the permission has none). An absent row means the
 * legacy switch above, then the permission's default.
 */
export const pluginMiniAppGrants = sqliteTable(
  'local_runtime_plugin_miniapp_grant',
  {
    accountId: text('account_id').notNull(),
    pluginId: text('plugin_id').notNull(),
    pluginSource: text('plugin_source', { enum: ['local', 'official'] }).notNull(),
    permission: text('permission').notNull(),
    resource: text('resource').notNull().default(''),
    decision: text('decision', { enum: ['allow', 'deny'] }).notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.accountId,
        table.pluginId,
        table.pluginSource,
        table.permission,
        table.resource,
      ],
    }),
    check(
      'local_runtime_plugin_miniapp_grant_source',
      sql`${table.pluginSource} IN ('local', 'official')`,
    ),
    check(
      'local_runtime_plugin_miniapp_grant_decision',
      sql`${table.decision} IN ('allow', 'deny')`,
    ),
  ],
);
