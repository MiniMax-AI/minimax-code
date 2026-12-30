import { isAbovePromptRenderOptionField } from '@mavis/shared/plugin-extension';

import type {
  HostClock,
  HostDiagnostic,
  HostDisabledHook,
  HostInspection,
  HostLimits,
  InspectFilter,
  RenderTrace,
} from './contracts.js';

export function inspectHealth(
  ledger: HealthLedger,
  traces: Ring<RenderTrace>,
  diagnostics: Ring<HostDiagnostic>,
  filter: InspectFilter,
): Omit<HostInspection, 'isolation'> {
  const { pluginId, sessionId } = filter;
  const health = ledger.snapshot();
  return {
    traces: traces.list(
      (trace) =>
        (sessionId === undefined || trace.sessionId === sessionId) &&
        (pluginId === undefined || trace.layers.some((layer) => layer.plugin === pluginId)),
    ),
    diagnostics: diagnostics.list(
      (entry) =>
        (sessionId === undefined ||
          entry.sessionId === undefined ||
          entry.sessionId === sessionId) &&
        (pluginId === undefined || entry.pluginId === pluginId),
    ),
    disabledHooks: disabledHooksOf(health.disabledHooks, filter),
    disabledPlugins: health.disabledRealms.filter(
      (key) => pluginId === undefined || key.startsWith(`${pluginId}@`),
    ),
  };
}

/**
 * Breaker and crash bookkeeping (two.md §2.3, §11). Hook breakers count consecutive failures of
 * one `(pluginId, slot + entry, tier, revision)` in one session, so a hook paused in one session
 * keeps running in the others and a retry only clears its own session; Worker crashes disable a
 * whole revision when attribution is certain, mark suspects when it is not, and switch isolation
 * on the second unattributed crash inside the window.
 */

export interface BreakerKeyParts {
  readonly pluginId: string;
  readonly slot: string;
  readonly entry: string;
  readonly tier: string;
  readonly artifactDigest: string;
  readonly sessionId: string;
}

export function breakerKeyOf(parts: BreakerKeyParts): string {
  return `${parts.pluginId}|${parts.slot}:${parts.entry}|${parts.tier}|${parts.artifactDigest}|${parts.sessionId}`;
}

/**
 * Inverse of `breakerKeyOf`. Plugin ids, slots, tiers, digests and session ids never hold `|`
 * and slots never hold `:`; only the entry label may, so it is read last.
 * @internal Exported for focused tests.
 */
export function breakerKeyParts(key: string): BreakerKeyParts | undefined {
  const first = key.indexOf('|');
  const fields = key.slice(first + 1).split('|');
  const sessionId = fields.pop();
  const artifactDigest = fields.pop();
  const tier = fields.pop();
  const site = fields.join('|');
  const colon = site.indexOf(':');
  if (first < 0 || sessionId === undefined || !artifactDigest || !tier || colon < 0) {
    return undefined;
  }
  return {
    pluginId: key.slice(0, first),
    slot: site.slice(0, colon),
    entry: site.slice(colon + 1),
    tier,
    artifactDigest,
    sessionId,
  };
}

/** The hook breaker key belongs to `sessionId`. */
function isSessionBreakerKey(key: string, sessionId: string): boolean {
  return key.endsWith(`|${sessionId}`);
}

/**
 * `id` for entry sites, the site for `ui.render`, `server/tool` for tool bindings, `*` without a
 * matcher.
 */
export function entryLabel(matcher: Readonly<Record<string, string>> | undefined): string {
  if (!matcher) return '*';
  if (matcher.id !== undefined) return matcher.id;
  if (matcher.site !== undefined) {
    const extras = Object.keys(matcher)
      .filter(
        (key) =>
          key !== 'site' &&
          key !== 'id' &&
          !isAbovePromptRenderOptionField(key) &&
          matcher[key] !== undefined,
      )
      .sort();
    if (extras.length === 0) return matcher.site;
    const encoded = extras
      .map((key) => `${JSON.stringify(key)}:${JSON.stringify(matcher[key])}`)
      .join(',');
    return `${matcher.site}(${encoded})`;
  }
  if (matcher.server !== undefined) {
    return matcher.tool === undefined ? matcher.server : `${matcher.server}/${matcher.tool}`;
  }
  return JSON.stringify(matcher);
}

export type CrashAttribution =
  | { readonly kind: 'certain'; readonly realmKey: string }
  | { readonly kind: 'uncertain'; readonly candidates: readonly string[] }
  | { readonly kind: 'none' };

/**
 * `written` is the realm the attribution memory names (undefined when the Worker was back in its
 * own loop); `inflight` are realms with unsettled Invocations on that Worker.
 */
export function attributeCrash(
  written: string | undefined,
  inflight: readonly string[],
): CrashAttribution {
  const candidates = [...new Set(written ? [written, ...inflight] : inflight)];
  if (written && candidates.length === 1) return { kind: 'certain', realmKey: written };
  if (candidates.length > 0) return { kind: 'uncertain', candidates };
  return { kind: 'none' };
}

export interface CrashVerdict {
  readonly disabled: readonly string[];
  readonly switchIsolation: boolean;
}

type LedgerLimits = Pick<
  HostLimits,
  'breakerThreshold' | 'suspectThreshold' | 'unattributedWindowMs'
>;

export class HealthLedger {
  private readonly failures = new Map<string, number>();
  private readonly disabledHooks = new Set<string>();
  private readonly disabledRealms = new Set<string>();
  private readonly suspects = new Map<string, number>();
  private unattributed: number[] = [];

  constructor(
    private readonly limits: LedgerLimits,
    private readonly clock: HostClock,
  ) {}

  /** Returns true when this failure disabled the hook. */
  recordFailure(breakerKey: string): boolean {
    if (this.disabledHooks.has(breakerKey)) return false;
    const count = (this.failures.get(breakerKey) ?? 0) + 1;
    this.failures.set(breakerKey, count);
    if (count < this.limits.breakerThreshold) return false;
    this.disabledHooks.add(breakerKey);
    this.failures.delete(breakerKey);
    return true;
  }

  recordSuccess(breakerKey: string): void {
    this.failures.delete(breakerKey);
  }

  isHookDisabled(breakerKey: string): boolean {
    return this.disabledHooks.has(breakerKey);
  }

  disableRealm(realmKey: string): void {
    this.disabledRealms.add(realmKey);
  }

  isRealmDisabled(realmKey: string): boolean {
    return this.disabledRealms.has(realmKey);
  }

  applyCrash(attribution: CrashAttribution): CrashVerdict {
    if (attribution.kind === 'certain') {
      this.suspects.clear();
      this.disableRealm(attribution.realmKey);
      return { disabled: [attribution.realmKey], switchIsolation: false };
    }
    if (attribution.kind === 'uncertain')
      return { disabled: this.suspect(attribution.candidates), switchIsolation: false };
    const now = this.clock.now();
    this.unattributed = [
      ...this.unattributed.filter((at) => now - at < this.limits.unattributedWindowMs),
      now,
    ];
    if (this.unattributed.length < 2) return { disabled: [], switchIsolation: false };
    this.unattributed = [];
    return { disabled: [], switchIsolation: true };
  }

  /** Scoped retry: resets only the given hook breaker and any explicitly disabled realms. */
  resetHook(breakerKey: string, realmKeys: readonly string[]): void {
    this.failures.delete(breakerKey);
    this.disabledHooks.delete(breakerKey);
    for (const realmKey of realmKeys) {
      this.disabledRealms.delete(realmKey);
      this.suspects.delete(realmKey);
    }
  }

  /**
   * 「重试」: clears the hook breakers `pluginId` has in `sessionId`, and the crash disable and
   * suspicion of the given revisions (the plugin's live revisions in that session).
   */
  resetSession(pluginId: string, sessionId: string, realmKeys: readonly string[]): void {
    const owns = (key: string) =>
      key.startsWith(`${pluginId}|`) && isSessionBreakerKey(key, sessionId);
    for (const key of [...this.failures.keys()]) if (owns(key)) this.failures.delete(key);
    for (const key of [...this.disabledHooks]) if (owns(key)) this.disabledHooks.delete(key);
    for (const realmKey of realmKeys) {
      this.disabledRealms.delete(realmKey);
      this.suspects.delete(realmKey);
    }
  }

  /** A deleted session leaves no breaker counts behind. */
  forgetSession(sessionId: string): void {
    for (const key of [...this.failures.keys()]) {
      if (isSessionBreakerKey(key, sessionId)) this.failures.delete(key);
    }
    for (const key of [...this.disabledHooks]) {
      if (isSessionBreakerKey(key, sessionId)) this.disabledHooks.delete(key);
    }
  }

  snapshot(): {
    readonly disabledHooks: string[];
    readonly disabledRealms: string[];
  } {
    return { disabledHooks: [...this.disabledHooks], disabledRealms: [...this.disabledRealms] };
  }

  /** Suspicion only counts consecutive crashes: a crash without the realm clears it. */
  private suspect(candidates: readonly string[]): string[] {
    for (const key of [...this.suspects.keys()]) {
      if (!candidates.includes(key)) this.suspects.delete(key);
    }
    const disabled: string[] = [];
    for (const realmKey of candidates) {
      const count = (this.suspects.get(realmKey) ?? 0) + 1;
      this.suspects.set(realmKey, count);
      if (count < this.limits.suspectThreshold) continue;
      this.suspects.delete(realmKey);
      this.disableRealm(realmKey);
      disabled.push(realmKey);
    }
    return disabled;
  }
}

/** Bounded newest-last buffer for diagnostics and traces. */
export class Ring<T> {
  private readonly items: T[] = [];

  constructor(private readonly capacity: number) {}

  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
  }

  list(filter: (item: T) => boolean = () => true): T[] {
    return this.items.filter(filter);
  }
}

/** Tripped hook breakers as `inspect` lists them, narrowed to the filter. */
function disabledHooksOf(keys: readonly string[], filter: InspectFilter): HostDisabledHook[] {
  const hooks: HostDisabledHook[] = [];
  for (const key of keys) {
    const parts = breakerKeyParts(key);
    if (!parts) continue;
    if (filter.pluginId !== undefined && parts.pluginId !== filter.pluginId) continue;
    if (filter.sessionId !== undefined && parts.sessionId !== filter.sessionId) continue;
    const { pluginId, slot, entry, artifactDigest, sessionId } = parts;
    hooks.push({ key, pluginId, slot, entry, artifactDigest, sessionId });
  }
  return hooks;
}

const FAILURE_SUMMARY_MAX = 300;

/** Summary of the newest failure of these plugins in this session; empty when none is kept. */
export function latestFailure(
  diagnostics: Ring<HostDiagnostic>,
  sessionId: string,
  pluginIds: readonly string[],
): string {
  const latest = diagnostics
    .list(
      (entry) =>
        entry.pluginId !== undefined &&
        pluginIds.includes(entry.pluginId) &&
        (entry.sessionId === undefined || entry.sessionId === sessionId) &&
        entry.code !== 'EXTENSION_DISABLED' &&
        entry.code !== 'EXTENSION_BREAKER_RESET' &&
        !entry.code.startsWith('console.'),
    )
    .at(-1);
  if (!latest) return '';
  const summary = `${latest.code}: ${latest.message}`;
  return summary.length > FAILURE_SUMMARY_MAX
    ? `${summary.slice(0, FAILURE_SUMMARY_MAX - 1)}…`
    : summary;
}
