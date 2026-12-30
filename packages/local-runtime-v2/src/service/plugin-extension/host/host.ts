import {
  createSiteTable,
  DEFAULT_SITE_TABLE,
  UI_RENDER_EVENT,
} from '@mavis/shared/plugin-extension';
import type { Json, SiteSpec, SiteTable } from '@mavis/shared/plugin-extension';

import { settleInBackground } from '../../../infra/async/settle.js';
import { ExtensionServiceError } from '../errors.js';
import { isExtensionErrorCode } from '../sdk/diagnostics.js';
import { OBSERVE_EVENT_NAMES } from '../sdk/contracts/events.js';
import { breakerKeyOf, HealthLedger, inspectHealth, latestFailure, Ring } from './breaker.js';
import { CallbackDispatch } from './callbacks.js';
import { HOST_LIMITS } from './contracts.js';
import type {
  ActivationInput,
  CommandAnswer,
  CompiledSurfaceBundle,
  ExtensionHostApi,
  ExtensionHostOptions,
  ExtensionHostPort,
  GestureKind,
  HostAppliedRequest,
  HostClock,
  HostDiagnostic,
  HostErrorCode,
  HostErrorResponse,
  HostGestureRequest,
  HostGestureResponse,
  HostInspection,
  HostIslandFaultRequest,
  HostIslandMessageRequest,
  HostIslandMessageResponse,
  HostLimits,
  HostLog,
  HostObserveRequest,
  HostObserveResult,
  HostPreparation,
  HostRenderRequest,
  HostRenderResponse,
  HostRetriedPlugin,
  InspectFilter,
  InvocationKind,
  RenderTrace,
  UiMessageAnswer,
} from './contracts.js';
import type { ExtensionSiteRef } from '../contracts.js';
import {
  CLOSED,
  CRASHED,
  dispatchGesture,
  LayerAborted,
  RETIRED,
  systemClock,
} from './dispatcher.js';
import type { ChainLayer, LayerFailure } from './dispatcher.js';
import { Invoker } from './invoker.js';
import {
  emitBatchedInvalidations,
  emitPublicationInvalidation,
  HostSiteLru,
  type EvictedEvaluationView,
} from './render/host-site-lru.js';
import {
  admitHostGesture,
  claimRenderSite,
  executeQueuedHostGesture,
  isEvaluationReusable,
  issuedUses,
  liveActivationsOf,
  resolveDisabledSite,
  siteEventSlots,
} from './render/site-hooks.js';
import type { PausedLayer, ResolvedLayer, SiteClaim } from './render/site-hooks.js';
import { canStartTheme, ObserveDispatch, SessionStartRounds } from './observe.js';
import type { ActivationRecord, ActiveInvocation, InvokeRequest } from './invoker.js';
import { executionKeyOf, realmKeyOf } from './protocol.js';
import type { WireError } from './protocol.js';
import { GestureQueues, RenderRegistry, siteKeyOf } from './render/render-registry.js';
import type { IssuedRender } from './render/render-registry.js';
import { PerPluginRateLimiter } from '../services/quota.js';
import { RealmLoadError, WorkerSupervisor } from './supervisor.js';
import type { WorkerDeath } from './supervisor.js';
import { prepareRenderTarget } from './render/above-prompt-band.js';
import { RenderEvaluator } from './render/render-evaluator.js';
import { IslandRegistry } from './render/island-registry.js';
import { IslandDispatch } from './render/island-dispatch.js';

/**
 * Main-thread ExtensionHost (two.md §0–§2, §4, §7, §11, §12). vm contexts are shared per
 * revision across sessions; activations, state, handles and evaluations are per session.
 */

const HANDLE_STALE = 'EXTENSION_HANDLE_STALE';

const silentLog: HostLog = { info: () => undefined, warn: () => undefined };

function errorResponse(code: HostErrorCode, message: string): HostErrorResponse {
  return { kind: 'error', code, message };
}

function gestureCode(failure: LayerFailure): HostErrorCode {
  return isExtensionErrorCode(failure.code) ? failure.code : 'EXTENSION_HOOK_FAILED';
}

export class ExtensionHost implements ExtensionHostApi {
  private readonly limits: HostLimits;
  private readonly clock: HostClock;
  private readonly services: ExtensionHostPort;
  private readonly log: HostLog;
  private readonly sites: SiteTable;
  private readonly supervisor: WorkerSupervisor;
  private readonly ledger: HealthLedger;
  private readonly registry: RenderRegistry;
  private readonly gestures: GestureQueues;
  private readonly observers: ObserveDispatch;
  private readonly callbacks: CallbackDispatch;
  private readonly diagnostics: Ring<HostDiagnostic>;
  private readonly traces: Ring<RenderTrace>;
  private readonly invoker: Invoker;
  private readonly islands: IslandRegistry;
  private readonly islandEvents: IslandDispatch;
  private readonly evaluator: RenderEvaluator;
  private readonly activations = new Map<string, Map<string, ActivationRecord>>();
  private readonly realmSessions = new Map<string, Set<string>>();
  /** Realms loaded by `prepare` that no session runs yet. */
  private readonly prepared = new Set<string>();
  private readonly consoleQuota: PerPluginRateLimiter;
  private readonly hostSites: HostSiteLru;
  /** Per-session `session.start` rounds whose hooks may still decide the session's theme. */
  private readonly themeStarts: SessionStartRounds;
  private readonly lifetime = new AbortController();
  private readonly background = new WeakSet<Promise<unknown>>();
  private activationSeq = 0;

  constructor(options: ExtensionHostOptions) {
    this.limits = { ...HOST_LIMITS, ...options.limits };
    this.clock = options.clock ?? systemClock;
    this.themeStarts = new SessionStartRounds(this.clock, this.limits.themeStartHoldMs);
    this.consoleQuota = new PerPluginRateLimiter(this.limits.consolePerMinute, () =>
      this.clock.now(),
    );
    this.services = options.services;
    this.log = options.log ?? silentLog;
    this.sites = createSiteTable(options.sites ?? DEFAULT_SITE_TABLE);
    this.ledger = new HealthLedger(this.limits, this.clock);
    this.registry = new RenderRegistry(this.limits.handleTtlMs, this.clock, (record, seq) =>
      this.releaseHandles(record, seq),
    );
    this.hostSites = new HostSiteLru(
      this.limits.maxHostInstancesPerSession,
      {
        evictEvaluation: (siteKey) => this.registry.evictSite(siteKey),
        hasIslands: (target) => this.islands.hasSite(target),
        retireSite: (target) => this.islands.retireSite(target),
      },
      this.limits.maxEvictedHostTombstonesPerSession,
    );
    this.gestures = new GestureQueues(this.limits.gestureQueueCapacity);
    this.islands = new IslandRegistry(this.clock);
    this.observers = new ObserveDispatch({
      capacity: this.limits.observeQueueCapacity,
      gestures: this.gestures,
      ledger: this.ledger,
      records: (sessionId) => this.liveRecords(sessionId),
      run: (job) => this.runAction(job),
      diagnose: (entry) => this.diagnose(entry),
    });
    this.callbacks = new CallbackDispatch({
      ledger: this.ledger,
      subscribeStore: (identity, listener) => this.services.subscribeStore(identity, listener),
      activation: (sessionId, pluginId) => this.liveActivation(sessionId, pluginId),
      run: (job) => this.runAction(job),
      retired: (realmKey, sessionId) =>
        this.supervisor.slotHosting(realmKey)?.dropSession(realmKey, sessionId),
      background: (task) => this.background.add(task),
      diagnose: (entry) => this.diagnose(entry),
      closed: () => this.lifetime.signal.aborted,
    });
    this.diagnostics = new Ring(this.limits.diagnosticsCapacity);
    this.traces = new Ring(this.limits.tracesCapacity);
    this.supervisor = this.createSupervisor(options);
    this.islandEvents = new IslandDispatch({
      islands: this.islands,
      sites: this.sites,
      ledger: this.ledger,
      activation: (sessionId, pluginId) => this.liveActivation(sessionId, pluginId),
      run: (job) => this.runAction(job),
      observe: (request) => this.observers.dispatch(request),
      publicationSeq: (sessionId, siteKey) =>
        this.registry.evaluation(siteKey)?.renderSeq ??
        this.hostSites.evictedPublicationSeq(sessionId, siteKey),
      invalidatePublication: (sessionId, siteKey, seq) =>
        emitPublicationInvalidation(
          this.registry.forget((e) => e.siteKey === siteKey && e.renderSeq === seq)[0],
          this.hostSites.takeEvictedPublication(sessionId, siteKey, seq),
          (event) => this.services.emit(event),
        ),
      diagnose: (entry) => this.diagnose(entry),
      closed: () => this.lifetime.signal.aborted,
    });
    this.invoker = new Invoker({
      supervisor: this.supervisor,
      services: this.services,
      ledger: this.ledger,
      events: {
        stateWritten: (identity, key) =>
          this.onStateWritten(identity.pluginId, identity.sessionId, key),
        invalidated: (invocation) => this.onInvalidated(invocation),
        callViolation: (invocation, name) =>
          this.recordFailure(
            { plugin: invocation.identity.pluginId, breakerKey: invocation.breakerKey },
            { code: 'CALL_NOT_DECLARED', message: name },
            invocation.identity,
          ),
        storeSubscribed: (invocation, callbackId) =>
          this.callbacks.subscribe(invocation, callbackId),
        realmRejected: (activation, error) => this.rejectRealm(activation, error),
      },
    });
    this.evaluator = new RenderEvaluator({
      limits: this.limits,
      clock: this.clock,
      ledger: this.ledger,
      registry: this.registry,
      hostSites: this.hostSites,
      islands: this.islands,
      invoker: this.invoker,
      supervisor: this.supervisor,
      diagnostics: this.diagnostics,
      traces: this.traces,
      emit: (event) => this.services.emit(event),
      diagnose: (entry) => this.diagnose(entry),
      recordFailure: (layer, failure, where, counted) =>
        this.recordFailure(layer, failure, where, counted),
      stateVersions: (sessionId, pluginId) => this.stateVersions(sessionId, pluginId),
      isLive: (record) => this.isLive(record),
      clearSiteFrame: (siteKey, site) => this.clearSiteFrame(siteKey, site),
      closed: () => this.lifetime.signal.aborted,
    });
  }

  private createSupervisor(options: ExtensionHostOptions): WorkerSupervisor {
    return new WorkerSupervisor({
      factory: options.workerFactory,
      limits: this.limits,
      clock: this.clock,
      slots: [UI_RENDER_EVENT, ...siteEventSlots(this.sites), ...OBSERVE_EVENT_NAMES],
      isolation: 'shared',
      events: {
        onDeath: (death) => this.onWorkerDeath(death),
        onFire: (_slotKey, message) => this.callbacks.fire(message),
        onConsole: (realmKey, level, text) => this.onConsole(realmKey, level, text),
        onOrphanNotify: (slot, method, args) => this.callbacks.orphanNotify(slot, method, args),
      },
    });
  }

  /** A drawing's own `invalidate` would re-run it forever, so only other Invocations redraw. */
  private onInvalidated({ identity, activation }: ActiveInvocation): void {
    if (identity.kind === 'render') return;
    this.evaluator.recordInvalidation(identity.sessionId, identity.pluginId);
    this.invalidateWhere(
      (evaluation) =>
        evaluation.sessionId === identity.sessionId &&
        evaluation.realmKeys.has(activation.realmKey),
    );
  }

  private onStateWritten(pluginId: string, sessionId: string, key: string): void {
    this.invalidateWhere(
      (evaluation) =>
        evaluation.sessionId === sessionId &&
        evaluation.deps.some((dep) => dep.pluginId === pluginId && dep.key === key),
    );
  }

  private rejectRealm(activation: ActivationRecord, error: WireError): void {
    const { input, realmKey } = activation;
    this.ledger.disableRealm(realmKey);
    this.diagnose({
      code: error.code,
      message: error.message,
      pluginId: input.pluginId,
      sessionId: input.sessionId,
    });
    this.services.emit({ type: 'entries-changed', pluginId: input.pluginId });
  }

  async prepare(input: ActivationInput): Promise<HostPreparation> {
    if (this.lifetime.signal.aborted) {
      return { ok: false, code: 'EXTENSION_HOST_CLOSED', message: 'host closed' };
    }
    const realmKey = realmKeyOf(input.pluginId, executionKeyOf(input.artifact));
    const breakerKey = breakerKeyOf({
      pluginId: input.pluginId,
      slot: 'register',
      entry: '*',
      tier: input.tier,
      artifactDigest: input.artifact.digest,
      sessionId: input.sessionId,
    });
    if (this.ledger.isHookDisabled(breakerKey)) {
      return {
        ok: false,
        code: 'EXTENSION_DISABLED',
        message: `${realmKey} is not loaded again after repeated register failures`,
      };
    }
    try {
      await this.invoker.load(input);
    } catch (error) {
      return this.prepareFailed(input, breakerKey, error);
    }
    this.ledger.recordSuccess(breakerKey);
    this.parkPrepared(input.pluginId, realmKey);
    return { ok: true };
  }

  private prepareFailed(
    input: ActivationInput,
    breakerKey: string,
    error: unknown,
  ): HostPreparation {
    const where = {
      pluginId: input.pluginId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    };
    let failure: WireError;
    if (error instanceof RealmLoadError) {
      failure = error.wire;
    } else if (error instanceof ExtensionServiceError) {
      failure = { code: error.code, message: error.message };
    } else if (error instanceof LayerAborted) {
      failure =
        error.reason === CLOSED
          ? { code: 'EXTENSION_HOST_CLOSED', message: 'host closed' }
          : { code: 'EXTENSION_WORKER_CRASHED', message: 'extension worker restarted' };
    } else {
      throw error;
    }
    this.diagnose({ code: failure.code, message: failure.message, ...where });
    if (
      (error instanceof RealmLoadError || error instanceof ExtensionServiceError) &&
      this.ledger.recordFailure(breakerKey)
    ) {
      this.diagnose({
        code: 'EXTENSION_DISABLED',
        message: `hook ${breakerKey} disabled after repeated failures`,
        ...where,
      });
    }
    return { ok: false, code: failure.code, message: failure.message };
  }

  /** A prepared realm no session runs yet replaces the plugin's earlier unused one. */
  private parkPrepared(pluginId: string, realmKey: string): void {
    for (const key of [...this.prepared]) {
      if (key === realmKey || !key.startsWith(`${pluginId}@`)) continue;
      this.prepared.delete(key);
      if (!this.realmSessions.has(key)) this.supervisor.slotHosting(key)?.unload(key);
    }
    if (!this.realmSessions.has(realmKey)) this.prepared.add(realmKey);
  }

  activate(input: ActivationInput, ready?: Promise<void>): void {
    if (this.lifetime.signal.aborted) {
      if (ready) settleInBackground(ready);
      return;
    }
    const existing = this.activations.get(input.sessionId)?.get(input.pluginId);
    if (existing) this.deactivate(input.sessionId, input.pluginId, true);
    this.evaluator.abortSession(input.sessionId);
    this.activationSeq += 1;
    const record: ActivationRecord = {
      input,
      realmKey: realmKeyOf(input.pluginId, executionKeyOf(input.artifact)),
      seq: this.activationSeq,
    };
    this.prepared.delete(record.realmKey);
    let session = this.activations.get(input.sessionId);
    if (!session) {
      session = new Map();
      this.activations.set(input.sessionId, session);
    }
    session.set(input.pluginId, record);
    let sessions = this.realmSessions.get(record.realmKey);
    if (!sessions) {
      sessions = new Set();
      this.realmSessions.set(record.realmKey, sessions);
    }
    sessions.add(input.sessionId);
    this.invalidateWhere((evaluation) => evaluation.sessionId === input.sessionId);
    // A backstop: `session.start` may never wait for it, and a rejection is the caller's to report.
    if (ready) settleInBackground(ready);
    this.startSession(record, ready);
  }

  /**
   * `session.start`, once per activation: a record is created only when the plugin begins to serve
   * the session (the session's first sync, or an install, preview or reload mid-session), so a new
   * record gets its own and a replaced one never a second. Queued now, ahead of any later event of
   * the plugin; when its turn comes it waits for `ready`, what the caller prepares for the
   * activation, and reads `cwd` from the same session facts as `ctx.session.cwd`.
   */
  private startSession(record: ActivationRecord, ready: Promise<void> | undefined): void {
    if (this.lifetime.signal.aborted) return;
    const { sessionId } = record.input;
    const delivery = this.observers.dispatchTo(record, 'session.start', async () => {
      await ready;
      return { cwd: (await this.services.sessionFacts(sessionId)).cwd };
    });
    this.background.add(delivery);
    if (canStartTheme(record.input)) {
      this.themeStarts.track(sessionId, record.input.pluginId, delivery);
    }
  }

  themeStarting(sessionId: string): Promise<void> | undefined {
    return this.themeStarts.pending(sessionId);
  }

  themeDecided(sessionId: string, pluginId: string): void {
    this.themeStarts.decided(sessionId, pluginId);
  }

  deactivate(sessionId: string, pluginId: string, replacing = false): void {
    const session = this.activations.get(sessionId);
    const record = session?.get(pluginId);
    if (!session || !record) return;
    session.delete(pluginId);
    if (session.size === 0) this.activations.delete(sessionId);
    this.evaluator.abortSession(sessionId);
    this.islands.retireWhere((island) => island.activationId === record.seq);
    if (!replacing) this.islands.dropBundles(sessionId, pluginId);
    this.invoker.retire(record);
    this.retireRealmInSession(record.realmKey, sessionId);
  }

  deleteSession(sessionId: string): void {
    for (const pluginId of [...(this.activations.get(sessionId)?.keys() ?? [])]) {
      this.deactivate(sessionId, pluginId);
    }
    this.evaluator.deleteSession(sessionId);
    this.registry.dropSession(sessionId);
    this.islands.dropSession(sessionId);
    this.islandEvents.dropSession(sessionId);
    this.gestures.dropSession(sessionId);
    this.observers.dropSession(sessionId);
    this.themeStarts.finish(sessionId);
    this.ledger.forgetSession(sessionId);
    this.hostSites.deleteSession(sessionId);
  }

  private retireRealmInSession(realmKey: string, sessionId: string): void {
    this.registry.expireWhere(
      (record) => record.sessionId === sessionId && issuedUses(record, realmKey),
    );
    this.invalidateWhere(
      (evaluation) => evaluation.sessionId === sessionId && evaluation.realmKeys.has(realmKey),
    );
    this.callbacks.drop((sub) => sub.realmKey === realmKey && sub.sessionId === sessionId);
    const slot = this.supervisor.slotHosting(realmKey);
    slot?.dropSession(realmKey, sessionId);
    const sessions = this.realmSessions.get(realmKey);
    sessions?.delete(sessionId);
    if (sessions && sessions.size > 0) return;
    this.realmSessions.delete(realmKey);
    slot?.unload(realmKey);
  }

  private liveActivation(sessionId: string, pluginId: string): ActivationRecord | undefined {
    return this.activations.get(sessionId)?.get(pluginId);
  }

  private isLive(record: ActivationRecord): boolean {
    return this.liveActivation(record.input.sessionId, record.input.pluginId) === record;
  }

  // -------------------------------------------------------------------------------------------
  // Leases, applied, invalidate

  issueViewLease(sessionId: string): string {
    return this.registry.issueLease(sessionId);
  }

  releaseViewLease(lease: string): void {
    this.registry.releaseLease(lease);
  }

  issueRenderSeq(): number {
    return this.registry.nextSeq();
  }

  applied(request: HostAppliedRequest): void {
    this.registry.applied(
      siteKeyOf(request.sessionId, request.slot, request.key),
      request.renderSeq,
    );
  }

  private resetHookBreaker(sessionId: string, target: PausedLayer): HostRetriedPlugin | undefined {
    const record = this.liveActivation(sessionId, target.pluginId);
    if (
      !record ||
      record.realmKey !== target.realmKey ||
      record.input.artifact.digest !== target.artifactDigest ||
      record.input.tier !== target.tier
    ) {
      return undefined;
    }
    const { pluginId, breakerKey } = target;
    const realmDisabled = this.ledger.isRealmDisabled(record.realmKey);
    const affectedSessions = realmDisabled
      ? [...new Set([sessionId, ...(this.realmSessions.get(record.realmKey) ?? [])])]
      : [sessionId];
    this.ledger.resetHook(breakerKey, realmDisabled ? [record.realmKey] : []);
    this.diagnose({
      code: 'EXTENSION_BREAKER_RESET',
      message: 'the user retried a paused plugin in this session',
      pluginId,
      sessionId,
    });
    for (const targetSessionId of affectedSessions) {
      this.services.emit({ type: 'entries-changed', pluginId, sessionId: targetSessionId });
    }
    const affected = new Set(affectedSessions);
    this.invalidateWhere(
      (evaluation) =>
        affected.has(evaluation.sessionId) &&
        [...evaluation.realmKeys].some((key) => key.startsWith(`${pluginId}@`)),
    );
    return {
      pluginId,
      source: record.input.source,
      artifactDigest: record.input.artifact.digest,
    };
  }

  retrySite(site: ExtensionSiteRef): readonly HostRetriedPlugin[] {
    const siteKey = siteKeyOf(site.sessionId, site.slot, site.key);
    const targets = this.hostSites.takePausedForRetry(site.sessionId, siteKey);
    const seen = new Set<string>();
    const retried: HostRetriedPlugin[] = [];
    for (const target of targets) {
      const reset = this.resetHookBreaker(site.sessionId, target);
      if (reset && !seen.has(reset.pluginId)) {
        seen.add(reset.pluginId);
        retried.push(reset);
      }
    }
    if (retried.length > 0) {
      this.services.emit({
        type: 'invalidate',
        sessionId: site.sessionId,
        slot: site.slot,
        key: site.key,
      });
    }
    return retried;
  }

  private invalidateWhere(match: (evaluation: EvictedEvaluationView) => boolean): void {
    emitBatchedInvalidations(
      [...this.registry.forget(match), ...this.hostSites.takeEvictedInvalidations(match)],
      this.limits.maxDirectInvalidationsPerBatch,
      (event) => this.services.emit(event),
    );
  }

  async render(request: HostRenderRequest): Promise<HostRenderResponse> {
    const claimed = claimRenderSite({
      closed: this.lifetime.signal.aborted,
      sites: this.sites,
      registry: this.registry,
      request,
    });
    if ('kind' in claimed) return claimed;
    const { site, target, siteKey, claimId } = claimed;
    const activations = [...(this.activations.get(request.sessionId)?.values() ?? [])];
    const prepared = prepareRenderTarget({
      site,
      sites: this.sites,
      props: request.props,
      claim: target,
      activations,
      ledger: this.ledger,
    });
    const disabled = this.disabledSite(request, prepared.sites, siteKey, {
      ...target,
      site,
      claimId,
      layers: prepared.layers,
      activations,
    });
    if (disabled) return disabled;
    this.hostSites.clearPaused(request.sessionId, siteKey);
    const cached = this.registry.evaluation(siteKey);
    if (
      cached &&
      isEvaluationReusable(cached, request, prepared.composite, (pluginId) =>
        this.stateVersions(cached.sessionId, pluginId),
      )
    ) {
      this.evaluator.cancelSite(siteKey);
      this.registry.commitClaim(siteKey, claimId);
      this.hostSites.touch(request.sessionId, site, siteKey, request.key);
      return cached.response;
    }
    return this.evaluator.evaluate({
      request,
      site,
      siteKey,
      claimId,
      layers: prepared.layers,
      composite: prepared.composite,
      traceDigest: prepared.traceDigest,
      ...(prepared.band ? { band: prepared.band } : {}),
    });
  }

  private disabledSite(
    request: HostRenderRequest,
    sites: readonly SiteSpec[],
    siteKey: string,
    target: SiteClaim & {
      readonly site: SiteSpec;
      readonly claimId: number;
      readonly layers: readonly ResolvedLayer[];
      readonly activations: readonly ActivationRecord[];
    },
  ): HostErrorResponse | undefined {
    const ownerGone =
      target.owner !== undefined && !this.liveActivation(request.sessionId, target.owner);
    const result = resolveDisabledSite({ sites, target, ownerGone, ledger: this.ledger });
    if (!result) return undefined;
    this.evaluator.cancelSite(siteKey);
    this.registry.commitClaim(siteKey, target.claimId);
    this.hostSites.touch(request.sessionId, target.site, siteKey, request.key);
    this.clearSiteFrame(siteKey, request);
    if (result.kind === 'paused') {
      this.hostSites.setPaused(request.sessionId, siteKey, result.layers);
      return errorResponse(
        'EXTENSION_DISABLED',
        latestFailure(this.diagnostics, request.sessionId, [
          ...new Set(result.layers.map((entry) => entry.pluginId)),
        ]),
      );
    }
    // A pane outlives a reload of its plugin and draws again once re-activated. A withdrawal drops
    // it from the roster, so this answers only until the renderer has removed the tab.
    return errorResponse('EXTENSION_DISABLED', `${result.owner} is not active in this session`);
  }

  private stateVersions(
    sessionId: string,
    pluginId: string,
  ): Readonly<Record<string, number>> | undefined {
    const activation = this.liveActivation(sessionId, pluginId);
    return activation ? this.services.state.snapshot(activation.input).versions : undefined;
  }

  private liveRecords(sessionId: string): ActivationRecord[] {
    return liveActivationsOf(this.activations.get(sessionId)?.values() ?? [], this.ledger);
  }

  press(request: HostGestureRequest): Promise<HostGestureResponse> {
    return this.gesture('press', request);
  }

  input(request: HostGestureRequest): Promise<HostGestureResponse> {
    return this.gesture('input', request);
  }

  select(request: HostGestureRequest): Promise<HostGestureResponse> {
    return this.gesture('select', request);
  }

  private async gesture(
    kind: GestureKind,
    request: HostGestureRequest,
  ): Promise<HostGestureResponse> {
    if (this.lifetime.signal.aborted) {
      return errorResponse('EXTENSION_HOST_CLOSED', 'host closed');
    }
    const admitted = admitHostGesture({
      registry: this.registry,
      ledger: this.ledger,
      request,
      activation: this.liveActivation(request.sessionId, request.plugin),
    });
    if (!('breakerKey' in admitted)) return admitted;
    const acceptedAtMs = this.clock.now();
    return this.gestures.enqueue(request.sessionId, request.plugin, async () => {
      const refused = this.admitExecution(admitted.activation, admitted.breakerKey, () => ({
        stale: true,
      }));
      if (refused) return refused;
      return executeQueuedHostGesture({
        registry: this.registry,
        request,
        activation: admitted.activation,
        isLive: (record) => this.isLive(record),
        invokeHandle: (target) =>
          this.runAction({
            activation: admitted.activation,
            kind,
            breakerKey: admitted.breakerKey,
            target: { type: 'handle', renderSeq: target.renderSeq, handle: target.handle },
            site: { slot: request.slot, key: request.key },
            acceptedAtMs,
            ...(request.visibleToken !== undefined ? { visibleToken: request.visibleToken } : {}),
            args: request.value === undefined ? [] : [request.value],
          }),
      });
    });
  }

  private admitExecution<R extends HostGestureResponse>(
    activation: ActivationRecord,
    breakerKey: string,
    onRetired: () => R,
  ): R | HostErrorResponse | undefined {
    if (this.lifetime.signal.aborted) {
      return errorResponse('EXTENSION_HOST_CLOSED', 'host closed');
    }
    if (!this.isLive(activation)) return onRetired();
    if (
      this.ledger.isRealmDisabled(activation.realmKey) ||
      this.ledger.isHookDisabled(breakerKey)
    ) {
      return errorResponse('EXTENSION_DISABLED', 'the plugin hook is disabled');
    }
    return undefined;
  }

  /** Non-UI family: no fallback, failures count and go back to the caller. */
  private async runAction(job: {
    readonly activation: ActivationRecord;
    readonly kind: InvocationKind;
    readonly breakerKey: string;
    readonly target: InvokeRequest['target'];
    readonly site?: { readonly slot: string; readonly key: string };
    readonly acceptedAtMs?: number;
    readonly visibleToken?: string;
    readonly event?: Json;
    readonly args?: readonly Json[];
  }): Promise<HostGestureResponse> {
    const refused = this.admitExecution(job.activation, job.breakerKey, () =>
      errorResponse('ACTIVATION_RETIRED', 'the plugin revision was replaced before this ran'),
    );
    if (refused) return refused;
    const layer = {
      plugin: job.activation.input.pluginId,
      tier: job.activation.input.tier,
      breakerKey: job.breakerKey,
    };
    let value: CommandAnswer | undefined;
    let message: UiMessageAnswer | undefined;
    try {
      const failure = await dispatchGesture({
        layer,
        signal: this.lifetime.signal,
        budgetMs: this.limits.ownTimeBudgetMs,
        clock: this.clock,
        run: async ({ signal, budget }) => {
          const done = await this.invoker.invoke({ ...job, writable: true, signal, budget });
          value = done.invocation.value;
          message = done.invocation.message;
        },
        onFailure: (failed, info) => {
          if (info.code !== HANDLE_STALE) this.recordFailure(failed, info, job.activation.input);
        },
      });
      if (!failure) {
        this.ledger.recordSuccess(job.breakerKey);
        return {
          ok: true,
          ...(value === undefined ? {} : { value }),
          ...(message === undefined ? {} : { message }),
        };
      }
      if (failure.code === HANDLE_STALE) return { stale: true };
      return errorResponse(gestureCode(failure), failure.message);
    } catch (error) {
      const reason = error instanceof LayerAborted ? error.reason : CRASHED;
      if (reason === CLOSED) return errorResponse('EXTENSION_HOST_CLOSED', 'host closed');
      if (reason === RETIRED) {
        return errorResponse('INVOCATION_SETTLED', 'the invocation has settled');
      }
      return errorResponse('EXTENSION_WORKER_CRASHED', 'extension worker restarted');
    }
  }

  // -------------------------------------------------------------------------------------------
  // Islands: bundles, `ui.message` and `ui.fault` of the live incarnations

  islandBundle(
    sessionId: string,
    pluginId: string,
    hash: string,
  ): CompiledSurfaceBundle | undefined {
    return this.islands.bundle(sessionId, pluginId, hash);
  }

  private clearSiteFrame(siteKey: string, site: ExtensionSiteRef): void {
    this.registry.dropSiteFrame(siteKey);
    this.islands.retireSite(site);
  }

  retireIslands(site: ExtensionSiteRef): void {
    const siteKey = siteKeyOf(site.sessionId, site.slot, site.key);
    this.evaluator.cancelSite(siteKey);
    this.hostSites.deleteSite(site.sessionId, siteKey);
    this.registry.evictSite(siteKey, true);
    this.islands.retireSite(site);
  }

  islandMessage(request: HostIslandMessageRequest): Promise<HostIslandMessageResponse> {
    return this.islandEvents.message(request);
  }

  islandFault(request: HostIslandFaultRequest): Promise<{ readonly handled: boolean }> {
    return this.islandEvents.fault(request);
  }

  /**
   * Observe events (two.md §1.2): queued per (session, plugin) before this returns; the turn
   * never awaits them. The promise only lets a self-pacing caller (`session.measure`) wait.
   */
  observe(request: HostObserveRequest): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.resolve();
    return this.observers.dispatch(request);
  }

  runHook(request: HostObserveRequest): Promise<HostObserveResult> {
    if (this.lifetime.signal.aborted) {
      return Promise.resolve({ answered: false, reason: 'failed' });
    }
    return this.observers.runHook(request);
  }

  private recordFailure(
    layer: Pick<ChainLayer, 'plugin' | 'breakerKey'>,
    failure: LayerFailure,
    where: { readonly sessionId?: string; readonly slot?: string; readonly key?: string },
    /** False: reported only, not counted toward the breaker. */
    counted = true,
  ): void {
    const disabled = counted && this.ledger.recordFailure(layer.breakerKey);
    this.diagnose({
      code: failure.code,
      message: failure.message,
      pluginId: layer.plugin,
      ...(where.sessionId ? { sessionId: where.sessionId } : {}),
      ...(where.slot ? { slot: where.slot } : {}),
      ...(where.key ? { key: where.key } : {}),
    });
    if (!disabled) return;
    this.diagnose({
      code: 'EXTENSION_DISABLED',
      message: `hook ${layer.breakerKey} disabled after repeated failures`,
      pluginId: layer.plugin,
      ...(where.sessionId ? { sessionId: where.sessionId } : {}),
    });
    this.services.emit({
      type: 'entries-changed',
      pluginId: layer.plugin,
      ...(where.sessionId ? { sessionId: where.sessionId } : {}),
    });
  }

  private onWorkerDeath(death: WorkerDeath): void {
    const verdict = this.ledger.applyCrash(death.attribution);
    this.diagnose({
      code: 'EXTENSION_WORKER_CRASHED',
      message: `${death.slotKey} ${death.cause}: ${JSON.stringify(death.attribution)}`,
    });
    this.log.warn(
      { slot: death.slotKey, cause: death.cause, attribution: death.attribution },
      'extension worker died',
    );
    for (const realmKey of verdict.disabled) {
      this.services.emit({
        type: 'entries-changed',
        pluginId: realmKey.slice(0, realmKey.lastIndexOf('@')),
      });
    }
    if (verdict.switchIsolation && this.supervisor.mode === 'shared') {
      this.supervisor.switchMode('per-plugin');
      this.log.info(
        { mode: 'per-plugin' },
        'extension isolation switched after repeated unattributed crashes',
      );
    }
    const lost = new Set(death.realmKeys);
    this.islands.retireWhere((island) => lost.has(island.realmKey));
    this.callbacks.drop((subscription) => lost.has(subscription.realmKey));
    this.registry.expireWhere((record) =>
      [...record.layers.values()].some((layer) => lost.has(layer.realmKey)),
    );
    this.invalidateWhere((evaluation) => [...evaluation.realmKeys].some((key) => lost.has(key)));
  }

  private onConsole(realmKey: string, level: string, text: string): void {
    const pluginId = realmKey ? realmKey.slice(0, realmKey.lastIndexOf('@')) : undefined;
    const verdict = this.consoleQuota.take(pluginId ?? '');
    if (verdict !== 'allowed') {
      if (verdict === 'first-drop') {
        this.diagnose({
          code: 'console.dropped',
          message: 'console quota exceeded; dropping until the window rolls',
          ...(pluginId ? { pluginId } : {}),
        });
      }
      return;
    }
    this.diagnose({ code: `console.${level}`, message: text, ...(pluginId ? { pluginId } : {}) });
  }

  diagnose(entry: Omit<HostDiagnostic, 'at'>): void {
    this.diagnostics.push({ at: this.clock.now(), ...entry });
  }

  private releaseHandles(record: IssuedRender, renderSeq: number): void {
    for (const layer of record.layers.values()) {
      this.supervisor.slotHosting(layer.realmKey)?.release(layer.realmKey, [renderSeq]);
    }
  }

  inspect(filter: InspectFilter = {}): HostInspection {
    return {
      isolation: this.supervisor.mode,
      ...inspectHealth(this.ledger, this.traces, this.diagnostics, filter),
    };
  }

  async close(): Promise<void> {
    this.lifetime.abort(CLOSED);
    this.evaluator.close();
    for (const session of this.activations.values()) {
      for (const record of session.values()) this.invoker.retire(record);
    }
    this.activations.clear();
    this.realmSessions.clear();
    this.prepared.clear();
    this.themeStarts.finishAll();
    this.callbacks.drop(() => true);
    this.hostSites.clear();
    this.registry.close();
    this.islands.close();
    await this.supervisor.close();
  }
}
