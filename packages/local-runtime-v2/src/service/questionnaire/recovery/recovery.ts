import { callbackify } from 'node:util';

import { logger } from '../../../infra/logging/logger.js';
import {
  LocalQuestionnaireService,
  type LocalQuestionnaireServiceDeps,
} from '../orchestration/service.js';

export interface LocalQuestionnaireRecoveryHost {
  questionnaireServiceDeps(): LocalQuestionnaireServiceDeps;
  emitBusEvent(type: string, payload: Record<string, unknown>): void;
}

export function startQuestionnaireRecovery(
  host: LocalQuestionnaireRecoveryHost,
  channelRestoreReady?: Promise<void>,
): void {
  callbackify(recoverQuestionnaireOnStartup)(host, channelRestoreReady, (error) => {
    // Recovery reports its own failures as bus events; this only catches a failing reporter.
    if (error)
      logger.warn({ error }, 'Questionnaire startup recovery could not report its outcome');
  });
}

async function recoverQuestionnaireOnStartup(
  host: LocalQuestionnaireRecoveryHost,
  channelRestoreReady: Promise<void> | undefined,
): Promise<void> {
  try {
    await (channelRestoreReady ?? Promise.resolve());
    const stats = await new LocalQuestionnaireService(
      host.questionnaireServiceDeps(),
    ).recoverOnStartup({ trigger: 'startup' });
    if (stats.expired > 0 || stats.reinjected > 0 || stats.reemitted > 0) {
      host.emitBusEvent('questionnaire.recovery', { ...stats });
    }
  } catch (err: unknown) {
    host.emitBusEvent('questionnaire.recovery_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
