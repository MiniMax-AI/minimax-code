import { Buffer } from 'node:buffer';

import type { AgentMessage, StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core';
import { isContextOverflow, type AssistantMessage, type UserMessage } from '@earendil-works/pi-ai';
import {
  hasThinkingPrefixBinding,
  isLLMContextOverflowMessage,
  isLLMImageLimitMessage,
  isLLMMediaContentRejectionMessage,
  isLLMRequestTooLargeMessage,
  listRequestImages,
  LLM_RETRY_REQUEST_SETTLED_OBSERVER,
  omitUnsampleableVideosForModel,
  parseLLMMediaCountLimitMessage,
  projectAgentMessagesForModel,
  type LLMCallOutcome,
  type LLMCallUsage,
  type LLMRequestSettledEvent,
} from '@mavis/agent-core/pi-turn-runner';
import {
  countMessagesWithVisualPricing,
  createDefaultTokenEstimator,
  withoutThinking,
  type VisualPricingModel,
} from '@mavis/context-manager';

import type { CheckpointSession } from '../algorithm/compact-context.js';
import type { PromptSnapshotSource } from '@mavis/agent-core/prompt-read';

import type { ContextCompactionHooks } from '../host-contracts.js';
import type { CheckpointGeneration } from '../algorithm/checkpoint-format.js';
import {
  CheckpointCandidateMediaRejectedError,
  CheckpointCandidateTooLargeError,
  type CheckpointCandidateMediaRejectionReason,
  type CheckpointRequestShape,
  type CheckpointResponseContentKind,
  type CheckpointSharedPrefixFallbackReason,
} from '../contracts.js';
import {
  buildCheckpointControl,
  buildSharedPrefixCheckpointControl,
  CHECKPOINT_SYSTEM_PROMPT,
  CHECKPOINT_SYSTEM_PROMPT_KEY,
} from './checkpoint-prompt.js';
import {
  buildSharedPrefixCheckpointContext,
  sharedPrefixToolCallFallback,
  type CheckpointSharedPrefix,
} from './checkpoint-shared-prefix.js';

const EXPLICIT_INPUT_TOO_LARGE_CODES = new Set([
  'context_length_exceeded',
  'context_window_exceeded',
  'input_too_large',
  'model_context_window_exceeded',
  'request_too_large',
]);

interface CheckpointProviderInput {
  readonly messages: readonly AgentMessage[];
  readonly maxOutputTokens: number;
  readonly instructions?: string;
  readonly signal?: AbortSignal;
}

export type CheckpointRequestProjection = (
  messages: readonly AgentMessage[],
) => readonly AgentMessage[];
type CheckpointProviderContext = Parameters<StreamFn>[1];

type CheckpointStreamOptions = NonNullable<Parameters<StreamFn>[2]> & {
  [LLM_RETRY_REQUEST_SETTLED_OBSERVER]?: (event: LLMRequestSettledEvent) => void;
};

interface CheckpointSessionOptions extends CheckpointProviderOptions {
  readonly maxOutputTokens: number;
  /** Every generated response; `shape` is set only when a shared prefix was offered. */
  readonly onGenerated?: (generation: CheckpointGeneration, shape?: CheckpointRequestShape) => void;
  /** A shared-prefix attempt was replaced by the isolated request for the same candidate. */
  readonly onSharedPrefixFallback?: (reason: CheckpointSharedPrefixFallbackReason) => void;
}

/** Forwards content-free generation facts to the Host compaction hooks. */
export function checkpointGenerationObservers(
  hooks: ContextCompactionHooks | undefined,
): Pick<CheckpointSessionOptions, 'onGenerated' | 'onSharedPrefixFallback'> {
  return {
    onGenerated: (generation, shape) =>
      hooks?.onCheckpointGenerated?.({
        responseContentKinds: generation.responseContentKinds,
        stopReason: generation.stopReason,
        outputTokens: generation.outputTokens,
        ...(shape === undefined ? {} : { requestShape: shape }),
      }),
    ...(hooks?.onCheckpointSharedPrefixFallback
      ? { onSharedPrefixFallback: hooks.onCheckpointSharedPrefixFallback }
      : {}),
  };
}

export async function createCheckpointSession(
  options: CheckpointSessionOptions,
): Promise<CheckpointSession> {
  const protocol = await readCheckpointSystemPrompt(options.promptSnapshots);
  const withBudget = (input: Omit<CheckpointProviderInput, 'maxOutputTokens'>) => ({
    ...input,
    maxOutputTokens: options.maxOutputTokens,
  });
  // Candidate selection measures the isolated request: it is always the
  // smaller shape, and generate() falls back to it whenever the shared prefix
  // does not fit.
  return {
    maxOutputTokens: options.maxOutputTokens,
    fits: (input) =>
      fitsCheckpointRequest(
        options,
        withBudget(input),
        buildIsolatedCheckpointRequest(options, withBudget(input), protocol),
      ),
    measure: (input) =>
      measureCheckpointRequest(
        buildIsolatedCheckpointRequest(options, withBudget(input), protocol),
        options.model,
      ),
    generate: (input) => generateCheckpoint(options, withBudget(input), protocol),
  };
}

interface CheckpointProviderOptions {
  readonly projectRequestMessages?: CheckpointRequestProjection;
  readonly model: Parameters<StreamFn>[0];
  readonly providerInputLimit: number;
  /** Already bound to Provider routing, transport retry, and scoped metrics. */
  readonly streamFn: StreamFn;
  readonly thinkingLevel: ThinkingLevel;
  readonly maxSerializedInputBytes?: number;
  readonly apiKey?: NonNullable<Parameters<StreamFn>[2]>['apiKey'];
  readonly headers?: Readonly<Record<string, string>>;
  readonly payloadTransform?: NonNullable<Parameters<StreamFn>[2]>['onPayload'];
  readonly promptSnapshots?: PromptSnapshotSource;
  readonly onRequestSettled?: (event: LLMRequestSettledEvent) => void;
  /** Absent: every request uses the isolated checkpoint shape. */
  readonly sharedPrefix?: CheckpointSharedPrefix;
}

/**
 * One logical checkpoint attempt. With a shared prefix it first sends the
 * cache-sharing request; a tool call or a Provider input overflow there is a
 * property of that shape, so the same candidate is re-sent once in the
 * isolated shape. Nothing is remembered across attempts.
 */
async function generateCheckpoint(
  options: CheckpointSessionOptions,
  input: CheckpointProviderInput,
  protocol: string,
): Promise<CheckpointGeneration> {
  const prefix = options.sharedPrefix;
  if (prefix) {
    const context = buildSharedPrefixCheckpointRequest(options, prefix, input, protocol);
    if (fitsCheckpointRequest(options, input, context)) {
      const shared = await trySharedPrefixCheckpoint(options, input, context, prefix.sessionId);
      if (shared.kind === 'generated') return shared.generation;
      notifySharedPrefixFallback(options, shared.reason);
    }
  }
  const final = await requestCheckpoint(
    options,
    input,
    buildIsolatedCheckpointRequest(options, input, protocol),
  );
  return settleCheckpointResponse(options, final, prefix ? 'isolated' : undefined);
}

async function trySharedPrefixCheckpoint(
  options: CheckpointSessionOptions,
  input: CheckpointProviderInput,
  context: CheckpointProviderContext,
  sessionId: string,
): Promise<
  | { readonly kind: 'generated'; readonly generation: CheckpointGeneration }
  | { readonly kind: 'fallback'; readonly reason: CheckpointSharedPrefixFallbackReason }
> {
  let final: AssistantMessage;
  try {
    final = await requestCheckpoint(options, input, context, sessionId);
  } catch (error) {
    if (error instanceof CheckpointCandidateTooLargeError && error.reason === 'input_overflow') {
      return { kind: 'fallback', reason: 'input_overflow' };
    }
    throw error;
  }
  if (isCheckpointInputTooLarge(final, options.model.contextWindow)) {
    return { kind: 'fallback', reason: 'input_overflow' };
  }
  // Checked before output exhaustion: output spent on a tool call says
  // nothing about whether this candidate fits.
  const response = toGeneration(final);
  const toolCall = sharedPrefixToolCallFallback(response);
  if (toolCall) {
    options.onGenerated?.(response, 'shared_prefix');
    return { kind: 'fallback', reason: toolCall };
  }
  return {
    kind: 'generated',
    generation: settleCheckpointResponse(options, final, 'shared_prefix'),
  };
}

function settleCheckpointResponse(
  options: CheckpointSessionOptions,
  final: AssistantMessage,
  shape: CheckpointRequestShape | undefined,
): CheckpointGeneration {
  if (isContextOverflow(final, options.model.contextWindow)) {
    throw new CheckpointCandidateTooLargeError(final);
  }
  if (final.stopReason === 'error' && isLLMImageLimitMessage(final.errorMessage)) {
    throw new CheckpointCandidateMediaRejectedError(final);
  }
  // Gateway rewrites of a size rejection (Bedrock's bare `Input is too
  // long.`, a 413 inside a stream error) and provider overflow wording Pi's
  // patterns miss are the same shape the main-turn recovery accepts; a smaller
  // candidate may fit where this one did not.
  if (
    final.stopReason === 'error' &&
    (isLLMRequestTooLargeMessage(final.errorMessage) ||
      isLLMContextOverflowMessage(final.errorMessage))
  ) {
    throw new CheckpointCandidateTooLargeError(final);
  }
  const generation = toGeneration(final);
  if (shape === undefined) options.onGenerated?.(generation);
  else options.onGenerated?.(generation, shape);
  if (isOutputExhaustedWithoutText(generation)) {
    throw new CheckpointCandidateTooLargeError(final, 'output_exhausted');
  }
  return generation;
}

/**
 * The shared-prefix request is the larger shape (main system prompt and
 * tools), so a size rejection there is a reason to send the isolated shape,
 * not a property of the candidate. Image-limit wording stays a media
 * rejection.
 */
function isCheckpointInputTooLarge(final: AssistantMessage, contextWindow: number): boolean {
  if (isContextOverflow(final, contextWindow)) return true;
  return (
    final.stopReason === 'error' &&
    (isLLMContextOverflowMessage(final.errorMessage) ||
      (!isLLMImageLimitMessage(final.errorMessage) &&
        isLLMRequestTooLargeMessage(final.errorMessage)))
  );
}

function notifySharedPrefixFallback(
  options: CheckpointSessionOptions,
  reason: CheckpointSharedPrefixFallbackReason,
): void {
  try {
    options.onSharedPrefixFallback?.(reason);
  } catch {
    // Diagnostics cannot change which request carries the checkpoint.
  }
}

async function requestCheckpoint(
  options: CheckpointProviderOptions,
  input: CheckpointProviderInput,
  context: CheckpointProviderContext,
  sessionId?: string,
): Promise<AssistantMessage> {
  const request = await withSampleableVideos(context, options.model);
  // MiniMax's media rejection names no media when its decoder fails; it is
  // read as one only for a request that carries media.
  const carriesMedia = listRequestImages(request.messages).length > 0;
  let requestSettled = false;
  const onRequestSettled = options.onRequestSettled
    ? (event: LLMRequestSettledEvent) => {
        requestSettled = true;
        options.onRequestSettled?.(event);
      }
    : undefined;
  let final: AssistantMessage;
  try {
    const streamOptions = createCheckpointStreamOptions(
      options,
      input,
      onRequestSettled,
      sessionId,
    );
    const stream = await options.streamFn(options.model, request, streamOptions);
    // Pi providers drive the stream producer; result() does not require draining the iterator.
    final = await stream.result();
    reportUnobservedCheckpointSettlement(
      onRequestSettled,
      requestSettled,
      checkpointRequestSettledEvent(final, 1),
    );
  } catch (error) {
    // A raw StreamFn may not implement the retry observer. Keep the compact
    // aggregate honest for that one physical request as well.
    reportUnobservedCheckpointSettlement(options.onRequestSettled, requestSettled, {
      requestAttempt: 1,
      outcome: input.signal?.aborted ? 'abort' : 'error',
      usageComplete: false,
    });
    throw thrownCheckpointFailure(error, carriesMedia);
  }
  // After the settlement above, so the rejected request is reported once.
  const mediaRejection = carriesMedia ? mediaRejectedResult(final) : undefined;
  if (mediaRejection) throw mediaRejection;
  return final;
}

/** The typed failure the candidate ladder recovers from, or the error as thrown. */
function thrownCheckpointFailure(error: unknown, carriesMedia: boolean): unknown {
  if (isExplicitInputTooLargeError(error)) return new CheckpointCandidateTooLargeError(error);
  const message = error instanceof Error ? error.message : undefined;
  if (isLLMImageLimitMessage(message)) return new CheckpointCandidateMediaRejectedError(error);
  const mediaRejection = carriesMedia ? mediaRejectionReason(message) : undefined;
  if (mediaRejection) return new CheckpointCandidateMediaRejectedError(error, mediaRejection);
  if (isLLMRequestTooLargeMessage(message) || isLLMContextOverflowMessage(message)) {
    return new CheckpointCandidateTooLargeError(error);
  }
  return error;
}

function mediaRejectedResult(
  final: AssistantMessage,
): CheckpointCandidateMediaRejectedError | undefined {
  if (final.stopReason !== 'error') return undefined;
  const reason = mediaRejectionReason(final.errorMessage);
  return reason ? new CheckpointCandidateMediaRejectedError(final, reason) : undefined;
}

/**
 * The main request replaces a video the Provider would reject (a broken
 * container, a frame sampling or length rule) in its own copy only; history
 * keeps it, so the checkpoint request repeats that replacement.
 */
async function withSampleableVideos(
  context: CheckpointProviderContext,
  model: CheckpointProviderOptions['model'],
): Promise<CheckpointProviderContext> {
  const sampled = await omitUnsampleableVideosForModel(context.messages, model);
  if (sampled.omittedCount + sampled.brokenCount + sampled.limitedCount === 0) return context;
  return { ...context, messages: sampled.messages };
}

/** MiniMax's rejection of the media a request carries, by count or by block. */
function mediaRejectionReason(
  message: string | undefined,
): Exclude<CheckpointCandidateMediaRejectionReason, 'image_limit'> | undefined {
  if (parseLLMMediaCountLimitMessage(message)) return 'media_count';
  if (isLLMMediaContentRejectionMessage(message)) return 'media_content';
  return undefined;
}

function createCheckpointStreamOptions(
  options: CheckpointProviderOptions,
  input: CheckpointProviderInput,
  onRequestSettled: ((event: LLMRequestSettledEvent) => void) | undefined,
  sessionId: string | undefined,
): CheckpointStreamOptions {
  const streamOptions = {
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    ...(options.headers === undefined ? {} : { headers: { ...options.headers } }),
    reasoning:
      options.model.reasoning && options.thinkingLevel !== 'off'
        ? options.thinkingLevel
        : undefined,
    maxTokens: input.maxOutputTokens,
    // Only the shared-prefix request carries the session: Providers key their
    // prompt cache and session affinity on it, which the isolated shape cannot use.
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(options.payloadTransform === undefined ? {} : { onPayload: options.payloadTransform }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  } as CheckpointStreamOptions;
  if (onRequestSettled) {
    Object.defineProperty(streamOptions, LLM_RETRY_REQUEST_SETTLED_OBSERVER, {
      value: onRequestSettled,
      enumerable: true,
    });
  }
  return streamOptions;
}

function reportUnobservedCheckpointSettlement(
  onRequestSettled: ((event: LLMRequestSettledEvent) => void) | undefined,
  requestSettled: boolean,
  event: LLMRequestSettledEvent,
): void {
  if (!onRequestSettled || requestSettled) return;
  onRequestSettled(event);
}

/**
 * Messages for the checkpoint request, then the same model projection as the
 * main request. The shared-prefix request repeats the main request's own
 * request-only projection; the isolated request only filters.
 */
function projectCheckpointMessages(
  options: CheckpointProviderOptions,
  messages: readonly AgentMessage[],
  mainRequest?: (messages: readonly AgentMessage[]) => readonly AgentMessage[],
) {
  const request = mainRequest
    ? mainRequest(messages)
    : (options.projectRequestMessages?.(messages) ?? messages);
  return projectAgentMessagesForModel(request, options.model).messages;
}

type ProjectedCheckpointMessages = ReturnType<typeof projectCheckpointMessages>;

function checkpointControlMessage(
  text: string,
  projected: ProjectedCheckpointMessages,
): UserMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: projected.at(-1)?.timestamp ?? 0,
  };
}

/** Checkpoint protocol as the system prompt, no tools: shares nothing with the main request. */
function buildIsolatedCheckpointRequest(
  options: CheckpointProviderOptions,
  input: Omit<CheckpointProviderInput, 'signal'>,
  protocol: string = CHECKPOINT_SYSTEM_PROMPT,
): CheckpointProviderContext {
  const projected = projectIsolatedCheckpointMessages(options, input.messages);
  return {
    systemPrompt: protocol,
    messages: [
      ...projected,
      checkpointControlMessage(buildCheckpointControl(input.instructions), projected),
    ],
  };
}

function projectIsolatedCheckpointMessages(
  options: CheckpointProviderOptions,
  messages: readonly AgentMessage[],
): ProjectedCheckpointMessages {
  // Read the filtered history before model projection rewrites sibling-replayed
  // assistant messages to `options.model.id`.
  const request = options.projectRequestMessages?.(messages) ?? messages;
  // The isolated request has its own system prompt and no tools: a prefix-bound
  // model drops all thinking, while a non-prefix-bound model keeps its own
  // thinking and drops only signed thinking replayed from another model.
  if (hasThinkingPrefixBinding(options.model)) {
    const outbound = projectAgentMessagesForModel(request, options.model).messages;
    return dropEmptiedAssistantMessages(outbound, withoutThinking(outbound));
  }
  const tagged = tagCrossModelSignedThinking(request, options.model.id);
  const outbound = projectAgentMessagesForModel(tagged.messages, options.model).messages;
  return tagged.blocks ? stripTaggedThinking(outbound, tagged.blocks) : outbound;
}

function tagCrossModelSignedThinking(
  messages: readonly AgentMessage[],
  targetModelId: string,
): { readonly messages: readonly AgentMessage[]; readonly blocks?: ReadonlySet<unknown> } {
  let blocks: Set<unknown> | undefined;
  const tagged = messages.map((message) => {
    if (!isCrossModelAssistantWithSignedThinking(message, targetModelId)) return message;
    blocks ??= new Set();
    const target = blocks;
    const content = message.content.map((block) => {
      if (!isSignedThinkingBlock(block)) return block;
      const copy = { ...block };
      target.add(copy);
      return copy;
    });
    return { ...message, content };
  });
  return blocks ? { messages: tagged, blocks } : { messages };
}

function isCrossModelAssistantWithSignedThinking(
  message: AgentMessage,
  targetModelId: string,
): message is AssistantMessage {
  if (message.role !== 'assistant' || message.model === targetModelId) return false;
  return Array.isArray(message.content) && message.content.some(isSignedThinkingBlock);
}

function isSignedThinkingBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false;
  if (Reflect.get(block, 'type') !== 'thinking') return false;
  const signature = Reflect.get(block, 'thinkingSignature');
  return typeof signature === 'string' && signature.length > 0;
}

function stripTaggedThinking(
  messages: ProjectedCheckpointMessages,
  blocks: ReadonlySet<unknown>,
): ProjectedCheckpointMessages {
  const stripped = messages.map((message) => {
    if (message.role !== 'assistant' || !message.content.some((block) => blocks.has(block))) {
      return message;
    }
    return { ...message, content: message.content.filter((block) => !blocks.has(block)) };
  });
  return dropEmptiedAssistantMessages(messages, stripped);
}

function dropEmptiedAssistantMessages(
  before: ProjectedCheckpointMessages,
  after: ProjectedCheckpointMessages,
): ProjectedCheckpointMessages {
  return after.filter(
    (message, index) =>
      message === before[index] || message.role !== 'assistant' || message.content.length > 0,
  );
}

/** The main request's prefix followed by the control message that carries the protocol. */
function buildSharedPrefixCheckpointRequest(
  options: CheckpointProviderOptions,
  prefix: CheckpointSharedPrefix,
  input: Omit<CheckpointProviderInput, 'signal'>,
  protocol: string,
): CheckpointProviderContext {
  const projected = projectCheckpointMessages(
    options,
    input.messages,
    prefix.projectRequestMessages,
  );
  return buildSharedPrefixCheckpointContext(
    prefix,
    projected,
    checkpointControlMessage(
      buildSharedPrefixCheckpointControl(protocol, input.instructions),
      projected,
    ),
  );
}

function fitsCheckpointRequest(
  options: CheckpointProviderOptions,
  input: Pick<CheckpointProviderInput, 'maxOutputTokens'>,
  context: CheckpointProviderContext,
): boolean {
  validateNonNegativeSafeInteger(input.maxOutputTokens, 'maxOutputTokens');
  validatePositiveSafeInteger(options.providerInputLimit, 'providerInputLimit');
  if (options.maxSerializedInputBytes !== undefined) {
    validatePositiveSafeInteger(options.maxSerializedInputBytes, 'maxSerializedInputBytes');
  }
  if (estimateCheckpointInputTokens(context, options.model) > options.providerInputLimit) {
    return false;
  }
  if (options.maxSerializedInputBytes === undefined) return true;
  return Buffer.byteLength(strictStringify(context), 'utf8') <= options.maxSerializedInputBytes;
}

/**
 * Failure-path diagnostics only. Unlike fits(), it always pays the full
 * serialization cost, so it must stay out of candidate-selection loops.
 */
function measureCheckpointRequest(
  context: CheckpointProviderContext,
  model: VisualPricingModel,
): {
  readonly inputTokens: number;
  readonly serializedBytes: number;
} {
  return {
    inputTokens: estimateCheckpointInputTokens(context, model),
    serializedBytes: Buffer.byteLength(strictStringify(context), 'utf8'),
  };
}

function estimateCheckpointInputTokens(
  context: CheckpointProviderContext,
  model: VisualPricingModel,
): number {
  const estimator = createDefaultTokenEstimator();
  const tools = context.tools ?? [];
  return (
    estimator.estimateTextTokens(context.systemPrompt ?? '') +
    (tools.length > 0 ? estimator.estimateTextTokens(strictStringify(tools)) : 0) +
    // Same pricer as the automatic trigger. The flat visual stand-in over-charged an
    // image-heavy candidate by up to 11.59x, so fits() rejected a request the Provider
    // would have accepted and the ladder degraded for nothing: hall strips every tool
    // result body and hvideo drops every image, so the summariser never saw the content
    // the candidate still had room for.
    countMessagesWithVisualPricing(context.messages, model)
  );
}

function strictStringify(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError('value is undefined');
    return serialized;
  } catch (cause) {
    throw new TypeError('Checkpoint request must be JSON serializable.', { cause });
  }
}

function validateNonNegativeSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Checkpoint ${field} must be a non-negative safe integer.`);
  }
}

function validatePositiveSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`Checkpoint ${field} must be a positive safe integer.`);
  }
}

async function readCheckpointSystemPrompt(source?: PromptSnapshotSource): Promise<string> {
  if (!source) return CHECKPOINT_SYSTEM_PROMPT;
  const snapshot = await source.capture();
  const current = await source.read(snapshot, CHECKPOINT_SYSTEM_PROMPT_KEY);
  if (current.kind === 'found') return current.content;
  if (current.kind === 'missing') return CHECKPOINT_SYSTEM_PROMPT;

  const builtinSnapshot = await source.captureBuiltin();
  const fallback = await source.read(builtinSnapshot, CHECKPOINT_SYSTEM_PROMPT_KEY);
  return fallback.kind === 'found' ? fallback.content : CHECKPOINT_SYSTEM_PROMPT;
}

/**
 * A `length` stop with no checkpoint text means the shared output budget was
 * spent before the summary began (typically on reasoning). Retrying the same
 * candidate repeats the same spend, so it is normalized like overflow and the
 * candidate ladder moves on. Truncated responses that carry text are unchanged.
 */
function isOutputExhaustedWithoutText(generation: CheckpointGeneration): boolean {
  return generation.stopReason === 'length' && generation.text.trim() === '';
}

function toGeneration(final: AssistantMessage): CheckpointGeneration {
  const outputTokens = final.usage?.output;
  return {
    text: final.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''),
    stopReason: final.stopReason,
    outputTokens:
      typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens >= 0
        ? outputTokens
        : 0,
    responseContentKinds: [...new Set(final.content.map(readResponseContentKind))],
  };
}

function checkpointRequestSettledEvent(
  final: AssistantMessage,
  requestAttempt: number,
): LLMRequestSettledEvent {
  const usage = readCheckpointUsage(final);
  return {
    requestAttempt,
    outcome: checkpointOutcome(final),
    ...(usage.usage ? { usage: usage.usage } : {}),
    usageComplete: usage.complete,
    route: { api: final.api, provider: final.provider },
  };
}

function checkpointOutcome(final: AssistantMessage): LLMCallOutcome {
  if (final.stopReason === 'aborted') return 'abort';
  if (final.stopReason === 'error') return 'error';
  return 'success';
}

function readCheckpointUsage(final: AssistantMessage): {
  usage?: LLMCallUsage;
  complete: boolean;
} {
  try {
    const usage = final.usage;
    if (!usage) return { complete: false };
    const input = readTokenBucket(usage.input);
    const output = readTokenBucket(usage.output);
    const cacheRead = readTokenBucket(usage.cacheRead);
    const cacheWrite = readTokenBucket(usage.cacheWrite);
    return {
      usage: {
        input: input.value,
        output: output.value,
        cacheRead: cacheRead.value,
        cacheWrite: cacheWrite.value,
      },
      complete: input.valid && output.valid && cacheRead.valid && cacheWrite.valid,
    };
  } catch {
    return { complete: false };
  }
}

function readTokenBucket(value: unknown): { value: number; valid: boolean } {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? { value, valid: true }
    : { value: 0, valid: false };
}

function readResponseContentKind(
  block: AssistantMessage['content'][number],
): CheckpointResponseContentKind {
  if (block.type === 'text' || block.type === 'thinking' || block.type === 'toolCall') {
    return block.type;
  }
  return 'unknown';
}

function isExplicitInputTooLargeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = Reflect.get(error, 'code');
  if (typeof code === 'string' && EXPLICIT_INPUT_TOO_LARGE_CODES.has(code.trim().toLowerCase())) {
    return true;
  }
  return [Reflect.get(error, 'status'), Reflect.get(error, 'statusCode')].some(
    (status) => status === 413 || (typeof status === 'string' && status.trim() === '413'),
  );
}
