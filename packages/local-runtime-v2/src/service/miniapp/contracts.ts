import type { MiniAppInspectDiagnostics } from '@mavis/agent-extension/miniapp-diagnostics';
import type { MiniAppAgentCapability, MiniAppSurfaceWindow } from '@mavis/shared/miniapp-surface';

import type { MiniAppMemoryHostEventCode, MiniAppRuntimeCapacity } from './memory/contracts.js';

export type { MiniAppSurfaceWindow };

/** Request header carrying the per-process loopback credential. Its value is Host-private. */
export {
  MINIAPP_LOOPBACK_TOKEN_HEADER,
  hasMiniAppCapability,
  miniAppDeprecationWarning,
} from '@mavis/shared/miniapp-surface';

/** Host-reserved path answered by the child guard; the whole `/__mavis/` prefix is reserved. */
export const MINIAPP_LOOPBACK_HEALTH_PATH = '/__mavis/health';

export type MiniAppHostConnectorPolicy =
  | { readonly kind: 'deny-all' }
  | { readonly kind: 'allowlist'; readonly providers: readonly string[] };

/**
 * Derived from manifest `permissions.agent` / `permissions.session` (or the older
 * `agentAccess`); absent or empty means deny-all. `maxConcurrent` is the manifest
 * `agentConcurrency` (runs of this plugin at once), defaulted by the candidate.
 */
export type MiniAppAgentPolicy =
  | { readonly kind: 'deny-all' }
  | {
      readonly kind: 'allowlist';
      readonly capabilities: readonly MiniAppAgentCapability[];
      readonly maxConcurrent: number;
    };

/**
 * Derived from manifest `toolAccess`; absent or empty means deny-all. `call` only lets the Mini App
 * ask: every call is still judged by the Host's global permission rules.
 */
export type MiniAppToolPolicy =
  | { readonly kind: 'deny-all' }
  | { readonly kind: 'allowlist'; readonly capabilities: readonly 'call'[] };

interface MiniAppCandidateBase {
  readonly pluginId: string;
  readonly packageRoot: string;
  readonly packageDigest: string;
  readonly clientDigest: string;
  readonly surfacePath: string;
  readonly surfaceWindow?: MiniAppSurfaceWindow;
}

export interface ProcessMiniAppCandidate extends MiniAppCandidateBase {
  readonly lifecycle: 'on-demand';
  readonly nodeDigest: string;
  readonly nodeEntry: string;
  readonly mcpEndpoints: readonly {
    readonly id: string;
    readonly path: string;
  }[];
  readonly hostConnectorPolicy: MiniAppHostConnectorPolicy;
  /** Optional so existing fixtures stay valid; missing is treated as deny-all. */
  readonly agentPolicy?: MiniAppAgentPolicy;
  /** Optional like `agentPolicy`; missing is treated as deny-all. */
  readonly toolPolicy?: MiniAppToolPolicy;
}

/** Process-only package contract consumed by the PluginSystem composition layer. */
export type MiniAppCandidate = ProcessMiniAppCandidate;

export interface MiniAppRuntimeExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly shutdownRequested: boolean;
}

export interface MiniAppHostConnectorQuiesceAttempt {
  readonly result: Promise<'drained' | 'busy'>;
  /** Re-opens admission after a non-destructive pre-PONR failure. */
  resume(): boolean;
  /**
   * Irreversibly retires the drained Connector binding before root shutdown. `force` retires a
   * quiesce that did not drain; its in-flight requests are aborted.
   */
  commit(options?: { readonly force?: boolean }): Promise<void>;
}

export interface MiniAppHostConnectorSession {
  startHandshake(): void;
  activate(): void;
  beginQuiesce(input: {
    readonly deadlineMs: number;
    readonly signal?: AbortSignal;
  }): MiniAppHostConnectorQuiesceAttempt;
  retire(): Promise<void>;
  close(): Promise<void>;
}

export interface MiniAppIpcMessage {
  readonly type: 'miniapp:connector';
  readonly payload: unknown;
}

export interface MiniAppIpcTransport {
  readonly connected?: boolean;
  send(message: MiniAppIpcMessage, callback: (error: Error | null) => void): boolean;
  on(event: 'message' | 'disconnect' | 'error', listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface MiniAppHostConnectorSessionFactory {
  create(input: {
    readonly pluginId: string;
    readonly processGeneration: string;
    readonly providers: readonly string[];
    /** Missing is treated as deny-all; the child's `agent` and `session` clients refuse locally. */
    readonly agentPolicy?: MiniAppAgentPolicy;
    /** Missing is treated as deny-all; the child's `tool` client refuses locally. */
    readonly toolPolicy?: MiniAppToolPolicy;
    readonly transport: MiniAppIpcTransport;
    readonly onFatal: (error: Error) => void;
  }): MiniAppHostConnectorSession;
}

export interface MiniAppRuntimeLogEvent {
  readonly processGeneration: string;
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly message: string;
  readonly byteLength: number;
  readonly fieldKeys: readonly string[];
}

export interface MiniAppRuntimeLogEntry extends MiniAppRuntimeLogEvent {
  readonly sequence: number;
  readonly atMs: number;
  readonly miniAppGeneration: string;
}

export interface MiniAppNodeRuntime {
  readonly processGeneration: string;
  readonly nodeDigest: string;
  readonly port: number;
  readonly origin: string;
  /** Host-private credential; never projected into views, inspect, logs, or diagnostics. */
  readonly loopbackToken: string;
  readonly hostConnectorSession?: MiniAppHostConnectorSession;
  readonly closed: Promise<MiniAppRuntimeExit>;
  stop(): Promise<{ readonly proven: boolean }>;
}

/** Application-only coordinates for loading the current page; never part of MiniAppStatus. */
export interface MiniAppLaunchCredential {
  readonly processGeneration: string;
  readonly origin: string;
  readonly loopbackToken: string;
}

export interface MiniAppNodeRuntimeFactory {
  prepare(input: {
    readonly candidate: ProcessMiniAppCandidate;
    /** First spawned process identity; port retries renew it. Use the returned runtime.processGeneration. */
    readonly processGeneration: string;
    /** Host-internal; fires synchronously right before a process with a renewed generation is spawned; carries no token. */
    readonly onProcessGeneration?: (processGeneration: string) => void;
    readonly preferredPort?: number;
    readonly signal: AbortSignal;
    readonly onLog: (event: MiniAppRuntimeLogEvent) => void;
  }): Promise<MiniAppNodeRuntime>;
  /** Device limit and the plugins whose direct root (or spawn reservation) holds a slot now. */
  capacity(): MiniAppRuntimeCapacity;
}

export interface MiniAppPersistedState {
  readonly pluginId: string;
  readonly acceptedSourceDigest: string;
  readonly clientDigest: string;
  readonly nodeDigest: string;
  readonly preferredPort?: number;
  readonly lastErrorJson?: string;
  readonly updatedAtMs: number;
}

export interface MiniAppStateStore {
  read(pluginId: string): MiniAppPersistedState | undefined;
  list(): readonly MiniAppPersistedState[];
  write(state: MiniAppPersistedState): void;
  remove(pluginId: string): void;
}

export interface MiniAppPublishedView {
  readonly pluginId: string;
  readonly miniAppGeneration: string;
  readonly packageRoot: string;
  readonly packageDigest: string;
  readonly clientDigest: string;
  readonly surfacePath: string;
  readonly surfaceWindow?: MiniAppSurfaceWindow;
  readonly nodeDigest: string;
  readonly processGeneration?: string;
  readonly lifecycle: 'on-demand';
  readonly origin?: string;
}

export interface PreparedMiniAppTransition {
  readonly candidate: MiniAppCandidate;
  readonly target: MiniAppPublishedView;
  /** Host-private credential for `target.origin`; present exactly when the target has an origin. */
  readonly loopbackToken?: string;
  readonly willPublishCold: boolean;
  commit(): Promise<MiniAppPublishedView>;
  rollback(): Promise<void>;
  finalize(): Promise<void>;
}

export interface PreparedMiniAppDisableTransition {
  readonly pluginId: string;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  finalize(): Promise<void>;
}

export interface PreparedMiniAppStopTransition {
  readonly pluginId: string;
  readonly target: MiniAppPublishedView;
  commit(): Promise<MiniAppPublishedView>;
  rollback(): Promise<void>;
  finalize(): Promise<void>;
}

export interface MiniAppPreparationOptions {
  /** Starts the direct Node root for an explicit open/publish/restart operation. */
  readonly forceStart?: boolean;
  /** Starts an absent root without stopping or draining any existing runtime owner. */
  readonly startIfCold?: boolean;
  readonly signal?: AbortSignal;
  /** Absolute wall-clock deadline for pre-PONR managed and Connector drain. */
  readonly deadlineMs?: number;
}

export interface MiniAppStopOptions {
  readonly signal?: AbortSignal;
  /** Absolute wall-clock deadline for pre-PONR managed and Connector drain. */
  readonly deadlineMs?: number;
}

export interface MiniAppStatus {
  readonly pluginId: string;
  readonly phase:
    | 'inactive'
    | 'cold'
    | 'active'
    | 'preparing'
    | 'disabled'
    | 'failed'
    | 'quarantined';
  readonly active?: MiniAppPublishedView;
  readonly retiringGenerationIds: readonly string[];
  readonly failureCode?: string;
  readonly logs: readonly MiniAppRuntimeLogEntry[];
  readonly diagnostics?: MiniAppInspectDiagnostics;
}

interface MiniAppPublicationCoordinator {
  prepare(
    candidate: MiniAppCandidate,
    options?: MiniAppPreparationOptions,
  ): Promise<PreparedMiniAppTransition>;
  prepareDisable(pluginId: string): Promise<PreparedMiniAppDisableTransition>;
  prepareStop(
    pluginId: string,
    options?: MiniAppStopOptions,
  ): Promise<PreparedMiniAppStopTransition>;
  canReusePreparedPackage(input: {
    readonly pluginId: string;
    readonly packageDigest: string;
    readonly clientDigest: string;
    readonly nodeDigest: string;
  }): boolean;
  disable(pluginId: string): Promise<void>;
  stop(pluginId: string, options?: MiniAppStopOptions): Promise<void>;
}

export interface MiniAppSupervisor extends MiniAppPublicationCoordinator {
  ready(): Promise<void>;
  /** Synchronous, side-effect-free fence for an operation on a managed runtime endpoint. */
  assertCurrentRun(input: { readonly pluginId: string; readonly runId: string }): undefined;
  /** Credential of the accepting runtime for the Application launch path only. */
  launchCredential(pluginId: string): MiniAppLaunchCredential | undefined;
  /** 正在服务的代际对 tool 的声明；没有正在服务的代际（含强制替换空窗、未 accepting、view 与 runtime 代际不符）→ undefined */
  servingToolGrant(
    pluginId: string,
  ): { readonly declared: boolean; readonly processGeneration: string } | undefined;
  /** Appends a fixed memory-management event to the plugin's latest run diagnostics. */
  recordMemoryEvent(pluginId: string, code: MiniAppMemoryHostEventCode): void;
  inspect(pluginId?: string): readonly MiniAppStatus[];
  /** Host-only: true while an owner can run or runtime cleanup has not been proven complete. */
  hasRuntimeCustody(pluginId: string): boolean;
  /** Fires after an accepting runtime exits without a requested shutdown. */
  onRuntimeExit(listener: (event: { readonly pluginId: string }) => void): () => void;
  /**
   * Fires once per run, when every backend of the plugin is proven gone and no start is in flight.
   * That can be before the transition that stopped the last one settles, so `inspect` may still
   * show it. A start requested before then keeps the run for as long as it can still happen; a start
   * that reacts to the exit or stop which ended it, such as a restart, opens a new run.
   */
  onRunEnded(listener: (event: { readonly pluginId: string }) => void): () => void;
  /** Physical Node backend occupancy, read from the Node runtime (the only authoritative count). */
  capacity(): MiniAppRuntimeCapacity;
  close(): Promise<void>;
}

export interface MiniAppSupervisorOptions {
  readonly stateStore: MiniAppStateStore;
  readonly nodeRuntime: MiniAppNodeRuntimeFactory;
  readonly logger?: { error(fields: Record<string, unknown>, message: string): void };
  readonly verifyCandidate: (candidate: MiniAppCandidate) => Promise<boolean>;
  readonly nowMs?: () => number;
  readonly makeMiniAppGeneration?: () => string;
  readonly makeProcessGeneration?: () => string;
  readonly closeTimeoutMs?: number;
  readonly logCapacity?: number;
}

// ---- context.tool: installed MCP and Connector tools, judged by the Host's rules ----

type JsonPrimitive = null | boolean | number | string;
export type MiniAppToolJson =
  | JsonPrimitive
  | { readonly [key: string]: MiniAppToolJson }
  | readonly MiniAppToolJson[];
export type MiniAppToolJsonObject = { readonly [key: string]: MiniAppToolJson };

/** `name` is the runtime name an Agent sees (`mcp__<server>__<tool>`, `connector__<provider>__<tool>`). */
export type MiniAppListedTool =
  | {
      readonly name: string;
      readonly kind: 'mcp';
      readonly server: string;
      readonly tool: string;
      readonly description?: string;
      readonly inputSchema: MiniAppToolJson;
      /** What a call would meet now; informational, every call is judged again. */
      readonly permission: MiniAppToolRuleVerdict;
    }
  | {
      readonly name: string;
      readonly kind: 'connector';
      readonly provider: string;
      readonly tool: string;
      readonly description?: string;
      readonly inputSchema: MiniAppToolJson;
      readonly permission: MiniAppToolRuleVerdict;
    };

export const MINIAPP_TOOL_REQUEST_MAX_NAMES = 10;

export interface MiniAppToolRequestResult {
  /** The state of every requested name after the prompt; the Host never trusts it back. */
  readonly permissions: Readonly<Record<string, MiniAppToolRuleVerdict>>;
  /** Some tool needed a prompt and nobody could be asked. */
  readonly approvalRequired: boolean;
}

export interface MiniAppToolInventory {
  readonly tools: readonly MiniAppListedTool[];
  /** Some source could not be listed; the listed tools are still callable. */
  readonly partial: boolean;
}

/** An MCP `isError` result is a successful call: the tool's own error text stays in `content`. */
export type MiniAppToolCallResult =
  | { readonly kind: 'connector'; readonly value: MiniAppToolJson }
  | {
      readonly kind: 'mcp';
      readonly isError: boolean;
      readonly content: readonly MiniAppToolJson[];
      readonly structuredContent?: MiniAppToolJsonObject;
    };

export type MiniAppToolDisposition = 'not_dispatched' | 'unknown_after_dispatch';

/** Tool error codes name the cause; whether anything reached the tool is the `disposition`. */
export type MiniAppToolErrorCode =
  | 'INVALID_ARGUMENTS'
  | 'NOT_PERMITTED'
  | 'PERMISSION_DENIED'
  | 'TOOL_APPROVAL_REQUIRED'
  | 'TOOL_UNAVAILABLE'
  | 'TOOL_TIMEOUT'
  | 'TOOL_REF_STALE'
  | 'TOOL_RESULT_TOO_LARGE'
  | 'TOOL_OUTCOME_UNKNOWN'
  | 'MCP_SERVER_UNAVAILABLE'
  | 'REQUEST_CANCELLED';

/** The only text a Mini App sees for a tool error; Host detail stays in Host logs. */
export const MINIAPP_TOOL_ERROR_MESSAGES: Readonly<Record<MiniAppToolErrorCode, string>> = {
  INVALID_ARGUMENTS: 'Mini App tool name or arguments are invalid; list tools again',
  NOT_PERMITTED: 'Mini App tool access is not permitted',
  PERMISSION_DENIED: 'The user denied this Mini App permission to call the tool',
  TOOL_APPROVAL_REQUIRED: 'Mini App tool call needs user approval and nobody can approve it now',
  TOOL_UNAVAILABLE: 'Mini App tools are unavailable for this generation',
  TOOL_TIMEOUT: 'Mini App tool request timed out',
  TOOL_REF_STALE: 'Mini App tool is no longer available; list tools again',
  TOOL_RESULT_TOO_LARGE: 'Mini App tool result exceeds the response frame limit',
  TOOL_OUTCOME_UNKNOWN: 'Mini App tool outcome is unknown after dispatch',
  MCP_SERVER_UNAVAILABLE: 'MCP server is unavailable',
  REQUEST_CANCELLED: 'Mini App tool request was cancelled',
};

/**
 * Tool-level refusal or outcome. Connector failures keep their `ConnectorGatewayError`; the wire
 * layer maps both to the Host Connector error shape.
 */
export class MiniAppToolError extends Error {
  override readonly name = 'MiniAppToolError';

  constructor(
    readonly code: MiniAppToolErrorCode,
    readonly disposition: MiniAppToolDisposition = 'not_dispatched',
    readonly retryable = false,
  ) {
    super(MINIAPP_TOOL_ERROR_MESSAGES[code]);
  }
}

export interface MiniAppToolCaller {
  readonly pluginId: string;
  readonly processGeneration: string;
}

/** Per-generation view held by the Host Connector session. */
export interface MiniAppToolSession {
  /** Synchronous name check run before the call is admitted. */
  admit(name: string): MiniAppToolError | undefined;
  list(input: {
    readonly signal: AbortSignal;
    readonly onDispatch: () => void;
  }): Promise<MiniAppToolInventory>;
  call(input: {
    readonly name: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly invocationId: string;
    readonly clientRequestId: string;
    /** Cancellation only; the session bounds its own phases (see `timeouts`). */
    readonly signal: AbortSignal;
    /** Called once the request is handed to its Connector or MCP owner. */
    readonly onDispatch: () => void;
  }): Promise<MiniAppToolCallResult>;
  /** Asks the user once for "always allow" on the named tools that are still `ask`. */
  request(input: {
    /** Validated by the session: 1–10 distinct bounded names, else `INVALID_ARGUMENTS`. */
    readonly names: readonly unknown[];
    readonly signal: AbortSignal;
  }): Promise<MiniAppToolRequestResult>;
  release(): void;
}

export interface MiniAppToolGateway {
  open(input: { readonly caller: MiniAppToolCaller }): MiniAppToolSession;
  /**
   * The page's `tool.request`: runs on the plugin's serving process session, so it needs the same
   * `toolAccess` grant. No serving session is `TOOL_UNAVAILABLE`.
   */
  requestForPlugin(input: {
    readonly pluginId: string;
    readonly names: readonly unknown[];
    readonly signal: AbortSignal;
  }): Promise<MiniAppToolRequestResult>;
}

/** One tool of an MCP source; `name` is its runtime name. */
export interface MiniAppMcpTool {
  readonly name: string;
  readonly server: string;
  readonly tool: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Host built-in tools; Agent turns run them without a permission check, so does `context.tool`. */
  readonly builtin?: boolean;
}

export type MiniAppMcpCallOutcome =
  | {
      readonly ok: true;
      readonly isError: boolean;
      readonly content: readonly unknown[];
      readonly structuredContent?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly ok: false;
      readonly code: Extract<
        MiniAppToolErrorCode,
        | 'TOOL_REF_STALE'
        | 'MCP_SERVER_UNAVAILABLE'
        | 'REQUEST_CANCELLED'
        | 'TOOL_TIMEOUT'
        | 'TOOL_OUTCOME_UNKNOWN'
      >;
      readonly disposition: MiniAppToolDisposition;
    };

/**
 * Narrow port over one owner of MCP tools: Plugin MCP (`PluginMcpRuntime`) or the user `mcp.json`
 * and built-in servers (`LocalMcpService`). `call` says whether the request provably never left.
 */
export interface MiniAppMcpToolSource {
  list(): Promise<{ readonly tools: readonly MiniAppMcpTool[]; readonly partial: boolean }>;
  call(input: {
    /** The calling Mini App, for the owner's own logs. */
    readonly pluginId: string;
    readonly name: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  }): Promise<MiniAppMcpCallOutcome>;
}

export type MiniAppToolRuleVerdict = 'allow' | 'deny' | 'ask';

/** The permission switch a Mini App's tool calls need, in the permission panel's id form. */
export const MINIAPP_TOOL_CALL_PERMISSION = 'tool:call';

/** The rules as read at one moment; judging against it reads nothing more. */
export interface MiniAppToolRuleSnapshot {
  check(name: string, input: Readonly<Record<string, unknown>>): MiniAppToolRuleVerdict;
}

/**
 * The Agent permission rules as they apply to a Mini App: only global rules and the global
 * permission mode, because a Node call belongs to no Agent or session.
 */
export interface MiniAppToolPermissions {
  /** Reads the rules for this check alone, so each call sees a rule added since the last one. */
  check(name: string, input: Readonly<Record<string, unknown>>): Promise<MiniAppToolRuleVerdict>;
  /** Reads the rules once to judge many tools, as `list()` and `request()` do. */
  snapshot(): Promise<MiniAppToolRuleSnapshot>;
}

export type MiniAppToolApprovalDecision = 'allowOnce' | 'allowAlways' | 'deny';

interface MiniAppToolApprovalItem {
  readonly name: string;
  readonly kind: 'mcp' | 'connector';
  /** The MCP server or the Connector provider. */
  readonly owner: string;
  readonly tool: string;
  /** Bounded JSON of the call arguments, for display only; absent for `request`. */
  readonly argumentsPreview?: string;
}

/**
 * `call`: one tool, answered allow once / always allow / deny. `request`: several tools the
 * user ticks one by one, answered "always allow" for the ticked ones (`names`) or deny.
 */
interface MiniAppToolApprovalRequest {
  readonly mode: 'call' | 'request';
  readonly pluginId: string;
  readonly tools: readonly MiniAppToolApprovalItem[];
}

type MiniAppToolApprovalAnswer =
  | { readonly decision: MiniAppToolApprovalDecision; readonly names?: readonly string[] }
  | 'unavailable';

/** Host-owned approval prompt; Mini App code has no hook into it. */
export interface MiniAppToolApprovals {
  /** `unavailable` when no visible Host window can show the prompt. */
  request(
    input: MiniAppToolApprovalRequest & { readonly signal: AbortSignal },
  ): Promise<MiniAppToolApprovalAnswer>;
}
