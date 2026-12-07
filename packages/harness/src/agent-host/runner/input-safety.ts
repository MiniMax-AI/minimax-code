import { dialogReviewBlocks, type SafetyCheckResult } from '@mavis/shared/local-runtime-safety';
import { createHash } from 'node:crypto';

/** A reusable input verdict bound to one immutable Turn input snapshot. */
export interface InputSafetyDecision {
  readonly inputDigest: string;
  readonly outcome: 'approved' | 'degraded';
}

/**
 * What a request to a reviewed model does with its input review: go on (with a guide's text when
 * it has one), answer with a fixed reply instead of the model, or stop. A Turn and an advisor
 * request read the same verdict through this one rule.
 */
export type InputReviewDisposition =
  | { readonly kind: 'proceed'; readonly guidance?: string }
  | { readonly kind: 'replace'; readonly replacement: string }
  | { readonly kind: 'block' };

/** Any review without a pass blocks, an unavailable review included. */
export function inputReviewDisposition(result: SafetyCheckResult): InputReviewDisposition {
  if (result.action === 'replace' && result.suggestion?.trim()) {
    return { kind: 'replace', replacement: result.suggestion };
  }
  if (result.action === 'guide') {
    const guidance = result.guide_prompt?.trim();
    return guidance ? { kind: 'proceed', guidance } : { kind: 'proceed' };
  }
  return dialogReviewBlocks(result) ? { kind: 'block' } : { kind: 'proceed' };
}

/** Review can be regenerated and a valid fixed answer can be delivered without the model. */
export function reviewBlocksInput(result: SafetyCheckResult): boolean {
  return inputReviewDisposition(result).kind === 'block';
}

export function digestSafetyInput(input: unknown): string {
  const serialized = JSON.stringify(canonicalValue(input)) ?? 'undefined';
  return `sha256:${createHash('sha256').update(serialized).digest('hex')}`;
}

export function isInputSafetyDecision(value: unknown): value is InputSafetyDecision {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const decision = value as Readonly<Record<string, unknown>>;
  return (
    typeof decision.inputDigest === 'string' &&
    /^sha256:[a-f0-9]{64}$/.test(decision.inputDigest) &&
    (decision.outcome === 'approved' || decision.outcome === 'degraded') &&
    Object.keys(decision).every((key) => key === 'inputDigest' || key === 'outcome')
  );
}

export function isInputSafetyDecisionFor(
  decision: unknown,
  inputDigest: string,
): decision is InputSafetyDecision {
  return isInputSafetyDecision(decision) && decision.inputDigest === inputDigest;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalValue(entry)]),
  );
}
