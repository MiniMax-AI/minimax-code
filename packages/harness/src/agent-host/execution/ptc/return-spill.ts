/**
 * run_code return values larger than the outer result (64 KiB,
 * PTC_LIMITS.maxOuterResultBytes) are shortened in the result
 * (structured-return.ts: long strings first, keys and structure kept where
 * they fit; otherwise the beginning) and are saved whole as a Session
 * tool-output artifact, so the model can read the
 * rest instead of rerunning the program (its children already ran and may
 * have written). Child results are not cut to the model caps (agent-tools
 * isPtcChildCall), so the return value is the one place left that is cut.
 *
 * The artifact goes where the tool output budget puts externalized results:
 * the Session's reports/tool-outputs directory, written by the same
 * ToolOutputArtifactRepository (turn-system/persistence). That directory is a
 * Session read grant (runner/policy/session-readable-grants.ts, kind
 * 'tool-outputs'), so reading it back needs no extra approval, and it is
 * removed with the Session. No platform I/O here: production composition
 * passes the writer down to run_code (PtcRunCodeToolOptions.writeReturnArtifact).
 */

import type { PtcReturnPathCount, PtcReturnShortenReport } from './structured-return.js';

/** Same fields as ToolOutputArtifactRepository.write takes and returns. */
export type PtcReturnArtifactWriter = (input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly text: string;
  readonly originalBytes: number;
  readonly sensitive: boolean;
}) => Promise<{
  readonly reference: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}>;

export type PtcReturnSpill =
  | {
      readonly path: string;
      /** The repository stored chunked JSONL because a line exceeds the read line cap. */
      readonly chunked: boolean;
    }
  | { readonly error: string };

/** Bytes kept free for the truncation note; a longer note lists fewer paths. */
export const PTC_RETURN_NOTICE_RESERVE_BYTES = 1024;

/** Paths listed per kind in the note, each at most this many characters. */
const NOTICE_PATHS = 3;
const NOTICE_PATH_CHARS = 120;

/**
 * Saves the whole return value. The return JSON is a single line; it is
 * written indented so the read tool, which pages by lines, can continue it
 * with offset. A write failure is reported, never thrown: the truncated
 * result is still delivered.
 */
export async function spillPtcReturnValue(
  call: { readonly sessionId: string; readonly turnId: string; readonly toolCallId?: string },
  valueJson: string,
  write: PtcReturnArtifactWriter,
): Promise<PtcReturnSpill> {
  let text = valueJson;
  try {
    text = JSON.stringify(JSON.parse(valueJson), null, 2);
  } catch {
    // Not parseable here: save the exact text instead.
  }
  try {
    const artifact = await write({
      sessionId: call.sessionId,
      turnId: call.turnId,
      toolCallId: call.toolCallId ?? 'unknown',
      toolName: 'run_code',
      text,
      originalBytes: utf8Bytes(text),
      sensitive: false,
    });
    return {
      path: artifact.reference,
      chunked: artifact.metadata?.read_format === 'chunked_jsonl_v1',
    };
  } catch (error) {
    const code = (error as { readonly code?: unknown } | undefined)?.code;
    return { error: typeof code === 'string' ? code : 'write_failed' };
  }
}

/**
 * Note after a shortened return value; says what was cut and where the rest
 * is, or that it is unavailable. Without a structured report (the value kept
 * only its beginning) the wording is the one used before structured
 * shortening. A structured note stays within PTC_RETURN_NOTICE_RESERVE_BYTES
 * by listing fewer paths.
 */
export function ptcReturnTruncationNotice(
  shownBytes: number,
  totalBytes: number,
  spill: PtcReturnSpill | undefined,
  report?: PtcReturnShortenReport,
): string {
  const head = `[run_code result truncated: showing ${shownBytes} of ${totalBytes} bytes.`;
  if (!report || report.mode === 'head') return `${head}${spillTail(spill)}]`;
  let notice = '';
  for (let paths = NOTICE_PATHS; paths >= 0; paths--) {
    notice = `${head} ${structuredSummary(report, paths)}${spillTail(spill)}]`;
    if (utf8Bytes(notice) <= PTC_RETURN_NOTICE_RESERVE_BYTES) break;
  }
  return notice;
}

function spillTail(spill: PtcReturnSpill | undefined): string {
  if (spill && 'path' in spill) {
    // Same wording as the tool output budget's receipt for a chunked artifact.
    const chunked = spill.chunked
      ? " Artifact format: chunked JSONL; concatenate each chunk row's text field in index order."
      : '';
    return ` The full return value is saved as indented JSON at ${spill.path}; read it with the read tool and continue with offset, or return a smaller value.${chunked}`;
  }
  const lost = spill
    ? ` The full return value could not be saved (${spill.error}) and is unavailable.`
    : '';
  return ` Return a smaller value or aggregate inside the code.${lost}`;
}

/** What a structured shortening kept and cut, in the order the proposal fixes. */
function structuredSummary(report: PtcReturnShortenReport, paths: number): string {
  const at = (list: readonly PtcReturnPathCount[]) =>
    paths > 0 && list.length > 0
      ? ` (at ${list
          .slice(0, paths)
          .map((entry) => noticePath(entry.path))
          .join(', ')})`
      : '';
  const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);
  const parts = [
    report.omittedKeys > 0 || report.collapsedValues > 0
      ? 'Some keys or nested values are omitted, as marked.'
      : 'Every key and the structure are kept.',
  ];
  if (report.cutStrings > 0) {
    parts.push(
      `${report.cutStrings} long ${plural(report.cutStrings, 'string keeps only its', 'strings keep only their')} start and end, ${plural(report.cutStrings, 'marked', 'each marked')} "…[N chars cut]…"${at(report.cutStringPaths)}.`,
    );
  }
  if (report.embeddedJson > 0) {
    parts.push(
      `JSON text inside ${report.embeddedJson} ${plural(report.embeddedJson, 'string is', 'strings is')} shown parsed and compacted.`,
    );
  }
  if (report.omittedItems > 0) {
    parts.push(
      `${report.omittedItems} array ${plural(report.omittedItems, 'item is', 'items are')} omitted, marked "…[N items omitted: index a–b]…"${at(report.omittedItemPaths)}.`,
    );
  }
  if (report.omittedKeys > 0) {
    parts.push(
      `${report.omittedKeys} object ${plural(report.omittedKeys, 'key is', 'keys are')} omitted, marked by a "…" key${at(report.omittedKeyPaths)}.`,
    );
  }
  if (report.collapsedValues > 0) {
    parts.push(
      `${report.collapsedValues} nested ${plural(report.collapsedValues, 'value is', 'values are')} replaced by "[object with N keys]" or "[array of N items]"${at(report.collapsedPaths)}.`,
    );
  }
  return parts.join(' ');
}

function noticePath(path: string): string {
  if (path.length <= NOTICE_PATH_CHARS) return path;
  let end = NOTICE_PATH_CHARS - 1;
  const code = path.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${path.slice(0, end)}…`;
}

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Keeps the beginning of `value` within `maximumBytes`, never splitting a character. */
export function truncateUtf8(value: string, maximumBytes: number): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= maximumBytes) return value;
  return new TextDecoder().decode(bytes.slice(0, Math.max(0, maximumBytes)), { stream: true });
}
