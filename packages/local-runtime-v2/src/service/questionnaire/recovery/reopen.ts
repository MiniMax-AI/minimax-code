import { createHash } from 'node:crypto';
import type { AskQuestionnaireRequest } from '@mavis/shared/questionnaire';

import {
  ASYNC_QUESTIONNAIRE_COUNTDOWN_SECONDS,
  type LocalQuestionnaireServiceDeps,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import type { QuestionnaireRequestRecord } from '../../../infra/legacy-db/questionnaire-contracts.js';
import { questionnaireOwnerAgentName } from '../lifecycle/request-lifecycle.js';

export interface ReopenQuestionnaireAfterSafetyRecallInput {
  readonly sessionId: string;
  /** 带着这份回答被撤回的那一轮；和原问卷 id 一起确定新问卷的 id。 */
  readonly turnId: string;
  /** 已回答、但回答被撤回的普通问卷。 */
  readonly requestId: string;
}

/**
 * 内容安审撤回普通问卷的回答后，重开这份问卷。
 *
 * 已回答的原记录不动。新建一份待回答的问卷，把被撤回的答案作为预填。它由 runtime
 * 创建，所以去掉原来的工具调用身份；也不会回到 IM：不复制原来的渠道上下文，启动
 * 恢复重发问卷时渠道投递也会跳过它。
 */
export async function reopenQuestionnaireAfterSafetyRecall(
  deps: Pick<
    LocalQuestionnaireServiceDeps,
    'store' | 'nowMs' | 'publishGlobalEvent' | 'resolveRequestAttribution'
  >,
  input: ReopenQuestionnaireAfterSafetyRecallInput,
): Promise<QuestionnaireRequestRecord | undefined> {
  const source = await deps.store.get(input.requestId);
  const answers = source && reopenableAnswers(source, input.sessionId);
  if (!source || !answers) return undefined;
  const requestId = safetyRecallRequestId(input.turnId, source.requestId);
  const existing = await deps.store.get(requestId);
  if (existing) {
    if (existing.status !== 'pending') return undefined;
    publishAsk(deps, existing, 'recovery');
    return existing;
  }
  const createdAt = deps.nowMs();
  const { request, agentName, responseMode } = buildReopenedRequest(source, {
    requestId,
    createdAt,
    answers,
    attribution: deps.resolveRequestAttribution?.(source.sessionId),
  });
  const record: QuestionnaireRequestRecord = {
    requestId,
    sessionId: source.sessionId,
    ...(agentName ? { agentName } : {}),
    request,
    ...(responseMode ? { responseMode } : {}),
    status: 'pending',
    createdAt,
  };
  await deps.store.upsert(record);
  publishAsk(deps, record, 'created');
  return record;
}

/**
 * The reopened request: a runtime-created copy of the recalled one that keeps
 * the answers as prefill and drops the original tool and wait identity.
 */
function buildReopenedRequest(
  source: QuestionnaireRequestRecord,
  input: {
    readonly requestId: string;
    readonly createdAt: number;
    readonly answers: NonNullable<ReturnType<typeof reopenableAnswers>>;
    readonly attribution?: {
      readonly taskSessionId?: string;
      readonly bunnyMainSessionId?: string;
    };
  },
): {
  request: AskQuestionnaireRequest;
  agentName: string | undefined;
  responseMode: 'async' | undefined;
} {
  const agentName = questionnaireOwnerAgentName(source);
  // The original tool wait is over; a recalled v2 answer starts an independent async request.
  const responseMode = source.responseMode ? ('async' as const) : undefined;
  const request: AskQuestionnaireRequest = {
    ...source.request,
    id: input.requestId,
    status: 'pending',
    createdAt: input.createdAt,
    reopenReason: 'content_recall',
    prefillAnswers: structuredClone(input.answers),
    requester: {
      sessionId: source.sessionId,
      ...(agentName ? { agentName } : {}),
      ...((input.attribution?.taskSessionId ?? source.request.requester?.taskSessionId)
        ? {
            taskSessionId:
              input.attribution?.taskSessionId ?? source.request.requester?.taskSessionId,
          }
        : {}),
      ...((input.attribution?.bunnyMainSessionId ?? source.request.requester?.bunnyMainSessionId)
        ? {
            bunnyMainSessionId:
              input.attribution?.bunnyMainSessionId ?? source.request.requester?.bunnyMainSessionId,
          }
        : {}),
    },
  };
  delete request.tool;
  delete request.responseMode;
  delete request.countdownSeconds;
  delete request.syncWaiting;
  delete request.originTurnRunning;
  delete request.answeredAt;
  delete request.injectedAt;
  delete request.expiresAt;
  delete (request as AskQuestionnaireRequest & { blockingExpiresAt?: number }).blockingExpiresAt;
  if (responseMode) {
    request.responseMode = responseMode;
    request.countdownSeconds = ASYNC_QUESTIONNAIRE_COUNTDOWN_SECONDS;
  }
  return { request, agentName, responseMode };
}

function reopenableAnswers(record: QuestionnaireRequestRecord, sessionId: string) {
  const ordinary =
    (record.request.mode ?? 'questionnaire') === 'questionnaire' &&
    record.request.purpose !== 'goal';
  return record.sessionId === sessionId && record.status === 'answered' && ordinary
    ? record.replyPayload?.answers
    : undefined;
}

function publishAsk(
  deps: Pick<LocalQuestionnaireServiceDeps, 'publishGlobalEvent' | 'resolveRequestAttribution'>,
  record: QuestionnaireRequestRecord,
  deliveryReason: 'created' | 'recovery',
): void {
  const resolved = deps.resolveRequestAttribution?.(record.sessionId);
  const taskSessionId = resolved?.taskSessionId ?? record.request.requester?.taskSessionId;
  const bunnyMainSessionId =
    resolved?.bunnyMainSessionId ?? record.request.requester?.bunnyMainSessionId;
  deps.publishGlobalEvent?.({
    type: 'questionnaire.ask',
    payload: {
      requestId: record.requestId,
      sessionId: record.sessionId,
      agentName: record.agentName,
      request: {
        ...record.request,
        requester: {
          ...record.request.requester,
          sessionId: record.sessionId,
          ...(taskSessionId ? { taskSessionId } : {}),
          ...(bunnyMainSessionId ? { bunnyMainSessionId } : {}),
        },
      },
      deliveryReason,
      ...(taskSessionId ? { taskSessionId } : {}),
      ...(bunnyMainSessionId ? { bunnyMainSessionId } : {}),
    },
  });
}

function safetyRecallRequestId(turnId: string, sourceRequestId: string): string {
  const identity = createHash('sha256')
    .update(turnId)
    .update('\0')
    .update(sourceRequestId)
    .digest('hex')
    .slice(0, 24);
  return `ask_reopen_${identity}`;
}
