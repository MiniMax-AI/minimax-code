import {
  combineAgentEventObservers,
  type ProductionAgentProductCapabilities,
} from '../../service/turn-system/index.js';
import type { QuotaAutoResumeTurnObserver } from '../../service/quota-auto-resume/index.js';

/**
 * Feeds the auto-resume owner from Turn facts: lifecycle events carry the
 * quota code and tell the owner the user came back, the post-settlement hook
 * is the only place a plan may be recorded, and abandon releases serial in-flight
 * tracking if durable settlement gives up.
 */
export function withQuotaAutoResumeProduct(
  product: ProductionAgentProductCapabilities,
  observer: QuotaAutoResumeTurnObserver,
): ProductionAgentProductCapabilities {
  const baseSettlement = product.turnSettlement;
  return {
    ...product,
    eventObserver: combineAgentEventObservers(product.eventObserver, observer),
    turnSettlement: {
      settle: async (input) => {
        await baseSettlement?.settle(input);
        await observer.settlement.settle(input);
      },
      abandon: async (input) => {
        await baseSettlement?.abandon?.(input);
        await observer.settlement.abandon(input);
      },
    },
  };
}
