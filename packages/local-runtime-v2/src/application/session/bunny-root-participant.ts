import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import type { LocalRuntimeConfig } from '../../service/model-system/index.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import type { SessionSystemOwner } from '../../service/session-system/index.js';
import type { GlobalEventPublisher } from '../events.js';
import { publishModelUpdated } from './lifecycle-application.js';
import type { RootMaterializationParticipant } from './root-application.js';
import {
  modelSnapshot,
  withBunnyMainEffort,
  type BunnyRemoteModelDefaults,
} from './bunny-model-defaults.js';

export function bunnyRootOwnsModelDefaults(session: {
  readonly sessionKind?: string;
  readonly sessionType?: string;
  readonly agentName: string;
}): boolean {
  return (
    session.sessionKind === 'conversation' &&
    session.sessionType === 'root' &&
    isBunnyAgentName(session.agentName)
  );
}

export async function readExistingCoordinatorRootId(
  repository: {
    list?(query: {
      readonly agentName: string;
      readonly runtime: 'pi-agent';
      readonly sessionType: 'root';
      readonly includeSessionKinds: readonly ['conversation'];
      readonly archived: false;
      readonly includeHidden: true;
    }): Promise<readonly { readonly sessionId: string }[]>;
  },
  agentName: string,
): Promise<string | undefined> {
  if (!repository.list) return undefined;
  const rows = await repository.list({
    agentName,
    runtime: 'pi-agent',
    sessionType: 'root',
    includeSessionKinds: ['conversation'],
    archived: false,
    includeHidden: true,
  });
  return rows[0]?.sessionId;
}

/** Refuses a caller that is not one of Bunny's live sessions. */
export function bunnyCallerCheck(
  sessionSystem: Pick<SessionSystemOwner, 'repositories'>,
): (id: string) => Promise<void> {
  return async (id) => {
    const caller = await sessionSystem.repositories.sessions.get(id);
    if (!caller || !isBunnyAgentName(caller.agentName) || caller.archived)
      throw new Error('Only bunny sessions can manage worklines');
  };
}

/**
 * Applies Bunny's main-conversation model default to every Root the Root application hands out,
 * on both of the timings that produce one.
 *
 * Bunny reaches a Root from more than one direction, and only some of them replace anything:
 * initialization and restoring a backup commit a replacement (`adopted`), while a read that finds no
 * Root — what an IM surface does the first time someone writes to Bunny from a channel — has the
 * invariant service repair a pointer, adopt a legacy Root or create one outright (`ensured`).
 * Materializing on replacement alone leaves that second Root with no model of its own, so its
 * queue and Turn fall back to the Runtime default and a remote `agent_config.bunny.default_model`
 * never applies to it. The Root application is where both timings meet, so the default is
 * materialized once, here, and Bunny's own `roots` port reads through it rather than repeating it.
 *
 * Existing roots follow changes only while their saved plan is marked automatic.
 */
export function bunnyRootParticipant(input: {
  readonly records: Pick<SessionSystemOwner['sessions']['records'], 'mutateSession'>;
  readonly publish: GlobalEventPublisher;
  readonly modelConfig: () => LocalRuntimeConfig | undefined;
  readonly logger: PluginServiceLogger;
  /** The live Apollo default, read per Root so a rollout change applies to the next one. */
  readonly remote: () => BunnyRemoteModelDefaults | undefined;
}): RootMaterializationParticipant {
  return {
    apply: async ({ agentName, root, previousRoot }) => {
      // Another Agent's Root is not this participant's to touch; `undefined` keeps the record read.
      if (!isBunnyAgentName(agentName)) return undefined;
      // A new chat inherits the user's choice. Reset and restore have their own model state.
      if (previousRoot?.bunnyModelPlan && !root.bunnyModelPlan) {
        const fields = root.effectiveModel
          ? { bunnyModelPlan: { task: previousRoot.bunnyModelPlan.task } }
          : { ...modelSnapshot(previousRoot), bunnyModelPlan: previousRoot.bunnyModelPlan };
        return input.records.mutateSession(root.sessionId, fields, modelSnapshot(root));
      }
      const updated = await withBunnyMainEffort(input.records, input.modelConfig(), root, {
        logger: input.logger,
        remote: input.remote(),
      });
      if (updated !== root) publishModelUpdated(input.publish, updated);
      return updated;
    },
  };
}
