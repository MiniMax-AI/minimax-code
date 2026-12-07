import type { PiAgentMessage } from '@mavis/agent-core/pi-turn-runner';

/**
 * History contracts shared by AgentHost and the context compactors: the
 * canonical message shape and the Host metadata markers compaction reads from
 * history. Pure data checks: no Host state, no I/O.
 */

interface MinimalNativeCompactionSummary extends Readonly<Record<string, unknown>> {
  readonly role: 'compactionSummary';
  readonly summary: string;
  readonly timestamp?: never;
  readonly tokensBefore?: never;
}

export type CanonicalHistoryMessage = PiAgentMessage | MinimalNativeCompactionSummary;
export type CanonicalHistoryMessages = readonly CanonicalHistoryMessage[];

export const BACKGROUND_CADENCE_REMINDER_CUSTOM_TYPE = 'background_task_cadence_reminder';
export const BACKGROUND_TASK_READ_SETTLEMENT_CUSTOM_TYPE = 'background_task_read_settlement';

export interface BackgroundTaskOriginMetadata {
  readonly kind: 'background-task-terminal';
  readonly taskIds: readonly string[];
  /** Absent only on legacy persisted automatic markers. */
  readonly observedTerminalCount?: number;
}

/** Reads current nested metadata and the pre-hostMetadata persisted shape. */
export function readBackgroundTaskOriginMetadata(
  message: unknown,
): BackgroundTaskOriginMetadata | undefined {
  if (!isProtocolRecord(message)) return undefined;
  const hostMetadata = readProtocolRecord(message['hostMetadata']);
  return (
    parseBackgroundTaskOriginMetadata(hostMetadata?.['backgroundTaskOrigin']) ??
    parseBackgroundTaskOriginMetadata(message['backgroundTaskOrigin'])
  );
}

export function hasValidBackgroundTaskHostMetadata(message: object): boolean {
  const current = Object.hasOwn(message, 'hostMetadata');
  const legacy = Object.hasOwn(message, 'backgroundTaskOrigin');
  if (!current && !legacy) return true;
  if (current && legacy) return false;
  if (current) {
    const metadata = readProtocolRecord(Reflect.get(message, 'hostMetadata'));
    return (
      metadata !== undefined &&
      hasExactProtocolKeys(metadata, ['backgroundTaskOrigin']) &&
      parseBackgroundTaskOriginMetadata(metadata['backgroundTaskOrigin']) !== undefined
    );
  }
  return (
    parseBackgroundTaskOriginMetadata(Reflect.get(message, 'backgroundTaskOrigin')) !== undefined
  );
}

export function isBackgroundTaskReadSettlement(message: unknown): boolean {
  if (!isProtocolRecord(message)) return false;
  return (
    hasExactProtocolKeys(message, [
      'role',
      'customType',
      'content',
      'display',
      'details',
      'hostMetadata',
      'timestamp',
    ]) &&
    isBackgroundTaskReadSettlementEnvelope(message) &&
    isBackgroundTaskReadSettlementDetails(message['details']) &&
    isProviderOmitHostMetadata(message['hostMetadata'])
  );
}

function isBackgroundTaskReadSettlementEnvelope(
  message: Readonly<Record<string, unknown>>,
): boolean {
  return (
    message['role'] === 'custom' &&
    message['customType'] === BACKGROUND_TASK_READ_SETTLEMENT_CUSTOM_TYPE &&
    message['content'] === '' &&
    message['display'] === false &&
    Number.isFinite(message['timestamp'])
  );
}

function isBackgroundTaskReadSettlementDetails(value: unknown): boolean {
  return (
    isProtocolRecord(value) && hasExactProtocolKeys(value, ['version']) && value['version'] === 1
  );
}

function isProviderOmitHostMetadata(value: unknown): boolean {
  return (
    isProtocolRecord(value) &&
    hasExactProtocolKeys(value, ['providerVisibility']) &&
    value['providerVisibility'] === 'omit'
  );
}

export function parseBackgroundTaskOriginMetadata(
  value: unknown,
): BackgroundTaskOriginMetadata | undefined {
  if (!isProtocolRecord(value)) return undefined;
  const hasCount = Object.hasOwn(value, 'observedTerminalCount');
  if (
    !hasExactProtocolKeys(
      value,
      hasCount ? ['kind', 'taskIds', 'observedTerminalCount'] : ['kind', 'taskIds'],
    ) ||
    value['kind'] !== 'background-task-terminal'
  ) {
    return undefined;
  }
  const taskIds = readNonEmptyTaskIds(value['taskIds']);
  const observedTerminalCount = readOptionalTerminalCount(value['observedTerminalCount'], hasCount);
  if (!taskIds || observedTerminalCount === null) return undefined;
  return {
    kind: 'background-task-terminal',
    taskIds,
    ...(observedTerminalCount === undefined ? {} : { observedTerminalCount }),
  };
}

function readNonEmptyTaskIds(value: unknown): readonly string[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((taskId) => typeof taskId !== 'string' || !taskId.trim())
  ) {
    return undefined;
  }
  return [...value];
}

function readOptionalTerminalCount(value: unknown, present: boolean): number | undefined | null {
  if (!present) return undefined;
  return isNonNegativeSafeInteger(value) ? Number(value) : null;
}

function hasExactProtocolKeys(value: object, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isNonNegativeSafeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isProtocolRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readProtocolRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return isProtocolRecord(value) ? value : undefined;
}
