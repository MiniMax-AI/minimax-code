import { randomUUID } from 'node:crypto';
import {
  EXTERNAL_PERMISSION_PREFIX,
  QUESTIONNAIRE_TTL_MS,
  type AskQuestionnaireModePayload,
  type AskQuestionnaireRequest,
  type AskQuestionnaireResponseMode,
} from '@mavis/shared/questionnaire';

import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';
import type {
  BeginOwnedQuestionnaireInput,
  BeginQuestionnaireInput,
  BeginQuestionnaireResult,
  LocalQuestionnaireServiceDeps,
  QuestionnaireWorkClaim,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import { ASYNC_QUESTIONNAIRE_COUNTDOWN_SECONDS } from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import { logger } from '../../../infra/logging/logger.js';
import { LocalQuestionnaireError } from '../../../infra/legacy-db/questionnaire-errors.js';
import { emitQuestionnaireAsk } from '../orchestration/ask-delivery.js';
import {
  generateQuestionnaireRequestId,
  normalizeAskUserInput,
  QuestionnaireNormalizationError,
} from '../../../infra/legacy-db/questionnaire-normalize.js';
import { isOwnedQuestionnaireRequest } from './owned-action-lifecycle.js';
import { PLUGIN_PREPARATION_MODE, PLUGIN_PREPARATION_PRESENTATION } from './plugin-preparation.js';
import type {
  BeginPendingWithPolicyResult,
  QuestionnaireRequestRecord,
} from '../../../infra/legacy-db/questionnaire-contracts.js';

type QuestionnaireMode = NonNullable<AskQuestionnaireRequest['mode']>;
type CreatedPendingResult = Extract<BeginPendingWithPolicyResult, { status: 'created' }>;

export class QuestionnaireRequestLifecycle {
  constructor(private readonly deps: LocalQuestionnaireServiceDeps) {}

  async begin(input: BeginQuestionnaireInput): Promise<BeginQuestionnaireResult> {
    if (this.deps.configGetter().askUser?.enabled === false) {
      throw new LocalQuestionnaireError(
        403,
        'ASK_USER_DISABLED',
        'ask_user is disabled by config (askUser.enabled=false)',
      );
    }
    return this.beginWithPolicy(
      input,
      input.toolInput.mode ?? 'questionnaire',
      input.toolInput.modePayload,
    );
  }

  // askUser.enabled 只控制模型提问工具。本机权限和计费操作仍须逐次等待用户选择。
  beginExternalPermission(
    input: Pick<BeginQuestionnaireInput, 'sessionId' | 'agentName' | 'runId' | 'toolInput'>,
  ) {
    return this.beginWithPolicy(
      { ...input, callId: EXTERNAL_PERMISSION_PREFIX + randomUUID(), responseMode: 'sync' },
      'questionnaire',
    );
  }

  async beginOwned(input: BeginOwnedQuestionnaireInput): Promise<BeginQuestionnaireResult> {
    return this.beginWithPolicy(input, input.mode, input.modePayload);
  }

  async getPending(input: {
    agentName?: string;
    sessionId: string;
    /** Only legacy rows: what still gates queued user messages. */
    legacyOnly?: boolean;
    /** Leave out v2 questions the user skipped: answerable, but not waiting for the user. */
    excludeSkipped?: boolean;
  }): Promise<QuestionnaireRequestRecord | null> {
    void input.agentName;
    return this.deps.store.findLatestPendingBySession(
      input.sessionId,
      this.deps.nowMs() - QUESTIONNAIRE_TTL_MS,
      {
        ...(input.legacyOnly ? { legacyOnly: true } : {}),
        ...(input.excludeSkipped ? { excludeSkipped: true } : {}),
      },
    );
  }

  async get(input: {
    agentName?: string;
    requestId: string;
  }): Promise<QuestionnaireRequestRecord | null> {
    void input.agentName;
    return this.deps.store.get(input.requestId);
  }

  async getLatestPlanReview(input: {
    agentName?: string;
    sessionId: string;
  }): Promise<QuestionnaireRequestRecord | null> {
    void input.agentName;
    return this.deps.store.findLatestPlanReviewBySession(
      input.sessionId,
      this.deps.nowMs() - QUESTIONNAIRE_TTL_MS,
    );
  }

  private async beginWithPolicy(
    input: BeginQuestionnaireInput,
    mode: QuestionnaireMode,
    modePayload?: AskQuestionnaireModePayload,
  ): Promise<BeginQuestionnaireResult> {
    const session = await this.deps.getSessionById(input.sessionId);
    if (!session) {
      throw new LocalQuestionnaireError(404, 'SESSION_NOT_FOUND', input.sessionId);
    }
    const createdAt = this.deps.nowMs();
    // The persisted session owner is authoritative. Tool-context aliases are
    // intentionally ignored so a questionnaire cannot be stored under the
    // canonical execution target instead of the real session owner.
    const agentName = session.agentName || this.deps.primaryAgentName;
    // v2 only for model questionnaires; Plan / feature-enable cards stay legacy.
    const responseMode = resolveResponseMode(input, mode, session.sessionId);
    // Only an ordinary ask can belong to the owner's current work (a Goal).
    const claim =
      mode === 'questionnaire' && !responseMode
        ? await this.deps.workOwner?.claim({
            sessionId: session.sessionId,
            createdAt,
            allowsAutoReply: false,
          })
        : undefined;
    const request = normalizeRequest(input, {
      sessionId: session.sessionId,
      agentName,
      createdAt,
      claim,
      responseMode,
      mode,
      modePayload,
      attribution: this.deps.resolveRequestAttribution?.(session.sessionId),
    });

    await this.admitRequest(input, request, session);
    if (input.toolInput.browserHandoffId) {
      (request as AskQuestionnaireRequest & { hasBrowserHandoff?: boolean }).hasBrowserHandoff =
        true;
    }

    const record = buildPendingRecord(input, {
      request,
      sessionId: session.sessionId,
      agentName,
      responseMode,
      createdAt,
    });
    // A pending row is readable the moment it is persisted, so the text this question
    // blocks on has to be in display history before that write, not before the ask event.
    if (responseMode === 'sync') await this.prewritePendingDisplay(input, request.id);
    const beginResult = await this.persistPending(record, { claim, mode, createdAt });
    if (beginResult.status === 'pending-conflict') {
      throw pendingConflictError({ record, mode, responseMode, claim });
    }
    logRetainedPendingRequests(beginResult, record, responseMode);
    this.announceSuperseded(record, beginResult.supersededRequestIds, createdAt);
    this.announceCreated(record, request, responseMode);
    return { requestId: request.id, schemaVersion: 2, stepCount: request.steps.length, record };
  }

  /**
   * Only a question that really waits (`responseMode: 'sync'`, decided by the adapter after
   * the user policy) pre-writes; legacy and async questions keep their own semantics.
   */
  private async prewritePendingDisplay(
    input: BeginQuestionnaireInput,
    requestId: string,
  ): Promise<void> {
    const prewrite = this.deps.prewritePendingAssistantDisplay;
    if (!prewrite || !input.runId || !input.callId) return;
    try {
      await prewrite({
        sessionId: input.sessionId,
        turnId: input.runId,
        toolCallId: input.callId,
      });
    } catch (error) {
      // Only the error's kind: a database failure can carry statement text and parameters.
      logger.warn(
        {
          requestId,
          sessionId: input.sessionId,
          turnId: input.runId,
          toolCallId: input.callId,
          errorName: error instanceof Error ? error.name : 'unknown',
        },
        'Pending assistant display text was not written before the questionnaire',
      );
    }
  }

  private async admitRequest(
    input: BeginQuestionnaireInput,
    request: AskQuestionnaireRequest,
    session: LocalSessionRecord,
  ): Promise<void> {
    const browserHandoff = input.toolInput.browserHandoffId;
    if (browserHandoff && (!input.onBrowserHandoffBound || !this.deps.requestAdmission)) {
      throw new LocalQuestionnaireError(
        403,
        'BROWSER_HANDOFF_UNAVAILABLE',
        'No Desktop Browser is available for this question.',
      );
    }
    const admissionRejection = await this.deps.requestAdmission?.({
      request,
      session,
      ...(browserHandoff && input.onBrowserHandoffBound
        ? { browserHandoff: { id: browserHandoff, onBound: input.onBrowserHandoffBound } }
        : {}),
    });
    if (admissionRejection) {
      throw new LocalQuestionnaireError(
        admissionRejection.status ?? 403,
        admissionRejection.code ?? 'QUESTIONNAIRE_REQUEST_REJECTED',
        admissionRejection.message,
      );
    }
  }

  private async persistPending(
    record: QuestionnaireRequestRecord,
    context: {
      readonly claim: QuestionnaireWorkClaim | undefined;
      readonly mode: QuestionnaireMode;
      readonly createdAt: number;
    },
  ) {
    const { claim, mode, createdAt } = context;
    if (claim) {
      const result = await this.deps.store.replacePendingWhen(record, claim.stillOwns);
      return result.inserted
        ? ({ status: 'created', supersededRequestIds: result.supersededRequestIds } as const)
        : ({ status: 'pending-conflict' } as const);
    }
    if (this.deps.store.beginPendingWithPolicy) {
      return this.deps.store.beginPendingWithPolicy({
        record,
        policy: createPolicyFor(mode),
        createdAtCutoff: createdAt - QUESTIONNAIRE_TTL_MS,
      });
    }
    await this.deps.store.upsert(record);
    return {
      status: 'created' as const,
      supersededRequestIds: await this.deps.store.supersedePendingBySession(
        record.sessionId,
        record.requestId,
      ),
    };
  }

  private announceSuperseded(
    record: QuestionnaireRequestRecord,
    supersededRequestIds: readonly string[],
    createdAt: number,
  ): void {
    for (const requestId of supersededRequestIds) {
      this.deps.autoReplyScheduler?.cancel(requestId);
      this.deps.publishGlobalEvent?.({
        type: 'questionnaire.superseded',
        payload: {
          requestId,
          sessionId: record.sessionId,
          ...(record.agentName ? { agentName: record.agentName } : {}),
          keepRequestId: record.requestId,
          supersededAt: createdAt,
        },
      });
    }
  }

  private announceCreated(
    record: QuestionnaireRequestRecord,
    request: AskQuestionnaireRequest,
    responseMode: AskQuestionnaireResponseMode | undefined,
  ): void {
    if (request.purpose === 'goal') {
      // Nothing is scheduled here on purpose: auto-adoption is cancelled for
      // newly created Goal questionnaires (no `expiresAt` is written above).
      // Only pre-upgrade rows still carry a deadline, and those are re-armed
      // by startup recovery — never by this creation path.
      logger.info(
        {
          requestId: record.requestId,
          sessionId: record.sessionId,
          goalId: request.goalId,
        },
        'Goal questionnaire created without auto-reply deadline — auto-adopt cancelled',
      );
    }
    if (responseMode === 'sync') {
      // Reserve before questionnaire.ask goes out so an answer that races the
      // tool's wait() is buffered for it instead of being steered into the
      // very Turn that is blocked on this call.
      this.deps.syncWaits?.reserve(record.requestId, record.sessionId);
    }
    if (responseMode) {
      logger.info(
        {
          requestId: record.requestId,
          sessionId: record.sessionId,
          responseMode,
          countdownSeconds: request.countdownSeconds,
          ...(request.expiresAt !== undefined ? { autoSelectAt: request.expiresAt } : {}),
          stepCount: request.steps.length,
        },
        'Questionnaire v2 request created',
      );
    }
    try {
      emitQuestionnaireAsk(this.deps, record);
    } catch (error) {
      // The call fails, so no ask_user waits for this row: drop the
      // reservation instead of leaking it (an answer would be buffered for a
      // wait that never comes).
      if (responseMode === 'sync') {
        this.deps.syncWaits?.release(record.requestId, 'ask_publish_failed');
      }
      logger.error(
        { requestId: record.requestId, sessionId: record.sessionId, responseMode, err: error },
        'Questionnaire ask publish failed',
      );
      throw error;
    }
  }
}

/** Plugin cards coexist; other owned cards are exclusive; model questionnaires replace legacy rows. */
function createPolicyFor(mode: QuestionnaireMode): 'coexist' | 'exclusive' | 'replaceable' {
  if (mode === PLUGIN_PREPARATION_MODE) return 'coexist';
  return isOwnedQuestionnaireRequest({ mode }) ? 'exclusive' : 'replaceable';
}

function resolveResponseMode(
  input: BeginQuestionnaireInput,
  mode: QuestionnaireMode,
  sessionId: string,
): AskQuestionnaireResponseMode | undefined {
  const responseMode = mode === 'questionnaire' ? input.responseMode : undefined;
  if (input.responseMode && !responseMode) {
    logger.warn(
      {
        sessionId,
        mode,
        responseMode: input.responseMode,
        reason: 'mode_not_v2',
      },
      'Questionnaire response mode ignored for non-questionnaire mode',
    );
  }
  return responseMode;
}

function normalizeRequest(
  input: BeginQuestionnaireInput,
  context: {
    readonly sessionId: string;
    readonly agentName: string;
    readonly createdAt: number;
    readonly claim: QuestionnaireWorkClaim | undefined;
    readonly responseMode: AskQuestionnaireResponseMode | undefined;
    readonly mode: QuestionnaireMode;
    readonly modePayload: AskQuestionnaireModePayload | undefined;
    readonly attribution?: {
      readonly taskSessionId?: string;
      readonly bunnyMainSessionId?: string;
    };
  },
): AskQuestionnaireRequest {
  const { sessionId, agentName, createdAt, claim, responseMode, mode, modePayload, attribution } =
    context;
  let request: AskQuestionnaireRequest;
  try {
    request = normalizeAskUserInput(input.toolInput, {
      requestId: generateQuestionnaireRequestId(),
      createdAt,
      sessionId,
      agentName,
      toolMessageId: input.messageId,
      toolCallId: input.callId,
      runId: input.runId,
      ...claim?.stamp,
      ...(responseMode ? { recommendations: recommendationPolicy(input) } : {}),
    });
    request.mode = mode;
    if (mode === PLUGIN_PREPARATION_MODE) {
      request.presentation = { ...PLUGIN_PREPARATION_PRESENTATION };
      // The shared 24h TTL, surfaced so the card can show itself expired.
      request.expiresAt = createdAt + QUESTIONNAIRE_TTL_MS;
    }
    applyRequestAttribution(request, sessionId, attribution);
    if (modePayload !== undefined) request.modePayload = structuredClone(modePayload);
    if (responseMode) {
      applyResponseMode(request, responseMode, {
        createdAt,
        autoSelectAfterMs: input.autoSelectAfterMs,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err instanceof QuestionnaireNormalizationError
        ? 'QUESTIONNAIRE_INVALID_INPUT'
        : 'VALIDATION_ERROR';
    throw new LocalQuestionnaireError(400, code, message);
  }
  return request;
}

function applyRequestAttribution(
  request: AskQuestionnaireRequest,
  sessionId: string,
  attribution?: { readonly taskSessionId?: string; readonly bunnyMainSessionId?: string },
): void {
  if (!attribution?.taskSessionId && !attribution?.bunnyMainSessionId) return;
  request.requester = {
    sessionId,
    ...(request.requester ?? {}),
    ...(attribution.taskSessionId ? { taskSessionId: attribution.taskSessionId } : {}),
    ...(attribution.bunnyMainSessionId
      ? { bunnyMainSessionId: attribution.bunnyMainSessionId }
      : {}),
  };
}

function recommendationPolicy(
  input: BeginQuestionnaireInput,
): 'explicit-only' | 'explicit-or-first' {
  return input.fillRecommendation ? 'explicit-or-first' : 'explicit-only';
}

function applyResponseMode(
  request: AskQuestionnaireRequest,
  responseMode: AskQuestionnaireResponseMode,
  deadline: { readonly createdAt: number; readonly autoSelectAfterMs: number | undefined },
): void {
  const { createdAt, autoSelectAfterMs } = deadline;
  request.responseMode = responseMode;
  // Async only: the absolute end of the "blocking" display window.
  // Sync questionnaires block until the ask_user call returns, which
  // clients read from the message stream, so they carry no countdown.
  if (responseMode === 'async') {
    request.countdownSeconds = ASYNC_QUESTIONNAIRE_COUNTDOWN_SECONDS;
  }
  // Goal + skip (sync): when the waiting ask_user call answers with the
  // recommended options. Display only for clients; no `purpose`, so the
  // legacy Goal auto-reply paths never read it.
  if (responseMode === 'sync' && autoSelectAfterMs !== undefined) {
    request.expiresAt = createdAt + autoSelectAfterMs;
  }
}

function buildPendingRecord(
  input: BeginQuestionnaireInput,
  context: {
    readonly request: AskQuestionnaireRequest;
    readonly sessionId: string;
    readonly agentName: string;
    readonly responseMode: AskQuestionnaireResponseMode | undefined;
    readonly createdAt: number;
  },
): QuestionnaireRequestRecord {
  const { request, responseMode } = context;
  return {
    requestId: request.id,
    sessionId: context.sessionId,
    agentName: context.agentName,
    ...(input.messageId ? { msgId: input.messageId } : {}),
    ...(input.originChannelContext ? { originChannelContext: input.originChannelContext } : {}),
    request,
    ...(responseMode ? { responseMode } : {}),
    status: 'pending',
    createdAt: context.createdAt,
  };
}

function pendingConflictError(context: {
  readonly record: QuestionnaireRequestRecord;
  readonly mode: QuestionnaireMode;
  readonly responseMode: AskQuestionnaireResponseMode | undefined;
  readonly claim: QuestionnaireWorkClaim | undefined;
}): LocalQuestionnaireError {
  const { record, mode, responseMode, claim } = context;
  // Goal route: ownership changed. Plan card (exclusive): a legacy row is
  // pending. Legacy request (replaceable): a Plan card is pending; v2
  // requests never reach this branch for that reason.
  logger.info(
    {
      requestId: record.requestId,
      sessionId: record.sessionId,
      mode,
      responseMode,
      reason: pendingConflictReason(claim, mode),
    },
    'Questionnaire request rejected: conflicting request pending',
  );
  return new LocalQuestionnaireError(
    409,
    claim ? 'QUESTIONNAIRE_GOAL_NO_LONGER_CURRENT' : 'QUESTIONNAIRE_PENDING_CONFLICT',
    claim
      ? 'Questionnaire request no longer belongs to the active Goal'
      : 'An exclusive or newer Questionnaire request is already pending',
  );
}

function pendingConflictReason(
  claim: QuestionnaireWorkClaim | undefined,
  mode: QuestionnaireMode,
): string {
  if (claim) return 'goal_ownership';
  return isOwnedQuestionnaireRequest({ mode }) ? 'exclusive_pending' : 'owned_card_pending';
}

function logRetainedPendingRequests(
  beginResult: CreatedPendingResult,
  record: QuestionnaireRequestRecord,
  responseMode: AskQuestionnaireResponseMode | undefined,
): void {
  const retained = 'retainedV2RequestIds' in beginResult ? beginResult.retainedV2RequestIds : [];
  for (const retainedRequestId of retained ?? []) {
    logger.info(
      {
        requestId: retainedRequestId,
        sessionId: record.sessionId,
        keepRequestId: record.requestId,
        reason: 'v2_not_replaceable',
      },
      'Questionnaire v2 request kept pending while a new request was created',
    );
  }
  const retainedCards =
    'retainedOwnedRequestIds' in beginResult ? beginResult.retainedOwnedRequestIds : [];
  for (const retainedRequestId of retainedCards ?? []) {
    logger.info(
      {
        requestId: record.requestId,
        sessionId: record.sessionId,
        responseMode,
        planCardRequestId: retainedRequestId,
        reason: 'v2_created_beside_plan_card',
      },
      'Questionnaire v2 request created while a Plan card is pending; the card stays pending',
    );
  }
}

/** The Agent a questionnaire belongs to: the record's own, else the one that asked. */
export function questionnaireOwnerAgentName(
  record: Pick<QuestionnaireRequestRecord, 'agentName' | 'request'>,
): string | undefined {
  return record.agentName ?? record.request.requester?.agentName;
}
