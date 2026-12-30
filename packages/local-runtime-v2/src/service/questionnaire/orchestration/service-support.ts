import type { AskQuestionnaireReplyPayload } from '@mavis/shared/questionnaire';
import type { GlobalEventInput } from '@mavis/shared/global-events';

import { serializeQuestionnaireResponseMessage } from '@mavis/shared/questionnaire-response';
import type { QuestionnaireRequestRecord } from '../../../infra/legacy-db/questionnaire-contracts.js';
import type {
  LocalQuestionnaireServiceDeps,
  OwnedQuestionnaireOperations,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import { LocalQuestionnaireError } from '../../../infra/legacy-db/questionnaire-errors.js';

export class QuestionnaireServiceSupport {
  protected readonly localReplyInjections = new Set<string>();

  constructor(protected readonly deps: LocalQuestionnaireServiceDeps) {}

  /** Resume the owner's Turn with the answer; a questionnaire reply never enters the Queue. */
  private async injectOwnedReply(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
  ): Promise<{ completed: boolean; status?: number; error?: string }> {
    const goalId = record.request.goalId;
    if (!goalId) {
      throw new LocalQuestionnaireError(
        409,
        'QUESTIONNAIRE_GOAL_OWNER_MISSING',
        'Goal questionnaire is missing its owning Goal identity',
      );
    }
    const message = {
      content: serializeQuestionnaireResponseMessage(
        record.request,
        reply,
        this.deps.resolveLocale?.(),
      ),
      attachments: [],
      ...(record.originChannelContext ? { channelContext: record.originChannelContext } : {}),
      ...(reply.remoteControl === true ? { remoteControl: true } : {}),
      ...(reply.source === 'automatic_timeout' ? { unattended: true } : {}),
    };
    if (!this.deps.conversation) {
      throw new LocalQuestionnaireError(
        503,
        'CONVERSATION_UNAVAILABLE',
        'Runtime Conversation is unavailable for questionnaire reply',
      );
    }
    const injectionId = `questionnaire-reply:${record.requestId}`;
    const resumeUserInput = this.deps.conversation.ingress.resumeUserInput?.bind(
      this.deps.conversation.ingress,
    );
    if (resumeUserInput) {
      await resumeUserInput({
        sessionId: record.sessionId,
        source: 'questionnaire',
        requestId: record.requestId,
        owner: { kind: 'thread-goal', goalId },
        message,
      });
      return { completed: true };
    }
    await this.deps.conversation.ingress.submit({
      sessionId: record.sessionId,
      source: 'questionnaire',
      // Compatibility fallback for runtimes that predate resumeUserInput.
      // A questionnaire response must never enter the ordinary Queue.
      allowQueue: false,
      clientRequestId: injectionId,
      dedupeKey: injectionId,
      message,
    });
    return { completed: true };
  }

  protected createOwnedOperations(
    reply: OwnedQuestionnaireOperations['reply'],
  ): OwnedQuestionnaireOperations {
    const { store } = this.deps;
    return {
      primaryAgentName: this.deps.primaryAgentName,
      get: (requestId) => store.get(requestId),
      findLatestBySession: (sessionId) => store.findLatestBySession(sessionId),
      findLatestPendingBySession: (sessionId) => store.findLatestPendingBySession(sessionId),
      findAllPendingForRecovery: () => store.findAllPendingForRecovery(),
      findAnsweredPendingInject: () => store.findAnsweredPendingInject(),
      delete: (requestId) => store.delete(requestId),
      hasSession: async (sessionId) => Boolean(await this.deps.getSessionById(sessionId)),
      canStartAutoReply: (sessionId) => this.canStartAutoReply(sessionId),
      tryAcquireReplyInjection: (requestId) => this.tryAcquireReplyInjection(requestId),
      injectPersistedReply: (record, payload, failureEvent, automatic) =>
        this.injectPersistedReply(record, payload, failureEvent, automatic),
      reply,
      isSettledReplyError: (error) =>
        error instanceof LocalQuestionnaireError &&
        (error.status === 404 || error.status === 409 || error.status === 410),
      supersedeStale: (record, currentOwnerId) =>
        this.supersedeStaleOwnedRequest(record, currentOwnerId),
      supersedeReplaced: (record, keepRequestId) =>
        this.supersedeReplacedQuestionnaire(record, keepRequestId),
      emitBusEvent: (type, payload) => this.deps.emitBusEvent(type, payload),
    };
  }

  protected async requireMutableRecord(
    requestId: string,
    agentName: string,
    action: 'reply' | 'dismiss',
  ): Promise<QuestionnaireRequestRecord> {
    const record = await this.deps.store.get(requestId);
    if (!record) {
      throw new LocalQuestionnaireError(
        404,
        'QUESTIONNAIRE_NOT_FOUND',
        'Questionnaire request not found',
      );
    }
    void agentName;
    if (record.status === 'answered') {
      throw new LocalQuestionnaireError(
        409,
        'QUESTIONNAIRE_ALREADY_ANSWERED',
        `Questionnaire request is ${record.status}`,
      );
    }
    if (record.status !== 'pending') {
      throw new LocalQuestionnaireError(
        410,
        'QUESTIONNAIRE_NOT_PENDING',
        `Questionnaire request is ${record.status}`,
      );
    }
    void action;
    return record;
  }

  protected async throwCurrentTerminalState(requestId: string): Promise<never> {
    const current = await this.deps.store.get(requestId);
    if (!current) {
      throw new LocalQuestionnaireError(
        404,
        'QUESTIONNAIRE_NOT_FOUND',
        'Questionnaire request not found',
      );
    }
    if (current.status === 'answered') {
      throw new LocalQuestionnaireError(
        409,
        'QUESTIONNAIRE_ALREADY_ANSWERED',
        `Questionnaire request is ${current.status}`,
      );
    }
    throw new LocalQuestionnaireError(
      410,
      'QUESTIONNAIRE_NOT_PENDING',
      `Questionnaire request is ${current.status}`,
    );
  }

  protected async injectPersistedReply(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
    failureEvent: string,
    automatic = false,
  ): Promise<boolean> {
    try {
      // Fast-path lifecycle check before entering runtime-owned admission.
      // Automatic retries revalidate the owner's identity before calling here.
      if (automatic && !this.canStartAutoReply(record.sessionId)) return false;
      const replyForMessage =
        reply.source || !automatic ? reply : { ...reply, source: 'automatic_timeout' as const };
      const result = await this.injectOwnedReply(record, replyForMessage);
      if (!result.completed) {
        this.deps.emitBusEvent(failureEvent, {
          requestId: record.requestId,
          sessionId: record.sessionId,
          ...(result.status !== undefined ? { status: result.status } : {}),
          ...(result.error ? { error: result.error } : {}),
        });
        return false;
      }
      await this.deps.store.markInjected(record.requestId, this.deps.nowMs());
      return true;
    } catch (err) {
      // Do not roll back the answered row. The persisted reply_payload is the
      // recovery source of truth and startup/scheduler recovery retries it.
      this.deps.emitBusEvent(failureEvent, {
        requestId: record.requestId,
        sessionId: record.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  protected canStartAutoReply(sessionId: string): boolean {
    return this.deps.canStartAutoReply?.(sessionId) !== false;
  }

  protected tryAcquireReplyInjection(requestId: string): (() => void) | undefined {
    if (this.deps.tryAcquireReplyInjection) {
      return this.deps.tryAcquireReplyInjection(requestId);
    }
    if (this.localReplyInjections.has(requestId)) return undefined;
    this.localReplyInjections.add(requestId);
    return () => this.localReplyInjections.delete(requestId);
  }

  protected async supersedeStaleOwnedRequest(
    record: QuestionnaireRequestRecord,
    currentGoalId?: string,
  ): Promise<void> {
    this.deps.autoReplyScheduler?.cancel(record.requestId);
    const superseded = await this.markUninjectedRecordSuperseded(record);
    if (!superseded) return;
    this.publishQuestionnaireEvent('questionnaire.superseded', {
      requestId: record.requestId,
      sessionId: record.sessionId,
      agentName: record.agentName,
      goalId: record.request.goalId,
      ...(currentGoalId ? { currentGoalId } : {}),
      supersededAt: this.deps.nowMs(),
    });
  }

  protected async supersedeReplacedQuestionnaire(
    record: QuestionnaireRequestRecord,
    keepRequestId?: string,
  ): Promise<void> {
    this.deps.autoReplyScheduler?.cancel(record.requestId);
    const superseded = await this.markUninjectedRecordSuperseded(record);
    if (!superseded) return;
    this.publishQuestionnaireEvent('questionnaire.superseded', {
      requestId: record.requestId,
      sessionId: record.sessionId,
      agentName: record.agentName,
      goalId: record.request.goalId,
      ...(keepRequestId ? { keepRequestId } : {}),
      supersededAt: this.deps.nowMs(),
    });
  }

  protected markUninjectedRecordSuperseded(record: QuestionnaireRequestRecord): Promise<boolean> {
    if (
      record.status !== 'pending' &&
      (record.status !== 'answered' || record.injectedAt !== undefined)
    ) {
      return Promise.resolve(false);
    }
    return this.deps.store.markSuperseded(record.requestId);
  }

  protected publishQuestionnaireEvent(
    type: 'questionnaire.ask' | 'questionnaire.dismiss' | 'questionnaire.superseded',
    payload: Record<string, unknown>,
  ): void {
    // Keep the bus event for legacy channel consumers while also projecting
    // the same lifecycle to the current global-event stream used by the UI.
    this.deps.emitBusEvent(type, payload);
    this.deps.publishGlobalEvent?.({ type, payload } as GlobalEventInput);
  }

  protected async emitAsk(record: QuestionnaireRequestRecord): Promise<void> {
    const attribution = this.deps.resolveRequestAttribution?.(record.sessionId);
    const taskSessionId = record.request.requester?.taskSessionId ?? attribution?.taskSessionId;
    const bunnyMainSessionId =
      attribution?.bunnyMainSessionId ?? record.request.requester?.bunnyMainSessionId;
    const request =
      taskSessionId || bunnyMainSessionId
        ? {
            ...record.request,
            requester: {
              sessionId: record.sessionId,
              ...(record.request.requester ?? {}),
              ...(taskSessionId ? { taskSessionId } : {}),
              ...(bunnyMainSessionId ? { bunnyMainSessionId } : {}),
            },
          }
        : record.request;
    this.publishQuestionnaireEvent('questionnaire.ask', {
      requestId: record.requestId,
      sessionId: record.sessionId,
      agentName: record.agentName,
      request,
      ...(taskSessionId ? { taskSessionId } : {}),
      ...(bunnyMainSessionId ? { bunnyMainSessionId } : {}),
    });
    await this.deliverQuestionnaireAsk(record);
  }

  private async deliverQuestionnaireAsk(record: QuestionnaireRequestRecord): Promise<void> {
    try {
      await this.deps.onQuestionnaireAsk?.(record, 'created');
    } catch (err) {
      this.deps.emitBusEvent('questionnaire.delivery_failed', {
        requestId: record.requestId,
        sessionId: record.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
