import { withProgrammaticResult, type ToolResult } from '@mavis/agent-core/tools';
import type { BackgroundTask, BackgroundTaskStatus } from '@mavis/background-task';

export const MAX_TASK_OUTPUT_WAIT_MS = 30_000;
export const TASK_POLLING_NO_PROGRESS_CODE = 'TASK_POLLING_NO_PROGRESS';

const PTC_BATCH_NO_PROGRESS_READ_LIMIT = 3;
const MAX_TRACKED_PTC_PROGRAMS = 32;
const MAX_TRACKED_BATCH_KEYS = 32;

const BATCH_NO_PROGRESS_HINT =
  '<task_output_hint>Batch task statuses are unchanged since the previous check. ' +
  'Avoid polling in a loop (especially with wait_ms=0); return from run_code and wait for the completion notification when available.</task_output_hint>';

interface PtcBatchReadStreak {
  readonly fingerprint: string;
  readonly cursors: ReadonlyMap<string, number>;
  readonly noProgressCount: number;
}

export interface TaskOutputBatchItem {
  readonly task_id: string;
  readonly kind?: BackgroundTask['kind'];
  readonly status: BackgroundTaskStatus | 'not_found';
  readonly description?: string;
  readonly output_bytes?: number;
  readonly output_truncated?: true;
  readonly ended_at_ms?: number;
}

export type NormalizedTaskOutputSelector =
  | { readonly kind: 'batch'; readonly taskIds: readonly string[] }
  | { readonly kind: 'single'; readonly taskId: string }
  | { readonly kind: 'invalid' };

export function normalizeTaskOutputSelector(input: {
  readonly task_id?: unknown;
  readonly task_ids?: unknown;
}): NormalizedTaskOutputSelector {
  if (Array.isArray(input.task_ids) && input.task_ids.length > 0) {
    const taskIds = uniqueNonEmptyTaskIds([
      ...(typeof input.task_id === 'string' ? [input.task_id] : []),
      ...input.task_ids,
    ]);
    return taskIds.length > 0 ? { kind: 'batch', taskIds } : { kind: 'invalid' };
  }
  const taskId = typeof input.task_id === 'string' ? input.task_id.trim() : '';
  return taskId ? { kind: 'single', taskId } : { kind: 'invalid' };
}

export function uniqueNonEmptyTaskIds(ids: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function clampTaskOutputWait(
  requestedWaitMs: number | undefined,
  defaultWaitMs: number,
): { readonly effectiveWaitMs: number; readonly waitMsClamped: boolean } {
  const raw =
    requestedWaitMs === undefined || !Number.isFinite(requestedWaitMs)
      ? defaultWaitMs
      : Math.max(0, Math.floor(requestedWaitMs));
  return {
    effectiveWaitMs: Math.min(raw, MAX_TASK_OUTPUT_WAIT_MS),
    waitMsClamped:
      requestedWaitMs !== undefined &&
      Number.isFinite(requestedWaitMs) &&
      requestedWaitMs > MAX_TASK_OUTPUT_WAIT_MS,
  };
}

export function invalidTaskOutputSelectorResult(toolName: string): ToolResult {
  const text =
    '<task_error>Provide task_id to read one task output, or task_ids to wait on multiple tasks.</task_error>';
  return {
    tool_name: toolName,
    text,
    content: [{ type: 'text', text }],
    details: { is_error: true, errorCode: 'INVALID_ARGUMENT' },
    isError: true,
  };
}

export function renderTaskOutputBatchResult(
  toolName: string,
  input: {
    readonly taskIds: readonly string[];
    readonly tasks: readonly TaskOutputBatchItem[];
    readonly allTerminal: boolean;
    readonly timedOut: boolean;
    readonly effectiveWaitMs: number;
    readonly waitMsClamped: boolean;
    readonly hint?: string;
  },
): ToolResult {
  const text = [
    `<task_output_batch all_terminal="${input.allTerminal}" timed_out="${input.timedOut}">`,
    ...(input.hint ? [input.hint] : []),
    ...input.tasks.map((entry) => JSON.stringify(entry)),
    'Call task_output({ task_id }) to read the output body of a finished task when needed.',
    '</task_output_batch>',
  ].join('\n');
  const details = {
    task_ids: [...input.taskIds],
    tasks: input.tasks,
    all_terminal: input.allTerminal,
    timed_out: input.timedOut,
    effective_wait_ms: input.effectiveWaitMs,
    wait_ms_clamped: input.waitMsClamped,
  };
  return withProgrammaticResult(
    {
      tool_name: toolName,
      text,
      content: [{ type: 'text', text }],
      details,
    },
    {
      data: details,
      completeness: { truncated: false },
    },
  );
}

/**
 * Shared PTC `run_code` loop protection for batch `task_output({ task_ids })` across
 * desktop and cloud tools. Tracks normalized task-id sets per `run_code` call and
 * breaks 3rd consecutive unchanged active polls with `TASK_POLLING_NO_PROGRESS`.
 */
export class PtcBatchReadTracker {
  private readonly programs = new Map<string, Map<string, PtcBatchReadStreak>>();

  shouldProbeBeforeWait(programKey: string, taskIds: readonly string[]): boolean {
    const streak = this.getStreak(programKey, taskIds);
    return streak !== undefined && streak.noProgressCount >= PTC_BATCH_NO_PROGRESS_READ_LIMIT - 1;
  }

  getCursors(programKey: string, taskIds: readonly string[]): ReadonlyMap<string, number> | undefined {
    return this.getStreak(programKey, taskIds)?.cursors;
  }

  isUnchanged(
    programKey: string,
    taskIds: readonly string[],
    tasks: readonly TaskOutputBatchItem[],
    internalProgressOffsets?: Readonly<Record<string, number>>,
  ): boolean {
    const streak = this.getStreak(programKey, taskIds);
    if (!streak) return false;
    const { fingerprint } = buildBatchProgressState(
      tasks,
      streak.cursors,
      internalProgressOffsets,
    );
    return streak.fingerprint === fingerprint;
  }

  recordRead(
    programKey: string,
    taskIds: readonly string[],
    tasks: readonly TaskOutputBatchItem[],
    allTerminal: boolean,
    internalProgressOffsets?: Readonly<Record<string, number>>,
  ): string | undefined {
    const batchKey = normalizeBatchKey(taskIds);
    if (allTerminal) {
      this.programs.get(programKey)?.delete(batchKey);
      return undefined;
    }
    const prior = this.programs.get(programKey)?.get(batchKey);
    const { fingerprint, cursors } = buildBatchProgressState(
      tasks,
      prior?.cursors,
      internalProgressOffsets,
    );
    if (!prior || prior.fingerprint !== fingerprint) {
      this.setStreak(programKey, batchKey, { fingerprint, cursors, noProgressCount: 1 });
      return undefined;
    }
    this.setStreak(programKey, batchKey, {
      fingerprint,
      cursors,
      noProgressCount: prior.noProgressCount + 1,
    });
    return BATCH_NO_PROGRESS_HINT;
  }

  recordNoProgressError(
    toolName: string,
    programKey: string,
    taskIds: readonly string[],
    tasks: readonly TaskOutputBatchItem[],
    options: {
      readonly effectiveWaitMs: number;
      readonly waitMsClamped: boolean;
      readonly internalProgressOffsets?: Readonly<Record<string, number>>;
    },
  ): ToolResult {
    const batchKey = normalizeBatchKey(taskIds);
    const prior = this.programs.get(programKey)?.get(batchKey);
    const { fingerprint, cursors } = buildBatchProgressState(
      tasks,
      prior?.cursors,
      options.internalProgressOffsets,
    );
    const readCount = (prior?.noProgressCount ?? PTC_BATCH_NO_PROGRESS_READ_LIMIT - 1) + 1;
    this.setStreak(programKey, batchKey, { fingerprint, cursors, noProgressCount: readCount });
    const text =
      `Tasks ${taskIds.join(', ')} are still active with no status or output progress after ${readCount} consecutive batch reads in this run_code call. ` +
      'Background tasks automatically notify and resume this conversation when they finish — do not poll in a loop. ' +
      'Return from run_code now and end your turn to wait for the completion notification.';
    const data = {
      task_ids: [...taskIds],
      tasks,
      all_terminal: false,
    };
    return withProgrammaticResult(
      {
        tool_name: toolName,
        text,
        content: [{ type: 'text', text }],
        isError: true,
        details: {
          ok: false,
          is_error: true,
          error_code: TASK_POLLING_NO_PROGRESS_CODE,
          errorCode: TASK_POLLING_NO_PROGRESS_CODE,
          ...data,
          effective_wait_ms: options.effectiveWaitMs,
          wait_ms_clamped: options.waitMsClamped,
        },
      },
      {
        errorCode: TASK_POLLING_NO_PROGRESS_CODE,
        data,
      },
    );
  }

  private getStreak(
    programKey: string,
    taskIds: readonly string[],
  ): PtcBatchReadStreak | undefined {
    return this.programs.get(programKey)?.get(normalizeBatchKey(taskIds));
  }

  private setStreak(programKey: string, batchKey: string, streak: PtcBatchReadStreak): void {
    let batches = this.programs.get(programKey);
    if (!batches) {
      batches = new Map<string, PtcBatchReadStreak>();
    }
    setBoundedEntry(batches, batchKey, streak, MAX_TRACKED_BATCH_KEYS);
    setBoundedEntry(this.programs, programKey, batches, MAX_TRACKED_PTC_PROGRAMS);
  }
}

function normalizeBatchKey(taskIds: readonly string[]): string {
  return JSON.stringify([...taskIds].sort());
}

function buildBatchProgressState(
  tasks: readonly TaskOutputBatchItem[],
  priorCursors?: ReadonlyMap<string, number>,
  internalProgressOffsets?: Readonly<Record<string, number>>,
): {
  readonly fingerprint: string;
  readonly cursors: ReadonlyMap<string, number>;
} {
  const cursors = new Map<string, number>();
  const rows = [...tasks]
    .sort((left, right) => left.task_id.localeCompare(right.task_id))
    .map((item) => {
      const internalOffset = internalProgressOffsets?.[item.task_id];
      const publicOffset = item.status === 'not_found' ? undefined : item.output_bytes;
      const observed =
        typeof internalOffset === 'number' && Number.isFinite(internalOffset) && internalOffset >= 0
          ? internalOffset
          : typeof publicOffset === 'number' && Number.isFinite(publicOffset) && publicOffset >= 0
            ? publicOffset
            : undefined;
      const prior = priorCursors?.get(item.task_id);
      const monotonicCursor =
        observed !== undefined && prior !== undefined
          ? Math.max(prior, observed)
          : (observed ?? prior);
      if (monotonicCursor !== undefined) {
        cursors.set(item.task_id, monotonicCursor);
      }
      return [
        item.task_id,
        item.status,
        monotonicCursor ?? 0,
        item.output_truncated ?? false,
        item.ended_at_ms ?? null,
      ];
    });
  return { fingerprint: JSON.stringify(rows), cursors };
}

export function abortableTaskOutputDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
