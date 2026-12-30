import type { AskQuestionnaireReplyPayload } from '@mavis/shared/questionnaire';
import { isExpiredPluginPreparation } from './plugin-preparation.js';

import type {
  LocalQuestionnaireServiceDeps,
  ReplyQuestionnaireInput,
  ReplyQuestionnaireResult,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import { LocalQuestionnaireError } from '../../../infra/legacy-db/questionnaire-errors.js';
import {
  QuestionnaireValidationError,
  sanitizeReplyAnswers,
  validateQuestionnaireReply,
} from '../../../infra/legacy-db/questionnaire-normalize.js';
import {
  isOwnedQuestionnaireRequest,
  QuestionnaireOwnedActionLifecycle,
} from './owned-action-lifecycle.js';
import { isDeferredPluginContinuation } from './owned-action-deferral.js';
import type { QuestionnaireRequestRecord } from '../../../infra/legacy-db/questionnaire-contracts.js';

function legacyReplyProvenance(remoteControl: boolean, fromLocalDesktop: boolean) {
  if (remoteControl) return { remoteControl: true as const };
  return fromLocalDesktop ? { fromLocalDesktop: true as const } : {};
}

export class QuestionnaireGenericReplyLifecycle {
  constructor(
    private readonly deps: LocalQuestionnaireServiceDeps,
    private readonly ownedActionLifecycle: QuestionnaireOwnedActionLifecycle,
    private readonly wakeQueueAfterDuplicateResume: (
      record: QuestionnaireRequestRecord,
    ) => Promise<void>,
  ) {}

  async reply(input: ReplyQuestionnaireInput): Promise<ReplyQuestionnaireResult> {
    const record = await this.requireReplyRecord(input.requestId, input.agentName);
    await this.requireSession(record);
    const reply = this.normalizeReply(
      record,
      input.reply,
      input.remoteControl === true,
      input.fromLocalDesktop === true,
    );
    const ownedAction = isOwnedQuestionnaireRequest(record.request);
    if (ownedAction && record.status === 'pending') await this.validateOwnedReply(record, reply);
    const settled = await this.settleReply(record, reply, ownedAction);
    const answeredRecord: QuestionnaireRequestRecord = {
      ...record,
      status: 'answered',
      answeredAt: settled.answeredAt,
      replyPayload: settled.reply,
    };
    const completed = await this.processReply(answeredRecord, settled.reply, ownedAction);
    await this.finishReply(answeredRecord, settled.reply, ownedAction, completed);
    this.deps.publishGlobalEvent?.({
      type: 'questionnaire.dismiss',
      payload: {
        requestId: record.requestId,
        sessionId: record.sessionId,
        agentName: record.agentName,
        status: 'answered',
      },
    });
    return {
      ok: true,
      requestId: record.requestId,
      sessionId: record.sessionId,
      ...(record.agentName ? { agentName: record.agentName } : {}),
      answeredAt: settled.answeredAt,
      injected: completed?.completed === true,
    };
  }

  /** Owner rejection keeps the request pending and returns the owner's reason to the caller. */
  private async validateOwnedReply(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
  ): Promise<void> {
    if (isExpiredPluginPreparation(record, this.deps.nowMs())) {
      // Expiry is already decided above; the cutoff only selects this pending row.
      await this.deps.store.expirePendingRequest(record.requestId, record.createdAt + 1);
      throw new LocalQuestionnaireError(
        410,
        'QUESTIONNAIRE_NOT_PENDING',
        'Plugin preparation card is expired',
      );
    }
    try {
      await this.ownedActionLifecycle.validateReply(record, reply);
    } catch (err) {
      if (err instanceof LocalQuestionnaireError) throw err;
      throw new LocalQuestionnaireError(
        409,
        'QUESTIONNAIRE_REPLY_REJECTED',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async requireSession(record: QuestionnaireRequestRecord): Promise<void> {
    if (await this.deps.getSessionById(record.sessionId)) return;
    await this.deps.store.delete(record.requestId);
    throw new LocalQuestionnaireError(404, 'SESSION_NOT_FOUND', record.sessionId);
  }

  private normalizeReply(
    record: QuestionnaireRequestRecord,
    input: AskQuestionnaireReplyPayload,
    remoteControl: boolean,
    fromLocalDesktop: boolean,
  ): AskQuestionnaireReplyPayload {
    try {
      validateQuestionnaireReply(record.request, input);
      return {
        schemaVersion: 2,
        requestId: input.requestId,
        answers: sanitizeReplyAnswers(input),
        submittedAt: input.submittedAt,
        ...legacyReplyProvenance(remoteControl, fromLocalDesktop),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code =
        err instanceof QuestionnaireValidationError
          ? 'QUESTIONNAIRE_INVALID_REPLY'
          : 'VALIDATION_ERROR';
      throw new LocalQuestionnaireError(400, code, message);
    }
  }

  private async settleReply(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
    ownedAction: boolean,
  ): Promise<{ reply: AskQuestionnaireReplyPayload; answeredAt: number }> {
    const persistedReply =
      !ownedAction && record.status === 'answered' ? record.replyPayload : undefined;
    if (persistedReply && !haveSameAnswers(persistedReply, reply)) {
      throw new LocalQuestionnaireError(
        409,
        'QUESTIONNAIRE_ALREADY_ANSWERED',
        `Questionnaire request is ${record.status}`,
      );
    }
    const continuationReply = persistedReply ?? reply;
    const answeredAt = record.answeredAt ?? continuationReply.submittedAt;
    if (persistedReply) return { reply: continuationReply, answeredAt };
    await this.persistReply(record, answeredAt, continuationReply, ownedAction);
    return { reply: continuationReply, answeredAt };
  }

  private async persistReply(
    record: QuestionnaireRequestRecord,
    answeredAt: number,
    reply: AskQuestionnaireReplyPayload,
    ownedAction: boolean,
  ): Promise<void> {
    const settled = this.deps.store.settleReply
      ? await this.deps.store.settleReply(record.requestId, answeredAt, reply, {
          requirePending: ownedAction,
        })
      : await this.deps.store.markAnswered(record.requestId, answeredAt, reply);
    if (!settled) {
      throw new LocalQuestionnaireError(
        ownedAction ? 410 : 409,
        ownedAction ? 'QUESTIONNAIRE_NOT_PENDING' : 'QUESTIONNAIRE_ALREADY_ANSWERED',
        'Questionnaire request changed while the reply was being submitted',
      );
    }
  }

  private async processReply(
    answeredRecord: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
    ownedAction: boolean,
  ): Promise<
    Awaited<ReturnType<QuestionnaireOwnedActionLifecycle['processAnswered']>> | undefined
  > {
    try {
      const completed = await this.ownedActionLifecycle.processAnswered(
        answeredRecord,
        reply,
        true,
      );
      if (completed.completed) return completed;
      await this.handleIncompleteReply(answeredRecord, ownedAction, completed);
      return completed;
    } catch (err) {
      // A busy session only defers a ready plugin card; the owner resumes it.
      if (!isDeferredPluginContinuation(answeredRecord, err)) {
        this.deps.emitBusEvent('questionnaire.inject_failed', {
          requestId: answeredRecord.requestId,
          sessionId: answeredRecord.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      const recoverOwnedAction = this.ownedActionRecovery(ownedAction);
      if (recoverOwnedAction) {
        recoverOwnedAction(answeredRecord.requestId);
        return undefined;
      }
      throw new LocalQuestionnaireError(
        503,
        'QUESTIONNAIRE_CONTINUATION_NOT_STARTED',
        `Questionnaire answer was saved, but the continuation could not start: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async handleIncompleteReply(
    record: QuestionnaireRequestRecord,
    ownedAction: boolean,
    completed: Awaited<ReturnType<QuestionnaireOwnedActionLifecycle['processAnswered']>>,
  ): Promise<void> {
    this.deps.emitBusEvent('questionnaire.inject_failed', {
      requestId: record.requestId,
      sessionId: record.sessionId,
      ...(completed.status !== undefined ? { status: completed.status } : {}),
      ...(completed.error ? { error: completed.error } : {}),
    });
    const recoverOwnedAction = this.ownedActionRecovery(ownedAction);
    if (recoverOwnedAction) {
      recoverOwnedAction(record.requestId);
      return;
    }
    throw new LocalQuestionnaireError(
      completed.status ?? 503,
      'QUESTIONNAIRE_CONTINUATION_NOT_STARTED',
      `Questionnaire answer was saved, but the continuation could not start${
        completed.status === undefined ? '.' : ` (HTTP ${completed.status}).`
      }`,
    );
  }

  /**
   * An owned action's saved answer is resumed by its owner's recovery hook.
   * Without one nothing retries it before the next startup reconciliation, so
   * the caller must see the failure instead of an accepted reply.
   */
  private ownedActionRecovery(ownedAction: boolean): ((requestId: string) => void) | undefined {
    return ownedAction ? this.deps.onOwnedActionFailure : undefined;
  }

  private async finishReply(
    answeredRecord: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
    ownedAction: boolean,
    completed:
      | Awaited<ReturnType<QuestionnaireOwnedActionLifecycle['processAnswered']>>
      | undefined,
  ): Promise<void> {
    if (!completed?.completed || !completed.markInjected) return;
    await this.deps.store.markInjected(answeredRecord.requestId, this.deps.nowMs());
    if (completed.admissionMode === 'duplicate') {
      await this.wakeQueueAfterDuplicateResume(answeredRecord);
    }
    if (ownedAction) {
      await this.ownedActionLifecycle.notifyAfterConsumed({
        record: answeredRecord,
        action: { kind: 'reply', reply },
        dispatch: true,
      });
    }
  }

  private async requireReplyRecord(
    requestId: string,
    agentName: string,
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
    if (record.status === 'answered' && !record.injectedAt && record.replyPayload) {
      return record;
    }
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
    return record;
  }
}

export function haveSameAnswers(
  left: AskQuestionnaireReplyPayload,
  right: AskQuestionnaireReplyPayload,
): boolean {
  return JSON.stringify(canonicalAnswers(left)) === JSON.stringify(canonicalAnswers(right));
}

function canonicalAnswers(reply: AskQuestionnaireReplyPayload): Array<{
  stepId: string;
  selectedOptionIds: string[];
  selectedOther: boolean;
  otherText?: string;
  skipped: boolean;
}> {
  return reply.answers
    .map((answer) => ({
      stepId: answer.stepId,
      selectedOptionIds: [...(answer.selectedOptionIds ?? [])].sort(),
      selectedOther: answer.selectedOther === true,
      ...(answer.otherText ? { otherText: answer.otherText } : {}),
      skipped: answer.skipped === true,
      ...(answer.contextImages?.length
        ? {
            contextImages: answer.contextImages.map((image) => ({
              contextId: image.contextId,
              annotationId: image.annotationId,
              sha256: image.sha256,
            })),
          }
        : {}),
    }))
    .sort((left, right) => left.stepId.localeCompare(right.stepId));
}
