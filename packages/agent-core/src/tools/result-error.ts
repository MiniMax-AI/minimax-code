import type { ToolResult } from './types.js';

/**
 * Whether a tool result reports a failure. An explicit `isError` takes the
 * place of `details.is_error`, and `details.ok === false` is a failure either
 * way. The Pi tool adapter applies the same rule, so a host that forwards a
 * result elsewhere (an MCP server, the PTC executor) reports the failure the
 * turn records.
 */
export const TOOL_REJECTION_REASONS = ['validation', 'business', 'safety_block'] as const;
export type ToolRejectionReason = (typeof TOOL_REJECTION_REASONS)[number];

const rejectedToolCarriers = new WeakMap<object, ToolRejectionReason>();

/**
 * Marks a ToolResult, hook decision or thrown Error as a non-platform rejection
 * (caller/schema validation, expected business status, or content-safety block)
 * without mutating its wire, history or test-visible fields.
 */
export function markToolRejection<T extends object>(carrier: T, reason: ToolRejectionReason): T {
  rejectedToolCarriers.set(carrier, reason);
  const record = carrier as { details?: unknown; content?: unknown };
  if (record.details !== null && typeof record.details === 'object') {
    rejectedToolCarriers.set(record.details, reason);
  }
  if (Array.isArray(record.content)) {
    rejectedToolCarriers.set(record.content, reason);
  }
  return carrier;
}

export function readToolRejectionReason(carrier: unknown): ToolRejectionReason | undefined {
  if (carrier === null || typeof carrier !== 'object') return undefined;
  const direct = rejectedToolCarriers.get(carrier);
  if (direct !== undefined) return direct;
  const record = carrier as { details?: unknown; content?: unknown };
  if (record.details !== null && typeof record.details === 'object') {
    const fromDetails = rejectedToolCarriers.get(record.details);
    if (fromDetails !== undefined) return fromDetails;
  }
  if (Array.isArray(record.content)) {
    return rejectedToolCarriers.get(record.content);
  }
  return undefined;
}

export function toolResultIsError(result: Pick<ToolResult, 'isError' | 'details'>): boolean {
  const isError = result.isError ?? result.details?.['is_error'];
  return isError === true || result.details?.['ok'] === false;
}
