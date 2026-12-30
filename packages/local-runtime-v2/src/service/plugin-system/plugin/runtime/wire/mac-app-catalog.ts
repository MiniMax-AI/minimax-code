import { MAC_APPS_MARKETPLACE } from '@mavis/shared/plugin-id';
import { appNames, canonicalMacAppName, macAppRoot, supportsMacApps } from '../../local/mac-app-roots.js';
import { readMiniMaxPluginPackage } from '../../package/minimax-reader.js';
import { pluginMatchesKeyword } from '../../marketplace/keyword-match.js';
import { findInstalledLocalPlugin } from '../../../plugin-system-helpers.js';
import { installedSummaryFields, nameHolder, nameOwnerField } from './marketplace-views.js';
import { pluginPackageDetail } from './package-views.js';
import type { PluginSnapshot } from '../snapshot-builder.js';
import { PluginDesktopFacadeError } from './plugin-selector.js';

const tag = { key: 'mac', displayName: 'Mac' };

export class MacAppCatalog {
  private readonly packages = new Map<string, Awaited<ReturnType<typeof readMiniMaxPluginPackage>>>();

  async read(input: string) {
    const name = canonicalMacAppName(input);
    if (!supportsMacApps() || !name) {
      throw new PluginDesktopFacadeError('PLUGIN_NOT_FOUND');
    }
    let entry = this.packages.get(name);
    if (!entry) {
      entry = await this.readPackage(name);
      this.packages.set(name, entry);
    }
    return entry;
  }

  private readPackage(name: string) {
    return readMiniMaxPluginPackage(macAppRoot(name), { source: 'LOCAL_MINIMAX' });
  }

  async detail(name: string, snapshot: PluginSnapshot) {
    const plugin = await this.read(name);
    const id = { name: plugin.name, marketplace: MAC_APPS_MARKETPLACE };
    const installed = findInstalledLocalPlugin(snapshot, id);
    const detail = pluginPackageDetail(plugin, Boolean(installed), installed?.enabled ?? false);
    return {
      ...detail,
      summary: {
        ...detail.summary,
        ...(installed
          ? installedSummaryFields(installed, undefined)
          : { marketplace: id.marketplace, ...nameOwnerField(id, nameHolder(snapshot, plugin.name)) }),
        tags: [tag],
      },
    };
  }

  async list(snapshot: PluginSnapshot, keyword = '') {
    const entries =
      supportsMacApps()
        ? await Promise.all(appNames.map((name) => this.detail(name, snapshot)))
        : [];
    return entries
      .map((entry) => entry.summary)
      .filter((plugin) =>
        pluginMatchesKeyword(
          [plugin.name, plugin.displayName, plugin.description, tag.displayName],
          keyword,
        ),
      );
  }
}
