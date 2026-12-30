import {
  createSubscriptionQuota,
  type SubscriptionPlanReader,
  type SubscriptionPlanResult,
  type SubscriptionQuotaOptions,
  type SubscriptionQuotaReader,
} from '../../subscription-quota/index.js';
import type { MemoryModelQuota } from '../contracts.js';

export type MemorySubscriptionQuotaOptions = SubscriptionQuotaOptions;

/**
 * Memory's view of the shared Token Plan quota reader. The Runtime owns the
 * account request; Memory only projects the remaining share of both windows.
 */
export class MemorySubscriptionQuota {
  private readonly quota: SubscriptionQuotaReader & SubscriptionPlanReader;

  constructor(options: MemorySubscriptionQuotaOptions) {
    this.quota = createSubscriptionQuota(options);
  }

  async read(
    modelName: string,
    options?: { readonly bypassCache?: boolean },
  ): Promise<MemoryModelQuota> {
    const result = await this.quota.read(modelName, options);
    if (result.status === 'available') {
      return {
        status: 'available',
        fiveHour: result.windows.fiveHour.remainingPercent,
        weekly: result.windows.weekly.remainingPercent,
      };
    }
    return result;
  }

  /** 账户订阅档位事实，供上线时的一次性默认处理判断最低档（memory-system/rollout.ts）。 */
  readPlan(): Promise<SubscriptionPlanResult> {
    return this.quota.readPlan();
  }
}
