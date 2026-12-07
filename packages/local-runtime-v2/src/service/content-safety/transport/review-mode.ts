import { logger } from '@mavis/shared/local-runtime-logging';

import type { CommonConfigStore, CommonConfigValue } from '../../model-system/index.js';

/** common_config（Apollo）里的服务端审核开关。 */
export const CONTENT_REVIEW_MODE_CONFIG_KEY = 'agent_desktop_server_content_review';

/** 一次读开关的结论；`reason` 说明为什么交给网关或留在本地。 */
interface ReviewModeAnswer {
  readonly serverReview: boolean;
  readonly reason: 'on' | 'off' | 'not_read' | 'absent' | 'bad_value';
}

export interface ContentReviewModeProbe {
  /** 这一轮是否交给网关审核。只读存储里已有的值，不发请求。 */
  serverReviewEnabled(): boolean;
}

/**
 * 服务端审核开关：托管模型本轮的输入、思考和正文是否交给 biz-gateway 审核。
 *
 * 默认交给网关。key `agent_desktop_server_content_review` 只用来回滚：值为布尔 `false`（或文本
 * `"false"`）时，本轮在桌面端本地送审；`true`、key 不存在、还没读到、读取失败、取值不认识，一律交给网关。
 *
 * 值来自 runtime 的 common_config 存储（`model-system/common-config-store.ts`）：启动时读一次，之后每
 * 27–30 分钟刷新，失败时沿用上次读到的值，还没读到过时从 30 秒起翻倍重试。这里只做同步读取。回滚时先把 key 改成 `false`，等 30 分钟
 * 再加最长一轮的时长，网关才能停审。
 *
 * 结论变化时（包括第一次读）在 runtime 日志里记一条，带是否交给网关和原因，同样的结论不重复记；取值不
 * 认识记 warn。读取失败由存储记 warn。
 */
export function createContentReviewModeProbe(
  config: Pick<CommonConfigStore, 'get'>,
): ContentReviewModeProbe {
  let reported: ReviewModeAnswer['reason'] | undefined;
  return {
    serverReviewEnabled: () => {
      const answer = readAnswer(config.get(CONTENT_REVIEW_MODE_CONFIG_KEY));
      if (answer.reason !== reported) {
        reported = answer.reason;
        report(answer);
      }
      return answer.serverReview;
    },
  };
}

/** Apollo 的值经接口返回时通常已解析成 JSON 布尔，存成文本的 `"true"` / `"false"` 同样认。 */
function readAnswer(entry: CommonConfigValue): ReviewModeAnswer {
  if (entry.state === 'unknown') return { serverReview: true, reason: 'not_read' };
  if (entry.state === 'absent') return { serverReview: true, reason: 'absent' };
  if (entry.value === false || entry.value === 'false')
    return { serverReview: false, reason: 'off' };
  if (entry.value === true || entry.value === 'true') return { serverReview: true, reason: 'on' };
  return { serverReview: true, reason: 'bad_value' };
}

function report(answer: ReviewModeAnswer): void {
  const fields = {
    event: 'content_review_mode',
    server_review: answer.serverReview,
    reason: answer.reason,
  };
  if (answer.reason === 'bad_value') {
    logger.warn(
      fields,
      '[content-safety] server review switch unreadable, reviewing in the gateway',
    );
  } else {
    logger.info(fields, '[content-safety] server review switch');
  }
}
