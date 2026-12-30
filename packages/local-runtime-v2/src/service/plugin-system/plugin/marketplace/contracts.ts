import type { AllowedMetricName } from '@mavis/shared/local-runtime-logging/metrics';
import type { PluginId } from '@mavis/shared';

import type { MarketplaceCategoryName, ReadPluginPackage } from '../package/types.js';
import type { InstalledLocalPlugin, LocalPluginInstaller } from '../local/local-plugin-install.js';

/**
 * User-added Plugin marketplaces: discovery and acquisition only.
 *
 * A marketplace is a Git repository or a local folder with a Codex
 * (`.agents/plugins/marketplace.json`) or Claude Code (`marketplace.json` in its
 * plugin directory) catalog. Installing an entry produces an
 * ordinary LOCAL Plugin through {@link LocalPluginInstaller}; from then on the
 * PluginSystem manages it like any other local Plugin. The built-in `official`
 * and `local` marketplaces are not represented here.
 */
export interface PluginMarketplaceService {
  /** User-added marketplaces in addition order (oldest to newest). */
  list(): Promise<readonly MarketplaceView[]>;
  /**
   * Adding a source that is already registered returns that marketplace with
   * `alreadyAdded: true` and changes nothing.
   */
  add(input: AddMarketplaceInput): Promise<{
    readonly marketplace: MarketplaceView;
    readonly alreadyAdded: boolean;
  }>;
  /**
   * Re-reads catalogs (all user-added marketplaces when `name` is absent) and
   * upgrades eligible installed Plugins of refreshed Git marketplaces. A failed
   * refresh keeps the previous catalog and sets `lastErrorCode`.
   */
  refresh(name?: string): Promise<RefreshMarketplacesResult>;
  setAutoUpdate(name: string, autoUpdate: boolean): Promise<MarketplaceView>;
  /**
   * Uninstalls every Plugin installed from the marketplace, then forgets it.
   * Stops at the first failure and keeps the marketplace registered.
   */
  remove(name: string): Promise<RemoveMarketplaceResult>;
  listEntries(name: string, query: CatalogEntryQuery): Promise<CatalogEntryPage>;
  getEntry(id: PluginId): Promise<CatalogEntryView | undefined>;
  install(id: PluginId): Promise<InstalledLocalPlugin>;
  /** Replaces the installed copy whole; `discardedLocalChanges` is always empty. */
  update(id: PluginId): Promise<{
    readonly plugin: InstalledLocalPlugin;
    readonly discardedLocalChanges: readonly string[];
  }>;
  /**
   * Marketplace facts for installed LOCAL Plugins, keyed by `pluginIdKey`.
   * Plugins installed from `local` are omitted. Empty while marketplaces are
   * disabled, so those Plugins read as plain LOCAL Plugins.
   */
  describeInstalled(
    plugins: readonly InstalledLocalPlugin[],
  ): Promise<ReadonlyMap<string, InstalledMarketplaceState>>;
  /** Starts background sync for marketplaces with auto-update enabled. */
  start(): void;
  /** Resolves once initial startup garbage collection and default seeding finish. */
  whenStartupSettled(): Promise<void>;
  dispose(): Promise<void>;
}

export interface AddMarketplaceInput {
  /** GitHub `owner/repo[@ref]`, an HTTPS / ssh / scp-like / bare-host Git URL, or an absolute folder path. */
  readonly source: string;
  readonly ref?: string;
  readonly sparsePaths?: readonly string[];
  /** Git marketplaces only; defaults to true when omitted. */
  readonly autoUpdate?: boolean;
}

export interface RefreshMarketplacesResult {
  readonly marketplaces: readonly MarketplaceView[];
  readonly updated: readonly PluginId[];
  readonly failed: readonly { readonly id: PluginId; readonly code: string }[];
}

export type MarketplaceSource =
  | {
      readonly kind: 'git';
      readonly url: string;
      readonly ref?: string;
      readonly sparsePaths?: readonly string[];
    }
  | { readonly kind: 'directory'; readonly path: string };

export interface MarketplaceView {
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly source: MarketplaceSource;
  /** Always false for folder marketplaces, which load in place. */
  readonly autoUpdate: boolean;
  readonly pluginCount: number;
  readonly installedPlugins: readonly PluginId[];
  readonly lastSyncedAtMs?: number;
  readonly lastErrorCode?: string;
}

export interface RemoveMarketplaceResult {
  readonly removed: boolean;
  readonly uninstalled: readonly PluginId[];
  readonly failed: readonly { readonly id: PluginId; readonly code: string }[];
}

export interface CatalogEntryQuery {
  readonly keyword?: string;
  readonly category?: MarketplaceCategoryName;
  readonly cursor?: string;
  readonly limit?: number;
}

export type CatalogEntryUnavailableReason =
  | 'UNSUPPORTED_SOURCE'
  | 'NOT_AVAILABLE'
  | 'MANIFEST_CONFLICT'
  | 'SOURCE_MISSING';

export interface CatalogEntryView {
  /** Entry name at the marketplace. */
  readonly id: PluginId;
  readonly displayName?: string;
  readonly description?: string;
  readonly author?: string;
  /** Authored release version only; commit or tree hashes are omitted. */
  readonly version?: string;
  readonly category: MarketplaceCategoryName;
  readonly homepage?: string;
  /** Declared dependencies as written; never resolved. */
  readonly dependencies: readonly string[];
  readonly unavailableReason?: CatalogEntryUnavailableReason;
  /**
   * The package as it would install: read directly for relative entries, and
   * populated on demand (and cached) when `getEntry` inspects a Git-sourced entry.
   */
  readonly preview?: ReadPluginPackage;
}

export interface CatalogEntryPage {
  readonly entries: readonly CatalogEntryView[];
  readonly nextCursor?: string;
  readonly hasMore: boolean;
  readonly total: number;
}

export interface InstalledMarketplaceState {
  readonly updateAvailable: boolean;
  /** Always false: installed copies are not compared with the marketplace. */
  readonly hasLocalChanges: boolean;
  /** The marketplace is gone or no longer lists the entry. */
  readonly unavailableReason?: 'NOT_IN_MARKETPLACE';
  readonly dependencies: readonly string[];
}

/**
 * Inputs of `createPluginMarketplaceService` (marketplace-service.ts). State
 * lives under `${dataDir}/v2/plugin-marketplaces/`; every Git call runs
 * non-interactively with the user's existing credentials.
 */
export interface PluginMarketplaceServiceOptions {
  readonly dataDir: string;
  readonly installer: LocalPluginInstaller;
  /**
   * True on internal builds (excluding `productionParity` and Inside packages)
   * so first startup seeds the internal `common/plugins` marketplace once into
   * `registry.json`.
   */
  readonly seedInternalDefaults?: () => boolean;
  /** False when `offline` / `MCODE_OFFLINE` disables background catalog sync and seeding. */
  readonly isBackgroundNetworkAllowed?: () => boolean;
  /** @internal Override candidate Git URLs for tests of internal default seeding. */
  readonly internalDefaultSources?: readonly string[];
  /** @internal Override background seed Git timeout in ms for tests. */
  readonly internalSeedTimeoutMs?: number;
  readonly logger: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
  readonly metrics: {
    incr(name: AllowedMetricName, tags?: Record<string, string>): void;
    latency(name: AllowedMetricName, durationMs: number, tags?: Record<string, string>): void;
  };
  /** Unix ms clock; tests inject a fixed clock. */
  readonly now?: () => number;
}
