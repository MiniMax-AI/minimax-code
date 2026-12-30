import { jsonEqual } from '@mavis/shared/plugin-extension';
import type { Json, RenderTree } from '@mavis/shared/plugin-extension';

import type { ExtensionTier, HostClock, RenderTraceLayer, TraceOutcome } from './contracts.js';
import {
  collectHandles,
  collectIslands,
  deepFreeze,
  errorPlaceholder,
  guardLayerTree,
} from './render/tree-guard.js';
import type { IslandIdentity } from './render/tree-guard.js';

/**
 * Layer fold (two.md §1.3) on the main thread. Layers run in a Worker through `run`; `next` comes
 * back here, so one chain may span several Workers in per-plugin isolation. Failure semantics:
 * before `next` the layer is skipped; after a successful `next` the inner result is kept (brief
 * R10 #1); inner rejections propagate without counting against the outer layer; aborts are never
 * swallowed.
 */

export const DEADLINE = 'deadline';
export const SUPERSEDED = 'superseded';
export const CRASHED = 'crashed';
export const CLOSED = 'closed';
export const EXPIRED = 'expired';
export const RETIRED = 'retired';

export const systemClock: HostClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Own-time (two.md §2.2): only plugin time counts; waits on `next` and `ctx` pause it. */
export class OwnTimeBudget {
  private used = 0;
  private since: number | undefined;
  private pauses = 0;
  private timer: unknown;
  private done = false;

  constructor(
    private readonly limitMs: number,
    private readonly clock: HostClock,
    private readonly onExpire: () => void,
  ) {}

  start(): void {
    this.run();
  }

  /** The layer is waiting on the host (`next`, a `ctx` request, its realm or session facts). */
  get waiting(): boolean {
    return this.pauses > 0;
  }

  /** Returns an idempotent resume function. */
  pause(): () => void {
    this.pauses += 1;
    if (this.pauses === 1) this.halt();
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      this.pauses -= 1;
      if (this.pauses === 0) this.run();
    };
  }

  stop(): void {
    this.halt();
    this.done = true;
  }

  get ownMs(): number {
    const running = this.since === undefined ? 0 : this.clock.now() - this.since;
    return Math.round(this.used + running);
  }

  private run(): void {
    if (this.done || this.since !== undefined) return;
    this.since = this.clock.now();
    this.timer = this.clock.setTimeout(() => this.expire(), Math.max(0, this.limitMs - this.used));
  }

  private halt(): void {
    if (this.since === undefined) return;
    this.used += this.clock.now() - this.since;
    this.since = undefined;
    this.clock.clearTimeout(this.timer);
  }

  private expire(): void {
    this.halt();
    this.done = true;
    this.onExpire();
  }
}

/** A layer failed; `fromInner` marks the rejection it received from `next`. */
export class LayerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly fromInner = false,
    /** The host refused the hook's answer: reported, not counted toward the breaker. */
    readonly refused = false,
  ) {
    super(message);
  }
}

/** The runner's signal fired or its Worker died. */
export class LayerAborted extends Error {
  constructor(readonly reason: string) {
    super(`layer aborted: ${reason}`);
  }
}

export interface ChainLayer {
  readonly plugin: string;
  readonly tier: ExtensionTier;
  readonly breakerKey: string;
}

export interface SlotEnvelope {
  readonly slot: string;
  readonly key: string;
  readonly surface: string;
  readonly props: Readonly<Record<string, Json>>;
}

export interface LayerRun<L> {
  readonly layer: L;
  readonly event: SlotEnvelope;
  readonly signal: AbortSignal;
  readonly budget: OwnTimeBudget;
  next(event?: unknown): Promise<RenderTree>;
}

export interface LayerOutput {
  readonly tree: RenderTree;
  readonly own: readonly number[];
  /** The Islands the layer's realm built in this call. */
  readonly ownIslands?: readonly IslandIdentity[];
  readonly limitExceeded?: string;
}

export interface LayerFailure {
  readonly code: string;
  readonly message: string;
  readonly fromInner?: boolean;
  /** A refused answer (`LayerError.refused`). */
  readonly refused?: boolean;
}

export interface RenderDispatch<L extends ChainLayer> {
  /** Outermost first. */
  readonly layers: readonly L[];
  readonly event: SlotEnvelope;
  /**
   * What the last layer's `next()` yields: the site's core (`siteCore`), or the tree built from the
   * event that reached it (the `above-prompt` rows an `above-prompt-list` chain let through).
   */
  readonly core: RenderTree | ((event: SlotEnvelope) => RenderTree);
  /**
   * When true (`above-prompt-list`), each handle from `next` may appear at most as many times as
   * it appeared in `next`. Defaults to false (`pane` / `backdrop`).
   */
  readonly consumeForeignOncePerCount?: boolean;
  readonly signal: AbortSignal;
  readonly budgetMs: number;
  readonly clock: HostClock;
  /** Runs one layer's hook; `event` is frozen and `next` invokes the inner chain. */
  run(input: LayerRun<L>): Promise<LayerOutput>;
  /** Validates and normalizes `next(e')` props before handing them to inner layers. */
  sanitizeNextProps?: (
    layer: L,
    currentProps: Readonly<Record<string, Json>>,
    candidateProps: Readonly<Record<string, Json>>,
  ) => Readonly<Record<string, Json>>;
  /** Only the layer that failed by itself is reported (breaker + diagnostics). */
  onFailure(layer: L, failure: LayerFailure): void;
  /**
   * A failure the diagnostic shows but the breaker does not count. Two end here:
   * - The render deadline ended a layer while it waited on a host request (any `ctx` call, such as
   *   an `mcp.call` approval, a server or a model, its realm or session facts). As with own-time,
   *   which every host wait pauses, only the plugin's own code is its fault: the layer still ends
   *   and its request is withdrawn.
   * - The host refused the layer's answer: an author's mistake the diagnostic names, not a hook out
   *   of control.
   */
  onUncountedFailure(layer: L, failure: LayerFailure): void;
}

export interface RenderDispatchResult {
  readonly tree: RenderTree;
  /** Event core received, when the chain reached core. */
  readonly core?: SlotEnvelope;
  readonly layers: readonly RenderTraceLayer[];
  /** Set when the render was aborted; the tree is then meaningless. */
  readonly abortReason?: string;
}

interface LayerState {
  nextCalled: boolean;
  awaitingNext: boolean;
  /** Running its own code when the render aborted. */
  hangingAtAbort: boolean;
  /** Waiting on a host request (not on `next`) when the render aborted. */
  waitingAtAbort: boolean;
  inner?: Promise<void>;
  innerOk?: boolean;
  innerValue?: RenderTree;
  outcome?: TraceOutcome;
}

function failureOf(error: unknown): LayerFailure {
  if (error instanceof LayerError) {
    return {
      code: error.code,
      message: error.message,
      fromInner: error.fromInner,
      ...(error.refused ? { refused: true } : {}),
    };
  }
  if (error instanceof LayerAborted) return { code: 'aborted', message: error.message };
  return { code: 'thrown', message: error instanceof Error ? error.message : String(error) };
}

function isProps(value: unknown): value is Readonly<Record<string, Json>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `next(e')` may only change `props`; envelope fields stay pinned by the host. */
function pinEnvelope(input: SlotEnvelope, raw: unknown): SlotEnvelope {
  const props = isProps(raw) && isProps(raw.props) ? raw.props : input.props;
  return deepFreeze({ slot: input.slot, key: input.key, surface: input.surface, props });
}

function markInner(error: unknown): unknown {
  if (error instanceof LayerAborted) return error;
  const failure = failureOf(error);
  return new LayerError(failure.code, failure.message, true);
}

class RenderFold<L extends ChainLayer> {
  private readonly trace: (RenderTraceLayer | undefined)[] = [];
  private core: SlotEnvelope | undefined;
  private abortReason: string | undefined;

  constructor(private readonly d: RenderDispatch<L>) {}

  async run(): Promise<RenderDispatchResult> {
    if (this.d.signal.aborted) {
      const reason = String(this.d.signal.reason ?? 'aborted');
      this.abortReason = reason;
      return {
        tree: errorPlaceholder(undefined, `layer aborted: ${reason}`),
        layers: [],
        abortReason: reason,
      };
    }
    let tree: RenderTree;
    try {
      tree = await this.at(0, pinEnvelope(this.d.event, this.d.event));
    } catch (error) {
      tree = errorPlaceholder(undefined, failureOf(error).message);
    }
    return {
      tree,
      layers: this.trace.filter((layer): layer is RenderTraceLayer => layer !== undefined),
      ...(this.core ? { core: this.core } : {}),
      ...(this.abortReason ? { abortReason: this.abortReason } : {}),
    };
  }

  private async at(index: number, event: SlotEnvelope): Promise<RenderTree> {
    const layer = this.d.layers[index];
    if (!layer) {
      this.core = event;
      return typeof this.d.core === 'function' ? this.d.core(event) : this.d.core;
    }
    return this.layer(index, layer, event);
  }

  private async layer(index: number, layer: L, input: SlotEnvelope): Promise<RenderTree> {
    const ctl = new AbortController();
    if (this.d.signal.aborted) {
      const reason = String(this.d.signal.reason ?? 'aborted');
      ctl.abort(reason);
      this.abortReason ??= reason;
      throw new LayerAborted(reason);
    }
    const st: LayerState = {
      nextCalled: false,
      awaitingNext: false,
      hangingAtAbort: false,
      waitingAtAbort: false,
    };
    const budget = new OwnTimeBudget(this.d.budgetMs, this.d.clock, () => ctl.abort(EXPIRED));
    const onRenderAbort = () => {
      // Waiting on `next` is the inner layer's time; waiting on the host is nobody's fault.
      st.waitingAtAbort = !st.awaitingNext && budget.waiting;
      st.hangingAtAbort = !st.awaitingNext && !budget.waiting;
      ctl.abort(this.d.signal.reason);
    };
    this.d.signal.addEventListener('abort', onRenderAbort, { once: true });
    budget.start();
    try {
      const next = async (event?: unknown) => this.callNext({ index, input, st, budget }, event);
      const out = await this.d.run({ layer, event: input, signal: ctl.signal, budget, next });
      budget.stop();
      return this.accept(layer, out, st);
    } catch (error) {
      budget.stop();
      return await this.recover({ index, input, st, budget }, layer, error);
    } finally {
      this.d.signal.removeEventListener('abort', onRenderAbort);
      this.trace[index] = {
        plugin: layer.plugin,
        tier: layer.tier,
        calledNext: st.nextCalled,
        outcome: st.outcome ?? 'rejected',
        ownMs: budget.ownMs,
      };
    }
  }

  private async callNext(frame: Frame, raw: unknown): Promise<RenderTree> {
    const { st } = frame;
    if (st.nextCalled) throw new LayerError('EXTENSION_NEXT_TWICE', 'next called twice');
    st.nextCalled = true;
    st.awaitingNext = true;
    const resume = frame.budget.pause();
    const pinned = pinEnvelope(frame.input, raw);
    const layer = this.d.layers[frame.index];
    const nextProps =
      layer && this.d.sanitizeNextProps && pinned.props !== frame.input.props
        ? this.d.sanitizeNextProps(layer, frame.input.props, pinned.props)
        : pinned.props;
    const nextEvent =
      nextProps === pinned.props ? pinned : deepFreeze({ ...pinned, props: nextProps });
    const inner = this.at(frame.index + 1, nextEvent);
    st.inner = this.track(st, inner);
    try {
      return await inner;
    } catch (error) {
      throw markInner(error);
    } finally {
      st.awaitingNext = false;
      resume();
    }
  }

  private async track(st: LayerState, inner: Promise<RenderTree>): Promise<void> {
    try {
      st.innerValue = await inner;
      st.innerOk = true;
    } catch {
      st.innerOk = false;
    }
  }

  private accept(layer: L, out: LayerOutput, st: LayerState): RenderTree {
    const allowed = st.innerOk ? collectHandles(st.innerValue) : new Map<string, number>();
    const guarded = guardLayerTree(out.tree, layer.plugin, new Set(out.own), {
      allowed,
      allowedIslands: st.innerOk ? collectIslands(st.innerValue) : new Map<string, number>(),
      ownIslands: out.ownIslands ?? [],
      ...(this.d.consumeForeignOncePerCount ? { consumeOncePerCount: true } : {}),
    });
    if (guarded.forged > 0) {
      this.d.onFailure(layer, {
        code: 'EXTENSION_HANDLE_FORGED',
        message: `${guarded.forged} subtree(s) carried a handle this layer did not issue`,
      });
    }
    if (guarded.forgedIslands > 0) {
      this.d.onFailure(layer, {
        code: 'EXTENSION_ISLAND_FORGED',
        message: `${guarded.forgedIslands} Island(s) changed plugin, key or module, or were not drawn by this layer or its next()`,
      });
    }
    st.outcome = st.innerOk && jsonEqual(guarded.tree, st.innerValue) ? 'passthrough' : 'returned';
    return guarded.tree;
  }

  private async recover(frame: Frame, layer: L, error: unknown): Promise<RenderTree> {
    const { st } = frame;
    if (error instanceof LayerAborted && error.reason !== EXPIRED) this.aborted(layer, st, error);
    const failure = failureOf(error);
    if (failure.fromInner) {
      st.outcome = 'rejected';
      throw error;
    }
    const expired = error instanceof LayerAborted;
    if (failure.refused) this.d.onUncountedFailure(layer, failure);
    else if (expired) {
      this.d.onFailure(layer, {
        code: 'EXTENSION_HOOK_EXPIRED',
        message: 'own-time budget exceeded',
      });
    } else this.d.onFailure(layer, failure);
    if (!st.nextCalled) {
      st.outcome = expired ? 'expired' : 'skipped';
      return this.at(frame.index + 1, frame.input);
    }
    await st.inner;
    if (st.innerOk && st.innerValue !== undefined) {
      st.outcome = 'kept';
      return st.innerValue;
    }
    st.outcome = 'rejected';
    throw error;
  }

  private aborted(layer: L, st: LayerState, error: LayerAborted): never {
    this.abortReason ??= error.reason;
    if (error.reason === DEADLINE && st.hangingAtAbort) {
      st.outcome = 'expired';
      this.d.onFailure(layer, {
        code: 'EXTENSION_RENDER_DEADLINE',
        message: 'render deadline exceeded',
      });
    } else if (error.reason === DEADLINE && st.waitingAtAbort) {
      st.outcome = 'timed-out-waiting';
      this.d.onUncountedFailure(layer, {
        code: 'EXTENSION_RENDER_DEADLINE',
        message: 'render deadline exceeded while waiting on a host request',
      });
    } else {
      st.outcome = 'rejected';
    }
    throw error;
  }
}

interface Frame {
  readonly index: number;
  readonly input: SlotEnvelope;
  readonly st: LayerState;
  readonly budget: OwnTimeBudget;
}

export async function dispatchRender<L extends ChainLayer>(
  dispatch: RenderDispatch<L>,
): Promise<RenderDispatchResult> {
  return new RenderFold(dispatch).run();
}

export interface GestureDispatch<L extends ChainLayer> {
  readonly layer: L;
  readonly signal: AbortSignal;
  readonly budgetMs: number;
  readonly clock: HostClock;
  run(input: { readonly signal: AbortSignal; readonly budget: OwnTimeBudget }): Promise<void>;
  onFailure(layer: L, failure: LayerFailure): void;
}

/**
 * Gestures, menu items and callbacks (two.md §1.3 "能力调用族、交互族"): one layer, no fallback.
 * Returns the failure, or rethrows an abort that is not the layer's own budget.
 */
export async function dispatchGesture<L extends ChainLayer>(
  dispatch: GestureDispatch<L>,
): Promise<LayerFailure | undefined> {
  const ctl = new AbortController();
  if (dispatch.signal.aborted) {
    const reason = String(dispatch.signal.reason ?? 'aborted');
    ctl.abort(reason);
    throw new LayerAborted(reason);
  }
  const forward = () => ctl.abort(dispatch.signal.reason);
  dispatch.signal.addEventListener('abort', forward, { once: true });
  const budget = new OwnTimeBudget(dispatch.budgetMs, dispatch.clock, () => ctl.abort(EXPIRED));
  budget.start();
  try {
    await dispatch.run({ signal: ctl.signal, budget });
    return undefined;
  } catch (error) {
    if (error instanceof LayerAborted && error.reason !== EXPIRED) throw error;
    const failure =
      error instanceof LayerAborted
        ? { code: 'EXTENSION_HOOK_EXPIRED', message: 'own-time budget exceeded' }
        : failureOf(error);
    dispatch.onFailure(dispatch.layer, failure);
    return failure;
  } finally {
    budget.stop();
    dispatch.signal.removeEventListener('abort', forward);
  }
}
