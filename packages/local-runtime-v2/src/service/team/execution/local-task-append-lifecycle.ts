import type { LocalTaskRunResult } from '@mavis/agent-tools/desktop';
import {
  RuntimeConversationShutdownError,
  type ConversationTurnResult,
} from '@mavis/conversation-contract';

import {
  isTerminalTaskStatus,
  type BackgroundTask,
  type BackgroundTaskStatus,
} from '../../../infra/legacy-db/background-task-contracts.js';
import {
  admitBackgroundTask,
  type BackgroundTaskAdmission,
  type LocalTaskRunnerHostWithSessionLookup,
} from '../../background-bash/index.js';
import { persistLocalSubagentTaskTerminal } from '../../background-bash/index.js';
import { logger } from '../../../infra/logging/logger.js';

/**
 * This process's claim on an activated append: the same claim `runner.ts` and
 * `bash-runner.ts` take for their tasks. Without it a Session stop cascade reads
 * the append row as another process's work, so it neither stops the append nor
 * sweeps what its child Turn spawned — while the row is already registered for
 * delivery suppression, leaving the work running with its notice hidden.
 */
interface AppendAdmission {
  /** Hands the claim to the completion handler, which writes the terminal row first. */
  bind(settled: Promise<void>): void;
  /** Drops the claim of an activation that did not go through; a no-op once settled. */
  release(reason: string): void;
}

interface AppendAdmissionFields {
  readonly taskId: string;
  readonly childSessionId: string;
  readonly turnId: string;
}

/**
 * Taken inside the activation guard, before the row is persisted, so a cascade that
 * can read the row always finds the claim. Steered and duplicate appends never get
 * here: they create no row and start no Turn, so they have nothing to claim.
 */
function admitAppendActivation(
  host: LocalTaskRunnerHostWithSessionLookup,
  taskId: string,
  childSessionId: string,
  /**
   * The Turn this activation actually admits. It is not derivable from `taskId`:
   * a user-resumed round may carry the client's own Turn id, and the abort below
   * has to name the Turn that is really running.
   */
  turnId: string,
): AppendAdmission {
  const fields = { taskId, childSessionId, turnId };
  let admission: BackgroundTaskAdmission;
  try {
    // Shutdown aborts every claimed task through this callback and the host drain
    // then waits for it, so the abort has to reach the child Turn itself.
    admission = admitBackgroundTask(host, (reason) => abortAppendTurn(host, fields, reason));
  } catch (error) {
    // `admitBackgroundTask` only throws once the Local Runtime is shutting down.
    // As a shutting-down Runtime Conversation it maps to the append contract's
    // 503 TASK_APPEND_UNAVAILABLE, rather than escaping as an uncontracted error.
    logAppendAdmission('warn', 'closing_rejected', { ...fields, error: errorText(error) });
    throw new RuntimeConversationShutdownError(errorText(error), { cause: error });
  }
  admission.identify(taskId);
  logAppendAdmission('info', 'identified', fields);
  let settled = false;
  return {
    bind: (completion) => {
      if (settled) {
        logAppendAdmission('warn', 'bind_after_release', fields);
        return;
      }
      settled = true;
      admission.bind(completion);
      logAppendAdmission('info', 'bound', fields);
    },
    release: (reason) => {
      if (settled) return;
      settled = true;
      admission.release();
      logAppendAdmission('info', 'released', { ...fields, reason });
    },
  };
}

/**
 * The exact abort the task's `stopRuntime` issues (`api/host.ts`). It runs inside
 * the shutdown fan-out over every claimed task, so it must never throw.
 */
function abortAppendTurn(
  host: LocalTaskRunnerHostWithSessionLookup,
  fields: AppendAdmissionFields,
  reason: string,
): void {
  try {
    const conversation = host.runtimeConversation;
    if (!conversation) {
      logAppendAdmission('warn', 'abort_unavailable', { ...fields, reason });
      return;
    }
    logAppendAdmission('info', 'abort_requested', { ...fields, reason });
    const abort = async (): Promise<void> => {
      try {
        await conversation.ingress.abort(fields.childSessionId, 'lifecycle', fields.turnId);
      } catch (error: unknown) {
        logAppendAdmission('warn', 'abort_failed', { ...fields, error: errorText(error) });
      }
    };
    queueMicrotask(abort as () => void);
  } catch (error) {
    logAppendAdmission('warn', 'abort_failed', { ...fields, error: errorText(error) });
  }
}

function logAppendAdmission(
  level: 'info' | 'warn',
  event: string,
  fields: Record<string, unknown>,
): void {
  try {
    logger[level](
      { event: `task_append_admission_${event}`, ...fields },
      `task_append admission: ${event}`,
    );
  } catch {
    // Diagnostics must never change admission or shutdown behavior.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * How many of one owner's subagent rows a lookup reads per page. This is the
 * repository's own cap on `limit`; anything past it comes back as `nextCursor`.
 */
const OWNER_SUBAGENT_TASK_PAGE_SIZE = 500;

/**
 * The owner's newest subagent row that satisfies `predicate`, or undefined when
 * the owner has none. Both append lookups — the user-resume decision and
 * `task_append`'s `subTurnId` fallback — resolve their own row through this, so
 * the ordering and the page walk live here.
 *
 * `TaskQuery` cannot filter on metadata, so a predicate can only be applied to
 * rows that were already read. Rather than giving up at the end of the newest
 * page, this follows `nextCursor` until it finds a match: a resumed round the
 * user identified by a client UUID carries no `turn_task_bg_` prefix to decode,
 * so its row is reachable no other way, and an owner that appended hundreds of
 * rounds since must not make it unmappable. Every page re-reads and re-sorts the
 * owner's rows in the repository, so the walk only costs anything once an owner
 * is past `OWNER_SUBAGENT_TASK_PAGE_SIZE` subagent rows.
 */
export async function findOwnerSubagentTask(
  host: LocalTaskRunnerHostWithSessionLookup,
  ownerSessionId: string,
  predicate: (task: BackgroundTask) => boolean,
  options: {
    /** Restricts the walk to these statuses; a repository filter, not the predicate. */
    readonly statuses?: readonly BackgroundTaskStatus[];
    /**
     * Hard cap on the pages read. Every page re-reads and re-sorts the owner's
     * rows, so only the terminal-inclusive walk is worth bounding: past the cap
     * the row is reported as unmappable, with a warn naming the owner.
     */
    readonly maxPages?: number;
  } = {},
): Promise<BackgroundTask | undefined> {
  let cursor: string | undefined;
  for (let page = 1; ; page += 1) {
    if (options.maxPages !== undefined && page > options.maxPages) {
      host.matrixLogger?.warn(
        { sessionId: ownerSessionId, turnId: `owner-subagent-walk:${ownerSessionId}` },
        `Owner subagent task lookup gave up after ${String(options.maxPages)} pages`,
      );
      return undefined;
    }
    const listed = await host.backgroundTaskService.list({
      ownerSessionId,
      kinds: ['subagent'],
      orderBy: 'created_at',
      order: 'desc',
      limit: OWNER_SUBAGENT_TASK_PAGE_SIZE,
      ...(options.statuses ? { statuses: [...options.statuses] } : {}),
      ...(cursor === undefined ? {} : { cursor }),
    });
    const match = listed.items.find(predicate);
    if (match) return match;
    if (listed.nextCursor === undefined) return undefined;
    cursor = listed.nextCursor;
  }
}

/**
 * The sub-agent name this task asked for, falling back through what the runtime
 * resolved and what the row recorded. `unknown` keeps the concurrency precheck
 * and the append result on the same answer for a row without any of them.
 */
export function requestedAgentNameOf(task: BackgroundTask): string {
  const metadata = task.metadata ?? {};
  return (
    stringMetadata(metadata.requestedAgentName) ??
    stringMetadata(metadata.resolvedAgentName) ??
    stringMetadata(metadata.agentName) ??
    'unknown'
  );
}

export interface AppendTaskRowInput {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly taskId: string;
  readonly turnId: string;
  readonly sourceTask: BackgroundTask;
  readonly childSessionId: string;
  /** The Session that owns the appended round: the tool caller, or the task owner on a user resume. */
  readonly ownerSessionId: string;
  /** Absent for a user resume: no owner Turn asked for this round. */
  readonly parentTurnId?: string;
  /** Absent for a user resume: there is no tool call behind it. */
  readonly toolCallId?: string;
  /** Set only when the user resumed the child Session themselves. */
  readonly appendInitiator?: 'user';
}

function createAppendTaskRow(args: AppendTaskRowInput): Promise<BackgroundTask> {
  const now = args.host.nowMs();
  const sourceMetadata = args.sourceTask.metadata ?? {};
  return args.host.backgroundTaskService.create({
    taskId: args.taskId,
    kind: 'subagent',
    // The Turn is already admitted, so the row is never queued.
    status: 'running',
    ownerSessionId: args.ownerSessionId,
    ...(args.sourceTask.description ? { description: args.sourceTask.description } : {}),
    ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
    parentTaskId: args.sourceTask.taskId,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    metadata: {
      ...inheritedAgentMetadata(sourceMetadata),
      parentSessionId: args.ownerSessionId,
      ...(args.parentTurnId ? { parentTurnId: args.parentTurnId } : {}),
      childSessionId: args.childSessionId,
      subTurnId: args.turnId,
      executionMode: 'append',
      ...(args.appendInitiator ? { appendInitiator: args.appendInitiator } : {}),
    },
  });
}

/** The terminal writer's delivery mode, as the append lifecycle chooses it. */
type AppendTerminalDelivery = Parameters<typeof persistLocalSubagentTaskTerminal>[0]['delivery'];

/** Set on a user-resumed round the owner steered `task_append` into. */
const OWNER_FOLLOWED_MARK = 'ownerFollowedAtMs';

/**
 * Marks a user-resumed round the owner steered `task_append` into. A user-resumed
 * round ends `undelivered` precisely so it wakes nobody, but the tool tells the
 * owner to read a steered append after `<background-task-finished>` wakes it — so
 * the round the owner is now waiting on has to wake it after all. The mark is
 * durable because the terminal write happens in the user-resume binding's own
 * completion handler, which never sees this tool call.
 *
 * Best effort, and only for a round that is still the user's own and still
 * running: a row that cannot be read or patched leaves the round undelivered,
 * which is the direction that never wakes an owner nobody is waiting on.
 *
 * Returns the value this call wrote, or undefined when it wrote nothing — the row
 * already carried a mark, is not a running user round, or could not be read or
 * patched. That value is what makes the mark this call's own: only a call holding
 * it may revoke the mark ({@link unmarkOwnerFollowedAppend}).
 */
export async function markOwnerFollowedAppend(input: {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly taskId: string;
  readonly childSessionId: string;
  readonly turnId: string;
}): Promise<number | undefined> {
  const { host, taskId, childSessionId, turnId } = input;
  try {
    const task = await host.backgroundTaskService.get(taskId);
    if (
      task?.metadata?.appendInitiator !== 'user' ||
      task.metadata[OWNER_FOLLOWED_MARK] !== undefined ||
      isTerminalTaskStatus(task.status)
    ) {
      return undefined;
    }
    const now = host.nowMs();
    await host.backgroundTaskService.patch(taskId, {
      metadata: { [OWNER_FOLLOWED_MARK]: now },
      updatedAt: now,
    });
    logger.info(
      { event: 'task_append_owner_followed', taskId, childSessionId, turnId },
      'task_append: the owner is waiting for a user-resumed round to finish',
    );
    return now;
  } catch (error) {
    host.matrixLogger?.warn(
      { sessionId: childSessionId, turnId },
      `task_append could not mark task ${taskId} as owner-followed: ${errorText(error)}`,
    );
    return undefined;
  }
}

/**
 * Makes the mark on a round `task_append` really steered into this call's own. The
 * steered `preDelivery` writes nothing when the row already carries a mark, and that
 * mark belongs to another call: one whose steer may still fail and revoke it, which
 * would take this call's promised wake-up with it. Rewriting the mark with a value
 * only this call holds leaves no other call able to revoke it, and this call never
 * will, because its steer landed. A mark this call wrote that is still in place
 * needs nothing; one that is gone is written again.
 *
 * The rewritten value always differs from the one it replaces, even within the same
 * millisecond, so the call that wrote the old value no longer matches it.
 *
 * Same guards as {@link markOwnerFollowedAppend}: only a round that is still the
 * user's own and still running. Best effort; a failure only warns.
 */
export async function confirmOwnerFollowedAppend(input: {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly taskId: string;
  readonly childSessionId: string;
  readonly turnId: string;
  /** What this call's {@link markOwnerFollowedAppend} wrote, when it wrote anything. */
  readonly markedAtMs: number | undefined;
}): Promise<void> {
  const { host, taskId, childSessionId, turnId, markedAtMs } = input;
  try {
    const task = await host.backgroundTaskService.get(taskId);
    if (task?.metadata?.appendInitiator !== 'user' || isTerminalTaskStatus(task.status)) return;
    const current = task.metadata[OWNER_FOLLOWED_MARK];
    if (markedAtMs !== undefined && current === markedAtMs) return;
    const now = host.nowMs();
    const confirmedAtMs = typeof current === 'number' ? Math.max(now, current + 1) : now;
    // Read, then patch: a call revoking its own mark between the two can still drop
    // this one. The window is that narrow and accepted; closing it needs a conditional
    // patch the task store does not have.
    await host.backgroundTaskService.patch(taskId, {
      metadata: { [OWNER_FOLLOWED_MARK]: confirmedAtMs },
      updatedAt: now,
    });
    logger.info(
      {
        event: 'task_append_owner_followed_confirmed',
        taskId,
        childSessionId,
        turnId,
        replacedMark: current === undefined ? 'absent' : 'another_call',
      },
      'task_append: the owner-followed mark now belongs to the call whose steer landed',
    );
  } catch (error) {
    host.matrixLogger?.warn(
      { sessionId: childSessionId, turnId },
      `task_append could not confirm the owner-followed mark on task ${taskId}: ${errorText(error)}`,
    );
  }
}

/**
 * Revokes {@link markOwnerFollowedAppend} when the call that placed it never actually
 * reached the row it marked. The mark promises the owner a `<background-task-finished>`
 * wake-up, so leaving it on a round nothing steered into would wake the owner once more
 * for a round the user is already reading.
 *
 * Paired with the mark rather than moved after delivery: marking only once the steer
 * landed would open a window where the round ends before the mark exists and the owner
 * waits for a notification that never comes.
 *
 * Revoking is only safe for a mark this call wrote, so it takes the value the mark
 * returned and leaves the row alone when the mark carries any other value: that mark
 * belongs to another call — an earlier steer that landed, or a concurrent one that
 * confirmed it ({@link confirmOwnerFollowedAppend}) — and still promises that call's
 * wake-up. A revoked mark of this call's own leaves the row ending `undelivered`,
 * which is where it started.
 *
 * Best effort, and a no-op (logged) when the mark is gone or not this call's. A failure
 * only warns: the worst case is one extra wake-up, which is what an
 * unmarked-but-delivered round would have produced anyway.
 */
export async function unmarkOwnerFollowedAppend(input: {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly taskId: string;
  readonly childSessionId: string;
  readonly turnId: string;
  /** The value this call's {@link markOwnerFollowedAppend} wrote. */
  readonly markedAtMs: number;
  /** Why the call that placed the mark never reached this row; recorded in the log. */
  readonly reason: string;
}): Promise<void> {
  const { host, taskId, childSessionId, turnId, markedAtMs, reason } = input;
  try {
    const task = await host.backgroundTaskService.get(taskId);
    const current = task?.metadata?.[OWNER_FOLLOWED_MARK];
    if (current !== markedAtMs) {
      logger.info(
        {
          event: 'task_append_owner_followed_revoke_skipped',
          taskId,
          childSessionId,
          turnId,
          reason,
          skipped: current === undefined ? 'mark_absent' : 'mark_of_another_call',
        },
        "task_append: left the owner-followed mark alone, it is not this call's to revoke",
      );
      return;
    }
    // Read, then patch: another call confirming its own mark between the two can
    // still lose it. The window is that narrow and accepted; closing it needs a
    // conditional patch the task store does not have.
    const now = host.nowMs();
    // The repository merges metadata and persists it as JSON, which omits
    // `undefined` values — so this drops the key rather than blanking it.
    await host.backgroundTaskService.patch(taskId, {
      metadata: { [OWNER_FOLLOWED_MARK]: undefined },
      updatedAt: now,
    });
    logger.info(
      { event: 'task_append_owner_followed_revoked', taskId, childSessionId, turnId, reason },
      'task_append: the owner is no longer waiting for a user-resumed round to finish',
    );
  } catch (error) {
    host.matrixLogger?.warn(
      { sessionId: childSessionId, turnId },
      `task_append could not revoke the owner-followed mark on task ${taskId}: ${errorText(error)}`,
    );
  }
}

/**
 * The delivery mode this row's terminal write must use, decided here rather than
 * at activation: the owner can only steer into a round that is already running,
 * so `markOwnerFollowedAppend` necessarily lands after the activation chose
 * `undelivered`. Only `undelivered` is ever upgraded — `already-delivered` and
 * `schedule` already say what the owner gets. A row that cannot be read keeps the
 * activation's own mode, with a warn.
 */
async function resolveAppendTerminalDelivery(
  host: LocalTaskRunnerHostWithSessionLookup,
  fields: { readonly taskId: string; readonly childSessionId: string; readonly turnId: string },
  fallback: AppendTerminalDelivery,
): Promise<AppendTerminalDelivery> {
  if (fallback !== 'undelivered') return fallback;
  const { taskId, childSessionId, turnId } = fields;
  let task: BackgroundTask | undefined;
  try {
    task = await host.backgroundTaskService.get(taskId);
  } catch (error) {
    host.matrixLogger?.warn(
      { sessionId: childSessionId, turnId },
      `task_append could not read task ${taskId} to decide its terminal delivery: ${errorText(error)}`,
    );
    return fallback;
  }
  return task?.metadata?.[OWNER_FOLLOWED_MARK] === undefined ? fallback : 'schedule';
}

/**
 * The activation's row could not be persisted; the claim is already released. A
 * failure to take the claim at all (a shutting-down Runtime Conversation) is not
 * this error, so a caller can keep mapping that one to its own contract.
 */
export class AppendRowPersistError extends Error {
  constructor(readonly rowError: unknown) {
    super(rowError instanceof Error ? rowError.message : String(rowError));
    this.name = 'AppendRowPersistError';
  }
}

export interface AppendActivation {
  /**
   * Claims the task for this process and persists its row, in that order, so a
   * stop cascade that can read the row always finds the claim. Throws when the
   * row cannot be persisted, after releasing the claim.
   */
  accept(): Promise<void>;
  /** Hands the claim to the completion handler, which writes the terminal row first. */
  registerCompletion(input: {
    readonly turnId: string;
    readonly completion: Promise<ConversationTurnResult>;
  }): void;
  /**
   * Releases the claim, and writes a terminal row when one was already
   * persisted. Idempotent: the entries can reach it from both their own error
   * path and the outer one, and the row must be written and delivered once.
   */
  fail(
    error: unknown,
    options?: {
      /** `already-delivered` for a round the owner must never hear about. */
      readonly delivery?: AppendTerminalDelivery;
      /**
       * The admission transaction rejected the round, so its row never ran.
       * Marks the row so a later resume decision skips it as a source task.
       */
      readonly admissionRejected?: boolean;
    },
  ): Promise<void>;
}

/**
 * The one activation lifecycle both append callers share: claim, then persist
 * the row; on a persist failure release with `row_persist_failed`; on a later
 * failure write the terminal row first and only then release with
 * `activation_failed`. That order is what the Session stop cascade re-reads, so
 * it lives here rather than in each caller. `task_append` and the user-resume
 * binding keep only their own Turn-id mapping check and error wrapping.
 *
 * The terminal delivery follows the initiator: a round the user drove from the
 * child Session never wakes the owner, because the user is already reading that
 * Session — its result reaches the owner as an unread finished task in the next
 * turn's background reminder. A `task_append` round keeps today's wake-up.
 */
export function openAppendActivation(input: AppendTaskRowInput): AppendActivation {
  const { host, taskId, turnId, childSessionId } = input;
  const delivery: AppendTerminalDelivery =
    input.appendInitiator === 'user' ? 'undelivered' : 'schedule';
  let admission: AppendAdmission | undefined;
  let rowCreated = false;
  // One terminal outcome per activation: the entries can call `fail` twice, and a
  // completion plus a late `fail` must not both write the row.
  let settled = false;
  return {
    accept: async () => {
      // Claimed before the row exists, so a Session stop cascade can stop it.
      admission = admitAppendActivation(host, taskId, childSessionId, turnId);
      try {
        await createAppendTaskRow(input);
        rowCreated = true;
      } catch (error) {
        admission.release('row_persist_failed');
        host.matrixLogger?.warn(
          { sessionId: childSessionId, turnId },
          `task_append could not persist task ${taskId} before Turn delivery: ${errorText(error)}`,
        );
        throw new AppendRowPersistError(error);
      }
    },
    registerCompletion: ({ turnId: settledTurnId, completion }) => {
      settled = true;
      registerAppendCompletion({
        host,
        taskId,
        turnId: settledTurnId,
        childSessionId,
        completion,
        sourceTask: input.sourceTask,
        ...(admission ? { admission } : {}),
        delivery,
      });
    },
    fail: async (error, options) => {
      if (settled) return;
      settled = true;
      if (rowCreated) {
        if (options?.admissionRejected) {
          await markAdmissionRejected({ host, taskId, childSessionId, turnId });
        }
        await persistActivatedAppendAdmissionFailure({
          host,
          taskId,
          childSessionId,
          turnId,
          error,
          delivery: options?.delivery ?? delivery,
        });
      }
      // After the terminal write above, the order the cascade's re-read relies on.
      admission?.release('activation_failed');
    },
  };
}

/**
 * Marks a row whose admission transaction rejected the round, so the next
 * resume decision skips it as a source task. Best effort: the terminal write
 * that follows is what the owner and the stop cascade read.
 */
async function markAdmissionRejected(input: {
  readonly host: LocalTaskRunnerHostWithSessionLookup;
  readonly taskId: string;
  readonly childSessionId: string;
  readonly turnId: string;
}): Promise<void> {
  try {
    await input.host.backgroundTaskService.patch(input.taskId, {
      metadata: { admissionRejected: true },
      updatedAt: input.host.nowMs(),
    });
  } catch (error) {
    input.host.matrixLogger?.warn(
      { sessionId: input.childSessionId, turnId: input.turnId },
      `task_append could not mark task ${input.taskId} as admission-rejected: ${errorText(error)}`,
    );
  }
}

const INHERITED_AGENT_METADATA_KEYS = [
  'agentName',
  'requestedAgentName',
  'resolvedAgentName',
  'exactOwnerName',
  'trustedBuiltin',
  'canonicalRole',
] as const;

function inheritedAgentMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const inherited: Record<string, unknown> = {};
  for (const key of INHERITED_AGENT_METADATA_KEYS) {
    if (metadata[key] !== undefined) inherited[key] = metadata[key];
  }
  return inherited;
}

/**
 * §7.1: exactly one background handler per activated append. Success, failure,
 * abort and completion rejection all reach the shared terminal writer, so the
 * row cannot stay `running` and the owner is notified through the existing
 * background delivery.
 */
function registerAppendCompletion(args: {
  host: LocalTaskRunnerHostWithSessionLookup;
  taskId: string;
  turnId: string;
  childSessionId: string;
  completion: Promise<ConversationTurnResult>;
  sourceTask: BackgroundTask;
  admission?: AppendAdmission;
  /** `undelivered` for a round the owner must not be woken for; `schedule` by default. */
  delivery?: AppendTerminalDelivery;
}): void {
  const settled = (async () => {
    let result: LocalTaskRunResult | { failure: unknown };
    try {
      result = toAppendRunResult(await args.completion, args.sourceTask, args.childSessionId);
    } catch (error) {
      result = { failure: error };
    }
    await persistLocalSubagentTaskTerminal({
      host: args.host,
      taskId: args.taskId,
      result,
      delivery: await resolveAppendTerminalDelivery(
        args.host,
        { taskId: args.taskId, childSessionId: args.childSessionId, turnId: args.turnId },
        args.delivery ?? 'schedule',
      ),
    });
  })();
  // The claim ends only after the terminal row is written: a stop cascade that no
  // longer finds the claim re-reads the row and must then see it terminal.
  if (args.admission) {
    args.admission.bind(settled);
  } else {
    // Every activation passes the accept guard that takes the claim; a missing one
    // means a stop cascade would skip this row as another process's work.
    logAppendAdmission('warn', 'unclaimed_activation', {
      taskId: args.taskId,
      childSessionId: args.childSessionId,
      turnId: args.turnId,
    });
  }
  observeAppendCompletion(settled, args);
}

/**
 * A compatibility/delivery failure can occur after the activation guard has
 * durably created the candidate row but before the caller receives an ACK.
 * That row belongs only to this activation, so it gets the same terminal
 * writer and owner notification as an execution failure. Active-steer errors
 * intentionally never enter here: they operate on someone else's task row.
 */
function observeAppendCompletion(
  settled: Promise<void>,
  args: {
    host: LocalTaskRunnerHostWithSessionLookup;
    taskId: string;
    childSessionId: string;
    turnId: string;
  },
): void {
  const observe = async (): Promise<void> => {
    try {
      await settled;
    } catch (error: unknown) {
      args.host.matrixLogger?.warn(
        { sessionId: args.childSessionId, turnId: args.turnId },
        `task_append could not persist the terminal state of task ${args.taskId}: ${errorText(error)}`,
      );
    }
  };
  queueMicrotask(observe as () => void);
}

async function persistActivatedAppendAdmissionFailure(args: {
  host: LocalTaskRunnerHostWithSessionLookup;
  taskId: string;
  childSessionId: string;
  turnId: string;
  error: unknown;
  /**
   * `already-delivered` for a row the owner must never hear about: a queued
   * round rejected at admission never ran, its message stays queued for the
   * next dispatch, and a failure notice would report work that did not happen.
   */
  delivery?: AppendTerminalDelivery;
}): Promise<void> {
  try {
    await persistLocalSubagentTaskTerminal({
      host: args.host,
      taskId: args.taskId,
      result: { failure: args.error },
      delivery: await resolveAppendTerminalDelivery(
        args.host,
        { taskId: args.taskId, childSessionId: args.childSessionId, turnId: args.turnId },
        args.delivery ?? 'schedule',
      ),
    });
  } catch (terminalError) {
    args.host.matrixLogger?.warn(
      { sessionId: args.childSessionId, turnId: args.turnId },
      `task_append could not persist the post-admission failure for task ${args.taskId}: ${
        terminalError instanceof Error ? terminalError.message : String(terminalError)
      }`,
    );
  }
}

function toAppendRunResult(
  result: ConversationTurnResult,
  sourceTask: BackgroundTask,
  childSessionId: string,
): LocalTaskRunResult {
  const metadata = sourceTask.metadata ?? {};
  const finalText = result.messages
    .filter((message) => message.role === 'assistant' && message.text)
    .map((message) => message.text)
    .join('\n')
    .trim();
  const requestedAgentName = requestedAgentNameOf(sourceTask);
  const resolvedAgentName =
    stringMetadata(metadata.resolvedAgentName) ?? stringMetadata(metadata.agentName);
  const status = appendResultStatus(result.status);
  const errorMessage = appendResultError(result);
  // The same projection the first run and the injected turn use, so a continued
  // task reports the scripts this round saved and nothing from earlier rounds.
  const savedPtcScripts = result.committedFacts?.savedPtcScripts?.map((script) => ({
    path: script.path,
    scope: script.scope,
    ...(script.description ? { description: script.description } : {}),
    overwritten: script.overwritten,
  }));
  return {
    status,
    requestedAgentName,
    ...(resolvedAgentName ? { resolvedAgentName } : {}),
    subSessionId: childSessionId,
    subTurnId: result.turnId,
    ...(finalText ? { finalText } : {}),
    ...(savedPtcScripts?.length ? { savedPtcScripts } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  };
}

function appendResultStatus(
  status: ConversationTurnResult['status'],
): LocalTaskRunResult['status'] {
  if (status === 'completed') return 'succeeded';
  if (status === 'aborted') return 'aborted';
  return 'failed';
}

function appendResultError(result: ConversationTurnResult): string | undefined {
  return result.status === 'completed'
    ? undefined
    : (result.error ?? `Conversation turn ${result.status}`);
}

function stringMetadata(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
