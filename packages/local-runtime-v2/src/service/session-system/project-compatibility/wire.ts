import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';
import { projectDisplayName } from '../../../infra/legacy-db/project-canonical-workspace.js';
import {
  groupChildren,
  paginate,
  type ProjectAggregate,
} from '../../../infra/legacy-db/project-helpers.js';

/**
 * 本地兼容表示保留既有数值编码；由架构测试验证与 Desktop DTO 的兼容性。
 * @internal Exported only for focused tests.
 */
export const PROJECT_SESSION_TYPE = { Branch: 0, Root: 1 } as const;
/** @internal Exported only for focused tests. */
export const PROJECT_SESSION_STATUS = { Idle: 0, Started: 1, Error: 2, Abort: 3 } as const;

/**
 * Whether a session belongs to the default "no project selected" bucket.
 * Injected rather than recomputed here: the answer depends on runtime default
 * directories and legacy-alias compatibility that only `LocalProjectService`
 * resolves, and that classification is deliberately logged at most once per
 * record on the service side.
 */
export type IsDefaultWorkspaceSession = (session: LocalSessionRecord) => boolean;

/**
 * Paginate one project's root sessions and render them as a session tree.
 * Returns `ProjectSessionGroup`-shaped pagination fields because it feeds both
 * `listProjects`, which embeds the group verbatim, and `listProjectSessions`,
 * which remaps them onto that response's flat `hasMore` / `nextCursor` naming.
 */
export function pageProjectSessions(
  sessions: LocalSessionRecord[],
  allSessions: LocalSessionRecord[],
  pagination: { cursor?: string; limit: number },
  isDefaultWorkspaceSession: IsDefaultWorkspaceSession,
) {
  const page = paginate(
    sessions,
    pagination.cursor,
    pagination.limit,
    (session) => session.sessionId,
  );
  const childrenByParent = groupChildren(allSessions);
  return {
    sessions: page.items.map((session) =>
      toSessionTreeNodeView(session, childrenByParent, isDefaultWorkspaceSession),
    ),
    hasMoreSessions: page.hasMore,
    nextSessionCursor: page.nextCursor,
  };
}

function toSessionTreeNodeView(
  session: LocalSessionRecord,
  childrenByParent: Map<string, LocalSessionRecord[]>,
  isDefaultWorkspaceSession: IsDefaultWorkspaceSession,
) {
  return {
    session: toSessionInfoView(session, isDefaultWorkspaceSession),
    childSessions: (childrenByParent.get(session.sessionId) ?? []).map(toSessionTreeChildView),
  };
}

/** @internal Exported only for focused tests. */
export function toSessionInfoView(
  session: LocalSessionRecord,
  isDefaultWorkspaceSession: IsDefaultWorkspaceSession,
) {
  return {
    sessionId: session.sessionId,
    agentName: session.agentName,
    sessionType:
      session.sessionType === 'root' ? PROJECT_SESSION_TYPE.Root : PROJECT_SESSION_TYPE.Branch,
    title: session.title ?? undefined,
    parentSessionId: session.parentSessionId ?? undefined,
    archived: session.archived,
    status: toSessionStatusView(session),
    createdAt: session.createdAtMs,
    updatedAt: session.updatedAtMs,
    workspaceDir: session.workspaceDir,
    isDefaultWorkspace: isDefaultWorkspaceSession(session),
    visibility: session.visibility,
    purpose: session.purpose,
    effectiveModel: session.effectiveModel ?? undefined,
    effectiveModelVariant: session.effectiveModelVariant ?? undefined,
    lastActiveAt: session.updatedAtMs,
    runLocation: session.runLocation
      ? {
          mode: session.runLocation.mode,
          resolvedDir: session.runLocation.resolvedDir,
          resolvedBranch: session.runLocation.resolvedBranch,
          parentRepoDir: session.runLocation.parentRepoDir,
          createdAt: session.runLocation.createdAt,
          ...worktreeCleanupView(session.runLocation),
        }
      : undefined,
  };
}

/**
 * Cleanup state of a run location as Desktop reads it. Restore marks the
 * Session unrestorable once it finds the snapshot gone.
 */
export function worktreeCleanupView(location: {
  readonly cleanedAt?: number;
  readonly restorable?: boolean;
}): { readonly cleanedAt?: number; readonly restorable?: boolean } {
  return location.cleanedAt !== undefined
    ? { cleanedAt: location.cleanedAt, restorable: location.restorable !== false }
    : {};
}

/** @internal Exported only for focused tests. */
export function toSessionTreeChildView(session: LocalSessionRecord) {
  return {
    sessionId: session.sessionId,
    agentName: session.agentName,
    title: session.title ?? undefined,
    createdAt: session.createdAtMs,
    updatedAt: session.updatedAtMs,
    archived: session.archived,
    compressed: session.archived,
    status: toSessionStatusView(session),
    ...(session.purpose ? { purpose: session.purpose } : {}),
  };
}

function toSessionStatusView(session: LocalSessionRecord) {
  if (session.status === 'started') return { statusType: PROJECT_SESSION_STATUS.Started };
  if (session.status === 'error') {
    return {
      statusType: PROJECT_SESSION_STATUS.Error,
      message: session.errorMessage,
      errorCode: session.errorCode,
      errorSource: session.errorSource,
      errorDetail: session.errorDetail,
      errorProviderId: session.errorProviderId,
    };
  }
  if (session.status === 'aborted' || session.status === 'interrupted') {
    return {
      statusType: PROJECT_SESSION_STATUS.Abort,
      message: session.errorMessage,
      errorCode: session.errorCode,
      errorSource: session.errorSource,
      errorDetail: session.errorDetail,
      errorProviderId: session.errorProviderId,
    };
  }
  return { statusType: PROJECT_SESSION_STATUS.Idle };
}

export function toProjectDetail(aggregate: ProjectAggregate) {
  return {
    key: aggregate.key,
    workspaceDir: aggregate.workspaceDir,
    displayName: projectDisplayName(aggregate.workspaceDir),
    archived: false,
    latestActivityAt: aggregate.latestActivityAt,
    sessionCount: aggregate.sessions.length,
    state: aggregate.state,
  };
}
