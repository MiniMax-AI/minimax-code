import type { Json, RenderTree, TreeLimits } from '@mavis/shared/plugin-extension';

import type {
  CommandAnswer,
  DeclaredCall,
  ExpectedHook,
  InvocationKind,
  SessionFacts,
  UiMessageAnswer,
} from './contracts.js';
import type { IslandIdentity } from './render/tree-guard.js';

/**
 * Wire protocol between the main thread and the extension Worker. Only JSON-shaped values cross
 * (two.md §0), so the Worker can later become a process without changing this file.
 *
 * Request ids (`next` / `ctx` → `reply`) restart in every Worker; `gen` names the Worker generation
 * that asked, so an answer finished after a rebuild can never match a request of the new Worker.
 */

export interface WireError {
  readonly code: string;
  readonly message: string;
  /** The rejection a layer received from `next` and passed on unchanged. */
  readonly fromInner?: boolean;
  /** The host refused what the hook answered; set at the Worker exit, never by a thrown error. */
  readonly refused?: boolean;
}

/** What the Worker calls inside the realm for one Invocation. */
export type InvocationTarget =
  | { readonly type: 'hook'; readonly index: number }
  | { readonly type: 'handle'; readonly renderSeq: number; readonly handle: number }
  | { readonly type: 'callback'; readonly id: number };

export interface WireInvocation {
  readonly callId: number;
  readonly kind: InvocationKind;
  readonly realmKey: string;
  readonly sessionId: string;
  readonly session: SessionFacts;
  readonly target: InvocationTarget;
  /** Slot event for hooks; ignored for handles and callbacks. */
  readonly event?: Json;
  readonly args?: readonly Json[];
  /** Render only: handles in the returned tree are bound to this sequence. */
  readonly renderSeq?: number;
  readonly limits?: TreeLimits;
  /** Render only: `above-prompt-list` may pass this plugin's own Step 1 wire handles through `next`. */
  readonly allowOwnWireHandles?: boolean;
  /** Render only: true on vector-scene sites (`backdrop`), where `Svg` markup runs `checkSvgContract`. */
  readonly svgScene?: boolean;
  readonly state: Readonly<Record<string, Json>>;
  readonly writable: boolean;
  /** Breaker key of the hook that owns this code path; clock/store callbacks inherit it. */
  readonly breakerKey: string;
}

export interface CollectedHookInfo {
  readonly slot: string;
  readonly matcher?: Readonly<Record<string, string>>;
}

export type MainToWorker =
  | {
      readonly t: 'load';
      readonly id: number;
      readonly realmKey: string;
      readonly realmNo: number;
      readonly pluginId: string;
      readonly version: string;
      readonly code: string;
      readonly expected: readonly ExpectedHook[];
      readonly slots: readonly string[];
      readonly calls: readonly DeclaredCall[];
      readonly syncTimeoutMs: number;
      readonly minClockIntervalMs: number;
    }
  | { readonly t: 'invoke'; readonly inv: WireInvocation }
  | {
      readonly t: 'reply';
      readonly id: number;
      readonly gen: number;
      readonly ok: true;
      readonly value?: Json;
    }
  | {
      readonly t: 'reply';
      readonly id: number;
      readonly gen: number;
      readonly ok: false;
      readonly error: WireError;
    }
  | { readonly t: 'abort'; readonly callId: number }
  | { readonly t: 'release'; readonly realmKey: string; readonly renderSeqs: readonly number[] }
  | { readonly t: 'drop-session'; readonly realmKey: string; readonly sessionId: string }
  | { readonly t: 'unload'; readonly realmKey: string }
  | { readonly t: 'ping'; readonly n: number };

export type InvocationResult =
  | {
      readonly ok: true;
      readonly tree?: RenderTree;
      /** Genuine handles this layer registered and returned. */
      readonly own?: readonly number[];
      /** The Islands this layer's realm built and returned. */
      readonly ownIslands?: readonly IslandIdentity[];
      /** Set when the serialized render tree exceeded `limits` and was replaced by a placeholder. */
      readonly limitExceeded?: string;
      readonly reads?: readonly string[];
      /**
       * A `command.run` hook's answer, `{ text?, truncated? }`, or `{ invalid: true }` when it
       * returned neither `{ text? }` nor nothing; no other Invocation has one.
       */
      readonly value?: CommandAnswer;
      /** A `ui.message` hook's answer; no other Invocation has one. */
      readonly message?: UiMessageAnswer;
    }
  | { readonly ok: false; readonly error: WireError };

type LoadResult =
  | {
      readonly ok: true;
      readonly hooks: readonly CollectedHookInfo[];
      readonly state?: Readonly<Record<string, Json>>;
    }
  | { readonly ok: false; readonly error: WireError };

export type WorkerToMain =
  | ({ readonly t: 'loaded'; readonly id: number } & LoadResult)
  | ({ readonly t: 'result'; readonly callId: number } & InvocationResult)
  | {
      readonly t: 'next';
      readonly id: number;
      readonly gen: number;
      readonly callId: number;
      readonly event: Json;
    }
  | {
      readonly t: 'ctx';
      readonly id: number;
      readonly gen: number;
      readonly callId: number;
      readonly method: string;
      readonly args: readonly Json[];
    }
  /** The author aborted a pending `ctx` request; the main thread aborts the call it runs. */
  | { readonly t: 'cancel'; readonly id: number; readonly gen: number }
  | {
      readonly t: 'notify';
      readonly callId: number;
      readonly method: string;
      readonly args: readonly Json[];
    }
  | {
      readonly t: 'fire';
      readonly realmKey: string;
      readonly sessionId: string;
      readonly callbackId: number;
      readonly breakerKey: string;
      readonly args: readonly Json[];
    }
  | {
      readonly t: 'console';
      readonly realmKey: string;
      readonly level: string;
      readonly text: string;
    }
  | { readonly t: 'pong'; readonly n: number };

// ---------------------------------------------------------------------------------------------
// Attribution memory (two.md §2.3): the Worker writes the realm and hook it hands control to.

const ATTRIBUTION_REALM = 0;
const ATTRIBUTION_HOOK = 1;
const ATTRIBUTION_SEQ = 2;
export const ATTRIBUTION_BYTES = 4 * Int32Array.BYTES_PER_ELEMENT;

export interface AttributionReading {
  /** 0 when the Worker last returned to its own message loop. */
  readonly realmNo: number;
  readonly hookRef: number;
  readonly seq: number;
}

export function writeAttribution(memory: Int32Array, realmNo: number, hookRef: number): void {
  Atomics.store(memory, ATTRIBUTION_REALM, realmNo);
  Atomics.store(memory, ATTRIBUTION_HOOK, hookRef);
  Atomics.add(memory, ATTRIBUTION_SEQ, 1);
}

export function readAttribution(memory: Int32Array): AttributionReading {
  return {
    realmNo: Atomics.load(memory, ATTRIBUTION_REALM),
    hookRef: Atomics.load(memory, ATTRIBUTION_HOOK),
    seq: Atomics.load(memory, ATTRIBUTION_SEQ),
  };
}

/**
 * A realm runs one compiled revision: `executionKey` (`ExtensionArtifact.executionKey`) rotates with
 * the source digest, the compiler and the surface bundle, so a realm never outlives the bundle its
 * Islands were drawn for.
 */
export function executionKeyOf(artifact: {
  readonly digest: string;
  readonly executionKey?: string;
}): string {
  return artifact.executionKey ?? artifact.digest;
}

export function realmKeyOf(pluginId: string, executionKey: string): string {
  return `${pluginId}@${executionKey}`;
}

/** `calls:` whitelist check (two.md §3); always enforced. */
export function callAllowed(
  calls: readonly DeclaredCall[],
  name: string,
  server: string | undefined,
): boolean {
  const dot = name.indexOf('.');
  const domain = name.slice(0, dot);
  const method = name.slice(dot + 1);
  return calls.some(
    (call) =>
      call.domain === domain &&
      call.method === method &&
      (server === undefined || call.server === undefined || call.server === server),
  );
}
