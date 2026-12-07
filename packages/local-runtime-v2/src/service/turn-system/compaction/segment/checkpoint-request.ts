import type { StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, UserMessage } from '@earendil-works/pi-ai';
import {
  omitUnsampleableVideosForModel,
  projectAgentMessagesForModel,
} from '@mavis/agent-core/pi-turn-runner';

import type { CheckpointSharedPrefix } from '@mavis/harness/compaction';
import type { SegmentRecord, SegmentRecordFacts } from './algorithm/contracts.js';
import {
  SEGMENT_PROTOCOL,
  buildSegmentControlText,
  buildSegmentSharedPrefixControlText,
  type SegmentControlInput,
} from '../../../coordinator-text/index.js';
import { buildIsolatedTranscript } from './algorithm/transcript.js';
import {
  fingerprintRequest,
  firstRequestDifference,
  type RequestDifference,
  type RequestFingerprint,
} from './request-fingerprint.js';

/**
 * A compaction model call gives up after 5 minutes. A Turn stops waiting for
 * it much earlier (the coordinator's foreground wait); the call keeps running
 * so its result can still be committed at a later Turn start.
 */
const SEGMENT_CHECKPOINT_TIMEOUT_MS = 300_000;

/**
 * The checkpoint is a strict-format rewrite, not a reasoning task. At the
 * session's effort a model whose thinking cannot be turned off drafts the whole
 * handoff inside thinking until the output budget or the timeout runs out
 * and no text block arrives (`empty`); at `low` it writes the text directly.
 */
const SEGMENT_CHECKPOINT_EFFORT = 'low';
const AT_OR_BELOW_CHECKPOINT_EFFORT = new Set(['none', 'minimal', SEGMENT_CHECKPOINT_EFFORT]);

type SegmentCheckpointShape = 'shared_prefix' | 'isolated';

class SegmentCheckpointRequestError extends Error {
  override readonly name = 'SegmentCheckpointRequestError';

  constructor(
    readonly reason: 'timeout' | 'provider_error' | 'tool_call' | 'aborted' | 'empty',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface SegmentCheckpointRequestInput {
  readonly model: Parameters<StreamFn>[0];
  /** Already wrapped with transport retry; carries the Host's auth refresh. */
  readonly streamFn: StreamFn;
  readonly thinkingLevel: ThinkingLevel;
  readonly maxOutputTokens: number;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly payloadTransform?: NonNullable<Parameters<StreamFn>[2]>['onPayload'];
  /** Present only when the route may share the main request prefix (11.2). */
  readonly sharedPrefix?: CheckpointSharedPrefix;
  /** The last main request as sent, to find where this request first differs from it. */
  readonly mainRequest?: RequestFingerprint;
  readonly records: readonly SegmentRecord[];
  readonly facts: SegmentRecordFacts;
  readonly control: SegmentControlInput;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface SegmentCheckpointAnswer {
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly inputTokens: number;
  readonly stopReason: string;
}

export interface SegmentCheckpointResponse extends SegmentCheckpointAnswer {
  readonly text: string;
  readonly shape: SegmentCheckpointShape;
  /** Where the request that answered first differs from the last main request. */
  readonly prefixDifference?: RequestDifference;
}

/** The answer of one request and the digests of the body it sent, once the provider built it. */
interface SentRequest {
  readonly final: AssistantMessage;
  readonly sent: RequestFingerprint | undefined;
}

/**
 * One Bunny compaction model call. With a main-request snapshot it first sends
 * the shared-prefix shape (system prompt and tools byte-identical to the last
 * main request, the protocol in the final control message); a tool call there
 * re-sends the same input once in the isolated shape. A route whose effort the
 * checkpoint lowers sends the isolated shape directly: the lowered effort
 * already breaks the cached prefix on routes that cache it implicitly, so the
 * shared shape would pay for the whole history uncached.
 */
export async function requestSegmentCheckpoint(
  input: SegmentCheckpointRequestInput,
): Promise<SegmentCheckpointResponse> {
  const timeout = AbortSignal.timeout(input.timeoutMs ?? SEGMENT_CHECKPOINT_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  if (input.sharedPrefix && !checkpointLowersEffort(input)) {
    const shared = await send(input, buildSharedContext(input, input.sharedPrefix), signal, {
      sessionId: input.sharedPrefix.sessionId,
      timeout,
    });
    if (!hasToolCall(shared.final)) return toResponse(input, shared, 'shared_prefix');
  }
  return toResponse(
    input,
    await send(input, buildIsolatedContext(input), signal, { timeout }),
    'isolated',
  );
}

function buildSharedContext(
  input: Pick<SegmentCheckpointRequestInput, 'model' | 'records' | 'control'>,
  prefix: CheckpointSharedPrefix,
): Parameters<StreamFn>[1] {
  const projected = projectAgentMessagesForModel(
    prefix.projectRequestMessages(input.records.map((record) => record.message)),
    input.model,
  ).messages;
  return {
    systemPrompt: prefix.systemPrompt,
    messages: [
      ...projected,
      controlMessage(buildSegmentSharedPrefixControlText(input.control), projected),
    ],
    tools: [...prefix.tools],
  };
}

function buildIsolatedContext(
  input: Pick<SegmentCheckpointRequestInput, 'model' | 'records' | 'facts' | 'control'>,
): Parameters<StreamFn>[1] {
  const projected = projectAgentMessagesForModel(
    buildIsolatedTranscript(input.records, input.facts),
    input.model,
  ).messages;
  return {
    systemPrompt: SEGMENT_PROTOCOL,
    messages: [...projected, controlMessage(buildSegmentControlText(input.control), projected)],
  };
}

function controlMessage(
  text: string,
  projected: readonly { readonly timestamp?: number }[],
): UserMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: projected.at(-1)?.timestamp ?? 0,
  };
}

async function send(
  input: SegmentCheckpointRequestInput,
  context: Parameters<StreamFn>[1],
  signal: AbortSignal,
  options: { readonly sessionId?: string; readonly timeout: AbortSignal },
): Promise<SentRequest> {
  let final: AssistantMessage;
  let sent: RequestFingerprint | undefined;
  const request = await withSampleableVideos(context, input.model);
  try {
    const stream = await input.streamFn(
      input.model,
      request,
      streamOptions(input, signal, options.sessionId, (payload) => {
        sent = fingerprintRequest(payload);
      }),
    );
    final = await stream.result();
  } catch (error) {
    throw requestError(error, signal, options.timeout);
  }
  if (final.stopReason === 'aborted' || signal.aborted) {
    throw requestError(final.errorMessage, signal, options.timeout);
  }
  if (final.stopReason === 'error') {
    throw new SegmentCheckpointRequestError(
      'provider_error',
      final.errorMessage ?? 'provider error',
    );
  }
  return { final, sent };
}

/**
 * The main request replaces a video the provider would reject (a broken
 * container, a frame sampling or length rule) in its own copy only; the
 * records keep it, so the compaction request repeats that replacement.
 */
async function withSampleableVideos(
  context: Parameters<StreamFn>[1],
  model: SegmentCheckpointRequestInput['model'],
): Promise<Parameters<StreamFn>[1]> {
  const sampled = await omitUnsampleableVideosForModel(context.messages, model);
  if (sampled.omittedCount + sampled.brokenCount + sampled.limitedCount === 0) return context;
  return { ...context, messages: sampled.messages };
}

function streamOptions(
  input: SegmentCheckpointRequestInput,
  signal: AbortSignal,
  sessionId: string | undefined,
  sent: (payload: unknown) => void,
): NonNullable<Parameters<StreamFn>[2]> {
  return {
    ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
    ...(input.headers === undefined ? {} : { headers: { ...input.headers } }),
    reasoning:
      input.model.reasoning && input.thinkingLevel !== 'off' ? input.thinkingLevel : undefined,
    maxTokens: input.maxOutputTokens,
    ...(sessionId === undefined ? {} : { sessionId }),
    onPayload: checkpointPayload(input.payloadTransform, sent),
    signal,
  } as NonNullable<Parameters<StreamFn>[2]>;
}

/**
 * The route's own transform decides thinking and effort for the session; the
 * checkpoint then lowers an effort level the request carries. A request
 * without one keeps whatever the route sent.
 */
function checkpointPayload(
  transform: SegmentCheckpointRequestInput['payloadTransform'],
  sent: (payload: unknown) => void,
): NonNullable<SegmentCheckpointRequestInput['payloadTransform']> {
  return async (payload, model) => {
    const transformed = (await transform?.(payload, model)) ?? payload;
    const lowered = lowerEffort(transformed, model.api);
    sent(transformed);
    if (lowered) return transformed;
    return transformed === payload ? undefined : transformed;
  };
}

function lowerEffort(payload: unknown, api: Api): boolean {
  if (!isRecord(payload)) return false;
  if (api === 'openai-completions') {
    if (!aboveCheckpointEffort(payload.reasoning_effort)) return false;
    payload.reasoning_effort = SEGMENT_CHECKPOINT_EFFORT;
    return true;
  }
  const holder = api === 'anthropic-messages' ? payload.output_config : payload.reasoning;
  if (!isRecord(holder) || !aboveCheckpointEffort(holder.effort)) return false;
  holder.effort = SEGMENT_CHECKPOINT_EFFORT;
  return true;
}

/**
 * Whether the request carries an effort above the checkpoint's, which
 * `lowerEffort` then rewrites. The route sends the Turn's thinking level as its
 * effort whenever the model reasons and thinking is on.
 */
function checkpointLowersEffort(
  input: Pick<SegmentCheckpointRequestInput, 'model' | 'thinkingLevel'>,
): boolean {
  return (
    input.model.reasoning === true &&
    input.thinkingLevel !== 'off' &&
    aboveCheckpointEffort(input.thinkingLevel)
  );
}

function aboveCheckpointEffort(effort: unknown): boolean {
  return typeof effort === 'string' && !AT_OR_BELOW_CHECKPOINT_EFFORT.has(effort);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requestError(
  cause: unknown,
  signal: AbortSignal,
  timeout: AbortSignal,
): SegmentCheckpointRequestError {
  if (timeout.aborted) {
    return new SegmentCheckpointRequestError('timeout', 'Bunny compaction timed out.', { cause });
  }
  if (signal.aborted) {
    return new SegmentCheckpointRequestError('aborted', 'Bunny compaction was aborted.', { cause });
  }
  return new SegmentCheckpointRequestError(
    'provider_error',
    cause instanceof Error ? cause.message : String(cause),
    { cause },
  );
}

/** An answer a rebuild rejected, and the rule the answer itself broke when it broke one. */
export interface RejectedSegmentCheckpointAnswer extends SegmentCheckpointAnswer {
  readonly rule?: string;
}

/** Answers that arrived for a rebuild that failed all the same, by the error that ended it. */
const rejectedAnswers = new WeakMap<object, RejectedSegmentCheckpointAnswer>();

/**
 * Keeps the answer a rebuild was rejected with, so the failure's trace can tell what came back.
 * `rule` says what the answer itself broke and is traced as written: pass only a fixed phrase
 * of this module, with at most a line or section number it counted, never an error's message
 * that may quote the answer, an upstream error or the conversation. A result rejected for its
 * size, not for what the answer is, has no rule.
 */
export function rejectedWith<E>(error: E, answer: SegmentCheckpointAnswer, rule?: string): E {
  if (typeof error === 'object' && error !== null) {
    rejectedAnswers.set(error, {
      outputTokens: answer.outputTokens,
      cacheReadTokens: answer.cacheReadTokens,
      cacheWriteTokens: answer.cacheWriteTokens,
      inputTokens: answer.inputTokens,
      stopReason: answer.stopReason,
      ...(rule ? { rule } : {}),
    });
  }
  return error;
}

/** The answer `error` rejected; undefined when the request itself failed and none arrived. */
export function rejectedAnswerOf(error: unknown): RejectedSegmentCheckpointAnswer | undefined {
  return typeof error === 'object' && error !== null ? rejectedAnswers.get(error) : undefined;
}

/** An answer rejected for what it is; its fixed message is also the rule its trace names. */
function rejectedAnswer(
  reason: 'tool_call' | 'empty',
  message: string,
  answer: SegmentCheckpointAnswer,
): SegmentCheckpointRequestError {
  return rejectedWith(new SegmentCheckpointRequestError(reason, message), answer, message);
}

function answerOf(final: AssistantMessage): SegmentCheckpointAnswer {
  const usage = final.usage;
  return {
    outputTokens: count(usage?.output),
    inputTokens: count(usage?.input),
    cacheReadTokens: count(usage?.cacheRead),
    cacheWriteTokens: count(usage?.cacheWrite),
    stopReason: final.stopReason,
  };
}

function hasToolCall(final: AssistantMessage): boolean {
  return final.stopReason === 'toolUse' || final.content.some((block) => block.type === 'toolCall');
}

function toResponse(
  input: Pick<SegmentCheckpointRequestInput, 'mainRequest'>,
  sent: SentRequest,
  shape: SegmentCheckpointShape,
): SegmentCheckpointResponse {
  const { final } = sent;
  const answer = answerOf(final);
  if (hasToolCall(final)) {
    throw rejectedAnswer('tool_call', 'Bunny compaction called a tool.', answer);
  }
  const text = final.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('');
  if (!text.trim()) throw rejectedAnswer('empty', 'Bunny compaction was empty.', answer);
  return {
    text,
    shape,
    ...answer,
    ...(sent.sent
      ? { prefixDifference: firstRequestDifference(input.mainRequest, sent.sent) }
      : {}),
  };
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}
