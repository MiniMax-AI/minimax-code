import { randomUUID } from 'node:crypto';

import type {
  MiniAppCandidate,
  MiniAppLaunchCredential,
  MiniAppNodeRuntime,
  MiniAppPreparationOptions,
  MiniAppPublishedView,
  MiniAppStopOptions,
  MiniAppStatus,
  MiniAppSupervisor,
  MiniAppSupervisorOptions,
  PreparedMiniAppDisableTransition,
  PreparedMiniAppStopTransition,
  PreparedMiniAppTransition,
} from '../contracts.js';
import type { MiniAppMemoryHostEventCode } from '../memory/contracts.js';
import * as cleanup from './cleanup-settlement.js';
import * as errors from '../errors.js';
import { MiniAppError } from '../errors.js';
import {
  assertGenerationRunCurrent,
  assertReusableRuntimeCurrent,
  isReusableGeneration,
  type MiniAppGeneration as Generation,
  persistedState,
  publishedView,
  requireActiveGeneration,
  runtimeLoopbackToken,
} from './supervisor-generation.js';
import {
  assertColdStartupAvailable,
  capturePublicationMemory,
  createSupervisorPreparation,
  disablePreparationCancellation,
  disableRolledBackError,
  explicitStartRequiredJson,
  persistedErrorDetail,
  persistExplicitStartFence,
  type PublicationMemoryCollections,
  type PublicationMemorySnapshot,
  removeRetiringGeneration,
  restorePublicationMemory,
  restorePublicationPersistence,
  rollbackCommittedGeneration,
  type SupervisorPreparation as Preparation,
} from './supervisor-transition.js';
import { SupervisorCutoverCoordinator } from './supervisor-cutover.js';
import { MiniAppSupervisorDiagnostics } from './supervisor-diagnostics.js';
import { type RunStartAttempt, SupervisorRunTracker } from './supervisor-runs.js';
import { statusFor, type StatusProjectionState } from './supervisor-status.js';

interface ReusableRuntime {
  readonly generation: Generation;
  readonly runtime: MiniAppNodeRuntime;
}

/** `attempt` holds the run for a start (`forceStart` or `startIfCold`) and is absent otherwise. */
type OwnedPreparationOptions = MiniAppPreparationOptions & {
  readonly attempt: RunStartAttempt | undefined;
};

/** Every step before the start call checks for cancellation, so a cancelled attempt never starts. */
function abandonOnAbort(attempt: RunStartAttempt, signal: AbortSignal): void {
  if (signal.aborted) attempt.abandon();
  else signal.addEventListener('abort', attempt.abandon, { once: true });
}

export class DefaultMiniAppSupervisor implements MiniAppSupervisor {
  private readonly active = new Map<string, Generation>();
  private readonly retiring = new Map<string, Generation[]>();
  private readonly disabled = new Set<string>();
  private readonly cold = new Set<string>();
  private readonly preparations = new Map<string, Preparation>();
  private readonly failures = new Map<string, string>();
  private readonly quarantined = new Set<string>();
  private readonly explicitlyStopped = new Set<string>();
  private readonly quiescing = new Map<string, Preparation>();
  private readonly pendingRuntimeOperations = new Map<string, number>();
  private readonly publicationMemory: PublicationMemoryCollections = {
    disabled: this.disabled,
    cold: this.cold,
    quarantined: this.quarantined,
    failures: this.failures,
    explicitlyStopped: this.explicitlyStopped,
  };
  private readonly diagnostics: MiniAppSupervisorDiagnostics;
  private readonly observations = new Set<Promise<void>>();
  private readonly runtimeExitListeners = new Set<(event: { readonly pluginId: string }) => void>();
  private readonly cutover: SupervisorCutoverCoordinator;
  private readonly runs: SupervisorRunTracker;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  readonly capacity = () => this.options.nodeRuntime.capacity();

  constructor(private readonly options: MiniAppSupervisorOptions) {
    this.diagnostics = new MiniAppSupervisorDiagnostics({
      nowMs: () => this.nowMs(),
      ...(options.logger ? { logger: options.logger } : {}),
      ...(options.logCapacity !== undefined ? { logCapacity: options.logCapacity } : {}),
    });
    this.cutover = new SupervisorCutoverCoordinator({
      active: this.active,
      retiring: this.retiring,
      quiescing: this.quiescing,
      explicitlyStopped: this.explicitlyStopped,
      stateStore: options.stateStore,
      nowMs: () => this.nowMs(),
      isClosed: () => this.closed,
      assertCurrentPreparation: (pluginId, preparation) =>
        this.assertCurrentPreparation(pluginId, preparation),
      quarantineCleanupFailure: (pluginId, error) => this.quarantineCleanupFailure(pluginId, error),
    });
    this.runs = new SupervisorRunTracker({
      onListenerFailure: (pluginId, error) =>
        options.logger?.error({ pluginId, error }, 'Mini App run-end listener failed'),
    });
  }

  async ready(): Promise<void> {
    this.assertOpen();
    for (const state of this.options.stateStore.list()) {
      this.cold.add(state.pluginId);
      const persistedError = persistedErrorDetail(state.lastErrorJson);
      if (persistedError.requiresExplicitStart) {
        this.explicitlyStopped.add(state.pluginId);
        if (persistedError.code) this.failures.set(state.pluginId, persistedError.code);
      }
    }
  }

  prepare(
    candidate: MiniAppCandidate,
    options: MiniAppPreparationOptions = {},
  ): Promise<PreparedMiniAppTransition> {
    this.assertOpen();
    if (options.forceStart && options.startIfCold) {
      throw new TypeError('MiniApp preparation cannot combine forceStart and startIfCold');
    }
    const existing = this.preparations.get(candidate.pluginId);
    if (options.startIfCold && existing) {
      throw new MiniAppError('BUSY', 'MiniApp start cannot supersede an owned preparation', {
        busyReason: 'operation_busy',
      });
    }
    const preparation = createSupervisorPreparation(options.signal);
    this.preparations.set(candidate.pluginId, preparation);
    const prepare = (attempt?: RunStartAttempt) =>
      this.prepareAfterSuperseding(candidate, { ...options, attempt }, preparation, existing);
    // A start holds the run from here, before it supersedes or stops the backend it replaces.
    preparation.promise =
      options.forceStart || options.startIfCold
        ? this.runs.attempt(candidate.pluginId, (attempt) => {
            abandonOnAbort(attempt, preparation.controller.signal);
            return prepare(attempt);
          })
        : prepare();
    return preparation.promise as Promise<PreparedMiniAppTransition>;
  }

  private async prepareAfterSuperseding(
    candidate: MiniAppCandidate,
    options: OwnedPreparationOptions,
    preparation: Preparation,
    existing: Preparation | undefined,
  ): Promise<PreparedMiniAppTransition> {
    if (existing) {
      existing.controller.abort(
        new MiniAppError('SUPERSEDED', 'Mini App transition was superseded'),
      );
      try {
        const transition = await existing.promise;
        await transition.rollback();
      } catch (error) {
        if (!(error instanceof MiniAppError) || error.code !== 'SUPERSEDED') {
          options.attempt?.abandon();
          this.clearPreparation(candidate.pluginId, preparation);
          throw error;
        }
      } finally {
        existing.unlinkSignal();
      }
    }
    return this.prepareOwned(candidate, options, preparation);
  }

  private async prepareOwned(
    candidate: MiniAppCandidate,
    options: OwnedPreparationOptions,
    preparation: Preparation,
  ): Promise<PreparedMiniAppTransition> {
    let miniAppGeneration: string;
    let reusable: ReusableRuntime | undefined;
    let runtime: MiniAppNodeRuntime | undefined;
    let ownsRuntime = false;
    let crossedPonr = options.forceStart === true && this.explicitlyStopped.has(candidate.pluginId);
    try {
      miniAppGeneration = this.makeMiniAppGeneration();
      this.assertCurrentPreparation(candidate.pluginId, preparation);
      if (this.quarantined.has(candidate.pluginId)) {
        throw new MiniAppError('QUARANTINED', 'Mini App cleanup ownership is unproven');
      }
      await this.verifyCandidate(candidate, 'Mini App candidate changed during prepare');
      this.assertCurrentPreparation(candidate.pluginId, preparation);
      reusable = options.forceStart === true ? undefined : this.findReusableRuntime(candidate);
      runtime = await this.prepareCandidateRuntime(candidate, preparation, {
        miniAppGeneration,
        reusable,
        attempt: options.attempt,
        startIfCold: options.startIfCold === true,
        deadlineMs: this.resolveDrainDeadline(options.deadlineMs),
        onPonr: () => {
          crossedPonr = true;
        },
      });
      ownsRuntime = Boolean(runtime && !reusable);
      this.assertCurrentPreparation(candidate.pluginId, preparation);
      await this.verifyCandidate(candidate, 'Mini App candidate changed during readiness');
      this.assertCurrentPreparation(candidate.pluginId, preparation);
    } catch (error) {
      // Before its start, the attempt ends here; after it, its hold already ended as start settled.
      options.attempt?.abandon();
      const failure = await cleanup.withPendingRuntimeOperation(
        this.pendingRuntimeOperations,
        candidate.pluginId,
        async () => {
          this.clearPreparation(candidate.pluginId, preparation);
          const reason = preparation.controller.signal.reason;
          const cleanupFailed = this.quarantineCleanupFailure(candidate.pluginId, error);
          const primary = cleanupFailed || !(reason instanceof Error) ? error : reason;
          return cleanup.selectFailureAfterCleanup(primary, () =>
            this.cleanupOrQuarantine(candidate.pluginId, ownsRuntime ? runtime : undefined),
          );
        },
      );
      if (crossedPonr && !errors.isMiniAppExpectedCancellation(errors.miniAppErrorCode(failure))) {
        this.recordFailure(candidate.pluginId, errors.miniAppErrorCode(failure));
      }
      throw failure;
    }
    const target = publishedView(candidate, miniAppGeneration, runtime);
    let state: 'prepared' | 'committed' | 'rolled-back' = 'prepared';
    const commitOwner: { promise?: Promise<MiniAppPublishedView> } = {};
    let retiredGeneration: Generation | undefined;
    let committedGeneration: Generation | undefined;
    let previousGeneration: Generation | undefined;
    let previousAccepting = false;
    let persistenceCompensation: (() => void) | undefined;
    let memorySnapshot: PublicationMemorySnapshot | undefined;
    let finalized = false;
    return {
      candidate,
      target,
      ...runtimeLoopbackToken(runtime),
      willPublishCold: !runtime,
      commit: async () => {
        this.assertOpen();
        this.assertCurrentPreparation(candidate.pluginId, preparation);
        if (state === 'rolled-back') {
          throw new MiniAppError('SUPERSEDED', 'Mini App transition was rolled back');
        }
        if (commitOwner.promise) return commitOwner.promise;
        return cleanup.startOwnedOperation(commitOwner, async () => {
          try {
            assertReusableRuntimeCurrent(this.active, candidate, reusable);
            const previous = this.active.get(candidate.pluginId);
            previousGeneration = previous;
            previousAccepting = previous?.accepting ?? false;
            memorySnapshot = capturePublicationMemory(this.publicationMemory, candidate.pluginId);
            persistenceCompensation = await cleanup.acceptAndAdmitRuntime({
              accept: () => this.acceptPreparedRuntime(candidate, runtime, ownsRuntime),
              retirementOwners: () => this.retiring.get(candidate.pluginId) ?? [],
              isQuarantined: () => this.quarantined.has(candidate.pluginId),
              assertCurrent: () => this.assertCurrentPreparation(candidate.pluginId, preparation),
              admit: () => {
                retiredGeneration = this.publishPreparedGeneration({
                  candidate,
                  target,
                  runtime,
                  reusable,
                });
                committedGeneration = this.active.get(candidate.pluginId);
              },
              shouldCompensate: () => this.active.get(candidate.pluginId) === previous,
              cleanup: () =>
                this.cleanupOrQuarantine(candidate.pluginId, ownsRuntime ? runtime : undefined),
            });
          } catch (error) {
            state = 'rolled-back';
            this.clearPreparation(candidate.pluginId, preparation);
            throw error;
          }
          state = 'committed';
          this.clearPreparation(candidate.pluginId, preparation);
          return target;
        });
      },
      rollback: () =>
        cleanup.withPendingRuntimeOperation(
          this.pendingRuntimeOperations,
          candidate.pluginId,
          async () => {
            if (commitOwner.promise) await commitOwner.promise;
            if (state === 'prepared') {
              state = 'rolled-back';
              this.clearPreparation(candidate.pluginId, preparation);
              await this.cleanupOrQuarantine(candidate.pluginId, ownsRuntime ? runtime : undefined);
              return;
            }
            if (
              state !== 'committed' ||
              finalized ||
              !committedGeneration ||
              !memorySnapshot ||
              !persistenceCompensation
            ) {
              return;
            }
            const rollbackSnapshot = memorySnapshot;
            try {
              await rollbackCommittedGeneration({
                pluginId: candidate.pluginId,
                active: this.active,
                retiring: this.retiring,
                committedGeneration,
                previousGeneration,
                previousAccepting,
                persistenceCompensation,
                restoreMemory: () => {
                  this.cutover.ownershipChanged(candidate.pluginId);
                  restorePublicationMemory(
                    this.publicationMemory,
                    candidate.pluginId,
                    rollbackSnapshot,
                  );
                },
                reusableGeneration: reusable?.generation,
                runtimeWasReused: Boolean(reusable),
                cleanupRuntime: (ownedRuntime) =>
                  this.cleanupOrQuarantine(candidate.pluginId, ownedRuntime),
              });
            } finally {
              state = 'rolled-back';
            }
          },
        ),
      finalize: async () => {
        if (state !== 'committed' || finalized) return;
        finalized = true;
        if (!retiredGeneration) return;
        retiredGeneration.retirementPendingFinalization = false;
        await this.removeRetiredIfDrained(candidate.pluginId, retiredGeneration);
      },
    };
  }

  private async prepareCandidateRuntime(
    candidate: MiniAppCandidate,
    preparation: Preparation,
    options: {
      readonly miniAppGeneration: string;
      readonly reusable: ReusableRuntime | undefined;
      readonly attempt: RunStartAttempt | undefined;
      readonly startIfCold: boolean;
      readonly deadlineMs: number;
      readonly onPonr: () => void;
    },
  ): Promise<MiniAppNodeRuntime | undefined> {
    if (options.reusable) {
      // The reused backend is live and holds the run; this attempt starts nothing.
      options.attempt?.abandon();
      return options.reusable.runtime;
    }
    const { attempt } = options;
    if (!attempt) return undefined;
    if (options.startIfCold) {
      assertColdStartupAvailable(this.cutover.runtimeOwners(candidate.pluginId));
    }
    for (const generation of this.cutover.runtimeOwners(candidate.pluginId)) {
      await this.cutover.prepare({
        pluginId: candidate.pluginId,
        generation,
        preparation,
        deadlineMs: options.deadlineMs,
        validate: async () => {
          this.assertCurrentPreparation(candidate.pluginId, preparation);
          await this.verifyCandidate(candidate, 'Mini App candidate changed before cutover');
          this.assertCurrentPreparation(candidate.pluginId, preparation);
        },
        onPonr: options.onPonr,
        abandonStart: attempt.abandon,
      });
    }
    // A cancelled attempt has already abandoned its start, so it must not reach it.
    this.assertCurrentPreparation(candidate.pluginId, preparation);
    return this.diagnostics.prepare(
      {
        candidate,
        processGeneration: this.makeProcessGeneration(),
        signal: preparation.controller.signal,
      },
      options.miniAppGeneration,
      // Innermost, so the tracker holds the runtime before diagnostics does.
      (input) => attempt.start(() => this.options.nodeRuntime.prepare(input)),
    );
  }

  private async acceptPreparedRuntime(
    candidate: MiniAppCandidate,
    runtime: MiniAppNodeRuntime | undefined,
    ownsRuntime: boolean,
  ): Promise<() => void> {
    return cleanup.acceptRuntimePersistence({
      quarantined: this.quarantined.has(candidate.pluginId),
      readPrevious: () => this.options.stateStore.read(candidate.pluginId),
      writeAccepted: (previous) => {
        const accepted = persistedState(candidate, runtime, this.nowMs());
        this.options.stateStore.write(
          !runtime && this.explicitlyStopped.has(candidate.pluginId)
            ? {
                ...accepted,
                lastErrorJson: explicitStartRequiredJson(previous?.lastErrorJson),
              }
            : accepted,
        );
      },
      restore: (previous) => this.restorePersistedState(candidate.pluginId, previous),
      ...(ownsRuntime ? { activate: () => runtime?.hostConnectorSession?.activate() } : {}),
      cleanup: () =>
        this.cleanupOrQuarantine(candidate.pluginId, ownsRuntime ? runtime : undefined),
    });
  }

  private async cleanupOrQuarantine(
    pluginId: string,
    runtime: MiniAppNodeRuntime | undefined,
  ): Promise<void> {
    try {
      await cleanup.cleanupRuntime(runtime);
    } catch (error) {
      this.quarantineCleanupFailure(pluginId, error);
      throw error;
    }
  }

  private quarantineCleanupFailure(pluginId: string, error: unknown): boolean {
    if (!errors.isMiniAppCleanupUnproven(error)) return false;
    this.quarantined.add(pluginId);
    this.recordFailure(pluginId, 'CLEANUP_UNPROVEN');
    return true;
  }

  private publishPreparedGeneration(input: {
    readonly candidate: MiniAppCandidate;
    readonly target: MiniAppPublishedView;
    readonly runtime: MiniAppNodeRuntime | undefined;
    readonly reusable: ReusableRuntime | undefined;
  }): Generation | undefined {
    const { candidate, target, runtime, reusable } = input;
    const previous = this.active.get(candidate.pluginId);
    if (previous) {
      if (reusable?.generation === previous) previous.runtime = undefined;
      this.addRetiring(previous, true);
    }
    this.active.set(candidate.pluginId, {
      candidate,
      view: target,
      accepting: Boolean(runtime),
      ...(runtime ? { runtime } : {}),
    });
    if (runtime && !reusable) this.observeRuntime(candidate.pluginId, runtime);
    if (runtime || !this.explicitlyStopped.has(candidate.pluginId)) {
      this.failures.delete(candidate.pluginId);
    }
    this.quarantined.delete(candidate.pluginId);
    this.disabled.delete(candidate.pluginId);
    this.cold.delete(candidate.pluginId);
    if (runtime) this.explicitlyStopped.delete(candidate.pluginId);
    return previous;
  }

  private findReusableRuntime(candidate: MiniAppCandidate): ReusableRuntime | undefined {
    const generation = this.active.get(candidate.pluginId);
    if (!generation || !isReusableGeneration(generation, candidate)) return undefined;
    return { generation, runtime: generation.runtime };
  }

  recordMemoryEvent(pluginId: string, code: MiniAppMemoryHostEventCode): void {
    this.diagnostics.recordMemoryEvent(pluginId, code);
  }

  assertCurrentRun(input: { readonly pluginId: string; readonly runId: string }): undefined {
    return assertGenerationRunCurrent({
      active: this.active,
      pluginId: input.pluginId,
      runId: input.runId,
      unavailable:
        this.closed || this.disabled.has(input.pluginId) || this.quarantined.has(input.pluginId),
    });
  }

  launchCredential(pluginId: string): MiniAppLaunchCredential | undefined {
    if (this.closed || this.disabled.has(pluginId) || this.quarantined.has(pluginId)) {
      return undefined;
    }
    const generation = this.active.get(pluginId);
    const runtime = generation?.accepting ? generation.runtime : undefined;
    if (!runtime || generation?.view.processGeneration !== runtime.processGeneration) {
      return undefined;
    }
    return {
      processGeneration: runtime.processGeneration,
      origin: runtime.origin,
      loopbackToken: runtime.loopbackToken,
    };
  }

  servingToolGrant(
    pluginId: string,
  ): { readonly declared: boolean; readonly processGeneration: string } | undefined {
    if (this.closed || this.disabled.has(pluginId) || this.quarantined.has(pluginId)) {
      return undefined;
    }
    const generation = this.active.get(pluginId);
    const runtime = generation?.accepting ? generation.runtime : undefined;
    const processGeneration = generation?.view.processGeneration;
    if (!runtime || !processGeneration || processGeneration !== runtime.processGeneration) {
      return undefined;
    }
    return {
      declared: generation.candidate.toolPolicy?.kind === 'allowlist',
      processGeneration,
    };
  }

  prepareStop(
    pluginId: string,
    options: MiniAppStopOptions = {},
  ): Promise<PreparedMiniAppStopTransition> {
    this.assertOpen();
    const existing = this.preparations.get(pluginId);
    const preparation = createSupervisorPreparation(options.signal);
    this.preparations.set(pluginId, preparation);
    preparation.promise = this.prepareStopAfterSuperseding(
      pluginId,
      options,
      preparation,
      existing,
    );
    return preparation.promise as Promise<PreparedMiniAppStopTransition>;
  }

  private async prepareStopAfterSuperseding(
    pluginId: string,
    options: MiniAppStopOptions,
    preparation: Preparation,
    existing: Preparation | undefined,
  ): Promise<PreparedMiniAppStopTransition> {
    if (existing) {
      existing.controller.abort(
        new MiniAppError('SUPERSEDED', 'Mini App transition was superseded'),
      );
      try {
        const transition = await existing.promise;
        await transition.rollback();
      } catch (error) {
        if (!(error instanceof MiniAppError) || error.code !== 'SUPERSEDED') {
          this.clearPreparation(pluginId, preparation);
          throw error;
        }
      } finally {
        existing.unlinkSignal();
      }
    }
    return this.prepareStopOwned(pluginId, options, preparation);
  }

  private async prepareStopOwned(
    pluginId: string,
    options: MiniAppStopOptions,
    preparation: Preparation,
  ): Promise<PreparedMiniAppStopTransition> {
    let crossedPonr = false;
    let generation: Generation;
    try {
      this.assertCurrentPreparation(pluginId, preparation);
      if (this.quarantined.has(pluginId)) {
        throw new MiniAppError('QUARANTINED', 'Mini App cleanup ownership is unproven');
      }
      generation = requireActiveGeneration(this.active, pluginId);
      if (generation.runtime) {
        await this.cutover.prepare({
          pluginId,
          generation,
          preparation,
          deadlineMs: this.resolveDrainDeadline(options.deadlineMs),
          validate: async () => undefined,
          onPonr: () => {
            crossedPonr = true;
          },
          abandonStart: () => undefined,
        });
      } else {
        persistExplicitStartFence(this.options.stateStore, pluginId, this.nowMs());
        this.explicitlyStopped.add(pluginId);
        generation.accepting = false;
      }
      this.assertCurrentPreparation(pluginId, preparation);
    } catch (error) {
      this.clearPreparation(pluginId, preparation);
      if (crossedPonr && !errors.isMiniAppExpectedCancellation(errors.miniAppErrorCode(error))) {
        this.recordFailure(pluginId, errors.miniAppErrorCode(error));
      }
      throw error;
    }
    const target = generation.view;
    let state: 'prepared' | 'committed' | 'rolled-back' = 'prepared';
    return {
      pluginId,
      target,
      commit: async () => {
        if (state === 'committed') return target;
        this.assertOpen();
        if (state === 'rolled-back') {
          throw new MiniAppError('SUPERSEDED', 'Mini App stop was rolled back');
        }
        this.assertCurrentPreparation(pluginId, preparation);
        if (this.active.get(pluginId) !== generation || generation.runtime) {
          throw new MiniAppError('SUPERSEDED', 'Mini App changed before stop commit');
        }
        state = 'committed';
        this.clearPreparation(pluginId, preparation);
        return target;
      },
      rollback: async () => {
        if (state === 'rolled-back') return;
        state = 'rolled-back';
        this.clearPreparation(pluginId, preparation);
      },
      finalize: async () => undefined,
    };
  }

  async stop(pluginId: string, options: MiniAppStopOptions = {}): Promise<void> {
    const transition = await this.prepareStop(pluginId, options);
    await transition.commit();
    await transition.finalize();
  }

  async prepareDisable(pluginId: string): Promise<PreparedMiniAppDisableTransition> {
    let state: 'prepared' | 'committed' | 'rolled-back' = 'prepared';
    const commitOwner: { promise?: Promise<void> } = {};
    let previousGeneration: Generation | undefined;
    let previousAccepting = false;
    let previousState: ReturnType<MiniAppSupervisorOptions['stateStore']['read']>;
    let memorySnapshot: PublicationMemorySnapshot | undefined;
    let finalized = false;
    return {
      pluginId,
      commit: () => {
        if (state === 'rolled-back') {
          return Promise.reject(disableRolledBackError());
        }
        if (state === 'committed') return Promise.resolve();
        if (commitOwner.promise) return commitOwner.promise;
        return cleanup.startOwnedOperation(commitOwner, async () => {
          this.assertOpen();
          await this.cancelPreparation(pluginId, disablePreparationCancellation());
          if (state !== 'prepared') throw disableRolledBackError();
          previousGeneration = this.active.get(pluginId);
          previousAccepting = previousGeneration?.accepting ?? false;
          previousState = this.options.stateStore.read(pluginId);
          memorySnapshot = capturePublicationMemory(this.publicationMemory, pluginId);
          try {
            this.options.stateStore.remove(pluginId);
          } catch (cause) {
            throw new MiniAppError(
              'PERSISTENCE_WRITE_FAILED',
              'Mini App disable state could not be persisted',
              { cause },
            );
          }
          if (previousGeneration) {
            this.active.delete(pluginId);
            this.addRetiring(previousGeneration, true);
          }
          this.cold.delete(pluginId);
          this.explicitlyStopped.delete(pluginId);
          this.disabled.add(pluginId);
          state = 'committed';
        });
      },
      rollback: async () => {
        if (commitOwner.promise) await commitOwner.promise;
        if (state === 'prepared') {
          state = 'rolled-back';
          return;
        }
        if (state !== 'committed' || finalized || !memorySnapshot) return;
        if (previousGeneration) {
          removeRetiringGeneration(this.retiring, pluginId, previousGeneration);
          previousGeneration.accepting = previousAccepting;
          this.active.set(pluginId, previousGeneration);
          this.cutover.ownershipChanged(pluginId);
        }
        restorePublicationMemory(this.publicationMemory, pluginId, memorySnapshot);
        this.restorePersistedState(pluginId, previousState);
        state = 'rolled-back';
      },
      finalize: async () => {
        if (state !== 'committed' || finalized) return;
        finalized = true;
        if (!previousGeneration) return;
        previousGeneration.retirementPendingFinalization = false;
        await this.removeRetiredIfDrained(pluginId, previousGeneration);
      },
    };
  }

  async disable(pluginId: string): Promise<void> {
    this.assertOpen();
    const disableReason = new MiniAppError('DISABLED', 'Mini App was disabled');
    const generation = this.active.get(pluginId);
    if (generation) generation.accepting = false;
    const settlement = await cleanup.settleDisableCleanup({
      preparation: this.cancelPreparation(pluginId, disableReason),
      cleanupGeneration: async () => {
        const current = this.active.get(pluginId) ?? generation;
        if (!current) return;
        this.active.delete(pluginId);
        this.addRetiring(current);
        await this.removeRetiredIfDrained(pluginId, current);
      },
      timeoutMs: this.options.closeTimeoutMs ?? 5_000,
    });
    for (const timeout of settlement.timeouts) this.quarantineCleanupFailure(pluginId, timeout);
    const stateRemoval = await cleanup.captureOperation(() =>
      this.options.stateStore.remove(pluginId),
    );
    if (stateRemoval.status === 'fulfilled') {
      this.cold.delete(pluginId);
      this.explicitlyStopped.delete(pluginId);
      this.disabled.add(pluginId);
    }
    cleanup.throwPrioritizedCleanupFailure(settlement.proofResults, settlement.generationResults, [
      stateRemoval,
    ]);
  }

  canReusePreparedPackage(input: {
    readonly pluginId: string;
    readonly packageDigest: string;
    readonly clientDigest: string;
    readonly nodeDigest: string;
  }): boolean {
    const state = this.options.stateStore.read(input.pluginId);
    return Boolean(
      state &&
      state.acceptedSourceDigest === input.packageDigest &&
      state.clientDigest === input.clientDigest &&
      state.nodeDigest === input.nodeDigest &&
      persistedErrorDetail(state.lastErrorJson).code !== 'PERSISTENCE_COMPENSATION_FAILED',
    );
  }

  hasRuntimeCustody(pluginId: string): boolean {
    return (
      this.closed ||
      this.active.has(pluginId) ||
      this.preparations.has(pluginId) ||
      this.quiescing.has(pluginId) ||
      (this.retiring.get(pluginId)?.length ?? 0) > 0 ||
      this.quarantined.has(pluginId) ||
      this.pendingRuntimeOperations.has(pluginId)
    );
  }

  inspect(pluginId?: string): readonly MiniAppStatus[] {
    const ids = pluginId
      ? [pluginId]
      : [
          ...new Set([
            ...this.active.keys(),
            ...this.retiring.keys(),
            ...this.disabled,
            ...this.cold,
            ...this.preparations.keys(),
            ...this.failures.keys(),
            ...this.quarantined,
            ...this.diagnostics.pluginIds(),
          ]),
        ];
    const statusState: StatusProjectionState = {
      active: this.active,
      retiring: this.retiring,
      failures: this.failures,
      quarantined: this.quarantined,
      disabled: this.disabled,
      preparations: this.preparations,
      cold: this.cold,
    };
    return ids.map((id) => statusFor(statusState, this.diagnostics, id));
  }

  onRuntimeExit(listener: (event: { readonly pluginId: string }) => void): () => void {
    this.runtimeExitListeners.add(listener);
    return () => {
      this.runtimeExitListeners.delete(listener);
    };
  }

  onRunEnded(listener: (event: { readonly pluginId: string }) => void): () => void {
    return this.runs.onEnded(listener);
  }

  close(): Promise<void> {
    this.closePromise ??= this.closeOwned();
    return this.closePromise;
  }

  private async closeOwned(): Promise<void> {
    this.closed = true;
    const closeReason = new MiniAppError('CLOSED', 'Mini App Supervisor is closed');
    const pendingPreparations = [...this.preparations.entries()];
    for (const [, preparation] of pendingPreparations) {
      preparation.controller.abort(closeReason);
    }
    const knownGenerations = new Set([
      ...this.active.values(),
      ...[...this.retiring.values()].flatMap((entries) => entries),
    ]);
    const settlement = await cleanup.settleSupervisorClose({
      preparations: pendingPreparations.map(([pluginId, preparation]) => ({
        pluginId,
        promise: preparation.promise,
      })),
      generations: [...knownGenerations],
      timeoutMs: this.options.closeTimeoutMs ?? 5_000,
      onPreparationFailure: (pluginId, error) => {
        if (!this.quarantineCleanupFailure(pluginId, error)) {
          this.recordFailure(pluginId, errors.miniAppErrorCode(error));
        }
      },
    });
    if (settlement.timeout) {
      const pluginIds = new Set([
        ...pendingPreparations.map(([pluginId]) => pluginId),
        ...[...knownGenerations].map((generation) => generation.candidate.pluginId),
      ]);
      for (const pluginId of pluginIds) {
        this.quarantineCleanupFailure(pluginId, settlement.timeout);
      }
      throw settlement.timeout;
    }
    this.active.clear();
    this.retiring.clear();
    errors.assertMiniAppCleanupsProven(settlement.results);
    cleanup.throwUnexpectedCleanupFailure(settlement.results);
  }

  private addRetiring(generation: Generation, pendingFinalization = false): void {
    generation.accepting = false;
    generation.retirementPendingFinalization ||= pendingFinalization;
    const entries = this.retiring.get(generation.candidate.pluginId) ?? [];
    entries.push(generation);
    this.retiring.set(generation.candidate.pluginId, entries);
  }

  private removeRetiredIfDrained(pluginId: string, generation: Generation): Promise<void> {
    if (generation.retirementPendingFinalization) return Promise.resolve();
    if (!(this.retiring.get(pluginId) ?? []).includes(generation)) return Promise.resolve();
    generation.retirementPromise ??= this.cleanupRetiredGeneration(pluginId, generation);
    return generation.retirementPromise;
  }

  private async cleanupRetiredGeneration(pluginId: string, generation: Generation): Promise<void> {
    try {
      await cleanup.cleanupRuntime(generation.runtime);
      removeRetiringGeneration(this.retiring, pluginId, generation);
    } catch (error) {
      if (!errors.isMiniAppCleanupUnproven(error) && errors.isMiniAppRootTerminationProven(error)) {
        generation.runtime = undefined;
        generation.view = publishedView(
          generation.candidate,
          generation.view.miniAppGeneration,
          undefined,
        );
        removeRetiringGeneration(this.retiring, pluginId, generation);
      }
      if (!this.quarantineCleanupFailure(pluginId, error)) {
        this.recordFailure(pluginId, errors.miniAppErrorCode(error));
      }
      throw error;
    } finally {
      this.cutover.ownershipChanged(pluginId);
    }
  }

  private recordFailure(pluginId: string, code: string): void {
    this.failures.set(pluginId, code);
    try {
      const state = this.options.stateStore.read(pluginId);
      if (!state) return;
      this.options.stateStore.write({
        ...state,
        lastErrorJson: this.explicitlyStopped.has(pluginId)
          ? explicitStartRequiredJson(state.lastErrorJson, code)
          : JSON.stringify({ code }),
        updatedAtMs: Math.max(this.nowMs(), state.updatedAtMs),
      });
    } catch {
      // Runtime failure identity remains observable in memory when persistence is unavailable.
    }
  }

  private restorePersistedState(
    pluginId: string,
    previous: ReturnType<MiniAppSupervisorOptions['stateStore']['read']>,
  ): void {
    restorePublicationPersistence({
      stateStore: this.options.stateStore,
      pluginId,
      previous:
        previous && this.explicitlyStopped.has(pluginId)
          ? {
              ...previous,
              lastErrorJson: explicitStartRequiredJson(previous.lastErrorJson),
            }
          : previous,
      onFailure: (failure) => {
        this.quarantined.add(pluginId);
        this.recordFailure(pluginId, failure.code);
      },
    });
  }

  private async cancelPreparation(pluginId: string, reason: MiniAppError): Promise<void> {
    const preparation = this.preparations.get(pluginId);
    if (!preparation) return;
    preparation.controller.abort(reason);
    try {
      await cleanup.settlePreparedTransitionCleanup(
        preparation.promise,
        this.options.closeTimeoutMs ?? 5_000,
      );
    } catch (error) {
      if (!errors.isMiniAppCleanupUnproven(error)) {
        this.recordFailure(pluginId, errors.miniAppErrorCode(error));
        throw error;
      }
      this.clearPreparation(pluginId, preparation);
      this.quarantineCleanupFailure(pluginId, error);
      throw error;
    }
  }

  private observeRuntime(pluginId: string, runtime: MiniAppNodeRuntime): void {
    const observed = cleanup.clearAfterSettlement(this.handleRuntimeExit(pluginId, runtime), () =>
      this.observations.delete(observed),
    );
    this.observations.add(observed);
  }

  private async verifyCandidate(candidate: MiniAppCandidate, message: string): Promise<void> {
    if (!(await this.options.verifyCandidate(candidate))) {
      throw new MiniAppError('CANDIDATE_CHANGED', message);
    }
  }

  private nowMs(): number {
    return this.options.nowMs?.() ?? Date.now();
  }

  private makeMiniAppGeneration(): string {
    return this.options.makeMiniAppGeneration?.() ?? randomUUID();
  }

  private makeProcessGeneration(): string {
    return this.options.makeProcessGeneration?.() ?? randomUUID();
  }

  private async handleRuntimeExit(pluginId: string, runtime: MiniAppNodeRuntime): Promise<void> {
    const terminal = await cleanup.captureOperation(() => runtime.closed);
    if (terminal.status === 'rejected') {
      const generation = this.active.get(pluginId);
      if (this.closed || generation?.runtime !== runtime) return;
      generation.accepting = false;
      await this.cleanupExitedRuntime(pluginId, runtime, terminal.reason);
      return;
    }
    const exit = terminal.value;
    if (exit.shutdownRequested || this.closed) return;
    const generation = this.active.get(pluginId);
    if (generation?.runtime !== runtime) return;
    generation.accepting = false;
    this.recordFailure(pluginId, 'RUNTIME_EXITED');
    generation.runtime = undefined;
    generation.view = publishedView(
      generation.candidate,
      generation.view.miniAppGeneration,
      undefined,
    );
    this.cutover.ownershipChanged(pluginId);
    for (const listener of this.runtimeExitListeners) {
      try {
        listener({ pluginId });
      } catch (error) {
        this.options.logger?.error({ pluginId, error }, 'Mini App runtime exit listener failed');
      }
    }
    await this.cleanupExitedRuntime(pluginId, runtime);
  }

  private cleanupExitedRuntime(
    pluginId: string,
    runtime: MiniAppNodeRuntime,
    terminalFailure?: unknown,
  ): Promise<void> {
    return cleanup.withPendingRuntimeOperation(
      this.pendingRuntimeOperations,
      pluginId,
      async () => {
        for (const error of await cleanup.collectRuntimeCleanupFailures(runtime, terminalFailure)) {
          if (!this.quarantineCleanupFailure(pluginId, error)) {
            this.recordFailure(pluginId, errors.miniAppErrorCode(error));
          }
        }
      },
    );
  }

  private assertCurrentPreparation(pluginId: string, preparation: Preparation): void {
    if (this.preparations.get(pluginId) === preparation && !preparation.controller.signal.aborted) {
      return;
    }
    throw errors.cancellationOrSupersededError(
      preparation.controller.signal,
      'Mini App transition was superseded',
    );
  }

  private resolveDrainDeadline(deadlineMs: number | undefined): number {
    return deadlineMs ?? Date.now() + (this.options.closeTimeoutMs ?? 5_000);
  }

  private clearPreparation(pluginId: string, preparation: Preparation): void {
    if (this.preparations.get(pluginId) !== preparation) return;
    this.preparations.delete(pluginId);
    preparation.unlinkSignal();
  }

  private assertOpen(): void {
    if (this.closed) throw new MiniAppError('CLOSED', 'Mini App Supervisor is closed');
  }
}
