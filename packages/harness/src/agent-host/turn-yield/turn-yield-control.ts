import type { PiBeforeLlmCallHook } from '@mavis/agent-core/pi-turn-runner';

import type { CanonicalHistoryChange, CanonicalHistoryMessages } from '../history/contracts.js';
import type { AgentHostResumeFrom } from '../preparation/contracts.js';
import type {
  AcceptedTurnLease,
  AgentHostYieldReason,
  AgentHostYieldedOutcome,
} from '../runner/contracts.js';
import { forwardAbortSignals } from './abort-forwarding.js';
import { TurnYieldHistoryFence } from './history-fence.js';

/** Upper bounds, in milliseconds, on what one run waits for before it yields. */
export interface TurnYieldLimits {
  /** How long one approval request may wait for the user. */
  readonly approvalHoldMs: number;
  /** How long one synchronous user question may wait for the answer. */
  readonly userInputHoldMs: number;
  /** How long a requested yield waits for the next model call before the run stops at its tail. */
  readonly yieldGraceMs: number;
}

type TurnYieldHoldKind = 'approval' | 'user-input';

/** The kernel inputs a yieldable run rebinds; everything else reaches the executor unchanged. */
export interface TurnYieldKernel {
  readonly lease: AcceptedTurnLease;
  /** True when stopping before the first model call loses no input of this run. */
  readonly resumable: boolean;
  readonly initialMessages: CanonicalHistoryMessages;
  readonly onHistoryChanged: (change: CanonicalHistoryChange) => Promise<void>;
  readonly contextCompactionHook: PiBeforeLlmCallHook | undefined;
}

const MAX_TIMER_MS = 2 ** 31 - 1;
const LIMIT_FIELDS = ['approvalHoldMs', 'userInputHoldMs', 'yieldGraceMs'] as const;

export const UNBOUNDED_TURN_YIELD_LIMITS: TurnYieldLimits = Object.freeze({
  approvalHoldMs: Infinity,
  userInputHoldMs: Infinity,
  yieldGraceMs: Infinity,
});

class TurnYieldLimitsError extends Error {
  override readonly name = 'TurnYieldLimitsError';

  constructor(readonly field: string) {
    super(
      `Harness limit ${field} must be Infinity or a number of milliseconds from 0 to ${MAX_TIMER_MS}.`,
    );
  }
}

/** A hold reached its limit; the merged signal handed to the Host aborts with this reason. */
export class HoldExpiredError extends Error {
  override readonly name = 'HoldExpiredError';

  constructor(
    readonly kind: TurnYieldHoldKind,
    readonly holdMs: number,
  ) {
    super(`The ${kind} hold expired after ${holdMs} ms.`);
  }
}

/** Abort reason of a run stopped at a resumable boundary. */
export class TurnYieldStop extends Error {
  override readonly name = 'TurnYieldStop';

  constructor(
    readonly yieldReason: AgentHostYieldReason,
    readonly resumeFrom: AgentHostResumeFrom,
  ) {
    super(`The run yielded (${yieldReason}); it resumes from ${resumeFrom}.`);
  }
}

/** Accepts each limit only as Infinity or a delay `setTimeout` keeps exact. */
export function assertTurnYieldLimits(limits: unknown): asserts limits is TurnYieldLimits {
  if (typeof limits !== 'object' || limits === null) throw new TurnYieldLimitsError('limits');
  for (const field of LIMIT_FIELDS) {
    if (!isLimit(Reflect.get(limits, field))) throw new TurnYieldLimitsError(field);
  }
}

/**
 * Stops one run at a resumable boundary. A requested yield stops at the next
 * model call, or at its tail once `yieldGraceMs` passes; a hold that outlives
 * its limit, or is still waiting when a yield is requested, stops the run so
 * the waiting tool calls run again in a `pending-tool-calls` continuation.
 *
 * Inactive (no yield signal and every limit Infinity) it rebinds nothing,
 * starts no timer and passes each hold straight to the Host.
 */
export class TurnYieldControl {
  readonly active: boolean;
  private readonly stopController = new AbortController();
  private readonly holds = new Map<AbortController, TurnYieldHoldKind>();
  private leaseSignal: AbortSignal | undefined;
  /** Takes down the forwarding into the bound lease signals; the run is over once `dispose` runs. */
  private readonly releaseBoundSignals: (() => void)[] = [];
  private resumable = false;
  private requested: 'drain' | 'memory-pressure' | undefined;
  private stopReason: TurnYieldStop | undefined;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly limits: TurnYieldLimits,
    private readonly yieldSignal?: AbortSignal,
  ) {
    this.active =
      yieldSignal !== undefined || LIMIT_FIELDS.some((field) => Number.isFinite(limits[field]));
    if (!yieldSignal) return;
    if (yieldSignal.aborted) this.onYieldSignal();
    else yieldSignal.addEventListener('abort', this.onYieldSignal, { once: true });
  }

  /**
   * Where the continuation resumes the stopped run; undefined until it stops.
   * Only a `pending-tool-calls` stop leaves the run's output to the
   * continuation (with aligned Display ids); a `tail` stop still settles the
   * run as cancelled.
   */
  get stoppedAt(): AgentHostResumeFrom | undefined {
    return this.stopReason?.resumeFrom;
  }

  /** The outcome of a stopped run; undefined while the run has not stopped. */
  yielded(eventCursor: string): AgentHostYieldedOutcome | undefined {
    const stop = this.stopReason;
    if (!stop) return undefined;
    return Object.freeze({
      status: 'yielded',
      reason: stop.yieldReason,
      resumeFrom: stop.resumeFrom,
      eventCursor,
    });
  }

  /**
   * Runs the kernel under a signal that also aborts on stop, fences history
   * written after the stop, and checks for a requested yield before each model
   * call. The pipeline keeps the accepted lease, so events still deliver.
   */
  bindKernel(kernel: TurnYieldKernel): TurnYieldKernel {
    if (!this.active) return kernel;
    const { initialMessages, onHistoryChanged, contextCompactionHook, ...restKernel } = kernel;
    this.leaseSignal = restKernel.lease.signal;
    this.resumable = restKernel.resumable;
    const fence = new TurnYieldHistoryFence(initialMessages, () => this.stopReason?.resumeFrom);
    // Not `AbortSignal.any`: listeners nobody removes would keep that composite, and
    // with it this run's input, in Node's process-wide set while this control
    // (which `isYieldStopped` reaches from the run) keeps both sources alive.
    const bound = forwardAbortSignals([restKernel.lease.signal, this.stopController.signal]);
    this.releaseBoundSignals.push(bound.release);
    const lease = Object.freeze({ ...restKernel.lease, signal: bound.signal });
    this.advance();
    return {
      ...restKernel,
      initialMessages: [],
      lease,
      onHistoryChanged: (change) => {
        const admitted = fence.admit(change);
        return admitted ? onHistoryChanged(admitted) : Promise.resolve();
      },
      contextCompactionHook: this.boundaryHook(contextCompactionHook),
    };
  }

  /**
   * Waits for the Host under a signal that also aborts when the hold expires or
   * the run stops, and settles as soon as that signal aborts. An approval hold
   * that starts after the run stopped never reaches the Host; a user-input hold
   * still calls the Host so it releases the question it began.
   */
  async hold<T>(
    kind: TurnYieldHoldKind,
    signal: AbortSignal | undefined,
    wait: (signal: AbortSignal | undefined) => Promise<T>,
  ): Promise<T> {
    if (!this.active) return wait(signal);
    if (this.requested) this.stop(holdYieldReason(kind), 'pending-tool-calls');
    if (this.stopReason && kind === 'approval') throw this.stopReason;
    const controller = new AbortController();
    if (this.stopReason) controller.abort(this.stopReason);
    // The hold's own reason comes first: the merged signal reads its reason from the first aborted source.
    // Forwarded, not `AbortSignal.any`, for the same reason as `bindKernel`: the Host may leave listeners on it.
    const forwarded = signal ? forwardAbortSignals([controller.signal, signal]) : undefined;
    const merged = forwarded?.signal ?? controller.signal;
    this.holds.set(controller, kind);
    const timer = this.startHoldTimer(kind, controller);
    try {
      return await settleOnAbort(merged, () => wait(merged));
    } finally {
      clearTimeout(timer);
      this.holds.delete(controller);
      forwarded?.release();
    }
  }

  /** Releases the timers, the yield signal listener and the bound lease signals; the run is over. */
  dispose(): void {
    clearTimeout(this.graceTimer);
    this.yieldSignal?.removeEventListener('abort', this.onYieldSignal);
    for (const release of this.releaseBoundSignals.splice(0)) release();
  }

  private readonly onYieldSignal = (): void => {
    this.requested ??= this.yieldSignal?.reason === 'memory-pressure' ? 'memory-pressure' : 'drain';
    this.advance();
  };

  private advance(): void {
    const requested = this.requested;
    if (!requested || this.stopReason || !this.leaseSignal) return;
    const holding = this.holds.values().next();
    if (!holding.done) {
      this.stop(holdYieldReason(holding.value), 'pending-tool-calls');
      return;
    }
    const graceMs = this.limits.yieldGraceMs;
    if (!this.resumable || this.graceTimer !== undefined || !Number.isFinite(graceMs)) return;
    this.graceTimer = setTimeout(() => this.stop(requested, 'tail'), graceMs);
  }

  private boundaryHook(hook: PiBeforeLlmCallHook | undefined): PiBeforeLlmCallHook {
    return async (input) => {
      this.resumable = true;
      if (this.requested) this.stop(this.requested, 'tail');
      if (this.stopReason) return undefined;
      return hook?.(input);
    };
  }

  private startHoldTimer(
    kind: TurnYieldHoldKind,
    controller: AbortController,
  ): ReturnType<typeof setTimeout> | undefined {
    const holdMs = kind === 'approval' ? this.limits.approvalHoldMs : this.limits.userInputHoldMs;
    if (!Number.isFinite(holdMs)) return undefined;
    return setTimeout(() => {
      controller.abort(new HoldExpiredError(kind, holdMs));
      this.stop(holdYieldReason(kind), 'pending-tool-calls');
    }, holdMs);
  }

  /** First stop wins; an aborted lease keeps its abort outcome. */
  private stop(reason: AgentHostYieldReason, resumeFrom: AgentHostResumeFrom): void {
    if (this.stopReason || this.leaseSignal?.aborted) return;
    clearTimeout(this.graceTimer);
    const stop = new TurnYieldStop(reason, resumeFrom);
    this.stopReason = stop;
    for (const controller of this.holds.keys()) controller.abort(stop);
    this.stopController.abort(stop);
  }
}

function isLimit(value: unknown): boolean {
  return value === Infinity || (typeof value === 'number' && value >= 0 && value <= MAX_TIMER_MS);
}

function holdYieldReason(kind: TurnYieldHoldKind): AgentHostYieldReason {
  return kind === 'approval' ? 'approval-hold' : 'user-input-hold';
}

/**
 * Listens before calling `start`, so a stop `start` triggers synchronously
 * already reaches the composite signal with the reason of its first abort.
 */
async function settleOnAbort<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  const started = (async () => start())();
  try {
    return await Promise.race([started, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
