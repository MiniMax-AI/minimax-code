import type {
  MiniAppHostConnectorQuiesceAttempt,
  MiniAppNodeRuntime,
  MiniAppStateStore,
} from '../contracts.js';
import * as cleanup from './cleanup-settlement.js';
import * as errors from '../errors.js';
import { MiniAppCleanupUnprovenError, MiniAppError } from '../errors.js';
import { publishedView, type MiniAppGeneration } from './supervisor-generation.js';
import { persistExplicitStartFence, type SupervisorPreparation } from './supervisor-transition.js';

export class SupervisorCutoverCoordinator {
  /** Cutovers before their point of no return: each can still fail because its backend is gone. */
  private readonly undecided = new Map<string, Set<() => void>>();

  constructor(
    private readonly options: {
      readonly active: Map<string, MiniAppGeneration>;
      readonly retiring: Map<string, MiniAppGeneration[]>;
      readonly quiescing: Map<string, SupervisorPreparation>;
      readonly explicitlyStopped: Set<string>;
      readonly stateStore: MiniAppStateStore;
      readonly nowMs: () => number;
      readonly isClosed: () => boolean;
      readonly assertCurrentPreparation: (
        pluginId: string,
        preparation: SupervisorPreparation,
      ) => void;
      readonly quarantineCleanupFailure: (pluginId: string, error: unknown) => boolean;
    },
  ) {}

  async prepare(input: {
    readonly pluginId: string;
    readonly generation: MiniAppGeneration;
    readonly preparation: SupervisorPreparation;
    readonly deadlineMs: number;
    readonly validate: () => Promise<void>;
    readonly onPonr: () => void;
    /** Called where it becomes certain that the start this cutover is for cannot happen. */
    readonly abandonStart: () => void;
  }): Promise<void> {
    if (input.generation.retirementPromise) {
      await input.generation.retirementPromise;
      this.options.assertCurrentPreparation(input.pluginId, input.preparation);
      return;
    }
    const runtime = input.generation.runtime;
    if (!runtime) return;
    const assertCurrent = () =>
      this.assertGenerationCurrent(input.pluginId, input.generation, runtime);
    return prepareDestructiveCutover({
      runtime,
      generation: input.generation,
      deadlineMs: input.deadlineMs,
      signal: input.preparation.controller.signal,
      beginQuiescing: () => this.options.quiescing.set(input.pluginId, input.preparation),
      endQuiescing: () => this.endQuiescing(input.pluginId, input.preparation),
      restorePrePonr: (accepting) => this.restorePrePonr(input, runtime, accepting),
      validate: input.validate,
      assertCurrent,
      onPonr: input.onPonr,
      abandonStart: input.abandonStart,
      watchOwnership: () => this.watchOwnership(input.pluginId, assertCurrent, input.abandonStart),
      persistExplicitStartFence: () =>
        persistExplicitStartFence(this.options.stateStore, input.pluginId, this.options.nowMs()),
      markExplicitlyStopped: () => this.options.explicitlyStopped.add(input.pluginId),
      markCold: () => this.markCold(input.generation, runtime),
      quarantine: (error) => this.options.quarantineCleanupFailure(input.pluginId, error),
    });
  }

  /** Call after a generation lost its runtime or its owner, before anyone is told. */
  ownershipChanged(pluginId: string): void {
    for (const recheck of this.undecided.get(pluginId) ?? []) recheck();
  }

  private watchOwnership(
    pluginId: string,
    assertCurrent: () => void,
    abandonStart: () => void,
  ): () => void {
    const recheck = () => {
      try {
        assertCurrent();
      } catch {
        // The cutover itself raises this failure at its next check.
        abandonStart();
      }
    };
    const rechecks = this.undecided.get(pluginId) ?? new Set();
    this.undecided.set(pluginId, rechecks.add(recheck));
    return () => {
      rechecks.delete(recheck);
      if (rechecks.size === 0) this.undecided.delete(pluginId);
    };
  }

  runtimeOwners(pluginId: string): readonly MiniAppGeneration[] {
    const active = this.options.active.get(pluginId);
    const generations = [
      ...(this.options.retiring.get(pluginId) ?? []),
      ...(active ? [active] : []),
    ];
    return generations.filter(
      (generation, index) =>
        Boolean(generation.runtime) && generations.indexOf(generation) === index,
    );
  }

  private endQuiescing(pluginId: string, preparation: SupervisorPreparation): void {
    if (this.options.quiescing.get(pluginId) === preparation) {
      this.options.quiescing.delete(pluginId);
    }
  }

  private restorePrePonr(
    input: { readonly pluginId: string; readonly generation: MiniAppGeneration },
    runtime: MiniAppNodeRuntime,
    accepting: boolean,
  ): void {
    if (
      this.options.active.get(input.pluginId) === input.generation &&
      input.generation.runtime === runtime &&
      !this.options.explicitlyStopped.has(input.pluginId)
    ) {
      input.generation.accepting = accepting;
    }
  }

  private assertGenerationCurrent(
    pluginId: string,
    generation: MiniAppGeneration,
    runtime: MiniAppNodeRuntime,
  ): void {
    const owned =
      this.options.active.get(pluginId) === generation ||
      (this.options.retiring.get(pluginId) ?? []).includes(generation);
    if (owned && generation.runtime === runtime && !this.options.isClosed()) return;
    throw new MiniAppError('SUPERSEDED', 'Mini App changed before destructive cutover');
  }

  private markCold(generation: MiniAppGeneration, runtime: MiniAppNodeRuntime): void {
    generation.accepting = false;
    if (generation.runtime !== runtime) return;
    generation.runtime = undefined;
    generation.view = publishedView(generation.candidate, generation.view.miniAppGeneration);
  }
}

async function prepareDestructiveCutover(input: {
  readonly runtime: MiniAppNodeRuntime;
  readonly generation: MiniAppGeneration;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  readonly beginQuiescing: () => void;
  readonly endQuiescing: () => void;
  readonly restorePrePonr: (previousAccepting: boolean) => void;
  readonly validate: () => Promise<void>;
  readonly assertCurrent: () => void;
  readonly onPonr: () => void;
  readonly abandonStart: () => void;
  readonly watchOwnership: () => () => void;
  readonly persistExplicitStartFence: () => void;
  readonly markExplicitlyStopped: () => void;
  readonly markCold: () => void;
  readonly quarantine: (error: unknown) => void;
}): Promise<void> {
  const previousAccepting = input.generation.accepting;
  input.generation.accepting = false;
  input.beginQuiescing();
  let connectorAttempt: MiniAppHostConnectorQuiesceAttempt | undefined;
  let forced = false;
  const unwatchOwnership = input.watchOwnership();
  try {
    connectorAttempt = input.runtime.hostConnectorSession?.beginQuiesce({
      deadlineMs: input.deadlineMs,
      signal: input.signal,
    });
    const drain = await (connectorAttempt?.result ?? Promise.resolve('drained'));
    // Last chance to withdraw: a cancellation during the drain (the caller's, or the memory
    // coordinator's once a turn took the App) resumes admission instead of crossing the PONR.
    if (input.signal.aborted) throw abortReason(input.signal);
    // Polite first, then forced: calls still running at the drain deadline are aborted at commit.
    forced = drain === 'busy';
    input.assertCurrent();
    await input.validate();
    if (input.signal.aborted) throw abortReason(input.signal);
    input.assertCurrent();
    input.persistExplicitStartFence();
  } catch (error) {
    input.abandonStart();
    failPrePonr(input, connectorAttempt, previousAccepting, error);
  } finally {
    unwatchOwnership();
  }

  input.markExplicitlyStopped();
  input.onPonr();
  const connectorCommit = await cleanup.captureOperation(
    connectorAttempt ? () => connectorAttempt.commit({ force: forced }) : () => undefined,
  );
  // The start cannot happen any more, but the root is still cleaned up.
  abandonIfRejected(connectorCommit, input.abandonStart);
  const rootCleanup = await cleanup.captureOperation(() => cleanup.cleanupRuntime(input.runtime));
  abandonIfRejected(rootCleanup, input.abandonStart);
  input.endQuiescing();
  if (rootCleanup.status === 'rejected' && errors.isMiniAppCleanupUnproven(rootCleanup.reason)) {
    input.quarantine(rootCleanup.reason);
    throw rootCleanup.reason;
  }
  input.markCold();
  if (connectorCommit.status === 'rejected') throw connectorCommit.reason;
  if (rootCleanup.status === 'rejected') throw rootCleanup.reason;
}

function abandonIfRejected(result: PromiseSettledResult<unknown>, abandonStart: () => void): void {
  if (result.status === 'rejected') abandonStart();
}

function failPrePonr(
  input: Parameters<typeof prepareDestructiveCutover>[0],
  connectorAttempt: MiniAppHostConnectorQuiesceAttempt | undefined,
  previousAccepting: boolean,
  error: unknown,
): never {
  if (connectorAttempt?.resume() ?? true) {
    input.restorePrePonr(previousAccepting);
    input.endQuiescing();
    throw error;
  }
  input.onPonr();
  input.markExplicitlyStopped();
  input.endQuiescing();
  const failure = new MiniAppCleanupUnprovenError(
    'Mini App Host Connector admission could not be restored before cutover',
    { cause: error },
  );
  input.quarantine(failure);
  throw failure;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new MiniAppError('SUPERSEDED', 'Mini App cutover was cancelled');
}
