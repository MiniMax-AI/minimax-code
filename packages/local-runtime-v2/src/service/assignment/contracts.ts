import type { PeerRuntimeInfo } from '../peer-runtime/index.js';
import type { ConversationModelSelection, RuntimeConversation } from '@mavis/conversation-contract';
import type { AssignmentReportState } from '@mavis/shared/bunny-task-report';
import {
  type DeliverAssetRole,
  resolveArtifactRole,
  sameArtifactPath,
  workspaceAssetPathKey,
} from '@mavis/shared/asset-markup';
import type { TurnSystemOwner, TurnWakeReason } from '../turn-system/index.js';
import type { WriteReviewGate } from '../write-review/index.js';
import type { GlobalEvent } from '@mavis/shared/global-events';
import type { BunnyInbox, BunnyInboxHand } from '../bunny-inbox/index.js';
import type { Executor, ExternalHarnessService } from '../external-harness/index.js';
import type { LocalQuestionnaireService } from '../questionnaire/index.js';
import type {
  AssignmentDispatchTrigger,
  AssignmentOriginChannel,
  AssignmentReviewOf,
  AssignmentTaskIndex,
  AssignmentTaskRepository,
  AssignmentVerdict,
  CoordinatorRoster,
  DisplayMessageRecord,
  MessageSourceRecord,
  ProjectRepository,
  SessionAssignment,
  SessionRecord,
  SessionRepository,
  SessionSystemOwner,
} from '../session-system/index.js';
import {
  artifactRoleContextFor,
  artifactRoleOf,
  isAssignedByBunny,
} from '../session-system/index.js';

import type {
  AssignmentExecutionPhase,
  AssignmentPhaseDetail,
  PendingSelfReminderFact,
  QuotaAutoResumePlanFact,
} from './boundary/phase-derivation.js';

export type { PendingSelfReminderFact, QuotaAutoResumePlanFact };
export type { AssignmentReportState } from '@mavis/shared/bunny-task-report';
export type AssignmentState =
  | AssignmentReportState
  | 'queued'
  | 'running'
  /** Bunny's review of the finished round was retried and still did not finish (R6.4). */
  | 'review_failed';
/** States in which a task executes and holds one of the user's concurrent slots. */
export const EXECUTING_ASSIGNMENT_STATES: ReadonlySet<AssignmentState> = new Set([
  'queued',
  'running',
]);
/** States in which a task waits for the user's approval or answer and holds no slot. */
export const WAITING_ASSIGNMENT_STATES: ReadonlySet<AssignmentState> = new Set([
  'waiting_approval',
  'waiting_answer',
]);
/**
 * States in which a task waits for the user. A stopped round has ended instead: the desktop task
 * list puts it under 已结束 and Bunny's state block counts it as 刚结束, so neither asks the user.
 */
export const ATTENTION_ASSIGNMENT_STATES: ReadonlySet<AssignmentState> = new Set([
  'waiting_approval',
  'waiting_answer',
  'failed',
  'review_failed',
]);
/**
 * Tasks one user (one data directory, across all of its task spaces) executes at once;
 * further tasks wait for a free slot. Spaces have no limit of their own.
 */
export const MAX_ACTIVE_ASSIGNMENTS = 20;

export const USER_TYPED_SOURCES: ReadonlySet<string> = new Set([
  'api',
  'conversation-mutation',
  'miniapp',
]);
export interface AssignmentStallSignal {
  readonly sessionId: string;
  readonly turnId: string;
  readonly key: string;
  readonly detail: string;
}
export interface AssignmentCreateInput {
  readonly executor?: Executor;
  readonly externalPrompt?: string;
  /** 由已确认的本机连接卡继续提交。 */
  readonly connectionId?: string;
  readonly callerSessionId: string;
  readonly project?: string;
  /**
   * Whether a project task gets a worktree of its own. Omitted means no: the task runs in
   * the project directory itself, and only an explicit `true` makes a worktree. Enforced in
   * assignment.service.ts (`input.worktree === true`).
   */
  readonly worktree?: boolean;
  /** Optional skill names requested on an SSH host; validated before creating the remote session. */
  readonly skills?: readonly string[];
  /** Optional session ID of an earlier task on the same project whose worktree should be reused. */
  readonly reuseWorktreeOf?: string;
  readonly title: string;
  readonly content: string;
  /**
   * Local file paths to hand the task with its first message. Each becomes an asset of the
   * task's own Session; the assigner's asset identity is never carried (see
   * `dispatchAttachments`). Omitted, the task gets every readable file the user attached in
   * the dispatching Turn (`callerTurnId`, see `taskAttachmentPaths`); an empty list hands it
   * none. A queued task keeps the paths worked out here in `pendingStart` and starts with them.
   */
  readonly attachments?: readonly string[];
  /**
   * The user's own words that led to this task, quoted as Bunny received them (R4.1). The
   * task record keeps them; the task instruction and the execution reminder show them.
   */
  readonly userWords: string;
  readonly doneWhen?: readonly string[];
  readonly agent?: string;
  readonly model?: ConversationModelSelection;
  /** 只指定推理强度时，解析出的模型仍来自本机默认设置。 */
  readonly modelFromEffort?: boolean;
  readonly reportBack?: boolean;
  readonly requestId?: string;
  readonly space?: string;
  /** Active `open_question` ledger entry IDs closed in the same `bunny.sqlite` transaction. */
  readonly closesQuestionIds?: readonly string[];
  /**
   * One of Bunny's open tasks that cannot carry on: it is stopped and closed as
   * taken over by this one before this one starts (R5.4).
   */
  readonly takesOver?: string;
  /**
   * What this dispatch is asked to check. Naming it makes this a review dispatch: the runtime
   * reads that task's own recorded goal, criteria, final reply and delivered files and injects
   * them into this task's first message, so the reviewer never works from a hand-copied version
   * of them. `reportKey` names the report under review when the dispatcher knows it.
   *
   * Absent, the first message is exactly what an ordinary dispatch writes.
   *
   * Same shape as `SessionAssignment.reviewOf` ({@link AssignmentReviewOf}).
   */
  readonly reviewOf?: AssignmentReviewOf;
  /** The assigner's Turn that dispatched the task; recorded in task history only. */
  readonly callerTurnId?: string;
  /** What woke that Turn; recorded in task history only. */
  readonly trigger?: AssignmentDispatchTrigger;
  /** The IM chat the dispatch came from; the task's report-backs answer there. */
  readonly originChannel?: AssignmentOriginChannel;
  /**
   * The user granted this task Computer Use; see {@link AssignmentComputerUseGrant}. The task
   * Session gets a saved Computer Use selection before its first message is delivered.
   */
  readonly computerUse?: AssignmentComputerUseGrant;
}

/** Input from `assignment_create`, carrying optional catalog model and effort names to resolve. */
export type AssignmentToolCreateInput = Omit<AssignmentCreateInput, 'model' | 'modelFromEffort'> & {
  readonly model?: string;
  readonly effort?: string;
};

/**
 * A Computer Use grant for one task, as `assignment_create` / `assignment_send` build it from
 * the dispatching Turn's trusted grant path (harness `computer-use-grant-policy.ts`). The
 * assignment service verifies it again — an IM grant's sender must be the Bot's verified creator —
 * and then saves a selection for that one task Session, never for the coordinator's own Session.
 */
export type AssignmentComputerUseGrant =
  | { readonly source: 'desktop' }
  | { readonly source: 'channel'; readonly channel: AssignmentOriginChannel };

/**
 * Whether a grant also needs the user's second confirmation before it takes effect, by grant path.
 *
 * Current values: `false` for both — optional, not decided. The grant operates the real desktop
 * of this computer and an IM user may be away from it (locked screen, stolen focus, a real window
 * clicked), so a confirmation (for IM, a Feishu card through the channel permission bridge) can be
 * required here. Setting a value to `true` without wiring `computerUseGrants.confirm` refuses
 * every grant on that path (fail closed).
 */
export const COMPUTER_USE_GRANT_CONFIRMATION: Readonly<
  Record<AssignmentComputerUseGrant['source'], boolean>
> = Object.freeze({ desktop: false, channel: false });
export interface AssignmentAccepted {
  readonly sessionId: string;
  readonly title: string;
  readonly projectDir: string;
  readonly projectName: string;
  readonly agentName: string;
  readonly status: 'accepted';
  readonly reused: boolean;
  /** Absent when the task's space was deleted after it was dispatched. */
  readonly space?: { readonly id: string; readonly name: string };
  /** Shown when the task could not start in the exact directory asked for, and why. */
  readonly locationHint?: string;
  readonly executionLocation: { readonly directory: string; readonly label: string };
  readonly queued?: boolean;
  readonly worklineId?: string;
  readonly reportBack: boolean;
  /** The local paths of the files the task starts with, queued or not; absent when none. */
  readonly attachments?: readonly string[];
  /** Remote execution location metadata; omitted for local dispatches. */
  readonly run_location?: {
    readonly runtime_id: string;
    readonly host: string;
    readonly project_dir: string;
    readonly workspace_dir: string;
  };
}

/** A fresh dispatch's answer: where it could not run as asked, and which files the task got. */
export function acceptedWith(
  accepted: AssignmentAccepted,
  locationHint: string | undefined,
  attachments: readonly string[],
): AssignmentAccepted {
  return {
    ...accepted,
    ...(locationHint ? { locationHint } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}
export interface AssignmentActivity {
  readonly kind: 'read' | 'edit' | 'command' | 'test' | 'search' | 'web' | 'tool' | 'text';
  readonly target?: string;
  readonly at: number;
}
export interface AssignmentWrapUpAction {
  readonly kind: 'reply' | 'app_action';
  readonly label?: string;
  readonly action?: string;
  readonly payload?: string;
  readonly recommended?: boolean;
}
export interface AssignmentWrapUp {
  readonly recap?: string;
  readonly ask?: string;
  readonly decision?:
    | 'none'
    | 'user_requested'
    | 'unresolved_choice'
    | 'permission_boundary'
    | 'contextual_follow_up';
  readonly blocked?: boolean;
  readonly actions?: readonly AssignmentWrapUpAction[];
}
/** Which tasks `AssignmentService.list` computes a status for; every field narrows it. */
export interface AssignmentListScope {
  /** Only this task. */
  readonly sessionId?: string;
  /** Only tasks not closed yet. */
  readonly open?: boolean;
  /** Only tasks whose Session is linked to this space. */
  readonly worklineId?: string;
}
export interface AssignmentStatus {
  /** The running round made no progress for long or keeps failing the same way (R5.5). */
  readonly stalled?: true;
  /** Why it is stalled, written for the user; set with `stalled`. */
  readonly stallReason?: string;
  readonly stalledAtMs?: number;
  readonly activity?: AssignmentActivity;
  readonly session: SessionRecord;
  /** The task graph's projection of this Session's current assignment. */
  readonly assignment?: SessionAssignment;
  /** Remote execution runtime id (ssh-project:<uuid>); omitted for local tasks. */
  readonly executorRuntimeId?: string;
  /** SSH host alias for remote tasks; omitted for local tasks. */
  readonly host?: string;
  /** Fine-grained SSH connection state for remote tasks; omitted for local tasks. */
  readonly connectionState?: string;
  /** Current Git branch on the remote task workspace when available. */
  readonly gitBranch?: string;
  readonly gitAheadCount?: number;
  readonly gitDirtyCount?: number;
  readonly state: AssignmentState;
  /** Read-only orthogonal execution phase showing who currently holds control of the task. */
  readonly executionPhase?: AssignmentExecutionPhase;
  /** Structured facts backing `executionPhase` (stripped on wire until IDL supports it). */
  readonly phaseDetail?: AssignmentPhaseDetail;
  readonly pendingPermissionCount: number;
  readonly pendingQuestionCount: number;
  readonly waitingDetail?: string;
  /** Browser handoff identifier when the blocking questionnaire waits on a Desktop Browser step. */
  readonly browserHandoffId?: string;
  /**
   * Blocking wrap_up confirmation card (internal only; stripped on wire before safety review).
   * Not read for a task the task graph already closed.
   */
  readonly wrapUp?: AssignmentWrapUp;
  /** True when a terminal background task still owes its completion delivery to the task owner. */
  readonly hasPendingBackgroundTaskDelivery?: boolean;
  readonly turnStartedAt?: number;
  readonly turnEndedAt?: number;
  readonly errorMessage?: string;
  readonly projectName: string;
  readonly worklineId?: string;
  readonly artifactCount?: number;
  /** A completed round's report, or a failed Bunny task's report, waits to reach the assigner. */
  readonly reportPending?: true;
  /**
   * Bunny is still checking the round that finished or failed: its report is on
   * the way, or Bunny's Turn reviews it or handles its error. `state` stays as it
   * is, so a failed round still reads as failed.
   */
  readonly reviewing?: true;
  /**
   * A review task is checking this task's last report and has not reported a verdict
   * yet: the task reads as reviewing (正在检查结果) while this holds.
   */
  readonly verdictReviewing?: true;
  /**
   * A verdict landed and no coordinator turn has claimed it yet: the task waits for
   * Bunny's conclusion (等 Bunny 核对).
   */
  readonly awaitingConclusion?: true;
  /** The newest stored verdict, for readers that show what the review found. */
  readonly verdict?: AssignmentVerdict;
}
/**
 * One task Bunny dispatched, as a reader that has to render the work sees it: the
 * Session it runs in, and the coordinator Session that dispatched it.
 *
 * `AssignmentStatus` answers "how is this task doing" and costs a status probe per
 * task. This answers only "which work belongs to me", straight from the task graph,
 * so a surface that refreshes on a timer (the TUI delegation snapshot) can read it
 * for every task it owns without probing each one.
 */
export interface DispatchedTask {
  readonly completionState?: 'completed' | 'failed' | 'stopped';
  readonly sessionId: string;
  /** The coordinator Session that dispatched this round. */
  readonly assignerSessionId: string;
  readonly session: SessionRecord;
}

/** The fields of a finished background task this route reads. */
export interface FinishedBackgroundTask {
  readonly taskId: string;
  readonly kind: string;
  readonly status: string;
  readonly description?: string;
  readonly endedAt?: number;
  readonly outputRef?: { readonly uri?: string };
  readonly metadata?: Record<string, unknown>;
}

export interface ReserveRemoteDispatchInput {
  readonly caller: SessionRecord;
  readonly input: AssignmentCreateInput;
  readonly spaceId: string;
  readonly spaceName?: string;
  readonly instruction: string;
  readonly attachments: readonly string[];
  readonly userAttached?: ReadonlySet<string>;
  readonly queued: boolean;
  readonly queuePosition?: number;
  readonly model?: ConversationModelSelection;
  readonly takenOver?: { readonly sessionId: string; readonly assignment: SessionAssignment };
}

export interface RemoteAssignmentSendInput {
  /** Only alert retries must still refer to the interrupted execution observed by the caller. */
  readonly expectedAlertTurn?: Pick<AssignmentStatus, 'turnStartedAt' | 'turnEndedAt'> & {
    readonly stalled: boolean;
  };
  readonly sessionId: string;
  readonly assignment: SessionAssignment;
  readonly content: string;
  readonly delivery: 'steer' | 'queue';
  readonly idempotencyKey: string;
  readonly attachmentPaths?: readonly string[];
  readonly userAttached?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
}

interface RemoteAssignmentCoordinatorPort {
  readonly facts: {
    getSessionView(
      sessionId: string,
      known?: SessionAssignment,
    ): Promise<SessionRecord | undefined>;
    cachedSlotState(sessionId: string, assignment: SessionAssignment): AssignmentState;
    readCachedView(
      sessionId: string,
      known?: SessionAssignment,
    ):
      | (Partial<
          Pick<
            AssignmentStatus,
            'host' | 'projectName' | 'gitBranch' | 'gitAheadCount' | 'gitDirtyCount'
          >
        > & {
          readonly workspaceDir: string;
          readonly identityChanged?: boolean;
        })
      | undefined;
    getRuntimeMeta(runtimeId: string): PeerRuntimeInfo | undefined;
  };
  resolveApprovalProject(projectRef: string): Promise<string | undefined>;
  connectForDispatch(runtimeId: string): Promise<void>;
  startQueued(sessionId: string): Promise<void>;
  prepareDispatch(input: ReserveRemoteDispatchInput): Promise<{
    readonly sessionId: string;
    dispatch(): Promise<AssignmentAccepted>;
    fail(): Promise<void>;
  }>;
  sendRemote(
    input: RemoteAssignmentSendInput,
  ): Promise<{ readonly mode: string; readonly turnId?: string }>;
  stopRemote(sessionId: string, assignment: SessionAssignment): Promise<void>;
  closeRemoteBeforeLedger(
    sessionId: string,
    assignment: SessionAssignment,
    state: 'cancelled' | 'taken_over',
  ): Promise<void>;
  notifyRemoteCompleted(sessionId: string, assignment: SessionAssignment): Promise<void>;
}

/** The inbox as the report and verdict paths use it. */
type AssignmentInbox = Pick<
  BunnyInbox,
  | 'append'
  | 'register'
  | 'addReconciliation'
  | 'recheck'
  | 'recheckAll'
  | 'wakeIdle'
  | 'dueNow'
  | 'retryWaiting'
  | 'find'
  | 'replaceOpenPayload'
  | 'open'
  | 'latestDoneForTask'
  | 'collectingUntil'
  | 'recover'
> &
  Partial<Pick<BunnyInbox, 'bypass'>>;

/**
 * The write review of each field a task stores, each under its own review scene whichever entry
 * writes it: a dispatch's title, goal, done-when criteria and quoted user words; a conclusion's
 * summary; a cancel reason; a task's reply and the summary taken from it (read back in a report,
 * a read of the task or a review task's first message); a reviewer's verdict.
 */
export interface AssignmentDispatchModelContext extends Pick<
  AssignmentCreateInput,
  'project' | 'agent' | 'model' | 'modelFromEffort'
> {
  readonly callerSessionId?: string;
}

export interface AssignmentWriteReviews {
  readonly taskTitle: WriteReviewGate;
  readonly taskGoal: WriteReviewGate;
  readonly doneWhen: WriteReviewGate;
  readonly userWords: WriteReviewGate;
  readonly summary: WriteReviewGate;
  readonly cancelReason: WriteReviewGate;
  readonly report: WriteReviewGate;
  readonly verdict: WriteReviewGate;
  /** Whether the initiating or receiving Session currently selects an unmanaged BYOK model. */
  readonly isByokSession?: (sessionId?: string) => Promise<boolean> | boolean;
  /** Whether a resolved or requested task model selection runs on an unmanaged BYOK provider. */
  readonly isByokModel?: (selection?: ConversationModelSelection) => Promise<boolean> | boolean;
  /**
   * Whether an outbound dispatch runs unmanaged BYOK on both ends (the dispatching coordinator
   * Session and the target task model), so long dispatch/quoted texts do not replay into a
   * managed model unreviewed.
   */
  readonly isByokDispatch?: (input: AssignmentDispatchModelContext) => Promise<boolean> | boolean;
  /** Current active root Session for a root-assigned task after root rotation. */
  readonly currentRoot?: (agentName: string) => Promise<string | undefined>;
}

/** Which task field a text is reviewed as. */
export type AssignmentWriteSource = Exclude<
  keyof AssignmentWriteReviews,
  'isByokSession' | 'isByokModel' | 'isByokDispatch' | 'currentRoot'
>;

/** 仅保留本轮变更的摘要，不缓存文件正文。undefined 表示执行后文件已删除。 */
export interface ExternalFileChanges {
  readonly root: string;
  readonly changed: ReadonlyMap<string, string | undefined>;
  readonly partial: boolean;
}

export interface AssignmentOptions {
  readonly externalHarness?: ExternalHarnessService;
  /** 读取本轮问卷持久化记录，用于核实本机普通问卷是否可直派外部助手。 */
  readonly dispatchQuestions?: Pick<LocalQuestionnaireService, 'get' | 'syncForTurn'>;
  readonly externalChanges?: (sessionId: string, turnId: string) => ExternalFileChanges | undefined;
  readonly onVerdictRecorded?: (id: string, verdict: AssignmentVerdict) => void;
  /** Session identity and status only; delegation state lives in `tasks`. */
  readonly sessions: Pick<SessionRepository, 'get' | 'list' | 'update'>;
  readonly tasks: AssignmentTaskRepository & Pick<AssignmentTaskIndex, 'assignerOf'>;
  /** Executor-side external tasks table, consulted when refusing nested dispatches. */
  readonly externalTasks?: { has(sessionId: string): Promise<boolean> };
  /** Coordinator-side remote SSH task orchestration; absent when host has no peerRuntimeHost. */
  readonly remote?: RemoteAssignmentCoordinatorPort;
  /** Coordinator Agents by name: their Sessions' events reach the assignment services. */
  readonly coordinators: CoordinatorRoster;
  readonly projects: Pick<ProjectRepository, 'listPage'>;
  readonly records: SessionSystemOwner['sessions']['records'];
  /**
   * The model a new task runs on, given the model the caller named (if any): the assigner's own
   * rule, such as its saved task model and default effort. `undefined` leaves the Runtime default.
   * Absent, a named model is used as named.
   */
  readonly taskModel?: (
    agentName: string,
    named: ConversationModelSelection | undefined,
  ) => Promise<ConversationModelSelection | undefined>;
  /**
   * Resolves temporary `model` / `effort` parameters passed on `assignment_create` against the
   * enabled catalog and selectable efforts before pre-write review or Session creation.
   */
  readonly resolveToolModel?: (
    agentName: string,
    override: {
      readonly model?: string;
      readonly effort?: string;
    },
  ) => Promise<ConversationModelSelection | undefined>;
  /**
   * Resolution-only check of the task model, run before any directory or
   * session is created. Throws with the reason when the model cannot be used;
   * must not send a model request.
   */
  readonly checkModel?: (model: ConversationModelSelection) => Promise<void>;
  /**
   * The pre-write content review of the words a task stores, one gate per kind of write
   * ({@link AssignmentWriteReviews}), whatever model the Session runs on. Absent (hosts without
   * content safety, focused tests), task writes are not reviewed.
   */
  readonly writeReview?: AssignmentWriteReviews;
  readonly worklines: Pick<
    import('../bunny/index.js').BunnyWorklineService,
    'list' | 'linkSession' | 'sessionSpace' | 'sessionSpaces' | 'directory'
  > & {
    readonly isActive?: (spaceId: string) => boolean;
    readonly isDeletedSpaceTask?: (sessionId: string) => boolean;
    readonly rawSessionSpace?: (sessionId: string) => string | undefined;
  };
  /**
   * The directory this Runtime was started in. A task that names no project runs there,
   * so a coordinator launched in a repository dispatches into that repository instead of
   * an empty space directory. Absent, or a directory {@link internalDirectories} owns,
   * leaves such a task in its space's `artifacts/` directory.
   */
  readonly workingDirectory?: () => string;
  /**
   * Directories that belong to the Runtime itself (its data directory): never a place a
   * task runs in by default, however the host resolved its working directory.
   */
  readonly internalDirectories?: () => readonly string[];
  readonly assets: (sessionId: string, turnId?: string) => Promise<readonly AssignmentAsset[]>;
  readonly stream: Pick<SessionSystemOwner['stream'], 'reserve'>;
  readonly messages: Pick<SessionSystemOwner['repositories']['messages'], 'listRecent'>;
  readonly conversation: RuntimeConversation;
  /**
   * System-level turn continuation (resumes an interrupted turn without writing a synthetic
   * user "继续" message). Used to auto-resume a restart-interrupted task once before falling
   * back to Bunny.
   */
  readonly continueTurn?: (
    sessionId: string,
  ) => Promise<{ readonly accepted: boolean; readonly reason?: string }>;
  readonly agents: {
    displayName(name: string): Promise<string>;
    currentRoot(name: string): Promise<string>;
    /**
     * The Agent a new task runs as, given the one the assigner named (if any). Naming none, or
     * either name of the primary Agent, gives the primary Agent this install actually has.
     */
    taskAgent(named: string | undefined): Promise<string>;
  };
  readonly facts: {
    status(
      session: SessionRecord,
      /**
       * `closed`: the task graph closed the task. The read then skips the last round's wrap_up
       * card, so `wrapUp` stays absent and the phase never reads `waiting_wrap_up_confirm`.
       */
      read?: { readonly closed?: boolean },
    ): Promise<
      Omit<AssignmentStatus, 'session' | 'projectName'> & {
        /** Internal count for stall detection and display when optional cards are present. */
        readonly activityQuestionCount?: number;
      }
    >;
    /**
     * Whether the task still has a background task of its own running (a background bash
     * or subagent). Absent where the runtime has no background tasks.
     */
    hasRunningBackgroundTask?(sessionId: string): Promise<boolean>;
    /**
     * Whether the session still has a terminal background task whose completion notification
     * has not been delivered yet (and was not deliberately deferred).
     */
    hasUndeliveredBackgroundTask?(sessionId: string): Promise<boolean>;
    /** A self-reminder can also keep an idle task running after the turn ends. */
    hasPendingSelfReminder?(session: SessionRecord): Promise<boolean>;
    /** Pending self_reminders scheduled for this task session. */
    listPendingSelfReminders?(sessionId: string): Promise<readonly PendingSelfReminderFact[]>;
    /** Subscribes to cancelled/deleted self_reminder notifications so held reports recheck promptly. */
    onSelfReminderCancelled?(
      listener: (event: { readonly sessionId: string; readonly reminderIds: readonly string[] }) => void,
    ): () => void;
    /** True when the session still has an unanswered questionnaire, even if the last turn was interrupted. */
    hasPendingQuestion?(session: Pick<SessionRecord, 'sessionId' | 'agentName'>): Promise<boolean>;
    /** Blocking unanswered questionnaires held by a single asking session (e.g. async questions after turn end). */
    listBlockingQuestions?(
      session: Pick<SessionRecord, 'sessionId' | 'agentName'> & {
        readonly status: SessionRecord['status'] | 'finished';
      },
    ): Promise<
      readonly {
        readonly requestId: string;
        readonly detail?: string;
        readonly browserHandoffId?: string;
      }[]
    >;
    /** True when a specific permission or questionnaire request is still awaiting user action (excluding answered, dismissed, or skipped requests). */
    isAttentionRequestPending?(input: {
      readonly waitKind: 'approval' | 'answer';
      readonly requestId: string;
      readonly sessionId: string;
      readonly agentName: string;
    }): Promise<boolean>;
    /** True when the session's active lease is held by another live Runtime process. */
    isOwnedByOtherRuntime?(sessionId: string): Promise<boolean>;
    lastTurn(
      sessionId: string,
    ): Promise<{ turnId: string; state: AssignmentReportState; detail?: string } | undefined>;
    /** Durable safety withdrawal classification recorded on a finished Turn, if any. */
    turnSafetyWithdrawal?(
      sessionId: string,
      turnId: string,
    ): Promise<import('@mavis/harness').TurnSafetyWithdrawal | undefined>;
    /**
     * The Session's most recent admitted execution Turn (finished or still running,
     * excluding standalone context compactions), so report delivery can drop a pending
     * report superseded by a newer task round without treating `/compact` as resumption.
     */
    latestTurn?(sessionId: string): Promise<
      | {
          readonly turnId: string;
          readonly acceptedAtMs: number;
          readonly completedAtMs?: number;
        }
      | undefined
    >;
    messages(sessionId: string, turnId: string): Promise<readonly DisplayMessageRecord[]>;
    /**
     * Whether the user typed this turn's input directly in the task. Such a
     * round is reported as the user's and never reviewed; when it ends
     * normally the task closes as completed by the user.
     */
    startedByUser?(sessionId: string, turnId: string): Promise<boolean>;
  };
  readonly events: { subscribe(subscriber: { next(event: GlobalEvent): void }): () => void };
  /**
   * Bunny's inbox: a task report and a verdict wake are written there first and delivered by the
   * processors the report service registers (event-driven spec 2.12).
   */
  readonly inbox: AssignmentInbox;
  /**
   * Bunny's inbox for a wake whose writer waits for it: a closed task's finished background
   * tasks wake the main conversation through it (event-driven spec 2.1). Absent, the wake goes
   * straight in.
   */
  readonly inboxHand?: BunnyInboxHand;
  /**
   * The source a Session's Turn was recorded with, so a wake can tell which chat
   * that Turn answers in. Absent: a wake may join any running Turn.
   */
  readonly turnSources?: {
    resolveTurnSource(sessionId: string, turnId: string): Promise<MessageSourceRecord | undefined>;
  };
  readonly closedTaskWakeReceipts?: Pick<TurnSystemOwner['receipts'], 'findClientRequestBindings'>;
  readonly logger: { warn(fields: Record<string, unknown>, message: string): void };
  readonly nowMs: () => number;
  /**
   * Whether the async review gate is on. Absent, or answering false, nothing writes a task's
   * review link, the gate never holds anything and the automatic conclusion path is exactly
   * today's. Read through a function so the switch is read at the moment it is used.
   */
  readonly verdictGate?: () => boolean;
  /**
   * Whether a completed round's report carries the runtime's `<review-checks>` block: the review
   * tier and the typed completion checks' results. Unverified external deliveries skip default
   * closure without preventing an explicit decision. Absent or false: off.
   */
  readonly reviewChecks?: () => boolean;
  /** Computer Use grants for tasks. Absent where the host has no Computer Use: grants are refused. */
  readonly computerUseGrants?: AssignmentComputerUseGrantPorts;
  /** Pre-reviews the close note written for `closes_question_ids` before entering the `bunny.sqlite` transaction. */
  readonly reviewCloseQuestionsNote?: (note: string) => Promise<void>;
  /** Called inside the `openInSpace` `bunny.sqlite` transaction to close resolved `open_question` entries; returns the IDs actually closed. */
  readonly closeQuestionsInTx?: (
    tx: Parameters<
      NonNullable<
        NonNullable<Parameters<AssignmentTaskRepository['openInSpace']>[3]>['inTransaction']
      >
    >[0],
    input: {
      readonly questionIds: readonly string[];
      readonly taskSessionId: string;
      readonly taskTitle: string;
      readonly closeNote: string;
      readonly nowMs: number;
    },
  ) => readonly string[] | void;
  /** Best-effort compensation when initial turn submission fails after `openInSpace` already committed. */
  readonly reopenQuestionsOnFailedCreate?: (input: {
    readonly questionIds: readonly string[];
    readonly expectedCloseNote: string;
    readonly closedAtMs: number;
  }) => Promise<void> | void;
  /** Called once a completed task's review concludes cleanly so first-report state can advance. */
  readonly onReviewConcluded?: (input: {
    readonly sessionId: string;
    readonly coordinatorSessionId: string;
  }) => void;
  /** Coordinates 5h quota-reset auto-resume plans for local open Bunny tasks. */
  readonly quotaAutoResume?: AssignmentQuotaAutoResumePort;
}

export interface AssignmentQuotaAutoResumePort {
  waitForTurnAutoResumePlan(turn: {
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<boolean>;
  hasPendingAutoResumePlan(sessionId: string, turnId?: string): boolean;
  getPlan?(sessionId: string): QuotaAutoResumePlanFact | undefined;
  forgetSession?(sessionId: string): Promise<void> | void;
}

interface AssignmentComputerUseGrantPorts {
  /**
   * Saves a Computer Use selection for one task Session through the explicit-selection store and
   * its gates (`resolveComputerUseSelection` with `selection: true`: Settings on, account scope,
   * driver ready). Resolves false, leaving no selection behind, when that fails.
   */
  save(sessionId: string): Promise<boolean>;
  /**
   * IM grant: the sender at this address is the verified registration creator of the Bunny Bot it
   * wrote to (Feishu / WeChat creator proof). Absent: IM grants are refused.
   */
  verifyChannelSender?(channel: AssignmentOriginChannel): Promise<boolean>;
  /** Second confirmation, asked only where {@link COMPUTER_USE_GRANT_CONFIRMATION} requires it. */
  confirm?(input: {
    readonly grant: AssignmentComputerUseGrant;
    readonly title: string;
  }): Promise<boolean>;
  /** Tests only: replaces {@link COMPUTER_USE_GRANT_CONFIRMATION}. */
  confirmationRequired?(grant: AssignmentComputerUseGrant): boolean;
}

/**
 * What the report service needs from the assignment service for the async review path: a
 * review task's round ended, so its output becomes a verdict for the task it checks, or that
 * review will never report, so the gate of the task it checks is released.
 *
 * Both live on the assignment service, which owns the permission check, the revision count,
 * the serialized write and the wake, so the report service never writes verdict facts itself.
 */
export interface ReviewVerdictPort {
  /** A review task's round ended: its final reply becomes a verdict for the task it checks. */
  record(input: {
    readonly reviewTaskId: string;
    readonly text: string;
    readonly at: number;
  }): Promise<{ readonly applied: boolean; readonly claimed: boolean }>;
  /** That review will not report: release the gate of the task it checks, with the reason. */
  abandon(input: {
    readonly sessionId: string;
    readonly reviewTaskId: string;
    readonly reason: string;
    readonly at: number;
    /** The user stopped this review; Bunny does not re-check it on its own. */
    readonly stopped?: boolean;
  }): Promise<boolean>;
}
/** One read of the materialized task state (spec 9.6). */
export interface AssignmentStateRead {
  /** Unarchived tasks Bunny assigned, newest Session activity first. */
  readonly tasks: readonly AssignmentStatus[];
  /** The read took longer than the cap and returned the previous view. */
  readonly stale: boolean;
  /**
   * No full load has finished since startup: the view holds only the tasks
   * published since, and a task missing from it may still exist.
   */
  readonly partial?: boolean;
  /** When the returned view was current: the cutoff a handoff header states (spec 9.5). */
  readonly asOfMs: number;
}
/** One Bunny main-conversation Turn the delta block is assembled for. */
export interface AssignmentSnapshotContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly wakeReasons: readonly TurnWakeReason[];
  /** The starting input's origin: a report already describes its tasks. */
  readonly origin?: unknown;
  /** The user's own words in this Turn's input, for the recall precheck; empty otherwise. */
  readonly userText: string;
  /** Message IDs already in the request; the precheck never points to them. */
  readonly frontContextMessageIds: readonly string[];
  /** IDs of the message being sent; the precheck never points to it or anything after it. */
  readonly currentMessageIds?: readonly string[];
  /**
   * The emergency rebuild is in effect: a part that cannot be read is left out
   * on its own and the block says so (emergency rebuild spec 7.1, 7.2).
   */
  readonly skipUnreadable?: boolean;
}
export interface AssignmentSnapshotOptions {
  readonly sessions: Pick<SessionRepository, 'get' | 'getMany' | 'list'>;
  readonly tasks: Pick<AssignmentTaskRepository, 'get' | 'list'>;
  /** The materialized task state (spec 9.6). */
  readonly view: { read(): Promise<AssignmentStateRead> };
  /** What earlier delta blocks delivered; undefined means no baseline (spec 9.4). */
  readonly baseline: { read(sessionId: string): ReadonlyMap<string, string> | undefined };
  readonly previousTurnStartedAt: (
    sessionId: string,
    turnId: string,
  ) => Promise<number | undefined>;
  readonly nowMs: () => number;
  /**
   * Screens a task's raw background_only summary text; returns undefined when refused, or an
   * explicit `{ text, cacheable }` verdict so BYOK bypasses and degraded allows are never cached.
   */
  readonly reviewBackgroundSummary?: (input: {
    readonly sessionId: string;
    readonly taskSessionId: string;
    readonly summary: string;
  }) => Promise<
    | string
    | undefined
    | { readonly text: string | undefined; readonly cacheable: boolean }
  >;
  /**
   * How a time shows to the model; absent, as it is. A shadow host shifts it to the fork turn
   * (bunny-shadow shadowShownTime). Applied to 现在 and to both ends of every age shown, never to
   * the timestamps the task delta compares.
   */
  readonly shownTime?: (ms: number) => number;
  readonly worklines: Pick<
    import('../bunny/index.js').BunnyWorklineService,
    'list' | 'sessionSpace' | 'directory'
  > & {
    /** A space's context.md for the delta block's space lines (spec 9.2); absent, none. */
    readonly readContext?: (id: string) => {
      readonly goal: string;
      readonly summary: string;
      readonly revision: string;
    };
    readonly isDeletedSpace?: (id: string) => boolean;
    readonly isDeletedSpaceTask?: (sessionId: string) => boolean;
    readonly deletedSpaceIds?: () => ReadonlySet<string>;
    readonly deletedSpaceTaskIds?: (deletedSpaces?: ReadonlySet<string>) => ReadonlySet<string>;
  };
  readonly viewState?: () =>
    | { panelOpen: boolean; spaceId?: string; tab?: string; reportedAtMs: number }
    | undefined;
  readonly bunnyDir?: string;
  /** The working-state ledger's delta lines against the delivered ledger entries (spec 13). */
  readonly ledger?: (
    delivered: ReadonlyMap<string, string> | undefined,
    options?: {
      readonly fullBudgetTokens?: number;
      /** The handoff header opening the segment, which a full block does not repeat. */
      readonly handoff?: { readonly text: string; readonly atMs: number };
    },
  ) => {
    readonly lines: readonly string[];
    readonly delivered: ReadonlyMap<string, string>;
  };
  /**
   * The handoff header that opens the Session's current segment and when it was written;
   * undefined when the segment has none (spec 9.4).
   */
  readonly handoffHeader?: (
    sessionId: string,
  ) => Promise<{ readonly text: string; readonly atMs: number } | undefined>;
  /** Resolves `<mcode-state mode="full">` ledger token budget (`Math.max(2500, shares.ledger)`). */
  readonly resolveFullLedgerBudgetTokens?: (
    sessionId: string,
  ) => Promise<number | undefined> | number | undefined;
  /** Pointers to earlier user words the user's text may refer to (spec 15.7). */
  readonly precheck?: (input: {
    readonly sessionId: string;
    readonly userText: string;
    readonly frontContextMessageIds: readonly string[];
    readonly currentMessageIds?: readonly string[];
  }) => { readonly text: string; readonly trace?: unknown };
}

export interface AssignmentReportItem {
  readonly worklineId?: string;
  readonly sessionId: string;
  readonly title: string;
  readonly projectName: string;
  readonly state: AssignmentReportState;
  /** Who started the reported round: Bunny's own work, or the user typing in the task. */
  readonly initiator: 'assigner' | 'user';
  readonly detail?: string;
  /** Blocking wrap_up confirmation card passed write review alongside the round reply. */
  readonly wrapUp?: AssignmentWrapUp;
  /** A stopped round the user stopped themselves (`stoppedByUser`), not one cut off otherwise. */
  readonly stoppedByUser?: true;
}
export function isAssignmentOrigin(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return 'assignment' in value || 'assignmentReport' in value;
}

/**
 * One file or link a task delivered, in first-delivery order, with the role its latest
 * delivery declared.
 */
export interface AssignmentAsset {
  readonly path: string;
  readonly role?: DeliverAssetRole;
}

/** The artifacts a done closure records, split by role. */
export interface DeliveredArtifacts {
  readonly artifacts?: string[];
  /** In order; empty when the task delivered none. */
  readonly deliverables: string[];
  /** Everything else that is not working material (process), in order. */
  readonly evidence: string[];
  /** Bunny named the deliverables in its conclusion. */
  readonly deliverablesNamed?: true;
}

interface ArtifactWorkspace {
  readonly workspaceDir?: string;
  readonly executorRuntimeId?: string;
}

function taskArtifactKey(path: string, scope: ArtifactWorkspace): string {
  const prefix = scope.executorRuntimeId && `${scope.executorRuntimeId}:`;
  const value = prefix && path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : path;
  return workspaceAssetPathKey(value, scope.workspaceDir);
}

/** Keep first-delivery order and spelling, but prefer the last explicit role across aliases. */
export function taskArtifactsByKey(
  delivered: readonly AssignmentAsset[],
  scope: ArtifactWorkspace,
) {
  const files = new Map<string, AssignmentAsset>();
  for (const asset of delivered) {
    const key = taskArtifactKey(asset.path, scope);
    const previous = files.get(key);
    if (!previous) files.set(key, asset);
    else if (asset.role) files.set(key, { path: previous.path, role: asset.role });
  }
  return files;
}

function namedArtifactPaths(
  paths: string[],
  named: readonly string[],
  scope: ArtifactWorkspace,
): string[] {
  const indexed = new Map(paths.map((path) => [taskArtifactKey(path, scope), path]));
  const selected = new Map<string, string>();
  for (const entry of named) {
    const key = taskArtifactKey(entry, scope);
    const match = indexed.get(key);
    // Legacy calls without a workspace can match an absolute path only if it is unambiguous.
    if (match || scope.workspaceDir || scope.executorRuntimeId) {
      selected.set(key, match ?? entry);
      continue;
    }
    const candidates = paths.filter((path) => sameArtifactPath(path, entry));
    const path = candidates.length === 1 ? candidates[0]! : entry;
    selected.set(taskArtifactKey(path, scope), path);
  }
  return [...selected.values()];
}

/**
 * The files a task delivered over all its rounds, each path once, for the
 * completion of a task that closes as done. Paths stay as delivered: absolute,
 * or relative to the task's workspace.
 *
 * Deliverables are the ones Bunny named, when it named any (a list, even empty, replaces the
 * task's own declarations); otherwise the ones the task declared. Undeclared artifacts never
 * become deliverables; process material (code, logs, configuration) is in neither list.
 */
export async function deliveredArtifacts(
  assets: AssignmentOptions['assets'],
  sessionId: string,
  named?: readonly string[],
  scope: ArtifactWorkspace = {},
): Promise<DeliveredArtifacts> {
  const delivered = [...taskArtifactsByKey(await assets(sessionId), scope).values()];
  const paths = delivered.map((asset) => asset.path);
  const declared = new Map(delivered.map((asset) => [asset.path, asset.role]));
  const deliverables = named
    ? namedArtifactPaths(paths, named, scope)
    : paths.filter((path) => declared.get(path) === 'deliverable');
  const selected = new Set(deliverables.map((path) => taskArtifactKey(path, scope)));
  const evidence = paths.filter(
    (path) =>
      !selected.has(taskArtifactKey(path, scope)) &&
      resolveArtifactRole({
        path,
        ...(named ? { completion: { deliverables: [], namedByBunny: true } } : {}),
        ...(declared.get(path) ? { declared: declared.get(path) } : {}),
      }).role !== 'process',
  );
  const artifacts = [...new Set([...paths, ...deliverables])];
  return {
    ...(artifacts.length ? { artifacts } : {}),
    deliverables,
    evidence,
    ...(named ? { deliverablesNamed: true as const } : {}),
  };
}

/**
 * Only deliverables count, by the same rules the file lists resolve roles with
 * ({@link artifactRoleContextFor}). A task Bunny did not assign carries no roles, so every
 * file it delivered counts, as before roles existed.
 */
export async function deliverableCount(
  assets: AssignmentOptions['assets'],
  sessionId: string,
  assignment:
    | Pick<
        SessionAssignment,
        'assignerSessionId' | 'assignerAgentName' | 'completion' | 'executorRuntimeId'
      >
    | undefined,
  workspaceDir?: string,
): Promise<number> {
  const delivered = await assets(sessionId);
  if (!isAssignedByBunny(assignment)) return delivered.length;
  const context = await artifactRoleContextFor(assignment.completion, delivered, () =>
    assets(assignment.assignerSessionId),
  );
  const scope = { workspaceDir, executorRuntimeId: assignment.executorRuntimeId };
  const key = (path: string) => taskArtifactKey(path, scope);
  const recorded = context.completion?.deliverables?.map(key);
  if (context.completion?.namedByBunny) return new Set(recorded).size;
  const normalized = {
    ...context,
    ...(recorded ? { completion: { deliverables: recorded } } : {}),
    attachedByBunny: context.attachedByBunny.map(key),
  };
  const declared = taskArtifactsByKey(delivered, scope);
  const candidates = new Set([...declared.keys(), ...(recorded ?? [])]);
  return [...candidates].filter(
    (path) =>
      artifactRoleOf(normalized, { path, role: declared.get(path)?.role }).role === 'deliverable',
  ).length;
}

/** Bunny's conclusions for the tasks it summarizes, as the conclusion tool passes them. */
export interface AssignmentSummarizeInput {
  readonly callerSessionId: string;
  readonly items: readonly {
    readonly sessionId: string;
    readonly summary: string;
    readonly userAskedRecheck?: boolean;
    /** The deliverables Bunny named, in order. */
    readonly deliverables?: readonly string[];
  }[];
}

/** One conclusion Bunny recorded for a task it summarized. */
export interface AssignmentSummaryItem {
  readonly sessionId: string;
  readonly title: string;
  readonly summary: string;
  readonly revision: string;
  /** Deliverables recorded in this task's completion that will auto-show as cards. */
  readonly deliverables?: readonly string[];
  /** Warning when this round delivered files without any role and Bunny did not name deliverables. */
  readonly unlabeledWarning?: string;
}

/** The exact report one conclusion closes, and the conclusion itself. */
export interface AssignmentConclusion extends ArtifactWorkspace {
  readonly sessionId: string;
  readonly reportKey: string;
  readonly summary: string;
  /** Assignment generation validated before summary text review (`SessionAssignment.assignedAt`). */
  readonly assignedAt?: number;
  /** The task's deliverables Bunny named, in order. Absent leaves the task's declarations. */
  readonly deliverables?: readonly string[];
  /**
   * Only set on an explicit user request to re-check a stopped review or an unverified
   * external delivery. The conclusion remains identifiable as Bunny's own re-check.
   */
  readonly userAskedRecheck?: true;
}

/**
 * The space link a task is opened with.
 *
 * Every optional field is written only when it applies, so a task that was not queued, was not
 * dispatched by a known Turn or was not woken by a known trigger records none of them.
 */
export function spaceLinkOf(
  input: AssignmentCreateInput,
  spaceId: string,
  isProject: boolean,
  queuePosition: number | undefined,
): Parameters<AssignmentOptions['tasks']['openInSpace']>[3] {
  return {
    spaceId,
    ...(queuePosition === undefined ? {} : { queuePosition }),
    ...(input.callerTurnId ? { dispatchTurnId: input.callerTurnId } : {}),
    execLocation: isProject ? 'project' : 'space',
    ...(input.trigger ? { trigger: input.trigger } : {}),
  };
}

export class AssignmentCursorError extends Error {}
