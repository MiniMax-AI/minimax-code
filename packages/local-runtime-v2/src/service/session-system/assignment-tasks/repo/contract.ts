import type { BunnyDb, BunnyTx } from '../../../../infra/db/bunny-store.js';
import type { AppDb } from '../../../../infra/db/client.js';
import type { AssignmentVerdict } from './verdict.js';

/**
 * Delegation state of one Session, projected from the task graph. The shape is
 * the former `SessionRecord.assignment`, kept so wire views and prompts stay
 * byte-identical; the task graph is its only source and Session records no
 * longer carry it.
 */
export type AssignmentDispatchState =
  | 'queued'
  | 'dispatching'
  | 'dispatched'
  | 'dispatch_failed'
  | 'close_pending';

export interface RemoteAssignmentStatePatch {
  readonly executorId?: string;
  readonly dispatchState?: AssignmentDispatchState | null;
  readonly executorViewJson?: string | null;
  readonly pendingRemoteDispatchJson?: string | null;
}

export function isRemoteAssignment(
  assignment: Pick<SessionAssignment, 'executorRuntimeId'> | undefined,
): boolean {
  return Boolean(assignment?.executorRuntimeId && assignment.executorRuntimeId !== 'local');
}

export interface SessionAssignment {
  /** 仅用于展示和核对，实际执行方由主库会话绑定决定。 */
  readonly external?: {
    readonly pluginId: string;
    readonly label: string;
    readonly phase?: string;
    readonly errorCode?: string;
    readonly attachmentNames?: readonly string[];
    readonly canWait?: boolean;
    readonly perRequest?: boolean;
  };
  readonly goal?: string;
  readonly doneWhen?: readonly string[];
  /** The user's own words that led to the task, as Bunny quoted them when it dispatched (R4.1). */
  readonly userWords?: string;
  /**
   * The IM chat (Feishu, WeChat, ...) the task was dispatched or last reworked
   * from. Report-back and verdict turns answer there; absent for desktop tasks.
   */
  readonly originChannel?: AssignmentOriginChannel;
  /** A report admitted to this coordinator turn, awaiting successful review. */
  readonly review?: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly reportKey: string;
    readonly summary: string;
  };
  readonly completion?: {
    readonly state: 'completed' | 'cancelled' | 'taken_over';
    readonly by: 'assigner' | 'user';
    readonly at: number;
    /** 结案时最后观察到的执行端轮次。本机结案时间不能与 SSH 机器的时钟比较。 */
    readonly executorTurn?: { readonly at: number; readonly id?: string };
    /** Why it closed; every closure this runtime writes says so ({@link AssignmentClosure}). */
    readonly reason?: AssignmentCompletionReason;
    /**
     * Closed because Bunny's review Turn ended without a conclusion, not by anyone's own
     * call. A background result the task started that finishes afterwards reopens it.
     */
    readonly automatic?: true;
    /**
     * Closed by Bunny re-checking the delivered work itself after the dispatched review gave up
     * on it. The conclusion is Bunny's own reading, not the review task's: the review never
     * produced one, so nothing here says what that review found.
     */
    readonly reReviewed?: true;
    readonly summary?: string;
    /**
     * The files the task delivered, each path once: absolute, or relative to the
     * task's workspace. Written when the task closes as done.
     */
    readonly artifacts?: string[];
    /**
     * The subset of `artifacts` that are deliverables, in declared order. Absent on closures
     * written before artifact roles; an empty list means the closure named none.
     */
    readonly deliverables?: string[];
    /** The rest of `artifacts`, kept as evidence, in declared order. Absent like deliverables. */
    readonly evidence?: string[];
    /** Bunny named `deliverables` in its conclusion; absent means the task's declarations did. */
    readonly deliverablesNamed?: true;
    /** The task that took this one over and carries its work on (R5.4). */
    readonly successorSessionId?: string;
  };
  readonly pendingStart?: {
    readonly dispatchId?: string;
    readonly content: string;
    readonly queuedAt: number;
    /**
     * `continuation` means this queued start resumes a restart-interrupted round via system-level
     * turn continuation (no synthetic user message). Absent means an ordinary first dispatch.
     */
    readonly mode?: 'continuation';
    /**
     * The local paths of the files the task starts with, worked out when it was dispatched (the
     * ones Bunny named, or else the user's files of the dispatching Turn). Absent when none.
     */
    readonly attachments?: readonly string[];
  };
  readonly assignerSessionId: string;
  readonly assignerAgentName: string;
  readonly reportBack: boolean;
  readonly assignedAt: number;
  readonly via: 'create' | 'send';
  readonly depth: number;
  readonly requestId?: string;
  /** Creation receipt owner remains stable when send replaces the current assigner. */
  readonly requestAssignerSessionId?: string;
  readonly lastReportedKey?: string;
  /** Execution host: omitted (or 'local') for local tasks, 'ssh-project:<uuid>' for SSH tasks. */
  readonly executorRuntimeId?: string;
  /** Stable executor_id reported by the SSH host executing this task. */
  readonly executorId?: string;
  /** Remote dispatch lifecycle phase; omitted for local tasks. */
  readonly dispatchState?: AssignmentDispatchState;
  /** Last AssignmentExecutionView snapshot (JSON) received from the SSH executor. */
  readonly executorViewJson?: string;
  /** Persisted SSH dispatch until the executor confirms or rejects the request. */
  readonly pendingRemoteDispatchJson?: string;
  /**
   * Redeliveries already spent on one report whose review did not finish. It is
   * a projection of task events, so the retry bound holds across processes.
   */
  readonly reviewRetries?: { readonly reportKey: string; readonly count: number };
  /**
   * Steering-interrupted review deferrals already spent on one report (`reportKey`).
   * Persisted via `task.details_set` so the 2-deferral cap holds across process restarts (R22),
   * while remaining distinct from ordinary failure `reviewRetries`.
   */
  readonly steeredReviewRetries?: { readonly reportKey: string; readonly count: number };
  /**
   * System-level auto-continuations already spent on restart-interrupted rounds for one
   * assignment (`assignedAt`). Persisted via task events so the retry bound holds across restarts.
   */
  readonly restartRetries?: { readonly assignedAt: number; readonly count: number };
  /**
   * Review could not verify this report. `reason` starts with a line written for the user.
   */
  readonly reviewError?: {
    readonly reportKey: string;
    readonly reason: string;
    readonly at: number;
    /**
     * The user stopped this review themselves, rather than it failing on its own. Bunny does not
     * re-check a review the user stopped and does not conclude the task from its own reading:
     * only the user can ask for that. A review that merely failed owes Bunny the re-check it
     * never got, so the two are kept apart here rather than inferred from `reason`.
     */
    readonly stopped?: true;
    /** 外部交付存疑，只有用户明确要求核对结案才能写入结论。 */
    readonly deliveryUnverified?: true;
  };
  /** Root replacement demotes the previous row to branch; retain its original routing role. */
  readonly assignerWasRoot?: boolean;
  /**
   * The review task (an assignment of its own, dispatched to a reviewer) that checks this
   * one. Absent until a review is dispatched, and on every task that never gets one: a task
   * without it keeps today's behaviour exactly.
   */
  readonly reviewTask?: AssignmentReviewTask;
  /** The newest verdict a review recorded for this task; absent until one lands. */
  readonly verdict?: AssignmentVerdict;
  /**
   * Bunny took the stored verdict into a turn of its own. A verdict nobody claimed does
   * not conclude a task, so the close gate stays shut ({@link AssignmentVerdictClaim}).
   *
   * It outlives its gate: releasing a gate says nothing about who read what, so a claim
   * stays as the record of the read. Every reader is revision-bound, and both a new review
   * and a newer verdict drop it, so a kept claim never makes a later round read as read.
   */
  readonly verdictClaim?: AssignmentVerdictClaim;
  /**
   * This task's verdict gate was released: its review will not report, or the verdict it did
   * report was never read. The link is gone, so nothing gates the task any more and
   * {@link verdictGateBlock} stops holding it shut.
   *
   * It stays because a gated task never carries `assignment.review`, so once the gate is gone
   * there is nothing left that says this task's conclusion belongs to the verdict path. A
   * conclusion that writes nothing for it is an error naming the task, not a silent success.
   * A new review drops it: that review has concluded nothing yet.
   */
  readonly verdictGateReleased?: AssignmentVerdictGateRelease;
  /**
   * What this task was asked to check, when it was dispatched as a review. Absent on every
   * ordinary task, which therefore behaves exactly as it does today.
   */
  readonly reviewOf?: AssignmentReviewOf;
}

/**
 * Address of an IM chat. Only routing fields: credentials such as the WeChat
 * context token stay in the channel's own cache and are never stored here.
 */
export interface AssignmentOriginChannel {
  readonly platform: string;
  readonly clientName: string;
  readonly chatId: string;
  readonly chatType: string;
  readonly senderId?: string;
  readonly threadId?: string;
  /**
   * The IM message that started the work, when the address names one. A reply
   * routed through this address quotes it; an address without one (assignment
   * report, schedule run) sends unquoted.
   */
  readonly sourceMessageId?: string;
}

/** Which review's gate was released, and when. */
export interface AssignmentVerdictGateRelease {
  /** The review assignment Session whose gate this was. */
  readonly reviewTaskId: string;
  /** Unix ms the gate was released. */
  readonly at: number;
}

/** The review task checking one task, and the report it checks. */
export interface AssignmentReviewTask {
  /** The review assignment Session. */
  readonly sessionId: string;
  /** The report of the checked task this review was dispatched for. */
  readonly reportKey: string;
  /** Unix ms the review was linked to the task. */
  readonly at: number;
}

/** Who took a stored verdict into a coordinator turn, and which revision they took. */
export interface AssignmentVerdictClaim {
  /** The coordinator Session that claimed the verdict. */
  readonly by: string;
  /** Unix ms. */
  readonly at: number;
  /** The verdict revision claimed; a newer verdict is unclaimed again. */
  readonly revision: number;
}

/** What a review task was asked to check. */
export interface AssignmentReviewOf {
  /** The Session whose work is under review. */
  readonly sessionId: string;
  /** The report under review, when the dispatcher knew it. */
  readonly reportKey?: string;
}

/**
 * Why a task closed: Bunny's review passed (or Bunny closed it), the user marked it
 * done, a round the user started in the task ended normally, it was cancelled, a new
 * task took it over, or its round went quiet with work of its own still hanging and was
 * closed for that ({@link AssignmentService.closeHung}).
 */
export type AssignmentCompletionReason =
  | 'review_passed'
  | 'user_marked'
  | 'user_round'
  | 'cancelled'
  | 'taken_over'
  | 'stalled';
export type AssignmentCompletion = NonNullable<SessionAssignment['completion']>;
/** A closure as this runtime writes it: always with its reason. */
export type AssignmentClosure = AssignmentCompletion & {
  readonly reason: AssignmentCompletionReason;
};
export type AssignmentReview = NonNullable<SessionAssignment['review']>;
export type AssignmentReviewRetries = NonNullable<SessionAssignment['reviewRetries']>;
export type AssignmentRestartRetries = NonNullable<SessionAssignment['restartRetries']>;
export type AssignmentReviewError = NonNullable<SessionAssignment['reviewError']>;
export type { AssignmentVerdict } from './verdict.js';

/** Who assigned the current round; a newer send or restore changes it. */
export interface AssignmentIdentity {
  readonly assignedAt: number;
  readonly assignerSessionId: string;
}

export interface AssignedSessionTask {
  readonly sessionId: string;
  readonly assignment: SessionAssignment;
}

export interface AssignmentTaskListOptions {
  /** `false` keeps only tasks whose Session is not archived. */
  readonly archived?: boolean;
  readonly assignerAgentName?: string;
  /**
   * Tasks whose current assigner is this Session, or any of these Sessions.
   *
   * The agent name alone cannot scope a read to one coordinator: every task
   * Bunny dispatches carries the same assigner Agent, so a reader that has to
   * name its own Session tree (the TUI delegation set) would otherwise see
   * every other Bunny conversation's work. An empty list matches nothing.
   */
  readonly assignerSessionId?: string | readonly string[];
  readonly reviewSessionId?: string;
  readonly pendingStart?: boolean;
  readonly request?: { readonly assignerSessionId: string; readonly requestId: string };
  /** Defaults to false: tasks whose owning space was soft-deleted are omitted. */
  readonly includeDeletedSpaces?: boolean;
}

export interface AssignmentFinishReviewInput {
  /** Retry budget left after this review; absent clears it. */
  readonly reviewRetries?: AssignmentReviewRetries;
  /** Steering-deferral count spent on this report; persisted across restarts (R22). */
  readonly steeredReviewRetries?: AssignmentReviewRetries;
  readonly completion?: AssignmentClosure;
  /** The review gave up: retried and still unfinished. */
  readonly reviewError?: AssignmentReviewError;
  /** A redelivered report must be reportable again. */
  readonly clearReportedKey: boolean;
  /** How the review ended, for task history only. */
  readonly result?: AssignmentReviewResult;
}

/** Why an assigner sent a task another round; history only, never stored on the task. */
export type AssignmentSendReason = 'rework' | 'supplement' | 'decision';
export const ASSIGNMENT_SEND_REASONS: readonly AssignmentSendReason[] = [
  'rework',
  'supplement',
  'decision',
];
export type AssignmentReviewResult = 'passed' | 'sent_back' | 'failed' | 'stopped' | 'superseded';
export type AssignmentRoundState = 'completed' | 'failed' | 'aborted';

/** One task round as history sees it. */
export interface AssignmentRound {
  readonly turnId: string;
  readonly state: AssignmentRoundState;
}

/**
 * Facts about a transition that the projection does not hold. They only shape
 * task history events; the task row never stores them.
 */
export interface AssignmentTaskEventNote {
  readonly spaceId?: string;
  /** 1-based place among the space's queued tasks. */
  readonly queuePosition?: number;
  readonly reason?: AssignmentSendReason;
  /** A queued start that failed is dropped, not admitted. */
  readonly startFailed?: boolean;
  /** The report's round (recordReport) or the Turn that reopened the task (reopen). */
  readonly round?: AssignmentRound;
  readonly turnId?: string;
  readonly reviewResult?: AssignmentReviewResult;
  /** The assigner's Turn that dispatched the task (open) or sent this round (reassign). */
  readonly dispatchTurnId?: string;
  /** Where and why the task was dispatched (open); history only, absent on older tasks. */
  readonly execLocation?: AssignmentExecLocation;
  readonly trigger?: AssignmentDispatchTrigger;
}

/** The task runs in a project directory, or in its space's own directory. */
export const ASSIGNMENT_EXEC_LOCATIONS = ['project', 'space'] as const;
export type AssignmentExecLocation = (typeof ASSIGNMENT_EXEC_LOCATIONS)[number];
/**
 * What woke the assigner's Turn that dispatched the task: the user's own input, a cron run, a
 * task report Bunny followed up on, anything else, or a Turn no longer known.
 */
export const ASSIGNMENT_DISPATCH_TRIGGERS = [
  'user',
  'cron',
  'task_report',
  'other',
  'unknown',
] as const;
export type AssignmentDispatchTrigger = (typeof ASSIGNMENT_DISPATCH_TRIGGERS)[number];

/** An event appended by an observer; a repeated dedupe key is a no-op. */
export interface AssignmentTaskEventAppend {
  /** `task.background_finished`: a background task finished after the task closed. */
  readonly type:
    | 'task.round_ended'
    | 'task.report_dropped'
    | 'task.stalled'
    | 'task.background_finished'
    /**
     * A verdict was delivered to the assigner. Its dedupe key is the verdict's idempotency
     * key ({@link verdictIdempotencyKey}), so a redelivery of the same verdict is a no-op
     * here rather than a second wake.
     */
    | 'task.verdict_recorded'
    /**
     * A stored verdict already woke its assigner. Deduped by the verdict's idempotency
     * key, so a retry or a restart never produces a second wake.
     */
    | 'task.verdict_delivered';
  readonly payload: Record<string, string | number | boolean>;
  readonly dedupeKey: string;
}

/** One task history event as written, with the task it belongs to. */
export interface AssignmentTaskHistoryWrite {
  readonly seq: number;
  readonly taskId: string;
  readonly sessionId: string;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAtMs: number;
  readonly assignerSessionId: string;
  readonly assignerAgentName: string;
}

/** One stored task history event. */
export interface AssignmentTaskEventRecord {
  readonly seq: number;
  readonly sessionId: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly createdAtMs: number;
}

export interface AssignmentTaskEventQuery {
  readonly sessionId?: string;
  readonly types?: readonly string[];
  /** Only events written after this sequence number. */
  readonly afterSeq?: number;
  readonly limit?: number;
}

/**
 * Deleting a Session's task and reading which Sessions have one. Part of the
 * repository contract itself, so the cleanup path and the writer agree on it.
 */
export interface AssignmentCleanupPort {
  /** 删掉某个会话的 task（events 由同库外键级联删除），返回删除的行数；幂等 */
  deleteForSession(sessionId: string): Promise<number>;
  /** 新库里所有 task 的 sessionId */
  listSessionIds(): Promise<string[]>;
  /** 批量删除这些会话的 task，返回删除的行数；幂等 */
  deleteForSessions(sessionIds: readonly string[]): Promise<number>;
}

/**
 * The only writer of delegation state, stored in the Bunny store. Every write
 * is a named transition in three steps that never nest one database's
 * transaction inside the other's: check the Session in the shared database,
 * write the task and its events in one immediate Bunny store transaction
 * (bumping the task revision), then refresh the Session's `updatedAtMs`. When
 * the Session vanished in between, the task just written is removed again.
 * Readers that join Sessions (`list`) drop tasks whose Session is gone.
 */
export interface BunnySessionRequestAttribution {
  readonly taskSessionId?: string;
  readonly bunnyMainSessionId?: string;
}

export interface AssignmentTaskRepository extends AssignmentCleanupPort {
  get(sessionId: string): Promise<SessionAssignment | undefined>;
  resolveBunnySessionAttribution?(sessionId: string): BunnySessionRequestAttribution;
  getMany(sessionIds: readonly string[]): Promise<ReadonlyMap<string, SessionAssignment>>;
  /** 初始化 Bunny 后派工记录会移除，主库中的外部会话仍归原助手。 */
  externalBindings?(
    sessionIds: readonly string[],
  ): ReadonlyMap<string, NonNullable<SessionAssignment['external']>>;
  list(options?: AssignmentTaskListOptions): Promise<AssignedSessionTask[]>;
  /** A brand-new task on a Session created for it. */
  open(
    sessionId: string,
    assignment: SessionAssignment,
    note?: AssignmentTaskEventNote,
  ): Promise<SessionAssignment>;
  /**
   * {@link open} plus the Session's space link, written in the same Bunny
   * store transaction so a task never exists without its space.
   */
  openInSpace(
    sessionId: string,
    assignment: SessionAssignment,
    spaceId: string,
    note?: AssignmentTaskEventNote & {
      readonly inTransaction?: (tx: BunnyTx) => void;
      /** Keep the actual question closure receipt in the same commit as the pending dispatch. */
      readonly prepareRemoteDispatchInTx?: (tx: BunnyTx) => string;
    },
  ): Promise<SessionAssignment>;
  /** A new assigner round; undefined when the Session no longer exists. */
  reassign(
    sessionId: string,
    assignment: SessionAssignment,
    note?: AssignmentTaskEventNote,
  ): Promise<SessionAssignment | undefined>;
  /**
   * Puts back the round that `applied` replaced, keeping a closure or queued
   * start recorded meanwhile. Removes the task when nothing preceded it.
   * Returns false when a newer round already replaced `applied`.
   */
  restore(
    sessionId: string,
    applied: AssignmentIdentity,
    previous: SessionAssignment | undefined,
  ): Promise<boolean>;
  /** Closes the task and drops any queued start; a review in flight is kept. */
  close(sessionId: string, completion: AssignmentClosure): Promise<SessionAssignment | undefined>;
  /** Updates remote execution metadata (executorId, dispatchState, executorViewJson) in place. */
  updateRemoteState?(
    sessionId: string,
    patch: RemoteAssignmentStatePatch,
  ): Promise<SessionAssignment | undefined>;
  /**
   * A turn that started at `startedAt` reopens work completed, reviewed or
   * whose review gave up before it, whoever started the turn. A cancelled task
   * stays closed.
   */
  reopen(sessionId: string, startedAt: number, turnId?: string): Promise<boolean>;
  clearPendingStart(
    sessionId: string,
    note?: AssignmentTaskEventNote,
  ): Promise<SessionAssignment | undefined>;
  /** Records a spent restart auto-continuation budget and optionally queues a continuation start. */
  recordRestartRetry(
    sessionId: string,
    expected: AssignmentIdentity,
    input: {
      readonly restartRetries: AssignmentRestartRetries;
      readonly pendingStart?: SessionAssignment['pendingStart'];
    },
  ): Promise<boolean>;
  /** Marks a report delivered for the expected round, optionally starting its review. */
  recordReport(
    sessionId: string,
    expected: AssignmentIdentity,
    input: AssignmentRecordReportInput,
  ): Promise<boolean>;
  /** A coordinator continued the review in a new turn. */
  resumeReview(sessionId: string, turnId: string): Promise<boolean>;
  /**
   * Links a review task to the task it checks, dropping any verdict and claim an earlier
   * review left: the new review has not concluded anything yet. Returns false when the task
   * is gone, closed, or already carries this very review.
   */
  startVerdictReview(sessionId: string, reviewTask: AssignmentReviewTask): Promise<boolean>;
  /**
   * Stores a review verdict. A repeated delivery of the same verdict (same review task and
   * revision) and a stale revision of a review that already reported are both no-ops, so the
   * caller never has to be told not to resend. A newer verdict drops the claim of the old one.
   * Returns false when nothing was written.
   */
  recordVerdict(sessionId: string, verdict: AssignmentVerdict): Promise<boolean>;
  /**
   * Marks the stored verdict as taken by a coordinator turn. Claiming again the same
   * revision as the same coordinator changes nothing. Returns false when there is no
   * verdict to claim or the task is gone.
   */
  claimVerdict(
    sessionId: string,
    claim: { readonly by: string; readonly at: number },
  ): Promise<boolean>;
  /**
   * Releases the verdict gate of a task whose review will not report: the review task failed,
   * stopped, closed or ran past its deadline. Drops the review link so the gate stops holding
   * the task shut, and records why, so it waits for the user with the reason instead of behind
   * a gate nothing will open. A verdict the review did store is kept, and so is a claim of it:
   * who read which revision is a fact that outlives the gate. Returns false when the task is
   * gone, closed or has no review to abandon.
   */
  abandonVerdictReview(sessionId: string, input: AssignmentReviewError): Promise<boolean>;
  finishReview(
    sessionId: string,
    input: AssignmentFinishReviewInput,
  ): Promise<SessionAssignment | undefined>;
  /**
   * Appends one observed event to the Session's task history. Returns false
   * when the Session has no task or the dedupe key was already written.
   */
  appendEvent(sessionId: string, event: AssignmentTaskEventAppend): Promise<boolean>;
  /** Task history in write order, for readers outside the projection (reports, telemetry). */
  listEvents(query: AssignmentTaskEventQuery): Promise<AssignmentTaskEventRecord[]>;
  /**
   * Tasks whose finished review names `reviewTurnId`, each Session once.
   *
   * Filtered and de-duplicated by the store, so a caller that only needs a per-Turn count
   * never reads, decodes or walks history belonging to other turns. Nothing is truncated:
   * every concluded review of that Turn is answered for.
   */
  reviewedTaskIds(reviewTurnId: string): Promise<readonly string[]>;
  /** Session IDs whose opening task event records Bunny as their creator. */
  bunnyCreatedSessionIds(): string[];
  /**
   * Sessions whose task Bunny assigned, for shared-database queries that pass
   * them as an id set. Not filtered by Session existence.
   */
  bunnyAssignedSessionIds(): Promise<string[]>;
  /** Assigner agent per Session with a task; all tasks when `sessionIds` is omitted. */
  assignerBySession(sessionIds?: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

export interface AssignmentTaskDevSeed {
  readonly taskId: string;
  readonly sessionId: string;
  readonly assignerSessionId: string;
  readonly assignerAgentName?: string;
  readonly via?: string;
  readonly depth?: number;
  readonly assignedAtMs: number;
  readonly goal?: string;
  readonly userWords?: string;
  readonly reportBack?: boolean;
  readonly completionState?: string | null;
  readonly completionBy?: string | null;
  readonly completionSummary?: string | null;
  readonly completionAtMs?: number | null;
  readonly createdAtMs?: number;
  readonly updatedAtMs?: number;
  readonly spaceId?: string;
  readonly createSessionRow?: {
    readonly title: string;
    readonly status?: string;
    readonly workspaceDir?: string;
  };
}

export interface AssignmentTaskDevPatch {
  readonly sessionId?: string;
  readonly sessionIdPrefix?: string;
  readonly completionState?: string | null;
  readonly completionBy?: string | null;
  readonly completionSummary?: string | null;
  readonly completionAtMs?: number | null;
  readonly updatedAtMs?: number;
}

export interface AssignmentTaskDevFixtures {
  rewindTimestamps(deltaMs: number): void;
  upsertTask(seed: AssignmentTaskDevSeed): void;
  patchTask(patch: AssignmentTaskDevPatch): void;
}

export interface AssignmentRecordReportInput {
  readonly reportKey: string;
  readonly review?: AssignmentReview;
  /** 同一失败通知可跨轮去重，待确认的交付只能由对应轮次的结论关闭。 */
  readonly unverifiedDelivery?: Pick<AssignmentReviewError, 'reportKey' | 'reason' | 'at'>;
  /** The task round this report delivers, for task history only. */
  readonly round?: AssignmentRound;
}

export interface AssignmentTaskRepositoryOptions {
  /** Bunny store: tasks and their events (`bunny/data/bunny.sqlite`). */
  readonly db: BunnyDb;
  /** Shared database: Session existence, list order, and the `updatedAtMs` refresh. */
  readonly sessions: AppDb;
  /**
   * Whether the Bunny store may hold anything yet (this run opened it or its file exists).
   * While it holds nothing, reads answer "no task" and deletions have nothing to delete
   * without opening it, which is what reading a new, empty store returns. Absent: always.
   */
  readonly storeHasData?: () => boolean;
  readonly nowMs?: () => number;
  /** Reports a failed `updatedAtMs` refresh; the transition itself still succeeds. */
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
  /**
   * Called inside the Bunny store transaction that wrote task history, with the events it
   * wrote, so rows an observer adds through `tx` commit or roll back with them. A failing
   * observer only warns: the transition still succeeds.
   */
  readonly historyWritten?: (tx: BunnyTx, events: readonly AssignmentTaskHistoryWrite[]) => void;
  /** Optional active-space admission check invoked inside `openInSpace` before writing the link. */
  readonly isSpaceAcceptingTasks?: (spaceId: string) => boolean;
}
