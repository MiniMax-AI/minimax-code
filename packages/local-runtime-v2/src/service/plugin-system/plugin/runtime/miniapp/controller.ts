import type {
  MiniAppPermissionList,
  MiniAppPermissionSetRequest,
  MiniAppPermissionSource,
  MiniAppPermissionSubmitRequest,
} from '@mavis/shared/miniapp-surface';

import {
  MiniAppError,
  type MiniAppMemoryCoordinator,
  type MiniAppStartInitiator,
} from '../../../../miniapp/index.js';
import { LOCAL_PLUGIN_MARKETPLACE } from '@mavis/shared';

import {
  normalizeMiniAppPreparationError,
  type PendingPluginPublication,
  type PluginPublicationOptions,
  type PreparedPluginPublication,
} from '../../../publication.js';
import type {
  AvailableMiniAppDefinition,
  PluginSnapshotBuildInputs,
  PluginSnapshotBuildOptions,
  WorkspaceMiniAppInitializationResult,
} from '../../../contracts.js';
import { PluginSystemError } from '../../../errors.js';
import {
  deferred,
  ignoreFailure,
  officialPackageRetentionOption,
  runAllFinally,
  settleInBackground,
} from '../../../plugin-system-helpers.js';
import { PluginNameReservation } from '../../import/plugin-name-reservation.js';
import type { PluginPackageStorage } from '../package-storage.js';
import type { SqlitePluginRepository } from '../repository.js';
import { buildPluginSnapshotFromInputs } from '../snapshot-inputs.js';
import type {
  PluginCapabilityReservations,
  PluginSnapshot,
  PluginSnapshotBuilder,
  PluginSnapshotMcpServer,
} from '../snapshot-builder.js';
import { withholdsMiniAppForHost } from '../snapshot-builder.js';
import { activateAvailableMiniApp, type MiniAppActivationInput } from './activation.js';
import {
  findMiniAppPermissionTarget,
  PluginMiniAppGrants,
  type MiniAppPermissionTarget,
} from './permissions.js';
import {
  listEnabledMiniAppDefinitions,
  listAcceptedMiniApps,
  miniAppCandidateFromPackage,
  sameMiniAppCandidate,
  type AcceptedMiniApp,
  type MiniAppDefinition,
  type PluginMiniAppCandidate,
} from './candidate.js';
import {
  attachSupervisedMiniAppPublication,
  isSupervisedBusyError,
  miniAppStopTargetReplacedError,
  normalizeSupervisedPreparationError,
  type MiniAppPublicationAttachment,
  type MiniAppStopRequest,
  SupervisedMiniAppPublicationParticipant,
} from './publication.js';
import { projectColdMiniAppPublication, type MiniAppSnapshotBuildContext } from './projection.js';
import { restartSupervisedMiniAppPublication, type MiniAppRestartInput } from './restart.js';

interface WorkspacePublicationInput {
  readonly workspaceRoot: string;
  readonly pluginId: string;
  readonly sourcePath?: string;
  readonly signal?: AbortSignal;
}

interface PluginMiniAppPublicationHost {
  readonly currentSnapshot: PluginSnapshot;
  initialize(): Promise<void>;
  assertUsable(): void;
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
}

interface MiniAppStartup {
  readonly controller: AbortController;
  readonly promise: Promise<void>;
  autostartOnly: boolean;
  candidate?: PluginMiniAppCandidate;
}

interface MiniAppInFlightTransitions {
  activations: number;
  stops: number;
}

/** Owns the MiniApp-specific facade while PluginSystem retains the generic transaction. */
export class PluginMiniAppPublicationController {
  private participantValue: SupervisedMiniAppPublicationParticipant | undefined;
  private readonly buildContexts = new WeakMap<PluginSnapshot, MiniAppSnapshotBuildContext>();
  private readonly startups = new Map<string, MiniAppStartup>();
  private readonly startingSources = new Map<
    string,
    { readonly source: MiniAppPermissionSource; readonly count: number }
  >();
  private readonly inFlightTransitions = new Map<string, MiniAppInFlightTransitions>();
  private runtimeExitSubscription: (() => void) | undefined;

  constructor(
    private readonly options: {
      readonly host: PluginMiniAppPublicationHost;
      readonly packageStorage: Pick<
        PluginPackageStorage,
        | 'initializeWorkspaceMiniApp'
        | 'materializeMiniAppRuntimePackage'
        | 'readLocalMiniAppPackageRoot'
        | 'scanLocalPackages'
        | 'stageWorkspaceMiniAppCandidate'
      >;
      readonly builder: PluginSnapshotBuilder;
      readonly isLocalEnabled: (root: string) => boolean;
      /** `realUserID` of the signed-in account; '' while signed out. */
      readonly accountId: () => string;
      readonly miniAppGrants: Pick<
        SqlitePluginRepository,
        | 'deleteMiniAppGrants'
        | 'listLocalMiniAppGrantOwners'
        | 'listMiniAppToolGrants'
        | 'readMiniAppGrant'
        | 'writeMiniAppGrants'
      >;
      readonly recordReservations: (
        snapshot: PluginSnapshot,
        reservations: PluginCapabilityReservations,
      ) => void;
      readonly initializeStarted: () => boolean;
      readonly isDisposed: () => boolean;
      readonly getDesiredSnapshot: () => PluginSnapshot;
      readonly setDesiredSnapshot: (snapshot: PluginSnapshot) => void;
      readonly preparePublication: (
        snapshot: PluginSnapshot,
        options: PluginPublicationOptions,
      ) => Promise<PendingPluginPublication>;
      readonly queuePublication: (publication: PendingPluginPublication) => void;
      readonly readAvailableSnapshot: () => Promise<PluginSnapshot>;
      readonly readOfficialInstallations: () => Promise<
        readonly { readonly name: string; readonly installed: boolean }[]
      >;
      readonly readSnapshotBuildInputs: () => Promise<PluginSnapshotBuildInputs>;
      readonly recordLocalMutation: () => void;
      /** Keeps accepted official package directories alive; absent means nothing is retained. */
      readonly officialReconciler?: {
        retainPackageRoot?(packageRoot: string): () => Promise<void>;
      };
      /** Schedules a rebuild from cached state so a held-back official package can be adopted. */
      readonly requestCachedRebuild: () => void;
    },
  ) {
    this.nameReservation = new PluginNameReservation({
      readOfficialInstallations: options.readOfficialInstallations,
      readLocalPackages: () => options.packageStorage.scanLocalPackages(),
      isLocalEnabled: options.isLocalEnabled,
    });
    this.grants = new PluginMiniAppGrants({
      store: options.miniAppGrants,
      accountId: options.accountId,
      snapshots: () => [options.host.currentSnapshot, options.getDesiredSnapshot()],
      startingSource: (pluginId) => this.startingSources.get(pluginId)?.source,
    });
  }

  readonly grants: PluginMiniAppGrants;

  private readonly nameReservation: PluginNameReservation;
  /** Admits backends that are not running yet; absent outside the desktop Host. */
  private memoryValue: MiniAppMemoryCoordinator | undefined;

  get memory(): MiniAppMemoryCoordinator | undefined {
    return this.memoryValue;
  }

  bindMemory(coordinator: MiniAppMemoryCoordinator): void {
    this.memoryValue = coordinator;
  }

  /** `EXTENSION_NAME_RESERVED` for the name of an installed official Plugin. */
  assertPreviewNameAvailable(pluginName: string): Promise<void> {
    return this.nameReservation.assertPreviewAvailable(pluginName);
  }

  get participant(): SupervisedMiniAppPublicationParticipant | undefined {
    return this.participantValue;
  }

  attach(input: MiniAppPublicationAttachment): void {
    this.participantValue = attachSupervisedMiniAppPublication({
      current: this.participantValue,
      initializeStarted: this.options.initializeStarted(),
      supervisor: input.supervisor,
      ...officialPackageRetentionOption(this.options.officialReconciler),
    });
    this.runtimeExitSubscription?.();
    this.runtimeExitSubscription = input.onRuntimeExit?.((event) =>
      this.adoptPendingUpdate(event.pluginId),
    );
  }

  async restart(input: MiniAppRestartInput): Promise<void> {
    this.requireParticipant();
    throwIfAborted(input.signal);
    return this.trackTransition(input.pluginId, 'activations', async () => {
      const cancelledStart = await this.cancelStartup(input.pluginId);
      if (
        cancelledStart &&
        !this.listAcceptedMiniApps().some(({ candidate }) => candidate.pluginId === input.pluginId)
      ) {
        return this.ensureStarted(input);
      }
      const host = this.options.host;
      // Restarting a stopped App starts a backend, so it needs a slot; replacing a running one not.
      await this.withAdmission(input, 'agent', () =>
        restartSupervisedMiniAppPublication(input, {
          initialize: () => host.initialize(),
          assertUsable: () => host.assertUsable(),
          runExclusive: (operation) => host.runExclusive(operation),
          currentSnapshot: () => host.currentSnapshot,
          setDesiredSnapshot: this.options.setDesiredSnapshot,
          prepare: (snapshot, options) => this.prepareSnapshotPublication(snapshot, options),
        }),
      );
    });
  }

  /** Restarts an accepted official Mini App on the newest available package. */
  async applyUpdate(input: {
    readonly pluginId: string;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    this.requireParticipant();
    throwIfAborted(input.signal);
    return this.trackTransition(input.pluginId, 'activations', async () => {
      const accepted = this.listAcceptedMiniApps().find(
        ({ candidate }) => candidate.pluginId === input.pluginId,
      );
      const available = (await this.listAvailableDefinitions()).find(
        ({ candidate }) => candidate.pluginId === input.pluginId,
      );
      if (!available) {
        throw new PluginSystemError(
          'MINIAPP_NOT_AVAILABLE',
          'Enabled MiniApp definition is not available',
        );
      }
      if (!accepted || sameMiniAppCandidate(accepted.candidate, available.candidate)) {
        throw new PluginSystemError('MINIAPP_NO_UPDATE', 'Mini App has no pending update');
      }
      await this.activate({
        pluginId: input.pluginId,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    });
  }

  listAcceptedMiniApps(): readonly AcceptedMiniApp[] {
    return listAcceptedMiniApps(this.options.host.currentSnapshot);
  }

  isAcceptedMiniAppRunning(pluginId: string): boolean {
    const accepted = this.listAcceptedMiniApps().find(
      ({ candidate }) => candidate.pluginId === pluginId,
    );
    return accepted
      ? (this.participantValue?.isAcceptedCandidateRunning(accepted.candidate) ?? false)
      : false;
  }

  isAcceptedMcpEndpointCurrent(
    pluginId: string,
    identity: NonNullable<PluginSnapshotMcpServer['managedIdentity']>,
  ): boolean {
    return this.participantValue?.isAcceptedMcpEndpointCurrent(pluginId, identity) ?? false;
  }

  materializeRuntimePackage(input: {
    readonly sourceRoot: string;
    readonly targetRoot: string;
  }): Promise<void> {
    return this.options.packageStorage.materializeMiniAppRuntimePackage(input);
  }

  async initializeWorkspace(input: {
    readonly workspaceRoot: string;
    readonly pluginId: string;
    readonly signal?: AbortSignal;
  }): Promise<WorkspaceMiniAppInitializationResult> {
    const host = this.options.host;
    await host.initialize();
    host.assertUsable();
    return host.runExclusive(async () => {
      throwIfAborted(input.signal);
      await this.nameReservation.assertAvailable(input.pluginId, {
        allowEnabledMiniAppUpdate: true,
      });
      throwIfAborted(input.signal);
      return this.options.packageStorage.initializeWorkspaceMiniApp(input);
    });
  }

  async publishWorkspace(
    input: WorkspacePublicationInput,
    onAccepted?: (contentDigest: string) => void,
  ): Promise<AcceptedMiniApp> {
    throwIfAborted(input.signal);
    return this.trackTransition(input.pluginId, 'activations', async () => {
      const host = this.options.host;
      await host.initialize();
      host.assertUsable();
      throwIfAborted(input.signal);
      await this.cancelStartup(input.pluginId);
      // A board that is not running yet needs a slot; replacing a running one does not.
      return this.withAdmission(input, 'agent', () =>
        this.publishWorkspaceExclusive(input, onAccepted),
      );
    });
  }

  private publishWorkspaceExclusive(
    input: WorkspacePublicationInput,
    onAccepted?: (contentDigest: string) => void,
  ): Promise<AcceptedMiniApp> {
    const host = this.options.host;
    return host.runExclusive(async () => {
      throwIfAborted(input.signal);
      await this.nameReservation.assertAvailable(input.pluginId, {
        allowEnabledMiniAppUpdate: true,
      });
      throwIfAborted(input.signal);
      const transaction = await this.options.packageStorage.stageWorkspaceMiniAppCandidate(input);
      try {
        throwIfAborted(input.signal);
        await transaction.install();
        throwIfAborted(input.signal);
        const inputs = await this.options.readSnapshotBuildInputs();
        // Workspace Mini Apps are owned `<pluginId>@local` roots; a same-name
        // Plugin from a user-added marketplace is a different identity.
        const installed = inputs.localPackages.find(
          (entry) =>
            entry.plugin.name === input.pluginId &&
            (entry.id?.marketplace ?? LOCAL_PLUGIN_MARKETPLACE) === LOCAL_PLUGIN_MARKETPLACE,
        );
        if (!installed?.plugin.miniapp || installed.contentDigest !== transaction.contentDigest) {
          throw new PluginSystemError(
            'MINIAPP_PREPARATION_FAILED',
            'installed MiniApp candidate identity changed',
            { reasonCode: 'CANDIDATE_CHANGED' },
          );
        }
        if (withholdsMiniAppForHost(installed.plugin, this.options.builder.miniAppHostVersion)) {
          throw new PluginSystemError(
            'MINIAPP_PREPARATION_FAILED',
            'this MCode version is older than the Mini App engines.mcode',
            { reasonCode: 'MINIAPP_HOST_TOO_OLD' },
          );
        }
        const next = this.buildPublicationSnapshot(inputs, {});
        const projection = next.localPlugins.find(
          ({ id }) => id.name === input.pluginId && id.marketplace === LOCAL_PLUGIN_MARKETPLACE,
        );
        if (!projection?.enabled) {
          throw new PluginSystemError('PLUGIN_NOT_ENABLED', 'Mini App Plugin is disabled');
        }
        const completion = deferred<void>();
        await this.prepareSnapshotPublication(next, {
          completion,
          requiredMiniAppPluginId: input.pluginId,
          forceRuntimePublicationPluginId: input.pluginId,
          ...(input.signal ? { signal: input.signal } : {}),
          commit: async () => throwIfAborted(input.signal),
          rollback: transaction.rollback,
          finalize: transaction.finalize,
          cancel: transaction.rollback,
        });
        this.options.recordLocalMutation();
        const accepted = this.listAcceptedMiniApps().find(
          ({ candidate }) => candidate.pluginId === input.pluginId,
        );
        if (accepted) {
          // Record the exact installed package before another mutation can replace this name.
          onAccepted?.(installed.contentDigest);
          return accepted;
        }
        throw new PluginSystemError(
          'MINIAPP_PREPARATION_FAILED',
          'Mini App publication was not accepted',
          { reasonCode: 'PUBLICATION_NOT_ACCEPTED' },
        );
      } catch (error) {
        await ignoreFailure(transaction.rollback());
        throw error;
      }
    });
  }

  async stop(input: MiniAppStopRequest): Promise<void> {
    this.requireParticipant();
    throwIfAborted(input.signal);
    // A memory stop aimed at one root never cancels a start (or replacement) still in flight.
    if (
      input.expectedProcessGeneration !== undefined &&
      this.hasInFlightActivation(input.pluginId)
    ) {
      throw miniAppStopTargetReplacedError();
    }
    return this.trackTransition(input.pluginId, 'stops', async () => {
      const host = this.options.host;
      await host.initialize();
      host.assertUsable();
      throwIfAborted(input.signal);
      if (
        input.expectedProcessGeneration !== undefined &&
        this.hasInFlightActivation(input.pluginId)
      ) {
        throw miniAppStopTargetReplacedError();
      }
      const cancelledStart = await this.cancelStartup(input.pluginId);
      await this.runStopPublication(input, cancelledStart);
      this.adoptPendingUpdate(input.pluginId);
    });
  }

  private async runStopPublication(
    input: MiniAppStopRequest,
    cancelledStart: boolean,
  ): Promise<void> {
    const participant = this.requireParticipant();
    const host = this.options.host;
    await host.runExclusive(async () => {
      throwIfAborted(input.signal);
      const accepted = this.listAcceptedMiniApps().find(
        ({ candidate }) => candidate.pluginId === input.pluginId,
      );
      if (!accepted) {
        if (cancelledStart) return;
        throw new PluginSystemError('MINIAPP_NOT_ACCEPTED', 'Mini App definition is not accepted');
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        throwIfAborted(input.signal);
        host.assertUsable();
        const completion = deferred<void>();
        try {
          await participant.withStopRequest(input, () =>
            this.prepareSnapshotPublication(host.currentSnapshot, {
              completion,
              requiredMiniAppPluginId: input.pluginId,
              ...(input.signal ? { signal: input.signal } : {}),
            }),
          );
          return;
        } catch (error) {
          // The process can be proven cold while the subsequent MCP publication fails.
          // Reconcile once through the full transaction; cold state alone is not success.
          if (
            attempt !== 0 ||
            input.signal?.aborted ||
            !(error instanceof PluginSystemError) ||
            !['MINIAPP_PREPARATION_FAILED', 'PUBLICATION_SUPERSEDED'].includes(error.code) ||
            !participant.isAcceptedCandidateStopped(accepted.candidate)
          )
            throw error;
        }
      }
    });
  }

  /**
   * A stopped or exited official Mini App no longer holds its package back: when the
   * repository has a newer package, republish from the cached state so it is adopted cold.
   */
  private adoptPendingUpdate(pluginId: string): void {
    settleInBackground(
      (async () => {
        if (this.options.isDisposed()) return;
        const accepted = this.listAcceptedMiniApps().find(
          ({ candidate }) => candidate.pluginId === pluginId,
        );
        if (!accepted || accepted.source !== 'official') return;
        const available = (await this.listAvailableDefinitions()).find(
          ({ candidate }) => candidate.pluginId === pluginId,
        );
        if (!available || sameMiniAppCandidate(accepted.candidate, available.candidate)) return;
        this.options.requestCachedRebuild();
      })(),
    );
  }

  async listAvailableMiniApps(): Promise<readonly AvailableMiniAppDefinition[]> {
    return (await this.listAvailableDefinitions()).map(({ candidate, ...metadata }) => ({
      pluginId: candidate.pluginId,
      ...metadata,
    }));
  }

  async withheldMiniAppReason(pluginId: string): Promise<'host_too_old' | undefined> {
    await this.options.host.initialize();
    this.options.host.assertUsable();
    const snapshot = await this.options.readAvailableSnapshot();
    const withheld = snapshot.diagnostics.some(
      ({ code, pluginName }) => code === 'MINIAPP_HOST_TOO_OLD' && pluginName === pluginId,
    );
    return withheld ? 'host_too_old' : undefined;
  }

  async listAvailableDefinitions(
    project?: (app: MiniAppDefinition, snapshot: PluginSnapshot) => MiniAppDefinition,
  ): Promise<readonly MiniAppDefinition[]> {
    await this.options.host.initialize();
    this.options.host.assertUsable();
    const snapshot = await this.options.readAvailableSnapshot();
    const definitions = listEnabledMiniAppDefinitions(snapshot);
    // Ownership must use the same installation catalog, before cold runtime projection.
    return project ? definitions.map((app) => project(app, snapshot)) : definitions;
  }

  async listPermissions(pluginId: string): Promise<MiniAppPermissionList> {
    return this.grants.list(pluginId, await this.permissionTarget(pluginId));
  }

  /**
   * The Mini App keeps running: its gateways judge at every call, so a deny
   * refuses new calls at once and an allow admits them again. Listeners hear the change after it
   * is stored (the Agent gateway aborts runs of a denied `agent:run`). Setting what a call
   * already meets changes nothing.
   */
  async setPermission(input: MiniAppPermissionSetRequest): Promise<MiniAppPermissionList> {
    const target = await this.permissionTarget(input.pluginId);
    this.grants.set(target, input);
    return this.grants.list(input.pluginId, target);
  }

  /**
   * Stores the prompt's answers in one write. Only a permission still undecided takes an answer;
   * an invalid batch, including one naming a decided permission, changes nothing.
   */
  async submitPermissions(input: MiniAppPermissionSubmitRequest): Promise<MiniAppPermissionList> {
    const target = await this.permissionTarget(input.pluginId);
    this.grants.submit(target, input);
    return this.grants.list(input.pluginId, target);
  }

  /** Called after an explicit uninstall; a reinstalled package starts from the defaults. */
  forgetPermissions(pluginId: string, source: MiniAppPermissionSource): void {
    this.options.miniAppGrants.deleteMiniAppGrants(pluginId, source);
    this.grants.ledger.endRun(pluginId);
  }

  /** The package that is running decides; the available one only when the Mini App is not running. */
  private async permissionTarget(pluginId: string): Promise<MiniAppPermissionTarget> {
    const host = this.options.host;
    await host.initialize();
    host.assertUsable();
    const target =
      findMiniAppPermissionTarget(host.currentSnapshot, pluginId) ??
      findMiniAppPermissionTarget(await this.options.readAvailableSnapshot(), pluginId);
    if (!target) throw miniAppNotFound();
    return target;
  }

  /**
   * One admission per shared startup: the first caller's `initiator` (default `agent`, which
   * never puts another Mini App to sleep) decides it; later callers join that startup.
   */
  async ensureStarted(
    input: MiniAppActivationInput & { readonly initiator?: MiniAppStartInitiator },
  ): Promise<void> {
    throwIfAborted(input.signal);
    const existing = this.startups.get(input.pluginId);
    if (existing) existing.autostartOnly = false;
    const startup = existing ?? this.beginStartup(input.pluginId, input.initiator ?? 'agent');
    await waitForStartup(startup.promise, input.signal);
  }

  /**
   * Starts an idle Mini App as `agent` (it never puts another Mini App to sleep). Answers false
   * without joining when it already runs or any lifecycle transition is in flight, or when an
   * explicit lifecycle action supersedes the start before it finishes.
   */
  async startIfIdle(input: MiniAppActivationInput): Promise<boolean> {
    throwIfAborted(input.signal);
    if (
      this.isAcceptedMiniAppRunning(input.pluginId) ||
      this.hasInFlightTransition(input.pluginId)
    ) {
      return false;
    }
    const startup = this.beginStartup(input.pluginId, 'agent', true);
    try {
      await waitForStartup(startup.promise, input.signal);
      return true;
    } catch (error) {
      if (!input.signal?.aborted && isCancelledStartup(error, startup.controller.signal.reason)) {
        return false;
      }
      throw error;
    }
  }

  private hasInFlightActivation(pluginId: string): boolean {
    return (
      this.startups.has(pluginId) || (this.inFlightTransitions.get(pluginId)?.activations ?? 0) > 0
    );
  }

  private hasInFlightTransition(pluginId: string): boolean {
    const current = this.inFlightTransitions.get(pluginId);
    return (
      this.startups.has(pluginId) ||
      (current !== undefined && (current.activations > 0 || current.stops > 0))
    );
  }

  private async trackTransition<T>(
    pluginId: string,
    kind: keyof MiniAppInFlightTransitions,
    operation: () => Promise<T>,
  ): Promise<T> {
    const current = this.inFlightTransitions.get(pluginId) ?? { activations: 0, stops: 0 };
    current[kind] += 1;
    this.inFlightTransitions.set(pluginId, current);
    try {
      return await operation();
    } finally {
      current[kind] -= 1;
      if (current.activations === 0 && current.stops === 0) {
        this.inFlightTransitions.delete(pluginId);
      }
    }
  }

  /** Registers the shared startup synchronously so later callers in the same tick see it. */
  private beginStartup(pluginId: string, initiator: MiniAppStartInitiator, autostartOnly = false) {
    const controller = new AbortController();
    const startup: MiniAppStartup = {
      controller,
      autostartOnly,
      promise: this.ensureAcceptedRuntime(pluginId, initiator, controller.signal),
    };
    this.startups.set(pluginId, startup);
    return startup;
  }

  private async ensureAcceptedRuntime(
    pluginId: string,
    initiator: MiniAppStartInitiator,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.options.host.initialize();
      this.options.host.assertUsable();
      throwIfAborted(signal);
      if (!this.isAcceptedMiniAppRunning(pluginId)) {
        await this.activate({ pluginId, startOnly: true, signal, initiator });
      }
    } finally {
      if (this.startups.get(pluginId)?.controller.signal === signal) this.startups.delete(pluginId);
    }
  }

  /**
   * Holds a memory admission while a backend that is not running starts; released when the
   * start settles either way. A full device rejects with BUSY `capacity_busy` before the start.
   * Without a coordinator the Node runtime's own cap still applies.
   */
  private async withAdmission<T>(
    target: { readonly pluginId: string; readonly signal?: AbortSignal | undefined },
    initiator: MiniAppStartInitiator,
    start: () => Promise<T>,
  ): Promise<T> {
    const memory = this.memoryValue;
    if (!memory || this.isAcceptedMiniAppRunning(target.pluginId)) return start();
    const { pluginId, signal } = target;
    const admission = await memory.admit({ pluginId, initiator, ...(signal ? { signal } : {}) });
    try {
      throwIfAborted(signal);
      return await start();
    } finally {
      admission.release();
    }
  }

  cancelPendingStarts(): void {
    for (const startup of this.startups.values()) cancelStartupOwner(startup);
  }

  private async cancelStartup(pluginId: string): Promise<boolean> {
    const startup = this.startups.get(pluginId);
    if (!startup) return false;
    cancelStartupOwner(startup);
    try {
      await startup.promise;
    } catch (error) {
      if (!isCancelledStartup(error, startup.controller.signal.reason)) throw error;
    }
    return true;
  }

  private invalidateChangedStartups(
    snapshot: PluginSnapshot,
    options: PluginPublicationOptions,
  ): void {
    if (options.requiredMiniAppPluginId || options.mcpDiscovery) return;
    const definitions = listEnabledMiniAppDefinitions(snapshot);
    for (const [pluginId, startup] of this.startups) {
      const current = definitions.find(
        ({ candidate }) => candidate.pluginId === pluginId,
      )?.candidate;
      if (!current || (startup.candidate && !sameMiniAppCandidate(current, startup.candidate))) {
        cancelStartupOwner(startup);
      }
    }
  }

  /**
   * Holds one memory admission while a backend that is not running starts. `initiator` defaults
   * to `agent` (agent tool and update paths), which never puts another Mini App to sleep.
   */
  async activate(
    input: MiniAppActivationInput & { readonly initiator?: MiniAppStartInitiator },
  ): Promise<void> {
    return this.trackTransition(input.pluginId, 'activations', async () => {
      if (!input.startOnly && this.startups.get(input.pluginId)?.autostartOnly) {
        await this.cancelStartup(input.pluginId);
      }
      const { initiator = 'agent', ...activation } = input;
      await this.withAdmission(activation, initiator, () => this.activatePublication(activation));
    });
  }

  private async activatePublication(input: MiniAppActivationInput): Promise<void> {
    const participant = this.requireParticipant();
    const host = this.options.host;
    await activateAvailableMiniApp(input, {
      initialize: () => host.initialize(),
      assertUsable: () => host.assertUsable(),
      runExclusive: (operation) => host.runExclusive(operation),
      readAvailableSnapshot: this.options.readAvailableSnapshot,
      isAcceptedCandidateRunning: (candidate) => participant.isAcceptedCandidateRunning(candidate),
      buildContext: (snapshot) => this.buildContext(snapshot),
      currentSnapshot: () => host.currentSnapshot,
      setDesiredSnapshot: this.options.setDesiredSnapshot,
      buildSnapshot: (snapshotInput, buildOptions) =>
        this.buildPublicationSnapshot(snapshotInput, buildOptions),
      prepareStart: (candidate, signal) => {
        const startup = this.startups.get(candidate.pluginId);
        if (startup) startup.candidate = candidate;
        return participant.prepareStart(candidate, signal);
      },
      beginColdStart: (pluginId, source) => this.beginColdStartSource(pluginId, source),
      prepare: (snapshot, publicationOptions) =>
        this.prepareSnapshotPublication(snapshot, publicationOptions),
    });
  }

  private beginColdStartSource(pluginId: string, source: MiniAppPermissionSource): () => void {
    const current = this.startingSources.get(pluginId);
    this.startingSources.set(pluginId, { source, count: (current?.count ?? 0) + 1 });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const active = this.startingSources.get(pluginId);
      if (!active) return;
      if (active.count <= 1) this.startingSources.delete(pluginId);
      else this.startingSources.set(pluginId, { source: active.source, count: active.count - 1 });
    };
  }

  async prepareSnapshotPublication(
    candidate: PluginSnapshot,
    options: PluginPublicationOptions = {},
  ): Promise<void> {
    this.invalidateChangedStartups(candidate, options);
    const previous = this.options.getDesiredSnapshot();
    this.options.setDesiredSnapshot(candidate);
    try {
      this.options.queuePublication(await this.options.preparePublication(candidate, options));
      await options.completion?.promise;
    } catch (error) {
      this.options.setDesiredSnapshot(
        this.recover(error, previous, candidate, this.options.getDesiredSnapshot()),
      );
      throw error;
    }
  }

  async verifyCandidate(candidate: PluginMiniAppCandidate): Promise<boolean> {
    if (this.options.isDisposed()) return false;
    try {
      const packageEntry = await this.options.packageStorage.readLocalMiniAppPackageRoot(
        candidate.packageRoot,
      );
      return (
        packageEntry.plugin.rootPath === candidate.packageRoot &&
        packageEntry.plugin.name === candidate.pluginId &&
        sameMiniAppCandidate(miniAppCandidateFromPackage(packageEntry), candidate)
      );
    } catch {
      return false;
    }
  }

  recover(
    error: unknown,
    previous: PluginSnapshot,
    candidate: PluginSnapshot,
    current: PluginSnapshot,
  ): PluginSnapshot {
    return SupervisedMiniAppPublicationParticipant.recover(error, previous, candidate, current);
  }

  projectAcceptedSnapshot(snapshot: PluginSnapshot, rosterSource?: PluginSnapshot): PluginSnapshot {
    return this.participantValue?.projectAcceptedSnapshot(snapshot, rosterSource) ?? snapshot;
  }

  /** Removes cold runtime contributions when this Host has no Supervisor participant. */
  projectOrdinaryPublication(snapshot: PluginSnapshot): PluginSnapshot {
    if (this.participantValue || listEnabledMiniAppDefinitions(snapshot).length === 0) {
      return snapshot;
    }
    const buildContext = this.buildContext(snapshot);
    if (!buildContext) {
      throw new PluginSystemError(
        'MINIAPP_CATALOG_STALE',
        'Mini App definition catalog cannot be projected for publication',
      );
    }
    return projectColdMiniAppPublication({
      snapshot,
      buildContext,
      buildSnapshot: (input, options) => this.buildPublicationSnapshot(input, options),
    });
  }

  buildPublicationSnapshot(
    input: PluginSnapshotBuildInputs,
    options: PluginSnapshotBuildOptions,
  ): PluginSnapshot {
    const snapshot = buildPluginSnapshotFromInputs({
      builder: this.options.builder,
      snapshotInputs: input,
      buildOptions: options,
      isLocalEnabled: this.options.isLocalEnabled,
    });
    this.recordBuildContext(snapshot, { input, options });
    this.options.recordReservations(snapshot, input.reservations);
    return snapshot;
  }

  recordBuildContext(snapshot: PluginSnapshot, context: MiniAppSnapshotBuildContext): void {
    this.buildContexts.set(snapshot, context);
    this.participantValue?.recordBuildContext(snapshot, context);
  }

  materializeBuildContext(snapshot: PluginSnapshot, fallback?: PluginSnapshot): void {
    const context =
      this.buildContext(snapshot) ?? (fallback ? this.buildContext(fallback) : undefined);
    if (context) this.recordBuildContext(snapshot, context);
  }

  inheritBuildContext(source: PluginSnapshot, target: PluginSnapshot): void {
    const context = this.buildContext(source);
    if (context) this.recordBuildContext(target, context);
  }

  private buildContext(snapshot: PluginSnapshot): MiniAppSnapshotBuildContext | undefined {
    return this.participantValue?.buildContext(snapshot) ?? this.buildContexts.get(snapshot);
  }

  private requireParticipant(): SupervisedMiniAppPublicationParticipant {
    if (this.participantValue) return this.participantValue;
    throw new PluginSystemError(
      'MINIAPP_PUBLICATION_NOT_ATTACHED',
      'Mini App publication participant is not attached',
    );
  }

  bindRestartCancellation(publication: PendingPluginPublication, removePending: () => void): void {
    publication.bindMiniAppRestartCancellation?.(removePending);
  }

  normalizePreparationError(
    error: unknown,
    prepared: PreparedPluginPublication | undefined,
  ): unknown {
    if (isSupervisedBusyError(error)) {
      return normalizeSupervisedPreparationError(error);
    }
    return normalizeMiniAppPreparationError(error, prepared?.participant);
  }

  async close(): Promise<void> {
    this.runtimeExitSubscription?.();
    this.runtimeExitSubscription = undefined;
    this.cancelPendingStarts();
    await runAllFinally([
      ...[...this.startups.values()].map((startup) => async () => {
        try {
          await startup.promise;
        } catch (error) {
          if (!isCancelledStartup(error, startup.controller.signal.reason)) throw error;
        }
      }),
      () => this.participantValue?.close(),
    ]);
  }
}

function cancelStartupOwner(startup: MiniAppStartup): void {
  // A newer Supervisor preparation must be able to drain this cancelled owner.
  startup.controller.abort(new MiniAppError('SUPERSEDED', 'Mini App startup was superseded'));
}

function isCancelledStartup(error: unknown, reason: unknown): boolean {
  return (
    error === reason ||
    (error instanceof PluginSystemError &&
      error.code === 'MINIAPP_PREPARATION_FAILED' &&
      error.cause === reason)
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error('Mini App action aborted');
  error.name = 'AbortError';
  throw error;
}

async function waitForStartup(startup: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return startup;
  throwIfAborted(signal);
  let abort!: () => void;
  const cancellation = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    await Promise.race([startup, cancellation]);
    throwIfAborted(signal);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function miniAppNotFound(): PluginSystemError {
  return new PluginSystemError('MINIAPP_NOT_FOUND', 'Mini App is not installed or not enabled');
}
