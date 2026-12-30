import type {
  ConversationModelSelection,
  ConversationModelThinkingSelection,
  ConversationPluginAgentDefinition,
  ConversationRunLocationRequest,
  ConversationTaskModelSelection,
  ConversationTaskToolEntry,
} from '@mavis/conversation-contract';

import type { SessionKind, SessionOrigin, SessionRecord } from '../repo/contract.js';
import { isTaskSession } from '../repo/drizzle/normalization.js';
import type {
  FrozenAgentExecutionDefinition,
  SessionAgentDefinitionCreate,
  TaskSessionBindingCreate,
  withCurrentSessionAgentDefinitionProject,
} from '../repo/agent-binding.js';
import { SessionServiceError } from '../errors.js';
import { applySessionMemoryPolicyPatch, effectiveSessionMemoryPolicy } from '../memory-policy.js';
import type {
  SessionMutationFields,
  SessionMetadataUpdateFields,
  SessionMetadataCreateInput,
} from './lifecycle-contract.js';

export type SessionAppMode = NonNullable<SessionRecord['appMode']>;

export type { SessionMetadataUpdateFields } from './lifecycle-contract.js';

function bunnyPlanAfterModelChange(current: SessionRecord, fields: SessionMutationFields) {
  if (!current.bunnyModelPlan || fields.bunnyModelPlan) return {};
  const modelFields = [
    'effectiveModel',
    'effectiveModelVariant',
    'effectiveModelThinking',
    'effectiveModelContextWindow',
  ] as const;
  const modelChanged = modelFields.some(
    (key) =>
      fields[key] !== undefined &&
      JSON.stringify(fields[key] ?? null) !== JSON.stringify(current[key] ?? null),
  );
  return modelChanged ? { bunnyModelPlan: { task: current.bunnyModelPlan.task } } : {};
}

function restoredSweptVisibilityFields(
  current: SessionRecord,
  fields: SessionMutationFields,
): Pick<SessionMetadataUpdateFields, 'visibility' | 'staleEmptyHidden'> {
  if (current.staleEmptyHidden !== true || fields.archived !== false) return {};
  return { visibility: fields.visibility ?? 'visible', staleEmptyHidden: undefined };
}

export function normalizeSessionMutation(
  current: SessionRecord,
  fields: SessionMutationFields,
): SessionMetadataUpdateFields {
  const { memoryPolicy, preserveBunnyModelPlan, ...rest } = fields;
  const normalized = {
    ...rest,
    ...restoredSweptVisibilityFields(current, fields),
    ...(preserveBunnyModelPlan ? {} : bunnyPlanAfterModelChange(current, fields)),
    ...(fields.title !== undefined ? { titleSource: fields.titleSource ?? 'manual' } : {}),
  };
  if (memoryPolicy === undefined) return normalized;
  const policy = effectiveSessionMemoryPolicy(current.memoryPolicy);
  if (
    policy.recallLocked &&
    memoryPolicy.recallEnabled !== undefined &&
    memoryPolicy.recallEnabled !== policy.recallEnabled
  ) {
    throw new SessionServiceError(
      'memory-recall-locked',
      'Memory recall cannot be changed after the conversation starts',
    );
  }
  return {
    ...normalized,
    memoryPolicy: applySessionMemoryPolicyPatch(current.memoryPolicy, memoryPolicy),
  };
}

function metadataSessionKind(input: {
  readonly sessionKind?: SessionKind;
  readonly parentSessionId?: string | null;
}): SessionKind {
  const requestedKind = input.sessionKind ?? 'conversation';
  if (requestedKind === 'unknown') {
    throw new SessionServiceError(
      'invalid-session-kind',
      `Unsupported Session kind: ${requestedKind}`,
    );
  }
  if ((requestedKind === 'task' || requestedKind === 'peek') && !input.parentSessionId) {
    throw new SessionServiceError(
      'parent-required',
      `${requestedKind} Session requires a parent Session`,
    );
  }
  return requestedKind;
}

export function assertTaskParent(
  sessionKind: SessionKind,
  parent: SessionRecord | undefined,
): void {
  if (sessionKind === 'task' && !parent) {
    throw new SessionServiceError('parent-required', 'task Session requires a parent Session');
  }
}

export function assertPluginAgentTaskSession(
  session: SessionRecord,
  pluginAgent: ConversationPluginAgentDefinition | undefined,
): void {
  if (pluginAgent && !isTaskSession(session)) {
    throw new SessionServiceError('invalid-session-kind', 'Plugin Agent requires a Task Session');
  }
}

export function taskWorkspaceFor(
  sessionKind: SessionKind,
  parent: SessionRecord | undefined,
): string | undefined {
  return sessionKind === 'task' ? parent?.workspaceDir : undefined;
}

/**
 * A Task keeps the registered Project its parent belongs to, so a sub Agent working in the
 * parent's sub directory still reads the Project root's instructions. A parent running in a
 * worktree reads them from the worktree root, which the child does not record; the child then
 * keeps reading its working directory alone. A Project the creator names wins.
 */
export function taskProjectWorkspaceFor(
  sessionKind: SessionKind,
  parent: SessionRecord | undefined,
  requested?: string,
): string | undefined {
  if (requested) return requested;
  if (sessionKind !== 'task' || !parent?.projectWorkspaceDir) return undefined;
  const location = parent.runLocation;
  if (location && location.mode !== 'current') return undefined;
  return parent.projectWorkspaceDir;
}

export function taskMemoryPolicyFor(
  sessionKind: SessionKind,
  parent: SessionRecord | undefined,
): SessionRecord['memoryPolicy'] | undefined {
  return sessionKind === 'task' ? effectiveSessionMemoryPolicy(parent?.memoryPolicy) : undefined;
}

/**
 * A Task carries its parent's advisor selection; an internal create that passes `advisor`
 * (Fork copies the source's) keeps that one instead. Whether the child may use the advisor
 * tool is decided per Turn by its own Agent definition, not here.
 */
export function taskAdvisorFor(
  sessionKind: SessionKind,
  parent: SessionRecord | undefined,
): NonNullable<SessionRecord['advisor']> | undefined {
  return sessionKind === 'task' ? (parent?.advisor ?? undefined) : undefined;
}

export function createDefaultWorkspaceIdentity(input: {
  readonly taskWorkspace?: string;
  readonly parent: SessionRecord | undefined;
  readonly runLocation: SessionRecord['runLocation'];
  readonly explicitWorkspaceDir: string | undefined;
  readonly requested: boolean | undefined;
  /** Trusted creators only: keep the requested identity for an owner-allocated directory. */
  readonly preserveRequested?: boolean;
}): boolean {
  if (input.taskWorkspace !== undefined) return input.parent?.isDefaultWorkspace === true;
  if (input.preserveRequested && input.requested !== undefined && !input.runLocation)
    return input.requested;
  if (input.runLocation || input.explicitWorkspaceDir) return false;
  return input.requested ?? true;
}

export function visibilityForKind(
  kind: SessionKind,
  requested: SessionRecord['visibility'],
  parent: SessionRecord['visibility'],
): SessionRecord['visibility'] {
  if (parent === 'hidden') return 'hidden';
  if (kind === 'task') return 'visible';
  if (kind === 'peek') return 'hidden';
  return requested;
}

export function visibilityForInternalKind(
  kind: SessionKind,
  requested: SessionRecord['visibility'],
  parent: SessionRecord['visibility'],
): SessionRecord['visibility'] {
  if (kind === 'task') return 'visible';
  if (kind === 'peek') return 'hidden';
  return requested ?? parent;
}

export function assertNativeMutation(session: SessionRecord): void {
  if (session.runtime !== 'pi-agent') {
    throw new SessionServiceError(
      'runtime-unsupported',
      'Legacy opencode Session mutation is unavailable',
    );
  }
}

export function sessionNotFound(sessionId: string): SessionServiceError {
  return new SessionServiceError('session-not-found', `Session not found: ${sessionId}`);
}

export function normalizeAppMode(value: unknown): SessionAppMode {
  return value === 'work' ? 'work' : 'coding';
}

function appModeFields(
  sessionType: SessionRecord['sessionType'],
  appMode: SessionAppMode | undefined,
): Partial<{ readonly appMode: SessionAppMode }> {
  return sessionType === 'branch' ? { appMode: appMode ?? 'coding' } : {};
}

export function modelKey(
  providerId: string | undefined,
  modelId: string | undefined,
): string | undefined {
  const provider = nonEmpty(providerId);
  const model = nonEmpty(modelId);
  return provider && model ? `${provider}/${model}` : undefined;
}

function modelFieldsFromDefinition(
  definition: FrozenAgentExecutionDefinition,
): Pick<
  SessionMetadataCreateInput,
  | 'effectiveModel'
  | 'effectiveModelVariant'
  | 'effectiveModelThinking'
  | 'effectiveModelContextWindow'
  | 'effectiveModelMaxOutputTokens'
> {
  return {
    effectiveModel: `${definition.model.providerId}/${definition.model.modelId}`,
    ...whenDefined('effectiveModelVariant', definition.model.variant),
    ...whenDefined('effectiveModelThinking', definition.model.thinking),
    ...whenDefined('effectiveModelContextWindow', definition.model.contextWindow),
    ...whenDefined('effectiveModelMaxOutputTokens', definition.model.maxOutputTokens),
  };
}

export function internalExplicitWorkspaceDir(input: {
  readonly workspaceDir?: string;
  readonly runLocation?: SessionRecord['runLocation'];
}): string | undefined {
  if (input.workspaceDir !== undefined && !nonEmpty(input.workspaceDir)) {
    throw new SessionServiceError('workspace-required', 'Session workspace directory is required');
  }
  return nonEmpty(input.workspaceDir ?? input.runLocation?.resolvedDir);
}

/** Creates or attaches the requested worktree in the workspace the Session resolved to. */
export async function resolveRequestedRunLocation(
  input: {
    readonly runLocation?: SessionRecord['runLocation'];
    readonly runLocationRequest?: ConversationRunLocationRequest;
  },
  workspaceDir: string,
  resolve: (
    request: ConversationRunLocationRequest,
    workspaceDir: string,
  ) => Promise<SessionRecord['runLocation']>,
): Promise<SessionRecord['runLocation']> {
  if (!input.runLocationRequest) return input.runLocation;
  if (input.runLocation) {
    throw new SessionServiceError(
      'run-location-invalid',
      'runLocation and runLocationRequest cannot both be set',
    );
  }
  return resolve(input.runLocationRequest, workspaceDir);
}

export function internalDefaultWorkspaceIdentity(
  input: {
    readonly preserveDefaultWorkspaceIdentity?: boolean;
    readonly isDefaultWorkspace?: boolean;
    readonly runLocation?: SessionRecord['runLocation'];
  },
  implicitDefaultWorkspace: boolean,
): boolean {
  if (input.preserveDefaultWorkspaceIdentity && input.isDefaultWorkspace !== undefined) {
    return input.isDefaultWorkspace;
  }
  if (input.runLocation) return false;
  return input.isDefaultWorkspace ?? implicitDefaultWorkspace;
}

export function nonEmpty(value: string | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

export function optionalModelVariant(value: string | undefined): string | undefined {
  return value === '' ? '' : nonEmpty(value);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function whenPresent<K extends PropertyKey, V>(
  key: K,
  value: V | null | undefined,
): { [P in K]?: V } {
  return value ? ({ [key]: value } as { [P in K]?: V }) : {};
}

function whenDefined<K extends PropertyKey, V>(
  key: K,
  value: V | null | undefined,
): { [P in K]?: V } {
  return value !== undefined && value !== null ? ({ [key]: value } as { [P in K]?: V }) : {};
}

/** Minimal in-memory record used to capture before the durable row exists. */
export function sessionCaptureCandidate(input: {
  readonly sessionId: string;
  readonly agentName: string;
  readonly workspaceDir: string;
  readonly isDefaultWorkspace: boolean;
  readonly sessionType: 'root' | 'branch';
  readonly sessionKind: SessionKind;
  readonly parentSessionId: string | null;
  readonly visibility: NonNullable<SessionRecord['visibility']>;
  readonly appMode?: SessionRecord['appMode'];
  readonly effectiveModel?: string | null;
  readonly effectiveModelVariant?: string | null;
  readonly effectiveModelThinking?: ConversationModelThinkingSelection | null;
  readonly effectiveModelContextWindow?: number | null;
  readonly effectiveModelMaxOutputTokens?: number | null;
}): SessionRecord {
  return {
    sessionId: input.sessionId,
    agentName: input.agentName,
    workspaceDir: input.workspaceDir,
    isDefaultWorkspace: input.isDefaultWorkspace,
    runtime: 'pi-agent',
    sessionType: input.sessionType,
    sessionKind: input.sessionKind,
    archived: false,
    parentSessionId: input.parentSessionId,
    visibility: input.visibility,
    status: 'idle',
    ...(input.appMode ? { appMode: input.appMode } : {}),
    ...(input.effectiveModel ? { effectiveModel: input.effectiveModel } : {}),
    ...(input.effectiveModelVariant === undefined || input.effectiveModelVariant === null
      ? {}
      : { effectiveModelVariant: input.effectiveModelVariant }),
    ...(input.effectiveModelThinking
      ? { effectiveModelThinking: input.effectiveModelThinking }
      : {}),
    ...(input.effectiveModelContextWindow === undefined ||
    input.effectiveModelContextWindow === null
      ? {}
      : { effectiveModelContextWindow: input.effectiveModelContextWindow }),
    ...(input.effectiveModelMaxOutputTokens === undefined ||
    input.effectiveModelMaxOutputTokens === null
      ? {}
      : { effectiveModelMaxOutputTokens: input.effectiveModelMaxOutputTokens }),
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

/** Immutable execution payload captured before Session+definition persistence begins. */
export interface CapturedTaskAgentBinding {
  readonly agentDefinition: SessionAgentDefinitionCreate;
  /** Downlevel Task-only mirror used by rollback-compatible persistence. */
  readonly taskAgentBinding: TaskSessionBindingCreate;
  readonly effectiveModel: string;
  readonly effectiveModelVariant?: string;
  readonly effectiveModelThinking?: ConversationModelThinkingSelection;
  readonly effectiveModelContextWindow?: number;
  readonly effectiveModelMaxOutputTokens?: number;
}

export interface SessionCreateInput {
  /** Trusted creator-supplied identity for a session-owned workspace. */
  readonly sessionId?: string;
  readonly agentName: string;
  readonly workspaceDir?: string;
  readonly title?: string | null;
  readonly parentSessionId?: string | null;
  readonly visibility?: 'visible' | 'hidden';
  readonly purpose?: string;
  readonly sessionKind?: SessionKind;
  readonly appMode?: SessionAppMode;
  readonly isDefaultWorkspace?: boolean;
  /**
   * Trusted creator-only: keep `isDefaultWorkspace` for a directory the creator
   * allocated itself (an assignment's space directory). The public create
   * mapping never sets it, so a caller cannot mark an arbitrary directory.
   */
  readonly preserveDefaultWorkspaceIdentity?: boolean;
  /**
   * Trusted creator-only: the registered Project this Session belongs to when the execution
   * directory is inside it. Looked up, never created, so an assignment into a Project's sub
   * directory does not register that directory as a Project of its own.
   */
  readonly projectWorkspaceDir?: string;
  readonly runLocation?: unknown;
  readonly model?: ConversationModelSelection;
  /** Caller Session recorded by session_create. Other creators leave it unset. */
  readonly createdBySessionId?: string;
  readonly effectiveModelContextWindow?: number;
  readonly effectiveModelMaxOutputTokens?: number;
}

export interface InternalSessionCreateInput {
  readonly titleSource?: SessionRecord['titleSource'];
  readonly agentName: string;
  readonly workspaceDir?: string;
  readonly sessionType?: 'root' | 'branch';
  readonly sessionKind?: SessionKind;
  readonly title?: string | null;
  readonly parentSessionId?: string | null;
  readonly visibility?: 'visible' | 'hidden';
  readonly purpose?: string;
  readonly originCronId?: string;
  readonly miniAppOrigin?: SessionRecord['miniAppOrigin'];
  readonly runLocation?: SessionRecord['runLocation'];
  /** Worktree resolved against the chosen Session workspace; excludes runLocation. */
  readonly runLocationRequest?: ConversationRunLocationRequest;
  readonly appMode?: SessionAppMode;
  /** Set by creators that copy a source's history (Fork); everyone else gets the policy mode. */
  readonly toolCallMode?: SessionRecord['toolCallMode'];
  readonly effectiveModel?: string | null;
  readonly effectiveModelVariant?: string | null;
  readonly effectiveModelThinking?: ConversationModelThinkingSelection | null;
  readonly effectiveModelContextWindow?: number | null;
  readonly effectiveModelMaxOutputTokens?: number | null;
  readonly advisor?: SessionRecord['advisor'];
  readonly taskModelSelection?: ConversationTaskModelSelection;
  /** Set only by the Task tool execution chain; other task-kind creators leave it unset. */
  readonly taskToolEntry?: ConversationTaskToolEntry;
  readonly isDefaultWorkspace?: boolean;
  /** Caller Session recorded by session_create. Other creators leave it unset. */
  readonly createdBySessionId?: string;
  /** Preserve an owner-supplied Project identity even when Fork adds a run location. */
  readonly preserveDefaultWorkspaceIdentity?: boolean;
  /** Trusted Fork-only snapshot; its owner, prompt, capabilities and model remain immutable. */
  readonly forkedAgentDefinition?: SessionAgentDefinitionCreate;
  /** Trusted Task-only Plugin Agent copied from the parent Turn's capability lease. */
  readonly pluginAgentDefinition?: ConversationPluginAgentDefinition;
  readonly origin?: SessionOrigin;
}

export interface CreateMetadataContext {
  readonly input: SessionCreateInput;
  readonly sessionId: string;
  readonly requestedWorkspaceDir: string;
  readonly appMode: SessionAppMode;
  readonly runLocation: SessionRecord['runLocation'];
  readonly projectWorkspaceDir?: string;
  /** Task Sessions retain the parent workspace even when a run location is present. */
  readonly taskWorkspace?: string;
  readonly isDefaultWorkspace: boolean;
  readonly parentVisibility: SessionRecord['visibility'];
  readonly taskMemoryPolicy?: SessionRecord['memoryPolicy'];
  readonly taskAdvisor?: NonNullable<SessionRecord['advisor']>;
  readonly taskCapture?: CapturedTaskAgentBinding;
}

export interface ResolvedWorkspace {
  readonly workspaceDir: string;
  readonly implicitDefaultWorkspace: boolean;
  readonly agentDefaultWorkspaceDir?: string;
}

export interface ResolvedCreateWorkspace extends ResolvedWorkspace {
  readonly taskWorkspace?: string;
}

type CurrentSessionAgentDefinitionCreate = ReturnType<
  typeof withCurrentSessionAgentDefinitionProject
>;

export interface InternalMetadataContext {
  readonly input: InternalSessionCreateInput;
  readonly sessionId: string;
  readonly parent: SessionRecord | undefined;
  readonly sessionKind: SessionKind;
  readonly taskWorkspace?: string;
  readonly workspace: ResolvedCreateWorkspace;
  readonly taskMemoryPolicy?: SessionRecord['memoryPolicy'];
  readonly taskAdvisor?: NonNullable<SessionRecord['advisor']>;
  readonly projectWorkspaceDir?: string;
  readonly workspaceDir: string;
  readonly isDefaultWorkspace: boolean;
  readonly taskCapture?: CapturedTaskAgentBinding;
  readonly forkedAgentDefinition?: CurrentSessionAgentDefinitionCreate;
}

/**
 * Assembles the `SessionMetadataCreateInput` a create call hands the metadata writer, for both
 * the public and the internal create path. Pure functions over the context the record service
 * resolved; they live here so `record-service.ts` stays within the layout budget.
 */

export function toMetadataCreateInput(context: CreateMetadataContext): SessionMetadataCreateInput {
  const requestedKind = metadataSessionKind(context.input);
  return {
    ...metadataIdentityFields(context, requestedKind),
    sessionType: 'branch',
    sessionKind: requestedKind,
    ...whenDefined('memoryPolicy', context.taskMemoryPolicy),
    ...metadataModelFields(context.input, context.taskCapture),
    ...metadataBindingFields(context.taskCapture),
    ...whenPresent('advisor', context.taskAdvisor),
    origin: 'user',
  };
}

export function toInternalMetadataCreateInput(
  context: InternalMetadataContext,
): SessionMetadataCreateInput {
  const sessionType = context.input.sessionType ?? 'branch';
  return {
    ...internalIdentityFields(context),
    sessionType,
    sessionKind: context.sessionKind,
    ...whenDefined('memoryPolicy', context.taskMemoryPolicy),
    ...internalMetadataFields(context, sessionType),
    ...internalModelFields(context.input, context.taskCapture, context.forkedAgentDefinition),
    ...internalBindingFields(context.taskCapture, context.forkedAgentDefinition),
    origin: context.input.origin ?? 'user',
    ...whenPresent('createdBySessionId', context.input.createdBySessionId),
    ...whenPresent('toolCallMode', context.input.toolCallMode),
    ...whenPresent('advisor', context.input.advisor ?? context.taskAdvisor),
  };
}

function metadataIdentityFields(
  context: CreateMetadataContext,
  sessionKind: SessionKind,
): Pick<
  SessionMetadataCreateInput,
  | 'sessionId'
  | 'agentName'
  | 'workspaceDir'
  | 'isDefaultWorkspace'
  | 'title'
  | 'parentSessionId'
  | 'visibility'
  | 'purpose'
  | 'projectWorkspaceDir'
  | 'runLocation'
  | 'appMode'
> {
  const { input, taskWorkspace, runLocation } = context;
  return {
    sessionId: context.sessionId,
    agentName: input.agentName,
    workspaceDir: taskWorkspace ?? runLocation?.resolvedDir ?? context.requestedWorkspaceDir,
    isDefaultWorkspace: context.isDefaultWorkspace,
    title: input.title ?? null,
    parentSessionId: input.parentSessionId ?? null,
    visibility:
      visibilityForKind(sessionKind, input.visibility, context.parentVisibility) ?? 'visible',
    ...whenPresent('purpose', nonEmpty(input.purpose)),
    ...whenPresent('projectWorkspaceDir', context.projectWorkspaceDir),
    ...whenPresent('runLocation', runLocation),
    appMode: context.appMode,
  };
}

function metadataModelFields(
  input: SessionCreateInput,
  taskCapture: CapturedTaskAgentBinding | undefined,
): Pick<
  SessionMetadataCreateInput,
  | 'effectiveModel'
  | 'effectiveModelVariant'
  | 'effectiveModelThinking'
  | 'effectiveModelContextWindow'
  | 'effectiveModelMaxOutputTokens'
> {
  const effectiveModel = modelKey(input.model?.providerId, input.model?.modelId);
  return {
    ...whenPresent('effectiveModel', taskCapture?.effectiveModel ?? effectiveModel),
    ...metadataVariantField(input, taskCapture),
    ...whenDefined(
      'effectiveModelThinking',
      taskCapture ? taskCapture.effectiveModelThinking : input.model?.thinking,
    ),
    ...whenDefined(
      'effectiveModelContextWindow',
      taskCapture?.effectiveModelContextWindow ??
        input.model?.contextLimit ??
        input.effectiveModelContextWindow,
    ),
    ...whenDefined(
      'effectiveModelMaxOutputTokens',
      taskCapture?.effectiveModelMaxOutputTokens ?? input.effectiveModelMaxOutputTokens,
    ),
  };
}

function metadataVariantField(
  input: SessionCreateInput,
  taskCapture: CapturedTaskAgentBinding | undefined,
): Pick<SessionMetadataCreateInput, 'effectiveModelVariant'> {
  if (taskCapture) return whenDefined('effectiveModelVariant', taskCapture.effectiveModelVariant);
  return whenDefined('effectiveModelVariant', optionalModelVariant(input.model?.variant));
}

function metadataBindingFields(
  taskCapture: CapturedTaskAgentBinding | undefined,
): Pick<SessionMetadataCreateInput, 'agentDefinition' | 'taskAgentBinding'> {
  if (!taskCapture) return {};
  return {
    agentDefinition: taskCapture.agentDefinition,
    taskAgentBinding: taskCapture.taskAgentBinding,
  };
}

function internalIdentityFields(
  context: InternalMetadataContext,
): Pick<
  SessionMetadataCreateInput,
  | 'sessionId'
  | 'agentName'
  | 'workspaceDir'
  | 'isDefaultWorkspace'
  | 'title'
  | 'titleSource'
  | 'parentSessionId'
  | 'projectWorkspaceDir'
> {
  const { input } = context;
  return {
    sessionId: context.sessionId,
    agentName: input.agentName,
    workspaceDir: context.workspaceDir,
    isDefaultWorkspace: context.isDefaultWorkspace,
    title: input.title ?? null,
    titleSource: input.titleSource ?? (input.title?.trim() ? 'auto' : 'default'),
    parentSessionId: input.parentSessionId ?? null,
    ...whenPresent('projectWorkspaceDir', context.projectWorkspaceDir),
  };
}

function internalMetadataFields(
  context: InternalMetadataContext,
  sessionType: 'root' | 'branch',
): Pick<
  SessionMetadataCreateInput,
  'visibility' | 'purpose' | 'originCronId' | 'miniAppOrigin' | 'runLocation' | 'appMode'
> {
  const { input, parent, sessionKind } = context;
  const visibility = visibilityForInternalKind(sessionKind, input.visibility, parent?.visibility);
  return {
    ...whenPresent('visibility', visibility),
    ...whenPresent('purpose', input.purpose),
    ...whenPresent('originCronId', input.originCronId),
    ...whenPresent('miniAppOrigin', input.miniAppOrigin),
    ...whenPresent('runLocation', input.runLocation),
    ...appModeFields(sessionType, input.appMode ?? parent?.appMode),
  };
}

function internalModelFields(
  input: InternalSessionCreateInput,
  taskCapture: CapturedTaskAgentBinding | undefined,
  forkedAgentDefinition: CurrentSessionAgentDefinitionCreate | undefined,
): Pick<
  SessionMetadataCreateInput,
  | 'effectiveModel'
  | 'effectiveModelVariant'
  | 'effectiveModelThinking'
  | 'effectiveModelContextWindow'
  | 'effectiveModelMaxOutputTokens'
> {
  if (forkedAgentDefinition) return modelFieldsFromDefinition(forkedAgentDefinition.definition);
  return {
    ...whenPresent('effectiveModel', taskCapture?.effectiveModel ?? input.effectiveModel),
    ...internalVariantField(input, taskCapture),
    ...whenDefined(
      'effectiveModelThinking',
      taskCapture?.effectiveModelThinking ?? input.effectiveModelThinking,
    ),
    ...whenDefined(
      'effectiveModelContextWindow',
      taskCapture?.effectiveModelContextWindow ?? input.effectiveModelContextWindow,
    ),
    ...whenDefined(
      'effectiveModelMaxOutputTokens',
      taskCapture?.effectiveModelMaxOutputTokens ?? input.effectiveModelMaxOutputTokens,
    ),
  };
}

function internalVariantField(
  input: InternalSessionCreateInput,
  taskCapture: CapturedTaskAgentBinding | undefined,
): Pick<SessionMetadataCreateInput, 'effectiveModelVariant'> {
  if (taskCapture) return whenDefined('effectiveModelVariant', taskCapture.effectiveModelVariant);
  return whenDefined('effectiveModelVariant', input.effectiveModelVariant);
}

function internalBindingFields(
  taskCapture: CapturedTaskAgentBinding | undefined,
  forkedAgentDefinition: CurrentSessionAgentDefinitionCreate | undefined,
): Pick<SessionMetadataCreateInput, 'agentDefinition' | 'taskAgentBinding'> {
  if (forkedAgentDefinition) return { agentDefinition: forkedAgentDefinition };
  return metadataBindingFields(taskCapture);
}
