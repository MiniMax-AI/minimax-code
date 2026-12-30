import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { resolveDataDirForAppDb } from '../../../../../infra/db/app-db-data-dir.js';
import type { AppDb } from '../../../../../infra/db/client.js';
import { join } from 'node:path';

import {
  projectToolResultForWire,
  resolveToolCallProjectedName,
  slimToolResultForWire,
} from './wire-projection.js';
import {
  compressToolBlob,
  decodeRestoredValue,
  decompressToolBlob,
  EXTERNAL_TOOL_RESULT_MARKER_KEY,
  EXTERNALIZED_PREVIEW_INLINE_BYTES,
  EXTERNALIZED_TOOL_RESULT_MIN_BYTES,
  isRecord,
  isSha256Hex,
  ORIGINAL_BYTES_KEY,
  parseExternalMarker,
  TOOL_CALL_LIST_KEYS,
  TOOL_RESULT_KEYS,
  type ExternalToolResultMarker,
} from './codec.js';

type ReadonlyRecord = Readonly<Record<string, unknown>>;

/** @internal */
export const BLOB_UNAVAILABLE_MARKER_KEY = 'tool_call_result_blob_unavailable';

const TOOL_CALL_ID_KEYS = ['tool_call_id', 'toolCallId', 'id'] as const;

interface StoredExternalCallEntry {
  readonly marker: ExternalToolResultMarker;
  readonly previewValue: unknown;
}

function attachOriginalBytes(target: Record<string, unknown>, originalBytes: number): void {
  if (originalBytes > 0 && target[ORIGINAL_BYTES_KEY] === undefined) {
    target[ORIGINAL_BYTES_KEY] = originalBytes;
  }
}

function readToolCallId(toolCall: ReadonlyRecord): string | undefined {
  for (const key of TOOL_CALL_ID_KEYS) {
    const val = toolCall[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

function parseJsonObject(raw: string | undefined): ReadonlyRecord | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function collectStoredExternalMarkers(
  previousStoredDataJson: string | undefined,
): ReadonlyMap<string, StoredExternalCallEntry> {
  const map = new Map<string, StoredExternalCallEntry>();
  if (!previousStoredDataJson?.includes(EXTERNAL_TOOL_RESULT_MARKER_KEY)) return map;
  const parsed = parseJsonObject(previousStoredDataJson);
  if (!parsed) return map;
  for (const listKey of TOOL_CALL_LIST_KEYS) {
    const list = parsed[listKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isRecord(item)) continue;
      const callId = readToolCallId(item);
      const marker = parseExternalMarker(item[EXTERNAL_TOOL_RESULT_MARKER_KEY]);
      if (callId && marker) {
        map.set(callId, { marker, previewValue: item[marker.key] });
      }
    }
  }
  return map;
}

function isSameSerializedPreview(incomingValue: unknown, storedPreview: unknown): boolean {
  if (incomingValue === storedPreview) return true;
  if (incomingValue === undefined || storedPreview === undefined) return false;
  try {
    return JSON.stringify(incomingValue) === JSON.stringify(storedPreview);
  } catch {
    return false;
  }
}

function stripTransientDegradedFields(
  entry: ReadonlyRecord,
  removeOriginalBytes: boolean,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...entry };
  delete next[BLOB_UNAVAILABLE_MARKER_KEY];
  if (removeOriginalBytes) {
    delete next[ORIGINAL_BYTES_KEY];
  }
  return next;
}

function chmodOwnerOnlyBestEffort(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore platforms/filesystems without POSIX chmod support.
  }
}

export function createToolResultBlobStoreForRepo(input: {
  readonly db?: AppDb;
  readonly dataDir?: string;
}): ToolResultBlobStore | undefined {
  const resolvedDataDir =
    input.dataDir ?? (input.db ? resolveDataDirForAppDb(input.db) : undefined);
  return resolvedDataDir ? new ToolResultBlobStore(resolvedDataDir) : undefined;
}

const MAX_VERIFIED_SHARD_CACHE_ENTRIES = 2048;
const verifiedShardStamps = new Map<string, string>();

function rememberVerifiedShard(targetPath: string, sha256: string): void {
  try {
    const st = statSync(targetPath);
    if (st.size <= 0) return;
    if (
      !verifiedShardStamps.has(targetPath) &&
      verifiedShardStamps.size >= MAX_VERIFIED_SHARD_CACHE_ENTRIES
    ) {
      const oldest = verifiedShardStamps.keys().next().value;
      if (oldest !== undefined) verifiedShardStamps.delete(oldest);
    }
    verifiedShardStamps.set(targetPath, `${st.size}:${st.mtimeMs}:${sha256}`);
  } catch {
    // Ignore transient stat race.
  }
}

function matchesVerifiedShardStamp(targetPath: string, sha256: string): boolean {
  const cached = verifiedShardStamps.get(targetPath);
  if (!cached) return false;
  try {
    const st = statSync(targetPath);
    return st.size > 0 && cached === `${st.size}:${st.mtimeMs}:${sha256}`;
  } catch {
    verifiedShardStamps.delete(targetPath);
    return false;
  }
}

/**
 * Synchronously re-verifies `mtimeMs <= cutoffMs` and atomically renames the shard to a
 * private `.deleting.*` path on the main thread so no `writeBlob` reuse can race between
 * final stat inspection and async unlink.
 */
export function tryClaimExpiredBlobForDeletion(
  targetPath: string,
  cutoffMs: number,
):
  | { readonly status: 'active' | 'missing' }
  | { readonly status: 'claimed'; readonly claimPath: string; readonly bytes: number } {
  try {
    const current = statSync(targetPath);
    if (current.mtimeMs > cutoffMs) {
      return { status: 'active' };
    }
    const claimPath = `${targetPath}.deleting.${process.pid}.${randomBytes(4).toString('hex')}`;
    renameSync(targetPath, claimPath);
    verifiedShardStamps.delete(targetPath);
    return { status: 'claimed', claimPath, bytes: current.size };
  } catch (error) {
    if (typeof error === 'object' && error !== null && Reflect.get(error, 'code') === 'ENOENT') {
      verifiedShardStamps.delete(targetPath);
      return { status: 'missing' };
    }
    throw error;
  }
}

export class ToolResultBlobStore {
  private readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = join(dataDir, 'v2', 'tool-result-blobs');
  }

  private blobPath(sha256: string): string {
    return join(this.rootDir, sha256.slice(0, 2), `${sha256}.zst`);
  }

  writeBlob(rawUtf8: string): { readonly sha256: string; readonly originalBytes: number } {
    const buffer = Buffer.from(rawUtf8, 'utf8');
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const targetPath = this.blobPath(sha256);
    if (!this.isExistingBlobIntact(targetPath, sha256, buffer)) {
      this.persistCompressedFile(sha256, targetPath, compressToolBlob(buffer), true);
    } else {
      const nowSec = Date.now() / 1000;
      try {
        utimesSync(targetPath, nowSec, nowSec);
        rememberVerifiedShard(targetPath, sha256);
      } catch {
        // Best-effort mtime refresh so concurrent orphan sweeps observe fresh reuse.
      }
    }
    return { sha256, originalBytes: buffer.byteLength };
  }

  private isExistingBlobIntact(
    targetPath: string,
    sha256: string,
    expectedBuffer: Buffer,
  ): boolean {
    if (matchesVerifiedShardStamp(targetPath, sha256)) return true;
    if (!existsSync(targetPath)) return false;
    try {
      const restored = decompressToolBlob(readFileSync(targetPath));
      if (!restored.equals(expectedBuffer)) {
        verifiedShardStamps.delete(targetPath);
        return false;
      }
      rememberVerifiedShard(targetPath, sha256);
      return true;
    } catch {
      verifiedShardStamps.delete(targetPath);
      return false;
    }
  }

  hasReadableBlob(sha256: string): boolean {
    if (!isSha256Hex(sha256)) return false;
    const targetPath = this.blobPath(sha256);
    if (matchesVerifiedShardStamp(targetPath, sha256)) return true;
    return this.readBlob(sha256) !== undefined;
  }

  private persistCompressedFile(
    sha256: string,
    targetPath: string,
    compressed: Buffer,
    overwriteExisting = false,
  ): void {
    const bucketDir = join(this.rootDir, sha256.slice(0, 2));
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    chmodOwnerOnlyBestEffort(this.rootDir, 0o700);
    mkdirSync(bucketDir, { recursive: true, mode: 0o700 });
    chmodOwnerOnlyBestEffort(bucketDir, 0o700);
    const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      writeFileSync(tmpPath, compressed, { mode: 0o600 });
      chmodOwnerOnlyBestEffort(tmpPath, 0o600);
      if (overwriteExisting || !existsSync(targetPath)) {
        try {
          renameSync(tmpPath, targetPath);
        } catch {
          rmSync(targetPath, { force: true });
          renameSync(tmpPath, targetPath);
        }
        chmodOwnerOnlyBestEffort(targetPath, 0o600);
        rememberVerifiedShard(targetPath, sha256);
      } else {
        rmSync(tmpPath, { force: true });
      }
    } catch (error) {
      rmSync(tmpPath, { force: true });
      throw error;
    }
  }

  readBlob(sha256: string): string | undefined {
    if (!isSha256Hex(sha256)) return undefined;
    const targetPath = this.blobPath(sha256);
    if (!existsSync(targetPath)) return undefined;
    try {
      const text = decompressToolBlob(readFileSync(targetPath)).toString('utf8');
      rememberVerifiedShard(targetPath, sha256);
      return text;
    } catch {
      verifiedShardStamps.delete(targetPath);
      return undefined;
    }
  }

  externalizeDataJson(dataJson: string, previousStoredDataJson?: string): string {
    const hasDegradedFlag = dataJson.includes(BLOB_UNAVAILABLE_MARKER_KEY);
    const hasPreviousExternal = Boolean(
      previousStoredDataJson?.includes(EXTERNAL_TOOL_RESULT_MARKER_KEY),
    );
    if (
      !hasDegradedFlag &&
      !hasPreviousExternal &&
      Buffer.byteLength(dataJson, 'utf8') <= EXTERNALIZED_TOOL_RESULT_MIN_BYTES
    ) {
      return dataJson;
    }
    const parsed = parseJsonObject(dataJson);
    if (!parsed) return dataJson;

    const previousMarkers = collectStoredExternalMarkers(previousStoredDataJson);
    let changed = false;
    const nextMessage: Record<string, unknown> = { ...parsed };
    for (const listKey of TOOL_CALL_LIST_KEYS) {
      const nextList = this.externalizeToolCallList(parsed[listKey], previousMarkers);
      if (!nextList) continue;
      nextMessage[listKey] = nextList;
      changed = true;
    }
    return changed ? JSON.stringify(nextMessage) : dataJson;
  }

  /**
   * Restores externalized tool results back into a transient `dataJson` string
   * when rebuilding derived projections (e.g. forked session source occurrences)
   * without duplicating externalized payload bytes inside SQLite `messageRows`.
   */
  restoreDataJsonForProjection(dataJson: string): string {
    if (!dataJson.includes(EXTERNAL_TOOL_RESULT_MARKER_KEY)) return dataJson;
    const parsed = parseJsonObject(dataJson);
    if (!parsed) return dataJson;
    const restored = this.resolveDecodedMessage(parsed);
    return restored === parsed ? dataJson : JSON.stringify(restored);
  }

  /**
   * Builds the input for `syncMessageSourceProjection` on normal writes:
   * - Calls carrying full inline results in `incomingDataJson` are kept verbatim
   *   (never round-tripped through `readBlob`), so a transient `readBlob` outage
   *   never drops sources from a newly written full message.
   * - Calls carrying `BLOB_UNAVAILABLE_MARKER_KEY` (e.g. from a degraded PTC merge)
   *   attempt a fresh `readBlob` via `previousStoredDataJson`; if still unreadable,
   *   their `tool_call_id` is returned in `preservedToolCallIds` so existing source
   *   occurrences for those calls remain untouched in SQLite.
   */
  resolveProjectionInput(
    incomingDataJson: string,
    previousStoredDataJson?: string,
  ): { readonly dataJson: string; readonly preservedToolCallIds: ReadonlySet<string> } {
    const preserved = new Set<string>();
    if (!incomingDataJson.includes(BLOB_UNAVAILABLE_MARKER_KEY)) {
      return { dataJson: incomingDataJson, preservedToolCallIds: preserved };
    }
    const parsed = parseJsonObject(incomingDataJson);
    if (!parsed) return { dataJson: incomingDataJson, preservedToolCallIds: preserved };

    const previousMarkers = collectStoredExternalMarkers(previousStoredDataJson);
    let changed = false;
    const nextMessage: Record<string, unknown> = { ...parsed };
    for (const listKey of TOOL_CALL_LIST_KEYS) {
      const list = parsed[listKey];
      if (!Array.isArray(list)) continue;
      const step = this.resolveProjectionCallList(list, previousMarkers, preserved);
      if (step.changed) {
        changed = true;
        nextMessage[listKey] = step.items;
      }
    }
    return {
      dataJson: changed ? JSON.stringify(nextMessage) : incomingDataJson,
      preservedToolCallIds: preserved,
    };
  }

  private resolveProjectionCallList(
    list: readonly unknown[],
    previousMarkers: ReadonlyMap<string, StoredExternalCallEntry>,
    preserved: Set<string>,
  ): { readonly items: unknown[]; readonly changed: boolean } {
    let changed = false;
    const items = list.map((item: unknown) => {
      const outcome = this.resolveSingleProjectionItem(item, previousMarkers, preserved);
      if (outcome.restored) changed = true;
      return outcome.value;
    });
    return { items, changed };
  }

  private resolveSingleProjectionItem(
    item: unknown,
    previousMarkers: ReadonlyMap<string, StoredExternalCallEntry>,
    preserved: Set<string>,
  ): { readonly value: unknown; readonly restored: boolean } {
    if (!isRecord(item) || !(BLOB_UNAVAILABLE_MARKER_KEY in item)) {
      return { value: item, restored: false };
    }
    const callId = readToolCallId(item);
    const prev = callId ? previousMarkers.get(callId) : undefined;
    if (prev && !isSameSerializedPreview(item[prev.marker.key], prev.previewValue)) {
      return { value: stripTransientDegradedFields(item, true), restored: true };
    }
    const restoredText = prev ? this.readBlob(prev.marker.sha256) : undefined;
    if (prev && restoredText !== undefined) {
      const restored = stripTransientDegradedFields(item, true);
      restored[prev.marker.key] = decodeRestoredValue(restoredText, prev.marker.structured);
      return { value: restored, restored: true };
    }
    if (callId) preserved.add(callId);
    return { value: item, restored: false };
  }

  private externalizeToolCallList(
    list: unknown,
    previousMarkers: ReadonlyMap<string, StoredExternalCallEntry>,
  ): unknown[] | undefined {
    if (!Array.isArray(list) || list.length === 0) return undefined;
    let changed = false;
    const nextList = list.map((entry: unknown) => {
      if (!isRecord(entry)) return entry;
      const transformed = this.normalizeOrExternalizeEntry(entry, previousMarkers);
      if (transformed === entry) return entry;
      changed = true;
      return transformed;
    });
    return changed ? nextList : undefined;
  }

  private normalizeOrExternalizeEntry(
    entry: ReadonlyRecord,
    previousMarkers: ReadonlyMap<string, StoredExternalCallEntry>,
  ): ReadonlyRecord {
    const hadUnavailable = BLOB_UNAVAILABLE_MARKER_KEY in entry;
    if (EXTERNAL_TOOL_RESULT_MARKER_KEY in entry) {
      return hadUnavailable ? stripTransientDegradedFields(entry, false) : entry;
    }
    const callId = readToolCallId(entry);
    const previous = callId ? previousMarkers.get(callId) : undefined;
    if (
      previous &&
      isSameSerializedPreview(entry[previous.marker.key], previous.previewValue) &&
      (hadUnavailable || this.hasReadableBlob(previous.marker.sha256))
    ) {
      const preserved = stripTransientDegradedFields(entry, true);
      preserved[previous.marker.key] = previous.previewValue;
      preserved[EXTERNAL_TOOL_RESULT_MARKER_KEY] = previous.marker;
      return preserved;
    }
    const cleaned = hadUnavailable ? stripTransientDegradedFields(entry, true) : entry;
    return this.externalizeToolCall(cleaned) ?? cleaned;
  }

  private externalizeToolCall(toolCall: ReadonlyRecord): Record<string, unknown> | undefined {
    const toolName = resolveToolCallProjectedName(toolCall) || 'generic';

    for (const key of TOOL_RESULT_KEYS) {
      const candidate = this.tryExternalizeField(toolCall, key, toolName);
      if (candidate) return candidate;
    }
    return undefined;
  }

  private tryExternalizeField(
    toolCall: ReadonlyRecord,
    key: (typeof TOOL_RESULT_KEYS)[number],
    toolName: string,
  ): Record<string, unknown> | undefined {
    const rawValue = toolCall[key];
    if (rawValue === undefined || rawValue === null) return undefined;
    const structured = typeof rawValue !== 'string';
    const serialized = structured ? JSON.stringify(rawValue) : rawValue;
    if (
      typeof serialized !== 'string' ||
      Buffer.byteLength(serialized, 'utf8') <= EXTERNALIZED_TOOL_RESULT_MIN_BYTES
    ) {
      return undefined;
    }
    const slimmed = slimToolResultForWire(rawValue);
    const preview = projectToolResultForWire(slimmed, toolName, EXTERNALIZED_PREVIEW_INLINE_BYTES);
    if (preview.originalBytes === undefined && slimmed === rawValue) {
      return undefined;
    }
    try {
      const written = this.writeBlob(serialized);
      const marker: ExternalToolResultMarker = {
        sha256: written.sha256,
        key,
        originalBytes: preview.originalBytes !== undefined ? written.originalBytes : 0,
        structured,
      };
      return {
        ...toolCall,
        [key]: preview.value,
        [EXTERNAL_TOOL_RESULT_MARKER_KEY]: marker,
      };
    } catch {
      return undefined;
    }
  }

  resolveDecodedMessage<T extends ReadonlyRecord>(
    message: T,
    options?: { readonly inlinePreviewBytes?: number },
  ): T {
    const previewOnly =
      options?.inlinePreviewBytes !== undefined &&
      options.inlinePreviewBytes > 0 &&
      options.inlinePreviewBytes <= EXTERNALIZED_PREVIEW_INLINE_BYTES;

    let changed = false;
    const nextMessage: Record<string, unknown> = { ...message };
    for (const listKey of TOOL_CALL_LIST_KEYS) {
      const nextList = this.resolveToolCallList(message[listKey], previewOnly);
      if (!nextList) continue;
      nextMessage[listKey] = nextList;
      changed = true;
    }
    return (changed ? nextMessage : message) as T;
  }

  private resolveToolCallList(list: unknown, previewOnly: boolean): unknown[] | undefined {
    if (!Array.isArray(list) || list.length === 0) return undefined;
    let changed = false;
    const nextList = list.map((entry: unknown) => {
      if (!isRecord(entry) || !(EXTERNAL_TOOL_RESULT_MARKER_KEY in entry)) return entry;
      changed = true;
      return this.resolveToolCall(entry, previewOnly);
    });
    return changed ? nextList : undefined;
  }

  private resolveToolCall(toolCall: ReadonlyRecord, previewOnly: boolean): Record<string, unknown> {
    const marker = parseExternalMarker(toolCall[EXTERNAL_TOOL_RESULT_MARKER_KEY]);
    const cleaned: Record<string, unknown> = { ...toolCall };
    delete cleaned[EXTERNAL_TOOL_RESULT_MARKER_KEY];
    delete cleaned[BLOB_UNAVAILABLE_MARKER_KEY];
    if (!marker) return cleaned;

    if (previewOnly) {
      attachOriginalBytes(cleaned, marker.originalBytes);
      return cleaned;
    }

    const restoredText = this.readBlob(marker.sha256);
    if (restoredText === undefined) {
      attachOriginalBytes(cleaned, marker.originalBytes);
      cleaned[BLOB_UNAVAILABLE_MARKER_KEY] = true;
      return cleaned;
    }
    cleaned[marker.key] = decodeRestoredValue(restoredText, marker.structured);
    return cleaned;
  }
}
