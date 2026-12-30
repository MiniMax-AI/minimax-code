import type {
  LocalSessionListOptions,
  LocalSessionRecord,
} from '../../../infra/conversation/session-record.js';
import { logger } from '../../../infra/logging/logger.js';
import { parseExplicitStableName } from '../../../infra/legacy-db/agent-contract.js';
import {
  canonicalProjectWorkspaceDir,
  DEFAULT_PROJECT_KEY,
  normalizeAbsolutePath,
  projectForSession,
  projectKeyForWorkspace,
  workspaceDirFromProjectKey,
} from '../../../infra/legacy-db/project-canonical-workspace.js';
import {
  aggregateFromKey,
  compareProjects,
  compareSessions,
  normalizePositiveInteger,
  paginate,
  type ProjectAggregate,
  rootTaskSessions,
} from '../../../infra/legacy-db/project-helpers.js';
import { pageProjectSessions, toProjectDetail } from './wire.js';
import type {
  LocalProjectStateStore,
  LocalProjectUserState,
} from '../../../infra/legacy-db/project-store.js';

// 本地兼容输入只声明服务实际消费的字段；Desktop DTO 在 delivery 边界结构兼容。
interface ProjectRef {
  key?: string;
  projectId?: number;
  workspaceDir?: string;
}

interface ListProjectsReq {
  agentName?: string;
  limit?: number;
  cursor?: string;
  sessionLimit?: number;
  excludePurposePrefix?: string;
  includePurposePrefix?: string;
  includeHidden?: boolean;
  includeArchived?: boolean;
}

interface ListProjectSessionsReq extends Omit<ProjectRef, 'key'> {
  projectKey?: string;
  agentName?: string;
  limit?: number;
  cursor?: string;
  excludePurposePrefix?: string;
  includePurposePrefix?: string;
}

type ProjectDetail = ReturnType<typeof toProjectDetail>;

export class LocalProjectContractError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'LocalProjectContractError';
  }
}

export interface LocalProjectServiceDeps {
  stateStore: LocalProjectStateStore;
  listAllSessions: (
    agentName?: string,
    options?: LocalSessionListOptions,
  ) => Promise<LocalSessionRecord[]>;
  getSessionById: (sessionId: string) => Promise<LocalSessionRecord | undefined>;
  updateSession: (
    sessionId: string,
    fields: Partial<Pick<LocalSessionRecord, 'archived' | 'updatedAtMs'>>,
  ) => Promise<LocalSessionRecord | undefined>;
  isReadOnlyLegacySession?: (session: LocalSessionRecord) => Promise<boolean>;
  resolveDefaultWorkspaceDir: () => string;
  resolveSessionDefaultWorkspaceDir?: (sessionId: string) => string;
  resolveAgentInternalWorkspaceDir?: (agentName: string) => string | undefined;
  nowMs: () => number;
  /** Read-only AgentName family resolver; custom agents return a singleton. */
  resolveAgentReadScope?: (requestedName: string) => Promise<{
    compatibleNames: readonly string[];
  }>;
}

export class LocalProjectService {
  // `isDefaultWorkspaceSession` is called during both aggregation and view
  // rendering for one snapshot. Keep the compatibility log at most once per
  // record, while allowing a discarded record to be collected with no strong
  // reference held by the project service.
  private readonly loggedLegacyAliasSessions = new WeakSet<LocalSessionRecord>();

  constructor(private readonly deps: LocalProjectServiceDeps) {}

  async listProjects(req: ListProjectsReq) {
    const states = await this.deps.stateStore.readAll();
    const aggregates = await this.listAggregates(req, states);
    const visible = req.includeHidden
      ? aggregates
      : aggregates.filter((aggregate) => !aggregate.state?.hidden);
    // Only paginate aggregates the sidebar will actually render. `aggregate.sessions`
    // is already narrowed to root branch tasks (see `listAggregates`), so
    // `sessionCount = aggregate.sessions.length`; anything at 0 is either an
    // orphan `pinned`/`recentAt` state left over from a deleted project or a
    // workspace whose only sessions are child/non-branch. `groupSessionsByProject`
    // in the UI drops both (`if (project.sessionCount <= 0) continue;`), so
    // counting them here would inflate `hasMore` and leave a dead-end "更多"
    // button that the user has no way to satisfy.
    const renderable = visible.filter((aggregate) => aggregate.sessions.length > 0);
    const sorted = renderable.sort(compareProjects);
    const page = paginate(sorted, req.cursor, normalizePositiveInteger(req.limit) ?? 50);
    const sessionLimit =
      req.sessionLimit !== undefined &&
      Number.isFinite(req.sessionLimit) &&
      Math.floor(req.sessionLimit) === 0
        ? 0
        : (normalizePositiveInteger(req.sessionLimit) ?? 5);
    return {
      projects: page.items.map((aggregate) => ({
        project: toProjectDetail(aggregate),
        ...(sessionLimit === 0
          ? {
              sessions: [],
              hasMoreSessions: aggregate.sessions.length > 0,
              nextSessionCursor: undefined as string | undefined,
            }
          : pageProjectSessions(
              aggregate.sessions,
              aggregate.allSessions,
              { limit: sessionLimit },
              (session) => this.isDefaultWorkspaceSession(session),
            )),
      })),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    };
  }

  /** Resolve one project ref for pinned-item payload hydration. */
  async getProjectByKey(projectKey: string): Promise<ProjectDetail | undefined> {
    const states = await this.deps.stateStore.readAll();
    const aggregates = await this.listAggregates({}, states);
    const aggregate = aggregates.find((candidate) => candidate.key === projectKey);
    if (aggregate) return toProjectDetail(aggregate);

    const state = states[projectKey];
    return state ? toProjectDetail(aggregateFromKey(projectKey, state)) : undefined;
  }

  async listProjectSessions(req: ListProjectSessionsReq) {
    const workspaceDir = this.resolveProjectWorkspace(req);
    const sessions = await this.listProjectSessionsForWorkspace({
      agentName: req.agentName,
      workspaceDir,
      excludePurposePrefix: req.excludePurposePrefix,
      includePurposePrefix: req.includePurposePrefix,
      includeArchived: false,
    });
    // pageProjectSessions returns ProjectSessionGroup-shaped pagination fields
    // (`hasMoreSessions` / `nextSessionCursor`) because it also feeds
    // `listProjects`. `ListProjectSessionsResp` expects the flat
    // `hasMore` / `nextCursor` naming — remap explicitly so thrift wire keeps
    // pagination alive and the sidebar's "Load more" button actually works.
    const page = pageProjectSessions(
      rootTaskSessions(sessions),
      sessions,
      { cursor: req.cursor, limit: normalizePositiveInteger(req.limit) ?? 50 },
      (session) => this.isDefaultWorkspaceSession(session),
    );
    return {
      sessions: page.sessions,
      hasMore: page.hasMoreSessions,
      nextCursor: page.nextSessionCursor,
    };
  }

  async setProjectPinned(req: { project: ProjectRef; pinned: boolean }) {
    const detail = await this.patchProjectState(req.project, { pinned: req.pinned });
    return { success: true, project: detail };
  }

  async setProjectHidden(req: { project: ProjectRef; hidden: boolean }) {
    const detail = await this.patchProjectState(req.project, { hidden: req.hidden });
    return { success: true, project: detail };
  }

  async putProjectsOrder(req: { projects?: ProjectRef[] }) {
    const refs = req.projects ?? [];
    const seen = new Set<string>();
    const states = await this.deps.stateStore.readAll();
    refs.forEach((ref, index) => {
      const key = this.resolveProjectKey(ref);
      if (seen.has(key)) {
        throw new LocalProjectContractError(400, 'duplicate project in order', 'DUPLICATE_PROJECT');
      }
      seen.add(key);
      states[key] = { ...(states[key] ?? {}), pinned: true, orderIndex: index };
    });
    await this.deps.stateStore.replaceAll(states);
    return this.listProjects({ includeHidden: true });
  }

  async archiveProjectSessions(req: {
    project: ProjectRef;
    agentName?: string;
    excludePurposePrefix?: string;
  }) {
    const workspaceDir = this.resolveProjectWorkspace(req.project);
    // The UI uses the explicit namespace for an exact historic owner (for
    // example `agent:general`).
    // Archive is an exact-owner mutation, so strip only that ingress marker;
    // bare historical owners remain exact and are never widened into a family.
    const exactAgentName = req.agentName?.toLowerCase().startsWith('agent:')
      ? parseExplicitStableName(req.agentName)
      : req.agentName;
    const sessions = rootTaskSessions(
      await this.listProjectSessionsForWorkspace({
        ...(exactAgentName !== undefined ? { agentName: exactAgentName } : {}),
        workspaceDir,
        excludePurposePrefix: req.excludePurposePrefix,
        includeArchived: false,
        // Reads intentionally aggregate a canonical AgentName family. Archive
        // is destructive, so keep the selected persisted owner exact.
        exactAgentOwner: true,
      }),
    );
    const archivedSessionIds: string[] = [];
    const failedSessionIds: string[] = [];
    for (const session of sessions) {
      if (await this.deps.isReadOnlyLegacySession?.(session)) {
        failedSessionIds.push(session.sessionId);
        continue;
      }
      const updated = await this.deps.updateSession(session.sessionId, {
        archived: true,
        updatedAtMs: this.deps.nowMs(),
      });
      if (updated) archivedSessionIds.push(session.sessionId);
      else failedSessionIds.push(session.sessionId);
    }
    return {
      archivedCount: archivedSessionIds.length,
      archivedSessionIds,
      failedSessionIds,
    };
  }

  async listRecentProjects(req: { limit?: number }) {
    const states = await this.deps.stateStore.readAll();
    const aggregates = await this.listAggregates({}, states);
    const byKey = new Map(aggregates.map((aggregate) => [aggregate.key, aggregate]));
    const projects = Object.entries(states)
      .filter(([, state]) => state.recentAt !== undefined)
      .sort((left, right) => (right[1].recentAt ?? 0) - (left[1].recentAt ?? 0))
      .slice(0, normalizePositiveInteger(req.limit) ?? 20)
      .map(([key, state]) => toProjectDetail(byKey.get(key) ?? aggregateFromKey(key, state)));
    return { projects };
  }

  async touchRecentProject(req: { project: ProjectRef }) {
    const detail = await this.patchProjectState(req.project, { recentAt: this.deps.nowMs() });
    return { success: true, project: detail };
  }

  private async patchProjectState(
    ref: ProjectRef,
    patch: LocalProjectUserState,
  ): Promise<ProjectDetail> {
    const key = this.resolveProjectKey(ref);
    const state = await this.deps.stateStore.patch(key, patch);
    return toProjectDetail(aggregateFromKey(key, state));
  }

  private async listAggregates(
    req: Pick<
      ListProjectsReq,
      'agentName' | 'excludePurposePrefix' | 'includePurposePrefix' | 'includeArchived'
    >,
    states: Record<string, LocalProjectUserState>,
  ): Promise<ProjectAggregate[]> {
    const owner = await this.resolveOwnerFilter(req.agentName, {
      archived: req.includeArchived ? undefined : false,
      includeHidden: true,
      excludePurposePrefix: req.excludePurposePrefix,
      includePurposePrefix: req.includePurposePrefix,
    });
    const sessions = await this.deps.listAllSessions(owner.agentName, owner.options);
    const groups = new Map<string, ProjectAggregate>();
    for (const session of sessions) {
      const workspaceDir = this.projectWorkspaceDir(session);
      const key = projectKeyForWorkspace(workspaceDir);
      const aggregate = groups.get(key) ?? {
        key,
        workspaceDir,
        sessions: [],
        allSessions: [],
        state: states[key],
      };
      aggregate.allSessions.push(session);
      if (isRenderableProjectRootTask(session)) {
        aggregate.sessions.push(session);
      }
      if (session.visibility !== 'hidden') {
        aggregate.latestActivityAt = Math.max(
          aggregate.latestActivityAt ?? 0,
          session.updatedAtMs,
          session.createdAtMs,
        );
      }
      groups.set(key, aggregate);
    }
    this.includeSavedProjectAggregates(groups, states);
    return [...groups.values()].map((aggregate) => ({
      ...aggregate,
      sessions: aggregate.sessions.sort(compareSessions),
      allSessions: aggregate.allSessions.sort(compareSessions),
      state: states[aggregate.key] ?? aggregate.state,
    }));
  }

  private includeSavedProjectAggregates(
    groups: Map<string, ProjectAggregate>,
    states: Record<string, LocalProjectUserState>,
  ): void {
    for (const [key, state] of Object.entries(states)) {
      if (!groups.has(key) && (state.pinned || state.recentAt)) {
        groups.set(key, aggregateFromKey(key, state));
      }
    }
  }

  private async listProjectSessionsForWorkspace(input: {
    agentName?: string;
    workspaceDir?: string;
    excludePurposePrefix?: string;
    includePurposePrefix?: string;
    includeArchived: boolean;
    exactAgentOwner?: boolean;
  }): Promise<LocalSessionRecord[]> {
    const options = {
      archived: input.includeArchived ? undefined : false,
      includeHidden: false,
      excludePurposePrefix: input.excludePurposePrefix,
      includePurposePrefix: input.includePurposePrefix,
    } satisfies LocalSessionListOptions;
    const owner = input.exactAgentOwner
      ? {
          ...(input.agentName ? { agentName: input.agentName } : {}),
          options,
        }
      : await this.resolveOwnerFilter(input.agentName, options);
    const sessions = await this.deps.listAllSessions(owner.agentName, owner.options);
    return sessions
      .filter((session) => {
        const workspaceDir = canonicalProjectWorkspaceDir(
          session.workspaceDir,
          session.runLocation,
        );
        if (this.isDefaultWorkspaceSession(session)) {
          return input.workspaceDir === undefined;
        }
        return (workspaceDir ?? undefined) === input.workspaceDir;
      })
      .sort(compareSessions);
  }

  private async resolveOwnerFilter(
    requestedName: string | undefined,
    options: LocalSessionListOptions,
  ): Promise<{ agentName?: string; options: LocalSessionListOptions }> {
    if (!requestedName || !this.deps.resolveAgentReadScope) {
      return {
        ...(requestedName ? { agentName: requestedName } : {}),
        options,
      };
    }
    const scope = await this.deps.resolveAgentReadScope(requestedName);
    return { options: { ...options, agentNames: scope.compatibleNames } };
  }

  private projectWorkspaceDir(session: LocalSessionRecord): string | undefined {
    if (this.isDefaultWorkspaceSession(session)) return undefined;
    return canonicalProjectWorkspaceDir(session.workspaceDir, session.runLocation);
  }

  private isDefaultWorkspaceSession(session: LocalSessionRecord): boolean {
    const projection = projectForSession(session, this.deps);
    // Only this final, strict alias branch is observable. It runs only after
    // excluding an explicit runLocation, persisted `isDefaultWorkspace === true`,
    // the runtime default path, and the current per-session fallback path; the
    // historical alias is therefore the reason this read classifies the session as `default`.
    // Keep the log free of workspace/parent paths because sessionId is enough
    // to correlate the compatibility read without exposing a user directory.
    if (
      projection.defaultReason === 'legacy-data-dir-alias' &&
      !this.loggedLegacyAliasSessions.has(session)
    ) {
      this.loggedLegacyAliasSessions.add(session);
      logger.info(
        {
          operation: 'classify_project_session',
          reason: 'legacy_data_dir_alias',
          sessionId: session.sessionId,
          projectKey: DEFAULT_PROJECT_KEY,
        },
        'Classified legacy data-dir alias as default project',
      );
    }
    return projection.projectKey === DEFAULT_PROJECT_KEY;
  }

  private resolveProjectKey(ref: ProjectRef): string {
    const workspaceDir = this.resolveProjectWorkspace(ref);
    return projectKeyForWorkspace(workspaceDir);
  }

  private resolveProjectWorkspace(ref: ProjectRef | ListProjectSessionsReq): string | undefined {
    if (ref.projectId !== undefined) {
      throw new LocalProjectContractError(
        400,
        'project_id is not supported by desktop local-runtime',
        'VALIDATION_ERROR',
      );
    }
    const fromWorkspace = normalizeAbsolutePath(ref.workspaceDir);
    if (ref.workspaceDir && !fromWorkspace) {
      throw new LocalProjectContractError(
        400,
        'workspace_dir must be absolute',
        'INVALID_WORKSPACE_DIR',
      );
    }
    const keyOrProjectKey = (ref as ListProjectSessionsReq).projectKey ?? (ref as ProjectRef).key;
    const fromKey = workspaceDirFromProjectKey(keyOrProjectKey);
    if (keyOrProjectKey === DEFAULT_PROJECT_KEY) return undefined;
    return fromWorkspace ?? fromKey;
  }
}

function isRenderableProjectRootTask(session: LocalSessionRecord): boolean {
  return (
    !session.parentSessionId && session.sessionType === 'branch' && session.visibility !== 'hidden'
  );
}
