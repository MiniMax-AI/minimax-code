import type {
  AcceptedTurnLease,
  AgentExecutionSnapshot,
  AgentHostScopedTurnControl,
  AgentHostTurnControl,
  HarnessCompactionScope,
  HarnessTurnControl,
  RunScope,
} from '@mavis/harness';

/** Desktop scopes of one Harness: lease-free capabilities shared by every run and compaction. */
export interface LocalRunScopes<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> {
  readonly compaction: HarnessCompactionScope<TAgent>;
  /**
   * Binds the in-process Turn control to one accepted lease; the run's
   * MiniApp publication guard becomes its `hooks.beforeCapabilityCapture`.
   */
  run(lease: AcceptedTurnLease, beforeCapabilityCapture?: () => void): RunScope<TAgent>;
}

/**
 * Every run shares the Session ports of `compaction` (history, events,
 * artifacts keep their ordering state per object) and adds its lease-bound
 * Turn control.
 */
export function createLocalRunScopes<TAgent extends AgentExecutionSnapshot>(
  compaction: HarnessCompactionScope<TAgent>,
  turnControl: Pick<AgentHostTurnControl, 'scope'>,
): LocalRunScopes<TAgent> {
  return {
    compaction,
    run: (lease, beforeCapabilityCapture) => ({
      ...compaction,
      host: {
        ...compaction.host,
        control: liftLocalTurnControl(turnControl.scope(lease)),
        ...(beforeCapabilityCapture
          ? { hooks: { ...compaction.host.hooks, beforeCapabilityCapture } }
          : {}),
      },
    }),
  };
}

/**
 * `createLocalRunScopes` lifts only the lease-scoped callbacks. The force-release probe is
 * lease-independent, so it is re-attached here for the run fence that drops every late write of
 * a Turn ended by force (context reset spec 3.2).
 */
export function withForceReleaseProbe<TAgent extends AgentExecutionSnapshot>(
  scopes: LocalRunScopes<TAgent>,
  turnControl: Pick<HarnessTurnControl, 'isForceReleased'>,
): LocalRunScopes<TAgent> {
  const isForceReleased = turnControl.isForceReleased?.bind(turnControl);
  if (!isForceReleased) return scopes;
  return {
    compaction: scopes.compaction,
    run: (lease, beforeCapabilityCapture) => {
      const run = scopes.run(lease, beforeCapabilityCapture);
      return {
        ...run,
        host: { ...run.host, control: { ...run.host.control, isForceReleased } },
      };
    },
  };
}

/**
 * Desktop Turn control answers in-process. Each call runs synchronously when
 * invoked and its result is wrapped in an already-settled Promise, so every
 * Host critical section stays atomic.
 */
function liftLocalTurnControl(control: AgentHostScopedTurnControl): HarnessTurnControl {
  return {
    setBackgroundTaskWaiting:
      control.setBackgroundTaskWaiting &&
      ((waiting) => control.setBackgroundTaskWaiting?.(waiting)),
    setComputerUseAvailable:
      control.setComputerUseAvailable &&
      ((available) => control.setComputerUseAvailable?.(available)),
    hasPreemptingUserSteering: control.hasPreemptingUserSteering?.bind(control),
    steeringSignal: control.steeringSignal && (() => control.steeringSignal?.()),
    drainSteering: async () => control.drainSteering(),
    ackSteering: async (messages) => control.ackSteering(messages),
    restoreSteering: async (messages) => control.restoreSteering(messages),
    tryBeginClose: async (options) => control.tryBeginClose(options),
    cancelClose: async () => control.cancelClose(),
    sealAbnormalTerminal: async () => control.sealAbnormalTerminal(),
    toolResultTail: {
      open: async () => control.openToolResultTail(),
      closeAndClaim: async (toolCallId) => control.closeAndClaimToolResultTail(toolCallId),
      ack: async (toolCallId) => control.ackToolResultTail(toolCallId),
    },
  };
}
