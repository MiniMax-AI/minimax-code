export const DEFAULT_CONTENT_SAFETY_WITHDRAWAL_CODE = 50201;

export type TurnSafetyWithdrawal =
  | { readonly kind: 'content'; readonly code: number }
  | { readonly kind: 'auth' }
  | { readonly kind: 'network' };

export interface TurnSafetyWithdrawalSource {
  readonly replyWithdrawn?: boolean;
  readonly ptcSafetyStopped?: boolean;
  readonly retracted?: boolean;
  readonly networkStopped?: boolean;
  readonly retractionVariant?: 'content' | 'network' | 'auth';
  readonly reviewCode?: number;
}

function positiveReviewCode(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_CONTENT_SAFETY_WITHDRAWAL_CODE;
}

function isContentSafetyWithdrawn(source: TurnSafetyWithdrawalSource): boolean {
  if (source.replyWithdrawn === true || source.ptcSafetyStopped === true) return true;
  return (
    source.retracted === true &&
    (source.retractionVariant === undefined || source.retractionVariant === 'content')
  );
}

/**
 * Normalizes safety withdrawal facts into a single priority-ordered classification:
 * 1. Content safety withdrawal (`replyWithdrawn`, `ptcSafetyStopped`, or `retracted` content;
 *    defaults to `50201` when no explicit integer review code is attached).
 * 2. Content review authentication failure (`retractionVariant === 'auth'`).
 * 3. Content review network failure (`networkStopped` or `retractionVariant === 'network'`).
 *
 * Non-empty safety replacements (`action = 3` or input replacement) set none of these flags and
 * return `undefined`.
 */
export function classifyTurnSafetyWithdrawal(
  source: TurnSafetyWithdrawalSource | undefined,
): TurnSafetyWithdrawal | undefined {
  if (!source) return undefined;
  if (isContentSafetyWithdrawn(source)) {
    return { kind: 'content', code: positiveReviewCode(source.reviewCode) };
  }
  if (source.retractionVariant === 'auth') return { kind: 'auth' };
  if (source.networkStopped === true || source.retractionVariant === 'network') {
    return { kind: 'network' };
  }
  return undefined;
}

export function parseTurnSafetyWithdrawal(value: unknown): TurnSafetyWithdrawal | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Readonly<Record<string, unknown>>;
  if (record['kind'] === 'content') {
    return { kind: 'content', code: positiveReviewCode(record['code']) };
  }
  if (record['kind'] === 'auth') return { kind: 'auth' };
  if (record['kind'] === 'network') return { kind: 'network' };
  return undefined;
}
