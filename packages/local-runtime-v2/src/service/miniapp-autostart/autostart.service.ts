import type {
  MiniAppAutostartSetRequest,
  MiniAppAutostartState,
} from '@mavis/shared/miniapp-surface';

import type { AppDb } from '../../infra/db/client.js';
import {
  deletePreferenceValue,
  readPreferenceValue,
  upsertPreferenceValue,
} from '../../infra/db/preference-values.js';
import { MiniAppAutostartError, type MiniAppAutostartPorts } from './contracts.js';

export interface MiniAppAutostartService {
  get(pluginId: string): Promise<MiniAppAutostartState>;
  /** Errors: `NOT_FOUND` for an unavailable Mini App, `LIMIT_REACHED` when no switch is left. */
  set(input: MiniAppAutostartSetRequest): Promise<MiniAppAutostartState>;
  /**
   * Switched-on plugin ids that currently provide a Mini App, in switch-on order; undefined while
   * the Runtime account is pending or signed out, since official Mini Apps are not known yet.
   */
  listEnabledAvailable(): Promise<readonly string[] | undefined>;
  /** Drops the switch of an uninstalled Mini App. */
  forget(pluginId: string): void;
}

/**
 * The switches persist in the preference table. A switch of a disabled plugin stays stored but
 * does not count against the device limit until the plugin is available again.
 */
export class MiniAppAutostartStore implements MiniAppAutostartService {
  constructor(
    private readonly db: AppDb,
    private readonly ports: MiniAppAutostartPorts,
  ) {}

  async get(pluginId: string): Promise<MiniAppAutostartState> {
    const key = this.preferenceKey();
    if (!key) throw new MiniAppAutostartError('NOT_FOUND', 'No signed-in account');
    const current = this.read(key);
    return {
      pluginId,
      enabled: current.has(pluginId),
      ...(current.get(pluginId) ? { background: true } : {}),
      limit: this.ports.capacityLimit(),
    };
  }

  async set(input: MiniAppAutostartSetRequest): Promise<MiniAppAutostartState> {
    const key = this.preferenceKey();
    if (!key) throw new MiniAppAutostartError('NOT_FOUND', 'No signed-in account');
    const available = await this.ports.listAvailableIds();
    if (key !== this.preferenceKey() || !available.includes(input.pluginId)) {
      throw new MiniAppAutostartError('NOT_FOUND', `Mini App ${input.pluginId} is not installed`);
    }
    const current = this.read(key);
    if (input.enabled && !current.has(input.pluginId)) {
      const availableSet = new Set(available);
      const limit = this.ports.capacityLimit();
      if ([...current.keys()].filter((id) => availableSet.has(id)).length >= limit) {
        throw new MiniAppAutostartError(
          'LIMIT_REACHED',
          `At most ${limit} Mini Apps can start with the App`,
        );
      }
    }
    if (input.enabled) {
      const background = input.background === true;
      if (current.get(input.pluginId) !== background) {
        current.set(input.pluginId, background);
        this.write(key, current);
      }
    } else if (current.delete(input.pluginId)) {
      this.write(key, current);
    }
    return this.get(input.pluginId);
  }

  async listEnabledAvailable(): Promise<readonly string[] | undefined> {
    const key = this.preferenceKey();
    if (!key) return undefined;
    if (this.read(key).size === 0) return [];
    const availableSet = new Set(await this.ports.listAvailableIds());
    if (key !== this.preferenceKey()) return undefined;
    // Re-read after the await: a switch turned off or forgotten in the meantime is off.
    return [...this.read(key).keys()].filter((id) => availableSet.has(id));
  }

  forget(pluginId: string): void {
    const key = this.preferenceKey();
    if (!key) return;
    const current = this.read(key);
    if (current.delete(pluginId)) this.write(key, current);
  }

  private preferenceKey(): string | undefined {
    // Device-wide v1 entries have no owner. Never assign them to the next account to sign in.
    const scope = this.ports.accountScope();
    return scope ? `miniapp-autostart.v2:${scope}` : undefined;
  }

  private read(key: string): Map<string, boolean> {
    const value = readPreferenceValue(this.db, key);
    const result = new Map<string, boolean>();
    if (!Array.isArray(value)) return result;
    for (const item of value) {
      if (typeof item === 'string' && item && !result.has(item)) result.set(item, false);
      if (item && typeof item === 'object' && typeof item.background === 'string') {
        result.set(item.background, true);
      }
    }
    return result;
  }

  private write(key: string, apps: ReadonlyMap<string, boolean>): void {
    if (apps.size === 0) deletePreferenceValue(this.db, key);
    else {
      upsertPreferenceValue(
        this.db,
        key,
        [...apps].map(([pluginId, background]) =>
          background ? { background: pluginId } : pluginId,
        ),
      );
    }
  }
}
