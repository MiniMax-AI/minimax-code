import { ExtensionServiceError } from '../errors.js';
import { ExtensionError } from '../sdk/diagnostics.js';
import { BUNNY_CALLS } from '../bunny/index.js';
import { isRowListSite, TREE_PROFILE_SPECS } from '@mavis/shared/plugin-extension';
import type { Json, RenderTree, SiteSpec } from '@mavis/shared/plugin-extension';

import type { HealthLedger } from './breaker.js';
import type {
  ActivationInput,
  ExpectedHook,
  ExtensionHostPort,
  HostCallMethod,
  InvocationIdentity,
  InvocationKind,
  SessionFacts,
} from './contracts.js';
import { LayerAborted, LayerError, RETIRED } from './dispatcher.js';
import type { OwnTimeBudget } from './dispatcher.js';
import { callAllowed, executionKeyOf, realmKeyOf } from './protocol.js';
import type { InvocationTarget, WireError, WireInvocation } from './protocol.js';
import type { StateDep } from './render/render-registry.js';
import { RealmLoadError } from './supervisor.js';
import type {
  InvocationHandlers,
  LoadInfo,
  SuccessfulInvocation,
  WorkerSlot,
  WorkerSupervisor,
} from './supervisor.js';

/**
 * Issues Invocations (two.md §0, §2.4): loads the realm when a revision is prepared (again on first
 * use after a Worker rebuild), stamps identity per call id, forwards `next` into the fold and serves
 * cross-thread `ctx` calls while pausing own-time.
 */

const HOST_CALL_METHODS: ReadonlySet<string> = new Set<HostCallMethod>([
  ...BUNNY_CALLS,
  'agent.list',
  'agent.spawn',
  'model.complete',
  'mcp.call',
  'http.fetch',
  'store.get',
  'store.set',
  'store.delete',
  'store.keys',
  'ui.toast',
  'ui.open',
  'ui.close',
  'theme.set',
  'theme.clear',
  'prompt.fill',
  'prompt.suggest',
  'prompt.read',
  'session.usage',
  'command.register',
  'command.list',
]);

export interface ActivationRecord {
  readonly input: ActivationInput;
  readonly realmKey: string;
  readonly seq: number;
}

export interface InvokeRequest {
  readonly activation: ActivationRecord;
  readonly kind: InvocationKind;
  readonly target: InvocationTarget | { readonly type: 'expected'; readonly hook: ExpectedHook };
  readonly breakerKey: string;
  readonly writable: boolean;
  readonly signal: AbortSignal;
  readonly budget: OwnTimeBudget;
  readonly site?: { readonly slot: string; readonly key: string };
  readonly acceptedAtMs?: number;
  readonly visibleToken?: string;
  readonly event?: Json;
  readonly args?: readonly Json[];
  readonly render?: { readonly renderSeq: number; readonly spec: SiteSpec };
  readonly onNext?: (event: Json) => Promise<RenderTree>;
}

export interface ActiveInvocation {
  readonly identity: InvocationIdentity;
  readonly activation: ActivationRecord;
  readonly budget: OwnTimeBudget;
  readonly writable: boolean;
  readonly breakerKey: string;
  readonly slot: WorkerSlot;
}

interface InvokerEvents {
  stateWritten(identity: InvocationIdentity, key: string): void;
  invalidated(invocation: ActiveInvocation): void;
  callViolation(invocation: ActiveInvocation, name: string): void;
  storeSubscribed(invocation: ActiveInvocation, callbackId: number): void;
  realmRejected(activation: ActivationRecord, error: WireError): void;
}

export interface InvokerDeps {
  readonly supervisor: WorkerSupervisor;
  readonly services: ExtensionHostPort;
  readonly ledger: HealthLedger;
  readonly events: InvokerEvents;
}

function sameHook(left: ExpectedHook, right: ExpectedHook): boolean {
  return (
    left.slot === right.slot &&
    JSON.stringify(sortMatcher(left.matcher)) === JSON.stringify(sortMatcher(right.matcher))
  );
}

function sortMatcher(matcher: Readonly<Record<string, string>> | undefined): [string, string][] {
  return Object.entries(matcher ?? {}).sort(([a], [b]) => a.localeCompare(b));
}

interface PendingSettler {
  readonly activation: ActivationRecord;
  readonly controller: AbortController;
}

export class Invoker {
  private readonly active = new Map<number, ActiveInvocation>();
  private readonly settlers = new Map<number, PendingSettler>();
  private readonly retired = new WeakSet<ActivationRecord>();
  private callSeq = 0;

  constructor(private readonly deps: InvokerDeps) {}

  /** Loads `input`'s revision and runs its `register`; a load failure throws `RealmLoadError`. */
  async load(input: ActivationInput): Promise<void> {
    const realmKey = realmKeyOf(input.pluginId, executionKeyOf(input.artifact));
    await this.ensureRealm(this.deps.supervisor.slotFor(input.pluginId), input, realmKey);
  }

  /**
   * Arena release of a replaced activation (two.md §11): its running Invocations settle, so a
   * continuation that resumes later gets `INVOCATION_SETTLED` and in-flight calls see the abort.
   */
  retire(activation: ActivationRecord): void {
    this.retired.add(activation);
    for (const [callId, entry] of [...this.settlers]) {
      if (entry.activation !== activation) continue;
      this.active.delete(callId);
      this.settlers.delete(callId);
      entry.controller.abort(RETIRED);
    }
  }

  async invoke(
    request: InvokeRequest,
  ): Promise<{ readonly invocation: SuccessfulInvocation; readonly deps: StateDep[] }> {
    const { activation } = request;
    if (request.signal.aborted) {
      throw new LayerAborted(String(request.signal.reason ?? 'aborted'));
    }
    if (this.retired.has(activation)) {
      throw new LayerAborted(RETIRED);
    }
    this.callSeq += 1;
    const callId = this.callSeq;
    const settled = new AbortController();
    const forward = () => settled.abort(request.signal.reason);
    request.signal.addEventListener('abort', forward, { once: true });
    this.settlers.set(callId, { activation, controller: settled });
    try {
      const session = await this.readSessionFacts(
        activation.input.sessionId,
        settled.signal,
        request.budget,
      );
      const { pluginId } = activation.input;
      const slot = this.deps.supervisor.slotFor(pluginId);
      const info = await this.loadRealm(slot, activation, request.budget, settled.signal);
      if (settled.signal.aborted) {
        throw new LayerAborted(String(settled.signal.reason ?? 'aborted'));
      }
      const target = this.targetOf(request.target, info);
      const snapshot = this.deps.services.state.snapshot(activation.input);
      const identity = this.identity(request, callId, settled.signal);
      this.active.set(callId, {
        identity,
        activation,
        budget: request.budget,
        writable: request.writable,
        breakerKey: request.breakerKey,
        slot,
      });
      const invocation = await slot.invoke(
        this.wire(request, callId, { target, state: snapshot.values, session }),
        this.handlers(callId, request),
        request.kind === 'render' ? settled.signal : request.signal,
      );
      const deps = (invocation.reads ?? []).map((key) => ({
        pluginId,
        key,
        version: snapshot.versions[key],
      }));
      return { invocation, deps };
    } finally {
      this.active.delete(callId);
      this.settlers.delete(callId);
      request.signal.removeEventListener('abort', forward);
      settled.abort('settled');
    }
  }

  private async raceAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    let onAbort: () => void = () => undefined;
    try {
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new LayerAborted(String(signal.reason ?? 'aborted')));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      return await Promise.race([aborted, work()]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async readSessionFacts(
    sessionId: string,
    signal: AbortSignal,
    budget: OwnTimeBudget,
  ): Promise<SessionFacts> {
    const resume = budget.pause();
    try {
      return await this.raceAbort(signal, () => this.deps.services.sessionFacts(sessionId));
    } catch (error) {
      if (error instanceof LayerAborted) throw error;
      throw new LayerError(
        'EXTENSION_REQUEST_INVALID',
        `session facts unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      resume();
    }
  }

  private async loadRealm(
    slot: WorkerSlot,
    activation: ActivationRecord,
    budget: OwnTimeBudget,
    signal: AbortSignal,
  ): Promise<LoadInfo> {
    const resume = budget.pause();
    try {
      return await this.raceAbort(signal, () =>
        this.ensureRealm(slot, activation.input, activation.realmKey),
      );
    } catch (error) {
      if (error instanceof RealmLoadError) {
        this.deps.events.realmRejected(activation, error.wire);
        throw new LayerError(error.wire.code, error.wire.message);
      }
      if (error instanceof ExtensionServiceError) {
        const wire = { code: error.code, message: error.message };
        this.deps.events.realmRejected(activation, wire);
        throw new LayerError(wire.code, wire.message);
      }
      throw error;
    } finally {
      resume();
    }
  }

  private async ensureRealm(
    slot: WorkerSlot,
    input: ActivationInput,
    realmKey: string,
  ): Promise<LoadInfo> {
    const fresh = !slot.hasRealm(realmKey);
    const info = await slot.ensureRealm({
      realmKey,
      pluginId: input.pluginId,
      // `ctx.plugin.version` is the revision the realm runs.
      version: input.artifact.digest,
      code: input.artifact.code,
      expected: input.artifact.hooks,
      calls: input.artifact.calls,
    });
    if ((fresh || !slot.hasRealm(realmKey)) && info.state) {
      try {
        this.deps.services.state.declare(input.pluginId, input.artifact.digest, info.state);
      } catch (error) {
        slot.unload(realmKey);
        throw error;
      }
    }
    return info;
  }

  private targetOf(target: InvokeRequest['target'], info: LoadInfo): InvocationTarget {
    if (target.type !== 'expected') return target;
    const index = info.hooks.findIndex((hook) => sameHook(hook, target.hook));
    if (index < 0)
      throw new LayerError(
        'EXTENSION_ENTRY_MISMATCH',
        `${target.hook.slot} hook is not registered`,
      );
    return { type: 'hook', index };
  }

  private identity(
    request: InvokeRequest,
    callId: number,
    signal: AbortSignal,
  ): InvocationIdentity {
    const { input } = request.activation;
    return {
      callId,
      kind: request.kind,
      pluginId: input.pluginId,
      source: input.source,
      artifactDigest: input.artifact.digest,
      tier: input.tier,
      sessionId: input.sessionId,
      ...(request.site ? { slot: request.site.slot, key: request.site.key } : {}),
      ...(request.acceptedAtMs !== undefined ? { acceptedAtMs: request.acceptedAtMs } : {}),
      ...(request.visibleToken !== undefined ? { visibleToken: request.visibleToken } : {}),
      signal,
    };
  }

  private wire(
    request: InvokeRequest,
    callId: number,
    input: {
      readonly target: InvocationTarget;
      readonly state: Readonly<Record<string, Json>>;
      readonly session: SessionFacts;
    },
  ): WireInvocation {
    const profile = request.render?.spec.treeProfile;
    const allowOwnWireHandles =
      request.render !== undefined && isRowListSite(request.render.spec.slot);
    return {
      callId,
      kind: request.kind,
      realmKey: request.activation.realmKey,
      sessionId: request.activation.input.sessionId,
      session: input.session,
      target: input.target,
      ...(request.event === undefined ? {} : { event: request.event }),
      ...(request.args ? { args: request.args } : {}),
      ...(request.render ? { renderSeq: request.render.renderSeq } : {}),
      ...(profile ? { limits: TREE_PROFILE_SPECS[profile].limits } : {}),
      ...(allowOwnWireHandles ? { allowOwnWireHandles: true } : {}),
      ...(request.render?.spec.svgScene ? { svgScene: true } : {}),
      state: input.state,
      writable: request.writable,
      breakerKey: request.breakerKey,
    };
  }

  private handlers(callId: number, request: InvokeRequest): InvocationHandlers {
    return {
      onNext: async (event: Json): Promise<Json | undefined> => {
        if (!request.onNext)
          throw new LayerError('EXTENSION_REQUEST_INVALID', 'next outside a render');
        return (await request.onNext(event)) as Json;
      },
      onCtx: (method: string, args: readonly Json[], signal: AbortSignal) =>
        this.handleCtx(callId, method, args, signal),
      onNotify: (method: string, args: readonly Json[]) => this.handleNotify(callId, method, args),
    };
  }

  private async handleCtx(
    callId: number,
    method: string,
    args: readonly Json[],
    signal: AbortSignal,
  ): Promise<Json | undefined> {
    const invocation = this.active.get(callId);
    if (!invocation) throw new ExtensionError('INVOCATION_SETTLED');
    const server = method === 'mcp.call' && typeof args[0] === 'string' ? args[0] : undefined;
    if (!callAllowed(invocation.activation.input.artifact.calls, method, server)) {
      this.deps.ledger.recordFailure(invocation.breakerKey);
      throw new ExtensionError('CALL_NOT_DECLARED', method);
    }
    const resume = invocation.budget.pause();
    // A cancelled request is already settled in the Worker and the plugin runs on: its own-time
    // counts again at once, even if the service is slow to notice the abort.
    signal.addEventListener('abort', resume, { once: true });
    try {
      return await this.dispatchCtx(invocation, method, args, signal);
    } finally {
      signal.removeEventListener('abort', resume);
      resume();
    }
  }

  private async dispatchCtx(
    invocation: ActiveInvocation,
    method: string,
    args: readonly Json[],
    signal: AbortSignal,
  ): Promise<Json | undefined> {
    // `state.update` arrives with the value its function computed in the realm.
    if (method === 'state.set' || method === 'state.update') {
      if (!invocation.writable) throw new ExtensionError('STATE_WRITE_IN_RENDER');
      const [key, value] = args;
      if (typeof key !== 'string' || value === undefined)
        throw new LayerError('EXTENSION_REQUEST_INVALID', `${method}(key, value)`);
      await this.deps.services.state.set(invocation.identity, key, value);
      this.deps.events.stateWritten(invocation.identity, key);
      return undefined;
    }
    if (!HOST_CALL_METHODS.has(method))
      throw new LayerError('EXTENSION_REQUEST_INVALID', `unknown ctx method ${method}`);
    return this.deps.services.call(invocation.identity, method as HostCallMethod, args, signal);
  }

  private handleNotify(callId: number, method: string, args: readonly Json[]): void {
    const invocation = this.active.get(callId);
    if (!invocation) return;
    if (method === 'ui.invalidate') {
      this.deps.events.invalidated(invocation);
    } else if (method === 'calls.violation') {
      this.deps.events.callViolation(invocation, String(args[0]));
    } else if (method === 'store.subscribe' && typeof args[0] === 'number') {
      this.deps.events.storeSubscribed(invocation, args[0]);
    }
  }
}
