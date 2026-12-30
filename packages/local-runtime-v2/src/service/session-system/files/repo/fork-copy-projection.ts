import {
  collectMessageAssetItems,
  MarkdownProtectedText,
  normalizeNestedFilePathMediaSources,
} from '@mavis/shared/asset-markup';
import { and, desc, eq } from 'drizzle-orm';

import type { AppDb } from '../../../../infra/db/client.js';
import { SESSION_ASSET_INDEX_VERSION } from '../index-policy.js';
import { messageRows, sessionAssetIndexState } from '../../../../infra/db/schema/messages.js';

export interface ForkMergedAssetMeta {
  readonly name?: string;
  readonly type?: string;
  readonly role?: 'deliverable' | 'evidence';
  readonly nodeId?: string;
  readonly coverPath?: string;
}

interface ForkAssetReplacement {
  readonly targetPath?: string;
  readonly targetAssetKey?: string;
  readonly mergedMeta?: ForkMergedAssetMeta;
}

export interface ForkAssetProjection extends ForkAssetReplacement {
  readonly messageId: string;
  readonly assetKey: string;
}

type ReplacementValue = string | ForkAssetReplacement | undefined;

export function reconcileForkDisplayAssets(
  db: AppDb,
  targetSessionId: string,
  outcomes: readonly ForkAssetProjection[],
): void {
  const byMessage = new Map<string, Map<string, ForkAssetReplacement>>();
  for (const outcome of outcomes) {
    const replacements = byMessage.get(outcome.messageId) ?? new Map();
    replacements.set(outcome.assetKey, {
      targetPath: outcome.targetPath,
      targetAssetKey: outcome.targetAssetKey,
      mergedMeta: outcome.mergedMeta,
    });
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
    .select({
      messageId: messageRows.messageId,
      role: messageRows.role,
      dataJson: messageRows.dataJson,
    })
    .from(messageRows)
    .where(eq(messageRows.sessionId, targetSessionId))
    .all();
  for (const row of rows) {
    if ((row.role || jsonMessageRole(row.dataJson)) !== 'assistant') continue;
    const replacements = forkAssetRemovalMap(row.dataJson);
    if (replacements.size === 0) continue;
    const nextDataJson = rewriteForkDisplayAssetData(row.dataJson, replacements);
    if (nextDataJson === row.dataJson) continue;
    db.update(messageRows)
      .set({ dataJson: nextDataJson })
      .where(
        and(eq(messageRows.sessionId, targetSessionId), eq(messageRows.messageId, row.messageId)),
      )
      .run();
  }
}

export function markAssetIndexCurrent(db: AppDb, sessionId: string, indexedAtMs: number): number {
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
  return latestRowId;
}

function rewriteStringProperty(
  copy: Record<string, unknown>,
  key: 'msg_content' | 'msgContent',
  replacements: ReadonlyMap<string, ReplacementValue>,
): boolean {
  const current = copy[key];
  if (typeof current !== 'string') return false;
  const next = rewriteForkAssetMarkup(current, replacements);
  if (next === current) return false;
  copy[key] = next;
  return true;
}

function rewriteForkDisplayAssetData(
  dataJson: string,
  replacements: ReadonlyMap<string, ReplacementValue>,
): string {
  try {
    const data: unknown = JSON.parse(dataJson);
    if (!isRecord(data)) return dataJson;
    const copy: Record<string, unknown> = { ...data };
    const changedSnake = rewriteStringProperty(copy, 'msg_content', replacements);
    const changedCamel = rewriteStringProperty(copy, 'msgContent', replacements);
    return changedSnake || changedCamel ? JSON.stringify(copy) : dataJson;
  } catch {
    return dataJson;
  }
}

function unpackReplacement(entry: ReplacementValue): ForkAssetReplacement {
  if (typeof entry === 'string' || entry === undefined) return { targetPath: entry };
  return entry;
}

export function rewriteForkAssetMarkup(
  content: string,
  replacements: ReadonlyMap<string, ReplacementValue>,
): string {
  const normalized = content.includes('<filepath')
    ? normalizeNestedFilePathMediaSources(content)
    : content;
  const emittedCollidedKeys = new Set<string>();
  let touchedReplacement = false;

  const rewriteToken = (token: string, wrapItem = false): string => {
    const parsed = collectMessageAssetItems(
      wrapItem ? `<deliver-assets>${token}</deliver-assets>` : token,
      { includeDeclaredLinks: true },
    )[0];
    if (!parsed) return token;
    const key = forkAssetKey(parsed);
    if (!replacements.has(key)) return token;
    touchedReplacement = true;
    const { targetPath, targetAssetKey, mergedMeta } = unpackReplacement(replacements.get(key));
    if (!targetPath) return '';
    if (targetAssetKey && mergedMeta) {
      if (emittedCollidedKeys.has(targetAssetKey)) return '';
      emittedCollidedKeys.add(targetAssetKey);
      const pathUpdated = rewriteAssetTokenPath(token, parsed.path, targetPath);
      return applyMergedAssetMeta(pathUpdated, mergedMeta);
    }
    return rewriteAssetTokenPath(token, parsed.path, targetPath);
  };

  const rewritten = new MarkdownProtectedText(normalized)
    .map((segment) => mapTagBlocksCaseInsensitive(segment, 'preview_card', false, (token) => rewriteToken(token)))
    .map((segment) => mapExactDelimitedBlocksCaseInsensitive(segment, '<item>', '</item>', (token) => rewriteToken(token, true)))
    .map((segment) => mapQuotedMediaSelfClosingTags(segment, (token) => rewriteToken(token)))
    .map((segment) => stripEmptyDeliverAssetsBlocks(segment)).value;

  return touchedReplacement ? rewritten : content;
}

function forkAssetRemovalMap(dataJson: string): Map<string, undefined> {
  try {
    const data: unknown = JSON.parse(dataJson);
    if (!isRecord(data)) return new Map();
    const contents = [data.msg_content, data.msgContent].filter(
      (value): value is string => typeof value === 'string',
    );
    return new Map(
      contents
        .flatMap((content) => collectMessageAssetItems(content, { includeDeclaredLinks: true }))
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

const MEDIA_QUOTED_ATTR_RE = /(\s+\w+\s*=\s*)(?:"([^"]*)"|'([^']*)')/gu;

function mediaAttrName(prefix: string): string {
  return prefix.replace(/=\s*$/u, '').trim().toLowerCase();
}

function upsertMediaAttribute(token: string, attr: string, value: string | undefined): string {
  if (!value) return token;
  let found = false;
  const updated = token.replace(MEDIA_QUOTED_ATTR_RE, (full, prefix: string) => {
    if (found || mediaAttrName(prefix) !== attr) return full;
    found = true;
    const quote = full.endsWith("'") ? "'" : '"';
    return `${prefix}${quote}${escapeAssetMarkupPath(value)}${quote}`;
  });
  if (found) return updated;
  return token.replace(/\s*\/>$/u, ` ${attr}="${escapeAssetMarkupPath(value)}" />`);
}

function upsertItemChildTag(
  token: string,
  tag: 'name' | 'type',
  value: string | undefined,
): string {
  if (!value) return token;
  const escaped = escapeAssetMarkupPath(value);
  const tagRe = new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'iu');
  if (tagRe.test(token)) return token.replace(tagRe, `<${tag}>${escaped}</${tag}>`);
  return token.replace(/<\/item>$/iu, `<${tag}>${escaped}</${tag}></item>`);
}

function applyMergedAssetMeta(token: string, meta: ForkMergedAssetMeta): string {
  if (/<media\s/iu.test(token)) {
    let current = upsertMediaAttribute(token, 'name', meta.name);
    current = upsertMediaAttribute(current, 'type', meta.type);
    current = upsertMediaAttribute(current, 'role', meta.role);
    current = upsertMediaAttribute(current, 'node_id', meta.nodeId);
    return upsertMediaAttribute(current, 'cover', meta.coverPath);
  }
  if (/<item>/iu.test(token)) {
    const withName = upsertItemChildTag(token, 'name', meta.name);
    return upsertItemChildTag(withName, 'type', meta.type);
  }
  return token;
}

function rewriteMediaTagPath(token: string, targetPath: string): string {
  let hasNonEmptySrc = false;
  for (const match of token.matchAll(MEDIA_QUOTED_ATTR_RE)) {
    const name = mediaAttrName(match[1] ?? '');
    const value = (match[2] ?? match[3] ?? '').trim();
    if (name === 'src' && value.length > 0) hasNonEmptySrc = true;
  }
  const targetAttr = hasNonEmptySrc ? 'src' : 'path';
  let replaced = false;
  return token.replace(MEDIA_QUOTED_ATTR_RE, (full, prefix: string) => {
    if (replaced || mediaAttrName(prefix) !== targetAttr) return full;
    replaced = true;
    const quote = full.endsWith("'") ? "'" : '"';
    return `${prefix}${quote}${escapeAssetMarkupPath(targetPath, quote)}${quote}`;
  });
}

function rewriteAssetTokenPath(token: string, sourcePath: string, targetPath: string): string {
  if (sourcePath === targetPath) return token;
  if (/<media\s/iu.test(token)) {
    return rewriteMediaTagPath(token, targetPath);
  }
  const escaped = escapeAssetMarkupPath(targetPath);
  if (/<item>/iu.test(token)) {
    return token.replace(
      /(<path>)[\s\S]*?(?=<\/(?:path|name|type)>|<name>|<type>|<\/item>)/iu,
      `$1${escaped}`,
    );
  }
  return token.replace(/^(\s*path\s*:\s*).+$/imu, `$1${targetPath}`);
}

function escapeAssetMarkupPath(path: string, _quote = '"'): string {
  return path
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function jsonMessageRole(dataJson: string): string {
  try {
    const parsed: unknown = JSON.parse(dataJson);
    return isRecord(parsed) && typeof parsed.role === 'string' ? parsed.role : '';
  } catch {
    return '';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isXmlTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || /\s/u.test(ch);
}

function mapTagBlocksCaseInsensitive(
  source: string,
  tagName: string,
  allowSelfClose: boolean,
  transform: (token: string) => string,
): string {
  const lower = source.toLowerCase();
  const openPrefix = `<${tagName}`;
  const closeNeedle = `</${tagName}>`;
  let out = '';
  let pos = 0;
  while (pos < source.length) {
    const openIdx = lower.indexOf(openPrefix, pos);
    if (openIdx === -1) break;
    if (!isXmlTagBoundary(lower[openIdx + openPrefix.length])) {
      out += source.slice(pos, openIdx + openPrefix.length);
      pos = openIdx + openPrefix.length;
      continue;
    }
    const gt = source.indexOf('>', openIdx + openPrefix.length);
    if (gt === -1) break;
    if (!allowSelfClose && source[gt - 1] === '/') {
      out += source.slice(pos, gt + 1);
      pos = gt + 1;
      continue;
    }
    const closeIdx = lower.indexOf(closeNeedle, gt + 1);
    if (closeIdx === -1) break;
    const end = closeIdx + closeNeedle.length;
    out += source.slice(pos, openIdx);
    out += transform(source.slice(openIdx, end));
    pos = end;
  }
  return pos === 0 ? source : out + source.slice(pos);
}

function mapExactDelimitedBlocksCaseInsensitive(
  source: string,
  openTag: string,
  closeTag: string,
  transform: (token: string) => string,
): string {
  const lower = source.toLowerCase();
  let out = '';
  let pos = 0;
  while (pos < source.length) {
    const openIdx = lower.indexOf(openTag, pos);
    if (openIdx === -1) break;
    const closeIdx = lower.indexOf(closeTag, openIdx + openTag.length);
    if (closeIdx === -1) break;
    const end = closeIdx + closeTag.length;
    out += source.slice(pos, openIdx);
    out += transform(source.slice(openIdx, end));
    pos = end;
  }
  return pos === 0 ? source : out + source.slice(pos);
}

function mapQuotedMediaSelfClosingTags(source: string, transform: (token: string) => string): string {
  const lower = source.toLowerCase();
  let out = '';
  let pos = 0;
  while (pos < source.length) {
    const openIdx = lower.indexOf('<media', pos);
    if (openIdx === -1) break;
    const after = source[openIdx + 6];
    if (after === undefined || !/\s/u.test(after)) {
      out += source.slice(pos, openIdx + 6);
      pos = openIdx + 6;
      continue;
    }
    let i = openIdx + 7;
    let quote = '';
    let closeEnd = -1;
    while (i < source.length) {
      const ch = source[i]!;
      if (quote) {
        if (ch === quote) quote = '';
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '/' && source[i + 1] === '>') {
        closeEnd = i + 2;
        break;
      }
      if (ch === '>') break;
      i += 1;
    }
    if (closeEnd === -1) {
      const nextPos = Math.min(source.length, i + 1);
      out += source.slice(pos, nextPos);
      pos = nextPos;
      continue;
    }
    out += source.slice(pos, openIdx);
    out += transform(source.slice(openIdx, closeEnd));
    pos = closeEnd;
  }
  return pos === 0 ? source : out + source.slice(pos);
}

function stripEmptyDeliverAssetsBlocks(source: string): string {
  let result = source;
  for (const tagName of ['deliver-assets', 'deliver_assets']) {
    result = mapTagBlocksCaseInsensitive(result, tagName, false, (token) => {
      const gt = token.indexOf('>');
      const close = token.lastIndexOf('<');
      if (gt !== -1 && close > gt && token.slice(gt + 1, close).trim() === '') return '';
      return token;
    });
  }
  return result;
}
