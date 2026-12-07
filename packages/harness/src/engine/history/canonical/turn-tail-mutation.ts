import type { RetractTurnMutation } from '../../../agent-host/history/contracts.js';
import type { HistoryRecordIdentity, HistoryRecordMessage } from '../../contracts.js';
import { isSettledHistoryPrefix, unsettledToolRecordKeys } from '../history-records.js';
import { sameJson, type CanonicalHistoryRecord } from './canonical-record.js';

export type TurnRetractionReason = RetractTurnMutation['reason'];

export interface SettleTurnTailInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly operationId: string;
  /** `reply`：网关模式下输出被拦，只删被拦的那一条（见 `planReplyTurnTail`）。 */
  readonly mode: 'abort' | 'network' | 'safety' | 'reply';
  readonly approvedContent: string;
}

export interface RetractTurnInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly operationId: string;
  readonly reason: TurnRetractionReason;
}

/** Host rules the turn-tail planners consult. */
export interface TurnTailRules {
  /**
   * Whether records are a settled history. Without it the planners check tool-call pairing and
   * keep the violations their input already had, failing only on ones the mutation adds.
   */
  readonly isSettled?: (records: readonly CanonicalHistoryRecord[]) => boolean;
  /**
   * Safety settlement of one message of the target Turn; `undefined` drops it.
   * Safety mode fails closed without it.
   */
  readonly sanitizeSafetyMessage?: (
    message: HistoryRecordMessage,
  ) => HistoryRecordMessage | undefined;
}

export interface SettleTurnTailPlan<T extends CanonicalHistoryRecord> {
  readonly status: 'committed' | 'unchanged';
  readonly active: readonly T[];
  readonly deletedMessageIds: readonly string[];
}

interface RetractArtifact<TRecord extends HistoryRecordIdentity> {
  readonly generation: number;
  readonly records: readonly TRecord[];
}

export interface RetractTurnHistory<
  T extends CanonicalHistoryRecord,
  TSnapshot extends RetractArtifact<T>,
> {
  readonly activeGeneration: number;
  readonly active: readonly T[];
  /** Reachable archives, oldest first. */
  readonly snapshots: readonly TSnapshot[];
}

export interface IndexedRetractTurnHistory<
  T extends CanonicalHistoryRecord,
  TSnapshot extends RetractArtifact<HistoryRecordIdentity>,
> {
  readonly activeGeneration: number;
  readonly active: readonly T[];
  /** Reachable archives reduced to envelope identities, oldest first. */
  readonly snapshots: readonly TSnapshot[];
}

export interface RetractTurnPlan<T extends CanonicalHistoryRecord, TSnapshot> {
  readonly status: 'committed' | 'already-retracted';
  readonly generation: number;
  readonly active: readonly T[];
  readonly snapshots: readonly TSnapshot[];
  readonly deletedMessageIds: readonly string[];
}

/** Plans the abort/network/safety/reply tail fold against the latest active records. */
export function planSettleTurnTail<T extends CanonicalHistoryRecord>(
  active: readonly T[],
  input: SettleTurnTailInput,
  rules: TurnTailRules = {},
): SettleTurnTailPlan<T> {
  assertMutationIdentity(input);
  if (input.mode === 'safety') return planSafetyTurnTail(active, input, rules);
  if (input.mode === 'reply') return planReplyTurnTail(active, input, rules);
  const last = active.at(-1);
  if (!last || last.turn_id !== input.turnId || last.message.role !== 'assistant') {
    return unchangedSettle(active);
  }
  if (input.mode === 'abort' && containsToolCall(last.message['content'])) {
    return unchangedSettle(active);
  }
  const next = [...active];
  const approvedContent = input.approvedContent;
  const deletedMessageIds: string[] = [];
  if (!approvedContent.trim()) {
    next.pop();
    deletedMessageIds.push(last.message_id);
  } else {
    next[next.length - 1] = {
      ...last,
      message: {
        ...last.message,
        content: [{ type: 'text', text: approvedContent }],
      },
    };
  }
  if (sameJson(active, next)) return unchangedSettle(active);
  assertSettled(next, active, 'Turn tail settlement', rules);
  return { status: 'committed', active: next, deletedMessageIds };
}

function planSafetyTurnTail<T extends CanonicalHistoryRecord>(
  active: readonly T[],
  input: SettleTurnTailInput,
  rules: TurnTailRules,
): SettleTurnTailPlan<T> {
  if (active.at(-1)?.turn_id !== input.turnId) return unchangedSettle(active);
  const sanitize = rules.sanitizeSafetyMessage;
  if (!sanitize) throw new Error('Safety Turn tail settlement requires a Host sanitizer');
  const deletedMessageIds: string[] = [];
  const next = active.flatMap((record) => {
    if (record.turn_id !== input.turnId) return [record];
    const message = sanitize(record.message);
    if (message) return [{ ...record, message }];
    deletedMessageIds.push(record.message_id);
    return [];
  });
  if (sameJson(active, next)) return unchangedSettle(active);
  assertSettled(next, active, 'Safety Turn tail settlement', rules);
  return { status: 'committed', active: next, deletedMessageIds };
}

/**
 * 输出被拦只删被拦的那一条。agent-core 不会把被拦的回复写进历史，通常什么都不用删；它若作为
 * 本轮最后一条（出错结束的 assistant）留在历史里，就连同它带的、没执行过的工具调用一起删掉。
 * 不像 network 那样删本轮最后一条 assistant：那可能是正常结束的回复。
 */
function planReplyTurnTail<T extends CanonicalHistoryRecord>(
  active: readonly T[],
  input: SettleTurnTailInput,
  rules: TurnTailRules,
): SettleTurnTailPlan<T> {
  const last = active.at(-1);
  if (!last || last.turn_id !== input.turnId || !isFailedAssistantReply(last.message)) {
    return unchangedSettle(active);
  }
  const next = active.slice(0, -1);
  assertSettled(next, active, 'Withdrawn reply settlement', rules);
  return { status: 'committed', active: next, deletedMessageIds: [last.message_id] };
}

function isFailedAssistantReply(message: HistoryRecordMessage): boolean {
  return message.role === 'assistant' && Reflect.get(message, 'stopReason') === 'error';
}

/**
 * Index of the artifact holding the target Turn's first record: `0..snapshots.length - 1`
 * for an archive, `snapshots.length` for the active history, or `-1` when absent.
 */
export function retractTurnArtifactIndex<
  T extends CanonicalHistoryRecord,
  TSnapshot extends RetractArtifact<HistoryRecordIdentity>,
>(history: IndexedRetractTurnHistory<T, TSnapshot>, turnId: string): number {
  const artifacts: readonly RetractArtifact<HistoryRecordIdentity>[] = [
    ...history.snapshots,
    { generation: history.activeGeneration, records: history.active },
  ];
  return artifacts.findIndex(({ records }) => records.some(({ turn_id }) => turn_id === turnId));
}

/** Plans a target-Turn suffix removal across the reachable compaction lineage. */
export function planRetractTurn<
  T extends CanonicalHistoryRecord,
  TSnapshot extends RetractArtifact<T>,
>(
  history: RetractTurnHistory<T, TSnapshot>,
  input: RetractTurnInput,
  rules: TurnTailRules = {},
): RetractTurnPlan<T, TSnapshot> {
  const artifactIndex = retractTurnArtifactIndex(history, input.turnId);
  return planIndexedRetractTurn(history, input, history.snapshots[artifactIndex]?.records, rules);
}

/**
 * Plans a Turn retraction over indexed archives; `targetSnapshotRecords` is only
 * needed when `retractTurnArtifactIndex` names an archive (`0..snapshots.length - 1`).
 */
export function planIndexedRetractTurn<
  T extends CanonicalHistoryRecord,
  TSnapshot extends RetractArtifact<HistoryRecordIdentity>,
>(
  history: IndexedRetractTurnHistory<T, TSnapshot>,
  input: RetractTurnInput,
  targetSnapshotRecords?: readonly T[],
  rules: TurnTailRules = {},
): RetractTurnPlan<T, TSnapshot> {
  validateRetractTurnInput(input);
  const artifacts: readonly RetractArtifact<HistoryRecordIdentity>[] = [
    ...history.snapshots.map(({ generation, records }) => ({ generation, records })),
    { generation: history.activeGeneration, records: history.active },
  ];
  const artifactIndex = retractTurnArtifactIndex(history, input.turnId);
  if (artifactIndex < 0) {
    if (containsCompactionMarker(artifacts, input.turnId)) {
      throw new Error('Retracted Turn source boundary is missing from canonical history');
    }
    return {
      status: 'already-retracted',
      generation: history.activeGeneration,
      active: history.active,
      snapshots: history.snapshots,
      deletedMessageIds: [],
    };
  }
  const target = artifacts[artifactIndex];
  if (!target) throw new Error('Retracted Turn source boundary is missing from canonical history');
  const targetRecords =
    artifactIndex === history.snapshots.length ? history.active : targetSnapshotRecords;
  if (!targetRecords) throw new Error('Retracted Turn snapshot records were not loaded');
  const firstTargetIndex = targetRecords.findIndex(({ turn_id }) => turn_id === input.turnId);
  const targetSuffix = targetRecords.slice(firstTargetIndex);
  if (targetSuffix.some(({ turn_id }) => turn_id !== input.turnId)) {
    throw new Error('Retracted Turn is not the canonical history tail');
  }
  const active = targetRecords.slice(0, firstTargetIndex);
  assertTargetIsCurrentTail(history.active, input.turnId, active);
  assertSettled(active, targetRecords, 'Turn retraction prefix', rules);
  if (target.generation > 0 && active.length === 0) {
    throw new Error('Turn retraction cannot preserve a non-zero generation without its marker');
  }
  return {
    status: 'committed',
    generation: target.generation,
    active,
    snapshots: history.snapshots.slice(0, Math.min(artifactIndex, history.snapshots.length)),
    deletedMessageIds: deletedTurnMessageIds(
      artifacts.slice(artifactIndex).flatMap(({ records }) => records),
      input.turnId,
      active,
    ),
  };
}

export function validateRetractTurnInput(input: RetractTurnInput): void {
  assertMutationIdentity(input);
  assertRetractReason(input.reason);
}

function assertMutationIdentity(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly operationId: string;
}): void {
  if (!input.sessionId.trim() || !input.turnId.trim() || !input.operationId.trim()) {
    throw new TypeError('Turn history mutation identity is required');
  }
}

function assertRetractReason(reason: TurnRetractionReason): void {
  if (
    reason.kind === 'output-attempt-recall' &&
    (!Number.isSafeInteger(reason.attempt) || reason.attempt < 1)
  ) {
    throw new TypeError('Output recall attempt must be a positive safe integer');
  }
}

function unchangedSettle<T extends CanonicalHistoryRecord>(
  active: readonly T[],
): SettleTurnTailPlan<T> {
  return { status: 'unchanged', active, deletedMessageIds: [] };
}

function containsToolCall(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (block) =>
        typeof block === 'object' &&
        block !== null &&
        !Array.isArray(block) &&
        Reflect.get(block, 'type') === 'toolCall',
    )
  );
}

function containsCompactionMarker(
  artifacts: readonly { readonly records: readonly HistoryRecordIdentity[] }[],
  turnId: string,
): boolean {
  const markerTurnId = `${turnId}:compaction`;
  return artifacts.some(({ records }) => records.some(({ turn_id }) => turn_id === markerTurnId));
}

/**
 * No later Turn follows the target in the active history. A compaction in the
 * target Turn, including a segment commit at its start, writes its records
 * under `<turnId>:compaction` and carries earlier records over verbatim; those
 * carried records stay after the retraction and do not end the Turn's tail.
 */
function assertTargetIsCurrentTail(
  active: readonly CanonicalHistoryRecord[],
  turnId: string,
  retained: readonly CanonicalHistoryRecord[],
): void {
  const markerTurnId = `${turnId}:compaction`;
  const retainedIds = new Set(retained.map(({ message_id }) => message_id));
  const boundary = active.findIndex(
    ({ turn_id }) => turn_id === turnId || turn_id === markerTurnId,
  );
  if (
    boundary < 0 ||
    active
      .slice(boundary)
      .some(
        ({ turn_id, message_id }) =>
          turn_id !== turnId && turn_id !== markerTurnId && !retainedIds.has(message_id),
      )
  ) {
    throw new Error('Retracted Turn is not the canonical history tail');
  }
}

/** The Turn's own records; a compaction record the retraction keeps is not deleted. */
function deletedTurnMessageIds(
  records: readonly HistoryRecordIdentity[],
  turnId: string,
  retained: readonly CanonicalHistoryRecord[],
): readonly string[] {
  const markerTurnId = `${turnId}:compaction`;
  const retainedIds = new Set(retained.map(({ message_id }) => message_id));
  return [
    ...new Set(
      records
        .filter(
          ({ turn_id, message_id }) =>
            (turn_id === turnId || turn_id === markerTurnId) && !retainedIds.has(message_id),
        )
        .map(({ message_id }) => message_id),
    ),
  ];
}

/**
 * A mutation must not unpair tool calls and results. Pairing violations already in `before`
 * (legacy v1 records, interrupted turns) stay as they are instead of blocking the mutation; a Host
 * rule stays strict.
 */
function assertSettled(
  records: readonly CanonicalHistoryRecord[],
  before: readonly CanonicalHistoryRecord[],
  operation: string,
  rules: TurnTailRules,
): void {
  if (rules.isSettled ? rules.isSettled(records) : !addsPairingViolation(records, before)) return;
  throw new Error(`${operation} must produce settled canonical history`);
}

function addsPairingViolation(
  records: readonly CanonicalHistoryRecord[],
  before: readonly CanonicalHistoryRecord[],
): boolean {
  if (isSettledHistoryPrefix(records)) return false;
  const after = unsettledToolRecordKeys(records);
  const existing = new Set(unsettledToolRecordKeys(before));
  return after.some((key) => !existing.has(key));
}
