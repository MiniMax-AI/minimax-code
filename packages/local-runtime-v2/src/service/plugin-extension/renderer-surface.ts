import { isDeepStrictEqual } from 'node:util';

import {
  BACKDROP_SITE,
  FLOATING_LIST_SITE,
  isHostOnlySite,
  isIslandCapableSite,
  ISLAND_LIMITS,
  ownedSiteKey,
  parseIslandPlainJson,
  stringifyPlainJson,
  isRowListSite,
  siteMatchFieldsOf,
  THEME_STARTING_CODE,
  UI_RENDER_EVENT,
} from '@mavis/shared/plugin-extension';
import type {
  BackdropAppearance,
  BackdropSiteProps,
  Json,
  SiteSpec,
  SiteTable,
  ThemeSiteCoreProps,
} from '@mavis/shared/plugin-extension';

import { settleInBackground } from '../../infra/async/settle.js';
import { SubscriberRegistry } from '../../infra/sse/subscriber-registry.js';
import type { SiteFallbacks } from './authoring/contracts.js';
import { breakerKeyOf, entryLabel, Ring } from './host/breaker.js';
import { filterMatcherOf } from './host/render/site-hooks.js';
import { auditCode, auditStatus } from './services/call-boundary.js';
import type { ExtensionCommandService } from './services/command.service.js';
import type { ExtensionPaneRoster } from './services/ui.service.js';
import { activationExecutionKey } from './preview/activations.js';
import type {
  CompiledSurfaceBundle,
  ExtensionActivation,
  ExtensionAuditRecord,
  ExtensionAuditSink,
  ExtensionEntryList,
  ExtensionHostApi,
  ExtensionIslandFault,
  ExtensionIslandMessage,
  ExtensionQueryAnswerInput,
  ExtensionRendererSurface,
  ExtensionSiteRef,
  ExtensionStreamEvent,
  ExtensionSurfaceEvent,
  ExtensionSurfaceRender,
  HostGestureResponse,
  HostRenderResponse,
} from './contracts.js';

const HEARTBEAT_MS = 15_000;
/**
 * Per-stream backlog a slow reader may hold. Past it the stream ends; the renderer reconnects and
 * refetches entries and every site, so nothing missed stays stale.
 */
const STREAM_MAX_ITEMS = 256;
const STREAM_MAX_BYTES = 512 * 1_024;
const MAX_PROPS_VERSIONS = 2_000;
/** Renderer fallbacks kept per site instance for `inspect`, and instances kept at all. */
const MAX_SITE_FALLBACKS = 16;
const MAX_FALLBACK_SITES = 256;
const MAX_FALLBACK_DETAIL = 200;
/**
 * `report` reason of the paused placeholder's 「重试」: the renderer has no route of its own for it,
 * so it rides `report` and never counts toward the breaker.
 */
const RETRY_REPORT_REASON = 'retry';

/** A stream event stamped when published; without `event` it is a heartbeat. */
interface PublishedEvent {
  readonly timestamp: number;
  readonly event?: ExtensionStreamEvent;
}

/** The map key of one site instance; starts with the JSON session id. */
function siteId(site: ExtensionSiteRef): string {
  return [site.sessionId, site.slot, site.key].map((part) => JSON.stringify(part)).join();
}

/** A failure the HTTP controller maps by `code`. */
class ExtensionSurfaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ExtensionSurfaceError';
  }
}

interface FallbackRecord {
  readonly fallback: SiteFallbacks['fallbacks'][number];
  /** Plugins that drew in the render, read while its trace is fresh. */
  readonly plugins: readonly string[];
}

interface FallbackSite {
  readonly sessionId: string;
  readonly slot: string;
  readonly key: string;
  readonly ring: Ring<FallbackRecord>;
}

interface BackdropThemeFacts {
  /** The three fields a layer compares; also the request props the surface fills in. */
  readonly props: BackdropSiteProps;
  /** The blur, dim and glass the site styles its own layer with, answered as the render's `coreProps`. */
  readonly appearance: BackdropAppearance;
  /** What the host-only `theme` instance answers: the plugin that set the theme and its palette. */
  readonly theme: ThemeSiteCoreProps;
  /** The session's theme revision: monotonic, so it serves as the `theme` instance's `renderSeq`. */
  readonly revision: number;
}

export interface RendererSurfaceDeps {
  readonly host: ExtensionHostApi;
  readonly sites: SiteTable;
  /** Activation records of the session with its overlay applied; also syncs the host. */
  readonly listActivations: (sessionId: string) => readonly ExtensionActivation[];
  readonly subscribe: (listener: (event: ExtensionStreamEvent) => void) => () => void;
  /** The session's open pane tabs: every stream starts with them; the user's close removes one. */
  readonly panes: Pick<ExtensionPaneRoster, 'close' | 'deleteSession' | 'list'>;
  /** The session's plugin commands: every stream starts with them; the user runs one. */
  readonly commands: Pick<ExtensionCommandService, 'snapshot' | 'run' | 'ownerOf'>;
  /** Records the user's breaker resets and command runs. */
  readonly audit: ExtensionAuditSink;
  /** Hands a renderer's answer to the query that asked for it. */
  readonly answerQuery: (input: ExtensionQueryAnswerInput) => void;
  /** The session's theme: what the backdrop draws, how its layer is styled, and the palette. */
  readonly backdropTheme: (sessionId: string) => BackdropThemeFacts;
  /** Makes the window ask the `backdrop` and `theme` instances again. */
  readonly invalidateTheme: (sessionId: string) => void;
  readonly sessionExists: (sessionId: string) => Promise<boolean>;
  readonly nowMs: () => number;
  /** @internal Test seam; production caps tracked props snapshots at `MAX_PROPS_VERSIONS`. */
  readonly maxPropsVersions?: number;
}

/**
 * Renderer transport of one runtime (two.md §7). The disabled state comes from the session's
 * activation records. A session has one view lease here: the routes carry no view identity, so mounts in two windows of one
 * session are not told apart.
 */
export class ExtensionRendererSurfaceService implements ExtensionRendererSurface {
  private readonly versions = new Map<string, number>();
  private readonly leases = new Map<string, string>();
  private readonly propsVersions = new Map<string, { json: string; version: number }>();
  /** The `renderSeq` of a session's backdrop without a theme, per theme revision. */
  private readonly unthemedSeqs = new Map<string, { revision: number; renderSeq: number }>();
  /** Sessions already waiting to invalidate theme sites when their pending `session.start` settles. */
  private readonly themeStartWaits = new Set<string>();
  private readonly fallbackSites = new Map<string, FallbackSite>();
  private readonly streams = new SubscriberRegistry<PublishedEvent>({
    maxItems: STREAM_MAX_ITEMS,
    maxBytes: STREAM_MAX_BYTES,
  });
  private readonly unsubscribe: () => void;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private retrySeq = 0;
  private runSeq = 0;
  private nextPropsVersion = 0;

  constructor(private readonly deps: RendererSurfaceDeps) {
    this.unsubscribe = deps.subscribe((event) => {
      if (event.type === 'entries-changed') this.bump(event.sessionId);
      else if (event.type === 'ui.close') this.retirePaneIslands(event);
      this.streams.publish({ timestamp: deps.nowMs(), event });
    });
    this.heartbeat = setInterval(
      () => this.streams.publish({ timestamp: deps.nowMs() }),
      HEARTBEAT_MS,
    );
    this.heartbeat.unref?.();
  }

  async listEntries(sessionId: string): Promise<ExtensionEntryList> {
    await this.requireSession(sessionId);
    const records = this.deps.listActivations(sessionId);
    const health = this.deps.host.inspect({ sessionId });
    return {
      version: this.versions.get(sessionId) ?? 0,
      viewLease: this.leaseOf(sessionId),
      disabled: this.disabled(records, health),
      renderHooks: this.renderHooks(sessionId, records, health),
      previewPluginIds: this.previewPluginIds(records),
    };
  }

  async render(
    input: Parameters<ExtensionRendererSurface['render']>[0],
  ): ReturnType<ExtensionRendererSurface['render']> {
    await this.requireSession(input.sessionId);
    if (isRowListSite(input.slot)) {
      const target = input.slot === FLOATING_LIST_SITE ? 'floating' : 'above-prompt';
      return {
        kind: 'error',
        code: 'EXTENSION_REQUEST_INVALID',
        message: `${input.slot} is evaluated through ${target}`,
      };
    }
    const site = this.deps.sites.get(input.slot);
    const starting = this.themeStartingResponse(input.sessionId, input.slot, site);
    if (starting) return starting;
    // The backdrop's theme comes from the session, never from the renderer: a stale window draws the
    // wallpaper it believes in, not another plugin's artwork.
    const theme = this.deps.backdropTheme(input.sessionId);
    // A host-only instance is the host's answer alone: no plugin draws it, so no chain runs.
    if (site && isHostOnlySite(site)) {
      return { kind: 'hostDefault', renderSeq: theme.revision, coreProps: jsonOf(theme.theme) };
    }
    const props = themedProps(input.slot, readProps(input.props), theme.props);
    // No theme, no backdrop: a layer that forgets to filter cannot paint over the user's wallpaper.
    if (input.slot === BACKDROP_SITE && theme.props.plugin === '') {
      return {
        kind: 'hostDefault',
        renderSeq: this.unthemedSeq(input.sessionId, theme.revision),
        coreProps: backdropCoreProps(input.slot, theme.appearance, props).coreProps,
      };
    }
    const response = await this.deps.host.render({
      sessionId: input.sessionId,
      slot: input.slot,
      key: input.key,
      ...(isSurface(input.surface) ? { surface: input.surface } : {}),
      props,
      propsVersion: this.propsVersion(input, props),
      viewLease: input.viewLease,
      match: this.matchFields(input.slot, props),
    });
    return decorateRenderResponse(input.slot, theme.appearance, response);
  }

  async gesture(
    input: Parameters<ExtensionRendererSurface['gesture']>[0],
  ): ReturnType<ExtensionRendererSurface['gesture']> {
    await this.requireSession(input.sessionId);
    const site = { sessionId: input.sessionId, slot: input.slot, key: input.key };
    const request = {
      ...site,
      plugin: input.plugin,
      renderSeq: input.renderSeq,
      handle: input.handle,
      ...(input.visibleToken !== undefined ? { visibleToken: input.visibleToken } : {}),
      ...(input.value === undefined ? {} : { value: input.value as Json }),
    };
    return settled(await this.deps.host[input.kind](request));
  }

  async applied(input: Parameters<ExtensionRendererSurface['applied']>[0]): Promise<void> {
    await this.requireSession(input.sessionId);
    this.deps.host.applied(input);
  }

  /**
   * Renderer-side fallbacks are kept for `inspect`; they never count toward the breaker. A
   * `retry` report resets this session's breaker of the plugins that paused the site.
   */
  async report(input: Parameters<ExtensionRendererSurface['report']>[0]): Promise<void> {
    await this.requireSession(input.sessionId);
    if (input.reason !== RETRY_REPORT_REASON) {
      this.recordFallback(input);
      return;
    }
    const site = { sessionId: input.sessionId, slot: input.slot, key: input.key };
    for (const plugin of this.deps.host.retrySite(site)) {
      this.retrySeq += 1;
      this.deps.audit.record({
        origin: { ...plugin, ...site },
        callId: `breaker-reset-${this.retrySeq}`,
        domain: 'host',
        method: 'breaker.reset',
        outcome: { status: 'ok', stampedAt: this.deps.nowMs() },
        durationMs: 0,
      });
    }
  }

  /** The session's fallbacks in renders `pluginId` drew in, by site; newest last. */
  fallbacks(sessionId: string, pluginId: string): readonly SiteFallbacks[] {
    const sites: SiteFallbacks[] = [];
    for (const site of this.fallbackSites.values()) {
      if (site.sessionId !== sessionId) continue;
      const records = site.ring.list(({ plugins }) => plugins.includes(pluginId));
      if (records.length === 0) continue;
      const { slot, key } = site;
      sites.push({ slot, key, fallbacks: records.map(({ fallback }) => fallback) });
    }
    return sites;
  }

  async answerQuery(input: ExtensionQueryAnswerInput): Promise<void> {
    await this.requireSession(input.sessionId);
    this.deps.answerQuery(input);
  }

  async closePane(input: Parameters<ExtensionRendererSurface['closePane']>[0]): Promise<void> {
    await this.requireSession(input.sessionId);
    this.deps.panes.close(input.sessionId, input.pluginId, input.id);
    this.retirePaneIslands(input);
    // Syncs the host with the session's records before it looks for hooks.
    this.deps.listActivations(input.sessionId);
    // The tab is already gone; the plugin's hooks run on their own queue.
    settleInBackground(
      this.deps.host.observe({
        sessionId: input.sessionId,
        event: 'ui.close',
        payload: { sessionId: input.sessionId, id: input.id },
        match: { id: input.id },
        pluginId: input.pluginId,
      }),
    );
  }

  private retirePaneIslands(input: Parameters<ExtensionRendererSurface['closePane']>[0]): void {
    this.deps.host.retireIslands({
      sessionId: input.sessionId,
      slot: 'pane',
      key: ownedSiteKey(input.pluginId, input.id),
    });
  }

  async islandBundle(input: {
    readonly sessionId: string;
    readonly pluginId: string;
    readonly hash: string;
  }): Promise<CompiledSurfaceBundle> {
    await this.requireSession(input.sessionId);
    // The session's records sync the host first: a bundle is served only for a live publication.
    this.deps.listActivations(input.sessionId);
    const bundle = this.deps.host.islandBundle(input.sessionId, input.pluginId, input.hash);
    if (!bundle) {
      throw new ExtensionSurfaceError(
        'EXTENSION_ISLAND_BUNDLE_NOT_FOUND',
        `no surface bundle ${input.hash} of ${input.pluginId} is published in this session`,
      );
    }
    return bundle;
  }

  /** `data_json` is parsed within the post budget before it reaches the owner's queue. */
  async islandMessage(
    input: ExtensionIslandMessage,
  ): Promise<{ readonly handled: boolean; readonly propsJson?: string }> {
    this.requireIslandSite(input.slot);
    await this.requireSession(input.sessionId);
    const { dataJson, ...island } = input;
    const data = parseIslandPlainJson(
      dataJson,
      ISLAND_LIMITS.maxPostValues,
      ISLAND_LIMITS.maxPostDepth,
      ISLAND_LIMITS.maxPostChars,
    );
    if (!data.ok) {
      throw new ExtensionSurfaceError(
        'EXTENSION_REQUEST_INVALID',
        `data_json is no plain JSON within the post limits: ${data.violation.kind}`,
      );
    }
    const answer = await this.deps.host.islandMessage({ ...island, data: data.value });
    if (!answer.handled) return { handled: false };
    return answer.props === undefined
      ? { handled: true }
      : { handled: true, propsJson: stringifyPlainJson(answer.props) };
  }

  async islandFault(input: ExtensionIslandFault): Promise<{ readonly handled: boolean }> {
    this.requireIslandSite(input.slot);
    await this.requireSession(input.sessionId);
    return this.deps.host.islandFault(input);
  }

  private requireIslandSite(slot: string): void {
    if (!isIslandCapableSite(this.deps.sites.get(slot))) {
      throw new ExtensionSurfaceError(
        'EXTENSION_REQUEST_INVALID',
        `site "${slot}" does not support Islands`,
      );
    }
  }

  /** The user's run is audited like a breaker reset: `domain: 'command', method: 'run'`. */
  async runCommand(
    input: Parameters<ExtensionRendererSurface['runCommand']>[0],
  ): ReturnType<ExtensionRendererSurface['runCommand']> {
    await this.requireSession(input.sessionId);
    const origin = this.commandOrigin(input.sessionId, input.command);
    const startedAt = this.deps.nowMs();
    let failure: unknown;
    try {
      return await this.deps.commands.run(input.sessionId, input.command, input.args);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      this.runSeq += 1;
      const code = auditCode(failure);
      const stampedAt = this.deps.nowMs();
      this.deps.audit.record({
        origin,
        callId: `command-run-${this.runSeq}`,
        domain: 'command',
        method: 'run',
        outcome: {
          status: auditStatus({}, failure, code),
          ...(code ? { code } : {}),
          stampedAt,
        },
        durationMs: stampedAt - startedAt,
      });
    }
  }

  /** The activation of the plugin that holds `/command` in the session; `null` when none does. */
  private commandOrigin(sessionId: string, command: string): ExtensionAuditRecord['origin'] {
    const pluginId = this.deps.commands.ownerOf(sessionId, command);
    const activation = this.deps
      .listActivations(sessionId)
      .find((candidate) => candidate.pluginId === pluginId);
    if (!activation) return null;
    const { source, artifactDigest } = activation;
    return {
      pluginId: activation.pluginId,
      source,
      artifactDigest,
      sessionId,
      slot: 'command.run',
      key: command,
    };
  }

  async openStream(sessionId: string, signal?: AbortSignal) {
    await this.requireSession(sessionId);
    return this.events(sessionId, signal);
  }

  deleteSession(sessionId: string): void {
    this.versions.delete(sessionId);
    this.deps.panes.deleteSession(sessionId);
    const lease = this.leases.get(sessionId);
    if (lease) this.deps.host.releaseViewLease(lease);
    this.leases.delete(sessionId);
    this.unthemedSeqs.delete(sessionId);
    this.themeStartWaits.delete(sessionId);
    for (const [key, site] of this.fallbackSites) {
      if (site.sessionId === sessionId) this.fallbackSites.delete(key);
    }
    for (const key of [...this.propsVersions.keys()]) {
      if (key.startsWith(`${JSON.stringify(sessionId)},`)) this.propsVersions.delete(key);
    }
  }

  close(): void {
    clearInterval(this.heartbeat);
    this.unsubscribe();
    this.themeStartWaits.clear();
    this.streams.close();
  }

  /** Returns a retryable error while a theme-capable `session.start` is still deciding the theme. */
  private themeStartingResponse(
    sessionId: string,
    slot: string,
    site: SiteSpec | undefined,
  ): { readonly kind: 'error'; readonly code: string; readonly message: string } | undefined {
    if (!(site && isHostOnlySite(site)) && slot !== BACKDROP_SITE) return undefined;
    const starting = this.deps.host.themeStarting(sessionId);
    if (!starting) return undefined;
    this.awaitThemeStart(sessionId, starting);
    return {
      kind: 'error',
      code: THEME_STARTING_CODE,
      message: 'Session theme is still starting.',
    };
  }

  /** Schedules one theme invalidation for the session when its pending `session.start` round settles. */
  private awaitThemeStart(sessionId: string, starting: Promise<void>): void {
    if (this.themeStartWaits.has(sessionId)) return;
    this.themeStartWaits.add(sessionId);
    settleInBackground(
      (async () => {
        await starting;
        if (this.themeStartWaits.delete(sessionId)) this.deps.invalidateTheme(sessionId);
      })(),
    );
  }

  /**
   * Subscribes at once, so nothing emitted before the first read is lost, and starts with a
   * `pane.snapshot` of every pane tab open in the session at that moment: the roster is the
   * authority, so a renderer that subscribes late, again after a reload or a reconnect, or back on
   * a session it left drops the tabs closed or withdrawn meanwhile and shows the ones opened
   * without it. A `command.snapshot` of the session's plugin commands follows, for the same
   * reason. A reader past the backlog limit gets the end of the stream.
   */
  private events(sessionId: string, signal?: AbortSignal): AsyncIterable<ExtensionSurfaceEvent> {
    const subscription = this.streams.subscribe({
      filter: ({ event }) => event === undefined || concernsSession(event, sessionId),
    });
    const timestamp = this.deps.nowMs();
    const snapshots: readonly ExtensionSurfaceEvent[] = [
      { kind: 'pane.snapshot', timestamp, panes: this.deps.panes.list(sessionId) },
      { kind: 'command.snapshot', timestamp, commands: this.deps.commands.snapshot(sessionId) },
      { kind: 'entries-changed', timestamp, version: this.versions.get(sessionId) ?? 0 },
    ];
    const stop = () => subscription.close();
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    const toFrame = (published: PublishedEvent) => this.toFrame(sessionId, published);
    return (async function* read() {
      try {
        yield* snapshots;
        for (;;) {
          let next: IteratorResult<PublishedEvent>;
          try {
            next = await subscription.next();
          } catch {
            return; // Overflow: the renderer reconnects and refetches.
          }
          if (next.done) return;
          yield toFrame(next.value);
        }
      } finally {
        signal?.removeEventListener('abort', stop);
        stop();
      }
    })();
  }

  private toFrame(sessionId: string, { timestamp, event }: PublishedEvent): ExtensionSurfaceEvent {
    if (event === undefined) return { kind: 'heartbeat', timestamp };
    if (event.type === 'entries-changed') {
      return { kind: 'entries-changed', timestamp, version: this.versions.get(sessionId) ?? 0 };
    }
    if (event.type === 'command.snapshot') {
      return { kind: 'command.snapshot', timestamp, commands: event.commands };
    }
    return sessionFrame(event, timestamp);
  }

  private bump(sessionId: string | undefined): void {
    const sessions = sessionId === undefined ? [...this.leases.keys()] : [sessionId];
    for (const id of sessions) this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
  }

  private leaseOf(sessionId: string): string {
    let lease = this.leases.get(sessionId);
    if (!lease) {
      lease = this.deps.host.issueViewLease(sessionId);
      this.leases.set(sessionId, lease);
    }
    return lease;
  }

  /**
   * Newer than the drawing a `clear` takes down, or the renderer drops the answer as stale; the
   * theme revision cannot serve, it counts separately from the chain's renders. One per revision,
   * so asking again reuses the answer.
   */
  private unthemedSeq(sessionId: string, revision: number): number {
    const known = this.unthemedSeqs.get(sessionId);
    if (known?.revision === revision) return known.renderSeq;
    const renderSeq = this.deps.host.issueRenderSeq();
    this.unthemedSeqs.set(sessionId, { revision, renderSeq });
    return renderSeq;
  }

  /** A site drawn again from the same evaluation reports the same fallback: kept once. */
  private recordFallback(input: Parameters<ExtensionRendererSurface['report']>[0]): void {
    const { sessionId, slot, key, renderSeq, path, reason } = input;
    const detail = input.detail?.slice(0, MAX_FALLBACK_DETAIL);
    const fallback = { renderSeq, path, reason, ...(detail === undefined ? {} : { detail }) };
    const id = siteId(input);
    const site = this.fallbackSites.get(id) ?? {
      sessionId,
      slot,
      key,
      ring: new Ring<FallbackRecord>(MAX_SITE_FALLBACKS),
    };
    // Re-inserted so the least recently reported site leaves first.
    this.fallbackSites.delete(id);
    this.fallbackSites.set(id, site);
    while (this.fallbackSites.size > MAX_FALLBACK_SITES) {
      this.fallbackSites.delete(this.fallbackSites.keys().next().value ?? '');
    }
    if (site.ring.list((known) => isDeepStrictEqual(known.fallback, fallback)).length > 0) return;
    site.ring.push({ fallback, plugins: this.drewIn(input) });
  }

  /** The plugins whose layer drew in the render; a layer that only passed `next()` on did not. */
  private drewIn(site: ExtensionSiteRef & { readonly renderSeq: number }): readonly string[] {
    const trace = this.deps.host
      .inspect({ sessionId: site.sessionId })
      .traces.find(
        ({ slot, key, renderSeq }) =>
          slot === site.slot && key === site.key && renderSeq === site.renderSeq,
      );
    return (trace?.layers ?? [])
      .filter(({ outcome }) => outcome !== 'passthrough' && outcome !== 'skipped')
      .map(({ plugin }) => plugin);
  }

  /** A site instance's props version moves only when its props change, using a monotonic counter. */
  private propsVersion(site: { sessionId: string; slot: string; key: string }, props: object) {
    const key = siteId(site);
    const json = JSON.stringify(props);
    const prior = this.propsVersions.get(key);
    if (prior?.json === json) {
      this.propsVersions.delete(key);
      this.propsVersions.set(key, prior);
      return prior.version;
    }
    this.nextPropsVersion += 1;
    const version = this.nextPropsVersion;
    this.propsVersions.delete(key);
    this.propsVersions.set(key, { json, version });
    const limit = this.deps.maxPropsVersions ?? MAX_PROPS_VERSIONS;
    while (this.propsVersions.size > limit) {
      this.propsVersions.delete(this.propsVersions.keys().next().value ?? '');
    }
    return version;
  }

  /** Matcher values other than the key (`id`) are read from same-named string props. */
  private matchFields(slot: string, props: Readonly<Record<string, Json>>) {
    const fields = { ...siteMatchFieldsOf(slot, props, this.deps.sites) };
    delete fields.id;
    return fields;
  }

  private disabledPluginIdsOf(
    records: readonly ExtensionActivation[],
    health: ReturnType<ExtensionHostApi['inspect']>,
  ): ReadonlySet<string> {
    const live = new Map(records.map((record) => [record.pluginId, record]));
    const disabled = new Set<string>();
    for (const realm of health.disabledPlugins) {
      const at = realm.lastIndexOf('@');
      const record = live.get(realm.slice(0, at));
      if (record && realm.slice(at + 1) === activationExecutionKey(record)) {
        disabled.add(record.pluginId);
      }
    }
    return disabled;
  }

  private disabled(
    records: readonly ExtensionActivation[],
    health: ReturnType<ExtensionHostApi['inspect']>,
  ): ExtensionEntryList['disabled'] {
    const live = new Map(records.map((record) => [record.pluginId, record]));
    const disabled: ExtensionEntryList['disabled'][number][] = [
      ...this.disabledPluginIdsOf(records, health),
    ].map((pluginId) => ({ pluginId }));
    for (const hook of health.disabledHooks) {
      const record = live.get(hook.pluginId);
      if (!record || hook.artifactDigest !== record.artifactDigest) continue;
      disabled.push({ pluginId: hook.pluginId, slot: hook.slot, entry: hook.entry });
    }
    return disabled;
  }

  private renderHooks(
    sessionId: string,
    records: readonly ExtensionActivation[],
    health: ReturnType<ExtensionHostApi['inspect']>,
  ): ExtensionEntryList['renderHooks'] {
    const disabledPlugins = this.disabledPluginIdsOf(records, health);
    const disabledHookKeys = new Set(health.disabledHooks.map((hook) => hook.key));
    const hooks: ExtensionEntryList['renderHooks'][number][] = [];
    records.forEach((record, pluginOrd) => {
      const realmDisabled = disabledPlugins.has(record.pluginId);
      for (const hook of record.scan.hooks) {
        if (hook.slot !== UI_RENDER_EVENT) continue;
        const slot = hook.matcher?.site;
        if (!slot) continue;
        const site = this.deps.sites.get(slot);
        if (!site || isHostOnlySite(site)) continue;
        const matcher = filterMatcherOf(site, hook.matcher);
        const breakerKey = breakerKeyOf({
          pluginId: record.pluginId,
          slot,
          entry: entryLabel(hook.matcher),
          tier: record.tier,
          artifactDigest: record.artifactDigest,
          sessionId,
        });
        const paused = realmDisabled || disabledHookKeys.has(breakerKey);
        hooks.push({
          slot,
          ...(matcher ? { matcher } : {}),
          ...(paused ? { paused: true as const } : {}),
          pluginOrd,
        });
      }
    });
    return hooks;
  }

  private previewPluginIds(records: readonly ExtensionActivation[]): readonly string[] {
    return records.filter((record) => record.tier === 'preview').map((record) => record.pluginId);
  }

  private async requireSession(sessionId: string): Promise<void> {
    if (await this.deps.sessionExists(sessionId)) return;
    throw new ExtensionSurfaceError('SESSION_NOT_FOUND', `session ${sessionId} does not exist`);
  }
}

/** Whether a published event reaches the stream of `sessionId`. */
function concernsSession(event: ExtensionStreamEvent, sessionId: string): boolean {
  if (event.type === 'entries-changed' || (event.type === 'invalidate' && !event.key)) {
    return event.sessionId === undefined || event.sessionId === sessionId;
  }
  return event.sessionId === sessionId;
}

function toastFrame(
  event: Extract<ExtensionStreamEvent, { readonly type: 'ui.toast' }>,
  timestamp: number,
): ExtensionSurfaceEvent {
  const { pluginId, text, tone } = event;
  return { kind: 'toast', timestamp, pluginId, text, ...(tone !== undefined ? { tone } : {}) };
}

function sessionFrame(
  event: Exclude<ExtensionStreamEvent, { readonly type: 'entries-changed' | 'command.snapshot' }>,
  timestamp: number,
): ExtensionSurfaceEvent {
  switch (event.type) {
    case 'invalidate':
      return { kind: 'invalidate', timestamp, slot: event.slot, key: event.key ?? '' };
    case 'ui.toast':
      return toastFrame(event, timestamp);
    case 'ui.open':
      return {
        kind: 'ui.open',
        timestamp,
        pluginId: event.pluginId,
        id: event.id,
        title: event.title,
        ...(event.focus !== undefined ? { focus: event.focus } : {}),
      };
    case 'ui.close':
      return { kind: 'ui.close', timestamp, pluginId: event.pluginId, id: event.id };
    case 'query':
      return {
        kind: 'query',
        timestamp,
        requestId: event.requestId,
        sessionId: event.sessionId,
        op: event.op,
        ...(event.composerSuggest ? { composerSuggest: event.composerSuggest } : {}),
        ...(event.composerFill ? { composerFill: event.composerFill } : {}),
      };
  }
}

function readProps(props: unknown): Readonly<Record<string, Json>> {
  if (props === undefined) return {};
  if (typeof props === 'object' && props !== null && !Array.isArray(props)) {
    return props as Readonly<Record<string, Json>>;
  }
  throw new ExtensionSurfaceError('EXTENSION_REQUEST_INVALID', 'props must be a JSON object');
}

/**
 * The instance props a site is rendered with. Only `backdrop` is themed: its `plugin`, `scene` and
 * `revision` are the session's record, so the layer decides with what the session actually holds
 * and `propsVersion` moves exactly when the theme does.
 */
function themedProps(
  slot: string,
  props: Readonly<Record<string, Json>>,
  theme: BackdropSiteProps,
): Readonly<Record<string, Json>> {
  if (slot !== BACKDROP_SITE) return props;
  return { ...props, plugin: theme.plugin, scene: theme.scene, revision: theme.revision };
}

/**
 * What the site's own layer needs beyond the drawing: the blur, dim and glass the theme asked for.
 * It rides `coreProps`, which carries the host view of a site that has one; the backdrop has no host
 * view, so on that site the field is the site's appearance and nothing else reads it. Answered for
 * a drawn tree and a host default alike. The palette is not here: the `theme` instance answers it.
 */
function backdropCoreProps(
  slot: string,
  appearance: BackdropAppearance,
  existing: Readonly<Record<string, Json>> | undefined,
): { readonly coreProps?: Readonly<Record<string, Json>> } {
  if (slot !== BACKDROP_SITE) return {};
  // The glass is the theme's alone: one a layer wrote through `next(e')` is dropped.
  const kept: Record<string, Json> = { ...existing };
  delete kept.glass;
  return { coreProps: { ...kept, ...jsonOf(appearance) } };
}

function decorateRenderResponse(
  slot: string,
  appearance: BackdropAppearance,
  response: HostRenderResponse,
): ExtensionSurfaceRender {
  // A failed or paused answer carries its code and nothing else; the site shows why.
  if (response.kind === 'error') return response;
  // The theme's appearance rides every answer of this site, not only the ones that drew
  // something: a session whose only layer passed through and a render that timed out answer
  // `hostDefault`, and the blur and dim the theme asked for still style the layer.
  const themed = backdropCoreProps(slot, appearance, response.coreProps);
  if (response.kind === 'tree') {
    const coreProps = themed.coreProps ?? response.coreProps;
    return {
      kind: 'tree',
      renderSeq: response.renderSeq,
      tree: response.tree,
      ...(coreProps ? { coreProps } : {}),
      ...(response.islandBundles ? { islandBundles: response.islandBundles } : {}),
    };
  }
  return { ...response, ...themed };
}

/** A themed answer as wire JSON: plain objects, strings and numbers all the way down. */
function jsonOf(answer: ThemeSiteCoreProps | BackdropAppearance): Readonly<Record<string, Json>> {
  return JSON.parse(JSON.stringify(answer)) as Readonly<Record<string, Json>>;
}

function isSurface(value: string): value is 'desktop' | 'web' | 'tui' {
  return value === 'desktop' || value === 'web' || value === 'tui';
}

function settled(response: HostGestureResponse): { readonly ok: true } | { readonly stale: true } {
  if ('kind' in response) throw new ExtensionSurfaceError(response.code, response.message);
  return response;
}
