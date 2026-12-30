import type { MultimodalAttachmentCapabilities } from '@mavis/agent-tools';
import type {
  LocalAskUserBeginResult,
  LocalAskUserSyncOutcome,
  LocalAskUserV2BeginResult,
} from '@mavis/agent-tools/ask-user';
import type { LocalRuntimeTurnToolContext, UserQuestionHost } from '@mavis/harness';
import type {
  AskQuestionStep,
  AskQuestionnaireReplyPayload,
  AskUserToolInput,
} from '@mavis/shared/questionnaire';

import { settleInBackground } from '../../infra/async/settle.js';
import { LocalQuestionnaireError } from '../../infra/legacy-db/questionnaire-errors.js';
import { logger } from '../../infra/logging/logger.js';
import type {
  QuestionnaireSyncWaitOutcome,
  QuestionnaireSyncWaitRegistry,
} from '../../infra/legacy-db/questionnaire-sync-wait-registry.js';
import {
  decideQuestionnaireResponseMode,
  type QuestionnaireResponseModeDecision,
} from './response-mode/response-mode-policy.js';
import { buildSyncWaitInput, publishQuestionnaireState } from './response-mode/v2-state.js';
import { markV2Injected } from './response-mode/v2-answer-delivery.js';
import { buildQuestionnaireImageResult } from './response-mode/context-image-result.js';
import {
  resolveQuestionnaireAnswers,
  serializeQuestionnaireResponseMessage,
} from '@mavis/shared/questionnaire-response';
import {
  LocalQuestionnaireService,
  type BeginQuestionnaireInput,
  type BeginQuestionnaireResult,
  type LocalQuestionnaireServiceDeps,
} from './orchestration/service.js';

/** The tool-context fields a questionnaire reads. */
type AskUserToolContext = Pick<
  LocalRuntimeTurnToolContext,
  | 'sessionId'
  | 'turnId'
  | 'toolCallId'
  | 'agentName'
  | 'channelContext'
  | 'askUserPlanActive'
  | 'askUserMiniAppSession'
> & { readonly parentAgentConfig?: LocalRuntimeTurnToolContext['parentAgentConfig'] };

/** A sync question between `begin` and `await`. */
interface PendingSyncAnswer {
  readonly toolCtx: AskUserToolContext;
  readonly result: BeginQuestionnaireResult;
  readonly autoSelectAt: number | undefined;
  readonly finishBrowserHandoff?: () => Promise<void>;
}

/**
 * The Desktop question port the harness builds ask_user and
 * request_feature_enable from. A sync question is created in `begin`; `await`
 * then waits for it without a time limit and always releases it.
 */
export function createLocalUserQuestionHost(
  ctx: LocalQuestionnaireServiceDeps | undefined,
): UserQuestionHost | undefined {
  if (!ctx || ctx.configGetter().askUser?.enabled === false) return undefined;
  // Keyed by the handle `begin` returned; the harness passes the same object to `await`.
  const pending = new WeakMap<LocalAskUserV2BeginResult, PendingSyncAnswer>();
  return {
    begin: async (toolCtx, toolInput, signal) =>
      beginLocalAskUserQuestionnaire({ ctx, pending }, toolCtx, toolInput, signal),
    await: async (handle, signal) => {
      const sync = pending.get(handle);
      if (!sync) throw new Error(`ask_user ${handle.requestId} has no sync wait to await`);
      pending.delete(handle);
      return awaitSyncAnswer(ctx, sync, signal);
    },
  };
}

async function beginLocalAskUserQuestionnaire(
  host: {
    readonly ctx: LocalQuestionnaireServiceDeps;
    readonly pending: WeakMap<LocalAskUserV2BeginResult, PendingSyncAnswer>;
  },
  toolCtx: AskUserToolContext,
  toolInput: AskUserToolInput,
  signal?: AbortSignal,
): Promise<LocalAskUserBeginResult> {
  const { ctx } = host;
  if (signal?.aborted) throw new Error('Operation aborted');
  const mode = toolInput.mode ?? 'questionnaire';
  if (mode === 'questionnaire' && (await hasPendingUserSteering(ctx, toolCtx.sessionId))) {
    // Decision v3: suppress before any record or event exists so the UI has
    // nothing to render and no dangling questionnaire can wedge the session.
    // Consent prompts (feature-enable) and owned modes are never suppressed.
    return { suppressed: true, reason: 'user-steering-pending' };
  }
  const policy = await decideQuestionnaireResponseMode(ctx, {
    sessionId: toolCtx.sessionId,
    agentName: toolCtx.agentName,
    toolInput,
    fromMiniAppSession: toolCtx.askUserMiniAppSession === true,
    planActive: toolCtx.askUserPlanActive === true,
  });
  const decision = applyBrowserHandoffPolicy(toolInput, policy);
  const { result, ...lifecycle } = await startQuestionnaire(ctx, toolCtx, toolInput, decision);
  const base = {
    requestId: result.requestId,
    schemaVersion: result.schemaVersion,
    stepCount: result.stepCount,
  };
  if (!decision.v2) return base;
  const v2: LocalAskUserV2BeginResult = {
    ...base,
    responseMode: decision.responseMode,
    policyOverridden: decision.policyOverridden,
  };
  if (decision.responseMode === 'async') {
    // Async: the questionnaire is shown and the Turn continues right away.
    logger.info(
      { requestId: result.requestId, sessionId: toolCtx.sessionId, responseMode: 'async' },
      'ask_user returned without waiting',
    );
    return v2;
  }
  host.pending.set(v2, {
    ...lifecycle,
    toolCtx,
    result,
    autoSelectAt: goalSkipAutoSelectAt(decision, result),
  });
  return v2;
}

function applyBrowserHandoffPolicy(
  toolInput: AskUserToolInput,
  policy: QuestionnaireResponseModeDecision,
): QuestionnaireResponseModeDecision {
  if (!toolInput.browserHandoffId) return policy;
  if (!policy.v2) throw new Error('Browser handoff requires a local Desktop question.');
  // Only an explicit answer can finish a step made for the user to perform.
  return {
    ...policy,
    responseMode: 'sync',
    policyOverridden: toolInput.async === true,
    autoSelectAfterMs: undefined,
  };
}

async function startQuestionnaire(
  ctx: LocalQuestionnaireServiceDeps,
  toolCtx: AskUserToolContext,
  toolInput: AskUserToolInput,
  decision: QuestionnaireResponseModeDecision,
): Promise<Pick<PendingSyncAnswer, 'result' | 'finishBrowserHandoff'>> {
  const lifecycle: { finishBrowserHandoff?: () => Promise<void> } = {};
  let result: BeginQuestionnaireResult;
  try {
    result = await new LocalQuestionnaireService(ctx).begin({
      ...buildAskUserBeginInput(toolCtx, toolInput, decision),
      ...(toolInput.browserHandoffId
        ? {
            onBrowserHandoffBound: (finish) => {
              lifecycle.finishBrowserHandoff = finish;
            },
          }
        : {}),
    });
  } catch (err) {
    await lifecycle.finishBrowserHandoff?.();
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`ask_user failed: ${message}`);
  }
  return { result, ...lifecycle };
}

async function awaitSyncAnswer(
  ctx: LocalQuestionnaireServiceDeps,
  { toolCtx, result, autoSelectAt, finishBrowserHandoff }: PendingSyncAnswer,
  signal: AbortSignal | undefined,
): Promise<LocalAskUserSyncOutcome> {
  try {
    return await waitForSyncAnswer(ctx, toolCtx, result, { autoSelectAt, signal });
  } finally {
    await finishBrowserHandoff?.();
    // wait() removes its own entry; this only clears a reservation the wait
    // never took (e.g. the call failed before waiting), so it cannot leak.
    ctx.syncWaits?.release(result.requestId, 'ask_user_call_finished');
    ctx.syncWaits?.finishAnswerDelivery(result.requestId);
    const current = await undefinedOnRejection(ctx.store.get(result.requestId));
    if (current) publishQuestionnaireState(ctx, current, 'sync_wait_finished');
  }
}

function buildAskUserBeginInput(
  toolCtx: AskUserToolContext,
  toolInput: AskUserToolInput,
  decision: QuestionnaireResponseModeDecision,
): BeginQuestionnaireInput {
  // Goal + skip: the call waits at most this long, then answers with each
  // question's recommended option, so creation marks one where the model left
  // none and stores the deadline for the UI countdown.
  const autoSelectAfterMs = decision.v2 ? decision.autoSelectAfterMs : undefined;
  return {
    sessionId: toolCtx.sessionId,
    agentName: toolCtx.agentName,
    runId: toolCtx.turnId,
    callId: toolCtx.toolCallId,
    ...(toolCtx.channelContext
      ? {
          // The same object the Turn was admitted with. The harness types
          // chatType/clientName as optional; the store keeps the context only
          // when every required channel field is present.
          originChannelContext:
            toolCtx.channelContext as BeginQuestionnaireInput['originChannelContext'],
        }
      : {}),
    ...(decision.v2 ? { responseMode: decision.responseMode } : {}),
    ...(autoSelectAfterMs !== undefined ? { fillRecommendation: true, autoSelectAfterMs } : {}),
    toolInput,
  };
}

/** Goal + skip only: the stored deadline at which the runtime answers for the user. */
function goalSkipAutoSelectAt(
  decision: QuestionnaireResponseModeDecision,
  result: BeginQuestionnaireResult,
): number | undefined {
  if (!decision.v2 || decision.autoSelectAfterMs === undefined) return undefined;
  return result.record.request.expiresAt;
}

/** Best-effort read: a rejected lookup counts as "no record". */
async function undefinedOnRejection<T>(pending: Promise<T>): Promise<T | undefined> {
  try {
    return await pending;
  } catch {
    return undefined;
  }
}

/**
 * Goal + skip: at `autoSelectAt` the runtime answers with each question's
 * recommended option through the normal reply path (source `auto`), so the row
 * is answered, the UI closes the question and this wait returns the answer.
 * The reply path saves it only while this call still waits and the row is
 * still pending; otherwise the first ending stands. Cancelled when the wait
 * ends for any reason.
 */
function armAutoSelect(
  ctx: LocalQuestionnaireServiceDeps,
  toolCtx: AskUserToolContext,
  result: BeginQuestionnaireResult,
  autoSelectAt: number,
): () => void {
  const timer = setTimeout(
    () => settleInBackground(autoSelectRecommended(ctx, toolCtx, result)),
    Math.max(0, autoSelectAt - ctx.nowMs()),
  );
  timer.unref?.();
  return () => clearTimeout(timer);
}

async function autoSelectRecommended(
  ctx: LocalQuestionnaireServiceDeps,
  toolCtx: AskUserToolContext,
  result: BeginQuestionnaireResult,
): Promise<void> {
  const { record } = result;
  const fields = { requestId: result.requestId, sessionId: toolCtx.sessionId };
  const reply = recommendedReply(record.request.steps, result.requestId, ctx.nowMs());
  // Ids only: question and option text stay out of logs.
  const steps = reply.answers.flatMap((answer) =>
    answer.selectedOptionIds.map((optionId) => ({ stepId: answer.stepId, optionId })),
  );
  if (steps.length === 0) {
    logger.warn(
      { ...fields, reason: 'no_option_to_select' },
      'ask_user goal skip has no option to select; keeps waiting',
    );
    return;
  }
  try {
    await new LocalQuestionnaireService(ctx).reply({
      agentName: record.agentName ?? ctx.primaryAgentName,
      requestId: result.requestId,
      reply,
      source: 'auto',
    });
    logger.info({ ...fields, steps }, 'ask_user goal skip auto-selected recommended options');
  } catch (error) {
    if (
      error instanceof LocalQuestionnaireError &&
      error.code === 'QUESTIONNAIRE_AUTO_REPLY_CANCELLED'
    ) {
      // The user answered first or the wait already ended: that ending stands.
      logger.info(
        { ...fields, reason: 'auto_select_not_applied', err: error },
        'ask_user goal skip did not auto-select',
      );
      return;
    }
    // Not saved, or saved but not delivered (recovery redelivers a saved
    // answer): the call keeps its other endings, as without a deadline.
    logger.warn(
      { ...fields, reason: 'auto_select_failed', err: error },
      'ask_user goal skip auto-select failed',
    );
  }
}

/**
 * Each question takes its recommended option. Creation marked one in every
 * question with options, so the first-option fallback only guards a step
 * without a mark; a step without options is skipped.
 */
function recommendedReply(
  steps: readonly AskQuestionStep[],
  requestId: string,
  submittedAt: number,
): AskQuestionnaireReplyPayload {
  return {
    schemaVersion: 2,
    requestId,
    submittedAt,
    answers: steps.map((step) => {
      const option =
        step.options.find((candidate) => candidate.recommended === true) ?? step.options[0];
      return option
        ? { stepId: step.id, selectedOptionIds: [option.id], selectedOther: false }
        : { stepId: step.id, selectedOptionIds: [], selectedOther: false, skipped: true };
    }),
  };
}

/**
 * Sync: block this tool call (and so the Turn) until the user answers, skips
 * or closes, sends a new message, or stops the Turn. No timeout, except in a
 * Goal (Goal + skip, `autoSelectAt` set), where the runtime answers with the
 * recommended options at the deadline.
 */
async function waitForSyncAnswer(
  ctx: LocalQuestionnaireServiceDeps,
  toolCtx: AskUserToolContext,
  result: BeginQuestionnaireResult,
  wait: SyncAnswerWaitOptions,
): Promise<LocalAskUserSyncOutcome> {
  const syncWaits = ctx.syncWaits;
  if (!syncWaits) {
    // Only hosts without the shared registry (tests / headless) reach this.
    // Returning "not answered" keeps the Turn alive; the answer still arrives
    // later through steer.
    logger.error(
      {
        requestId: result.requestId,
        sessionId: toolCtx.sessionId,
        responseMode: 'sync',
        reason: 'sync_wait_registry_missing',
      },
      'ask_user cannot wait for the answer on this host',
    );
    return { kind: 'dismissed' };
  }
  const outcome = await waitWithAutoSelect({ ctx, syncWaits, toolCtx, result }, wait);
  const target: SyncAnswerTarget = { ctx, toolCtx, result };
  if (isNewMessageEnding(outcome) && result.record.originChannelContext) {
    // IM only. On an IM-originated ask a new message instead of an answer
    // counts as a skip: the row records `dismissed_at`, so the IM surface stops
    // waiting and a Goal no longer adopts its recommended options at the
    // deadline. A pure Desktop ask has no IM surface to release and keeps the
    // baseline — the row stays pending and a Goal still answers at its deadline.
    // The tool result is untouched either way: the model still learns that the
    // question is unanswered, that a new message arrived, and that the question
    // stays open.
    await markInterruptedByNewMessage(ctx, result.requestId);
  }
  if (outcome.kind === 'dismissed') return dismissedSyncOutcome(target);
  if (outcome.kind !== 'answered') return outcome;
  return answeredSyncOutcome(target, outcome, wait);
}

/** What the per-ending projections read; narrow so they stay within the param budget. */
interface SyncAnswerTarget {
  readonly ctx: LocalQuestionnaireServiceDeps;
  readonly toolCtx: AskUserToolContext;
  readonly result: BeginQuestionnaireResult;
}

/** The wait ended because the user sent a new message instead of answering. */
function isNewMessageEnding(outcome: QuestionnaireSyncWaitOutcome): boolean {
  return outcome.kind === 'new_message' || outcome.kind === 'new_message_queued';
}

/** A skip / close: every step reads as skipped and the question stays answerable. */
function dismissedSyncOutcome(target: SyncAnswerTarget): LocalAskUserSyncOutcome {
  const { ctx, result } = target;
  const answers = result.record.request.steps.map((step) => ({
    stepId: step.id,
    selectedOptionIds: [],
    selectedOther: false,
    skipped: true,
  }));
  return {
    kind: 'dismissed',
    answers: resolveQuestionnaireAnswers(result.record.request, answers, ctx.resolveLocale?.()),
    content: serializeQuestionnaireResponseMessage(
      result.record.request,
      {
        schemaVersion: 2,
        requestId: result.requestId,
        submittedAt: ctx.nowMs(),
        answers,
      },
      ctx.resolveLocale?.(),
    ),
  };
}

async function answeredSyncOutcome(
  target: SyncAnswerTarget,
  outcome: Extract<QuestionnaireSyncWaitOutcome, { kind: 'answered' }>,
  wait: SyncAnswerWaitOptions,
): Promise<LocalAskUserSyncOutcome> {
  const { ctx, toolCtx, result } = target;
  const media = await buildQuestionnaireImageResult(ctx, {
    sessionId: toolCtx.sessionId,
    reply: outcome.reply,
    capabilities: modelCapabilities(toolCtx),
    signal: wait.signal,
  });
  if (outcome.buffered || media.contextImages?.length) {
    // The reply arrived before this call started waiting; the answer reaches
    // the model only now, as this tool result.
    try {
      await markV2Injected(
        ctx,
        result.requestId,
        outcome.buffered ? 'tool_result_buffered' : 'tool_result_images',
      );
    } catch (error) {
      // The model still gets the answer; failing the call would lose it. An
      // unwritten injected_at only means recovery may deliver it once more.
      logger.error(
        {
          requestId: result.requestId,
          sessionId: toolCtx.sessionId,
          responseMode: 'sync',
          reason: 'mark_injected_failed',
          err: error,
        },
        'ask_user could not record injection of a buffered answer',
      );
    }
  }
  return {
    kind: 'answered',
    ...media,
    // The runtime's deadline answer, not the user's: the tool result says so.
    ...(outcome.reply.source === 'automatic_timeout' ? { autoSelected: true as const } : {}),
    answers: resolveQuestionnaireAnswers(
      result.record.request,
      outcome.reply.answers,
      ctx.resolveLocale?.(),
    ),
    // Same content the legacy answer message carries, moved into the tool result.
    content: serializeQuestionnaireResponseMessage(
      result.record.request,
      outcome.reply,
      ctx.resolveLocale?.(),
    ),
  };
}

/** The Turn's model capabilities; the harness carries the agent config untyped. */
function modelCapabilities(
  toolCtx: AskUserToolContext,
): MultimodalAttachmentCapabilities | undefined {
  const model = toolCtx.parentAgentConfig?.model as
    | { readonly capabilities?: MultimodalAttachmentCapabilities }
    | undefined;
  return model?.capabilities;
}

/**
 * Best-effort: a failed skip write must never cost the model its tool result,
 * and the questionnaire service stays authoritative over the row.
 */
async function markInterruptedByNewMessage(
  ctx: LocalQuestionnaireServiceDeps,
  requestId: string,
): Promise<void> {
  try {
    await new LocalQuestionnaireService(ctx).markInterruptedByNewMessage(requestId);
  } catch (error) {
    logger.warn(
      { requestId, reason: 'new_message_skip_failed', err: error },
      'ask_user could not record the new-message skip',
    );
  }
}

interface SyncAnswerWaitOptions {
  /** Goal + skip only: when the runtime answers with the recommended options. */
  readonly autoSelectAt: number | undefined;
  readonly signal: AbortSignal | undefined;
}

/** Wait for the sync answer; in Goal + skip the recommended options answer at `autoSelectAt`. */
async function waitWithAutoSelect(
  target: {
    ctx: LocalQuestionnaireServiceDeps;
    syncWaits: QuestionnaireSyncWaitRegistry;
    toolCtx: AskUserToolContext;
    result: BeginQuestionnaireResult;
  },
  { autoSelectAt, signal }: SyncAnswerWaitOptions,
): ReturnType<QuestionnaireSyncWaitRegistry['wait']> {
  const { ctx, syncWaits, toolCtx, result } = target;
  if (autoSelectAt !== undefined) {
    logger.info(
      { requestId: result.requestId, sessionId: toolCtx.sessionId, autoSelectAt },
      'ask_user goal skip waits for an answer',
    );
  }
  const cancelAutoSelect =
    autoSelectAt !== undefined ? armAutoSelect(ctx, toolCtx, result, autoSelectAt) : undefined;
  try {
    return await syncWaits.wait(
      buildSyncWaitInput(ctx, toolCtx.sessionId, result.requestId, signal),
    );
  } finally {
    cancelAutoSelect?.();
  }
}

async function hasPendingUserSteering(
  ctx: LocalQuestionnaireServiceDeps,
  sessionId: string,
): Promise<boolean> {
  const probe = ctx.hasPendingUserSteering;
  if (!probe) return false;
  try {
    return (await probe(sessionId)) === true;
  } catch {
    // Fail-open: a broken probe must never swallow a question aimed at the user.
    return false;
  }
}
