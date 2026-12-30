import type { LocalRuntimeConfig } from '../../../infra/config/types.js';
import type { LocalPermissionService } from '../contracts.js';
import {
  LocalPermissionRuleError,
  LocalPermissionRuleStore,
  serializeLocalPermissionRule,
} from '../rules/rules.js';
import { buildLocalPermissionRuleContents } from '../host-rules.js';
import {
  readPermissionDecision,
  type LocalPermissionDecision,
  type ChannelPermissionOutboundPort,
} from '../request-contracts.js';
import {
  json,
  makeId,
  notFound,
  readFirstString,
  readJsonBody,
  readRecord,
  safeJsonStringify,
} from '../../../infra/transport/host-http.js';
import { readLocalPermissionMode } from '../request-contracts.js';
import type { MetricsClient } from '../../../infra/logging/metrics.js';
import type { GlobalEventPublisher } from '../../../infra/events/global-events.js';
import type { LocalPermissionApprovalService } from '../approval.service.js';
import {
  buildPermissionToolDescription,
  type LocalPermissionRequestInput,
} from './permission-request-helpers.js';
import { findProtectedRootDenial } from '../protected-roots/protected-roots.js';
import { liveRuntimeStateProtectedRoots } from '../protected-roots/runtime-state.js';
import { writesPaths } from '../protected-roots/write-targets.js';

export interface LocalPermissionRouteContext {
  agentName: string;
  configGetter: () => LocalRuntimeConfig;
  nowMs: () => number;
  permissionRules: LocalPermissionRuleStore;
  permissionService: LocalPermissionService;
  /**
   * The homes the runtime keeps for an Agent, which its Turns read without
   * asking; the check route grants them too, so both reach one verdict.
   */
  agentHomeDirectories?: (agentName: string) => readonly string[];
  approvalService: LocalPermissionApprovalService;
  publishGlobalEvent: GlobalEventPublisher;
  /**
   * Optional outbound hook that mirrors `permission.ask` to bound IM
   * conversations through the core `LocalChannelPermissionBridge`. Invoked
   * fire-and-forget at registration time: the bridge owns its own try/catch
   * so a platform render failure can never block (or fail) the permission
   * registration / wait flow.
   */
  channelPermissionOutbound?: ChannelPermissionOutboundPort;
  /** Optional metrics sink — see `permission-metrics.ts`. Absent = noop. */
  metricsClient?: MetricsClient;
}

interface LocalPermissionRouteInput {
  ctx: LocalPermissionRouteContext;
  method: string;
  request: Request;
  parts: string[];
  url: URL;
}

export async function routeLocalPermissionApi(
  ...args: [LocalPermissionRouteContext, string, Request, string[], URL]
): Promise<Response> {
  const [ctx, method, request, parts, url] = args;
  return routeLocalPermissionApiInput({ ctx, method, request, parts, url });
}

async function routeLocalPermissionApiInput(input: LocalPermissionRouteInput): Promise<Response> {
  const { ctx, method, request, parts, url } = input;
  try {
    const primary = await routePrimaryPermissionApi({ ctx, method, request, parts, url });
    if (primary) return primary;
  } catch (err) {
    if (err instanceof LocalPermissionRuleError) {
      return json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
  const secondary = await routeSecondaryPermissionApi({ ctx, method, request, parts });
  if (secondary) return secondary;
  return notFound(`/permission/${parts.slice(1).join('/')}`);
}

async function routeSecondaryPermissionApi(input: {
  ctx: LocalPermissionRouteContext;
  method: string;
  request: Request;
  parts: string[];
}): Promise<Response | undefined> {
  const { ctx, method, request, parts } = input;
  if (method === 'GET' && parts[1] === 'requests') {
    return json({ requests: ctx.approvalService.listPending() });
  }
  if (method === 'DELETE' && parts[1] === 'requests' && parts[2]) {
    ctx.approvalService.dismiss(parts[2]);
    return json({ success: true });
  }
  if (method === 'POST' && parts[1] === 'batch-reply') {
    return replyLocalPermissionBatch(ctx, request);
  }
  return undefined;
}

async function routePrimaryPermissionApi(input: {
  ctx: LocalPermissionRouteContext;
  method: string;
  request: Request;
  parts: string[];
  url: URL;
}): Promise<Response | undefined> {
  const { ctx, method, request, parts, url } = input;
  if (method === 'GET' && parts[1] === 'rules') return listLocalPermissionRules(ctx, url);
  if (method === 'POST' && parts[1] === 'check') return checkLocalPermission(ctx, request);
  if (method === 'POST' && parts[1] === 'update') {
    await ctx.permissionRules.applyUpdate(await readJsonBody(request));
    return json({ success: true });
  }
  return undefined;
}

async function listLocalPermissionRules(
  ctx: LocalPermissionRouteContext,
  url: URL,
): Promise<Response> {
  const rules = await ctx.permissionRules.listRules({
    source: url.searchParams.get('source'),
    agentName: url.searchParams.get('agentName'),
    sessionId: url.searchParams.get('sessionId'),
  });
  return json({
    rules: rules.map(serializeLocalPermissionRule),
    mode: readLocalPermissionMode(ctx.configGetter().permissionMode),
  });
}

async function checkLocalPermission(
  ctx: LocalPermissionRouteContext,
  request: Request,
): Promise<Response> {
  const body = await readJsonBody(request);
  const toolName = readFirstString(body, ['tool_name', 'toolName']);
  if (!toolName) return json({ error: 'Missing tool_name' }, { status: 400 });
  const input = readRecord(body.input);
  const sessionId = readFirstString(body, ['session_id', 'sessionId']);
  const agentName = readFirstString(body, ['agent_name', 'agentName']);
  const protectedDenial = await checkProtectedRootHttpDenial(ctx, {
    toolName,
    toolInput: input,
    sessionId,
    agentName,
  });
  if (protectedDenial) return json(protectedDenial);
  const permissionMode = readLocalPermissionMode(ctx.configGetter().permissionMode);
  // Decision brain: ported agent-core PermissionService.
  const decision = await ctx.permissionService.checkPermission({
    toolName,
    input,
    agentName,
    sessionId,
    permissionModeOverride: permissionMode,
    ...agentHomeGrant(ctx, agentName),
  });
  if (decision.behavior === 'deny' || decision.behavior === 'allow') {
    return json({ behavior: decision.behavior, reason: decision.reason });
  }
  if (!sessionId) {
    return json({ behavior: decision.behavior, reason: decision.reason });
  }
  return beginSessionPermissionCheckResponse(ctx, {
    body,
    sessionId,
    agentName,
    toolName,
    input,
    decision,
  });
}

function beginSessionPermissionCheckResponse(
  ctx: LocalPermissionRouteContext,
  params: {
    readonly body: Record<string, unknown>;
    readonly sessionId: string;
    readonly agentName: string | undefined;
    readonly toolName: string;
    readonly input: Record<string, unknown>;
    readonly decision: Awaited<ReturnType<LocalPermissionService['checkPermission']>>;
  },
): Response {
  const { body, sessionId, agentName, toolName, input, decision } = params;
  const pending = ctx.approvalService.begin({
    sessionId,
    agentName: agentName ?? ctx.agentName,
    turnId: readFirstString(body, ['turn_id', 'turnId']) ?? makeId('turn'),
    toolName,
    toolInput: safeJsonStringify(input),
    toolDescription: buildPermissionToolDescription(input),
    ruleContents: decision.ruleContents ?? buildLocalPermissionRuleContents(toolName, input),
    ...(decision.ruleMatchers ? { ruleMatchers: [...decision.ruleMatchers] } : {}),
    persistWholeToolRuleOnReply: true,
    reason: decision.reason,
    ...(decision.permissionMode ? { permissionMode: decision.permissionMode } : {}),
    ...(decision.askSource ? { askSource: decision.askSource } : {}),
  });
  return json({
    behavior: 'ask',
    reason: decision.reason,
    requestId: pending.requestId,
    request_id: pending.requestId,
  });
}

async function checkProtectedRootHttpDenial(
  ctx: LocalPermissionRouteContext,
  params: {
    readonly toolName: string;
    readonly toolInput: Readonly<Record<string, unknown>>;
    readonly sessionId: string | undefined;
    readonly agentName: string | undefined;
  },
): Promise<{ readonly behavior: 'deny'; readonly reason: string } | undefined> {
  const { toolName, toolInput, sessionId, agentName } = params;
  if (!writesPaths(toolName)) return undefined;
  const dataDir = ctx.configGetter().dataDir?.trim();
  if (!dataDir) return undefined;
  const workspaceDir = await ctx.permissionService.resolveWorkingDirectory?.(sessionId, agentName);
  return findProtectedRootDenial(
    liveRuntimeStateProtectedRoots(dataDir),
    workspaceDir ? { workspaceDir } : undefined,
    { toolName, toolInput },
  );
}

/** The Agent's homes, granted as its Turns grant them. */
function agentHomeGrant(
  ctx: LocalPermissionRouteContext,
  agentName: string | undefined,
): { readonly sessionOwnedReadablePaths?: readonly string[] } {
  const homes = agentName ? (ctx.agentHomeDirectories?.(agentName) ?? []) : [];
  return homes.length > 0 ? { sessionOwnedReadablePaths: homes } : {};
}

async function replyLocalPermissionBatch(
  ctx: LocalPermissionRouteContext,
  request: Request,
): Promise<Response> {
  const body = await readJsonBody(request);
  const decision = readPermissionDecision(body);
  if (!decision) {
    return json(
      { error: 'Invalid permission decision; expected allowAlways, allowOnce, or deny.' },
      { status: 400 },
    );
  }
  const requestIds = Array.isArray(body.requestIds) ? body.requestIds.filter(isString) : [];
  // Per-item permission.processed / permission.skipped logs are emitted inside
  // replyLocalPermissionRequests below (higher fidelity than a summary line).
  const { processed, skipped } = await replyLocalPermissionRequests(ctx, requestIds, decision);
  return json({ processed, skipped });
}

export async function replyLocalPermissionRequests(
  ctx: LocalPermissionRouteContext,
  requestIds: string[],
  decision: LocalPermissionDecision,
  fromRemoteControl = false,
): Promise<{ processed: string[]; skipped: string[] }> {
  return ctx.approvalService.reply(requestIds, decision, fromRemoteControl);
}

export function abortLocalPermissionRequests(
  ctx: LocalPermissionRouteContext,
  sessionId: string,
): void {
  ctx.approvalService.abortSession(sessionId);
}

/** Hosted-v2 approval port over the shared local approval service. */
export function requestLocalPermissionApproval(
  ctx: LocalPermissionRouteContext,
  input: LocalPermissionRequestInput,
  signal?: AbortSignal,
): Promise<LocalPermissionDecision> {
  return ctx.approvalService.begin(input, signal).promise;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}
