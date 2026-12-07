import { readThreadGoalKickoffOriginRecord } from '@mavis/goal';
import { isLocallyOriginatedUserSource } from '@mavis/shared/local-user-input';
import {
  isOrdinaryQuestionnaireResponseOrigin,
  isQuestionnaireResponseOrigin,
  isQuestionnaireResponseText,
} from '@mavis/shared/questionnaire';

import type { DisplayMessageRecord } from './repo/contract.js';

/** 被撤回的第一轮所属的目标，以及发起时的描述摘要。 */
export interface RetractedGoalKickoff {
  readonly goalId: string;
  /** 首轮发起时描述的摘要；之后改过描述，摘要就变了。 */
  readonly objectiveDigest: string;
}

/**
 * 被撤回的用户输入回答了什么、发起了什么，在 rewind 删掉展示消息之前从消息上读出。
 * 撤回用它撤销这条输入带来的后果（回答过的问卷重新问，目标第一轮删掉目标），并判断
 * 客户端可以把哪些文字放回输入框。
 */
export interface RetractedInput {
  /** 被撤回的用户输入是哪份普通问卷的回答。 */
  readonly questionnaireRequestId?: string;
  /** 被撤回的用户输入是哪个目标的第一轮。 */
  readonly goalKickoff?: RetractedGoalKickoff;
  /**
   * 本机输入或目标第一轮的展示文字；目标第一轮的文字只在目标删掉后才发布。问卷回答、
   * IM、定时任务和 team 的输入都不带原文。
   */
  readonly lastUserContent?: string;
}

export function describeRetractedInput(message: DisplayMessageRecord | undefined): RetractedInput {
  if (!message) return {};
  const origin = message.sourceContext?.origin;
  if (isOrdinaryQuestionnaireResponseOrigin(origin)) {
    return { questionnaireRequestId: origin.requestId };
  }
  const content = typeof message.msg_content === 'string' ? message.msg_content : undefined;
  const text = content === undefined ? {} : { lastUserContent: content };
  const goalKickoff = readGoalKickoff(origin);
  if (goalKickoff) return { goalKickoff, ...text };
  return content !== undefined && isTypedHere(message.source, origin, content) ? text : {};
}

function isTypedHere(source: string | undefined, origin: unknown, content: string): boolean {
  return (
    isLocallyOriginatedUserSource(source) &&
    !isQuestionnaireResponseOrigin(origin) &&
    !isQuestionnaireResponseText(content)
  );
}

function readGoalKickoff(origin: unknown): RetractedGoalKickoff | undefined {
  const record = readThreadGoalKickoffOriginRecord(origin);
  if (typeof record?.goalId !== 'string' || !record.goalId) return undefined;
  if (typeof record.objectiveDigest !== 'string' || !record.objectiveDigest) return undefined;
  return { goalId: record.goalId, objectiveDigest: record.objectiveDigest };
}
