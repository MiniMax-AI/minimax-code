/**
 * Pure wire and storage-preview projection for persisted tool results.
 *
 * Placed in `service/session-system/messages/repo/blob-store/` and exported via
 * `service/session-system/index.ts` so Application and Service layers share one
 * single implementation with identical truncation, `read` deduplication, JSON
 * array thresholds, and `<ptc_error>` tail preservation.
 */

import {
  extractNestedGatewayToolName,
  isWebSearchToolName,
  normalizeCanonicalToolName,
  ORIGINAL_BYTES_KEY as WIRE_TOOL_RESULT_ORIGINAL_BYTES_KEY,
  TOOL_ARGS_KEYS,
  TOOL_CALL_LIST_KEYS,
  TOOL_NAME_KEYS,
  TOOL_RESULT_KEYS,
} from './codec.js';

const WIRE_TOOL_RESULT_PROJECTION_MIN_LENGTH = 4 * 1024;
const TEXT_FILE_MARKER = 'textFile';

const RAW_JSON_KEYS = ['raw_json', 'rawJson'] as const;
const CAMEL_ORIGINAL_BYTES_KEY = 'toolCallResultOriginalBytes';

/**
 * Interactive cards whose full JSON structure drives dedicated UI renderers.
 * Web-search tools (`web_search`, `matrix_web_search`, `*__web_search`, `*:web_search`)
 * share `isWebSearchToolName` from `./codec.js` with `source-projection.ts`.
 */
const NON_TRUNCATABLE_INTERACTIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'ask_user',
  'todowrite',
  'plan',
  'wrap_up',
  'request_plugin',
  'website_deploy',
  'miniapp',
  'extension',
  'model_access_extension',
  'space_delete',
  'memory_summary_write',
]);

const EMBEDDED_JSON_PASSTHROUGH_MIN_BYTES = 16 * 1024;
const PTC_ERROR_BLOCK_PATTERN = /<ptc_error\b[^>]*>[\s\S]*?<\/ptc_error>/u;

type ReadonlyRecord = Readonly<Record<string, unknown>>;

/**
 * Unwraps gateway tool invocations (`mcp_invoke`, `matrix_mcp` -> `args.tool_name` /
 * `args.tool` / `args.toolName`) so structured-tool exemptions apply identically
 * whether called directly or through an on-demand gateway.
 */
export function resolveProjectedToolName(rawToolName: unknown, rawArgs?: unknown): string {
  if (typeof rawToolName !== 'string') return '';
  const trimmed = rawToolName.trim();
  const normalized = normalizeCanonicalToolName(trimmed);
  if (normalized !== 'mcp_invoke' && normalized !== 'matrix_mcp') return trimmed;
  return extractNestedGatewayToolName(rawArgs) ?? trimmed;
}

/**
 * Selects the canonical tool name and arguments from a wire or persisted tool-call record
 * and unwraps gateway calls (`mcp_invoke`, `matrix_mcp`) identically across storage and wire.
 */
export function resolveToolCallProjectedName(toolCall: ReadonlyRecord): string {
  const rawName = TOOL_NAME_KEYS.map((key) => toolCall[key]).find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  const rawArgs = TOOL_ARGS_KEYS.map((key) => toolCall[key]).find(
    (value) => value !== undefined && value !== null,
  );
  return resolveProjectedToolName(rawName, rawArgs);
}

function isInlineTruncatableToolName(toolName: unknown): toolName is string {
  if (typeof toolName !== 'string') return false;
  const normalized = normalizeCanonicalToolName(toolName);
  if (!normalized) return false;
  return (
    !NON_TRUNCATABLE_INTERACTIVE_TOOL_NAMES.has(normalized) && !isWebSearchToolName(normalized)
  );
}

export function slimToolResultForWire<T>(value: T): T {
  if (typeof value === 'string') return slimSerializedToolResult(value) as T;
  if (!isRecord(value)) return value;
  return (withoutTextFileContent(value) ?? value) as T;
}

export function toolResultInlineBytes(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const bytes = Math.floor(value);
  return bytes > 0 ? bytes : undefined;
}

interface WireToolResult<T> {
  readonly value: T;
  readonly originalBytes?: number;
}

export function projectToolResultForWire<T>(
  value: T,
  toolName: unknown,
  inlineBytes: number | undefined,
): WireToolResult<T> {
  const slimmed = slimToolResultForWire(value);
  if (inlineBytes === undefined) return { value: slimmed };
  if (!isInlineTruncatableToolName(toolName)) {
    return { value: slimmed };
  }
  const truncated = truncateToolResult(slimmed, inlineBytes);
  if (truncated === undefined) return { value: slimmed };
  const originalBytes =
    slimmed === value && truncated.slimmedBytes !== undefined
      ? truncated.slimmedBytes
      : serializedBytes(value);
  return { value: truncated.value as T, originalBytes };
}

export function slimMessageToolResultsForWire<T extends ReadonlyRecord>(
  message: T,
  inlineBytes?: number,
): T {
  const projected =
    mapToolCallLists(message, (toolCall) => projectToolCallResults(toolCall, inlineBytes)) ??
    message;
  return inlineBytes === undefined ? projected : stripMessageRawJson(projected);
}

export function stripRawJsonToolResultsForWire(rawJson: string | undefined): string | undefined {
  if (!rawJson || rawJson.length < WIRE_TOOL_RESULT_PROJECTION_MIN_LENGTH) return rawJson;
  const parsed = parseJson(rawJson);
  if (!isRecord(parsed)) return rawJson;
  const stripped = mapToolCallLists(parsed, withoutToolCallResults);
  return stripped ? JSON.stringify(stripped) : rawJson;
}

export function slimStreamResponseForWire(raw: string, inlineBytes?: number): string {
  if (!mayProjectStreamResponse(raw, inlineBytes)) return raw;
  const response = parseJson(raw);
  if (!isRecord(response)) return raw;
  let changed = false;
  const projected: Record<string, unknown> = { ...response };
  for (const field of ['agent_message', 'agent_message_chunk'] as const) {
    const message = response[field];
    if (!isRecord(message)) continue;
    const slimmed = slimMessageToolResultsForWire(message, inlineBytes);
    if (slimmed === message) continue;
    projected[field] = slimmed;
    changed = true;
  }
  return changed ? JSON.stringify(projected) : raw;
}

function mayProjectStreamResponse(raw: string, inlineBytes: number | undefined): boolean {
  if (raw.includes(TEXT_FILE_MARKER)) return true;
  if (inlineBytes === undefined) return false;
  return raw.length >= WIRE_TOOL_RESULT_PROJECTION_MIN_LENGTH || raw.length * 3 > inlineBytes;
}

function slimSerializedToolResult(value: string): string {
  if (!value.includes(TEXT_FILE_MARKER)) return value;
  const parsed = parseJson(value);
  if (!isRecord(parsed)) return value;
  const slimmed = withoutTextFileContent(parsed);
  return slimmed ? JSON.stringify(slimmed) : value;
}

function withoutTextFileContent(result: ReadonlyRecord): ReadonlyRecord | undefined {
  const details = result.details;
  if (!isRecord(details)) return undefined;
  const textFile = details.textFile;
  if (!isRecord(textFile) || typeof textFile.content !== 'string') return undefined;
  const metadata: Record<string, unknown> = { ...textFile };
  delete metadata.content;
  return { ...result, details: { ...details, textFile: metadata } };
}

function readExistingOriginalBytes(toolCall: ReadonlyRecord): number | undefined {
  const raw = toolCall[WIRE_TOOL_RESULT_ORIGINAL_BYTES_KEY] ?? toolCall[CAMEL_ORIGINAL_BYTES_KEY];
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const int = Math.floor(raw);
  return int > 0 ? int : undefined;
}

function projectToolCallResults(
  toolCall: ReadonlyRecord,
  inlineBytes: number | undefined,
): ReadonlyRecord | undefined {
  const toolName = resolveToolCallProjectedName(toolCall);
  const preExistingBytes = readExistingOriginalBytes(toolCall);
  let projected: Record<string, unknown> | undefined;
  for (const key of TOOL_RESULT_KEYS) {
    if (!(key in toolCall)) continue;
    const result = projectToolResultForWire(toolCall[key], toolName, inlineBytes);
    if (result.value === toolCall[key]) continue;
    projected ??= { ...toolCall };
    projected[key] = result.value;
    const effectiveBytes =
      preExistingBytes !== undefined
        ? Math.max(preExistingBytes, result.originalBytes ?? 0)
        : result.originalBytes;
    if (
      effectiveBytes !== undefined &&
      projected[WIRE_TOOL_RESULT_ORIGINAL_BYTES_KEY] === undefined
    ) {
      projected[WIRE_TOOL_RESULT_ORIGINAL_BYTES_KEY] = effectiveBytes;
    }
  }
  return projected;
}

function stripMessageRawJson<T extends ReadonlyRecord>(message: T): T {
  let projected: Record<string, unknown> | undefined;
  for (const key of RAW_JSON_KEYS) {
    const rawJson = message[key];
    if (typeof rawJson !== 'string') continue;
    const stripped = stripRawJsonToolResultsForWire(rawJson);
    if (stripped === rawJson) continue;
    projected ??= { ...message };
    projected[key] = stripped;
  }
  return (projected as T | undefined) ?? message;
}

function truncateToolResult(
  value: unknown,
  inlineBytes: number,
): { readonly value: unknown; readonly slimmedBytes?: number } | undefined {
  const keep = Math.floor(inlineBytes / 2);
  if (typeof value === 'string') {
    const slimmedBytes = Buffer.byteLength(value, 'utf8');
    if (slimmedBytes <= inlineBytes) return undefined;
    const truncated = truncateSerializedResult(value, keep, inlineBytes);
    return truncated === undefined ? undefined : { value: truncated, slimmedBytes };
  }
  if (!isRecord(value)) return undefined;
  const slimmedBytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (slimmedBytes <= inlineBytes) return undefined;
  const truncated = truncateStructuredResult(value, keep, inlineBytes);
  return truncated === undefined ? undefined : { value: truncated, slimmedBytes };
}

function truncateSerializedResult(
  value: string,
  keep: number,
  inlineBytes: number,
): string | undefined {
  const parsed = parseJson(value);
  if (parsed === undefined) {
    return value.length > keep ? truncateTextPreservingErrorBlock(value, keep) : undefined;
  }
  if (Array.isArray(parsed)) {
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes <= Math.max(inlineBytes * 4, EMBEDDED_JSON_PASSTHROUGH_MIN_BYTES)) return undefined;
    return value.length > keep ? truncateChars(value, keep) : undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const truncated = truncateStructuredResult(parsed, keep, inlineBytes);
  return truncated ? JSON.stringify(truncated) : undefined;
}

const TRUNCATABLE_RESULT_STRING_FIELDS = ['output', 'stdout', 'stderr'] as const;

/**
 * Truncates `content[].text` and top-level `output`/`stdout`/`stderr` under one
 * shared `keep` character budget so mixed payloads (e.g. both `content` and
 * `stdout`) never leak unbounded top-level fields.
 */
function truncateStructuredResult(
  result: ReadonlyRecord,
  keep: number,
  inlineBytes: number,
): ReadonlyRecord | undefined {
  let remaining = keep;
  let changed = false;
  let next: Record<string, unknown> | undefined;

  if (Array.isArray(result.content)) {
    const contentOut = truncateContentItems(result.content, remaining, inlineBytes);
    remaining = contentOut.remaining;
    if (contentOut.changed) {
      next = { ...result, content: contentOut.items };
      changed = true;
    }
  }

  for (const field of TRUNCATABLE_RESULT_STRING_FIELDS) {
    const val = result[field];
    if (typeof val !== 'string' || isSmallPassthroughEmbeddedJson(val, inlineBytes)) continue;
    if (val.length <= remaining) {
      remaining -= val.length;
      continue;
    }
    next ??= { ...result };
    next[field] = truncateTextPreservingErrorBlock(val, remaining);
    remaining = 0;
    changed = true;
  }

  return changed ? next : undefined;
}

function truncateContentItems(
  content: readonly unknown[],
  initialRemaining: number,
  inlineBytes: number,
): { readonly items: unknown[]; readonly remaining: number; readonly changed: boolean } {
  let remaining = initialRemaining;
  let changed = false;
  const items = content.map((item: unknown) => {
    if (!isRecord(item) || item.type !== 'text' || typeof item.text !== 'string') return item;
    if (isSmallPassthroughEmbeddedJson(item.text, inlineBytes)) return item;
    if (item.text.length <= remaining) {
      remaining -= item.text.length;
      return item;
    }
    const text = truncateTextPreservingErrorBlock(item.text, remaining);
    remaining = 0;
    changed = true;
    return { ...item, text };
  });
  return { items, remaining, changed };
}

/**
 * Preserves trailing `<ptc_error>...</ptc_error>` blocks when truncating failed
 * `run_code` outputs that logged heavily to console before throwing.
 */
function truncateTextPreservingErrorBlock(value: string, keep: number): string {
  if (keep <= 0) return '';
  if (value.length <= keep) return value;
  const errorMatch = PTC_ERROR_BLOCK_PATTERN.exec(value);
  if (!errorMatch) return truncateChars(value, keep);
  const errorBlock = errorMatch[0];
  const errorEnd = errorMatch.index + errorBlock.length;
  if (errorEnd <= keep) return truncateChars(value, keep);
  if (errorBlock.length >= keep) return truncateChars(errorBlock, keep);
  return stitchAroundErrorBlock(
    value.slice(0, errorMatch.index),
    errorBlock,
    value.slice(errorEnd).trimStart(),
    keep - errorBlock.length,
  );
}

function stitchAroundErrorBlock(
  before: string,
  errorBlock: string,
  after: string,
  remaining: number,
): string {
  if (after.length === 0 || remaining < 8) {
    const headBudget = Math.max(0, remaining - 1);
    return headBudget > 0 ? `${truncateChars(before, headBudget)}\n${errorBlock}` : errorBlock;
  }
  if (before.length === 0) {
    const tailBudget = Math.max(0, remaining - 1);
    return `${errorBlock}\n${truncateChars(after, tailBudget)}`;
  }
  const usable = Math.max(0, remaining - 2);
  const headBudget = Math.min(before.length, Math.max(1, Math.floor(usable * 0.7)));
  const tailBudget = Math.max(0, usable - headBudget);
  const headPart = truncateChars(before, headBudget);
  return tailBudget > 0
    ? `${headPart}\n${errorBlock}\n${truncateChars(after, tailBudget)}`
    : `${headPart}\n${errorBlock}`;
}

function isSmallPassthroughEmbeddedJson(value: string, inlineBytes: number): boolean {
  const maxBytes = Math.max(inlineBytes * 4, EMBEDDED_JSON_PASSTHROUGH_MIN_BYTES);
  if (Buffer.byteLength(value, 'utf8') > maxBytes) return false;
  return isEmbeddedJson(value);
}

function isEmbeddedJson(value: string): boolean {
  const first = /\S/u.exec(value)?.[0];
  if (first !== '{' && first !== '[') return false;
  const parsed = parseJson(value);
  return typeof parsed === 'object' && parsed !== null;
}

function truncateChars(value: string, keep: number): string {
  if (keep <= 0) return '';
  const end = isHighSurrogate(value.charCodeAt(keep - 1)) ? keep - 1 : keep;
  return value.slice(0, end);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function serializedBytes(value: unknown): number {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  return Buffer.byteLength(serialized ?? '', 'utf8');
}

function withoutToolCallResults(toolCall: ReadonlyRecord): ReadonlyRecord | undefined {
  if (!TOOL_RESULT_KEYS.some((key) => key in toolCall)) return undefined;
  const projected: Record<string, unknown> = { ...toolCall };
  for (const key of TOOL_RESULT_KEYS) delete projected[key];
  return projected;
}

function mapToolCallLists<T extends ReadonlyRecord>(
  message: T,
  project: (toolCall: ReadonlyRecord) => ReadonlyRecord | undefined,
): T | undefined {
  let projected: Record<string, unknown> | undefined;
  for (const listKey of TOOL_CALL_LIST_KEYS) {
    const toolCalls = message[listKey];
    if (!Array.isArray(toolCalls)) continue;
    let changed = false;
    const next = toolCalls.map((toolCall: unknown) => {
      if (!isRecord(toolCall)) return toolCall;
      const result = project(toolCall);
      if (!result) return toolCall;
      changed = true;
      return result;
    });
    if (!changed) continue;
    projected ??= { ...message };
    projected[listKey] = next;
  }
  return projected as T | undefined;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is ReadonlyRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
