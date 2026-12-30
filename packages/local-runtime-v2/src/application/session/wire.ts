import {
  SessionKind as DesktopSessionKind,
  SessionInteractionModeView,
  SessionStatusView,
  SessionTypeView,
  type ModelInfoView,
  type ModelThinkingInput,
  type RunLocationView,
  type SessionAssignmentStateView,
  type SessionInfoView,
  type SessionKind as DesktopSessionKindValue,
  type SessionMemoryPolicyView,
  type SessionStatusInfoView,
  type SessionTreeChildView,
} from '@mavis/protocol/local';

import { logger } from '@mavis/shared/local-runtime-logging';
import {
  wireReviewing,
  type AssignmentStatus,
  type ExternalTaskMark,
} from '../../service/assignment/index.js';
import type {
  AssignmentTaskRepository,
  SessionAssignment,
  SessionKind,
  SessionRecord,
} from '../../service/session-system/index.js';
import {
  CURRENT_SESSION_DATA_VERSION,
  effectiveSessionMemoryPolicy,
  isConversationMutationEligibleSession,
  worktreeCleanupView,
} from '../../service/session-system/index.js';

import { advisorSelectionToView } from './model-provider-advisor.js';

const SESSION_KIND_TO_DESKTOP: Readonly<Record<SessionKind, DesktopSessionKindValue>> = {
  unknown: DesktopSessionKind.Unknown,
  conversation: DesktopSessionKind.Conversation,
  task: DesktopSessionKind.Task,
  peek: DesktopSessionKind.Peek,
  channel: DesktopSessionKind.Channel,
  cron: DesktopSessionKind.Cron,
};

type SessionAssignmentMark =
  | SessionAssignment
  | (ExternalTaskMark & { external?: never })
  | { external: NonNullable<SessionAssignment['external']> };
export type SessionAssignmentMarks = ReadonlyMap<string, SessionAssignmentMark>;

export interface SessionAssignmentLookup {
  externalBindings?: AssignmentTaskRepository['externalBindings'];
  getMany(ids: readonly string[]): Promise<SessionAssignmentMarks>;
  get?(id: string): Promise<SessionAssignmentMark | undefined>;
}

export type ExternalTaskMarks = (
  ids: readonly string[],
) => ReadonlyMap<string, ExternalTaskMark> | undefined;

/** Only Session views combine the two ledgers. A local assignment always owns its own mark. */
export function sessionAssignmentLookup(
  local: Pick<AssignmentTaskRepository, 'get' | 'getMany'> &
    Pick<SessionAssignmentLookup, 'externalBindings'>,
  external?: ExternalTaskMarks,
): SessionAssignmentLookup {
  if (!external) return local;
  return {
    externalBindings: local.externalBindings?.bind(local),
    async getMany(ids) {
      const marks = await local.getMany(ids);
      const extra = external(ids.filter((id) => !marks.has(id)));
      return extra?.size ? new Map<string, SessionAssignmentMark>([...extra, ...marks]) : marks;
    },
    async get(id) {
      return (await local.get(id)) ?? external([id])?.get(id);
    },
  };
}

/**
 * The task marks of Session views. A mark is decoration from the Bunny store:
 * a row that cannot be read loses only its own mark, read again one by one,
 * and never fails the list, tree, search or project view it belongs to.
 */
export async function readSessionAssignments(
  lookup: SessionAssignmentLookup | undefined,
  sessions: readonly (SessionRecord | undefined)[],
): Promise<SessionAssignmentMarks> {
  const ids = sessions.flatMap((session) => (session ? [session.sessionId] : []));
  if (!lookup || !ids.length) return new Map();
  const assignments = await readTaskRows(lookup, ids);
  if (!lookup.externalBindings) return assignments;
  // 任务与会话的生命周期不同。不能把已解除派工关系的外部会话呈现为本机模型。
  const missing = ids.filter((id) => !assignments.get(id)?.external);
  if (!missing.length) return assignments;
  const bindings = lookup.externalBindings(missing);
  if (!bindings.size) return assignments;
  const views = new Map<string, SessionAssignmentMark>(assignments);
  for (const [id, binding] of bindings)
    views.set(id, {
      ...assignments.get(id),
      external: binding,
    });
  return views;
}

async function readTaskRows(lookup: SessionAssignmentLookup, ids: string[]) {
  try {
    return await lookup.getMany(ids);
  } catch (error) {
    logger.warn(
      { sessions: ids.length, error: error instanceof Error ? error.message : String(error) },
      'Session task marks could not be read together; reading them one by one',
    );
  }
  const read = new Map<string, SessionAssignmentMark>();
  if (!lookup.get) return read;
  for (const id of ids) {
    try {
      const assignment = await lookup.get(id);
      if (assignment) read.set(id, assignment);
    } catch (error) {
      logger.warn(
        { sessionId: id, error: error instanceof Error ? error.message : String(error) },
        'Skipped an unreadable session task mark',
      );
    }
  }
  return read;
}

export function toAssignmentStateView(input: AssignmentStatus): SessionAssignmentStateView {
  const { session, assignment, ...status } = input;
  // Internal/unreviewed fields are stripped on wire until IDL supports them.
  delete status.stalledAtMs;
  delete status.executionPhase;
  delete status.phaseDetail;
  delete status.wrapUp;
  delete status.hasPendingBackgroundTaskDelivery;
  delete status.browserHandoffId;
  const view = toSessionInfoView(session, undefined, assignment);
  if (view.assignment) view.assignment = { ...view.assignment, worklineId: status.worklineId };
  const dispatchState = assignment?.dispatchState;
  const reviewing = wireReviewing(input);
  return {
    ...status,
    ...(dispatchState ? { dispatchState } : {}),
    ...(reviewing !== undefined ? { reviewing } : {}),
    session: view,
  };
}

export function toSessionInfoView(
  session: SessionRecord,
  relation?: { readonly mainSessionId: string; readonly createdAtMs: number },
  mark?: SessionAssignmentMark,
): SessionInfoView {
  const model = toSessionModelInfoView(session);
  return {
    sessionId: session.sessionId,
    agentName: session.agentName,
    sessionType: session.sessionType === 'root' ? SessionTypeView.Root : SessionTypeView.Branch,
    ...(typeof session.title === 'string' ? { title: session.title } : {}),
    ...(typeof session.parentSessionId === 'string'
      ? { parentSessionId: session.parentSessionId }
      : {}),
    archived: session.archived,
    status: toSessionStatusInfoView(session),
    createdAt: session.createdAtMs,
    updatedAt: session.updatedAtMs,
    lastActiveAt: session.updatedAtMs,
    workspaceDir: session.workspaceDir,
    frameworkType: session.runtime,
    isDefaultWorkspace: session.isDefaultWorkspace === true,
    visibility: session.visibility ?? 'visible',
    sessionKind: SESSION_KIND_TO_DESKTOP[session.sessionKind],
    ...conversationCapabilities(session, mark),
    ...(session.purpose ? { purpose: session.purpose } : {}),
    ...optionalSessionModel(model),
    ...(typeof session.effectiveModel === 'string'
      ? { effectiveModel: session.effectiveModel }
      : {}),
    ...(typeof session.effectiveModelVariant === 'string'
      ? { effectiveModelVariant: session.effectiveModelVariant }
      : {}),
    ...(session.runLocation ? { runLocation: toRunLocationView(session.runLocation) } : {}),
    interactionMode: toSessionInteractionModeView(session.interactionMode),
    memoryPolicy: toSessionMemoryPolicyView(session),
    ...(relation
      ? { sideChat: { mainSessionId: relation.mainSessionId, createdAtMs: relation.createdAtMs } }
      : {}),
    sideChatOrigin: session.sideChatOrigin,
    ...optionalSessionAdvisor(session.advisor),
    ...taskFields(mark),
  };
}

function taskFields(mark?: SessionAssignmentMark) {
  return {
    assignment: toSessionAssignmentView(mark && 'assignerSessionId' in mark ? mark : undefined),
    ...(mark?.external
      ? {
          externalAssistant: {
            pluginId: mark.external.pluginId,
            label: mark.external.label,
            phase: mark.external.phase,
            canWait: mark.external.canWait,
            perRequest: mark.external.perRequest,
            attachments: mark.external.attachmentNames?.slice(),
          },
        }
      : {}),
  };
}

function toSessionAssignmentView(
  assignment: SessionAssignment | ExternalTaskMark | undefined,
): SessionInfoView['assignment'] {
  if (!assignment) return undefined;
  return {
    completion: assignment.completion,
    assignerSessionId: assignment.assignerSessionId,
    assignerAgentName: assignment.assignerAgentName,
    reportBack: assignment.reportBack,
    assignedAt: assignment.assignedAt,
    via: assignment.via,
    depth: assignment.depth,
  };
}

/**
 * The stored selection as written, the same rule as the main model's `model` above: SessionInfo
 * reports what was saved, and ListModels(session_id) reports what a Turn would run, without the
 * settings the model no longer accepts.
 */
function optionalSessionAdvisor(
  advisor: SessionRecord['advisor'],
): Pick<SessionInfoView, 'advisor'> {
  return advisor ? { advisor: advisorSelectionToView(advisor) } : {};
}

function toSessionMemoryPolicyView(session: SessionRecord): SessionMemoryPolicyView {
  const policy = effectiveSessionMemoryPolicy(session.memoryPolicy);
  return {
    recallEnabled: policy.recallEnabled,
    writeEnabled: policy.writeEnabled,
    recallLocked: policy.recallLocked,
    ...(policy.recallLockedAtMs === undefined ? {} : { recallLockedAtMs: policy.recallLockedAtMs }),
  };
}

function toSessionInteractionModeView(
  mode: SessionRecord['interactionMode'],
): SessionInteractionModeView {
  if (mode === 'plan') return SessionInteractionModeView.Plan;
  if (mode === 'goal') return SessionInteractionModeView.Goal;
  return SessionInteractionModeView.Default;
}

function optionalSessionModel(model: ModelInfoView | undefined): Pick<SessionInfoView, 'model'> {
  return model ? { model } : {};
}

function toSessionModelInfoView(session: SessionRecord): ModelInfoView | undefined {
  const model = parseEffectiveModel(session.effectiveModel);
  if (!model) return undefined;
  return {
    ...model,
    ...(session.effectiveModelContextWindow != null
      ? { contextLimit: session.effectiveModelContextWindow }
      : {}),
    ...(typeof session.effectiveModelVariant === 'string'
      ? { variant: session.effectiveModelVariant }
      : {}),
    ...(typeof session.effectiveModelThinking?.effort === 'string' &&
    session.effectiveModelThinking.effort.trim()
      ? { reasoning: true }
      : {}),
    ...(session.effectiveModelThinking
      ? { thinking: toModelThinkingInput(session.effectiveModelThinking) }
      : {}),
  };
}

function parseEffectiveModel(
  effectiveModel: SessionRecord['effectiveModel'],
): Pick<ModelInfoView, 'providerId' | 'modelId'> | undefined {
  if (typeof effectiveModel !== 'string') return undefined;
  const separator = effectiveModel.indexOf('/');
  if (separator <= 0 || separator === effectiveModel.length - 1) return undefined;
  return {
    providerId: effectiveModel.slice(0, separator),
    modelId: effectiveModel.slice(separator + 1),
  };
}

function toModelThinkingInput(
  thinking: NonNullable<SessionRecord['effectiveModelThinking']>,
): ModelThinkingInput {
  return {
    ...(typeof thinking.effort === 'string' ? { effort: thinking.effort } : {}),
    ...(typeof thinking.off_behavior === 'string' ? { offBehavior: thinking.off_behavior } : {}),
    ...(thinking.budgets ? { budgets: toModelThinkingBudgetsInput(thinking.budgets) } : {}),
  };
}

function toModelThinkingBudgetsInput(
  budgets: NonNullable<NonNullable<SessionRecord['effectiveModelThinking']>['budgets']>,
): NonNullable<ModelThinkingInput['budgets']> {
  const minimal = toThinkingBudget(budgets.minimal);
  const low = toThinkingBudget(budgets.low);
  const medium = toThinkingBudget(budgets.medium);
  const high = toThinkingBudget(budgets.high);
  return {
    ...(minimal !== undefined ? { minimal } : {}),
    ...(low !== undefined ? { low } : {}),
    ...(medium !== undefined ? { medium } : {}),
    ...(high !== undefined ? { high } : {}),
  };
}

function toThinkingBudget(value: number | string | undefined): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function conversationCapabilities(
  session: SessionRecord,
  mark?: SessionAssignmentMark,
): Partial<SessionInfoView> {
  if (mark?.external) return { conversationCapabilities: { fork: false, rewind: false } };
  if (!isConversationMutationEligibleSession(session, CURRENT_SESSION_DATA_VERSION)) {
    return {};
  }
  if (session.interactionMode === 'plan') {
    return { conversationCapabilities: { fork: true, rewind: false } };
  }
  return { conversationCapabilities: { fork: true, rewind: true } };
}

export function toSessionTreeChildView(session: SessionRecord): SessionTreeChildView {
  return {
    sessionId: session.sessionId,
    agentName: session.agentName,
    frameworkType: session.runtime,
    ...(typeof session.title === 'string' ? { title: session.title } : {}),
    createdAt: session.createdAtMs,
    updatedAt: session.updatedAtMs,
    archived: session.archived,
    compressed: session.archived,
    status: toSessionStatusInfoView(session),
    sessionKind: SESSION_KIND_TO_DESKTOP[session.sessionKind],
    ...(session.purpose ? { purpose: session.purpose } : {}),
  };
}

function toSessionStatusInfoView(session: SessionRecord): SessionStatusInfoView {
  return {
    statusType: toSessionStatusType(session.status),
    ...(session.errorMessage ? { message: session.errorMessage } : {}),
    ...(typeof session.errorCode === 'number' ? { errorCode: session.errorCode } : {}),
    ...(session.errorSource ? { errorSource: session.errorSource } : {}),
    ...(session.errorDetail ? { errorDetail: session.errorDetail } : {}),
    ...(session.errorProviderId ? { errorProviderId: session.errorProviderId } : {}),
  };
}

function toSessionStatusType(status: SessionRecord['status']): SessionStatusInfoView['statusType'] {
  switch (status) {
    case 'started':
      return SessionStatusView.Started;
    case 'error':
      return SessionStatusView.Error;
    case 'aborted':
    case 'interrupted':
      return SessionStatusView.Abort;
    case 'idle':
      return SessionStatusView.Idle;
  }
}

function toRunLocationView(location: NonNullable<SessionRecord['runLocation']>): RunLocationView {
  return {
    mode: location.mode,
    resolvedDir: location.resolvedDir,
    ...(location.resolvedBranch ? { resolvedBranch: location.resolvedBranch } : {}),
    ...(location.parentRepoDir ? { parentRepoDir: location.parentRepoDir } : {}),
    createdAt: location.createdAt,
    ...worktreeCleanupView(location),
  };
}
