import { MAC_APPS_MARKETPLACE } from '@mavis/shared/plugin-id';
import { formatPluginId, isBuiltInPluginMarketplace } from '@mavis/shared';
import type {
  CliService,
  InstalledPluginSummary,
  InstalledPluginSource,
  PluginMarketplaceSummary,
} from '@mavis/local-runtime-v2/cli-service';

import type {
  McodePluginMarketplace,
  McodePluginMarketplaceRefresh,
  McodePluginMarketplaceRemoval,
  McodePluginMarketplaceSourceKind,
  McodePluginMarketplaceView,
  McodePluginRuntimeAccess,
  McodePluginView,
} from '../../plugin/contract.js';

type PluginMarketplaceInfo = Awaited<
  ReturnType<CliService['listPluginMarketplaces']>
>['marketplaces'][number];
type PluginMarketplaceSourceKind = PluginMarketplaceInfo['source']['kind'];

const PAGE_SIZE = 200;
const MAX_PAGES = 100;
const OFFICIAL_PLUGIN_SOURCE: InstalledPluginSource = 1;
const LOCAL_PLUGIN_SOURCE: InstalledPluginSource = 2;
const MARKETPLACE_SOURCE_KINDS = new Map<
  PluginMarketplaceSourceKind,
  McodePluginMarketplaceSourceKind
>([
  [1, 'official'],
  [2, 'local'],
  [3, 'git'],
  [4, 'directory'],
]);

export class TuiPluginAccess implements McodePluginRuntimeAccess {
  constructor(private readonly cliService: CliService) {}

  async listInstalledPlugins(
    input: {
      readonly marketplace?: McodePluginMarketplace;
    } = {},
  ): Promise<readonly McodePluginView[]> {
    const plugins = await collectPages((cursor) =>
      this.cliService.listInstalledPlugins({
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      }),
    );
    return plugins
      .map(toInstalledPlugin)
      .filter(
        (plugin): plugin is McodePluginView =>
          plugin !== undefined &&
          (input.marketplace === undefined || plugin.marketplace === input.marketplace),
      );
  }

  async listMarketplacePlugins(input: {
    readonly marketplace: McodePluginMarketplace;
  }): Promise<readonly McodePluginView[]> {
    // Built-in catalogs are selected by source; user-added ones by marketplace name.
    const selector = isBuiltInPluginMarketplace(input.marketplace)
      ? { source: toGeneratedSource(input.marketplace) }
      : { marketplace: input.marketplace };
    const plugins = await collectPages((cursor) =>
      this.cliService.listMarketplacePlugins({
        ...selector,
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      }),
    );
    return plugins.flatMap((plugin) => {
      const view = toMarketplacePlugin(plugin, input.marketplace);
      return view ? [view] : [];
    });
  }

  async mutatePlugin(
    input: Parameters<McodePluginRuntimeAccess['mutatePlugin']>[0],
  ): Promise<{ readonly installed: boolean; readonly enabled: boolean }> {
    const request = {
      pluginName: input.plugin.name,
      source: toGeneratedSource(input.plugin.marketplace),
      marketplace: input.plugin.marketplace,
    };
    const response = await this.cliService[mutationMethod(input.action)](request);
    return { installed: response.installExists, enabled: response.enabled };
  }

  async refreshPlugins(): Promise<void> {
    await this.cliService.refreshPlugins();
  }

  async listPluginMarketplaces(): Promise<readonly McodePluginMarketplaceView[]> {
    const response = await this.cliService.listPluginMarketplaces({});
    return toMarketplaceViews(response.marketplaces);
  }

  async addPluginMarketplace(
    input: Parameters<McodePluginRuntimeAccess['addPluginMarketplace']>[0],
  ): Promise<{ readonly marketplace: McodePluginMarketplaceView; readonly alreadyAdded: boolean }> {
    const response = await this.cliService.addPluginMarketplace({
      source: input.source,
      ...(input.ref ? { ref: input.ref } : {}),
      ...(input.sparsePaths?.length ? { sparsePaths: [...input.sparsePaths] } : {}),
    });
    const marketplace = toMarketplaceView(response.marketplace);
    if (!marketplace) throw new Error('The Runtime returned an unreadable Plugin marketplace.');
    return { marketplace, alreadyAdded: response.alreadyAdded };
  }

  async refreshPluginMarketplaces(
    input: { readonly name?: McodePluginMarketplace } = {},
  ): Promise<McodePluginMarketplaceRefresh> {
    const response = await this.cliService.refreshPluginMarketplaces(
      input.name ? { marketplaceName: input.name } : {},
    );
    return {
      marketplaces: toMarketplaceViews(response.marketplaces),
      updatedPlugins: [...(response.updatedPlugins ?? [])],
      failedPlugins: (response.failedPlugins ?? []).map(({ pluginId, errorCode }) => ({
        pluginId,
        errorCode,
      })),
    };
  }

  async removePluginMarketplace(input: {
    readonly name: McodePluginMarketplace;
  }): Promise<McodePluginMarketplaceRemoval> {
    const response = await this.cliService.removePluginMarketplace({
      marketplaceName: input.name,
    });
    return {
      removed: response.removed,
      uninstalledPlugins: [...response.uninstalledPlugins],
      failedPlugins: response.failedPlugins.map(({ pluginId, errorCode }) => ({
        pluginId,
        errorCode,
      })),
    };
  }
}

function mutationMethod(action: Parameters<McodePluginRuntimeAccess['mutatePlugin']>[0]['action']) {
  return {
    install: 'installPlugin',
    remove: 'uninstallPlugin',
    enable: 'enablePlugin',
    disable: 'disablePlugin',
  }[action] as 'installPlugin' | 'uninstallPlugin' | 'enablePlugin' | 'disablePlugin';
}

async function collectPages<T>(
  load: (cursor?: string) => Promise<{
    readonly plugins: readonly T[];
    readonly hasMore?: boolean;
    readonly nextCursor?: string;
  }>,
): Promise<T[]> {
  const result: T[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await load(cursor);
    result.push(...response.plugins);
    const next = response.nextCursor?.trim();
    if (!response.hasMore || !next || seenCursors.has(next)) return result;
    seenCursors.add(next);
    cursor = next;
  }
  throw new Error(`Plugin catalog exceeded ${MAX_PAGES} pages.`);
}

function toInstalledPlugin(plugin: InstalledPluginSummary): McodePluginView | undefined {
  // Missing marketplace (older Runtime) means official for OFFICIAL and local for LOCAL.
  const marketplace = plugin.marketplace?.trim() || fromGeneratedSource(plugin.source);
  if (!marketplace) return undefined;
  return toPluginView(plugin, marketplace, true, plugin.enabled);
}

function toMarketplacePlugin(
  plugin: PluginMarketplaceSummary,
  marketplace: McodePluginMarketplace,
): McodePluginView | undefined {
  return toPluginView(
    plugin,
    plugin.marketplace?.trim() || marketplace,
    plugin.installExists,
    plugin.enabled,
  );
}

function toPluginView(
  plugin: InstalledPluginSummary | PluginMarketplaceSummary,
  marketplace: McodePluginMarketplace,
  installed: boolean,
  enabled: boolean,
): McodePluginView | undefined {
  const name = plugin.name.trim();
  if (!name || marketplace === MAC_APPS_MARKETPLACE) return undefined;
  return {
    pluginId: formatPluginId({ name, marketplace }),
    name,
    displayName: plugin.displayName?.trim() || name,
    marketplace,
    ...(plugin.version?.trim() ? { version: plugin.version.trim() } : {}),
    ...(plugin.description?.trim() ? { description: plugin.description.trim() } : {}),
    ...(plugin.author?.trim() ? { author: plugin.author.trim() } : {}),
    installed,
    enabled,
    ...(plugin.unavailableReason ? { unavailableReason: plugin.unavailableReason } : {}),
    capabilities: {
      appCount: plugin.capabilities.appCount,
      mcpServerCount: plugin.capabilities.mcpServerCount,
      skillCount: plugin.capabilities.skillCount,
      ...(plugin.capabilities.agentCount ? { agentCount: plugin.capabilities.agentCount } : {}),
    },
  };
}

function toMarketplaceViews(
  marketplaces: readonly PluginMarketplaceInfo[],
): McodePluginMarketplaceView[] {
  return marketplaces.flatMap((marketplace) => {
    const view = toMarketplaceView(marketplace);
    return view ? [view] : [];
  });
}

function toMarketplaceView(info: PluginMarketplaceInfo): McodePluginMarketplaceView | undefined {
  const name = info.name.trim();
  const kind = MARKETPLACE_SOURCE_KINDS.get(info.source.kind);
  if (!name || !kind) return undefined;
  const { url, ref, sparsePaths, path } = info.source;
  return {
    name,
    ...(info.displayName?.trim() ? { displayName: info.displayName.trim() } : {}),
    builtIn: info.builtIn,
    source: {
      kind,
      ...(url ? { url } : {}),
      ...(ref ? { ref } : {}),
      ...(sparsePaths?.length ? { sparsePaths: [...sparsePaths] } : {}),
      ...(path ? { path } : {}),
    },
    autoUpdate: info.autoUpdate,
    ...(typeof info.pluginCount === 'number' ? { pluginCount: info.pluginCount } : {}),
    installedPlugins: [...info.installedPlugins],
    ...(typeof info.lastSyncedAtMs === 'number' ? { lastSyncedAtMs: info.lastSyncedAtMs } : {}),
    ...(info.lastErrorCode ? { lastErrorCode: info.lastErrorCode } : {}),
  };
}

function toGeneratedSource(marketplace: McodePluginMarketplace) {
  return marketplace === 'official' ? OFFICIAL_PLUGIN_SOURCE : LOCAL_PLUGIN_SOURCE;
}

function fromGeneratedSource(source: number): McodePluginMarketplace | undefined {
  if (source === OFFICIAL_PLUGIN_SOURCE) return 'official';
  if (source === LOCAL_PLUGIN_SOURCE) return 'local';
  return undefined;
}
