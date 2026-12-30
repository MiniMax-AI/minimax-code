import type { LLMModelConfig, PiTurnHooks, RunTurnCaller } from '@mavis/agent-core/pi-turn-runner';
import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import type { AgentHostTurnOutcome } from '../../contracts.js';
import type { LocalTurnExecutionInput } from '../contracts.js';
import { buildPromptSuggestionPayloadTransform } from '../../assembly/payload/local-turn-payload-transform.js';
import {
  createPromptSuggestionCapture,
  type PromptSuggestionCapture,
  type PromptSuggestionTurnPort,
} from './prompt-suggestion-service.js';

/**
 * Whether this Turn belongs to a trusted built-in Agent that declares the
 * coordinator role in its bundled `x-mavis.coordination`.
 *
 * Coordination is a capability of the built-in catalog, never a property of an
 * Agent's name: a Custom or Plugin Agent that reaches the same record reads as
 * ordinary, exactly as every other consumer of the block requires.
 */
function isCoordinatorTurn(input: LocalTurnExecutionInput): boolean {
  const profile = input.preparation.agentConfig.agent_profile;
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) return false;
  const { trusted_builtin: trustedBuiltin, coordination } = profile as {
    readonly trusted_builtin?: unknown;
    readonly coordination?: unknown;
  };
  if (trustedBuiltin !== true) return false;
  return isCoordinatorAgent(coordination as Parameters<typeof isCoordinatorAgent>[0]);
}

/**
 * Installs the capture Hooks only when the port is present and enabled, so a
 * disabled feature adds no Hook and keeps the main request untouched.
 */
export function createTurnPromptSuggestionCapture(
  input: LocalTurnExecutionInput,
  prepared: { readonly llm: LLMModelConfig; readonly caller: RunTurnCaller },
  options: Parameters<typeof buildPromptSuggestionPayloadTransform>[1] & {
    readonly promptSuggestion?: PromptSuggestionTurnPort;
  },
): { readonly capture: ReturnType<typeof createPromptSuggestionCapture> } | undefined {
  const port = options.promptSuggestion;
  // A coordinator dispatches work to Tasks and reports back, so a next-message
  // suggestion in its composer proposes a step for the wrong actor. It collects
  // no context and issues no request; every other Agent is untouched.
  if (
    !port ||
    !port.enabled() ||
    isTurnPromptSuggestionDisabledByAgentConfig(input) ||
    prepared.caller !== 'chat' ||
    input.session.parentSessionId ||
    (input.session.interactionMode ?? 'default') !== 'default' ||
    isAutomaticOrPlannedTurn(input) ||
    isCoordinatorTurn(input)
  )
    return undefined;
  return {
    capture: createPromptSuggestionCapture(
      prepared.llm,
      (signal) =>
        buildPromptSuggestionPayloadTransform(
          {
            agentConfig: input.preparation.agentConfig,
            llm: { ...input.preparation.llm, ...prepared.llm },
            sessionId: input.lease.sessionId,
            signal,
          },
          options,
        ),
      // 建议用的是本轮同一个模型，审不审和本轮正文一致：BYOK 模型不送 MiniMax 审核。
      input.preparation.llm.managedProvider === true,
    ),
  };
}

/** Narrows one accepted Turn to the composer-facing cases only. */
export function readPromptSuggestionScope(
  input: LocalTurnExecutionInput,
  prepared: { readonly llm: LLMModelConfig; readonly caller: RunTurnCaller },
  capture: ReturnType<typeof createPromptSuggestionCapture> | undefined,
  outcome?: { readonly replyMessageId?: string; readonly miniAppSuggestionMessageId?: string },
): PromptSuggestionScope | undefined {
  if (
    !capture ||
    prepared.caller !== 'chat' ||
    input.session.parentSessionId ||
    (input.session.interactionMode ?? 'default') !== 'default'
  )
    return undefined;
  return {
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    caller: prepared.caller,
    session: {
      parentSessionId: input.session.parentSessionId ?? undefined,
      interactionMode: input.session.interactionMode,
    },
    capture: capture.read(),
    ...(outcome?.miniAppSuggestionMessageId
      ? { miniAppSuggestionMessageId: outcome.miniAppSuggestionMessageId }
      : {}),
    ...(outcome?.replyMessageId ? { messageId: outcome.replyMessageId } : {}),
  };
}

export interface PromptSuggestionScope {
  readonly sessionId: string;
  readonly turnId: string;
  readonly caller: string;
  readonly session: {
    readonly parentSessionId?: string;
    readonly interactionMode?: string;
  };
  readonly capture: PromptSuggestionCapture | undefined;
  /** The reply this suggestion follows; see `replyMessageId`. */
  readonly messageId?: string;
  readonly miniAppSuggestionMessageId?: string;
}

type PromptSuggestionHookCapture = ReturnType<typeof createPromptSuggestionCapture>;

/** Appends the capture Hooks without replacing any existing Hook. */
export function withPromptSuggestionHooks(
  hooks: PiTurnHooks,
  capture: PromptSuggestionHookCapture | undefined,
): PiTurnHooks {
  if (!capture) return hooks;
  return {
    ...hooks,
    onLlmCallPreparedHook: [...(hooks.onLlmCallPreparedHook ?? []), capture.preparedHook],
    afterLlmCallHook: [...(hooks.afterLlmCallHook ?? []), capture.assistantHook],
    afterToolCallHook: [...(hooks.afterToolCallHook ?? []), capture.toolHook],
  };
}

function isTurnPromptSuggestionDisabledByAgentConfig(input: LocalTurnExecutionInput): boolean {
  const raw = input.preparation.agentConfig.prompt_suggestion_policy;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const policy = raw as {
    readonly enabled?: unknown;
    readonly kill_switch?: unknown;
    readonly sample_rate?: unknown;
  };
  return (
    policy.enabled !== true ||
    policy.kill_switch === true ||
    (typeof policy.sample_rate === 'number' && !(policy.sample_rate > 0))
  );
}

function isNonComposerTurnSource(
  provenance: LocalTurnExecutionInput['request']['provenance'],
): boolean {
  const source = provenance.source.trim().toLowerCase();
  if (
    source === 'cron' ||
    source === 'cron-report' ||
    source === 'communication' ||
    source === 'team-engine' ||
    source === 'system' ||
    source === 'turn-continuation' ||
    source.startsWith('channel:')
  )
    return true;
  return provenance.sourceContext?.unattended === true;
}

function isAutomaticOrPlannedTurn(input: LocalTurnExecutionInput): boolean {
  return Boolean(
    input.assemblyContext.plan?.active ||
    input.assemblyContext.turnIntent?.kind.startsWith('goal-') ||
    input.request.provenance.source === 'thread-goal' ||
    isNonComposerTurnSource(input.request.provenance) ||
    !isUserDrivenTurn(input),
  );
}

/**
 * The user is at the composer for this Turn: they typed its query, or it
 * resumes on their questionnaire answer / explicit continue (which carries no
 * user-authored query text, yet the answer it produces is read right there).
 */
function isUserDrivenTurn(input: LocalTurnExecutionInput): boolean {
  return (
    input.request.genuineUserQueryText.trim().length > 0 ||
    input.request.provenance.source === 'questionnaire' ||
    input.request.continuation?.resumeFrom === 'pending-tool-calls' ||
    (input.request.executionMode === 'continuation' &&
      input.request.continuation?.interruptedToolCalls !== true)
  );
}

/**
 * Holds a Turn's suggestion scope between its settlement and the Host's
 * terminal commit, keyed by the returned outcome object so it never reaches
 * the public contract and is collected with that outcome.
 */
export class PromptSuggestionCommitRelay {
  private readonly scopes = new WeakMap<AgentHostTurnOutcome, PromptSuggestionScope>();

  constructor(private readonly port: () => PromptSuggestionTurnPort | undefined) {}

  /** Only a completed, non-waiting Turn with a capture can offer a suggestion. */
  remember(outcome: AgentHostTurnOutcome, scope: PromptSuggestionScope | undefined): void {
    if (
      !scope?.capture ||
      outcome.status !== 'completed' ||
      (outcome.waitingForUser && !scope.capture.nextStepCard)
    )
      return;
    this.scopes.set(outcome, scope);
  }

  /** Best-effort and never awaited: a suggestion can never fail a committed Turn. */
  committed(outcome: AgentHostTurnOutcome): void {
    const scope = this.scopes.get(outcome);
    if (!scope) return;
    this.scopes.delete(outcome);
    const port = this.port();
    if (!port || !scope.capture) return;
    try {
      port.committed(
        {
          sessionId: scope.sessionId,
          turnId: scope.turnId,
          caller: scope.caller,
          session: scope.session,
          ...(scope.miniAppSuggestionMessageId
            ? { miniAppSuggestionMessageId: scope.miniAppSuggestionMessageId }
            : {}),
          ...(scope.messageId ? { messageId: scope.messageId } : {}),
        },
        scope.capture,
      );
    } catch {
      /* An optional suggestion can never fail a committed Turn. */
    }
  }
}
