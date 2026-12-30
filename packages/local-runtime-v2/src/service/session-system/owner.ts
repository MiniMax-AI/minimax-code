import {
  SessionTitleReviewService,
  type SessionTitleReviewOptions,
} from './sessions/title/session-title-review-service.js';
import type { GlobalEventPublisher } from '@mavis/shared/global-events';
import type { AppDb } from '../../infra/db/client.js';
import type { AgentSurfacePolicy } from './contracts.js';
import type { StorageRetentionPolicy } from '../../infra/storage-retention/index.js';
import path, { join } from 'node:path';
import { deleteLegacyDaemonSessionMessages } from '../../infra/legacy-db/cleanup.js';
import { createLegacyOpencodeReadonlySource } from '../../infra/legacy-db/readonly-source.js';
import {
  createSessionSystemAgentProjection,
  type SessionCompactionFactSink,
  type SessionConversationFactSink,
} from './agent-projection.js';
import { SessionFilesService, type SessionFilesServiceOptions } from './files/service.js';
import { SessionArtifactsService } from './files/artifacts-service.js';
import type { ArtifactLibraryService } from './files/library/service.js';
import { createSideChatDataCapability } from './sessions/sidechat-data-capability.js';
import { createSessionForkDataCapability } from './fork/index.js';
import { createSessionAssetRepository } from './files/repo/assets.js';
import { createSessionFileSyncRepository } from './files/repo/file-syncs.js';
import {
  createHistoryPersistenceRepository,
  createLegacyHistorySourceReader,
  LegacyOpencodeImporter,
  type LegacyCanonicalRecoveryEvent,
  type LegacyImportedAssetPort,
} from './legacy-migration/index.js';
import { createLegacySessionMigrationRepository } from './legacy-migration/repo/migration-repository.js';
import { createOrphanBlobSweepMaintenance } from './messages/repo/blob-store/orphan-sweep.js';
import {
  createReleasedSessionHistoryReader,
  createSessionHistoryActivity,
  createSessionHistoryIoLane,
  createSessionHistoryLocationResolver,
  createSessionSystemCanonicalHistoryProvider,
  createSessionHistoryMutationAdapter,
  createSessionRewindCapability,
  ConversationActionProjectionService,
  MessageQueryService,
  SessionSourceQueryService,
  SessionInputSummaryService,
  UserMessageCommitService,
  type CanonicalHistoryMessage,
  type CanonicalHistoryPort,
  type MessageOriginProjection,
  type SessionInputNavigationDiffReader,
  type SessionHistoryIoLane,
  type SessionHistoryLocationResolver,
  type SessionSystemCanonicalHistoryProvider,
} from './messages/index.js';
import { createHistoryMutationReceiptRetentionPolicy } from './retention/history-mutation-receipt-retention.js';
import { createMessageRepository } from './messages/repo/drizzle.js';
import {
  MessageWriteObservers,
  type MessageWriteObserver,
} from './messages/repo/write-observers.js';
import { createSessionSourceProjectionRepository } from './messages/repo/source-query.js';
import { createQueryCollapseProjector } from './query-collapse-projector.js';
import { createQueryCollapseState } from './query-collapse-state.js';
import { SidebarQueryService } from './projects/sidebar/query.js';
import { initializeProjectDomain } from './projects/initialize.js';
import { createProjectRepository } from './projects/repo/drizzle.js';
import { CommittedQueueService } from './queue/committed-service.js';
import type { QueueCommittedFactSink } from './queue/committed-service.js';
import { QueueCommittedFactHub } from './queue/committed-fact-hub.js';
import { createQueueDispatchCapability } from './queue/dispatch-capability.js';
import { createQueueRepository } from './queue/repo/drizzle.js';
import {
  EMPTY_COORDINATOR_ROSTER,
  createCoordinatorOwnership,
  type AssignmentCleanupPort,
  type AssignmentTaskIndex,
  type AssignmentTaskRepository,
  type CoordinatorRoster,
} from './assignment-tasks/index.js';
import { QueueService, type QueueServiceOptions } from './queue/service.js';
import { createQueueTurnAdmissionPriorityFence } from './queue/turn-priority-fence.js';
import type { QueueClaimAcceptanceLookup, QueueRepositoryOptions } from './queue/repo/contract.js';
import { initializeSessionDomain } from './sessions/initialize.js';
import { createSessionInteractionModeCapability } from './sessions/interaction-mode-capability.js';
import { createTaskExecutionAdmissionCapability } from './sessions/task-execution-admission.js';
import {
  createSessionExecutionSource,
  createSessionStateWriter,
} from './sessions/recovery/capabilities.js';
import { createSessionRepository, readSessionAgentName } from './sessions/repo/drizzle.js';
import { SessionActivationService } from './sessions/lifecycle/activation-service.js';
import {
  createNativeSessionRecordService,
  type NativeSessionAgentDirectory,
} from './sessions/support/native-record-factory.js';
import type { SessionBackfillDiagnostics } from './sessions/lifecycle/record-service.js';
import type { SessionToolCallModePolicy } from './sessions/support/tool-call-mode.js';
import type { WorktreeCreationProgressSink } from './sessions/support/worktree-creation-progress.js';
import { SessionArtifactService } from './sessions/support/artifact-service.js';
import { createPlanDocumentOwner } from './sessions/support/plan-document.js';
import { SessionDeletionGate } from './sessions/lifecycle/deletion-gate.js';
import {
  createConversationMutationState,
  createSessionOperationIntentRepository,
} from './mutation/index.js';
import {
  SessionRecoveryService,
  type SessionRecoveryServiceOptions,
} from './sessions/recovery/recovery-service.js';
import {
  createSubagentExecutionEvents,
  type SubagentExecutionCommittedFact,
} from './session-send/subagent-execution-events.js';
import {
  RootSessionInvariantService,
  type RootAgentPort,
} from './sessions/root/root-invariant-service.js';
import {
  SessionTitleService,
  sweepStaleEmptyRootSessions,
  type SessionFactSink,
  type SessionRecordServiceDeps,
  type SessionTitleServiceOptions,
  type StaleEmptySessionSweepDiagnostics,
} from './sessions/index.js';
import { SessionStreamService } from './stream/session-stream-service.js';
import { createSessionStreamProjection } from './stream/projection-writer.js';
import { createSessionUsageRepository } from './usage/repo/drizzle.js';
import { recordCommittedPiUsage } from './usage/pi-usage.js';
import { SessionUsageService } from './usage/service.js';
import { createSessionUsageCommitSignal } from './usage/commit-signal.js';
import { SessionLlmCallReportStore, SessionReportService } from '@mavis/session-report';
import { createLegacyHistoryRetentionPolicy } from './retention/legacy-history-retention.js';
import {
  createTurnDiffRetentionPolicy,
  type TurnDiffRetentionPort,
} from './retention/turn-diff-retention.js';
import { formatRuntimeModelIdentity } from '../model-system/index.js';
import {
  repairRootProjectHistory,
  type RootProjectHistoryRepairDiagnostics,
} from './_migration-root-project-history-repair.js';
import {
  repairLegacyDefaultProjectHistory,
  type LegacyDefaultProjectHistoryRepairDiagnostics,
} from './projects/legacy-default-project-history-repair.js';
import {
  applyArchivedProjectSidebarBaseline,
  type ArchivedProjectSidebarBaselineDiagnostics,
} from './projects/archived-project-sidebar-baseline.js';

export interface InitializeSessionSystemOptions {
  /** Best-effort product notification of a committed parent timeline lifecycle message. */
  readonly onSubagentExecutionCommitted?: (fact: SubagentExecutionCommittedFact) => void;
  readonly db: AppDb;
  /**
   * Assignment task rows. They live in the Bunny store (`bunny/data/bunny.sqlite`), which the
   * application assembly opens; the Session System takes the repository, never the connection.
   */
  readonly assignmentTasks: AssignmentTaskRepository & AssignmentTaskIndex;
  /** Spaces, their Session links and imported files: the same store, handed over the same way. */
  readonly artifactLibrary: ArtifactLibraryService;
  /** Built-in coordinator Agents; absent means none, so every Session is ordinary. */
  readonly coordinatorRoster?: CoordinatorRoster;
  /** Disable citation history projection without changing ordinary message persistence. */
  readonly sourceProjectionEnabled?: boolean;
  /** Kept in step with message rows in each write's transaction, by every message writer. */
  readonly messageWriteObservers?: readonly MessageWriteObserver[];
  readonly dataDir: string;
  readonly agents: NativeSessionAgentDirectory;
  readonly rootAgents: RootAgentPort;
  /** Agents with their own surface: hidden Root Sessions, private home directories. */
  readonly agentSurfaces?: AgentSurfacePolicy;
  readonly defaultWorkspaceDir: () => string;
  readonly titlePolicy: SessionRecordServiceDeps['titlePolicy'];
  readonly resolveRequestedModel?: SessionRecordServiceDeps['resolveRequestedModel'];
  /** Tool call mode for new Sessions and for Sessions after a committed summary compaction. */
  readonly toolCallMode?: SessionToolCallModePolicy;
  readonly facts: SessionFactSink;
  readonly conversationFacts: SessionConversationFactSink;
  readonly compactionFacts?: SessionCompactionFactSink;
  /** Fallback global event publisher for terminal failures outside normal TURN_TERMINAL. */
  readonly publishGlobalEvent?: GlobalEventPublisher;
  readonly title: Pick<
    SessionTitleServiceOptions,
    'model' | 'locale' | 'onOutcome' | 'onFailure'
  > & {
    readonly onReviewOutcome?: SessionTitleReviewOptions['onOutcome'];
  };
  readonly queueFacts: QueueCommittedFactSink;
  readonly resolveQueueModel?: QueueServiceOptions['resolveModel'];
  readonly legacyMigration: {
    readonly primaryAgentName: string;
    readonly assets: LegacyImportedAssetPort;
    readonly onCanonicalRecovery?: (event: LegacyCanonicalRecoveryEvent) => void;
  };
  readonly inputNavigationDiffs: SessionInputNavigationDiffReader;
  /** Injected steered-provenance derivation for stream projection query keys. */
  readonly steeringProjection?: (queryKey: string) => Readonly<Record<string, unknown>>;
  /** Injected origin-marker projection for streamed message frames. */
  readonly originProjection?: MessageOriginProjection;
  readonly onPinnedSessionImported?: (sessionId: string) => Promise<void>;
  /**
   * Pinned project ids from the Pin owner. The archived-project sidebar
   * baseline runs only when this is provided, so it never hides a project
   * pinned through the pinned order.
   */
  readonly pinnedProjectIds?: () => Promise<readonly number[]>;
  /** Pinned session ids from the Pin owner, excluded from startup empty-session cleanup. */
  readonly pinnedSessionIds?: () => Promise<readonly string[]>;
  /** Main database booted in safe-mode; startup sweeps skip mutating persisted sessions. */
  readonly mainDatabaseSafeMode?: boolean;
  /** False for quarantined clones that skip startup recovery of persisted state. */
  readonly recoverPersistedState?: boolean;
  readonly makeSessionId?: () => string;
  readonly nowMs?: () => number;
  /** Advisory progress of `new-worktree` creation while a create request runs. */
  readonly worktreeProgress?: WorktreeCreationProgressSink;
  /**
   * Best-effort diagnostics for the startup full-Session-definition backfill.
   * Production passes a logger-backed sink; tests may inject a spy or omit.
   */
  readonly backfillDiagnostics?: SessionBackfillDiagnostics;
  /** Best-effort repair for a narrowly proven historical root Project misclassification. */
  readonly rootProjectHistoryRepairDiagnostics?: RootProjectHistoryRepairDiagnostics;
  /** Best-effort repair for historical default roots left on a workspace Project. */
  readonly legacyDefaultProjectHistoryRepairDiagnostics?: LegacyDefaultProjectHistoryRepairDiagnostics;
  /** One-time baseline that keeps already-vanished archived projects out of the sidebar. */
  readonly archivedProjectSidebarBaselineDiagnostics?: ArchivedProjectSidebarBaselineDiagnostics;
  /** Best-effort startup cleanup of stale 0-message unnamed conversation shells. */
  readonly staleEmptySessionSweepDiagnostics?: StaleEmptySessionSweepDiagnostics;
  /** Existing Agent config read used to prove Custom root incarnations during startup repair. */
  readonly getAgentOwnerIdentity?: Parameters<
    typeof repairLegacyDefaultProjectHistory
  >[0]['getAgentOwnerIdentity'];
  readonly storageRetention?: TurnDiffRetentionPort & {
    readonly logger?: {
      warn(fields: Record<string, unknown>, message: string): void;
    };
  };
  readonly runtimeOwnerIdentity?: {
    createOwnerId(kind: 'queue-claim'): string;
    isOwnerAlive(ownerId: string): boolean | undefined;
  };
}

/** The artifact catalog lists session deliveries from the shared database and the library's spaces and imports. */
function createArtifactCatalog(
  options: InitializeSessionSystemOptions,
  files: SessionFilesService,
): SessionArtifactsService {
  return new SessionArtifactsService(options.db, files, options.artifactLibrary);
}

/** Every writer of the message rows shares one set of write observers. */
function createSessionMessages(
  options: InitializeSessionSystemOptions,
  nowMs: () => number,
  deletionGate: SessionDeletionGate,
  sessions: Parameters<typeof createSessionRewindCapability>[0]['sessions'],
) {
  const writeObservers = new MessageWriteObservers(options.messageWriteObservers);
  const messages = createMessageRepository({
    db: options.db,
    dataDir: options.dataDir,
    writeObservers,
    sourceProjectionEnabled: options.sourceProjectionEnabled,
    nowMs,
    userMessageAdmission: deletionGate.turnAdmission,
  });
  const rewind = createSessionRewindCapability({
    db: options.db,
    messages,
    sessions,
    nowMs,
    writeObservers,
  });
  return { messages, rewind };
}

function createSidebarQueryService(options: InitializeSessionSystemOptions, nowMs: () => number) {
  return new SidebarQueryService(
    options.db,
    nowMs,
    (agentName) => path.join(options.dataDir, 'agents', agentName, 'workspace'),
    () => options.assignmentTasks.bunnyCreatedSessionIds(),
  );
}

/** One production graph over the shared AppDb; repositories never own the connection. */
export function initializeSessionSystem(options: InitializeSessionSystemOptions) {
  const nowMs = options.nowMs ?? Date.now;
  const { sessions, historyLocations, interactionMode, planDocuments } =
    createSessionMetadataCapabilities(options, nowMs);
  const taskExecutionAdmission = createTaskExecutionAdmissionCapability({ db: options.db });
  const deletionGate = new SessionDeletionGate({ db: options.db });
  const { messages, rewind } = createSessionMessages(options, nowMs, deletionGate, sessions);
  const usage = createSessionUsageRepository({ db: options.db });
  const usageCommits = createSessionUsageCommitSignal();
  const projects = createSessionProjectRepository(options);
  const assets = createSessionAssets(options, sessions);
  const operationIntents = createSessionOperationIntentRepository({ nowMs });
  const conversationMutationState = createConversationMutationState(options.db, operationIntents);
  const turnAdmission = createTurnAdmission(deletionGate, operationIntents);
  const queueAdmission = createQueueAdmission(deletionGate, operationIntents);
  const legacyMigrations = createLegacyMigrations(options.db, nowMs);
  const assignmentStores = {
    assignmentTasks: options.assignmentTasks,
    // Session deletion and the startup sweep clean task rows up through the same repository.
    assignmentCleanup: options.assignmentTasks satisfies AssignmentCleanupPort,
  };
  const coordinatorOwnership = createOwnership(options, sessions);
  const queueRepository = createQueueRepository({
    db: options.db,
    nowMs,
    enqueueAdmission: queueAdmission,
    ...queueRuntimeOwnerOptions(options.runtimeOwnerIdentity),
  });
  const queueFacts = new QueueCommittedFactHub(options.queueFacts);
  const sideChats = createSideChatDataCapability({
    db: options.db,
    queue: queueRepository,
    messages,
    deletion: deletionGate.turnAdmission,
    resolveModel: options.resolveQueueModel,
  });
  const queryCollapseState = createQueryCollapseState({ db: options.db, nowMs });
  const { canonicalHistory, historyMutation, historyPersistence, ioLane, llmCalls, reporting } =
    createSessionHistoryCapabilities(options, sessions, historyLocations, nowMs);
  const { legacy, onLegacyCleanupError } = createLegacySessionCapabilities({
    options,
    migrations: legacyMigrations,
    sessions,
    messages,
    canonicalHistory,
    nowMs,
  });
  const query = new MessageQueryService({ messages, sessions, sideChats, readiness: legacy });
  const stream = new SessionStreamService({ messages: query, nowMs });
  const storageMaintenance = createSessionStorageMaintenance(options, ioLane);
  const records = createSessionRecordService({
    options,
    sessions,
    projects,
    canonicalHistory,
    nowMs,
  });
  const fork = createSessionForkDataCapability({
    sessions,
    records,
    messages,
    assets,
    historyMutation,
  });
  const roots = new RootSessionInvariantService({
    sessions,
    agents: options.rootAgents,
    ...(options.agentSurfaces ? { agentSurfaces: options.agentSurfaces } : {}),
    creation: records,
    legacyRoot: legacy,
  });
  const activation = createSessionActivationService(sessions, options.facts);
  const { titles, titleReviews } = createSessionTitles(sessions, records, options);
  const sessionDomain = initializeSessionDomain({ repository: sessions, discovery: legacy });
  const projectDomain = initializeProjectDomain({ repository: projects, sessions, nowMs });
  const queue = new CommittedQueueService({
    queue: new QueueService({
      store: queueRepository,
      sessions,
      nowMs,
      resolveModel: options.resolveQueueModel,
    }),
    facts: queueFacts,
  });
  const files = createSessionFilesService(options.db, { sessions, messages, assets, nowMs });
  const artifactCatalog = createArtifactCatalog(options, files);
  const inputSummaries = createInputSummaries(options, sessions, legacy, files);
  const artifacts = new SessionArtifactService({
    queue,
    files,
    usage,
    messages,
    history: historyPersistence,
    onLegacyCleanupError,
    canonicalHistory,
    stream,
    ...createSessionDirectoryOwners(historyLocations, sessions),
  });
  const { agentProjection, conversationActions, streamProjection } = createAgentCapabilities({
    options,
    sessions,
    messages,
    stream,
    queryCollapseState,
    operations: operationIntents,
    conversationMutationState,
    llmCalls,
    nowMs,
  });
  const usageProjector = createUsageProjector({ sessions, usage, usageCommits, nowMs });
  return {
    repositories: {
      sessions,
      projects,
      messages,
      queue: queueRepository,
      usage,
      assets,
      legacyMigrations,
      operationIntents,
      ...assignmentStores,
    },
    sessions: {
      ...sessionDomain,
      historyMutation,
      operationIntents,
      records,
      root: roots,
      activation,
      recovery: createRecoveryService({ sessions, messages, canonicalHistory, stream }, options),
      state: createSessionStateWriter(sessions),
      execution: createSessionExecutionSource(sessions, legacy),
      interactionMode,
      taskExecutionAdmission,
      deletion: createSessionDeletionCapability(deletionGate, turnAdmission),
    },
    messages: {
      repository: messages,
      query,
      sources: createSessionSourceHistory(options, messages, sessions, legacy),
      conversationActions,
      userMessages: new UserMessageCommitService({ messages, nowMs }),
      inputSummaries,
      rewind,
    },
    fork,
    sideChats,
    projects: {
      ...projectDomain,
      sidebar: createSidebarQueryService(options, nowMs),
    },
    files,
    artifactCatalog,
    coordinatorOwnership,
    queue: {
      repository: queueRepository,
      committed: queue,
      priorityFence: createQueueTurnAdmissionPriorityFence({ facts: queueFacts }),
      submission: queue,
      facts: queueFacts,
      createDispatch: (acceptance: QueueClaimAcceptanceLookup) =>
        createQueueDispatchCapability({
          repository: queueRepository,
          acceptance,
          facts: queueFacts,
        }),
    },
    usage: createSessionUsageCapability(usage, usageProjector, usageCommits),
    titles,
    titleReviews,
    stream,
    canonicalHistory,
    historyLocations,
    planDocuments,
    conversationMutationState,
    legacy,
    artifacts,
    reporting,
    llmCalls,
    agentProjection,
    /** The stream projection's writer, which a capability owner may wrap (event-driven 6.4). */
    streamProjection: { wrap: streamProjection.wrap },
    queryCollapse: { state: queryCollapseState },
    ready: createSessionSystemReadyHandler(options, queryCollapseState, historyLocations),
    ...storageMaintenance.exports,
    close: createSessionSystemCloser({
      titles: [titles, titleReviews],
      stream,
      artifactCatalog,
      roster: coordinatorOwnership.roster,
      sessions,
      closeMaintenance: storageMaintenance.close,
    }),
  };
}

function createSessionActivationService(
  sessions: ReturnType<typeof createSessionRepository>,
  facts: SessionFactSink,
) {
  return new SessionActivationService({
    writer: {
      reopenArchivedSession: async (sessionId) => {
        const previous = await sessions.get(sessionId);
        const updated = await sessions.update(sessionId, { archived: false });
        if (updated && (previous?.visibility ?? 'visible') !== (updated.visibility ?? 'visible')) {
          facts.handle({ kind: 'visibility-updated', session: updated });
        }
        return updated;
      },
    },
    facts,
  });
}

function createSessionUsageCapability(
  repository: ReturnType<typeof createSessionUsageRepository>,
  projector: ReturnType<typeof createUsageProjector>,
  commits: ReturnType<typeof createSessionUsageCommitSignal>,
) {
  return { repository, service: new SessionUsageService(repository), projector, commits };
}

function createSessionProjectRepository(options: InitializeSessionSystemOptions) {
  const surfaces = options.agentSurfaces;
  return createProjectRepository({
    db: options.db,
    ...(surfaces ? { privateWorkspaceRoots: () => surfaces.privateWorkspaceRoots() } : {}),
  });
}

function createSessionSystemReadyHandler(
  options: InitializeSessionSystemOptions,
  queryCollapseState: ReturnType<typeof createQueryCollapseState>,
  historyLocations: SessionHistoryLocationResolver,
): () => Promise<void> {
  let rootProjectHistoryRepair: Promise<unknown> | undefined;
  let legacyDefaultProjectHistoryRepair: Promise<unknown> | undefined;
  let archivedProjectSidebarBaselineChecked = false;
  let staleEmptySessionSweep: Promise<unknown> | undefined;
  return async () => {
    rootProjectHistoryRepair ??= repairRootProjectHistory({
      db: options.db,
      dataDir: options.dataDir,
      defaultWorkspaceDir: options.defaultWorkspaceDir,
      rootAgents: options.rootAgents,
      diagnostics: options.rootProjectHistoryRepairDiagnostics,
    });
    await rootProjectHistoryRepair;
    legacyDefaultProjectHistoryRepair ??= repairLegacyDefaultProjectHistory({
      db: options.db,
      dataDir: options.dataDir,
      defaultWorkspaceDir: options.defaultWorkspaceDir,
      rootAgents: options.rootAgents,
      ...(options.getAgentOwnerIdentity
        ? { getAgentOwnerIdentity: options.getAgentOwnerIdentity }
        : {}),
      diagnostics: options.legacyDefaultProjectHistoryRepairDiagnostics,
    });
    await legacyDefaultProjectHistoryRepair;
    // After both repairs: they move historical sessions between projects, and
    // the baseline must judge each project by its final session set.
    if (!archivedProjectSidebarBaselineChecked && options.pinnedProjectIds) {
      archivedProjectSidebarBaselineChecked = true;
      await applyArchivedProjectSidebarBaseline({
        db: options.db,
        nowMs: options.nowMs ?? Date.now,
        agentInternalWorkspaceDir: (agentName) =>
          path.join(options.dataDir, 'agents', agentName, 'workspace'),
        pinnedProjectIds: options.pinnedProjectIds,
        diagnostics: options.archivedProjectSidebarBaselineDiagnostics,
      });
    }
    await queryCollapseState.recoverUnfinished();
    staleEmptySessionSweep ??= runStartupStaleEmptySessionSweep(options, historyLocations);
    await staleEmptySessionSweep;
  };
}

function runStartupStaleEmptySessionSweep(
  options: InitializeSessionSystemOptions,
  historyLocations: SessionHistoryLocationResolver,
) {
  return sweepStaleEmptyRootSessions({
    db: options.db,
    historyLocations,
    nowMs: options.nowMs ?? Date.now,
    guard: {
      mainDatabaseSafeMode: options.mainDatabaseSafeMode === true,
      persistedStateRecovered: options.recoverPersistedState !== false,
    },
    agentInternalWorkspaceDir: (agentName) =>
      path.join(options.dataDir, 'agents', agentName, 'workspace'),
    rootAgents: options.rootAgents,
    ...(options.pinnedSessionIds ? { pinnedSessionIds: options.pinnedSessionIds } : {}),
    ...(options.staleEmptySessionSweepDiagnostics
      ? { diagnostics: options.staleEmptySessionSweepDiagnostics }
      : {}),
  });
}

function createSessionRecordService(input: {
  readonly options: InitializeSessionSystemOptions;
  readonly sessions: ReturnType<typeof createSessionRepository>;
  readonly projects: ReturnType<typeof createProjectRepository>;
  readonly canonicalHistory: SessionSystemCanonicalHistoryProvider;
  readonly nowMs: () => number;
}) {
  const { options, sessions, projects, canonicalHistory, nowMs } = input;
  return createNativeSessionRecordService({
    sessionRepository: sessions,
    projectRepository: projects,
    agentDirectory: options.agents,
    titlePolicy: options.titlePolicy,
    ...(options.resolveRequestedModel
      ? { resolveRequestedModel: options.resolveRequestedModel }
      : {}),
    artifacts: canonicalHistory,
    facts: options.facts,
    defaultWorkspaceDir: options.defaultWorkspaceDir,
    agentInternalWorkspaceDir: (agentName) =>
      path.join(options.dataDir, 'agents', agentName, 'workspace'),
    sessionDefaultWorkspaceDir: (sessionId) =>
      path.join(options.dataDir, 'sessions', sessionId, 'workspace'),
    ...(options.makeSessionId ? { makeSessionId: options.makeSessionId } : {}),
    ...(options.backfillDiagnostics ? { backfillDiagnostics: options.backfillDiagnostics } : {}),
    ...(options.toolCallMode ? { toolCallMode: options.toolCallMode } : {}),
    ...(options.agentSurfaces ? { agentSurfaces: options.agentSurfaces } : {}),
    ...(options.worktreeProgress ? { worktreeProgress: options.worktreeProgress } : {}),
    nowMs,
  });
}

function createSessionSourceHistory(
  options: Pick<InitializeSessionSystemOptions, 'db' | 'sourceProjectionEnabled'>,
  messages: ReturnType<typeof createMessageRepository>,
  sessions: ReturnType<typeof createSessionRepository>,
  readiness: LegacyOpencodeImporter,
): SessionSourceQueryService {
  return new SessionSourceQueryService({
    enabled: options.sourceProjectionEnabled,
    sources: createSessionSourceProjectionRepository({ db: options.db }),
    messages,
    sessions,
    readiness,
  });
}

function createSessionMetadataCapabilities(
  options: Pick<InitializeSessionSystemOptions, 'dataDir' | 'db'>,
  nowMs: () => number,
) {
  const sessions = createSessionRepository({
    db: options.db,
    nowMs,
    readonlyDatabasePath: path.join(options.dataDir, 'v2', 'sqlite', 'runtime-state.sqlite'),
    agentInternalWorkspaceDir: (agentName) =>
      path.join(options.dataDir, 'agents', agentName, 'workspace'),
  });
  const historyLocations = createSessionHistoryLocationResolver({
    dataDir: options.dataDir,
    sessions,
  });
  const interactionMode = createSessionInteractionModeCapability({ db: options.db, nowMs });
  const planDocuments = createPlanDocumentOwner({
    dataDir: options.dataDir,
    sessions,
    modes: interactionMode,
    locations: historyLocations,
  });
  return { sessions, historyLocations, interactionMode, planDocuments };
}

function createSessionDirectoryOwners(
  historyLocations: SessionHistoryLocationResolver,
  sessions: ReturnType<typeof createSessionRepository>,
) {
  const locate = async (sessionId: string) => {
    const session = await sessions.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    return historyLocations.ensure(session);
  };
  return {
    reports: {
      ensureDirectory: async (sessionId: string) => (await locate(sessionId)).reports,
      inspectDirectory: async (sessionId: string) =>
        (await historyLocations.inspectSession(sessionId))?.paths.reports,
    },
    snapshots: {
      resolveDirectory: async (sessionId: string) => (await locate(sessionId)).snapshots,
      inspectDirectory: async (sessionId: string) =>
        (await historyLocations.inspectSession(sessionId))?.paths.snapshots,
    },
  };
}

function createLegacySessionCapabilities(input: {
  readonly options: InitializeSessionSystemOptions;
  readonly migrations: ReturnType<typeof createLegacySessionMigrationRepository>;
  readonly sessions: ReturnType<typeof createSessionRepository>;
  readonly messages: ReturnType<typeof createMessageRepository>;
  readonly canonicalHistory: SessionSystemCanonicalHistoryProvider;
  readonly nowMs: () => number;
}) {
  const source = createLegacyOpencodeReadonlySource({ sourceDataDir: input.options.dataDir });
  const onLegacyCleanupError = (error: unknown, sessionId: string): void =>
    input.options.storageRetention?.logger?.warn(
      { error, sessionId },
      'Legacy Session copy cleanup failed',
    );
  const legacy = new LegacyOpencodeImporter({
    source,
    migrations: input.migrations,
    sessions: input.sessions,
    messages: input.messages,
    history: createLegacyMigrationHistory(input.canonicalHistory),
    assets: input.options.legacyMigration.assets,
    sourceDeletion: {
      deleteSessionMessages: (identity) => {
        deleteLegacyDaemonSessionMessages({ dataDir: input.options.dataDir, identity });
      },
      onError: onLegacyCleanupError,
    },
    defaultWorkspaceDir: input.options.defaultWorkspaceDir,
    primaryAgentName: input.options.legacyMigration.primaryAgentName,
    onPinnedSessionImported:
      input.options.onPinnedSessionImported ??
      (async () => {
        throw new Error('Imported Session Pin callback is not bound');
      }),
    onCanonicalRecovery: input.options.legacyMigration.onCanonicalRecovery,
    nowMs: input.nowMs,
  });
  return { legacy, onLegacyCleanupError };
}

function createQueryCollapseAgentProjectionOptions(
  state: ReturnType<typeof createQueryCollapseState>,
  messages: ReturnType<typeof createMessageRepository>,
  stream: SessionStreamService,
) {
  return {
    queryKeyForTurn: async (sessionId: string, turnId: string) =>
      (await state.findProcessingByCurrentTurn(sessionId, turnId))?.queryKey,
    queryCollapse: createQueryCollapseProjector({ state, messages, stream }),
  };
}

function createLegacyMigrations(db: AppDb, nowMs: () => number) {
  return createLegacySessionMigrationRepository({ db, nowMs });
}

function createSessionHistoryCapabilities(
  options: Pick<InitializeSessionSystemOptions, 'dataDir' | 'db'>,
  sessions: ReturnType<typeof createSessionRepository>,
  locations: SessionHistoryLocationResolver,
  nowMs: () => number,
) {
  const llmCalls = new SessionLlmCallReportStore({ locations });
  const reporting = new SessionReportService({ sessions, locations });
  const releasedHistory = createReleasedSessionHistoryReader({
    dataDir: options.dataDir,
    sessions,
    locations,
  });
  const ioLane = createSessionHistoryIoLane();
  const activity = createSessionHistoryActivity();
  const historyPersistence = createHistoryPersistenceRepository({ db: options.db });
  const legacyHistory = {
    sources: createLegacyHistorySourceReader({
      db: options.db,
      readLedgerSnapshot: (sessionId: string) => releasedHistory.readLedgerSnapshot(sessionId),
    }),
    checkpoints: historyPersistence,
  };
  const canonicalHistory = createSessionSystemCanonicalHistoryProvider({
    dataDir: options.dataDir,
    sessions,
    locations,
    legacyHistory,
    ioLane,
    activity,
    nowMs,
  });
  const historyMutation = createSessionHistoryMutationAdapter({
    dataDir: options.dataDir,
    sessions,
    locations,
    legacyHistory,
    ioLane,
    activity,
    onRewindCommitted: (input) => llmCalls.pruneAfterRewind({ sessionId: input.sessionId }),
    onForkCommitted: (input) => llmCalls.copySnapshotCompanions(input),
  });
  return { canonicalHistory, historyMutation, historyPersistence, ioLane, llmCalls, reporting };
}

/** Session-owned storage retention and post-ready background maintenance tasks. */
function createSessionStorageMaintenance(
  options: Pick<
    InitializeSessionSystemOptions,
    | 'db'
    | 'dataDir'
    | 'nowMs'
    | 'storageRetention'
    | 'mainDatabaseSafeMode'
    | 'recoverPersistedState'
  >,
  ioLane: SessionHistoryIoLane,
) {
  const orphanBlobSweep = createOrphanBlobSweepMaintenance(options);
  const storageRetentionPolicies: readonly StorageRetentionPolicy[] = [
    ...(options.storageRetention ? [createTurnDiffRetentionPolicy(options.storageRetention)] : []),
    createHistoryMutationReceiptRetentionPolicy({ dataDir: options.dataDir, ioLane }),
    createLegacyHistoryRetentionPolicy({ db: options.db, dataDir: options.dataDir }),
  ];
  return {
    exports: {
      storageRetentionPolicies,
      backgroundMaintenance: orphanBlobSweep.maintenance,
    },
    close: orphanBlobSweep.close,
  };
}

function queueRuntimeOwnerOptions(
  identity: InitializeSessionSystemOptions['runtimeOwnerIdentity'],
): Partial<Pick<QueueRepositoryOptions, 'claimOwnerId' | 'isClaimOwnerAlive'>> {
  if (!identity) return {};
  return {
    claimOwnerId: identity.createOwnerId('queue-claim'),
    isClaimOwnerAlive: (ownerId) => identity.isOwnerAlive(ownerId) !== false,
  };
}

function createSessionAssets(
  options: Pick<InitializeSessionSystemOptions, 'db' | 'dataDir'>,
  sessions: ReturnType<typeof createSessionRepository>,
) {
  return createSessionAssetRepository({
    db: options.db,
    resolveSessionWorkspaceRoot: async (sessionId) => (await sessions.get(sessionId))?.workspaceDir,
    resolveLegacySessionAssetRoot: (sessionId) =>
      join(options.dataDir, 'v2', 'session-assets', sessionId),
  });
}

function createSessionDeletionCapability(
  deletionGate: SessionDeletionGate,
  turnAdmission: ReturnType<typeof createTurnAdmission>,
) {
  return {
    begin: (sessionId: string) => deletionGate.begin(sessionId),
    complete: (sessionId: string) => deletionGate.complete(sessionId),
    isDeleting: (sessionId: string) => deletionGate.isDeleting(sessionId),
    turnAdmission,
  };
}

function createTurnAdmission(
  deletionGate: SessionDeletionGate,
  operations: ReturnType<typeof createSessionOperationIntentRepository>,
) {
  return {
    rejectionInTransaction: (db: AppDb, input: { readonly sessionId: string }) =>
      deletionGate.turnAdmission.rejectionInTransaction(db, input) ??
      (operations.blocksSessionInTransaction(db, input.sessionId)
        ? ('session-mutating' as const)
        : undefined),
  };
}

function createQueueAdmission(
  deletionGate: SessionDeletionGate,
  operations: ReturnType<typeof createSessionOperationIntentRepository>,
) {
  return {
    rejectionInTransaction: (
      db: AppDb,
      input: { readonly sessionId: string; readonly nowMs: number },
    ) =>
      deletionGate.queueAdmission.rejectionInTransaction(db, input) ??
      (operations.blocksSessionInTransaction(db, input.sessionId)
        ? ('maintenance-active' as const)
        : undefined),
  };
}

/** Recovery closes durable child-turn markers before clearing stale Session state. */
function createRecoveryService(
  deps: Omit<SessionRecoveryServiceOptions, 'subagentExecutions'> &
    Omit<Parameters<typeof createSubagentExecutionEvents>[0], 'onCommitted'>,
  options: Pick<InitializeSessionSystemOptions, 'onSubagentExecutionCommitted'>,
): SessionRecoveryService {
  const { stream, ...recovery } = deps;
  return new SessionRecoveryService({
    ...recovery,
    subagentExecutions: createSubagentExecutionEvents({
      sessions: deps.sessions,
      messages: deps.messages,
      stream,
      onCommitted: options.onSubagentExecutionCommitted,
    }),
  });
}

function createAgentCapabilities(input: {
  readonly options: InitializeSessionSystemOptions;
  readonly sessions: ReturnType<typeof createSessionRepository>;
  readonly messages: ReturnType<typeof createMessageRepository>;
  readonly stream: SessionStreamService;
  readonly queryCollapseState: ReturnType<typeof createQueryCollapseState>;
  readonly operations: ReturnType<typeof createSessionOperationIntentRepository>;
  readonly conversationMutationState: ReturnType<typeof createConversationMutationState>;
  readonly llmCalls: SessionLlmCallReportStore;
  readonly nowMs: () => number;
}) {
  const conversationActions = new ConversationActionProjectionService({
    sessions: input.sessions,
    messages: input.messages,
    operations: input.operations,
    availability: input.conversationMutationState,
  });
  const streamProjection = createSessionStreamProjection(input.stream);
  const agentProjection = createSessionSystemAgentProjection({
    subagentExecutions: createSubagentExecutionEvents({
      sessions: input.sessions,
      messages: input.messages,
      stream: input.stream,
      onCommitted: input.options.onSubagentExecutionCommitted,
    }),
    state: createSessionStateWriter(input.sessions),
    sessions: input.sessions,
    messages: input.messages,
    stream: input.stream,
    projectionStream: streamProjection.writer,
    conversationActions,
    conversationFacts: input.options.conversationFacts,
    ...createQueryCollapseAgentProjectionOptions(
      input.queryCollapseState,
      input.messages,
      input.stream,
    ),
    ...(input.options.steeringProjection
      ? { steeringProjection: input.options.steeringProjection }
      : {}),
    ...(input.options.originProjection ? { originProjection: input.options.originProjection } : {}),
    compactionFacts: composeCompactionFactSink(input.llmCalls, input.options.compactionFacts),
    ...(input.options.toolCallMode
      ? { toolCallMode: { policy: input.options.toolCallMode, sessions: input.sessions } }
      : {}),
    ...(input.options.publishGlobalEvent
      ? { publishGlobalEvent: input.options.publishGlobalEvent }
      : {}),
    nowMs: input.nowMs,
  });
  return { agentProjection, conversationActions, streamProjection };
}

function composeCompactionFactSink(
  reports: SessionLlmCallReportStore,
  downstream: SessionCompactionFactSink | undefined,
): SessionCompactionFactSink {
  return {
    handle: async (fact) => {
      if (fact.kind === 'completed') {
        try {
          await reports.freezeCompletedCompaction({
            sessionId: fact.sessionId,
            compactionId: fact.snapshotId,
          });
        } catch {
          // Report projection must never replace a committed compaction.
        }
      }
      await downstream?.handle(fact);
    },
  };
}

function createUsageProjector(input: {
  readonly sessions: ReturnType<typeof createSessionRepository>;
  readonly usage: ReturnType<typeof createSessionUsageRepository>;
  readonly usageCommits: ReturnType<typeof createSessionUsageCommitSignal>;
  readonly nowMs: () => number;
}) {
  return {
    record: async (record: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly model?: unknown;
      readonly messages: readonly unknown[];
    }) => {
      const session = await input.sessions.get(record.sessionId);
      if (!session) throw new Error(`Session not found: ${record.sessionId}`);
      const recorded = await recordCommittedPiUsage({
        store: input.usage,
        session,
        turnId: record.turnId,
        model: formatRuntimeModelIdentity(record.model) ?? null,
        nowMs: input.nowMs,
        messages: record.messages,
      });
      if (recorded > 0) input.usageCommits.publish(record.sessionId);
    },
  };
}

function createSessionFilesService(
  db: InitializeSessionSystemOptions['db'],
  ports: Omit<SessionFilesServiceOptions, 'fileSyncs'>,
): SessionFilesService {
  return new SessionFilesService({ ...ports, fileSyncs: createSessionFileSyncRepository({ db }) });
}

function createInputSummaries(
  options: Pick<InitializeSessionSystemOptions, 'db' | 'inputNavigationDiffs'>,
  sessions: ReturnType<typeof createSessionRepository>,
  legacy: Pick<LegacyOpencodeImporter, 'ensureDisplayReady'>,
  files: Pick<SessionFilesService, 'ensureSessionFilesReady'>,
): SessionInputSummaryService {
  return new SessionInputSummaryService({
    db: options.db,
    sessions,
    readiness: {
      ensureDisplayReady: (sessionId) => legacy.ensureDisplayReady(sessionId),
      ensureAssetsReady: (sessionId) => files.ensureSessionFilesReady(sessionId),
    },
    diffs: options.inputNavigationDiffs,
  });
}

function createLegacyMigrationHistory(
  history: SessionSystemCanonicalHistoryProvider,
): Pick<CanonicalHistoryPort, 'getPiHistory' | 'replacePiHistory'> {
  return {
    getPiHistory: async (sessionId) =>
      (await history.read(sessionId)).messages.map(assertCanonicalHistoryMessage),
    replacePiHistory: async (sessionId, messages, options) => {
      const replacementEntries = messages.map((message, index) => ({
        message,
        identity: { kind: 'new' as const, seed: `legacy-migration:${String(index)}` },
      }));
      const baseChange = {
        sessionId,
        turnId: `legacy-migration:${sessionId}`,
        reason: 'replaceMessages',
        messages,
        replacementEntries,
      } as const;
      await history.replace({
        ...baseChange,
        operation: {
          id: `legacy-migration:${sessionId}${options?.snapshotId ? `:${options.snapshotId}` : ''}`,
          kind: 'legacy-migration',
        },
        ...(options?.snapshotId ? { metadata: { replacementId: options.snapshotId } } : {}),
      });
    },
  };
}

function assertCanonicalHistoryMessage(value: unknown): CanonicalHistoryMessage {
  if (!isCanonicalHistoryMessage(value)) {
    throw new TypeError('Canonical history contains an invalid message');
  }
  return value;
}

function isCanonicalHistoryMessage(value: unknown): value is CanonicalHistoryMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (
    Reflect.get(value, 'role') === 'compactionSummary' &&
    typeof Reflect.get(value, 'summary') === 'string' &&
    !Object.hasOwn(value, 'timestamp') &&
    !Object.hasOwn(value, 'tokensBefore') &&
    Object.keys(value).every((key) => key === 'role' || key === 'summary')
  ) {
    return true;
  }
  return (
    typeof Reflect.get(value, 'role') === 'string' &&
    typeof Reflect.get(value, 'timestamp') === 'number'
  );
}

export type SessionSystemOwner = ReturnType<typeof initializeSessionSystem>;

function createOwnership(
  options: Pick<InitializeSessionSystemOptions, 'assignmentTasks' | 'coordinatorRoster' | 'db'>,
  sessions: Parameters<typeof createCoordinatorOwnership>[0]['sessions'],
) {
  return createCoordinatorOwnership({
    roster: options.coordinatorRoster ?? EMPTY_COORDINATOR_ROSTER,
    tasks: options.assignmentTasks,
    sessions,
    agentOf: (sessionId) => readSessionAgentName(options.db, sessionId),
  });
}

function createSessionSystemCloser(deps: {
  readonly titles: readonly Pick<SessionTitleService, 'close'>[];
  readonly stream: Pick<SessionStreamService, 'dispose'>;
  readonly artifactCatalog: Pick<SessionArtifactsService, 'close'>;
  readonly roster: Pick<CoordinatorRoster, 'close'>;
  readonly sessions: { close?(): Promise<void> };
  readonly closeMaintenance: () => Promise<void>;
}): () => Promise<void> {
  let closePromise: Promise<void> | undefined;
  const { titles, stream, artifactCatalog, roster, sessions, closeMaintenance } = deps;
  async function close(): Promise<void> {
    roster.close?.();
    const results = await Promise.allSettled([
      ...titles.map((service) => service.close()),
      artifactCatalog.close(),
      sessions.close?.() ?? Promise.resolve(),
      closeMaintenance(),
    ]);
    stream.dispose();
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  }
  return () => {
    closePromise ??= close();
    return closePromise;
  };
}

function createTitleCommitter(
  records: Pick<ReturnType<typeof createNativeSessionRecordService>, 'mutateSession'>,
  facts: SessionFactSink,
): SessionTitleServiceOptions['commitTitle'] {
  return async (sessionId, title, expectedTitle, outcome) => {
    // A fallback title is truncated user input, not a model summary. Keeping the Session on
    // `default` hands naming to the reply review, which reads the user inputs and the final reply
    // together; claiming `auto` would strand it on a title no model ever wrote. `titleSource` must
    // stay explicit because a title mutation without one is normalized to `manual`.
    const updated = await records.mutateSession(
      sessionId,
      outcome === 'success'
        ? { title, titleSource: 'auto', titleReviewState: 'pending' }
        : { title, titleSource: 'default', titleReviewState: 'pending' },
      undefined,
      { title: expectedTitle, source: 'default' },
    );
    facts.handle({ kind: 'title-updated', session: updated, title });
  };
}

function createSessionTitles(
  sessions: SessionTitleReviewOptions['sessions'],
  records: Parameters<typeof createTitleCommitter>[0],
  options: Pick<InitializeSessionSystemOptions, 'title' | 'facts'>,
) {
  const titles = new SessionTitleService({
    sessions,
    commitTitle: createTitleCommitter(records, options.facts),
    ...options.title,
  });
  const titleReviews = new SessionTitleReviewService({
    sessions,
    model: options.title.model,
    ...(options.title.locale ? { locale: options.title.locale } : {}),
    waitForGeneration: (sessionId) => titles.waitForGeneration(sessionId),
    commitTitle: async (sessionId, title, expected) => {
      // A reviewed title closes the pass: a Session that was still on a fallback must not be
      // reviewed again as an automatic title on the next reply.
      const updated = await records.mutateSession(
        sessionId,
        { title, titleSource: 'auto', titleReviewState: 'completed' },
        undefined,
        expected,
      );
      options.facts.handle({ kind: 'title-updated', session: updated, title });
    },
    onOutcome: options.title.onReviewOutcome,
    onFailure: options.title.onFailure,
  });
  return { titles, titleReviews };
}
