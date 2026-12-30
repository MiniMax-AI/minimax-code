import { mkdir, lstat, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  historyArtifactCodec,
  storedHistoryGeneration,
  validateRetractTurnInput,
} from '@mavis/harness';

import {
  canonicalActiveHistoryRevision,
  copyCanonicalHistorySnapshotFile,
  inspectCanonicalHistorySequence,
  verifyCanonicalHistorySnapshotFile,
  type CanonicalHistoryEnvelope,
} from '../../../sessions/representation/canonical-history-contract.js';
import { createCanonicalHistoryFileAdapter } from '../../../sessions/representation/canonical-history.js';
import {
  ensureCanonicalHistoryMaterialized,
  type CanonicalHistoryLegacyMigration,
} from '../canonical-history-materializer.js';
import {
  assertPlannedLineage,
  HistoryScannerError,
  scanCanonicalHistoryArtifacts,
  verifyCompactionParent,
} from './canonical-history-scanner.js';
import { removeSupersededHistoryMutationReceipts } from '../../../retention/history-mutation-receipt-retention.js';
import type { SessionRecord, SessionRepository } from '../../../sessions/repo/contract.js';
import {
  createSessionHistoryLocationResolver,
  type SessionHistoryLocationResolver,
} from '../session-history-location.js';
import {
  ensureResolvedSessionHistoryPaths,
  resolveSessionHistoryPaths,
  utcSessionHistoryRelativeDir,
  type SessionHistoryPaths,
} from '../session-history-paths.js';
import {
  assertCurrentHistoryRewind,
  readCurrentHistoryRewind,
  commitHistoryRewindOwnership,
  resumeHistoryRewindOwnership,
  isTurnRetraction,
  decodeHistoryMutationStagingManifest,
  historyMutationStagingPaths,
  markHistoryMutationPublished,
  toHistoryMutationStagingManifest,
} from './session-history-staging.js';
import {
  createSessionHistoryIoLane,
  createSessionHistoryCompactionBarrier,
  type SessionHistoryCompactionBarrier,
  type SessionHistoryActivity,
  type SessionHistoryIoLane,
} from './session-history-coordination.js';
import {
  planRetractTurn,
  planSettleTurnTail,
  retractTurnArtifactIndex,
  toTurnHistoryMutationCommit,
  type RetractTurnInput,
  type SessionHistorySnapshot,
  type SessionHistorySnapshotFile,
  type SessionTurnHistoryMutationCommit,
  type SettleTurnTailInput,
} from './session-turn-history-mutation.js';

export type {
  RetractTurnInput,
  RetractTurnReason,
  SessionHistorySnapshot,
  SessionHistorySnapshotFile,
  SessionTurnHistoryMutationCommit,
  SettleTurnTailInput,
} from './session-turn-history-mutation.js';
export {
  canonicalHistoryRecordEntry,
  type CanonicalHistoryRecordEntry,
} from './canonical-history-scanner.js';

const SNAPSHOT_NAME = /^g(\d{12})--[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/u;

export interface StagedSessionHistoryRewind {
  readonly sourceGeneration?: number;
  readonly generation: number;
  readonly active: readonly CanonicalHistoryEnvelope[];
  readonly snapshots: readonly SessionHistorySnapshotFile[];
  readonly sourceRevision: string;
  readonly targetRevision: string;
  readonly operationData?: unknown;
  publish(options?: { readonly allowRevisionChange?: true }): Promise<void>;
}

/**
 * The active history in full plus every reachable snapshot as a reference with record entries.
 * Snapshot records stay on disk; load one generation with `readSnapshotRecords`.
 */
export interface SessionHistoryMutationRead {
  readonly activeGeneration: number;
  readonly active: readonly CanonicalHistoryEnvelope[];
  readonly snapshots: readonly SessionHistorySnapshot[];
  readonly revision: string;
  readonly activeSettled: boolean;
}

/** Reads snapshot records of one Session; each read verifies the revision while streaming. */
export interface SessionHistorySnapshotReader {
  read(snapshot: SessionHistorySnapshotFile): Promise<readonly CanonicalHistoryEnvelope[]>;
  forEach(
    snapshot: SessionHistorySnapshotFile,
    visit: (record: CanonicalHistoryEnvelope, index: number) => void | Promise<void>,
  ): Promise<void>;
}

export interface SessionHistoryMutationCapability {
  readonly compactionBarrier: SessionHistoryCompactionBarrier;
  read(sessionId: string): Promise<SessionHistoryMutationRead>;
  /** Loads one snapshot's records; the revision is checked while the file is streamed. */
  readSnapshotRecords(
    sessionId: string,
    snapshot: SessionHistorySnapshotFile,
  ): Promise<readonly CanonicalHistoryEnvelope[]>;
  /** `snapshots` reads inside the frozen section only; it must not be used after capture. */
  readFrozen<T>(
    sessionId: string,
    capture: (
      history: SessionHistoryMutationRead,
      snapshots: SessionHistorySnapshotReader,
    ) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  /**
   * Publishes a new Session's history: snapshots are copied byte for byte from `source`.
   */
  stageUnpersisted(input: {
    readonly target: Pick<SessionRecord, 'sessionId' | 'createdAtMs' | 'historyRelativeDir'>;
    readonly generation: number;
    readonly active: readonly CanonicalHistoryEnvelope[];
    readonly snapshots: readonly SessionHistorySnapshotFile[];
    readonly source: {
      readonly sessionId: string;
    };
  }): Promise<{
    readonly historyRelativeDir: string;
    /** Revision of the active history as written. */
    readonly targetRevision: string;
    rollback(): Promise<void>;
  }>;
  settleTurnTail?(input: SettleTurnTailInput): Promise<SessionTurnHistoryMutationCommit>;
  retractTurn?(input: RetractTurnInput): Promise<SessionTurnHistoryMutationCommit>;
  readForUserMessage?(input: {
    readonly sessionId: string;
    readonly userMessageId: string;
    readonly timeoutMs: number;
  }): Promise<SessionHistoryMutationRead>;
  stageFork(input: {
    readonly sourceSessionId: string;
    readonly targetSessionId: string;
    readonly operationId: string;
    readonly generation: number;
    readonly active: readonly CanonicalHistoryEnvelope[];
    readonly snapshots: readonly SessionHistorySnapshotFile[];
  }): Promise<{ publish(): Promise<void> }>;
  stageRewind(input: {
    readonly sessionId: string;
    readonly operationId: string;
    readonly expectedRevision: string;
    readonly sourceGeneration?: number;
    readonly generation: number;
    readonly active: readonly CanonicalHistoryEnvelope[];
    readonly snapshots: readonly SessionHistorySnapshotFile[];
    readonly operationData?: unknown;
  }): Promise<StagedSessionHistoryRewind>;
  resumeRewind?(input: {
    readonly sessionId: string;
    readonly operationId: string;
  }): Promise<StagedSessionHistoryRewind | undefined>;
}

export interface SessionHistoryMutationAdapterOptions {
  readonly dataDir: string;
  readonly sessions: Pick<SessionRepository, 'get'> &
    Partial<Pick<SessionRepository, 'bindHistoryRelativeDir'>>;
  readonly locations?: SessionHistoryLocationResolver;
  readonly legacyHistory?: CanonicalHistoryLegacyMigration;
  readonly ioLane?: SessionHistoryIoLane;
  readonly activity?: SessionHistoryActivity;
  readonly onRewindCommitted?: (input: {
    readonly sessionId: string;
    readonly operationId: string;
    readonly fromGeneration: number;
    readonly toGeneration: number;
  }) => void | Promise<void>;
  readonly onForkCommitted?: (input: {
    readonly sourceSessionId: string;
    readonly targetSessionId: string;
    readonly snapshotFiles: readonly string[];
  }) => void | Promise<void>;
}

/** SessionSystem owns validated publication of the physical canonical-history bundle. */
export function createSessionHistoryMutationAdapter(
  options: SessionHistoryMutationAdapterOptions,
): SessionHistoryMutationCapability {
  const files = createCanonicalHistoryFileAdapter({ reuseDecodedRecords: true });
  const ioLane = options.ioLane ?? createSessionHistoryIoLane();
  const compactionBarrier = createSessionHistoryCompactionBarrier();
  const locations =
    options.locations ??
    createSessionHistoryLocationResolver({ dataDir: options.dataDir, sessions: options.sessions });
  const context: MutationAdapterContext = { files, ioLane, locations, options };
  const read = (sessionId: string, cleanupOrphans = true) =>
    readHistory(context, sessionId, cleanupOrphans);

  return {
    compactionBarrier,
    read: (sessionId) => ioLane.run(sessionId, () => read(sessionId)),
    readSnapshotRecords: (sessionId, snapshot) =>
      ioLane.run(sessionId, async () => (await snapshotReader(context, sessionId)).read(snapshot)),
    readFrozen: (sessionId, capture, signal) =>
      compactionBarrier.run(
        sessionId,
        () =>
          ioLane.run(sessionId, async () => {
            signal?.throwIfAborted();
            const frozen = await read(sessionId, false);
            signal?.throwIfAborted();
            return capture(frozen, await snapshotReader(context, sessionId));
          }),
        signal,
      ),
    stageUnpersisted: (input) =>
      ioLane.run(input.target.sessionId, () => stageUnpersisted(context, input)),
    settleTurnTail: (input) =>
      ioLane.run(input.sessionId, () => settleTurnTailActiveHistory(context, input)),
    retractTurn: (input) => ioLane.run(input.sessionId, () => retractTurn(input)),
    readForUserMessage: (input) => readForUserMessageBoundary(context, read, input),
    stageFork: (input) =>
      ioLane.run(input.targetSessionId, () =>
        stage({
          kind: 'fork',
          sourceSessionId: input.sourceSessionId,
          sessionId: input.targetSessionId,
          operationId: input.operationId,
          generation: input.generation,
          active: input.active,
          snapshots: input.snapshots,
        }),
      ),
    stageRewind: (input) =>
      ioLane.run(input.sessionId, async () => {
        const stageInput: RewindStageInput = {
          kind: 'rewind',
          sessionId: input.sessionId,
          operationId: input.operationId,
          expectedRevision: input.expectedRevision,
          ...(input.sourceGeneration === undefined
            ? {}
            : { sourceGeneration: input.sourceGeneration }),
          generation: input.generation,
          active: input.active,
          snapshots: input.snapshots,
          ...(input.operationData === undefined ? {} : { operationData: input.operationData }),
        };
        const staged = await stage(stageInput);
        return rewindHandle(staged, stageInput);
      }),
    resumeRewind: (input) => ioLane.run(input.sessionId, () => resumeStagedRewind(context, input)),
  };

  async function retractTurn(input: RetractTurnInput): Promise<SessionTurnHistoryMutationCommit> {
    validateRetractTurnInput(input);
    const resumed = await resumeTurnRetraction(context, input);
    if (resumed) return resumed;
    const history = await read(input.sessionId);
    const targetIndex = retractTurnArtifactIndex(history, input.turnId);
    const targetSnapshot = history.snapshots[targetIndex];
    const plan = planRetractTurn(
      history,
      input,
      targetSnapshot
        ? await (await snapshotReader(context, input.sessionId)).read(targetSnapshot)
        : undefined,
    );
    if (plan.status === 'already-retracted') {
      return toTurnHistoryMutationCommit({
        status: plan.status,
        generation: plan.generation,
        active: plan.active,
        deletedMessageIds: plan.deletedMessageIds,
      });
    }
    const stageInput: RewindStageInput = {
      kind: 'rewind',
      sessionId: input.sessionId,
      operationId: input.operationId,
      expectedRevision: history.revision,
      sourceGeneration: history.activeGeneration,
      generation: plan.generation,
      active: plan.active,
      snapshots: plan.snapshots,
      operationData: {
        semanticMutation: 'retract-turn',
        turnId: input.turnId,
        reason: input.reason,
        deletedMessageIds: plan.deletedMessageIds,
      },
    };
    await stage(stageInput);
    const session = await requireSession(options, input.sessionId);
    const paths = await locations.ensure(session);
    await publishRewind(context, paths, stageInput);
    await observeRewindCommittedBestEffort(options, stageInput);
    const committed = await files.readStrict(paths.messages);
    options.activity?.notify(input.sessionId);
    return toTurnHistoryMutationCommit({
      status: 'committed',
      generation: plan.generation,
      active: committed,
      deletedMessageIds: plan.deletedMessageIds,
    });
  }

  /**
   * A Rewind receipt holds only the new active history and a manifest naming the snapshots it
   * keeps; snapshots never change after publication, so they stay where they are. A Fork stages
   * nothing: publication copies the source snapshot files into the target.
   */
  async function stage(input: StageInput) {
    validatePlan(input.generation, input.active, input.snapshots);
    assertPlannedLineage(input.generation, input.active, input.snapshots);
    const target = await requireSession(options, input.sessionId);
    const targetPaths = await locations.ensure(target);
    const sourcePaths =
      input.kind === 'fork'
        ? await locations.ensure(await requireSession(options, input.sourceSessionId))
        : undefined;
    if (input.kind === 'rewind') {
      if (!isTurnRetraction(input.operationData))
        await assertReusedRewindIsCurrent(targetPaths, input.operationId);
      const previousRewindHash = !isTurnRetraction(input.operationData)
        ? ((await readCurrentHistoryRewind(targetPaths.sessionDir)) ?? null)
        : undefined;
      const staging = await createStaging(targetPaths, input.operationId);
      try {
        await writeStagedActive(files, staging.messages, input.active);
        const manifest = toHistoryMutationStagingManifest({
          ...input,
          ...(previousRewindHash === undefined ? {} : { previousRewindHash }),
        });
        await writeFile(staging.manifest, JSON.stringify(manifest), {
          encoding: 'utf8',
          mode: 0o600,
        });
        // An abort retraction may happen while this rewind is recovering; it does not
        // replace the owning rewind. A new user rewind does.
        if (!isTurnRetraction(input.operationData))
          await commitHistoryRewindOwnership(targetPaths.sessionDir, staging.sessionDir, manifest);
      } catch (error) {
        await cleanup(staging);
        throw error;
      }
      await removeSupersededHistoryMutationReceipts(targetPaths.sessionDir, input.operationId);
    }
    let published = false;
    return {
      publish: (publishOptions?: { readonly allowRevisionChange?: true }) =>
        ioLane.run(input.sessionId, async () => {
          if (published) return;
          if (input.kind === 'fork') {
            if (!sourcePaths) throw new Error('Fork source history location is missing');
            await publishFork(context, sourcePaths, targetPaths, input);
            await observeForkCommittedBestEffort(options, input);
          } else {
            await publishRewind(context, targetPaths, input, publishOptions);
            await observeRewindCommittedBestEffort(options, input);
          }
          published = true;
          options.activity?.notify(input.sessionId);
        }),
    };
  }
}

async function settleTurnTailActiveHistory(
  context: MutationAdapterContext,
  input: SettleTurnTailInput,
): Promise<SessionTurnHistoryMutationCommit> {
  const { paths, active, generation } = await readActiveHistory(context, input.sessionId);
  const plan = planSettleTurnTail(active, input);
  if (plan.status === 'unchanged') {
    return toTurnHistoryMutationCommit({
      status: plan.status,
      generation,
      active: plan.active,
      deletedMessageIds: plan.deletedMessageIds,
    });
  }
  await verifyCompactionParent(
    { activeRecords: plan.active, snapshotsPath: paths.snapshots },
    context.files,
  );
  await context.files.replaceActive(paths.messages, plan.active);
  const committed = await context.files.readStrict(paths.messages);
  context.options.activity?.notify(input.sessionId);
  return toTurnHistoryMutationCommit({
    status: 'committed',
    generation,
    active: committed,
    deletedMessageIds: plan.deletedMessageIds,
  });
}

async function resolveActiveHistoryFile(
  { files, locations, options }: MutationAdapterContext,
  sessionId: string,
): Promise<{
  readonly paths: SessionHistoryPaths;
  readonly active: readonly CanonicalHistoryEnvelope[] | undefined;
}> {
  const session = await requireSession(options, sessionId);
  const paths = await locations.ensure(session);
  let active = await files.readTargetStrict(paths.messages);
  if (active === undefined) {
    if ((await readDirectoryIfPresent(paths.snapshots)).length > 0) {
      throw new Error('Canonical history active file is missing while snapshots exist');
    }
    if (options.legacyHistory) {
      await ensureCanonicalHistoryMaterialized({
        sessionId,
        paths,
        files,
        legacyHistory: options.legacyHistory,
        nowMs: Date.now,
      });
      active = await files.readActiveStrict(paths.messages);
    }
  }
  return { paths, active };
}

async function readActiveHistory(
  context: MutationAdapterContext,
  sessionId: string,
): Promise<{
  readonly paths: SessionHistoryPaths;
  readonly active: readonly CanonicalHistoryEnvelope[];
  readonly generation: number;
}> {
  const { paths, active } = await resolveActiveHistoryFile(context, sessionId);
  if (active === undefined) return { paths, active: [], generation: 0 };
  const info = await lstat(paths.messages);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new HistoryScannerError('unsafe-artifact');
  }
  const generation = storedHistoryGeneration(active);
  historyArtifactCodec.parentOf(active, generation, []);
  return { paths, active, generation };
}

async function readHistory(
  context: MutationAdapterContext,
  sessionId: string,
  cleanupOrphans = true,
) {
  const { paths, active } = await resolveActiveHistoryFile(context, sessionId);
  if (active === undefined) {
    return {
      activeGeneration: 0,
      active: [],
      snapshots: [],
      revision: canonicalActiveHistoryRevision([]),
      activeSettled: true,
    };
  }
  const scanned = await scan(
    paths,
    sessionId,
    { collectEntries: true, verifiedActive: active },
    context.files,
  );
  if (cleanupOrphans) await cleanupOrphansBestEffort(paths, scanned.orphans);
  const snapshots = scanned.catalog.artifacts
    .filter((artifact) => artifact.kind === 'snapshot')
    .sort((left, right) => left.generation - right.generation)
    .map(
      (artifact): SessionHistorySnapshot => ({
        generation: artifact.generation,
        fileName: artifact.fileName,
        revision: artifact.revision,
        entries: scanned.snapshotEntries?.get(artifact.fileName) ?? [],
      }),
    );
  return {
    activeGeneration: scanned.catalog.activeGeneration,
    active,
    snapshots,
    revision: canonicalActiveHistoryRevision(active),
    activeSettled: inspectCanonicalHistorySequence(active).status === 'settled',
  };
}

async function stageUnpersisted(
  context: MutationAdapterContext,
  input: Parameters<SessionHistoryMutationCapability['stageUnpersisted']>[0],
): ReturnType<SessionHistoryMutationCapability['stageUnpersisted']> {
  const { ioLane, options } = context;
  validatePlan(input.generation, input.active, input.snapshots);
  if (await options.sessions.get(input.target.sessionId)) {
    throw new Error('Unpersisted history target Session already exists');
  }
  // Only archived generations are copied from the source; an empty lineage needs no source.
  const sourcePaths =
    input.snapshots.length > 0
      ? await context.locations.ensure(await requireSession(options, input.source.sessionId))
      : undefined;
  const historyRelativeDir =
    input.target.historyRelativeDir ??
    utcSessionHistoryRelativeDir(input.target.sessionId, input.target.createdAtMs);
  const target = {
    ...input.target,
    historyRelativeDir,
    updatedAtMs: input.target.createdAtMs,
  };
  const paths = resolveSessionHistoryPaths(options.dataDir, target);
  await mkdir(dirname(paths.sessionDir), { recursive: true, mode: 0o700 });
  // Exclusive creation establishes ownership; never overwrite or clean up an existing directory.
  await mkdir(paths.sessionDir, { mode: 0o700 });
  let targetRevision: string;
  try {
    ensureResolvedSessionHistoryPaths(paths, target);
    if (sourcePaths) await copySnapshotFiles(sourcePaths, paths, input.snapshots);
    assertPlannedLineage(input.generation, input.active, input.snapshots);
    await writeFile(paths.messages, jsonl(input.active), { encoding: 'utf8', mode: 0o600 });
    await validatePublished(paths, target.sessionId, input.generation, true);
    targetRevision = canonicalActiveHistoryRevision(input.active);
  } catch (error) {
    await cleanup(paths);
    throw error;
  }
  return {
    historyRelativeDir,
    targetRevision,
    rollback: () =>
      ioLane.run(target.sessionId, async () => {
        if (await options.sessions.get(target.sessionId)) return;
        await cleanup(paths);
      }),
  };
}

interface MutationPublicationContext {
  readonly files: ReturnType<typeof createCanonicalHistoryFileAdapter>;
}

interface MutationAdapterContext extends MutationPublicationContext {
  readonly ioLane: SessionHistoryIoLane;
  readonly locations: SessionHistoryLocationResolver;
  readonly options: SessionHistoryMutationAdapterOptions;
}

async function readForUserMessageBoundary(
  context: MutationAdapterContext,
  read: (sessionId: string) => Promise<SessionHistoryMutationRead>,
  input: { readonly sessionId: string; readonly userMessageId: string; readonly timeoutMs: number },
): Promise<SessionHistoryMutationRead> {
  const activity = context.options.activity;
  const deadline = Date.now() + Math.max(0, Math.floor(input.timeoutMs));
  let observedVersion = activity?.version(input.sessionId) ?? 0;
  let polling = true;
  while (polling) {
    const snapshot = await context.ioLane.run(input.sessionId, () => read(input.sessionId));
    if (containsMessage(snapshot, input.userMessageId) || !activity) return snapshot;
    const currentVersion = activity.version(input.sessionId);
    if (currentVersion > observedVersion) {
      observedVersion = currentVersion;
      continue;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return snapshot;
    polling = await activity.waitForChange(input.sessionId, currentVersion, remainingMs);
    if (!polling) return snapshot;
    observedVersion = activity.version(input.sessionId);
  }
  throw new Error('Canonical history boundary polling stopped unexpectedly');
}

function rewindHandle(
  staged: Pick<StagedSessionHistoryRewind, 'publish'>,
  input: RewindStageInput,
): StagedSessionHistoryRewind {
  return {
    ...(input.sourceGeneration === undefined ? {} : { sourceGeneration: input.sourceGeneration }),
    generation: input.generation,
    active: input.active,
    snapshots: input.snapshots,
    sourceRevision: input.expectedRevision,
    targetRevision: canonicalActiveHistoryRevision(input.active),
    ...(input.operationData === undefined ? {} : { operationData: input.operationData }),
    publish: staged.publish,
  };
}

async function resumeStagedRewind(
  context: MutationAdapterContext,
  input: { readonly sessionId: string; readonly operationId: string },
  resumeOptions: { readonly alreadyInIoLane?: true } = {},
): Promise<StagedSessionHistoryRewind | undefined> {
  const target = await requireSession(context.options, input.sessionId);
  const targetPaths = await context.locations.ensure(target);
  const staging = historyMutationStagingPaths(targetPaths, input.operationId);
  const raw = await readOptionalFile(staging.manifest);
  if (raw === undefined) return undefined;
  const manifest = decodeHistoryMutationStagingManifest(raw, input);
  if (!isTurnRetraction(manifest.operationData))
    await resumeHistoryRewindOwnership(targetPaths.sessionDir, staging.sessionDir, manifest);
  const active = await context.files.readActiveStrict(staging.messages);
  // Receipts from earlier versions also hold snapshot copies; publication verifies the
  // Session's own snapshot files instead, so the copies are never read.
  const snapshots = manifest.snapshots;
  validatePlan(manifest.generation, active, snapshots);
  if (canonicalActiveHistoryRevision(active) !== manifest.targetRevision) {
    throw new Error('Staged canonical history target revision changed');
  }
  assertPlannedLineage(manifest.generation, active, snapshots);
  const stageInput: RewindStageInput = {
    kind: 'rewind',
    sessionId: input.sessionId,
    operationId: input.operationId,
    expectedRevision: manifest.sourceRevision,
    sourceGeneration: manifest.sourceGeneration,
    generation: manifest.generation,
    active,
    snapshots,
    ...(manifest.operationData === undefined ? {} : { operationData: manifest.operationData }),
  };
  let published = false;
  const publish = async (publishOptions?: { readonly allowRevisionChange?: true }) => {
    if (published) return;
    await publishRewind(context, targetPaths, stageInput, publishOptions);
    await observeRewindCommittedBestEffort(context.options, stageInput);
    published = true;
    context.options.activity?.notify(input.sessionId);
    // Keep the immutable staged bundle as the operation-scoped rewind
    // receipt. Retry/restart may safely publish it again and finish
    // owner-local projections without exposing a prepared handle.
  };
  const staged = {
    publish: (publishOptions?: { readonly allowRevisionChange?: true }) =>
      resumeOptions.alreadyInIoLane
        ? publish(publishOptions)
        : context.ioLane.run(input.sessionId, () => publish(publishOptions)),
  };
  return rewindHandle(staged, stageInput);
}

async function resumeTurnRetraction(
  context: MutationAdapterContext,
  input: RetractTurnInput,
): Promise<SessionTurnHistoryMutationCommit | undefined> {
  const staged = await resumeStagedRewind(
    context,
    { sessionId: input.sessionId, operationId: input.operationId },
    { alreadyInIoLane: true },
  );
  if (!staged) return undefined;
  const deletedMessageIds = decodeTurnRetractionReceipt(staged.operationData, input);
  const session = await requireSession(context.options, input.sessionId);
  const paths = await context.locations.ensure(session);
  const current = await context.files.readActiveStrict(paths.messages);
  const status =
    canonicalActiveHistoryRevision(current) === staged.targetRevision
      ? 'already-retracted'
      : 'committed';
  await staged.publish();
  const committed = await context.files.readStrict(paths.messages);
  return toTurnHistoryMutationCommit({
    status,
    generation: staged.generation,
    active: committed,
    deletedMessageIds,
  });
}

async function assertReusedRewindIsCurrent(
  paths: SessionHistoryPaths,
  operationId: string,
): Promise<void> {
  try {
    await lstat(historyMutationStagingPaths(paths, operationId).manifest);
    await assertCurrentHistoryRewind(paths.sessionDir, operationId);
  } catch (error) {
    if (!isRecord(error) || error.code !== 'ENOENT') throw error;
  }
}

function decodeTurnRetractionReceipt(data: unknown, input: RetractTurnInput): readonly string[] {
  const reason = isRecord(data) ? data.reason : undefined;
  const deletedMessageIds = isRecord(data) ? data.deletedMessageIds : undefined;
  if (
    !isRecord(data) ||
    data.semanticMutation !== 'retract-turn' ||
    data.turnId !== input.turnId ||
    JSON.stringify(reason) !== JSON.stringify(input.reason) ||
    !Array.isArray(deletedMessageIds) ||
    deletedMessageIds.some((messageId) => typeof messageId !== 'string' || !messageId.trim())
  ) {
    throw new Error('Turn history mutation staging receipt does not match the request');
  }
  return deletedMessageIds.flatMap((messageId) =>
    typeof messageId === 'string' ? [messageId] : [],
  );
}

async function publishFork(
  context: MutationPublicationContext,
  sourcePaths: SessionHistoryPaths,
  paths: SessionHistoryPaths,
  input: StageInput,
): Promise<void> {
  const existing = await context.files.readTargetStrict(paths.messages);
  const expectedRevision = canonicalActiveHistoryRevision(input.active);
  const initializedEmptyTarget = existing?.length === 0;
  if (
    existing &&
    !initializedEmptyTarget &&
    canonicalActiveHistoryRevision(existing) !== expectedRevision
  ) {
    throw new Error('Fork target canonical history already contains a different revision');
  }
  await copySnapshotFiles(sourcePaths, paths, input.snapshots);
  if (initializedEmptyTarget && input.active.length > 0) {
    await context.files.replaceActive(paths.messages, input.active);
  } else if (!existing) {
    await publishMissingForkTarget(context, paths, input.active, expectedRevision);
  }
  await validatePublished(paths, input.sessionId, input.generation, true);
}

async function publishMissingForkTarget(
  context: MutationPublicationContext,
  paths: SessionHistoryPaths,
  active: readonly CanonicalHistoryEnvelope[],
  expectedRevision: string,
): Promise<void> {
  const publication = await context.files.publishInitial(paths.messages, active);
  if (publication.status !== 'already-exists') return;
  const raced = await context.files.readActiveStrict(paths.messages);
  if (canonicalActiveHistoryRevision(raced) !== expectedRevision) {
    throw new Error('Fork target canonical history publication raced');
  }
}

async function publishRewind(
  context: MutationPublicationContext,
  paths: SessionHistoryPaths,
  input: RewindStageInput,
  publishOptions?: { readonly allowRevisionChange?: true },
): Promise<void> {
  if (!isTurnRetraction(input.operationData))
    await assertCurrentHistoryRewind(paths.sessionDir, input.operationId);
  const current = await context.files.readActiveStrict(paths.messages);
  const currentRevision = canonicalActiveHistoryRevision(current);
  const nextRevision = canonicalActiveHistoryRevision(input.active);
  if (
    publishOptions?.allowRevisionChange !== true &&
    currentRevision !== input.expectedRevision &&
    currentRevision !== nextRevision
  ) {
    throw new Error('Canonical history revision changed before Rewind publication');
  }
  await assertStagedRewindReachable(paths, input);
  if (currentRevision !== nextRevision) {
    await context.files.replaceActive(paths.messages, input.active);
  }
  await removeSnapshotsExcept(paths, new Set(input.snapshots.map((snapshot) => snapshot.fileName)));
  await validatePublished(paths, input.sessionId, input.generation, false);
  await markHistoryMutationPublished(
    historyMutationStagingPaths(paths, input.operationId).sessionDir,
    nextRevision,
  );
}

/**
 * Scans the staged active history against the Session's own snapshots before anything is
 * replaced or removed. The scan streams one record at a time, so the retained lineage never
 * sits in memory, and it must reach exactly the snapshots the plan keeps.
 */
async function assertStagedRewindReachable(
  paths: SessionHistoryPaths,
  input: RewindStageInput,
): Promise<void> {
  const { catalog } = await scan(
    { ...paths, messages: historyMutationStagingPaths(paths, input.operationId).messages },
    input.sessionId,
  );
  const reached = catalog.artifacts.filter((artifact) => artifact.kind === 'snapshot');
  if (
    catalog.activeGeneration !== input.generation ||
    reached.length !== input.snapshots.length ||
    input.snapshots.some(
      (snapshot) =>
        !reached.some(
          (artifact) =>
            artifact.fileName === snapshot.fileName && artifact.revision === snapshot.revision,
        ),
    )
  ) {
    throw new Error('Staged canonical history generation is not reachable');
  }
}

async function validatePublished(
  paths: SessionHistoryPaths,
  sessionId: string,
  generation: number,
  cleanupUnexpected: boolean,
): Promise<void> {
  let published = await scan(paths, sessionId);
  if (cleanupUnexpected && published.orphans.length > 0) {
    await removeOrphans(paths, published.orphans);
    published = await scan(paths, sessionId);
  }
  if (published.catalog.activeGeneration !== generation || published.orphans.length > 0) {
    throw new Error('Published canonical history generation is not reachable');
  }
}

async function createStaging(
  paths: SessionHistoryPaths,
  operationId: string,
): Promise<SessionHistoryPaths> {
  const staging = historyMutationStagingPaths(paths, operationId);
  await rm(staging.sessionDir, { recursive: true, force: true });
  await mkdir(staging.sessionDir, { recursive: true, mode: 0o700 });
  return staging;
}

async function requireSession(options: SessionHistoryMutationAdapterOptions, sessionId: string) {
  const session = await options.sessions.get(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  return session;
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function containsMessage(snapshot: SessionHistoryMutationRead, messageId: string): boolean {
  return (
    snapshot.active.some((envelope) => envelope.message_id === messageId) ||
    snapshot.snapshots.some((entry) =>
      entry.entries.some((record) => record.messageId === messageId),
    )
  );
}

type StageInput = ForkStageInput | RewindStageInput;

interface ForkStageInput {
  readonly kind: 'fork';
  readonly sourceSessionId: string;
  readonly sessionId: string;
  readonly operationId: string;
  readonly generation: number;
  readonly active: readonly CanonicalHistoryEnvelope[];
  readonly snapshots: readonly SessionHistorySnapshotFile[];
}

interface RewindStageInput extends Omit<ForkStageInput, 'kind' | 'sourceSessionId'> {
  readonly kind: 'rewind';
  readonly expectedRevision: string;
  readonly sourceGeneration?: number;
  readonly operationData?: unknown;
}

async function observeRewindCommittedBestEffort(
  options: SessionHistoryMutationAdapterOptions,
  input: RewindStageInput,
): Promise<void> {
  try {
    await options.onRewindCommitted?.({
      sessionId: input.sessionId,
      operationId: input.operationId,
      fromGeneration: input.sourceGeneration ?? input.generation,
      toGeneration: input.generation,
    });
  } catch {
    // Evidence projection must never replace a committed canonical Rewind.
  }
}

async function observeForkCommittedBestEffort(
  options: SessionHistoryMutationAdapterOptions,
  input: ForkStageInput,
): Promise<void> {
  try {
    await options.onForkCommitted?.({
      sourceSessionId: input.sourceSessionId,
      targetSessionId: input.sessionId,
      snapshotFiles: input.snapshots.map((snapshot) => snapshot.fileName),
    });
  } catch {
    // Report projection must never replace a committed canonical Fork.
  }
}

/** Snapshot revisions are verified against the files when they are published or copied. */
function validatePlan(
  generation: number,
  active: readonly CanonicalHistoryEnvelope[],
  snapshots: readonly SessionHistorySnapshotFile[],
): void {
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new Error('Invalid history generation');
  }
  if (new Set(snapshots.map((snapshot) => snapshot.generation)).size !== snapshots.length) {
    throw new Error('Duplicate snapshot generation');
  }
  snapshots.forEach(assertSnapshotIdentity);
  void canonicalActiveHistoryRevision(active);
}

/** A snapshot's file name must carry its generation before the name is joined to a path. */
function assertSnapshotIdentity(snapshot: SessionHistorySnapshotFile): void {
  const match = SNAPSHOT_NAME.exec(snapshot.fileName);
  if (!match || Number(match[1]) !== snapshot.generation) {
    throw new Error(`Invalid canonical snapshot identity: ${snapshot.fileName}`);
  }
}

/** Writes the staged active history and reads it back strictly before it becomes a receipt. */
async function writeStagedActive(
  files: MutationPublicationContext['files'],
  path: string,
  active: readonly CanonicalHistoryEnvelope[],
): Promise<void> {
  await writeFile(path, jsonl(active), { encoding: 'utf8', mode: 0o600 });
  const staged = await files.readActiveStrict(path);
  if (canonicalActiveHistoryRevision(staged) !== canonicalActiveHistoryRevision(active)) {
    throw new Error('Staged canonical history does not match its plan');
  }
}

/**
 * Copies every planned snapshot into a new Session, byte for byte. A copy keeps its revision, so
 * the snapshots are independent of each other and need no ordering. Each copy is checked against
 * its planned revision before it becomes visible, so a wrong plan or a source changed since the
 * scan fails here, before the active history is written. A source the scan already verified and
 * that has not changed since is compared byte for byte instead of being hashed again.
 */
async function copySnapshotFiles(
  sourcePaths: SessionHistoryPaths,
  paths: SessionHistoryPaths,
  snapshots: readonly SessionHistorySnapshotFile[],
): Promise<void> {
  await mkdir(paths.snapshots, { recursive: true, mode: 0o700 });
  for (const snapshot of snapshots) {
    await copyCanonicalHistorySnapshotFile(
      join(sourcePaths.snapshots, snapshot.fileName),
      join(paths.snapshots, snapshot.fileName),
      snapshot.revision,
    );
  }
}

async function snapshotReader(
  context: MutationAdapterContext,
  sessionId: string,
): Promise<SessionHistorySnapshotReader> {
  const session = await requireSession(context.options, sessionId);
  const paths = await context.locations.ensure(session);
  const forEach: SessionHistorySnapshotReader['forEach'] = async (snapshot, visit) => {
    assertSnapshotIdentity(snapshot);
    await verifyCanonicalHistorySnapshotFile(
      join(paths.snapshots, snapshot.fileName),
      snapshot.revision,
      visit,
    );
  };
  return {
    forEach,
    read: async (snapshot) => {
      const records: CanonicalHistoryEnvelope[] = [];
      await forEach(snapshot, (record) => {
        records.push(record);
      });
      return records;
    },
  };
}

async function removeSnapshotsExcept(
  paths: SessionHistoryPaths,
  retained: ReadonlySet<string>,
): Promise<void> {
  const names = await readDirectoryIfPresent(paths.snapshots);
  await removeOrphans(
    paths,
    names.filter((name) => SNAPSHOT_NAME.test(name) && !retained.has(name)),
  );
}

async function readDirectoryIfPresent(path: string): Promise<readonly string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

async function removeOrphans(paths: SessionHistoryPaths, names: readonly string[]): Promise<void> {
  await Promise.all(
    names.map((name) => rm(join(paths.snapshots, name), { recursive: true, force: true })),
  );
}

async function cleanupOrphansBestEffort(
  paths: SessionHistoryPaths,
  names: readonly string[],
): Promise<void> {
  await Promise.allSettled(
    names.map((name) => rm(join(paths.snapshots, name), { recursive: true, force: true })),
  );
}

function scan(
  paths: SessionHistoryPaths,
  sessionId: string,
  options?: {
    readonly collectEntries?: boolean;
    readonly verifiedActive?: readonly CanonicalHistoryEnvelope[];
  },
  files?: ReturnType<typeof createCanonicalHistoryFileAdapter>,
) {
  return scanCanonicalHistoryArtifacts(
    {
      activePath: paths.messages,
      snapshotsPath: paths.snapshots,
      sessionId,
    },
    files,
    options,
  );
}

async function cleanup(paths: SessionHistoryPaths): Promise<void> {
  await rm(paths.sessionDir, { recursive: true, force: true });
}

function jsonl(records: readonly CanonicalHistoryEnvelope[]): string {
  return records.map((record) => JSON.stringify(record)).join('\n') + (records.length ? '\n' : '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'code') === 'ENOENT';
}
