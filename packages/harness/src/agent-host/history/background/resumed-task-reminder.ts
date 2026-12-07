import { escapeXmlAttribute } from '../../xml-attribute.js';

/** The row status a resumed round can carry when its reminder is built. */
type ResumedTaskReminderStatus =
  | 'queued'
  | 'running'
  | 'stopping'
  | 'succeeded'
  | 'failed'
  | 'canceled'
  | 'lost';

/** One task child Session round the user resumed; each is announced at most once. */
export interface ResumedTaskReminderFact {
  readonly taskId: string;
  readonly resumedFromTaskId: string;
  readonly childSessionId: string;
  /** The round's real status: still running, or the terminal status it reached. */
  readonly status: ResumedTaskReminderStatus;
  readonly description?: string;
}

/**
 * Opening tag of the announced block. The executor matches it against the user
 * message prefix, so only a Turn that really carries the block can confirm ids.
 */
export const RESUMED_TASKS_REMINDER_TAG = '<background-task-resumed>';

/** The block this Turn placed, and the rounds it announced. */
export interface ResumedTasksReminder {
  readonly block: string;
  /**
   * Candidates for post-commit confirmation. Non-empty only when `block` is
   * non-empty, so a Turn without the block never marks a round announced.
   */
  readonly taskIds: readonly string[];
}

const NO_RESUMED_TASKS: ResumedTasksReminder = { block: '', taskIds: [] };

/**
 * The owner's one-shot notice about rounds the user resumed from their task
 * child Sessions. Delivered on the owner's next prompted Turn without waking it.
 */
function buildResumedTasksReminderBlock(tasks: readonly ResumedTaskReminderFact[]): string {
  if (tasks.length === 0) return '';
  return [
    RESUMED_TASKS_REMINDER_TAG,
    'The user resumed these tasks from their sessions. Some are still running and some have already finished; none of them wake this session when they finish, unless you task_append into one. A finished one stays unread until you read it: check it with task_query, then read it with task_output.',
    ...tasks.map((task) => {
      const description = task.description
        ? ` description="${escapeXmlAttribute(task.description)}"`
        : '';
      return (
        `  <task task_id="${escapeXmlAttribute(task.taskId)}"` +
        ` resumed_from="${escapeXmlAttribute(task.resumedFromTaskId)}"` +
        ` session_id="${escapeXmlAttribute(task.childSessionId)}"` +
        ` status="${escapeXmlAttribute(task.status)}"${description}/>`
      );
    }),
    'Do not start new tasks for the same work. Use task_stop to stop the ones still running.',
    '</background-task-resumed>',
  ].join('\n');
}

export interface LocalTurnInputPreparerLogger {
  warn?(obj: unknown, msg?: string): void;
  debug?(obj: unknown, msg?: string): void;
}

/**
 * The owner's one-shot notice about rounds the user resumed from their task
 * child Sessions. Reading the facts marks nothing; the owner confirms
 * {@link ResumedTasksReminder.taskIds} after the Turn is durably committed, so a
 * Turn that fails before or during the model call announces them again.
 * Never fails the Turn: a host that cannot read the facts logs and announces
 * nothing.
 */
export async function buildResumedTasksReminder<
  TSession extends { readonly sessionId: string },
>(input: {
  readonly build:
    | ((input: {
        readonly session: TSession;
      }) => Promise<readonly ResumedTaskReminderFact[]>)
    | undefined;
  readonly session: TSession;
  readonly executionMode?: 'continuation';
  readonly logger?: LocalTurnInputPreparerLogger;
}): Promise<ResumedTasksReminder> {
  if (!input.build) return NO_RESUMED_TASKS;
  if (input.executionMode === 'continuation') {
    // A continuation re-enters the loop without a new user message, so a prefix
    // would never reach history or the model request. Announcing here would
    // confirm ids for a reminder nobody read; the next prompted Turn announces.
    input.logger?.debug?.(
      { sessionId: input.session.sessionId, reason: 'continuation-turn' },
      'background-task-resumed reminder skipped',
    );
    return NO_RESUMED_TASKS;
  }
  try {
    const tasks = await input.build({ session: input.session });
    const block = buildResumedTasksReminderBlock(tasks);
    if (!block) return NO_RESUMED_TASKS;
    return { block, taskIds: tasks.map((task) => task.taskId) };
  } catch (error) {
    // Never silent: a dropped reminder is why the owner cannot tell a resumed
    // round from work it should start again.
    input.logger?.warn?.(
      {
        sessionId: input.session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      },
      'background-task-resumed reminder facts could not be read',
    );
    return NO_RESUMED_TASKS;
  }
}
