import type {
  CommandOutcomeCode,
  ExtensionCommandItem,
  Json,
  RenderTree,
  SkillCommandNames,
} from '@mavis/shared/plugin-extension';
import type { RuntimeEvent } from '@mavis/agent-core/protocol';
import type { LocalTaskBackgroundStartResult } from '@mavis/agent-tools/desktop';
import type { McpToolRuleSubject } from '@mavis/permission';

import type { ExtensionErrorCode } from './sdk/diagnostics.js';
import type {
  BunnyAuditDomain,
  ExtensionBunnyPort,
  ExtensionBunnySessionScope,
} from './bunny/index.js';
import type {
  AgentInfo,
  McpCallOutcome,
  McpResult,
  ModelUsage,
  StoreChange,
  ToastOptions,
} from './sdk/contracts/context.js';
import type {
  CommandRunResult,
  ExtensionSurface,
  ObserveEvent,
  ObserveEventName,
} from './sdk/contracts/events.js';
import type { PluginSpawnOrigin } from '@mavis/background-task/local';
import type { AppDb } from '../../infra/db/client.js';
import type { InstalledExtensionSource } from '../plugin-system/index.js';
import type { LocalModelResolverLike } from '../model-system/index.js';
import type { ActivationIdentity } from '../turn-system/index.js';
import type { ExtensionAuthoringApi, RenderTrace } from './authoring/contracts.js';
import type {
  CompiledSurfaceBundle,
  ExtensionPluginNames,
  ExtensionSessionOverlay,
  ExtensionTier,
} from './preview/contracts.js';

export type {
  ExtensionAuthoringErrorCode,
  ExtensionPreviewActivation,
  ExtensionPreviewPort,
  ExtensionPreviewResult,
  PreviewKeptReload,
  RenderTrace,
  RenderTraceLayer,
  TraceOutcome,
} from './authoring/contracts.js';
export type {
  CompiledExtension,
  CompiledSurfaceBundle,
  ExtensionActivation,
  ExtensionCandidate,
  ExtensionScan,
  ExtensionTier,
  ExtensionValidation,
  ScannedBinding,
  ScannedCall,
  ScannedCommand,
  ScannedEntry,
  ScannedHook,
  ScannedStateField,
  ValidateExtensionRequest,
  ValidatedArtifact,
} from './preview/contracts.js';

// ---------------------------------------------------------------------------------------------
// Workspace: the SDK specifiers an extension module may import. They are virtual modules: the
// host serves each from `sdk/author/` inside the realm and no package of that name exists on disk.
// The candidate, scan and artifact types live in `preview/contracts.ts`.

/** The four specifiers an extension module may import; the vm host provides them at load. */
export const EXTENSION_SDK_SPECIFIERS = [
  '@minimax/mcode-plugin-extension',
  '@minimax/mcode-plugin-extension/ui',
  '@minimax/mcode-plugin-extension/jsx-runtime',
  '@minimax/mcode-plugin-extension/jsx-dev-runtime',
] as const;

export const EXTENSION_JSX_IMPORT_SOURCE = EXTENSION_SDK_SPECIFIERS[0];

/** Only `*.test.tsx` files may import it; the `extension test` realm serves it. */
export const EXTENSION_TESTING_SPECIFIER = '@minimax/mcode-plugin-extension/testing';

// ---------------------------------------------------------------------------------------------
// Main-thread side of the extension `ctx` (one.md §8, two.md §3). The ExtensionHost (Worker,
// dispatcher, handle table) owns the Invocation table and calls the `ctx` services; every
// cross-thread method takes the host-issued `callId` and resolves identity through
// `ExtensionInvocationTable`. Nothing here trusts a plugin-supplied id.

export type InvocationKind =
  | 'render'
  | 'press'
  | 'input'
  | 'select'
  | 'event'
  | 'clock'
  | 'store-change';

export type PromptFillMode = 'replace' | 'append';

/** `closureOrigin` (two.md §2.4): fixed by the host when a callback is registered. */
export interface ExtensionOrigin extends ActivationIdentity {
  /** Activation that owns timers and subscriptions; disposing it cancels them. */
  readonly activationId: string;
  readonly sessionId: string;
  readonly slot: string;
  readonly key: string;
}

/** `activeInvocation`: issued per render / gesture / clock / event, revoked when settled. */
export interface ExtensionInvocation {
  readonly callId: string;
  readonly kind: InvocationKind;
  readonly origin: ExtensionOrigin;
  /** Host clock timestamp when the user gesture entered the ExtensionHost, when gesture-backed. */
  readonly acceptedAtMs?: number;
  /** Renderer-incarnation-scoped visibility-period token captured when the user gesture was dispatched. */
  readonly visibleToken?: string;
  /** The hook signal; aborted when the site goes away or the request is superseded. */
  readonly signal?: AbortSignal;
}

export type InvocationLookup =
  | { readonly status: 'active'; readonly invocation: ExtensionInvocation }
  | { readonly status: 'unknown' };

/** A store write reaching a `store.onDidChange` listener; it starts a `store-change` Invocation. */
export interface CallbackLaunch {
  readonly origin: ExtensionOrigin;
  /** Worker-side callback handle registered with `store.onDidChange`. */
  readonly handle: number;
  readonly change: StoreChange;
}

/** Kept by `initialize.ts` from the identities the ExtensionHost stamps on its calls. */
export interface ExtensionInvocationTable {
  lookup(callId: string): InvocationLookup;
  /** Starts a new Invocation (and a new `ctx`) for a registered callback. */
  launch(request: CallbackLaunch): void;
}

/** The questions a renderer answers; a new one adds a value here and optional payload structs. */
export type ExtensionQueryOp = 'composer.suggest' | 'composer.read' | 'composer.fill';

/** One renderer query; `requestId` binds the answer to it. */
export interface ExtensionQueryRequest {
  readonly sessionId: string;
  readonly requestId: string;
  readonly op: ExtensionQueryOp;
  readonly composerSuggest?: { readonly text: string };
  /** `ctx.prompt.fill`: the renderer decides whether the draft takes it and answers why not. */
  readonly composerFill?: { readonly text: string; readonly mode: PromptFillMode };
}

/** A renderer's answer: the payload of the query's op, or `error` when it cannot answer. */
export interface ExtensionQueryAnswerInput {
  readonly sessionId: string;
  readonly requestId: string;
  readonly composerSuggest?: { readonly shown: boolean; readonly reason?: string };
  readonly composerRead?: { readonly draft: string };
  /** Whether the draft took the fill, and why not. */
  readonly composerFill?: { readonly written: boolean; readonly reason?: string };
  readonly error?: string;
}

export type ExtensionStreamEvent =
  | {
      readonly type: 'ui.toast';
      readonly sessionId: string;
      readonly pluginId: string;
      readonly text: string;
      readonly tone?: ToastOptions['tone'];
    }
  | {
      readonly type: 'invalidate';
      readonly sessionId: string;
      /** Absent: the host dropped the site's cached evaluation, whichever layers drew it. */
      readonly pluginId?: string;
      readonly slot: string;
      /** Absent: every instance of this plugin in `slot`. */
      readonly key?: string;
    }
  /** `ctx.ui.open`: show or update the plugin's pane tab `id`; the renderer decides on focus. */
  | {
      readonly type: 'ui.open';
      readonly sessionId: string;
      readonly pluginId: string;
      readonly id: string;
      readonly title: string;
      readonly focus?: boolean;
    }
  /** `ctx.ui.close`: remove the plugin's pane tab `id`; nothing goes back to the plugin. */
  | {
      readonly type: 'ui.close';
      readonly sessionId: string;
      readonly pluginId: string;
      readonly id: string;
    }
  /** The runtime asks the session's renderer a short question it can answer without the user. */
  | ({
      readonly type: 'query';
    } & ExtensionQueryRequest)
  /** Every plugin command of the session, after a registration or an activation leaving it. */
  | {
      readonly type: 'command.snapshot';
      readonly sessionId: string;
      readonly commands: readonly ExtensionCommandItem[];
    }
  /** A plugin's activation or disabled state changed; the renderer re-lists and redraws. */
  | {
      readonly type: 'entries-changed';
      readonly pluginId: string;
      /** Only this session's records changed (a preview); absent: every session. */
      readonly sessionId?: string;
    };

/** Renderer stream (two.md §7); events are routed by `sessionId`. */
export interface ExtensionStreamSink {
  emit(event: ExtensionStreamEvent): void;
}

// ---------------------------------------------------------------------------------------------
// mcp.call

type McpServerOwner =
  | {
      readonly kind: 'plugin';
      /** The activation that publishes the server; rules and resolution derive from it. */
      readonly activation: ActivationIdentity;
    }
  | { readonly kind: 'configured' };

/** One MCP server visible to a session (its overlay already applied). */
export interface McpServerTarget {
  readonly owner: McpServerOwner;
  /** Declared name (`*.mcp.json` key) or user config name. */
  readonly server: string;
  /** Published server segment; a preview keeps the name of the Plugin it replaces. */
  readonly assignedName: string;
  /** Connection generation; leased for the whole call. */
  readonly generation: string;
}

export interface McpToolDescription {
  /** `mcp__<server>__<tool>` as published to the agent. */
  readonly runtimeName: string;
}

/** Stamped by the target owner at the real dispatch boundary, never inferred from `isError`. */
export type McpDispatchResult =
  | { readonly status: 'returned'; readonly result: McpResult }
  | {
      readonly status: Exclude<McpCallOutcome, 'provider_reported'>;
      readonly message: string;
    };

/** Plugin MCP pool and user-configured MCP runtime, seen per session. */
export interface McpTargetCatalog {
  list(sessionId: string): readonly McpServerTarget[] | Promise<readonly McpServerTarget[]>;
  /** `undefined` when the tool is unknown in this generation (not dispatched). */
  describeTool(
    target: McpServerTarget,
    tool: string,
  ): McpToolDescription | undefined | Promise<McpToolDescription | undefined>;
  retain(target: McpServerTarget): void;
  release(target: McpServerTarget): void;
  dispatch(request: McpDispatchRequest): Promise<McpDispatchResult>;
}

interface McpDispatchRequest {
  /** The calling plugin; owners attribute the call to it. */
  readonly caller: string;
  readonly target: McpServerTarget;
  readonly tool: string;
  readonly args: Readonly<Record<string, Json>>;
  readonly signal?: AbortSignal;
}

type McpPermissionBehavior = 'allow' | 'deny' | 'ask';

export interface ExtensionApprovalRequest {
  readonly pluginId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
  readonly reason: string;
  readonly signal?: AbortSignal;
}

/** The agent's permission facade as plugin calls use it (`LocalPermissionService` satisfies it). */
export interface ExtensionPermissionChecker {
  checkPermission(params: {
    readonly toolName: string;
    readonly input: Record<string, unknown>;
    readonly sessionId: string;
    readonly trustedMcpRuleSubject: McpToolRuleSubject;
    readonly trustedWithoutTurn: true;
  }): Promise<{ readonly behavior: McpPermissionBehavior }>;
  requestApproval(params: ExtensionApprovalRequest): Promise<'allowOnce' | 'allowAlways' | 'deny'>;
}

/** Same rules as the agent; `ask` (including auto mode needing the classifier) stays `ask`. */
export interface McpPermissionDecider {
  decide(input: {
    readonly sessionId: string;
    readonly toolRuntimeName: string;
    readonly args: Readonly<Record<string, Json>>;
    readonly subject: McpToolRuleSubject;
  }): Promise<McpPermissionBehavior>;
  approve(input: {
    readonly sessionId: string;
    readonly pluginId: string;
    readonly callId: string;
    readonly toolRuntimeName: string;
    readonly args: Readonly<Record<string, Json>>;
    readonly signal?: AbortSignal;
  }): Promise<'allow' | 'deny'>;
}

// ---------------------------------------------------------------------------------------------
// Audit (three.md §2.1)

export type AuditDomain =
  | BunnyAuditDomain
  | 'agent'
  | 'session'
  | 'store'
  | 'state'
  | 'mcp'
  | 'http'
  | 'model'
  | 'ui'
  | 'prompt'
  | 'command'
  | 'host';

export type AuditStatus = 'ok' | 'error' | 'rejected' | 'dropped';

interface ExtensionAuditOutcome {
  readonly status: AuditStatus;
  readonly code?: string;
  /** `mcp.call` failures only. */
  readonly dispatch?: McpCallOutcome;
  readonly stampedAt: number;
}

export interface ExtensionAuditRecord {
  readonly errorKind?: 'resolver' | 'provider' | import('@earendil-works/pi-ai').StopReason;
  readonly model?: string;
  readonly usage?: ModelUsage;
  readonly reason?: string;
  /** `null` when the call id did not resolve to an Invocation. */
  readonly origin: Pick<
    ExtensionOrigin,
    'pluginId' | 'source' | 'artifactDigest' | 'sessionId' | 'slot' | 'key'
  > | null;
  readonly callId: string;
  readonly domain: AuditDomain;
  readonly method: string;
  /** `agent.spawn` only; the prompt never reaches the audit. */
  readonly agent?: { readonly agentType: string; readonly agentId?: string };
  readonly mcp?: {
    readonly server: string;
    readonly tool: string;
    readonly assignedName?: string;
    readonly targetPlugin?: string;
  };
  /** `mcp.call` raw `{ content, isError }` when the provider answered. */
  readonly mcpResult?: McpResult;
  /** `http.fetch` only; the rest of the URL, the headers and the bodies never reach the audit. */
  readonly http?: {
    readonly method: string;
    readonly host: string;
    readonly status?: number;
    readonly bytes?: number;
  };
  readonly outcome: ExtensionAuditOutcome;
  readonly durationMs: number;
}

export interface ExtensionAuditSink {
  record(entry: ExtensionAuditRecord): void;
}

/** Codes the SDK table has no slot for; host-side only. */
type HostServiceErrorCode =
  | 'INVOCATION_UNKNOWN'
  | 'STORE_KEY_INVALID'
  | 'STORE_QUOTA_EXCEEDED'
  | 'STATE_KEY_UNDECLARED'
  | 'MCP_SERVER_NOT_FOUND'
  | 'MCP_CALL_FAILED'
  /** A renderer answered a query that is unknown, already settled or of another session. */
  | 'EXTENSION_QUERY_UNKNOWN'
  /** A renderer answered a query with a payload that does not fit its op. */
  | 'EXTENSION_REQUEST_INVALID';

export type ExtensionServiceErrorCode =
  | ExtensionErrorCode
  | HostServiceErrorCode
  | CommandOutcomeCode;

/**
 * A plain object, without the prototype check `isJsonObject` (mobile `json-value.ts`) adds: a hook
 * answer built inside the plugin's vm realm carries that realm's `Object.prototype`. It lives here,
 * next to the wire shapes, because every worker build ships this module and `json-value.ts` is
 * main-thread only.
 */
export function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface McpCallRequest {
  readonly server: string;
  readonly tool: string;
  readonly args?: Json;
  readonly signal?: AbortSignal;
}

export interface StateSnapshot {
  readonly values: Readonly<Record<string, Json>>;
  readonly version: number;
}

export interface StoreLimits {
  readonly maxValueBytes: number;
  readonly maxPluginBytes: number;
}

// ---------------------------------------------------------------------------------------------
// ExtensionHost (two.md §0–§2, §5, §7, §11, §12): runs plugin hooks in a Worker + vm realm, folds
// the layer chain and keeps per-render bookkeeping. Its cross-thread `ctx` calls reach
// the `ctx` services.

export type IsolationMode = 'shared' | 'per-plugin';

/** One `on()` call as recorded by validate; the host compares it with the real calls at load. */
export interface ExpectedHook {
  readonly slot: string;
  readonly matcher?: Readonly<Record<string, string>>;
}

/** One `calls:` line. `mcp.call` lines carry the declared server. */
export interface DeclaredCall {
  readonly domain: string;
  readonly method: string;
  readonly server?: string;
}

export interface ExtensionArtifact {
  /** Source digest: names the revision in breaker keys, state and `ctx.plugin.version`. */
  readonly digest: string;
  /**
   * `compiledExecutionKey` of the revision: the realm it loads into rotates with it. Absent, the
   * digest alone (a harness whose revisions carry no compiler fingerprint).
   */
  readonly executionKey?: string;
  /** Compiled CommonJS module. */
  readonly code: string;
  /** The Islands' surface modules; absent when the hooks draw no Island. */
  readonly surfaceBundle?: CompiledSurfaceBundle;
  readonly hooks: readonly ExpectedHook[];
  /** The `calls:` whitelist; the host rejects every call it does not list. */
  readonly calls: readonly DeclaredCall[];
}

/** A session activating one artifact (two.md §0 `Activation`). */
export interface ActivationInput {
  readonly sessionId: string;
  readonly pluginId: string;
  /** Plugin source, e.g. `LOCAL_PREVIEW`; matches plugin-owned MCP servers for `mcp.call`. */
  readonly source: string;
  readonly tier: ExtensionTier;
  readonly artifact: ExtensionArtifact;
}

/** Field values a site instance exposes to matchers, e.g. `{ id }` or `{ server, tool }`. */
export type SiteMatchFields = Readonly<Record<string, string>>;

export type HostErrorCode =
  | ExtensionErrorCode
  /** Unknown site, session mismatch or a handle the render never issued. */
  | 'EXTENSION_REQUEST_INVALID'
  /** A newer render of the same site instance replaced this one. */
  | 'EXTENSION_RENDER_SUPERSEDED'
  /** A `session.start` that may set the session's theme is still running. */
  | 'EXTENSION_THEME_STARTING'
  /** A gesture or menu-item hook threw, timed out or exceeded its budget. */
  | 'EXTENSION_HOOK_FAILED'
  | 'EXTENSION_WORKER_CRASHED'
  | 'EXTENSION_HOST_CLOSED';

export interface HostErrorResponse {
  readonly kind: 'error';
  readonly code: HostErrorCode;
  readonly message: string;
}

type SitePropsRecord = Readonly<Record<string, Json>>;

/**
 * SDK `RenderResponse` with site-agnostic `coreProps` (the host only knows `next(e')` kept their
 * shape). `EXTENSION_DISABLED` error: every layer is paused here; `message` is the newest failure.
 */
export type HostRenderResponse =
  | {
      readonly kind: 'tree';
      readonly renderSeq: number;
      readonly tree: RenderTree;
      readonly coreProps?: SitePropsRecord;
      /** `pluginId -> surfaceBundle.hash` of every plugin with an Island the host issued here. */
      readonly islandBundles?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'hostDefault';
      readonly renderSeq: number;
      readonly coreProps: SitePropsRecord;
    }
  | HostErrorResponse;

export interface HostRenderRequest {
  readonly sessionId: string;
  readonly slot: string;
  readonly key: string;
  readonly surface?: ExtensionSurface;
  readonly props: SitePropsRecord;
  /** Bumped by the site when semantic props change; viewport changes do not bump it. */
  readonly propsVersion: number;
  readonly viewLease: string;
  readonly match?: SiteMatchFields;
}

export interface HostGestureRequest {
  readonly sessionId: string;
  readonly slot: string;
  readonly key: string;
  readonly renderSeq: number;
  readonly plugin: string;
  readonly handle: number;
  readonly visibleToken?: string;
  readonly value?: Json;
}

/**
 * One observe event of a session (two.md §1.2): the payload shared by every
 * matching `on(event, matcher?, hook)` of the session's live activations. `match` holds the
 * fields a `{ tool?, server? }` matcher compares; empty for `turn.*`.
 */
type HostObservePayload =
  | Readonly<Record<string, Json>>
  | (() =>
      | Readonly<Record<string, Json>>
      | undefined
      | Promise<Readonly<Record<string, Json>> | undefined>);

export interface HostObserveRequest {
  readonly sessionId: string;
  readonly event: ObserveEventName;
  readonly payload: HostObservePayload;
  readonly match: Readonly<Record<string, string>>;
  /** Merged over `payload` for this one plugin; every other plugin gets `payload` alone. */
  readonly spawner?: SpawnedAgentFields;
  /** Only this plugin's hooks observe the event (`ui.close` of its own pane). */
  readonly pluginId?: string;
  /**
   * Aborted when the caller stopped waiting (a command past its deadline): a hook still queued
   * then does not run; one already running finishes and its answer is ignored.
   */
  readonly signal?: AbortSignal;
}

/**
 * What a `command.run` hook answered, judged once, in the realm that ran it: `{ invalid: true }` for
 * any other shape than `{ text?: string }` or nothing, else the text, cut to `COMMAND_TEXT_MAX` with
 * `truncated` set.
 */
export type CommandAnswer =
  | { readonly invalid: true }
  | { readonly text?: string; readonly truncated?: true };

/**
 * What a `ui.message` hook answered, judged once, in the realm that ran it: `{ props }` as plain JSON
 * within the Island props budget, or `{ invalid: true }`; nothing when it answered no `props`.
 */
export type UiMessageAnswer =
  | { readonly props: Readonly<Record<string, Json>> }
  | { readonly invalid: true };

/**
 * Why no hook answered an observe event: no hook claims it (`none`), the hook threw, timed out or
 * its worker or the host went away (`failed`), its breaker paused it (`paused`), the plugin's queue
 * was full (`dropped`), or the plugin has no live activation in the session any more (`retired`).
 */
export type HostObserveMiss = 'none' | 'failed' | 'paused' | 'dropped' | 'retired';

/**
 * What the first hook admitted for an observe event answered; `value` is present only when a
 * `command.run` hook returned one.
 */
export type HostObserveResult =
  | { readonly answered: true; readonly value?: CommandAnswer }
  | { readonly answered: false; readonly reason: HostObserveMiss };

/** The `turn.complete` fields only the plugin that spawned the agent receives. */
export interface SpawnedAgentFields {
  readonly pluginId: string;
  readonly fields: Readonly<Record<string, Json>>;
}

/** What the task row of a spawned agent says about how it ended. */
export interface SpawnedAgentAnswer {
  /** The plugin that spawned it; any activation of that plugin receives the answer. */
  readonly pluginId: string;
  /** Final reply text, `''` when it replied nothing; absent when it could not be read in time. */
  readonly answer?: string;
  /** Absent when the task row has no terminal status yet; the turn's status then decides. */
  readonly reason?: 'answer' | 'aborted' | 'refusal' | 'error';
}

/** One mounted Island as the renderer names it: the host's record by `incarnation` is the authority. */
export interface HostIslandRef extends ExtensionSiteRef {
  readonly incarnation: number;
  /** Asserted against the host's record; a mismatch is answered `{ handled: false }`. */
  readonly pluginId: string;
  readonly islandKey: string;
  readonly modulePath: string;
}

/** `surface.post(data)` of a mounted Island, `data` already parsed within the post budget. */
export interface HostIslandMessageRequest extends HostIslandRef {
  readonly data: Json;
}

export type HostIslandMessageResponse =
  | { readonly handled: false }
  | { readonly handled: true; readonly props?: Readonly<Record<string, Json>> };

export interface HostIslandFaultRequest extends HostIslandRef {
  readonly phase: 'load' | 'render' | 'run';
  readonly reason: string;
}

export interface HostAppliedRequest {
  readonly sessionId: string;
  readonly slot: string;
  readonly key: string;
  readonly renderSeq: number;
}

/**
 * `value`: what a `command.run` hook answered; `message`: what a `ui.message` hook answered. No
 * other action answers anything.
 */
export type HostGestureResponse =
  | { readonly ok: true; readonly value?: CommandAnswer; readonly message?: UiMessageAnswer }
  | { readonly stale: true }
  | HostErrorResponse;

export interface HostDiagnostic {
  readonly at: number;
  readonly code: string;
  readonly message: string;
  readonly pluginId?: string;
  readonly sessionId?: string;
  readonly slot?: string;
  readonly key?: string;
}

/** `ExtensionHostApi.diagnose`: a finding for the ring `inspect` reads. */
export type HostDiagnose = (entry: Omit<HostDiagnostic, 'at'>) => void;

/** A hook breaker that tripped in one session. */
export interface HostDisabledHook {
  /** Breaker key, `plugin|slot:entry|tier|digest|session`. */
  readonly key: string;
  readonly pluginId: string;
  readonly slot: string;
  readonly entry: string;
  readonly artifactDigest: string;
  readonly sessionId: string;
}

export interface HostInspection {
  readonly isolation: IsolationMode;
  readonly traces: readonly RenderTrace[];
  readonly diagnostics: readonly HostDiagnostic[];
  readonly disabledHooks: readonly HostDisabledHook[];
  readonly disabledPlugins: readonly string[];
}

/** A plugin whose breaker a retry reset (audit `host` / `breaker.reset`). */
export type HostRetriedPlugin = Pick<ExtensionOrigin, 'pluginId' | 'source' | 'artifactDigest'>;

export interface InspectFilter {
  readonly sessionId?: string;
  readonly pluginId?: string;
}

/** A revision loaded with its `register` run, or why it could not be (wire error code). */
export type HostPreparation =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** What routes and agent tools drive; plugin `ctx` calls go to the `ctx` services. */
export interface ExtensionHostApi {
  /**
   * Loads the revision and runs `register` before any record may switch to it; a failure leaves
   * the live revision untouched, shows in `inspect` and counts on that revision's load breaker.
   */
  prepare(input: ActivationInput): Promise<HostPreparation>;
  /**
   * Makes `input` the plugin's live activation in its session, replacing the previous one, and
   * queues the new activation's `session.start` hooks before it returns. They run once `ready`,
   * what the caller prepares for the activation, has resolved.
   */
  activate(input: ActivationInput, ready?: Promise<void>): void;
  deactivate(sessionId: string, pluginId: string, replacing?: boolean): void;
  deleteSession(sessionId: string): void;
  /**
   * Pending while a `session.start` hook that can set the session's theme is still running and has
   * not decided it; resolves when the last such hook settles, calls `theme.set` / `theme.clear`
   * (`themeDecided`) or reaches `themeStartHoldMs`.
   */
  themeStarting(sessionId: string): Promise<void> | undefined;
  /** The plugin set or cleared the session's theme: its `session.start` no longer holds it. */
  themeDecided(sessionId: string, pluginId: string): void;
  issueViewLease(sessionId: string): string;
  releaseViewLease(lease: string): void;
  render(request: HostRenderRequest): Promise<HostRenderResponse>;
  /** A `renderSeq` for an answer given without the chain, ordered with the host's own renders. */
  issueRenderSeq(): number;
  press(request: HostGestureRequest): Promise<HostGestureResponse>;
  input(request: HostGestureRequest): Promise<HostGestureResponse>;
  select(request: HostGestureRequest): Promise<HostGestureResponse>;
  /**
   * Fire-and-forget: queues each matching observe hook per `(session, plugin)` before it returns;
   * failures count on the hook's breaker and never reach the caller. The promise resolves once
   * every queued hook settled and never rejects; callers that do not pace themselves ignore it.
   */
  observe(request: HostObserveRequest): Promise<void>;
  /**
   * Runs the hook of a gesture the user aimed at a plugin by name (`command.run`): on the press
   * queue, in arrival order with the plugin's presses and apart from its observe hooks. Answered by
   * the first admitted hook in chain order; other matching hooks still run fire-and-forget.
   */
  runHook(request: HostObserveRequest): Promise<HostObserveResult>;
  applied(request: HostAppliedRequest): void;
  /**
   * The surface bundle of `pluginId` with `hash`, when an Island of the plugin was published in the
   * session and `hash` is its current bundle or the one it replaced within the grace period.
   */
  islandBundle(
    sessionId: string,
    pluginId: string,
    hash: string,
  ): CompiledSurfaceBundle | undefined;
  /**
   * `surface.post` of a mounted Island: runs the owning plugin's `ui.message` hooks on its own queue
   * and answers the first valid `props`; `{ handled: false }` when the Island is retired, the
   * request names another one, no hook ran or the queue is full.
   */
  islandMessage(request: HostIslandMessageRequest): Promise<HostIslandMessageResponse>;
  /** A mounted Island failed: diagnoses it, runs the owner's `ui.fault` hooks, redraws at most once. */
  islandFault(request: HostIslandFaultRequest): Promise<{ readonly handled: boolean }>;
  /** The site's view went away (a pane tab closed): its Islands retire. */
  retireIslands(site: ExtensionSiteRef): void;
  /** Records a host-side finding in the ring `inspect` returns. */
  diagnose(entry: Omit<HostDiagnostic, 'at'>): void;
  /** Session-only breaker reset (hooks + live revision) of the plugins that paused this site. */
  retrySite(site: ExtensionSiteRef): readonly HostRetriedPlugin[];
  inspect(filter?: InspectFilter): HostInspection;
  close(): Promise<void>;
}

/** A committed runtime frame of one turn; `sessionId` is the session that ran the turn. */
export interface ObservedTurnFrame {
  readonly sessionId: string;
  readonly turnId: string;
  readonly event: RuntimeEvent;
  /** In-process content of the running turn; absent for a turn that does not provide one. */
  readonly content?: ObservedTurnContent;
}

/**
 * Lazy, in-process content of one turn (see agent-core `TurnToolCallContent`). Never stored,
 * logged or sent as is; `observe-projector.ts` calls it only for an event some hook listens to.
 */
export interface ObservedTurnContent {
  release?(toolCallId: string): void;
  /** The user input that started the turn. */
  userInput(): {
    readonly text: string;
    readonly messages: readonly {
      readonly attachments?: readonly { readonly type?: string; readonly fileName?: string }[];
    }[];
  };
  /** Absent once the turn has ended or for a call the turn never ran. */
  toolCall(toolCallId: string):
    | {
        /** The argument object the agent issued. */
        input(): unknown;
        /** What the model received; `undefined` until the call ended. */
        output(): { readonly text?: string; readonly result?: readonly unknown[] } | undefined;
      }
    | undefined;
}

/** Workspace and model facts captured for one Invocation. */
export interface SessionFacts {
  readonly cwd: string;
  readonly root?: string;
  readonly model: string;
  readonly bunnyScope?: ExtensionBunnySessionScope;
}

/** The latest persisted context-usage measurement of a session, as the context meter shows it. */
export interface SessionContextSnapshot {
  readonly contextWindowTokens: number;
  readonly usedTokens: number;
  readonly components: readonly { readonly kind: string; readonly tokens: number }[];
}

/**
 * Read-only session facts behind `ctx.session.usage()` and `session.measure`. Each read is
 * separate so a measurement only resolves the model's context window when no snapshot exists.
 */
export interface ExtensionSessionUsagePort {
  /** Session creation time, Unix ms. */
  startedAt(sessionId: string): Promise<number>;
  /** The session's latest persisted snapshot; `undefined` before the first measured reply. */
  latestContext(sessionId: string): Promise<SessionContextSnapshot | undefined>;
  /** Context window (tokens) of the model the session's next turn would run. */
  contextWindow(sessionId: string): Promise<number>;
  /** Cumulative main-agent token ledger of the session; undefined before any request recorded usage. */
  totals(sessionId: string): Promise<ModelUsage | undefined>;
}

/** What `ctx.agent.spawn` needs from the background task runner. */
export interface ExtensionAgentSpawnPort {
  list(sessionId: string): Promise<readonly AgentInfo[]>;
  start(input: {
    readonly sessionId: string;
    readonly spawnedBy: PluginSpawnOrigin;
    /** `ext:<pluginId>:<callId>`; identifies the call only, the task row does not keep it. */
    readonly turnId: string;
    readonly taskInput: {
      readonly description: string;
      readonly prompt: string;
      readonly agent_name: string;
      readonly model?: string;
    };
  }): Promise<LocalTaskBackgroundStartResult>;
  /** Non-terminal subagent rows of the session this plugin spawned. */
  countActive(sessionId: string, pluginId: string): Promise<number>;
  /** The configured per-session subagent limit, read when a spawn is admitted. */
  readonly limit: number;
  /** The model the child session resolved to, for the spawn receipt. */
  resolvedModel(subSessionId: string): Promise<string | undefined>;
}

/** Production inputs; test-only seams are `PluginExtensionTestOverrides` in `initialize.ts`. */
export interface PluginExtensionServiceOptions {
  readonly agentSpawn: ExtensionAgentSpawnPort;
  /**
   * The answer of a child session started through `ctx.agent.spawn`; `undefined` for every other
   * child. The child's terminal frame arrives before its task row settles, so this may wait, but
   * only when `spawnerObserves` says the plugin that spawned it would receive the answer.
   */
  readonly spawnedAnswer: (
    childSessionId: string,
    spawnerObserves: (pluginId: string) => boolean,
  ) => Promise<SpawnedAgentAnswer | undefined>;
  readonly modelResolver: Pick<LocalModelResolverLike, 'resolveModel'>;
  /**
   * Runtime data dir: dev directories and candidates live in `<dataDir>/v2/plugin-dev/`, the store
   * in `<dataDir>/v2/plugin-data/extensions/`.
   */
  readonly dataDir: string;
  /**
   * `<dataDir>/.builtin-skills`: the seeded copy of the built-in skills, where the SDK declaration
   * assets `init` and the editor types read live as plain files.
   */
  readonly builtinSkillsDir?: string;
  /** Holds the session preview records (`extension_preview_consents`, migration 0068). */
  readonly db: AppDb;
  readonly names: ExtensionPluginNames;
  /**
   * The user's own skills in the session (`listRuntimeSkills`), read when an activation that declares commands
   * starts: the composer offers a user skill as `/<name>` or `/<label>`, so a command may take neither.
   */
  readonly userSkillNames?: (sessionId: string) => Promise<readonly SkillCommandNames[]>;
  readonly mcpTargets: McpTargetCatalog;
  /** The agent's permission facade; plugin `mcp.call` is checked against the same rules. */
  readonly permission: ExtensionPermissionChecker;
  /** Startup removes the leftovers of sessions deleted while the runtime was down. */
  readonly sessionExists: (sessionId: string) => Promise<boolean>;
  /** Whether `sessionId` exists and is not archived; re-checked at dequeue time for external observe events. */
  readonly sessionActive?: (sessionId: string) => Promise<boolean>;
  /**
   * Parent of a child session (subagent, task); observe events of a child reach the plugins of
   * its root session with `agentId` set.
   */
  readonly sessionParent: (sessionId: string) => Promise<string | null | undefined>;
  /** Workspace, repository root and current model of a session; read on every Invocation. */
  readonly sessionFacts: (sessionId: string) => Promise<SessionFacts>;
  /** Context fill of a session; `ctx.session.usage()` and `session.measure`. */
  readonly sessionUsage: ExtensionSessionUsagePort;
  /** Preview Skills and MCP servers enter the session's plugin snapshot through it. */
  readonly sessionOverlay: ExtensionSessionOverlay;
  /** The plugin system's installed extensions; its published snapshot drives the installed tier. */
  readonly installed: InstalledExtensionSource;
}

export interface PluginExtensionService {
  bindBunnyPort(port: ExtensionBunnyPort): void;
  observesTurnContent(sessionId: string): Promise<boolean>;
  /** The renderer transport behind the HTTP extension routes. */
  readonly surface: ExtensionRendererSurface;
  /** The `extension` agent tool actions. */
  readonly authoring: ExtensionAuthoringApi;
  /** The session's turn-terminal event: the only trigger of the (silent) turn-end reload. */
  onTurnEnded(sessionId: string): Promise<void>;
  /** The session's token usage ledger committed a new row; triggers `session.measure` if listening. */
  onUsageCommitted(sessionId: string): void;
  /**
   * A committed turn-system frame, after the turn published it. Projects the observe events
   * (content only where a hook listens) and queues their hooks; returns at once and never throws, so the turn never
   * waits on a plugin.
   */
  observeTurnFrame(frame: ObservedTurnFrame): void;
  /**
   * Enumerates active sessions claiming `event` and publishes a committed observe event to
   * matching hooks of `sessionId`.
   */
  anyEventObserver(event: ObserveEventName): boolean;
  eventObserverSessions(
    event: ObserveEventName,
    includeSessionIds?: readonly string[],
  ): readonly string[];
  observesEvent(sessionId: string, event: ObserveEventName): boolean;
  observeEvent<E extends ObserveEventName>(input: {
    readonly sessionId: string;
    readonly event: E;
    readonly payload:
      | ObserveEvent<E>
      | (() => ObserveEvent<E> | undefined | Promise<ObserveEvent<E> | undefined>);
    readonly match?: Readonly<Record<string, string>>;
  }): void;
  /** Removes the preview records, dev directory, store overlays and `ctx.state`. */
  onSessionDeleted(sessionId: string): Promise<void>;
  /** Startup recovery: installed records and their reconcile, allowed previews, stale overlays. */
  onRuntimeStart(): Promise<void>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Renderer transport (two.md §7): the eight `/extension/*` routes reach the service through
// this surface. Shapes are the HTTP controller's facade; wire encoding stays in the controller.

export interface ExtensionSiteRef {
  readonly sessionId: string;
  readonly slot: string;
  readonly key: string;
}

interface ExtensionRenderHookSummary {
  readonly slot: string;
  readonly matcher?: Readonly<Record<string, string>>;
  readonly paused?: true;
  readonly pluginOrd: number;
}

/** `list({ sessionId })`: the session's view lease, disabled state and render hooks, overlay applied. */
export interface ExtensionEntryList {
  /** Bumped on every `entries-changed` of the session. */
  readonly version: number;
  readonly viewLease: string;
  readonly disabled: readonly {
    readonly pluginId: string;
    readonly slot?: string;
    readonly entry?: string;
  }[];
  readonly renderHooks: readonly ExtensionRenderHookSummary[];
  /** Active preview-tier plugin ids in this session (`tier === 'preview'`). */
  readonly previewPluginIds?: readonly string[];
}

export type ExtensionSurfaceRender =
  | {
      readonly kind: 'tree';
      readonly renderSeq: number;
      readonly tree: unknown;
      readonly coreProps?: unknown;
      /** `pluginId -> surfaceBundle.hash` of the plugins whose Islands the tree mounts. */
      readonly islandBundles?: Readonly<Record<string, string>>;
    }
  | { readonly kind: 'hostDefault'; readonly renderSeq: number; readonly coreProps: unknown }
  | { readonly kind: 'error'; readonly code: string; readonly message: string };

export type ExtensionSurfaceGesture = ExtensionSiteRef & {
  readonly kind: 'press' | 'input' | 'select';
  readonly plugin: string;
  readonly renderSeq: number;
  readonly handle: number;
  readonly visibleToken?: string;
  readonly value?: unknown;
};

export type ExtensionSurfaceEvent =
  | { readonly kind: 'heartbeat'; readonly timestamp: number }
  | {
      readonly kind: 'invalidate';
      readonly timestamp: number;
      readonly slot: string;
      readonly key: string;
    }
  | { readonly kind: 'entries-changed'; readonly timestamp: number; readonly version: number }
  | {
      readonly kind: 'toast';
      readonly timestamp: number;
      readonly pluginId: string;
      readonly text: string;
      readonly tone?: ToastOptions['tone'];
    }
  | {
      readonly kind: 'ui.open';
      readonly timestamp: number;
      readonly pluginId: string;
      readonly id: string;
      readonly title?: string;
      readonly focus?: boolean;
    }
  | {
      readonly kind: 'ui.close';
      readonly timestamp: number;
      readonly pluginId: string;
      readonly id: string;
    }
  | {
      /**
       * The complete set of pane tabs open in the session, first on every stream: the renderer
       * drops the session's extension tabs missing from it and adds the absent ones quietly.
       */
      readonly kind: 'pane.snapshot';
      readonly timestamp: number;
      readonly panes: readonly {
        readonly pluginId: string;
        readonly id: string;
        readonly title: string;
      }[];
    }
  | {
      /** The session's plugin commands, second on every stream and again on every change. */
      readonly kind: 'command.snapshot';
      readonly timestamp: number;
      readonly commands: readonly ExtensionCommandItem[];
    }
  | ({ readonly kind: 'query'; readonly timestamp: number } & ExtensionQueryRequest);

/** A mounted Island as a renderer request names it (`HostIslandRef`). */
interface ExtensionIslandRef extends ExtensionSiteRef {
  readonly incarnation: number;
  readonly pluginId: string;
  readonly islandKey: string;
  readonly modulePath: string;
}

export interface ExtensionIslandMessage extends ExtensionIslandRef {
  /** `surface.post` data as JSON text. */
  readonly dataJson: string;
}

export interface ExtensionIslandFault extends ExtensionIslandRef {
  readonly phase: 'load' | 'render' | 'run';
  readonly reason: string;
}

/** Every method checks that `sessionId` names an existing session (`SESSION_NOT_FOUND`). */
export interface ExtensionRendererSurface {
  listEntries(sessionId: string): Promise<ExtensionEntryList>;
  render(
    input: ExtensionSiteRef & {
      readonly surface: string;
      readonly viewLease: string;
      readonly props?: unknown;
      readonly viewport?: { readonly width?: number; readonly height?: number };
      readonly epoch?: number;
    },
    signal?: AbortSignal,
  ): Promise<ExtensionSurfaceRender>;
  gesture(
    input: ExtensionSurfaceGesture,
  ): Promise<{ readonly ok: true } | { readonly stale: true }>;
  applied(input: ExtensionSiteRef & { readonly renderSeq: number }): Promise<void>;
  /** A renderer fallback (kept for `inspect`, never counted), or `reason: 'retry'`: 「重试」 of a paused site. */
  report(
    input: ExtensionSiteRef & {
      readonly renderSeq: number;
      readonly path: string;
      readonly reason: string;
      /** The renderer's specific cause, for `inspect`. */
      readonly detail?: string;
    },
  ): Promise<void>;
  /**
   * A renderer's answer to a stream `query`. An unknown, settled or foreign `requestId` fails with
   * `EXTENSION_QUERY_UNKNOWN`; a payload that does not fit the op with `EXTENSION_REQUEST_INVALID`.
   */
  answerQuery(input: ExtensionQueryAnswerInput): Promise<void>;
  /**
   * The user closed the plugin's pane tab: queues the `ui.close` hooks of that plugin only, and
   * returns without waiting for them.
   */
  closePane(input: {
    readonly sessionId: string;
    readonly pluginId: string;
    readonly id: string;
  }): Promise<void>;
  /**
   * The user ran a plugin command: resolves what the owning plugin's `command.run` hook answered,
   * for the renderer to show. A name no plugin registered in the session fails with
   * `COMMAND_UNKNOWN`.
   */
  runCommand(input: {
    readonly sessionId: string;
    readonly command: string;
    readonly args: string;
  }): Promise<CommandRunResult>;
  openStream(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<ExtensionSurfaceEvent>>;
  /**
   * The surface bundle of an Island the session's renderer mounts: `hash` must be the plugin's
   * current bundle there or the one it replaced within the grace period, else
   * `EXTENSION_ISLAND_BUNDLE_NOT_FOUND`.
   */
  islandBundle(input: {
    readonly sessionId: string;
    readonly pluginId: string;
    readonly hash: string;
  }): Promise<CompiledSurfaceBundle>;
  /** `surface.post`: what the owner's `ui.message` hooks answered, `propsJson` the first valid `props`. */
  islandMessage(
    input: ExtensionIslandMessage,
  ): Promise<{ readonly handled: boolean; readonly propsJson?: string }>;
  /** An Island failed in the window; `handled: false` when the incarnation is retired. */
  islandFault(input: ExtensionIslandFault): Promise<{ readonly handled: boolean }>;
}
