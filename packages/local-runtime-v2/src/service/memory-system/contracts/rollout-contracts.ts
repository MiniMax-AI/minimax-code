import type { MemoryReasoningEffort } from '@mavis/config';

import type { SubscriptionPlanResult } from '../../subscription-quota/index.js';

/** 会员接口的订阅事实，直接沿用会员接口的读取结果；`unknown` 表示本次无法确定（未登录、请求失败、账号切换）。 */
export type MemoryAccountPlan = SubscriptionPlanResult;

/** 记忆模型，以及抽取与整理共用的推理强度。 */
export interface MemoryModelChoice {
  readonly modelName: string;
  readonly reasoningEffort: MemoryReasoningEffort;
}

/** 正式版全量上线的一次性处理所需的宿主能力（rollout.ts）。 */
export interface MemoryRolloutOptions {
  /** 读取账号档位；缺失时档位记为 unknown，不关闭记忆。 */
  readonly readPlan?: () => Promise<MemoryAccountPlan>;
  /** 把 V2 生成与使用写成关闭；缺失时档位记为 unknown，不关闭记忆。 */
  readonly disableMemory?: () => Promise<void>;
  /** 当前全局默认模型，格式 `provider/model`；缺失时不设置记忆模型。 */
  readonly defaultModelName?: () => string;
  /** 写入记忆模型与抽取、整理的推理强度；缺失时不设置记忆模型。 */
  readonly setMemoryModel?: (model: MemoryModelChoice) => Promise<void>;
}
