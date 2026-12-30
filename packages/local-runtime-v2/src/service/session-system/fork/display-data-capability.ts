import { safeCompactionId } from '@mavis/harness';
import type { SessionHistoryMutationCapability } from '../messages/history/mutation/session-history-mutation-adapter.js';
import type { DisplayMessageRecord, MessageRepository } from '../messages/repo/contract.js';
import { isSettledCompactionDisplayRow } from '../shared/user-message-id.js';
import { logger } from '../../../infra/logging/logger.js';
import { resolveForkDisplayBoundary, type ForkDisplayBoundary } from './display-boundary.js';
import { resolveSideHistoryBoundary } from './side-history-boundary.js';

type HistoryRead = Awaited<ReturnType<SessionHistoryMutationCapability['read']>>;

const SNAPSHOT_COMPACTION_ID_RE = /^g\d{12}--([A-Za-z0-9][A-Za-z0-9._-]*)\.jsonl$/u;

function snapshotCompactionId(fileName: string): string | undefined {
  return SNAPSHOT_COMPACTION_ID_RE.exec(fileName)?.[1];
}

/** Session-owned Display boundary and projection operations used by Application Fork. */
export function createSessionForkDisplayCapability(
  messages: MessageRepository,
  historyMutation: SessionHistoryMutationCapability,
) {
  return {
    list: async (sessionId: string) => (await messages.list(sessionId)).messages,
    boundary: {
      resolve: ({
        sessionId,
        assistantDisplayMessageId,
        sideHistory,
      }: {
        readonly sessionId: string;
        readonly assistantDisplayMessageId?: string;
        readonly sideHistory?: { readonly throughMessageId?: string };
      }) =>
        resolveForkBoundary({
          messages,
          historyMutation,
          sessionId,
          assistantDisplayMessageId,
          sideHistory,
        }),
    },
    probePrefix: (input: ForkDisplayPrefixProbe) => probeDisplayPrefix(messages, input),
    copyPrefix: (input: Parameters<MessageRepository['copyPrefix']>[0]) =>
      messages.copyPrefix(input),
    copyPrefixAndAppendForkOrigin: (
      input: Parameters<MessageRepository['copyPrefixAndAppendForkOrigin']>[0],
    ) => messages.copyPrefixAndAppendForkOrigin(input),
    appendForkOrigin: (input: Parameters<MessageRepository['appendForkOrigin']>[0]) =>
      messages.appendForkOrigin(input),
    latestRevision: (sessionId: string) => messages.latestDisplayRowId(sessionId),
    deleteSession: (sessionId: string) => messages.deleteSessionData(sessionId),
  };
}

async function resolveForkBoundary({
  messages,
  historyMutation,
  sessionId,
  assistantDisplayMessageId,
  sideHistory,
}: {
  readonly messages: MessageRepository;
  readonly historyMutation: SessionHistoryMutationCapability;
  readonly sessionId: string;
  readonly assistantDisplayMessageId?: string;
  readonly sideHistory?: { readonly throughMessageId?: string };
}) {
  const display = messages.listForkBoundaryRows
    ? await messages.listForkBoundaryRows(sessionId, assistantDisplayMessageId)
    : (await messages.list(sessionId)).messages;
  const boundary = resolveForkDisplayBoundary(display, assistantDisplayMessageId);
  if (!boundary.assistant || boundary.assistantIndex < 0) return undefined;
  if (sideHistory) {
    return resolveSideHistoryResult({
      historyMutation,
      sessionId,
      display,
      boundary,
      throughMessageId: sideHistory.throughMessageId,
    });
  }
  return resolveStandardBoundaryResult({
    messages,
    historyMutation,
    sessionId,
    assistantDisplayMessageId,
    display,
    boundary,
  });
}

async function resolveSideHistoryResult({
  historyMutation,
  sessionId,
  display,
  boundary,
  throughMessageId,
}: {
  readonly historyMutation: SessionHistoryMutationCapability;
  readonly sessionId: string;
  readonly display: readonly DisplayMessageRecord[];
  readonly boundary: ForkDisplayBoundary;
  readonly throughMessageId: string | undefined;
}) {
  const history = await historyMutation.read(sessionId);
  const messageId = await resolveReadableSideHistoryBoundary(
    historyMutation,
    sessionId,
    history,
    throughMessageId,
  );
  return {
    ...baseBoundaryFields(display, boundary),
    canonicalBoundaryReachable: messageId !== undefined,
    ...(messageId ? { sideHistoryMessageId: messageId } : {}),
  };
}

async function maybeRefreshCompactionBoundary(input: {
  readonly messages: MessageRepository;
  readonly sessionId: string;
  readonly assistantDisplayMessageId?: string;
  readonly history: HistoryRead | undefined;
  readonly display: readonly DisplayMessageRecord[];
  readonly boundary: ForkDisplayBoundary;
}): Promise<{
  readonly display: readonly DisplayMessageRecord[];
  readonly boundary: ForkDisplayBoundary;
}> {
  const { messages, sessionId, assistantDisplayMessageId, history, display, boundary } = input;
  const compaction = boundary.compaction;
  const listRows = messages.listForkBoundaryRows;
  if (!compaction || !history || !listRows) return { display, boundary };
  const matchedDirectly =
    matchGenerationByCompactionId(history, compaction) !== undefined ||
    matchGenerationByCommittedRevision(history, compaction) !== undefined;
  if (matchedDirectly) return { display, boundary };
  const refreshedDisplay = await listRows.call(messages, sessionId, assistantDisplayMessageId, {
    includeAllCompactions: true,
  });
  const refreshedBoundary = resolveForkDisplayBoundary(refreshedDisplay, assistantDisplayMessageId);
  return {
    display: refreshedDisplay,
    boundary:
      refreshedBoundary.assistant && refreshedBoundary.assistantIndex >= 0
        ? refreshedBoundary
        : boundary,
  };
}

async function resolveStandardBoundaryResult({
  messages,
  historyMutation,
  sessionId,
  assistantDisplayMessageId,
  display,
  boundary,
}: {
  readonly messages: MessageRepository;
  readonly historyMutation: SessionHistoryMutationCapability;
  readonly sessionId: string;
  readonly assistantDisplayMessageId?: string;
  readonly display: readonly DisplayMessageRecord[];
  readonly boundary: ForkDisplayBoundary;
}) {
  const candidates = [boundary.assistantCanonicalMessageId, boundary.beforeUserMessageId].filter(
    (candidate): candidate is string => Boolean(candidate),
  );
  const history =
    Boolean(boundary.compaction) || candidates.length > 0
      ? await historyMutation.read(sessionId)
      : undefined;
  const effective = await maybeRefreshCompactionBoundary({
    messages,
    sessionId,
    assistantDisplayMessageId,
    history,
    display,
    boundary,
  });
  const canonical = resolveCanonicalBoundary(history, effective.display, effective.boundary);
  const reachable = effective.boundary.compaction
    ? canonical.reachable
    : candidates.length === 0 ||
      canonical.reachable ||
      effective.boundary.isLatestConversationMessage;
  return {
    ...baseBoundaryFields(effective.display, effective.boundary),
    canonicalBoundaryReachable: reachable,
    ...(canonical.targetGeneration !== undefined
      ? { targetGeneration: canonical.targetGeneration }
      : {}),
    ...(canonical.assistantMessageId
      ? { assistantCanonicalMessageId: canonical.assistantMessageId }
      : {}),
    ...(canonical.beforeUserMessageId
      ? { beforeUserMessageId: canonical.beforeUserMessageId }
      : {}),
  };
}

function baseBoundaryFields(
  display: readonly DisplayMessageRecord[],
  boundary: ForkDisplayBoundary,
) {
  return {
    messages: display,
    assistant: boundary.assistant!,
    assistantIndex: boundary.assistantIndex,
    throughDisplayIndex: boundary.throughDisplayIndex,
    ...(boundary.throughDisplayMessageId
      ? { throughDisplayMessageId: boundary.throughDisplayMessageId }
      : {}),
    isLatestConversationMessage: boundary.isLatestConversationMessage,
  };
}

async function resolveReadableSideHistoryBoundary(
  historyMutation: SessionHistoryMutationCapability,
  sessionId: string,
  history: HistoryRead,
  throughMessageId: string | undefined,
): Promise<string | undefined> {
  try {
    return await resolveSideHistoryBoundary(history, throughMessageId, (snapshot) =>
      historyMutation.readSnapshotRecords(sessionId, snapshot),
    );
  } catch (error) {
    logger.warn(
      { sessionId, error: error instanceof Error ? error.message : String(error) },
      'Side history boundary snapshot could not be read',
    );
    return undefined;
  }
}

function resolveCanonicalBoundary(
  history: HistoryRead | undefined,
  display: readonly DisplayMessageRecord[],
  boundary: ForkDisplayBoundary,
): ResolvedCanonicalBoundary {
  if (boundary.compaction) {
    return resolveCompactedCanonicalBoundary(history, display, boundary, boundary.compaction);
  }
  if (hasCanonicalBoundary(history, boundary.assistantCanonicalMessageId)) {
    return {
      reachable: true,
      assistantMessageId: boundary.assistantCanonicalMessageId,
      beforeUserMessageId: undefined,
    };
  }
  if (hasCanonicalBoundary(history, boundary.beforeUserMessageId)) {
    return {
      reachable: true,
      assistantMessageId: undefined,
      beforeUserMessageId: boundary.beforeUserMessageId,
    };
  }
  return {
    reachable: false,
    assistantMessageId: boundary.assistantCanonicalMessageId,
    beforeUserMessageId: boundary.assistantCanonicalMessageId
      ? undefined
      : boundary.beforeUserMessageId,
  };
}

function resolveCompactedCanonicalBoundary(
  history: HistoryRead | undefined,
  display: readonly DisplayMessageRecord[],
  boundary: ForkDisplayBoundary,
  compaction: DisplayMessageRecord,
): ResolvedCanonicalBoundary {
  const targetGeneration = resolveCompactionTargetGeneration(history, display, compaction);
  if (targetGeneration === undefined) {
    return {
      reachable: false,
      assistantMessageId: boundary.assistantCanonicalMessageId,
      beforeUserMessageId: boundary.beforeUserMessageId,
    };
  }
  if (
    hasCanonicalBoundaryInGeneration(
      history,
      targetGeneration,
      boundary.assistantCanonicalMessageId,
    )
  ) {
    return {
      reachable: true,
      targetGeneration,
      assistantMessageId: boundary.assistantCanonicalMessageId,
      beforeUserMessageId: undefined,
    };
  }
  if (hasCanonicalBoundaryInGeneration(history, targetGeneration, boundary.beforeUserMessageId)) {
    return {
      reachable: true,
      targetGeneration,
      assistantMessageId: undefined,
      beforeUserMessageId: boundary.beforeUserMessageId,
    };
  }
  return {
    reachable: true,
    targetGeneration,
    assistantMessageId: undefined,
    beforeUserMessageId: undefined,
  };
}

interface ResolvedCanonicalBoundary {
  readonly reachable: boolean;
  readonly targetGeneration?: number;
  readonly assistantMessageId: string | undefined;
  readonly beforeUserMessageId: ForkDisplayBoundary['beforeUserMessageId'];
}

function hasHistoryGeneration(history: HistoryRead, generation: number): boolean {
  return (
    generation === history.activeGeneration ||
    history.snapshots.some((snapshot) => snapshot.generation === generation)
  );
}

function extractCandidateCompactionIds(compaction: DisplayMessageRecord): string[] {
  const rawMetadata =
    typeof compaction.metadata === 'object' && compaction.metadata !== null
      ? (compaction.metadata as Record<string, unknown>)
      : undefined;
  const metaId =
    typeof rawMetadata?.compactionId === 'string' && rawMetadata.compactionId.length > 0
      ? safeCompactionId(rawMetadata.compactionId)
      : undefined;
  const opId =
    typeof compaction.operationId === 'string' && compaction.operationId.length > 0
      ? compaction.operationId
      : undefined;
  return [metaId, opId, opId ? safeCompactionId(opId) : undefined].filter((id): id is string =>
    Boolean(id),
  );
}

function matchGenerationByCompactionId(
  history: HistoryRead,
  compaction: DisplayMessageRecord,
): number | undefined {
  for (const candidateId of extractCandidateCompactionIds(compaction)) {
    const archived = history.snapshots.find(
      (snapshot) => snapshotCompactionId(snapshot.fileName) === candidateId,
    );
    if (archived && hasHistoryGeneration(history, archived.generation + 1)) {
      return archived.generation + 1;
    }
  }
  return undefined;
}

function matchGenerationByCommittedRevision(
  history: HistoryRead,
  compaction: DisplayMessageRecord,
): number | undefined {
  const revision =
    typeof compaction.committedRevision === 'string' && compaction.committedRevision.length > 0
      ? compaction.committedRevision
      : undefined;
  if (!revision) return undefined;
  if (history.revision === revision) return history.activeGeneration;
  return history.snapshots.find((snapshot) => snapshot.revision === revision)?.generation;
}

function matchGenerationByPosition(
  history: HistoryRead,
  display: readonly DisplayMessageRecord[],
  compaction: DisplayMessageRecord,
): number | undefined {
  if (history.activeGeneration <= 0) return undefined;
  const completedCompactions = display.filter(isSettledCompactionDisplayRow);
  const index = completedCompactions.findIndex((message) => message.msg_id === compaction.msg_id);
  if (index < 0) return undefined;
  const trailingCount = completedCompactions.length - 1 - index;
  const candidate = Math.max(1, history.activeGeneration - trailingCount);
  return hasHistoryGeneration(history, candidate) ? candidate : undefined;
}

function resolveCompactionTargetGeneration(
  history: HistoryRead | undefined,
  display: readonly DisplayMessageRecord[],
  compaction: DisplayMessageRecord,
): number | undefined {
  if (!history) return undefined;
  return (
    matchGenerationByCompactionId(history, compaction) ??
    matchGenerationByCommittedRevision(history, compaction) ??
    matchGenerationByPosition(history, display, compaction)
  );
}

function hasCanonicalBoundaryInGeneration(
  history: HistoryRead | undefined,
  generation: number,
  messageId: string | undefined,
): boolean {
  if (!history || !messageId) return false;
  if (generation === history.activeGeneration) {
    return history.active.some((envelope) => envelope.message_id === messageId);
  }
  const snapshot = history.snapshots.find((entry) => entry.generation === generation);
  return snapshot ? snapshot.entries.some((entry) => entry.messageId === messageId) : false;
}

function hasCanonicalBoundary(
  history: HistoryRead | undefined,
  messageId: string | undefined,
): boolean {
  if (!history || !messageId) return false;
  return (
    history.active.some((envelope) => envelope.message_id === messageId) ||
    history.snapshots.some((snapshot) =>
      snapshot.entries.some((entry) => entry.messageId === messageId),
    )
  );
}

export interface ForkDisplayPrefixProbe {
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  readonly throughMessageId: string;
}

async function probeDisplayPrefix(
  messages: MessageRepository,
  input: ForkDisplayPrefixProbe,
): Promise<boolean> {
  const [source, target] = await Promise.all([
    messages.list(input.sourceSessionId),
    messages.list(input.targetSessionId),
  ]);
  const through = source.messages.findIndex((message) => message.msg_id === input.throughMessageId);
  if (through < 0) return false;
  const prefix = source.messages.slice(0, through + 1).filter((message) => !isForkOrigin(message));
  const copied = target.messages.slice(0, prefix.length);
  if (
    copied.length !== prefix.length ||
    copied.some((message, index) => message.msg_id !== prefix[index]?.msg_id)
  ) {
    return false;
  }
  return target.messages.some(
    (message) =>
      isForkOrigin(message) && message.forkOrigin?.sourceSessionId === input.sourceSessionId,
  );
}

function isForkOrigin(message: Awaited<ReturnType<MessageRepository['list']>>['messages'][number]) {
  return message.kind === 'fork-origin' || message.displayKind === 'fork-origin';
}
