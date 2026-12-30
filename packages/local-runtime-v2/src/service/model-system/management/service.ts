import type { DiscoveredModel } from '../connectivity/discover-models.js';
import { enabledCustomProviders, type ModelCacheStatusView } from '../catalog/list-models.js';
import type { ModelCacheData } from '../catalog/model-cache.js';
import { MINIMAX_API_PROVIDER_ID } from '../identity.js';
import { LocalModelProviderError } from '../contracts.js';
import {
  discoverUserModelsCandidate as discoverUserModelsCandidateOperation,
  saveUserModelProviderCandidate as saveUserModelProviderCandidateOperation,
  testUserModelCandidate as testUserModelCandidateOperation,
  updateUserModelParameters as updateUserModelParametersOperation,
} from './service-candidate-operations.js';
import {
  assertModelSelectable as assertModelSelectableOperation,
  discoverModels as discoverModelsOperation,
  testModel as testModelOperation,
  testProvider as testProviderOperation,
} from './service-connection-operations.js';
import { ModelProviderServiceContext } from './service-context.js';
import {
  testUserModelApiKey as testUserModelApiKeyOperation,
  unrestUserModelApiKey as unrestUserModelApiKeyOperation,
} from '../byok-keys/operations.js';
import type { ApiKeyProbeView } from '../byok-keys/key-pool.js';
import { readApiKeys } from '../byok-keys/key-list.js';
import { customProviderViewOptions, modelAccessBindingMissingError } from './service-helpers.js';
import {
  modelAccessCatalogCurrent as modelAccessCatalogCurrentOperation,
  queryModelAccessUsage as queryModelAccessUsageOperation,
  upsertModelAccessProvider as upsertModelAccessProviderOperation,
  adoptModelAccessInstallations,
} from '../model-access/operations.js';
import {
  isModelAccessProvider,
  readModelAccessMetadata,
} from '../model-access/projection.js';
import {
  getModelAccessFailover as getModelAccessFailoverOperation,
  setModelAccessFailover as setModelAccessFailoverOperation,
  type ModelAccessFailoverView,
} from '../failover/failover-operations.js';
import { parseProviderId } from '../resolution/model-key.js';
import {
  createUserProvider as createUserProviderOperation,
  deleteUserProvider as deleteUserProviderOperation,
  duplicateUserProvider as duplicateUserProviderOperation,
  updateUserProvider as updateUserProviderOperation,
} from './service-custom-provider-operations.js';
import {
  deleteMinimaxApiKey as deleteMinimaxApiKeyOperation,
  getMinimaxApiKeyStatus as getMinimaxApiKeyStatusOperation,
  getMinimaxModelSource as getMinimaxModelSourceOperation,
  setMinimaxModelSource as setMinimaxModelSourceOperation,
  updateMinimaxModelContext as updateMinimaxModelContextOperation,
  upsertMinimaxApiKey as upsertMinimaxApiKeyOperation,
} from './service-minimax-operations.js';
import {
  type ApiKeyView,
  type LocalRuntimeConfig,
  type LocalCustomProviderConfig,
  type LocalModelProviderServiceDeps,
  type ModelAccessUsageView,
  type ModelContextUpdateOutcome,
  type ModelProviderTestOutcome,
  type ModelProviderOperationOptions,
  type SaveUserModelProviderCandidateOutcome,
  type UserModelInputView,
  type UserModelProviderCandidateView,
} from '../contracts.js';
import {
  buildBuiltinProviderView,
  buildCustomProviderView,
  type ModelProviderView,
} from '../catalog/provider-views.js';

export type { ModelProviderView } from '../catalog/provider-views.js';
export type {
  ModelAccessFailoverMemberView,
  ModelAccessFailoverView,
} from '../failover/failover-operations.js';
export { LocalModelProviderError } from '../contracts.js';
export type {
  LocalModelProviderServiceDeps,
  ModelContextUpdateOutcome,
  ModelProviderTestOutcome,
  SaveUserModelProviderCandidateOutcome,
  UserModelInputView,
  UserModelProviderCandidateView,
} from '../contracts.js';

/** Stable public facade for local model-provider operations. */
export class LocalModelProviderService {
  private readonly context: ModelProviderServiceContext;

  constructor(deps: LocalModelProviderServiceDeps) {
    this.context = new ModelProviderServiceContext(deps);
  }

  /**
   * The config every catalog, selection and replacement read uses: agent model access
   * providers carry their committed catalog, and withdrawn ones are marked `withdrawn` so
   * they list no models and their references are replaced (never persisted).
   */
  modelCatalogConfig(): LocalRuntimeConfig {
    const config = this.context.deps.configGetter();
    const catalog = this.context.deps.modelAccess?.catalog;
    if (!catalog && !Object.values(config.custom_provider ?? {}).some(isModelAccessProvider))
      return config;
    return {
      ...config,
      custom_provider: Object.fromEntries(
        Object.entries(config.custom_provider ?? {}).map(([key, provider]) => {
          if (!isModelAccessProvider(provider)) return [key, provider];
          if (this.modelAccessWithdrawn(provider)) return [key, { ...provider, withdrawn: true }];
          return [key, catalog ? { ...provider, models: catalog(key) } : provider];
        }),
      ),
    };
  }

  /**
   * An agent model access provider this build or the server no longer offers: the build
   * does not ship model access (no owner), or the server turned the service or this
   * provider off. A missing sign-in is not withdrawal; the user can sign in again.
   */
  private modelAccessWithdrawn(provider: LocalCustomProviderConfig): boolean {
    const access = this.context.deps.modelAccess;
    if (!access) return true;
    const meta = readModelAccessMetadata(provider);
    return access.withdrawn?.(meta?.providerId ?? '', meta?.installationId) === true;
  }

  loadCacheData(): ModelCacheData {
    return this.context.deps.cache.load();
  }

  listEffectiveProviders(): ModelProviderView[] {
    const config = this.context.deps.configGetter();
    const cache = this.context.deps.cache.load();
    // minimax_api models share the builtin MiniMax catalog. Source routing is
    // resolved at inference time, so only custom providers are appended here.
    const providers: ModelProviderView[] = Object.entries(config.provider ?? {}).map(
      ([providerId, provider]) => buildBuiltinProviderView(config, cache, providerId, provider),
    );
    const viewOptions = customProviderViewOptions(this.context.deps);
    for (const [providerKey, provider] of enabledCustomProviders(config)) {
      providers.push(
        buildCustomProviderView(config, cache, { providerKey, provider }, viewOptions),
      );
    }
    return providers;
  }

  listVisibleUserProviders(): ModelProviderView[] {
    const config = this.modelCatalogConfig();
    const all = this.listUserProviders();
    const views = all.map((view) => {
      const key = parseProviderId(view.providerId)?.providerKey;
      if (!key || !view.modelAccess || view.modelAccess.groupProviderId !== view.providerId)
        return view;
      const provider = config.custom_provider?.[key];
      const grouped = provider
        ? buildCustomProviderView(
            config,
            this.context.deps.cache.load(),
            { providerKey: key, provider },
            customProviderViewOptions(this.context.deps),
          )
        : view;
      // The group row stands for its accounts: the anchor key is a stable route, not an account,
      // so it reads ready while any account of the group is ready.
      const accountReady = all.some(
        (item) =>
          item.modelAccess?.groupProviderId === view.providerId &&
          item.modelAccess.status === 'ready',
      );
      return grouped.modelAccess && accountReady
        ? { ...grouped, modelAccess: { ...grouped.modelAccess, status: 'ready' as const } }
        : grouped;
    });
    return views.filter((p) => {
      if (!p.modelAccess) return true;
      const key = parseProviderId(p.providerId)?.providerKey ?? p.providerId;
      const provider = config.custom_provider?.[key];
      if (provider?.withdrawn === true) return false;
      return this.context.deps.modelAccess?.subscriptionAllowed?.(key) !== false;
    });
  }

  listUserProviders(): ModelProviderView[] {
    const config = this.context.deps.configGetter();
    const cache = this.context.deps.cache.load();
    const viewOptions = customProviderViewOptions(this.context.deps);
    return Object.entries(config.custom_provider ?? {}).map(([providerKey, provider]) =>
      buildCustomProviderView(config, cache, { providerKey, provider }, viewOptions),
    );
  }

  revealModelProviderApiKey(input: { providerId: string; keyId?: string }): string {
    const config = this.context.deps.configGetter();
    if (input.providerId === MINIMAX_API_PROVIDER_ID) {
      const apiKey = config.minimax_api?.apiKey;
      if (!apiKey?.trim()) {
        throw new LocalModelProviderError(400, 'MiniMax API key is not configured', 'NO_API_KEY');
      }
      return apiKey;
    }
    const identity = parseProviderId(input.providerId);
    const provider =
      identity?.source === 'custom_provider'
        ? config.custom_provider?.[identity.providerKey]
        : undefined;
    if (!provider) {
      throw new LocalModelProviderError(404, 'Model provider not found', 'PROVIDER_NOT_FOUND');
    }
    assertProviderKeyRevealable(provider);
    const apiKey = input.keyId
      ? readApiKeys(provider).find((key) => key.id === input.keyId)?.key
      : provider.options?.apiKey;
    if (input.keyId && !apiKey) {
      throw new LocalModelProviderError(404, 'API key not found', 'API_KEY_NOT_FOUND');
    }
    if (!apiKey?.trim()) {
      throw new LocalModelProviderError(400, 'Provider API key is not configured', 'NO_API_KEY');
    }
    return apiKey;
  }

  getMinimaxApiKeyStatus(): {
    hasApiKey: boolean;
    maskedApiKey?: string;
    cachedStatus?: ModelCacheStatusView;
  } {
    return getMinimaxApiKeyStatusOperation(this.context);
  }

  getMinimaxModelSource(): 'token_plan' | 'minimax_api_key' {
    return getMinimaxModelSourceOperation(this.context);
  }

  async setMinimaxModelSource(source: 'token_plan' | 'minimax_api_key'): Promise<string> {
    return setMinimaxModelSourceOperation(this.context, source);
  }

  async updateMinimaxModelContext(input: {
    modelId: string;
    contextLimit: number;
    expectedContextLimit: number;
  }): Promise<ModelContextUpdateOutcome> {
    return updateMinimaxModelContextOperation(this.context, input);
  }

  async upsertMinimaxApiKey(input: {
    apiKey: string;
    saveAndUse?: boolean;
  }): Promise<ModelProviderView> {
    return upsertMinimaxApiKeyOperation(this.context, input);
  }

  async createUserProvider(input: {
    name?: string;
    baseUrl: string;
    apiKey: string;
    apiFormat?: string;
    headers?: Record<string, string>;
    models?: UserModelInputView[];
    saveAndUse?: boolean;
  }): Promise<ModelProviderView> {
    return createUserProviderOperation(this.context, input);
  }

  async updateUserProvider(input: {
    providerId: string;
    name?: string;
    baseUrl?: string;
    apiKey?: string;
    apiFormat?: string;
    headers?: Record<string, string>;
    removeHeaders?: string[];
    enabled?: boolean;
    models?: UserModelInputView[];
    saveAndUse?: boolean;
  }): Promise<ModelProviderView> {
    return updateUserProviderOperation(this.context, input);
  }

  async duplicateUserProvider(input: {
    providerId: string;
    name?: string;
  }): Promise<ModelProviderView> {
    return duplicateUserProviderOperation(this.context, input);
  }

  async testUserModelCandidate(
    candidate: UserModelProviderCandidateView,
    modelId: string,
  ): Promise<ModelProviderTestOutcome> {
    return testUserModelCandidateOperation(this.context, candidate, modelId);
  }

  async discoverUserModelsCandidate(
    candidate: UserModelProviderCandidateView,
  ): Promise<DiscoveredModel[]> {
    return discoverUserModelsCandidateOperation(this.context, candidate);
  }

  /** One key of a draft; remembers only its latest result (no rest, no reorder). */
  async testUserModelApiKey(input: {
    candidate: UserModelProviderCandidateView;
    keyIndex: number;
    modelId?: string;
  }): Promise<ApiKeyProbeView> {
    return testUserModelApiKeyOperation(this.context, input);
  }

  unrestUserModelApiKey(input: { providerId: string; keyId: string }): ApiKeyView {
    return unrestUserModelApiKeyOperation(this.context, input);
  }

  async saveUserModelProviderCandidate(input: {
    candidate: UserModelProviderCandidateView;
    modelId?: string;
    saveAndUse?: boolean;
    skipConnectionTest?: boolean;
    /** Process-local guard; never part of the DesktopService request. */
    beforeCommit?: () => void;
    /** Import-only idempotency; never part of the DesktopService request. */
    importIfExisting?: boolean;
    /** Host-only provenance; never accepted from the DesktopService candidate DTO. */
    apiImport?: import('../../model-access-extension/index.js').ModelAccessApiProvenance;
  }): Promise<SaveUserModelProviderCandidateOutcome> {
    return saveUserModelProviderCandidateOperation(this.context, input);
  }

  async updateUserModelParameters(input: {
    providerId: string;
    modelId: string;
    contextLimit: number;
    maxOutputTokens: number;
    expectedContextLimit: number;
    expectedMaxOutputTokens: number;
  }): Promise<ModelProviderTestOutcome> {
    return updateUserModelParametersOperation(this.context, input);
  }

  async deleteUserProvider(input: { providerId: string }): Promise<void> {
    if (input.providerId === MINIMAX_API_PROVIDER_ID) {
      return deleteMinimaxApiKeyOperation(this.context);
    }
    return deleteUserProviderOperation(this.context, input);
  }

  async testProvider(
    providerId: string,
    opts?: ModelProviderOperationOptions & { apiKeyOverride?: string },
  ): Promise<ModelProviderTestOutcome> {
    return testProviderOperation(this.context, providerId, opts);
  }

  async testModel(
    providerId: string,
    modelId: string,
    options?: ModelProviderOperationOptions,
  ): Promise<ModelProviderTestOutcome> {
    return testModelOperation(this.context, providerId, modelId, options);
  }

  /**
   * Commit the provider entry for a binding that login/borrow already wrote.
   * Called by the host after a completed login or an explicit "use current".
   */
  async upsertModelAccessProvider(
    providerKey: string,
    input: { name: string; hostAgentId?: string },
    options?: ModelProviderOperationOptions,
  ): Promise<ModelProviderView> {
    const access = this.requireModelAccess();
    await upsertModelAccessProviderOperation(
      {
        access,
        updateByokConfig: this.context.deps.updateByokConfig,
        rankModelsByRecency: this.context.deps.rankModelsByRecency,
      },
      providerKey,
      input,
      options?.modelAccess,
    );
    return this.context.requireCustomProviderView(providerKey);
  }

  /** Re-points provider entries whose bindings official delivery moved to a new installation. */
  async adoptModelAccessInstallations(providerKeys: readonly string[]): Promise<readonly string[]> {
    const access = this.context.deps.modelAccess;
    if (!access) return [];
    return adoptModelAccessInstallations(
      { access, updateByokConfig: this.context.deps.updateByokConfig },
      providerKeys,
    );
  }

  /** The primary's backup accounts and their in-memory state (never a credential). */
  getModelAccessFailover(providerId: string): ModelAccessFailoverView {
    return getModelAccessFailoverOperation(
      this.failoverDeps(),
      this.context.deps.modelAccess?.failover,
      providerId,
    );
  }

  /** Validates the pool against the member rules and stores provider keys on the primary. */
  setModelAccessFailover(input: {
    readonly providerId: string;
    readonly enabled: boolean;
    readonly backups: readonly string[];
    readonly members?: readonly string[];
  }): Promise<ModelAccessFailoverView> {
    return setModelAccessFailoverOperation(
      { ...this.failoverDeps(), updateByokConfig: this.context.deps.updateByokConfig },
      this.context.deps.modelAccess?.failover,
      input,
    );
  }

  private failoverDeps() {
    const access = this.context.deps.modelAccess;
    return {
      config: this.context.deps.configGetter,
      binding: (providerKey: string) => access?.bindings?.peek(providerKey),
      ...(access?.installationActive ? { installationActive: access.installationActive } : {}),
    };
  }

  /** Explicit usage lookup for an extension-owned provider; never persisted. */
  async queryModelAccessUsage(
    providerId: string,
    options?: ModelProviderOperationOptions,
  ): Promise<ModelAccessUsageView> {
    const access = this.requireModelAccess();
    const providerKey = parseProviderId(providerId)?.providerKey;
    const provider = providerKey
      ? this.context.deps.configGetter().custom_provider?.[providerKey]
      : undefined;
    if (!providerKey || !provider || !isModelAccessProvider(provider)) {
      throw new LocalModelProviderError(404, 'Model provider not found', 'PROVIDER_NOT_FOUND');
    }
    if (provider.enabled === false)
      throw new LocalModelProviderError(400, 'Model provider is disabled', 'PROVIDER_DISABLED');
    if (!access.requests.owns(providerKey)) throw modelAccessBindingMissingError();
    return queryModelAccessUsageOperation(access, providerKey, options?.modelAccess);
  }

  /**
   * Providers whose models cannot run now: extension providers whose committed catalog
   * is not usable (binding missing, mismatched or from an earlier account). The picker hides
   * their models; the settings view still lists the provider with its status.
   */
  unavailableModelAccessProviderIds(): ReadonlySet<string> {
    const access = this.context.deps.modelAccess;
    const result = new Set<string>();
    for (const [providerKey, provider] of Object.entries(
      this.context.deps.configGetter().custom_provider ?? {},
    )) {
      if (!provider) continue;
      if (!isModelAccessProvider(provider)) continue;
      const group = readModelAccessMetadata(provider)?.groupEntryKey;
      if (group && group !== providerKey) {
        result.add(`custom_provider:${providerKey}`);
        continue;
      }
      if (!modelAccessCatalogCurrentOperation(access, providerKey, provider))
        result.add(`custom_provider:${providerKey}`);
    }
    return result;
  }

  private requireModelAccess(): NonNullable<LocalModelProviderServiceDeps['modelAccess']> {
    const access = this.context.deps.modelAccess;
    if (!access)
      throw new LocalModelProviderError(
        503,
        'Model access unavailable',
        'MODEL_ACCESS_UNAVAILABLE',
      );
    return access;
  }

  async discoverModels(
    providerId: string,
    options?: ModelProviderOperationOptions,
  ): Promise<DiscoveredModel[]> {
    return discoverModelsOperation(this.context, providerId, options);
  }

  assertModelSelectable(providerId: string, modelId: string): void {
    assertModelSelectableOperation(this.context, providerId, modelId);
  }
}

/** Only a stored BYOK key can be revealed; extension and OAuth credentials cannot. */
function assertProviderKeyRevealable(provider: LocalCustomProviderConfig): void {
  if (isModelAccessProvider(provider)) {
    throw new LocalModelProviderError(
      400,
      'Extension credentials cannot be revealed',
      'MODEL_ACCESS_READ_ONLY',
    );
  }
  if (
    provider.kind === 'oauth' ||
    provider.options?.authMode === 'oauth' ||
    provider.api === 'openai-codex-responses'
  ) {
    throw new LocalModelProviderError(
      400,
      'OAuth credentials cannot be revealed',
      'VALIDATION_ERROR',
    );
  }
}
