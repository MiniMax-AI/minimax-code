import {
  parseAskUserConfig,
  resolveAskUserPolicyContext,
  resolveAskUserResponseMode,
  resolveEffectiveAskUserPolicy,
  type AskUserPolicy,
  type AskUserPolicyContext,
} from '@mavis/config';
import { parseBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';
import type { AskQuestionnaireResponseMode, AskUserToolInput } from '@mavis/shared/questionnaire';

import { logger } from '../../../infra/logging/logger.js';
import {
  GOAL_SKIP_AUTO_SELECT_MS,
  type LocalQuestionnaireServiceDeps,
} from '../../../infra/legacy-db/questionnaire-action-contracts.js';

export type QuestionnaireResponseModeDecision =
  | {
      readonly v2: true;
      readonly responseMode: AskQuestionnaireResponseMode;
      readonly effectivePolicy: AskUserPolicy;
      readonly context: AskUserPolicyContext;
      /** The user policy changed what the model asked for (`async`). */
      readonly policyOverridden: boolean;
      /**
       * Goal + `skip` only: the call waits (sync) at most this long, then the
       * runtime answers with each question's recommended option.
       */
      readonly autoSelectAfterMs?: number;
    }
  | {
      readonly v2: false;
      readonly reason: 'not_desktop_runtime' | 'miniapp_session' | 'not_questionnaire_mode';
    };

/**
 * Decides, when ask_user is called, whether this call creates a v2
 * questionnaire and whether it waits (sync) or returns at once (async).
 *
 * Enablement: Desktop (electron) runtime, a Session that is not a Mini App's,
 * and the ordinary questionnaire mode. Everything else keeps the legacy
 * protocol untouched (no response_mode). There is no feature switch. An
 * IM-originated Turn is included: it asks a v2 questionnaire like any other
 * Turn, and a late answer carries the chat the question came from (see
 * `deliverV2Answer`), so it never joins a Turn that replies elsewhere. A Mini
 * App gets the question from its run result (`pendingQuestion`), which exists
 * only once the Turn ends, so a sync wait there would hold the Turn open with
 * nobody able to answer.
 *
 * Policy: config is read now, not at Turn start, so a setting changed
 * mid-Turn applies to the next question. Plan comes from the Turn's session
 * interaction mode (the same fact the <ask-user-policy> reminder reads; entering
 * or leaving Plan always ends the Turn, so it cannot change mid-Turn). Goal
 * comes from the v2 Goal owner via `isGoalActive`, the same row the reminder
 * reads; a failed read counts as "not in Goal", matching the reminder.
 */
function resolveEffectiveResponseMode(
  input: {
    readonly coordinator: boolean;
    readonly toolInput: AskUserToolInput;
  },
  context: AskUserPolicyContext,
  effectivePolicy: AskUserPolicy,
): { responseMode: AskQuestionnaireResponseMode; autoSelectAfterMs?: number } {
  if (input.coordinator && !input.toolInput.browserHandoffId) {
    return { responseMode: 'async', autoSelectAfterMs: undefined };
  }
  return resolvePolicyResponseMode(context, effectivePolicy, input.toolInput.async);
}

export async function decideQuestionnaireResponseMode(
  deps: Pick<
    LocalQuestionnaireServiceDeps,
    'responseModeEnabled' | 'configGetter' | 'isGoalActive' | 'isCoordinatorAgent'
  > &
    Partial<Pick<LocalQuestionnaireServiceDeps, 'getSessionById'>>,
  input: {
    readonly sessionId: string;
    readonly agentName?: string;
    readonly toolInput: AskUserToolInput;
    readonly fromMiniAppSession?: boolean;
    readonly planActive: boolean;
  },
): Promise<QuestionnaireResponseModeDecision> {
  const mode = input.toolInput.mode ?? 'questionnaire';
  const skip = (
    reason: Extract<QuestionnaireResponseModeDecision, { v2: false }>['reason'],
  ): QuestionnaireResponseModeDecision => {
    logger.info(
      { sessionId: input.sessionId, mode, reason },
      'ask_user uses the legacy questionnaire protocol',
    );
    return { v2: false, reason };
  };
  if (deps.responseModeEnabled !== true) return skip('not_desktop_runtime');
  if (input.fromMiniAppSession === true) return skip('miniapp_session');
  if (mode !== 'questionnaire') return skip('not_questionnaire_mode');

  const goalActive = input.planActive ? false : await isGoalActive(deps, input.sessionId);
  const coordinator = await isCoordinatorMainConversation(deps, input.sessionId, input.agentName);
  const context = resolveAskUserPolicyContext({ planActive: input.planActive, goalActive });
  const config = parseAskUserConfig({ askUser: readAskUserConfig(deps, input.sessionId) });
  const effectivePolicy = resolveEffectiveAskUserPolicy(config, context);
  const { responseMode, autoSelectAfterMs } = resolveEffectiveResponseMode(
    { coordinator, toolInput: input.toolInput },
    context,
    effectivePolicy,
  );
  const requestedMode: AskQuestionnaireResponseMode =
    input.toolInput.async === true ? 'async' : 'sync';
  const policyOverridden = requestedMode !== responseMode;
  // Omitted and `false` both run sync, so `requestedAsync` records both as
  // false and an eval cannot tell "the model chose sync" from "the model never
  // considered async". `asyncParam` keeps the three cases apart; it is a string
  // so log queries match readable values. `requestedAsync` stays for existing
  // queries.
  const asyncParam: 'true' | 'false' | 'omitted' = describeAsyncParam(input.toolInput.async);
  logger.info(
    {
      sessionId: input.sessionId,
      askUserContext: context,
      effectivePolicy,
      asyncParam,
      requestedAsync: input.toolInput.async === true,
      responseMode,
      policyOverridden,
      ...(autoSelectAfterMs !== undefined ? { autoSelectAfterMs } : {}),
    },
    'ask_user response mode decided',
  );
  return {
    v2: true,
    responseMode,
    effectivePolicy,
    context,
    policyOverridden,
    ...(autoSelectAfterMs !== undefined ? { autoSelectAfterMs } : {}),
  };
}

/**
 * Goal + skip waits in the Turn for at most GOAL_SKIP_AUTO_SELECT_MS, then
 * the runtime answers with the recommended options. Answering at once (the
 * async result) made models present the recommended option as the user's
 * choice; legacy Goal questionnaires likewise adopted it only after a timeout.
 */
function resolvePolicyResponseMode(
  context: AskUserPolicyContext,
  effectivePolicy: AskUserPolicy,
  requestedAsync: AskUserToolInput['async'],
): { responseMode: AskQuestionnaireResponseMode; autoSelectAfterMs?: number } {
  if (context === 'goal' && effectivePolicy === 'skip') {
    return { responseMode: 'sync', autoSelectAfterMs: GOAL_SKIP_AUTO_SELECT_MS };
  }
  return { responseMode: resolveAskUserResponseMode(effectivePolicy, requestedAsync) };
}

function describeAsyncParam(value: AskUserToolInput['async']): 'true' | 'false' | 'omitted' {
  if (value === true) return 'true';
  if (value === false) return 'false';
  return 'omitted';
}

/**
 * A broken config read must not fail the ask_user call. It falls back to the
 * default policies, which the Turn-start reminder also falls back to, so the
 * two agree and no setting is invented.
 */
function readAskUserConfig(
  deps: Pick<LocalQuestionnaireServiceDeps, 'configGetter'>,
  sessionId: string,
): unknown {
  try {
    return deps.configGetter().askUser;
  } catch (error) {
    logger.warn(
      { sessionId, reason: 'config_read_failed', err: error },
      'ask_user config read failed; using default ask_user policies',
    );
    return undefined;
  }
}

async function isGoalActive(
  deps: Pick<LocalQuestionnaireServiceDeps, 'isGoalActive'>,
  sessionId: string,
): Promise<boolean> {
  try {
    return (await deps.isGoalActive?.(sessionId)) === true;
  } catch (error) {
    logger.warn(
      { sessionId, reason: 'goal_read_failed', err: error },
      'ask_user goal lookup failed; treating the call as outside Goal',
    );
    return false;
  }
}

function isDelegatedOrScheduledPurpose(purpose: string | undefined): boolean {
  if (!purpose) return false;
  if (parseBunnyAssignmentPurpose(purpose) !== undefined) return true;
  return /^(?:local-task:|local-background-task:|team-plan:|cron:)/u.test(purpose);
}

function isNonRootOrDelegatedSession(session: {
  readonly archived?: boolean;
  readonly sessionType?: string;
  readonly parentSessionId?: string | null;
  readonly sessionKind?: string;
  readonly purpose?: string;
}): boolean {
  if (session.archived === true) return true;
  if (session.sessionType !== undefined && session.sessionType !== 'root') return true;
  if (session.parentSessionId || session.sessionKind === 'task') return true;
  return isDelegatedOrScheduledPurpose(session.purpose);
}

async function isCoordinatorMainConversation(
  deps: Pick<LocalQuestionnaireServiceDeps, 'isCoordinatorAgent'> &
    Partial<Pick<LocalQuestionnaireServiceDeps, 'getSessionById'>>,
  sessionId: string,
  agentName: string | undefined,
): Promise<boolean> {
  if (!(await isCoordinator(deps, agentName, sessionId))) return false;
  try {
    const session = await deps.getSessionById?.(sessionId);
    if (!session) return true;
    if (isNonRootOrDelegatedSession(session)) return false;
    if (
      session.agentName &&
      session.agentName !== agentName &&
      !(await isCoordinator(deps, session.agentName, sessionId))
    ) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

async function isCoordinator(
  deps: Pick<LocalQuestionnaireServiceDeps, 'isCoordinatorAgent'>,
  agentName: string | undefined,
  sessionId?: string,
): Promise<boolean> {
  try {
    return (await deps.isCoordinatorAgent?.(agentName, sessionId)) === true;
  } catch {
    return false;
  }
}
