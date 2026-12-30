import { isPlainRecord } from './canonical-history-json-value.js';

export interface CompactionCandidateMessage extends Record<string, unknown> {
  readonly role: string;
}

export function isCompactionBoundary(
  message: CompactionCandidateMessage,
  index: number,
  onError: (index: number, reason: string) => never,
): boolean {
  if (message.role === 'compactionSummary') {
    if (!isNativeCompactionSummary(message)) {
      onError(index, 'legacy compaction summary is malformed');
    }
    return true;
  }
  if (!Object.hasOwn(message, 'archonCompaction')) return false;
  const marker = message['archonCompaction'];
  if (message.role !== 'user' || !isPlainRecord(marker)) {
    onError(index, 'Archon compaction boundary is malformed');
  }
  if (marker['schemaVersion'] === 2) {
    assertGenerationCompactionMarker(marker, index, onError);
    return true;
  }
  if (!isArchonCompactionMarker(marker)) {
    onError(index, 'Archon compaction boundary is malformed');
  }
  return true;
}

function assertGenerationCompactionMarker(
  marker: Record<string, unknown>,
  index: number,
  onError: (index: number, reason: string) => never,
): void {
  const generation = safeInteger(marker['generation'], 1);
  const parent = marker['parentSnapshot'];
  if (
    marker['schemaVersion'] !== 2 ||
    generation === undefined ||
    !isPlainRecord(parent) ||
    !isValidParentSnapshot(parent)
  ) {
    onError(index, 'Archon compaction boundary is malformed');
  }
  const parentGeneration = safeInteger(parent['generation'], 0);
  if (parentGeneration === undefined || parentGeneration + 1 !== generation) {
    onError(index, 'Archon compaction generation chain is malformed');
  }
}

function isValidParentSnapshot(parent: Record<string, unknown>): boolean {
  return (
    safeInteger(parent['generation'], 0) !== undefined &&
    typeof parent['compactionId'] === 'string' &&
    parent['compactionId'].length > 0 &&
    typeof parent['revision'] === 'string' &&
    /^sha256:[a-f0-9]{64}$/u.test(parent['revision'])
  );
}

function safeInteger(value: unknown, minimum: number): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
    ? value
    : undefined;
}

function isNativeCompactionSummary(message: CompactionCandidateMessage): boolean {
  if (typeof message['summary'] !== 'string') return false;
  const hasTokens = Object.hasOwn(message, 'tokensBefore');
  const hasTimestamp = Object.hasOwn(message, 'timestamp');
  if (!hasTokens && !hasTimestamp) return true;
  const tokensBefore = message['tokensBefore'];
  return (
    hasTokens === hasTimestamp &&
    typeof tokensBefore === 'number' &&
    Number.isSafeInteger(tokensBefore) &&
    tokensBefore >= 0 &&
    typeof message['timestamp'] === 'number' &&
    Number.isFinite(message['timestamp'])
  );
}

function isArchonCompactionMarker(value: unknown): boolean {
  if (!isPlainRecord(value) || typeof value['summary'] !== 'string') return false;
  if (value['schemaVersion'] === 1) return true;
  if (value['version'] !== 2 || !Array.isArray(value['recentUserQueries'])) return false;
  const queriesValid = value['recentUserQueries'].every(
    (query) =>
      isPlainRecord(query) &&
      typeof query['text'] === 'string' &&
      query['text'].trim().length > 0 &&
      (query['timestampMs'] === undefined ||
        (typeof query['timestampMs'] === 'number' && Number.isFinite(query['timestampMs']))),
  );
  if (!queriesValid || value['todoState'] === undefined) return queriesValid;
  return (
    Array.isArray(value['todoState']) &&
    value['todoState'].every(
      (item) =>
        isPlainRecord(item) &&
        nonEmptyString(item['content']) !== undefined &&
        nonEmptyString(item['status']) !== undefined &&
        nonEmptyString(item['priority']) !== undefined,
    )
  );
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}
