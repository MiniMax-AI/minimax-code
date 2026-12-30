import type { GenUiInput } from '@mavis/protocol/local';

import type { AgentHostUserInput } from '../../service/turn-system/index.js';

type GenUiFacts = NonNullable<AgentHostUserInput['genUi']>;
type GenUiPublishPrevious = NonNullable<NonNullable<GenUiFacts['publish']>['previous']>;

/**
 * Runtime 在准入时补充的 GenUI 事实：发布请求对应 widget 的上次发布记录。
 * 只在进程内传递，不属于 DesktopService 契约，客户端不能伪造。
 */
export interface GenUiAdmissionFacts {
  readonly genUiPublishPrevious?: GenUiPublishPrevious;
}

/**
 * 把请求里的 gen_ui 转成随输入保存的附加信息。数量和大小的限流、JSON 校验由 harness 的
 * snapshot 统一执行，这里只做形状映射，保持和其他输入字段一样“随队列冻结”。
 */
export function toGenUiInputFacts(
  genUi: GenUiInput | undefined,
  facts: GenUiAdmissionFacts = {},
): { readonly genUi: GenUiFacts } | undefined {
  if (!genUi) return undefined;
  const states = (genUi.states ?? []).map((state) => ({
    widgetId: state.widgetId,
    title: state.title,
    stateJson: state.stateJson,
  }));
  const publish = genUi.publish
    ? {
        widgetId: genUi.publish.widgetId,
        title: genUi.publish.title,
        ...(genUi.publish.contentSha256 ? { contentSha256: genUi.publish.contentSha256 } : {}),
        ...(facts.genUiPublishPrevious ? { previous: facts.genUiPublishPrevious } : {}),
      }
    : undefined;
  if (states.length === 0 && !publish) return undefined;
  return {
    genUi: { ...(states.length > 0 ? { states } : {}), ...(publish ? { publish } : {}) },
  };
}
