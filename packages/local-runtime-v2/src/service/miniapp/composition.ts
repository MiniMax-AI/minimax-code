import { join } from 'node:path';

import type { AppDb } from '../../infra/db/client.js';
import type { HostProcessConnectorGateway } from '../host-connector-system/index.js';
import type { MiniAppAgentGateway } from './agent/contracts.js';
import type {
  MiniAppCandidate,
  MiniAppMcpToolSource,
  MiniAppSupervisor,
  MiniAppToolApprovals,
  MiniAppToolGateway,
  MiniAppToolPermissions,
} from './contracts.js';
import {
  createMiniAppGrantWaits,
  type MiniAppGrants,
  type MiniAppGrantWaits,
} from './grant/index.js';
import {
  createMiniAppHostRequestActivityTracker,
  createMiniAppMemoryCoordinator,
} from './memory/index.js';
import type {
  MiniAppHostRequestActivityTracker,
  MiniAppMemoryCoordinator,
  MiniAppSurfaceSleeper,
} from './memory/index.js';
import { createMiniAppToolGateway } from './tool-gateway.js';
import {
  initializeMiniAppSupervisor,
  type InitializeMiniAppSupervisorOptions,
} from './initialize.js';

export type RuntimeMiniAppOptions = Omit<
  InitializeMiniAppSupervisorOptions,
  | 'db'
  | 'connectorGateway'
  | 'toolGateway'
  | 'agentGateway'
  | 'grants'
  | 'grantWaits'
  | 'hostRequestActivity'
  | 'logger'
  | 'verifyCandidate'
  | 'materializePackage'
  | 'resolvePluginDataDir'
  | 'nowMs'
>;

export interface RuntimeMiniAppServices {
  readonly miniApp?: MiniAppSupervisor;
  /** `context.tool` and the page's `tool.request`; present with the Supervisor. */
  readonly miniAppTools?: MiniAppToolGateway;
  /** Decides which backends and pages sleep (分档 LRU); present with the Supervisor. */
  readonly miniAppMemory?: MiniAppMemoryCoordinator;
  /**
   * Where calls needing a grant the user has not chosen yet wait; fed the open pages through the
   * attention snapshot. Present with the Supervisor.
   */
  readonly miniAppGrantWaits?: MiniAppGrantWaits;
}

/** Host ports `context.tool` reaches; each absent one narrows what Mini Apps can do. */
export interface MiniAppToolHostPorts {
  /** User `mcp.json` and Host built-in MCP servers. */
  readonly localMcp?: MiniAppMcpToolSource;
  /** Absent: every call counts as `ask`. */
  readonly permissions?: MiniAppToolPermissions;
  /** Absent: an `ask` fails with `TOOL_APPROVAL_REQUIRED`. */
  readonly approvals?: MiniAppToolApprovals;
}

export interface RuntimeMiniAppServiceOptions {
  readonly miniApp?: RuntimeMiniAppOptions;
}

/**
 * Only the Electron Runtime hosts the Mini App Launchpad; `createMiniAppLaunchpadService` and the
 * reconcile bridge must agree. The Mini App runtime itself is gated separately by `resolveRuntimeMiniAppOptions` below.
 */
export function ownsMiniAppLaunchpad(runtimeOwnerKind: string | undefined): boolean {
  return runtimeOwnerKind === 'electron';
}

export function resolveRuntimeMiniAppOptions(
  input: RuntimeMiniAppServiceOptions & { readonly runtimeOwnerKind?: string },
): RuntimeMiniAppOptions | undefined {
  if (input.runtimeOwnerKind !== undefined && input.runtimeOwnerKind !== 'electron') {
    return undefined;
  }
  if (input.miniApp) return input.miniApp;
  return input.runtimeOwnerKind === 'electron' ? {} : undefined;
}

export function createDeferredRuntimeOwnersLifecycle(): {
  readonly ready: () => Promise<void>;
  readonly close: () => Promise<void>;
  bind(lifecycle: {
    readonly ready: () => Promise<void>;
    readonly close: () => Promise<void>;
  }): void;
} {
  let lifecycle:
    | { readonly ready: () => Promise<void>; readonly close: () => Promise<void> }
    | undefined;
  const requireLifecycle = () => {
    if (!lifecycle) throw new Error('Runtime owner lifecycle is not bound');
    return lifecycle;
  };
  return {
    ready: () => requireLifecycle().ready(),
    close: () => requireLifecycle().close(),
    bind(next) {
      if (lifecycle) throw new Error('Runtime owner lifecycle is already bound');
      lifecycle = next;
    },
  };
}

/** Settles the Mini App creation a Session builds; see `createMiniAppCreationReconcileBridge`. */
type MiniAppCreationReconcile = (sessionId: string) => Promise<void>;

/**
 * Lets the Turn lifecycle observer, built before the Launchpad, settle a
 * Session's creation once the Launchpad exists. Like the owner lifecycle
 * above it fails closed: invoking before `bind` throws, and the observer
 * treats that like any other reconcile failure.
 */
export function createMiniAppCreationReconcileBridge(): {
  readonly invoke: MiniAppCreationReconcile;
  bind(target: MiniAppCreationReconcile): void;
} {
  let target: MiniAppCreationReconcile | undefined;
  return {
    invoke: async (sessionId) => {
      if (!target) throw new Error('Mini App creation reconcile is not bound');
      await target(sessionId);
    },
    bind(next) {
      if (target) throw new Error('Mini App creation reconcile is already bound');
      target = next;
    },
  };
}

/** Narrow Plugin publication capability consumed only by MiniApp Host composition. */
export interface MiniAppPluginPublicationCapability {
  readonly hostConnectorGateway: HostProcessConnectorGateway;
  /** The user's Mini App grants, judged by the gateways at every call. */
  readonly miniAppGrants: MiniAppGrants;
  /** Every Plugin's published MCP tools, reachable through `context.tool`. */
  readonly miniAppPluginMcp: MiniAppMcpToolSource;
  attachMiniAppPublication(input: {
    readonly supervisor: MiniAppSupervisor;
    readonly onRuntimeExit?: MiniAppSupervisor['onRuntimeExit'];
  }): void;
  /** Admission for starts, and holds and attention for a turn's @ mentions. */
  bindMiniAppMemory(coordinator: MiniAppMemoryCoordinator): void;
  /** The stop path a sleeping backend takes (explicit-start fence, managed MCP tools dropped). */
  stopMiniApp(input: {
    readonly pluginId: string;
    readonly signal?: AbortSignal;
    readonly expectedProcessGeneration?: string;
  }): Promise<void>;
  verifyMiniAppCandidate(candidate: MiniAppCandidate): Promise<boolean>;
  materializeMiniAppRuntimePackage(input: {
    readonly sourceRoot: string;
    readonly targetRoot: string;
  }): Promise<void>;
}

/** Owns optional Supervisor initialization and ordered shutdown at the Host composition boundary. */
export async function composeMiniAppRuntimeCapability(input: {
  readonly options: RuntimeMiniAppOptions | undefined;
  readonly db: AppDb;
  readonly dataDir: string;
  readonly nowMs: () => number;
  readonly plugin: MiniAppPluginPublicationCapability;
  readonly agentGateway?: MiniAppAgentGateway;
  /** The Host presenter; its `sleep` lets the memory manager put pages to sleep. */
  readonly surface?: { readonly sleep?: MiniAppSurfaceSleeper['sleep'] } | undefined;
  readonly tools?: MiniAppToolHostPorts;
  readonly logger?: MiniAppCompositionLogger;
  readonly readyOwners: () => Promise<void>;
  readonly closeOwners: () => Promise<void>;
}): Promise<{
  readonly services: RuntimeMiniAppServices;
  readonly ready: () => Promise<void>;
  readonly close: () => Promise<void>;
}> {
  let miniApp: MiniAppSupervisor | undefined;
  let miniAppTools: MiniAppToolGateway | undefined;
  let miniAppMemory: MiniAppMemoryCoordinator | undefined;
  let miniAppGrantWaits: MiniAppGrantWaits | undefined;
  try {
    if (input.options) {
      miniAppGrantWaits = createMiniAppGrantWaits({ grants: input.plugin.miniAppGrants });
      miniAppTools = composeMiniAppToolGateway({
        ...input,
        servingGrant: (pluginId) => miniApp?.servingToolGrant(pluginId),
      });
      // One tracker: the Host connector sessions report into it, the memory manager reads it.
      const activity = createMiniAppHostRequestActivityTracker();
      const supervisor = initializeMiniAppSupervisor({
        ...input.options,
        db: input.db,
        connectorGateway: input.plugin.hostConnectorGateway,
        grants: input.plugin.miniAppGrants,
        grantWaits: miniAppGrantWaits,
        toolGateway: miniAppTools,
        hostRequestActivity: activity,
        ...(input.agentGateway ? { agentGateway: input.agentGateway } : {}),
        ...(input.logger ? { logger: input.logger } : {}),
        verifyCandidate: (candidate) => input.plugin.verifyMiniAppCandidate(candidate),
        materializePackage: (materialization) =>
          input.plugin.materializeMiniAppRuntimePackage(materialization),
        // Plugin-authored context.dataDir is persistent state. Keep the shipped physical root.
        resolvePluginDataDir: (pluginId) =>
          join(input.dataDir, 'v2', 'plugin-data', 'liveboards', encodeURIComponent(pluginId)),
        nowMs: input.nowMs,
      });
      miniApp = supervisor;
      // This-run grants end with the last backend; a replacement generation keeps them.
      supervisor.onRunEnded(({ pluginId }) => input.plugin.miniAppGrants.runEnded(pluginId));
      input.plugin.attachMiniAppPublication({
        supervisor,
        onRuntimeExit: (listener) => supervisor.onRuntimeExit(listener),
      });
      miniAppMemory = composeMiniAppMemory(input, supervisor, activity);
      input.plugin.bindMiniAppMemory(miniAppMemory);
    }
  } catch (error) {
    miniAppMemory?.close();
    miniAppGrantWaits?.close();
    await closeAfterInitializationFailure(miniApp, input.closeOwners);
    throw error;
  }
  return {
    services: miniApp
      ? {
          miniApp,
          ...(miniAppTools ? { miniAppTools } : {}),
          ...(miniAppMemory ? { miniAppMemory } : {}),
          ...(miniAppGrantWaits ? { miniAppGrantWaits } : {}),
        }
      : {},
    ready: createCombinedReady(miniApp, input.readyOwners),
    close: createCombinedClose(input.closeOwners, miniApp, miniAppMemory, miniAppGrantWaits),
  };
}

function composeMiniAppMemory(
  input: {
    readonly plugin: MiniAppPluginPublicationCapability;
    readonly surface?: { readonly sleep?: MiniAppSurfaceSleeper['sleep'] } | undefined;
    readonly logger?: MiniAppCompositionLogger;
  },
  supervisor: MiniAppSupervisor,
  activity: MiniAppHostRequestActivityTracker,
): MiniAppMemoryCoordinator {
  const { plugin, logger } = input;
  const sleep = input.surface?.sleep;
  return createMiniAppMemoryCoordinator({
    supervisor,
    stopMiniApp: (stop) => plugin.stopMiniApp(stop),
    ...(sleep ? { surface: { sleep } } : {}),
    activity,
    ...(logger ? { logger } : {}),
  });
}

type MiniAppCompositionLogger = NonNullable<InitializeMiniAppSupervisorOptions['logger']> & {
  info?(fields: Record<string, unknown>, message: string): void;
};

function composeMiniAppToolGateway(input: {
  readonly plugin: MiniAppPluginPublicationCapability;
  readonly tools?: MiniAppToolHostPorts;
  readonly logger?: MiniAppCompositionLogger;
  readonly servingGrant: (pluginId: string) =>
    | {
        readonly declared: boolean;
        readonly processGeneration: string;
      }
    | undefined;
}): MiniAppToolGateway {
  const { tools, logger } = input;
  return createMiniAppToolGateway({
    connectorGateway: input.plugin.hostConnectorGateway,
    servingGrant: input.servingGrant,
    pluginMcp: input.plugin.miniAppPluginMcp,
    ...(tools?.localMcp ? { localMcp: tools.localMcp } : {}),
    ...(tools?.permissions ? { permissions: tools.permissions } : {}),
    ...(tools?.approvals ? { approvals: tools.approvals } : {}),
    // The same grants the Connector and Agent gateways judge (`tool:call`).
    grants: input.plugin.miniAppGrants,
    audit: {
      // Audit is log-only; a logger without `info` still records it as a warning.
      record: (event) => {
        const write = logger?.info ?? logger?.warn;
        write?.call(logger, { ...event }, 'Mini App tool audit');
      },
    },
  });
}

function createCombinedReady(
  miniApp: MiniAppSupervisor | undefined,
  readyOwners: () => Promise<void>,
): () => Promise<void> {
  let readyPromise: Promise<void> | undefined;
  return () => {
    readyPromise ??= readyMiniAppAfterOwners(miniApp, readyOwners);
    return readyPromise;
  };
}

async function readyMiniAppAfterOwners(
  miniApp: MiniAppSupervisor | undefined,
  readyOwners: () => Promise<void>,
): Promise<void> {
  await readyOwners();
  await miniApp?.ready();
}

async function closeAfterInitializationFailure(
  miniApp: MiniAppSupervisor | undefined,
  closeOwners: () => Promise<void>,
) {
  for (const close of [closeOwners, () => miniApp?.close()]) {
    try {
      await close();
    } catch {
      // Preserve the initialization error after best-effort cleanup of acquired owners.
    }
  }
}

function createCombinedClose(
  closeOwners: () => Promise<void>,
  miniApp: MiniAppSupervisor | undefined,
  miniAppMemory: MiniAppMemoryCoordinator | undefined,
  miniAppGrantWaits: MiniAppGrantWaits | undefined,
): () => Promise<void> {
  let closePromise: Promise<void> | undefined;
  return () => {
    closePromise ??= closeOwnersAndMiniApp(closeOwners, miniApp, miniAppMemory, miniAppGrantWaits);
    return closePromise;
  };
}

async function closeOwnersAndMiniApp(
  closeOwners: () => Promise<void>,
  miniApp: MiniAppSupervisor | undefined,
  miniAppMemory: MiniAppMemoryCoordinator | undefined,
  miniAppGrantWaits: MiniAppGrantWaits | undefined,
): Promise<void> {
  let firstError: unknown;
  try {
    // First: no pressure sleep or admission may stop a backend while the owners shut down.
    miniAppMemory?.close();
    // Nobody is asked any more: waiting calls end unanswered instead of holding shutdown.
    miniAppGrantWaits?.close();
  } catch (error) {
    firstError = error;
  }
  try {
    await closeOwners();
  } catch (error) {
    firstError ??= error;
  }
  try {
    await miniApp?.close();
  } catch (error) {
    firstError ??= error;
  }
  if (firstError) throw firstError;
}
