import type { HistoryRecordMessage } from '../../contracts.js';
import {
  sameJson,
  withoutHistoryArtifact,
  type CanonicalHistoryRecord,
} from './canonical-record.js';
import {
  canonicalHistoryMessage,
  canonicalRecord,
  type CanonicalRecordChange,
} from './record-identity.js';

interface CanonicalCompactionChangeBase extends Omit<
  CanonicalRecordChange,
  'reason' | 'operation'
> {
  readonly reason: 'replaceMessages';
  readonly operation: { readonly id: string; readonly kind: 'compaction' };
  readonly compactionId: string;
  readonly summary: string;
  /** Source identity for a structurally preserved real-user tail. */
  readonly currentUserSourceIndex?: number;
  /** Hidden markers placed directly before that tail; absent means 1. */
  readonly placedMarkerCount?: number;
}

/** 类型化压缩：checkpoint 的替换消息。 */
export type CanonicalCompactionChange = CanonicalCompactionChangeBase & {
  readonly method: 'llm_checkpoint';
};

/** 压缩替换记录（不含标记）：一条原生摘要，加上按结构保留的当前用户尾部。 */
export function planCompactionRecords(
  change: CanonicalCompactionChange,
  active: readonly CanonicalHistoryRecord[],
): CanonicalHistoryRecord[] {
  const currentUserTail = readCurrentUserTail(change, active);
  const baseMessages = currentUserTail?.baseMessages ?? change.messages;
  const replacement = baseMessages.map((message, index) =>
    canonicalRecord({ change, message, turnId: `${change.turnId}:compaction`, index }),
  );
  assertCheckpointReplacement(replacement);
  return currentUserTail ? [...replacement, ...currentUserTail.records] : replacement;
}

function assertCheckpointReplacement(replacement: readonly CanonicalHistoryRecord[]): void {
  if (
    replacement[0]?.message.role !== 'compactionSummary' ||
    (replacement.length !== 1 &&
      !(replacement.length === 2 && isSideChatCheckpointReminder(replacement[1]?.message)))
  ) {
    throw new TypeError('Canonical checkpoint compaction must contain one native summary.');
  }
}

function isSideChatCheckpointReminder(message: unknown): boolean {
  // Local checkpoints keep the mode, cloud checkpoints keep the authorization boundary.
  if (!isHiddenTypedCustom(message)) return false;
  return (
    message.customType === 'sidechat_mode' || message.customType === 'sidechat_context_boundary'
  );
}

function readCurrentUserTail(
  change: CanonicalCompactionChange,
  active: readonly CanonicalHistoryRecord[],
):
  | {
      readonly baseMessages: readonly unknown[];
      readonly records: readonly CanonicalHistoryRecord[];
    }
  | undefined {
  const sourceIndex = change.currentUserSourceIndex;
  if (sourceIndex === undefined) return undefined;
  if (!Number.isSafeInteger(sourceIndex) || sourceIndex < 0 || sourceIndex >= active.length) {
    throw new TypeError('Canonical current-user tail source lineage is invalid.');
  }
  const markerCount = change.placedMarkerCount ?? 1;
  if (!Number.isSafeInteger(markerCount) || markerCount < 1) {
    throw new TypeError('Canonical current-user tail marker count is invalid.');
  }
  const tailLength = markerCount + 1;
  if (change.messages.length < tailLength) {
    throw new TypeError('Canonical current-user tail is incomplete.');
  }
  const baseLength = change.messages.length - tailLength;
  const markers = change.messages.slice(baseLength, -1);
  const userMessage = change.messages.at(-1);
  const source = requireCurrentUserSource(active[sourceIndex]);
  const normalizedMarkers = markers.map(requireHiddenTypedCustom);
  const normalizedUser = requireExactCurrentUserMessage(userMessage, source);
  return {
    baseMessages: change.messages.slice(0, baseLength),
    records: [
      ...normalizedMarkers.map((message, offset) =>
        canonicalRecord({
          change,
          message,
          turnId: `${change.turnId}:compaction`,
          index: baseLength + offset,
        }),
      ),
      { ...withoutHistoryArtifact(source), message: normalizedUser },
    ],
  };
}

/**
 * The kept tail reuses the source record (id, turn and payload) as-is, so only
 * its role is checked here, not its id format: cron and other runtime users
 * have no `msg-user-v1-*` display identity, and lineage only tracks external
 * ids (history-lineage.ts).
 */
function requireCurrentUserSource(
  source: CanonicalHistoryRecord | undefined,
): CanonicalHistoryRecord {
  if (source?.message.role !== 'user') {
    throw new TypeError('Canonical current-user tail source is not a user message.');
  }
  return source;
}

function requireHiddenTypedCustom(value: unknown): HistoryRecordMessage {
  if (!isHiddenTypedCustom(value)) {
    throw new TypeError('Canonical current-user tail marker is invalid.');
  }
  return canonicalHistoryMessage(value);
}

function requireExactCurrentUserMessage(
  value: unknown,
  source: CanonicalHistoryRecord,
): HistoryRecordMessage {
  const normalized = canonicalHistoryMessage(value);
  if (normalized.role !== 'user' || !sameJson(source.message, normalized)) {
    throw new TypeError(
      `Canonical current-user tail changed external user payload: ${source.message_id}`,
    );
  }
  return normalized;
}

function isHiddenTypedCustom(value: unknown): value is Readonly<Record<string, unknown>> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Reflect.get(value, 'role') === 'custom' &&
    Reflect.get(value, 'display') === false &&
    typeof Reflect.get(value, 'customType') === 'string' &&
    Boolean((Reflect.get(value, 'customType') as string).trim()) &&
    typeof Reflect.get(value, 'timestamp') === 'number' &&
    Number.isFinite(Reflect.get(value, 'timestamp'))
  );
}
