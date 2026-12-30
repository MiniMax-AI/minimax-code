/**
 * Bunny's cache layout (spec 8): within a segment the system prompt and the
 * tool definitions stay byte-identical, so the provider keeps hitting the same
 * prompt cache. A Bunny main conversation freezes both at the first Turn and
 * re-renders them only at the refresh points of 8.3 and 8.4.
 */

/** Spec 8.5: Messages protocol routes cache a prompt for five minutes ("short"). */
export const MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS = 5 * 60_000;

/** A request that asked for `cacheRetention: long` keeps its prompt cached for an hour. */
export const LONG_PROMPT_CACHE_TTL_MS = 60 * 60_000;

/**
 * The prompt-cache lifetime of a route, or undefined while it is not known.
 * Managed routes and the Responses protocol have no measured value yet; an
 * unknown lifetime never refreshes on time alone (8.4).
 *
 * `cacheRetention: 'long'` is the request's own opt-in into the one-hour cache and
 * overrides the route's short default; it says nothing about routes with no measured
 * lifetime, which stay unknown.
 */
export function resolvePromptCacheTtlMs(route: {
  readonly api: string;
  readonly managedProvider?: boolean;
  readonly cacheRetention?: 'none' | 'short' | 'long';
}): number | undefined {
  if (route.managedProvider === true) return undefined;
  if (route.cacheRetention === 'long') return LONG_PROMPT_CACHE_TTL_MS;
  return route.api.endsWith('-messages') ? MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS : undefined;
}

export type PrefixRefreshReason =
  | 'first-turn'
  | 'segment-rebuild'
  | 'cache-expired'
  | 'model-changed'
  | 'memory-edited'
  /** The frozen prompt left out memory that could not be read, and it reads again. */
  | 'memory-readable'
  | 'tool-settings-changed';

export interface FrozenPrefixInput<TTool> {
  readonly sessionId: string;
  readonly nowMs: number;
  /** Route lifetime from `resolvePromptCacheTtlMs`; undefined never expires. */
  readonly cacheTtlMs: number | undefined;
  /** When this conversation last sent a model request, if known. */
  readonly lastModelRequestAtMs: number | undefined;
  /** Identity of the model the Turn calls; a switch starts a new cache. */
  readonly modelKey: string;
  readonly systemPrompt: string;
  readonly contextUsagePromptRanges?: readonly unknown[];
  readonly tools: readonly TTool[];
  readonly toolName: (tool: TTool) => string;
  readonly freezeTool: (current: TTool, frozen: TTool) => TTool;
  /**
   * Builds an inert placeholder keeping `frozen`'s definition in place when the
   * tool is absent from this Turn's live `tools`, preventing `/tools` prefix drift
   * while dropping stale closure references from prior Turns.
   */
  readonly unavailableTool?: (frozen: TTool) => TTool;
  /**
   * The live system prompt left out memory that could not be read this Turn,
   * and an unreadable item is skipped on its own (emergency rebuild spec 7.1).
   */
  readonly memoryUnreadable?: boolean;
}

const unavailableFrozenTools = new WeakSet<object>();

export function markUnavailableFrozenTool<T>(tool: T): T {
  if (typeof tool === 'object' && tool !== null) {
    unavailableFrozenTools.add(tool);
  }
  return tool;
}

export function isUnavailableFrozenTool(tool: unknown): boolean {
  return typeof tool === 'object' && tool !== null && unavailableFrozenTools.has(tool);
}

export function unavailableFrozenToolMessage(toolName: string): string {
  return `Tool "${toolName}" is unavailable in this turn. Do not retry it in this turn; continue with the currently available tools.`;
}

function createDefaultUnavailableImpl(name: string, message: string) {
  return {
    execute: async () => ({
      tool_name: name,
      text: message,
      content: [{ type: 'text' as const, text: message }],
      isError: true,
      details: { is_error: true, unavailableInCurrentTurn: true },
    }),
  };
}

function defaultUnavailableFrozenTool<TTool>(frozen: TTool, name: string): TTool {
  if (typeof frozen !== 'object' || frozen === null) return frozen;
  if (!('impl' in frozen)) return markUnavailableFrozenTool({ ...frozen });
  return markUnavailableFrozenTool({
    ...frozen,
    impl: createDefaultUnavailableImpl(name, unavailableFrozenToolMessage(name)),
  });
}

export interface FrozenPrefixResult<TTool> {
  readonly systemPrompt: string;
  readonly contextUsagePromptRanges?: readonly unknown[];
  readonly tools: readonly TTool[];
  /** Why each part was re-rendered for this Turn; absent when it stayed frozen. */
  readonly refreshed: {
    readonly systemPrompt?: PrefixRefreshReason;
    readonly tools?: PrefixRefreshReason;
  };
  /** The system prompt this Turn sends has no memory: it could not be read (spec 7.1). */
  readonly memoryLeftOut?: true;
}

interface FrozenPrompt {
  readonly systemPrompt: string;
  readonly contextUsagePromptRanges?: readonly unknown[];
  readonly memoryEpoch: number;
  /** Rendered while memory could not be read: refreshed once it reads again (spec 7.2). */
  readonly memoryMissing?: true;
}

interface FrozenTools {
  /** Inert baseline keeping exact first-turn order and definitions without live `impl` closures. */
  readonly baseline: readonly unknown[];
  readonly toolSettingsEpoch: number;
}

interface FrozenPrefix {
  readonly modelKey: string;
  readonly prompt: FrozenPrompt;
  readonly tools: FrozenTools;
}

/**
 * Process-local frozen prefixes, one per Bunny main conversation. A restart
 * renders afresh, which is also when the provider cache is most likely cold.
 *
 * - System prompt (with the memory it renders): refreshed after a segment
 *   rebuild, a cache expiry, a model switch, or the user editing or deleting
 *   memory in settings. Bunny's own `remember` inside the segment does not
 *   change it. A prompt frozen while memory could not be read, with unreadable
 *   items skipped on their own, is refreshed at the first Turn memory reads
 *   again (emergency rebuild spec 7.2).
 * - Tool definitions: refreshed after a segment rebuild, a cache expiry, a
 *   model switch, or the user changing plugins or MCP in settings.
 */
export class FrozenTurnPrefixes {
  private readonly frozen = new Map<string, FrozenPrefix>();
  private readonly rebuilt = new Set<string>();
  private memoryEpoch = 0;
  private toolSettingsEpoch = 0;

  /** The user edited or deleted memory in settings: the next Turn renders it. */
  memoryEdited(): void {
    this.memoryEpoch += 1;
  }

  /** The user changed plugins or MCP in settings: the next Turn takes the new tools. */
  toolSettingsChanged(): void {
    this.toolSettingsEpoch += 1;
  }

  /** A segment rebuild committed for this conversation. */
  segmentRebuilt(sessionId: string): void {
    if (this.frozen.has(sessionId)) this.rebuilt.add(sessionId);
  }

  forget(sessionId: string): void {
    this.frozen.delete(sessionId);
    this.rebuilt.delete(sessionId);
  }

  apply<TTool>(input: FrozenPrefixInput<TTool>): FrozenPrefixResult<TTool> {
    const previous = this.frozen.get(input.sessionId);
    const shared = sharedRefreshReason(previous, input, this.rebuilt.has(input.sessionId));
    this.rebuilt.delete(input.sessionId);
    const prompt = this.nextPrompt(previous, shared, input);
    const tools = this.nextTools(previous, shared, input);
    this.frozen.set(input.sessionId, {
      modelKey: input.modelKey,
      prompt: prompt.frozen,
      tools: tools.frozen,
    });
    return {
      systemPrompt: prompt.frozen.systemPrompt,
      ...(prompt.frozen.contextUsagePromptRanges
        ? { contextUsagePromptRanges: prompt.frozen.contextUsagePromptRanges }
        : {}),
      tools: tools.resolved,
      refreshed: {
        ...(prompt.reason ? { systemPrompt: prompt.reason } : {}),
        ...(tools.reason ? { tools: tools.reason } : {}),
      },
      ...(prompt.frozen.memoryMissing ? { memoryLeftOut: true as const } : {}),
    };
  }

  private nextPrompt(
    previous: FrozenPrefix | undefined,
    shared: PrefixRefreshReason | undefined,
    input: Pick<
      FrozenPrefixInput<unknown>,
      'systemPrompt' | 'contextUsagePromptRanges' | 'memoryUnreadable'
    >,
  ): { frozen: FrozenPrompt; reason?: PrefixRefreshReason } {
    const reason = shared ?? this.memoryRefresh(previous?.prompt, input.memoryUnreadable === true);
    if (previous && !reason) return { frozen: previous.prompt };
    return {
      frozen: {
        systemPrompt: input.systemPrompt,
        ...(input.contextUsagePromptRanges
          ? { contextUsagePromptRanges: input.contextUsagePromptRanges }
          : {}),
        memoryEpoch: this.memoryEpoch,
        ...(input.memoryUnreadable ? { memoryMissing: true as const } : {}),
      },
      ...(reason ? { reason } : {}),
    };
  }

  /** Memory changed since the prompt was frozen, or reads again after it could not. */
  private memoryRefresh(
    frozen: FrozenPrompt | undefined,
    memoryUnreadable: boolean,
  ): PrefixRefreshReason | undefined {
    if (frozen?.memoryEpoch !== this.memoryEpoch) return 'memory-edited';
    return frozen.memoryMissing && !memoryUnreadable ? 'memory-readable' : undefined;
  }

  private nextTools<TTool>(
    previous: FrozenPrefix | undefined,
    shared: PrefixRefreshReason | undefined,
    input: FrozenPrefixInput<TTool>,
  ): { frozen: FrozenTools; resolved: readonly TTool[]; reason?: PrefixRefreshReason } {
    const reason =
      shared ??
      (previous?.tools.toolSettingsEpoch !== this.toolSettingsEpoch
        ? 'tool-settings-changed'
        : undefined);
    const makeStub = (tool: TTool): TTool =>
      input.unavailableTool
        ? markUnavailableFrozenTool(input.unavailableTool(tool))
        : defaultUnavailableFrozenTool(tool, input.toolName(tool));
    if (previous && !reason) {
      const baseline = previous.tools.baseline as readonly TTool[];
      return {
        frozen: previous.tools,
        resolved: freezeTools(input, baseline, makeStub),
      };
    }
    // Store an inert baseline stripped of live `impl` closures so prior Turn
    // closures are never retained across Turns or accidentally reused on drop.
    const baseline = input.tools.map((tool) => makeStub(tool));
    return {
      frozen: { baseline, toolSettingsEpoch: this.toolSettingsEpoch },
      resolved: input.tools,
      ...(reason ? { reason } : {}),
    };
  }
}

function sharedRefreshReason(
  previous: FrozenPrefix | undefined,
  input: Pick<
    FrozenPrefixInput<unknown>,
    'nowMs' | 'cacheTtlMs' | 'lastModelRequestAtMs' | 'modelKey'
  >,
  rebuilt: boolean,
): PrefixRefreshReason | undefined {
  if (!previous) return 'first-turn';
  if (rebuilt) return 'segment-rebuild';
  if (previous.modelKey !== input.modelKey) return 'model-changed';
  if (
    input.cacheTtlMs !== undefined &&
    input.lastModelRequestAtMs !== undefined &&
    input.nowMs - input.lastModelRequestAtMs > input.cacheTtlMs
  ) {
    return 'cache-expired';
  }
  return undefined;
}

/**
 * The frozen tool set bound to this Turn's executable tools: identical names,
 * order and definitions as when the segment froze. A frozen tool absent from
 * this Turn's live set keeps its definition slot via an inert unavailable stub
 * (never shrinking `/tools`), and rebinds automatically when it returns later.
 */
function freezeTools<TTool>(
  input: FrozenPrefixInput<TTool>,
  baseline: readonly TTool[],
  makeUnavailableStub: (frozen: TTool) => TTool,
): TTool[] {
  const current = new Map(input.tools.map((tool) => [input.toolName(tool), tool]));
  return baseline.map((tool) => {
    const live = current.get(input.toolName(tool));
    return live ? input.freezeTool(live, tool) : makeUnavailableStub(tool);
  });
}
