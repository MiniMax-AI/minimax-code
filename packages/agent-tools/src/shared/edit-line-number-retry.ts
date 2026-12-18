/**
 * edit-line-number-retry.ts — failure-only normalization bridging read's
 * line-numbered output (①) and pi edit's exact-match contract.
 *
 * Why (Codex Review !4027 P1): read output now prefixes every line with
 * `     N→`. A model that copies such a line verbatim into `edit.oldText`
 * used to get "oldText not found" with no recovery path, breaking the core
 * read→edit loop. This wrapper retries a failed pi edit exactly once with
 * the prefixes stripped — but only when EVERY non-empty line of the block
 * is prefix-shaped, and never on the first attempt, so files whose real
 * content looks line-numbered stay exactly editable.
 */

import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';

import { stripLineNumberPrefixesFromBlock } from './read-postprocess.js';

interface EditReplacement {
  oldText: string;
  newText: string;
}

interface EditInputShape {
  path: string;
  edits: EditReplacement[];
  replacedCount?: number;
}

function isStorageExhausted(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, errno } = error as NodeJS.ErrnoException;
  return (
    code === 'EDQUOT' ||
    code === 'ENOSPC' ||
    (code === 'Unknown system error -122' && errno === -122)
  );
}

/**
 * Matches pi's single-edit not-found error (`getNotFoundError` in
 * `third_party/pi-mono/packages/coding-agent/src/core/tools/edit-diff.ts`).
 * Duplicate matches, no-op replacements, missing-file errors, and write errors
 * must surface directly without triggering a stripped retry.
 */
function isSingleEditNotFoundError(error: unknown, path: string): boolean {
  return (
    error instanceof Error && error.message.startsWith(`Could not find the exact text in ${path}. `)
  );
}

/**
 * Strip read line-number prefixes from a single-edit replacement when
 * `oldText` matches `addLineNumbers`'s output format. Returns null when
 * `oldText` is not line-numbered (numbering `newText` alone never triggers
 * a retry). When `oldText` qualifies, `newText` is stripped only if it also
 * matches `addLineNumbers` format; plain replacement text (such as TSV rows
 * starting with numeric IDs) is preserved verbatim.
 */
export function normalizeEditsForLineNumberRetry(
  edits: readonly EditReplacement[],
): EditReplacement[] | null {
  const [edit] = edits;
  if (!edit || edits.length !== 1) return null;
  const oldText = stripLineNumberPrefixesFromBlock(edit.oldText);
  if (!oldText) return null;
  const newText = stripLineNumberPrefixesFromBlock(edit.newText) ?? edit.newText;
  return [{ oldText, newText }];
}

/**
 * Execute a pi edit; on single-edit exact-match failure, retry once with
 * line-number prefixes stripped from the edit block. Full-file `replace_all`
 * edits (`replacedCount !== undefined`) and non-mismatch errors (duplicate
 * matches, write errors, storage exhaustion) are never retried. The retry
 * result carries `details.line_number_prefixes_stripped: true` for
 * observability. If the retry fails too (or nothing was normalizable), the
 * ORIGINAL error is rethrown — the model should see the failure for the text
 * it actually sent. Storage exhaustion is the exception: never hide it behind
 * an earlier text mismatch, since line-number normalization cannot fix it.
 */
export async function executeEditWithLineNumberRetry(
  tool: AgentTool,
  input: EditInputShape,
  signal?: AbortSignal,
): Promise<AgentToolResult<Record<string, unknown>>> {
  try {
    return await tool.execute('', input, signal);
  } catch (originalError) {
    if (
      signal?.aborted ||
      isStorageExhausted(originalError) ||
      input.replacedCount !== undefined ||
      !isSingleEditNotFoundError(originalError, input.path)
    ) {
      throw originalError;
    }
    const normalized = Array.isArray(input.edits)
      ? normalizeEditsForLineNumberRetry(input.edits)
      : null;
    if (!normalized) throw originalError;
    try {
      const res = await tool.execute('', { ...input, edits: normalized }, signal);
      return {
        ...res,
        details: {
          ...((res.details ?? {}) as Record<string, unknown>),
          line_number_prefixes_stripped: true,
        },
      };
    } catch (retryError) {
      if (isStorageExhausted(retryError)) throw retryError;
      throw originalError;
    }
  }
}
