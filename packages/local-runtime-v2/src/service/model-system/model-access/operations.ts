import { joinSubscriptionGroup } from '../failover/pool-groups.js';
import { resetSubscriptionModelDefaults } from '../catalog/provider-presets/subscription-defaults.js';
import { randomUUID } from 'node:crypto';
import { streamSimple, type Model, type Api } from '@earendil-works/pi-ai';
import { withLLMRetry } from '@mavis/agent-core/pi-turn-runner';
type AccessModel = any;
import { ModelAccessRequestError } from '../../model-access-extension/index.js';
import type {
  ImportModelAccessApi,
  ModelAccessApiImportWriter,
  ModelAccessApiProvenance,
  ModelAccessPackageService,
} from '../../model-access-extension/index.js';
import {
  LocalModelProviderError,
  type DiscoveredModel,
  type LocalByokConfigDraft,
  type LocalCustomProviderConfig,
  type LocalCustomProvidersConfig,
  type LocalModelConfig,
  type LocalModelResolverOptions,
  type LocalModelProviderServiceDeps,
  type LocalRuntimeConfig,
  type ModelAccessBindingFacts,
  type ModelAccessOperationOptions,
  type ModelAccessUsageView,
  type ModelConnectionTestResult,
  type SaveUserModelProviderCandidateOutcome,
  type UserModelProviderCandidateView,
} from '../contracts.js';
import { parseProviderId } from '../resolution/model-key.js';
import { BYOK_FALLBACK_MODEL_LIMITS } from '../resolution/model-resolver-byok.js';
import { isModelAccessApi, isModelProviderApi } from '../identity.js';
import { openModelAccessCall, requireModelAccessAttempt } from './lifecycle.js';
import {
  isModelAccessProvider,
  modelAccessProviderConfig,
  modelAccessUsageView,
  readModelAccessMetadata,
} from './projection.js';

type Access = NonNullable<LocalModelResolverOptions['modelAccess']>;
type UpdateByokConfig = (
  mutate: (draft: LocalByokConfigDraft, current: LocalRuntimeConfig) => void | Promise<void>,
  beforeCommit?: () => void,
) => Promise<unknown>;

interface ModelAccessApiProviders {
  saveUserModelProviderCandidate(input: {
    candidate: UserModelProviderCandidateView;
    skipConnectionTest: true;
    importIfExisting: true;
    apiImport: ModelAccessApiProvenance;
    beforeCommit: () => void;
  }): Promise<SaveUserModelProviderCandidateOutcome>;
}

/** The package owner rereads and commits; imported APIs remain ordinary, independent BYOK. */
export function importModelAccessApi(
  scanner: ModelAccessPackageService['apiScan'],
  providers: ModelAccessApiProviders,
  input: ImportModelAccessApi,
): Promise<string> {
  const writer: ModelAccessApiImportWriter = {
    commit: async ({ candidate, provenance, assertCurrent }: any) => {
      if (!isModelProviderApi(candidate.api))
        throw new LocalModelProviderError(
          400,
          'Unsupported API import protocol',
          'INVALID_API_FORMAT',
        );
      assertCurrent();
      const result = await providers.saveUserModelProviderCandidate({
        candidate: {
          name: candidate.upstream,
          baseUrl: candidate.baseUrl,
          apiKey: candidate.apiKey,
          apiFormat: candidate.api,
          headers: candidate.headers ? { ...candidate.headers } : undefined,
          models: candidate.models.map((model: any) => ({
            modelId: model.id,
            name: model.name,
            ...(model.contextWindow === undefined && model.maxOutputTokens === undefined
              ? {}
              : { limit: { context: model.contextWindow, output: model.maxOutputTokens } }),
            ...(model.input ? { modalities: { input: [...model.input] } } : {}),
            ...(model.reasoning ? { effortOptions: [...model.reasoning] } : {}),
          })),
        },
        skipConnectionTest: true,
        importIfExisting: true,
        apiImport: provenance,
        beforeCommit: assertCurrent,
      });
      if (!result.ok || !result.provider)
        throw new LocalModelProviderError(500, 'API import failed', 'MODEL_ACCESS_IMPORT_FAILED');
      return result.provider.providerId;
    },
  };
  return scanner.importCandidate(input, writer);
}

/** Metadata-only routing; disabled/missing packages still own their bindings. */
export function modelAccessProviderKey(
  access: Access | undefined,
  providerId: string,
): string | undefined {
  const key = parseProviderId(providerId)?.providerKey;
  return key && access?.requests.owns(key) ? key : undefined;
}

/** One explicit, tool-free probe. Never stores rotating credentials or a legacy cache fingerprint. */
export async function testModelAccessProvider(
  access: Access,
  providerKey: string,
  modelId?: string,
  options: ModelAccessOperationOptions & {
    /** A model the user added by hand, which the extension does not list; tried as committed. */
    readonly manual?: AccessModel;
  } = {},
): Promise<ModelConnectionTestResult> {
  const manual = options.manual;
  const budget = operationBudget(options);
  try {
    budget.assertCurrent();
    const { call, lease } = await openModelAccessCall(access, providerKey, budget.signal);
    try {
      budget.assertCurrent();
      const models = await call.models();
      budget.assertCurrent();
      const selected =
        modelId === undefined
          ? models[0]
          : (models.find((model: any) => model.id === modelId) ??
            (manual?.id === modelId ? manual : undefined));
      if (!selected)
        throw new LocalModelProviderError(
          404,
          'Model not found in the extension catalog',
          'MODEL_NOT_FOUND',
        );
      const model = probeModel(providerKey, selected);
      const stream = withLLMRetry(requireModelAccessAttempt(streamSimple), {
        sessionId: 'model-access:probe',
        turnId: `probe_${randomUUID()}`,
        scope: 'probe',
        lifecycle: { open: async () => lease },
        policy: { maxRetries: 0 },
      });
      const response = await stream(
        model,
        {
          messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
          tools: [],
        },
        { signal: lease.signal, maxTokens: model.maxTokens, maxRetries: 0 },
      );
      const final = await response.result();
      budget.assertCurrent();
      // Provider text may contain credentials. Do not project it into diagnostics/status.
      if (final.stopReason === 'error' || final.stopReason === 'aborted') {
        return {
          ok: false,
          errorCode: 'provider_error',
          errorMessage: 'Model access probe failed',
        };
      }
      return { ok: true };
    } finally {
      await lease.close();
      budget.assertCurrent();
    }
  } catch (error) {
    const stopped = budget.failure();
    return {
      ok: false,
      errorCode: stopped?.code ?? safeErrorCode(error),
      errorMessage: stopped?.message ?? 'Model access probe failed',
    };
  } finally {
    budget.close();
  }
}

/** A committed model the user added by hand, as a request model; undefined for any other. */
export function manualAccessModel(
  modelId: string,
  model: LocalModelConfig | undefined,
): AccessModel | undefined {
  const api = model?.provider?.api;
  if (model?.configuration_source !== 'manual' || typeof api !== 'string') return undefined;
  return {
    id: modelId,
    api,
    ...(model.name ? { name: model.name } : {}),
    ...(model.limit?.context ? { contextWindow: model.limit.context } : {}),
    ...(model.limit?.output ? { maxOutputTokens: model.limit.output } : {}),
  };
}

/** Query the owner catalog without mutating BYOK or reading its old credentials. @internal */
export async function discoverModelAccessModels(
  access: Access,
  providerKey: string,
  options: ModelAccessOperationOptions = {},
): Promise<DiscoveredModel[]> {
  return (await readModelAccessCatalog(access, providerKey, options)).models.map(discoveredModel);
}

/**
 * Read one catalog under a single call. The binding identity is compared before
 * and after, so a catalog fetched while the external account changed is never
 * committed under the new subject (and vice versa).
 */
async function readModelAccessCatalog(
  access: Access,
  providerKey: string,
  options: ModelAccessOperationOptions = {},
): Promise<{
  readonly models: readonly AccessModel[];
  readonly binding?: ModelAccessBindingFacts;
}> {
  const budget = operationBudget(options);
  try {
    budget.assertCurrent();
    const before = access.bindings?.peek(providerKey);
    const { call, lease } = await openModelAccessCall(access, providerKey, budget.signal);
    try {
      budget.assertCurrent();
      const models = await call.models();
      budget.assertCurrent();
      const after = access.bindings?.peek(providerKey);
      if (access.bindings) assertSameSubject(before, after);
      return { models, ...(after ? { binding: after } : {}) };
    } finally {
      await lease.close();
      budget.assertCurrent();
    }
  } catch (error) {
    throw budget.failure() ?? error;
  } finally {
    budget.close();
  }
}

/**
 * Discover and commit the extension catalog for an existing provider entry.
 * Same subject keeps user toggles; a changed subject replaces the catalog.
 */
export async function refreshModelAccessCatalog(
  deps: {
    readonly access: Access;
    readonly configGetter: () => LocalRuntimeConfig;
    readonly updateByokConfig: UpdateByokConfig;
  },
  providerKey: string,
  options: ModelAccessOperationOptions = {},
): Promise<DiscoveredModel[]> {
  const { models, binding } = await readModelAccessCatalog(deps.access, providerKey, options);
  // Resolver-only ports carry no binding metadata and therefore cannot commit a catalog.
  if (!deps.access.bindings) return models.map(discoveredModel);
  if (!binding) throw bindingMissing();
  // A binding without a model-access entry (or one shadowing an ordinary entry)
  // is listed but never written over: upsert is the only entry creator.
  if (!isModelAccessProvider(deps.configGetter().custom_provider?.[providerKey]))
    return models.map(discoveredModel);
  await deps.updateByokConfig((draft) => {
    const tree = (draft.custom_provider ?? {}) as LocalCustomProvidersConfig;
    const current = tree[providerKey];
    if (!isModelAccessProvider(current) || !current) {
      throw new LocalModelProviderError(409, 'Extension provider was removed', 'PROVIDER_CHANGED');
    }
    assertBindingOwnsEntry(current, binding);
    assertBindingUnchanged(deps.access, providerKey, binding);
    tree[providerKey] = modelAccessProviderConfig({
      binding,
      models,
      name: current.name ?? providerKey,
      previous: current,
      ...hostAgent(current),
    });
    draft.custom_provider = tree as Record<string, unknown>;
  });
  return models.map(discoveredModel);
}

/**
 * After official delivery moved bindings to another installation (a package split), point each
 * provider entry at the binding's new installation. Catalog, toggles and failover stay: the
 * account and identity revision are unchanged. Entries whose binding did not move are skipped.
 */
export async function adoptModelAccessInstallations(
  deps: { readonly access: Access; readonly updateByokConfig: UpdateByokConfig },
  providerKeys: readonly string[],
): Promise<readonly string[]> {
  const adopted: string[] = [];
  if (!deps.access.bindings || providerKeys.length === 0) return adopted;
  await deps.updateByokConfig((draft) => {
    const tree = (draft.custom_provider ?? {}) as LocalCustomProvidersConfig;
    for (const key of providerKeys) {
      const current = tree[key];
      const meta = readModelAccessMetadata(current);
      const binding = deps.access.bindings?.peek(key);
      if (!current || !meta || !binding || binding.providerId !== meta.providerId) continue;
      if (binding.installationId === meta.installationId) continue;
      const access = (current.options?.modelAccess ?? {}) as Record<string, unknown>;
      tree[key] = {
        ...current,
        options: {
          ...current.options,
          modelAccess: { ...access, installationId: binding.installationId },
        },
      };
      adopted.push(key);
    }
    draft.custom_provider = tree as Record<string, unknown>;
  });
  return adopted;
}

/**
 * Create or update the provider entry after login/borrow committed a binding.
 * The entry is metadata only; credentials remain inside the binding owner.
 */
export async function upsertModelAccessProvider(
  deps: {
    readonly access: Access;
    readonly updateByokConfig: UpdateByokConfig;
    readonly rankModelsByRecency?: LocalModelProviderServiceDeps['rankModelsByRecency'];
  },
  providerKey: string,
  input: { readonly name: string; readonly hostAgentId?: string },
  options: ModelAccessOperationOptions = {},
): Promise<void> {
  const budget = operationBudget(options);
  try {
    const { models, binding } = await readModelAccessCatalog(deps.access, providerKey, {
      ...options,
      signal: budget.signal,
    });
    if (!binding) throw bindingMissing();
    if (models.length === 0) {
      throw new LocalModelProviderError(
        409,
        'Extension catalog is empty',
        'MODEL_ACCESS_CATALOG_EMPTY',
      );
    }
    let assertMembers: (() => void) | undefined;
    const assertCurrent = () => {
      budget.assertCurrent();
      assertMembers?.();
      assertBindingUnchanged(deps.access, providerKey, binding);
      if (deps.access.installationActive?.(binding.installationId) === false)
        throw new ModelAccessRequestError('request_unavailable');
      if (deps.access.subscriptionAllowed?.(providerKey) === false)
        throw new LocalModelProviderError(
          403,
          'Agent subscriptions are disabled',
          'MODEL_ACCESS_SUBSCRIPTION_DISABLED',
        );
    };
    await deps.updateByokConfig(async (draft, current) => {
      const tree = (draft.custom_provider ?? {}) as LocalCustomProvidersConfig;
      const previous = tree[providerKey];
      // Never take over an ordinary BYOK/OAuth/borrowed entry under the same key.
      if (previous && !isModelAccessProvider(previous)) {
        throw new LocalModelProviderError(
          409,
          'Provider key is owned by another provider',
          'PROVIDER_CONFLICT',
        );
      }
      assertBindingUnchanged(deps.access, providerKey, binding);
      tree[providerKey] = modelAccessProviderConfig({
        binding,
        models,
        name: input.name,
        ...(previous ? { previous } : {}),
        ...(input.hostAgentId ? { hostAgentId: input.hostAgentId } : hostAgent(previous)),
      });
      joinSubscriptionGroup(tree, providerKey, (key) => deps.access.bindings?.peek(key));
      assertMembers = await resetSubscriptionModelDefaults(
        {
          config: () => ({ ...current, custom_provider: tree }),
          binding: (key) => deps.access.bindings?.peek(key),
          installationActive: deps.access.installationActive,
          rankModelsByRecency: deps.rankModelsByRecency,
        },
        tree,
        providerKey,
        budget.signal,
      );
      assertCurrent();
      draft.custom_provider = tree as Record<string, unknown>;
    }, assertCurrent);
  } catch (error) {
    throw budget.failure() ?? error;
  } finally {
    budget.close();
  }
}

/** Explicit, non-persisted usage lookup; vendor text never reaches the caller. */
export async function queryModelAccessUsage(
  access: Access,
  providerKey: string,
  options: ModelAccessOperationOptions = {},
): Promise<ModelAccessUsageView> {
  const budget = operationBudget(options);
  try {
    budget.assertCurrent();
    const before = access.bindings?.peek(providerKey);
    const { call, lease } = await openModelAccessCall(access, providerKey, budget.signal);
    try {
      budget.assertCurrent();
      const usage = await call.usage();
      budget.assertCurrent();
      const after = access.bindings?.peek(providerKey);
      if (access.bindings) assertSameSubject(before, after);
      return modelAccessUsageView(usage, after?.identityRevision ?? call.binding.identityRevision);
    } finally {
      await lease.close();
      budget.assertCurrent();
    }
  } catch (error) {
    const stopped = budget.failure();
    if (stopped) throw stopped;
    if (error instanceof LocalModelProviderError && error.code === 'MODEL_ACCESS_IDENTITY_CHANGED')
      throw error;
    throw new LocalModelProviderError(
      502,
      'Extension usage query failed',
      'MODEL_ACCESS_USAGE_FAILED',
    );
  } finally {
    budget.close();
  }
}

/** Selection checks metadata only: no credential read, no vendor request. */
export function assertModelAccessSelectable(
  access: Access | undefined,
  providerKey: string,
  provider: LocalCustomProviderConfig,
  modelId: string,
): void {
  if (provider.enabled === false) {
    throw new LocalModelProviderError(400, 'Model provider is disabled', 'PROVIDER_DISABLED');
  }
  if (access?.subscriptionAllowed?.(providerKey) === false)
    throw new LocalModelProviderError(
      403,
      'Agent subscriptions are disabled; enable them or choose another model',
      'MODEL_ACCESS_SUBSCRIPTION_DISABLED',
    );
  if (!access?.requests.owns(providerKey) && !access?.failover?.plan(providerKey)?.grouped)
    throw bindingMissing();
  if (!modelAccessCatalogCurrent(access, providerKey, provider)) {
    throw new LocalModelProviderError(
      409,
      'Extension account changed; refresh its models first',
      'MODEL_ACCESS_CATALOG_STALE',
    );
  }
  const model = access.catalog
    ? access.catalog(providerKey)?.[modelId]
    : provider.models?.[modelId];
  if (!model || model.enabled === false) {
    throw new LocalModelProviderError(
      404,
      'Model not found in the extension catalog',
      'MODEL_NOT_FOUND',
    );
  }
}

/**
 * The committed catalog belongs to the current subject. Resolver-only ports
 * without binding metadata cannot tell and defer to the per-call identity check.
 */
export function modelAccessCatalogCurrent(
  access: Access | undefined,
  providerKey: string,
  provider: LocalCustomProviderConfig,
): boolean {
  if (access?.subscriptionAllowed?.(providerKey) === false) return false;
  const plan = access?.failover?.plan(providerKey);
  if (plan?.grouped) return plan.members.length > 0;
  if (!access?.bindings) return access?.requests.owns(providerKey) === true;
  const binding = access.bindings.peek(providerKey);
  const meta = readModelAccessMetadata(provider);
  return (
    !!binding &&
    !!meta &&
    access.subscriptionAllowed?.(providerKey) !== false &&
    access.installationActive?.(binding.installationId) !== false &&
    binding.installationId === meta.installationId &&
    binding.providerId === meta.providerId &&
    binding.identityRevision === meta.catalogIdentityRevision
  );
}

function discoveredModel(model: AccessModel): DiscoveredModel {
  return {
    modelId: model.id,
    ...(model.name === undefined ? {} : { displayName: model.name }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
    // Legacy DTO can represent text/image only; the extension catalog remains authoritative.
    ...(model.input
      ? {
          input: model.input.filter(
            (kind: any): kind is 'text' | 'image' => kind === 'text' || kind === 'image',
          ),
        }
      : {}),
    ...(model.reasoning ? { reasoningEfforts: model.reasoning } : {}),
    ...(model.creditMultiplier === undefined ? {} : { creditMultiplier: model.creditMultiplier }),
  };
}

function assertSameSubject(
  before: ModelAccessBindingFacts | undefined,
  after: ModelAccessBindingFacts | undefined,
): void {
  if (!before || !after) throw bindingMissing();
  if (before.kind !== after.kind || before.identityRevision !== after.identityRevision) {
    throw new LocalModelProviderError(
      409,
      'Extension account changed during the operation',
      'MODEL_ACCESS_IDENTITY_CHANGED',
    );
  }
}

function assertBindingUnchanged(
  access: Access,
  providerKey: string,
  expected: ModelAccessBindingFacts,
): void {
  assertSameSubject(expected, access.bindings?.peek(providerKey));
}

function assertBindingOwnsEntry(
  provider: LocalCustomProviderConfig,
  binding: ModelAccessBindingFacts,
): void {
  const meta = readModelAccessMetadata(provider);
  if (
    meta &&
    (meta.installationId !== binding.installationId || meta.providerId !== binding.providerId)
  ) {
    throw new LocalModelProviderError(
      409,
      'Extension binding does not own this provider',
      'MODEL_ACCESS_BINDING_MISMATCH',
    );
  }
}

function hostAgent(provider: LocalCustomProviderConfig | undefined): { hostAgentId?: string } {
  const hostAgentId = readModelAccessMetadata(provider)?.hostAgentId;
  return hostAgentId ? { hostAgentId } : {};
}

function bindingMissing(): LocalModelProviderError {
  return new LocalModelProviderError(
    409,
    'Extension provider has no current binding; sign in again or remove it',
    'MODEL_ACCESS_BINDING_MISSING',
  );
}

/** One deadline spans admission, credential resolution, catalog, generation and cleanup. */
function operationBudget(options: ModelAccessOperationOptions) {
  const caller = options.signal;
  const deadlineAt = options.deadlineAt;
  if (deadlineAt !== undefined && !Number.isSafeInteger(deadlineAt))
    throw new ModelAccessRequestError('request_invalid');
  const expiresAt = Math.min(Date.now() + 10_000, deadlineAt ?? Infinity);
  const controller = new AbortController();
  const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
  const expire = (): void => {
    controller.abort();
  };
  const remaining = Math.max(0, expiresAt - Date.now());
  const timer = setTimeout(expire, remaining);
  timer.unref();
  if (remaining === 0) expire();
  const failure = (): LocalModelProviderError | undefined => {
    if (Date.now() >= expiresAt) expire();
    if (!signal.aborted) return undefined;
    return caller?.aborted
      ? new LocalModelProviderError(499, 'Model access operation cancelled', 'cancelled')
      : new LocalModelProviderError(408, 'Model access operation timed out', 'timeout');
  };
  return {
    signal,
    failure,
    assertCurrent: () => {
      const error = failure();
      if (error) throw error;
    },
    close: () => clearTimeout(timer),
  };
}

function probeModel(provider: string, model: AccessModel): Model<Api> {
  if (!isModelAccessApi(model.api)) throw new ModelAccessRequestError('request_transport_invalid');
  if (model.input && !model.input.includes('text'))
    throw new ModelAccessRequestError('request_transport_invalid');
  return {
    id: model.id,
    name: model.name ?? model.id,
    provider,
    api: model.api,
    baseUrl: 'https://model-access.invalid',
    reasoning: false,
    input: ['text'],
    contextWindow: model.contextWindow ?? BYOK_FALLBACK_MODEL_LIMITS.contextWindow,
    maxTokens: model.maxOutputTokens ?? 1_024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function safeErrorCode(error: unknown): string {
  if (error instanceof ModelAccessRequestError) return error.code;
  if (error instanceof LocalModelProviderError && error.code === 'MODEL_NOT_FOUND')
    return error.code;
  return 'request_unavailable';
}
