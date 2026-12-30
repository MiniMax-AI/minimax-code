import type {
  AgentExecutionSnapshot,
  CredentialedPreparationSource,
  CredentialedTurnPreparation,
  LocalTurnPreparation,
} from '../../agent-host/preparation/contracts.js';
import { registerPreparationGateOwner } from '../../agent-host/preparation/turn-preflight.js';
import type { AgentExecutionBinding, ModelAccess } from '../contracts.js';

/**
 * The kernel reads every model through this source: each Turn and each
 * compaction asks `model` once for the credential of the model its
 * preparation returned, before any provider request is built.
 */
export function withModelCredentials<TAgent extends AgentExecutionSnapshot>(
  source: AgentExecutionBinding<TAgent>['preparation'],
  model: ModelAccess,
  gateOwner: object = source,
): CredentialedPreparationSource<TAgent> {
  const credentialed: CredentialedPreparationSource<TAgent> = {
    prepare: async (input) => withModelCredential(await source.prepare(input), model),
    prepareCompaction: async (input) =>
      withModelCredential(await source.prepareCompaction(input), model),
  };
  registerPreparationGateOwner(credentialed, gateOwner);
  return credentialed;
}

async function withModelCredential(
  preparation: LocalTurnPreparation,
  model: ModelAccess,
): Promise<CredentialedTurnPreparation> {
  const credential = await model.credential(preparation.llm);
  return { ...preparation, llm: { ...preparation.llm, ...credential } };
}
