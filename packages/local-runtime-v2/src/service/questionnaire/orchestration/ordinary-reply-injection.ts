import type {
  AskQuestionnaireReplyPayload,
  OrdinaryQuestionnaireResponseOrigin,
} from '@mavis/shared/questionnaire';

import type { LocalQuestionnaireServiceDeps } from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import { LocalQuestionnaireError } from '../../../infra/legacy-db/questionnaire-errors.js';
import {
  canQueueReplyBehindActiveTurn,
  queueReplyBehindActiveTurn,
} from '../lifecycle/reply-fallback.js';
import { serializeQuestionnaireResponseMessage } from '@mavis/shared/questionnaire-response';
import type { QuestionnaireRequestRecord } from '../../../infra/legacy-db/questionnaire-contracts.js';
import { reportStartedTurn } from '../../session-system/index.js';

export interface OrdinaryReplyInjectionResult {
  completed: boolean;
  admissionMode?: 'started' | 'duplicate' | 'queued';
  status?: number;
  error?: string;
}

/**
 * Legacy reply delivery (resume Turn, degrading to the queue front behind an
 * active Turn), moved out of the service class unchanged so the class stays
 * inside the local-runtime layout budget. v2 questionnaires use
 * `deliverV2Answer` instead.
 */
export async function injectOrdinaryQuestionnaireReply(
  deps: LocalQuestionnaireServiceDeps,
  record: QuestionnaireRequestRecord,
  reply: AskQuestionnaireReplyPayload,
  continuationIdentityOrAutomatic?: string | boolean,
): Promise<OrdinaryReplyInjectionResult> {
  const message = buildQuestionnaireResponseMessage(deps, record, reply);
  const conversation = deps.conversation;
  if (!conversation) {
    throw new LocalQuestionnaireError(
      503,
      'CONVERSATION_UNAVAILABLE',
      'Runtime Conversation is unavailable for questionnaire reply',
    );
  }
  const resumeUserInput = conversation.ingress.resumeUserInput?.bind(conversation.ingress);
  if (!resumeUserInput) {
    const accepted = await conversation.ingress.submit({
      sessionId: record.sessionId,
      source: 'questionnaire',
      allowQueue: true,
      clientRequestId: `questionnaire-reply:${record.requestId}`,
      dedupeKey: `questionnaire-reply:${record.requestId}`,
      message,
    });
    reportStartedTurn(record.sessionId, accepted?.turnId);
    return { completed: true, admissionMode: 'started' };
  }
  const continuationIdentity = resolveContinuationIdentity(
    record.requestId,
    continuationIdentityOrAutomatic,
  );
  try {
    const admitted = await resumeUserInput({
      sessionId: record.sessionId,
      source: 'questionnaire',
      requestId: record.requestId,
      message,
      ...(continuationIdentity ? { requestedTurnId: continuationIdentity } : {}),
    });
    if (admitted.mode === 'started') reportStartedTurn(record.sessionId, admitted.turnId);
    return { completed: true, admissionMode: admitted.mode };
  } catch (err) {
    if (!canQueueReplyBehindActiveTurn(record, err)) throw err;
    return queueReplyBehindActiveTurn(conversation, record, message);
  }
}

function buildQuestionnaireResponseMessage(
  deps: LocalQuestionnaireServiceDeps,
  record: QuestionnaireRequestRecord,
  reply: AskQuestionnaireReplyPayload,
) {
  return {
    content: serializeQuestionnaireResponseMessage(record.request, reply, deps.resolveLocale?.()),
    attachments: [],
    ...(record.request.mode === 'questionnaire' && record.request.purpose !== 'goal'
      ? {
          origin: {
            kind: 'questionnaire-response',
            requestId: record.requestId,
            mode: 'questionnaire',
            purpose: 'ordinary',
            ...(record.request.requester?.runId?.trim()
              ? { continuedFromTurnId: record.request.requester.runId.trim() }
              : {}),
          } satisfies OrdinaryQuestionnaireResponseOrigin,
        }
      : {}),
    ...(record.request.mode === 'plugin-preparation' && record.request.requester?.runId?.trim()
      ? { origin: { continuedFromTurnId: record.request.requester.runId.trim() } }
      : {}),
    ...(record.originChannelContext ? { channelContext: record.originChannelContext } : {}),
    ...(reply.remoteControl === true ? { remoteControl: true } : {}),
    ...(reply.source === 'automatic_timeout' ? { unattended: true } : {}),
  };
}

function resolveContinuationIdentity(
  requestId: string,
  continuationIdentityOrAutomatic: string | boolean | undefined,
): string | undefined {
  if (typeof continuationIdentityOrAutomatic === 'string') return continuationIdentityOrAutomatic;
  if (continuationIdentityOrAutomatic) return `questionnaire-reply:${requestId}`;
  return undefined;
}
