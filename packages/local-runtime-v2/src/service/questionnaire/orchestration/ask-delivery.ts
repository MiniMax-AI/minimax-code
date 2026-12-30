import { settleInBackground } from '../../../infra/async/settle.js';
import type {
  LocalQuestionnaireServiceDeps,
  QuestionnaireAskDeliveryReason,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';
import type { QuestionnaireRequestRecord } from '../../../infra/legacy-db/questionnaire-contracts.js';
import { isExternalPermission } from '../response-mode/v2-state.js';
import { projectQuestionnaireRecord } from './request-view.js';

type AskDeliveryDeps = Pick<
  LocalQuestionnaireServiceDeps,
  | 'publishGlobalEvent'
  | 'onQuestionnaireAsk'
  | 'emitBusEvent'
  | 'syncWaits'
  | 'resolveRequestAttribution'
>;

/**
 * Ask fan-out split out of the service class to keep it inside the
 * local-runtime layout budget: publish the global `questionnaire.ask` event
 * and run the best-effort channel delivery hook.
 *
 * Channel delivery never holds up the caller: creating a questionnaire and
 * startup recovery return once the event is published, and a delivery that
 * later rejects is reported as `questionnaire.delivery_failed`.
 */
export function emitQuestionnaireAsk(
  deps: AskDeliveryDeps,
  record: QuestionnaireRequestRecord,
  deliveryReason: QuestionnaireAskDeliveryReason = 'created',
): void {
  const projected = projectQuestionnaireRecord(deps, record).request;
  const requester = projected.requester;
  deps.publishGlobalEvent?.({
    type: 'questionnaire.ask',
    payload: {
      requestId: record.requestId,
      sessionId: record.sessionId,
      agentName: record.agentName,
      request: projected,
      deliveryReason,
      ...(requester?.taskSessionId ? { taskSessionId: requester.taskSessionId } : {}),
      ...(requester?.bunnyMainSessionId
        ? { bunnyMainSessionId: requester.bunnyMainSessionId }
        : {}),
    },
  });
  // 接管任务可保留原聊天作为汇报地址，不能把本机操作、计费选项或桌面插件准备卡发到那里。
  if (isExternalPermission(record) || record.request.mode === 'plugin-preparation') return;
  const delivery = deps.onQuestionnaireAsk?.(record, deliveryReason);
  settleInBackground(reportAskDeliveryFailure(deps, record, delivery));
}

async function reportAskDeliveryFailure(
  deps: AskDeliveryDeps,
  record: QuestionnaireRequestRecord,
  delivery: unknown,
): Promise<void> {
  try {
    await delivery;
  } catch (err) {
    deps.emitBusEvent('questionnaire.delivery_failed', {
      requestId: record.requestId,
      sessionId: record.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
