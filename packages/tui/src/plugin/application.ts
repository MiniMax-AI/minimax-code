import {
  isBuiltInPluginMarketplace,
  LOCAL_PLUGIN_MARKETPLACE,
  OFFICIAL_PLUGIN_MARKETPLACE,
  pluginIdKey,
} from '@mavis/shared';

import {
  isPluginMarketplacesDisabled,
  type McodePluginCatalog,
  type McodePluginMarketplace,
  type McodePluginMarketplaceRefresh,
  type McodePluginMarketplaceRemoval,
  type McodePluginMarketplaceView,
  type McodePluginRuntimeAccess,
  type McodePluginView,
} from './contract.js';

export class McodePluginApplication {
  constructor(private readonly access: McodePluginRuntimeAccess) {}

  async catalog(input: {
    readonly includeAvailable: boolean;
    readonly marketplace?: McodePluginMarketplace;
  }): Promise<McodePluginCatalog> {
    if (!input.includeAvailable) {
      return {
        installed: await this.access.listInstalledPlugins({
          marketplace: input.marketplace,
        }),
        available: [],
        marketplaces: [],
        failures: [],
      };
    }
    const marketplaces = input.marketplace ? [] : await this.addedMarketplaces();
    const sources: readonly McodePluginMarketplace[] = input.marketplace
      ? [input.marketplace]
      : [
          OFFICIAL_PLUGIN_MARKETPLACE,
          LOCAL_PLUGIN_MARKETPLACE,
          ...marketplaces.map((marketplace) => marketplace.name),
        ];
    const [installed, ...listed] = await Promise.all([
      this.access.listInstalledPlugins({ marketplace: input.marketplace }),
      ...sources.map(async (marketplace) => {
        try {
          return { plugins: await this.access.listMarketplacePlugins({ marketplace }) };
        } catch (error) {
          // One unreadable user-added catalog must not hide the others.
          if (input.marketplace !== undefined || isBuiltInPluginMarketplace(marketplace)) {
            throw error;
          }
          return { plugins: [], failure: { marketplace, error } };
        }
      }),
    ]);
    const merged = new Map(
      listed.flatMap(({ plugins }) =>
        plugins.map((plugin) => [pluginIdKey(plugin), plugin] as const),
      ),
    );
    for (const plugin of installed) merged.set(pluginIdKey(plugin), plugin);
    return {
      ...partitionCatalog([...merged.values()]),
      marketplaces,
      failures: listed.flatMap(({ failure }) => (failure ? [failure] : [])),
    };
  }

  install(plugin: McodePluginView): Promise<McodePluginView> {
    return this.mutate(plugin, 'install');
  }

  remove(plugin: McodePluginView): Promise<McodePluginView> {
    return this.mutate(plugin, 'remove');
  }

  setEnabled(plugin: McodePluginView, enabled: boolean): Promise<McodePluginView> {
    return this.mutate(plugin, enabled ? 'enable' : 'disable');
  }

  /**
   * Refreshes Plugin catalogs: the built-in sources for `official` or `local`, one
   * user-added marketplace by name, or everything when no name is given. Returns the
   * refreshed user-added marketplaces and any installed Plugin upgrade outcomes; a
   * catalog sync failure carries `lastErrorCode` on the marketplace entry, kept separate
   * from individual `failedPlugins` upgrade errors.
   */
  async refresh(
    input: { readonly marketplace?: McodePluginMarketplace } = {},
  ): Promise<McodePluginMarketplaceRefresh> {
    const { marketplace } = input;
    if (marketplace === undefined) {
      const [, refreshed] = await Promise.all([
        this.access.refreshPlugins(),
        this.access.refreshPluginMarketplaces().catch(emptyRefreshWhenDisabled),
      ]);
      return refreshed;
    }
    if (isBuiltInPluginMarketplace(marketplace)) {
      await this.access.refreshPlugins();
      return EMPTY_MARKETPLACE_REFRESH;
    }
    return this.access.refreshPluginMarketplaces({ name: marketplace });
  }

  marketplaces(): Promise<readonly McodePluginMarketplaceView[]> {
    return this.access.listPluginMarketplaces();
  }

  addMarketplace(
    input: Parameters<McodePluginRuntimeAccess['addPluginMarketplace']>[0],
  ): ReturnType<McodePluginRuntimeAccess['addPluginMarketplace']> {
    return this.access.addPluginMarketplace(input);
  }

  removeMarketplace(name: McodePluginMarketplace): Promise<McodePluginMarketplaceRemoval> {
    return this.access.removePluginMarketplace({ name });
  }

  /** Empty in a build without user-added marketplaces, so browsing shows only the built-in ones. */
  private async addedMarketplaces(): Promise<readonly McodePluginMarketplaceView[]> {
    const marketplaces = await this.access
      .listPluginMarketplaces()
      .catch(noMarketplacesWhenDisabled);
    return marketplaces.filter((marketplace) => !isBuiltInPluginMarketplace(marketplace.name));
  }

  private async mutate(
    plugin: McodePluginView,
    action: 'install' | 'remove' | 'enable' | 'disable',
  ): Promise<McodePluginView> {
    const result = await this.access.mutatePlugin({
      action,
      plugin: { name: plugin.name, marketplace: plugin.marketplace },
    });
    return { ...plugin, ...result };
  }
}

const EMPTY_MARKETPLACE_REFRESH: McodePluginMarketplaceRefresh = {
  marketplaces: [],
  updatedPlugins: [],
  failedPlugins: [],
};

function emptyRefreshWhenDisabled(error: unknown): McodePluginMarketplaceRefresh {
  if (isPluginMarketplacesDisabled(error)) return EMPTY_MARKETPLACE_REFRESH;
  throw error;
}

function noMarketplacesWhenDisabled(error: unknown): readonly McodePluginMarketplaceView[] {
  if (isPluginMarketplacesDisabled(error)) return [];
  throw error;
}

function partitionCatalog(
  plugins: readonly McodePluginView[],
): Pick<McodePluginCatalog, 'installed' | 'available'> {
  const installed: McodePluginView[] = [];
  const available: McodePluginView[] = [];
  for (const plugin of plugins) {
    (plugin.installed ? installed : available).push(plugin);
  }
  return { installed, available };
}
