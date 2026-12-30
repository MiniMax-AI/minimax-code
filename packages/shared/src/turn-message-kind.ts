/**
 * Turn lifecycle frames share the assistant message stream with model responses.
 *
 * Compaction and review activity markers are persisted with `role: 'assistant'`
 * so they can be upserted and rendered next to the conversation, but they are
 * runtime bookkeeping: they are not model responses, never consume a turn step
 * and never carry the turn answer.
 *
 * `review_result` is intentionally absent. The review runtime rewrites the
 * model's own final response to that kind, so it remains a model response.
 *
 * `advisor_review` is a proactive advisor review the runtime ran between two
 * steps. Its row carries a display-only `advisor_review` tool call that no
 * model made.
 */
export const TURN_LIFECYCLE_MESSAGE_KINDS = [
  'compaction_start',
  'compaction',
  'compaction_failed',
  'review_start',
  'review_failed',
  'review_aborted',
  'review_interrupted',
  'advisor_review',
] as const;

export type TurnLifecycleMessageKind = (typeof TURN_LIFECYCLE_MESSAGE_KINDS)[number];

const TURN_LIFECYCLE_MESSAGE_KIND_SET: ReadonlySet<string> = new Set(TURN_LIFECYCLE_MESSAGE_KINDS);

export function isTurnLifecycleMessageKind(
  kind: string | undefined,
): kind is TurnLifecycleMessageKind {
  return kind !== undefined && TURN_LIFECYCLE_MESSAGE_KIND_SET.has(kind);
}

/**
 * Whether a materialised assistant message is the closing frame of an abandoned
 * streaming attempt rather than a completed model response.
 *
 * `EventBridge` closes an abandoned attempt with `finish_reason: 'length'` and
 * no `usage`. Every real reply carries provider usage, even one that stopped on
 * the length limit or failed, so the pair survives serialisation and storage
 * without a new wire field.
 */
export function isAbandonedStreamClosingMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false;
  const record = message as Record<string, unknown>;
  if (record.role === 'user') return false;
  const finishReason = record.finish_reason ?? record.finishReason;
  return (
    typeof finishReason === 'string' &&
    finishReason.toLowerCase() === 'length' &&
    record.usage === undefined
  );
}
