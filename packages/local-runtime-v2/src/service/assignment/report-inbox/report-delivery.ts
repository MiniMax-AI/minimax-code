/**
 * Report batches out of Bunny's inbox (event-driven spec 2.12, 3.5): a report written as a
 * `turn_ended` event joins the batch collecting for its coordinator, and the inbox processor
 * hands every waiting report for one coordinator over as a Turn of its own.
 */
import { ConversationTurnRejectedError } from '@mavis/conversation-contract';
import { isAbnormalTaskRoundFailureDetail } from '../../coordinator-text/index.js';
import {
  stoppedByRestart,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import type {
  BunnyInboxEvent,
  BunnyInboxEventInput,
  BunnyInboxOutcome,
} from '../../bunny-inbox/index.js';
import type { AssignmentOptions, AssignmentReportItem } from '../contracts.js';
import {
  assignmentReportOrigin,
  checkedByBunny,
  isBlockingWrapUpReport,
  sameOrigin,
} from '../state/origin-routing.js';
import { conclusionKey } from '../state/conclusion-facts.js';
import { renderTaskReport } from '../text-review/report-reply.js';
import { markReviewSummaryChecked } from '../text-review/task-text.js';
import { unverifiedDeliveryReason } from '../review-checks/external-review.js';
import { MAX_REVIEW_RETRIES, reviewErrorFor, type ReviewRetry } from '../verdict/review-give-up.js';
import { isVerdictGated } from '../verdict/verdict-gate.js';
import {
  canReport,
  holdOf,
  newestPerTask,
  readReportPayload,
  reportRound,
  sameAssignment,
  type PendingReport,
  type QueuedReport,
  type ReportableTask,
  type ReportSignal,
} from './report-events.js';

function deliveredReview(pending: PendingReport, target: string, turnId: string, at: number) {
  if (pending.needsDecision)
    return {
      unverifiedDelivery: {
        reportKey: conclusionKey(pending.item.sessionId, pending.turnId, pending.item.state),
        reason: unverifiedDeliveryReason(),
        at,
      },
    };
  return {
    review: markReviewSummaryChecked({
      sessionId: target,
      turnId,
      reportKey: pending.key,
      summary: pending.summary,
    }),
  };
}

function isDeliveredReportReviewable(pending: PendingReport, checked: boolean): boolean {
  if (!checked) return false;
  if (pending.needsDecision) return true;
  if (
    isBlockingWrapUpReport({
      wrapUp: pending.item.wrapUp,
      wrapUpBlocked: pending.wrapUpBlocked,
      wrapUpUnverified: pending.wrapUpUnverified,
    })
  )
    return false;
  return pending.item.state === 'completed' && !isVerdictGated(pending.assignment);
}

export async function acknowledgeDeliveredReport(
  pending: PendingReport,
  target: string,
  turnId: string,
  deps: {
    readonly reported: Set<string>;
    readonly options: Pick<AssignmentOptions, 'tasks' | 'nowMs'>;
    readonly handling: Map<string, { readonly coordinatorId: string; turnId: string }>;
    readonly onDelivered?: (sessionId: string) => void;
  },
): Promise<void> {
  deps.reported.add(pending.key);
  if (deps.reported.size > 1000) {
    const oldest = deps.reported.values().next().value;
    if (oldest) deps.reported.delete(oldest);
  }
  const checked = checkedByBunny(pending);
  const reviewable = isDeliveredReportReviewable(pending, checked);
  // Only the round this report was made for records it; a newer send keeps its own state.
  await deps.options.tasks.recordReport(pending.item.sessionId, pending.assignment, {
    reportKey: pending.key,
    ...reportRound(pending),
    // Only Bunny's own round is reviewed; the user's round is not an approval to check.
    ...(reviewable ? deliveredReview(pending, target, turnId, deps.options.nowMs()) : {}),
  });
  if (checked && pending.item.state === 'failed')
    deps.handling.set(pending.item.sessionId, { coordinatorId: target, turnId });
  deps.onDelivered?.(pending.item.sessionId);
}

/** Reports collect this long before they go out (2.12). */
const REPORT_BEAT_MS = 2000;
/** A coordinator gets at most this many report Turns within {@link REPORT_RATE_WINDOW_MS}. */
const MAX_REPORT_TURNS_PER_WINDOW = 3;
const REPORT_RATE_WINDOW_MS = 60_000;
/**
 * Report events remembered as handed to a Turn while the inbox still reads them open: how many at
 * most, and for how long. The memo only bridges the window between the Turn taking the batch and
 * the inbox recording its outcome, so it must expire: an inbox row whose outcome it could not
 * record stays open, and a memo that never expired would keep it out of every later batch for the
 * rest of the process, which is a report the user never sees.
 */
const MAX_HANDED = 256;
const HANDED_TTL_MS = 120_000;

/**
 * What became of one attempt at the assigner: `held` waits for its next
 * terminal event; `compacting` is tried again, since a compaction or a context
 * reset holds the Session and ends without emitting one.
 */
type ReportDelivery =
  | { readonly kind: 'delivered'; readonly turnId: string }
  | { readonly kind: 'held' | 'compacting' };

type ReportMessage = Parameters<
  AssignmentOptions['conversation']['ingress']['submit']
>[0]['message'];

export function buildReportBatchMessage(items: readonly PendingReport[]): ReportMessage {
  const reports = items.map(renderTaskReport);
  return {
    content: reports.map((report) => report.content).join('\n\n'),
    displayContent: reports.map((report) => report.displayContent).join('\n\n'),
    attachments: [],
    origin: assignmentReportOrigin(items, MAX_REVIEW_RETRIES),
  };
}

export async function processInboxReportBatch<
  TPayload extends { readonly key: string; readonly state?: string; readonly detail?: string },
>(
  events: readonly BunnyInboxEvent[],
  ports: {
    readonly writeReviewEnabled: boolean;
    readonly deliverReady: (
      ready: readonly BunnyInboxEvent[],
    ) => Promise<readonly BunnyInboxOutcome[]>;
    readonly newestSeqs: (batch: readonly BunnyInboxEvent[]) => ReadonlySet<number>;
    readonly currentEvent: (event: BunnyInboxEvent) => BunnyInboxEvent;
    readonly readPayload: (payload: BunnyInboxEvent['payload']) => TPayload | undefined;
    readonly warnUnreadable: (seq: number, taskSessionId: string) => void;
    readonly pinIfCached: (key: string) => (() => void) | undefined;
    readonly currentTarget: (sessionId: string, fallback: string) => Promise<string | undefined>;
    readonly hasReviewedForTarget: (key: string, target: string | undefined) => boolean;
    readonly takeFailure: (key: string) => { readonly found: boolean; readonly error?: unknown };
    readonly stillCurrent: (sessionId: string, payload: TPayload) => Promise<boolean>;
    readonly warmReplyReview: (
      sessionId: string,
      payload: TPayload,
      event: Pick<BunnyInboxEvent, 'dedupeKey' | 'targetSessionId'>,
      target: string | undefined,
    ) => void;
    readonly retryAtMs: () => number;
  },
): Promise<readonly BunnyInboxOutcome[]> {
  if (!ports.writeReviewEnabled) {
    return ports.deliverReady(events);
  }
  const outcomes = new Map<number, BunnyInboxOutcome>();
  const unpins: Array<() => void> = [];
  try {
    const ready = await collectReadyReports(events, { outcomes, unpins }, ports);
    if (ready.length > 0) {
      const readyOutcomes = await ports.deliverReady(ready);
      ready.forEach((event, index) => {
        outcomes.set(event.seq, readyOutcomes[index] ?? { kind: 'wait' });
      });
    }
    return events.map((event) => outcomes.get(event.seq) ?? { kind: 'wait' });
  } finally {
    for (const unpin of unpins) unpin();
  }
}

/** What the batches borrow from the report service, which owns the task's report state. */

export interface ReportBatchDeliveryDeps {
  readonly options: AssignmentOptions;
  /** Reports that reached their coordinator in this process. */
  readonly reported: Pick<Set<string>, 'has'>;
  readonly hasObservedFailure?: (sessionId: string, turnId?: string) => boolean;
  reportable(sessionId: string): Promise<ReportableTask | undefined>;
  makePending(
    session: SessionRecord,
    assignment: SessionAssignment,
    signal: ReportSignal,
    initiator: AssignmentReportItem['initiator'],
  ): Promise<PendingReport>;
  currentTarget(assigner: SessionRecord): Promise<string>;
  message(items: readonly PendingReport[]): ReportMessage;
  acknowledge(pending: PendingReport, target: string, turnId: string): Promise<void>;
}

/**
 * Selects inbox report events whose off-chain reply review is ready (pinning cached entries across
 * delivery) and warms off-chain reviews for still-current uncached entries.
 */
async function collectReadyReports<
  TPayload extends { readonly key: string; readonly state?: string; readonly detail?: string },
>(
  events: readonly BunnyInboxEvent[],
  state: {
    readonly outcomes: Map<number, BunnyInboxOutcome>;
    readonly unpins: Array<() => void>;
  },
  ports: {
    readonly newestSeqs: (events: readonly BunnyInboxEvent[]) => ReadonlySet<number>;
    readonly currentEvent: (event: BunnyInboxEvent) => BunnyInboxEvent;
    readonly readPayload: (payload: BunnyInboxEvent['payload']) => TPayload | undefined;
    readonly warnUnreadable: (seq: number, taskSessionId: string) => void;
    readonly pinIfCached: (key: string) => (() => void) | undefined;
    readonly currentTarget: (sessionId: string, fallback: string) => Promise<string | undefined>;
    readonly hasReviewedForTarget: (key: string, target: string | undefined) => boolean;
    readonly takeFailure: (key: string) => { readonly found: boolean; readonly error?: unknown };
    readonly stillCurrent: (sessionId: string, payload: TPayload) => Promise<boolean>;
    readonly warmReplyReview: (
      sessionId: string,
      payload: TPayload,
      event: Pick<BunnyInboxEvent, 'dedupeKey' | 'targetSessionId'>,
      target: string | undefined,
    ) => void;
    readonly retryAtMs: () => number;
  },
): Promise<BunnyInboxEvent[]> {
  const ready: BunnyInboxEvent[] = [];
  const newest = ports.newestSeqs(events);
  const pendingWarm: Array<() => Promise<void>> = [];
  const parsed = events.map((rawEvent) => {
    if (!newest.has(rawEvent.seq)) return undefined;
    const event = ports.currentEvent(rawEvent);
    const sessionId = event.taskSessionId;
    const payload = sessionId ? ports.readPayload(event.payload) : undefined;
    if (sessionId && !payload) ports.warnUnreadable(event.seq, sessionId);
    if (!sessionId || !payload) return undefined;
    const unpin = ports.pinIfCached(payload.key);
    if (unpin) state.unpins.push(unpin);
    return { event, sessionId, payload };
  });
  const targets = await Promise.all(
    parsed.map((item) =>
      item ? ports.currentTarget(item.sessionId, item.event.targetSessionId) : undefined,
    ),
  );
  events.forEach((rawEvent, index) => {
    const item = parsed[index];
    const currentTarget = targets[index];
    const skipsReplyReview =
      item !== undefined &&
      item.payload.state === 'failed' &&
      isAbnormalTaskRoundFailureDetail(item.payload.detail);
    if (!item || skipsReplyReview || ports.hasReviewedForTarget(item.payload.key, currentTarget)) {
      ready.push(rawEvent);
      return;
    }
    pendingWarm.push(async () => {
      const failed = ports.takeFailure(item.payload.key);
      if (failed.found)
        return void state.outcomes.set(rawEvent.seq, { kind: 'failed', error: failed.error });
      if (!(await ports.stillCurrent(item.sessionId, item.payload)))
        return void ready.push(rawEvent);
      ports.warmReplyReview(item.sessionId, item.payload, item.event, currentTarget);
      state.outcomes.set(rawEvent.seq, { kind: 'later', atMs: ports.retryAtMs() });
    });
  });
  await Promise.all(pendingWarm.map((run) => run()));
  return ready;
}

export class ReportBatchDelivery {
  /**
   * When each coordinator last got report Turns, for the three-a-minute limit. Process memory,
   * like the batches it replaced.
   */
  private readonly deliveries = new Map<string, number[]>();
  /**
   * Events whose batch a Turn already took, and when. The inbox ends them only once their batch
   * returns, so until then they still read open, though they no longer wait to reach the
   * coordinator. Each entry expires ({@link HANDED_TTL_MS}): the memo is about one window, not a
   * permanent verdict on the row.
   */
  private readonly handed = new Map<number, number>();

  constructor(private readonly deps: ReportBatchDeliveryDeps) {}

  /**
   * Writes a report event; true when a new one was written. One still open is read again; the
   * backstop's retry (4.2) also takes it up again when it waits for its assigner to go idle.
   */
  write(
    written: Omit<BunnyInboxEventInput, 'dedupeKey' | 'notBeforeMs'>,
    dedupeKey: string,
    backstop = false,
  ): boolean {
    // A report joins the batch collecting for its coordinator and goes out with it: the beat runs
    // from the batch's first report, as the in-memory batch's one timer did; with none collecting
    // it starts one. A retry goes not before its refusal cool-down ends (4.2).
    const collecting = this.deps.options.inbox.collectingUntil({
      type: 'turn_ended',
      targetSessionId: written.targetSessionId,
    });
    const notBeforeMs = Math.max(
      collecting ?? this.deps.options.nowMs() + REPORT_BEAT_MS,
      holdOf(written.payload),
    );
    const event = { ...written, notBeforeMs };
    if (this.deps.options.inbox.append({ ...event, dedupeKey })) return true;
    const existing = this.deps.options.inbox.find(dedupeKey);
    if (existing && (existing.status === 'pending' || existing.status === 'claimed')) {
      // The same round reported again while its row waits (a later Turn failing with the same
      // first line): the row now says what this Turn says, so the delivery that goes out is this
      // Turn's, not the one written first. Its due time stays: it is the same batch.
      this.deps.options.inbox.replaceOpenPayload(dedupeKey, event.payload);
      if (backstop) this.deps.options.inbox.retryWaiting({ dedupeKey });
      else this.deps.options.inbox.recheck(existing.targetSessionId);
      return false;
    }
    // Its earlier report ended and the task reports it again (a review retried after a
    // restart): that is a delivery of its own.
    return Boolean(
      this.deps.options.inbox.append({
        ...event,
        dedupeKey: `${dedupeKey}:${this.deps.options.nowMs()}`,
      }),
    );
  }

  /** The open events still waiting to reach the coordinator: none a Turn already took. */
  waiting<T extends { readonly seq: number }>(events: readonly T[]): T[] {
    this.expireHanded();
    return events.filter((event) => !this.handed.has(event.seq));
  }

  /**
   * The event as the inbox holds it now: a later round under the same key may have replaced its
   * payload after the Worker read and claimed the row.
   */
  currentEvent(event: BunnyInboxEvent): BunnyInboxEvent {
    try {
      const latest = this.deps.options.inbox.find(event.dedupeKey);
      return latest?.seq === event.seq ? latest : event;
    } catch {
      return event;
    }
  }

  /**
   * Startup recovery for a report batch whose receiving coordinator Turn was interrupted (e.g. app
   * restart or error) after the original inbox row had already been marked done (arch doc 4.1).
   * Writes one replacement `turn_ended` event with `deliveryInterrupted: true` under a
   * deterministic dedupe key so the coordinator hears the report once without re-running the
   * original event or looping across repeated restarts.
   */
  async recoverInterruptedDelivery(
    session: SessionRecord,
    assignment: SessionAssignment,
  ): Promise<boolean> {
    if (!assignment.lastReportedKey || assignment.completion) return false;
    const error = assignment.reviewError;
    if (error && !error.deliveryUnverified) return false;
    const candidate = this.interruptedDeliveryCandidate(
      session.sessionId,
      assignment.lastReportedKey,
      error?.reportKey,
    );
    if (!candidate) return false;
    const taskLast = await this.deps.options.facts.lastTurn(session.sessionId);
    if (taskLast && taskLast.turnId !== candidate.taskTurnId) return false;
    const interrupted = await this.wasCoordinatorTurnInterrupted(
      candidate.coordinatorId,
      candidate.turnId,
      !!error,
    );
    if (!interrupted) return false;
    const basePayload = Object.fromEntries(
      Object.entries(candidate.event.payload).filter(
        ([key]) =>
          key !== 'deliveredToSessionId' && key !== 'deliveredToTurnId' && key !== 'holdUntilMs',
      ),
    );
    const dedupeKey = `delivery_interrupted:${candidate.coordinatorId}:${candidate.turnId}:${candidate.reportKey}`;
    this.deps.options.inbox.append({
      type: 'turn_ended',
      producer: 'worker',
      targetSessionId: candidate.event.targetSessionId,
      taskSessionId: session.sessionId,
      dedupeKey,
      payload: { ...basePayload, interrupted: true, deliveryInterrupted: true },
      notBeforeMs: this.deps.options.nowMs(),
    });
    return true;
  }

  private interruptedDeliveryCandidate(
    sessionId: string,
    lastReportedKey: string,
    expectedRound?: string,
  ):
    | {
        readonly event: BunnyInboxEvent;
        readonly coordinatorId: string;
        readonly turnId: string;
        readonly taskTurnId: string;
        readonly reportKey: string;
      }
    | undefined {
    const event = this.deps.options.inbox.latestDoneForTask?.({
      type: 'turn_ended',
      taskSessionId: sessionId,
      dedupeKeyPrefix: `turn_ended:${sessionId}`,
    });
    const payload = event ? readReportPayload(event.payload) : undefined;
    if (!event || !payload || payload.key !== lastReportedKey) return undefined;
    if (expectedRound && expectedRound !== conclusionKey(sessionId, payload.turnId, payload.state))
      return undefined;
    if (payload.deliveryInterrupted || !payload.deliveredToSessionId || !payload.deliveredToTurnId)
      return undefined;
    return {
      event,
      coordinatorId: payload.deliveredToSessionId,
      turnId: payload.deliveredToTurnId,
      taskTurnId: payload.turnId,
      reportKey: payload.key,
    };
  }

  private async wasCoordinatorTurnInterrupted(
    coordinatorId: string,
    turnId: string,
    restartOnly: boolean,
  ): Promise<boolean> {
    const coordinator = await this.deps.options.sessions.get(coordinatorId);
    if (!coordinator || coordinator.status === 'started') return false;
    const coordLast = await this.deps.options.facts.lastTurn(coordinator.sessionId);
    if (coordLast?.turnId !== turnId) return false;
    return stoppedByRestart(coordinator) || (!restartOnly && coordLast.state === 'failed');
  }

  /**
   * Whether `payload` still speaks for the task's current unreported round, without recording an
   * audit event: shared by off-chain review deferral and batch delivery so both decide alike.
   */
  async stillCurrent(
    sessionId: string,
    payload: NonNullable<ReturnType<typeof readReportPayload>>,
  ): Promise<boolean> {
    return (await this.checkCurrent(sessionId, payload)).kind === 'current';
  }

  /** Drops the memos older than the window: the inbox either recorded those outcomes by now or
   * the row is due again. */
  private expireHanded(): void {
    const nowMs = this.deps.options.nowMs();
    for (const [seq, handedAtMs] of this.handed)
      if (nowMs - handedAtMs >= HANDED_TTL_MS) this.handed.delete(seq);
  }

  /** Where the batch belongs now: the assigner's current main conversation when it moved. */
  private async redirectTarget(
    target: string,
    reports: readonly QueuedReport[],
    session: SessionRecord,
  ): Promise<string | undefined> {
    const rootAssignment = reports.find(
      (pending) => pending.assignment.assignerWasRoot,
    )?.assignment;
    const currentTarget = rootAssignment
      ? await this.deps.options.agents.currentRoot(rootAssignment.assignerAgentName)
      : await this.deps.currentTarget(session);
    return currentTarget === target ? undefined : currentTarget;
  }

  /**
   * The inbox processor of `turn_ended`: every waiting report for one coordinator, once the
   * first of them is due. The rules of 2.12 hold here: a batch collects for two seconds, a
   * coordinator gets at most three report Turns a minute, a busy coordinator is never interrupted
   * (its reports wait for its Turn to end), and one Turn answers one IM chat.
   */
  async deliverReports(rawEvents: readonly BunnyInboxEvent[]): Promise<BunnyInboxOutcome[]> {
    const events = rawEvents.map((event) => this.currentEvent(event));
    const outcomes = new Map<number, BunnyInboxOutcome>();
    const answer = () =>
      events.map((event) => outcomes.get(event.seq) ?? ({ kind: 'wait' } as const));
    const every = (outcome: BunnyInboxOutcome) => events.map(() => outcome);
    const nowMs = this.deps.options.nowMs();
    const target = events[0]!.targetSessionId;
    const notYet = this.reportsNotYet(events, target, nowMs);
    if (notYet) return every(notYet);
    const targetSession = await this.deps.options.sessions.get(target);
    if (!targetSession) return every({ kind: 'wait' });
    const { current, stale } = await this.currentReports(events);
    for (const event of stale) outcomes.set(event.seq, this.staleOutcome(event, nowMs));
    if (!current.length) return answer();
    const moved = await this.redirectTarget(target, current, targetSession);
    if (moved) {
      this.carryDeliveries(target, moved);
      return events.map(
        (event) => outcomes.get(event.seq) ?? { kind: 'retarget', sessionId: moved },
      );
    }
    // A busy assigner is never interrupted: its reports wait for that Turn to end and
    // go out on its terminal event or settlement (3.3).
    if (targetSession.status === 'started') return answer();
    const items = sameOrigin(current);
    // Reports from other chats go out once this Turn has ended, after the next beat.
    for (const pending of current)
      if (!items.includes(pending))
        outcomes.set(pending.seq, { kind: 'later', atMs: nowMs + REPORT_BEAT_MS });
    for (const [seq, outcome] of await this.sendReports(target, items, nowMs))
      outcomes.set(seq, outcome);
    return answer();
  }

  /** The batch keeps its delivery history where the coordinator moved, as before. */
  private carryDeliveries(target: string, moved: string): void {
    if (!this.deliveries.has(moved)) this.deliveries.set(moved, this.deliveries.get(target) ?? []);
  }

  /**
   * Why a batch cannot go now, or undefined: a review retry holds it until its refusal
   * cool-down ran out, and a coordinator gets at most three report Turns a minute.
   */
  private reportsNotYet(
    events: readonly BunnyInboxEvent[],
    target: string,
    nowMs: number,
  ): BunnyInboxOutcome | undefined {
    const holdUntil = Math.max(0, ...events.map((event) => holdOf(event.payload)));
    if (holdUntil > nowMs) return { kind: 'later', atMs: holdUntil };
    const recent = (this.deliveries.get(target) ?? []).filter(
      (atMs) => atMs > nowMs - REPORT_RATE_WINDOW_MS,
    );
    this.deliveries.set(target, recent);
    const oldest = recent[0];
    if (recent.length < MAX_REPORT_TURNS_PER_WINDOW || oldest === undefined) return undefined;
    return {
      kind: 'later',
      atMs: Math.max(nowMs + REPORT_BEAT_MS, oldest + REPORT_RATE_WINDOW_MS),
    };
  }

  /**
   * The reports are a Turn of their own, never sent through the visible Session queue. An
   * assigner that cannot take them now keeps them until its next terminal event; one compacting
   * is tried again after the beat. A batch is done as soon as its submit names its Turn: the
   * delivery never waits for that Turn to start or end (spec 3.5).
   */
  private async sendReports(
    target: string,
    items: QueuedReport[],
    nowMs: number,
  ): Promise<Map<number, BunnyInboxOutcome>> {
    const outcomes = new Map<number, BunnyInboxOutcome>();
    const delivery = await this.deliver(target, items);
    if (delivery.kind === 'compacting')
      for (const pending of items)
        outcomes.set(pending.seq, { kind: 'later', atMs: nowMs + REPORT_BEAT_MS });
    if (delivery.kind !== 'delivered') return outcomes;
    this.deliveries.set(target, [...(this.deliveries.get(target) ?? []), nowMs]);
    for (const pending of items) await this.handedOver(pending, target, delivery.turnId, outcomes);
    return outcomes;
  }

  private async handedOver(
    pending: QueuedReport,
    target: string,
    turnId: string,
    outcomes: Map<number, BunnyInboxOutcome>,
  ): Promise<void> {
    this.expireHanded();
    this.handed.delete(pending.seq);
    this.handed.set(pending.seq, this.deps.options.nowMs());
    const oldest = this.handed.keys().next().value;
    if (this.handed.size > MAX_HANDED && oldest !== undefined) this.handed.delete(oldest);
    // Record which coordinator Turn accepted this report before the row ends done, so startup
    // recovery can detect if that Turn was interrupted and redeliver once (arch doc 4.1).
    try {
      this.deps.options.inbox.replaceOpenPayload(pending.dedupeKey, {
        ...pending.rawPayload,
        deliveredToSessionId: target,
        deliveredToTurnId: turnId,
      });
    } catch {
      // Best-effort metadata; never block acknowledgement on a store write failure.
    }
    // The batch is already delivered: one failed acknowledgement must not hold the rest.
    try {
      await this.deps.acknowledge(pending, target, turnId);
    } catch (error) {
      this.deps.options.logger.warn(
        { error: error instanceof Error ? error.message : String(error), target },
        'Assignment report acknowledgement failed',
      );
    }
    outcomes.set(pending.seq, { kind: 'done' });
  }

  private async deliver(target: string, items: PendingReport[]): Promise<ReportDelivery> {
    try {
      const result = await this.deps.options.conversation.ingress.submit({
        sessionId: target,
        source: 'communication',
        allowQueue: false,
        message: this.deps.message(items),
      });
      if ('accepted' in result && result.accepted === false) return { kind: 'held' };
      return 'turnId' in result ? { kind: 'delivered', turnId: result.turnId } : { kind: 'held' };
    } catch (error) {
      if (!(error instanceof ConversationTurnRejectedError)) throw error;
      return { kind: error.reason === 'compaction-active' ? 'compacting' : 'held' };
    }
  }

  /** A row rewritten while this pass ran carries a newer Turn's report and is tried again. */
  private staleOutcome(event: BunnyInboxEvent, nowMs: number): BunnyInboxOutcome {
    return this.currentEvent(event).payload['turnId'] !== event.payload['turnId']
      ? { kind: 'later', atMs: nowMs }
      : { kind: 'skipped', reason: 'superseded' };
  }

  /**
   * The reports still current, read back from their events: one per task, its newest; a task
   * that moved on (cancelled, taken over, sent again, already reported) makes its event stale.
   */
  private async currentReports(
    events: readonly BunnyInboxEvent[],
  ): Promise<{ current: QueuedReport[]; stale: BunnyInboxEvent[] }> {
    const current: QueuedReport[] = [];
    const { newest, stale } = newestPerTask(events);
    for (const [sessionId, rawEvent] of newest) {
      const resolved = await this.resolveCurrentReport(sessionId, this.currentEvent(rawEvent));
      if (resolved.report) current.push(resolved.report);
      else stale.push(resolved.checked);
    }
    current.sort((left, right) => left.seq - right.seq);
    return { current, stale };
  }

  /** The report an event still stands for, refreshing once if a newer round rewrote it mid-flight. */
  private async resolveCurrentReport(
    sessionId: string,
    initial: BunnyInboxEvent,
  ): Promise<{ report?: QueuedReport; checked: BunnyInboxEvent }> {
    const first = await this.evaluateEvent(sessionId, initial);
    const refreshed = first.status.kind === 'superseded' ? this.currentEvent(initial) : initial;
    const outcome =
      refreshed.payload['turnId'] !== initial.payload['turnId']
        ? await this.evaluateEvent(sessionId, refreshed)
        : first;
    if (outcome.payload && outcome.status.kind === 'superseded') {
      await this.recordReportDropped(sessionId, outcome.payload, outcome.status.latestTurnId);
    }
    if (!outcome.payload || outcome.status.kind !== 'current') return { checked: outcome.event };
    return {
      report: await this.buildQueuedReport(
        sessionId,
        outcome.event,
        outcome.status.task,
        outcome.payload,
      ),
      checked: outcome.event,
    };
  }

  private async evaluateEvent(sessionId: string, event: BunnyInboxEvent) {
    const payload = this.readablePayload(sessionId, event);
    if (!payload) return { event, payload: undefined, status: { kind: 'stale' as const } };
    return { event, payload, status: await this.checkCurrent(sessionId, payload) };
  }

  private readablePayload(sessionId: string, event: BunnyInboxEvent) {
    const payload = readReportPayload(event.payload);
    if (payload) return payload;
    // A payload this version cannot read is a report the coordinator would never hear about.
    this.deps.options.logger.warn(
      { seq: event.seq, taskSessionId: sessionId },
      'Report event payload is unreadable; the report stays out of this batch',
    );
    return undefined;
  }

  private async buildQueuedReport(
    sessionId: string,
    event: BunnyInboxEvent,
    task: ReportableTask,
    payload: NonNullable<ReturnType<typeof readReportPayload>>,
  ): Promise<QueuedReport> {
    const pending = await this.deps.makePending(
      task.session,
      task.assignment,
      {
        sessionId,
        turnId: payload.turnId,
        state: payload.state,
        key: payload.key,
        ...(payload.detail ? { detail: payload.detail } : {}),
        ...(payload.wrapUp ? { wrapUp: payload.wrapUp } : {}),
        ...(payload.wrapUpBlocked ? { wrapUpBlocked: true as const } : {}),
        ...(payload.wrapUpUnverified ? { wrapUpUnverified: true as const } : {}),
        ...(payload.interrupted ? { interrupted: payload.interrupted } : {}),
      },
      payload.initiator,
    );
    const queued = {
      ...pending,
      seq: event.seq,
      dedupeKey: event.dedupeKey,
      rawPayload: event.payload,
    };
    const error = task.assignment.reviewError;
    // 补送只恢复通知，重启后核验开关或可读证据变化不能撤销已有的待决定状态。
    if (
      payload.deliveryInterrupted &&
      error?.deliveryUnverified &&
      error.reportKey === conclusionKey(sessionId, payload.turnId, payload.state) &&
      !pending.needsDecision
    )
      return { ...queued, needsDecision: true, reviewChecks: unverifiedDeliveryReason() };
    return queued;
  }

  private async checkCurrent(
    sessionId: string,
    payload: NonNullable<ReturnType<typeof readReportPayload>>,
  ): Promise<
    | { readonly kind: 'current'; readonly task: ReportableTask }
    | { readonly kind: 'superseded'; readonly latestTurnId: string }
    | { readonly kind: 'stale' }
  > {
    if (payload.turnId) {
      const latest = await this.deps.options.facts.latestTurn?.(sessionId);
      if (latest && latest.turnId !== payload.turnId) {
        return { kind: 'superseded', latestTurnId: latest.turnId };
      }
    }
    const task = await this.deps.reportable(sessionId);
    const active =
      canReport(task, {
        key: payload.key,
        reported: this.deps.reported,
        initiator: payload.initiator,
        state: payload.state,
        alreadyPending: true,
        ...(payload.deliveryInterrupted ? { deliveryInterrupted: true } : {}),
        ...(this.deps.hasObservedFailure?.(sessionId, payload.turnId)
          ? { observedFailure: true }
          : {}),
      }) && sameAssignment(task.assignment, payload);
    return active ? { kind: 'current', task } : { kind: 'stale' };
  }

  private async recordReportDropped(
    sessionId: string,
    payload: Pick<NonNullable<ReturnType<typeof readReportPayload>>, 'turnId' | 'key' | 'state'>,
    latestTurnId: string,
  ): Promise<void> {
    try {
      await this.deps.options.tasks.appendEvent(sessionId, {
        type: 'task.report_dropped',
        payload: {
          turnId: payload.turnId,
          latestTurnId,
          state: payload.state,
        },
        dedupeKey: `report_dropped:${payload.key}:${latestTurnId}`,
      });
    } catch {
      // Best-effort history audit; never block report delivery on event write.
    }
  }
}

export function reportTargetSession(
  { agents }: Pick<AssignmentOptions, 'agents'>,
  assigner: SessionRecord,
): Promise<string> {
  if (assigner.sessionType === 'root' || assigner.origin === 'root-repair') {
    return agents.currentRoot(assigner.agentName);
  }
  return Promise.resolve(assigner.sessionId);
}

/** Where a report goes: the assigner, or the current root when it was the root. */
export async function resolveReportTarget(
  options: Pick<AssignmentOptions, 'agents' | 'sessions'>,
  assignment: SessionAssignment,
): Promise<string | undefined> {
  const assigner = await options.sessions.get(assignment.assignerSessionId);
  if (!assigner) return undefined;
  return assignment.assignerWasRoot
    ? options.agents.currentRoot(assignment.assignerAgentName)
    : reportTargetSession(options, assigner);
}

/** Resolves a report target without throwing on storage errors, falling back to full review. */
export async function safeReportTarget(
  options: Pick<AssignmentOptions, 'agents' | 'sessions' | 'logger'>,
  assignment: SessionAssignment,
): Promise<string | undefined> {
  try {
    return await resolveReportTarget(options, assignment);
  } catch (error) {
    options.logger.warn(
      { assignerSessionId: assignment.assignerSessionId, error },
      'Assignment report target unreadable; reviewing the reply in full',
    );
    return undefined;
  }
}

export interface ReviewingTaskRecord {
  readonly session: SessionRecord;
  readonly assignment: SessionAssignment & { review: NonNullable<SessionAssignment['review']> };
}

/** Recovers a review interrupted by restart; returns true when the report should be recaptured. */
export async function recoverInterruptedReview(
  options: Pick<AssignmentOptions, 'sessions' | 'tasks' | 'nowMs'>,
  task: ReviewingTaskRecord,
  retry: ReviewRetry,
): Promise<boolean> {
  const coordinator = await options.sessions.get(task.assignment.review.sessionId);
  if (coordinator?.status === 'started') return false;
  await options.tasks.finishReview(task.session.sessionId, {
    ...(retry.reviewRetries ? { reviewRetries: retry.reviewRetries } : {}),
    ...(retry.gaveUp
      ? {
          reviewError: reviewErrorFor(task.assignment.review, { restart: true }, options.nowMs()),
        }
      : {}),
    clearReportedKey: retry.retry,
    result: 'failed',
  });
  return retry.retry;
}
