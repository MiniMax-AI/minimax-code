import { markToolRejection, type RuntimeTool } from '@mavis/agent-core/tools';

import type {
  AgentExecutionSnapshot,
  ContextUsagePromptRange,
} from '../../preparation/contracts.js';
import { resolveTurnWakeReasons } from '../../preparation/turn-wake-reasons.js';
import type { LocalTurnExecutionInput } from '../../runner/contracts.js';
import {
  declaresAssignmentSnapshotReminder,
  isTrustedCoordinatorTurn,
} from '../../assembly/payload/local-turn-payload-transform.js';
import { createStateDeltaMessage, type StateDeltaMessage } from './state-delta-message.js';
import { isHandoffHeader, splitTurnStateLayers } from './turn-layers.js';
import {
  LONG_PROMPT_CACHE_TTL_MS,
  markUnavailableFrozenTool,
  resolvePromptCacheTtlMs,
  unavailableFrozenToolMessage,
  type FrozenPrefixResult,
} from './prefix-freeze.js';
import type { TurnStateLayerPort, TurnStateLayerPrepared } from './turn-state-port.js';

export type { TurnStateLayerPort } from './turn-state-port.js';

function createUnavailableExecuteImpl(toolName: string, message: string): RuntimeTool['impl'] {
  return {
    execute: async () =>
      markToolRejection(
        {
          tool_name: toolName,
          text: message,
          content: [{ type: 'text' as const, text: message }],
          isError: true,
          details: { is_error: true, unavailableInCurrentTurn: true },
        },
        'business',
      ),
  };
}

function createUnavailableFrozenRuntimeTool<TTool extends Pick<RuntimeTool, 'def'>>(
  frozenTool: TTool,
): TTool {
  const toolDef = frozenTool.def;
  const toolName = toolDef.name;
  const message = unavailableFrozenToolMessage(toolName);
  return markUnavailableFrozenTool({
    ...frozenTool,
    def: toolDef,
    impl: createUnavailableExecuteImpl(toolName, message),
    toolCallProvenanceResolver: undefined,
  });
}

interface PreparedTurnStateLayer<TTool> {
  readonly deltaBlock?: StateDeltaMessage;
  readonly systemPrompt: string;
  readonly contextUsagePromptRanges?: readonly ContextUsagePromptRange[];
  readonly tools: readonly TTool[];
}

interface LiveTurnPrefix<TTool> {
  readonly systemPrompt: string;
  readonly contextUsagePromptRanges?: readonly ContextUsagePromptRange[];
  readonly tools: readonly TTool[];
}

/** The prefix a Turn is sent with, and the hidden messages before its user message. */
export interface TurnPrefix<TTool> extends LiveTurnPrefix<TTool> {
  readonly deltaBlocks: readonly StateDeltaMessage[];
  /** True whenever Bunny's main-conversation state layer governs this Turn (even when a <1h continuation skips injecting a new delta block). */
  readonly stateLayerApplied: boolean;
}

/**
 * Bunny's main conversation gets its frozen prefix and a delta block (spec 8,
 * 9); every other Turn keeps the live prefix and gets no delta block.
 */
export async function resolveTurnPrefix<
  TAgent extends AgentExecutionSnapshot,
  TTool extends Pick<RuntimeTool, 'def'>,
>(
  input: LocalTurnExecutionInput<TAgent>,
  options: {
    readonly turnStateLayer?: () => TurnStateLayerPort | undefined;
    readonly nowMs?: () => number;
    readonly segmentPrefixLength?: (sessionId: string) => number | undefined;
  },
  live: LiveTurnPrefix<TTool>,
  userText: string,
): Promise<TurnPrefix<TTool>> {
  const state = await prepareTurnStateLayer(input, options.turnStateLayer?.(), live, {
    nowMs: (options.nowMs ?? Date.now)(),
    userText,
    segmentPrefixLength: options.segmentPrefixLength?.(input.lease.sessionId),
  });
  if (!state) return { ...live, deltaBlocks: [], stateLayerApplied: false };
  const { deltaBlock, ...prefix } = state;
  return {
    ...prefix,
    deltaBlocks: deltaBlock ? [deltaBlock] : [],
    stateLayerApplied: true,
  };
}

/**
 * The delta block and the frozen prefix of a Bunny main-conversation Turn, or
 * undefined for every other Turn. A failed state read never blocks the Turn.
 */
async function prepareTurnStateLayer<
  TAgent extends AgentExecutionSnapshot,
  TTool extends Pick<RuntimeTool, 'def'>,
>(
  input: LocalTurnExecutionInput<TAgent>,
  port: TurnStateLayerPort | undefined,
  prefix: LiveTurnPrefix<TTool>,
  options: {
    readonly nowMs: number;
    readonly userText: string;
    /** Records the last segment checkpoint wrote at the head of the history; undefined while unknown. */
    readonly segmentPrefixLength?: number | undefined;
  },
): Promise<PreparedTurnStateLayer<TTool> | undefined> {
  if (!port || !declaresAssignmentSnapshotReminder(input)) return undefined;
  const sessionId = input.lease.sessionId;
  const cacheTtlMs = turnPromptCacheTtlMs(input.preparation.llm);
  const lastRequestAtMs = lastModelRequestAtMs(input.history.messages);
  if (isShortGapContinuation(input, options.nowMs)) {
    return freezeContinuationPrefixOnly(input, port, prefix, {
      sessionId,
      nowMs: options.nowMs,
      cacheTtlMs,
      lastRequestAtMs,
      segmentPrefixLength: options.segmentPrefixLength,
    });
  }
  const state = await readState(input, port, options);
  if (!state) return undefined;
  const frozen = applyAndReportPrefix(port, input, prefix, {
    sessionId,
    nowMs: options.nowMs,
    cacheTtlMs,
    lastRequestAtMs,
    segmentPrefixLength: options.segmentPrefixLength,
    memoryUnreadable: state.withoutMemory !== undefined,
  });
  const content =
    frozen.memoryLeftOut && state.withoutMemory !== undefined ? state.withoutMemory : state.content;
  return {
    deltaBlock: createStateDeltaMessage(content, options.nowMs),
    ...toPreparedPrefixFields(frozen),
  };
}

function isShortGapContinuation<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  nowMs: number,
): boolean {
  return (
    input.request.executionMode === 'continuation' &&
    !shouldAppendContinuationStateDelta(input, nowMs)
  );
}

async function freezeContinuationPrefixOnly<
  TAgent extends AgentExecutionSnapshot,
  TTool extends Pick<RuntimeTool, 'def'>,
>(
  input: LocalTurnExecutionInput<TAgent>,
  port: TurnStateLayerPort,
  prefix: LiveTurnPrefix<TTool>,
  timing: {
    readonly sessionId: string;
    readonly nowMs: number;
    readonly cacheTtlMs: number | undefined;
    readonly lastRequestAtMs: number | undefined;
    readonly segmentPrefixLength: number | undefined;
  },
): Promise<PreparedTurnStateLayer<TTool> | undefined> {
  let memoryUnreadable = false;
  try {
    const isMain = port.isMainConversation
      ? await port.isMainConversation(timing.sessionId)
      : !input.session.parentSessionId;
    if (!isMain) return undefined;
    memoryUnreadable = port.isMemoryUnreadable?.(timing.sessionId) === true;
  } catch {
    return undefined;
  }
  const frozen = applyAndReportPrefix(port, input, prefix, {
    ...timing,
    memoryUnreadable,
  });
  return toPreparedPrefixFields(frozen);
}

function applyAndReportPrefix<
  TAgent extends AgentExecutionSnapshot,
  TTool extends Pick<RuntimeTool, 'def'>,
>(
  port: TurnStateLayerPort,
  input: LocalTurnExecutionInput<TAgent>,
  prefix: LiveTurnPrefix<TTool>,
  timing: {
    readonly sessionId: string;
    readonly nowMs: number;
    readonly cacheTtlMs: number | undefined;
    readonly lastRequestAtMs: number | undefined;
    readonly segmentPrefixLength: number | undefined;
    readonly memoryUnreadable: boolean;
  },
): FrozenPrefixResult<TTool> {
  const frozen = port.prefixes.apply<TTool>({
    sessionId: timing.sessionId,
    nowMs: timing.nowMs,
    cacheTtlMs: timing.cacheTtlMs,
    lastModelRequestAtMs: timing.lastRequestAtMs,
    modelKey: `${input.preparation.llm.model.provider}/${input.preparation.llm.model.id}`,
    ...prefix,
    toolName: (tool) => tool.def.name,
    freezeTool: (live, frozenTool) => ({ ...live, def: frozenTool.def }),
    unavailableTool: (frozenTool) => createUnavailableFrozenRuntimeTool(frozenTool),
    ...(timing.memoryUnreadable ? { memoryUnreadable: true } : {}),
  });
  reportAppliedPrefix(port, input, frozen, {
    sessionId: timing.sessionId,
    cacheTtlMs: timing.cacheTtlMs,
    segmentPrefixLength: timing.segmentPrefixLength,
  });
  return frozen;
}

function toPreparedPrefixFields<TTool extends Pick<RuntimeTool, 'def'>>(frozen: {
  readonly systemPrompt: string;
  readonly contextUsagePromptRanges?: readonly unknown[] | undefined;
  readonly tools: readonly TTool[];
}): Pick<PreparedTurnStateLayer<TTool>, 'systemPrompt' | 'contextUsagePromptRanges' | 'tools'> {
  return {
    systemPrompt: frozen.systemPrompt,
    ...(frozen.contextUsagePromptRanges
      ? {
          contextUsagePromptRanges:
            frozen.contextUsagePromptRanges as readonly ContextUsagePromptRange[],
        }
      : {}),
    tools: frozen.tools,
  };
}

function reportAppliedPrefix<
  TAgent extends AgentExecutionSnapshot,
  TTool extends Pick<RuntimeTool, 'def'>,
>(
  port: TurnStateLayerPort,
  input: LocalTurnExecutionInput<TAgent>,
  frozen: FrozenPrefixResult<TTool>,
  meta: {
    readonly sessionId: string;
    readonly cacheTtlMs: number | undefined;
    readonly segmentPrefixLength: number | undefined;
  },
): void {
  port.prefixApplied?.({
    sessionId: meta.sessionId,
    turnId: input.lease.turnId,
    refreshed: frozen.refreshed,
    systemPrompt: frozen.systemPrompt,
    toolDefinitions: (frozen.tools as readonly TTool[]).map((tool) => tool.def),
    historyMessages: input.history.messages.length,
    layers: splitTurnStateLayers({
      systemPrompt: frozen.systemPrompt,
      promptRanges: frozen.contextUsagePromptRanges as
        | readonly ContextUsagePromptRange[]
        | undefined,
      history: input.history.messages,
      segmentPrefixLength: meta.segmentPrefixLength,
    }),
    ...(meta.cacheTtlMs === undefined ? {} : { cacheTtlMs: meta.cacheTtlMs }),
    ...(frozen.memoryLeftOut ? { memoryLeftOut: true as const } : {}),
  });
}

/**
 * Multi-hour/day continuations (>= 1h, matching Bunny's offline return floor and
 * LONG_PROMPT_CACHE_TTL_MS regardless of managed MFlashKV vs 5m BYOK route TTL)
 * append a fresh state delta at the tail. Uses latestHistoryTimestampMs so a
 * first-turn 429 with no assistant reply yet still measures from the stalled
 * user/delta entry, while an immediate retry right after a fresh user+delta
 * entry does not re-inject a duplicate block based on an older assistant reply.
 */
function shouldAppendContinuationStateDelta<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  nowMs: number,
): boolean {
  const lastActivityAtMs = latestHistoryTimestampMs(
    input.history.messages,
    input.runnerHistory?.messages,
  );
  if (lastActivityAtMs === undefined) return false;
  return nowMs - lastActivityAtMs >= LONG_PROMPT_CACHE_TTL_MS;
}

function latestHistoryTimestampMs(
  primary: readonly unknown[],
  secondary?: readonly unknown[],
): number | undefined {
  let latest: number | undefined;
  const scan = (messages: readonly unknown[] | undefined) => {
    if (!messages) return;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (!message || typeof message !== 'object') continue;
      const timestamp: unknown = Reflect.get(message, 'timestamp');
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) continue;
      if (latest === undefined || timestamp > latest) latest = timestamp;
    }
  };
  scan(primary);
  scan(secondary);
  return latest;
}

function turnPromptCacheTtlMs(
  llm: LocalTurnExecutionInput<AgentExecutionSnapshot>['preparation']['llm'],
): number | undefined {
  return resolvePromptCacheTtlMs({
    api: llm.model.api,
    managedProvider: llm.managedProvider === true,
    ...(llm.cacheRetention === undefined ? {} : { cacheRetention: llm.cacheRetention }),
  });
}

async function readState<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  port: TurnStateLayerPort,
  options: {
    readonly nowMs: number;
    readonly userText: string;
  },
): Promise<TurnStateLayerPrepared | undefined> {
  const lastRequestAtMs = lastModelRequestAtMs(input.history.messages);
  try {
    return await port.prepare({
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
      agentName: input.agent.agentName,
      wakeReasons: resolveTurnWakeReasons(input.request),
      userText: options.userText,
      origin: input.request.provenance.sourceContext?.['origin'],
      source: input.request.provenance.source,
      ...(input.request.provenance.sourceContext
        ? { sourceContext: input.request.provenance.sourceContext }
        : {}),
      ...(input.request.executionMode === 'continuation'
        ? { executionMode: 'continuation' as const }
        : {}),
      frontContextMessageIds: input.history.identityVector ?? [],
      currentMessageIds: startingMessageIds(input.request),
      ...(lastRequestAtMs === undefined ? {} : { lastModelRequestAtMs: lastRequestAtMs }),
      ...(isHandoffHeader(input.history.messages[0]) ? { compacted: true } : {}),
      nowMs: options.nowMs,
      signal: input.lease.signal,
    });
  } catch {
    // The state is context, not a precondition: the user's Turn still runs.
    return undefined;
  }
}

/** The user message IDs of the Turn's starting input. */
function startingMessageIds(
  request: LocalTurnExecutionInput<AgentExecutionSnapshot>['request'],
): string[] {
  const members = request.immediateSendBatch?.members ?? [];
  return [
    ...(request.userMessageId ? [request.userMessageId] : []),
    ...members.map((member) => member.userMessageId),
  ];
}

/** When the conversation last got a model answer: the newest assistant message in history. */
function lastModelRequestAtMs(messages: readonly unknown[]): number | undefined {
  return lastModelRequestFacts(messages)?.atMs;
}

/**
 * The newest assistant message in history: when it was written and, when the record names
 * one, which model wrote it. A prompt cache is per model, so a reader that only knows the
 * timestamp cannot tell a warm cache from one another model wrote.
 */
export function lastModelRequestFacts(
  messages: readonly unknown[],
): { readonly atMs: number; readonly modelKey?: string } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    if (Reflect.get(message, 'role') !== 'assistant') continue;
    const timestamp: unknown = Reflect.get(message, 'timestamp');
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) continue;
    const modelKey = assistantModelKey(message);
    return modelKey === undefined ? { atMs: timestamp } : { atMs: timestamp, modelKey };
  }
  return undefined;
}

/** `provider/model` of an assistant record, or `undefined` when it names neither. */
function assistantModelKey(message: object): string | undefined {
  const provider: unknown = Reflect.get(message, 'provider');
  const model: unknown = Reflect.get(message, 'model');
  if (typeof provider !== 'string' || !provider.trim()) return undefined;
  if (typeof model !== 'string' || !model.trim()) return undefined;
  return `${provider.trim()}/${model.trim()}`;
}

/** Recall pointers for one user message steered into the running Turn. */
type SteeredRecallPointers = (steered: {
  readonly userText: string;
  readonly currentMessageIds: readonly string[];
}) => string;

/**
 * How a Bunny Turn takes steered user messages: every trusted coordinator Turn
 * marks them with a wake line (spec 4.4), and Bunny's main Turn gives each one
 * its own recall pointers (spec 15.7).
 */
export function coordinatorSteeringOptions(
  input: LocalTurnExecutionInput<AgentExecutionSnapshot>,
  prepared: { readonly stateLayerApplied: boolean },
  port: TurnStateLayerPort | undefined,
): {
  readonly wakeLineBeforeUserSteering: boolean;
  readonly recallPointers?: SteeredRecallPointers;
} {
  return {
    wakeLineBeforeUserSteering: isTrustedCoordinatorTurn(input),
    ...steeredRecallPointers(input, prepared, port),
  };
}

/** Spec 15.7: a user message steered into Bunny's main Turn gets its own recall pointers. */
function steeredRecallPointers(
  input: LocalTurnExecutionInput<AgentExecutionSnapshot>,
  prepared: { readonly stateLayerApplied: boolean },
  port: TurnStateLayerPort | undefined,
): { readonly recallPointers?: SteeredRecallPointers } {
  const recall = port?.steeredRecallPointers;
  if (!recall || !prepared.stateLayerApplied) return {};
  const frontContextMessageIds = input.history.identityVector ?? [];
  return {
    recallPointers: ({ userText, currentMessageIds }) =>
      recall({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        userText,
        frontContextMessageIds,
        currentMessageIds,
      }),
  };
}
