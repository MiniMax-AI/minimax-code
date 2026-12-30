import path from 'node:path';

import type {
  ActivationIdentity as DesktopActivationIdentity,
  AgentHostTurnCapabilityView as DesktopTurnCapabilityView,
  AgentHostTurnPluginAgent as DesktopTurnPluginAgent,
  AgentHostTurnRuntimeToolBinding as DesktopTurnRuntimeToolBinding,
  AgentHostTurnHostBinding as DesktopTurnHostBinding,
} from '../../../turn-system/index.js';
import { normalizePluginName } from '@mavis/config';
import { McpNameRegistry, configuredMcpNameKey, pluginMcpNameKey } from '@mavis/mcp';
import {
  buildPluginSkillRuntimeName,
  LOCAL_PLUGIN_MARKETPLACE,
  OFFICIAL_PLUGIN_MARKETPLACE,
  pluginIdKey,
  samePluginId,
  type PluginId,
} from '@mavis/shared';

import type { InstalledPluginOwnership } from '../local/local-plugin-install.js';
import type {
  PluginAgent,
  PluginMcpServer,
  PluginSkill,
  ReadPluginPackage,
  RuntimeEligibleScannedReadPluginPackage,
} from '../package/types.js';
import { hostWithholdsMiniApp } from '../package/miniapp/engines.js';
import { hasSupportedCapability } from '../package/package-readers.js';
import {
  defaultBuiltinHostSkillResolver,
  isBuiltinOwnedOfficialHostBinding,
  isComputerUseHostCapability,
  type BuiltinHostSkillResolver,
} from './wire/builtin-host-skills.js';
import { optionalPluginIcon } from './wire/package-views.js';

interface OfficialSnapshotPackageInput {
  readonly plugin: RuntimeEligibleScannedReadPluginPackage;
  readonly contentDigest: string;
}

export interface PluginSnapshotBuilderOptions {
  /** Startup-scoped local policy applied before any Plugin capability is published. */
  readonly forbiddenPluginNames?: ReadonlySet<string>;
  /** The deny-list could not be read: every non-official plugin counts as forbidden. */
  readonly onlyOfficialPlugins?: boolean;
  /** Desktop app version; absent on builds without one, which disables the engines gate. */
  readonly hostVersion?: string;
  /** False withholds official Computer Use Skills and Host Bindings on unsupported hosts. */
  readonly computerUseSupported?: boolean;
  /** Overrides built-in Skill resolution for OFFICIAL Host Capability plugins (test seam). */
  readonly resolveBuiltinHostSkill?: BuiltinHostSkillResolver;
}

/** Plugin manifest names as config deny-lists match them: trimmed, NFKC, lowercased. */
export function normalizedPluginNames(names: readonly string[] | undefined): ReadonlySet<string> {
  return new Set((names ?? []).map(normalizePluginName));
}

/** The startup policy a PluginSystem applies to every snapshot it builds. */
export function snapshotBuilderPolicy(
  forbiddenPluginNames: ReadonlySet<string>,
  options: {
    readonly onlyOfficialPlugins?: boolean;
    readonly miniAppHostVersion?: string;
    readonly computerUseSupported?: boolean;
    readonly resolveBuiltinHostSkill?: BuiltinHostSkillResolver;
  },
): PluginSnapshotBuilderOptions {
  return {
    forbiddenPluginNames,
    ...(options.onlyOfficialPlugins ? { onlyOfficialPlugins: true } : {}),
    ...(options.miniAppHostVersion ? { hostVersion: options.miniAppHostVersion } : {}),
    ...(options.computerUseSupported === undefined
      ? {}
      : { computerUseSupported: options.computerUseSupported }),
    ...(options.resolveBuiltinHostSkill
      ? { resolveBuiltinHostSkill: options.resolveBuiltinHostSkill }
      : {}),
  };
}

interface LocalSnapshotPackageInput {
  readonly plugin: RuntimeEligibleScannedReadPluginPackage;
  readonly contentDigest: string;
  /** Absent on inputs without identity; means `<manifest name>@local`. */
  readonly id?: PluginId;
  /** Absent means `owned`. */
  readonly ownership?: InstalledPluginOwnership;
  /** A linked root that cannot be read; it stays manageable but never loads. */
  readonly unavailableReason?: 'SOURCE_MISSING';
}

/** A session's preview package, read from its immutable candidate snapshot. */
export interface SessionPreviewPackageInput {
  readonly plugin: RuntimeEligibleScannedReadPluginPackage;
  readonly contentDigest: string;
}

export interface PluginCapabilityReservations {
  readonly skillNames: readonly string[];
  readonly mcpServerNames: readonly string[];
  readonly toolNames: readonly string[];
}

export interface PluginSnapshotDiagnostic {
  readonly code: string;
  readonly pluginName: string;
  readonly capabilityName?: string;
  readonly fix?: string;
}

interface PluginSnapshotPackageIdentity {
  readonly name: string;
  readonly version?: string;
  readonly rootPath: string;
  readonly contentDigest: string;
  readonly plugin?: RuntimeEligibleScannedReadPluginPackage;
}

interface PluginSnapshotLocalProjection {
  readonly id: PluginId;
  readonly ownership: InstalledPluginOwnership;
  /** Manifest name: the runtime namespace of Skills, MCP servers, and Agents. */
  readonly name: string;
  readonly displayName?: string;
  readonly version?: string;
  readonly description?: string;
  readonly author?: string;
  readonly iconPath?: string;
  readonly darkIconPath?: string;
  readonly rootPath: string;
  readonly contentDigest: string;
  readonly source: ReadPluginPackage['source'];
  readonly enabled: boolean;
  /**
   * The enabled Plugin holding this manifest name when it is not this Plugin.
   * Such a Plugin contributes nothing to turns until the holder is disabled.
   */
  readonly nameOwner?: PluginId;
  readonly unavailableReason?: 'SOURCE_MISSING' | 'FORBIDDEN_BY_CONFIG';
  /** The package as this Host serves it, after the engines gate. */
  readonly plugin: RuntimeEligibleScannedReadPluginPackage;
  /** The package as read from disk, kept only when the engines gate changed `plugin`. */
  readonly authoredPlugin?: RuntimeEligibleScannedReadPluginPackage;
}

interface PluginSnapshotEnabledProjection {
  readonly externalHarness?: {
    readonly manifest: NonNullable<ReadPluginPackage['harness']>;
    readonly root: string;
  };
  /** The effective Plugin for its manifest name. */
  readonly id: PluginId;
  readonly name: string;
  readonly displayName?: string;
  readonly version?: string;
  readonly iconPath?: string;
  readonly darkIconPath?: string;
  readonly source: ReadPluginPackage['source'];
  readonly hostCapabilities: readonly NonNullable<ReadPluginPackage['hostCapabilities']>[number][];
  readonly appProviders: readonly string[];
}

/**
 * Registry identity a Plugin MCP server's runtime names are allocated under. A session preview
 * stands in for the installed Plugin it replaces, in whatever format that one was installed, so it
 * takes that install's names: in its session the preview's `jira` is `mcp__jira__…`, the names
 * rules for the installed server are written against. Both never meet in one view, because the
 * session overlay drops the Plugin a preview replaces; another session keeps the installed server
 * under the same names. A preview replacing nothing takes the names its package gets once
 * installed (extension candidates are read as `LOCAL_MINIMAX`).
 */
export function pluginMcpServerNameKey(
  entry: Pick<PluginSnapshotMcpServer, 'source' | 'nameSource' | 'pluginName' | 'server'>,
): string {
  const source =
    entry.nameSource ?? (entry.source === 'LOCAL_PREVIEW' ? PREVIEW_NAME_SOURCE : entry.source);
  return pluginMcpNameKey(source, entry.pluginName, entry.server.name);
}

/** The activation that publishes a Plugin MCP server; a `LOCAL_PREVIEW` package is a preview. */
export function pluginMcpActivationOf(
  entry: Pick<PluginSnapshotMcpServer, 'source' | 'pluginName' | 'packageContentDigest'>,
): DesktopActivationIdentity {
  return {
    pluginId: entry.pluginName,
    tier: entry.source === 'LOCAL_PREVIEW' ? 'preview' : 'installed',
    source: entry.source,
    artifactDigest: entry.packageContentDigest,
  };
}

/** The source the previewed package has once installed. */
const PREVIEW_NAME_SOURCE: PluginSnapshotMcpServer['source'] = 'LOCAL_MINIMAX';

export interface PluginSnapshotMcpServer {
  readonly pluginName: string;
  /**
   * Installed identity; its name can differ from the manifest `pluginName` for marketplace
   * installs. Same-name Plugins from different marketplaces never share MCP credentials.
   */
  readonly pluginId: PluginId;
  readonly pluginDisplayName?: string;
  readonly source: ReadPluginPackage['source'];
  /** A preview's server: the source of the installed Plugin it replaces, whose names it takes. */
  readonly nameSource?: ReadPluginPackage['source'];
  readonly packageContentDigest: string;
  readonly server: PluginMcpServer;
  readonly runtimeServerName?: string;
  readonly managedIdentity?: {
    readonly kind: 'miniapp';
    readonly endpointId: string;
    readonly miniAppGeneration: string;
    readonly processGeneration: string;
  };
}

/** An extension module of an effective Plugin; recorded only, never loaded by the snapshot. */
interface PluginSnapshotExtension {
  readonly pluginName: string;
  readonly source: ReadPluginPackage['source'];
  /** Package-root-relative POSIX path. */
  readonly modulePath: string;
  readonly rootPath: string;
  readonly packageContentDigest: string;
}

export interface PluginSnapshot {
  readonly revision: string;
  readonly officialPackages: readonly PluginSnapshotPackageIdentity[];
  readonly localPlugins: readonly PluginSnapshotLocalProjection[];
  readonly enabledPlugins: readonly PluginSnapshotEnabledProjection[];
  readonly skills: readonly PluginSkill[];
  readonly mcpServers: readonly PluginSnapshotMcpServer[];
  readonly extensions: readonly PluginSnapshotExtension[];
  readonly diagnostics: readonly PluginSnapshotDiagnostic[];
  readonly turnCapabilities: DesktopTurnCapabilityView;
}

export interface BuildPluginSnapshotInput {
  readonly revision: string;
  readonly officialPackages: readonly OfficialSnapshotPackageInput[];
  readonly localPackages: readonly LocalSnapshotPackageInput[];
  readonly isLocalEnabled: (canonicalRoot: string) => boolean;
  readonly reservations: PluginCapabilityReservations;
}

interface SnapshotBuildState {
  readonly diagnostics: PluginSnapshotDiagnostic[];
  readonly officialPackages: PluginSnapshotPackageIdentity[];
  readonly localPlugins: PluginSnapshotLocalProjection[];
  readonly enabledPlugins: PluginSnapshotEnabledProjection[];
  readonly skills: PluginSkill[];
  readonly skillOwners: Map<PluginSkill, string>;
  mcpServers: PluginSnapshotMcpServer[];
  readonly hooks: NonNullable<ReadPluginPackage['hooks']>[number][];
  readonly extensions: PluginSnapshotExtension[];
  readonly hostBindings: DesktopTurnHostBinding[];
  readonly agents: DesktopTurnPluginAgent[];
  readonly pluginNames: Set<string>;
  readonly skillNames: Set<string>;
  /** Manifest-name key to the effective Plugin holding it. */
  readonly nameOwners: Map<string, PluginId>;
}

export class PluginSnapshotBuilder {
  constructor(
    private readonly names = new McpNameRegistry(),
    private readonly options: PluginSnapshotBuilderOptions = {},
  ) {}
  /** The version the engines gate compares against; undefined means the gate is off. */
  get miniAppHostVersion(): string | undefined {
    return this.options.hostVersion;
  }
  build(input: BuildPluginSnapshotInput): PluginSnapshot {
    const state = createSnapshotBuildState(input.reservations);
    appendOfficialPackages(input.officialPackages, state, this.options);
    appendLocalPackages(input, state, this.options);
    const allocated = this.names.assignServers([
      ...input.reservations.mcpServerNames.map((name) => ({
        key: configuredMcpNameKey(name),
        name,
      })),
      ...state.mcpServers.map((entry) => ({
        key: pluginMcpServerNameKey(entry),
        name: entry.server.name,
      })),
    ]);
    state.mcpServers = state.mcpServers.flatMap((entry) => {
      const key = pluginMcpServerNameKey(entry);
      const runtimeServerName = allocated.names.get(key);
      if (!runtimeServerName) {
        state.diagnostics.push({
          code: 'MCP_SERVER_NAME_INVALID',
          pluginName: entry.pluginName,
          capabilityName: entry.server.name,
        });
        return [];
      }
      return [freeze({ ...entry, runtimeServerName })];
    });
    const frozenSkills = freeze(state.skills.map((skill) => freeze(skill)));
    const turnCapabilities: DesktopTurnCapabilityView = freeze({
      revision: input.revision,
      plugins: freeze(state.enabledPlugins.map(turnPlugin)),
      skills: freeze(
        frozenSkills.map((skill) => turnSkill(state.skillOwners.get(skill) ?? '', skill)),
      ),
      // P4B owns live Plugin MCP tool construction. P1A freezes the per-turn
      // slot now so later tools use the same snapshot as prompt and skill reads.
      runtimeTools: freeze([]),
      runtimeToolBindings: freeze([]),
      hostBindings: freeze(state.hostBindings),
      hooks: freeze([...state.hooks]),
      agents: freeze(
        [...state.agents].sort((left, right) => left.scopedName.localeCompare(right.scopedName)),
      ),
    });

    return freeze({
      revision: input.revision,
      officialPackages: freeze(state.officialPackages),
      localPlugins: freeze(state.localPlugins),
      enabledPlugins: freeze(state.enabledPlugins),
      skills: frozenSkills,
      mcpServers: freeze(state.mcpServers),
      extensions: freeze(state.extensions),
      diagnostics: freeze(state.diagnostics),
      turnCapabilities,
    });
  }

  /**
   * The snapshot one session sees (two.md §12 会话 overlay): each `LOCAL_PREVIEW` package
   * replaces the effective Plugin of its name in this view only, never an official one. Only the
   * preview's Skills and MCP servers enter; their runtime tools come from the session's own MCP
   * generation, so the base runtime tools of a replaced Plugin are dropped here.
   */
  overlaySession(
    base: PluginSnapshot,
    previews: readonly SessionPreviewPackageInput[],
    revision: string,
  ): PluginSnapshot {
    const diagnostics = [...base.diagnostics];
    const official = new Set(
      base.enabledPlugins
        .filter((plugin) => plugin.source === 'OFFICIAL')
        .map((plugin) => collisionKey(plugin.name)),
    );
    const accepted = previews.filter((entry) => {
      if (!official.has(collisionKey(entry.plugin.name))) return true;
      diagnostics.push(freeze({ code: 'EXTENSION_NAME_RESERVED', pluginName: entry.plugin.name }));
      return false;
    });
    const replaced = new Set(accepted.map((entry) => collisionKey(entry.plugin.name)));
    const kept = (pluginName: string | undefined) =>
      pluginName === undefined || !replaced.has(collisionKey(pluginName));
    const replacedSources = new Map(
      base.enabledPlugins
        .filter((plugin) => replaced.has(collisionKey(plugin.name)))
        .map((plugin) => [collisionKey(plugin.name), plugin.source]),
    );
    const view = base.turnCapabilities;
    const keptSkills = view.skills.filter((skill) => kept(skill.pluginName));
    const keptLocations = new Set(keptSkills.map((skill) => skill.location));
    const skillNames = new Set(keptSkills.map((skill) => normalizedSkillKey(skill.name)));
    const enabledPlugins = base.enabledPlugins.filter((plugin) => kept(plugin.name));
    const skills: PluginSkill[] = [];
    const turnSkills = [...keptSkills];
    const servers: PluginSnapshotMcpServer[] = [];
    for (const entry of accepted) {
      const plugin = previewCapabilities(entry.plugin);
      const capabilities = acceptRuntimeCapabilities({
        plugin,
        packageContentDigest: entry.contentDigest,
        sourceKind: 'local',
        skillNames,
        diagnostics,
      });
      enabledPlugins.push(
        enabledProjection(plugin, { name: plugin.name, marketplace: LOCAL_PLUGIN_MARKETPLACE }),
      );
      skills.push(...capabilities.skills);
      turnSkills.push(...capabilities.skills.map((skill) => turnSkill(plugin.name, skill)));
      const nameSource = replacedSources.get(collisionKey(plugin.name));
      servers.push(
        ...(nameSource
          ? capabilities.mcpServers.map((server) => freeze({ ...server, nameSource }))
          : capabilities.mcpServers),
      );
    }
    const allocated = this.names.assignServers(
      servers.map((entry) => ({
        key: pluginMcpServerNameKey(entry),
        name: entry.server.name,
      })),
    );
    const previewServers = servers.flatMap((entry) => {
      const key = pluginMcpServerNameKey(entry);
      const runtimeServerName = allocated.names.get(key);
      if (runtimeServerName) return [freeze({ ...entry, runtimeServerName })];
      diagnostics.push(
        freeze({
          code: 'MCP_SERVER_NAME_INVALID',
          pluginName: entry.pluginName,
          capabilityName: entry.server.name,
        }),
      );
      return [];
    });
    const droppedTools = new Set(
      view.runtimeToolBindings
        .filter((binding) => !kept(binding.pluginName))
        .map((binding) => binding.tool),
    );
    return freeze({
      ...base,
      revision,
      enabledPlugins: freeze(enabledPlugins),
      skills: freeze([
        ...base.skills.filter((skill) => keptLocations.has(skill.skillFilePath)),
        ...skills.map((skill) => freeze(skill)),
      ]),
      mcpServers: freeze([
        ...base.mcpServers.filter((entry) => kept(entry.pluginName)),
        ...previewServers,
      ]),
      extensions: freeze(base.extensions.filter((entry) => kept(entry.pluginName))),
      diagnostics: freeze(diagnostics),
      turnCapabilities: freeze({
        ...view,
        revision,
        plugins: freeze(enabledPlugins.map(turnPlugin)),
        skills: freeze(turnSkills),
        runtimeTools: freeze(view.runtimeTools.filter((tool) => !droppedTools.has(tool))),
        runtimeToolBindings: freeze(
          view.runtimeToolBindings.filter((binding) => kept(binding.pluginName)),
        ),
        hostBindings: freeze((view.hostBindings ?? []).filter((item) => kept(item.pluginName))),
        hooks: freeze((view.hooks ?? []).filter((handler) => kept(handler.pluginName))),
        agents: freeze((view.agents ?? []).filter((agent) => kept(agent.pluginName))),
      }),
    });
  }
}

/** A preview contributes Skills and MCP servers; hooks, agents, apps and bindings stay out. */
function previewCapabilities(
  plugin: RuntimeEligibleScannedReadPluginPackage,
): RuntimeEligibleScannedReadPluginPackage {
  const { hooks, agents, hostBindings, extension, miniapp, ...rest } = plugin;
  void [hooks, agents, hostBindings, extension, miniapp];
  return { ...rest, source: 'LOCAL_PREVIEW', apps: [] };
}

function turnPlugin(
  plugin: PluginSnapshotEnabledProjection,
): DesktopTurnCapabilityView['plugins'][number] {
  return freeze({
    name: plugin.name,
    ...(plugin.version ? { version: plugin.version } : {}),
    source: turnPluginSource(plugin.source),
    marketplace: plugin.id.marketplace,
    hostCapabilities: plugin.hostCapabilities,
    ...(plugin.iconPath ? { iconUrl: localIconUrl(plugin.iconPath) } : {}),
    ...(plugin.darkIconPath ? { darkIconUrl: localIconUrl(plugin.darkIconPath) } : {}),
    ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
    ...(plugin.iconPath ? { iconPath: plugin.iconPath } : {}),
    appProviders: plugin.appProviders,
  });
}

function turnSkill(
  pluginName: string,
  skill: PluginSkill,
): DesktopTurnCapabilityView['skills'][number] {
  return freeze({
    pluginName,
    name: buildPluginSkillRuntimeName(pluginName, skill.name),
    description: skill.description,
    content: skill.content,
    location: skill.skillFilePath,
    sourceKind: 'desktop-plugin',
  });
}

export const EMPTY_PLUGIN_SNAPSHOT = new PluginSnapshotBuilder().build({
  revision: 'plugin-snapshot-0',
  officialPackages: [],
  localPackages: [],
  isLocalEnabled: () => true,
  reservations: { skillNames: [], mcpServerNames: [], toolNames: [] },
});

export function withPluginMcpRuntime(
  snapshot: PluginSnapshot,
  runtimeTools: DesktopTurnCapabilityView['runtimeTools'],
  runtimeToolBindings: readonly DesktopTurnRuntimeToolBinding[],
  diagnostics: readonly PluginSnapshotDiagnostic[],
): PluginSnapshot {
  return freeze({
    ...snapshot,
    diagnostics: freeze([...snapshot.diagnostics, ...diagnostics]),
    turnCapabilities: freeze({
      ...snapshot.turnCapabilities,
      runtimeTools: freeze([...runtimeTools]),
      runtimeToolBindings: freeze([...runtimeToolBindings]),
    }),
  });
}

export function withPluginSnapshotRevision(
  snapshot: PluginSnapshot,
  revision: string,
): PluginSnapshot {
  return freeze({
    ...snapshot,
    revision,
    turnCapabilities: freeze({ ...snapshot.turnCapabilities, revision }),
  });
}

function createSnapshotBuildState(reservations: PluginCapabilityReservations): SnapshotBuildState {
  return {
    diagnostics: [],
    officialPackages: [],
    localPlugins: [],
    enabledPlugins: [],
    skills: [],
    skillOwners: new Map(),
    mcpServers: [],
    hooks: [],
    extensions: [],
    hostBindings: [],
    agents: [],
    pluginNames: new Set(),
    skillNames: new Set(reservations.skillNames.map(normalizedSkillKey)),
    nameOwners: new Map(),
  };
}

/** True when the Host is a parsable release older than the package's `engines.mcode`. */
export function withholdsMiniAppForHost(
  plugin: Pick<RuntimeEligibleScannedReadPluginPackage, 'miniapp'>,
  hostVersion: string | undefined,
): boolean {
  return hostWithholdsMiniApp(hostVersion, plugin.miniapp?.engines?.mcode);
}

/**
 * Withholds the Mini App and the MCP servers it would have served when the Host is too old.
 * The package stays installed and listed; the diagnostic is the only trace.
 */
/**
 * Applies host platform support gates and replaces OFFICIAL Host Capability Skills
 * (browser.use@1, computer.use@1) with the Host's built-in Skill assets. Missing
 * built-in assets fail closed by withholding the Skill and its Host Binding.
 */
function prepareOfficialHostCapabilities(
  plugin: RuntimeEligibleScannedReadPluginPackage,
  options: PluginSnapshotBuilderOptions,
  diagnostics: PluginSnapshotDiagnostic[],
): RuntimeEligibleScannedReadPluginPackage {
  const gated =
    options.computerUseSupported === false ? withholdOfficialComputerUse(plugin) : plugin;
  return overrideOfficialHostSkills(gated, options, diagnostics);
}

function isComputerUseV1Binding(
  binding: NonNullable<ReadPluginPackage['hostBindings']>[number],
): boolean {
  return isComputerUseHostCapability(binding.hostCapability);
}

function withholdOfficialComputerUse(
  plugin: RuntimeEligibleScannedReadPluginPackage,
): RuntimeEligibleScannedReadPluginPackage {
  const cuBindings = (plugin.hostBindings ?? []).filter(isComputerUseV1Binding);
  const withheldSkills = new Set(cuBindings.flatMap((binding) => binding.requiredSkills));
  return {
    ...plugin,
    ...(plugin.hostCapabilities
      ? {
          hostCapabilities: plugin.hostCapabilities.filter(
            (capability) => capability !== 'computer-use',
          ),
        }
      : {}),
    ...(plugin.hostBindings
      ? {
          hostBindings: plugin.hostBindings.filter((binding) => !isComputerUseV1Binding(binding)),
        }
      : {}),
    skills: plugin.skills.filter((skill) => !withheldSkills.has(skill.name)),
  };
}

function overrideOfficialHostSkills(
  plugin: RuntimeEligibleScannedReadPluginPackage,
  options: PluginSnapshotBuilderOptions,
  diagnostics: PluginSnapshotDiagnostic[],
): RuntimeEligibleScannedReadPluginPackage {
  const bindings = (plugin.hostBindings ?? []).filter((binding) =>
    isBuiltinOwnedOfficialHostBinding(plugin.name, binding.hostCapability),
  );
  if (bindings.length === 0) return plugin;
  const resolver = options.resolveBuiltinHostSkill ?? defaultBuiltinHostSkillResolver;
  const capabilityBySkill = new Map<string, (typeof bindings)[number]['hostCapability']>();
  for (const binding of bindings) {
    for (const required of binding.requiredSkills) {
      if (!capabilityBySkill.has(required)) capabilityBySkill.set(required, binding.hostCapability);
    }
  }
  const skills = plugin.skills.flatMap((skill) => {
    const capability = capabilityBySkill.get(skill.name);
    if (!capability) return [skill];
    const override = resolver(capability, skill.name, plugin.name);
    if (!override) {
      diagnostics.push(
        freeze({
          code: 'BUILTIN_HOST_SKILL_UNAVAILABLE',
          pluginName: plugin.name,
          capabilityName: skill.name,
        }),
      );
      return [];
    }
    return [
      {
        ...skill,
        description: override.description,
        content: override.content,
        skillFilePath: override.location,
      },
    ];
  });
  return { ...plugin, skills };
}

function gateMiniAppEngines(
  plugin: RuntimeEligibleScannedReadPluginPackage,
  options: PluginSnapshotBuilderOptions,
  diagnostics: PluginSnapshotDiagnostic[],
): RuntimeEligibleScannedReadPluginPackage {
  if (!withholdsMiniAppForHost(plugin, options.hostVersion)) return plugin;
  diagnostics.push(freeze({ code: 'MINIAPP_HOST_TOO_OLD', pluginName: plugin.name }));
  const managed = new Set(plugin.miniapp?.mcpEndpoints.map(({ server }) => server));
  const { miniapp, ...rest } = plugin;
  void miniapp;
  return { ...rest, mcpServers: rest.mcpServers.filter(({ name }) => !managed.has(name)) };
}

function appendOfficialPackages(
  packages: readonly OfficialSnapshotPackageInput[],
  state: SnapshotBuildState,
  options: PluginSnapshotBuilderOptions,
): void {
  const sorted = [...packages].sort(
    (left, right) =>
      collisionKey(left.plugin.name).localeCompare(collisionKey(right.plugin.name)) ||
      left.contentDigest.localeCompare(right.contentDigest),
  );
  for (const entry of sorted) {
    if (options.forbiddenPluginNames?.has(normalizePluginName(entry.plugin.name))) {
      state.diagnostics.push({ code: 'FORBIDDEN_BY_CONFIG', pluginName: entry.plugin.name });
      continue;
    }
    const plugin = prepareOfficialHostCapabilities(
      gateMiniAppEngines(entry.plugin, options, state.diagnostics),
      options,
      state.diagnostics,
    );
    const accepted = acceptPackageCapabilities({
      plugin,
      packageContentDigest: entry.contentDigest,
      sourceKind: 'official',
      ...capabilityCollisionState(state),
    });
    if (!accepted) continue;
    const id = { name: plugin.name, marketplace: OFFICIAL_PLUGIN_MARKETPLACE };
    state.nameOwners.set(collisionKey(plugin.name), id);
    state.officialPackages.push(
      freeze({
        name: plugin.name,
        ...(plugin.version ? { version: plugin.version } : {}),
        rootPath: plugin.rootPath,
        contentDigest: entry.contentDigest,
        ...(plugin.miniapp ? { plugin } : {}),
      }),
    );
    state.enabledPlugins.push(enabledProjection(plugin, id));
    appendRuntimeCapabilities(plugin, accepted, state);
    state.agents.push(...accepted.agents);
  }
}

interface LocalCandidate {
  readonly entry: LocalSnapshotPackageInput;
  readonly id: PluginId;
  readonly ownership: InstalledPluginOwnership;
  readonly enabled: boolean;
}

/**
 * Identity and runtime name are separate: every installed PluginId stays in the
 * local projection, while at most one enabled Plugin per manifest name is
 * effective. Official packages claim names first; local Plugins claim in
 * PluginId order. A disabled or unavailable Plugin never claims a name.
 */
function appendLocalPackages(
  input: BuildPluginSnapshotInput,
  state: SnapshotBuildState,
  options: PluginSnapshotBuilderOptions,
): void {
  const candidates = localCandidates(input, state);
  for (const candidate of candidates) {
    if (
      !candidate.enabled ||
      candidate.entry.unavailableReason ||
      isLocalPluginForbidden(candidate.entry.plugin.name, options)
    )
      continue;
    const key = collisionKey(candidate.entry.plugin.name);
    if (!state.nameOwners.has(key)) state.nameOwners.set(key, candidate.id);
  }
  for (const candidate of candidates) appendLocalPlugin(candidate, state, options);
}

function localCandidates(input: BuildPluginSnapshotInput, state: SnapshotBuildState) {
  const ordered = [...input.localPackages]
    .map((entry) => ({
      entry,
      id: entry.id ?? { name: entry.plugin.name, marketplace: LOCAL_PLUGIN_MARKETPLACE },
    }))
    .sort(
      (left, right) =>
        compareText(pluginIdKey(left.id), pluginIdKey(right.id)) ||
        normalizedPath(left.entry.plugin.rootPath).localeCompare(
          normalizedPath(right.entry.plugin.rootPath),
        ),
    );
  const seenIds = new Set<string>();
  const candidates: LocalCandidate[] = [];
  for (const { entry, id } of ordered) {
    const { plugin } = entry;
    if (seenIds.has(pluginIdKey(id))) {
      // Two roots with one identity: the first in path order is the installed copy.
      state.diagnostics.push(freeze({ code: 'LOCAL_PLUGIN_ID_CONFLICT', pluginName: plugin.name }));
      continue;
    }
    seenIds.add(pluginIdKey(id));
    if (entry.unavailableReason) pushReaderDiagnostics(plugin, state.diagnostics);
    else if (!acceptLocalPackage(plugin, state.diagnostics)) continue;
    candidates.push({
      entry,
      id,
      ownership: entry.ownership ?? 'owned',
      enabled: input.isLocalEnabled(plugin.rootPath),
    });
  }
  return candidates;
}

function acceptLocalPackage(
  plugin: RuntimeEligibleScannedReadPluginPackage,
  diagnostics: PluginSnapshotDiagnostic[],
): boolean {
  pushReaderDiagnostics(plugin, diagnostics);
  if (!isDetailPathSegment(plugin.name)) {
    diagnostics.push(freeze({ code: 'PLUGIN_NAME_INVALID', pluginName: plugin.name }));
    return false;
  }
  if (!hasSupportedCapability(plugin)) {
    diagnostics.push(
      freeze({ code: 'LOCAL_PLUGIN_NO_SUPPORTED_CAPABILITY', pluginName: plugin.name }),
    );
    return false;
  }
  return true;
}

/** Local (non-official) plugins are also forbidden while only official plugins may load. */
function isLocalPluginForbidden(name: string, options: PluginSnapshotBuilderOptions): boolean {
  return (
    options.onlyOfficialPlugins === true ||
    (options.forbiddenPluginNames?.has(normalizePluginName(name)) ?? false)
  );
}

function appendLocalPlugin(
  candidate: LocalCandidate,
  state: SnapshotBuildState,
  options: PluginSnapshotBuilderOptions,
): void {
  const { entry, id } = candidate;
  if (isLocalPluginForbidden(entry.plugin.name, options)) {
    state.localPlugins.push(
      freeze({
        ...localProjection(candidate, entry.plugin, undefined),
        unavailableReason: 'FORBIDDEN_BY_CONFIG',
      }),
    );
    state.diagnostics.push({ code: 'FORBIDDEN_BY_CONFIG', pluginName: entry.plugin.name });
    return;
  }
  // A package whose only capability is a withheld Mini App stays visible and uninstallable:
  // `localCandidates` admits it on the authored package, and only the served one is gated.
  const plugin = gateMiniAppEngines(entry.plugin, options, state.diagnostics);
  const owner = state.nameOwners.get(collisionKey(plugin.name));
  const effective = owner !== undefined && samePluginId(owner, id);
  state.localPlugins.push(localProjection(candidate, plugin, effective ? undefined : owner));
  if (!effective) {
    if (candidate.enabled && !entry.unavailableReason) {
      state.diagnostics.push(
        freeze({ code: 'LOCAL_PLUGIN_NAME_CONFLICT', pluginName: plugin.name }),
      );
    }
    return;
  }
  state.pluginNames.add(collisionKey(plugin.name));
  const accepted = acceptRuntimeCapabilities({
    plugin,
    packageContentDigest: entry.contentDigest,
    sourceKind: 'local',
    pluginId: id,
    skillNames: state.skillNames,
    diagnostics: state.diagnostics,
  });
  state.enabledPlugins.push(enabledProjection(plugin, id));
  appendRuntimeCapabilities(plugin, accepted, state);
  state.agents.push(...accepted.agents);
}

function appendRuntimeCapabilities(
  plugin: ReadPluginPackage,
  accepted: AcceptedRuntimeCapabilities,
  state: SnapshotBuildState,
): void {
  state.skills.push(...accepted.skills);
  for (const skill of accepted.skills) state.skillOwners.set(skill, plugin.name);
  state.mcpServers.push(...accepted.mcpServers);
  state.hooks.push(...accepted.hooks);
  state.extensions.push(...accepted.extensions);
  state.hostBindings.push(...accepted.hostBindings);
}

/** The local Plugin whose capabilities the snapshot loads for its manifest name. */
export function isEffectiveLocalPlugin(plugin: PluginSnapshotLocalProjection): boolean {
  return plugin.enabled && plugin.nameOwner === undefined && plugin.unavailableReason === undefined;
}

function localProjection(
  candidate: LocalCandidate,
  plugin: RuntimeEligibleScannedReadPluginPackage,
  nameOwner: PluginId | undefined,
): PluginSnapshotLocalProjection {
  const { plugin: authoredPlugin, contentDigest, unavailableReason } = candidate.entry;
  return freeze({
    id: freeze({ ...candidate.id }),
    ownership: candidate.ownership,
    name: plugin.name,
    ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
    ...(plugin.version ? { version: plugin.version } : {}),
    ...(plugin.description ? { description: plugin.description } : {}),
    ...(plugin.author ? { author: plugin.author } : {}),
    ...(plugin.iconPath ? { iconPath: plugin.iconPath } : {}),
    ...(plugin.darkIconPath ? { darkIconPath: plugin.darkIconPath } : {}),
    rootPath: plugin.rootPath,
    contentDigest,
    source: plugin.source,
    enabled: candidate.enabled,
    ...(nameOwner ? { nameOwner: freeze({ ...nameOwner }) } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
    plugin,
    ...(authoredPlugin === plugin ? {} : { authoredPlugin }),
  });
}

function capabilityCollisionState(state: SnapshotBuildState) {
  return {
    pluginNames: state.pluginNames,
    skillNames: state.skillNames,
    diagnostics: state.diagnostics,
  };
}

interface PackageCapabilityAcceptanceInput {
  plugin: ReadPluginPackage;
  packageContentDigest: string;
  sourceKind: 'official' | 'local';
  /** Identity of a LOCAL Plugin; its Agents carry the marketplace segment. */
  pluginId?: PluginId;
  pluginNames: Set<string>;
  skillNames: Set<string>;
  diagnostics: PluginSnapshotDiagnostic[];
}

type RuntimeCapabilityInput = Omit<PackageCapabilityAcceptanceInput, 'pluginNames'>;

interface AcceptedRuntimeCapabilities {
  skills: PluginSkill[];
  mcpServers: PluginSnapshotMcpServer[];
  hooks: NonNullable<ReadPluginPackage['hooks']>[number][];
  extensions: PluginSnapshotExtension[];
  hostBindings: DesktopTurnHostBinding[];
  agents: DesktopTurnPluginAgent[];
}

function acceptPackageCapabilities(
  input: PackageCapabilityAcceptanceInput,
): AcceptedRuntimeCapabilities | undefined {
  pushReaderDiagnostics(input.plugin, input.diagnostics);
  if (!acceptPluginName(input)) return undefined;
  input.pluginNames.add(collisionKey(input.plugin.name));
  return acceptRuntimeCapabilities(input);
}

function pushReaderDiagnostics(
  plugin: ReadPluginPackage,
  diagnostics: PluginSnapshotDiagnostic[],
): void {
  for (const diagnostic of plugin.diagnostics) {
    diagnostics.push(
      freeze({
        code: diagnostic.code,
        pluginName: plugin.name,
        ...(diagnostic.name ? { capabilityName: diagnostic.name } : {}),
        ...(diagnostic.fix ? { fix: diagnostic.fix } : {}),
      }),
    );
  }
}

function acceptRuntimeCapabilities(input: RuntimeCapabilityInput): AcceptedRuntimeCapabilities {
  const skills = acceptPackageSkills(input);
  return {
    skills,
    mcpServers: acceptPackageServers(input),
    hooks: [...(input.plugin.hooks ?? [])],
    extensions: acceptPackageExtension(input),
    hostBindings: acceptHostBindings(input, skills),
    agents: (input.plugin.agents ?? []).map((agent) => turnPluginAgent(input, agent)),
  };
}

function turnPluginAgent(
  input: RuntimeCapabilityInput,
  agent: PluginAgent,
): DesktopTurnPluginAgent {
  const { plugin, pluginId } = input;
  const icon = optionalPluginIcon(plugin);
  return freeze({
    scopedName: agent.scopedName,
    pluginName: plugin.name,
    ...(pluginId ? { pluginMarketplace: pluginId.marketplace } : {}),
    agentName: agent.name,
    sourceFormat:
      agent.sourceFormat === 'MINIMAX' ? 'minimax' : '\u0063\u006c\u0061\u0075\u0064\u0065',
    origin: input.sourceKind,
    packageDigest: input.packageContentDigest,
    pluginRoot: plugin.rootPath,
    description: agent.description,
    ...(agent.displayName ? { displayName: agent.displayName } : {}),
    ...(icon.iconUrl ? { pluginIconUrl: icon.iconUrl } : {}),
    ...(icon.darkIconUrl ? { pluginDarkIconUrl: icon.darkIconUrl } : {}),
    systemPrompt: agent.systemPrompt,
    ...turnPluginAgentModelConfig(agent),
    ...turnPluginAgentSelectors(agent),
    declaredMcpServers: freeze(plugin.mcpServers.map((server) => server.name)),
  } satisfies DesktopTurnPluginAgent);
}

function turnPluginAgentModelConfig(
  agent: PluginAgent,
): Pick<
  DesktopTurnPluginAgent,
  'model' | 'effort' | 'modelMode' | 'contextWindow' | 'maxOutputTokens'
> {
  return {
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.effort ? { effort: agent.effort } : {}),
    ...(agent.modelMode ? { modelMode: agent.modelMode } : {}),
    ...(agent.contextWindow === undefined ? {} : { contextWindow: agent.contextWindow }),
    ...(agent.maxOutputTokens === undefined ? {} : { maxOutputTokens: agent.maxOutputTokens }),
  };
}

function turnPluginAgentSelectors(
  agent: PluginAgent,
): Pick<
  DesktopTurnPluginAgent,
  'tools' | 'disallowedTools' | 'mcpServers' | 'skills' | 'extensionSkills'
> {
  return {
    ...(agent.tools === undefined ? {} : { tools: agent.tools }),
    ...(agent.disallowedTools === undefined ? {} : { disallowedTools: agent.disallowedTools }),
    ...(agent.mcpServers === undefined ? {} : { mcpServers: agent.mcpServers }),
    ...(agent.skills === undefined ? {} : { skills: agent.skills }),
    ...(agent.extensionSkills === undefined ? {} : { extensionSkills: agent.extensionSkills }),
  };
}

function acceptHostBindings(
  input: RuntimeCapabilityInput,
  acceptedSkills: readonly PluginSkill[],
): DesktopTurnHostBinding[] {
  const hostBindings = input.plugin.hostBindings ?? [];
  if (hostBindings.length === 0) return [];
  const skillNames = new Set(acceptedSkills.map((skill) => skill.name));
  return hostBindings.flatMap((binding) => {
    if (binding.requiredSkills.some((name) => !skillNames.has(name))) {
      input.diagnostics.push(
        freeze({
          code: 'HOST_BINDING_SKILL_UNAVAILABLE',
          pluginName: input.plugin.name,
          capabilityName: binding.bindingId,
        }),
      );
      return [];
    }
    return [
      freeze({
        pluginName: input.plugin.name,
        packageDigest: input.packageContentDigest,
        bindingId: binding.bindingId,
        logicalToolName: binding.logicalToolName,
        hostCapability: freeze({ ...binding.hostCapability }),
        toolRef: `plugin:${input.plugin.name}:${binding.bindingId}`,
        requiredSkillRuntimeNames: freeze(
          binding.requiredSkills.map((name) =>
            buildPluginSkillRuntimeName(input.plugin.name, name),
          ),
        ),
        allowedSurfaces: freeze([...binding.allowedSurfaces]),
      }),
    ];
  });
}

function acceptPluginName(input: PackageCapabilityAcceptanceInput): boolean {
  const { plugin } = input;
  if (!isDetailPathSegment(plugin.name)) {
    input.diagnostics.push(freeze({ code: 'PLUGIN_NAME_INVALID', pluginName: plugin.name }));
    return false;
  }
  if (!input.pluginNames.has(collisionKey(plugin.name))) return true;
  input.diagnostics.push(
    freeze({
      code: conflictCode(input.sourceKind, 'PLUGIN'),
      pluginName: plugin.name,
    }),
  );
  return false;
}

function acceptPackageSkills(input: RuntimeCapabilityInput): PluginSkill[] {
  const accepted: PluginSkill[] = [];
  const packageSkillKeys = new Set<string>();
  for (const skill of input.plugin.skills) {
    const key = normalizedSkillKey(buildPluginSkillRuntimeName(input.plugin.name, skill.name));
    if (input.skillNames.has(key) || packageSkillKeys.has(key)) {
      input.diagnostics.push(
        freeze({
          code: conflictCode(input.sourceKind, 'SKILL'),
          pluginName: input.plugin.name,
          capabilityName: skill.name,
        }),
      );
      continue;
    }
    packageSkillKeys.add(key);
    accepted.push(skill);
  }
  for (const key of packageSkillKeys) input.skillNames.add(key);
  return accepted;
}

function acceptPackageExtension(input: RuntimeCapabilityInput): PluginSnapshotExtension[] {
  const { plugin } = input;
  if (!plugin.extension) return [];
  return [
    freeze({
      pluginName: plugin.name,
      source: plugin.source,
      modulePath: plugin.extension.modulePath,
      rootPath: plugin.rootPath,
      packageContentDigest: input.packageContentDigest,
    }),
  ];
}

function acceptPackageServers(input: RuntimeCapabilityInput): PluginSnapshotMcpServer[] {
  const pluginId: PluginId =
    input.sourceKind === 'official'
      ? { name: input.plugin.name, marketplace: OFFICIAL_PLUGIN_MARKETPLACE }
      : (input.pluginId ?? { name: input.plugin.name, marketplace: LOCAL_PLUGIN_MARKETPLACE });
  return input.plugin.mcpServers.map((server) =>
    freeze({
      pluginName: input.plugin.name,
      pluginId: freeze({ ...pluginId }),
      ...(input.plugin.displayName ? { pluginDisplayName: input.plugin.displayName } : {}),
      source: input.plugin.source,
      packageContentDigest: input.packageContentDigest,
      server,
    }),
  );
}

function conflictCode(sourceKind: 'official' | 'local', capability: 'PLUGIN' | 'SKILL'): string {
  return `${sourceKind === 'local' ? 'LOCAL' : 'OFFICIAL'}_${capability}_NAME_CONFLICT`;
}

function turnPluginSource(source: ReadPluginPackage['source']): 'official' | 'local' {
  return source === 'OFFICIAL' ? 'official' : 'local';
}

function enabledProjection(
  plugin: ReadPluginPackage,
  id: PluginId,
): PluginSnapshotEnabledProjection {
  return freeze({
    id: freeze({ ...id }),
    name: plugin.name,
    ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
    ...(plugin.version ? { version: plugin.version } : {}),
    ...(plugin.iconPath ? { iconPath: plugin.iconPath } : {}),
    ...(plugin.darkIconPath ? { darkIconPath: plugin.darkIconPath } : {}),
    source: plugin.source,
    hostCapabilities:
      plugin.source === 'OFFICIAL' ? freeze([...(plugin.hostCapabilities ?? [])]) : freeze([]),
    ...(plugin.harness
      ? { externalHarness: { manifest: plugin.harness, root: plugin.rootPath } }
      : {}),
    appProviders: freeze([...new Set(plugin.apps.map((app) => app.provider))]),
  });
}

function localIconUrl(iconPath: string): string {
  if (iconPath.startsWith('minimax-builtin://')) return iconPath;
  return `/mavis/api/file/preview?path=${encodeURIComponent(iconPath)}`;
}

function collisionKey(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US').slice(0, 128);
}

function normalizedSkillKey(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

/** Code-unit order: deterministic across locales, like Codex's PluginId sort. */
function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function normalizedPath(value: string): string {
  return path.normalize(value).normalize('NFC').toLocaleLowerCase('en-US');
}

function isDetailPathSegment(value: string): boolean {
  const name = value.trim();
  return (
    name.length > 0 &&
    name.length <= 128 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

function freeze<T extends object>(value: T): Readonly<T> {
  return Object.freeze(value);
}
