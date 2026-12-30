/** Catalog provider kinds exposed by local-runtime model catalog entries. */
export type CatalogModelProviderKind = 'minimax-managed' | 'minimax-api-key' | 'custom' | 'oauth';

/** Catalog provider sources exposed by local-runtime model catalog entries. */
export type CatalogModelProviderSource = 'provider' | 'custom_provider' | 'minimax_api';

const UNMANAGED_PROVIDER_KINDS: ReadonlySet<string> = new Set<CatalogModelProviderKind>([
  'custom',
  'minimax-api-key',
  'oauth',
]);

const UNMANAGED_PROVIDER_SOURCES: ReadonlySet<string> = new Set<CatalogModelProviderSource>([
  'custom_provider',
  'minimax_api',
]);

/** Single source of truth for official managed MiniMax gateway hostnames across runtime, config, and UI. */
export const MANAGED_MINIMAX_PROVIDER_HOSTS = [
  'matrix-test.example.invalid',
  'matrix-pre.example.invalid',
  'matrix-overseas-test.example.invalid',
  'matrix-overseas-pre.example.invalid',
  'code.minimax.io',
  'code.minimax.cn',
  'agent.minimax.io',
  'agent.minimax.cn',
  // Retain the historical China origin so existing user config migrates as managed.
  'agent.minimaxi.com',
] as const;

const MANAGED_MINIMAX_ORIGINS: ReadonlySet<string> = new Set(
  MANAGED_MINIMAX_PROVIDER_HOSTS.map((host) => `https://${host}`),
);

/**
 * Whether `baseURL` points at an official managed MiniMax origin without embedded URL credentials
 * (embedded `user:pass@` changes the authority string and is always treated as untrusted).
 */
export function isManagedMinimaxBaseUrl(baseURL: string): boolean {
  try {
    const parsed = new URL(baseURL);
    if (parsed.username || parsed.password) return false;
    return MANAGED_MINIMAX_ORIGINS.has(parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Recognizes retired migration-generated `minimax-legacy` custom-provider aliases that still
 * point at an official managed MiniMax gateway (or omit `baseURL`), while leaving genuine custom
 * endpoints untouched.
 */
export function isLegacyManagedMinimaxCustomProvider(
  providerIdOrKey: string,
  baseURL?: string,
): boolean {
  return (
    /^(?:custom_provider:)?minimax-legacy(?:-\d+)?$/u.test(providerIdOrKey) &&
    (!baseURL || isManagedMinimaxBaseUrl(baseURL))
  );
}

/**
 * Resolves the catalog `providerKind` for a builtin provider from its resolved `authMode`
 * and whether the `minimax` builtin routes through the user's own `minimax_api_key`.
 */
export function resolveBuiltinCatalogProviderKind(input: {
  readonly authMode: string | undefined;
  readonly usesMinimaxApiKeyRoute: boolean;
}): Exclude<CatalogModelProviderKind, 'custom'> {
  if (input.authMode === 'oauth') return 'oauth';
  return input.authMode === 'managed-login' && !input.usesMinimaxApiKeyRoute
    ? 'minimax-managed'
    : 'minimax-api-key';
}

/**
 * Resolves the catalog `providerKind` for an enabled `custom_provider` entry.
 * Retired `minimax-legacy` aliases pointing at managed MiniMax origins report `minimax-managed`
 * so UI catalog classification and backend session/model policy agree.
 */
export function resolveCustomCatalogProviderKind(input: {
  readonly providerId?: string;
  readonly providerKey?: string;
  readonly baseURL?: string;
  readonly kind?: string;
  readonly authMode?: string;
}): Exclude<CatalogModelProviderKind, 'minimax-api-key'> {
  if (input.kind === 'oauth' || input.authMode === 'oauth') return 'oauth';
  const legacyRef = input.providerId ?? input.providerKey;
  if (legacyRef && isLegacyManagedMinimaxCustomProvider(legacyRef, input.baseURL)) {
    return 'minimax-managed';
  }
  return 'custom';
}

/**
 * Shared contract across UI and local-runtime for whether an authoritative model catalog entry
 * belongs to an unmanaged BYOK route (user's own API key, custom provider, or OAuth).
 *
 * Never infers BYOK status from `providerID` string prefixes; entries missing explicit
 * catalog metadata (such as UI display-only `candidateModels` placeholders) fail closed (`false`).
 */
export function isUnmanagedCatalogModel(
  entry:
    | {
        readonly providerKind?: string;
        readonly providerSource?: string;
      }
    | null
    | undefined,
): boolean {
  if (!entry) return false;
  if (entry.providerKind !== undefined) {
    return UNMANAGED_PROVIDER_KINDS.has(entry.providerKind);
  }
  if (entry.providerSource !== undefined) {
    return UNMANAGED_PROVIDER_SOURCES.has(entry.providerSource);
  }
  return false;
}
