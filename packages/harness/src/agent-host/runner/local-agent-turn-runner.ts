import {
  PiTurnRunner,
  type LLMModelConfig,
  type PiEventWriter,
  type PiLLMRequestFailureHook,
  type PiLLMRequestObserver,
  type PiMessageIdAllocator,
  type PiTurnRunnerOptions,
  type PiTurnRunnerLogger,
} from '@mavis/agent-core/pi-turn-runner';
import { getRuntimeBuildEnv } from '@mavis/config';

import { inputReviewDisposition, isInputSafetyDecisionFor } from './input-safety.js';
import {
  dialogReviewBlocks,
  dialogReviewUnavailable,
  type ContentSafetyReviewPort,
  type SafetyCheckResult,
} from '@mavis/shared/local-runtime-safety';
import type { HarnessSafetyConfig } from '../safety/contracts.js';
import {
  createDialogSafetyReview,
  type DialogSafetyReview,
} from './policy/dialog-safety-review.js';
import type {
  LocalRuntimeTurnRunnerInput,
  LocalRuntimeTurnRunnerPort,
  LocalRuntimeTurnRunnerResult,
  LocalRuntimeTurnToolContext,
} from '../execution/executor.js';
import {
  LocalOutputSafetyEventWriter,
  type ReviewOfflineWait,
} from './output/output-safety-event-writer.js';
import {
  reportInputReviewResolution,
  reviewInputText,
  type InputReviewObservers,
} from './policy/input-review.js';
import { closeSideEventRouter } from '../events/turn-side-event-router.js';
import {
  callableTurnToolNames,
  hasComputerUseHistory,
  runWithLocalEvalReporter,
  type ComputerUseCaptureSession,
  type LocalEvalReporterFactoryPort,
} from './eval-reporter.js';
import { deriveLocalTurnRuntimeOutcome } from './turn-outcome.js';
import { withLlmResponseIdentifierLogging } from './observability/llm-response-identifiers.js';
import {
  hasSendToUserTool,
  SendToUserDisplayProjectionWriter,
} from './output/send-to-user-display-projection.js';
import { appendSafetyReplacement } from './output/safety-replacement.js';
import { classifyTurnSafetyWithdrawal } from './gateway/safety-withdrawal.js';
import { TurnVisibleTextWatch } from './observability/turn-visible-text.js';
import { DEFAULT_OUTPUT_REVISION_INSTRUCTION } from '../preparation/config/prompt-templates.js';
import { readPtcChildTools } from '../execution/ptc/catalog.js';
import {
  chainedResolveMissingTool,
  deferredToolDirectCallWiring,
} from './policy/deferred-tool-direct-call-policy.js';
import { directPtcChildCallWiring } from './ptc-direct-call-wiring.js';
import {
  appendCancelledTurn,
  appendSyntheticCompleted,
  combineAbortSignals,
  isTerminalStatus,
  missingTurnToolMessage,
  recallAttempt,
  requireToolContext,
  toPiRunTurnInput,
  withTurnEventReporter,
  type LocalAgentTurnRunnerResult,
  type LocalPiTurnRunner,
} from './turn-runner-support.js';
import { GatewayTurnRunner } from './gateway/gateway-turn.js';
import { withHostSkillContractContext } from '../assembly/host-capability/skill-disclosure.js';

export type { LocalAgentTurnRunnerResult, LocalPiTurnRunner } from './turn-runner-support.js';

export interface LocalAgentTurnRunnerOptions {
  readonly piRunner?: LocalPiTurnRunner;
  /**
   * 本地送审端口（输入、输出、思考）。给了就在本地送审；不给就是网关模式：托管模型的审核在模型网关
   * 完成，runner 只处理网关的打回结果，见 `gateway/gateway-turn.ts`。由 Host 的组装代码决定给不给，
   * 不随单轮输入变化。给了端口时，某一轮是否改由网关审核看 `gatewayReviewEnabled`。
   */
  readonly reviewContent?: ContentSafetyReviewPort | undefined;
  /**
   * 网关模式 runner 的进程内输出审核端口（如云端）：不启用整轮重跑的本地送审分支，
   * 只在主对话每次模型回复收尾时审核思考与正文，转成网关同形态的打回结果交给 `GatewayTurnRunner`。
   */
  readonly reviewOutput?: ContentSafetyReviewPort | undefined;
  /**
   * 服务端审核开关（桌面端）：每轮开始时读一次，返回 `true` 时本轮交给网关审核，和不给
   * `reviewContent` 一样；不给、返回 `false` 或抛错时，给了 `reviewContent` 就在本地送审。
   */
  readonly gatewayReviewEnabled?: (() => boolean) | undefined;
  /** SafetyPolicy timeout and retries of `reviewContent`, and the safety metric label. */
  readonly contentSafety?: HarnessSafetyConfig;
  readonly outputSafetyMaxRegenerations?: number;
  readonly outputSafetyRetryDelay?: () => Promise<void>;
  /** Builds the per-Turn offline wait for content reviews; see `ReviewOfflineWait`. */
  readonly reviewOfflineWait?: (turn: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly signal?: AbortSignal;
  }) => ReviewOfflineWait;
  readonly metricsClient?: PiTurnRunnerOptions['metricsClient'];
  readonly logger?: PiTurnRunnerLogger;
  /** Display ids of assistant messages; absent keeps Pi's default allocator. */
  readonly messageIdAllocator?: PiMessageIdAllocator;
  readonly contextUsage?: LocalContextUsageCapabilities;
  readonly onLLMRequestFailure?: PiLLMRequestFailureHook;
  readonly observeLLMRequest?: PiLLMRequestObserver;
  readonly evalReporterFactory?: LocalEvalReporterFactoryPort;
  /**
   * Starts the Host's local Computer Use evidence capture for a Turn that can
   * call computer_* tools. The Host decides consent and storage from trusted
   * configuration only, never from messages or tool arguments; `undefined`
   * means no capture. A rejection fails the Turn (strict capture).
   */
  readonly beginComputerUseCapture?: (context: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly model: Pick<LLMModelConfig['model'], 'id' | 'provider' | 'api'>;
    readonly toolNames: readonly string[];
  }) => ComputerUseCaptureSession | undefined | Promise<ComputerUseCaptureSession | undefined>;
  /**
   * 开发期 LLM Context Inspector 的 per-turn recorder 工厂；缺省时 Pi 装配与
   * 注入前完全一致。
   */
  readonly llmCaptureFactory?: PiTurnRunnerOptions['llmCaptureFactory'];
  /**
   * 本轮有送审（输入或输出审核）等了 15 秒以上时调用，不管成功失败；一轮最多一次。
   * 后续输出送审在同一轮内恢复正常耗时（`< 15s`）且通过时，带 `cleared: true` 再通知一次。
   * 只用于界面提示，抛错不影响本轮。
   */
  readonly onSlowReview?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly cleared?: boolean;
  }) => void;
}

export interface LocalContextUsageCapabilities {
  isEnabled(): boolean;
  prepareAttempt(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly promptRanges: NonNullable<LocalRuntimeTurnRunnerInput['contextUsagePromptRanges']>;
    readonly requiresProviderAnchor: boolean;
    readonly llm: LLMModelConfig;
    readonly eventWriter: PiEventWriter;
  }): { readonly llm: LLMModelConfig; readonly eventWriter: PiEventWriter };
}

const OUTPUT_SAFETY_MAX_REGENERATIONS = 3;
/**
 * V2 production runner: direct Pi invocation plus local input/output safety policy.
 * 没给 `reviewContent`，或 `gatewayReviewEnabled` 在本轮开始时返回 `true`，本轮交给
 * `GatewayTurnRunner`，不走本地送审。
 */
export class LocalAgentTurnRunner implements LocalRuntimeTurnRunnerPort {
  private readonly piRunner: LocalPiTurnRunner;
  private readonly outputSafetyMaxRegenerations: number;
  private readonly dialogSafety: DialogSafetyReview;
  private readonly gateway: GatewayTurnRunner | undefined;

  constructor(private readonly options: LocalAgentTurnRunnerOptions) {
    this.piRunner = options.piRunner ?? new PiTurnRunner(buildLocalPiTurnRunnerOptions(options));
    this.dialogSafety = createDialogSafetyReview({
      ...options,
      reviewContent: options.reviewContent ?? noLocalReview,
    });
    this.outputSafetyMaxRegenerations =
      options.outputSafetyMaxRegenerations ?? OUTPUT_SAFETY_MAX_REGENERATIONS;
    this.gateway =
      options.reviewContent && !options.gatewayReviewEnabled
        ? undefined
        : new GatewayTurnRunner({
            piRunner: this.piRunner,
            maxRegenerations: this.outputSafetyMaxRegenerations,
            ...(options.reviewOutput ? { reviewOutput: options.reviewOutput } : {}),
            ...(options.contentSafety ? { contentSafety: options.contentSafety } : {}),
            ...(options.logger ? { logger: options.logger } : {}),
            ...(options.metricsClient ? { metricsClient: options.metricsClient } : {}),
            prepareContextUsageAttempt: (input, llm, eventWriter) =>
              this.prepareContextUsageAttempt(input, llm, eventWriter),
          });
  }

  runTurn(rawInput: LocalRuntimeTurnRunnerInput): Promise<LocalAgentTurnRunnerResult> {
    const useGateway = Boolean(this.gateway && this.reviewsInGateway());
    const historyHasComputerUse = useGateway && hasComputerUseHistory(rawInput.history);
    const historyHolder: { history?: LocalRuntimeTurnRunnerInput['history'] } | undefined =
      useGateway && rawInput.history ? { history: rawInput.history } : undefined;
    const input =
      useGateway && rawInput.history !== undefined ? { ...rawInput, history: undefined } : rawInput;
    return this.executeRunTurn(input, useGateway, historyHasComputerUse, historyHolder);
  }

  private async executeRunTurn(
    input: LocalRuntimeTurnRunnerInput,
    useGateway: boolean,
    historyHasComputerUse: boolean,
    historyHolder?: { history?: LocalRuntimeTurnRunnerInput['history'] },
  ): Promise<LocalAgentTurnRunnerResult> {
    const isUserTurn =
      input.reviewUserInput !== undefined &&
      (input.caller === undefined || input.caller === 'chat' || input.caller === 'channel_feishu');
    const observation = { regenerations: 0 };
    try {
      const capture = this.beginComputerUseCapture(input, historyHasComputerUse);
      const observedInput = withHostSkillContractContext(input);
      return await runWithLocalEvalReporter(
        this.options.evalReporterFactory,
        {
          ...observedInput,
          computerUseCapture: capture ? await capture : undefined,
          historyHasComputerUse,
        },
        (reportedInput) => this.runTurnCore(reportedInput, observation, useGateway, historyHolder),
        this.options.logger,
      );
    } finally {
      if (historyHolder) delete historyHolder.history;
      if (isUserTurn) this.recordRegenerations(input, observation.regenerations);
      // A PTC Turn ends with one `ptc turn summary` line; no-op on other Turns.
      input.toolContext?.ptcObserver?.finishTurn();
      await closeSideEventRouter(input.sideEventRouter, input, this.options.logger);
    }
  }

  private beginComputerUseCapture(
    input: LocalRuntimeTurnRunnerInput,
    historyHasComputerUse = false,
  ): ReturnType<NonNullable<LocalAgentTurnRunnerOptions['beginComputerUseCapture']>> {
    const toolNames = callableTurnToolNames(input.tools);
    if (
      input.signal?.aborted ||
      (!toolNames.some((name) => name.startsWith('computer_')) &&
        !historyHasComputerUse &&
        !hasComputerUseHistory(input.history))
    ) {
      return undefined;
    }
    return this.options.beginComputerUseCapture?.({
      sessionId: input.sessionId,
      turnId: input.turnId,
      model: {
        id: input.llm.model.id,
        provider: input.llm.model.provider,
        api: input.llm.model.api,
      },
      toolNames,
    });
  }

  /** 本轮是否交给网关审核；没有本地送审端口时只能走网关，开关读不出来时按本地送审处理。 */
  private reviewsInGateway(): boolean {
    if (!this.options.reviewContent) return true;
    try {
      return this.options.gatewayReviewEnabled?.() === true;
    } catch {
      return false;
    }
  }

  private async runTurnCore(
    input: LocalRuntimeTurnRunnerInput,
    observation: { regenerations: number },
    useGateway: boolean,
    historyHolder?: { history?: LocalRuntimeTurnRunnerInput['history'] },
  ): Promise<LocalAgentTurnRunnerResult> {
    if (useGateway && this.gateway) {
      return this.gateway.runTurnCore(input, observation, historyHolder);
    }
    const baseToolContext = requireToolContext(input);
    const observedLlm = withLlmResponseIdentifierLogging(input.llm, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      logger: this.options.logger,
    });
    const state = this.createRunState(input);
    const toolContext = withTurnEventReporter(baseToolContext, state);
    if (input.signal?.aborted) {
      await appendCancelledTurn(input, state);
      return buildRunnerResult(input, state);
    }
    await this.runAttempts({ input, toolContext, observedLlm, state, observation });
    const inputRejected = await waitForInputReview(state.inputReview, input.signal);
    if (input.signal?.aborted) return buildRunnerResult(input, state);
    if (input.deferInputReviewResolution === true && shouldReportInputReviewResolution(input)) {
      input.onInputReviewResolved?.(state.inputTitleRejected);
    }
    await this.settleInputReview(input, state, inputRejected);
    return buildRunnerResult(input, state);
  }

  private recordRegenerations(input: LocalRuntimeTurnRunnerInput, regenerations: number): void {
    try {
      this.options.metricsClient?.histogram(
        'output_safety_regenerations_per_user_turn',
        regenerations,
        {
          provider: String(input.llm.model.provider),
          model: String(input.llm.model.id),
          caller: input.caller ?? 'unknown',
        },
      );
    } catch {
      // Metrics must not change or mask the product-path outcome.
    }
  }

  private createRunState(input: LocalRuntimeTurnRunnerInput): MutableRunnerState {
    const state = createMutableRunnerState(input);
    state.inputReview = this.reviewInput(
      input,
      (rejected, variant, safetyReviewUnknown, result) => {
        state.inputRejected = rejected;
        state.inputTitleRejected = result ? dialogReviewBlocks(result) : rejected;
        state.retractionVariant = variant;
        state.inputSafetyReviewUnknown ||= safetyReviewUnknown;
        applyInputCorrection(state, result);
        if (rejected) {
          state.retractionSource = 'input-review';
        }
        if (rejected || state.inputCorrectionPending) state.activeWriter?.block();
      },
      (slow) => {
        state.slowNetworkRead = slow;
      },
      () => this.notifySlowReview(input, state),
    );
    return state;
  }

  /** 本轮第一次出现慢送审时通知一次；通知只用于展示，出错也不能影响本轮。 */
  private notifySlowReview(input: LocalRuntimeTurnRunnerInput, state: MutableRunnerState): void {
    if (state.slowReviewNotified) return;
    state.slowReviewNotified = true;
    state.slowReviewActive = true;
    try {
      this.options.onSlowReview?.({ sessionId: input.sessionId, turnId: input.turnId });
    } catch {
      // 慢送审提示只是展示用，不能改变本轮结果。
    }
  }

  /** 本轮曾提示过慢送审、后续输出送审恢复正常速度并通过时，通知界面清除提示。 */
  private clearSlowReview(input: LocalRuntimeTurnRunnerInput, state: MutableRunnerState): void {
    if (!state.slowReviewActive || state.inputRejected || state.inputCorrectionPending) return;
    state.slowReviewActive = false;
    try {
      this.options.onSlowReview?.({
        sessionId: input.sessionId,
        turnId: input.turnId,
        cleared: true,
      });
    } catch {
      // 慢送审提示只是展示用，不能改变本轮结果。
    }
  }

  private async runAttempts(scope: {
    readonly input: LocalRuntimeTurnRunnerInput;
    readonly toolContext: LocalRuntimeTurnToolContext;
    readonly observedLlm: LLMModelConfig;
    readonly state: MutableRunnerState;
    readonly observation: { regenerations: number };
  }): Promise<void> {
    const { input, toolContext, observedLlm, state, observation } = scope;
    let regenerationCount = 0;
    let attemptIndex = 0;
    while (regenerationCount <= this.outputSafetyMaxRegenerations) {
      const safetyAbort = new AbortController();
      // Listeners this attempt puts on the Turn signal (its Pi run and review waits); taken down
      // once the attempt settled, so an input rejection during its drain and settle still aborts it.
      const attemptSignals: (() => void)[] = [];
      const safetyWriter = this.createSafetyWriter(input, state, {
        safetyAbort,
        attemptIndex,
        attemptSignals,
      });
      try {
        state.activeWriter = safetyWriter;
        // Side events raised outside Pi join this attempt's queue so safety
        // buffering cannot deliver them ahead of an older buffered event.
        await input.sideEventRouter?.attach(safetyWriter);
        if (state.inputRejected) safetyWriter.block();
        state.finalAttemptEventStart = input.eventWriter.events.length;
        await this.runPiAttemptAndDrain({
          input,
          toolContext,
          observedLlm,
          state,
          safetyAbort,
          safetyWriter,
          regenerationCount,
          attemptIndex,
          attemptSignals,
        });
        await waitForInputReview(state.inputReview, input.signal);
        const decision = await this.settleAttempt({
          input,
          state,
          safetyWriter,
          regenerationCount,
          attemptIndex,
        });
        input.sideEventRouter?.detach(safetyWriter);
        if (decision === 'break') return;
        attemptIndex += 1;
        if (decision === 'continue') {
          regenerationCount += 1;
          observation.regenerations += 1;
        }
      } finally {
        releaseAll(attemptSignals);
      }
    }
  }

  /** Runs the Pi attempt and drains its writer; a delivery failure joins an attempt failure. */
  private async runPiAttemptAndDrain(scope: PiAttemptScope): Promise<void> {
    try {
      await this.runPiAttempt(scope);
    } catch (attemptFailure) {
      try {
        await scope.safetyWriter.drain();
      } catch (deliveryFailure) {
        throw new AggregateError(
          [attemptFailure, deliveryFailure],
          'Pi attempt and event delivery failed.',
        );
      }
      throw attemptFailure;
    }
    await scope.safetyWriter.drain();
  }

  private createSafetyWriter(
    input: LocalRuntimeTurnRunnerInput,
    state: MutableRunnerState,
    attempt: {
      readonly safetyAbort: AbortController;
      readonly attemptIndex: number;
      readonly attemptSignals: (() => void)[];
    },
  ): LocalOutputSafetyEventWriter {
    const { safetyAbort, attemptIndex, attemptSignals } = attempt;
    return new LocalOutputSafetyEventWriter(
      state.visibleText.watch(gateTerminalOnInputReview(input, state)),
      {
        sessionId: input.sessionId,
        turnId: input.turnId,
        ...(input.streamUnreviewedOutput === true && input.contentReviewRequired === false
          ? { reviewRequired: false, checkText: async () => ({ pass: true as const }) }
          : {
              checkText:
                input.contentReviewRequired === false
                  ? async () => ({ pass: true as const })
                  : this.dialogSafety.review,
            }),
        localErrorMaxRetries: this.dialogSafety.maxRetries,
        onReviewUnavailable: this.dialogSafety.unavailable,
        onBlocked: () => safetyAbort.abort(state.inputRejected ? 'input_safety' : 'output_safety'),
        onSlowReview: () => this.notifySlowReview(input, state),
        onSlowReviewCleared: () => this.clearSlowReview(input, state),
        ...(this.options.outputSafetyRetryDelay
          ? { retryDelay: this.options.outputSafetyRetryDelay }
          : {}),
        ...(this.options.metricsClient ? { metricsClient: this.options.metricsClient } : {}),
        ...(input.contentReviewRequired === true ? { authErrorVariant: 'auth' as const } : {}),
        ...(input.persistApprovedPartialOnNetworkStop === false
          ? { persistApprovedPartialOnNetworkStop: false }
          : {}),
        ptcEnabled: input.ptcTools !== undefined || readPtcChildTools(input.tools) !== undefined,
        ...this.reviewOfflineWaitOption(input, attemptSignals, safetyAbort.signal),
        ...(input.signal ? { signal: input.signal } : {}),
        ...firstChunkTiming(input, attemptIndex),
      },
    );
  }

  /** The wait's listeners on the Turn signal go into `releases`; the caller takes them down when its reviews are over. */
  private reviewOfflineWaitOption(
    input: LocalRuntimeTurnRunnerInput,
    releases: (() => void)[],
    safetySignal?: AbortSignal,
  ): {
    readonly offlineWait?: ReviewOfflineWait;
  } {
    const create = this.options.reviewOfflineWait;
    // A host lease (model access, BYOK keys) bounds the model call without an
    // offline wait; its reviews do not wait either, or they would hold a failed
    // Turn open for hours.
    if (!create || input.llm.callLifecycle) return {};
    const signal = combineAbortSignals(input.signal, safetySignal);
    releases.push(signal.release);
    return {
      offlineWait: create({
        sessionId: input.sessionId,
        turnId: input.turnId,
        signal: signal.signal,
      }),
    };
  }

  private async runPiAttempt(scope: PiAttemptScope): Promise<void> {
    const { input, toolContext, observedLlm, state, safetyAbort, safetyWriter, regenerationCount } =
      scope;
    const systemPrompt = systemPromptForAttempt(
      input.systemPrompt,
      regenerationCount,
      state.pendingRevisionInstruction ?? input.outputRevisionInstruction,
      state.pendingRevisionInstruction !== undefined,
    );
    state.pendingRevisionInstruction = undefined;
    observeLlmAttempt(input, scope.attemptIndex, systemPrompt);
    // send_to_user becomes plain assistant text before output review, so the rewritten
    // text is still reviewed. Side events on state.activeWriter never carry it.
    const displayWriter: PiEventWriter = hasSendToUserTool(input.tools)
      ? new SendToUserDisplayProjectionWriter(safetyWriter, input.replyOrigin)
      : safetyWriter;
    const contextUsageAttempt = this.prepareContextUsageAttempt(input, observedLlm, displayWriter);
    const ptcTools = input.ptcTools ?? readPtcChildTools(input.tools);
    const direct = directPtcChildCallWiring(
      input,
      ptcTools,
      toolContext,
      this.options.metricsClient,
    );
    const deferred = ptcTools ? undefined : deferredToolDirectCallWiring(input.tools);
    const resolveMissingTool = chainedResolveMissingTool(
      direct.toolConfig.resolveMissingTool,
      deferred?.resolveMissingTool,
    );
    const signal = combineAbortSignals(input.signal, safetyAbort.signal);
    scope.attemptSignals.push(signal.release);
    await this.piRunner.runTurn({
      ...toPiRunTurnInput(input),
      ...direct.input,
      ...firstAttemptOnly(
        scope.attemptIndex,
        input.turnTiming ? { turnTiming: input.turnTiming } : {},
      ),
      ...state.visibleText.runInput(),
      llm: contextUsageAttempt?.llm ?? observedLlm,
      systemPrompt,
      eventWriter: contextUsageAttempt?.eventWriter ?? displayWriter,
      signal: signal.signal,
      captureToolTiming: getRuntimeBuildEnv() !== 'prod',
      eventIdGenerator: state.eventIdGenerator,
      runtimeSeqGenerator: state.runtimeSeqGenerator,
      toolConfig: {
        tools: input.tools ?? [],
        ...direct.toolConfig,
        ...deferred,
        resolveMissingTool,
        missingToolMessage: (toolName) =>
          missingTurnToolMessage(toolName, ptcTools, toolContext.coordination),
        disableBuiltinToolFallback: input.disableBuiltinToolFallback ?? true,
        context: toolContext,
      },
    });
  }

  private prepareContextUsageAttempt(
    input: LocalRuntimeTurnRunnerInput,
    llm: LLMModelConfig,
    eventWriter: PiEventWriter,
  ): ReturnType<LocalContextUsageCapabilities['prepareAttempt']> | undefined {
    const capability = this.options.contextUsage;
    if (
      !capability ||
      input.contextUsagePromptRanges === undefined ||
      input.toolContext?.channelContext
    ) {
      return undefined;
    }
    try {
      if (!capability.isEnabled()) return undefined;
      return capability.prepareAttempt({
        sessionId: input.sessionId,
        turnId: input.turnId,
        promptRanges: input.contextUsagePromptRanges,
        requiresProviderAnchor: input.contextUsageRequiresProviderAnchor === true,
        llm,
        eventWriter,
      });
    } catch {
      // Context Usage is diagnostic decoration and cannot change the owning Turn.
      return undefined;
    }
  }

  private async settleAttempt(scope: {
    readonly input: LocalRuntimeTurnRunnerInput;
    readonly state: MutableRunnerState;
    readonly safetyWriter: LocalOutputSafetyEventWriter;
    readonly regenerationCount: number;
    readonly attemptIndex: number;
  }): Promise<'break' | 'continue' | 'retry-input'> {
    const { input, state, safetyWriter, regenerationCount, attemptIndex } = scope;
    if (input.signal?.aborted) {
      await appendCancelledTurn(input, state);
      return 'break';
    }
    if (await this.settlePtcSafetyStop(input, state, safetyWriter)) return 'break';
    if (state.inputRejected) return 'break';
    const inputCorrection = await settleInputCorrection(
      input,
      state,
      safetyWriter,
      attemptIndex + 1,
    );
    if (inputCorrection) return inputCorrection;
    if (safetyWriter.networkStopped) {
      await settleNetworkStop(input, state, safetyWriter, this.options.logger);
      return 'break';
    }
    if (!safetyWriter.blocked) {
      state.approvedPartial = safetyWriter.getApprovedPartial();
      return 'break';
    }
    if (safetyWriter.immediateBlock || regenerationCount >= this.outputSafetyMaxRegenerations) {
      await settleOutputRetraction(input, state);
      return 'break';
    }
    state.pendingRevisionInstruction = safetyWriter.guidePrompt;
    await recallAttempt(input, safetyWriter, attemptIndex + 1);
    return 'continue';
  }

  private async settlePtcSafetyStop(
    input: LocalRuntimeTurnRunnerInput,
    state: MutableRunnerState,
    writer: LocalOutputSafetyEventWriter,
  ): Promise<boolean> {
    if (!writer.hasPtcChildCalls() || !requiresSafetyStop(state, writer)) return false;
    const inputSafetyStopped = state.inputRejected || state.inputCorrectionPending;
    state.ptcSafetyStopped = true;
    state.inputCorrectionPending = false;
    if (writer.networkStopped) await settleNetworkStop(input, state, writer, this.options.logger);
    else if (!state.inputRejected) {
      await settleOutputRetraction(input, state);
      if (inputSafetyStopped) state.retractionSource = 'input-review';
    }
    return true;
  }

  private async settleInputReview(
    input: LocalRuntimeTurnRunnerInput,
    state: MutableRunnerState,
    inputRejected: boolean,
  ): Promise<void> {
    if (!inputRejected || state.retracted) return;
    state.retracted = true;
    state.retractionVariant ??= 'content';
    await appendSyntheticCompleted(input, `local-input-retracted-${input.turnId}-status`);
  }

  private async reviewInput(
    input: LocalRuntimeTurnRunnerInput,
    ...observers: InputReviewObservers
  ): Promise<boolean> {
    if (input.signal?.aborted) return false;
    if (input.contentReviewRequired === false) {
      reportInputReviewResolution(input, false);
      return false;
    }
    if (
      input.inputSafetyDigest &&
      isInputSafetyDecisionFor(input.inputSafetyDecision, input.inputSafetyDigest)
    ) {
      observers[0](false, undefined, input.inputSafetyDecision.outcome === 'degraded');
      reportInputReviewResolution(input, false);
      return false;
    }
    const reviewText = input.reviewUserInput;
    if (!reviewText?.trim()) return false;
    const reviewSignals: (() => void)[] = [];
    try {
      return await this.reviewInputWith(input, reviewText, reviewSignals, observers);
    } finally {
      releaseAll(reviewSignals);
    }
  }

  private reviewInputWith(
    input: LocalRuntimeTurnRunnerInput,
    reviewText: string,
    reviewSignals: (() => void)[],
    [observe, observeNetworkFailure, observeSlowReview]: InputReviewObservers,
  ): Promise<boolean> {
    return reviewInputText(
      // The shared module reports the resolution with `reviewBlocks`; a dialog input review
      // fails closed, so this runner reports it itself once the verdict is in.
      { ...input, deferInputReviewResolution: true },
      reviewText,
      {
        // The dialog review port: policy timeout, stage gate and safety metrics.
        reviewContent: this.dialogSafety.review,
        ...this.reviewOfflineWaitOption(input, reviewSignals),
      },
      (rejected, variant, safetyReviewUnknown, result) => {
        // A review that gave no verdict is counted as unavailable and blocks.
        if (result) countInputUnavailable(this.dialogSafety, result);
        else this.dialogSafety.unavailable(300);
        // A review that threw has no errorKind to reclassify: the shared module already
        // called it a transport failure, and reclassifying it from `undefined` would
        // turn that network stop into a content retraction. Only a returned verdict is
        // reclassified, because the shared module reads an `api_error` as content while
        // a dialog input review retracts on it like a network failure.
        const dialogVariant = result
          ? inputReviewVariant(rejected, result.errorKind, input.contentReviewRequired === true)
          : variant;
        observe(rejected, dialogVariant ?? variant, safetyReviewUnknown, result);
        reportInputReviewResolution(input, result ? dialogReviewBlocks(result) : true);
      },
      observeNetworkFailure,
      observeSlowReview,
    );
  }
}

/**
 * A turn is measured from its acceptance once: a regenerated or corrected
 * attempt carries neither the preparation marks nor the first-chunk timing.
 */
function firstAttemptOnly<T extends object>(
  attemptIndex: number,
  fields: T,
): T | Record<string, never> {
  return attemptIndex === 0 ? fields : {};
}

/** The caller label of `output_safety_first_chunk_ms`, on the turn's first attempt only. */
function firstChunkTiming(input: LocalRuntimeTurnRunnerInput, attemptIndex: number) {
  return firstAttemptOnly(attemptIndex, { firstChunkCaller: input.caller ?? ('unknown' as const) });
}

function requiresSafetyStop(
  state: MutableRunnerState,
  writer: LocalOutputSafetyEventWriter,
): boolean {
  return (
    state.inputRejected || state.inputCorrectionPending || writer.blocked || writer.networkStopped
  );
}

/** 输入审核不重试：没有判定结果就在这里计一次最终不可用。 */
function countInputUnavailable(dialogSafety: DialogSafetyReview, result: SafetyCheckResult): void {
  if (dialogReviewUnavailable(result)) dialogSafety.unavailable(300);
}

function shouldReportInputReviewResolution(input: LocalRuntimeTurnRunnerInput): boolean {
  if (!input.onInputReviewResolved) return false;
  if (input.contentReviewRequired === false) return true;
  if (
    input.inputSafetyDigest &&
    isInputSafetyDecisionFor(input.inputSafetyDecision, input.inputSafetyDigest)
  ) {
    return true;
  }
  return Boolean(input.reviewUserInput?.trim());
}

/** 网关模式没有本地送审端口，`runTurnCore` 在送审之前就转去网关路径；走到这里说明分流出了错。 */
const noLocalReview: ContentSafetyReviewPort = async () => {
  throw new Error('LocalAgentTurnRunner has no local content review port in gateway mode.');
};

/** 只把 Pi runner 需要的进程级能力交给具体实现。 */
function buildLocalPiTurnRunnerOptions(
  options: Pick<
    LocalAgentTurnRunnerOptions,
    | 'metricsClient'
    | 'logger'
    | 'onLLMRequestFailure'
    | 'observeLLMRequest'
    | 'llmCaptureFactory'
    | 'messageIdAllocator'
  >,
): PiTurnRunnerOptions {
  return {
    registryMetrics: true,
    ...(options.messageIdAllocator ? { messageIdAllocator: options.messageIdAllocator } : {}),
    ...(options.metricsClient ? { metricsClient: options.metricsClient } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.onLLMRequestFailure ? { onLLMRequestFailure: options.onLLMRequestFailure } : {}),
    ...(options.observeLLMRequest ? { observeLLMRequest: options.observeLLMRequest } : {}),
    ...(options.llmCaptureFactory ? { llmCaptureFactory: options.llmCaptureFactory } : {}),
  };
}

interface MutableRunnerState {
  inputRejected: boolean;
  inputTitleRejected: boolean;
  inputCorrectionPending: boolean;
  replacementText?: string;
  pendingRevisionInstruction?: string;
  inputReview: Promise<boolean>;
  activeWriter?: LocalOutputSafetyEventWriter;
  retracted: boolean;
  networkStopped: boolean;
  /** 导致 `network` 停止或撤回的那次送审等了 15 秒以上。 */
  slowNetworkRead: boolean;
  /** 本轮已经通知过慢送审，之后不再重复通知。 */
  slowReviewNotified: boolean;
  /** 本轮慢送审提示当前是否处于激活态，后续送审恢复正常耗时后可清除一次。 */
  slowReviewActive: boolean;
  inputSafetyReviewUnknown: boolean;
  ptcSafetyStopped: boolean;
  approvedPartial?: LocalRuntimeTurnRunnerResult['approvedPartial'];
  retractionVariant?: LocalRuntimeTurnRunnerResult['retractionVariant'];
  retractionSource?: 'input-review' | 'output-review';
  finalAttemptEventStart: number;
  /** The Turn's first visible text, watched across its attempts. */
  readonly visibleText: TurnVisibleTextWatch;
  readonly eventIdGenerator: NonNullable<LocalRuntimeTurnRunnerInput['eventIdGenerator']>;
  readonly runtimeSeqGenerator: NonNullable<LocalRuntimeTurnRunnerInput['runtimeSeqGenerator']>;
}

function createMutableRunnerState(input: LocalRuntimeTurnRunnerInput): MutableRunnerState {
  let eventIdentitySequence = 0;
  let runtimeSequence = 0;
  return {
    inputRejected: false,
    inputTitleRejected: false,
    inputCorrectionPending: false,
    inputReview: Promise.resolve(false),
    retracted: false,
    networkStopped: false,
    slowNetworkRead: false,
    slowReviewNotified: false,
    slowReviewActive: false,
    inputSafetyReviewUnknown: false,
    ptcSafetyStopped: false,
    finalAttemptEventStart: input.eventWriter.events.length,
    visibleText: new TurnVisibleTextWatch(input.turnTiming !== undefined),
    eventIdGenerator:
      input.eventIdGenerator ??
      ((kind: string) => `evt_${input.turnId}_${kind}_${++eventIdentitySequence}`),
    runtimeSeqGenerator: input.runtimeSeqGenerator ?? (() => ++runtimeSequence),
  };
}

function applyInputCorrection(state: MutableRunnerState, result?: SafetyCheckResult): void {
  const disposition = result ? inputReviewDisposition(result) : undefined;
  if (disposition?.kind === 'replace') {
    state.replacementText = disposition.replacement;
    state.inputCorrectionPending = state.activeWriter !== undefined;
  } else if (disposition?.kind === 'proceed' && disposition.guidance) {
    state.pendingRevisionInstruction = disposition.guidance;
    state.inputCorrectionPending = state.activeWriter !== undefined;
  }
}

function gateTerminalOnInputReview(
  input: LocalRuntimeTurnRunnerInput,
  state: MutableRunnerState,
): PiEventWriter {
  const suppressTerminal = async (): Promise<boolean> =>
    (await waitForInputReview(state.inputReview, input.signal)) ||
    state.inputCorrectionPending ||
    input.signal?.aborted === true;
  return {
    pushRuntime: async (event) => {
      if (isTerminalStatus(event) && (await suppressTerminal())) return;
      await input.eventWriter.pushRuntime(event);
    },
    appendEvents: async (events) => {
      if (!events.some(isTerminalStatus)) {
        await input.eventWriter.appendEvents(events);
        return;
      }
      const accepted = (await suppressTerminal())
        ? events.filter((event) => !isTerminalStatus(event))
        : events;
      if (accepted.length > 0) await input.eventWriter.appendEvents(accepted);
    },
  };
}

async function waitForInputReview(
  review: Promise<boolean>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!signal) return review;
  if (signal.aborted) return false;
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<boolean>((resolve) => {
    onAbort = () => resolve(false);
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([review, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function settleInputCorrection(
  input: LocalRuntimeTurnRunnerInput,
  state: MutableRunnerState,
  safetyWriter: LocalOutputSafetyEventWriter,
  attempt: number,
): Promise<'break' | 'retry-input' | undefined> {
  if (!state.inputCorrectionPending) return undefined;
  // An input guide cannot override a final output Block.
  if (!state.replacementText && safetyWriter.immediateBlock) {
    return undefined;
  }
  await recallAttempt(input, safetyWriter, attempt);
  state.inputCorrectionPending = false;
  if (input.signal?.aborted) {
    await appendCancelledTurn(input, state);
    return 'break';
  }
  if (!state.replacementText) return 'retry-input';
  if (!(await appendSafetyReplacement(input, state.replacementText, state))) {
    await appendCancelledTurn(input, state);
  }
  return 'break';
}

async function settleNetworkStop(
  input: LocalRuntimeTurnRunnerInput,
  state: MutableRunnerState,
  safetyWriter: LocalOutputSafetyEventWriter,
  logger?: PiTurnRunnerLogger,
): Promise<void> {
  if (safetyWriter.terminalFailed) return;
  logger?.warn?.(
    {
      sessionId: input.sessionId,
      turnId: input.turnId,
      reviewOutcome: safetyWriter.reviewStopVariant === 'auth' ? 'auth_error' : 'unavailable',
      outputSuppressed: true,
      terminalStatus: 'completed',
    },
    '[content-safety] output review stopped turn',
  );
  state.networkStopped = true;
  state.retractionVariant = safetyWriter.reviewStopVariant;
  state.slowNetworkRead = safetyWriter.slowNetworkRead;
  state.approvedPartial = safetyWriter.getApprovedPartial();
  await appendSyntheticCompleted(input, `local-output-network-stopped-${input.turnId}-status`);
}

async function settleOutputRetraction(
  input: LocalRuntimeTurnRunnerInput,
  state: MutableRunnerState,
): Promise<void> {
  state.retracted = true;
  state.retractionVariant = 'content';
  state.retractionSource = 'output-review';
  await appendSyntheticCompleted(input, `local-output-retracted-${input.turnId}-status`);
}

function systemPromptForAttempt(
  systemPrompt: string,
  regenerationCount: number,
  outputRevisionInstruction = DEFAULT_OUTPUT_REVISION_INSTRUCTION,
  hasInputInstruction = false,
): string {
  return regenerationCount > 0 || hasInputInstruction
    ? `${systemPrompt}\n\n${outputRevisionInstruction}`
    : systemPrompt;
}

function observeLlmAttempt(
  input: LocalRuntimeTurnRunnerInput,
  attemptIndex: number,
  systemPrompt: string,
): void {
  try {
    input.onLlmAttempt?.({ attemptIndex, systemPrompt });
  } catch {
    // Debug observers are best effort and cannot change the owning Turn.
  }
}

function inputReviewVariant(
  rejected: boolean,
  errorKind: 'rejected' | 'api_error' | 'local_error' | 'auth_error' | undefined,
  authVariantEnabled: boolean,
): 'content' | 'network' | 'auth' | undefined {
  if (!rejected) return undefined;
  if (errorKind === 'auth_error') return authVariantEnabled ? 'auth' : 'network';
  return errorKind === 'local_error' || errorKind === 'api_error' ? 'network' : 'content';
}

function buildRunnerResult(
  input: LocalRuntimeTurnRunnerInput,
  state: MutableRunnerState,
): LocalAgentTurnRunnerResult {
  const events = input.eventWriter.events;
  const outcome = deriveLocalTurnRuntimeOutcome(events);
  const reconcile = deriveReconcile(state, outcome.status);
  const safetyWithdrawal = classifyTurnSafetyWithdrawal(state);
  const hasRetractionVariant = (state.retracted || state.networkStopped) && state.retractionVariant;
  return {
    events,
    retracted: state.retracted,
    networkStopped: state.networkStopped,
    outcome,
    ...(reconcile ? { reconcile } : {}),
    ...(safetyWithdrawal ? { safetyWithdrawal } : {}),
    ...(hasRetractionVariant ? { retractionVariant: state.retractionVariant } : {}),
    ...(state.approvedPartial ? { approvedPartial: state.approvedPartial } : {}),
    ...(state.finalAttemptEventStart > 0
      ? { timingEventsStartIndex: state.finalAttemptEventStart }
      : {}),
  };
}

function deriveReconcile(
  state: MutableRunnerState,
  status: LocalAgentTurnRunnerResult['outcome']['status'],
): LocalRuntimeTurnRunnerResult['reconcile'] {
  if (state.ptcSafetyStopped) return { kind: 'safety-reconcile', approvedContent: '' };
  if (state.retracted) {
    const variant = state.retractionVariant ?? 'content';
    return {
      kind: 'output-recall',
      source: state.retractionSource ?? 'output-review',
      variant,
      ...(variant === 'network' && state.slowNetworkRead ? { slowNetworkRead: true as const } : {}),
    };
  }
  if (state.networkStopped) {
    return {
      kind: 'network-reconcile',
      approvedContent: state.approvedPartial?.content,
      ...(state.slowNetworkRead ? { slowNetworkRead: true as const } : {}),
    };
  }
  if (status === 'aborted') {
    return { kind: 'abort-reconcile', approvedContent: state.approvedPartial?.content };
  }
  return undefined;
}

interface PiAttemptScope {
  readonly input: LocalRuntimeTurnRunnerInput;
  readonly toolContext: LocalRuntimeTurnToolContext;
  readonly observedLlm: LLMModelConfig;
  readonly state: MutableRunnerState;
  readonly safetyAbort: AbortController;
  readonly safetyWriter: LocalOutputSafetyEventWriter;
  readonly regenerationCount: number;
  readonly attemptIndex: number;
  /** Takes the attempt signal's listeners; the caller releases them once the attempt settled. */
  readonly attemptSignals: (() => void)[];
}

function releaseAll(releases: (() => void)[]): void {
  for (const release of releases.splice(0)) release();
}
