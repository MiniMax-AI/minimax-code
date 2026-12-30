import type { ContentSafetyReviewPort } from '@mavis/shared/local-runtime-safety';
import type {
  LLMRetryOptions,
  PiLLMRequestFailureHook,
  PiLLMRequestObserver,
  RunTurnInput,
  RunTurnResult,
  TurnEventReporter,
} from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { IRuntimeEvent } from '@mavis/protocol';
import type {
  ContextUsageDebugMeasurement,
  PromptRange,
  RemoteTokenCounter,
  TurnSafetyWithdrawal,
} from '@mavis/harness';

import type { MetricsClient } from '../../../infra/logging/metrics.js';
import type {
  LocalEvalReporterFactoryLike,
  LocalEvalSessionFields,
} from '../../../infra/observability/eval-contracts.js';
import type { DesktopErrorReporter } from '../../../infra/error-reporting/index.js';
import type { LocalEventWriter } from '../../../infra/events/sink.js';
import type { LocalRuntimeAuthContext } from '../../model-system/index.js';
import type { LocalRuntimeProjectionFrame } from '../../../infra/events/projection.js';
import type { LocalRuntimeRoutingContext } from '../../../infra/config/routing-headers.js';

export interface LocalToolContext {
  sessionId: string;
  turnId: string;
  readonly reporter?: TurnEventReporter;
}

export interface LocalTurnRunner {
  /** PiTurnRunner 返回本轮的网关打回结果；这个旧 host 不读它。 */
  runTurn<TCtx extends LocalToolContext = LocalToolContext>(
    input: RunTurnInput<TCtx>,
  ): Promise<RunTurnResult | void>;
}

export interface LocalRuntimeHostOptions {
  /** Retired runner borrows a reviewer; never constructs another transport owner. */
  reviewContent?: ContentSafetyReviewPort;
  /** Explicit protocol opt-in; omitted uses the existing V1 content endpoint. */
  safetyApiVersion?: 'v1' | 'v2';
  piRunner?: LocalTurnRunner;
  outputSafetyMaxRegenerations?: number;
  authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  outputSafetyRetryDelay?: () => Promise<void>;
  metricsClient?: MetricsClient;
  fetchImpl?: typeof fetch;
  /** 由进程组合层共享的桌面错误上报器。 */
  errorReporter?: DesktopErrorReporter;
  /** 同一进程内 v1 与 v2 runner 共用的失败回调。 */
  llmRequestFailureHook?: PiLLMRequestFailureHook;
  /** Host-owned observer for each physical LLM request lifecycle. */
  observeLLMRequest?: PiLLMRequestObserver;
  /** Optional fail-open eval_step reporter wired by packaged Electron builds. */
  evalReporterFactory?: LocalEvalReporterFactoryLike;
  contextUsageCalibrationCounter?: RemoteTokenCounter;
  contextUsageProviderDiagnosticCounter?: RemoteTokenCounter;
}

export type LocalRuntimeTurnInput<TCtx extends LocalToolContext = LocalToolContext> = Omit<
  RunTurnInput<TCtx>,
  'eventWriter' | 'toolConfig' | 'llmRetry'
> & {
  eventWriter?: LocalEventWriter;
  /** Optional V2 SessionRecord projection; old hosts intentionally leave it absent. */
  evalSessionFields?: LocalEvalSessionFields;
  tools?: readonly RuntimeTool[];
  disableBuiltinToolFallback?: boolean;
  toolContext?: TCtx;
  rewindPiHistory?: () => Promise<void>;
  onOutputRecall?: () => void | Promise<void>;
  reviewUserInput?: string;
  onInputReviewResolved?: (rejected: boolean) => void;
  persistApprovedPartialOnNetworkStop?: boolean;
  onLlmRetry?: LLMRetryOptions['observer'];
  contextUsagePromptRanges?: readonly PromptRange[];
  /** BYOK snapshots fail closed unless the terminal Provider reports input usage and window. */
  contextUsageRequiresProviderAnchor?: boolean;
  onContextUsageDebug?: (measurement: ContextUsageDebugMeasurement) => void;
};

export type LocalRuntimeRetractionVariant = 'content' | 'network' | 'auth';

export interface LocalRuntimeTurnOutput {
  events: readonly IRuntimeEvent[];
  frames: readonly LocalRuntimeProjectionFrame[];
  eventWriter: LocalEventWriter;
  retracted: boolean;
  networkStopped: boolean;
  safetyWithdrawal?: TurnSafetyWithdrawal;
  approvedPartial?: { thinking: string; content: string; msgId: string | undefined };
  retractionVariant?: LocalRuntimeRetractionVariant;
  timingEventsStartIndex?: number;
}
