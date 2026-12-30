import { resolveAssignmentTaskSession } from '../boundary/index.js';
import type { ConversationModelSelection } from '@mavis/conversation-contract';
import { CUSTOM_PROVIDER_ID_PREFIX } from '@mavis/config';
import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import {
  ASSIGNMENT_ERROR,
  assignmentModelUnavailable,
  takeoverClosed,
} from '../../coordinator-text/index.js';
import { PEER_RUNTIME_ERROR_CODES, PeerRuntimeError } from '../../peer-runtime/index.js';
import {
  isAssignedByBunny,
  isRemoteAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import {
  COMPUTER_USE_GRANT_CONFIRMATION,
  type AssignmentComputerUseGrant,
  type AssignmentOptions,
  type AssignmentCreateInput,
  type AssignmentDispatchModelContext,
} from '../contracts.js';
import { parseSshProjectReference } from '../remote/remote-path.js';
import { coded, requireReadableAttachments } from '../state/assignment-refusals.js';
import type { TakenOver } from '../state/origin-routing.js';
import { bindDispatchScopeSession, currentDispatchDecision } from '../text-review/task-text.js';

/**
 * The task a new one takes over (R5.4): one of Bunny's tasks that is still
 * open. Checked before anything is stopped or created.
 */
export async function takeoverOriginal(
  options: Pick<AssignmentOptions, 'sessions' | 'tasks' | 'remote' | 'worklines'>,
  sessionId: string | undefined,
): Promise<TakenOver | undefined> {
  if (sessionId === undefined) return undefined;
  if (options.worklines.isDeletedSpaceTask?.(sessionId)) {
    throw new Error(`Session is missing or archived: ${sessionId}`);
  }
  const assignment = await options.tasks.get(sessionId);
  const session = await resolveAssignmentTaskSession(options, sessionId, assignment);
  if (!session || session.archived || !isAssignedByBunny(assignment))
    throw coded(ASSIGNMENT_ERROR.takeoverNotOwned, 'ASSIGNMENT_TAKEOVER_NOT_OWNED');
  if (assignment.completion)
    throw coded(takeoverClosed(assignment.completion.state), 'ASSIGNMENT_TAKEOVER_CLOSED');
  return { sessionId, assignment };
}

export async function takeoverLocalOriginal(
  options: Pick<AssignmentOptions, 'sessions' | 'tasks' | 'remote' | 'worklines'>,
  sessionId: string | undefined,
): Promise<TakenOver | undefined> {
  const original = await takeoverOriginal(options, sessionId);
  if (original && isRemoteAssignment(original.assignment)) {
    throw new PeerRuntimeError(
      PEER_RUNTIME_ERROR_CODES.TAKEOVER_CROSS_RUNTIME,
      'Cannot take over a remote SSH task from a local dispatch; cancel the remote task and create a new one.',
    );
  }
  return original;
}

function trimOptionalOverride(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${name} must not be empty`);
  return trimmed;
}

function requireToolModelResolver(
  options: Pick<AssignmentOptions, 'resolveToolModel'>,
  label: string | undefined,
) {
  if (options.resolveToolModel) return options.resolveToolModel;
  throw Object.assign(new Error(`现在读不到可选模型，无法核对“${label ?? ''}”，任务没有派发。`), {
    status: 409,
    code: 'BUNNY_TASK_MODEL_CATALOG_UNAVAILABLE',
  });
}

/**
 * Resolves `model` / `effort` strings passed on `assignment_create` into a concrete
 * `ConversationModelSelection` before pre-write review and Session creation.
 */
export async function resolveToolOverrideModel(
  options: Pick<AssignmentOptions, 'resolveToolModel'>,
  caller: Pick<SessionRecord, 'agentName'>,
  override: { readonly model?: string; readonly effort?: string },
): Promise<Pick<AssignmentCreateInput, 'model' | 'modelFromEffort'>> {
  const wantedModel = trimOptionalOverride(override.model, 'model');
  const wantedEffort = trimOptionalOverride(override.effort, 'effort');
  const resolver = requireToolModelResolver(options, wantedModel ?? wantedEffort);
  const model = await resolver(caller.agentName, {
    ...(wantedModel ? { model: wantedModel } : {}),
    ...(wantedEffort ? { effort: wantedEffort } : {}),
  });
  if (!model) return {};
  return wantedModel ? { model } : { model, modelFromEffort: true };
}

// 远端默认模型只能由开发机确定，审核和派发必须对同一次选择作出一致判断。
export function usesSshDefaultModel(
  input: AssignmentDispatchModelContext,
  model: ConversationModelSelection | undefined,
): boolean {
  if (input.model && !input.modelFromEffort) return false;
  return Boolean(
    model?.providerId?.startsWith(CUSTOM_PROVIDER_ID_PREFIX) && parseSshProjectReference(input.project),
  );
}

async function resolveDispatchModel(
  options: AssignmentOptions,
  input: AssignmentCreateInput,
  caller: SessionRecord,
) {
  const pinned = currentDispatchDecision({ input });
  if (pinned?.modelResolved) return pinned.model;
  const model = options.taskModel
    ? await options.taskModel(caller.agentName, input.model)
    : input.model;
  return usesSshDefaultModel(input, model) ? undefined : model;
}

/**
 * The task model, checked before any directory or session exists and before any taken-over task
 * is stopped: an unlogged-in, disabled, retired or invalid model fails closed here instead of
 * silently falling back to the global default or stopping the original task first.
 */
export async function checkedAssignmentModel(
  options: AssignmentOptions,
  input: AssignmentCreateInput,
  caller: SessionRecord,
  sessionId?: string,
) {
  if (sessionId) bindDispatchScopeSession(input, sessionId);
  if (input.executor) return undefined;
  const model = await resolveDispatchModel(options, input, caller);
  if (!model || !options.checkModel) return model;
  try {
    await options.checkModel(model);
  } catch (error) {
    const key = `${model.providerId ?? '?'}/${model.modelId ?? '?'}`;
    const reason = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(assignmentModelUnavailable(key, reason)), {
      code: 'ASSIGNMENT_MODEL_INVALID',
    });
  }
  return model;
}

const COMPUTER_USE_UNAVAILABLE = 'Computer Use is unavailable on this host';

/**
 * Everything that can refuse a grant without writing anything: the host has Computer Use, the
 * task does not run as a coordinator (which never holds the operator tools), an IM grant's
 * sender is the Bot's verified creator, and the second confirmation where policy requires one.
 */
export async function checkComputerUseGrant(
  ports: AssignmentOptions['computerUseGrants'],
  grant: AssignmentComputerUseGrant,
  title: string,
  taskAgentName: string,
): Promise<void> {
  if (!ports) throw new Error(COMPUTER_USE_UNAVAILABLE);
  if (isBunnyAgentName(taskAgentName))
    throw new Error('Computer Use cannot be granted to a task that runs as Bunny itself');
  if (grant.source === 'channel') {
    let verified = false;
    try {
      verified = (await ports.verifyChannelSender?.(grant.channel)) === true;
    } catch {
      // An identity store or provider failure cannot authorize anything.
    }
    if (!verified)
      throw new Error(
        'Computer Use was not granted: an IM grant must come from a direct message by the ' +
          'verified creator of this Bunny Bot. Dispatch without computer_use, or ask the user to ' +
          'authorize it from the desktop.',
      );
  }
  const confirmationRequired =
    ports.confirmationRequired?.(grant) ?? COMPUTER_USE_GRANT_CONFIRMATION[grant.source];
  if (confirmationRequired && (await ports.confirm?.({ grant, title })) !== true)
    throw new Error('Computer Use was not granted: the user did not confirm it for this task.');
}

/** Saves the task Session's Computer Use selection; refuses when it cannot be saved. */
export async function saveComputerUseGrant(
  ports: AssignmentOptions['computerUseGrants'],
  sessionId: string,
): Promise<void> {
  if (!ports || !(await ports.save(sessionId)))
    throw new Error(
      'Computer Use could not be enabled for this task: it is turned off or unavailable on this ' +
        'computer. Dispatch without computer_use, or ask the user to turn Computer Use on first.',
    );
}

export async function checkPreCreateRequirements(
  options: Pick<AssignmentOptions, 'computerUseGrants' | 'agents' | 'facts'>,
  input: AssignmentCreateInput,
): Promise<void> {
  if (input.computerUse) {
    await checkComputerUseGrant(
      options.computerUseGrants,
      input.computerUse,
      input.title,
      await options.agents.taskAgent(input.agent),
    );
  }
  await requireReadableAttachments(input.attachments, input.callerTurnId, (turnId) =>
    options.facts.messages(input.callerSessionId, turnId),
  );
}

export async function prepareCloseQuestionsHook(
  options: Pick<AssignmentOptions, 'closeQuestionsInTx' | 'reviewCloseQuestionsNote' | 'nowMs'>,
  input: AssignmentCreateInput,
  taskSessionId: string,
): Promise<{
  readonly inTransaction?: NonNullable<
    Parameters<AssignmentOptions['tasks']['openInSpace']>[3]
  >['inTransaction'];
  receipt():
    | {
        readonly questionIds: readonly string[];
        readonly expectedCloseNote: string;
        readonly closedAtMs: number;
      }
    | undefined;
}> {
  const questionIds = input.closesQuestionIds;
  const closeQuestions = options.closeQuestionsInTx;
  if (!questionIds?.length || !closeQuestions) {
    return { receipt: () => undefined };
  }
  const taskTitle = input.title.trim();
  const closeNote = `已派发任务：${taskTitle}（${taskSessionId}）`;
  await options.reviewCloseQuestionsNote?.(closeNote);
  let closedAtMs = 0;
  let actuallyClosedIds: readonly string[] = [];
  return {
    inTransaction: (tx: Parameters<typeof closeQuestions>[0]) => {
      closedAtMs = options.nowMs();
      const result = closeQuestions(tx, {
        questionIds,
        taskSessionId,
        taskTitle,
        closeNote,
        nowMs: closedAtMs,
      });
      actuallyClosedIds = Array.isArray(result) ? result : [...new Set(questionIds)];
    },
    receipt: () =>
      actuallyClosedIds.length > 0
        ? { questionIds: actuallyClosedIds, expectedCloseNote: closeNote, closedAtMs }
        : undefined,
  };
}

export async function compensateClosedQuestions(
  options: Pick<AssignmentOptions, 'reopenQuestionsOnFailedCreate' | 'logger'>,
  sessionId: string,
  closedOnAdmit:
    | {
        readonly questionIds: readonly string[];
        readonly expectedCloseNote: string;
        readonly closedAtMs: number;
      }
    | undefined,
): Promise<void> {
  if (!closedOnAdmit?.questionIds.length) return;
  try {
    await options.reopenQuestionsOnFailedCreate?.(closedOnAdmit);
  } catch (reopenError) {
    options.logger.warn(
      {
        event: 'assignment_rollback_questions_reopen_failed',
        sessionId,
        error: String(reopenError),
      },
      'Could not reopen questions closed for a failed assignment dispatch',
    );
  }
}
