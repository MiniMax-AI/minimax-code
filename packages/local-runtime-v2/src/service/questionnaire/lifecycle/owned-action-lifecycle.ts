import type {
  AskQuestionnaireReplyPayload,
  AskQuestionnaireRequest,
} from '@mavis/shared/questionnaire';

import type {
  LocalQuestionnaireServiceDeps,
  QuestionnaireOwnedAction,
  QuestionnaireOwnedActionDecision,
  QuestionnaireOwnedActionHandler,
  QuestionnaireOwnedActionInput,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import type { QuestionnaireRequestRecord } from '../../../infra/legacy-db/questionnaire-contracts.js';
import { isDeferredPluginContinuation, OwnedActionDeferredError } from './owned-action-deferral.js';

export interface QuestionnaireAnswerProcessingResult {
  readonly completed: boolean;
  readonly markInjected: boolean;
  readonly admissionMode?: 'started' | 'duplicate' | 'queued';
  readonly status?: number;
  readonly error?: string;
}

type InjectReply = (
  record: QuestionnaireRequestRecord,
  reply: AskQuestionnaireReplyPayload,
  continuationIdentity?: string,
) => Promise<{
  completed: boolean;
  admissionMode?: 'started' | 'duplicate' | 'queued';
  status?: number;
  error?: string;
}>;

export class QuestionnaireOwnedActionLifecycle {
  constructor(
    private readonly deps: Pick<
      LocalQuestionnaireServiceDeps,
      'store' | 'nowMs' | 'emitBusEvent' | 'ownedActionHandler'
    >,
    private readonly injectReply: InjectReply,
  ) {}

  async reconcile(dispatch: boolean): Promise<number> {
    let completed = 0;
    const failures: unknown[] = [];
    const deferred: string[] = [];
    for (const record of await this.deps.store.findOwnedActionsPendingCompletion()) {
      // A host without the Plugin owner (TUI on the same data dir) leaves these to the Desktop.
      if (
        record.request.mode === 'plugin-preparation' &&
        !this.deps.ownedActionHandler?.handles(record)
      ) {
        continue;
      }
      try {
        await this.completePersistedAction(record, dispatch);
        completed += 1;
      } catch (error) {
        if (isDeferredPluginContinuation(record, error)) {
          deferred.push(record.requestId);
          continue;
        }
        failures.push(error);
        this.deps.emitBusEvent('questionnaire.recovery_inject_failed', {
          requestId: record.requestId,
          sessionId: record.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        'Owned Questionnaire action reconciliation remains incomplete',
      );
    }
    // Still owed, so the owner keeps retrying, but nothing failed.
    if (deferred.length > 0) throw new OwnedActionDeferredError(deferred);
    return completed;
  }

  private async completePersistedAction(
    record: QuestionnaireRequestRecord,
    dispatch: boolean,
  ): Promise<void> {
    const action = requirePersistedAction(record);
    if (action.kind === 'reply') {
      const result = await this.processAnswered(record, action.reply, dispatch);
      if (!result.completed) {
        throw new Error(
          result.error ??
            `Owned Questionnaire action did not complete${result.status ? ` (${String(result.status)})` : ''}`,
        );
      }
    } else {
      const decision = await this.route(record, action, dispatch);
      if (decision.kind !== 'handled') {
        throw new Error(`Owned Questionnaire dismiss must be handled for ${record.requestId}`);
      }
    }
    await this.deps.store.markInjected(record.requestId, this.deps.nowMs());
    await this.notifyAfterConsumed({ record, action, dispatch });
  }

  async notifyAfterConsumed(input: QuestionnaireOwnedActionInput): Promise<void> {
    try {
      await this.requireHandler(input.record).afterConsumed?.(input);
    } catch (error) {
      // The durable action and completion marker are already committed. The
      // owner schedules any follow-up retry independently, so this hook is
      // best-effort and must not make the Questionnaire action incomplete.
      // Keep the existing event name stable for log/alert consumers even
      // though the owner-facing hook is now named afterConsumed.
      this.deps.emitBusEvent('questionnaire.after_injected_failed', {
        requestId: input.record.requestId,
        sessionId: input.record.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async processAnswered(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
    dispatch: boolean,
  ): Promise<QuestionnaireAnswerProcessingResult> {
    if (isOwnedQuestionnaireRequest(record.request)) {
      const decision = await this.route(record, { kind: 'reply', reply }, dispatch);
      if (decision.kind === 'handled') {
        return { completed: true, markInjected: true };
      }
      const injected = await this.injectReply(record, reply, decision.continuationIdentity);
      return { ...injected, markInjected: injected.completed };
    }
    const injected = await this.injectReply(record, reply);
    return { ...injected, markInjected: injected.completed };
  }

  route(
    record: QuestionnaireRequestRecord,
    action: QuestionnaireOwnedAction,
    dispatch: boolean,
  ): Promise<QuestionnaireOwnedActionDecision> {
    return this.requireHandler(record).route({ record, action, dispatch });
  }

  /**
   * Owner precondition for a live reply; runs before the answer is persisted.
   * Without a bound owner the reply keeps the existing persisted-then-recover path.
   */
  async validateReply(
    record: QuestionnaireRequestRecord,
    reply: AskQuestionnaireReplyPayload,
  ): Promise<void> {
    const handler = this.deps.ownedActionHandler;
    if (handler?.handles(record)) await handler.validateReply?.(record, reply);
  }

  private requireHandler(record: QuestionnaireRequestRecord): QuestionnaireOwnedActionHandler {
    const handler = this.deps.ownedActionHandler;
    if (!handler?.handles(record)) {
      throw new Error(
        `Questionnaire owned action handler is unavailable for mode ${String(record.request.mode)}`,
      );
    }
    return handler;
  }
}

export function isOwnedQuestionnaireRequest(
  request: Pick<AskQuestionnaireRequest, 'mode'>,
): boolean {
  return (
    request.mode !== undefined &&
    request.mode !== 'questionnaire' &&
    request.mode !== 'feature-enable'
  );
}

function requirePersistedAction(record: QuestionnaireRequestRecord): QuestionnaireOwnedAction {
  if (record.status === 'answered') {
    if (!record.replyPayload) {
      throw new Error(
        `Answered owned Questionnaire reply payload is missing for ${record.requestId}`,
      );
    }
    return { kind: 'reply', reply: record.replyPayload };
  }
  if (record.status === 'dismissed') return { kind: 'dismiss' };
  throw new Error(
    `Owned Questionnaire action ${record.requestId} has unsupported status ${record.status}`,
  );
}
