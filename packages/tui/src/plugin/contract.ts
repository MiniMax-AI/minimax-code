import { isValidPluginMarketplaceName } from '@mavis/shared';

/**
 * Marketplace segment of a PluginId `<name>@<marketplace>`: the built-in `official`
 * or `local`, or the name of a user-added marketplace.
 */
export type McodePluginMarketplace = string;

export interface McodePluginCapabilities {
  readonly appCount: number;
  readonly mcpServerCount: number;
  readonly skillCount: number;
  /** Plugin subagents (official or local); absent when the Runtime reports none. */
  readonly agentCount?: number;
}

export interface McodePluginView {
  /** PluginId `<name>@<marketplace>`. */
  readonly pluginId: string;
  readonly name: string;
  readonly displayName: string;
  readonly marketplace: McodePluginMarketplace;
  readonly version?: string;
  readonly description?: string;
  readonly author?: string;
  readonly installed: boolean;
  readonly enabled: boolean;
  /** Runtime availability is independent of the saved installed/enabled state. */
  readonly unavailableReason?: string;
  readonly capabilities: McodePluginCapabilities;
}

export type McodePluginMarketplaceSourceKind = 'official' | 'local' | 'git' | 'directory';

export interface McodePluginMarketplaceView {
  readonly name: McodePluginMarketplace;
  readonly displayName?: string;
  /** `official` and `local`: cannot be added, removed, or refreshed individually. */
  readonly builtIn: boolean;
  readonly source: {
    readonly kind: McodePluginMarketplaceSourceKind;
    readonly url?: string;
    readonly ref?: string;
    readonly sparsePaths?: readonly string[];
    readonly path?: string;
  };
  readonly autoUpdate: boolean;
  /** Catalog entries; absent for the built-in marketplaces. */
  readonly pluginCount?: number;
  /** PluginIds installed from this marketplace; removing the marketplace uninstalls them. */
  readonly installedPlugins: readonly string[];
  readonly lastSyncedAtMs?: number;
  /** Latest failed add/refresh/sync; the last good catalog stays in use. */
  readonly lastErrorCode?: string;
}

export interface McodePluginMarketplaceRefresh {
  readonly marketplaces: readonly McodePluginMarketplaceView[];
  readonly updatedPlugins: readonly string[];
  readonly failedPlugins: readonly { readonly pluginId: string; readonly errorCode: string }[];
}

export interface McodePluginMarketplaceRemoval {
  /** False when an uninstall failed; the marketplace then stays added so the user can retry. */
  readonly removed: boolean;
  readonly uninstalledPlugins: readonly string[];
  readonly failedPlugins: readonly { readonly pluginId: string; readonly errorCode: string }[];
}

export interface McodePluginCatalog {
  readonly installed: readonly McodePluginView[];
  readonly available: readonly McodePluginView[];
  /** User-added marketplaces whose catalogs were merged; empty unless every catalog was listed. */
  readonly marketplaces: readonly McodePluginMarketplaceView[];
  /** User-added catalogs that couldn't be listed; everything else is still listed. */
  readonly failures: readonly McodePluginCatalogFailure[];
}

export interface McodePluginCatalogFailure {
  readonly marketplace: McodePluginMarketplace;
  readonly error: unknown;
}

export interface McodePluginRuntimeAccess {
  listInstalledPlugins(input?: {
    readonly marketplace?: McodePluginMarketplace;
  }): Promise<readonly McodePluginView[]>;
  listMarketplacePlugins(input: {
    readonly marketplace: McodePluginMarketplace;
  }): Promise<readonly McodePluginView[]>;
  mutatePlugin(input: {
    readonly action: 'install' | 'remove' | 'enable' | 'disable';
    readonly plugin: { readonly name: string; readonly marketplace: McodePluginMarketplace };
  }): Promise<{ readonly installed: boolean; readonly enabled: boolean }>;
  /** Refreshes the built-in `official` and `local` sources. */
  refreshPlugins(): Promise<void>;
  /** `official` and `local` first, then user-added marketplaces by name. */
  listPluginMarketplaces(): Promise<readonly McodePluginMarketplaceView[]>;
  addPluginMarketplace(input: {
    readonly source: string;
    readonly ref?: string;
    readonly sparsePaths?: readonly string[];
  }): Promise<{ readonly marketplace: McodePluginMarketplaceView; readonly alreadyAdded: boolean }>;
  /** Refreshes one user-added marketplace, or every one when `name` is absent. */
  refreshPluginMarketplaces(input?: {
    readonly name?: McodePluginMarketplace;
  }): Promise<McodePluginMarketplaceRefresh>;
  removePluginMarketplace(input: {
    readonly name: McodePluginMarketplace;
  }): Promise<McodePluginMarketplaceRemoval>;
}

export type McodePluginCliRequest =
  | {
      readonly action: 'list';
      readonly marketplace?: McodePluginMarketplace;
      readonly available?: boolean;
      readonly json?: boolean;
    }
  | {
      readonly action: 'add' | 'remove' | 'enable' | 'disable';
      readonly selector: string;
      readonly marketplace?: McodePluginMarketplace;
      readonly json?: boolean;
    }
  | { readonly action: 'marketplace-list'; readonly json?: boolean }
  | {
      readonly action: 'marketplace-add';
      readonly source: string;
      readonly ref?: string;
      readonly sparsePaths?: readonly string[];
      readonly json?: boolean;
    }
  | {
      readonly action: 'marketplace-refresh';
      /** Absent refreshes the built-in sources and every user-added marketplace. */
      readonly name?: McodePluginMarketplace;
      readonly json?: boolean;
    }
  | {
      readonly action: 'marketplace-remove';
      readonly name: McodePluginMarketplace;
      readonly confirmed: boolean;
      readonly json?: boolean;
    };

/** Normalizes a typed marketplace name; undefined when it can't name a marketplace. */
export function normalizeMcodePluginMarketplace(value: string): McodePluginMarketplace | undefined {
  const normalized = value.trim().toLowerCase();
  return isValidPluginMarketplaceName(normalized) ? normalized : undefined;
}

/** Runtime error code while user-added marketplaces are off; they ship in internal and test builds only. */
const PLUGIN_MARKETPLACE_DISABLED = 'PLUGIN_MARKETPLACE_DISABLED';

export const MCODE_PLUGIN_MARKETPLACES_UNAVAILABLE =
  'Plugin marketplaces are not available in this build.';

/** True when the Runtime refused a marketplace call because this build has no user-added marketplaces. */
export function isPluginMarketplacesDisabled(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    if ('code' in current && current.code === PLUGIN_MARKETPLACE_DISABLED) return true;
    if (current instanceof Error && current.message.includes(PLUGIN_MARKETPLACE_DISABLED)) {
      return true;
    }
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}
