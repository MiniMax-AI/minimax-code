import {
  formatBashExecutionOutcome,
  formatManagedBashFailureOutput,
  formatManagedBashFullOutputReceipt,
  readBashExecutionOutcome,
  type LocalBashExecutionOutcome,
  type LocalBackgroundBashExecutorResult,
  type BackgroundTaskHost,
} from '@mavis/agent-tools/desktop';

import type { BackgroundTaskPatch, TaskOutputRef } from '@mavis/background-task/local';
import type { LocalBackgroundBashCompletion } from './bash-runner-lifecycle.js';
import { BackgroundBashOutputWriter } from './bash-output-writer.js';

export async function settleFailedBackgroundBash(
  input: {
    host: BackgroundTaskHost;
    taskId: string;
    controller: AbortController;
  },
  output: BackgroundBashOutputWriter,
  result: LocalBackgroundBashExecutorResult,
  options: { startedAt: number; watchdogTimedOut: boolean; maxRunMs: number },
): Promise<LocalBackgroundBashCompletion> {
  const { startedAt, watchdogTimedOut } = options;
  const execution = failedExecution(input, output, result, options);
  const errorText = formatBashExecutionOutcome(execution);
  const text =
    watchdogTimedOut || execution.reason === 'output_limit'
      ? `${result.text}\n\n${errorText}`
      : result.text;
  const status = execution.status === 'canceled' ? 'canceled' : 'failed';
  const statusText = watchdogTimedOut ? errorText : `Background bash ${status}: ${errorText}`;
  const terminalText = failureOutput(
    output.streamedOutput,
    result.text === errorText,
    text,
    statusText,
  );
  const outputRef = await output.settleFailure(terminalText);
  const completed = withTaskOutputReceipt(
    { text, details: { ...result.details, execution } },
    output,
    outputRef,
    input.taskId,
  );
  const details = completed.details;
  const terminal = await settleBackgroundBashTask({
    host: input.host,
    output,
    taskId: input.taskId,
    startedAt,
    status,
    outputRef,
    lastError: {
      message: status === 'canceled' ? (execution.cancellationReason ?? errorText) : errorText,
      code: failureCode(execution),
    },
    metadata: { bashDetails: details, outputBytes: output.outputBytes },
  });
  return {
    taskId: input.taskId,
    status,
    text: completed.text,
    details,
    isError: true,
    endedAt: terminal.endedAt,
    durationMs: terminal.durationMs,
    outputBytes: output.outputBytes,
  };
}

export function withTaskOutputReceipt(
  result: LocalBackgroundBashExecutorResult,
  writer: BackgroundBashOutputWriter,
  outputRef: TaskOutputRef | undefined,
  taskId: string,
): LocalBackgroundBashExecutorResult & { details: Record<string, unknown> } {
  const facts = writer.describePersistence(outputRef);
  const details = { ...result.details };
  delete details.fullOutputPath;
  const fullOutputPath =
    facts.persistence === 'complete' && outputRef?.kind === 'file' ? outputRef.uri : undefined;
  const truncated = (details.truncation as { truncated?: boolean } | undefined)?.truncated;
  const receipt = outputReceipt(facts.persistence, !!truncated, taskId);
  return {
    ...result,
    text: receipt ? `${result.text}\n\n${receipt}` : result.text,
    details: {
      ...details,
      ...(fullOutputPath ? { fullOutputPath } : {}),
      ...(details.processOutput
        ? {
            processOutput: { ...(details.processOutput as object), rawOutputPath: fullOutputPath },
          }
        : {}),
      output: { ...(details.output as object), ...facts },
    },
  };
}

export async function settleBackgroundBashTask(input: {
  host: BackgroundTaskHost;
  output: BackgroundBashOutputWriter;
  taskId: string;
  startedAt: number;
  status: LocalBackgroundBashCompletion['status'];
  outputRef?: TaskOutputRef;
  lastError: BackgroundTaskPatch['lastError'];
  metadata: Record<string, unknown>;
}): Promise<{ endedAt: number; durationMs: number }> {
  const endedAt = input.host.nowMs();
  const durationMs = Math.max(0, endedAt - input.startedAt);
  const completion = await input.host.backgroundTaskService.patchIfNotTerminal(input.taskId, {
    status: input.status,
    endedAt,
    ...(input.outputRef ? { outputRef: input.outputRef } : {}),
    lastError: input.lastError,
    metadata: {
      ...input.metadata,
      stopError: undefined,
      durationMs,
      cacheTtlExceeded: durationMs >= 300_000,
    },
  });
  if (!completion.patched) {
    try {
      await patchTerminalBashResult(input.host, input.taskId, input.outputRef, input.metadata);
    } catch (error) {
      input.output.warn('patch terminal', error);
    }
  }
  return { endedAt, durationMs };
}

async function patchTerminalBashResult(
  host: BackgroundTaskHost,
  taskId: string,
  outputRef: TaskOutputRef | undefined,
  metadata: Record<string, unknown>,
): Promise<void> {
  const existing = await host.backgroundTaskService.get(taskId);
  if (!existing) return;
  await host.backgroundTaskService.patch(taskId, {
    ...(outputRef ? { outputRef } : {}),
    metadata: { ...metadata, stopError: undefined },
    endedAt: existing.endedAt ?? host.nowMs(),
  });
}

function failedExecution(
  input: { controller: AbortController },
  output: BackgroundBashOutputWriter,
  result: LocalBackgroundBashExecutorResult,
  { watchdogTimedOut, maxRunMs }: { watchdogTimedOut: boolean; maxRunMs: number },
): LocalBashExecutionOutcome {
  const observed = readBashExecutionOutcome(result.details);
  const execution: LocalBashExecutionOutcome = {
    ...(observed ?? {
      status: 'failed',
      reason: 'unknown',
      exitCode: null,
      message: result.text,
    }),
  };
  if (
    output.limitError &&
    input.controller.signal.reason === output.limitError &&
    observed?.reason !== 'command_timeout'
  ) {
    Object.assign(execution, {
      status: 'failed',
      reason: 'output_limit',
      errorCode: 'BASH_OUTPUT_LIMIT',
      message: output.limitError.message,
      cancellationReason: undefined,
    });
  } else if (watchdogTimedOut) {
    Object.assign(execution, {
      status: 'failed',
      reason: 'watchdog_timeout',
      errorCode: 'TIMEOUT',
      message: `Background bash timed out after ${maxRunMs}ms (exceeded maxRunMs)`,
    });
  } else if (!observed && input.controller.signal.aborted) {
    execution.status = 'canceled';
    execution.reason = 'canceled';
  }
  return execution;
}

function failureOutput(
  streamed: boolean,
  sameError: boolean,
  text: string,
  statusText: string,
): string {
  return formatManagedBashFailureOutput({ streamed, sameError, text, statusText });
}
function failureCode(execution: LocalBashExecutionOutcome): string {
  if (execution.errorCode) return execution.errorCode;
  if (execution.reason === 'command_timeout') return 'BASH_TIMEOUT';
  return execution.status === 'canceled' ? 'BASH_CANCELED' : 'BASH_FAILED';
}
function outputReceipt(persistence: string, truncated: boolean, taskId: string): string {
  if (persistence === 'incomplete')
    return `[Output persistence incomplete; the log may be missing output. Use task_output with task_id=${taskId} for the saved portion; do not assume a complete log.]`;
  return truncated ? formatManagedBashFullOutputReceipt(taskId) : '';
}
