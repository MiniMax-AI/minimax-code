import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  capturePlainJsonSnapshot,
  isDensePlainJsonArray,
  matchesPlainJsonSnapshot,
  type PlainJsonSnapshot,
} from '@mavis/agent-core/pi-turn-runner';

const MAX_ELEMENT_SNAPSHOT_NODES = 256;
const MAX_TOOL_SNAPSHOT_NODES = 512;
const MAX_PROMPT_BYTES_CACHE_ENTRIES = 32;
const MAX_ANCHOR_DIGEST_CACHE_ENTRIES = 32;

interface CachedBytesRecord {
  readonly snapshot: PlainJsonSnapshot;
  readonly bytes: number;
}

interface CachedSerializedToolRecord {
  readonly snapshot: PlainJsonSnapshot;
  readonly serialized: string;
  readonly utf8Bytes: number;
}

interface CachedToolsArrayRecord {
  readonly itemStrings: readonly string[];
  readonly serialized: string;
  readonly utf8Bytes: number;
}

interface CachedSortedToolRecord {
  readonly snapshot: PlainJsonSnapshot;
  readonly sortedJson: string;
}

interface CachedAnchorDigestRecord {
  readonly systemPrompt: string;
  readonly sortedToolJsons: readonly string[];
  readonly digest: string;
}

interface CachedObjectDigestRecord {
  readonly snapshot: PlainJsonSnapshot;
  readonly digest: string;
}

const elementBytesCache = new WeakMap<object, CachedBytesRecord>();
const promptJsonBytesCache = new Map<string, number>();
const toolSerializationCache = new WeakMap<object, CachedSerializedToolRecord>();
const toolsArraySerializationCache = new WeakMap<readonly unknown[], CachedToolsArrayRecord>();
const recentToolsHolder: { current?: CachedToolsArrayRecord } = {};
const sortedToolJsonCache = new WeakMap<object, CachedSortedToolRecord>();
const anchorDigestLru = new Map<string, CachedAnchorDigestRecord>();
const recentAnchorHolder: { current?: CachedAnchorDigestRecord } = {};
const assistantFallbackDigestCache = new WeakMap<object, CachedObjectDigestRecord>();

/**
 * Returns cached UTF-8 byte length of JSON.stringify(item) when item is a
 * plain object/array without custom toJSON and unchanged since capture.
 * Returns undefined when item cannot be safely snapshotted.
 */
export function readCachedElementJsonBytes(
  item: object,
  serialize: (target: object) => string,
): number | undefined {
  const cached = elementBytesCache.get(item);
  if (cached && matchesPlainJsonSnapshot(item, cached.snapshot)) {
    return cached.bytes;
  }
  const snapshot = capturePlainJsonSnapshot(item, MAX_ELEMENT_SNAPSHOT_NODES);
  if (!snapshot) {
    elementBytesCache.delete(item);
    return undefined;
  }
  const bytes = Buffer.byteLength(serialize(item), 'utf8');
  elementBytesCache.set(item, { snapshot, bytes });
  return bytes;
}

export function readCachedSystemPromptJsonBytes(
  systemPrompt: string,
  serialize: (prompt: string) => string,
): number {
  const cached = promptJsonBytesCache.get(systemPrompt);
  if (cached !== undefined) {
    promptJsonBytesCache.delete(systemPrompt);
    promptJsonBytesCache.set(systemPrompt, cached);
    return cached;
  }
  const bytes = Buffer.byteLength(serialize(systemPrompt), 'utf8');
  promptJsonBytesCache.set(systemPrompt, bytes);
  if (promptJsonBytesCache.size > MAX_PROMPT_BYTES_CACHE_ENTRIES) {
    const oldest = promptJsonBytesCache.keys().next().value;
    if (oldest !== undefined) promptJsonBytesCache.delete(oldest);
  }
  return bytes;
}

function uncachedToolsSerialization(
  tools: readonly unknown[],
  serialize: (value: unknown) => string,
): { readonly serialized: string; readonly utf8Bytes: number } {
  const serialized = serialize(tools);
  return { serialized, utf8Bytes: Buffer.byteLength(serialized, 'utf8') };
}

function serializeSinglePlainTool(
  tool: unknown,
  serialize: (value: unknown) => string,
): CachedSerializedToolRecord | undefined {
  if (typeof tool !== 'object' || tool === null || Array.isArray(tool)) return undefined;
  const existing = toolSerializationCache.get(tool);
  if (existing && matchesPlainJsonSnapshot(tool, existing.snapshot)) return existing;
  const snapshot = capturePlainJsonSnapshot(tool, MAX_TOOL_SNAPSHOT_NODES);
  if (!snapshot) {
    toolSerializationCache.delete(tool);
    return undefined;
  }
  const serialized = serialize(tool);
  const created = { snapshot, serialized, utf8Bytes: Buffer.byteLength(serialized, 'utf8') };
  toolSerializationCache.set(tool, created);
  return created;
}

function collectSerializedToolItems(
  tools: readonly unknown[],
  serialize: (value: unknown) => string,
): { readonly itemStrings: readonly string[]; readonly itemBytesSum: number } | undefined {
  const itemStrings = new Array<string>(tools.length);
  let itemBytesSum = 0;
  for (let idx = 0; idx < tools.length; idx += 1) {
    const entry = serializeSinglePlainTool(tools[idx], serialize);
    if (!entry) return undefined;
    itemStrings[idx] = entry.serialized;
    itemBytesSum += entry.utf8Bytes;
  }
  return { itemStrings, itemBytesSum };
}

export function readCachedToolsSerialization(
  tools: readonly unknown[],
  serialize: (value: unknown) => string,
): { readonly serialized: string; readonly utf8Bytes: number } {
  if (!isDensePlainJsonArray(tools)) return uncachedToolsSerialization(tools, serialize);
  if (tools.length === 0) return { serialized: '[]', utf8Bytes: 2 };

  const collected = collectSerializedToolItems(tools, serialize);
  if (!collected) return uncachedToolsSerialization(tools, serialize);

  const reusable = findReusableToolsRecord(tools, collected.itemStrings);
  if (reusable) return { serialized: reusable.serialized, utf8Bytes: reusable.utf8Bytes };

  const serialized = `[${collected.itemStrings.join(',')}]`;
  const utf8Bytes = 2 + (tools.length - 1) + collected.itemBytesSum;
  const record: CachedToolsArrayRecord = {
    itemStrings: collected.itemStrings,
    serialized,
    utf8Bytes,
  };
  toolsArraySerializationCache.set(tools, record);
  recentToolsHolder.current = record;
  return { serialized, utf8Bytes };
}

function findReusableToolsRecord(
  tools: readonly unknown[],
  itemStrings: readonly string[],
): CachedToolsArrayRecord | undefined {
  const byArray = toolsArraySerializationCache.get(tools);
  if (byArray && equalStringArrays(byArray.itemStrings, itemStrings)) {
    recentToolsHolder.current = byArray;
    return byArray;
  }
  const recent = recentToolsHolder.current;
  if (recent && equalStringArrays(recent.itemStrings, itemStrings)) {
    toolsArraySerializationCache.set(tools, recent);
    return recent;
  }
  return undefined;
}

function serializeSortedPlainTool(
  tool: unknown,
  sortKeysReplacer: (key: string, value: unknown) => unknown,
): string | undefined {
  if (typeof tool !== 'object' || tool === null || Array.isArray(tool)) return undefined;
  const existing = sortedToolJsonCache.get(tool);
  if (existing && matchesPlainJsonSnapshot(tool, existing.snapshot)) return existing.sortedJson;
  const snapshot = capturePlainJsonSnapshot(tool, MAX_TOOL_SNAPSHOT_NODES);
  if (!snapshot) {
    sortedToolJsonCache.delete(tool);
    return undefined;
  }
  const sortedJson = JSON.stringify(tool, sortKeysReplacer);
  if (sortedJson === undefined) return undefined;
  sortedToolJsonCache.set(tool, { snapshot, sortedJson });
  return sortedJson;
}

function collectSortedToolJsons(
  tools: readonly unknown[],
  sortKeysReplacer: (key: string, value: unknown) => unknown,
): readonly string[] | undefined {
  const sortedToolJsons = new Array<string>(tools.length);
  for (let idx = 0; idx < tools.length; idx += 1) {
    const sortedJson = serializeSortedPlainTool(tools[idx], sortKeysReplacer);
    if (sortedJson === undefined) return undefined;
    sortedToolJsons[idx] = sortedJson;
  }
  return sortedToolJsons;
}

function lookupCachedAnchorDigest(
  systemPrompt: string,
  sortedToolJsons: readonly string[],
): string | undefined {
  const recent = recentAnchorHolder.current;
  if (
    recent &&
    recent.systemPrompt === systemPrompt &&
    equalStringArrays(recent.sortedToolJsons, sortedToolJsons)
  ) {
    return recent.digest;
  }
  const promptSlot = anchorDigestLru.get(systemPrompt);
  if (!promptSlot || !equalStringArrays(promptSlot.sortedToolJsons, sortedToolJsons)) {
    return undefined;
  }
  anchorDigestLru.delete(systemPrompt);
  anchorDigestLru.set(systemPrompt, promptSlot);
  recentAnchorHolder.current = promptSlot;
  return promptSlot.digest;
}

export function readCachedAnchorContextFingerprint(
  systemPrompt: string,
  tools: readonly unknown[],
  sortKeysReplacer: (key: string, value: unknown) => unknown,
  computeFallback: () => string,
): string {
  if (!isDensePlainJsonArray(tools)) return computeFallback();
  const sortedToolJsons = collectSortedToolJsons(tools, sortKeysReplacer);
  if (!sortedToolJsons) return computeFallback();

  const existing = lookupCachedAnchorDigest(systemPrompt, sortedToolJsons);
  if (existing !== undefined) return existing;

  const contextJson = `{"systemPrompt":${JSON.stringify(systemPrompt)},"tools":[${sortedToolJsons.join(',')}]}`;
  const digest = createHash('sha256').update(contextJson).digest('hex');
  const record: CachedAnchorDigestRecord = { systemPrompt, sortedToolJsons, digest };
  anchorDigestLru.delete(systemPrompt);
  anchorDigestLru.set(systemPrompt, record);
  if (anchorDigestLru.size > MAX_ANCHOR_DIGEST_CACHE_ENTRIES) {
    const oldest = anchorDigestLru.keys().next().value;
    if (oldest !== undefined) anchorDigestLru.delete(oldest);
  }
  recentAnchorHolder.current = record;
  return digest;
}

export function readCachedAssistantFallbackIdentity(
  assistant: object,
  computeIdentity: () => string | undefined,
): string | undefined {
  const cached = assistantFallbackDigestCache.get(assistant);
  if (cached && matchesPlainJsonSnapshot(assistant, cached.snapshot)) {
    return cached.digest;
  }
  const snapshot = capturePlainJsonSnapshot(assistant, MAX_ELEMENT_SNAPSHOT_NODES);
  const digest = computeIdentity();
  if (snapshot && digest !== undefined) {
    assistantFallbackDigestCache.set(assistant, { snapshot, digest });
  } else {
    assistantFallbackDigestCache.delete(assistant);
  }
  return digest;
}

function equalStringArrays(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let idx = 0; idx < left.length; idx += 1) {
    if (left[idx] !== right[idx]) return false;
  }
  return true;
}
