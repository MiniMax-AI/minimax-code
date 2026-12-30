import { ACCOUNT_ON_HOLD_CODE } from '@mavis/agent-tools/desktop';
import type { AgentMessageProtocol } from '@mavis/agent-core/protocol/agent-message';
import type { RuntimeConversation } from '@mavis/conversation-contract';
import type { LocalRuntimeRoutingContext } from '../../infra/config/routing-headers.js';
import type { LocalRuntimeConfig } from '../../infra/config/types.js';
import type { LocalRuntimeAuthContext } from '../model-system/index.js';
import type { MetricsClient } from '../../infra/logging/metrics.js';
import type { LocalPermissionRuleStore } from './rules/rules.js';
import type {
  ExecutionPlan,
  LocalPluginHookEffectivePermissions,
  LocalPluginHookPermissionCapability,
  LocalPluginHookPermissionMutationInput,
  McpToolRuleSubject,
  PermissionBehavior,
  PermissionDecision,
  PermissionMode,
  ShellFamily,
  ToolDenialSource,
} from '@mavis/permission';
import type { LocalSessionRecord } from '../../infra/conversation/session-record.js';
import type { AccountHoldSender } from '../account-hold/index.js';

export interface LocalPermissionCheckResult {
  behavior: PermissionBehavior;
  reason: string;
  /** 仅普通兜底审批允许 Hook 代用户回答；显式 ask 与安全审批不设置此标记。 */
  hookAutoApprovalEligible?: boolean;
  /** 受保护运行时凭据写入等不可被「始终允许」静默放行的强制真人确认。 */
  protectedRootAsk?: boolean;
  requestId?: string;
  ruleContents?: string[];
  ruleMatchers?: PermissionDecision['ruleMatchers'];
  toolInput?: string;
  toolDescription?: string;
  rewrittenInput?: Record<string, unknown>;
  /** 生产执行门禁消费的完整不可变输入契约。 */
  executionPlan?: Readonly<ExecutionPlan>;
  /** 用户拒绝由 reply 层归因，决策层只返回其余来源。 */
  denySource?: Exclude<ToolDenialSource, 'user'>;
  /** 仅埋点：ask 判定时的生效模式，弹卡指标与 permission_check_total 共用这一口径。 */
  permissionMode?: PermissionMode;
  /** 仅埋点：产生 ask 的判定层，与 permission_check_total 的 source 同值。 */
  askSource?: string;
}

export interface LocalPermissionCheckParams {
  /** Host 解析出的执行 Shell 事实；不从 HTTP 输入复制。 */
  trustedShellFamily?: 'posix' | 'cmd' | 'powershell';
  toolName: string;
  input: Record<string, unknown>;
  agentName?: string;
  sessionId?: string;
  permissionModeOverride?: PermissionMode;
  latestUserMessages?: AgentMessageProtocol[];
  recentMessages?: AgentMessageProtocol[];
  /** 仅受信 owner 可提供，不从公开 HTTP 输入读取。 */
  trustedExactWritePaths?: readonly string[];
  /**
   * Host 下发的、当前 Session 拥有且只允许读取的目录，例如它自己可恢复的 tool-output
   * 产物。仅受信 owner 可提供，不从公开 HTTP 输入读取。
   */
  sessionOwnedReadablePaths?: readonly string[];
  /**
   * 本轮冻结的项目附加文件夹，与提示词、沙箱同一份快照；文件工具和 Bash 按工作目录对待。
   * 仅受信 owner 可提供，不从公开 HTTP 输入读取。
   */
  trustedAdditionalWorkingPaths?: readonly string[];
  /** Hook 复检沿用的同一调用 plan 快照；不来自公开工具或 HTTP 输入。 */
  nativeDeleteSnapshot?: boolean;
  /**
   * Host 查出的 MCP 工具来源；规则另按 `(插件, server, tool)` 匹配。仅受信 owner 可提供，
   * 不从公开 HTTP 输入读取。
   */
  trustedMcpRuleSubject?: McpToolRuleSubject;
  /** 无 turn 的调用（插件 `ctx.mcp.call`）：auto 模式的 ask 不送分类器，原样返回 ask。 */
  trustedWithoutTurn?: boolean;
}

export interface LocalPermissionMessageSource {
  /**
   * Latest `limit` display messages in chronological order. The role filter
   * and the `<permission-response>` exclusion are applied at the storage
   * layer (SQL WHERE).
   */
  listRecentDisplayMessages(
    sessionId: string,
    opts: { limit: number; role?: string; excludePermissionResponses?: boolean },
  ): Promise<AgentMessageProtocol[]>;
}

/**
 * 封控期不能切到智能授权。和 `PERMISSION_MODE_INVALID` 并列的本机接口错误码。
 *
 * 值的唯一来源是 `packages/agent-tools` 的 `ACCOUNT_ON_HOLD_CODE`：改码值时漏掉任何一处，
 * 客户端就认不出封控拒绝，退回通用错误。
 */
export const ACCOUNT_ON_HOLD_PERMISSION_MODE_CODE = ACCOUNT_ON_HOLD_CODE;

/** 给用户看的英文文案；TUI 和界面都显示这一句。 */
export const ACCOUNT_ON_HOLD_PERMISSION_MODE_MESSAGE =
  'Your account is on hold. Auto permission mode is unavailable during the hold.';

export interface LocalPermissionServiceDeps {
  /** Explicit host startup policy; never read from permission request input. */
  skipWindowsHardSafetyChecks?: boolean;
  pluginHookPermissionStore?: LocalPluginHookPermissionCapability;
  configGetter: () => LocalRuntimeConfig;
  authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /** 托管后端泳道；permission/check 这类托管请求按它带泳道头。 */
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  /** 平台响应包体的被动封控上报；permission/check 被 40321 拒绝时本地记下起止时间。 */
  accountHoldReporter?: (body: unknown, sender?: AccountHoldSender) => void;
  ruleStore: LocalPermissionRuleStore;
  getSessionById: (sessionId: string) => Promise<LocalSessionRecord | undefined>;
  getLocalAgent: (agentName: string) => Promise<{ defaultWorkspaceDir?: string } | undefined>;
  messageStore?: LocalPermissionMessageSource;
  configUpdater: (body: Record<string, unknown>) => Promise<unknown>;
  /** Explicit shell family from the host executor; never inferred from command text. */
  shellFamily?: ShellFamily;
  isShuttingDown?: () => boolean;
  metricsClient?: MetricsClient;
}

/** 调用方依赖权限决策契约，不依赖具体 facade 类及其私有状态。 */
export interface LocalPermissionService {
  checkPermission(params: LocalPermissionCheckParams): Promise<LocalPermissionCheckResult>;
  checkPermissionRaw(
    params: LocalPermissionCheckParams,
    effectiveMode?: PermissionMode,
    effectivePolicyOwner?: 'engine' | 'core',
    resolvedPluginContext?: LocalPluginHookEffectivePermissions,
  ): Promise<LocalPermissionCheckResult>;
  /** Resolves the session or agent workspace directory used to anchor relative write paths. */
  resolveWorkingDirectory?(sessionId?: string, agentName?: string): Promise<string>;
  /** Host 绑定 Session 执行 Shell 的解析器；仅 Bash 权限决策读取。 */
  bindShellResolver(
    resolve: (sessionId: string) => Promise<'posix' | 'powershell' | undefined>,
  ): void;
  syncAcceptEditsSeed(): Promise<void>;
  runStartupAliasSeed(): Promise<void>;
  applyPluginHookPermissionUpdates(
    input: Omit<LocalPluginHookPermissionMutationInput, 'bypassAvailable'>,
  ): Promise<void>;
  clearPluginHookSessionPermissions(sessionId: string): Promise<void>;
}

export interface LocalPermissionHostHandle {
  /** TUI-only opt-out, frozen at host startup rather than read from tool/session input. */
  skipWindowsHardSafetyChecks?: boolean;
  pluginHookPermissionStore?: LocalPluginHookPermissionCapability;
  configGetter: () => LocalRuntimeConfig;
  authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /** 托管后端泳道；permission/check 这类托管请求按它带泳道头。 */
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  /** 平台响应包体的被动封控上报；permission/check 被 40321 拒绝时本地记下起止时间。 */
  accountHoldReporter?: (body: unknown, sender?: AccountHoldSender) => void;
  permissionRules: LocalPermissionRuleStore;
  getSessionById: (sessionId: string) => Promise<LocalSessionRecord | undefined>;
  agentRoutes: {
    getLocalAgent: (agentName: string) => Promise<{ defaultWorkspaceDir?: string } | undefined>;
  };
  runtimeConversation?: Pick<RuntimeConversation, 'query'>;
  messageStore?: LocalPermissionMessageSource;
  configUpdater: (body: Record<string, unknown>) => Promise<unknown>;
  shellFamily?: ShellFamily;
  isShuttingDown?: () => boolean;
  metricsClient?: MetricsClient;
}
