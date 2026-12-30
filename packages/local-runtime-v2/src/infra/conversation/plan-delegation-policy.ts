/**
 * Shared Plan Mode delegation allowlist and active-scope checks used by
 * `PlanPolicyGuard` and the `task` / `task_append` / `session_send` /
 * `session_create` admission seams.
 *
 * Every check fails closed when the agent scope resolver, target session, or
 * frozen Agent definition decoding fails so defense-in-depth admission cannot
 * drift from the pre-tool guard.
 */
export const PLAN_MODE_READ_ONLY_DELEGATION_CODE = 'PLAN_MODE_READ_ONLY_DELEGATION';

export interface PlanDelegationAgentsReader {
  resolveAgentReadScope(requestedName: string): Promise<{
    readonly canonicalName?: string;
    readonly exactOwnerName?: string;
    readonly trustedBuiltin?: boolean;
  }>;
  resolveAgentDispatchable?(exactOwnerName: string): Promise<boolean | undefined>;
}

export interface PlanDelegationSessionLookupSources {
  readonly getSession?: (sessionId: string) => Promise<
    | {
        readonly interactionMode?: string;
        readonly sessionKind?: string;
        readonly parentSessionId?: string | null;
        readonly agentName: string;
      }
    | undefined
  >;
  readonly getSessionAgentDefinition?: (sessionId: string) => Promise<
    | {
        readonly definition?: object;
      }
    | undefined
  >;
  readonly agents?: PlanDelegationAgentsReader;
}

export function createPlanDelegationLookupSources(input: {
  readonly getSession?: PlanDelegationSessionLookupSources['getSession'];
  readonly getSessionAgentDefinition?: PlanDelegationSessionLookupSources['getSessionAgentDefinition'];
  readonly agents?: PlanDelegationAgentsReader;
}): PlanDelegationSessionLookupSources {
  return {
    ...(input.getSession ? { getSession: input.getSession } : {}),
    ...(input.getSessionAgentDefinition
      ? { getSessionAgentDefinition: input.getSessionAgentDefinition }
      : {}),
    ...(input.agents ? { agents: input.agents } : {}),
  };
}

export function isPlanModeReadOnlyRoleName(value: string): boolean {
  return value === 'explore' || value === 'verifier';
}

export async function isTrustedBuiltinPlanReadOnlyAgent(
  agents: PlanDelegationAgentsReader | undefined,
  requestedName: string,
): Promise<boolean> {
  const trimmed = requestedName.trim();
  if (!trimmed || trimmed.toLowerCase().startsWith('agent:') || trimmed.includes(':')) {
    return false;
  }
  if (!agents) return false;
  try {
    const scope = await agents.resolveAgentReadScope(trimmed);
    const canonical = scope.canonicalName ?? '';
    if (scope.trustedBuiltin !== true || !isPlanModeReadOnlyRoleName(canonical)) {
      return false;
    }
    const exactOwner = scope.exactOwnerName?.trim() || canonical;
    const dispatchable = await agents.resolveAgentDispatchable?.(exactOwner);
    return dispatchable !== false;
  } catch {
    return false;
  }
}

export async function isTrustedPlanReadOnlyChildSession(
  sources: PlanDelegationSessionLookupSources,
  callerSessionId: string,
  childSessionId: string,
): Promise<boolean> {
  const targetId = childSessionId.trim();
  if (!callerSessionId || !targetId || !sources.getSession) return false;
  const child = await sources.getSession(targetId);
  if (!isDirectReadOnlyRoleChild(child, callerSessionId)) return false;
  let frozen: { readonly definition?: object } | undefined;
  try {
    frozen = await sources.getSessionAgentDefinition?.(targetId);
  } catch {
    return false;
  }
  if (hasNonBuiltinFrozenOwner(frozen?.definition)) return false;
  return isTrustedBuiltinPlanReadOnlyAgent(sources.agents, child.agentName);
}

/**
 * Allows a delegated read-only Task child Turn (`explore` or `verifier`) to send
 * its investigation findings back to its own direct parent Session, matching the
 * cross-session reply envelope while keeping lateral/remote sends closed.
 *
 * When `requireParentInPlan` is true (session-level admission), the parent must
 * currently be in Plan Mode. Turn-level `PlanPolicyGuard` passes `false` so an
 * already-started `planReadOnlyChild` Turn can still deliver its reply if the
 * parent exits Plan Mode mid-Turn.
 */
export async function isTrustedPlanReadOnlyChildReplyToParent(
  sources: PlanDelegationSessionLookupSources,
  childSessionId: string,
  parentSessionId: string,
  options?: { readonly requireParentInPlan?: boolean },
): Promise<boolean> {
  const callerId = childSessionId.trim();
  const targetParentId = parentSessionId.trim();
  if (!callerId || !targetParentId || !sources.getSession) return false;
  if (options?.requireParentInPlan !== false) {
    const parent = await sources.getSession(targetParentId);
    if (parent?.interactionMode !== 'plan') return false;
  }
  return isTrustedPlanReadOnlyChildSession(sources, targetParentId, callerId);
}

export interface PlanSessionSendCandidate {
  readonly sessionId?: unknown;
  readonly session_id?: unknown;
  readonly source?: unknown;
  readonly reportBack?: unknown;
  readonly report_back?: unknown;
}

/**
 * Normalizes and validates a `session_send` candidate shape across both raw tool
 * arguments (`session_id`, `report_back`) and adapter requests (`sessionId`, `reportBack`).
 */
export function validPlanLocalSessionSendTarget(
  candidate: PlanSessionSendCandidate,
): string | undefined {
  if (candidate.source !== undefined && candidate.source !== 'local') return undefined;
  if (candidate.reportBack === true || candidate.report_back === true) return undefined;
  const target = readCandidateSessionId(candidate).trim();
  return target && target !== 'me' ? target : undefined;
}

function readCandidateSessionId(candidate: PlanSessionSendCandidate): string {
  if (typeof candidate.sessionId === 'string') return candidate.sessionId;
  if (typeof candidate.session_id === 'string') return candidate.session_id;
  return '';
}

/**
 * Single `session_send` allowlist shared by `PlanPolicyGuard` (active `plan`
 * Sessions) and `mavis-tool-adapters` (`requirePlanModeReadOnlySessionSend`):
 * permits messaging only the caller's own trusted read-only subagent children,
 * or—when the caller itself is a trusted read-only task child that entered Plan
 * Mode—replying back to its active Plan parent.
 */
export async function isAllowedPlanSessionSendTarget(
  sources: PlanDelegationSessionLookupSources,
  callerSessionId: string,
  candidate: PlanSessionSendCandidate,
): Promise<boolean> {
  const targetId = validPlanLocalSessionSendTarget(candidate);
  if (!callerSessionId || !targetId) return false;
  return (
    (await isTrustedPlanReadOnlyChildSession(sources, callerSessionId, targetId)) ||
    (await isTrustedPlanReadOnlyChildReplyToParent(sources, callerSessionId, targetId))
  );
}

export function extractOwnedUnscopedPlanAppendChildSessionId(
  task:
    | {
        readonly kind: string;
        readonly ownerSessionId?: string;
        readonly metadata?: Readonly<Record<string, unknown>>;
      }
    | undefined,
  callerSessionId: string,
): string | undefined {
  if (!callerSessionId || task?.kind !== 'subagent' || task.ownerSessionId !== callerSessionId) {
    return undefined;
  }
  const metadata = task.metadata;
  if (!metadata || isScopedOrUntrustedTaskMetadata(metadata)) return undefined;
  return typeof metadata.childSessionId === 'string' && metadata.childSessionId.length > 0
    ? metadata.childSessionId
    : undefined;
}

function isScopedOrUntrustedTaskMetadata(metadata: Readonly<Record<string, unknown>>): boolean {
  if (metadata.trustedBuiltin === false) return true;
  return [metadata.agentName, metadata.requestedAgentName].some(
    (name) => typeof name === 'string' && name.includes(':'),
  );
}

/**
 * Session-level Plan scope check for admission seams: checks only whether the
 * caller Session itself is in Plan Mode (`interactionMode === 'plan'`).
 * Delegated child Turns without persisted `interactionMode === 'plan'` are
 * governed per-Turn by `TurnPreflight.planReadOnlyChild` and `PlanPolicyGuard`,
 * so pre-Plan in-flight child Turns and user-authored manual child Turns are
 * never blocked by live parent mode lookups.
 */
export async function isSessionInActivePlanScope(
  readSession: (sessionId: string) => Promise<
    | {
        readonly interactionMode?: string;
      }
    | undefined
  >,
  caller: {
    readonly sessionId: string;
    readonly interactionMode?: string;
  },
): Promise<boolean> {
  if (!caller.sessionId) return false;
  if (caller.interactionMode === 'plan') return true;
  const live = await readSession(caller.sessionId);
  return live?.interactionMode === 'plan';
}

function isDirectReadOnlyRoleChild(
  child:
    | {
        readonly sessionKind?: string;
        readonly parentSessionId?: string | null;
        readonly agentName: string;
      }
    | undefined,
  callerSessionId: string,
): child is {
  readonly sessionKind: 'task';
  readonly parentSessionId: string;
  readonly agentName: string;
} {
  return Boolean(
    child &&
    child.sessionKind === 'task' &&
    child.parentSessionId === callerSessionId &&
    isPlanModeReadOnlyRoleName(child.agentName),
  );
}

function hasNonBuiltinFrozenOwner(definition: object | undefined): boolean {
  if (!definition) return false;
  if ('pluginSource' in definition && definition.pluginSource !== undefined) return true;
  if ('ownerInstanceId' in definition && definition.ownerInstanceId !== undefined) return true;
  if (
    'exactOwnerName' in definition &&
    typeof definition.exactOwnerName === 'string' &&
    !isPlanModeReadOnlyRoleName(definition.exactOwnerName)
  ) {
    return true;
  }
  return false;
}
