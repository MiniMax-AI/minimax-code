import {
  createHarness,
  type AgentExecutionSnapshot,
  type AgentHost,
  type AgentHostTurnOutcome,
  type Harness,
  type HarnessDependencies,
  type HarnessHistory,
  type HarnessRuntimeLifecycle,
  type HarnessTurnOutcome,
  type PtcSessionStore,
} from '@mavis/harness';

import type { LocalRunScopes } from './local-host-binding.js';

/**
 * What desktop composition keeps of its Harness. Runs and compactions enter
 * through `host`, the TurnSystem's AgentHost seam.
 */
export interface LocalAgentHostComposition {
  readonly host: AgentHost;
  readonly lifecycle: HarnessRuntimeLifecycle;
  readonly history: HarnessHistory;
  /**
   * Present only when the PTC session store beta is on. The Turn owner binds it
   * to the lifecycle so session disposal drops the store's session state too.
   */
  readonly ptcSessionStore?: PtcSessionStore;
}

/** Creates the desktop runtime's one Harness and binds it to the in-process Turn owner. */
export function createLocalHarness<TAgent extends AgentExecutionSnapshot>(
  dependencies: HarnessDependencies<TAgent>,
  scopes: LocalRunScopes<TAgent>,
): LocalAgentHostComposition {
  const harness = createHarness(dependencies);
  return {
    host: bindLocalAgentHost(harness, scopes),
    lifecycle: harness.lifecycle,
    history: harness.history,
  };
}

/** Each run gets a scope bound to its own accepted lease and publication guard. */
function bindLocalAgentHost<TAgent extends AgentExecutionSnapshot>(
  harness: Harness<TAgent>,
  scopes: LocalRunScopes<TAgent>,
): AgentHost {
  return {
    run: async ({ beforeCapabilityCapture, ...input }) =>
      settledOutcome(
        await harness.run({ ...input, scope: scopes.run(input.lease, beforeCapabilityCapture) }),
      ),
    compact: async (input) => harness.compact({ ...input, scope: scopes.compaction }),
  };
}

type SettledHarnessOutcome = Exclude<HarnessTurnOutcome, { readonly status: 'yielded' }>;

/**
 * Desktop runs pass no `yieldSignal` under unbounded limits, so a yielded
 * outcome rejects the run. The Turn owner gets the outcome without the
 * engine's live `continuationHint`.
 */
function settledOutcome(outcome: HarnessTurnOutcome): AgentHostTurnOutcome {
  if (outcome.status === 'yielded') {
    throw new Error(`Desktop Harness run yielded (${outcome.reason}); desktop runs never yield.`);
  }
  return withoutContinuationHint(outcome);
}

function withoutContinuationHint({
  continuationHint: _continuationHint,
  ...outcome
}: SettledHarnessOutcome): AgentHostTurnOutcome {
  return outcome;
}
