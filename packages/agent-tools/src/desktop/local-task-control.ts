import {
  bindTool,
  withProgrammaticResult,
  type ToolImpl,
  type ToolResult,
} from '@mavis/agent-core/tools';
import { isActiveTaskStatus, type BackgroundTask, type TaskQuery } from '@mavis/background-task';

import {
  LocalTaskOutputToolDef,
  LocalTaskQueryToolDef,
  LocalTaskStopToolDef,
  type LocalTaskOutputToolInput,
  type LocalTaskQueryToolInput,
  type LocalTaskStopToolInput,
} from './builtin-defs.js';
import type {
  LocalRuntimeToolContext,
  LocalTaskControlAdapter,
  LocalTaskOutputReadResult,
} from './types.js';
import { formatBashExecutionOutcome, readBashExecutionOutcome } from './local-bash-result.js';
import { isPtcChildCall } from './output-limit.js';
import { withDesktopCompletenessReport } from './ptc-result-projection.js';

export const TASK_POLLING_NO_PROGRESS_CODE = 'TASK_POLLING_NO_PROGRESS';

const MAX_TASK_OUTPUT_WAIT_MS = 30_000;
const PTC_NO_PROGRESS_READ_LIMIT = 3;
const MAX_TRACKED_TASK_READS = 64;
const MAX_TRACKED_PTC_PROGRAMS = 32;

interface LastTaskReadState {
  readonly status: BackgroundTask['status'];
  readonly nextOffset: number;
}

interface PtcTaskReadStreak {
  readonly status: BackgroundTask['status'];
  readonly nextOffset: number;
  readonly noProgressCount: number;
}

@bindTool(LocalTaskQueryToolDef)
export class LocalTaskQueryTool implements ToolImpl<
  typeof LocalTaskQueryToolDef.schema,
  LocalRuntimeToolContext
> {
  constructor(private readonly adapter: LocalTaskControlAdapter) {}

  async execute(ctx: LocalRuntimeToolContext, input: LocalTaskQueryToolInput): Promise<ToolResult> {
    if (input.task_id) {
      const task = await this.adapter.get(ctx, input.task_id);
      if (!task) return notFound(LocalTaskQueryToolDef.name, input.task_id);
      return ok(LocalTaskQueryToolDef.name, renderTask(task), { task: summarizeTask(task) });
    }

    const query: TaskQuery = {
      ownerSessionId: ctx.sessionId,
      ...(input.status ? { statuses: [input.status] } : {}),
    };
    const result = await this.adapter.list(ctx, query);
    const text =
      result.items.length === 0
        ? 'No local background tasks in this session.'
        : result.items.map(renderTask).join('\n');
    return ok(LocalTaskQueryToolDef.name, text, {
      count: result.items.length,
      tasks: result.items.map(summarizeTask),
      ...(result.nextCursor ? { next_cursor: result.nextCursor } : {}),
    });
  }
}

@bindTool(LocalTaskOutputToolDef)
export class LocalTaskOutputTool implements ToolImpl<
  typeof LocalTaskOutputToolDef.schema,
  LocalRuntimeToolContext
> {
  // Keyed per (sessionId, turnId, taskId) so alternating reads of parallel tasks keep independent state.
  private readonly lastReads = new Map<string, LastTaskReadState>();
  // Bounded per-(sessionId, turnId, parentToolCallId) streaks to break no-progress while loops inside run_code.
  private readonly ptcProgramReads = new Map<string, Map<string, PtcTaskReadStreak>>();

  constructor(private readonly adapter: LocalTaskControlAdapter) {}

  async execute(
    ctx: LocalRuntimeToolContext,
    input: LocalTaskOutputToolInput,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const requestedWaitMs = input.wait_ms;
    const effectiveWaitMs = Math.min(requestedWaitMs ?? 0, MAX_TASK_OUTPUT_WAIT_MS);
    const waitMsClamped =
      requestedWaitMs !== undefined && requestedWaitMs > MAX_TASK_OUTPUT_WAIT_MS;
    const task = await this.adapter.get(ctx, input.task_id);
    if (!task) {
      this.lastReads.delete(taskReadKey(ctx, input.task_id));
      this.clearPtcTaskStreak(ctx, input.task_id);
      return notFound(LocalTaskOutputToolDef.name, input.task_id, {
        effective_wait_ms: effectiveWaitMs,
        wait_ms_clamped: waitMsClamped,
      });
    }

    const ptcChild = isPtcChildCall(ctx);
    const priorPtcStreak = ptcChild ? this.getPtcTaskStreak(ctx, input.task_id) : undefined;
    let preRead: LocalTaskOutputReadResult | undefined;
    if (
      priorPtcStreak &&
      priorPtcStreak.noProgressCount >= PTC_NO_PROGRESS_READ_LIMIT - 1 &&
      !signal?.aborted &&
      isActiveTaskStatus(task.status)
    ) {
      const probe = await this.adapter.readOutput(ctx, input.task_id, {
        offset: priorPtcStreak.nextOffset,
        waitMs: 0,
        ...(signal ? { signal } : {}),
      });
      const probeStatus = probe.status ?? task.status;
      const hasNewOutput =
        (probe.nextOffset !== undefined && probe.nextOffset > priorPtcStreak.nextOffset) ||
        (probe.nextOffset === undefined && Boolean(probe.content));
      if (
        isActiveTaskStatus(probeStatus) &&
        probeStatus === priorPtcStreak.status &&
        !hasNewOutput
      ) {
        const nextCount = priorPtcStreak.noProgressCount + 1;
        this.setPtcTaskStreak(ctx, input.task_id, {
          status: probeStatus,
          nextOffset: priorPtcStreak.nextOffset,
          noProgressCount: nextCount,
        });
        return pollingNoProgressError(
          LocalTaskOutputToolDef.name,
          input.task_id,
          probeStatus,
          priorPtcStreak.nextOffset,
          nextCount,
          {
            effective_wait_ms: 0,
            wait_ms_clamped: waitMsClamped,
          },
        );
      }
      if (input.offset === priorPtcStreak.nextOffset) {
        preRead = probe;
      }
    }

    const read =
      preRead ??
      (await this.adapter.readOutput(ctx, input.task_id, {
        ...(input.offset === undefined ? {} : { offset: input.offset }),
        waitMs: effectiveWaitMs,
        ...(signal ? { signal } : {}),
      }));
    const status = read.status ?? task.status;
    if (!signal?.aborted && ptcChild) {
      this.recordPtcTaskRead(ctx, input.task_id, status, read.nextOffset);
    }
    const snapshot = read.task ?? task;
    const execution = readBashExecutionOutcome(snapshot.metadata?.bashDetails);
    const output = (snapshot.metadata?.bashDetails as Record<string, unknown> | undefined)?.output;
    const persistenceHint =
      (output as { persistence?: string } | undefined)?.persistence === 'incomplete'
        ? '<task_output_hint>Output persistence is incomplete; this log may be missing command output.</task_output_hint>\n'
        : '';
    const body = read.content || '(no output yet)';
    const cursor = [
      ...(read.nextOffset === undefined ? [] : [`next_offset="${read.nextOffset}"`]),
      ...(read.truncated === undefined ? [] : [`truncated="${read.truncated}"`]),
      ...(read.timedOut === undefined ? [] : [`timed_out="${read.timedOut}"`]),
    ];
    const receipt = cursor.length === 0 ? '' : `<task_output_cursor ${cursor.join(' ')} />\n`;
    const waitLimitHint =
      signal?.aborted || !waitMsClamped || read.timedOut !== true
        ? ''
        : '<task_output_hint>Your requested wait_ms exceeded 30000 ms and was capped at 30000 ms (30 seconds). This output read reached its wait limit; the background task was not stopped. Use wait_ms=30000 or less for future reads.</task_output_hint>\n';
    const hint = signal?.aborted ? '' : this.pollingHint(ctx, input.task_id, { ...read, status });
    const outcome = execution
      ? `<bash_status>${formatBashExecutionOutcome(execution)}</bash_status>\n`
      : '';
    const text = `<task_output status="${status}">\n${receipt}${waitLimitHint}${persistenceHint}${hint}${outcome}${body}\n</task_output>`;
    const result = ok(LocalTaskOutputToolDef.name, text, {
      task_id: input.task_id,
      status,
      ...(execution ? { execution } : {}),
      ...(output ? { output } : {}),
      timing:
        (snapshot.metadata?.bashDetails as Record<string, unknown> | undefined)?.timing ??
        snapshot.metadata?.timing,
      effective_wait_ms: effectiveWaitMs,
      wait_ms_clamped: waitMsClamped,
      ...(read.timedOut === undefined ? {} : { timed_out: read.timedOut }),
      ...(read.nextOffset === undefined ? {} : { next_offset: read.nextOffset }),
      ...(read.truncated === undefined ? {} : { truncated: read.truncated }),
      ...(read.summary ? { summary: read.summary } : {}),
    });
    return result;
  }

  private pollingHint(
    ctx: LocalRuntimeToolContext,
    taskId: string,
    read: LocalTaskOutputReadResult & { status: BackgroundTask['status'] },
  ): string {
    const key = taskReadKey(ctx, taskId);
    const previous = this.lastReads.get(key);
    if (
      !isActiveTaskStatus(read.status) ||
      read.nextOffset === undefined ||
      !Number.isSafeInteger(read.nextOffset) ||
      read.nextOffset < 0
    ) {
      this.lastReads.delete(key);
      return '';
    }
    setBoundedMap(
      this.lastReads,
      key,
      { status: read.status, nextOffset: read.nextOffset },
      MAX_TRACKED_TASK_READS,
    );
    if (
      !previous ||
      previous.status !== read.status ||
      previous.nextOffset !== read.nextOffset ||
      (read.timedOut === true && Boolean(read.content))
    ) {
      return '';
    }
    const nextRead = JSON.stringify({ task_id: taskId, offset: read.nextOffset, wait_ms: 30_000 });
    return (
      '<task_output_hint>Task status and next_offset are unchanged since the previous read. ' +
      `To wait for new output, use task_output(${nextRead}). ` +
      'offset=0 replays existing output and can return immediately even with wait_ms. ' +
      'Avoid repeated immediate checks; continue independent work and wait for the completion notification when available.</task_output_hint>\n'
    );
  }

  private getPtcTaskStreak(
    ctx: LocalRuntimeToolContext,
    taskId: string,
  ): PtcTaskReadStreak | undefined {
    const key = ptcProgramKey(ctx);
    return key ? this.ptcProgramReads.get(key)?.get(taskId) : undefined;
  }

  private setPtcTaskStreak(
    ctx: LocalRuntimeToolContext,
    taskId: string,
    streak: PtcTaskReadStreak,
  ): void {
    const key = ptcProgramKey(ctx);
    if (!key) return;
    let map = this.ptcProgramReads.get(key);
    if (!map) {
      map = new Map<string, PtcTaskReadStreak>();
    }
    map.set(taskId, streak);
    setBoundedMap(this.ptcProgramReads, key, map, MAX_TRACKED_PTC_PROGRAMS);
  }

  private clearPtcTaskStreak(ctx: LocalRuntimeToolContext, taskId: string): void {
    const key = ptcProgramKey(ctx);
    if (!key) return;
    this.ptcProgramReads.get(key)?.delete(taskId);
  }

  private recordPtcTaskRead(
    ctx: LocalRuntimeToolContext,
    taskId: string,
    status: BackgroundTask['status'],
    nextOffset: number | undefined,
  ): void {
    if (
      !isActiveTaskStatus(status) ||
      nextOffset === undefined ||
      !Number.isSafeInteger(nextOffset) ||
      nextOffset < 0
    ) {
      this.clearPtcTaskStreak(ctx, taskId);
      return;
    }
    const prior = this.getPtcTaskStreak(ctx, taskId);
    if (!prior || prior.status !== status || nextOffset > prior.nextOffset) {
      this.setPtcTaskStreak(ctx, taskId, { status, nextOffset, noProgressCount: 1 });
      return;
    }
    this.setPtcTaskStreak(ctx, taskId, {
      status,
      nextOffset,
      noProgressCount: prior.noProgressCount + 1,
    });
  }
}

@bindTool(LocalTaskStopToolDef)
export class LocalTaskStopTool implements ToolImpl<
  typeof LocalTaskStopToolDef.schema,
  LocalRuntimeToolContext
> {
  constructor(private readonly adapter: LocalTaskControlAdapter) {}

  async execute(ctx: LocalRuntimeToolContext, input: LocalTaskStopToolInput): Promise<ToolResult> {
    const task = await this.adapter.stop(ctx, input.task_id, input.reason);
    if (!task) return notFound(LocalTaskStopToolDef.name, input.task_id);
    const stopError =
      task.metadata?.stopError ??
      (task.lastError?.code === 'TASK_STOP_FAILED' ? task.lastError : undefined);
    const message = stopError
      ? `Stop failed for ${input.task_id}: ${(stopError as { message: string }).message}. Process cleanup could not be confirmed.`
      : `Task ${input.task_id} is ${task.status}.`;
    const text = `<task_stop status="${task.status}">\n${message}\n</task_stop>`;
    return {
      ...ok(LocalTaskStopToolDef.name, text, {
        task_id: input.task_id,
        status: task.status,
        ...(stopError ? { stopError } : {}),
      }),
      ...(stopError ? { isError: true } : {}),
    };
  }
}

function renderTask(task: BackgroundTask): string {
  const description = task.description ? ` ${task.description}` : '';
  const sessionId = childSessionId(task);
  const mode = executionMode(task);
  const lineage = [
    ...(sessionId ? [`session_id=${sessionId}`] : []),
    ...(task.parentTaskId ? [`parent_task_id=${task.parentTaskId}`] : []),
    ...(mode ? [`execution_mode=${mode}`] : []),
  ];
  const lineageText = lineage.length === 0 ? '' : ` (${lineage.join(' ')})`;
  const execution = readBashExecutionOutcome(task.metadata?.bashDetails);
  const outcome = execution ? ` — ${formatBashExecutionOutcome(execution)}` : '';
  const output = (task.metadata?.bashDetails as { output?: { persistence?: string } } | undefined)
    ?.output;
  const persistence = output?.persistence === 'incomplete' ? ' — output log incomplete' : '';
  return `- ${task.taskId} [${task.kind}/${task.status}]${description}${lineageText}${outcome}${persistence}`;
}

function summarizeTask(task: BackgroundTask): Record<string, unknown> {
  const sessionId = childSessionId(task);
  const mode = executionMode(task);
  const execution = readBashExecutionOutcome(task.metadata?.bashDetails);
  return {
    task_id: task.taskId,
    kind: task.kind,
    status: task.status,
    ...(execution ? { execution } : {}),
    output: (task.metadata?.bashDetails as Record<string, unknown> | undefined)?.output,
    timing:
      (task.metadata?.bashDetails as Record<string, unknown> | undefined)?.timing ??
      task.metadata?.timing,
    ...(task.metadata?.stopError ? { stopError: task.metadata.stopError } : {}),
    // Handle recovery after the first receipt scrolled out of context. Only a
    // subagent task that really owns a child Session gets a session handle.
    ...(sessionId ? { session_id: sessionId } : {}),
    parent_task_id: task.parentTaskId ?? null,
    ...(mode ? { execution_mode: mode } : {}),
    ...(task.description ? { description: task.description } : {}),
    ...(task.createdAt ? { created_at: task.createdAt } : {}),
    ...(task.endedAt ? { ended_at: task.endedAt } : {}),
    ...(task.lastError ? { last_error: task.lastError.message } : {}),
  };
}

function childSessionId(task: BackgroundTask): string | undefined {
  if (task.kind !== 'subagent') return undefined;
  const sessionId = task.metadata?.childSessionId;
  return typeof sessionId === 'string' && sessionId ? sessionId : undefined;
}

function executionMode(task: BackgroundTask): string | undefined {
  const mode = task.metadata?.executionMode;
  return typeof mode === 'string' && mode ? mode : undefined;
}

/** Successful task-control results also state their completeness for PTC (side channel only). */
function ok(toolName: string, text: string, details: Record<string, unknown>): ToolResult {
  return withDesktopCompletenessReport(toolName, {
    tool_name: toolName,
    text,
    content: [{ type: 'text', text }],
    details,
  });
}

function taskReadKey(ctx: LocalRuntimeToolContext, taskId: string): string {
  return JSON.stringify([ctx.sessionId, ctx.turnId, taskId]);
}

function ptcProgramKey(ctx: LocalRuntimeToolContext): string | undefined {
  return typeof ctx.parentToolCallId === 'string' && ctx.parentToolCallId.length > 0
    ? JSON.stringify([ctx.sessionId, ctx.turnId, ctx.parentToolCallId])
    : undefined;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function pollingNoProgressError(
  toolName: string,
  taskId: string,
  status: BackgroundTask['status'],
  nextOffset: number,
  readCount: number,
  extraDetails: Record<string, unknown> = {},
): ToolResult {
  const text =
    `Task ${taskId} is still ${status} with no new output after ${readCount} consecutive reads in this run_code call. ` +
    'Background tasks automatically notify and resume this conversation when they finish — do not poll in a loop. ' +
    'Return from run_code now and end your turn to wait for the completion notification.';
  const data = {
    task_id: taskId,
    status,
    next_offset: nextOffset,
  };
  return withProgrammaticResult(
    {
      tool_name: toolName,
      text,
      content: [{ type: 'text', text }],
      isError: true,
      details: {
        ok: false,
        error_code: TASK_POLLING_NO_PROGRESS_CODE,
        errorCode: TASK_POLLING_NO_PROGRESS_CODE,
        ...data,
        ...extraDetails,
      },
    },
    {
      errorCode: TASK_POLLING_NO_PROGRESS_CODE,
      data,
    },
  );
}

function notFound(
  toolName: string,
  taskId: string,
  extraDetails: Record<string, unknown> = {},
): ToolResult {
  const text = `<task_error>Local background task not found: ${taskId}</task_error>`;
  return {
    tool_name: toolName,
    text,
    content: [{ type: 'text', text }],
    details: { task_id: taskId, status: 'not_found', ...extraDetails },
    isError: true,
  };
}
