import type { AgentHostTurnCapabilityLifecycle } from '@mavis/harness';
import {
  pluginAgentPackageGrantSource,
  pluginSkillGrantSource,
  type SessionReadableGrantSource,
} from './session-readable-grants.js';

/** The frozen Agent definitions of Sessions; only a current (v2) one records a Plugin Agent. */
interface FrozenAgentDefinitions {
  getSessionAgentDefinition(
    sessionId: string,
  ): Promise<{ readonly definition: object } | undefined>;
}

interface PluginAgentIdentity {
  readonly scopedName: string;
  readonly packageDigest: string;
}

/**
 * Plugin files the runtime hands the Agent from a Session's running Turns,
 * read-only: the Skill directories and the package of the Plugin Agent the
 * Session runs. See `pluginSkillGrantSource` and
 * `pluginAgentPackageGrantSource`. A host without Turn capabilities grants none.
 */
export function pluginReadGrantSources(
  turnCapabilities: Pick<AgentHostTurnCapabilityLifecycle, 'capturedCapabilities'> | undefined,
  definitions: FrozenAgentDefinitions,
): readonly SessionReadableGrantSource[] {
  if (!turnCapabilities) return [];
  const views = (sessionId: string) => turnCapabilities.capturedCapabilities(sessionId);
  return [
    pluginSkillGrantSource({
      capturedSkills: (sessionId) => views(sessionId).flatMap((view) => view.skills),
    }),
    pluginAgentPackageGrantSource({
      capturedAgents: (sessionId) => views(sessionId).flatMap((view) => view.agents ?? []),
      pluginAgentOf: async (sessionId) => {
        const binding = await definitions.getSessionAgentDefinition(sessionId);
        const source =
          binding && 'pluginSource' in binding.definition
            ? (binding.definition as { readonly pluginSource?: PluginAgentIdentity }).pluginSource
            : undefined;
        return source
          ? { scopedName: source.scopedName, packageDigest: source.packageDigest }
          : undefined;
      },
    }),
  ];
}
