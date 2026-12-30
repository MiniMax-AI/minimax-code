import * as zlib from 'node:zlib';

export const EXTERNALIZED_TOOL_RESULT_MIN_BYTES = 16 * 1024;
export const EXTERNALIZED_PREVIEW_INLINE_BYTES = 16 * 1024;
export const EXTERNAL_TOOL_RESULT_MARKER_KEY = '__mcode_external_zst_v1';

export const TOOL_CALL_LIST_KEYS = ['tool_calls', 'toolCalls'] as const;
export const TOOL_RESULT_KEYS = [
  'toolCallResultDataJson',
  'tool_call_result_data_json',
  'toolCallResultData',
  'tool_call_result_data',
  'result',
] as const;
export const TOOL_NAME_KEYS = ['toolName', 'tool_name', 'name'] as const;
export const TOOL_ARGS_KEYS = [
  'toolCallArgsJson',
  'tool_call_args_json',
  'toolCallArgs',
  'tool_call_args',
  'input',
] as const;
export const ORIGINAL_BYTES_KEY = 'tool_call_result_original_bytes';

export interface ExternalToolResultMarker {
  readonly sha256: string;
  readonly key: (typeof TOOL_RESULT_KEYS)[number];
  readonly originalBytes: number;
  readonly structured: boolean;
}

type SyncBufferTransform = (buf: Buffer) => Buffer;

function lookupZlibTransform(name: string): SyncBufferTransform | undefined {
  const candidate: unknown = Reflect.get(zlib, name);
  return typeof candidate === 'function' ? (candidate as SyncBufferTransform) : undefined;
}

const zstdCompress = lookupZlibTransform('zstdCompressSync');
const zstdDecompress = lookupZlibTransform('zstdDecompressSync');

function isZstdFrame(compressed: Buffer): boolean {
  return (
    compressed.byteLength >= 4 &&
    compressed[0] === 0x28 &&
    compressed[1] === 0xb5 &&
    compressed[2] === 0x2f &&
    compressed[3] === 0xfd
  );
}

export function compressToolBlob(buffer: Buffer): Buffer {
  return zstdCompress ? zstdCompress(buffer) : zlib.gzipSync(buffer);
}

export function decompressToolBlob(compressed: Buffer): Buffer {
  if (isZstdFrame(compressed)) {
    if (!zstdDecompress) {
      throw new Error('Zstandard decompression is unavailable in this Node runtime');
    }
    return zstdDecompress(compressed);
  }
  return zlib.gunzipSync(compressed);
}

const CANONICAL_WEB_SEARCH_NAMES = new Set([
  'web_search',
  'matrix_web_search',
  'mcp__matrix__web_search',
  'mcp:matrix:web_search',
  'connector__matrix__web_search',
]);

const CANONICAL_WEB_FETCH_NAMES = new Set(['web', 'webfetch', 'web_fetch']);

export function normalizeCanonicalToolName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/gu, '_');
}

export function extractNestedGatewayToolName(rawArgs: unknown): string | undefined {
  let argsObj = rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      argsObj = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!isRecord(argsObj)) return undefined;
  for (const key of ['tool_name', 'tool', 'toolName'] as const) {
    const candidate = argsObj[key];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

export function isWebSearchToolName(normalized: string): boolean {
  return (
    CANONICAL_WEB_SEARCH_NAMES.has(normalized) ||
    normalized.endsWith('__web_search') ||
    normalized.endsWith(':web_search')
  );
}

function isWebFetchToolName(normalized: string): boolean {
  return (
    CANONICAL_WEB_FETCH_NAMES.has(normalized) ||
    normalized.endsWith('__web_fetch') ||
    normalized.endsWith(':web_fetch')
  );
}

export function isWebSourceToolName(normalized: string): boolean {
  return isWebSearchToolName(normalized) || isWebFetchToolName(normalized);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
}

export function parseExternalMarker(value: unknown): ExternalToolResultMarker | undefined {
  if (!isRecord(value) || !isSha256Hex(value.sha256)) return undefined;
  const key = TOOL_RESULT_KEYS.find((k) => k === value.key);
  if (!key) return undefined;
  const originalBytes =
    typeof value.originalBytes === 'number' && Number.isFinite(value.originalBytes)
      ? value.originalBytes
      : 0;
  return {
    sha256: value.sha256,
    key,
    originalBytes,
    structured: value.structured === true,
  };
}

export function decodeRestoredValue(text: string, structured: boolean): unknown {
  if (!structured) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
