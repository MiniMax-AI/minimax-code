import { and, eq } from 'drizzle-orm';
import { LOCAL_PLUGIN_MARKETPLACE } from '@mavis/shared';
import { isMiniAppDesktopPluginId } from '@mavis/shared/miniapp-desktop';
import type {
  GetMiniAppAppearanceReq,
  MiniAppAppearanceResp,
  UpdateMiniAppAppearanceReq,
} from '@mavis/protocol/local';
import type { AppDb } from '../../../../infra/db/client.js';
import {
  deletePreferenceValue,
  readPreferenceValue,
  upsertPreferenceValue,
} from '../../../../infra/db/preference-values.js';
import { miniAppCreations } from '../../../../infra/db/schema/miniapp-launchpad.js';
import type { PluginSystem } from '../../plugin-system.js';
import { findInstalledLocalPlugin } from '../../plugin-system-helpers.js';
import type { MiniAppDefinition } from '../runtime/miniapp/candidate.js';
import type { PluginSnapshot } from '../runtime/snapshot-builder.js';
import { localMarketplaceSummary } from '../runtime/wire/marketplace-views.js';

interface Appearance {
  displayName?: string;
  iconUrl?: string;
}

export interface MiniAppAppearanceScope {
  readonly accountId: string;
  readonly deployment: string;
  readonly loginEpoch?: string;
}

export class MiniAppAppearanceStore {
  constructor(
    private readonly db: AppDb,
    readonly scope: () => MiniAppAppearanceScope | undefined,
    private readonly onChanged: () => void,
    private readonly onProjectionError?: (error: unknown) => void,
  ) {}

  private projectOrDefault<T>(original: T, project: () => T): T {
    try {
      return project();
    } catch (error) {
      this.onProjectionError?.(error);
      return original;
    }
  }

  projectDefinition(app: MiniAppDefinition, snapshot: PluginSnapshot): MiniAppDefinition {
    return this.projectOrDefault(app, () => {
      const scope = this.scope();
      const plugin = scope && findOwnedMiniAppDefinition(snapshot, app);
      return scope && plugin && this.owns(scope, plugin)
        ? this.project(scope, app.candidate.pluginId, app)
        : app;
    });
  }

  async request(
    system: Pick<PluginSystem, 'refreshLocalPluginsForMarketplace'>,
    req: GetMiniAppAppearanceReq,
    patch?: UpdateMiniAppAppearanceReq,
  ): Promise<MiniAppAppearanceResp> {
    const scope = this.scope();
    if (!scope || req.expectedAccountId !== scope.accountId)
      return { ok: false, code: 'unavailable' };
    if (!isMiniAppDesktopPluginId(req.pluginName)) return { ok: false, code: 'invalid_request' };
    try {
      const snapshot = await system.refreshLocalPluginsForMarketplace({ reuseCached: true });
      if (!this.isCurrent(scope)) return { ok: false, code: 'unavailable' };
      const plugin = findInstalledLocalPlugin(snapshot, {
        name: req.pluginName,
        marketplace: LOCAL_PLUGIN_MARKETPLACE,
      });
      if (!this.canEdit(scope, plugin)) {
        return { ok: false, code: 'forbidden' };
      }
      if (patch && !this.update(scope, patch)) return { ok: false, code: 'invalid_request' };
      return this.describe(scope, req.pluginName, localMarketplaceSummary(plugin, undefined));
    } catch {
      return { ok: false, code: 'failed' };
    }
  }

  projectPlugin<T extends Appearance & { darkIconUrl?: string }>(
    plugin: PluginSnapshot['localPlugins'][number],
    item: T,
  ): T & { canEditMiniAppAppearance?: boolean } {
    return this.projectOrDefault(item, () => {
      const scope = this.scope();
      if (!scope || !this.canEdit(scope, plugin)) return item;
      const custom = this.read(scope, plugin.name);
      return {
        ...item,
        ...custom,
        ...(custom.iconUrl ? { darkIconUrl: custom.iconUrl } : {}),
        canEditMiniAppAppearance: true,
      };
    });
  }

  private canEdit(
    scope: MiniAppAppearanceScope,
    plugin: PluginSnapshot['localPlugins'][number] | undefined,
  ): plugin is PluginSnapshot['localPlugins'][number] {
    return Boolean(plugin && isOwnedMiniApp(plugin) && this.owns(scope, plugin));
  }

  isCurrent(scope: MiniAppAppearanceScope): boolean {
    const current = this.scope();
    return (
      current?.accountId === scope.accountId &&
      current.deployment === scope.deployment &&
      current.loginEpoch === scope.loginEpoch
    );
  }

  recordPublication(
    scope: MiniAppAppearanceScope | undefined,
    pluginId: string,
    contentDigest: string,
  ): void {
    const owner =
      scope && this.isCurrent(scope)
        ? { accountId: scope.accountId, deployment: scope.deployment, contentDigest }
        : null;
    upsertPreferenceValue(this.db, publisherKey(pluginId), owner);
    this.onChanged();
  }

  forgetPublication(pluginId: string): void {
    // A later import must not inherit an older Launchpad creation with the same name.
    upsertPreferenceValue(this.db, publisherKey(pluginId), null);
  }

  owns(scope: MiniAppAppearanceScope, plugin: PluginSnapshot['localPlugins'][number]): boolean {
    const pluginId = plugin.name;
    const publisher = readPreferenceValue<{
      accountId: string;
      deployment: string;
      contentDigest: string;
    } | null>(this.db, publisherKey(pluginId));
    if (publisher !== undefined) {
      return (
        publisher !== null &&
        publisher.accountId === scope.accountId &&
        publisher.deployment === scope.deployment &&
        publisher.contentDigest === plugin.contentDigest
      );
    }
    // Older versions recorded the account only for Launchpad creations.
    return Boolean(
      this.db
        .select({ id: miniAppCreations.id })
        .from(miniAppCreations)
        .where(
          and(
            eq(miniAppCreations.accountId, scope.accountId),
            eq(miniAppCreations.deployment, scope.deployment),
            eq(miniAppCreations.pluginId, pluginId),
            eq(miniAppCreations.status, 'ready'),
          ),
        )
        .get(),
    );
  }

  private read(scope: MiniAppAppearanceScope, pluginId: string): Appearance {
    return readPreferenceValue<Appearance>(this.db, preferenceKey(scope, pluginId)) ?? {};
  }

  private update(scope: MiniAppAppearanceScope, req: UpdateMiniAppAppearanceReq): boolean {
    if (!validAppearancePatch(req)) return false;
    const key = preferenceKey(scope, req.pluginName);
    const previous = this.read(scope, req.pluginName);
    const displayName = req.displayName?.trim() ?? previous.displayName;
    const iconUrl = req.iconPng ?? previous.iconUrl;
    if (displayName || iconUrl) {
      upsertPreferenceValue(this.db, key, {
        ...(displayName ? { displayName } : {}),
        ...(iconUrl ? { iconUrl } : {}),
      });
    } else {
      deletePreferenceValue(this.db, key);
    }
    this.onChanged();
    return true;
  }

  private describe(
    scope: MiniAppAppearanceScope,
    pluginId: string,
    defaults: Appearance,
  ): MiniAppAppearanceResp {
    const custom = this.read(scope, pluginId);
    return {
      ok: true,
      displayName: custom.displayName ?? defaults.displayName ?? pluginId,
      iconUrl: custom.iconUrl ?? defaults.iconUrl,
      defaultDisplayName: defaults.displayName ?? pluginId,
      defaultIconUrl: defaults.iconUrl,
      hasCustomIcon: Boolean(custom.iconUrl),
    };
  }

  project<T extends Appearance>(scope: MiniAppAppearanceScope, pluginId: string, app: T): T {
    return { ...app, ...this.read(scope, pluginId) };
  }
}

function isOwnedLocalPlugin(plugin: PluginSnapshot['localPlugins'][number]): boolean {
  return (
    plugin.id.marketplace === LOCAL_PLUGIN_MARKETPLACE &&
    plugin.ownership === 'owned' &&
    !plugin.unavailableReason &&
    !plugin.nameOwner
  );
}

function isOwnedMiniApp(plugin: PluginSnapshot['localPlugins'][number]): boolean {
  return isOwnedLocalPlugin(plugin) && Boolean((plugin.authoredPlugin ?? plugin.plugin).miniapp);
}

function publisherKey(pluginId: string): string {
  return `miniapp.workspace-publisher.v1:${pluginId}`;
}

// Cold publication strips runtime contributions. The catalog definition still identifies the app.
function findOwnedMiniAppDefinition(
  snapshot: PluginSnapshot,
  app: MiniAppDefinition,
): PluginSnapshot['localPlugins'][number] | undefined {
  if (app.source !== 'local') return undefined;
  return snapshot.localPlugins.find(
    (plugin) =>
      plugin.name === app.candidate.pluginId &&
      plugin.plugin.rootPath === app.candidate.packageRoot &&
      isOwnedLocalPlugin(plugin),
  );
}

function preferenceKey(scope: MiniAppAppearanceScope, pluginId: string): string {
  return `miniapp.appearance.v1:${JSON.stringify([scope.accountId, scope.deployment, pluginId])}`;
}

function validAppearancePatch({ displayName, iconPng }: UpdateMiniAppAppearanceReq): boolean {
  if (displayName === undefined && iconPng === undefined) return false;
  if (
    displayName !== undefined &&
    (displayName.length > 120 || /[\u0000-\u001f\u007f]/u.test(displayName))
  )
    return false;
  return iconPng === undefined || iconPng === '' || validIcon(iconPng);
}

function validIcon(value: string): boolean {
  if (value.length > 96_000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u.test(value)) {
    return false;
  }
  const bytes = Buffer.from(value.slice('data:image/png;base64,'.length), 'base64');
  return (
    bytes.length >= 45 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.toString('ascii', 12, 16) === 'IHDR' &&
    bytes.readUInt32BE(16) === 128 &&
    bytes.readUInt32BE(20) === 128
  );
}
