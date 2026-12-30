import { MAC_APPS_MARKETPLACE, isUserManagedPluginMarketplace } from '@mavis/shared/plugin-id';
import {
  formatPluginId,
  LOCAL_PLUGIN_MARKETPLACE,
  OFFICIAL_PLUGIN_MARKETPLACE,
  pluginIdKey,
  type PluginId,
  type PluginSelector,
} from '@mavis/shared';
import {
  InstalledPluginSource,
  MarketplaceCategory,
  PluginInstallationPolicy,
  type AddPluginMarketplaceReq,
  type AddPluginMarketplaceResp,
  type GetMarketplacePluginReq,
  type GetMiniAppAppearanceReq,
  type MiniAppAppearanceResp,
  type UpdateMiniAppAppearanceReq,
  type GetMarketplacePluginResp,
  type ImportGithubPluginReq,
  type ImportGithubPluginResp,
  type InstalledPluginSummary,
  type ListEnabledPluginsReq,
  type ListEnabledPluginsResp,
  type ListInstalledPluginsReq,
  type ListInstalledPluginsResp,
  type ListMarketplacePluginsReq,
  type ListMarketplacePluginsResp,
  type ListPluginMarketplacesReq,
  type ListPluginMarketplacesResp,
  type MutatePluginReq,
  type MutatePluginResp,
  type PluginMarketplaceDetail,
  type PluginMarketplaceSummary,
  type PreviewGithubPluginReq,
  type PreviewGithubPluginResp,
  type RefreshPluginMarketplacesReq,
  type RefreshPluginMarketplacesResp,
  type RemovePluginMarketplaceReq,
  type RemovePluginMarketplaceResp,
  type SetPluginMarketplaceAutoUpdateReq,
  type SetPluginMarketplaceAutoUpdateResp,
  type SkillInfo,
  type SkillHubItem,
} from '@mavis/protocol/local';

import {
  releaseMiniAppAfterDisable,
  releaseMiniAppAfterUninstall,
} from './wire/miniapp-release.js';

import type { ConnectorCloudClient } from '../../app/cloud-client.js';
import { withConnectorCatalog } from '../../app/plugin-apps.js';
import type { PluginSystem } from '../../plugin-system.js';
import type {
  EnabledPluginSkillSummary,
  PluginCapabilityReadiness,
  LocalPluginMutationResult,
  OfficialPluginLocalState,
  PluginServiceLogger,
  PluginServiceMetrics,
} from '../../contracts.js';
import { findInstalledLocalPlugin, findLocalPlugin } from '../../plugin-system-helpers.js';
import { installedLocalPlugin } from '../local/local-plugin-lifecycle.js';
import type {
  InstalledMarketplaceState,
  PluginMarketplaceService,
} from '../marketplace/contracts.js';
import { pluginMatchesKeyword } from '../marketplace/keyword-match.js';
import type { OfficialPluginInstallationRecord } from './repository.js';
import type { PluginSnapshot } from './snapshot-builder.js';
import type { MiniAppAppearanceStore } from '../appearance/miniapp-appearance.js';
import type { GithubPluginImporter } from '../import/github-plugin-importer.js';
import { declaredMiniAppPermissions } from '../package/miniapp/permissions.js';
import type { OfficialPluginAuthBarrierOutcome } from './official-operations.js';
import { PluginRegistryClient, type PluginMutationAction } from './registry-client.js';
import { effectiveInstallationPolicy } from './repository.js';
import {
  builtInMarketplaces,
  catalogEntryDetail,
  catalogEntrySummary,
  localInstalledItems,
  localMarketplaceSummary,
  marketplaceInfo,
  nameHolder,
  nameOwnerField,
} from './wire/marketplace-views.js';
import {
  categoryId,
  categoryName,
  declaredTransport,
  optionalPluginIcon,
  pluginPackageSummary,
} from './wire/package-views.js';
import {
  decodeInstalledCursor,
  decodeLocalCursor,
  encodeCursor,
  pageLimit,
} from './wire/page-cursor.js';
import { overlayOfficialMarketplaceSkills } from './wire/builtin-host-skills.js';
import { installedOfficialPostInstall, withInstallPostInstall } from './wire/post-install.js';
import {
  PluginDesktopFacadeError,
  readUserMarketplaceName,
  resolveCatalogTarget,
  resolvePluginTarget,
  userMarketplaceOf,
} from './wire/plugin-selector.js';

import { MacAppCatalog } from './wire/mac-app-catalog.js';
import { localStandaloneSkillSummary } from './wire/standalone-skills.js';

export { PluginDesktopFacadeError } from './wire/plugin-selector.js';

/** MCP discovery retries start at 10 s; one retry fits before the card reports loading. */
const PLUGIN_CAPABILITY_READINESS_WAIT_MS = 20_000;
const NO_MARKETPLACE_STATES: ReadonlyMap<string, InstalledMarketplaceState> = new Map();

interface StandaloneSkillIdentities {
  readonly names: ReadonlySet<string>;
  readonly sourceUrls: ReadonlySet<string>;
}

interface StandaloneSkillListInput {
  readonly keyword?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

interface StandaloneSkillListResult {
  readonly skills: readonly SkillInfo[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export interface PluginDesktopFacadeOptions {
  readonly miniAppAppearance?: MiniAppAppearanceStore;
  readonly system: PluginSystem;
  readonly registryClient: PluginRegistryClient;
  readonly listStandaloneSkills: (
    input: StandaloneSkillListInput,
  ) => Promise<StandaloneSkillListResult>;
  readonly standaloneSkillIdentities: () => Promise<StandaloneSkillIdentities>;
  /** Waits only for the Utility process to receive a usable Desktop identity. */
  readonly waitForOfficialAuth: () => Promise<OfficialPluginAuthBarrierOutcome>;
  readonly metrics?: PluginServiceMetrics;
  readonly githubImporter?: GithubPluginImporter;
  /** User-added marketplaces; absent hosts list only the built-in ones. */
  readonly marketplaces?: PluginMarketplaceService;
  readonly computerUseSupported?: boolean;
  /** Decorates Desktop-read Plugin App rows; absent hosts return declared providers only. */
  readonly connectorCatalog?: Pick<ConnectorCloudClient, 'listConnectors'>;
  /** Runs after a confirmed uninstall; a rejection never fails the committed uninstall. */
  readonly onMiniAppUninstalled?: (pluginName: string) => Promise<void>;
  /** Runs after a confirmed disable when no enabled same-name Mini App copy remains. */
  readonly onMiniAppDisabled?: (pluginName: string) => Promise<void>;
  /** Reports best-effort release failures after a committed uninstall. */
  readonly logger?: Pick<PluginServiceLogger, 'warn'>;
}

/**
 * Desktop projection over the Cloud registry, user-added marketplaces, and the
 * accepted local snapshot. Requests address Plugins as `<name>@<marketplace>`;
 * a request without a marketplace keeps the legacy `source` semantics.
 */
export class PluginDesktopFacade {
  private readonly macApps = new MacAppCatalog();

  constructor(private readonly options: PluginDesktopFacadeOptions) {}

  refresh(): Promise<void> {
    return this.options.system.refresh();
  }

  setLocalPluginEnabled(name: string, enabled: boolean): Promise<LocalPluginMutationResult> {
    return this.options.system.setLocalPluginEnabled({ name }, enabled);
  }

  uninstallLocalPlugin(name: string): Promise<LocalPluginMutationResult> {
    return this.options.system.uninstallLocalPlugin({ name });
  }

  async listMarketplacePlugins(
    req: ListMarketplacePluginsReq,
  ): Promise<ListMarketplacePluginsResp> {
    const target = resolveCatalogTarget(req);
    if (target.kind === 'official') {
      return this.projectStandaloneSkillAdded(
        await this.overlayOfficialMarketplaceState(
          await this.options.registryClient.listMarketplace(req),
        ),
      );
    }
    if (target.kind === 'user' && target.marketplace === MAC_APPS_MARKETPLACE) {
      const snapshot = await this.options.system.refreshLocalPluginsForMarketplace({
        reuseCached: true,
      });
      const summaries = await this.macApps.list(snapshot, req.keyword);
      return { ...marketplaceSummaryPage(summaries, req), tagDefinitions: [] };
    }
    if (target.kind === 'user') return this.listUserMarketplace(target.marketplace, req);
    const skillLimit = pageLimit(req.skillLimit ?? req.limit);
    const [standaloneSkills, localSnapshot] = await Promise.all([
      this.options.listStandaloneSkills({
        keyword: req.keyword,
        limit: skillLimit,
        cursor: req.skillCursor,
      }),
      this.options.system.refreshLocalPluginsForMarketplace({
        // The watcher invalidates this projection for real filesystem changes.
        // Search/filter/pagination must not repeatedly hash every local package.
        reuseCached: true,
      }),
    ]);
    const local = localMarketplacePage(
      localSnapshot,
      req,
      await this.describeInstalled(localSnapshot),
      (plugin, item) => this.options.miniAppAppearance?.projectPlugin(plugin, item) ?? item,
    );
    return {
      plugins: local.plugins,
      nextCursor: local.nextCursor,
      hasMore: local.hasMore,
      pluginTotal: local.pluginTotal,
      marketplaceSkills: standaloneSkills.skills.map(localStandaloneSkillSummary),
      skillNextCursor: standaloneSkills.nextCursor,
      skillHasMore: standaloneSkills.hasMore,
    };
  }

  async getMarketplacePlugin(req: GetMarketplacePluginReq): Promise<GetMarketplacePluginResp> {
    const target = resolvePluginTarget(req);
    if (target.lifecycle === 'official') {
      const response = await this.options.registryClient.getMarketplace(req);
      if (!response.plugin) return response;
      const [installations, postInstall] = await Promise.all([
        this.options.system.listOfficialPluginInstallations(),
        installedOfficialPostInstall(this.options.system, response.plugin.summary.name),
      ]);
      return {
        ...response,
        plugin: {
          ...response.plugin,
          ...(response.plugin.skills && {
            skills: overlayOfficialMarketplaceSkills(
              response.plugin.summary.name,
              response.plugin.skills,
              { computerUseSupported: this.options.computerUseSupported },
            ),
          }),
          ...(postInstall ? { postInstall } : {}),
          summary: overlayOfficialSummary(
            response.plugin.summary,
            installations,
            this.options.system.currentSnapshot,
            this.options.system.forbiddenPluginNames,
          ),
        },
      };
    }
    const localSnapshot = await this.options.system.refreshLocalPluginsForMarketplace({
      reuseCached: true,
    });
    const marketplace = userMarketplaceOf(target.selector);
    if (marketplace === MAC_APPS_MARKETPLACE) {
      return { plugin: await this.macApps.detail(target.selector.name, localSnapshot) };
    }
    if (marketplace) {
      return this.getUserMarketplacePlugin(localSnapshot, {
        name: target.selector.name,
        marketplace,
      });
    }
    const local = findLocalPlugin(localSnapshot, target.selector);
    if (!local) throw new PluginDesktopFacadeError('PLUGIN_NOT_FOUND');
    const states = await this.describeInstalled(localSnapshot);
    const plugin = catalogEntryDetail(undefined, {
      id: local.id,
      installed: local,
      ...stateOf(states, local.id),
    });
    if (!plugin) throw new PluginDesktopFacadeError('PLUGIN_NOT_FOUND');
    return {
      plugin: await this.withConnectorApps({
        ...plugin,
        summary:
          this.options.miniAppAppearance?.projectPlugin(local, plugin.summary) ?? plugin.summary,
      }),
    };
  }

  async getMiniAppAppearance(req: GetMiniAppAppearanceReq): Promise<MiniAppAppearanceResp> {
    return (
      this.options.miniAppAppearance?.request(this.options.system, req) ?? {
        ok: false,
        code: 'unavailable',
      }
    );
  }

  async updateMiniAppAppearance(req: UpdateMiniAppAppearanceReq): Promise<MiniAppAppearanceResp> {
    return (
      this.options.miniAppAppearance?.request(this.options.system, req, req) ?? {
        ok: false,
        code: 'unavailable',
      }
    );
  }

  async listInstalledPlugins(req: ListInstalledPluginsReq): Promise<ListInstalledPluginsResp> {
    const filter = normalizedKeyword(req.keyword);
    const limit = pageLimit(req.limit);
    const cursor = decodeInstalledCursor(req.cursor, filter);
    const [officialStates, localSnapshot] = await Promise.all([
      this.options.system.listOfficialPluginStates(),
      this.options.system.refreshLocalPluginsForMarketplace({
        // Management polling reads the watcher-maintained projection. A full
        // hash scan is reserved for a cache miss or explicit refresh.
        reuseCached: true,
      }),
    ]);
    const official = officialInstalledItems(
      officialStates,
      filter,
      localSnapshot,
      this.options.system.forbiddenPluginNames,
    );
    const local = localInstalledItems(
      localSnapshot,
      filter,
      await this.describeInstalled(localSnapshot),
      (plugin, item) => this.options.miniAppAppearance?.projectPlugin(plugin, item) ?? item,
    );
    return installedSnapshotPage(
      [...official, ...local],
      filter,
      limit,
      cursor?.stage === 'snapshot' ? cursor.offset : 0,
    );
  }

  async listEnabledPlugins(_req: ListEnabledPluginsReq): Promise<ListEnabledPluginsResp> {
    const snapshot = await this.readRosterSnapshot();
    const names = new Set<string>();
    const plugins = snapshot.enabledPlugins.flatMap((plugin) => {
      const key = normalizedName(plugin.name);
      if (names.has(key)) return [];
      names.add(key);
      const item = {
        name: plugin.name,
        ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
        ...optionalPluginIcon(plugin),
      };
      const local = findInstalledLocalPlugin(snapshot, plugin.id);
      const projected = local && this.options.miniAppAppearance?.projectPlugin(local, item);
      if (!projected) return [item];
      const { name, displayName, iconUrl, darkIconUrl } = projected;
      return [{ name, displayName, iconUrl, darkIconUrl }];
    });
    return { plugins };
  }

  async getPluginCapabilityReadiness(
    pluginName: string,
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<PluginCapabilityReadiness> {
    const system = this.options.system;
    const read = () => evaluatePluginCapabilityReadiness(system.currentSnapshot, pluginName);
    const initial = read();
    if (initial.status !== 'loading') return initial;
    options.signal?.throwIfAborted();
    return new Promise<PluginCapabilityReadiness>((resolve, reject) => {
      let settled = false;
      const finish = (result: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        options.signal?.removeEventListener('abort', onAbort);
        result();
      };
      const onAbort = () => finish(() => reject(options.signal?.reason));
      const unsubscribe = system.subscribeSnapshotChanges(() => {
        const next = read();
        if (next.status !== 'loading') finish(() => resolve(next));
      });
      const timer = setTimeout(
        () => finish(() => resolve(read())),
        options.timeoutMs ?? PLUGIN_CAPABILITY_READINESS_WAIT_MS,
      );
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async listEnabledPluginSkillSummaries(): Promise<readonly EnabledPluginSkillSummary[]> {
    const snapshot = await this.readRosterSnapshot();
    const enabledPlugins = new Map(
      snapshot.enabledPlugins.map((plugin) => [normalizedName(plugin.name), plugin]),
    );
    const skills = snapshot.turnCapabilities.skills.flatMap((skill) => {
      const plugin = enabledPlugins.get(normalizedName(skill.pluginName));
      if (!plugin) return [];
      const runtimeName = skill.name.trim();
      const pluginName = skill.pluginName.trim();
      const skillName = runtimeName.startsWith(`${pluginName}:`)
        ? runtimeName.slice(pluginName.length + 1)
        : runtimeName;
      if (!runtimeName || !pluginName || !skillName) return [];
      return [
        {
          runtimeName,
          pluginName,
          skillName,
          ...(plugin.displayName ? { pluginDisplayName: plugin.displayName } : {}),
          ...optionalPluginSkillIcon(plugin),
          description: skill.description,
        },
      ];
    });
    return skills;
  }

  /**
   * Waits out an in-flight Renderer -> Main -> Utility auth handoff (`pending`),
   * then reads the published snapshot or the cold-start disk projection without
   * blocking on stdio MCP child startup.
   */
  private async readRosterSnapshot(): Promise<PluginSnapshot> {
    await this.options.waitForOfficialAuth();
    return this.options.system.readReadyRosterSnapshot();
  }

  installPlugin(req: MutatePluginReq): Promise<MutatePluginResp> {
    return this.mutate(req, 'install');
  }

  uninstallPlugin(req: MutatePluginReq): Promise<MutatePluginResp> {
    return this.mutate(req, 'uninstall');
  }

  enablePlugin(req: MutatePluginReq): Promise<MutatePluginResp> {
    return this.mutate(req, 'enable');
  }

  disablePlugin(req: MutatePluginReq): Promise<MutatePluginResp> {
    return this.mutate(req, 'disable');
  }

  /** Updates a Plugin installed from a user-added Git marketplace, overwriting local edits. */
  updatePlugin(req: MutatePluginReq): Promise<MutatePluginResp> {
    return this.mutate(req, 'update');
  }

  async listPluginMarketplaces(
    _req: ListPluginMarketplacesReq,
  ): Promise<ListPluginMarketplacesResp> {
    const views = this.options.marketplaces ? await this.options.marketplaces.list() : [];
    return { marketplaces: [...builtInMarketplaces(), ...views.map(marketplaceInfo)] };
  }

  async addPluginMarketplace(req: AddPluginMarketplaceReq): Promise<AddPluginMarketplaceResp> {
    const result = await this.requireMarketplaces().add({
      source: req.source,
      ...(req.ref?.trim() ? { ref: req.ref.trim() } : {}),
      ...(req.sparsePaths?.length ? { sparsePaths: [...req.sparsePaths] } : {}),
      ...(req.autoUpdate !== undefined ? { autoUpdate: req.autoUpdate } : {}),
    });
    return { marketplace: marketplaceInfo(result.marketplace), alreadyAdded: result.alreadyAdded };
  }

  async refreshPluginMarketplaces(
    req: RefreshPluginMarketplacesReq,
  ): Promise<RefreshPluginMarketplacesResp> {
    const name = req.marketplaceName?.trim()
      ? readUserMarketplaceName(req.marketplaceName)
      : undefined;
    const result = await this.requireMarketplaces().refresh(name);
    return {
      marketplaces: result.marketplaces.map(marketplaceInfo),
      ...(result.updated.length > 0 ? { updatedPlugins: result.updated.map(formatPluginId) } : {}),
      ...(result.failed.length > 0
        ? {
            failedPlugins: result.failed.map((failure) => ({
              pluginId: formatPluginId(failure.id),
              errorCode: failure.code,
            })),
          }
        : {}),
    };
  }

  async setPluginMarketplaceAutoUpdate(
    req: SetPluginMarketplaceAutoUpdateReq,
  ): Promise<SetPluginMarketplaceAutoUpdateResp> {
    const view = await this.requireMarketplaces().setAutoUpdate(
      readUserMarketplaceName(req.marketplaceName),
      req.autoUpdate,
    );
    return { marketplace: marketplaceInfo(view) };
  }

  async removePluginMarketplace(
    req: RemovePluginMarketplaceReq,
  ): Promise<RemovePluginMarketplaceResp> {
    const result = await this.requireMarketplaces().remove(
      readUserMarketplaceName(req.marketplaceName),
    );
    // Even a removal that stops at a failed plugin has committed the earlier uninstalls.
    for (const id of result.uninstalled) {
      await releaseMiniAppAfterUninstall(this.options, {
        action: 'uninstall',
        installExists: false,
        pluginName: id.name,
        source: 'local',
      });
    }
    return {
      removed: result.removed,
      uninstalledPlugins: result.uninstalled.map(formatPluginId),
      failedPlugins: result.failed.map((failure) => ({
        pluginId: formatPluginId(failure.id),
        errorCode: failure.code,
      })),
    };
  }

  async previewGithubPlugin(
    req: PreviewGithubPluginReq,
    signal?: AbortSignal,
  ): Promise<PreviewGithubPluginResp> {
    if (!this.options.githubImporter) {
      throw new PluginDesktopFacadeError('PLUGIN_IMPORT_UNAVAILABLE');
    }
    const startedAt = Date.now();
    let status = 'success';
    try {
      const preview = await this.options.githubImporter.preview(req.url, signal, req.readmeLocale);
      return {
        source: preview.source,
        plugin: {
          summary: {
            ...pluginPackageSummary(preview.plugin, false, false),
            marketplace: LOCAL_PLUGIN_MARKETPLACE,
          },
          skillCount: preview.plugin.skills.length,
          mcpServerCount: preview.plugin.mcpServers.length,
          hasStdioMcp: preview.plugin.mcpServers.some(
            (server) => declaredTransport(server.configJson) === 'stdio',
          ),
          ...(preview.plugin.miniapp
            ? {
                miniApp: {
                  declaredPermissions: [...declaredMiniAppPermissions(preview.plugin.miniapp)],
                  ...(preview.plugin.miniapp.engines
                    ? { mcodeVersionRequirement: preview.plugin.miniapp.engines.mcode }
                    : {}),
                  ...(preview.readme
                    ? {
                        readme: {
                          markdown: preview.readme.markdown,
                          relativePath: preview.readme.relativePath,
                        },
                      }
                    : {}),
                },
              }
            : {}),
        },
        diagnostics: [...preview.plugin.diagnostics],
        packageSizeBytes: preview.packageSizeBytes,
        canImport: preview.canImport,
      };
    } catch (error) {
      status = signal?.aborted ? 'cancelled' : 'error';
      throw error;
    } finally {
      const tags = { status };
      this.options.metrics?.incr('plugin_github_preview_total', tags);
      this.options.metrics?.latency(
        'plugin_github_preview_duration_ms',
        Date.now() - startedAt,
        tags,
      );
    }
  }

  async importGithubPlugin(req: ImportGithubPluginReq): Promise<ImportGithubPluginResp> {
    const startedAt = Date.now();
    let status = 'success';
    try {
      const plugin = await this.options.system.importGithubPlugin(req.source);
      return {
        plugin: {
          ...pluginPackageSummary(plugin, true, true),
          marketplace: LOCAL_PLUGIN_MARKETPLACE,
        },
      };
    } catch (error) {
      status = 'error';
      throw error;
    } finally {
      const tags = { status };
      this.options.metrics?.incr('plugin_github_import_total', tags);
      this.options.metrics?.latency(
        'plugin_github_import_duration_ms',
        Date.now() - startedAt,
        tags,
      );
    }
  }

  private async mutate(
    req: MutatePluginReq,
    action: PluginMutationAction | 'update',
  ): Promise<MutatePluginResp> {
    const target = resolvePluginTarget(req);
    const sourceLabel = target.lifecycle;
    const startedAt = Date.now();
    let status = 'success';
    try {
      if (target.lifecycle === 'official') {
        // Official packages update through the Registry, never on request.
        if (action === 'update') throw new PluginDesktopFacadeError('PLUGIN_UPDATE_UNSUPPORTED');
        return await this.mutateOfficial(req, action);
      }
      return await this.mutateLocal(target.selector, action);
    } catch (error) {
      status = 'error';
      throw error;
    } finally {
      const tags = { source: sourceLabel, action, status };
      this.options.metrics?.incr('plugin_mutation_total', tags);
      this.options.metrics?.latency('plugin_mutation_duration_ms', Date.now() - startedAt, tags);
    }
  }

  private async mutateOfficial(
    req: MutatePluginReq,
    action: PluginMutationAction,
  ): Promise<MutatePluginResp> {
    const authOutcome = await this.options.waitForOfficialAuth();
    if (authOutcome === 'logged_out') {
      throw new PluginDesktopFacadeError('PLUGIN_AUTH_REQUIRED');
    }
    if (authOutcome !== 'ready') {
      throw new PluginDesktopFacadeError('PLUGIN_AUTH_SYNC_TIMEOUT');
    }
    const scope = this.options.system.captureOfficialScope();
    if (!scope) throw new PluginDesktopFacadeError('PLUGIN_AUTH_REQUIRED');
    const requestedName = req.pluginName.trim();
    try {
      // Persist explicit withdrawal before dispatch: a committed response can be lost.
      if (action === 'disable' || action === 'uninstall') {
        await this.options.system.revokeOfficialSelection(
          requestedName,
          scope,
          action === 'uninstall' ? 'uninstalled' : 'disabled',
        );
      }
      const response = await this.options.registryClient.mutate(requestedName, action);
      assertOfficialMutationResponse(response, requestedName);
      await this.options.system.applyOfficialMutation(
        {
          pluginName: requestedName,
          installExists: response.installExists,
          enabled: response.enabled,
          installationPolicy: response.installationPolicy ?? PluginInstallationPolicy.USER_MANAGED,
          ...(response.package ? { package: response.package } : {}),
        },
        scope,
      );
      await releaseMiniAppAfterUninstall(this.options, {
        action,
        installExists: response.installExists,
        pluginName: requestedName,
        source: 'official',
      });
      await releaseMiniAppAfterDisable(this.options, {
        action,
        enabled: response.enabled,
        pluginName: requestedName,
      });
      return await withInstallPostInstall(this.options.system, action, requestedName, response);
    } catch (error) {
      // Once the request is in flight, the registry may already have committed
      // even when validation, transport, download, or local publication fails.
      // Recover from the authoritative full state without delaying this error.
      this.options.system.requestOfficialRecovery(scope);
      throw error;
    }
  }

  private async mutateLocal(
    selector: PluginSelector,
    action: PluginMutationAction | 'update',
  ): Promise<MutatePluginResp> {
    const marketplace = userMarketplaceOf(selector);
    if (action === 'install') {
      // LOCAL packages arrive through files, Git import, or a user-added marketplace.
      if (!marketplace) throw new PluginDesktopFacadeError('LOCAL_PLUGIN_INSTALL_UNSUPPORTED');
      if (marketplace === MAC_APPS_MARKETPLACE) {
        const pkg = await this.macApps.read(selector.name);
        const installed = await this.options.system.localInstaller.link({
          id: { name: pkg.name, marketplace },
          rootPath: pkg.rootPath,
        });
        return {
          source: InstalledPluginSource.LOCAL,
          installExists: true,
          enabled: installed.enabled,
        };
      }
      const installed = await this.requireMarketplaces().install({
        name: selector.name,
        marketplace,
      });
      return {
        source: InstalledPluginSource.LOCAL,
        installExists: true,
        enabled: installed.enabled,
      };
    }
    if (action === 'update') return this.updateLocal(selector);
    const result =
      action === 'uninstall'
        ? await this.options.system.uninstallLocalPlugin(selector)
        : await this.options.system.setLocalPluginEnabled(selector, action === 'enable');
    await releaseMiniAppAfterUninstall(this.options, {
      action,
      installExists: result.installExists,
      pluginName: selector.name,
      source: 'local',
    });
    await releaseMiniAppAfterDisable(this.options, {
      action,
      enabled: result.enabled,
      pluginName: selector.name,
    });
    return {
      source: InstalledPluginSource.LOCAL,
      installExists: result.installExists,
      enabled: result.enabled,
    };
  }

  /** Only Plugins installed from a user-added marketplace can update on request. */
  private async updateLocal(selector: PluginSelector): Promise<MutatePluginResp> {
    let id: PluginId | undefined;
    const marketplace = userMarketplaceOf(selector);
    if (marketplace) {
      id = { name: selector.name, marketplace };
    } else {
      const snapshot = await this.options.system.refreshLocalPluginsForMarketplace({
        reuseCached: true,
      });
      const installed = findLocalPlugin(snapshot, selector);
      if (!installed) throw new PluginDesktopFacadeError('PLUGIN_NOT_FOUND');
      id = installed.id;
    }
    if (!isUserManagedPluginMarketplace(id.marketplace)) {
      throw new PluginDesktopFacadeError('PLUGIN_UPDATE_UNSUPPORTED');
    }
    const result = await this.requireMarketplaces().update(id);
    return {
      source: InstalledPluginSource.LOCAL,
      installExists: true,
      enabled: result.plugin.enabled,
      discardedLocalChanges: [...result.discardedLocalChanges],
    };
  }

  private async listUserMarketplace(
    marketplace: string,
    req: ListMarketplacePluginsReq,
  ): Promise<ListMarketplacePluginsResp> {
    const service = this.requireMarketplaces();
    const category = categoryName(req.category);
    const limit = pageLimit(req.limit);
    if (req.category !== undefined && !category) {
      return { plugins: [], hasMore: false, pluginTotal: 0, marketplaceSkills: [] };
    }
    const keyword = req.keyword?.trim();
    const [page, localSnapshot] = await Promise.all([
      service.listEntries(marketplace, {
        ...(keyword ? { keyword } : {}),
        ...(category ? { category } : {}),
        ...(req.cursor ? { cursor: req.cursor } : {}),
        limit,
      }),
      this.options.system.refreshLocalPluginsForMarketplace({ reuseCached: true }),
    ]);
    const states = await this.describeInstalled(localSnapshot);
    return {
      plugins: page.entries.map((entry) => {
        const installed = findInstalledLocalPlugin(localSnapshot, entry.id);
        return catalogEntrySummary(entry, {
          ...(installed ? { installed } : {}),
          ...stateOf(states, entry.id),
          ...holderOf(localSnapshot, entry.preview?.name ?? entry.id.name),
        });
      }),
      hasMore: page.hasMore,
      pluginTotal: page.total,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      marketplaceSkills: [],
      skillHasMore: false,
    };
  }

  private async getUserMarketplacePlugin(
    localSnapshot: PluginSnapshot,
    id: PluginId,
  ): Promise<GetMarketplacePluginResp> {
    const installed = findInstalledLocalPlugin(localSnapshot, id);
    const states = installed ? await this.describeInstalled(localSnapshot) : NO_MARKETPLACE_STATES;
    const entry = installed ? undefined : await this.requireMarketplaces().getEntry(id);
    const plugin = catalogEntryDetail(entry, {
      id,
      ...(installed ? { installed } : {}),
      ...stateOf(states, id),
      ...holderOf(localSnapshot, entry?.preview?.name ?? id.name),
    });
    if (!plugin) throw new PluginDesktopFacadeError('PLUGIN_NOT_FOUND');
    return { plugin: await this.withConnectorApps(plugin) };
  }

  /**
   * Local detail must work offline and signed out: the Connector catalog only decorates declared
   * providers, and any Cloud failure keeps the bare declaration.
   */
  private async withConnectorApps(
    detail: PluginMarketplaceDetail,
  ): Promise<PluginMarketplaceDetail> {
    const catalog = this.options.connectorCatalog;
    if (!catalog || detail.apps.length === 0) return detail;
    try {
      return { ...detail, apps: withConnectorCatalog(detail.apps, await catalog.listConnectors()) };
    } catch {
      return detail;
    }
  }

  /** Marketplace facts are hints: listing never fails because they are unavailable. */
  private async describeInstalled(
    snapshot: PluginSnapshot,
  ): Promise<ReadonlyMap<string, InstalledMarketplaceState>> {
    const service = this.options.marketplaces;
    const plugins = snapshot.localPlugins.filter((plugin) =>
      isUserManagedPluginMarketplace(plugin.id.marketplace),
    );
    if (!service || plugins.length === 0) return NO_MARKETPLACE_STATES;
    try {
      return await service.describeInstalled(plugins.map(installedLocalPlugin));
    } catch {
      return NO_MARKETPLACE_STATES;
    }
  }

  private requireMarketplaces(): PluginMarketplaceService {
    if (!this.options.marketplaces) {
      throw new PluginDesktopFacadeError('PLUGIN_MARKETPLACE_UNAVAILABLE');
    }
    return this.options.marketplaces;
  }

  private async overlayOfficialMarketplaceState(
    response: ListMarketplacePluginsResp,
  ): Promise<ListMarketplacePluginsResp> {
    const installations = await this.options.system.listOfficialPluginInstallations();
    const snapshot = this.options.system.currentSnapshot;
    return {
      ...response,
      plugins: response.plugins.map((plugin) =>
        overlayOfficialSummary(
          plugin,
          installations,
          snapshot,
          this.options.system.forbiddenPluginNames,
        ),
      ),
    };
  }

  private async projectStandaloneSkillAdded(
    response: ListMarketplacePluginsResp,
  ): Promise<ListMarketplacePluginsResp> {
    if (!response.marketplaceSkills) return response;
    const installed = await this.options.standaloneSkillIdentities();
    return {
      ...response,
      marketplaceSkills: response.marketplaceSkills.map((item) => ({
        ...item,
        added: isStandaloneSkillAdded(item, installed),
      })),
    };
  }
}

function assertOfficialMutationResponse(response: MutatePluginResp, requestedName: string): void {
  if (response.source !== InstalledPluginSource.OFFICIAL) {
    throw new PluginDesktopFacadeError('PLUGIN_MUTATION_SOURCE_INVALID');
  }
  if (response.package && normalizedName(response.package.name) !== normalizedName(requestedName)) {
    throw new PluginDesktopFacadeError('PLUGIN_MUTATION_PACKAGE_INVALID');
  }
}

function localMarketplacePage(
  snapshot: PluginSnapshot,
  req: ListMarketplacePluginsReq,
  states: ReadonlyMap<string, InstalledMarketplaceState>,
  project: (
    plugin: PluginSnapshot['localPlugins'][number],
    item: PluginMarketplaceSummary,
  ) => PluginMarketplaceSummary,
): {
  plugins: PluginMarketplaceSummary[];
  nextCursor?: string;
  hasMore: boolean;
  pluginTotal: number;
} {
  const filter = normalizedKeyword(req.keyword);
  const items = snapshot.localPlugins
    .map((plugin) =>
      project(plugin, localMarketplaceSummary(plugin, states.get(pluginIdKey(plugin.id)))),
    )
    .filter((item) =>
      pluginMatchesKeyword([item.name, item.displayName, item.description], filter),
    );
  return marketplaceSummaryPage(items, req);
}

function marketplaceSummaryPage(
  summaries: PluginMarketplaceSummary[],
  req: ListMarketplacePluginsReq,
) {
  const filter = normalizedKeyword(req.keyword);
  const categoryKey = req.category ?? -1;
  const cursor = decodeLocalCursor(req.cursor, filter, categoryKey);
  const limit = pageLimit(req.limit);
  const items =
    req.category === undefined
      ? summaries
      : summaries.filter((item) => item.category === req.category);
  const offset = cursor?.offset ?? 0;
  const plugins = items.slice(offset, offset + limit);
  const nextOffset = offset + plugins.length;
  const hasMore = nextOffset < items.length;
  return {
    plugins,
    hasMore,
    pluginTotal: items.length,
    ...(hasMore
      ? {
          nextCursor: encodeCursor({
            version: 1,
            kind: 'marketplace-local',
            filter,
            category: categoryKey,
            offset: nextOffset,
          }),
        }
      : {}),
  };
}

function installedSnapshotPage(
  items: readonly InstalledPluginSummary[],
  filter: string,
  limit: number,
  offset: number,
): ListInstalledPluginsResp {
  const plugins = items.slice(offset, offset + limit);
  const nextOffset = offset + plugins.length;
  const hasMore = nextOffset < items.length;
  return {
    plugins,
    hasMore,
    ...(hasMore
      ? {
          nextCursor: encodeCursor({
            version: 1,
            kind: 'installed',
            filter,
            stage: 'snapshot',
            offset: nextOffset,
          }),
        }
      : {}),
  };
}

function officialInstalledItems(
  states: readonly OfficialPluginLocalState[],
  filter: string,
  snapshot: PluginSnapshot,
  forbiddenPluginNames: ReadonlySet<string>,
): InstalledPluginSummary[] {
  return states.flatMap((state) =>
    officialInstalledItem(state, filter, snapshot, forbiddenPluginNames),
  );
}

function officialInstalledItem(
  { installation, plugin }: OfficialPluginLocalState,
  filter: string,
  snapshot: PluginSnapshot,
  forbiddenPluginNames: ReadonlySet<string>,
): InstalledPluginSummary[] {
  if (
    !pluginMatchesKeyword([installation.name, plugin?.displayName, plugin?.description], filter)
  ) {
    return [];
  }
  return [toOfficialInstalledSummary(installation, plugin, snapshot, forbiddenPluginNames)];
}

function toOfficialInstalledSummary(
  installation: OfficialPluginInstallationRecord,
  plugin: OfficialPluginLocalState['plugin'],
  snapshot: PluginSnapshot,
  forbiddenPluginNames: ReadonlySet<string>,
): InstalledPluginSummary {
  return {
    name: installation.name,
    ...officialInstalledMetadata(installation, plugin),
    capabilities: officialInstalledCapabilities(plugin),
    source: InstalledPluginSource.OFFICIAL,
    enabled: installation.enabled,
    installationPolicy: effectiveInstallationPolicy(installation),
    category: plugin ? categoryId(plugin.category) : MarketplaceCategory.OTHER,
    ...officialIdentityFields(installation.name, snapshot, forbiddenPluginNames),
  };
}

function officialInstalledMetadata(
  installation: OfficialPluginInstallationRecord,
  plugin: OfficialPluginLocalState['plugin'],
) {
  const current = installation.package;
  return {
    ...(current?.version ? { version: current.version } : {}),
    ...(plugin?.displayName ? { displayName: plugin.displayName } : {}),
    ...(plugin?.description ? { description: plugin.description } : {}),
    ...(plugin?.author ? { author: plugin.author } : {}),
    ...(plugin ? optionalPluginIcon(plugin) : {}),
  };
}

function officialInstalledCapabilities(plugin: OfficialPluginLocalState['plugin']) {
  return {
    appCount: plugin?.apps.length ?? 0,
    mcpServerCount: plugin?.mcpServers.length ?? 0,
    skillCount: plugin?.skills.length ?? 0,
    hookCount: plugin?.hooks?.length ?? 0,
    ...(plugin?.harness ? { harnessCount: 1 } : {}),
    agentCount: plugin?.agents?.length ?? 0,
  };
}

function overlayOfficialSummary(
  summary: PluginMarketplaceSummary,
  installations: readonly OfficialPluginInstallationRecord[],
  snapshot: PluginSnapshot,
  forbiddenPluginNames: ReadonlySet<string>,
): PluginMarketplaceSummary {
  const installation = installations.find(
    (item) => normalizedName(item.name) === normalizedName(summary.name),
  );
  return {
    ...summary,
    installExists: installation?.installed ?? false,
    enabled: installation?.enabled ?? false,
    installationPolicy: installation
      ? effectiveInstallationPolicy(installation)
      : (summary.installationPolicy ?? PluginInstallationPolicy.USER_MANAGED),
    ...officialIdentityFields(summary.name, snapshot, forbiddenPluginNames),
  };
}

/** An official Plugin always wins its name when enabled; otherwise it names the holder. */
function officialIdentityFields(
  name: string,
  snapshot: PluginSnapshot,
  forbiddenPluginNames: ReadonlySet<string>,
): { marketplace: string; nameOwner?: string; unavailableReason?: string } {
  return {
    marketplace: OFFICIAL_PLUGIN_MARKETPLACE,
    ...(forbiddenPluginNames.has(normalizedName(name))
      ? { unavailableReason: 'FORBIDDEN_BY_CONFIG' }
      : {}),
    ...nameOwnerField(
      { name, marketplace: OFFICIAL_PLUGIN_MARKETPLACE },
      nameHolder(snapshot, name),
    ),
  };
}

function stateOf(
  states: ReadonlyMap<string, InstalledMarketplaceState>,
  id: PluginId,
): { state?: InstalledMarketplaceState } {
  const state = states.get(pluginIdKey(id));
  return state ? { state } : {};
}

function holderOf(snapshot: PluginSnapshot, manifestName: string): { holder?: PluginId } {
  const holder = nameHolder(snapshot, manifestName);
  return holder ? { holder } : {};
}

function optionalPluginSkillIcon(plugin: PluginSnapshot['enabledPlugins'][number]): {
  pluginIconUrl?: string;
  pluginDarkIconUrl?: string;
} {
  const icon = optionalPluginIcon(plugin);
  return {
    ...(icon.iconUrl ? { pluginIconUrl: icon.iconUrl } : {}),
    ...(icon.darkIconUrl ? { pluginDarkIconUrl: icon.darkIconUrl } : {}),
  };
}

function isStandaloneSkillAdded(item: SkillHubItem, installed: StandaloneSkillIdentities): boolean {
  const sourceUrl = item.sourceUrl?.trim();
  if (sourceUrl && installed.sourceUrls.has(sourceUrl)) return true;
  return installed.names.has(normalizedName(item.name));
}

function normalizedKeyword(value: string | undefined): string {
  return normalizedName(value ?? '');
}

function normalizedName(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

/**
 * Usable means: enabled in the published snapshot and none of its MCP servers
 * still warming or failed to list. Tool bindings are not required (an MCP
 * server may legitimately list zero tools). App tools come from host
 * connectors and pure Skill Plugins only need enabling.
 */
function evaluatePluginCapabilityReadiness(
  snapshot: PluginSnapshot,
  pluginName: string,
): PluginCapabilityReadiness {
  const key = normalizedName(pluginName);
  const owns = (name: string | undefined) => name !== undefined && normalizedName(name) === key;
  if (!snapshot.enabledPlugins.some((plugin) => owns(plugin.name))) return { status: 'loading' };
  const diagnostics = snapshot.diagnostics.filter((diagnostic) => owns(diagnostic.pluginName));
  const failedServers = diagnostics.flatMap((diagnostic) =>
    diagnostic.code === 'MCP_SERVER_LIST_FAILED' ? [diagnostic.capabilityName ?? pluginName] : [],
  );
  if (failedServers.length > 0) return { status: 'failed', failedServers };
  if (diagnostics.some((diagnostic) => diagnostic.code === 'MCP_SERVER_WARMING')) {
    return { status: 'loading' };
  }
  return { status: 'ready' };
}
