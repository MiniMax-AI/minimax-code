import { declaredArtifactRole, isHttpUrl, type DeliverAssetRole } from '@mavis/shared/asset-markup';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { AppDb } from '../../../infra/db/client.js';
import { messageRows, sessionAssets } from '../../../infra/db/schema/messages.js';
import { sessions } from '../../../infra/db/schema/sessions.js';
import {
  taskArtifactsByKey,
  type AssignmentAsset,
  type AssignmentOptions,
  type AssignmentSummaryItem,
} from '../contracts.js';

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
  const workspace = db
    .select({ workspaceDir: sessions.workspaceDir })
    .from(sessions)
    .where(eq(sessions.sessionId, sessionId))
    .get();
  const delivered: AssignmentAsset[] = [];
  for (const row of rows) {
    const role = declaredArtifactRole(row.dataJson);
    if (row.sourceTag !== 'deliver-assets' && !isHttpUrl(row.path) && role === undefined) {
      continue;
    }
    delivered.push(role ? { path: row.path, role } : { path: row.path });
  }
  return [
    ...taskArtifactsByKey(delivered, {
      workspaceDir: workspace?.workspaceDir ?? undefined,
    }).values(),
  ];
}

export async function enrichSummaryItem(
  options: Pick<AssignmentOptions, 'tasks' | 'assets'>,
  entry: {
    result: { sessionId: string; reportKey: string; deliverables?: readonly string[] };
    summaryItem: AssignmentSummaryItem;
  },
): Promise<AssignmentSummaryItem> {
  const { sessionId, reportKey, deliverables: namedDeliverables } = entry.result;
  const latest = await options.tasks.get(sessionId);
  const deliverables = latest?.completion?.deliverables
    ? [...latest.completion.deliverables]
    : undefined;
  let unlabeledWarning: string | undefined;
  if (namedDeliverables === undefined) {
    const parts = reportKey.split(':');
    const turnId = parts.length >= 3 ? parts.slice(1, -1).join(':') : undefined;
    const roundAssets = turnId ? await options.assets(sessionId, turnId) : [];
    if (roundAssets.length > 0 && roundAssets.every((asset) => asset.role === undefined)) {
      const paths = [...new Set(roundAssets.map((asset) => asset.path))];
      unlabeledWarning =
        `本轮新增文件均未标 role（${paths.join('、')}），默认不会自动作为交付物卡片展示给用户；` +
        '如需展示给用户，请在接下来的 send_to_user 中直接附带 <deliver-assets> 卡片。';
    }
  }
  return {
    ...entry.summaryItem,
    ...(deliverables !== undefined ? { deliverables } : {}),
    ...(unlabeledWarning !== undefined ? { unlabeledWarning } : {}),
  };
}
