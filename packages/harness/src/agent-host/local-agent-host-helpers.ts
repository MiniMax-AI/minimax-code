import type { TurnAssemblyCtx, TurnEndHandler, TurnStartHandler } from '@mavis/agent-runtime';
import type { PiTurnTiming } from '@mavis/agent-core/pi-turn-runner';

import type { AgentHostDependencies, AgentHostRunInput } from './contracts.js';
import { assertAgentHostCapabilityAvailable } from './empty-dependencies.js';
import type { AgentEventContext, AgentEventDelivery } from './events/contracts.js';
import { commitHostAbortedTerminal } from './events/turn-commit-pipeline.js';
import { BackgroundTurnPreparationAbortedError } from './preparation/turn-preflight.js';
import type { AgentExecutionSnapshot } from './preparation/contracts.js';
import { resolveTurnWakeReasons } from './preparation/turn-wake-reasons.js';
import type {
  AgentHostScopedTurnControl,
  AgentHostTurnOutcome,
  LocalTurnExecutionInput,
} from './runner/contracts.js';
import type { TurnYieldControl, TurnYieldKernel } from './turn-yield/turn-yield-control.js';

/**
 * Module-scope helpers behind `LocalAgentHost`: failure capture and flattening,
 * turn lifecycle handler fan-out, event-context projection and scoped turn
 * control. None of them read or write host instance state.
 */

export const MAX_LOGGED_AGENT_HOST_FAILURES = 4;
const MAX_LOGGED_ERROR_MESSAGE_LENGTH = 1_024;
const MAX_LOGGED_ERROR_STACK_LENGTH = 4_096;

export function describeAgentHostFailure(error: unknown): Readonly<Record<string, unknown>> {
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: truncateLogText(error.message || 'Unknown error', MAX_LOGGED_ERROR_MESSAGE_LENGTH),
      ...(error.stack
        ? { stack: truncateLogText(error.stack, MAX_LOGGED_ERROR_STACK_LENGTH) }
        : {}),
    };
  }
  return {
    name: typeof error,
    message: truncateLogText(safeErrorText(error), MAX_LOGGED_ERROR_MESSAGE_LENGTH),
  };
}

function safeErrorText(error: unknown): string {
  try {
    return String(error);
  } catch {
    return 'Unknown non-Error failure';
  }
}

function truncateLogText(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum)}…`;
}

type Captured<T> =
  | {
      readonly ok: true;
      readonly value: T;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
    };

type CapturedExecutionSettlement =
  | { readonly ok: true; readonly outcome: AgentHostTurnOutcome }
  | { readonly ok: false; readonly failures: readonly unknown[] };

export function bindTurnYield(
  control: TurnYieldControl | undefined,
  kernel: TurnYieldKernel,
): TurnYieldKernel {
  return control ? control.bindKernel(kernel) : kernel;
}

export async function capture<T>(operation: () => Promise<T>): Promise<Captured<T>> {
  try {
    return success(await operation());
  } catch (error) {
    return { ok: false, error };
  }
}

export function captureSync<T>(operation: () => T): Captured<T> {
  try {
    return success(operation());
  } catch (error) {
    return { ok: false, error };
  }
}

function success<T>(value: T): Captured<T> {
  return { ok: true, value };
}

function compactFailures(results: readonly Captured<unknown>[]): readonly unknown[] {
  return results.flatMap((result) => (result.ok ? [] : flattenFailure(result.error)));
}

export function settleCapturedExecution(
  runner: Captured<AgentHostTurnOutcome>,
  lane: Captured<void>,
): CapturedExecutionSettlement {
  if (!runner.ok) return { ok: false, failures: compactFailures([runner, lane]) };
  if (!lane.ok) {
    return {
      ok: false,
      failures: [...failedOutcomeFailures(runner.value), ...compactFailures([lane])],
    };
  }
  return { ok: true, outcome: runner.value };
}

export function failedOutcomeFailures(outcome: AgentHostTurnOutcome): readonly unknown[] {
  return outcome.status === 'failed' ? [outcome.error] : [];
}

export function flattenFailure(error: unknown): readonly unknown[] {
  return error instanceof AggregateError ? error.errors.flatMap(flattenFailure) : [error];
}

export function settlePreflightFailure(input: {
  readonly error: unknown;
  readonly context: AgentEventContext;
  readonly control: AgentHostScopedTurnControl;
  readonly signal: AbortSignal;
  readonly events: AgentEventDelivery;
  readonly fail: (error: unknown) => Promise<never>;
}): Promise<AgentHostTurnOutcome> {
  if (input.error instanceof BackgroundTurnPreparationAbortedError) {
    return commitHostAbortedTerminal(input);
  }
  return input.fail(input.error);
}

export function throwFailures(failures: readonly unknown[], message: string): never {
  const unique = [...new Set(failures)];
  if (unique.length === 1) throw unique[0];
  throw new AggregateError(unique, message);
}

export async function runTurnStartHandlers(
  handlers: readonly TurnStartHandler[],
  context: TurnAssemblyCtx,
  isOrdinaryInputTurn: boolean,
  isUserAuthoredInput: boolean,
): Promise<void> {
  await runSequential(handlers, (handler) =>
    handler(
      {
        sessionId: context.sessionId,
        turnId: context.turnId,
        agentName: context.agentName,
        workspaceDir: context.workspaceDir,
        history: context.history,
        userInput: context.userInput,
        isOrdinaryInputTurn,
        isUserAuthoredInput,
      },
      context,
    ),
  );
}

export async function collectTurnEndHandlerFailures(
  handlers: readonly TurnEndHandler[],
  context: TurnAssemblyCtx,
  reason: AgentHostTurnOutcome['status'],
  index = 0,
): Promise<readonly unknown[]> {
  const handler = handlers[index];
  if (!handler) return [];
  const result = await capture(async () => {
    await handler(
      {
        sessionId: context.sessionId,
        turnId: context.turnId,
        agentName: context.agentName,
        workspaceDir: context.workspaceDir,
        reason,
      },
      context,
    );
  });
  const remaining = await collectTurnEndHandlerFailures(handlers, context, reason, index + 1);
  return result.ok ? remaining : [result.error, ...remaining];
}

async function runSequential<T>(
  values: readonly T[],
  visit: (value: T) => void | Promise<void>,
  index = 0,
): Promise<void> {
  const value = values[index];
  if (value === undefined) return;
  await visit(value);
  await runSequential(values, visit, index + 1);
}

export function executionModelFields(
  sessions: AgentHostDependencies['sessions'],
  { session, preparation }: Pick<LocalTurnExecutionInput, 'session' | 'preparation'>,
): Pick<LocalTurnExecutionInput, 'session' | 'preparation' | 'steeringModelChanged'> {
  if (session.sessionKind !== 'conversation') return { session, preparation };
  // The runtime provider can omit the source prefix used by the model picker.
  const configured = preparation.agentConfig.model as
    | { provider?: string; model_id?: string }
    | undefined;
  const provider = configured?.provider ?? preparation.llm.model.provider;
  const id = configured?.model_id ?? preparation.llm.model.id;
  return {
    session,
    preparation,
    steeringModelChanged: async (selection) => {
      // Only activation can complete a partial choice from the runtime default.
      const providerId = selection?.providerId?.trim();
      const modelId = selection?.modelId?.trim();
      if (providerId || modelId) return providerId !== provider || modelId !== id;
      const selected = (await sessions.get(session.sessionId))?.effectiveModel;
      // Preserve a Turn override and ignore the first automatic pin of its default.
      return Boolean(
        selected && selected !== session.effectiveModel && selected !== `${provider}/${id}`,
      );
    },
  };
}

export function scopeTurnControl<TAgent extends AgentExecutionSnapshot>(
  dependencies: AgentHostDependencies<TAgent>,
  lease: AgentHostRunInput['lease'],
): AgentHostScopedTurnControl {
  const control = dependencies.turnControl.scope(lease);
  assertAgentHostCapabilityAvailable(
    'turn-control',
    [
      control?.drainSteering,
      control?.tryBeginClose,
      control?.cancelClose,
      control?.sealAbnormalTerminal,
      control?.openToolResultTail,
      control?.closeAndClaimToolResultTail,
      control?.ackToolResultTail,
    ].every((operation) => typeof operation === 'function'),
  );
  return control;
}

export function createBaseAgentEventContext(
  input: Pick<AgentHostRunInput, 'lease'>,
): AgentEventContext {
  return {
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    turnSequence: input.lease.acceptedSequence,
  };
}

export function createAgentEventContext(input: AgentHostRunInput): AgentEventContext {
  const base = createBaseAgentEventContext(input);
  return {
    ...base,
    ...(input.request.queueItemIds ? { queueItemIds: [...input.request.queueItemIds] } : {}),
    provenance: {
      source: input.request.provenance.source,
      ...(input.request.provenance.sourceContext
        ? { sourceContext: { ...input.request.provenance.sourceContext } }
        : {}),
      routingFingerprint: input.request.provenance.routingFingerprint,
    },
    wakeReasons: resolveTurnWakeReasons(input.request),
    ...(input.request.clientRequestId ? { clientRequestId: input.request.clientRequestId } : {}),
  };
}

export function turnTimingField(turnTiming: PiTurnTiming | undefined): {
  readonly turnTiming?: PiTurnTiming;
} {
  return turnTiming ? { turnTiming } : {};
}

export function uniqueTaskIds(values: readonly string[]): string[] {
  return [
    ...new Set(values.filter((value) => typeof value === 'string' && value.trim().length > 0)),
  ];
}

/**
 * Upper bound on confirming Background task reads. The confirmation runs before
 * terminal delivery, while the Turn still shows as running; the CHS confirmation
 * makes archon-server round trips that can each take ~15s when the sandbox fails.
 */
const BACKGROUND_TASK_READ_CONFIRM_TIMEOUT_MS = 5_000;

/**
 * Stops waiting for a read confirmation at the deadline. The confirmation itself
 * is not cancelled; its late result is ignored, so no settlement is appended.
 */
export async function withinBackgroundTaskReadConfirmDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `Background task read confirmation did not finish within ${String(BACKGROUND_TASK_READ_CONFIRM_TIMEOUT_MS)}ms.`,
        ),
      );
    }, BACKGROUND_TASK_READ_CONFIRM_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
