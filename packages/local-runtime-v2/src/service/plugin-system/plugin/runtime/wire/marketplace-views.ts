import { isUserManagedPluginMarketplace } from '@mavis/shared/plugin-id';
import {
  formatPluginId,
  LOCAL_PLUGIN_MARKETPLACE,
  OFFICIAL_PLUGIN_MARKETPLACE,
  pluginIdKey,
  type PluginId,
} from '@mavis/shared';
import {
  InstalledPluginSource,
  PluginMarketplaceSourceKind,
  type InstalledPluginSummary,
  PluginInstallationPolicy,
  type PluginMarketplaceDetail,
  type PluginMarketplaceInfo,
  type PluginMarketplaceSummary,
} from '@mavis/protocol/local';

import type {
  CatalogEntryView,
  InstalledMarketplaceState,
  MarketplaceView,
} from '../../marketplace/contracts.js';
import { pluginMatchesKeyword } from '../../marketplace/keyword-match.js';
import type { PluginSnapshot } from '../snapshot-builder.js';
import {
  categoryId,
  optionalPluginIcon,
  pluginPackageDetail,
  pluginPackageSummary,
} from './package-views.js';
import { authoredPluginVersion } from '../../source/git-remote.js';

type LocalPluginProjection = PluginSnapshot['localPlugins'][number];

/** official and local come first: not removable, not user-upgradable, no catalog count. */
export function builtInMarketplaces(): PluginMarketplaceInfo[] {
  return [
    {
      name: OFFICIAL_PLUGIN_MARKETPLACE,
      source: { kind: PluginMarketplaceSourceKind.OFFICIAL },
      builtIn: true,
      autoUpdate: false,
      installedPlugins: [],
    },
    {
      name: LOCAL_PLUGIN_MARKETPLACE,
      source: { kind: PluginMarketplaceSourceKind.LOCAL },
      builtIn: true,
      autoUpdate: false,
      installedPlugins: [],
    },
  ];
}

export function marketplaceInfo(view: MarketplaceView): PluginMarketplaceInfo {
  const { source } = view;
  return {
    name: view.name,
    ...(view.displayName ? { displayName: view.displayName } : {}),
    ...(view.description ? { description: view.description } : {}),
    source:
      source.kind === 'git'
        ? {
            kind: PluginMarketplaceSourceKind.GIT,
            url: source.url,
            ...(source.ref ? { ref: source.ref } : {}),
            ...(source.sparsePaths?.length ? { sparsePaths: [...source.sparsePaths] } : {}),
          }
        : { kind: PluginMarketplaceSourceKind.DIRECTORY, path: source.path },
    builtIn: false,
    autoUpdate: view.autoUpdate,
    pluginCount: view.pluginCount,
    installedPlugins: view.installedPlugins.map(formatPluginId),
    ...(view.lastSyncedAtMs !== undefined ? { lastSyncedAtMs: view.lastSyncedAtMs } : {}),
    ...(view.lastErrorCode ? { lastErrorCode: view.lastErrorCode } : {}),
  };
}

/** The effective Plugin holding a manifest name, from the published roster. */
export function nameHolder(snapshot: PluginSnapshot, manifestName: string): PluginId | undefined {
  const key = nameKey(manifestName);
  return snapshot.enabledPlugins.find((plugin) => nameKey(plugin.name) === key)?.id;
}

/** `name_owner` only when another Plugin holds the name. */
export function nameOwnerField(id: PluginId, owner: PluginId | undefined): { nameOwner?: string } {
  return owner && pluginIdKey(owner) !== pluginIdKey(id)
    ? { nameOwner: formatPluginId(owner) }
    : {};
}

/**
 * Identity and lifecycle hints of an installed LOCAL Plugin. User-added
 * marketplace Plugins always report update and local-change state.
 */
function installedIdentityFields(
  plugin: LocalPluginProjection,
  state: InstalledMarketplaceState | undefined,
): {
  marketplace: string;
  nameOwner?: string;
  unavailableReason?: string;
  updateAvailable?: boolean;
  hasLocalChanges?: boolean;
} {
  const unavailableReason = plugin.unavailableReason ?? state?.unavailableReason;
  return {
    marketplace: plugin.id.marketplace,
    ...nameOwnerField(plugin.id, plugin.nameOwner),
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(!isUserManagedPluginMarketplace(plugin.id.marketplace)
      ? {}
      : {
          updateAvailable: state?.updateAvailable ?? false,
          hasLocalChanges: state?.hasLocalChanges ?? false,
        }),
  };
}

export interface CatalogEntryOverlay {
  /** The installed copy of the entry's PluginId. */
  readonly installed?: LocalPluginProjection;
  readonly state?: InstalledMarketplaceState;
  /** Effective holder of the entry's manifest name in the published roster. */
  readonly holder?: PluginId;
}

/** Catalog card: catalog metadata with the installed copy's local state. */
export function catalogEntrySummary(
  entry: CatalogEntryView,
  overlay: CatalogEntryOverlay,
): PluginMarketplaceSummary {
  const { installed, state } = overlay;
  const unavailableReason =
    installed?.unavailableReason ?? state?.unavailableReason ?? entry.unavailableReason;
  return {
    ...pluginPackageSummary(
      entry.preview ?? emptyPreview(entry),
      installed !== undefined,
      installed?.enabled ?? false,
    ),
    ...catalogMetadata(entry),
    ...(installed ? { updateAvailable: state?.updateAvailable ?? false } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
    ...nameOwnerField(entry.id, installed ? installed.nameOwner : overlay.holder),
  };
}

/** Catalog fields win over the previewed manifest; the version is the resolved one. */
function catalogMetadata(entry: CatalogEntryView): Partial<PluginMarketplaceSummary> {
  return {
    name: entry.id.name,
    ...(entry.version ? { version: entry.version } : {}),
    ...(entry.displayName ? { displayName: entry.displayName } : {}),
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.author ? { author: entry.author } : {}),
    category: categoryId(entry.category),
    marketplace: entry.id.marketplace,
  };
}

/** Detail of a user-added marketplace Plugin: the installed copy when present. */
export function catalogEntryDetail(
  entry: CatalogEntryView | undefined,
  overlay: CatalogEntryOverlay & { readonly id: PluginId },
): PluginMarketplaceDetail | undefined {
  const { installed, state } = overlay;
  if (installed) {
    const dependencies = state?.dependencies ?? entry?.dependencies;
    const detail = pluginPackageDetail(installed.plugin, true, installed.enabled);
    return {
      ...detail,
      summary: {
        ...detail.summary,
        name: overlay.id.name,
        ...installedSummaryFields(installed, state),
      },
      ...(dependencies ? { dependencies: [...dependencies] } : {}),
    };
  }
  if (!entry) return undefined;
  const summary = catalogEntrySummary(entry, overlay);
  const detail = entry.preview
    ? pluginPackageDetail(entry.preview, false, false)
    : { apps: [], mcpServers: [], skills: [], exampleQueries: [] };
  return { ...detail, summary, dependencies: [...entry.dependencies] };
}

/** Every installed PluginId is listed, including copies whose name another Plugin holds. */
export function localMarketplaceSummary(
  plugin: LocalPluginProjection,
  state: InstalledMarketplaceState | undefined,
): PluginMarketplaceSummary {
  const version = authoredPluginVersion(plugin.version);
  return {
    name: plugin.id.name,
    ...(version ? { version } : {}),
    ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
    ...(plugin.description ? { description: plugin.description } : {}),
    ...(plugin.author ? { author: plugin.author } : {}),
    ...optionalPluginIcon(plugin),
    capabilities: {
      appCount: plugin.plugin.apps.length,
      mcpServerCount: plugin.plugin.mcpServers.length,
      skillCount: plugin.plugin.skills.length,
      hookCount: plugin.plugin.hooks?.length ?? 0,
      ...(plugin.plugin.harness ? { harnessCount: 1 } : {}),
      agentCount: plugin.plugin.agents?.length ?? 0,
    },
    installExists: true,
    enabled: plugin.enabled,
    installationPolicy: PluginInstallationPolicy.USER_MANAGED,
    category: categoryId(plugin.plugin.category),
    ...installedSummaryFields(plugin, state),
  };
}

/** Summary fields of an installed LOCAL Plugin; `has_local_changes` is installed-list only. */
export function localInstalledItems(
  snapshot: PluginSnapshot,
  filter: string,
  states: ReadonlyMap<string, InstalledMarketplaceState>,
  project: (
    plugin: PluginSnapshot['localPlugins'][number],
    item: PluginMarketplaceSummary,
  ) => PluginMarketplaceSummary,
): InstalledPluginSummary[] {
  return snapshot.localPlugins.flatMap((plugin) => {
    const state = states.get(pluginIdKey(plugin.id));
    const summary = project(plugin, localMarketplaceSummary(plugin, state));
    if (
      !pluginMatchesKeyword(
        [plugin.id.name, plugin.name, summary.displayName, plugin.description],
        filter,
      )
    ) {
      return [];
    }
    return [
      {
        name: summary.name,
        ...(summary.version ? { version: summary.version } : {}),
        ...(summary.displayName ? { displayName: summary.displayName } : {}),
        ...(summary.description ? { description: summary.description } : {}),
        ...(summary.author ? { author: summary.author } : {}),
        ...(summary.iconUrl ? { iconUrl: summary.iconUrl } : {}),
        ...(summary.darkIconUrl ? { darkIconUrl: summary.darkIconUrl } : {}),
        ...(summary.canEditMiniAppAppearance ? { canEditMiniAppAppearance: true } : {}),
        capabilities: summary.capabilities,
        source: InstalledPluginSource.LOCAL,
        enabled: summary.enabled,
        installationPolicy: PluginInstallationPolicy.USER_MANAGED,
        category: summary.category,
        ...installedIdentityFields(plugin, state),
      },
    ];
  });
}

export function installedSummaryFields(
  installed: LocalPluginProjection,
  state: InstalledMarketplaceState | undefined,
): Partial<PluginMarketplaceSummary> {
  const fields = installedIdentityFields(installed, state);
  return {
    marketplace: fields.marketplace,
    ...(fields.nameOwner ? { nameOwner: fields.nameOwner } : {}),
    ...(fields.unavailableReason ? { unavailableReason: fields.unavailableReason } : {}),
    ...(fields.updateAvailable === undefined ? {} : { updateAvailable: fields.updateAvailable }),
  };
}

/** Git entries are not readable before install; the card uses catalog metadata only. */
function emptyPreview(entry: CatalogEntryView) {
  return {
    source: 'LOCAL_\u0043\u004c\u0041\u0055\u0044\u0045' as const,
    manifestKind: '\u0043\u004c\u0041\u0055\u0044\u0045_CODE' as const,
    rootPath: '',
    manifestPath: '',
    name: entry.id.name,
    category: entry.category,
    exampleQueries: [],
    apps: [],
    mcpServers: [],
    skills: [],
    diagnostics: [],
  };
}

function nameKey(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
