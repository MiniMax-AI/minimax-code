import type {
  LocalRuntimeToolContext,
  LocalTaskAdapter,
  LocalTaskRunResult,
  LocalTaskToolInput,
} from '@mavis/agent-tools/desktop';

import { createSubagentFinishTelemetrySink } from '../../agent/index.js';
import { createBackgroundTaskId } from '../../../infra/legacy-db/background-task-contracts.js';
import {
  createLocalSubagentTaskRow,
  persistLocalSubagentTaskTerminal,
  taskTurnId,
  isSubagentConcurrencyLimitRejection,
  localTaskAdmissionFailure,
  logTaskAdmissionRejectedAfterPrecheck,
  precheckTaskConcurrency,
  readTaskOccupancy,
  runInjectedConversationTaskTurn,
  requireTaskConversation,
  normalizeLocalTaskInput,
  taskModelSelectionFor,
  isPlanModeReadOnlyTaskTarget,
  isPlanRestrictedParentSession,
  PLAN_MODE_READ_ONLY_DELEGATION_CODE,
  planModeTaskDenialMessage,
  resolveLocalTaskAgentTarget,
  TaskDispatchNotAllowedError,
  taskSessionOwner,
  taskTargetPresentation,
} from '../../background-bash/index.js';
import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';
import type { LocalTaskRunnerHostWithSessionLookup } from '../../background-bash/index.js';
import { resolveV2SessionArtifactPathsSync } from '../../../infra/legacy-db/v2-session-artifacts.js';

export type { LocalTaskRunnerHostWithSessionLookup } from '../../background-bash/index.js';

export async function runForegroundLocalTask(input: {
  host: LocalTaskRunnerHostWithSessionLookup;
  parentSession: LocalSessionRecord;
  toolCtx: LocalRuntimeToolContext;
  taskInput: LocalTaskToolInput;
  /** Submitter-owned provenance forwarded verbatim into the child Turn's origin. */
  origin?: unknown;
  /** Trusted host gate, awaited before observers, plugin hooks, or the first child Turn. */
  prepareChild?: (input: {
    readonly subSessionId: string;
    readonly subTurnId: string;
  }) => Promise<void>;
  /** Best-effort observation after the child Session becomes queryable. */
  onChildStarted?: Parameters<LocalTaskAdapter['runForeground']>[3];
  signal?: AbortSignal;
}): Promise<LocalTaskRunResult> {
  if (input.signal?.aborted) throw new Error('Operation aborted');
  const taskInput = normalizeLocalTaskInput(input.taskInput);
  const conversation = requireTaskConversation(input.host);
  let target: Awaited<ReturnType<typeof resolveLocalTaskAgentTarget>>;
  try {
    target = await resolveLocalTaskAgentTarget(
      input.host,
      taskInput.agent_name,
      input.toolCtx.pluginAgents,
    );
  } catch (error) {
    // Rejected before admission, so no task row and no child Session exist.
    if (error instanceof TaskDispatchNotAllowedError) {
      return {
        status: 'failed',
        requestedAgentName: taskInput.agent_name,
        errorMessage: error.message,
      };
    }
    throw error;
  }
  if (!target) {
    // No runnable target, so there is nothing to track: the failure carries no
    // task handle because no task row was ever created.
    return {
      status: 'failed',
      requestedAgentName: taskInput.agent_name,
      errorMessage: `Unknown agent: ${taskInput.agent_name}`,
    };
  }
  const planRestricted = await isPlanRestrictedParentSession(input.host, input.parentSession);
  if (planRestricted && !(await isPlanModeReadOnlyTaskTarget(input.host.agentResolver, target))) {
    return {
      status: 'failed',
      requestedAgentName: target.requestedName,
      resolvedAgentName: target.resolvedAgentName,
      ...taskTargetPresentation(target),
      errorCode: PLAN_MODE_READ_ONLY_DELEGATION_CODE,
      errorMessage: planModeTaskDenialMessage(target.requestedName),
    };
  }
  // Admission needs the child Session to find its parent, so a full parent is
  // checked here first to avoid leaving an empty child Session behind.
  const precheckFailure = await precheckTaskConcurrency({
    conversation: input.host.runtimeConversation,
    parentSessionId: input.parentSession.sessionId,
    requestedAgentName: target.requestedName,
  });
  if (precheckFailure) {
    return {
      status: 'failed',
      requestedAgentName: target.requestedName,
      resolvedAgentName: target.resolvedAgentName,
      ...taskTargetPresentation(target),
      ...precheckFailure,
    };
  }
  return executeForegroundLocalTask(input, taskInput, conversation, target);
}

async function executeForegroundLocalTask(
  input: Parameters<typeof runForegroundLocalTask>[0],
  taskInput: LocalTaskToolInput,
  conversation: NonNullable<LocalTaskRunnerHostWithSessionLookup['runtimeConversation']>,
  target: NonNullable<Awaited<ReturnType<typeof resolveLocalTaskAgentTarget>>>,
): Promise<LocalTaskRunResult> {
  const agentName = target.resolvedAgentName;
  const taskId = createBackgroundTaskId();
  const turnId = taskTurnId(taskId);
  await createLocalSubagentTaskRow({
    host: input.host,
    taskId,
    turnId,
    executionMode: 'foreground',
    ownerSessionId: input.parentSession.sessionId,
    toolCtx: input.toolCtx,
    taskInput,
    target,
  });

  let childSession: LocalSessionRecord | undefined;
  try {
    childSession = await createForegroundChildSession(input, taskInput, target);
    await input.host.backgroundTaskService.patch(taskId, {
      status: 'running',
      startedAt: input.host.nowMs(),
      metadata: { childSessionId: childSession.sessionId, subTurnId: turnId, agentName },
    });
    await prepareForegroundChild(input, childSession.sessionId, turnId);
    notifyChildStarted(input, childSession.sessionId, turnId, target);
    const pluginStartContext = await input.toolCtx.pluginSubagentLifecycle?.start(
      {
        childSessionId: childSession.sessionId,
        childTurnId: turnId,
        agentId: childSession.sessionId,
        agentType: agentName,
        agentTranscriptPath: resolveV2SessionArtifactPathsSync(
          input.host.configGetter().dataDir,
          childSession.sessionId,
          { createdAtMs: childSession.createdAtMs },
        ).display,
      },
      input.signal,
    );
    const result = await runInjectedConversationTaskTurn({
      conversation,
      childSession,
      turnId,
      prompt: appendPluginHookContext(taskInput.prompt, pluginStartContext),
      source: 'task',
      allowQueue: input.host.useImmediateTaskAdmission !== true,
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      requestedAgentName: target.requestedName,
      resolvedAgentName: agentName,
      ...(target.canonicalRole === 'verifier' && target.trustedBuiltin
        ? { agentRole: 'verifier' as const }
        : {}),
      onFinish: createSubagentFinishTelemetrySink(
        input.host,
        target.canonicalRole ?? target.resolvedAgentName,
        'foreground',
      ),
      signal: input.signal,
    });
    await finalizeForegroundTask(input.host, taskId, result, turnId);
    if (result.status !== 'succeeded') cancelChild(input, childSession.sessionId);
    return {
      ...result,
      taskId,
      ...taskTargetPresentation(target),
    };
  } catch (error) {
    cancelChild(input, childSession?.sessionId);
    const occupancy = await readOccupancyIfLimited(input, error, {
      taskId,
      childSessionId: childSession?.sessionId,
    });
    const failure = buildForegroundFailure({
      error,
      target,
      childSession,
      turnId,
      taskId,
      occupancy,
    });
    await finalizeForegroundTask(input.host, taskId, failure, turnId);
    return failure;
  }
}

function createForegroundChildSession(
  input: Parameters<typeof runForegroundLocalTask>[0],
  taskInput: LocalTaskToolInput,
  target: NonNullable<Awaited<ReturnType<typeof resolveLocalTaskAgentTarget>>>,
): Promise<LocalSessionRecord> {
  const taskModelSelection = taskModelSelectionFor(taskInput);
  return input.host.agentRoutes.createSession({
    ...taskSessionOwner(target),
    workspaceDir: input.parentSession.workspaceDir || input.host.resolveDefaultWorkspaceDir(),
    sessionType: 'branch',
    sessionKind: 'task',
    parentSessionId: input.parentSession.sessionId,
    title: taskInput.description,
    visibility: 'hidden',
    purpose: `local-task:${input.toolCtx.turnId}:${input.toolCtx.toolCallId ?? 'tool'}`,
    runLocation: input.parentSession.runLocation,
    appMode: input.parentSession.appMode,
    isDefaultWorkspace: input.parentSession.isDefaultWorkspace,
    ...(taskModelSelection ? { taskModelSelection } : {}),
    // Only the Task tool chain sets this; it is what lets a subagent model rule apply.
    taskToolEntry: {
      runInBackground: false,
      ...(input.toolCtx.turnId ? { parentTurnId: input.toolCtx.turnId } : {}),
      ...(input.toolCtx.toolCallId ? { toolCallId: input.toolCtx.toolCallId } : {}),
    },
  });
}

/** Trusted hosts prepare the child (for example inherited restrictions) before its first Turn. */
async function prepareForegroundChild(
  input: Parameters<typeof runForegroundLocalTask>[0],
  childSessionId: string,
  turnId: string,
): Promise<void> {
  if (!input.prepareChild) return;
  await input.prepareChild({ subSessionId: childSessionId, subTurnId: turnId });
  if (input.signal?.aborted) throw new Error('Operation aborted');
}

async function readOccupancyIfLimited(
  input: Parameters<typeof runForegroundLocalTask>[0],
  error: unknown,
  attempt: { readonly taskId: string; readonly childSessionId: string | undefined },
): Promise<Awaited<ReturnType<typeof readTaskOccupancy>> | undefined> {
  if (!isSubagentConcurrencyLimitRejection(error)) return undefined;
  const occupancy = await readTaskOccupancy(
    input.host.runtimeConversation,
    input.parentSession.sessionId,
  );
  logTaskAdmissionRejectedAfterPrecheck({
    parentSessionId: input.parentSession.sessionId,
    taskId: attempt.taskId,
    childSessionId: attempt.childSessionId,
    occupancy,
  });
  return occupancy;
}

function buildForegroundFailure(input: {
  error: unknown;
  target: NonNullable<Awaited<ReturnType<typeof resolveLocalTaskAgentTarget>>>;
  childSession: LocalSessionRecord | undefined;
  turnId: string;
  taskId: string;
  occupancy: Awaited<ReturnType<typeof readTaskOccupancy>> | undefined;
}): LocalTaskRunResult {
  const { error, target, childSession, turnId, taskId, occupancy } = input;
  return {
    status: 'failed',
    requestedAgentName: target.requestedName,
    resolvedAgentName: target.resolvedAgentName,
    ...taskTargetPresentation(target),
    ...(childSession ? { subSessionId: childSession.sessionId } : {}),
    subTurnId: turnId,
    ...localTaskAdmissionFailure(error, occupancy),
    taskId,
  };
}

function notifyChildStarted(
  input: Parameters<typeof runForegroundLocalTask>[0],
  subSessionId: string,
  subTurnId: string,
  target: NonNullable<Awaited<ReturnType<typeof resolveLocalTaskAgentTarget>>>,
): void {
  try {
    input.onChildStarted?.({
      subSessionId,
      subTurnId,
      ...taskTargetPresentation(target),
    });
  } catch {
    // Diagnostic observation must never change task execution.
  }
}

function cancelChild(
  input: Parameters<typeof runForegroundLocalTask>[0],
  sessionId: string | undefined,
): void {
  if (sessionId) input.toolCtx.pluginSubagentLifecycle?.cancel(sessionId);
}

function appendPluginHookContext(prompt: string, context: string | undefined): string {
  return context?.trim()
    ? `${prompt}\n\n<plugin-hook-context>\n${context.trim()}\n</plugin-hook-context>`
    : prompt;
}

/**
 * The foreground tool result is already the owner-visible delivery, so the row
 * is latched as delivered and must never produce a second
 * background-task-finished wake-up.
 */
async function finalizeForegroundTask(
  host: LocalTaskRunnerHostWithSessionLookup,
  taskId: string,
  result: LocalTaskRunResult,
  turnId: string,
): Promise<void> {
  try {
    await persistLocalSubagentTaskTerminal({
      host,
      taskId,
      result,
      delivery: 'already-delivered',
    });
  } catch (error) {
    // Persistence is the only failure that cannot be reported through the task
    // row itself; the run result still reaches the owner synchronously.
    host.matrixLogger?.warn(
      { sessionId: result.subSessionId ?? '', turnId },
      `Local foreground task ${taskId} could not persist its terminal state: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
