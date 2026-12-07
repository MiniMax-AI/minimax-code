/** What a rendered profile says about coordination, trusted only for bundled built-in owners. */
import type { LocalAgentExecutionProfile } from '@mavis/harness';
import { isCoordinatorAgent, type AgentCoordinationConfig } from '@mavis/shared/agent-coordination';

/**
 * Coordinator capabilities of a profile rendered from the bundled built-in
 * catalog. A Custom, Plugin or legacy read-through owner never coordinates,
 * even if a value somehow reached its profile.
 */
export function trustedProfileCoordination(
  profile: LocalAgentExecutionProfile | undefined,
): AgentCoordinationConfig | undefined {
  if (profile?.creationSource !== 'builtin' || profile.provenance.source !== 'builtin') {
    return undefined;
  }
  return profile.coordination;
}

/**
 * A trusted coordinator owns its whole identity prompt: no workspace project
 * instructions, persona or shared runtime layers are added around it.
 */
export function isCoordinatorProfile(
  profile: LocalAgentExecutionProfile | undefined,
): profile is LocalAgentExecutionProfile &
  Required<Pick<LocalAgentExecutionProfile, 'coordination'>> {
  return isCoordinatorAgent(trustedProfileCoordination(profile));
}

/** The coordinator's own memory pipeline replaces agent-scoped memory blocks. */
export function usesCoordinatorMemoryPipeline(
  profile: LocalAgentExecutionProfile | undefined,
): boolean {
  return trustedProfileCoordination(profile)?.memoryPipeline !== undefined;
}
