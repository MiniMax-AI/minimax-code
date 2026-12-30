import type {
  MiniAppCandidate,
  MiniAppNodeRuntime,
  MiniAppPersistedState,
  MiniAppPublishedView,
  MiniAppStatus,
} from '../contracts.js';
import { MiniAppError } from '../errors.js';

export interface MiniAppGeneration {
  readonly candidate: MiniAppCandidate;
  view: MiniAppPublishedView;
  accepting: boolean;
  runtime?: MiniAppNodeRuntime;
  retirementPromise?: Promise<void>;
  retirementPendingFinalization?: boolean;
}

export function activeStatusPhase(
  active: MiniAppGeneration,
  hasFailure: boolean,
): MiniAppStatus['phase'] {
  if (active.runtime) return 'active';
  return hasFailure ? 'failed' : 'cold';
}

export function requireActiveGeneration(
  active: ReadonlyMap<string, MiniAppGeneration>,
  pluginId: string,
): MiniAppGeneration {
  const generation = active.get(pluginId);
  if (!generation) {
    throw new MiniAppError('NO_ACTIVE_GENERATION', 'Mini App has no active generation');
  }
  return generation;
}

export function publishedView(
  candidate: MiniAppCandidate,
  miniAppGeneration: string,
  runtime?: MiniAppNodeRuntime,
): MiniAppPublishedView {
  return {
    pluginId: candidate.pluginId,
    miniAppGeneration,
    packageRoot: candidate.packageRoot,
    packageDigest: candidate.packageDigest,
    clientDigest: candidate.clientDigest,
    surfacePath: candidate.surfacePath,
    ...(candidate.surfaceWindow ? { surfaceWindow: candidate.surfaceWindow } : {}),
    nodeDigest: candidate.nodeDigest,
    lifecycle: candidate.lifecycle,
    ...(runtime ? { processGeneration: runtime.processGeneration, origin: runtime.origin } : {}),
  };
}

/** Keeps the loopback credential beside, never inside, the published view. */
export function runtimeLoopbackToken(runtime: MiniAppNodeRuntime | undefined): {
  readonly loopbackToken?: string;
} {
  return runtime ? { loopbackToken: runtime.loopbackToken } : {};
}

export function persistedState(
  candidate: MiniAppCandidate,
  runtime: MiniAppNodeRuntime | undefined,
  updatedAtMs: number,
): MiniAppPersistedState {
  return {
    pluginId: candidate.pluginId,
    acceptedSourceDigest: candidate.packageDigest,
    clientDigest: candidate.clientDigest,
    nodeDigest: candidate.nodeDigest,
    ...(runtime
      ? {
          preferredPort: runtime.port,
        }
      : {}),
    updatedAtMs,
  };
}

export function isReusableGeneration(
  generation: MiniAppGeneration,
  candidate: MiniAppCandidate,
): generation is MiniAppGeneration & {
  readonly candidate: MiniAppCandidate;
  runtime: MiniAppNodeRuntime;
} {
  if (!generation.runtime) return false;
  return (
    sameMiniAppProcessContract(generation.candidate, candidate) &&
    generation.runtime.nodeDigest === candidate.nodeDigest
  );
}

export function assertReusableRuntimeCurrent(
  active: ReadonlyMap<string, MiniAppGeneration>,
  candidate: MiniAppCandidate,
  reusable:
    | { readonly generation: MiniAppGeneration; readonly runtime: MiniAppNodeRuntime }
    | undefined,
): void {
  if (!reusable) return;
  const generation = active.get(candidate.pluginId);
  if (
    generation === reusable.generation &&
    generation &&
    isReusableGeneration(generation, candidate) &&
    generation.runtime === reusable.runtime
  ) {
    return;
  }
  throw new MiniAppError('SUPERSEDED', 'Reusable MiniApp runtime changed before commit');
}

export function assertGenerationRunCurrent(input: {
  readonly active: ReadonlyMap<string, MiniAppGeneration>;
  readonly pluginId: string;
  readonly runId: string;
  readonly unavailable: boolean;
}): undefined {
  const generation = input.active.get(input.pluginId);
  if (
    !input.unavailable &&
    generation?.accepting &&
    generation.runtime?.processGeneration === input.runId &&
    generation.view.processGeneration === input.runId
  ) {
    return undefined;
  }
  throw new MiniAppError(
    'SERVICE_RESTARTED',
    'Mini App service changed before this operation could be dispatched',
  );
}

export type MiniAppCandidateChange = 'none' | 'reuse' | 'restart';

/** Node process contract: the parts of a candidate a running root cannot change under. */
function sameMiniAppProcessContract(
  current: MiniAppCandidate,
  candidate: MiniAppCandidate,
): boolean {
  return (
    current.nodeDigest === candidate.nodeDigest &&
    current.nodeEntry === candidate.nodeEntry &&
    canonicalMcpEndpoints(current) === canonicalMcpEndpoints(candidate) &&
    sameMiniAppAccessPolicy(current, candidate)
  );
}

/**
 * The manifest-level grants a process was started with: Host Connector, Agent and tool access.
 * Every role that reuses a process compares through this one place.
 */
function sameMiniAppAccessPolicy(left: MiniAppCandidate, right: MiniAppCandidate): boolean {
  return (
    canonicalHostConnectorPolicy(left) === canonicalHostConnectorPolicy(right) &&
    canonicalAgentPolicy(left) === canonicalAgentPolicy(right) &&
    canonicalToolPolicy(left) === canonicalToolPolicy(right)
  );
}

/**
 * `reuse`: only ordinary package content moved (root/digest); a running root keeps serving.
 * `restart`: the process contract, client assets or surface changed; a running root must be
 * replaced, which a marketplace sync never does on its own.
 */
export function classifyMiniAppCandidateChange(
  current: MiniAppCandidate,
  next: MiniAppCandidate,
): MiniAppCandidateChange {
  if (JSON.stringify(current) === JSON.stringify(next)) return 'none';
  if (
    sameMiniAppProcessContract(current, next) &&
    current.clientDigest === next.clientDigest &&
    current.surfacePath === next.surfacePath &&
    JSON.stringify(current.surfaceWindow ?? null) === JSON.stringify(next.surfaceWindow ?? null)
  ) {
    return 'reuse';
  }
  return 'restart';
}

function canonicalMcpEndpoints(candidate: MiniAppCandidate): string {
  return JSON.stringify(
    candidate.mcpEndpoints
      .map((endpoint) => [endpoint.id, endpoint.path] as const)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  );
}

function canonicalHostConnectorPolicy(candidate: MiniAppCandidate): string {
  const policy = candidate.hostConnectorPolicy;
  return policy.kind === 'deny-all'
    ? policy.kind
    : JSON.stringify([policy.kind, [...policy.providers].sort()]);
}

function canonicalAgentPolicy(candidate: MiniAppCandidate): string {
  const policy = candidate.agentPolicy ?? { kind: 'deny-all' };
  return policy.kind === 'deny-all'
    ? policy.kind
    : JSON.stringify([policy.kind, [...policy.capabilities].sort(), policy.maxConcurrent]);
}

function canonicalToolPolicy(candidate: MiniAppCandidate): string {
  const policy = candidate.toolPolicy ?? { kind: 'deny-all' };
  return policy.kind === 'deny-all'
    ? policy.kind
    : JSON.stringify([policy.kind, [...policy.capabilities].sort()]);
}
