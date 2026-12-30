import path from 'node:path';
import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';
import type { ResolvedAgentCapabilities } from '@mavis/config';
import type { AgentCoordinationConfig } from '@mavis/shared/agent-coordination';
import type {
  LocalMavisAgentAdapter,
  LocalMavisCronAdapter,
  LocalMavisSessionAdapter,
  LocalTaskFileAdapter,
  LocalAppManageAdapter,
  LocalSessionManageAdapter,
  LocalSidebarManageAdapter,
  LocalSidebarToolsAdapter,
  LocalUiRequestAdapter,
  LocalCodeReviewAdapter,
  LocalImNotifyAdapter,
  LocalSandboxBashExecutionPort,
} from '@mavis/agent-tools/desktop';
import {
  buildChannelPermissionOrigin,
  canonicalPath,
  matchesPermissionPathPattern,
  requestLocalPermissionApproval,
  type LocalPermissionRouteContext,
} from '../../permission/index.js';
import { buildLocalTurnToolSources, type LocalTurnToolSources } from './local-native-tools.js';
import {
  buildLocalTaskAdapter,
  buildLocalTaskAppendAdapter,
  shouldEnableLocalTaskTool,
} from '../../team/index.js';
import type { LocalTaskRunnerHostWithSessionLookup } from '../../team/index.js';
import { resolveAgentPromptSurface } from '@mavis/harness';
import { isPeekSession } from '../../session-system/index.js';
import type { LocalTurnToolSourcesInput } from './local-turn-tool-sources.types.js';
import type { DesktopTurnCapabilityView } from './desktop-turn-capabilities.js';

/**
 * Runtime owners whose users reach managed web tools (native web_search, the
 * web_fetch server reader). Diagnostic and unknown owners read pages locally.
 */
const MANAGED_WEB_TOOL_OWNERS = new Set(['electron', 'tui', 'cli']);

/** Product capabilities consumed by tool assembly, independent of HTTP delivery. */
interface LocalTurnToolHost extends LocalTaskRunnerHostWithSessionLookup {
  readonly skillRuntime?: LocalTurnToolSourcesInput['skillRuntime'];
  readonly authContextGetter?: () => LocalTurnToolSourcesInput['authContext'];
  readonly authContextInvalidator?: LocalTurnToolSourcesInput['authContextInvalidator'];
  readonly routingContextGetter?: LocalTurnToolSourcesInput['routingContextGetter'];
  readonly fetchImpl?: typeof fetch;
  readonly matrixLogger?: LocalTurnToolSourcesInput['matrixLogger'];
  /** 封控期 mcode-tools 替身目录；前台 Bash 工具每个新子进程读一次。 */
  readonly accountHoldBashShimDir?: LocalTurnToolSourcesInput['accountHoldBashShimDir'];
  /** 被动得知：网关响应带 40321 时把包体交给封控状态服务。 */
  readonly accountHoldReporter?: LocalTurnToolSourcesInput['accountHoldReporter'];
  /** Runtime-wide web_fetch router; absent only on minimal test hosts. */
  readonly webFetchRouter?: LocalTurnToolSourcesInput['webFetchAdapter'];
  readonly mcpService: LocalTurnToolSourcesInput['mcpService'];
  readonly memoryFacade?: LocalTurnToolSourcesInput['memoryFacade'];
  readonly metrics?: LocalTurnToolSourcesInput['metrics'];
  getRuntimeOwnerKind(): string;
  supportsInteraction(capability: 'questionnaireReply' | 'permissionPrompt'): boolean;
  questionnaireServiceDeps(): NonNullable<LocalTurnToolSourcesInput['questionnaireContext']>;
  permissionRouteContext?(): LocalPermissionRouteContext;
  emitBusEvent: LocalTurnToolSourcesInput['emitBusEvent'];
}

interface TurnScopedPermissionDecisions {
  check(input: {
    readonly permissionMode?: 'default' | 'auto' | 'bypassPermissions' | 'off';
    readonly sessionId: string;
    readonly turnId: string;
    readonly agentName: string;
    readonly model: string;
    readonly toolName: string;
    readonly toolInput: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
    readonly trustedExactWritePaths: readonly string[];
  }): Promise<{
    readonly behavior: 'allow' | 'ask' | 'deny';
    readonly reason: string;
    readonly ruleContents?: readonly string[];
    readonly ruleMatchers?: readonly import('@mavis/permission').PermissionRuleMatcher[];
  }>;
}

function buildProtectedDestinationAuthorizer(
  input: HostTurnToolSourcesInput,
): LocalTurnToolSourcesInput['authorizeProtectedDestination'] {
  if (!input.host.permissionRouteContext && !input.permissionDecisions) return undefined;
  return async (
    destinationPath: string,
    fallbackReason: string,
    signal?: AbortSignal,
    toolContext?: import('@mavis/agent-tools/desktop').LocalRuntimeToolContext,
  ): Promise<boolean> => {
    signal?.throwIfAborted();
    const ctx = input.host.permissionRouteContext?.();
    return authorizeSpaceDownloadDestination(ctx, input, destinationPath, {
      fallbackReason,
      ...(signal ? { signal } : {}),
      ...(toolContext ? { toolContext } : {}),
    });
  };
}

async function authorizeSpaceDownloadDestination(
  ctx: LocalPermissionRouteContext | undefined,
  input: HostTurnToolSourcesInput,
  destinationPath: string,
  options: {
    readonly fallbackReason: string;
    readonly signal?: AbortSignal;
    readonly toolContext?: import('@mavis/agent-tools/desktop').LocalRuntimeToolContext;
  },
): Promise<boolean> {
  const decision = await evaluateSpaceDownloadDestinationPolicy(
    ctx,
    input,
    destinationPath,
    options.signal,
  );
  if (!decision || decision.behavior === 'deny') return false;
  if (decision.behavior === 'allow') return true;
  const canonicalDest = canonicalPath(path.resolve(destinationPath));
  if (await canReuseSpaceDownloadApproval(ctx, input, destinationPath, canonicalDest)) {
    return true;
  }
  if (!ctx || !input.host.supportsInteraction('permissionPrompt')) {
    return false;
  }
  return promptSpaceDownloadDestinationApproval(ctx, input, {
    destinationPath,
    canonicalDest,
    decision,
    fallbackReason: options.fallbackReason,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.toolContext ? { toolContext: options.toolContext } : {}),
  });
}

async function canReuseSpaceDownloadApproval(
  ctx: LocalPermissionRouteContext | undefined,
  input: HostTurnToolSourcesInput,
  destinationPath: string,
  canonicalDest: string,
): Promise<boolean> {
  if (!ctx) return false;
  if (
    !hasRecordedSpaceDownloadApproval(ctx, input.session.sessionId, destinationPath, canonicalDest)
  ) {
    return false;
  }
  return hasUnoverriddenExactSpaceDownloadAllowRule(ctx, input, destinationPath, canonicalDest);
}

async function evaluateSpaceDownloadDestinationPolicy(
  ctx: LocalPermissionRouteContext | undefined,
  input: HostTurnToolSourcesInput,
  destinationPath: string,
  signal?: AbortSignal,
) {
  if (input.permissionDecisions) {
    return input.permissionDecisions.check({
      sessionId: input.session.sessionId,
      turnId: input.turnId ?? 'space_download',
      agentName: input.resourceAgentName,
      model: '',
      toolName: 'space_download',
      toolInput: { local_path: destinationPath },
      ...(signal ? { signal } : {}),
      trustedExactWritePaths: [],
    });
  }
  if (!ctx) return undefined;
  const configuredMode = ctx.configGetter().permissionMode as string | undefined;
  return ctx.permissionService.checkPermission({
    toolName: 'space_download',
    sessionId: input.session.sessionId,
    agentName: input.resourceAgentName,
    input: { local_path: destinationPath },
    ...(configuredMode === 'dontAsk' ? { permissionModeOverride: 'dontAsk' } : {}),
  });
}

function hasRecordedSpaceDownloadApproval(
  ctx: LocalPermissionRouteContext,
  sessionId: string,
  destinationPath: string,
  canonicalDest: string,
): boolean {
  return (
    ctx.approvalService.hasSessionUserApproval(sessionId, 'space_download', canonicalDest) ||
    ctx.approvalService.hasSessionUserApproval(
      sessionId,
      'space_download',
      path.resolve(destinationPath),
    )
  );
}

async function hasUnoverriddenExactSpaceDownloadAllowRule(
  ctx: LocalPermissionRouteContext,
  input: HostTurnToolSourcesInput,
  destinationPath: string,
  canonicalDest: string,
): Promise<boolean> {
  try {
    const rules = await ctx.permissionRules.listRules({
      sessionId: input.session.sessionId,
      agentName: input.resourceAgentName,
    });
    const resolvedDest = path.resolve(destinationPath);
    if (rules.some((rule) => isSpaceDownloadAskOrDenyRule(rule, resolvedDest, canonicalDest))) {
      return false;
    }
    return rules.some((rule) => isExactSpaceDownloadAllowRule(rule, resolvedDest, canonicalDest));
  } catch {
    return false;
  }
}

function isSpaceDownloadAskOrDenyRule(
  rule: Awaited<ReturnType<LocalPermissionRouteContext['permissionRules']['listRules']>>[number],
  resolvedDest: string,
  canonicalDest: string,
): boolean {
  if (rule.ruleBehavior !== 'ask' && rule.ruleBehavior !== 'deny') return false;
  const { toolName } = rule.ruleValue;
  if (toolName !== 'space_download' && toolName !== 'fs') return false;
  return spaceDownloadRuleValueCoversTarget(rule.ruleValue, resolvedDest, canonicalDest);
}

function spaceDownloadRuleValueCoversTarget(
  ruleValue: Awaited<
    ReturnType<LocalPermissionRouteContext['permissionRules']['listRules']>
  >[number]['ruleValue'],
  resolvedDest: string,
  canonicalDest: string,
): boolean {
  const { matcher, ruleContent } = ruleValue;
  if (!matcher) {
    const trimmed = ruleContent?.trim();
    return !trimmed || matchesDownloadRulePattern(trimmed, resolvedDest, canonicalDest);
  }
  if (matcher.kind === 'tool') return true;
  if (matcher.kind !== 'path') return false;
  if (matcher.actions && !matcher.actions.includes('write')) return false;
  return matchesDownloadRulePattern(matcher.pattern.trim(), resolvedDest, canonicalDest);
}

function matchesDownloadRulePattern(
  pattern: string,
  resolvedDest: string,
  canonicalDest: string,
): boolean {
  return (
    matchesPermissionPathPattern(resolvedDest, pattern) ||
    matchesPermissionPathPattern(canonicalDest, pattern)
  );
}

function isExactSpaceDownloadAllowRule(
  rule: Awaited<ReturnType<LocalPermissionRouteContext['permissionRules']['listRules']>>[number],
  resolvedDest: string,
  canonicalDest: string,
): boolean {
  if (rule.source !== 'session' || rule.ruleBehavior !== 'allow') return false;
  const { toolName } = rule.ruleValue;
  if (toolName !== 'space_download' && toolName !== 'fs') return false;
  const rawPattern = readWritePathRulePattern(rule.ruleValue);
  if (!rawPattern || /[*?]/.test(rawPattern)) return false;
  return matchesDownloadRulePattern(rawPattern, resolvedDest, canonicalDest);
}

function readWritePathRulePattern(
  ruleValue: Awaited<
    ReturnType<LocalPermissionRouteContext['permissionRules']['listRules']>
  >[number]['ruleValue'],
): string | undefined {
  const { matcher, ruleContent } = ruleValue;
  if (!matcher) return ruleContent?.trim();
  if (matcher.kind !== 'path') return undefined;
  if (matcher.actions && !matcher.actions.includes('write')) return undefined;
  return matcher.pattern.trim();
}

async function promptSpaceDownloadDestinationApproval(
  ctx: LocalPermissionRouteContext,
  input: HostTurnToolSourcesInput,
  target: {
    readonly destinationPath: string;
    readonly canonicalDest: string;
    readonly decision: {
      readonly reason: string;
      readonly ruleContents?: readonly string[];
      readonly ruleMatchers?: readonly import('@mavis/permission').PermissionRuleMatcher[];
    };
    readonly fallbackReason: string;
    readonly signal?: AbortSignal;
    readonly toolContext?: import('@mavis/agent-tools/desktop').LocalRuntimeToolContext;
  },
): Promise<boolean> {
  const { signal } = target;
  const reply = await requestLocalPermissionApproval(
    ctx,
    buildSpaceDownloadApprovalInput(input, target),
    signal,
  );
  if (signal?.aborted) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }
  return reply === 'allowOnce' || reply === 'allowAlways';
}

function buildSpaceDownloadApprovalInput(
  input: HostTurnToolSourcesInput,
  target: {
    readonly destinationPath: string;
    readonly canonicalDest: string;
    readonly decision: {
      readonly reason: string;
      readonly ruleContents?: readonly string[];
      readonly ruleMatchers?: readonly import('@mavis/permission').PermissionRuleMatcher[];
    };
    readonly fallbackReason: string;
    readonly toolContext?: import('@mavis/agent-tools/desktop').LocalRuntimeToolContext;
  },
) {
  const { destinationPath, canonicalDest, decision, fallbackReason, toolContext } = target;
  const origin = buildChannelPermissionOrigin(toolContext?.channelContext);
  return {
    sessionId: toolContext?.sessionId ?? input.session.sessionId,
    agentName: input.resourceAgentName,
    turnId: toolContext?.turnId ?? input.turnId ?? 'space_download',
    toolName: 'space_download',
    toolInput: JSON.stringify({ local_path: destinationPath }),
    toolDescription: destinationPath,
    ruleContents: decision.ruleContents?.length ? [...decision.ruleContents] : [canonicalDest],
    ...(decision.ruleMatchers ? { ruleMatchers: [...decision.ruleMatchers] } : {}),
    persistWholeToolRuleOnReply: false,
    reason: decision.reason || fallbackReason,
    ...(origin ? { origin } : {}),
    ...spaceDownloadPtcFields(toolContext),
  };
}

function spaceDownloadPtcFields(
  toolContext: import('@mavis/agent-tools/desktop').LocalRuntimeToolContext | undefined,
) {
  return {
    ...(toolContext?.parentToolCallId ? { parentToolCallId: toolContext.parentToolCallId } : {}),
    ...(toolContext?.ptcParentDescription
      ? { parentToolDescription: toolContext.ptcParentDescription }
      : {}),
  };
}

export type BuildOwnerTurnToolSourcesInput = {
  session: LocalSessionRecord;
  /** Turn whose tools are assembled; absent for non-Turn catalogs. */
  turnId?: string;
  resourceAgentName: string;
  excludeAgentResources?: boolean;
  expectedAgentInstanceId?: string;
  skipAgentResolution?: boolean;
  builtinCapabilities?: ResolvedAgentCapabilities;
  toolsDisabled: boolean;
  /** Frozen Computer Use capability for this Turn. */
  computerUseActive?: boolean;
  /** Host-owned Mini App Tool is present for this exact execution surface. */
  miniappAvailable?: boolean;
  pptPreviewAvailable?: boolean;
  /** Desktop plugin discovery tools are exposed for this local conversation turn. */
  pluginRecommendationAvailable?: boolean;
  memoryEnabled?: boolean;
  memoryReadEnabled?: boolean;
  memoryWriteEnabled?: boolean;
  /** Per-Turn Agent profile gate; user/global Memory remains available. */
  memoryAgentScopeEnabled?: boolean;
  /** Canonical-first Runtime Memory aliases from the rendered Agent profile. */
  memoryReadAgentNames?: readonly string[];
  cronEnabled?: boolean;
  desktopCapabilities?: DesktopTurnCapabilityView;
  codeReviewAdapter?: LocalCodeReviewAdapter;
  disabledBuiltinSkillNames?: readonly string[];
  resumeCodexAvailable?: boolean;
  sandboxOperationsFactory?: LocalSandboxBashExecutionPort;
  /**
   * Trusted built-in coordinator capabilities; absent for every ordinary Agent.
   * The Skill catalog and the `skill` tool both gate on it, so it has to survive
   * every hop that rebuilds this input.
   */
  coordination?: AgentCoordinationConfig;
  /** Turn-scoped permission decisions carrying Bunny / SSH task effective mode overrides. */
  permissionDecisions?: TurnScopedPermissionDecisions;
};

export type OwnerTurnToolSources = LocalTurnToolSources;

/**
 * Exposes only raw v1 product-domain tool sources to the hosted v2 runtime.
 * Final model gates, MCP disclosure and catalog ordering stay in AgentRuntime.
 */
type HostTurnToolSourcesInput = BuildOwnerTurnToolSourcesInput & {
  host: LocalTurnToolHost;
  mavisAgentAdapter: LocalMavisAgentAdapter;
  mavisCronAdapter?: LocalMavisCronAdapter;
  mavisSessionAdapter: LocalMavisSessionAdapter;
  taskFileAdapter?: LocalTaskFileAdapter;
  bunnySshAssignmentEnabled?: boolean;
  sidebarToolsAdapter?: LocalSidebarToolsAdapter;
  sidebarManageAdapter?: LocalSidebarManageAdapter;
  sessionManageAdapter?: LocalSessionManageAdapter;
  appManageAdapter?: LocalAppManageAdapter;
  /** Capabilities only the desktop window has; absent on hosts without one. */
  uiRequestAdapter?: LocalUiRequestAdapter;
  imNotifyAdapter?: LocalImNotifyAdapter;
};

export async function buildLocalTurnToolSourcesForHost(
  input: HostTurnToolSourcesInput,
): Promise<OwnerTurnToolSources> {
  const runtimeConfig = input.host.configGetter();
  const memoryAgentScopeEnabled =
    input.excludeAgentResources || input.session.sessionKind === 'task'
      ? false
      : input.memoryAgentScopeEnabled;
  const sources = await buildLocalTurnToolSources({
    skillRuntime: input.host.skillRuntime,
    toolsDisabled: input.toolsDisabled,
    dataDir: runtimeConfig.dataDir,
    configGetter: input.host.configGetter,
    ...(input.host.permissionRouteContext
      ? { authorizeProtectedDestination: buildProtectedDestinationAuthorizer(input) }
      : {}),
    workspaceRoot: input.session.workspaceDir,
    agentName: input.resourceAgentName,
    ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
    ...(input.expectedAgentInstanceId
      ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
      : {}),
    ...(input.skipAgentResolution ? { skipAgentResolution: true } : {}),
    sessionId: input.session.sessionId,
    turnId: input.turnId,
    authContext: input.host.authContextGetter?.(),
    ...liveAuthSources(input.host),
    routingContextGetter: input.host.routingContextGetter,
    fetchImpl: input.host.fetchImpl,
    matrixLogger: input.host.matrixLogger,
    ...accountHoldSources(input.host),
    ...managedWebToolSources(input.host),
    mcpService: input.host.mcpService,
    questionnaireContext: input.host.supportsInteraction('questionnaireReply')
      ? input.host.questionnaireServiceDeps()
      : undefined,
    emitBusEvent: (type, payload) => input.host.emitBusEvent(type, payload),
    enableTaskTool: shouldEnableLocalTaskTool(input.session),
    bashAdapter: input.host.backgroundTasks.buildBashAdapter(
      input.session,
      input.sandboxOperationsFactory,
    ),
    sandboxOperationsFactory: input.sandboxOperationsFactory,
    taskAdapter: buildLocalTaskAdapter(input.host, input.session),
    taskAppendAdapter: buildLocalTaskAppendAdapter(input.host),
    taskControlAdapter: input.host.backgroundTaskService,
    memoryFacade: input.host.memoryFacade,
    memoryEnabled: input.memoryEnabled ?? runtimeConfig.memory?.enabled !== false,
    memoryReadEnabled: input.memoryReadEnabled,
    memoryWriteEnabled: input.memoryWriteEnabled,
    ...optionalResourceSelectors(input, memoryAgentScopeEnabled),
    metrics: input.host.metrics,
    ...optionalHostMetrics(input.host),
    ...hostProductToolAdapters(input),
    ...optionalToolCapabilities(input, input.host.getRuntimeOwnerKind()),
  });
  observeToolCatalog(input, sources);
  return sources;
}

function hostProductToolAdapters(input: HostTurnToolSourcesInput) {
  return {
    mavisAgentAdapter: input.mavisAgentAdapter,
    ...(input.cronEnabled !== false && input.mavisCronAdapter
      ? { mavisCronAdapter: input.mavisCronAdapter }
      : {}),
    mavisSessionAdapter: input.mavisSessionAdapter,
    ...(input.taskFileAdapter ? { taskFileAdapter: input.taskFileAdapter } : {}),
    ...(input.bunnySshAssignmentEnabled ? { bunnySshAssignmentEnabled: true } : {}),
    sidebarToolsAdapter: input.sidebarToolsAdapter,
    sidebarManageAdapter: input.sidebarManageAdapter,
    sessionManageAdapter: input.sessionManageAdapter,
    appManageAdapter: input.appManageAdapter,
    uiRequestAdapter: input.uiRequestAdapter,
    ...optionalImNotify(input),
  };
}

/**
 * Diagnostic and unknown owners keep native web_search off and read pages with
 * the plain local client (the tool assembly default when no adapter is given).
 */
function managedWebToolSources(
  host: LocalTurnToolHost,
): Pick<LocalTurnToolSourcesInput, 'webFetchAdapter' | 'nativeWebSearchEnabled'> {
  if (!MANAGED_WEB_TOOL_OWNERS.has(host.getRuntimeOwnerKind())) {
    return { nativeWebSearchEnabled: false };
  }
  return {
    nativeWebSearchEnabled: true,
    ...(host.webFetchRouter ? { webFetchAdapter: host.webFetchRouter } : {}),
  };
}

/**
 * Passes the host getter itself, not its result: the host swaps in a new auth
 * object on every token refresh, so website_deploy must read it per request
 * instead of the Turn-start snapshot in `authContext`.
 */
function liveAuthSources(host: LocalTurnToolHost) {
  return {
    ...(host.authContextGetter ? { authContextGetter: host.authContextGetter } : {}),
    ...(host.authContextInvalidator ? { authContextInvalidator: host.authContextInvalidator } : {}),
  };
}

/**
 * 封控相关的宿主输入，整体展开。
 *
 * 这条链路（组合根 → host → 这里 → 前台 Bash 工具）每一层都手写对象字面量，
 * 漏一个可选字段整条链就断，而各层自己的单测照样全绿。集中成一个展开，
 * 新增封控输入时只需要改这一处。
 */
function accountHoldSources(host: LocalTurnToolHost) {
  return {
    ...(host.accountHoldBashShimDir ? { accountHoldBashShimDir: host.accountHoldBashShimDir } : {}),
    ...(host.accountHoldReporter ? { accountHoldReporter: host.accountHoldReporter } : {}),
  };
}

/** Native tool behaviour counters, omitted entirely when the host wires no metrics sink. */
function optionalHostMetrics(host: LocalTurnToolHost) {
  return host.metricsClient ? { metricsClient: host.metricsClient } : {};
}

function optionalResourceSelectors(
  input: BuildOwnerTurnToolSourcesInput,
  memoryAgentScopeEnabled: boolean | undefined,
) {
  return {
    ...(memoryAgentScopeEnabled === undefined ? {} : { memoryAgentScopeEnabled }),
    ...(input.memoryReadAgentNames === undefined
      ? {}
      : { memoryReadAgentNames: input.memoryReadAgentNames }),
  };
}

/** Proactive IM notification, omitted entirely on hosts without a bound IM subsystem. */
function optionalImNotify(input: { imNotifyAdapter?: LocalImNotifyAdapter }) {
  return input.imNotifyAdapter ? { imNotifyAdapter: input.imNotifyAdapter } : {};
}

const NO_INLINE_ACTION_SESSION_KINDS: ReadonlySet<string | undefined> = new Set([
  'channel',
  'cron',
]);

export interface InlineActionSessionFacts {
  readonly sessionKind?: string;
  readonly sessionType?: string;
  readonly parentSessionId?: string | null;
  readonly visibility?: string;
  readonly purpose?: string | null;
}

export function supportsInlineActions(
  session: InlineActionSessionFacts,
  runtimeOwnerKind: string | undefined,
): boolean {
  return (
    runtimeOwnerKind === 'electron' &&
    !NO_INLINE_ACTION_SESSION_KINDS.has(session.sessionKind) &&
    !isPeekSession(session as Parameters<typeof isPeekSession>[0])
  );
}

export function supportsInteractiveInlineActions(
  session: InlineActionSessionFacts,
  runtimeOwnerKind: string | undefined,
  renderedSurface?: string,
): boolean {
  if (!supportsInlineActions(session, runtimeOwnerKind)) return false;
  const surface =
    renderedSurface ??
    resolveAgentPromptSurface(
      {
        sessionKind: session.sessionKind ?? 'conversation',
        sessionType: session.sessionType ?? 'root',
        ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
        ...(session.visibility ? { visibility: session.visibility } : {}),
        ...(session.purpose ? { purpose: session.purpose } : {}),
      } as Parameters<typeof resolveAgentPromptSurface>[0],
      runtimeOwnerKind,
    );
  return surface === 'interactive';
}

function optionalInlineActions(
  session: InlineActionSessionFacts,
  runtimeOwnerKind: string | undefined,
) {
  return supportsInteractiveInlineActions(session, runtimeOwnerKind)
    ? { inlineActionsAvailable: true }
    : {};
}

function optionalToolCapabilities(
  input: BuildOwnerTurnToolSourcesInput,
  runtimeOwnerKind: string | undefined,
) {
  return {
    ...optionalInlineActions(input.session, runtimeOwnerKind),
    ...(input.miniappAvailable === true ? { miniappAvailable: true } : {}),
    ...(input.pptPreviewAvailable === true ? { pptPreviewAvailable: true } : {}),
    ...(input.pluginRecommendationAvailable === true
      ? { pluginRecommendationAvailable: true }
      : {}),
    ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
    computerUseActive: input.computerUseActive === true,
    ...(input.builtinCapabilities ? { builtinCapabilities: input.builtinCapabilities } : {}),
    ...(input.disabledBuiltinSkillNames
      ? { disabledBuiltinSkillNames: input.disabledBuiltinSkillNames }
      : {}),
    ...(input.resumeCodexAvailable === true ? { resumeCodexAvailable: true } : {}),
    ...(input.codeReviewAdapter ? { codeReviewAdapter: input.codeReviewAdapter } : {}),
    ...(input.coordination ? { coordination: input.coordination } : {}),
  };
}

function observeToolCatalog(input: HostTurnToolSourcesInput, sources: OwnerTurnToolSources): void {
  try {
    // A READY index is not proof that even the raw tool catalog contains search.
    // AgentRuntime still owns the final model gates after this boundary.
    input.host.metricsClient?.counter('workspace_indexing_tool_catalog_total', 1, {
      os:
        process.platform === 'darwin' ||
        process.platform === 'linux' ||
        process.platform === 'win32'
          ? process.platform
          : 'other',
      outcome: sources.nativeTools.some((tool) => tool.def.name === 'workspace_semantic_search')
        ? 'present'
        : 'absent',
    });
  } catch {
    // Observation must not prevent tool assembly.
  }
}
