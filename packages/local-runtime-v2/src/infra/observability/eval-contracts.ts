import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { EvalMetaInfo } from '@mavis/shared/eval-meta-info';
import type { CollectionObservation } from '@mavis/shared/collection-policy';
import type { MetricsClient } from '../logging/metrics.js';

export interface LocalEvalReporterContext {
  readonly sessionId: string;
  readonly workspaceDir: string;
  readonly sessionFields?: LocalEvalSessionFields;
}

/** Optional SessionRecord facts carried only with local eval step batches. */
export interface LocalEvalSessionFields {
  readonly agentName?: string;
  readonly sessionKind?: string;
  readonly sessionType?: string;
  readonly parentSessionId?: string | null;
  readonly sessionOrigin?: string;
  readonly sessionCreatedAtMs?: number;
  readonly isDefaultWorkspace?: boolean;
  readonly sessionPurpose?: string;
}

export interface LocalEvalTurnStart {
  readonly turnId: string;
  readonly userMessage: string;
  readonly model?: unknown;
  readonly apiKey?: string;
}

export interface LocalEvalSnapshotInput {
  readonly turnId: string;
  readonly phase: string;
  readonly messages: readonly AgentMessage[];
  readonly systemPrompt?: string;
  readonly promptMetadata?: Readonly<Record<string, unknown>>;
  readonly model?: unknown;
  readonly thinkingLevel?: string;
  readonly tools?: readonly LocalEvalSnapshotTool[];
}

interface LocalEvalSnapshotTool {
  readonly name: string;
  readonly description?: string;
  readonly schema?: unknown;
}

export interface LocalEvalToolCallInput {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly args: unknown;
}

export interface LocalEvalToolResultInput {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly result: unknown;
  readonly isError: boolean;
  readonly durationMs?: number;
}

export interface LocalEvalAssistantMessageInput {
  readonly content: string;
  readonly model?: unknown;
  readonly stopReason?: string;
  readonly errorMessage?: string;
}

export interface LocalEvalUsageInput {
  readonly usage: unknown;
  readonly model?: unknown;
}

/** Versioned, non-message runtime observation projected into an eval Lifecycle step. */
export interface LocalEvalRuntimeEventInput {
  readonly eventType: string;
  readonly payload: unknown;
  /** Defaults to immediate to preserve existing Goal observations. */
  readonly delivery?: 'batched' | 'immediate';
  readonly isError?: boolean;
  /** Explicit origin permits reporting after the Turn/reporter has been released. */
  readonly origin?: { readonly turnId: string; readonly toolCallId?: string };
}

export type LocalEvalRuntimeEventDelivery =
  | 'queued'
  | 'buffered'
  | 'skipped_disabled'
  | 'skipped_no_token';

export interface LocalEvalTurnFinish {
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly error?: string;
  /**
   * Only with `aborted`: what ended the Turn — the reason its abort signal carried, or a
   * cause read from its output (`retracted`, `network_stopped`, `reply_withdrawn`).
   */
  readonly abortSource?: string;
  /** Only with `aborted`: who asked for the stop, when the caller named itself. */
  readonly abortInitiator?: string;
}

export interface LocalEvalReporterLike {
  beginTurn(input: LocalEvalTurnStart): void;
  reportSnapshot(input: LocalEvalSnapshotInput): void;
  /**
   * Seq a snapshot of this call would have taken, for a managed call that
   * biz-gateway records instead of a snapshot; `undefined` without an active Turn.
   */
  reserveCallSeq?(): number | undefined;
  reportLifecycle(event: string, details?: Readonly<Record<string, unknown>>): void;
  reportToolCall(input: LocalEvalToolCallInput): void;
  reportToolResult(input: LocalEvalToolResultInput): void;
  reportAssistantMessage(input: LocalEvalAssistantMessageInput): void;
  reportUsage(input: LocalEvalUsageInput): void;
  reportRuntimeEvent?(input: LocalEvalRuntimeEventInput): void;
  finishTurn(input: LocalEvalTurnFinish): void;
}

/**
 * One Session Clio wire step.
 *
 * `payloadJson` is a pre-serialized `EvalClioPayload` carried verbatim: the
 * producer's durable outbox owns the exact bytes, so a retry after a restart
 * resends a byte-identical record and the server treats it as an idempotent
 * replay rather than a conflicting rewrite.
 */
export interface LocalClioStep {
  readonly seq: number;
  readonly stepType: 6 | 7 | 8;
  readonly clientProducedTs: number;
  readonly payloadJson: string;
}

/** @internal */
export interface LocalClioReportSessionMetadata {
  readonly agentName?: string;
  readonly sessionKind?: string;
  readonly sessionType?: string;
  readonly parentTrajectoryId?: string;
  readonly sessionOrigin?: string;
  readonly sessionCreatedAtMs?: number;
  readonly isDefaultWorkspace?: boolean;
  readonly sessionPurpose?: string;
}

export interface LocalClioReportInput {
  readonly trajectoryId: string;
  readonly captureOrigin: number;
  readonly sessionId: string;
  readonly steps: readonly LocalClioStep[];
  readonly sessionMetadata?: LocalClioReportSessionMetadata;
}

export type LocalClioReportOutcome =
  | { readonly status: 'reported' }
  | { readonly status: 'skipped'; readonly reason: 'disabled' | 'not-ready' | 'no-token' }
  | {
      readonly status: 'failed';
      readonly retryable: boolean;
      /**
       * The server answered and refused these exact bytes, so resending them will be refused
       * again. Only such a failure spends a record's delivery budget: a transport error, a
       * timeout, a rate limit, an auth failure or a server-side error leaves the record queued.
       */
      readonly serverRejected: boolean;
      /** Short, greppable: `http:400`, `business:1002`, `transport:...`. */
      readonly reason: string;
      /** HTTP status the server answered with; absent when the request never got a response. */
      readonly httpStatus?: number;
      /** The server's own words, sanitized and truncated; empty when it said nothing. */
      readonly responseBody?: string;
    };

/**
 * Session Clio upload capability, configured independently of raw Eval capture.
 *
 * Raw Eval is sampled diagnostic traffic that may be dropped; Session Clio is a
 * durable QA record set, so it must not inherit the Eval enable flag or its
 * fail-open drop behaviour.
 */
interface LocalClioCaptureOptions {
  /**
   * 静态开关，或一个每次调用都重新求值的 getter。
   *
   * 宿主把构建级 Session Clio 开关与 `config.yaml` 的 `dataContribution.enabled`
   * 合成一个 getter 传进来：用户在设置面板改完「数据用于优化体验」开关后，
   * 采集与上传链路下一次求值即可看到新值，无需重启运行时进程。
   */
  readonly enabled: boolean | (() => boolean);
  /** False until the desktop owner has delivered endpoint and auth capabilities. */
  readonly isReady?: () => boolean;
  /**
   * Per-request timeout for durable Session Clio uploads. Separate from raw
   * Eval's `requestTimeoutMs` (3.5s in Desktop) so multi-hundred-KB QA records
   * do not perpetually abort on constrained uplinks.
   */
  readonly requestTimeoutMs?: number;
}

export interface LocalEvalReporterFactoryOptions {
  /**
   * 静态开关，或一个每次调用都重新求值的 getter。
   *
   * 传 getter 时，宿主把 `config.yaml` 的 `dataContribution.enabled` 直接接过来，
   * 用户在设置面板里改完开关即刻生效，无需重启运行时进程。
   */
  readonly enabled: boolean | (() => boolean);
  readonly endpoint: string;
  /** Defaults to the sibling `/eval/snapshot/report` gateway route. */
  readonly snapshotEndpoint?: string;
  readonly getAccessToken: () => string | undefined;
  /**
   * The signed-in account (user id, else email) and the sign-in it came from, unchanged
   * across token refreshes. A queued step batch is sent only while the same account is
   * signed in; what this cannot tell, the access token decides.
   */
  readonly getAccountIdentity?: () =>
    | { readonly account?: string; readonly loginEpoch?: string }
    | undefined;
  readonly getMetaInfo?: (
    workspaceDir: string,
    onObservation?: (event: CollectionObservation) => void,
  ) => Promise<EvalMetaInfo>;
  readonly metricsClient?: Pick<MetricsClient, 'counter' | 'histogram'>;
  readonly maxStepFieldBytes?: number;
  readonly maxSnapshotBytes?: number;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly requestTimeoutMs?: number;
  /** Session Clio upload config; absent means Session Clio never uploads. */
  readonly clio?: LocalClioCaptureOptions;
}

export interface LocalEvalReporterFactoryLike {
  getReporter(context: LocalEvalReporterContext): LocalEvalReporterLike;
  releaseReporter(sessionId: string): void;
  canReport(): boolean;
  reportRuntimeEvent?(
    sessionId: string,
    input: LocalEvalRuntimeEventInput,
  ): LocalEvalRuntimeEventDelivery;
  /** Session Clio capture switch; independent of raw Eval and of the access token. */
  isClioCaptureEnabled?(): boolean;
  canReportClio?(): boolean;
  reportClioSteps?(input: LocalClioReportInput): Promise<LocalClioReportOutcome>;
  flush(timeoutMs?: number): Promise<void>;
}

type LocalEvalStepType =
  | 'message'
  | 'tool_call'
  | 'tool_result'
  | 'session_lifecycle'
  | 'usage'
  | 'runtime_event';

export interface EvalStep {
  stepType: LocalEvalStepType;
  role: string;
  content: string;
  stepIndex: number;
  toolName?: string;
  toolCallId?: string;
  argsJson?: string;
  resultJson?: string;
  isError?: boolean;
  durationMs?: number;
  usageJson?: string;
  rawJson?: string;
  /** Turn the step belongs to; empty when it belongs to none. Sent as `turn_id`. */
  turnId: string;
  clientProducedTs: number;
}

export interface EvalReportRequest {
  readonly kind: 'steps' | 'snapshot';
  readonly body: string;
  /** Local-only batch attribution; never added to the HTTP payload. */
  readonly containsMetaInfo?: boolean;
  /** Local-only: the steps in the batch, counted when its upload is lost. */
  readonly stepCount?: number;
}

export interface ReportEvalStepsResponse {
  readonly error?: unknown;
  readonly base_resp?: {
    readonly status_code?: unknown;
    readonly status_msg?: unknown;
  };
}

export interface ReporterStepInput {
  stepType: LocalEvalStepType;
  role: string;
  content: string;
  toolName?: string;
  toolCallId?: string;
  argsJson?: string;
  resultJson?: string;
  isError?: boolean;
  durationMs?: number;
  usageJson?: string;
  rawJson?: string;
  /** Overrides the reporter's active Turn, e.g. a runtime event's `origin.turnId`. */
  turnId?: string;
}
