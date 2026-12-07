import { collectMessageAssetItems } from '@mavis/shared/asset-markup';
import { and, desc, eq } from 'drizzle-orm';

import type { AppDb } from '../../../../infra/db/client.js';
import { SESSION_ASSET_INDEX_VERSION } from '../index-policy.js';
import { messageRows, sessionAssetIndexState } from '../../../../infra/db/schema/messages.js';

export interface ForkAssetProjection {
  readonly messageId: string;
  readonly assetKey: string;
  readonly targetPath?: string;
}

export function reconcileForkDisplayAssets(
  db: AppDb,
  targetSessionId: string,
  outcomes: readonly ForkAssetProjection[],
): void {
  const byMessage = new Map<string, Map<string, string | undefined>>();
  for (const outcome of outcomes) {
    const replacements = byMessage.get(outcome.messageId) ?? new Map();
    replacements.set(outcome.assetKey, outcome.targetPath);
    byMessage.set(outcome.messageId, replacements);
  }
  for (const [messageId, replacements] of byMessage) {
    const row = db
      .select({ dataJson: messageRows.dataJson })
      .from(messageRows)
      .where(and(eq(messageRows.sessionId, targetSessionId), eq(messageRows.messageId, messageId)))
      .get();
    if (!row) continue;
    const nextDataJson = rewriteForkDisplayAssetData(row.dataJson, replacements);
    if (nextDataJson === row.dataJson) continue;
    db.update(messageRows)
      .set({ dataJson: nextDataJson })
      .where(and(eq(messageRows.sessionId, targetSessionId), eq(messageRows.messageId, messageId)))
      .run();
  }
}

export function removeForkDisplayAssets(db: AppDb, targetSessionId: string): void {
  const rows = db
    .select({ messageId: messageRows.messageId, dataJson: messageRows.dataJson })
    .from(messageRows)
    .where(eq(messageRows.sessionId, targetSessionId))
    .all();
  for (const row of rows) {
    const replacements = forkAssetRemovalMap(row.dataJson);
    if (replacements.size === 0) continue;
    const nextDataJson = rewriteForkDisplayAssetData(row.dataJson, replacements);
    db.update(messageRows)
      .set({ dataJson: nextDataJson })
      .where(
        and(eq(messageRows.sessionId, targetSessionId), eq(messageRows.messageId, row.messageId)),
      )
      .run();
  }
}

export function markAssetIndexCurrent(db: AppDb, sessionId: string, indexedAtMs: number): void {
  const latestRowId =
    db
      .select({ id: messageRows.id })
      .from(messageRows)
      .where(eq(messageRows.sessionId, sessionId))
      .orderBy(desc(messageRows.id))
      .limit(1)
      .get()?.id ?? 0;
  const state = {
    sessionId,
    indexVersion: SESSION_ASSET_INDEX_VERSION,
    indexedThroughMessageRowId: latestRowId,
    indexedAtMs,
    status: 'ready',
    errorJson: null,
  };
  db.insert(sessionAssetIndexState)
    .values(state)
    .onConflictDoUpdate({ target: sessionAssetIndexState.sessionId, set: state })
    .run();
}

function rewriteForkDisplayAssetData(
  dataJson: string,
  replacements: ReadonlyMap<string, string | undefined>,
): string {
  try {
    const data: unknown = JSON.parse(dataJson);
    if (!isRecord(data) || typeof data.msg_content !== 'string') return dataJson;
    const msgContent = rewriteForkAssetMarkup(data.msg_content, replacements);
    return msgContent === data.msg_content
      ? dataJson
      : JSON.stringify({ ...data, msg_content: msgContent });
  } catch {
    return dataJson;
  }
}

export function rewriteForkAssetMarkup(
  content: string,
  replacements: ReadonlyMap<string, string | undefined>,
): string {
  const rewriteToken = (token: string, wrapItem = false): string => {
    const parsed = collectMessageAssetItems(
      wrapItem ? `<deliver-assets>${token}</deliver-assets>` : token,
    )[0];
    if (!parsed) return token;
    const key = forkAssetKey(parsed);
    if (!replacements.has(key)) return token;
    const targetPath = replacements.get(key);
    return targetPath ? rewriteAssetTokenPath(token, parsed.path, targetPath) : '';
  };
  return content
    .replace(/<preview_card\b[^>]*>[\s\S]*?<\/preview_card>/giu, (token) => rewriteToken(token))
    .replace(/<item>[\s\S]*?<\/item>/giu, (token) => rewriteToken(token, true))
    .replace(/<media\s+[^>]*?\/>/giu, (token) => rewriteToken(token))
    .replace(/<(deliver-assets|deliver_assets)\b[^>]*>\s*<\/\1>/giu, '');
}

function forkAssetRemovalMap(dataJson: string): Map<string, undefined> {
  try {
    const data: unknown = JSON.parse(dataJson);
    if (!isRecord(data) || typeof data.msg_content !== 'string') return new Map();
    return new Map(
      collectMessageAssetItems(data.msg_content)
        .map(forkAssetKey)
        .filter((key) => key.length > 0)
        .map((key) => [key, undefined] as const),
    );
  } catch {
    return new Map();
  }
}

function forkAssetKey(asset: {
  readonly path: string;
  readonly driveNodeId?: string;
  readonly artifactId?: string;
}): string {
  return asset.path.trim() || asset.driveNodeId?.trim() || asset.artifactId?.trim() || '';
}

const ITEM_PATH_OPEN = '<path>';
const ITEM_PATH_STOP_MARKERS = ['</path>', '</name>', '</type>', '<name>', '<type>', '</item>'];

function rewriteItemTokenPath(token: string, escapedTargetPath: string): string {
  const lower = token.toLowerCase();
  const openIndex = lower.indexOf(ITEM_PATH_OPEN);
  if (openIndex === -1) return token;
  const valueStart = openIndex + ITEM_PATH_OPEN.length;
  let stopIndex = -1;
  for (const marker of ITEM_PATH_STOP_MARKERS) {
    const index = lower.indexOf(marker, valueStart);
    if (index !== -1 && (stopIndex === -1 || index < stopIndex)) stopIndex = index;
  }
  if (stopIndex === -1) return token;
  return `${token.slice(0, valueStart)}${escapedTargetPath}${token.slice(stopIndex)}`;
}

function rewriteYamlPathLine(token: string, targetPath: string): string {
  const lines = token.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index]!;
    const hasCr = rawLine.endsWith('\r');
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;
    let cursor = 0;
    while (cursor < line.length && (line[cursor] === ' ' || line[cursor] === '\t')) cursor += 1;
    if (line.slice(cursor, cursor + 4).toLowerCase() !== 'path') continue;
    cursor += 4;
    while (cursor < line.length && (line[cursor] === ' ' || line[cursor] === '\t')) cursor += 1;
    if (line[cursor] !== ':') continue;
    cursor += 1;
    while (cursor < line.length && (line[cursor] === ' ' || line[cursor] === '\t')) cursor += 1;
    if (cursor >= line.length) continue;
    lines[index] = `${line.slice(0, cursor)}${targetPath}${hasCr ? '\r' : ''}`;
    return lines.join('\n');
  }
  return token;
}

function rewriteAssetTokenPath(token: string, sourcePath: string, targetPath: string): string {
  if (sourcePath === targetPath) return token;
  const escaped = escapeAssetMarkupPath(targetPath);
  if (/<media\s/iu.test(token)) {
    return token.replace(/(\bsrc=")[^"]*(")/iu, `$1${escaped}$2`);
  }
  if (/<item>/iu.test(token)) {
    return rewriteItemTokenPath(token, escaped);
  }
  return rewriteYamlPathLine(token, targetPath);
}

function escapeAssetMarkupPath(path: string): string {
  return path.replace(/&/gu, '&amp;').replace(/"/gu, '&quot;').replace(/</gu, '&lt;');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
