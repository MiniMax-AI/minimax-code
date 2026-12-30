import { cloneIslandPlainJson, ISLAND_LIMITS } from '@mavis/shared/plugin-extension';
import type { Json } from '@mavis/shared/plugin-extension';

import type { SpawnedAgentAnswer, UiMessageAnswer } from '../contracts.js';

/** Prefix of every refusal reason the permission gate gives the model (policy, hook, user). */
export const DENIED_PREFIX = 'Permission denied';

/**
 * Upper bound of `turn.complete.answer`, in UTF-8 bytes.
 * @internal Exported only for focused tests.
 */
export const TURN_COMPLETE_ANSWER_MAX_BYTES = 32 * 1024;

type AnswerReason = NonNullable<SpawnedAgentAnswer['reason']>;

/**
 * Cut at a character boundary, so the event stays valid text whatever the answer holds.
 * @internal Exported only for focused tests.
 */
export function truncateAnswer(text: string): {
  readonly answer: string;
  readonly answerTruncated?: true;
} {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= TURN_COMPLETE_ANSWER_MAX_BYTES) return { answer: text };
  let end = TURN_COMPLETE_ANSWER_MAX_BYTES;
  // A byte `10xxxxxx` continues a character started earlier.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { answer: bytes.subarray(0, end).toString('utf8'), answerTruncated: true };
}

/** How a terminal task row ended, as `turn.complete.reason`. */
export function reasonOf(
  task: {
    readonly status: string;
    readonly lastError?: { readonly code?: string; readonly message?: string };
  },
  finalText?: string,
): AnswerReason {
  if (task.status === 'succeeded') return 'answer';
  if (task.status === 'canceled') return 'aborted';
  const { code = '', message = '' } = task.lastError ?? {};
  const refused =
    /PERMISSION|DENIED/u.test(code) ||
    message.startsWith(DENIED_PREFIX) ||
    finalText?.startsWith(DENIED_PREFIX) === true;
  return refused ? 'refusal' : 'error';
}

const TURN_STATUS_REASONS: Readonly<Record<string, AnswerReason>> = {
  completed: 'answer',
  aborted: 'aborted',
  error: 'error',
};

/** What only the spawning plugin receives; without a read reason, the turn's status says it. */
export function answerFields(
  owned: SpawnedAgentAnswer,
  turnStatus: Json | undefined,
): Readonly<Record<string, Json>> {
  return {
    ...(owned.answer === undefined ? {} : truncateAnswer(owned.answer)),
    reason: owned.reason ?? TURN_STATUS_REASONS[String(turnStatus)] ?? 'error',
  };
}

/**
 * What a `ui.message` hook answered, judged in the realm that ran it: nothing (no `props`) for
 * `undefined`, `null` or an empty plain object; `{ props }` copied as plain JSON within the
 * Island props budget; `{ invalid: true }` for anything else.
 */
export function uiMessageAnswer(value: unknown): UiMessageAnswer | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainMessageAnswer(value)) return { invalid: true };
  const props: unknown = Object.hasOwn(value, 'props') ? value.props : undefined;
  if (props === undefined) return undefined;
  if (typeof props !== 'object' || props === null || Array.isArray(props)) return { invalid: true };
  const copy = cloneIslandPlainJson(
    props,
    ISLAND_LIMITS.maxPropsValues,
    ISLAND_LIMITS.maxPropsDepth,
    ISLAND_LIMITS.maxPropsChars,
  );
  return copy.ok ? { props: copy.value as Readonly<Record<string, Json>> } : { invalid: true };
}

function isPlainMessageAnswer(value: unknown): value is { readonly props?: unknown } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return false;
  return Reflect.ownKeys(value).every((key) => key === 'props');
}
