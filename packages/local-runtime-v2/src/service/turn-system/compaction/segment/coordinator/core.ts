import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { DEFAULT_COMPACTION_SETTINGS } from '@earendil-works/pi-coding-agent/compaction';
import {
  resolveSegmentCompactionBudget,
  type SegmentCompactionTokenBudget,
} from '@mavis/context-manager';

import type { SegmentCompactionRoute, SegmentCompactionTurnPort } from '@mavis/harness';
import {
  resolveCheckpointSharedPrefix,
  type MainRequestProjection,
  checkpointMaxOutputTokens,
  createLocalContextFootprintMeasurer,
} from '@mavis/harness/compaction';
import type { SegmentRecord, TokenCounter } from '../algorithm/contracts.js';
import type {
  SegmentCompactionPorts,
  SegmentForegroundBudgetResolver,
  SegmentMainRequestSnapshot,
} from '../ports.js';
import {
  createTokenCounter,
  type ExternalStateWrite,
  type GeneratedRebuild,
} from '../rebuild-pipeline.js';
import { currentTurnStart } from '../segment-checks.js';
import {
  resolveSegmentContextSwitch,
  traceSegmentContextConfig,
  type ResolvedSegmentContextSwitch,
  type SegmentCompactionTrigger,
} from '../trace.js';
import type { IdleTraceState, SegmentGrowth } from '../idle-trace.js';
import type { RequestFingerprint } from '../request-fingerprint.js';

/**
 * After 1, 2 and 3 or more consecutive failures in one segment, the next
 * background compaction waits this long. A Turn over the input limit still
 * starts one at once.
 */
const BACKGROUND_RETRY_DELAYS_MS: readonly number[] = [60_000, 300_000, 900_000];

export interface SegmentCompactionCoordinatorOptions {
  readonly ports: SegmentCompactionPorts;
  readonly foregroundBudget: SegmentForegroundBudgetResolver;
  /**
   * The main request's request-only projection; the shared-prefix request
   * repeats it so it reads the prompt cache the main request wrote.
   */
  readonly mainRequestMessages?: MainRequestProjection['project'];
  /** Tool result text in the active history is past the byte watermark (10.2). */
  readonly exceedsToolResultWatermark?: (messages: readonly AgentMessage[]) => boolean;
  readonly timeoutMs?: number;
  readonly foregroundWaitMs?: number;
  readonly foregroundLimitMs?: number;
  readonly retryDelaysMs?: readonly number[];
  readonly idleTraceMs?: number;
  readonly counter?: TokenCounter;
}

export interface SessionState extends IdleTraceState {
  segmentId: string | null | undefined;
  /** Consecutive background failures in this segment. */
  failures: number;
  /** No background compaction starts before this time, unless a Turn needs one now. */
  retryAtMs?: number;
  generation: number;
  inFlight?: {
    readonly promise: Promise<void>;
    readonly controller: AbortController;
    readonly trigger: SegmentCompactionTrigger;
  };
  ready?: GeneratedRebuild;
  replacePending?: { readonly generated: GeneratedRebuild; readonly external: ExternalStateWrite };
  lastRoute?: SegmentCompactionRoute;
  turnsInSegment: number;
  /**
   * Records at the head of the active history that the last checkpoint wrote
   * (header and retained text); what follows is the segment's own
   * conversation. 0 before any checkpoint; unknown after a restart inside a
   * rebuilt segment.
   */
  segmentPrefixLength?: number;
  /** The two switches last traced, as `background:emergency`. */
  switchTraced?: string;
  /** The Turn whose start already replaced the history (11.5: one replacement per decision). */
  turnStartReplacedTurnId?: string;
}

export type TurnStartInput = Parameters<SegmentCompactionTurnPort['beginTurn']>[0];

/**
 * What every part of the coordinator shares: each Session's process-memory state, the last main
 * request's prefix, and how a route's budget and a history's footprint are measured.
 */
export class SegmentCoordinatorCore {
  readonly sessions = new Map<string, SessionState>();
  readonly prefixes = new Map<string, SegmentMainRequestSnapshot>();
  /** Digests of the last main request as sent, for the compaction cache diagnostic. */
  readonly mainRequests = new Map<string, RequestFingerprint>();
  readonly counter: TokenCounter;

  constructor(readonly options: SegmentCompactionCoordinatorOptions) {
    this.counter = options.counter ?? createTokenCounter();
  }

  get ports(): SegmentCompactionPorts {
    return this.options.ports;
  }

  now(): number {
    return this.ports.nowMs?.() ?? Date.now();
  }

  formatTime(ms: number): string {
    return this.ports.formatTime?.(ms) ?? defaultFormatTime(ms);
  }

  state(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        segmentId: undefined,
        failures: 0,
        generation: 0,
        idleTraced: false,
        turnsInSegment: 0,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  /**
   * The switches in effect for a Session the host handed over on the segment
   * profile; undefined when the context switch turns the profile off.
   */
  profile(sessionId: string): ResolvedSegmentContextSwitch | undefined {
    const resolved = resolveSegmentContextSwitch(this.ports.getConfig);
    const state = this.state(sessionId);
    const traced = `${String(resolved.backgroundCompaction)}:${String(resolved.emergencyRebuild)}`;
    if (state.switchTraced !== traced) {
      state.switchTraced = traced;
      traceSegmentContextConfig(this.ports.trace, sessionId, resolved);
    }
    return resolved.backgroundCompaction ? resolved : undefined;
  }

  /** The host hands over only Sessions on the segment profile; the context switch may still turn it off. */
  profileEnabled(sessionId: string): boolean {
    return this.profile(sessionId) !== undefined;
  }

  /**
   * First record of the running Turn in the active segment. A checkpoint
   * committed in this Turn writes its header and retained text under this
   * Turn's ID too, so the search starts after that rebuilt prefix; when its
   * length is unknown, after the header.
   */
  turnTailStart(
    sessionId: string,
    current: { readonly segmentId: string | null; readonly records: readonly SegmentRecord[] },
    turnId: string,
  ): number {
    const state = this.sessions.get(sessionId);
    const known = state?.segmentId === current.segmentId ? state.segmentPrefixLength : undefined;
    const header = current.records[0]?.message.role === 'compactionSummary' ? 1 : 0;
    return currentTurnStart(current.records, turnId, known ?? header);
  }

  refreshSegment(state: SessionState, segmentId: string | null): void {
    if (state.segmentId !== segmentId) {
      if (state.segmentId !== undefined) {
        this.clearFailures(state);
        state.turnsInSegment = 0;
      }
      // A segment this process did not commit: its prefix length is unknown.
      state.segmentPrefixLength = segmentId === null ? 0 : undefined;
    }
    state.segmentId = segmentId;
  }

  /** One more consecutive failure; the next background attempt waits longer. */
  recordFailure(state: SessionState): void {
    state.failures += 1;
    const delays = this.options.retryDelaysMs ?? BACKGROUND_RETRY_DELAYS_MS;
    const delay = delays[Math.min(state.failures, delays.length) - 1] ?? 0;
    state.retryAtMs = this.now() + delay;
  }

  clearFailures(state: SessionState): void {
    state.failures = 0;
    state.retryAtMs = undefined;
  }

  retryWaiting(state: SessionState): boolean {
    return state.retryAtMs !== undefined && this.now() < state.retryAtMs;
  }

  /** Route, request shape and limits every rebuild shares (11.2). */
  rebuildOptions(
    sessionId: string,
    route: SegmentCompactionRoute,
    snapshot: Pick<SegmentMainRequestSnapshot, 'systemPrompt' | 'tools'> | undefined,
    signal?: AbortSignal,
  ) {
    const mainRequest = this.mainRequests.get(sessionId);
    return {
      route,
      ...(route.sharedPrefixAllowed && snapshot
        ? { sharedPrefix: this.sharedPrefix(sessionId, route, snapshot) }
        : {}),
      ...(mainRequest ? { mainRequest } : {}),
      maxOutputTokens: this.maxOutputTokens(route),
      summaryBudgetTokens: this.budget(route, snapshot).shares.summary,
      ...(signal ? { signal } : {}),
      nowMs: () => this.now(),
    };
  }

  private sharedPrefix(
    sessionId: string,
    route: SegmentCompactionRoute,
    snapshot: Pick<SegmentMainRequestSnapshot, 'systemPrompt' | 'tools'>,
  ) {
    return resolveCheckpointSharedPrefix(
      {
        sessionId,
        model: route.model,
        checkpointRequestShape: 'shared_prefix',
        systemPrompt: snapshot.systemPrompt,
        tools: snapshot.tools,
      },
      this.options.mainRequestMessages,
    )!;
  }

  private maxOutputTokens(route: Pick<SegmentCompactionRoute, 'model' | 'maxTokens'>): number {
    return checkpointMaxOutputTokens(
      DEFAULT_COMPACTION_SETTINGS.reserveTokens,
      route.maxTokens ?? route.model.maxTokens,
      route.model.contextWindow,
    );
  }

  /**
   * Route budget from the window and the configured output limit. `compactionTriggerAt`
   * is not an input and is never read here: the segment profile does not honour that user
   * setting, only the main automatic trigger does. See {@link footprint} for the matching
   * token-source contract.
   */
  budget(
    route: Pick<SegmentCompactionRoute, 'model' | 'maxTokens'>,
    snapshot: Pick<SegmentMainRequestSnapshot, 'systemPrompt' | 'tools'> | undefined,
  ): SegmentCompactionTokenBudget {
    const maxOutputTokens = route.maxTokens ?? route.model.maxTokens;
    const foreground = this.options.foregroundBudget({
      contextWindow: route.model.contextWindow,
      maxOutputTokens,
      ...(snapshot ? { systemTokens: this.measure(route.model, [], snapshot) } : {}),
    });
    return resolveSegmentCompactionBudget({
      contextWindow: route.model.contextWindow,
      configuredMaxOutputTokens: maxOutputTokens,
      foreground,
    });
  }

  /**
   * The segment profile's footprint: the LOCAL ESTIMATE ONLY. It deliberately passes no
   * `usageAnchor`, so a Provider usage measurement never reaches this path.
   *
   * Three consequences, all intentional:
   *
   * - The soft and hard lines are compared against a local estimate, not against the next
   *   request's measured prompt. The segment ladder is a separate product decision from the
   *   main automatic trigger and must not inherit its calibration.
   * - A user `contextManagement.compactionTriggerAt` does not move it. Only the main
   *   automatic compactor reads that setting (createCompactionTriggerAtGetter in
   *   execution/production-context-compactors.ts); the segment profile ignores it.
   * - Wiring an anchor in here would silently change WHEN background compaction starts.
   *   That is a product behaviour change, not a refactor, so it needs its own decision.
   *
   * It does share the visual token pricer with the trigger, through the same measurer: a
   * screenshot costs its real dimensions on both paths. Only the token SOURCE differs.
   */
  footprint(
    model: SegmentCompactionRoute['model'],
    messages: readonly AgentMessage[],
    snapshot: Pick<SegmentMainRequestSnapshot, 'systemPrompt' | 'tools'> | undefined,
  ) {
    return createLocalContextFootprintMeasurer({
      model,
      ...(snapshot ? { systemPrompt: snapshot.systemPrompt, tools: snapshot.tools } : {}),
    }).measure(messages);
  }

  measure(
    model: SegmentCompactionRoute['model'],
    messages: readonly AgentMessage[],
    snapshot: Pick<SegmentMainRequestSnapshot, 'systemPrompt' | 'tools'> | undefined,
  ): number {
    return this.footprint(model, messages, snapshot).inputTokens;
  }

  /** The segment's own conversation: everything after the checkpoint's header and retained text. */
  segmentGrowth(
    model: SegmentCompactionRoute['model'],
    state: SessionState,
    messages: readonly AgentMessage[],
  ): SegmentGrowth | undefined {
    if (state.segmentPrefixLength === undefined) return undefined;
    const added = messages.slice(state.segmentPrefixLength);
    return { tokens: this.measure(model, added, undefined), messages: added.length };
  }
}

function defaultFormatTime(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
