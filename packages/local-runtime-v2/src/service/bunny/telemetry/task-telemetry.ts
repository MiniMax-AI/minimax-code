import type { AppDb } from '../../../infra/db/client.js';
import { sessions } from '../../../infra/db/schema/sessions.js';
import { and, asc, desc, inArray, eq } from 'drizzle-orm';
import { BUNNY_AGENT_NAME, isBunnyAgentName } from '@mavis/shared/agent-avatar';
import type { BunnyDb, BunnyTx } from '../../../infra/db/bunny-store.js';
import {
  bunnyAssignmentTaskEvents,
  bunnyAssignmentTasks,
  bunnyTaskTelemetry,
} from '../../../infra/db/schema/bunny-store.js';
import {
  ASSIGNMENT_DISPATCH_TRIGGERS,
  ASSIGNMENT_EXEC_LOCATIONS,
  type AssignmentTaskHistoryWrite,
} from '../../session-system/index.js';
import {
  incrementMetric,
  type MetricsClient,
} from '@mavis/shared/local-runtime-logging/metrics';
import { bunnyTaskHistoryMetrics } from './assignment-metrics.js';

type Row = typeof bunnyTaskTelemetry.$inferInsert;
const CLOSE_STATES = new Set(['completed', 'cancelled', 'taken_over']);
const REASONS = new Set(['review_passed', 'user_marked', 'cancelled', 'error', 'taken_over', 'stalled']);
const TRIGGERS = new Set<string>(ASSIGNMENT_DISPATCH_TRIGGERS.filter((t) => t !== 'unknown'));
const EXEC_LOCATIONS = new Set<string>(ASSIGNMENT_EXEC_LOCATIONS);

function openedTaskParams(p: Readonly<Record<string, unknown>>): Record<string, string> {
  const params: Record<string, string> = {};
  if (typeof p.trigger === 'string' && TRIGGERS.has(p.trigger)) params.trigger = p.trigger;
  if (typeof p.execLocation === 'string' && EXEC_LOCATIONS.has(p.execLocation))
    params.exec_location = p.execLocation;
  if (typeof p.spaceId === 'string' && p.spaceId.trim()) params.space_id = p.spaceId.trim();
  if (typeof p.dispatchTurnId === 'string' && p.dispatchTurnId.trim())
    params.dispatch_turn_id = p.dispatchTurnId.trim();
  return params;
}

const EVENT_NAME_BY_FACT_TYPE: Readonly<Record<string, string>> = {
  'task.opened': 'bunny_task_create',
  'task.closed': 'bunny_task_close',
  'task.reopened': 'bunny_task_reopen',
};

function reopenedTaskParams(p: Readonly<Record<string, unknown>>): Record<string, string> {
  return typeof p.turnId === 'string' && p.turnId.trim() ? { turn_id: p.turnId.trim() } : {};
}

function extraFactParams(
  type: string,
  payload: Readonly<Record<string, unknown>>,
): Record<string, string> | undefined {
  if (type === 'task.opened') return openedTaskParams(payload);
  if (type === 'task.closed') return closedTaskParams(payload);
  return reopenedTaskParams(payload);
}

/** Original persisted history identity and time; never renderer state or replay time. */
function taskTelemetryRow(fact: AssignmentTaskHistoryWrite): Row | undefined {
  const eventName = EVENT_NAME_BY_FACT_TYPE[fact.type];
  if (!eventName || !isBunnyAgentName(fact.assignerAgentName)) return;
  const extra = extraFactParams(fact.type, fact.payload);
  if (!extra) return;
  return {
    eventId: `${fact.taskId}:${fact.type}:${fact.seq}:${fact.createdAtMs}`,
    event: eventName,
    sessionId: fact.sessionId,
    seq: fact.seq,
    occurredAtMs: fact.createdAtMs,
    params: {
      task_session_id: fact.sessionId,
      assigner_session_id: fact.assignerSessionId,
      assigner_agent_name: fact.assignerAgentName,
      ...extra,
    },
  };
}

function closedTaskParams(
  p: Readonly<Record<string, unknown>>,
): Record<string, string> | undefined {
  const params: Record<string, string> = {};

  if (!CLOSE_STATES.has(String(p.state))) return;
  params.state = String(p.state);
  params.by = p.by === 'assigner' ? 'bunny' : 'user';
  if (REASONS.has(String(p.reason))) params.reason = String(p.reason);
  for (const [field, key] of Object.entries({
    user_turns: 'userTurns',
    user_message_count: 'userMessages',
    duration_ms: 'durationMs',
    total_tokens: 'totalTokens',
    token_delta: 'tokenDelta',
    net_token_delta: 'netTokenDelta',
  })) {
    if (typeof p[key] === 'number' && Number.isFinite(p[key]) && p[key] >= 0)
      params[field] = String(p[key]);
  }
  if (typeof p.userTookOver === 'boolean') params.user_took_over = String(p.userTookOver);
  return params;
}

function resolveFirstBunnyTaskId(tx: BunnyTx): string | undefined {
  const row = tx
    .select({ taskId: bunnyAssignmentTaskEvents.taskId })
    .from(bunnyAssignmentTaskEvents)
    .innerJoin(
      bunnyAssignmentTasks,
      eq(bunnyAssignmentTasks.taskId, bunnyAssignmentTaskEvents.taskId),
    )
    .where(
      and(
        eq(bunnyAssignmentTaskEvents.type, 'task.opened'),
        eq(bunnyAssignmentTasks.assignerAgentName, BUNNY_AGENT_NAME),
      ),
    )
    .orderBy(asc(bunnyAssignmentTaskEvents.createdAtMs), asc(bunnyAssignmentTaskEvents.seq))
    .limit(1)
    .get();
  return row?.taskId;
}

/** Same transaction as the task history. Failed analytics must not fail the task mutation. */
export function bunnyTaskHistoryObserver(
  ownerKind: string | undefined,
  metrics?: Pick<MetricsClient, 'counter'>,
  sessionDb?: AppDb,
) {
  const count = bunnyTaskHistoryMetrics(metrics);
  return (tx: BunnyTx, events: readonly AssignmentTaskHistoryWrite[]): void => {
    count(tx, events);
    if (ownerKind !== 'electron') return;
    try {
      const rows = events.flatMap((event) => {
        const row = taskTelemetryRow(event);
        return row ? [{ row, taskId: event.taskId }] : [];
      });
      if (!rows.length) return;
      const firstBunnyTaskId = resolveFirstBunnyTaskId(tx);
      for (const { row, taskId } of rows) {
        if (firstBunnyTaskId) {
          row.params.is_first_task = String(taskId === firstBunnyTaskId);
        }
        row.params.agent_name =
          sessionDb
            ?.select({ name: sessions.agentName })
            .from(sessions)
            .where(eq(sessions.sessionId, row.sessionId))
            .get()?.name ?? 'default';
      }
      tx.insert(bunnyTaskTelemetry)
        .values(rows.map(({ row }) => row))
        .onConflictDoNothing()
        .run();
      const overflow = tx
        .select({ id: bunnyTaskTelemetry.eventId })
        .from(bunnyTaskTelemetry)
        .orderBy(desc(bunnyTaskTelemetry.occurredAtMs), desc(bunnyTaskTelemetry.seq))
        .limit(200)
        .offset(10_000)
        .all();
      const dropped = overflow;
      if (dropped.length) {
        tx.delete(bunnyTaskTelemetry)
          .where(
            inArray(
              bunnyTaskTelemetry.eventId,
              dropped.map((row) => row.id),
            ),
          )
          .run();
        incrementMetric(metrics, 'bunny_telemetry_dropped_total', dropped.length, {
          reason: 'outbox_full',
        });
      }
    } catch {
      try {
        incrementMetric(metrics, 'bunny_telemetry_dropped_total', 1, { reason: 'write_failed' });
      } catch {
        /* Fail open. */
      }
    }
  };
}

/** Exact acknowledgements cannot delete a newer event after reset or a concurrent drain. */
export class BunnyTaskTelemetry {
  constructor(private readonly store: { readonly db: BunnyDb; hasData(): boolean }) {}
  pending(limit = 100) {
    if (!this.store.hasData()) return [];
    return this.store.db
      .select()
      .from(bunnyTaskTelemetry)
      .orderBy(asc(bunnyTaskTelemetry.occurredAtMs), asc(bunnyTaskTelemetry.seq))
      .limit(Math.min(200, limit))
      .all();
  }
  acknowledge(eventIds: readonly string[]): void {
    if (!eventIds.length || !this.store.hasData()) return;
    this.store.db
      .delete(bunnyTaskTelemetry)
      .where(inArray(bunnyTaskTelemetry.eventId, [...eventIds]))
      .run();
  }
}

/** Headless hosts neither produce nor expose Desktop business analytics. */
export function createBunnyTaskTelemetry(
  ownerKind: string | undefined,
  store: ConstructorParameters<typeof BunnyTaskTelemetry>[0],
) {
  return ownerKind === 'electron' ? new BunnyTaskTelemetry(store) : undefined;
}
