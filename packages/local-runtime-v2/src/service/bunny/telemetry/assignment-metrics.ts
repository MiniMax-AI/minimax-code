import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import { METRIC_DEFINITIONS } from '@mavis/shared/local-runtime-logging/metric-registry';
import {
  incrementMetric,
  type MetricsClient,
  type RegisteredMetricLabels,
} from '@mavis/shared/local-runtime-logging/metrics';

import type { AssignmentTaskHistoryWrite } from '../../session-system/index.js';

/*
 * Bunny's assignment and task metrics (registered in the shared metric registry). Counted here
 * rather than from the generic tool metrics: Bunny calls assignment_* inside run_code, whose
 * child calls never reach `pi_tool_call_total`. Tasks other coordinators dispatched are not
 * counted.
 *
 * - `bunny_task_created_total`: each task Bunny created, from its `task.opened` event, by
 *   where and why it was dispatched.
 * - `bunny_assignment_total`: Bunny's other calls that succeeded, by `action` send | cancel |
 *   stop and `reason` (a send's rework | supplement | decision, `none` otherwise).
 * - `bunny_task_abnormal_total`: Bunny's tasks that went wrong, one count per history event.
 * - `bunny_task_closed_total` and `bunny_task_tokens_total`: each closed Bunny task, and the
 *   incremental four-category tokens (`tokenDelta`, falling back to `totalTokens` on legacy events)
 *   recorded on that close, by close state.
 */

export type BunnyAssignmentAction = RegisteredMetricLabels<'bunny_assignment_total'>['action'];

type TaskCreatedLabels = RegisteredMetricLabels<'bunny_task_created_total'>;
type TaskCloseState = RegisteredMetricLabels<'bunny_task_closed_total'>['state'];
type BunnyTaskAbnormalKind = RegisteredMetricLabels<'bunny_task_abnormal_total'>['kind'];
type Counter = Pick<MetricsClient, 'counter'>;

// Label values come from the registry: a value it adds is counted here without a second list.
const ASSIGNMENT_LABELS = METRIC_DEFINITIONS.bunny_assignment_total.labels;
const TASK_CREATED_LABELS = METRIC_DEFINITIONS.bunny_task_created_total.labels;
const TASK_CLOSE_STATES = METRIC_DEFINITIONS.bunny_task_closed_total.labels.state;

/** Where and why a create was dispatched, as its `task.opened` payload recorded it. */
interface AssignmentDispatchFacts {
  readonly execLocation?: unknown;
  readonly trigger?: unknown;
}

/**
 * The labels of one counted call; only a send carries a reason.
 * @internal Exported only for focused tests.
 */
export function assignmentMetricLabels(
  action: BunnyAssignmentAction,
  reason?: unknown,
): RegisteredMetricLabels<'bunny_assignment_total'> {
  return {
    action,
    reason: action === 'send' ? (known(ASSIGNMENT_LABELS.reason, reason) ?? 'none') : 'none',
  };
}

/**
 * The labels of one created task: each dispatch fact, `unknown` when the history lacks it or
 * records a value the registry does not list.
 * @internal Exported only for focused tests.
 */
export function taskCreatedLabels(dispatch: AssignmentDispatchFacts): TaskCreatedLabels {
  return {
    exec_location: known(TASK_CREATED_LABELS.exec_location, dispatch.execLocation) ?? 'unknown',
    trigger: known(TASK_CREATED_LABELS.trigger, dispatch.trigger) ?? 'unknown',
  };
}

function known<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find((candidate) => candidate === value);
}

/** Counts one succeeded call; counting never fails the call. */
export function countAssignment(
  metrics: Counter | undefined,
  action: BunnyAssignmentAction,
  reason?: unknown,
): void {
  incrementMetric(metrics, 'bunny_assignment_total', 1, assignmentMetricLabels(action, reason));
}

/**
 * What a history event of one of Bunny's tasks records for the metrics: a new task opened
 * (create) or Bunny's own cancel closing it. A cancel of a task already closed writes no event
 * and is not counted. Sends and stops are counted where they succeed instead: a send whose
 * message is never admitted is rolled back, and a stop changes no task state.
 */
function historyCall(event: AssignmentTaskHistoryWrite): 'create' | 'cancel' | undefined {
  if (event.type === 'task.opened') return 'create';
  if (
    event.type === 'task.closed' &&
    event.payload.state === 'cancelled' &&
    event.payload.by === 'assigner'
  )
    return 'cancel';
  return undefined;
}

function historyAbnormalKind(event: AssignmentTaskHistoryWrite): BunnyTaskAbnormalKind | undefined {
  if (event.type === 'task.stalled') return 'stalled';
  if (event.type !== 'task.round_ended') return undefined;
  const { state, errorKind } = event.payload;
  if (state === 'failed') return errorKind === 'network' ? 'network' : 'error';
  if (state === 'aborted') return 'stopped';
  if (state === 'interrupted') return 'restart';
  return undefined;
}

/** A closed task's state and the incremental tokens it recorded, if any; undefined for other events. */
function historyClosedTask(
  event: AssignmentTaskHistoryWrite,
): { readonly state: TaskCloseState; readonly tokens?: number } | undefined {
  if (event.type !== 'task.closed') return undefined;
  const state = known(TASK_CLOSE_STATES, event.payload.state) ?? 'other';
  const rawTokens =
    event.payload.tokenDelta !== undefined ? event.payload.tokenDelta : event.payload.totalTokens;
  // Tasks closed before the history recorded tokens close without them.
  if (typeof rawTokens !== 'number' || !Number.isFinite(rawTokens) || rawTokens < 0)
    return { state };
  return { state, tokens: rawTokens };
}

/** Counts what one history write recorded for Bunny's tasks. A metric never fails the write. */
function countAssignmentHistory(
  metrics: Counter | undefined,
  events: readonly AssignmentTaskHistoryWrite[],
): void {
  if (!metrics) return;
  for (const event of events) {
    if (!isBunnyAgentName(event.assignerAgentName)) continue;
    const call = historyCall(event);
    if (call === 'create')
      incrementMetric(metrics, 'bunny_task_created_total', 1, taskCreatedLabels(event.payload));
    if (call === 'cancel') countAssignment(metrics, 'cancel');
    const kind = historyAbnormalKind(event);
    if (kind) incrementMetric(metrics, 'bunny_task_abnormal_total', 1, { kind });
    const closed = historyClosedTask(event);
    if (!closed) continue;
    incrementMetric(metrics, 'bunny_task_closed_total', 1, { state: closed.state });
    if (closed.tokens !== undefined)
      incrementMetric(metrics, 'bunny_task_tokens_total', closed.tokens, { state: closed.state });
  }
}

/** The history observer of the task repository: Bunny's task metrics, see the top of this file. */
export function bunnyTaskHistoryMetrics(metrics?: Counter) {
  return (_tx: unknown, events: readonly AssignmentTaskHistoryWrite[]): void =>
    countAssignmentHistory(metrics, events);
}
