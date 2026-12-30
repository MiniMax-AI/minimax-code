// Bunny's background upkeep model calls: space brief refresh, space tidy and proactive scan, plus
// the legacy memory tool loop and the default model's quota gate. They share one model
// resolution, the managed quota floor and the way a failed call is skipped.
import {
  isUnrecoverableMemoryModelConfigError,
  MemoryModelConfigCircuitBreaker,
  type MemoryAgentToolDefinition,
  type MemoryV2ModelGateway,
  type resolveMemoryV2Config,
} from '../../service/memory-system/index.js';
import { parseSourceQualifiedModelKey } from '../../service/model-system/index.js';
import type { BunnyMemoryService } from '../../service/bunny/index.js';
import type { createGlobalMemoryModelCompletion } from '../../service/turn-system/index.js';

type MemoryModel = ConstructorParameters<typeof BunnyMemoryService>[0]['model'];

function retryTime(error: unknown): number {
  return typeof error === 'object' && error !== null && 'retryAtMs' in error
    ? Number(error.retryAtMs)
    : 0;
}

function isManagedMinimaxQuotaBelowFloor(quotaState: {
  status: string;
  fiveHour?: unknown;
  weekly?: unknown;
}): boolean {
  return (
    quotaState.status === 'available' &&
    [quotaState.fiveHour, quotaState.weekly].some(
      (value) => typeof value === 'number' && value < 20,
    )
  );
}

type QuotaStateShape = {
  readonly status: string;
  readonly fiveHour?: unknown;
  readonly weekly?: unknown;
};

async function isModelBlockedByManagedQuota(
  model: { readonly managedProvider?: boolean; readonly modelName: string },
  readQuota:
    | ((
        modelName: string,
        options?: { readonly bypassCache?: boolean },
      ) => Promise<QuotaStateShape | undefined>)
    | undefined,
  bypassCache: boolean | undefined,
): Promise<boolean> {
  if (!model.managedProvider || !model.modelName.startsWith('minimax/') || !readQuota) {
    return false;
  }
  const quotaState = await readQuota(
    model.modelName,
    bypassCache ? { bypassCache: true } : undefined,
  );
  return Boolean(quotaState && isManagedMinimaxQuotaBelowFloor(quotaState));
}

/**
 * The model name a background call resolves again after the first resolution. A `custom_provider:`
 * key goes as configured: an OAuth custom provider runs under its bare key, and that runtime name
 * no longer resolves. Any other name goes as resolved, keeping the route the quota check saw (a
 * MiniMax model on the user's own key resolves to `minimax_api/...`).
 */
function backgroundCallModelName(configured: string, resolved: string): string {
  return parseSourceQualifiedModelKey(configured)?.source === 'custom_provider'
    ? configured
    : resolved;
}

function toSkippedModelFailure(
  error: unknown,
  warn: (err: unknown) => void,
): {
  readonly status: 'skipped';
  readonly reason: 'model-unavailable';
  readonly retryAtMs?: number;
} {
  warn(error);
  const retryAtMs = retryTime(error);
  return {
    status: 'skipped',
    reason: 'model-unavailable',
    ...(retryAtMs ? { retryAtMs } : {}),
  };
}

/**
 * The idle upkeep the memory triggers run after lint, reporting its own failures: thrown on to the
 * triggers, they would be logged as memory failures.
 */
export function reportingUpkeepFailures(
  upkeep: { run(): Promise<unknown>; stop(): void },
  warn: (error: unknown) => void,
): { run(): Promise<unknown>; stop(): void } {
  return {
    run: async () => {
      try {
        return await upkeep.run();
      } catch (error) {
        warn(error);
        return undefined;
      }
    },
    stop: () => upkeep.stop(),
  };
}

function createBriefConcurrencyLimiter(maxConcurrent: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      waiters.shift()?.();
    }
  };
}

function handleBriefResolveError(
  error: unknown,
  capturedFp: string | undefined,
  configBreaker:
    | { readonly breaker: MemoryModelConfigCircuitBreaker; readonly fingerprint: () => string }
    | undefined,
  warn: (error: unknown) => void,
) {
  if (capturedFp !== undefined && isUnrecoverableMemoryModelConfigError(error)) {
    const currentFp = configBreaker?.fingerprint();
    if (configBreaker?.breaker.trip(capturedFp, error, currentFp)) {
      warn(error);
    }
    return { status: 'skipped' as const, reason: 'model-config-invalid' };
  }
  return toSkippedModelFailure(error, warn);
}

async function executeBriefModelCompletion(deps: {
  readonly isBunnyEnabled: () => boolean;
  readonly selectModelName: () => string;
  readonly backgroundCompletion: ReturnType<typeof createGlobalMemoryModelCompletion>;
  readonly readQuota?: (
    modelName: string,
    options?: { readonly bypassCache?: boolean },
  ) => Promise<QuotaStateShape | undefined>;
  readonly bypassQuotaCache?: boolean;
  readonly configBreaker?: {
    readonly breaker: MemoryModelConfigCircuitBreaker;
    readonly fingerprint: () => string;
  };
  readonly warn: (error: unknown) => void;
  readonly input: {
    readonly prompt: string;
    readonly briefing: string;
    readonly signal: AbortSignal;
  };
}): Promise<
  | { readonly status: 'ok'; readonly text: string }
  | { readonly status: 'skipped'; readonly reason?: string; readonly retryAtMs?: number }
> {
  if (!deps.isBunnyEnabled()) return { status: 'skipped', reason: 'bunny-disabled' };
  const fp = deps.configBreaker?.fingerprint();
  if (fp !== undefined && deps.configBreaker?.breaker.isTripped(fp)) {
    return { status: 'skipped', reason: 'model-config-invalid' };
  }
  const modelName = deps.selectModelName();
  let model: Awaited<ReturnType<ReturnType<typeof createGlobalMemoryModelCompletion>['resolveModel']>>;
  try {
    model = await deps.backgroundCompletion.resolveModel({
      kind: 'capture',
      reasoningEffort: 'low',
      modelName,
    });
  } catch (error) {
    return handleBriefResolveError(error, fp, deps.configBreaker, deps.warn);
  }
  deps.configBreaker?.breaker.recordSuccess(fp);
  try {
    if (await isModelBlockedByManagedQuota(model, deps.readQuota, deps.bypassQuotaCache)) {
      return { status: 'skipped', reason: 'quota-below-20-percent' };
    }
    const raw = await deps.backgroundCompletion.complete({
      kind: 'capture',
      reasoningEffort: 'low',
      modelName: backgroundCallModelName(modelName, model.modelName),
      systemPrompt: deps.input.prompt,
      canonicalPayloadJson: deps.input.briefing,
      maxOutputTokens: model.maxOutputTokens,
      signal: deps.input.signal,
    });
    return { status: 'ok', text: typeof raw === 'string' ? raw : String(raw ?? '') };
  } catch (error) {
    // Upstream completion failures must never trip the static config circuit breaker.
    return toSkippedModelFailure(error, deps.warn);
  }
}

export function createBriefModelCompleters(deps: {
  readonly isBunnyEnabled: () => boolean;
  readonly selectBackgroundModelName: () => string;
  readonly defaultModelName: () => string;
  readonly modelFingerprint: (modelName: string | undefined) => string;
  readonly scanConfigBreaker?: MemoryModelConfigCircuitBreaker;
  readonly backgroundCompletion: ReturnType<typeof createGlobalMemoryModelCompletion>;
  readonly readQuota: (
    modelName: string,
    options?: { readonly bypassCache?: boolean },
  ) => Promise<QuotaStateShape | undefined>;
  readonly warn: (error: unknown) => void;
}) {
  const withBriefConcurrencySlot = createBriefConcurrencyLimiter(2);
  const briefConfigBreaker = new MemoryModelConfigCircuitBreaker();
  const scanConfigBreaker = deps.scanConfigBreaker ?? new MemoryModelConfigCircuitBreaker();
  return {
    completeBackgroundModel: async (input: {
      readonly prompt: string;
      readonly briefing: string;
      readonly signal: AbortSignal;
    }) => {
      if (!deps.isBunnyEnabled()) return { status: 'skipped' as const, reason: 'bunny-disabled' };
      return withBriefConcurrencySlot(() =>
        executeBriefModelCompletion({
          isBunnyEnabled: deps.isBunnyEnabled,
          selectModelName: deps.selectBackgroundModelName,
          backgroundCompletion: deps.backgroundCompletion,
          readQuota: deps.readQuota,
          configBreaker: {
            breaker: briefConfigBreaker,
            fingerprint: () => deps.modelFingerprint(deps.selectBackgroundModelName()),
          },
          warn: deps.warn,
          input,
        }),
      );
    },
    completeProactiveScanModel: async (input: {
      readonly prompt: string;
      readonly briefing: string;
      readonly signal: AbortSignal;
    }) => {
      if (!deps.isBunnyEnabled()) return { status: 'skipped' as const, reason: 'bunny-disabled' };
      return withBriefConcurrencySlot(() =>
        executeBriefModelCompletion({
          isBunnyEnabled: deps.isBunnyEnabled,
          selectModelName: deps.defaultModelName,
          backgroundCompletion: deps.backgroundCompletion,
          readQuota: deps.readQuota,
          bypassQuotaCache: true,
          configBreaker: {
            breaker: scanConfigBreaker,
            fingerprint: () => deps.modelFingerprint(deps.defaultModelName()),
          },
          warn: deps.warn,
          input,
        }),
      );
    },
  };
}

export async function executeTidyToolLoop(deps: {
  readonly isBunnyEnabled: () => boolean;
  readonly defaultModelName: () => string;
  readonly backgroundCompletion: ReturnType<typeof createGlobalMemoryModelCompletion>;
  readonly readQuota: (
    modelName: string,
    options?: { readonly bypassCache?: boolean },
  ) => Promise<QuotaStateShape | undefined>;
  readonly warn: (error: unknown) => void;
  readonly input: {
    readonly prompt: string;
    readonly briefing: string;
    readonly tools: readonly MemoryAgentToolDefinition[];
    readonly signal: AbortSignal;
  };
}): ReturnType<MemoryModel['run']> {
  if (!deps.isBunnyEnabled()) return { status: 'skipped', reason: 'bunny-disabled' };
  try {
    const modelName = deps.defaultModelName();
    const model = await deps.backgroundCompletion.resolveModel({
      kind: 'capture',
      reasoningEffort: 'low',
      modelName,
    });
    if (await isModelBlockedByManagedQuota(model, deps.readQuota, true)) {
      return { status: 'skipped', reason: 'quota-below-20-percent' };
    }
    const result = await deps.backgroundCompletion.runToolLoop({
      kind: 'capture',
      reasoningEffort: 'low',
      modelName: backgroundCallModelName(modelName, model.modelName),
      systemPrompt: deps.input.prompt,
      briefing: deps.input.briefing,
      tools: deps.input.tools,
      maxTurns: 32,
      maxOutputTokens: model.maxOutputTokens,
      signal: deps.input.signal,
    });
    if (result.status !== 'completed') throw new Error(result.status);
    return { status: 'ok' };
  } catch (error) {
    return toSkippedModelFailure(error, deps.warn);
  }
}

export async function executeLegacyMemoryToolLoop(deps: {
  readonly kind: 'capture' | 'lint';
  readonly gateway: MemoryV2ModelGateway;
  readonly completion: ReturnType<typeof createGlobalMemoryModelCompletion>;
  readonly config: () => ReturnType<typeof resolveMemoryV2Config>;
  readonly warn: (error: unknown) => void;
  readonly input: {
    readonly prompt: string;
    readonly briefing: string;
    readonly tools: readonly MemoryAgentToolDefinition[];
    readonly signal: AbortSignal;
  };
}): ReturnType<MemoryModel['run']> {
  const gatewayKind = deps.kind === 'capture' ? 'capture' : 'consolidation';
  const quotaState = await deps.gateway.readQuota(gatewayKind);
  if (isManagedMinimaxQuotaBelowFloor(quotaState)) {
    return { status: 'skipped', reason: 'quota-below-20-percent' };
  }
  const reasoningEffort = deps.kind === 'capture' ? ('low' as const) : ('medium' as const);
  const selected =
    gatewayKind === 'capture' ? deps.config().captureModel : deps.config().consolidationModel;
  try {
    const model = await deps.completion.resolveModel({
      kind: gatewayKind,
      reasoningEffort,
      modelName: selected,
    });
    const result = await deps.completion.runToolLoop({
      kind: gatewayKind,
      reasoningEffort,
      modelName: model.modelName,
      systemPrompt: deps.input.prompt,
      briefing: deps.input.briefing,
      tools: deps.input.tools,
      maxTurns: 32,
      maxOutputTokens: model.maxOutputTokens,
      signal: deps.input.signal,
    });
    if (result.status !== 'completed') throw new Error(result.status);
    return { status: 'ok' };
  } catch (error) {
    return toSkippedModelFailure(error, deps.warn);
  }
}

export function createDefaultModelQuotaChecker(deps: {
  readonly isBunnyEnabled: () => boolean;
  readonly defaultModelName: () => string;
  readonly modelFingerprint: (modelName: string | undefined) => string;
  readonly configBreaker: MemoryModelConfigCircuitBreaker;
  readonly backgroundCompletion: ReturnType<typeof createGlobalMemoryModelCompletion>;
  readonly readQuota: (
    modelName: string,
    readOptions?: { readonly bypassCache?: boolean },
  ) => Promise<unknown>;
  readonly warn: (error: unknown) => void;
}) {
  const overrideConfigBreaker = new MemoryModelConfigCircuitBreaker();
  return async (
    modelOverride?: string,
  ): Promise<{ readonly allowed: boolean; readonly reason?: string }> => {
    if (!deps.isBunnyEnabled()) return { allowed: false, reason: 'bunny-disabled' };
    const trimmedOverride = modelOverride?.trim();
    const defaultModel = deps.defaultModelName();
    const selectedModel = trimmedOverride || defaultModel;
    const breaker =
      trimmedOverride && trimmedOverride !== defaultModel.trim()
        ? overrideConfigBreaker
        : deps.configBreaker;
    const fp = deps.modelFingerprint(selectedModel);
    if (breaker.isTripped(fp)) {
      return { allowed: false, reason: 'model-config-invalid' };
    }
    try {
      const model = await deps.backgroundCompletion.resolveModel({
        kind: 'capture',
        reasoningEffort: 'low',
        modelName: selectedModel,
      });
      breaker.recordSuccess(fp);
      if (await isModelBlockedByManagedQuota(model, deps.readQuota as never, true)) {
        return { allowed: false, reason: 'quota-below-20-percent' };
      }
      return { allowed: true };
    } catch (error) {
      if (isUnrecoverableMemoryModelConfigError(error)) {
        const currentFp = deps.modelFingerprint(selectedModel);
        if (breaker.trip(fp, error, currentFp)) {
          deps.warn(error);
        }
        return { allowed: false, reason: 'model-config-invalid' };
      }
      deps.warn(error);
      return { allowed: false, reason: 'model-unavailable' };
    }
  };
}
