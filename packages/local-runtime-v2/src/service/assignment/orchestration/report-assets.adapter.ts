import { declaredArtifactRole, isHttpUrl, type DeliverAssetRole } from '@mavis/shared/asset-markup';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { AppDb } from '../../../infra/db/client.js';
import { messageRows, sessionAssets } from '../../../infra/db/schema/messages.js';

/**
 * Read deliveries from the same session asset index used by the catalog: each path once, in
 * the order it was first delivered, with the role its latest declaring delivery gave it.
 * Standalone `<media />` tags enter the report only when they declare an artifact role or are
 * already-admitted `http(s)://` link artifacts, keeping plain inline local media out.
 */
export function readAssignmentAssets(
  db: AppDb,
  sessionId: string,
  turnId?: string,
): { path: string; role?: DeliverAssetRole }[] {
  const ids = turnId
    ? db
        .select({ id: messageRows.messageId })
        .from(messageRows)
        .where(and(eq(messageRows.sessionId, sessionId), eq(messageRows.turnId, turnId)))
        .all()
        .map((row) => row.id)
    : undefined;
  const rows = db
    .select({
      path: sessionAssets.path,
      sourceTag: sessionAssets.sourceTag,
      dataJson: sessionAssets.dataJson,
    })
    .from(sessionAssets)
    .where(
      and(
        eq(sessionAssets.sessionId, sessionId),
        inArray(sessionAssets.sourceTag, ['deliver-assets', 'media']),
        ids ? inArray(sessionAssets.messageId, ids) : undefined,
      ),
    )
    .orderBy(asc(sessionAssets.messageCreatedAtMs), asc(sessionAssets.id))
    .all();
  const roles = new Map<string, DeliverAssetRole | undefined>();
  for (const row of rows) {
    const role = declaredArtifactRole(row.dataJson);
    if (row.sourceTag !== 'deliver-assets' && !isHttpUrl(row.path) && role === undefined) {
      continue;
    }
    if (!roles.has(row.path) || role) roles.set(row.path, role ?? roles.get(row.path));
  }
  return [...roles].map(([path, role]) => (role ? { path, role } : { path }));
}
