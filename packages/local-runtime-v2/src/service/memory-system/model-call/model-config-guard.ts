import { createHash } from 'node:crypto';

/**
 * Deterministic local model/provider configuration resolution errors thrown by
 * `LocalModelResolver` or `parseMemoryModelOverride`.
 *
 * Every pattern is anchored to a trusted local resolver prefix so upstream HTTP
 * 4xx/5xx error bodies (e.g. `503 Unknown provider`) can never be misclassified
 * as permanent configuration defects.
 *
 * Intentionally excludes transient/runtime conditions such as network timeouts,
 * HTTP 429/5xx, or OAuth login/token sync states that may resolve without editing
 * config.yaml or rebinding an extension.
 */
const UNRECOVERABLE_MODEL_CONFIG_PATTERNS: readonly RegExp[] = [
  /^LocalModelResolver:\s+base_url not configured for provider\b/iu,
  /^LocalModelResolver:\s+managed-login requires a known managed base_url for provider\b/iu,
  /^LocalModelResolver:\s+api_key not configured for provider\b/iu,
  /^LocalModelResolver:\s+minimax_api apiKey is not configured\.?$/iu,
  // The quoted id is matched as `".+"`: a hand-typed model id may itself contain a quote, and
  // the `LocalModelResolver: ` prefix plus this fixed tail keep the pattern anchored, so an
  // upstream HTTP error body cannot reach it.
  /^LocalModelResolver:\s+BYOK model configuration\s+".+"\s+is unavailable or disabled\.?$/iu,
  /^LocalModelResolver:\s+extension provider\s+"[^"]+"\s+has no current binding\.?$/iu,
  /^LocalModelResolver:\s+incomplete BYOK resolution plan\.?$/iu,
  /^LocalModelResolver:\s+(?:agentConfig\.model|ModelRef\.provider|ModelRef\.model_id) is required\.?$/iu,
  /^Provider\s+"[^"]+":\s+.+\s+references environment variable\s+"[^"]+",\s+which is not set\.?$/iu,
  /^Provider\s+"[^"]+":\s+.+\s+must be a string or a `\$\{NAME\}` environment variable reference,\s+received\s+/iu,
  /^MODEL_ACCESS_SUBSCRIPTION_DISABLED:/iu,
  /^Memory model must use provider\/model format$/iu,
];

function readErrorNode(current: unknown): { readonly message?: string; readonly next?: unknown } {
  if (current instanceof Error) {
    return { message: current.message.trim() || undefined, next: current.cause };
  }
  if (typeof current === 'object' && current !== null) {
    const raw = Reflect.get(current, 'message');
    const message = typeof raw === 'string' ? raw.trim() || undefined : undefined;
    return { message, next: Reflect.get(current, 'cause') };
  }
  const text = String(current).trim();
  return { message: text || undefined };
}

function extractErrorMessages(error: unknown): string[] {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    const node = readErrorNode(current);
    if (node.message) messages.push(node.message);
    current = node.next;
  }
  return messages;
}

function hasHttpStatusCode(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (
    current !== undefined &&
    current !== null &&
    typeof current === 'object' &&
    !seen.has(current)
  ) {
    seen.add(current);
    const status = Reflect.get(current, 'status') ?? Reflect.get(current, 'statusCode');
    if (typeof status === 'number' && status >= 400 && status < 600) return true;
    current = Reflect.get(current, 'cause');
  }
  return false;
}

/**
 * Returns true when `error` indicates a deterministic, unrecoverable local model
 * or provider configuration resolution defect (such as missing `base_url`, missing
 * BYOK/minimax_api key, unavailable/disabled BYOK model, or unbound extension).
 */
export function isUnrecoverableMemoryModelConfigError(error: unknown): boolean {
  if (hasHttpStatusCode(error)) return false;
  const messages = extractErrorMessages(error);
  return messages.some((message) =>
    UNRECOVERABLE_MODEL_CONFIG_PATTERNS.some((pattern) => pattern.test(message)),
  );
}

/**
 * Extracts the bare provider key from a `provider/model` or `source:providerKey/model`
 * identifier so callers can look up live extension binding state.
 */
export function extractProviderKeyFromModelName(modelName: string | undefined): string | undefined {
  if (!modelName) return undefined;
  const trimmed = modelName.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0) return undefined;
  const provider = trimmed.slice(0, slash).trim();
  if (!provider) return undefined;
  const colon = provider.indexOf(':');
  if (colon >= 0) {
    const key = provider.slice(colon + 1).trim();
    return key || undefined;
  }
  return provider;
}

export interface MemoryModelConfigFingerprintInput {
  readonly modelName?: string;
  readonly runtimeConfig?: {
    readonly defaultModel?: string;
    readonly minimaxModelSource?: string;
    readonly provider?: unknown;
    readonly minimax_api?: unknown;
    readonly custom_provider?: unknown;
  };
  /** Live extension binding state/revision for the active provider so rebinding resets the breaker. */
  readonly extensionBindingState?: unknown;
}

function stableSortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableSortValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = stableSortValue(entry);
    }
    return out;
  }
  return value;
}

function pickActiveProviderEntry(catalog: unknown, key: string | undefined): unknown {
  if (!key || !catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
    return catalog ?? null;
  }
  const record = catalog as Record<string, unknown>;
  return Object.prototype.hasOwnProperty.call(record, key) ? { [key]: record[key] } : null;
}

function selectActiveProviderConfig(
  runtimeConfig: MemoryModelConfigFingerprintInput['runtimeConfig'],
  activeModel: string,
): { readonly provider: unknown; readonly minimax_api: unknown; readonly custom_provider: unknown } {
  const slashIdx = activeModel.indexOf('/');
  const providerPrefix = slashIdx > 0 ? activeModel.slice(0, slashIdx) : undefined;
  if (!providerPrefix) {
    return {
      provider: runtimeConfig?.provider ?? null,
      minimax_api: runtimeConfig?.minimax_api ?? null,
      custom_provider: runtimeConfig?.custom_provider ?? null,
    };
  }
  if (providerPrefix.startsWith('custom_provider:')) {
    const key = providerPrefix.slice('custom_provider:'.length);
    return {
      provider: null,
      minimax_api: null,
      custom_provider: pickActiveProviderEntry(runtimeConfig?.custom_provider, key),
    };
  }
  const usesMinimaxApi = providerPrefix === 'minimax' || providerPrefix === 'minimax_api';
  return {
    provider: pickActiveProviderEntry(runtimeConfig?.provider, providerPrefix),
    minimax_api: usesMinimaxApi ? (runtimeConfig?.minimax_api ?? null) : null,
    custom_provider: null,
  };
}

/**
 * Computes a secret-safe SHA-256 fingerprint of the active memory model selection,
 * active provider configuration, and live extension binding state so the circuit breaker
 * stays open while config/binding is unchanged and automatically resets as soon as
 * the user fixes the config or rebinds the extension.
 */
export function computeMemoryModelConfigFingerprint(
  input: MemoryModelConfigFingerprintInput,
): string {
  const activeModel = input.modelName?.trim() || input.runtimeConfig?.defaultModel?.trim() || '';
  const payload = {
    modelName: input.modelName ?? '',
    defaultModel: input.runtimeConfig?.defaultModel ?? '',
    minimaxModelSource: input.runtimeConfig?.minimaxModelSource ?? '',
    ...selectActiveProviderConfig(input.runtimeConfig, activeModel),
    extensionBindingState: input.extensionBindingState ?? null,
  };
  return createHash('sha256')
    .update(JSON.stringify(stableSortValue(payload)))
    .digest('hex');
}

/**
 * In-memory circuit breaker for unrecoverable memory model configuration errors.
 * Opens on the first deterministic config error for a given config fingerprint,
 * short-circuiting all subsequent runs before scanning session tables, and
 * automatically resets when the config fingerprint changes or `reset()` is called.
 */
export class MemoryModelConfigCircuitBreaker {
  private trippedFingerprint: string | undefined;
  private trippedReason: string | undefined;

  /** Constant-time check so hot loops skip fingerprint hashing when no config is tripped. */
  hasTrippedState(): boolean {
    return this.trippedFingerprint !== undefined;
  }

  isTripped(fingerprint: string): boolean {
    if (this.trippedFingerprint === undefined) return false;
    if (this.trippedFingerprint !== fingerprint) {
      this.reset();
      return false;
    }
    return true;
  }

  /**
   * Attempts to trip the breaker for `fingerprint`.
   *
   * When `currentFingerprint` is provided and differs from `fingerprint`, the
   * failure came from a stale in-flight task whose config has already changed,
   * so the trip is discarded instead of tripping the newly selected config.
   *
   * Returns true only when `error` is an unrecoverable config error AND the
   * breaker transitioned from closed (or a different fingerprint) to open,
   * allowing callers to log/report once per broken config.
   */
  trip(fingerprint: string, error: unknown, currentFingerprint?: string): boolean {
    if (!isUnrecoverableMemoryModelConfigError(error)) return false;
    if (currentFingerprint !== undefined && currentFingerprint !== fingerprint) return false;
    const newlyTripped = this.trippedFingerprint !== fingerprint;
    this.trippedFingerprint = fingerprint;
    this.trippedReason = error instanceof Error ? error.message : String(error);
    return newlyTripped;
  }

  recordSuccess(fingerprint?: string): void {
    if (
      fingerprint !== undefined &&
      this.trippedFingerprint !== undefined &&
      this.trippedFingerprint !== fingerprint
    ) {
      return;
    }
    this.reset();
  }

  reset(): void {
    this.trippedFingerprint = undefined;
    this.trippedReason = undefined;
  }

  state(): {
    readonly tripped: boolean;
    readonly fingerprint?: string;
    readonly reason?: string;
  } {
    if (this.trippedFingerprint === undefined) return { tripped: false };
    return {
      tripped: true,
      fingerprint: this.trippedFingerprint,
      ...(this.trippedReason !== undefined ? { reason: this.trippedReason } : {}),
    };
  }
}
