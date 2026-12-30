import type {
  PiBeforeLlmCallHookInput,
  PiLlmCallPreparedHookInput,
  PiLlmCallPreparedObservation,
} from '@mavis/agent-core/pi-turn-runner';

import type {
  SegmentBeforeLlmOutcome,
  SegmentCompactionCommit,
  SegmentCompactionTurn,
  SegmentCompactionTurnPort,
  SegmentContextResetInput,
  SegmentContextResetOutcome,
} from '@mavis/harness';
import { EmergencyRebuilds } from '../emergency/session.js';
import type { EmergencyTurn } from '../emergency/turn.js';
import { endIdleTrace } from '../idle-trace.js';
import { fingerprintRequest } from '../request-fingerprint.js';
import { SegmentBackgroundCompaction, type BackgroundStart, type TurnEnd } from './background.js';
import { SegmentCommits } from './commit.js';
import {
  SegmentCoordinatorCore,
  type SegmentCompactionCoordinatorOptions,
  type TurnStartInput,
} from './core.js';
import { SegmentManualCompaction } from './manual.js';
import { SegmentRequestDecision } from './request-decision.js';
import { SegmentContextReset } from './reset.js';

type BeforeLlmHooks = Parameters<SegmentCompactionTurn['beforeLlm']>[1];
type TurnScope = { readonly sessionId: string; readonly turnId: string; emergency?: EmergencyTurn };

/**
 * The segment compaction profile (spec 10, 11, 12): background segment rebuilds,
 * prefix-replacement commits at Turn start, a bounded wait for a rebuild only
 * over the input limit, and manual `/compact`. Every piece of state is
 * process memory; a restart drops pending results (11.7).
 */
export class SegmentCompactionCoordinator implements SegmentCompactionTurnPort {
  private readonly core: SegmentCoordinatorCore;
  private readonly background: SegmentBackgroundCompaction;
  private readonly commits: SegmentCommits;
  private readonly decisions: SegmentRequestDecision;
  private readonly manual: SegmentManualCompaction;
  private readonly emergencies: EmergencyRebuilds;
  private readonly resets: SegmentContextReset;
  private readonly afterTurns = new Map<string, Promise<void>>();

  constructor(options: SegmentCompactionCoordinatorOptions) {
    const core = new SegmentCoordinatorCore(options);
    this.core = core;
    this.background = new SegmentBackgroundCompaction(core);
    this.commits = new SegmentCommits(core, this.background);
    this.decisions = new SegmentRequestDecision(core, this.background, this.commits);
    this.manual = new SegmentManualCompaction(core, this.background, this.commits);
    this.emergencies = new EmergencyRebuilds({
      ports: core.ports,
      counter: core.counter,
      budget: (route, snapshot) => core.budget(route, snapshot),
      footprint: (model, messages, snapshot, sessionId) =>
        core.footprint(model, messages, snapshot, sessionId),
      now: () => core.now(),
      formatTime: (ms) => core.formatTime(ms),
      prepare: (sessionId, turnId, current) => {
        this.background.discardPending(sessionId, 'emergency_rebuild', turnId);
        core.refreshSegment(core.state(sessionId), current.segmentId);
        return core.turnTailStart(sessionId, current, turnId);
      },
      startSegment: (sessionId, committed) =>
        this.commits.startSegment(sessionId, { ...committed, rebuildReason: 'emergency_rebuild' }),
    });
    this.resets = new SegmentContextReset(core, this.background, this.commits, this.emergencies);
  }

  /** The Session's profile, which the Host reads before it considers a dedicated model. */
  usesSegmentProfile(sessionId: string): boolean {
    return this.core.profileEnabled(sessionId);
  }

  /** Test and diagnostics view of one Session's in-memory state. */
  inspect(sessionId: string) {
    const state = this.core.sessions.get(sessionId);
    return {
      failures: state?.failures ?? 0,
      retryAtMs: state?.retryAtMs,
      inFlight: state?.inFlight !== undefined,
      ready: state?.ready !== undefined,
      replacePending: state?.replacePending !== undefined,
      hasMainRequestSnapshot: this.core.prefixes.has(sessionId),
    };
  }

  /**
   * How many records at the head of the active history the last checkpoint
   * wrote (header and retained text): 0 before any checkpoint, undefined
   * while unknown (no Turn seen yet, or a restart inside a rebuilt segment).
   */
  segmentPrefixLength(sessionId: string): number | undefined {
    return this.core.sessions.get(sessionId)?.segmentPrefixLength;
  }

  /** Waits for the in-flight background compaction, if any. */
  async settled(sessionId: string): Promise<void> {
    await this.core.sessions.get(sessionId)?.inFlight?.promise;
    await this.emergencies.drained(sessionId);
  }

  /** Drops the main-request snapshot, as an application restart does. */
  forgetMainRequest(sessionId: string): void {
    this.core.prefixes.delete(sessionId);
    this.core.mainRequests.delete(sessionId);
    this.core.invalidateUsageAnchor(sessionId);
  }

  /**
   * The main request's prefix (11.2), and the digests of the body it sends,
   * which a compaction request is compared with when it reads little cache.
   */
  observeMainRequest(input: PiLlmCallPreparedHookInput): PiLlmCallPreparedObservation | undefined {
    if (input.scope !== 'agent' || !this.core.sessions.has(input.sessionId)) return undefined;
    const { sessionId } = input;
    const snapshot = {
      systemPrompt: input.systemPrompt,
      tools: input.tools,
      capturedAtMs: this.core.now(),
    };
    this.core.prefixes.set(sessionId, snapshot);
    this.core.bindUsageAnchor(sessionId, input.model, snapshot);
    return {
      onPayload: (payload) => {
        const sent = fingerprintRequest(payload);
        if (sent) this.core.mainRequests.set(sessionId, sent);
        else this.core.mainRequests.delete(sessionId);
      },
    };
  }

  async beginTurn(input: TurnStartInput): Promise<SegmentCompactionTurn | undefined> {
    const profile = this.core.profile(input.sessionId);
    if (!profile) return undefined;
    const { sessionId, turnId } = input;
    const state = this.core.state(sessionId);
    endIdleTrace(this.core.ports.trace, sessionId, state, this.core.now());
    try {
      await this.commits.commitReadyAtTurnStart(input);
    } catch {
      // A failed commit point never fails the Turn; the result stays pending.
    }
    // Spec 13.2: with the switch off nothing of the emergency rebuild runs.
    const emergency = profile.emergencyRebuild
      ? this.emergencies.begin(sessionId, turnId)
      : undefined;
    const scope = emergency ? { sessionId, turnId, emergency } : undefined;
    const providerSessionId = scope && (await this.emergencies.providerSessionId(sessionId));
    return {
      beforeLlm: async (hookInput, hooks) => {
        emergency?.requestStarted(hookInput.recovery !== undefined);
        if (hookInput.recovery) {
          return this.recoverRequest(scope ?? { sessionId, turnId }, hookInput, hooks);
        }
        const repaired = scope && (await this.emergencies.afterRepair(scope, hookInput, hooks));
        return repaired ?? this.decisions.beforeLlm(sessionId, turnId, hookInput, hooks);
      },
      ...(scope
        ? {
            onTurnFailing: scope.emergency.onTurnFailing,
            repairPreparation: (error) => this.emergencies.repairPreparation(scope, error),
            ...(providerSessionId ? { providerSessionId } : {}),
          }
        : {}),
      finish: (settlement) => {
        if (emergency) this.emergencies.finish(sessionId, emergency, settlement);
      },
    };
  }

  /**
   * A request that repeats a failed one. A Turn the emergency rebuild
   * recovers repeats it unchanged, or over the segment that rebuild makes
   * (spec 3.4, 4); a request the provider rejected is never sent unchanged:
   * the default compaction recovers it.
   */
  private async recoverRequest(
    turn: TurnScope,
    input: PiBeforeLlmCallHookInput,
    hooks: BeforeLlmHooks,
  ): Promise<SegmentBeforeLlmOutcome> {
    const { sessionId, turnId, emergency } = turn;
    const recovered = emergency
      ? await this.emergencies.recover({ sessionId, turnId, emergency }, input, hooks)
      : undefined;
    return (
      recovered ??
      this.decisions.handOverRecovery(
        sessionId,
        turnId,
        input.recovery?.reason ?? '',
        emergency !== undefined,
      )
    );
  }

  /** The session identifier of model requests outside a Turn (spec 9.1); none with the switch off. */
  async providerSessionId(sessionId: string): Promise<(() => string) | undefined> {
    try {
      const profile = this.core.profile(sessionId);
      return profile?.emergencyRebuild
        ? await this.emergencies.providerSessionId(sessionId)
        : undefined;
    } catch {
      return undefined;
    }
  }

  endTurn(input: TurnEnd): void {
    // Kept per Session so the detached work is owned; it never throws.
    this.afterTurns.set(input.sessionId, this.background.afterTurnSafely(input));
  }

  /** Starts one background compaction over the current active history (11.1, 11.3). */
  startBackground(sessionId: string, start: BackgroundStart): void {
    this.background.startBackground(sessionId, start);
  }

  /** Drops in-flight and ready results; a written ledger delta stays (11.7). */
  discardPending(sessionId: string, reason: string, turnId?: string): void {
    this.background.discardPending(sessionId, reason, turnId);
  }

  /**
   * The user's context reset (context reset spec 4 to 7). It runs whatever
   * the context switch says (2.5); undefined only when the runtime offers no
   * reset. Never throws.
   */
  async resetContext(
    input: SegmentContextResetInput,
  ): Promise<SegmentContextResetOutcome | undefined> {
    const port = this.core.ports.contextReset;
    if (!port) return undefined;
    try {
      return await this.resets.reset(port, input);
    } catch (error) {
      return { status: 'failed', category: 'other', error };
    }
  }

  /** Manual `/compact`: rebuilds the whole active segment; undefined leaves it to the default. */
  compactManual(
    input: Parameters<SegmentManualCompaction['compactManual']>[0],
  ): Promise<SegmentCompactionCommit | undefined> {
    return this.manual.compactManual(input);
  }
}
