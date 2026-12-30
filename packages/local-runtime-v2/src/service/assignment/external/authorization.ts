import {
  EXTERNAL_PERMISSION_PREFIX,
  isOrdinaryQuestionnaireResponseOrigin,
  isQuestionnaireResponseOrigin,
} from '@mavis/shared/questionnaire';
import { HarnessError } from '../../external-harness/index.js';
import type { QuestionnaireRequestRecord } from '../../questionnaire/index.js';
import type { DisplayMessageRecord } from '../../session-system/index.js';
import type { AssignmentCreateInput, AssignmentOptions } from '../contracts.js';

type RequestSource = Pick<
  AssignmentCreateInput,
  'callerSessionId' | 'callerTurnId' | 'trigger' | 'originChannel'
>;

function refuse(): never {
  throw new HarnessError(
    'explicit_request_required',
    '未核实本机用户请求，未发送。仅接受本机用户消息或本机普通问卷回答，远控、聊天渠道、自动超时回答或归档会话均不可授权。',
  );
}

// 工具参数来自整轮上下文。混入远控、IM、无值守自动回答或其他不可信来源时，拒绝外发。
function untrusted(message: DisplayMessageRecord): boolean {
  const context = message.sourceContext;
  return (
    context?.remoteControl === true ||
    context?.unattended === true ||
    Boolean(context?.channelContext) ||
    Boolean(message.source?.startsWith('channel:')) ||
    (message.role === 'user' && message.source !== 'api' && message.source !== 'questionnaire')
  );
}

function isValidLocalAnswer(
  reply: NonNullable<QuestionnaireRequestRecord['replyPayload']>,
  requestId: string,
): boolean {
  return (
    reply.requestId === requestId &&
    reply.fromLocalDesktop === true &&
    !reply.remoteControl &&
    reply.source !== 'automatic_timeout' &&
    reply.answers.some(
      (answer) =>
        !answer.skipped &&
        (answer.selectedOptionIds.length > 0 ||
          (answer.selectedOther && Boolean(answer.otherText?.trim()))),
    )
  );
}

function requireLocalOrdinaryAnswer(record: QuestionnaireRequestRecord | null, sessionId: string) {
  if (
    !record ||
    record.sessionId !== sessionId ||
    record.request.requester?.sessionId !== sessionId ||
    record.originChannelContext ||
    record.status !== 'answered' ||
    record.request.mode !== 'questionnaire' ||
    record.request.purpose
  )
    refuse();
  const reply = record.replyPayload;
  if (!reply || !isValidLocalAnswer(reply, record.requestId)) refuse();
  return { request: record.request, reply };
}

async function verifyAsyncQuestionnaireAnswer(
  questions: AssignmentOptions['dispatchQuestions'],
  sessionId: string,
  agentName: string,
  answer: DisplayMessageRecord,
): Promise<void> {
  if (!questions?.get) refuse();
  const origin = answer.sourceContext?.origin;
  if (!isOrdinaryQuestionnaireResponseOrigin(origin) || !origin.continuedFromTurnId) refuse();
  const record = await questions.get({ agentName, requestId: origin.requestId });
  const { request } = requireLocalOrdinaryAnswer(record, sessionId);
  if (
    record?.requestId !== origin.requestId ||
    request.requester?.runId !== origin.continuedFromTurnId
  )
    refuse();
}

function verifySyncQuestionnaireRecords(
  records: readonly QuestionnaireRequestRecord[],
  sessionId: string,
  turnId: string,
): void {
  for (const record of records) {
    const { request } = requireLocalOrdinaryAnswer(record, sessionId);
    if (record.responseMode !== 'sync' || request.requester?.runId !== turnId) refuse();
  }
}

function userTurnText(users: readonly DisplayMessageRecord[]): string {
  return users
    .map((m) => m.editContent ?? m.msg_content ?? m.msgContent ?? m.content)
    .filter((text): text is string => typeof text === 'string')
    .join('\n')
    .trim();
}

/**
 * 校验本轮是否由可信本机用户消息或本机普通问卷回答触发。
 * 本机普通问卷获得真实用户有效回答（含仅填写“其他”）后直接放行非按次计费外部助手，
 * 不再弹出第二张阻塞确认卡；外部权限卡不参与扫描，避免同轮多任务派发互相污染。
 */
export async function verifyExternalDispatchSource(
  options: AssignmentOptions,
  input: RequestSource,
): Promise<{
  readonly messages: readonly DisplayMessageRecord[];
  readonly userText: string;
}> {
  if (input.trigger !== 'user' || input.originChannel || !input.callerTurnId) refuse();
  const sessionId = input.callerSessionId;
  const turnId = input.callerTurnId;
  const questions = options.dispatchQuestions;
  const [messages, syncRecords] = await Promise.all([
    options.facts.messages(sessionId, turnId),
    questions?.syncForTurn ? questions.syncForTurn(sessionId, turnId) : Promise.resolve([]),
  ]);
  if (messages.some(untrusted)) refuse();
  const users = messages.filter((m) => m.role === 'user');
  const userText = userTurnText(users);
  if (!userText) refuse();

  await verifyTurnQuestionnaires(options, { sessionId, turnId, users, syncRecords });
  return { messages, userText };
}

async function verifyTurnQuestionnaires(
  options: AssignmentOptions,
  input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly users: readonly DisplayMessageRecord[];
    readonly syncRecords: readonly QuestionnaireRequestRecord[];
  },
): Promise<void> {
  const { sessionId, turnId, users, syncRecords } = input;
  const answers = users.filter(
    (m) => m.source === 'questionnaire' || isQuestionnaireResponseOrigin(m.sourceContext?.origin),
  );
  // 跳过外部权限卡（EXTERNAL_PERMISSION_PREFIX），防止同轮多外部任务审批记录互相污染。
  const ordinarySync = syncRecords.filter(
    (record) => !record.request.requester?.toolCallId?.startsWith(EXTERNAL_PERMISSION_PREFIX),
  );
  if (!answers.length && !ordinarySync.length) return;
  const session = await options.sessions.get(sessionId);
  if (!session || session.archived) refuse();
  for (const answer of answers) {
    await verifyAsyncQuestionnaireAnswer(
      options.dispatchQuestions,
      sessionId,
      session.agentName,
      answer,
    );
  }
  verifySyncQuestionnaireRecords(ordinarySync, sessionId, turnId);
}
