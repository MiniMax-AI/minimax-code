import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import { RUNTIME_FEATURE_ASSIGNMENT_PERMISSION_SNAPSHOT } from '@mavis/shared/desktop-runtime';
import type {
  ExternalAssignmentTask,
  ExecuteExternalAssignmentInput,
} from '../executor/contract.js';
import { createExternalAssignmentPurpose } from '../executor/contract.js';

type SnapshotMode = 'default' | 'auto' | 'bypassPermissions';

export interface DispatchPermissionReaders {
  bunnyMode(): Promise<'follow' | SnapshotMode>;
  globalMode(): unknown;
}

// Bare modes were once written by coordinators that had not resolved `follow`.
// Only the new protocol labels a mode as an effective dispatch-time decision.
const PREFIX = 'bunny-v1:';

function effectiveMode(value: unknown): SnapshotMode {
  // Neither host-local edit rules nor the internal switch that disables review travel over SSH.
  return value === 'auto' || value === 'bypassPermissions' ? value : 'default';
}

export function supportsPermissionSnapshot(features: readonly string[]): boolean {
  return features.includes(RUNTIME_FEATURE_ASSIGNMENT_PERMISSION_SNAPSHOT);
}

export async function dispatchPermissionMode(
  caller: string,
  features: readonly string[],
  readers?: DispatchPermissionReaders,
): Promise<string> {
  if (!readers || !isBunnyAgentName(caller) || !supportsPermissionSnapshot(features)) {
    return 'default';
  }
  try {
    const mode = await readers.bunnyMode();
    const resolved = mode === 'follow' ? readers.globalMode() : mode;
    return PREFIX + effectiveMode(resolved);
  } catch {
    return 'default';
  }
}

/** Only the SSH app-server stamps a new task. An old executor may have stored arbitrary wire text. */
export function admittedPermissionMode(input: ExecuteExternalAssignmentInput, enabled: boolean) {
  const value = input.permissionMode;
  if (
    !enabled ||
    !isBunnyAgentName(input.coordinator.agentName) ||
    typeof value !== 'string' ||
    !value.startsWith(PREFIX)
  )
    return undefined;
  return effectiveMode(value.slice(PREFIX.length));
}

export function externalPermissionMode(
  task: ExternalAssignmentTask,
  purpose: string | null | undefined,
) {
  const origin = task.coordinator;
  if (
    task.state !== 'running' ||
    task.closedAtMs !== undefined ||
    origin?.permissionSnapshotVersion !== 1 ||
    !isBunnyAgentName(origin.agentName) ||
    !origin.sessionId ||
    !origin.coordinatorId ||
    origin.coordinatorId !== task.coordinatorId
  )
    return 'default';
  if (purpose !== createExternalAssignmentPurpose(origin)) return 'default';
  return effectiveMode(task.permissionMode);
}
