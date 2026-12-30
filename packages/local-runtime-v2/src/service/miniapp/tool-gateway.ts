import {
  miniAppPermissionVerdict,
  type MiniAppPermissionVerdict,
} from '@mavis/shared/miniapp-surface';

import {
  ConnectorGatewayError,
  type ConnectorToolHandle,
  type HostProcessConnectorCaller,
  type HostProcessConnectorGateway,
} from '../host-connector-system/index.js';
import {
  type MiniAppListedTool,
  type MiniAppMcpCallOutcome,
  type MiniAppMcpToolSource,
  type MiniAppToolApprovals,
  type MiniAppToolCallResult,
  type MiniAppToolCaller,
  type MiniAppToolDisposition,
  MiniAppToolError,
  type MiniAppToolGateway,
  type MiniAppToolInventory,
  type MiniAppToolJson,
  type MiniAppToolJsonObject,
  MINIAPP_TOOL_CALL_PERMISSION,
  type MiniAppToolPermissions,
  type MiniAppToolRequestResult,
  type MiniAppToolSession,
  MINIAPP_TOOL_REQUEST_MAX_NAMES,
} from './contracts.js';
import type { MiniAppGrants } from './grant/index.js';
import { raceWithSignal } from './process/host-connector/host-connector-abort.js';
import { isMiniAppToolNameWithinLimit } from './process/host-connector/host-connector-wire.js';
import {
  connectorDenied,
  currentMiniAppToolRules,
  judgeMiniAppToolCall,
  type MiniAppToolJudgedTarget,
  type MiniAppToolJudgement,
  requestMiniAppToolPermissions,
} from './tool-permission.js';

const DEFAULT_ABORT_GRACE_MS = 250;
const DEFAULT_CONNECTOR_CALL_TIMEOUT_MS = 30_000;
const DEFAULT_MCP_CALL_TIMEOUT_MS = 120_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000;

/** One log-only record per `context.tool.call` / `request`; never stored. */
interface MiniAppToolAuditEvent {
  readonly action?: 'request';
  readonly timestampMs: number;
  readonly invocationId: string;
  readonly callerKind: 'host-process';
  readonly pluginId: string;
  readonly processGeneration: string;
  readonly clientRequestId: string;
  readonly name: string;
  readonly kind?: 'mcp' | 'connector';
  readonly rule?: MiniAppToolJudgement['rule'];
  readonly grant?: MiniAppToolJudgement['grant'];
  readonly decision?: MiniAppToolJudgement['decision'];
  readonly ruleWriteFailed?: true;
  readonly outcome: 'completed' | 'tool_reported' | MiniAppToolDisposition;
  readonly code?: string;
  readonly durationMs: number;
}

interface MiniAppToolGatewayOptions {
  readonly connectorGateway: HostProcessConnectorGateway;
  readonly servingGrant?: (pluginId: string) =>
    | {
        readonly declared: boolean;
        readonly processGeneration: string;
      }
    | undefined;
  /** Every Plugin's published MCP tools. */
  readonly pluginMcp?: MiniAppMcpToolSource;
  /** User `mcp.json` servers and Host built-in servers. */
  readonly localMcp?: MiniAppMcpToolSource;
  /** Absent: every call counts as `ask`. */
  readonly permissions?: MiniAppToolPermissions;
  /**
   * This Mini App's grants, judged at every admission: the `tool:call` switch, denied
   * Connectors, and each tool's own grant, which "always allow" stores. Absent: the switch is
   * on, no Connector is denied, and nothing is remembered beyond the global rules.
   */
  readonly grants?: MiniAppGrants;
  /** Absent: an `ask` fails with `TOOL_APPROVAL_REQUIRED`. */
  readonly approvals?: MiniAppToolApprovals;
  readonly audit?: { record(event: MiniAppToolAuditEvent): void };
  readonly nowMs?: () => number;
  /** How long an aborted MCP call may take to report whether it dispatched. */
  readonly abortGraceMs?: number;
  /** Per-phase bounds: resolving and running each get the call bound, the prompt its own. */
  readonly timeouts?: {
    readonly connectorMs?: number;
    readonly mcpMs?: number;
    readonly approvalMs?: number;
  };
}

/** Host-side `context.tool`: the installed MCP and Connector tools, judged by the Host's rules. */
export function createMiniAppToolGateway(options: MiniAppToolGatewayOptions): MiniAppToolGateway {
  // Keep one session per process generation; a page request chooses the supervisor's serving one.
  const live = new Map<string, ToolSession>();
  return {
    open: (input) => {
      const key = liveSessionKey(input.caller.pluginId, input.caller.processGeneration);
      const session = new ToolSession(options, input.caller, () => {
        if (live.get(key) === session) live.delete(key);
      });
      live.set(key, session);
      return session;
    },
    requestForPlugin: async (input) => {
      const grant = options.servingGrant?.(input.pluginId);
      if (!grant) throw new MiniAppToolError('TOOL_UNAVAILABLE', 'not_dispatched', true);
      if (!grant.declared) {
        throw new MiniAppToolError(miniAppPermissionVerdict({ declared: false, enabled: false })!);
      }
      const session = live.get(liveSessionKey(input.pluginId, grant.processGeneration));
      if (!session) throw new MiniAppToolError('TOOL_UNAVAILABLE', 'not_dispatched', true);
      return session.request({ names: input.names, signal: input.signal });
    },
  };
}

function liveSessionKey(pluginId: string, processGeneration: string): string {
  return `${pluginId}\u0000${processGeneration}`;
}

type ResolvedTool = MiniAppToolJudgedTarget &
  (
    | { readonly kind: 'mcp'; readonly source: MiniAppMcpToolSource }
    | { readonly kind: 'connector'; readonly handle: ConnectorToolHandle }
  );

/** Listed tools before their current rule is attached. */
type UnjudgedTool = DistributiveOmit<MiniAppListedTool, 'permission'>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface SourceListing {
  readonly tools: readonly UnjudgedTool[];
  readonly targets: readonly ResolvedTool[];
  readonly partial: boolean;
}

type ConnectorListingOutcome =
  | { readonly ok: true; readonly listing: SourceListing }
  | { readonly ok: false; readonly error: unknown };

/** One Connector listing shared by every caller that needs it while it runs. */
interface SharedConnectorListing {
  /** Never rejects: every caller may have aborted before it settles. */
  readonly outcome: Promise<ConnectorListingOutcome>;
  readonly controller: AbortController;
  waiters: number;
}

/** Raised inside the session when one of its own phase bounds fired. */
class ToolPhaseTimeout extends Error {
  override readonly name = 'ToolPhaseTimeout';

  /** The verdict of the operation the bound interrupted, when it gave one. */
  constructor(readonly disposition?: MiniAppToolDisposition) {
    super('Mini App tool phase timed out');
  }
}

class ToolSession implements MiniAppToolSession {
  #targets = new Map<string, ResolvedTool>();
  #connectorListing: SharedConnectorListing | undefined;
  readonly #hostCaller: HostProcessConnectorCaller;

  constructor(
    private readonly options: MiniAppToolGatewayOptions,
    private readonly caller: MiniAppToolCaller,
    private readonly onRelease: () => void,
  ) {
    this.#hostCaller = { kind: 'host-process', ...caller };
  }

  admit(name: string): MiniAppToolError | undefined {
    const verdict = this.#switchVerdict();
    if (verdict) return new MiniAppToolError(verdict);
    return isMiniAppToolNameWithinLimit(name)
      ? undefined
      : new MiniAppToolError('INVALID_ARGUMENTS');
  }

  async list(input: {
    readonly signal: AbortSignal;
    readonly onDispatch: () => void;
  }): Promise<MiniAppToolInventory> {
    input.onDispatch();
    const listing = await this.#listAll(input.signal);
    // With `tool:call` off every call would be refused, whatever the rules say.
    const rules = this.#switchedOn()
      ? await currentMiniAppToolRules(this.#ports(), this.caller.pluginId, listing.targets)
      : undefined;
    const tools: MiniAppListedTool[] = [];
    for (const [index, tool] of listing.tools.entries()) {
      if (!listing.targets[index]) continue;
      tools.push({ ...tool, permission: rules ? (rules[index] ?? 'ask') : 'deny' });
    }
    return { tools, partial: listing.partial };
  }

  async request(
    input: Parameters<MiniAppToolSession['request']>[0],
  ): Promise<MiniAppToolRequestResult> {
    const startedAtMs = this.#nowMs();
    const names = isRequestNames(input.names) ? input.names : undefined;
    try {
      if (!names) throw new MiniAppToolError('INVALID_ARGUMENTS');
      // With `tool:call` off nothing could be allowed: answer deny without a prompt.
      const verdict = this.#switchVerdict();
      if (verdict) {
        this.#auditRequest(names, startedAtMs, 'completed', { code: verdict });
        return {
          permissions: Object.fromEntries(names.map((name) => [name, 'deny'])),
          approvalRequired: false,
        };
      }
      const targets = await this.#phase(input.signal, this.#timeouts().mcpMs, async (signal) => {
        const resolved: ResolvedTool[] = [];
        for (const name of names) resolved.push(await this.#resolve(name, signal));
        return resolved;
      });
      // The switch may have gone off while the last name was being listed; no prompt opens then.
      // A denied Connector is judged right before the prompt opens, so its tools never reach it.
      const afterResolve = this.#switchVerdict();
      if (afterResolve) throw new MiniAppToolError(afterResolve);
      const judgement: Pick<MiniAppToolJudgement, 'ruleWriteFailed'> = {};
      const result = await this.#phase(input.signal, this.#timeouts().approvalMs, (signal) =>
        requestMiniAppToolPermissions(this.#ports(), {
          targets,
          pluginId: this.caller.pluginId,
          signal,
          judgement,
        }),
      );
      this.#auditRequest(names, startedAtMs, 'completed', judgement);
      return result;
    } catch (error) {
      const failure = callFailure(error, false);
      this.#auditRequest(names ?? [], startedAtMs, failure.disposition, failure);
      throw failure.error;
    }
  }

  async call(input: Parameters<MiniAppToolSession['call']>[0]): Promise<MiniAppToolCallResult> {
    const startedAtMs = this.#nowMs();
    const judgement: MiniAppToolJudgement = {};
    let target: ResolvedTool | undefined;
    let dispatched = false;
    try {
      target = await this.#phase(input.signal, this.#callMs(input.name), (signal) =>
        this.#resolve(input.name, signal),
      );
      const resolved = target;
      await this.#phase(input.signal, this.#timeouts().approvalMs, (signal) =>
        judgeMiniAppToolCall(this.#ports(), {
          target: resolved,
          pluginId: this.caller.pluginId,
          arguments: input.arguments,
          signal,
          judgement,
        }),
      );
      if (input.signal.aborted) throw new MiniAppToolError('REQUEST_CANCELLED');
      // The switch, or the tool's Connector, may have been denied while the prompt was open.
      const verdict = this.#switchVerdict();
      if (verdict) throw new MiniAppToolError(verdict);
      if (connectorDenied(this.options.grants, this.caller.pluginId, resolved)) {
        throw new MiniAppToolError('PERMISSION_DENIED');
      }
      // Dispatch is not raced: each owner settles an abort itself and says whether it ran.
      const result = await this.#phase(
        input.signal,
        this.#callMs(input.name),
        (signal) =>
          this.#dispatch(resolved, input, signal, () => {
            input.onDispatch();
            dispatched = true;
          }),
        false,
      );
      this.#audit(input, { startedAtMs, judgement, target, outcome: toolOutcome(result) });
      return result;
    } catch (error) {
      const failure = callFailure(error, dispatched);
      this.#audit(input, {
        startedAtMs,
        judgement,
        target,
        outcome: failure.disposition,
        ...(failure.code ? { code: failure.code } : {}),
      });
      throw failure.error;
    }
  }

  release(): void {
    this.#targets = new Map();
    this.onRelease();
  }

  /**
   * A name absent from the last listing gets one fresh listing before it counts as unknown. The
   * `tool:call` switch is read here, at every admission of a call or request.
   */
  async #resolve(name: string, signal: AbortSignal): Promise<ResolvedTool> {
    const verdict = this.#switchVerdict();
    if (verdict) throw new MiniAppToolError(verdict);
    const target = this.#targets.get(name) ?? (await this.#refreshFor(name, signal));
    if (!target) throw new MiniAppToolError('INVALID_ARGUMENTS');
    return target;
  }

  async #refreshFor(name: string, signal: AbortSignal): Promise<ResolvedTool | undefined> {
    await this.#listAll(signal);
    return this.#targets.get(name);
  }

  async #listAll(signal: AbortSignal): Promise<SourceListing> {
    const settled = await Promise.allSettled([
      this.#listMcp(this.options.localMcp),
      this.#listMcp(this.options.pluginMcp),
      this.#listConnector(signal),
    ]);
    const listed = settled.flatMap((result) =>
      result.status === 'fulfilled' && result.value ? [result.value] : [],
    );
    const failure = settled.find((result) => result.status === 'rejected');
    if (listed.length === 0 && failure?.status === 'rejected') throw failure.reason;
    const merged = mergeListings(listed);
    this.#targets = new Map(merged.targets.map((target) => [target.name, target]));
    return { ...merged, partial: merged.partial || failure !== undefined };
  }

  async #listMcp(source: MiniAppMcpToolSource | undefined): Promise<SourceListing | undefined> {
    if (!source) return undefined;
    const inventory = await source.list();
    const tools: UnjudgedTool[] = [];
    const targets: ResolvedTool[] = [];
    let partial = inventory.partial;
    for (const tool of inventory.tools) {
      const inputSchema = toJson(tool.inputSchema);
      if (inputSchema === undefined || !isMiniAppToolNameWithinLimit(tool.name)) {
        partial = true;
        continue;
      }
      tools.push({
        name: tool.name,
        kind: 'mcp',
        server: tool.server,
        tool: tool.tool,
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema,
      });
      targets.push({
        name: tool.name,
        kind: 'mcp',
        owner: tool.server,
        tool: tool.tool,
        builtin: tool.builtin === true,
        source,
      });
    }
    return { tools, targets, partial };
  }

  /**
   * The Connector gateway keeps one inventory per process and each listing supersedes the
   * previous one's handles, so concurrent listings would invalidate each other's calls. Callers
   * share the listing in flight; it is aborted only when every caller has given up.
   */
  async #listConnector(signal: AbortSignal): Promise<SourceListing> {
    const listing = this.#connectorListing ?? this.#startConnectorListing();
    listing.waiters += 1;
    try {
      const outcome = await raceWithSignal(listing.outcome, signal);
      if (!outcome.ok) throw outcome.error;
      return outcome.listing;
    } finally {
      listing.waiters -= 1;
      if (listing.waiters === 0 && signal.aborted) {
        if (this.#connectorListing === listing) this.#connectorListing = undefined;
        listing.controller.abort(signal.reason);
      }
    }
  }

  #startConnectorListing(): SharedConnectorListing {
    const controller = new AbortController();
    const listing: SharedConnectorListing = {
      outcome: this.#runConnectorListing(controller.signal, () => listing),
      controller,
      waiters: 0,
    };
    this.#connectorListing = listing;
    return listing;
  }

  async #runConnectorListing(
    signal: AbortSignal,
    self: () => SharedConnectorListing,
  ): Promise<ConnectorListingOutcome> {
    try {
      return { ok: true, listing: await this.#fetchConnectorInventory(signal) };
    } catch (error) {
      return { ok: false, error };
    } finally {
      if (this.#connectorListing === self()) this.#connectorListing = undefined;
    }
  }

  async #fetchConnectorInventory(signal: AbortSignal): Promise<SourceListing> {
    // Every connected provider: the account's Connector grants are the only provider filter.
    const inventory = await this.options.connectorGateway.list({
      providerAllowlist: 'all',
      caller: this.#hostCaller,
      signal,
    });
    const tools: UnjudgedTool[] = [];
    const targets: ResolvedTool[] = [];
    let partial = inventory.partial;
    for (const tool of inventory.tools) {
      const inputSchema = parseJson(tool.inputSchemaJson);
      // The child rejects the whole list over one oversized name; skip it like a bad schema.
      if (inputSchema === undefined || !isMiniAppToolNameWithinLimit(tool.runtimeToolName)) {
        partial = true;
        continue;
      }
      tools.push({
        name: tool.runtimeToolName,
        kind: 'connector',
        provider: tool.provider,
        tool: tool.providerToolName,
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema,
      });
      targets.push({
        name: tool.runtimeToolName,
        kind: 'connector',
        owner: tool.provider,
        tool: tool.providerToolName,
        builtin: false,
        handle: tool.handle,
      });
    }
    return { tools, targets, partial };
  }

  #dispatch(
    target: ResolvedTool,
    input: Parameters<MiniAppToolSession['call']>[0],
    signal: AbortSignal,
    onDispatch: () => void,
  ): Promise<MiniAppToolCallResult> {
    return target.kind === 'connector'
      ? this.#callConnector(target, input, signal, onDispatch)
      : this.#callMcp(target.source, input, signal, onDispatch);
  }

  /** A handle superseded by another listing never reached the Connector: relist once, retry once. */
  async #callConnector(
    target: Extract<ResolvedTool, { kind: 'connector' }>,
    input: Parameters<MiniAppToolSession['call']>[0],
    signal: AbortSignal,
    onDispatch: () => void,
  ): Promise<MiniAppToolCallResult> {
    try {
      return await this.#callConnectorOnce(target.handle, input, signal, onDispatch);
    } catch (error) {
      if (!isStaleHandle(error)) throw error;
    }
    const fresh = await this.#refreshFor(input.name, signal);
    if (fresh?.kind !== 'connector') throw new MiniAppToolError('TOOL_REF_STALE');
    try {
      return await this.#callConnectorOnce(fresh.handle, input, signal, onDispatch);
    } catch (error) {
      if (isStaleHandle(error)) throw new MiniAppToolError('TOOL_REF_STALE');
      throw error;
    }
  }

  async #callConnectorOnce(
    handle: ConnectorToolHandle,
    input: Parameters<MiniAppToolSession['call']>[0],
    signal: AbortSignal,
    onDispatch: () => void,
  ): Promise<MiniAppToolCallResult> {
    if (signal.aborted) throw signal.reason;
    onDispatch();
    const result = await raceWithSignal(
      this.options.connectorGateway.call({
        handle,
        arguments: input.arguments,
        caller: this.#hostCaller,
        hostRequest: { clientRequestId: input.clientRequestId, invocationId: input.invocationId },
        signal,
      }),
      signal,
    );
    if (result.isError) {
      throw new ConnectorGatewayError(
        'CONNECTOR_PROVIDER_ERROR',
        'Connector provider reported an error',
        'provider_reported',
        input.invocationId,
      );
    }
    const value = parseJson(result.resultJson ?? 'null');
    if (value === undefined) {
      throw new MiniAppToolError('TOOL_OUTCOME_UNKNOWN', 'unknown_after_dispatch');
    }
    return { kind: 'connector', value };
  }

  async #callMcp(
    source: MiniAppMcpToolSource,
    input: Parameters<MiniAppToolSession['call']>[0],
    signal: AbortSignal,
    onDispatch: () => void,
  ): Promise<MiniAppToolCallResult> {
    onDispatch();
    const outcome = await settleWithAbortGrace(
      source.call({
        pluginId: this.caller.pluginId,
        name: input.name,
        arguments: input.arguments,
        signal,
      }),
      signal,
      this.options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS,
    );
    return projectMcpOutcome(outcome);
  }

  /**
   * Runs one phase under its own bound and the caller's cancellation. A fired bound becomes
   * `ToolPhaseTimeout`; the error the operation settles with is kept otherwise.
   */
  async #phase<T>(
    signal: AbortSignal,
    timeoutMs: number,
    operation: (signal: AbortSignal) => Promise<T>,
    race = true,
  ): Promise<T> {
    const bound = new AbortController();
    const timer = setTimeout(() => bound.abort(new ToolPhaseTimeout()), Math.max(1, timeoutMs));
    timer.unref();
    const combined = AbortSignal.any([signal, bound.signal]);
    try {
      // Never start an operation the race would not subscribe to.
      if (race) combined.throwIfAborted();
      const running = operation(combined);
      return await (race ? raceWithSignal(running, combined) : running);
    } catch (error) {
      if (!bound.signal.aborted || signal.aborted) throw error;
      throw new ToolPhaseTimeout(errorDisposition(error));
    } finally {
      clearTimeout(timer);
    }
  }

  #callMs(name: string): number {
    const timeouts = this.#timeouts();
    return name.startsWith('connector__') ? timeouts.connectorMs : timeouts.mcpMs;
  }

  #timeouts() {
    const timeouts = this.options.timeouts;
    return {
      connectorMs: timeouts?.connectorMs ?? DEFAULT_CONNECTOR_CALL_TIMEOUT_MS,
      mcpMs: timeouts?.mcpMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS,
      approvalMs: timeouts?.approvalMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    };
  }

  #switchedOn(): boolean {
    const grants = this.options.grants;
    return !grants || grants.judge(this.caller.pluginId, MINIAPP_TOOL_CALL_PERMISSION) !== 'deny';
  }

  #switchVerdict(): MiniAppPermissionVerdict | null {
    return miniAppPermissionVerdict({ declared: true, enabled: this.#switchedOn() });
  }

  #nowMs(): number {
    return (this.options.nowMs ?? Date.now)();
  }

  #ports() {
    return {
      permissions: this.options.permissions,
      approvals: this.options.approvals,
      grants: this.options.grants,
    };
  }

  #auditRequest(
    names: readonly string[],
    startedAtMs: number,
    outcome: MiniAppToolAuditEvent['outcome'],
    detail: { readonly code?: string; readonly ruleWriteFailed?: boolean } = {},
  ): void {
    const { code, ruleWriteFailed } = detail;
    const finishedAtMs = this.#nowMs();
    try {
      this.options.audit?.record({
        action: 'request',
        timestampMs: finishedAtMs,
        invocationId: '',
        callerKind: 'host-process',
        ...this.caller,
        clientRequestId: '',
        name: names.join(','),
        ...(ruleWriteFailed ? { ruleWriteFailed: true as const } : {}),
        outcome,
        ...(code ? { code } : {}),
        durationMs: finishedAtMs - startedAtMs,
      });
    } catch {
      // Audit is log-only.
    }
  }

  #audit(
    input: Parameters<MiniAppToolSession['call']>[0],
    result: {
      readonly startedAtMs: number;
      readonly judgement: MiniAppToolJudgement;
      readonly target: ResolvedTool | undefined;
      readonly outcome: MiniAppToolAuditEvent['outcome'];
      readonly code?: string;
    },
  ): void {
    const { startedAtMs, judgement, target, outcome, code } = result;
    const finishedAtMs = this.#nowMs();
    try {
      this.options.audit?.record({
        timestampMs: finishedAtMs,
        invocationId: input.invocationId,
        callerKind: 'host-process',
        ...this.caller,
        clientRequestId: input.clientRequestId,
        name: input.name,
        ...(target ? { kind: target.kind } : {}),
        ...(judgement.rule ? { rule: judgement.rule } : {}),
        ...(judgement.grant ? { grant: judgement.grant } : {}),
        ...(judgement.decision ? { decision: judgement.decision } : {}),
        ...(judgement.ruleWriteFailed ? { ruleWriteFailed: true as const } : {}),
        outcome,
        ...(code ? { code } : {}),
        durationMs: finishedAtMs - startedAtMs,
      });
    } catch {
      // Audit is log-only; a failing logger must not change the call outcome.
    }
  }
}

/** First source wins a runtime name, the order an Agent turn assembles them in. */
function mergeListings(listings: readonly SourceListing[]): SourceListing {
  const names = new Set<string>();
  const tools: UnjudgedTool[] = [];
  const targets: ResolvedTool[] = [];
  let partial = false;
  for (const listing of listings) {
    partial ||= listing.partial;
    listing.tools.forEach((tool, index) => {
      const target = listing.targets[index];
      if (!target || names.has(tool.name)) return;
      names.add(tool.name);
      tools.push(tool);
      targets.push(target);
    });
  }
  return { tools, targets, partial };
}

function isRequestNames(value: readonly unknown[]): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MINIAPP_TOOL_REQUEST_MAX_NAMES &&
    new Set(value).size === value.length &&
    value.every(isMiniAppToolNameWithinLimit)
  );
}

function toolOutcome(result: MiniAppToolCallResult): 'completed' | 'tool_reported' {
  return result.kind === 'mcp' && result.isError ? 'tool_reported' : 'completed';
}

/**
 * A fired phase bound is `TOOL_TIMEOUT`; whether it may have run is the disposition, and only
 * a timeout before dispatch is safe to retry. Other errors keep their own verdict.
 */
function callFailure(
  error: unknown,
  dispatched: boolean,
): {
  readonly error: unknown;
  readonly disposition: MiniAppToolDisposition;
  readonly code?: string;
} {
  const fallback: MiniAppToolDisposition = dispatched ? 'unknown_after_dispatch' : 'not_dispatched';
  if (error instanceof ToolPhaseTimeout) {
    const disposition = error.disposition ?? fallback;
    return {
      error: new MiniAppToolError('TOOL_TIMEOUT', disposition, disposition === 'not_dispatched'),
      disposition,
      code: 'TOOL_TIMEOUT',
    };
  }
  const code =
    error instanceof MiniAppToolError || error instanceof ConnectorGatewayError
      ? error.code
      : undefined;
  return { error, disposition: errorDisposition(error) ?? fallback, ...(code ? { code } : {}) };
}

function errorDisposition(error: unknown): MiniAppToolDisposition | undefined {
  if (error instanceof MiniAppToolError) return error.disposition;
  if (!(error instanceof ConnectorGatewayError)) return undefined;
  return error.outcome === 'not_dispatched' ? 'not_dispatched' : 'unknown_after_dispatch';
}

function isStaleHandle(error: unknown): boolean {
  return (
    error instanceof ConnectorGatewayError &&
    error.code === 'CONNECTOR_TOOL_HANDLE_INVALID' &&
    error.outcome === 'not_dispatched'
  );
}

/** An MCP refusal keeps its disposition; content that is not plain JSON is an unknown outcome. */
function projectMcpOutcome(
  outcome: MiniAppMcpCallOutcome,
): Extract<MiniAppToolCallResult, { kind: 'mcp' }> {
  if (!outcome.ok) {
    throw new MiniAppToolError(
      outcome.code,
      outcome.disposition,
      outcome.code === 'MCP_SERVER_UNAVAILABLE',
    );
  }
  const content = toJson(outcome.content);
  const structuredContent =
    outcome.structuredContent === undefined ? undefined : toJson(outcome.structuredContent);
  if (!Array.isArray(content) || (outcome.structuredContent && !isJsonObject(structuredContent))) {
    throw new MiniAppToolError('TOOL_OUTCOME_UNKNOWN', 'unknown_after_dispatch');
  }
  return {
    kind: 'mcp',
    isError: outcome.isError,
    content,
    ...(isJsonObject(structuredContent) ? { structuredContent } : {}),
  };
}

/**
 * An aborted MCP call usually settles at once and says whether it dispatched; a call that does
 * not settle within the grace period is abandoned with the abort reason.
 */
async function settleWithAbortGrace<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  graceMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let rejectAbandoned: (reason: unknown) => void = () => undefined;
  const abandoned = new Promise<never>((_resolve, reject) => {
    rejectAbandoned = reject;
  });
  const onAbort = () => {
    timer = setTimeout(() => rejectAbandoned(signal.reason), Math.max(0, graceMs));
    timer.unref();
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([operation, abandoned]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function parseJson(json: string): MiniAppToolJson | undefined {
  try {
    return JSON.parse(json) as MiniAppToolJson;
  } catch {
    return undefined;
  }
}

/** Plain-JSON copy; `undefined` when the value cannot cross the process boundary as JSON. */
function toJson(value: unknown): MiniAppToolJson | undefined {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? undefined : (JSON.parse(json) as MiniAppToolJson);
  } catch {
    return undefined;
  }
}

function isJsonObject(value: MiniAppToolJson | undefined): value is MiniAppToolJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
