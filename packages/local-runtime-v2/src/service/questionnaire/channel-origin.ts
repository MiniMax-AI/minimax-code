/**
 * IM reply-target comparison for questionnaire answer routing.
 *
 * Holds no credential, no sender identity and no message content. The channel
 * layer keeps its own reply-target key for its in-memory entry bookkeeping; this
 * module only answers "are these two the same chat", which the answer delivery
 * path needs in process. The persisted lookup applies the same rules in SQL —
 * see `ORIGIN_CHANNEL_TARGET_MATCH_SQL` in
 * `infra/legacy-db/questionnaire-request-queries.ts`.
 */
import type { QuestionnaireReplyTarget } from '../../infra/legacy-db/questionnaire-contracts.js';

export type { QuestionnaireReplyTarget };

/**
 * Blank and absent thread ids are the parent chat, and surrounding whitespace is
 * not part of a thread id.
 *
 * This is the in-process form of the ONE reply-target rule. The same
 * normalization runs in the channel layer's `questionnaireReplyTargetOf` /
 * `questionnaireReplyTargetKey` (the in-memory entry bookkeeping) and in SQL for
 * the persisted lookup (`ORIGIN_CHANNEL_TARGET_MATCH_SQL`, which additionally
 * applies the row codec's string-only rule), so none of them can disagree about
 * whether two asks share a reply target.
 */
function normalizedThreadId(threadId: string | undefined): string | undefined {
  const trimmed = threadId?.trim();
  return trimmed || undefined;
}

/** Same reply target: same platform, client, chat and thread. */
export function isSameQuestionnaireReplyTarget(
  left: QuestionnaireReplyTarget,
  right: QuestionnaireReplyTarget,
): boolean {
  return (
    left.platform === right.platform &&
    left.clientName === right.clientName &&
    left.chatId === right.chatId &&
    normalizedThreadId(left.threadId) === normalizedThreadId(right.threadId)
  );
}
