/**
 * What stops a plugin's Agent work: its arena being released, and the user switching one of its
 * permissions off. `agent.run` work is stopped outright; a `session.run` turn already running in
 * the user's session is only let go of on release, and stopped on a revoke.
 */
import type { MiniAppPermissionId } from '@mavis/shared/miniapp-surface';

import {
  READ_PERMISSION,
  RUN_PERMISSION,
  SESSION_RUN_PERMISSION,
  declares,
  judgeAccess,
  revocationError,
  type ArenaEntry,
  type GatewayState,
} from './gateway-admission.js';
import { endObservers } from './gateway-reads.js';
import { slotsOf, takeQueued, type RunSlotPool, type SlotPermission } from './run-slots.js';

/**
 * Nothing waits on a released arena (plugin stop, sleep, restart, generation cutover): its
 * observers end, its `agent.run` calls are aborted (their hidden turns stop with the plugin) and
 * every queued call is cancelled. A `session.run` call only lets go: a turn already running in
 * the user's session keeps running and keeps its slot.
 */
export function releaseArena(state: GatewayState, pluginId: string, entry: ArenaEntry): void {
  if (entry.released) return;
  entry.released = true;
  for (const controller of entry.observers) controller.abort();
  const pool = state.pools.get(pluginId);
  if (!pool) return;
  for (const permission of ['agent:run', 'session:run'] as const) {
    for (const queued of takeQueued(pool, permission)) queued.cancel();
  }
  for (const slot of slotsOf(pool, 'agent:run')) slot.controller.abort();
  for (const slot of slotsOf(pool, 'session:run')) slot.detachController.abort();
}

/**
 * The user switched a permission off. For `agent:run` / `session:run` the plugin's calls of that
 * permission are stopped (in flight: aborted, a detached `session.run` turn included; waiting:
 * refused) and the other one's are left alone; for `session:read` its observers end (they
 * resolve, like a cancel). The arena stays registered, so switching back on admits new calls
 * without a restart.
 */
export function onPermissionRevoked(
  state: GatewayState,
  pluginId: string,
  permission: MiniAppPermissionId,
): void {
  if (permission === READ_PERMISSION) {
    endObservers(state, pluginId, permission);
    return;
  }
  const slotPermission = SLOT_PERMISSION_BY_SWITCH.get(permission);
  if (!slotPermission) return;
  const arena = state.arenas.get(pluginId);
  if (permission === RUN_PERMISSION && arena && !keepsOwnObservers(state, pluginId, arena)) {
    endObservers(state, pluginId, permission);
  }
  const pool = state.pools.get(pluginId);
  if (pool) stopCalls(state, { pluginId, arena, permission, slotPermission }, pool);
}

function stopCalls(
  state: GatewayState,
  revoked: {
    readonly pluginId: string;
    readonly arena: ArenaEntry | undefined;
    readonly permission: MiniAppPermissionId;
    readonly slotPermission: SlotPermission;
  },
  pool: RunSlotPool,
): void {
  const queued = takeQueued(pool, revoked.slotPermission);
  for (const entry of queued) entry.refuse();
  const active = slotsOf(pool, revoked.slotPermission);
  for (const slot of active) slot.controller.abort(revocationError());
  if (active.length === 0 && queued.length === 0) return;
  state.options.logger.info(
    {
      pluginId: revoked.pluginId,
      ...(revoked.arena ? { processGeneration: revoked.arena.processGeneration } : {}),
      permission: revoked.permission,
      aborted: active.length,
      refused: queued.length,
    },
    'Mini App Agent runs stopped by a permission switch',
  );
}

const SLOT_PERMISSION_BY_SWITCH: ReadonlyMap<MiniAppPermissionId, SlotPermission> = new Map([
  [RUN_PERMISSION, 'agent:run'],
  [SESSION_RUN_PERMISSION, 'session:run'],
]);

/** An observer of the plugin's own session may rest on `agent.run` alone. */
function keepsOwnObservers(state: GatewayState, pluginId: string, arena: ArenaEntry): boolean {
  return (
    judgeAccess(state, pluginId, 'session.read') === 'allow' &&
    declares(arena.policy, 'session.read')
  );
}
