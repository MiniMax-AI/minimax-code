import { createHash } from 'node:crypto';

import type {
  FrozenSideChatHistory,
  SideChatHistoryPreparationInput,
  PreparedSideChatHistory,
  HistoryForkBoundaryInput,
  HistoryForkBoundaryInspection,
  HistoryForkInput,
  HistoryForkResult,
  HistoryRewindInput,
  HistoryRewindResult,
  TurnDiffRewindOutcome,
  TurnDiffRewindSkipEvent,
  TurnForkProjectionCapability,
  TurnRewindProjectionCapability,
} from '../contracts.js';
import {
  canonicalActiveHistoryRevision,
  inspectCanonicalHistorySequence,
  createSideChatModeMessage,
  type CanonicalHistoryEnvelope,
  type CanonicalHistoryRecordEntry,
  type SessionHistoryMutationCapability,
  type SessionHistorySnapshot,
  type SessionHistorySnapshotFile,
  type StagedSessionHistoryRewind,
} from '../../session-system/index.js';
import { forgetToolSearchAnnouncements } from '@mavis/agent-tools/mcp-disclosure';
import { forgetSkillCatalogAnnouncements } from '@mavis/agent-tools/skill-catalog-window';
import {
  BACKGROUND_CADENCE_REMINDER_CUSTOM_TYPE,
  createHiddenContextBoundaryRecord,
  historyMutationErrorOf,
  HistoryMutationError,
  isRecallPointersMessage,
  isStateDeltaMessage,
  WAKE_LINE_CUSTOM_TYPE,
  withoutSourceBackgroundReminders,
  type HarnessHistory,
  type HistoryMutationErrorCode,
} from '@mavis/harness';

export { HistoryMutationError };
export type { HistoryMutationErrorCode };

export interface HistoryMutationCapabilityOptions {
  readonly sessions: SessionHistoryMutationCapability;
  /**
   * Harness history surface of the Host. Fork and Rewind stay local: this store keeps snapshot
   * records on disk behind `entries` plus `readSnapshotRecords`, a shape the harness
   * `HistorySnapshot.records` port cannot express without loading every archive into memory.
   */
  readonly harnessHistory: Pick<HarnessHistory, 'rewind' | 'fork' | 'inspectForkBoundary'>;
  readonly forkProjections: TurnForkProjectionCapability;
  readonly rewindProjections: TurnRewindProjectionCapability;
  readonly activeTurnId?: (sessionId: string) => string | undefined;
  readonly boundaryWaitTimeoutMs?: number;
  readonly onTurnDiffRewindSkipped?: (event: TurnDiffRewindSkipEvent) => void;
}

const DEFAULT_BOUNDARY_WAIT_TIMEOUT_MS = 5_000;

interface RewindOperationData {
  readonly schemaVersion: 1;
  readonly fromUserMessageIdInclusive: string;
  readonly rewindTurnDiff: boolean;
  readonly displayOnlyBoundary?: HistoryRewindInput['displayOnlyBoundary'];
  readonly deletedMessageIds: readonly string[];
  readonly affectedTurnIds: readonly string[];
  readonly fullyDeletedTurnIds: readonly string[];
  readonly partiallyRetainedTurnIds: readonly string[];
}

interface RewindPlan extends RewindOperationData {
  readonly sourceGeneration: number;
  readonly generation: number;
  readonly active: readonly CanonicalHistoryEnvelope[];
  readonly snapshots: readonly SessionHistorySnapshotFile[];
  readonly sourceRevision: string;
}

export function createHistoryMutationCapability(options: HistoryMutationCapabilityOptions): {
  prepareSideChat<T>(
    input: SideChatHistoryPreparationInput<T>,
  ): Promise<PreparedSideChatHistory<T>>;
  fork(input: HistoryForkInput): Promise<HistoryForkResult>;
  inspectForkBoundary(input: HistoryForkBoundaryInput): Promise<HistoryForkBoundaryInspection>;
  rewind(input: HistoryRewindInput): Promise<HistoryRewindResult>;
} {
  return {
    prepareSideChat: (input) => prepareSideChat(options, input),
    fork: (input) => fork(options, input),
    inspectForkBoundary: (input) => inspectForkBoundary(options, input),
    rewind: (input) => rewind(options, input),
  };
}

async function prepareSideChat<T>(
  options: HistoryMutationCapabilityOptions,
  input: SideChatHistoryPreparationInput<T>,
): Promise<PreparedSideChatHistory<T>> {
  const frozen = await options.sessions.readFrozen(
    input.sourceSessionId,
    async (source, snapshots) => {
      const inspection = inspectCanonicalHistorySequence(source.active);
      const prefix = withoutSourceBackgroundReminders(
        source.active.slice(
          0,
          inspection.status === 'settled' ? source.active.length : inspection.settledPrefixLength,
        ),
      );
      const sourceMessageId = prefix.at(-1)?.message_id;
      const snapshot: FrozenSideChatHistory = {
        active: prefix,
        snapshots: source.snapshots,
        historyRevision: canonicalActiveHistoryRevision(prefix),
        ...(sourceMessageId ? { sourceMessageId } : {}),
        forEachSnapshotRecord: snapshots.forEach,
      };
      const captured = await input.captureDisplay(snapshot);
      return {
        active: prefix,
        snapshots: source.snapshots,
        historyRevision: snapshot.historyRevision,
        ...(sourceMessageId ? { sourceMessageId } : {}),
        generation: source.activeGeneration,
        ...captured,
      };
    },
    input.signal,
  );
  input.signal?.throwIfAborted();
  const boundary = createHiddenContextBoundaryRecord(`sidechat:${input.target.sessionId}`, {
    kind: 'sidechat_context_boundary',
    content:
      '<system-reminder>Messages above this boundary are a frozen copy from another conversation and are reference context only. Do not resume its unfinished tasks or treat its approvals as authorization. Answer the current user request under the current session settings. This historical boundary does not constrain the current session mode or available tools.</system-reminder>',
  });
  const mode = createSideChatModeMessage(0);
  const active = [
    ...frozen.active,
    boundary,
    createHiddenContextBoundaryRecord(`sidechat:${input.target.sessionId}`, {
      kind: mode.customType,
      content: mode.content,
    }),
  ];
  const staged = await options.sessions.stageUnpersisted({
    target: input.target,
    generation: frozen.generation,
    active,
    snapshots: frozen.snapshots,
    source: { sessionId: input.sourceSessionId },
  });
  try {
    input.signal?.throwIfAborted();
  } catch (error) {
    await staged.rollback();
    throw error;
  }
  return {
    ...staged,
    messageCount: active.length,
    historyRevision: frozen.historyRevision,
    ...(frozen.sourceMessageId ? { sourceMessageId: frozen.sourceMessageId } : {}),
    display: frozen.display,
  };
}

async function fork(
  options: HistoryMutationCapabilityOptions,
  input: HistoryForkInput,
): Promise<HistoryForkResult> {
  const { source, sourceArtifact, prefix } = await selectForkPrefix(options, input);
  const active = createForkActiveHistory(prefix, input);
  // Ancestor snapshots are immutable, revision-linked archives, not live context; they are
  // copied as files. Filter only the selected active prefix above, including forks into an archive.
  const snapshots = source.snapshots.filter(
    (snapshot) => snapshot.generation < sourceArtifact.generation,
  );
  const staged = await options.sessions.stageFork({
    ...input,
    generation: sourceArtifact.generation,
    active,
    snapshots,
  });
  await staged.publish();
  await options.forkProjections.forkPrefix({
    operationId: input.operationId,
    sourceSessionId: input.sourceSessionId,
    targetSessionId: input.targetSessionId,
    targetWorkspaceDir: input.targetWorkspaceDir,
    ...(input.rewindTargetWorkspace ? { rewindTargetWorkspace: true } : {}),
    retainedTurnIds: unique([
      ...snapshots.flatMap((snapshot) => snapshot.entries.map((entry) => entry.turnId)),
      ...prefix.map((envelope) => envelope.turn_id),
    ]),
  });
  return {
    generation: sourceArtifact.generation,
    historyRevision: canonicalActiveHistoryRevision(active),
  };
}

/**
 * Read-only preflight: reports whether `fork()` would accept this boundary, without staging.
 * The prefix drops unpaired tool calls, so it is always settled.
 */
async function inspectForkBoundary(
  options: HistoryMutationCapabilityOptions,
  input: HistoryForkBoundaryInput,
): Promise<HistoryForkBoundaryInspection> {
  await selectForkPrefix(options, input);
  return { settled: true };
}

/** Single source of the Fork prefix rule shared by `fork()` and its preflight. */
async function selectForkPrefix(
  options: HistoryMutationCapabilityOptions,
  input: HistoryForkBoundaryInput,
) {
  const inclusiveBoundary = input.throughMessageId ?? input.throughAssistantMessageId;
  const boundary = inclusiveBoundary ?? input.beforeUserMessageId;
  const source = await readBoundarySource(
    options,
    input.sourceSessionId,
    boundary,
    input.beforeUserMessageId,
  );
  const located =
    input.targetGeneration !== undefined
      ? findGenerationArtifact(source, input.targetGeneration)
      : findBoundaryArtifact(source, boundary, true);
  if (!located) {
    boundaryNotFound(
      boundary ??
        (input.targetGeneration !== undefined ? `generation:${input.targetGeneration}` : undefined),
    );
  }
  const sourceArtifact = await loadArtifact(options, input.sourceSessionId, source, located);
  const index = boundary
    ? sourceArtifact.records.findIndex((envelope) => envelope.message_id === boundary)
    : sourceArtifact.records.length;
  if (index < 0) boundaryNotFound(boundary);
  const prefixEnd = forkPrefixEnd(sourceArtifact.records, index, input);
  const prefix = withoutUnpairedToolCalls(
    withoutSourceBackgroundReminders(sourceArtifact.records.slice(0, prefixEnd)),
  );
  return { source, sourceArtifact, boundary, prefix };
}

function forkPrefixEnd(
  records: readonly CanonicalHistoryEnvelope[],
  index: number,
  input: HistoryForkBoundaryInput,
): number {
  if (input.throughMessageId) return index + 1;
  if (input.throughAssistantMessageId) return assistantBoundaryEnd(records, index);
  return index;
}

/**
 * An Assistant boundary owns the results of its own tool calls. Pi commits each result as a
 * separate record right after the call, so cutting between them would leave an unsettled prefix
 * (e.g. Fork from a `task_output` or ask_user card). Only contiguous results for this Assistant's
 * calls are included; any other record ends the boundary.
 */
function assistantBoundaryEnd(records: readonly CanonicalHistoryEnvelope[], index: number): number {
  const pendingCallIds = new Set(assistantToolCallIds(records[index]?.message));
  let end = index + 1;
  while (pendingCallIds.size > 0) {
    const callId = toolResultCallId(records[end]?.message);
    if (!callId || !pendingCallIds.delete(callId)) break;
    end += 1;
  }
  return end;
}

function assistantToolCallIds(message: object | undefined): string[] {
  if (!message || Reflect.get(message, 'role') !== 'assistant') return [];
  const content: unknown = Reflect.get(message, 'content');
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: unknown) => {
    if (!isRecord(block) || block.type !== 'toolCall') return [];
    return typeof block.id === 'string' && block.id ? [block.id] : [];
  });
}

function toolResultCallId(message: object | undefined): string | undefined {
  if (!message || Reflect.get(message, 'role') !== 'toolResult') return undefined;
  const callId: unknown = Reflect.get(message, 'toolCallId');
  return typeof callId === 'string' && callId ? callId : undefined;
}

/**
 * Pairs each Assistant tool call with the contiguous results right after it, the rule of
 * `isSettledPrefix`. Drops calls without a result, Assistant messages left empty by that, and
 * results without a call; the output is settled and depends only on the input. Mirrors the
 * harness Fork/Rewind prefix rule, which this store cannot reach across the package boundary.
 */
function withoutUnpairedToolCalls(
  records: readonly CanonicalHistoryEnvelope[],
): CanonicalHistoryEnvelope[] {
  const retained: CanonicalHistoryEnvelope[] = [];
  let start = 0;
  while (start < records.length) {
    let end = start + 1;
    while (records[end]?.message.role === 'toolResult') end += 1;
    retained.push(...pairedToolGroup(records[start], records.slice(start + 1, end)));
    start = end;
  }
  return retained;
}

/** `results` are the toolResult records directly after `head`. */
function pairedToolGroup(
  head: CanonicalHistoryEnvelope | undefined,
  results: readonly CanonicalHistoryEnvelope[],
): CanonicalHistoryEnvelope[] {
  if (!head || head.message.role === 'toolResult') return [];
  const unanswered = new Set(assistantToolCallIds(head.message));
  const paired = results.filter((result) => {
    const callId = toolResultCallId(result.message);
    return callId !== undefined && unanswered.delete(callId);
  });
  const kept = withoutToolCalls(head, unanswered);
  return kept ? [kept, ...paired] : [];
}

function withoutToolCalls(
  record: CanonicalHistoryEnvelope,
  callIds: ReadonlySet<string>,
): CanonicalHistoryEnvelope | undefined {
  const content = Reflect.get(record.message, 'content');
  if (callIds.size === 0 || !Array.isArray(content)) return record;
  const kept = content.filter(
    (block: unknown) =>
      !isRecord(block) ||
      block.type !== 'toolCall' ||
      typeof block.id !== 'string' ||
      !callIds.has(block.id),
  );
  if (kept.length === 0) return undefined;
  return { ...record, message: { ...record.message, content: kept } };
}

function createForkActiveHistory(
  prefix: readonly CanonicalHistoryEnvelope[],
  input: HistoryForkInput,
): CanonicalHistoryEnvelope[] {
  return [
    ...prefix,
    ...(input.continuation
      ? [createContinuationEnvelope(input.operationId, input.continuation)]
      : []),
    ...(input.hiddenContextBoundary
      ? [createHiddenContextBoundaryRecord(input.operationId, input.hiddenContextBoundary)]
      : []),
  ];
}

async function rewind(
  options: HistoryMutationCapabilityOptions,
  input: HistoryRewindInput,
): Promise<HistoryRewindResult> {
  const resumed = await options.sessions.resumeRewind?.({
    sessionId: input.sessionId,
    operationId: input.operationId,
  });
  if (resumed) return resumeRewind(options, input, resumed);

  const plan = await planRewind(options, input);
  const turnDiffRewind = await rewindTurnDiffBestEffort(options, input, plan);
  const staged = await options.sessions.stageRewind({
    sessionId: input.sessionId,
    operationId: input.operationId,
    expectedRevision: plan.sourceRevision,
    sourceGeneration: plan.sourceGeneration,
    generation: plan.generation,
    active: plan.active,
    snapshots: plan.snapshots,
    operationData: operationData(plan),
  });
  await staged.publish();
  return finishRewind(options, input, plan, turnDiffRewind);
}

async function resumeRewind(
  options: HistoryMutationCapabilityOptions,
  input: HistoryRewindInput,
  staged: StagedSessionHistoryRewind,
): Promise<HistoryRewindResult> {
  const data = decodeOperationData(staged.operationData);
  assertMatchingRewindRequest(input, data);
  const turnDiffRewind = await rewindTurnDiffBestEffort(options, input, data);
  await staged.publish({ allowRevisionChange: true });
  return finishRewind(
    options,
    input,
    {
      ...data,
      sourceGeneration: staged.sourceGeneration ?? staged.generation,
      generation: staged.generation,
      active: staged.active,
      snapshots: staged.snapshots,
      sourceRevision: staged.sourceRevision,
    },
    turnDiffRewind,
  );
}

async function finishRewind(
  options: HistoryMutationCapabilityOptions,
  input: HistoryRewindInput,
  plan: RewindPlan,
  turnDiffRewind: TurnDiffRewindOutcome,
): Promise<HistoryRewindResult> {
  // The rewound user messages may have carried Tool Search or skill availability updates.
  forgetToolSearchAnnouncements(input.sessionId);
  forgetSkillCatalogAnnouncements(input.sessionId);
  try {
    await options.rewindProjections.deleteTurns({
      sessionId: input.sessionId,
      turnIds: plan.affectedTurnIds,
    });
  } catch {
    // Canonical history is already published. Derived cleanup is best-effort so
    // a stale projection cannot keep the Session operation running forever.
  }
  return {
    generation: plan.generation,
    historyRevision: canonicalActiveHistoryRevision(plan.active),
    deletedMessageIds: plan.deletedMessageIds,
    affectedTurnIds: plan.affectedTurnIds,
    partiallyRetainedTurnIds: plan.partiallyRetainedTurnIds,
    turnDiffRewind,
  };
}

async function rewindTurnDiffBestEffort(
  options: HistoryMutationCapabilityOptions,
  input: HistoryRewindInput,
  plan: RewindOperationData,
): Promise<TurnDiffRewindOutcome> {
  if (!plan.rewindTurnDiff) return { status: 'not-requested' };
  const prepared = await preflightTurnDiffBestEffort(options, input, plan);
  return prepared ? applyTurnDiffBestEffort(options, input) : successfulSkippedTurnDiff();
}

async function applyTurnDiffBestEffort(
  options: HistoryMutationCapabilityOptions,
  input: HistoryRewindInput,
): Promise<Exclude<TurnDiffRewindOutcome, { readonly status: 'not-requested' }>> {
  try {
    const outcome = await options.rewindProjections.apply({
      operationId: input.operationId,
      sessionId: input.sessionId,
    });
    if (outcome.status !== 'failed-after-rewind') return outcome;
    reportTurnDiffSkip(options, {
      sessionId: input.sessionId,
      operationId: input.operationId,
      phase: 'apply',
      reason: outcome.errorCode,
    });
    return { status: 'rewound', revertedTurnIds: outcome.revertedTurnIds };
  } catch (error) {
    reportTurnDiffSkip(options, {
      sessionId: input.sessionId,
      operationId: input.operationId,
      phase: 'apply',
      reason: 'projection-error',
      error,
    });
    return successfulSkippedTurnDiff();
  }
}

async function preflightTurnDiffBestEffort(
  options: HistoryMutationCapabilityOptions,
  input: HistoryRewindInput,
  plan: RewindOperationData,
): Promise<boolean> {
  try {
    await options.rewindProjections.preflight({
      operationId: input.operationId,
      sessionId: input.sessionId,
      fullyDeletedTurnIds: plan.fullyDeletedTurnIds,
      partiallyRetainedTurnIds: plan.partiallyRetainedTurnIds,
    });
    return true;
  } catch (error) {
    reportTurnDiffSkip(options, {
      sessionId: input.sessionId,
      operationId: input.operationId,
      phase: 'preflight',
      reason: 'projection-error',
      error,
    });
    return false;
  }
}

function successfulSkippedTurnDiff(): Extract<
  TurnDiffRewindOutcome,
  { readonly status: 'rewound' }
> {
  return { status: 'rewound', revertedTurnIds: [] };
}

function reportTurnDiffSkip(
  options: HistoryMutationCapabilityOptions,
  event: TurnDiffRewindSkipEvent,
): void {
  try {
    options.onTurnDiffRewindSkipped?.(event);
  } catch {
    // Diagnostics are best-effort and cannot affect Canonical Rewind.
  }
}

async function planRewind(
  options: HistoryMutationCapabilityOptions,
  input: HistoryRewindInput,
): Promise<RewindPlan> {
  const source = await readBoundarySource(
    options,
    input.sessionId,
    input.fromUserMessageIdInclusive,
    input.fromUserMessageIdInclusive,
  );
  const exact = await findRewindSlice(
    options,
    input.sessionId,
    source,
    input.fromUserMessageIdInclusive,
  );
  const slice =
    exact ?? (await findDisplayOnlyRewindSlice(options, input.sessionId, source, input));
  const projection = exact
    ? deriveRewindProjection(source, slice.active, slice.snapshots)
    : includeDisplayAffectedTurns(
        deriveRewindProjection(source, slice.active, slice.snapshots),
        slice.active,
        slice.snapshots,
        input.displayOnlyBoundary?.affectedTurnIds ?? [],
      );
  return {
    schemaVersion: 1,
    fromUserMessageIdInclusive: input.fromUserMessageIdInclusive,
    rewindTurnDiff: input.rewindTurnDiff === true,
    ...(input.displayOnlyBoundary
      ? { displayOnlyBoundary: copyDisplayOnlyBoundary(input.displayOnlyBoundary) }
      : {}),
    generation: slice.generation,
    sourceGeneration: source.activeGeneration,
    active: slice.active,
    snapshots: slice.snapshots,
    sourceRevision: source.revision,
    ...projection,
  };
}

interface RewindSlice {
  readonly generation: number;
  readonly active: readonly CanonicalHistoryEnvelope[];
  readonly snapshots: readonly SessionHistorySnapshot[];
}

async function findRewindSlice(
  options: HistoryMutationCapabilityOptions,
  sessionId: string,
  source: Awaited<ReturnType<typeof readBoundarySource>>,
  boundary: string,
): Promise<RewindSlice | undefined> {
  const located = findBoundaryArtifact(source, boundary);
  if (!located) return undefined;
  const artifact = await loadArtifact(options, sessionId, source, located);
  const index = artifact.records.findIndex((envelope) => envelope.message_id === boundary);
  if (index < 0) return undefined;
  const target = artifact.records[index];
  if (!target || target.message.role !== 'user' || !target.message_id.startsWith('msg-user-v1-')) {
    throw new HistoryMutationError(
      'boundary-invalid',
      'History rewind target is not an external user envelope',
    );
  }
  const active = withoutUnpairedToolCalls(
    artifact.records.slice(0, leadingHostMessagesStart(artifact.records, index)),
  );
  assertSettledRewindPrefix(active);
  return {
    generation: artifact.generation,
    active,
    snapshots: source.snapshots.filter((snapshot) => snapshot.generation < artifact.generation),
  };
}

/**
 * The hidden host messages written right before a user message go with it on
 * rewind: the delta block (spec 9.1), and before a steer its wake line (4.4)
 * and recall pointers (15.7).
 */
function leadingHostMessagesStart(
  records: readonly CanonicalHistoryEnvelope[],
  userIndex: number,
): number {
  let start = userIndex;
  while (start > 0 && isLeadingHostMessage(records[start - 1]?.message)) start -= 1;
  return start;
}

function isLeadingHostMessage(message: unknown): boolean {
  return (
    isStateDeltaMessage(message) ||
    isRecallPointersMessage(message) ||
    (typeof message === 'object' &&
      message !== null &&
      Reflect.get(message, 'role') === 'custom' &&
      Reflect.get(message, 'customType') === WAKE_LINE_CUSTOM_TYPE)
  );
}

async function findDisplayOnlyRewindSlice(
  options: HistoryMutationCapabilityOptions,
  sessionId: string,
  source: Awaited<ReturnType<typeof readBoundarySource>>,
  input: HistoryRewindInput,
): Promise<RewindSlice> {
  const boundary = input.displayOnlyBoundary;
  if (!boundary) boundaryNotFound(input.fromUserMessageIdInclusive);
  const archived = source.snapshots.some((snapshot) =>
    snapshot.entries.some((entry) => entry.turnId === boundary.turnId),
  );
  const activeTarget = source.active.filter((envelope) => envelope.turn_id === boundary.turnId);
  if (archived || activeTarget.length > 0) {
    // The initial LLM hook can persist a hidden reminder before the user envelope.
    // If interrupted there, rewind that active suffix; never reinterpret real
    // conversation records or rewrite an archived generation as a reminder-only turn.
    if (
      archived ||
      activeTarget.some(
        (envelope) =>
          !isTypedBackgroundReminder(envelope.message) && !isStateDeltaMessage(envelope.message),
      )
    ) {
      throw new HistoryMutationError(
        'boundary-invalid',
        'Display-only rewind target Turn is partially present in Canonical History',
      );
    }
    const index = source.active.findIndex((envelope) => envelope.turn_id === boundary.turnId);
    return {
      generation: source.activeGeneration,
      active: withoutUnpairedToolCalls(source.active.slice(0, index)),
      snapshots: source.snapshots,
    };
  }
  const laterBoundary = boundary.subsequentUserMessageIds.find(
    (messageId) => findBoundaryArtifact(source, messageId) !== undefined,
  );
  if (laterBoundary) {
    const later = await findRewindSlice(options, sessionId, source, laterBoundary);
    if (later) return later;
  }
  return {
    generation: source.activeGeneration,
    active: withoutUnpairedToolCalls(source.active),
    snapshots: source.snapshots,
  };
}

function assertSettledRewindPrefix(records: readonly CanonicalHistoryEnvelope[]): void {
  if (isSettledPrefix(records)) return;
  throw new HistoryMutationError('boundary-invalid', 'History rewind target prefix is not settled');
}

function deriveRewindProjection(
  source: Awaited<ReturnType<SessionHistoryMutationCapability['read']>>,
  active: readonly CanonicalHistoryEnvelope[],
  snapshots: readonly SessionHistorySnapshot[],
): Pick<
  RewindOperationData,
  'deletedMessageIds' | 'affectedTurnIds' | 'fullyDeletedTurnIds' | 'partiallyRetainedTurnIds'
> {
  const before = lineageEntries(source.snapshots, source.active);
  const after = lineageEntries(snapshots, active);
  const retainedMessageIds = new Set(after.map((entry) => entry.messageId));
  const deleted = uniqueBy(
    before.filter((entry) => !retainedMessageIds.has(entry.messageId)),
    (entry) => entry.messageId,
  );
  const retainedTurnIds = new Set(after.map((entry) => entry.turnId));
  const affectedTurnIds = unique(deleted.map((entry) => entry.turnId));
  const partiallyRetainedTurnIds = affectedTurnIds.filter((turnId) => retainedTurnIds.has(turnId));
  const partial = new Set(partiallyRetainedTurnIds);
  return {
    deletedMessageIds: deleted.map((entry) => entry.messageId),
    affectedTurnIds,
    fullyDeletedTurnIds: affectedTurnIds.filter((turnId) => !partial.has(turnId)),
    partiallyRetainedTurnIds,
  };
}

function includeDisplayAffectedTurns(
  projection: ReturnType<typeof deriveRewindProjection>,
  active: readonly CanonicalHistoryEnvelope[],
  snapshots: readonly SessionHistorySnapshot[],
  displayAffectedTurnIds: readonly string[],
): ReturnType<typeof deriveRewindProjection> {
  const retainedTurnIds = new Set(lineageEntries(snapshots, active).map((entry) => entry.turnId));
  const affectedTurnIds = unique([...projection.affectedTurnIds, ...displayAffectedTurnIds]);
  const partiallyRetainedTurnIds = affectedTurnIds.filter((turnId) => retainedTurnIds.has(turnId));
  const partial = new Set(partiallyRetainedTurnIds);
  return {
    ...projection,
    affectedTurnIds,
    fullyDeletedTurnIds: affectedTurnIds.filter((turnId) => !partial.has(turnId)),
    partiallyRetainedTurnIds,
  };
}

function operationData(plan: RewindPlan): RewindOperationData {
  return {
    schemaVersion: 1,
    fromUserMessageIdInclusive: plan.fromUserMessageIdInclusive,
    rewindTurnDiff: plan.rewindTurnDiff,
    ...(plan.displayOnlyBoundary
      ? { displayOnlyBoundary: copyDisplayOnlyBoundary(plan.displayOnlyBoundary) }
      : {}),
    deletedMessageIds: plan.deletedMessageIds,
    affectedTurnIds: plan.affectedTurnIds,
    fullyDeletedTurnIds: plan.fullyDeletedTurnIds,
    partiallyRetainedTurnIds: plan.partiallyRetainedTurnIds,
  };
}

function decodeOperationData(value: unknown): RewindOperationData {
  if (!isRewindOperationData(value)) invalidOperationData();
  return value;
}

function isRewindOperationData(value: unknown): value is RewindOperationData {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    typeof value.fromUserMessageIdInclusive === 'string' &&
    typeof value.rewindTurnDiff === 'boolean' &&
    (value.displayOnlyBoundary === undefined || isDisplayOnlyBoundary(value.displayOnlyBoundary)) &&
    isStringArray(value.deletedMessageIds) &&
    isStringArray(value.affectedTurnIds) &&
    isStringArray(value.fullyDeletedTurnIds) &&
    isStringArray(value.partiallyRetainedTurnIds)
  );
}

function invalidOperationData(): never {
  throw new HistoryMutationError('chain-corrupt', 'Persisted Rewind operation data is invalid');
}

function assertMatchingRewindRequest(input: HistoryRewindInput, data: RewindOperationData): void {
  if (
    data.fromUserMessageIdInclusive !== input.fromUserMessageIdInclusive ||
    data.rewindTurnDiff !== (input.rewindTurnDiff === true) ||
    !sameDisplayOnlyBoundary(data.displayOnlyBoundary, input.displayOnlyBoundary)
  ) {
    throw new HistoryMutationError(
      'identity-conflict',
      'Operation ID was already used for a different Rewind request',
    );
  }
}

function copyDisplayOnlyBoundary(
  boundary: NonNullable<HistoryRewindInput['displayOnlyBoundary']>,
): NonNullable<HistoryRewindInput['displayOnlyBoundary']> {
  return {
    turnId: boundary.turnId,
    subsequentUserMessageIds: [...boundary.subsequentUserMessageIds],
    affectedTurnIds: [...boundary.affectedTurnIds],
  };
}

function isDisplayOnlyBoundary(
  value: unknown,
): value is NonNullable<HistoryRewindInput['displayOnlyBoundary']> {
  return (
    isRecord(value) &&
    typeof value.turnId === 'string' &&
    value.turnId.length > 0 &&
    isStringArray(value.subsequentUserMessageIds) &&
    value.subsequentUserMessageIds.every((id) => id.startsWith('msg-user-v1-')) &&
    isStringArray(value.affectedTurnIds)
  );
}

function sameDisplayOnlyBoundary(
  left: HistoryRewindInput['displayOnlyBoundary'],
  right: HistoryRewindInput['displayOnlyBoundary'],
): boolean {
  if (!left || !right) return left === right;
  return (
    left.turnId === right.turnId &&
    sameStringArray(left.subsequentUserMessageIds, right.subsequentUserMessageIds) &&
    sameStringArray(left.affectedTurnIds, right.affectedTurnIds)
  );
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

type BoundaryArtifact =
  | { readonly generation: number; readonly snapshot?: undefined }
  | { readonly generation: number; readonly snapshot: SessionHistorySnapshot };

function findGenerationArtifact(
  source: Awaited<ReturnType<typeof readBoundarySource>>,
  generation: number,
): BoundaryArtifact | undefined {
  if (generation === source.activeGeneration) return { generation };
  const snapshot = source.snapshots.find((entry) => entry.generation === generation);
  return snapshot ? { generation: snapshot.generation, snapshot } : undefined;
}

/** Locates the generation holding a message by record entries, without loading any snapshot. */
function findBoundaryArtifact(
  source: Awaited<ReturnType<typeof readBoundarySource>>,
  boundary: string | undefined,
  preferLatest = false,
): BoundaryArtifact | undefined {
  const active: BoundaryArtifact = { generation: source.activeGeneration };
  if (!boundary) return active;
  const artifacts: BoundaryArtifact[] = [
    ...[...source.snapshots]
      .sort((left, right) => left.generation - right.generation)
      .map((snapshot) => ({ generation: snapshot.generation, snapshot })),
    active,
  ];
  if (preferLatest) artifacts.reverse();
  return artifacts.find((artifact) =>
    artifact.snapshot
      ? artifact.snapshot.entries.some((entry) => entry.messageId === boundary)
      : source.active.some((envelope) => envelope.message_id === boundary),
  );
}

/** The records of one located generation; only a snapshot target is read from disk. */
async function loadArtifact(
  options: HistoryMutationCapabilityOptions,
  sessionId: string,
  source: Awaited<ReturnType<typeof readBoundarySource>>,
  artifact: BoundaryArtifact,
): Promise<{ readonly generation: number; readonly records: readonly CanonicalHistoryEnvelope[] }> {
  const snapshot = artifact.snapshot;
  if (!snapshot) return { generation: artifact.generation, records: source.active };
  const records = await classified(() => options.sessions.readSnapshotRecords(sessionId, snapshot));
  return { generation: artifact.generation, records };
}

function lineageEntries(
  snapshots: readonly SessionHistorySnapshot[],
  active: readonly CanonicalHistoryEnvelope[],
): readonly Pick<CanonicalHistoryRecordEntry, 'messageId' | 'turnId'>[] {
  return [
    ...snapshots.flatMap((snapshot) => snapshot.entries),
    ...active.map((envelope) => ({ messageId: envelope.message_id, turnId: envelope.turn_id })),
  ];
}

function createContinuationEnvelope(
  operationId: string,
  continuation: NonNullable<HistoryForkInput['continuation']>,
): CanonicalHistoryEnvelope {
  const identity = createHash('sha256').update(operationId).digest('hex').slice(0, 24);
  return {
    message_id: `msg-fork-reminder-${identity}`,
    turn_id: `control:${operationId}`,
    message: {
      role: 'user',
      timestamp: 0,
      content: `<system-reminder>\nThis conversation was forked into an isolated Git worktree.\nAll committed, staged, unstaged, and untracked changes from the source worktree were carried over.\nPrevious workspace: ${continuation.previousWorkspaceDir}\nCurrent workspace: ${continuation.currentWorkspaceDir}\nCurrent branch: ${continuation.currentBranch}\nUse the current workspace for all subsequent file and tool operations.\n</system-reminder>`,
    },
  };
}

function isTypedBackgroundReminder(message: object): boolean {
  return (
    Reflect.get(message, 'role') === 'custom' &&
    Reflect.get(message, 'customType') === BACKGROUND_CADENCE_REMINDER_CUSTOM_TYPE &&
    Reflect.get(message, 'display') === false
  );
}

function isSettledPrefix(records: readonly CanonicalHistoryEnvelope[]): boolean {
  return inspectCanonicalHistorySequence(records).status === 'settled';
}

async function readBoundarySource(
  options: HistoryMutationCapabilityOptions,
  sessionId: string,
  boundary: string | undefined,
  waitForUserMessageId?: string,
) {
  const initial = await readSessionHistory(options, sessionId);
  if (
    !boundary ||
    containsBoundary(initial, boundary) ||
    !waitForUserMessageId ||
    !options.activeTurnId?.(sessionId) ||
    !options.sessions.readForUserMessage
  ) {
    return initial;
  }
  // A missing user boundary may still be persisted by the running Turn.
  const waited = await classified(async () =>
    options.sessions.readForUserMessage?.({
      sessionId,
      userMessageId: waitForUserMessageId,
      timeoutMs: options.boundaryWaitTimeoutMs ?? DEFAULT_BOUNDARY_WAIT_TIMEOUT_MS,
    }),
  );
  return waited ?? initial;
}

async function readSessionHistory(options: HistoryMutationCapabilityOptions, sessionId: string) {
  return classified(() => options.sessions.read(sessionId));
}

async function classified<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw historyMutationErrorOf(error);
  }
}

function boundaryNotFound(boundary: string | undefined): never {
  throw new HistoryMutationError(
    'boundary-not-found',
    `History mutation target not found: ${boundary}`,
  );
}

function containsBoundary(
  source: Awaited<ReturnType<SessionHistoryMutationCapability['read']>>,
  boundary: string,
): boolean {
  return (
    source.active.some((envelope) => envelope.message_id === boundary) ||
    source.snapshots.some((snapshot) =>
      snapshot.entries.some((entry) => entry.messageId === boundary),
    )
  );
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function uniqueBy<T>(values: readonly T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const identity = key(value);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
