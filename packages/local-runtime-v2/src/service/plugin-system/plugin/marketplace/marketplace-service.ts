import type { LegacyMetricName } from '@mavis/shared/local-runtime-logging/metrics';
import { createHash } from 'node:crypto';
import path from 'node:path';

import {
  isBuiltInPluginMarketplace,
  pluginIdKey,
  samePluginId,
  type PluginId,
} from '@mavis/shared';

import { PluginSystemError } from '../../errors.js';
import { settleInBackground } from '../../plugin-system-helpers.js';
import type { InstalledLocalPlugin, PreparedPluginPackage } from '../local/local-plugin-install.js';
import type { ReadPluginPackage } from '../package/types.js';
import { pathObjectShas, resolveHead } from '../source/git-checkout.js';
import { authoredPluginVersion } from '../source/git-remote.js';
import { AutoUpdater } from './auto-updater.js';
import {
  entryNameKey,
  findCatalogEntry,
  readCatalog,
  type Catalog,
  type CatalogEntry,
  type EntrySource,
} from './catalog.js';
import type {
  AddMarketplaceInput,
  CatalogEntryPage,
  CatalogEntryQuery,
  CatalogEntryUnavailableReason,
  CatalogEntryView,
  InstalledMarketplaceState,
  MarketplaceView,
  PluginMarketplaceService,
  PluginMarketplaceServiceOptions,
  RefreshMarketplacesResult,
  RemoveMarketplaceResult,
} from './contracts.js';
import {
  errorCodeOf,
  errorReasonOf,
  MarketplaceErrorCode,
  marketplaceError,
  normalizeMarketplaceError,
} from './errors.js';
import { InstallRecords, type InstallRecord } from './installs.js';
import {
  declaredComponentPaths,
  EntryMaterializer,
  inspectRelativeEntry,
  manifestDependencies,
  manifestVersion,
  probeManifest,
  type RelativeEntryState,
} from './materializer.js';
import {
  MarketplaceRegistry,
  parseMarketplaceSource,
  resolveMarketplaceSource,
  type ResolvedMarketplaceSource,
  type StoredMarketplace,
} from './registry.js';

/** Operations timed in plugin_marketplace_<operation>_total and _duration_ms (legacy names). */
type MarketplaceMetricOperation = 'add' | 'remove' | 'install' | 'update' | 'refresh';

const INTERNAL_DEFAULT_MARKETPLACE_NAME = 'minimax-plugins';
const DEFAULT_INTERNAL_SEED_TIMEOUT_MS = 30_000;

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const REMOTE_HEAD_TIMEOUT_MS = 30_000;

/** A marketplace with its catalog read once per operation. */
interface MarketContext {
  readonly record: StoredMarketplace;
  readonly root?: string;
  readonly catalog?: Catalog;
  readonly errorCode?: string;
}

/** A catalog entry with everything derived from the marketplace files. */
interface ResolvedEntry {
  readonly entry: CatalogEntry;
  /** Relative entries only. */
  readonly state?: RelativeEntryState;
  /** Authored human-readable version only; commit or tree hashes are omitted. */
  readonly declaredVersion?: string;
  /** Content/commit revision recorded in `installs.json` for update checks. */
  readonly revision?: string;
  readonly unavailableReason?: CatalogEntryUnavailableReason;
  readonly dependencies: readonly string[];
}

interface Material {
  readonly prepared: PreparedPluginPackage;
  readonly revision?: string;
  readonly remoteHead?: string;
}

type UpdateResult = Awaited<ReturnType<PluginMarketplaceService['update']>>;

export function createPluginMarketplaceService(
  options: PluginMarketplaceServiceOptions,
): PluginMarketplaceService {
  return new MarketplaceService(options);
}

/**
 * Discovery and acquisition for user-added marketplaces. Installed Plugins are
 * ordinary LOCAL Plugins: every install, update, and uninstall goes through
 * the LocalPluginInstaller port. Mutations run one at a time. Every public
 * operation checks the release gate first, so a disabled build never reaches
 * Git or the marketplace state directory.
 */
class MarketplaceService implements PluginMarketplaceService {
  private readonly now: () => number;
  private readonly registry: MarketplaceRegistry;
  private readonly installs: InstallRecords;
  private readonly materializer: EntryMaterializer;
  private readonly autoUpdater: AutoUpdater;
  private readonly exclusive = createSerialQueue();
  private readonly previewGenerations = new Map<string, number>();
  private startupPromise?: Promise<void>;
  private backgroundAbort?: AbortController;
  private started = false;
  private disposed = false;

  constructor(private readonly options: PluginMarketplaceServiceOptions) {
    this.now = options.now ?? Date.now;
    this.registry = new MarketplaceRegistry({ dataDir: options.dataDir, now: this.now });
    this.installs = new InstallRecords(this.registry.stateDir);
    this.materializer = new EntryMaterializer(options.dataDir);
    this.autoUpdater = new AutoUpdater(
      { candidates: () => this.autoSyncCandidates(), sync: (name) => this.autoSync(name) },
      { now: this.now, onError: (error) => this.reportBackgroundFailure(error) },
    );
  }

  async list(): Promise<readonly MarketplaceView[]> {
    const [records, installed] = await Promise.all([this.registry.list(), this.installedOrEmpty()]);
    return Promise.all(records.map((record) => this.view(record, installed)));
  }

  async add(
    input: AddMarketplaceInput,
  ): Promise<{ readonly marketplace: MarketplaceView; readonly alreadyAdded: boolean }> {
    this.assertUsable();
    let source: ResolvedMarketplaceSource;
    try {
      source = await resolveMarketplaceSource(input);
    } catch (error) {
      throw normalizeMarketplaceError(error);
    }
    return this.exclusive(async () => {
      const startedAt = this.now();
      const fields = { kind: source.kind, ...hostField(source) };
      try {
        const { record, alreadyAdded } = await this.registry.add(source);
        if (!alreadyAdded) this.bumpPreviewGeneration(record.name);
        this.observe('add', { result: 'ok', kind: source.kind }, startedAt);
        this.options.logger.info('plugin marketplace added', {
          ...fields,
          marketplace: record.name,
          alreadyAdded,
        });
        return {
          marketplace: await this.view(record, await this.installedOrEmpty()),
          alreadyAdded,
        };
      } catch (error) {
        const code = errorCodeOf(error);
        this.observe('add', { result: 'error', kind: source.kind, code }, startedAt);
        this.options.logger.warn('plugin marketplace add failed', { ...fields, code });
        throw normalizeMarketplaceError(error);
      }
    });
  }

  async refresh(name?: string): Promise<RefreshMarketplacesResult> {
    this.assertUsable();
    const names =
      name === undefined ? (await this.registry.list()).map((item) => item.name) : [name];
    const refreshed: StoredMarketplace[] = [];
    const updated: PluginId[] = [];
    const failed: { readonly id: PluginId; readonly code: string }[] = [];
    for (const each of names) {
      const record = await this.exclusive(async () =>
        name !== undefined || (await this.registry.find(each))
          ? this.refreshOne(each, 'manual')
          : undefined,
      );
      if (!record) continue;
      refreshed.push(record);
      if (record.source.kind === 'git' && !record.lastErrorCode) {
        const outcome = await this.upgradeEligibleInstalled(record.name, 'manual');
        updated.push(...outcome.updated);
        failed.push(...outcome.failed);
      }
    }
    const installed = await this.installedOrEmpty();
    return {
      marketplaces: await Promise.all(refreshed.map((record) => this.view(record, installed))),
      updated,
      failed,
    };
  }

  async setAutoUpdate(name: string, autoUpdate: boolean): Promise<MarketplaceView> {
    this.assertUsable();
    const record = await this.exclusive(() => this.registry.setAutoUpdate(name, autoUpdate));
    return this.view(record, await this.installedOrEmpty());
  }

  async remove(name: string): Promise<RemoveMarketplaceResult> {
    this.assertUsable();
    return this.exclusive(async () => {
      if (!(await this.registry.find(name))) throw notFound();
      const installed = (await this.options.installer.listInstalled()).filter(
        (plugin) => plugin.id.marketplace === name,
      );
      const uninstalled: PluginId[] = [];
      for (const plugin of installed) {
        const code = await this.uninstallFailure(plugin.id);
        if (code) {
          // The marketplace stays so the user can retry; nothing else is touched.
          this.observe('remove', { result: 'error', code }, this.now());
          return { removed: false, uninstalled, failed: [{ id: plugin.id, code }] };
        }
        uninstalled.push(plugin.id);
      }
      await this.registry.forget(name);
      this.bumpPreviewGeneration(name);
      this.observe('remove', { result: 'ok' }, this.now());
      this.options.logger.info('plugin marketplace removed', {
        marketplace: name,
        uninstalled: uninstalled.length,
      });
      return { removed: true, uninstalled, failed: [] };
    });
  }

  async listEntries(name: string, query: CatalogEntryQuery): Promise<CatalogEntryPage> {
    const record = await this.registry.find(name);
    if (!record) throw notFound();
    const market = await this.loadMarket(record);
    const matching = filterEntries(market.catalog?.entries ?? [], query);
    const offset = cursorOffset(query.cursor);
    const end = offset + pageSize(query.limit);
    const resolved = await this.resolveEntries(market, matching.slice(offset, end));
    const entries = await Promise.all(
      resolved.map((item) => this.entryView(market, item, { fetchRemotePreview: false })),
    );
    const hasMore = end < matching.length;
    return {
      entries,
      hasMore,
      total: matching.length,
      ...(hasMore ? { nextCursor: String(end) } : {}),
    };
  }

  async getEntry(id: PluginId): Promise<CatalogEntryView | undefined> {
    const record = await this.registry.find(id.marketplace);
    const market = record ? await this.loadMarket(record) : undefined;
    const entry = market?.catalog ? findCatalogEntry(market.catalog, id.name) : undefined;
    if (!market || !entry) return undefined;
    return this.entryView(market, await this.resolveEntry(market, entry), {
      fetchRemotePreview: true,
    });
  }

  async install(id: PluginId): Promise<InstalledLocalPlugin> {
    this.assertUsable();
    return this.exclusive(async () => {
      const startedAt = this.now();
      try {
        const plugin = await this.installEntry(id);
        this.observe('install', { result: 'ok', mode: plugin.ownership }, startedAt);
        this.options.logger.info('plugin marketplace entry installed', {
          marketplace: id.marketplace,
          mode: plugin.ownership,
        });
        return plugin;
      } catch (error) {
        const code = errorCodeOf(error);
        this.observe('install', { result: 'error', code }, startedAt);
        this.options.logger.warn('plugin marketplace entry install failed', {
          marketplace: id.marketplace,
          code,
        });
        throw normalizeMarketplaceError(error);
      }
    });
  }

  async update(id: PluginId): Promise<UpdateResult> {
    this.assertUsable();
    return this.exclusive(async () => {
      const startedAt = this.now();
      try {
        const result = await this.replaceInstalled(await this.updateTarget(id));
        this.observe('update', { result: 'ok', trigger: 'manual' }, startedAt);
        return result;
      } catch (error) {
        const code = errorCodeOf(error);
        this.observe('update', { result: 'error', trigger: 'manual', code }, startedAt);
        throw normalizeMarketplaceError(error);
      }
    });
  }

  async describeInstalled(
    plugins: readonly InstalledLocalPlugin[],
  ): Promise<ReadonlyMap<string, InstalledMarketplaceState>> {
    const states = new Map<string, InstalledMarketplaceState>();
    const groups = groupByMarketplace(
      plugins.filter((plugin) => !isBuiltInPluginMarketplace(plugin.id.marketplace)),
    );
    if (groups.size === 0) return states;
    const [records, installRecords] = await Promise.all([
      this.registry.list(),
      this.installs.read(plugins),
    ]);
    for (const [marketplace, group] of groups) {
      const record = records.find((item) => item.name === marketplace);
      const market = record ? await this.loadMarket(record) : undefined;
      for (const [key, state] of await this.describeGroup(market, group, installRecords)) {
        states.set(key, state);
      }
    }
    return states;
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    const backgroundAbort = new AbortController();
    this.backgroundAbort = backgroundAbort;
    const startup = this.runStartup(backgroundAbort.signal);
    this.startupPromise = startup;
    settleInBackground(startup);
    this.autoUpdater.start();
  }

  private async runStartup(signal: AbortSignal): Promise<void> {
    try {
      await this.exclusive(() => this.registry.collectGarbage());
      await this.seedInternalDefaultMarketplaces(signal);
    } catch {
      // Startup garbage collection and seeding are best-effort background tasks.
    }
  }

  async whenStartupSettled(): Promise<void> {
    await (this.startupPromise ?? Promise.resolve());
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.backgroundAbort?.abort();
    await this.autoUpdater.dispose();
    await this.whenStartupSettled();
    // Drain operations accepted before dispose.
    await this.exclusive(async () => undefined);
  }

  private async refreshOne(
    name: string,
    trigger: 'manual' | 'auto',
    signal?: AbortSignal,
  ): Promise<StoredMarketplace> {
    const startedAt = this.now();
    const record = await this.registry.refresh(name, signal ? { signal } : undefined);
    const code = record.lastErrorCode;
    if (code) {
      this.observe('refresh', { result: 'error', trigger, code }, startedAt);
      this.options.logger.warn('plugin marketplace refresh failed', {
        marketplace: name,
        trigger,
        code,
      });
      return record;
    }
    this.bumpPreviewGeneration(name);
    await this.refreshRemoteHeads(record, signal);
    this.observe('refresh', { result: 'ok', trigger }, startedAt);
    return record;
  }

  /** Latest commits of installed Git-sourced entries; only refresh touches the network. */
  private async refreshRemoteHeads(record: StoredMarketplace, signal?: AbortSignal): Promise<void> {
    if (record.source.kind !== 'git') return;
    const market = await this.loadMarket(record);
    const records = await this.installs.read(await this.installedOrEmpty());
    const pending = [...records.values()].flatMap((install) => {
      const entry =
        install.id.marketplace === record.name && market.catalog
          ? findCatalogEntry(market.catalog, install.id.name)
          : undefined;
      return entry?.source.kind === 'git' && !entry.source.sha
        ? [{ install, source: entry.source }]
        : [];
    });
    if (pending.length === 0) return;
    for (const { install, source } of pending) {
      if (signal?.aborted) return;
      const head = await this.remoteHeadOrUndefined(record.name, source, signal);
      if (head) records.set(pluginIdKey(install.id), { ...install, remoteHead: head });
    }
    if (signal?.aborted) return;
    await this.installs.write(records.values());
  }

  private async remoteHeadOrUndefined(
    marketplace: string,
    source: Extract<EntrySource, { kind: 'git' }>,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    try {
      return await resolveHead(source.remote, source.ref, {
        timeoutMs: REMOTE_HEAD_TIMEOUT_MS,
        signal,
      });
    } catch (error) {
      if (signal?.aborted) return undefined;
      this.options.logger.warn('plugin marketplace entry head check failed', {
        marketplace,
        host: source.remote.displayHost(),
        code: errorCodeOf(error),
      });
      return undefined;
    }
  }

  private async installEntry(id: PluginId): Promise<InstalledLocalPlugin> {
    const { market, resolved } = await this.requireEntry(id);
    const entryId = { name: resolved.entry.name, marketplace: market.record.name };
    const installed = await this.options.installer.listInstalled();
    if (installed.some((plugin) => samePluginId(plugin.id, entryId))) {
      throw new PluginSystemError('PLUGIN_ALREADY_EXISTS', 'Plugin is already installed');
    }
    const state = resolved.state;
    if (market.record.source.kind === 'directory' && state && !state.assembled) {
      if (resolved.unavailableReason) throw entryUnavailable(resolved.unavailableReason);
      // Folder marketplaces load relative entries in place: no copy, no writes.
      const input = await this.materializer.linkInput(resolved.entry, state);
      return this.options.installer.link({ id: entryId, ...input });
    }
    return this.installOwned(market, resolved, { id: entryId, replacing: false });
  }

  private async installOwned(
    market: MarketContext,
    resolved: ResolvedEntry,
    target: { readonly id: PluginId; readonly replacing: boolean; readonly signal?: AbortSignal },
  ): Promise<InstalledLocalPlugin> {
    const material = await this.materialize(market, resolved, target.signal);
    try {
      const plugin = await this.options.installer.acceptOwned(
        material.prepared,
        target.replacing ? { id: target.id, replacing: true } : { id: target.id },
      );
      await this.recordInstall(plugin, material);
      return plugin;
    } finally {
      await material.prepared.discard();
    }
  }

  private async materialize(
    market: MarketContext,
    resolved: ResolvedEntry,
    signal?: AbortSignal,
  ): Promise<Material> {
    const { entry } = resolved;
    if (resolved.unavailableReason) throw entryUnavailable(resolved.unavailableReason);
    if (entry.source.kind === 'git') {
      const { prepared, commitSha } = await this.materializer.fromGit(
        entry,
        entry.source,
        signal ? { signal } : undefined,
      );
      return { prepared, revision: entry.version ?? commitSha, remoteHead: commitSha };
    }
    if (!resolved.state || !market.root) throw entryUnavailable('SOURCE_MISSING');
    const prepared = await this.materializer.fromCatalogRoot(entry, resolved.state);
    return { prepared, ...(resolved.revision ? { revision: resolved.revision } : {}) };
  }

  // Best effort: the Plugin is installed either way; without a record it only
  // loses update and local-change detection.
  private async recordInstall(plugin: InstalledLocalPlugin, material: Material): Promise<void> {
    try {
      const record: InstallRecord = {
        id: plugin.id,
        rootPath: plugin.rootPath,
        installedDigest: plugin.contentDigest,
        ...(material.revision ? { version: material.revision } : {}),
        ...(material.remoteHead ? { remoteHead: material.remoteHead } : {}),
      };
      await this.installs.put(record, await this.installedOrEmpty());
    } catch (error) {
      this.options.logger.warn('plugin marketplace install record failed', {
        marketplace: plugin.id.marketplace,
        code: errorCodeOf(error),
      });
    }
  }

  /**
   * The installed copy is a cache of the marketplace entry: an update replaces it
   * whole, like a reinstall. Edits and runtime files inside it (bytecode caches,
   * logs) are not preserved; Folder marketplaces load in place for editing.
   */
  private async updateTarget(id: PluginId): Promise<InstalledLocalPlugin> {
    const installed = await this.options.installer.listInstalled();
    const current = installed.find((plugin) => samePluginId(plugin.id, id));
    if (!current) throw new PluginSystemError('PLUGIN_NOT_FOUND', 'Plugin is not installed');
    const record = await this.registry.find(current.id.marketplace);
    if (!record) throw notFound();
    if (record.source.kind === 'directory' || current.ownership === 'linked') {
      throw marketplaceError(
        MarketplaceErrorCode.UPDATE_UNSUPPORTED,
        'Folder marketplaces load in place and are not upgraded',
      );
    }
    return current;
  }

  private async replaceInstalled(
    current: InstalledLocalPlugin,
    signal?: AbortSignal,
  ): Promise<UpdateResult> {
    const { market, resolved } = await this.requireEntry(current.id);
    const plugin = await this.installOwned(market, resolved, {
      id: current.id,
      replacing: true,
      signal,
    });
    return { plugin, discardedLocalChanges: [] };
  }

  private async requireEntry(
    id: PluginId,
  ): Promise<{ readonly market: MarketContext; readonly resolved: ResolvedEntry }> {
    const record = await this.registry.find(id.marketplace);
    if (!record) throw notFound();
    const market = await this.loadMarket(record);
    if (!market.catalog) {
      throw marketplaceError(
        MarketplaceErrorCode.MANIFEST_NOT_FOUND,
        'Marketplace catalog is unreadable',
      );
    }
    const entry = findCatalogEntry(market.catalog, id.name);
    if (!entry)
      throw new PluginSystemError('PLUGIN_NOT_FOUND', 'Plugin is not listed in the marketplace');
    return { market, resolved: await this.resolveEntry(market, entry) };
  }

  private async describeGroup(
    market: MarketContext | undefined,
    plugins: readonly InstalledLocalPlugin[],
    installRecords: ReadonlyMap<string, InstallRecord>,
  ): Promise<Map<string, InstalledMarketplaceState>> {
    const catalog = market?.catalog;
    const listed = catalog
      ? plugins.flatMap((plugin) => findCatalogEntry(catalog, plugin.id.name) ?? [])
      : [];
    const resolved = market ? await this.resolveEntries(market, listed) : [];
    const byName = new Map(resolved.map((item) => [entryNameKey(item.entry.name), item]));
    const states = await Promise.all(
      plugins.map(async (plugin) => {
        const key = pluginIdKey(plugin.id);
        const item = byName.get(entryNameKey(plugin.id.name));
        return [
          key,
          await describeInstalledPlugin(market, plugin, item, installRecords.get(key)),
        ] as const;
      }),
    );
    return new Map(states);
  }

  private async resolveEntries(
    market: MarketContext,
    entries: readonly CatalogEntry[],
  ): Promise<ResolvedEntry[]> {
    const states = await Promise.all(entries.map((entry) => this.inspect(market, entry)));
    const objects = await snapshotObjects(market, entries, states);
    return entries.map((entry, index) => resolveEntry(market, entry, states[index], objects));
  }

  private async resolveEntry(market: MarketContext, entry: CatalogEntry): Promise<ResolvedEntry> {
    const state = await this.inspect(market, entry);
    return resolveEntry(market, entry, state, await snapshotObjects(market, [entry], [state]));
  }

  private async inspect(
    market: MarketContext,
    entry: CatalogEntry,
  ): Promise<RelativeEntryState | undefined> {
    if (entry.source.kind !== 'relative' || !market.root) return undefined;
    return inspectRelativeEntry(market.root, entry, entry.source);
  }

  private async entryView(
    market: MarketContext,
    resolved: ResolvedEntry,
    options: { readonly fetchRemotePreview?: boolean } = {},
  ): Promise<CatalogEntryView> {
    const { entry, state } = resolved;
    let preview: ReadPluginPackage | undefined;
    if (!resolved.unavailableReason) {
      if (state) {
        preview = await this.materializer.preview(entry, state);
      } else if (entry.source.kind === 'git') {
        const expectedGeneration = this.previewGenerationOf(market.record.name);
        const expectedSnapshot = market.record.snapshot;
        const expectedSyncedAtMs = market.record.lastSyncedAtMs;
        preview = await this.materializer.previewFromGit(
          entry,
          entry.source,
          gitPreviewCacheDirectory(
            this.registry.previewsDir,
            { record: market.record, generation: expectedGeneration },
            entry,
            entry.source,
          ),
          {
            allowNetwork: options.fetchRemotePreview === true,
            publishCache: (publish) =>
              this.exclusive(async () => {
                if (
                  this.disposed ||
                  this.previewGenerationOf(market.record.name) !== expectedGeneration
                ) {
                  return false;
                }
                const current = await this.registry.find(market.record.name);
                if (
                  !current ||
                  current.snapshot !== expectedSnapshot ||
                  current.lastSyncedAtMs !== expectedSyncedAtMs
                ) {
                  return false;
                }
                await publish();
                return true;
              }),
          },
        );
      }
    }
    return {
      id: { name: entry.name, marketplace: market.record.name },
      ...displayFields(resolved, preview),
      dependencies: resolved.dependencies,
      ...(resolved.unavailableReason ? { unavailableReason: resolved.unavailableReason } : {}),
      ...(preview ? { preview } : {}),
    };
  }

  private async loadMarket(record: StoredMarketplace): Promise<MarketContext> {
    const root = this.registry.rootOf(record);
    if (!root) return { record, errorCode: MarketplaceErrorCode.MANIFEST_NOT_FOUND };
    try {
      return { record, root, catalog: (await readCatalog(root)).catalog };
    } catch (error) {
      return { record, root, errorCode: errorCodeOf(error) };
    }
  }

  private async view(
    record: StoredMarketplace,
    installed: readonly InstalledLocalPlugin[],
  ): Promise<MarketplaceView> {
    const market = await this.loadMarket(record);
    const lastErrorCode = record.lastErrorCode ?? market.errorCode;
    return {
      name: record.name,
      ...definedStrings({
        displayName: market.catalog?.displayName,
        description: market.catalog?.description,
        lastErrorCode,
      }),
      source: record.source,
      autoUpdate: record.source.kind === 'git' && record.autoUpdate,
      pluginCount: market.catalog?.entries.length ?? 0,
      installedPlugins: installed
        .filter((plugin) => plugin.id.marketplace === record.name)
        .map((plugin) => plugin.id),
      ...(record.lastSyncedAtMs === undefined ? {} : { lastSyncedAtMs: record.lastSyncedAtMs }),
    };
  }

  private async autoSyncCandidates(): Promise<{ name: string; lastSyncedAtMs?: number }[]> {
    if (this.backgroundSyncDisabled()) return [];
    return (await this.registry.list())
      .filter((record) => record.source.kind === 'git' && record.autoUpdate)
      .map((record) => ({
        name: record.name,
        ...(record.lastSyncedAtMs === undefined ? {} : { lastSyncedAtMs: record.lastSyncedAtMs }),
      }));
  }

  /** Refreshes one marketplace, then updates its eligible installed Plugins. */
  private async autoSync(name: string): Promise<void> {
    const signal = this.backgroundAbort?.signal;
    if (this.backgroundSyncDisabled() || signal?.aborted) return;
    let record: StoredMarketplace | undefined;
    try {
      record = await this.exclusive(async () => {
        if (this.backgroundSyncDisabled() || signal?.aborted) return undefined;
        return (await this.registry.find(name)) ? this.refreshOne(name, 'auto', signal) : undefined;
      });
    } catch (error) {
      if (signal?.aborted || this.disposed) return;
      throw error;
    }
    if (!record || record.lastErrorCode || this.backgroundSyncDisabled() || signal?.aborted) {
      return;
    }
    await this.upgradeEligibleInstalled(name, 'auto', signal);
  }

  private async upgradeEligibleInstalled(
    marketplaceName: string,
    trigger: 'manual' | 'auto',
    signal?: AbortSignal,
  ): Promise<{
    readonly updated: PluginId[];
    readonly failed: { readonly id: PluginId; readonly code: string }[];
  }> {
    const updated: PluginId[] = [];
    const failed: { readonly id: PluginId; readonly code: string }[] = [];
    const owned = (await this.installedOrEmpty()).filter(
      (plugin) => plugin.id.marketplace === marketplaceName && plugin.ownership === 'owned',
    );
    if (owned.length === 0) return { updated, failed };
    const states = await this.describeInstalled(owned);
    for (const plugin of owned) {
      if (trigger === 'auto' && (this.backgroundSyncDisabled() || signal?.aborted)) break;
      if (!states.get(pluginIdKey(plugin.id))?.updateAvailable) continue;
      const outcome = await this.upgradeInstalledPlugin(plugin.id, trigger, signal);
      if (outcome.status === 'cancelled') break;
      if (outcome.status === 'failed') failed.push({ id: plugin.id, code: outcome.code });
      else updated.push(plugin.id);
    }
    return { updated, failed };
  }

  private async upgradeInstalledPlugin(
    id: PluginId,
    trigger: 'manual' | 'auto',
    signal?: AbortSignal,
  ): Promise<
    | { readonly status: 'updated' }
    | { readonly status: 'cancelled' }
    | { readonly status: 'failed'; readonly code: string }
  > {
    const startedAt = this.now();
    try {
      const committed = await this.exclusive(async () => {
        if (trigger === 'auto' && (this.backgroundSyncDisabled() || signal?.aborted)) {
          return false;
        }
        await this.replaceInstalled(await this.updateTarget(id), signal);
        return true;
      });
      if (!committed) return { status: 'cancelled' };
      this.observe('update', { result: 'ok', trigger }, startedAt);
      if (trigger === 'auto') {
        this.options.logger.info('plugin marketplace auto update', {
          marketplace: id.marketplace,
          result: 'ok',
        });
      }
      return { status: 'updated' };
    } catch (error) {
      if (trigger === 'auto' && (signal?.aborted || this.disposed)) {
        return { status: 'cancelled' };
      }
      const code = errorCodeOf(error);
      this.observe('update', { result: 'error', trigger, code }, startedAt);
      this.options.logger.warn(
        trigger === 'auto'
          ? 'plugin marketplace auto update failed'
          : 'plugin marketplace refresh plugin update failed',
        {
          marketplace: id.marketplace,
          code,
        },
      );
      return { status: 'failed', code };
    }
  }

  private reportBackgroundFailure(error: unknown): void {
    const code = errorCodeOf(error);
    this.options.metrics.incr('plugin_marketplace_auto_sync_failure_total', { code });
    this.options.logger.warn('plugin marketplace auto sync failed', { code });
  }

  private async uninstallFailure(id: PluginId): Promise<string | undefined> {
    try {
      await this.options.installer.uninstall(id);
      return undefined;
    } catch (error) {
      const code = errorCodeOf(error, MarketplaceErrorCode.UNINSTALL_FAILED);
      this.options.logger.warn('plugin marketplace uninstall failed', {
        marketplace: id.marketplace,
        code,
      });
      return code;
    }
  }

  private async installedOrEmpty(): Promise<readonly InstalledLocalPlugin[]> {
    try {
      return await this.options.installer.listInstalled();
    } catch (error) {
      this.options.logger.warn('plugin marketplace could not list installed plugins', {
        code: errorCodeOf(error),
      });
      return [];
    }
  }

  private observe(
    operation: MarketplaceMetricOperation,
    tags: Record<string, string>,
    startedAt: number,
  ): void {
    const total: LegacyMetricName = `plugin_marketplace_${operation}_total`;
    const duration: LegacyMetricName = `plugin_marketplace_${operation}_duration_ms`;
    this.options.metrics.incr(total, tags);
    this.options.metrics.latency(duration, Math.max(0, this.now() - startedAt), tags);
  }

  private async seedInternalDefaultMarketplaces(signal: AbortSignal): Promise<void> {
    if (this.backgroundSyncDisabled() || !this.options.seedInternalDefaults?.()) return;
    if (await this.registry.isInternalDefaultsSeeded()) return;
    const candidates = parseInternalSeedCandidates(this.options.internalDefaultSources ?? []);
    if (candidates.length === 0) return;
    if (findInternalDefaultMarketplace(await this.registry.list(), candidates)) {
      await this.registry.markInternalDefaultsSeeded();
      return;
    }
    const lastCode = await this.trySeedCandidates(candidates, signal);
    if (lastCode && !signal.aborted && !this.disposed) {
      this.options.logger.warn('internal default plugin marketplace seed skipped', {
        code: lastCode,
      });
    }
  }

  private async trySeedCandidates(
    candidates: readonly Extract<ResolvedMarketplaceSource, { kind: 'git' }>[],
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const timeoutMs = this.options.internalSeedTimeoutMs ?? DEFAULT_INTERNAL_SEED_TIMEOUT_MS;
    let lastCode: string | undefined;
    for (const [index, candidate] of candidates.entries()) {
      if (this.backgroundSyncDisabled() || signal.aborted) return undefined;
      const failure = await this.seedOneCandidate(candidate, candidates, signal, timeoutMs);
      if (!failure) return undefined;
      lastCode = failure.code;
      if (failure.reason !== 'AUTH_REQUIRED' || index + 1 >= candidates.length) break;
    }
    return lastCode;
  }

  private async seedOneCandidate(
    candidate: Extract<ResolvedMarketplaceSource, { kind: 'git' }>,
    candidates: readonly Extract<ResolvedMarketplaceSource, { kind: 'git' }>[],
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<{ readonly code: string; readonly reason?: string } | undefined> {
    try {
      if (await this.registry.isInternalDefaultsSeeded()) return undefined;
      const { record, alreadyAdded } = await this.registry.add(candidate, {
        signal,
        timeoutMs,
        markInternalDefaultsSeeded: true,
        skipIfPresent: (records) => findInternalDefaultMarketplace(records, candidates),
      });
      if (!alreadyAdded) {
        this.bumpPreviewGeneration(record.name);
        this.options.logger.info('internal default plugin marketplace seeded', {
          marketplace: record.name,
          host: candidate.remote.displayHost(),
        });
      }
      return undefined;
    } catch (error) {
      if (signal.aborted || this.disposed) return undefined;
      return { code: errorCodeOf(error), reason: errorReasonOf(error) };
    }
  }

  private assertUsable(): void {
    if (this.disposed) throw new PluginSystemError('DISPOSED', 'Plugin system is disposed');
  }

  private backgroundSyncDisabled(): boolean {
    return this.disposed || this.options.isBackgroundNetworkAllowed?.() === false;
  }

  private previewGenerationOf(name: string): number {
    return this.previewGenerations.get(name) ?? 0;
  }

  private bumpPreviewGeneration(name: string): void {
    this.previewGenerations.set(name, this.previewGenerationOf(name) + 1);
  }
}

function gitPreviewCacheDirectory(
  previewsRoot: string,
  market: {
    readonly record: Pick<StoredMarketplace, 'name' | 'snapshot' | 'lastSyncedAtMs'>;
    readonly generation: number;
  },
  entry: CatalogEntry,
  source: Extract<EntrySource, { kind: 'git' }>,
): string {
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        market.generation,
        market.record.snapshot ?? '',
        market.record.lastSyncedAtMs ?? 0,
        entry.name,
        source.remote.identity(),
        source.sha ?? source.ref ?? '',
        source.subPath ?? '',
        entry.manifestFields,
      ]),
    )
    .digest('hex')
    .slice(0, 32);
  return path.join(previewsRoot, market.record.name, key);
}

async function describeInstalledPlugin(
  market: MarketContext | undefined,
  plugin: InstalledLocalPlugin,
  resolved: ResolvedEntry | undefined,
  install: InstallRecord | undefined,
): Promise<InstalledMarketplaceState> {
  const owned = plugin.ownership === 'owned';
  const installedManifest = owned ? await probeManifest(plugin.rootPath) : undefined;
  const dependencies = unique([
    ...(resolved?.dependencies ?? []),
    ...manifestDependencies(installedManifest),
  ]);
  if (!market?.catalog || !resolved) {
    return {
      updateAvailable: false,
      hasLocalChanges: false,
      unavailableReason: 'NOT_IN_MARKETPLACE',
      dependencies,
    };
  }
  return {
    updateAvailable: isUpdateAvailable(market, plugin, resolved, install),
    hasLocalChanges: false,
    dependencies,
  };
}

function isUpdateAvailable(
  market: MarketContext,
  plugin: InstalledLocalPlugin,
  resolved: ResolvedEntry,
  install: InstallRecord | undefined,
): boolean {
  // Folder marketplaces never upgrade; a copy without a record cannot be compared.
  if (market.record.source.kind !== 'git' || plugin.ownership !== 'owned' || !install) return false;
  if (resolved.unavailableReason) return false;
  const latest =
    resolved.entry.source.kind === 'git'
      ? (resolved.revision ?? install.remoteHead)
      : resolved.revision;
  return latest !== undefined && install.version !== undefined && latest !== install.version;
}

function resolveEntry(
  market: MarketContext,
  entry: CatalogEntry,
  state: RelativeEntryState | undefined,
  objects: ReadonlyMap<string, string>,
): ResolvedEntry {
  const missingRoot = entry.source.kind === 'relative' && !state ? 'SOURCE_MISSING' : undefined;
  const unavailableReason = entry.unavailableReason ?? state?.unavailableReason ?? missingRoot;
  const declaredVersion = authoredPluginVersion(manifestVersion(state?.manifest) ?? entry.version);
  const revision = entryRevision(market, entry, state, objects);
  return {
    entry,
    ...(state ? { state } : {}),
    ...(declaredVersion ? { declaredVersion } : {}),
    ...(revision ? { revision } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
    dependencies: unique([...entry.dependencies, ...manifestDependencies(state?.manifest)]),
  };
}

/**
 * Revision identity for `installs.json` update comparison: `plugin.json` version,
 * then entry version, then directory tree hash / sha256 or pinned commit SHA.
 */
function entryRevision(
  market: MarketContext,
  entry: CatalogEntry,
  state: RelativeEntryState | undefined,
  objects: ReadonlyMap<string, string>,
): string | undefined {
  if (entry.source.kind === 'git') return entry.version ?? entry.source.sha;
  const declared = manifestVersion(state?.manifest) ?? entry.version;
  if (declared || market.record.source.kind !== 'git' || !state?.location) return declared;
  if (!state.assembled) return objects.get(state.location.relativePath);
  const parts = declaredComponentPaths(entry).map((item) => `${item}:${objects.get(item) ?? ''}`);
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

/** Git object ids of every path that identifies an entry version, in one git call. */
async function snapshotObjects(
  market: MarketContext,
  entries: readonly CatalogEntry[],
  states: readonly (RelativeEntryState | undefined)[],
): Promise<ReadonlyMap<string, string>> {
  if (market.record.source.kind !== 'git' || !market.root) return new Map();
  const paths = entries.flatMap((entry, index) => {
    const state = states[index];
    if (!state?.location) return [];
    return state.assembled ? declaredComponentPaths(entry) : [state.location.relativePath];
  });
  if (paths.length === 0) return new Map();
  try {
    return await pathObjectShas(market.root, paths);
  } catch {
    return new Map();
  }
}

/** Codex entries carry little display data; the Plugin manifest fills the gaps. */
function displayFields(
  resolved: ResolvedEntry,
  preview: ReadPluginPackage | undefined,
): Pick<
  CatalogEntryView,
  'displayName' | 'description' | 'author' | 'version' | 'homepage' | 'category'
> {
  const { entry } = resolved;
  const version = resolved.declaredVersion ?? authoredPluginVersion(preview?.version);
  return {
    ...definedStrings({
      displayName: entry.displayName ?? preview?.displayName,
      description: entry.description ?? preview?.description,
      author: entry.author ?? preview?.author,
      version,
      homepage: entry.homepage,
    }),
    category: entry.category === 'Other' ? (preview?.category ?? 'Other') : entry.category,
  };
}

function filterEntries(entries: readonly CatalogEntry[], query: CatalogEntryQuery): CatalogEntry[] {
  const keyword = query.keyword?.trim().toLocaleLowerCase('en-US');
  return entries.filter(
    (entry) =>
      (!query.category || entry.category === query.category) &&
      (!keyword ||
        [entry.name, entry.displayName, entry.description].some((text) =>
          text?.toLocaleLowerCase('en-US').includes(keyword),
        )),
  );
}

function cursorOffset(cursor: string | undefined): number {
  const offset = Number.parseInt(cursor ?? '', 10);
  return Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
}

function pageSize(limit: number | undefined): number {
  if (limit === undefined || !Number.isInteger(limit) || limit <= 0) return DEFAULT_PAGE_SIZE;
  return Math.min(limit, MAX_PAGE_SIZE);
}

function groupByMarketplace(
  plugins: readonly InstalledLocalPlugin[],
): Map<string, InstalledLocalPlugin[]> {
  const groups = new Map<string, InstalledLocalPlugin[]>();
  for (const plugin of plugins) {
    groups.set(plugin.id.marketplace, [...(groups.get(plugin.id.marketplace) ?? []), plugin]);
  }
  return groups;
}

function hostField(source: ResolvedMarketplaceSource): { host?: string } {
  // Logs carry the host only, never a repository path or a local folder.
  return source.kind === 'git' ? { host: source.remote.displayHost() } : {};
}

function definedStrings(
  fields: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).filter((pair): pair is [string, string] => pair[1] !== undefined),
  );
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function entryUnavailable(reason: CatalogEntryUnavailableReason): PluginSystemError {
  return marketplaceError(
    MarketplaceErrorCode.ENTRY_UNAVAILABLE,
    'Entry cannot be installed',
    reason,
  );
}

function parseInternalSeedCandidates(
  rawSources: readonly string[],
): Extract<ResolvedMarketplaceSource, { kind: 'git' }>[] {
  const candidates: Extract<ResolvedMarketplaceSource, { kind: 'git' }>[] = [];
  for (const raw of rawSources) {
    try {
      const parsed = parseMarketplaceSource({ source: raw, autoUpdate: true });
      if (parsed.kind === 'git') candidates.push(parsed);
    } catch {
      // Ignore malformed or privacy-sanitized URLs cleanly.
    }
  }
  return candidates;
}

function findInternalDefaultMarketplace(
  existing: readonly StoredMarketplace[],
  candidates: readonly Extract<ResolvedMarketplaceSource, { kind: 'git' }>[],
): StoredMarketplace | undefined {
  const identities = new Set(candidates.map((item) => item.remote.identity()));
  return existing.find((record) => matchesInternalDefault(record, identities));
}

function matchesInternalDefault(
  record: StoredMarketplace,
  identities: ReadonlySet<string>,
): boolean {
  if (record.name === INTERNAL_DEFAULT_MARKETPLACE_NAME || record.source.kind !== 'git') {
    return record.name === INTERNAL_DEFAULT_MARKETPLACE_NAME;
  }
  try {
    const parsed = parseMarketplaceSource({ source: record.source.url });
    return parsed.kind === 'git' && identities.has(parsed.remote.identity());
  } catch {
    return false;
  }
}

function notFound(): PluginSystemError {
  return marketplaceError(MarketplaceErrorCode.NOT_FOUND, 'Marketplace is not added');
}

/** Runs operations one at a time in submission order; a failure does not block the next. */
function createSerialQueue(): <T>(operation: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = tail;
    let release = (): void => undefined;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      return await operation();
    } finally {
      release();
    }
  };
}
