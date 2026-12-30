import {
  describeMiniAppPermission,
  judgeMiniAppPermission,
  type MiniAppPermissionId,
  type MiniAppPermissionState,
} from '@mavis/shared/miniapp-surface';

import type { MiniAppGrantChange, MiniAppGrantRecords } from './contracts.js';

/**
 * The one judge of Mini App grants: stored records plus the "allow this run" grants, which live
 * only in memory until the Mini App stops running or the signed-in account changes.
 */
export class MiniAppGrantLedger {
  private readonly listeners = new Set<(change: MiniAppGrantChange) => void>();
  private readonly runGrants = new Map<string, Set<MiniAppPermissionId>>();

  constructor(private readonly options: { readonly records: MiniAppGrantRecords }) {}

  judge(
    pluginId: string,
    permission: MiniAppPermissionId,
    resource?: string,
  ): MiniAppPermissionState {
    const { records } = this.options;
    const group =
      records.read(pluginId, permission) ??
      (this.hasRunGrant(pluginId, permission) ? 'allow' : undefined);
    const resourceDecision =
      resource === undefined ? undefined : records.read(pluginId, permission, resource);
    return judgeMiniAppPermission({
      descriptor: describeMiniAppPermission(permission),
      ...(group ? { group } : {}),
      ...(resourceDecision ? { resource: resourceDecision } : {}),
    });
  }

  subscribe(listener: (change: MiniAppGrantChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  hasRunGrant(pluginId: string, permission: MiniAppPermissionId): boolean {
    return this.runGrants.get(pluginId)?.has(permission) ?? false;
  }

  /** Does not notify; the caller publishes once its whole change is in place. */
  allowForRun(pluginId: string, permissions: readonly MiniAppPermissionId[]): void {
    let granted = this.runGrants.get(pluginId);
    if (!granted) this.runGrants.set(pluginId, (granted = new Set()));
    for (const permission of permissions) granted.add(permission);
  }

  /** Does not notify; the caller publishes once its whole change is in place. */
  forgetRunGrant(pluginId: string, permission: MiniAppPermissionId): void {
    const granted = this.runGrants.get(pluginId);
    granted?.delete(permission);
    if (granted?.size === 0) this.runGrants.delete(pluginId);
  }

  /** The Mini App stopped running; tells the listeners only when it held a this-run grant. */
  endRun(pluginId: string): void {
    if (!this.runGrants.delete(pluginId)) return;
    this.publish({ kind: 'reset', pluginId });
  }

  accountChanged(): void {
    this.runGrants.clear();
    this.publish({ kind: 'reset' });
  }

  publish(change: MiniAppGrantChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // The change is in effect and new calls already judge by it; a listener reports its own failure.
      }
    }
  }
}
