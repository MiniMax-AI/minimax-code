import {
  ISLAND_LIMITS,
  isUiRenderSite,
  parseOwnedSiteKey,
  UI_RENDER_EVENT,
} from '@mavis/shared/plugin-extension';
import type { Json, SiteTable } from '@mavis/shared/plugin-extension';

import { matcherIdentity, matchesObserveHook } from '../../sdk/contracts/events.js';
import { breakerKeyOf, entryLabel } from '../breaker.js';
import type { HealthLedger } from '../breaker.js';
import type {
  HostDiagnostic,
  HostGestureResponse,
  HostIslandFaultRequest,
  HostIslandMessageRequest,
  HostIslandMessageResponse,
  HostObserveRequest,
} from '../contracts.js';
import type { ActivationRecord, InvokeRequest } from '../invoker.js';
import type { IslandRegistry, LiveIsland } from './island-registry.js';
import { GestureQueues, siteKeyOf } from './render-registry.js';

/**
 * `ui.message` and `ui.fault` of live Islands (Island design §5.1, §5.7). Both reach only the
 * plugin that owns the Island, as the host's record of its `incarnation` says, never the plugin a
 * request names.
 */

/** One `ui.message` hook run, on the host's action path (own-time budget, breaker, audit). */
interface IslandHookJob {
  readonly activation: ActivationRecord;
  readonly kind: 'event';
  readonly breakerKey: string;
  readonly target: InvokeRequest['target'];
  readonly site: { readonly slot: string; readonly key: string };
  readonly event: Json;
}

export interface IslandDispatchDeps {
  readonly islands: IslandRegistry;
  readonly sites: SiteTable;
  readonly ledger: HealthLedger;
  readonly activation: (sessionId: string, pluginId: string) => ActivationRecord | undefined;
  readonly run: (job: IslandHookJob) => Promise<HostGestureResponse>;
  /** Queues an observe event for its hooks and resolves once they settled. */
  readonly observe: (request: HostObserveRequest) => Promise<void>;
  /** Current uninvalidated publication `renderSeq` of `siteKey` (resident or LRU-tombstoned). */
  readonly publicationSeq: (sessionId: string, siteKey: string) => number | undefined;
  /** Consumes `renderSeq` and emits `invalidate` when no other redraw invalidated `siteKey` yet. */
  readonly invalidatePublication: (sessionId: string, siteKey: string, renderSeq: number) => void;
  readonly diagnose: (entry: Omit<HostDiagnostic, 'at'>) => void;
  readonly closed: () => boolean;
}

export class IslandDispatch {
  /** `ui.message` tasks per `(session, plugin)`, apart from presses and observe events. */
  private readonly queues = new GestureQueues(ISLAND_LIMITS.messageQueueCapacity);

  constructor(private readonly deps: IslandDispatchDeps) {}

  dropSession(sessionId: string): void {
    this.queues.dropSession(sessionId);
  }

  async message(request: HostIslandMessageRequest): Promise<HostIslandMessageResponse> {
    const live = this.deps.closed() ? undefined : this.live(request);
    if (!live) return { handled: false };
    const { island } = live;
    const queued = await this.queues.enqueue(island.sessionId, island.pluginId, () =>
      this.runMessage(request),
    );
    if ('handled' in queued) return queued;
    this.deps.diagnose({
      code: 'EXTENSION_ISLAND_MESSAGE_DROPPED',
      message: `a post of Island "${island.islandKey}" was dropped: ${queued.message}`,
      ...where(island),
    });
    return { handled: false };
  }

  /**
   * A mounted Island failed in the window. Its one automatic redraw is reserved before the owner's
   * `ui.fault` hooks run, so faults arriving together redraw once: after the hooks, the site is
   * evaluated again only when a hook matched, the Island still lives and nothing (a state write the
   * site reads, `invalidate`, a newer render) has made the site draw again meanwhile.
   */
  async fault(request: HostIslandFaultRequest): Promise<{ readonly handled: boolean }> {
    const live = this.deps.closed() ? undefined : this.live(request);
    if (!live) return { handled: false };
    const { island, activation } = live;
    const reason = oneLine(request.reason, ISLAND_LIMITS.outerFaultReasonMax);
    this.deps.diagnose({
      code: 'EXTENSION_ISLAND_FAULT',
      message: `Island "${island.islandKey}" (${island.modulePath}) failed at ${request.phase}: ${reason}`,
      ...where(island),
    });
    const reserved = !island.faultAutoInvalidated;
    island.faultAutoInvalidated = true;
    const siteKey = siteKeyOf(island.sessionId, island.slot, island.key);
    const pubSeqBefore = this.deps.publicationSeq(island.sessionId, siteKey);
    const matched = this.hooks(activation, 'ui.fault', island).length > 0;
    await this.deps.observe({
      sessionId: island.sessionId,
      event: 'ui.fault',
      payload: { ...islandEvent(island, this.deps.sites), phase: request.phase, reason },
      match: { element: island.islandKey },
      pluginId: island.pluginId,
      signal: island.signal,
    });
    if (!this.deps.islands.isLive(island)) return { handled: false };
    if (
      reserved &&
      matched &&
      pubSeqBefore !== undefined &&
      this.deps.publicationSeq(island.sessionId, siteKey) === pubSeqBefore
    ) {
      this.deps.invalidatePublication(island.sessionId, siteKey, pubSeqBefore);
    }
    return { handled: true };
  }

  /**
   * The live Island a renderer request names: the host's record by `incarnation` decides which
   * plugin, key and module it is; what the request says only has to agree.
   */
  private live(request: HostIslandMessageRequest | HostIslandFaultRequest) {
    const island = this.deps.islands.lookup(request);
    if (
      !island ||
      island.pluginId !== request.pluginId ||
      island.islandKey !== request.islandKey ||
      island.modulePath !== request.modulePath
    ) {
      return undefined;
    }
    const activation = this.deps.activation(island.sessionId, island.pluginId);
    return activation?.seq === island.activationId ? { island, activation } : undefined;
  }

  /**
   * One post: the owner's matching `ui.message` hooks in registration order, each its own action
   * with a writable `ctx`; the first valid `props` answers. The Island must still be live when its
   * turn comes and after the hooks ran.
   */
  private async runMessage(request: HostIslandMessageRequest): Promise<HostIslandMessageResponse> {
    const live = this.live(request);
    if (!live) return { handled: false };
    const { island, activation } = live;
    const event = { ...islandEvent(island, this.deps.sites), data: request.data };
    const hooks = this.hooks(activation, 'ui.message', island);
    if (hooks.length === 0) return { handled: false };
    let props: Readonly<Record<string, Json>> | undefined;
    for (const { hook, breakerKey, entry } of hooks) {
      if (!this.deps.islands.isLive(island)) return { handled: false };
      const response = await this.deps.run({
        activation,
        // surface.post also runs on timers, so a message cannot attest to a user gesture.
        kind: 'event',
        breakerKey,
        target: { type: 'expected', hook },
        site: { slot: 'ui.message', key: entry },
        event,
      });
      if (!('ok' in response)) continue;
      const answer = this.propsOf(response.message, island);
      props ??= answer;
    }
    if (!this.deps.islands.isLive(island)) return { handled: false };
    return props ? { handled: true, props } : { handled: true };
  }

  /** A hook's valid `props`; an invalid answer is diagnosed and passed over. */
  private propsOf(
    answer: Extract<HostGestureResponse, { readonly ok: true }>['message'],
    island: LiveIsland,
  ): Readonly<Record<string, Json>> | undefined {
    if (!answer) return undefined;
    if ('props' in answer) return answer.props;
    this.deps.diagnose({
      code: 'EXTENSION_ISLAND_PROPS_INVALID',
      message: `a ui.message hook of Island "${island.islandKey}" answered no plain JSON { props }`,
      ...where(island),
    });
    return undefined;
  }

  /** The activation's hooks of `event` that match the Island, once per matcher, not paused. */
  private hooks(
    activation: ActivationRecord,
    event: 'ui.message' | 'ui.fault',
    island: LiveIsland,
  ) {
    const { input } = activation;
    const match = { element: island.islandKey };
    const seen = new Set<string>();
    return input.artifact.hooks.flatMap((hook) => {
      if (!matchesObserveHook(hook, event, match)) return [];
      const identity = entryLabel(matcherIdentity(event, hook.matcher));
      if (seen.has(identity)) return [];
      seen.add(identity);
      const entry = entryLabel(hook.matcher);
      const breakerKey = breakerKeyOf({
        pluginId: input.pluginId,
        slot: event,
        entry,
        tier: input.tier,
        artifactDigest: input.artifact.digest,
        sessionId: input.sessionId,
      });
      return this.deps.ledger.isHookDisabled(breakerKey) ? [] : [{ hook, breakerKey, entry }];
    });
  }
}

function where(island: LiveIsland) {
  return {
    pluginId: island.pluginId,
    sessionId: island.sessionId,
    slot: island.slot,
    key: island.key,
  };
}

/** What every Island event carries besides its own fields. */
function islandEvent(island: LiveIsland, sites: SiteTable): Record<string, Json> {
  const site = sites.get(island.slot);
  let id: string | undefined;
  let key: string | undefined;
  if (site?.ownerKind === 'host') {
    key = island.key;
  } else if (site?.ownerKind === 'plugin' || site?.drawnBy === UI_RENDER_EVENT) {
    id = parseOwnedSiteKey(island.key)?.id;
  } else if (site && (!isUiRenderSite(site) || site.matcherFields.length > 0)) {
    id = island.key;
  }
  return {
    sessionId: island.sessionId,
    site: island.slot,
    ...(id === undefined ? {} : { id }),
    ...(key === undefined ? {} : { key }),
    element: island.islandKey,
    module: island.modulePath,
  };
}

/** One line without control characters, at most `max` characters, never splitting a surrogate pair. */
function oneLine(text: string, max: number): string {
  let line = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    const control =
      code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    line += control ? ' ' : char;
  }
  line = line.replace(/ {2,}/gu, ' ').trim();
  if (line.length <= max) return line;
  let cut = max - 1;
  const last = line.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${line.slice(0, cut)}…`;
}
