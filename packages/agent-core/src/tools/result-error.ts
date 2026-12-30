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
export type ToolErrorKind = 'abort' | 'timeout' | 'error';

const rejectedToolCarriers = new WeakMap<object, ToolRejectionReason>();
const toolErrorKindCarriers = new WeakMap<object, ToolErrorKind>();
const trustedHostReminderCarriers = new WeakMap<object, readonly string[]>();

function writeCarrierSlot<T extends object, V>(map: WeakMap<object, V>, carrier: T, value: V): T {
  map.set(carrier, value);
  const record = carrier as { details?: unknown; content?: unknown };
  if (record.details !== null && typeof record.details === 'object') {
    map.set(record.details, value);
  }
  if (Array.isArray(record.content)) {
    map.set(record.content, value);
  }
  return carrier;
}

function readCarrierSlot<V>(map: WeakMap<object, V>, carrier: object): V | undefined {
  const direct = map.get(carrier);
  if (direct !== undefined) return direct;
  const record = carrier as { details?: unknown; content?: unknown };
  if (record.details !== null && typeof record.details === 'object') {
    const fromDetails = map.get(record.details);
    if (fromDetails !== undefined) return fromDetails;
  }
  if (Array.isArray(record.content)) {
    return map.get(record.content);
  }
  return undefined;
}

/**
 * Marks a ToolResult, hook decision or thrown Error as a non-platform rejection
 * (caller/schema validation, expected business status, or content-safety block)
 * without mutating its wire, history or test-visible fields.
 */
export function markToolRejection<T extends object>(carrier: T, reason: ToolRejectionReason): T {
  return writeCarrierSlot(rejectedToolCarriers, carrier, reason);
}

export function readToolRejectionReason(carrier: unknown): ToolRejectionReason | undefined {
  if (carrier === null || typeof carrier !== 'object') return undefined;
  return readCarrierSlot(rejectedToolCarriers, carrier);
}

export function markToolErrorKind<T extends object>(carrier: T, kind: ToolErrorKind): T {
  return writeCarrierSlot(toolErrorKindCarriers, carrier, kind);
}

export function readToolErrorKind(carrier: unknown): ToolErrorKind | undefined {
  if (carrier === null || typeof carrier !== 'object') return undefined;
  return readCarrierSlot(toolErrorKindCarriers, carrier);
}

/**
 * Shared structured command-error priority (`aborted` -> `MAVIS_COMMAND_TIMED_OUT`
 * -> `MAVIS_COMMAND_FAILED`), reused by both the cloud `DofldOutput` producer
 * and `PiTurnMetrics` fallback so reconstructed tool results never diverge.
 */
export function classifyStructuredCommandErrorKind(errorRecord: unknown): ToolErrorKind | undefined {
  if (errorRecord === null || typeof errorRecord !== 'object' || Array.isArray(errorRecord)) {
    return undefined;
  }
  const err = errorRecord as { readonly aborted?: unknown; readonly error_code?: unknown };
  if (err.aborted === true) return 'abort';
  if (err.error_code === 'MAVIS_COMMAND_TIMED_OUT') return 'timeout';
  if (err.error_code === 'MAVIS_COMMAND_FAILED') return 'error';
  return undefined;
}

export function toolResultIsError(result: Pick<ToolResult, 'isError' | 'details'>): boolean {
  const isError = result.isError ?? result.details?.['is_error'];
  return isError === true || result.details?.['ok'] === false;
}

/**
 * Attaches trusted host-authored `<system-reminder>...</system-reminder>` blocks
 * (such as cloud sandbox entitlement guidance) onto an Error or ToolResult
 * without mutating wire or test-visible fields. Only trusted service adapters
 * call this; untrusted tool inputs or third-party outputs never carry it.
 */
export function attachTrustedHostReminders<T extends object>(
  carrier: T,
  reminders: readonly string[],
): T {
  if (reminders.length === 0) return carrier;
  return writeCarrierSlot(trustedHostReminderCarriers, carrier, Object.freeze([...reminders]));
}

export function readTrustedHostReminders(carrier: unknown): readonly string[] | undefined {
  let cur: unknown = carrier;
  const seen = new Set<object>();
  while (cur !== null && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const found = readCarrierSlot(trustedHostReminderCarriers, cur);
    if (found !== undefined) return found;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Copies trusted host reminders (if any) from `source` (or its `cause` chain)
 * onto a rebuilt result wrapper without altering rejection-reason classification.
 */
export function copyTrustedHostReminders<T extends object>(source: unknown, target: T): T {
  const reminders = readTrustedHostReminders(source);
  return reminders ? attachTrustedHostReminders(target, reminders) : target;
}
