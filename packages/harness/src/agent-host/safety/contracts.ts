export type SafetyStage = 'input' | 'output' | 'thinking' | 'tool-args' | 'tool-result';

/** The two stages the harness runs around a tool call. */
export type ToolReviewStage = Extract<SafetyStage, 'tool-args' | 'tool-result'>;

/** Why the review service gave no verdict. */
export type SafetyUnavailableCause = 'timeout' | 'transport' | 'auth' | 'upstream';

/**
 * Conclusion of one check. `unavailable` is never a content verdict: the stage
 * retries it under the policy and then fails closed.
 */
export type SafetyVerdict =
  | { readonly kind: 'pass' }
  | { readonly kind: 'block'; readonly reason?: string }
  | { readonly kind: 'regenerate'; readonly replacement?: string; readonly guidePrompt?: string }
  | { readonly kind: 'unavailable'; readonly cause: SafetyUnavailableCause };

/**
 * One policy for every Host. There is deliberately no fail-open switch: a Host that fails
 * open (the cloud gate, matching v1) answers `pass` itself when its review service gives no
 * verdict, so the stage never sees `unavailable` and never retries or stops.
 */
export interface SafetyPolicy {
  readonly enabledStages: readonly SafetyStage[];
  /** Retries after an `unavailable` verdict before the stage fails closed. */
  readonly maxRetries: number;
  /** Upper bound of one check; a check still running then is `unavailable` (`timeout`). */
  readonly timeoutMs: number;
}

export interface SafetyCheckInput {
  readonly stage: SafetyStage;
  readonly content: string;
  readonly attachments?: readonly {
    readonly objectKey?: string;
    readonly fileUrl?: string;
    readonly fileName?: string;
  }[];
}

/** Host review port; `signal` aborts when the Turn ends or the check times out. */
export type SafetyCheck = (input: SafetyCheckInput, signal: AbortSignal) => Promise<SafetyVerdict>;

/** Harness configuration of content safety; omitted fields use the built-in defaults. */
export interface HarnessSafetyConfig {
  /** Omitted: `DEFAULT_SAFETY_POLICY` (the desktop policy). */
  readonly policy?: SafetyPolicy;
  /** `host` label of `safety_check_total` and `safety_unavailable_total`; omitted: `unknown`. */
  readonly host?: 'cloud' | 'desktop';
}

/** Counter sink of the existing metrics port. */
export interface SafetyMetricSink {
  counter(name: string, value: number, labels?: Record<string, string>): void;
}
