import {
  MarketplaceCategory,
  PluginInstallationPolicy,
  PluginPostInstallActionType,
  PluginPostInstallBrowser,
  PluginPostInstallSettingsPage,
  type PluginPostInstallAction as WirePluginPostInstallAction,
  type PluginMarketplaceDetail,
  type PluginMarketplaceSummary,
} from '@mavis/protocol/local';

import type {
  MarketplaceCategoryName,
  PluginPostInstallAction,
  ReadPluginPackage,
} from '../../package/types.js';
import { authoredPluginVersion } from '../../source/git-remote.js';

const CATEGORY_IDS: Readonly<Record<MarketplaceCategoryName, MarketplaceCategory>> = {
  Other: MarketplaceCategory.OTHER,
  Office: MarketplaceCategory.OFFICE,
  Studio: MarketplaceCategory.STUDIO,
  'Design & Sites': MarketplaceCategory.DESIGN_AND_SITES,
  Code: MarketplaceCategory.CODE,
  Business: MarketplaceCategory.BUSINESS,
  Sales: MarketplaceCategory.SALES,
  Productivity: MarketplaceCategory.PRODUCTIVITY,
  Tools: MarketplaceCategory.TOOLS,
  'Science & Healthcare': MarketplaceCategory.SCIENCE_AND_HEALTHCARE,
  Education: MarketplaceCategory.EDUCATION,
};

/** Wire detail of a readable package: the same view for installed and previewed Plugins. */
export function pluginPackageDetail(
  plugin: ReadPluginPackage,
  installExists: boolean,
  enabled: boolean,
): PluginMarketplaceDetail {
  return {
    summary: pluginPackageSummary(plugin, installExists, enabled),
    apps: plugin.apps.map(({ provider }) => ({ provider })),
    mcpServers: plugin.mcpServers.map((server) => ({
      name: server.name,
      transport: declaredTransport(server.configJson),
      ...(server.description ? { description: server.description } : {}),
      configJson: server.configJson,
    })),
    skills: plugin.skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      content: skill.content,
    })),
    exampleQueries: [...plugin.exampleQueries],
    ...(plugin.agents?.length
      ? {
          agents: plugin.agents.map((agent) => ({
            name: agent.scopedName,
            description: agent.description,
            content: agent.content,
          })),
        }
      : {}),
    ...(plugin.postInstall ? { postInstall: postInstallWire(plugin.postInstall) } : {}),
  };
}

export function postInstallWire(action: PluginPostInstallAction): WirePluginPostInstallAction {
  if (action.type === 'openSettings') {
    return {
      type: PluginPostInstallActionType.OPEN_SETTINGS,
      label: action.label,
      settingsPage: PluginPostInstallSettingsPage.BROWSER,
    };
  }
  return {
    type: PluginPostInstallActionType.OPEN_URL,
    label: action.label,
    url: action.url,
    ...(action.browser
      ? {
          browser:
            action.browser === 'edge'
              ? PluginPostInstallBrowser.EDGE
              : PluginPostInstallBrowser.CHROME,
        }
      : {}),
  };
}

export function pluginPackageSummary(
  plugin: ReadPluginPackage,
  installExists: boolean,
  enabled: boolean,
): PluginMarketplaceSummary {
  const version = authoredPluginVersion(plugin.version);
  return {
    name: plugin.name,
    ...(version ? { version } : {}),
    ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
    ...(plugin.description ? { description: plugin.description } : {}),
    ...(plugin.author ? { author: plugin.author } : {}),
    ...optionalPluginIcon(plugin),
    capabilities: {
      appCount: plugin.apps.length,
      mcpServerCount: plugin.mcpServers.length,
      skillCount: plugin.skills.length,
      hookCount: plugin.hooks?.length ?? 0,
      ...(plugin.harness ? { harnessCount: 1 } : {}),
      agentCount: plugin.agents?.length ?? 0,
    },
    installExists,
    enabled,
    installationPolicy: PluginInstallationPolicy.USER_MANAGED,
    category: categoryId(plugin.category),
  };
}

export function declaredTransport(configJson: string): string {
  try {
    const parsed = JSON.parse(configJson) as { type?: unknown; command?: unknown; url?: unknown };
    if (typeof parsed.type === 'string') return parsed.type;
    if (typeof parsed.command === 'string') return 'stdio';
    if (typeof parsed.url === 'string') return 'http';
  } catch {
    // The package reader already validated this object; retain a safe label if
    // an in-memory test double supplies an invalid value.
  }
  return 'unknown';
}

function localIconUrl(iconPath: string): string {
  if (iconPath.startsWith('minimax-builtin://')) return iconPath;
  return `/mavis/api/file/preview?path=${encodeURIComponent(iconPath)}`;
}

export function optionalPluginIcon(
  plugin: Pick<ReadPluginPackage, 'source' | 'iconPath' | 'darkIconPath'>,
): {
  iconUrl?: string;
  darkIconUrl?: string;
} {
  if (plugin.iconPath) {
    return {
      iconUrl: localIconUrl(plugin.iconPath),
      ...(plugin.darkIconPath ? { darkIconUrl: localIconUrl(plugin.darkIconPath) } : {}),
    };
  }
  return {};
}

export function categoryId(value: MarketplaceCategoryName): MarketplaceCategory {
  return CATEGORY_IDS[value];
}

/** Undefined for a missing or unknown wire category id. */
export function categoryName(value: number | undefined): MarketplaceCategoryName | undefined {
  if (value === undefined) return undefined;
  return (Object.keys(CATEGORY_IDS) as MarketplaceCategoryName[]).find(
    (name) => CATEGORY_IDS[name] === value,
  );
}
