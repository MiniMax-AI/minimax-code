import type { RuntimeSkillCapability } from '@mavis/shared/local-runtime-skills';
import type { AccountHoldSender } from '../../account-hold/index.js';
import type { PiEventWriter } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { McpToolEntry } from '@mavis/agent-tools';
import type { HostToolCatalogRules, UserQuestionHost } from '@mavis/harness';
import type {
  LocalBashAdapter,
  LocalSandboxBashOperationsFactory,
  LocalCodeReviewAdapter,
  LocalImNotifyAdapter,
  LocalMavisAgentAdapter,
  LocalMavisCronAdapter,
  LocalMavisMcpAdapter,
  LocalMavisSessionAdapter,
  LocalAppManageAdapter,
  LocalSessionManageAdapter,
  LocalSidebarManageAdapter,
  LocalSidebarToolsAdapter,
  LocalUiRequestAdapter,
  LocalTaskAdapter,
  LocalTaskAppendAdapter,
  LocalTaskControlAdapter,
  LocalTaskFileAdapter,
  LocalWebFetchAdapter,
} from '@mavis/agent-tools/desktop';
import type { ResolvedAgentCapabilities } from '@mavis/config';
import type { AgentCoordinationConfig } from '@mavis/shared/agent-coordination';

import type { LocalRuntimeConfig } from '../../../infra/config/types.js';
import type { DesktopTurnCapabilityView } from './desktop-turn-capabilities.js';
import type { LocalRuntimeAuthContext } from '../../model-system/index.js';
import type { LocalRuntimeRoutingContext } from '../../../infra/config/routing-headers.js';
import type { ModuleMetricsReporter } from '../../../infra/logging/metrics.js';
import type { LocalMemoryFacade } from '../../memory-system/index.js';
import type { LocalQuestionnaireServiceDeps } from '../../questionnaire/index.js';
import type { MatrixToolLogger } from '@mavis/agent-tools/desktop';

/**
 * The MCP slice a turn's tool sources read. Declared here as a structural port
 * so turn-system does not depend on the MCP owner, which itself reaches back
 * into turn-system through Mini App session ports.
 */
interface LocalTurnMcpToolSource {
  createMavisAdapter(
    emit: (type: string, payload: Record<string, unknown>) => void,
  ): LocalMavisMcpAdapter;
  listToolEntriesForTurn(input: {
    sessionId: string;
    workspaceRoot: string;
    turnId?: string;
    authContext?: LocalRuntimeAuthContext;
    routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
    emitBusEvent(type: string, payload: Record<string, unknown>): void;
  }): Promise<McpToolEntry[]>;
}

/** The one MetricsClient method native tool assembly reports through. */
interface LocalToolMetricsClient {
  counter(name: string, value: number, labels?: Record<string, string>): void;
}

export interface LocalTurnToolSourcesInput {
  skillRuntime?: RuntimeSkillCapability;
  toolsDisabled: boolean;
  dataDir: string;
  /** Read current policy when a new Bash child is started. */
  configGetter?: () => LocalRuntimeConfig;
  /** Verifies or prompts for post-resolution Protected-Path `ask` targets (e.g. `space_download`). */
  authorizeProtectedDestination?: (
    destinationPath: string,
    reason: string,
    signal?: AbortSignal,
    toolContext?: import('@mavis/agent-tools/desktop').LocalRuntimeToolContext,
  ) => Promise<boolean> | boolean;
  /**
   * Account-hold §mcode-tools§ shim directory, read for every new Bash child.
   * Absent leaves the agent PATH exactly as it is today.
   */
  accountHoldBashShimDir?: () => string | undefined;
  /** 被动得知：网关响应带 40321 时上报包体和发请求时的身份。 */
  accountHoldReporter?: (body: unknown, sender?: AccountHoldSender) => void;
  workspaceRoot: string;
  agentName: string;
  excludeAgentResources?: boolean;
  expectedAgentInstanceId?: string;
  skipAgentResolution?: boolean;
  eventWriter?: PiEventWriter;
  sessionId: string;
  /** Turn being assembled; MCP authorization signals carry it. */
  turnId?: string | undefined;
  /** Auth snapshot taken when the Turn's tools are assembled. */
  authContext?: LocalRuntimeAuthContext;
  /**
   * Live host auth. website_deploy reads it per request because a Turn can outlive
   * the access token in `authContext`; other tools still use the snapshot.
   */
  authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /** Host token recovery used by website_deploy after a gateway 401. */
  authContextInvalidator?: (
    rejectedAccessToken?: string,
    loginEpoch?: string,
  ) => void | Promise<void>;
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  fetchImpl?: typeof fetch;
  /**
   * Runtime-wide `web_fetch` router. Absent means the turn builds a plain local
   * client, which is what a host without gateway routing must get.
   */
  webFetchAdapter?: LocalWebFetchAdapter;
  matrixLogger?: MatrixToolLogger;
  /** Electron, embedded TUI and CLI use the native web_search tool. */
  nativeWebSearchEnabled?: boolean;
  mcpService: LocalTurnMcpToolSource;
  questionnaireContext?: LocalQuestionnaireServiceDeps;
  emitBusEvent: (type: string, payload: Record<string, unknown>) => void;
  bashAdapter?: LocalBashAdapter;
  sandboxOperationsFactory?: LocalSandboxBashOperationsFactory;
  taskAdapter?: LocalTaskAdapter;
  taskAppendAdapter?: LocalTaskAppendAdapter;
  taskControlAdapter?: LocalTaskControlAdapter;
  enableTaskTool?: boolean;
  enableTaskControlTools?: boolean;
  /**
   * Set to `false` for subagent (task) turns: they run in hidden child
   * sessions, so their `todowrite` calls would only pollute the parent-facing
   * task list stream. Mirrors cloud-runtime `SubagentResolverFromConfig`,
   * which drops `todowrite` from every child tool catalog. Defaults to `true`
   * (regular visible turns keep the tool).
   */
  enableTodoWriteTool?: boolean;
  memoryFacade?: LocalMemoryFacade;
  mavisAgentAdapter?: LocalMavisAgentAdapter;
  mavisCronAdapter?: LocalMavisCronAdapter;
  mavisSessionAdapter?: LocalMavisSessionAdapter;
  taskFileAdapter?: LocalTaskFileAdapter;
  bunnySshAssignmentEnabled?: boolean;
  sidebarToolsAdapter?: LocalSidebarToolsAdapter;
  sidebarManageAdapter?: LocalSidebarManageAdapter;
  sessionManageAdapter?: LocalSessionManageAdapter;
  appManageAdapter?: LocalAppManageAdapter;
  /** Capabilities only the desktop window has; absent on hosts without one. */
  uiRequestAdapter?: LocalUiRequestAdapter;
  codeReviewAdapter?: LocalCodeReviewAdapter;
  /** Proactive IM notification; absent on hosts without a bound IM subsystem. */
  imNotifyAdapter?: LocalImNotifyAdapter;
  /** Optional metrics reporter injected by the host. Absent -> noop. */
  metrics?: ModuleMetricsReporter;
  /** Host metrics sink for native tool behaviour counters. Absent -> noop. */
  metricsClient?: LocalToolMetricsClient;
  /** Frozen CU active snapshot for this turn. Missing/false fails closed. */
  computerUseActive?: boolean;
  /** Host-owned Mini App Tool is present for this exact execution surface. */
  miniappAvailable?: boolean;
  pptPreviewAvailable?: boolean;
  /** Desktop plugin discovery tools are exposed for this local conversation turn. */
  pluginRecommendationAvailable?: boolean;
  /** Desktop inline terminal and model-settings cards are available on this interactive surface. */
  inlineActionsAvailable?: boolean;
  desktopCapabilities?: DesktopTurnCapabilityView;
  /** Per-Agent Builtin admission resolved from agents.default + builtin agent.md. */
  builtinCapabilities?: ResolvedAgentCapabilities;
  /** Existing memory.enabled domain gate. Undefined preserves legacy enabled behavior. */
  memoryEnabled?: boolean;
  /** Session policy for read and search operations. Undefined preserves legacy enabled behavior. */
  memoryReadEnabled?: boolean;
  /** Session policy for memory mutations. Undefined preserves legacy enabled behavior. */
  memoryWriteEnabled?: boolean;
  /** Per-Turn Agent profile gate; user/global Memory remains available. */
  memoryAgentScopeEnabled?: boolean;
  /** Canonical-first Runtime Memory aliases from the rendered Agent profile. */
  memoryReadAgentNames?: readonly string[];
  disabledBuiltinSkillNames?: readonly string[];
  resumeCodexAvailable?: boolean;
  /** Trusted built-in coordinator capabilities; absent for every ordinary Agent. */
  coordination?: AgentCoordinationConfig;
}

export interface LocalTurnToolSources {
  readonly nativeTools: readonly RuntimeTool[];
  readonly mcpEntries: readonly McpToolEntry[];
  readonly cuRuntimeAvailable: boolean;
  /** The harness builds ask_user and request_feature_enable from it. */
  readonly questions?: UserQuestionHost;
  /** Desktop catalog rules (Browser alias, Computer Use gate, run_code guidance). */
  readonly catalog?: HostToolCatalogRules;
  /** The `skill` tool's reader, also used to preload the Agent's `skills`. */
  readonly readSkill?: (
    name: string,
  ) => Promise<{ readonly content: string; readonly location?: string } | undefined>;
  /** Effective disabled builtin Skill names for this Turn (explicit + Skill registry state). */
  readonly disabledBuiltinSkillNames?: readonly string[];
}
