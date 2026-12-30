import {
  PLUGIN_PREPARATION_READY_OPTION_ID,
  PLUGIN_PREPARATION_STEP_ID,
  QUESTIONNAIRE_TTL_MS,
  type AskQuestionnairePresentation,
  type AskQuestionnaireRequest,
  type AskUserToolInput,
  type PluginPreparationRequest,
} from '@mavis/shared/questionnaire';

import type { QuestionnaireRequestRecord } from '../../../infra/legacy-db/questionnaire-contracts.js';

export const PLUGIN_PREPARATION_MODE = 'plugin-preparation';

/** Inline card: never replaces the composer and has no step navigation. */
export const PLUGIN_PREPARATION_PRESENTATION: AskQuestionnairePresentation = Object.freeze({
  replaceComposer: false,
  showProgress: false,
  allowBackNavigation: false,
});

/**
 * Synthetic single-step questionnaire carried by every Plugin preparation row
 * so the shared reply validator accepts `{ stepId, selectedOptionIds: ['ready'] }`.
 * The card renders from `modePayload.pluginPreparation`, not from this step.
 */
export function pluginPreparationToolInput(input: {
  readonly title: string;
  readonly question: string;
}): AskUserToolInput {
  return {
    title: input.title,
    steps: [
      {
        id: PLUGIN_PREPARATION_STEP_ID,
        question: input.question,
        options: [{ id: PLUGIN_PREPARATION_READY_OPTION_ID, label: 'Ready' }],
      },
    ],
  };
}

export function readPluginPreparation(
  record: Pick<QuestionnaireRequestRecord, 'request'>,
): PluginPreparationRequest | undefined {
  return record.request.mode === PLUGIN_PREPARATION_MODE
    ? record.request.modePayload?.pluginPreparation
    : undefined;
}

/** Plugin preparation rows carry `expiresAt = createdAt + TTL`; legacy rows fall back to the TTL. */
export function isExpiredPluginPreparation(
  record: Pick<QuestionnaireRequestRecord, 'request' | 'createdAt'>,
  now: number,
): boolean {
  if (record.request.mode !== PLUGIN_PREPARATION_MODE) return false;
  return (record.request.expiresAt ?? record.createdAt + QUESTIONNAIRE_TTL_MS) <= now;
}

export function isLocalPluginPreparationTarget(
  request: Pick<AskQuestionnaireRequest, 'mode' | 'modePayload'>,
): boolean {
  const target = request.modePayload?.pluginPreparation?.targetRuntimeId?.trim();
  return !target || target === 'local';
}
