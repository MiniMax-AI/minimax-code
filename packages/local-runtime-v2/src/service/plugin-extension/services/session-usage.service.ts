import type { Json } from '@mavis/shared/plugin-extension';

import { settleInBackground } from '../../../infra/async/settle.js';
import type { SessionContextUsage, SessionUsage } from '../sdk/contracts/context.js';
import type { SessionMeasureEvent } from '../sdk/contracts/events.js';
import type { ExtensionSessionUsagePort, SessionContextSnapshot } from '../contracts.js';
import type { CallBoundary } from './call-boundary.js';

/**
 * `ctx.session.usage()` and the `session.measure` observe event. Both project the same session
 * facts: the latest persisted context-usage snapshot (the one the context meter shows), the
 * window of the session's model when no snapshot exists yet, and the session's cumulative
 * main-agent token ledger (`totals`).
 *
 * A measurement runs after a main-agent turn ends and when the session's token usage ledger
 * commits, only while a plugin of the session listens to `session.measure`. Per session one
 * measurement is in flight (read, compare, hooks settled) and at most one waits; a trigger while
 * one waits merges into it. The baseline advances before the hooks run, so a failing hook does
 * not make the next measurement repeat the change.
 */

export interface SessionUsageServiceDeps {
  readonly boundary: CallBoundary;
  readonly port: ExtensionSessionUsagePort;
  /** Signature of the session's current listener activations; empty when none listen. */
  readonly listens: (sessionId: string) => string;
  /** Queues the event on the observe path; resolves when its hooks settled, never rejects. */
  readonly dispatch: (sessionId: string, payload: Readonly<Record<string, Json>>) => Promise<void>;
  readonly onError: (error: unknown) => void;
}

type Measurement = Pick<SessionUsage, 'context' | 'totals'>;

interface MeasureSlot {
  pending: boolean;
}

const MAX_BASELINES = 512;

export class ExtensionSessionUsageService {
  private readonly baselines = new Map<string, { signature: string; measurement: Measurement }>();
  private readonly slots = new Map<string, MeasureSlot>();

  constructor(private readonly deps: SessionUsageServiceDeps) {}

  async usage(callId: string): Promise<SessionUsage> {
    return this.deps.boundary.run({ callId, domain: 'session', method: 'usage' }, async (inv) => {
      const { sessionId } = inv.origin;
      const [startedAt, measured] = await Promise.all([
        this.deps.port.startedAt(sessionId),
        this.read(sessionId),
      ]);
      return { startedAt, ...measured, rateLimits: [] };
    });
  }

  /** A main-agent turn of the session ended and its reply is persisted. Never throws. */
  measure(sessionId: string): void {
    if (!this.listens(sessionId)) return;
    const slot = this.slots.get(sessionId);
    if (slot) {
      slot.pending = true;
      return;
    }
    const fresh: MeasureSlot = { pending: false };
    this.slots.set(sessionId, fresh);
    settleInBackground(this.drain(sessionId, fresh));
  }

  deleteSession(sessionId: string): void {
    this.baselines.delete(sessionId);
    this.slots.delete(sessionId);
  }

  private async drain(sessionId: string, slot: MeasureSlot): Promise<void> {
    try {
      do {
        slot.pending = false;
        await this.measureOnce(sessionId, slot);
      } while (slot.pending && this.slots.get(sessionId) === slot);
    } finally {
      if (this.slots.get(sessionId) === slot) this.slots.delete(sessionId);
    }
  }

  private async measureOnce(sessionId: string, slot: MeasureSlot): Promise<void> {
    try {
      const signature = this.listens(sessionId);
      if (!signature) return;
      const current = await this.read(sessionId);
      if (this.slots.get(sessionId) !== slot) return;
      if (this.listens(sessionId) !== signature) {
        slot.pending = true;
        return;
      }
      const baseline = this.baselines.get(sessionId);
      const changed = changedParts(
        baseline?.signature === signature ? baseline.measurement : undefined,
        current,
      );
      if (changed.length === 0) return;
      this.remember(sessionId, signature, current);
      const event: SessionMeasureEvent = {
        sessionId,
        context: current.context,
        ...(current.totals ? { totals: current.totals } : {}),
        rateLimits: [],
        changed,
      };
      if (this.slots.get(sessionId) !== slot) return;
      await this.deps.dispatch(
        sessionId,
        JSON.parse(JSON.stringify(event)) as Record<string, Json>,
      );
    } catch (error) {
      this.deps.onError(error);
    }
  }

  private listens(sessionId: string): string {
    try {
      return this.deps.listens(sessionId);
    } catch (error) {
      this.deps.onError(error);
      return '';
    }
  }

  private remember(sessionId: string, signature: string, measurement: Measurement): void {
    this.baselines.delete(sessionId);
    this.baselines.set(sessionId, { signature, measurement });
    if (this.baselines.size <= MAX_BASELINES) return;
    const oldest = this.baselines.keys().next().value;
    if (oldest !== undefined) this.baselines.delete(oldest);
  }

  private async read(sessionId: string): Promise<Measurement> {
    const [context, totals] = await Promise.all([
      this.context(sessionId),
      this.deps.port.totals(sessionId),
    ]);
    return { context, ...(totals ? { totals } : {}) };
  }

  private async context(sessionId: string): Promise<SessionContextUsage> {
    const snapshot = await this.deps.port.latestContext(sessionId);
    if (snapshot && snapshot.contextWindowTokens > 0) return contextOf(snapshot);
    return { window: await this.deps.port.contextWindow(sessionId) };
  }
}

function contextOf(snapshot: SessionContextSnapshot): SessionContextUsage {
  const window = snapshot.contextWindowTokens;
  const tokens = snapshot.usedTokens;
  const breakdown =
    snapshot.components.length > 0
      ? snapshot.components.map(({ kind, tokens: part }) => ({ kind, tokens: part }))
      : undefined;
  return {
    window,
    ...(tokens > 0
      ? { tokens, percent: Math.min(100, Math.max(0, Math.round((100 * tokens) / window))) }
      : {}),
    ...(breakdown ? { breakdown } : {}),
  };
}

function changedParts(
  previous: Measurement | undefined,
  current: Measurement,
): ('context' | 'totals')[] {
  const changed: ('context' | 'totals')[] = [];
  const before = previous?.context;
  const after = current.context;
  if (
    before?.window !== after.window ||
    before?.tokens !== after.tokens ||
    before?.percent !== after.percent
  ) {
    changed.push('context');
  }
  if (!sameTotals(previous?.totals, current.totals)) changed.push('totals');
  return changed;
}

function sameTotals(before: SessionUsage['totals'], after: SessionUsage['totals']): boolean {
  if (before === undefined || after === undefined) return before === after;
  return (
    before.inputTokens === after.inputTokens &&
    before.outputTokens === after.outputTokens &&
    before.cacheReadTokens === after.cacheReadTokens &&
    before.cacheWriteTokens === after.cacheWriteTokens
  );
}
