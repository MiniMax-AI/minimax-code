import type { ContinuationInspection, HarnessHistory } from '@mavis/harness';
import type {
  AgentTurnTerminal,
  SessionSystemCanonicalHistoryProvider,
} from '../../session-system/index.js';
import type {
  ContinueTurnInput,
  ContinueTurnResult,
  InspectTurnContinuationResult,
} from '../contracts.js';
import type { TurnExecutionService } from './contracts.js';

export interface TurnContinuationService {
  inspect(sessionId: string): Promise<InspectTurnContinuationResult>;
  continueTurn(input: ContinueTurnInput): Promise<ContinueTurnResult>;
}

interface TurnContinuationLogger {
  info(fields: Record<string, unknown>, message: string): void;
}

interface TurnContinuationServiceOptions {
  readonly history: Pick<SessionSystemCanonicalHistoryProvider, 'inspectActive'>;
  readonly execution: Pick<TurnExecutionService, 'activeTurnId' | 'submit'>;
  readonly harness: Pick<HarnessHistory, 'inspectContinuation'>;
  /** Durable per-Turn terminal fact; a starting Turn clears it. */
  readonly previousTurn: {
    readTerminal(sessionId: string): Promise<AgentTurnTerminal | undefined>;
  };
  readonly logger?: TurnContinuationLogger;
}

interface ContinuationDecision {
  readonly state: ContinuationInspection['state'] | 'running';
  /** Rule 1 applies: the previous Turn failed, so the wait marker is not authoritative. */
  readonly previousTurnFailed: boolean;
  readonly continuedFromTurnId?: string;
}

type ActiveHistorySnapshot = Awaited<
  ReturnType<TurnContinuationServiceOptions['history']['inspectActive']>
>;

function createSessionScopedHistoryReader(
  sessionId: string,
  history: TurnContinuationServiceOptions['history'],
): (targetSessionId: string) => Promise<ActiveHistorySnapshot> {
  let cached: Promise<ActiveHistorySnapshot> | undefined;
  return (targetSessionId: string) => {
    if (targetSessionId !== sessionId) return history.inspectActive(targetSessionId);
    cached ??= history.inspectActive(targetSessionId);
    return cached;
  };
}

function findLatestUserTurnId(snapshot: ActiveHistorySnapshot): string | undefined {
  for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
    const message = snapshot.messages[index];
    if (isUserRoleRecord(message)) return snapshot.turnIdVector?.[index];
  }
  return undefined;
}

function isUserRoleRecord(value: unknown): boolean {
  return value !== null && typeof value === 'object' && Reflect.get(value, 'role') === 'user';
}

export function createTurnContinuationService(
  options: TurnContinuationServiceOptions,
): TurnContinuationService {
  const decide = async (
    sessionId: string,
    includeProvenance: boolean,
  ): Promise<ContinuationDecision> => {
    if (options.execution.activeTurnId(sessionId)) {
      return { state: 'running', previousTurnFailed: false };
    }
    const readHistory = createSessionScopedHistoryReader(sessionId, options.history);
    const terminal = await options.previousTurn.readTerminal(sessionId);
    const failedTurnId = terminal?.outcome === 'failed' ? terminal.turnId : undefined;
    const inspection = await options.harness.inspectContinuation({
      sessionId,
      history: { inspect: readHistory },
      ...(failedTurnId !== undefined ? { failedTurnId } : {}),
    });
    const previousTurnFailed = failedTurnId !== undefined;
    logWaitDecision(options.logger, { sessionId, terminal, previousTurnFailed, inspection });
    if (!includeProvenance || inspection.state !== 'available') {
      return { state: inspection.state, previousTurnFailed };
    }
    // Keep the source of the input being resumed, never the last IM chat used
    // by this Session. Repeated retries may have no new user message.
    const continuedFromTurnId = findLatestUserTurnId(await readHistory(sessionId));
    return {
      state: inspection.state,
      previousTurnFailed,
      ...(continuedFromTurnId ? { continuedFromTurnId } : {}),
    };
  };

  return {
    inspect: async (sessionId) => ({ state: (await decide(sessionId, false)).state }),
    continueTurn: async (input) => {
      if (input.signal?.aborted) return { accepted: false, reason: 'unavailable' };
      const decision = await decide(input.sessionId, true);
      if (input.signal?.aborted) return { accepted: false, reason: 'unavailable' };
      if (decision.state === 'running') return { accepted: false, reason: 'active-turn' };
      if (decision.state !== 'available') {
        return { accepted: false, reason: decision.state };
      }
      return options.execution.submit(buildContinuationSubmission(input, decision));
    },
  };
}

/**
 * Records only the two decisions a support reader cannot reconstruct from the
 * interface: a tail still holding the Turn for the user, and rule 1 overriding
 * such a tail because the previous Turn failed.
 */
function continuationProvenance(
  sessionId: string,
  continuedFromTurnId: string | undefined,
  flags: Pick<ContinueTurnInput, 'remoteControl' | 'unattended'>,
) {
  const sourceContext = {
    ...(continuedFromTurnId ? { continuedFromTurnId } : {}),
    ...(flags.remoteControl ? { remoteControl: true } : {}),
    ...(flags.unattended ? { unattended: true } : {}),
  };
  return {
    source: 'turn-continuation' as const,
    routingFingerprint: `turn-continuation:${sessionId}`,
    ...(Object.keys(sourceContext).length > 0 ? { sourceContext } : {}),
  };
}

function buildContinuationSubmission(
  input: ContinueTurnInput,
  decision: ContinuationDecision,
): Parameters<TurnExecutionService['submit']>[0] {
  return {
    sessionId: input.sessionId,
    ...(input.requestedTurnId ? { requestedTurnId: input.requestedTurnId } : {}),
    input: { text: '' },
    genuineUserQueryText: '',
    provenance: continuationProvenance(input.sessionId, decision.continuedFromTurnId, input),
    clientIntent: 'turn-continuation',
    admissionPriority: { kind: 'turn-continuation' },
    executionMode: 'continuation',
    // Preflight re-derives the same state after admission cleared the
    // durable failure fact, so the decision travels with the request.
    ...(decision.previousTurnFailed ? { continuationAfterFailedTurn: true } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.onAccepted
      ? {
          preDelivery: {
            accept: ({ turnId }) => input.onAccepted?.({ turnId }),
          },
        }
      : {}),
  };
}

function logWaitDecision(
  logger: TurnContinuationLogger | undefined,
  input: {
    readonly sessionId: string;
    readonly terminal: AgentTurnTerminal | undefined;
    readonly previousTurnFailed: boolean;
    readonly inspection: ContinuationInspection;
  },
): void {
  if (!logger) return;
  const tail = input.inspection.tailWait;
  const fields = {
    session_id: input.sessionId,
    tail_tool_name: tail?.toolName,
    waiting_for_user: tail?.waitingForUser,
    // The previous Turn's terminal outcome, not the Session status field.
    previous_turn_outcome: input.terminal?.outcome ?? 'unknown',
    tail_turn_id: input.inspection.tailTurnId,
    previous_turn_id: input.terminal?.turnId,
  };
  if (input.inspection.state === 'waiting-for-user') {
    logger.info(fields, 'Turn continuation is waiting for the user');
    return;
  }
  if (input.previousTurnFailed && tail?.waiting === true) {
    logger.info(fields, 'Turn continuation ignored the user wait after a failed Turn');
  }
}
