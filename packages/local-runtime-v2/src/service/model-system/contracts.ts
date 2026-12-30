import type {
  LocalRuntimeAccountHold,
  LocalRuntimeAuthContext,
} from '../../infra/config/auth-context.js';
import type { Api } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { LLMModelConfig } from '@mavis/agent-core/pi-turn-runner';
import type { CredentialedModelConfig } from '@mavis/harness';
import type {
  AgentCapabilityConfig,
  Config,
  LocalByokConfigDraft,
  ModelConfig,
  ProviderAuthMode,
  ResolvedAgentCapabilities,
} from '@mavis/config';
import type { IAgentConfig } from '@mavis/protocol';
import type { CatalogModelProviderKind } from '@mavis/shared/byok-model-policy';

import type { ModelProviderApi, ModelProviderSource } from './identity.js';

export type { LocalByokConfigDraft };
export type { ModelProviderSource } from './identity.js';

type LocalModelLimit = Partial<NonNullable<ModelConfig['limit']>>;
type LocalModelModalities = Partial<NonNullable<ModelConfig['modalities']>>;
type LocalModelCapabilities = Partial<NonNullable<ModelConfig['capabilities']>>;

/**
 * Protocol compatibility overrides a BYOK custom provider may declare per model.
 *
 * Pi auto-detects these from `provider` and `baseUrl`. A gateway that forwards an
 * upstream vendor under its own provider id and host masks that identity, so every
 * fingerprint misses and the detected defaults describe the wrong upstream. These
 * overrides let the provider config state the upstream's real protocol surface; pi
 * applies each declared field ahead of its own detection.
 */
export interface LocalModelCompatOverrides {
  supportsStore?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  supportsUsageInStreaming?: boolean;
  requiresToolResultName?: boolean;
  requiresAssistantAfterToolResult?: boolean;
  requiresThinkingAsText?: boolean;
  requiresReasoningContentOnAssistantMessages?: boolean;
  supportsStrictMode?: boolean;
  supportsLongCacheRetention?: boolean;
  supportsEagerToolInputStreaming?: boolean;
  supportsCacheControlOnTools?: boolean;
  supportsTemperature?: boolean;
  sendSessionAffinityHeaders?: boolean;
  sendSessionIdHeader?: boolean;
  zaiToolStream?: boolean;
  forceAdaptiveThinking?: boolean;
  allowEmptySignature?: boolean;
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  thinkingFormat?:
    | 'openai'
    | 'openrouter'
    | 'together'
    | 'deepseek'
    | 'zai'
    | 'qwen'
    | 'qwen-chat-template'
    | 'string-thinking'
    | 'ant-ling';
  cacheControlFormat?: 'anthropic';
}

export interface LocalModelConfig extends Omit<
  Partial<ModelConfig>,
  'limit' | 'modalities' | 'capabilities'
> {
  reasoning?: boolean;
  capabilities?: LocalModelCapabilities;
  limit?: LocalModelLimit;
  modalities?: LocalModelModalities;
  compat?: LocalModelCompatOverrides;
  /** Vendor-reported cost multiplier; absent means unknown, not free. */
  creditMultiplier?: number;
}

export interface LocalProviderOptions {
  apiKey?: string;
  baseURL?: string;
  authMode?: ProviderAuthMode;
  headers?: Record<string, string>;
  /** Explicit override for managed outbound request-body gzip compression; false disables it. */
  requestGzip?: boolean;
  [key: string]: unknown;
}

export interface LocalProviderConfig {
  name?: string;
  api?: string;
  options?: LocalProviderOptions;
  models?: Record<string, LocalModelConfig>;
  catalogModels?: Record<string, LocalModelConfig>;
  model_order?: string[];
  defaultFlashModel?: string;
}

export type LocalModelsConfig = Record<string, LocalProviderConfig>;

export interface LocalMinimaxApiConfig {
  apiKey?: string;
  baseURL?: string;
  modelContextLimits?: Record<string, number>;
}

export interface LocalCustomProviderConfig extends LocalProviderConfig {
  kind?: string;
  npm?: string;
  enabled?: boolean;
  /**
   * Runtime projection only, never persisted: an agent model access provider this build or
   * the server no longer offers (see `LocalModelProviderService.modelCatalogConfig`).
   */
  withdrawn?: boolean;
}

export type LocalCustomProvidersConfig = Record<string, LocalCustomProviderConfig>;
export type LocalBetaConfig = Partial<Config['beta']>;

/** Model configuration read by the resolution and management capabilities. */
export interface LocalRuntimeConfig {
  offline?: boolean;
  provider: LocalModelsConfig;
  minimax_api?: LocalMinimaxApiConfig;
  custom_provider?: LocalCustomProvidersConfig;
  minimaxModelSource?: 'token_plan' | 'minimax_api_key';
  defaultModel?: string;
  defaultModelVariant?: string;
  defaultModelThinking?: { effort?: string };
  defaultModelContextWindow?: number;
  /** New-conversation advisor; never copied into Sessions by the runtime. */
  defaultAdvisor?: LocalDefaultAdvisorConfig;
  /**
   * Global advisor switch (the user's choice, or the effective one filled at the read boundary),
   * and how the advisor joins the work (`mode`, `reviewEverySteps`; see `AdvisorConfig`).
   */
  advisor?: Config['advisor'];
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | 'off';
  dataDir: string;
  beta?: LocalBetaConfig;
  /** Continue a quota-limited Turn when the account window resets; absent means on. */
  quotaAutoResume?: { readonly enabled?: boolean };
}

/** Same shape as a Session's advisor selection, with only the effort of its thinking. */
export interface LocalDefaultAdvisorConfig {
  readonly enabled: boolean;
  /** `providerId/modelId`. */
  readonly model?: string;
  readonly thinking?: { readonly effort: string };
  readonly contextWindow?: number;
}

/** Conversation-owned read model of the process config. */
export interface LocalConversationRuntimeConfig extends LocalRuntimeConfig {
  readonly permission?: Partial<Pick<Config['permission'], 'nativeDelete'>>;
  readonly defaultLightModel?: string;
  /** Desktop Task child concurrency policy read during trusted runtime initialization. */
  readonly subagent?: Partial<Config['subagent']>;
  /** Goal verifier policy consumed by process-local auxiliary model calls. */
  readonly goal?: Config['goal'];
  /** 深层 Partial：raw 配置里 memory.v2 也是逐字段可选（v1 类型只透传 writeEnabled）。 */
  readonly memory?: Partial<Omit<NonNullable<Config['memory']>, 'v2'>> & {
    readonly v2?: Partial<NonNullable<Config['memory']>['v2']>;
  };
  /** Session title auto-generation flag — see @mavis/config SessionTitleConfig. */
  readonly sessionTitle?: Config['sessionTitle'];
  readonly promptSuggestion?: Config['promptSuggestion'];
  readonly miniAppSuggestion?: Config['miniAppSuggestion'];
  /** Effective Next Step card opt-in, filled at the host's config read boundary. */
  readonly nextStepBox?: Config['nextStepBox'];
  /** Effective GenUI opt-in, filled at the host's config read boundary. */
  readonly genUi?: Config['genUi'];
  readonly bunny?: Config['bunny'];
  /** Startup plugin policy also gates frozen plugin Agent execution. */
  readonly plugins?: Config['plugins'];
  /** Desktop plugin recommendation switch and dismissed list. */
  readonly pluginRecommendation?: Config['pluginRecommendation'];
  /** Runaway Guard local policy resolved from config.yaml. */
  readonly runawayGuard?: Config['runawayGuard'];
  /** ToolResult compaction values resolved from config.yaml. */
  readonly toolResultCompaction?: Config['toolResultCompaction'];
  /** Context management values resolved from config.yaml. */
  readonly contextManagement?: Partial<Config['contextManagement']>;
  /** Context-compaction model, mode and checkpoint request shape resolved from config.yaml. */
  readonly compaction?: Config['compaction'];
  /** Request media recovery values resolved from config.yaml. */
  readonly requestMedia?: Config['requestMedia'];
  /** Verification-only diagnostics hooks; absent in product configs. */
  readonly diagnostics?: Config['diagnostics'];
  /** `skills.freezeCatalog` (default on): the per-window `<available_skills>` freeze. */
  readonly skills?: Config['skills'];
  /**
   * Widened past `Config['agents']`: the v2 Agent cutover also threads
   * already-resolved capabilities through this read model, and `default` is
   * absent until the config supplies it.
   */
  readonly agents?: {
    readonly default?: AgentCapabilityConfig | ResolvedAgentCapabilities;
  };
  readonly mcpToolSearch?: {
    readonly enabled?: boolean;
    readonly modelWhitelist?: readonly string[];
    readonly thresholdPct?: number;
    readonly minDeferCount?: number;
    readonly topKDefault?: number;
    readonly topKMax?: number;
    readonly systemHint?: boolean;
    readonly maxSchemaTextLen?: number;
    readonly catalog?: boolean;
    readonly catalogBudgetTokens?: number;
    readonly exactSelect?: boolean;
    readonly directCall?: boolean;
    readonly deferBudgetTokens?: number;
    readonly carryAcrossCompaction?: boolean;
  };
}

/** One profile-bound read/write authority for all Model System configuration. */
export interface ModelSystemConfigPort {
  readonly read: () => LocalRuntimeConfig;
  readonly updateByok: (
    mutate: (
      draft: LocalByokConfigDraft,
      currentConfig: LocalRuntimeConfig,
    ) => void | Promise<void>,
    beforeCommit?: () => void,
  ) => Promise<unknown>;
  readonly compareAndSetModelContext: (
    input: {
      readonly providerId: string;
      readonly modelId: string;
      readonly expectedContextLimit: number;
      readonly contextLimit: number;
    },
    beforeCommit: (currentConfig: LocalRuntimeConfig) => Promise<boolean>,
  ) => Promise<boolean>;
  readonly setDefaultModel: (
    modelKey: string,
    variant?: string,
    selection?: {
      readonly contextLimit?: number;
      readonly thinking?: { readonly effort?: string };
    },
  ) => Promise<void>;
  readonly setDefaultAdvisor: (selection: LocalDefaultAdvisorConfig) => Promise<void>;
  readonly removeProvider: (providerId: string) => Promise<unknown>;
}

export interface LocalByokProviderConfig {
  readonly minimax_api?: LocalMinimaxApiConfig;
  readonly custom_provider?: LocalCustomProvidersConfig;
  readonly minimaxModelSource?: 'token_plan' | 'minimax_api_key';
}

export interface LocalModelResolverLogger {
  info(fields: Readonly<Record<string, unknown>>, message: string): void;
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
}

/** Runtime-only binding metadata; never a payload, secret locator or raw identity. */
export interface ModelAccessBindingFacts {
  readonly kind: 'direct-owned' | 'borrowed-current' | 'public';
  /** Bumped by every login/borrow commit (a re-login of the same account included). */
  readonly identityRevision: number;
  /** Runtime-only count of credential writes (commit + renewal) of the key; never persisted. */
  readonly credentialWrites?: number;
  readonly installationId: string;
  readonly providerId: string;
  /** Hash of the account identity (absent for public); never the identity itself. */
  readonly identityHash?: string;
  readonly namespaceHash?: string;
  /** Display-only masked account reported at commit. */
  readonly accountMasked?: string;
}

/** Host port for extension-owned providers. Bindings are optional for resolver-only callers. */
export interface ModelAccessProviderPort {
  readonly subscriptionAllowed?: (providerKey: string) => boolean;
  /** Server-side withdrawal of an extension provider id (master switch or provider policy). */
  readonly withdrawn?: (extensionProviderId: string, installationId?: string) => boolean;
  readonly requests: Pick<
    import('../model-access-extension/index.js').ModelAccessPackageService['requests'],
    'owns' | 'begin'
  > &
    Partial<
      Pick<
        import('../model-access-extension/index.js').ModelAccessPackageService['requests'],
        'ready'
      >
    >;
  readonly dependenciesReady: () => boolean;
  /**
   * The `model_access_extension` authoring tool for interactive local turns; absent on owners
   * that do not run user packages, undefined while model access is switched off.
   */
  readonly extensionTool?: () => import('@mavis/agent-core/tools').RuntimeTool | undefined;
  /** Bindings moved to another installation by official delivery (a package split). */
  readonly onCredentialsMigrated?: (
    listener: (providerKeys: readonly string[]) => void,
  ) => () => void;
  /**
   * Committed catalog metadata (limits, wire api) of a model-access entry.
   * Never a credential or route; absent means use built-in fallbacks.
   */
  readonly catalogModel?: (providerKey: string, modelId: string) => LocalModelConfig | undefined;
  readonly catalog?: (providerKey: string) => Record<string, LocalModelConfig> | undefined;
  /**
   * The persisted card + binding projection of one model, read without the runtime
   * `installationActive` filter. Consulted only when the active `catalog` no longer lists the
   * model: a grouped pool drops every member while its extension host restarts, so this port tells
   * a transient host outage apart from a model the user really removed, disabled or unbound.
   * Never a credential or route, and never read on the hot path where `catalog` still has it.
   */
  readonly configuredModel?: (providerKey: string, modelId: string) => LocalModelConfig | undefined;
  /**
   * Whether the committed extension card and the group root card it belongs to are enabled.
   * Absent means not disabled.
   */
  readonly providerEnabled?: (providerKey: string) => boolean;
  /**
   * Whether the installation is active now. A disabled or uninstalled package keeps its binding
   * (re-enabling restores it), but its providers cannot run and leave the picker meanwhile.
   */
  readonly installationActive?: (installationId: string) => boolean;
  readonly bindings?: {
    peek(providerKey: string): ModelAccessBindingFacts | undefined;
    remove(providerKey: string): Promise<void>;
  };
  /** Multi-account failover pools (absent: every call uses only its own provider). */
  readonly failover?: ModelAccessFailoverPort;
}

/** Pool hooks: told of a credential/admission failure before a member call is torn down. */
export interface ModelAccessCallHooks {
  readonly onPrepareFailure?: (error: unknown) => void;
}

/** One account of a failover pool. */
export interface FailoverPoolMember {
  readonly providerKey: string;
  readonly installationId: string;
  /** The extension provider the member's account is of (its mates share it); absent in old plans. */
  readonly providerId?: string;
  readonly primary: boolean;
}

/** Primary first, then the valid backups in the configured order. */
export interface FailoverPlan {
  readonly grouped?: boolean;
  readonly primaryKey: string;
  readonly members: readonly FailoverPoolMember[];
}

/** Host port: pool plans from config, shared in-memory state, committed member catalogs. */
export interface ModelAccessFailoverPort {
  plan(primaryKey: string): FailoverPlan | undefined;
  readonly state: import('./failover/pool-state.js').FailoverPoolState;
  catalog(providerKey: string, modelId: string): LocalModelConfig | undefined;
  /** Binding + credential revision of a member; a new sign-in or rotation changes it. */
  bindingStamp(providerKey: string): string | undefined;
  installationActive?(installationId: string): boolean;
  /** Whether a member would be sent at once (a free concurrency slot, room in its minute). */
  ready?(providerKey: string): boolean;
}

export interface LocalModelResolverOptions {
  readonly providerConfig?: LocalModelsConfig;
  readonly providerConfigGetter?: () => LocalModelsConfig;
  readonly byokConfigGetter?: () => LocalByokProviderConfig | undefined;
  readonly authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /**
   * 本地封控状态。返回有效的封控时，平台模型在解析阶段就失败，不发请求。
   * 异步是因为超过 60 秒没确认时要先复查一次状态接口。
   */
  readonly accountHold?: () => Promise<LocalRuntimeAccountHold | undefined>;
  /**
   * 登记一次托管模型解析的发送者身份，按 `turnId` 存。
   *
   * 模型代理的失败钩子里只有 `turnId`，没有身份；登记之后被动上报才知道这次拒绝属于哪个账号，
   * 切换账号后迟到的拒绝不会记到新账号上。
   */
  readonly registerAccountHoldSender?: (
    turnId: string,
    sender: { readonly realUserID?: string; readonly accessToken?: string },
  ) => void;
  /** Owner-side generation-aware recovery for a rejected managed OAuth request. */
  readonly authContextInvalidator?: (
    rejectedAccessToken?: string,
    loginEpoch?: string,
  ) => void | Promise<void>;
  readonly routingContextGetter?: () =>
    | import('@mavis/agent-tools/desktop').ManagedBackendRoutingContext
    | undefined;
  readonly providerAuthGetter?: (
    provider: string,
  ) => Promise<string | undefined> | string | undefined;
  readonly defaultApi?: Api;
  readonly streamFn?: StreamFn;
  /** Binding ownership takes precedence over legacy credentials, including disabled packages. */
  readonly modelAccess?: ModelAccessProviderPort;
  /** In-memory BYOK key rests; defaults to the process-wide pool. */
  readonly byokKeyPool?: import('./byok-keys/key-pool.js').ByokKeyPool;
  readonly fetchImpl?: LLMModelConfig['fetch'];
  /** Explicit runtime switch for managed LLM request-body gzip compression; false disables it. */
  readonly requestGzip?: boolean;
  /** Optional per-origin rejection set for managed request-body gzip HTTP 415 fallback; defaults to resolver-scoped state. */
  readonly requestGzipRejectedOrigins?: Set<string>;
  readonly logger?: LocalModelResolverLogger;
  /** Enables metadata-free custom-provider thinking only for the new TUI product. */
  readonly implicitCustomProviderThinking?: boolean;
}

export interface LocalModelResolveInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly agentConfig: IAgentConfig;
}

/** A resolved model together with its credential; Turns receive the credential separately. */
export type LocalResolvedModelConfig = CredentialedModelConfig;

export interface LocalModelResolverLike {
  resolveModel(input: LocalModelResolveInput): Promise<LocalResolvedModelConfig>;
  /** Optional snapshot of live model-access extension binding state for config-fingerprint invalidation. */
  modelAccessBindingState?(providerKey: string): unknown;
}

export type MiniMaxM3ThinkingMode = 'on' | 'off';

export type ModelProviderTestApi = ModelProviderApi;

/** Runtime-only controls for extension-owned probes and catalog operations. */
export interface ModelAccessOperationOptions {
  readonly signal?: AbortSignal;
  /** Absolute Unix ms deadline; cannot extend the host's ten-second operation budget. */
  readonly deadlineAt?: number;
}

/** Explicitly scoped during migration; legacy BYOK operations retain their existing policy. */
export interface ModelProviderOperationOptions {
  readonly modelAccess?: ModelAccessOperationOptions;
}

export type ModelCacheState = 'unknown' | 'available' | 'failed';

export interface ModelCacheStatusEntry {
  state: ModelCacheState;
  /** Unix ms (repo rule: never ISO strings in storage). */
  last_tested_at?: number;
  last_error_code?: string;
  last_error_message?: string;
  /** SHA-256 of the effective provider + model request configuration. */
  config_fingerprint?: string;
}

export interface ModelCacheData {
  version: 3;
  provider_status: Record<string, ModelCacheStatusEntry>;
  model_status: Record<string, ModelCacheStatusEntry>;
}

export interface LocalModelCacheLike {
  load(): ModelCacheData;
  setProviderStatus(providerId: string, entry: ModelCacheStatusEntry): Promise<void>;
  setModelStatus(modelKey: string, entry: ModelCacheStatusEntry): Promise<void>;
  replaceModelStatus(
    modelKey: string,
    entry: ModelCacheStatusEntry,
  ): Promise<ModelCacheStatusEntry | undefined>;
  restoreModelStatusIfCurrent(
    modelKey: string,
    expectedCurrent: ModelCacheStatusEntry,
    previous: ModelCacheStatusEntry | undefined,
  ): Promise<boolean>;
  removeModelStatus(modelKey: string): Promise<void>;
  removeProvider(providerId: string): Promise<void>;
}

export interface ModelCacheStatusView {
  state: string;
  lastTestedAt?: number;
  lastErrorCode?: string;
  lastErrorMessage?: string;
}

export type ModelProviderKind = CatalogModelProviderKind;

export interface ModelThinkingConfigView {
  mode: 'switchable' | 'forced_on' | 'forced_off' | 'hidden';
  default_value?: 'true' | 'false';
}

export interface ModelProviderModelEntry {
  providerId: string;
  modelId: string;
  modelConfigId: string;
  displayName: string;
  configurationSource?: 'manual' | 'discovered';
  enabled: boolean;
  selected: boolean;
  contextLimit?: number;
  defaultContextLimit?: number;
  thinking?: { effort?: string };
  contextWindowOptions?: number[];
  contextWindowOptionHints?: Record<string, 'higher_usage'>;
  /** 官方目录下发的上下文窗口选项标签，key 为十进制档位。 */
  contextWindowOptionBadges?: Record<
    string,
    {
      label: Record<string, string>;
      style: 'outline' | 'filled';
      link?: string;
      tooltip?: Record<string, string>;
    }
  >;
  /** Usage hint delivered with the model, e.g. "用量翻倍". */
  hint?: string;
  maxOutputTokens?: number;
  effortOptions?: string[];
  defaultEffort?: string;
  supportedVariants?: string[];
  thinkingConfig?: ModelThinkingConfigView;
  variant?: string;
  providerSource: ModelProviderSource;
  providerKind: ModelProviderKind;
  providerName: string;
  apiFormat?: string;
  modalities?: { input?: string[]; output?: string[] };
  status?: ModelCacheStatusView;
}

export interface ModelProviderView {
  providerId: string;
  name: string;
  source: ModelProviderSource;
  kind: ModelProviderKind;
  enabled: boolean;
  baseUrl?: string;
  apiFormat?: string;
  hasApiKey: boolean;
  maskedApiKey?: string;
  headerNames?: string[];
  configRevision?: string;
  models: ModelProviderModelEntry[];
  status?: ModelCacheStatusView;
  /** Present only for `kind: 'model-access'` custom providers (view `kind` stays `custom`). */
  modelAccess?: ModelAccessProviderView;
  /** Ordinary API-key providers: every key in order, never a key value. */
  apiKeys?: ApiKeyView[];
}

export interface ApiKeyView {
  id: string;
  name?: string;
  masked: string;
  enabled: boolean;
  rest?: import('./byok-keys/key-pool.js').ApiKeyRestView;
  lastProbe?: import('./byok-keys/key-pool.js').ApiKeyProbeView;
}

export interface ModelAccessProviderView {
  readonly groupProviderId?: string;
  readonly accountMasked?: string;
  installationId: string;
  providerId: string;
  bindingKind: ModelAccessBindingFacts['kind'];
  hostAgentId?: string;
  /** `catalog_stale`: the committed catalog belongs to an older identity revision. */
  status: 'ready' | 'catalog_stale' | 'binding_missing' | 'binding_mismatch';
  identityRevision?: number;
}

/** Explicit, non-persisted usage lookup. Missing `used` is unknown, never 0%. */
export interface ModelAccessUsageView {
  status: 'available' | 'unsupported' | 'failed' | 'unknown';
  queriedAt: number;
  /** Binding identity revision observed before and after the lookup. */
  identityRevision: number;
  plan?: string;
  expiryStatus?: 'known' | 'unknown' | 'not_applicable';
  windows: {
    name: string;
    unit: string;
    used?: number;
    amount?: number;
    limit?: number;
    resetAt?: number;
    runsOutAt?: number;
  }[];
}

export interface ModelDiscoveryTarget {
  api: ModelProviderApi;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
}

export type DiscoveredModelInputModality = 'text' | 'image' | 'pdf' | 'video' | 'audio';

export interface DiscoveredModel {
  readonly modelId: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly input?: readonly DiscoveredModelInputModality[];
  readonly reasoningEfforts?: readonly string[];
  /** Source-reported credit multiplier, including zero-cost models. */
  readonly creditMultiplier?: number;
}

export type ModelDiscoveryResult =
  | { ok: true; models: DiscoveredModel[] }
  | { ok: false; errorCode: string; errorMessage: string };

export interface ModelDiscoveryClientLike {
  discover(target: ModelDiscoveryTarget): Promise<ModelDiscoveryResult>;
}

export interface ModelConnectionTestTarget {
  api: ModelProviderTestApi;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  headers?: Record<string, string>;
  effort?: string;
  minimaxM3ThinkingMode?: MiniMaxM3ThinkingMode;
  /**
   * Conversation identity for providers that route by it (OpenCode Go's
   * `x-opencode-session`). One connectivity check shares one id across its
   * Think Effort cases, as a turn keeps its session across effort changes.
   * Absent, each probe gets its own id.
   */
  sessionId?: string;
  /**
   * Output budget the probe requests, taken from the model's configured output
   * limit. Mirrors what a real turn sends so an output-budget rejection can
   * never be the reason a working model reports as unavailable.
   */
  outputLimit?: number;
}

export interface ModelConnectionTestResult {
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * The model's provider signs in with OAuth and this Runtime holds no
 * credentials for it. Model resolution throws it; a dispatch that would create
 * a child Session on such a model refuses before the Session exists.
 */
/**
 * 平台模型因账号封控不可用。定义在 `@mavis/shared/account-hold-error`，这里和
 * {@link ModelLoginRequiredError} 并列再导出一次，模型解析的调用方从本 service 取。
 */
export {
  ModelAccountOnHoldError,
  isModelAccountOnHoldError,
} from '@mavis/shared/account-hold-error';

export class ModelLoginRequiredError extends Error {
  override name = 'ModelLoginRequiredError';
  readonly code = 'MODEL_LOGIN_REQUIRED';

  constructor(readonly authProvider: string) {
    super(`LocalModelResolver: ${authProvider} login required; no OAuth credentials found.`);
  }
}

/** The error a refused dispatch returns to the calling model. No other model is picked. */
export function modelLoginRequiredMessage(modelName: string): string {
  return `${modelName} 需要登录，请换一个模型或请用户登录`;
}

/**
 * Stable `code` of the refusal a resolver throws for a BYOK / model-access model the persisted
 * configuration no longer offers. Callers that flatten the error into text (the `toTurnResult`
 * seam keeps only `error.code` and a message) can still recognize the refusal by this code, which
 * a model id containing a quote would otherwise defeat.
 */
export const BYOK_MODEL_UNAVAILABLE_CODE = 'BYOK_MODEL_UNAVAILABLE';

export class LocalModelProviderError extends Error {
  override name = 'LocalModelProviderError';

  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

export interface UserModelInputView {
  modelId: string;
  displayName?: string;
  /** Wire protocol; read for a model added by hand to an extension subscription. */
  api?: string;
  configurationSource?: string;
  enabled?: boolean;
  attachment?: boolean;
  reasoning?: boolean;
  toolCall?: boolean;
  temperature?: boolean;
  capabilities?: LocalModelConfig['capabilities'];
  modalities?: { input?: string[]; output?: string[] };
  limit?: { context?: number; output?: number };
  thinkingConfig?: { mode?: string; defaultValue?: string };
  effortOptions?: string[];
}

export interface ByokProviderPresetView {
  providerId: string;
  name: string;
  baseUrl: string;
  apiFormat: ModelProviderApi;
  models: UserModelInputView[];
  iconUrl?: string;
}

export interface ModelProviderTestOutcome {
  ok: boolean;
  status: ModelCacheStatusView;
  /** Which account or key the test used, for display (never a credential). */
  keyLabel?: string;
}

/** A key to save: id alone keeps a stored key, key alone adds one, both replace its value. */
export interface ApiKeyDraftView {
  readonly id?: string;
  readonly name?: string;
  readonly key?: string;
  readonly enabled: boolean;
}

export interface UserModelProviderCandidateView {
  providerId?: string;
  expectedRevision?: string;
  name?: string;
  baseUrl: string;
  apiKey?: string;
  apiFormat?: string;
  models?: UserModelInputView[];
  headers?: Record<string, string>;
  removeHeaders?: string[];
  /** The whole key list when present; otherwise `apiKey` replaces only the first key. */
  apiKeys?: ApiKeyDraftView[];
}

export interface SaveUserModelProviderCandidateOutcome {
  ok: boolean;
  status?: ModelCacheStatusView;
  skippedTest?: boolean;
  provider?: ModelProviderView;
}

export interface ModelContextUpdateOutcome {
  ok: boolean;
  status?: ModelCacheStatusView;
}

export interface LocalModelProviderServiceDeps {
  /** Subscription display defaults reuse the host's cached models.dev catalog. */
  rankModelsByRecency?: (
    input: import('./catalog/provider-presets/model-recency.js').RankModelsByRecencyInput & {
      readonly signal?: AbortSignal;
    },
  ) => Promise<string[]>;
  configGetter: () => LocalRuntimeConfig;
  updateByokConfig: (
    mutate: (
      draft: LocalByokConfigDraft,
      currentConfig: LocalRuntimeConfig,
    ) => void | Promise<void>,
    beforeCommit?: () => void,
  ) => Promise<unknown>;
  cache: LocalModelCacheLike;
  tester: {
    test(dedupKey: string, target: ModelConnectionTestTarget): Promise<ModelConnectionTestResult>;
  };
  discoverer?: ModelDiscoveryClientLike;
  compareAndSetModelContext?: (
    input: {
      providerId: string;
      modelId: string;
      expectedContextLimit: number;
      contextLimit: number;
    },
    beforeCommit: (currentConfig: LocalRuntimeConfig) => Promise<boolean>,
  ) => Promise<boolean>;
  removeProviderCredentials?: (providerKey: string) => void | Promise<void>;
  /** In-memory BYOK key rests and tests; defaults to the process-wide pool. */
  byokKeyPool?: import('./byok-keys/key-pool.js').ByokKeyPool;
  /** Extension ownership precedes legacy connection tests and catalog discovery. */
  modelAccess?: LocalModelResolverOptions['modelAccess'];
  selectModel: (modelKey: string) => Promise<void>;
  now?: () => number;
  randomHex?: () => string;
  /** Enables metadata-free thinking defaults only for the new TUI product. */
  implicitCustomProviderThinking?: boolean;
}
