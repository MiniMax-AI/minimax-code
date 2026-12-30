import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';
import type { AssignmentStatus } from '../../service/assignment/index.js';
import type { CronDefinitionView } from '../../service/cron/index.js';
import type {
  BunnyObserveEventName,
  BunnyObserveEvents,
  PluginExtensionService,
} from '../../service/plugin-extension/index.js';
import { settleInBackground } from '../../service/plugin-system/index.js';
import {
  ArtifactCatalogError,
  isSpaceContextFileReadError,
  type AssignmentVerdict,
  type SessionAssignment,
  type SessionSystemOwner,
} from '../../service/session-system/index.js';
import type { TurnWakeReason } from '../../service/turn-system/index.js';
import type { WorkingStateService } from '../../service/working-state/index.js';
import {
  assignmentSummary,
  ledgerSummary,
  matterSummary,
  projectArtifactRow,
  scheduleSummary,
} from './plugin-extension-bunny-queries.js';
import { isRootTask, readExistingCoordinatorRootId } from './plugin-extension-bunny-scope.js';
import type { BunnyTurnEndFacts } from './bunny-turn-silence.js';
import type { toAssignmentStateView } from './wire.js';

export interface BunnyPluginExtensionSink {
  readonly anyEventObserver?: PluginExtensionService['anyEventObserver'];
  readonly eventObserverSessions?: PluginExtensionService['eventObserverSessions'];
  readonly observeEvent: PluginExtensionService['observeEvent'];
  readonly observesEvent: PluginExtensionService['observesEvent'];
  readonly bindBunnyPort: PluginExtensionService['bindBunnyPort'];
}

type Sink = BunnyPluginExtensionSink;
type Artifact = Parameters<typeof projectArtifactRow>[0];
type ProjectedArtifact = NonNullable<ReturnType<typeof projectArtifactRow>>;
type ChangedSpaceSnapshot = Parameters<
  NonNullable<
    Parameters<
      SessionSystemOwner['artifactCatalog']['library']['bindRuntimeHooks']
    >[0]['onSpaceSnapshotChanged']
  >
>[0];

function verdictReportKey(task: SessionAssignment, reviewTaskId: string) {
  if (!task.reviewTask) return task.review?.reportKey;
  if (task.reviewTask.sessionId === reviewTaskId) return task.reviewTask.reportKey;
  return undefined;
}

type SessionRepository = Pick<SessionSystemOwner['sessions']['repository'], 'list'> & {
  get?(sessionId: string): Promise<{ readonly archived?: boolean } | null | undefined>;
  getMany?(
    sessionIds: readonly string[],
  ): Promise<readonly ({ readonly archived?: boolean } | null | undefined)[]>;
};

function publishArtifact(input: {
  readonly target: Sink;
  readonly sessionId: string;
  readonly artifact: ProjectedArtifact;
  readonly isRecipientLive: (sessionId: string, expectedRootId?: string) => Promise<boolean>;
  readonly expectedRootId?: string;
}) {
  const { target, sessionId, artifact, isRecipientLive, expectedRootId } = input;
  target.observeEvent({
    sessionId,
    event: 'bunny.artifact.updated',
    match: { ...(artifact.spaceId ? { spaceId: artifact.spaceId } : {}), role: artifact.role },
    payload: async () =>
      (await isRecipientLive(sessionId, expectedRootId)) ? { sessionId, ...artifact } : undefined,
  });
}

async function listTurnArtifactRows(
  system: SessionSystemOwner,
  source: string,
  turnId: string,
  isClosed: () => boolean,
) {
  const messages = await system.repositories.messages.listTurn(source, turnId);
  const ids = messages.flatMap(({ role, msg_id }) =>
    (role === 'assistant' || role === 'tool') && msg_id ? [msg_id] : [],
  );
  if (!ids.length || isClosed()) return [];
  const rows = await system.artifactCatalog.listForMessages(source, ids);
  return isClosed() ? [] : rows;
}

interface PreparedArtifactRow {
  readonly ownerSessionId: string | null | undefined;
  readonly ownerIsRootTask: boolean;
  readonly summary: ProjectedArtifact;
}

async function prepareArtifactRows(
  system: SessionSystemOwner,
  rows: readonly Artifact[],
  knownRootTasks: Map<string, boolean>,
): Promise<PreparedArtifactRow[]> {
  const prepared: PreparedArtifactRow[] = [];
  for (const row of rows) {
    const summary = projectArtifactRow(row);
    if (!summary) continue;
    let ownerIsRootTask = false;
    if (row.sessionId) {
      const cached = knownRootTasks.get(row.sessionId);
      ownerIsRootTask =
        cached ?? isRootTask(await system.repositories.assignmentTasks.get(row.sessionId));
      knownRootTasks.set(row.sessionId, ownerIsRootTask);
    }
    prepared.push({ ownerSessionId: row.sessionId, ownerIsRootTask, summary });
  }
  return prepared;
}

function publishPreparedArtifacts(input: {
  readonly target: Sink;
  readonly rootSessionId: string;
  readonly sessionIds: readonly string[];
  readonly prepared: readonly PreparedArtifactRow[];
  readonly isRecipientLive: (sessionId: string, expectedRootId?: string) => Promise<boolean>;
}) {
  const { target, rootSessionId, sessionIds, prepared, isRecipientLive } = input;
  for (const item of prepared) {
    if (!item.ownerSessionId || item.ownerSessionId === rootSessionId || item.ownerIsRootTask) {
      const expectedRootId =
        item.ownerSessionId && !item.ownerIsRootTask ? rootSessionId : undefined;
      for (const sessionId of sessionIds) {
        publishArtifact({
          target,
          sessionId,
          artifact: item.summary,
          isRecipientLive,
          expectedRootId,
        });
      }
    }
  }
}

async function prepareTurnArtifacts(input: {
  system: SessionSystemOwner;
  source: string;
  turnId: string;
  initialRoot: string;
  isClosed: () => boolean;
}) {
  const { system, source, turnId, initialRoot, isClosed } = input;
  const rootTask =
    source !== initialRoot && isRootTask(await system.repositories.assignmentTasks.get(source));
  if (source !== initialRoot && !rootTask) return undefined;
  const rows = await listTurnArtifactRows(system, source, turnId, isClosed);
  if (!rows.length) return undefined;
  const known = new Map<string, boolean>([[initialRoot, false]]);
  if (source !== initialRoot) known.set(source, rootTask);
  const prepared = await prepareArtifactRows(system, rows, known);
  return prepared.length && !isClosed() ? { rootTask, prepared } : undefined;
}

function candidateObserverSessions(
  target: Pick<Sink, 'eventObserverSessions' | 'observesEvent'>,
  event: BunnyObserveEventName,
  rootId: string,
): readonly string[] {
  if (target.eventObserverSessions) return target.eventObserverSessions(event, [rootId]);
  return target.observesEvent(rootId, event) ? [rootId] : [];
}

async function filterNonRootSessionsByGetMany(
  getMany: NonNullable<SessionRepository['getMany']>,
  rootId: string,
  nonRootIds: readonly string[],
  candidates: readonly string[],
): Promise<string[]> {
  const rows = await getMany(nonRootIds);
  const live = new Set<string>([rootId]);
  for (let index = 0; index < nonRootIds.length; index += 1) {
    const id = nonRootIds[index];
    if (id && rows[index] && !rows[index]?.archived) live.add(id);
  }
  return candidates.filter((sessionId) => live.has(sessionId));
}

async function filterLiveObserverSessions(
  repository: SessionRepository,
  rootId: string,
  candidates: readonly string[],
): Promise<string[]> {
  const nonRootIds = candidates.filter((sessionId) => sessionId !== rootId);
  if (!nonRootIds.length) return [...candidates];
  if (repository.getMany) {
    return filterNonRootSessionsByGetMany(
      repository.getMany.bind(repository),
      rootId,
      nonRootIds,
      candidates,
    );
  }
  const getSession = repository.get?.bind(repository);
  if (!getSession) return [...candidates];
  const sessionIds: string[] = [];
  for (const sessionId of candidates) {
    const isLive =
      sessionId === rootId || Boolean((await getSession(sessionId))?.archived === false);
    if (isLive) sessionIds.push(sessionId);
  }
  return sessionIds;
}

async function isNonRootSessionLive(
  repository: SessionRepository,
  sessionId: string,
): Promise<boolean> {
  if (!repository.get) return false;
  const row = await repository.get(sessionId);
  return Boolean(row && !row.archived);
}

async function isBunnyObserverRecipientLive(input: {
  repository: SessionRepository;
  target: Pick<Sink, 'observesEvent'>;
  sessionId: string;
  event: BunnyObserveEventName;
  expectedRootId?: string;
  isClosed?: () => boolean;
}): Promise<boolean> {
  const { repository, target, sessionId, event, expectedRootId, isClosed } = input;
  const stopped = () => Boolean(isClosed?.());
  if (stopped() || !target.observesEvent(sessionId, event)) return false;
  const rootId = await readExistingCoordinatorRootId(repository, BUNNY_AGENT_NAME);
  if (!rootId || stopped()) return false;
  if (expectedRootId !== undefined && rootId !== expectedRootId) return false;
  if (sessionId === rootId) return true;
  return (await isNonRootSessionLive(repository, sessionId)) && !stopped();
}

function hasPotentialRootObserver(
  target: Sink,
  event: BunnyObserveEventName,
  sessionId: string,
): boolean {
  if (target.anyEventObserver) return target.anyEventObserver(event);
  return Boolean(target.eventObserverSessions) || target.observesEvent(sessionId, event);
}

function turnTriggers(reasons: readonly string[]) {
  const kinds: Record<string, string> = {
    user: 'user',
    user_answer: 'user',
    cron: 'schedule',
    self_reminder: 'reminder',
    task_report: 'task_report',
    decision: 'decision',
    verdict: 'verdict',
  };
  return [...new Set(reasons.map((reason) => kinds[reason] ?? 'other'))];
}

async function resolveBunnyObserverTargets(input: {
  system: Pick<SessionSystemOwner, 'sessions'>;
  target: Sink;
  event: BunnyObserveEventName;
  isClosed?: () => boolean;
}): Promise<{ readonly rootId: string; readonly sessionIds: readonly string[] } | undefined> {
  const { system, target, event, isClosed } = input;
  if (isClosed?.()) return undefined;
  if (target.anyEventObserver && !target.anyEventObserver(event)) return undefined;
  const rootId = await readExistingCoordinatorRootId(system.sessions.repository, BUNNY_AGENT_NAME);
  if (!rootId || isClosed?.()) return undefined;
  const candidates = candidateObserverSessions(target, event, rootId);
  if (!candidates.length) return undefined;
  const sessionIds = await filterLiveObserverSessions(
    system.sessions.repository,
    rootId,
    candidates,
  );
  return sessionIds.length && !isClosed?.() ? { rootId, sessionIds } : undefined;
}

type BunnyObservePayload<E extends BunnyObserveEventName> = Readonly<
  BunnyObserveEvents[E]['event']
>;

function emitValidatedBunnyEvents<E extends BunnyObserveEventName>(input: {
  readonly target: Pick<Sink, 'observeEvent'>;
  readonly sessionIds: readonly string[];
  readonly event: E;
  readonly isRecipientLive: (sessionId: string, event: BunnyObserveEventName) => Promise<boolean>;
  readonly build: (sessionId: string) => {
    readonly match?: Readonly<Record<string, string>>;
    readonly payload: () =>
      | BunnyObservePayload<E>
      | undefined
      | Promise<BunnyObservePayload<E> | undefined>;
  };
}) {
  const { target, sessionIds, event, isRecipientLive, build } = input;
  for (const sessionId of sessionIds) {
    const { match, payload } = build(sessionId);
    target.observeEvent({
      sessionId,
      event,
      ...(match ? { match } : {}),
      payload: async () => ((await isRecipientLive(sessionId, event)) ? payload() : undefined),
    });
  }
}

async function forwardSingleArtifact(input: {
  readonly system: SessionSystemOwner;
  readonly target: Sink;
  readonly row: Artifact;
  readonly initialRoot: string;
  readonly isClosed: () => boolean;
  readonly activeTargets: (
    target: Sink,
    event: BunnyObserveEventName,
  ) => ReturnType<typeof resolveBunnyObserverTargets>;
  readonly isRecipientLive: (
    target: Sink,
    sessionId: string,
    event: BunnyObserveEventName,
    expectedRootId?: string,
  ) => Promise<boolean>;
}) {
  const { system, target, row, initialRoot, isClosed, activeTargets, isRecipientLive } = input;
  const prepared = await prepareArtifactRows(system, [row], new Map([[initialRoot, false]]));
  if (!prepared.length || isClosed()) return;
  const current = await activeTargets(target, 'bunny.artifact.updated');
  if (!current || isClosed()) return;
  publishPreparedArtifacts({
    target,
    rootSessionId: current.rootId,
    sessionIds: current.sessionIds,
    prepared,
    isRecipientLive: (id, expectedRootId) =>
      isRecipientLive(target, id, 'bunny.artifact.updated', expectedRootId),
  });
}

async function forwardTurnArtifacts(input: {
  readonly system: SessionSystemOwner;
  readonly target: Sink;
  readonly source: string;
  readonly turnId: string;
  readonly initialRoot: string;
  readonly isClosed: () => boolean;
  readonly activeTargets: (
    target: Sink,
    event: BunnyObserveEventName,
  ) => ReturnType<typeof resolveBunnyObserverTargets>;
  readonly isRecipientLive: (
    target: Sink,
    sessionId: string,
    event: BunnyObserveEventName,
    expectedRootId?: string,
  ) => Promise<boolean>;
}) {
  const { system, target, source, turnId, initialRoot, isClosed, activeTargets, isRecipientLive } =
    input;
  const result = await prepareTurnArtifacts({
    system,
    source,
    turnId,
    initialRoot,
    isClosed,
  });
  if (!result) return;
  const current = await activeTargets(target, 'bunny.artifact.updated');
  if (!current || isClosed() || (source !== current.rootId && !result.rootTask)) return;
  publishPreparedArtifacts({
    target,
    rootSessionId: current.rootId,
    sessionIds: current.sessionIds,
    prepared: result.prepared,
    isRecipientLive: (id, expectedRootId) =>
      isRecipientLive(target, id, 'bunny.artifact.updated', expectedRootId),
  });
}

async function resolveVerdictBasePayload(
  system: SessionSystemOwner,
  taskSessionId: string,
  verdict: AssignmentVerdict,
  isClosed: () => boolean,
) {
  const task = await system.repositories.assignmentTasks.get(taskSessionId);
  if (!task || !isRootTask(task) || isClosed()) return undefined;
  const reportKey = verdictReportKey(task, verdict.reviewTaskId);
  if (!reportKey) return undefined;
  const spaceId = system.artifactCatalog.library.sessionSpace(taskSessionId);
  return {
    taskSessionId,
    ...(spaceId ? { spaceId } : {}),
    outcome: verdict.outcome === 'pass' ? ('approved' as const) : ('rework' as const),
    reviewSummary: verdict.summary ?? '',
    reportKey,
    recordedAt: verdict.at,
  };
}

function safeReadSpaceProgress(system: SessionSystemOwner, spaceId: string): string {
  try {
    return system.artifactCatalog.library.readContext(spaceId).summary;
  } catch (error) {
    if (
      (error instanceof ArtifactCatalogError && error.code === 'SPACE_NOT_FOUND') ||
      isSpaceContextFileReadError(error)
    ) {
      return '';
    }
    throw error;
  }
}

function projectChangedSpaceMatter({
  space,
  directory,
  summary,
  deleted,
  system,
}: ChangedSpaceSnapshot & {
  readonly system: SessionSystemOwner;
}) {
  const progress = summary ?? (deleted ? '' : safeReadSpaceProgress(system, space.id));
  return {
    ...matterSummary(
      {
        id: space.id,
        name: space.name,
        goal: space.objective,
        projects: space.projects,
        updatedAt: space.updatedAtMs,
      },
      directory,
      progress,
    ),
    ...(deleted ? { deleted: true } : {}),
  };
}

function createNotifierRuntime(input: {
  readonly sessionSystem: SessionSystemOwner;
  readonly sink: Sink | undefined;
  readonly isClosed: () => boolean;
}) {
  const { sessionSystem: system, sink, isClosed } = input;
  const activeTargets = (target: Sink, event: BunnyObserveEventName) =>
    resolveBunnyObserverTargets({ system, target, event, isClosed });
  const isRecipientLive = (
    target: Sink,
    sessionId: string,
    event: BunnyObserveEventName,
    expectedRootId?: string,
  ) =>
    isBunnyObserverRecipientLive({
      repository: system.sessions.repository,
      target,
      sessionId,
      event,
      expectedRootId,
      isClosed,
    });
  const lanes = new KeyedOperationLane<string>();
  const runForward = async (
    target: Sink,
    event: BunnyObserveEventName,
    run: (
      target: Sink,
      resolved: { readonly rootId: string; readonly sessionIds: readonly string[] },
    ) => void | Promise<void>,
  ) => {
    const resolved = await activeTargets(target, event);
    if (resolved) await run(target, resolved);
  };
  const forward = (
    event: BunnyObserveEventName,
    laneKey: string,
    run: (
      target: Sink,
      resolved: { readonly rootId: string; readonly sessionIds: readonly string[] },
    ) => void | Promise<void>,
  ) => {
    if (!sink || isClosed()) return;
    settleInBackground(lanes.run(laneKey, () => runForward(sink, event, run)));
  };
  const emit = <E extends BunnyObserveEventName>(
    target: Sink,
    sessionIds: readonly string[],
    event: E,
    build: Parameters<typeof emitValidatedBunnyEvents<E>>[0]['build'],
  ) =>
    emitValidatedBunnyEvents({
      target,
      sessionIds,
      event,
      isRecipientLive: (id, ev) => isRecipientLive(target, id, ev),
      build,
    });
  const emitForRoot = <E extends BunnyObserveEventName>(options: {
    readonly target: Sink;
    readonly sessionIds: readonly string[];
    readonly rootId: string;
    readonly event: E;
    readonly build: Parameters<typeof emitValidatedBunnyEvents<E>>[0]['build'];
  }) =>
    emitValidatedBunnyEvents({
      target: options.target,
      sessionIds: options.sessionIds,
      event: options.event,
      isRecipientLive: (id, ev) => isRecipientLive(options.target, id, ev, options.rootId),
      build: options.build,
    });
  const forwardRoot = <E extends BunnyObserveEventName>(
    event: E,
    laneKey: string,
    sourceSessionId: string,
    run: (
      emitBound: (build: Parameters<typeof emitValidatedBunnyEvents<E>>[0]['build']) => void,
    ) => void | Promise<void>,
  ) => {
    if (!sink || !hasPotentialRootObserver(sink, event, sourceSessionId)) return;
    forward(event, laneKey, (target, { rootId, sessionIds }) => {
      if (sourceSessionId === rootId) {
        return run((build) =>
          emitForRoot({ target, sessionIds, rootId: sourceSessionId, event, build }),
        );
      }
    });
  };
  return {
    activeTargets,
    isRecipientLive,
    lanes,
    runForward,
    forward,
    forwardRoot,
    emit,
    emitForRoot,
  };
}

export function createBunnyPluginExtensionNotifier(input: {
  sessionSystem: SessionSystemOwner;
  sink: Sink | undefined;
  isClosed: () => boolean;
}) {
  const { sessionSystem: system, sink, isClosed } = input;
  const {
    activeTargets,
    isRecipientLive,
    lanes,
    runForward,
    forward,
    forwardRoot,
    emit,
    emitForRoot,
  } = createNotifierRuntime(input);
  return {
    async turnPrepared(
      prepared: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly agentName: string;
        readonly wakeReasons: readonly TurnWakeReason[];
      },
      nowMs: () => number,
    ) {
      if (
        !sink ||
        isClosed() ||
        prepared.agentName !== BUNNY_AGENT_NAME ||
        !hasPotentialRootObserver(sink, 'bunny.turn.start', prepared.sessionId)
      ) {
        return;
      }
      const startedAt = nowMs();
      const triggers = turnTriggers(prepared.wakeReasons);
      const wakeReasons = [...prepared.wakeReasons];
      await lanes.run(`turn:${prepared.sessionId}`, () =>
        runForward(sink, 'bunny.turn.start', (target, { rootId, sessionIds }) => {
          if (prepared.sessionId !== rootId) return;
          emitForRoot({
            target,
            sessionIds,
            rootId: prepared.sessionId,
            event: 'bunny.turn.start',
            build: (sessionId) => ({
              payload: () => ({
                sessionId,
                turnId: prepared.turnId,
                wakeReasons,
                triggers,
                startedAt,
              }),
            }),
          });
        }),
      );
    },
    turnEnded(facts: BunnyTurnEndFacts) {
      forwardRoot('bunny.turn.complete', `turn:${facts.sessionId}`, facts.sessionId, (emitRoot) => {
        const triggers = turnTriggers(facts.wakeReasons);
        emitRoot((sessionId) => ({
          payload: () => ({ ...facts, sessionId, triggers }),
        }));
      });
    },
    artifactUpdated(row: Artifact) {
      forward('bunny.artifact.updated', 'artifact', (target, initial) =>
        forwardSingleArtifact({
          system,
          target,
          row,
          initialRoot: initial.rootId,
          isClosed,
          activeTargets,
          isRecipientLive,
        }),
      );
    },
    turnArtifacts(source: string, turnId: string) {
      forward('bunny.artifact.updated', 'artifact', (target, initial) =>
        forwardTurnArtifacts({
          system,
          target,
          source,
          turnId,
          initialRoot: initial.rootId,
          isClosed,
          activeTargets,
          isRecipientLive,
        }),
      );
    },
    matterUpdated(changed: ChangedSpaceSnapshot) {
      forward('bunny.matter.updated', `matter:${changed.space.id}`, (target, { sessionIds }) => {
        const matter = projectChangedSpaceMatter({ ...changed, system });
        emit(target, sessionIds, 'bunny.matter.updated', (sessionId) => ({
          match: { spaceId: changed.space.id },
          payload: () => ({ sessionId, ...matter }),
        }));
      });
    },
    assignmentUpdated(status: AssignmentStatus, view: ReturnType<typeof toAssignmentStateView>) {
      if (!isRootTask(status.assignment)) return;
      forward(
        'bunny.assignment.updated',
        `assignment:${status.session.sessionId}`,
        async (target) => {
          const summary = await assignmentSummary(system, status, view);
          const current = await activeTargets(target, 'bunny.assignment.updated');
          if (current) {
            emit(target, current.sessionIds, 'bunny.assignment.updated', (sessionId) => ({
              match: { state: summary.state },
              payload: () => ({ sessionId, ...summary }),
            }));
          }
        },
      );
    },
    verdictRecorded(taskSessionId: string, verdict: AssignmentVerdict) {
      forward('bunny.assignment.verdict', `verdict:${taskSessionId}`, async (target) => {
        const base = await resolveVerdictBasePayload(system, taskSessionId, verdict, isClosed);
        const current = base && (await activeTargets(target, 'bunny.assignment.verdict'));
        if (base && current) {
          emit(target, current.sessionIds, 'bunny.assignment.verdict', (sessionId) => ({
            payload: () => ({ sessionId, ...base }),
          }));
        }
      });
    },
    ledgerUpdated(ledger: WorkingStateService, id: string, action: string) {
      forward('bunny.ledger.updated', `ledger:${id}`, (target, { sessionIds }) => {
        const initial = ledger.getVisible(id);
        if (!initial) return;
        emit(target, sessionIds, 'bunny.ledger.updated', (sessionId) => ({
          match: { kind: initial.kind },
          payload: () => {
            const current = ledger.getVisible(id);
            const entry = current && ledgerSummary(current);
            return entry ? { sessionId, action, ...entry } : undefined;
          },
        }));
      });
    },
    reactionUpdated(change: {
      sessionId: string;
      messageId: string;
      partId: string;
      emoji: string | null;
      updatedAt: number;
    }) {
      const laneKey = `reaction:${change.sessionId}:${change.messageId}:${change.partId}`;
      forwardRoot('bunny.reaction.updated', laneKey, change.sessionId, (emitRoot) => {
        emitRoot((sessionId) => ({
          payload: () => ({ ...change, sessionId }),
        }));
      });
    },
    scheduleFired(
      source: string,
      getDefinition: () => Pick<CronDefinitionView, 'cronId' | 'name' | 'prompt'> | undefined,
      reminder: boolean,
      firedAt: number,
    ) {
      forwardRoot('bunny.schedule.fired', `schedule:${source}`, source, (emitRoot) => {
        const definition = getDefinition();
        if (!definition) return;
        const summary = scheduleSummary(definition, reminder);
        emitRoot((sessionId) => ({
          match: { kind: summary.kind },
          payload: () => ({ sessionId, ...summary, firedAt }),
        }));
      });
    },
    reply(payload: {
      sessionId: string;
      turnId: string;
      messageId: string;
      toolCallId: string;
      messages: readonly string[];
      origin: 'im' | 'desktop';
    }) {
      forwardRoot('bunny.reply', `reply:${payload.sessionId}`, payload.sessionId, (emitRoot) => {
        emitRoot((sessionId) => ({
          payload: () => ({ ...payload, sessionId }),
        }));
      });
    },
  };
}
