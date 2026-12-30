/**
 * Shared managed-foreground / background-log trailers and their non-crossing
 * stripper for PTC child full-output recovery (`CoreBashTool`).
 *
 * Keeping the producers (`bash-task-settlement.ts`, `compute/managed-bash.ts`)
 * and the PTC full-output stripper (`bash-tool.ts`) on one definition prevents
 * format drift and ensures historical `<bash_status>` blocks printed by the
 * command itself are never swallowed.
 */

export function formatManagedBashFullOutputReceipt(taskId: string): string {
  return `[Full output: task_output with task_id=${taskId}; continue with next_offset (log file bytes).]`;
}

export function formatManagedBashFailureOutput(input: {
  readonly streamed: boolean;
  readonly sameError: boolean;
  readonly text: string;
  readonly statusText: string;
}): string {
  if (input.streamed) return `\n<bash_status>${input.statusText}</bash_status>\n`;
  return input.sameError ? input.statusText : `${input.text}\n\n${input.statusText}`;
}

const STREAMED_FAILURE_TRAILER_RE =
  /\n<bash_status>(?:Background bash (?:failed|canceled): |Background bash timed out after )(?:(?!<\/?bash_status>)[\s\S])*<\/bash_status>\n?$/u;

const UNSTREAMED_FAILURE_HEAD =
  '(?:Background bash (?:failed|canceled): |Background bash timed out after \\d+ms \\(exceeded maxRunMs\\))';

const UNSTREAMED_FAILURE_TRAILER_RE = new RegExp(
  `\\n\\n${UNSTREAMED_FAILURE_HEAD}(?:(?!\\n\\n${UNSTREAMED_FAILURE_HEAD})[\\s\\S])*$`,
  'u',
);

const FULL_OUTPUT_RECEIPT_RE = /\n\n\[Full output: task_output with task_id=[^\]]+\]/u;

export function stripManagedBashLogTrailers(
  full: string,
  suffix: string,
  options: { readonly failed: boolean },
): string {
  let cleanedFull = full;
  if (options.failed) {
    const withoutStreamed = full.replace(STREAMED_FAILURE_TRAILER_RE, '');
    cleanedFull =
      withoutStreamed !== full ? withoutStreamed : full.replace(UNSTREAMED_FAILURE_TRAILER_RE, '');
  }
  const cleanedSuffix = suffix.replace(FULL_OUTPUT_RECEIPT_RE, '');
  return `${cleanedFull}${cleanedSuffix}`;
}
