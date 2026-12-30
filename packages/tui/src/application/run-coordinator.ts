import {
  ACCOUNT_ON_HOLD_EXEC_ERROR_CODE,
  ACCOUNT_ON_HOLD_MESSAGE,
  isAccountOnHoldPlatformErrorCode,
} from '../account-hold.js';
import { BUNNY_TUI_AGENT_NAME } from '../product-context.js';
import type { CliSendMessageReq } from '@mavis/local-runtime-v2/cli-service';
import {
  isAbandonedStreamClosingMessage,
  isTurnLifecycleMessageKind,
} from '@mavis/shared/turn-message-kind';

import type { TuiTransportAttachment } from '../types/invocation.js';
import {
  tuiAutomationDiagnosticSinkConfigured,
  writeTuiAutomationDiagnostic,
} from './automation-diagnostics.js';
import { TuiFailure } from '../failure.js';
import type {
  TuiConfigurationPort,
  TuiConversationPort,
  TuiClientIntent,
  TuiInspectionPort,
  TuiSession,
  TuiPausedQueueSendIntent,
  TuiInteractionPort,
} from '../runtime/port.js';
import type { TuiStreamEvent } from '../runtime/stream-events.js';
import { resolveTurnModelFacts } from './turn-execution-facts.js';
import type {
  TuiTurnRunError,
  TuiTurnRunOutcome,
  TuiTurnRunStatus,
  TuiTurnResponseUsage,
} from './turn-run-outcome.js';
import {
  isTurnCompactionMessage,
  responseUsageFromMessage,
  sumResponseUsage,
  upsertResponseUsage,
} from './response-usage.js';
import {
  hasQuestionnaireToolResult,
  pendingQuestionnaireForTurn,
} from './pending-questionnaire.js';
import { TuiAdvisorCallLedger } from './advisor-calls.js';

export type TuiRunRuntime = TuiConversationPort &
  Partial<Pick<TuiInteractionPort, 'getPendingQuestionnaire'>> &
  Partial<Pick<TuiInspectionPort, 'getSessionUsage'>> &
  Partial<Pick<TuiConfigurationPort, 'listModels'>>;

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface TuiRunRequest {
  turnId: string;
  session: Promise<TuiSession>;
  content: string;
  displayContent?: string;
  workspace: string;
  version: string;
  attachments?: readonly TuiTransportAttachment[];
  clientIntent?: TuiClientIntent;
  reviewRequest?: { readonly scope: 'local_changes' };
  onQueuePaused?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<TuiPausedQueueSendIntent | 'cancel'>;
  model?: {
    providerId: string;
    modelId: string;
    variant?: string;
    /** Per-Turn reasoning strength. Runtime does not persist it on the Session. */
    thinking?: { effort?: string };
  };
  outputSchema?: Readonly<Record<string, unknown>>;
  executionDiagnostics?: boolean;
  /**
   * Opt-in for non-human automation/ACP entry points to forward `MCODE_EXECUTION_DEADLINE_AT_MS`
   * when `policy.timeoutMs` is unset; ordinary interactive TUI turns omit it.
   */
  allowAmbientExecutionDeadline?: boolean;
  policy?: {
    timeoutMs?: number;
    maxSteps?: number;
    requireAnswer?: boolean;
  };
}

export type TuiRunStatus = TuiTurnRunStatus;

export interface TuiRunResult {
  turnId: string;
  session?: TuiSession;
  status: TuiRunStatus;
  outcome: TuiTurnRunOutcome;
  error?: string;
  /**
   * Settles after every observer call for this run has finished. Present only
   * when `releaseObserverOnStop` is enabled, because the run may then return
   * before a blocked observer completes.
   */
  observations?: Promise<void>;
}

export type TuiRunObserver = (event: TuiStreamEvent) => void | Promise<void>;
export type TuiRunOutcomeObserver = (outcome: TuiTurnRunOutcome) => void | Promise<void>;

interface ActiveRun {
  turnId: string;
  controller: AbortController;
  settled: Promise<void>;
  resolveSettled: () => void;
  sessionId?: string;
  stopReason?: 'user_stop' | 'timeout' | 'limit';
  abortPromise?: Promise<boolean>;
}

interface RetiringRun {
  turnId: string;
  settlement: Promise<boolean>;
}

export interface TuiRunCoordinatorOptions {
  onAnswerSelection?: (event: Readonly<Record<string, unknown>>) => void;
  cancellationSettlementTimeoutMs?: number;
  nowMs?: () => number;
  /**
   * Stop waiting for the observer once the run is stopping (timeout, limit or
   * abort). Observer calls still run in event order in the background. Headless
   * Exec enables this because a stdout reader that stops reading must not keep
   * a stopped run from settling.
   */
  releaseObserverOnStop?: boolean;
}

export const DEFAULT_CANCELLATION_SETTLEMENT_TIMEOUT_MS = 1_000;

export class TuiRunCoordinator {
  private activeRun?: ActiveRun;
  private retiringRun?: RetiringRun;
  private readonly nowMs: () => number;
  private readonly reportedIgnoredAmbientDeadlines = new Set<string>();

  constructor(
    private readonly runtime: TuiRunRuntime,
    private readonly options: TuiRunCoordinatorOptions = {},
  ) {
    this.nowMs = options.nowMs ?? Date.now;
  }

  activeTurnId(): string | undefined {
    return this.activeRun?.turnId;
  }

  /**
   * Releases local ownership without aborting the Runtime Turn. The detached
   * stream continues to drain in the background, while another Session can
   * start its own independently tracked Turn.
   */
  detachActiveRun(turnId?: string): boolean {
    const activeRun = this.activeRun;
    if (!activeRun || (turnId !== undefined && activeRun.turnId !== turnId)) return false;
    this.activeRun = undefined;
    return true;
  }

  retiringTurnId(): string | undefined {
    return this.retiringRun?.turnId;
  }

  retirement(): Promise<boolean> | undefined {
    return this.retiringRun?.settlement;
  }

  private async *sendWithQueueRecovery(
    request: TuiRunRequest,
    session: TuiSession,
    signal: AbortSignal,
    executionDeadlineAtMs?: number,
    hasHardTimeout = false,
  ): AsyncGenerator<TuiStreamEvent> {
    const input = toSendMessageRequest(request, session, executionDeadlineAtMs);
    let accepted = false;
    try {
      for await (const event of this.runtime.sendMessage(input, signal)) {
        accepted = true;
        yield event;
      }
    } catch (error) {
      if (
        accepted ||
        hasHardTimeout ||
        !(error instanceof TuiFailure) ||
        error.code !== 'local_session_queue_paused' ||
        !request.onQueuePaused ||
        signal.aborted
      )
        throw error;
      const intent = await request.onQueuePaused(session.sessionId, signal);
      signal.throwIfAborted();
      if (intent === 'cancel')
        throw new TuiFailure('cancelled', 'The draft was kept.', {
          code: 'PAUSED_QUEUE_SEND_CANCELLED',
        });
      // A paused admission has not created a Turn. Reuse this submission's
      // identity and attachments; never retry once any stream frame arrived.
      yield* this.runtime.sendMessage(input, signal, {
        pausedQueueAction: intent === 'paused-queue-clear' ? 'clear' : 'keep',
      });
    }
  }

  async execute(
    request: TuiRunRequest,
    observe: TuiRunObserver = () => undefined,
    onAccepted?: () => void,
    onOutcome?: TuiRunOutcomeObserver,
  ): Promise<TuiRunResult> {
    if (this.activeRun) throw new Error('A run is already active.');
    if (this.retiringRun) throw new Error('The previous run is still stopping.');

    const activeRun = createActiveRun(request.turnId);
    this.activeRun = activeRun;
    const startedAtMs = this.nowMs();
    let timeout: TimeoutChunks | undefined;
    let session: TuiSession | undefined;
    let accepted = false;
    let status: TuiTurnRunStatus = 'succeeded';
    let answer: string | null = null;
    let assistantDraft = '';
    let failure: TuiTurnRunError | undefined;
    let completedAssistantSteps = 0;
    const advisorCalls = new TuiAdvisorCallLedger();
    const usageResponses: TuiTurnResponseUsage[] = [];
    let usageIncomplete = false;
    let questionnaireRequested = false;
    const releaseObserverOnStop = this.options.releaseObserverOnStop === true;
    let observations: Promise<void> = Promise.resolve();
    const observeEvent = (event: TuiStreamEvent): Promise<void> => {
      if (!releaseObserverOnStop) return observeBestEffort(observe, event);
      // Chain observer calls so output order never depends on whether we wait.
      observations = observations.then(() => observeBestEffort(observe, event));
      return untilSettledOrAborted(observations, activeRun.controller.signal);
    };

    try {
      session = await waitForSession(request.session, activeRun.controller.signal);
      if (!session) {
        throw (
          activeRun.controller.signal.reason ?? new Error('Turn cancelled before Session setup.')
        );
      }
      activeRun.sessionId = session.sessionId;
      const hasHardTimeout = request.policy?.timeoutMs !== undefined;
      let executionDeadlineAtMs: number | undefined;
      if (request.policy?.timeoutMs !== undefined) {
        executionDeadlineAtMs = this.nowMs() + request.policy.timeoutMs;
        timeout = scheduleTimeoutChunks(() => {
          void this.stopActive(activeRun, 'timeout').catch(() => undefined);
        }, request.policy.timeoutMs);
      } else if (request.allowAmbientExecutionDeadline === true || request.policy !== undefined) {
        // Scoped to automation/ACP runs (`allowAmbientExecutionDeadline` or `request.policy`;
        // both are omitted on ordinary human interactive TUI submissions): announce a fixed
        // absolute wall-clock deadline so multi-turn automation shares one anchor without
        // resetting per turn or disabling paused-queue recovery.
        executionDeadlineAtMs = resolveAmbientExecutionDeadlineAtMs({
          nowMs: this.nowMs(),
          sessionId: session.sessionId,
          turnId: request.turnId,
          reportedIgnoredKeys: this.reportedIgnoredAmbientDeadlines,
        });
      }

      const source = this.sendWithQueueRecovery(
        request,
        session,
        activeRun.controller.signal,
        executionDeadlineAtMs,
        hasHardTimeout,
      )[Symbol.asyncIterator]();
      try {
        while (true) {
          const next = await source.next();
          if (next.done) break;
          const event = next.value;
          questionnaireRequested ||= hasQuestionnaireToolResult(event, request.turnId);
          if (!accepted) {
            accepted = true;
            onAccepted?.();
          }
          const continuation = continuationFromEvent(event);
          if (continuation) {
            status = 'awaiting-user-continuation';
            failure = continuation;
            await observeEvent(event);
            break;
          }
          if (
            isCompletedAssistantMessage(event) &&
            isTurnLifecycleMessageKind(event.message.kind)
          ) {
            // Lifecycle frames are runtime bookkeeping, not model responses: they
            // never consume a step or replace the answer. Compaction still spends
            // an auxiliary provider call whose usage is not exposed here; a proactive
            // advisor review reports its own, like an advisor call.
            usageIncomplete ||= isTurnCompactionMessage(event.message, request.turnId);
            advisorCalls.observe(event);
          } else if (
            isCompletedAssistantMessage(event) &&
            isAbandonedStreamClosingMessage(event.message)
          ) {
            // Closing frame of an abandoned mid-stream attempt before resend:
            // never consumes a step, marks usage incomplete, or retracts a reply.
            assistantDraft = '';
          } else if (isCompletedAssistantMessage(event)) {
            const responseUsage = responseUsageFromMessage(event.message, request.turnId);
            if (responseUsage) upsertResponseUsage(usageResponses, responseUsage);
            if (
              request.policy?.maxSteps !== undefined &&
              completedAssistantSteps >= request.policy.maxSteps
            ) {
              status = 'limit_exceeded';
              await this.stopActive(activeRun, 'limit');
              break;
            }
            completedAssistantSteps += 1;
            advisorCalls.observe(event);
            // Automation-only forensics: an EMPTY_RESPONSE verdict is otherwise
            // indistinguishable from a Turn that genuinely produced no prose, because
            // the selected answer never leaves this process.
            if (request.policy?.requireAnswer === true && answerDiagnosticsEnabled()) {
              reportAnswerCandidate({
                step: completedAssistantSteps,
                messageId: event.message.id,
                eventTurnId: event.message.turnId,
                requestTurnId: request.turnId,
                kind: event.message.kind,
                contentChars: event.message.content?.length ?? 0,
                draftChars: assistantDraft.length,
                toolCalls: event.message.toolCalls?.length ?? 0,
                selectedChars: answer?.length ?? 0,
              });
            }
            // Bunny's display projection keeps only send_to_user deliveries as assistant
            // text, so text on a Bunny row that also calls other tools (a working_state
            // update, say) is a delivery made in parallel with them, not pre-tool prose.
            const parallelDelivery =
              event.message.toolCalls?.length && session.agentName === BUNNY_TUI_AGENT_NAME
                ? event.message.content?.trim()
                  ? event.message.content
                  : assistantDraft
                : '';
            if (event.message.toolCalls?.length && !parallelDelivery.trim()) {
              // Pre-tool prose is not the final answer, so this row never becomes one.
              // It must not discard an answer an earlier row already delivered either: a
              // Turn can end on a Tool Call (a `send_to_user` delivery is one), and clearing
              // the selected answer there made a delivered reply read as EMPTY_RESPONSE.
              if (session.agentName !== BUNNY_TUI_AGENT_NAME) answer = null;
              this.reportAnswerSelection({
                kind: 'answer_excluded',
                messageId: event.message.id,
                reason: 'tool_calls',
                retainedAnswer: answer !== null,
              });
              assistantDraft = '';
            } else {
              const completed = event.message.content?.trim()
                ? event.message.content
                : assistantDraft;
              // An empty completion carries no answer of its own, and it must not retract
              // one an earlier row already delivered. A Turn whose last frame settles with
              // no prose still answered earlier in the same Turn, and overwriting the
              // selection with null there turned a delivered reply into EMPTY_RESPONSE.
              if (completed.trim()) {
                const replacedAnswer = answer !== null;
                answer = completed;
                this.reportAnswerSelection({
                  kind: 'answer_selected',
                  messageId: event.message.id,
                  answerSource: event.message.content?.trim()
                    ? 'completed_message'
                    : 'completed_message_draft',
                  answerBytes: Buffer.byteLength(completed),
                  finishReason: event.message.finishReason,
                  replacedAnswer,
                });
              } else {
                if (session.agentName !== BUNNY_TUI_AGENT_NAME) answer = null;
                this.reportAnswerSelection({
                  kind: 'answer_excluded',
                  messageId: event.message.id,
                  reason: 'empty_completion',
                  retainedAnswer: answer !== null,
                });
              }
              assistantDraft = '';
            }
          } else if (isAssistantTextDelta(event)) {
            assistantDraft += event.content;
          } else if (isSingleReplyRewind(event)) {
            // 被撤回的这一条已经流出的文字不能当成答案；本轮接着跑，后面的回复照常计。
            assistantDraft = '';
          }
          const eventFailure = failureFromEvent(event);
          if (eventFailure) {
            status = eventFailure.status;
            failure = eventFailure.error;
          }
          await observeEvent(event);
        }
      } finally {
        await source.return?.(undefined);
      }
      if (assistantDraft.trim()) {
        this.reportAnswerSelection({
          kind: 'answer_selected',
          answerSource: 'trailing_draft',
          answerBytes: Buffer.byteLength(assistantDraft),
          replacedAnswer: answer !== null,
        });
        answer = assistantDraft;
      }
      // ask_user terminates the requesting Turn. Its durable pending request,
      // delivered on the global event bus, is a continuation rather than a result.
      if (
        status === 'succeeded' &&
        !activeRun.controller.signal.aborted &&
        (questionnaireRequested ||
          (await pendingQuestionnaireForTurn(
            this.runtime,
            session.sessionId,
            request.turnId,
            session.agentName,
            activeRun.controller.signal,
          )))
      ) {
        status = 'awaiting-user-continuation';
        answer = null;
        failure = questionnaireContinuationError();
      }
      if (request.policy?.requireAnswer === true && status === 'succeeded' && answer === null) {
        if (answerDiagnosticsEnabled())
          reportAnswerMissing({
            steps: completedAssistantSteps,
            draftChars: assistantDraft.length,
            sessionId: session.sessionId,
            turnId: request.turnId,
          });
        status = 'failed';
        failure = {
          category: 'runtime',
          code: 'EMPTY_RESPONSE',
          message: 'Runtime completed without a final assistant response.',
          retryable: true,
        };
      }
      status = statusFromStopReason(activeRun.stopReason, status);
    } catch (error) {
      if (activeRun.stopReason || activeRun.controller.signal.aborted) {
        status = statusFromStopReason(activeRun.stopReason, 'cancelled');
      } else {
        status = 'failed';
        failure = execError(error);
      }
    } finally {
      timeout?.clear();
      if (this.activeRun === activeRun) this.activeRun = undefined;
    }

    const { usage } = sumResponseUsage(usageResponses);
    const advisor = advisorCalls.summary();
    let outcome: TuiTurnRunOutcome = {
      sessionId: session?.sessionId ?? '',
      turnId: request.turnId,
      status,
      answer,
      ...(request.model ? { model: { ...request.model } } : {}),
      ...(usage ? { usage } : {}),
      ...(usageResponses.length ? { usageResponses } : {}),
      ...(usageIncomplete ? { usageIncomplete: true } : {}),
      ...(failure ? { error: failure } : {}),
      ...(advisor ? { advisor } : {}),
      durationMs: Math.max(0, this.nowMs() - startedAtMs),
    };
    if (session) {
      const requestedModel = request.model ?? sessionModelReference(session);
      if (requestedModel && canReadModelFacts(this.runtime)) {
        // Model facts only: the usage reconciliation history scan does not belong
        // in the interactive Turn path.
        const facts = await resolveTurnModelFacts(
          this.runtime,
          session.sessionId,
          request.turnId,
          outcome,
          requestedModel,
        );
        outcome = {
          ...outcome,
          ...(facts.requestedModel ? { requestedModel: facts.requestedModel } : {}),
          ...(facts.modelReplacement ? { modelReplacement: facts.modelReplacement } : {}),
        };
        if (facts.modelReplacement) {
          await observeEvent({
            type: 'generic',
            eventType: 'model_replacement',
            turnId: request.turnId,
            data: { ...facts.modelReplacement },
          });
        }
      }
    }
    if (onOutcome) {
      try {
        await onOutcome(outcome);
      } catch {
        status = 'failed';
        const deliveryFailure: TuiTurnRunError = {
          category: 'internal',
          code: 'AUTOMATION_RESULT_WRITE_FAILED',
          message: 'Could not publish the TUI automation result.',
          retryable: true,
        };
        failure = deliveryFailure;
        outcome = { ...outcome, status, error: deliveryFailure };
      }
    }
    // Resolve only after optional result delivery completes.
    activeRun.resolveSettled();
    return {
      turnId: request.turnId,
      ...(session ? { session } : {}),
      status,
      outcome,
      ...(failure?.message ? { error: failure.message } : {}),
      ...(releaseObserverOnStop ? { observations } : {}),
    };
  }

  async abort(): Promise<boolean> {
    const activeRun = this.activeRun;
    if (!activeRun) return false;
    activeRun.abortPromise ??= this.stopAndSettle(activeRun);
    return activeRun.abortPromise;
  }

  private reportAnswerSelection(event: Readonly<Record<string, unknown>>): void {
    try {
      this.options.onAnswerSelection?.(event);
    } catch {
      // Optional diagnostics must never alter execution or final-answer selection.
    }
  }

  private async stopAndSettle(activeRun: ActiveRun): Promise<boolean> {
    const requested = await this.stopActive(activeRun, 'user_stop');
    const settlement = activeRun.settled.then(() => requested);
    const bounded = await settleWithin(
      settlement,
      this.options.cancellationSettlementTimeoutMs ?? DEFAULT_CANCELLATION_SETTLEMENT_TIMEOUT_MS,
    );
    if (this.activeRun === activeRun) this.activeRun = undefined;
    if (bounded.settled) return bounded.value;
    const retiringRun: RetiringRun = { turnId: activeRun.turnId, settlement };
    retiringRun.settlement = settlement.finally(() => {
      if (this.retiringRun === retiringRun) this.retiringRun = undefined;
    });
    this.retiringRun = retiringRun;
    return requested;
  }

  private async stopActive(
    activeRun: ActiveRun,
    reason: NonNullable<ActiveRun['stopReason']>,
  ): Promise<boolean> {
    activeRun.stopReason ??= reason;
    const sessionId = activeRun.sessionId;
    const abortRequest = sessionId
      ? this.runtime
          .abortSession({
            id: sessionId,
            turnId: activeRun.turnId,
            reason: reason === 'limit' ? 'max_steps' : reason,
          })
          .catch(() => false)
      : Promise.resolve(true);
    activeRun.controller.abort(new Error(`Turn stopped: ${reason}`));
    return abortRequest;
  }
}

const MIN_PLAUSIBLE_EPOCH_DEADLINE_MS = 1_000_000_000_000;

function parsePositiveSafeIntegerEnv(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function resolveAmbientExecutionDeadlineAtMs(options: {
  readonly nowMs: number;
  readonly sessionId: string;
  readonly turnId: string;
  readonly reportedIgnoredKeys: Set<string>;
  readonly env?: NodeJS.ProcessEnv;
}): number | undefined {
  const env = options.env ?? process.env;
  const trimmed = env.MCODE_EXECUTION_DEADLINE_AT_MS?.trim();
  if (!trimmed) return undefined;
  const explicitDeadline = parsePositiveSafeIntegerEnv(trimmed);
  if (explicitDeadline === undefined) {
    const dedupeKey = `invalid:${trimmed}`;
    if (!options.reportedIgnoredKeys.has(dedupeKey)) {
      options.reportedIgnoredKeys.add(dedupeKey);
      writeTuiAutomationDiagnostic(
        `[mcode-tui] automation deadline: ignored invalid MCODE_EXECUTION_DEADLINE_AT_MS=${JSON.stringify(trimmed.slice(0, 64))} ` +
          `(expected positive safe integer Unix epoch ms; session=${options.sessionId}, turn=${options.turnId})`,
      );
    }
    return undefined;
  }
  if (explicitDeadline <= options.nowMs) {
    const dedupeKey = `expired:${trimmed}`;
    if (!options.reportedIgnoredKeys.has(dedupeKey)) {
      options.reportedIgnoredKeys.add(dedupeKey);
      const relativeHint =
        options.nowMs >= MIN_PLAUSIBLE_EPOCH_DEADLINE_MS &&
        explicitDeadline < MIN_PLAUSIBLE_EPOCH_DEADLINE_MS
          ? '; value looks like a relative duration in ms rather than an absolute Unix epoch ms timestamp'
          : '';
      writeTuiAutomationDiagnostic(
        `[mcode-tui] automation deadline: ignored expired MCODE_EXECUTION_DEADLINE_AT_MS=${explicitDeadline} ` +
          `(nowMs=${options.nowMs}${relativeHint}; session=${options.sessionId}, turn=${options.turnId})`,
      );
    }
    return undefined;
  }
  return explicitDeadline;
}

function toSendMessageRequest(
  request: TuiRunRequest,
  session: TuiSession,
  executionDeadlineAtMs?: number,
): CliSendMessageReq {
  return {
    id: session.sessionId,
    turnId: request.turnId,
    content: request.content,
    ...(request.displayContent !== undefined ? { displayContent: request.displayContent } : {}),
    ...(executionDeadlineAtMs !== undefined ? { executionDeadlineAtMs } : {}),
    ...(request.executionDiagnostics ? { executionDiagnostics: true } : {}),
    ...(request.clientIntent ? { clientIntent: request.clientIntent } : {}),
    ...(request.reviewRequest ? { reviewRequest: request.reviewRequest } : {}),
    ...(request.attachments?.length
      ? {
          attachments: request.attachments.map((attachment) => ({
            meta: {
              attachmentType: attachment.type,
              fileName: attachment.fileName,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
            },
            local: {
              ...(attachment.filePath ? { filePath: attachment.filePath } : {}),
              ...(attachment.assetId ? { assetId: attachment.assetId } : {}),
            },
          })),
        }
      : {}),
    ...(request.model ? { model: { ...request.model } } : {}),
    ...(request.outputSchema ? { outputSchema: request.outputSchema } : {}),
  };
}

/**
 * Automation answer forensics on stderr, which reaches the sandbox container log.
 * Written only under `policy.requireAnswer`, so interactive Turns stay silent.
 */
function reportAnswerCandidate(facts: {
  readonly step: number;
  readonly messageId: string | undefined;
  readonly eventTurnId: string | undefined;
  readonly requestTurnId: string;
  readonly kind: string | undefined;
  readonly contentChars: number;
  readonly draftChars: number;
  readonly toolCalls: number;
  readonly selectedChars: number;
}): void {
  writeAutomationDiagnostic(
    `answer candidate step=${facts.step} message=${facts.messageId ?? '-'} ` +
      `eventTurn=${facts.eventTurnId ?? '-'} requestTurn=${facts.requestTurnId} ` +
      `kind=${facts.kind ?? '-'} contentChars=${facts.contentChars} ` +
      `draftChars=${facts.draftChars} toolCalls=${facts.toolCalls} ` +
      `selectedChars=${facts.selectedChars}`,
  );
}

/** Why a Turn that Runtime reported as succeeded produced no selectable answer. */
function reportAnswerMissing(facts: {
  readonly steps: number;
  readonly draftChars: number;
  readonly sessionId: string;
  readonly turnId: string;
}): void {
  writeAutomationDiagnostic(
    `no answer selected after ${facts.steps} assistant step(s); ` +
      `trailingDraftChars=${facts.draftChars} session=${facts.sessionId} turn=${facts.turnId}`,
  );
}

function writeAutomationDiagnostic(detail: string): void {
  writeTuiAutomationDiagnostic(`[mcode-tui] automation result: ${detail}`);
}

/**
 * Answer-selection forensics are opt-in.
 *
 * `mcode exec` is a machine contract whose stderr must stay empty on success, and its
 * stderr is a pipe rather than a terminal, so the diagnostic writer's stderr fallback put
 * one `answer candidate …` line per assistant step into that contract. A harness that wants
 * these lines names a sink (`MCODE_TUI_DIAGNOSTIC_PATH`, or `MCODE_TUI_RESULT_PATH` to get
 * them in a sibling `.diagnostics.log`); without one, nothing is written.
 */
function answerDiagnosticsEnabled(): boolean {
  return tuiAutomationDiagnosticSinkConfigured();
}

function isCompletedAssistantMessage(
  event: TuiStreamEvent,
): event is Extract<TuiStreamEvent, { type: 'message' }> {
  return event.type === 'message' && event.message.role === 'assistant';
}

function isAssistantTextDelta(
  event: TuiStreamEvent,
): event is Extract<TuiStreamEvent, { type: 'delta' }> & { content: string } {
  return event.type === 'delta' && event.role === 'assistant' && typeof event.content === 'string';
}

function isQuestionnaireContinuation(event: TuiStreamEvent): boolean {
  return (
    event.type === 'generic' &&
    (event.eventType === 'questionnaire.ask' ||
      (event.eventType === 'runtime.action-required' && event.data.kind === 'questionnaire'))
  );
}

function continuationFromEvent(event: TuiStreamEvent): TuiTurnRunError | undefined {
  if (!isQuestionnaireContinuation(event)) return undefined;
  return questionnaireContinuationError();
}

/** 回合以平台封控错误码 40321 结束时，输出需求给 CLI 定的结构化错误。 */
function accountOnHoldError(errorCode: number | string | undefined): TuiTurnRunError | undefined {
  if (!isAccountOnHoldPlatformErrorCode(errorCode)) return undefined;
  return {
    category: 'runtime',
    code: ACCOUNT_ON_HOLD_EXEC_ERROR_CODE,
    message: ACCOUNT_ON_HOLD_MESSAGE,
    retryable: false,
  };
}

function questionnaireContinuationError(): TuiTurnRunError {
  return {
    category: 'runtime',
    code: 'QUESTIONNAIRE_REQUIRED',
    message: 'Questionnaire requires user input.',
    retryable: true,
  };
}

/**
 * Runtime 只撤回被打回的一条回复、本轮接着跑（帧的 data 里带 `messagesOnly: true`）。
 * 帧经通用投影后保留线上信封：`{ data: { messageIds, messagesOnly } }`。
 */
function isSingleReplyRewind(event: TuiStreamEvent): boolean {
  if (event.type !== 'generic' || event.eventType !== 'messages-rewound') return false;
  const envelope = event.data.data;
  return (
    typeof envelope === 'object' &&
    envelope !== null &&
    (envelope as Record<string, unknown>).messagesOnly === true
  );
}

function failureFromEvent(event: TuiStreamEvent):
  | {
      readonly status: TuiTurnRunStatus;
      readonly error?: TuiTurnRunError;
    }
  | undefined {
  // 只有整轮撤回才算被挡下；单条撤回后本轮会重发或软停，结果看后面的帧。
  if (
    event.type === 'generic' &&
    event.eventType === 'messages-rewound' &&
    !isSingleReplyRewind(event)
  ) {
    return { status: 'failed', error: contentReviewRewindError(event.data) };
  }
  if (event.type === 'error') {
    // 运行时把终止帧投影成 `type: 'error'`，封控的 40321 就挂在这个帧上；
    // 不认它就会把封控降级成「等连接恢复再重试」。
    return {
      status: 'failed',
      error: accountOnHoldError(event.errorCode) ?? {
        category: 'runtime',
        message: event.message,
        retryable: true,
      },
    };
  }
  if (event.type !== 'session-status') return undefined;
  if (event.status === 'error') {
    return {
      status: 'failed',
      error: accountOnHoldError(event.errorCode) ?? {
        category: 'runtime',
        message: event.message ?? 'Runtime turn failed.',
        retryable: true,
      },
    };
  }
  if (event.status === 'aborted' || event.status === 'interrupted') {
    return { status: 'cancelled' };
  }
  return undefined;
}

/** The rewind frame ({ data: { messageIds, variant } }) says why the Turn was withdrawn. */
function contentReviewRewindError(data: Record<string, unknown>): TuiTurnRunError {
  const variant = (data.data as { variant?: unknown } | undefined)?.variant;
  if (variant === 'network') {
    return {
      category: 'runtime',
      code: 'CONTENT_REVIEW_UNAVAILABLE',
      message: 'Content review did not return a usable result, so the response was withheld.',
      retryable: true,
    };
  }
  if (variant === 'auth') {
    return {
      category: 'runtime',
      code: 'CONTENT_REVIEW_AUTH_EXPIRED',
      message: 'Content review authentication expired. Sign in again, then retry.',
      retryable: true,
    };
  }
  return {
    category: 'runtime',
    code: 'CONTENT_REVIEW_BLOCKED',
    message: 'Content review blocked the request.',
    retryable: true,
  };
}

function execError(error: unknown): TuiTurnRunError {
  if (error instanceof TuiFailure) {
    const category =
      error.category === 'config' || error.category === 'internal' ? error.category : 'runtime';
    return {
      category,
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    };
  }
  if (error && typeof error === 'object') {
    const candidate = error as {
      readonly category?: unknown;
      readonly code?: unknown;
      readonly message?: unknown;
      readonly retryable?: unknown;
    };
    if (typeof candidate.message === 'string') {
      return {
        category:
          candidate.category === 'config' || candidate.category === 'internal'
            ? candidate.category
            : 'runtime',
        ...(typeof candidate.code === 'string' ? { code: candidate.code } : {}),
        message: candidate.message,
        ...(typeof candidate.retryable === 'boolean'
          ? { retryable: candidate.retryable }
          : { retryable: true }),
      };
    }
  }
  return {
    category: 'runtime',
    message: error instanceof Error ? error.message : String(error),
    retryable: true,
  };
}

function statusFromStopReason(
  reason: ActiveRun['stopReason'],
  fallback: TuiTurnRunStatus,
): TuiTurnRunStatus {
  if (reason === 'timeout') return 'timeout';
  if (reason === 'limit') return 'limit_exceeded';
  if (reason === 'user_stop') return 'cancelled';
  return fallback;
}

async function observeBestEffort(observe: TuiRunObserver, event: TuiStreamEvent): Promise<void> {
  try {
    await observe(event);
  } catch {
    // Display output cannot replace the Runtime-owned turn outcome.
  }
}

function untilSettledOrAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const release = () => {
      signal.removeEventListener('abort', release);
      resolve();
    };
    signal.addEventListener('abort', release, { once: true });
    void work.then(release, release);
  });
}

export function sessionModelReference(session: TuiSession): TuiTurnRunOutcome['model'] | undefined {
  return session.model?.providerId && session.model.modelId
    ? {
        providerId: session.model.providerId,
        modelId: session.model.modelId,
        ...(session.model.variant !== undefined ? { variant: session.model.variant } : {}),
      }
    : undefined;
}

function canReadModelFacts(runtime: TuiRunRuntime): runtime is TuiRunRuntime & {
  getSessionUsage: NonNullable<TuiInspectionPort['getSessionUsage']>;
  listModels: NonNullable<TuiConfigurationPort['listModels']>;
} {
  return typeof runtime.getSessionUsage === 'function' && typeof runtime.listModels === 'function';
}

function createActiveRun(turnId: string): ActiveRun {
  let resolveSettled: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  return { turnId, controller: new AbortController(), settled, resolveSettled };
}

async function waitForSession(
  session: Promise<TuiSession>,
  signal: AbortSignal,
): Promise<TuiSession | undefined> {
  if (signal.aborted) return undefined;
  return new Promise<TuiSession | undefined>((resolve, reject) => {
    const finish = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      finish();
      resolve(undefined);
    };
    signal.addEventListener('abort', abort, { once: true });
    session.then(
      (resolved) => {
        finish();
        resolve(resolved);
      },
      (error: unknown) => {
        finish();
        reject(error);
      },
    );
  });
}

type BoundedSettlement<T> = { settled: true; value: T } | { settled: false };

interface TimeoutChunks {
  clear(): void;
}

/** Node clamps setTimeout delays above 2^31 - 1 ms to 1 ms, so longer
 * timeouts are scheduled as consecutive bounded chunks that preserve the
 * requested total delay. */
function scheduleTimeoutChunks(onExpired: () => void, delayMs: number): TimeoutChunks {
  let remainingMs = delayMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleared = false;
  const scheduleNext = () => {
    if (cleared) return;
    if (remainingMs <= 0) {
      onExpired();
      return;
    }
    const chunkMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
    remainingMs -= chunkMs;
    timer = setTimeout(scheduleNext, chunkMs);
    timer.unref?.();
  };
  scheduleNext();
  return {
    clear() {
      cleared = true;
      if (timer) clearTimeout(timer);
    },
  };
}

async function settleWithin<T>(task: Promise<T>, timeoutMs: number): Promise<BoundedSettlement<T>> {
  if (timeoutMs <= 0) return { settled: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race<BoundedSettlement<T>>([
    task.then((value) => ({ settled: true as const, value })),
    new Promise<BoundedSettlement<T>>((resolve) => {
      timer = setTimeout(() => resolve({ settled: false }), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return result;
}
