import type { ObservabilityLogger } from '@mavis/shared/local-runtime-diagnostics/types';

import {
  reportThreadGoalEvalEvent,
  type LocalEvalReporterFactoryLike,
} from './eval-observability.js';
import type { ThreadGoalRuntimeEventSink } from './events.js';

/**
 * Records one safe local Goal decision event in the structured runtime log,
 * together with its best-effort Session Clio outcome. The record shape
 * (`mavis.goal_runtime_event.v1`, `eventType`, `eventAtMs`, `payload`) is what
 * diagnostics and verification read back as the Goal's runtime events.
 */
export function createThreadGoalObservabilityEventSink(
  logger: ObservabilityLogger,
  reporterFactory?: LocalEvalReporterFactoryLike,
): ThreadGoalRuntimeEventSink {
  const goalLogger = logger.child({ component: 'local-runtime.thread-goal' });
  return (event) => {
    const deliveries = reporterFactory
      ? reportThreadGoalEvalEvent(reporterFactory, event)
      : [
          {
            sessionId: event.payload.sessionId,
            trajectory: 'parent' as const,
            outcome: 'not_configured' as const,
          },
        ];
    const payload = event.payload as Record<string, unknown>;
    const child = goalLogger.child({
      sessionId: event.payload.sessionId,
      ...(typeof payload.turnId === 'string' ? { turnId: payload.turnId } : {}),
    });
    child.info('Thread Goal runtime decision', {
      schema: 'mavis.goal_runtime_event.v1',
      eventType: event.type,
      eventAtMs: event.at,
      payload,
      clioDeliveries: deliveries,
    });
  };
}
