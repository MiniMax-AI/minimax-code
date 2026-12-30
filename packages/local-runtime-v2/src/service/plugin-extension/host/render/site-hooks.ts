import {
  BACKDROP_SITE,
  isHostOnlySite,
  isRowListSite,
  isRowSite,
  parseOwnedSiteKey,
  pickBestSiteMatcher,
  sanitizeSitePropsRewrite,
  SITE_CORE_REWRITABLE,
  TOOL_GROUP_SITE,
  UI_RENDER_EVENT,
} from '@mavis/shared/plugin-extension';
import type {
  BackdropSiteProps,
  Json,
  RenderTree,
  SiteOwnerKind,
  SiteSpec,
  SiteTable,
} from '@mavis/shared/plugin-extension';

import { breakerKeyOf, entryLabel } from '../breaker.js';
import type { HealthLedger } from '../breaker.js';
import { EXTENSION_TIER_ORDER } from '../contracts.js';
import type {
  ExpectedHook,
  ExtensionTier,
  HostDiagnostic,
  HostErrorResponse,
  HostGestureRequest,
  HostGestureResponse,
  HostRenderRequest,
  HostRenderResponse,
  RenderTrace,
  RenderTraceLayer,
  SiteMatchFields,
} from '../contracts.js';
import { CLOSED, CRASHED, DEADLINE } from '../dispatcher.js';
import type { ChainLayer, SlotEnvelope } from '../dispatcher.js';
import type { ActivationRecord } from '../invoker.js';
import { siteKeyOf } from './render-registry.js';
import type {
  Evaluation,
  GestureTarget,
  IssuedLayer,
  IssuedRender,
  RenderRegistry,
  StateDep,
} from './render-registry.js';
import { handleKey, hasHostNode } from './tree-guard.js';

/** One plugin's hook on a site instance, in chain order. */
export interface ResolvedLayer extends ChainLayer {
  readonly activation: ActivationRecord;
  readonly hook: ExpectedHook;
}

/**
 * The matcher values a site instance compares and, on a site marked `drawnBy` (the pane), the
 * plugin its `<pluginId>/<id>` key belongs to: that plugin must be active for the instance to draw,
 * but every plugin's matching hook is a layer.
 */
export interface SiteClaim {
  readonly fields: SiteMatchFields;
  readonly owner?: string;
}

export interface PausedLayer {
  readonly pluginId: string;
  readonly breakerKey: string;
  readonly realmKey: string;
  readonly artifactDigest: string;
  readonly tier: ExtensionTier;
}

export function siteOwnerKindOf(site: SiteSpec): SiteOwnerKind {
  if (site.ownerKind) return site.ownerKind;
  return site.drawnBy === UI_RENDER_EVENT ? 'plugin' : 'singleton';
}

/** Extracts only the site's declared matcher fields, omitting `site` and render options. */
export function filterMatcherOf(
  site: SiteSpec,
  matcher: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (!matcher) return undefined;
  const filtered: Record<string, string> = {};
  for (const field of site.matcherFields) {
    const value = matcher[field.name];
    if (value !== undefined) filtered[field.name] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

function findSiteHook(
  hooks: readonly ExpectedHook[],
  site: SiteSpec,
  fields: SiteMatchFields,
): ExpectedHook | undefined {
  if (isHostOnlySite(site)) return undefined;
  const candidates = hooks
    .filter((hook) => hook.slot === UI_RENDER_EVENT && hook.matcher?.site === site.slot)
    .map((hook) => ({ hook, matcher: filterMatcherOf(site, hook.matcher) }));
  return pickBestSiteMatcher(site, candidates, fields)?.hook;
}

function siteClaimOf(site: SiteSpec, request: HostRenderRequest): SiteClaim | undefined {
  const ownerKind = siteOwnerKindOf(site);
  if (ownerKind === 'plugin') {
    const owned = parseOwnedSiteKey(request.key);
    return owned ? { fields: { id: owned.id }, owner: owned.pluginId } : undefined;
  }
  if (ownerKind === 'host') {
    if (request.key.length === 0) return undefined;
    return { fields: { ...request.match } };
  }
  if (site.matcherFields.length === 0 ? request.key !== site.slot : request.key.length === 0) {
    return undefined;
  }
  return { fields: { id: request.key, ...request.match } };
}

function backdropEventOf(props?: Readonly<Record<string, Json>>): Readonly<Record<string, Json>> {
  const { plugin, scene, revision } = (props ?? {}) as Partial<BackdropSiteProps>;
  return {
    site: BACKDROP_SITE,
    props: {
      plugin: typeof plugin === 'string' ? plugin : '',
      scene: typeof scene === 'string' ? scene : '',
      revision: typeof revision === 'number' ? revision : 0,
    },
  };
}

function uiRenderEventOf(
  site: SiteSpec,
  key: string,
  props?: Readonly<Record<string, Json>>,
): Readonly<Record<string, Json>> {
  if (site.slot === BACKDROP_SITE) return backdropEventOf(props);
  // Row-list sites (`above-prompt-list`, `floating-list`) see the rows the band drew, or the ones
  // the layer before them let through.
  if (isRowListSite(site.slot)) {
    return { site: site.slot, props: { rows: Array.isArray(props?.rows) ? props.rows : [] } };
  }
  const ownerKind = siteOwnerKindOf(site);
  if (ownerKind === 'plugin') {
    return { site: site.slot, id: parseOwnedSiteKey(key)?.id ?? '' };
  }
  if (ownerKind === 'host') {
    return { site: site.slot, key, props: props ?? {} };
  }
  return { site: site.slot };
}

/** The activation's layer on the claimed instance. */
function layerOf(
  record: ActivationRecord,
  site: SiteSpec,
  claim: SiteClaim,
): ResolvedLayer | undefined {
  const { input } = record;
  const hook = findSiteHook(input.artifact.hooks, site, claim.fields);
  if (!hook) return undefined;
  return {
    plugin: input.pluginId,
    tier: input.tier,
    breakerKey: breakerKeyOf({
      pluginId: input.pluginId,
      slot: site.slot,
      entry: entryLabel(hook.matcher),
      tier: input.tier,
      artifactDigest: input.artifact.digest,
      sessionId: input.sessionId,
    }),
    activation: record,
    hook,
  };
}

/** `next(e')` may only rewrite site props the site has, each with a value of the same JSON kind (two.md §7). */
function keepsSitePropKinds(
  original: Readonly<Record<string, Json>>,
  props: Readonly<Record<string, Json>>,
): boolean {
  return Object.entries(props).every(([name, value]) => {
    const before = Object.hasOwn(original, name) ? original[name] : undefined;
    if (before === undefined) return false;
    return before === null || value === null || jsonKind(before) === jsonKind(value);
  });
}

/** The session's activations whose revision is not disabled, in chain order. */
export function liveActivationsOf(
  activations: Iterable<ActivationRecord>,
  ledger: HealthLedger,
): ActivationRecord[] {
  return [...activations]
    .filter((record) => !ledger.isRealmDisabled(record.realmKey))
    .sort(
      (a, b) =>
        EXTENSION_TIER_ORDER.indexOf(a.input.tier) - EXTENSION_TIER_ORDER.indexOf(b.input.tier) ||
        a.seq - b.seq,
    );
}

/** The instance's live layers, in chain order. */
export function resolveLayersOf(
  records: readonly ActivationRecord[],
  site: SiteSpec,
  claim: SiteClaim,
  ledger: HealthLedger,
): ResolvedLayer[] {
  const layers: ResolvedLayer[] = [];
  for (const record of records) {
    const layer = layerOf(record, site, claim);
    if (layer && !ledger.isHookDisabled(layer.breakerKey)) layers.push(layer);
  }
  return layers;
}

/** Plugins with a layer on this site that the breaker or a crash took out in this session. */
export function pausedLayersOf(
  activations: Iterable<ActivationRecord>,
  site: SiteSpec,
  claim: SiteClaim,
  ledger: HealthLedger,
): PausedLayer[] {
  const paused: PausedLayer[] = [];
  for (const record of activations) {
    const layer = layerOf(record, site, claim);
    if (!layer) continue;
    if (ledger.isRealmDisabled(record.realmKey) || ledger.isHookDisabled(layer.breakerKey)) {
      paused.push({
        pluginId: record.input.pluginId,
        breakerKey: layer.breakerKey,
        realmKey: record.realmKey,
        artifactDigest: record.input.artifact.digest,
        tier: record.input.tier,
      });
    }
  }
  return paused;
}

/** The event a render layer receives: `ui.render` gets its site payload, others the slot envelope. */
export function renderLayerEvent(
  layer: ResolvedLayer,
  site: SiteSpec,
  event: SlotEnvelope,
): Readonly<Record<string, Json>> {
  return layer.hook.slot === UI_RENDER_EVENT
    ? uiRenderEventOf(site, event.key, event.props)
    : { slot: event.slot, key: event.key, surface: event.surface, props: event.props };
}

export function issuedLayersOf(layers: readonly ResolvedLayer[]): Map<string, IssuedLayer> {
  return new Map<string, IssuedLayer>(
    layers.map((layer) => [
      layer.plugin,
      {
        realmKey: layer.activation.realmKey,
        pluginId: layer.plugin,
        tier: layer.tier,
        breakerKey: layer.breakerKey,
      },
    ]),
  );
}

export function isSettledOutcome(outcome: RenderTraceLayer['outcome']): boolean {
  return outcome === 'returned' || outcome === 'passthrough';
}

export function recordSettledLayers(
  traces: readonly RenderTraceLayer[],
  layers: readonly ResolvedLayer[],
  onSuccess: (layer: ResolvedLayer) => void,
): void {
  for (const trace of traces) {
    if (!isSettledOutcome(trace.outcome)) continue;
    const layer = layers.find((candidate) => candidate.plugin === trace.plugin);
    if (layer) onSuccess(layer);
  }
}

function dedupePausedLayers(layers: readonly PausedLayer[]): PausedLayer[] {
  const byKey = new Map<string, PausedLayer>();
  for (const layer of layers) byKey.set(layer.breakerKey, layer);
  return [...byKey.values()];
}

/** The row metadata `dispatchBand` adds to the `above-prompt` core props, on top of the site's own. */
function isAbovePromptCoreProps(
  original: Readonly<Record<string, Json>>,
  props: Readonly<Record<string, Json>>,
): boolean {
  if (!Object.hasOwn(props, 'rowPlugins')) return false;
  const { rowPlugins, rowFrameless, rowOverlay, ...rest } = props;
  return (
    Array.isArray(rowPlugins) &&
    rowPlugins.every((entry) => typeof entry === 'string' || entry === null) &&
    isOptionalRowFlags(rowFrameless, rowPlugins.length) &&
    isOptionalRowFlags(rowOverlay, rowPlugins.length) &&
    keepsSitePropKinds(original, rest)
  );
}

function isOptionalRowFlags(value: Json | undefined, length: number): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length === length &&
      value.every((entry) => typeof entry === 'boolean'))
  );
}

/**
 * Validates `next(e')` props against `request.props`, diagnosing `EXTENSION_CORE_PROPS_INVALID`
 * and returning `currentProps` unchanged when out of schema.
 */
export function sanitizeLayerSiteProps(input: {
  readonly request: HostRenderRequest;
  readonly pluginId?: string;
  readonly currentProps: Readonly<Record<string, Json>>;
  readonly candidateProps: Readonly<Record<string, Json>>;
  readonly diagnose: (entry: Omit<HostDiagnostic, 'at'>) => void;
}): Readonly<Record<string, Json>> {
  const result = sanitizeNextSiteProps(
    input.request.slot,
    input.request.props,
    input.candidateProps,
  );
  if (result.ok) return result.props;
  input.diagnose({
    code: 'EXTENSION_CORE_PROPS_INVALID',
    message: 'next(e) rewrote site props outside the site schema',
    ...(input.pluginId ? { pluginId: input.pluginId } : {}),
    sessionId: input.request.sessionId,
    slot: input.request.slot,
    key: input.request.key,
  });
  return input.currentProps;
}

function sanitizeNextSiteProps(
  slot: string,
  currentProps: Readonly<Record<string, Json>>,
  candidateProps: Readonly<Record<string, Json>>,
): { readonly ok: true; readonly props: Readonly<Record<string, Json>> } | { readonly ok: false } {
  if (isRowSite(slot) && isAbovePromptCoreProps(currentProps, candidateProps)) {
    return { ok: true, props: candidateProps };
  }
  if (Object.prototype.hasOwnProperty.call(SITE_CORE_REWRITABLE, slot)) {
    return sanitizeSitePropsRewrite(slot, currentProps, candidateProps);
  }
  return keepsSitePropKinds(currentProps, candidateProps)
    ? { ok: true, props: candidateProps }
    : { ok: false };
}

function jsonKind(value: Json): string {
  return Array.isArray(value) ? 'array' : typeof value;
}

function siteKeyExpectation(site: SiteSpec): string {
  const ownerKind = siteOwnerKindOf(site);
  if (ownerKind === 'plugin') return '<plugin>/<id>';
  if (ownerKind === 'host') return 'a non-empty key';
  return `"${site.slot}"`;
}

export type DisabledSiteResult =
  | { readonly kind: 'paused'; readonly layers: readonly PausedLayer[] }
  | { readonly kind: 'ownerGone'; readonly owner: string };

/**
 * Why a site instance answers `EXTENSION_DISABLED`, if it does: every layer it has is paused, or
 * the plugin a pane belongs to is not active (the tab is its; other plugins' layers do not keep
 * it drawing).
 */
export function resolveDisabledSite(input: {
  readonly sites: readonly SiteSpec[];
  readonly target: SiteClaim & {
    readonly layers: readonly ResolvedLayer[];
    readonly activations: readonly ActivationRecord[];
  };
  readonly ownerGone: boolean;
  readonly ledger: HealthLedger;
}): DisabledSiteResult | undefined {
  if (input.target.layers.length > 0 && !input.ownerGone) return undefined;
  const paused =
    input.target.layers.length === 0
      ? dedupePausedLayers(
          input.sites.flatMap((site) =>
            pausedLayersOf(input.target.activations, site, input.target, input.ledger),
          ),
        )
      : [];
  if (paused.length > 0) return { kind: 'paused', layers: paused };
  if (input.ownerGone && input.target.owner !== undefined) {
    return { kind: 'ownerGone', owner: input.target.owner };
  }
  return undefined;
}

export function stateDepsChanged(
  deps: readonly StateDep[],
  snapshotVersions: (pluginId: string) => Readonly<Record<string, number>> | undefined,
): boolean {
  const versions = new Map<string, Readonly<Record<string, number>>>();
  return deps.some((dep) => {
    let current = versions.get(dep.pluginId);
    if (!current) {
      current = snapshotVersions(dep.pluginId);
      if (!current) return true;
      versions.set(dep.pluginId, current);
    }
    return current[dep.key] !== dep.version;
  });
}

export function isEvaluationReusable(
  cached: Evaluation,
  request: HostRenderRequest,
  composite: string,
  snapshotVersions: (pluginId: string) => Readonly<Record<string, number>> | undefined,
): boolean {
  if (cached.propsVersion !== request.propsVersion || cached.composite !== composite) return false;
  return !stateDepsChanged(cached.deps, snapshotVersions);
}

/**
 * The bound handle a gesture reaches. Its own while that render's handles are bound; once a newer
 * render replaced it, the handle of the same keyed control in the site's current render: the
 * same element type, callback prop and key chain (`HandleSite.control`), found exactly once and
 * drawn by the same plugin revision. A control without a key of its own or on an ancestor is
 * never matched, nor one the current render no longer has: both answer stale. A handle the named
 * render never issued is refused either way.
 */
function resolveGestureTarget(
  registry: RenderRegistry,
  request: HostGestureRequest,
): GestureTarget | HostGestureResponse {
  const found = registry.lookup(request.renderSeq);
  if (!found) return { stale: true };
  const invalid = gestureTargetError(found.record, request);
  if (invalid) return invalid;
  if (found.bound) {
    return { renderSeq: request.renderSeq, handle: request.handle, record: found.record };
  }
  return registry.sameControl(found.record, request.plugin, request.handle) ?? { stale: true };
}

function gestureTargetError(
  record: IssuedRender,
  request: HostGestureRequest,
): HostErrorResponse | undefined {
  if (
    record.sessionId !== request.sessionId ||
    record.slot !== request.slot ||
    record.key !== request.key
  ) {
    return {
      kind: 'error',
      code: 'EXTENSION_REQUEST_INVALID',
      message: 'renderSeq does not belong to this site',
    };
  }
  if (!record.handles.has(handleKey(request.plugin, request.handle))) {
    return {
      kind: 'error',
      code: 'EXTENSION_REQUEST_INVALID',
      message: 'handle was not issued by this render',
    };
  }
  return undefined;
}

function isGestureTarget(value: GestureTarget | HostGestureResponse): value is GestureTarget {
  return 'record' in value;
}

export function admitHostGesture(input: {
  readonly registry: RenderRegistry;
  readonly ledger: HealthLedger;
  readonly request: HostGestureRequest;
  readonly activation: ActivationRecord | undefined;
}): { readonly activation: ActivationRecord; readonly breakerKey: string } | HostGestureResponse {
  const { registry, ledger, request, activation } = input;
  const target = resolveGestureTarget(registry, request);
  if (!isGestureTarget(target)) return target;
  const layer = target.record.layers.get(request.plugin);
  if (!layer || !activation || activation.realmKey !== layer.realmKey) {
    return {
      kind: 'error',
      code: 'ACTIVATION_RETIRED',
      message: 'the plugin revision that drew this was retired',
    };
  }
  // The hook that issued the handle: a plugin may draw a band row and arrange the band's rows.
  const breakerKey =
    target.record.handles.get(handleKey(request.plugin, target.handle))?.breakerKey ??
    layer.breakerKey;
  if (ledger.isRealmDisabled(layer.realmKey) || ledger.isHookDisabled(breakerKey)) {
    return { kind: 'error', code: 'EXTENSION_DISABLED', message: 'the plugin hook is disabled' };
  }
  return { activation, breakerKey };
}

/**
 * Finds the target again when its turn comes: a render may have replaced the drawing while the
 * gesture waited. A handle the realm let go between the check and the call is looked up once
 * more; nothing ran for it.
 */
export async function executeQueuedHostGesture(input: {
  readonly registry: RenderRegistry;
  readonly request: HostGestureRequest;
  readonly activation: ActivationRecord;
  readonly isLive: (activation: ActivationRecord) => boolean;
  readonly invokeHandle: (target: GestureTarget) => Promise<HostGestureResponse>;
}): Promise<HostGestureResponse> {
  const { registry, request, activation, isLive, invokeHandle } = input;
  let tried: GestureTarget | undefined;
  for (;;) {
    const target = resolveGestureTarget(registry, request);
    const layer = isGestureTarget(target)
      ? target.record.layers.get(activation.input.pluginId)
      : undefined;
    if (
      !isGestureTarget(target) ||
      !isLive(activation) ||
      layer?.realmKey !== activation.realmKey
    ) {
      return { stale: true };
    }
    if (tried?.renderSeq === target.renderSeq && tried.handle === target.handle) {
      return { stale: true };
    }
    const response = await invokeHandle(target);
    if (!('stale' in response) || tried) return response;
    tried = target;
  }
}

export function issuedUses(record: IssuedRender, realmKey: string): boolean {
  return [...record.layers.values()].some((layer) => layer.realmKey === realmKey);
}

/** `on(slot, …)` event slots; sites drawn by `ui.render` and host-only sites are not events. */
export function siteEventSlots(_sites: SiteTable): string[] {
  return [];
}

export function checkMixedToolGroupHost(
  request: HostRenderRequest,
  tree: RenderTree,
  diagnose: (entry: Omit<HostDiagnostic, 'at'>) => void,
): boolean {
  const missing =
    request.slot === TOOL_GROUP_SITE && request.props.isCallsOnly === false && !hasHostNode(tree);
  if (missing) {
    diagnose({
      code: 'EXTENSION_HOST_REQUIRED',
      message: 'mixed tool-group must keep { type: "host" } from next()',
      sessionId: request.sessionId,
      slot: request.slot,
      key: request.key,
    });
  }
  return missing;
}

export function claimRenderSite(input: {
  readonly closed: boolean;
  readonly sites: SiteTable;
  readonly registry: RenderRegistry;
  readonly request: HostRenderRequest;
}):
  | {
      readonly site: SiteSpec;
      readonly target: SiteClaim;
      readonly siteKey: string;
      readonly claimId: number;
    }
  | HostErrorResponse {
  if (input.closed) {
    return { kind: 'error', code: 'EXTENSION_HOST_CLOSED', message: 'host closed' };
  }
  const { sites, registry, request } = input;
  const site = sites.get(request.slot);
  if (!site) {
    return {
      kind: 'error',
      code: 'EXTENSION_REQUEST_INVALID',
      message: `${request.slot} is not a render site`,
    };
  }
  const target = siteClaimOf(site, request);
  if (!target) {
    return {
      kind: 'error',
      code: 'EXTENSION_REQUEST_INVALID',
      message: `${request.key} is not ${siteKeyExpectation(site)}`,
    };
  }
  const siteKey = siteKeyOf(request.sessionId, request.slot, request.key);
  const claim = registry.claim(siteKey, request.sessionId, request.viewLease);
  if (claim === 'invalid') {
    return { kind: 'error', code: 'EXTENSION_REQUEST_INVALID', message: 'unknown view lease' };
  }
  if (claim === 'held') {
    return { kind: 'error', code: 'VIEW_LEASE_HELD', message: 'site is mounted in another view' };
  }
  return { site, target, siteKey, claimId: claim };
}

export function renderTraceOf(
  request: HostRenderRequest,
  composite: string,
  renderSeq: number,
  layers: readonly RenderTraceLayer[],
): RenderTrace {
  return {
    sessionId: request.sessionId,
    renderSeq,
    slot: request.slot,
    key: request.key,
    artifactDigest: composite,
    layers,
  };
}

export function abortedRenderResponse(
  reason: string | undefined,
  renderSeq: number,
  props: Readonly<Record<string, Json>>,
): HostRenderResponse {
  if (reason === DEADLINE) return { kind: 'hostDefault', renderSeq, coreProps: props };
  if (reason === CRASHED) {
    return {
      kind: 'error',
      code: 'EXTENSION_WORKER_CRASHED',
      message: 'extension worker restarted',
    };
  }
  if (reason === CLOSED) {
    return { kind: 'error', code: 'EXTENSION_HOST_CLOSED', message: 'host closed' };
  }
  return {
    kind: 'error',
    code: 'EXTENSION_RENDER_SUPERSEDED',
    message: 'a newer render replaced this one',
  };
}
