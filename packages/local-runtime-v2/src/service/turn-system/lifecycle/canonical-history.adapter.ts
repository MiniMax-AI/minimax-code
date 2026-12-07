import {
  SegmentCheckpointConflictError,
  type SessionSystemOwner,
} from '../../session-system/index.js';
import {
  captureSemanticSnapshot,
  readCompactionCommitMetadata,
  SegmentPlanRefusedError,
  validateCanonicalHistoryMessages,
  type CanonicalHistoryChange,
  type CanonicalHistoryCompactionChange,
  type CanonicalHistorySnapshot,
  type DurableCanonicalHistoryProvider,
} from '@mavis/harness';

/**
 * Serves the Session System's canonical history to the AgentHost as its durable
 * history provider: every read and commit is validated, and typed compactions,
 * Turn-tail settlement and retraction map onto Session System operations.
 */
export function adaptCanonicalHistory(
  provider: SessionSystemOwner['canonicalHistory'],
  mutation: SessionSystemOwner['sessions']['historyMutation'],
): DurableCanonicalHistoryProvider {
  // The default Session provider owns deeply immutable decoded rows. Transfer
  // each message once; legacy and injected providers keep their original path.
  const transformed = Boolean(provider.withSnapshotTransform);
  if (provider.withSnapshotTransform) {
    const messages = new WeakMap<object, unknown>();
    provider = provider.withSnapshotTransform((snapshot) => {
      const owned = snapshot.messages.map((message) => {
        if (typeof message !== 'object' || message === null) return message;
        const previous = messages.get(message);
        if (previous !== undefined) return previous;
        const value = captureSemanticSnapshot(message).value;
        messages.set(message, value);
        return value;
      });
      return captureSemanticSnapshot({
        revision: snapshot.revision,
        messages: captureSemanticSnapshot(owned).value,
        identityVector: captureSemanticSnapshot(snapshot.identityVector).value,
      }).value;
    });
  }
  return {
    read: async (sessionId) => {
      const snapshot = await provider.read(sessionId);
      validateCanonicalHistoryMessages(snapshot.messages);
      return transformed
        ? (snapshot as CanonicalHistorySnapshot)
        : {
            revision: snapshot.revision,
            messages: snapshot.messages,
            identityVector: snapshot.identityVector,
          };
    },
    readActive: async (sessionId) => {
      const snapshot = await provider.readActive(sessionId);
      validateCanonicalHistoryMessages(snapshot.messages);
      return transformed
        ? (snapshot as CanonicalHistorySnapshot)
        : {
            revision: snapshot.revision,
            messages: snapshot.messages,
            identityVector: snapshot.identityVector,
          };
    },
    append: async (change) => {
      const committed = await provider.append(requireHistoryOperation(change));
      validateCanonicalHistoryMessages(committed.messages);
      return transformed
        ? (committed as CanonicalHistorySnapshot)
        : { ...committed, messages: committed.messages };
    },
    replace: async (change) => {
      const committed = await provider.replace(requireHistoryOperation(change));
      validateCanonicalHistoryMessages(committed.messages);
      return transformed
        ? (committed as CanonicalHistorySnapshot)
        : { ...committed, messages: committed.messages };
    },
    compact: async (change: CanonicalHistoryCompactionChange) => {
      const operation = requireHistoryOperation(change);
      if (operation.reason !== 'replaceMessages' || operation.operation.kind !== 'compaction') {
        throw new TypeError('Typed canonical compaction requires a compaction operation.');
      }
      const metadata = readCompactionCommitMetadata(operation.metadata);
      if (!metadata) throw new TypeError('Canonical compaction metadata is invalid.');
      const baseChange = {
        ...operation,
        reason: 'replaceMessages',
        operation: { id: operation.operation.id, kind: 'compaction' },
        compactionId: metadata.compactionId,
        summary: metadata.summary,
        ...(metadata.currentUserSourceIndex === undefined
          ? {}
          : {
              currentUserSourceIndex: metadata.currentUserSourceIndex,
              ...(metadata.placedMarkerCount === undefined
                ? {}
                : { placedMarkerCount: metadata.placedMarkerCount }),
            }),
      } as const;
      if (metadata.method === 'llm_segment_checkpoint') {
        const committed = await compactSegment(provider, {
          ...baseChange,
          method: metadata.method,
          segmentSourceIndexes: metadata.segment.sourceIndexes,
          segmentCoveredCount: metadata.segment.coveredCount,
          segmentPrefixDigest: metadata.segment.prefixDigest,
          segmentExpectedId: metadata.segment.expectedSegmentId,
        });
        validateCanonicalHistoryMessages(committed.messages);
        return { ...committed, messages: committed.messages };
      }
      const committed = await provider.compact({
        ...baseChange,
        method: metadata.method,
      });
      validateCanonicalHistoryMessages(committed.messages);
      return { ...committed, messages: committed.messages };
    },
    settleTurnTail: async (input) => {
      if (!mutation.settleTurnTail) {
        throw new TypeError('SessionSystem settleTurnTail capability is unavailable.');
      }
      const committed = await mutation.settleTurnTail({
        sessionId: input.sessionId,
        turnId: input.turnId,
        operationId: input.operation.id,
        mode: input.mode,
        approvedContent: input.approvedContent,
      });
      validateCanonicalHistoryMessages(committed.messages);
      return {
        revision: committed.revision,
        messages: committed.messages,
        identityVector: committed.identityVector,
        status: committed.status,
        deletedMessageIds: committed.deletedMessageIds,
      };
    },
    retractTurn: async (input) => {
      if (!mutation.retractTurn) {
        throw new TypeError('SessionSystem retractTurn capability is unavailable.');
      }
      const committed = await mutation.retractTurn({
        sessionId: input.sessionId,
        turnId: input.turnId,
        operationId: input.operation.id,
        reason: input.reason,
      });
      validateCanonicalHistoryMessages(committed.messages);
      return {
        revision: committed.revision,
        messages: committed.messages,
        identityVector: committed.identityVector,
        status: committed.status,
        deletedMessageIds: committed.deletedMessageIds,
      };
    },
  };
}

function requireHistoryOperation(change: CanonicalHistoryChange): CanonicalHistoryChange & {
  readonly operation: NonNullable<CanonicalHistoryChange['operation']>;
} {
  if (!change.operation) throw new TypeError('Canonical history operation is required.');
  return { ...change, operation: change.operation };
}

/** A plan the history refused before writing (its segment or prefix changed) says so. */
async function compactSegment(
  provider: SessionSystemOwner['canonicalHistory'],
  change: Parameters<SessionSystemOwner['canonicalHistory']['compact']>[0],
): ReturnType<SessionSystemOwner['canonicalHistory']['compact']> {
  try {
    return await provider.compact(change);
  } catch (error) {
    throw error instanceof SegmentCheckpointConflictError
      ? new SegmentPlanRefusedError(error)
      : error;
  }
}
