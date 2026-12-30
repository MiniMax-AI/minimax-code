import type { RuntimeConversation } from '@mavis/conversation-contract';
import type {
  AskQuestionnaireMode,
  AskQuestionnaireModePayload,
  AskQuestionnaireReplyPayload,
  AskQuestionnaireRequest,
  AskQuestionnaireResponseMode,
  AskQuestionnaireState,
  AskUserToolInput,
  AskUserToolMode,
} from '@mavis/shared/questionnaire';

import type { LocalRuntimeConfig } from '../config/types.js';
import type { GlobalEventPublisher } from '../events/global-events.js';
import type { LocalMessageChannelContext } from '../conversation/input-contracts.js';
import type { LocalSessionRecord } from '../conversation/session-record.js';
import type { UserInputInbox } from '../conversation/user-input-inbox.js';
import type {
  QuestionnaireDismissReason,
  QuestionnaireRequestRecord,
  QuestionnaireRequestStore,
} from './questionnaire-contracts.js';
import type { QuestionnaireSyncWaitRegistry } from './questionnaire-sync-wait-registry.js';

/**
 * Initial visible async panel duration. The client owns its pausable timer.
 */
export const ASYNC_QUESTIONNAIRE_COUNTDOWN_SECONDS = 60;

/**
 * How long a Goal question waits (Goal mode with the `skip` policy) before the
 * runtime answers it with each question's recommended option. 60 s matches the
 * async panel countdown above and is shorter than the 5 min deadline of legacy
 * Goal questionnaires, so a Goal stops for at most one minute per question.
 */
export const GOAL_SKIP_AUTO_SELECT_MS = ASYNC_QUESTIONNAIRE_COUNTDOWN_SECONDS * 1_000;

/**
 * Goal auto-adoption scheduling. New legacy Goal rows are created without an
 * `expiresAt` deadline (auto-adopt cancelled), so `schedule` only ever fires
 * for pre-upgrade rows re-armed by startup recovery; creation-path callers
 * use `cancel` alone (superseding an older pending row).
 */
interface QuestionnaireAutoReplySchedulerPort {
  schedule(record: QuestionnaireRequestRecord): void;
  scheduleRetry(requestId: string, sessionId: string): void;
  cancel(requestId: string): void;
}

/**
 * The runtime owner of questionnaires attached to its own work (the
 * local-runtime-v2 Goal owner). This capability persists, validates, delivers
 * and injects every request; the owner answers only these questions, so its
 * policy lives with the owner rather than here.
 */
export interface QuestionnaireWorkOwner {
  /** Claim a new ask_user request for the owner's current work, or leave it ordinary. */
  claim(input: {
    readonly sessionId: string;
    readonly createdAt: number;
    readonly allowsAutoReply: boolean;
  }): Promise<QuestionnaireWorkClaim | undefined>;
  /** Whether a reply to an owned request is still for the owner's current work. */
  admitReply(record: QuestionnaireRequestRecord): Promise<QuestionnaireWorkReplyAdmission>;
  /** Evaluated inside the answer write of an automatic reply. */
  acceptsAutomaticAnswer(record: QuestionnaireRequestRecord): boolean;
  /** Timers for owned requests that answer themselves when they expire. */
  readonly autoReplies: QuestionnaireAutoReplySchedulerPort;
}

/**
 * The shared questionnaire operations a work owner drives for its own
 * requests: reading them, answering them automatically, re-injecting a saved
 * answer and retiring them.
 */
export interface OwnedQuestionnaireOperations {
  readonly primaryAgentName: string;
  get(requestId: string): Promise<QuestionnaireRequestRecord | null>;
  findLatestBySession(sessionId: string): Promise<QuestionnaireRequestRecord | null>;
  findLatestPendingBySession(sessionId: string): Promise<QuestionnaireRequestRecord | null>;
  findAllPendingForRecovery(): Promise<QuestionnaireRequestRecord[]>;
  findAnsweredPendingInject(): Promise<QuestionnaireRequestRecord[]>;
  delete(requestId: string): Promise<boolean>;
  hasSession(sessionId: string): Promise<boolean>;
  canStartAutoReply(sessionId: string): boolean;
  tryAcquireReplyInjection(requestId: string): (() => void) | undefined;
  /** Inject a reply already saved on the record; false asks the caller to retry. */
  injectPersistedReply(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
    failureEvent: string,
    automatic: boolean,
  ): Promise<boolean>;
  reply(input: ReplyQuestionnaireInput): Promise<ReplyQuestionnaireResult>;
  /** A reply rejected because the request is gone or already settled. */
  isSettledReplyError(error: unknown): boolean;
  /** Retire a request whose owner work is no longer current. */
  supersedeStale(record: QuestionnaireRequestRecord, currentOwnerId?: string): Promise<void>;
  /** Retire a request a newer request of the same session replaced. */
  supersedeReplaced(record: QuestionnaireRequestRecord, keepRequestId?: string): Promise<void>;
  emitBusEvent(type: string, payload: Record<string, unknown>): void;
}

export interface QuestionnaireWorkClaim {
  /** Owner fields stamped on the request. */
  readonly stamp: Pick<AskQuestionnaireRequest, 'purpose' | 'goalId' | 'expiresAt'>;
  /** Evaluated inside the insert transaction; false leaves questionnaire state untouched. */
  readonly stillOwns: () => boolean;
}

type QuestionnaireWorkReplyAdmission =
  | { readonly current: true }
  | { readonly current: false; readonly currentOwnerId?: string };

export type QuestionnaireOwnedAction =
  | { readonly kind: 'reply'; readonly reply: AskQuestionnaireReplyPayload }
  | { readonly kind: 'dismiss' };

export type QuestionnaireOwnedActionDecision =
  | { readonly kind: 'handled' }
  | { readonly kind: 'continue-generic'; readonly continuationIdentity?: string };

export interface QuestionnaireOwnedActionInput {
  readonly record: QuestionnaireRequestRecord;
  readonly action: QuestionnaireOwnedAction;
  readonly dispatch: boolean;
}

export interface QuestionnaireOwnedActionHandler {
  handles(record: QuestionnaireRequestRecord): boolean;
  /**
   * Owner precondition for a live reply, evaluated before the answer is
   * persisted. A throw leaves the request pending and surfaces to the caller.
   */
  validateReply?(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
  ): Promise<void>;
  route(input: QuestionnaireOwnedActionInput): Promise<QuestionnaireOwnedActionDecision>;
  afterConsumed?(input: QuestionnaireOwnedActionInput): Promise<void>;
}

interface QuestionnaireRequestAdmissionInput {
  readonly request: Readonly<AskQuestionnaireRequest>;
  readonly session: LocalSessionRecord;
  readonly browserHandoff?: {
    id: string;
    onBound(finish: () => Promise<void>): void;
  };
}

interface QuestionnaireRequestAdmissionRejection {
  readonly message: string;
  readonly status?: number;
  readonly code?: string;
}

/**
 * Read-only snapshot of the Session's active Turn, used to route a late
 * questionnaire answer: which Turn runs and, when that Turn was started from
 * IM, the chat its terminal reply goes to.
 *
 * Declared structurally here on purpose: it is the Channel System's
 * `ActiveTurnChannelProbe` narrowed to what answer routing reads, so the
 * Questionnaire service never imports the Channel System or the Turn System.
 */
export interface QuestionnaireActiveTurnSnapshot {
  readonly turnId: string;
  /** Absent when the active Turn was not started from an IM channel. */
  readonly channelContext?: {
    readonly platform: string;
    readonly clientName: string;
    readonly chatId: string;
    readonly threadId?: string;
  };
}

/** Resolves the Session's active Turn; `undefined` means the Session is idle. */
export type QuestionnaireActiveTurnProbe = (
  sessionId: string,
) => Promise<QuestionnaireActiveTurnSnapshot | undefined>;

/**
 * Optional owner policy evaluated after normalization and before any request is
 * persisted or delivered. `undefined` admits the request; a rejection is
 * mapped to the Questionnaire's stable local error contract.
 */
export type QuestionnaireRequestAdmission = (
  input: QuestionnaireRequestAdmissionInput,
) =>
  | QuestionnaireRequestAdmissionRejection
  | undefined
  | Promise<QuestionnaireRequestAdmissionRejection | undefined>;

/**
 * One committed v2 `questionnaire.state`, as the questionnaire service itself
 * just wrote it, together with the skip reason that write recorded.
 *
 * Runtime-internal: it never reaches a product front end. The public
 * `questionnaire.state` global event carries the state alone (see
 * `packages/shared/src/global-events/README.md` — a shared product event may
 * only carry fields a front end actually consumes), so the IM adapters read the
 * reason from here instead.
 *
 * State and reason travel in ONE notification on purpose: an IM surface must
 * never observe the state first and the reason later, which would leave a
 * window where an interrupted ask still looks answerable.
 */
export interface QuestionnaireStateNotification {
  /** The row exactly as this commit left it; no second read is needed. */
  readonly record: QuestionnaireRequestRecord;
  /** The same projection the public event carries, including `syncWaiting`. */
  readonly state: AskQuestionnaireState;
  /**
   * Why `state.dismissedAt` was written, when THIS commit wrote it. Absent
   * means this commit recorded no skip — never "a manual skip".
   */
  readonly dismissReason?: QuestionnaireDismissReason;
}

/**
 * Why an ask is being delivered: a freshly created row, or a pending row
 * replayed by startup recovery.
 *
 * Recovery must never re-ask a question the user already saw, so the IM
 * delivery layer treats the two differently: a `created` ask sends its message,
 * a `recovery` ask sends nothing and may only rebuild an answer entry.
 */
export type QuestionnaireAskDeliveryReason = 'created' | 'recovery';

export interface LocalQuestionnaireServiceDeps {
  store: QuestionnaireRequestStore;
  /** Optional: notify IM channel bridges when a questionnaire is answered or dismissed on desktop. */
  onQuestionnaireResolved?(requestId: string): void;
  /**
   * Where a coordinator's main conversation takes the user's answer before this service runs it
   * (event-driven spec 5). Read at each submission; absent, every answer takes the path it always
   * took.
   */
  userInputInbox?: () => UserInputInbox | undefined;
  nowMs: () => number;
  primaryAgentName: string;
  configGetter: () => LocalRuntimeConfig;
  getSessionById: (sessionId: string) => Promise<LocalSessionRecord | undefined>;
  conversation?: Pick<RuntimeConversation, 'ingress'>;
  emitBusEvent: (type: string, payload: Record<string, unknown>) => void;
  publishGlobalEvent?: GlobalEventPublisher;
  onQuestionnaireAsk?: (
    record: QuestionnaireRequestRecord,
    deliveryReason: QuestionnaireAskDeliveryReason,
  ) => void | Promise<void>;
  /**
   * Runtime-internal push half of the committed-state channel; see
   * {@link QuestionnaireStateNotification}. Called once per committed v2 state,
   * right after the public event is published, and never awaited.
   */
  emitQuestionnaireState?: (input: QuestionnaireStateNotification) => void;
  /**
   * Subscribe half of the same channel; returns the unsubscribe function. The
   * host owns the hub so both halves survive the per-call deps rebuild.
   */
  subscribeQuestionnaireState?: (
    handler: (input: QuestionnaireStateNotification) => void,
  ) => () => void;
  requestAdmission?: QuestionnaireRequestAdmission;
  /** Runtime UI locale used for generated questionnaire text. */
  resolveLocale?: () => string;
  /**
   * Turn-terminal hook (same wrapper `notifySessionTurnFinished` used by
   * send-stream). Called after a dismiss so the pending API/channel/cron
   * queue drains — without this hook a `dismiss()` leaves the session stuck in
   * the ask_user idle state. A reply owns a direct resume Turn whose terminal
   * release performs the wake; dismiss does not inject a Turn by design
   * ("close is silent"), so it must kick the drain fan-out itself. Optional so
   * pure-headless callers can leave it undefined.
   */
  notifySessionTurnFinished?: (sessionId: string, status: 'finished') => void;
  ownedActionHandler?: QuestionnaireOwnedActionHandler;
  onOwnedActionFailure?: (requestId: string) => void;
  workOwner?: QuestionnaireWorkOwner;
  /** Current Goal owner state, read-only and independent of legacy claim policy. */
  isGoalActive?: (sessionId: string) => Promise<boolean>;
  /** Whether the Session/Agent is a bundled coordinator main conversation whose ordinary ask_user forces async. */
  isCoordinatorAgent?: (
    agentName: string | undefined,
    sessionId?: string,
  ) => boolean | Promise<boolean>;
  canStartAutoReply?: (sessionId: string) => boolean;
  tryAcquireReplyInjection?: (requestId: string) => (() => void) | undefined;
  autoReplyScheduler?: QuestionnaireAutoReplySchedulerPort;
  /**
   * Decision v3 ask_user suppression probe: true while the session's active
   * Turn holds unconsumed user-producer steering. The ask_user tool adapter
   * consults it before creating a request; probe failures are treated as
   * false (fail-open — a broken probe must never swallow questions).
   */
  hasPendingUserSteering?: (sessionId: string) => Promise<boolean> | boolean;
  /**
   * AskUser v2 sync wait: true when user-authored input was queued for the
   * session at/after `sinceMs` (Desktop queues by default while a Turn runs).
   * Probe failures are logged and treated as false.
   */
  hasQueuedUserInputSince?: (sessionId: string, sinceMs: number) => Promise<boolean>;
  /**
   * AskUser v2 is enabled only in the Desktop (electron) runtime. CLI/TUI
   * runtimes keep creating legacy questionnaires; an IM-originated Turn inside
   * the Desktop runtime asks a v2 questionnaire like any other Turn.
   */
  responseModeEnabled?: boolean;
  /**
   * Host-level singleton shared by the ask_user tool and the reply/dismiss
   * routes. Service instances are created per call, so the wait table must
   * not live on them.
   */
  syncWaits?: QuestionnaireSyncWaitRegistry;
  /**
   * Host-level singleton like `syncWaits`: async v2 questionnaires the user
   * skipped or closed inside their countdown, request id -> countdown deadline
   * (Unix ms). The queue gate stops holding messages for them; entries past
   * their deadline are pruned on each write. Memory only, on purpose (a v2
   * dismiss writes nothing): a restart forgets it, and the held message then
   * waits out the rest of the countdown.
   */
  asyncCountdownReleases?: Map<string, number>;
  isOriginTurnRunning?: (sessionId: string, turnId: string) => boolean;
  /**
   * AskUser v2 late-answer routing: the Session's active Turn and the IM chat
   * it replies to. An answer to a questionnaire that came from IM joins that
   * Turn only when it replies to the same chat; a non-IM Turn, another chat or
   * thread, a missing probe or a failing probe all queue at the front instead
   * of guessing a target. Bound by the runtime once its Turn and Channel owners
   * exist, so long-lived deps must read it per call.
   */
  activeTurnChannelProbe?: QuestionnaireActiveTurnProbe;
  resolveRequestAttribution?: (
    sessionId: string,
  ) => { readonly taskSessionId?: string; readonly bunnyMainSessionId?: string } | undefined;
  /**
   * Put the already approved text of the assistant message a sync question blocks on into
   * display history before the question can be read. The complete `agent_message` only
   * arrives once the last tool ends, so a client that reloads while the question waits
   * would otherwise see the question without the text it asks about. Best-effort: a failure
   * never decides whether the question is created.
   */
  prewritePendingAssistantDisplay?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly toolCallId: string;
  }) => Promise<void>;
}

/** An async v2 questionnaire's countdown that a queued user message waits for. */
export interface AsyncCountdownQueueHold {
  readonly requestId: string;
  /** Unix ms: `createdAt + countdownSeconds * 1000`. */
  readonly deadlineAt: number;
}

export interface BeginQuestionnaireInput {
  toolInput: AskUserToolInput;
  onBrowserHandoffBound?: (finish: () => Promise<void>) => void;
  agentName?: string;
  sessionId: string;
  messageId?: string;
  callId?: string;
  runId?: string;
  originChannelContext?: LocalMessageChannelContext;
  /**
   * Set only by the Desktop ask_user adapter after applying the user policy.
   * Present = create a v2 questionnaire with this fixed mode; absent = legacy.
   */
  responseMode?: AskQuestionnaireResponseMode;
  /**
   * Set to true only by the Desktop ask_user adapter, and only for a Goal
   * question (Goal + `skip`). A question without a recommended option gets its
   * first option marked recommended, so the option the UI highlights is the
   * one selected if the user does not answer in time. Applies to v2
   * questionnaires only (`responseMode` set).
   */
  fillRecommendation?: boolean;
  /**
   * Set only by the Desktop ask_user adapter for a Goal question (Goal +
   * `skip`, always sync): the row gets `expiresAt = createdAt + this`, the
   * deadline at which the waiting ask_user call answers with the recommended
   * options. Clients only display it. Never sets `purpose`, so no legacy Goal
   * auto-reply path reads it.
   */
  autoSelectAfterMs?: number;
}

type OwnedQuestionnaireMode = Exclude<AskQuestionnaireMode, AskUserToolMode>;

export interface BeginOwnedQuestionnaireInput extends BeginQuestionnaireInput {
  mode: OwnedQuestionnaireMode;
  modePayload?: AskQuestionnaireModePayload;
}
export interface BeginQuestionnaireResult {
  requestId: string;
  schemaVersion: 2;
  stepCount: number;
  record: QuestionnaireRequestRecord;
}

export interface ReplyQuestionnaireInput {
  readonly fromLocalDesktop?: boolean;
  agentName: string;
  requestId: string;
  reply: AskQuestionnaireReplyPayload;
  /**
   * Internal runtime source. `auto` = the runtime answered after a timeout
   * (legacy Goal auto-reply, or a v2 Goal question nobody answered in 60 s);
   * DesktopService callers use the default user source.
   */
  source?: 'user' | 'auto';
  /** True when the reply request arrived through the Remote Control bridge. */
  remoteControl?: boolean;
}

export interface ReplyQuestionnaireResult {
  ok: true;
  requestId: string;
  sessionId: string;
  agentName?: string;
  answeredAt: number;
  injected: boolean;
  /** v2 questionnaires only: the state after this reply. */
  state?: AskQuestionnaireState;
}

export interface DismissQuestionnaireInput {
  readonly fromLocalDesktop?: boolean;
  agentName: string;
  requestId: string;
}

export interface DismissQuestionnaireResult {
  ok: true;
  requestId: string;
  sessionId: string;
  agentName?: string;
  dismissedAt: number;
}

export interface QuestionnaireRecoveryStats {
  expired: number;
  reinjected: number;
  reemitted: number;
}
