import {
  collectMessageAssetItems,
  COMMIT_ID_PREFIX,
  getCloudDriveNodeId,
  hasRicherAssetMetadata,
  isCloudDriveMediaSource,
  normalizeAssetPathKey,
  type DeliverAssetItem,
} from '@mavis/shared/asset-markup';
import { mkdir, copyFile, lstat, rm, rmdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { and, asc, desc, eq, gt, inArray, lt, min, notExists, or, sql } from 'drizzle-orm';

import type { AppDb } from '../../../../infra/db/client.js';
import {
  messageRows,
  newerSessionAssets,
  sessionAssetIndexState,
  sessionAssets,
} from '../../../../infra/db/schema/messages.js';
import {
  MessageDataCorruptionError,
  type NormalizedDisplayMessage,
} from '../../messages/repo/contract.js';
import {
  displayContentTextSql,
  validDisplayRowSql,
} from '../../messages/repo/boundary-queries/shared-row-fields.js';
import type {
  SessionAssetPage,
  SessionAssetCopyInput,
  SessionAssetPageOptions,
  SessionAssetRepository,
  SessionAssetRepositoryOptions,
  SessionAssetIndexState,
  SessionAssetRecord,
} from './contract.js';
import { isSessionAssetIndexCurrent, SESSION_ASSET_INDEX_VERSION } from '../index-policy.js';
import { decodeAssetCursor, encodeAssetCursor } from './cursor.js';
import {
  markAssetIndexCurrent,
  reconcileForkDisplayAssets,
  removeForkDisplayAssets,
  type ForkAssetProjection,
  type ForkMergedAssetMeta,
} from './fork-copy-projection.js';

export function replaceMessageAssets(
  db: AppDb,
  sessionId: string,
  message: NormalizedDisplayMessage,
  nowMs: number,
): void {
  db.delete(sessionAssets)
    .where(and(eq(sessionAssets.sessionId, sessionId), eq(sessionAssets.messageId, message.msgId)))
    .run();
  if ((message.role || messageRole(message.dataJson)) !== 'assistant') return;
  insertAssistantMessageAssets(db, {
    sessionId,
    messageId: message.msgId,
    messageCreatedAtMs: message.createdAtMs,
    content: messageContent(message.dataJson),
    nowMs,
  });
}

interface ProjectedAssistantAsset {
  readonly assetIndex: number;
  readonly assetKey: string;
  readonly sourceTag: 'deliver-assets' | 'media';
  readonly path: string;
  readonly name: string | null;
  readonly assetType: string | null;
  readonly artifactId: string | null;
  readonly driveNodeId: string | null;
  readonly dataJson: string;
}

/**
 * Pure assistant-content asset extraction shared by durable asset indexing (`insertAssistantMessageAssets`)
 * and corrupt-session input-navigation fallback (`SessionInputSummaryService`), ensuring identical
 * deduplication keys and source tags across both paths.
 */
export function projectAssistantMessageAssets(content: string): readonly ProjectedAssistantAsset[] {
  if (!content) return [];
  const wrapperKeys = new Set(
    collectMessageAssetItems(content, {
      includeStandaloneMedia: false,
      includeDeclaredLinks: true,
    }).map(assetKey),
  );
  const projected: ProjectedAssistantAsset[] = [];
  collectMessageAssetItems(content, { includeDeclaredLinks: true }).forEach((asset, assetIndex) => {
    const key = assetKey(asset);
    if (!key) return;
    projected.push({
      assetIndex,
      assetKey: key,
      sourceTag: wrapperKeys.has(key) ? 'deliver-assets' : 'media',
      path: asset.path,
      name: asset.name ?? null,
      assetType: asset.type ?? null,
      artifactId: asset.artifactId ?? null,
      driveNodeId: getCloudDriveNodeId(asset) ?? null,
      dataJson: JSON.stringify(asset),
    });
  });
  return projected;
}

function buildSessionAssetRowValues(
  meta: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly messageCreatedAtMs: number;
    readonly nowMs: number;
  },
  item: ProjectedAssistantAsset,
) {
  return {
    ...item,
    sessionId: meta.sessionId,
    messageId: meta.messageId,
    role: 'assistant' as string | null,
    messageCreatedAtMs: meta.messageCreatedAtMs,
    createdAtMs: meta.nowMs,
    updatedAtMs: meta.nowMs,
  };
}

function assistantAssetRowSelection() {
  return {
    id: messageRows.id,
    messageId: messageRows.messageId,
    createdAtMs: messageRows.createdAtMs,
    validRow: validDisplayRowSql(),
    msgContent: sql<string | null>`CASE
      WHEN coalesce(${messageRows.role}, '') IN ('assistant', '')
        AND json_valid(${messageRows.dataJson})
        AND json_type(${messageRows.dataJson}) = 'object'
        AND coalesce(nullif(${messageRows.role}, ''), json_extract(${messageRows.dataJson}, '$.role')) = 'assistant'
      THEN ${displayContentTextSql()}
    END`,
  };
}

function copiedAssetTargetKey(row: SessionAssetRow, targetPath: string): string {
  if (targetPath === row.path) return row.assetKey;
  const trimmed = targetPath.trim();
  const normalizedTarget = isLocalAssetPath(trimmed) ? normalizeAssetPathKey(trimmed) : trimmed;
  return (
    assetKey({
      path: normalizedTarget,
      ...(row.driveNodeId ? { driveNodeId: row.driveNodeId } : {}),
      ...(row.artifactId ? { artifactId: row.artifactId } : {}),
    }) || row.assetKey
  );
}

function insertAssistantMessageAssets(
  db: AppDb,
  input: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly messageCreatedAtMs: number;
    readonly content: string;
    readonly nowMs: number;
    readonly reusedKeys?: ReadonlySet<string>;
  },
): void {
  for (const item of projectAssistantMessageAssets(input.content)) {
    const isReused = input.reusedKeys?.has(`${input.messageId}\0${item.assetKey}`) === true;
    const rowValues = buildSessionAssetRowValues(input, item);
    db.insert(sessionAssets)
      .values(
        isReused
          ? {
              ...rowValues,
              dataJson: rewriteAssetPath(rowValues.dataJson, item.path, item.path, true),
            }
          : rowValues,
      )
      .run();
  }
}

export function createSessionAssetRepository(
  options: SessionAssetRepositoryOptions,
): SessionAssetRepository {
  return new DrizzleSessionAssetRepository(options);
}

class DrizzleSessionAssetRepository implements SessionAssetRepository {
  constructor(private readonly options: SessionAssetRepositoryOptions) {}

  async getIndexState(sessionId: string): Promise<SessionAssetIndexState | undefined> {
    const row = this.options.db
      .select()
      .from(sessionAssetIndexState)
      .where(eq(sessionAssetIndexState.sessionId, sessionId))
      .get();
    return row ?? undefined;
  }

  async rebuild(sessionId: string, nowMs: number): Promise<SessionAssetIndexState> {
    return this.options.db.transaction((tx) => {
      const reusedKeys = new Set(
        tx
          .select({
            messageId: sessionAssets.messageId,
            assetKey: sessionAssets.assetKey,
            dataJson: sessionAssets.dataJson,
          })
          .from(sessionAssets)
          .where(eq(sessionAssets.sessionId, sessionId))
          .all()
          .filter((r) => isForkReusedAssetData(r.dataJson))
          .map((r) => `${r.messageId}\0${r.assetKey}`),
      );
      tx.delete(sessionAssets).where(eq(sessionAssets.sessionId, sessionId)).run();
      // Validate every row fail-closed in SQLite (matching decodeDisplayMessage across all roles)
      // while projecting only assistant msg_content in keyset batches so multi-MB tool_calls never enter V8.
      const rebuildBatchSize = 200;
      let cursorId = 0;
      let lastRowId = 0;
      for (;;) {
        const rows = tx
          .select(assistantAssetRowSelection())
          .from(messageRows)
          .where(and(eq(messageRows.sessionId, sessionId), gt(messageRows.id, cursorId)))
          .orderBy(asc(messageRows.id))
          .limit(rebuildBatchSize)
          .all();
        if (rows.length === 0) break;
        for (const row of rows) {
          if (!row.validRow) throw new MessageDataCorruptionError(sessionId, row.messageId);
          if (row.msgContent) {
            insertAssistantMessageAssets(tx, {
              sessionId,
              messageId: row.messageId,
              messageCreatedAtMs: row.createdAtMs,
              content: row.msgContent,
              nowMs,
              reusedKeys,
            });
          }
        }
        const lastRow = rows[rows.length - 1];
        if (!lastRow) break;
        lastRowId = lastRow.id;
        cursorId = lastRowId;
        if (rows.length < rebuildBatchSize) break;
      }
      const state = {
        sessionId,
        indexVersion: SESSION_ASSET_INDEX_VERSION,
        indexedThroughMessageRowId: lastRowId,
        indexedAtMs: nowMs,
        status: 'ready',
        errorJson: null,
      };
      tx.insert(sessionAssetIndexState)
        .values(state)
        .onConflictDoUpdate({ target: sessionAssetIndexState.sessionId, set: state })
        .run();
      recordLegacyGapWatermark(tx, sessionId, state.indexedThroughMessageRowId);
      return state;
    });
  }

  async listPage(options: SessionAssetPageOptions): Promise<SessionAssetPage> {
    const limit = normalizeLimit(options.limit);
    const cursor = decodeAssetCursor(options.cursor, options.sessionId);
    const all = this.options.db
      .select()
      .from(sessionAssets)
      .where(
        and(
          eq(sessionAssets.sessionId, options.sessionId),
          notExists(
            this.options.db
              .select({ id: newerSessionAssets.id })
              .from(newerSessionAssets)
              .where(
                and(
                  eq(newerSessionAssets.sessionId, sessionAssets.sessionId),
                  eq(newerSessionAssets.assetKey, sessionAssets.assetKey),
                  or(
                    gt(newerSessionAssets.messageCreatedAtMs, sessionAssets.messageCreatedAtMs),
                    and(
                      eq(newerSessionAssets.messageCreatedAtMs, sessionAssets.messageCreatedAtMs),
                      gt(newerSessionAssets.id, sessionAssets.id),
                    ),
                  ),
                ),
              )
              .limit(1),
          ),
          cursor
            ? or(
                lt(sessionAssets.messageCreatedAtMs, cursor.messageCreatedAtMs),
                and(
                  eq(sessionAssets.messageCreatedAtMs, cursor.messageCreatedAtMs),
                  lt(sessionAssets.id, cursor.id),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(sessionAssets.messageCreatedAtMs), desc(sessionAssets.id))
      .limit(limit + 1)
      .all();
    const hasMore = all.length > limit;
    const rows = all.slice(0, limit);
    const keys = rows.map((row) => row.assetKey);
    const firstDeliveries = keys.length
      ? this.options.db
          .select({ key: sessionAssets.assetKey, at: min(sessionAssets.messageCreatedAtMs) })
          .from(sessionAssets)
          .where(
            and(
              eq(sessionAssets.sessionId, options.sessionId),
              inArray(sessionAssets.assetKey, keys),
            ),
          )
          .groupBy(sessionAssets.assetKey)
          .all()
      : [];
    const firstByKey = new Map(firstDeliveries.map(({ key, at }) => [key, at]));
    const assets = rows.map((row) => ({
      ...assetRecord(row),
      firstDeliveredAtMs: firstByKey.get(row.assetKey) ?? row.messageCreatedAtMs,
    }));
    return {
      assets,
      hasMore,
      ...(hasMore && rows.at(-1)
        ? { nextCursor: encodeAssetCursor(rows.at(-1) as typeof sessionAssets.$inferSelect) }
        : {}),
    };
  }

  private maxRequestedPrefixRowId(sourceSessionId: string, messageIds: readonly string[]): number {
    if (messageIds.length === 0) return 0;
    return (
      this.options.db
        .select({ maxId: sql<number>`coalesce(max(${messageRows.id}), 0)` })
        .from(messageRows)
        .where(
          and(
            eq(messageRows.sessionId, sourceSessionId),
            inArray(messageRows.messageId, [...messageIds]),
          ),
        )
        .get()?.maxId ?? 0
    );
  }

  private projectSourcePrefixRows(
    sourceSessionId: string,
    messageIds: readonly string[],
    legacyGapOptions?: { readonly afterRowId: number },
  ) {
    if (messageIds.length === 0) return [];
    const legacyGapOnly = legacyGapOptions !== undefined;
    const legacyGapFilter = legacyGapOnly
      ? sql`(
          (${messageRows.role} IS NULL OR ${messageRows.role} = '')
          OR (
            instr(${messageRows.dataJson}, '"msgContent"') > 0
            AND (
              instr(${messageRows.dataJson}, 'deliver-assets') > 0
              OR instr(${messageRows.dataJson}, 'deliver_assets') > 0
              OR instr(${messageRows.dataJson}, '<media') > 0
              OR ${messageRows.dataJson} LIKE '%preview_card%'
            )
            AND (json_type(${messageRows.dataJson}, '$.msg_content') IS NULL OR json_type(${messageRows.dataJson}, '$.msg_content') = 'null')
            AND json_type(${messageRows.dataJson}, '$.msgContent') = 'text'
          )
        )`
      : undefined;
    const prefixRows = this.options.db
      .select(assistantAssetRowSelection())
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sourceSessionId),
          inArray(messageRows.messageId, [...messageIds]),
          ...(legacyGapOptions
            ? [
                gt(messageRows.id, legacyGapOptions.afterRowId),
                sql`coalesce(${messageRows.role}, '') IN ('assistant', '')`,
                legacyGapFilter,
              ]
            : []),
        ),
      )
      .orderBy(asc(messageRows.id))
      .all();
    const now = Date.now();
    return prefixRows.flatMap((row) => {
      if (!row.validRow) {
        throw new MessageDataCorruptionError(sourceSessionId, row.messageId);
      }
      if (!row.msgContent) return [];
      return projectAssistantMessageAssets(row.msgContent).map((item) => ({
        id: 0,
        ...buildSessionAssetRowValues(
          {
            sessionId: sourceSessionId,
            messageId: row.messageId,
            messageCreatedAtMs: row.createdAtMs,
            nowMs: now,
          },
          item,
        ),
      }));
    });
  }

  private readIndexedAssetsByMessageIds(
    sourceSessionId: string,
    messageIds: readonly string[],
  ): Map<string, SessionAssetRow[]> {
    const indexedByMsgId = new Map<string, SessionAssetRow[]>();
    const chunkSize = 400;
    for (let offset = 0; offset < messageIds.length; offset += chunkSize) {
      const chunk = messageIds.slice(offset, offset + chunkSize);
      const rows = this.options.db
        .select()
        .from(sessionAssets)
        .where(
          and(
            eq(sessionAssets.sessionId, sourceSessionId),
            inArray(sessionAssets.messageId, [...chunk]),
          ),
        )
        .orderBy(asc(sessionAssets.assetIndex), asc(sessionAssets.id))
        .all();
      for (const row of rows) {
        const list = indexedByMsgId.get(row.messageId) ?? [];
        list.push(row);
        indexedByMsgId.set(row.messageId, list);
      }
    }
    return indexedByMsgId;
  }

  private persistSupplementedSourceRows(rows: readonly SessionAssetRow[]): void {
    if (rows.length === 0) return;
    this.options.db.transaction((tx) => {
      for (const row of rows) {
        tx.insert(sessionAssets)
          .values({ ...row, id: undefined })
          .onConflictDoNothing()
          .run();
      }
    });
  }

  private async readSourceAssetsForPrefixCopy(input: SessionAssetCopyInput) {
    if (input.messageIds.length === 0) return [];
    const maxPrefixRowId = this.maxRequestedPrefixRowId(input.sourceSessionId, input.messageIds);
    const sourceState = await this.getIndexState(input.sourceSessionId);
    if (maxPrefixRowId > 0 && !isSessionAssetIndexCurrent(sourceState, maxPrefixRowId)) {
      return this.projectSourcePrefixRows(input.sourceSessionId, input.messageIds);
    }
    const indexedByMsgId = this.readIndexedAssetsByMessageIds(
      input.sourceSessionId,
      input.messageIds,
    );
    const verifiedGapThrough = readLegacyGapWatermark(this.options.db, input.sourceSessionId);
    if (verifiedGapThrough < maxPrefixRowId) {
      const unindexedIds = input.messageIds.filter((id) => !indexedByMsgId.has(id));
      if (unindexedIds.length > 0) {
        const supplementedRows = this.projectSourcePrefixRows(input.sourceSessionId, unindexedIds, {
          afterRowId: verifiedGapThrough,
        });
        this.persistSupplementedSourceRows(supplementedRows);
        for (const supplemented of supplementedRows) {
          const list = indexedByMsgId.get(supplemented.messageId) ?? [];
          list.push(supplemented);
          indexedByMsgId.set(supplemented.messageId, list);
        }
      }
      recordLegacyGapWatermark(this.options.db, input.sourceSessionId, maxPrefixRowId);
    }
    return input.messageIds.flatMap((messageId) => indexedByMsgId.get(messageId) ?? []);
  }

  async copyForMessagePrefix(input: SessionAssetCopyInput) {
    const targetRoot =
      input.mode === 'workspace-copy'
        ? await this.requireOwnedWorkspaceRoot(input.targetSessionId, input.targetWorkspaceDir)
        : undefined;
    const sourceRows = await this.readSourceAssetsForPrefixCopy(input);
    const existingTargetOwnership = this.readExistingTargetOwnership(input.targetSessionId);
    const copiedFiles = new Set<string>();
    try {
      const { values, outcomes } = await buildPrefixCopyPlan({
        sourceRows,
        input,
        targetRoot,
        existingTargetOwnership,
        copiedFiles,
      });
      this.commitPrefixCopyPlan(input, values, outcomes);
      return {
        mode: input.mode,
        ...(targetRoot ? { targetRoot } : {}),
        copiedPaths: [...copiedFiles],
      };
    } catch (error) {
      for (const file of copiedFiles) await removeFile(file);
      await this.deleteSession(input.targetSessionId);
      throw error;
    }
  }

  private readExistingTargetOwnership(targetSessionId: string): Set<string> {
    return new Set(
      this.options.db
        .select()
        .from(sessionAssets)
        .where(eq(sessionAssets.sessionId, targetSessionId))
        .all()
        .filter((row) => !isForkReusedAssetData(row.dataJson))
        .map((row) => assetOwnershipKey(row.messageId, row.assetKey, row.path)),
    );
  }

  private commitPrefixCopyPlan(
    input: SessionAssetCopyInput,
    values: readonly TargetAssetInsert[],
    outcomes: readonly ForkAssetProjection[],
  ): void {
    this.options.db.transaction(
      (tx) => {
        if (input.messageIds.length > 0) {
          tx.delete(sessionAssets)
            .where(
              and(
                eq(sessionAssets.sessionId, input.targetSessionId),
                inArray(sessionAssets.messageId, [...input.messageIds]),
              ),
            )
            .run();
        }
        for (const value of values)
          tx.insert(sessionAssets).values(value).onConflictDoNothing().run();
        reconcileForkDisplayAssets(tx, input.targetSessionId, outcomes);
        const latestRowId = markAssetIndexCurrent(tx, input.targetSessionId, Date.now());
        recordLegacyGapWatermark(tx, input.targetSessionId, latestRowId);
      },
      { behavior: 'immediate' },
    );
  }

  async probeCopy(input: {
    sessionId: string;
    mode?: 'records-only' | 'workspace-copy';
    targetRoot?: string;
    copiedPaths: readonly string[];
  }): Promise<boolean> {
    const expected = new Set(input.copiedPaths);
    if (expected.size !== input.copiedPaths.length) return false;
    const rows = this.options.db
      .select()
      .from(sessionAssets)
      .where(eq(sessionAssets.sessionId, input.sessionId))
      .all();
    if (input.mode === 'records-only') {
      return !input.targetRoot && expected.size === 0 && probeRecordOnlyAssetRows(rows);
    }
    const ownedRoot = await this.ownedAssetRoot(input.sessionId, input.targetRoot, input.mode);
    if (expected.size > 0 && !ownedRoot) return false;
    if (!pathsBelongToRoot(expected, ownedRoot)) return false;
    return input.mode === 'workspace-copy'
      ? probeWorkspaceAssetRows(rows, expected, ownedRoot)
      : probeLegacyAssetRows(rows, expected);
  }

  async compensateCopy(input: {
    sessionId: string;
    mode?: 'records-only' | 'workspace-copy';
    copiedPaths?: readonly string[];
    targetRoot?: string;
  }): Promise<void> {
    this.options.db.transaction((tx) => {
      removeForkDisplayAssets(tx, input.sessionId);
      tx.delete(sessionAssets).where(eq(sessionAssets.sessionId, input.sessionId)).run();
      markAssetIndexCurrent(tx, input.sessionId, Date.now());
    });
    if (input.mode === 'records-only') return;
    const ownedRoot = await this.ownedAssetRoot(input.sessionId, input.targetRoot, input.mode);
    const copiedPaths = new Set(input.copiedPaths ?? []);
    if (ownedRoot && pathsBelongToRoot(copiedPaths, ownedRoot)) {
      for (const path of copiedPaths) await removeFile(path);
      if (input.mode === undefined) await removeEmptyDirectory(ownedRoot);
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.options.db.transaction((tx) => {
      tx.delete(sessionAssets).where(eq(sessionAssets.sessionId, sessionId)).run();
      tx.delete(sessionAssetIndexState)
        .where(eq(sessionAssetIndexState.sessionId, sessionId))
        .run();
      clearLegacyGapWatermark(tx, sessionId);
    });
  }

  private async ownedAssetRoot(
    sessionId: string,
    claimedRoot: string | undefined,
    mode: 'records-only' | 'workspace-copy' | undefined,
  ): Promise<string | undefined> {
    const expectedRoot =
      mode === 'workspace-copy'
        ? await this.options.resolveSessionWorkspaceRoot?.(sessionId)
        : this.options.resolveLegacySessionAssetRoot?.(sessionId);
    if (!expectedRoot) return undefined;
    if (claimedRoot && resolve(claimedRoot) !== resolve(expectedRoot)) return undefined;
    return expectedRoot;
  }

  private async requireOwnedWorkspaceRoot(sessionId: string, claimedRoot: string): Promise<string> {
    const expectedRoot = await this.options.resolveSessionWorkspaceRoot?.(sessionId);
    if (!expectedRoot || resolve(claimedRoot) !== resolve(expectedRoot)) {
      throw new Error('Fork asset target does not match the child Session workspace');
    }
    return expectedRoot;
  }
}

type SessionAssetRow = typeof sessionAssets.$inferSelect;

const legacyGapWatermarks = new WeakMap<object, Map<string, number>>();

function legacyGapStoreKey(db: AppDb): object {
  const internalSession: unknown = Reflect.get(db, 'session');
  return typeof internalSession === 'object' && internalSession !== null ? internalSession : db;
}

function readLegacyGapWatermark(db: AppDb, sessionId: string): number {
  return legacyGapWatermarks.get(legacyGapStoreKey(db))?.get(sessionId) ?? 0;
}

function recordLegacyGapWatermark(db: AppDb, sessionId: string, throughRowId: number): void {
  const key = legacyGapStoreKey(db);
  let bySession = legacyGapWatermarks.get(key);
  if (!bySession) {
    bySession = new Map();
    legacyGapWatermarks.set(key, bySession);
  }
  const prev = bySession.get(sessionId) ?? 0;
  if (throughRowId > prev) bySession.set(sessionId, throughRowId);
}

function clearLegacyGapWatermark(db: AppDb, sessionId: string): void {
  legacyGapWatermarks.get(legacyGapStoreKey(db))?.delete(sessionId);
}

async function resolveRowCopyOutcome(
  row: SessionAssetRow,
  input: SessionAssetCopyInput,
  targetRoot: string | undefined,
  existingTargetOwnership: ReadonlySet<string>,
): Promise<{ readonly path: string; readonly copiedPath?: string } | undefined> {
  if (input.mode === 'records-only') return { path: row.path };
  const copied = await copyAssetPathBestEffort(
    row,
    { sourceRoot: input.sourceWorkspaceDir, targetRoot },
    existingTargetOwnership,
  );
  if (copied) return copied;
  const fallbackDriveNodeId =
    row.driveNodeId ?? getCloudDriveNodeId(parseTargetDeliverAssetItem(row));
  return fallbackDriveNodeId ? { path: `${COMMIT_ID_PREFIX}${fallbackDriveNodeId}` } : undefined;
}

function collectSourceKeysByMessage(
  sourceRows: readonly SessionAssetRow[],
): Map<string, Set<string>> {
  const byMessage = new Map<string, Set<string>>();
  for (const row of sourceRows) {
    const keys = byMessage.get(row.messageId) ?? new Set<string>();
    keys.add(row.assetKey);
    byMessage.set(row.messageId, keys);
  }
  return byMessage;
}

async function buildPrefixCopyPlan(planInput: {
  readonly sourceRows: readonly SessionAssetRow[];
  readonly input: SessionAssetCopyInput;
  readonly targetRoot: string | undefined;
  readonly existingTargetOwnership: ReadonlySet<string>;
  readonly copiedFiles: Set<string>;
}): Promise<{
  readonly values: TargetAssetInsert[];
  readonly outcomes: readonly ForkAssetProjection[];
}> {
  const { sourceRows, input, targetRoot, existingTargetOwnership, copiedFiles } = planInput;
  const sourceKeysByMsg = collectSourceKeysByMessage(sourceRows);
  const values: TargetAssetInsert[] = [];
  const collisionTracker = createCollisionTracker();
  const outcomes: ForkAssetProjection[] = [];
  for (const row of sourceRows) {
    const copy = await resolveRowCopyOutcome(row, input, targetRoot, existingTargetOwnership);
    const targetKey = copy ? copiedAssetTargetKey(row, copy.path) : undefined;
    pushRowCopyOutcomes(outcomes, row, {
      mode: input.mode,
      sourceKeysInMessage: sourceKeysByMsg.get(row.messageId),
      targetPath: copy?.path,
      targetAssetKey: targetKey,
    });
    if (!copy || !targetKey) continue;
    if (copy.copiedPath) copiedFiles.add(copy.copiedPath);
    const reusedExistingFile =
      input.mode === 'workspace-copy' && isLocalAssetPath(copy.path) && !copy.copiedPath;
    upsertTargetAssetValue(values, collisionTracker, {
      ...row,
      id: undefined,
      sessionId: input.targetSessionId,
      assetKey: targetKey,
      path: copy.path,
      dataJson: rewriteAssetPath(row.dataJson, row.path, copy.path, reusedExistingFile),
    });
  }
  return {
    values,
    outcomes: attachCollidedOutcomeMetadata(outcomes, values, collisionTracker),
  };
}

function resolveLegacyForkAliasKey(
  row: SessionAssetRow,
  sourceKeysInMessage: ReadonlySet<string> | undefined,
): string | undefined {
  const rawTrimmed = row.path.trim();
  if (!rawTrimmed || /:\d+$/u.test(rawTrimmed)) return undefined;
  const currentPathKey = isLocalAssetPath(rawTrimmed)
    ? normalizeAssetPathKey(rawTrimmed)
    : rawTrimmed;
  if (!currentPathKey || currentPathKey === row.assetKey) return undefined;
  if (sourceKeysInMessage?.has(currentPathKey)) return undefined;
  return currentPathKey;
}

function pushRowCopyOutcomes(
  outcomes: ForkAssetProjection[],
  row: SessionAssetRow,
  context: {
    readonly mode: SessionAssetCopyInput['mode'];
    readonly sourceKeysInMessage: ReadonlySet<string> | undefined;
    readonly targetPath?: string;
    readonly targetAssetKey?: string;
  },
): void {
  const projectionBase = {
    ...(context.targetPath ? { targetPath: context.targetPath } : {}),
    ...(context.targetAssetKey ? { targetAssetKey: context.targetAssetKey } : {}),
  };
  outcomes.push({
    messageId: row.messageId,
    assetKey: row.assetKey,
    ...projectionBase,
  });
  if (context.mode !== 'workspace-copy') return;
  const aliasKey = resolveLegacyForkAliasKey(row, context.sourceKeysInMessage);
  if (aliasKey) {
    outcomes.push({
      messageId: row.messageId,
      assetKey: aliasKey,
      ...projectionBase,
    });
  }
}

async function copyAssetPathBestEffort(
  row: SessionAssetRow,
  roots: { readonly sourceRoot?: string; readonly targetRoot?: string },
  existingTargetOwnership: ReadonlySet<string>,
): Promise<{ readonly path: string; readonly copiedPath?: string } | undefined> {
  try {
    return await copyAssetPath(row, roots, existingTargetOwnership);
  } catch {
    return undefined;
  }
}

async function copyAssetPath(
  row: SessionAssetRow,
  roots: { readonly sourceRoot?: string; readonly targetRoot?: string },
  existingTargetOwnership: ReadonlySet<string>,
): Promise<{ readonly path: string; readonly copiedPath?: string }> {
  const path = row.path.trim();
  if (!isLocalAssetPath(path)) return { path };
  if (!roots.sourceRoot || !roots.targetRoot) {
    throw new Error('Session asset filesystem roots are unavailable');
  }
  const sourcePath = resolveContainedPath(roots.sourceRoot, path);
  const targetPath = resolveContainedPath(
    roots.targetRoot,
    relative(resolve(roots.sourceRoot), sourcePath),
  );
  if (await isExistingRegularAsset(targetPath)) {
    const targetKey = copiedAssetTargetKey(row, targetPath);
    return existingTargetOwnership.has(assetOwnershipKey(row.messageId, targetKey, targetPath)) ||
      existingTargetOwnership.has(assetOwnershipKey(row.messageId, row.assetKey, targetPath))
      ? { path: targetPath, copiedPath: targetPath }
      : { path: targetPath };
  }
  try {
    await copyRegularAsset(sourcePath, targetPath);
  } catch (error) {
    await removeFile(targetPath);
    throw error;
  }
  return { path: targetPath, copiedPath: targetPath };
}

function pathsBelongToRoot(paths: ReadonlySet<string>, targetRoot: string | undefined): boolean {
  if (!targetRoot) return true;
  const root = resolve(targetRoot);
  return [...paths].every((path) => isContainedRelativePath(relative(root, resolve(path))));
}

function isContainedRelativePath(relativePath: string): boolean {
  return !relativePath.startsWith(`..${sep}`) && relativePath !== '..' && !isAbsolute(relativePath);
}

function probeRecordOnlyAssetRows(rows: readonly SessionAssetRow[]): boolean {
  return rows.every((row) => hasPersistedAssetPath(row.dataJson, row.path));
}

async function probeWorkspaceAssetRows(
  rows: readonly SessionAssetRow[],
  expectedCopiedPaths: ReadonlySet<string>,
  targetRoot: string | undefined,
): Promise<boolean> {
  if (!targetRoot) return rows.every((row) => !isLocalAssetPath(row.path));
  const projected = new Set<string>();
  for (const row of rows) {
    if (!isLocalAssetPath(row.path)) continue;
    projected.add(row.path);
    if (!pathsBelongToRoot(new Set([row.path]), targetRoot)) return false;
    if (!(await isRegularAsset(row.path))) return false;
    if (!hasPersistedAssetPath(row.dataJson, row.path)) return false;
  }
  return [...expectedCopiedPaths].every((path) => projected.has(path));
}

async function probeLegacyAssetRows(
  rows: readonly SessionAssetRow[],
  expected: ReadonlySet<string>,
): Promise<boolean> {
  const projected = new Set<string>();
  for (const row of rows) {
    if (!isLocalAssetPath(row.path)) continue;
    projected.add(row.path);
    if (!expected.has(row.path)) return false;
    if (!(await isRegularAsset(row.path))) return false;
    if (!hasPersistedAssetPath(row.dataJson, row.path)) return false;
  }
  return projected.size === expected.size && [...expected].every((path) => projected.has(path));
}

async function isRegularAsset(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isFile() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function isExistingRegularAsset(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error('Fork asset target must be a regular file');
    }
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function hasPersistedAssetPath(dataJson: string, expectedPath: string): boolean {
  try {
    const data: unknown = JSON.parse(dataJson);
    return isRecord(data) && data.path === expectedPath;
  } catch {
    return false;
  }
}

function isForkReusedAssetData(dataJson: string): boolean {
  try {
    const data: unknown = JSON.parse(dataJson);
    return isRecord(data) && data.forkReused === true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function removeFile(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // Compensation is best effort and followed by operation ownership probes.
  }
}

async function removeEmptyDirectory(path: string): Promise<void> {
  try {
    await rmdir(path);
  } catch {
    // A non-empty or already removed operation-owned directory needs no further action.
  }
}

function assetRecord(row: typeof sessionAssets.$inferSelect): SessionAssetRecord {
  return {
    id: row.id,
    sessionId: row.sessionId,
    messageId: row.messageId,
    messageCreatedAtMs: row.messageCreatedAtMs,
    assetKey: row.assetKey,
    sourceTag: row.sourceTag,
    path: row.path,
    name: row.name,
    assetType: row.assetType,
    dataJson: row.dataJson,
  };
}

type TargetAssetInsert = typeof sessionAssets.$inferInsert;

interface TargetCollisionTracker {
  readonly indexByKey: Map<string, number>;
  readonly collidedKeys: Set<string>;
}

function createCollisionTracker(): TargetCollisionTracker {
  return { indexByKey: new Map(), collidedKeys: new Set() };
}

function targetCollisionMapKey(messageId: string, targetAssetKey: string): string {
  return `${messageId}\0${targetAssetKey}`;
}

function upsertTargetAssetValue(
  values: TargetAssetInsert[],
  tracker: TargetCollisionTracker,
  next: TargetAssetInsert,
): void {
  const mapKey = targetCollisionMapKey(next.messageId, next.assetKey);
  const existingIdx = tracker.indexByKey.get(mapKey);
  const existing = existingIdx !== undefined ? values[existingIdx] : undefined;
  if (existingIdx === undefined || !existing) {
    tracker.indexByKey.set(mapKey, values.length);
    values.push(next);
    return;
  }
  tracker.collidedKeys.add(mapKey);
  values[existingIdx] = mergeTargetAssetCollision(existing, next);
}

function extractMergedMeta(value: TargetAssetInsert): ForkMergedAssetMeta {
  const item = parseTargetDeliverAssetItem(value);
  return {
    ...(item.name ? { name: item.name } : {}),
    ...(item.type ? { type: item.type } : {}),
    ...(item.role ? { role: item.role } : {}),
    ...(item.nodeId ? { nodeId: item.nodeId } : {}),
    ...(item.coverPath ? { coverPath: item.coverPath } : {}),
  };
}

function attachCollidedOutcomeMetadata(
  outcomes: readonly ForkAssetProjection[],
  values: readonly TargetAssetInsert[],
  tracker: TargetCollisionTracker,
): readonly ForkAssetProjection[] {
  if (tracker.collidedKeys.size === 0) return outcomes;
  return outcomes.map((outcome) => {
    if (!outcome.targetAssetKey) return outcome;
    const mapKey = targetCollisionMapKey(outcome.messageId, outcome.targetAssetKey);
    if (!tracker.collidedKeys.has(mapKey)) return outcome;
    const idx = tracker.indexByKey.get(mapKey);
    const mergedValue = idx !== undefined ? values[idx] : undefined;
    return mergedValue ? { ...outcome, mergedMeta: extractMergedMeta(mergedValue) } : outcome;
  });
}

function mergedSourceTag(
  a: TargetAssetInsert['sourceTag'],
  b: TargetAssetInsert['sourceTag'],
): TargetAssetInsert['sourceTag'] {
  return a === 'deliver-assets' || b === 'deliver-assets' ? 'deliver-assets' : a;
}

function buildMergedDeliverPayload(
  primaryItem: DeliverAssetItem,
  role: DeliverAssetItem['role'],
  bothReused: boolean,
): Record<string, unknown> {
  return {
    ...(role && primaryItem.role !== role ? { ...primaryItem, role } : primaryItem),
    ...(bothReused ? { forkReused: true } : {}),
  };
}

function mergeTargetAssetCollision(
  existing: TargetAssetInsert,
  incoming: TargetAssetInsert,
): TargetAssetInsert {
  const existingItem = parseTargetDeliverAssetItem(existing);
  const incomingItem = parseTargetDeliverAssetItem(incoming);
  const preferIncoming = hasRicherAssetMetadata(incomingItem, existingItem);
  const primary = preferIncoming ? incoming : existing;
  const primaryItem = preferIncoming ? incomingItem : existingItem;
  const role = existingItem.role ?? incomingItem.role;
  const bothReused =
    isForkReusedAssetData(existing.dataJson) && isForkReusedAssetData(incoming.dataJson);
  const mergedPayload = buildMergedDeliverPayload(primaryItem, role, bothReused);
  return {
    ...primary,
    assetIndex: existing.assetIndex,
    sourceTag: mergedSourceTag(existing.sourceTag, incoming.sourceTag),
    dataJson: isRecordPayload(primary.dataJson) ? JSON.stringify(mergedPayload) : primary.dataJson,
  };
}

function isRecordPayload(dataJson: string): boolean {
  try {
    return isRecord(JSON.parse(dataJson));
  } catch {
    return false;
  }
}

function optionalStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseDeliverAssetRecord(parsed: Record<string, unknown>, path: string): DeliverAssetItem {
  const role =
    parsed.role === 'deliverable' || parsed.role === 'evidence' ? parsed.role : undefined;
  const clean: Record<string, unknown> = { ...parsed };
  delete clean.forkReused;
  return {
    ...clean,
    path,
    name: optionalStringField(clean, 'name'),
    type: optionalStringField(clean, 'type'),
    nodeId: optionalStringField(clean, 'nodeId'),
    coverPath: optionalStringField(clean, 'coverPath'),
    role,
  };
}

function parseTargetDeliverAssetItem(value: TargetAssetInsert): DeliverAssetItem {
  try {
    const parsed: unknown = JSON.parse(value.dataJson);
    if (isRecord(parsed)) return parseDeliverAssetRecord(parsed, value.path);
  } catch {
    // Fall back to column-level metadata when `dataJson` is malformed.
  }
  return {
    path: value.path,
    name: value.name ?? undefined,
    type: value.assetType ?? undefined,
    artifactId: value.artifactId ?? undefined,
    driveNodeId: value.driveNodeId ?? undefined,
  };
}

function isLocalAssetPath(path: string): boolean {
  const trimmed = path.trim();
  return (
    trimmed.length > 0 &&
    !/^https?:\/\//iu.test(trimmed) &&
    !/^data:/iu.test(trimmed) &&
    !/^blob:/iu.test(trimmed) &&
    !trimmed.startsWith('drive://') &&
    !isCloudDriveMediaSource(trimmed, false)
  );
}

function resolveContainedPath(root: string, assetPath: string): string {
  const candidate = resolve(isAbsolute(assetPath) ? assetPath : join(root, assetPath));
  const base = resolve(root);
  const rel = relative(base, candidate);
  if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
    throw new Error('Session asset path escapes the owned root');
  }
  return candidate;
}

async function copyRegularAsset(sourcePath: string, targetPath: string): Promise<void> {
  const sourceInfo = await lstat(sourcePath);
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink())
    throw new Error('Session asset must be a regular file');
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  await copyFile(sourcePath, targetPath);
}

function rewriteAssetPath(
  dataJson: string,
  sourcePath: string,
  targetPath: string,
  reusedExistingFile = false,
): string {
  try {
    const value: unknown = JSON.parse(dataJson);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return dataJson;
    const copy = { ...value } as Record<string, unknown>;
    if (copy.path === sourcePath) copy.path = targetPath;
    if (reusedExistingFile) copy.forkReused = true;
    else delete copy.forkReused;
    return JSON.stringify(copy);
  } catch {
    return dataJson;
  }
}

function assetOwnershipKey(messageId: string, key: string, path: string): string {
  return `${messageId}\0${key}\0${path}`;
}

function messageContent(raw: string): string {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) return '';
  if ('msg_content' in parsed && parsed.msg_content !== null && parsed.msg_content !== undefined) {
    return typeof parsed.msg_content === 'string' ? parsed.msg_content : '';
  }
  return 'msgContent' in parsed && typeof parsed.msgContent === 'string' ? parsed.msgContent : '';
}

function messageRole(raw: string): string {
  const parsed: unknown = JSON.parse(raw);
  return typeof parsed === 'object' &&
    parsed !== null &&
    'role' in parsed &&
    typeof parsed.role === 'string'
    ? parsed.role
    : '';
}

function normalizeLimit(value: number | undefined): number {
  return value && value > 0 ? Math.min(Math.floor(value), 200) : 50;
}

function assetKey(asset: {
  readonly path: string;
  readonly driveNodeId?: string;
  readonly artifactId?: string;
}): string {
  return asset.path.trim() || asset.driveNodeId?.trim() || asset.artifactId?.trim() || '';
}
