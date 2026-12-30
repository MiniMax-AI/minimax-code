import type { SessionAssignment, SessionRecord } from '../../session-system/index.js';
import type {
  AssignmentConclusion,
  AssignmentOptions,
  AssignmentSummaryItem,
} from '../contracts.js';
import { conclusionNotRecorded, isVerdictGated } from '../verdict/verdict-gate.js';

/** 失败通知可能按同一请求或错误去重，结案始终只认实际交付的轮次。 */
export function conclusionKey(sessionId: string, turnId: string, state: string) {
  return `${sessionId}:${turnId}:${state}`;
}

/** One conclusion of a batch, checked and shaped before anything is written. */
export interface PreparedConclusion {
  readonly result: AssignmentConclusion;
  readonly summaryItem: AssignmentSummaryItem;
  /** The verdict gate owns this task's conclusion; it closes through closeGated. */
  readonly gated: boolean;
  /** The task's own background work still runs; concluding it would strand that result. */
  readonly backgroundRunning: boolean;
}

/** What preparing one conclusion needs from the service that owns the task graph. */
export interface ConclusionPorts {
  readonly requireTask: (sessionId: string) => Promise<SessionRecord>;
  readonly requireAssignment: (task: SessionRecord) => Promise<SessionAssignment>;
  readonly conclusionBlock: (assignment: SessionAssignment) => string | undefined;
  /**
   * Why this task may not be concluded because the user stopped its review, or undefined.
   *
   * Checked here, with every other refusal that runs before a batch writes, rather than where the
   * conclusions land: a batch is validated in full before any of it is written, and a refusal that
   * only surfaced mid-loop left the tasks before it already closed while the caller was told the
   * batch had not been recorded.
   */
  readonly stoppedReviewBlock: (
    assignment: SessionAssignment,
    userAskedRecheck: boolean,
  ) => string | undefined;
  readonly facts: Pick<
    AssignmentOptions['facts'],
    'lastTurn' | 'hasRunningBackgroundTask' | 'hasUndeliveredBackgroundTask'
  >;
}

/** An error carrying the code the assignment tools report it under. */
function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

export async function hasPendingTaskBackgroundWork(
  facts: Pick<
    AssignmentOptions['facts'],
    'hasRunningBackgroundTask' | 'hasUndeliveredBackgroundTask'
  >,
  sessionId: string,
): Promise<boolean> {
  return (
    (await facts.hasRunningBackgroundTask?.(sessionId)) === true ||
    (await facts.hasUndeliveredBackgroundTask?.(sessionId)) === true
  );
}

/**
 * Whether something other than a review still owns the task's conclusion.
 *
 * The verdict gate owns a gated task's conclusion: the old path never writes it, and never
 * redelivers its report either, since the review that matters is the review task's.
 *
 * A task whose own non-shell background subagents are still running or have undelivered terminal
 * notifications is not done either: its review ends without closing it, and their results reach
 * the task, which finishes its work and reports again.
 */
export async function reviewConclusionHeld(
  assignment: SessionAssignment,
  success: boolean,
  sessionId: string,
  facts: Pick<
    AssignmentOptions['facts'],
    'hasRunningBackgroundTask' | 'hasUndeliveredBackgroundTask'
  >,
): Promise<boolean> {
  if (isVerdictGated(assignment)) return true;
  if (!success) return false;
  return hasPendingTaskBackgroundWork(facts, sessionId);
}

/**
 * Checks and shapes one conclusion, writing nothing: a batch is validated in full before any
 * of it lands, so a refusal here leaves every task in it exactly as it was.
 */
export async function prepareConclusion(
  ports: ConclusionPorts,
  item: {
    readonly sessionId: string;
    readonly summary: string;
    /** The user asked for this task's stopped review to be re-checked; see {@link AssignmentConclusion}. */
    readonly userAskedRecheck?: boolean;
    /** The deliverables Bunny names; see {@link AssignmentConclusion}. */
    readonly deliverables?: readonly string[];
  },
): Promise<PreparedConclusion> {
  const task = await ports.requireTask(item.sessionId);
  const assignment = await ports.requireAssignment(task);
  // A reviewed task may only be concluded once its verdict landed and Bunny read it.
  // With the gate switched off nothing holds it: the kill switch has to be a way out, not
  // a second lock, and a task whose gate was released while the switch is off closes here.
  const blocked = ports.conclusionBlock(assignment);
  if (blocked) throw coded(blocked, 'ASSIGNMENT_VERDICT_REQUIRED');
  // A review the user stopped is refused here too, so a batch holding one writes nothing at all.
  const stopped = ports.stoppedReviewBlock(assignment, item.userAskedRecheck === true);
  if (stopped) throw conclusionNotRecorded([task.sessionId], stopped);
  const turn = await ports.facts.lastTurn(task.sessionId);
  if (!turn) throw new Error('Task has no result to summarize');
  const summary = item.summary.trim();
  return {
    result: {
      sessionId: task.sessionId,
      workspaceDir: task.workspaceDir,
      executorRuntimeId: assignment.executorRuntimeId,
      reportKey: conclusionKey(task.sessionId, turn.turnId, turn.state),
      summary,
      ...(assignment.assignedAt === undefined ? {} : { assignedAt: assignment.assignedAt }),
      // Carried through rather than re-derived: only the caller knows whether the user asked.
      ...(item.userAskedRecheck === true ? { userAskedRecheck: true as const } : {}),
      ...(item.deliverables ? { deliverables: [...item.deliverables] } : {}),
    },
    summaryItem: {
      sessionId: task.sessionId,
      title: task.title ?? '',
      summary,
      // Stable across coordinator turns, different for a real new task result.
      revision: `${assignment.assignedAt}:${turn.turnId}:${turn.state}`,
      // No files: Bunny's conversation shows none. They stay with the task, in its panel
      // and in the completion closeReviewed records below.
    },
    // Only a gate that is still linked routes the conclusion through closeGated. A released gate
    // goes through closeReviewed whichever way the switch is set, so one fact records one way:
    // closeGated writes no reReviewed mark, and the same task concluded with the switch on would
    // carry one. It also keeps an already-closed task benign there instead of a failed write.
    gated: isVerdictGated(assignment),
    // A task whose own non-shell background subagents are still running or undelivered is not done,
    // whichever path would close it: its result reaches the task, not the conclusion.
    backgroundRunning: await hasPendingTaskBackgroundWork(ports.facts, task.sessionId),
  };
}
