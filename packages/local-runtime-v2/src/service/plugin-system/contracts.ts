import type {
  AccountHoldListener,
  AccountHoldSender,
  LocalRuntimeAccountHold,
} from '../account-hold/index.js';
import type { AllowedMetricName, MetricsClient } from '@mavis/shared/local-runtime-logging/metrics';
import type {
  RuntimeSkillCapability,
  LocalSkillRegistryProvider,
} from '@mavis/shared/local-runtime-skills';
import type { McpNameRegistry } from '@mavis/mcp';
import type {
  MiniAppDesktopWidget,
  MiniAppPermissionList,
  MiniAppPermissionSetRequest,
  MiniAppPermissionSubmitRequest,
} from '@mavis/shared/miniapp-surface';
import type { PluginAppearanceList } from '@mavis/shared/plugin-appearance';
import type { LocalMcpService, McpOAuthService, PluginMcpAuthPort } from '../mcp/index.js';
import type { PluginId } from '@mavis/shared';
import type {
  AddPluginMarketplaceReq,
  AddPluginMarketplaceResp,
  GetMarketplacePluginReq,
  GetMarketplacePluginResp,
  ListEnabledPluginsReq,
  ListEnabledPluginsResp,
  ListInstalledPluginsReq,
  ListInstalledPluginsResp,
  ListMarketplacePluginsReq,
  ListMarketplacePluginsResp,
  ListPluginMarketplacesReq,
  ListPluginMarketplacesResp,
  ImportGithubPluginReq,
  ImportGithubPluginResp,
  MutatePluginReq,
  MutatePluginResp,
  PreviewGithubPluginReq,
  PreviewGithubPluginResp,
  RefreshPluginMarketplacesReq,
  RefreshPluginMarketplacesResp,
  RemovePluginMarketplaceReq,
  RemovePluginMarketplaceResp,
  SetPluginMarketplaceAutoUpdateReq,
  SetPluginMarketplaceAutoUpdateResp,
} from '@mavis/protocol/local';
import type { AppDb } from '../../infra/db/client.js';
import type { HostProcessConnectorGateway } from '../host-connector-system/index.js';
import type { MiniAppGrants, MiniAppStartInitiator } from '../miniapp/index.js';
import type { PluginMcpCallSource } from './mcp/plugin-mcp-call-source.js';
import type { ManagedMiniAppToolCall, PluginMcpRuntimePort } from './mcp/runtime.js';
import type { PluginMcpAuthRequiredEvent, PluginMcpCredentialCleanup } from './mcp/oauth.js';
import type { PluginSessionOverlays, PluginSessionPreview } from './mcp/session-overlays.js';
import type { GithubPluginImporter } from './plugin/import/github-plugin-importer.js';
import type { PluginSystemCloudTransport } from './cloud-transport.js';
import type {
  InstalledLocalPlugin,
  InstalledPluginOwnership,
} from './plugin/local/local-plugin-install.js';
import type {
  ReadPluginPackage,
  RuntimeEligibleScannedReadPluginPackage,
} from './plugin/package/types.js';
import type {
  OfficialPluginMutationState,
  PreparedOfficialPluginReconciliation,
} from './plugin/runtime/official-reconciler.js';
import type {
  OfficialPluginInstallationRecord,
  OfficialPluginRepositoryState,
  PluginRepositoryScope,
  SqlitePluginRepository,
} from './plugin/runtime/repository.js';
import type { LocalPluginDirectoryWatcherPort } from './plugin/runtime/local-directory-watcher.js';
import type { AcceptedMiniApp, MiniAppDefinition } from './plugin/runtime/miniapp/candidate.js';

interface PluginCapabilityReservations {
  readonly skillNames: readonly string[];
  readonly mcpServerNames: readonly string[];
  readonly toolNames: readonly string[];
}

interface StandaloneSkillIdentities {
  readonly names: ReadonlySet<string>;
  readonly sourceUrls: ReadonlySet<string>;
}

export interface PluginServiceLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface PluginServiceMetrics {
  incr(name: AllowedMetricName, tags?: Record<string, string>): void;
  latency(name: AllowedMetricName, durationMs: number, tags?: Record<string, string>): void;
}

interface PluginSystemAuthContext {
  readonly accessToken?: string;
  readonly realUserID?: string;
  readonly loginEpoch?: string;
  readonly authState?: 'pending' | 'authenticated' | 'logged_out';
}

export interface PluginSystemOptions {
  readonly onOfficialPluginRevoked?: (input: {
    readonly pluginName: string;
    readonly reason?: 'disabled' | 'uninstalled';
    readonly scope: { readonly principalId: string; readonly deployment: string };
  }) => Promise<void>;

  readonly onCapabilitiesChanged?: (
    capabilities: import('../turn-system/index.js').AgentHostTurnCapabilityView,
  ) => void;
  /** Normalized Plugin manifest names forbidden in this Runtime; never persisted to account state. */
  readonly forbiddenPluginNames?: readonly string[];
  /** The config's deny-list could not be read: publish official plugins only (fail closed). */
  readonly onlyOfficialPlugins?: boolean;
  readonly mcpNames?: McpNameRegistry;
  /** Desktop app version used to gate Mini App `engines.mcode`; absent disables the gate. */
  readonly miniAppHostVersion?: string;
  /** False withholds official Computer Use Skills and Host Bindings on unsupported hosts. */
  readonly computerUseSupported?: boolean;
  readonly dataDir: string;
  readonly officialCacheRoot: string;
  readonly repository: SqlitePluginRepository;
  readonly authContextGetter: () => PluginSystemAuthContext | undefined;
  /**
   * Account hold. Official reconciliation is skipped while the account is on
   * hold — installed Plugins keep loading from the local repository and cache —
   * and one catch-up reconciliation runs when the hold is released. Absent
   * leaves today's behaviour unchanged.
   */
  readonly accountHold?: {
    /** Synchronous read of the in-memory marker; the service adds the background re-check. */
    currentHold(): LocalRuntimeAccountHold | undefined;
    subscribe(listener: AccountHoldListener): () => void;
  };
  /**
   * 被动得知：插件云端通道收到 40321 时上报响应包体。缺省不记。
   */
  readonly accountHoldReporter?: (body: unknown, sender?: AccountHoldSender) => void;
  /** Deletes MCP credentials once an uninstall committed; absent without the OAuth service. */
  readonly mcpCredentials?: PluginMcpCredentialCleanup;
  readonly deploymentGetter: () => string;
  readonly listReservations: () => Promise<PluginCapabilityReservations>;
  readonly mcpRuntime?: PluginMcpRuntimePort;
  readonly mcpRuntimeFactory?: () => PluginMcpRuntimePort;
  /** Per-session `LOCAL_PREVIEW` overlays composed into session turn views. */
  readonly sessionOverlays?: PluginSessionOverlays;
  readonly metrics?: PluginServiceMetrics;
  readonly officialReconciler?: {
    prepareReconcile?(
      scope: PluginRepositoryScope,
      shouldCommit?: () => boolean,
      signal?: AbortSignal,
    ): Promise<PreparedOfficialPluginReconciliation>;
    prepareMutation?(
      scope: PluginRepositoryScope,
      mutation: OfficialPluginMutationState,
      shouldCommit?: () => boolean,
      signal?: AbortSignal,
    ): Promise<PreparedOfficialPluginReconciliation>;
    reconcile(scope: PluginRepositoryScope, shouldCommit?: () => boolean): Promise<boolean>;
    reconcileMutation?(
      scope: PluginRepositoryScope,
      mutation: OfficialPluginMutationState,
      shouldCommit?: () => boolean,
    ): Promise<boolean>;
    retainPackageRoot?(packageRoot: string): () => Promise<void>;
    pruneUnreferencedCaches?(): Promise<void>;
  };
  readonly githubImporter?: GithubPluginImporter;
  /** Test seam; production uses the native recursive filesystem watcher. */
  readonly localDirectoryWatcherFactory?: (
    onChange: () => Promise<void>,
  ) => LocalPluginDirectoryWatcherPort;
  /** Test seam; production admission waits at most 20 seconds for cached restore. */
  readonly cacheRestoreAdmissionTimeoutMs?: number;
  /** Test seam; production retries incomplete official sync after bounded backoff. */
  readonly officialRecoveryDelaysMs?: readonly number[];
  /** Test seam; production retries incomplete MCP discovery after bounded backoff. */
  readonly mcpDiscoveryDelaysMs?: readonly number[];
  /** Test seam; production waits at most five seconds for MCP discovery shutdown. */
  readonly mcpDiscoveryDrainTimeoutMs?: number;
  /**
   * Called when a published snapshot no longer makes the effective Plugin of a
   * manifest name effective (removed, disabled, or replaced by another
   * PluginId), and for every effective Plugin on dispose. A same-name Plugin
   * that was not effective never triggers it.
   */
  readonly onPluginDeactivated?: (pluginName: string) => void;
  /** Composition callback invoked after a `<name>@local` Plugin is uninstalled. */
  readonly onLocalPluginRemoved?: (pluginName: string) => void;
}

interface PluginSessionPreviewDiagnostic {
  readonly code: string;
  readonly pluginName: string;
  readonly capabilityName?: string;
}

export interface LocalPluginMutationResult {
  readonly installExists: boolean;
  readonly enabled: boolean;
}

/** What the Electron main process reads to apply plugin themes, fonts and page slots. */
export interface PluginAppearanceSource {
  /** Every installed plugin with appearance, disabled ones included (spec 7.2). */
  listPluginAppearance(): Promise<PluginAppearanceList>;
}

export interface OfficialPluginLocalState {
  readonly installation: OfficialPluginInstallationRecord;
  readonly plugin?: ReadPluginPackage;
}

export interface PluginSnapshotBuildOptions {
  readonly officialState?: OfficialPluginRepositoryState;
  readonly excludedLocalRoots?: ReadonlySet<string>;
  readonly localEnabledOverrides?: ReadonlyMap<string, boolean>;
}

export interface PluginSnapshotBuildInputs {
  readonly officialPackages: readonly {
    readonly plugin: RuntimeEligibleScannedReadPluginPackage;
    readonly contentDigest: string;
  }[];
  readonly localPackages: readonly {
    readonly plugin: RuntimeEligibleScannedReadPluginPackage;
    readonly contentDigest: string;
    /** Absent means `<manifest name>@local`. */
    readonly id?: PluginId;
    /** Absent means `owned`. */
    readonly ownership?: InstalledPluginOwnership;
    readonly unavailableReason?: 'SOURCE_MISSING';
  }[];
  readonly reservations: PluginCapabilityReservations;
}

/**
 * Whether an enabled Plugin's local capabilities reached the published
 * snapshot: `failed` names the MCP servers whose tool listing failed;
 * `loading` means it is not enabled locally yet or its MCP servers are still
 * warming when the wait ended.
 */
export type PluginCapabilityReadiness =
  | { readonly status: 'ready' }
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly failedServers: readonly string[] };

interface PluginServiceFacade {
  refresh(): Promise<void>;
  listMarketplacePlugins(req: ListMarketplacePluginsReq): Promise<ListMarketplacePluginsResp>;
  getMarketplacePlugin(req: GetMarketplacePluginReq): Promise<GetMarketplacePluginResp>;
  listInstalledPlugins(req: ListInstalledPluginsReq): Promise<ListInstalledPluginsResp>;
  listEnabledPlugins(req: ListEnabledPluginsReq): Promise<ListEnabledPluginsResp>;
  listEnabledPluginSkillSummaries(): Promise<readonly EnabledPluginSkillSummary[]>;
  /**
   * Reads the published snapshot and, while the Plugin is loading, waits for
   * snapshot changes up to `timeoutMs` (default 20 s).
   */
  getPluginCapabilityReadiness(
    pluginName: string,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<PluginCapabilityReadiness>;
  installPlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
  uninstallPlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
  enablePlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
  disablePlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
  previewGithubPlugin(
    req: PreviewGithubPluginReq,
    signal?: AbortSignal,
  ): Promise<PreviewGithubPluginResp>;
  importGithubPlugin(req: ImportGithubPluginReq): Promise<ImportGithubPluginResp>;
  updatePlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
  listPluginMarketplaces(req: ListPluginMarketplacesReq): Promise<ListPluginMarketplacesResp>;
  addPluginMarketplace(req: AddPluginMarketplaceReq): Promise<AddPluginMarketplaceResp>;
  refreshPluginMarketplaces(
    req: RefreshPluginMarketplacesReq,
  ): Promise<RefreshPluginMarketplacesResp>;
  setPluginMarketplaceAutoUpdate(
    req: SetPluginMarketplaceAutoUpdateReq,
  ): Promise<SetPluginMarketplaceAutoUpdateResp>;
  removePluginMarketplace(req: RemovePluginMarketplaceReq): Promise<RemovePluginMarketplaceResp>;
}

export interface EnabledPluginSkillSummary {
  readonly runtimeName: string;
  readonly pluginName: string;
  readonly skillName: string;
  readonly pluginDisplayName?: string;
  readonly skillDisplayName?: string;
  readonly description?: string;
  readonly pluginIconUrl?: string;
  readonly pluginDarkIconUrl?: string;
}

/** Enabled, validated package definition; it does not imply an accepted runtime generation. */
export interface AvailableMiniAppDefinition {
  readonly widget?: MiniAppDesktopWidget;
  readonly pluginId: string;
  readonly source: 'official' | 'local';
  readonly displayName?: string;
  readonly description?: string;
  readonly iconPath?: string;
  readonly iconUrl?: string;
  readonly version?: string;
}

export interface WorkspaceMiniAppInitializationResult {
  readonly pluginId: string;
  readonly mode: 'create' | 'update';
  readonly packagePath: `miniapps/${string}` | `liveboards/${string}`;
}

/** Plugin-owned controls consumed by later MiniApp application workflows. */
export interface MiniAppPluginControl {
  listAcceptedMiniApps(): readonly AcceptedMiniApp[];
  /** True only when the accepted candidate still owns the authoritative active generation. */
  isAcceptedMiniAppRunning(pluginId: string): boolean;
  listAvailableMiniApps(): Promise<readonly AvailableMiniAppDefinition[]>;
  /** Available definitions with their candidates; used to detect pending marketplace updates. */
  listAvailableMiniAppDefinitions(): Promise<readonly MiniAppDefinition[]>;
  /**
   * Called after a published snapshot changes the set of enabled Mini Apps, e.g. once the
   * account's official packages finish syncing; returns the unsubscribe.
   */
  subscribeMiniAppCatalogChanges(listener: () => void): () => void;
  /**
   * Why an installed package's Mini App is not among `listAvailableMiniApps()`: `'host_too_old'`
   * when the engines gate withheld it; undefined when there is no such package or no gate applied.
   */
  withheldMiniAppReason(pluginId: string): Promise<'host_too_old' | undefined>;
  activateMiniApp(input: {
    readonly pluginId: string;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  /**
   * Reuses a running service or its shared startup; abort only detaches this caller.
   * `initiator` (default `agent`) decides whether starting it may put another Mini App to sleep.
   */
  ensureMiniAppStarted(input: {
    readonly pluginId: string;
    readonly initiator?: MiniAppStartInitiator;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  /**
   * Starts an idle Mini App as `agent`; resolves false without joining when it already runs or a
   * lifecycle transition (start, activation, update, restart, workspace publish, or stop) is in
   * flight or supersedes the start, and true once the start it began completes.
   */
  startMiniAppIfIdle(input: {
    readonly pluginId: string;
    readonly signal?: AbortSignal;
  }): Promise<boolean>;
  restartMiniApp(input: {
    readonly pluginId: string;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  /** Restarts a running official Mini App on the newest available package; `MINIAPP_NO_UPDATE` when none. */
  applyUpdate(input: { readonly pluginId: string; readonly signal?: AbortSignal }): Promise<void>;
  initializeWorkspaceMiniApp(input: {
    readonly workspaceRoot: string;
    readonly pluginId: string;
    readonly signal?: AbortSignal;
  }): Promise<WorkspaceMiniAppInitializationResult>;
  publishWorkspaceMiniApp(input: {
    readonly workspaceRoot: string;
    readonly pluginId: string;
    readonly sourcePath?: string;
    readonly signal?: AbortSignal;
  }): Promise<AcceptedMiniApp>;
  /**
   * With `expectedProcessGeneration`, rejects with `MINIAPP_STOP_TARGET_REPLACED` instead of
   * stopping a root that replaced that generation (or a start still in flight).
   */
  stopMiniApp(input: {
    readonly pluginId: string;
    readonly signal?: AbortSignal;
    readonly expectedProcessGeneration?: string;
  }): Promise<void>;
  /**
   * The grants of the package that is running (else the available one); `MINIAPP_NOT_FOUND` when
   * no enabled Mini App has this id.
   */
  listMiniAppPermissions(pluginId: string): Promise<MiniAppPermissionList>;
  /**
   * `MINIAPP_PERMISSION_UNKNOWN` when the Mini App does not declare `permission`, or it cannot
   * take `state` (with `resource`).
   */
  setMiniAppPermission(input: MiniAppPermissionSetRequest): Promise<MiniAppPermissionList>;
  /**
   * Stores the checklist's choices in one write. `MINIAPP_PERMISSION_UNKNOWN`, with nothing
   * changed, when a choice names a permission that is undeclared, not asked in the checklist or
   * named twice.
   */
  submitMiniAppPermissions(input: MiniAppPermissionSubmitRequest): Promise<MiniAppPermissionList>;
  /** Tells when a Mini App's grants changed, so the Host can read its list again. */
  readonly miniAppGrants: Pick<MiniAppGrants, 'subscribe'>;
}

interface MiniAppRuntimePackageMaterializer {
  materializeMiniAppRuntimePackage(input: {
    readonly sourceRoot: string;
    readonly targetRoot: string;
  }): Promise<void>;
}

/** Public host ports and v2 domain owners supplied by the service composition root. */
export interface PluginServiceDependencies {
  readonly onOfficialPluginRevoked?: (input: {
    readonly pluginName: string;
    readonly reason?: 'disabled' | 'uninstalled';
    readonly scope: { readonly principalId: string; readonly deployment: string };
  }) => Promise<void>;
  /** Releases what other owners keep for a Plugin after a confirmed uninstall. */
  readonly onMiniAppUninstalled?: (pluginName: string) => Promise<void>;
  /** Releases transient runtime plans when a Mini App is explicitly disabled. */
  readonly onMiniAppDisabled?: (pluginName: string) => Promise<void>;
  /** Releases transient runtime plans when a Mini App is explicitly stopped. */
  readonly onMiniAppStopped?: (pluginName: string) => Promise<void>;

  readonly onCapabilitiesChanged?: (
    capabilities: import('../turn-system/index.js').AgentHostTurnCapabilityView,
  ) => void;
  readonly dataDir: string;
  readonly database: AppDb;
  readonly logger: PluginServiceLogger;
  /** Live runtime config. */
  readonly configGetter: () => {
    readonly productionParity?: boolean;
    readonly offline?: boolean;
    readonly backgroundNetworkEnabled?: boolean;
    readonly plugins?: { readonly forbidden: readonly string[]; readonly onlyOfficial?: boolean };
  };
  /** Embedded package internal-build flag when the process env does not carry it (e.g. TUI). */
  readonly internalBuild?: boolean;
  /** Candidate Git URLs seeded once on first internal startup; empty on external builds. */
  readonly internalDefaultMarketplaceSources?: readonly string[];
  readonly authContextGetter: () => PluginSystemAuthContext | undefined;
  readonly authContextInvalidator?: (
    rejectedAccessToken?: string,
    loginEpoch?: string,
  ) => void | Promise<void>;
  /**
   * Account hold. Official reconciliation is skipped while the account is on hold and one
   * catch-up reconciliation runs when the hold is released. Absent keeps today's behaviour.
   */
  readonly accountHold?: {
    currentHold(): LocalRuntimeAccountHold | undefined;
    subscribe(listener: AccountHoldListener): () => void;
  };
  /** 被动得知：插件云端通道收到 40321 时上报响应包体。 */
  readonly accountHoldReporter?: (body: unknown, sender?: AccountHoldSender) => void;
  /**
   * The client's live managed-backend swim lane (Electron Developer Tools, `mcode --lane`).
   * Plugins still read MAVIS_PLUGIN_CLOUD_LANE at startup; model access follows this live.
   */
  readonly routingContextGetter?: () => { readonly bedrockLane?: string } | undefined;
  readonly fetchImpl: typeof fetch;
  readonly appVersion?: string;
  /** Desktop app version for the Mini App `engines.mcode` gate; only the Electron owner sets it. */
  readonly miniAppHostVersion?: string;
  /** False withholds official Computer Use Skills and Host Bindings on unsupported hosts. */
  readonly computerUseSupported?: boolean;
  readonly metrics: Pick<MetricsClient, 'counter' | 'histogram' | 'gauge'>;
  /** Shared MCP OAuth service; Plugin servers get request authorizers and lifecycle cleanup. */
  readonly mcpOAuth?: McpOAuthService;
  /** Session-less `mcp.auth_required` publisher for background Plugin MCP discovery. */
  readonly publishAuthRequired?: (event: PluginMcpAuthRequiredEvent) => void;
  readonly mcp: LocalMcpService;
  readonly skill: Pick<
    RuntimeSkillCapability,
    'listRuntimeSkills' | 'setSkillEnabled' | 'onDidChangeRuntimeSkills'
  >;
  /** Management projection supplied by the v2 Skill owner. */
  readonly listStandaloneSkills: LocalSkillRegistryProvider['listSkills'];
  readonly listReservations: () => Promise<PluginCapabilityReservations>;
  readonly standaloneSkillIdentities: () => Promise<StandaloneSkillIdentities>;
  /** Invoked after a `<name>@local` Plugin is uninstalled (e.g. to prune share provenance). */
  readonly onLocalPluginRemoved?: (pluginName: string) => void;
}

/** A verified Work Share staging root accepted as the owned `<plugin.name>@local` Plugin. */
export interface SharedPluginInstallInput {
  /** Lives below `importRoot`; Work Share owns and removes its container. */
  readonly stagingRoot: string;
  readonly plugin: ReadPluginPackage;
  /** Replaces the installed `<plugin.name>@local` copy, which must exist. */
  readonly overwrite: boolean;
  /** Runs inside the publication commit; its failure rolls the install back. */
  readonly commit: (rootPath: string) => Promise<void>;
  readonly rollback: () => Promise<void>;
}

/** Plugin-owned capabilities the Work Share service composes; no Plugin rules leak out. */
export interface PluginWorkSharePort {
  /** The signed archon_biz transport shared with the Plugin Marketplace. */
  readonly cloudTransport: PluginSystemCloudTransport;
  /** Directory where verified Plugin staging roots must live before acceptance. */
  readonly importRoot: string;
  /** Directory scanned for local Plugins. */
  readonly pluginsRoot: string;
  installSharedPlugin(input: SharedPluginInstallInput): Promise<ReadPluginPackage>;
  /** Installed local Plugins by PluginId for conflict analysis. */
  listInstalledLocalPlugins(): Promise<readonly InstalledLocalPlugin[]>;
}

/**
 * The extension module of an effective installed Plugin in the published snapshot, whatever its
 * source (official marketplace, local, or linked root).
 */
export interface InstalledExtensionEntry {
  readonly pluginName: string;
  /** The package source its MCP servers are published under. */
  readonly source: ReadPluginPackage['source'];
  /** Package-root-relative POSIX path of the module. */
  readonly modulePath: string;
  /** The installed package directory, e.g. `<dataDir>/plugins/<name>/`. */
  readonly rootPath: string;
  readonly packageContentDigest: string;
}

/**
 * An extension is installed by being an effective installed Plugin, whatever its source (official
 * marketplace, local `<dataDir>/plugins/`, or a linked root); install, update, disable and uninstall
 * are the ordinary Plugin mutations and directory changes, and they reach extensions only through
 * the published snapshot.
 */
export interface InstalledExtensionSource {
  /** Installed extensions of the published snapshot. */
  current(): readonly InstalledExtensionEntry[];
  /** Called with `current()` after every snapshot publication. */
  subscribe(listener: (entries: readonly InstalledExtensionEntry[]) => void): () => void;
}

export interface InitializedPluginService
  extends MiniAppPluginControl, MiniAppRuntimePackageMaterializer {
  /** Prepares managed dependencies and returns their synchronous check for final capability capture. */
  prepareMiniAppTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    /** `user` only for a turn the local user's own message started. */
    readonly initiator: MiniAppStartInitiator;
    readonly messages: readonly { readonly content: string }[];
    readonly signal?: AbortSignal;
  }): Promise<void | (() => void)>;
  readonly plugin: PluginServiceFacade;
  /** Plugin appearance for the Electron main process (themes, fonts, page slots). */
  readonly appearance?: PluginAppearanceSource;
  readonly mcp: LocalMcpService;
  readonly skill: Pick<
    RuntimeSkillCapability,
    'listRuntimeSkills' | 'setSkillEnabled' | 'onDidChangeRuntimeSkills'
  >;
  /** Plugin side of MCP authorization; the MCP service binds it after plugins initialize. */
  readonly mcpAuthPort: PluginMcpAuthPort;
  /** Host-process capability boundary for consumers composed by later feature slices. */
  readonly hostConnectorGateway: HostProcessConnectorGateway;
  /** The user's Mini App grants, judged by the Mini App gateways at every call. */
  readonly miniAppGrants: MiniAppGrants;
  /**
   * Hears every call of a Mini App's managed MCP tool with the calling session and turn; the
   * listener must not throw or block. One listener; binding again replaces it.
   */
  observeManagedMiniAppToolCalls(listener: (call: ManagedMiniAppToolCall) => void): void;
  /** Starts fail-open cache/full-state restoration after Desktop identity rotates. */
  authContextChanged(): void;
  /** Current enabled Plugin owners that contain at least one executable Hook. */
  enabledHookPluginNames(): ReadonlySet<string>;
  /** Turn-free calls into the published Plugin MCP servers, leased per snapshot generation. */
  readonly pluginMcpCalls: PluginMcpCallSource;
  /** Per-session `LOCAL_PREVIEW` overlays: a preview's Skills and MCP servers in its session only. */
  readonly sessionPreviews: {
    put(input: PluginSessionPreview): Promise<readonly PluginSessionPreviewDiagnostic[]>;
    remove(sessionId: string, pluginName: string): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
  };
  /** Installed extensions of the published snapshot, followed by the extension host. */
  readonly installedExtensions: InstalledExtensionSource;
  /** `EXTENSION_NAME_RESERVED` when a session preview would replace an installed official Plugin. */
  assertPreviewNameAvailable(pluginName: string): Promise<void>;
  isOfficialPluginDisabled?(name: string): boolean;
  externalHarness?(name: string):
    | {
        readonly manifest: import('./plugin/package/types.js').PluginHarness;
        readonly root: string;
      }
    | undefined;
  /** Tier of the effective Plugin with this name in the current snapshot. */
  effectivePluginTier(pluginName: string): 'official' | 'installed' | undefined;
  /** Display name of the effective Plugin with this name, when its package declares one. */
  effectivePluginDisplayName(pluginName: string): string | undefined;
  /** Runtime names of the Plugin Skills in the session's snapshot, preview overlay applied. */
  sessionSkillNames(sessionId: string): readonly string[];
  /** Plugin agents in the session's snapshot, without a Turn capability lease. */
  sessionPluginAgents(
    sessionId: string,
  ): readonly import('../turn-system/index.js').AgentHostTurnPluginAgent[];
  ready(): Promise<void>;
  /** Resolves once the current account's cached scope is restored and the local directory watcher is idle. */
  waitUntilReady(): Promise<void>;
  close(): Promise<void>;
  readonly workShare: PluginWorkSharePort;
}
