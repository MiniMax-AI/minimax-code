import type { GlobalEventPublisher } from '@mavis/shared/global-events';

import type { UiRequestBroker, UiRequestBrokerOptions, UiRequestMetrics } from './contracts.js';
import { createUiRequestBroker } from './ui-request-broker.js';

/**
 * One broker per Runtime: the Agent tools raise requests through it and the
 * HTTP reply route settles them. It holds only in-memory pending state, so a
 * restart drops every outstanding request exactly like a closed window does.
 */
export function createRuntimeUiRequestBroker(input: {
  readonly publishGlobalEvent: GlobalEventPublisher;
  readonly metrics?: UiRequestMetrics;
  readonly logger?: UiRequestBrokerOptions['logger'];
  readonly nowMs?: () => number;
  readonly newRequestId?: () => string;
  readonly timeoutMsFor?: UiRequestBrokerOptions['timeoutMsFor'];
  /** Hands the pending state to a v1 host so its reply route can settle it. */
  readonly bind?: (broker: UiRequestBroker) => void;
}): UiRequestBroker {
  const broker = createUiRequestBroker({
    publishGlobalEvent: input.publishGlobalEvent,
    ...(input.metrics ? { metrics: input.metrics } : {}),
    ...(input.logger ? { logger: input.logger } : {}),
    ...(input.nowMs ? { nowMs: input.nowMs } : {}),
    ...(input.newRequestId ? { newRequestId: input.newRequestId } : {}),
    ...(input.timeoutMsFor ? { timeoutMsFor: input.timeoutMsFor } : {}),
  });
  input.bind?.(broker);
  return broker;
}
