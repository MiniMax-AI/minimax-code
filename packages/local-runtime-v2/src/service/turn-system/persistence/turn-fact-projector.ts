import type {
  AgentEventContext,
  CommittedHistoryChange,
  RequiredAgentEventProjector,
} from '@mavis/harness';
import type { TurnRepository } from './contracts.js';

class TurnFactAssociationError extends Error {
  override readonly name = 'TurnFactAssociationError';

  constructor(readonly turnId: string) {
    super(`Agent event does not match the durable Turn receipt: ${turnId}.`);
  }
}

/**
 * Confirms every AgentHost callback against the durable admission fact. The
 * Turn repository remains the source of truth for the accepted sequence; this
 * projector intentionally writes no second event ledger.
 */
export function createTurnFactProjector(
  repository: Pick<TurnRepository, 'findReceipt' | 'recordTurnSafetyWithdrawal'>,
): RequiredAgentEventProjector {
  const assertAssociated = async (context: AgentEventContext): Promise<void> => {
    const receipt = await repository.findReceipt(context.turnId);
    if (
      !receipt ||
      receipt.sessionId !== context.sessionId ||
      receipt.acceptedSequence !== context.turnSequence
    ) {
      throw new TurnFactAssociationError(context.turnId);
    }
  };
  return {
    projectRuntimeEvent: async (input) => {
      await assertAssociated(input.context);
      const safetyWithdrawal = (
        input as { readonly safetyWithdrawal?: import('@mavis/harness').TurnSafetyWithdrawal }
      ).safetyWithdrawal;
      // Authoritative single writer for safetyWithdrawal: committed right before
      // RequiredAgentEventDelivery broadcasts `session.finish`, so synchronous
      // finish consumers (AssignmentReportService / ExternalAssignmentExecutor)
      // and later restarts read the durable withdrawal atomically.
      if (safetyWithdrawal) {
        await repository.recordTurnSafetyWithdrawal?.({
          sessionId: input.context.sessionId,
          turnId: input.context.turnId,
          safetyWithdrawal,
        });
      }
    },
    projectHistoryCommitted: (input: {
      readonly context: AgentEventContext;
      readonly change: CommittedHistoryChange;
    }) => assertAssociated(input.context),
  };
}
