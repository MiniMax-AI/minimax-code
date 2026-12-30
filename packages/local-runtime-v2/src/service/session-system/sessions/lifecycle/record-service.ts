import type { AgentShellCapture } from '../../../agent-shell/index.js';
import { randomUUID } from 'node:crypto';
import {
  hasConversationTaskModelSelection,
  type ConversationModelSelection,
  type ConversationPluginAgentDefinition,
  type ConversationTaskModelSelection,
  type ConversationTaskToolEntry,
} from '@mavis/conversation-contract';

import type {
  SessionKind,
  SessionAgentDefinitionBackfill,
  SessionPage,
  SessionRecord,
  SessionModelSnapshot,
  SessionTitleExpectation,
  SessionTaskAgentBindingBackfill,
} from '../repo/contract.js';
import {
  isCurrentSessionAgentDefinition,
  withCurrentSessionAgentDefinitionProject,
  type FrozenAgentExecutionDefinition,
  type LegacyFrozenAgentExecutionDefinition,
  type SessionAgentDefinition,
  type TaskSessionBinding,
} from '../repo/agent-binding.js';
import { isTaskSession } from '../repo/drizzle/normalization.js';
import {
  isAgentNotFoundError,
  reportDeletedAgentBackfillSkip,
  type SessionBackfillDiagnostics,
} from './backfill-diagnostics.js';

import { SessionServiceError } from '../errors.js';
import { normalizeAbsolutePath } from '../../shared/path-normalization.js';
import { isDefaultProjectWorkspace } from '../../shared/project-workspace.js';
import { decideToolCallMode, type SessionToolCallModePolicy } from '../support/tool-call-mode.js';
import type {
  SessionFactSink,
  SessionMutationFields,
  SessionMetadataCreateInput,
  SessionMetadataWriter,
} from './lifecycle-contract.js';
import {
  assertNativeMutation,
  assertPluginAgentTaskSession,
  assertTaskParent,
  createDefaultWorkspaceIdentity,
  errorMessage,
  internalDefaultWorkspaceIdentity,
  internalExplicitWorkspaceDir,
  resolveRequestedRunLocation,
  modelKey,
  nonEmpty,
  normalizeAppMode,
  normalizeSessionMutation,
  optionalModelVariant,
  sessionCaptureCandidate,
  sessionNotFound,
  taskAdvisorFor,
  taskMemoryPolicyFor,
  taskProjectWorkspaceFor,
  taskWorkspaceFor,
  toInternalMetadataCreateInput,
  toMetadataCreateInput,
  visibilityForInternalKind,
  visibilityForKind,
  whenPresent,
  type CapturedTaskAgentBinding,
  type CreateMetadataContext,
  type InternalMetadataContext,
  type InternalSessionCreateInput,
  type ResolvedCreateWorkspace,
  type ResolvedWorkspace,
  type SessionAppMode,
  type SessionCreateInput,
} from './record-service-fields.js';

export type {
  SessionAgentDefinitionBackfillSkip,
  SessionBackfillDiagnostics,
} from './backfill-diagnostics.js';
export type {
  SessionCommittedFact,
  SessionFactSink,
  SessionMetadataCreateInput,
  SessionMetadataWriter,
} from './lifecycle-contract.js';
export type {
  CapturedTaskAgentBinding,
  CreateMetadataContext,
  InternalMetadataContext,
  InternalSessionCreateInput,
  ResolvedCreateWorkspace,
  ResolvedWorkspace,
  SessionCreateInput,
} from './record-service-fields.js';

export interface SessionInternalCreationCapability {
  createInternalSession(input: InternalSessionCreateInput): Promise<SessionRecord>;
}

export interface SessionRootCreationCapability {
  createRootSession(input: {
    readonly agentName: string;
    readonly workspaceDir?: string;
    readonly isDefaultWorkspace?: boolean;
  }): Promise<SessionRecord>;
}

export interface SessionRecordServiceDeps {
  readonly sessions: {
    get(sessionId: string): Promise<SessionRecord | undefined>;
    listPage?(options?: {
      readonly cursor?: string;
      readonly limit?: number;
    }): Promise<SessionPage>;
  };
  /**
   * The only persistence path for binding backfill on an existing Session.
   * It stays narrow so Turn and Fork owners cannot manufacture a frozen
   * definition from an incomplete pre-ready view.
   */
  readonly agentBindings?: {
    getSessionAgentDefinition(sessionId: string): Promise<SessionAgentDefinition | undefined>;
    backfillSessionAgentDefinitionIfAbsent(
      sessionId: string,
      backfill: SessionAgentDefinitionBackfill,
    ): Promise<SessionAgentDefinition>;
    replaceSessionAgentDefinitionIfLegacy(
      sessionId: string,
      next: SessionAgentDefinitionBackfill,
    ): Promise<SessionAgentDefinition>;
    getTaskAgentBinding(sessionId: string): Promise<TaskSessionBinding | undefined>;
    backfillTaskAgentBindingIfAbsent(
      sessionId: string,
      backfill: SessionTaskAgentBindingBackfill,
    ): Promise<TaskSessionBinding>;
  };
  readonly metadata: SessionMetadataWriter;
  /** Model-only admission for ordinary explicit selections, before record persistence. */
  readonly resolveRequestedModel?: (
    model: ConversationModelSelection,
  ) => ConversationModelSelection;
  readonly agents: {
    getDefaults(agentName: string): Promise<{ readonly defaultWorkspaceDir?: string } | undefined>;
  };
  readonly agentSurfaces?: { hidesRootSessions(agentName: string): Promise<boolean> };
  readonly runLocation: {
    /**
     * `workspaceDirImplicit` marks `workspaceDir` as a default the caller never
     * named, so an existing worktree is matched against its own repository.
     */
    resolve(
      input: unknown,
      workspaceDir: string,
      options?: { readonly workspaceDirImplicit?: boolean },
    ): Promise<SessionRecord['runLocation']>;
  };
  readonly titlePolicy: { blocks(title: string, session: SessionRecord): Promise<boolean> };
  readonly artifacts?: {
    initialize(sessionId: string): Promise<void>;
    delete(sessionId: string): Promise<void>;
  };
  readonly facts: SessionFactSink;
  readonly workspace?: { initialize(workspaceDir: string): Promise<void> };
  /** Mode written to Sessions that do not copy a source's history; absent writes nothing. */
  readonly toolCallMode?: SessionToolCallModePolicy;
  /**
   * Optional best-effort diagnostic sink for the startup full-Session-definition
   * backfill. Missing or test-only compositions may omit it; production wires
   * the existing runtime `logger` + `reportFailure` here.
   */
  readonly backfillDiagnostics?: SessionBackfillDiagnostics;
  /** Runtime-owned default Project directory used only when creating Root Sessions. */
  readonly defaultWorkspaceDir?: () => string;
  /** Current Agent-private fallback directory used only when creating Root Sessions. */
  readonly agentInternalWorkspaceDir?: (agentName: string) => string;
  readonly sessionDefaultWorkspaceDir?: (sessionId: string) => string;
  readonly makeSessionId?: () => string;
  /** Required by production creation paths so a Task is inserted already frozen. */
  readonly taskAgentBindingCapture?: {
    capture(input: {
      readonly agentName: string;
      readonly session?: SessionRecord;
      readonly parent?: SessionRecord;
      readonly appMode?: SessionRecord['appMode'];
      readonly taskModelSelection?: ConversationTaskModelSelection;
      readonly taskToolEntry?: ConversationTaskToolEntry;
      readonly requestedModel?: ConversationModelSelection;
      readonly parentModel?: FrozenAgentExecutionDefinition['model'];
      readonly pluginAgent?: ConversationPluginAgentDefinition;
    }): Promise<CapturedTaskAgentBinding>;
    captureSessionDefinition(input: {
      readonly agentName: string;
      readonly session?: SessionRecord;
      readonly parent?: SessionRecord;
      readonly appMode?: SessionRecord['appMode'];
      readonly legacyDefinition?: LegacyFrozenAgentExecutionDefinition;
    }): Promise<SessionAgentDefinitionBackfill>;
    captureFrozenDefinition(input: {
      readonly agentName: string;
      readonly parent: SessionRecord;
      readonly appMode?: SessionRecord['appMode'];
    }): Promise<SessionTaskAgentBindingBackfill>;
  };
}

const RUNTIME_SESSION_ID_PATTERN = /^mvs_[0-9a-f]{32}$/u;

/** The identity Runtime gives every Session it creates without a creator-supplied one. */
export function createRuntimeSessionId(): string {
  return `mvs_${randomUUID().replaceAll('-', '')}`;
}

/** Whether a creator-reserved Session identity has the shape {@link createRuntimeSessionId} returns. */
export function isRuntimeSessionId(value: string): boolean {
  return RUNTIME_SESSION_ID_PATTERN.test(value);
}

export class SessionRecordService
  implements SessionRootCreationCapability, SessionInternalCreationCapability
{
  private captureAgentShell?: (parent?: string | null) => Promise<AgentShellCapture>;

  bindAgentShellCapture(capture: (parent?: string | null) => Promise<AgentShellCapture>): void {
    this.captureAgentShell = capture;
  }

  private readonly makeSessionId: () => string;
  private taskAgentBindingCapture: SessionRecordServiceDeps['taskAgentBindingCapture'];

  constructor(private readonly deps: SessionRecordServiceDeps) {
    this.makeSessionId = deps.makeSessionId ?? createRuntimeSessionId;
    this.taskAgentBindingCapture = deps.taskAgentBindingCapture;
  }

  /** Bound by production composition only after Agent and ModelSystem are ready. */
  bindTaskAgentBindingCapture(
    capture: NonNullable<SessionRecordServiceDeps['taskAgentBindingCapture']>,
  ): void {
    this.taskAgentBindingCapture = capture;
  }

  isTaskSession(session: SessionRecord): boolean {
    return isTaskSession(session);
  }

  /**
   * Read gate for frozen Task execution. A missing or V1 definition is upgraded
   * before execution; ordinary Sessions always read the live Agent definition.
   */
  async ensureSessionAgentDefinition(
    sessionId: string,
  ): Promise<SessionAgentDefinition | undefined> {
    const session = await this.requireSession(sessionId);
    if (!isTaskSession(session)) return undefined;
    const bindings = this.requireSessionAgentBindings();
    const existing = await bindings.getSessionAgentDefinition(sessionId);
    if (existing && isCurrentSessionAgentDefinition(existing.definition)) return existing;
    const legacyDefinition =
      existing && !isCurrentSessionAgentDefinition(existing.definition)
        ? existing.definition
        : undefined;

    const parent = await this.resolveParent(session.parentSessionId);
    const backfill = await this.captureHistoricalSessionAgentDefinition({
      agentName: session.agentName,
      session,
      parent,
      appMode: session.appMode,
      ...(legacyDefinition ? { legacyDefinition } : {}),
    });
    if (existing) {
      return bindings.replaceSessionAgentDefinitionIfLegacy(sessionId, backfill);
    }
    return bindings.backfillSessionAgentDefinitionIfAbsent(sessionId, backfill);
  }

  /** Reads historical routing identity without creating or upgrading a definition. */
  async readSessionAgentRouting(sessionId: string): Promise<
    | {
        readonly session: SessionRecord;
        readonly definition?: SessionAgentDefinition;
      }
    | undefined
  > {
    const session = await this.deps.sessions.get(sessionId);
    if (!session) return undefined;
    const definition = await this.deps.agentBindings?.getSessionAgentDefinition(sessionId);
    return { session, ...(definition ? { definition } : {}) };
  }

  /** Startup gate: complete/upgrade historical rows before inbound Turn admission. */
  async backfillAllSessionAgentDefinitions(): Promise<void> {
    const sessions = this.deps.sessions;
    if (!sessions.listPage) {
      throw new SessionServiceError(
        'task-agent-capture-unavailable',
        'Session Agent definition enumeration is unavailable',
      );
    }
    let cursor: string | undefined;
    do {
      const page = await sessions.listPage({ ...(cursor ? { cursor } : {}), limit: 100 });
      for (const session of page.sessions) {
        await this.backfillSessionAgentDefinitionForStartup(session);
      }
      cursor = page.nextCursor;
      if (!page.hasMore) return;
    } while (cursor);
  }

  private async backfillSessionAgentDefinitionForStartup(session: SessionRecord): Promise<void> {
    if (!isTaskSession(session)) return;
    try {
      await this.ensureSessionAgentDefinition(session.sessionId);
    } catch (error) {
      // Startup backfill sweep tolerates a deleted historical Agent so one dead
      // reference does not stop the runtime from reaching `ready()`. Explicit
      // Session reopen still fails closed through ensureSessionAgentDefinition.
      if (!isAgentNotFoundError(error)) throw error;
      reportDeletedAgentBackfillSkip(session, this.deps.backfillDiagnostics);
    }
  }

  /** Backfills only the frozen definition of a historical Task, once. */
  async ensureTaskAgentBinding(sessionId: string): Promise<TaskSessionBinding> {
    const bindings = this.deps.agentBindings;
    if (!bindings) {
      throw new SessionServiceError(
        'task-agent-capture-unavailable',
        'Task Session Agent binding persistence is unavailable',
      );
    }
    const existing = await bindings.getTaskAgentBinding(sessionId);
    if (existing) return existing;

    const session = await this.requireSession(sessionId);
    if (!isTaskSession(session)) {
      throw new SessionServiceError(
        'invalid-session-kind',
        'Task Agent binding requires a Task Session',
      );
    }

    const parent = await this.resolveParent(session.parentSessionId);
    if (!parent) {
      throw new SessionServiceError('parent-required', 'task Session requires a parent Session');
    }
    const backfill = await this.captureHistoricalTaskAgentBinding({
      agentName: session.agentName,
      parent,
      appMode: session.appMode,
    });
    return bindings.backfillTaskAgentBindingIfAbsent(sessionId, backfill);
  }

  async createSession(input: SessionCreateInput): Promise<SessionRecord> {
    const context = await this.prepareSessionCreate(input);
    return this.createRecord(toMetadataCreateInput(context));
  }

  async createInternalSession(input: InternalSessionCreateInput): Promise<SessionRecord> {
    const context = await this.prepareInternalSessionCreate(input);
    return this.createRecord(toInternalMetadataCreateInput(context));
  }

  private resolveCreateModel(input: SessionCreateInput): SessionCreateInput {
    if (input.sessionKind === 'task' || !input.model) return input;
    if (!this.deps.resolveRequestedModel)
      throw new Error('Session model resolution is unavailable');
    return { ...input, model: this.deps.resolveRequestedModel(input.model) };
  }

  private async prepareSessionCreate(
    requested: SessionCreateInput,
  ): Promise<CreateMetadataContext> {
    const sessionId = requested.sessionId ?? this.makeSessionId();
    const agent = await this.requireAgentDefaults(requested.agentName);
    const parent = await this.resolveParent(requested.parentSessionId);
    const input = this.resolveCreateModel(requested);
    const sessionKind = input.sessionKind ?? 'conversation';
    assertTaskParent(sessionKind, parent);
    const explicitWorkspaceDir = nonEmpty(input.workspaceDir);
    const workspace = await this.resolveCreateWorkspace({
      sessionId,
      sessionKind,
      parent,
      explicitWorkspaceDir,
      agent,
    });
    const appMode = normalizeAppMode(input.appMode ?? parent?.appMode);
    const runLocation = await this.resolveCreateRunLocation(
      input.runLocation,
      appMode,
      workspace,
      explicitWorkspaceDir,
    );
    const isDefaultWorkspace = createDefaultWorkspaceIdentity({
      taskWorkspace: workspace.taskWorkspace,
      parent,
      runLocation,
      explicitWorkspaceDir,
      requested: input.isDefaultWorkspace,
      preserveRequested: input.preserveDefaultWorkspaceIdentity === true,
    });
    const taskCapture = await this.captureSessionAgentDefinition({
      agentName: input.agentName,
      ...(input.model ? { requestedModel: input.model } : {}),
      session: sessionCaptureCandidate({
        sessionId,
        agentName: input.agentName,
        workspaceDir: workspace.taskWorkspace ?? runLocation?.resolvedDir ?? workspace.workspaceDir,
        isDefaultWorkspace,
        sessionType: 'branch',
        sessionKind,
        parentSessionId: input.parentSessionId ?? null,
        visibility:
          visibilityForKind(sessionKind, input.visibility, parent?.visibility) ?? 'visible',
        appMode,
        effectiveModel: modelKey(input.model?.providerId, input.model?.modelId),
        effectiveModelVariant: optionalModelVariant(input.model?.variant),
        effectiveModelContextWindow: input.effectiveModelContextWindow,
        effectiveModelMaxOutputTokens: input.effectiveModelMaxOutputTokens,
      }),
      parent,
      appMode,
    });
    const projectWorkspaceDir = taskProjectWorkspaceFor(
      sessionKind,
      parent,
      input.projectWorkspaceDir,
    );
    return {
      input,
      sessionId,
      requestedWorkspaceDir: workspace.workspaceDir,
      appMode,
      runLocation,
      ...whenPresent('projectWorkspaceDir', projectWorkspaceDir),
      taskWorkspace: workspace.taskWorkspace,
      isDefaultWorkspace,
      parentVisibility: parent?.visibility,
      taskMemoryPolicy: taskMemoryPolicyFor(sessionKind, parent),
      taskAdvisor: taskAdvisorFor(sessionKind, parent),
      taskCapture,
    };
  }

  private async prepareInternalSessionCreate(
    requested: InternalSessionCreateInput,
  ): Promise<InternalMetadataContext> {
    const sessionId = this.makeSessionId();
    const agent = await this.requireAgentDefaults(requested.agentName);
    const parent = await this.resolveParent(requested.parentSessionId);
    const sessionKind = requested.sessionKind ?? 'conversation';
    assertTaskParent(sessionKind, parent);
    const taskWorkspace = taskWorkspaceFor(sessionKind, parent);
    const explicitWorkspaceDir = taskWorkspace ?? internalExplicitWorkspaceDir(requested);
    const workspace = await this.resolveCreateWorkspace({
      sessionId,
      sessionKind,
      parent,
      explicitWorkspaceDir,
      agent,
    });
    const runLocation = await resolveRequestedRunLocation(
      requested,
      workspace.workspaceDir,
      (r, dir) => this.resolveRunLocation(r, dir, explicitWorkspaceDir === undefined),
    );
    const input = { ...requested, ...whenPresent('runLocation', runLocation) };
    const appMode = input.appMode ?? parent?.appMode;
    const sessionType = input.sessionType ?? 'branch';
    const isDefaultWorkspace =
      taskWorkspace !== undefined
        ? parent?.isDefaultWorkspace === true
        : internalDefaultWorkspaceIdentity(input, workspace.implicitDefaultWorkspace);
    const workspaceDir = taskWorkspace ?? input.runLocation?.resolvedDir ?? workspace.workspaceDir;
    const definition = await this.prepareInternalAgentDefinition({
      input,
      sessionId,
      parent,
      sessionKind,
      sessionType,
      workspaceDir,
      isDefaultWorkspace,
      appMode,
      taskModelSelection: input.taskModelSelection,
    });
    return {
      input,
      sessionId,
      parent,
      sessionKind,
      taskWorkspace,
      workspace,
      taskMemoryPolicy: taskMemoryPolicyFor(sessionKind, parent),
      taskAdvisor: taskAdvisorFor(sessionKind, parent),
      ...whenPresent('projectWorkspaceDir', taskProjectWorkspaceFor(sessionKind, parent)),
      workspaceDir,
      isDefaultWorkspace,
      ...definition,
    };
  }

  private async prepareInternalAgentDefinition(input: {
    readonly input: InternalSessionCreateInput;
    readonly sessionId: string;
    readonly parent: SessionRecord | undefined;
    readonly sessionKind: SessionKind;
    readonly sessionType: 'root' | 'branch';
    readonly workspaceDir: string;
    readonly isDefaultWorkspace: boolean;
    readonly appMode: SessionAppMode | undefined;
    readonly taskModelSelection?: ConversationTaskModelSelection;
  }): Promise<Pick<InternalMetadataContext, 'taskCapture' | 'forkedAgentDefinition'>> {
    const session = sessionCaptureCandidate({
      sessionId: input.sessionId,
      agentName: input.input.agentName,
      workspaceDir: input.workspaceDir,
      isDefaultWorkspace: input.isDefaultWorkspace,
      sessionType: input.sessionType,
      sessionKind: input.sessionKind,
      parentSessionId: input.input.parentSessionId ?? null,
      visibility:
        visibilityForInternalKind(
          input.sessionKind,
          input.input.visibility,
          input.parent?.visibility,
        ) ?? 'visible',
      appMode: input.appMode,
      effectiveModel: input.input.effectiveModel,
      effectiveModelVariant: input.input.effectiveModelVariant,
      effectiveModelThinking: input.input.effectiveModelThinking,
      effectiveModelContextWindow: input.input.effectiveModelContextWindow,
      effectiveModelMaxOutputTokens: input.input.effectiveModelMaxOutputTokens,
    });
    if (input.input.forkedAgentDefinition && isTaskSession(session)) {
      return {
        taskCapture: undefined,
        forkedAgentDefinition: withCurrentSessionAgentDefinitionProject(
          input.input.forkedAgentDefinition,
          {
            workspaceDir: input.workspaceDir,
            isDefaultWorkspace: input.isDefaultWorkspace,
          },
        ),
      };
    }
    return {
      forkedAgentDefinition: undefined,
      taskCapture: await this.captureSessionAgentDefinition({
        agentName: input.input.agentName,
        session,
        parent: input.parent,
        appMode: input.appMode,
        ...(hasConversationTaskModelSelection(input.taskModelSelection)
          ? { taskModelSelection: input.taskModelSelection }
          : {}),
        ...(input.input.taskToolEntry ? { taskToolEntry: input.input.taskToolEntry } : {}),
        pluginAgent: input.input.pluginAgentDefinition,
      }),
    };
  }

  private async resolveCreateWorkspace(input: {
    readonly sessionId: string;
    readonly sessionKind: SessionKind;
    readonly parent: SessionRecord | undefined;
    readonly explicitWorkspaceDir: string | undefined;
    readonly agent: { readonly defaultWorkspaceDir?: string };
  }): Promise<ResolvedCreateWorkspace> {
    const taskWorkspace = taskWorkspaceFor(input.sessionKind, input.parent);
    if (taskWorkspace) {
      return {
        workspaceDir: taskWorkspace,
        implicitDefaultWorkspace: input.parent?.isDefaultWorkspace === true,
        taskWorkspace,
      };
    }
    const workspace = await this.resolveWorkspace(
      input.sessionId,
      input.explicitWorkspaceDir,
      input.agent,
    );
    return { ...workspace, taskWorkspace };
  }

  private async resolveCreateRunLocation(
    requested: unknown,
    appMode: SessionAppMode,
    workspace: { readonly workspaceDir: string; readonly taskWorkspace?: unknown },
    explicitWorkspaceDir: string | undefined,
  ): Promise<SessionRecord['runLocation']> {
    if (!requested || appMode !== 'coding') return undefined;
    const implicit = explicitWorkspaceDir === undefined && workspace.taskWorkspace === undefined;
    return this.resolveRunLocation(requested, workspace.workspaceDir, implicit);
  }

  async createRootSession(input: {
    readonly agentName: string;
    readonly workspaceDir?: string;
    readonly isDefaultWorkspace?: boolean;
  }): Promise<SessionRecord> {
    const sessionId = this.makeSessionId();
    const explicitWorkspaceDir = nonEmpty(input.workspaceDir);
    const agent = explicitWorkspaceDir ? {} : await this.requireAgentDefaults(input.agentName);
    const workspace = await this.resolveWorkspace(sessionId, explicitWorkspaceDir, agent);
    const isDefaultWorkspace = this.rootWorkspaceIdentity({
      agentName: input.agentName,
      sessionId,
      requested: input.isDefaultWorkspace,
      workspace,
    });
    const hidden = await this.deps.agentSurfaces?.hidesRootSessions(input.agentName);
    return this.createRecord({
      sessionId,
      agentName: input.agentName,
      workspaceDir: workspace.workspaceDir,
      isDefaultWorkspace,
      sessionType: 'root',
      sessionKind: 'conversation',
      title: 'Main',
      visibility: hidden ? 'hidden' : 'visible',
      titleSource: 'auto',
      parentSessionId: null,
      origin: 'root-repair',
    });
  }

  /**
   * The folder a new Session of this Agent gets without a Project, keyed by the given Session:
   * the Agent's configured default directory, else that Session's own runtime directory.
   */
  async resolveNoProjectWorkspaceDir(
    session: Pick<SessionRecord, 'sessionId' | 'agentName'>,
  ): Promise<string> {
    const agent = await this.requireAgentDefaults(session.agentName);
    return (await this.resolveWorkspace(session.sessionId, undefined, agent)).workspaceDir;
  }

  private async resolveWorkspace(
    sessionId: string,
    explicitWorkspaceDir: string | undefined,
    agent: { readonly defaultWorkspaceDir?: string },
  ): Promise<ResolvedWorkspace> {
    if (explicitWorkspaceDir) {
      if (this.isRuntimeDefaultWorkspace(explicitWorkspaceDir)) {
        await this.deps.workspace?.initialize(explicitWorkspaceDir);
      }
      return { workspaceDir: explicitWorkspaceDir, implicitDefaultWorkspace: false };
    }
    const agentDefaultWorkspaceDir = nonEmpty(agent.defaultWorkspaceDir);
    if (agentDefaultWorkspaceDir) {
      if (this.isRuntimeDefaultWorkspace(agentDefaultWorkspaceDir)) {
        await this.deps.workspace?.initialize(agentDefaultWorkspaceDir);
      }
      return {
        workspaceDir: agentDefaultWorkspaceDir,
        implicitDefaultWorkspace: true,
        agentDefaultWorkspaceDir,
      };
    }
    const sessionDefaultWorkspaceDir = nonEmpty(this.deps.sessionDefaultWorkspaceDir?.(sessionId));
    if (!sessionDefaultWorkspaceDir) {
      throw new SessionServiceError(
        'workspace-required',
        'Session workspace directory is required',
      );
    }
    await this.deps.workspace?.initialize(sessionDefaultWorkspaceDir);
    return { workspaceDir: sessionDefaultWorkspaceDir, implicitDefaultWorkspace: true };
  }

  private isRuntimeDefaultWorkspace(workspaceDir: string): boolean {
    const runtimeDefault = normalizeAbsolutePath(this.deps.defaultWorkspaceDir?.());
    return runtimeDefault !== undefined && normalizeAbsolutePath(workspaceDir) === runtimeDefault;
  }

  private rootWorkspaceIdentity(input: {
    readonly agentName: string;
    readonly sessionId: string;
    readonly requested: boolean | undefined;
    readonly workspace: ResolvedWorkspace;
  }): boolean {
    if (input.requested !== undefined) return input.requested;
    if (input.workspace.agentDefaultWorkspaceDir === undefined) {
      return input.workspace.implicitDefaultWorkspace;
    }
    return isDefaultProjectWorkspace({
      sessionId: input.sessionId,
      workspaceDir: input.workspace.workspaceDir,
      defaultWorkspaceDir: this.deps.defaultWorkspaceDir?.(),
      sessionDefaultWorkspaceDir: this.deps.sessionDefaultWorkspaceDir?.(input.sessionId),
      agentInternalWorkspaceDir: this.deps.agentInternalWorkspaceDir?.(input.agentName),
      agentName: input.agentName,
    });
  }

  private async captureSessionAgentDefinition(input: {
    readonly agentName: string;
    readonly session: SessionRecord;
    readonly parent: SessionRecord | undefined;
    readonly appMode?: SessionRecord['appMode'];
    readonly taskModelSelection?: ConversationTaskModelSelection;
    readonly taskToolEntry?: ConversationTaskToolEntry;
    readonly requestedModel?: ConversationModelSelection;
    readonly pluginAgent?: ConversationPluginAgentDefinition;
  }): Promise<CapturedTaskAgentBinding | undefined> {
    assertPluginAgentTaskSession(input.session, input.pluginAgent);
    if (!isTaskSession(input.session)) return undefined;
    const capture = this.taskAgentBindingCapture;
    if (!capture) {
      throw new SessionServiceError(
        'task-agent-capture-unavailable',
        'Session Agent definition capture is unavailable',
      );
    }
    const parentDefinition = input.parent
      ? await this.deps.agentBindings?.getSessionAgentDefinition(input.parent.sessionId)
      : undefined;
    const parentModel =
      parentDefinition?.definition.definitionVersion === 2
        ? parentDefinition.definition.model
        : undefined;
    return capture.capture({
      agentName: input.agentName,
      session: input.session,
      ...optionalTaskCaptureFields(input, parentModel),
      pluginAgent: input.pluginAgent,
    });
  }

  private async captureHistoricalTaskAgentBinding(input: {
    readonly agentName: string;
    readonly parent: SessionRecord;
    readonly appMode?: SessionRecord['appMode'];
  }): Promise<SessionTaskAgentBindingBackfill> {
    const capture = this.taskAgentBindingCapture;
    if (!capture) {
      throw new SessionServiceError(
        'task-agent-capture-unavailable',
        'Task Agent binding capture is unavailable',
      );
    }
    return capture.captureFrozenDefinition({
      agentName: input.agentName,
      parent: input.parent,
      ...(input.appMode ? { appMode: input.appMode } : {}),
    });
  }

  private requireSessionAgentBindings(): NonNullable<SessionRecordServiceDeps['agentBindings']> {
    const bindings = this.deps.agentBindings;
    if (!bindings) {
      throw new SessionServiceError(
        'task-agent-capture-unavailable',
        'Session Agent definition persistence is unavailable',
      );
    }
    return bindings;
  }

  private async captureHistoricalSessionAgentDefinition(input: {
    readonly agentName: string;
    readonly session: SessionRecord;
    readonly parent: SessionRecord | undefined;
    readonly appMode?: SessionRecord['appMode'];
    readonly legacyDefinition?: LegacyFrozenAgentExecutionDefinition;
  }): Promise<SessionAgentDefinitionBackfill> {
    const capture = this.taskAgentBindingCapture;
    if (!capture) {
      throw new SessionServiceError(
        'task-agent-capture-unavailable',
        'Session Agent definition capture is unavailable',
      );
    }
    return capture.captureSessionDefinition({
      agentName: input.agentName,
      session: input.session,
      ...(input.parent ? { parent: input.parent } : {}),
      ...(input.appMode ? { appMode: input.appMode } : {}),
      ...(input.legacyDefinition ? { legacyDefinition: input.legacyDefinition } : {}),
    });
  }

  private async requireAgentDefaults(
    agentName: string,
  ): Promise<{ readonly defaultWorkspaceDir?: string }> {
    const agent = await this.deps.agents.getDefaults(agentName);
    if (agent) return agent;
    throw new SessionServiceError('agent-not-found', `Agent not found: ${agentName}`);
  }

  async mutateSession(
    sessionId: string,
    fields: SessionMutationFields,
    expectedModel?: SessionModelSnapshot,
    expectedTitle?: SessionTitleExpectation & { readonly signal?: AbortSignal },
  ): Promise<SessionRecord> {
    const signal = expectedTitle?.signal;
    signal?.throwIfAborted();
    const current = await this.requireSession(sessionId);
    signal?.throwIfAborted();
    assertNativeMutation(current);
    if (
      fields.title !== undefined &&
      fields.title !== null &&
      (await this.deps.titlePolicy.blocks(fields.title, current))
    ) {
      throw new SessionServiceError('content-policy-rejected', 'Content validation failed');
    }
    const normalizedFields = normalizeSessionMutation(current, fields);
    // Policy checks may involve remote I/O. Revocation must be checked at the
    // durable write boundary, not only before starting that request.
    signal?.throwIfAborted();
    if (Object.keys(normalizedFields).length === 0) return current;
    const updated = await this.deps.metadata.update(
      sessionId,
      normalizedFields,
      expectedModel,
      expectedTitle,
    );
    if (!updated) throw sessionNotFound(sessionId);
    if (
      Object.hasOwn(normalizedFields, 'visibility') &&
      (current.visibility ?? 'visible') !== (updated.visibility ?? 'visible')
    ) {
      this.deps.facts.handle({ kind: 'visibility-updated', session: updated });
    }
    return updated;
  }

  deleteSessionRecord(sessionId: string): Promise<void> {
    return this.deps.metadata.delete(sessionId);
  }

  async discardCreatedSession(sessionId: string): Promise<void> {
    const failures = await this.cleanupCreatedSession(sessionId);
    if (failures.length > 0) {
      throw new AggregateError(failures, `Transient Session cleanup failed: ${sessionId}`);
    }
    this.deps.facts.handle({ kind: 'deleted', sessionId });
  }

  async requireSession(sessionId: string): Promise<SessionRecord> {
    const session = await this.deps.sessions.get(sessionId);
    if (!session) throw sessionNotFound(sessionId);
    return session;
  }

  private async createRecord(input: SessionMetadataCreateInput): Promise<SessionRecord> {
    const capture = await this.captureAgentShell?.(input.parentSessionId);
    const toolCallMode = decideToolCallMode(this.deps.toolCallMode, input.toolCallMode);
    const created = await this.deps.metadata.create({
      ...input,
      ...(capture?.agentShell ? { agentShell: capture.agentShell } : {}),
      ...(capture?.agentShellPreference
        ? { agentShellPreference: capture.agentShellPreference }
        : {}),
      ...toolCallMode.fields,
    });
    try {
      await this.deps.artifacts?.initialize(created.sessionId);
    } catch (error) {
      await this.compensateCreate(created.sessionId, error);
    }
    this.deps.facts.handle({ kind: 'created', session: created });
    return toolCallMode.recorded(created);
  }

  private async compensateCreate(sessionId: string, original: unknown): Promise<never> {
    const failures = await this.cleanupCreatedSession(sessionId);
    if (failures.length > 0) {
      throw new AggregateError(
        [original, ...failures],
        `${errorMessage(original)}; Session create compensation failed`,
      );
    }
    throw original;
  }

  private async cleanupCreatedSession(sessionId: string): Promise<unknown[]> {
    try {
      await this.deps.artifacts?.delete(sessionId);
    } catch (error) {
      // Artifact deletion resolves its path from the Session row. Preserve the
      // row on failure so the whole compensation remains retryable.
      return [error];
    }
    try {
      await this.deps.metadata.delete(sessionId);
      return [];
    } catch (error) {
      return [error];
    }
  }

  private async resolveParent(
    parentSessionId: string | null | undefined,
  ): Promise<SessionRecord | undefined> {
    if (!parentSessionId) return undefined;
    const parent = await this.deps.sessions.get(parentSessionId);
    if (!parent)
      throw new SessionServiceError(
        'parent-not-found',
        `Parent Session not found: ${parentSessionId}`,
      );
    return parent;
  }

  private async resolveRunLocation(
    input: unknown,
    workspaceDir: string,
    workspaceDirImplicit = false,
  ): Promise<SessionRecord['runLocation']> {
    try {
      return await this.deps.runLocation.resolve(input, workspaceDir, { workspaceDirImplicit });
    } catch (error) {
      const code =
        error && typeof error === 'object' && typeof Reflect.get(error, 'code') === 'string'
          ? String(Reflect.get(error, 'code'))
          : undefined;
      throw new SessionServiceError('run-location-invalid', errorMessage(error), code);
    }
  }
}

/** Only the fields this creator actually supplied; capture never invents one. */
function optionalTaskCaptureFields(
  input: {
    readonly parent: SessionRecord | undefined;
    readonly appMode?: SessionRecord['appMode'];
    readonly taskModelSelection?: ConversationTaskModelSelection;
    readonly taskToolEntry?: ConversationTaskToolEntry;
    readonly requestedModel?: ConversationModelSelection;
  },
  parentModel: FrozenAgentExecutionDefinition['model'] | undefined,
) {
  return {
    ...(input.parent ? { parent: input.parent } : {}),
    ...(input.appMode ? { appMode: input.appMode } : {}),
    ...(parentModel?.parameterSnapshot ? { parentModel } : {}),
    ...(input.requestedModel ? { requestedModel: input.requestedModel } : {}),
    ...(hasConversationTaskModelSelection(input.taskModelSelection)
      ? { taskModelSelection: input.taskModelSelection }
      : {}),
    ...(input.taskToolEntry ? { taskToolEntry: input.taskToolEntry } : {}),
  };
}
