/**
 * Mini App Agent API contracts.
 *
 * A Mini App (Node process or page) hands text to an agent session owned by the Host and
 * receives progress events plus the final assistant reply. Sessions are hidden
 * `conversation` records tagged with the originating plugin; they never appear in
 * user-facing lists. Permission prompts and questionnaires go to the run's listener.
 */
import type {
  AskQuestionnaireMode,
  AskQuestionnaireReplyAnswer,
  AskQuestionnaireRequest,
} from '@mavis/shared/questionnaire';
import type {
  MiniAppAgentObservedEvent,
  MiniAppAgentObserveTarget,
  MiniAppAgentRunEvent,
  MiniAppAgentSessionDetail,
  MiniAppAgentSessions,
  MiniAppAgentSessionSummary,
  MiniAppSessionRunEvent,
  MiniAppSessionRunInput,
  MiniAppSessionRunResult,
} from '@mavis/shared/miniapp-surface';
import type { MiniAppAgentPolicy } from '../contracts.js';
import type { MiniAppGrants } from '../grant/index.js';

export type {
  MiniAppAgentObservedEvent,
  MiniAppAgentObserveTarget,
  MiniAppAgentRunEvent,
  MiniAppAgentSessionDetail,
  MiniAppAgentSessions,
  MiniAppAgentSessionSummary,
  MiniAppSessionRunEvent,
  MiniAppSessionRunInput,
  MiniAppSessionRunResult,
};

/** Runs of one plugin at once when its manifest omits `agentConcurrency`; matches subagents. */
export const MINIAPP_AGENT_DEFAULT_CONCURRENCY = 4;

/** Largest manifest `agentConcurrency`. */
export const MINIAPP_AGENT_MAX_CONCURRENCY = 32;

/**
 * `run` / `answer` calls that may wait, in FIFO order, for one of the plugin's run slots:
 * this many times its concurrency.
 */
export const MINIAPP_AGENT_QUEUE_FACTOR = 4;

/**
 * Turns one plugin may start per sliding window, charged when a run slot is taken: the floor of a
 * limit that grows with `agentConcurrency` (`MINIAPP_AGENT_RATE_PER_SLOT` per slot, so a full
 * queue can always drain within one window). Counted per plugin, so a process generation change
 * does not reset it.
 */
export const MINIAPP_AGENT_MAX_STARTS_PER_MINUTE = 12;
export const MINIAPP_AGENT_RATE_PER_SLOT = 1 + MINIAPP_AGENT_QUEUE_FACTOR;
export const MINIAPP_AGENT_RATE_WINDOW_MS = 60_000;
/** Concurrent `observe` subscriptions one plugin may hold; separate from the run slots. */
export const MINIAPP_AGENT_MAX_OBSERVERS_PER_PLUGIN = 4;
/** Most recently updated user sessions `sessions.list` returns. */
export const MINIAPP_AGENT_SESSION_LIST_LIMIT = 50;

/** Session purpose label only; Mini App sessions resolve their prompt surface like any other. */
export const MINIAPP_AGENT_PURPOSE_PREFIX = 'miniapp:';

/** Agent for new Mini App sessions without a host chat session (`PRIMARY_AGENT_NAME`). */
export const MINIAPP_AGENT_NAME = 'mavis';

export interface MiniAppAgentCaller {
  readonly pluginId: string;
  /** `processGeneration` for the Node path, tab `runId` (same value) for the page path. */
  readonly processGeneration: string;
  readonly source: 'process' | 'page';
  /**
   * The chat session whose side panel opened the Mini App; resolved by Main from the tab,
   * never from page content. Absent on the Node path.
   */
  readonly hostSessionId?: string;
}

export interface MiniAppAgentRunInput {
  readonly text: string;
  /** Continue an existing session owned by the same plugin; omit to create one. */
  readonly sessionId?: string;
  /**
   * Switch the session to this model before the turn, like picking one in the composer; the
   * session keeps it for later turns. Omit to run on the session's current model.
   */
  readonly model?: MiniAppAgentModelSelection;
  /** Only when creating a session (no `sessionId`); the session keeps its agent. */
  readonly agent?: string;
  /**
   * What to do when `sessionId` is busy (running a turn, compacting, or with messages queued
   * ahead); omit to be rejected with `BUSY` (`session_busy`) before the text reaches any turn.
   * Only with `sessionId`.
   */
  readonly whenBusy?: MiniAppAgentWhenBusy;
}

/**
 * The Desktop composer's two follow-up behaviours while a turn runs. `queue`: wait in the
 * session queue and run as the next turn. `steer`: hand the text to the running turn, which
 * reads it at its next input point; if that turn answers before reading it, the text runs as
 * the next turn instead.
 */
export type MiniAppAgentWhenBusy = 'queue' | 'steer';

export function isMiniAppAgentWhenBusy(value: unknown): value is MiniAppAgentWhenBusy {
  return value === 'queue' || value === 'steer';
}

/**
 * How this call's text ended. `finished` / `error` / `aborted`: it opened its own turn, which
 * ended so. `steered`: it joined a turn that was already running (`turnId`); that turn's own
 * caller gets its reply.
 */
type MiniAppAgentRunStatus = 'finished' | 'error' | 'aborted' | 'steered';

/** What a Mini App sends and receives for a model; the composer's selection minus provider internals. */
export interface MiniAppAgentModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly thinking?: { readonly effort: string };
}

/** One enabled model of the runtime catalog, as the composer's picker lists it. */
interface MiniAppAgentModelOption {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName: string;
  readonly variants?: readonly string[];
  readonly thinking?: { readonly efforts: readonly string[]; readonly default?: string };
}

export interface MiniAppAgentModels {
  readonly models: readonly MiniAppAgentModelOption[];
  /** What a session without a host chat model is created with. */
  readonly default: MiniAppAgentModelSelection;
  /** Page callers only: the host chat's current model (its default when the chat has none). */
  readonly host?: MiniAppAgentModelSelection;
}

interface MiniAppAgentAgentOption {
  /** The agent's canonical name; what `agent` takes. */
  readonly name: string;
  readonly displayName: string;
  /** The default agent (`mavis`). */
  readonly primary: boolean;
}

export interface MiniAppAgentAgents {
  readonly agents: readonly MiniAppAgentAgentOption[];
}

export interface MiniAppAgentRunResult {
  readonly sessionId: string;
  /**
   * Absent when no turn ran: an `answer` the runtime accepted without starting a continuation.
   * With `steered`, the running turn the text joined.
   */
  readonly turnId?: string;
  /** The model the turn was dispatched with; absent when no turn ran or the text was steered. */
  readonly model?: MiniAppAgentModelSelection;
  readonly status: MiniAppAgentRunStatus;
  /** Final assistant reply text; absent when the turn produced none or did not finish. */
  readonly text?: string;
  readonly error?: { readonly code: string; readonly message: string };
  /** Set when the turn ended waiting on a questionnaire; continue with `answer`. */
  readonly pendingQuestion?: {
    readonly requestId: string;
    readonly mode: AskQuestionnaireMode;
    readonly request: AskQuestionnaireRequest;
  };
}

export type MiniAppAgentPermissionDecision = 'allowOnce' | 'deny';

export interface MiniAppAgentReplyInput {
  readonly sessionId: string;
  readonly requestId: string;
  readonly decision: MiniAppAgentPermissionDecision;
}

export interface MiniAppAgentAnswerInput {
  readonly sessionId: string;
  readonly requestId: string;
  readonly answers: readonly AskQuestionnaireReplyAnswer[];
  /** Same as `MiniAppAgentRunInput.model`, applied before the continuation turn. */
  readonly model?: MiniAppAgentModelSelection;
}

export interface MiniAppAgentRunOptions {
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
}

export interface MiniAppSessionRunOptions {
  /** An explicit cancel: stops the call, and a turn it opened. */
  readonly signal?: AbortSignal;
  /**
   * The caller went away (page closed, connector retired). Work not yet in a turn is withdrawn;
   * a turn already running in the user's session keeps running, holding its run slot.
   */
  readonly detachSignal?: AbortSignal;
  readonly onEvent?: (event: MiniAppSessionRunEvent) => void;
}

/** A turn of a user's session that holds a detached `session.run` call's slot until it ends. */
export interface MiniAppHostTurn {
  readonly turnId: string;
  /** Settles once the turn ended, however it ended. */
  readonly completion: Promise<unknown>;
  /**
   * Stops the turn when the user switches `session:run` off; present for a turn the call opened,
   * absent for an already-running turn a pending steer was handed to.
   */
  readonly abort?: () => Promise<void>;
}

export interface MiniAppAgentObserveOptions {
  readonly signal?: AbortSignal;
  readonly onEvent: (event: MiniAppAgentObservedEvent) => void;
}

export const MINIAPP_AGENT_ERROR_CODES = [
  'NOT_PERMITTED',
  'PERMISSION_DENIED',
  'BUSY',
  'SESSION_NOT_FOUND',
  'INVALID_ARGUMENTS',
  'AGENT_UNAVAILABLE',
  'REQUEST_CANCELLED',
  'AGENT_OUTCOME_UNKNOWN',
  'REQUEST_NOT_FOUND',
  'APPROVAL_REQUIRED',
] as const;

export type MiniAppAgentErrorCode = (typeof MINIAPP_AGENT_ERROR_CODES)[number];

/**
 * Why a call is `BUSY`: for `run` / `answer`, its session is already running, the plugin's wait
 * queue is full (`MINIAPP_AGENT_QUEUE_FACTOR` × its concurrency) or its per-minute start cap
 * was hit; for `observe`, the plugin already holds `MINIAPP_AGENT_MAX_OBSERVERS_PER_PLUGIN`.
 */
export type MiniAppAgentBusyReason =
  | 'session_busy'
  | 'queue_full'
  | 'rate_limited'
  | 'observer_limit';

export function isMiniAppAgentBusyReason(value: unknown): value is MiniAppAgentBusyReason {
  return (
    value === 'session_busy' ||
    value === 'queue_full' ||
    value === 'rate_limited' ||
    value === 'observer_limit'
  );
}

export class MiniAppAgentError extends Error {
  override readonly name = 'MiniAppAgentError';
  readonly code: MiniAppAgentErrorCode;
  readonly retryable: boolean;
  /** Set on every `BUSY`; absent (not an own property) otherwise. */
  declare readonly reason?: MiniAppAgentBusyReason;

  constructor(
    code: MiniAppAgentErrorCode,
    message: string,
    retryable = false,
    reason?: MiniAppAgentBusyReason,
  ) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    if (reason !== undefined) this.reason = reason;
  }
}

/** Active Mini App process that may call the Agent; registered by the Host IPC session. */
export interface MiniAppAgentArena {
  readonly pluginId: string;
  readonly processGeneration: string;
  readonly policy: MiniAppAgentPolicy;
}

/**
 * Host-side entry shared by the Node IPC path and the page bridge. Enforces
 * manifest policy, per-plugin concurrency, session ownership and audit.
 */
export interface MiniAppAgentGateway {
  /**
   * Register on activate, call the returned release on retire/exit. Release aborts
   * every in-flight `run` / `answer` of that arena and cancels (`REQUEST_CANCELLED`) every queued
   * call; an in-flight `sessionRun` is detached, so a turn already running in the user's session
   * keeps running (and keeps its slot). Re-registering the same pluginId replaces the previous
   * generation (cutover) and releases it; the plugin's run slots carry over.
   */
  registerArena(arena: MiniAppAgentArena): () => void;
  /**
   * Rejects with NOT_PERMITTED when no arena is registered for the plugin or its policy lacks
   * `agent.run`, with PERMISSION_DENIED when the user switched `agent:run` off, and with
   * retryable AGENT_UNAVAILABLE when `caller` is of an older generation.
   * With every run slot taken the call waits in the plugin's FIFO (`run.queued`) until one
   * frees; it rejects with retryable BUSY when its session is running a turn (whoever started
   * it), compacting, or has messages queued ahead (`session_busy`, unless `whenBusy` is set; the
   * text reached no turn) or the queue is full (`queue_full`), and with REQUEST_CANCELLED
   * when aborted while waiting. Calls with `whenBusy` on a session that already holds a slot
   * share it instead of taking another.
   */
  run(
    caller: MiniAppAgentCaller,
    input: MiniAppAgentRunInput,
    options?: MiniAppAgentRunOptions,
  ): Promise<MiniAppAgentRunResult>;
  /** The enabled models a run may switch to, the default one and, for a page, the host chat's. */
  models(caller: MiniAppAgentCaller): Promise<MiniAppAgentModels>;
  /** The agents a new session may be created for. */
  agents(caller: MiniAppAgentCaller): Promise<MiniAppAgentAgents>;
  /**
   * Creates a session bound like a first `run` would (agent, directory, model snapshot) without
   * running a turn. Takes no run slot. INVALID_ARGUMENTS when `agent` is not one of `agents()`.
   */
  create(
    caller: MiniAppAgentCaller,
    input?: { readonly agent?: string },
    /** `onDispatch`: told once the call passed admission and starts creating the session. */
    options?: { readonly onDispatch?: () => void },
  ): Promise<{ readonly sessionId: string }>;
  /**
   * Decide a pending permission request of a session this plugin owns. Only
   * `allowOnce` / `deny`: a Mini App never writes the user's global permission rules.
   * Rejects with REQUEST_NOT_FOUND when the request is unknown or already settled.
   */
  reply(caller: MiniAppAgentCaller, input: MiniAppAgentReplyInput): Promise<void>;
  /**
   * Answer the questionnaire a turn paused on. The answer starts the continuation
   * turn, which is observed exactly like `run` (same options, same result shape).
   * Rejects with AGENT_OUTCOME_UNKNOWN when the answer was recorded but the
   * continuation turn was not observed in time.
   */
  answer(
    caller: MiniAppAgentCaller,
    input: MiniAppAgentAnswerInput,
    options?: MiniAppAgentRunOptions,
  ): Promise<MiniAppAgentRunResult>;
  /**
   * Confirms that `sessionId` may be shown in the side panel of the chat the Mini App
   * is open in now: the session belongs to the caller's plugin (whichever chat created
   * it). Only page callers (those with `hostSessionId`) can open a panel.
   * Rejects with SESSION_NOT_FOUND otherwise. Showing the tab is the Host UI's job.
   */
  open(
    caller: MiniAppAgentCaller,
    input: { readonly sessionId: string },
  ): Promise<{ readonly sessionId: string; readonly hostSessionId: string }>;
  /**
   * Host-only, in memory: the host chat's side panel now shows this session, so a
   * user can answer its asks there. Called by the Host after its UI accepted the
   * open request (not on `open`, which only checks ownership). Idempotent.
   */
  panelOpened(input: { readonly sessionId: string; readonly hostSessionId: string }): void;
  /**
   * Host-only, in memory: the tab in `hostSessionId`'s side panel was closed. The session
   * stops counting as answerable only when no chat shows it any more. Idempotent.
   */
  panelClosed(input: { readonly sessionId: string; readonly hostSessionId: string }): void;
  /**
   * Subscribes to Agent progress until `signal` aborts, the session is deleted, the arena is
   * released or the user switches `session:read` off; then resolves. `{ all: true }`:
   * `turn.started` / `message.committed` / `turn.finished` of every visible root user session,
   * with its `title` (needs `session.read`). `{ sessionId }`: the session's turns in full, except
   * asks (`permission.requested` / `question.requested` go only to the run that registered
   * `onEvent`). The Mini App's own session needs `agent.run` or `session.read`; any other
   * needs `session.read` and must be a visible root session. An observer never counts as
   * someone who can answer an ask. INVALID_ARGUMENTS unless exactly one target is given.
   */
  observe(
    caller: MiniAppAgentCaller,
    target: MiniAppAgentObserveTarget,
    options: MiniAppAgentObserveOptions,
  ): Promise<void>;
  /** The most recently updated visible root user sessions; needs `session.read`. */
  sessions(caller: MiniAppAgentCaller): Promise<MiniAppAgentSessions>;
  /**
   * Same access rule as `observe({ sessionId })`. A page caller may omit `sessionId` for its host
   * chat session (read under the same rule); undefined when the tab is in no chat. The Node path
   * serves every tab, so it has no such session: INVALID_ARGUMENTS without `sessionId`.
   */
  session(
    caller: MiniAppAgentCaller,
    input?: { readonly sessionId?: string },
  ): Promise<MiniAppAgentSessionDetail | undefined>;
  /**
   * Continues one of the user's visible, unarchived root sessions with `text`, on the session's
   * own agent, model and workspace. Needs `session.run` (switch `session:run`), independent of
   * `agent.run`; shares the plugin's run slots, FIFO and start cap with `run`. A page may omit
   * `sessionId` for the chat it is open in (INVALID_ARGUMENTS outside one). SESSION_NOT_FOUND
   * for any other session. Asks of the turn stay with the Host UI: no `permission.requested`,
   * `question.requested` or `pendingQuestion`. `detachSignal` ends the call without stopping a
   * turn already running; that turn keeps its slot until it ends.
   */
  sessionRun(
    caller: MiniAppAgentCaller,
    input: MiniAppSessionRunInput,
    options?: MiniAppSessionRunOptions,
  ): Promise<MiniAppSessionRunResult>;
}

/**
 * What the permission gate already knows about the asking session from the turn's
 * trusted `SessionRecord`. Lets the router skip the storage walk for an ordinary
 * root session or a SideChat (neither flag) and for a Mini App root (`miniApp`);
 * only a delegated child (`parentSessionId` set) or a caller that passes no
 * lineage still needs its root resolved.
 */
export interface MiniAppSessionLineage {
  /** The session itself carries `miniAppOrigin`, i.e. it is a Mini App root. */
  readonly miniApp: boolean;
  readonly parentSessionId?: string | null;
}

/**
 * Consulted by the permission gate before it waits on an approval. The ask is
 * denied (with a reason the model can act on) only when nobody can answer it:
 * the Mini App run that owns the root session registered no event listener and
 * the Host has not reported the session open in a chat side panel. Where the
 * session was created (`hostSessionId`) is not evidence that anyone is watching.
 */
export interface MiniAppApprovalRouter {
  shouldDenyApproval(sessionId: string, lineage?: MiniAppSessionLineage): Promise<boolean>;
}

export interface MiniAppPermissionAsk {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly requestId: string;
  readonly toolName: string;
  readonly toolInput?: string;
  readonly reason: string;
}

/** Session-system glue bound after turn/session owners exist (cron `runtime-session-ports` precedent). */
export interface MiniAppAgentSessionPorts {
  createSession(input: {
    readonly pluginId: string;
    readonly agentName: string;
    readonly workspaceDir: string;
    /** True for the plugin directory; a host chat's project directory is used as it is. */
    readonly createDir: boolean;
    /** Recorded in `miniAppOrigin.hostSessionId`; absent on the Node path. */
    readonly hostSessionId?: string;
    /** Resolved at creation; the session record keeps it as its model. */
    readonly model: MiniAppAgentModelSelection;
    /** Only with the runtime default model (see `defaultSessionModel`); written as the record's limit. */
    readonly contextWindow?: number;
  }): Promise<{ readonly sessionId: string }>;
  /**
   * The runtime default model as a new session snapshots it: the selection (the global variant /
   * thinking applied, `variant: ''` meaning thinking off) plus the global context window, which
   * is not part of the public selection.
   */
  defaultSessionModel(): Promise<{
    readonly selection: MiniAppAgentModelSelection;
    readonly contextWindow?: number;
  }>;
  /**
   * Validates like the composer does (`resolveRequestedSessionModel`); `undefined` resolves the
   * runtime default. INVALID_ARGUMENTS when the user cannot use it.
   */
  resolveModel(requested?: MiniAppAgentModelSelection): Promise<MiniAppAgentModelSelection>;
  /** Enabled models of the runtime catalog. */
  listModels(): Promise<readonly MiniAppAgentModelOption[]>;
  /** `AgentApplication.list({ includeAliases: false })` projected; aliases collapsed on canonicalViewName. */
  listAgents(): Promise<readonly MiniAppAgentAgentOption[]>;
  /** Resolves a logical selection to the persisted owner used by both the session and its workspace. */
  resolveAgentWriteTarget(requestRef: string): Promise<string>;
  /** The session record's current model; undefined only for records predating this feature. */
  readSessionModel(sessionId: string): Promise<MiniAppAgentModelSelection | undefined>;
  /**
   * Persists an already resolved selection on the session, like picking a model for it in the
   * composer; later turns use it. Fails as retryable AGENT_UNAVAILABLE (nothing dispatched).
   */
  setSessionModel(sessionId: string, model: MiniAppAgentModelSelection): Promise<void>;
  /** Returns the owning pluginId, or undefined when the session is missing or not a Mini App session. */
  getOwner(sessionId: string): Promise<string | undefined>;
  /**
   * The Mini App session the given session is or descends from (via delegated child sessions),
   * or undefined when there is none within a bounded number of hops.
   */
  resolveMiniAppRoot(sessionId: string): Promise<
    | {
        readonly rootSessionId: string;
        readonly pluginId: string;
      }
    | undefined
  >;
  /** What a new Mini App session takes from its host chat session; undefined when it is missing. */
  resolveHostSession(sessionId: string): Promise<
    | {
        readonly agentName: string;
        readonly workspaceDir: string;
        readonly isDefaultWorkspace: boolean;
        /** The host chat's model; undefined when its record has none. */
        readonly model?: MiniAppAgentModelSelection;
      }
    | undefined
  >;
  runTurn(input: {
    readonly sessionId: string;
    readonly text: string;
    readonly whenBusy?: MiniAppAgentWhenBusy;
    readonly signal?: AbortSignal;
    readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
    /**
     * Called once when the call starts following a turn its own text opened, i.e. not when
     * it ends as `steered`. A `whenBusy` call answers that turn's asks only from here on.
     */
    readonly onOwnTurn?: () => void;
    /**
     * Runs right before the text is delivered into a turn, after every lookup before it; a throw
     * withdraws the delivery and the call rejects with that error.
     */
    readonly beforeDelivery?: () => void;
  }): Promise<Omit<MiniAppAgentRunResult, 'sessionId'>>;
  /**
   * A session `session.run` may continue: it exists, is listed (not hidden, a child, a Mini App's
   * own, a peek or a cron run) and is not archived. SESSION_NOT_FOUND otherwise; a failed read
   * is retryable AGENT_UNAVAILABLE.
   */
  resolveWritableUserSession(sessionId: string): Promise<void>;
  /**
   * `runTurn` for a user's session: no model switch (`turn.started.model` and the result's model
   * only when the session's can be read), no questionnaire lookup, and every text it submits is
   * stamped with `originPluginId`. `detachSignal` withdraws text not yet in a turn (REQUEST_CANCELLED,
   * also when an unclaimed queued item is removed); once the text was delivered it ends the call
   * with AGENT_OUTCOME_UNKNOWN without stopping the turn. `onHostTurn` names each turn the text
   * reached.
   */
  runHostTurn(input: {
    readonly sessionId: string;
    readonly text: string;
    readonly originPluginId: string;
    readonly whenBusy?: MiniAppAgentWhenBusy;
    readonly signal?: AbortSignal;
    readonly detachSignal?: AbortSignal;
    readonly onEvent?: (event: MiniAppSessionRunEvent) => void;
    readonly onHostTurn?: (turn: MiniAppHostTurn) => void;
    readonly beforeDelivery?: () => void;
  }): Promise<Omit<MiniAppSessionRunResult, 'sessionId'>>;
  /** Settles the questionnaire; the continuation turn it starts is followed like `runTurn`. */
  answerQuestion(input: {
    readonly sessionId: string;
    readonly requestId: string;
    readonly answers: readonly AskQuestionnaireReplyAnswer[];
    readonly signal?: AbortSignal;
    readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
    /** Runs right before the answer is settled; a throw leaves the question pending. */
    readonly beforeDelivery?: () => void;
  }): Promise<Omit<MiniAppAgentRunResult, 'sessionId'>>;
  /**
   * Decides one pending permission request raised by the session's Mini App root or one of its
   * descendants; 'skipped' when it is unknown, already settled or raised under another root.
   */
  replyPermission(input: {
    readonly sessionId: string;
    readonly requestId: string;
    readonly decision: MiniAppAgentPermissionDecision;
  }): Promise<'processed' | 'skipped'>;
  /** Pushes every permission ask the runtime raises; the gateway routes by sessionId. */
  subscribePermissionAsks(listener: (ask: MiniAppPermissionAsk) => void): () => void;
  /** Most recently updated visible root sessions (not hidden, no parent), newest first. */
  listSessions(): Promise<readonly MiniAppAgentSessionSummary[]>;
  /** Undefined when the session does not exist. */
  findSession(sessionId: string): Promise<MiniAppAgentSessionView | undefined>;
  /** Final text of the latest Agent reply in the session, if any. */
  lastAssistantText(sessionId: string): Promise<string | undefined>;
  /** Follows every turn of one session until `signal` aborts or the session is deleted. */
  observeSession(input: {
    readonly sessionId: string;
    readonly signal: AbortSignal;
    readonly onEvent: (event: MiniAppAgentObservedEvent) => void;
  }): Promise<void>;
  /** Projects turn lifecycle events of every visible root session until `signal` aborts. */
  observeSessions(input: {
    readonly signal: AbortSignal;
    readonly onEvent: (event: MiniAppAgentObservedEvent) => void;
  }): Promise<void>;
}

/** What access checks need to know about a session besides what an author is shown. */
export interface MiniAppAgentSessionView {
  readonly summary: MiniAppAgentSessionSummary;
  /** What `session` reports besides the summary and the latest reply. */
  readonly detail: Pick<MiniAppAgentSessionDetail, 'model' | 'error'>;
  /** Set for a Mini App's own session. */
  readonly ownerPluginId?: string;
  /** A visible root session: neither hidden nor a delegated child. */
  readonly listed: boolean;
}

/** Gateway that fails closed (`AGENT_UNAVAILABLE`) until `bind` supplies ports. */
export interface BindableMiniAppAgentGateway extends MiniAppAgentGateway, MiniAppApprovalRouter {
  bind(ports: MiniAppAgentSessionPorts): void;
  /**
   * The user's grants, judged at every admission. Denying `agent:run` / `session:run` aborts the
   * plugin's in-flight calls of that permission (a detached `session.run` turn too, when it runs
   * only the Mini App's text) and refuses its queued ones with PERMISSION_DENIED; denying
   * `session:read` ends its observers (they resolve). The arena stays, so allowing it again admits new calls at
   * once. Unbound, every permission counts as allowed.
   */
  bindGrants(grants: Pick<MiniAppGrants, 'judge' | 'subscribe'>): void;
}
