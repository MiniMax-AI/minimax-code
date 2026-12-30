import { createBackgroundTaskId } from '../../../infra/legacy-db/background-task-contracts.js';
import { createLocalSubagentTaskRow } from './subagent-task-row.js';
import { persistLocalSubagentTaskTerminal } from '../delivery/terminal.js';
import { taskTurnId } from './turn-id.js';
import type {
  LocalRuntimeToolContext,
  LocalTaskBackgroundStartResult,
  LocalTaskToolInput,
  LocalTaskRunResult,
} from '@mavis/agent-tools/desktop';

import { createSubagentFinishTelemetrySink, type LocalTaskTargetFacts } from '../../agent/index.js';
import { logger } from '../../../infra/logging/logger.js';
import { resolveV2SessionArtifactPathsSync } from '../../../infra/legacy-db/v2-session-artifacts.js';
import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';
import {
  isSubagentConcurrencyLimitRejection,
  localTaskAdmissionFailure,
  logTaskAdmissionRejectedAfterPrecheck,
  precheckTaskConcurrency,
  readTaskOccupancy,
  runInjectedConversationTaskTurn,
} from '../shared-task/injected-conversation-task-turn.js';
import { requireTaskConversation } from '../shared-task/local-task-host.js';
import type { PluginSpawnOrigin } from '@mavis/background-task/local';
import type { LocalTaskRunnerHostWithSessionLookup } from '../task-host-contracts.js';
import { normalizeLocalTaskInput, taskModelSelectionFor } from '../shared-task/local-task-input.js';
import {
  isPlanModeReadOnlyTaskTarget,
  isPlanRestrictedParentSession,
  PLAN_MODE_READ_ONLY_DELEGATION_CODE,
  planModeTaskDenialMessage,
  resolveLocalTaskAgentTarget,
  TaskDispatchNotAllowedError,
  taskSessionOwner,
  taskTargetPresentation,
} from '../shared-task/local-task-subagents.js';
import { admitBackgroundTask } from './lifecycle.js';

export async function startBackgroundLocalTask(input: {
  host: LocalTaskRunnerHostWithSessionLookup;
  parentSession: LocalSessionRecord;
  toolCtx: LocalRuntimeToolContext;
  taskInput: LocalTaskToolInput;
  signal?: AbortSignal;
  /** Set by `ctx.agent.spawn`; see `PluginSpawnOrigin`. */
  spawnedBy?: PluginSpawnOrigin;
}): Promise<LocalTaskBackgroundStartResult> {
  if (input.signal?.aborted) throw new Error('Operation aborted');
  const controller = new AbortController();
  const admission = admitBackgroundTask(input.host, (reason) => controller.abort(reason));
  try {
    return await startAdmittedBackgroundLocalTask(input, admission, controller.signal);
  } finally {
    admission.release();
  }
}

async function startAdmittedBackgroundLocalTask(
  input: Parameters<typeof startBackgroundLocalTask>[0],
  admission: ReturnType<typeof admitBackgroundTask>,
  shutdownSignal: AbortSignal,
): Promise<LocalTaskBackgroundStartResult> {
  const prepared = await prepareAdmittedTask(input, admission, shutdownSignal);
  if ('result' in prepared) return prepared.result;
  return startTaskTurn(prepared.setup, admission);
}

async function prepareAdmittedTask(
  input: Parameters<typeof startBackgroundLocalTask>[0],
  admission: ReturnType<typeof admitBackgroundTask>,
  shutdownSignal: AbortSignal,
): Promise<{ setup: TaskTurnSetup } | { result: LocalTaskBackgroundStartResult }> {
  const taskInput = normalizeLocalTaskInput(input.taskInput);
  requireTaskConversation(input.host);
  let target: Awaited<ReturnType<typeof resolveLocalTaskAgentTarget>>;
  try {
    target = await resolveLocalTaskAgentTarget(
      input.host,
      taskInput.agent_name,
      input.toolCtx.pluginAgents,
    );
  } catch (error) {
    // Rejected before the task id exists, so no task row and no child Session.
    if (error instanceof TaskDispatchNotAllowedError) {
      return { result: { status: 'failed', errorMessage: error.message } };
    }
    throw error;
  }
  throwIfShuttingDown(shutdownSignal);
  if (!target) {
    return { result: { status: 'failed', errorMessage: `Unknown agent: ${taskInput.agent_name}` } };
  }
  const gated = await enforcePlanBackgroundTaskTarget(input, target);
  if (gated) return { result: gated };
  // Admission needs the child Session to find its parent, so a full parent is
  // checked here first to avoid leaving an empty child Session behind.
  const precheckFailure = await precheckTaskConcurrency({
    conversation: input.host.runtimeConversation,
    parentSessionId: input.parentSession.sessionId,
    requestedAgentName: target.requestedName,
  });
  if (precheckFailure) {
    return {
      result: {
        status: 'failed',
        ...precheckFailure,
        ...taskTargetPresentation(target),
      },
    };
  }
  const taskId = createBackgroundTaskId();
  admission.identify(taskId);
  const turnId = taskTurnId(taskId);
  await createLocalSubagentTaskRow({
    host: input.host,
    taskId,
    turnId,
    executionMode: 'background',
    ownerSessionId: input.parentSession.sessionId,
    toolCtx: input.toolCtx,
    taskInput,
    target,
    ...(input.spawnedBy ? { spawnedBy: input.spawnedBy } : {}),
  });
  if (shutdownSignal.aborted) {
    return {
      result: await cancelAdmittedTaskSetup({
        input,
        target,
        taskId,
        turnId,
        shutdownSignal,
      }),
    };
  }
  return createAdmittedTaskSession({
    input,
    target,
    taskInput,
    taskId,
    turnId,
    shutdownSignal,
  });
}

async function enforcePlanBackgroundTaskTarget(
  input: Parameters<typeof startBackgroundLocalTask>[0],
  target: LocalTaskTargetFacts,
): Promise<LocalTaskBackgroundStartResult | undefined> {
  const planRestricted = await isPlanRestrictedParentSession(input.host, input.parentSession);
  if (!planRestricted) return undefined;
  if (await isPlanModeReadOnlyTaskTarget(input.host.agentResolver, target)) return undefined;
  return {
    status: 'failed',
    errorCode: PLAN_MODE_READ_ONLY_DELEGATION_CODE,
    errorMessage: planModeTaskDenialMessage(target.requestedName),
    ...taskTargetPresentation(target),
  };
}

function backgroundTaskSessionFields(
  startInput: Parameters<typeof startBackgroundLocalTask>[0],
  taskInput: LocalTaskToolInput,
) {
  const taskModelSelection = taskModelSelectionFor(taskInput);
  return {
    ...(taskModelSelection ? { taskModelSelection } : {}),
    // Only the Task tool chain sets this; a plugin `ctx.agent.spawn` is not the Task tool.
    ...(startInput.spawnedBy
      ? {}
      : {
          taskToolEntry: {
            runInBackground: true,
            ...(startInput.toolCtx.turnId ? { parentTurnId: startInput.toolCtx.turnId } : {}),
            ...(startInput.toolCtx.toolCallId ? { toolCallId: startInput.toolCtx.toolCallId } : {}),
          },
        }),
  };
}

async function createAdmittedTaskSession(input: {
  readonly input: Parameters<typeof startBackgroundLocalTask>[0];
  readonly target: LocalTaskTargetFacts;
  readonly taskInput: LocalTaskToolInput;
  readonly taskId: string;
  readonly turnId: string;
  readonly shutdownSignal: AbortSignal;
}): Promise<{ setup: TaskTurnSetup } | { result: LocalTaskBackgroundStartResult }> {
  const { input: startInput, target, taskInput, taskId, turnId, shutdownSignal } = input;
  let childSession: LocalSessionRecord | undefined;
  try {
    childSession = await startInput.host.agentRoutes.createSession({
      ...taskSessionOwner(target),
      workspaceDir:
        startInput.parentSession.workspaceDir || startInput.host.resolveDefaultWorkspaceDir(),
      sessionType: 'branch',
      sessionKind: 'task',
      parentSessionId: startInput.parentSession.sessionId,
      title: taskInput.description,
      visibility: 'hidden',
      purpose: `local-background-task:${taskId}`,
      runLocation: startInput.parentSession.runLocation,
      appMode: startInput.parentSession.appMode,
      isDefaultWorkspace: startInput.parentSession.isDefaultWorkspace,
      ...backgroundTaskSessionFields(startInput, taskInput),
    });
    if (!shutdownSignal.aborted) {
      await startInput.host.backgroundTaskService.patch(taskId, {
        status: 'running',
        startedAt: startInput.host.nowMs(),
        metadata: {
          childSessionId: childSession.sessionId,
          subTurnId: turnId,
          agentName: target.resolvedAgentName,
        },
      });
      if (!shutdownSignal.aborted) {
        return {
          setup: { input: startInput, target, taskId, turnId, childSession, shutdownSignal },
        };
      }
    }
  } catch (error) {
    if (!shutdownSignal.aborted) {
      return { result: await failAdmittedTaskSetup({ ...input, childSession, error }) };
    }
  }
  // Shutdown won somewhere in setup. The canceled terminal is written once and
  // outside the try, so a failed write reaches the caller instead of being
  // caught and written again.
  return {
    result: await cancelAdmittedTaskSetup({
      input: startInput,
      target,
      taskId,
      turnId,
      childSession,
      shutdownSignal,
    }),
  };
}

/**
 * The row exists but the task never reached its start ACK, so the owner is
 * told synchronously through <task_error task_id> and the row is closed here
 * instead of waiting for a background delivery that will never run.
 */
async function failAdmittedTaskSetup(input: {
  readonly input: Parameters<typeof startBackgroundLocalTask>[0];
  readonly target: LocalTaskTargetFacts;
  readonly taskId: string;
  readonly turnId: string;
  readonly childSession?: LocalSessionRecord;
  readonly error: unknown;
}): Promise<LocalTaskBackgroundStartResult> {
  const { target, taskId, turnId, childSession, error } = input;
  await persistLocalSubagentTaskTerminal({
    host: input.input.host,
    taskId,
    result: { failure: error },
    delivery: 'already-delivered',
  });
  return {
    status: 'failed',
    ...taskTargetPresentation(target),
    taskId,
    ...(childSession ? { subSessionId: childSession.sessionId } : {}),
    subTurnId: turnId,
    errorMessage: error instanceof Error ? error.message : String(error),
  };
}

interface TaskTurnSetup {
  input: Parameters<typeof startBackgroundLocalTask>[0];
  target: LocalTaskTargetFacts;
  taskId: string;
  turnId: string;
  childSession: LocalSessionRecord;
  shutdownSignal: AbortSignal;
}

async function startTaskTurn(
  setup: TaskTurnSetup,
  admission: ReturnType<typeof admitBackgroundTask>,
): Promise<LocalTaskBackgroundStartResult> {
  const {
    input,
    target,
    taskId,
    turnId,
    childSession: startedChildSession,
    shutdownSignal,
  } = setup;
  const requireImmediateAdmission = input.host.useImmediateTaskAdmission === true;
  let admitted = false;
  let resolveAdmission!: () => void;
  let rejectAdmission!: (error: unknown) => void;
  const admissionAck = requireImmediateAdmission
    ? new Promise<void>((resolve, reject) => {
        resolveAdmission = resolve;
        rejectAdmission = reject;
      })
    : undefined;
  const execution = runBackgroundLocalTaskTurn({
    host: input.host,
    taskId,
    childSession: startedChildSession,
    turnId,
    prompt: normalizeLocalTaskInput(input.taskInput).prompt,
    target,
    requestedAgentName: target.requestedName,
    toolCtx: input.toolCtx,
    signal: shutdownSignal,
    requireImmediateAdmission,
    allowQueue: !requireImmediateAdmission,
    ...(requireImmediateAdmission
      ? {
          onAdmitted: () => {
            admitted = true;
            resolveAdmission();
          },
        }
      : {}),
  });
  const settled = (async () => {
    try {
      await execution;
      if (admissionAck && !admitted) {
        rejectAdmission(new Error('Task child Turn finished before admission.'));
      }
    } catch (error) {
      warnTaskRunnerFailure(setup, error);
      if (admissionAck && !admitted) {
        rejectAdmission(error);
        return;
      }
      throw error;
    }
  })();
  if (admissionAck) {
    try {
      await admissionAck;
    } catch (error) {
      await settled;
      return failTaskAdmission(setup, error);
    }
  }
  admission.bind(settled);
  const concurrency = await readTaskOccupancy(
    input.host.runtimeConversation,
    input.parentSession.sessionId,
  );
  return {
    status: 'started',
    ...taskTargetPresentation(target),
    taskId,
    subSessionId: startedChildSession.sessionId,
    subTurnId: turnId,
    ...(concurrency
      ? { concurrency: { active: concurrency.active, limit: concurrency.limit } }
      : {}),
  };
}

function warnTaskRunnerFailure(setup: TaskTurnSetup, error: unknown): void {
  try {
    setup.input.host.matrixLogger?.warn(
      { sessionId: setup.childSession.sessionId, turnId: setup.turnId },
      `Local background task runner failed after error handling: ${error instanceof Error ? error.message : String(error)}`,
    );
  } catch {
    // Diagnostics must not prevent admission failure reporting or shutdown drain.
  }
}

async function failTaskAdmission(
  setup: TaskTurnSetup,
  error: unknown,
): Promise<LocalTaskBackgroundStartResult> {
  const { input, target, taskId, turnId, childSession, shutdownSignal } = setup;
  input.toolCtx.pluginSubagentLifecycle?.cancel(childSession.sessionId);
  if (shutdownSignal.aborted) return cancelAdmittedTaskSetup(setup);
  const concurrencyRejected = isSubagentConcurrencyLimitRejection(error);
  const occupancy = concurrencyRejected
    ? await readTaskOccupancy(input.host.runtimeConversation, input.parentSession.sessionId)
    : undefined;
  if (concurrencyRejected) {
    logTaskAdmissionRejectedAfterPrecheck({
      parentSessionId: input.parentSession.sessionId,
      taskId,
      childSessionId: childSession.sessionId,
      occupancy,
    });
  }
  const admissionFailure = localTaskAdmissionFailure(error, occupancy);
  const failure: LocalTaskRunResult = {
    status: 'failed',
    requestedAgentName: target.requestedName,
    resolvedAgentName: target.resolvedAgentName,
    taskId,
    subSessionId: childSession.sessionId,
    subTurnId: turnId,
    ...admissionFailure,
  };
  await persistLocalSubagentTaskTerminal({
    host: input.host,
    taskId,
    result: failure,
    delivery: 'already-delivered',
  });
  return {
    status: 'failed',
    ...taskTargetPresentation(target),
    taskId,
    subSessionId: childSession.sessionId,
    subTurnId: turnId,
    ...admissionFailure,
  };
}

async function cancelAdmittedTaskSetup(input: {
  readonly input: Parameters<typeof startBackgroundLocalTask>[0];
  readonly target: LocalTaskTargetFacts;
  readonly taskId: string;
  readonly turnId: string;
  readonly childSession?: LocalSessionRecord;
  readonly shutdownSignal: AbortSignal;
}): Promise<LocalTaskBackgroundStartResult> {
  const errorMessage = abortReason(input.shutdownSignal);
  const result: LocalTaskRunResult = {
    status: 'aborted',
    requestedAgentName: input.target.requestedName,
    resolvedAgentName: input.target.resolvedAgentName,
    taskId: input.taskId,
    subTurnId: input.turnId,
    ...(input.childSession ? { subSessionId: input.childSession.sessionId } : {}),
    errorMessage,
  };
  await persistLocalSubagentTaskTerminal({
    host: input.input.host,
    taskId: input.taskId,
    result,
    delivery: 'already-delivered',
  });
  return {
    status: 'failed',
    ...taskTargetPresentation(input.target),
    taskId: input.taskId,
    subTurnId: input.turnId,
    ...(input.childSession ? { subSessionId: input.childSession.sessionId } : {}),
    errorMessage,
  };
}

function throwIfShuttingDown(signal: AbortSignal): void {
  if (signal.aborted) throw new Error(abortReason(signal));
}

function abortReason(signal: AbortSignal): string {
  return signal.reason instanceof Error ? signal.reason.message : String(signal.reason);
}

async function runBackgroundLocalTaskTurn(input: {
  host: LocalTaskRunnerHostWithSessionLookup;
  taskId: string;
  childSession: LocalSessionRecord;
  turnId: string;
  prompt: string;
  target: LocalTaskTargetFacts;
  requestedAgentName: string;
  toolCtx: LocalRuntimeToolContext;
  signal: AbortSignal;
  requireImmediateAdmission: boolean;
  allowQueue: boolean;
  onAdmitted?: () => void;
}): Promise<void> {
  const result = await executeBackgroundTaskTurn(input);
  if ('failure' in result || result.status !== 'succeeded') {
    input.toolCtx.pluginSubagentLifecycle?.cancel(input.childSession.sessionId);
  }
  await persistLocalSubagentTaskTerminal({
    host: input.host,
    taskId: input.taskId,
    result,
    delivery: 'schedule',
  });
}

async function executeBackgroundTaskTurn(
  input: Parameters<typeof runBackgroundLocalTaskTurn>[0],
): Promise<
  Awaited<ReturnType<typeof runInjectedConversationTaskTurn>> | { readonly failure: unknown }
> {
  let admitted = false;
  let result:
    | Awaited<ReturnType<typeof runInjectedConversationTaskTurn>>
    | { readonly failure: unknown };
  try {
    const conversation = requireTaskConversation(input.host);
    const pluginStartContext = await input.toolCtx.pluginSubagentLifecycle?.start(
      {
        childSessionId: input.childSession.sessionId,
        childTurnId: input.turnId,
        agentId: input.childSession.sessionId,
        agentType: input.target.resolvedAgentName,
        agentTranscriptPath: resolveV2SessionArtifactPathsSync(
          input.host.configGetter().dataDir,
          input.childSession.sessionId,
          { createdAtMs: input.childSession.createdAtMs },
        ).display,
      },
      input.signal,
    );
    throwIfShuttingDown(input.signal);
    result = await runInjectedConversationTaskTurn({
      conversation,
      childSession: input.childSession,
      turnId: input.turnId,
      prompt: appendPluginHookContext(input.prompt, pluginStartContext),
      source: 'background-task',
      allowQueue: input.allowQueue,
      signal: input.signal,
      requestedAgentName: input.requestedAgentName,
      resolvedAgentName: input.target.resolvedAgentName,
      ...trustedVerifierRole(input.target),
      onFinish: createSubagentFinishTelemetrySink(
        input.host,
        input.target.canonicalRole ?? input.target.resolvedAgentName,
        'background',
      ),
      ...(input.onAdmitted
        ? {
            onAdmitted: () => {
              admitted = true;
              input.onAdmitted?.();
            },
          }
        : {}),
    });
  } catch (error) {
    if (input.requireImmediateAdmission && !admitted) throw error;
    result = taskTurnFailure(input, error);
  }
  if (input.requireImmediateAdmission && !admitted) {
    const message = taskTurnErrorMessage(result);
    throw new Error(message || 'Task child Turn did not reach admission.');
  }
  return result;
}

function trustedVerifierRole(target: LocalTaskTargetFacts) {
  return target.canonicalRole === 'verifier' && target.trustedBuiltin
    ? { agentRole: 'verifier' as const }
    : {};
}

function taskTurnFailure(
  input: Parameters<typeof runBackgroundLocalTaskTurn>[0],
  error: unknown,
): LocalTaskRunResult | { readonly failure: unknown } {
  if (!input.signal.aborted) return { failure: error };
  try {
    logger.warn(
      {
        taskId: input.taskId,
        sessionId: input.childSession.sessionId,
        turnId: input.turnId,
        error,
      },
      'Local background task caught an error during shutdown',
    );
  } catch {
    // Diagnostics must not prevent canceled task persistence or shutdown drain.
  }
  return {
    status: 'aborted',
    requestedAgentName: input.requestedAgentName,
    resolvedAgentName: input.target.resolvedAgentName,
    subSessionId: input.childSession.sessionId,
    subTurnId: input.turnId,
    errorMessage: abortReason(input.signal),
  };
}

function taskTurnErrorMessage(
  result: LocalTaskRunResult | { readonly failure: unknown },
): string | undefined {
  if ('failure' in result)
    return result.failure instanceof Error ? result.failure.message : String(result.failure);
  return result.errorMessage;
}

function appendPluginHookContext(prompt: string, context: string | undefined): string {
  return context?.trim()
    ? `${prompt}\n\n<plugin-hook-context>\n${context.trim()}\n</plugin-hook-context>`
    : prompt;
}
