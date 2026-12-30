import { randomUUID } from 'node:crypto';

import type {
  LocalRuntimeToolContext,
  LocalTaskAppendAdapter,
  LocalTaskAppendInput,
  LocalTaskAppendResult,
} from '@mavis/agent-tools/desktop';
import {
  ConversationTurnRejectedError,
  isRuntimeConversationShutdownError,
  isRuntimeConversationUnavailableError,
  type ConversationSession,
  type ConversationSteerInput,
  type ConversationSteerResult,
  type ConversationTaskOccupancy,
  type RuntimeConversation,
} from '@mavis/conversation-contract';

import {
  createBackgroundTaskId,
  isTerminalTaskStatus,
  type BackgroundTask,
} from '../../../infra/legacy-db/background-task-contracts.js';
import {
  createPlanDelegationLookupSources,
  extractOwnedUnscopedPlanAppendChildSessionId,
  isTrustedPlanReadOnlyChildSession,
} from '../../../infra/conversation/plan-delegation-policy.js';
import {
  taskIdFromTurnId,
  taskTurnId,
  isPlanRestrictedParentSession,
  isSubagentConcurrencyLimitRejection,
  localTaskAdmissionFailure,
  PLAN_MODE_READ_ONLY_DELEGATION_CODE,
  readTaskOccupancy,
  SUBAGENT_CONCURRENCY_LIMIT_ERROR_CODE,
} from '../../background-bash/index.js';
import { isDirectTaskChildSession } from './direct-task-child.js';
import {
  AppendRowPersistError,
  confirmOwnerFollowedAppend,
  findOwnerSubagentTask,
  markOwnerFollowedAppend,
  openAppendActivation,
  unmarkOwnerFollowedAppend,
} from './local-task-append-lifecycle.js';
import type { LocalTaskRunnerHostWithSessionLookup } from '../../background-bash/index.js';

/**
 * Failure contract of `task_append`. The code/status pair is what the desktop
 * tool renders back to the model, so it stays stable and enumerated.
 */
class LocalTaskAppendError extends Error {
  readonly status: number;
  readonly code: string;
  readonly taskId: string;

  constructor(message: string, details: { status: number; code: string; taskId: string }) {
    super(message);
    this.name = 'LocalTaskAppendError';
    this.status = details.status;
    this.code = details.code;
    this.taskId = details.taskId;
  }
}

export function buildLocalTaskAppendAdapter(
  host: LocalTaskRunnerHostWithSessionLookup,
): LocalTaskAppendAdapter {
  return {
    append: (toolCtx, input, signal) =>
      withAppendOutcomeLog(host, toolCtx, input, () =>
        appendLocalTask({ host, toolCtx, input, signal }),
      ),
  };
}

/**
 * Single observation point for the whole `task_append` admission funnel. Every
 * enumerated rejection is thrown from a different guard, so logging them here
 * keeps one line per outcome — with the `code` that distinguishes them — instead
 * of scattering a log next to each `throw`. A non-`LocalTaskAppendError` escape
 * is logged too: it means the failure was not part of the declared contract.
 */
async function withAppendOutcomeLog(
  host: LocalTaskRunnerHostWithSessionLookup,
  toolCtx: LocalRuntimeToolContext,
  input: LocalTaskAppendInput,
  run: () => Promise<LocalTaskAppendResult>,
): Promise<LocalTaskAppendResult> {
  const logCtx = { sessionId: toolCtx.sessionId, turnId: toolCtx.turnId };
  try {
    const result = await run();
    host.matrixLogger?.info(
      logCtx,
      `task_append ${result.mode}: source=${input.taskId} task=${result.taskId}`,
    );
    return result;
  } catch (error) {
    if (error instanceof LocalTaskAppendError) {
      host.matrixLogger?.warn(
        logCtx,
        `task_append rejected ${error.code} (${error.status}) for task ${error.taskId}: ${error.message}`,
      );
    } else {
      host.matrixLogger?.warn(
        logCtx,
        `task_append failed outside its error contract for task ${input.taskId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    throw error;
  }
}

async function appendLocalTask(args: {
  host: LocalTaskRunnerHostWithSessionLookup;
  toolCtx: LocalRuntimeToolContext;
  input: LocalTaskAppendInput;
  signal?: AbortSignal;
}): Promise<LocalTaskAppendResult> {
  const { host, toolCtx } = args;
  const sourceTaskId = args.input.taskId.trim();
  const content = args.input.content.trim();
  if (!sourceTaskId) {
    throw appendError('task_append requires a task_id.', {
      status: 400,
      code: 'INVALID_ARGUMENT',
      taskId: sourceTaskId,
    });
  }
  if (!content) {
    throw appendError('task_append content must not be empty after trimming.', {
      status: 400,
      code: 'INVALID_ARGUMENT',
      taskId: sourceTaskId,
    });
  }
  const conversation = requireAppendConversation(host, sourceTaskId);

  const sourceTask = requireAppendableTask(
    await host.backgroundTaskService.get(sourceTaskId),
    toolCtx,
    sourceTaskId,
  );
  const childSessionId = sourceTask.childSessionId;
  const childSession = await getChildSession(conversation, childSessionId, sourceTaskId);
  requireDirectTaskChild(childSession, toolCtx, sourceTaskId);
  await requirePlanModeReadOnlyAppend({
    host,
    conversation,
    callerSessionId: toolCtx.sessionId,
    childSession,
    sourceTask,
    sourceTaskId,
  });
  throwIfAbortedBeforeAdmission(args.signal, sourceTaskId);

  const candidateTaskId = createBackgroundTaskId();
  const requestedTurnId = taskTurnId(candidateTaskId);
  let admittedTaskId: string | undefined;
  // The row a steered `preDelivery` joined and the owner-followed mark this call
  // wrote on it, kept so the mark can be settled once the call resolves.
  let joined: JoinedRound | undefined;
  // Claim, row and terminal write are the shared append activation; this caller
  // keeps only the Turn-id mapping check and its own error contract.
  const activation = openAppendActivation({
    host,
    taskId: candidateTaskId,
    turnId: requestedTurnId,
    sourceTask,
    childSessionId,
    ownerSessionId: toolCtx.sessionId,
    ...(toolCtx.turnId ? { parentTurnId: toolCtx.turnId } : {}),
    ...(toolCtx.toolCallId ? { toolCallId: toolCtx.toolCallId } : {}),
  });
  let steered: ConversationSteerResult;
  try {
    steered = await steerChild({
      conversation,
      sessionId: childSessionId,
      toolCtx,
      content,
      requestedTurnId,
      sourceTaskId,
      preDelivery: {
        accept: async ({ mode, turnId }) => {
          if (mode === 'steered') {
            admittedTaskId = await resolveActiveTaskId(host, turnId, {
              toolCtx,
              childSessionId,
              sourceTaskId,
            });
            // A round the user is driving from the child Session ends without
            // waking anybody; this call told the owner to wait for the wake-up,
            // so the round it joined has to deliver one after all.
            const markedAtMs = await markOwnerFollowedAppend({
              host,
              taskId: admittedTaskId,
              childSessionId,
              turnId,
            });
            joined = {
              taskId: admittedTaskId,
              turnId,
              ...(markedAtMs !== undefined ? { markedAtMs } : {}),
            };
            return;
          }
          // The activation admission has not registered a controller yet. A
          // task row failure can therefore reject it without a hidden Turn.
          if (turnId !== requestedTurnId || taskIdFromTurnId(turnId) !== candidateTaskId) {
            throw appendError(
              `task_append could not map the activated Turn back to a task: ${turnId}`,
              { status: 409, code: 'TASK_APPEND_ACTIVE_TURN_UNMAPPED', taskId: sourceTaskId },
            );
          }
          try {
            await activation.accept();
          } catch (error) {
            // Only a row that could not be persisted is this caller's 500; a
            // claim the Runtime refused (shutdown) keeps its own contract.
            if (!(error instanceof AppendRowPersistError)) throw error;
            throw appendError(
              `task_append could not persist its task row before Turn delivery: ${error.message}`,
              { status: 500, code: 'TASK_APPEND_PERSIST_FAILED', taskId: sourceTaskId },
            );
          }
          admittedTaskId = candidateTaskId;
        },
      },
    });
  } catch (error) {
    // The steer never reached the marked row — `ingress.steer` rejects any
    // undelivered answer — so the promise of a wake-up goes with it.
    await settleOwnerFollowedMark({ host, joined, childSessionId });
    await activation.fail(error);
    throw error;
  }

  // A steered `preDelivery` that then fell back to a new round marked a row this
  // call did not join; only a steered answer naming that same Turn keeps the mark.
  await settleOwnerFollowedMark({ host, joined, childSessionId, steered });

  if (steered.mode === 'duplicate') {
    return {
      taskId: await resolveActiveTaskId(host, steered.turnId, {
        toolCtx,
        childSessionId,
        sourceTaskId,
        allowTerminal: true,
      }),
      mode: steered.mode,
      subSessionId: childSessionId,
      subTurnId: steered.turnId,
    };
  }
  if (!admittedTaskId) {
    throw appendError(`task_append admission did not produce a task mapping: ${steered.turnId}`, {
      status: 409,
      code: 'TASK_APPEND_ACTIVE_TURN_UNMAPPED',
      taskId: sourceTaskId,
    });
  }

  if (steered.mode === 'activated') {
    activation.registerCompletion({ turnId: steered.turnId, completion: steered.completion });
  }
  return {
    taskId: admittedTaskId,
    mode: steered.mode,
    subSessionId: childSessionId,
    subTurnId: steered.turnId,
  };
}

/** The user round a steered `preDelivery` mapped this call to. */
interface JoinedRound {
  readonly taskId: string;
  readonly turnId: string;
  /** The owner-followed mark this call wrote; absent when the row already had one. */
  readonly markedAtMs?: number;
}

/**
 * Settles the owner-followed mark of the row a steered `preDelivery` joined. When
 * the steer landed on that same Turn the mark is confirmed as this call's own, so
 * another call that marked the row and then failed cannot take it back. Otherwise
 * the mark is taken back, but only if this call wrote it: a mark left on a round
 * nothing steered into would wake the owner once more for a round the user is
 * already reading, while a mark another call wrote still promises that call's
 * wake-up.
 */
async function settleOwnerFollowedMark(input: {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly joined: JoinedRound | undefined;
  readonly childSessionId: string;
  /** Absent when the call threw, so nothing reached the marked row. */
  readonly steered?: ConversationSteerResult;
}): Promise<void> {
  const { host, joined, childSessionId, steered } = input;
  if (!joined) return;
  const round = { host, taskId: joined.taskId, childSessionId, turnId: joined.turnId };
  if (steered?.mode === 'steered' && steered.turnId === joined.turnId) {
    await confirmOwnerFollowedAppend({ ...round, markedAtMs: joined.markedAtMs });
    return;
  }
  if (joined.markedAtMs === undefined) return;
  await unmarkOwnerFollowedAppend({
    ...round,
    markedAtMs: joined.markedAtMs,
    reason: steered ? `steer_${steered.mode}_${steered.turnId}` : 'steer_rejected',
  });
}

function requireAppendConversation(
  host: LocalTaskRunnerHostWithSessionLookup,
  sourceTaskId: string,
): RuntimeConversation {
  if (!host.runtimeConversation) {
    throw appendError('Runtime Conversation is unavailable for task_append.', {
      status: 503,
      code: 'TASK_APPEND_UNAVAILABLE',
      taskId: sourceTaskId,
    });
  }
  return host.runtimeConversation;
}

/** §8.1: the task row itself decides whether this caller may append at all. */
function requireAppendableTask(
  task: BackgroundTask | undefined,
  toolCtx: LocalRuntimeToolContext,
  sourceTaskId: string,
): BackgroundTask & { childSessionId: string } {
  if (!task) {
    throw appendError(`Local background task not found: ${sourceTaskId}`, {
      status: 404,
      code: 'TASK_NOT_FOUND',
      taskId: sourceTaskId,
    });
  }
  if (task.ownerSessionId !== toolCtx.sessionId) {
    throw appendError(`Local background task is owned by another session: ${sourceTaskId}`, {
      status: 403,
      code: 'TASK_APPEND_FORBIDDEN',
      taskId: sourceTaskId,
    });
  }
  if (task.kind !== 'subagent') {
    throw appendError(`Local background task cannot be appended to: ${sourceTaskId}`, {
      status: 409,
      code: 'TASK_APPEND_UNSUPPORTED',
      taskId: sourceTaskId,
    });
  }
  const childSessionId = task.metadata?.childSessionId;
  if (typeof childSessionId !== 'string' || !childSessionId) {
    throw appendError(`Local background task has no child session: ${sourceTaskId}`, {
      status: 409,
      code: 'TASK_APPEND_UNSUPPORTED',
      taskId: sourceTaskId,
    });
  }
  return { ...task, childSessionId };
}

async function getChildSession(
  conversation: RuntimeConversation,
  childSessionId: string,
  sourceTaskId: string,
): Promise<ConversationSession> {
  let child: ConversationSession | undefined;
  try {
    child = await conversation.query.getSession(childSessionId);
  } catch (error: unknown) {
    throw toAppendFailure(error, sourceTaskId);
  }
  if (!child) {
    throw appendError(`Task child session not found: ${childSessionId}`, {
      status: 404,
      code: 'TASK_CHILD_NOT_FOUND',
      taskId: sourceTaskId,
    });
  }
  return child;
}

/**
 * §8.2: task metadata alone is not trusted. The Session V2 facts must still
 * describe a caller-owned, unarchived direct task child.
 */
function requireDirectTaskChild(
  child: ConversationSession,
  toolCtx: LocalRuntimeToolContext,
  sourceTaskId: string,
): void {
  const isDirectTaskChild =
    child.parentSessionId === toolCtx.sessionId && isDirectTaskChildSession(child);
  if (!isDirectTaskChild) {
    throw appendError(
      `Task child session is not a direct task child of this session: ${child.sessionId}`,
      { status: 409, code: 'TASK_CHILD_INVALID', taskId: sourceTaskId },
    );
  }
  if (child.archived) {
    throw appendError(`Task child session is archived: ${child.sessionId}`, {
      status: 409,
      code: 'TASK_CHILD_ARCHIVED',
      taskId: sourceTaskId,
    });
  }
}

function throwIfAbortedBeforeAdmission(
  signal: AbortSignal | undefined,
  sourceTaskId: string,
): void {
  if (!signal?.aborted) return;
  throw appendError('task_append was aborted before Turn admission.', {
    status: 409,
    code: 'TASK_APPEND_ABORTED',
    taskId: sourceTaskId,
  });
}

async function steerChild(args: {
  conversation: RuntimeConversation;
  sessionId: string;
  toolCtx: LocalRuntimeToolContext;
  content: string;
  requestedTurnId: string;
  sourceTaskId: string;
  preDelivery: NonNullable<ConversationSteerInput['preDelivery']>;
}): Promise<Exclude<ConversationSteerResult, { readonly mode: 'queued' }>> {
  let result: ConversationSteerResult;
  try {
    result = await args.conversation.ingress.steer({
      sessionId: args.sessionId,
      source: 'task',
      producerId: args.toolCtx.sessionId,
      idempotencyKey: appendIdempotencyKey(args.toolCtx),
      requestedTurnId: args.requestedTurnId,
      message: { content: args.content, attachments: [] },
      preDelivery: args.preDelivery,
    });
  } catch (error) {
    const occupancy = isSubagentConcurrencyLimitRejection(error)
      ? await readTaskOccupancy(args.conversation, args.toolCtx.sessionId)
      : undefined;
    throw toAppendFailure(error, args.sourceTaskId, occupancy);
  }
  // Only a user side message (raceFallback) is ever queued; task_append binds one Turn.
  if (result.mode === 'queued') throw new Error(`task_append was queued: ${result.turnId}`);
  return result;
}

/**
 * §7.4: stable per tool call. Content is deliberately excluded so a replay of
 * one call is a duplicate while two distinct calls are both admitted. The UUID
 * fallback only exists for legacy fixtures without a toolCallId.
 */
function appendIdempotencyKey(toolCtx: LocalRuntimeToolContext): string {
  return `task-append:${toolCtx.turnId}:${toolCtx.toolCallId ?? randomUUID()}`;
}

/** The statuses a live append round can be in; `isMappableActiveTask` allows no others. */
const ACTIVE_TASK_STATUSES = ['queued', 'running', 'stopping'] as const;

/** Bound on the terminal-inclusive `subTurnId` walk; past it the Turn is unmappable. */
const TERMINAL_SUBTURN_LOOKUP_MAX_PAGES = 20;

interface ActiveTaskMappingContext {
  readonly toolCtx: LocalRuntimeToolContext;
  readonly childSessionId: string;
  readonly allowTerminal?: boolean;
}

/** The ownership checks a candidate row must pass, whichever lookup found it. */
function isMappableActiveTask(
  task: BackgroundTask | undefined,
  context: ActiveTaskMappingContext,
): boolean {
  return (
    task !== undefined &&
    task.ownerSessionId === context.toolCtx.sessionId &&
    task.kind === 'subagent' &&
    task.metadata?.childSessionId === context.childSessionId &&
    (context.allowTerminal === true || !isTerminalTaskStatus(task.status))
  );
}

/**
 * The row that recorded this exact Turn as its own round. Needed because a
 * user-resumed round may run under the client's Turn id, which carries no
 * `turn_task_bg_` prefix to decode. Scoped to the caller's own subagent rows and
 * re-checked by `isMappableActiveTask`, so a row of another Session or child can
 * never be reached through this path.
 */
async function findTaskBySubTurnId(
  host: LocalTaskRunnerHostWithSessionLookup,
  turnId: string,
  context: ActiveTaskMappingContext,
): Promise<string | undefined> {
  const match = await findOwnerSubagentTask(
    host,
    context.toolCtx.sessionId,
    (task) => task.metadata?.subTurnId === turnId && isMappableActiveTask(task, context),
    // A live mapping only ever names a row that has not ended, so the terminal
    // rows — the bulk of an owner's history — are left out by the repository
    // instead of being read, decoded and sorted page after page. The terminal
    // fallback is the one walk that still has to see them, and it is bounded.
    context.allowTerminal === true
      ? { maxPages: TERMINAL_SUBTURN_LOOKUP_MAX_PAGES }
      : { statuses: ACTIVE_TASK_STATUSES },
  );
  return match?.taskId;
}

/**
 * §7.2/§7.3: the returned Turn id is only a reversible index. The task row read
 * by primary key stays authoritative, and a Turn that cannot be mapped to a
 * runnable task row of this caller and child is rejected rather than guessed.
 * A Turn whose id is not the `turn_task_bg_` form falls back to the row that
 * recorded it in `metadata.subTurnId`, under the very same ownership checks.
 */
async function resolveActiveTaskId(
  host: LocalTaskRunnerHostWithSessionLookup,
  turnId: string,
  context: ActiveTaskMappingContext & { readonly sourceTaskId: string },
): Promise<string> {
  const activeTaskId = taskIdFromTurnId(turnId);
  const activeTask = activeTaskId ? await host.backgroundTaskService.get(activeTaskId) : undefined;
  if (activeTaskId !== undefined && isMappableActiveTask(activeTask, context)) return activeTaskId;
  const bySubTurnId = await findTaskBySubTurnId(host, turnId, context);
  if (bySubTurnId) return bySubTurnId;
  throw appendError(
    `task_append could not map the active Turn to a task of this session: ${turnId}`,
    { status: 409, code: 'TASK_APPEND_ACTIVE_TURN_UNMAPPED', taskId: context.sourceTaskId },
  );
}

function toAppendFailure(
  error: unknown,
  sourceTaskId: string,
  occupancy?: ConversationTaskOccupancy,
): unknown {
  if (error instanceof LocalTaskAppendError) return error;
  if (error instanceof ConversationTurnRejectedError) {
    return mapTurnRejection(error, sourceTaskId, occupancy);
  }
  if (isRuntimeConversationUnavailableError(error) || isRuntimeConversationShutdownError(error)) {
    return appendError('Runtime Conversation is unavailable for task_append.', {
      status: 503,
      code: 'TASK_APPEND_UNAVAILABLE',
      taskId: sourceTaskId,
    });
  }
  return error;
}

function mapTurnRejection(
  error: ConversationTurnRejectedError,
  sourceTaskId: string,
  occupancy: ConversationTaskOccupancy | undefined,
): LocalTaskAppendError {
  if (isSubagentConcurrencyLimitRejection(error)) {
    return appendError(localTaskAdmissionFailure(error, occupancy).errorMessage, {
      status: 409,
      code: SUBAGENT_CONCURRENCY_LIMIT_ERROR_CODE,
      taskId: sourceTaskId,
    });
  }
  if (error.reason === 'invalid-session') {
    return appendError(`Task child session not found: ${error.sessionId}`, {
      status: 404,
      code: 'TASK_CHILD_NOT_FOUND',
      taskId: sourceTaskId,
    });
  }
  if (error.reason === 'policy:worktree:cleaned') {
    return appendError(
      `The worktree of task child session ${error.sessionId} was cleaned up automatically. The user must restore it in MiniMax Code Desktop; do not retry.`,
      { status: 409, code: 'TASK_CHILD_WORKTREE_CLEANED', taskId: sourceTaskId },
    );
  }
  if (error.reason === 'session-deleting') {
    return appendError(`Task child session is being deleted: ${error.sessionId}`, {
      status: 409,
      code: 'TASK_CHILD_DELETING',
      taskId: sourceTaskId,
    });
  }
  return appendError(`task_append admission was rejected: ${error.sessionId} (${error.reason})`, {
    status: 409,
    code: 'TASK_APPEND_REJECTED',
    taskId: sourceTaskId,
  });
}

function appendError(
  message: string,
  details: { status: number; code: string; taskId: string },
): LocalTaskAppendError {
  return new LocalTaskAppendError(message, details);
}

async function requirePlanModeReadOnlyAppend(input: {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly conversation: RuntimeConversation;
  readonly callerSessionId: string;
  readonly childSession: ConversationSession;
  readonly sourceTask: BackgroundTask & { childSessionId: string };
  readonly sourceTaskId: string;
}): Promise<void> {
  const getSessionById =
    typeof input.host.getSessionById === 'function'
      ? (id: string) => input.host.getSessionById(id)
      : undefined;
  const planRestricted = await isPlanRestrictedParentSession(
    {
      ...(getSessionById ? { getSessionById } : {}),
      runtimeConversation: input.conversation,
    },
    { sessionId: input.callerSessionId },
  );
  if (!planRestricted) return;
  const appendChildId = extractOwnedUnscopedPlanAppendChildSessionId(
    input.sourceTask,
    input.callerSessionId,
  );
  const allowed =
    appendChildId === input.childSession.sessionId &&
    (await isTrustedPlanReadOnlyChildSession(
      createPlanDelegationLookupSources({
        getSession: async (id) =>
          id === input.childSession.sessionId
            ? input.childSession
            : ((await getSessionById?.(id)) ?? (await input.conversation.query.getSession(id))),
        ...(input.host.getSessionAgentDefinition
          ? { getSessionAgentDefinition: input.host.getSessionAgentDefinition }
          : {}),
        ...(input.host.agentResolver ? { agents: input.host.agentResolver } : {}),
      }),
      input.callerSessionId,
      input.childSession.sessionId,
    ));
  if (!allowed) {
    throw appendError(
      "Plan Mode policy denied task_append: only this session's own trusted built-in read-only subagents (explore or verifier) may be continued while Plan Mode is active.",
      {
        status: 403,
        code: PLAN_MODE_READ_ONLY_DELEGATION_CODE,
        taskId: input.sourceTaskId,
      },
    );
  }
}
