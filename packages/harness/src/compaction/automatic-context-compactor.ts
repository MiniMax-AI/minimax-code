import { randomUUID } from 'node:crypto';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  hasThinkingPrefixBinding,
  type PiTurnRunnerLogger,
} from '@mavis/agent-core/pi-turn-runner';
import { resolveCompactionTokenBudget } from '@mavis/context-manager';

import type {
  AutomaticContextCompactionInput,
  AutomaticContextCompactionProbe,
  AutomaticContextCompactor as AutomaticContextCompactorPort,
  ContextCompactionHooks,
  ContextCompactionResult,
} from './host-contracts.js';
import {
  compactContext,
  type CheckpointSession,
  type CompactContextDecision,
  type CompactContextInput,
} from './algorithm/compact-context.js';
import type { CheckpointImageFileWriter } from './algorithm/checkpoint-image-file-writer.js';
import type { ContextFootprintSource } from './algorithm/context-footprint.js';
import {
  checkpointGenerationObservers,
  createCheckpointSession,
  type CheckpointRequestProjection,
} from './execution/checkpoint-provider.js';
import { resolveCheckpointSharedPrefix } from './execution/checkpoint-shared-prefix.js';
import { checkpointFactsFromCompactionInput } from './execution/checkpoint-model-facts.js';
import { projectRequestMedia } from './execution/request-projection/request-media-projection.js';
import type { MainRequestProjection } from './execution/request-projection/request-projection.js';
import {
  createLocalContextFootprintMeasurer,
  PAIRED_FOOTPRINT_SOURCE,
  type DetailedContextFootprint,
  type LocalContextFootprintMeasurer,
} from './execution/local-context-footprint.js';
import { ContextUsageAnchorState } from './execution/usage-anchor.js';
import type { EarlierFilesResolver, SubagentCheckpointStateSource } from './contracts.js';

interface AutomaticContextCompactorDependencies {
  readonly checkpointRequestMessages?: CheckpointRequestProjection;
  /** The main request's request-only projection, repeated by the shared-prefix request. */
  readonly mainRequestMessages?: MainRequestProjection['project'];
  readonly checkpointReminder?: (sessionId: string, timestamp: number) => AgentMessage | undefined;
  readonly imageFileWriter?: CheckpointImageFileWriter;
  readonly resolveEarlierFiles?: EarlierFilesResolver;
  /** User `contextManagement.compactionTriggerAt`; read per call. */
  readonly getCompactionTriggerAt?: () => number | undefined;
}

export class AutomaticContextCompactor implements AutomaticContextCompactorPort {
  private readonly checkpointReminder?: (
    sessionId: string,
    timestamp: number,
  ) => AgentMessage | undefined;
  private readonly imageFileWriter?: CheckpointImageFileWriter;
  private readonly resolveEarlierFiles?: EarlierFilesResolver;
  private readonly checkpointRequestMessages?: CheckpointRequestProjection;
  private readonly mainRequestMessages?: MainRequestProjection['project'];
  private readonly getCompactionTriggerAt?: () => number | undefined;

  constructor(
    private readonly usageAnchor: ContextUsageAnchorState | undefined,
    private readonly checkpointState: SubagentCheckpointStateSource | undefined,
    private readonly logger: Pick<PiTurnRunnerLogger, 'error' | 'debug'> | undefined,
    dependencies: AutomaticContextCompactorDependencies,
  ) {
    this.checkpointReminder = dependencies.checkpointReminder;
    this.imageFileWriter = dependencies.imageFileWriter;
    this.resolveEarlierFiles = dependencies.resolveEarlierFiles;
    this.checkpointRequestMessages = dependencies.checkpointRequestMessages;
    this.mainRequestMessages = dependencies.mainRequestMessages;
    this.getCompactionTriggerAt = dependencies.getCompactionTriggerAt;
  }

  probeBeforeLlm(input: AutomaticContextCompactionInput): AutomaticContextCompactionProbe {
    input.signal?.throwIfAborted();
    const preparation = prepareAutomaticCompaction(
      input,
      this.usageAnchor,
      this.readCompactionTriggerAt(),
      this.mainRequestMessages,
    );
    logFootprintSourceBestEffort(this.logger, input, preparation);
    return { shouldStart: preparation.shouldStart };
  }

  async compactBeforeLlm(
    input: AutomaticContextCompactionInput,
    hooks?: ContextCompactionHooks,
  ): Promise<ContextCompactionResult> {
    input.signal?.throwIfAborted();
    const preparation = prepareAutomaticCompaction(
      input,
      this.usageAnchor,
      this.readCompactionTriggerAt(),
      this.mainRequestMessages,
    );
    logFootprintSourceBestEffort(this.logger, input, preparation);
    if (!preparation.shouldStart) {
      return { status: 'unchanged', reason: 'nothing-to-compact' };
    }
    await hooks?.onStarted();
    input.signal?.throwIfAborted();
    const decision = await runAutomaticPolicy({
      input,
      hooks,
      preparation,
      checkpointState: this.checkpointState,
      logger: this.logger,
      imageFileWriter: this.imageFileWriter,
      resolveEarlierFiles: this.resolveEarlierFiles,
      checkpointReminder: this.checkpointReminder,
      checkpointRequestMessages: this.checkpointRequestMessages,
      mainRequestMessages: this.mainRequestMessages,
    });
    this.usageAnchor?.invalidate(input.sessionId);
    return completedAutomaticCompaction(input, decision);
  }

  /** A failing config read degrades to the built-in trigger. */
  private readCompactionTriggerAt(): number | undefined {
    try {
      return this.getCompactionTriggerAt?.();
    } catch {
      return undefined;
    }
  }
}

/**
 * Content-free debug trace of what the trigger measured and where the number came from.
 *
 * Debug level on purpose. The anchored split is a diagnostic, not a user-facing fact:
 * nothing on the admission path reads it and it changes no decision. It exists so "the
 * panel said 30% and then compaction fired" can be answered from a log instead of
 * re-deriving the arithmetic, and so an anchored value can be told from a local estimate
 * without guessing from the magnitude.
 *
 * Only counts and token numbers are emitted; no message content, prompt text or tool
 * payload reaches this record.
 */
function logFootprintSourceBestEffort(
  logger: Pick<PiTurnRunnerLogger, 'debug'> | undefined,
  input: AutomaticContextCompactionInput,
  preparation: AutomaticCompactionPreparation,
): void {
  try {
    const { footprint } = preparation;
    logger?.debug?.(
      {
        event: 'context_compaction_footprint_measured',
        session_id: input.sessionId,
        token_source: footprint.source,
        input_tokens: footprint.inputTokens,
        serialized_bytes: footprint.serializedBytes,
        should_start: preparation.shouldStart,
        ...(footprint.anchoredPromptTokens === undefined
          ? {}
          : { anchored_prompt_tokens: footprint.anchoredPromptTokens }),
        ...(footprint.estimatedSuffixTokens === undefined
          ? {}
          : { estimated_suffix_tokens: footprint.estimatedSuffixTokens }),
      },
      '[local-runtime-v2] context compaction footprint measured',
    );
  } catch {
    // Diagnostics must never change the compaction outcome.
  }
}

interface AutomaticCompactionPreparation {
  readonly measurer: LocalContextFootprintMeasurer;
  readonly footprint: DetailedContextFootprint;
  readonly shouldStart: boolean;
  readonly providerInputLimit: number;
}

/**
 * A repeated request after a provider rejection always compacts, whatever the
 * measured footprint: the rejection proves the request is over a limit the
 * host could not measure. Every automatic compaction is an LLM checkpoint, so
 * the summary replaces the history (and every image in it) at once; history is
 * never rewritten piecewise, which would break prefix caches and thinking
 * signatures.
 * A model whose thinking is bound to its prefix has no request-byte trigger:
 * its requests keep every image, so a byte estimate would rewrite the prefix
 * before any rejection; an oversized request is rejected and recovered instead.
 */
function prepareAutomaticCompaction(
  input: AutomaticContextCompactionInput,
  usageAnchor: ContextUsageAnchorState | undefined,
  compactionTriggerAt: number | undefined,
  mainRequestMessages?: MainRequestProjection['project'],
): AutomaticCompactionPreparation {
  const measurer = createAutomaticFootprintMeasurer(input, usageAnchor);
  // Token trigger measures the media-guarded request without post-compaction cross-model
  // fallback trimming, so downsize model switches still trigger a durable checkpoint while
  // historical images already omitted by request-media-guard do not inflate tokens or bytes.
  const mediaProjectedMessages = projectRequestMedia(input).messages;
  const tokenFootprint = measurer.measureDetailed(mediaProjectedMessages);
  const footprint = measureMainRequestBytes({
    input,
    measurer,
    mediaProjectedMessages,
    tokenFootprint,
    mainRequestMessages,
  });
  const { providerInputLimit, automaticTriggerAt } = resolveCompactionTokenBudget({
    contextWindow: input.model.contextWindow,
    configuredMaxOutputTokens: input.maxTokens ?? input.model.maxTokens,
    compactionTriggerAt,
  });
  return {
    measurer,
    footprint,
    shouldStart:
      input.recovery !== undefined ||
      footprint.inputTokens > automaticTriggerAt ||
      (!hasThinkingPrefixBinding(input.model) &&
        serializedBytesExceed(input, footprint.serializedBytes)),
    providerInputLimit,
  };
}

function measureMainRequestBytes(options: {
  readonly input: AutomaticContextCompactionInput;
  readonly measurer: LocalContextFootprintMeasurer;
  readonly mediaProjectedMessages: readonly AgentMessage[];
  readonly tokenFootprint: DetailedContextFootprint;
  readonly mainRequestMessages: MainRequestProjection['project'] | undefined;
}): DetailedContextFootprint {
  const { input, measurer, mediaProjectedMessages, tokenFootprint, mainRequestMessages } = options;
  if (!mainRequestMessages) return tokenFootprint;
  const requestMessages = mainRequestMessages({
    sessionId: input.sessionId,
    messages: input.messages,
    model: input.model,
    ...(input.maxSerializedInputBytes === undefined
      ? {}
      : { maxSerializedInputBytes: input.maxSerializedInputBytes }),
  });
  if (
    requestMessages.length === mediaProjectedMessages.length &&
    requestMessages.every((message, index) => message === mediaProjectedMessages[index])
  ) {
    return tokenFootprint;
  }
  return {
    ...tokenFootprint,
    serializedBytes: measurer.measureSerializedBytes(requestMessages),
  };
}

function serializedBytesExceed(
  input: AutomaticContextCompactionInput,
  serializedBytes: number,
): boolean {
  return (
    input.maxSerializedInputBytes !== undefined && serializedBytes > input.maxSerializedInputBytes
  );
}

async function runAutomaticPolicy(options: {
  readonly checkpointRequestMessages?: CheckpointRequestProjection;
  readonly mainRequestMessages?: MainRequestProjection['project'];
  readonly checkpointReminder?: (sessionId: string, timestamp: number) => AgentMessage | undefined;
  readonly input: AutomaticContextCompactionInput;
  readonly hooks?: ContextCompactionHooks;
  readonly preparation: AutomaticCompactionPreparation;
  readonly checkpointState?: SubagentCheckpointStateSource;
  readonly logger?: Pick<PiTurnRunnerLogger, 'error'>;
  readonly imageFileWriter: CheckpointImageFileWriter | undefined;
  readonly resolveEarlierFiles?: EarlierFilesResolver;
}) {
  const { input, hooks, preparation, imageFileWriter, checkpointReminder, resolveEarlierFiles } =
    options;
  return compactContext({
    ...(checkpointReminder
      ? { checkpointReminder: (timestamp) => checkpointReminder(input.sessionId, timestamp) }
      : {}),
    history: input.messages,
    ...(resolveEarlierFiles
      ? { resolveEarlierFiles: () => resolveEarlierFiles(input.sessionId) }
      : {}),
    limits: automaticLimits(input, preparation.providerInputLimit),
    measurePair: async (pair) => preparation.measurer.measurePair(pair),
    ...(imageFileWriter
      ? {
          writeImageFile: (messages, image) =>
            imageFileWriter.writeImageFile({ sessionId: input.sessionId, messages }, image),
        }
      : {}),
    checkpoint: automaticCheckpoint({
      input,
      hooks,
      tokensBefore: preparation.footprint.inputTokens,
      tokensBeforeSource: preparation.footprint.source,
      providerInputLimit: preparation.providerInputLimit,
      projectRequestMessages: options.checkpointRequestMessages,
      mainRequestMessages: options.mainRequestMessages,
    }),
    ...automaticSubagentCapture(input.sessionId, options.checkpointState, options.logger),
    ...(hooks?.onHistoryRepaired ? { onHistoryRepaired: hooks.onHistoryRepaired } : {}),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

function automaticLimits(
  input: AutomaticContextCompactionInput,
  providerInputLimit: number,
): CompactContextInput['limits'] {
  return {
    providerInputLimit,
    ...(input.maxSerializedInputBytes === undefined
      ? {}
      : { maxSerializedInputBytes: input.maxSerializedInputBytes }),
  };
}

function automaticCheckpoint({
  input,
  hooks,
  tokensBefore,
  tokensBeforeSource,
  providerInputLimit,
  projectRequestMessages,
  mainRequestMessages,
}: {
  readonly input: AutomaticContextCompactionInput;
  readonly hooks: ContextCompactionHooks | undefined;
  readonly tokensBefore: number;
  readonly tokensBeforeSource: ContextFootprintSource;
  readonly providerInputLimit: number;
  readonly projectRequestMessages: CheckpointRequestProjection | undefined;
  readonly mainRequestMessages: MainRequestProjection['project'] | undefined;
}): CompactContextInput['checkpoint'] {
  return {
    tokensBefore,
    tokensBeforeSource,
    timestamp: Date.now(),
    ...(hooks?.onCheckpointAttemptSettled
      ? { onAttemptSettled: hooks.onCheckpointAttemptSettled }
      : {}),
    ...(hooks?.getProviderTokenUsage ? { getTokenUsage: hooks.getProviderTokenUsage } : {}),
    open: () =>
      openAutomaticCheckpoint(input, hooks, providerInputLimit, {
        projectRequestMessages,
        mainRequestMessages,
      }),
  };
}

async function openAutomaticCheckpoint(
  input: AutomaticContextCompactionInput,
  hooks: ContextCompactionHooks | undefined,
  providerInputLimit: number,
  context: {
    readonly projectRequestMessages: CheckpointRequestProjection | undefined;
    readonly mainRequestMessages: MainRequestProjection['project'] | undefined;
  },
): Promise<CheckpointSession> {
  if (!input.streamFn) {
    throw new TypeError('Automatic context compaction requires streamFn.');
  }
  const checkpoint = checkpointFactsFromCompactionInput(input, providerInputLimit);
  const session = await createCheckpointSession({
    projectRequestMessages: context.projectRequestMessages,
    model: checkpoint.model,
    streamFn: input.streamFn,
    thinkingLevel: input.thinkingLevel,
    providerInputLimit: checkpoint.providerInputLimit,
    maxOutputTokens: checkpoint.maxOutputTokens,
    ...(checkpoint.maxSerializedInputBytes === undefined
      ? {}
      : { maxSerializedInputBytes: checkpoint.maxSerializedInputBytes }),
    ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
    ...(input.headers === undefined ? {} : { headers: input.headers }),
    ...(input.payloadTransform === undefined ? {} : { payloadTransform: input.payloadTransform }),
    ...(hooks?.onProviderRequestSettled
      ? { onRequestSettled: hooks.onProviderRequestSettled }
      : {}),
    ...sharedPrefixOption(input, context.mainRequestMessages),
    ...checkpointGenerationObservers(hooks),
  });
  return session;
}

function sharedPrefixOption(
  input: AutomaticContextCompactionInput,
  mainRequestMessages: MainRequestProjection['project'] | undefined,
) {
  const sharedPrefix = resolveCheckpointSharedPrefix(input, mainRequestMessages);
  return sharedPrefix ? { sharedPrefix } : {};
}

function automaticSubagentCapture(
  sessionId: string,
  checkpointState: SubagentCheckpointStateSource | undefined,
  logger: Pick<PiTurnRunnerLogger, 'error'> | undefined,
): Pick<CompactContextInput, 'captureSubagents' | 'onSubagentCaptureFailure'> {
  if (!checkpointState) return {};
  return {
    captureSubagents: () => checkpointState.captureSubagents({ sessionId }),
    onSubagentCaptureFailure: () =>
      logger?.error?.(
        {
          event: 'context_compaction_subagent_checkpoint_capture_failed',
          session_id: sessionId,
        },
        '[local-runtime-v2] subagent checkpoint state capture failed',
      ),
  };
}

function completedAutomaticCompaction(
  input: AutomaticContextCompactionInput,
  decision: CompactContextDecision,
): ContextCompactionResult {
  const replacementMessages = [...decision.replacementMessages];
  return {
    status: 'completed',
    compactionId: `ctx_${randomUUID()}`,
    strategyVersion: 'local-context-compaction-v3',
    method: decision.method,
    summary: decision.summary,
    replacementMessages,
    messagesBefore: input.messages.length,
    messagesAfter: replacementMessages.length,
    tokensBefore: decision.measurement.before.inputTokens,
    // The reported pair is measured fresh on both sides, so it is a local estimate even when
    // the trigger that started this compaction was anchored. The checkpoint summary message
    // carries the trigger's source; these two are allowed to disagree.
    tokensBeforeSource: PAIRED_FOOTPRINT_SOURCE,
    tokensAfter: decision.measurement.after.inputTokens,
    serializedBytesBefore: decision.measurement.before.serializedBytes,
    serializedBytesAfter: decision.measurement.after.serializedBytes,
    ...(decision.hmidOverflowRecovered ? { hmidOverflowRecovered: true as const } : {}),
    ...(decision.tokenUsage !== undefined ? { tokenUsage: decision.tokenUsage } : {}),
  };
}

export function createAutomaticFootprintMeasurer(
  input: AutomaticContextCompactionInput,
  usageAnchor: ContextUsageAnchorState | undefined,
) {
  return createLocalContextFootprintMeasurer({
    model: input.model,
    ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(usageAnchor
      ? {
          usageAnchor: usageAnchor.bind({
            scope: input.sessionId,
            provider: input.model.provider,
            api: input.model.api,
            model: input.model.id,
            ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
            ...(input.tools === undefined ? {} : { tools: input.tools }),
          }),
        }
      : {}),
  });
}
