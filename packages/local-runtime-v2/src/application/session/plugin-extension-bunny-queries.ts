import { MsgType } from '@mavis/agent-core/protocol/agent-message';
import { isBunnyAssignmentInterrupted } from '@mavis/shared/plugin-extension';
import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { isSelfReminderId } from '@mavis/shared/cron-purpose';
import {
  resolveAssignmentTaskSession,
  type AssignmentService,
  type AssignmentStatus,
} from '../../service/assignment/index.js';
import type {
  BunnyConversationSearch,
  BunnyWorklineService,
  BunnyWorkline,
} from '../../service/bunny/index.js';
import { scheduleSpaceId } from '../../service/bunny/index.js';
import type { CronDefinitionView, CronService } from '../../service/cron/index.js';
import type { ExtensionBunnyPort } from '../../service/plugin-extension/index.js';
import {
  ArtifactCatalogError,
  isRemoteAssignment,
  isSpaceContextFileReadError,
  type SessionAssignment,
  type SessionRecord,
  type SessionSystemOwner,
} from '../../service/session-system/index.js';
import type { WorkingStateService, WorkingStateEntry } from '../../service/working-state/index.js';
import type { GlobalEventPublisher } from '../events.js';
import { isRootTask, readExistingCoordinatorRootId } from './plugin-extension-bunny-scope.js';
import { toAssignmentStateView } from './wire.js';

type Artifact = Awaited<
  ReturnType<SessionSystemOwner['artifactCatalog']['list']>
>['artifacts'][number];
export function matterSummary(
  space: Pick<BunnyWorkline, 'id' | 'name' | 'goal' | 'updatedAt'> & {
    readonly projects?: readonly string[];
  },
  directory: string,
  progress?: string,
) {
  return {
    spaceId: space.id,
    name: space.name,
    directory,
    updatedAt: space.updatedAt,
    ...(space.goal ? { goal: space.goal } : {}),
    ...(progress ? { progress } : {}),
    ...(space.projects ? { projects: [...space.projects] } : {}),
  };
}
export function ledgerSummary(row: WorkingStateEntry) {
  const { kind, scope, status, text, closeReason, closeNote } = row;
  return {
    entryId: row.id,
    kind,
    scope,
    status,
    text,
    updatedAt: row.updatedAtMs,
    ...(closeReason ? { closeReason } : {}),
    ...(closeNote ? { closeNote } : {}),
  };
}
export function projectArtifactRow(row: Artifact) {
  if (row.artifactRole === 'process' || (row.sessionId && !row.artifactRole)) return undefined;
  const role = row.artifactRole ?? 'context';
  return {
    ...(row.spaceId ? { spaceId: row.spaceId } : {}),
    artifactId: row.id,
    name: row.name,
    path: row.path,
    kind: row.category,
    role,
    updatedAt: row.updatedAtMs,
  } as const;
}
const MAX_ARTIFACT_INDEX_WAITS = 8;

async function isEligibleArtifactSession(
  system: SessionSystemOwner,
  root: string,
  sessionId: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  if (!sessionId || sessionId === root) return true;
  const cached = cache.get(sessionId);
  if (cached !== undefined) return cached;
  const eligible = isRootTask(await system.repositories.assignmentTasks.get(sessionId));
  cache.set(sessionId, eligible);
  return eligible;
}

async function filterEligibleArtifactSessions(input: {
  system: SessionSystemOwner;
  root: string;
  sessionIds: readonly string[];
  cache: Map<string, boolean>;
}): Promise<string[]> {
  const { system, root, sessionIds, cache } = input;
  const eligible: string[] = [];
  for (const id of sessionIds) {
    if (await isEligibleArtifactSession(system, root, id, cache)) eligible.push(id);
  }
  return eligible;
}

type SpaceIndexReadiness =
  | { readonly status: 'ready' }
  | { readonly status: 'wait'; readonly sessionIds: readonly string[] }
  | { readonly status: 'incomplete' };

async function checkSpaceIndexReadiness(input: {
  system: SessionSystemOwner;
  initialRoot: string;
  role: Parameters<ExtensionBunnyPort['artifacts']>[1]['role'];
  page: {
    readonly indexingSessionIds: readonly string[];
    readonly failedSessionIds: readonly string[];
  };
  cache: Map<string, boolean>;
}): Promise<SpaceIndexReadiness> {
  const { system, initialRoot, role, page, cache } = input;
  if (role === 'context') return { status: 'ready' };
  const indexing = await filterEligibleArtifactSessions({
    system,
    root: initialRoot,
    sessionIds: page.indexingSessionIds,
    cache,
  });
  if (indexing.length > 0) return { status: 'wait', sessionIds: indexing };
  const failed = await filterEligibleArtifactSessions({
    system,
    root: initialRoot,
    sessionIds: page.failedSessionIds,
    cache,
  });
  return failed.length > 0 ? { status: 'incomplete' } : { status: 'ready' };
}

function nextArtifactCursor(
  page: { readonly hasMore?: boolean; readonly nextCursor?: string },
  cursors: Set<string>,
): string | undefined {
  if (!(page.hasMore ?? Boolean(page.nextCursor))) return undefined;
  if (!page.nextCursor || cursors.has(page.nextCursor)) {
    throw new ArtifactCatalogError('Invalid artifact cursor');
  }
  cursors.add(page.nextCursor);
  return page.nextCursor;
}

async function collectSpacePageArtifacts(input: {
  system: SessionSystemOwner;
  initialRoot: string;
  rows: readonly Artifact[];
  role: Parameters<ExtensionBunnyPort['artifacts']>[1]['role'];
  cache: Map<string, boolean>;
  byId: Map<string, Awaited<ReturnType<ExtensionBunnyPort['artifacts']>>[number]>;
}) {
  const { system, initialRoot, rows, role, cache, byId } = input;
  for (const row of rows) {
    const projected = projectArtifactRow(row);
    if (
      projected &&
      (!role || projected.role === role) &&
      (await isEligibleArtifactSession(system, initialRoot, row.sessionId, cache))
    ) {
      byId.set(projected.artifactId, projected);
    }
  }
}

async function listSpaceArtifacts(input: {
  system: SessionSystemOwner;
  initialRoot: string;
  isStillAuthorized: () => Promise<boolean>;
  args: Parameters<ExtensionBunnyPort['artifacts']>[1];
}) {
  const { system, initialRoot, isStillAuthorized, args } = input;
  const byId = new Map<string, Awaited<ReturnType<ExtensionBunnyPort['artifacts']>>[number]>();
  const cursors = new Set<string>();
  const eligibleSessions = new Map<string, boolean>();
  let cursor: string | undefined;
  let indexWaits = 0;
  for (;;) {
    const page = await system.artifactCatalog.listSpace({
      spaceId: args.spaceId,
      limit: 200,
      cursor,
    });
    const readiness = await checkSpaceIndexReadiness({
      system,
      initialRoot,
      role: args.role,
      page,
      cache: eligibleSessions,
    });
    if (readiness.status === 'wait') {
      if (++indexWaits > MAX_ARTIFACT_INDEX_WAITS) {
        throw new ArtifactCatalogError('Artifact indexing is incomplete');
      }
      await system.artifactCatalog.waitForIndexing(readiness.sessionIds);
      if (!(await isStillAuthorized())) return [];
      byId.clear();
      cursors.clear();
      cursor = undefined;
      continue;
    }
    if (readiness.status === 'incomplete') {
      if (!(await isStillAuthorized())) return [];
      throw new ArtifactCatalogError('Artifact indexing is incomplete');
    }
    await collectSpacePageArtifacts({
      system,
      initialRoot,
      rows: page.artifacts,
      role: args.role,
      cache: eligibleSessions,
      byId,
    });
    cursor = nextArtifactCursor(page, cursors);
    if (!cursor) {
      return [...byId.values()];
    }
  }
}
function parseTodoSystemEvent(message: {
  role?: unknown;
  msg_type?: unknown;
  msg_content?: unknown;
}) {
  if (
    message.msg_type !== MsgType.SystemEvent ||
    message.role === 'user' ||
    typeof message.msg_content !== 'string'
  ) {
    return undefined;
  }
  let data: { eventType?: unknown; todos?: unknown };
  try {
    data = JSON.parse(message.msg_content) as { eventType?: unknown; todos?: unknown };
  } catch {
    /* Other system events may contain plain text. */
    return undefined;
  }
  if (data?.eventType !== 'todo_updated' || !Array.isArray(data.todos)) return undefined;
  return data.todos.flatMap((todo: { content?: unknown; status?: unknown } | null) =>
    typeof todo?.content === 'string' && typeof todo.status === 'string'
      ? [{ content: todo.content, status: todo.status }]
      : [],
  );
}
async function taskTodos(system: SessionSystemOwner, id: string) {
  const seen = new Set<string>();
  let before: string | undefined;
  for (;;) {
    const { messages, nextCursor } = await system.repositories.messages.list(id, {
      before,
      systemEventsOnly: true,
      limit: 50,
    });
    for (const message of [...messages].reverse()) {
      const todos = parseTodoSystemEvent(message);
      if (todos) return todos;
    }
    if (!nextCursor || seen.has(nextCursor)) return undefined;
    seen.add(nextCursor);
    before = nextCursor;
  }
}
function completionSummary(completion: SessionAssignment['completion']) {
  return {
    ...(completion
      ? {
          completion: {
            state: completion.state,
            ...(completion.summary ? { summary: completion.summary } : {}),
            ...(completion.successorSessionId
              ? { successorSessionId: completion.successorSessionId }
              : {}),
          },
        }
      : {}),
  };
}
function searchLimit(limit = 20) {
  return Math.min(50, Math.max(1, Math.trunc(limit) || 1));
}
function assignmentReview({ assignment, verdict }: AssignmentStatus) {
  return verdict?.summary ?? assignment?.verdict?.summary ?? assignment?.review?.summary;
}
export function scheduleSummary(
  definition: Pick<CronDefinitionView, 'cronId' | 'name' | 'prompt'>,
  reminder: boolean,
) {
  const spaceId = scheduleSpaceId(definition.prompt);
  return {
    cronId: definition.cronId,
    title: definition.name,
    kind: reminder ? 'reminder' : 'routine',
    ...(spaceId ? { spaceId } : {}),
  } as const;
}
export async function assignmentSummary(
  system: SessionSystemOwner,
  status: AssignmentStatus,
  view = toAssignmentStateView(status),
) {
  const { assignment: task, session } = status;
  const todos = await taskTodos(system, session.sessionId);
  const completion = task?.completion;
  const reviewSummary = assignmentReview(status);
  return {
    taskSessionId: session.sessionId,
    title: session.title ?? '',
    agentName: session.agentName,
    state: status.state,
    pendingPermissionCount: status.pendingPermissionCount,
    pendingQuestionCount: status.pendingQuestionCount,
    interrupted: isBunnyAssignmentInterrupted({
      state: status.state,
      reviewing: view.reviewing,
      completion: view.session.assignment?.completion,
    }),
    ...(status.worklineId ? { spaceId: status.worklineId } : {}),
    ...(view.reviewing !== undefined ? { reviewing: view.reviewing } : {}),
    ...(task?.goal ? { goal: task.goal } : {}),
    ...(task?.doneWhen ? { doneWhen: task.doneWhen.join('\n') } : {}),
    ...(reviewSummary ? { reviewSummary } : {}),
    ...(todos ? { todos } : {}),
    ...completionSummary(completion),
  };
}
interface ResolvedNavigateDestination {
  readonly executorRuntimeId?: string;
  readonly title?: string;
}

async function resolveAssignmentDestination(input: {
  readonly system: SessionSystemOwner;
  readonly taskSessionId: string;
  readonly remoteTaskSession?: (
    sessionId: string,
    task: SessionAssignment,
  ) => Promise<{ readonly archived?: boolean; readonly title?: string | null } | undefined>;
}): Promise<ResolvedNavigateDestination | undefined> {
  const { system, taskSessionId, remoteTaskSession } = input;
  const task = await system.repositories.assignmentTasks.get(taskSessionId);
  if (!task || !isRootTask(task)) return undefined;
  const session = await resolveAssignmentTaskSession(
    {
      sessions: {
        get: async (id) =>
          ((await system.sessions.repository.get(id)) ?? undefined) as SessionRecord | undefined,
      },
      tasks: system.repositories.assignmentTasks,
      ...(remoteTaskSession
        ? {
            remote: {
              facts: {
                getSessionView: async (id, known) =>
                  (await remoteTaskSession(id, known ?? task)) as SessionRecord | undefined,
              },
            },
          }
        : {}),
    },
    taskSessionId,
    task,
  );
  if (!session || session.archived) return undefined;
  return {
    ...(isRemoteAssignment(task) && task.executorRuntimeId
      ? { executorRuntimeId: task.executorRuntimeId }
      : {}),
    ...(session.title ? { title: session.title } : {}),
  };
}

async function resolveNavigateDestination(input: {
  readonly system: SessionSystemOwner;
  readonly worklines: BunnyWorklineService | undefined;
  readonly sessionId: string;
  readonly target: Parameters<ExtensionBunnyPort['navigate']>[2];
  readonly remoteTaskSession?: (
    sessionId: string,
    task: SessionAssignment,
  ) => Promise<{ readonly archived?: boolean; readonly title?: string | null } | undefined>;
}): Promise<ResolvedNavigateDestination | undefined> {
  const { system, worklines, sessionId, target, remoteTaskSession } = input;
  if (target.kind === 'matter') {
    const spaces = worklines
      ? await worklines.list()
      : system.artifactCatalog.library.summary().spaces;
    return spaces.some((space) => space.id === target.spaceId) ? {} : undefined;
  }
  if (target.kind === 'message') {
    return (await system.repositories.messages.get(sessionId, target.messageId)) !== undefined
      ? {}
      : undefined;
  }
  return resolveAssignmentDestination({
    system,
    taskSessionId: target.taskSessionId,
    remoteTaskSession,
  });
}

async function listBunnyAssignments(input: {
  readonly system: SessionSystemOwner;
  readonly assignments: AssignmentService;
  readonly isStillAuthorized: () => Promise<boolean>;
  readonly filter: Parameters<ExtensionBunnyPort['assignments']>[1];
}): Promise<Awaited<ReturnType<ExtensionBunnyPort['assignments']>>> {
  const { system, assignments, isStillAuthorized, filter } = input;
  const rowsById = new Map<string, AssignmentStatus>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await assignments.page(BUNNY_AGENT_NAME, {
      worklineId: filter?.spaceId,
      cursor,
    });
    if (!(await isStillAuthorized())) return [];
    for (const row of page.assignments) {
      if (!isRootTask(row.assignment)) continue;
      const taskId = row.session.sessionId;
      // If an unfinished task completes mid-pagination, it shifts past the cursor into a later
      // closed section; keep the newer snapshot and its updated sort position.
      rowsById.delete(taskId);
      rowsById.set(taskId, row);
    }
    if (!page.nextCursor || seenCursors.has(page.nextCursor)) break;
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  } while (cursor);

  const matches = [...rowsById.values()].filter(
    (row) => !filter?.state || row.state === filter.state,
  );
  if (!matches.length) return [];
  return Promise.all(matches.map((row) => assignmentSummary(system, row)));
}

function appendSearchPageHits(
  hits: ReturnType<BunnyConversationSearch['search']>['hits'],
  spaceId: string | undefined,
  limit: number,
  collected: Awaited<ReturnType<ExtensionBunnyPort['search']>>[number][],
) {
  for (const hit of hits) {
    collected.push({
      messageId: hit.message_id,
      snippet: hit.snippet,
      ...(spaceId ? { spaceId } : {}),
    });
    if (collected.length >= limit) return;
  }
}

function searchBunnyConversations(
  conversationSearch: BunnyConversationSearch,
  rootId: string,
  args: Parameters<ExtensionBunnyPort['search']>[1],
): Awaited<ReturnType<ExtensionBunnyPort['search']>> {
  const limit = searchLimit(args.limit);
  const collected: Awaited<ReturnType<ExtensionBunnyPort['search']>>[number][] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  try {
    do {
      const page = conversationSearch.search(
        rootId,
        {
          query: args.query,
          spaceId: args.spaceId,
          since: args.since,
          until: args.until,
          cursor,
        },
        { inTurn: false },
      );
      appendSearchPageHits(page.hits, args.spaceId, limit, collected);
      if (collected.length >= limit || !page.next_cursor || seenCursors.has(page.next_cursor)) {
        break;
      }
      seenCursors.add(page.next_cursor);
      cursor = page.next_cursor;
    } while (cursor);
  } catch (error) {
    if (error instanceof Error && error.name === 'ConversationSearchScopeError') return [];
    throw error;
  }
  return collected;
}

function resolveWorklineDirectory(
  system: SessionSystemOwner,
  worklines: BunnyWorklineService,
  spaceId: string,
): string {
  return typeof worklines.directory === 'function'
    ? worklines.directory(spaceId)
    : system.artifactCatalog.library.directory(spaceId);
}

function readMatterContextSafe(
  system: SessionSystemOwner,
  worklines: BunnyWorklineService,
  spaceId: string,
): { readonly directory: string; readonly summary?: string } | undefined {
  try {
    return worklines.readContext(spaceId);
  } catch (error) {
    if (error instanceof ArtifactCatalogError && error.code === 'SPACE_NOT_FOUND') {
      return undefined;
    }
    if (!isSpaceContextFileReadError(error)) {
      throw error;
    }
    if (typeof worklines.isActive === 'function' && !worklines.isActive(spaceId)) {
      return undefined;
    }
    return { directory: resolveWorklineDirectory(system, worklines, spaceId) };
  }
}

function buildNavigateEventOrigin(origin: Parameters<ExtensionBunnyPort['navigate']>[3]) {
  return {
    ...(origin?.slot !== undefined ? { originSlot: origin.slot } : {}),
    ...(origin?.key !== undefined ? { originKey: origin.key } : {}),
    ...(origin?.acceptedAtMs !== undefined ? { originAcceptedAtMs: origin.acceptedAtMs } : {}),
    ...(origin?.visibleToken !== undefined ? { originVisibleToken: origin.visibleToken } : {}),
  };
}

function collectBunnyScheduleRow(
  row: CronDefinitionView,
  sessionId: string,
  byId: Map<string, Awaited<ReturnType<ExtensionBunnyPort['schedules']>>[number]>,
) {
  if (row.agentName !== BUNNY_AGENT_NAME) return;
  const reminder = isSelfReminderId(row.cronId);
  const target = row.sessionTarget;
  if (!reminder || (target.mode === 'sessionId' && target.sessionId === sessionId)) {
    byId.set(row.cronId, scheduleSummary(row, reminder));
  }
}

export function createBunnyPort(input: {
  sessionSystem: SessionSystemOwner;
  worklines: BunnyWorklineService;
  assignments: AssignmentService;
  remoteTaskSession?: (
    sessionId: string,
    task: SessionAssignment,
  ) => Promise<{ readonly archived?: boolean; readonly title?: string | null } | undefined>;
  workingState?: WorkingStateService;
  conversationSearch?: BunnyConversationSearch;
  cron?: CronService;
  publish: GlobalEventPublisher;
}): ExtensionBunnyPort {
  const {
    sessionSystem: system,
    worklines,
    assignments,
    remoteTaskSession,
    workingState,
    conversationSearch,
    cron,
  } = input;
  async function root(id: string) {
    const caller = await system.sessions.repository.get(id);
    if (!caller || caller.archived) return undefined;
    return readExistingCoordinatorRootId(system.sessions.repository, BUNNY_AGENT_NAME);
  }
  async function withAuthorizedRoot<T>(
    callerId: string,
    fallback: T,
    run: (context: {
      readonly rootId: string;
      readonly isStillAuthorized: () => Promise<boolean>;
    }) => Promise<T> | T,
  ): Promise<T> {
    const rootId = await root(callerId);
    if (!rootId) return fallback;
    const isStillAuthorized = async () => (await root(callerId)) === rootId;
    const result = await run({ rootId, isStillAuthorized });
    return (await isStillAuthorized()) ? result : fallback;
  }
  return {
    async matters(id) {
      return withAuthorizedRoot(id, [], async ({ isStillAuthorized }) => {
        const spaces = await worklines.list();
        if (!(await isStillAuthorized())) return [];
        return spaces.flatMap((space) => {
          const context = readMatterContextSafe(system, worklines, space.id);
          return context ? [matterSummary(space, context.directory, context.summary)] : [];
        });
      });
    },
    async assignments(id, filter) {
      return withAuthorizedRoot(id, [], ({ isStillAuthorized }) =>
        listBunnyAssignments({
          system,
          assignments,
          isStillAuthorized,
          filter,
        }),
      );
    },
    async ledger(id, filter) {
      if (!workingState) return [];
      return withAuthorizedRoot(id, [], () => workingState.list(filter).map(ledgerSummary));
    },
    async schedules(id) {
      if (!cron) return [];
      return withAuthorizedRoot(id, [], ({ rootId }) => {
        const byId = new Map<
          string,
          Awaited<ReturnType<ExtensionBunnyPort['schedules']>>[number]
        >();
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = cron.listDefinitions({ agentName: BUNNY_AGENT_NAME, limit: 200, cursor });
          for (const row of page.items) collectBunnyScheduleRow(row, rootId, byId);
          if (!page.nextCursor || seenCursors.has(page.nextCursor)) break;
          seenCursors.add(page.nextCursor);
          cursor = page.nextCursor;
        } while (cursor);
        return [...byId.values()];
      });
    },
    async artifacts(id, args) {
      if (!args.spaceId) return [];
      return withAuthorizedRoot(id, [], ({ rootId, isStillAuthorized }) =>
        listSpaceArtifacts({
          system,
          initialRoot: rootId,
          isStillAuthorized,
          args,
        }),
      );
    },
    async search(id, args) {
      if (!conversationSearch) return [];
      return withAuthorizedRoot(id, [], ({ rootId }) =>
        searchBunnyConversations(conversationSearch, rootId, args),
      );
    },
    async navigate(id, pluginId, target, origin) {
      const rootId = await root(id);
      if (!rootId) return { navigated: false };
      const destination = await resolveNavigateDestination({
        system,
        worklines,
        sessionId: rootId,
        target,
        remoteTaskSession,
      });
      if (!destination || (await root(id)) !== rootId) {
        return { navigated: false };
      }
      input.publish({
        type: 'bunny.extension.navigate',
        payload: {
          sessionId: rootId,
          originSessionId: id,
          ...buildNavigateEventOrigin(origin),
          ...(destination.executorRuntimeId !== undefined
            ? { executorRuntimeId: destination.executorRuntimeId }
            : {}),
          ...(destination.title !== undefined ? { title: destination.title } : {}),
          pluginId,
          target,
        },
      });
      return { navigated: true };
    },
  };
}
