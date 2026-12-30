import type { Json, SiteSpec } from '@mavis/shared/plugin-extension';

import type { ExtensionSiteRef } from '../../contracts.js';
import { latestFailure, type HealthLedger, type Ring } from '../breaker.js';
import type {
  ExtensionHostPort,
  HostClock,
  HostDiagnostic,
  HostLimits,
  HostRenderRequest,
  HostRenderResponse,
  RenderTrace,
} from '../contracts.js';
import {
  CLOSED,
  DEADLINE,
  dispatchRender,
  SUPERSEDED,
  type ChainLayer,
  type LayerFailure,
  type LayerOutput,
  type LayerRun,
  type RenderDispatchResult,
} from '../dispatcher.js';
import type { ActivationRecord, Invoker } from '../invoker.js';
import type { WorkerSupervisor } from '../supervisor.js';
import {
  activationKeysOf,
  dispatchBand,
  pausedBandRows,
  realmKeysOf,
  type BandJob,
} from './above-prompt-band.js';
import { handleSites, type HandleSiteOptions } from './handle-sites.js';
import type { HostSiteLru } from './host-site-lru.js';
import { buildPublishedRenderResponse, type IslandRegistry } from './island-registry.js';
import type { RenderRegistry, StateDep } from './render-registry.js';
import {
  abortedRenderResponse,
  checkMixedToolGroupHost,
  issuedLayersOf,
  recordSettledLayers,
  renderLayerEvent,
  renderTraceOf,
  sanitizeLayerSiteProps,
  stateDepsChanged,
  type ResolvedLayer,
} from './site-hooks.js';
import { isCoreOnly, siteCore } from './tree-guard.js';

interface RenderPass {
  readonly renderSeq: number;
  readonly result: RenderDispatchResult;
  readonly deps: StateDep[];
  /** The band's row anchors and per-hook breaker keys of the published handles. */
  readonly handles?: HandleSiteOptions;
}

export interface RenderJob {
  readonly request: HostRenderRequest;
  readonly site: SiteSpec;
  readonly siteKey: string;
  readonly claimId: number;
  /** Every layer that runs, in both steps of a band. */
  readonly layers: readonly ResolvedLayer[];
  readonly composite: string;
  readonly traceDigest: string;
  readonly band?: BandJob;
}

export interface RenderEvaluatorDeps {
  readonly limits: HostLimits;
  readonly clock: HostClock;
  readonly ledger: HealthLedger;
  readonly registry: RenderRegistry;
  readonly hostSites: HostSiteLru;
  readonly islands: IslandRegistry;
  readonly invoker: Invoker;
  readonly supervisor: WorkerSupervisor;
  readonly diagnostics: Ring<HostDiagnostic>;
  readonly traces: Ring<RenderTrace>;
  readonly emit: ExtensionHostPort['emit'];
  readonly diagnose: (entry: Omit<HostDiagnostic, 'at'>) => void;
  readonly recordFailure: (
    layer: Pick<ChainLayer, 'plugin' | 'breakerKey'>,
    failure: LayerFailure,
    where: { readonly sessionId?: string; readonly slot?: string; readonly key?: string },
    counted?: boolean,
  ) => void;
  readonly stateVersions: (
    sessionId: string,
    pluginId: string,
  ) => Readonly<Record<string, number>> | undefined;
  readonly isLive: (record: ActivationRecord) => boolean;
  readonly clearSiteFrame: (siteKey: string, site: ExtensionSiteRef) => void;
  readonly closed: () => boolean;
}

/**
 * Runs, reruns on mid-pass invalidation or `ctx.state` writes, and publishes or aborts a site's
 * render fold while owning in-flight render controllers and per-(session, plugin) invalidation
 * epochs.
 */
export class RenderEvaluator {
  private readonly inflight = new Map<string, AbortController>();
  private readonly invalidations = new Map<string, number>();
  private invalidationSeq = 0;

  constructor(private readonly deps: RenderEvaluatorDeps) {}

  cancelSite(siteKey: string): void {
    this.inflight.get(siteKey)?.abort(SUPERSEDED);
    this.inflight.delete(siteKey);
  }

  abortSession(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const [siteKey, controller] of [...this.inflight]) {
      if (!siteKey.startsWith(prefix)) continue;
      controller.abort(SUPERSEDED);
      this.inflight.delete(siteKey);
    }
  }

  recordInvalidation(sessionId: string, pluginId: string): void {
    this.invalidationSeq += 1;
    this.invalidations.set(`${sessionId}\u0000${pluginId}`, this.invalidationSeq);
  }

  deleteSession(sessionId: string): void {
    this.abortSession(sessionId);
    const prefix = `${sessionId}\u0000`;
    for (const key of [...this.invalidations.keys()]) {
      if (key.startsWith(prefix)) this.invalidations.delete(key);
    }
  }

  close(): void {
    for (const controller of this.inflight.values()) controller.abort(CLOSED);
    this.inflight.clear();
    this.invalidations.clear();
  }

  async evaluate(job: RenderJob): Promise<HostRenderResponse> {
    if (this.deps.closed()) {
      this.deps.registry.clearPendingClaim(job.siteKey, job.claimId);
      return { kind: 'error', code: 'EXTENSION_HOST_CLOSED', message: 'host closed' };
    }
    this.cancelSite(job.siteKey);
    const controller = new AbortController();
    this.inflight.set(job.siteKey, controller);
    const deadline = this.deps.clock.setTimeout(
      () => controller.abort(DEADLINE),
      this.deps.limits.renderDeadlineMs,
    );
    try {
      let currentJob = job;
      for (let attempt = 0; ; attempt += 1) {
        const invalidationBefore = this.snapshotInvalidations(currentJob);
        const pass = await this.executePass(currentJob, controller.signal);
        const abortReason = this.passAbortReason(currentJob, pass, controller);
        if (abortReason !== undefined) {
          return this.aborted(currentJob, pass, abortReason || undefined);
        }
        const dirty = this.isPassDirty(currentJob, pass, invalidationBefore);
        const nextJob =
          dirty && attempt < this.deps.limits.maxDirtyReruns
            ? this.filterRunnableJob(currentJob)
            : undefined;
        if (nextJob) {
          this.discard(pass, currentJob.layers);
          currentJob = nextJob;
          continue;
        }
        return this.publish(currentJob, pass, dirty);
      }
    } finally {
      this.deps.clock.clearTimeout(deadline);
      if (this.inflight.get(job.siteKey) === controller) this.inflight.delete(job.siteKey);
      this.deps.registry.clearPendingClaim(job.siteKey, job.claimId);
    }
  }

  private executePass(job: RenderJob, signal: AbortSignal): Promise<RenderPass> {
    return job.band
      ? this.bandPass(job.request, job.band, signal)
      : this.renderPass(job.request, job.site, job.layers, signal);
  }

  private filterRunnableJob(job: RenderJob): RenderJob | undefined {
    const runnable = (layer: ResolvedLayer) =>
      !this.deps.ledger.isHookDisabled(layer.breakerKey) &&
      !this.deps.ledger.isRealmDisabled(layer.activation.realmKey);
    if (job.layers.every(runnable)) return job;
    if (!job.band) {
      const layers = job.layers.filter(runnable);
      if (layers.length === 0) return undefined;
      return {
        ...job,
        layers,
        composite: activationKeysOf(layers),
        traceDigest: realmKeysOf(layers),
      };
    }
    const rowLayers = job.band.rowLayers.filter(runnable);
    const listLayers = job.band.listLayers.filter(runnable);
    if (job.band.rowLayers.length > 0 && rowLayers.length === 0) return undefined;
    const layers = [...rowLayers, ...listLayers];
    if (layers.length === 0) return undefined;
    return {
      ...job,
      layers,
      composite: `rows:${activationKeysOf(rowLayers)}|list:${activationKeysOf(listLayers)}`,
      traceDigest: `rows:${realmKeysOf(rowLayers)}|list:${realmKeysOf(listLayers)}`,
      band: { ...job.band, rowLayers, listLayers },
    };
  }

  private snapshotInvalidations(job: RenderJob): ReadonlyMap<string, number> {
    const before = new Map<string, number>();
    for (const layer of job.layers) {
      before.set(
        layer.plugin,
        this.invalidations.get(`${job.request.sessionId}\u0000${layer.plugin}`) ?? 0,
      );
    }
    return before;
  }

  private passAbortReason(
    job: RenderJob,
    pass: RenderPass,
    controller: AbortController,
  ): string | undefined {
    if (this.deps.closed()) return CLOSED;
    if (pass.result.abortReason) return pass.result.abortReason;
    if (controller.signal.aborted) {
      return typeof controller.signal.reason === 'string' ? controller.signal.reason : '';
    }
    if (!job.layers.every((layer) => this.deps.isLive(layer.activation))) return SUPERSEDED;
    return undefined;
  }

  private isPassDirty(
    job: RenderJob,
    pass: RenderPass,
    invalidationBefore: ReadonlyMap<string, number>,
  ): boolean {
    const invalidated = [...invalidationBefore].some(
      ([pluginId, before]) =>
        (this.invalidations.get(`${job.request.sessionId}\u0000${pluginId}`) ?? 0) !== before,
    );
    if (invalidated) return true;
    return stateDepsChanged(pass.deps, (pluginId) =>
      this.deps.stateVersions(job.request.sessionId, pluginId),
    );
  }

  private async renderPass(
    request: HostRenderRequest,
    site: SiteSpec,
    layers: readonly ResolvedLayer[],
    signal: AbortSignal,
  ): Promise<RenderPass> {
    const renderSeq = this.deps.registry.nextSeq();
    const deps: StateDep[] = [];
    const result = await dispatchRender<ResolvedLayer>({
      ...this.passOptions(request, signal),
      layers,
      core: siteCore(site),
      run: (input) => this.runRenderLayer(input, { renderSeq, site, deps }),
      sanitizeNextProps: (layer, currentProps, candidateProps) =>
        sanitizeLayerSiteProps({
          request,
          pluginId: layer.plugin,
          currentProps,
          candidateProps,
          diagnose: this.deps.diagnose,
        }),
    });
    recordSettledLayers(result.layers, layers, (layer) =>
      this.deps.ledger.recordSuccess(layer.breakerKey),
    );
    return { renderSeq, result, deps };
  }

  private async bandPass(
    request: HostRenderRequest,
    band: BandJob,
    signal: AbortSignal,
  ): Promise<RenderPass> {
    const renderSeq = this.deps.registry.nextSeq();
    const deps: StateDep[] = [];
    const { result, handles } = await dispatchBand({
      ...band,
      ...this.passOptions(request, signal),
      run: (input, site) => this.runRenderLayer(input, { renderSeq, site, deps }),
      onSuccess: (layer) => this.deps.ledger.recordSuccess(layer.breakerKey),
    });
    return { renderSeq, result, deps, handles };
  }

  private passOptions(request: HostRenderRequest, signal: AbortSignal) {
    return {
      event: {
        slot: request.slot,
        key: request.key,
        surface: request.surface ?? 'desktop',
        props: request.props,
      },
      signal,
      budgetMs: this.deps.limits.ownTimeBudgetMs,
      clock: this.deps.clock,
      onFailure: (layer: ResolvedLayer, failure: LayerFailure) =>
        this.deps.recordFailure(layer, failure, request),
      onUncountedFailure: (layer: ResolvedLayer, failure: LayerFailure) =>
        this.deps.recordFailure(layer, failure, request, false),
    };
  }

  private async runRenderLayer(
    input: LayerRun<ResolvedLayer>,
    pass: { readonly renderSeq: number; readonly site: SiteSpec; readonly deps: StateDep[] },
  ): Promise<LayerOutput> {
    const { layer } = input;
    const { site } = pass;
    const result = await this.deps.invoker.invoke({
      activation: layer.activation,
      kind: 'render',
      target: { type: 'expected', hook: layer.hook },
      breakerKey: layer.breakerKey,
      writable: false,
      signal: input.signal,
      budget: input.budget,
      site: { slot: input.event.slot, key: input.event.key },
      event: renderLayerEvent(layer, site, input.event),
      render: { renderSeq: pass.renderSeq, spec: site },
      onNext: (event) => input.next(event),
    });
    pass.deps.push(...result.deps);
    return {
      tree: result.invocation.tree ?? siteCore(site),
      own: result.invocation.own ?? [],
      ...(result.invocation.ownIslands ? { ownIslands: result.invocation.ownIslands } : {}),
      ...(result.invocation.limitExceeded
        ? { limitExceeded: result.invocation.limitExceeded }
        : {}),
    };
  }

  private aborted(
    job: RenderJob,
    pass: RenderPass,
    reason: string | undefined,
  ): HostRenderResponse {
    this.discard(pass, job.layers);
    if (reason === DEADLINE) {
      this.pushTrace(job.request, job.traceDigest, pass);
      if (this.deps.registry.holdsPending(job.siteKey, job.claimId)) {
        this.deps.clearSiteFrame(job.siteKey, job.request);
      }
    }
    return abortedRenderResponse(reason, pass.renderSeq, job.request.props);
  }

  /** Frees handles a discarded pass bound in its realms. */
  private discard(pass: RenderPass, layers: readonly ResolvedLayer[]): void {
    for (const layer of layers) {
      this.deps.supervisor
        .slotHosting(layer.activation.realmKey)
        ?.release(layer.activation.realmKey, [pass.renderSeq]);
    }
  }

  private publish(job: RenderJob, pass: RenderPass, dirty = false): HostRenderResponse {
    const { request } = job;
    const tree = pass.result.tree;
    const coreOnly = isCoreOnly(tree, siteCore(job.site));
    const pausedRows = pausedBandRows(job.band, coreOnly);
    if (pausedRows) {
      this.discard(pass, job.layers);
      this.pushTrace(request, job.traceDigest, pass);
      if (this.deps.registry.commitClaim(job.siteKey, job.claimId)) {
        this.deps.hostSites.touch(request.sessionId, job.site, job.siteKey, request.key);
        this.deps.hostSites.setPaused(request.sessionId, job.siteKey, pausedRows);
        this.deps.clearSiteFrame(job.siteKey, request);
      }
      return {
        kind: 'error',
        code: 'EXTENSION_DISABLED',
        message: latestFailure(this.deps.diagnostics, request.sessionId, [
          ...new Set(pausedRows.map((entry) => entry.pluginId)),
        ]),
      };
    }
    const missingMixedHost = checkMixedToolGroupHost(request, tree, this.deps.diagnose);
    if (!this.deps.registry.commitClaim(job.siteKey, job.claimId)) {
      this.discard(pass, job.layers);
      this.pushTrace(request, job.traceDigest, pass);
      return { kind: 'hostDefault', renderSeq: pass.renderSeq, coreProps: request.props };
    }
    if (missingMixedHost) this.discard(pass, job.layers);
    // Handles and row anchors compare the tree with what the layers drew: they are read before the
    // host adds its own `incarnation` to the Islands.
    const handles = missingMixedHost ? new Map() : handleSites(tree, pass.handles);
    const response = buildPublishedRenderResponse({
      islands: this.deps.islands,
      request,
      renderSeq: pass.renderSeq,
      tree,
      layers: job.layers,
      coreOnly: coreOnly || missingMixedHost,
      hasCore: pass.result.core !== undefined,
      coreProps: missingMixedHost
        ? request.props
        : this.coreProps(request, pass.result.core?.props),
      isLive: this.deps.isLive,
      diagnose: this.deps.diagnose,
    });
    this.deps.registry.publish(pass.renderSeq, {
      sessionId: request.sessionId,
      slot: request.slot,
      key: request.key,
      siteKey: job.siteKey,
      handles,
      layers: issuedLayersOf(job.layers),
    });
    if (!dirty) {
      this.deps.registry.remember({
        sessionId: request.sessionId,
        siteKey: job.siteKey,
        slot: request.slot,
        key: request.key,
        renderSeq: pass.renderSeq,
        propsVersion: request.propsVersion,
        composite: job.composite,
        deps: pass.deps,
        realmKeys: new Set(job.layers.map((layer) => layer.activation.realmKey)),
        response,
      });
    } else {
      this.deps.registry.forget((evaluation) => evaluation.siteKey === job.siteKey);
    }
    this.deps.hostSites.touch(request.sessionId, job.site, job.siteKey, request.key);
    this.pushTrace(request, job.traceDigest, pass);
    if (dirty) {
      this.deps.emit({
        type: 'invalidate',
        sessionId: request.sessionId,
        slot: request.slot,
        key: request.key,
      });
    }
    return response;
  }

  private pushTrace(request: HostRenderRequest, traceDigest: string, pass: RenderPass): void {
    this.deps.traces.push(renderTraceOf(request, traceDigest, pass.renderSeq, pass.result.layers));
  }

  private coreProps(
    request: HostRenderRequest,
    props: Readonly<Record<string, Json>> | undefined,
  ): Readonly<Record<string, Json>> {
    if (!props || props === request.props) return request.props;
    return sanitizeLayerSiteProps({
      request,
      currentProps: request.props,
      candidateProps: props,
      diagnose: this.deps.diagnose,
    });
  }
}
