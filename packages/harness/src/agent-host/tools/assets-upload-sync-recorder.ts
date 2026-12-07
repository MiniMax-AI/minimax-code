import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';

import type { LocalToolResultHistoryFinalizerInput } from '../execution/contracts.js';

/** One successful `space_upload` ToolResult. */
interface AssetsUploadSyncRecord {
  readonly sessionId: string;
  readonly path: string;
  readonly nodeId: string;
  readonly sha256: string;
  readonly drivePath?: string;
}

export interface AssetsUploadSyncRecorderOptions {
  readonly record: (input: AssetsUploadSyncRecord) => Promise<unknown>;
  readonly logger?: PiTurnRunnerLogger;
}

/** Runs beside the History finalizer; it only reads the ToolResult and never changes it. */
export type AssetsUploadSyncRecorder = (
  input: LocalToolResultHistoryFinalizerInput,
  signal: AbortSignal,
) => Promise<void>;

const SPACE_UPLOAD_TOOL_NAME = 'space_upload';
const MCP_INVOKE_TOOL_NAME = 'mcp_invoke';

/**
 * Records the local file -> Space file mapping of every `space_upload` the Agent ran (directly or
 * through `mcp_invoke`), so the Working folder can show its cloud sync state. Failures are logged
 * only.
 */
export function createAssetsUploadSyncRecorder(
  options: AssetsUploadSyncRecorderOptions,
): AssetsUploadSyncRecorder {
  return async (input, signal) => {
    if (!isSpaceUploadCall(input.toolContext)) return;
    const uploads = parseAssetsUploadOutputs(readResultText(input.toolContext.result.content));
    for (const upload of uploads) {
      if (signal.aborted) return;
      try {
        await options.record({ sessionId: input.sessionId, ...upload });
        log(options.logger, 'info', input, { outcome: 'recorded' });
      } catch (error) {
        log(options.logger, 'warn', input, { outcome: 'failed', reason: safeErrorReason(error) });
      }
    }
  };
}

interface AssetsUploadOutputFacts {
  readonly path: string;
  readonly nodeId: string;
  readonly sha256: string;
  readonly drivePath?: string;
}

/**
 * @internal Exported only for focused parser tests; production goes through the recorder.
 *
 * Finds the `space_upload` result objects in the ToolResult text. Only objects that start a line
 * are tried, and only ones with `node.node_id`, `source_path` and `sha256` count, so a failure
 * result (or a truncated object) is ignored.
 */
export function parseAssetsUploadOutputs(text: string): AssetsUploadOutputFacts[] {
  if (!text.includes('"source_path"') || !text.includes('"sha256"')) return [];
  const uploads: AssetsUploadOutputFacts[] = [];
  let from = 0;
  while (from < text.length) {
    const start = nextLineStartBrace(text, from);
    if (start < 0) break;
    const end = matchingBrace(text, start);
    if (end < 0) {
      from = start + 1;
      continue;
    }
    const upload = readUploadOutput(text.slice(start, end + 1));
    if (upload) uploads.push(upload);
    from = upload ? end + 1 : start + 1;
  }
  return uploads;
}

function isSpaceUploadCall(toolContext: LocalToolResultHistoryFinalizerInput['toolContext']): boolean {
  const name = toolContext.toolCall.name;
  if (name === SPACE_UPLOAD_TOOL_NAME) return true;
  return (
    name === MCP_INVOKE_TOOL_NAME && readRecord(toolContext.args)?.tool_name === SPACE_UPLOAD_TOOL_NAME
  );
}

function nextLineStartBrace(text: string, from: number): number {
  for (let index = text.indexOf('{', from); index >= 0; index = text.indexOf('{', index + 1)) {
    if (index === 0 || text[index - 1] === '\n') return index;
  }
  return -1;
}

/** Index of the `}` closing the object at `start`, honoring JSON strings; -1 when unbalanced. */
function matchingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function readUploadOutput(candidate: string): AssetsUploadOutputFacts | undefined {
  let value: unknown;
  try {
    value = JSON.parse(candidate);
  } catch {
    return undefined;
  }
  const output = readRecord(value);
  const node = readRecord(output?.node);
  const nodeId = readString(node?.node_id);
  const path = readString(output?.source_path);
  const sha256 = readString(output?.sha256);
  if (!nodeId || !path || !sha256) return undefined;
  const drivePath = readString(node?.path);
  return { path, nodeId, sha256, ...(drivePath ? { drivePath } : {}) };
}

function readResultText(content: readonly unknown[]): string {
  return content
    .map((part) => readRecord(part))
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part?.text as string)
    .join('\n');
}

function log(
  logger: PiTurnRunnerLogger | undefined,
  level: 'info' | 'warn',
  input: LocalToolResultHistoryFinalizerInput,
  decision: { readonly outcome: 'recorded' | 'failed'; readonly reason?: string },
): void {
  try {
    logger?.[level]?.(
      {
        event: 'assets_upload_sync_record',
        session_id: input.sessionId,
        turn_id: input.turnId,
        tool_call_id: input.toolContext.toolCall.id,
        outcome: decision.outcome,
        ...(decision.reason ? { reason: decision.reason } : {}),
      },
      '[local-runtime-v2] assets upload sync record',
    );
  } catch {
    // Diagnostics must never affect the ToolResult.
  }
}

function safeErrorReason(error: unknown): string {
  const record = readRecord(error);
  if (typeof record?.reason === 'string' && record.reason.trim()) return record.reason.trim();
  if (typeof record?.code === 'string' && record.code.trim()) return record.code.trim();
  return error instanceof Error && error.name.trim() ? error.name.trim() : 'unknown_error';
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}
