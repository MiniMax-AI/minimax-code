import { setTimeout as delay } from 'node:timers/promises';

import {
  activeHistoryGeneration,
  assertAppendIdentityBoundary,
  assertCanonicalRecordChange,
  assertCompactionCommitted,
  canonicalHistoryMessage,
  canonicalRecord,
  historyArchive,
  markHistoryArtifact,
  messageIdFromSeed,
  placeCompaction,
  planAppend,
  planCompaction,
  planReplacement,
  safeCompactionId,
  semanticHistoryRevision,
  storedHistoryGeneration,
  withoutHistoryArtifact,
  type CanonicalCompactionPlan,
  type CanonicalHistoryRecord,
  type HistoryArchive,
  type HistoryGenerationMarker,
} from '@mavis/harness';

import type { SessionRepository } from '../../sessions/repo/contract.js';
import {
  canonicalActiveHistoryRevision,
  canonicalHistoryRevision,
  JsonlAppendCommitUncertainError,
  type CanonicalHistoryEnvelope,
  type CanonicalHistoryFileAdapter,
} from '../../sessions/representation/canonical-history-contract.js';
import { createCanonicalHistoryFileAdapter } from '../../sessions/representation/canonical-history.js';
import { repairCanonicalHistory } from './canonical-history-recovery.js';
import { deleteSessionHistory, type SessionHistoryPaths } from './session-history-paths.js';
import {
  createSessionHistoryLocationResolver,
  type SessionHistoryLocationResolver,
} from './session-history-location.js';
import {
  CanonicalHistoryTargetMissingError,
  ensureCanonicalHistoryMaterialized,
  type CanonicalHistoryLegacyMigration,
} from './canonical-history-materializer.js';
import {
  canonicalSnapshotCodec,
  canonicalSnapshotEntry,
  HistoryScannerError,
  verifyCompactionParent,
} from './mutation/canonical-history-scanner.js';
import { readSegmentId } from './segment/segment-prefix.js';
import type {
  SegmentCheckpointPlan,
  SessionCanonicalSegmentSnapshot,
} from './segment/segment-checkpoint.js';
import { segmentReplacementEnvelopes } from './segment/segment-replacement.js';
import {
  createSessionHistoryIoLane,
  type SessionHistoryActivity,
  type SessionHistoryIoLane,
} from './mutation/session-history-coordination.js';
import {
  repairCorruptedCanonicalHistory,
  type SessionCanonicalHistoryRepair,
  type SessionCanonicalHistoryRepairOptions,
} from './mutation/canonical-history-repair.js';
import {
  resetCanonicalHistory,
  restoreCanonicalHistoryResetBackup,
  type SessionCanonicalHistoryReset,
} from './mutation/canonical-history-reset.js';

const MAX_CANONICAL_WRITE_ATTEMPTS = 3;
const CANONICAL_RETRY_DELAYS_MS = [25, 50] as const;

export interface SessionCanonicalHistorySnapshot {
  readonly revision: string;
  readonly messages: readonly unknown[];
  /** Canonical envelope message_id values in the same order as messages. */
  readonly identityVector: readonly string[];
  /**
   * Canonical envelope turn_id values in the same order as messages. Optional so
   * narrow readers can omit it; Turn-ownership checks must treat it as absent
   * when it is.
   */
  readonly turnIdVector?: readonly string[];
}

export type EnvelopeReplacementEntry =
  | {
      readonly message: unknown;
      readonly identity: { readonly kind: 'preserve'; readonly messageId: string };
    }
  | {
      readonly message: unknown;
      readonly identity: {
        readonly kind: 'external-user';
        readonly messageId: `msg-user-v1-${string}`;
      };
    }
  | {
      readonly message: unknown;
      readonly identity: { readonly kind: 'new'; readonly seed: string };
    };

export interface CanonicalMessageIdentityHint {
  readonly index: number;
  readonly messageId: string;
  readonly source: 'display-user' | 'preserved' | 'internal-new';
}

export interface SessionCanonicalHistoryChange {
  readonly sessionId: string;
  readonly turnId: string;
  readonly reason: 'messageDelta' | 'replaceMessages';
  readonly messages: readonly unknown[];
  readonly identityHints?: readonly CanonicalMessageIdentityHint[];
  readonly replacementEntries?: readonly EnvelopeReplacementEntry[];
  readonly operation: {
    readonly id: string;
    readonly kind: string;
  };
  readonly metadata?: unknown;
}

interface SessionCanonicalHistoryCompactionChangeBase extends Omit<
  SessionCanonicalHistoryChange,
  'reason' | 'operation'
> {
  readonly reason: 'replaceMessages';
  readonly operation: {
    readonly id: string;
    readonly kind: 'compaction';
  };
  readonly compactionId: string;
  readonly summary: string;
  /** Source identity for a structurally preserved real-user tail. */
  readonly currentUserSourceIndex?: number;
  /** Hidden markers placed directly before that tail; absent means 1. */
  readonly placedMarkerCount?: number;
}

export type SessionCanonicalHistoryCompactionChange = SessionCanonicalHistoryCompactionChangeBase &
  (
    | { readonly method: 'llm_checkpoint' }
    | ({ readonly method: 'llm_segment_checkpoint' } & SegmentCheckpointPlan)
  );

export {
  SegmentCheckpointConflictError,
  type SegmentCheckpointConflict,
  type SegmentCheckpointPlan,
  type SessionCanonicalSegmentSnapshot,
} from './segment/segment-checkpoint.js';

export interface SessionCanonicalHistoryCommit {
  readonly revision: string;
  readonly generation: number;
  readonly messages: readonly unknown[];
  /** Canonical envelope message_id values in the same order as messages. */
  readonly identityVector: readonly string[];
}

export { CanonicalHistoryTargetMissingError };
export {
  CanonicalHistoryRepairError,
  type CanonicalHistoryRecalledUserMessage,
  type SessionCanonicalHistoryRepair,
  type SessionCanonicalHistoryRepairOptions,
} from './mutation/canonical-history-repair.js';
export type { SessionCanonicalHistoryReset } from './mutation/canonical-history-reset.js';

type HistorySnapshotTransform = (
  snapshot: SessionCanonicalHistorySnapshot,
) => SessionCanonicalHistorySnapshot;

export interface SessionSystemCanonicalHistoryProvider {
  /** Internal synchronous ownership transfer; ordinary reads remain detached and mutable. */
  withSnapshotTransform?(transform: HistorySnapshotTransform): SessionSystemCanonicalHistoryProvider;
  /** Provider-safe settled history; deterministic tool-protocol tails are repaired in place. */
  read(sessionId: string): Promise<SessionCanonicalHistorySnapshot>;
  /** Strict active history; only the final legal pending tool round is accepted. */
  readActive(sessionId: string): Promise<SessionCanonicalHistorySnapshot>;
  /** Readonly strict active-history inspection that never initializes or rewrites artifacts. */
  inspectActive(sessionId: string): Promise<SessionCanonicalHistorySnapshot>;
  append(change: SessionCanonicalHistoryChange): Promise<SessionCanonicalHistorySnapshot>;
  replace(change: SessionCanonicalHistoryChange): Promise<SessionCanonicalHistorySnapshot>;
  compact(change: SessionCanonicalHistoryCompactionChange): Promise<SessionCanonicalHistoryCommit>;
  /** Strict active records with their envelope identities, for segment rebuilds. */
  readSegment(sessionId: string): Promise<SessionCanonicalSegmentSnapshot>;
  initialize(sessionId: string): Promise<void>;
  delete(sessionId: string): Promise<void>;
  /**
   * Repairs an active history the strict read rejects as malformed or out of
   * sequence: backs its bytes up, then keeps its longest valid prefix, or rolls
   * back to the newest snapshot when that prefix holds no user message, and
   * appends the recalled user messages, in one atomic write. Undefined when the
   * history reads; other read errors are rethrown unchanged. A repair that was
   * due but did not complete throws `CanonicalHistoryRepairError`.
   */
  repairCorrupted(
    sessionId: string,
    options?: SessionCanonicalHistoryRepairOptions,
  ): Promise<SessionCanonicalHistoryRepair | undefined>;
  /**
   * The user's context reset of a Bunny main conversation (context reset
   * spec 4.1, 5): backs the file's raw bytes up without parsing them, then
   * replaces the active history with `header` alone as the next generation.
   */
  resetActive(
    sessionId: string,
    input: { readonly resetId: string; readonly turnId: string; readonly header: unknown },
  ): Promise<SessionCanonicalHistoryReset>;
  /** Puts a context reset's raw-bytes backup back after a later step of the reset failed (5.4). */
  restoreResetBackup(sessionId: string, backupFile: string): Promise<void>;
  /** Binds a pre-read closure hook that runs before settled reads strip pending tool rounds. */
  bindBeforeSettledRead?(hook: (sessionId: string) => Promise<void>): void;
}

export interface SessionSystemCanonicalHistoryProviderOptions {
  readonly dataDir: string;
  readonly sessions: Pick<SessionRepository, 'get'> &
    Partial<Pick<SessionRepository, 'bindHistoryRelativeDir'>>;
  readonly locations?: SessionHistoryLocationResolver;
  readonly legacyHistory?: CanonicalHistoryLegacyMigration;
  readonly nowMs?: () => number;
  readonly files?: CanonicalHistoryFileAdapter;
  /** Direct-module test seam; production uses the bounded timer delay. */
  readonly retryDelay?: (delayMs: number) => Promise<void>;
  readonly ioLane?: SessionHistoryIoLane;
  readonly activity?: SessionHistoryActivity;
}

function historySnapshot(
  records: readonly CanonicalHistoryEnvelope[],
  useActiveRevision: boolean,
  transform?: HistorySnapshotTransform,
): SessionCanonicalHistorySnapshot {
  const snapshot: SessionCanonicalHistorySnapshot = {
    revision: useActiveRevision
      ? canonicalActiveHistoryRevision(records)
      : canonicalHistoryRevision(records),
    messages: transform
      ? Object.freeze(records.map(({ message }) => message))
      : records.map(({ message }) => structuredClone(message)),
    identityVector: records.map(({ message_id }) => message_id),
    turnIdVector: records.map(({ turn_id }) => turn_id),
  };
  return transform ? transform(snapshot) : snapshot;
}

function isMissingParentScannerError(error: unknown): error is HistoryScannerError {
  return error instanceof HistoryScannerError && error.code === 'parent-snapshot-missing';
}

async function verifyCompactionParentAllowingMissing(
  paths: SessionHistoryPaths,
  activeRecords: readonly CanonicalHistoryEnvelope[],
): Promise<void> {
  try {
    await verifyCompactionParent({ activeRecords, snapshotsPath: paths.snapshots });
  } catch (error) {
    if (!isMissingParentScannerError(error)) throw error;
  }
}

/**
 * Session-owned canonical Pi history provider. First access materializes the
 * selected readonly v1 source before this provider becomes the sole writer.
 */
export function createSessionSystemCanonicalHistoryProvider(
  options: SessionSystemCanonicalHistoryProviderOptions,
): SessionSystemCanonicalHistoryProvider {
  const files = options.files ?? createCanonicalHistoryFileAdapter({ reuseDecodedRecords: true });
  const nowMs = options.nowMs ?? Date.now;
  const retryDelay = options.retryDelay ?? ((delayMs: number) => delay(delayMs));
  const ioLane = options.ioLane ?? createSessionHistoryIoLane();
  const locations =
    options.locations ??
    createSessionHistoryLocationResolver({ dataDir: options.dataDir, sessions: options.sessions });
  const syncCheckpoint = createCheckpointSyncer(options.legacyHistory?.checkpoints, nowMs);
  const verifiedRecovery = new WeakMap<readonly CanonicalHistoryEnvelope[], number>();
  let beforeSettledRead: ((sessionId: string) => Promise<void>) | undefined;

  return view();

  function view(transform?: HistorySnapshotTransform): SessionSystemCanonicalHistoryProvider {
    return {
      ...(options.files === undefined ? { withSnapshotTransform: view } : {}),
    bindBeforeSettledRead: (hook) => {
      beforeSettledRead = hook;
    },
    read: (sessionId) =>
      readSettledSnapshot({
        sessionId,
        beforeSettledRead,
        inLane,
        detectPendingRunCode: () => hasPendingRunCodeInSession(sessionId),
        readSettled: () => readSnapshot(sessionId, false, transform),
      }),
    readActive: (sessionId) => inLane(sessionId, () => readSnapshot(sessionId, true, transform)),
    inspectActive: (sessionId) => inLane(sessionId, () => inspectActiveSnapshot(sessionId)),
    readSegment: (sessionId) =>
      inLane(sessionId, async () => {
        const paths = await ensureInitialized(sessionId);
        const active = await files.readActiveStrict(paths.messages);
        return {
          segmentId: readSegmentId(active),
          generation: activeHistoryGeneration(active),
          // The reader's records are deeply frozen and owned by it; share them instead of copying.
          records: active.map(({ message_id, turn_id, message }) => ({
            message_id,
            turn_id,
            message,
          })),
        };
      }),
    initialize: (sessionId) =>
      inLane(sessionId, async () => {
        await ensureInitialized(sessionId, 'allocate');
      }),
    delete: (sessionId) =>
      inLane(sessionId, async () => {
        const located = await locations.resolveSession(sessionId);
        if (!located) return;
        deleteSessionHistory(options.dataDir, located.session, located.paths);
        files.forget?.(located.paths.messages);
        options.activity?.notify(sessionId);
      }),
    append: (change) =>
      inLane(change.sessionId, async () => {
        await persistCanonical(async () => {
          assertCanonicalRecordChange(change, 'messageDelta');
          const paths = await ensureInitialized(change.sessionId);
          const existing = await files.readActiveStrict(paths.messages);
          await appendWithInterruptedToolRoundRecovery({
            files,
            path: paths.messages,
            existing,
            appended: canonicalEnvelopes(planAppend(existing, change)),
          });
        }, retryDelay);
        const committed = await readSnapshot(change.sessionId, true, transform);
        options.activity?.notify(change.sessionId);
        return committed;
      }),
    replace: (change) =>
      inLane(change.sessionId, async () => {
        await persistCanonical(async () => {
          assertCanonicalRecordChange(change, 'replaceMessages');
          const paths = await ensureInitialized(change.sessionId);
          const existing = await files.readStrict(paths.messages);
          const plan = planReplacement(existing, change, activeHistoryGeneration(existing));
          if (plan.archive) await publishArchive(files, paths, plan.archive);
          await files.replace(paths.messages, canonicalEnvelopes(plan.active));
        }, retryDelay);
        const committed = await readSnapshot(change.sessionId, true, transform);
        options.activity?.notify(change.sessionId);
        return committed;
      }),
    repairCorrupted: (sessionId, repairOptions) =>
      inLane(sessionId, () =>
        repairCorruptedCanonicalHistory(
          {
            files,
            paths: () => resolvePathsWithoutMaterialization(sessionId),
            read: () => readSnapshot(sessionId, false),
            notify: () => options.activity?.notify(sessionId),
            onRepaired: (records) => syncCheckpoint(sessionId, records),
          },
          repairOptions,
        ),
      ),
    resetActive: (sessionId, input) =>
      inLane(sessionId, () =>
        resetCanonicalHistory(resetDependencies(sessionId), resetEnvelope(input)),
      ),
    restoreResetBackup: (sessionId, backupFile) =>
      inLane(sessionId, () =>
        restoreCanonicalHistoryResetBackup(resetDependencies(sessionId), backupFile),
      ),
    compact: (change) =>
      inLane(change.sessionId, async () => {
        const paths = await ensureInitialized(change.sessionId);
        // The snapshot and the replacement rewrite the whole file, so start from a full disk read.
        files.forget?.(paths.messages);
        const active = await files.readActiveStrict(paths.messages);
        await verifyCompactionParentAllowingMissing(paths, active);
        const plan = planCanonicalCompaction(active, change);
        // The record marker names the pre-image itself, so placement reads no other archive.
        const placement = placeCompaction(
          canonicalSnapshotCodec(paths.snapshots),
          { entries: [] },
          plan,
        );
        for (const archive of placement.archives) await publishArchive(files, paths, archive);
        await files.replaceActive(paths.messages, canonicalEnvelopes(plan.active));
        const committed = await files.readActiveStrict(paths.messages);
        const committedGeneration = assertCompactionCommitted(
          storedHistoryGeneration(committed),
          placement,
          change.sessionId,
        );
        const result = {
          revision: canonicalActiveHistoryRevision(committed),
          generation: committedGeneration,
          messages: Object.freeze(committed.map(({ message }) => message)),
          identityVector: committed.map(({ message_id }) => message_id),
        };
        options.activity?.notify(change.sessionId);
        return result;
      }),
    };
  }

  async function hasPendingRunCodeInSession(sessionId: string): Promise<boolean> {
    const paths = await ensureInitialized(sessionId);
    return hasTrailingPendingRunCode(await files.readEnvelopesStrict(paths.messages));
  }

  async function readSnapshot(
    sessionId: string,
    allowPendingToolCallTail: boolean,
    transform?: HistorySnapshotTransform,
  ): Promise<SessionCanonicalHistorySnapshot> {
    const paths = await ensureInitialized(sessionId);
    const decoded = await files.readEnvelopesStrict(paths.messages);
    const records = await recoverReadHistory(files, paths.messages, decoded, {
      allowPendingToolCallTail,
      reusable: options.files === undefined,
      verifiedRecovery,
      notify: () => options.activity?.notify(sessionId),
    });
    return historySnapshot(records, allowPendingToolCallTail, transform);
  }

  async function inspectActiveSnapshot(
    sessionId: string,
  ): Promise<SessionCanonicalHistorySnapshot> {
    const located = await locations.inspectSession(sessionId);
    if (!located) throw new Error(`Session not found: ${sessionId}`);
    const records = (await files.readTargetStrict(located.paths.messages)) ?? [];
    return historySnapshot(records, true);
  }

  async function resolvePathsWithoutMaterialization(
    sessionId: string,
    locationMode: 'allocate' | 'resolve' = 'resolve',
  ): Promise<SessionHistoryPaths> {
    const session = await options.sessions.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    return locationMode === 'allocate'
      ? await locations.allocate(session)
      : await locations.ensure(session);
  }

  async function ensureInitialized(
    sessionId: string,
    locationMode: 'allocate' | 'resolve' = 'resolve',
  ): Promise<SessionHistoryPaths> {
    const paths = await resolvePathsWithoutMaterialization(sessionId, locationMode);
    await ensureCanonicalHistoryMaterialized({
      sessionId,
      paths,
      files,
      ...(options.legacyHistory ? { legacyHistory: options.legacyHistory } : {}),
      nowMs,
    });
    return paths;
  }

  async function inLane<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    return ioLane.run(sessionId, operation);
  }

  function resetDependencies(sessionId: string) {
    return {
      files,
      paths: () => resolvePathsWithoutMaterialization(sessionId),
      notify: () => options.activity?.notify(sessionId),
      onCommitted: (committed: readonly CanonicalHistoryEnvelope[]) =>
        syncCheckpoint(sessionId, committed, true),
    };
  }
}

function createCheckpointSyncer(
  checkpoints:
    | NonNullable<SessionSystemCanonicalHistoryProviderOptions['legacyHistory']>['checkpoints']
    | undefined,
  nowMs: () => number,
): (
  sessionId: string,
  records: readonly CanonicalHistoryEnvelope[],
  createIfMissing?: boolean,
) => Promise<void> {
  return async (sessionId, records, createIfMissing) => {
    if (!checkpoints) return;
    const existing = await checkpoints.getCheckpoint(sessionId);
    if (!existing && !createIfMissing) return;
    await checkpoints.upsertCheckpoint({
      sessionId,
      migratedAtMs: nowMs(),
      source: existing?.source ?? 'empty',
      messageCount: records.length,
      targetRevision: canonicalActiveHistoryRevision(records),
    });
  };
}

async function readSettledSnapshot(input: {
  readonly sessionId: string;
  readonly beforeSettledRead: ((sessionId: string) => Promise<void>) | undefined;
  readonly inLane: <T>(sessionId: string, operation: () => Promise<T>) => Promise<T>;
  readonly detectPendingRunCode: () => Promise<boolean>;
  readonly readSettled: () => Promise<SessionCanonicalHistorySnapshot>;
}): Promise<SessionCanonicalHistorySnapshot> {
  if (
    input.beforeSettledRead &&
    (await input.inLane(input.sessionId, input.detectPendingRunCode))
  ) {
    await input.beforeSettledRead(input.sessionId);
  }
  return input.inLane(input.sessionId, input.readSettled);
}

function hasTrailingPendingRunCode(records: readonly CanonicalHistoryEnvelope[]): boolean {
  const completedToolCalls = new Set<string>();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const message = records[index]?.message;
    if (!message) return false;
    if (message.role === 'toolResult') {
      if (typeof message.toolCallId === 'string') completedToolCalls.add(message.toolCallId);
      continue;
    }
    return (
      message.role === 'assistant' && hasUnansweredRunCodeCall(message.content, completedToolCalls)
    );
  }
  return false;
}

function hasUnansweredRunCodeCall(
  content: unknown,
  completedToolCalls: ReadonlySet<string>,
): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) =>
      Boolean(part) &&
      typeof part === 'object' &&
      Reflect.get(part, 'type') === 'toolCall' &&
      Reflect.get(part, 'name') === 'run_code' &&
      typeof Reflect.get(part, 'id') === 'string' &&
      !completedToolCalls.has(Reflect.get(part, 'id') as string),
  );
}

/** The handoff header a context reset leaves as the whole active history (context reset spec 4.1). */
function resetEnvelope(input: {
  readonly resetId: string;
  readonly turnId: string;
  readonly header: unknown;
}) {
  const resetId = safeCompactionId(input.resetId);
  const header = canonicalHistoryMessage(input.header);
  return {
    resetId,
    header: canonicalEnvelope({
      message_id: messageIdFromSeed(`${resetId}:0:${JSON.stringify(header)}`),
      turn_id: `${input.turnId}:compaction`,
      message: header,
    }),
  };
}

async function persistCanonical(
  operation: () => Promise<void>,
  retryDelay: (delayMs: number) => Promise<void>,
  attempt = 1,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (
      error instanceof JsonlAppendCommitUncertainError ||
      attempt >= MAX_CANONICAL_WRITE_ATTEMPTS
    ) {
      throw error;
    }
    await retryDelay(CANONICAL_RETRY_DELAYS_MS[attempt - 1] ?? 0);
    await persistCanonical(operation, retryDelay, attempt + 1);
  }
}

async function appendWithInterruptedToolRoundRecovery(input: {
  readonly files: CanonicalHistoryFileAdapter;
  readonly path: string;
  readonly existing: readonly CanonicalHistoryEnvelope[];
  readonly appended: readonly CanonicalHistoryEnvelope[];
}): Promise<void> {
  if (!repairedCommittedTail(input.existing, input.appended)) {
    await input.files.append(input.path, input.appended, input.existing);
    return;
  }
  // The repair rewrites the whole file, so decide it again from a full disk read.
  input.files.forget?.(input.path);
  const existing = await input.files.readActiveStrict(input.path);
  assertAppendIdentityBoundary(existing, input.appended);
  const repaired = repairedCommittedTail(existing, input.appended);
  if (repaired) await input.files.replaceActive(input.path, repaired);
  else await input.files.append(input.path, input.appended, existing);
}

/** The repaired records when the only issue is an interrupted tool round already on disk. */
function repairedCommittedTail(
  existing: readonly CanonicalHistoryEnvelope[],
  appended: readonly CanonicalHistoryEnvelope[],
): readonly CanonicalHistoryEnvelope[] | undefined {
  const recovery = repairCanonicalHistory([...existing, ...appended], {
    allowPendingToolCallTail: true,
  });
  const [issue] = recovery.issues;
  const repairsCommittedTail =
    recovery.issues.length === 1 &&
    issue?.kind === 'interrupted-tool-round' &&
    issue.recordIndex < existing.length;
  return repairsCommittedTail ? recovery.records : undefined;
}

async function publishArchive(
  files: CanonicalHistoryFileAdapter,
  paths: SessionHistoryPaths,
  archive: HistoryArchive,
): Promise<void> {
  const { path } = canonicalSnapshotEntry(paths.snapshots, archive);
  await files.publishSnapshot(path, canonicalEnvelopes(archive.records));
}

/**
 * A summary checkpoint is planned by the shared rules. A segment checkpoint keeps its
 * planned source records verbatim and is stored as a summary checkpoint: on disk it is a
 * summary at index 0, and readers find segments by that record, never by the producer.
 * Writing the summary producer keeps the file readable by releases that predate segments.
 */
function planCanonicalCompaction(
  active: readonly CanonicalHistoryEnvelope[],
  change: SessionCanonicalHistoryCompactionChange,
): Pick<CanonicalCompactionPlan, 'archive' | 'active'> {
  const generation = activeHistoryGeneration(active);
  if (change.method !== 'llm_segment_checkpoint') return planCompaction(active, change, generation);
  const compactionId = safeCompactionId(change.compactionId);
  const revision = semanticHistoryRevision(active);
  const replacement = segmentReplacementEnvelopes(change, active, {
    create: (message, index) =>
      canonicalEnvelope(
        canonicalRecord({ change, message, turnId: `${change.turnId}:compaction`, index }),
      ),
    keep: (source) => canonicalEnvelope(withoutHistoryArtifact(source)),
    roleOf: (message) => canonicalHistoryMessage(message).role,
  });
  const marker: HistoryGenerationMarker = {
    schemaVersion: 1,
    generation: generation + 1,
    producedBy: 'llm_checkpoint',
    parentSnapshot: { generation, compactionId, revision },
  };
  const next = markHistoryArtifact(replacement, marker);
  return {
    archive: historyArchive({
      generation,
      compactionId,
      records: active,
      successor: next,
      revision,
    }),
    active: next,
  };
}

/** The shared rules validate every message they emit, so their records are canonical envelopes. */
function canonicalEnvelopes(
  records: readonly CanonicalHistoryRecord[],
): readonly CanonicalHistoryEnvelope[] {
  return records as readonly CanonicalHistoryEnvelope[];
}

function canonicalEnvelope(record: CanonicalHistoryRecord): CanonicalHistoryEnvelope {
  return record as CanonicalHistoryEnvelope;
}

/** The repair rewrites the whole file, so it is computed again from a full disk read. */
async function replaceRecoveredHistory(
  files: CanonicalHistoryFileAdapter,
  path: string,
  allowPendingToolCallTail: boolean,
): Promise<readonly CanonicalHistoryEnvelope[]> {
  files.forget?.(path);
  const { records } = repairCanonicalHistory(await files.readEnvelopesStrict(path), {
    allowPendingToolCallTail,
  });
  if (allowPendingToolCallTail) {
    await files.replaceActive(path, records);
    return files.readActiveStrict(path);
  }
  await files.replace(path, records);
  return files.readStrict(path);
}

async function recoverReadHistory(
  files: CanonicalHistoryFileAdapter,
  path: string,
  decoded: readonly CanonicalHistoryEnvelope[],
  options: {
    allowPendingToolCallTail: boolean;
    reusable: boolean;
    verifiedRecovery: WeakMap<readonly CanonicalHistoryEnvelope[], number>;
    notify: () => void;
  },
): Promise<readonly CanonicalHistoryEnvelope[]> {
  const { allowPendingToolCallTail, reusable, verifiedRecovery } = options;
  const recoveryMode = allowPendingToolCallTail ? 2 : 1;
  const verifiedModes = reusable ? (verifiedRecovery.get(decoded) ?? 0) : 0;
  let records = decoded;
  if ((verifiedModes & recoveryMode) === 0) {
    const recovery = repairCanonicalHistory(decoded, { allowPendingToolCallTail });
    if (recovery.issues.length > 0) {
      records = await replaceRecoveredHistory(files, path, allowPendingToolCallTail);
      options.notify();
    } else if (reusable) {
      // Only the private reader produces immutable arrays. The two recovery
      // modes remain independent, so a pending tail is never treated as settled.
      verifiedRecovery.set(decoded, verifiedModes | recoveryMode);
    } else {
      records = recovery.records;
    }
  }
  return records;
}
