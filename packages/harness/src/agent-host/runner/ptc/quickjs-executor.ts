import { Worker } from 'node:worker_threads';

import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';

import {
  mergedPtcLimits,
  parsePtcToolArgs,
  PTC_RESULT_TOO_LARGE,
  PTC_STORE_LOAD,
  ptcResultTooLargeFailure,
  ptcToolCallLimitRefusal,
  ptcUnconsumedResultsTooLargeFailure,
  PtcSerializationError,
  serializePtcValue,
  type PtcChildCallRecord,
  type PtcExecutionDetails,
  type PtcExecutionResult,
  type PtcFailure,
  type PtcGuestInboundMessage,
  type PtcGuestOutboundMessage,
  type PtcLimits,
  type PtcMediaDelivery,
  type PtcProgramStore,
  type PtcRetainedFact,
  type PtcScriptLoadRecord,
  type PtcScriptRoots,
  type PtcScriptSource,
  type PtcStoreCommit,
  type PtcStopReason,
  type PtcTaskOutputReadRecord,
  type PtcToolBridge,
  type PtcToolCallResult,
} from '../../execution/ptc/contracts.js';
import { returnValueDrops } from './outer-result-text.js';
import {
  isScriptMessage,
  type DiagnosticGuestMessage,
  type ScriptGuestMessage,
} from './script/records.js';

interface PtcWorkerPort {
  postMessage(message: PtcGuestInboundMessage): void;
  terminate(): Promise<number>;
  on(event: 'message', listener: (message: PtcGuestOutboundMessage) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: 'exit', listener: (code: number) => void): void;
}

export type PtcWorkerFactory = (url: URL) => PtcWorkerPort;

export interface ExecutePtcQuickJsInput {
  readonly code: string;
  readonly bridge: PtcToolBridge;
  /** This Turn's direct-only tools; see PtcQuickJsProgramInput.directOnlyTools. */
  readonly directOnlyToolNames?: readonly string[];
  /** This Turn's hidden tools; see PtcQuickJsProgramInput.hiddenTools. */
  readonly hiddenToolNames?: readonly string[];
  readonly signal?: AbortSignal;
  /** Directories the guest's `import()` may read; absent means no loader. */
  readonly scriptRoots?: PtcScriptRoots;
  readonly limits?: Partial<PtcLimits>;
  readonly workerFactory?: PtcWorkerFactory;
  /** Worker entry; defaults to `defaultPtcWorkerUrl()`. */
  readonly workerUrl?: URL;
  /**
   * Current program deadline (Unix ms), read when `maxWallClockMs` runs out.
   * A foreground Bash child with a long `timeout` may have moved it later
   * (Agent Core extends the batch deadline); the timer then waits for the
   * rest instead of stopping the program. Without it the limit is final.
   */
  readonly readDeadlineAtMs?: () => number | undefined;
  /**
   * True while a child is in its admission stage (before-tool hooks and the
   * user's approval). Agent Core keeps moving the deadline later meanwhile,
   * so the time left stays the same; see `onWallClock`.
   */
  readonly readDeadlinePaused?: () => boolean;
  /**
   * Session values this program may `load` and `store`. Its writes are only
   * persisted when the program itself ends; a stop, a budget overrun or a
   * crashed Worker discards them.
   */
  readonly store?: PtcProgramStore | undefined;
  /**
   * Where a Worker teardown diagnostic is logged; absent: nothing is logged.
   * The program result never depends on it.
   */
  readonly logContext?: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly ptcLogger?: Pick<PiTurnRunnerLogger, 'warn'>;
  };
}

/**
 * Shortest wait before the wall clock checks a paused deadline again. The
 * time left does not shrink during the pause, so with only a few ms left the
 * timer would otherwise wake almost continuously until the user answers.
 */
const PAUSED_DEADLINE_RECHECK_MS = 1_000;

/** The host owns time limits, bridge admission and every execution record. */
export async function executePtcQuickJs(
  input: ExecutePtcQuickJsInput,
): Promise<PtcExecutionResult> {
  const limits = mergedPtcLimits(input.limits);
  // No source size pre-check: PTC does not budget program length, so the
  // Worker starts whatever the caller passed. The heap, compute, wall clock
  // and bridge limits are what stop a program.
  return await new PtcQuickJsExecution(input, limits).run();
}

type GuestToolCall = Extract<PtcGuestOutboundMessage, { readonly type: 'tool_call' }>;
type StoreMessage = Extract<
  PtcGuestOutboundMessage,
  { readonly type: 'store_load' | 'store_write' | 'store_count' }
>;

/** One concrete Worker lifetime; no state is shared with another guest program. */
class PtcQuickJsExecution {
  private readonly worker: PtcWorkerPort;
  private readonly controller = new AbortController();
  private readonly childCalls = new Map<string, PtcChildCallRecord>();
  private readonly childFacts = new Map<string, PtcRetainedFact[]>();
  private readonly taskOutputReads: PtcTaskOutputReadRecord[] = [];
  private readonly globalFacts: PtcRetainedFact[] = [];
  private readonly persisted = new Map<string, PtcExecutionDetails['child_calls'][number]>();
  private readonly provisionalChildIds = new Map<string, string>();
  private readonly mediaByChild = new Map<string, PtcMediaDelivery[]>();
  private readonly unownedMedia: PtcMediaDelivery[] = [];
  private readonly pendingReplyBytes = new Map<string, number>();
  private pendingBridgeBytes = 0;
  private toolCalls = 0;
  /** Calls refused by the call budget (guest-side or host-side) without running. */
  private refusedToolCalls = 0;
  /** Largest serialized child result, for the run_code log. */
  private maxChildResultBytes = 0;
  /** Children that failed with PTC_RESULT_TOO_LARGE, for the run_code log. */
  private oversizedChildren = 0;
  /** Files the guest imported, in load order; recorded even when it fails. */
  private readonly scriptSources: PtcScriptSource[] = [];
  /** Every `import()` attempt in order, successful or refused; memory only. */
  private readonly scriptLoads: PtcScriptLoadRecord[] = [];
  private consoleText = '';
  private consoleBytes = 0;
  private consoleTruncated = false;
  /** Values this program persisted; undefined until it commits. */
  private storeWrites: PtcStoreCommit | undefined;
  /**
   * The outcome the program itself reached, recorded as soon as it is known.
   * A stop that lands after the store commit is published cannot undo it, so it
   * keeps this outcome instead of reporting a cancellation the stored values
   * would contradict.
   */
  private guestResult: PtcExecutionResult | undefined;
  private storeLoads = 0;
  /** Writes the guest refused, as counted in the Worker. */
  private storeRejected = 0;
  /** Extra refusals only this host saw (the Worker already refused the rest). */
  private storeHostRejected = 0;
  private finished = false;
  private acceptingCalls = true;
  private stopReason: PtcStopReason | undefined;
  private resultAfterGrace: PtcExecutionResult | undefined;
  private computeElapsedMs = 0;
  private computeStartedAtMs: number | undefined;
  private wallTimer: ReturnType<typeof setTimeout> | undefined;
  private computeTimer: ReturnType<typeof setTimeout> | undefined;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private resolveResult!: (result: PtcExecutionResult) => void;
  private readonly pendingWork = new Map<object, Promise<void>>();
  private readonly pendingHostCalls = new Map<object, Promise<void>>();

  constructor(
    private readonly input: ExecutePtcQuickJsInput,
    private readonly limits: PtcLimits,
  ) {
    this.worker = (input.workerFactory ?? createNodePtcWorker)(
      input.workerUrl ?? defaultPtcWorkerUrl(),
    );
  }

  run(): Promise<PtcExecutionResult> {
    return new Promise((resolve) => {
      this.resolveResult = resolve;
      // In run_code this signal is AbortSignal.any (run-code-tool.ts), with nothing to release
      // (unlike combineAbortSignals in turn-runner-support.ts). finish() must remove this
      // listener, or the combined signal and the run it reaches stay in Node's process-wide set.
      this.input.signal?.addEventListener('abort', this.onExternalAbort, { once: true });
      this.worker.on('message', this.onMessage);
      this.worker.on('error', this.onError);
      this.worker.on('exit', this.onExit);
      this.wallTimer = setTimeout(this.onWallClock, this.limits.maxWallClockMs);
      if (this.input.signal?.aborted) this.onExternalAbort();
    });
  }

  private readonly onExternalAbort = () => this.stop('cancelled');

  private readonly onWallClock = (): void => {
    let deadlineAtMs: number | undefined;
    let paused = false;
    try {
      deadlineAtMs = this.input.readDeadlineAtMs?.();
      paused = this.input.readDeadlinePaused?.() === true;
    } catch {
      // An unreadable deadline keeps the limit the program started with.
    }
    const remainingMs = deadlineAtMs === undefined ? 0 : deadlineAtMs - Date.now();
    if (remainingMs > 0 && !this.finished && !this.stopReason) {
      // Admission time does not count against the program, so a paused
      // deadline keeps the same time left; checking it again after that small
      // remainder would spin the timer for as long as an approval stays open.
      // At most one recheck interval of program time can pass the deadline.
      const delayMs = paused ? Math.max(remainingMs, PAUSED_DEADLINE_RECHECK_MS) : remainingMs;
      this.wallTimer = setTimeout(this.onWallClock, delayMs);
      return;
    }
    this.stop('wall_clock_exceeded');
  };

  private readonly onMessage = (message: PtcGuestOutboundMessage): void => {
    // A teardown diagnostic carries no state and never changes the result, so
    // it is logged even after a stop or a finished program: the interesting case
    // is a runtime lost while the program was being torn down.
    if (message.type === 'diagnostic') {
      this.logDiagnostic(message);
      return;
    }
    // The prelude covers the ignored messages and the script load records.
    if (this.takePreludeMessage(message)) return;
    if (message.type === 'store_count') {
      this.readGuestStoreCounts(message);
      return;
    }
    if (message.type === 'store_load' || message.type === 'store_write') {
      this.handleStoreMessage(message);
      return;
    }
    this.dispatchGuestMessage(message);
  };

  /** The state-carrying guest messages, once the prelude has had its say. */
  private dispatchGuestMessage(
    message: Exclude<PtcGuestOutboundMessage, StoreMessage | DiagnosticGuestMessage>,
  ): void {
    switch (message.type) {
      case 'ready':
        this.startWork(this.startGuest());
        break;
      case 'activity':
        this.observeComputeActivity(message.active);
        break;
      case 'tool_call':
        this.startWork(this.handleToolCall(message), true);
        break;
      case 'tool_consumed':
        this.consumeReply(message.requestId);
        break;
      case 'console':
        this.appendConsole(message.text, message.truncated === true);
        break;
      case 'limit_rejected':
        // The worker already answered the refused call; the program continues
        // and only the count reaches the outer result and its durable fact.
        this.refusedToolCalls += 1;
        break;
      case 'completed':
        this.startWork(this.completeGuest(message));
        break;
      case 'failed':
        this.startWork(this.failGuest(message));
        break;
    }
  }

  private async failGuest(
    message: Extract<PtcGuestOutboundMessage, { type: 'failed' }>,
  ): Promise<void> {
    const pending = message.pendingRequestIds.length > 0;
    // Recorded before the commit: a stop that arrives while the commit runs has
    // to know the program had already ended (see stop()).
    this.guestResult = {
      status: failureStatus(message.error.code),
      error: message.error,
      childCalls: [],
      details: emptyDetails(),
      media: [],
      incomplete: pending,
    };
    // Only the program's own throw commits. A cancelled, timed-out,
    // budget-exceeded or crashed program keeps nothing, and the Worker reports
    // those through the same message, so the code decides, not the channel.
    await this.commitStore(message.error.code === 'guest_error');
    this.endGuest(this.guestResult, pending ? 'guest_finished_with_pending_calls' : undefined);
  }

  /**
   * A QuickJS teardown that failed after the program already produced its
   * result. Logged so a lost runtime leaves a trace; nothing else changes. The
   * text is the runtime's own assertion, bounded by the Worker, and carries no
   * script body and no path.
   */
  private logDiagnostic(message: DiagnosticGuestMessage): void {
    const logContext = this.input.logContext;
    if (!logContext) return;
    try {
      logContext.ptcLogger?.warn?.(
        {
          session_id: logContext.sessionId,
          turn_id: logContext.turnId,
          code: message.code,
          message: message.message,
        },
        'ptc runtime dispose failed',
      );
    } catch {
      // Diagnostics must not change the run_code result.
    }
  }

  /** Handles the messages the switch does not own; true means nothing is left to dispatch. */
  private takePreludeMessage(message: PtcGuestOutboundMessage): boolean {
    if (this.ignoreMessage(message)) return true;
    if (!isScriptMessage(message)) return false;
    this.recordScriptMessage(message);
    return true;
  }

  private ignoreMessage(message: PtcGuestOutboundMessage): boolean {
    // Console lines printed before a stop are still shown, like the facts of
    // children that settled before it. Store counts are kept for the same
    // reason: the program really did make those calls before it was stopped.
    return (
      this.finished ||
      Boolean(
        this.stopReason &&
        message.type !== 'activity' &&
        message.type !== 'console' &&
        message.type !== 'store_count',
      )
    );
  }

  /** The Worker enforces the console budget; this host-side cap holds even if it did not. */
  private appendConsole(text: string, truncated: boolean): void {
    if (this.consoleTruncated) return;
    const bytes = new TextEncoder().encode(text).byteLength;
    const room = this.limits.maxConsoleBytes - this.consoleBytes;
    if (bytes > room) {
      this.consoleText += new TextDecoder().decode(
        new TextEncoder().encode(text).slice(0, Math.max(0, room)),
        { stream: true },
      );
      this.consoleBytes = this.limits.maxConsoleBytes;
      this.consoleTruncated = true;
      return;
    }
    this.consoleText += text;
    this.consoleBytes += bytes;
    if (truncated) this.consoleTruncated = true;
  }

  /** Node event callbacks cannot await; retain and settle their actual async work. */
  private startWork(operation: Promise<void>, hostCall = false): void {
    const work = {};
    const pending: Promise<void> = (async () => {
      try {
        await operation;
      } catch (error) {
        this.onError(error);
      } finally {
        this.pendingWork.delete(work);
        this.pendingHostCalls.delete(work);
      }
    })();
    this.pendingWork.set(work, pending);
    if (hostCall) this.pendingHostCalls.set(work, pending);
  }

  /**
   * One source entry per file, so a module imported twice is listed once; the
   * load record still counts every attempt, because the metric asks how often
   * `import()` runs, not how many distinct files exist.
   */
  private recordScriptSource(source: PtcScriptSource): void {
    this.scriptLoads.push({ scope: source.scope, status: 'ok' });
    if (this.scriptSources.some((known) => known.path === source.path)) return;
    this.scriptSources.push(source);
  }

  /** A refusal has no scope: the loader rejects the specifier before it can tell. */
  private recordScriptMessage(message: ScriptGuestMessage): void {
    if (message.type === 'script_rejected') {
      this.scriptLoads.push({ scope: 'unknown', status: message.status });
      return;
    }
    this.recordScriptSource(message.source);
  }

  private async startGuest(): Promise<void> {
    // A rewind or a Fork may have left records of Turns this Session no longer
    // has; the rebuild happens here, the one awaited point before the program
    // reads the index.
    await this.input.store?.prepare();
    this.worker.postMessage({
      type: 'start',
      code: this.input.code,
      toolNames: this.input.bridge.toolNames,
      ...(this.input.scriptRoots ? { scriptRoots: this.input.scriptRoots } : {}),
      ...(this.input.directOnlyToolNames?.length
        ? { directOnlyToolNames: this.input.directOnlyToolNames }
        : {}),
      ...(this.input.hiddenToolNames?.length
        ? { hiddenToolNames: this.input.hiddenToolNames }
        : {}),
      ...(this.input.store ? { storeIndex: this.input.store.index() } : {}),
      limits: {
        maxHeapBytes: this.limits.maxHeapBytes,
        maxComputeMs: this.limits.maxComputeMs,
        maxToolCalls: this.limits.maxToolCalls,
        maxConsoleBytes: this.limits.maxConsoleBytes,
        maxBridgeMessageBytes: this.limits.maxBridgeMessageBytes,
      },
    });
  }

  /**
   * Answers one blocked `load`. The Worker is parked on the shared memory, so
   * the value goes in as bytes and the wait is released; a key the Session no
   * longer holds answers with the missing marker.
   */
  private async handleStoreLoad(
    message: Extract<PtcGuestOutboundMessage, { readonly type: 'store_load' }>,
  ): Promise<void> {
    const control = new Int32Array(message.buffer, 0, 2);
    if (this.stopReason || this.finished) {
      this.releaseLoad(control, PTC_STORE_LOAD.stopped, 0);
      return;
    }
    try {
      const json = await this.input.store?.read(message.key);
      if (json === undefined) {
        this.releaseLoad(control, PTC_STORE_LOAD.ready, PTC_STORE_LOAD.missing);
        return;
      }
      const encoded = new TextEncoder().encode(json);
      const capacity = message.buffer.byteLength - PTC_STORE_LOAD.headerBytes;
      if (encoded.byteLength > capacity) {
        // The index said the value was smaller than it is; the program cannot
        // use a partial value, so it is told the key holds nothing.
        this.releaseLoad(control, PTC_STORE_LOAD.ready, PTC_STORE_LOAD.missing);
        return;
      }
      new Uint8Array(message.buffer, PTC_STORE_LOAD.headerBytes).set(encoded);
      this.releaseLoad(control, PTC_STORE_LOAD.ready, encoded.byteLength);
    } catch {
      // A read failure must not park the program forever.
      this.releaseLoad(control, PTC_STORE_LOAD.ready, PTC_STORE_LOAD.missing);
    }
  }

  private releaseLoad(control: Int32Array, state: number, bytes: number): void {
    Atomics.store(control, 1, bytes);
    Atomics.store(control, 0, state);
    Atomics.notify(control, 0);
  }

  private handleStoreMessage(message: StoreMessage): void {
    if (message.type === 'store_load') this.startWork(this.handleStoreLoad(message));
    else if (message.type === 'store_write') this.stageStoreWrite(message);
  }

  /**
   * The Worker's running `store` / `load` tally. It arrives as the calls happen,
   * not with the terminal message, so a program that is stopped or killed still
   * reports what it really did; the values are absolute, so replaying one is
   * harmless and a terminal message cannot double-count.
   */
  private readGuestStoreCounts(
    message: Extract<PtcGuestOutboundMessage, { readonly type: 'store_count' }>,
  ): void {
    this.storeLoads = message.loads;
    this.storeRejected = message.rejected;
  }

  /** Stages one guest write; the host store applies the same rules again. */
  private stageStoreWrite(
    message: Extract<PtcGuestOutboundMessage, { readonly type: 'store_write' }>,
  ): void {
    try {
      this.input.store?.stage({
        key: message.key,
        valueJson: message.valueJson,
        ...(message.desc === undefined ? {} : { desc: message.desc }),
      });
    } catch {
      // A host-side refusal the Worker did not already count; kept apart from
      // the Worker's own count so a healthy program reports it once.
      this.storeHostRejected += 1;
    }
  }

  /**
   * Persists this program's staged writes; only its own end commits them.
   *
   * `programEnded` is false for every host stop (cancel, wall clock, compute
   * budget, Worker crash), which discards instead. The commit itself is also
   * abandonable: a stop that arrives while the bytes are going out rolls the
   * write back, so a cancelled result never leaves visible values behind.
   */
  private async commitStore(programEnded = true): Promise<void> {
    if (!this.input.store || this.storeWrites) return;
    if (!programEnded) {
      this.input.store.discard();
      return;
    }
    try {
      this.storeWrites = await this.input.store.commit(() => this.isStoreCommitAllowed());
      // A commit that decided not to publish reports nothing; keep the result
      // field undefined so the outer result does not claim stored values.
      this.storeWrites = this.input.store.published();
    } catch {
      // A store failure must not change the program's own outcome.
      this.storeRejected += 1;
    }
  }

  /**
   * False once this execution stopped or finished; asked before the commit's
   * bytes go out and again in the same synchronous block that publishes the
   * index, so a stop either rolls the write back or finds nothing to roll back.
   */
  private isStoreCommitAllowed(): boolean {
    return !this.stopReason && !this.finished;
  }

  private consumeReply(requestId: string): void {
    const bytes = this.pendingReplyBytes.get(requestId);
    if (bytes === undefined) return;
    this.pendingReplyBytes.delete(requestId);
    this.pendingBridgeBytes -= bytes;
  }

  /**
   * A return value larger than the outer result is no longer an error: the
   * children already ran, so run_code shows its beginning with a note rather
   * than discarding all of it. Only values the bridge could carry are parsed
   * to validate them; larger ones are only ever shown as a text prefix.
   */
  private async completeGuest(
    message: Extract<PtcGuestOutboundMessage, { type: 'completed' }>,
  ): Promise<void> {
    const pending = message.pendingRequestIds.length > 0;
    const reason = pending ? 'guest_finished_with_pending_calls' : undefined;
    const valueJson = typeof message.valueJson === 'string' ? message.valueJson : undefined;
    let value: unknown;
    if (
      valueJson !== undefined &&
      new TextEncoder().encode(valueJson).byteLength <= this.limits.maxBridgeMessageBytes
    ) {
      try {
        value = JSON.parse(valueJson);
      } catch {
        this.guestResult = failed('guest_error', 'PTC returned invalid JSON.', pending);
        this.endGuest(this.guestResult, reason);
        return;
      }
    }
    // Recorded before the commit: a stop that arrives while the commit runs has
    // to know the program had already ended (see stop()).
    this.guestResult = {
      status: 'completed',
      value,
      ...(valueJson === undefined ? {} : { valueJson }),
      childCalls: [],
      details: emptyDetails(),
      media: [],
      incomplete: pending,
      ...returnValueDrops(message),
    };
    await this.commitStore();
    this.endGuest(this.guestResult, reason);
  }

  private endGuest(result: PtcExecutionResult, reason?: PtcStopReason): void {
    if (this.stopReason) {
      // A stop is already in flight and owns the outcome: its own drain decides
      // between the cancelled result and the program's own (when the store
      // commit was already published). Finishing here would let a completion
      // that only just learned it was stopped win the race.
      return;
    }
    this.startWork(this.finishAfterDrain(result, reason));
  }

  private async finishAfterDrain(
    result: PtcExecutionResult,
    reason?: PtcStopReason,
  ): Promise<void> {
    this.acceptingCalls = false;
    if (reason) {
      this.stop(reason, result);
      return;
    }
    await this.input.bridge.stop('guest_finished_with_pending_calls');
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.drainHostCalls(),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, this.limits.shutdownGraceMs);
        }),
      ]);
    } finally {
      clearTimeout(drainTimer);
    }
    this.markOutstandingUnknown();
    await this.finish(result);
  }

  private async drainHostCalls(): Promise<void> {
    await this.input.bridge.drain();
    // Scheduler drainage can precede the continuation that records the final facts.
    // Only invocation work belongs here; cleanup work would wait on itself.
    await Promise.all(this.pendingHostCalls.values());
  }

  private async finish(result: PtcExecutionResult): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.clearTimers();
    this.input.signal?.removeEventListener('abort', this.onExternalAbort);
    let finalResult = result;
    try {
      await this.worker.terminate();
    } catch (error) {
      finalResult = failed(
        'worker_error',
        `PTC Worker termination failed: ${safeMessage(error)}`,
        true,
      );
    }
    this.resolveResult(this.withDetails(finalResult));
  }

  private stop(reason: PtcStopReason, plannedResult?: PtcExecutionResult): void {
    if (this.stopReason || this.finished) return;
    this.acceptingCalls = false;
    this.stopReason = reason;
    // A stopped, timed-out or crashed program keeps nothing it stored, unless
    // its commit was already published: then the values are visible and the
    // only self-consistent answer is the outcome the program itself reached.
    // `published()` is set in the same synchronous block as the store's index
    // update, so this never sees "not stored yet" for values already visible.
    const stored = this.input.store?.published() ?? this.storeWrites;
    this.resultAfterGrace = plannedResult ?? (stored ? this.guestResult : undefined);
    this.input.store?.discard();
    this.controller.abort(reason);
    try {
      this.worker.postMessage({ type: 'stop', reason });
    } catch {
      // A stuck or exited guest is terminated independently below.
    }
    this.startWork(this.finishStoppedAfterDrain(reason));
    this.graceTimer = setTimeout(() => {
      this.markOutstandingUnknown();
      this.startWork(this.finish(this.resultAfterGrace ?? stoppedResult(reason)));
    }, this.limits.shutdownGraceMs);
  }

  private async finishStoppedAfterDrain(reason: PtcStopReason): Promise<void> {
    await Promise.all([
      this.stopBridge(reason),
      this.terminateStoppedWorker(),
      this.drainHostCalls(),
    ]);
    this.markOutstandingUnknown();
    await this.finish(this.resultAfterGrace ?? stoppedResult(reason));
  }

  private async stopBridge(reason: PtcStopReason): Promise<void> {
    try {
      await this.input.bridge.stop(reason);
    } catch (error) {
      this.resultAfterGrace ??= failed(
        'worker_error',
        `PTC bridge cancellation failed: ${safeMessage(error)}`,
        true,
      );
    }
  }

  private async terminateStoppedWorker(): Promise<void> {
    try {
      await this.worker.terminate();
    } catch (error) {
      this.resultAfterGrace ??= failed(
        'worker_error',
        `PTC Worker termination failed: ${safeMessage(error)}`,
        true,
      );
    }
  }

  private readonly onError = (error: unknown): void => {
    if (this.finished || this.stopReason) return;
    this.endGuest(failed('worker_error', safeMessage(error), true), 'worker_error');
  };

  private readonly onExit = (code: number): void => {
    if (this.finished || this.stopReason) return;
    this.endGuest(
      failed('worker_exit', `PTC Worker exited with code ${code}.`, true),
      'worker_error',
    );
  };

  private async handleToolCall(message: GuestToolCall): Promise<void> {
    const initial: PtcChildCallRecord = {
      requestId: message.requestId,
      name: message.name,
      state: 'accepted',
      retainedFacts: [],
    };
    this.childCalls.set(message.requestId, initial);
    let invocationSettled = false;
    try {
      const args = this.admitToolCall(message);
      if (args === REFUSED_BY_CALL_BUDGET) {
        // Never a child call: no record, no fact, nothing to mark unknown later.
        this.childCalls.delete(message.requestId);
        this.sendReply(
          message.requestId,
          JSON.stringify(ptcToolCallLimitRefusal(message.requestId, this.limits.maxToolCalls)),
        );
        return;
      }
      const result = await this.input.bridge.invoke({
        requestId: message.requestId,
        name: message.name,
        args,
        signal: this.controller.signal,
      });
      const childToolCallId =
        result.record?.child_tool_call_id ?? this.provisionalChildIds.get(message.requestId);
      this.recordOutcome(message, result, childToolCallId);
      invocationSettled = true;
      const guestResult = guestResultFor(result, childToolCallId ?? message.requestId);
      const resultJson = this.serializeChildResult(message, guestResult, childToolCallId);
      this.sendReply(message.requestId, resultJson, childToolCallId ?? message.requestId);
    } catch (error) {
      if (!invocationSettled)
        this.childCalls.set(message.requestId, { ...initial, state: 'failed' });
      this.sendFailure(
        message.requestId,
        toToolFailure(error, this.provisionalChildIds.get(message.requestId) ?? message.requestId),
      );
    }
  }

  private admitToolCall(
    message: GuestToolCall,
  ): Readonly<Record<string, unknown>> | typeof REFUSED_BY_CALL_BUDGET {
    if (!this.acceptingCalls || this.stopReason || this.controller.signal.aborted)
      throw new Error('PTC execution was stopped.');
    if (++this.toolCalls > this.limits.maxToolCalls) {
      // The worker refuses over-budget calls itself; this host-side count keeps
      // the budget in force even if a guest reaches the bridge another way.
      this.refusedToolCalls += 1;
      return REFUSED_BY_CALL_BUDGET;
    }
    if (new TextEncoder().encode(message.argsJson).byteLength > this.limits.maxBridgeMessageBytes) {
      this.recordBudgetExceeded('bridge');
      this.stop('bridge_limit_exceeded');
      throw new Error('PTC tool arguments exceed the bridge message limit.');
    }
    const args = parsePtcToolArgs(message.argsJson);
    const provisional = this.input.bridge.describe?.({
      requestId: message.requestId,
      name: message.name,
      args,
    });
    if (provisional) {
      this.persisted.set(provisional.child_tool_call_id, provisional);
      this.provisionalChildIds.set(message.requestId, provisional.child_tool_call_id);
    }
    return args;
  }

  private recordOutcome(
    message: GuestToolCall,
    result: PtcToolCallResult,
    childToolCallId: string | undefined,
  ): void {
    const facts = result.retainedFacts ? [...result.retainedFacts] : [];
    if (childToolCallId) this.addChildFacts(childToolCallId, facts);
    else this.globalFacts.push(...facts);
    if (childToolCallId && result.taskOutputReads?.length)
      this.taskOutputReads.push(...result.taskOutputReads);
    this.recordMedia(message.requestId, result, childToolCallId);
    if (result.record) this.persisted.set(result.record.child_tool_call_id, result.record);
    this.childCalls.set(message.requestId, {
      requestId: message.requestId,
      name: message.name,
      state: childOutcomeState(result),
      retainedFacts: facts,
    });
  }

  private recordMedia(
    requestId: string,
    result: PtcToolCallResult,
    childToolCallId: string | undefined,
  ): void {
    if (!result.media) return;
    const entries = result.media.map((content, index) => ({
      childToolCallId: childToolCallId ?? requestId,
      content,
      refs: result.refs ?? [],
      ...(result.mediaNotes?.[index] ? { dimensionNote: result.mediaNotes[index] } : {}),
    }));
    if (!childToolCallId) {
      this.unownedMedia.push(...entries);
      return;
    }
    this.mediaByChild.set(childToolCallId, [
      ...(this.mediaByChild.get(childToolCallId) ?? []),
      ...entries,
    ]);
  }

  private serializeChildResult(
    message: GuestToolCall,
    result: unknown,
    childToolCallId: string | undefined,
  ): string {
    try {
      return serializePtcValue(result, this.limits.maxBridgeMessageBytes);
    } catch (error) {
      if (error instanceof PtcSerializationError && error.code === 'bridge_limit_exceeded') {
        // Child results are no longer cut to the model caps, so one can be
        // larger than a bridge message. The tool already ran: fail only this
        // call so the program can narrow its arguments, instead of stopping.
        return this.oversizedChildResult(childToolCallId ?? message.requestId, error.bytes);
      }
      const failure: PtcFailure = {
        code: error instanceof PtcSerializationError ? error.code : 'invalid_tool_result',
        message: `PTC child result delivery failed: ${safeMessage(error)}`,
        toolCallId: childToolCallId ?? message.requestId,
      };
      this.recordDeliveryFailure(childToolCallId ?? message.requestId, failure);
      throw new PtcChildFailure(failure);
    }
  }

  private oversizedChildResult(childToolCallId: string, bytes: number | undefined): string {
    const size = bytes ?? this.limits.maxBridgeMessageBytes + 1;
    this.recordResultTooLarge(childToolCallId, size);
    return JSON.stringify(
      ptcResultTooLargeFailure(childToolCallId, size, this.limits.maxBridgeMessageBytes),
    );
  }

  /** Fact, log count and largest size for a child result that was not delivered. */
  private recordResultTooLarge(childToolCallId: string, bytes: number): void {
    this.maxChildResultBytes = Math.max(this.maxChildResultBytes, bytes);
    this.oversizedChildren += 1;
    const fact: PtcRetainedFact = {
      kind: 'child_error',
      child_tool_call_id: childToolCallId,
      code: PTC_RESULT_TOO_LARGE,
    };
    if (this.persisted.has(childToolCallId)) this.addChildFacts(childToolCallId, [fact]);
    else this.globalFacts.push(fact);
  }

  private recordDeliveryFailure(childToolCallId: string, failure: PtcFailure): void {
    const fact: PtcRetainedFact = {
      kind: 'child_error',
      child_tool_call_id: childToolCallId,
      code: 'PTC_RESULT_DELIVERY_FAILED',
    };
    if (this.persisted.has(childToolCallId)) this.addChildFacts(childToolCallId, [fact]);
    else this.globalFacts.push(fact);
    const reason =
      failure.code === 'bridge_limit_exceeded'
        ? 'bridge_limit_exceeded'
        : 'tool_result_delivery_failed';
    if (reason === 'bridge_limit_exceeded') this.recordBudgetExceeded('bridge');
    this.endGuest(failed(failure.code, failure.message, false), reason);
  }

  private sendReply(requestId: string, resultJson: string, childToolCallId?: string): void {
    const bytes = new TextEncoder().encode(resultJson).byteLength;
    if (this.pendingBridgeBytes + bytes > this.limits.maxBridgeResultBytes) {
      // The Worker has not taken earlier results yet (parallel large calls
      // while the guest is busy). Fail only this call, uncounted, and keep the
      // program running; a call-budget refusal is tiny and goes as it is.
      this.postReply(
        requestId,
        childToolCallId === undefined
          ? resultJson
          : this.unconsumedResultsTooLarge(childToolCallId, bytes),
      );
      return;
    }
    this.pendingReplyBytes.set(requestId, bytes);
    this.pendingBridgeBytes += bytes;
    this.maxChildResultBytes = Math.max(this.maxChildResultBytes, bytes);
    this.postReply(requestId, resultJson);
  }

  private unconsumedResultsTooLarge(childToolCallId: string, bytes: number): string {
    this.recordResultTooLarge(childToolCallId, bytes);
    return JSON.stringify(
      ptcUnconsumedResultsTooLargeFailure(
        childToolCallId,
        bytes,
        this.pendingBridgeBytes,
        this.limits.maxBridgeResultBytes,
      ),
    );
  }

  private postReply(requestId: string, resultJson: string): void {
    if (!this.acceptingCalls || this.finished || this.stopReason) return;
    this.worker.postMessage({ type: 'tool_result', requestId, resultJson });
  }

  private sendFailure(requestId: string, failure: PtcFailure): void {
    if (!this.acceptingCalls || this.finished || this.stopReason) return;
    try {
      this.worker.postMessage({ type: 'tool_result', requestId, error: failure });
    } catch {
      // Termination may race a rejected child. Admission has already stopped.
    }
  }

  private observeComputeActivity(active: boolean): void {
    if (this.finished || this.stopReason) return;
    if (active) {
      if (this.computeStartedAtMs !== undefined) return;
      this.computeStartedAtMs = performance.now();
      this.computeTimer = setTimeout(
        () => this.stop('compute_budget_exceeded'),
        Math.max(0, this.limits.maxComputeMs - this.computeElapsedMs),
      );
      return;
    }
    if (this.computeStartedAtMs === undefined) return;
    this.computeElapsedMs += performance.now() - this.computeStartedAtMs;
    this.computeStartedAtMs = undefined;
    clearTimeout(this.computeTimer);
    this.computeTimer = undefined;
    if (this.computeElapsedMs >= this.limits.maxComputeMs) this.stop('compute_budget_exceeded');
  }

  private markOutstandingUnknown(): void {
    for (const [requestId, call] of this.childCalls) {
      if (call.state !== 'accepted') continue;
      this.childCalls.set(requestId, { ...call, state: 'unknown' });
      const childToolCallId = this.provisionalChildIds.get(requestId);
      if (!childToolCallId) continue;
      const record = this.persisted.get(childToolCallId);
      if (record)
        this.persisted.set(childToolCallId, {
          ...record,
          status: 'unknown',
          outcome_unknown: true,
        });
      if (
        !(this.childFacts.get(childToolCallId) ?? []).some(
          (fact) => fact.kind === 'outcome_unknown',
        )
      ) {
        this.addChildFacts(childToolCallId, [
          { kind: 'outcome_unknown', child_tool_call_id: childToolCallId },
        ]);
      }
    }
  }

  private recordBudgetExceeded(budget: 'tool_calls' | 'bridge' | 'code'): void {
    if (!this.globalFacts.some((fact) => fact.kind === 'budget_exceeded' && fact.budget === budget))
      this.globalFacts.push({ kind: 'budget_exceeded', budget });
  }

  private addChildFacts(childToolCallId: string, facts: readonly PtcRetainedFact[]): void {
    if (facts.length > 0)
      this.childFacts.set(childToolCallId, [
        ...(this.childFacts.get(childToolCallId) ?? []),
        ...facts,
      ]);
  }

  private withDetails(result: PtcExecutionResult): PtcExecutionResult {
    const childIds = [...this.persisted.keys()];
    // Refusals no longer stop the program, so the durable budget fact carries
    // how many calls were refused; older facts without the count meant "stopped".
    const refusalFacts: PtcRetainedFact[] =
      this.refusedToolCalls > 0
        ? [{ kind: 'budget_exceeded', budget: 'tool_calls', refused_calls: this.refusedToolCalls }]
        : [];
    return {
      ...result,
      ...(this.storeWrites && this.storeWrites.keys.length > 0
        ? { storeWrites: this.storeWrites }
        : {}),
      storeLoads: this.storeLoads,
      storeRejected: this.storeRejected + this.storeHostRejected,
      refusedToolCalls: this.refusedToolCalls,
      maxChildResultBytes: this.maxChildResultBytes,
      oversizedChildren: this.oversizedChildren,
      ...(this.consoleBytes > 0 || this.consoleTruncated
        ? {
            console: {
              text: this.consoleText,
              bytes: this.consoleBytes,
              truncated: this.consoleTruncated,
            },
          }
        : {}),
      childCalls: [...this.childCalls.values()],
      details: {
        version: 1,
        child_calls: [...this.persisted.values()].map((record) => ({
          ...record,
          input: { ...record.input },
        })),
        retained_facts: [
          ...childIds.flatMap((id) => this.childFacts.get(id) ?? []),
          ...this.globalFacts,
          ...refusalFacts,
        ].map((fact) => ({ ...fact })),
        ...(this.taskOutputReads.length > 0
          ? { task_output_reads: this.taskOutputReads.map((read) => ({ ...read })) }
          : {}),
        ...(this.scriptSources.length > 0
          ? { sources: this.scriptSources.map((source) => ({ ...source })) }
          : {}),
      },
      ...(this.scriptLoads.length > 0 ? { scriptLoads: this.scriptLoads } : {}),
      media: [...childIds.flatMap((id) => this.mediaByChild.get(id) ?? []), ...this.unownedMedia],
    };
  }

  private clearTimers(): void {
    clearTimeout(this.wallTimer);
    clearTimeout(this.computeTimer);
    clearTimeout(this.graceTimer);
  }
}

/**
 * The Worker module beside this one. A Host that loads this package from an
 * archive the Worker cannot run from (Electron's app.asar) passes its own
 * `workerUrl` through `HarnessDependencies.ptc`.
 */
export function defaultPtcWorkerUrl(): URL {
  return new URL('./quickjs-worker.js', import.meta.url);
}

function createNodePtcWorker(url: URL): PtcWorkerPort {
  return new Worker(url, {
    execArgv: process.execArgv.filter((argument) => !argument.startsWith('--input-type')),
  });
}

function emptyDetails(): PtcExecutionDetails {
  return { version: 1, child_calls: [], retained_facts: [] };
}

function failed(
  code: PtcFailure['code'],
  message: string,
  incomplete: boolean,
  retainedFacts: readonly PtcRetainedFact[] = [],
): PtcExecutionResult {
  return {
    status: failureStatus(code),
    error: { code, message },
    childCalls: [],
    details: { version: 1, child_calls: [], retained_facts: retainedFacts },
    media: [],
    incomplete,
  };
}

function failureStatus(code: PtcFailure['code']): 'failed' | 'cancelled' | 'timed_out' {
  if (code === 'cancelled') return 'cancelled';
  if (code === 'compute_budget_exceeded' || code === 'wall_clock_exceeded') return 'timed_out';
  return 'failed';
}

function stoppedResult(reason: PtcStopReason): PtcExecutionResult {
  if (reason === 'cancelled') return failed('cancelled', 'PTC execution was cancelled.', true);
  return failed(reason, `PTC stopped: ${reason}.`, true);
}

const REFUSED_BY_CALL_BUDGET = Symbol('refused-by-call-budget');

/**
 * The guest payload of one settled child. A tool failure resolves with
 * `isError: true` and an `error` object instead of rejecting, so one failing
 * call inside Promise.all no longer discards its siblings. `isError` is always
 * present and always the host's verdict. Only a settled call that produced no
 * guest payload at all (an internal error) still rejects.
 */
function guestResultFor(result: PtcToolCallResult, toolCallId: string): unknown {
  const isFailure =
    result.isError === true ||
    result.record?.status === 'failed' ||
    result.record?.status === 'unknown';
  if (result.result === undefined) {
    if (!isFailure) {
      throw new PtcChildFailure({
        code: 'invalid_tool_result',
        message: 'PTC child call did not produce a completed guest result.',
      });
    }
    return {
      status: 'failed',
      isError: true,
      truncation: { truncated: 'unknown' },
      error: guestError(result.error, toolCallId),
    };
  }
  if (!isRecord(result.result)) return result.result;
  const projected = result.result;
  const rest = Object.fromEntries(
    Object.entries(projected).filter(
      ([key]) => key !== 'status' && key !== 'isError' && key !== 'error',
    ),
  );
  // status and isError come from this one verdict, so "failed" is exactly isError.
  return {
    status: isFailure ? 'failed' : completedGuestStatus(projected.status),
    isError: isFailure,
    ...rest,
    ...(isFailure
      ? {
          error: isRecord(projected.error) ? projected.error : guestError(result.error, toolCallId),
        }
      : {}),
  };
}

/** The projection's status of a completed call; an unrecognised one cannot claim completeness. */
function completedGuestStatus(status: unknown): string {
  return status === 'complete' ||
    status === 'truncated' ||
    status === 'resized' ||
    status === 'omitted'
    ? status
    : 'unverified';
}

function guestError(error: PtcFailure | undefined, toolCallId: string) {
  return {
    code: error?.code ?? 'PTC_TOOL_FAILED',
    message: error?.message ?? 'Tool execution failed.',
    ...(error?.retryable === undefined ? {} : { retryable: error.retryable }),
    toolCallId: error?.toolCallId ?? toolCallId,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function childOutcomeState(result: PtcToolCallResult): PtcChildCallRecord['state'] {
  if (result.record?.status === 'unknown') return 'unknown';
  if (result.record?.status === 'failed') return 'failed';
  return 'completed';
}

function toToolFailure(error: unknown, toolCallId: string): PtcFailure {
  if (error instanceof PtcChildFailure) return error.failure;
  const message = safeMessage(error);
  return { code: toolFailureCode(message), message, toolCallId };
}

function toolFailureCode(message: string): PtcFailure['code'] {
  if (message.includes('bridge message limit')) return 'bridge_limit_exceeded';
  if (message.includes('call limit')) return 'tool_call_limit_exceeded';
  if (message.includes('stopped') || message.includes('cancelled')) return 'cancelled';
  return 'invalid_tool_call';
}

class PtcChildFailure extends Error {
  constructor(readonly failure: PtcFailure) {
    super(failure.message);
    this.name = 'PtcChildFailure';
  }
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
