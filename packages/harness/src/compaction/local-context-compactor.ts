import { randomUUID } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';

import {
  projectAgentMessagesForModel,
  type PiTurnRunnerLogger,
} from '@mavis/agent-core/pi-turn-runner';
import {
  createDefaultTokenEstimator,
  estimatePreparedContextUsage,
  readContextWindowTokens,
  resolveCompactionTokenBudget,
} from '@mavis/context-manager';
import type { PromptSnapshotSource } from '@mavis/agent-core/prompt-read';

import type {
  ContextCompactionHooks,
  ContextCompactionResult,
  ContextCompactor,
  ManualContextCompactionInput,
  PostCompactionContextUsage,
} from './host-contracts.js';
import {
  compactContext,
  type CompactContextDecision,
  type CompactContextInput,
} from './algorithm/compact-context.js';
import type { CheckpointImageFileWriter } from './algorithm/checkpoint-image-file-writer.js';
import {
  checkpointGenerationObservers,
  createCheckpointSession,
  type CheckpointRequestProjection,
} from './execution/checkpoint-provider.js';
import { resolveCheckpointSharedPrefix } from './execution/checkpoint-shared-prefix.js';
import { checkpointFactsFromCompactionInput } from './execution/checkpoint-model-facts.js';
import type { ContextFootprintSource } from './algorithm/context-footprint.js';
import {
  createLocalContextFootprintMeasurer,
  PAIRED_FOOTPRINT_SOURCE,
} from './execution/local-context-footprint.js';
import type { MainRequestProjection } from './execution/request-projection/request-projection.js';
import type { EarlierFilesResolver, SubagentCheckpointStateSource } from './contracts.js';

/** Manual caller: bypasses the automatic trigger and transient filters. */
export class LocalContextCompactor implements ContextCompactor {
  private readonly checkpointContext: {
    readonly reminder?: (sessionId: string, timestamp: number) => AgentMessage | undefined;
    readonly projectRequestMessages?: CheckpointRequestProjection;
    readonly mainRequestMessages?: MainRequestProjection['project'];
  };
  private readonly imageFileWriter?: Pick<CheckpointImageFileWriter, 'writeImageFile'>;
  private readonly resolveEarlierFiles?: EarlierFilesResolver;

  constructor(
    private readonly checkpointState?: SubagentCheckpointStateSource,
    private readonly logger?: Pick<PiTurnRunnerLogger, 'warn' | 'error'>,
    private readonly promptSnapshots?: PromptSnapshotSource,
    context: {
      readonly reminder?: (sessionId: string, timestamp: number) => AgentMessage | undefined;
      readonly projectRequestMessages?: CheckpointRequestProjection;
      /** The main request's request-only projection, repeated by the shared-prefix request. */
      readonly mainRequestMessages?: MainRequestProjection['project'];
      readonly imageFileWriter?: Pick<CheckpointImageFileWriter, 'writeImageFile'>;
      readonly resolveEarlierFiles?: EarlierFilesResolver;
    } = {},
  ) {
    this.checkpointContext = {
      reminder: context.reminder,
      projectRequestMessages: context.projectRequestMessages,
      mainRequestMessages: context.mainRequestMessages,
    };
    this.imageFileWriter = context.imageFileWriter;
    this.resolveEarlierFiles = context.resolveEarlierFiles;
  }

  async compactManual(
    input: ManualContextCompactionInput,
    hooks?: ContextCompactionHooks,
  ): Promise<ContextCompactionResult> {
    input.signal?.throwIfAborted();
    const preparation = prepareManualCompaction(input);
    await hooks?.onStarted();
    input.signal?.throwIfAborted();
    const decision = await runManualPolicy({
      input,
      hooks,
      preparation,
      checkpointState: this.checkpointState,
      logger: this.logger,
      promptSnapshots: this.promptSnapshots,
      checkpointReminder: this.checkpointContext.reminder,
      checkpointRequestMessages: this.checkpointContext.projectRequestMessages,
      mainRequestMessages: this.checkpointContext.mainRequestMessages,
      imageFileWriter: this.imageFileWriter,
      resolveEarlierFiles: this.resolveEarlierFiles,
    });
    logManualReplacementGrowthBestEffort(this.logger, input.sessionId, decision, {
      providerInputLimit: preparation.providerInputLimit,
    });
    const contextUsage = estimatePostCompactionContextUsage(input, decision.replacementMessages);
    return {
      ...completedManualCompaction(preparation.history, decision),
      ...(contextUsage === undefined ? {} : { contextUsage }),
    };
  }
}

/** Estimate the next main request, not the Provider request that generated the summary. */
function estimatePostCompactionContextUsage(
  input: ManualContextCompactionInput,
  replacementMessages: readonly AgentMessage[],
): PostCompactionContextUsage | undefined {
  try {
    const contextWindowTokens = readContextWindowTokens(input.model);
    if (contextWindowTokens === undefined || input.contextUsagePromptRanges === undefined) {
      return undefined;
    }
    const messages = projectAgentMessagesForModel(replacementMessages, input.model).messages;
    const estimate = estimatePreparedContextUsage({
      systemPrompt: input.systemPrompt ?? '',
      tools: input.tools ?? [],
      // tokensAfter already includes the system prompt and tools. Count only
      // replacement messages here so fixed context is not charged twice.
      messagesTokens: createDefaultTokenEstimator().estimateMessages(messages),
      promptRanges: input.contextUsagePromptRanges,
    });
    if (!estimate.valid) return undefined;
    return {
      contextWindowTokens,
      usedTokens: estimate.usedTokens,
      totalCountSource: 'LOCAL_ESTIMATE',
      components: [...estimate.components],
    };
  } catch {
    // Optional usage reporting must never turn a successful compaction into a failure.
    return undefined;
  }
}

function prepareManualCompaction(input: ManualContextCompactionInput) {
  const history = [...input.messages];
  const measurer = createLocalContextFootprintMeasurer({
    model: input.model,
    ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
  });
  const before = measurer.measureDetailed(history);
  return {
    history,
    measurer,
    before,
    providerInputLimit: resolveCompactionTokenBudget({
      contextWindow: input.model.contextWindow,
      configuredMaxOutputTokens: input.maxTokens ?? input.model.maxTokens,
    }).providerInputLimit,
  };
}

async function runManualPolicy(options: {
  readonly checkpointReminder?: (sessionId: string, timestamp: number) => AgentMessage | undefined;
  readonly checkpointRequestMessages?: CheckpointRequestProjection;
  readonly mainRequestMessages?: MainRequestProjection['project'];
  readonly input: ManualContextCompactionInput;
  readonly hooks?: ContextCompactionHooks;
  readonly preparation: ReturnType<typeof prepareManualCompaction>;
  readonly checkpointState?: SubagentCheckpointStateSource;
  readonly logger?: Pick<PiTurnRunnerLogger, 'warn' | 'error'>;
  readonly promptSnapshots?: PromptSnapshotSource;
  readonly imageFileWriter?: Pick<CheckpointImageFileWriter, 'writeImageFile'>;
  readonly resolveEarlierFiles?: EarlierFilesResolver;
}) {
  const { input, hooks, preparation, checkpointReminder, imageFileWriter, resolveEarlierFiles } =
    options;
  return compactContext({
    ...(checkpointReminder
      ? { checkpointReminder: (timestamp) => checkpointReminder(input.sessionId, timestamp) }
      : {}),
    history: preparation.history,
    ...(resolveEarlierFiles
      ? { resolveEarlierFiles: () => resolveEarlierFiles(input.sessionId) }
      : {}),
    ...(imageFileWriter
      ? {
          writeImageFile: (messages, image) =>
            imageFileWriter.writeImageFile({ sessionId: input.sessionId, messages }, image),
        }
      : {}),
    ...(input.customInstructions === undefined ? {} : { instructions: input.customInstructions }),
    limits: manualLimits(input, preparation.providerInputLimit),
    measurePair: async (pair) => preparation.measurer.measurePair(pair),
    // An explicit user request always commits a validly generated checkpoint.
    // Growth is possible on short histories (checkpoint output cap plus host
    // appendix) and stays bounded; it is observed below, never intercepted.
    finalAdmission: 'bypass',
    checkpoint: manualCheckpoint({
      input,
      hooks,
      tokensBefore: preparation.before.inputTokens,
      tokensBeforeSource: preparation.before.source,
      providerInputLimit: preparation.providerInputLimit,
      promptSnapshots: options.promptSnapshots,
      projectRequestMessages: options.checkpointRequestMessages,
      mainRequestMessages: options.mainRequestMessages,
    }),
    ...manualSubagentCapture(input.sessionId, options.checkpointState, options.logger),
    ...(hooks?.onHistoryRepaired ? { onHistoryRepaired: hooks.onHistoryRepaired } : {}),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

function manualLimits(
  input: ManualContextCompactionInput,
  providerInputLimit: number,
): CompactContextInput['limits'] {
  return {
    providerInputLimit,
    ...(input.maxSerializedInputBytes === undefined
      ? {}
      : { maxSerializedInputBytes: input.maxSerializedInputBytes }),
  };
}

function manualCheckpoint({
  input,
  hooks,
  tokensBefore,
  tokensBeforeSource,
  providerInputLimit,
  promptSnapshots,
  projectRequestMessages,
  mainRequestMessages,
}: {
  readonly input: ManualContextCompactionInput;
  readonly hooks: ContextCompactionHooks | undefined;
  readonly tokensBefore: number;
  readonly tokensBeforeSource: ContextFootprintSource;
  readonly providerInputLimit: number;
  readonly promptSnapshots: PromptSnapshotSource | undefined;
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
    open: async () => {
      if (!input.streamFn) {
        throw new TypeError('Manual context compaction requires streamFn for checkpoint.');
      }
      const checkpoint = checkpointFactsFromCompactionInput(input, providerInputLimit);
      return createCheckpointSession({
        projectRequestMessages,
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
        ...(input.payloadTransform === undefined
          ? {}
          : { payloadTransform: input.payloadTransform }),
        ...(hooks?.onProviderRequestSettled
          ? { onRequestSettled: hooks.onProviderRequestSettled }
          : {}),
        ...manualSharedPrefixOption(input, mainRequestMessages),
        ...checkpointGenerationObservers(hooks),
        ...(promptSnapshots ? { promptSnapshots } : {}),
      });
    },
  };
}

function manualSharedPrefixOption(
  input: ManualContextCompactionInput,
  mainRequestMessages: MainRequestProjection['project'] | undefined,
) {
  const sharedPrefix = resolveCheckpointSharedPrefix(input, mainRequestMessages);
  return sharedPrefix ? { sharedPrefix } : {};
}

function manualSubagentCapture(
  sessionId: string,
  checkpointState: SubagentCheckpointStateSource | undefined,
  logger: Pick<PiTurnRunnerLogger, 'warn' | 'error'> | undefined,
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

/**
 * Manual compaction commits without the final admission gate, so a replacement
 * larger than the original history is possible on short histories. The commit
 * stands (explicit user request); growth only leaves a content-free trace.
 */
function logManualReplacementGrowthBestEffort(
  logger: Pick<PiTurnRunnerLogger, 'warn' | 'error'> | undefined,
  sessionId: string,
  decision: CompactContextDecision,
  limits: { readonly providerInputLimit: number },
): void {
  try {
    const { before, after } = decision.measurement;
    if (
      after.inputTokens <= before.inputTokens &&
      after.serializedBytes <= before.serializedBytes
    ) {
      return;
    }
    logger?.warn?.(
      {
        event: 'manual_compaction_replacement_grew',
        session_id: sessionId,
        method: decision.method,
        provider_input_limit: limits.providerInputLimit,
        before_input_tokens: before.inputTokens,
        before_serialized_bytes: before.serializedBytes,
        after_input_tokens: after.inputTokens,
        after_serialized_bytes: after.serializedBytes,
      },
      '[local-runtime-v2] manual compaction replacement grew',
    );
  } catch {
    // Observability must never change the compaction outcome.
  }
}

function completedManualCompaction(
  history: ManualContextCompactionInput['messages'],
  decision: CompactContextDecision,
): ContextCompactionResult {
  return {
    status: 'completed',
    compactionId: `ctx_${randomUUID()}`,
    strategyVersion: 'local-context-compaction-v3',
    method: decision.method,
    summary: decision.summary,
    replacementMessages: [...decision.replacementMessages],
    messagesBefore: history.length,
    messagesAfter: decision.replacementMessages.length,
    tokensBefore: decision.measurement.before.inputTokens,
    // The reported pair is measured fresh on both sides. A manual compaction builds its
    // measurer without a usage anchor, so the trigger value is a local estimate too and the
    // two agree here - unlike the automatic path, where they can differ.
    tokensBeforeSource: PAIRED_FOOTPRINT_SOURCE,
    tokensAfter: decision.measurement.after.inputTokens,
    serializedBytesBefore: decision.measurement.before.serializedBytes,
    serializedBytesAfter: decision.measurement.after.serializedBytes,
    ...(decision.hmidOverflowRecovered ? { hmidOverflowRecovered: true as const } : {}),
    ...(decision.tokenUsage !== undefined ? { tokenUsage: decision.tokenUsage } : {}),
  };
}
