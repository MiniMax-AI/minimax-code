import { randomUUID } from 'node:crypto';

import {
  SessionKind as DesktopSessionKind,
  type ArchiveSessionReq,
  type ArchiveSessionResp,
  type CompressSessionReq,
  type CompressSessionResp,
  type CreateSessionReq,
  type CreateSessionResp,
  type DeleteSessionReq,
  type DeleteSessionResp,
  type UpdateSessionReq,
  type UpdateSessionResp,
} from '@mavis/protocol/local';

import {
  LocalRunLocationError,
  SESSION_KINDS,
  SessionServiceError,
  createRuntimeSessionId,
  isRuntimeSessionId,
  readLocalRunLocationInput,
  type DomainSessionCreateInput,
  type MaintenanceMutationLane,
  type SessionCommittedFact,
  type SessionFactSink,
  type SessionKind,
  type SessionLifecycleService,
  type SessionRecord,
} from '../../service/session-system/index.js';
import {
  LocalModelProviderError,
  AgentModelSelectionError,
} from '../../service/model-system/index.js';
import { AgentServiceError } from '../../service/agent/index.js';
import type { ApplicationContext } from '../context.js';
import { AppError } from '../errors.js';
import { publishBestEffort, type GlobalEventPublisher } from '../events.js';
import { countApplicationMetric, type ApplicationMetricsClient } from './metrics.js';
import { readSessionAssignments, toSessionInfoView, type SessionAssignmentLookup } from './wire.js';
import type { ReplacedModelReference } from './model-provider-contracts.js';

export interface SessionDeletionApplicationPorts {
  readonly deletion: {
    deleteSession(sessionId: string): Promise<unknown>;
  };
}

export interface SessionLifecycleApplicationOptions extends SessionDeletionApplicationPorts {
  readonly lifecycle: Pick<
    SessionLifecycleService,
    'createSession' | 'mutateSession' | 'archiveSession' | 'archiveSessionInMaintenanceLane'
  >;
  /** Internal durable fork path for the TUI BTW side mode. */
  readonly sideFork?: {
    create(input: {
      readonly operationId: string;
      readonly parentSessionId: string;
      readonly purpose: string;
      readonly title?: string;
    }): Promise<SessionRecord>;
  };
  readonly resolveAgentWriteTarget: (requestRef: string) => Promise<string>;
  readonly runPluginHookSessionEndFence?: <T>(
    sessionId: string,
    operation: () => Promise<T>,
  ) => Promise<T>;
  readonly preparePluginHookSessionEnd?: (sessionId: string, reason: 'archive') => Promise<void>;
  readonly endPluginHookSession?: (sessionId: string, reason: 'archive') => Promise<void>;
  /**
   * Pauses the Session's active Goal before an archive stops its Turn, so the
   * Goal cannot start another Turn in an archived Session. Best effort.
   *
   * Unlike an explicit stop, this also pauses a Goal whose Turn another Runtime
   * holds: archiving ends the Session for the user, and the pause is kept even
   * when that Runtime's Turn makes the archive fail as busy. Its current Turn
   * still runs to the end; only the next Goal Turn does not start.
   */
  readonly pauseActiveGoalForArchive?: (sessionId: string) => Promise<void>;
  /**
   * Stops the archived Session's in-flight background work (subagents and async bash) once
   * `archived: true` has committed, so detached child work does not keep spending model quota.
   */
  readonly stopArchivedSessionBackgroundTasks?: (sessionId: string) => void;
  /** Rejects user initiated deletion for sessions with a stronger owner. */
  readonly assertSessionDeletionAllowed?: (sessionId: string) => Promise<void>;
  readonly metrics?: ApplicationMetricsClient;
  /** Task-graph projection read for returned Session views. */
  readonly assignments?: SessionAssignmentLookup;
  /**
   * Moves a local task between Project folders (UpdateSession `projectId`, `0` = no Project).
   * A Runtime without it refuses `projectId` instead of ignoring it.
   */
  readonly projectMove?: {
    move(sessionId: string, projectId: number): Promise<SessionRecord>;
  };
}

export interface SessionLifecycleEventProjectorOptions {
  readonly publish: GlobalEventPublisher;
}

const ARCHIVE_PLUGIN_HOOK_FOREGROUND_BUDGET_MS = 5_000;

export function publishModelUpdated(
  publish: GlobalEventPublisher,
  session: SessionRecord,
  replacedFrom?: ReplacedModelReference,
): void {
  const model = toSessionInfoView(session).model;
  if (!model?.providerId || !model.modelId) return;
  publishBestEffort(publish, {
    type: 'session.model_updated',
    payload: {
      sessionId: session.sessionId,
      agentName: session.agentName,
      providerId: model.providerId,
      modelId: model.modelId,
      ...(model.variant !== undefined ? { variant: model.variant } : {}),
      ...(model.thinking?.effort !== undefined
        ? { thinking: { effort: model.thinking.effort } }
        : {}),
      ...(replacedFrom ? { replacedFrom } : {}),
    },
  });
}

function publishSessionCreated(publish: GlobalEventPublisher, session: SessionRecord): void {
  publishBestEffort(publish, {
    type: 'session.created',
    payload: {
      sessionId: session.sessionId,
      agentName: session.agentName,
      sessionType: session.sessionType,
      sessionKind: session.sessionKind,
      visibility: session.visibility ?? 'visible',
      ...whenDefined('title', session.title),
      ...whenDefined('parentSessionId', session.parentSessionId),
    },
  });
}

/** Projects only admitted public events from already-committed Session facts. */
export class SessionLifecycleEventProjector implements SessionFactSink {
  constructor(private readonly options: SessionLifecycleEventProjectorOptions) {}

  handle(fact: SessionCommittedFact): void {
    switch (fact.kind) {
      case 'created':
        publishSessionCreated(this.options.publish, fact.session);
        break;
      case 'visibility-updated':
        publishBestEffort(this.options.publish, {
          type: 'session.visibility_updated',
          payload: {
            sessionId: fact.session.sessionId,
            agentName: fact.session.agentName,
            visibility: fact.session.visibility ?? 'visible',
          },
        });
        break;
      case 'title-updated':
        publishBestEffort(this.options.publish, {
          type: 'session.title_updated',
          payload: {
            sessionId: fact.session.sessionId,
            agentName: fact.session.agentName,
            title: fact.title,
          },
        });
        break;
      case 'model-updated':
        publishModelUpdated(this.options.publish, fact.session, fact.replacedFrom);
        break;
      case 'interaction-mode-updated':
        publishBestEffort(this.options.publish, {
          type: 'session.interaction_mode.changed',
          payload: {
            sessionId: fact.session.sessionId,
            interactionMode: fact.session.interactionMode ?? 'default',
          },
        });
        break;
      case 'deleted':
        publishBestEffort(this.options.publish, {
          type: 'session.deleted',
          payload: { sessionId: fact.sessionId, previousMainSessionId: fact.previousMainSessionId },
        });
        break;
      case 'archive-changed':
        // No target consumer admits session.archive_changed.
        break;
    }
  }
}

/**
 * Process-local creation options. They are never mapped from the wire contract, so only an
 * in-process caller (the CLI/ACP entry) can choose a Session identity.
 */
export interface SessionCreateOptions {
  /**
   * Identity reserved earlier with {@link SessionLifecycleApplication.newSessionId}, so a client
   * that was handed this ID before anything was written keeps using it. An existing Session with
   * the same ID makes creation fail; it is never overwritten.
   */
  readonly sessionId?: string;
}

/** Owns generated lifecycle mapping and the required fenced deletion workflow. */
export class SessionLifecycleApplication {
  constructor(private readonly options: SessionLifecycleApplicationOptions) {}

  /** A fresh Session identity for a later {@link SessionCreateOptions.sessionId}; writes nothing. */
  newSessionId(): string {
    return createRuntimeSessionId();
  }

  async createSession(
    context: ApplicationContext,
    req: CreateSessionReq,
    options: SessionCreateOptions = {},
  ): Promise<CreateSessionResp> {
    return this.createSessionWithWorkspaceIdentity(context, req, undefined, options);
  }

  async createExplicitWorkspaceSession(
    context: ApplicationContext,
    req: CreateSessionReq,
    options: SessionCreateOptions = {},
  ): Promise<CreateSessionResp> {
    return this.createSessionWithWorkspaceIdentity(context, req, false, options);
  }

  private async createSessionWithWorkspaceIdentity(
    _context: ApplicationContext,
    req: CreateSessionReq,
    isDefaultWorkspace?: boolean,
    options: SessionCreateOptions = {},
  ): Promise<CreateSessionResp> {
    rejectUnsupportedProjectId(req);
    const reservedSessionId = options.sessionId;
    if (reservedSessionId !== undefined) {
      if (!isRuntimeSessionId(reservedSessionId)) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Reserved Session ID has an invalid format');
      }
      if (isBtwSideSessionRequest(req)) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'BTW side sessions cannot use a reserved Session ID',
        );
      }
    }
    return this.countBuiltinCommand('new', () =>
      this.withSessionLifecycle('create', async () => {
        const created = await this.invoke(async () => {
          if (isBtwSideSessionRequest(req)) {
            const parentSessionId = req.parentSessionId;
            if (!parentSessionId || !this.options.sideFork) {
              throw new AppError(
                400,
                'BTW_SIDE_SESSION_UNAVAILABLE',
                'BTW side sessions require a parent Session and Runtime Fork support',
              );
            }
            return this.options.sideFork.create({
              operationId: `btw:${randomUUID()}`,
              parentSessionId,
              purpose: req.purpose ?? BTW_SIDE_SESSION_PURPOSE,
              ...(req.title ? { title: req.title } : {}),
            });
          }
          const input = toCreateInput(req);
          return this.options.lifecycle.createSession({
            ...input,
            ...whenDefined('sessionId', reservedSessionId),
            ...whenDefined('isDefaultWorkspace', isDefaultWorkspace),
            agentName: await this.options.resolveAgentWriteTarget(input.agentName),
          });
        });
        return {
          agentName: created.agentName,
          sessionId: created.sessionId,
          session: toSessionInfoView(created),
        };
      }),
    );
  }

  async updateSession(
    _context: ApplicationContext,
    req: UpdateSessionReq,
  ): Promise<UpdateSessionResp> {
    const updated = await this.invoke(() => this.applySessionUpdate(req));
    const assignments = await readSessionAssignments(this.options.assignments, [updated]);
    return {
      session: toSessionInfoView(updated, undefined, assignments.get(updated.sessionId)),
    };
  }

  /**
   * The move commits first and keeps the activity time; a title or memory policy in the same
   * request is written afterwards with its own semantics.
   */
  private async applySessionUpdate(req: UpdateSessionReq): Promise<SessionRecord> {
    const moved =
      req.projectId === undefined
        ? undefined
        : await this.moveSessionToProject(req.id, req.projectId);
    if (moved && req.title === undefined && req.memoryPolicy === undefined) return moved;
    return this.options.lifecycle.mutateSession(req.id, {
      ...whenDefined('title', req.title),
      ...whenDefined('memoryPolicy', req.memoryPolicy),
    });
  }

  private async moveSessionToProject(sessionId: string, projectId: number): Promise<SessionRecord> {
    if (!this.options.projectMove) {
      throw new AppError(
        400,
        'SESSION_PROJECT_MOVE_UNSUPPORTED',
        'Moving a Session to another project is unavailable in this Runtime',
      );
    }
    return this.options.projectMove.move(sessionId, projectId);
  }

  async deleteSession(
    _context: ApplicationContext,
    req: DeleteSessionReq,
  ): Promise<DeleteSessionResp> {
    return this.withSessionLifecycle('delete', async () => {
      await this.deleteSessionById(req.id);
      return { success: true };
    });
  }

  archiveSession(
    _context: ApplicationContext,
    req: ArchiveSessionReq,
  ): Promise<ArchiveSessionResp> {
    const archived = req.archived !== false;
    return this.withSessionLifecycle(archived ? 'archive' : 'unarchive', () =>
      this.setArchived(req.id, archived),
    );
  }

  compressSession(
    _context: ApplicationContext,
    req: CompressSessionReq,
  ): Promise<CompressSessionResp> {
    return this.setArchived(req.id, req.archived !== false);
  }

  async archiveSessionById(sessionId: string): Promise<void> {
    await this.setArchived(sessionId, true);
  }

  async archiveSessionWithinMaintenance(
    sessionId: string,
    lane: MaintenanceMutationLane,
  ): Promise<void> {
    await this.setArchived(sessionId, true, lane);
  }

  /** Owner workflows may remove internal Sessions from ordinary task discovery. */
  async hideSessionById(sessionId: string): Promise<void> {
    await this.invoke(() =>
      this.options.lifecycle.mutateSession(sessionId, { visibility: 'hidden' }),
    );
  }

  async showSessionById(sessionId: string): Promise<void> {
    await this.invoke(() =>
      this.options.lifecycle.mutateSession(sessionId, { visibility: 'visible' }),
    );
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    await this.options.assertSessionDeletionAllowed?.(sessionId);
    await this.invoke(() => this.options.deletion.deleteSession(sessionId));
  }

  /** Used by the owning scheduled-task lifecycle after its definition is removed. */
  async deleteTaskOwnedSessionById(sessionId: string): Promise<void> {
    await this.invoke(() => this.options.deletion.deleteSession(sessionId));
  }

  private async setArchived(
    sessionId: string,
    archived: boolean,
    maintenanceLane?: MaintenanceMutationLane,
  ): Promise<{ readonly success: true }> {
    if (archived) await this.pauseActiveGoalForArchive(sessionId);
    const operation = async (): Promise<{ readonly success: true }> => {
      const pluginHookDeadlineAtMs = Date.now() + ARCHIVE_PLUGIN_HOOK_FOREGROUND_BUDGET_MS;
      if (archived && this.options.preparePluginHookSessionEnd) {
        await waitWithinForegroundBudget(
          this.options.preparePluginHookSessionEnd(sessionId, 'archive'),
          pluginHookDeadlineAtMs,
        );
      }
      if (maintenanceLane) {
        await this.options.lifecycle.archiveSessionInMaintenanceLane(sessionId, maintenanceLane);
      } else {
        await this.options.lifecycle.archiveSession(sessionId, archived);
      }
      if (archived) {
        this.stopBackgroundTasksForArchive(sessionId);
      }
      if (archived && this.options.endPluginHookSession) {
        await waitWithinForegroundBudget(
          this.options.endPluginHookSession(sessionId, 'archive'),
          pluginHookDeadlineAtMs,
        );
      }
      return { success: true };
    };
    if (!archived || !this.options.runPluginHookSessionEndFence) {
      return await this.invoke(operation);
    }
    return await this.invoke(
      () => this.options.runPluginHookSessionEndFence?.(sessionId, operation) ?? operation(),
    );
  }

  private async pauseActiveGoalForArchive(sessionId: string): Promise<void> {
    try {
      await this.options.pauseActiveGoalForArchive?.(sessionId);
    } catch {
      // Archiving is authoritative; pausing its Goal is a best-effort side effect.
    }
  }

  private stopBackgroundTasksForArchive(sessionId: string): void {
    try {
      this.options.stopArchivedSessionBackgroundTasks?.(sessionId);
    } catch {
      // Archiving already committed; background task teardown stays best effort.
    }
  }

  private async invoke<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw toApplicationError(error);
    }
  }

  private async countBuiltinCommand<T>(command: 'new', operation: () => Promise<T>): Promise<T> {
    countApplicationMetric(this.options.metrics, 'builtin_command_total', {
      command,
      status: 'started',
    });
    try {
      const result = await operation();
      countApplicationMetric(this.options.metrics, 'builtin_command_total', {
        command,
        status: 'succeeded',
      });
      return result;
    } catch (error) {
      countApplicationMetric(this.options.metrics, 'builtin_command_total', {
        command,
        status: 'failed',
      });
      throw error;
    }
  }

  private async withSessionLifecycle<T>(
    action: 'create' | 'delete' | 'archive' | 'unarchive',
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await operation();
      countApplicationMetric(this.options.metrics, 'session_lifecycle_total', {
        action,
        status: 'ok',
      });
      return result;
    } catch (error) {
      countApplicationMetric(this.options.metrics, 'session_lifecycle_total', {
        action,
        status: 'error',
      });
      throw error;
    }
  }
}

async function waitWithinForegroundBudget(
  operation: Promise<void>,
  deadlineAtMs: number,
): Promise<void> {
  const remainingMs = Math.max(0, deadlineAtMs - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      operation,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remainingMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const BTW_SIDE_SESSION_PURPOSE = 'peek_btw_session';

function isBtwSideSessionRequest(req: CreateSessionReq): boolean {
  return req.purpose === BTW_SIDE_SESSION_PURPOSE;
}

function rejectUnsupportedProjectId(req: CreateSessionReq): void {
  if (req.projectId === undefined || req.projectId === 0) return;
  throw new AppError(
    400,
    'VALIDATION_ERROR',
    'project_id is not supported by desktop local-runtime',
  );
}

function toCreateInput(req: CreateSessionReq): DomainSessionCreateInput {
  const sessionKind =
    req.sessionKind === undefined ? undefined : fromDesktopSessionKind(req.sessionKind);
  if (req.sessionKind !== undefined && !sessionKind) {
    throw new AppError(
      400,
      'INVALID_SESSION_KIND',
      `Unsupported Session kind: ${String(req.sessionKind)}`,
    );
  }
  const runLocation = readLocalRunLocationInput(req.runLocation);
  return {
    agentName: req.name,
    ...whenDefined('workspaceDir', req.workspaceDir),
    ...whenDefined('title', req.title),
    ...whenDefined('parentSessionId', req.parentSessionId),
    ...whenDefined('visibility', validVisibility(req.visibility)),
    ...whenDefined('purpose', req.purpose),
    ...whenDefined('sessionKind', sessionKind),
    ...whenDefined('appMode', resolveRequestedAppMode(req.appMode)),
    ...whenDefined('runLocation', runLocation),
    ...whenDefined('model', toModelInput(req.model)),
  };
}

function validVisibility(value: string | undefined): 'visible' | 'hidden' | undefined {
  return value === 'visible' || value === 'hidden' ? value : undefined;
}

function resolveRequestedAppMode(value: string | undefined): 'work' | 'coding' | undefined {
  if (value === undefined) return undefined;
  return value === 'work' ? 'work' : 'coding';
}

function toModelInput(
  model: CreateSessionReq['model'],
): DomainSessionCreateInput['model'] | undefined {
  if (!model) return undefined;
  return {
    ...whenDefined('providerId', model.providerId),
    ...whenDefined('modelId', model.modelId),
    ...whenDefined('variant', model.variant ?? undefined),
    ...whenDefined('reasoning', model.reasoning ?? undefined),
    ...whenDefined('contextLimit', model.contextLimit ?? undefined),
    ...(model.thinking?.effort == null ? {} : { thinking: { effort: model.thinking.effort } }),
  };
}

function whenDefined<Key extends string, Value>(
  key: Key,
  value: Value | undefined,
): Partial<Record<Key, Value>> {
  return value === undefined ? {} : ({ [key]: value } as Record<Key, Value>);
}

function fromDesktopSessionKind(value: unknown): SessionKind | undefined {
  if (typeof value === 'string' && SESSION_KINDS.some((kind) => kind === value)) {
    return value as SessionKind;
  }
  if (value === DesktopSessionKind.Unknown) return 'unknown';
  if (value === DesktopSessionKind.Conversation) return 'conversation';
  if (value === DesktopSessionKind.Task) return 'task';
  if (value === DesktopSessionKind.Peek) return 'peek';
  if (value === DesktopSessionKind.Channel) return 'channel';
  if (value === DesktopSessionKind.Cron) return 'cron';
  return undefined;
}

function toApplicationError(error: unknown): Error {
  if (error instanceof AppError) return error;
  if (error instanceof LocalModelProviderError || error instanceof AgentModelSelectionError) {
    return new AppError(400, 'VALIDATION_ERROR', error.message);
  }
  if (error instanceof AgentServiceError) {
    return new AppError(error.status, error.code, error.message);
  }
  if (error instanceof SessionServiceError) {
    const mapping = lifecycleFailureMapping(error.reason);
    return new AppError(mapping.status, error.detailCode ?? mapping.key, error.message);
  }
  if (error instanceof LocalRunLocationError) {
    return new AppError(400, error.code, error.message);
  }
  return error instanceof Error ? error : new Error(String(error));
}

const LIFECYCLE_FAILURES: Readonly<
  Record<
    SessionServiceError['reason'],
    {
      readonly status: number;
      readonly key: string;
    }
  >
> = {
  'agent-not-found': { status: 404, key: 'AGENT_NOT_FOUND' },
  'workspace-required': { status: 400, key: 'WORKSPACE_REQUIRED' },
  'parent-not-found': { status: 404, key: 'SESSION_PARENT_NOT_FOUND' },
  'invalid-session-kind': { status: 400, key: 'INVALID_SESSION_KIND' },
  'parent-required': { status: 400, key: 'SESSION_PARENT_REQUIRED' },
  'session-not-found': { status: 404, key: 'SESSION_NOT_FOUND' },
  'session-busy': { status: 409, key: 'SESSION_BUSY' },
  'maintenance-lease-lost': { status: 409, key: 'SESSION_MAINTENANCE_LEASE_LOST' },
  'content-policy-rejected': { status: 422, key: 'CONTENT_POLICY_VIOLATION' },
  'runtime-unsupported': { status: 409, key: 'OPENCODE_MUTATION_UNAVAILABLE' },
  'session-id-conflict': { status: 409, key: 'SESSION_ID_CONFLICT' },
  'memory-recall-locked': { status: 409, key: 'MEMORY_RECALL_LOCKED' },
  'run-location-invalid': { status: 400, key: 'RUN_LOCATION_INVALID' },
  'task-agent-capture-unavailable': { status: 503, key: 'TASK_AGENT_CAPTURE_UNAVAILABLE' },
};

function lifecycleFailureMapping(reason: SessionServiceError['reason']): {
  readonly status: number;
  readonly key: string;
} {
  return LIFECYCLE_FAILURES[reason];
}
