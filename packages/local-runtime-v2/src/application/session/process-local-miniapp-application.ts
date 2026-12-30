import {
  parseMiniAppPermissionId,
  parseMiniAppPermissionSubmitRequest,
  type MiniAppAutostartState,
  type MiniAppPermissionList,
  type MiniAppSurfaceSummary,
} from '@mavis/shared/miniapp-surface';

import {
  classifyMiniAppCandidateChange,
  miniAppBusyReason,
  type MiniAppGrantWaits,
  type MiniAppMemoryCoordinator,
  type MiniAppMemoryEntry,
  type MiniAppStatus,
  type MiniAppSupervisor,
} from '../../service/miniapp/index.js';
import {
  MiniAppAutostartError,
  type MiniAppAutostartService,
} from '../../service/miniapp-autostart/index.js';
import {
  PluginSystemError,
  type MiniAppDefinition,
  type MiniAppPluginControl,
} from '../../service/plugin-system/index.js';
import type {
  LocalRuntimeApplication,
  ProcessLocalMiniAppLaunch,
} from './process-local-application-contract.js';

type ProcessLocalMiniAppApplication = NonNullable<LocalRuntimeApplication['miniApps']>;

interface MiniAppProjection {
  readonly available: MiniAppDefinition;
  readonly accepted: MiniAppDefinition | undefined;
  readonly running: boolean;
  readonly applying: boolean;
}

/**
 * Projects installed MiniApp definitions and Supervisor state for the Electron bridge. Every
 * path here is the renderer's, so an open is the user's: it counts as attention and may put the
 * least recently attended Mini App to sleep for room. The exception is `openForAutostart`, which
 * starts only an idle Mini App without recording attention or evicting another: it is `skipped`
 * when the App already runs or is starting, and fails `busy`/`capacity_busy` when no slot is free.
 */
export interface ProcessLocalMiniAppApplicationOptions {
  /**
   * The waiting area: learns which Mini Apps have an open page (so their backend calls may wait
   * for the user), and says which permissions a call is waiting on, which the lists mark.
   */
  readonly grantWaits?:
    | Pick<MiniAppGrantWaits, 'reportPages' | 'requested' | 'subscribeRequested'>
    | undefined;
  readonly autostart?:
    | Pick<MiniAppAutostartService, 'get' | 'set' | 'listEnabledAvailable'>
    | undefined;
}

export function createProcessLocalMiniAppApplication(
  plugins: MiniAppPluginControl,
  supervisor:
    | Pick<MiniAppSupervisor, 'inspect' | 'launchCredential' | 'hasRuntimeCustody'>
    | undefined,
  memory?: Pick<MiniAppMemoryCoordinator, 'recordAttention' | 'reportSurfaces' | 'view'>,
  options?: ProcessLocalMiniAppApplicationOptions,
): ProcessLocalMiniAppApplication | undefined {
  if (!supervisor) return undefined;
  const { grantWaits, autostart } = options ?? {};
  const applying = new Set<string>();
  const projections = async (): Promise<readonly MiniAppProjection[]> => {
    const accepted = new Map(
      plugins.listAcceptedMiniApps().map((item) => [item.candidate.pluginId, item]),
    );
    return (await plugins.listAvailableMiniAppDefinitions()).map((available) => {
      const pluginId = available.candidate.pluginId;
      return {
        available,
        accepted: accepted.get(pluginId),
        running: plugins.isAcceptedMiniAppRunning(pluginId),
        applying: applying.has(pluginId),
      };
    });
  };

  const requireProjection = async (pluginId: string): Promise<MiniAppProjection> => {
    const projection = (await projections()).find(
      ({ available }) => available.candidate.pluginId === pluginId,
    );
    if (!projection) throw applicationError('NOT_FOUND');
    return projection;
  };

  /** Coordinates of the accepting run serving `pluginId`, or undefined when none is. */
  const currentRun = (
    pluginId: string,
    status: MiniAppStatus | undefined,
  ): ProcessLocalMiniAppLaunch['launch'] | undefined => {
    const active = status?.active;
    const credential = supervisor.launchCredential(pluginId);
    if (
      status?.phase !== 'active' ||
      !active?.origin ||
      !active.processGeneration ||
      active.pluginId !== pluginId ||
      credential?.origin !== active.origin ||
      credential.processGeneration !== active.processGeneration
    ) {
      return undefined;
    }
    return {
      origin: active.origin,
      surfacePath: active.surfacePath,
      runId: active.processGeneration,
      loopbackToken: credential.loopbackToken,
      ...(active.surfaceWindow ? { window: active.surfaceWindow } : {}),
    };
  };

  const launch = (
    projection: MiniAppProjection,
    status: MiniAppStatus | undefined,
  ): ProcessLocalMiniAppLaunch => {
    const pluginId = projection.available.candidate.pluginId;
    const run = currentRun(pluginId, status);
    if (!run) throw applicationError(status?.failureCode ?? 'RUNTIME_FAILED');
    return {
      miniApp: summary(
        projection,
        status,
        memory?.view().entries.find((entry) => entry.pluginId === pluginId),
      ),
      launch: run,
    };
  };

  const runPluginAction = async <T>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      const busyReason = miniAppBusyReason(error);
      if (!busyReason) throw error;
      throw Object.assign(applicationError('BUSY', { cause: error }), { busyReason });
    }
  };

  const open = async (
    pluginId: string,
    signal?: AbortSignal,
    initiator: 'user' | 'agent' = 'user',
  ): Promise<ProcessLocalMiniAppLaunch> => {
    signal?.throwIfAborted();
    await requireProjection(pluginId);
    if (initiator === 'user') memory?.recordAttention(pluginId);
    await runPluginAction(() =>
      plugins.ensureMiniAppStarted({ pluginId, initiator, ...(signal ? { signal } : {}) }),
    );
    signal?.throwIfAborted();
    return launch(await requireProjection(pluginId), supervisor.inspect(pluginId)[0]);
  };

  return {
    list: async () => {
      // Synchronously checks whether the Runtime has a signed-in account, without waiting on any
      // auth barrier; official Mini Apps arriving later wake the runner via `miniapp.launchpad.updated`.
      const autostartPluginIds = await autostart?.listEnabledAvailable();
      const statuses = new Map(supervisor.inspect().map((status) => [status.pluginId, status]));
      const listed = await projections();
      const view = memory?.view();
      const entries = new Map(view?.entries.map((entry) => [entry.pluginId, entry]));
      return {
        miniApps: listed.map((projection) => {
          const pluginId = projection.available.candidate.pluginId;
          return summary(projection, statuses.get(pluginId), entries.get(pluginId));
        }),
        ...(view ? { capacity: view.capacity } : {}),
        ...(autostartPluginIds !== undefined ? { autostartPluginIds } : {}),
      };
    },
    open: ({ pluginId, signal, initiator }) => open(pluginId, signal, initiator),
    // Starts only a stopped Mini App with a free slot; never records attention or evicts another.
    openForAutostart: async ({ pluginId, signal }) => {
      signal?.throwIfAborted();
      const current = await requireProjection(pluginId);
      if (current.applying || !(await autostart?.get(pluginId))?.enabled)
        return { skipped: true as const };
      const started = await runPluginAction(() =>
        plugins.startMiniAppIfIdle({ pluginId, ...(signal ? { signal } : {}) }),
      );
      if (!started) return { skipped: true as const };
      signal?.throwIfAborted();
      return launch(await requireProjection(pluginId), supervisor.inspect(pluginId)[0]);
    },
    stop: async ({ pluginId, signal }) => {
      signal?.throwIfAborted();
      try {
        // Stop the accepted owner even when its package has disappeared from discovery.
        await plugins.stopMiniApp({ pluginId, ...(signal ? { signal } : {}) });
      } catch (error) {
        signal?.throwIfAborted();
        if (
          error instanceof PluginSystemError &&
          error.code === 'MINIAPP_NOT_ACCEPTED' &&
          !supervisor.hasRuntimeCustody(pluginId)
        ) {
          return;
        }
        throw error;
      }
    },
    // Read-only: unlike open, this never calls ensureMiniAppStarted.
    credential: async ({ pluginId, signal }) => {
      signal?.throwIfAborted();
      const run = currentRun(pluginId, supervisor.inspect(pluginId)[0]);
      return run
        ? {
            credential: {
              origin: run.origin,
              runId: run.runId,
              loopbackToken: run.loopbackToken,
            },
          }
        : { running: false };
    },
    applyUpdate: async ({ pluginId, signal }) => {
      signal?.throwIfAborted();
      await requireProjection(pluginId);
      if (applying.has(pluginId)) {
        throw Object.assign(applicationError('BUSY'), { busyReason: 'operation_busy' as const });
      }
      applying.add(pluginId);
      try {
        await runPluginAction(() =>
          plugins.applyUpdate({ pluginId, ...(signal ? { signal } : {}) }),
        );
      } finally {
        applying.delete(pluginId);
      }
      // A cancellation that lands after the publication committed cannot undo it; report the
      // run that is now serving so Main re-syncs credentials and reopens the page.
      return launch(await requireProjection(pluginId), supervisor.inspect(pluginId)[0]);
    },
    ...createPermissionMethods(plugins, grantWaits),
    // The switch store answers for any id; only an installed Mini App has a switch to show.
    getAutostart: async ({ pluginId }) => {
      if (!autostart) throw applicationError('NOT_FOUND');
      await requireProjection(pluginId);
      return autostart.get(pluginId);
    },
    setAutostart: (input) => {
      if (!autostart) return Promise.reject(applicationError('NOT_FOUND'));
      return autostartCall(() => autostart.set(input));
    },
    reportAttention: (snapshot) => {
      memory?.reportSurfaces(snapshot);
      grantWaits?.reportPages(snapshot);
    },
  };
}

function createPermissionMethods(
  plugins: MiniAppPluginControl,
  grantWaits: Pick<MiniAppGrantWaits, 'requested' | 'subscribeRequested'> | undefined,
): Pick<
  ProcessLocalMiniAppApplication,
  'listPermissions' | 'setPermission' | 'submitPermissions' | 'subscribePermissions'
> {
  /** Built after the read or write it follows, so an answer that released a call shows it gone. */
  const permissionList = async (operation: () => Promise<MiniAppPermissionList>) =>
    markRequested(await permissionCall(operation), grantWaits);
  return {
    listPermissions: ({ pluginId }) =>
      permissionList(() => plugins.listMiniAppPermissions(pluginId)),
    setPermission: async ({ pluginId, permission, state, resource }) => {
      const parsed = parseMiniAppPermissionId(permission);
      if (!parsed || !MINIAPP_SETTABLE_STATES.has(state)) {
        throw applicationError('PERMISSION_UNKNOWN');
      }
      if (resource !== undefined && typeof resource !== 'string') {
        throw applicationError('PERMISSION_UNKNOWN');
      }
      return permissionList(() =>
        plugins.setMiniAppPermission({
          pluginId,
          permission: parsed.id,
          state,
          ...(resource === undefined ? {} : { resource }),
        }),
      );
    },
    submitPermissions: async (input) => {
      const parsed = parseMiniAppPermissionSubmitRequest(input);
      if (!parsed) throw applicationError('PERMISSION_UNKNOWN');
      return permissionList(() => plugins.submitMiniAppPermissions(parsed));
    },
    subscribePermissions: (listener) => {
      const unsubscribeGrants = plugins.miniAppGrants.subscribe(({ pluginId }) =>
        listener(pluginId === undefined ? {} : { pluginId }),
      );
      const unsubscribeRequested = grantWaits?.subscribeRequested((pluginId) =>
        listener({ pluginId }),
      );
      return () => {
        unsubscribeGrants();
        unsubscribeRequested?.();
      };
    },
  };
}

/**
 * Marks `requested: true` on the items a call of the Mini App is waiting on right now, so the
 * Host asks for exactly those; the waiting area knows, plugin-system does not.
 */
function markRequested(
  list: MiniAppPermissionList,
  pages: Pick<MiniAppGrantWaits, 'requested'> | undefined,
): MiniAppPermissionList {
  const requested = pages?.requested(list.pluginId);
  if (!requested?.size) return list;
  return {
    ...list,
    items: list.items.map((item) =>
      requested.has(item.id) ? { ...item, requested: true as const } : item,
    ),
  };
}

const MINIAPP_SETTABLE_STATES: ReadonlySet<unknown> = new Set(['ask', 'allow', 'deny']);

/**
 * Maps a switch write for a plugin without an installed Mini App to `NOT_FOUND`, and one past the
 * device limit to `BUSY` / `capacity_busy`.
 */
async function autostartCall(
  operation: () => Promise<MiniAppAutostartState>,
): Promise<MiniAppAutostartState> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof MiniAppAutostartError)) throw error;
    if (error.code === 'LIMIT_REACHED') {
      throw Object.assign(applicationError('BUSY', { cause: error }), {
        busyReason: 'capacity_busy' as const,
      });
    }
    throw applicationError('NOT_FOUND', { cause: error });
  }
}

const PERMISSION_ERROR_CODES: Readonly<Record<string, string>> = {
  MINIAPP_NOT_FOUND: 'NOT_FOUND',
  MINIAPP_PERMISSION_UNKNOWN: 'PERMISSION_UNKNOWN',
};

/** Maps the two caller mistakes to stable codes; any other failure keeps its own identity. */
async function permissionCall(
  operation: () => Promise<MiniAppPermissionList>,
): Promise<MiniAppPermissionList> {
  try {
    return await operation();
  } catch (error) {
    const code =
      error instanceof PluginSystemError ? PERMISSION_ERROR_CODES[error.code] : undefined;
    throw code ? applicationError(code, { cause: error }) : error;
  }
}

/** The summary carries handlers only when the serving package declares some. */
function declaredFileHandlersField(
  projection: MiniAppProjection,
): Pick<MiniAppSurfaceSummary, 'fileHandlers'> | Record<string, never> {
  const fileHandlers = declaredFileHandlers(projection);
  return fileHandlers?.length ? { fileHandlers } : {};
}

/** `memory` is given only while the backend runs; a stopped Mini App has nothing to protect. */
function summary(
  projection: MiniAppProjection,
  status: MiniAppStatus | undefined,
  memory: MiniAppMemoryEntry | undefined,
): MiniAppSurfaceSummary {
  const { available } = projection;
  const runtimeStatus = mapRuntimeStatus(status?.phase);
  const update = pendingUpdate(projection);
  const surfaceMemory = runtimeStatus === 'running' ? summaryMemory(memory) : undefined;
  return {
    pluginId: available.candidate.pluginId,
    ...(available.widget ? { widget: available.widget } : {}),
    ...(available.displayName ? { displayName: available.displayName } : {}),
    ...(available.description ? { description: available.description } : {}),
    ...summaryIcon(available),
    ...declaredFileHandlersField(projection),
    runtime: {
      kind: 'process',
      status: runtimeStatus,
      ...(runtimeStatus === 'failed' && status?.failureCode
        ? { errorCode: status.failureCode }
        : {}),
    },
    ...(update ? { update } : {}),
    ...(surfaceMemory ? { memory: surfaceMemory } : {}),
  };
}

/**
 * A running process serves the accepted package until it restarts, so files route to the pages
 * that process can show; a restart-class update's new handlers apply once it is applied.
 */
function declaredFileHandlers(
  projection: MiniAppProjection,
): MiniAppSurfaceSummary['fileHandlers'] {
  const declaring = projection.running
    ? (projection.accepted ?? projection.available)
    : projection.available;
  return declaring.fileHandlers;
}

function summaryMemory(
  memory: MiniAppMemoryEntry | undefined,
): MiniAppSurfaceSummary['memory'] | undefined {
  if (!memory) return undefined;
  return {
    ...(memory.lastAttendedAtMs !== undefined ? { lastAttendedAtMs: memory.lastAttendedAtMs } : {}),
    ...(memory.protection ? { protection: memory.protection } : {}),
  };
}

/** Derived, never stored: a running official package differs from the available one by a restart-class change. */
function pendingUpdate(projection: MiniAppProjection): MiniAppSurfaceSummary['update'] | undefined {
  const { available, accepted, running, applying } = projection;
  if (applying) {
    return { state: 'applying', ...(available.version ? { version: available.version } : {}) };
  }
  if (!running || accepted?.source !== 'official') return undefined;
  if (classifyMiniAppCandidateChange(accepted.candidate, available.candidate) !== 'restart') {
    return undefined;
  }
  return {
    state: 'available',
    ...(accepted.version ? { currentVersion: accepted.version } : {}),
    ...(available.version ? { version: available.version } : {}),
  };
}

function summaryIcon(
  available: MiniAppProjection['available'],
): Pick<MiniAppSurfaceSummary, 'iconUrl'> {
  if (available.iconUrl) return { iconUrl: available.iconUrl };
  return available.iconPath ? { iconUrl: localIconUrl(available.iconPath) } : {};
}

function localIconUrl(iconPath: string): string {
  return `/mavis/api/file/preview?path=${encodeURIComponent(iconPath)}`;
}

function mapRuntimeStatus(
  phase: MiniAppStatus['phase'] | undefined,
): MiniAppSurfaceSummary['runtime']['status'] {
  if (phase === 'active') return 'running';
  if (phase === 'preparing') return 'starting';
  if (phase === 'failed' || phase === 'quarantined') return 'failed';
  return 'stopped';
}

function applicationError(code: string, options?: ErrorOptions): Error & { readonly code: string } {
  return Object.assign(new Error('Mini App surface action failed', options), { code });
}
