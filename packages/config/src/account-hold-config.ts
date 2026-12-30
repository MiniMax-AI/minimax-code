/**
 * Apollo `agent_config.account_hold`, a sibling of `runaway_guard` and
 * `prompt_suggestion`. The Desktop fetches it at startup and hands the parsed
 * value to the local runtime, which keeps it in memory only.
 */
export interface AccountHoldOverride {
  /**
   * Whether an account with a confirmed hold still sends content for review.
   * Absent means "no override" — reviews run exactly as they do today. Only an
   * explicit `false` makes the runtime skip them locally and treat the content
   * as passing; `true` behaves like no override.
   */
  readonly contentReviewEnabled?: boolean;
}

/** Missing/invalid remote values mean no override, not contentReviewEnabled=true. */
export function parseAccountHoldOverride(raw: unknown): AccountHoldOverride {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const contentReviewEnabled = (raw as Record<string, unknown>).content_review_enabled;
  return typeof contentReviewEnabled === 'boolean' ? { contentReviewEnabled } : {};
}
