import type { SessionStreamReservation } from '../../service/session-system/index.js';
import {
  DESKTOP_SUBAGENT_CONCURRENCY_REJECTION,
  type AgentHostTurnOutcome,
  type SteerSessionResult,
} from '../../service/turn-system/index.js';
import { ApplicationError } from './errors.js';
export class WorkspaceInitialSnapshotGateError extends Error {
  constructor(opts?: unknown) { super("Workspace snapshot failed"); void opts; }
}
export type WorkspaceSessionStartGate = { prepareForSessionStart(sessionId: string): Promise<unknown> };

/**
 * Application-owned port for a user action that continues a finished task
 * child Session as an appended round of its owner. The implementation lives in
 * `service/team/execution/task-child-user-resume.ts`; composition supplies it,
 * so this layer never imports the task domain.
 */
export interface TaskChildResumeBindingPort {
  /**
   * The Turn the caller must admit: the client's own id when it sent one, and
   * `turn_task_bg_<taskId>` otherwise. The client registers browser context,
   * replay receipts and UI state under its id before the request leaves, so
   * overriding it would strand all three.
   */
  readonly turnId: string;
  /** Runs inside pre-delivery accept, before the Turn can be delivered. */
  accept(turnId: string): Promise<void>;
  registerCompletion(input: {
    readonly turnId: string;
    readonly completion: Promise<AgentHostTurnOutcome>;
  }): void;
  /**
   * Releases the claim and writes the terminal row when one was persisted.
   * Idempotent, because an entry can reach it from both its own error path and
   * the outer one and the row must be written and delivered exactly once.
   */
  fail(
    error: unknown,
    options?: {
      /** `already-delivered` for a round the owner must never hear about. */
      readonly delivery?: 'already-delivered';
      /**
       * The admission transaction rejected the round, so its row never ran.
       * Marks the row so a later resume decision skips it as a source task
       * instead of chaining the next round onto an empty one.
       */
      readonly admissionRejected?: boolean;
    },
  ): Promise<void>;
}

type TaskChildResumeDecision =
  | { readonly kind: 'skip' }
  | {
      readonly kind: 'rejected';
      readonly reason: 'subagent-concurrency-limit';
      readonly active: number;
      readonly limit: number;
    }
  | { readonly kind: 'resume'; readonly binding: TaskChildResumeBindingPort };

export interface TaskChildResumePort {
  prepare(input: {
    readonly childSessionId: string;
    /** The Turn id the client already reserved for this send, when it has one. */
    readonly requestedTurnId?: string;
  }): Promise<TaskChildResumeDecision>;
  /**
   * The owner's live child-Agent occupancy, read when an admission transaction
   * already rejected the round and therefore carries no occupancy of its own.
   * Undefined when the Session is not a task child or occupancy is unreadable.
   */
  readConcurrencyOccupancy(input: { readonly childSessionId: string }): Promise<
    | {
        readonly active: number;
        readonly limit: number;
      }
    | undefined
  >;
}

/** The one resume rejection the product surfaces instead of opening a round. */
export interface TaskChildResumeRejection {
  readonly accepted: false;
  readonly reason: 'subagent-concurrency-limit';
  /** Absent when the owner's occupancy could not be read at rejection time. */
  readonly active?: number;
  readonly limit?: number;
}

export const SUBAGENT_CONCURRENCY_LIMIT_STREAM_KEY = 'local_subagent_concurrency_limit';

/** Shown in the child Session; `limit` is the owner's configured child-Agent cap. */
export function subagentConcurrencyLimitMessage(limit: number | undefined): string {
  return limit === undefined
    ? 'The main session is already at its subagent concurrency limit. Wait for one of them to finish, then continue.'
    : `The main session already has ${String(limit)} subagents running. Wait for one of them to finish, then continue.`;
}

/** The 409 every entry that has a client to answer raises for the owner's cap. */
export function subagentConcurrencyLimitError(limit: number | undefined): ApplicationError {
  return new ApplicationError(
    409,
    SUBAGENT_CONCURRENCY_LIMIT_STREAM_KEY,
    subagentConcurrencyLimitMessage(limit),
  );
}

/** The rejection shape every entry hands its transport; one mapping, three entries. */
export function taskChildResumeRejection(
  decision: Extract<TaskChildResumeDecision, { readonly kind: 'rejected' }>,
): TaskChildResumeRejection {
  return {
    accepted: false,
    reason: decision.reason,
    active: decision.active,
    limit: decision.limit,
  };
}

/** The same rejection, rebuilt from an admission rejection that carries no decision. */
function taskChildConcurrencyRejection(
  occupancy: { readonly active: number; readonly limit: number } | undefined,
): TaskChildResumeRejection {
  return {
    accepted: false,
    reason: 'subagent-concurrency-limit',
    ...(occupancy ? { active: occupancy.active, limit: occupancy.limit } : {}),
  };
}

/**
 * The provenance sources that carry the user's own input: a composer or
 * `POST /queue` message (`api`), including a slash-triggered review request
 * (`code_review`) and the composer steer fallback, which reuses the send's
 * provenance.
 *
 * Exported for the queue receipts (`sourceMessageId`), which keep this narrower
 * question: they ask only about the queue item's own source, never about the
 * batch members, so a machine message riding along in a requeued batch cannot
 * make an ordinary queue dispatch lose its receipt. Taking a round over as a
 * resumed task is the wider question, and it does read the members.
 */
export function isUserProvenanceSource(source: string): boolean {
  return source === 'api' || source === 'code_review';
}

/**
 * True when this delivery carries the user's own input, and may therefore open an
 * appended round of its own; every other producer keeps today's behavior, where
 * its round belongs to no task.
 *
 * The batch members decide, not the queue item's own `source`. A steering batch
 * requeued at the Turn's exit boundary is written back as `api` unless every
 * member was a Mini App message (`steering-requeue.ts`), while each member keeps
 * its real producer in `provenance.source`. Without the members, a machine
 * message that merely rode along in such a batch — another Session's
 * `communication` send, a questionnaire answer — would be taken over as the
 * user's own continuation. One member that is not the user's is enough to keep
 * today's behavior. A batch-less item falls back to its own source.
 */
export function isUserTaskChildResumeSource(input: {
  readonly source: string;
  readonly batch?:
    | { readonly members: readonly { readonly provenance: { readonly source: string } }[] }
    | undefined;
}): boolean {
  if (!isUserProvenanceSource(input.source)) return false;
  return (input.batch?.members ?? []).every((member) =>
    isUserProvenanceSource(member.provenance.source),
  );
}

/** One activated round: the delivery owns it and reports through the binding. */
export interface ActivatedRound {
  readonly turnId: string;
  readonly completion: Promise<AgentHostTurnOutcome>;
}

/**
 * An activated delivery owns the round and reports through the binding; anything
 * else joined a running Turn or never started one, so the claim is released. Both
 * steer shapes and the side-message delivery normalize to this one outcome before
 * it is judged, so the rule lives here rather than in each entry.
 */
export async function settleTaskChildRound(
  binding: TaskChildResumeBindingPort | undefined,
  outcome: {
    readonly activated: ActivatedRound | undefined;
    /** What the delivery did instead, for the terminal row's error text. */
    readonly instead: string;
  },
): Promise<void> {
  if (!binding) return;
  if (outcome.activated) {
    binding.registerCompletion({
      turnId: outcome.activated.turnId,
      completion: outcome.activated.completion,
    });
    return;
  }
  await binding.fail(new Error(`Task child round did not activate a Turn: ${outcome.instead}`));
}

/** The round a steer result activated, if it activated one. */
export function activatedSteer(result: SteerSessionResult): ActivatedRound | undefined {
  return result.delivered && result.mode === 'activated'
    ? { turnId: result.turnId, completion: result.completion }
    : undefined;
}

/**
 * The product surface for an admission transaction that rejected the round on
 * the owner's child-Agent cap. Every other reason keeps its own mapping, and
 * the occupancy is read while the claim is still held, because a rejection
 * carries none of its own.
 */
export async function taskChildConcurrencyRejectionFor(
  port: TaskChildResumePort | undefined,
  sessionId: string,
  reason: string | undefined,
): Promise<TaskChildResumeRejection | undefined> {
  if (reason !== DESKTOP_SUBAGENT_CONCURRENCY_REJECTION) return undefined;
  return taskChildConcurrencyRejection(
    await port?.readConcurrencyOccupancy({ childSessionId: sessionId }),
  );
}

/**
 * The pre-delivery accept every entry that can activate a bound round shares:
 * the task row is persisted first, so a row that cannot be written rejects the
 * admission outright, then the stream reservation binds and the workspace
 * snapshot gate runs. A steered delivery joins a running Turn and creates no
 * row, so only the reservation binds.
 */
export function createTaskChildResumePreDelivery(input: {
  readonly binding: TaskChildResumeBindingPort | undefined;
  readonly reservation: SessionStreamReservation;
  readonly sessionId: string;
  readonly workspaceGate: WorkspaceSessionStartGate | undefined;
}): {
  accept(accepted: {
    readonly mode: 'activated' | 'steered';
    readonly turnId: string;
  }): Promise<void>;
} {
  return {
    accept: async ({ mode, turnId }) => {
      // Only an activation opens a round of its own; a steered delivery joins
      // the running Turn and must create no task row.
      if (mode === 'activated') await input.binding?.accept(turnId);
      input.reservation.bindTurn(turnId);
      if (mode !== 'activated' || !input.workspaceGate) return;
      try {
        await input.workspaceGate.prepareForSessionStart(input.sessionId);
      } catch (cause) {
        throw new WorkspaceInitialSnapshotGateError({ cause });
      }
    },
  };
}

/**
 * The one rule for which Turn id a submission admits. An appended round owns
 * its identity, so it overrides whatever the caller asked for; without a
 * binding the caller's request stands. Every entry goes through here so the
 * rule can change in one place. The binding's identity already accounts for a
 * client-supplied Turn id, which is why this stays a plain override.
 */
export function taskChildResumeRequestedTurnId(
  binding: TaskChildResumeBindingPort | undefined,
  requestedTurnId: string | undefined,
): { readonly requestedTurnId?: string } {
  if (binding) return { requestedTurnId: binding.turnId };
  return requestedTurnId ? { requestedTurnId } : {};
}
