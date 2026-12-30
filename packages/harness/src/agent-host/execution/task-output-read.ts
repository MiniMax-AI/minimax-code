import type { RunTurnInput } from '@mavis/agent-core/pi-turn-runner';

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'canceled', 'lost']);

type PiHistoryMessage = NonNullable<RunTurnInput['history']>[number];

export interface TaskOutputReadClassificationInput {
  readonly toolName: string;
  readonly isError?: boolean;
  readonly args?: unknown;
  readonly details?: unknown;
  /** True when post-tool hooks, content review or history finalizers replaced the raw content. */
  readonly contentReplaced?: boolean;
  /** The read's final model-facing text; its output body is what a run_code child must surface. */
  readonly contentText?: string;
}

export interface TaskOutputContextFacts {
  /** Complete terminal output body reached model context; eligible to persist `deliveredAt`. */
  readonly delivered: readonly string[];
  /** Model observed terminal status without full EOF body; suppresses same-turn duplicate notice only. */
  readonly notified: readonly string[];
  /**
   * Output body of the single `delivered` read, when the caller passed `contentText`. A run_code
   * child read stays `delivered` only if the outer result the model sees carries this body.
   */
  readonly outputText?: string;
}

/**
 * What the outer `run_code` result committed to the model. The model never sees a child's own
 * result, only the program's return value and console output in this text.
 */
export interface OuterCallCommit {
  /** Not an error and not replaced by an outer Hook, content review or history finalizer. */
  readonly succeededUnreplaced: boolean;
  /** The return value was shortened (and possibly spilled to a file) to fit the outer limit. */
  readonly returnCut?: boolean;
  /** Text blocks of the outer result as committed. */
  readonly visibleText?: string;
}

const EMPTY_FACTS: TaskOutputContextFacts = { delivered: [], notified: [] };

export function successfulTaskOutputReadTaskIds(input: {
  readonly toolName: string;
  readonly isError?: boolean;
  readonly args?: unknown;
  readonly details?: unknown;
}): readonly string[] {
  if (input.toolName !== 'task_output' || input.isError === true) return [];
  const details = readRecord(input.details);
  if (isFailedRead(details)) return [];
  if (Array.isArray(details.tasks)) return extractTerminalBatchTaskIds(details.tasks);
  const args = readRecord(input.args);
  const single = nonEmptyString(details.task_id) ?? nonEmptyString(args.task_id);
  return single ? [single] : [];
}

/**
 * Separates complete terminal `task_output` deliveries (`delivered`, which persist `deliveredAt`
 * once committed to history) from status-only or partial terminal observations (`notified`, which
 * only suppress redundant in-turn `<background-task-finished>` notices).
 */
export function classifyTaskOutputRead(
  input: TaskOutputReadClassificationInput,
): TaskOutputContextFacts {
  if (!isEligibleTaskOutputRead(input)) return EMPTY_FACTS;
  const details = readRecord(input.details);
  if (isFailedRead(details)) return EMPTY_FACTS;
  if (Array.isArray(details.tasks)) {
    const notified = extractTerminalBatchTaskIds(details.tasks);
    return notified.length > 0 ? { delivered: [], notified } : EMPTY_FACTS;
  }
  const single = classifySingleTaskOutputRead(input.args, details);
  return single.delivered.length > 0 && input.contentText !== undefined
    ? { ...single, outputText: taskOutputBody(input.contentText) }
    : single;
}

const NO_OUTPUT_YET = '(no output yet)';
const TASK_OUTPUT_OPEN = /^<task_output status="[^"\n]*">\n/u;
/** Host lines task_control puts before the body (cursor receipt, hints, bash status). */
const TASK_OUTPUT_HOST_LINE = /^<(?:task_output_cursor|task_output_hint|bash_status)\b[^\n]*\n/u;
const TASK_OUTPUT_CLOSE = '\n</task_output>';

/**
 * The output body inside the `<task_output>` envelope both task_control tools (desktop and cloud)
 * write; the structured details carry no body. Text that is not that envelope is returned whole,
 * which only makes the visibility check stricter.
 */
function taskOutputBody(text: string): string {
  const open = TASK_OUTPUT_OPEN.exec(text);
  if (!open || !text.endsWith(TASK_OUTPUT_CLOSE)) return text;
  let body = text.slice(open[0].length, text.length - TASK_OUTPUT_CLOSE.length);
  for (let line = TASK_OUTPUT_HOST_LINE.exec(body); line; line = TASK_OUTPUT_HOST_LINE.exec(body)) {
    body = body.slice(line[0].length);
  }
  return body === NO_OUTPUT_YET ? '' : body;
}

/** Text blocks of a tool result, joined; images and other blocks carry no task output body. */
export function contentText(
  content: readonly { readonly type: string; readonly text?: string }[],
): string {
  return content.flatMap((block) => (block.type === 'text' ? [block.text ?? ''] : [])).join('\n');
}

/** run_code marks a return value it shortened to fit the outer limit (`details.ptc.return_truncated`). */
export function ptcReturnCut(details: unknown): boolean {
  const ptc = readRecord(readRecord(details).ptc);
  return ptc.return_truncated === true;
}

/** Whether the outer text carries the body raw (console) or JSON-escaped (a returned string field). */
function outerTextCarries(visibleText: string, body: string): boolean {
  if (body === '') return true;
  return visibleText.includes(body) || visibleText.includes(JSON.stringify(body).slice(1, -1));
}

function isEligibleTaskOutputRead(input: TaskOutputReadClassificationInput): boolean {
  return (
    input.toolName === 'task_output' && input.isError !== true && input.contentReplaced !== true
  );
}

function extractTerminalBatchTaskIds(rawTasks: readonly unknown[]): readonly string[] {
  const ids = new Set<string>();
  for (const raw of rawTasks) {
    const entry = readRecord(raw);
    const id = nonEmptyString(entry.task_id);
    if (id && TERMINAL_STATUSES.has(String(entry.status))) ids.add(id);
  }
  return [...ids];
}

function classifySingleTaskOutputRead(
  rawArgs: unknown,
  details: Readonly<Record<string, unknown>>,
): TaskOutputContextFacts {
  const args = readRecord(rawArgs);
  const id = nonEmptyString(details.task_id) ?? nonEmptyString(args.task_id);
  if (!id || !TERMINAL_STATUSES.has(String(details.status))) return EMPTY_FACTS;
  return details.truncated === true
    ? { delivered: [], notified: [id] }
    : { delivered: [id], notified: [] };
}

function isFailedRead(details: Readonly<Record<string, unknown>>): boolean {
  return (
    details.is_error === true ||
    details.cancelled === true ||
    details.status === 'cancelled' ||
    ['failed', 'cancel', 'cancelled', 'canceled'].includes(String(details.decision))
  );
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export interface ContextTaskReads {
  /** Stages facts observed on a top-level `task_output` call until its `toolResult` commits. */
  recordTopLevel(toolCallId: string, facts: TaskOutputContextFacts): void;
  /**
   * Stages facts observed by a `tools.task_output` child call inside `run_code`. A single-task
   * terminal EOF child read stays `delivered` only when the outer result proves its body reached
   * the model (see `finalizeOuterCall`); otherwise, like batch/truncated child reads, it is `notified`.
   */
  recordChild(parentToolCallId: string, facts: TaskOutputContextFacts): void;
  /**
   * Settles staged child reads once the outer top-level tool finishes `afterToolCall`. An outer
   * call that failed or was replaced drops them: the model saw nothing of the child, so even the
   * same-turn notice stays. Otherwise a `delivered` child read keeps `delivered` only when the
   * return value was not cut and the committed text carries its body (raw or JSON-escaped; an empty
   * body needs nothing); every other child read becomes `notified`.
   */
  finalizeOuterCall(toolCallId: string, outer: OuterCallCommit): void;
  /** Drops any uncommitted state for a top-level call that failed before finishing `afterToolCall`. */
  discardCall(toolCallId: string): void;
  /** Clears staged and committed task-read facts after canonical Turn history is retracted for regeneration. */
  reset(): void;
  /** Commits staged facts whose `toolResult` durably entered conversation history. */
  onHistoryCommitted(messages: readonly PiHistoryMessage[]): void;
  /** Union of committed `delivered` and `notified` task IDs for same-turn notice reconciliation. */
  seenTaskIds(): ReadonlySet<string>;
  /** Committed `delivered` task IDs whose full terminal output reached model context. */
  deliveredTaskIds(): ReadonlySet<string>;
}

interface PendingFacts {
  readonly delivered: Set<string>;
  readonly notified: Set<string>;
  /** Child reads only: the bodies each `delivered` task ID was read with in this program. */
  readonly bodies: Map<string, string[]>;
}

/** Moves one outer call's child reads into its top-level entry, keeping `delivered` only if shown. */
function settleChildReads(entry: PendingFacts, child: PendingFacts, outer: OuterCallCommit): void {
  const visibleText = outer.visibleText ?? '';
  for (const id of child.delivered) {
    const shown =
      outer.returnCut !== true &&
      (child.bodies.get(id) ?? []).some((body) => outerTextCarries(visibleText, body));
    (shown ? entry.delivered : entry.notified).add(id);
  }
  for (const id of child.notified) {
    if (!entry.delivered.has(id)) entry.notified.add(id);
  }
}

export function createContextTaskReads(): ContextTaskReads {
  const pendingTopLevel = new Map<string, PendingFacts>();
  const pendingChildren = new Map<string, PendingFacts>();
  const committedDelivered = new Set<string>();
  const committedNotified = new Set<string>();

  const ensurePending = (map: Map<string, PendingFacts>, toolCallId: string): PendingFacts => {
    let entry = map.get(toolCallId);
    if (!entry) {
      entry = { delivered: new Set<string>(), notified: new Set<string>(), bodies: new Map() };
      map.set(toolCallId, entry);
    }
    return entry;
  };

  return {
    recordTopLevel(toolCallId, facts) {
      if (facts.delivered.length === 0 && facts.notified.length === 0) return;
      const entry = ensurePending(pendingTopLevel, toolCallId);
      for (const id of facts.delivered) entry.delivered.add(id);
      for (const id of facts.notified) entry.notified.add(id);
    },
    recordChild(parentToolCallId, facts) {
      if (facts.delivered.length === 0 && facts.notified.length === 0) return;
      const entry = ensurePending(pendingChildren, parentToolCallId);
      for (const id of facts.delivered) {
        entry.delivered.add(id);
        // No body recorded means nothing can prove it reached the model: it settles as notified.
        if (facts.outputText !== undefined) {
          entry.bodies.set(id, [...(entry.bodies.get(id) ?? []), facts.outputText]);
        }
      }
      for (const id of facts.notified) entry.notified.add(id);
    },
    finalizeOuterCall(toolCallId, outer) {
      const childEntry = pendingChildren.get(toolCallId);
      pendingChildren.delete(toolCallId);
      if (!outer.succeededUnreplaced) {
        pendingTopLevel.delete(toolCallId);
        return;
      }
      if (!childEntry || (childEntry.delivered.size === 0 && childEntry.notified.size === 0)) {
        return;
      }
      settleChildReads(ensurePending(pendingTopLevel, toolCallId), childEntry, outer);
    },
    discardCall(toolCallId) {
      pendingChildren.delete(toolCallId);
      pendingTopLevel.delete(toolCallId);
    },
    reset() {
      pendingChildren.clear();
      pendingTopLevel.clear();
      committedDelivered.clear();
      committedNotified.clear();
    },
    onHistoryCommitted(messages) {
      for (const message of messages) {
        if (message.role !== 'toolResult') continue;
        const entry = pendingTopLevel.get(message.toolCallId);
        if (!entry) continue;
        pendingTopLevel.delete(message.toolCallId);
        if (message.isError) continue;
        for (const id of entry.delivered) committedDelivered.add(id);
        for (const id of entry.notified) committedNotified.add(id);
      }
    },
    seenTaskIds() {
      if (committedNotified.size === 0) return committedDelivered;
      if (committedDelivered.size === 0) return committedNotified;
      return new Set<string>([...committedDelivered, ...committedNotified]);
    },
    deliveredTaskIds() {
      return committedDelivered;
    },
  };
}
