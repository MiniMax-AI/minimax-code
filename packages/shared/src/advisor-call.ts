/**
 * Timing of one advisor consultation, and the schedule of proactive reviews. The runtime enforces
 * them; Desktop and the TUI use the same values to tell the user how long a call may still take
 * and which intervals the settings accept.
 */

/** Default limit on one whole advisor call; past it the call returns `timed_out` and the Turn goes on. */
export const ADVISOR_CALL_TIMEOUT_MS = 5 * 60_000;

/** Upper bound for integer-seconds inputs in Desktop Settings (`1 .. 86_400` s = 24 hours). */
export const ADVISOR_SETTINGS_MAX_SECONDS = 86_400;

/** Upper bound for `advisor.timeoutMs` and `advisor.reviewIntervalMs` (24 hours in ms). */
export const ADVISOR_MAX_DURATION_MS = ADVISOR_SETTINGS_MAX_SECONDS * 1_000;

/** Whether a value is a millisecond limit `advisor.timeoutMs` accepts. */
export function isAdvisorCallTimeoutMs(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= ADVISOR_MAX_DURATION_MS
  );
}

/** Whether a value is an integer number of seconds Desktop Settings accepts (`1 .. 86_400`). */
export function isAdvisorSettingsSeconds(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= ADVISOR_SETTINGS_MAX_SECONDS
  );
}

/**
 * Consultation outcomes in which the advisor answered: its advice reached the main model, or a
 * proactive review found nothing to add (`no_concerns`, a row outcome only). The runtime decides
 * a review row's failure from it and analytics count answered consultations with it, so a new
 * answering outcome is added once here.
 */
export const ADVISOR_ANSWERED_OUTCOMES: ReadonlySet<string> = new Set([
  'advice',
  'truncated',
  'no_concerns',
]);

export function isAdvisorAnsweredOutcome(outcome: unknown): boolean {
  return typeof outcome === 'string' && ADVISOR_ANSWERED_OUTCOMES.has(outcome);
}

/**
 * How long a call runs before clients add a note for the slow tail: Desktop says the advisor's
 * effort makes it take longer, the TUI states the limit and how to interrupt it. About the p90
 * call in the advisor evaluation (34s over 932 calls that returned advice), so only the slow tail
 * sees it.
 */
export const ADVISOR_LIMIT_HINT_MS = 35_000;

/**
 * How a proactive review opens in the conversation: every hidden mid-work review message starts
 * with it. Read wherever projected user-role text must be told apart from what the user wrote
 * (the next-message suggestion, the advisor transcript).
 */
export const ADVISOR_REVIEW_OPENING_TAG = '<advisor-review>';

/** Closes what {@link ADVISOR_REVIEW_OPENING_TAG} opens. */
export const ADVISOR_REVIEW_CLOSING_TAG = '</advisor-review>';

/** Hidden history marker customType of one proactive review. */
export const ADVISOR_REVIEW_CUSTOM_TYPE = 'advisor_review';

/**
 * Whether user-role content is or carries a proactive advisor review: one of its text blocks starts
 * with {@link ADVISOR_REVIEW_OPENING_TAG}, as the runtime writes it. String content counts as one
 * text block. Every reader of user-role text uses this one test, so they all agree on a review.
 */
export function isAdvisorReviewUserContent(content: unknown): boolean {
  const blocks: readonly unknown[] = Array.isArray(content)
    ? content
    : [{ type: 'text', text: content }];
  return blocks.some((block) => {
    if (!block || typeof block !== 'object') return false;
    const { type, text } = block as { readonly type?: unknown; readonly text?: unknown };
    return (
      type === 'text' && typeof text === 'string' && text.startsWith(ADVISOR_REVIEW_OPENING_TAG)
    );
  });
}

/**
 * Whether an AgentMessage or provider-visible Message is a proactive advisor review marker
 * (`custom` `advisor_review` or projected `user` `<advisor-review>`). Shared by step counting
 * and transcript cache-block breakpoint alignment.
 */
export function isAdvisorReviewMarker(message: { readonly role?: unknown } & object): boolean {
  if (message.role === 'custom') {
    return Reflect.get(message, 'customType') === ADVISOR_REVIEW_CUSTOM_TYPE;
  }
  return message.role === 'user' && isAdvisorReviewUserContent(Reflect.get(message, 'content'));
}

/**
 * Number of projected messages that arrived between a background timed review's snapshot end and
 * the boundary where its marker was inserted (`0` for synchronous step-boundary reviews).
 */
export function readAdvisorReviewLag(message: { readonly role?: unknown } & object): number {
  const details = message.role === 'custom' ? Reflect.get(message, 'details') : undefined;
  const lag =
    details && typeof details === 'object' ? Reflect.get(details, 'lagMessages') : undefined;
  return typeof lag === 'number' && Number.isSafeInteger(lag) && lag > 0 ? lag : 0;
}

/** How proactive reviews are scheduled: every N assistant steps, or every T milliseconds. */
export type AdvisorReviewSchedule = 'steps' | 'time';

export const ADVISOR_REVIEW_DEFAULT_SCHEDULE: AdvisorReviewSchedule = 'steps';

export function isAdvisorReviewSchedule(value: unknown): value is AdvisorReviewSchedule {
  return value === 'steps' || value === 'time';
}

/** Steps between proactive reviews when the user picked the mode without an interval. */
export const ADVISOR_REVIEW_DEFAULT_EVERY_STEPS = 10;

/** Upper bound of `advisor.reviewEverySteps`; a larger value is read as the default. */
export const ADVISOR_REVIEW_MAX_EVERY_STEPS = 1_000;

/** Whether a value is an interval `advisor.reviewEverySteps` accepts: a whole number of steps. */
export function isAdvisorReviewEverySteps(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= ADVISOR_REVIEW_MAX_EVERY_STEPS
  );
}

/** Default wall-clock interval (4 minutes = 240s) for time-scheduled proactive reviews. */
export const ADVISOR_REVIEW_DEFAULT_INTERVAL_MS = 4 * 60_000;

/** Whether a value is a millisecond interval `advisor.reviewIntervalMs` accepts. */
export function isAdvisorReviewIntervalMs(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= ADVISOR_MAX_DURATION_MS
  );
}
