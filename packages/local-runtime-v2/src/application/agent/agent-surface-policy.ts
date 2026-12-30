import path from 'node:path';

import {
  hidesCoordinatorRootSessions,
  isCoordinatorAgent,
  keepsPrivateHomeDir,
} from '@mavis/shared/agent-coordination';

import type { LocalAgentService } from '../../service/agent/index.js';
import type { AgentSurfacePolicy } from '../../service/session-system/index.js';

interface AgentSurfaceFacts {
  readonly hiddenRootAgents: ReadonlySet<string>;
  readonly privateWorkspaceRoots: readonly string[];
}

/**
 * Session surface facts of the bundled built-in Agents, read from their coordinator
 * capabilities once. Only the built-in catalog declares coordination, so a Custom or Plugin
 * Agent is always ordinary.
 */
export function createBuiltinAgentSurfacePolicy(input: {
  readonly agents: Pick<LocalAgentService, 'listBuiltinDefinitions'>;
  readonly dataDir: string;
}): AgentSurfacePolicy {
  const read = readOnce(async (): Promise<AgentSurfaceFacts> => {
    const definitions = await input.agents.listBuiltinDefinitions();
    return {
      hiddenRootAgents: new Set(
        definitions
          .filter((definition) => hidesCoordinatorRootSessions(definition.coordination))
          .map((definition) => definition.name),
      ),
      privateWorkspaceRoots: definitions
        .filter((definition) => keepsPrivateHomeDir(definition.coordination))
        .map((definition) => path.join(input.dataDir, definition.name)),
    };
  });
  return {
    hidesRootSessions: async (agentName) => (await read()).hiddenRootAgents.has(agentName),
    privateWorkspaceRoots: async () => (await read()).privateWorkspaceRoots,
  };
}

/**
 * Whether an Agent is a bundled coordinator, read from the built-in catalog once. Custom and
 * Plugin Agents never are.
 */
export function createBuiltinCoordinatorAgents(input: {
  readonly agents: Pick<LocalAgentService, 'listBuiltinDefinitions'>;
}): (agentName: string) => Promise<boolean> {
  const read = readOnce(async (): Promise<ReadonlySet<string>> => {
    const definitions = await input.agents.listBuiltinDefinitions();
    return new Set(
      definitions
        .filter((definition) => isCoordinatorAgent(definition.coordination))
        .map((definition) => definition.name),
    );
  });
  return async (agentName) => (await read()).has(agentName);
}

/** Shares one read between callers; a failed read is retried by the next caller, not cached. */
function readOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  const attempt = async (): Promise<T> => {
    try {
      return await load();
    } catch (error) {
      pending = undefined;
      throw error;
    }
  };
  return () => {
    pending ??= attempt();
    return pending;
  };
}
