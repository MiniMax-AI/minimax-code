import type { ModelContextAssemblyCtx, TurnAssemblyCtx } from '@mavis/agent-runtime';

import type { SessionContext } from '../contracts/session.js';
import type { AgentHostRunInput } from './contracts.js';
import { PROMPT_OVERRIDE_REMINDERS_OFF_KEY } from './preparation/prompt-override-turn-fields.js';
import { isLightweightRootSession } from './preparation/session-read.js';
import type {
  AgentExecutionSnapshot,
  AgentHostCanonicalUserInput,
  CredentialedTurnPreparation,
} from './preparation/contracts.js';

const AGENT_CONFIG_ALLOWLIST = [
  'system_prompt',
  'tools',
  'skills',
  'hooks',
  'permission_policy',
  'team',
  'title',
  'description',
  'memories',
  'persona',
  'display_name',
  'timezone',
  'locale',
  'agent_id',
  'system_reminders',
  'subagent_types',
  'creation_source',
  'background_task_enabled',
  'resourceAgentName',
  'builtinCapabilities',
  'computerUseActive',
  'hostCapabilityNeedsTools',
  'computerUseGrantable',
  'operatorToolsBlocked',
  'desktopPluginSkills',
  'ptc_enabled',
  'capability_ceiling',
  'agent_profile',
  PROMPT_OVERRIDE_REMINDERS_OFF_KEY,
] as const;

const MODEL_ALLOWLIST = [
  'provider',
  'provider_id',
  'providerId',
  'model_id',
  'modelId',
  'variant',
  'thinking_level',
  'thinkingLevel',
  'base_url',
  'baseUrl',
  'capabilities',
  'context_window',
  'contextWindow',
  'max_tokens',
  'maxTokens',
] as const;

export class AgentHostAssemblyContextValidationError extends Error {
  override readonly name = 'AgentHostAssemblyContextValidationError';

  constructor(readonly field: 'base_url' | 'baseUrl') {
    super(`AgentHost assembly context ${field} is not a secret-free URL.`);
  }
}

export function createSecretFreeTurnAssemblyContext<TAgent extends AgentExecutionSnapshot>(scope: {
  readonly input: AgentHostRunInput;
  readonly session: SessionContext;
  readonly agent: TAgent;
  readonly preparation: CredentialedTurnPreparation;
  readonly history: TurnAssemblyCtx['history'];
  readonly canonicalUserInput: AgentHostCanonicalUserInput;
  readonly plan?: TurnAssemblyCtx['plan'];
}): TurnAssemblyCtx {
  const { input, canonicalUserInput } = scope;
  const sideChat = isSideChatSession(scope.session);
  const { plan: _modelPlan, ...context } = createSecretFreeModelContextAssemblyContext({
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    session: scope.session,
    agent: scope.agent,
    preparation: scope.preparation,
    history: scope.history,
    ...(scope.plan ? { plan: scope.plan } : {}),
  });
  void _modelPlan;
  const turnIntent = projectTurnIntent(input.request.provenance);
  const outputSchema =
    input.request.outputContract?.type === 'json_schema'
      ? input.request.outputContract.schema
      : undefined;
  return {
    ...context,
    userInput: { text: canonicalUserInput.text },
    // A continuation re-enters the loop without appending a message, so this
    // Turn renders no user prompt prefix that has to reach the model.
    directUserInput: isDirectUserInput(input.request),
    sendsUserMessage: input.request.executionMode !== 'continuation',
    ...nextStepContext(input, scope.session, sideChat, turnIntent?.kind),
    ...(outputSchema !== undefined || scope.preparation.outputRevisionInstruction !== undefined
      ? {
          outputContract: {
            ...(outputSchema === undefined ? {} : { schema: outputSchema }),
            ...(scope.preparation.outputRevisionInstruction === undefined
              ? {}
              : { revisionInstruction: scope.preparation.outputRevisionInstruction }),
          },
        }
      : {}),
    ...(turnIntent ? { turnIntent } : {}),
    ...(scope.plan ? { plan: scope.plan } : {}),
  };
}

/**
 * The session record is the source of truth: a promoted SideChat keeps the
 * sidechat_mode marker in its history but becomes visible. Same rule as
 * isConversationMutationEligibleSession.
 */
function isSideChatSession(session: SessionContext): boolean {
  return Boolean(session.sideChatOrigin) && session.visibility === 'hidden';
}

export function createSecretFreeModelContextAssemblyContext<
  TAgent extends AgentExecutionSnapshot,
>(scope: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly session: SessionContext;
  readonly agent: TAgent;
  readonly preparation: CredentialedTurnPreparation;
  readonly history: ModelContextAssemblyCtx['history'];
  readonly plan?: ModelContextAssemblyCtx['plan'];
}): ModelContextAssemblyCtx {
  const { sessionId, turnId, session, agent, preparation, history } = scope;
  const model = projectResolvedModel(preparation);
  const sideChat = isSideChatSession(session);
  const plan =
    scope.plan ?? (session.interactionMode === 'plan' ? { active: true as const } : undefined);
  return {
    sessionId,
    turnId,
    agentName: agent.agentName,
    workspaceDir: session.workspaceDir,
    nextStepSessionEligible: isNextStepSession(session, sideChat),
    agentConfig: {
      ...projectAllowedFields(preparation.agentConfig, AGENT_CONFIG_ALLOWLIST),
      model,
      // Secret-free advisor binding: the tool catalog offers the advisor tool only with it,
      // and the advisor tool reads its model group from it.
      ...(preparation.advisor ? { advisor: { ...preparation.advisor } } : {}),
      ...(isLightweightRootSession(session) ? { lightweightRoot: true } : {}),
    },
    model,
    history,
    ...(plan ? { plan } : {}),
    ...(session.miniAppOrigin
      ? { sessionOrigin: { miniApp: { pluginId: session.miniAppOrigin.pluginId } } }
      : {}),
  };
}

function projectTurnIntent(
  provenance: AgentHostRunInput['request']['provenance'],
): TurnAssemblyCtx['turnIntent'] | undefined {
  const cloudHandoff = readRecord(provenance.sourceContext?.cloudHandoff);
  if (cloudHandoff.trigger === 'slash') {
    return { kind: 'cloud-handoff', attributes: { trigger: 'slash' } };
  }

  // The Goal verifier child is an ordinary `task` delegation; the run id in its
  // origin is what lets the host attach the verification contract and this
  // run's execution caps to that one Turn.
  if (provenance.source === 'task') {
    return projectGoalVerifierIntent(readRecord(provenance.sourceContext?.origin));
  }
  if (provenance.source === 'code_review') {
    return projectCodeReviewIntent(readRecord(provenance.sourceContext?.review));
  }
  return undefined;
}

function projectGoalVerifierIntent(
  origin: Readonly<Record<string, unknown>>,
): TurnAssemblyCtx['turnIntent'] | undefined {
  const verifier = readRecord(origin.goalVerifier);
  if (
    typeof verifier.runId !== 'string' ||
    verifier.runId.trim().length === 0 ||
    typeof verifier.profile !== 'string' ||
    verifier.profile.trim().length === 0
  ) {
    return undefined;
  }
  return {
    kind: 'goal-verifier',
    attributes: { runId: verifier.runId, profile: verifier.profile },
  };
}

function projectCodeReviewIntent(
  review: Readonly<Record<string, unknown>>,
): TurnAssemblyCtx['turnIntent'] | undefined {
  if (
    review.scope !== 'local_changes' ||
    !['slash', 'natural_language', 'subagent'].includes(String(review.trigger))
  ) {
    return undefined;
  }
  return {
    kind: 'code-review',
    attributes: {
      trigger: String(review.trigger),
      scope: 'local_changes',
    },
  };
}

function projectResolvedModel(
  preparation: CredentialedTurnPreparation,
): Readonly<Record<string, unknown>> {
  const configured = readRecord(preparation.agentConfig.model);
  const resolved = preparation.llm.model;
  const projected = projectAllowedFields(configured, MODEL_ALLOWLIST);
  return {
    ...projected,
    provider: resolved.provider,
    model_id: resolved.id,
    context_window: resolved.contextWindow,
    max_tokens: resolved.maxTokens,
  };
}

function projectAllowedFields<const TKey extends string>(
  input: Readonly<Record<string, unknown>>,
  allowlist: readonly TKey[],
): Readonly<Record<string, unknown>> {
  const entries = allowlist.flatMap((key) => {
    const value = input[key];
    return value === undefined || isSensitiveConfigKey(key)
      ? []
      : ([[key, projectConfigValue(key, value)]] as const);
  });
  return Object.fromEntries(entries);
}

function projectConfigValue(key: string, value: unknown): unknown {
  return isBaseUrlKey(key) ? validateSecretFreeBaseUrl(key, value) : projectNestedConfig(value);
}

function projectNestedConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(projectNestedConfig);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, nested]) =>
      isSensitiveConfigKey(key) ? [] : [[key, projectConfigValue(key, nested)]],
    ),
  );
}

function validateSecretFreeBaseUrl(field: 'base_url' | 'baseUrl', value: unknown): string {
  try {
    if (typeof value !== 'string') throw new TypeError('Base URL must be a string.');
    const parsed = new URL(value);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new TypeError('Base URL contains non-public URL components.');
    }
    return value;
  } catch {
    throw new AgentHostAssemblyContextValidationError(field);
  }
}

function isBaseUrlKey(key: string): key is 'base_url' | 'baseUrl' {
  return key === 'base_url' || key === 'baseUrl';
}

function isSensitiveConfigKey(key: string): boolean {
  const normalized = key.replaceAll(/[_-]/gu, '').toLowerCase();
  if (normalized === 'maxtokens') return false;
  return (
    normalized === 'token' ||
    normalized.endsWith('token') ||
    normalized.endsWith('tokens') ||
    ['apikey', 'authorization', 'secret', 'password', 'credential', 'privatekey'].some((fragment) =>
      normalized.includes(fragment),
    )
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

/** The turn's input came through an IM channel, directly or in a queued batch. */
export function arrivedThroughChannel(request: AgentHostRunInput['request']): boolean {
  return Boolean(
    request.input.channelContext ||
    request.input.queuedMessages?.some((message) => message.channelContext),
  );
}

/**
 * Foreground local user input (send, questionnaire answer, edited resend, or continuation) to an
 * ordinary visible conversation. Reuses `isForegroundUserConversationInput` for the shared source,
 * channel, input-origin, and Goal-questionnaire baseline, then layers Computer Use's stricter
 * local-attendance, `sourceContext.origin` allowlist, and per-member batch checks (Canvas keeps
 * the broader `isForegroundUserConversationInput` rule so local Mini App / background turns on the
 * same desktop session retain document rules).
 */
export function isComputerUseDefaultEligible(
  session: SessionContext,
  request: AgentHostRunInput['request'],
): boolean {
  if (
    !isSessionComputerUseDefaultEligible(session) ||
    !isComputerUseDefaultInputEligible(request)
  ) {
    return false;
  }
  const members = request.immediateSendBatch?.members;
  if (!members || members.length === 0) return true;
  return members.every((member) =>
    isComputerUseDefaultInputEligible({ input: member.input, provenance: member.provenance }),
  );
}

/**
 * Whether a Turn that already carries `computer_*` tools has a person watching at this desktop who
 * can answer a first-time setup card (`computerUseAttended`). Preserves the exact pre-MR top-level
 * `api` rule (`steering-requeue.ts` and `queueRoutingProvenance` already compute the envelope
 * `remoteControl` and `unattended` marks for requeued batches).
 */
export function isComputerUseAttendedTurn(
  session: SessionContext,
  request: AgentHostRunInput['request'],
): boolean {
  const context = readRecord(request.provenance.sourceContext);
  return (
    isSessionComputerUseDefaultEligible(session) &&
    request.executionMode !== 'continuation' &&
    request.provenance.source === 'api' &&
    context.remoteControl !== true &&
    context.unattended !== true &&
    !hasExternalInputOrigin(request)
  );
}

function isSessionComputerUseDefaultEligible(session: SessionContext): boolean {
  return (
    session.sessionKind === 'conversation' &&
    !session.originCronId &&
    session.visibility !== 'hidden' &&
    !session.archived
  );
}

function isComputerUseDefaultInputEligible(
  request: Pick<AgentHostRunInput['request'], 'executionMode' | 'input' | 'provenance'>,
): boolean {
  if (!isForegroundUserConversationInput(request as AgentHostRunInput['request'])) return false;
  const { source, sourceContext } = request.provenance;
  if ((request.executionMode === 'continuation') !== (source === 'turn-continuation')) return false;
  const context = readRecord(sourceContext);
  return (
    !hasDisallowedTurnProvenanceContext(context) &&
    isAllowedComputerUseOrigin(source, context.origin)
  );
}

function hasDisallowedTurnProvenanceContext(context: Readonly<Record<string, unknown>>): boolean {
  return (
    context.remoteControl === true ||
    context.unattended === true ||
    isRecord(context.channelContext)
  );
}

/**
 * Positive admission only: an unlisted `sourceContext.origin` on `api` or `questionnaire` fails
 * closed so a new machine producer cannot silently inherit local desktop control.
 */
function isAllowedComputerUseOrigin(source: string, origin: unknown): boolean {
  if (origin === undefined) return true;
  if (source === 'questionnaire') return isOrdinaryQuestionnaireAnswerOrigin(origin);
  if (source === 'api') {
    return isOrdinaryQuestionnaireAnswerOrigin(origin) || isUndeliveredRetryOrigin(origin);
  }
  return false;
}

function isUndeliveredRetryOrigin(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    value.kind === 'undelivered_retry' &&
    hasNonEmptyStringField(value, 'message_id')
  );
}

/**
 * Shape check for `@mavis/shared/questionnaire`'s `OrdinaryQuestionnaireResponseOrigin`, kept
 * self-contained so the AgentHost orchestration core stays free of product-package imports.
 */
function isOrdinaryQuestionnaireAnswerOrigin(value: unknown): boolean {
  if (!isRecord(value) || !hasNonEmptyStringField(value, 'requestId')) return false;
  if (
    value.kind !== 'questionnaire-response' ||
    value.mode !== 'questionnaire' ||
    value.purpose !== 'ordinary'
  ) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 4 || (keys.length === 5 && hasNonEmptyStringField(value, 'continuedFromTurnId'))
  );
}

function hasNonEmptyStringField(record: Readonly<Record<string, unknown>>, key: string): boolean {
  const field = record[key];
  return typeof field === 'string' && field.length > 0;
}

function isDirectUserInput(request: AgentHostRunInput['request']): boolean {
  return FOREGROUND_USER_SOURCES.has(request.provenance.source) && !hasExternalInputOrigin(request);
}

function hasExternalInputOrigin(request: AgentHostRunInput['request']): boolean {
  return Boolean(
    arrivedThroughChannel(request) ||
    request.input.origin ||
    request.input.queuedMessages?.some((message) => message.origin),
  );
}

const FOREGROUND_USER_SOURCES: ReadonlySet<string> = new Set([
  'api',
  'conversation-mutation',
  'questionnaire',
  'turn-continuation',
]);

/** Direct user input, including a questionnaire answer, resend or Continue. */
export function isForegroundUserConversationInput(request: AgentHostRunInput['request']): boolean {
  const { source, sourceContext } = request.provenance;
  return (
    FOREGROUND_USER_SOURCES.has(source) &&
    (source !== 'api' || request.executionMode !== 'continuation') &&
    !arrivedThroughChannel(request) &&
    !request.input.origin &&
    !request.input.queuedMessages?.some((message) => message.origin) &&
    readRecord(sourceContext?.questionnaireOwner).kind !== 'thread-goal'
  );
}

/**
 * Nobody is waiting, but the card stays in the Session until the user reads the result.
 * A message from another Session counts: a reminder or a peer drove the Turn, not the user.
 */
const UNATTENDED_CARD_SOURCES: ReadonlySet<string> = new Set([
  'cron',
  'background-task',
  'communication',
]);

function nextStepContext(
  input: AgentHostRunInput,
  session: SessionContext,
  sideChat: boolean,
  turnIntentKind?: string,
) {
  const sessionEligible = isNextStepSession(session, sideChat);
  return {
    nextStepSessionEligible: sessionEligible,
    nextStepEligible: sessionEligible && isNextStepTurn(input, turnIntentKind),
    nextStepUnattended: UNATTENDED_CARD_SOURCES.has(input.request.provenance.source),
    nextStepReplyOnly: sideChat,
  };
}

/**
 * Sessions that carry wrap_up. Decided by the Session alone: every Turn of the Session
 * then sends the same system prompt and tools, which keeps the request prefix cached.
 * This is the only gate for task children too: the extension registers wrap_up after the local
 * catalog, so tool lists cannot remove it.
 */
function isNextStepSession(session: SessionContext, sideChat: boolean): boolean {
  return (
    (session.sessionKind === 'conversation' || session.sessionKind === 'cron') &&
    (session.visibility !== 'hidden' || sideChat) &&
    !session.miniAppOrigin
  );
}

/**
 * Turns that may show a card: a send, an edited resend, Continue, an answered question, a cron
 * run, a background-task notice or a message from another Session. IM input is left out, whatever its source, because those replies carry no clickable answer;
 * an answer that resumes a Goal's turn belongs to the Goal, which never shows a card.
 */
function isNextStepTurn(input: AgentHostRunInput, turnIntentKind?: string): boolean {
  const provenance = input.request.provenance;
  return (
    (FOREGROUND_USER_SOURCES.has(provenance.source) ||
      UNATTENDED_CARD_SOURCES.has(provenance.source)) &&
    !arrivedThroughChannel(input.request) &&
    readRecord(provenance.sourceContext?.questionnaireOwner).kind !== 'thread-goal' &&
    !turnIntentKind?.startsWith('goal-')
  );
}
