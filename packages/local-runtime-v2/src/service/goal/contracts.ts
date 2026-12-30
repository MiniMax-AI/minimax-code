import type {
  ThreadGoalFailureClass,
  ThreadGoalState,
  ThreadGoalStatus,
  ThreadGoalWaitReason,
} from '@mavis/goal';
import type { GlobalEventInput } from '@mavis/shared/global-events';
import type {
  AskQuestionnaireReplyPayload,
  AskQuestionnaireRequest,
  AskQuestionnaireStatus,
} from '@mavis/shared/questionnaire';

import type { ThreadGoalRuntimeEventSink } from './observability/events.js';
import type { ThreadGoalGateConfig } from './lifecycle/gate.js';
import type { LocalActiveTurnTimingReader } from './settlement/turn-timing.js';
import type { GoalQueuePauseCause, GoalQueuedItem } from './execution/stopped-queue.js';

/** Goal side of the Turn admission protocol: reject with a queue disposition, or prepare. */
export type ThreadGoalTurnAdmissionPreparation =
  | undefined
  | {
      readonly status: 'rejected';
      readonly reason: `policy:${string}`;
      readonly queueDisposition: 'defer' | 'cancel';
    }
  | {
      readonly status: 'ready';
      commit(): Promise<void>;
      rollback(): Promise<void>;
      compensate(): Promise<void>;
    };

/** Publishes one committed Goal fact to the live global event stream (best effort). */
export type GlobalEventPublisher = (event: GlobalEventInput) => void;

/**
 * How the Desktop composer sent the message that created a Goal, resolved by
 * the same rule as an ordinary message (stored preference, Mod+Enter inverts
 * one send). `steer` lets the kickoff join an ordinary Turn already running.
 */
export type GoalKickoffSendBehavior = 'queue' | 'steer';

/** One attachment carried by a Goal-authored hidden message. */
export interface GoalMessageAttachment {
  /** `folder` only for an asset library folder (`driveNodeId` set, empty `filePath`). */
  type: 'file' | 'image' | 'folder';
  filePath: string;
  fileName: string;
  mimeType: string;
  desktopPath?: string;
  dataUrl?: string;
  assetId?: string;
  error?: string;
  /** Asset library node; a reference only, never a local copy. */
  driveNodeId?: string;
  drivePath?: string;
  sizeBytes?: number;
}

/** A Goal attachment with local bytes; an asset library reference never is one. */
type GoalLocalMessageAttachment = GoalMessageAttachment & { type: 'file' | 'image' };

/** The hidden message a Goal Turn is started, queued or steered with. */
export interface GoalMessageInput {
  content: string;
  /** Protocol source for history-only synthetic user messages. */
  source?: string;
  attachments: GoalMessageAttachment[];
  origin?: unknown;
  displayContent?: string;
}

/**
 * Session asset operations behind Goal objective resources. Session assets stay
 * a shared capability; only the Goal-side ordering (persist bytes, then the
 * atomic Goal write, discard on failure) lives in the Goal owner.
 */
export interface GoalObjectiveAssets {
  resolve(input: {
    readonly sessionId: string;
    readonly assetId: string;
  }): Promise<{ readonly absolutePath: string } | undefined>;
  register(input: {
    readonly sessionId: string;
    readonly attachments: GoalLocalMessageAttachment[];
  }): Promise<GoalMessageAttachment[]>;
  discard(input: {
    readonly sessionId: string;
    readonly receipts: readonly { readonly assetId: string; readonly filePath: string }[];
  }): Promise<void>;
}

/**
 * Loads image attachments as model image parts (shared media preprocessing).
 * Returns only the images that could be read; the evaluator fails closed when
 * any persisted screenshot is missing.
 */
export type GoalObjectiveImageLoader = (
  attachments: GoalLocalMessageAttachment[],
) => Promise<readonly { readonly data?: string; readonly mime: string }[] | undefined>;

/** Background task kinds that can be a Goal dependency (spec §8). */
export type GoalDependencyTaskKind = 'subagent' | 'workflow';

/**
 * One background task row as the host's task store reports it. The Goal owner
 * maps it to a `GoalBackgroundTaskFact`; the host never interprets it.
 */
export interface GoalBackgroundTaskRecord {
  readonly kind: string;
  readonly taskId: string;
  readonly description?: string;
  readonly toolCallId?: string;
  readonly createdAt: number;
  readonly startedAt?: number;
  /** `parentTurnId`, `executionMode` and `agentName` are read from here. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** One background task, as the Goal dependency gate reads it. */
export interface GoalBackgroundTaskFact {
  readonly kind: string;
  /** The Turn whose tool call started the task, when the task recorded it. */
  readonly startedByTurnId?: string;
  /** Present on every task row the host reads; absent only in reduced fakes. */
  readonly taskId?: string;
  /** The task description, else the delegated agent name. */
  readonly name?: string;
  /** Unix ms the task started, else when it was created. */
  readonly startedAt?: number;
  /** `foreground` / `background` / `append` for delegated subagents; absent otherwise. */
  readonly executionMode?: string;
  /** The tool call that created the task (`goal-verifier:<runId>` for the Goal verifier). */
  readonly toolCallId?: string;
}

/**
 * The Turn a continuation submission was accepted as (started or queued).
 *
 * @internal Part of the continuation port's signature only.
 */
export interface GoalContinuationStart {
  readonly status: 'started';
  readonly turnId: string;
}

/**
 * What one resume of a stopped Goal actually led to (spec §6).
 *
 * `started`: a Goal Turn bound to this Goal was admitted.
 * `waiting`: the Goal is `active` and parked on a recorded wait reason; its
 * queued Goal Turn starts on its own once the reason clears.
 * `queued`: the Goal Turn is queued behind work already running in the
 * Session and starts when that work ends.
 * `not_resumed`: the Goal is no longer `active` — a concurrent pause, edit or
 * delete won, or the Goal Turn already ended — and `status` says where it is.
 *
 * A resume that could do none of these throws instead; the Goal is then put
 * back into a stopped state so it never sits `active` with nothing to run it.
 */
export type GoalResumeOutcome =
  | { readonly kind: 'started'; readonly turnId: string }
  | { readonly kind: 'waiting'; readonly reason: ThreadGoalWaitReason }
  | { readonly kind: 'queued' }
  | { readonly kind: 'not_resumed'; readonly status?: ThreadGoalStatus };

/** 被撤回的目标第一轮，用它发起时的目标和描述来指认。 */
export interface GoalKickoffRecall {
  readonly sessionId: string;
  /** 被撤回的这一轮；它已经在结束，删目标时不去中止它。 */
  readonly turnId: string;
  readonly goalId: string;
  /** 首轮发起时描述的摘要；之后改过描述，摘要就变了。 */
  readonly objectiveDigest: string;
}

/** 因第一轮被撤回而删掉的目标，以及用 `/goal` 重建它所需的信息。 */
export interface GoalKickoffRecallDeletion {
  readonly goalId: string;
  readonly tokenBudget?: number;
}

/** Host-owned ports required by the Goal owner and its deep modules. */
export interface GoalOwnerDeps {
  readonly nowMs: () => number;
  readonly turnTimingReader: LocalActiveTurnTimingReader;
  readonly publishGlobalEvent: GlobalEventPublisher;
  readonly objectiveAssets: GoalObjectiveAssets;
  readonly loadObjectiveImages: GoalObjectiveImageLoader;
  /** Whether the Session exists; a Goal is never created for a missing Session. */
  readonly sessionExists: (sessionId: string) => Promise<boolean>;
  readonly isSessionBusy?: (sessionId: string) => boolean;
  readonly hasPendingQuestionnaire: (
    sessionId: string,
    expectedGoalId?: string,
  ) => Promise<boolean> | boolean;
  readonly retireGoalQuestionnaire: (
    sessionId: string,
    goalId: string,
  ) => Promise<boolean> | boolean;
  /**
   * When an active Goal is kicked, answer this Goal's questionnaire that
   * expired while the Goal was paused. `true` means the answer now owns the
   * next Turn.
   */
  readonly settleOverdueGoalQuestionnaire?: (sessionId: string, goalId: string) => Promise<boolean>;
  readonly hasPendingPermission: (sessionId: string) => Promise<boolean> | boolean;
  readonly hasAutomationOwnerConflict: (sessionId: string) => Promise<boolean> | boolean;
  /**
   * Unfinished background tasks of the given kinds in a Session, each with the
   * Turn that started it. The Goal owner decides which of them are this Goal's
   * dependencies (spec §8); the host only reports the facts.
   */
  readonly listUnfinishedBackgroundTasks: (
    sessionId: string,
    kinds: readonly GoalDependencyTaskKind[],
  ) => Promise<readonly GoalBackgroundTaskFact[]>;
  /**
   * Ended (succeeded, failed, canceled, lost) background tasks of the given
   * kinds in a Session, newest first. Only feeds the "finished" count a
   * waiting Goal shows (spec G2-07); it never decides admission, so a host
   * without it shows a count of zero.
   */
  readonly listFinishedBackgroundTasks?: (
    sessionId: string,
    kinds: readonly GoalDependencyTaskKind[],
  ) => Promise<readonly GoalBackgroundTaskFact[]>;
  /**
   * True while a finished background task's `<background-task-finished>` batch
   * is still pending aggregation, in-flight delivery, or retry cooldown for
   * `sessionId`. Defers queued Goal continuations without cancelling them.
   */
  readonly hasPendingBackgroundTaskDelivery?: (sessionId: string) => Promise<boolean> | boolean;
  /**
   * True when the session is the built-in Goal verification child Session,
   * which must never own an ordinary Goal. Required so a missing host wire
   * fails typecheck instead of silently re-opening the hole.
   */
  readonly isGoalVerifierChildSession: (sessionId: string) => Promise<boolean> | boolean;
  readonly startContinuationTurn: (
    sessionId: string,
    message: GoalMessageInput,
    displayContent?: string,
  ) => Promise<GoalContinuationStart | 'already-active' | void>;
  readonly steerContinuationTurn?: (input: {
    readonly sessionId: string;
    readonly message: GoalMessageInput;
    readonly idempotencyKey: string;
    /** Shown as the user's message in the joined Turn; hidden when absent. */
    readonly displayContent?: string;
    readonly onAccepted: (accepted: {
      readonly mode: 'activated' | 'steered';
      readonly turnId: string;
    }) => void | Promise<void>;
  }) => Promise<{
    readonly mode: 'activated' | 'steered' | 'duplicate';
    readonly turnId: string;
  }>;
  readonly enqueuePostTurnContinuation?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: GoalMessageInput;
    readonly clientRequestId?: string;
  }) => Promise<void>;
  /** Abort only the active Turn whose admitted source is Thread Goal. */
  readonly abortThreadGoalTurn?: (sessionId: string, turnId: string) => Promise<boolean>;
  readonly enqueueInitialContinuationTurn: (
    goal: ThreadGoalState,
    message: GoalMessageInput,
    clientRequestId: string,
  ) => Promise<void>;
  readonly hasPendingInitialContinuation: (
    sessionId: string,
    clientRequestId: string,
  ) => Promise<boolean> | boolean;
  readonly cancelInitialContinuation: (sessionId: string, clientRequestId: string) => Promise<void>;
  readonly requestQueueDispatch: (sessionId: string) => void;
  /**
   * End the Session's `user-stop` Queue pause before a resume hands the Goal
   * its next Turn; resolves whether such a pause was found. Absent hosts keep
   * the Queue pause untouched.
   */
  readonly endStoppedQueuePause?: (
    sessionId: string,
    causes: readonly GoalQueuePauseCause[],
  ) => Promise<boolean>;
  /**
   * End the `turn-final-failure` Queue pause the given failed Turn left, when
   * `awaited` finds what the Goal waits for among the queued items; resolves
   * whether it did. Absent hosts keep the Queue pause untouched.
   */
  readonly releaseFailedTurnPause?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly awaited: (items: readonly GoalQueuedItem[]) => boolean;
  }) => Promise<boolean>;
  readonly reportFailure: (sessionId: string, message: string) => void;
  readonly formatError: (error: unknown) => string;
  readonly isEnabled?: () => boolean;
  /** False when the host's user-facing quota auto-resume toggle disables Goal quota schedules. */
  readonly isUsageRecoveryEnabled?: () => boolean;
  readonly configGetter?: () => ThreadGoalGateConfig;
  readonly emitRuntimeEvent?: ThreadGoalRuntimeEventSink;
  /**
   * Take the account-quota recovery time the provider reported for this Turn.
   *
   * The public Turn failure is sanitized before it reaches the Goal, so the
   * owner captures the raw provider hint separately and hands it over here.
   * When nothing is wired, no Goal is ever scheduled for automatic recovery and
   * every quota stop stays manually resumable.
   */
  readonly readUsageRecoveryHint?: (
    turnId: string,
    context?: {
      readonly sessionId: string;
      readonly failureClass?: ThreadGoalFailureClass;
      readonly workerModelKey?: string;
      readonly verifierTurnId?: string;
    },
  ) => Promise<number | undefined> | number | undefined;
  /**
   * Resolves the effective single-turn model context window and output token
   * ceiling for a Session, so `get_goal` and no-progress nudges can report the
   * real automatic-compaction threshold rather than letting the model guess.
   */
  readonly resolveContextWindowLimits?: (sessionId: string) => Promise<
    | {
        readonly contextWindow: number;
        readonly configuredMaxOutputTokens?: number;
      }
    | undefined
  >;
}

/** The questionnaire fields the Goal questionnaire policy reads. */
export interface GoalQuestionnaireRecord {
  readonly requestId: string;
  readonly sessionId: string;
  readonly agentName?: string;
  readonly status: AskQuestionnaireStatus;
  readonly request: AskQuestionnaireRequest;
  readonly replyPayload?: AskQuestionnaireReplyPayload;
  readonly injectedAt?: number;
}

/**
 * Shared questionnaire operations the Goal questionnaire policy drives. The
 * questionnaire capability itself stays shared; only the Goal decisions live
 * with the Goal owner. Methods (not properties) so the shared record type,
 * which carries more fields, is accepted where a Goal record is expected.
 */
export interface GoalQuestionnaireOperations {
  readonly primaryAgentName: string;
  get(requestId: string): Promise<GoalQuestionnaireRecord | null>;
  findLatestBySession(sessionId: string): Promise<GoalQuestionnaireRecord | null>;
  findLatestPendingBySession(sessionId: string): Promise<GoalQuestionnaireRecord | null>;
  findAllPendingForRecovery(): Promise<GoalQuestionnaireRecord[]>;
  findAnsweredPendingInject(): Promise<GoalQuestionnaireRecord[]>;
  delete(requestId: string): Promise<boolean>;
  hasSession(sessionId: string): Promise<boolean>;
  canStartAutoReply(sessionId: string): boolean;
  tryAcquireReplyInjection(requestId: string): (() => void) | undefined;
  injectPersistedReply(
    record: GoalQuestionnaireRecord,
    reply: AskQuestionnaireReplyPayload,
    failureEvent: string,
    automatic: boolean,
  ): Promise<boolean>;
  reply(input: {
    readonly agentName: string;
    readonly requestId: string;
    readonly reply: AskQuestionnaireReplyPayload;
    readonly source: 'auto';
  }): Promise<{ readonly answeredAt: number; readonly injected: boolean }>;
  isSettledReplyError(error: unknown): boolean;
  supersedeStale(record: GoalQuestionnaireRecord, currentGoalId?: string): Promise<void>;
  supersedeReplaced(record: GoalQuestionnaireRecord, keepRequestId?: string): Promise<void>;
  emitBusEvent(type: string, payload: Record<string, unknown>): void;
}

/** What the shared questionnaire capability asks the Goal owner (see `GoalQuestionnairePolicy`). */
export interface GoalQuestionnaireWorkOwner {
  claim(input: {
    readonly sessionId: string;
    readonly createdAt: number;
    readonly allowsAutoReply: boolean;
  }): Promise<
    | {
        readonly stamp: Pick<AskQuestionnaireRequest, 'purpose' | 'goalId' | 'expiresAt'>;
        readonly stillOwns: () => boolean;
      }
    | undefined
  >;
  admitReply(
    record: GoalQuestionnaireRecord,
  ): Promise<
    { readonly current: true } | { readonly current: false; readonly currentOwnerId?: string }
  >;
  acceptsAutomaticAnswer(record: GoalQuestionnaireRecord): boolean;
  readonly autoReplies: {
    schedule(record: GoalQuestionnaireRecord): void;
    scheduleRetry(requestId: string, sessionId: string): void;
    cancel(requestId: string): void;
  };
}
