import type {
  MiniAppAgentCapability,
  MiniAppDesktopWidget,
  MiniAppFileHandler,
} from '@mavis/shared/miniapp-surface';

import {
  MINIAPP_AGENT_DEFAULT_CONCURRENCY,
  type MiniAppToolPolicy,
} from '../../../../miniapp/index.js';

import { PluginSystemError } from '../../../errors.js';
import type {
  MiniAppSurfaceWindow,
  RuntimeEligibleScannedReadPluginPackage,
} from '../../package/types.js';
import { isEffectiveLocalPlugin, type PluginSnapshot } from '../snapshot-builder.js';

/** Candidate projection consumed by PluginSystem's publication participant. */
export interface PluginMiniAppCandidate {
  readonly pluginId: string;
  readonly packageRoot: string;
  readonly packageDigest: string;
  readonly clientDigest: string;
  readonly surfacePath: string;
  /** Manifest-declared window whitelist; absent means Host defaults apply on detach. */
  readonly surfaceWindow?: MiniAppSurfaceWindow;
  readonly lifecycle: 'on-demand';
  readonly nodeDigest: string;
  readonly nodeEntry: string;
  readonly mcpEndpoints: readonly { readonly id: string; readonly path: string }[];
  readonly hostConnectorPolicy:
    | { readonly kind: 'deny-all' }
    | { readonly kind: 'allowlist'; readonly providers: readonly string[] };
  readonly agentPolicy?:
    | { readonly kind: 'deny-all' }
    | {
        readonly kind: 'allowlist';
        readonly capabilities: readonly MiniAppAgentCapability[];
        readonly maxConcurrent: number;
      };
  readonly toolPolicy?: MiniAppToolPolicy;
}

export interface PluginMiniAppPublishedView {
  readonly pluginId: string;
  readonly miniAppGeneration: string;
  readonly packageRoot: string;
  readonly packageDigest: string;
  readonly clientDigest: string;
  readonly surfacePath: string;
  readonly nodeDigest: string;
  readonly processGeneration?: string;
  readonly lifecycle: 'on-demand';
  readonly origin?: string;
}

export interface MiniAppDefinition {
  readonly widget?: MiniAppDesktopWidget;
  readonly source: 'official' | 'local';
  readonly displayName?: string;
  readonly description?: string;
  readonly iconPath?: string;
  readonly iconUrl?: string;
  /** Package version from the manifest; absent for packages that declare none. */
  readonly version?: string;
  /** Manifest `fileHandlers`; definition-level like `displayName`, never part of the candidate. */
  readonly fileHandlers?: readonly MiniAppFileHandler[];
  readonly candidate: PluginMiniAppCandidate;
}

/** Host-facing name retained for the workspace publication interface. */
export type AcceptedMiniApp = MiniAppDefinition;

export function sameMiniAppCandidate(
  left: PluginMiniAppCandidate,
  right: PluginMiniAppCandidate,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** A cold projection has no process identity or Host-private runtime credential. */
export function isColdMiniAppTarget(
  target: PluginMiniAppPublishedView,
  loopbackToken: string | undefined,
): boolean {
  return (
    target.origin === undefined &&
    target.processGeneration === undefined &&
    loopbackToken === undefined
  );
}

/** A published definition is running only while the exact process generation remains current. */
export function sameRunningGeneration(
  current: PluginMiniAppPublishedView | undefined,
  accepted: PluginMiniAppPublishedView,
): boolean {
  return Boolean(
    current?.processGeneration &&
    accepted.processGeneration &&
    current.pluginId === accepted.pluginId &&
    current.miniAppGeneration === accepted.miniAppGeneration &&
    current.processGeneration === accepted.processGeneration,
  );
}

/** Enabled and valid authored definitions, independent from Host runtime acceptance. */
export function listEnabledMiniAppDefinitions(
  snapshot: PluginSnapshot,
): readonly MiniAppDefinition[] {
  const packages = [
    ...snapshot.officialPackages.flatMap(({ plugin }) => (plugin?.miniapp ? [plugin] : [])),
    ...snapshot.localPlugins
      .filter(
        (projection) =>
          isEffectiveLocalPlugin(projection) && projection.plugin.miniapp !== undefined,
      )
      .map(({ plugin }) => plugin),
  ];
  return packages
    .map<MiniAppDefinition>((plugin) => ({
      source: plugin.source === 'OFFICIAL' ? 'official' : 'local',
      ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
      ...(plugin.description ? { description: plugin.description } : {}),
      ...(plugin.iconPath ? { iconPath: plugin.iconPath } : {}),
      ...(plugin.miniapp?.surface.widget ? { widget: plugin.miniapp.surface.widget } : {}),
      ...(plugin.version ? { version: plugin.version } : {}),
      ...(plugin.miniapp?.fileHandlers?.length
        ? { fileHandlers: plugin.miniapp.fileHandlers }
        : {}),
      candidate: miniAppCandidateFromPackage({ plugin }),
    }))
    .sort((left, right) => left.candidate.pluginId.localeCompare(right.candidate.pluginId));
}

/** Runtime-only projection after a publication snapshot has been admission-filtered. */
export function listAcceptedMiniApps(snapshot: PluginSnapshot): readonly MiniAppDefinition[] {
  return listEnabledMiniAppDefinitions(snapshot);
}

export function miniAppCandidateFromPackage(packageEntry: {
  readonly plugin: RuntimeEligibleScannedReadPluginPackage;
}): PluginMiniAppCandidate {
  const miniapp = packageEntry.plugin.miniapp;
  if (!miniapp) throw candidateError('MINIAPP_CONTRIBUTION_MISSING');
  return {
    pluginId: packageEntry.plugin.name,
    packageRoot: packageEntry.plugin.rootPath,
    // Runtime identity follows the authored MiniApp payload. Ordinary Skill,
    // App, and non-managed MCP changes must not force a service replacement.
    packageDigest: miniapp.contentDigest,
    clientDigest: miniapp.clientDigest,
    surfacePath: miniapp.surface.path,
    ...(miniapp.surface.window ? { surfaceWindow: miniapp.surface.window } : {}),
    lifecycle: miniapp.runtime.lifecycle,
    nodeDigest: miniapp.nodeDigest,
    nodeEntry: miniapp.runtime.entry,
    mcpEndpoints: miniapp.mcpEndpoints.map(({ server, path }) => ({ id: server, path })),
    hostConnectorPolicy: miniapp.hostConnectorAccess?.providers.length
      ? { kind: 'allowlist', providers: [...miniapp.hostConnectorAccess.providers] }
      : { kind: 'deny-all' },
    agentPolicy: miniapp.agentAccess?.length
      ? {
          kind: 'allowlist',
          capabilities: [...miniapp.agentAccess],
          maxConcurrent: miniapp.agentConcurrency ?? MINIAPP_AGENT_DEFAULT_CONCURRENCY,
        }
      : { kind: 'deny-all' },
    toolPolicy: miniapp.toolAccess?.length
      ? { kind: 'allowlist', capabilities: [...miniapp.toolAccess] }
      : { kind: 'deny-all' },
  };
}

function candidateError(code: string): PluginSystemError {
  return new PluginSystemError(code, 'Mini App publication preparation failed');
}
