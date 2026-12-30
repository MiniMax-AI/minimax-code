import { Worker } from 'node:worker_threads';
import type { Json } from '@mavis/shared/plugin-extension';

import { isExtensionErrorCode } from '../sdk/diagnostics.js';
import { unpackedFileUrl } from '../../../infra/util/asar-unpacked-path.js';
import { attributeCrash } from './breaker.js';
import type { CrashAttribution } from './breaker.js';
import type {
  DeclaredCall,
  ExpectedHook,
  HostClock,
  HostLimits,
  IsolationMode,
  WorkerFactory,
  WorkerHandle,
} from './contracts.js';
import { CLOSED, CRASHED, EXPIRED, LayerAborted, LayerError } from './dispatcher.js';
import { ATTRIBUTION_BYTES, readAttribution } from './protocol.js';
import type {
  CollectedHookInfo,
  InvocationResult,
  MainToWorker,
  WireError,
  WireInvocation,
  WorkerToMain,
} from './protocol.js';

/**
 * Worker supervision (two.md §2.2–§2.3): one shared Worker or one per plugin, a generation per
 * Worker lifetime, an in-flight table that fails on terminate, heartbeat, and attribution read
 * from shared memory when a Worker dies.
 */

/**
 * Real Worker with a minimal environment and a heap cap (two.md §2.4 一期能做的收窄). A packaged app
 * starts it from `app.asar.unpacked`; its import graph must stay inside `asarUnpack`.
 */
export function createNodeWorkerFactory(
  entry: URL = unpackedFileUrl('./realm/worker.js', import.meta.url),
): WorkerFactory {
  return (init) =>
    new Worker(entry, {
      name: init.name,
      env: {},
      workerData: { attribution: init.attribution, generation: init.generation },
      resourceLimits: { maxOldGenerationSizeMb: init.resourceLimitMb },
      execArgv: process.execArgv.filter((argument) => !argument.startsWith('--input-type')),
    });
}

export interface RealmSpec {
  readonly realmKey: string;
  readonly pluginId: string;
  readonly version: string;
  readonly code: string;
  readonly expected: readonly ExpectedHook[];
  readonly calls: readonly DeclaredCall[];
}

export interface LoadInfo {
  readonly hooks: readonly CollectedHookInfo[];
  readonly state?: Readonly<Record<string, Json>>;
}

export class RealmLoadError extends Error {
  constructor(readonly wire: WireError) {
    super(wire.message);
  }
}

export interface InvocationHandlers {
  onNext(event: Json): Promise<Json | undefined>;
  /** `signal` aborts when the Worker cancels this request (`cancel`). */
  onCtx(method: string, args: readonly Json[], signal: AbortSignal): Promise<Json | undefined>;
  onNotify(method: string, args: readonly Json[]): void;
}

export type SuccessfulInvocation = Extract<InvocationResult, { readonly ok: true }>;

export interface WorkerDeath {
  readonly slotKey: string;
  readonly cause: 'heartbeat' | 'exit' | 'error';
  readonly attribution: CrashAttribution;
  readonly realmKeys: readonly string[];
}

export type FireMessage = Extract<WorkerToMain, { readonly t: 'fire' }>;

interface SupervisorEvents {
  onDeath(death: WorkerDeath): void;
  onFire(slotKey: string, message: FireMessage): void;
  onConsole(realmKey: string, level: string, text: string): void;
  /** Notifications without a live Invocation, e.g. a store listener disposed later. */
  onOrphanNotify(slot: WorkerSlotRef, method: string, args: readonly Json[]): void;
}

export interface WorkerSlotRef {
  readonly key: string;
  readonly generation: number;
}

export interface SupervisorOptions {
  readonly factory: WorkerFactory;
  readonly limits: HostLimits;
  readonly clock: HostClock;
  readonly events: SupervisorEvents;
  readonly slots: readonly string[];
  readonly isolation: IsolationMode;
}

interface InFlight {
  readonly realmKey: string;
  readonly handlers: InvocationHandlers;
  settle(result: InvocationResult): void;
  fail(error: unknown): void;
}

interface Deferred<T> {
  resolve(value: T): void;
  reject(error: unknown): void;
}

function toWireError(error: unknown): WireError {
  if (error instanceof LayerError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.fromInner ? { fromInner: true } : {}),
    };
  }
  if (error instanceof LayerAborted)
    return { code: 'aborted', message: error.message, fromInner: true };
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (typeof code === 'string' && isExtensionErrorCode(code)) return { code, message };
  return { code: 'EXTENSION_SERVICE_FAILED', message };
}

export class WorkerSlot {
  generation = 0;
  private worker: WorkerHandle | undefined;
  private memory = new Int32Array(new SharedArrayBuffer(ATTRIBUTION_BYTES));
  private readonly realms = new Map<
    string,
    { readonly realmNo: number; readonly load: Promise<LoadInfo> }
  >();
  private readonly realmByNo = new Map<number, string>();
  private readonly loads = new Map<number, Deferred<LoadInfo>>();
  private readonly calls = new Map<number, InFlight>();
  /** `ctx` requests of the current generation still being served, by request id. */
  private readonly requests = new Map<number, AbortController>();
  private readonly replies = new WeakSet<Promise<void>>();
  private realmSeq = 0;
  private loadSeq = 0;
  private pingSeq = 0;
  private lastPong = 0;
  private heartbeat: unknown;
  private closed: boolean;

  constructor(
    readonly key: string,
    private readonly options: SupervisorOptions,
    closed = false,
  ) {
    this.closed = closed;
  }

  get loadedRealms(): string[] {
    return [...this.realms.keys()];
  }

  hasRealm(realmKey: string): boolean {
    return this.realms.has(realmKey);
  }

  async ensureRealm(spec: RealmSpec): Promise<LoadInfo> {
    const existing = this.realms.get(spec.realmKey);
    if (existing) return existing.load;
    const worker = this.ensureWorker();
    this.realmSeq += 1;
    this.loadSeq += 1;
    const realmNo = this.realmSeq;
    const id = this.loadSeq;
    const load = new Promise<LoadInfo>((resolve, reject) => {
      this.loads.set(id, { resolve, reject });
    });
    this.realms.set(spec.realmKey, { realmNo, load });
    this.realmByNo.set(realmNo, spec.realmKey);
    worker.postMessage({
      t: 'load',
      id,
      realmKey: spec.realmKey,
      realmNo,
      pluginId: spec.pluginId,
      version: spec.version,
      code: spec.code,
      expected: spec.expected,
      slots: this.options.slots,
      calls: spec.calls,
      syncTimeoutMs: this.options.limits.syncTimeoutMs,
      minClockIntervalMs: this.options.limits.minClockIntervalMs,
    } satisfies MainToWorker);
    try {
      return await load;
    } catch (error) {
      if (this.realms.get(spec.realmKey)?.load === load) this.forgetRealm(spec.realmKey);
      throw error;
    }
  }

  invoke(
    inv: WireInvocation,
    handlers: InvocationHandlers,
    signal: AbortSignal,
  ): Promise<SuccessfulInvocation> {
    if (this.closed) {
      return Promise.reject(new LayerAborted(CLOSED));
    }
    const worker = this.worker;
    if (!worker || !this.realms.has(inv.realmKey)) {
      return Promise.reject(new LayerAborted(CRASHED));
    }
    return new Promise<SuccessfulInvocation>((resolve, reject) => {
      const onAbort = () => {
        this.calls.delete(inv.callId);
        if (this.worker === worker) worker.postMessage({ t: 'abort', callId: inv.callId });
        reject(new LayerAborted(String(signal.reason ?? 'aborted')));
      };
      if (signal.aborted) {
        reject(new LayerAborted(String(signal.reason ?? 'aborted')));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      this.calls.set(inv.callId, {
        realmKey: inv.realmKey,
        handlers,
        settle: (result) => {
          signal.removeEventListener('abort', onAbort);
          if (result.ok) resolve(result);
          else reject(invocationError(result.error));
        },
        fail: (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      });
      worker.postMessage({ t: 'invoke', inv } satisfies MainToWorker);
    });
  }

  release(realmKey: string, renderSeqs: readonly number[]): void {
    if (this.realms.has(realmKey)) this.post({ t: 'release', realmKey, renderSeqs });
  }

  dropSession(realmKey: string, sessionId: string): void {
    if (this.realms.has(realmKey)) this.post({ t: 'drop-session', realmKey, sessionId });
  }

  unload(realmKey: string): void {
    if (!this.realms.has(realmKey)) return;
    this.post({ t: 'unload', realmKey });
    this.forgetRealm(realmKey);
  }

  async close(): Promise<void> {
    this.closed = true;
    const worker = this.worker;
    this.teardown(new LayerAborted(CLOSED));
    if (worker) await terminateQuietly(worker);
  }

  private post(message: MainToWorker): void {
    this.worker?.postMessage(message);
  }

  private forgetRealm(realmKey: string): void {
    this.realms.delete(realmKey);
    const maxRetained = this.realms.size + 256;
    if (this.realmByNo.size <= maxRetained) return;
    const liveNos = new Set([...this.realms.values()].map((entry) => entry.realmNo));
    for (const realmNo of this.realmByNo.keys()) {
      if (this.realmByNo.size <= maxRetained) break;
      if (!liveNos.has(realmNo)) this.realmByNo.delete(realmNo);
    }
  }

  private ensureWorker(): WorkerHandle {
    if (this.closed) throw new LayerAborted(CLOSED);
    if (this.worker) return this.worker;
    const attribution = new SharedArrayBuffer(ATTRIBUTION_BYTES);
    this.memory = new Int32Array(attribution);
    const worker = this.options.factory({
      attribution,
      generation: this.generation,
      name: `mcode-extension-${this.key}`,
      resourceLimitMb: this.options.limits.resourceLimitMb,
    });
    this.worker = worker;
    worker.on('message', (message) => {
      if (this.worker === worker) this.receive(message as WorkerToMain);
    });
    worker.on('error', () => this.die(worker, 'error'));
    worker.on('exit', () => this.die(worker, 'exit'));
    this.lastPong = this.options.clock.now();
    this.scheduleHeartbeat(worker);
    return worker;
  }

  private scheduleHeartbeat(worker: WorkerHandle): void {
    const { clock, limits } = this.options;
    this.heartbeat = clock.setTimeout(() => {
      if (this.worker !== worker) return;
      if (clock.now() - this.lastPong > limits.heartbeatTimeoutMs) {
        this.die(worker, 'heartbeat');
        return;
      }
      this.pingSeq += 1;
      worker.postMessage({ t: 'ping', n: this.pingSeq } satisfies MainToWorker);
      this.scheduleHeartbeat(worker);
    }, limits.heartbeatIntervalMs);
  }

  private receive(message: WorkerToMain): void {
    switch (message.t) {
      case 'pong':
        this.lastPong = this.options.clock.now();
        return;
      case 'loaded':
        this.settleLoad(message);
        return;
      case 'result':
        this.settleCall(message);
        return;
      case 'next':
      case 'ctx':
        this.replies.add(this.reply(message));
        return;
      case 'cancel':
        if (message.gen === this.generation) this.requests.get(message.id)?.abort('cancelled');
        return;
      default:
        this.forward(message);
    }
  }

  private forward(
    message: Extract<WorkerToMain, { readonly t: 'notify' | 'fire' | 'console' }>,
  ): void {
    const events = this.options.events;
    if (message.t === 'fire') {
      events.onFire(this.key, message);
    } else if (message.t === 'console') {
      events.onConsole(message.realmKey, message.level, message.text);
    } else {
      const call = this.calls.get(message.callId);
      if (call) call.handlers.onNotify(message.method, message.args);
      else events.onOrphanNotify(this, message.method, message.args);
    }
  }

  private settleLoad(message: Extract<WorkerToMain, { readonly t: 'loaded' }>): void {
    const pending = this.loads.get(message.id);
    if (!pending) return;
    this.loads.delete(message.id);
    if (message.ok) {
      pending.resolve({ hooks: message.hooks, ...(message.state ? { state: message.state } : {}) });
    } else {
      pending.reject(new RealmLoadError(message.error));
    }
  }

  private settleCall(message: Extract<WorkerToMain, { readonly t: 'result' }>): void {
    const call = this.calls.get(message.callId);
    if (!call) return;
    this.calls.delete(message.callId);
    call.settle(message);
  }

  /**
   * Answers only the Worker generation that asked. Its in-flight Invocations already failed with
   * `EXTENSION_WORKER_CRASHED` on teardown; a successor numbers its requests from the start again,
   * so a late answer would otherwise satisfy another session's request.
   */
  private async reply(
    message: Extract<WorkerToMain, { readonly t: 'next' | 'ctx' }>,
  ): Promise<void> {
    const generation = this.generation;
    const call = this.calls.get(message.callId);
    const request = new AbortController();
    if (message.t === 'ctx') this.requests.set(message.id, request);
    let answer: MainToWorker;
    try {
      if (!call) throw new LayerError('INVOCATION_SETTLED', 'the invocation has settled');
      const value =
        message.t === 'next'
          ? await call.handlers.onNext(message.event)
          : await call.handlers.onCtx(message.method, message.args, request.signal);
      answer = {
        t: 'reply',
        id: message.id,
        gen: message.gen,
        ok: true,
        ...(value === undefined ? {} : { value }),
      };
    } catch (error) {
      answer = {
        t: 'reply',
        id: message.id,
        gen: message.gen,
        ok: false,
        error: toWireError(error),
      };
    } finally {
      if (this.requests.get(message.id) === request) this.requests.delete(message.id);
    }
    if (this.generation === generation) this.post(answer);
  }

  private die(worker: WorkerHandle, cause: WorkerDeath['cause']): void {
    if (this.worker !== worker) return;
    const reading = readAttribution(this.memory);
    const written = reading.realmNo > 0 ? this.realmByNo.get(reading.realmNo) : undefined;
    const inflight = [...this.calls.values()].map((call) => call.realmKey);
    const realmKeys = this.loadedRealms;
    this.teardown(new LayerAborted(CRASHED));
    if (cause === 'heartbeat') this.replies.add(terminateQuietly(worker));
    this.options.events.onDeath({
      slotKey: this.key,
      cause,
      attribution: attributeCrash(written, inflight),
      realmKeys,
    });
  }

  /** Drops the Worker and fails every in-flight RPC (two.md §2.3 重建). */
  private teardown(reason: LayerAborted): void {
    this.worker = undefined;
    this.generation += 1;
    this.options.clock.clearTimeout(this.heartbeat);
    const calls = [...this.calls.values()];
    const loads = [...this.loads.values()];
    const requests = [...this.requests.values()];
    this.calls.clear();
    this.requests.clear();
    this.loads.clear();
    this.realms.clear();
    this.realmByNo.clear();
    // Nobody waits for these answers any more; stop the work they started.
    for (const request of requests) request.abort('worker-replaced');
    for (const call of calls) call.fail(reason);
    for (const load of loads) load.reject(reason);
  }
}

/** A vm `timeout` on the hook's synchronous entry counts as its own-time running out. */
function invocationError(error: WireError): Error {
  if (error.code === 'timeout') return new LayerAborted(EXPIRED);
  return new LayerError(
    error.code,
    error.message,
    error.fromInner === true,
    error.refused === true,
  );
}

async function terminateQuietly(worker: WorkerHandle): Promise<void> {
  try {
    await worker.terminate();
  } catch {
    // A Worker that already exited has nothing left to release.
  }
}

export class WorkerSupervisor {
  private readonly slots = new Map<string, WorkerSlot>();
  private currentMode: IsolationMode;
  private closed = false;

  constructor(private readonly options: SupervisorOptions) {
    this.currentMode = options.isolation;
  }

  get mode(): IsolationMode {
    return this.currentMode;
  }

  slotFor(pluginId: string): WorkerSlot {
    const key = this.currentMode === 'shared' ? 'shared' : `plugin:${pluginId}`;
    if (this.closed) return new WorkerSlot(key, this.options, true);
    let slot = this.slots.get(key);
    if (!slot) {
      slot = new WorkerSlot(key, this.options);
      this.slots.set(key, slot);
    }
    return slot;
  }

  /** Slot currently hosting `realmKey`, if any. */
  slotHosting(realmKey: string): WorkerSlot | undefined {
    return [...this.slots.values()].find((slot) => slot.hasRealm(realmKey));
  }

  switchMode(mode: IsolationMode): void {
    this.currentMode = mode;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.slots.values()].map((slot) => slot.close()));
    this.slots.clear();
  }
}
