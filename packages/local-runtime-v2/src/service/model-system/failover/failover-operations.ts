import type {
  LocalByokConfigDraft,
  LocalCustomProvidersConfig,
  LocalRuntimeConfig,
} from '../contracts.js';
import { LocalModelProviderError } from '../contracts.js';
import { isModelAccessProvider, readModelAccessMetadata } from '../model-access/projection.js';
import { parseProviderId } from '../resolution/model-key.js';
import { CUSTOM_PROVIDER_ID_PREFIX } from '../identity.js';
import {
  FAILOVER_MAX_BACKUPS,
  failoverView,
  validateFailover,
  type FailoverMemberView,
  type FailoverMembershipDeps,
  type FailoverView,
} from './pool-config.js';
import type { ModelAccessFailoverPort } from './pool-lease.js';

type UpdateByokConfig = (
  mutate: (draft: LocalByokConfigDraft, current: LocalRuntimeConfig) => void | Promise<void>,
) => Promise<unknown>;

/** Public member: the provider id the renderer knows, never a binding locator. */
export interface ModelAccessFailoverMemberView extends Omit<FailoverMemberView, 'providerKey'> {
  readonly providerId: string;
}

export interface ModelAccessFailoverView {
  readonly supported: boolean;
  readonly enabled: boolean;
  readonly backups: readonly ModelAccessFailoverMemberView[];
  readonly candidates: readonly ModelAccessFailoverMemberView[];
  readonly selected?: readonly string[];
}

function keyOf(providerId: string): string {
  const parsed = parseProviderId(providerId);
  if (parsed?.source !== 'custom_provider')
    throw new LocalModelProviderError(404, 'Model provider not found', 'PROVIDER_NOT_FOUND');
  return parsed.providerKey;
}

function project(view: FailoverView): ModelAccessFailoverView {
  const member = ({ providerKey, ...rest }: FailoverMemberView): ModelAccessFailoverMemberView => ({
    ...rest,
    providerId: `${CUSTOM_PROVIDER_ID_PREFIX}${providerKey}`,
  });
  return {
    supported: view.supported,
    enabled: view.enabled,
    backups: view.backups.map(member),
    candidates: view.candidates.map(member),
    ...(view.selected
      ? { selected: view.selected.map((key) => `${CUSTOM_PROVIDER_ID_PREFIX}${key}`) }
      : {}),
  };
}

export function getModelAccessFailover(
  deps: FailoverMembershipDeps,
  port: ModelAccessFailoverPort | undefined,
  providerId: string,
): ModelAccessFailoverView {
  const requestedKey = keyOf(providerId);
  const providerKey =
    readModelAccessMetadata(deps.config().custom_provider?.[requestedKey])?.groupEntryKey ??
    requestedKey;
  const provider = deps.config().custom_provider?.[providerKey];
  if (!provider || !isModelAccessProvider(provider))
    throw new LocalModelProviderError(404, 'Model provider not found', 'PROVIDER_NOT_FOUND');
  if (!port) return { supported: false, enabled: false, backups: [], candidates: [] };
  return project(failoverView(deps, port.state, providerKey));
}

/**
 * Persists the pool on the primary (provider keys only, in order). Disabling keeps the list so
 * re-enabling restores it; an empty list with `enabled` true is accepted and simply never pools.
 */
export async function setModelAccessFailover(
  deps: FailoverMembershipDeps & { readonly updateByokConfig: UpdateByokConfig },
  port: ModelAccessFailoverPort | undefined,
  input: {
    readonly providerId: string;
    readonly enabled: boolean;
    readonly backups: readonly string[];
    readonly members?: readonly string[];
  },
): Promise<ModelAccessFailoverView> {
  if (!port)
    throw new LocalModelProviderError(
      400,
      'Backup accounts are unavailable',
      'MODEL_ACCESS_FAILOVER_UNSUPPORTED',
    );
  if (typeof input.enabled !== 'boolean' || !Array.isArray(input.backups))
    throw new LocalModelProviderError(400, 'Invalid model access request', 'VALIDATION_ERROR');
  const requestedKey = keyOf(input.providerId);
  const providerKey =
    readModelAccessMetadata(deps.config().custom_provider?.[requestedKey])?.groupEntryKey ??
    requestedKey;
  const backups = validateFailover(
    deps,
    providerKey,
    input.backups.map((id) => {
      if (typeof id !== 'string')
        throw new LocalModelProviderError(
          400,
          'Invalid backup account',
          'MODEL_ACCESS_FAILOVER_INVALID_MEMBER',
        );
      const parsed = parseProviderId(id);
      if (parsed?.source !== 'custom_provider')
        throw new LocalModelProviderError(
          400,
          'Invalid backup account',
          'MODEL_ACCESS_FAILOVER_INVALID_MEMBER',
        );
      return parsed.providerKey;
    }),
  );
  const members = input.members?.map(keyOf);
  if (
    members &&
    (members.length > FAILOVER_MAX_BACKUPS + 1 || new Set(members).size !== members.length)
  )
    throw new LocalModelProviderError(
      400,
      'Invalid account selection',
      'MODEL_ACCESS_FAILOVER_INVALID_MEMBER',
    );
  if (members)
    validateFailover(
      deps,
      providerKey,
      members.filter((key) => key !== providerKey),
    );
  await deps.updateByokConfig((draft) => {
    const tree = (draft.custom_provider ?? {}) as LocalCustomProvidersConfig;
    const provider = tree[providerKey];
    if (!provider || !isModelAccessProvider(provider))
      throw new LocalModelProviderError(404, 'Model provider not found', 'PROVIDER_NOT_FOUND');
    const options = { ...(provider.options ?? {}) };
    const access = options.modelAccess;
    assertAccessRecord(access);
    if (members)
      validateFailover(
        { ...deps, config: () => ({ ...deps.config(), custom_provider: tree }) },
        providerKey,
        members.filter((key) => key !== providerKey),
      );
    options.modelAccess = {
      ...(access as Record<string, unknown>),
      ...(members ? { groupEntryKey: providerKey } : {}),
      failover: { enabled: input.enabled, backups, ...(members ? { members } : {}) },
    };
    tree[providerKey] = { ...provider, options };
    if (members) assignMembers(tree, members, providerKey);
    draft.custom_provider = tree as Record<string, unknown>;
  });
  return project(failoverView(deps, port.state, providerKey));
}

function assignMembers(
  tree: LocalCustomProvidersConfig,
  members: readonly string[],
  root: string,
): void {
  for (const key of members) {
    const member = tree[key];
    if (!member) continue;
    const existing = readModelAccessMetadata(member)?.groupEntryKey;
    if (existing && existing !== root)
      throw new LocalModelProviderError(
        400,
        'Account belongs to another group',
        'MODEL_ACCESS_FAILOVER_INVALID_MEMBER',
      );
    member.options = {
      ...member.options,
      modelAccess: { ...(member.options?.modelAccess as object), groupEntryKey: root },
    };
  }
}

function assertAccessRecord(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new LocalModelProviderError(404, 'Model provider not found', 'PROVIDER_NOT_FOUND');
}
