import { SubscriptionQuotaClient } from './subscription-quota.js';
import type {
  SubscriptionPlanReader,
  SubscriptionQuotaOptions,
  SubscriptionQuotaReader,
} from './contracts.js';

/** The Runtime-wide Token Plan quota reader; one instance per Runtime process. */
export function createSubscriptionQuota(
  options: SubscriptionQuotaOptions,
): SubscriptionQuotaReader & SubscriptionPlanReader {
  return new SubscriptionQuotaClient(options);
}
