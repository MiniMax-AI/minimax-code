import type { SessionAssignment } from '../../session-system/index.js';
import type { AssignmentOptions, AssignmentReportState } from '../contracts.js';
import { lastReply } from '../text-review/task-text.js';

interface ReplySource {
  readonly externalHarness?: AssignmentOptions['externalHarness'];
  readonly facts: {
    messages(sessionId: string, turnId: string): Promise<readonly unknown[]>;
  };
}

/** 继续等待只展示新增片段。回报和核对需读取同一轮的完整答复，再按原规则审查。 */
export async function readRoundReply(
  options: ReplySource,
  sessionId: string,
  turnId: string,
): Promise<string | undefined> {
  if (!turnId) return undefined;
  const ledger = options.externalHarness?.ledger;
  const reply = ledger?.forTurn(sessionId, turnId)?.resultText;
  // 已登记的空结果也是本轮事实，不能回退读取旧消息补成成功。
  if (typeof reply === 'string') return reply;
  const messages = await options.facts.messages(sessionId, turnId);
  return messages.length ? lastReply(messages as Parameters<typeof lastReply>[0]) : undefined;
}

export function assignmentForRound(
  options: AssignmentOptions,
  assignment: SessionAssignment,
  signal: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly state: AssignmentReportState;
  },
): SessionAssignment {
  if (!assignment.external || !signal.turnId) return assignment;
  const row = options.externalHarness?.ledger.forTurn(signal.sessionId, signal.turnId);
  // 后续追问可能已经排队，报告必须展示本轮的结果。
  return {
    ...assignment,
    external: {
      ...assignment.external,
      // 会话结束不等于外部助手完成；缺少该轮账本回执时不能自动放行结案。
      phase: row?.phase ?? (signal.state === 'completed' ? 'unconfirmed' : signal.state),
      errorCode: row?.errorCode ?? undefined,
    },
  };
}
