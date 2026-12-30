import { isOrdinaryQuestionnaireResponseOrigin } from '@mavis/shared/questionnaire';

import {
  isUserAuthoredSource,
  isUserAuthoredTurnSource,
  resolveInputWakeReason,
  type AgentHostTurnProvenance,
  type AgentHostUserInput,
} from '@mavis/harness';

export { isUserAuthoredSource, isUserAuthoredTurnSource };

interface MessageQueryAuthorshipInput {
  readonly input: Pick<AgentHostUserInput, 'text'>;
  readonly provenance: Pick<AgentHostTurnProvenance, 'source'> &
    Partial<Pick<AgentHostTurnProvenance, 'sourceContext'>>;
  readonly delivery?: {
    readonly hideUserMessage?: boolean;
    readonly displayContent?: string;
  };
}

/** Resolves exact user-query authorship before execution and display diverge. */
export function resolveGenuineUserQueryText(input: MessageQueryAuthorshipInput): string {
  const userAuthored = isUserAuthoredSource(input.provenance.source);
  if (!userAuthored && input.provenance.source !== 'questionnaire') return '';
  const displayContent = input.delivery?.displayContent;
  if (typeof displayContent === 'string' && displayContent.length > 0) {
    // A task reports its result to the assigner even when it has a visible chat bubble.
    return resolveInputWakeReason(input) === 'task_report' ? '' : displayContent;
  }
  if (input.delivery?.hideUserMessage === true) return '';
  return userAuthored ? input.input.text : '';
}

/**
 * Who authored a delivered message, by its producer (source plus origin):
 * `typed` is what the person wrote, `questionnaire_answer` an AskUser answer
 * (also after a closed Turn requeued it with the `api` source), and `system`
 * everything else, including note hand-offs (`api` with a note origin),
 * assignment reports and hand-offs. Spec 12.4 keeps typed messages and
 * answers as the user's own words and nothing else.
 */
export function resolveMessageAuthorship(input: {
  readonly source: string;
  readonly origin?: unknown;
}): 'typed' | 'questionnaire_answer' | 'system' {
  const reason = resolveInputWakeReason({
    provenance: {
      source: input.source,
      ...(input.origin !== undefined ? { sourceContext: { origin: input.origin } } : {}),
    },
  });
  if (reason === 'user_answer') return 'questionnaire_answer';
  if (reason !== undefined && reason !== 'user') return 'system';
  return isUserAuthoredSource(input.source) ? 'typed' : 'system';
}

/** Identifies queued user work that must preempt an autonomous Goal continuation. */
export function hasPriorityUserQueueItem(items: readonly { readonly source: string }[]): boolean {
  return items.some(
    ({ source }) =>
      source === 'api' ||
      source === 'questionnaire' ||
      source === 'communication' ||
      source === 'code_review' ||
      source.startsWith('channel:'),
  );
}

/**
 * AskUser v2 sync wait: true when the user queued new input after `sinceMs`
 * (Desktop queues while a Turn runs by default, so such a message never
 * reaches the Turn as steering). Only user-authored sources count; machine
 * input (Goal continuation, cron, background tasks, questionnaire answers —
 * including an answer re-queued with source `api` after its Turn closed) must
 * not end the wait. Requeued user items keep their original `createdAt`, so
 * input that predates the wait is not counted twice.
 *
 * "User" is exactly isUserAuthoredSource (api, code_review, channel*), the
 * same rule that decides genuine user query text. `communication` is
 * deliberately excluded: it is another Agent's session-send, not the person
 * the question is waiting for, so it must not end their wait (decided with
 * the product owner, 2026-09-24).
 */
export function hasUserQueueInputSince(
  items: readonly {
    readonly source: string;
    readonly createdAt: number;
    readonly message: { readonly origin?: unknown };
  }[],
  sinceMs: number,
): boolean {
  return items.some((item) => item.createdAt >= sinceMs && isUserQueueInput(item));
}

/**
 * Queue input the person typed (see hasUserQueueInputSince): a user-authored
 * source that is not a questionnaire answer. The AskUser v2 async countdown
 * queue gate holds exactly these items, so both rules stay one rule.
 */
export function isUserQueueInput(item: {
  readonly source: string;
  readonly message: { readonly origin?: unknown };
}): boolean {
  return (
    isUserAuthoredSource(item.source) && !isOrdinaryQuestionnaireResponseOrigin(item.message.origin)
  );
}
