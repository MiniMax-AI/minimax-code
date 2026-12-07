import type { ConversationModelSelection, RuntimeConversation } from '@mavis/conversation-contract';
import type { AssignmentReportState } from '@mavis/shared/bunny-task-report';
import {
  type DeliverAssetRole,
  resolveArtifactRole,
  sameArtifactPath,
} from '@mavis/shared/asset-markup';
import type { TurnWakeReason } from '../turn-system/index.js';
import type { WriteReviewGate } from '../write-review/index.js';
import type { GlobalEvent } from '@mavis/shared/global-events';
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
export interface AssignmentStallSignal {
  readonly sessionId: string;
  readonly turnId: string;
  readonly key: string;
  readonly detail: string;
}
export interface AssignmentCreateInput {
  readonly callerSessionId: string;
  readonly project?: string;
  /**
   * Whether a project task gets a worktree of its own. Omitted means no: the task runs in
   * the project directory itself, and only an explicit `true` makes a worktree. Enforced in
   * assignment.service.ts (`input.worktree === true`).
   */
  readonly worktree?: boolean;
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
  readonly reportBack?: boolean;
  readonly requestId?: string;
  readonly space?: string;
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
export interface AssignmentStatus {
  /** The running round made no progress for long or keeps failing the same way (R5.5). */
  readonly stalled?: true;
  /** Why it is stalled, written for the user; set with `stalled`. */
  readonly stallReason?: string;
  readonly activity?: AssignmentActivity;
  readonly session: SessionRecord;
  /** The task graph's projection of this Session's current assignment. */
  readonly assignment?: SessionAssignment;
  readonly state: AssignmentState;
  readonly pendingPermissionCount: number;
  readonly pendingQuestionCount: number;
  readonly waitingDetail?: string;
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

/**
 * The write review of each field a task stores, each under its own review scene whichever entry
 * writes it: a dispatch's title, goal, done-when criteria and quoted user words; a conclusion's
 * summary; a cancel reason; a task's reply and the summary taken from it (read back in a report,
 * a read of the task or a review task's first message); a reviewer's verdict.
 */
export interface AssignmentWriteReviews {
  readonly taskTitle: WriteReviewGate;
  readonly taskGoal: WriteReviewGate;
  readonly doneWhen: WriteReviewGate;
  readonly userWords: WriteReviewGate;
  readonly summary: WriteReviewGate;
  readonly cancelReason: WriteReviewGate;
  readonly report: WriteReviewGate;
  readonly verdict: WriteReviewGate;
}

/** Which task field a text is reviewed as. */
export type AssignmentWriteSource = keyof AssignmentWriteReviews;

export interface AssignmentOptions {
  /** Session identity and status only; delegation state lives in `tasks`. */
  readonly sessions: Pick<SessionRepository, 'get' | 'list' | 'update'>;
  readonly tasks: AssignmentTaskRepository & Pick<AssignmentTaskIndex, 'assignerOf'>;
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
  >;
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
    status(session: SessionRecord): Promise<Omit<AssignmentStatus, 'session' | 'projectName'>>;
    /**
     * Whether the task still has a background task of its own running (a background bash
     * or subagent). Absent where the runtime has no background tasks.
     */
    hasRunningBackgroundTask?(sessionId: string): Promise<boolean>;
    lastTurn(
      sessionId: string,
    ): Promise<{ turnId: string; state: AssignmentReportState } | undefined>;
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
   * The source a Session's Turn was recorded with, so a wake can tell which chat
   * that Turn answers in. Absent: a wake may join any running Turn.
   */
  readonly turnSources?: {
    resolveTurnSource(sessionId: string, turnId: string): Promise<MessageSourceRecord | undefined>;
  };
  readonly closedTaskWakeReceipts?: {
    findClientRequestBindings(input: {
      readonly sessionId: string;
      readonly clientRequestIds: readonly string[];
      readonly clientRequestIdPrefix?: string;
    }): Promise<readonly { readonly clientRequestId: string }[]>;
  };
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
   * tier and the typed completion checks' results (see review-checks/). It only informs Bunny's
   * review and never refuses a conclusion. Absent or false: off.
   */
  readonly reviewChecks?: () => boolean;
  /** Computer Use grants for tasks. Absent where the host has no Computer Use: grants are refused. */
  readonly computerUseGrants?: AssignmentComputerUseGrantPorts;
  /** Called once a completed task's review concludes cleanly so first-report state can advance. */
  readonly onReviewConcluded?: (input: {
    readonly sessionId: string;
    readonly coordinatorSessionId: string;
  }) => void;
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
  };
  readonly viewState?: () =>
    | { panelOpen: boolean; spaceId?: string; tab?: string; reportedAtMs: number }
    | undefined;
  readonly bunnyDir?: string;
  /** The working-state ledger's delta lines against the delivered ledger entries (spec 13). */
  readonly ledger?: (delivered: ReadonlyMap<string, string> | undefined) => {
    readonly lines: readonly string[];
    readonly delivered: ReadonlyMap<string, string>;
  };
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
): Promise<DeliveredArtifacts> {
  const delivered = await assets(sessionId);
  const paths = [...new Set(delivered.map((asset) => asset.path))];
  const declared = new Map(delivered.map((asset) => [asset.path, asset.role]));
  const deliverables = named
    ? [
        ...new Set(
          named.map((entry) => paths.find((path) => sameArtifactPath(path, entry)) ?? entry),
        ),
      ]
    : paths.filter((path) => declared.get(path) === 'deliverable');
  const evidence = paths.filter(
    (path) =>
      !deliverables.includes(path) &&
      resolveArtifactRole({
        path,
        ...(named ? { completion: { deliverables, namedByBunny: true } } : {}),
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
    | Pick<SessionAssignment, 'assignerSessionId' | 'assignerAgentName' | 'completion'>
    | undefined,
): Promise<number> {
  const delivered = await assets(sessionId);
  if (!isAssignedByBunny(assignment)) return delivered.length;
  const context = await artifactRoleContextFor(assignment.completion, delivered, () =>
    assets(assignment.assignerSessionId),
  );
  const declared = new Map(delivered.map((asset) => [asset.path, asset.role]));
  const candidates = [
    ...new Set([...declared.keys(), ...(context.completion?.deliverables ?? [])]),
  ];
  return candidates.filter(
    (path, index) =>
      !candidates.slice(0, index).some((earlier) => sameArtifactPath(earlier, path)) &&
      artifactRoleOf(context, { path, ...(declared.get(path) ? { role: declared.get(path) } : {}) })
        .role === 'deliverable',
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
}

/** The exact report one conclusion closes, and the conclusion itself. */
export interface AssignmentConclusion {
  readonly sessionId: string;
  readonly reportKey: string;
  readonly summary: string;
  /** The task's deliverables Bunny named, in order. Absent leaves the task's declarations. */
  readonly deliverables?: readonly string[];
  /**
   * The user asked for this task to be re-checked after they stopped its review.
   *
   * Only ever set from an explicit statement on the conclusion tool, never inferred: a review
   * the user stopped is theirs to restart, so the difference between "the user asked" and
   * "Bunny decided to" has to be something the caller states rather than something the runtime
   * guesses. It opens exactly one door — concluding a task whose stopped review Bunny would
   * otherwise be refused for — and the closure it writes records `reReviewed`, so a
   * conclusion that went through it stays visible as Bunny's own reading.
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
